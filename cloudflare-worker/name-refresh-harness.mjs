// A player first seen in the LINE group gets a placeholder name ("ผู้เล่น
// #ABCD") when LINE will not give the bot their profile (they have not added
// the OA). Owner, 22 Dec 2026: once they deal with the OA one to one (add it,
// deposit, any DM) the placeholder is replaced by their LINE name. A name an
// admin typed in is never replaced, money is never touched, and group
// messages do not trigger a lookup.
// Offline: the real Worker and Durable Object code on an in-memory SQLite
// store; LINE is a recording fetch stub. Every player here is made up.
// Run with Node 22.13+ from cloudflare-worker: node name-refresh-harness.mjs
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: {
    contents: `export {default, RocketStateDO} from './src/index.ts'; export * from './src/queueHandler.ts';`,
    resolveDir: process.cwd(),
  },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { RocketStateDO, processLineEvent, getOrCreatePlayerProfile, updatePlayerFields } = mod.exports;
// Same rule as the Worker's; the copy lets this run against older code.
const isPlaceholderName = mod.exports.isPlaceholderName
  || ((n) => { const t = String(n ?? '').trim(); return t === '' || /^ผู้เล่น(?:\s*#[0-9A-Za-z]{1,8})?$/.test(t); });

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 300) : '')); }
};
const logLine = console.log;
console.warn = () => {}; console.error = () => {};
console.log = (...a) => { if (typeof a[0] === 'string' && (a[0].startsWith('[RocketStateDO]') || a[0].startsWith('[Worker]'))) return; logLine(...a); };

// LINE profile answers, per user id: a name, or null for 404 (not a friend).
const lineNames = new Map();
let beforeProfileAnswer = null;
let outbound = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  outbound.push({ url: u, body: init.body });
  const m = u.match(/api\.line\.me\/v2\/bot\/profile\/(U[0-9a-z]+)/);
  if (m) {
    if (beforeProfileAnswer) await beforeProfileAnswer(m[1]);
    const name = lineNames.get(m[1]);
    return name ? new Response(JSON.stringify({ displayName: name }), { status: 200 })
      : new Response('{"message":"Not found"}', { status: 404 });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const profileCalls = (id) => outbound.filter(o => o.url.includes(`/v2/bot/profile/${id}`)).length;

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
  const settle = async () => { while (pending.length) await pending.shift(); };
  const profile = async id => { const raw = await state.get('USER_' + id); return raw ? JSON.parse(raw) : null; };
  return { state, env, ctx, settle, profile };
}
const L = (tail) => 'U' + 'a'.repeat(32 - tail.length) + tail;
const dm = (userId, text) => ({ type: 'message', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'user', userId }, message: { type: 'text', id: 'm' + Math.random(), text } });
const groupMsg = (userId, text) => ({ type: 'message', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'group', groupId: 'C' + 'f'.repeat(32), userId }, message: { type: 'text', id: 'm' + Math.random(), text } });
const follow = (userId) => ({ type: 'follow', replyToken: 'rt-' + Math.random().toString(36).slice(2), source: { type: 'user', userId } });
const unfollow = (userId) => ({ type: 'unfollow', source: { type: 'user', userId } });
const quiet = async (fn) => { try { return await fn(); } catch (e) { return { threw: String(e?.message || e) }; } };

console.log('\n[1] Which names count as placeholders');
check('"ผู้เล่น #DB3D" is a placeholder', isPlaceholderName('ผู้เล่น #DB3D'));
check('bare "ผู้เล่น" is a placeholder', isPlaceholderName('ผู้เล่น'));
check('an empty name is a placeholder', isPlaceholderName(''));
check('"D Xebex" is not', !isPlaceholderName('D Xebex'));
check('"ผู้เล่นตัวจริง" is not', !isPlaceholderName('ผู้เล่นตัวจริง'));
check('"🚀บั้งไฟ&มวยไทย🚀" is not', !isPlaceholderName('🚀บั้งไฟ&มวยไทย🚀'));

