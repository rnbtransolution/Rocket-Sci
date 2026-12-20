// Credits and edits checked against the account they were read from, results
// and refunds that need their stored evidence, directory rows read against
// the records, exact satang near the ceiling, and order records that hide a
// party (Codex audit Round 43: R42-01 to R42-13).
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store. LINE and the Apps Script mirror are a recording fetch stub; the slip
// scanner is replaced by a stub that answers what each case sets. Run with
// Node 22.13+ from cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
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

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-01 · A SLIP READ FOR ONE ACCOUNT IS NOT CREDITED TO THE NEXT ONE');
{
  const { state, env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  let again = null;
  scanAnswer = async () => {
    const del = await rpc('adminDeletePlayer', [first.shortId]);
    again = { del: del.success, reg: await attempt(() => getOrCreatePlayerProfile(A, env, ctx)) };
    return slipOk();
  };
  outbound = [];
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const now = await profile(A);
  const held = (await txList(state)).find(t => t.status === 'escalated' && Number(t.requestedAmount) === 100);
  check('setup: the account was deleted and registered again while the slip was out', again?.del === true && again?.reg?.shortId, JSON.stringify(again));
  check('the new account is not credited: 0, no payout account from the old slip', now?.balance === 0 && !now?.accountNumber, JSON.stringify(now));
  check('the slip is held for a person with its verified 100 kept', Boolean(held) && held.slipVerified === true, JSON.stringify(await txList(state)).slice(0, 300));
}
{
  const { state, env, ctx, settle, profile } = fresh();
  await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = slipOk();
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const now = await profile(A);
  check('control: an ordinary slip credits 100 and fills the account', now?.balance === 100 && now?.accountNumber === '0000001111', JSON.stringify(now));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-02 · A SLIP NEVER JOINS ITS ACCOUNT NUMBER TO A DIFFERENT BANK OR NAME');
const triple = p => [p?.bankName || '', p?.accountNumber || p?.bankAccount || '', p?.accountName || ''].join('|');
{
  const { env, ctx, settle, profile, putJson } = fresh();
  await pair(putJson, S, A, 0, { bankName: 'OldBank', accountName: 'OldName' });
  const before = await profile(A);
  scanAnswer = slipOk();
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const now = await profile(A);
  check('a record with a bank and a name but no number: not completed with the slip\'s number', now?.balance === 100 && (triple(now) === triple(before) || (now.accountNumber === '0000001111' && now.accountName === 'Slip Name' && now.bankName !== 'OldBank')), triple(now));
}
{
  const { env, ctx, settle, profile, putJson } = fresh();
  await pair(putJson, S, A, 0, { bankName: 'LegacyBank', bankAccount: '0000009999', accountName: 'LegacyName' });
  const before = await profile(A);
  scanAnswer = slipOk();
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const now = await profile(A);
  check('a record whose number is in the old bankAccount field: kept as it was', now?.balance === 100 && triple(now) === triple(before) && !(now.accountNumber === '0000001111'), JSON.stringify(now));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-03 · A LATE LINE ACCOUNT MESSAGE DOES NOT REPLACE A NEWER CONSOLE EDIT');
{
  const { state, env, ctx, rpc, settle, profile, putJson } = fresh();
  await pair(putJson, S, A, 500, { bankName: 'กสิกรไทย', accountNumber: '0000001111', accountName: 'Old' });
  let set = null, started = false;
  const orig = state.editPlayer.bind(state);
  state.editPlayer = async (...a) => {
    if (!started) { started = true; set = await rpc('adminSetPlayerBank', [S, 'กสิกรไทย', '0000002222', 'New']); }
    return orig(...a);
  };
  outbound = [];
  await processLineEvent(dm(A, BANK_TEXT), env, ctx);
  await settle();
  const now = await profile(A);
  check('setup: the console change was saved while the LINE message was in hand', set?.success === true, JSON.stringify(set));
  check('the console\'s 0000002222 is kept', now?.accountNumber === '0000002222' && (await profile(S))?.accountNumber === '0000002222', JSON.stringify(now));
  check('the player is not told their account was saved', !lineText().includes('บันทึกบัญชีรับเงินแล้ว'), lineText().slice(0, 300));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-04 · A CORRECTION NEEDS THE PAYOUT IT IS TAKING BACK');
for (const [label, payout] of [['no payout field', undefined], ['payout null', null], ['payout 5 against a 100 stake', 5]]) {
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 190); await pair(putJson, T, B, 0);
  await putJson('ORDER_8100', matchedOrder('8100', { status: 'settled', winnerSide: 'low', payout, commission: 10, finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '8100', resettle: settleSpec(400) }] });
  check(`${label}: the correction is refused, 190/0 kept`, r.ok === false && (await profile(S))?.balance === 190 && (await profile(T))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance, t: (await profile(T))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 190); await pair(putJson, T, B, 0);
  // Settled after the fixture players registered (rec: registeredAt 1000):
  // a correction checks the accounts are the ones settled with (R46-01).
  await putJson('ORDER_8101', matchedOrder('8101', { status: 'settled', settledAt: 5000, winnerSide: 'low', payout: 190, commission: 10, finalTime: 100, settleTMin: 200, settleTMax: 300 }));
  const r = await ledger(env, { orders: [{ orderNumber: '8101', resettle: settleSpec(400) }] });
  check('control: with its payout of 190 on record the correction lands (0/190)', r.ok === true && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 190, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-05 · AN ORDER MUST NAME TWO PLAYERS AND A REAL SIDE BEFORE MONEY MOVES');
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_8200', matchedOrder('8200', { matcherId: S, matcherLineUserId: A }));
  const r = await ledger(env, refundOp('8200'));
  check('a matched order whose creator and matcher are both S/A: refund refused, 0 kept', r.ok === false && (await profile(S))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_8201', matchedOrder('8201', { creatorLineUserId: undefined, matcherId: undefined, matcherLineUserId: A }));
  const r = await ledger(env, refundOp('8201'));
  check('creator named as S, matcher as A (the same player): refund refused', r.ok === false && (await profile(S))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_8202', matchedOrder('8202', { side: 'invalid' }));
  const r = await ledger(env, { orders: [{ orderNumber: '8202', settle: settleSpec(100) }] });
  check('side "invalid": the settle is refused, 0/0', r.ok === false && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 0, JSON.stringify({ r: r.reason, t: (await profile(T))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_8203', matchedOrder('8203', { matcherId: undefined, matcherLineUserId: undefined }));
  const r = await ledger(env, { orders: [{ orderNumber: '8203', settle: settleSpec(100) }] });
  check('a matched order with no loser on record: the settle is refused, 0 kept', r.ok === false && (await profile(S))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance }));
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_8204', matchedOrder('8204'));
  const r = await ledger(env, { orders: [{ orderNumber: '8204', settle: settleSpec(100) }] });
  check('control: a well-formed order settles (190/0)', r.ok === true && (await profile(S))?.balance === 190, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-06 · A VOID IS NOT FINISHED WHILE AN ORDER CANNOT BE FOUND');
{
  const { state, env, ctx, putJson } = fresh();
  await putJson('IN_FLIGHT_ROUNDS', [{ roundId: 'R1', name: 'R1', matchedOrders: [matchedOrder('8300')] }]);
  const r = await attempt(() => Q.voidInFlightRound('R1', env, ctx));
  const left = JSON.parse(await state.get('IN_FLIGHT_ROUNDS') || '[]');
  check('in flight, ORDER_8300 missing: reported as not refunded and the round stays parked', r.found === true && r.failed >= 1 && left.some(x => x.roundId === 'R1'), JSON.stringify({ r, left: left.length }));
}
for (const [label, key, item] of [
  ['only in the matched index', 'MATCHED_ORDERS_LIST', matchedOrder('8301')],
  ['a refunding entry in the pending index', 'PENDING_ORDERS_LIST', matchedOrder('8302', { status: 'refunding' })],
]) {
  const { env, ctx, putJson } = fresh();
  await putJson(key, [item]);
  const r = await attempt(() => Q.voidAllRoundOrders(env, ctx));
  check(`${label}, no order record: the void reports it as not refunded`, r.failed >= 1, JSON.stringify(r));
}
{
  const { env, ctx, putJson } = fresh();
  await putJson.raw('MATCHED_ORDERS_LIST', '[{"orderNumber":"8303"');
  const r = await attempt(() => Q.voidAllRoundOrders(env, ctx));
  check('a matched index that cannot be read: the void reports a failure', r.failed >= 1, JSON.stringify(r));
}
{
  const { state, env, ctx, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_8304', matchedOrder('8304'));
  await putJson('IN_FLIGHT_ROUNDS', [{ roundId: 'R2', name: 'R2', matchedOrders: [matchedOrder('8304')] }]);
  const r = await attempt(() => Q.voidInFlightRound('R2', env, ctx));
  const left = JSON.parse(await state.get('IN_FLIGHT_ROUNDS') || '[]');
  check('control: a parked order on record is refunded (100/100) and the round removed', r.voided === 1 && r.failed === 0 && !left.some(x => x.roundId === 'R2') && (await profile(S))?.balance === 100, JSON.stringify(r));
}
{
  const { env, ctx, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_8305', matchedOrder('8305', { status: 'settled', winnerSide: 'low', payout: 190 }));
  await putJson('IN_FLIGHT_ROUNDS', [{ roundId: 'R3', name: 'R3', matchedOrders: [matchedOrder('8305')] }]);
  const r = await attempt(() => Q.voidInFlightRound('R3', env, ctx));
  check('control: an order already settled is not owed a refund (failed 0)', r.failed === 0 && r.voided === 0, JSON.stringify(r));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-07 · DUPLICATE DIRECTORY ROWS SHOW WHAT IS ON RECORD');
{
  const { env, rpc, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('PLAYERS_LIST', [row(S, A, 0, { displayName: 'Manual', name: 'Manual', updatedAt: 5 }), row(S, A, 888, { displayName: 'Manual', name: 'Manual', updatedAt: 0 })]);
  const r = await rpc('adminUpdatePlayerName', [S, 'Changed']);
  const list = await getPlayersList(env);
  const mine = list.filter(p => p.shortId === S);
  check('after a rename, S is listed once as Changed/0, never Manual/888', r.success === true && mine.length === 1 && mine[0].displayName === 'Changed' && mine[0].balance === 0, JSON.stringify(mine));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('PLAYERS_LIST', [row(S, A, 0, { updatedAt: 5 }), row(S, A, 888, { updatedAt: 0 })]);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 100 }] });
  const mine = (await getPlayersList(env)).filter(p => p.shortId === S);
  check('after a +100, S is listed at 100, not 888', r.ok === true && mine.length === 1 && mine[0].balance === 100, JSON.stringify(mine));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-08 · EVERY READ CHECKS BOTH IDS AND THE BALANCE');
{
  const { env, putJson } = fresh();
  await putJson('USER_' + S, rec(S, 333, S));
  await putJson('PLAYERS_LIST', [row(S, A, 888)]);
  const p = await storedProfileOf(env, S, A);
  const list = await getPlayersList(env);
  check('S/A where USER_S is a hand-made player of its own: nothing is returned', p === null, JSON.stringify(p));
  check('and the row that gives S to A at 888 is not listed', !list.some(x => x.shortId === S && (x.lineUserId === A || x.balance === 888)), JSON.stringify(list));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 'bad');
  const list = await getPlayersList(env);
  check('no directory and records whose balance reads "bad": not listed as 0', !list.some(x => x.shortId === S && x.balance === 0), JSON.stringify(list));
}
{
  const { env, putJson } = fresh();
  await pair(putJson, S, A, 500);
  await putJson('PLAYERS_LIST', [row(S, A, 'bad')]);
  const view = await attempt(() => Q.getPlayersView(env));
  check('every row held: the held row is reported with its reason', Array.isArray(view?.held) && view.held.some(h => h.id === S && h.reason), JSON.stringify(view));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-09 · BALANCES NEAR THE CEILING MOVE BY EXACT SATANG');
for (const start of [90071992547408, 9999999999999.5, 1000000000000.07]) {
  for (const delta of [0.01, 0.99]) {
    const { env, profile, putJson } = fresh();
    await pair(putJson, S, A, start);
    const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta }] });
    const after = (await profile(S))?.balance;
    const exact = r.ok === true ? satang(after) - satang(start) === satang(delta) : after === start;
    check(`${start} + ${delta}: moves by exactly ${satang(delta)} satang or is refused`, exact, JSON.stringify({ ok: r.ok, reason: r.reason, after }));
  }
}
{
  const { env, profile, putJson } = fresh();
  await pair(putJson, S, A, 1000000000000.07);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 0.99 }] });
  check('control: 1,000,000,000,000.07 + 0.99 lands at .06 of the next baht', r.ok === true && (await profile(S))?.balance === 1000000000001.06, JSON.stringify({ r: r.reason, b: (await profile(S))?.balance }));
}
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, -0.005);
  const del = await rpc('adminDeletePlayer', [S]);
  check('a balance of -0.005 (finer than a satang) does not let the player be deleted', del.success === false && (await profile(S)) !== null, JSON.stringify(del));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-10 · TWO REGISTRATIONS IN THE SAME MILLISECOND ARE STILL TWO ACCOUNTS');
{
  const { state, env, ctx, rpc, settle, profile } = fresh();
  const realNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  try {
    const first = await getOrCreatePlayerProfile(A, env, ctx);
    await settle();
    let again = null, started = false;
    const orig = state.editPlayer.bind(state);
    state.editPlayer = async (...a) => {
      if (!started) {
        started = true;
        const del = await rpc('adminDeletePlayer', [first.shortId]);
        again = { del: del.success, reg: await attempt(() => getOrCreatePlayerProfile(A, env, ctx)) };
      }
      return orig(...a);
    };
    await processLineEvent(dm(A, BANK_TEXT), env, ctx);
    await settle();
    const now = await profile(A);
    check('setup: deleted and registered again at the same clock reading', again?.del === true && again?.reg?.registeredAt === first.registeredAt, JSON.stringify(again));
    check('the account message read for the first account is not saved on the second', now && !now.accountNumber, JSON.stringify(now));
  } finally { Date.now = realNow; }
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-11 · ODD ORDER RECORDS THAT NAME THE PLAYER STOP A DELETE');
for (const [label, write] of [
  ['an order wrapped in another object', (state) => state.put('ORDER_8400', JSON.stringify({ wrapper: { orderNumber: '8400', status: 'pending_match', amount: 100, creatorId: S } }))],
  ['creatorId stored as a list', (state) => state.put('ORDER_8401', JSON.stringify({ orderNumber: '8401', status: 'pending_match', amount: 100, creatorId: [S] }))],
  ['creatorId written twice, S first', (state) => state.put('ORDER_8402', `{"orderNumber":"8402","status":"pending_match","amount":100,"creatorId":"${S}","creatorId":"PL000001"}`)],
]) {
  const { state, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await write(state);
  const del = await rpc('adminDeletePlayer', [S]);
  check(`${label}: delete refused, records kept`, del.success === false && (await profile(S)) !== null, JSON.stringify(del));
}
{
  const { state, rpc, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await state.put('ORDER_8403', JSON.stringify({ orderNumber: '8403', status: 'pending_match', amount: 100, creatorId: 'PL000001', note: `asked ${S} to take it` }));
  const del = await rpc('adminDeletePlayer', [S]);
  check('control: another player\'s open order that only mentions S in its note does not block', del.success === true, JSON.stringify(del));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-12 · ANOTHER PLAYER\'S BAD ROW DOES NOT LOCK OUT A LINE USER');
{
  const { state, env, ctx, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const bad = row(T, B, 'bad');
  await putJson('PLAYERS_LIST', [row(S, A, 0), bad]);
  const back = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  const dry = JSON.parse(await state.deletePlayer(S, true));
  const C = L('555555', 'd');
  const fresh1 = await attempt(() => getOrCreatePlayerProfile(C, env, ctx));
  const dir = JSON.parse(await state.get('PLAYERS_LIST'));
  check('A, already registered, comes back as A', back?.shortId === S, JSON.stringify(back));
  check('a dry-run delete of S is allowed', dry.ok === true, JSON.stringify(dry));
  check('a new LINE user registers and T\'s bad row is kept as it was', typeof fresh1?.shortId === 'string' && JSON.stringify(dir.find(r => r.shortId === T)) === JSON.stringify(bad), JSON.stringify({ fresh1, dir }).slice(0, 300));
}
{
  const { env, ctx, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('PLAYERS_LIST', [row(S, A, 'bad')]);
  const C = L('555556', 'd');
  const back = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('A whose own row reads "bad" still comes back (nothing is written for an existing player)', back?.shortId === S, JSON.stringify(back));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR42-13 · THE TEST RESET THAT WROTE ONE PLAYER KEY BY KEY IS GONE');
{
  // The old branch carried a real person's records. It is never run: when
  // the source still has it, the check fails without calling it (Codex
  // audit Round 45 noted the old tree was run with it).
  const src = (await import('node:fs')).readFileSync('src/index.ts', 'utf8');
  const branch = src.slice(src.indexOf("functionName === 'adminResetTestData'"), src.indexOf("functionName === 'adminResetTestData'") + 3000);
  const fixture = /U[0-9a-f]{32}|PLC76E26/.test(branch);
  let r = { skipped: 'the source still carries the old fixture; not called' };
  const { state, rpc } = fresh();
  if (!fixture) r = await rpc('adminResetTestData', []);
  check('adminResetTestData writes nothing (no USER_ keys, no PLAYERS_LIST)', !fixture && r.success !== true && (await state.get('PLAYERS_LIST')) === null, JSON.stringify(r));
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
