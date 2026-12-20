// Proof that agrees with itself before money moves (Codex audit Round 47:
// R46-01 to R46-11): a corrected result charges only the account openings
// it was settled with, an order or index written two ways refunds nothing,
// a payout goes only to an account one record holds whole, a console
// screen edits only the account it showed, an old held slip is approved
// only with a recorded confirmation, every index entry is checked before a
// round is voided, a directory row restores a player only by the rule the
// list uses, and a status must be text.
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store, LINE and the Apps Script mirror stubbed, the slip scanner stubbed.
// Every player here is made up. Run with Node 22.13+ from cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';


const scannerPath = path.resolve('src/slipScanner.ts');
const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export * from './src/queueHandler.ts'; export { setAdminPassword } from './src/credentials.ts'; export { issueSessionToken } from './src/auth.ts'; export { state as stateOf } from './src/state.ts';`,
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
const { default: worker, RocketStateDO, processLineEvent, getOrCreatePlayerProfile, ledger, storedProfileOf, getPlayersList, setAdminPassword, issueSessionToken, stateOf } = Q;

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

// A console signed in by session, as the browser is.
async function sessionRpc(env, ctx, functionName, args = []) {
  const { gen } = await setAdminPassword(stateOf(env), 'Owner', 'superadmin', 'Kz7#qmVt-2wLx9!pR');
  const token = await issueSessionToken('Owner', 'superadmin', env.SESSION_SECRET, undefined, 'full', gen);
  const response = await worker.fetch(new Request('https://test.invalid/api/run', {
    method: 'POST', headers: { 'x-admin-session': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName, args }),
  }), env, ctx);
  const json = await response.json();
  return json.data ?? json;
}
const refOf = (p) => ({ accountId: p?.accountId || '', registeredAt: p?.registeredAt || 0 });
const listed = async (env, short) => (await getPlayersList(env)).find((p) => p.shortId === short);

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-01 · A CORRECTION DOES NOT CHARGE AN ACCOUNT OPENED AFTER THE RESULT');
for (const legacy of [false, true]) {
  const { env, state, rpc, profile, putJson } = fresh();
  const made = await rpc('adminCreatePlayer', [S, 'First', 0]);
  await pair(putJson, T, B, 0);
  await putJson('ORDER_9600', matchedOrder('9600', { creatorLineUserId: undefined, createdAt: Date.now(), matchedAt: Date.now() }));
  const settled = await ledger(env, { orders: [{ orderNumber: '9600', settle: settleSpec(100) }] });
  if (legacy) {
    // As settled before the openings were recorded.
    const o = JSON.parse(await state.get('ORDER_9600'));
    delete o.creatorAccountId; delete o.matcherAccountId;
    await putJson('ORDER_9600', o);
  }
  await ledger(env, { balances: [{ shortId: S, set: 0 }] });
  const del = await rpc('adminDeletePlayer', [S]);
  await new Promise((r) => setTimeout(r, 5));
  const again = await rpc('adminCreatePlayer', [S, 'Second', 0]);
  const r = await ledger(env, { orders: [{ orderNumber: '9600', resettle: settleSpec(400) }] });
  check(`setup${legacy ? ' (order settled before openings were recorded)' : ''}: S paid 190, then deleted and opened again`, made.success && settled.ok && del.success && again.success, JSON.stringify({ made: made.success, settled: settled.reason, del, again: again.success }));
  check(`the correction to 400 s is refused: the new S stays 0, T stays 0`, r.ok === false && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 0, JSON.stringify({ r: r.reason, s: (await profile(S))?.balance, t: (await profile(T))?.balance }));
}
{
  const { env, rpc, profile, putJson } = fresh();
  await rpc('adminCreatePlayer', [S, 'First', 0]);
  await pair(putJson, T, B, 0);
  await putJson('ORDER_9601', matchedOrder('9601', { creatorLineUserId: undefined, createdAt: Date.now(), matchedAt: Date.now() }));
  await ledger(env, { orders: [{ orderNumber: '9601', settle: settleSpec(100) }] });
  const r = await ledger(env, { orders: [{ orderNumber: '9601', resettle: settleSpec(400) }] });
  check('control: the same correction with the same accounts moves 190 from S to T', r.ok === true && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 190, JSON.stringify({ r: r.reason }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-02 · AN ORDER OR AN INDEX WRITTEN TWO WAYS REFUNDS NOTHING');
{
  const { state, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  const o = matchedOrder('9610');
  await putJson('MATCHED_ORDERS_LIST', [o]);
  const text = JSON.stringify(o).replace('"amount":100', '"amount":100,"amount":700');
  await putJson.raw('ORDER_9610', text);
  const r = await rpc('adminCloseRound', []);
  check('the record says amount 100 and 700: the close is refused and nothing is credited', r.success !== true && (await profile(S))?.balance === 0 && (await profile(T))?.balance === 0 && (await state.get('ORDER_9610')) === text, JSON.stringify({ r: r.error || r.success, s: (await profile(S))?.balance }));
}
{
  const { state, rpc, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_9611', matchedOrder('9611', { createdAt: 3 }));
  await putJson.raw('MATCHED_ORDERS_LIST', JSON.stringify([matchedOrder('9611', { createdAt: 3 })]).replace('"createdAt":3', '"createdAt":1,"createdAt":3'));
  const r = await rpc('adminCloseRound', []);
  check('an index entry with createdAt 1 and 3: the close is refused, the order stays matched', r.success !== true && (await order('9611'))?.status === 'matched' && (await profile(S))?.balance === 0, JSON.stringify({ r: r.error || r.success }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-03 · A PAYOUT GOES ONLY TO AN ACCOUNT ONE RECORD HOLDS WHOLE');
{
  const { env, profile, putJson } = fresh();
  await putJson('USER_' + A, rec(S, 50, A, { bankName: 'Bank1', accountNumber: '0000001111', accountName: 'One', updatedAt: 1 }));
  await putJson('USER_' + S, rec(S, 50, A, { bankName: 'Bank2', updatedAt: 5000 }));
  await putJson.raw('RAW_LINE_' + S, A);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: -10, expectDestination: { bankName: 'Bank2', accountNumber: '0000001111', accountName: 'One' } }] });
  const view = await Q.getPlayersView(env);
  check('the two records hold different payout accounts: the payout is refused, 50 kept', r.ok === false && (await profile(S))?.balance === 50, JSON.stringify({ r: r.reason }));
  check('and the list holds the player instead of showing a mixed account', !view.players.some((p) => p.shortId === S) && view.held.some((h) => h.id === S), JSON.stringify({ players: view.players.map((p) => [p.shortId, p.bankName, p.bankAccount]), held: view.held }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-04 · A CONSOLE SCREEN CHANGES ONLY THE ACCOUNT IT SHOWED');
async function reopened() {
  const f = fresh();
  const first = await getOrCreatePlayerProfile(A, f.env, f.ctx);
  await f.settle();
  const old = await listed(f.env, first.shortId);
  await f.rpc('adminDeletePlayer', [first.shortId]);
  await new Promise((r) => setTimeout(r, 5));
  await getOrCreatePlayerProfile(A, f.env, f.ctx);
  await f.settle();
  return { ...f, short: first.shortId, old };
}
{
  const f = await reopened();
  const name = await f.rpc('adminUpdatePlayerName', [f.short, 'Old Name', refOf(f.old)]);
  const del = await f.rpc('adminDeletePlayer', [f.short, refOf(f.old)]);
  const now = await f.profile(A);
  check('a rename from a screen of the old account: refused', name.success === false && now?.displayName !== 'Old Name', JSON.stringify({ name, n: now?.displayName }));
  check('a delete from a screen of the old account: refused, the new account stays', del.success === false && now !== null, JSON.stringify(del));
}
{
  const f = await reopened();
  const results = {
    balance: await sessionRpc(f.env, f.ctx, 'adminSetPlayerBalance', [f.short, 100, '', 0]),
    bank: await sessionRpc(f.env, f.ctx, 'adminSetPlayerBank', [f.short, 'กสิกรไทย', '0123456789', 'X']),
    name: await sessionRpc(f.env, f.ctx, 'adminUpdatePlayerName', [f.short, 'Old Name']),
    del: await sessionRpc(f.env, f.ctx, 'adminDeletePlayer', [f.short]),
  };
  const now = await f.profile(A);
  check('a signed-in console that sends no account: all four are refused and asked to reload', Object.values(results).every((x) => x.success === false && x.refreshRequired === true) && now?.balance === 0 && !now?.accountNumber && now?.displayName !== 'Old Name', JSON.stringify(results));
}
{
  const f = await reopened();
  const cur = await listed(f.env, f.short);
  const ok = await sessionRpc(f.env, f.ctx, 'adminSetPlayerBalance', [f.short, 100, '', 0, refOf(cur)]);
  check('control: a signed-in console with the current account sets 100', ok.success === true && (await f.profile(A))?.balance === 100, JSON.stringify(ok));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-05 · AN OLD HELD SLIP IS APPROVED ONLY WITH A RECORDED CONFIRMATION');
for (const variant of ['after the reopen', 'with no time']) {
  const { state, env, ctx, rpc, settle, profile } = fresh();
  const first = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = async () => { await reopen(env, ctx, rpc, settle, first.shortId); return slipOk(); };
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const tx = await escalatedSlip(state);
  const list = await txList(state);
  for (const t of list) if (t.id === tx?.id) { delete t.accountRef; if (variant === 'with no time') delete t.createdAt; }
  await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
  const r = await rpc('adminApproveTransaction', [tx?.id]);
  check(`an entry with no account record, made ${variant}: approval without confirmation refused, 0`, Boolean(tx) && r.success === false && (await profile(A))?.balance === 0, JSON.stringify({ r, a: (await profile(A))?.balance }));
}
{
  const { state, env, ctx, settle, rpc, profile } = fresh();
  await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  scanAnswer = { ok: false, escalate: true, message: 'อ่านไม่ได้', detail: 'unreadable' };
  await processLineEvent(img(A), env, ctx);
  await settle();
  scanAnswer = null;
  const tx = await escalatedSlip(state);
  const list = await txList(state);
  for (const t of list) if (t.id === tx?.id) delete t.accountRef;
  await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
  const r = await rpc('adminApproveTransaction', [tx?.id, 100, 'REFCONFIRM01', true]);
  const after = (await txList(state)).find((t) => t.id === tx?.id);
  check('control: confirmed by the admin, the old entry is credited (100) and the confirmation is kept', r.success === true && (await profile(A))?.balance === 100 && Boolean(after?.accountConfirmedBy) && after?.accountConfirmedAt > 0, JSON.stringify({ r, after }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-06 · EVERY INDEX ENTRY OF AN ORDER IS CHECKED BEFORE IT IS REFUNDED');
for (const [label, entries] of [
  ['an entry with no createdAt', [matchedOrder('9620', { createdAt: undefined })]],
  ['two entries of the number, made at 3 and at 1', [matchedOrder('9620', { createdAt: 3 }), matchedOrder('9620', { createdAt: 1 })]],
]) {
  const { rpc, profile, order, putJson } = fresh();
  await pair(putJson, S, A, 0); await pair(putJson, T, B, 0);
  await putJson('ORDER_9620', matchedOrder('9620', { createdAt: 3 }));
  await putJson('MATCHED_ORDERS_LIST', entries);
  const r = await rpc('adminCloseRound', []);
  check(`${label}: nothing refunded, the close not reported done`, r.success !== true && (await order('9620'))?.status === 'matched' && (await profile(S))?.balance === 0, JSON.stringify({ r: r.error || r.success, st: (await order('9620'))?.status }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-07 · A DIRECTORY ROW RESTORES A PLAYER ONLY BY THE RULE THE LIST USES');
{
  const { env, state, putJson } = fresh();
  await putJson('PLAYERS_LIST', [row(S, A, 50, { accountNumber: '0000001111', bankAccount: '0000002222' })]);
  const view = await Q.getPlayersView(env);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  const reg = await attempt(() => getOrCreatePlayerProfile(A, env, {}));
  check('one row with two payout numbers: listed as held', view.held.some((h) => h.id === S) && !view.players.some((p) => p.shortId === S), JSON.stringify(view));
  check('and the ledger does not restore it', r.ok === false && (await state.get('USER_' + S)) === null, JSON.stringify({ r: r.reason }));
  check('and LINE registration does not restore it with the first number', !(reg && reg.shortId === S && reg.accountNumber === '0000001111') && (await state.get('USER_' + S)) === null, JSON.stringify(reg));
}
for (const [label, extra] of [['payee names', { accountName: 'Other' }], ['account openings', { accountId: 'opening-2' }]]) {
  const { env, state, putJson } = fresh();
  await putJson('PLAYERS_LIST', [row(S, A, 50, { accountName: 'One', accountId: 'opening-1' }), row(S, A, 50, { accountName: 'One', accountId: 'opening-1', ...extra })]);
  const r = await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 10 }] });
  check(`two rows that differ in ${label}: not restored`, r.ok === false && (await state.get('USER_' + S)) === null, JSON.stringify({ r: r.reason }));
}
{
  const { env, putJson } = fresh();
  await putJson('PLAYERS_LIST', [row(S, A, 50, { accountNumber: '0000001111' }), row(S, A, 50, { accountNumber: '0000002222' })]);
  const view = await Q.getPlayersView(env);
  check('two rows with different numbers and no record: the list holds them', !view.players.some((p) => p.shortId === S) && view.held.length > 0, JSON.stringify(view));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-08 · A STATUS MUST BE TEXT, AND A PARTY MUST BE NAMED AS ONE');
{
  const { state, rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_9630', { orderNumber: '9630', status: ['settled'], amount: 100, creatorId: S, side: 'low' });
  const dry = JSON.parse(await state.deletePlayer(S, true));
  const close = await rpc('adminCloseRound', []);
  check('status ["settled"]: the delete dry run is refused', dry.ok === false, JSON.stringify(dry));
  check('and the close is refused', close.success !== true && (await profile(S))?.balance === 0, JSON.stringify(close));
}
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_9631', { orderNumber: '9631', status: 'matched', amount: 100, 'creatorId ': S, side: 'low' });
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('a matched order naming S under "creatorId ": the delete dry run is refused', dry.ok === false, JSON.stringify(dry));
}
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, 0);
  await putJson('ORDER_9632', { orderNumber: '9632', status: 'matched', amount: 100, creatorId: T, matcherId: 'PL777777', note: `paid back to ${S} last week` });
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('control: another pair\'s order mentioning S in a note does not block', dry.ok === true, JSON.stringify(dry));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-09 · AN OLD RECORD WITH NO REGISTRATION TIME CAN BE EDITED FROM A CURRENT SCREEN');
{
  const { env, ctx, profile, putJson } = fresh();
  await pair(putJson, S, A, 50, { registeredAt: undefined });
  await putJson('PLAYERS_LIST', [row(S, A, 50)]);
  await ledger(env, { balances: [{ shortId: S, lineUserId: A, delta: 0.01 }] });
  const cur = await listed(env, S);
  const r = await sessionRpc(env, ctx, 'adminSetPlayerBalance', [S, 70, '', cur?.balance, refOf(cur)]);
  check('the row shows registeredAt 0 and the edit with it lands (70)', cur?.registeredAt === 0 && r.success === true && (await profile(S))?.balance === 70, JSON.stringify({ cur, r }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-10 · IDENTICAL DIRECTORY ROWS ARE ONE PLAYER, FOR LINE AND THE LEDGER ALIKE');
{
  const { env, ctx, state, putJson } = fresh();
  await putJson('PLAYERS_LIST', [row(S, A, 50), row(S, A, 50)]);
  const reg = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('A comes back through LINE as S with 50', reg?.shortId === S && reg?.balance === 50, JSON.stringify(reg));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-11 · A REMAINDER TOO SMALL TO SEE IS NOT TAKEN FOR ZERO');
{
  const { rpc, profile, putJson } = fresh();
  await pair(putJson, S, A, 0);
  const r = await rpc('adminSetPlayerBalance', [S, 1e-13, '', 0]);
  check('a console set of 1e-13: refused', r.success !== true && (await profile(S))?.balance === 0, JSON.stringify(r));
}
{
  const { state, putJson } = fresh();
  await pair(putJson, S, A, -1e-13);
  const dry = JSON.parse(await state.deletePlayer(S, true));
  check('a stored -1e-13: the delete dry run is refused', dry.ok === false, JSON.stringify(dry));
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
