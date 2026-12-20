// Offline checks for the Admin Console player tools (audit 19 Dec 2026:
// C01, C02, H01, H03). Run with Node 22.13+ from cloudflare-worker.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: { contents: `export {default, RocketStateDO} from './src/index.ts'; export {getOrCreatePlayerProfile, ledger} from './src/queueHandler.ts';`, resolveDir: process.cwd() },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { default: worker, RocketStateDO, getOrCreatePlayerProfile, ledger } = mod.exports;

function fresh() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(query, ...args) {
    if (query.includes('CREATE TABLE')) return db.exec(query);
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
  } };
  const ctx = { waitUntil() {}, storage: { sql, setAlarm() {}, transactionSync: fn => fn() } };
  const kv = { list: async () => ({ keys: [], list_complete: true }), put: async () => {}, get: async () => null, delete: async () => {} };
  const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789',
    ROCKET_STATE: { getByName: () => state }, LINE_CHANNEL_ACCESS_TOKEN: 'token' };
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
  const profile = async id => { const raw = await state.get('USER_' + id); return raw ? JSON.parse(raw) : null; };
  const adjustments = async () => (JSON.parse(await state.get('TRANSACTIONS_LIST') || '[]')).filter(t => t.slipRef === 'ADMIN_ADJUST');
  return { state, env, ctx, rpc, profile, adjustments };
}
globalThis.fetch = async () => new Response('{}', { status: 200 });
const LINE = 'U' + 'a1b2c3d4'.repeat(4);
// A LINE id whose last six characters are digits, as about 6% of real ones are.
const lineEndingIn = (six, fill = 'b') => 'U' + fill.repeat(26) + six;

// ── C01: a legacy two-letter id (AB123456, made by the old console) ──
{
  const { state, rpc, profile, adjustments } = fresh();
  const legacy = { shortId: 'AB123456', lineUserId: 'AB123456', displayName: 'Legacy', balance: 500, registeredAt: 1, updatedAt: 1 };
  await state.put('USER_AB123456', JSON.stringify(legacy));
  await state.put('PLAYERS_LIST', JSON.stringify([{ id: 'AB123456', shortId: 'AB123456', lineUserId: 'AB123456', name: 'Legacy', displayName: 'Legacy', balance: 500 }]));

  // The admin saw 400, the stored balance is 500: refused and nothing changes.
  const stale = await rpc('adminSetPlayerBalance', ['AB123456', 800, 'Legacy', 400]);
  assert.equal(stale.success, false, 'stale edit must be refused');
  assert.equal((await profile('AB123456')).balance, 500, 'C01: a refused edit must not change the balance');
  assert.equal((await adjustments()).length, 0);

  // With the right figure the edit goes through the ledger, with its audit entry.
  const ok = await rpc('adminSetPlayerBalance', ['AB123456', 800, 'Legacy', 500]);
  assert.equal(ok.success, true, 'C01: a legacy id must be adjustable: ' + JSON.stringify(ok));
  assert.equal((await profile('AB123456')).balance, 800);
  const adj = await adjustments();
  assert.equal(adj.length, 1, 'C01: one ADMIN_ADJUST entry');
  assert.equal(Number(adj[0].actualAmount), 300);
  assert.equal(adj[0].balanceBefore, 500);
  assert.equal(adj[0].playerId, "AB123456");

  // An id that does not exist: refused, and no player is invented.
  const ghost = await rpc('adminSetPlayerBalance', ['ZZ999999', 800, 'Ghost', 0]);
  assert.equal(ghost.success, false);
  assert.equal(await profile('ZZ999999'), null, 'C01: no profile created for an unknown id');
  assert.equal(await profile('PL999999'), null);
  assert.equal((await adjustments()).length, 1);
}

