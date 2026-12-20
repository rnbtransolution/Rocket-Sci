// Player edits, refund parties, create shortcuts, delete coverage, legacy
// links, bad balances, the no-ledger save and conflicting reads (Codex audit
// Round 39: R38-01 to R38-08).
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store; LINE and the Apps Script mirror are a recording fetch stub. Run with
// Node 22.13+ from cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export {getOrCreatePlayerProfile, ledger, savePlayerProfile, storedProfileOf, getPlayersList} from './src/queueHandler.ts';`,
    resolveDir: process.cwd(),
  },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { default: worker, RocketStateDO, getOrCreatePlayerProfile, ledger, savePlayerProfile, storedProfileOf, getPlayersList } = mod.exports;

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 400) : '')); }
};
const logLine = console.log;
console.warn = () => {}; console.error = () => {};
console.log = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('[RocketStateDO]')) return; logLine(...a); };

// Outbound calls (LINE, Apps Script) are recorded, never sent.
let outbound = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (_) { body = init.body; }
  outbound.push({ url: u, body });
  if (u.startsWith('https://gas.test')) {
    return new Response(JSON.stringify({ success: true, data: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const linePushes = () => outbound.filter(o => o.url.includes('api.line.me'));
const mirrorsOf = (kind) => outbound.filter(o => o.body?.functionName === kind);

function fresh({ gas = false } = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(query, ...args) {
    if (query.includes('CREATE TABLE')) return db.exec(query);
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
  } };
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); }, storage: { sql, setAlarm() {}, transactionSync: fn => fn() } };
  const kv = { list: async () => ({ keys: [], list_complete: true }), put: async () => {}, get: async () => null, delete: async () => {} };
  const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789',
    ROCKET_STATE: { getByName: () => state }, LINE_CHANNEL_ACCESS_TOKEN: 'token',
    ...(gas ? { GAS_FALLBACK_URL: 'https://gas.test/exec' } : {}) };
  const state = new RocketStateDO(ctx, env);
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
  const directory = async () => JSON.parse(await state.get('PLAYERS_LIST') || '[]');
  const putJson = (k, v) => state.put(k, JSON.stringify(v));
  return { db, state, env, ctx, rpc, settle, profile, directory, putJson };
}
const L = (six, fill) => 'U' + fill.repeat(26) + six;           // a well-formed LINE id
const attempt = async (fn) => { try { return { value: await fn() }; } catch (e) { return { error: String(e?.message || e) }; } };
const manualEntry = (id, balance, owner = id) => ({ id, shortId: id, lineUserId: owner, name: 'Manual', displayName: 'Manual', balance });

