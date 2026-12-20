import { LINE_ICONS } from './lineIcons.js';
import { Env, LineWebhookPayload, QueueMessage, LineEvent, PlayerProfile, Order, InFlightRound } from './types.js';
import { verifyLineSignature } from './signature.js';
import { state, withAdminActor, type TxnSpec } from './state.js';
import { getBankSettings, getPaymentBank, setActivePaymentBank, setPaymentBank } from './paymentBank.js';
import { slipClaims, slipRefAlias, slipRefExact, SLIP_APPROVAL_MAX_AGE_MS } from './slipRef.js';
import { scanSlipImage } from './slipScanner.js';
import { amountInput } from './balance.js';
import {
  setAdminPassword,
  verifyAdminLogin,
  changeAdminPassword,
  resetAdminPasswordWithRecoveryCode,
  getCredentialStatus,
  regenerateRecoveryCodes,
  validatePasswordStrength,
  PASSWORD_MAX_AGE_DAYS,
  isValidAdminUsername,
  setAdminRole,
  retireAdminCredential,
  isSessionCurrent,
  isLoginRole,
} from './credentials.js';
import {
  setDangerPin,
  verifyDangerPin,
  isPinConfigured,
  validatePinFormat,
  type PinVerdict,
} from './dangerPin.js';
import { RocketStateDO } from './stateDO.js';
import { ordersForGroup, filterLineGroups, isUsableGroupId, lineGroupName, purgeRetiredGroups } from './lineGroups.js';
import {
  issueSessionToken,
  verifySessionToken,
  timingSafeEqual,
  
  SessionClaims,
  AdminRole,
  hasFullAdmin,
} from './auth.js';
import {
  processLineEvent,
  clearAllPendingOrders,
  cancelHeldPreQuoteOrders,
  releaseHeldPreQuoteOrders,
  reRangeBandOrdersOnRequote,
  cancelChotoyOrdersOnQuote,
  autoMatchPendingPairs,
  voidAllRoundOrders,
  getPendingOrdersList,
  getPlayersList,
  getPlayersView,
  getOrCreatePlayerProfile,
  getTransactionsList,
  getTransactionsListStrict,
  getTxRecord,
  getTxRecordsForDays,
  getTxRecordsForDaysChecked,
  addTransaction,
  pushToLine,
  logUserMessage,
  recordDirectMessage,
  getMatchedOrdersList,
  getSettledOrdersList,
  addToSettledOrdersList,
  removeFromMatchedOrdersList,
  removeFromPendingOrdersList,
  refundPlayerPoints,
  ledger,
  getOrderRecord,
  mirrorTransactionToSheets,
  refundOrderOnce,
  deduplicatePlayers,
  getInFlightRounds,
  readInFlightRoundsStrict,
  saveInFlightRounds,
  parkCurrentRoundToInFlight,
  unfinishedSettlementBlock,
  isFinishedRound,
  boardHasOrders,
  newRoundId,
  bangkokDay,
  dailySettledKey,
  getDailySettledOrders,
  voidInFlightRound,
  hasPayoutAccount,
  RECENT_BANK_CHANGE_MS,
  retryPendingSlips,
  ledgerWithReceipt,
  storedProfileOf,
  syncBalanceToSheets,
  isLineUserId,
  cleanLineUserId,
  mirrorRecovered,
  lineIdForShort,
} from './queueHandler.js';
import {
  generateRuleGuideFlex,
  generateBalanceFlex,
  generateCreditAdjustmentFlex,
  generateDepositFlex,
  generateDepositInvoiceFlex,
  generatePendingBoardFlex,
  generateOrderFlex,
  generateRocketLaunchedFlex,
  launchQuoteLine,
  generateDailySummaryFlex,
  generateQuoteFlex,
  generateNoticeFlex,
  generateVoidRoundFlex,
  generateSettlementFlex,
  generateCorrectedSettlementFlex,
  generatePlayerSettlementFlex,
  generateResultCorrectionFlex,
  generatePayoutSentFlex,
  setPublicBaseUrl,
} from './flexTemplates.js';

function formatTime(timestamp?: number): string {
  const d = timestamp ? new Date(timestamp) : new Date();
  return d.toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/**
 * An order as an unauthenticated caller may see it: the fields the LINE group
 * already shows. No player IDs, LINE user IDs, group IDs or settlement money.
 */
function publicOrderView(b: Order): any {
  const f = formatOrderForDashboard(b);
  return {
    id: f.id,
    orderNumber: f.orderNumber,
    side: f.side,
    playerLowName: f.playerLowName,
    playerHighName: f.playerHighName,
    amount: f.amount,
    type: f.type,
    betType: f.betType,
    rangeMin: f.rangeMin,
    rangeMax: f.rangeMax,
    rocketName: f.rocketName ?? null,
    status: f.status,
    createdAt: f.createdAt,
    timestamp: f.createdAt ? formatTime(f.createdAt) : f.timestamp,
  };
}

function formatOrderForDashboard(b: Order): any {
  const isLow = b.side === 'low';
  const playerLowId = b.playerLowId || (isLow ? (b.creatorId || b.creatorLineUserId || '') : (b.matcherId || b.matcherLineUserId || ''));
  const playerLowName = b.playerLowName || (isLow ? b.creatorName : (b.matcherName || ''));
  const playerHighId = b.playerHighId || (!isLow ? (b.creatorId || b.creatorLineUserId || '') : (b.matcherId || b.matcherLineUserId || ''));
  const playerHighName = b.playerHighName || (!isLow ? b.creatorName : (b.matcherName || ''));

  return {
    ...b,
    id: b.id || `bet_${b.orderNumber}`,
    orderNumber: b.orderNumber,
    playerLowId,
    playerLowName,
    playerHighId,
    playerHighName,
    amount: Number(b.amount) || 0,
    type: b.betType || 'range',
    rangeMin: b.rangeMin,
    rangeMax: b.rangeMax,
    status: b.status,
    timestamp: b.createdAt ? new Date(b.createdAt).toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour12: false, hour: '2-digit', minute: '2-digit' }) : '',
  };
}

// Zero-based destination argument. The old correction PIN still occupies slot 2.
const groupArgument = new Map<string, number>([
  ['adminResolveBets', 4], ['adminResolveInFlightRound', 2], ['adminCorrectFlightTime', 3],
  ['adminGetDailySummary', 1], ['adminBroadcastDailySummary', 1],
  ['adminOpenNextRocket', 0], ['adminVoidInFlightRound', 1],
  ['adminBroadcastRocketLaunched', 0], ['adminBroadcastFinalCall', 0], ['adminBroadcastQuote', 0],
  ['adminBroadcastVoidRound', 0], ['adminBroadcastRuleGuide', 0], ['adminBroadcastScamWarning', 0],
  ['adminTestPushGroupMessage', 0], ['sendAdminMessageToLine', 0],
]);

/**
 * A console edit of a player's name or payout account, made in the Durable
 * Object in one step (R38-01). Every refusal is reported; nothing is saved
 * when the player cannot be told apart from another one.
 */
/**
 * The account a console screen was showing, as the player list gave it
 * ({accountId, registeredAt}), or null when an older console sent none. An
 * edit read from an account deleted and opened again since is refused
 * (R44-02).
 */
/**
 * A deposit is credited only to the account its slip arrived for (R44-02):
 * the one named in the entry, or, for an entry from before that was kept,
 * an account already open when the slip came in.
 */
function slipAccountCheck(tx: any): { expectAccount?: { accountId: string; registeredAt: number }; openedBy?: number } {
  if (tx?.accountRef && typeof tx.accountRef === 'object') return { expectAccount: tx.accountRef };
  return Number(tx?.createdAt) > 0 ? { openedBy: Number(tx.createdAt) } : {};
}

function screenAccount(v: unknown): { accountId: string; registeredAt: number } | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as any;
  // Both fields must be there, as the console sends them: an empty object
  // named no account and still matched a legacy one with neither (Round 51).
  if (!('accountId' in o) || !('registeredAt' in o)) return null;
  // And of the types the console sends: {accountId: 123, registeredAt: 'bad'}
  // read as an empty account and matched a legacy one (Round 53).
  if (typeof o.accountId !== 'string' || typeof o.registeredAt !== 'number' || !Number.isFinite(o.registeredAt) || o.registeredAt < 0) return null;
  return { accountId: o.accountId, registeredAt: o.registeredAt };
}

/** How far ahead of this Worker's clock a claim's time may be and still be read (Round 53). */
const CLAIM_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Could this be the account a console read from a record whose opening time
 * is below zero? Then the screen is current and the record is not, and
 * reloading would never help (Round 55 review). Confirmed against the stored
 * record before the answer changes; the call is refused either way.
 */
function brokenOpening(v: unknown): boolean {
  const o = v as any;
  return !!o && typeof o === 'object' && !Array.isArray(o) && typeof o.accountId === 'string'
    && typeof o.registeredAt === 'number' && o.registeredAt < 0;
}

const BROKEN_OPENING_TEXT = 'ข้อมูลเวลาเปิดบัญชีของผู้เล่นนี้ผิดรูป (ติดลบ) — ยังไม่ได้บันทึก ปัญหาอยู่ที่ข้อมูลของผู้เล่น ไม่ใช่หน้าจอ ต้องตรวจแก้ข้อมูลผู้เล่นคนนี้ก่อน';

const REFRESH_SCREEN_TEXT = 'หน้านี้เป็นรุ่นเก่าที่ไม่ได้ส่งข้อมูลรุ่นบัญชีมา — ยังไม่ได้บันทึก กรุณารีเฟรชหน้าแล้วทำรายการอีกครั้ง';

const STALE_ACCOUNT_TEXT = 'บัญชีนี้ถูกลบและเปิดใหม่หลังจากที่หน้าจอนี้โหลดไว้ — ยังไม่ได้บันทึก รีเฟรชหน้าแล้วตรวจผู้เล่นอีกครั้ง';

async function editPlayerFields(env: Env, ctx: ExecutionContext, id: string, patch: Record<string, unknown>): Promise<any> {
  let done: any;
  try {
    done = await state(env).editPlayer(id, patch);
  } catch (err) {
    if (/actor_revoked|auth_store_unavailable/.test(String((err as Error)?.message || ''))) throw err;
    return { success: false, error: 'ฐานข้อมูลหลักไม่พร้อม — ยังไม่ได้บันทึก ลองอีกครั้ง' };
  }
  if (done.ok) {
    syncBalanceToSheets(env, done.profile, ctx);
    return { success: true };
  }
  switch (done.reason) {
    case 'not_found':
      return { success: false, error: 'ไม่พบผู้เล่นนี้ — ยังไม่ได้บันทึก', playerNotFound: true };
    case 'identity_conflict':
      return { success: false, error: 'ยังบันทึกไม่ได้ — ข้อมูลเจ้าของบัญชีขัดกัน (รหัสผู้เล่นกับ LINE ID ไม่ตรงกัน) ต้องตรวจข้อมูลก่อน', identityConflict: true };
    case 'owner_review':
      // R40-09: the LINE id is named by more than one record.
      return { success: false, error: 'ยังเปลี่ยนบัญชีรับเงินไม่ได้ — LINE ID นี้มีข้อมูลผู้เล่นมากกว่าหนึ่งรายการ ต้องให้เจ้าของระบบตรวจก่อน', identityConflict: true, ownerReview: true };
    case 'corrupt_record':
      return { success: false, error: 'ยังบันทึกไม่ได้ — อ่านข้อมูลผู้เล่นไม่ได้ ต้องตรวจข้อมูลก่อน' };
    case 'closing':
      return { success: false, error: 'กำลังล้างระบบอยู่ — ลองอีกครั้งเมื่อเสร็จ' };
    case 'stale':
      return { success: false, error: STALE_ACCOUNT_TEXT, staleAccount: true };
    default:
      return { success: false, error: `บันทึกไม่สำเร็จ (${done.reason || 'error'})` };
  }
}

async function connectedGroupIds(env: Env): Promise<string[]> {
  const targetSet = new Set<string>();
  const activeGroupId = await state(env).get('ACTIVE_GROUP_ID');
  if (isUsableGroupId(activeGroupId)) {
    targetSet.add(activeGroupId.trim());
  }

  const lineGroupsRaw = await state(env).get('LINE_GROUPS');
  if (lineGroupsRaw) {
    try {
      const groups = JSON.parse(lineGroupsRaw);
      if (Array.isArray(groups)) {
        groups.forEach((g: any) => {
          if (g && isUsableGroupId(g.id)) {
            targetSet.add(g.id.trim());
          }
        });
      }
    } catch (_) {}
  }

  return Array.from(targetSet);
}

/**
 * Stable hash of a dashboard payload, used for ETag / If-None-Match.
 * JSON.stringify preserves key insertion order, and the payload is built the
 * same way every time, so this is stable across identical states.
 */
/**
 * The platform's cut of a won bet.
 *
 * Charged on the LOSER's stake only — the winner's own stake is returned
 * untouched. A winner on a 500pt bet therefore receives 500 + 450 = 950, and
 * the platform keeps 50. Set to 0 to run settlement with no rake.
 *
 * Mirrors the GAS implementation (Code.gs ~3135). Kept as a named constant so
 * the rate is one edit rather than a literal buried in the settlement loop,
 * which is how it came to be missing in the first place.
 */
const PLATFORM_COMMISSION_RATE = 0.10;

/**
 * Orders settled per ledger step. One step per order made a 100-duel round 100
 * sequential Worker→DO round trips plus 100 awaited KV mirrors — 10s or more
 * while the admin waits on the button. A step stays small so its write set and
 * the GAS balance syncs it triggers stay modest.
 */
const SETTLE_BATCH_SIZE = 20;

/**
 * Settle orders against a flight time in atomic ledger steps of up to
 * SETTLE_BATCH_SIZE orders.
 *
 * The Durable Object re-reads each stored order, refuses anything no longer
 * `matched`, computes the winner and the 10% fee from the STORED amount and
 * parties, credits the winner (or both stakes on a draw), and moves the order
 * from the matched list to the settled list — all at once. Settlement used to
 * check a KV copy and then pay in separate writes, so a second "settle" click,
 * or a cancel landing in between, could pay the same order twice.
 *
 * A step is all-or-nothing: one order that is no longer `matched` (or cannot
 * be paid) aborts the whole batch with nothing written. That batch is then
 * settled one order at a time, which skips or reports exactly that order and
 * pays the rest — the same outcome as settling every order on its own.
 */
async function settleOrdersAtomically(
  candidates: Order[],
  finalSeconds: number,
  tMin: number,
  tMax: number,
  env: Env,
  ctx: ExecutionContext | undefined,
  skip: Set<string> = new Set(),
  roundName = '',
  quoteLine?: string
): Promise<{ settled: Order[]; failed: Array<{ orderNumber: string; reason: string }> }> {
  const settled: Order[] = [];
  const failed: Array<{ orderNumber: string; reason: string }> = [];
  const seen = new Set<string>();
  // The daily summary's source. SETTLED_ORDERS_LIST keeps only the latest 100
  // and is wiped by "ปิดรอบพอร์ทัล", so it cannot back a whole day of duels.
  const dayKey = dailySettledKey(bangkokDay());
  const queue: Order[] = [];
  for (const item of candidates) {
    if (!item || !item.orderNumber || seen.has(item.orderNumber) || skip.has(item.orderNumber)) continue;
    seen.add(item.orderNumber);
    queue.push(item);
  }
  const spec = (items: Order[]): TxnSpec => ({
    orders: items.map((item) => ({
      orderNumber: item.orderNumber,
      ...(item.createdAt ? { expectCreatedAt: Number(item.createdAt) } : {}),
      expectStatus: ['matched'],
      settle: { finalSeconds, tMin, tMax, quoteLine, commissionRate: PLATFORM_COMMISSION_RATE, ...(roundName ? { roundName } : {}) },
    })),
    lists: items.flatMap((item) => [
      { key: 'MATCHED_ORDERS_LIST', op: 'remove' as const, orderNumber: item.orderNumber },
      { key: 'SETTLED_ORDERS_LIST', op: 'upsert' as const, orderNumber: item.orderNumber, cap: 100 },
      { key: dayKey, op: 'append' as const, orderNumber: item.orderNumber, cap: 1000 },
    ]),
  });

  for (let i = 0; i < queue.length; i += SETTLE_BATCH_SIZE) {
    const batch = queue.slice(i, i + SETTLE_BATCH_SIZE);
    if (batch.length > 1) {
      const res = await ledger(env, spec(batch), ctx);
      if (res.ok) {
        for (const item of batch) settled.push(res.orders[item.orderNumber] as Order);
        continue;
      }
      console.warn(`[Worker] settlement batch of ${batch.length} refused (${res.reason} ${res.detail || ''}); settling one by one`);
    }
    for (const item of batch) {
      const res = await ledger(env, spec([item]), ctx);
      if (res.ok) {
        settled.push(res.orders[item.orderNumber] as Order);
      } else if (res.reason === 'order_status') {
        console.warn(`[Worker] skipping order #${item.orderNumber} at settlement: status is "${res.current?.status}", not "matched"`);
      } else {
        console.error(`[Worker] settlement of #${item.orderNumber} failed: ${res.reason} ${res.detail || ''}`);
        failed.push({ orderNumber: item.orderNumber, reason: String(res.reason) });
      }
    }
  }
  return { settled, failed };
}

// Filter only at delivery. Settlement and player DMs still cover the entire round.
async function sendRoundResults(targets: string[], name: string, seconds: number, quote: string | undefined, orders: Order[], env: Env) {
  await Promise.all(targets.map(to => {
    const card = generateSettlementFlex(name, seconds, quote, ordersForGroup(orders, to));
    return pushToLine(to, card, env);
  }));
}

/**
 * After a round is fully settled, each player in it gets one private card with
 * their own pairs, the points each moved, and their balance. The group card
 * stays amount-free; this is where a player sees what they won or lost.
 * Best effort: a failed push (quota, blocked bot) never fails the settlement.
 */
async function dmSettlementResults(roundName: string, finalSeconds: number, orders: Order[], env: Env): Promise<{ sent: number; failed: number }> {
  if (orders.length === 0) return { sent: 0, failed: 0 };
  const players = await getPlayersList(env);
  const byShortId = new Map(players.map((p: any) => [String(p.shortId || p.id || ''), p]));
  const byLineId = new Map(players.filter((p: any) => p.lineUserId).map((p: any) => [String(p.lineUserId), p]));
  type Line = { orderNumber: string; side: 'low' | 'high'; result: 'win' | 'lose' | 'draw'; delta: number };
  const perPlayer = new Map<string, Line[]>();
  const add = (lineUserId: string | null | undefined, shortId: string | null | undefined, line: Line) => {
    const to = String(lineUserId || byShortId.get(String(shortId || ''))?.lineUserId || '');
    if (!to.startsWith('U')) return;
    if (!perPlayer.has(to)) perPlayer.set(to, []);
    perPlayer.get(to)!.push(line);
  };
  for (const o of orders) {
    if (!o || o.status !== 'settled') continue;
    const amt = Number(o.amount) || 0;
    const draw = o.winnerSide === 'draw';
    const winGain = (Number(o.payout) || 0) - amt;
    const creatorSide = o.side;
    const matcherSide: 'low' | 'high' = o.side === 'high' ? 'low' : 'high';
    const resultFor = (side: 'low' | 'high'): Line['result'] => (draw ? 'draw' : o.winnerSide === side ? 'win' : 'lose');
    const deltaFor = (r: Line['result']) => (r === 'win' ? winGain : r === 'lose' ? -amt : 0);
    const rc = resultFor(creatorSide);
    add(o.creatorLineUserId, o.creatorId, { orderNumber: o.orderNumber, side: creatorSide, result: rc, delta: deltaFor(rc) });
    if (o.matcherId || o.matcherLineUserId) {
      const rm = resultFor(matcherSide);
      add(o.matcherLineUserId, o.matcherId, { orderNumber: o.orderNumber, side: matcherSide, result: rm, delta: deltaFor(rm) });
    }
  }
  const results = await Promise.all([...perPlayer.entries()].map(async ([to, lines]) => {
    const p = byLineId.get(to);
    const balance = p ? Number(p.balance) || 0 : null;
    try {
      const r = await pushToLine(to, generatePlayerSettlementFlex(roundName, finalSeconds, lines, balance), env);
      return r.success;
    } catch (_) {
      return false;
    }
  }));
  const sent = results.filter(Boolean).length;
  if (sent < results.length) console.warn(`[Worker] settlement DM: ${results.length - sent} of ${results.length} players not reached`);
  return { sent, failed: results.length - sent };
}

/**
 * Every settled order of a round, for the group's result card. A retry after a
 * partial failure only settles what was left, so the card is rebuilt from the
 * stored records of the whole round rather than from that call's results —
 * otherwise the group would get one card per attempt, each missing pairs.
 */
async function roundSettledOrders(orderNumbers: Iterable<string>, justSettled: Order[], env: Env): Promise<Order[]> {
  const byNumber = new Map(justSettled.map((o) => [o.orderNumber, o]));
  const out: Order[] = [];
  for (const n of new Set(orderNumbers)) {
    if (!n) continue;
    const o = byNumber.get(n) || (await getOrderRecord(n, env));
    if (o && o.status === 'settled') out.push(o);
  }
  return out.sort((a, b) => (Number(a.settledAt) || 0) - (Number(b.settledAt) || 0));
}

/**
 * Refuse a settlement retry whose flight time differs from the one the round
 * was already partly paid on. 409 like any other refused money operation, so
 * the console cannot read it as success.
 */
function settleRetryRefusal(error: string, lockedFinalTime: number, headers: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ success: false, error, data: { success: false, error, lockedFinalTime } }),
    { status: 409, headers: { 'Content-Type': 'application/json', ...headers } }
  );
}

/**
 * Payout cutoff for a settlement: the first 20:00 Bangkok time after it. The
 * admin transfers every player's points by hand after 20:00, so a result paid
 * before then can still be corrected; after it, money has left and cannot be
 * clawed back. (20:00 ICT is 13:00 UTC.)
 */
function payoutCutoff(settledAt: number): number {
  const day = bangkokDay(settledAt);
  let cutoff = Date.parse(`${day}T13:00:00Z`);
  if (settledAt >= cutoff) cutoff += 24 * 3600_000;
  return cutoff;
}

/** Same grouping as the daily summary card: one entry per rocket round. */
function roundKeyOf(o: any): string {
  return o.roundId || o.inFlightRoundId || `name:${o.rocketName || 'บั้งไฟสด'}`;
}

/** Settled rounds that are still before their payout cutoff, newest first. */
async function correctableRounds(env: Env): Promise<Array<{ key: string; name: string; finalTime: number; tMin: number; tMax: number; pairs: number; settledAt: number; cutoff: number; orders: Order[] }>> {
  const now = Date.now();
  const days = [bangkokDay(now), bangkokDay(now - 24 * 3600_000)];
  const byKey = new Map<string, Order[]>();
  for (const day of days) {
    for (const o of await getDailySettledOrders(day, env)) {
      if (!o || !o.orderNumber) continue;
      const k = roundKeyOf(o);
      const list = byKey.get(k) || [];
      if (!list.some((x) => x.orderNumber === o.orderNumber && Number(x.createdAt) === Number(o.createdAt))) list.push(o);
      byKey.set(k, list);
    }
  }
  const out = [];
  for (const [key, orders] of byKey) {
    const settledAt = Math.min(...orders.map((o: any) => Number(o.settledAt) || now));
    const cutoff = payoutCutoff(settledAt);
    if (now >= cutoff) continue;
    const first: any = orders[0];
    out.push({
      key,
      // The name the result card used, so the correction card matches it.
      name: first.settledRoundName || first.rocketName || 'บั้งไฟสด',
      finalTime: Number(first.finalTime) || 0,
      tMin: Number(first.settleTMin) || Number(first.rangeMin) || 0,
      tMax: Number(first.settleTMax) || Number(first.rangeMax) || 0,
      pairs: orders.length,
      settledAt,
      cutoff,
      orders,
    });
  }
  return out.sort((a, b) => b.settledAt - a.settledAt);
}

/**
 * The payout-page flag for an account set or changed in the last 24 hours:
 * 'changed' replaced another account, 'new' is a first account.
 */
function recentBankChange(p: any, now = Date.now()): { bankFlag: '' | 'changed' | 'new'; bankUpdatedAt: number; bankUpdatedBy: string; previousBank: any } {
  const at = Number(p?.bankUpdatedAt) || 0;
  const recent = at > 0 && now - at < RECENT_BANK_CHANGE_MS && Boolean(p?.accountNumber || p?.bankAccount);
  const prev = p?.previousBank && p.previousBank.accountNumber ? p.previousBank : null;
  return {
    bankFlag: recent ? (prev ? 'changed' : 'new') : '',
    bankUpdatedAt: at,
    bankUpdatedBy: String(p?.bankUpdatedBy || ''),
    previousBank: recent ? prev : null,
  };
}

/**
 * Opaque version of a payout account: staff confirm this exact account, and
 * a reservation sent with an older version is refused (R6-3). It includes
 * the opening of the player's account, so a screen read before the player
 * was deleted and opened again cannot reserve from the new account even when
 * the bank details are the same (R48-01).
 */
async function destinationRev(d: { bankName?: unknown; accountNumber?: unknown; accountName?: unknown }, account?: { accountId?: unknown; registeredAt?: unknown }): Promise<string> {
  const text = JSON.stringify([String(d.bankName || ''), String(d.accountNumber || ''), String(d.accountName || ''),
    String(account?.accountId || ''), Number(account?.registeredAt) || 0]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Largest finance range answered in one response. */
const RANGE_MAX_ROWS = 50_000;

/** An account number shown as xxx-1234. */
function maskAccountNumber(n: unknown): string {
  const d = String(n || '').replace(/\D/g, '');
  return d.length > 4 ? `xxx-${d.slice(-4)}` : d;
}

/** Long digit runs (account numbers) inside free text, masked the same way. */
function maskAccountsInText(text: unknown): string {
  return String(text || '').replace(/\d[\d\s-]{6,}\d/g, (m) => maskAccountNumber(m));
}

/**
 * A payout entry as every screen sees it: the destination account masked,
 * including in its free-text reason. The full account goes only to the
 * operator who started the transfer, in the start response and their own
 * in-progress row (R4-4).
 */
function maskPayoutTx<T = any>(t: T): T {
  const x: any = t;
  if (!x || x.slipRef !== 'ADMIN_PAYOUT') return t;
  const d = x.destination || {};
  return {
    ...x,
    destination: { bankName: d.bankName || '', accountNumber: maskAccountNumber(d.accountNumber), accountName: d.accountName || '' },
    reviewReason: maskAccountsInText(x.reviewReason),
    // A Super Admin's statement note can quote account numbers too.
    ...(x.reconcileNote ? { reconcileNote: maskAccountsInText(x.reconcileNote) } : {}),
  };
}

/** True while the active board still holds a matched pair waiting for its result. */
async function boardHasOpenDuels(env: Env): Promise<boolean> {
  return (await getMatchedOrdersList(env)).some((o) => o && o.status === 'matched');
}

/** A flight time the admin actually entered. `Number('') || 0` settled every order as a low-side win. */
function parseFlightSeconds(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The refusal for a danger-PIN check that failed (unset → 409, wrong / locked out → 403). */
function pinRefusal(verdict: Exclude<PinVerdict, { ok: true }>, headers: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ error: verdict.error, code: verdict.code }),
    { status: verdict.code === 'not_configured' ? 409 : 403, headers: { 'Content-Type': 'application/json', ...headers } }
  );
}

async function hashPayload(payload: unknown): Promise<string> {
  const json = JSON.stringify(payload);
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(json));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 24);
}

/** Parse JSON without throwing — used on data that may be absent or corrupt. */
function safeJson<T = any>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (_) {
    return null;
  }
}

async function appendChatLog(
  env: Env,
  log: { timestamp: string; userId: string; displayName: string; sender: string; text: string; type: string }
): Promise<void> {
  try {
    const stored = await state(env).appendChatLog(log);
    if (!stored) {
      const raw = await state(env).get('CHAT_LOGS');
      const logs = raw ? JSON.parse(raw) : [];
      logs.push(log);
      const trimmed = logs.slice(-100);
      await state(env).put('CHAT_LOGS', JSON.stringify(trimmed));
    }
  } catch (err) {
    console.warn('[appendChatLog Error]:', err);
  }
}