// ── C02: creating a player whose id already exists ──
{
  const { rpc, profile } = fresh();
  for (const id of ['PL123456', LINE]) {
    const made = await rpc('adminCreatePlayer', [id, 'First', 500]);
    assert.equal(made.success, true, 'create ' + id + ': ' + JSON.stringify(made));
    const shortId = made.player.shortId;
    assert.equal((await profile(shortId)).balance, 500);
    const seen = (await profile(shortId)).balance;
    assert.equal((await rpc('adminSetPlayerBalance', [shortId, 600, 'First', seen])).success, true);
    const again = await rpc('adminCreatePlayer', [id, 'Second', 0]);
    assert.equal(again.success, false, 'C02: duplicate create must be refused for ' + id);
    assert.equal((await profile(shortId)).balance, 600, 'C02: balance kept for ' + id);
    assert.equal((await profile(shortId)).displayName, 'First', 'C02: profile kept for ' + id);
  }
  // A legacy record under the same id also blocks a create.
  const { state, rpc: rpc2, profile: profile2 } = fresh();
  await state.put('USER_AB123456', JSON.stringify({ shortId: 'AB123456', lineUserId: 'AB123456', displayName: 'Legacy', balance: 700 }));
  assert.equal((await rpc2('adminCreatePlayer', ['AB123456', 'X', 0])).success, false);
  assert.equal((await profile2('AB123456')).balance, 700);
  // New ids must be PL… or a LINE user id.
  const bad = await rpc2('adminCreatePlayer', ['XY123456', 'X', 0]);
  assert.equal(bad.success, false, 'non-PL id refused');
  assert.equal(await profile2('XY123456'), null);
}

// ── H01: the store refuses the write ──
// Since R32-03 a new player is one ledger commit, so the refusal is simulated
// there (it used to be the profile save).
{
  const { state, rpc, profile } = fresh();
  state.txn = async () => JSON.stringify({ ok: false, reason: 'error', detail: 'disk', orders: {}, balances: [], transactions: {}, writes: [] });
  const res = await rpc('adminCreatePlayer', ['PL654321', 'Nobody', 0]);
  assert.equal(res.success, false, 'H01: a failed save must not report success: ' + JSON.stringify(res));
  assert.equal(await profile('PL654321'), null);
}

// ── H03: rename a player that does not exist ──
{
  const { state, rpc, profile } = fresh();
  const res = await rpc('adminUpdatePlayerName', ['PL000404', 'New name']);
  assert.equal(res.success, false, 'H03: renaming a missing player must fail');
  assert.equal((await rpc('adminCreatePlayer', ['PL000405', 'Old', 0])).success, true);
  assert.equal((await rpc('adminUpdatePlayerName', ['PL000405', 'New'])).success, true);
  assert.equal((await profile('PL000405')).displayName, 'New');
  // A rename that the store refuses is reported as a failure.
  // Renames are written by editPlayer since Round 40 (R38-01); both store
  // calls refuse here.
  state.saveProfile = async () => null;
  state.editPlayer = async () => JSON.stringify({ ok: false, reason: 'error', detail: 'disk' });
  assert.equal((await rpc('adminUpdatePlayerName', ['PL000405', 'Newer'])).success, false, 'H03: failed save reported');
  assert.equal((await profile('PL000405')).displayName, 'New');
}


