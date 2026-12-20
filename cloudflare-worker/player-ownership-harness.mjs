// Ownership checks before any player write (Codex audit Round 35: R34-01,
// R34-02, R34-03, R34-04, R34-06, R34-07, R34-08 and the reset-window notes).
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
console.log('\nR34-01 · A DIRECTORY-ONLY PLAYER AND A STALE LINK NEVER MOVE ANOTHER ACCOUNT');
for (const owner of ['PL123456', '']) {
  const label = owner ? 'manual entry names itself' : 'manual entry names no owner';
  const { state, rpc, profile, directory, putJson } = fresh();
  const u = L('999999', 'a');
  await rpc('adminCreatePlayer', [u, 'Line', 500]);                // LINE player PL999999, 500
  const dir = await directory();
  dir.push(manualEntry('PL123456', 500, owner));
  await putJson('PLAYERS_LIST', dir);
  await state.put('RAW_LINE_PL123456', u);                          // stale link to the LINE user
  outbound = [];
  const res = await rpc('adminSetPlayerBalance', ['PL123456', 600, '', 500]);
  check(`${label}: setting PL123456 is refused`, res.success === false, JSON.stringify(res));
  check('  the LINE player keeps 500', (await profile(u))?.balance === 500, (await profile(u))?.balance);
  check('  no LINE message to the LINE player', linePushes().length === 0);
}
{
  const { state, rpc, profile, directory, putJson } = fresh();
  const u = L('999999', 'a');
  await rpc('adminCreatePlayer', [u, 'Line', 0]);
  const dir = await directory();
  dir.push(manualEntry('PL123456', 500));
  await putJson('PLAYERS_LIST', dir);
  await state.put('RAW_LINE_PL123456', u);
  const del = await rpc('adminDeletePlayer', ['PL123456']);
  check('deleting the directory-only player with 500 is refused', del.success === false, JSON.stringify(del));
  check('  the LINE player is not deleted', Boolean(await profile(u)) && Boolean(await profile('PL999999')));
  check('  the directory still has both', (await directory()).length === 2, JSON.stringify(await directory()));
}
{
  const { state, rpc, profile, directory, putJson } = fresh();
  const u = L('999999', 'a');
  await rpc('adminCreatePlayer', [u, 'Line', 0]);
  const dir = await directory();
  dir.push(manualEntry('PL123456', 0));
  await putJson('PLAYERS_LIST', dir);
  await state.put('RAW_LINE_PL123456', u);
  // Even at 0 the records disagree (the link names a LINE user filed under
  // another id), so the delete is refused for review rather than guessed.
  const del = await rpc('adminDeletePlayer', ['PL123456']);
  check('deleting the directory-only player at 0 with a conflicting link is refused', del.success === false && del.identityConflict === true, JSON.stringify(del));
  check('  the LINE player and its keys stay', Boolean(await profile(u)) && Boolean(await profile('PL999999')) && (await state.get('RAW_LINE_PL999999')) === u);
  check('  nothing is removed from the directory', (await directory()).length === 2);
}
{
  // Without the stale link the same directory-only player at 0 is deleted alone.
  const { rpc, profile, directory, putJson } = fresh();
  const u = L('999999', 'a');
  await rpc('adminCreatePlayer', [u, 'Line', 0]);
  const dir = await directory();
  dir.push(manualEntry('PL123456', 0));
  await putJson('PLAYERS_LIST', dir);
  const del = await rpc('adminDeletePlayer', ['PL123456']);
  check('a directory-only player at 0 is deleted', del.success === true && del.removedFromDirectory === 1, JSON.stringify(del));
  const d = await directory();
  check('  only its row goes; the LINE player stays', d.length === 1 && d[0].lineUserId === u && Boolean(await profile(u)), JSON.stringify(d));
}
{
  // Renaming through the stale link renames nobody else.
  const { state, rpc, profile, directory, putJson } = fresh();
  const u = L('999999', 'a');
  await rpc('adminCreatePlayer', [u, 'Line', 0]);
  const dir = await directory();
  dir.push(manualEntry('PL123456', 0));
  await putJson('PLAYERS_LIST', dir);
  await state.put('RAW_LINE_PL123456', u);
  const ren = await rpc('adminUpdatePlayerName', ['PL123456', 'Hijack']);
  check('renaming PL123456 does not rename the LINE player', (await profile(u))?.displayName === 'Line', JSON.stringify([ren, (await profile(u))?.displayName]));
}
{
  // The same pair stays usable when the evidence agrees.
  const { rpc, profile } = fresh();
  const u = L('999999', 'a');
  await rpc('adminCreatePlayer', [u, 'Line', 500]);
  const ok = await rpc('adminSetPlayerBalance', ['PL999999', 600, '', 500]);
  check('a LINE player by its own short id is still adjusted', ok.success === true && (await profile(u))?.balance === 600, JSON.stringify(ok));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR34-02 · A LINE-ONLY CALL NEVER WRITES OVER A SHORT ID ANOTHER PLAYER HOLDS');
{
  const { env, rpc, profile, putJson } = fresh();
  await rpc('adminCreatePlayer', ['PL123456', 'Local', 500]);
  const u = L('777777', 'c');
  await putJson('USER_' + u, { shortId: 'PL123456', lineUserId: u, displayName: 'Line', balance: 40 });
  const r = await ledger(env, { balances: [{ lineUserId: u, delta: 10 }] });
  check('record case: refused as identity_conflict', r.ok === false && r.reason === 'identity_conflict', JSON.stringify(r));
  const loc = await profile('PL123456');
  check('  PL123456 still Local, 500', loc?.lineUserId === 'PL123456' && loc?.balance === 500, JSON.stringify(loc));
  check('  the LINE record still 40', (await profile(u))?.balance === 40);
}
{
  const { env, rpc, profile, directory, putJson } = fresh();
  await rpc('adminCreatePlayer', ['PL123456', 'Local', 500]);
  const u = L('777777', 'c');
  const dir = await directory();
  dir.push({ id: u, shortId: 'PL123456', lineUserId: u, name: 'Line', displayName: 'Line', balance: 40 });
  await putJson('PLAYERS_LIST', dir);
  const r = await ledger(env, { balances: [{ lineUserId: u, delta: 10 }], allowDirectoryFallback: true });
  check('directory case: refused as identity_conflict', r.ok === false && r.reason === 'identity_conflict', JSON.stringify(r));
  const loc = await profile('PL123456');
  check('  PL123456 still Local, 500', loc?.lineUserId === 'PL123456' && loc?.balance === 500, JSON.stringify(loc));
}
{
  // A profile save (rename, bank details) is held to the same rule.
  const { state, rpc, profile, putJson } = fresh();
  await rpc('adminCreatePlayer', ['PL123456', 'Local', 500]);
  const u = L('777777', 'c');
  await putJson('USER_' + u, { shortId: 'PL123456', lineUserId: u, displayName: 'Line', balance: 40 });
  const saved = await state.saveProfile(JSON.stringify({ shortId: 'PL123456', lineUserId: u, displayName: 'Renamed', balance: 40 }), JSON.stringify({ id: 'PL123456' }));
  check('saveProfile refuses to write over Local', saved === null && (await profile('PL123456'))?.displayName === 'Local', String(saved).slice(0, 120));
}
{
  // Agreeing records still work: LINE-only credit for a normal LINE player.
  const { env, rpc, profile } = fresh();
  const u = L('777777', 'c');
  await rpc('adminCreatePlayer', [u, 'Line', 40]);
  const r = await ledger(env, { balances: [{ lineUserId: u, delta: 10 }] });
  check('a normal LINE player is credited by LINE id', r.ok === true && (await profile(u))?.balance === 50, JSON.stringify(r));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR34-03 · THE DIRECTORY CAP NEVER DROPS A PLAYER THAT EXISTS NOWHERE ELSE');
for (const size of [4999, 5000, 5001]) {
  const { env, ctx, rpc, directory, putJson } = fresh();
  const rows = [{ id: 'PLM100000', shortId: 'PLM100000', lineUserId: 'PLM100000', name: 'Oldest', balance: 777 }];
  for (let i = 1; i < size; i++) rows.push({ id: `PLM${200000 + i}`, shortId: `PLM${200000 + i}`, lineUserId: `PLM${200000 + i}`, name: 'P', balance: 1 });
  await putJson('PLAYERS_LIST', rows);
  const got = await attempt(() => getOrCreatePlayerProfile(L(String(300000 + size), 'e'), env, ctx));
  const d = await directory();
  check(`${size} rows: the registration goes through`, Boolean(got.value), got.error);
  check(`  PLM100000 (777, nowhere else) is still listed`, d.some(e => e.shortId === 'PLM100000' && e.balance === 777), `rows ${d.length}`);
  check('  no directory-only row is lost', d.length === size + 1, `rows ${d.length}`);
  const again = await rpc('adminCreatePlayer', ['PLM100000', 'Reuse', 0]);
  check('  its id cannot be reused', again.success === false, JSON.stringify(again));
}
{
  // Rows that do have their own record may still be trimmed.
  const { state, env, ctx, profile, directory, putJson } = fresh();
  const rows = [];
  for (let i = 0; i < 5000; i++) rows.push({ id: `PLM${400000 + i}`, shortId: `PLM${400000 + i}`, lineUserId: `PLM${400000 + i}`, name: 'P', balance: 1 });
  await putJson('PLAYERS_LIST', rows);
  await putJson('USER_PLM400000', { shortId: 'PLM400000', lineUserId: 'PLM400000', displayName: 'Backed', balance: 1 });
  await getOrCreatePlayerProfile(L('400001', 'f'), env, ctx);
  const d = await directory();
  check('at the cap, a row backed by its own record makes room', d.length === 5000 && !d.some(e => e.shortId === 'PLM400000'), `rows ${d.length}`);
  check('  and that record itself is kept', (await profile('PLM400000'))?.displayName === 'Backed');
  void state;
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR34-04 · A LEGACY RECORD UNDER ANY SHORT ID IS FOUND BY ITS OWNER');
{
  const { env, ctx, rpc, profile, putJson } = fresh();
  const u = L('123456', 'a');
  await putJson('USER_PLABC999', { shortId: 'PLABC999', lineUserId: u, displayName: 'Legacy', balance: 500 });
  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('the LINE user gets the legacy account', got.value?.shortId === 'PLABC999' && Number(got.value?.balance) === 500, JSON.stringify(got));
  check('  no second account is created', !(await profile('PL123456')), JSON.stringify(await profile('PL123456')));
  check('  the record is filed under the LINE id from now on', (await profile(u))?.shortId === 'PLABC999');
  const made = await rpc('adminCreatePlayer', [u, 'Again', 0]);
  check('  the console cannot create a second one', made.success === false, JSON.stringify(made));
}
{
  const { env, ctx, profile, putJson } = fresh();
  const u = L('123456', 'a');
  await putJson('USER_PLABC999', { shortId: 'PLABC999', lineUserId: u, displayName: 'Legacy A', balance: 500 });
  await putJson('USER_PLXYZ111', { shortId: 'PLXYZ111', lineUserId: u, displayName: 'Legacy B', balance: 70 });
  outbound = [];
  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('two records naming the same owner: stopped for review', Boolean(got.error), JSON.stringify(got));
  check('  nothing created, balances untouched', !(await profile(u)) && !(await profile('PL123456')) &&
    (await profile('PLABC999')).balance === 500 && (await profile('PLXYZ111')).balance === 70);
  check('  no message sent', linePushes().length === 0);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR34-06 · A CONFIRMED-LATE ENTRY IS NEVER DROPPED FROM THE MIRROR SILENTLY');
{
  const { state, rpc, settle } = fresh({ gas: true });
  outbound = [];
  const real = state.txn.bind(state);
  state.txn = async (spec) => {
    const out = await real(spec);
    // The permanent record cannot be read back afterwards.
    for (const id of Object.keys(JSON.parse(out).transactions || {})) await state.delete('TXREC_' + id);
    throw new Error('Network connection lost.');
  };
  const res = await rpc('adminCreatePlayer', ['PL350001', 'Late', 50]);
  state.txn = real;
  await settle();
  const tx = mirrorsOf('mirrorTransaction');
  check('created late with 50', res.success === true && res.confirmedLate === true, JSON.stringify(res));
  check('  the starting entry still reaches the mirror', tx.length === 1 && tx[0].body.args[4] === 50, JSON.stringify(tx.map(t => t.body.args)));
}
{
  const { state, env } = fresh({ gas: true });
  outbound = [];
  const out = await mirrorRecovered(env, { committed: true, transactions: ['ADJGONE1'], balances: [] });
  const failures = JSON.parse(await state.get('SHEET_SYNC_FAILURES') || '[]');
  check('an entry with no record and no copy is logged as pending', failures.some(f => String(f.label).includes('ADJGONE1')), JSON.stringify(failures));
  check('  and reported to the caller', out && out.pending === 1, JSON.stringify(out));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR34-07 · A MALFORMED LINE ID IS NEVER A MONEY OR MESSAGE TARGET');
{
  const { rpc, profile, putJson } = fresh();
  const bad = 'Uabc12345';
  const rec = { shortId: 'PLABC123', lineUserId: bad, displayName: 'Odd', balance: 500 };
  await putJson('USER_' + bad, rec);
  await putJson('USER_PLABC123', rec);
  outbound = [];
  const byShort = await rpc('adminSetPlayerBalance', ['PLABC123', 700, '', 500]);
  check('by short id: refused', byShort.success === false, JSON.stringify(byShort));
  const byId = await rpc('adminSetPlayerBalance', [bad, 700, '', 500]);
  check('by the malformed id: refused', byId.success === false, JSON.stringify(byId));
  check('  balance still 500, no message', (await profile('PLABC123')).balance === 500 && linePushes().length === 0);
}
{
  // An old two-letter short id that happens to start with U is not a LINE id.
  const { rpc, profile, putJson } = fresh();
  const rec = { shortId: 'UA123456', lineUserId: 'UA123456', displayName: 'OldU', balance: 100 };
  await putJson('USER_UA123456', rec);
  outbound = [];
  const res = await rpc('adminSetPlayerBalance', ['UA123456', 150, '', 100]);
  check('legacy short id UA123456 can still be adjusted', res.success === true && (await profile('UA123456')).balance === 150, JSON.stringify(res));
  check('  and no LINE message is addressed to it', linePushes().length === 0);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR34-08 · A CONFIRMED-LATE ANSWER SHOWS WHAT THAT EDIT SET');
{
  const { state, env, rpc, settle } = fresh({ gas: true });
  await rpc('adminCreatePlayer', ['PL380001', 'Late', 0]);
  await settle();
  const real = state.txn.bind(state);
  state.txn = async (spec) => {
    await real(spec);
    state.txn = real;
    await ledger(env, { balances: [{ shortId: 'PL380001', delta: 50 }] });   // another move lands first
    throw new Error('Network connection lost.');
  };
  const res = await rpc('adminSetPlayerBalance', ['PL380001', 100, '', 0]);
  state.txn = real;
  check('confirmed late', res.success === true && res.confirmedLate === true, JSON.stringify(res));
  check('  balance is what the edit set (100)', res.balance === 100, JSON.stringify(res));
  check('  the current figure is given separately (150)', res.currentBalance === 150, JSON.stringify(res));
}
{
  const { db, state, rpc } = fresh();
  await rpc('adminCreatePlayer', ['PL380002', 'Void', 0]);
  const real = state.txn.bind(state);
  state.txn = async () => { throw new Error('Network connection lost.'); };
  await rpc('adminSetPlayerBalance', ['PL380002', 100, '', 0]);
  state.txn = real;
  // The create above left its own committed receipt; the void marker is the other one.
  const marks = db.prepare("SELECT v, exp FROM state WHERE k GLOB 'CLAIM_ADMINOP_*'").all().filter(m => JSON.parse(m.v).void === true);
  check('a void receipt marker expires like a committed one', marks.length === 1 && Number(marks[0].exp) > Date.now(), JSON.stringify(marks));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nRESET WINDOW · NO PLAYER IS CREATED WHILE THE LEDGER IS CLOSING');
{
  const { state, env, ctx, profile } = fresh();
  const begin = JSON.parse(await state.periodClose('begin'));
  const u = L('555555', 'a');
  const during = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('registration during a Factory Reset is refused', Boolean(during.error) && !(await profile(u)), JSON.stringify(during));
  const saved = await state.saveProfile(JSON.stringify({ shortId: 'PL555556', lineUserId: 'PL555556', displayName: 'X', balance: 0 }), JSON.stringify({ id: 'PL555556' }));
  check('  a new profile save is refused too', saved === null && !(await profile('PL555556')));
  await state.periodClose('end', JSON.stringify({ closeId: begin.closeId }));
  const after = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('  after the reset ends it works', after.value?.lineUserId === u, JSON.stringify(after));
}
{
  const { state, rpc, settle } = fresh({ gas: true });
  await rpc('adminSetDangerPin', ['5839']);
  const real = state.periodClose.bind(state);
  state.periodClose = async (action, arg) => { if (action === 'fence') throw new Error('Network connection lost.'); return real(action, arg); };
  outbound = [];
  const reset = await rpc('resetGoogleSheetsDatabase', ['5839']);
  state.periodClose = real;
  await settle();
  check('no fence: the sheet is not cleared', !outbound.some(o => o.body?.functionName === 'resetGoogleSheetsDatabase'), JSON.stringify(outbound.map(o => o.body?.functionName)));
  check('  and the answer says so', typeof reset.sheetsWarning === 'string' && reset.sheetsWarning.length > 0, JSON.stringify(reset).slice(0, 300));
}
{
  // Every profile save carries a fresh revision back to the caller.
  const { rpc, settle, putJson } = fresh({ gas: true });
  await putJson('USER_PL390001', { shortId: 'PL390001', lineUserId: 'PL390001', displayName: 'NoRev', balance: 5 });
  outbound = [];
  await rpc('adminUpdatePlayerName', ['PL390001', 'Named']);
  await settle();
  const v = mirrorsOf('adminSetPlayerBalance').map(o => Number(o.body.args[4]));
  check('a rename of a record with no revision is mirrored with a ledger revision', v.length >= 1 && v.every(x => x > 1e12), JSON.stringify(v));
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
