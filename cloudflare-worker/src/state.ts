import { Env } from './types.js';
import { evaluateRateLimit, RateLimitDecision } from './auth.js';
import type { TxnSpec, TxnResult } from './stateDO.js';

export type { TxnSpec, TxnResult, TxnBalanceResult } from './stateDO.js';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * StateStore — KV-compatible façade over the strongly-consistent Durable Object
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The rest of the codebase talks to state through a small `get` / `put` /
 * `delete` / `list` surface that mirrors the Workers KV API, so switching the
 * backing store required no behavioural changes at ~170 call sites.
 *
 * Properties:
 *  1. STRONGLY CONSISTENT reads — every write is immediately visible to every
 *     reader (fixes the up-to-60s cross-region KV propagation delay that made
 *     LINE OA deposits/withdrawals appear late in the Admin Console).
 *  2. ZERO-DOWNTIME MIGRATION — on a miss the façade falls back to the legacy KV
 *     namespace and self-heals the Durable Object, so all pre-existing player
 *     profiles, ledgers and order lists are adopted automatically on first read.
 *  3. FAIL-SAFE — if the DO binding is missing or the RPC errors, the façade
 *     degrades transparently to plain KV instead of breaking the platform.
 *  4. COLD MIRROR — durable keys are still written back to KV in the background,
 *     preserving the historical backup/rollback/Sheets-merge behaviour.
 */

/** Name of the single global state object. All traffic funnels through it. */
const DO_NAME = 'rocket-global-state';

/**
 * High-churn / purely ephemeral bookkeeping keys. These never fall back to KV on
 * a miss (a miss is the normal case) and are never mirrored, which keeps KV write
 * volume and read volume at exactly the levels it was before this change.
 */
const EPHEMERAL_PREFIXES = [
  'SEEN_EVENT_',
  'LAST_LINE_',
  'LAST_DELIVERY_DEBUG',
  'LAST_ORDER_CREATE_DEBUG',
  'LAST_WEBHOOK_ERROR',
  'CACHED_LINE_QUOTA',
  'GAS_SYNC_',
  'GROUP_',
];

export interface StatePutOptions {
  expirationTtl?: number;
  expiration?: number;
}

export interface StateListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
}

export interface StateListResult {
  keys: Array<{ name: string }>;
  list_complete: boolean;
  cursor?: string;
}