// ── R32-01: a hand-made player and a LINE user with the same last six ──
{
  const { state, env, ctx, rpc, profile, adjustments } = fresh();
  assert.equal((await rpc('adminCreatePlayer', ['PL123456', 'Local', 500])).success, true);
  const L = lineEndingIn('123456');

  // The LINE user's first contact: a profile of their own, not Local's.
  const mine = await getOrCreatePlayerProfile(L, env, ctx);
  assert.notEqual(mine.shortId, 'PL123456', 'R32-01: LINE user must not be filed under the hand-made id');
  assert.equal(mine.lineUserId, L);
  assert.equal(Number(mine.balance), 0, 'R32-01: LINE user must not see the hand-made credit');
  assert.notEqual(mine.displayName, 'Local');

  // Spending from the LINE side never touches Local.
  const spend = await ledger(env, { balances: [{ shortId: mine.shortId, lineUserId: L, delta: -50, requireSufficient: true }] }, ctx);
  assert.equal(spend.ok, false, 'R32-01: nothing to spend: ' + JSON.stringify(spend));
  // Even a caller that names the colliding short id with this LINE id.
  // Round 32 expected the credit to be redirected to the LINE user. Since
  // R33-02 ids that belong to different players are refused outright: nothing
  // moves for either of them.
  const spoof = await ledger(env, { balances: [{ shortId: 'PL123456', lineUserId: L, delta: 10 }] }, ctx);
  assert.equal(spoof.ok, false, 'R33-02: conflicting ids refused: ' + JSON.stringify(spoof));
  assert.equal(spoof.reason, 'identity_conflict');
  assert.equal(Number((await profile(L)).balance), 0, 'R33-02: nothing credited to the LINE user either');
  const local = await profile('PL123456');
  assert.equal(local.balance, 500, 'R32-01: Local keeps 500');
  assert.equal(local.displayName, 'Local');
  assert.equal(local.lineUserId, 'PL123456');
  assert.equal(await state.get('RAW_LINE_PL123456'), null, 'R32-01: no LINE link written onto the hand-made id');

  // A second LINE user with the same ending, before any profile of theirs exists.
  const L2 = lineEndingIn('123456', 'c');
  const ghost = await ledger(env, { balances: [{ shortId: 'PL123456', lineUserId: L2, delta: -50 }] }, ctx);
  assert.equal(ghost.ok, false, 'R32-01: an unknown LINE user is not resolved to Local');
  assert.equal((await profile('PL123456')).balance, 500);

  // "Add player" with a LINE id ending the same: a longer short id, Local untouched.
  const L3 = lineEndingIn('123456', 'd');
  const made = await rpc('adminCreatePlayer', [L3, 'Line three', 70]);
  assert.equal(made.success, true, JSON.stringify(made));
  assert.notEqual(made.player.shortId, 'PL123456');
  assert.equal((await profile(L3)).balance, 70);
  assert.equal((await profile('PL123456')).balance, 500);
  assert.equal((await adjustments()).filter(a => a.playerId === 'PL123456').length, 1, 'only Local\'s own starting entry');

  // A LINE profile save under the hand-made short id is refused by the store.
  const saved = await state.saveProfile(JSON.stringify({ shortId: 'PL123456', lineUserId: L2, displayName: 'Intruder', balance: 9 }), '{}');
  assert.equal(saved, null, 'R32-01: store refuses to write a LINE profile over a hand-made one');
  assert.equal((await profile('PL123456')).displayName, 'Local');
}
// A hand-made player known only from the directory (no USER_ record yet).
{
  const { state, env, ctx, profile } = fresh();
  await state.put('PLAYERS_LIST', JSON.stringify([{ id: 'PL654321', shortId: 'PL654321', lineUserId: 'PL654321', name: 'Dir', displayName: 'Dir', balance: 300 }]));
  const L = lineEndingIn('654321');
  const mine = await getOrCreatePlayerProfile(L, env, ctx);
  assert.notEqual(mine.shortId, 'PL654321', 'R32-01: directory entry of a hand-made player is not handed out');
  assert.equal(Number(mine.balance), 0);
  assert.equal(await state.get('RAW_LINE_PL654321'), null);
  const dir = JSON.parse(await state.get('PLAYERS_LIST'));
  assert.equal(dir.find(p => p.shortId === 'PL654321').balance, 300);
  assert.equal(await profile('PL654321'), null);
}
// The other order: the LINE user first, then a hand-made id equal to theirs.
{
  const { rpc, profile } = fresh();
  const L = lineEndingIn('222222');
  assert.equal((await rpc('adminCreatePlayer', [L, 'Line', 40])).success, true);
  const dup = await rpc('adminCreatePlayer', ['PL222222', 'Local', 900]);
  assert.equal(dup.success, false, 'R32-01: hand-made id equal to a LINE player\'s is refused');
  assert.equal((await profile(L)).balance, 40);
}

