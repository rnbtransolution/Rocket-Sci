// A command that waits does not charge an account opened while it waited
// (Codex audit Round 49: R48-01 and R48-02): a payout reserved from a screen
// read before the player was deleted and registered again, and a bet opened
// or taken by a message held up in the queue across the same change.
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

const GROUP = 'C' + '0123456789abcdef'.repeat(2);
const groupText = (userId, text) => ({ type: 'message', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'group', groupId: GROUP, userId }, message: { type: 'text', id: 'g' + Math.random().toString(36).slice(2), text } });
const BANK = ['กสิกรไทย', '0123456789', 'Test Payee'];

// Holds the next ledger step that charges `line`, until released.
function holdDebitOf(state, line) {
  const orig = state.txn.bind(state);
  let release;
  const gate = new Promise((r) => { release = r; });
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  let armed = true;
  state.txn = async (specJson) => {
    const spec = JSON.parse(specJson);
    if (armed && (spec.balances || []).some((b) => b.lineUserId === line && Number(b.delta) < 0)) {
      armed = false;
      reached();
      await gate;
    }
    return orig(specJson);
  };
  return { arrived, release: () => release() };
}

// While a message waits: A is set to 0, deleted, registers again, gets 800.
async function reopenWith800(f) {
  const before = await f.profile(A);
  await ledger(f.env, { balances: [{ shortId: before.shortId, lineUserId: A, set: 0 }] });
  const del = await f.rpc('adminDeletePlayer', [before.shortId, refOf(before)]);
  await new Promise((r) => setTimeout(r, 5));
  const again = await getOrCreatePlayerProfile(A, f.env, f.ctx);
  await f.settle();
  await ledger(f.env, { balances: [{ shortId: again.shortId, lineUserId: A, delta: 800 }] });
  return { del: del.success === true, changed: again.accountId !== before.accountId };
}