console.log('\n[2] Seen in the group first, LINE refuses the profile → placeholder');
{
  const { env, ctx, settle, profile } = fresh();
  const A = L('a1');
  lineNames.set(A, null);
  const p = await getOrCreatePlayerProfile(A, env, ctx);
  await settle();
  check('registered with a placeholder', isPlaceholderName((await profile(A)).displayName), (await profile(A)).displayName);
  const short = p.shortId;
  const before = await profile(A);

  // A group message does not look the name up again.
  outbound = [];
  lineNames.set(A, 'Somsak LINE');
  await quiet(() => processLineEvent(groupMsg(A, 'hello'), env, ctx));
  await settle();
  check('group message: no profile lookup', profileCalls(A) === 0, profileCalls(A));
  check('group message: still the placeholder', isPlaceholderName((await profile(A)).displayName));

  // A DM does.
  outbound = [];
  await quiet(() => processLineEvent(dm(A, 'เช็คยอด'), env, ctx));
  await settle();
  const after = await profile(A);
  check('DM: profile looked up once', profileCalls(A) === 1, profileCalls(A));
  check('DM: name is now the LINE name', after.displayName === 'Somsak LINE', after.displayName);
  check('DM: same short id', after.shortId === short);
  check('DM: balance unchanged', after.balance === before.balance, `${before.balance} → ${after.balance}`);
  const byShort = await profile(short);
  check('DM: the short-id record carries the name too', byShort?.displayName === 'Somsak LINE', byShort?.displayName);
  const dir = JSON.parse((await env.ROCKET_STATE.getByName().get('PLAYERS_LIST')) || '[]');
  const listed = dir.find(r => r && r.lineUserId === A);
  check('DM: the console player list shows the LINE name', (listed?.displayName || listed?.name) === 'Somsak LINE', JSON.stringify(listed));

  // Once named, later DMs do not call LINE.
  outbound = [];
  await quiet(() => processLineEvent(dm(A, 'เช็คยอด'), env, ctx));
  await settle();
  check('named player: no further lookups', profileCalls(A) === 0, profileCalls(A));
}

console.log('\n[3] A name typed by an admin is never replaced');
{
  const { env, ctx, settle, profile } = fresh();
  const B = L('b2');
  lineNames.set(B, null);
  await getOrCreatePlayerProfile(B, env, ctx);
  await settle();
  await updatePlayerFields(env, B, { displayName: 'พี่บอย สนาม 2' }, ctx);
  lineNames.set(B, 'Boy LINE');
  outbound = [];
  await quiet(() => processLineEvent(dm(B, 'เช็คยอด'), env, ctx));
  await settle();
  check('admin name kept', (await profile(B)).displayName === 'พี่บอย สนาม 2', (await profile(B)).displayName);
  check('no profile lookup for a real name', profileCalls(B) === 0, profileCalls(B));
}

console.log('\n[4] An admin rename while LINE is answering wins');
{
  const { env, ctx, settle, profile } = fresh();
  const C = L('c3');
  lineNames.set(C, null);
  await getOrCreatePlayerProfile(C, env, ctx);
  await settle();
  lineNames.set(C, 'Chai LINE');
  beforeProfileAnswer = async (id) => { if (id === C) await updatePlayerFields(env, C, { displayName: 'ชัย (แอดมินแก้)' }, ctx); };
  await quiet(() => processLineEvent(dm(C, 'เช็คยอด'), env, ctx));
  await settle();
  beforeProfileAnswer = null;
  check('admin rename not overwritten', (await profile(C)).displayName === 'ชัย (แอดมินแก้)', (await profile(C)).displayName);
}

console.log('\n[5] Still not a friend: retried at most every 10 min, adding the OA always retries');
{
  const { env, ctx, settle, profile } = fresh();
  const D = L('d4');
  lineNames.set(D, null);
  await getOrCreatePlayerProfile(D, env, ctx);
  await settle();
  outbound = [];
  await quiet(() => processLineEvent(dm(D, 'ฝากเงิน'), env, ctx));
  await settle();
  check('first DM: one lookup, refused', profileCalls(D) === 1, profileCalls(D));
  check('first DM: placeholder kept', isPlaceholderName((await profile(D)).displayName));
  await quiet(() => processLineEvent(dm(D, 'ฝากเงิน'), env, ctx));
  await quiet(() => processLineEvent(dm(D, 'เช็คยอด'), env, ctx));
  await settle();
  check('more DMs within 10 min: no new lookup', profileCalls(D) === 1, profileCalls(D));
  lineNames.set(D, 'Dao LINE');
  await quiet(() => processLineEvent(follow(D), env, ctx));
  await settle();
  check('adds the OA: looked up straight away', profileCalls(D) === 2, profileCalls(D));
  check('adds the OA: LINE name saved', (await profile(D)).displayName === 'Dao LINE', (await profile(D)).displayName);
}

console.log('\n[6] Blocking the OA, and unknown users');
{
  const { env, ctx, settle, profile } = fresh();
  const E = L('e5');
  lineNames.set(E, null);
  await getOrCreatePlayerProfile(E, env, ctx);
  await settle();
  outbound = [];
  await quiet(() => processLineEvent(unfollow(E), env, ctx));
  await settle();
  check('unfollow: no lookup', profileCalls(E) === 0, profileCalls(E));
  check('unfollow: player unchanged', isPlaceholderName((await profile(E)).displayName));
}

console.log(`\nRESULT\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
