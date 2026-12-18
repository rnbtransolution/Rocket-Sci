import { DurableObject } from 'cloudflare:workers';
import { Env } from './types.js';
import { slipRefAlias, slipRefExact } from './slipRef.js';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * RocketStateDO — strongly-consistent authoritative state for Bangfai Commander
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS EXISTS
 * ---------------
 * All live business state (player profiles, deposits/withdrawals ledger, pending
 * orders, chat feed, active round) was previously stored in Cloudflare Workers KV.
 *
 * Workers KV is an *eventually consistent* store: a write is only immediately
 * visible at the Cloudflare location that served the write. Reads served from any
 * other location may keep returning the previous value until the local cache
 * entry expires — "up to 60 seconds or more" per Cloudflare's own documentation,
 * and negative lookups ("key does not exist") are cached too.
 *
 * In this system the writer and the reader are physically separated:
 *   • LINE OA webhooks are delivered from LINE's own servers  → Tokyo-region PoP
 *   • Admin Console polls are issued from the operator's browser → Thailand PoP
 *
 * That means every Deposit / Withdraw created in LINE OA stayed invisible in the
 * Admin Console for up to ~60s (and vice-versa for admin approvals reflected back
 * into the LINE OA). This Durable Object removes that class of delay entirely:
 * a single instance is the single writer and the single reader, so every write
 * is immediately visible to every subsequent read, worldwide.
 *
 * DESIGN
 * ------
 * • SQLite-backed storage (strongly consistent, transactional, durable).
 * • Full state mirrored in an in-memory Map so reads never touch disk.
 * • TTL (expirationTtl) semantics preserved from the original KV usage.
 * • Workers KV is retained by the caller layer as a cold backup mirror.
 */

/** Single global state object — one authoritative writer for the whole platform. */
const STATE_DDL = `
  CREATE TABLE IF NOT EXISTS state (
    k   TEXT PRIMARY KEY,
    v   TEXT NOT NULL,
    exp INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
`;


interface StateRow {
  v: string;
  exp: number;
}

/**
 * Keys that grow with every order, day or claim and are only ever read one at
 * a time. They live in SQLite alone, not in the in-memory mirror: the mirror
 * used to hold every order ever placed, so memory and cold-start time grew
 * without limit until the object hit its 128 MB ceiling. SQLite in a Durable
 * Object is local; a primary-key read is microseconds and stays synchronous,
 * so a ledger txn is exactly as atomic as before.
 */
// TXREC_<id>: the permanent copy of every ledger entry (TRANSACTIONS_LIST is
// only the dashboard's recent window). TXDAY_<YYYY-MM-DD>: ids of entries
// created or paid that Bangkok day. Neither is swept.
const COLD_PREFIXES = ['ORDER_', 'SETTLED_DAY_', 'CLAIM_', 'DM_THREAD_', 'TXREC_', 'TXDAY_'];
const COLD_GLOB = COLD_PREFIXES.map((p) => `k GLOB '${p}*'`).join(' OR ');
const isCold = (key: string) => COLD_PREFIXES.some((p) => key.startsWith(p));

/**
 * Finished orders and daily summaries are kept this long, then dropped from
 * the Durable Object (confirmed with the owner: 30 days). They stay in the
 * KV_ORDERS / KV_CACHE mirrors and Sheets for audit. Claims are never swept: they are what
 * stops a slip or refund from being credited twice.
 */
const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

/**
 * The in-memory mirror, Map-shaped so call sites read as before. Hot keys are
 * held in memory; cold keys pass straight through to SQLite. Every write path
 * already writes SQLite alongside `set`, so a cold `set` has nothing to do.
 */
class StateRows {
  private hot = new Map<string, StateRow>();
  constructor(private sql: SqlStorage) {}

  get(key: string): StateRow | undefined {
    if (!isCold(key)) return this.hot.get(key);
    const rows = this.sql.exec('SELECT v, exp FROM state WHERE k = ?;', key).toArray() as unknown as StateRow[];
    const row = rows[0];
    return row ? { v: String(row.v), exp: Number(row.exp) || 0 } : undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, row: StateRow): void {
    if (!isCold(key)) this.hot.set(key, row);
  }

  /** Forget a key in memory (callers delete the SQLite row themselves). */
  delete(key: string): boolean {
    return isCold(key) ? this.has(key) : this.hot.delete(key);
  }

  /** Hot rows, then cold key names matching `prefix` straight from SQLite. */
  *entries(prefix = ''): IterableIterator<[string, StateRow]> {
    yield* this.hot.entries();
    if (prefix && !COLD_PREFIXES.some((p) => prefix.startsWith(p) || p.startsWith(prefix))) return;
    const rows = this.sql
      .exec(`SELECT k, exp FROM state WHERE (${COLD_GLOB}) AND substr(k, 1, ?) = ?;`, prefix.length, prefix)
      .toArray() as unknown as Array<{ k: string; exp: number }>;
    for (const r of rows) yield [String(r.k), { v: '', exp: Number(r.exp) || 0 }];
  }

  clear(): void {
    this.hot.clear();
  }

  /** Keys held in memory. */
  get size(): number {
    return this.hot.size;
  }
}

// ── Atomic ledger transaction types ─────────────────────────────────────────
//
// Every movement of player credit, and every order status change that decides
// who is owed what, is executed as ONE `txn()` call. The Durable Object runs a
// request to completion without interleaving another one between synchronous
// steps, so "check the status, check the balance, then write everything" inside
// a single call is a true atomic compare-and-set. Composing the same steps from
// separate get/put RPCs in the Worker is what let concurrent LINE messages
// overwrite each other's balance and order-list updates.

/** Order statuses after which an order can never move money again. */
const TERMINAL_ORDER_STATUSES = new Set(['cancelled', 'settled', 'resolved', 'void']);

/** Index lists that hold live orders. They are never capped: dropping an entry strands its stake. */
const UNCAPPED_LISTS = new Set(['PENDING_ORDERS_LIST', 'MATCHED_ORDERS_LIST']);

/**
 * Transactions still awaiting an admin decision are never trimmed out of the
 * ledger. 'reserved' = a payout whose points are held; 'sending' = one operator
 * has taken it and may be transferring the money right now.
 */
const OPEN_TX_STATUSES = new Set(['pending', 'escalated', 'reserved', 'sending']);
const TX_LIST_KEEP_FINAL = 500;

export interface TxnBalanceOp {
  shortId?: string | null;
  lineUserId?: string | null;
  /** Signed change in credit. */
  delta?: number;
  /** Absolute balance (admin adjustment). */
  set?: number;
  /** Refuse the whole transaction if the result would be negative. */
  requireSufficient?: boolean;
  displayName?: string;
  /**
   * The balance the admin was looking at. If the stored balance differs, the
   * commit is refused ('stale_balance') instead of overwriting a newer value.
   */
  expectBefore?: number;
  /**
   * The payout account staff confirmed. If the player's stored account
   * differs at commit time, nothing is written ('destination_changed').
   */
  expectDestination?: { bankName: string; accountNumber: string; accountName: string };
}

export interface TxnSettleSpec {
  finalSeconds: number;
  /** Fallback band for an order that carries no range of its own. */
  tMin: number;
  tMax: number;
  commissionRate: number;
  /**
   * The rocket name printed on the result card. Kept on every settled order
   * (settledRoundName) so a later correction or summary uses the same name,
   * even when bets were placed before the rocket was renamed.
   */
  roundName?: string;
  quoteLine?: string;
}

export interface TxnOrderOp {
  orderNumber: string;
  /** Create the order. The number must be unused or belong to a finished order. */
  create?: any;
  expectCreatedAt?: number;
  expectStatus?: string[];
  expectFields?: Record<string, unknown>;
  expectMissingFields?: string[];
  expectCreatorId?: string;
  rejectCreatorId?: string;
  expectAmount?: number;
  patch?: Record<string, unknown>;
  /** Cancel and return the stored stake to the creator, and to the matcher if there is one. */
  refund?: boolean;
  /** Settle against the stored order and credit the winner (or both sides on a draw). */
  settle?: TxnSettleSpec;
  /**
   * Re-settle an order that is already `settled`, on a corrected flight time:
   * take back exactly what the stored result paid, then pay the new result.
   * The clawback may leave a balance negative (owner decision, 2026-11-01).
   */
  resettle?: TxnSettleSpec;
  /**
   * Balance moves derived from THIS order's stored values, applied after the
   * order checks pass: `{ who: 'creator'|'matcher', delta }`.
   */
  credits?: Array<{ who: 'creator' | 'matcher'; delta: number }>;
}

export interface TxnListOp {
  key: string;
  /**
   * `upsert` keeps one entry per order number. `append` keeps one entry per
   * order (number + createdAt): order numbers are reused, so a history index
   * keyed on the number alone would drop the earlier order of the two.
   */
  op: 'upsert' | 'remove' | 'append';
  orderNumber: string;
  cap?: number;
}

/**
 * An audit entry per balance this commit moves, written in the SAME commit
 * with the real before/after. Used where the change is only known inside the
 * transaction (an absolute balance set, a result correction). Writing the
 * entry afterwards could fail and leave a balance change nobody can explain.
 * `reason` may use {before}, {after} and {delta}.
 */
export interface TxnJournalSpec {
  idPrefix: string;
  slipRef: string;
  type: string;
  reason: string;
  /** Extra fields stored on every entry (operator, round, ...). */
  fields?: Record<string, unknown>;
  timestamp?: string;
}

export interface TxnClaimOp {
  key: string;
  payload: unknown;
  ttlMs?: number;
}

export interface TxnTransactionOp {
  id: string;
  insert?: any;
  mustExist?: boolean;
  expectStatusNotIn?: string[];
  /** The stored status must be one of these. */
  expectStatus?: string[];
  /** Each listed field must currently hold exactly this value (e.g. who is sending a payout). */
  expectFields?: Record<string, unknown>;
  patch?: Record<string, unknown>;
  /** Credit `requestedAmount` of the stored transaction to its player. */
  creditRequested?: boolean;
}

export interface TxnSpec {
  /**
   * Set by StateStore on its retry, after legacy KV records were adopted. Only
   * then may a player found solely in the PLAYERS_LIST directory be used: on
   * the first attempt the authoritative USER_ record may simply not have been
   * adopted yet, and the directory copy can be older.
   */
  allowDirectoryFallback?: boolean;
  /** `expectRoundId` pins the commit to one rocket round, so a round swapped mid-flight refuses it. */
  round?: { expectStatus?: string[]; expectQuoteReleased?: boolean; expectRoundId?: string };
  claims?: TxnClaimOp[];
  orders?: TxnOrderOp[];
  balances?: TxnBalanceOp[];
  lists?: TxnListOp[];
  transactions?: TxnTransactionOp[];
  journal?: TxnJournalSpec;
}

export interface TxnBalanceResult {
  shortId: string;
  lineUserId: string;
  displayName: string;
  before: number;
  after: number;
  /** Ledger revision stamped on the profile in this commit. */
  rev?: number;
}

export interface TxnResult {
  ok: boolean;
  reason?: string;
  detail?: string;
  /** Stored value of the order a failed check was made against. */
  current?: any;
  orders: Record<string, any>;
  balances: TxnBalanceResult[];
  transactions: Record<string, any>;
  /** Every key written, for the Worker's best-effort KV mirror. */
  writes: Array<[string, string]>;
}

class TxnAbort extends Error {
  constructor(public reason: string, public detail = '', public current?: any) {
    super(reason);
  }
}