function isEphemeral(key: string): boolean {
  for (const prefix of EPHEMERAL_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function toExpiryMillis(opts?: StatePutOptions): number | undefined {
  if (!opts) return undefined;
  if (typeof opts.expiration === 'number' && opts.expiration > 0) {
    return Date.now() + opts.expiration * 1000;
  }
  if (typeof opts.expirationTtl === 'number' && opts.expirationTtl > 0) {
    return Date.now() + opts.expirationTtl * 1000;
  }
  return undefined;
}

interface DOStub {
  get(key: string): Promise<string | null>;
  asActor(actor: AdminActor, method: string, args: unknown[]): Promise<any>;
  compareAndPut(key: string, expected: string | null, value: string): Promise<boolean>;
  manageGroup(id: string, action: string, name?: string): Promise<{ approved: boolean; writes: Array<[string, string]> }>;
  commissionHistory(): Promise<Record<string, { fees: number; partial: boolean }>>;
  multi(keys: string[]): Promise<Array<string | null>>;
  put(key: string, value: string, expiresAt?: number): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(prefix?: string): Promise<string[]>;
  clear(): Promise<void>;
  upsertTransaction(txJson: string, limit?: number): Promise<string>;
  claimExclusive(claimKey: string, payloadJson: string, ttlMs?: number): Promise<boolean>;
  getClaim(claimKey: string): Promise<string | null>;
  offerGroupReply(groupId: string, token: string, at: number): Promise<void>;
  takeGroupReply(groupId: string): Promise<string | null>;
  patchTransactionStatus(txId: string, status: string, reviewReason: string, actualAmount?: number | null): Promise<string | null>;
  appendChatLog(logJson: string, limit?: number): Promise<void>;
  dmAppend(userId: string, entryJson: string, displayName: string | null, threadLimit?: number, inboxLimit?: number): Promise<void>;
  dmMarkRead(userId: string): Promise<void>;
  writeMany(entries: Array<[string, string]>, expiresAt?: number): Promise<void>;
  saveProfile(profileJson: string, entryJson: string, limit?: number, createOnly?: boolean): Promise<string | null>;
  registerLinePlayer(lineUserId: string, displayName?: string): Promise<string>;
  periodClose(action: string, argJson?: string): Promise<string>;
  storageStats(limitMb?: number): Promise<string>;
  txn(specJson: string): Promise<string>;
  putIfAbsent(key: string, value: string, expiresAt?: number): Promise<string>;
  deletePlayer(input: string, dryRun?: boolean, expectAccount?: string): Promise<string>;
  editPlayer(input: string, patchJson: string): Promise<string>;
  playerDirectory(): Promise<string>;
  ordersHoldingStake(): Promise<string>;
  parkMatched(metaJson: string, force: boolean): Promise<string>;
  removeInFlight(roundId: string): Promise<string | null>;
  rateLimit(key: string): Promise<{ count: number; resetAt: number }>;
  setRateLimit(key: string, value: { count: number; resetAt: number }): Promise<void>;
  clearRateLimit(key: string): Promise<void>;
  stats(): Promise<{ keys: number; dbBytes: number; at: string }>;
}

export class StateStore {
  private readonly env: Env;
  /** Set once the binding is known to be missing entirely (never retry per call). */
  private bindingMissing = false;
  /** Short circuit-breaker timestamp when DO throws a runtime/quota error so fallback calls don't stall. */
  private doCircuitOpenUntil = 0;
  /** Isolate-scoped claim cache used as a first-line atomic guard when DO falls back to KV. */
  private static fallbackClaims = new Map<string, { v: string; exp: number }>();

  constructor(env: Env) {
    this.env = env;
  }

  /**
   * Resolve the Durable Object stub, or null when it cannot be used.
   *
   * The stub is intentionally NOT cached across calls. A Durable Object stub
   * holds an I/O context belonging to the request that created it, and Workers
   * forbids using that context on behalf of a later request — an isolate is
   * reused for many requests, so caching the stub would make every call after
   * the first fail with "Cannot perform I/O on behalf of a different request".
   * `getByName()` is a cheap, synchronous id lookup, so resolving per call is
   * effectively free.
   */
  /**
   * The signed-in admin this store acts for, set per console request by
   * withAdminActor(). Its writes go through the Durable Object's asActor, which
   * re-checks the login in the same step as the write, and never fall back to
   * KV (Codex Round 14).
   */
  private get actor(): AdminActor | null {
    return ((this.env as any).__adminActor as AdminActor | undefined) || null;
  }

  private stub(): DOStub | null {
    const raw = this.rawStub();
    const actor = this.actor;
    if (!raw || !actor) return raw;
    return new Proxy(raw as any, {
      get(target, prop) {
        const value = target[prop];
        if (typeof prop === 'string' && ACTOR_CHECKED.has(prop)) {
          return (...args: unknown[]) => target.asActor(actor, prop, args);
        }
        return typeof value === 'function' ? (...args: unknown[]) => target[prop](...args) : value;
      },
    }) as DOStub;
  }

  /**
   * Set when a write in this console request was refused. The request handler
   * turns the whole response into a refusal, even if some helper on the way
   * caught the error and carried on.
   */
  writeRefused: '' | 'actor_revoked' | 'auth_store_unavailable' = '';

  /** Never lets a refused admin write turn into a KV fallback. */
  private noFallback(err: unknown): void {
    const msg = String((err as Error)?.message || err || '');
    if (msg.includes('actor_revoked')) {
      this.writeRefused = 'actor_revoked';
      throw new Error('actor_revoked');
    }
    if (this.actor) {
      this.writeRefused ||= 'auth_store_unavailable';
      throw new Error('auth_store_unavailable');
    }
  }

  private rawStub(): DOStub | null {
    if (this.bindingMissing) return null;
    if (this.doCircuitOpenUntil > Date.now()) return null;
    try {
      const ns = (this.env as any).ROCKET_STATE as DurableObjectNamespace | undefined;
      if (!ns) {
        this.bindingMissing = true;
        return null;
      }
      const rawStub = typeof (ns as any).getByName === 'function'
        ? (ns as any).getByName(DO_NAME)
        : ns.get(ns.idFromName(DO_NAME));
      return rawStub as unknown as DOStub;
    } catch (err) {
      console.warn('[StateStore] Durable Object binding unavailable, falling back to KV:', err);
      this.bindingMissing = true;
      return null;
    }
  }

  private tripCircuit(err: unknown): void {
    const msg = String((err as Error)?.message || err || '');
    if (msg.includes('exceeded') || msg.includes('limit') || msg.includes('quota') || msg.includes('storage')) {
      this.doCircuitOpenUntil = Date.now() + 15_000;
    }
  }

  async manageGroup(id: string, action: 'observe' | 'approve' | 'activate' | 'block' | 'forget' | 'check', name?: string) {
    const stub = this.stub();
    let failure: unknown = new Error('Group authorization unavailable');
    if (stub) {
      try {
        const result = await stub.manageGroup(id, action, name);
        if (result.writes.length) await this.mirror(result.writes);
        return result.approved;
      } catch (err) {
        this.tripCircuit(err);
        failure = err;
      }
    }
    // Durable Object unavailable (e.g. daily request quota). Answering
    // "is this group approved?" from the KV copy keeps the bot talking in
    // approved groups; it changes nothing, so it can never approve a group.
    // Changes (approve, remove, leave) still fail loudly.
    if (action === 'check' || action === 'observe') {
      console.warn(`[StateStore] manageGroup(${action}) using KV copy:`, failure);
      return this.approvedInKv(id);
    }
    throw failure;
  }

  /** Read-only: is `id` an approved group according to the KV copy? */
  private async approvedInKv(id: string): Promise<boolean> {
    try {
      const [groupsRaw, active, blockedRaw] = await Promise.all([
        this.env.KV_CACHE.get('LINE_GROUPS'),
        this.env.KV_CACHE.get('ACTIVE_GROUP_ID'),
        this.env.KV_CACHE.get('BLOCKED_LINE_GROUPS'),
      ]);
      const blocked: unknown = blockedRaw ? JSON.parse(blockedRaw) : [];
      if (Array.isArray(blocked) && blocked.includes(id)) return false;
      if ((active || '').trim() === id) return true;
      const groups: unknown = groupsRaw ? JSON.parse(groupsRaw) : [];
      return Array.isArray(groups) && groups.some((g: any) => g && g.id === id);
    } catch (_) {
      return false;
    }
  }

  async commissionHistory() {
    const stub = this.stub();
    if (!stub) throw new Error('Commission history unavailable');
    return stub.commissionHistory();
  }

  // ── get ──────────────────────────────────────────────────────────────────

  async get(key: string): Promise<string | null> {
    const stub = this.stub();
    if (!stub) return this.env.KV_CACHE.get(key);

    try {
      const value = await stub.get(key);
      if (value !== null && value !== undefined) return value;
    } catch (err) {
      this.tripCircuit(err);
      console.warn(`[StateStore] DO get failed for ${key}, using KV:`, err);
      return this.env.KV_CACHE.get(key);
    }

    // A miss in the DO means the key does not exist. Reads used to adopt the
    // KV value on a miss (a KV → DO migration aid), but KV keeps serving a
    // deleted value for up to a minute, so a deleted key — every player after
    // a Factory Reset — came back from the stale mirror. KV is copied into a
    // fresh DO once, at its first boot (see RocketStateDO), and never again.
    return null;
  }

  /**
   * Reads for money decisions: the Durable Object or an error. Never the KV
   * mirror, which can be stale or missing and would look like "no record".
   */
  async multiStrict(keys: string[]): Promise<Array<string | null>> {
    const stub = this.stub();
    if (!stub) throw new Error('ledger unavailable');
    if (keys.length === 0) return [];
    return stub.multi(keys);
  }

  /** Measure the Durable Object's storage (see RocketStateDO.storageStats). */
  async storageStats(limitMb: number): Promise<any> {
    const stub = this.stub();
    if (!stub) throw new Error('Durable Object unavailable');
    return JSON.parse(await stub.storageStats(limitMb));
  }

  /**
   * Factory Reset steps in the Durable Object (see RocketStateDO.periodClose).
   * DO only: there is no KV fallback that could report a deletion it did not do.
   */
  async periodClose(action: 'begin' | 'wipe' | 'count' | 'fence' | 'fail' | 'end', arg: unknown = []): Promise<any> {
    const stub = this.stub();
    if (!stub) throw new Error('Durable Object unavailable');
    return JSON.parse(await stub.periodClose(action, JSON.stringify(arg)));
  }

  async getStrict(key: string): Promise<string | null> {
    return (await this.multiStrict([key]))[0] ?? null;
  }

  /**
   * Batched read. One RPC for the whole key set instead of N round-trips —
   * used by the dashboard hot path where every millisecond counts.
   * Falls back to per-key reads if the DO cannot serve the batch.
   */
  async multi(keys: string[]): Promise<Array<string | null>> {
    const stub = this.stub();
    if (!stub || keys.length === 0) {
      return Promise.all(keys.map((k) => this.env.KV_CACHE.get(k)));
    }
    try {
      return await stub.multi(keys);
    } catch (err) {
      this.tripCircuit(err);
      console.warn('[StateStore] DO multi failed, falling back to per-key reads:', err);
      return Promise.all(keys.map((k) => this.get(k)));
    }
  }

  // ── Atomic hot-path mutations ───────────────────────────────────────────
  // Each returns true when the Durable Object handled it atomically. When it
  // returns false the caller keeps using its original read-modify-write code,
  // so behaviour is unchanged if the DO is unavailable.

  /** Insert-or-update a transaction, newest-first. */
  async upsertTransaction(tx: unknown): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      const serialized = await stub.upsertTransaction(JSON.stringify(tx));
      if (!isEphemeral('TRANSACTIONS_LIST')) {
        this.env.KV_CACHE.put('TRANSACTIONS_LIST', serialized).catch(() => {});
      }
      return true;
    } catch (err) {
      this.noFallback(err);
      this.tripCircuit(err);
      console.warn('[StateStore] atomic upsertTransaction failed:', err);
      return false;
    }
  }

  /** Move a transaction to a new status/reason/amount. */
  async patchTransactionStatus(
    txId: string,
    status: string,
    reviewReason: string,
    actualAmount?: number | null
  ): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      const serialized = await stub.patchTransactionStatus(txId, status, reviewReason, actualAmount);
      if (serialized === null) return false; // no such transaction — caller handles
      if (!isEphemeral('TRANSACTIONS_LIST')) {
        this.env.KV_CACHE.put('TRANSACTIONS_LIST', serialized).catch(() => {});
      }
      return true;
    } catch (err) {
      this.noFallback(err);
      this.tripCircuit(err);
      console.warn('[StateStore] atomic patchTransactionStatus failed:', err);
      return false;
    }
  }

  /** Append to the CHAT_LOGS feed. */
  async appendChatLog(log: unknown): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      await stub.appendChatLog(JSON.stringify(log));
      return true;
    } catch (err) {
      this.tripCircuit(err);
      console.warn('[StateStore] atomic appendChatLog failed:', err);
      return false;
    }
  }

  /** Append a message to a player's admin chat thread (Durable Object only). */
  async dmAppend(userId: string, entry: unknown, displayName: string | null): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      await stub.dmAppend(userId, JSON.stringify(entry), displayName);
      return true;
    } catch (err) {
      this.tripCircuit(err);
      console.warn('[StateStore] dmAppend failed:', err);
      return false;
    }
  }

  /** Zero a player's unread count in the admin chat inbox. */
  async dmMarkRead(userId: string): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      await stub.dmMarkRead(userId);
      return true;
    } catch (err) {
      this.tripCircuit(err);
      return false;
    }
  }

  /**
   * Take an exclusive claim on a named key. True for the first caller only.
   *
   * Primary path: strongly-consistent Durable Object compare-and-set.
   * Fallback path (when DO RPC is unavailable due to Free Tier quota or mock test
   * environments without DO): synchronous isolate-memory claim check + KV_CACHE
   * persistence so single-use claims (MATCH, REFUND, SLIP) remain enforced
   * without deadlocking live operations.
   */
  async claimExclusive(claimKey: string, payload: unknown, ttlMs: number = 0): Promise<boolean> {
    const payloadJson = JSON.stringify(payload);
    const stub = this.stub();
    if (stub) {
      try {
        const claimed = await stub.claimExclusive(claimKey, payloadJson, ttlMs);
        // Webhook-dedup claims and once-only group notice markers are
        // high-volume and short-lived; they are not worth a KV write each.
        if (claimed && !claimKey.startsWith('EVENT:') && !claimKey.startsWith('NOTICE:')) {
          const now = Date.now();
          const exp = ttlMs > 0 ? now + ttlMs : 0;
          StateStore.fallbackClaims.set(claimKey, { v: payloadJson, exp });
          const kvOpts = ttlMs > 0 ? { expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000)) } : undefined;
          this.env.KV_CACHE.put(`CLAIM_${claimKey}`, payloadJson, kvOpts as any).catch(() => {});
        }
        return claimed;
      } catch (err) {
        this.tripCircuit(err);
        console.warn(`[StateStore] DO claim "${claimKey}" failed, using fallback claim guard:`, err);
      }
    }

    // Fallback claim guard (isolate memory + KV_CACHE) when DO is unavailable
    if (!this.env?.KV_CACHE) {
      console.error(`[StateStore] claim "${claimKey}" unavailable (no DO and no KV_CACHE) — refusing`);
      return false;
    }
    const now = Date.now();
    const mem = StateStore.fallbackClaims.get(claimKey);
    if (mem && (!mem.exp || mem.exp > now)) {
      return false;
    }
    try {
      const existingKv = await this.env.KV_CACHE.get(`CLAIM_${claimKey}`);
      if (existingKv !== null && existingKv !== undefined) {
        StateStore.fallbackClaims.set(claimKey, { v: existingKv, exp: ttlMs > 0 ? now + ttlMs : 0 });
        return false;
      }
      const exp = ttlMs > 0 ? now + ttlMs : 0;
      StateStore.fallbackClaims.set(claimKey, { v: payloadJson, exp });
      const kvOpts = ttlMs > 0 ? { expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000)) } : undefined;
      await this.env.KV_CACHE.put(`CLAIM_${claimKey}`, payloadJson, kvOpts as any);
      return true;
    } catch (kvErr) {
      console.error(`[StateStore] fallback claim "${claimKey}" failed — refusing:`, kvErr);
      return false;
    }
  }

  /** Keep an unused group reply token for the next group card. Best effort. */
  async offerGroupReply(groupId: string, token: string, at: number): Promise<void> {
    try {
      await this.stub()?.offerGroupReply(groupId, token, at);
    } catch (err) {
      this.tripCircuit(err);
    }
  }

  /** An unused reply token for this group, handed out once, or null (caller pushes). */
  async takeGroupReply(groupId: string): Promise<string | null> {
    try {
      return (await this.stub()?.takeGroupReply(groupId)) || null;
    } catch (err) {
      this.tripCircuit(err);
      return null;
    }
  }

  /** Inspect a claim (audit / diagnostics). */
  async getClaim(claimKey: string): Promise<unknown | null> {
    const stub = this.stub();
    if (stub) {
      try {
        const raw = await stub.getClaim(claimKey);
        if (raw) return JSON.parse(raw);
      } catch (err) {
        this.tripCircuit(err);
      }
    }
    const now = Date.now();
    const mem = StateStore.fallbackClaims.get(claimKey);
    if (mem && (!mem.exp || mem.exp > now)) {
      try { return JSON.parse(mem.v); } catch { return null; }
    }
    try {
      const rawKv = await this.env.KV_CACHE.get(`CLAIM_${claimKey}`);
      return rawKv ? JSON.parse(rawKv) : null;
    } catch {
      return null;
    }
  }

  /**
   * Atomically persist a player profile across all of its keys (LINE user id,
   * short id, raw-line mapping) together with its PLAYERS_LIST directory entry.
   * This is the single call that keeps the Admin Console balance and the LINE OA
   * balance from drifting apart.
   *
   * CRITICAL: Always mirror USER_<lineUserId>, USER_<shortId>, RAW_LINE_<shortId>,
   * AND PLAYERS_LIST to KV_CACHE so that if the Durable Object ever trips quota or
   * falls back to KV_CACHE mid-round, KV_CACHE never serves a stale pre-bet balance!
   */
  /**
   * Find or register a LINE user's player in the Durable Object, atomically
   * (R33-01, R33-07). No KV fallback: if the store cannot answer, this throws,
   * and nothing is treated as free or as registered (R33 invariants 7, 8).
   */
  /** Change a player's name or payout account in the Durable Object (see RocketStateDO.editPlayer). No KV fallback. */
  async editPlayer(input: string, patch: Record<string, unknown>): Promise<any> {
    const stub = this.stub();
    if (!stub) throw new Error('state store offline');
    return JSON.parse(await stub.editPlayer(input, JSON.stringify(patch)));
  }

  /**
   * The directory with rows that conflict with the stored records held back
   * (see RocketStateDO.playerDirectory). null without the Durable Object.
   */
  async playerDirectory(): Promise<{ ok: boolean; rows?: any[]; held?: Array<{ id: string; reason: string }>; reason?: string } | null> {
    const stub = this.stub();
    if (!stub) return null;
    return JSON.parse(await stub.playerDirectory());
  }

  /** Order records still holding a stake (see RocketStateDO.ordersHoldingStake), or null with no Durable Object. */
  async ordersHoldingStake(): Promise<{ ok: boolean; open: Array<{ orderNumber: string; status: string }>; unreadable: string[] } | null> {
    const stub = this.stub();
    if (!stub) return null;
    return JSON.parse(await stub.ordersHoldingStake());
  }

  /** Delete a player atomically in the Durable Object (see RocketStateDO.deletePlayer). No KV fallback. */
  async deletePlayer(input: string, dryRun = false, expectAccount?: { accountId?: string; registeredAt?: number }): Promise<any> {
    const stub = this.stub();
    if (!stub) throw new Error('state store offline');
    return JSON.parse(await stub.deletePlayer(input, dryRun, expectAccount ? JSON.stringify(expectAccount) : undefined));
  }

  async registerLinePlayer(lineUserId: string, displayName = ''): Promise<{ ok: boolean; status?: string; reason?: string; profile?: any }> {
    const stub = this.stub();
    if (!stub) throw new Error('state store offline');
    return JSON.parse(await stub.registerLinePlayer(lineUserId, displayName));
  }

  async saveProfile(profile: unknown, entry: unknown, createOnly = false): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      const p0 = profile as any;
      const saved = createOnly
        ? await stub.saveProfile(JSON.stringify(profile), JSON.stringify(entry), 5000, true)
        : await stub.saveProfile(JSON.stringify(profile), JSON.stringify(entry));
      if (!saved) return false;
      // The DO keeps the stored balance; reflect it back to the caller's object.
      const stored = JSON.parse(saved);
      // The stored balance and the revision this save was given, so the
      // caller's Sheets copy carries it (Round 35 notes).
      if (p0 && typeof p0 === 'object') {
        p0.balance = stored.balance;
        if (stored._rev) p0._rev = stored._rev;
      }
      const profileJson = saved;
      // Cold KV mirror of ALL profile keys + PLAYERS_LIST so fallback reads are 100% consistent.
      const p = profile as any;
      const mirrorTasks: Promise<any>[] = [];
      if (p && typeof p.lineUserId === 'string' && p.lineUserId.startsWith('U')) {
        mirrorTasks.push(this.env.KV_CACHE.put(`USER_${p.lineUserId}`, profileJson).catch(() => {}));
      }
      if (p && p.shortId) {
        mirrorTasks.push(this.env.KV_CACHE.put(`USER_${p.shortId}`, profileJson).catch(() => {}));
        if (typeof p.lineUserId === 'string' && p.lineUserId.startsWith('U')) {
          mirrorTasks.push(this.env.KV_CACHE.put(`RAW_LINE_${p.shortId}`, p.lineUserId).catch(() => {}));
        }
      }
      const mirror = await this.get('PLAYERS_LIST');
      if (mirror !== null) {
        mirrorTasks.push(this.env.KV_CACHE.put('PLAYERS_LIST', mirror).catch(() => {}));
      }
      await Promise.all(mirrorTasks);
      return true;
    } catch (err) {
      this.noFallback(err);
      this.tripCircuit(err);
      console.warn('[StateStore] atomic saveProfile failed:', err);
      return false;
    }
  }

  // ── Atomic ledger ────────────────────────────────────────────────────────

  /**
   * The authoritative order record. Orders used to live only in KV_ORDERS,
   * which is eventually consistent — a status written in one region could read
   * back stale in another for up to a minute, which is how an order could be
   * both matched and cancelled. The DO copy is now the record; KV_ORDERS is an
   * audit mirror only and is never read back into the DO (see `get`).
   */
  async getOrder(orderNumber: string): Promise<any | null> {
    const key = `ORDER_${orderNumber}`;
    const stub = this.stub();
    if (stub) {
      try {
        const raw = await stub.get(key);
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        this.tripCircuit(err);
        console.warn(`[StateStore] DO order read failed for ${key}, using KV:`, err);
      }
    }
    const raw = await this.env.KV_ORDERS.get(key);
    return raw ? JSON.parse(raw) : null;
  }

  /**
   * Run a ledger transaction in the Durable Object.
   *
   * FAILS CLOSED: if the Durable Object cannot be reached, nothing moves and
   * the result says `unavailable`. Credit is real money; a degraded KV path
   * cannot do an atomic check-and-debit, so it must not be attempted.
   */
  async txn(spec: TxnSpec): Promise<TxnResult> {
    const fail = (reason: string, detail = ''): TxnResult =>
      ({ ok: false, reason, detail, orders: {}, balances: [], transactions: {}, writes: [] });
    const stub = this.stub();
    if (!stub) return fail('unavailable', 'state store offline');

    try {
      // Fast path: one RPC. Records already live in the Durable Object.
      let result = JSON.parse(await stub.txn(JSON.stringify(spec))) as TxnResult;

      // A player missing their USER_ keys may still be listed in PLAYERS_LIST:
      // retry once letting the DO resolve them from that directory. The retry
      // re-runs every check from scratch.
      if (!result.ok && result.reason === 'player_not_found') {
        result = JSON.parse(await stub.txn(JSON.stringify({ ...spec, allowDirectoryFallback: true }))) as TxnResult;
      }

      if (result.ok) await this.mirror(result.writes);
      return result;
    } catch (err) {
      if (String((err as Error)?.message || err).includes('actor_revoked')) {
        this.writeRefused = 'actor_revoked';
        return fail('actor_revoked', 'login retired or changed');
      }
      this.tripCircuit(err);
      console.error('[StateStore] txn failed:', err);
      // The request reached (or may have reached) the Durable Object: it can
      // have committed with only the answer lost. Callers must not report
      // this as "nothing changed" (audit R32-02, 19 Dec 2026).
      return { ...fail('unavailable', String((err as Error)?.message || err)), uncertain: true };
    }
  }

  /**
   * Settle whether a ledger commit that carried the claim `claimKey` happened,
   * after its answer was lost. If the claim is stored, it committed. If not,
   * a void marker is stored under the same key, so that commit can no longer
   * land later (it would be refused as already claimed): it did not happen.
   * 'unknown' when the Durable Object cannot be reached to tell.
   */
  async settleReceipt(claimKey: string): Promise<{ state: 'committed' | 'not_committed' | 'unknown'; payload?: any }> {
    const stub = this.stub();
    if (!stub) return { state: 'unknown' };
    const key = `CLAIM_${claimKey}`;
    const marker = JSON.stringify({ void: true, at: Date.now() });
    try {
      // Kept as long as a committed receipt (30 days). A commit carrying this
      // receipt is in flight for seconds, never days, so the marker outlives
      // anything it has to stop; it no longer accumulates forever.
      const stored = await stub.putIfAbsent(key, marker, Date.now() + 30 * 86_400_000);
      if (stored === marker) return { state: 'not_committed' };
      let payload: any = null;
      try { payload = JSON.parse(stored); } catch (_) { payload = null; }
      // A void marker from an earlier settle means it never committed.
      if (payload && payload.void === true) return { state: 'not_committed' };
      return { state: 'committed', payload };
    } catch (err) {
      console.error('[StateStore] settleReceipt failed:', err);
      return { state: 'unknown' };
    }
  }


  /** Copy committed rows to KV: orders awaited (audit tools read KV_ORDERS), the rest best-effort. */
  private async mirror(writes: Array<[string, string]>): Promise<void> {
    const orderPuts: Promise<unknown>[] = [];
    for (const [key, value] of writes || []) {
      if (key.startsWith('ORDER_')) {
        orderPuts.push(this.env.KV_ORDERS.put(key, value).catch(() => {}));
      } else if (!isEphemeral(key) && !key.startsWith('TXREC_') && !key.startsWith('TXDAY_') && key !== 'LEDGER_REV') {
        // The permanent ledger records stay in the Durable Object only: one
        // KV write per entry would spend the KV write quota for no reader.
        this.env.KV_CACHE.put(key, value).catch(() => {});
      }
    }
    await Promise.all(orderPuts);
  }

  /** Write a key only if it does not exist yet. Returns the value now stored. */
  async putIfAbsent(key: string, value: string): Promise<string> {
    const stub = this.stub();
    if (!stub && this.actor) { this.writeRefused ||= 'auth_store_unavailable'; throw new Error('auth_store_unavailable'); }
    if (stub) {
      try {
        return await stub.putIfAbsent(key, value);
      } catch (err) {
        this.noFallback(err);
        this.tripCircuit(err);
      }
    }
    const existing = await this.env.KV_CACHE.get(key);
    if (existing !== null) return existing;
    await this.env.KV_CACHE.put(key, value);
    return value;
  }

  /** Atomically park the matched board into a new in-flight round. */
  async parkMatched(meta: Record<string, unknown>, force: boolean): Promise<any | null> {
    const stub = this.stub();
    if (!stub) throw new Error('state store offline');
    const matched = await this.get('MATCHED_ORDERS_LIST');
    const list = matched ? (JSON.parse(matched) as any[]) : [];
    await Promise.all(list.map((o) => (o && o.orderNumber ? this.getOrder(o.orderNumber) : null)));
    await this.get('IN_FLIGHT_ROUNDS');
    const res = JSON.parse(await stub.parkMatched(JSON.stringify(meta), force));
    await this.mirror(res.writes || []);
    return res.parkedRound;
  }

  /** Remove a parked round. Null when another call already removed it. */
  async removeInFlight(roundId: string): Promise<any | null> {
    const stub = this.stub();
    if (!stub) throw new Error('state store offline');
    const raw = await stub.removeInFlight(roundId);
    return raw ? JSON.parse(raw) : null;
  }

  /**
   * Write a player profile to its canonical key plus every alias key
   * (LINE user id, short id, raw-line mapping) in one atomic commit.
   */
  async writeMany(entries: Array<[string, string]>): Promise<boolean> {
    const stub = this.stub();
    if (!stub) return false;
    try {
      await stub.writeMany(entries);
      // Mirror to KV for cold backup / rollback.
      for (const [key, value] of entries) {
        if (isEphemeral(key)) continue;
        this.env.KV_CACHE.put(key, value).catch(() => {});
      }
      return true;
    } catch (err) {
      this.noFallback(err);
      console.warn('[StateStore] atomic writeMany failed:', err);
      return false;
    }
  }

  // ── Rate limiting (durable, in the Durable Object) ─────────────────────────

  /**
   * Count one attempt and report whether the caller is over the limit.
   * Durable, so the window survives isolate recycling and deployments — an
   * isolate-scoped Map is reset for free by a cold start.
   */
  async rateLimit(key: string): Promise<RateLimitDecision> {
    const stub = this.stub();
    if (!stub) return { allowed: true, retryAfterSeconds: 0 };
    try {
      const current = await stub.rateLimit(key);
      const { decision, next } = evaluateRateLimit(current);
      await stub.setRateLimit(key, next);
      return decision;
    } catch (err) {
      // Fail OPEN: a throttle outage must never lock every admin out of the
      // console mid-event. Password hashing still protects the account.
      console.warn('[StateStore] rate limit check failed, allowing attempt:', err);
      return { allowed: true, retryAfterSeconds: 0 };
    }
  }

  /** Reset a counter after a successful authentication. */
  async clearRateLimit(key: string): Promise<void> {
    const stub = this.stub();
    if (!stub) return;
    try {
      await stub.clearRateLimit(key);
    } catch (err) {
      console.warn('[StateStore] failed to clear rate limit:', err);
    }
  }

  // ── authoritative reads/writes (admin logins) ──────────────────────────────

  /**
   * Read from the Durable Object only. Throws when it cannot be reached: a
   * login check must never be answered from the KV mirror, which can still
   * hold a deleted or downgraded account.
   */
  async getAuthoritative(key: string): Promise<string | null> {
    const stub = this.stub();
    if (!stub) throw new Error('auth_store_unavailable');
    try {
      return (await stub.get(key)) ?? null;
    } catch (err) {
      this.tripCircuit(err);
      throw new Error('auth_store_unavailable');
    }
  }

  /**
   * Write a login record only if it still holds `expected` (null = absent).
   * Returns false when someone changed it in between. Durable Object only.
   */
  async compareAndPutAuthoritative(key: string, expected: string | null, value: string): Promise<boolean> {
    const stub = this.stub();
    if (!stub) throw new Error('auth_store_unavailable');
    let ok: boolean;
    try {
      ok = await stub.compareAndPut(key, expected, value);
    } catch (err) {
      const msg = String((err as Error)?.message || err || '');
      if (msg.includes('actor_revoked')) {
        this.writeRefused = 'actor_revoked';
        throw new Error('actor_revoked');
      }
      this.tripCircuit(err);
      throw new Error('auth_store_unavailable');
    }
    if (ok && !isEphemeral(key)) this.env.KV_CACHE.put(key, value).catch(() => {});
    return ok;
  }

  /** Write to the Durable Object only; throws instead of falling back to KV. */
  async putAuthoritative(key: string, value: string): Promise<void> {
    const stub = this.stub();
    if (!stub) throw new Error('auth_store_unavailable');
    try {
      await stub.put(key, value, 0);
    } catch (err) {
      this.noFallback(err);
      this.tripCircuit(err);
      throw new Error('auth_store_unavailable');
    }
    if (!isEphemeral(key)) this.env.KV_CACHE.put(key, value).catch(() => {});
  }

  // ── put ──────────────────────────────────────────────────────────────────

  async put(key: string, value: string, opts?: StatePutOptions): Promise<void> {
    const expiresAt = toExpiryMillis(opts);
    const stub = this.stub();

    if (!stub && this.actor) { this.writeRefused ||= 'auth_store_unavailable'; throw new Error('auth_store_unavailable'); }
    if (stub) {
      try {
        await stub.put(key, value, expiresAt);
      } catch (err) {
        this.noFallback(err);
        console.error(`[StateStore] DO put failed for ${key}, falling back to KV:`, err);
        await this.env.KV_CACHE.put(key, value, opts as any).catch(() => {});
        return;
      }
      // Durable write already committed — mirror to KV purely as a cold backup.
      if (!isEphemeral(key)) {
        this.env.KV_CACHE.put(key, value, opts as any).catch(() => {});
      }
      return;
    }

    await this.env.KV_CACHE.put(key, value, opts as any);
  }

  // ── delete ───────────────────────────────────────────────────────────────

  async delete(key: string): Promise<boolean> {
    const stub = this.stub();
    if (!stub && this.actor) { this.writeRefused ||= 'auth_store_unavailable'; throw new Error('auth_store_unavailable'); }
    if (!stub) { await this.env.KV_CACHE.delete(key); return true; }
    try {
      const existed = await stub.delete(key);
      if (!isEphemeral(key)) {
        this.env.KV_CACHE.delete(key).catch(() => {});
      }
      return existed;
    } catch (err) {
      this.noFallback(err);
      console.warn(`[StateStore] DO delete failed for ${key}, falling back to KV:`, err);
      await this.env.KV_CACHE.delete(key);
      return true;
    }
  }

  // ── list ─────────────────────────────────────────────────────────────────

  async list(opts?: StateListOptions): Promise<StateListResult> {
    const prefix = opts?.prefix;
    const stub = this.stub();

    let names: string[] = [];
    if (stub) {
      try {
        names = await stub.keys(prefix);
      } catch (err) {
        console.warn('[StateStore] DO list failed, falling back to KV:', err);
        return this.env.KV_CACHE.list(opts as any) as unknown as Promise<StateListResult>;
      }
    }

    if (stub) {
      // Union with the legacy KV namespace so keys created before the migration
      // (and never touched since) are still visible to Factory Reset / rebuilds.
      try {
        let cursor: string | undefined;
        do {
          const page = await this.env.KV_CACHE.list({
            ...(prefix ? { prefix } : {}),
            ...(cursor ? { cursor } : {}),
          } as any);
          for (const k of page.keys || []) names.push(k.name);
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
      } catch (err) {
        console.warn('[StateStore] KV list union failed:', err);
      }
    }

    const unique = Array.from(new Set(names));
    const limited = typeof opts?.limit === 'number' ? unique.slice(0, opts.limit) : unique;
    return {
      keys: limited.map((name) => ({ name })),
      list_complete: true,
    };
  }

  /** Wipe all state (Factory Reset). */
  async clear(): Promise<void> {
    const stub = this.stub();
    if (stub) {
      await stub.clear().catch((err) => console.error('[StateStore] DO clear failed:', err));
    }
  }

  /** Diagnostics for the admin debug panel. */
  async stats(): Promise<{ keys: number; dbBytes: number; at: string } | null> {
    const stub = this.stub();
    if (!stub) return null;
    try {
      return await stub.stats();
    } catch {
      return null;
    }
  }
}

const stores = new WeakMap<object, StateStore>();

/** Obtain the memoised StateStore for a given `env` binding object. */
export interface AdminActor { user: string; role: string; gen: string }

/** Methods a console session may only call through asActor (mirrors stateDO.ts). */
const ACTOR_CHECKED = new Set([
  'put', 'delete', 'writeMany', 'putIfAbsent', 'compareAndPut',
  'txn', 'saveProfile', 'upsertTransaction', 'patchTransactionStatus',
  'periodClose', 'parkMatched', 'removeInFlight', 'manageGroup', 'deletePlayer', 'editPlayer',
]);

/**
 * The env for one console request made by a signed-in admin. Its state store
 * routes every write through the admin check (see StateStore.stub).
 */
export function withAdminActor(env: Env, actor: AdminActor): Env {
  return Object.create(env as any, { __adminActor: { value: actor, enumerable: false } }) as Env;
}

export function state(env: Env): StateStore {
  let store = stores.get(env as unknown as object);
  if (!store) {
    store = new StateStore(env);
    stores.set(env as unknown as object, store);
  }
  return store;
}