// ── R32-02: the ledger commits but its answer is lost ──
{
  const { state, rpc, profile, adjustments } = fresh();
  assert.equal((await rpc('adminCreatePlayer', ['PL300001', 'Lost', 0])).success, true);
  const real = state.txn.bind(state);
  state.txn = async (spec) => { await real(spec); throw new Error('Network connection lost.'); };
  const res = await rpc('adminSetPlayerBalance', ['PL300001', 500, 'Lost', 0]);
  state.txn = real;
  assert.equal((await profile('PL300001')).balance, 500);
  assert.equal(res.success, true, 'R32-02: a commit that landed is not reported as unchanged: ' + JSON.stringify(res));
  assert.equal(res.confirmedLate, true);
  assert.equal(res.balance, 500);
  assert.equal((await adjustments()).length, 1);
  assert.ok(!/ไม่เปลี่ยนแปลง/.test(JSON.stringify(res)), 'no "unchanged" wording');
}
// Lost before it reached the store: settled as not done, and a late arrival is refused.
{
  const { state, rpc, profile, adjustments } = fresh();
  assert.equal((await rpc('adminCreatePlayer', ['PL300002', 'Early', 0])).success, true);
  const real = state.txn.bind(state);
  let held = null;
  state.txn = async (spec) => { held = spec; throw new Error('Network connection lost.'); };
  const res = await rpc('adminSetPlayerBalance', ['PL300002', 500, 'Early', 0]);
  state.txn = real;
  assert.equal(res.success, false);
  assert.equal((await profile('PL300002')).balance, 0);
  const late = JSON.parse(await real(held));
  assert.equal(late.ok, false, 'R32-02: the lost request can no longer land');
  assert.equal(late.reason, 'claimed');
  assert.equal((await profile('PL300002')).balance, 0);
  assert.equal((await adjustments()).length, 0);
}
// The store cannot be reached to settle it: reported as unconfirmed, not unchanged.
{
  const { state, rpc } = fresh();
  assert.equal((await rpc('adminCreatePlayer', ['PL300003', 'Unknown', 0])).success, true);
  const real = state.txn.bind(state);
  const realPut = state.putIfAbsent.bind(state);
  state.txn = async (spec) => { await real(spec); throw new Error('Network connection lost.'); };
  state.putIfAbsent = async () => { throw new Error('Network connection lost.'); };
  const res = await rpc('adminSetPlayerBalance', ['PL300003', 500, 'Unknown', 0]);
  state.txn = real; state.putIfAbsent = realPut;
  assert.equal(res.success, false);
  assert.equal(res.uncertain, true, 'R32-02: unsettled outcome flagged: ' + JSON.stringify(res));
  assert.ok(!/ไม่เปลี่ยนแปลง/.test(res.error), 'R32-02: not told "unchanged": ' + res.error);
  assert.equal(res.currentBalance, 500);
}

// ── R32-03: a new player and its starting credit are one commit ──
{
  const { state, rpc, profile, adjustments } = fresh();
  const made = await rpc('adminCreatePlayer', ['PL400001', 'Start', 500]);
  assert.equal(made.success, true);
  assert.equal((await profile('PL400001')).balance, 500);
  const adj = await adjustments();
  assert.equal(adj.length, 1);
  assert.equal(adj[0].balanceBefore, 0);
  assert.equal(adj[0].balanceAfter, 500);

  // The answer is lost after the commit: reported as made, with what is stored.
  const real = state.txn.bind(state);
  state.txn = async (spec) => { await real(spec); throw new Error('Network connection lost.'); };
  const late = await rpc('adminCreatePlayer', ['PL400002', 'Late', 500]);
  state.txn = real;
  assert.equal(late.success, true, 'R32-03: ' + JSON.stringify(late));
  assert.equal(late.confirmedLate, true);
  assert.equal(Number(late.player.balance), 500);
  assert.equal((await profile('PL400002')).balance, 500);
  assert.ok(!/ยอดยังเป็น 0/.test(JSON.stringify(late)));

  // Lost before the commit: nothing exists, and nothing can appear later.
  let held = null;
  state.txn = async (spec) => { held = spec; throw new Error('Network connection lost.'); };
  const lost = await rpc('adminCreatePlayer', ['PL400003', 'Lost', 500]);
  state.txn = real;
  assert.equal(lost.success, false);
  assert.equal(await profile('PL400003'), null, 'R32-03: no half-made player');
  assert.equal(JSON.parse(await real(held)).reason, 'claimed');
  assert.equal(await profile('PL400003'), null);

  // A create that collides inside the commit (another create got there first).
  const raced = await state.txn(JSON.stringify({ create: { profile: { shortId: 'PL400001', lineUserId: 'PL400001', displayName: 'Racer' } }, balances: [{ shortId: 'PL400001', set: 9 }] }));
  assert.equal(JSON.parse(raced).reason, 'player_exists');
  assert.equal((await profile('PL400001')).balance, 500);
  assert.equal((await profile('PL400001')).displayName, 'Start');
}

