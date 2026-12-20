// Credits that must reach the account a slip or a console screen was read
// for, the directory as the ledger's evidence, closing a round only when no
// stake is left, results corrected only from a consistent record, both
// players of a result proved, one reading of a split player, exact satang on
// every input, and test commands with no built-in recipient (Codex audit
// Round 45: R44-01 to R44-12).
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store. LINE and the Apps Script mirror are a recording fetch stub; the slip
// scanner is replaced by a stub that answers what each case sets. Every
// player here is made up. Run with Node 22.13+ from cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';


const scannerPath = path.resolve('src/slipScanner.ts');
const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export * from './src/queueHandler.ts';`,
    resolveDir: process.cwd(),
  },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
  plugins: [{
    name: 'scan-stub',
    setup(b) {
      b.onResolve({ filter: /slipScanner\.js$/ }, () => ({ path: 'scan-stub', namespace: 'scan-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'scan-stub' }, () => ({
        contents: `export * from ${JSON.stringify(scannerPath)}; export const scanSlipImage = (...a) => globalThis.__scan(...a);`,
        resolveDir: process.cwd(), loader: 'ts',
      }));
    },
  }],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const Q = mod.exports;
const { default: worker, RocketStateDO, processLineEvent, getOrCreatePlayerProfile, ledger, storedProfileOf, getPlayersList } = Q;

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 400) : '')); }
};
const logLine = console.log;
console.warn = () => {}; console.error = () => {};
console.log = (...a) => { if (typeof a[0] === 'string' && (a[0].startsWith('[RocketStateDO]') || a[0].startsWith('[Worker]'))) return; logLine(...a); };
const attempt = async (fn) => { try { return await fn(); } catch (e) { return { threw: String(e?.message || e) }; } };

let outbound = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (_) { body = init.body; }
  outbound.push({ url: u, body });
  if (u.includes('api.line.me/v2/bot/profile/')) return new Response(JSON.stringify({ displayName: 'Line Name' }), { status: 200 });
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const lineText = () => JSON.stringify(outbound.filter(o => o.url.includes('api.line.me/v2/bot/message')).map(o => o.body));
let scanAnswer = null;
globalThis.__scan = async () => (typeof scanAnswer === 'function' ? scanAnswer() : scanAnswer);

function fresh() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(query, ...args) {
    if (query.includes('CREATE TABLE')) return db.exec(query);
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
  } };
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); }, storage: { sql, setAlarm() {}, transactionSync: fn => fn() } };
  const kvMap = new Map();
  const kv = {
    list: async ({ prefix = '' } = {}) => ({ keys: [...kvMap.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }),
    put: async (k, v) => { kvMap.set(k, v); }, get: async (k) => kvMap.has(k) ? kvMap.get(k) : null, delete: async (k) => { kvMap.delete(k); },
  };
  const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789', LINE_CHANNEL_ACCESS_TOKEN: 'token' };
  const state = new RocketStateDO(ctx, env);
  env.ROCKET_STATE = { getByName: () => state };
  async function rpc(functionName, args = []) {
    args = await shownAccount(functionName, args || [], rpc);
    const response = await worker.fetch(new Request('https://test.invalid/api/run', {
      method: 'POST', headers: { 'x-admin-key': 'super', 'Content-Type': 'application/json' },
      body: JSON.stringify({ functionName, args }),
    }), env, ctx);
    const json = await response.json();
    return json.data ?? json;
  }
  const settle = async () => { while (pending.length) await pending.shift(); };
  const profile = async id => { const raw = await state.get('USER_' + id); try { return raw ? JSON.parse(raw) : null; } catch (_) { return raw; } };
  const order = async no => { const raw = await state.get('ORDER_' + no); return raw ? JSON.parse(raw) : null; };
  const putJson = (k, v) => state.put(k, JSON.stringify(v));
  putJson.raw = (k, v) => state.put(k, v);
  return { state, env, ctx, rpc, settle, profile, order, putJson };
}
const L = (six, fill) => 'U' + fill.repeat(26) + six;
const S = 'PL123456', T = 'PL999999';
const A = L('123456', 'b'), B = L('999999', 'c');
const rec = (short, balance, owner, extra = {}) => ({ shortId: short, lineUserId: owner, displayName: 'P' + short.slice(-2), balance, registeredAt: 1000, ...extra });
async function pair(putJson, short, line, balance, extra = {}) {
  await putJson('USER_' + short, rec(short, balance, line, extra));
  await putJson('USER_' + line, rec(short, balance, line, extra));
  await putJson.raw('RAW_LINE_' + short, line);
}
const row = (short, line, balance, extra = {}) => ({ id: short, shortId: short, lineUserId: line, displayName: 'P' + short.slice(-2), name: 'P' + short.slice(-2), balance, ...extra });
const dm = (userId, text) => ({ type: 'message', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'user', userId }, message: { type: 'text', id: 'm1', text } });
const img = (userId) => ({ type: 'message', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'user', userId }, message: { type: 'image', id: 'img-' + Math.random().toString(36).slice(2) } });
const slipOk = (account = '0000001111', name = 'Slip Name') => ({ ok: true, refCode: 'REF' + Math.random().toString(36).slice(2, 10).toUpperCase(), amount: 100, sender: { bank: 'KBANK', account, name } });
const BANK_TEXT = 'กสิกร 012-3-45678-9 สมชาย ใจดี';
const matchedOrder = (no, extra = {}) => ({
  orderNumber: no, side: 'low', amount: 100, status: 'matched', rangeMin: 200, rangeMax: 300, createdAt: 1, matchedAt: 2,
  creatorId: S, creatorLineUserId: A, creatorName: 'A', matcherId: T, matcherLineUserId: B, matcherName: 'B', ...extra,
});
const settleSpec = (finalSeconds) => ({ finalSeconds, tMin: 200, tMax: 300, commissionRate: 0.1 });
const refundOp = (no) => ({ orders: [{ orderNumber: no, refund: true }], lists: [{ key: 'PENDING_ORDERS_LIST', op: 'remove', orderNumber: no }, { key: 'MATCHED_ORDERS_LIST', op: 'remove', orderNumber: no }] });
const satang = (n) => Math.round(Number(n) * 100);
const txList = async (state) => { try { return JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]'); } catch (_) { return []; } };
const retryable = { ok: false, retryable: true, escalate: true, message: 'รอธนาคาร', detail: 'bank has not published it yet' };
const DAY = 86_400_000;
// Settled after the fixture players registered (rec: registeredAt 1000).
const SETTLED_AT = 5000;
const escalatedSlip = async (state) => (await txList(state)).find(t => t.status === 'escalated' && t.type === 'deposit');
async function stripRef(state, id) {
  const list = await txList(state);
  for (const t of list) if (t.id === id) delete t.accountRef;
  await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
}
async function reopen(env, ctx, rpc, settle, short) {
  const del = await rpc('adminDeletePlayer', [short]);
  const again = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  await settle();
  return { del: del.success === true, again };
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-01 · A SLIP QUEUED WITHOUT ITS ACCOUNT IS NOT RE-CHECKED ONTO A NEW ONE');
{
  const { state, env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = retryable;
  await processLineEvent(img(A), env, ctx);
  await settle();
  const tx = await escalatedSlip(state);
  await stripRef(state, tx?.id);
  const re = await reopen(env, ctx, rpc, settle, first.shortId);
  scanAnswer = slipOk();
  const r = await attempt(() => Q.retryPendingSlips(env, ctx, Date.now() + DAY));
  await settle();
  scanAnswer = null;
  check('setup: a held slip from before the account check, then the account reopened', Boolean(tx) && re.del && re.again?.shortId, JSON.stringify({ tx: tx?.id, re }));
  check('the re-check does not credit the reopened account (0)', (await profile(A))?.balance === 0 && !(r.credited > 0), JSON.stringify({ r, a: await profile(A) }));
}
{
  const { state, env, ctx, settle, profile } = fresh();
  await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = retryable;
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = slipOk();
  const r = await attempt(() => Q.retryPendingSlips(env, ctx, Date.now() + DAY));
  await settle();
  scanAnswer = null;
  check('control: a held slip carrying its account is credited to that account (100)', r.credited === 1 && (await profile(A))?.balance === 100, JSON.stringify({ r, a: await profile(A), tx: await escalatedSlip(state) }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-02 · AN APPROVAL OR A CONSOLE EDIT READ FOR AN OLD ACCOUNT DOES NOT LAND ON A NEW ONE');
{
  const { state, env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = async () => { await reopen(env, ctx, rpc, settle, first.shortId); return slipOk(); };
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const tx = await escalatedSlip(state);
  const ok = await rpc('adminApproveTransaction', [tx?.id]);
  check('approving the slip held while the account was reopened: refused, 0', Boolean(tx) && ok.success === false && (await profile(A))?.balance === 0, JSON.stringify({ ok, a: (await profile(A))?.balance }));
}
for (const typed of [false, true]) {
  // An entry kept from before held slips recorded their account, made
  // before the account was deleted and opened again.
  const { state, env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = typed ? { ok: false, escalate: true, message: 'อ่านไม่ได้', detail: 'unreadable' } : retryable;
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const tx = await escalatedSlip(state);
  await stripRef(state, tx?.id);
  if (!typed) {
    const list = await txList(state);
    for (const t of list) if (t.id === tx?.id) { t.requestedAmount = 100; t.slipRef = 'REFOLD0001'; }
    await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
  }
  await new Promise((r) => setTimeout(r, 5));
  await reopen(env, ctx, rpc, settle, first.shortId);
  const ok = await rpc('adminApproveTransaction', typed ? [tx?.id, 100, 'REFTYPED0001'] : [tx?.id]);
  check(`approving an older entry with no account record${typed ? ', amount typed' : ''}, made before the reopen: refused, 0`, Boolean(tx) && ok.success === false && (await profile(A))?.balance === 0, JSON.stringify({ ok, a: (await profile(A))?.balance }));
}
{
  const { env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  const seen = (await getPlayersList(env)).find(p => p.shortId === first.shortId);
  const ref = { accountId: seen?.accountId || '', registeredAt: seen?.registeredAt || 0 };
  await reopen(env, ctx, rpc, settle, first.shortId);
  const bal = await rpc('adminSetPlayerBalance', [first.shortId, 100, '', 0, ref]);
  const bank = await rpc('adminSetPlayerBank', [first.shortId, 'กสิกรไทย', '0123456789', 'X', ref]);
  const now = await profile(A);
  check('setup: the console row carries the account it shows', Boolean(seen?.accountId), JSON.stringify(seen));
  check('a balance edit from a screen of the old account: refused, 0', bal.success === false && now?.balance === 0, JSON.stringify({ bal, b: now?.balance }));
  check('a bank edit from a screen of the old account: refused', bank.success === false && !now?.accountNumber, JSON.stringify({ bank, n: now?.accountNumber }));
}
{
  const { env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  const cur = (await getPlayersList(env)).find(p => p.shortId === first.shortId);
  const ok = await rpc('adminSetPlayerBalance', [first.shortId, 100, '', 0, { accountId: cur?.accountId || '', registeredAt: cur?.registeredAt || 0 }]);
  check('control: the same edit from a current screen lands (100)', ok.success === true && (await profile(A))?.balance === 100, JSON.stringify(ok));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-03 · THE LEDGER DOES NOT RESTORE A PLAYER FROM DIRECTORY ROWS THAT DISAGREE');
for (const rows of [[50, 888], [888, 50]]) {
  const { env, state, putJson } = fresh();
  await putJson('PLAYERS_LIST', rows.map(b => row(S, A, b)));
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  check(`rows of S/A at ${rows.join(' and ')}, no records: +10 refused, nothing restored`, r.ok === false && (await state.get('USER_' + S)) === null, JSON.stringify({ ok: r.ok, reason: r.reason }));
}
{
  const { env, profile, putJson } = fresh();
  await putJson('PLAYERS_LIST', [row(S, A, 50)]);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  const p = await profile(S);
  check('one row at 50 is restored to 60, as a new opening with an accountId', r.ok === true && p?.balance === 60 && typeof p?.accountId === 'string' && p.accountId.length > 0, JSON.stringify({ r: r.reason, p }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-04 · CLOSING THE ROUND IS NOT A SUCCESS WHILE A STAKE IS STILL HELD');
const closeCases = [
  ['the in-flight list cannot be read', async (state, putJson) => { await putJson('ORDER_9100', matchedOrder('9100')); await state.put('IN_FLIGHT_ROUNDS', '[{"roundId":"R1"'); }],
  ['a parked order with no number', async (state, putJson) => { await putJson('ORDER_9101', matchedOrder('9101')); await putJson('IN_FLIGHT_ROUNDS', [{ roundId: 'R1', name: 'R1', matchedOrders: [{ ...matchedOrder('9101'), orderNumber: undefined }] }]); }],
  ['an index entry with no number', async (state, putJson) => { await putJson('ORDER_9102', matchedOrder('9102')); await putJson('MATCHED_ORDERS_LIST', [{ ...matchedOrder('9102'), orderNumber: undefined }]); }],
  ['a refunding order outside every list', async (state, putJson) => { await putJson('ORDER_9103', matchedOrder('9103', { status: 'refunding' })); }],
];
for (const [label, setup] of closeCases) {
  const { state, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await setup(state, putJson);
  const r1 = await rpc('adminCloseRound', []);
  const r2 = await rpc('adminCloseRound', []);
  check(`${label}: the close is reported as not finished, both times, 0/0 untouched`, r1.success !== true && r2.success !== true && (await profile(S))?.balance === 0, JSON.stringify({ r1: r1.error || r1.success, r2: r2.success }));
}
{
  const { state, rpc, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_9104', matchedOrder('9104'));
  await putJson('IN_FLIGHT_ROUNDS', [{ roundId: 'R1', name: 'R1', matchedOrders: [{ ...matchedOrder('9104'), orderNumber: undefined }] }]);
  await rpc('adminCloseRound', []);
  const left = JSON.parse(await state.get('IN_FLIGHT_ROUNDS') || '[]');
  check('a parked round with an unnumbered order stays parked', Array.isArray(left) && left.some(x => x.roundId === 'R1'), JSON.stringify(left));
}
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_9105', matchedOrder('9105'));
  await putJson('MATCHED_ORDERS_LIST', [matchedOrder('9105')]);
  const r = await rpc('adminCloseRound', []);
  check('control: a listed matched order is refunded (100/100) and the close succeeds', r.success === true && (await profile(S))?.balance === 100 && (await profile(T))?.balance === 100, JSON.stringify(r));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-05 · AN OLD INDEX ENTRY DOES NOT CANCEL A NEWER ORDER OF THE SAME NUMBER');
{
  const { rpc, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('MATCHED_ORDERS_LIST', [matchedOrder('9200', { createdAt: 1 })]);
  await putJson('ORDER_9200', matchedOrder('9200', { createdAt: 3 }));
  const r = await rpc('adminCloseRound', []);
  check('the order on record (made at 3) is not refunded from the entry made at 1', (await order('9200'))?.status === 'matched' && (await profile(S))?.balance === 0 && r.success !== true, JSON.stringify({ r: r.error || r.success, st: (await order('9200'))?.status }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-06 · A CORRECTION STARTS FROM A RECORD THAT AGREES WITH ITSELF');
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 190); await pair(putJson, T, B, 0);
  await putJson('ORDER_9300', matchedOrder('9300', { status: 'settled', settledAt: SETTLED_AT, winnerSide: 'low', payout: 120, commission: 'bad', finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '9300', resettle: settleSpec(400) }] });
  check('a fee that reads "bad": the correction is refused, 190/0', r.ok === false && (await profile(S))?.balance === 190 && (await profile(T))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 100); await pair(putJson, T, B, 100);
  await putJson('ORDER_9301', matchedOrder('9301', { status: 'settled', settledAt: SETTLED_AT, winnerSide: 'draw', payout: 190, commission: 10, finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '9301', resettle: settleSpec(400) }] });
  check('a "draw" at 100 s with a payout of 190: refused, 100/100', r.ok === false && (await profile(S))?.balance === 100 && (await profile(T))?.balance === 100, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 190); await pair(putJson, T, B, 0);
  await putJson('ORDER_9302', matchedOrder('9302', { status: 'settled', settledAt: SETTLED_AT, winnerSide: 'low', payout: 190, finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '9302', resettle: settleSpec(400) }] });
  check('control: an old record with no fee field and payout 190 corrects to 0/190', r.ok === true && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 190, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 100); await pair(putJson, T, B, 100);
  await putJson('ORDER_9303', matchedOrder('9303', { status: 'settled', settledAt: SETTLED_AT, winnerSide: 'draw', payout: 0, commission: 0, finalTime: 250, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '9303', resettle: settleSpec(400) }] });
  check('control: a real draw at 250 s corrects to 0/190', r.ok === true && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 190, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-07 · A RESULT IS PAID ONLY WHEN THE LOSING PLAYER IS PROVED TOO');
{
  const { env, profile, putJson } = fresh();
  const C = L('888888', 'e');
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0); await pair(putJson, 'PL888888', C, 0);
  await putJson('ORDER_9400', matchedOrder('9400', { matcherId: T, matcherLineUserId: C }));
  const r = await ledger(env, { orders: [{ orderNumber: '9400', settle: settleSpec(100) }] });
  check('the loser named as T but by another player\'s LINE id: settle refused, 0', r.ok === false && (await profile(S))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_9401', matchedOrder('9401', { matcherId: 'PL777777', matcherLineUserId: undefined }));
  const r = await ledger(env, { orders: [{ orderNumber: '9401', settle: settleSpec(100) }] });
  check('the loser named only by a short id with no player: settle refused, 0', r.ok === false && (await profile(S))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-08 · THE LIST, A READ AND THE LEDGER TAKE A SPLIT PLAYER THE SAME WAY');
{
  const { env, putJson } = fresh();
  await putJson('USER_' + A, rec(S, 0, A, { updatedAt: 1 }));
  await putJson('USER_' + S, rec(S, 888, A, { updatedAt: 9000 }));
  await putJson.raw('RAW_LINE_' + S, A);
  await putJson('PLAYERS_LIST', [row(S, A, 0)]);
  const view = await Q.getPlayersView(env);
  const listed = view.players.find(p => p.shortId === S);
  const read = await storedProfileOf(env, S, A);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 0.01 }] });
  const before = r.ok ? satang(r.balances[0].after) - 1 : null;
  const agree = r.ok
    ? listed && satang(listed.balance) === before && read && satang(read.balance) === before
    : !listed && view.held.some(h => h.id === S || h.id === A) && read === null;
  check('USER_A at 0, USER_S at 888: the list, the read and the ledger agree (or all hold it)', agree, JSON.stringify({ ledger: r.ok ? r.balances[0] : r.reason, listed: listed?.balance, read: read?.balance, held: view.held }));
}
{
  const { env, putJson } = fresh();
  await putJson('USER_' + A, rec(S, 100, A));
  await putJson('USER_' + S, rec(S, 50, S));
  const view = await Q.getPlayersView(env);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 1 }] });
  check('no directory, USER_S a hand-made player of its own: A/S is not listed as an account', !view.players.some(p => p.shortId === S && p.lineUserId === A) && r.ok === false, JSON.stringify({ players: view.players.map(p => [p.shortId, p.lineUserId, p.balance]), held: view.held, ledger: r.reason }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-09 · THE LIST SHOWS THE PAYOUT NUMBER THE LEDGER READS');
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 0, { bankName: 'กสิกรไทย', bankAccount: '0000009999', accountName: 'Old' });
  await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 0.01 }] });
  const p = (await getPlayersList(env)).find(x => x.shortId === S);
  check('a number kept only in bankAccount is still listed after a credit', p?.bankAccount === '0000009999', JSON.stringify(p));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 0, { bankName: 'กสิกรไทย', accountNumber: '0000001111', bankAccount: '0000009999', accountName: 'Old' });
  const view = await Q.getPlayersView(env);
  check('two different numbers on one record: held, not listed with either', !view.players.some(x => x.shortId === S) && view.held.some(h => h.id === S || h.id === A), JSON.stringify({ players: view.players.map(p => [p.shortId, p.bankAccount]), held: view.held }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-10 · AMOUNTS FINER THAN A SATANG ARE REFUSED, NOT ROUNDED');
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const r = await rpc('adminSetPlayerBalance', [S, 1.005, '', 0]);
  check('a console set of 1.005: refused, 0 kept', r.success !== true && (await profile(S))?.balance === 0, JSON.stringify({ r, b: (await profile(S))?.balance }));
}
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const ok = await rpc('adminSetPlayerBalance', [S, 1.05, '', 0]);
  check('control: a console set of 1.05 lands', ok.success === true && (await profile(S))?.balance === 1.05, JSON.stringify(ok));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 10);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: -0.005 }] });
  check('a delta of -0.005: refused, 10 kept', r.ok === false && (await profile(S))?.balance === 10, JSON.stringify({ r: r.reason, b: (await profile(S))?.balance }));
}
{
  const { env, state, putJson } = fresh();
  await pair(putJson, S, A, '9000000000000.003');
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 0.01 }] });
  check('a stored "9000000000000.003": unreadable, +0.01 refused', r.ok === false && JSON.parse(await state.get('USER_' + S)).balance === '9000000000000.003', JSON.stringify({ r: r.reason }));
}
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, -1e-10);
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('a stored -1e-10: the delete dry run is refused', dry.ok === false, JSON.stringify(dry));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-11 · AN ORDER WRITTEN TWO WAYS, OR AN ODD INDEX ENTRY, STOPS A DELETE');
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await state.put('ORDER_9500', `{"orderNumber":"9500","amount":100,"creatorId":"${S}","status":"matched","status":"settled"}`);
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('status written as matched then settled: refused', dry.ok === false, JSON.stringify(dry));
}
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('MATCHED_ORDERS_LIST', [{ orderNumber: '9501', status: 'matched', amount: 100, creatorId: [S] }]);
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('a matched index entry whose creatorId is [S]: refused', dry.ok === false, JSON.stringify(dry));
}
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_9502', { orderNumber: '9502', status: 'settled', amount: 100, creatorId: S });
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('control: a settled order of S does not block', dry.ok === true, JSON.stringify(dry));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR44-12 · TEST COMMANDS HAVE NO BUILT-IN LINE RECIPIENT');
{
  // Read from the source, not called: on an older tree the call would run
  // against the real person's id built into it.
  const src = readFileSync('src/index.ts', 'utf8');
  const builtIn = src.match(/args\[\d\]\s*\|\|\s*'U[0-9a-f]{32}'/g) || [];
  check('no command falls back to a LINE id written into the code', builtIn.length === 0, builtIn.join(', '));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Every caller sends the account it was looking at (Round 50, R46-04 rest),
// as the console does from its player list. A call here that leaves it out
// acts like a console that has just loaded the list; a call that sends one,
// old or current, is passed on unchanged.
async function shownAccount(functionName, args, send) {
  const at = { adminSetPlayerBalance: 4, adminSetPlayerBank: 4, adminUpdatePlayerName: 2, adminDeletePlayer: 1 }[functionName];
  if (at === undefined || args.length > at) return args;
  const r = await send('getDashboardData', []);
  const d = [r, r?.body, r?.data, r?.body?.data, r?.data?.data].find((x) => x && Array.isArray(x.players)) || {};
  const p = [...(d.players || []), ...(d.playersHeld || [])].find((x) => x && [x.id, x.shortId, x.lineUserId].includes(args[0]));
  const out = [...args];
  while (out.length < at) out.push(undefined);
  out[at] = { accountId: p?.accountId || '', registeredAt: p?.registeredAt || 0 };
  return out;
}
