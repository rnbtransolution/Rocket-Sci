// Owner binding, batch conflicts, atomic delete, directory trim, legacy
// lookup and unreadable records (Codex audit Round 37: R36-01 to R36-06,
// R36-08).
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store; LINE and the Apps Script mirror are a recording fetch stub. Run with
// Node 22.13+ from cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export {getOrCreatePlayerProfile, ledger, mirrorRecovered} from './src/queueHandler.ts';`,
    resolveDir: process.cwd(),
  },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { default: worker, RocketStateDO, getOrCreatePlayerProfile, ledger, mirrorRecovered } = mod.exports;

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
    // The shim's own list read refreshes the LINE quota; only the command's
    // traffic is what the checks look at, so that read leaves no trace.
    args = await shownAccount(functionName, args || [], async (fn, a) => { const keep = outbound.length; const r = await rpc(fn, a); outbound.length = keep; return r; });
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

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-01 · A RECORD UNDER ONE LINE ID THAT NAMES ANOTHER OWNER IS NEVER USED');
const S = 'PL123456';
const A = L('123456', 'b'), B = L('123456', 'a');
{
  const { rpc, profile, putJson } = fresh();
  await putJson('USER_' + A, { shortId: S, lineUserId: B, displayName: 'A?', balance: 500 });
  await putJson('USER_' + B, { shortId: S, lineUserId: B, displayName: 'B', balance: 777 });
  outbound = [];
  const res = await rpc('adminSetPlayerBalance', [A, 550, '', 500]);
  check('setting A is refused', res.success === false, JSON.stringify(res));
  check('  A stays 500 and B stays 777', (await profile(A))?.balance === 500 && (await profile(B))?.balance === 777, JSON.stringify([(await profile(A))?.balance, (await profile(B))?.balance]));
  check('  no LINE message', linePushes().length === 0);
}
{
  const { env, ctx, profile, putJson } = fresh();
  await putJson('USER_' + A, { shortId: S, lineUserId: B, displayName: 'A?', balance: 500 });
  const got = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('registering A is stopped for review, not answered with B\'s account', Boolean(got.error) && /owner_review/.test(got.error), JSON.stringify(got));
  check('  USER_A unchanged, no USER_B made', (await profile(A))?.lineUserId === B && (await profile(A))?.balance === 500 && !(await profile(B)));
  const r = await ledger(env, { balances: [{ lineUserId: A, delta: 10 }] });
  check('a +10 by A is refused and creates no record for B', r.ok === false && !(await profile(B)) && (await profile(A))?.balance === 500, JSON.stringify(r));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-02 · TWO PLAYERS IN ONE COMMIT NEVER WRITE THE SAME KEY');
for (const order of [[A, B], [B, A]]) {
  const { env, profile, directory, putJson } = fresh();
  await putJson('USER_' + A, { shortId: S, lineUserId: A, displayName: 'A', balance: 500 });
  await putJson('USER_' + B, { shortId: S, lineUserId: B, displayName: 'B', balance: 70 });
  const r = await ledger(env, { balances: order.map((u) => ({ lineUserId: u, delta: u === A ? 10 : 20 })) });
  const label = order[0] === A ? 'A then B' : 'B then A';
  check(`${label}: refused as identity_conflict`, r.ok === false && r.reason === 'identity_conflict', JSON.stringify(r).slice(0, 200));
  check('  A 500, B 70, no PL123456 record, directory untouched', (await profile(A)).balance === 500 && (await profile(B)).balance === 70 && !(await profile(S)) && (await directory()).length === 0);
}
{
  // Two players who share nothing are still credited together.
  const { env, rpc, profile } = fresh();
  const C = L('222222', 'c'), D = L('333333', 'd');
  await rpc('adminCreatePlayer', [C, 'C', 10]);
  await rpc('adminCreatePlayer', [D, 'D', 10]);
  const r = await ledger(env, { balances: [{ lineUserId: C, delta: 1 }, { lineUserId: D, delta: 2 }] });
  check('two unrelated players in one commit still work', r.ok === true && (await profile(C)).balance === 11 && (await profile(D)).balance === 12, JSON.stringify(r).slice(0, 200));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-03 · AN ORDER OPENED WHILE A DELETE RUNS STOPS THE DELETE');
const order = (no, by) => ({ orderNumber: no, creatorId: by, status: 'pending_match', amount: 50 });
{
  const { state, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', [S, 'Local', 0]);
  const real = state.deletePlayer.bind(state);
  // The order lands just before the step that actually deletes.
  state.deletePlayer = async (input, dryRun) => {
    if (!dryRun) await state.put('PENDING_ORDERS_LIST', JSON.stringify([order('T1', S)]));
    return real(input, dryRun);
  };
  const del = await rpc('adminDeletePlayer', [S]);
  state.deletePlayer = real;
  check('the delete is refused', del.success === false, JSON.stringify(del));
  check('  the player is still there', Boolean(await profile(S)));
}
{
  const { state, rpc, profile } = fresh();
  const u = L('444444', 'e');
  await rpc('adminCreatePlayer', [u, 'Line', 0]);
  await state.put('MATCHED_ORDERS_LIST', JSON.stringify([{ orderNumber: 'T2', matcherLineUserId: u, status: 'matched' }]));
  const del = await rpc('adminDeletePlayer', ['PL444444']);
  check('a matched order by the LINE id stops the delete', del.success === false && Boolean(await profile(u)), JSON.stringify(del));
}
{
  const { state, rpc, profile } = fresh();
  await rpc('adminCreatePlayer', [S, 'Local', 0]);
  await state.put('PENDING_ORDERS_LIST', '[{"orderNumber":"T3","creatorId":');
  const del = await rpc('adminDeletePlayer', [S]);
  check('an unreadable order list stops the delete', del.success === false && Boolean(await profile(S)), JSON.stringify(del));
}
{
  const { rpc, profile } = fresh();
  await rpc('adminCreatePlayer', [S, 'Local', 0]);
  const del = await rpc('adminDeletePlayer', [S]);
  check('with nothing open the delete still works', del.success === true && !(await profile(S)), JSON.stringify(del));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-04 · A ROW IS TRIMMED ONLY WHEN ITS RECORD IS THE SAME PLAYER');
{
  const { env, ctx, directory, putJson } = fresh();
  const rows = [{ id: 'PLM100000', shortId: 'PLM100000', lineUserId: 'PLM100000', name: 'Oldest', balance: 777 }];
  for (let i = 1; i < 5000; i++) rows.push({ id: `PLM${200000 + i}`, shortId: `PLM${200000 + i}`, lineUserId: `PLM${200000 + i}`, name: 'P', balance: 1 });
  await putJson('PLAYERS_LIST', rows);
  await putJson('USER_PLM100000', { shortId: 'PLM100000', lineUserId: L('100000', 'c'), displayName: 'Other owner', balance: 0 });
  await attempt(() => getOrCreatePlayerProfile(L('500001', 'f'), env, ctx));
  const d = await directory();
  check('the 777 row is kept when the record under its id names another owner', d.some((e) => e.shortId === 'PLM100000' && e.balance === 777), `rows ${d.length}`);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-05 · EVERY RECORD OF A LINE USER IS COUNTED BEFORE ONE IS CHOSEN');
{
  const { env, ctx, profile, putJson } = fresh();
  await putJson('USER_PL123456', { shortId: 'PL123456', lineUserId: A, displayName: 'Small', balance: 40 });
  await putJson('USER_PL999999', { shortId: 'PL999999', lineUserId: A, displayName: 'Big', balance: 500 });
  const got = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('a candidate id and another id both naming A: stopped for review', Boolean(got.error) && /owner_review/.test(got.error), JSON.stringify(got));
  check('  nothing filed under A, both records as they were', !(await profile(A)) && (await profile('PL123456')).balance === 40 && (await profile('PL999999')).balance === 500);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-06 · AN UNREADABLE RECORD IS NEVER WRITTEN OVER');
{
  const { state, env, ctx } = fresh();
  const raw = '{"balance":777,';
  await state.put('USER_' + A, raw);
  const got = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('registration over an unreadable USER_ record is refused', Boolean(got.error), JSON.stringify(got));
  check('  the raw text is kept', (await state.get('USER_' + A)) === raw);
}
{
  const { state, env, ctx } = fresh();
  const raw = '[{"balance":777,';
  await state.put('PLAYERS_LIST', raw);
  const got = await attempt(() => getOrCreatePlayerProfile(A, env, ctx));
  check('registration with an unreadable directory is refused', Boolean(got.error), JSON.stringify(got));
  check('  the directory text is kept', (await state.get('PLAYERS_LIST')) === raw);
}
{
  const { state, env, rpc } = fresh();
  await rpc('adminCreatePlayer', [S, 'Local', 10]);
  const raw = '[{"balance":777,';
  await state.put('PLAYERS_LIST', raw);
  const r = await ledger(env, { balances: [{ shortId: S, delta: 5 }] });
  check('a ledger commit with an unreadable directory is refused', r.ok === false, JSON.stringify(r).slice(0, 200));
  check('  the directory text is kept', (await state.get('PLAYERS_LIST')) === raw);
  const saved = await state.saveProfile(JSON.stringify({ shortId: S, lineUserId: S, displayName: 'X', balance: 10 }), JSON.stringify({ id: S }));
  check('  a profile save is refused too', saved === null && (await state.get('PLAYERS_LIST')) === raw);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR36-08 · THE CONSOLE NEVER CLEARS THE SHEET ALONE');
{
  const { readFileSync } = await import('node:fs');
  const app = readFileSync('../App.jsx', 'utf8');
  const list = app.match(/if \(functionName\.startsWith\('adminBroadcast'\) \|\| \[([\s\S]*?)\]\.includes\(functionName\)\) throw fetchErr;/);
  check('resetGoogleSheetsDatabase is not sent to Apps Script when the Worker cannot be reached', Boolean(list) && list[1].includes("'resetGoogleSheetsDatabase'"));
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
