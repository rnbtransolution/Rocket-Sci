// Late profile writes, deletes with debt or odd order records, refunds and
// settlements decided from the stored order, oversized balances, the
// no-ledger save, owner review, LINE replies and directory reads (Codex
// audit Round 41: R40-01 to R40-13).
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store; LINE and the Apps Script mirror are a recording fetch stub. Run with
// Node 22.13+ from cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export {processLineEvent, getOrCreatePlayerProfile, ledger, savePlayerProfile, storedProfileOf, getPlayersList, refundOrderOnce} from './src/queueHandler.ts';`,
    resolveDir: process.cwd(),
  },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { default: worker, RocketStateDO, processLineEvent, getOrCreatePlayerProfile, ledger, savePlayerProfile, storedProfileOf, getPlayersList, refundOrderOnce } = mod.exports;

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 400) : '')); }
};
const logLine = console.log;
console.warn = () => {}; console.error = () => {};
console.log = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('[RocketStateDO]')) return; logLine(...a); };

// Outbound calls (LINE, Apps Script) are recorded, never sent. A LINE profile
// lookup can be held back to arrive late.
let outbound = [];
let profileGate = null;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (_) { body = init.body; }
  outbound.push({ url: u, body });
  if (u.includes('api.line.me/v2/bot/profile/')) {
    if (profileGate) await profileGate.wait;
    return new Response(JSON.stringify({ displayName: 'Updated' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const lineText = () => JSON.stringify(outbound.filter(o => o.url.includes('api.line.me/v2/bot/message')).map(o => o.body));

function fresh({ noLedger = false, kvSeed = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(query, ...args) {
    if (query.includes('CREATE TABLE')) return db.exec(query);
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
  } };
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); }, storage: { sql, setAlarm() {}, transactionSync: fn => fn() } };
  const kvMap = new Map(Object.entries(kvSeed));
  const kv = {
    list: async ({ prefix = '' } = {}) => ({ keys: [...kvMap.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }),
    put: async (k, v) => { kvMap.set(k, v); }, get: async (k) => kvMap.has(k) ? kvMap.get(k) : null, delete: async (k) => { kvMap.delete(k); },
  };
  const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789', LINE_CHANNEL_ACCESS_TOKEN: 'token' };
  const state = new RocketStateDO(ctx, env);
  if (!noLedger) env.ROCKET_STATE = { getByName: () => state };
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
  const profile = async id => { const raw = await state.get('USER_' + id); return raw ? JSON.parse(raw) : null; };
  const order = async no => { const raw = await state.get('ORDER_' + no); return raw ? JSON.parse(raw) : null; };
  const putJson = (k, v) => state.put(k, JSON.stringify(v));
  putJson.raw = (k, v) => state.put(k, v);
  return { state, env, ctx, rpc, settle, profile, order, putJson, kvMap };
}
const L = (six, fill) => 'U' + fill.repeat(26) + six;
const S = 'PL123456', T = 'PL999999';
const A = L('123456', 'b'), B = L('999999', 'c');
const rec = (short, balance, owner, extra = {}) => ({ shortId: short, lineUserId: owner, displayName: 'P' + short.slice(-2), balance, registeredAt: 1000, ...extra });
// Settled after the fixture players registered (rec: registeredAt 1000): a
// correction checks the accounts are the ones settled with (R46-01).
const SETTLED_AT = 5000;
async function pair(putJson, short, line, balance, extra = {}) {
  await putJson('USER_' + short, rec(short, balance, line, extra));
  await putJson('USER_' + line, rec(short, balance, line, extra));
  await putJson.raw('RAW_LINE_' + short, line);
}
const dm = (userId, text) => ({ type: 'message', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'user', userId }, message: { type: 'text', id: 'm1', text } });
const BANK_TEXT = 'กสิกร 012-3-45678-9 สมชาย ใจดี';
const matchedOrder = (no, extra = {}) => ({
  orderNumber: no, side: 'low', amount: 100, status: 'matched', rangeMin: 200, rangeMax: 300, createdAt: 1, matchedAt: 2,
  creatorId: S, creatorLineUserId: A, creatorName: 'A', matcherId: T, matcherLineUserId: B, matcherName: 'B', ...extra,
});

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-01 · A LATE LINE SAVE DOES NOT BRING BACK A DELETED PLAYER');
{
  const { state, env, ctx, rpc, settle, profile, putJson } = fresh();
  await pair(putJson, S, A, 500);
  let interjected = null;
  const interject = async () => {
    if (interjected) return;
    const zero = await ledger(env, { balances: [{ shortId: S, lineUserId: A, set: 0 }] });
    const del = await rpc('adminDeletePlayer', [S]);
    interjected = { zero: zero.ok, del: del.success, gone: (await state.get('USER_' + A)) === null };
  };
  for (const m of ['saveProfile', 'editPlayer']) {
    const orig = state[m].bind(state);
    state[m] = async (...a) => { await interject(); return orig(...a); };
  }
  outbound = [];
  await processLineEvent(dm(A, BANK_TEXT), env, ctx);
  await settle();
  check('setup: the zero and the delete both landed before the save ran', interjected?.zero && interjected?.del && interjected?.gone, JSON.stringify(interjected));
  check('the LINE save is refused: USER_' + A.slice(0, 6) + '… and USER_' + S + ' stay deleted', (await profile(A)) === null && (await profile(S)) === null, JSON.stringify(await profile(A)));
  check('the player is not told the account was saved', !lineText().includes('บันทึกบัญชีรับเงินแล้ว'), lineText().slice(0, 300));
}
{
  const { env, ctx, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 500, { bankName: 'กสิกรไทย', accountNumber: '0123456789' });
  const snapshot = await profile(A);
  await ledger(env, { balances: [{ shortId: S, lineUserId: A, set: 0 }] });
  const del = await rpc('adminDeletePlayer', [S]);
  const r = await savePlayerProfile({ ...snapshot, displayName: 'Late' }, env, ctx);
  check('savePlayerProfile with a copy read before the delete: refused, nothing re-created', del.success === true && r === false && (await profile(A)) === null && (await profile(S)) === null, JSON.stringify({ del, r, a: await profile(A) }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-02 · A LATE NAME OR A STALE COPY DOES NOT UNDO A NEWER PAYOUT ACCOUNT');
{
  const { env, ctx, rpc, settle, profile } = fresh();
  const C = L('777777', 'd');
  let release; profileGate = { wait: new Promise(r => { release = r; }) };
  const created = await getOrCreatePlayerProfile(C, env, ctx);
  const set = await rpc('adminSetPlayerBank', [created.shortId, 'กสิกรไทย', '0123456789', 'Owner']);
  const before = await profile(C);
  release(); profileGate = null;
  await settle();
  const after = await profile(C);
  check('setup: the console edit landed while the name lookup was out', set.success === true && before.accountNumber === '0123456789', JSON.stringify(set));
  check('the late LINE name lands and the new account is kept', after.displayName === 'Updated' && after.accountNumber === '0123456789' && (await profile(created.shortId))?.accountNumber === '0123456789', JSON.stringify(after));
}
{
  const { env, ctx, rpc, settle, profile } = fresh();
  const C = L('777778', 'd');
  let release; profileGate = { wait: new Promise(r => { release = r; }) };
  const created = await getOrCreatePlayerProfile(C, env, ctx);
  const renamed = await rpc('adminUpdatePlayerName', [created.shortId, 'Console Name']);
  release(); profileGate = null;
  await settle();
  check('a late LINE name does not replace a name the console set meanwhile', renamed.success === true && (await profile(C))?.displayName === 'Console Name', JSON.stringify(await profile(C)));
}
{
  const { env, ctx, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 500, { bankName: 'กสิกรไทย', accountNumber: '0000001111', accountName: 'Old' });
  const stale = await profile(A);
  const set = await rpc('adminSetPlayerBank', [S, 'กสิกรไทย', '0000002222', 'New']);
  await savePlayerProfile({ ...stale, displayName: 'Renamed' }, env, ctx);
  const now = await profile(A);
  check('a full save of a copy read before the bank change keeps the newer account', set.success === true && now.accountNumber === '0000002222' && (await profile(S))?.accountNumber === '0000002222', JSON.stringify(now));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-03 · A PLAYER WHO OWES IS NOT DELETED');
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, -140);
  const del = await rpc('adminDeletePlayer', [S]);
  check('delete of a player at -140: refused, both records kept', del.success === false && (await profile(S))?.balance === -140 && (await profile(A)) !== null, JSON.stringify(del));
}
{
  const { env, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 50);
  await pair(putJson, T, B, 50);
  await putJson('ORDER_7100', matchedOrder('7100', { settledAt: SETTLED_AT, status: 'settled', winnerSide: 'low', payout: 190, commission: 10, finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const fix = await ledger(env, { orders: [{ orderNumber: '7100', resettle: { finalSeconds: 400, tMin: 200, tMax: 300, commissionRate: 0.1 } }] });
  const del = await rpc('adminDeletePlayer', [S]);
  check('after a correction leaves A at -140, the delete is refused', fix.ok === true && (await profile(S))?.balance === -140 && del.success === false && (await profile(A)) !== null, JSON.stringify({ fix: fix.reason, del }));
}
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const del = await rpc('adminDeletePlayer', [S]);
  check('control: a player at 0 with nothing open is still deleted', del.success === true && (await profile(S)) === null && (await profile(A)) === null, JSON.stringify(del));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-04 · A REFUND IS REFUSED WHEN THE STAKE OR WHO STAKED CANNOT BE PROVED');
const refundOp = (no) => ({ orders: [{ orderNumber: no, refund: true }], lists: [{ key: 'PENDING_ORDERS_LIST', op: 'remove', orderNumber: no }, { key: 'MATCHED_ORDERS_LIST', op: 'remove', orderNumber: no }] });
{
  const { env, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  await putJson('ORDER_7200', matchedOrder('7200', { amount: 'oops' }));
  const r = await ledger(env, refundOp('7200'));
  check('a matched order whose amount reads "oops": refused, still matched, 500/500', r.ok === false && (await order('7200'))?.status === 'matched' && (await profile(S))?.balance === 500 && (await profile(T))?.balance === 500, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  await putJson('ORDER_7201', matchedOrder('7201', { status: 'refunding', matcherId: undefined, matcherLineUserId: undefined, matcherName: undefined }));
  const r = await ledger(env, refundOp('7201'));
  check('a refunding order that was matched (matchedAt) but names no matcher: refused, 500/500', r.ok === false && (await order('7201'))?.status === 'refunding' && (await profile(S))?.balance === 500, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  await putJson('ORDER_7202', matchedOrder('7202', { status: 'pending_match', matchedAt: undefined }));
  const r = await ledger(env, refundOp('7202'));
  check('an open order that still names a matcher: refused, 500/500', r.ok === false && (await order('7202'))?.status === 'pending_match' && (await profile(S))?.balance === 500 && (await profile(T))?.balance === 500, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  await putJson('ORDER_7203', matchedOrder('7203', { status: 'pending_match', matchedAt: undefined, matcherId: undefined, matcherLineUserId: undefined, matcherName: undefined }));
  const r = await ledger(env, refundOp('7203'));
  check('control: an open order with no matcher refunds the creator only (600/500)', r.ok === true && (await order('7203'))?.status === 'cancelled' && (await profile(S))?.balance === 600 && (await profile(T))?.balance === 500, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  await putJson('ORDER_7204', matchedOrder('7204', { amount: 'oops' }));
  const r = await ledger(env, { orders: [{ orderNumber: '7204', settle: { finalSeconds: 100, tMin: 200, tMax: 300, commissionRate: 0.1 } }] });
  check('a settle of an order whose amount reads "oops": refused, 500/500', r.ok === false && (await profile(S))?.balance === 500, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-05 · AN ORDER THAT NAMES ITS PLAYERS ONLY BY LINE ID SETTLES');
const lineOnly = { creatorId: undefined, matcherId: undefined };
{
  const { env, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  await putJson('ORDER_7300', matchedOrder('7300', lineOnly));
  const r = await ledger(env, { orders: [{ orderNumber: '7300', settle: { finalSeconds: 100, tMin: 200, tMax: 300, commissionRate: 0.1 } }] });
  check('low wins: the creator, named by LINE id, is paid 190 (690/500)', r.ok === true && (await order('7300'))?.status === 'settled' && (await profile(S))?.balance === 690 && (await profile(T))?.balance === 500, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 690); await pair(putJson, T, B, 500);
  await putJson('ORDER_7301', matchedOrder('7301', { settledAt: SETTLED_AT, ...lineOnly, status: 'settled', winnerSide: 'low', payout: 190, commission: 10, finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '7301', resettle: { finalSeconds: 400, tMin: 200, tMax: 300, commissionRate: 0.1 } }] });
  check('a correction from low to high: 190 back from the creator, 190 to the matcher (500/690)', r.ok === true && (await profile(S))?.balance === 500 && (await profile(T))?.balance === 690, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 600); await pair(putJson, T, B, 600);
  await putJson('ORDER_7302', matchedOrder('7302', { settledAt: SETTLED_AT, ...lineOnly, status: 'settled', winnerSide: 'draw', payout: 0, commission: 0, finalTime: 250, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '7302', resettle: { finalSeconds: 400, tMin: 200, tMax: 300, commissionRate: 0.1 } }] });
  check('a correction from a draw to high: 500/690', r.ok === true && (await profile(S))?.balance === 500 && (await profile(T))?.balance === 690, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, L('999999', 'e'), 500);
  await putJson('ORDER_7303', matchedOrder('7303', { matcherLineUserId: B }));
  const r = await ledger(env, { orders: [{ orderNumber: '7303', settle: { finalSeconds: 400, tMin: 200, tMax: 300, commissionRate: 0.1 } }] });
  check('a winner whose short id and LINE id name different players is refused', r.ok === false && (await profile(T))?.balance === 500, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-06 · A BALANCE TOO LARGE TO HOLD EXACTLY IS UNREADABLE');
for (const digits of [400, 308]) {
  const { env, state, putJson } = fresh();
  const big = '9'.repeat(digits);
  await pair(putJson, S, A, big);
  const raw = await state.get('USER_' + S);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  check(`a +10 on a ${digits}-digit balance: refused, record kept as it was`, r.ok === false && (await state.get('USER_' + S)) === raw, JSON.stringify(r).slice(0, 200));
}
{
  const { rpc, state, putJson } = fresh();
  await pair(putJson, S, A, '9'.repeat(400));
  const del = await rpc('adminDeletePlayer', [S]);
  check('delete of a player with a 400-digit balance: refused', del.success === false && (await state.get('USER_' + S)) !== null, JSON.stringify(del));
}
{
  const { env, state, putJson } = fresh();
  await pair(putJson, S, A, 9e13);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 9e13 }] });
  check('a credit that would take a balance past the exact range: refused', r.ok === false && JSON.parse(await state.get('USER_' + S)).balance === 9e13, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-07 · WITHOUT THE LEDGER STORE A PROFILE SAVE WRITES NOTHING');
{
  const seed = { ['USER_' + S]: JSON.stringify(rec(S, 777, B)) };
  const { env, ctx, kvMap } = fresh({ noLedger: true, kvSeed: seed });
  const r = await savePlayerProfile({ shortId: S, lineUserId: A, displayName: 'X', balance: 100 }, env, ctx);
  const now = JSON.parse(kvMap.get('USER_' + S));
  check('a save over another player\'s record: refused, owner and 777 kept', r === false && now.lineUserId === B && now.balance === 777, JSON.stringify({ r, now }));
}
{
  const { env, ctx, kvMap } = fresh({ noLedger: true });
  const r = await savePlayerProfile({ shortId: S, lineUserId: A, displayName: 'X', balance: 100 }, env, ctx);
  check('a save of a new player: refused, no key written', r === false && kvMap.size === 0, JSON.stringify([...kvMap.keys()]));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-08 · A DELETE FINDS ORDERS HOWEVER THE RECORD IS WRITTEN');
{
  const { rpc, state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const o = { orderNumber: '7400', side: 'low', amount: 100, status: 'pending_match', creatorId: S, createdAt: 1 };
  await state.put('ORDER_7400', JSON.stringify(o).replace(S, 'PL\\u003123456'));
  const del = await rpc('adminDeletePlayer', [S]);
  check('an open order naming S only through a JSON escape: delete refused', del.success === false && (await state.get('USER_' + S)) !== null, JSON.stringify(del));
}
{
  const { rpc, state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_7401', [{ orderNumber: '7401', side: 'low', amount: 100, status: 'pending_match', creatorId: S, createdAt: 1 }]);
  const del = await rpc('adminDeletePlayer', [S]);
  check('an order record stored as a list that names S: delete refused', del.success === false && (await state.get('USER_' + S)) !== null, JSON.stringify(del));
}
{
  const { rpc, state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const o = { orderNumber: '7402', side: 'low', amount: 100, status: 'pending_match', creatorId: S, creatorLineUserId: A, createdAt: 1 };
  await putJson('ORDER_7402', o);
  await putJson('PENDING_ORDERS_LIST', [o]);
  const del = await rpc('adminDeletePlayer', [S]);
  const raw = await state.deletePlayer(S, true);
  const res = JSON.parse(raw);
  check('one order in the index and on record is counted once', del.success === false && res.count === 1 && res.orders.length === 1, raw);
}
{
  const { rpc, state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await state.put('ORDER_7403', JSON.stringify({ orderNumber: '7403', status: 'pending_match', amount: 100, creatorId: 'PL000001', note: 'quote \\"x\\"' }));
  const del = await rpc('adminDeletePlayer', [S]);
  check('control: another player\'s open order with an escape in it does not block the delete', del.success === true, JSON.stringify(del));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-09 · A PLAYER UNDER OWNER REVIEW CANNOT BE DEBITED OR GIVEN A NEW ACCOUNT');
{
  const { env, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 500, { bankName: 'กสิกรไทย', accountNumber: '0000001111' });
  await putJson('USER_PL555555', rec('PL555555', 0, A));
  const reg = await attemptReg(env, A);
  const bank = await rpc('adminSetPlayerBank', [A, 'กสิกรไทย', '0000009999', 'X']);
  const debit = await ledger(env, { balances: [{ lineUserId: A, delta: -50 }] });
  check('setup: registration answers owner_review', /owner_review/.test(reg), reg);
  check('a payout account change for that LINE id: refused, old account kept', bank.success === false && (await profile(A))?.accountNumber === '0000001111', JSON.stringify(bank));
  check('a debit of 50 for that LINE id: refused (owner_review), 500 kept', debit.ok === false && debit.reason === 'owner_review' && (await profile(A))?.balance === 500, JSON.stringify(debit).slice(0, 200));
  const credit = await ledger(env, { balances: [{ lineUserId: A, delta: 50 }] });
  check('a credit (a refund owed) still lands: 550', credit.ok === true && (await profile(A))?.balance === 550, JSON.stringify(credit).slice(0, 200));
}
async function attemptReg(env, line) {
  try { await getOrCreatePlayerProfile(line, env); return 'registered'; } catch (e) { return String(e?.message || e); }
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-10 · A FAILED PAYOUT-ACCOUNT SAVE IS TOLD AS A FAILURE');
{
  const { state, env, ctx, settle, profile, putJson } = fresh();
  await pair(putJson, S, A, 500);
  state.saveProfile = async () => null;
  state.editPlayer = async () => JSON.stringify({ ok: false, reason: 'error' });
  outbound = [];
  await processLineEvent(dm(A, BANK_TEXT), env, ctx);
  await settle();
  check('the save is refused and the player is not told "saved"', !(await profile(A))?.accountNumber && !lineText().includes('บันทึกบัญชีรับเงินแล้ว'), lineText().slice(0, 300));
  check('the player is told it was not saved', lineText().includes('ไม่สำเร็จ') || lineText().includes('บันทึกบัญชีไม่ได้'), lineText().slice(0, 300));
}
{
  const { env, ctx, settle, profile, putJson } = fresh();
  await pair(putJson, S, A, 500);
  outbound = [];
  await processLineEvent(dm(A, BANK_TEXT), env, ctx);
  await settle();
  const p = await profile(A);
  check('control: an ordinary payout account from LINE is saved and confirmed', p.accountNumber === '0123456789' && p.balance === 500 && lineText().includes('บันทึกบัญชีรับเงินแล้ว'), JSON.stringify(p));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-11 · A REFUND REPORTS WHO WAS CREDITED, BY EITHER ID');
{
  const { env, ctx, profile, putJson } = fresh();
  await pair(putJson, S, A, 500); await pair(putJson, T, B, 500);
  const o = matchedOrder('7500', lineOnly);
  await putJson('ORDER_7500', o);
  const r = await refundOrderOnce({ ...o }, env, ctx, 'test', { allowedStatuses: ['matched'] });
  check('a LINE-only matched order: refunded 600/600', r.refunded === true && (await profile(S))?.balance === 600 && (await profile(T))?.balance === 600, JSON.stringify(r).slice(0, 200));
  check('and the result says both sides were credited, creator now 600', r.creatorCredited === true && r.matcherCredited === true && r.newCreatorBalance === 600, JSON.stringify({ c: r.creatorCredited, m: r.matcherCredited, b: r.newCreatorBalance }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-12 · A READ BY TWO IDS, AND THE DIRECTORY, NEVER MIX TWO PLAYERS');
{
  const { env, putJson } = fresh();
  await putJson('USER_' + S, rec(S, 900, B));
  const p = await storedProfileOf(env, S, A);
  check('S/A where only USER_S exists and it names B: nothing is returned', p === null, JSON.stringify(p));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 500);
  await putJson('PLAYERS_LIST', [{ id: S, shortId: S, lineUserId: B, displayName: 'B', balance: 600 }]);
  const list = await getPlayersList(env);
  check('a directory row that gives S to B at 600 is not listed as an account', !list.some(p => (p.shortId === S || p.id === S) && (p.lineUserId === B || p.balance === 600)), JSON.stringify(list));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, T, B, 300);
  await putJson('PLAYERS_LIST', [{ id: T, shortId: T, lineUserId: B, displayName: 'B', balance: 'bad' }]);
  const list = await getPlayersList(env);
  check('a directory row whose balance reads "bad" is not listed as 0', !list.some(p => (p.shortId === T || p.id === T) && p.balance === 0), JSON.stringify(list));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 500);
  await putJson('PLAYERS_LIST', [{ id: S, shortId: S, lineUserId: A, displayName: 'A', balance: 500 }]);
  const list = await getPlayersList(env);
  check('control: a matching row is listed with its balance', list.some(p => p.shortId === S && p.balance === 500), JSON.stringify(list));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR40-13 · ONE BAD DIRECTORY ROW DOES NOT STOP OTHER PLAYERS');
{
  const { env, state, profile, putJson } = fresh();
  await pair(putJson, S, A, 500);
  const badRow = { id: T, shortId: T, lineUserId: B, displayName: 'B', balance: 'oops' };
  await putJson('PLAYERS_LIST', [badRow, { id: S, shortId: S, lineUserId: A, displayName: 'A', balance: 500 }]);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  const dir = JSON.parse(await state.get('PLAYERS_LIST'));
  check('a +10 for S lands although T\'s row reads "oops"', r.ok === true && (await profile(S))?.balance === 510, JSON.stringify(r).slice(0, 200));
  check('T\'s row is kept exactly as it was', JSON.stringify(dir.find(p => p.shortId === T)) === JSON.stringify(badRow), JSON.stringify(dir));
}
{
  const { env, state, profile, putJson } = fresh();
  await pair(putJson, S, A, 500);
  await putJson('PLAYERS_LIST', [{ id: S, shortId: S, lineUserId: A, displayName: 'A', balance: 'oops' }]);
  const raw = await state.get('PLAYERS_LIST');
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  check('control: when the bad row is S\'s own, the +10 is still refused', r.ok === false && (await profile(S))?.balance === 500 && (await state.get('PLAYERS_LIST')) === raw, JSON.stringify(r).slice(0, 200));
}
{
  const { env, state, profile, putJson } = fresh();
  await pair(putJson, S, A, 500);
  await putJson('PLAYERS_LIST', ['garbage', { id: S, shortId: S, lineUserId: A, displayName: 'A', balance: 500 }]);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  check('control: a row that is not a player row at all still refuses (whose it is cannot be told)', r.ok === false && (await profile(S))?.balance === 500, JSON.stringify(r).slice(0, 200));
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