const S = 'PL123456', T = 'PL999999';
const A = L('123456', 'b'), B = L('123456', 'a');
const rec = (short, balance, owner, extra = {}) => ({ shortId: short, lineUserId: owner, displayName: 'P' + balance, balance, ...extra });

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-01 · A NAME OR BANK EDIT CHANGES ONLY THE PLAYER ASKED FOR');
{
  const { rpc, profile, putJson } = fresh();
  await putJson('USER_' + S, rec(S, 500, A));
  await putJson('USER_' + A, rec(T, 500, B));
  await putJson('USER_' + B, rec(T, 777, B, { accountNumber: '99999' }));
  const r = await rpc('adminSetPlayerBank', [S, 'TEST', '11111', 'NEW']);
  check('bank edit by short id whose LINE record names someone else: refused', r.success === false, JSON.stringify(r));
  check('  B keeps account 99999, nothing written under A or S', (await profile(B)).accountNumber === '99999' && !(await profile(A)).accountNumber && !(await profile(S)).accountNumber);
}
{
  const { rpc, profile, putJson } = fresh();
  await putJson('USER_' + A, rec(S, 500, B));
  await putJson('USER_' + B, rec(S, 777, B, { displayName: 'Bee' }));
  const bank = await rpc('adminSetPlayerBank', [A, 'TEST', '11111', 'NEW']);
  const name = await rpc('adminUpdatePlayerName', [A, 'NEW']);
  check('bank edit by a LINE id whose record names B: refused', bank.success === false, JSON.stringify(bank));
  check('rename by that LINE id: refused', name.success === false, JSON.stringify(name));
  check('  B keeps its name, account and 777', (await profile(B)).displayName === 'Bee' && !(await profile(B)).accountNumber && (await profile(B)).balance === 777);
}
{
  const { rpc } = fresh();
  const r = await rpc('adminSetPlayerBank', ['PLM404040', 'TEST', '11111', 'NEW']);
  check('bank edit for a player that does not exist reports failure', r.success === false && r.playerNotFound === true, JSON.stringify(r));
}
{
  const { rpc, profile } = fresh();
  const u = L('555555', 'c');
  await rpc('adminCreatePlayer', [u, 'Line', 30]);
  await rpc('adminCreatePlayer', ['PLM300300', 'Local', 20]);
  const a = await rpc('adminSetPlayerBank', ['PL555555', 'KBANK', '1234567890', 'Line Name']);
  const b = await rpc('adminSetPlayerBank', [u, 'SCB', '2222222222', 'Line Name']);
  const c = await rpc('adminUpdatePlayerName', ['PLM300300', 'Renamed']);
  const pu = await profile(u), ps = await profile('PL555555'), pm = await profile('PLM300300');
  check('normal edits still work by short id, LINE id and for a hand-made player', a.success && b.success && c.success, JSON.stringify([a, b, c]));
  check('  both keys of the LINE player agree, balances untouched', pu.accountNumber === '2222222222' && ps.accountNumber === '2222222222' && pu.previousBank?.accountNumber === '1234567890' && pu.bankUpdatedBy === 'admin' && pu.balance === 30);
  check('  rename stored, credit 20 kept', pm.displayName === 'Renamed' && pm.balance === 20);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-02 · A REFUND CREDITS EVERY STAKE OR DOES NOT CLOSE THE ORDER');
{
  const { env, profile, putJson, state } = fresh();
  await putJson('USER_' + A, rec(S, 500, A)); await putJson('USER_' + S, rec(S, 500, A));
  await putJson('USER_' + B, rec(T, 70, B)); await putJson('USER_' + T, rec(T, 70, B));
  await putJson('ORDER_X1', { orderNumber: 'X1', status: 'matched', amount: 100, creatorLineUserId: A, matcherLineUserId: B });
  const r = await ledger(env, { orders: [{ orderNumber: 'X1', refund: true }] });
  const o = JSON.parse(await state.get('ORDER_X1'));
  check('parties named only by LINE id: both credited 100', r.ok === true && (await profile(A)).balance === 600 && (await profile(B)).balance === 170 && o.status === 'cancelled', JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson, state } = fresh();
  await putJson('USER_' + A, rec(S, 500, A)); await putJson('USER_' + S, rec(S, 500, A));
  await putJson('ORDER_X2', { orderNumber: 'X2', status: 'matched', amount: 100, creatorId: S, creatorLineUserId: A });
  const r = await ledger(env, { orders: [{ orderNumber: 'X2', refund: true }] });
  const o = JSON.parse(await state.get('ORDER_X2'));
  check('a matched order with no matcher on record: refused, order still matched', r.ok === false && o.status === 'matched' && (await profile(A)).balance === 500, JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile, putJson, state } = fresh();
  await putJson('ORDER_X3', { orderNumber: 'X3', status: 'pending_match', amount: 100 });
  const r = await ledger(env, { orders: [{ orderNumber: 'X3', refund: true }] });
  check('an open order with no creator on record: refused', r.ok === false && JSON.parse(await state.get('ORDER_X3')).status === 'pending_match', JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-03 · A PLAYER CREATED IN A COMMIT TAKES ONLY CREDITS MEANT FOR THEM');
{
  const { env, profile, putJson } = fresh();
  await putJson('USER_' + A, rec(T, 500, A));
  const r = await ledger(env, { create: { profile: { shortId: S, lineUserId: B } }, balances: [{ shortId: S, lineUserId: A, delta: 100 }] });
  check('credit for S/A beside a create of S/B: refused', r.ok === false, JSON.stringify(r).slice(0, 200));
  check('  no B made, A still 500', !(await profile(B)) && (await profile(A)).balance === 500);
}
{
  const { env, profile, putJson } = fresh();
  await putJson('USER_' + A, rec(T, 500, A));
  await putJson('ORDER_X4', { orderNumber: 'X4', status: 'pending_match', amount: 100, creatorId: S, creatorLineUserId: A });
  const r = await ledger(env, { create: { profile: { shortId: S, lineUserId: B } }, orders: [{ orderNumber: 'X4', refund: true }] });
  check('a refund to S/A beside a create of S/B: refused', r.ok === false && !(await profile(B)), JSON.stringify(r).slice(0, 200));
}
{
  const { env, profile } = fresh();
  const r = await ledger(env, { create: { profile: { shortId: S, lineUserId: B } }, balances: [{ shortId: S, lineUserId: B, delta: 100 }] });
  check('create with its own starting credit still works', r.ok === true && (await profile(B)).balance === 100, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-04 · A DELETE SEES EVERY ORDER THAT STILL HOLDS A STAKE');
for (const [label, setup] of [
  ['an open order missing from every index', async (st) => st.put('ORDER_D1', JSON.stringify({ orderNumber: 'D1', status: 'pending_match', amount: 100, creatorId: 'PLM100100' }))],
  ['an order being refunded', async (st) => {
    const o = { orderNumber: 'D2', status: 'refunding', amount: 100, creatorId: 'PLM100100' };
    await st.put('ORDER_D2', JSON.stringify(o)); await st.put('PENDING_ORDERS_LIST', JSON.stringify([o]));
  }],
  ['an in-flight round whose order list is not a list', async (st) => st.put('IN_FLIGHT_ROUNDS', JSON.stringify([{ roundKey: 'R', matchedOrders: { a: 1 } }]))],
  ['an order record that cannot be read and names the player', async (st) => st.put('ORDER_D3', '{"creatorId":"PLM100100",')],
]) {
  const { state, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', ['PLM100100', 'Local', 0]);
  await setup(state);
  const del = await rpc('adminDeletePlayer', ['PLM100100']);
  check(`${label}: delete refused`, del.success === false && Boolean(await profile('PLM100100')), JSON.stringify(del));
}
{
  const { state, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', ['PLM100100', 'Local', 0]);
  await state.put('ORDER_D5', JSON.stringify({ orderNumber: 'D5', status: 'settled', amount: 100, creatorId: 'PLM100100' }));
  await state.put('ORDER_D6', JSON.stringify({ orderNumber: 'D6', status: 'matched_paired', amount: 100, creatorId: 'PLM100100' }));
  const del = await rpc('adminDeletePlayer', ['PLM100100']);
  check('finished orders and paired mirrors do not stop a delete', del.success === true && !(await profile('PLM100100')), JSON.stringify(del));
}
{
  const { state, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', ['PLM100100', 'Local', 0]);
  await state.put('ORDER_D7', JSON.stringify({ orderNumber: 'D7', status: 'pending_match', amount: 100, creatorId: 'PLM777777', note: 'see PLM100100' }));
  const del = await rpc('adminDeletePlayer', ['PLM100100']);
  check('another player\'s open order that merely mentions the id does not stop a delete', del.success === true && !(await profile('PLM100100')), JSON.stringify(del));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-05 · EVERY LINK AND RECORD OF A LINE USER IS COUNTED');
{
  const { env, ctx, profile, putJson, state } = fresh();
  await putJson('USER_' + T, rec(T, 500, ''));
  await state.put('RAW_LINE_' + T, A);
  await putJson('USER_PL777777', rec('PL777777', 40, A));
  const got = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('a legacy link outside the derived ids plus another record: stopped for review', Boolean(got.error) && /owner_review/.test(got.error), JSON.stringify(got).slice(0, 200));
  check('  nothing filed under A', !(await profile(A)));
}
{
  const { env, ctx, putJson } = fresh();
  await putJson('USER_' + A, rec(S, 110, A)); await putJson('USER_' + S, rec(S, 110, A));
  await putJson('USER_PL777777', rec('PL777777', 40, A));
  const got = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('a filed record plus another record naming the same user: stopped for review', Boolean(got.error) && /owner_review/.test(got.error), JSON.stringify(got).slice(0, 200));
}
{
  const { env, ctx } = fresh();
  const u = L('818181', 'd');
  const one = await getOrCreatePlayerProfile(u, env, ctx);
  const two = await getOrCreatePlayerProfile(u, env, ctx);
  check('an ordinary returning player is still found', one.shortId === two.shortId && two.lineUserId === u);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-06 · A BALANCE THAT IS NOT A NUMBER IS NEVER READ AS ZERO');
{
  const { env, state } = fresh();
  const raw = JSON.stringify(rec('PLM200200', 'bad', 'PLM200200'));
  await state.put('USER_PLM200200', raw);
  const r = await ledger(env, { balances: [{ shortId: 'PLM200200', delta: 10 }] });
  check('a +10 on balance "bad": refused, record kept', r.ok === false && (await state.get('USER_PLM200200')) === raw, JSON.stringify(r).slice(0, 200));
}
{
  const { state, rpc } = fresh();
  await rpc('adminCreatePlayer', ['PLM200200', 'Local', 0]);
  const p = JSON.parse(await state.get('USER_PLM200200')); p.balance = 'abc';
  await state.put('USER_PLM200200', JSON.stringify(p));
  const del = await rpc('adminDeletePlayer', ['PLM200200']);
  check('delete of a player whose balance reads "abc": refused', del.success === false && (await state.get('USER_PLM200200')) !== null, JSON.stringify(del));
}
{
  const { env, profile, putJson } = fresh();
  await putJson('USER_PLM200200', rec('PLM200200', '500', 'PLM200200'));
  const r = await ledger(env, { balances: [{ shortId: 'PLM200200', delta: 10 }] });
  check('an old balance stored as the text "500" still counts as 500', r.ok === true && (await profile('PLM200200')).balance === 510, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-07 · WITHOUT THE LEDGER STORE A SAVE WRITES ALL OR NOTHING');
{
  const store = new Map([['USER_PLM300300', '{broken'], ['PLAYERS_LIST', '{}']]);
  const kv = { list: async () => ({ keys: [], list_complete: true }), get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } };
  const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789' };
  const ok = await savePlayerProfile({ shortId: 'PLM300300', lineUserId: 'PLM300300', displayName: 'X', balance: 100 }, env);
  check('save over an unreadable record: false', ok === false);
  check('  record and directory both as they were', store.get('USER_PLM300300') === '{broken' && store.get('PLAYERS_LIST') === '{}', JSON.stringify([...store]));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR38-08 · A RECORD UNDER THE WRONG KEY IS NOT SHOWN AS AN ACCOUNT');
{
  const { env, rpc, putJson } = fresh();
  await putJson('USER_' + A, rec(S, 500, B));
  const read = await storedProfileOf(env, undefined, A);
  check('reading A does not answer with B', !read || read.lineUserId === A, JSON.stringify(read));
  const list = await getPlayersList(env);
  check('the player list does not show B at 500', !list.some((p) => p.lineUserId === B), JSON.stringify(list).slice(0, 200));
  const dash = await rpc('getDashboardData', []);
  const players = dash.players || dash.data?.players || [];
  check('the dashboard does not show B at 500', !players.some((p) => p.lineUserId === B), JSON.stringify(players).slice(0, 200));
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
