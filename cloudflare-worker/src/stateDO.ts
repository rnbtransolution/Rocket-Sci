import { DurableObject } from 'cloudflare:workers';
import { Env } from './types.js';
import { slipRefAlias, slipRefExact } from './slipRef.js';
import { isLineUserId } from './lineId.js';
import { balanceReadable, balanceInRange, stakeOf, toSatang, fromSatang, wholeSatang, amountInput } from './balance.js';
import { payoutNumberOf, splitProblem, mergeSplit } from './playerRecord.js';
import { hasDuplicateKeys } from './rawJson.js';
import { OPEN_TX_STATUSES, txStillOpen } from './txStatus.js';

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

/** The fields of an order that name its two players. */
const PARTY_FIELDS = new Set(['creatorId', 'creatorLineUserId', 'matcherId', 'matcherLineUserId']);
const PARTY_FIELDS_FOLDED = new Set([...PARTY_FIELDS].map((f) => f.toLowerCase()));

/** Order statuses that no longer hold a stake: finished, or the paired mirror of another order. */
const STAKE_FREE_STATUSES = new Set([...TERMINAL_ORDER_STATUSES, 'matched_paired']);

/** Index lists that hold live orders. They are never capped: dropping an entry strands its stake. */
const UNCAPPED_LISTS = new Set(['PENDING_ORDERS_LIST', 'MATCHED_ORDERS_LIST']);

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
  /**
   * Refuse ('invalid_line_id') when the player's owner field looks like a LINE
   * id (starts with U) but is not one. Staff money edits set it (R34-07).
   * A hand-made id that happens to start with U names itself and passes.
   */
  rejectMalformedLine?: boolean;
  /**
   * The account the caller read, by its accountId (or registeredAt for an
   * older record). A player deleted and registered again in between is a new
   * account: the op is refused ('stale_account') instead of landing on it
   * (R42-01).
   */
  expectAccount?: AccountRef;
  /**
   * For an entry that predates expectAccount: the time it was made. An
   * account opened after it (deleted and registered again since) is a
   * different one and is refused ('stale_account') (R44-01, R44-02).
   */
  openedBy?: number;
}

/** Which opening of an account a caller read (see PlayerProfile.accountId). */
export interface AccountRef { accountId?: string; registeredAt?: number }

/** Is `p` a different opening of the account than `want` names? */
function otherAccount(p: any, want: AccountRef | undefined | null): boolean {
  if (!want || typeof want !== 'object') return false;
  const have = typeof p?.accountId === 'string' ? p.accountId : '';
  const asked = typeof want.accountId === 'string' ? want.accountId : '';
  if (have || asked) return have !== asked;
  return (Number(p?.registeredAt) || 0) !== (Number(want.registeredAt) || 0);
}


/** A new account's opening id. */
function newAccountId(): string {
  return crypto.randomUUID();
}

/**
 * What a directory row says about a player's money and payout account. Two
 * rows of one player with different signatures cannot both be right
 * (R44-03, R46-07); the display name may differ.
 */
function directoryRowSignature(e: any): string {
  const bal = amountInput(e?.balance === undefined ? 0 : e.balance);
  return JSON.stringify([
    bal === null ? 'unreadable' : toSatang(bal),
    String(e?.bankName || ''), payoutNumberOf(e), String(e?.accountName || ''),
    String(e?.shortId || e?.id || ''), String(e?.lineUserId || ''),
    typeof e?.accountId === 'string' ? e.accountId : '',
  ]);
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
  /**
   * Add a new player in this commit. Refused ('player_exists') if any record
   * already holds its short id or LINE id. A balance op naming the same id
   * sets its starting credit from 0.
   */
  create?: { profile: Record<string, unknown> };
  /**
   * A one-off receipt key. Refused ('claimed') if already used. On commit the
   * DO stores CLAIM_<receipt> with the ids of the entries and the balances
   * this commit wrote, so a caller whose answer was lost can recover exactly
   * what was committed (R33-03).
   */
  receipt?: string;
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
  /**
   * Set by StateStore when the call to the Durable Object failed after it was
   * sent: the commit may or may not have happened. Never set on a refusal.
   */
  uncertain?: boolean;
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
  return fromSatang(toSatang(n));
}

/** Writes a console session may only make through asActor (see there). */
const ACTOR_CHECKED_METHODS = new Set([
  'put', 'delete', 'writeMany', 'putIfAbsent', 'compareAndPut',
  'txn', 'saveProfile', 'upsertTransaction', 'patchTransactionStatus',
  'periodClose', 'parkMatched', 'removeInFlight', 'manageGroup', 'deletePlayer', 'editPlayer',
]);