async function bettingSetup() {
  const f = fresh();
  await f.state.put('ACTIVE_GROUP_ID', GROUP);
  await f.rpc('adminOpenRound', ['บั้งไฟทดสอบ', 200, 300]);
  for (const line of [A, B]) {
    const p = await getOrCreatePlayerProfile(line, f.env, f.ctx);
    await f.settle();
    await ledger(f.env, { balances: [{ shortId: p.shortId, lineUserId: line, delta: 1000 }] });
  }
  return f;
}
const openOrders = async (state) => JSON.parse(await state.get('PENDING_ORDERS_LIST') || '[]');

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR48-01 · A PAYOUT SCREEN OF THE OLD ACCOUNT CANNOT RESERVE FROM THE NEW ONE');
{
  const { env, rpc, profile } = fresh();
  // The edits send the account they were made for, as the console does.
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const oldRow = ((await rpc('adminListPayouts', ['device-0000000001'])).players || []).find((p) => p.playerId === S);
  await ledger(env, { balances: [{ shortId: S, set: 0 }] });
  const del = await rpc('adminDeletePlayer', [S, refOf(await profile(S))]);
  await new Promise((r) => setTimeout(r, 5));
  const made = await rpc('adminCreatePlayer', [S, 'Second', 800]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const r = await rpc('adminReservePayout', [S, 500, 'req-old-screen-1', true, oldRow?.destRev]);
  const reserved = ((await rpc('adminListPayouts', ['device-0000000001'])).reserved || []);
  check('setup: a payout row of First, then First deleted and Second opened with the same bank', Boolean(oldRow?.destRev) && del.success && made.success, JSON.stringify({ oldRow: Boolean(oldRow), del: del.success, made: made.success }));
  check('the reservation from the old row is refused: Second stays 800, nothing reserved', r.success === false && (await profile(S))?.balance === 800 && reserved.length === 0, JSON.stringify({ r, b: (await profile(S))?.balance, reserved: reserved.length }));
  const fresh2 = ((await rpc('adminListPayouts', ['device-0000000001'])).players || []).find((p) => p.playerId === S);
  const ok = await rpc('adminReservePayout', [S, 500, 'req-new-screen-1', true, fresh2?.destRev]);
  const tx = ((await rpc('adminListPayouts', ['device-0000000001'])).reserved || [])[0];
  check('control: from a current row the same reservation holds 500 (800 to 300)', ok.success === true && (await profile(S))?.balance === 300, JSON.stringify(ok));
  const stored = (await txList(env.ROCKET_STATE.getByName())).find((t) => t.id === tx?.id);
  check('and the reservation records the account it was made for', stored?.accountRef && typeof stored.accountRef.accountId === 'string' && stored.accountRef.accountId.length > 0, JSON.stringify(stored?.accountRef));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR48-02 · A BET MESSAGE HELD UP ACROSS A REOPEN DOES NOT CHARGE THE NEW ACCOUNT');
{
  const f = await bettingSetup();
  const held = holdDebitOf(f.state, A);
  const work = processLineEvent(groupText(A, 'ชล500'), f.env, f.ctx);
  await held.arrived;
  const re = await reopenWith800(f);
  held.release();
  await work; await f.settle();
  const mine = (await openOrders(f.state)).filter((o) => o.creatorLineUserId === A);
  check('setup: the open was held, and A was reopened with 800', re.del && re.changed, JSON.stringify(re));
  check('opening 500 from the held message: refused, A stays 800, no order', (await f.profile(A))?.balance === 800 && mine.length === 0, JSON.stringify({ a: (await f.profile(A))?.balance, mine }));
}
{
  const f = await bettingSetup();
  await processLineEvent(groupText(B, 'ชล500'), f.env, f.ctx);
  await f.settle();
  const bOrder = (await openOrders(f.state)).find((o) => o.creatorLineUserId === B);
  const held = holdDebitOf(f.state, A);
  const work = processLineEvent(groupText(A, `ต #${bOrder?.orderNumber} 300`), f.env, f.ctx);
  await held.arrived;
  await reopenWith800(f);
  held.release();
  await work; await f.settle();
  const after = JSON.parse(await f.state.get('ORDER_' + bOrder?.orderNumber) || 'null');
  check('taking 300 of B\'s 500 from the held message: refused, A stays 800, B\'s order still open', Boolean(bOrder) && (await f.profile(A))?.balance === 800 && ['pending_match', 'pending_hold'].includes(after?.status) && (await f.profile(B))?.balance === 500, JSON.stringify({ a: (await f.profile(A))?.balance, b: (await f.profile(B))?.balance, st: after?.status }));
}
{
  const f = await bettingSetup();
  await processLineEvent(groupText(A, 'ชล500'), f.env, f.ctx);
  await f.settle();
  check('control: an open with no reopen charges 500 (1000 to 500)', (await f.profile(A))?.balance === 500 && (await openOrders(f.state)).some((o) => o.creatorLineUserId === A), JSON.stringify({ a: (await f.profile(A))?.balance }));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR46-04 (rest) · THE SERVER KEY ALSO EDITS OR DELETES ONLY THE ACCOUNT IT NAMES');
{
  // The console can run on the server key kept in the browser, so a key
  // caller has a screen that can go stale too.
  const { env, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  const before = await profile(S);
  const r = {
    balance: await rpc('adminSetPlayerBalance', [S, 100, '', 500]),
    bank: await rpc('adminSetPlayerBank', [S, ...BANK]),
    name: await rpc('adminUpdatePlayerName', [S, 'Changed']),
  };
  const midBalance = (await profile(S))?.balance;
  await ledger(env, { balances: [{ shortId: S, set: 0 }] });
  r.del = await rpc('adminDeletePlayer', [S]);
  const after = await profile(S);
  check('without the account: balance, bank, name and delete are all refused', Object.values(r).every((x) => x.success === false && x.refreshRequired === true), JSON.stringify(r));
  check('and the player is unchanged (still there, balance 500 until the test sets 0, same opening, name and bank)', midBalance === 500 && after?.accountId === before.accountId && after?.displayName === before.displayName && !after?.accountNumber, JSON.stringify({ midBalance, after }));
  const ref = refOf(after);
  const ok = await rpc('adminSetPlayerBalance', [S, 150, '', 0, ref]);
  check('control: with the current account the balance edit goes through (0 to 150)', ok.success === true && (await profile(S))?.balance === 150, JSON.stringify(ok));
  await ledger(env, { balances: [{ shortId: S, set: 0 }] });
  await rpc('adminDeletePlayer', [S, refOf(await profile(S))]);
  await new Promise((r2) => setTimeout(r2, 5));
  await rpc('adminCreatePlayer', [S, 'Second', 800]);
  const stale = await rpc('adminSetPlayerBalance', [S, 0, '', 0, ref]);
  check('with the old account after a reopen: refused, Second stays 800', stale.success === false && (await profile(S))?.balance === 800, JSON.stringify(stale));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nBACKLOG 1 · A PLAYER WITH A PAYOUT RESERVED OR BEING SENT IS NOT DELETED');
{
  const { env, rpc, profile } = fresh();
  const DEV = 'device-0000000001';
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row = ((await rpc('adminListPayouts', [DEV])).players || []).find((p) => p.playerId === S);
  const res = await rpc('adminReservePayout', [S, 500, 'req-full-hold-1', true, row?.destRev]);
  const ref = refOf(await profile(S));
  const delReserved = await rpc('adminDeletePlayer', [S, ref]);
  check('setup: all 500 reserved, so the balance reads 0', res.success === true && (await profile(S))?.balance === 0, JSON.stringify(res));
  check('delete while the payout is reserved: refused, the player stays', delReserved.success === false && (await profile(S))?.accountId === ref.accountId, JSON.stringify(delReserved));
  const st = await rpc('adminStartPayout', [res.payout?.id, DEV]);
  const delSending = await rpc('adminDeletePlayer', [S, ref]);
  check('delete while it is being sent: refused, the player stays', st.success === true && delSending.success === false && Boolean(await profile(S)), JSON.stringify({ st: st.success, delSending }));
  await rpc('adminReleasePayout', [res.payout?.id, DEV, st.attemptId]);
  const cancel = await rpc('adminCancelPayout', [res.payout?.id, DEV, 'test']);
  check('the reservation can still be cancelled to the same account (0 to 500)', cancel.success === true && (await profile(S))?.balance === 500, JSON.stringify(cancel));
  await ledger(env, { balances: [{ shortId: S, set: 0 }] });
  const delDone = await rpc('adminDeletePlayer', [S, refOf(await profile(S))]);
  check('control: with nothing open and 0 left, the delete goes through', delDone.success === true && !(await profile(S)), JSON.stringify(delDone));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nA PLAYER KEPT ONLY IN THE DIRECTORY IS DELETED BY THE ROW THE SCREEN LISTED');
{
  const { state, rpc, putJson } = fresh();
  const row = { id: S, shortId: S, lineUserId: S, name: 'Manual', displayName: 'Manual', balance: 0, registeredAt: 1234, accountId: 'row-opening-1' };
  await putJson('PLAYERS_LIST', [row]);
  const wrong = await rpc('adminDeletePlayer', [S, { accountId: 'some-other-opening', registeredAt: 1234 }]);
  const listed = () => state.get('PLAYERS_LIST').then((v) => JSON.parse(v || '[]').length);
  check('an account that is not the row\'s is refused, the row stays', wrong.success === false && (await listed()) === 1, JSON.stringify(wrong));
  const right = await rpc('adminDeletePlayer', [S, { accountId: 'row-opening-1', registeredAt: 1234 }]);
  check('the row\'s own account deletes it', right.success === true && (await listed()) === 0, JSON.stringify(right));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nROUND 51 LOW 1 · A PAYOUT CLAIM FROM BEFORE ROUND 50 IS NOT TAKEN AS THE NEW ACCOUNT\'S');
{
  const { state, env, rpc, profile } = fresh();
  const DEV = 'device-0000000001';
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row1 = ((await rpc('adminListPayouts', [DEV])).players || []).find((p) => p.playerId === S);
  const first = await rpc('adminReservePayout', [S, 200, 'req-legacy-claim', true, row1?.destRev]);
  // The claim as it was written before Round 50: no accountRef.
  const claim = JSON.parse(await state.get('CLAIM_PAYOUT:req-legacy-claim'));
  delete claim.accountRef;
  await state.put('CLAIM_PAYOUT:req-legacy-claim', JSON.stringify(claim));
  await rpc('adminCancelPayout', [first.payout?.id, DEV, 'test']);
  await ledger(env, { balances: [{ shortId: S, set: 0 }] });
  await rpc('adminDeletePlayer', [S, refOf(await profile(S))]);
  await new Promise((r) => setTimeout(r, 5));
  await rpc('adminCreatePlayer', [S, 'Second', 800]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row2 = ((await rpc('adminListPayouts', [DEV])).players || []).find((p) => p.playerId === S);
  const retry = await rpc('adminReservePayout', [S, 200, 'req-legacy-claim', true, row2?.destRev]);
  check('setup: the first reservation was made and its claim has no account', first.success === true && claim.accountRef === undefined, JSON.stringify(first.success));
  check('retrying that request id for the reopened account is a conflict, not the old reservation; Second stays 800', retry.success === false && retry.conflict === true && (await profile(S))?.balance === 800, JSON.stringify(retry).slice(0, 200));
}

{
  // Control: the same old claim retried for the account it was made for.
  const { state, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row = ((await rpc('adminListPayouts', ['device-0000000001'])).players || []).find((p) => p.playerId === S);
  await rpc('adminReservePayout', [S, 200, 'req-legacy-same', true, row?.destRev]);
  const claim = JSON.parse(await state.get('CLAIM_PAYOUT:req-legacy-same'));
  delete claim.accountRef;
  await state.put('CLAIM_PAYOUT:req-legacy-same', JSON.stringify(claim));
  const again = await rpc('adminReservePayout', [S, 200, 'req-legacy-same', true, row?.destRev]);
  check('control: the old claim retried for the same account answers the same reservation, charged once (300)', again.success === true && again.duplicate === true && (await profile(S))?.balance === 300, JSON.stringify(again).slice(0, 160));
}

console.log('\nROUND 51 LOW 2 · AN EMPTY OBJECT IS NOT AN ACCOUNT');
{
  const { rpc, profile, putJson } = fresh();
  // A record from before openings were recorded: no accountId, no registeredAt.
  await putJson('USER_' + S, { shortId: S, lineUserId: S, displayName: 'Legacy', balance: 500 });
  const empty = await rpc('adminSetPlayerBalance', [S, 100, '', 500, {}]);
  check('a balance edit sending {} is asked to reload, the legacy player stays 500', empty.success === false && empty.refreshRequired === true && (await profile(S))?.balance === 500, JSON.stringify(empty));
  const named = await rpc('adminSetPlayerBalance', [S, 150, '', 500, { accountId: '', registeredAt: 0 }]);
  check('control: the console\'s own form for such a player ({accountId: "", registeredAt: 0}) still works', named.success === true && (await profile(S))?.balance === 150, JSON.stringify(named));
}

console.log('\nROUND 51 LOW 3 · A PAYOUT WITH A STATUS THAT IS NOT TEXT IS NEVER TRIMMED');
{
  const { state } = fresh();
  const odd = { id: 'PO_ODD', slipRef: 'ADMIN_PAYOUT', status: null, playerId: S, actualAmount: 50 };
  await state.put('TRANSACTIONS_LIST', JSON.stringify([odd]));
  for (let i = 0; i < 520; i++) {
    await state.upsertTransaction(JSON.stringify({ id: 'TXF' + i, status: 'success', type: 'deposit', actualAmount: 1, createdAt: 1000 + i }));
  }
  const kept = JSON.parse(await state.get('TRANSACTIONS_LIST')).some((t) => t && t.id === 'PO_ODD');
  check('after 520 finished entries the odd payout is still in the list', kept, String(kept));
}

console.log('\nROUND 51 LOW 4 · DUPLICATE DIRECTORY-ONLY ROWS ARE NOT DELETED BY ONE ROW\'S ACCOUNT');
{
  const { state, rpc, putJson } = fresh();
  const base = { id: S, shortId: S, lineUserId: S, name: 'Manual', displayName: 'Manual', balance: 0 };
  await putJson('PLAYERS_LIST', [{ ...base, registeredAt: 1000 }, { ...base, registeredAt: 2000 }]);
  const del = await rpc('adminDeletePlayer', [S, { accountId: '', registeredAt: 1000 }]);
  const left = JSON.parse(await state.get('PLAYERS_LIST') || '[]').length;
  check('two rows that differ in registeredAt: the delete is refused and both rows stay', del.success === false && left === 2, JSON.stringify({ del, left }));
}

console.log('\nROUND 53 A · DUPLICATE DIRECTORY ROWS THAT DISAGREE ARE REPORTED AS DUPLICATES, NOT AS A REOPEN');
{
  const { state, rpc, putJson } = fresh();
  const base = { id: S, shortId: S, lineUserId: S, name: 'Manual', displayName: 'Manual', balance: 0 };
  await putJson('PLAYERS_LIST', [{ ...base, registeredAt: 1000 }, { ...base, registeredAt: 2000 }]);
  const del = await rpc('adminDeletePlayer', [S, { accountId: '', registeredAt: 1000 }]);
  const left = JSON.parse(await state.get('PLAYERS_LIST') || '[]').length;
  check('the refusal names duplicate rows to check, not a reopened account to refresh; both rows stay',
    del.success === false && del.directoryConflict === true && !del.staleAccount && /ซ้ำ/.test(del.error || '') && !/รีเฟรช/.test(del.error || '') && left === 2,
    JSON.stringify({ del, left }));
}
{
  // Control: rows that agree with each other but not with the screen are a stale screen.
  const { state, rpc, putJson } = fresh();
  const base = { id: S, shortId: S, lineUserId: S, name: 'Manual', displayName: 'Manual', balance: 0, registeredAt: 2000 };
  await putJson('PLAYERS_LIST', [{ ...base }, { ...base }]);
  const del = await rpc('adminDeletePlayer', [S, { accountId: '', registeredAt: 1000 }]);
  const left = JSON.parse(await state.get('PLAYERS_LIST') || '[]').length;
  check('control: matching rows with another account than the screen\'s are still a stale screen (refresh), rows stay', del.success === false && del.staleAccount === true && !del.directoryConflict && left === 2, JSON.stringify({ del, left }));
}

console.log('\nROUND 53 B · AN OLD PAYOUT CLAIM WHOSE TIME CANNOT BE READ IS NOT GUESSED');
const KEEP_AT = Symbol('keep-at');
async function legacyClaim(at, { reopen } = {}) {
  const f = fresh();
  const { state, env, rpc, profile } = f;
  const DEV = 'device-0000000001';
  const req = 'req-at-' + Math.random().toString(36).slice(2, 10);
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row1 = ((await rpc('adminListPayouts', [DEV])).players || []).find((p) => p.playerId === S);
  const first = await rpc('adminReservePayout', [S, 200, req, true, row1?.destRev]);
  const claim = JSON.parse(await state.get('CLAIM_PAYOUT:' + req));
  delete claim.accountRef;
  // KEEP_AT leaves the time the Worker wrote: a time taken before the account
  // was created could fall a millisecond short of registeredAt (Round 55 review).
  // A function gets the time the Worker wrote and returns the stored form.
  if (at === undefined) delete claim.at; else if (typeof at === 'function') claim.at = at(claim.at); else if (at !== KEEP_AT) claim.at = at;
  await state.put('CLAIM_PAYOUT:' + req, JSON.stringify(claim));
  let row = row1;
  if (reopen) {
    await rpc('adminCancelPayout', [first.payout?.id, DEV, 'test']);
    await ledger(env, { balances: [{ shortId: S, set: 0 }] });
    await rpc('adminDeletePlayer', [S, refOf(await profile(S))]);
    await new Promise((r) => setTimeout(r, 5));
    await rpc('adminCreatePlayer', [S, 'Second', 800]);
    await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
    row = ((await rpc('adminListPayouts', [DEV])).players || []).find((p) => p.playerId === S);
  }
  const retry = await rpc('adminReservePayout', [S, 200, req, true, row?.destRev]);
  return { first, retry, balance: (await profile(S))?.balance };
}
{
  const inf = await legacyClaim('Infinity', { reopen: true });
  check('claim time "Infinity", account reopened: not answered as the old reservation; Second stays 800', inf.first.success === true && inf.retry.success === false && !inf.retry.duplicate && inf.balance === 800, JSON.stringify(inf.retry).slice(0, 200));
  const future = await legacyClaim(Date.now() + 365 * DAY, { reopen: true });
  check('claim time a year ahead, account reopened: not answered as the old reservation; Second stays 800', future.retry.success === false && !future.retry.duplicate && future.balance === 800, JSON.stringify(future.retry).slice(0, 200));
  const none = await legacyClaim(undefined);
  check('claim with no time, same account: told the request cannot be confirmed (not "used for another account"), charged once (300)',
    none.retry.success === false && none.retry.unverifiable === true && !none.retry.conflict && !/บัญชีอื่น/.test(none.retry.error || '') && none.balance === 300,
    JSON.stringify(none.retry).slice(0, 200));
  const iso = await legacyClaim('2026-01-01T00:00:00Z');
  check('claim time as an ISO string: also unverifiable, charged once (300)', iso.retry.success === false && iso.retry.unverifiable === true && iso.balance === 300, JSON.stringify(iso.retry).slice(0, 200));
  const ok = await legacyClaim(KEEP_AT);
  check('control: a readable claim time, same account: the same reservation, charged once (300)', ok.retry.success === true && ok.retry.duplicate === true && ok.balance === 300, JSON.stringify(ok.retry).slice(0, 160));
}

console.log('\nROUND 53 C · THE SCREEN\'S ACCOUNT MUST HAVE THE RIGHT TYPES');
{
  const { rpc, profile, putJson } = fresh();
  await putJson('USER_' + S, { shortId: S, lineUserId: S, displayName: 'Legacy', balance: 500 });
  const odd = [
    { accountId: 123, registeredAt: 'bad' },
    { accountId: null, registeredAt: 0 },
    { accountId: '', registeredAt: 'bad' },
    { accountId: '', registeredAt: -5 },
    { accountId: '', registeredAt: null },
  ];
  const r = [];
  for (const a of odd) r.push(await rpc('adminSetPlayerBalance', [S, 100, '', 500, a]));
  check('accounts with a non-text id or a time that is not a number are asked to reload; the legacy player stays 500',
    r.every((x) => x.success === false && x.refreshRequired === true) && (await profile(S))?.balance === 500, JSON.stringify(r.map((x) => x.refreshRequired)));
  const named = await rpc('adminSetPlayerBalance', [S, 150, '', 500, { accountId: '', registeredAt: 0 }]);
  check('control: the console\'s form ({accountId: "", registeredAt: 0}) still works (150)', named.success === true && (await profile(S))?.balance === 150, JSON.stringify(named));
}

console.log('\nROUND 53 D · THE NO-DURABLE-OBJECT LIST KEEPS WHAT MAY HOLD MONEY');
{
  const kvMap = new Map();
  const kv = {
    list: async ({ prefix = '' } = {}) => ({ keys: [...kvMap.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }),
    put: async (k, v) => { kvMap.set(k, v); }, get: async (k) => kvMap.has(k) ? kvMap.get(k) : null, delete: async (k) => { kvMap.delete(k); },
  };
  const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789', LINE_CHANNEL_ACCESS_TOKEN: 'token' };
  const odd = [null, 7, 'reserved', 'sending', 'pending', 'escalated'].map((status, i) => ({ id: 'OPEN' + i, slipRef: 'ADMIN_PAYOUT', status, playerId: S, actualAmount: 1 }));
  const finals = Array.from({ length: 150 }, (_, i) => ({ id: 'FIN' + i, status: 'success', type: 'deposit', actualAmount: 1 }));
  await kv.put('TRANSACTIONS_LIST', JSON.stringify([...finals, ...odd]));
  await Q.addTransaction({ id: 'NEWFIN', status: 'success', type: 'deposit', actualAmount: 1 }, env);
  const list = JSON.parse(await kv.get('TRANSACTIONS_LIST') || '[]');
  const ids = new Set(list.map((t) => t?.id));
  check('KV fallback: all six open or odd entries kept, finished ones trimmed to 100',
    odd.every((t) => ids.has(t.id)) && list.filter((t) => t?.status === 'success').length === 100,
    JSON.stringify({ len: list.length, kept: odd.filter((t) => ids.has(t.id)).length }));
}

console.log('\nROUND 55 · FACTORY RESET DOES NOT PASS A RESERVATION WHOSE STATUS CANNOT BE READ');
async function resetOver(status) {
  const { state, rpc, profile } = fresh();
  const PIN = '7391';
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row = ((await rpc('adminListPayouts', ['device-0000000001'])).players || []).find((p) => p.playerId === S);
  const res = await rpc('adminReservePayout', [S, 500, 'req-reset-' + String(status), true, row?.destRev]);
  const id = res.payout?.id;
  // The list entry as storage might hold it after a bad edit or import.
  const list = JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]').map((t) => (t && t.id === id ? { ...t, status } : t));
  await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
  await rpc('adminSetDangerPin', [PIN]);
  const reset = await rpc('resetGoogleSheetsDatabase', [PIN]);
  const listAfter = JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]');
  return { res, id, reset, player: await profile(S), kept: listAfter.some((t) => t && t.id === id), record: await state.get('TXREC_' + id) };
}
{
  const n = await resetOver(null);
  check('setup: 500 reserved for First', n.res.success === true && Boolean(n.id), JSON.stringify(n.res).slice(0, 160));
  check('status null: the reset is refused and names the entry; the player, the list entry and its record stay',
    n.reset.success === false && Array.isArray(n.reset.openEntries) && n.reset.openEntries.some((t) => t.id === n.id) && Boolean(n.player) && n.kept && Boolean(n.record),
    JSON.stringify({ reset: n.reset, player: Boolean(n.player), kept: n.kept, record: Boolean(n.record) }).slice(0, 300));
  const num = await resetOver(7);
  check('status a number: also refused, the player stays', num.reset.success === false && Array.isArray(num.reset.openEntries) && Boolean(num.player), JSON.stringify(num.reset).slice(0, 200));
  const ok = await resetOver('reserved');
  check('control: status reserved is refused as before', ok.reset.success === false && Array.isArray(ok.reset.openEntries) && Boolean(ok.player), JSON.stringify(ok.reset).slice(0, 200));
}

console.log('\nROUND 55 LOW · CLAIM TIMES THAT ARE NOT A NUMBER OR A STRING OF DIGITS ARE NOT READ');
{
  const arr = await legacyClaim((t) => [t], { reopen: true });
  check('claim time an array holding a time, account reopened: unverifiable, not the old reservation; Second stays 800', arr.retry.success === false && arr.retry.unverifiable === true && arr.balance === 800, JSON.stringify(arr.retry).slice(0, 200));
  const bool = await legacyClaim(true);
  check('claim time true, same account: unverifiable (not "used for another account"), charged once (300)', bool.retry.success === false && bool.retry.unverifiable === true && bool.balance === 300, JSON.stringify(bool.retry).slice(0, 200));
  const digits = await legacyClaim((t) => String(t));
  check('control: a time written as a string of digits is still read: the same reservation (300)', digits.retry.success === true && digits.retry.duplicate === true && digits.balance === 300, JSON.stringify(digits.retry).slice(0, 160));
}

console.log('\nROUND 55 LOW · DIRECTORY ROWS THAT DIFFER IN accountId ARE REPORTED AS DUPLICATES');
{
  const { state, rpc, putJson } = fresh();
  const base = { id: S, shortId: S, lineUserId: S, name: 'Manual', displayName: 'Manual', balance: 0, registeredAt: 1000 };
  await putJson('PLAYERS_LIST', [{ ...base, accountId: 'one' }, { ...base, accountId: 'two' }]);
  const del = await rpc('adminDeletePlayer', [S, { accountId: 'one', registeredAt: 1000 }]);
  const left = JSON.parse(await state.get('PLAYERS_LIST') || '[]').length;
  check('the refusal names duplicate rows to check (not a bare reason code); both rows stay',
    del.success === false && del.directoryConflict === true && /ซ้ำ/.test(del.error || '') && !/owner_review/.test(del.error || '') && left === 2, JSON.stringify({ del, left }));
}

console.log('\nROUND 55 LOW · A STORED OPENING TIME BELOW ZERO IS REPORTED AS BAD DATA, NOT AS AN OLD SCREEN');
{
  const { rpc, profile, putJson } = fresh();
  await putJson('USER_' + S, { shortId: S, lineUserId: S, displayName: 'Broken', balance: 500, accountId: '', registeredAt: -1 });
  const shown = ((await rpc('getDashboardData', [])).players || []).find((p) => p.shortId === S || p.id === S);
  const sent = { accountId: shown?.accountId || '', registeredAt: shown?.registeredAt || 0 };
  const r = await rpc('adminUpdatePlayerName', [S, 'Fixed', sent]);
  check('the console\'s own call for such a player says the data must be fixed (refreshing will not help); nothing changes',
    r.success === false && r.accountDataInvalid === true && !/รีเฟรช/.test(r.error || '') && (await profile(S))?.displayName === 'Broken', JSON.stringify({ sent, r }));
  const old = await rpc('adminUpdatePlayerName', [S, 'Fixed', {}]);
  check('control: a call with no account at all is still asked to reload', old.success === false && old.refreshRequired === true && !old.accountDataInvalid, JSON.stringify(old));
}

console.log('\nROUND 59 · A FACTORY RESET THAT RESUMES AN OLDER CLOSE CHECKS THE LIST FIRST');
// A close left behind by an earlier version (failed, or running and stale)
// with nothing deleted yet: the list still holds the entries the reset would wipe.
async function resumeOver({ status = null, closing = {}, listGone = false, wipedAfter = false, parked = false } = {}) {
  const { state, rpc, profile } = fresh();
  const PIN = '7391';
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetPlayerBank', [S, ...BANK, refOf(await profile(S))]);
  const row = ((await rpc('adminListPayouts', ['device-0000000001'])).players || []).find((p) => p.playerId === S);
  const res = await rpc('adminReservePayout', [S, 500, 'req-resume-' + String(status), true, row?.destRev]);
  const id = res.payout?.id;
  if (status !== 'reserved') {
    const list = JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]').map((t) => (t && t.id === id ? { ...t, status } : t));
    await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
  }
  if (listGone) await state.delete('TRANSACTIONS_LIST');
  await rpc('adminSetDangerPin', [PIN]);
  const at = Date.now() - 60 * 60_000;
  await state.put('LEDGER_CLOSING', JSON.stringify({ closeId: 'old-close', at, state: 'failed', ...closing }));
  if (wipedAfter) await state.put('LEDGER_PERIOD_START', String(at + 1000));
  if (parked) await state.put('CLOSE_DEFERRED_TXOLDPARK01', JSON.stringify({ id: 'TXOLDPARK01', playerId: S, playerName: 'First', status: 'escalated', type: 'deposit', requestedAmount: 70, createdAt: at }));
  const reset = await rpc('resetGoogleSheetsDatabase', [PIN]);
  const listAfter = JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]');
  const closingAfter = await state.get('LEDGER_CLOSING');
  const move = await rpc('adminSetPlayerBalance', [S, 900, '', 0, refOf(await profile(S))]);
  return { res, id, reset, player: await profile(S), kept: listAfter.some((t) => t && t.id === id), record: await state.get('TXREC_' + id),
    closingAfter, move, restored: listAfter.some((t) => t && t.id === 'TXOLDPARK01') };
}
{
  const n = await resumeOver({ status: null });
  check('old failed close, an entry whose status is null: refused and named; player, entry and record stay',
    n.reset.success === false && Array.isArray(n.reset.openEntries) && n.reset.openEntries.some((t) => t.id === n.id) && Boolean(n.player) && n.kept && Boolean(n.record),
    JSON.stringify({ reset: n.reset, player: Boolean(n.player), kept: n.kept, record: Boolean(n.record) }).slice(0, 300));
  check('  the old close is called off: the freeze is lifted so the entry can be fixed, and money moves again',
    n.reset.cancelledClose === true && n.closingAfter === null && n.move.success !== false && n.player?.balance === 900,
    JSON.stringify({ cancelled: n.reset.cancelledClose, closing: n.closingAfter, move: n.move, bal: n.player?.balance }).slice(0, 300));
  const r = await resumeOver({ status: 'reserved' });
  check('old failed close, a reservation still open: also refused and called off; nothing deleted',
    r.reset.success === false && r.reset.cancelledClose === true && Boolean(r.player) && r.kept && Boolean(r.record), JSON.stringify(r.reset).slice(0, 200));
  const run = await resumeOver({ status: 7, closing: { state: 'running', at: Date.now() - 60 * 60_000 } });
  check('old close left running (stale), status a number: refused and called off', run.reset.success === false && run.reset.cancelledClose === true && Boolean(run.player) && run.kept, JSON.stringify(run.reset).slice(0, 200));
  const pk = await resumeOver({ status: null, parked: true });
  check('  a deposit parked under the old close goes back into the list when it is called off', pk.reset.success === false && pk.restored === true && pk.closingAfter === null && pk.kept, JSON.stringify({ restored: pk.restored, closing: pk.closingAfter }));
  const w = await resumeOver({ status: null, wipedAfter: true });
  check('old close that already wiped the records, list still holding a bad entry: refused, list kept, money stays frozen',
    w.reset.success === false && w.reset.cancelledClose !== true && w.kept && w.closingAfter !== null && w.move.success === false,
    JSON.stringify({ reset: w.reset, kept: w.kept, closing: Boolean(w.closingAfter), move: w.move }).slice(0, 300));
  const wa = await resumeOver({ status: null, closing: { wipedAt: Date.now() - 30 * 60_000 } });
  check('close marked as wiped by this version, list still holding a bad entry: refused, list kept, money stays frozen',
    wa.reset.success === false && wa.reset.resumeBlocked === true && wa.kept && wa.closingAfter !== null && wa.move.success === false, JSON.stringify(wa.reset).slice(0, 200));
  const chain = await resumeOver({ status: null, wipedAfter: true, closing: { at: Date.now() - 10 * 60_000 - 1000, firstAt: Date.now() - 2 * 60 * 60_000 } });
  check('a resumed chain whose first close wiped before the last resume began: still seen as wiped (firstAt), not called off',
    chain.reset.success === false && chain.reset.resumeBlocked === true && chain.kept && chain.closingAfter !== null, JSON.stringify(chain.reset).slice(0, 200));
  const clean = await resumeOver({ status: 'success' });
  check('control: old close, list holds only finished entries: the reset resumes and completes', clean.reset.success === true && !clean.kept && clean.closingAfter === null, JSON.stringify(clean.reset).slice(0, 200));
  const gone = await resumeOver({ status: null, listGone: true });
  check('control: old close that already deleted the list: the reset resumes and completes', gone.reset.success === true && gone.closingAfter === null, JSON.stringify(gone.reset).slice(0, 200));
}

console.log('\nROUND 62 · A FACTORY RESET REFUSES A TRANSACTION LIST IT CANNOT READ AS A LIST');
// R61-02: a list stored as JSON that is not an array (or not JSON at all) was
// read as empty, so the reset went on and deleted it with everything else.
async function resetWithList(raw, { oldClose = null } = {}) {
  const { state, rpc, profile } = fresh();
  const PIN = '7391';
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetDangerPin', [PIN]);
  if (raw === undefined) await state.delete('TRANSACTIONS_LIST'); else await state.put('TRANSACTIONS_LIST', raw);
  // oldClose: the state an earlier close was left in, an hour ago.
  if (oldClose) await state.put('LEDGER_CLOSING', JSON.stringify({ closeId: 'old-close', at: Date.now() - 60 * 60_000, state: oldClose }));
  const reset = await rpc('resetGoogleSheetsDatabase', [PIN]);
  const closingAfter = await state.get('LEDGER_CLOSING');
  const listAfter = await state.get('TRANSACTIONS_LIST');
  const player = await profile(S);
  // Only under an old close is a money movement tried, to see it is still
  // held. Without one it would write over a list that is not JSON (a fault
  // from before this round, backlog item 26), so it is not run there.
  // The balance the console shows (500) goes with the change, as it does.
  const move = oldClose ? await rpc('adminSetPlayerBalance', [S, 900, '', 500, refOf(player)]) : null;
  return { reset, player, listAfter, closingAfter, move };
}
{
  const obj = await resetWithList('{"notAnArray":true}');
  check('list stored as an object: the reset is refused and says the list cannot be read; nothing deleted, nothing frozen',
    obj.reset.success === false && obj.reset.listUnreadable === true && /อ่านเป็นรายการไม่ได้ ยังไม่ได้ล้างอะไร/.test(obj.reset.error || '') && !/ห้ามกดล้างซ้ำ/.test(obj.reset.error || '') && Boolean(obj.player) && obj.listAfter === '{"notAnArray":true}' && obj.closingAfter === null,
    JSON.stringify({ reset: obj.reset, player: Boolean(obj.player), list: obj.listAfter, closing: obj.closingAfter }).slice(0, 300));
  const txt = await resetWithList('not json');
  check('list that is not JSON: also refused, the stored text stays', txt.reset.success === false && txt.reset.listUnreadable === true && Boolean(txt.player) && txt.listAfter === 'not json' && txt.closingAfter === null, JSON.stringify({ reset: txt.reset, list: String(txt.listAfter).slice(0, 60) }).slice(0, 300));
  const num = await resetWithList('7');
  check('list stored as a number: also refused, the number stays', num.reset.success === false && num.reset.listUnreadable === true && Boolean(num.player) && num.listAfter === '7', JSON.stringify({ reset: num.reset, list: num.listAfter }).slice(0, 200));
  // JSON values that read as "nothing" (null, false, 0, ""): the same check
  // refuses them, so a later change cannot let them through as an empty list.
  const falsy = [];
  for (const raw of ['null', 'false', '0', '""']) falsy.push({ raw, r: await resetWithList(raw) });
  check('list stored as null, false, 0 or an empty string: each refused, each value stays',
    falsy.every(({ raw, r }) => r.reset.success === false && r.reset.listUnreadable === true && Boolean(r.player) && r.listAfter === raw && r.closingAfter === null),
    JSON.stringify(falsy.map(({ raw, r }) => ({ raw, ok: r.reset.success, unreadable: r.reset.listUnreadable, list: r.listAfter }))).slice(0, 400));
  const old = await resetWithList('{"notAnArray":true}', { oldClose: 'failed' });
  check('an older close resumed over such a list: refused (told not to run it again), the list stays, money stays frozen',
    old.reset.success === false && old.reset.listUnreadable === true && /ห้ามกดล้างซ้ำ/.test(old.reset.error || '') && old.listAfter === '{"notAnArray":true}' && old.closingAfter !== null && old.move.success === false && /\(closing\)/.test(old.move.error || ''),
    JSON.stringify({ move: old.move, list: old.listAfter, closing: Boolean(old.closingAfter) }).slice(0, 400));
  // A close still marked running but older than ten minutes is resumed too.
  const stale = await resetWithList('not json', { oldClose: 'running' });
  check('a close left running over a list that is not JSON: refused (told not to run it again), the text stays, money stays frozen',
    stale.reset.success === false && stale.reset.listUnreadable === true && /ห้ามกดล้างซ้ำ/.test(stale.reset.error || '') && stale.listAfter === 'not json' && stale.closingAfter !== null && stale.move.success === false && /\(closing\)/.test(stale.move.error || ''),
    JSON.stringify({ reset: stale.reset, move: stale.move, list: stale.listAfter, closing: Boolean(stale.closingAfter) }).slice(0, 400));
  const none = await resetWithList(undefined);
  check('control: no list stored at all: the reset goes ahead and completes', none.reset.success === true && !none.player && none.closingAfter === null, JSON.stringify(none.reset).slice(0, 200));
  const empty = await resetWithList('[]');
  check('control: an empty list: the reset goes ahead and completes', empty.reset.success === true && !empty.player, JSON.stringify(empty.reset).slice(0, 200));
}

console.log('\nROUND 64 · AN OPEN ENTRY WITH NO NAME AND NO ID IS NAMED BY ITS PLACE IN THE LIST');
// R63-04: a member that is not a transaction (a number, an empty object)
// still blocks the reset, but was shown as "undefined 0".
async function resetOverMembers(list, closing = null) {
  const { state, rpc, profile } = fresh();
  const PIN = '7391';
  await rpc('adminCreatePlayer', [S, 'First', 500]);
  await rpc('adminSetDangerPin', [PIN]);
  await state.put('TRANSACTIONS_LIST', JSON.stringify(list));
  if (closing) await state.put('LEDGER_CLOSING', JSON.stringify({ closeId: 'old-close', at: Date.now() - 60 * 60_000, state: 'failed', ...closing }));
  const reset = await rpc('resetGoogleSheetsDatabase', [PIN]);
  return { reset, player: await profile(S), listAfter: await state.get('TRANSACTIONS_LIST') };
}
{
  const named = { id: 'TXNAMED01', playerName: 'Named', status: 'pending', type: 'deposit', requestedAmount: 40 };
  const m = await resetOverMembers([null, 5, {}, named]);
  const oe = Array.isArray(m.reset.openEntries) ? m.reset.openEntries : [];
  // The console lists each entry as `${playerName || id}`.
  const shown = oe.map((t) => `${t.playerName || t.id}`);
  check('nameless entries: the reset is refused and each is named by its place (2 and 3); the named one keeps its name; no "undefined"',
    m.reset.success === false && oe.length === 3 && !/undefined/.test(m.reset.error || '') && !shown.some((x) => /undefined/.test(x))
      && /รายการที่ 2 ในรายการเงิน/.test(m.reset.error || '') && /รายการที่ 3 ในรายการเงิน/.test(m.reset.error || '') && /Named 40/.test(m.reset.error || '')
      && /รายการที่ 2 /.test(shown[0]) && /รายการที่ 3 /.test(shown[1]) && shown[2] === 'Named' && oe[2].id === 'TXNAMED01' && oe.map((t) => t.position).join() === '2,3,4'
      && Boolean(m.player) && m.listAfter === JSON.stringify([null, 5, {}, named]),
    JSON.stringify({ error: m.reset.error, shown }).slice(0, 400));
  const b = await resetOverMembers([7], { wipedAt: Date.now() - 30 * 60_000 });
  check('the same naming when a resume is blocked after the wipe',
    b.reset.success === false && b.reset.resumeBlocked === true && /รายการที่ 1 ในรายการเงิน/.test(b.reset.error || '') && !/undefined/.test(b.reset.error || '')
      && /รายการที่ 1 /.test(String(b.reset.openEntries?.[0]?.playerName)),
    JSON.stringify(b.reset).slice(0, 400));
  // R65-02: an id or a name that is an object is not shown as "[object Object]".
  // R65-01: an amount that is not a number is said to be unreadable, not 0.
  const o = await resetOverMembers([
    { id: { x: 1 }, status: 'pending', requestedAmount: 'abc' },
    { id: 'TXIDONLY1', playerName: { x: 1 }, status: 'pending', requestedAmount: 30 },
  ]);
  const oShown = (o.reset.openEntries || []).map((t) => `${t.playerName || t.id}`);
  check('an id or name that is an object: named by place or by the id that is text; an unreadable amount is said so',
    o.reset.success === false && !/object Object/.test(o.reset.error || '') && !oShown.some((x) => /object Object/.test(x))
      && /รายการที่ 1 ในรายการเงิน \(ไม่มีชื่อหรือรหัส\) ยอดอ่านไม่ได้/.test(o.reset.error || '') && /TXIDONLY1 30/.test(o.reset.error || '')
      && /รายการที่ 1 /.test(oShown[0] || '') && oShown[1] === 'TXIDONLY1' && o.reset.openEntries?.[0]?.amountReadable === false && o.reset.openEntries?.[1]?.amountReadable === true,
    JSON.stringify({ error: o.reset.error, shown: oShown }).slice(0, 400));
  // R65-03: the same naming when an older close is called off.
  // An older failed close that wiped nothing: the passed closing ({}) makes one.
  const cOld = await resetOverMembers([5], {});
  check('the same naming when an older close is called off',
    cOld.reset.success === false && cOld.reset.cancelledClose === true && /รายการที่ 1 ในรายการเงิน/.test(cOld.reset.error || '') && !/undefined/.test(cOld.reset.error || '')
      && /รายการที่ 1 /.test(String(cOld.reset.openEntries?.[0]?.playerName)),
    JSON.stringify(cOld.reset).slice(0, 400));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