// ── R32-06: a credit edit does not put back a name changed meanwhile ──
{
  const { rpc, profile } = fresh();
  assert.equal((await rpc('adminCreatePlayer', ['PL600001', 'GHOST', 0])).success, true);
  assert.equal((await rpc('adminUpdatePlayerName', ['PL600001', 'New'])).success, true); // admin B
  const res = await rpc('adminSetPlayerBalance', ['PL600001', 100, 'GHOST', 0]); // admin A, stale form
  assert.equal(res.success, true);
  assert.equal((await profile('PL600001')).displayName, 'New', 'R32-06: rename kept');
  assert.equal((await profile('PL600001')).balance, 100);
}

// ── R32-07: one LINE id rule ──
{
  const { rpc, profile } = fresh();
  const short = await rpc('adminCreatePlayer', ['Uaaaaa0000000009', 'Short', 0]);
  assert.equal(short.success, false, 'R32-07: a LINE id the chat refuses is refused here too');
  assert.equal(await profile('PL000009'), null);
  const full = 'U' + 'a'.repeat(26) + '000009';
  assert.equal((await rpc('adminCreatePlayer', [full, 'Full', 0])).success, true);
  assert.equal((await rpc('getDmThread', [full, false])).success, true, 'the chat accepts what create accepted');
}

// ── R32-08: the answer carries the balance the ledger stored ──
{
  const { rpc, profile } = fresh();
  // Codex audit Round 45 (R44-10): an amount finer than a satang is refused,
  // not rounded, so 10.129 and 7.777 no longer go in as 10.13 and 7.78. What
  // R32-08 checks is unchanged: the answer carries the figure the ledger
  // stored.
  const fine = await rpc('adminCreatePlayer', ['PL800001', 'Cents', 10.129]);
  assert.equal(fine.success, false, 'R44-10: 10.129 is refused, not rounded');
  assert.equal(await profile('PL800001'), null);
  const made = await rpc('adminCreatePlayer', ['PL800001', 'Cents', 10.13]);
  assert.equal(made.success, true);
  assert.equal((await profile('PL800001')).balance, 10.13);
  assert.equal(made.player.balance, 10.13, 'R32-08: create answers with the stored figure');
  const fineSet = await rpc('adminSetPlayerBalance', ['PL800001', 7.777, 'Cents', 10.13]);
  assert.equal(fineSet.success, false, 'R44-10: 7.777 is refused, not rounded');
  assert.equal((await profile('PL800001')).balance, 10.13);
  const set = await rpc('adminSetPlayerBalance', ['PL800001', 7.78, 'Cents', 10.13]);
  assert.equal(set.success, true);
  assert.equal(set.balance, (await profile('PL800001')).balance, 'R32-08: edit answers with the stored figure');
  assert.equal(set.balance, 7.78);
}

console.log('PASS: legacy ids adjust through the ledger, refused edits change nothing, duplicate creates refused, failed saves and missing players reported, R32-01/02/03/06/07/08 regressions');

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