/** LINE accepts a reply token for one minute after the webhook; stop a little earlier. */
const GROUP_REPLY_TTL_MS = 50_000;
const GROUP_REPLY_MAX_TOKENS = 20;
const GROUP_REPLY_MAX_GROUPS = 50;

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
      if (txStillOpen(t)) return true;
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
   * Retired (R40-01, R40-02): always refuses, writing nothing. It saved a
   * whole profile copy, so a copy read before a delete re-created the player
   * with the balance it had, and a copy read before a payout-account change
   * put the old account back. A stored player is changed with editPlayer
   * (only the named fields, from the stored record); a LINE player is created
   * by registerLinePlayer and a console player by txn (spec.create), both
   * starting from the ledger's own values. Kept so a Worker from before this
   * change, still running during a deploy, gets a refusal and not an error.
   */
  async saveProfile(_profileJson: string, _entryJson: string, _limit = 5000, _createOnly = false): Promise<string | null> {
    await this.ready;
    return null;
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
   *            sent, a deposit waiting for review, a status that is not
   *            text) or while another close is running. A close that failed
   *            earlier is taken over (resumed) after the same check: if it
   *            had not wiped anything yet it is called off instead.
   *            Sets LEDGER_CLOSING: txn() refuses every money movement and
   *            new ledger entries are parked under CLOSE_DEFERRED_<id>, a
   *            prefix the reset never deletes, until the close ends.
   *   wipe   → delete every permanent record and day index in one SQL
   *            transaction and start a new coverage period.
   *   count  → remaining rows per prefix / key, for the final check.
   *   fence  → a revision that separates everything before from everything
   *            after, sent to the Sheets mirror with its reset (R33-04).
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
      // The same rule as the list trims: an entry whose status is not text
      // may still hold money, so it blocks the reset as an open one does,
      // instead of being wiped with its evidence (Round 55 review).
      // A resumed close is checked too (Round 58 review): a close left by an
      // earlier version never ran this check. Every version deletes the list
      // before it wipes the records, and nothing writes the list while a close
      // holds, so an entry still listed here has not been deleted yet.
      // A list stored but not readable as a list (not JSON, or JSON that is
      // not an array) may hold open entries no one can see: refuse rather
      // than delete it unread (R61-02). On a resume the close is left as it
      // is, frozen: lifting it would let new entries be written over the list.
      if (this.unreadable('TRANSACTIONS_LIST', true)) {
        return JSON.stringify({ ok: false, reason: 'list_unreadable', resumed: Boolean(closing) });
      }
      const list = this.liveJson<any[]>('TRANSACTIONS_LIST') || [];
      // position: where the entry sits in the list (from 1), so one with no
      // name and no id (a number, an empty object) can still be pointed at.
      const open = list.map((t, i) => ({ t, position: i + 1 })).filter(({ t }) => t && txStillOpen(t))
        // amountReadable: false when the stored amount is not a usable number,
        // so it is not shown as a real 0 (R65-01).
        .map(({ t, position }) => ({ id: t.id, position, status: t.status, playerName: t.playerName || '', amount: Number(t.requestedAmount) || 0, amountReadable: amountInput(t.requestedAmount) !== null, type: t.type || '' }));
      if (open.length > 0 && !closing) return JSON.stringify({ ok: false, reason: 'open_entries', open });
      if (open.length > 0) {
        // Did that close already wipe the permanent records? The wipe starts a
        // new period, so a period start at or after the close began says yes.
        const startedAt = Number(closing.firstAt ?? closing.at) || 0;
        const periodStart = Number(this.live('LEDGER_PERIOD_START')) || 0;
        if (closing.wipedAt || (startedAt > 0 && periodStart >= startedAt)) {
          // The records are gone and the list is the only evidence left:
          // neither finish the reset nor reopen money on a half-wiped ledger.
          return JSON.stringify({ ok: false, reason: 'resume_blocked', open });
        }
        // Nothing of the ledger was deleted: call the old close off, as end
        // would, so the entries can be settled, then refuse like a new reset.
        const restored = this.liftClose();
        return JSON.stringify({ ok: false, reason: 'open_entries', open, cancelledClose: true, restored });
      }
      const closeId = crypto.randomUUID();
      // firstAt: when the first close of a resumed chain began, so a later
      // resume can still tell whether the records were wiped.
      const firstAt = (closing && Number(closing.firstAt ?? closing.at)) || Date.now();
      this.commit([['LEDGER_CLOSING', JSON.stringify({ closeId, at: Date.now(), firstAt, state: 'running', resumedFrom: closing?.closeId || null, ...(closing?.wipedAt ? { wipedAt: closing.wipedAt } : {}) }), 0]]);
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
      this.commit([['LEDGER_RECORDS_SINCE', String(now), 0], ['LEDGER_PERIOD_START', String(now), 0],
        ['LEDGER_CLOSING', JSON.stringify({ ...closing, wipedAt: now }), 0]]);
      return this.periodClose('count', JSON.stringify(['TXREC_', 'TXDAY_']));
    }
    if (action === 'fence') {
      // A revision above every record written before this point and below
      // every one written after it. The Sheets mirror is told this number at
      // its reset and refuses any copy at or below it: a balance or entry from
      // before the reset that arrives late (queued, throttled, retried) can no
      // longer bring a wiped player back (R33-04). One counter, this object's
      // own, so no two clocks are compared.
      const rev = this.nextRev();
      this.commit([['LEDGER_REV', String(rev), 0], ['SHEET_FENCE_REV', String(rev), 0]]);
      return JSON.stringify({ ok: true, rev });
    }
    if (action === 'fail') {
      this.commit([['LEDGER_CLOSING', JSON.stringify({ ...closing, state: 'failed', failedAt: Date.now(), why: String(arg?.why || '').slice(0, 300) }), 0]]);
      return JSON.stringify({ ok: true });
    }
    if (action === 'end') {
      // Parked entries go into the new period, then the freeze is lifted.
      return JSON.stringify({ ok: true, restored: this.liftClose() });
    }
    return JSON.stringify({ ok: false, reason: 'bad_action' });
  }

  /** Put the entries parked during a close back in the list and lift the freeze. */
  private liftClose(): number {
    const sql = this.ctx.storage.sql;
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
    return restored.length;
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

  /** Delete keys and write rows as one storage transaction. */
  private commitWithDeletes(rows: Array<[string, string, number]>, deletes: string[]): void {
    const sql = this.ctx.storage.sql;
    const apply = () => {
      for (const key of deletes) sql.exec('DELETE FROM state WHERE k = ?;', key);
      for (const [key, value, exp] of rows) {
        sql.exec(
          'INSERT INTO state (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp;',
          key, value, exp
        );
      }
    };
    const storage: any = this.ctx.storage;
    if (typeof storage.transactionSync === 'function') storage.transactionSync(apply);
    else apply();
    for (const key of deletes) this.cache.delete(key);
    for (const [key, value, exp] of rows) this.cache.set(key, { v: value, exp });
  }

  /** Store a value only if the key is not already present (legacy KV adoption). */
  async putIfAbsent(key: string, value: string, expiresAt = 0): Promise<string> {
    await this.ready;
    const existing = this.live(key);
    if (existing !== null) return existing;
    this.commit([[key, value, Number(expiresAt) || 0]]);
    return value;
  }

  /**
   * Is the record filed under `short`, whose own owner field is `owner`, this
   * LINE user's?
   *
   * A record that names an owner answers for itself: it is this user's only
   * if it names this LINE id. A hand-made player names itself (PL123456) and
   * another LINE user names theirs, so neither can be claimed through a
   * RAW_LINE link, stale or not (audit R33-02). Only a legacy record that
   * names no owner at all falls back to RAW_LINE_<short>.
   */
  private shortBelongsTo(short: string, owner: unknown, line: string): boolean {
    const o = typeof owner === 'string' ? owner.trim() : '';
    if (o) return o === line;
    return Boolean(short) && this.live(`RAW_LINE_${short}`) === line;
  }

  /**
   * Resolve a player's authoritative profile from any identifier.
   * USER_<lineUserId> and USER_<shortId> are kept identical by every write
   * below; for legacy data where they differ, the newer `updatedAt` wins
   * (never the larger balance — a bet makes the newer balance smaller).
   *
   * Identity evidence that disagrees is refused, never resolved by picking a
   * side (R33-02): it throws TxnAbort('identity_conflict').
   */
  private resolveProfile(shortIdIn?: string | null, lineIdIn?: string | null, allowDirectory = true): any | null {
    const explicitLine = typeof lineIdIn === 'string' && lineIdIn.startsWith('U')
      ? lineIdIn
      : (typeof shortIdIn === 'string' && shortIdIn.startsWith('U') ? shortIdIn : '');
    // New short ids are PL…; players made by the old console carry a two-letter
    // id such as AB123456. Those must resolve too, or a balance op on them fails
    // with player_not_found after the profile save has already written it.
    const shortGiven = typeof shortIdIn === 'string' && shortIdIn && !shortIdIn.startsWith('U') ? shortIdIn : '';
    let short = shortGiven;
    let line = explicitLine;
    const recShort = short ? this.liveJson<any>(`USER_${short}`) : null;

    if (!line && short) {
      // Short id only. The record's own owner field decides who it is; the
      // RAW_LINE link is used only for a legacy record that names no owner,
      // or when there is no record under the short id at all.
      const owner = recShort && typeof recShort.lineUserId === 'string' ? recShort.lineUserId.trim() : '';
      if (owner) line = owner.startsWith('U') ? owner : '';
      else line = this.live(`RAW_LINE_${short}`) || '';
    }

    // An unreadable record on either key stops the lookup (R36-06).
    if (short && this.unreadable(`USER_${short}`)) throw new TxnAbort('corrupt_record', `USER_${short}`);
    if (line && this.unreadable(`USER_${line}`)) throw new TxnAbort('corrupt_record', `USER_${line}`);
    const byLine = line ? this.liveJson<any>(`USER_${line}`) : null;
    // The record filed under a LINE id must name that LINE user (or, legacy,
    // nobody). One that names another owner is not this user's account and
    // must never lead to the owner it names (R36-01).
    if (byLine && this.ownerOf(byLine) && this.ownerOf(byLine) !== line) {
      throw new TxnAbort('identity_conflict', `USER_${line} names ${this.ownerOf(byLine)}`);
    }
    // A link from a short id to a LINE user whose own record is filed under a
    // different short id is stale: refuse rather than move money to them.
    if (!explicitLine && short && byLine && typeof byLine.shortId === 'string' && byLine.shortId && byLine.shortId !== short) {
      throw new TxnAbort('identity_conflict', `${short} links to ${line}, filed under ${byLine.shortId}`);
    }
    // Both ids named, the LINE user's record is filed under another short id,
    // and the named one is held by someone else: the pair is not one player.
    // (An old short id of this user that nothing else holds still resolves to
    // their record.) R34-01: a Worker hint must never pick the account.
    if (explicitLine && shortGiven && byLine && typeof byLine.shortId === 'string' && byLine.shortId &&
        byLine.shortId !== shortGiven && this.shortHeldByOther(shortGiven, explicitLine)) {
      throw new TxnAbort('identity_conflict', `${shortGiven} is held by another player; ${explicitLine} is filed under ${byLine.shortId}`);
    }
    if (!short && byLine && typeof byLine.shortId === 'string') short = byLine.shortId;
    let byShort = short ? (short === shortGiven ? recShort : this.liveJson<any>(`USER_${short}`)) : null;
    // A short id is derived from the LINE id and can collide; never let another
    // player's short-id record stand in for this one (R32-01, R33-02).
    if (byShort && line && !this.shortBelongsTo(short, byShort.lineUserId, line)) {
      // The caller named both ids and they belong to different players.
      if (explicitLine && shortGiven) throw new TxnAbort('identity_conflict', `${shortGiven} is not ${explicitLine}'s`);
      byShort = null;
    }

    // The two records of one player must agree; the list and the reads hold
    // a pair that does not, and the ledger refuses it (R44-08).
    if (byLine && byShort) {
      const why = splitProblem(byLine, byShort);
      if (why) throw new TxnAbort('corrupt_record', why);
    }
    let profile: any = mergeSplit(byLine, byShort);

    if (!profile && allowDirectory) {
      const list = this.liveJson<any[]>('PLAYERS_LIST') || [];
      const entries = (Array.isArray(list) ? list : []).filter((p) =>
        p && typeof p === 'object' && ((line && p.lineUserId === line) ||
              (short && (p.shortId === short || p.id === short) && (!line || this.shortBelongsTo(short, p.lineUserId, line))))
      );
      // The directory is evidence only when it is unambiguous, by the same
      // rule the player list and LINE registration use (R44-03, R46-07).
      const evidence = this.directoryEvidence(entries);
      if (evidence.reason) throw new TxnAbort(evidence.reason, `directory rows of ${short || line}: ${evidence.why}`);
      const entry = entries[0];
      if (entry) {
        profile = {
          shortId: entry.shortId || entry.id || short,
          lineUserId: entry.lineUserId || line,
          displayName: entry.displayName || entry.name || 'ผู้เล่น',
          balance: amountInput(entry.balance === undefined ? 0 : entry.balance) as number,
          bankName: entry.bankName || '',
          accountNumber: payoutNumberOf(entry) || '',
          accountName: entry.accountName || entry.displayName || entry.name || '',
          registeredAt: Number(entry.registeredAt) || Date.now(),
          updatedAt: Number(entry.updatedAt) || 0,
          // Restored from the list: a new opening of the account, so a slip
          // or a screen read before can be told apart from it (R44-03).
          accountId: newAccountId(),
        };
      }
    }
    if (!profile) return null;

    profile.shortId = profile.shortId || short || (line ? `PL${line.slice(-6).toUpperCase()}` : '');
    // Only a record with no owner recorded is given this LINE id.
    const ownerNow = typeof profile.lineUserId === 'string' ? profile.lineUserId.trim() : '';
    if (!ownerNow && line) profile.lineUserId = line;
    profile.balance = Number(profile.balance) || 0;
    return profile;
  }

  /**
   * Find a LINE user's player, or register them, in one step (R33-01, R33-07).
   *
   * Everything runs inside this object between two awaits, so two
   * registrations can never pick the same short id. A short id is free only
   * when nothing holds it: no USER_ record, no RAW_LINE link and no directory
   * entry, whoever the owner. Missing data is never read as "free".
   * Returns { ok, status: 'existing' | 'restored' | 'created', profile } or
   * { ok: false, reason }.
   */
  /** Short ids a LINE user may be filed under, shortest first. */
  private lineCandidates(line: string): string[] {
    return [6, 8, 10, 12, 16, 33].map((n) => `PL${line.slice(-n).toUpperCase()}`);
  }

  /**
   * This LINE user's stored player: their own record, or a legacy one that
   * is theirs. Throws TxnAbort when the answer is not clear-cut:
   *  - corrupt_record: a record that would decide it cannot be read (R36-06);
   *  - owner_review: their LINE record names someone else (R36-01), or more
   *    than one short id is theirs (R34-04, R36-05). Every such id is counted
   *    first, the six derived candidates and any other record naming them,
   *    and only a single one is used. Nothing is merged.
   */
  private ownProfileOf(line: string): any | null {
    const resolveOrReview = (short: string | null): any => {
      try {
        const found = this.resolveProfile(short, line, false);
        if (found) return found;
      } catch (err) {
        if (err instanceof TxnAbort && err.reason === 'corrupt_record') throw err;
        throw new TxnAbort('owner_review', err instanceof TxnAbort ? err.detail : String(err));
      }
      throw new TxnAbort('owner_review', `${short || line} does not resolve`);
    };
    if (this.unreadable(`USER_${line}`)) throw new TxnAbort('corrupt_record', `USER_${line}`);
    const filed = this.liveJson<any>(`USER_${line}`);
    const owned = this.shortsOwnedBy(line);
    const linked = this.legacyLinksTo(line);
    if (filed) {
      const owner = this.ownerOf(filed);
      if (owner && owner !== line) throw new TxnAbort('owner_review', `USER_${line} names ${owner}`);
      // Any other record naming this user, or an ownerless one linked to
      // them, means the account is split: not answered with one part (R38-05).
      const mine = String(filed.shortId || '');
      const others = [...new Set([...owned, ...linked])].filter((x) => x !== mine);
      if (others.length > 0) throw new TxnAbort('owner_review', `${line} is filed under ${mine || 'no id'} and also named by ${others.join(', ')}`);
      return resolveOrReview(null);
    }
    const candidates = this.lineCandidates(line);
    const theirs = new Set<string>();
    for (const c of candidates) {
      if (this.unreadable(`USER_${c}`)) throw new TxnAbort('corrupt_record', `USER_${c}`);
      const rec = this.liveJson<any>(`USER_${c}`);
      if (rec && this.shortBelongsTo(c, rec.lineUserId, line)) theirs.add(c);
    }
    for (const s2 of owned) theirs.add(s2);
    // An ownerless record outside the derived ids, linked only by RAW_LINE:
    // a link alone never picks the account (R38-05), so a person decides.
    const linkOnly = linked.filter((x) => !candidates.includes(x) && !theirs.has(x));
    if (linkOnly.length > 0) throw new TxnAbort('owner_review', `${line} is linked to ownerless ${linkOnly.join(', ')}`);
    if (theirs.size > 1) throw new TxnAbort('owner_review', `${line} is named by ${[...theirs].join(', ')}`);
    if (theirs.size === 1) return resolveOrReview([...theirs][0]);
    return null;
  }

  /** Is anything holding this short id: a USER_ record, a RAW_LINE link or a directory entry? */
  private shortIdHeld(c: string, dir: any[]): boolean {
    return this.live(`USER_${c}`) !== null || this.live(`RAW_LINE_${c}`) !== null ||
      dir.some((p) => p && (p.shortId === c || p.id === c));
  }

  /** The owner a stored record names, trimmed ('' for none). */
  private ownerOf(rec: any): string {
    return rec && typeof rec.lineUserId === 'string' ? rec.lineUserId.trim() : '';
  }

  /**
   * Is a stored value present but unreadable (bad JSON, or the wrong shape)?
   * Such a value is evidence nobody can read yet, never "nothing there": it
   * is not written over and the step that would is refused (R36-06).
   */
  private unreadable(key: string, wantArray = false): boolean {
    const raw = this.live(key);
    if (raw === null) return false;
    try {
      const v = JSON.parse(raw);
      if (wantArray) {
        if (!Array.isArray(v)) return true;
        // Every directory row must be a player row with a usable balance.
        if (key === 'PLAYERS_LIST') {
          return v.some((r) => r !== null && (typeof r !== 'object' || Array.isArray(r) || !balanceReadable(r.balance)));
        }
        return false;
      }
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return true;
      // A player record whose balance is not a number cannot say what the
      // player holds: "bad" read as 0 was then credited or deleted (R38-06).
      return key.startsWith('USER_') && !balanceReadable(v.balance);
    } catch (_) {
      return true;
    }
  }

  /**
   * Why this player's LINE id is waiting for an owner's review, or '' when
   * it is not: the same test a registration runs (ownProfileOf), so a LINE
   * user who cannot register because their records are split cannot be
   * debited or given a new payout account by id either (R40-09). Credits
   * still land: a refund owed is never held back by the review.
   */
  private ownerReviewOf(profile: any): string {
    const line = typeof profile?.lineUserId === 'string' ? profile.lineUserId.trim() : '';
    if (!line.startsWith('U') || line === profile?.shortId) return '';
    try {
      this.ownProfileOf(line);
      return '';
    } catch (err) {
      if (err instanceof TxnAbort && err.reason === 'owner_review') return err.detail || line;
      throw err;
    }
  }

  /**
   * Is the directory unreadable for these players? The list itself must be a
   * list, every row must be a player row (a row that is not cannot be told
   * apart, so it may be theirs), and the rows naming any of these ids must
   * have a readable balance. Another player's row with a bad balance does not
   * count: the ledger updates rows in place, so that row is kept exactly as
   * it is and no longer stops every other player's credit (R40-13).
   */
  private directoryUnreadableFor(ids: string[]): boolean {
    const raw = this.live('PLAYERS_LIST');
    if (raw === null) return false;
    let v: any;
    try { v = JSON.parse(raw); } catch (_) { return true; }
    if (!Array.isArray(v)) return true;
    const want = new Set(ids.filter(Boolean));
    return v.some((r) => {
      if (r === null) return false;
      if (typeof r !== 'object' || Array.isArray(r)) return true;
      const mine = [r.shortId, r.id, r.lineUserId].some((x) => typeof x === 'string' && want.has(x.trim()));
      return mine && !balanceReadable(r.balance);
    });
  }

  /**
   * Write `entry` over every directory row of this player (any row naming one
   * of `ids`), or add it when there is none. Only the first row used to be
   * updated, so a second row of the same player kept an old name and balance
   * that the console then listed (R42-07). Other players' rows are untouched.
   */
  private upsertDirectory(list: any[], ids: string[], entry: any): void {
    const want = new Set(ids.filter(Boolean));
    let hit = false;
    list.forEach((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return;
      if ([r.shortId, r.id, r.lineUserId].some((x) => typeof x === 'string' && want.has(x.trim()))) {
        list[i] = { ...r, ...entry };
        hit = true;
      }
    });
    if (!hit) list.push(entry);
  }

  /** Refuse ('corrupt_record') if any USER_ key or the directory about to be written is unreadable. */
  private assertReadable(keys: string[]): void {
    for (const k of keys) {
      if (k === 'PLAYERS_LIST' ? this.unreadable(k, true) : (k.startsWith('USER_') && this.unreadable(k))) {
        throw new TxnAbort('corrupt_record', k);
      }
    }
  }

  /**
   * Is short id `s` held by anyone other than LINE user `line`: a record
   * naming another owner (or none, without a link to `line`), a link to
   * someone else, or a directory row that does not name `line`?
   */
  private shortHeldByOther(s: string, line: string): boolean {
    const rec = this.liveJson<any>(`USER_${s}`);
    const link = this.live(`RAW_LINE_${s}`);
    if (rec) {
      const owner = this.ownerOf(rec);
      if (owner ? owner !== line : link !== line) return true;
    }
    if (link !== null && link !== line) return true;
    const dir = this.liveJson<any[]>('PLAYERS_LIST') || [];
    return Array.isArray(dir) && dir.some((p) => p && (p.shortId === s || p.id === s) && String(p.lineUserId || '').trim() !== line);
  }

  /**
   * Would writing `profile` touch a key or a directory row that belongs to
   * another player? Returns why, or '' when every key it writes is its own or
   * free. Run on every profile the ledger, a profile save, a registration or
   * a delete is about to write, whichever way the profile was found: a short
   * id taken from a LINE record or from the directory is checked like one the
   * caller named (R34-01, R34-02).
   */
  private ownershipConflict(profile: any, dirIn?: any[]): string {
    const short = typeof profile?.shortId === 'string' ? profile.shortId : '';
    const line = typeof profile?.lineUserId === 'string' && profile.lineUserId.startsWith('U') ? profile.lineUserId : '';
    const self = line || short;
    if (line) {
      const own = this.liveJson<any>(`USER_${line}`);
      const filed = own && typeof own.shortId === 'string' ? own.shortId : '';
      if (filed && short && filed !== short) return `USER_${line} is filed under ${filed}`;
      if (own && this.ownerOf(own) && this.ownerOf(own) !== line) return `USER_${line} names ${this.ownerOf(own)}`;
    }
    if (short && short !== line) {
      const rec = this.liveJson<any>(`USER_${short}`);
      const link = this.live(`RAW_LINE_${short}`);
      const owner = this.ownerOf(rec);
      if (rec && owner && owner !== self) return `USER_${short} belongs to ${owner}`;
      if (rec && !owner && (link || '') !== line) return `USER_${short} names no owner and its link says ${link || 'nobody'}`;
      if (link !== null && link !== line) {
        // A hand-made record that names itself answers for itself (R33-02);
        // without one, the link is evidence of another holder.
        if (line || !owner) return `RAW_LINE_${short} links to ${link}`;
      }
    }
    const dir = dirIn ?? (this.liveJson<any[]>('PLAYERS_LIST') || []);
    for (const p of Array.isArray(dir) ? dir : []) {
      if (!p) continue;
      const pLine = String(p.lineUserId || '').trim();
      const pShort = String(p.shortId || '');
      if (short && (pShort === short || p.id === short) && pLine && pLine !== self) return `directory row ${short} names ${pLine}`;
      if (line && pLine === line && pShort && short && pShort !== short) return `directory lists ${line} as ${pShort}`;
    }
    return '';
  }

  /**
   * Short ids of ownerless (legacy) records whose RAW_LINE link names this
   * LINE user. Links are held in memory like the records.
   */
  private legacyLinksTo(line: string): string[] {
    const out: string[] = [];
    for (const [k, row] of this.cache.entries('RAW_LINE_')) {
      if (!k.startsWith('RAW_LINE_') || !row || row.v !== line || this.live(k) === null) continue;
      const short = k.slice('RAW_LINE_'.length);
      if (this.unreadable(`USER_${short}`)) throw new TxnAbort('corrupt_record', `USER_${short}`);
      const rec = this.liveJson<any>(`USER_${short}`);
      if (rec && !this.ownerOf(rec)) out.push(short);
    }
    return out;
  }

  /**
   * Short ids whose record names this LINE user as its owner, found by
   * reading every stored player record (all of them are held in memory). For
   * a legacy record filed under a short id that is not one of the six derived
   * from the LINE id (R34-04), or one left beside the user's own record
   * (R38-05).
   */
  private shortsOwnedBy(line: string): string[] {
    const out: string[] = [];
    for (const [k, row] of this.cache.entries('USER_')) {
      if (!k.startsWith('USER_') || k === `USER_${line}` || !row || typeof row.v !== 'string' || !row.v.includes(line)) continue;
      if (this.unreadable(k)) throw new TxnAbort('corrupt_record', k);
      const rec = this.liveJson<any>(k);
      if (rec && this.ownerOf(rec) === line) out.push(k.slice(5));
    }
    return out;
  }

  /**
   * The directory, cut back to `limit` rows by dropping the oldest rows that
   * have their own player record. A row that is the only copy of a player
   * is never dropped, so the cap can be exceeded rather than lose a balance
   * (R34-03).
   */
  private trimDirectory(list: any[], limit: number): any[] {
    const rows = (Array.isArray(list) ? list : []).filter(Boolean);
    if (!(limit > 0) || rows.length <= limit) return rows;
    let excess = rows.length - limit;
    return rows.filter((p) => {
      if (excess <= 0) return true;
      // Backed only by a record of the same player: same short id AND the
      // same owner (R36-04). A record under the same id that names someone
      // else proves nothing about this row's balance.
      const pShort = String(p.shortId || p.id || '');
      const pOwner = String(p.lineUserId || '').trim();
      const backed = Boolean(pShort) && [...new Set([pShort, pOwner].filter(Boolean))].some((id) => {
        const rec = this.liveJson<any>(`USER_${id}`);
        if (!rec || String(rec.shortId || '') !== pShort) return false;
        const owner = this.ownerOf(rec);
        return pOwner ? owner === pOwner : (!owner || owner === pShort);
      });
      if (backed) { excess--; return false; }
      return true;
    });
  }

  async registerLinePlayer(lineUserId: string, displayName = '', limit = 5000): Promise<string> {
    await this.ready;
    const line = typeof lineUserId === 'string' ? lineUserId : '';
    if (!line.startsWith('U') || line.length < 2) return JSON.stringify({ ok: false, reason: 'bad_line_id' });
    const candidates = this.lineCandidates(line);
    const list = this.liveJson<any[]>('PLAYERS_LIST') || [];
    const dir = Array.isArray(list) ? list : [];

    // 1. Already registered.
    let own: any = null;
    try {
      own = this.ownProfileOf(line);
    } catch (err) {
      if (err instanceof TxnAbort) return JSON.stringify({ ok: false, reason: err.reason, detail: err.detail });
      throw err;
    }
    // No player is created or re-filed while a Factory Reset runs: it would
    // land between the sweep and the Sheets fence (R33-04 window, Round 35).
    const closing = this.live('LEDGER_CLOSING') !== null;
    if (own && this.liveJson<any>(`USER_${line}`)) return JSON.stringify({ ok: true, status: 'existing', profile: own });
    if (closing) return JSON.stringify({ ok: false, reason: 'closing' });
    // Only the steps below write the directory, and only this player's rows
    // need to be readable for that: another player's bad row used to turn
    // every LINE user away, even ones already registered (R42-12).
    if (this.directoryUnreadableFor([line, ...candidates, own ? String(own.shortId || '') : ''])) {
      return JSON.stringify({ ok: false, reason: 'corrupt_record', detail: 'PLAYERS_LIST' });
    }
    if (own) {
      // Found only under a short id: file it under the LINE id as well, with
      // its own balance, so the ledger finds it by LINE id from now on.
      const why = this.ownershipConflict(own, dir);
      if (why) return JSON.stringify({ ok: false, reason: 'owner_review', detail: why });
      own.lineUserId = line;
      own.updatedAt = Date.now();
      own._rev = this.nextRev();
      const rows: Array<[string, string, number]> = [...this.profileRows(own)];
      this.upsertDirectory(dir, [line, String(own.shortId || '')], this.directoryEntry(own));
      rows.push(['PLAYERS_LIST', JSON.stringify(this.trimDirectory(dir, limit)), 0]);
      rows.push(['LEDGER_REV', String(this.lastRev), 0]);
      if (rows.some(([k]) => k.startsWith('USER_') && this.unreadable(k))) {
        return JSON.stringify({ ok: false, reason: 'corrupt_record' });
      }
      this.commit(rows);
      return JSON.stringify({ ok: true, status: 'restored', profile: own });
    }

    const held = (c: string) => this.shortIdHeld(c, dir);

    // 2. Listed in the directory under this LINE id, records missing: restore
    //    it with its own balance, under its own short id if that is still free.
    //    Every row of the player is evidence and must agree, by the rule the
    //    ledger uses: the first row found was taken, and two different
    //    numbers in one row came back as the first one (R46-07). Rows that
    //    agree in every field that matters are one player (R46-10).
    const entries = dir.filter((p) => p && typeof p === 'object' && p.lineUserId === line);
    const evidence = this.directoryEvidence(entries);
    if (evidence.reason) return JSON.stringify({ ok: false, reason: evidence.reason, detail: evidence.why });
    const entry = entries[0];
    let profile: any;
    let status: 'restored' | 'created';
    if (entry) {
      const listed = typeof entry.shortId === 'string' && entry.shortId ? entry.shortId : '';
      const listedFree = listed &&
        this.live(`USER_${listed}`) === null &&
        (this.live(`RAW_LINE_${listed}`) === null || this.live(`RAW_LINE_${listed}`) === line) &&
        !dir.some((p) => p && !entries.includes(p) && (p.shortId === listed || p.id === listed));
      const shortId = listedFree ? listed : candidates.find((c) => !held(c));
      if (!shortId) return JSON.stringify({ ok: false, reason: 'no_free_id' });
      profile = {
        shortId,
        lineUserId: line,
        displayName: entry.displayName || entry.name || displayName || `ผู้เล่น #${shortId.slice(-4)}`,
        balance: amountInput(entry.balance === undefined ? 0 : entry.balance) as number,
        bankName: entry.bankName || '',
        accountNumber: payoutNumberOf(entry) || '',
        accountName: entry.accountName || entry.displayName || entry.name || '',
        registeredAt: Number(entry.registeredAt) || Date.now(),
        accountId: newAccountId(),
      };
      status = 'restored';
    } else {
      // 3. New player on the first free candidate.
      const shortId = candidates.find((c) => !held(c));
      if (!shortId) return JSON.stringify({ ok: false, reason: 'no_free_id' });
      profile = {
        shortId,
        lineUserId: line,
        displayName: displayName || `ผู้เล่น #${shortId.slice(-4)}`,
        balance: 0,
        registeredAt: Date.now(),
        accountId: newAccountId(),
      };
      status = 'created';
    }
    profile.updatedAt = Date.now();
    const why = this.ownershipConflict(profile, dir);
    if (why) return JSON.stringify({ ok: false, reason: 'owner_review', detail: why });
    // A revision, so the Sheets copy of a new player is not taken for one
    // from before a Factory Reset (R33-04).
    profile._rev = this.nextRev();

    const rows: Array<[string, string, number]> = [...this.profileRows(profile)];
    this.upsertDirectory(dir, [line, String(profile.shortId || '')], this.directoryEntry(profile));
    rows.push(['PLAYERS_LIST', JSON.stringify(this.trimDirectory(dir, limit)), 0]);
    rows.push(['LEDGER_REV', String(this.lastRev), 0]);
    if (rows.some(([k]) => k.startsWith('USER_') && this.unreadable(k))) {
      return JSON.stringify({ ok: false, reason: 'corrupt_record' });
    }
    this.commit(rows);
    return JSON.stringify({ ok: true, status, profile });
  }

  /**
   * Change a player's name or payout account (R38-01). The player is found
   * from the id the console holds, by the ledger's rules, and the change is
   * written in the same step: the Worker used to read a record, follow
   * whatever owner it named and save that, so an edit for one id could land
   * on another player. Refused, with nothing written, when the id does not
   * resolve, resolves to a pair of ids that does not include it, or any key
   * the save would write is another player's or unreadable. Only the named
   * fields change; the balance is never taken from the caller.
   */
  async editPlayer(input: string, patchJson: string): Promise<string> {
    await this.ready;
    const bare = String(input || '').replace(/^(?:USER_|RAW_LINE_)/, '').trim();
    if (!bare) return JSON.stringify({ ok: false, reason: 'bad_id' });
    let patch: any;
    try { patch = JSON.parse(patchJson); } catch (_) { patch = null; }
    if (!patch || typeof patch !== 'object') return JSON.stringify({ ok: false, reason: 'bad_patch' });
    if (this.live('LEDGER_CLOSING') !== null) return JSON.stringify({ ok: false, reason: 'closing' });
    let p: any = null;
    try {
      p = this.resolveProfile(bare, null, false);
    } catch (err) {
      if (err instanceof TxnAbort) return JSON.stringify({ ok: false, reason: err.reason, detail: err.detail });
      throw err;
    }
    if (!p) return JSON.stringify({ ok: false, reason: 'not_found' });
    const why = this.ownershipConflict(p);
    if (why) return JSON.stringify({ ok: false, reason: 'identity_conflict', detail: why });
    const short = String(p.shortId || '');
    const line = typeof p.lineUserId === 'string' && p.lineUserId.startsWith('U') ? p.lineUserId : '';
    const ids = [...new Set([short, line].filter(Boolean))];
    if (!ids.includes(bare)) return JSON.stringify({ ok: false, reason: 'identity_conflict', detail: `${bare} resolves to ${ids.join('/')}` });
    if (this.directoryUnreadableFor(ids) || ids.some((id) => this.unreadable(`USER_${id}`))) {
      return JSON.stringify({ ok: false, reason: 'corrupt_record' });
    }
    // Conditions a caller from LINE sets, checked against the stored record
    // here, in the step that writes (R40-01, R40-02):
    //  - expectAccount ({accountId, registeredAt}; expectRegisteredAt in older
    //    callers): the account the caller read is still this one. A player
    //    deleted and registered again is a new account, even in the same
    //    millisecond (R42-10); a change read from the old one is refused.
    //  - ifNameIs: the name is changed only if it is still this one, so a LINE
    //    name looked up at registration does not undo a rename from the console.
    //  - ifNoAccount: the account is filled in only if no part of one is on
    //    record: a bank or a number already there, even without the rest, is
    //    never completed with another source's fields (R42-02).
    //  - expectBank: the payout account the caller read is still the one on
    //    record, so a LINE message read before a console edit does not put the
    //    older account back (R42-03).
    const expectAccount: AccountRef | null = patch.expectAccount && typeof patch.expectAccount === 'object'
      ? patch.expectAccount
      : patch.expectRegisteredAt !== undefined ? { registeredAt: Number(patch.expectRegisteredAt) || 0 } : null;
    if (otherAccount(p, expectAccount)) {
      return JSON.stringify({ ok: false, reason: 'stale', detail: 'account registered again since it was read' });
    }
    if (typeof patch.ifNameIs === 'string' && String(p.displayName || '') !== patch.ifNameIs) {
      return JSON.stringify({ ok: false, reason: 'name_changed' });
    }
    // One reader for the payout number (R44-09). Two different numbers on
    // the record count as an account: only a staff edit replaces them.
    const storedNo = payoutNumberOf(p) ?? String(p.accountNumber || '');
    const anyAccount = Boolean(String(p.bankName || '').trim() || storedNo.trim());
    if (patch.bank && patch.ifNoAccount === true && anyAccount) {
      return JSON.stringify({ ok: false, reason: 'has_account' });
    }
    if (patch.bank && patch.expectBank && typeof patch.expectBank === 'object') {
      const want = patch.expectBank;
      if (String(p.bankName || '') !== String(want.bankName || '') || storedNo !== String(want.accountNumber || '') ||
          String(p.accountName || '') !== String(want.accountName || '')) {
        return JSON.stringify({ ok: false, reason: 'bank_changed', detail: 'payout account changed since it was read' });
      }
    }
    // While a person still has to decide which records are this LINE user's,
    // the payout account does not change (R40-09).
    if (patch.bank) {
      let hold = '';
      try {
        hold = this.ownerReviewOf(p);
      } catch (err) {
        if (err instanceof TxnAbort) return JSON.stringify({ ok: false, reason: err.reason, detail: err.detail });
        throw err;
      }
      if (hold) return JSON.stringify({ ok: false, reason: 'owner_review', detail: hold });
    }
    const now = Date.now();
    if (typeof patch.displayName === 'string' && patch.displayName.trim()) p.displayName = patch.displayName.trim();
    if (patch.bank && typeof patch.bank === 'object') {
      const next = { bankName: String(patch.bank.bankName || ''), accountNumber: String(patch.bank.accountNumber || ''), accountName: String(patch.bank.accountName || '') };
      if (patch.ifNoAccount !== true) {
        // Same record of the old account as applyPayoutAccount (queueHandler).
        const digits = (v?: string) => String(v || '').replace(/\D/g, '');
        const oldNo = digits(storedNo);
        if (oldNo !== digits(next.accountNumber) || String(p.bankName || '') !== next.bankName) {
          p.previousBank = oldNo ? { bankName: p.bankName || '', accountNumber: storedNo, accountName: p.accountName || '' } : null;
          p.bankUpdatedAt = now;
          p.bankUpdatedBy = patch.by === 'player' ? 'player' : 'admin';
        }
      }
      // The three fields are one account, from one source; the old-style
      // bankAccount field follows the number so no reader finds the old one.
      Object.assign(p, next);
      if ('bankAccount' in p) p.bankAccount = next.accountNumber;
    }
    p.updatedAt = now;
    p._rev = this.nextRev();
    const entry = {
      id: short || line, name: p.displayName || 'ผู้เล่น', displayName: p.displayName || 'ผู้เล่น',
      shortId: short, lineUserId: p.lineUserId, balance: Number(p.balance) || 0,
      bankName: p.bankName || '', accountNumber: p.accountNumber || '', bankAccount: p.accountNumber || '',
      accountName: p.accountName || p.displayName || '', bankUpdatedAt: Number(p.bankUpdatedAt) || 0,
      bankUpdatedBy: p.bankUpdatedBy || '', previousBank: p.previousBank || null,
      registeredAt: p.registeredAt || now, updatedAt: now,
    };
    // The player's own row is updated in place, as the ledger does: every
    // other row, readable or not, is kept exactly as stored (R40-13).
    const list = this.liveJson<any[]>('PLAYERS_LIST') || [];
    this.upsertDirectory(list, ids, entry);
    const rows = this.profileRows(p);
    rows.push(['PLAYERS_LIST', JSON.stringify(list), 0]);
    rows.push(['LEDGER_REV', String(this.lastRev), 0]);
    this.commit(rows);
    return JSON.stringify({ ok: true, profile: p });
  }

  /**
   * The directory as the console lists it, checked against the stored
   * records (R40-12). A row is held back, with the reason, when it is not a
   * player row, its balance cannot be read, or a stored record under one of
   * its ids belongs to someone else: such a row showed another player's name
   * and balance, or "bad" as 0, as if it were an account to pay. The stored
   * list itself is not changed.
   */
  async playerDirectory(): Promise<string> {
    await this.ready;
    const raw = this.live('PLAYERS_LIST');
    if (raw === null) return JSON.stringify({ ok: true, present: false, rows: [], held: [] });
    let list: any;
    try { list = JSON.parse(raw); } catch (_) { list = null; }
    if (!Array.isArray(list)) return JSON.stringify({ ok: false, reason: 'corrupt_record' });
    const rows: any[] = [];
    const held: Array<{ id: string; reason: string }> = [];
    // One row per player, with the name and balance on record (R42-07): two
    // rows of one player used to be listed with whichever came last, so a
    // rename or a credit showed the old row's name and balance. A row with
    // no record behind it is listed as it is, unless another row of the same
    // player disagrees with it, when neither can be trusted.
    const at = new Map<string, number>();
    const keyOf: string[] = [];
    const unbacked = new Set<string>();
    const disputed = new Set<string>();
    for (const r of list) {
      if (r === null) continue;
      const why = this.directoryRowProblem(r);
      if (why) {
        held.push({ id: r && typeof r === 'object' ? String(r.shortId || r.id || r.lineUserId || '') : '', reason: why });
        continue;
      }
      const short = String(r.shortId || r.id || '').trim();
      const line = typeof r.lineUserId === 'string' && r.lineUserId.trim().startsWith('U') ? r.lineUserId.trim() : '';
      // Read as the ledger reads it: both records of the player, which must
      // agree (R44-08).
      const recLine = line ? this.liveJson<any>(`USER_${line}`) : null;
      const recShort = short ? this.liveJson<any>(`USER_${short}`) : null;
      const split = splitProblem(recLine, recShort);
      if (split) {
        held.push({ id: short || line, reason: split });
        continue;
      }
      const rec = mergeSplit(recLine, recShort);
      if (payoutNumberOf(rec || r) === null) {
        held.push({ id: short || line, reason: 'two payout numbers on one record' });
        continue;
      }
      const key = rec ? String(this.ownerOf(rec) || rec.shortId || short) : (line || short);
      const view = rec ? { ...r, ...this.directoryEntry(rec) } : r;
      const seen = at.get(key);
      if (seen === undefined) {
        at.set(key, rows.length);
        keyOf.push(key);
        rows.push(view);
        if (!rec) unbacked.add(key);
      } else if (!rec && unbacked.has(key) && directoryRowSignature(rows[seen]) !== directoryRowSignature(view)) {
        // The rule the ledger restores by: rows that differ in the payout
        // account were listed with the first one (R46-07).
        disputed.add(key);
      }
    }
    const out = rows.filter((r, i) => {
      if (!disputed.has(keyOf[i])) return true;
      held.push({ id: String(r.shortId || r.id || r.lineUserId || ''), reason: 'duplicate rows that disagree and no record' });
      return false;
    });
    return JSON.stringify({ ok: true, present: true, rows: out, held });
  }

  /**
   * Order records that still hold a stake, read from the records themselves
   * and not from the indexes: an order left out of every list (an orphan
   * 'refunding' one, R44-04) is found too. A record that cannot be read, or
   * that writes a key twice, is reported, since nobody can say what it holds.
   * Used to refuse closing a round while money is still held in it.
   */
  async ordersHoldingStake(): Promise<string> {
    await this.ready;
    const nowMs = Date.now();
    const rows = this.ctx.storage.sql
      .exec(`SELECT k, v, exp FROM state WHERE k GLOB 'ORDER_*';`)
      .toArray() as unknown as Array<{ k: string; v: string; exp: number }>;
    const open: Array<{ orderNumber: string; status: string }> = [];
    const unreadable: string[] = [];
    for (const row of rows) {
      if (row.exp && Number(row.exp) <= nowMs) continue;
      const text = String(row.v);
      let o: any;
      try { o = JSON.parse(text); } catch (_) { unreadable.push(String(row.k)); continue; }
      if (!o || typeof o !== 'object' || Array.isArray(o) || hasDuplicateKeys(text) || typeof o.status !== 'string') { unreadable.push(String(row.k)); continue; }
      if (!STAKE_FREE_STATUSES.has(String(o.status))) open.push({ orderNumber: String(row.k).slice(6), status: String(o.status) });
    }
    return JSON.stringify({ ok: true, open, unreadable });
  }

  /**
   * The directory rows of one player as evidence for restoring them, by one
   * rule for the ledger and for LINE registration (R46-07): each row must be
   * listable (playerDirectory's rule), carry at most one payout number, and
   * every row must agree on the balance, the payout account and the ids.
   * `reason` is '' when the rows can be used.
   */
  private directoryEvidence(entries: any[]): { reason: '' | 'corrupt_record' | 'identity_conflict' | 'owner_review'; why: string } {
    for (const e of entries) {
      const why = this.directoryRowProblem(e);
      if (why) return { reason: /unreadable|not a player row/.test(why) ? 'corrupt_record' : 'identity_conflict', why };
      if (payoutNumberOf(e) === null) return { reason: 'owner_review', why: 'two payout numbers in one row' };
    }
    if (entries.length > 1 && entries.some((e) => directoryRowSignature(e) !== directoryRowSignature(entries[0]))) {
      return { reason: 'owner_review', why: `${entries.length} rows disagree` };
    }
    return { reason: '', why: '' };
  }

  /** Why a directory row cannot be listed as an account, or '' (see playerDirectory). */
  private directoryRowProblem(r: any): string {
    if (typeof r !== 'object' || Array.isArray(r)) return 'not a player row';
    if (!balanceReadable(r.balance)) return 'balance unreadable';
    const short = String(r.shortId || r.id || '').trim();
    const line = typeof r.lineUserId === 'string' && r.lineUserId.trim().startsWith('U') ? r.lineUserId.trim() : '';
    if (short) {
      const rec = this.liveJson<any>(`USER_${short}`);
      if (this.unreadable(`USER_${short}`)) return `USER_${short} unreadable`;
      const owner = this.ownerOf(rec);
      if (rec && rec.shortId && String(rec.shortId) !== short) return `USER_${short} is filed as ${rec.shortId}`;
      // A row that gives S to LINE user A needs USER_S to name A. A hand-made
      // player that names itself is not A's (R42-08).
      if (rec && owner && owner !== (line || short)) return `USER_${short} belongs to ${owner}`;
    }
    if (line) {
      const rec = this.liveJson<any>(`USER_${line}`);
      if (this.unreadable(`USER_${line}`)) return `USER_${line} unreadable`;
      const owner = this.ownerOf(rec);
      if (rec && owner && owner !== line) return `USER_${line} names ${owner}`;
      if (rec && short && rec.shortId && String(rec.shortId) !== short) return `USER_${line} is filed under ${rec.shortId}`;
    }
    return '';
  }

  /**
   * Delete a player and every key that is theirs, in one step (R34-01).
   * The player is resolved with the ledger's own rules; a conflict between
   * the records, a balance on any of them (record or directory row), or an
   * input that resolves to a different player refuses the whole delete. Only
   * keys of this player are removed: a stale link never pulls another
   * player's records in. Open orders are checked in the same step, from
   * the indexes and from the order records themselves (R36-03, R38-04).
   * `dryRun` answers the same without deleting.
   */
  async deletePlayer(input: string, dryRun = false, expectAccountJson?: string): Promise<string> {
    await this.ready;
    const bare = String(input || '').replace(/^(?:USER_|RAW_LINE_)/, '').trim();
    if (!bare) return JSON.stringify({ ok: false, reason: 'bad_id' });
    if (this.live('LEDGER_CLOSING') !== null) return JSON.stringify({ ok: false, reason: 'closing' });
    let p: any = null;
    try {
      p = this.resolveProfile(bare, null, true);
    } catch (err) {
      if (err instanceof TxnAbort) return JSON.stringify({ ok: false, reason: err.reason, detail: err.detail });
      throw err;
    }
    // The account the console showed: a delete from a screen loaded before
    // the player was deleted and registered again does not remove the new
    // account (R46-04).
    const dir = this.liveJson<any[]>('PLAYERS_LIST') || [];
    const list = Array.isArray(dir) ? dir : [];
    if (expectAccountJson) {
      let want: AccountRef | null = null;
      try { want = JSON.parse(expectAccountJson); } catch (_) { want = null; }
      // A player kept only in the directory has no record of its own: the
      // profile above was rebuilt from the row with a fresh opening id, so
      // the screen's account is compared with the row it listed instead.
      // Otherwise no console could delete such a player (Round 50).
      const directoryOnly = p && ![p.shortId, p.lineUserId].some((id) => typeof id === 'string' && id && this.live(`USER_${id}`) !== null);
      // Every row of the player must be the one shown: two rows that differ
      // only in registeredAt are not both the account the screen listed, and
      // the delete removes them all (Round 51).
      const rows = directoryOnly
        ? list.filter((e) => e && typeof e === 'object' && (e.shortId === p.shortId || e.id === p.shortId))
        : [];
      // Rows that disagree with each other are a fault in the directory, not
      // a screen loaded before a reopen: refreshing would not help, so the
      // answer says what to check (Round 53).
      if (directoryOnly && rows.length > 1 && rows.some((r) => otherAccount(r, rows[0]))) {
        return JSON.stringify({ ok: false, reason: 'directory_conflict', count: rows.length, detail: 'duplicate directory rows disagree on the account' });
      }
      if (!want || typeof want !== 'object' || !p || (directoryOnly ? rows.length === 0 || rows.some((r) => otherAccount(r, want)) : otherAccount(p, want))) {
        return JSON.stringify({ ok: false, reason: 'stale', detail: 'account registered again since it was read' });
      }
    }
    let ids: string[];
    if (!p) {
      // Nothing resolves: only keys filed under the input itself go.
      ids = [bare];
    } else {
      const why = this.ownershipConflict(p, list);
      if (why) return JSON.stringify({ ok: false, reason: 'identity_conflict', detail: why });
      const short = String(p.shortId || '');
      const line = typeof p.lineUserId === 'string' && p.lineUserId.startsWith('U') ? p.lineUserId : '';
      ids = [...new Set([short, line].filter(Boolean))];
      if (!ids.includes(bare)) return JSON.stringify({ ok: false, reason: 'identity_conflict', detail: `${bare} resolves to ${ids.join('/')}` });
    }
    const idSet = new Set(ids);
    const rowsOf = list.filter((e) => e && (idSet.has(String(e.shortId || '')) || idSet.has(String(e.id || '')) ||
      (String(e.lineUserId || '').startsWith('U') && idSet.has(String(e.lineUserId)))));
    // Every copy of the balance must be readable and exactly zero, in satang.
    // A debt left by a corrected result is a balance too: it was deleted
    // because only amounts above zero were checked (R40-03), and a balance
    // too large to read was taken for zero (R40-06).
    // This player's rows must be readable; another player's bad row is kept
    // as it is and does not stop the delete (R42-12).
    if (this.directoryUnreadableFor(ids) || ids.some((id) => this.unreadable(`USER_${id}`)) ||
        rowsOf.some((e) => typeof e !== 'object' || !balanceReadable(e.balance))) {
      return JSON.stringify({ ok: false, reason: 'corrupt_record' });
    }
    const balances = [
      ...ids.map((id) => this.liveJson<any>(`USER_${id}`)?.balance),
      ...rowsOf.map((e) => e.balance),
    ].map((b) => Number(b ?? 0));
    // Exactly zero: a remainder too small to see, such as -1e-13, is still
    // not a zero balance, and writing it off is the owner's call (R46-11).
    const owing = balances.find((b) => b !== 0);
    if (owing !== undefined) return JSON.stringify({ ok: false, reason: 'has_balance', balance: owing, ids });
    // Open orders are checked here, in the same step as the delete (R36-03):
    // checked earlier in the Worker, an order placed in between was missed.
    // An order list that cannot be read stops the delete.
    // Any status that still holds a stake counts (refunding included), and
    // the order records themselves are read too, not only the indexes: an
    // order missing from them was deleted around (R38-04).
    // A status that is not text, such as ["settled"], is not a finished
    // order: String() made it read as one and the delete went through
    // (R46-08).
    const holds = (o: any) => o && (typeof o.status !== 'string' || !STAKE_FREE_STATUSES.has(o.status));
    const mentions = (v: unknown) => { const t = JSON.stringify(v) ?? ''; return ids.some((id) => t.includes(id)); };
    // An order, or an index entry, that names this player anywhere but as a
    // plain party id cannot say who staked: a creatorId stored as a list, or
    // an order wrapped in another object (R42-11). A mention in a text field
    // such as a note is not a party.
    // A field named like a party but not exactly ("creatorId " with a space)
    // is not read as one either, so it hid the player too (R46-08). And an
    // order that holds a stake but names no creator cannot say who staked.
    const partyLike = (f: string) => !PARTY_FIELDS.has(f) && PARTY_FIELDS_FOLDED.has(f.replace(/[\s_-]/g, '').toLowerCase());
    const hiddenParty = (o: any) => Object.entries(o).some(([f, v]) => v !== null && v !== undefined &&
      ((typeof v !== 'string' && (typeof v === 'object' || PARTY_FIELDS.has(f))) || partyLike(f)) && mentions(v)) ||
      (mentions(o) && !(typeof o.creatorId === 'string' && o.creatorId.trim()) && !(typeof o.creatorLineUserId === 'string' && o.creatorLineUserId.trim()));
    const open: any[] = [];
    // The index entries are checked as the records are (R44-11): a matched
    // entry with creatorId [S] was not seen as S's order.
    const fromIndex = (o: any, where: string): string => {
      if (o === null || o === undefined) return '';
      if (typeof o !== 'object' || Array.isArray(o)) return mentions(o) ? where : '';
      if (holds(o)) {
        if (hiddenParty(o)) return where;
        open.push(o);
      }
      return '';
    };
    for (const key of ['PENDING_ORDERS_LIST', 'MATCHED_ORDERS_LIST']) {
      if (this.unreadable(key, true)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: key });
      const raw = this.live(key);
      if (raw !== null && hasDuplicateKeys(raw) && (mentions(raw) || raw.includes('\\'))) {
        return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: key });
      }
      for (const o of this.liveJson<any[]>(key) || []) {
        const bad = fromIndex(o, key);
        if (bad) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: bad });
      }
    }
    if (this.unreadable('IN_FLIGHT_ROUNDS', true)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'IN_FLIGHT_ROUNDS' });
    const flightRaw = this.live('IN_FLIGHT_ROUNDS');
    if (flightRaw !== null && hasDuplicateKeys(flightRaw) && (mentions(flightRaw) || flightRaw.includes('\\'))) {
      return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'IN_FLIGHT_ROUNDS' });
    }
    for (const r of this.liveJson<any[]>('IN_FLIGHT_ROUNDS') || []) {
      if (!r) continue;
      if (typeof r !== 'object' || (r.matchedOrders !== undefined && !Array.isArray(r.matchedOrders))) {
        return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'IN_FLIGHT_ROUNDS' });
      }
      for (const o of r.matchedOrders || []) {
        if (o === null || o === undefined) continue;
        if (typeof o !== 'object' || Array.isArray(o)) {
          if (mentions(o)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'IN_FLIGHT_ROUNDS' });
          continue;
        }
        // A parked pair holds both stakes whatever its status says.
        if (hiddenParty(o)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'IN_FLIGHT_ROUNDS' });
        open.push(o);
      }
    }
    // The order records are read as decoded JSON, not matched as text: an
    // id written with a JSON escape (PL\u0031...) or a record stored as a
    // list was missed by a text search (R40-08). Only records that could hide
    // an id are decoded: one that contains an id as written, any escape at
    // all, or does not start as an object. Every other record is a plain
    // object whose text would show the id if it named it.
    const nowMs = Date.now();
    const terms = ids.map((id) => `instr(v, ?) > 0`).join(' OR ');
    const rows = this.ctx.storage.sql
      .exec(`SELECT k, v, exp FROM state WHERE k GLOB 'ORDER_*' AND (${terms} OR instr(v, '\\') > 0 OR substr(ltrim(v), 1, 1) <> '{');`, ...ids)
      .toArray() as unknown as Array<{ k: string; v: string; exp: number }>;
    const partyOf = (o: any) => [o?.creatorId, o?.creatorLineUserId, o?.matcherId, o?.matcherLineUserId]
      .some((x) => typeof x === 'string' && idSet.has(x.trim()));
    for (const row of rows) {
      if (row.exp && Number(row.exp) <= nowMs) continue;
      const text = String(row.v);
      let o: any;
      try { o = JSON.parse(text); } catch (_) {
        // Cannot be decoded: it stops the delete if it could name this player.
        if (ids.some((id) => text.includes(id)) || text.includes('\\')) {
          return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: String(row.k) });
        }
        continue;
      }
      if (!o || typeof o !== 'object' || Array.isArray(o)) {
        // Not an order record: it stops the delete if, decoded, it names this player.
        if (mentions(o)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: String(row.k) });
        continue;
      }
      // A record that writes a key twice and could name this player is
      // refused before its status is trusted: "status":"matched" then
      // "status":"settled" read as settled and let the delete through
      // (R44-11), as a first creatorId of S overridden by a later one did
      // (R42-11).
      if ((ids.some((id) => text.includes(id)) || text.includes('\\')) && hasDuplicateKeys(text)) {
        return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: String(row.k) });
      }
      if (holds(o)) {
        if (hiddenParty(o)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: String(row.k) });
        open.push(o); // kept only if this player is a party, below
      }
    }
    // One order found in an index and on record is one order (R40-08): two
    // live orders never share a number (a create over an open one is refused).
    const mineBy = new Map<string, any>();
    open.forEach((o, i) => {
      if (!partyOf(o)) return;
      const key = String(o.orderNumber ?? '') || `#${i}`;
      if (!mineBy.has(key)) mineBy.set(key, o);
    });
    const mine = [...mineBy.values()];
    if (mine.length > 0) return JSON.stringify({ ok: false, reason: 'open_orders', orders: mine.slice(0, 5).map((o) => o.orderNumber), count: mine.length, ids });
    // A payout still reserved or being sent holds this player's money too:
    // the balance reads 0 once it is all reserved, so the delete went
    // through, and after a reopen the reservation could neither be cancelled
    // to the right account nor closed (Round 49 backlog). Checked in the same
    // step as the delete; open entries are never trimmed from the list.
    if (this.unreadable('TRANSACTIONS_LIST', true)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'TRANSACTIONS_LIST' });
    const txListRaw = this.liveJson<any[]>('TRANSACTIONS_LIST');
    if (txListRaw !== null && !Array.isArray(txListRaw)) return JSON.stringify({ ok: false, reason: 'orders_unreadable', detail: 'TRANSACTIONS_LIST' });
    const payouts = (txListRaw || []).filter((t) => t && typeof t === 'object' && t.slipRef === 'ADMIN_PAYOUT'
      && (typeof t.status !== 'string' || t.status === 'reserved' || t.status === 'sending')
      && [t.playerId, t.lineUserId].some((x) => typeof x === 'string' && idSet.has(x.trim())));
    if (payouts.length > 0) return JSON.stringify({ ok: false, reason: 'open_payouts', payouts: payouts.slice(0, 5).map((t) => t.id), count: payouts.length, ids });
    const keys = ids.flatMap((id) => [`USER_${id}`, `RAW_LINE_${id}`]);
    if (dryRun) return JSON.stringify({ ok: true, dryRun: true, ids, keys });
    const kept = list.filter((e) => !rowsOf.includes(e));
    this.commitWithDeletes(kept.length !== list.length ? [['PLAYERS_LIST', JSON.stringify(kept), 0]] : [], keys);
    return JSON.stringify({ ok: true, ids, keys, removedFromDirectory: list.length - kept.length });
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
      // One reader for the payout number: a number kept only in the older
      // bankAccount field is not dropped (R44-09).
      accountNumber: payoutNumberOf(profile) || '',
      bankAccount: payoutNumberOf(profile) || '',
      accountName: profile.accountName || profile.displayName || '',
      accountId: typeof profile.accountId === 'string' ? profile.accountId : '',
      bankUpdatedAt: Number(profile.bankUpdatedAt) || 0,
      bankUpdatedBy: profile.bankUpdatedBy || '',
      previousBank: profile.previousBank || null,
      // As stored, 0 when unknown: the console sends it back as proof of the
      // account it showed, and a made-up date never matched (R46-09).
      registeredAt: Number(profile.registeredAt) || 0,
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
      if (spec.receipt && this.live(`CLAIM_${spec.receipt}`) !== null) throw new TxnAbort('claimed', spec.receipt);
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
      // A side of an order is credited by whichever ids it carries. A side
      // that must have staked and carries neither id stops the commit: the
      // order was being closed with its stake never returned (R38-02).
      const partyCredit = (stored: any, side: 'creator' | 'matcher', delta: number, required: boolean, reason = 'order_party_missing') => {
        const sid = typeof stored[`${side}Id`] === 'string' ? stored[`${side}Id`].trim() : '';
        const lid = typeof stored[`${side}LineUserId`] === 'string' ? stored[`${side}LineUserId`].trim() : '';
        if (!sid && !lid) {
          if (required) throw new TxnAbort(reason, `${stored.orderNumber || '?'} has no ${side}`, stored);
          return;
        }
        pendingCredits.push({ shortId: sid || undefined, lineUserId: lid || undefined, delta } as TxnBalanceOp);
      };
      // The winner of a decided side is paid, or a paid result taken back, by
      // whichever ids that side carries, the same rule as a refund: an order
      // that names its players only by LINE id used to stop at no_winner_party
      // (R40-05).
      const winnerOf = (stored: any, side: string): 'creator' | 'matcher' => (stored.side === side ? 'creator' : 'matcher');
      const named = (v: unknown) => typeof v === 'string' && v.trim() !== '';
      // A matched order is between two different players, on a real side
      // (R42-05). A refund paid both stakes to one player named twice; a side
      // that is neither low nor high paid the matcher whichever way it went;
      // and with the losing side's ids gone a result was paid with no proof
      // the other stake was ever taken.
      const sideNamed = (stored: any, side: 'creator' | 'matcher') => named(stored[`${side}Id`]) || named(stored[`${side}LineUserId`]);
      // Both players of a pair must be found, by every id the order holds,
      // before either is paid. A loser named by T and by another player's
      // LINE id, or by a short id with no player, was resolved to '' and the
      // winner was paid with no proof of who lost (R44-07).
      const partyProfiles = new Map<string, any>();
      const playerKeyOf = (stored: any, side: 'creator' | 'matcher', no: string): string => {
        const sid = named(stored[`${side}Id`]) ? stored[`${side}Id`].trim() : '';
        const lid = named(stored[`${side}LineUserId`]) ? stored[`${side}LineUserId`].trim() : '';
        let r: any;
        try {
          r = this.resolveProfile(sid || undefined, lid || undefined, spec.allowDirectoryFallback === true);
        } catch (err) {
          if (err instanceof TxnAbort) throw new TxnAbort('order_party_conflict', `${no} ${side}: ${err.reason} ${err.detail}`, stored);
          throw err;
        }
        // Not found: the same answer a credit gives, so the ledger looks in
        // the directory once before refusing.
        if (!r) {
          throw spec.allowDirectoryFallback === true
            ? new TxnAbort('order_party_missing', `${no} ${side} ${sid || lid} has no player`, stored)
            : new TxnAbort('player_not_found', `${no} ${side} ${sid || lid}`, stored);
        }
        const owner = typeof r.lineUserId === 'string' ? r.lineUserId.trim() : '';
        // Each id the order gives for the side names this same player.
        if ((lid && owner && owner !== lid) || (sid && r.shortId && String(r.shortId) !== sid && sid !== owner)) {
          throw new TxnAbort('order_party_conflict', `${no} ${side} ids ${sid}/${lid} are not one player`, stored);
        }
        partyProfiles.set(`${no}:${side}`, r);
        return owner.startsWith('U') ? owner : String(r.shortId || '');
      };
      // Which opening of each player's account the order was settled with.
      // A correction moves money only between those same openings: undoing
      // an old result charged a player deleted and registered again under
      // the same id with the old account's winnings (R46-01). An order
      // settled before this was recorded is checked by time instead: an
      // account opened after the order was settled is not the one paid.
      const accountOf = (r: any) => (typeof r?.accountId === 'string' ? r.accountId : '');
      const recordOpenings = (next: any, no: string) => {
        next.creatorAccountId = accountOf(partyProfiles.get(`${no}:creator`));
        next.matcherAccountId = accountOf(partyProfiles.get(`${no}:matcher`));
      };
      const assertSameOpenings = (stored: any, no: string) => {
        const settledAt = Number(stored.settledAt) || Number(stored.matchedAt) || Number(stored.createdAt) || 0;
        for (const side of ['creator', 'matcher'] as const) {
          const r = partyProfiles.get(`${no}:${side}`);
          const want = stored[`${side}AccountId`];
          if (typeof want === 'string') {
            if (accountOf(r) !== want) throw new TxnAbort('stale_account', `${no} ${side} was registered again since the order was settled`, stored);
          } else if (settledAt > 0 && (Number(r?.registeredAt) || 0) > settledAt) {
            throw new TxnAbort('stale_account', `${no} ${side} was registered after the order was settled`, stored);
          }
        }
      };
      const assertTwoParties = (stored: any, no: string) => {
        if (!sideNamed(stored, 'creator') || !sideNamed(stored, 'matcher')) {
          throw new TxnAbort('order_party_missing', `${no} does not name both players`, stored);
        }
        const c = [stored.creatorId, stored.creatorLineUserId].filter(named).map((x: string) => x.trim());
        const m = [stored.matcherId, stored.matcherLineUserId].filter(named).map((x: string) => x.trim());
        const ck = playerKeyOf(stored, 'creator', no);
        if (c.some((x) => m.includes(x)) || ck === playerKeyOf(stored, 'matcher', no)) {
          throw new TxnAbort('order_party_conflict', `${no} names the same player on both sides`, stored);
        }
      };
      const assertSide = (stored: any, no: string) => {
        if (stored.side !== 'low' && stored.side !== 'high') throw new TxnAbort('order_field', `${no} side=${String(stored.side)}`, stored);
      };
      for (const op of spec.orders || []) {
        const key = `ORDER_${op.orderNumber}`;
        // A stored order whose text writes a key twice says two things: the
        // amount 100 then 700 was refunded as 700 (R46-02). It is refused
        // before any value from it is used. So is a status that is not text
        // (R46-08).
        if (!orders.has(op.orderNumber)) {
          const raw = this.live(key);
          if (raw !== null && hasDuplicateKeys(raw)) throw new TxnAbort('corrupt_record', `${key} writes a key twice`);
        }
        const stored = orders.get(op.orderNumber) ?? this.liveJson<any>(key);
        if (stored && !op.create && typeof stored.status !== 'string') {
          throw new TxnAbort('corrupt_record', `${key} status is not text`, stored);
        }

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
        // A refund or a result moves the stored stake, so it must be one: an
        // amount that reads "oops" was taken for 0 and the order closed with
        // nothing returned or paid (R40-04).
        const movesStake = Boolean(op.refund || op.settle || op.resettle);
        const stake = movesStake ? stakeOf(stored.amount) : null;
        if (movesStake && stake === null) throw new TxnAbort('bad_amount', `${op.orderNumber} amount ${String(stored.amount)}`, stored);
        const amt = movesStake ? stake! : Number(stored.amount) || 0;

        if (op.refund) {
          next.status = 'cancelled';
          next.refundedAt = now;
          // The creator always staked. The matcher staked once the order was
          // matched, which the record shows by its status, or (an old
          // 'refunding' record) by a matcher or a match time. An open order
          // that still names a matcher or a match time contradicts itself:
          // refunding both sides there paid a stake that may never have been
          // taken, so a person decides (R40-04).
          const status = String(stored.status);
          const matchShown = named(stored.matcherId) || named(stored.matcherLineUserId) || Boolean(stored.matchedAt);
          if ((status === 'pending_match' || status === 'pending_hold') && matchShown) {
            throw new TxnAbort('order_party_conflict', `${op.orderNumber} is ${status} but names a matcher`, stored);
          }
          const matcherStaked = status === 'matched' || (status === 'refunding' && matchShown);
          if (matcherStaked && amt > 0) assertTwoParties(stored, op.orderNumber);
          if (amt > 0) {
            partyCredit(stored, 'creator', amt, true);
            if (matcherStaked) partyCredit(stored, 'matcher', amt, true);
          }
        }

        if (op.settle) {
          assertSide(stored, op.orderNumber);
          assertTwoParties(stored, op.orderNumber);
          const r = this.computeSettlement(stored, op.settle);
          if (r.winnerSide !== 'draw' && !r.winnerId && !r.winnerLineUserId) {
            throw new TxnAbort('no_winner_party', op.orderNumber, stored);
          }
          next.status = 'settled';
          recordOpenings(next, op.orderNumber);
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
            if (r.payout > 0) partyCredit(stored, winnerOf(stored, r.winnerSide), r.payout, true, 'no_winner_party');
          } else if (r.amt > 0) {
            partyCredit(stored, 'creator', r.amt, true);
            partyCredit(stored, 'matcher', r.amt, true);
          }
        }

        if (op.resettle) {
          if (String(stored.status) !== 'settled') throw new TxnAbort('order_status', String(stored.status), stored);
          assertSide(stored, op.orderNumber);
          assertTwoParties(stored, op.orderNumber);
          assertSameOpenings(stored, op.orderNumber);
          // 1. Undo what the stored result paid, from the stored values only.
          const prevSide = String(stored.winnerSide || '');
          // The record must agree with itself before it is undone (R44-06): a
          // fee written as text was taken for "no fee" and then any payout in
          // range passed, and a "draw" stored with a flight time outside the
          // draw band, or with a payout, was undone as a draw.
          const feeGiven = stored.commission !== undefined && stored.commission !== null && stored.commission !== '';
          if (feeGiven && stakeOf(stored.commission) === null) {
            throw new TxnAbort('bad_amount', `${op.orderNumber} commission ${String(stored.commission)} cannot be read`, stored);
          }
          const storedTime = stored.finalTime === undefined || stored.finalTime === null || stored.finalTime === '' ? null : Number(stored.finalTime);
          if (storedTime !== null) {
            const was = Number.isFinite(storedTime) ? this.computeSettlement(stored, {
              finalSeconds: storedTime,
              tMin: Number(stored.settleTMin) > 0 ? Number(stored.settleTMin) : op.resettle.tMin,
              tMax: Number(stored.settleTMax) > 0 ? Number(stored.settleTMax) : op.resettle.tMax,
              commissionRate: 0,
            } as TxnSettleSpec).winnerSide : null;
            if (was !== prevSide) {
              throw new TxnAbort('order_field', `${op.orderNumber} winnerSide=${prevSide} does not fit finalTime ${String(stored.finalTime)}`, stored);
            }
          }
          if (prevSide === 'draw') {
            const paidDraw = stored.payout === undefined || stored.payout === null || stored.payout === '' ? 0 : stakeOf(stored.payout);
            if (paidDraw !== 0 || (feeGiven && stakeOf(stored.commission) !== 0)) {
              throw new TxnAbort('bad_amount', `${op.orderNumber} a draw stored with payout ${String(stored.payout)} / fee ${String(stored.commission)}`, stored);
            }
          }
          if (prevSide === 'draw') {
            if (amt > 0) {
              partyCredit(stored, 'creator', -amt, true);
              partyCredit(stored, 'matcher', -amt, true);
            }
          } else if (prevSide === 'low' || prevSide === 'high') {
            const who = winnerOf(stored, prevSide);
            // What the result paid is taken back only when the record proves
            // it: a missing or null payout was taken for 0, so the old winner
            // kept the money and the new one was paid as well (R42-04). A win
            // pays the stake back plus the loser's stake less the fee, so the
            // payout lies between one and two stakes, and equals two stakes
            // less the stored fee when the fee is on record.
            const paid = stored.payout === undefined || stored.payout === null || stored.payout === '' ? null : stakeOf(stored.payout);
            const fee = stakeOf(stored.commission);
            const fits = paid !== null && (amt > 0
              ? toSatang(paid) >= toSatang(amt) && toSatang(paid) <= 2 * toSatang(amt) && (fee === null || toSatang(paid) === 2 * toSatang(amt) - toSatang(fee))
              : paid === 0);
            if (!fits) throw new TxnAbort('bad_amount', `${op.orderNumber} payout ${String(stored.payout)} is not what a ${amt} stake paid`, stored);
            if (!named(stored[`${who}Id`]) && !named(stored[`${who}LineUserId`])) throw new TxnAbort('no_winner_party', op.orderNumber, stored);
            if (paid! > 0) partyCredit(stored, who, -paid!, true, 'no_winner_party');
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
          if (r.winnerSide !== 'draw' && !r.winnerId && !r.winnerLineUserId) throw new TxnAbort('no_winner_party', op.orderNumber, stored);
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
            if (r.payout > 0) partyCredit(stored, winnerOf(stored, r.winnerSide), r.payout, true, 'no_winner_party');
          } else if (r.amt > 0) {
            partyCredit(stored, 'creator', r.amt, true);
            partyCredit(stored, 'matcher', r.amt, true);
          }
        }

        for (const c of op.credits || []) {
          if (!(Number(c.delta) !== 0)) continue;
          partyCredit(stored, c.who === 'creator' ? 'creator' : 'matcher', Number(c.delta), true, 'party_missing');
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
          // Credited only to the account the slip arrived for: the one the
          // entry names, or for an older entry one already open when it was
          // made (R44-02).
          const ref = stored.accountRef && typeof stored.accountRef === 'object' ? stored.accountRef : null;
          pendingCredits.push({
            shortId: stored.playerId, lineUserId: stored.lineUserId, delta: amt,
            ...(ref ? { expectAccount: ref } : Number(stored.createdAt) > 0 ? { openedBy: Number(stored.createdAt) } : {}),
          });
        }
      }

      // 5. Balances: explicit ops, then the credits the order/tx ops produced.
      const working = new Map<string, { profile: any; before: number }>();
      const order: string[] = [];
      const reviewed = new Set<string>();

      // A new player, created in this same commit (spec.create). The profile
      // and its starting credit, with the audit entry, land together or not
      // at all: there is no moment where the account exists at 0 and the
      // credit is still to come (audit R32-03, 19 Dec 2026).
      let created: { wkey: string; shortId: string; line: string } | null = null;
      if (spec.create) {
        const c = spec.create.profile || {};
        let cShort = typeof c.shortId === 'string' ? c.shortId.trim() : '';
        const cLine = typeof c.lineUserId === 'string' && c.lineUserId.startsWith('U') ? c.lineUserId : '';
        const dir = this.liveJson<any[]>('PLAYERS_LIST') || [];
        // A LINE user who already has a player (also a legacy record filed
        // only under a short id) is not created twice.
        if (cLine && this.ownProfileOf(cLine)) throw new TxnAbort('player_exists', cLine);
        // A LINE player's short id is chosen here, by the same rule as a
        // registration from LINE, so the two can never pick the same one
        // (R33-01, R33-07).
        if (!cShort && cLine) {
          cShort = this.lineCandidates(cLine).find((x) => !this.shortIdHeld(x, Array.isArray(dir) ? dir : [])) || '';
          if (!cShort) throw new TxnAbort('no_free_id', cLine);
        }
        if (!cShort) throw new TxnAbort('bad_spec', 'create needs a shortId');
        const taken =
          this.live(`USER_${cShort}`) !== null || this.live(`RAW_LINE_${cShort}`) !== null ||
          (cLine && this.live(`USER_${cLine}`) !== null) ||
          (Array.isArray(dir) && dir.some((p) => p && (p.shortId === cShort || p.id === cShort || (cLine && p.lineUserId === cLine))));
        if (taken) throw new TxnAbort('player_exists', cShort);
        const profile: any = {
          ...c,
          shortId: cShort,
          lineUserId: cLine || cShort,
          displayName: String(c.displayName || 'ผู้เล่นใหม่'),
          balance: 0,
          registeredAt: Number(c.registeredAt) || now,
          accountId: newAccountId(),
        };
        delete profile._rev;
        const wkey = cLine || cShort;
        working.set(wkey, { profile, before: 0 });
        order.push(wkey);
        created = { wkey, shortId: cShort, line: cLine };
      }

      for (const b of [...(spec.balances || []), ...pendingCredits]) {
        let wkey: string;
        let resolved: any = null;
        if (created && ((b.shortId && b.shortId === created.shortId) || (created.line && b.lineUserId === created.line))) {
          // One matching id is not enough: every id the op names must be the
          // new player's, or a credit for S/A lands on a new S/B (R38-03).
          const own = created.line || created.shortId;
          if ((b.shortId && b.shortId !== created.shortId) || (b.lineUserId && b.lineUserId !== own)) {
            throw new TxnAbort('identity_conflict', `${b.shortId || ''}/${b.lineUserId || ''} is not the new ${created.shortId}/${own}`);
          }
          wkey = created.wkey;
        } else {
          resolved = this.resolveProfile(b.shortId, b.lineUserId, spec.allowDirectoryFallback === true);
          if (!resolved) throw new TxnAbort('player_not_found', String(b.shortId || b.lineUserId || ''));
          wkey = resolved.lineUserId && String(resolved.lineUserId).startsWith('U') ? resolved.lineUserId : resolved.shortId;
          // Every key this commit will write for the player must be theirs or
          // free, however the profile was found (R34-01, R34-02).
          if (!working.has(wkey)) {
            const why = this.ownershipConflict(resolved);
            if (why) throw new TxnAbort('identity_conflict', why);
          }
          if (b.rejectMalformedLine) {
            const owner = String(resolved.lineUserId || '');
            if (owner.startsWith('U') && owner !== resolved.shortId && !isLineUserId(owner)) {
              throw new TxnAbort('invalid_line_id', owner);
            }
          }
        }
        let w = working.get(wkey);
        if (!w) {
          w = { profile: resolved, before: resolved.balance };
          working.set(wkey, w);
          order.push(wkey);
        }
        if (b.expectAccount && otherAccount(w.profile, b.expectAccount)) {
          throw new TxnAbort('stale_account', `${String(w.profile.shortId || '')} was opened again since it was read`);
        }
        if (typeof b.openedBy === 'number' && (Number(w.profile.registeredAt) || 0) > b.openedBy) {
          throw new TxnAbort('stale_account', `${String(w.profile.shortId || '')} was opened after the entry was made`);
        }
        const prev = Number(w.profile.balance) || 0;
        if (typeof b.expectBefore === 'number' && Math.abs(prev - b.expectBefore) > 0.001) {
          throw new TxnAbort('stale_balance', String(prev), { balance: prev });
        }
        if (b.expectDestination) {
          const pr = w.profile;
          const number = payoutNumberOf(pr);
          if (number === null) throw new TxnAbort('corrupt_record', 'two payout numbers on one record');
          const have = {
            bankName: String(pr.bankName || ''),
            accountNumber: number,
            accountName: String(pr.accountName || ''),
          };
          const want = b.expectDestination;
          if (have.bankName !== String(want.bankName || '') || have.accountNumber !== String(want.accountNumber || '') || have.accountName !== String(want.accountName || '')) {
            throw new TxnAbort('destination_changed', 'payout account changed', { destination: have });
          }
        }
        // Worked in integer satang: added as baht, a balance near the ceiling
        // moved by 2 satang for +0.01 (R42-09).
        // An amount finer than a satang is refused, not rounded: a set of
        // 1.005 was stored as 1 and a delta of -0.005 as nothing (R44-10).
        if (typeof b.set === 'number') {
          if (!Number.isFinite(b.set) || b.set < 0 || !balanceInRange(b.set) || !wholeSatang(b.set)) throw new TxnAbort('bad_amount', String(b.set));
          w.profile.balance = money(b.set);
        } else {
          const d = Number(b.delta);
          if (!Number.isFinite(d) || !balanceInRange(d) || !wholeSatang(d)) throw new TxnAbort('bad_amount', String(b.delta));
          if (!balanceInRange(prev) || !wholeSatang(prev)) throw new TxnAbort('corrupt_record', `balance ${String(w.profile.balance)}`);
          w.profile.balance = fromSatang(toSatang(prev) + toSatang(d));
        }
        // A result the ledger cannot hold exactly is refused, never stored:
        // past the range it rounds, and as Infinity JSON writes null (R40-06).
        if (!balanceInRange(w.profile.balance)) throw new TxnAbort('bad_amount', `balance ${w.profile.balance}`);
        if (b.requireSufficient && w.profile.balance < 0) {
          throw new TxnAbort('insufficient', String(prev), { balance: prev });
        }
        // Money out of an account whose owner is still under review waits for
        // that review (R40-09): a debit, a lower set, or a payout.
        if (resolved && !reviewed.has(wkey) && (w.profile.balance < prev || b.expectDestination)) {
          reviewed.add(wkey);
          const hold = this.ownerReviewOf(w.profile);
          if (hold) throw new TxnAbort('owner_review', hold);
        }
        if (b.displayName) w.profile.displayName = b.displayName;
      }

      // Two players in one commit must not write the same key (R36-02): each
      // was checked against what is stored, not against each other.
      if (order.length > 0) {
        const claimedBy = new Map<string, string>();
        for (const wkey of order) {
          const pr = working.get(wkey)!.profile;
          const keys = [...this.profileRows(pr).map(([k]) => k), pr.shortId ? `DIR:${pr.shortId}` : ''].filter(Boolean);
          for (const k of keys) {
            const prev = claimedBy.get(k);
            if (prev !== undefined && prev !== wkey) throw new TxnAbort('identity_conflict', `${k} claimed by ${prev} and ${wkey}`);
            claimedBy.set(k, wkey);
          }
        }
        this.assertReadable([...claimedBy.keys()].filter((k) => k.startsWith('USER_')));
        const touched = order.flatMap((wkey) => {
          const pr = working.get(wkey)!.profile;
          return [String(pr.shortId || ''), String(pr.lineUserId || '')];
        });
        if (this.directoryUnreadableFor(touched)) throw new TxnAbort('corrupt_record', 'PLAYERS_LIST');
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
          this.upsertDirectory(list, [String(entry.shortId || ''), String(entry.lineUserId || '')], entry);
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
          const delta = fromSatang(toSatang(b.after) - toSatang(b.before));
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

      if (spec.receipt) {
        rows.push([`CLAIM_${spec.receipt}`, JSON.stringify({
          committed: true,
          at: now,
          transactions: Object.keys(txResults),
          // A copy of each entry as committed (with its revision), so a late
          // recovery can mirror it even if its record cannot be read (R34-06).
          entries: Object.values(txResults),
          balances: balanceResults.map((b) => ({ shortId: b.shortId, lineUserId: b.lineUserId, before: b.before, after: b.after, rev: b.rev })),
        }), now + 30 * 86_400_000]);
      }

      if (txList !== null) {
        let finals = 0;
        const trimmed = txList.filter((t) => {
          if (!t) return false;
          if (txStillOpen(t)) return true;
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

  // ── Unused group reply tokens ─────────────────────────────────────────────
  // Memory only: no storage writes, and losing them just means the next card
  // is pushed. Neither method awaits, so one token never goes out twice.
  private groupReplies = new Map<string, Array<{ token: string; at: number }>>();

  async offerGroupReply(groupId: string, token: string, at: number): Promise<void> {
    if (!groupId || !token || !(Date.now() - at < GROUP_REPLY_TTL_MS)) return;
    const list = this.groupReplies.get(groupId) || [];
    if (list.some((r) => r.token === token)) return;
    list.push({ token, at });
    list.sort((a, b) => a.at - b.at);
    this.groupReplies.delete(groupId); // re-insert, so the map runs oldest-used first
    this.groupReplies.set(groupId, list.slice(-GROUP_REPLY_MAX_TOKENS));
    if (this.groupReplies.size > GROUP_REPLY_MAX_GROUPS) {
      this.groupReplies.delete(this.groupReplies.keys().next().value as string);
    }
  }

  /** Newest first: the one least likely to have expired by the time LINE sees it. */
  async takeGroupReply(groupId: string): Promise<string | null> {
    const newest = this.groupReplies.get(groupId)?.pop();
    if (newest && Date.now() - newest.at < GROUP_REPLY_TTL_MS) return newest.token;
    this.groupReplies.delete(groupId); // empty, or everything left is older still
    return null;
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