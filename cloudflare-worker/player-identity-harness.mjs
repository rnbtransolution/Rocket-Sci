// Player identity, confirmed-late mirroring and LINE id rules (Codex audit
// Round 33: R33-01, R33-02, R33-03, R33-05, R33-07). Offline: the real Worker
// and Durable Object code on an in-memory SQLite store; LINE and the Apps
// Script mirror are a recording fetch stub. Run with Node 22.13+ from
// cloudflare-worker.
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export {getOrCreatePlayerProfile, ledger} from './src/queueHandler.ts';`,
    resolveDir: process.cwd(),
  },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { default: worker, RocketStateDO, getOrCreatePlayerProfile, ledger } = mod.exports;

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 400) : '')); }
};
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.warn = () => {}; console.error = () => {};
const logLine = (...a) => quiet.log(...a);
console.log = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('[RocketStateDO]')) return; logLine(...a); };

// Outbound calls (LINE, Apps Script) are recorded, never sent.
let outbound = [];
let gasFailures = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (_) { body = init.body; }
  if (u.startsWith('https://gas.test')) {
    if (gasFailures > 0) { gasFailures--; outbound.push({ url: u, body, failed: true }); return new Response('down', { status: 500 }); }
    outbound.push({ url: u, body });
    return new Response(JSON.stringify({ success: true, data: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  outbound.push({ url: u, body });
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};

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
  const adjustments = async () => (JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]')).filter(t => t.slipRef === 'ADMIN_ADJUST');
  return { state, env, ctx, rpc, settle, profile, directory, adjustments };
}
const L = (six, fill) => 'U' + fill.repeat(26) + six;           // a well-formed LINE id
const attempt = async (fn) => { try { return { value: await fn() }; } catch (e) { return { error: String(e?.message || e) }; } };

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR33-01 · ID ALLOCATION NEVER TAKES AN EXISTING PLAYER');
{
  // Codex's case: PL123456 is stored; PLBB123456 is only in the directory.
  const { state, env, ctx, rpc, profile, directory } = fresh();
  check('fixture: hand-made PL123456 with 500', (await rpc('adminCreatePlayer', ['PL123456', 'Local', 500])).success === true);
  const dir = await directory();
  dir.push({ id: 'PLBB123456', shortId: 'PLBB123456', lineUserId: 'PLBB123456', name: 'DirOnly', displayName: 'DirOnly', balance: 777 });
  await state.put('PLAYERS_LIST', JSON.stringify(dir));

  const u = L('123456', 'b');                                     // last 8 = bb123456 → PLBB123456
  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  const p = got.value;
  check('LINE user gets a profile', Boolean(p), got.error);
  check('  not PL123456', p && p.shortId !== 'PL123456', p?.shortId);
  check('  not the directory-only PLBB123456', p && p.shortId !== 'PLBB123456', p?.shortId);
  check('  with 0 credit', p && Number(p.balance) === 0, p?.balance);
  const after = await directory();
  const bb = after.filter(e => e.shortId === 'PLBB123456' || e.id === 'PLBB123456');
  check('directory entry PLBB123456 still 777 and still DirOnly', bb.length === 1 && bb[0].balance === 777 && bb[0].displayName === 'DirOnly', JSON.stringify(bb));
  check('PL123456 still 500', (await profile('PL123456'))?.balance === 500);
  check('the returned profile is the stored one', p && (await profile(u))?.shortId === p.shortId);
}
{
  // Several occupied candidates in a row, each held a different way.
  const { state, env, ctx, profile, directory } = fresh();
  const other = L('cc123456', 'd').slice(0, 33);
  await state.put('USER_PL123456', JSON.stringify({ shortId: 'PL123456', lineUserId: 'PL123456', displayName: 'A', balance: 10 }));
  await state.put('PLAYERS_LIST', JSON.stringify([{ id: 'PLBB123456', shortId: 'PLBB123456', lineUserId: 'PLBB123456', name: 'B', balance: 20 }]));
  await state.put('RAW_LINE_PLBBBB123456', other);                // only a RAW_LINE link
  await state.put('USER_PLBBBBBB123456', JSON.stringify({ shortId: 'PLBBBBBB123456', displayName: 'Legacy', balance: 40 })); // no owner field
  const u = L('123456', 'b');
  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  const taken = ['PL123456', 'PLBB123456', 'PLBBBB123456', 'PLBBBBBB123456'];
  check('four occupied candidates are all skipped', got.value && !taken.includes(got.value.shortId), got.value?.shortId || got.error);
  check('  A, B and Legacy keep their credit', (await profile('PL123456')).balance === 10 &&
    (await directory()).find(e => e.shortId === 'PLBB123456')?.balance === 20 && (await profile('PLBBBBBB123456')).balance === 40);
  check('  the RAW_LINE link is not rewritten', (await state.get('RAW_LINE_PLBBBB123456')) === other);
}
{
  // The console's "add player" follows the same rules.
  const { state, rpc, directory } = fresh();
  await state.put('PLAYERS_LIST', JSON.stringify([
    { id: 'PL123456', shortId: 'PL123456', lineUserId: 'PL123456', name: 'A', balance: 500 },
    { id: 'PLBB123456', shortId: 'PLBB123456', lineUserId: 'PLBB123456', name: 'B', balance: 777 },
  ]));
  const u = L('123456', 'b');
  const made = await rpc('adminCreatePlayer', [u, 'New', 0]);
  check('admin create of a colliding LINE id succeeds on a free id', made.success === true && !['PL123456', 'PLBB123456'].includes(made.player?.shortId), JSON.stringify(made));
  const d = await directory();
  check('  both directory-only players intact', d.find(e => e.shortId === 'PL123456')?.balance === 500 && d.find(e => e.shortId === 'PLBB123456')?.balance === 777, JSON.stringify(d));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR33-07 · CONCURRENT REGISTRATION');
{
  const { env, ctx, profile, directory } = fresh();
  const ids = ['b', 'c', 'd', 'e', 'f', '1', '2', '3'].map(f => L('123456', f));
  const got = await Promise.all(ids.map(u => attempt(() => getOrCreatePlayerProfile(u, env, ctx))));
  const shorts = got.map(g => g.value?.shortId);
  check('8 LINE ids with the same last six all register', got.every(g => g.value), JSON.stringify(got.map(g => g.error).filter(Boolean)));
  check('  each with its own short id', new Set(shorts).size === ids.length, shorts.join(','));
  let stored = true;
  for (let i = 0; i < ids.length; i++) {
    const byLine = await profile(ids[i]);
    const byShort = shorts[i] ? await profile(shorts[i]) : null;
    if (!byLine || byLine.shortId !== shorts[i] || !byShort || byShort.lineUserId !== ids[i]) stored = false;
  }
  check('  every returned profile is stored under both keys', stored);
  check('  the directory lists each once', (await directory()).filter(e => ids.includes(e.lineUserId)).length === ids.length);
}
{
  const { env, ctx, directory } = fresh();
  const u = L('777777', 'a');
  const got = await Promise.all(Array.from({ length: 6 }, () => getOrCreatePlayerProfile(u, env, ctx)));
  check('the same LINE id registering 6 times at once gives one player', new Set(got.map(p => p.shortId)).size === 1);
  check('  listed once', (await directory()).filter(e => e.lineUserId === u).length === 1);
}
{
  // Admin "add player" and a LINE registration with the same last six, at once.
  const { env, ctx, rpc, profile } = fresh();
  const a = L('555555', 'a'), b = L('555555', 'b');
  const [made, reg] = await Promise.all([rpc('adminCreatePlayer', [a, 'Admin made', 300]), getOrCreatePlayerProfile(b, env, ctx)]);
  check('admin create and LINE registration both succeed', made.success === true && reg?.shortId, JSON.stringify(made));
  check('  on different short ids', made.player?.shortId !== reg.shortId, `${made.player?.shortId} ${reg.shortId}`);
  check('  admin-made keeps 300', (await profile(a))?.balance === 300);
  check('  registered one has 0 and is stored', (await profile(b))?.balance === 0 && (await profile(reg.shortId))?.lineUserId === b);
}
{
  // The store refuses the write: no usable account, no welcome.
  const { state, env, ctx, profile } = fresh();
  const u = L('888888', 'a');
  const refuse = async () => { throw new Error('storage refused'); };
  for (const m of ['registerLinePlayer', 'saveProfile']) if (typeof state[m] === 'function') state[m] = refuse;
  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('a refused registration is not returned as a player', Boolean(got.error), JSON.stringify(got.value));
  check('  nothing stored', (await profile(u)) === null);
}
{
  // The answer is lost after the store committed: the retry finds the same player.
  const { state, env, ctx, profile, directory } = fresh();
  const u = L('999999', 'a');
  const real = state.registerLinePlayer ? state.registerLinePlayer.bind(state) : null;
  if (real) {
    let once = true;
    state.registerLinePlayer = async (...a) => { const r = await real(...a); if (once) { once = false; throw new Error('Network connection lost.'); } return r; };
  }
  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('a lost answer is retried and gives the stored player', got.value && (await profile(u))?.shortId === got.value.shortId, got.error || JSON.stringify(got.value));
  check('  one player only', (await directory()).filter(e => e.lineUserId === u).length === 1);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR33-02 · A STALE RAW_LINE LINK NEVER HANDS OVER A HAND-MADE ACCOUNT');
{
  const { state, env, ctx, profile } = fresh();
  await state.put('USER_PL123456', JSON.stringify({ shortId: 'PL123456', lineUserId: 'PL123456', displayName: 'Local', balance: 500, updatedAt: 1 }));
  await state.put('PLAYERS_LIST', JSON.stringify([{ id: 'PL123456', shortId: 'PL123456', lineUserId: 'PL123456', name: 'Local', balance: 500 }]));
  const u = L('123456', 'e');
  await state.put('RAW_LINE_PL123456', u);                        // inconsistent link

  const spend = await ledger(env, { balances: [{ shortId: 'PL123456', lineUserId: u, delta: -50, requireSufficient: true }] }, ctx);
  check('debit for the LINE user against PL123456 is refused', spend.ok === false, JSON.stringify(spend.balances));
  check('  Local keeps 500', (await profile('PL123456')).balance === 500);
  const give = await ledger(env, { balances: [{ shortId: 'PL123456', lineUserId: u, delta: 50 }] }, ctx);
  check('credit for the LINE user via PL123456 is refused', give.ok === false, JSON.stringify(give.balances));
  check('  Local still 500', (await profile('PL123456')).balance === 500);

  const got = await attempt(() => getOrCreatePlayerProfile(u, env, ctx));
  check('the LINE user does not read Local', got.value && got.value.shortId !== 'PL123456' && Number(got.value.balance) === 0 && got.value.displayName !== 'Local', JSON.stringify(got));
  const saved = await state.saveProfile(JSON.stringify({ shortId: 'PL123456', lineUserId: u, displayName: 'Intruder', balance: 1 }), '{}');
  check('the LINE user cannot overwrite Local', saved === null && (await profile('PL123456')).displayName === 'Local');

  // Money for PL123456 by its own id goes to Local, never along the stale link.
  const own = await ledger(env, { balances: [{ shortId: 'PL123456', delta: 10 }] }, ctx);
  check('a credit to PL123456 by id lands on Local', own.ok === true && (await profile('PL123456')).balance === 510, JSON.stringify(own));
  check('  and not on the LINE user', got.value && Number((await profile(u))?.balance) === 0);
}
{
  // A valid legacy mapping still works: record with no owner field, RAW_LINE points at its user.
  const { state, env, ctx, profile } = fresh();
  const u = L('777777', 'c');
  await state.put('USER_PL777777', JSON.stringify({ shortId: 'PL777777', displayName: 'Old', balance: 120, updatedAt: 1 }));
  await state.put('RAW_LINE_PL777777', u);
  const p = await getOrCreatePlayerProfile(u, env, ctx);
  check('legacy record with no owner and a matching RAW_LINE is that user', p.shortId === 'PL777777' && Number(p.balance) === 120, JSON.stringify(p));
  const debit = await ledger(env, { balances: [{ shortId: p.shortId, lineUserId: u, delta: -20, requireSufficient: true }] }, ctx);
  check('  and can spend it', debit.ok === true && (await profile('PL777777')).balance === 100, JSON.stringify(debit));
}
{
  // Another LINE user's record under the derived id is never shared.
  const { state, env, ctx, profile } = fresh();
  const a = L('424242', 'a'), b = L('424242', 'b');
  await getOrCreatePlayerProfile(a, env, ctx);
  await ledger(env, { balances: [{ shortId: 'PL424242', lineUserId: a, delta: 90 }] }, ctx);
  await state.put('RAW_LINE_PL424242', b);                        // link corrupted to b
  const pb = await getOrCreatePlayerProfile(b, env, ctx);
  check("LINE user b does not get a's account", pb.shortId !== 'PL424242' && Number(pb.balance) === 0, JSON.stringify(pb));
  const steal = await ledger(env, { balances: [{ shortId: 'PL424242', lineUserId: b, delta: -90, requireSufficient: true }] }, ctx);
  check("  cannot spend a's credit", (await profile(a)).balance === 90, JSON.stringify(steal));
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR33-03 · A CONFIRMED-LATE COMMIT IS MIRRORED WITH ITS OWN ENTRY');
const mirrorsOf = (kind) => outbound.filter(o => o.body?.functionName === kind && !o.failed);
async function lostAnswer(state, fn) {
  const real = state.txn.bind(state);
  state.txn = async (spec) => { await real(spec); throw new Error('Network connection lost.'); };
  try { return await fn(); } finally { state.txn = real; }
}
{
  const { state, rpc, settle, adjustments } = fresh({ gas: true });
  await rpc('adminCreatePlayer', ['PL310001', 'Late', 0]);
  await settle(); outbound = [];
  const res = await lostAnswer(state, () => rpc('adminSetPlayerBalance', ['PL310001', 500, 'Late', 0]));
  await settle();
  const adj = await adjustments();
  const tx = mirrorsOf('mirrorTransaction');
  check('balance edit: confirmed late', res.success === true && res.confirmedLate === true, JSON.stringify(res));
  check('  one ADMIN_ADJUST in the ledger', adj.length === 1);
  check('  the balance is mirrored', mirrorsOf('adminSetPlayerBalance').some(o => o.body.args[1] === 500));
  check('  the transaction is mirrored', tx.length === 1, JSON.stringify(tx.map(t => t.body.args)));
  const rec = adj[0] && JSON.parse(await state.get('TXREC_' + adj[0].id) || 'null');
  check('  with the committed id, amount and revision', tx[0] && tx[0].body.args[0] === adj[0]?.id && tx[0].body.args[4] === 500 && tx[0].body.args[8] === rec?._rev, JSON.stringify([tx[0]?.body.args, rec?._rev]));
}
{
  const { state, rpc, settle, adjustments } = fresh({ gas: true });
  outbound = [];
  const res = await lostAnswer(state, () => rpc('adminCreatePlayer', ['PL310002', 'LateNew', 300]));
  await settle();
  const adj = await adjustments();
  const tx = mirrorsOf('mirrorTransaction');
  check('create: confirmed late', res.success === true && res.confirmedLate === true, JSON.stringify(res));
  check('  starting entry mirrored once, with its own id', tx.length === 1 && tx[0].body.args[0] === adj[0]?.id && tx[0].body.args[4] === 300, JSON.stringify(tx.map(t => t.body.args)));
}
{
  // Failure before the commit: nothing to mirror. Failure while settling: nothing claimed.
  const { state, rpc, settle } = fresh({ gas: true });
  await rpc('adminCreatePlayer', ['PL310003', 'Early', 0]);
  await settle(); outbound = [];
  const real = state.txn.bind(state);
  state.txn = async () => { throw new Error('Network connection lost.'); };
  const early = await rpc('adminSetPlayerBalance', ['PL310003', 500, 'Early', 0]);
  state.txn = real;
  await settle();
  check('lost before commit: refused, nothing mirrored', early.success === false && !early.uncertain && mirrorsOf('mirrorTransaction').length === 0, JSON.stringify(early));

  const realPut = state.putIfAbsent.bind(state);
  state.putIfAbsent = async () => { throw new Error('Network connection lost.'); };
  const unknown = await lostAnswer(state, () => rpc('adminSetPlayerBalance', ['PL310003', 600, 'Early', 0]));
  state.putIfAbsent = realPut;
  await settle();
  check('settling fails: reported unconfirmed, no transaction mirrored', unknown.success === false && unknown.uncertain === true && mirrorsOf('mirrorTransaction').length === 0, JSON.stringify(unknown));
}
{
  // Another edit of the same player for the same amount lands between the
  // commit and the recovery: the recovery mirrors its own entry, not that one.
  const { state, rpc, settle, adjustments } = fresh({ gas: true });
  await rpc('adminCreatePlayer', ['PL310004', 'Busy', 0]);
  await rpc('adminCreatePlayer', ['PL310005', 'Other', 0]);
  await settle(); outbound = [];
  const real = state.txn.bind(state);
  let ours = null;
  state.txn = async (spec) => {
    const out = await real(spec);
    ours = Object.keys(JSON.parse(out).transactions || {})[0];
    state.txn = real;
    // Unrelated movements before the answer would have arrived.
    await rpc('adminSetPlayerBalance', ['PL310005', 100, 'Other', 0]);
    await rpc('adminSetPlayerBalance', ['PL310004', 0, 'Busy', 100]);
    await rpc('adminSetPlayerBalance', ['PL310004', 100, 'Busy', 0]);
    throw new Error('Network connection lost.');
  };
  const res = await rpc('adminSetPlayerBalance', ['PL310004', 100, 'Busy', 0]);
  state.txn = real;
  await settle();
  const late = mirrorsOf('mirrorTransaction').filter(o => o.body.args[0] === ours);
  check('the recovered entry is exactly the one committed', res.confirmedLate === true && Boolean(ours) && late.length >= 1, JSON.stringify(res));
  check('  no entry is made up', (await adjustments()).length === 4);
}
{
  // Reconciling twice and the mirror failing then recovering.
  const { state, rpc, settle } = fresh({ gas: true });
  await rpc('adminCreatePlayer', ['PL310006', 'Twice', 0]);
  await settle(); outbound = [];
  const receipt = { key: null };
  const realTxn = state.txn.bind(state);
  state.txn = async (spec) => { const s = JSON.parse(spec); receipt.key = s.receipt || (s.claims || []).map(c => c.key).find(k => /^ADMINOP_/.test(k)); await realTxn(spec); throw new Error('Network connection lost.'); };
  gasFailures = 1;                                                 // first Apps Script call fails, the retry works
  const res = await rpc('adminSetPlayerBalance', ['PL310006', 50, 'Twice', 0]);
  state.txn = realTxn;
  await settle();
  check('mirror failure then retry: the entry reaches the sheet', res.confirmedLate === true && mirrorsOf('mirrorTransaction').length === 1, JSON.stringify(outbound.map(o => [o.body?.functionName, o.failed])));
  const again = await rpc('adminSetPlayerBalance', ['PL310006', 50, 'Twice', 0]);
  check('repeating the same edit is refused, nothing moves twice', again.success === false && again.staleBalance === true, JSON.stringify(again));
  const s1 = await state.putIfAbsent('CLAIM_' + receipt.key, 'x');
  const s2 = await state.putIfAbsent('CLAIM_' + receipt.key, 'y');
  check('the receipt reads the same every time', Boolean(receipt.key) && s1 === s2 && s1 !== 'x' && JSON.parse(s1).committed === true, s1);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR33-05 · ONE LINE USER ID RULE');
{
  const { rpc, profile } = fresh();
  const hex = 'a1b2c3d4'.repeat(4);
  const cases = [
    ['U' + hex, true, 'valid U + 32 lowercase hex'],
    ['u' + 'b1b2c3d4'.repeat(4), false, 'lowercase u prefix'],
    ['U' + 'C1B2C3D4'.repeat(4), false, 'uppercase hex'],
    ['U' + 'd1B2c3d4'.repeat(4), false, 'mixed-case hex'],
    ['U' + 'e1b2c3d4'.repeat(4).slice(1), false, '31 hex'],
    ['U' + 'f1b2c3d4'.repeat(4) + 'a', false, '33 hex'],
    ['  U' + '01b2c3d4'.repeat(4) + '  ', true, 'surrounding spaces trimmed'],
    ['PL246810', true, 'PL id'],
    ['PLM135791', true, 'PLM id'],
  ];
  for (const [id, ok, label] of cases) {
    const r = await rpc('adminCreatePlayer', [id, label, 0]);
    check(`${ok ? 'accepts' : 'refuses'} ${label}`, (r.success === true) === ok, JSON.stringify(r).slice(0, 200));
  }
  check('trimmed id stored without spaces', (await profile('U' + '01b2c3d4'.repeat(4)))?.lineUserId === 'U' + '01b2c3d4'.repeat(4));
  check('a duplicate valid id is refused', (await rpc('adminCreatePlayer', ['U' + hex, 'Again', 0])).success === false);
  for (const [id, label] of [['u' + hex, 'lowercase u'], ['U' + hex.toUpperCase(), 'uppercase hex']]) {
    const t = await rpc('getDmThread', [id, false]);
    check(`chat refuses ${label}`, t.success === false);
  }
  check('chat accepts the valid id', (await rpc('getDmThread', ['U' + hex, false])).success === true);
}
{
  // An existing record whose id differs only in case is not merged or doubled.
  const { state, rpc } = fresh();
  const hex = '0badc0de'.repeat(4);
  await state.put('PLAYERS_LIST', JSON.stringify([{ id: 'u' + hex, shortId: 'PLC0DE00', lineUserId: 'u' + hex, name: 'Legacy lower', balance: 40 }]));
  const r = await rpc('adminCreatePlayer', ['U' + hex, 'Upper', 0]);
  check('a valid id matching a legacy record in another case is refused for review', r.success === false, JSON.stringify(r));
  check('  the legacy record is untouched', JSON.parse(await state.get('PLAYERS_LIST')).find(e => e.lineUserId === 'u' + hex)?.balance === 40);
}

// ───────────────────────────────────────────────────────────────────────────
console.log('\nR33-04 · THE WORKER SENDS A RESET FENCE BETWEEN THE TWO PERIODS');
{
  const { env, ctx, rpc, settle } = fresh({ gas: true });
  outbound = [];
  await rpc('adminCreatePlayer', ['PL340001', 'Before', 650]);
  const u1 = L('340002', 'a');
  await getOrCreatePlayerProfile(u1, env, ctx);
  await settle();
  const versionsOf = (list) => list.flatMap(o => o.body?.functionName === 'adminSetPlayerBalance' ? [Number(o.body.args[4])]
    : o.body?.functionName === 'mirrorTransaction' ? [Number(o.body.args[8])] : []);
  const before = versionsOf(outbound.filter(o => !o.failed));
  check('fixture: copies were mirrored before the reset', before.length >= 3 && before.every(v => v > 1), JSON.stringify(before));
  await rpc('adminSetDangerPin', ['5839']);
  outbound = [];
  const reset = await rpc('resetGoogleSheetsDatabase', ['5839']);
  await settle();
  const call = outbound.find(o => o.body?.functionName === 'resetGoogleSheetsDatabase');
  const fence = Number(call?.body?.args?.[0]);
  check('the reset succeeds and calls the mirror with a fence', reset.success === true && fence > 0, JSON.stringify(reset).slice(0, 200));
  check('  the fence is above every pre-reset copy', before.every(v => v < fence), `${Math.max(...before)} vs ${fence}`);
  outbound = [];
  await rpc('adminCreatePlayer', ['PL340001', 'After', 10]);          // same id, new period
  await getOrCreatePlayerProfile(L('340003', 'a'), env, ctx);         // registration from LINE
  await settle();
  const after = versionsOf(outbound.filter(o => !o.failed));
  check('  every post-reset copy is above it, a reused id and a new registration included', after.length >= 3 && after.every(v => v > fence), JSON.stringify(after));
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