export default {
  /**
   * Cloudflare Worker HTTP Fetch Handler
   * Handles /webhook with immediate (< 20ms) HTTP 200 response and offloads to Queue.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    setPublicBaseUrl(env.PUBLIC_BASE_URL, url.origin);

    // ── CORS Headers for Admin Web Portal ──
    //
    // `x-admin-session` MUST be listed here. It is the header the portal sends
    // on every authenticated call (dashboard poll, approve, change password),
    // and a custom header makes the request preflighted: if the browser's
    // Access-Control-Request-Headers is not answered here, it rejects the
    // response before the Worker is ever invoked and fetch() throws a bare
    // "Failed to fetch".
    //
    // That is exactly what made the console look disconnected from LINE OA —
    // login succeeded (no session header yet, so no preflight), and then every
    // subsequent call died in the browser with no server-side error to find.
    // It was introduced with the session-token auth refactor, which added the
    // header without adding it to this allow-list.
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-key, x-admin-api-key, x-admin-session',
      // The console polls every 0.5–3s, each poll preflights, and the browser
      // default of 5s would double the request count against the Workers daily
      // cap for no benefit. 10 minutes collapses that to one preflight per tab.
      'Access-Control-Max-Age': '600',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // ── 0. LINE card watermark icons (public, immutable) ──
    const iconMatch = request.method === 'GET' ? url.pathname.match(/^\/icons\/([a-z]+)\.png$/) : null;
    if (iconMatch) {
      const b64 = (LINE_ICONS as Record<string, string>)[iconMatch[1]];
      if (!b64) return new Response('Not found', { status: 404 });
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return new Response(bytes, {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' },
      });
    }

    // ── 1. Health Check Endpoint ──
    if (url.pathname === '/health' || url.pathname === '/') {
      return new Response(
        JSON.stringify({
          status: 'ok',
          platform: 'Cloudflare Workers (Edge V8)',
          concurrency: 'High-Throughput (10-20 TPS)',
          timestamp: new Date().toISOString(),
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        }
      );
    }

    // ── 2. LINE Webhook Endpoint (/webhook) ──
    if (url.pathname === '/webhook') {
      if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }

      // Read raw body string once to ensure HMAC signature integrity
      const rawBody = await request.text();
      const signature = request.headers.get('x-line-signature');

      // Verify HMAC-SHA256 signature using WebCrypto (< 1ms)
      const isValid = await verifyLineSignature(rawBody, signature, env.LINE_CHANNEL_SECRET);
      if (!isValid) {
        console.warn('[Webhook] Rejected invalid or missing LINE signature');
        return new Response(JSON.stringify({ error: 'Invalid signature' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      let payload: LineWebhookPayload;
      try {
        payload = JSON.parse(rawBody);
      } catch (err) {
        return new Response(JSON.stringify({ error: 'Malformed JSON' }), { status: 400 });
      }

      const events = payload.events || [];

      // ── High-Speed Interactive Execution (< 50ms) ──
      if (events.length > 0) {
        // Replay-probe isolation: LINE Console "Verify" button sends a synthetic
        // event with a fake replyToken (no real user behind it). Reply/push calls
        // on it fail noisily and pollute logs — acknowledge without processing.
        const isVerifyProbe = events.some(
          (e) => e.replyToken && /^0000[0-9a-f]{26,}$/.test(e.replyToken)
        );

        const handleEvent = async (event: LineEvent) => {
            try {
              if (!isVerifyProbe) {
                // Deduplicate redelivered webhook events if LINE provides webhookEventId
                // An atomic claim, not get-then-put: a redelivery arriving
                // while the first copy is still in flight must not run a
                // second time (a bet or match would be placed twice).
                if (event.webhookEventId) {
                  const first = await state(env).claimExclusive(
                    `EVENT:${event.webhookEventId}`,
                    { at: Date.now() },
                    10 * 60 * 1000
                  );
                  if (!first) {
                    console.log(`[Worker] Duplicate webhookEventId ${event.webhookEventId} dropped.`);
                    return;
                  }
                }
                await processLineEvent(event, env, ctx);
              }
            } catch (err: any) {
              console.error('[Worker] Event processing error:', err);
              try {
                await state(env).put('LAST_WEBHOOK_ERROR', JSON.stringify({
                  error: err?.message || String(err),
                  stack: err?.stack,
                  event,
                  time: new Date().toISOString()
                }));
              } catch (_) {}
            }
        };
        // Orders and takes run one after another, in the order LINE received
        // them. Run together, a "ต" could be handled before the order sent
        // just ahead of it in the same delivery, and "take the newest order"
        // then took an older one or found none. Slip images go to the scanner
        // on their own so a slow scan never holds up the betting messages.
        const ordered = [...events].sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
        const isSlip = (e: LineEvent) => e.type === 'message' && e.message?.type === 'image';
        const interactiveProcessing = Promise.all([
          ...ordered.filter(isSlip).map(handleEvent),
          (async () => {
            for (const event of ordered.filter((e) => !isSlip(e))) await handleEvent(event);
          })(),
        ]);

        // Immediate HTTP 200 OK (< 15ms) to satisfy LINE Webhook 1-second timeout SLA.
        // ctx.waitUntil keeps background isolate alive to finish all processing, KV updates & LINE messages.
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(interactiveProcessing);
        } else {
          await interactiveProcessing;
        }
      }

      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // ── 3. Universal Dashboard RPC Endpoint (/api/run) ──
    if (url.pathname === '/api/run' && request.method === 'POST') {
      try {
        const body = (await request.json()) as any;
        const { functionName, args = [] } = body;

        // ── Admin authentication ──
        // The browser authenticates with a short-lived signed session token
        // (x-admin-session). The raw ADMIN_API_KEY is accepted ONLY from
        // server-to-server callers (the GAS mirror, scripts) and is never
        // issued to the frontend — previously it was embedded in the bundle by
        // Vite, which published the admin credential to every visitor.
        const superAdminKeys = [env.ADMIN_API_KEY].filter(Boolean);
        // The Admin1 login and its ADMIN1_API_KEY were retired on 16 Dec 2026
        // (owner: nobody uses it). Only the server key authenticates by key.
        const validAdminKeys = [...superAdminKeys];

        const sessionHeader = request.headers.get('x-admin-session') || body?.adminSession;
        let sessionClaims: SessionClaims | null = null;
        if (sessionHeader && env.SESSION_SECRET) {
          sessionClaims = await verifySessionToken(sessionHeader, env.SESSION_SECRET);
        }
        // A signed token is not enough on its own: the login must still exist
        // with the same role and session generation (Codex Round 12). Retiring
        // a login, changing its role or its password ends its sessions on the
        // next request, private reads included. The check reads the Durable
        // Object only; if it cannot be reached the request is refused.
        let sessionRevoked = false;
        if (sessionClaims) {
          let current = false;
          try {
            if (env.ENVIRONMENT === 'test' && request.headers.get('x-test-auth-store-down')) {
              throw new Error('auth_store_unavailable');
            }
            current = await isSessionCurrent(state(env), sessionClaims);
          } catch (err) {
            return new Response(
              JSON.stringify({ success: false, retryable: true, error: 'ตรวจสิทธิ์ผู้ใช้ไม่ได้ชั่วคราว ลองใหม่อีกครั้ง' }),
              { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders } }
            );
          }
          if (!current) {
            sessionClaims = null;
            sessionRevoked = true;
          } else {
            // From here on this request's writes are re-checked against the
            // login inside the Durable Object, in the same step as the write.
            env = withAdminActor(env, { user: sessionClaims.sub, role: sessionClaims.role, gen: String(sessionClaims.gen) });
            // Test environment only: hold the request after its session check,
            // so the harness can retire the login while it is in flight.
            const pause = env.ENVIRONMENT === 'test' ? Number(request.headers.get('x-test-pause-ms') || 0) : 0;
            if (pause > 0) await new Promise((r) => setTimeout(r, Math.min(pause, 5000)));
          }
        }
        // Test environment only: hold a login update between its read and its write.
        const writePause = env.ENVIRONMENT === 'test' ? Number(request.headers.get('x-test-pause-write-ms') || 0) : 0;
        const testWriteHooks = writePause > 0
          ? { beforeWrite: () => new Promise<void>((r) => setTimeout(r, Math.min(writePause, 5000))) }
          : undefined;

        const apiKeyHeader: string | null | undefined =
          request.headers.get('x-admin-key') ||
          request.headers.get('x-admin-api-key') ||
          body?.adminKey ||
          body?.apiKey;
        // Timing-safe comparison so a wrong key cannot be discovered by timing.
        const isAdminKeyAuth = Boolean(
          apiKeyHeader && validAdminKeys.some((k) => timingSafeEqual(k, apiKeyHeader))
        );
        const isSuperAdminKeyAuth = Boolean(
          apiKeyHeader && superAdminKeys.some((k) => timingSafeEqual(k, apiKeyHeader))
        );

        const isAdmin = Boolean(sessionClaims || isAdminKeyAuth);
        const adminRole: AdminRole = sessionClaims
          ? sessionClaims.role
          : isSuperAdminKeyAuth
            ? 'superadmin'
            : 'admin';
        // Bank, LINE groups and audits: Super Admin or the manager-level Admin.
        const isFullAdmin = isSuperAdminKeyAuth || hasFullAdmin(adminRole);
        // A console screen edits or deletes a player only with the account
        // it showed (R46-04): from a screen loaded before the player was
        // deleted and registered again, the edit landed on the new account.
        // The console always sends it now; a caller that does not is an
        // older page and is asked to reload. This holds for the server key
        // too: the console can run on a key kept in the browser, and a script
        // that retries late is just as stale (R46-04, rest).
        const ACCOUNT_ARG: Record<string, number> = { adminSetPlayerBalance: 4, adminSetPlayerBank: 4, adminUpdatePlayerName: 2, adminDeletePlayer: 1 };
        if (isAdmin && ACCOUNT_ARG[functionName] !== undefined && !screenAccount(args[ACCOUNT_ARG[functionName]])) {
          let broken = brokenOpening(args[ACCOUNT_ARG[functionName]]);
          if (broken) {
            const id = String(args[0] || '').trim();
            const stored = await storedProfileOf(env, id.startsWith('U') ? undefined : id, id.startsWith('U') ? id : undefined).catch(() => null);
            broken = Number(stored?.registeredAt) < 0;
          }
          return new Response(JSON.stringify({ data: broken
            ? { success: false, accountDataInvalid: true, error: BROKEN_OPENING_TEXT }
            : { success: false, refreshRequired: true, error: REFRESH_SCREEN_TEXT } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }
        // The Factory Reset PIN and Factory Reset itself. A session token keeps
        // its role for up to 8 hours, so an account moved down from Super Admin
        // would otherwise keep these until its token expired. Read the stored
        // role instead; only these rare actions pay for the extra lookup.
        const isLiveSuperAdmin = async (): Promise<boolean> => {
          if (isSuperAdminKeyAuth) return true;
          // The session was checked against the stored login (role and
          // generation) at the top of this request.
          return Boolean(sessionClaims && sessionClaims.role === 'superadmin');
        };

        // `adminResetPasswordWithRecoveryCode` is deliberately unauthenticated: it IS
        // the forgotten-password path. It is safe because a single-use recovery
        // code must be presented, it is rate-limited, and every failed attempt
        // burns the presented code.
        // Caller IP for rate limiting. Read once per request so login and password
        // reset throttling share one key space per client.
        const cfClientIp =
          request.headers.get('cf-connecting-ip') ||
          request.headers.get('x-forwarded-for') ||
          'unknown';

        // Endpoints a password-change (restricted) session may reach. Without this a
        // session issued after expiry could still perform admin actions, which
        // defeats the point of blocking.
const PASSWORD_SCOPE_ALLOWED = new Set([
  'adminChangePassword',
  'adminGetPasswordStatus',
  'adminRegenerateRecoveryCodes',
  'adminResetPasswordWithRecoveryCode',
]);

// A restricted session must not be usable for anything else.
if (
  sessionClaims &&
  sessionClaims.scope === 'reset' &&
  !PASSWORD_SCOPE_ALLOWED.has(functionName)
) {
  return new Response(
    JSON.stringify({
      error: 'PasswordChangeRequired: ต้องเปลี่ยนรหัสผ่านก่อนจึงจะใช้งานระบบได้',
      requiresPasswordChange: true,
    }),
    {
      status: 403,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    }
  );
}

// getP2PResults is admin-only: it lists every duel with commission and
        // payout, and nothing outside the Admin Console reads it.
        const isPublicAllowed =
          functionName === 'getDashboardData' ||
          functionName === 'adminLogin' ||
          functionName === 'adminResetPasswordWithRecoveryCode';
        // A session that was cut off gets a 401 even on public reads, so the
        // console signs out instead of showing an empty board.
        if ((sessionRevoked && functionName !== 'adminLogin' && functionName !== 'adminResetPasswordWithRecoveryCode') || (!isPublicAllowed && !isAdmin)) {
          return new Response(JSON.stringify({ error: sessionRevoked ? 'SessionRevoked: บัญชีนี้ถูกเปลี่ยนสิทธิ์หรือปิดใช้งาน กรุณาเข้าสู่ระบบใหม่' : 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }

        // Resolve before any changes. An omitted destination must never expand to multiple groups.
        let groupTargets: string[] = [];
        const groupArg = groupArgument.get(functionName);
        const privateSummary = functionName === 'adminGetDailySummary' && args[1] === undefined;
        const silentOpen = functionName === 'adminOpenNextRocket' && args[6] === false;
        if (groupArg !== undefined && !privateSummary && !silentOpen) {
          const selected = args[groupArg];
          if (functionName === 'sendAdminMessageToLine' && typeof selected === 'string' && /^(U|PL)/.test(selected)) {
            const line = selected.startsWith('PL') ? await lineIdForShort(env, selected) : selected;
            if (line?.startsWith('U')) groupTargets = [line];
          } else {
            const available = await connectedGroupIds(env);
            if (selected === 'ALL' || (selected === undefined && available.length <= 1)) {
              groupTargets = available;
            } else if (available.includes(selected)) {
              groupTargets = [selected];
            } else if (selected !== 'NONE' || available.length !== 0) {
              return Response.json({ success: false, error: 'กรุณารีเฟรชแล้วเลือกกลุ่ม LINE ที่จะรับข้อความอีกครั้ง' },
                { status: 400, headers: corsHeaders });
            }
          }
        }

        let result: any = null;

        if (functionName === 'getDashboardData') {
          // One batched RPC for the scalar keys (instead of five separate round-trips),
          // with the list-shaped aggregates fetched in parallel alongside it.
          const [scalars, pendingBets, matchedBets, playersView, transactions, inFlightRounds] = await Promise.all([
            state(env).multi([
              'ACTIVE_ROUND',
              'ACTIVE_GROUP_ID',
              'LINE_GROUPS',
              'CHAT_LOGS',
              'CACHED_LINE_QUOTA',
              'PENDING_LINE_GROUPS',
              'BLOCKED_LINE_GROUPS',
              'STORAGE_STATS',
            ]),
            getPendingOrdersList(env),
            getMatchedOrdersList(env),
            getPlayersView(env),
            getTransactionsList(env),
            getInFlightRounds(env),
          ]);
          const [roundStr, activeGroupId, lineGroupsRaw, chatLogsRaw, cachedQuotaRaw] = scalars;
          const players = playersView.players;

          const allOrders = [...pendingBets, ...matchedBets];
          const formattedBets = allOrders.map(formatOrderForDashboard);
          const formattedInFlightRounds = (inFlightRounds || []).map((r: InFlightRound) => ({
            ...r,
            matchedOrders: (r.matchedOrders || []).map(formatOrderForDashboard),
          }));

          let parsedGroups = lineGroupsRaw ? JSON.parse(lineGroupsRaw) : [];
          if (!Array.isArray(parsedGroups)) parsedGroups = [];
          const validGroups = filterLineGroups(parsedGroups);
          const validActiveGroupId = isUsableGroupId(activeGroupId) ? activeGroupId.trim() : '';
          // No hardcoded fallback group: if nothing is stored, the console shows
          // no group until the bot hears from one.
          const lineGroups = validGroups.some(g => g.id === validActiveGroupId) || !validActiveGroupId
            ? validGroups
            : [...validGroups, { id: validActiveGroupId, name: `กลุ่มดวลสด (#${validActiveGroupId.slice(-4)})`, lastMessage: '', timestamp: 'Live' }];
          const chatLogs = chatLogsRaw ? JSON.parse(chatLogsRaw) : [];

          // High-speed non-blocking quota resolution: serve immediately from cache (< 1ms)
          let lineQuota: any = null;
          if (cachedQuotaRaw) {
            try {
              lineQuota = JSON.parse(cachedQuotaRaw);
            } catch (_) {}
          }

          // If quota not in cache or older than 60s, refresh in background without blocking dashboard RPC
          const quotaAge = lineQuota?.cachedAt ? (Date.now() - lineQuota.cachedAt) : Infinity;
          if (!lineQuota || quotaAge > 60000) {
            const token = env.LINE_CHANNEL_ACCESS_TOKEN;
            if (token) {
              const refreshQuotaPromise = (async () => {
                try {
                  const [qRes, cRes] = await Promise.all([
                    fetch('https://api.line.me/v2/bot/message/quota', { headers: { Authorization: `Bearer ${token}` } }),
                    fetch('https://api.line.me/v2/bot/message/quota/consumption', { headers: { Authorization: `Bearer ${token}` } }),
                  ]);
                  if (qRes.ok && cRes.ok) {
                    const qJson: any = await qRes.json();
                    const cJson: any = await cRes.json();
                    const totalLimit = qJson.value || 0;
                    const used = cJson.totalUsage || 0;
                    const freshQuota = {
                      type: qJson.type || 'limited',
                      limit: totalLimit,
                      totalUsage: used,
                      remaining: Math.max(0, totalLimit - used),
                      isExhausted: totalLimit > 0 && used >= totalLimit,
                      cachedAt: Date.now(),
                    };
                    await state(env).put('CACHED_LINE_QUOTA', JSON.stringify(freshQuota), { expirationTtl: 300 });
                  }
                } catch (_) {}
              })();
              if (ctx) {
                ctx.waitUntil(refreshQuotaPromise);
              } else {
                refreshQuotaPromise.catch(() => {});
              }
            }
          }

          if (isAdmin) {
            result = {
              players,
              // Rows and records left out of the list, for the console to flag (R42-08).
              playersHeld: playersView.held,
              transactions: (transactions as any[]).map(maskPayoutTx),
              bets: formattedBets,
              inFlightRounds: formattedInFlightRounds,
              chatLogs,
              activeGroupId: validActiveGroupId,
              lineGroups,
              // { id, name } so the admin can see which group is asking.
              pendingGroups: await Promise.all((JSON.parse(scalars[5] || '[]') as string[]).slice(0, 20)
                .map(async (id) => ({ id, name: await lineGroupName(env, id) }))),
              blockedGroups: JSON.parse(scalars[6] || '[]'),
              activeRound: roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380, status: 'ACTIVE' },
              roundStatus: roundStr ? (JSON.parse(roundStr).status || 'ACTIVE') : 'ACTIVE',
              serverTime: new Date().toISOString(),
              lineQuota,
              // Shown on the console from 70% of the plan's storage.
              storageWarning: (() => {
                try {
                  const st = JSON.parse(scalars[7] || 'null');
                  return st && st.pct >= 70
                    ? `พื้นที่ฐานข้อมูลใช้ไป ${st.pct}% (${(st.bytes / 1048576).toFixed(0)} MB จาก ${(st.limitBytes / 1048576).toFixed(0)} MB) วางแผนล้างระบบหรือขยายแผน`
                    : null;
                } catch (_) { return null; }
              })(),
            };
          } else {
            // Unauthenticated callers get the public board only — what the
            // LINE group already sees. There used to be a per-player view
            // keyed on args[0]: anyone who sent a PL code got that player's
            // balance, transactions and chat log with no login. And the
            // in-flight rounds went out whole, LINE user IDs and all.
            result = {
              players: [],
              transactions: [],
              bets: pendingBets.filter((b: any) => b.status === 'pending_match').map(publicOrderView),
              inFlightRounds: (inFlightRounds || []).map((r: InFlightRound) => ({
                roundId: r.roundId,
                name: r.name,
                targetMin: r.targetMin,
                targetMax: r.targetMax,
                isChotoy: r.isChotoy,
                quoteReleased: r.quoteReleased,
                launchedAt: r.launchedAt,
                matchedOrders: (r.matchedOrders || []).map(publicOrderView),
              })),
              chatLogs: [],
              activeGroupId: '',
              lineGroups: [],
              activeRound: roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380, status: 'ACTIVE' },
              roundStatus: roundStr ? (JSON.parse(roundStr).status || 'ACTIVE') : 'ACTIVE',
              serverTime: new Date().toISOString(),
            };
          }
        } else if (functionName === 'getP2PResults') {
          const settledOrders = await getSettledOrdersList(env);
          const p2p: any[] = [];
          for (const order of settledOrders) {
            if (order.winnerSide && order.winnerSide !== 'draw') {
              const isCreatorWinner = order.winnerSide === order.side;
              const winnerName = (isCreatorWinner ? order.creatorName : order.matcherName) || order.winnerName || '-';
              const loserName = (isCreatorWinner ? order.matcherName : order.creatorName) || '-';
              p2p.push({
                orderNumber: order.orderNumber,
                amount: Number(order.amount) || 0,
                winnerSide: order.winnerSide,
                winnerName,
                loserName,
                finalTime: order.finalTime || null,
                settleAt: order.settledAt || null,
                // Exposed so the operator can reconcile platform revenue per
                // round rather than inferring it from balances.
                commission: Number(order.commission) || 0,
                payout: Number(order.payout) || 0,
              });
            }
          }
          result = { success: true, p2pResults: p2p };
        } else if (functionName === 'getHeldPreQuoteOrders') {
          const pending = await getPendingOrdersList(env);
          const held = pending.filter(order => order.status === 'pending_hold' && order.betType === 'pre_quote');
          result = { success: true, heldPreQuoteOrders: held };
        } else if (functionName === 'adminGetLineQuota') {
          try {
            const token = env.LINE_CHANNEL_ACCESS_TOKEN;
            const headers = { Authorization: `Bearer ${token}` };
            const [qRes, cRes, epRes] = await Promise.all([
              fetch('https://api.line.me/v2/bot/message/quota', { headers }),
              fetch('https://api.line.me/v2/bot/message/quota/consumption', { headers }),
              fetch('https://api.line.me/v2/bot/channel/webhook/endpoint', { headers }),
            ]);
            const qJson: any = await qRes.json();
            const cJson: any = await cRes.json();
            let webhookEndpoint = '';
            try {
              const epJson: any = await epRes.json();
              webhookEndpoint = epJson.endpoint || '';
            } catch (_) {}
            const totalLimit = qJson.value || 0;
            const used = cJson.totalUsage || 0;
            result = {
              webhookEndpoint,
              type: qJson.type || 'limited',
              limit: totalLimit,
              totalUsage: used,
              remaining: Math.max(0, totalLimit - used),
              isExhausted: totalLimit > 0 && used >= totalLimit,
            };
          } catch (e: any) {
            result = { error: e?.message || 'Failed to fetch quota' };
          }
        } else if (functionName === 'adminLogin') {
          // Password authentication happens here and ONLY here. The response
          // carries a signed, expiring session token — never the API key, which
          // would reintroduce the bundle-embedded credential exposure.
          const username = (args[0] || '').toString().trim().toLowerCase();
          const password = (args[1] || '').toString().trim();

          const clientIp = cfClientIp;
          const rateKey = `login:${clientIp}`;

          const limit = await state(env).rateLimit(rateKey);
          if (!limit.allowed) {
            return new Response(
              JSON.stringify({
                success: false,
                error: `ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอ ${Math.ceil(limit.retryAfterSeconds / 60)} นาทีแล้วลองใหม่`,
              }),
              {
                status: 429,
                headers: {
                  'Content-Type': 'application/json',
                  'Retry-After': String(limit.retryAfterSeconds),
                  ...corsHeaders,
                },
              }
            );
          }

          // Dedicated login passwords take precedence over the API key, so an
          // operator can change the console password without touching the
          // server-to-server secret.
          const superPass = env.ADMIN_PASSWORD || env.ADMIN_API_KEY;
          const superUsername = (env.ADMIN_USERNAME || 'admin').toLowerCase();

          // The credential store is authoritative once a credential exists.
          // Expiry and "must change" are enforced HERE, so a stale password
          // cannot mint a session and reach any admin action.
          const outcome = await verifyAdminLogin(state(env), username, password);

          let authenticated: { username: string; role: AdminRole; gen: string } | null = null;
          // Set when a restricted (password-change) session was issued above,
          // so the normal full-session path below is skipped.
          let alreadyResponded = false;

          if (outcome.status === 'ok') {
            authenticated = { username: outcome.username, role: outcome.role, gen: outcome.gen };
          } else if (outcome.status === 'expired' || outcome.status === 'must_change') {
            // Password is CORRECT but out of policy. A restricted session is
            // still issued so the operator can reach the change-password
            // screen; every other admin action is refused server-side.
            await state(env).clearRateLimit(rateKey);
            if (!env.SESSION_SECRET) {
              result = { success: false, error: 'Server misconfiguration: SESSION_SECRET is not configured' };
            } else {
              const resetStatus = await getCredentialStatus(state(env), username);
              result = {
                success: true,
                requiresPasswordChange: true,
                passwordExpired: outcome.status === 'expired',
                daysOverdue: outcome.status === 'expired' ? outcome.daysOverdue : 0,
                scope: 'reset',
                session: await issueSessionToken(
                  resetStatus.username || username,
                  resetStatus.role || 'admin',
                  env.SESSION_SECRET,
                  60 * 60,
                  'reset',
                  outcome.gen
                ),
                username: resetStatus.username || username,
                role: resetStatus.role || 'admin',
                status: resetStatus,
                message:
                  outcome.status === 'expired'
                    ? `รหัสผ่านหมดอายุแล้ว (เกิน ${PASSWORD_MAX_AGE_DAYS} วัน) กรุณาตั้งรหัสผ่านใหม่ก่อนเข้าใช้งาน`
                    : 'กรุณาตั้งรหัสผ่านใหม่ก่อนเข้าใช้งาน',
              };
              alreadyResponded = true;
            }
          } else {
            // No stored credential yet: first login with the Wrangler secret
            // password. Hash it into the store so the plaintext secret can be
            // dropped from the deployment afterwards.
            if (superPass && username === superUsername && timingSafeEqual(password, superPass)) {
              // Since 16 Dec 2026 the env-bootstrapped "Admin" login is the
              // manager-level Admin. Super Admin is created with adminSetAccount.
              const bootstrap = await setAdminPassword(state(env), 'Admin', 'manager', password, {
                mustChange: true,
                mustChangeReason: 'initial',
              });
              authenticated = { username: 'Admin', role: 'manager', gen: bootstrap.gen };
              // First-run codes are shown once in the login response so the
              // operator can store them immediately. The session is
              // password-change scoped, matching mustChange.
              result = {
                success: true,
                bootstrapRecoveryCodes: bootstrap.recoveryCodes,
                requiresPasswordChange: true,
                scope: 'reset',
                status: await getCredentialStatus(state(env), 'Admin'),
                session: env.SESSION_SECRET
                  ? await issueSessionToken('Admin', 'manager', env.SESSION_SECRET, 60 * 60, 'reset', bootstrap.gen)
                  : undefined,
                message: 'ครั้งแรก: กรุณาตั้งรหัสผ่านใหม่และบันทึก Recovery Codes',
              };
              alreadyResponded = true;
            }
          }

          if (alreadyResponded) {
            // Restricted session already prepared above.
          } else if (!authenticated) {
            result = { success: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' };
          } else if (!env.SESSION_SECRET) {
            result = {
              success: false,
              error: 'Server misconfiguration: SESSION_SECRET is not configured',
            };
          } else {
            await state(env).clearRateLimit(rateKey);
            const status = await getCredentialStatus(state(env), authenticated.username);
            const combined = { ...(result && typeof result === 'object' ? result : {}), status };
            result = {
              ...combined,
              success: true,
              session: await issueSessionToken(authenticated.username, authenticated.role, env.SESSION_SECRET, undefined, 'full', authenticated.gen),
              username: authenticated.username,
              role: authenticated.role,
              expiresIn: 8 * 60 * 60,
            };
          }
        } else if (functionName === 'adminGetPasswordStatus') {
          const target = sessionClaims?.sub || args[0];
          if (!target) {
            result = { success: false, error: 'ไม่พบข้อมูลผู้ใช้' };
          } else {
            result = { success: true, status: await getCredentialStatus(state(env), String(target)) };
          }
        } else if (functionName === 'adminChangePassword') {
          // Self-service. Requires the session identity AND the current
          // password, so a stolen session alone cannot lock out the owner.
          if (!sessionClaims) {
            result = { success: false, error: 'กรุณาเข้าสู่ระบบก่อนเปลี่ยนรหัสผ่าน' };
          } else {
            const currentPassword = String(args[0] || '');
            const newPassword = String(args[1] || '');
            try {
              const changed = await changeAdminPassword(
                state(env),
                sessionClaims.sub,
                currentPassword,
                newPassword,
                testWriteHooks
              );
              // Hand back a FULL-scope session.
              //
              // The session used to reach this endpoint is scope:'reset' — the
              // one minted at login when the credential was flagged mustChange.
              // Returning only recovery codes left the browser holding that
              // restricted token forever: every subsequent call (getDashboardData
              // included) was refused with 403 PasswordChangeRequired, so the
              // console rendered permanently empty. That is what made LINE OA
              // deposits look like they never reached the Admin Portal.
              // The password is now rotated, so the restricted scope has done its
              // job and must be upgraded in the same response.
              result = {
                success: true,
                recoveryCodes: changed.recoveryCodes,
                daysUntilExpiry: changed.daysUntilExpiry,
                maxAgeDays: PASSWORD_MAX_AGE_DAYS,
                ...(env.SESSION_SECRET
                  ? {
                      session: await issueSessionToken(
                        sessionClaims.sub,
                        changed.role,
                        env.SESSION_SECRET,
                        undefined,
                        'full',
                        changed.gen
                      ),
                      username: sessionClaims.sub,
                      role: changed.role,
                      expiresIn: 8 * 60 * 60,
                    }
                  : {}),
              };
            } catch (err) {
              if (String((err as Error)?.message || '').includes('actor_revoked')) throw err;
              result = { success: false, error: (err as Error)?.message || 'เปลี่ยนรหัสผ่านไม่สำเร็จ' };
            }
          }
        } else if (functionName === 'adminResetPasswordWithRecoveryCode') {
          // Unauthenticated by design — this is the forgotten-password path.
          // Guarded by: single-use code + strict rate limiting + code burn.
          const resetRateKey = `reset:${cfClientIp}`;
          const resetLimit = await state(env).rateLimit(resetRateKey);
          if (!resetLimit.allowed) {
            return new Response(
              JSON.stringify({
                success: false,
                error: `ลองรีเซ็ตหลายครั้งเกินไป กรุณารอ ${Math.ceil(resetLimit.retryAfterSeconds / 60)} นาทีแล้วลองใหม่`,
              }),
              {
                status: 429,
                headers: {
                  'Content-Type': 'application/json',
                  'Retry-After': String(resetLimit.retryAfterSeconds),
                  ...corsHeaders,
                },
              }
            );
          }
          try {
            const reset = await resetAdminPasswordWithRecoveryCode(
              state(env),
              String(args[0] || ''),
              String(args[1] || ''),
              String(args[2] || '')
            );
            await state(env).clearRateLimit(resetRateKey);
            result = {
              success: true,
              username: reset.username,
              role: reset.role,
              recoveryCodes: reset.recoveryCodes,
              daysUntilExpiry: reset.daysUntilExpiry,
              maxAgeDays: PASSWORD_MAX_AGE_DAYS,
              // A recovery code + a new password is a complete authentication,
              // so the operator is signed straight in instead of being bounced
              // back to the login form (which would otherwise leave any stale
              // restricted token in session storage).
              ...(env.SESSION_SECRET
                ? {
                    session: await issueSessionToken(reset.username, reset.role, env.SESSION_SECRET, undefined, 'full', reset.gen),
                    expiresIn: 8 * 60 * 60,
                  }
                : {}),
            };
          } catch (err) {
            result = { success: false, error: (err as Error)?.message || 'รีเซ็ตรหัสผ่านไม่สำเร็จ' };
          }
        } else if (functionName === 'adminRegenerateRecoveryCodes') {
          // Codes are shown exactly once, so a lost set needs regenerating
          // without forcing a full password change. Requires the current
          // password so a stolen session cannot destroy the owner's codes.
          if (!sessionClaims) {
            result = { success: false, error: 'กรุณาเข้าสู่ระบบก่อนสร้าง Recovery Codes ใหม่' };
          } else {
            try {
              const regen = await regenerateRecoveryCodes(
                state(env),
                sessionClaims.sub,
                String(args[0] || '')
              );
              result = {
                success: true,
                recoveryCodes: regen.recoveryCodes,
                invalidated: regen.invalidated,
              };
            } catch (err) {
              result = { success: false, error: (err as Error)?.message || 'สร้าง Recovery Codes ใหม่ไม่สำเร็จ' };
            }
          }
        } else if (functionName === 'adminValidatePassword') {
          // Client-side-strength pre-check so the UI can guide without a
          // round-trip. The server re-validates regardless.
          result = validatePasswordStrength(String(args[0] || ''));
        } else if (functionName === 'adminApproveTransaction') {
          const txId = args[0];
          const txs = await getTransactionsList(env);
          const targetTx = txs.find(t => t.id === txId);
          if (!targetTx) {
            result = { success: false, error: 'Transaction not found', txId };
          } else {
            const isWithdrawal = String(txId).startsWith('WD') || targetTx.type === 'withdraw';
            const stored = Number(targetTx.requestedAmount) || 0;
            // The admin may type the amount for a deposit whose slip the
            // scanner could not read (stored amount 0, or a wrong guess). A
            // slip the scanner verified keeps its proven amount.
            const typed = Number(args[1]);
            const hasTyped = !isWithdrawal && args[1] !== undefined && args[1] !== null && args[1] !== '';
            const verified = (targetTx as any).slipVerified === true && stored > 0;
            const hasAccountRef = Boolean((targetTx as any).accountRef && typeof (targetTx as any).accountRef === 'object');
            const operator = String((sessionClaims as any)?.username || (sessionClaims as any)?.sub || adminRole);
            let amountError = '';
            // The slip's bank reference. Every deposit approval takes the one
            // SLIP:<ref> claim per bank transfer, in the same step as the
            // credit, so one transfer can never be credited twice across two
            // review entries. When the scanner could not read the slip, the
            // admin types the reference printed on it.
            const rowMessageId = String(targetTx.messageId || (/^\d{10,25}$/.test(String(targetTx.slipRef || '')) ? targetTx.slipRef : ''));
            const storedRef = targetTx.slipRef && targetTx.slipRef !== rowMessageId ? String(targetTx.slipRef) : '';
            // Kept as typed (trimmed); the alias claim covers case and dashes.
            const typedRef = slipRefExact(args[2]);
            const bankRef = storedRef || typedRef;
            // Two decimal places at most; 1.15 * 100 is 114.99999999999999 in
            // floating point, so compare with a tolerance, not exactly.
            const twoDp = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
            if (!isWithdrawal && Number(targetTx.createdAt) > 0 && Date.now() - Number(targetTx.createdAt) > SLIP_APPROVAL_MAX_AGE_MS) {
              amountError = 'รายการนี้เก่ากว่า 1 ปี อนุมัติจากหน้านี้ไม่ได้ ให้ Super Admin ตรวจกับรายการเดินบัญชีแล้วปรับยอดเอง';
            } else if (!isWithdrawal && (targetTx as any).slipInvalid === true) {
              amountError = 'สลิปนี้โอนเข้าบัญชีที่ไม่ใช่ของเรา อนุมัติไม่ได้';
            } else if (!isWithdrawal && (targetTx as any).slipDuplicate === true) {
              amountError = `สลิปนี้ (เลขอ้างอิง ${targetTx.slipRef}) ถูกเติมเครดิตไปแล้ว อนุมัติซ้ำไม่ได้ กรุณากดปฏิเสธรายการนี้`;
            } else if (!isWithdrawal && !hasAccountRef && args[3] !== true) {
              // Held before slips recorded their account: the time alone does
              // not prove which opening of the account the slip came for
              // (R46-05). The admin confirms it separately, and the
              // confirmation is kept on the entry.
              amountError = 'รายการนี้ค้างมาจากก่อนที่ระบบจะบันทึกรุ่นบัญชีไว้ จึงยืนยันไม่ได้ว่าผู้เล่นตอนนี้คือเจ้าของสลิป — ตรวจหลักฐานการโอนกับผู้เล่นแล้วติ๊กยืนยันก่อนอนุมัติ';
            } else if (!isWithdrawal && !bankRef) {
              amountError = 'กรอกเลขอ้างอิงจากสลิปก่อนอนุมัติ (ใช้กันเติมซ้ำ)';
            } else if (!isWithdrawal && !storedRef && slipRefAlias(typedRef).length < 8) {
              amountError = 'เลขอ้างอิงสั้นเกินไป กรอกให้ครบตามสลิป';
            } else if (hasTyped && (!Number.isFinite(typed) || typed <= 0 || typed > 1_000_000 || !twoDp(typed))) {
              amountError = 'ยอดที่ระบุไม่ถูกต้อง';
            } else if (hasTyped && verified && typed !== stored) {
              amountError = `สลิปนี้ตรวจแล้วว่าโอน ${stored.toLocaleString()} บาท แก้ยอดไม่ได้`;
            } else if (!isWithdrawal && !hasTyped && !(stored > 0)) {
              amountError = 'รายการนี้ยังไม่มียอด กรุณากรอกยอดที่โอนจริงก่อนอนุมัติ';
            }
            const requested = hasTyped ? typed : stored;
            if (amountError) {
              result = { success: false, error: amountError, txId };
            } else {
            // Status flip and credit in ONE atomic step, conditional on the
            // stored status. Two approve clicks (or two admins) used to both
            // pass the "already processed" check and credit the deposit twice.
            // A slip the scanner verified but could not credit: approving it
            // uses the slip up in the same step, so the player sending it
            // again cannot be credited a second time. If it was already
            // credited that way meanwhile, the approval is refused.
            const slipClaim = !isWithdrawal && bankRef && requested > 0
              ? slipClaims(bankRef, { amount: requested, playerId: targetTx.playerId, lineUserId: targetTx.lineUserId, txId, at: Date.now(), by: 'admin' })
              : undefined;
            const typedCredit = hasTyped && requested !== stored;
            const res = await ledger(env, {
              ...(slipClaim ? { claims: slipClaim } : {}),
              transactions: [{
                id: txId,
                mustExist: true,
                expectStatusNotIn: ['success', 'rejected', 'reserved', 'sending'],
                patch: {
                  ...(typedCredit
                    ? { status: 'success', requestedAmount: requested, actualAmount: requested, reviewReason: `Manually approved: ${requested} THB entered by admin` }
                    : { status: 'success', actualAmount: requested }),
                  ...(!isWithdrawal && bankRef && !storedRef ? { slipRef: bankRef, ...(rowMessageId ? { messageId: rowMessageId } : {}) } : {}),
                  ...(!isWithdrawal && !hasAccountRef ? { accountConfirmedBy: operator, accountConfirmedAt: Date.now() } : {}),
                },
                creditRequested: !typedCredit && !isWithdrawal && requested > 0,
              }],
              ...(typedCredit
                ? { balances: [{ shortId: targetTx.playerId, lineUserId: targetTx.lineUserId, delta: requested, ...slipAccountCheck(targetTx) }] }
                : {}),
            }, ctx);

            if (!res.ok) {
              result = res.reason === 'tx_status'
                ? { success: false, error: 'รายการนี้ได้รับการดำเนินการไปแล้ว', txId }
                : res.reason === 'claimed'
                ? { success: false, duplicate: true, error: String(res.detail || '').startsWith('SLIP_ALIAS:')
                    ? `มีสลิปเลขอ้างอิงใกล้เคียง ${bankRef} (ต่างแค่ตัวพิมพ์หรือขีด) เติมไปแล้ว — ไม่ได้เติม ตรวจกับบัญชีธนาคารก่อน`
                    : `สลิป ${bankRef} ถูกเติมเครดิตไปแล้ว — ไม่ได้เติมซ้ำ กรุณากดปฏิเสธรายการนี้`, txId }
                : res.reason === 'stale_account'
                ? { success: false, staleAccount: true, txId,
                    error: 'สลิปนี้ส่งมาก่อนที่บัญชีผู้เล่นจะถูกลบและเปิดใหม่ จึงไม่เติมให้บัญชีใหม่อัตโนมัติ — ตรวจว่าเป็นเจ้าของเดียวกันจริง แล้วปรับยอดเองพร้อมบันทึกเหตุผล หรือปฏิเสธรายการนี้' }
                : { success: false, error: `อนุมัติไม่สำเร็จ (${res.reason}) — ไม่มีการเปลี่ยนแปลงยอดเงิน`, txId, ledgerFailure: true };
            } else {
              const tx = res.transactions[txId] || targetTx;
              const credited = res.balances[0];
              const effectiveLine = credited?.lineUserId ||
                (tx.lineUserId && tx.lineUserId.startsWith('U') ? tx.lineUserId : '') ||
                (await lineIdForShort(env, tx.playerId)) || '';
              mirrorTransactionToSheets(tx, env, ctx);

              if (effectiveLine && effectiveLine.startsWith('U')) {
                const text = isWithdrawal
                  ? generateNoticeFlex('โอนเงินถอนแล้ว', `โอน ${requested.toLocaleString()} บาท เข้าบัญชีของคุณแล้ว`, 'out')
                  : generateNoticeFlex('เติมเครดิตแล้ว', `ฝาก ${requested.toLocaleString()} บาท\nยอดคงเหลือ ${(credited?.after ?? 0).toLocaleString()} pt`, 'in');
                ctx?.waitUntil(pushToLine(effectiveLine, text, env).catch(e => console.error(e)));
              }
              result = {
                success: true,
                txId,
                ...(credited ? { balance: credited.after } : {}),
                ...(!isWithdrawal && !(requested > 0)
                  ? { warning: 'ยอดฝากในรายการนี้เป็น 0 — ไม่ได้เพิ่มเครดิต กรุณาปรับยอดผู้เล่นด้วยตนเอง' }
                  : {}),
              };
            }
            }
          }
        } else if (functionName === 'adminRescanSlip') {
          // Run a pending deposit's slip image through the slip scanner again
          // (e.g. the first scan failed on an outage). A verified slip credits
          // exactly what it proves, under the same SLIP:<ref> claim as the
          // automatic path, so it can never be credited twice.
          const txId = String(args[0] || '');
          const txs = await getTransactionsList(env);
          const targetTx: any = txs.find(t => t.id === txId);
          const isWithdrawal = !targetTx || String(txId).startsWith('WD') || targetTx.type === 'withdraw';
          const messageId = targetTx
            ? String(targetTx.messageId || (/^\d{10,25}$/.test(String(targetTx.slipRef || '')) ? targetTx.slipRef : ''))
            : '';
          if (!targetTx) {
            result = { success: false, error: 'ไม่พบรายการนี้', txId };
          } else if (isWithdrawal) {
            result = { success: false, error: 'รายการถอนเงินไม่มีสลิปให้ตรวจ', txId };
          } else if (targetTx.status === 'success' || targetTx.status === 'rejected') {
            result = { success: false, error: 'รายการนี้ได้รับการดำเนินการไปแล้ว', txId };
          } else if (!messageId) {
            result = { success: false, error: 'รายการนี้ไม่มีรูปสลิปให้ตรวจซ้ำ กรุณาตรวจยอดเองแล้วกรอกยอด', txId };
          } else {
            const scan = await scanSlipImage(messageId, env, Number(targetTx.createdAt) || Date.now());
            if (!scan.ok) {
              // Keep what the scan learned (the bank reference, the reason) on
              // the entry for whoever reviews it next.
              await ledger(env, {
                transactions: [{
                  id: txId, mustExist: true, expectStatusNotIn: ['success', 'rejected', 'reserved', 'sending'],
                  patch: {
                    ...(scan.invalid ? { status: 'rejected', slipInvalid: true } : {}),
                    reviewReason: `Admin rescan failed: ${scan.detail}`,
                    ...(scan.refCode && !(targetTx.slipRef && targetTx.slipRef !== messageId) ? { slipRef: scan.refCode, messageId } : {}),
                  },
                }],
              }, ctx).catch(() => null);
              result = {
                success: false,
                error: scan.invalid ? 'สลิปนี้โอนเข้าบัญชีที่ไม่ใช่ของเรา บันทึกเป็นปฏิเสธแล้ว ไม่เติมเครดิต' : `ตรวจสลิปไม่ผ่าน: ${scan.detail}`,
                txId,
                ...(scan.invalid ? { invalid: true } : {}),
                ...(scan.refCode ? { refCode: scan.refCode } : {}),
              };
            } else {
              const res = await ledger(env, {
                claims: slipClaims(scan.refCode, { amount: scan.amount, playerId: targetTx.playerId, lineUserId: targetTx.lineUserId, txId, messageId, at: Date.now() }),
                transactions: [{
                  id: txId,
                  mustExist: true,
                  expectStatusNotIn: ['success', 'rejected'],
                  patch: {
                    status: 'success',
                    requestedAmount: scan.amount,
                    actualAmount: scan.amount,
                    slipRef: scan.refCode,
                    slipVerified: true,
                    messageId,
                    reviewReason: `Verified by admin rescan. Ref: ${scan.refCode}`,
                  },
                }],
                balances: [{ shortId: targetTx.playerId, lineUserId: targetTx.lineUserId, delta: scan.amount }],
              }, ctx);
              if (!res.ok) {
                result = res.reason === 'claimed'
                  ? { success: false, duplicate: true, error: `สลิปนี้ (เลขอ้างอิง ${scan.refCode}) ถูกเติมเครดิตไปแล้ว ไม่เติมซ้ำ กรุณากดปฏิเสธรายการนี้`, txId }
                  : res.reason === 'tx_status'
                  ? { success: false, error: 'รายการนี้ได้รับการดำเนินการไปแล้ว', txId }
                  : { success: false, error: `เติมเครดิตไม่สำเร็จ (${res.reason}) ไม่มีการเปลี่ยนแปลงยอดเงิน`, txId };
              } else {
                const tx = res.transactions[txId] || targetTx;
                const credited = res.balances[0];
                mirrorTransactionToSheets(tx, env, ctx);
                const line = credited?.lineUserId || (String(tx.lineUserId || '').startsWith('U') ? tx.lineUserId : '');
                if (line && line.startsWith('U')) {
                  const text = generateNoticeFlex('เติมเครดิตแล้ว', `ฝาก ${scan.amount.toLocaleString()} บาท\nยอดคงเหลือ ${(credited?.after ?? 0).toLocaleString()} pt`, 'in');
                  ctx?.waitUntil(pushToLine(line, text, env).catch(e => console.error(e)));
                }
                result = { success: true, txId, amount: scan.amount, refCode: scan.refCode, ...(credited ? { balance: credited.after } : {}) };
              }
            }
          }
        } else if (functionName === 'adminRejectTransaction') {
          const txId = args[0];
          const reason = args[1] || 'ไม่พบยอดเงินเข้าบัญชี';
          const txs = await getTransactionsList(env);
          const targetTx = txs.find(t => t.id === txId);
          if (!targetTx) {
            result = { success: false, error: 'Transaction not found', txId };
          } else {
            const isWithdrawal = String(txId).startsWith('WD') || targetTx.type === 'withdraw';
            const requested = Number(targetTx.requestedAmount) || 0;
            // A rejected withdrawal returns the points that were locked when it
            // was requested — exactly once, in the same step as the status flip.
            const res = await ledger(env, {
              transactions: [{
                id: txId,
                mustExist: true,
                // A reserved or sending payout is closed only from the payout page.
                expectStatusNotIn: ['success', 'rejected', 'reserved', 'sending'],
                patch: { status: 'rejected', reviewReason: reason },
                creditRequested: isWithdrawal && requested > 0,
              }],
            }, ctx);

            if (!res.ok) {
              result = res.reason === 'tx_status'
                ? { success: false, error: 'รายการนี้ได้รับการดำเนินการไปแล้ว', txId }
                : { success: false, error: `ปฏิเสธไม่สำเร็จ (${res.reason}) — ไม่มีการเปลี่ยนแปลงยอดเงิน`, txId, ledgerFailure: true };
            } else {
              const tx = res.transactions[txId] || targetTx;
              const credited = res.balances[0];
              const effectiveLine = credited?.lineUserId ||
                (tx.lineUserId && tx.lineUserId.startsWith('U') ? tx.lineUserId : '') ||
                (await lineIdForShort(env, tx.playerId)) || '';
              mirrorTransactionToSheets(tx, env, ctx);

              if (effectiveLine && effectiveLine.startsWith('U')) {
                const text = isWithdrawal
                  ? generateNoticeFlex('คำขอถอนถูกปฏิเสธ', `เหตุผล: ${reason}\nคืน ${requested.toLocaleString()} pt เข้ากระเป๋าแล้ว ยอดคงเหลือ ${(credited?.after ?? 0).toLocaleString()} pt`, 'error')
                  : generateNoticeFlex('รายการฝากถูกปฏิเสธ', `ยอด ${requested.toLocaleString()} บาท\nเหตุผล: ${reason}`, 'error');
                ctx?.waitUntil(pushToLine(effectiveLine, text, env).catch(e => console.error(e)));
              }
              result = { success: true, txId };
            }
          }
        } else if (functionName === 'adminRequestCancelBet') {
          const rawId = args[0] ? String(args[0]).trim() : '';
          const orderNo = rawId.replace(/^bet_/, '');
          const order = await getOrderRecord(orderNo, env);
          if (!order) {
            result = { success: false, error: `ไม่พบข้อมูลแผล Order #${orderNo}` };
          } else if (order.status === 'matched_paired') {
            // The mirror half of an auto-matched pair: its stake is settled
            // (or refunded) through the partner order, which names both players.
            result = {
              success: false,
              error: `แผล Order #${orderNo} เป็นคู่ที่จับอัตโนมัติ — กรุณายกเลิกที่แผลของ ${order.matcherName || order.matcherId || 'คู่ดวล'} ที่จับคู่กับแผลนี้แทน`,
            };
          } else {
            // Only an order that still holds stake can be cancelled. This used to
            // exclude just `cancelled` and `resolved`, so a SETTLED order could be
            // cancelled after payout and both players refunded on top of it.
            // refundOrderOnce re-checks the stored status atomically.
            // A matched order is locked: not even an admin may cancel it one
            // by one. Voiding the whole round remains the only refund for a
            // matched duel. The status is re-checked atomically here, so a
            // match landing at the same moment is refused too.
            const refund = await refundOrderOnce(order, env, ctx, 'admin_cancel', {
              allowedStatuses: ['pending_match', 'pending_hold', 'refunding'],
            });

            if (!refund.refunded) {
              const now = refund.order?.status || order.status;
              result = refund.reason === 'claim_unavailable'
                ? { success: false, error: 'ระบบไม่สามารถยืนยันรายการได้ในขณะนี้ — ไม่มีการคืนแต้ม กรุณาลองใหม่', ledgerFailure: true }
                : refund.reason === 'already_refunded' || now === 'cancelled'
                  ? {
                      success: true,
                      orderNumber: orderNo,
                      alreadyRefunded: true,
                      message: `แผล Order #${orderNo} ถูกยกเลิก/คืนแต้มไปแล้ว — ไม่ได้คืนแต้มซ้ำ`,
                    }
                  : now === 'matched'
                    ? { success: false, locked: true, error: `แผล Order #${orderNo} ต่อติดแล้ว — ระบบล็อก ไม่สามารถยกเลิกรายแผลได้ (คืนเงินได้ทางเดียวคือ "โมฆะรอบ")` }
                    : { success: false, error: `แผล Order #${orderNo} อยู่ในสถานะ ${now} แล้ว — ไม่สามารถยกเลิก/คืนแต้มได้` };
            } else {
              // Tell the player. A silent refund is indistinguishable from a
              // failed one, and the player has no way to know the order is gone.
              const notifyTargets = [order.creatorLineUserId, refund.matcherCredited ? order.matcherLineUserId : null]
                .filter((x): x is string => typeof x === 'string' && x.startsWith('U'));
              if (refund.amount > 0 && notifyTargets.length > 0) {
                const notify = Promise.all(notifyTargets.map((to) => pushToLine(
                  to,
                  generateNoticeFlex(`แอดมินยกเลิกออเดอร์ #${orderNo}`, `คืนเครดิต +${refund.amount.toLocaleString()} pt เข้ากระเป๋าแล้ว`, 'in'),
                  env
                ))).catch((e) => console.error('[Worker] admin cancel notice failed:', e));
                if (ctx) ctx.waitUntil(notify);
                else await notify;
              }
              result = {
                success: true,
                orderNumber: orderNo,
                refundedAmount: refund.amount,
                creatorCredited: refund.creatorCredited,
                matcherCredited: refund.matcherCredited,
              };
            }
          }
        } else if (functionName === 'adminTransactionsForRange') {
          // args: [fromDay, toDay] (YYYY-MM-DD, Bangkok). Read from the permanent
          // ledger records, not the dashboard's recent window, so a report for
          // last week is complete. An entry counts on its payment day (paidAt)
          // when it has one, otherwise the day it was created.
          const from = String(args[0] || '');
          const to = String(args[1] || '');
          const valid = /^\d{4}-\d{2}-\d{2}$/;
          const span = valid.test(from) && valid.test(to) ? (Date.parse(to) - Date.parse(from)) / 86400000 : -1;
          // Up to 186 days, so a whole half-year period between resets fits;
          // the row cap below is what bounds the work.
          if (span < 0 || span > 185) {
            result = { success: false, error: 'ช่วงวันที่ไม่ถูกต้อง (ไม่เกิน 186 วัน)' };
          } else {
            const days: string[] = [];
            for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10));
            try {
              const { records, missing, truncated } = await getTxRecordsForDaysChecked(days, env, RANGE_MAX_ROWS);
              const sinceRaw = await state(env).getStrict('LEDGER_RECORDS_SINCE');
              const sinceMs = Number(sinceRaw) || 0;
              const coverageFrom = sinceMs ? bangkokDay(sinceMs) : '';
              const effective = (t: any) => bangkokDay(Number(t.paidAt) || Number(t.createdAt) || 0);
              const rows = records.filter((t: any) => effective(t) >= from && effective(t) <= to);
              // Complete only when every indexed record was found and the
              // period starts at or after the moment the current records began
              // (a reset at 14:00 makes that whole day partial, not complete).
              const fromMs = Date.parse(`${from}T00:00:00+07:00`);
              const complete = missing === 0 && sinceMs > 0 && fromMs >= sinceMs;
              result = truncated || rows.length > RANGE_MAX_ROWS
                ? { success: false, tooLarge: true, error: `ช่วงนี้มีรายการเกิน ${RANGE_MAX_ROWS.toLocaleString()} รายการ แบ่งออกเป็นช่วงสั้นลง (เช่น ทีละเดือน) แล้วรวมยอดแต่ละช่วง` }
                : { success: true, from, to, coverageFrom, coverageFromTime: sinceMs, missing, complete, transactions: rows.map(maskPayoutTx) };
            } catch (err) {
              result = { success: false, error: 'อ่านประวัติไม่สำเร็จ ลองใหม่' };
            }
          }
        } else if (functionName === 'adminCommissionHistory') {
          result = { days: await state(env).commissionHistory() };
        } else if (functionName === 'adminGetBankDetails') {
          // Readable by any admin — the deposit screen needs it and it is not
          // a secret beyond what players already see in LINE.
          result = { success: true, ...await getBankSettings(env) };
        } else if (functionName === 'adminSetActiveBank') {
          // Super Admin or Admin, like editing: this decides where deposits go.
          if (!isFullAdmin) {
            result = { success: false, error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้นที่เปลี่ยนบัญชีรับเงินได้' };
          } else {
            const switched = await setActivePaymentBank(env, args[0]);
            result = switched
              ? { success: true, ...switched }
              : { success: false, error: 'บัญชีนี้ยังไม่ได้ตั้งค่า กรุณากรอกข้อมูลและบันทึกก่อน' };
          }
        } else if (functionName === 'adminSetBankDetails') {
          // Super Admin or Admin: this is where player money is instructed to go,
          // so a limited-admin session must not be able to
          // redirect deposits. With a stale account number, players transfer into the void.
          if (!isFullAdmin) {
            result = { success: false, error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้นที่แก้ไขบัญชีรับเงินได้' };
          } else {
            const saved = await setPaymentBank(env, {
              bankName: args[0],
              accountNumber: args[1],
              accountName: args[2],
              note: args[3],
            }, args[4]);
            if (!saved) {
              result = { success: false, error: 'กรุณากรอก ธนาคาร / เลขบัญชี / ชื่อบัญชี ให้ครบถ้วน' };
            } else {
              const now = await getBankSettings(env);
              result = { success: true, bank: saved, active: now.active, live: now.bank };
            }
          }
        } else if (functionName === 'adminSetPlayerBalance') {
          const userId = args[0];
          // An empty or mistyped amount used to become 0 and wipe the balance.
          // Two decimals at most: 1.005 used to be stored as 1 (R44-10).
          const newBalIn = amountInput(args[1], true);
          const newBalRaw = newBalIn === null ? NaN : newBalIn;
          if (!Number.isFinite(newBalRaw) || newBalRaw < 0) {
            return new Response(JSON.stringify({ success: false, error: 'ยอดเครดิตต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป ทศนิยมไม่เกิน 2 ตำแหน่ง — ยอดเงินไม่เปลี่ยนแปลง' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          const newBal = newBalRaw;
          const passedName = args[2] ? String(args[2]).trim() : '';

          // args[3] is the balance the admin was looking at: if a bet or payout
          // changed it meanwhile, the edit is refused rather than overwriting
          // the newer balance. Checked before anything is written.
          const seenRaw = args[3] === '' || args[3] === null || args[3] === undefined ? NaN : Number(args[3]);
          if (!Number.isFinite(seenRaw)) {
            // Older consoles did not send what they showed; an absolute edit
            // without it could overwrite a newer balance.
            return new Response(JSON.stringify({ data: { success: false, error: 'หน้านี้เป็นรุ่นเก่า กรุณารีเฟรชหน้าแล้วแก้ยอดอีกครั้ง — ยอดเงินไม่เปลี่ยนแปลง' } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }

          // Identify the player without creating anything. The ledger resolves
          // the stored profile (PL…, a LINE id, or a legacy id such as
          // AB123456) and refuses with player_not_found if there is none.
          //
          // Audit C01 (19 Dec 2026): this used to save the profile with the new
          // balance first. For an id the ledger could not resolve, that save
          // wrote the balance directly and the ledger then answered "not
          // found", so the console said nothing changed while it had. The
          // balance now moves only inside the ledger commit, together with its
          // ADMIN_ADJUST entry, or not at all.
          const uid = String(userId || '').trim();
          const players = await getPlayersList(env);
          const player = players.find(p => p.id === uid || p.lineUserId === uid || (p.shortId && p.shortId === uid));
          // Hints only: the ledger checks the owner of every key it writes
          // and refuses a pair that is not one player (R34-01). Only a
          // well-formed LINE id is passed as one (R34-07).
          const lineHint = (isLineUserId(player?.lineUserId) ? String(player!.lineUserId) : '')
            || (isLineUserId(uid) ? uid : '')
            || (await lineIdForShort(env, uid)) || '';
          const shortHint = player?.shortId || (isLineUserId(uid) ? '' : uid);
          if (!uid || (!lineHint && !shortHint)) {
            result = { success: false, error: 'ไม่พบผู้เล่นนี้ — ยอดเงินไม่เปลี่ยนแปลง', playerNotFound: true };
          } else {
            // No displayName here: the name is saved by adminUpdatePlayerName.
            // The console sends the name it opened with, and writing that back
            // undid a rename another admin made meanwhile (audit R32-06).
            const setRes = await ledgerWithReceipt(env, {
              balances: [{
                shortId: shortHint || undefined,
                lineUserId: lineHint || undefined,
                set: newBal,
                expectBefore: seenRaw,
                rejectMalformedLine: true,
                // args[4]: the account the screen showed (R44-02).
                ...(screenAccount(args[4]) ? { expectAccount: screenAccount(args[4])! } : {}),
              }],
              journal: {
                idPrefix: 'ADJ',
                slipRef: 'ADMIN_ADJUST',
                type: 'deposit',
                reason: 'Admin set balance: {before} → {after}',
                fields: { operator: String((sessionClaims as any)?.username || (sessionClaims as any)?.sub || adminRole) },
                timestamp: formatTime(),
              },
            } as any, ctx);
            if (!setRes.ok && setRes.uncertain && setRes.settled !== 'not_committed') {
              // The answer was lost. 'committed': the edit landed. 'unknown':
              // it may have. Either way "unchanged" would be false (R32-02).
              const nowP = await storedProfileOf(env, shortHint, lineHint);
              const nowBal = nowP ? Number(nowP.balance) || 0 : null;
              if (setRes.settled === 'committed') {
                // The exact committed entry and balance, from the receipt (R33-03).
                const mirrored = await mirrorRecovered(env, setRes.receipt, ctx);
                // What this edit set, from its receipt, and separately what the
                // balance is now: another move may have landed since (R34-08).
                // The typed amount is never reported as the stored one.
                const setTo = Number((setRes.receipt?.balances || [])[0]?.after);
                const committedBal = Number.isFinite(setTo) ? setTo : null;
                result = { success: true, confirmedLate: true, balance: committedBal, currentBalance: nowBal, dmQueued: false,
                  ...(mirrored.pending ? { sheetsPending: mirrored.pending } : {}),
                  note: 'ปรับยอดสำเร็จแล้ว (ยืนยันจากบันทึกหลังการเชื่อมต่อขัดข้อง) — ระบบไม่ได้ส่งแจ้งเตือน LINE ให้รายการนี้' +
                    (committedBal !== null && nowBal !== null && nowBal !== committedBal ? ` · ยอดตอนนี้ ${nowBal.toLocaleString()} pt (มีรายการอื่นหลังการปรับนี้)` : '') +
                    (mirrored.pending ? ` · ส่งประวัติไป Google Sheets ไม่ได้ ${mirrored.pending} รายการ (บันทึกไว้ในรายการส่งไม่สำเร็จ)` : '') };
              } else {
                result = { success: false, uncertain: true, currentBalance: nowBal,
                  error: `ยังยืนยันผลการปรับยอดไม่ได้ (การเชื่อมต่อขัดข้องระหว่างบันทึก)${nowBal !== null ? ` — ยอดที่อ่านได้ตอนนี้ ${nowBal.toLocaleString()} pt` : ''} ตรวจยอดและประวัติรายการ ADMIN_ADJUST ก่อนทำซ้ำ` };
              }
            } else if (!setRes.ok) {
              result = setRes.reason === 'stale_account'
                ? { success: false, error: STALE_ACCOUNT_TEXT, staleAccount: true }
                : setRes.reason === 'stale_balance'
                ? { success: false, error: `ยอดของผู้เล่นเปลี่ยนไประหว่างนี้ (ตอนนี้ ${Number(setRes.current?.balance) || 0} pt) — ยังไม่ได้ปรับ เปิดใหม่แล้วตรวจอีกครั้ง`, staleBalance: true }
                : setRes.reason === 'player_not_found'
                  ? { success: false, error: 'ไม่พบผู้เล่นนี้ในระบบบัญชี — ยอดเงินไม่เปลี่ยนแปลง', playerNotFound: true }
                  : setRes.reason === 'identity_conflict'
                    ? { success: false, error: 'ข้อมูลเจ้าของบัญชีนี้ขัดกัน (รหัสผู้เล่นกับ LINE ID ไม่ตรงกัน) — ยอดเงินไม่เปลี่ยนแปลง ต้องตรวจข้อมูลผู้เล่นก่อน', identityConflict: true }
                    : setRes.reason === 'invalid_line_id'
                      ? { success: false, error: 'LINE ID ของผู้เล่นนี้ไม่ถูกรูปแบบ — ยอดเงินไม่เปลี่ยนแปลง ต้องตรวจข้อมูลผู้เล่นก่อน', invalidLineId: true }
                      : { success: false, error: `ปรับยอดไม่สำเร็จ (${setRes.reason}) — ยอดเงินไม่เปลี่ยนแปลง`, ledgerFailure: true };
            } else {
              const done = setRes.balances[0];
              const oldBal = Number(done?.before) || 0;
              const finalBal = Number(done?.after ?? newBal);
              const entry = Object.values(setRes.transactions || {})[0];
              if (entry) mirrorTransactionToSheets(entry as any, env, ctx);

              // Tell the player over LINE. The DM goes out in the background,
              // so the answer says it was queued, not delivered.
              const targetLineUserId = isLineUserId(done?.lineUserId) ? String(done!.lineUserId) : '';
              let dmQueued = false;
              if (targetLineUserId) {
                try {
                  const displayName = done?.displayName || passedName || player?.name || 'ผู้เล่น';
                  const adjustFlex = generateCreditAdjustmentFlex(displayName, oldBal, finalBal);
                  const pushTask = Promise.all([
                    pushToLine(targetLineUserId, adjustFlex, env).catch(e => console.error(e)),
                    appendChatLog(env, {
                      timestamp: formatTime(),
                      userId: targetLineUserId,
                      displayName: 'แอดมิน',
                      sender: 'admin',
                      text: `💰 แจ้งเตือนปรับยอดเครดิต: ${oldBal.toLocaleString()} pt → ${finalBal.toLocaleString()} pt`,
                      type: 'flex',
                    }).catch(e => console.error(e))
                  ]);
                  if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(pushTask);
                  dmQueued = true;
                } catch (pushErr) {
                  console.error('[Worker] Error pushing credit adjustment to DM:', pushErr);
                }
              }
              result = { success: true, balance: finalBal, before: oldBal, dmQueued };
            }
          }
        } else if (functionName === 'adminCreatePlayer') {
          // New players carry a PL short id (PL + 4–12 letters/digits) or a
          // LINE user id. Any other shape, such as the AB123456 the old console
          // generated, is refused: the ledger and the Sheets mirror key players
          // by PL/U ids, and a third format is what produced audit C01 and H02.
          const lineIdRaw = String(args[0] ?? '').trim();
          const name = String(args[1] ?? '').trim();
          // Two decimals at most, as every money input (R44-10).
          const balIn = args[2] === '' || args[2] === null || args[2] === undefined ? 0 : amountInput(args[2], true);
          const balRaw = balIn === null ? NaN : balIn;
          // One LINE id rule everywhere (R32-07, R33-05): U + 32 lowercase hex,
          // exactly as LINE issues it. Nothing is re-cased to make it fit.
          const lineClean = cleanLineUserId(lineIdRaw);
          const isLine = lineClean !== '';
          const shortInput = lineIdRaw.toUpperCase();
          const isShort = !isLine && /^PL[A-Z0-9]{4,12}$/.test(shortInput);
          const lineId = isLine ? lineClean : shortInput;
          const players = isLine || isShort ? await getPlayersList(env) : [];
          // A record whose LINE id differs from this one only in case is a
          // conflict for staff to look at, not a new player or the same one.
          const caseTwin = isLine && players.some(p => [p.lineUserId, p.id].some(
            (x: unknown) => typeof x === 'string' && x !== lineId && x.toLowerCase() === lineId.toLowerCase()));
          if (!isLine && !isShort) {
            result = { success: false, error: 'รหัสผู้เล่นต้องขึ้นต้นด้วย PL ตามด้วยตัวอักษรหรือตัวเลข 4–12 ตัว (เช่น PL123456) หรือเป็น LINE User ID ตามรูปแบบของ LINE (U ตามด้วยตัวเลขฐานสิบหกตัวเล็ก 32 ตัว) — ยังไม่ได้สร้างผู้เล่น' };
          } else if (!Number.isFinite(balRaw) || balRaw < 0) {
            result = { success: false, error: 'เครดิตเริ่มต้นต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป ทศนิยมไม่เกิน 2 ตำแหน่ง — ยังไม่ได้สร้างผู้เล่น' };
          } else if (caseTwin) {
            result = { success: false, ambiguous: true, error: `มีผู้เล่นที่ LINE ID ต่างจาก ${lineId} แค่ตัวพิมพ์เล็ก/ใหญ่ — ยังไม่ได้สร้าง ให้ตรวจว่าเป็นคนเดียวกันหรือไม่ก่อน` };
          } else {
            const bal = balRaw;
            // Audit C02: a repeat create used to save over the stored profile
            // and reset its credit. An id already on record is refused here,
            // and the ledger refuses (player_exists) if one appears between
            // this check and the commit.
            const already = isLine
              ? (await state(env).get(`USER_${lineId}`)) !== null || players.some(p => p.lineUserId === lineId)
              : (await Promise.all([state(env).get(`USER_${lineId}`), state(env).get(`RAW_LINE_${lineId}`)])).some(v => v !== null) ||
                players.some(p => p.id === lineId || p.shortId === lineId);
            // A LINE player's short id is chosen inside the ledger commit, by
            // the same rule as a registration from LINE (R33-01, R33-07).
            const shortId = isShort ? lineId : '';
            if (already) {
              result = { success: false, error: `มีผู้เล่นรหัส ${lineId} อยู่แล้ว — ไม่ได้สร้างซ้ำ และยอดเดิมไม่เปลี่ยนแปลง`, exists: true };
            } else {
              // Audit R32-03: the profile and its starting credit, with its
              // ADMIN_ADJUST entry, are one ledger commit. Either the player
              // exists with that credit, or nothing was written.
              const displayName = name || 'ผู้เล่นใหม่';
              const made = await ledgerWithReceipt(env, {
                create: { profile: { shortId: shortId || undefined, lineUserId: lineId, displayName, registeredAt: Date.now() } },
                balances: [{ shortId: shortId || undefined, lineUserId: isLine ? lineId : undefined, set: bal }],
                journal: {
                  idPrefix: 'ADJ',
                  slipRef: 'ADMIN_ADJUST',
                  type: 'deposit',
                  reason: 'Admin starting balance: {before} → {after}',
                  fields: { operator: String((sessionClaims as any)?.username || (sessionClaims as any)?.sub || adminRole) },
                  timestamp: formatTime(),
                },
              } as any, ctx);
              if (made.ok) {
                const done = made.balances[0];
                // The figure the ledger stored (it rounds to 0.01), not the one
                // typed in: the answer and the LINE message use it (R32-08).
                const finalBal = Number(done?.after) || 0;
                const newP: PlayerProfile = {
                  shortId: String(done?.shortId || shortId),
                  lineUserId: lineId,
                  displayName,
                  balance: finalBal,
                  registeredAt: Date.now(),
                  updatedAt: Date.now(),
                };
                const entry = Object.values(made.transactions || {})[0];
                if (entry) mirrorTransactionToSheets(entry as any, env, ctx);
                if (finalBal > 0 && isLine) {
                  try {
                    const adjustFlex = generateCreditAdjustmentFlex(displayName, 0, finalBal);
                    ctx?.waitUntil(Promise.all([
                      pushToLine(lineId, adjustFlex, env).catch(e => console.error(e)),
                      appendChatLog(env, {
                        timestamp: formatTime(),
                        userId: lineId,
                        displayName: 'แอดมิน',
                        sender: 'admin',
                        text: `💰 แจ้งเตือนยอดเครดิตเริ่มต้น: ${finalBal.toLocaleString()} pt`,
                        type: 'flex',
                      }).catch(e => console.error(e))
                    ]));
                  } catch (pushErr) {
                    console.error('[Worker] Error pushing initial credit to DM:', pushErr);
                  }
                }
                result = { success: true, player: newP, players: await getPlayersList(env) };
              } else if (made.uncertain && made.settled === 'committed') {
                // The commit landed; only its answer was lost. Report what is stored.
                const stored = await storedProfileOf(env, shortId || undefined, isLine ? lineId : undefined);
                // The exact committed entry and balance, from the receipt (R33-03).
                const mirrored = await mirrorRecovered(env, made.receipt, ctx);
                // The starting credit this create committed, from its receipt (R34-08).
                const startAt = Number((made.receipt?.balances || [])[0]?.after);
                result = {
                  success: true, confirmedLate: true,
                  player: stored || { shortId, lineUserId: lineId, displayName, balance: Number.isFinite(startAt) ? startAt : null },
                  startingBalance: Number.isFinite(startAt) ? startAt : null,
                  players: await getPlayersList(env),
                  ...(mirrored.pending ? { sheetsPending: mirrored.pending } : {}),
                  note: 'สร้างผู้เล่นสำเร็จแล้ว (ยืนยันจากบันทึกหลังการเชื่อมต่อขัดข้อง) — ระบบไม่ได้ส่งแจ้งเตือน LINE ให้รายการนี้' +
                    (mirrored.pending ? ` · ส่งประวัติไป Google Sheets ไม่ได้ ${mirrored.pending} รายการ (บันทึกไว้ในรายการส่งไม่สำเร็จ)` : ''),
                };
              } else if (made.uncertain && made.settled !== 'not_committed') {
                const stored = await storedProfileOf(env, shortId || undefined, isLine ? lineId : undefined);
                result = {
                  success: false, uncertain: true,
                  error: `ยังยืนยันไม่ได้ว่าสร้างผู้เล่น ${shortId || lineId} แล้วหรือไม่ (การเชื่อมต่อขัดข้องระหว่างบันทึก)` +
                    (stored ? ` — พบบัญชีนี้ในระบบ ยอด ${(Number(stored.balance) || 0).toLocaleString()} pt` : '') +
                    ' รีเฟรชรายชื่อแล้วตรวจก่อนสร้างซ้ำ',
                };
              } else if (made.reason === 'player_exists') {
                result = { success: false, error: `มีผู้เล่นรหัส ${shortId || lineId} อยู่แล้ว — ไม่ได้สร้างซ้ำ และยอดเดิมไม่เปลี่ยนแปลง`, exists: true };
              } else if (made.reason === 'owner_review' || made.reason === 'identity_conflict') {
                result = { success: false, error: `ข้อมูลเจ้าของของ ${shortId || lineId} ขัดกันหรือมีมากกว่าหนึ่งบัญชี — ยังไม่ได้สร้าง ต้องตรวจข้อมูลผู้เล่นก่อน`, ownerReview: true };
              } else if (made.reason === 'no_free_id') {
                result = { success: false, error: 'หารหัสผู้เล่นที่ไม่ซ้ำให้ LINE ID นี้ไม่ได้ — ยังไม่ได้สร้างผู้เล่น' };
              } else {
                result = { success: false, error: `สร้างผู้เล่นไม่สำเร็จ (${made.reason || 'error'}) — ไม่มีการสร้างบัญชีหรือใส่เครดิต ลองอีกครั้ง` };
              }
            }
          }
        } else if (functionName === 'adminUpdatePlayerName') {
          // Audit H03: this answered success even when no profile was found or
          // the save failed.
          const userId = String(args[0] ?? '').trim();
          const newName = String(args[1] ?? '').trim();
          if (!userId || !newName) {
            result = { success: false, error: 'กรุณาระบุผู้เล่นและชื่อใหม่' };
          } else {
            // Found and renamed in one step in the Durable Object, by the
            // ledger's rules: a record that names another owner is never
            // followed to that owner (R33-02, R38-01).
            result = await editPlayerFields(env, ctx, userId, {
              displayName: newName,
              // args[2]: the account the screen showed (R46-04).
              ...(screenAccount(args[2]) ? { expectAccount: screenAccount(args[2]) } : {}),
            });
            if (result.success) result.name = newName;
          }
        } else if (functionName === 'adminDeletePlayer') {
          // Accepts any identifier an admin is likely to hold: the Short ID
          // (PLxxxxxx), the LINE user ID (Uxxxxx), or a full storage key
          // ("USER_..." / "RAW_LINE_...").
          //
          // Previously this only deleted `USER_<rawLine>` plus, for PL ids,
          // `USER_<id>` — so passing a Short ID left `USER_<lineUserId>` and
          // `RAW_LINE_<shortId>` behind. getPlayersList() rebuilds the directory
          // by scanning USER_*, so the player silently reappeared in the Admin
          // Console right after being deleted. Every alias is now resolved and
          // removed together.
          const input = String(args[0] || '').trim();
          if (!input) {
            result = { success: false, error: 'กรุณาระบุรหัสผู้เล่นที่ต้องการลบ' };
          } else {
            // One step in the Durable Object: the player is resolved by the
            // ledger's rules, and the ownership, balance and open-order checks
            // run together with the delete, so nothing can change in between
            // (R34-01, R36-03).
            const refuse = (status: number, error: string, extra: Record<string, unknown> = {}) =>
              new Response(JSON.stringify({ success: false, error, ...extra }), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
            let done: any;
            try {
              // args[1]: the account the screen showed (R46-04).
              done = await state(env).deletePlayer(input, false, screenAccount(args[1]) || undefined);
            } catch (err) {
              return refuse(503, 'ฐานข้อมูลหลักไม่พร้อม — ยังไม่ทราบว่าลบแล้วหรือไม่ รีเฟรชรายชื่อแล้วตรวจก่อนลบซ้ำ');
            }
            if (!done.ok) {
              return done.reason === 'has_balance'
                ? (Number(done.balance) < 0
                  // A debt, e.g. left by a corrected result (R40-03).
                  ? refuse(409, `ลบผู้เล่นนี้ยังไม่ได้ — ยอดติดลบ ${(Number(done.balance) || 0).toLocaleString()} pt (ค้างชำระ) ต้องเคลียร์ยอดเป็น 0 ก่อน`)
                  : refuse(409, `ลบผู้เล่นนี้ยังไม่ได้ — ยังมีเครดิต ${(Number(done.balance) || 0).toLocaleString()} pt จ่ายคืนหรือปรับยอดเป็น 0 ก่อน`))
                : done.reason === 'open_orders'
                  ? refuse(409, `ลบผู้เล่นนี้ยังไม่ได้ — มีแผลค้างอยู่ ${Number(done.count) || 0} แผล (#${(done.orders || []).join(', #')}) รอให้ตัดสินผลหรือยกเลิกก่อน`)
                  : done.reason === 'open_payouts'
                    ? refuse(409, `ลบผู้เล่นนี้ยังไม่ได้ — มีรายการโอนที่จองยอดไว้หรือกำลังโอนอยู่ ${Number(done.count) || 0} รายการ ต้องบันทึกโอนสำเร็จหรือยกเลิกให้เสร็จก่อน`)
                  : done.reason === 'identity_conflict'
                    ? refuse(409, 'ลบผู้เล่นนี้ยังไม่ได้ — ข้อมูลเจ้าของบัญชีขัดกัน (รหัสผู้เล่นกับ LINE ID ไม่ตรงกัน) ต้องตรวจข้อมูลก่อน', { identityConflict: true })
                    : done.reason === 'orders_unreadable' || done.reason === 'corrupt_record'
                      ? refuse(409, 'ลบผู้เล่นนี้ยังไม่ได้ — อ่านข้อมูลผู้เล่นหรือรายการแผลไม่ได้ ต้องตรวจข้อมูลก่อน')
                      : done.reason === 'closing'
                        ? refuse(409, 'กำลังล้างระบบอยู่ — ลองอีกครั้งเมื่อเสร็จ')
                        : done.reason === 'stale'
                        ? refuse(409, STALE_ACCOUNT_TEXT, { staleAccount: true })
                        : done.reason === 'owner_review' && /rows disagree$/.test(String(done.detail || ''))
                        // Directory rows that differ in accountId stop at the
                        // resolve step, before the duplicate-row check (Round 55 review).
                        ? refuse(409, 'ลบผู้เล่นนี้ยังไม่ได้ — รายชื่อผู้เล่นมีแถวซ้ำของรหัสนี้ที่ข้อมูลบัญชีไม่ตรงกัน ต้องตรวจแก้แถวซ้ำในรายชื่อก่อน', { directoryConflict: true })
                        : done.reason === 'owner_review'
                        ? refuse(409, 'ลบผู้เล่นนี้ยังไม่ได้ — ข้อมูลเจ้าของบัญชีของรหัสนี้ขัดกัน ต้องตรวจข้อมูลก่อน', { ownerReview: true })
                        : done.reason === 'directory_conflict'
                        ? refuse(409, `ลบผู้เล่นนี้ยังไม่ได้ — รายชื่อผู้เล่นมีแถวซ้ำของรหัสนี้ ${Number(done.count) || 0} แถวที่เวลาเปิดบัญชีไม่ตรงกัน ต้องตรวจแก้แถวซ้ำในรายชื่อก่อน`, { directoryConflict: true })
                        : refuse(409, `ลบผู้เล่นไม่สำเร็จ (${done.reason || 'error'})`);
            }
            // The KV copies of the same keys, so a fallback read cannot bring them back.
            await Promise.all((done.keys || []).map((k: string) => env.KV_CACHE.delete(k).catch(() => {})));

            result = {
              success: true,
              deletedIds: done.ids || [],
              deletedKeys: done.keys || [],
              removedFromDirectory: Number(done.removedFromDirectory) || 0,
            };
          }
        } else if (
          functionName === 'adminRemoveGroup' ||
          functionName === 'adminSetActiveGroupId' ||
          functionName === 'adminApproveGroup'
        ) {
          // Super Admin only: approving lets a group bet and receive every
          // broadcast; removing makes the bot leave, and only someone in that
          // LINE group can invite it back.
          const gid = String(args[0] || '').trim();
          const scalars = await state(env).multi(['LINE_GROUPS', 'ACTIVE_GROUP_ID']);
          const approvedIds = new Set<string>([
            ...((JSON.parse(scalars[0] || '[]') as any[]) || []).map((g) => String(g?.id || '')),
            String(scalars[1] || ''),
          ]);
          if (!isFullAdmin) {
            result = { success: false, error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้นที่อนุญาตหรือนำบอทออกจากกลุ่มได้' };
          } else if (!isUsableGroupId(gid)) {
            result = { success: false, error: 'Group ID ไม่ถูกต้อง' };
          } else if (functionName === 'adminRemoveGroup') {
            // The board is shared by every approved group, so an approved group
            // is never removed while orders are open, pairs wait for a result,
            // or a rocket is in the air. Waiting groups can always be removed.
            const [pendingOrders, inFlight] = await Promise.all([getPendingOrdersList(env), getInFlightRounds(env)]);
            const busy = approvedIds.has(gid) &&
              (pendingOrders.length > 0 || inFlight.length > 0 || await boardHasOpenDuels(env));
            if (busy) {
              result = {
                success: false,
                error: 'ยังนำบอทออกจากกลุ่มนี้ไม่ได้ ระหว่างที่มีแผลเปิด คู่ดวลรอผล หรือบั้งไฟอยู่บนฟ้า กรุณาปิดรอบให้เสร็จก่อน',
              };
            } else {
              await state(env).manageGroup(gid, 'block');
              const kind = gid.startsWith('R') ? 'room' : 'group';
              const response = await fetch(`https://api.line.me/v2/bot/${kind}/${gid}/leave`, {
                method: 'POST', headers: { Authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN },
              });
              // 404: the bot is already out of the group, which is the goal.
              const left = response.ok || response.status === 404;
              if (left) await state(env).manageGroup(gid, 'forget');
              result = left ? { success: true } :
                { success: false, error: 'ระงับกลุ่มแล้ว แต่ LINE ออกจากกลุ่มไม่สำเร็จ กรุณากดลองใหม่ (' + response.status + ')' };
            }
          } else {
            const name = await lineGroupName(env, gid);
            await state(env).manageGroup(gid, functionName === 'adminApproveGroup' ? 'approve' : 'activate', name);
            result = { success: true, activeGroupId: await state(env).get('ACTIVE_GROUP_ID') };
          }
        } else if (functionName === 'adminOpenRound') {
          const roundName = args[0] || 'บั้งไฟสด';
          const targetMin = Number(args[1]) || 330;
          const targetMax = Number(args[2]) || 380;
          const openCurStr = await state(env).get('ACTIVE_ROUND');
          const openBlock = unfinishedSettlementBlock(openCurStr ? JSON.parse(openCurStr) : null);
          if (openBlock) {
            result = { success: false, error: openBlock };
          } else {
          const parked = await parkCurrentRoundToInFlight(env, ctx, false);
          await state(env).put('ACTIVE_ROUND', JSON.stringify({
            roundId: newRoundId(),
            name: roundName,
            targetMin,
            targetMax,
            status: 'ACTIVE',
            isChotoy: false,
            quoteReleased: false,
            updatedAt: Date.now(),
          }));
          result = {
            success: true,
            round: roundName,
            parkedRound: parked.parkedRound,
            refundedPending: parked.refundedPending,
            refundedUnquoted: parked.refundedUnquoted,
          };
          }

        } else if (functionName === 'adminOpenNextRocket') {
          // Concurrent Rocket Rounds:
          // Parks Rocket A (and its locked matched orders) into IN_FLIGHT_ROUNDS
          // and immediately opens ACTIVE_ROUND for Rocket B so players can place
          // and match orders on Rocket B while Rocket A is still flying.
          const nextName = (args[1] && String(args[1]).trim()) ? String(args[1]).trim() : 'บั้งไฟลำถัดไป';
          const mode = args[2] === 'quote' ? 'quote' : 'pre_quote';
          const min = Number(args[3]) || 330;
          const max = Number(args[4]) || 380;
          const isChotoy = Boolean(args[5]);
          const broadcastLine = args[6] !== false;
          const confirmedCloseOpen = args[7] === true;

          // Second layer. Opening the next rocket closes the one on the board.
          // A half-paid settlement must be finished first, and closing a rocket
          // that is still taking bets (no Final Call yet) needs the admin to
          // say so: its open orders are refunded and its duels go in the air.
          const nextCurStr = await state(env).get('ACTIVE_ROUND');
          const nextCur = nextCurStr ? JSON.parse(nextCurStr) : null;
          const nextBlock = unfinishedSettlementBlock(nextCur);
          const stillOpen = Boolean(nextCur && nextCur.status === 'ACTIVE' && (await boardHasOrders(env)));
          if (nextBlock) {
            result = { success: false, error: nextBlock };
          } else if (stillOpen && !confirmedCloseOpen) {
            result = {
              success: false,
              needsConfirm: 'close_open_round',
              roundName: nextCur.name || 'บั้งไฟสด',
              error: `บั้งไฟ "${nextCur.name || 'บั้งไฟสด'}" ยังเปิดรับดวลอยู่ (ยังไม่ได้กดบั้งไฟออก/ปิดรับดวล)`,
            };
          } else {

          const parked = await parkCurrentRoundToInFlight(env, ctx, true);

          const roundData = {
            roundId: newRoundId(),
            name: nextName,
            targetMin: min,
            targetMax: max,
            status: 'ACTIVE',
            isChotoy: mode === 'quote' ? isChotoy : false,
            quoteReleased: mode === 'quote',
            updatedAt: Date.now(),
          };
          await state(env).put('ACTIVE_ROUND', JSON.stringify(roundData));

          let sendResults: any[] = [];
          let targets: string[] = [];
          if (broadcastLine) {
            targets = groupTargets;
            if (targets.length > 0) {
              const payload = mode === 'quote'
                ? generateQuoteFlex(nextName, min, max, isChotoy, true)
                : generateNoticeFlex(`บั้งไฟ ${nextName} พร้อมแล้ว`, 'เปิดแผลได้เลย ราคาช่างจะประกาศตามมา', 'info');
              sendResults = await Promise.all(targets.map((to) => pushToLine(to, payload, env)));
              await appendChatLog(env, {
                timestamp: formatTime(),
                userId: targets[0],
                displayName: nextName,
                sender: 'admin',
                text: mode === 'quote'
                  ? `[เปิดราคาบั้งไฟถัดไป: ${nextName} (${min}-${max}s)]`
                  : `[บั้งไฟ ${nextName} พร้อมแล้ว]`,
                type: 'flex',
              });
            }
          }

          const inFlightRounds = await getInFlightRounds(env);
          result = {
            success: true,
            round: roundData,
            parkedRound: parked.parkedRound,
            refundedPending: parked.refundedPending,
            refundedUnquoted: parked.refundedUnquoted,
            inFlightRounds,
            targets,
            results: sendResults,
          };
          }

        } else if (functionName === 'adminVoidInFlightRound') {
          const roundId = String(args[0] || '').trim();
          // No danger PIN since 16 Dec 2026 (client asked for a faster void at
          // the launch site). The console's confirm dialog is the only step;
          // args[2] is ignored so older consoles still work.
          const voidRes = await voidInFlightRound(roundId, env, ctx);
          if (!voidRes.found) {
            result = { success: false, error: 'ไม่พบรอบบั้งไฟที่กำลังลอยอยู่' };
          } else if (voidRes.failed > 0) {
            // Nothing is announced: the round is still parked with those pairs.
            result = {
              success: false,
              ledgerFailure: true,
              error: `โมฆะไม่ครบ — คืนแต้มแล้ว ${voidRes.voided} แผล แต่อีก ${voidRes.failed} แผลคืนไม่สำเร็จ รอบยังอยู่ในคิว กดโมฆะซ้ำได้ (แผลที่คืนแล้วจะไม่ถูกคืนซ้ำ)`,
              voided: voidRes.voided,
              failed: voidRes.failed,
            };
          } else {
            const targets = groupTargets;
            if (targets.length > 0) {
              const voidFlex = generateVoidRoundFlex(voidRes.roundName);
              await Promise.all(targets.map((to) => pushToLine(to, voidFlex, env)));
            }
            result = {
              success: true,
              roundId,
              roundName: voidRes.roundName,
              voided: voidRes.voided,
              inFlightRounds: await getInFlightRounds(env),
            };
          }

        } else if (functionName === 'adminCloseRound') {
          // ──────────────────────────────────────────────────────────────────
          // "ปิดรอบพอร์ทัล" — soft round reset.
          //
          // Clears everything that belongs to the current round so the admin
          // can start a fresh one cleanly:
          //   • Cancels & refunds any remaining unmatched pending orders
          //     AND any active matched orders that were not yet settled
          //   • Also refunds & clears any parked In-Flight rounds
          //   • Clears PENDING_ORDERS_LIST and MATCHED_ORDERS_LIST
          //   • Clears SETTLED_ORDERS_LIST (round-history display resets)
          //   • Resets ACTIVE_ROUND to a blank ACTIVE state
          // ──────────────────────────────────────────────────────────────────
          // Lock first so nothing is opened or matched while orders are being
          // refunded; then each order is refunded and de-listed atomically.
          // The matched list and in-flight rounds are no longer blanked
          // wholesale afterwards — that dropped any order matched mid-close,
          // with both stakes held and nothing left to refund them from.
          const closeLockStr = await state(env).get('ACTIVE_ROUND');
          const closeLock = closeLockStr ? JSON.parse(closeLockStr) : null;
          if (closeLock && closeLock.status === 'ACTIVE') {
            await state(env).put('ACTIVE_ROUND', JSON.stringify({ ...closeLock, status: 'CLOSED', updatedAt: Date.now() }));
          }
          const { voided, failed: closeFailed } = await voidAllRoundOrders(env, ctx);
          let voidedInFlight = 0;
          let failedInFlight = 0;
          // Read strictly: a list that cannot be read is not "no parked
          // rounds" (R44-04).
          const inFlightList = await readInFlightRoundsStrict(env);
          if (inFlightList === null) failedInFlight++;
          for (const flt of inFlightList || []) {
            const vr = await voidInFlightRound(flt.roundId, env, ctx);
            voidedInFlight += vr.voided;
            failedInFlight += vr.failed;
          }
          // Last, the order records themselves: an order still holding a
          // stake that no list names (one left 'refunding', for one) is money
          // the close would otherwise leave behind (R44-04). It is not
          // refunded here: the owner decides how a stuck order is settled.
          const holding = closeFailed + failedInFlight > 0 ? null : await state(env).ordersHoldingStake();
          const leftOpen = holding ? holding.open.length + holding.unreadable.length : 0;
          if (closeFailed + failedInFlight > 0 || leftOpen > 0) {
            // The round stays locked (CLOSED) with those orders still listed,
            // so pressing the button again finishes the job.
            const left = holding ? [...holding.open.map((o) => `#${o.orderNumber} (${o.status})`), ...holding.unreadable] : [];
            return new Response(JSON.stringify({
              success: false,
              error: leftOpen > 0
                ? `ปิดรอบไม่ได้ — ยังมีแผลที่ถือเงินค้างอยู่นอกรายการ ${leftOpen} แผล (${left.slice(0, 5).join(', ')}) ต้องตรวจและจัดการก่อน รอบยังล็อกอยู่`
                : `ปิดรอบไม่ครบ — คืนแต้มแล้ว ${voided + voidedInFlight} แผล แต่อีก ${closeFailed + failedInFlight} แผลคืนไม่สำเร็จหรืออ่านข้อมูลไม่ได้ รอบยังล็อกอยู่ ต้องตรวจก่อนกดปิดรอบซ้ำ (แผลที่คืนแล้วจะไม่ถูกคืนซ้ำ)`,
              ...(leftOpen > 0 ? { ordersHoldingStake: left.slice(0, 20) } : {}),
            }), { status: 409, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }

          await Promise.all([
            state(env).put('SETTLED_ORDERS_LIST', JSON.stringify([])),
            state(env).put('ACTIVE_ROUND', JSON.stringify({
              roundId: newRoundId(),
              name: 'บั้งไฟสด',
              targetMin: 330,
              targetMax: 380,
              status: 'ACTIVE',
              isChotoy: false,
              quoteReleased: false,
              updatedAt: Date.now(),
            })),
          ]);

          const totalVoided = voided + voidedInFlight;
          console.log(`[Worker] adminCloseRound: round reset complete (${totalVoided} open orders refunded).`);
          result = {
            success: true,
            message: `ปิดรอบเรียบร้อย — คืนแต้ม ${totalVoided} แผลค้างอยู่ และรีเซ็ตรอบใหม่พร้อมรับออเดอร์แล้ว`,
            clearedOrders: totalVoided,
            clearedPending: totalVoided,
          };

        } else if (
          functionName === 'clearPendingBets' ||
          functionName === 'adminClearOrders' ||
          functionName === 'resetOrders' ||
          functionName === 'clearCache'
        ) {
          const res = await clearAllPendingOrders(env);
          result = { success: true, message: 'Cleared pending orders and board cache', cleared: res.cleared };
        } else if (functionName === 'adminDeleteAccount') {
          // Retire a login, Super Admin only (or the server key). It cannot sign
          // in or recover, and every session it holds stops on its next request.
          // A marker stays so first-login setup cannot recreate it. Running it
          // again is harmless. A Super Admin cannot retire their own login.
          const targetUser = args[0];
          if (!(await isLiveSuperAdmin())) {
            result = { success: false, error: 'Forbidden: เฉพาะ Super Admin เท่านั้นที่จัดการบัญชีผู้ดูแลได้' };
          } else if (!isValidAdminUsername(targetUser)) {
            result = { success: false, error: 'ชื่อผู้ใช้ไม่ถูกต้อง' };
          } else if (sessionClaims && targetUser.toLowerCase() === sessionClaims.sub.toLowerCase()) {
            result = { success: false, error: 'ลบบัญชีของตัวเองไม่ได้' };
          } else {
            try {
              const outcome = await retireAdminCredential(state(env), targetUser);
              result = outcome === 'missing'
                ? { success: false, error: 'ไม่พบบัญชีผู้ดูแลระบบนี้' }
                : { success: true, deleted: targetUser, alreadyRetired: outcome === 'already_retired' };
            } catch (err) {
              if (String((err as Error)?.message || '').includes('actor_revoked')) throw err;
              result = { success: false, retryable: true, error: 'ยังไม่ได้ปิดบัญชีนี้ (ฐานข้อมูลหลักไม่พร้อม หรือบัญชีถูกแก้ไขพร้อมกัน) ลองใหม่อีกครั้ง' };
            }
          }
        } else if (functionName === 'adminSetAccount' || functionName === 'adminSetAccountRole') {
          // Account set-up, Super Admin only (or the server ADMIN_API_KEY, which is
          // how the first Super Admin account is created).
          //   adminSetAccount(username, role, password) — create or replace a login.
          //     The password is set as given (no forced change) and fresh
          //     recovery codes come back once, in this response only.
          //   adminSetAccountRole(username, role) — move an existing login to
          //     another role; its password and recovery codes stay.
          // A Super Admin cannot move their own login down, so the console is
          // never left without anyone who can set the PIN.
          const targetUser = args[0];
          const targetRole = args[1];
          if (!(await isLiveSuperAdmin())) {
            result = { success: false, error: 'Forbidden: เฉพาะ Super Admin เท่านั้นที่จัดการบัญชีผู้ดูแลได้' };
          } else if (!isValidAdminUsername(targetUser)) {
            result = { success: false, error: 'ชื่อผู้ใช้ไม่ถูกต้อง (a-z, 0-9, . _ - ความยาว 3–32 ตัว)' };
          } else if (!isLoginRole(targetRole)) {
            // The limited 'admin' role was retired with Admin1 (two logins only).
            result = { success: false, error: 'สิทธิ์ไม่ถูกต้อง (superadmin หรือ manager)' };
          } else if (
            sessionClaims &&
            targetUser.toLowerCase() === sessionClaims.sub.toLowerCase() &&
            targetRole !== 'superadmin'
          ) {
            result = { success: false, error: 'ลดสิทธิ์บัญชีของตัวเองไม่ได้' };
          } else if (functionName === 'adminSetAccountRole') {
            try {
              await setAdminRole(state(env), targetUser, targetRole, testWriteHooks);
              result = { success: true, status: await getCredentialStatus(state(env), targetUser) };
            } catch (err) {
              if (String((err as Error)?.message || '').includes('actor_revoked')) throw err;
              result = { success: false, error: (err as Error)?.message || 'เปลี่ยนสิทธิ์ไม่สำเร็จ' };
            }
          } else {
            try {
              const created = await setAdminPassword(state(env), targetUser, targetRole, String(args[2] ?? ''));
              result = {
                success: true,
                recoveryCodes: created.recoveryCodes,
                status: await getCredentialStatus(state(env), targetUser),
              };
            } catch (err) {
              if (String((err as Error)?.message || '').includes('actor_revoked')) throw err;
              result = { success: false, error: (err as Error)?.message || 'ตั้งค่าบัญชีไม่สำเร็จ' };
            }
          }
        } else if (functionName === 'adminSetDangerPin') {
          // Super Admin only, matching the action it guards. Without this any
          // admin could set (and then satisfy) their own PIN.
          if (!(await isLiveSuperAdmin())) {
            return new Response(JSON.stringify({ error: 'Forbidden: เฉพาะ Super Admin เท่านั้นที่ตั้ง PIN ได้' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          const format = validatePinFormat(args[0]);
          if (!format.ok) {
            return new Response(JSON.stringify({ error: format.error }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          await setDangerPin(state(env), String(args[0]));
          result = { success: true, message: 'ตั้งค่า PIN ยืนยันเรียบร้อย' };

        } else if (functionName === 'adminGetDangerPinStatus') {
          if (!(await isLiveSuperAdmin())) {
            return new Response(JSON.stringify({ error: 'Forbidden' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          result = { success: true, configured: await isPinConfigured(state(env)) };

        } else if (functionName === 'resetGoogleSheetsDatabase') {
          // Strict privilege check: Super Admin only (the manager-level Admin is refused)
          const isSuperAdmin = await isLiveSuperAdmin();
          if (!isSuperAdmin) {
            return new Response(JSON.stringify({ 
              error: 'Forbidden: สิทธิ์ไม่เพียงพอ เฉพาะ Super Admin เท่านั้นที่สามารถล้างระเบียนข้อมูลระบบ (Factory Reset) ได้' 
            }), {
              status: 403,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          // Second factor: a PIN held outside the session, verified here rather
          // than in the dialog. This call deletes every player, balance and log
          // irreversibly and there is no backup — the Apps Script mirror is not
          // reachable — so the role check alone leaves one stray click standing
          // between a session and a wiped database. Fails closed when unset.
          const pinVerdict = await verifyDangerPin(state(env), args[0]);
          if (!pinVerdict.ok) {
            console.warn('[Worker] Factory Reset refused:', pinVerdict.code);
            return pinRefusal(pinVerdict, corsHeaders);
          }
          // Period close: refuse while anything is open, and freeze money
          // movements for the length of the reset (R6-1).
          let closing: any = null;
          try {
            closing = await state(env).periodClose('begin');
          } catch (err) {
            closing = { ok: false, reason: 'unavailable' };
          }
          if (!closing.ok) {
            // An entry with no name or id that can be shown as text (a
            // number, an empty object, an id that is an object) is named by
            // its place in the list, here and on the console, which shows
            // playerName or id (R63-04, R65-02).
            const shownAs = (v: any) => (typeof v === 'string' && v.trim()) || (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
            const open: any[] = (closing.open || []).map((t: any) => ({
              ...t,
              playerName: shownAs(t.playerName) || shownAs(t.id) || `รายการที่ ${t.position} ในรายการเงิน (ไม่มีชื่อหรือรหัส)`,
            }));
            const openNames = (o: any[]) => `${o.slice(0, 5).map((t) => `${t.playerName} ${t.amountReadable === false ? 'ยอดอ่านไม่ได้' : t.amount}`).join(', ')}${o.length > 5 ? ' …' : ''}`;
            const listOpen = (o: any[]) => `${o.length} รายการค้าง (รอโอน / กำลังโอน / ฝากรอตรวจ / สถานะอ่านไม่ได้) ปิดหรือตรวจแก้ทุกรายการก่อนล้างระบบ: ${openNames(o)}`;
            result = closing.reason === 'close_in_progress'
              ? { success: false, error: 'มีการล้างระบบที่กำลังทำอยู่ รอสักครู่แล้วตรวจผลอีกครั้ง' }
              : closing.reason === 'open_entries'
              ? {
                  success: false,
                  openEntries: open,
                  // A failed reset from before was called off (nothing of the
                  // ledger had been deleted): money moves again so these
                  // entries can be settled (Round 58 review).
                  ...(closing.cancelledClose ? { cancelledClose: true } : {}),
                  error: `${closing.cancelledClose ? 'ยกเลิกการล้างระบบที่ค้างจากครั้งก่อนแล้ว (ยังไม่ได้ลบข้อมูลการเงิน) และปลดการพักเงินแล้ว ' : ''}ยังมี ${listOpen(open)}`,
                }
              : closing.reason === 'list_unreadable'
              ? {
                  success: false,
                  listUnreadable: true,
                  error: closing.resumed
                    ? 'รายการเงิน (TRANSACTIONS_LIST) อ่านเป็นรายการไม่ได้ ระบบไม่ล้างต่อ และการล้างที่ค้างจากครั้งก่อนยังพักเงินไว้ ห้ามกดล้างซ้ำ ให้ผู้ดูแลระบบตรวจแก้ข้อมูลก่อน'
                    : 'รายการเงิน (TRANSACTIONS_LIST) อ่านเป็นรายการไม่ได้ ยังไม่ได้ล้างอะไร ให้ผู้ดูแลระบบตรวจแก้ข้อมูลก่อนล้างระบบ',
                }
              : closing.reason === 'resume_blocked'
              ? {
                  success: false,
                  openEntries: open,
                  resumeBlocked: true,
                  error: `การล้างระบบที่ค้างจากครั้งก่อนลบบันทึกถาวรไปแล้ว แต่รายการเงินยังเหลือ ${open.length} รายการที่ยังไม่ปิด ระบบไม่ล้างต่อและยังพักเงินไว้ ห้ามกดล้างซ้ำ ให้ผู้ดูแลระบบตรวจรายการเหล่านี้ก่อน: ${openNames(open)}`,
                }
              : { success: false, error: 'ฐานข้อมูลหลักไม่พร้อม ยังไม่ได้ล้างอะไร ลองใหม่ภายหลัง' };
          } else {
          const closeId = String(closing.closeId);
          let verified = false;
          try {
              // 1. Clear atomic order state in KV
              await clearAllPendingOrders(env);
              await state(env).delete('IN_FLIGHT_ROUNDS');
              // 2. Clear transactions and logs. PLAYERS_LIST goes AFTER the player
              //    records (step 3) and again at the very end: deleted first, a
              //    console poll in the gap rebuilt it from the records not yet
              //    deleted, and every balance survived the reset.
              await state(env).delete('TRANSACTIONS_LIST');
              // The permanent ledger records and their day index: one SQL delete
              // in the Durable Object, which also starts the new coverage period.
              const wiped = await state(env).periodClose('wipe', { closeId });
              if (!wiped?.ok) throw new Error(`wipe refused (${wiped?.reason || 'unknown'})`);
              // Test environment only: fail once, after deletion has started,
              // so the harness can exercise the recovery path.
              if (env.ENVIRONMENT === 'test' && (await state(env).get('TEST_RESET_FAIL_ONCE'))) {
                await state(env).delete('TEST_RESET_FAIL_ONCE');
                throw new Error('forced failure after deletion started');
              }
              await state(env).delete('COMMISSION_HISTORY');
              await state(env).delete('CHAT_LOGS');
              // Admin chat history belongs to the players being wiped.
              try {
                const dmScan = await state(env).list({ prefix: 'DM_THREAD_' });
                await Promise.all((dmScan.keys || []).map((k) => state(env).delete(k.name)));
                await state(env).delete('DM_INBOX');
              } catch (_) {}
              // 3. Clear all cached player profiles and raw LINE mappings
              try {
                const userScan = await state(env).list({ prefix: 'USER_' });
                if (userScan.keys && userScan.keys.length > 0) {
                  await Promise.all(userScan.keys.map((k) => state(env).delete(k.name)));
                }
                const rawScan = await state(env).list({ prefix: 'RAW_LINE_' });
                if (rawScan.keys && rawScan.keys.length > 0) {
                  await Promise.all(rawScan.keys.map((k) => state(env).delete(k.name)));
                }
              } catch (_) {}

              // 3b. Orders and round history. Without this a reset left every order
              //     record, the matched / settled lists and the daily summaries
              //     behind, still naming players that no longer exist. Orders are
              //     deleted from KV_ORDERS too: a DO miss adopts the KV copy, so a
              //     KV leftover would bring the order back. Claims (CLAIM_*) stay:
              //     the slip ones are what stops a used slip being credited twice.
              let ordersCleared = 0;
              try {
                const orderKeys = await state(env).list({ prefix: 'ORDER_' });
                await Promise.all((orderKeys.keys || []).map((k) => state(env).delete(k.name)));
                ordersCleared = (orderKeys.keys || []).length;
                let cursor: string | undefined;
                do {
                  const page: any = await env.KV_ORDERS.list({ prefix: 'ORDER_', cursor });
                  await Promise.all((page.keys || []).map((k: any) => env.KV_ORDERS.delete(k.name)));
                  ordersCleared = Math.max(ordersCleared, (page.keys || []).length);
                  cursor = page.list_complete ? undefined : page.cursor;
                } while (cursor);
                const dayKeys = await state(env).list({ prefix: 'SETTLED_DAY_' });
                await Promise.all((dayKeys.keys || []).map((k) => state(env).delete(k.name)));
              } catch (err) {
                console.warn('[Worker] Factory Reset: order sweep incomplete:', err);
              }
              await Promise.all(
                ['PENDING_ORDERS_LIST', 'MATCHED_ORDERS_LIST', 'SETTLED_ORDERS_LIST', 'ACTIVE_ROUND'].map((k) => state(env).delete(k))
              );
              // Last: the player directory, then one more pass over the player
              // records in case anything recreated them while the reset ran.
              await state(env).delete('PLAYERS_LIST');
              try {
                const lateUsers = await state(env).list({ prefix: 'USER_' });
                const lateRaw = await state(env).list({ prefix: 'RAW_LINE_' });
                await Promise.all([...(lateUsers.keys || []), ...(lateRaw.keys || [])].map((k) => state(env).delete(k.name)));
              } catch (_) {}
              await state(env).delete('PLAYERS_LIST');

              // 4. Forward database reset to Google Apps Script / Google Sheets.
              //
              // GAS is a REPORTING MIRROR only — the Durable Object is the system
              // of record, so steps 1-3 above have already completed the reset.
              // A mirror failure must therefore never mask that success.
              //
              // Previously any GAS problem (missing ADMIN_API_KEY script property,
              // an unreachable or signed-in-only deployment) either threw or
              // silently replaced the response with the mirror's error, leaving
              // admins thinking the reset had failed when it had not.
              let sheetsResetResult: any = null;
              let sheetsWarning: string | null = null;
              // The fence: taken after the last sweep of player records, so
              // every copy from before the reset is at or below it (R33-04).
              // A player created in the moment after the sweep is not lost:
              // its next change carries a higher revision and is written.
              let fenceRev = 0;
              try {
                const fence = await state(env).periodClose('fence', { closeId });
                fenceRev = fence?.ok ? Number(fence.rev) || 0 : 0;
              } catch (_) { fenceRev = 0; }
              // Without a fence the sheet is not cleared at all: a clear the
              // mirror cannot date would let old copies back, and a replay of
              // it could wipe newer rows (Round 35). Running the reset again
              // takes a fence and clears the sheet.
              if (!fenceRev) sheetsWarning = 'Google Sheets was NOT cleared: no ledger revision could be taken for its reset. The ledger itself was reset. Run Factory Reset again to clear the sheet.';
              if (env.GAS_FALLBACK_URL && fenceRev) {
                try {
                  const res = await fetch(env.GAS_FALLBACK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                    body: JSON.stringify({
                      functionName: 'resetGoogleSheetsDatabase',
                      args: fenceRev ? [fenceRev] : [],
                      apiKey: env.ADMIN_API_KEY,
                    }),
                  });

                  // A GAS deployment that requires sign-in answers with a 302 to a
                  // Google login page; treating that as success hid a real outage.
                  const contentType = res.headers.get('content-type') || '';
                  if (!contentType.includes('application/json')) {
                    sheetsWarning = res.status === 302 || res.status === 301
                      ? 'Google Apps Script deployment requires sign-in (anonymous access is off). Re-deploy GAS with "Execute as: Me" and "Who has access: Anyone".'
                      : `Google Apps Script returned ${res.status} with a non-JSON body.`;
                    console.warn('[Worker] GAS reset: unexpected response', res.status, contentType);
                  } else {
                    const json: any = await res.json();
                    const payload = json?.data || json;
                    if (payload && payload.success === false) {
                      // e.g. ADMIN_API_KEY Script Property is not configured.
                      sheetsWarning = `Google Sheets mirror not cleared: ${payload.error || 'unknown error'}`;
                      console.warn('[Worker] GAS reset rejected:', payload.error);
                    } else {
                      sheetsResetResult = payload;
                    }
                  }
                } catch (err) {
                  sheetsWarning = `Could not reach Google Apps Script mirror: ${(err as Error)?.message || err}`;
                  console.warn('[Worker] GAS reset database error:', err);
                }
              } else {
                sheetsWarning = 'GAS_FALLBACK_URL is not configured.';
              }

              result = {
                success: true,
                scope: 'live-state',
                message: 'Live state (Durable Object + KV) cleared successfully.',
                ordersCleared,
                sheetsMirrorCleared: sheetsResetResult !== null,
                ...(sheetsWarning ? { sheetsWarning } : {}),
                ...(sheetsResetResult ? { sheets: sheetsResetResult } : {}),
                players: [],
                transactions: [],
                bets: [],
                chatLogs: [],
                activeGroupId: (await state(env).get('ACTIVE_GROUP_ID')) || '',
                roundStatus: 'ACTIVE',
              };

              // Check what is actually left in the authoritative store before
              // calling it done.
              const left = await state(env).periodClose('count', ['TXREC_', 'TXDAY_', 'USER_', 'ORDER_', 'DM_THREAD_', 'RAW_LINE_', 'TRANSACTIONS_LIST', 'COMMISSION_HISTORY', 'CHAT_LOGS']);
              const remaining = Object.entries(left?.counts || {}).filter(([, n]) => Number(n) > 0);
              if (remaining.length > 0) {
                result = {
                  success: false,
                  incomplete: true,
                  remaining: Object.fromEntries(remaining),
                  error: `ล้างระบบไม่ครบ เหลือ ${remaining.map(([k, n]) => `${k} ${n}`).join(', ')} กดล้างอีกครั้ง`,
                  ...(sheetsWarning ? { sheetsWarning } : {}),
                };
              } else {
                verified = true;
              }
          } catch (err) {
            console.error('[Worker] Factory Reset interrupted:', err);
            result = { success: false, incomplete: true, error: `ล้างระบบไม่สำเร็จกลางทาง (${(err as Error)?.message || err}) เงินยังถูกพักไว้ กดล้างอีกครั้งเพื่อทำต่อ` };
          }
          // Lift the freeze only after a verified close. Otherwise stay frozen
          // and marked failed: the next reset resumes it.
          if (verified) {
            const ended = await state(env).periodClose('end', { closeId }).catch((e: any) => ({ ok: false, reason: String(e?.message || e) }));
            if (!ended?.ok) {
              result = { success: false, incomplete: true, error: `ล้างข้อมูลครบแล้ว แต่ปลดการพักเงินไม่สำเร็จ (${ended?.reason}) กดล้างอีกครั้ง` };
            } else if (ended.restored > 0 && result && typeof result === 'object') {
              (result as any).restoredDuringReset = ended.restored;
              (result as any).message = `ล้างระบบแล้ว มีรายการเข้ามาระหว่างล้าง ${ended.restored} รายการ รอตรวจในระบบใหม่`;
            }
          } else {
            await state(env).periodClose('fail', { closeId, why: String((result as any)?.error || '') }).catch(() => null);
          }
          }
        } else if (functionName === 'syncWithSheets') {
          // ── Sheet check (read-only) ──
          // The Google Sheet is a reporting copy; the ledger is the only source
          // of truth (owner decision, 18 Dec 2026). This used to blend sheet
          // players and rows into the dashboard, so a stale sheet balance could
          // be shown to staff as if it were real. Now it returns the ledger
          // view unchanged plus a list of where the sheet differs, and the
          // writes that never reached the sheet.
          const kvPlayers = await getPlayersList(env);
          const kvTx = await getTransactionsList(env);
          const kvBets = await getPendingOrdersList(env);
          // Authenticated POST read made for this check (key in the body, not
          // the URL). The public GET answers an empty, redacted player list,
          // which used to be taken for an empty sheet. Only an answer marked
          // verified counts as a real read.
          let sheetPlayers: any[] | null = null;
          let sheetError = '';
          if (env.GAS_FALLBACK_URL) {
            try {
              const res = await fetch(env.GAS_FALLBACK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ functionName: 'reconciliationSnapshot', args: [], apiKey: env.ADMIN_API_KEY }),
              });
              const json: any = await res.json().catch(() => null);
              const data = json?.data;
              if (json?.success === true && data?.verified === true && Array.isArray(data.players)) sheetPlayers = data.players;
              else sheetError = String(json?.error || data?.error || 'the sheet did not return a verified player list (old Apps Script version?)');
            } catch (e) {
              sheetError = String((e as Error)?.message || e);
            }
          } else {
            sheetError = 'GAS_FALLBACK_URL is not configured';
          }
          const differences: Array<{ playerId: string; name: string; ledger: number; sheet: number | null }> = [];
          if (sheetPlayers) {
            const bySheet = new Map<string, number>();
            for (const sp of sheetPlayers) {
              const bal = Number(sp.balance) || 0;
              for (const k of [sp.id, sp.shortId, sp.lineUserId]) if (k) bySheet.set(String(k), bal);
            }
            for (const p of kvPlayers as any[]) {
              const ledger = Number(p.balance) || 0;
              const sheet = bySheet.get(String(p.shortId || p.id)) ?? bySheet.get(String(p.lineUserId || '')) ?? null;
              if (sheet === null ? ledger !== 0 : Math.abs(sheet - ledger) > 0.005) {
                differences.push({ playerId: p.shortId || p.id, name: p.displayName || p.name || '', ledger, sheet });
              }
            }
          }
          // Rows the sheet has that the ledger does not.
          const sheetOnly: Array<{ id: string; balance: number }> = [];
          if (sheetPlayers) {
            const known = new Set<string>();
            for (const p of kvPlayers as any[]) for (const k of [p.shortId, p.id, p.lineUserId]) if (k) known.add(String(k));
            for (const sp of sheetPlayers) {
              if (![sp.id, sp.lineUserId].some((k: any) => k && known.has(String(k)))) sheetOnly.push({ id: String(sp.id || sp.lineUserId), balance: Number(sp.balance) || 0 });
            }
          }
          const failRaw = await state(env).get('SHEET_SYNC_FAILURES');
          result = {
            players: kvPlayers,
            transactions: (kvTx as any[]).map(maskPayoutTx),
            bets: kvBets.map(formatOrderForDashboard),
            activeGroupId: (await state(env).get('ACTIVE_GROUP_ID')) || '',
            sheetCheck: {
              reachable: sheetPlayers !== null,
              ...(sheetError ? { error: sheetError } : {}),
              verified: sheetPlayers !== null,
              playersCompared: sheetPlayers ? kvPlayers.length : 0,
              differences,
              sheetOnly,
              failedWrites: failRaw ? JSON.parse(failRaw) : [],
            },
          };
        } else if (functionName === 'sendAdminMessageToLine') {
          const messageText = args[1];
          const targets = groupTargets;

          const isObjMsg = typeof messageText === 'object' && messageText !== null;
          const cleanMsg = !isObjMsg ? String(messageText || '').replace(/\s+/g, '').toLowerCase() : '';
          const msgRoundStr = await state(env).get('ACTIVE_ROUND');
          const msgRound = msgRoundStr ? JSON.parse(msgRoundStr) : null;
          // Second layer: a typed command that would act on the wrong rocket
          // is refused before anything is sent to the group.
          let msgRefusal: string | null = null;
          if (!isObjMsg) {
            const isBareRange = /^(\d{3})\s*[-/]\s*(\d{3})$/.test(String(messageText).trim());
            if (isBareRange && !(msgRound && msgRound.roundId && msgRound.status === 'ACTIVE' && msgRound.quoteReleased === true)) {
              // Before the first price this only changed the stored numbers:
              // the group saw a price, but the rocket stayed unpriced and every
              // ชล/ชถ duel was refunded at Final Call.
              msgRefusal = 'พิมพ์ช่วงราคาในช่องข้อความได้เฉพาะตอนแก้ราคาของบั้งไฟที่เปิดรับดวลและประกาศราคาแล้ว — ประกาศราคาครั้งแรกให้ใช้ปุ่ม "ประกาศราคา"';
            } else if (['บั้งไฟออก', 'rocketout', 'ปิดรับดวล', 'ปิดรอบ', 'ล็อครอบ'].includes(cleanMsg) && isFinishedRound(msgRound)) {
              msgRefusal = 'รอบนี้ตัดสินผลหรือโมฆะไปแล้ว ไม่มีรอบที่เปิดรับดวลอยู่ — เปิดรอบใหม่ก่อน';
            } else if (['เปิดรอบ', 'เปิดรับดวล'].includes(cleanMsg)) {
              msgRefusal = unfinishedSettlementBlock(msgRound);
            }
          }

          if (msgRefusal) {
            result = { success: false, error: msgRefusal };
          } else if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ (กรุณาตรวจสอบ Active Group ID)' };
          } else {
            let board: Order[] | undefined;
            let payload: any = messageText;
            const isObj = isObjMsg;
            const clean = cleanMsg;

            if (!isObj) {
              // Free text is an announcement first. It acts as a command only
              // when the WHOLE message is that command. Matching anywhere in
              // the text meant "…จะเริ่มเปิดรับดวลรอบถัดไป…" closed the round
              // and refunded the board ("เปิดรับดวล" contains "ปิดรับดวล"),
              // and any NNN-NNN in a notice (a phone number, a time) silently
              // became the round's price.
              const rangeMatch = String(messageText).trim().match(/^(\d{3})\s*[-/]\s*(\d{3})$/);
              if (rangeMatch) {
                const roundStr = await state(env).get('ACTIVE_ROUND');
                const round = roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', status: 'ACTIVE' };
                const oldBand = { min: Number(round.targetMin), max: Number(round.targetMax) };
                round.targetMin = Number(rangeMatch[1]);
                round.targetMax = Number(rangeMatch[2]);
                round.updatedAt = Date.now();
                await state(env).put('ACTIVE_ROUND', JSON.stringify(round));
                // Typing a bare range re-prices a priced rocket the same way a
                // second quote does, so its ราคาช่าง orders follow.
                if (round.quoteReleased === true && round.roundId && (round.status === 'ACTIVE' || round.status === 'CLOSED')) {
                  await reRangeBandOrdersOnRequote(oldBand, { min: round.targetMin, max: round.targetMax }, String(round.roundId), env, ctx, round.name);
                  await autoMatchPendingPairs(env, ctx);
                }
              }

              if (clean === 'กติกา' || clean === 'rule' || clean === 'rules' || clean === 'วิธีเล่น' || clean === 'คู่มือ') {
                payload = generateRuleGuideFlex();
              } else if (clean === 'เช็คยอด' || clean === 'คงเหลือ' || clean === 'balance') {
                const primaryTarget = targets[0];
                const rawLine = (await lineIdForShort(env, primaryTarget)) || primaryTarget;
                const profileRaw = await state(env).get(`USER_${rawLine}`);
                const profile = profileRaw ? JSON.parse(profileRaw) : null;
                payload = generateBalanceFlex(profile?.displayName || 'ผู้เล่น', profile?.balance || 0);
              } else if (clean === 'บั้งไฟออก' || clean === 'rocketout') {
                const roundStr = await state(env).get('ACTIVE_ROUND');
                const round = roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380 };
                round.status = 'CLOSED';
                round.updatedAt = Date.now();
                await state(env).put('ACTIVE_ROUND', JSON.stringify(round));
                if (round.quoteReleased !== true) {
                  await cancelHeldPreQuoteOrders(env, ctx);
                }
                await clearAllPendingOrders(env, ctx);
                payload = generateRocketLaunchedFlex(round.name, launchQuoteLine(round));
              } else if (clean === 'ฝากเงิน' || clean === 'เติมเงิน' || clean === 'deposit' || clean === 'ฝาก') {
                payload = generateDepositFlex(await getPaymentBank(env));
              } else if (clean === 'กระดานดวล' || clean === 'กระดาน' || clean === 'board') {
                board = await getPendingOrdersList(env);
              } else if (clean === 'ปิดรับดวล' || clean === 'ปิดรอบ' || clean === 'ล็อครอบ') {
                const roundStr = await state(env).get('ACTIVE_ROUND');
                const round = roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380 };
                round.status = 'CLOSED';
                round.updatedAt = Date.now();
                await state(env).put('ACTIVE_ROUND', JSON.stringify(round));
                if (round.quoteReleased !== true) {
                  await cancelHeldPreQuoteOrders(env, ctx);
                }
                await clearAllPendingOrders(env, ctx);
              } else if (clean === 'เปิดรอบ' || clean === 'เปิดรับดวล') {
                const roundStr = await state(env).get('ACTIVE_ROUND');
                let round = roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380 };
                // Reopening a CLOSED round un-does a Final Call on the same rocket.
                // A RESOLVED or VOID round is finished: anything still on its
                // board is parked and a new rocket round starts, so it cannot
                // settle on the next rocket's flight time.
                if (round.status === 'RESOLVED' || round.status === 'VOID') {
                  await parkCurrentRoundToInFlight(env, ctx, false);
                  round = { ...round, roundId: newRoundId(), quoteReleased: false };
                } else if (!round.roundId) {
                  round.roundId = newRoundId();
                }
                round.status = 'ACTIVE';
                round.updatedAt = Date.now();
                await state(env).put('ACTIVE_ROUND', JSON.stringify(round));
              }
            }

            const sendResults = await Promise.all(targets.map((to) => {
              const card = board ? generatePendingBoardFlex(ordersForGroup(board, to)) : payload;
              return pushToLine(to, card, env);
            }));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: formatTime(),
              userId: targets[0],
              displayName: 'แอดมิน',
              sender: 'admin',
              text: typeof payload === 'object' ? '[Flex Message]' : String(messageText),
              type: typeof payload === 'object' ? 'flex' : 'text',
            });

            result = {
              success: allSuccess,
              count: targets.length,
              targets,
              error: allSuccess
                ? undefined
                : (quotaError?.error || 'ส่งเข้าบางกลุ่มไม่สำเร็จ (กรุณาเช็คสิทธิ์ LINE OA ในกลุ่ม)'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
        } else if (functionName === 'adminBroadcastRocketLaunched' || functionName === 'adminBroadcastFinalCall') {
          const roundStr = await state(env).get('ACTIVE_ROUND');
          const round = roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380 };
          // A settled or voided rocket stays finished. Flipping it back to
          // CLOSED made the next price continue it under its old round id.
          if (isFinishedRound(roundStr ? round : null)) {
            return new Response(JSON.stringify({ data: { success: false, error: 'รอบนี้ตัดสินผลหรือโมฆะไปแล้ว ไม่มีรอบที่เปิดรับดวลอยู่ — เปิดรอบใหม่ก่อน', round } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          round.status = 'CLOSED';
          round.updatedAt = Date.now();
          await state(env).put('ACTIVE_ROUND', JSON.stringify(round));

          if (round.quoteReleased !== true) {
            await cancelHeldPreQuoteOrders(env, ctx);
          }
          await clearAllPendingOrders(env, ctx);

          const rocketLaunchFlex = generateRocketLaunchedFlex(round.name, launchQuoteLine(round));

          const targets = groupTargets;
          if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ', round };
          } else {
            const sendResults = await Promise.all(targets.map((to) => pushToLine(to, rocketLaunchFlex, env)));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: formatTime(),
              userId: targets[0],
              displayName: 'ระบบ',
              sender: 'admin',
              text: `[🚀 บั้งไฟออกแล้ว · ปิดรับดวล (${round.name || 'บั้งไฟสด'}) · ${launchQuoteLine(round)}]`,
              type: 'flex',
            });

            result = {
              success: allSuccess,
              targets,
              round,
              error: allSuccess ? undefined : (quotaError?.error || 'ส่งข้อความเข้าบางกลุ่มไม่สำเร็จ'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
        } else if (functionName === 'adminBroadcastQuote') {
          const name = (args[1] && String(args[1]).trim()) ? String(args[1]).trim() : 'ช่างบั้งไฟสด';
          const min = Number(args[2]) || 330;
          const max = Number(args[3]) || 380;
          const isChotoy = Boolean(args[4]);
          const confirmedCorrection = args[5] === true;

          // Second layer. After Final Call the board still holds the rocket in
          // the air. A price sent now was applied to THAT rocket: its duels
          // moved to the new band, it was renamed, and it stayed locked, so
          // the next rocket could take no bets. The admin almost always means
          // the next rocket, which must be opened first.
          const quoteCurRaw = await state(env).get('ACTIVE_ROUND');
          const quoteCur = quoteCurRaw ? JSON.parse(quoteCurRaw) : null;
          let quoteRefusal: any = null;
          if (quoteCur && quoteCur.status === 'CLOSED') {
            const curName = quoteCur.name || 'บั้งไฟสด';
            const block = unfinishedSettlementBlock(quoteCur);
            if (block) {
              quoteRefusal = { success: false, error: block };
            } else if (quoteCur.quoteReleased !== true) {
              quoteRefusal = {
                success: false,
                error: `บั้งไฟ "${curName}" ปิดรับดวลแล้วและไม่มีราคาช่าง — ถ้าจะประกาศราคาลำถัดไป ให้กด "เปิดบั้งไฟลำถัดไป" ก่อน`,
              };
            } else if (!confirmedCorrection) {
              // A real correction of the price this rocket flew on is still
              // possible, but only as a deliberate second step.
              quoteRefusal = {
                success: false,
                needsConfirm: 'correct_closed_price',
                roundName: curName,
                oldMin: Number(quoteCur.targetMin),
                oldMax: Number(quoteCur.targetMax),
                error: `บั้งไฟ "${curName}" ปิดรับดวลแล้ว ราคานี้จะไปแก้ราคาของลำนี้ (${quoteCur.targetMin}-${quoteCur.targetMax}) — ถ้าจะประกาศราคาลำถัดไป ให้กด "เปิดบั้งไฟลำถัดไป" ก่อน`,
              };
            }
          }

          if (quoteRefusal) {
            result = quoteRefusal;
          } else {

          // Only preserve the CLOSED lock — that is the Final Call, which
          // exists to stop players placing bets while the rocket is in the air.
          // A VOID or RESOLVED round has already finished; broadcasting a new
          // quote is the natural way to start the next race, so those states
          // must transition back to ACTIVE. The original guard treated every
          // non-ACTIVE status the same, so a voided round that the admin
          // re-quoted stayed VOID and every player bet was rejected as if the
          // round were still locked mid-flight.
          const existingRaw = await state(env).get('ACTIVE_ROUND');
          const existing = existingRaw ? JSON.parse(existingRaw) : null;
          const isLocked = Boolean(
            existing && existing.status && existing.status === 'CLOSED'
          );
          if (isLocked) {
            console.warn(
              `[Worker] quote published while the round is CLOSED (Final Call in effect) — keeping it locked; open a new round to reopen`
            );
          }

          // Pricing the rocket that is open (or locked by Final Call) keeps its
          // round. Quoting after a RESOLVED / VOID round starts a new rocket:
          // park whatever is left on the old board first — e.g. orders whose
          // settlement failed — so they never settle on this rocket's time.
          const continuesRound = Boolean(existing && existing.roundId && (existing.status === 'ACTIVE' || existing.status === 'CLOSED'));
          if (existing && !continuesRound && (existing.status === 'RESOLVED' || existing.status === 'VOID')) {
            await parkCurrentRoundToInFlight(env, ctx, false);
          }
          const roundData = {
            roundId: continuesRound ? existing.roundId : newRoundId(),
            // A confirmed correction after Final Call fixes the price only; the
            // rocket keeps its name.
            name: isLocked ? (existing.name || name) : name,
            targetMin: min,
            targetMax: max,
            status: isLocked ? existing.status : 'ACTIVE',
            isChotoy: isLocked ? Boolean(existing.isChotoy) : isChotoy,
            quoteReleased: true,
            updatedAt: Date.now(),
          };
          await state(env).put('ACTIVE_ROUND', JSON.stringify(roundData));

          // ชตย orders exist only for the case where the ช่าง never prices the
          // rocket. The price is out, so they are cancelled and refunded first,
          // before the release auto-matches anything on the board.
          const chotoy = await cancelChotoyOrdersOnQuote(env, ctx);

          // A second price on a rocket that already has one is a correction:
          // every ราคาช่าง order of this round follows it, before the release
          // below auto-matches the board on the new band.
          const reRanged = continuesRound && existing.quoteReleased === true
            ? await reRangeBandOrdersOnRequote(
                { min: Number(existing.targetMin), max: Number(existing.targetMax) },
                { min, max }, String(existing.roundId), env, ctx, roundData.name)
            : { pending: 0, matched: 0 };

          await releaseHeldPreQuoteOrders(min, max, env, ctx, roundData.name);

          const quoteFlex = generateQuoteFlex(roundData.name, min, max, isChotoy);

          const targets = groupTargets;
          if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ (กรุณาตรวจสอบ Active Group ID)' };
          } else {
            const sendResults = await Promise.all(targets.map((to) => pushToLine(to, quoteFlex, env)));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: formatTime(),
              userId: targets[0],
              displayName: roundData.name,
              sender: 'admin',
              text: `[เปิดราคา: ${roundData.name} (${min}-${max}s)]`,
              type: 'flex',
            });

            result = {
              success: allSuccess,
              targets,
              round: roundData,
              chotoyCancelled: chotoy.cancelledOrderNumbers,
              reRanged,
              error: allSuccess ? undefined : (quotaError?.error || 'ส่งข้อความเข้าบางกลุ่มไม่สำเร็จ'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
          }
        } else if (functionName === 'adminBroadcastVoidRound') {
          // No danger PIN since 16 Dec 2026, same as the in-flight void; args[1] ignored.
          const roundStr = await state(env).get('ACTIVE_ROUND');
          const round = roundStr ? JSON.parse(roundStr) : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380 };
          round.status = 'VOID';
          round.updatedAt = Date.now();
          await state(env).put('ACTIVE_ROUND', JSON.stringify(round));

          const voidFlex = generateVoidRoundFlex(round.name || 'บั้งไฟสด');

          const voidOutcome = await voidAllRoundOrders(env, ctx);

          const targets = groupTargets;
          if (voidOutcome.failed > 0) {
            // The group is not told the round is void while stakes are held.
            result = {
              success: false,
              ledgerFailure: true,
              error: `โมฆะไม่ครบ — คืนแต้มแล้ว ${voidOutcome.voided} แผล แต่อีก ${voidOutcome.failed} แผลคืนไม่สำเร็จ ยังไม่ประกาศในกลุ่ม กดโมฆะซ้ำได้ (แผลที่คืนแล้วจะไม่ถูกคืนซ้ำ)`,
              voided: voidOutcome.voided,
              failed: voidOutcome.failed,
            };
          } else if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ' };
          } else {
            const sendResults = await Promise.all(targets.map((to) => pushToLine(to, voidFlex, env)));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: formatTime(),
              userId: targets[0],
              displayName: 'ระบบ',
              sender: 'admin',
              text: '[⛔ โมฆะรอบการแข่งขัน]',
              type: 'flex',
            });

            result = {
              success: allSuccess,
              targets,
              error: allSuccess ? undefined : (quotaError?.error || 'ส่งเข้าบางกลุ่มไม่สำเร็จ'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
        } else if (functionName === 'adminBroadcastRuleGuide') {
          const ruleFlex = generateRuleGuideFlex();
          const targets = groupTargets;
          if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ' };
          } else {
            const sendResults = await Promise.all(targets.map((to) => pushToLine(to, ruleFlex, env)));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: formatTime(),
              userId: targets[0],
              displayName: 'ระบบ',
              sender: 'admin',
              text: '[📖 คู่มือกติกา]',
              type: 'flex',
            });

            result = {
              success: allSuccess,
              targets,
              error: allSuccess ? undefined : (quotaError?.error || 'ส่งเข้าบางกลุ่มไม่สำเร็จ'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
        } else if (functionName === 'adminBroadcastScamWarning') {
          const warnFlex = generateRocketLaunchedFlex();

          const targets = groupTargets;
          if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ' };
          } else {
            const sendResults = await Promise.all(targets.map((to) => pushToLine(to, warnFlex, env)));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: formatTime(),
              userId: targets[0],
              displayName: 'ระบบ',
              sender: 'admin',
              text: '[🚀 บั้งไฟออกแล้ว]',
              type: 'flex',
            });

            result = {
              success: allSuccess,
              targets,
              error: allSuccess ? undefined : (quotaError?.error || 'ส่งเข้าบางกลุ่มไม่สำเร็จ'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
        } else if (functionName === 'adminTestPushGroupMessage') {
          const targets = groupTargets;
          if (targets.length === 0) {
            result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ — กรุณาตรวจสอบ Active Group ID' };
          } else {
            const timeStr = formatTime();
            const msg = `ทดสอบการส่งข้อความจาก Admin Console\nเวลา ${timeStr} · การเชื่อมต่อปกติ`;
            const sendResults = await Promise.all(targets.map((to) => pushToLine(to, msg, env)));
            const allSuccess = sendResults.every((r) => r.success);
            const quotaError = sendResults.find((r) => r.code === 429);

            await appendChatLog(env, {
              timestamp: timeStr,
              userId: targets[0],
              displayName: 'ระบบ',
              sender: 'admin',
              text: msg,
              type: 'text',
            });

            result = {
              success: allSuccess,
              targets,
              error: allSuccess ? undefined : (quotaError?.error || 'ส่งเข้าบางกลุ่มไม่สำเร็จ'),
              code: quotaError ? 429 : (allSuccess ? 200 : 400),
              isQuotaExhausted: !!quotaError,
              results: sendResults,
            };
          }
        } else if (functionName === 'adminTestDepositInvoice') {
          // The recipient is always named by the caller. A real person's LINE
          // id used to be the default, so a call with no target messaged
          // them (R44-12).
          const target = isLineUserId(args[0]) ? String(args[0]) : '';
          const amt = Number(args[1]) || 1000;
          if (!target) {
            result = { success: false, error: 'ระบุ LINE ID ของผู้รับก่อน' };
          } else {
            const invoiceFlex = generateDepositInvoiceFlex(amt);
            const pushResult = await pushToLine(target, invoiceFlex, env);
            result = { success: pushResult.success, pushResult, invoiceFlex };
          }
        } else if (functionName === 'adminSimulatePrivateUserMessage' && !isLineUserId(args[1])) {
          // Same as above: no built-in player to act as (R44-12).
          result = { success: false, error: 'ระบุ LINE ID ของผู้เล่นที่จะจำลองก่อน' };
        } else if (functionName === 'adminSimulatePrivateUserMessage') {
          const text = args[0] || '1000';
          const userId = String(args[1]);
          const mockEvent: LineEvent = {
            type: 'message',
            timestamp: Date.now(),
            webhookEventId: crypto.randomUUID(),
            source: {
              type: 'user',
              userId: userId,
            },
            message: {
              id: `sim_${Date.now()}`,
              type: 'text',
              text: String(text),
            },
          };
          await processLineEvent(mockEvent, env, ctx);
          const lastDelivery = await state(env).get('LAST_DELIVERY_DEBUG');
          const lastError = await state(env).get('LAST_LINE_ERROR');
          const lastSuccess = await state(env).get('LAST_LINE_SUCCESS');
          result = {
            success: true,
            simulatedText: text,
            lastDelivery: lastDelivery ? JSON.parse(lastDelivery) : null,
            lastError: lastError ? JSON.parse(lastError) : null,
            lastSuccess: lastSuccess ? JSON.parse(lastSuccess) : null,
          };
        } else if (functionName === 'adminDiscoverGroupIds') {
          const activeGroupId = await state(env).get('ACTIVE_GROUP_ID');
          const lineGroupsRaw = await state(env).get('LINE_GROUPS');
          const lineGroups = lineGroupsRaw ? JSON.parse(lineGroupsRaw) : [];
          const discovered: { id: string; source: string }[] = [];
          if (activeGroupId) {
            discovered.push({ id: activeGroupId, source: 'KV ACTIVE_GROUP_ID' });
          }
          if (Array.isArray(lineGroups)) {
            lineGroups.forEach((g: any) => {
              if (g?.id && !discovered.some((d) => d.id === g.id)) {
                discovered.push({ id: g.id, source: 'KV LINE_GROUPS' });
              }
            });
          }
          result = { activeGroupId: activeGroupId || '', lineGroups, discovered };
        } else if (functionName === 'adminSetPlayerBank') {
          const userId = args[0];
          const bankName = args[1] || '';
          const bankAccount = args[2] || '';
          const accountName = args[3] || '';
          // Same single step as a rename: the account lands on the player the
          // id names or nowhere, and a failure is reported (R38-01).
          result = String(userId || '').trim()
            ? await editPlayerFields(env, ctx, String(userId).trim(), {
              bank: { bankName, accountNumber: bankAccount, accountName }, by: 'admin',
              // args[4]: the account the screen showed (R44-02).
              ...(screenAccount(args[4]) ? { expectAccount: screenAccount(args[4]) } : {}),
            })
            : { success: false, error: 'กรุณาระบุผู้เล่น' };
        } else if (functionName === 'adminListCorrectableRounds') {
          const rounds = await correctableRounds(env);
          result = {
            success: true,
            rounds: rounds.map(({ orders, ...r }) => ({ ...r, corrected: orders.some((o: any) => Array.isArray(o.corrections) && o.corrections.length > 0) })),
          };
        } else if (functionName === 'adminCorrectFlightTime') {
          // args: [roundKey, newFinalSeconds, unusedLegacyPin, resultGroup]
          // A wrong flight time is corrected by re-settling every pair of the
          // round on the right one: the old payout is taken back and the new
          // result paid, per order, in ONE atomic ledger step. A balance may go
          // negative when a wrongly paid winner already spent the money.
          const roundKey = String(args[0] || '');
          const newTime = parseFlightSeconds(args[1]);
          const target = (await correctableRounds(env)).find((r) => r.key === roundKey);
          if (newTime === null) {
            result = { success: false, error: 'กรุณาระบุเวลาบินที่ถูกต้อง (วินาที)' };
          } else if (!target) {
            result = { success: false, error: 'ไม่พบรอบนี้ หรือเลยเวลาจ่ายเงิน 20:00 น. แล้ว จึงแก้ผลไม่ได้' };
          } else if (target.finalTime === newTime) {
            result = { success: false, error: `รอบนี้ใช้เวลาบิน ${newTime} วิ อยู่แล้ว` };
          } else {
            const oldTime = target.finalTime;
            const fallbackMin = target.tMin || 330;
            const fallbackMax = target.tMax || 380;
            const res = await ledger(env, {
              orders: target.orders.map((o: any) => ({
                orderNumber: o.orderNumber,
                ...(o.createdAt ? { expectCreatedAt: Number(o.createdAt) } : {}),
                expectStatus: ['settled'],
                // A second correction racing this one must not reverse twice.
                expectFields: { finalTime: Number(o.finalTime) },
                resettle: { finalSeconds: newTime, tMin: fallbackMin, tMax: fallbackMax, commissionRate: PLATFORM_COMMISSION_RATE },
              })),
              // One audit line per player whose balance moved, in this commit.
              journal: {
                idPrefix: 'COR',
                slipRef: 'RESULT_CORRECTION',
                type: 'transfer',
                reason: `แก้ผล ${target.name}: เวลาบิน ${oldTime} → ${newTime} วิ ({before} → {after})`,
                fields: { roundKey, oldTime, newTime },
                timestamp: formatTime(),
              },
              lists: target.orders.flatMap((o: any) => [
                { key: 'SETTLED_ORDERS_LIST', op: 'upsert' as const, orderNumber: o.orderNumber, cap: 100 },
                { key: dailySettledKey(bangkokDay(Number(o.settledAt) || Date.now())), op: 'append' as const, orderNumber: o.orderNumber, cap: 1000 },
              ]),
            }, ctx);
            if (!res.ok) {
              result = {
                success: false,
                ledgerFailure: true,
                error: res.reason === 'order_field' || res.reason === 'order_status'
                  ? 'ผลรอบนี้ถูกเปลี่ยนไประหว่างนี้ (อาจมีการแก้ผลซ้ำ) รีเฟรชแล้วลองใหม่'
                  : `แก้ผลไม่สำเร็จ (${res.reason}) ยอดเงินไม่เปลี่ยนแปลง`,
              };
            } else {
              const corrected = target.orders
                .map((o) => res.orders[o.orderNumber] as Order)
                .filter(Boolean)
                .sort((a: any, b: any) => (Number(a.settledAt) || 0) - (Number(b.settledAt) || 0));

              // The rocket's own record, when it is still the board's round.
              const arStr = await state(env).get('ACTIVE_ROUND');
              const ar = arStr ? JSON.parse(arStr) : null;
              if (ar && (ar.roundId ?? null) === ((corrected[0] as any)?.roundId ?? null) && Number(ar.finalTime) === oldTime) {
                ar.finalTime = newTime;
                ar.updatedAt = Date.now();
                await state(env).put('ACTIVE_ROUND', JSON.stringify(ar));
              }

              // The audit lines were written in the ledger commit (journal).
              const moved = (res.balances || []).filter((b) => Math.round((b.after - b.before) * 100) !== 0);
              for (const entry of Object.values(res.transactions || {})) mirrorTransactionToSheets(entry as any, env, ctx);

              // Group: corrected result, winners and losers only (no amounts).
              const targets = groupTargets;
              await Promise.all(targets.map((to) => {
                const local = ordersForGroup(corrected, to);
                if (!local.length) return;
                return pushToLine(to, generateCorrectedSettlementFlex(target.name, oldTime, newTime, local), env);
              }));

              // Each player whose money moved hears it privately, with the amount.
              await Promise.all(moved
                .filter((b) => String(b.lineUserId || '').startsWith('U'))
                .map((b) => pushToLine(b.lineUserId, generateResultCorrectionFlex(target.name, oldTime, newTime, b.after - b.before, b.after), env).catch(() => null)));

              result = {
                success: true,
                roundKey,
                oldTime,
                newTime,
                correctedCount: corrected.length,
                changes: moved.map((b) => ({ playerId: b.shortId, name: b.displayName, before: b.before, after: b.after, delta: b.after - b.before })),
                negative: moved.filter((b) => b.after < 0).map((b) => ({ playerId: b.shortId, name: b.displayName, balance: b.after })),
              };
            }
          }
        } else if (functionName === 'adminListPayouts' || functionName === 'adminReservePayout'
          || functionName === 'adminStartPayout' || functionName === 'adminReleasePayout'
          || functionName === 'adminCompletePayout' || functionName === 'adminCancelPayout'
          || functionName === 'adminRecordPayout') {
          // ── Evening payout ──
          // reserve  → points held, destination fixed (before any money moves)
          // start    → ONE operator (login + console tab) takes it: status 'sending'.
          //            Only that operator is shown the account to transfer to.
          // complete → that operator records the bank's transfer reference (unique).
          // release  → that operator says the money was NOT sent: back to reserved.
          // cancel   → only from reserved: the points go back.
          // An uncertain transfer stays 'sending' until someone reconciles it with
          // the bank; nothing refunds it automatically.
          const login = String((sessionClaims as any)?.sub || adminRole);
          // Console-tab id: random, made by the console per tab. A short or
          // fixed value could be shared by two screens, so it is refused.
          const deviceArg = (n: number) => {
            const d = String(args[n] || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
            return d.length >= 16 ? d : '';
          };
          const operatorOf = (device: string) => `${login}:${device}`;
          const maskAcc = maskAccountNumber;
          const isPayout = (t: any) => t && t.slipRef === 'ADMIN_PAYOUT';
          const payoutError = (reason: string | undefined, fallback: string) =>
            reason === 'tx_status' ? 'สถานะรายการเปลี่ยนไปแล้ว รีเฟรชหน้าแล้วตรวจอีกครั้ง'
              : reason === 'tx_field' ? 'หน้าจอนี้ไม่ใช่ผู้โอนรายการนี้แล้ว (มีการเริ่มโอนใหม่) รีเฟรชหน้าแล้วตรวจอีกครั้ง'
              : reason === 'claimed' ? 'เลขอ้างอิงการโอนนี้ถูกใช้กับรายการอื่นแล้ว'
              : `${fallback} (${reason})`;
          const findPayout = async (txId: string) => {
            const list = await getTransactionsListStrict(env);
            if (list === null) return { error: 'อ่านรายการไม่สำเร็จ ลองใหม่' } as const;
            const row: any = list.find((t: any) => t && t.id === txId) || (await getTxRecord(txId, env).catch(() => null));
            if (!isPayout(row)) return { error: 'ไม่พบรายการโอนนี้' } as const;
            return { row } as const;
          };

          if (functionName === 'adminRecordPayout') {
            // The old one-step record took the points after the money had left.
            result = { success: false, error: 'หน้านี้เป็นรุ่นเก่า กรุณารีเฟรชหน้าแล้วใช้ปุ่ม "จองยอดโอน"' };
          } else if (functionName === 'adminListPayouts') {
            // args: [deviceId]. Any balance of 0.01 or more is listed.
            const me = operatorOf(deviceArg(0));
            const players = await getPlayersList(env);
            const rows = (await Promise.all(players
              .filter((p: any) => p && Math.abs(Number(p.balance) || 0) >= 0.01)
              .map(async (p: any) => ({
                playerId: p.shortId || p.id,
                name: p.displayName || p.name || 'ผู้เล่น',
                balance: Number(p.balance) || 0,
                bankName: p.bankName || '',
                // Masked: the full number is given only after "start transfer".
                accountNumber: maskAcc(p.accountNumber || p.bankAccount || ''),
                accountName: p.accountName || '',
                hasAccount: hasPayoutAccount({ ...p, accountNumber: p.accountNumber || p.bankAccount || '' } as PlayerProfile),
                ...(() => {
                  const f = recentBankChange(p);
                  return { ...f, previousBank: f.previousBank ? { ...f.previousBank, accountNumber: maskAcc(f.previousBank.accountNumber) } : null };
                })(),
                destRev: await destinationRev({ bankName: p.bankName, accountNumber: p.accountNumber || p.bankAccount, accountName: p.accountName }, p),
              }))))
              .sort((a, b) => b.balance - a.balance);
            const today = bangkokDay();
            let open: any[] | null = null;
            let paid: any[] | null = null;
            let paidComplete = false;
            try {
              open = ((await getTransactionsListStrict(env)) || null);
              // Paid today = the permanent records indexed under today, by the
              // time the payment was confirmed (paidAt). Incomplete if a record
              // is missing or today began before the current records did.
              const checked = await getTxRecordsForDaysChecked([today], env);
              const sinceMs = Number(await state(env).getStrict('LEDGER_RECORDS_SINCE')) || 0;
              paidComplete = checked.missing === 0 && sinceMs > 0 && Date.parse(`${today}T00:00:00+07:00`) >= sinceMs;
              paid = checked.records
                .filter((t: any) => isPayout(t) && t.status === 'success' && bangkokDay(Number(t.paidAt) || Number(t.createdAt) || 0) === today);
            } catch (_) {
              open = null;
            }
            if (open === null || paid === null) {
              result = { success: false, error: 'อ่านรายการโอนไม่สำเร็จ ลองรีเฟรชอีกครั้ง' };
            } else {
              const view = (t: any) => {
                const mine = t.status === 'sending' && t.sendingBy === me;
                const d = t.destination || {};
                return {
                  id: t.id, playerId: t.playerId, name: t.playerName, amount: Number(t.actualAmount) || 0,
                  status: t.status, createdAt: t.createdAt, paidAt: t.paidAt || null, timestamp: t.timestamp,
                  receiptRef: t.receiptRef || '',
                  sendingBy: t.sendingBy ? String(t.sendingBy).split(':')[0] : '', sendingAt: t.sendingAt || null, mine,
                  attemptId: t.status === 'sending' ? t.attemptId || '' : '',
                  // Transfer instructions only for the operator who has taken it.
                  destination: mine
                    ? { bankName: d.bankName || '', accountNumber: d.accountNumber || '', accountName: d.accountName || '' }
                    : { bankName: d.bankName || '', accountNumber: maskAcc(d.accountNumber), accountName: d.accountName || '' },
                };
              };
              const inProgress = open.filter((t: any) => isPayout(t) && (t.status === 'reserved' || t.status === 'sending')).map(view);
              result = { success: true, day: today, players: rows, paidToday: paid.map(view), paidTodayComplete: paidComplete, reserved: inProgress };
            }
          } else if (functionName === 'adminReservePayout') {
            // args: [playerId, amount, requestId, confirmedRecentBank]
            // Before any money is sent: hold the points and fix the account.
            // The request id is claimed for good with what it was for, so a
            // retry answers with the same reservation and a reuse for anything
            // else is refused.
            const playerId = String(args[0] || '');
            const amount = Number(args[1]);
            const requestId = String(args[2] || '');
            const confirmedRecentBank = args[3] === true;
            const seenDestRev = String(args[4] || '');
            const players = await getPlayersList(env);
            const p: any = players.find((x: any) => x && (x.shortId === playerId || x.id === playerId || x.lineUserId === playerId));
            const bankFlag = p ? recentBankChange(p) : null;
            const destination = p ? {
              bankName: String(p.bankName || ''),
              accountNumber: String(p.accountNumber || p.bankAccount || ''),
              accountName: String(p.accountName || ''),
            } : null;
            const twoDp = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
            const currentDestRev = destination ? await destinationRev(destination, p) : '';
            // The opening the reservation is for, checked again inside the
            // ledger step and kept on the reservation (R48-01).
            const accountRef = p ? { accountId: typeof p.accountId === 'string' ? p.accountId : '', registeredAt: Number(p.registeredAt) || 0 } : null;
            if (!/^[A-Za-z0-9_-]{6,40}$/.test(requestId)) {
              result = { success: false, error: 'คำขอไม่ถูกต้อง รีเฟรชหน้าแล้วลองใหม่' };
            } else if (!seenDestRev) {
              result = { success: false, error: 'หน้านี้เป็นรุ่นเก่า รีเฟรชหน้าแล้วลองใหม่' };
            } else if (p && seenDestRev !== currentDestRev) {
              // The account changed after staff looked at it: show the new one
              // (masked) and ask again. Nothing is held.
              result = {
                success: false,
                needsConfirm: 'destination_changed',
                destination: { bankName: destination!.bankName, accountNumber: maskAcc(destination!.accountNumber), accountName: destination!.accountName },
                destRev: currentDestRev,
                ...(p ? recentBankChange(p) : {}),
                error: 'บัญชีรับเงินของผู้เล่นเปลี่ยนไประหว่างนี้ ตรวจบัญชีใหม่แล้วยืนยันอีกครั้ง',
              };
            } else if (!p) {
              result = { success: false, error: 'ไม่พบผู้เล่น' };
            } else if (!hasPayoutAccount({ ...p, accountNumber: destination!.accountNumber } as PlayerProfile)) {
              result = { success: false, error: 'ผู้เล่นยังไม่ได้แจ้งบัญชีรับเงิน' };
            } else if (bankFlag?.bankFlag && !confirmedRecentBank) {
              result = { success: false, needsConfirm: 'recent_bank_change', ...bankFlag, error: 'บัญชีรับเงินนี้เพิ่งตั้ง/เปลี่ยนภายใน 24 ชม. — ยืนยันกับผู้เล่นก่อนโอน' };
            } else if (!Number.isFinite(amount) || amount <= 0 || !twoDp(amount)) {
              // Satang allowed, so a balance below one baht can be paid out too.
              result = { success: false, error: 'ยอดโอนต้องมากกว่า 0 และมีทศนิยมไม่เกิน 2 ตำแหน่ง' };
            } else {
              const txId = `PO${requestId}`;
              const pid = String(p.shortId || p.id);
              const bankLine = `${destination!.bankName || '-'} ${maskAcc(destination!.accountNumber) || '-'}`;
              const res = await ledger(env, {
                claims: [{ key: `PAYOUT:${requestId}`, payload: { txId, playerId: pid, amount, destination, accountRef, at: Date.now() }, ttlMs: 400 * 24 * 60 * 60 * 1000 }],
                balances: [{ shortId: pid, lineUserId: p.lineUserId, delta: -amount, requireSufficient: true, expectDestination: destination!, expectAccount: accountRef! }],
                transactions: [{
                  id: txId,
                  insert: {
                    id: txId,
                    playerId: pid,
                    lineUserId: p.lineUserId,
                    playerName: p.displayName || p.name || 'ผู้เล่น',
                    requestedAmount: amount,
                    actualAmount: amount,
                    slipRef: 'ADMIN_PAYOUT',
                    status: 'reserved',
                    destination,
                    accountRef,
                    reservedBy: login,
                    reviewReason: `จองยอดโอน ${amount.toLocaleString()} บาท เข้า ${bankLine} (รอโอน)`,
                    timestamp: formatTime(),
                    type: 'withdraw',
                    createdAt: Date.now(),
                  },
                }],
              }, ctx);
              if (!res.ok && (res.reason === 'claimed' || res.reason === 'tx_exists')) {
                // Same request again. It must be for the same thing.
                let claim: any = null;
                let prev: any = null;
                try {
                  const raw = await state(env).getStrict(`CLAIM_PAYOUT:${requestId}`);
                  claim = raw ? JSON.parse(raw) : null;
                  prev = await getTxRecord(txId, env);
                } catch (_) { /* reported below */ }
                // A claim from before Round 50 names no account: it is the
                // same request only if the account was opened before the
                // claim was made (Round 51). That needs a time the claim
                // could have been written at; with none, or one like
                // "Infinity" or a year ahead, nothing is guessed (Round 53).
                const legacy = claim && claim.accountRef === undefined;
                // A number, or a string of digits; an array or true is not a time (Round 55 review).
                const claimAt = legacy && (typeof claim.at === 'number' || (typeof claim.at === 'string' && /^\d+$/.test(claim.at))) ? Number(claim.at) : NaN;
                const atReadable = Number.isFinite(claimAt) && claimAt > 0 && claimAt <= Date.now() + CLAIM_CLOCK_SKEW_MS;
                const same = claim && claim.playerId === pid && Number(claim.amount) === amount
                  && JSON.stringify(claim.destination || {}) === JSON.stringify(destination)
                  && (legacy
                    ? atReadable && !((Number(accountRef?.registeredAt) || 0) > claimAt)
                    : JSON.stringify(claim.accountRef) === JSON.stringify(accountRef));
                result = !claim || !prev
                  ? { success: false, error: 'ตรวจคำขอเดิมไม่ได้ รีเฟรชหน้าแล้วดูรายการรอโอน' }
                  : legacy && !atReadable
                    ? { success: false, unverifiable: true, error: 'คำขอนี้เป็นรายการรุ่นเก่าที่อ่านเวลาสร้างไม่ได้ — ยืนยันไม่ได้ว่าเป็นคำขอเดิม ยังไม่ได้จองเพิ่ม ตรวจรายการรอโอนของผู้เล่นนี้ก่อนจองใหม่' }
                  : !same
                    ? { success: false, conflict: true, error: 'คำขอนี้เคยใช้กับยอดหรือบัญชีอื่นแล้ว รีเฟรชหน้าแล้วตรวจรายการรอโอน' }
                    : { success: true, duplicate: true, payout: maskPayoutTx(prev) };
              } else if (!res.ok && res.reason === 'stale_account') {
                result = { success: false, staleAccount: true, error: STALE_ACCOUNT_TEXT };
              } else if (!res.ok && res.reason === 'destination_changed') {
                result = {
                  success: false,
                  needsConfirm: 'destination_changed',
                  error: 'บัญชีรับเงินของผู้เล่นเปลี่ยนไประหว่างนี้ ตรวจบัญชีใหม่แล้วยืนยันอีกครั้ง',
                };
              } else if (!res.ok) {
                result = {
                  success: false,
                  ledgerFailure: true,
                  error: res.reason === 'insufficient'
                    ? `ยอดคงเหลือไม่พอ (มี ${Number(res.current?.balance) || 0} pt)`
                    : `จองยอดไม่สำเร็จ (${res.reason}) ยอดไม่เปลี่ยนแปลง`,
                };
              } else {
                const tx = res.transactions[txId];
                if (tx) mirrorTransactionToSheets(tx, env, ctx);
                result = { success: true, payout: maskPayoutTx(tx), balance: res.balances[0]?.after ?? 0 };
              }
            }
          } else {
            // start    [txId, device]
            // release  [txId, device, attemptId, _, superNote]
            // complete [txId, device, attemptId, receiptRef, superNote]
            // cancel   [txId, device, note]
            // Each start mints a new attemptId. Release and complete must name
            // the attempt they were made for, so a delayed action can never
            // land on a later attempt by someone else (R4-1).
            const txId = String(args[0] || '');
            const device = deviceArg(1);
            const me = operatorOf(device);
            const found = await findPayout(txId);
            if ('error' in found) {
              result = { success: false, error: found.error };
            } else if (!device) {
              result = { success: false, error: 'ไม่พบรหัสหน้าจอ รีเฟรชหน้าแล้วลองใหม่ (เบราว์เซอร์ต้องเปิดให้เก็บข้อมูลแท็บ)' };
            } else {
              const t: any = found.row;
              const amount = Number(t.requestedAmount) || 0;
              const dest = t.destination || {};
              const attemptArg = String(args[2] || '').slice(0, 64);
              // Super Admin acting on someone else's transfer: must name the
              // attempt and write down what the bank statement showed.
              const superNote = String(args[4] || '').trim().slice(0, 200);
              const superOverride = superNote.length >= 10 && (await isLiveSuperAdmin());
              const attemptStale = (res: any) => res.reason === 'tx_field' && res.detail === 'attemptId';
              if (functionName === 'adminStartPayout') {
                if (t.status === 'sending' && t.sendingBy === me) {
                  result = { success: true, payout: t, destination: dest, attemptId: t.attemptId };
                } else {
                  const attemptId = crypto.randomUUID();
                  const res = await ledger(env, {
                    transactions: [{
                      id: txId, mustExist: true, expectStatus: ['reserved'],
                      patch: { status: 'sending', sendingBy: me, sendingAt: Date.now(), attemptId },
                    }],
                  }, ctx);
                  result = res.ok
                    ? { success: true, payout: res.transactions[txId], destination: dest, attemptId }
                    : { success: false, error: t.status === 'sending' ? `กำลังโอนโดย ${String(t.sendingBy).split(':')[0]} — ห้ามโอนซ้ำ` : payoutError(res.reason, 'เริ่มโอนไม่สำเร็จ') };
                }
              } else if (functionName !== 'adminCancelPayout' && !attemptArg) {
                result = { success: false, error: 'หน้านี้เป็นรุ่นเก่า รีเฟรชหน้าแล้วลองใหม่' };
              } else if (functionName === 'adminReleasePayout') {
                // "Not sent": back to reserved. The sender, or the Super Admin
                // after checking the bank statement (note recorded).
                const res = await ledger(env, {
                  transactions: [{
                    id: txId, mustExist: true, expectStatus: ['sending'],
                    expectFields: superOverride ? { attemptId: attemptArg } : { attemptId: attemptArg, sendingBy: me },
                    patch: {
                      status: 'reserved', sendingBy: null, sendingAt: null, attemptId: null,
                      releasedBy: login, releasedAt: Date.now(),
                      ...(superOverride ? { reconciledBy: login, reconciledAt: Date.now(), reconcileNote: superNote, reconciledAttempt: attemptArg } : {}),
                    },
                  }],
                }, ctx);
                result = res.ok ? { success: true }
                  : { success: false, stale: attemptStale(res), error: attemptStale(res) ? 'รายการนี้ถูกเริ่มโอนใหม่แล้ว คำสั่งนี้ไม่มีผล รีเฟรชหน้า' : payoutError(res.reason, 'คืนสถานะไม่สำเร็จ') };
              } else if (functionName === 'adminCompletePayout') {
                // The bank's transfer reference is required and may be used once.
                const receiptRaw = String(args[3] || '').trim().slice(0, 60);
                const receiptKey = receiptRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
                if (receiptKey.length < 6) {
                  result = { success: false, error: 'กรอกเลขอ้างอิงการโอนจากแอปธนาคาร (อย่างน้อย 6 ตัว)' };
                } else {
                  const res = await ledger(env, {
                    claims: [{ key: `PAYOUT_RECEIPT:${receiptKey}`, payload: { txId, amount, at: Date.now(), by: me, attemptId: attemptArg }, ttlMs: 400 * 24 * 60 * 60 * 1000 }],
                    transactions: [{
                      id: txId, mustExist: true, expectStatus: ['sending'],
                      expectFields: superOverride ? { attemptId: attemptArg } : { attemptId: attemptArg, sendingBy: me },
                      patch: {
                        status: 'success', paidAt: Date.now(), paidBy: login, receiptRef: receiptRaw,
                        ...(superOverride ? { reconciledBy: login, reconciledAt: Date.now(), reconcileNote: superNote, reconciledAttempt: attemptArg } : {}),
                        reviewReason: `แอดมินโอนจ่าย ${amount.toLocaleString()} บาท เข้า ${dest.bankName || '-'} ${maskAcc(dest.accountNumber) || '-'} · อ้างอิง ${receiptRaw}${superOverride ? ' · บันทึกโดย Super Admin หลังตรวจรายการเดินบัญชี' : ''}`,
                      },
                    }],
                  }, ctx);
                  if (!res.ok) {
                    result = { success: false, stale: attemptStale(res), error: attemptStale(res) ? 'รายการนี้ถูกเริ่มโอนใหม่แล้ว คำสั่งนี้ไม่มีผล รีเฟรชหน้า' : payoutError(res.reason, 'บันทึกไม่สำเร็จ') };
                  } else {
                    const tx = res.transactions[txId];
                    if (tx) mirrorTransactionToSheets(tx, env, ctx);
                    const line = String(t.lineUserId || '');
                    if (line.startsWith('U')) {
                      const players = await getPlayersList(env);
                      const p: any = players.find((x: any) => x && x.lineUserId === line);
                      ctx.waitUntil(pushToLine(line, generatePayoutSentFlex(amount, dest.bankName, dest.accountNumber, Number(p?.balance) || 0), env).catch(() => null));
                    }
                    result = { success: true, payout: maskPayoutTx(tx) };
                  }
                }
              } else {
                // Cancel: only a reservation nobody is sending. The points go back.
                const note = String(args[2] || '').trim().slice(0, 80);
                const res = await ledger(env, {
                  transactions: [{
                    id: txId, mustExist: true, expectStatus: ['reserved'],
                    patch: { status: 'rejected', cancelledAt: Date.now(), cancelledBy: login, reviewReason: `ยกเลิกการจองยอด ${amount.toLocaleString()} บาท คืนแต้มแล้ว${note ? ` · ${note}` : ''}` },
                    creditRequested: true,
                  }],
                }, ctx);
                if (!res.ok) {
                  result = { success: false, error: t.status === 'sending' ? 'รายการนี้กำลังโอนอยู่ ยกเลิกไม่ได้ ให้ผู้โอนกด "ยังไม่ได้โอน" ก่อน' : payoutError(res.reason, 'ยกเลิกไม่สำเร็จ') };
                } else {
                  const tx = res.transactions[txId];
                  if (tx) mirrorTransactionToSheets(tx, env, ctx);
                  result = { success: true, ...(res.balances[0] ? { balance: res.balances[0].after } : {}) };
                }
              }
            }
          }
        } else if (functionName === 'adminResolveBets') {
          const finalSecondsParsed = parseFlightSeconds(args[0]);
          // The round the console was showing when the admin pressed settle.
          const expectedRoundId = args[3] ? String(args[3]) : '';
          if (finalSecondsParsed === null) {
            return new Response(JSON.stringify({ success: false, error: 'กรุณาระบุเวลาบินจริง (วินาที) ให้ถูกต้องก่อนตัดสินผล' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          const finalSeconds = finalSecondsParsed;

          // A retry after a partial failure settles the rest of the SAME rocket,
          // so it must use the flight time and range the first attempt paid on.
          // A different time would settle one rocket on two results.
          const lockStr = await state(env).get('ACTIVE_ROUND');
          const lockRound = lockStr ? JSON.parse(lockStr) : null;

          // Second layer: this button settles the rocket on the BOARD. With a
          // rocket in the air the admin may be holding that rocket's flight
          // time, so the console must name the round it means, and a stale
          // screen (a new rocket opened in another tab) is refused too.
          const inFlightNow = await getInFlightRounds(env);
          const boardRoundId = lockRound?.roundId ? String(lockRound.roundId) : '';
          if ((expectedRoundId && expectedRoundId !== boardRoundId) || (!expectedRoundId && inFlightNow.length > 0)) {
            const msg = inFlightNow.length > 0
              ? `มีบั้งไฟบนฟ้า ${inFlightNow.length} ลำ — ปุ่มนี้ตัดสินผลบั้งไฟ "${lockRound?.name || 'บั้งไฟสด'}" ที่อยู่บนกระดานเท่านั้น หน้าจอไม่ตรงกับรอบปัจจุบัน รีเฟรชแล้วลองใหม่ (เวลาของลำที่บินอยู่ ให้กรอกที่การ์ดของลำนั้น)`
              : 'หน้าจอไม่ตรงกับรอบปัจจุบัน (มีการเปิดรอบใหม่) รีเฟรชแล้วลองใหม่';
            return new Response(JSON.stringify({ success: false, error: msg, data: { success: false, error: msg, roundMismatch: true } }), {
              status: 409,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }

          // The band is the one announced to the group, not whatever is in the
          // console's form fields (those can be edited without publishing).
          // Only an unpriced rocket takes the typed band, as a fallback for
          // orders with no range of their own (normally none: unpriced ชล/ชถ
          // are refunded below).
          const priced = Boolean(lockRound && lockRound.quoteReleased === true && Number(lockRound.targetMin) > 0 && Number(lockRound.targetMax) > 0);
          const tMin = priced ? Number(lockRound.targetMin) : (Number(args[1]) || 330);
          const tMax = priced ? Number(lockRound.targetMax) : (Number(args[2]) || 380);
          const prior = lockRound?.partialSettlement;
          if (prior && prior.roundId === (lockRound.roundId ?? null) && prior.finalSeconds !== undefined
            && (prior.finalSeconds !== finalSeconds || prior.tMin !== tMin || prior.tMax !== tMax)) {
            return settleRetryRefusal(
              `รอบนี้จ่ายไปแล้ว ${(prior.orderNumbers || []).length} แผลที่เวลาบิน ${prior.finalSeconds} วิ (ช่าง ${prior.tMin}–${prior.tMax}) — ให้จ่ายส่วนที่เหลือด้วยค่าเดิมก่อน แล้วค่อยใช้ "แก้เวลาบิน"`,
              prior.finalSeconds,
              corsHeaders
            );
          }

          // A second submit on a round that is already over (settled or void)
          // with nothing left on its board is a repeat, not a new result. It
          // used to overwrite the recorded flight time, flip a VOID round to
          // RESOLVED and send the group a second, empty result card.
          if (lockRound && (lockRound.status === 'RESOLVED' || lockRound.status === 'VOID')
            && !(await boardHasOpenDuels(env))) {
            const doneMsg = lockRound.status === 'VOID'
              ? 'รอบนี้ถูกโมฆะไปแล้ว ไม่มีแผลให้ตัดสิน — เปิดรอบใหม่ก่อน'
              : `รอบนี้ตัดสินผลไปแล้ว${Number(lockRound.finalTime) > 0 ? ` ที่ ${lockRound.finalTime} วิ` : ''} — ถ้าเวลาบินผิดให้ใช้ "แก้เวลาบิน"`;
            return new Response(JSON.stringify({ success: false, error: doneMsg, data: { success: false, error: doneMsg, alreadySettled: true } }), {
              status: 409,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }

          // Lock the round first, so no order can be opened or matched while
          // this flight time is being applied.
          if (lockRound && lockRound.status === 'ACTIVE') {
            await state(env).put('ACTIVE_ROUND', JSON.stringify({ ...lockRound, status: 'CLOSED', updatedAt: Date.now() }));
          }

          // Pre-quote orders the admin never priced are cancelled and refunded FIRST.
          //
          // Order matters. cancelHeldPreQuoteOrders also sweeps the MATCHED
          // index, so running it after the matched list was read left the
          // snapshot holding orders that had just been refunded: the loser got
          // their stake back as if the round were void, and then settlement paid
          // the winner on top. Cancel first, then read what is left to settle.
          // (Settlement also re-checks each stored order atomically.)
          const { cancelledOrderNumbers } = await cancelHeldPreQuoteOrders(env, ctx);
          await clearAllPendingOrders(env, ctx);
          const voidedThisSettlement = new Set(cancelledOrderNumbers);

          const matchedOrders = await getMatchedOrdersList(env);
          const activeRoundStr = await state(env).get('ACTIVE_ROUND');
          const activeRound = activeRoundStr ? JSON.parse(activeRoundStr) : { name: 'บั้งไฟสด' };

          const quoteLine = launchQuoteLine(activeRound) ?? undefined;
          const { settled: resolvedOrders, failed: settleFailures } = await settleOrdersAtomically(
            matchedOrders, finalSeconds, tMin, tMax, env, ctx, voidedThisSettlement, activeRound.name || 'บั้งไฟสด', quoteLine
          );

          // A partly-failed settlement stays CLOSED, not RESOLVED: a RESOLVED
          // round is what a new quote reopens, and the unsettled orders would
          // then settle on the next rocket's time. Retrying is safe.
          // Settled orders leave the matched list, so a retry cannot see the
          // ones an earlier attempt paid. Remember them on the round (keyed by
          // its roundId, since the round object is copied into the next rocket)
          // so the one group card sent at the end still lists every pair.
          const roundKey = activeRound.roundId ?? null;
          const earlier: string[] = activeRound.partialSettlement?.roundId === roundKey
            ? activeRound.partialSettlement.orderNumbers || []
            : [];
          const settledSoFar = [...earlier, ...resolvedOrders.map((o) => o.orderNumber)];

          activeRound.status = settleFailures.length > 0 ? 'CLOSED' : 'RESOLVED';
          activeRound.finalTime = finalSeconds;
          activeRound.updatedAt = Date.now();
          if (settleFailures.length > 0) {
            activeRound.partialSettlement = { roundId: roundKey, orderNumbers: [...new Set(settledSoFar)], finalSeconds, tMin, tMax };
          } else {
            delete activeRound.partialSettlement;
          }
          await state(env).put('ACTIVE_ROUND', JSON.stringify(activeRound));

          // The group hears the result once, when every pair is paid. A card
          // after a partial failure told the group the round was over while
          // some players were still unpaid, and the retry then sent a second.
          // The admin sees the failure in the console response below.
          let dmReport: { sent: number; failed: number } | undefined;
          if (settleFailures.length === 0) {
            const targets = groupTargets;
            const roundName = activeRound.name || 'บั้งไฟสด';
            const cardOrders = earlier.length > 0
              ? await roundSettledOrders(settledSoFar, resolvedOrders, env)
              : resolvedOrders;
            await sendRoundResults(targets, roundName, finalSeconds, quoteLine, cardOrders, env);
            // Then each player privately, with amounts.
            dmReport = await dmSettlementResults(roundName, finalSeconds, cardOrders, env);
          }

          result = {
            success: settleFailures.length === 0,
            resolvedCount: resolvedOrders.length,
            finalTime: finalSeconds,
            ...(dmReport ? { dmSent: dmReport.sent, dmFailed: dmReport.failed } : {}),
            ...(settleFailures.length > 0 ? { error: `ตัดสินผลไม่สำเร็จ ${settleFailures.length} แผล — ยังไม่ประกาศผลในกลุ่ม กดตัดสินผลซ้ำได้อย่างปลอดภัย (แผลที่จ่ายแล้วจะไม่ถูกจ่ายซ้ำ)`, failed: settleFailures, ledgerFailure: true } : {}),
          };
        } else if (functionName === 'adminGetDailySummary' || functionName === 'adminBroadcastDailySummary') {
          // Daily duel summary, one card per rocket round. args: [day?, target?]
          const day = /^\d{4}-\d{2}-\d{2}$/.test(String(args[0] || '')) ? String(args[0]) : bangkokDay();
          const daily = await getDailySettledOrders(day, env);
          const targets = groupTargets;
          const batches = targets.map(to => ({ to, rows: ordersForGroup(daily, to) }));
          // Only the unscoped, admin-only report includes historical rows without a group.
          const orders = privateSummary ? daily : batches.flatMap(b => b.rows);
          if (functionName === 'adminGetDailySummary') {
            const flex = privateSummary || targets.length === 1 ? generateDailySummaryFlex(day, orders) : undefined;
            result = { success: true, day, count: orders.length, orders: orders.map(formatOrderForDashboard), flex };
          } else {
            if (targets.length === 0) {
              result = { success: false, error: 'ไม่พบกลุ่ม LINE ที่เชื่อมต่อ' };
            } else {
              const sendResults = await Promise.all(batches.map(({ to, rows }) =>
                pushToLine(to, generateDailySummaryFlex(day, rows), env)));
              const allSuccess = sendResults.every((r) => r.success);
              const quotaError = sendResults.find((r) => r.code === 429);
              await appendChatLog(env, {
                timestamp: formatTime(),
                userId: targets[0],
                displayName: 'ระบบ',
                sender: 'admin',
                text: `[📅 สรุปผลดวลประจำวัน ${day} (${orders.length} คู่)]`,
                type: 'flex',
              });
              result = {
                success: allSuccess,
                day,
                count: orders.length,
                targets,
                error: allSuccess ? undefined : (quotaError?.error || 'ส่งเข้าบางกลุ่มไม่สำเร็จ'),
                code: quotaError ? 429 : (allSuccess ? 200 : 400),
                isQuotaExhausted: !!quotaError,
                results: sendResults,
              };
            }
          }
        } else if (functionName === 'adminResolveInFlightRound') {
          const requestedRoundId = args[0] ? String(args[0]).trim() : '';
          const finalSecondsParsed = parseFlightSeconds(args[1]);
          const inFlightList = await getInFlightRounds(env);
          const targetRound = requestedRoundId
            ? inFlightList.find((r) => r.roundId === requestedRoundId)
            : inFlightList[0];

          if (finalSecondsParsed === null) {
            result = { success: false, error: 'กรุณาระบุเวลาบินจริง (วินาที) ให้ถูกต้องก่อนตัดสินผล' };
          } else if (!targetRound) {
            result = { success: false, error: 'ไม่พบรอบบั้งไฟที่กำลังลอยอยู่ในคิวตัดสินผล' };
          } else {
            const finalSeconds = finalSecondsParsed;
            const tMin = Number(targetRound.targetMin) || 330;
            const tMax = Number(targetRound.targetMax) || 380;

            // An unquoted pre-quote that somehow reached in-flight is refunded
            // to both sides instead of being settled (atomic, at most once).
            const storedOrders: Array<{ item: Order; stored: Order | null }> = [];
            for (const item of targetRound.matchedOrders || []) {
              if (!item || !item.orderNumber) continue;
              storedOrders.push({ item, stored: await getOrderRecord(item.orderNumber, env) });
            }

            // A retry after a partial failure must use the flight time the
            // earlier attempt paid on (the range is the parked round's, fixed).
            const paidAt = storedOrders.find(({ stored }) => stored?.status === 'settled' && Number(stored.finalTime) > 0);
            if (paidAt && Number(paidAt.stored!.finalTime) !== finalSeconds) {
              const lockedFinalTime = Number(paidAt.stored!.finalTime);
              const paidCount = storedOrders.filter(({ stored }) => stored?.status === 'settled').length;
              return settleRetryRefusal(
                `บั้งไฟ "${targetRound.name || 'บั้งไฟสด'}" จ่ายไปแล้ว ${paidCount} แผลที่เวลาบิน ${lockedFinalTime} วิ — ให้จ่ายส่วนที่เหลือด้วยเวลาเดิมก่อน แล้วค่อยใช้ "แก้เวลาบิน"`,
                lockedFinalTime,
                corsHeaders
              );
            }

            const unquoted = new Set<string>();
            for (const { item, stored } of storedOrders) {
              if (stored && stored.betType === 'pre_quote' && !stored.offsetConfirmedAt && stored.status === 'matched') {
                unquoted.add(item.orderNumber);
                await refundOrderOnce(item, env, ctx, 'cancel_held_pre_quote', {
                  allowedStatuses: ['matched'],
                  expectFields: { betType: 'pre_quote' },
                  expectMissingFields: ['offsetConfirmedAt'],
                });
              }
            }

            const quoteLine = launchQuoteLine(targetRound) ?? undefined;
            const { settled: resolvedOrders, failed: settleFailures } = await settleOrdersAtomically(
              targetRound.matchedOrders || [], finalSeconds, tMin, tMax, env, ctx, unquoted, targetRound.name || 'บั้งไฟสด', quoteLine
            );

            // Remove the parked round only once every order is settled. Doing
            // it first meant a failure part-way stranded the rest with their
            // stakes held and no round left to settle them from. A retry is
            // safe: settled orders are never paid twice.
            if (settleFailures.length === 0) await state(env).removeInFlight(targetRound.roundId);
            const remaining = await getInFlightRounds(env);

            // The group hears the result once, when every pair is paid (see
            // adminResolveBets). The parked round keeps its full order list,
            // so pairs paid by an earlier attempt are read back from it.
            let dmReport: { sent: number; failed: number } | undefined;
            if (settleFailures.length === 0) {
              const targets = groupTargets;
              const roundName = targetRound.name || 'บั้งไฟสด';
              const roundOrders = (targetRound.matchedOrders || [])
                .map((o) => o?.orderNumber)
                .filter((n): n is string => !!n && !unquoted.has(n));
              const cardOrders = await roundSettledOrders(roundOrders, resolvedOrders, env);
              await sendRoundResults(targets, roundName, finalSeconds, quoteLine, cardOrders, env);
              // Then each player privately, with amounts.
              dmReport = await dmSettlementResults(roundName, finalSeconds, cardOrders, env);
            }

            result = {
              success: settleFailures.length === 0,
              roundId: targetRound.roundId,
              roundName: targetRound.name,
              resolvedCount: resolvedOrders.length,
              finalTime: finalSeconds,
              inFlightRounds: remaining,
              ...(dmReport ? { dmSent: dmReport.sent, dmFailed: dmReport.failed } : {}),
              ...(settleFailures.length > 0 ? { error: `ตัดสินผลไม่สำเร็จ ${settleFailures.length} แผล — ยังไม่ประกาศผลในกลุ่ม กดตัดสินผลซ้ำได้อย่างปลอดภัย`, failed: settleFailures, ledgerFailure: true } : {}),
            };
          }
        } else if (functionName === 'simulateTextMessageFromDashboard') {
          const text = args[0];
          const userId = args[1] || 'user';
          const activeGroupId = await state(env).get('ACTIVE_GROUP_ID');
          const targetGroup = args[3] || activeGroupId || 'C_SIMULATED_GROUP';

          const mockEvent: LineEvent = {
            type: 'message',
            timestamp: Date.now(),
            source: {
              type: 'group',
              groupId: targetGroup,
              userId: userId,
            },
            message: {
              id: `sim_${Date.now()}`,
              type: 'text',
              text: String(text),
            },
          };

          await processLineEvent(mockEvent, env, ctx);
          result = { success: true, simulatedText: text };
        } else if (functionName === 'adminGetDebugLogs') {
          const [lastOrderDebug, lastLineError, lastLineSuccess, lastWebhookError, lastDelivery] = await Promise.all([
            state(env).get('LAST_ORDER_CREATE_DEBUG'),
            state(env).get('LAST_LINE_ERROR'),
            state(env).get('LAST_LINE_SUCCESS'),
            state(env).get('LAST_WEBHOOK_ERROR'),
            state(env).get('LAST_DELIVERY_DEBUG'),
          ]);
          result = {
            lastOrderDebug: lastOrderDebug ? JSON.parse(lastOrderDebug) : null,
            lastLineError: lastLineError ? JSON.parse(lastLineError) : null,
            lastLineSuccess: lastLineSuccess ? JSON.parse(lastLineSuccess) : null,
            lastWebhookError: lastWebhookError ? JSON.parse(lastWebhookError) : null,
            lastDelivery: lastDelivery ? JSON.parse(lastDelivery) : null,
          };
        } else if (functionName === 'adminStateStats') {
          // Operational introspection for the strongly-consistent state store.
          // Super Admin only, same as the destructive actions it sits beside.
          if (!isFullAdmin) {
            result = { error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้นที่สามารถดูสถานะระบบจัดเก็บข้อมูลได้' };
          } else {
            const stats = await state(env).stats();
            result = { stats, usingDurableObject: Boolean((env as any).ROCKET_STATE) };
          }
        } else if (functionName === 'adminInspectClaim') {
          // Read-only view of a refund claim, for reconciling a disputed refund.
          // The claim is the authoritative record of WHICH path paid an order and
          // how much, which is the only way to tell a double refund from a
          // legitimate one paid on two different orders.
          if (!isFullAdmin) {
            result = { error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้น' };
          } else {
            const orderNo = String(args[0] || '').trim().replace(/^#/, '');
            const rec = orderNo ? await getOrderRecord(orderNo, env) : null;
            const raw = rec ? JSON.stringify(rec) : null;
            if (!raw) {
              result = { found: false, orderNumber: orderNo };
            } else {
              const o = JSON.parse(raw) as Order;
              const key = `${o.orderNumber}@${Number(o.createdAt) || 0}`;
              const payload = await state(env).getClaim(`REFUND:${key}`);
              result = {
                found: Boolean(payload),
                claimKey: `REFUND:${key}`,
                // StateStore.getClaim already parses the stored JSON.
                claim: payload ?? null,
              };
            }
          }
        } else if (functionName === 'adminListOrders') {
          // Read-only sweep of KV_ORDERS, for investigating a disputed balance.
          // KV list is eventually consistent and slow, which is why it is not on
          // any hot path — but for a one-off audit it is the only way to see
          // orders that are no longer in the pending or matched indexes.
          if (!isFullAdmin) {
            result = { error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้น' };
          } else {
            const scan = await env.KV_ORDERS.list({ prefix: 'ORDER_' });
            const rows: any[] = [];
            for (const k of scan.keys || []) {
              const raw = await env.KV_ORDERS.get(k.name);
              if (!raw) continue;
              try {
                const o = JSON.parse(raw) as Order;
                rows.push({
                  orderNumber: o.orderNumber,
                  status: o.status,
                  amount: o.amount,
                  side: o.side,
                  creatorId: o.creatorId,
                  creatorName: o.creatorName,
                  matcherId: o.matcherId ?? null,
                  matcherName: o.matcherName ?? null,
                  commission: o.commission ?? null,
                  payout: o.payout ?? null,
                  parentOrderNumber: o.parentOrderNumber ?? null,
                  selfMatch: o.creatorId && o.matcherId ? o.creatorId === o.matcherId : false,
                  createdAt: o.createdAt,
                });
              } catch (_) {}
            }
            rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

            // Cross-check the pending index against KV_ORDERS. An order the
            // board advertises as open but whose record reads back as
            // cancelled is exactly the state that makes a player tapping the
            // board get told the order was cancelled.
            let pendingRaw: string | null = null;
            try { pendingRaw = await state(env).get('PENDING_ORDERS_LIST'); } catch (_) {}
            const pendingIndex: any[] = pendingRaw ? JSON.parse(pendingRaw) : [];
            const byNo = new Map(rows.map((r) => [r.orderNumber, r]));
            const inconsistencies = pendingIndex.map((p: any) => {
              const kv = byNo.get(p.orderNumber);
              return {
                orderNumber: p.orderNumber,
                indexStatus: p.status,
                indexAmount: p.amount,
                kvStatus: kv ? kv.status : 'MISSING_FROM_KV',
                kvAmount: kv ? kv.amount : null,
                kvCreatedAt: kv ? kv.createdAt : null,
                indexCreatedAt: p.createdAt,
                agrees: kv && kv.status === p.status,
              };
            });

            result = {
              count: rows.length,
              truncated: scan.list_complete === false,
              orders: rows,
              pendingIndexSize: pendingIndex.length,
              pendingInconsistencies: inconsistencies.filter((x) => !x.agrees),
              pendingCrossCheck: inconsistencies,
            };
          }
        } else if (functionName === 'getDmInbox') {
          // Admin chat: one row per player who has a DM thread, newest first.
          const [inboxRaw, players] = await Promise.all([state(env).get('DM_INBOX'), getPlayersList(env)]);
          let inbox: Record<string, any> = {};
          try { inbox = inboxRaw ? JSON.parse(inboxRaw) || {} : {}; } catch (_) { inbox = {}; }
          const byLine = new Map<string, any>();
          for (const p of players || []) if (p && p.lineUserId) byLine.set(p.lineUserId, p);
          // Threads with only bot cards (settlement results, notices) stay out
          // of the list until the player or an admin writes; they still open
          // from the player list.
          const threads = Object.values(inbox).filter((t: any) => t && t.human).map((t: any) => {
            const p = byLine.get(t.userId);
            return {
              userId: t.userId,
              shortId: p?.shortId || null,
              displayName: p?.displayName || t.displayName || 'ผู้เล่น',
              balance: typeof p?.balance === 'number' ? p.balance : null,
              lastAt: t.lastAt || 0,
              lastFrom: t.lastFrom || '',
              lastText: t.lastText || '',
              unread: Number(t.unread) || 0,
            };
          }).sort((a, b) => b.lastAt - a.lastAt);
          result = { success: true, threads, unreadTotal: threads.reduce((n, t) => n + t.unread, 0) };
        } else if (functionName === 'getDmThread') {
          // Admin chat: messages of one player. Opening the thread marks it read
          // unless the caller passes markRead === false (background refresh of
          // a thread the admin is not looking at).
          const userId = String(args[0] || '').trim();
          if (!isLineUserId(userId)) {
            result = { success: false, error: 'รหัสผู้ใช้ LINE ไม่ถูกต้อง' };
          } else {
            const raw = await state(env).get(`DM_THREAD_${userId}`);
            let messages: any[] = [];
            try { messages = raw ? JSON.parse(raw) || [] : []; } catch (_) { messages = []; }
            if (args[1] !== false) await state(env).dmMarkRead(userId);
            result = { success: true, userId, messages };
          }
        } else if (functionName === 'adminSendDirectMessage') {
          // Admin chat: send a plain text message to one player's LINE DM.
          // Sent as a push, so it counts toward the LINE OA monthly quota. The
          // text goes straight to the player and is never parsed as a command.
          const userId = String(args[0] || '').trim();
          const text = String(args[1] || '').trim();
          if (!isLineUserId(userId)) {
            result = { success: false, error: 'รหัสผู้ใช้ LINE ไม่ถูกต้อง' };
          } else if (!text) {
            result = { success: false, error: 'กรุณาพิมพ์ข้อความ' };
          } else if (text.length > 2000) {
            result = { success: false, error: 'ข้อความยาวเกิน 2,000 ตัวอักษร' };
          } else {
            const sent = await pushToLine(userId, text, env, { skipChatLog: true, plainText: true });
            if (sent.success) {
              await recordDirectMessage(env, userId, { from: 'admin', type: 'text', text, by: sessionClaims?.sub || 'admin' });
              await state(env).dmMarkRead(userId);
              result = { success: true };
            } else {
              result = { success: false, error: sent.error || 'ส่งข้อความไม่สำเร็จ' };
            }
          }
        } else if (functionName === 'getDmImage') {
          // Admin chat: fetch an image a player sent (LINE keeps content for a
          // limited time) and return it as a data URL for the console.
          const messageId = String(args[0] || '').trim();
          if (!/^\d{5,25}$/.test(messageId)) {
            result = { success: false, error: 'รหัสรูปภาพไม่ถูกต้อง' };
          } else {
            const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
              headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
            });
            if (!res.ok) {
              result = { success: false, error: res.status === 404 ? 'รูปนี้หมดอายุใน LINE แล้ว' : `โหลดรูปไม่สำเร็จ (HTTP ${res.status})` };
            } else {
              const buf = new Uint8Array(await res.arrayBuffer());
              if (buf.length > 6 * 1024 * 1024) {
                result = { success: false, error: 'รูปใหญ่เกินกว่าจะแสดงในหน้านี้' };
              } else {
                let bin = '';
                for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
                const type = res.headers.get('content-type') || 'image/jpeg';
                result = { success: true, dataUrl: `data:${type};base64,${btoa(bin)}` };
              }
            }
          }
        } else if (functionName === 'adminInspectOrder') {
          // Read-only single-order lookup, for investigating a disputed balance.
          //
          // Balance bugs are very hard to reason about from the outside: the
          // symptom is a number, and every plausible cause — a double refund,
          // a self-match, a second order for the same stake — produces the
          // same number. Guessing between them burns more time than one
          // endpoint does. Super Admin only because it exposes player IDs.
          if (!isFullAdmin) {
            result = { error: 'Forbidden: เฉพาะ Super Admin และ Admin เท่านั้น' };
          } else {
            const orderNo = String(args[0] || '').trim().replace(/^#/, '');
            const rec = orderNo ? await getOrderRecord(orderNo, env) : null;
            const raw = rec ? JSON.stringify(rec) : null;
            if (!raw) {
              result = { found: false, orderNumber: orderNo };
            } else {
              const o = JSON.parse(raw) as Order;
              result = {
                found: true,
                order: {
                  orderNumber: o.orderNumber,
                  status: o.status,
                  amount: o.amount,
                  side: o.side,
                  betType: o.betType,
                  rangeMin: o.rangeMin,
                  rangeMax: o.rangeMax,
                  creatorId: o.creatorId,
                  creatorName: o.creatorName,
                  matcherId: o.matcherId ?? null,
                  matcherName: o.matcherName ?? null,
                  playerLowId: o.playerLowId ?? null,
                  playerHighId: o.playerHighId ?? null,
                  winnerSide: o.winnerSide ?? null,
                  winnerName: o.winnerName ?? null,
                  grossWinAmount: o.grossWinAmount ?? null,
                  commission: o.commission ?? null,
                  payout: o.payout ?? null,
                  parentOrderNumber: o.parentOrderNumber ?? null,
                  createdAt: o.createdAt,
                  matchedAt: o.matchedAt ?? null,
                  settledAt: o.settledAt ?? null,
                  groupId: o.groupId ?? null,
                },
                // The one thing that decides whether a void overpaid: was the
                // creator also the matcher? Both being refunded is correct for
                // two distinct players, and a double refund for one.
                selfMatch: o.creatorId && o.matcherId ? o.creatorId === o.matcherId : false,
              };
            }
          }
        } else if (functionName === 'adminResetTestData') {
          // Retired (R42-13). It wrote one real player's records key by key,
          // outside the ledger, to a fixed balance and blanked the pending
          // board. Tests use their own made-up players in the harnesses.
          result = { success: false, error: 'adminResetTestData ถูกยกเลิกแล้ว' };
        }

        // Conditional-request support for the dashboard poll.
        //
        // The Admin Console polls several times per second. The payload
        // includes `serverTime`, so every response differs byte-for-byte and a
        // naive client can never tell "nothing changed" from "something
        // changed" — it re-downloads and re-parses the full state each time.
        //
        // We hash the payload with serverTime factored out. When the client
        // sends back a matching If-None-Match we answer 304 with an empty
        // body, so an idle console costs almost no bandwidth and the client
        // skips its JSON parse entirely.
        // A write in this request was refused by the login check (or the check
        // could not run). Whatever the handler returned, report it as refused:
        // some helpers log a failed save and carry on.
        const refusedWrite = state(env).writeRefused;
        if (refusedWrite) throw new Error(refusedWrite);

        const responseBody = JSON.stringify({ success: true, data: result });
        if (functionName === 'getDashboardData' && result) {
          const { serverTime: _ignored, ...stable } = result as any;
          const etag = `"${await hashPayload(stable)}"`;
          const ifNoneMatch = request.headers.get('if-none-match');
          if (ifNoneMatch === etag) {
            return new Response(null, { status: 304, headers: { ETag: etag, ...corsHeaders } });
          }
          return new Response(responseBody, {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
              ETag: etag,
              ...corsHeaders,
            },
          });
        }

        // A money operation the ledger refused or only partly applied must
        // surface as an error: the console treats any 200 as success and would
        // otherwise show a green toast for a settlement that did not finish.
        if (result && typeof result === 'object' && (result as any).ledgerFailure) {
          return new Response(JSON.stringify({ success: false, error: (result as any).error, data: result }), {
            status: 409,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }

        return new Response(responseBody, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
            ...corsHeaders,
          },
        });
      } catch (err: any) {
        if (String(err?.message || '').includes('actor_revoked')) {
          return new Response(JSON.stringify({ error: 'SessionRevoked: บัญชีนี้ถูกเปลี่ยนสิทธิ์หรือปิดใช้งาน รายการนี้ไม่ถูกบันทึก กรุณาเข้าสู่ระบบใหม่' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }
        if (String(err?.message || '').includes('auth_store_unavailable')) {
          return new Response(JSON.stringify({ success: false, retryable: true, error: 'ตรวจสิทธิ์ผู้ใช้ไม่ได้ชั่วคราว รายการนี้ไม่ถูกบันทึก ลองใหม่อีกครั้ง' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders },
          });
        }
        return new Response(JSON.stringify({ error: err?.message || 'Server error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }
    }

    return new Response('Not Found', { status: 404, headers: corsHeaders });
  },

  /**
   * Cloudflare Worker Queue Consumer Handler
   * Acknowledges and archives events for telemetry / persistence
   */
  /**
   * Cron, every minute: re-check slips that failed on arrival because the bank
   * had not published the transfer yet (see retryPendingSlips).
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const r = await retryPendingSlips(env, ctx, controller.scheduledTime || Date.now());
      if (r.checked) console.log(`[cron] slip re-check: ${r.checked} checked, ${r.credited} credited`);
    } catch (err) {
      console.error('[cron] slip re-check failed:', err);
    }
    // Hourly: measure storage so a warning shows well before writes are at risk.
    try {
      const t = new Date(controller.scheduledTime || Date.now());
      if (t.getUTCMinutes() === 0) {
        const st = await state(env).storageStats(Number((env as any).STORAGE_LIMIT_MB) || 1024);
        console.log(`[cron] storage ${(st.bytes / 1048576).toFixed(1)} MB (${st.pct}%)`, JSON.stringify(st.counts));
      }
    } catch (err) {
      console.error('[cron] storage check failed:', err);
    }
    try {
      const purged = await purgeRetiredGroups(env);
      if (purged.length) console.log(`[cron] removed retired LINE groups: ${purged.join(', ')}`);
    } catch (err) {
      console.error('[cron] retired group purge failed:', err);
    }
  },

  async queue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        // Events are already processed inline during the Webhook fetch() for sub-100ms reply speed.
        // The Queue securely archives and acks the event without double-spending replyTokens.
        message.ack();
      } catch (err) {
        console.error('[Queue Consumer] Error acknowledging message:', message.id, err);
        message.ack();
      }
    }
  },
};

// Re-export the Durable Object class so Wrangler registers it as a DO entrypoint.
// A single instance (`rocket-global-state`) owns every read/write of live business
// state, making LINE OA <-> Admin Console updates immediately visible worldwide
// instead of inheriting Workers KV's up-to-60s cross-region propagation delay.
export { RocketStateDO };