/** Round a credit amount to whole satang so float drift can never accumulate. */
/** Bangkok calendar day of a timestamp, YYYY-MM-DD. */
export function bangkokDayOf(ms: number): string {
  return new Date((Number(ms) || 0) + 7 * 3600_000).toISOString().slice(0, 10);
}

function money(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Collapse duplicate player records in PLAYERS_LIST by LINE user id / short id.
 * Mirrors deduplicatePlayers() in queueHandler.ts, which cannot be imported here
 * (the DO is a separate entrypoint with no access to the app's module graph).
 * The newest record wins on conflict because callers append before merging.
 */
function dedupeProfiles(list: any[]): any[] {
  const map = new Map<string, any>();
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const lineId = typeof p.lineUserId === 'string' && p.lineUserId.startsWith('U') ? p.lineUserId : '';
    const shortId = typeof p.shortId === 'string' && p.shortId.startsWith('PL') ? p.shortId : '';
    const primaryKey = lineId || shortId || p.id;
    if (!primaryKey) continue;

    let existingKey: string | null = null;
    for (const [k, val] of map.entries()) {
      if (
        k === primaryKey ||
        (lineId && val.lineUserId === lineId) ||
        (shortId && (val.shortId === shortId || val.id === shortId))
      ) {
        existingKey = k;
        break;
      }
    }

    if (!existingKey) {
      map.set(primaryKey, {
        ...p,
        id: shortId || p.id || primaryKey,
        shortId: shortId || p.shortId || p.id || primaryKey,
        updatedAt: Number(p.updatedAt) || 0,
      });
      continue;
    }

    const existing = map.get(existingKey);
    const exAt = Number(existing.updatedAt) || 0;
    const inAt = Number(p.updatedAt) || 0;
    const exBal = Number(existing.balance) || 0;
    const inBal = p.balance !== undefined && !Number.isNaN(Number(p.balance)) ? Number(p.balance) : exBal;
    const chosenBal = exAt > 0 && inAt > 0
      ? (inAt >= exAt ? inBal : exBal)
      : (inAt > 0 ? inBal : (exAt > 0 ? exBal : inBal));

    map.set(existingKey, {
      ...existing,
      ...p,
      id: shortId || p.shortId || existing.shortId || existing.id || primaryKey,
      shortId: shortId || p.shortId || existing.shortId || existing.id || primaryKey,
      lineUserId: lineId || existing.lineUserId || '',
      name: p.displayName || p.name || existing.displayName || existing.name || 'ผู้เล่น',
      displayName: p.displayName || p.name || existing.displayName || existing.name || 'ผู้เล่น',
      balance: chosenBal,
      bankName: p.bankName || existing.bankName || '',
      accountNumber: p.accountNumber || p.bankAccount || existing.accountNumber || existing.bankAccount || '',
      bankAccount: p.bankAccount || p.accountNumber || existing.bankAccount || existing.accountNumber || '',
      accountName: p.accountName || existing.accountName || p.displayName || p.name || '',
      registeredAt: existing.registeredAt || p.registeredAt || Date.now(),
      updatedAt: Math.max(exAt, inAt),
    });
  }
  return Array.from(map.values());
}

/** Writes a console session may only make through asActor (see there). */
const ACTOR_CHECKED_METHODS = new Set([
  'put', 'delete', 'writeMany', 'putIfAbsent', 'compareAndPut',
  'txn', 'saveProfile', 'upsertTransaction', 'patchTransactionStatus',
  'periodClose', 'parkMatched', 'removeInFlight', 'manageGroup',
]);

export class RocketStateDO extends DurableObject<Env> {
  /** In-memory mirror of the hot keys; cold keys read through to SQLite (see StateRows). */
  private cache!: StateRows; // assigned first thing in the constructor
  /** Resolves once the in-memory mirror has been fully hydrated from SQLite. */
  private ready: Promise<void>;

  // NOTE: extending `DurableObject` is REQUIRED. Workers RPC refuses to call a
  // class that only uses the legacy (ctx, env) constructor, and fails every
  // invocation with "does not support RPC" — which silently degrades the
  // strongly-consistent path back to eventually-consistent KV.
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const sql = ctx.storage.sql;
    sql.exec(STATE_DDL);
    this.cache = new StateRows(sql);

    this.ready = (async () => {
      try {
        const now = Date.now();
        const rows = sql
          .exec(`SELECT k, v, exp FROM state WHERE NOT (${COLD_GLOB})`)
          .toArray() as unknown as Array<{ k: string; v: string; exp: number }>;
        for (const row of rows) {
          if (!row || typeof row.k !== 'string' || typeof row.v !== 'string') continue;
          const exp = Number(row.exp) || 0;
          if (exp && exp <= now) continue; // already expired — treat as absent
          this.cache.set(row.k, { v: row.v, exp });
        }
      } catch (err) {
        console.error('[RocketStateDO] hydration error:', err);
      }

      // One-time adoption of the legacy KV mirror on first boot only.
      //
      // On a fresh Durable Object the state table is empty, so without this the
      // platform would come up with no players, no ledger and no orders — even
      // though every one of them is sitting in KV. Bootstrapping once (guarded
      // by the `meta` table) makes the cutover invisible to users.
      try {
        const done = sql.exec("SELECT v FROM meta WHERE k = 'bootstrapped'").toArray() as any[];
        if (!done || done.length === 0) {
          // Copy every lasting key once: KV_CACHE (players, lists, round,
          // settings, admin credentials) and KV_ORDERS (orders). Keys that
          // carry a KV expiry are short-lived bookkeeping and are skipped. This
          // is the ONLY time KV is read into the DO: reads used to adopt a KV
          // value whenever the DO missed, and since KV keeps serving a deleted
          // value for up to a minute, a key deleted here (Factory Reset) came
          // straight back from the stale mirror.
          let adopted = 0;
          for (const ns of [this.env.KV_CACHE, this.env.KV_ORDERS]) {
            if (!ns) continue;
            let cursor: string | undefined;
            do {
              const page: any = await ns.list({ ...(cursor ? { cursor } : {}) } as any);
              for (const k of page.keys || []) {
                if (k.expiration) continue;
                if (this.cache.has(k.name)) continue; // never clobber existing DO state
                const value = await ns.get(k.name);
                if (value === null || value === undefined) continue;
                this.cache.set(k.name, { v: value, exp: 0 });
                sql.exec(
                  'INSERT INTO state (k, v, exp) VALUES (?, ?, 0) ON CONFLICT(k) DO UPDATE SET v = excluded.v;',
                  k.name,
                  value
                );
                adopted++;
              }
              cursor = page.list_complete ? undefined : page.cursor;
            } while (cursor);
          }

          sql.exec("INSERT INTO meta (k, v) VALUES ('bootstrapped', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v;", String(Date.now()));
          console.log(`[RocketStateDO] bootstrapped ${adopted} keys from KV`);
        }
      } catch (err) {
        console.error('[RocketStateDO] KV bootstrap error:', err);
      }

      this.backfillLedgerIndexes();

      console.log(`[RocketStateDO] hydrated ${this.cache.size} keys`);
    })();

    // Keep the object alive for the duration of the hydration read.
    ctx.waitUntil(this.ready);

    // Expire TTL'd bookkeeping keys hourly so the table does not grow unbounded.
    ctx.storage.setAlarm(Date.now() + 60 * 60 * 1000);
  }

  /**
   * One-time backfills, run at start-up (guarded by the meta table) and
   * callable with force=true by the test harness. See the comments inside.
   */
  backfillLedgerIndexes(force = false): { txrec?: number; aliases?: number; collisions?: number } {
    const sql = this.ctx.storage.sql;
    const out: { txrec?: number; aliases?: number; collisions?: number } = {};
    // One-time: give every entry still in TRANSACTIONS_LIST its permanent
    // TXREC_ record and day index (added 18 Dec 2026). Entries already
    // trimmed from the list before then cannot be recovered here.
    try {
      const done = sql.exec("SELECT v FROM meta WHERE k = 'txrec_backfill_v1'").toArray() as any[];
      if (force || !done || done.length === 0) {
        const list = this.liveJson<any[]>('TRANSACTIONS_LIST') || [];
        const missing = list.filter((t) => t && t.id && this.live(`TXREC_${t.id}`) === null);
        const since: Array<[string, string, number]> = this.live('LEDGER_RECORDS_SINCE') === null
          ? [['LEDGER_RECORDS_SINCE', String(Date.now()), 0]]
          : [];
        if (missing.length > 0 || since.length) this.commit([...this.txRecordRows(missing), ...since]);
        sql.exec("INSERT INTO meta (k, v) VALUES ('txrec_backfill_v1', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v;", String(Date.now()));
        out.txrec = missing.length;
        console.log(`[RocketStateDO] backfilled ${missing.length} permanent ledger records`);
      }
    } catch (err) {
      console.error('[RocketStateDO] ledger record backfill error:', err);
    }

    // Every slip claimed before this release has only its exact SLIP:<ref>
    // claim. Give each its SLIP_ALIAS:<ALIAS> claim (slipRef.ts, same
    // function as the credit paths), merged with whatever alias is already
    // stored: an expired alias is replaced, a shorter expiry is extended, a
    // never-expiring source stays never-expiring, and two references that
    // share an alias are quarantined (the alias names all of them; credits
    // under it are refused until an admin looks). Every collision is listed
    // in SLIP_ALIAS_BACKFILL_REPORT. Claims are read in batches.
    // Until this has completed, txn() refuses any new SLIP claim.
    try {
      const done = sql.exec("SELECT v FROM meta WHERE k = 'slip_alias_backfill_v2'").toArray() as any[];
      if (force || !done || done.length === 0) {
        const now2 = Date.now();
        const groups = new Map<string, { refs: Set<string>; exp: number; first: string }>();
        let scanned = 0;
        let after = 'CLAIM_SLIP:';
        for (;;) {
          const batch = sql
            .exec("SELECT k, v, exp FROM state WHERE k > ? AND k GLOB 'CLAIM_SLIP:*' ORDER BY k LIMIT 500", after)
            .toArray() as unknown as Array<{ k: string; v: string; exp: number }>;
          if (batch.length === 0) break;
          for (const c of batch) {
            scanned++;
            const exp = Number(c.exp) || 0;
            if (exp && exp <= now2) continue;
            const ref = slipRefExact(String(c.k).slice('CLAIM_SLIP:'.length));
            const alias = slipRefAlias(ref);
            if (!alias) continue;
            let g = groups.get(alias);
            if (!g) { g = { refs: new Set(), exp: exp, first: String(c.v) }; groups.set(alias, g); }
            g.refs.add(ref);
            g.exp = g.exp === 0 || exp === 0 ? 0 : Math.max(g.exp, exp);
          }
          after = String(batch[batch.length - 1].k);
          if (batch.length < 500) break;
        }
        const rows: Array<[string, string, number]> = [];
        const collisions: Array<{ alias: string; refs: string[] }> = [];
        for (const [alias, g] of groups) {
          const key = `CLAIM_SLIP_ALIAS:${alias}`;
          // Existing live alias: its references count too.
          const row = this.cache.get(key);
          const liveRow = row && (!row.exp || row.exp > now2) ? row : null;
          let have: any = null;
          if (liveRow) { try { have = JSON.parse(liveRow.v); } catch (_) { have = {}; } }
          const refs = new Set(g.refs);
          if (have) {
            for (const r of Array.isArray(have.refs) ? have.refs : []) refs.add(slipRefExact(r));
            if (have.refCode) refs.add(slipRefExact(have.refCode));
          }
          const haveExp = liveRow ? Number(liveRow.exp) || 0 : -1;
          const exp = g.exp === 0 || haveExp === 0 ? 0 : Math.max(g.exp, haveExp);
          const refList = [...refs].sort();
          if (refList.length > 1) collisions.push({ alias, refs: refList });
          const alreadyRight = liveRow && haveExp === exp &&
            (refList.length > 1 ? have?.quarantined === true && Array.isArray(have.refs) && have.refs.length === refList.length : true);
          if (alreadyRight) continue;
          let first: any = {};
          try { first = JSON.parse(g.first); } catch (_) { first = {}; }
          const payload = refList.length > 1
            ? { alias, quarantined: true, refs: refList, backfilledAt: now2 }
            : { ...first, ...(have || {}), alias, refCode: refList[0], backfilledAt: now2 };
          rows.push([key, JSON.stringify(payload), exp]);
        }
        rows.push(['SLIP_ALIAS_BACKFILL_REPORT', JSON.stringify({ at: now2, claims: scanned, aliasesWritten: rows.length, collisions }), 0]);
        this.commit(rows);
        sql.exec("INSERT INTO meta (k, v) VALUES ('slip_alias_backfill_v2', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v;", String(now2));
        this.aliasBackfillPending = false;
        out.aliases = rows.length - 1;
        out.collisions = collisions.length;
        console.log(`[RocketStateDO] slip alias backfill: ${scanned} claims, ${rows.length - 1} aliases written, ${collisions.length} collisions`);
      } else {
        this.aliasBackfillPending = false;
      }
    } catch (err) {
      this.aliasBackfillPending = true;
      console.error('[RocketStateDO] slip alias backfill error (slip credits paused until it completes):', err);
    }

    return out;
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  async get(key: string): Promise<string | null> {
    await this.ready;
    const row = this.cache.get(key);
    if (!row) return null;
    if (row.exp && row.exp <= Date.now()) {
      this.cache.delete(key);
      return null;
    }
    return row.v;
  }

  /** Batched read — one RPC for many keys (used by the dashboard hot path). */
  async multi(keys: string[]): Promise<Array<string | null>> {
    await this.ready;
    const now = Date.now();
    const out: Array<string | null> = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const row = this.cache.get(keys[i]);
      if (!row) {
        out[i] = null;
      } else if (row.exp && row.exp <= now) {
        this.cache.delete(keys[i]);
        out[i] = null;
      } else {
        out[i] = row.v;
      }
    }
    return out;
  }

  /** All key names matching an optional prefix. */
  async keys(prefix?: string): Promise<string[]> {
    await this.ready;
    const now = Date.now();
    const out: string[] = [];
    for (const [key, row] of this.cache.entries(prefix || '')) {
      if (row.exp && row.exp <= now) {
        this.cache.delete(key);
        continue;
      }
      if (!prefix || key.startsWith(prefix)) out.push(key);
    }
    return out;
  }

  // Synchronous read/modify/write after startup keeps concurrent invitations separate.
  // A group is in exactly one place: approved (LINE_GROUPS / ACTIVE_GROUP_ID),
  // waiting (PENDING_LINE_GROUPS) or blocked (BLOCKED_LINE_GROUPS: removed by an
  // admin, the bot has not managed to leave yet). Blocked groups never show up
  // as waiting, so they cannot be approved again by mistake.
  async manageGroup(id: string, action: 'observe' | 'approve' | 'activate' | 'block' | 'forget' | 'check', name?: string) {
    await this.ready;
    const groups = this.liveJson<any[]>('LINE_GROUPS') || [];
    const pending = new Set(this.liveJson<string[]>('PENDING_LINE_GROUPS') || []);
    const blocked = new Set(this.liveJson<string[]>('BLOCKED_LINE_GROUPS') || []);
    let active = this.live('ACTIVE_GROUP_ID') || '';
    if (active && !groups.some(g => g.id === active)) groups.push({ id: active });
    const known = groups.some(g => g.id === id);
    const writes: Array<[string, string]> = [];
    if (action === 'check' || (action === 'observe' && (known || pending.has(id) || blocked.has(id)))) {
      return { approved: known, writes };
    }
    const remove = action === 'forget' || action === 'block';
    pending.delete(id);
    if (action === 'observe') pending.add(id);
    if (action === 'block') blocked.add(id);
    else blocked.delete(id);
    if (action !== 'observe') {
      const label = String(name || '').trim().slice(0, 100);
      if (!remove && !known) groups.push({ id, name: label || 'LINE #' + id.slice(-6) });
      else if (!remove && label) groups.forEach(g => { if (g.id === id) g.name = label; });
      const next = remove ? groups.filter(g => g.id !== id) : groups;
      if (remove && active === id) active = next[0]?.id || '';
      if (!remove && (!active || action === 'activate')) active = id;
      writes.push(['LINE_GROUPS', JSON.stringify(next)], ['ACTIVE_GROUP_ID', active]);
    }
    writes.push(['PENDING_LINE_GROUPS', JSON.stringify([...pending])]);
    writes.push(['BLOCKED_LINE_GROUPS', JSON.stringify([...blocked])]);
    this.commit(writes.map(([k,v]) => [k,v,0]));
    return { approved: !remove && action !== 'observe', writes };
  }

  // Older installations only have the bounded daily settlement indexes.
  private legacyFees(day: string) {
    const list = this.liveJson<any[]>('SETTLED_DAY_' + day) || [];
    const fees = list.reduce((sum, o) => sum + (o?.status === 'settled' ? Number(o.commission) || 0 : 0), 0);
    return { fees, partial: list.length >= 1000 };
  }

  async commissionHistory() {
    await this.ready;
    const days = this.liveJson<Record<string, { fees: number; partial: boolean }>>('COMMISSION_HISTORY') || {};
    let migrated = false;
    for (const [key] of this.cache.entries('SETTLED_DAY_')) {
      if (key.startsWith('SETTLED_DAY_')) {
        const day = key.slice(12);
        if (!days[day]) {
          days[day] = this.legacyFees(day);
          migrated = true;
        }
      }
    }
    if (migrated) this.commit([['COMMISSION_HISTORY', JSON.stringify(days), 0]]);
    return days;
  }

  // ── Writes made on behalf of a signed-in admin (Codex Round 14) ──────────

  /**
   * Run a write for a console session, checking first that the session's
   * login still holds the same role and generation. The check and the write
   * happen in this one call: nothing else runs in the object in between, so a
   * login retired or changed while the request was on its way cannot have its
   * write go through. Throws 'actor_revoked' otherwise.
   */
  async asActor(actor: { user: string; role: string; gen: string }, method: string, args: unknown[]): Promise<unknown> {
    await this.ready;
    if (!ACTOR_CHECKED_METHODS.has(method)) throw new Error(`asActor: ${method} is not a checked write`);
    const cred = this.liveJson<any>(`ADMIN_CRED_${String(actor?.user || '').toLowerCase()}`);
    if (!cred || cred.retiredAt || !cred.gen || cred.gen !== actor?.gen || cred.role !== actor?.role) {
      throw new Error('actor_revoked');
    }
    return (this as any)[method](...(Array.isArray(args) ? args : []));
  }

  /**
   * Write `value` only if the key still holds `expected` (null = absent).
   * Login records use it so a delayed update cannot overwrite a newer one,
   * a retirement marker included. Returns false when the record has moved on.
   */
  async compareAndPut(key: string, expected: string | null, value: string): Promise<boolean> {
    await this.ready;
    const current = this.live(key);
    if ((current ?? null) !== (expected ?? null)) return false;
    // Durable write first; the cached copy changes only once it has succeeded
    // (Codex Round 16), so a failed write leaves both on the old record.
    this.commit([[key, value, 0]]);
    return true;
  }

  /** Test environment only: make the next commit fail after its SQL ran (rolled back). */
  private failNextCommit = false;
  /** Test environment only: the stored value straight from SQLite, bypassing the cache. */
  async testSqlPeek(key: string): Promise<string | null> {
    if ((this.env as any)?.ENVIRONMENT !== 'test') return null;
    const rows = this.ctx.storage.sql.exec('SELECT v FROM state WHERE k = ?;', key).toArray() as Array<{ v: string }>;
    return rows.length ? rows[0].v : null;
  }
  async testFailNextCommit(): Promise<boolean> {
    if ((this.env as any)?.ENVIRONMENT !== 'test') return false;
    this.failNextCommit = true;
    return true;
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  async put(key: string, value: string, expiresAt?: number): Promise<void> {
    await this.ready;
    const exp = Number(expiresAt) || 0;
    // Storage first, then the cached copy, so a failed write changes neither.
    this.ctx.storage.sql.exec(
      'INSERT INTO state (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp;',
      key,
      value,
      exp
    );
    this.cache.set(key, { v: value, exp });
  }

  async delete(key: string): Promise<boolean> {
    await this.ready;
    const existed = this.cache.has(key);
    this.ctx.storage.sql.exec('DELETE FROM state WHERE k = ?;', key);
    this.cache.delete(key);
    return existed;
  }

  // ── Atomic hot-path mutations ────────────────────────────────────────────
  // The operations below are read-modify-write sequences over the SAME key. If
  // they were composed from separate RPCs at the caller, a concurrent write
  // (e.g. a LINE OA deposit arriving while the Admin Console approves another
  // one) could interleave and silently drop the loser. Running them inside the
  // DO makes each one atomic, which is what keeps the two platforms in step.

  /**
   * Upsert a transaction by id, newest-first, capped at `limit`.
   * Returns the full resulting ledger.
   */
  async upsertTransaction(txJson: string, limit = 100): Promise<string> {
    await this.ready;
    let list: any[] = [];
    const row = this.cache.get('TRANSACTIONS_LIST');
    if (row) {
      try { list = JSON.parse(row.v) || []; } catch (_) { list = []; }
    }
    let incoming: any;
    try { incoming = JSON.parse(txJson); } catch (_) { return row ? row.v : '[]'; }
    if (!incoming || !incoming.id) return row ? row.v : '[]';
    if (this.live('LEDGER_CLOSING') !== null) {
      // Factory Reset under way: park the entry where the reset does not
      // delete; it is put back when the close ends (a slip sent mid-reset
      // still reaches review).
      this.commit([[`CLOSE_DEFERRED_${incoming.id}`, JSON.stringify(incoming), 0]]);
      return row ? row.v : '[]';
    }
    const listed = list.find((t) => t && t.id === incoming.id);
    const fin = this.finishedUpsert(incoming, listed);
    if (fin === null) {
      console.warn(`[RocketStateDO] upsert refused: ${incoming.id} is finished and its identity would change`);
      return row ? row.v : '[]';
    }
    if (fin !== 'open') {
      // Finished: keep everything that identifies it, take only metadata.
      const { _history: _h, ...haveClean } = fin.have;
      void _h;
      if (JSON.stringify(fin.merged) === JSON.stringify(haveClean)) return row ? row.v : '[]'; // identical retry
      incoming = fin.merged;
    }

    // Open requests (a withdrawal whose points are already deducted, a slip
    // awaiting review) are never trimmed; only finished entries age out.
    let finals = 0;
    const keepFinal = Math.max(limit, TX_LIST_KEEP_FINAL);
    const merged = [incoming, ...list.filter((t) => t && t.id !== incoming.id)].filter((t) => {
      if (OPEN_TX_STATUSES.has(String(t.status))) return true;
      finals++;
      return finals <= keepFinal;
    });
    const serialized = JSON.stringify(merged);
    this.commit([['TRANSACTIONS_LIST', serialized, 0], ...this.txRecordRows([incoming])]);
    return serialized;
  }

  /**
   * A finished entry (success, rejected, ...) keeps its status and amount.
   * The checked ledger paths (txn with expectStatus) are the only way to move
   * an entry; these two legacy writers may add detail but never reopen,
   * re-close or re-price a finished one, even after it left the recent list.
   */
  private finishedConflict(id: string, nextStatus: unknown, nextAmount: unknown, listed?: any): any | null {
    const have = listed || this.liveJson<any>(`TXREC_${id}`);
    if (!have || OPEN_TX_STATUSES.has(String(have.status))) return null;
    const amountMoved = nextAmount !== undefined && nextAmount !== null && Number(nextAmount) !== Number(have.actualAmount);
    return String(nextStatus) !== String(have.status) || amountMoved ? have : null;
  }

  /**
   * Fields that identify a finished entry. An upsert may not change any of
   * them (R6-4): only FINISHED_METADATA may be added or updated.
   */
  private static readonly FINISHED_IDENTITY = [
    'status', 'playerId', 'lineUserId', 'type', 'slipRef', 'requestedAmount', 'actualAmount',
    'createdAt', 'paidAt', 'receiptRef', 'destination', 'balanceBefore', 'balanceAfter',
  ];
  private static readonly FINISHED_METADATA = ['reviewReason', 'playerName', 'timestamp'];

  /** For an upsert over a finished entry: the merged value, or null if it changes its identity. */
  private finishedUpsert(incoming: any, listed?: any): { have: any; merged: any } | null | 'open' {
    const have = listed || this.liveJson<any>(`TXREC_${incoming.id}`);
    if (!have || OPEN_TX_STATUSES.has(String(have.status))) return 'open';
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    for (const f of RocketStateDO.FINISHED_IDENTITY) {
      if (f in incoming && !same(incoming[f], have[f])) return null;
    }
    const merged = { ...have };
    for (const f of RocketStateDO.FINISHED_METADATA) if (f in incoming) merged[f] = incoming[f];
    const { _history, ...clean } = merged;
    void _history;
    return { have, merged: clean };
  }

  /** Apply a status/amount/reason update to an existing transaction. */
  async patchTransactionStatus(
    txId: string,
    status: string,
    reviewReason: string,
    actualAmount?: number | null
  ): Promise<string | null> {
    await this.ready;
    const row = this.cache.get('TRANSACTIONS_LIST');
    if (!row) return null;
    let list: any[];
    try { list = JSON.parse(row.v) || []; } catch (_) { return null; }

    if (this.live('LEDGER_CLOSING') !== null) return row.v; // no changes during a reset
    const target = list.find((t) => t && t.id === txId);
    if (!target) return row.v;
    if (this.finishedConflict(txId, status, actualAmount, target)) {
      console.warn(`[RocketStateDO] patch refused: ${txId} is finished`);
      return row.v;
    }

    target.status = status;
    if (typeof actualAmount === 'number' && !Number.isNaN(actualAmount)) {
      target.actualAmount = actualAmount;
    }
    if (reviewReason) target.reviewReason = reviewReason;
    target.reviewedAt = Date.now();

    const serialized = JSON.stringify(list);
    this.commit([['TRANSACTIONS_LIST', serialized, 0], ...this.txRecordRows([target])]);
    return serialized;
  }

  /**
   * Persist a player profile across ALL of its keys in one atomic commit:
   *   USER_<lineUserId>, USER_<shortId>, RAW_LINE_<shortId> and the
   *   PLAYERS_LIST directory entry the Admin Console actually reads.
   *
   * These were previously four independent read-modify-write operations. Two
   * overlapping calls (e.g. an approval in the Admin Console racing a deposit
   * from LINE OA) could interleave so that the directory showed one balance
   * while the canonical profile key held another — the two platforms then
   * displayed different balances for the same player until something forced a
   * rewrite. Doing it here makes every key agree at all times.
   */

  // ── Rate limiting ──────────────────────────────────────────────────────

  /**
   * Fixed-window attempt counter for a throttling key (e.g. `login:<ip>`).
   *
   * Held here rather than in an isolate-scoped Map so the limit survives cold
   * starts and deployments — otherwise an attacker resets the counter simply
   * by waiting for a new isolate, which is free to trigger.
   */
  async rateLimit(key: string): Promise<{ count: number; resetAt: number }> {
    await this.ready;
    const row = this.cache.get(`RATELIMIT_${key}`);
    if (!row) return { count: 0, resetAt: 0 };
    try {
      return JSON.parse(row.v) as { count: number; resetAt: number };
    } catch (_) {
      return { count: 0, resetAt: 0 };
    }
  }

  /** Persist an attempt counter; it self-deletes once its window elapses. */
  async setRateLimit(key: string, value: { count: number; resetAt: number }): Promise<void> {
    await this.ready;
    const storageKey = `RATELIMIT_${key}`;
    if (value.resetAt <= Date.now()) {
      this.cache.delete(storageKey);
      this.ctx.storage.sql.exec('DELETE FROM state WHERE k = ?;', storageKey);
      return;
    }
    const serialized = JSON.stringify(value);
    this.cache.set(storageKey, { v: serialized, exp: value.resetAt });
    this.ctx.storage.sql.exec(
      'INSERT INTO state (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp;',
      storageKey,
      serialized,
      value.resetAt
    );
  }

  /** Clear a counter after a successful login or reset. */
  async clearRateLimit(key: string): Promise<void> {
    await this.ready;
    const storageKey = `RATELIMIT_${key}`;
    this.cache.delete(storageKey);
    this.ctx.storage.sql.exec('DELETE FROM state WHERE k = ?;', storageKey);
  }

  /**
   * Persist a player profile across ALL of its keys in one atomic commit:
   *   USER_<lineUserId>, USER_<shortId>, RAW_LINE_<shortId> and the
   *   PLAYERS_LIST directory entry the Admin Console actually reads.
   *
   * These were previously four independent read-modify-write operations. Two
   * overlapping calls (e.g. an approval in the Admin Console racing a deposit
   * from LINE OA) could interleave so that the directory showed one balance
   * while the canonical profile key held another — the two platforms then
   * displayed different balances for the same player until something forced a
   * rewrite. Doing it here makes every key agree at all times.
   */
  async saveProfile(profileJson: string, entryJson: string, limit = 5000): Promise<string | null> {
    await this.ready;
    let profile: any;
    let entry: any;
    try {
      profile = JSON.parse(profileJson);
      entry = JSON.parse(entryJson);
    } catch (_) {
      return null;
    }
    if (!profile || typeof profile !== 'object') return null;

    // The balance is NOT the caller's to write. Callers save a profile they read
    // some time ago (to change a name or bank details); its balance is a stale
    // snapshot, and writing it back silently undid any bet, payout or deposit
    // committed in between. Credit moves only through txn(). A profile with no
    // stored record (a brand-new player) keeps the balance it was created with.
    const existing = this.resolveProfile(profile.shortId, profile.lineUserId);
    if (existing) {
      profile.balance = existing.balance;
      if (existing._rev) profile._rev = existing._rev; else delete profile._rev;
      if (entry && typeof entry === 'object') entry.balance = existing.balance;
    }
    profileJson = JSON.stringify(profile);

    const writes: Array<[string, string]> = [];
    if (typeof profile.lineUserId === 'string' && profile.lineUserId.startsWith('U')) {
      writes.push([`USER_${profile.lineUserId}`, profileJson]);
    }
    if (profile.shortId) {
      writes.push([`USER_${profile.shortId}`, profileJson]);
      if (typeof profile.lineUserId === 'string' && profile.lineUserId.startsWith('U')) {
        writes.push([`RAW_LINE_${profile.shortId}`, profile.lineUserId]);
      }
    }

    // Directory update: merge into PLAYERS_LIST as part of the same commit.
    let list: any[] = [];
    const row = this.cache.get('PLAYERS_LIST');
    if (row) {
      try { list = JSON.parse(row.v) || []; } catch (_) { list = []; }
    }
    list.push(entry || {});
    const merged = dedupeProfiles(list).slice(-limit);
    writes.push(['PLAYERS_LIST', JSON.stringify(merged)]);

    this.commit(writes.map(([k, v]) => [k, v, 0] as [string, string, number]));
    return profileJson;
  }

  /** Append a chat log entry, capped at `limit`. */
  async appendChatLog(logJson: string, limit = 100): Promise<void> {
    await this.ready;
    let logs: any[] = [];
    const row = this.cache.get('CHAT_LOGS');
    if (row) {
      try { logs = JSON.parse(row.v) || []; } catch (_) { logs = []; }
    }
    try {
      logs.push(JSON.parse(logJson));
    } catch (_) {
      return;
    }
    const serialized = JSON.stringify(logs.slice(-limit));
    this.cache.set('CHAT_LOGS', { v: serialized, exp: 0 });
    this.ctx.storage.sql.exec(
      'INSERT INTO state (k, v, exp) VALUES (?, ?, 0) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = 0;',
      'CHAT_LOGS',
      serialized
    );
  }

  // ── Admin ↔ player direct chat ────────────────────────────────────────────

  /**
   * Append one message to a player's DM thread and update the inbox row, in a
   * single commit. A player message raises the unread count; an admin or bot
   * message leaves it alone. The thread is a cold key (SQLite only) so chat
   * history never grows the in-memory mirror.
   */
  async dmAppend(userId: string, entryJson: string, displayName: string | null, threadLimit = 300, inboxLimit = 500): Promise<void> {
    await this.ready;
    if (!userId) return;
    let entry: any;
    try { entry = JSON.parse(entryJson); } catch (_) { return; }
    const threadKey = `DM_THREAD_${userId}`;
    let thread: any[] = [];
    const tRow = this.cache.get(threadKey);
    if (tRow) { try { thread = JSON.parse(tRow.v) || []; } catch (_) { thread = []; } }
    thread.push(entry);
    let inbox: Record<string, any> = {};
    const iRow = this.cache.get('DM_INBOX');
    if (iRow) { try { inbox = JSON.parse(iRow.v) || {}; } catch (_) { inbox = {}; } }
    const prev = inbox[userId] || { userId, displayName: '', unread: 0 };
    inbox[userId] = {
      ...prev,
      displayName: displayName || prev.displayName || '',
      human: Boolean(prev.human) || entry.from !== 'bot',
      lastAt: entry.at,
      lastFrom: entry.from,
      lastText: String(entry.text || '').slice(0, 120),
      unread: entry.from === 'user' ? (Number(prev.unread) || 0) + 1 : Number(prev.unread) || 0,
    };
    const ids = Object.keys(inbox);
    if (ids.length > inboxLimit) {
      ids.sort((a, b) => (inbox[a].lastAt || 0) - (inbox[b].lastAt || 0));
      for (const id of ids.slice(0, ids.length - inboxLimit)) delete inbox[id];
    }
    this.commit([
      [threadKey, JSON.stringify(thread.slice(-threadLimit)), 0],
      ['DM_INBOX', JSON.stringify(inbox), 0],
    ]);
  }

  /** Clear a player's unread count once an admin has opened the thread. */
  async dmMarkRead(userId: string): Promise<void> {
    await this.ready;
    const iRow = this.cache.get('DM_INBOX');
    if (!iRow) return;
    let inbox: Record<string, any> = {};
    try { inbox = JSON.parse(iRow.v) || {}; } catch (_) { return; }
    if (!inbox[userId] || !inbox[userId].unread) return;
    inbox[userId] = { ...inbox[userId], unread: 0 };
    this.commit([['DM_INBOX', JSON.stringify(inbox), 0]]);
  }

  /**
   * Write several keys in a single atomic commit.
   * Used to fan a player profile out to all of its alias keys (short id, LINE
   * user id, raw-line mapping) without a reader ever observing a half-applied
   * update — which is what previously let the Admin Console and LINE OA show
   * different balances for the same player.
   */
  // ── Period close (Factory Reset) ──────────────────────────────────────

  /**
   * Factory Reset, done safely (R6-1). One close at a time, identified by
   * the closeId that `begin` hands out; every later step must name it.
   *   begin  → refuse while any entry is open (a payout reserved or being
   *            sent, a deposit waiting for review) or while another close is
   *            running. A close that failed earlier is taken over (resumed).
   *            Sets LEDGER_CLOSING: txn() refuses every money movement and
   *            new ledger entries are parked under CLOSE_DEFERRED_<id>, a
   *            prefix the reset never deletes, until the close ends.
   *   wipe   → delete every permanent record and day index in one SQL
   *            transaction and start a new coverage period.
   *   count  → remaining rows per prefix / key, for the final check.
   *   fail   → the close did not verify: stay frozen, marked failed, so the
   *            next reset resumes it. Nothing unfreezes on its own.
   *   end    → only after verification: put the parked entries back (they
   *            survive for review) and lift the freeze.
   * Claims (CLAIM_*) are never touched.
   */
  async periodClose(action: string, argJson = '[]'): Promise<string> {
    await this.ready;
    const sql = this.ctx.storage.sql;
    let arg: any = null;
    try { arg = JSON.parse(argJson); } catch (_) { arg = null; }
    const closing = this.liveJson<any>('LEDGER_CLOSING');
    const owns = () => closing && typeof arg?.closeId === 'string' && arg.closeId === closing.closeId;
    if (action === 'begin') {
      if (closing && closing.state === 'running' && Date.now() - Number(closing.at || 0) < 10 * 60_000) {
        return JSON.stringify({ ok: false, reason: 'close_in_progress', since: closing.at });
      }
      if (!closing) {
        // A resumed close skips this: its list may already be half deleted.
        const list = this.liveJson<any[]>('TRANSACTIONS_LIST') || [];
        const open = list.filter((t) => t && OPEN_TX_STATUSES.has(String(t.status)))
          .map((t) => ({ id: t.id, status: t.status, playerName: t.playerName || '', amount: Number(t.requestedAmount) || 0, type: t.type || '' }));
        if (open.length > 0) return JSON.stringify({ ok: false, reason: 'open_entries', open });
      }
      const closeId = crypto.randomUUID();
      this.commit([['LEDGER_CLOSING', JSON.stringify({ closeId, at: Date.now(), state: 'running', resumedFrom: closing?.closeId || null }), 0]]);
      return JSON.stringify({ ok: true, closeId, resumed: Boolean(closing), rev: Number(this.live('LEDGER_REV')) || 0 });
    }
    if (action === 'count') {
      const names: string[] = Array.isArray(arg) ? arg : Array.isArray(arg?.names) ? arg.names : [];
      const out: Record<string, number> = {};
      for (const n of names) {
        if (n.endsWith('_') || n.endsWith(':')) {
          const r = sql.exec('SELECT COUNT(*) AS c FROM state WHERE k GLOB ?', `${n}*`).toArray() as any[];
          out[n] = Number(r[0]?.c) || 0;
        } else {
          out[n] = this.live(n) === null ? 0 : 1;
        }
      }
      return JSON.stringify({ ok: true, counts: out });
    }
    if (!owns()) return JSON.stringify({ ok: false, reason: 'not_owner' });
    if (action === 'wipe') {
      const now = Date.now();
      const apply = () => {
        sql.exec("DELETE FROM state WHERE k GLOB 'TXREC_*' OR k GLOB 'TXDAY_*'");
      };
      const storage: any = this.ctx.storage;
      if (typeof storage.transactionSync === 'function') storage.transactionSync(apply);
      else apply();
      this.commit([['LEDGER_RECORDS_SINCE', String(now), 0], ['LEDGER_PERIOD_START', String(now), 0]]);
      return this.periodClose('count', JSON.stringify(['TXREC_', 'TXDAY_']));
    }
    if (action === 'fail') {
      this.commit([['LEDGER_CLOSING', JSON.stringify({ ...closing, state: 'failed', failedAt: Date.now(), why: String(arg?.why || '').slice(0, 300) }), 0]]);
      return JSON.stringify({ ok: true });
    }
    if (action === 'end') {
      // Parked entries go into the new period, then the freeze is lifted.
      const parked = (sql.exec("SELECT k, v FROM state WHERE k GLOB 'CLOSE_DEFERRED_*'").toArray() as any[])
        .map((r) => { try { return { k: String(r.k), v: JSON.parse(String(r.v)) }; } catch (_) { return null; } })
        .filter((x): x is { k: string; v: any } => Boolean(x && x.v && x.v.id));
      const list = this.liveJson<any[]>('TRANSACTIONS_LIST') || [];
      const restored = parked.map((x) => x.v).filter((t) => !list.some((l) => l && l.id === t.id));
      const rows: Array<[string, string, number]> = [];
      if (restored.length) {
        rows.push(['TRANSACTIONS_LIST', JSON.stringify([...restored, ...list]), 0]);
        rows.push(...this.txRecordRows(restored));
      }
      this.commit(rows);
      for (const x of parked) { sql.exec('DELETE FROM state WHERE k = ?', x.k); this.cache.delete(x.k); }
      sql.exec("DELETE FROM state WHERE k = 'LEDGER_CLOSING'");
      this.cache.delete('LEDGER_CLOSING');
      return JSON.stringify({ ok: true, restored: restored.length });
    }
    return JSON.stringify({ ok: false, reason: 'bad_action' });
  }

  /**
   * Storage use of this object (R6-5): database bytes against the plan limit,
   * and the row counts that grow (slip claims survive resets for 400 days).
   * Saved as STORAGE_STATS for the dashboard; run hourly by the cron.
   */
  async storageStats(limitMb = 1024): Promise<string> {
    await this.ready;
    const sql: any = this.ctx.storage.sql;
    const bytes = Number(sql.databaseSize) || 0;
    const count = (glob: string) => Number((sql.exec('SELECT COUNT(*) AS c FROM state WHERE k GLOB ?', glob).toArray() as any[])[0]?.c) || 0;
    const limitBytes = limitMb * 1024 * 1024;
    const stats = {
      at: Date.now(),
      bytes,
      limitBytes,
      pct: limitBytes ? Math.round((bytes / limitBytes) * 1000) / 10 : 0,
      counts: {
        slipClaims: count('CLAIM_SLIP:*'),
        slipAliases: count('CLAIM_SLIP_ALIAS:*'),
        payoutClaims: count('CLAIM_PAYOUT*'),
        records: count('TXREC_*'),
      },
    };
    this.commit([['STORAGE_STATS', JSON.stringify(stats), 0]]);
    return JSON.stringify(stats);
  }

  /** Expiry of a stored row (0 = never, null = absent). For diagnostics and checks. */
  async expiryOf(key: string): Promise<number | null> {
    await this.ready;
    const row = this.cache.get(key);
    return row ? Number(row.exp) || 0 : null;
  }

  async writeMany(entries: Array<[string, string]>, expiresAt = 0): Promise<void> {
    await this.ready;
    for (const [key, value] of entries || []) {
      if (!key || typeof value !== 'string') continue;
      this.cache.set(key, { v: value, exp: expiresAt });
      this.ctx.storage.sql.exec(
        'INSERT INTO state (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp;',
        key,
        value,
        expiresAt
      );
    }
  }

  // ── Atomic ledger ────────────────────────────────────────────────────────

  /** Live value of a key from the in-memory mirror, honouring expiry. */
  private live(key: string): string | null {
    const row = this.cache.get(key);
    if (!row) return null;
    if (row.exp && row.exp <= Date.now()) return null;
    return row.v;
  }

  /**
   * TXREC_<id> rows for ledger entries, plus their TXDAY_<day> index entries
   * (the Bangkok day created, and the day paid when there is one).
   */
  private lastRev = 0;
  /** True until the slip alias backfill has completed; slip credits wait. */
  private aliasBackfillPending = true;
  private aliasBackfillRetryAt = 0;
  /**
   * Ledger revision: increasing across every write of this (single, global)
   * object, in microseconds so it also orders after any older time-based
   * version. Stamped on records and profiles; the Sheets copy uses it.
   */
  nextRev(): number {
    if (!this.lastRev) this.lastRev = Number(this.live('LEDGER_REV')) || 0;
    this.lastRev = Math.max(Date.now() * 1000, this.lastRev + 1);
    return this.lastRev;
  }

  private txRecordRows(values: any[]): Array<[string, string, number]> {
    const rows: Array<[string, string, number]> = [];
    let rev = 0;
    const dayAdds = new Map<string, Set<string>>();
    const addDay = (ms: number, id: string) => {
      if (!(Number(ms) > 0)) return;
      const day = bangkokDayOf(ms);
      if (!dayAdds.has(day)) dayAdds.set(day, new Set());
      dayAdds.get(day)!.add(id);
    };
    for (const v of values) {
      if (!v || !v.id) continue;
      rev = this.nextRev();
      v._rev = rev;
      // Append-only status history, kept on the permanent record only.
      const prev = this.liveJson<any>(`TXREC_${v.id}`);
      const history: any[] = Array.isArray(prev?._history) ? prev._history.slice(-99) : [];
      if (!prev || prev.status !== v.status || Number(prev.actualAmount) !== Number(v.actualAmount)) {
        history.push({ at: Date.now(), status: v.status, amount: v.actualAmount ?? v.requestedAmount ?? null, rev });
      }
      rows.push([`TXREC_${v.id}`, JSON.stringify({ ...v, _history: history }), 0]);
      addDay(Number(v.createdAt), String(v.id));
      if (v.paidAt) addDay(Number(v.paidAt), String(v.id));
    }
    for (const [day, ids] of dayAdds) {
      const existing = this.liveJson<string[]>(`TXDAY_${day}`) || [];
      const merged = [...existing, ...[...ids].filter((id) => !existing.includes(id))];
      if (merged.length !== existing.length) rows.push([`TXDAY_${day}`, JSON.stringify(merged), 0]);
    }
    if (rev) rows.push(['LEDGER_REV', String(rev), 0]);
    return rows;
  }

  private liveJson<T = any>(key: string): T | null {
    const raw = this.live(key);
    if (raw === null) return null;
    try { return JSON.parse(raw) as T; } catch (_) { return null; }
  }

  /** Write a batch of rows to memory and SQLite as one storage transaction. */
  private commit(rows: Array<[string, string, number]>): void {
    const sql = this.ctx.storage.sql;
    const apply = () => {
      for (const [key, value, exp] of rows) {
        sql.exec(
          'INSERT INTO state (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp;',
          key,
          value,
          exp
        );
      }
      if (this.failNextCommit) {
        this.failNextCommit = false;
        throw new Error('injected write failure (test)');
      }
    };
    const storage: any = this.ctx.storage;
    if (typeof storage.transactionSync === 'function') storage.transactionSync(apply);
    else apply();
    for (const [key, value, exp] of rows) this.cache.set(key, { v: value, exp });
  }

  /** Store a value only if the key is not already present (legacy KV adoption). */
  async putIfAbsent(key: string, value: string): Promise<string> {
    await this.ready;
    const existing = this.live(key);
    if (existing !== null) return existing;
    this.commit([[key, value, 0]]);
    return value;
  }

  /**
   * Resolve a player's authoritative profile from any identifier.
   * USER_<lineUserId> and USER_<shortId> are kept identical by every write
   * below; for legacy data where they differ, the newer `updatedAt` wins
   * (never the larger balance — a bet makes the newer balance smaller).
   */
  private resolveProfile(shortIdIn?: string | null, lineIdIn?: string | null, allowDirectory = true): any | null {
    let line = typeof lineIdIn === 'string' && lineIdIn.startsWith('U') ? lineIdIn : '';
    if (!line && typeof shortIdIn === 'string' && shortIdIn.startsWith('U')) line = shortIdIn;
    let short = typeof shortIdIn === 'string' && shortIdIn.startsWith('PL') ? shortIdIn : '';
    if (!line && short) line = this.live(`RAW_LINE_${short}`) || '';

    const byLine = line ? this.liveJson(`USER_${line}`) : null;
    if (!short && byLine && typeof byLine.shortId === 'string') short = byLine.shortId;
    let byShort = short ? this.liveJson(`USER_${short}`) : null;
    // A short id is derived from the LINE id and can collide; never let another
    // player's short-id record stand in for this one.
    if (byShort && line && byShort.lineUserId && String(byShort.lineUserId).startsWith('U') && byShort.lineUserId !== line) {
      byShort = null;
    }

    let profile: any = null;
    if (byLine && byShort) {
      profile = (Number(byShort.updatedAt) || 0) > (Number(byLine.updatedAt) || 0)
        ? { ...byLine, ...byShort }
        : { ...byShort, ...byLine };
    } else {
      profile = byLine || byShort;
    }

    if (!profile && allowDirectory) {
      const list = this.liveJson<any[]>('PLAYERS_LIST') || [];
      const entry = list.find((p) =>
        p && ((line && p.lineUserId === line) || (short && (p.shortId === short || p.id === short)))
      );
      if (entry) {
        profile = {
          shortId: entry.shortId || entry.id || short,
          lineUserId: entry.lineUserId || line,
          displayName: entry.displayName || entry.name || 'ผู้เล่น',
          balance: Number(entry.balance) || 0,
          bankName: entry.bankName || '',
          accountNumber: entry.accountNumber || entry.bankAccount || '',
          accountName: entry.accountName || entry.displayName || entry.name || '',
          registeredAt: Number(entry.registeredAt) || Date.now(),
          updatedAt: Number(entry.updatedAt) || 0,
        };
      }
    }
    if (!profile) return null;

    profile.shortId = profile.shortId || short || (line ? `PL${line.slice(-6).toUpperCase()}` : '');
    if (!(typeof profile.lineUserId === 'string' && profile.lineUserId.startsWith('U')) && line) {
      profile.lineUserId = line;
    }
    profile.balance = Number(profile.balance) || 0;
    return profile;
  }

  /** The rows that persist one profile under all of its keys. */
  private profileRows(profile: any): Array<[string, string, number]> {
    const json = JSON.stringify(profile);
    const rows: Array<[string, string, number]> = [];
    const line = typeof profile.lineUserId === 'string' && profile.lineUserId.startsWith('U') ? profile.lineUserId : '';
    if (line) rows.push([`USER_${line}`, json, 0]);
    if (profile.shortId) {
      rows.push([`USER_${profile.shortId}`, json, 0]);
      if (line) rows.push([`RAW_LINE_${profile.shortId}`, line, 0]);
    }
    return rows;
  }

  /** Directory entry the Admin Console reads, in the shape savePlayerProfile writes. */
  private directoryEntry(profile: any): any {
    return {
      id: profile.shortId || profile.lineUserId,
      name: profile.displayName || 'ผู้เล่น',
      displayName: profile.displayName || 'ผู้เล่น',
      shortId: profile.shortId,
      lineUserId: profile.lineUserId,
      balance: Number(profile.balance) || 0,
      bankName: profile.bankName || '',
      accountNumber: profile.accountNumber || '',
      bankAccount: profile.accountNumber || '',
      accountName: profile.accountName || profile.displayName || '',
      bankUpdatedAt: Number(profile.bankUpdatedAt) || 0,
      bankUpdatedBy: profile.bankUpdatedBy || '',
      previousBank: profile.previousBank || null,
      registeredAt: profile.registeredAt || Date.now(),
      updatedAt: profile.updatedAt,
    };
  }

  /** Decide one order's result. Mirrors the rules the settlement used in index.ts. */
  private computeSettlement(order: any, spec: TxnSettleSpec) {
    const amt = Number(order.amount) || 0;
    const finalSeconds = Number(spec.finalSeconds);
    const orderMin = Number.isFinite(Number(order.rangeMin)) && Number(order.rangeMin) > 0 ? Number(order.rangeMin) : spec.tMin;
    const orderMax = Number.isFinite(Number(order.rangeMax)) && Number(order.rangeMax) > 0 ? Number(order.rangeMax) : spec.tMax;

    let winnerSide: 'low' | 'high' | 'draw' = 'draw';
    if (finalSeconds < orderMin) winnerSide = 'low';
    else if (finalSeconds > orderMax) winnerSide = 'high';

    let winnerId = '';
    let winnerLineUserId = '';
    let winnerName = '-';
    if (winnerSide !== 'draw') {
      const creatorWins = order.side === winnerSide;
      winnerId = (creatorWins ? order.creatorId : order.matcherId) || '';
      winnerLineUserId = (creatorWins ? order.creatorLineUserId : order.matcherLineUserId) || '';
      winnerName = (creatorWins ? order.creatorName : order.matcherName) || '-';
    }

    // 10% of the loser's stake is the platform fee; the winner gets their own
    // stake back plus the rest. Math.round keeps balances whole (confirmed rule).
    const commission = winnerSide !== 'draw' ? Math.round(amt * spec.commissionRate) : 0;
    const payout = winnerSide !== 'draw' ? amt + (amt - commission) : 0;
    return { amt, winnerSide, winnerId, winnerLineUserId, winnerName, commission, payout };
  }

  /**
   * Execute a ledger transaction atomically: every check first, then every
   * write in one storage transaction. Nothing is written if any check fails.
   */
  async txn(specJson: string): Promise<string> {
    await this.ready;
    const empty: TxnResult = { ok: false, orders: {}, balances: [], transactions: {}, writes: [] };
    let spec: TxnSpec;
    try { spec = JSON.parse(specJson) as TxnSpec; } catch (_) {
      return JSON.stringify({ ...empty, reason: 'bad_spec' });
    }

    try {
      const now = Date.now();

      // 0. Factory Reset in progress: no money moves until it has finished.
      if (this.live('LEDGER_CLOSING') !== null) throw new TxnAbort('closing', 'factory reset in progress');

      // 1. Round lock.
      if (spec.round) {
        const round = this.liveJson<any>('ACTIVE_ROUND');
        const status = round?.status || 'ACTIVE';
        const quoteReleased = round ? round.quoteReleased === true : false;
        if (spec.round.expectStatus && !spec.round.expectStatus.includes(status)) {
          throw new TxnAbort('round_closed', status, round);
        }
        if (typeof spec.round.expectQuoteReleased === 'boolean' && spec.round.expectQuoteReleased !== quoteReleased) {
          throw new TxnAbort('round_changed', `quoteReleased=${quoteReleased}`, round);
        }
        if (spec.round.expectRoundId !== undefined && (round?.roundId ?? null) !== spec.round.expectRoundId) {
          throw new TxnAbort('round_changed', `roundId=${round?.roundId ?? null}`, round);
        }
      }

      // 2. Claims (single-use keys — slip refs, legacy refund/settle claims).
      const claimRows: Array<[string, string, number]> = [];
      if (this.aliasBackfillPending && (spec.claims || []).some((c) => String(c.key).startsWith('SLIP'))) {
        if (Date.now() >= this.aliasBackfillRetryAt) {
          this.aliasBackfillRetryAt = Date.now() + 60_000;
          this.backfillLedgerIndexes();
        }
        if (this.aliasBackfillPending) throw new TxnAbort('migration_pending', 'slip alias backfill');
      }
      for (const c of spec.claims || []) {
        const key = `CLAIM_${c.key}`;
        if (this.live(key) !== null) throw new TxnAbort('claimed', c.key);
        const ttl = Number(c.ttlMs) || 0;
        claimRows.push([key, JSON.stringify(c.payload ?? {}), ttl > 0 ? now + ttl : 0]);
      }

      // 3. Orders: verify, then compute the post-transaction value.
      let history: Record<string, { fees: number; partial: boolean }> | undefined;
      const orders = new Map<string, any>();
      const pendingCredits: TxnBalanceOp[] = [];
      for (const op of spec.orders || []) {
        const key = `ORDER_${op.orderNumber}`;
        const stored = orders.get(op.orderNumber) ?? this.liveJson<any>(key);

        if (op.create) {
          if (stored && !TERMINAL_ORDER_STATUSES.has(String(stored.status))) {
            throw new TxnAbort('order_exists', op.orderNumber, stored);
          }
          orders.set(op.orderNumber, { ...op.create });
          continue;
        }

        if (!stored) throw new TxnAbort('order_not_found', op.orderNumber);
        if (op.expectCreatedAt !== undefined && (Number(stored.createdAt) || 0) !== Number(op.expectCreatedAt)) {
          throw new TxnAbort('order_replaced', op.orderNumber, stored);
        }
        if (op.expectStatus && !op.expectStatus.includes(String(stored.status))) {
          throw new TxnAbort('order_status', String(stored.status), stored);
        }
        for (const [f, v] of Object.entries(op.expectFields || {})) {
          if (stored[f] !== v) throw new TxnAbort('order_field', `${f}=${stored[f]}`, stored);
        }
        for (const f of op.expectMissingFields || []) {
          if (stored[f] !== undefined && stored[f] !== null && stored[f] !== '') {
            throw new TxnAbort('order_field', `${f} present`, stored);
          }
        }
        if (op.expectCreatorId !== undefined && stored.creatorId !== op.expectCreatorId) {
          throw new TxnAbort('not_creator', op.orderNumber, stored);
        }
        if (op.rejectCreatorId !== undefined && stored.creatorId === op.rejectCreatorId) {
          throw new TxnAbort('own_order', op.orderNumber, stored);
        }
        if (op.expectAmount !== undefined && Number(stored.amount) !== Number(op.expectAmount)) {
          throw new TxnAbort('order_amount', String(stored.amount), stored);
        }

        const next: any = { ...stored, ...(op.patch || {}) };
        const amt = Number(stored.amount) || 0;

        if (op.refund) {
          next.status = 'cancelled';
          next.refundedAt = now;
          if (amt > 0) {
            if (stored.creatorId) pendingCredits.push({ shortId: stored.creatorId, lineUserId: stored.creatorLineUserId, delta: amt });
            if (stored.matcherId) pendingCredits.push({ shortId: stored.matcherId, lineUserId: stored.matcherLineUserId, delta: amt });
          }
        }

        if (op.settle) {
          const r = this.computeSettlement(stored, op.settle);
          if (r.winnerSide !== 'draw' && !r.winnerId) {
            throw new TxnAbort('no_winner_party', op.orderNumber, stored);
          }
          next.status = 'settled';
          next.finalTime = Number(op.settle.finalSeconds);
          if (op.settle.roundName) next.settledRoundName = String(op.settle.roundName);
          if (op.settle.quoteLine) next.settledQuoteLine = op.settle.quoteLine;
          // The band the result was decided on, so a later correction of the
          // flight time uses the same band for an order with no range of its own.
          next.settleTMin = Number(op.settle.tMin);
          next.settleTMax = Number(op.settle.tMax);
          next.winnerSide = r.winnerSide;
          next.winnerName = r.winnerName;
          next.settledAt = now;
          next.grossWinAmount = r.winnerSide !== 'draw' ? r.amt : 0;
          next.commission = r.commission;
          next.payout = r.payout;
          if (r.winnerSide !== 'draw') {
            if (r.payout > 0) pendingCredits.push({ shortId: r.winnerId, lineUserId: r.winnerLineUserId, delta: r.payout });
          } else if (r.amt > 0) {
            if (stored.creatorId) pendingCredits.push({ shortId: stored.creatorId, lineUserId: stored.creatorLineUserId, delta: r.amt });
            if (stored.matcherId) pendingCredits.push({ shortId: stored.matcherId, lineUserId: stored.matcherLineUserId, delta: r.amt });
          }
        }

        if (op.resettle) {
          if (String(stored.status) !== 'settled') throw new TxnAbort('order_status', String(stored.status), stored);
          // 1. Undo what the stored result paid, from the stored values only.
          const prevSide = String(stored.winnerSide || '');
          if (prevSide === 'draw') {
            if (amt > 0) {
              if (stored.creatorId) pendingCredits.push({ shortId: stored.creatorId, lineUserId: stored.creatorLineUserId, delta: -amt });
              if (stored.matcherId) pendingCredits.push({ shortId: stored.matcherId, lineUserId: stored.matcherLineUserId, delta: -amt });
            }
          } else if (prevSide === 'low' || prevSide === 'high') {
            const creatorWon = stored.side === prevSide;
            const id = creatorWon ? stored.creatorId : stored.matcherId;
            const lid = creatorWon ? stored.creatorLineUserId : stored.matcherLineUserId;
            const paid = Number(stored.payout) || 0;
            if (!id) throw new TxnAbort('no_winner_party', op.orderNumber, stored);
            if (paid > 0) pendingCredits.push({ shortId: id, lineUserId: lid, delta: -paid });
          } else {
            throw new TxnAbort('order_field', `winnerSide=${prevSide}`, stored);
          }
          // 2. Pay the corrected result on the band the order was settled on.
          const band = {
            ...op.resettle,
            tMin: Number(stored.settleTMin) > 0 ? Number(stored.settleTMin) : op.resettle.tMin,
            tMax: Number(stored.settleTMax) > 0 ? Number(stored.settleTMax) : op.resettle.tMax,
          };
          const r = this.computeSettlement(stored, band);
          if (r.winnerSide !== 'draw' && !r.winnerId) throw new TxnAbort('no_winner_party', op.orderNumber, stored);
          next.corrections = [
            ...(Array.isArray(stored.corrections) ? stored.corrections : []),
            { at: now, fromTime: Number(stored.finalTime), toTime: Number(op.resettle.finalSeconds), fromWinnerSide: prevSide, fromPayout: Number(stored.payout) || 0 },
          ];
          next.finalTime = Number(op.resettle.finalSeconds);
          next.winnerSide = r.winnerSide;
          next.winnerName = r.winnerName;
          next.correctedAt = now;
          next.grossWinAmount = r.winnerSide !== 'draw' ? r.amt : 0;
          next.commission = r.commission;
          next.payout = r.payout;
          next.settleTMin = band.tMin;
          next.settleTMax = band.tMax;
          if (r.winnerSide !== 'draw') {
            if (r.payout > 0) pendingCredits.push({ shortId: r.winnerId, lineUserId: r.winnerLineUserId, delta: r.payout });
          } else if (r.amt > 0) {
            if (stored.creatorId) pendingCredits.push({ shortId: stored.creatorId, lineUserId: stored.creatorLineUserId, delta: r.amt });
            if (stored.matcherId) pendingCredits.push({ shortId: stored.matcherId, lineUserId: stored.matcherLineUserId, delta: r.amt });
          }
        }

        for (const c of op.credits || []) {
          if (!(Number(c.delta) !== 0)) continue;
          const id = c.who === 'creator' ? stored.creatorId : stored.matcherId;
          const lid = c.who === 'creator' ? stored.creatorLineUserId : stored.matcherLineUserId;
          if (!id) throw new TxnAbort('party_missing', `${c.who} on ${op.orderNumber}`, stored);
          pendingCredits.push({ shortId: id, lineUserId: lid, delta: Number(c.delta) });
        }

        // Commit the fee delta alongside balances, before daily lists are capped.
        if (op.settle || op.resettle) {
          history ??= this.liveJson('COMMISSION_HISTORY') || {};
          const day = new Date((Number(next.settledAt) || now) + 7 * 3600000).toISOString().slice(0, 10);
          const bucket = history[day] ??= this.legacyFees(day);
          bucket.fees += Number(next.commission || 0) - (op.resettle ? Number(stored.commission || 0) : 0);
        }
        orders.set(op.orderNumber, next);

        // The mirror half of an auto-matched pair holds no stake and never
        // settles on its own. It is closed here, in the step that finishes its
        // partner; left as `matched_paired` it was never swept and its number
        // could never be issued again. `resolved` moves no credit.
        const pairNo = stored.pairedOrderNumber ? String(stored.pairedOrderNumber) : '';
        if (pairNo && !TERMINAL_ORDER_STATUSES.has(String(stored.status)) && TERMINAL_ORDER_STATUSES.has(String(next.status))) {
          const mirror = orders.get(pairNo) ?? this.liveJson<any>(`ORDER_${pairNo}`);
          if (mirror && String(mirror.status) === 'matched_paired' && String(mirror.pairedOrderNumber || '') === String(op.orderNumber)) {
            orders.set(pairNo, { ...mirror, status: 'resolved', settledAt: now, closedWithOrder: String(op.orderNumber) });
          }
        }
      }

      // 4. Ledger entries (deposits / withdrawals).
      let txList: any[] | null = null;
      const txResults: Record<string, any> = {};
      for (const t of spec.transactions || []) {
        if (txList === null) txList = this.liveJson<any[]>('TRANSACTIONS_LIST') || [];
        const idx = txList.findIndex((x) => x && x.id === t.id);
        if (t.insert) {
          if (idx >= 0) throw new TxnAbort('tx_exists', t.id, txList[idx]);
          // Also against the permanent records: an id that left the recent
          // list must not be created a second time over its history.
          const perm = this.liveJson<any>(`TXREC_${t.id}`);
          if (perm) throw new TxnAbort('tx_exists', t.id, perm);
          txList.unshift({ ...t.insert });
          txResults[t.id] = txList[0];
          continue;
        }
        if (idx < 0) {
          if (t.mustExist) throw new TxnAbort('tx_not_found', t.id);
          continue;
        }
        const stored = txList[idx];
        if (t.expectStatusNotIn && t.expectStatusNotIn.includes(String(stored.status))) {
          throw new TxnAbort('tx_status', String(stored.status), stored);
        }
        if (t.expectStatus && !t.expectStatus.includes(String(stored.status))) {
          throw new TxnAbort('tx_status', String(stored.status), stored);
        }
        for (const [field, want] of Object.entries(t.expectFields || {})) {
          if ((stored as any)[field] !== want) throw new TxnAbort('tx_field', field, stored);
        }
        const next = { ...stored, ...(t.patch || {}), reviewedAt: now };
        // To the front: the list keeps the newest 500 final rows, and an entry
        // finalised in place behind 500 newer ones was dropped at once.
        txList.splice(idx, 1);
        txList.unshift(next);
        txResults[t.id] = next;
        if (t.creditRequested) {
          const amt = Number(stored.requestedAmount) || 0;
          if (!(amt > 0)) throw new TxnAbort('tx_amount', String(stored.requestedAmount), stored);
          pendingCredits.push({ shortId: stored.playerId, lineUserId: stored.lineUserId, delta: amt });
        }
      }

      // 5. Balances: explicit ops, then the credits the order/tx ops produced.
      const working = new Map<string, { profile: any; before: number }>();
      const order: string[] = [];
      for (const b of [...(spec.balances || []), ...pendingCredits]) {
        const resolved = this.resolveProfile(b.shortId, b.lineUserId, spec.allowDirectoryFallback === true);
        if (!resolved) throw new TxnAbort('player_not_found', String(b.shortId || b.lineUserId || ''));
        const wkey = resolved.lineUserId && String(resolved.lineUserId).startsWith('U') ? resolved.lineUserId : resolved.shortId;
        let w = working.get(wkey);
        if (!w) {
          w = { profile: resolved, before: resolved.balance };
          working.set(wkey, w);
          order.push(wkey);
        }
        const prev = Number(w.profile.balance) || 0;
        if (typeof b.expectBefore === 'number' && Math.abs(prev - b.expectBefore) > 0.001) {
          throw new TxnAbort('stale_balance', String(prev), { balance: prev });
        }
        if (b.expectDestination) {
          const pr = w.profile;
          const have = {
            bankName: String(pr.bankName || ''),
            accountNumber: String(pr.accountNumber || pr.bankAccount || ''),
            accountName: String(pr.accountName || ''),
          };
          const want = b.expectDestination;
          if (have.bankName !== String(want.bankName || '') || have.accountNumber !== String(want.accountNumber || '') || have.accountName !== String(want.accountName || '')) {
            throw new TxnAbort('destination_changed', 'payout account changed', { destination: have });
          }
        }
        if (typeof b.set === 'number') {
          if (!Number.isFinite(b.set) || b.set < 0) throw new TxnAbort('bad_amount', String(b.set));
          w.profile.balance = money(b.set);
        } else {
          const d = Number(b.delta);
          if (!Number.isFinite(d)) throw new TxnAbort('bad_amount', String(b.delta));
          w.profile.balance = money(prev + d);
        }
        if (b.requireSufficient && w.profile.balance < 0) {
          throw new TxnAbort('insufficient', String(prev), { balance: prev });
        }
        if (b.displayName) w.profile.displayName = b.displayName;
      }

      // ── All checks passed: build the write set. ──
      const rows: Array<[string, string, number]> = [...claimRows];

      if (history) rows.push(['COMMISSION_HISTORY', JSON.stringify(history), 0]);
      for (const [no, value] of orders) rows.push([`ORDER_${no}`, JSON.stringify(value), 0]);

      const balanceResults: TxnBalanceResult[] = [];
      if (order.length > 0) {
        const list = this.liveJson<any[]>('PLAYERS_LIST') || [];
        for (const wkey of order) {
          const w = working.get(wkey)!;
          w.profile.updatedAt = now;
          w.profile._rev = this.nextRev();
          rows.push(...this.profileRows(w.profile));
          const entry = this.directoryEntry(w.profile);
          const i = list.findIndex((p) =>
            p && ((entry.lineUserId && p.lineUserId === entry.lineUserId) ||
                  (entry.shortId && (p.shortId === entry.shortId || p.id === entry.shortId)))
          );
          if (i >= 0) list[i] = { ...list[i], ...entry };
          else list.push(entry);
          balanceResults.push({
            shortId: w.profile.shortId,
            lineUserId: w.profile.lineUserId,
            displayName: w.profile.displayName,
            before: w.before,
            after: w.profile.balance,
            rev: w.profile._rev,
          });
        }
        rows.push(['PLAYERS_LIST', JSON.stringify(list), 0]);
        rows.push(['LEDGER_REV', String(this.lastRev), 0]);
      }

      if (spec.journal) {
        const jr = spec.journal;
        const moved = balanceResults.filter((b) => Math.round((b.after - b.before) * 100) !== 0);
        if (moved.length > 0 && txList === null) txList = this.liveJson<any[]>('TRANSACTIONS_LIST') || [];
        moved.forEach((b, n) => {
          const delta = money(b.after - b.before);
          let id = '';
          do {
            id = `${jr.idPrefix}${now.toString(36).toUpperCase()}${n.toString(36).toUpperCase()}${crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
          } while (txResults[id] || this.live(`TXREC_${id}`) !== null);
          const entry = {
            id,
            playerId: b.shortId,
            lineUserId: b.lineUserId,
            playerName: b.displayName,
            requestedAmount: delta,
            actualAmount: delta,
            slipRef: jr.slipRef,
            status: 'success',
            reviewReason: jr.reason.replace('{before}', String(b.before)).replace('{after}', String(b.after)).replace('{delta}', String(delta)),
            balanceBefore: b.before,
            balanceAfter: b.after,
            ...(jr.fields || {}),
            timestamp: jr.timestamp || '',
            type: jr.type,
            createdAt: now,
          };
          txList!.unshift(entry);
          txResults[id] = entry;
        });
      }

      if (spec.lists && spec.lists.length > 0) {
        const lists = new Map<string, any[]>();
        for (const l of spec.lists) {
          let arr = lists.get(l.key);
          if (!arr) {
            arr = this.liveJson<any[]>(l.key) || [];
            if (!Array.isArray(arr)) arr = [];
            lists.set(l.key, arr);
          }
          const value = l.op === 'remove' ? null : (orders.get(l.orderNumber) ?? this.liveJson<any>(`ORDER_${l.orderNumber}`));
          const filtered = l.op === 'append'
            ? arr.filter((o) => o && !(o.orderNumber === l.orderNumber && Number(o.createdAt) === Number(value?.createdAt)))
            : arr.filter((o) => o && o.orderNumber !== l.orderNumber);
          if (value) filtered.unshift(value);
          const cap = UNCAPPED_LISTS.has(l.key) ? 0 : (Number(l.cap) || 0);
          lists.set(l.key, cap > 0 ? filtered.slice(0, cap) : filtered);
        }
        for (const [key, arr] of lists) rows.push([key, JSON.stringify(arr), 0]);
      }

      // Permanent record of every entry this commit touched, and the day index.
      rows.push(...this.txRecordRows(Object.values(txResults)));

      if (txList !== null) {
        let finals = 0;
        const trimmed = txList.filter((t) => {
          if (!t) return false;
          if (OPEN_TX_STATUSES.has(String(t.status))) return true;
          finals++;
          return finals <= TX_LIST_KEEP_FINAL;
        });
        rows.push(['TRANSACTIONS_LIST', JSON.stringify(trimmed), 0]);
      }

      this.commit(rows);

      const outOrders: Record<string, any> = {};
      for (const [no, value] of orders) outOrders[no] = value;
      const result: TxnResult = {
        ok: true,
        orders: outOrders,
        balances: balanceResults,
        transactions: txResults,
        writes: rows.map(([k, v]) => [k, v] as [string, string]),
      };
      return JSON.stringify(result);
    } catch (err) {
      if (err instanceof TxnAbort) {
        return JSON.stringify({ ...empty, reason: err.reason, detail: err.detail, current: err.current });
      }
      console.error('[RocketStateDO] txn error:', err);
      return JSON.stringify({ ...empty, reason: 'error', detail: String((err as Error)?.message || err) });
    }
  }

  /**
   * Move every still-matched order of the active board into a parked in-flight
   * round, in one step, so a match landing mid-park cannot end up attached to
   * the next rocket.
   */
  async parkMatched(metaJson: string, force: boolean): Promise<string> {
    await this.ready;
    const meta = JSON.parse(metaJson);
    const now = Date.now();
    const matched = this.liveJson<any[]>('MATCHED_ORDERS_LIST') || [];
    const rows: Array<[string, string, number]> = [];
    const stamped: any[] = [];
    for (const item of matched) {
      if (!item || !item.orderNumber) continue;
      const stored = this.liveJson<any>(`ORDER_${item.orderNumber}`) || item;
      if (stored.status !== 'matched') continue;
      // The name the rocket has when it launches wins over the name it had
      // when the bet was placed (it may have been renamed in between).
      const next = { ...stored, inFlightRoundId: meta.roundId, rocketName: meta.name || stored.rocketName };
      rows.push([`ORDER_${item.orderNumber}`, JSON.stringify(next), 0]);
      stamped.push(next);
    }
    if (stamped.length === 0 && !force) {
      return JSON.stringify({ parkedRound: null, writes: [] });
    }
    const entry = { ...meta, launchedAt: now, matchedOrders: stamped };
    const inFlight = this.liveJson<any[]>('IN_FLIGHT_ROUNDS') || [];
    rows.push(['IN_FLIGHT_ROUNDS', JSON.stringify([...inFlight, entry]), 0]);
    rows.push(['MATCHED_ORDERS_LIST', JSON.stringify([]), 0]);
    this.commit(rows);
    return JSON.stringify({ parkedRound: entry, writes: rows.map(([k, v]) => [k, v]) });
  }

  /** Remove one parked round; returns it, or null if it was already gone. */
  async removeInFlight(roundId: string): Promise<string | null> {
    await this.ready;
    const inFlight = this.liveJson<any[]>('IN_FLIGHT_ROUNDS') || [];
    const target = inFlight.find((r) => r && r.roundId === roundId);
    if (!target) return null;
    this.commit([['IN_FLIGHT_ROUNDS', JSON.stringify(inFlight.filter((r) => r && r.roundId !== roundId)), 0]]);
    return JSON.stringify(target);
  }

  /** Wipe every key (Factory Reset). */
  async clear(): Promise<void> {
    await this.ready;
    this.cache.clear();
    this.ctx.storage.sql.exec('DELETE FROM state;');
  }

  // ── Refund claims ─────────────────────────────────────────────────────────

  /**
   * Take an exclusive claim on a named key. Returns true for exactly ONE caller
   * per key (until the TTL lapses, if one is given).
   *
   * A Durable Object handles one request at a time, so the read-then-write below
   * is a real compare-and-set — the only primitive in the system that can say
   * "I am the one and only actor for this", regardless of which region the
   * caller was served from or what the eventually-consistent KV caches hold.
   *
   * It exists because two separate defects needed it:
   *
   *   • Refunds. An order's status lives in `KV_ORDERS`. Every cancellation path
   *     did its own read-modify-write of it — read status → "still cancellable"
   *     → refund — so a player cancelling seconds after an admin cancel could be
   *     served the pre-cancel `pending_match` and be refunded twice.
   *
   *   • Slip credits. The same slip image can arrive more than once (the player
   *     re-sends it, LINE redelivers, or two uploads race). Crediting per
   *     verified `transRef` must happen exactly once, ever.
   *
   * Callers namespace their own keys (e.g. `REFUND:2963@1750000000000`).
   */
  async claimExclusive(claimKey: string, payloadJson: string, ttlMs: number = 0): Promise<boolean> {
    await this.ready;
    const key = `CLAIM_${claimKey}`;
    const now = Date.now();

    const existing = this.cache.get(key);
    if (existing && (!existing.exp || existing.exp > now)) {
      return false; // already claimed — the loser of the race stops here
    }

    const exp = ttlMs > 0 ? now + ttlMs : 0;
    this.cache.set(key, { v: payloadJson, exp });
    this.ctx.storage.sql.exec(
      'INSERT INTO state (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp;',
      key,
      payloadJson,
      exp
    );
    return true;
  }

  /** Read a claim back — used to audit a disputed refund or slip credit. */
  async getClaim(claimKey: string): Promise<string | null> {
    await this.ready;
    const row = this.cache.get(`CLAIM_${claimKey}`);
    if (!row) return null;
    if (row.exp && row.exp <= Date.now()) return null;
    return row.v;
  }

  // ── Housekeeping ──────────────────────────────────────────────────────────

  async alarm(): Promise<void> {
    await this.ready;
    try {
      const now = Date.now();
      const expired = this.ctx.storage.sql
        .exec('SELECT k FROM state WHERE exp > 0 AND exp <= ?;', now)
        .toArray() as unknown as Array<{ k: string }>;
      for (const row of expired) this.cache.delete(row.k);
      this.ctx.storage.sql.exec('DELETE FROM state WHERE exp > 0 AND exp <= ?;', now);
    } catch (err) {
      console.error('[RocketStateDO] alarm purge error:', err);
    }
    try {
      await this.sweepRetention();
    } catch (err) {
      console.error('[RocketStateDO] retention sweep error:', err);
    } finally {
      this.ctx.storage.setAlarm(Date.now() + 60 * 60 * 1000);
    }
  }

  /**
   * Drop finished orders and daily summaries older than RETENTION_DAYS. Only
   * terminal orders go: anything pending or matched still holds a stake. The
   * age is taken from when the order finished, falling back to when it was
   * created. Rows that are not valid JSON are left alone.
   */
  async sweepRetention(now: number = Date.now()): Promise<{ orders: number; days: number }> {
    await this.ready;
    const sql = this.ctx.storage.sql;
    const cutoff = now - RETENTION_MS;
    const terminal = [...TERMINAL_ORDER_STATUSES].map((st) => `'${st}'`).join(', ');
    const orders = sql.exec(
      `DELETE FROM state
        WHERE k GLOB 'ORDER_*' AND json_valid(v)
          AND json_extract(v, '$.status') IN (${terminal})
          AND COALESCE(json_extract(v, '$.settledAt'), json_extract(v, '$.refundedAt'),
                       json_extract(v, '$.cancelledAt'), json_extract(v, '$.updatedAt'),
                       json_extract(v, '$.createdAt'), ?) < ?;`,
      now,
      cutoff
    ).rowsWritten
      // Mirrors paired before `pairedOrderNumber` existed have nothing that
      // closes them. They hold no stake (the partner order names both players),
      // so one matched longer ago than the retention window is dropped too.
      + sql.exec(
        `DELETE FROM state
          WHERE k GLOB 'ORDER_*' AND json_valid(v)
            AND json_extract(v, '$.status') = 'matched_paired'
            AND COALESCE(json_extract(v, '$.matchedAt'), json_extract(v, '$.createdAt'), ?) < ?;`,
        now,
        cutoff
      ).rowsWritten;
    // SETTLED_DAY_<YYYY-MM-DD>: ISO dates compare as strings.
    const cutoffDay = new Date(cutoff).toISOString().slice(0, 10);
    const days = sql.exec(
      "DELETE FROM state WHERE k GLOB 'SETTLED_DAY_*' AND substr(k, 13) < ?;",
      cutoffDay
    ).rowsWritten;
    if (orders || days) console.log(`[RocketStateDO] retention: dropped ${orders} orders, ${days} daily summaries older than ${RETENTION_DAYS} days`);
    return { orders, days };
  }

  /** Operational introspection surfaced through the admin debug panel. */
  async stats(): Promise<{ keys: number; dbBytes: number; at: string }> {
    await this.ready;
    let dbBytes = 0;
    try {
      dbBytes = this.ctx.storage.sql.databaseSize;
    } catch (_) {}
    return { keys: this.cache.size, dbBytes, at: new Date().toISOString() };
  }
}