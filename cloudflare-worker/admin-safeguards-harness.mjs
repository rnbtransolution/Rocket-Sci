/**
 * Regression harness for the admin safeguards of 14 Dec 2026: commands that
 * used to act on the wrong rocket are refused, or need a deliberate second step.
 *
 *  1. A price sent after Final Call does not touch the rocket in the air unless
 *     the admin confirms it is a correction; the rocket keeps its name.
 *  2. A price sent after Final Call on an unpriced rocket is refused.
 *  3. A bare "NNN-NNN" in the message box is refused before the first price.
 *  4. The main settle button needs the board's round id while a rocket is in
 *     the air, and settles on the announced band, not the typed one.
 *  5. LINE admin chat starting with เปิด / รอบ no longer opens a round; "เปิดรอบ X"
 *     is refused while the board still takes bets.
 *  6. Final Call / ปิดรับดวล on a settled rocket does nothing.
 *  7. A half-paid settlement blocks opening, re-pricing or reopening.
 *  8. Opening the next rocket while the current one still takes bets needs a
 *     confirmation.
 *
 * Usage:  node admin-safeguards-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADMIN_KEY = 'test_admin_key';
const CREATED_AT = 1750000000000;
const GROUP = 'C0123456789abcdef0123456789abcdef';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'admin-safeguards-harness-'));
const bundlePath = join(outDir, 'worker.mjs');
await build({
  entryPoints: ['src/index.ts'],
  bundle: true, format: 'esm', platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['worker', 'browser'],
  external: ['cloudflare:workers'], outfile: bundlePath,
  banner: {
    js: `{ const __s=function(n){return this.get(this.idFromName(n));};
          Object.defineProperty(Object.prototype,'getByName',
            {value:__s,configurable:true,writable:true,enumerable:false}); }`,
  },
  logLevel: 'error',
});

const players = [1, 2, 3, 4].map((n) => ({
  shortId: `PL00000${n}`, lineUserId: `Uaaaaa000000000${n}`, name: `PLAYER ${n}`,
}));
const [ADMIN, P2, P3, P4] = players;

console.log('ADMIN SAFEGUARDS HARNESS\n');

const mf = new Miniflare({
  // Nothing leaves the machine. LINE answers the way it answers the fake
  // token these tests carry (401); any other host is refused.
  outboundService: (req) => /^https:\/\/api(-data)?\.line\.me\//.test(req.url)
    ? new Response('{"message":"Authentication failed (offline test stub)."}', { status: 401, headers: { 'content-type': 'application/json' } })
    : new Response('offline test', { status: 503 }),
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'as-cache', KV_ORDERS: 'as-orders' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't',
    ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
    ADMIN_LINE_USER_IDS: ADMIN.lineUserId,
  },
});

const kvC = await mf.getKVNamespace('KV_CACHE');
const prof = (p, bal) => JSON.stringify({ shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance: bal, registeredAt: CREATED_AT, updatedAt: CREATED_AT });
for (const p of players) {
  await kvC.put(`USER_${p.lineUserId}`, prof(p, 5000));
  await kvC.put(`USER_${p.shortId}`, prof(p, 5000));
  await kvC.put(`RAW_LINE_${p.shortId}`, p.lineUserId);
}
await kvC.put('PLAYERS_LIST', JSON.stringify(players.map((p) => ({ id: p.shortId, shortId: p.shortId, lineUserId: p.lineUserId, name: p.name, balance: 5000 }))));
await kvC.put('ACTIVE_GROUP_ID', GROUP);
await kvC.put('ACTIVE_ROUND', JSON.stringify({
  roundId: 'R_A', name: 'ROCKET A', targetMin: 330, targetMax: 380,
  status: 'ACTIVE', isChotoy: false, quoteReleased: true, updatedAt: CREATED_AT,
}));

const call = async (functionName, args = []) => {
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ functionName, args }),
  });
  const j = await res.json();
  return { status: res.status, body: j?.data || j };
};
const rpc = async (fn, args) => (await call(fn, args)).body;
const wait = () => new Promise((r) => setTimeout(r, 300));
const say = async (p, text) => { await rpc('simulateTextMessageFromDashboard', [text, p.lineUserId]); await wait(); };
const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
const stub = ns.get(ns.idFromName('rocket-global-state'));
const getKey = async (k) => JSON.parse((await stub.multi([k]))[0] || 'null');
const order = (no) => getKey(`ORDER_${no}`);
const round = () => getKey('ACTIVE_ROUND');
const inFlight = async () => (await getKey('IN_FLIGHT_ROUNDS')) || [];
const band = (o) => `${o?.rangeMin}-${o?.rangeMax}`;
const balances = async () => {
  const d = await rpc('getDashboardData');
  return Object.fromEntries(players.map((p) => [p.shortId, Number((d.players || []).find((x) => x.shortId === p.shortId || x.id === p.shortId)?.balance)]));
};
const newest = async (p, amount) => {
  const d = await rpc('getDashboardData');
  return (d.bets || []).filter((b) => b.creatorId === p.shortId && Number(b.amount) === amount)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0]?.orderNumber;
};

// ── 1. Price after Final Call ──────────────────────────────────────────────
console.log('PRICE AFTER FINAL CALL');
await say(P2, 'ชล500');
const d1 = await newest(P2, 500);
await say(P3, `ต #${d1}`);
check('duel on rocket A at 330-380', (await order(d1))?.status === 'matched' && band(await order(d1)) === '330-380', JSON.stringify(await order(d1))?.slice(0, 120));
await call('adminBroadcastFinalCall', ['ALL']);
check('Final Call locks rocket A', (await round())?.status === 'CLOSED');

const q1 = await call('adminBroadcastQuote', ['ALL', 'ROCKET B', 400, 450, false]);
check('a price after Final Call asks for confirmation', q1.body?.success === false && q1.body?.needsConfirm === 'correct_closed_price', JSON.stringify(q1.body).slice(0, 160));
check('  and the duel in the air keeps 330-380', band(await order(d1)) === '330-380', band(await order(d1)));
let r = await round();
check('  and rocket A keeps its name, price and lock', r?.name === 'ROCKET A' && r?.targetMin === 330 && r?.targetMax === 380 && r?.status === 'CLOSED', JSON.stringify(r));

const q2 = await call('adminBroadcastQuote', ['ALL', 'ROCKET B', 340, 390, false, true]);
r = await round();
check('a confirmed correction moves the duel to 340-390', !q2.body?.needsConfirm && band(await order(d1)) === '340-390', `${JSON.stringify(q2.body).slice(0, 120)} ${band(await order(d1))}`);
check('  and keeps the rocket name and the lock', r?.name === 'ROCKET A' && r?.status === 'CLOSED' && r?.roundId === 'R_A', JSON.stringify(r));
await call('adminBroadcastQuote', ['ALL', 'x', 330, 380, false, true]);
check('  (corrected back to 330-380)', band(await order(d1)) === '330-380');

// ── 4 + 8. Rocket in the air, settle and open guards ───────────────────────
console.log('\nROCKET IN THE AIR');
const open1 = await call('adminOpenNextRocket', ['ALL', 'ROCKET B', 'quote', 400, 450, false, false]);
check('opening B after Final Call needs no confirmation', open1.body?.success === true && (await inFlight()).length === 1, JSON.stringify(open1.body).slice(0, 160));
const roundB = (await round())?.roundId;
await say(P2, 'ชถ300');
const d2 = await newest(P2, 300);
await say(P4, `ต #${d2}`);
check('duel on rocket B at 400-450', (await order(d2))?.status === 'matched' && band(await order(d2)) === '400-450');
let before = await balances();

const s1 = await call('adminResolveBets', [370, 400, 450]);
check('settle without the board round id is refused while A is in the air', s1.status === 409 && s1.body?.roundMismatch === true, `${s1.status} ${JSON.stringify(s1.body).slice(0, 160)}`);
const s2 = await call('adminResolveBets', [370, 400, 450, 'R_SOMETHING_ELSE']);
check('settle naming another round is refused', s2.status === 409 && s2.body?.roundMismatch === true, `${s2.status}`);
check('  nothing moved: duel B still matched, balances unchanged',
  (await order(d2))?.status === 'matched' && JSON.stringify(await balances()) === JSON.stringify(before));

const o2 = await call('adminOpenNextRocket', ['ALL', 'ROCKET C', 'pre_quote', 0, 0, false, false]);
check('opening C while B still takes bets asks for confirmation', o2.body?.success === false && o2.body?.needsConfirm === 'close_open_round', JSON.stringify(o2.body).slice(0, 160));
check('  and nothing was parked or closed', (await inFlight()).length === 1 && (await round())?.status === 'ACTIVE' && (await round())?.roundId === roundB && (await order(d2))?.status === 'matched');

// 425 s is inside B's 400-450 (a draw). The typed band 1-2 would make it a high win.
const s3 = await call('adminResolveBets', [425, 1, 2, roundB]);
const st = await order(d2);
check('settle with the board round id succeeds', s3.status === 200 && s3.body?.success === true, `${s3.status} ${JSON.stringify(s3.body).slice(0, 160)}`);
check('  on the announced band 400-450, not the typed 1-2 (draw)', st?.status === 'settled' && st?.winnerSide === 'draw' && Number(st?.settleTMin) === 400 && Number(st?.settleTMax) === 450, `${st?.winnerSide} ${st?.settleTMin}-${st?.settleTMax}`);
const flt = (await inFlight())[0];
const sA = await call('adminResolveInFlightRound', [flt.roundId, 390]);
check('rocket A settles from its own card (390 s, high wins)', sA.body?.success === true && (await order(d1))?.winnerSide === 'high');

// ── 6. Finished rocket ─────────────────────────────────────────────────────
console.log('\nFINISHED ROCKET');
check('rocket B is RESOLVED', (await round())?.status === 'RESOLVED');
const fc = await call('adminBroadcastFinalCall', ['ALL']);
check('Final Call on it is refused and it stays RESOLVED', fc.body?.success === false && (await round())?.status === 'RESOLVED', JSON.stringify(fc.body).slice(0, 120));
const msg1 = await call('sendAdminMessageToLine', ['ALL', 'ปิดรับดวล']);
check('typed "ปิดรับดวล" is refused too', msg1.body?.success === false && (await round())?.status === 'RESOLVED');
await say(ADMIN, 'ปิดรอบ');
check('LINE "ปิดรอบ" leaves it RESOLVED', (await round())?.status === 'RESOLVED');

// ── 5. LINE admin chat ─────────────────────────────────────────────────────
console.log('\nLINE ADMIN CHAT');
const ridBefore = (await round())?.roundId;
await say(ADMIN, 'รอบนี้ราคาดี');
await say(ADMIN, 'เปิดเลย');
check('admin chat "รอบนี้ราคาดี" / "เปิดเลย" opens nothing', (await round())?.roundId === ridBefore && (await inFlight()).length === 0);
await call('adminBroadcastQuote', ['ALL', 'ROCKET C', 330, 380, false]);
check('a price after a finished rocket opens a new one', (await round())?.status === 'ACTIVE' && (await round())?.roundId !== ridBefore);
await say(P2, 'ชล200');
const open3 = await newest(P2, 200);
const ridC = (await round())?.roundId;
await say(ADMIN, 'เปิดรอบ ROCKET D');
check('"เปิดรอบ D" is refused while C takes bets', (await round())?.roundId === ridC && (await order(open3))?.status === 'pending_match');
await say(ADMIN, 'ปิดรับดวล');
await say(ADMIN, 'เปิดรอบ ROCKET D');
r = await round();
check('after ปิดรับดวล it opens D (unpriced)', r?.name === 'ROCKET D' && r?.status === 'ACTIVE' && r?.quoteReleased === false && (await order(open3))?.status === 'cancelled', JSON.stringify(r));

// ── 3. Bare range before the first price ───────────────────────────────────
console.log('\nBARE RANGE');
const br = await call('sendAdminMessageToLine', ['ALL', '300-350']);
r = await round();
check('"300-350" before the first price is refused', br.body?.success === false && r?.targetMin === 330 && r?.targetMax === 380 && r?.quoteReleased === false, JSON.stringify(br.body).slice(0, 120));

// ── 2. Unpriced rocket after Final Call ────────────────────────────────────
console.log('\nUNPRICED AFTER FINAL CALL');
await say(ADMIN, 'ปิดรับดวล');
const q3 = await call('adminBroadcastQuote', ['ALL', 'ROCKET E', 300, 350, false, true]);
r = await round();
check('a price on a closed, unpriced rocket is refused even when confirmed', q3.body?.success === false && r?.status === 'CLOSED' && r?.quoteReleased === false && r?.name === 'ROCKET D', JSON.stringify(q3.body).slice(0, 140));

// ── 7. Half-paid settlement ────────────────────────────────────────────────
console.log('\nHALF-PAID SETTLEMENT');
await stub.writeMany([['ACTIVE_ROUND', JSON.stringify({ ...r, quoteReleased: true, partialSettlement: { roundId: r.roundId, orderNumbers: ['1111'], finalSeconds: 360, tMin: 330, tMax: 380 } })]]);
const p1 = await call('adminOpenNextRocket', ['ALL', 'ROCKET F', 'quote', 330, 380, false, false, true]);
const p2 = await call('adminBroadcastQuote', ['ALL', 'ROCKET F', 330, 380, false, true]);
const p3 = await call('sendAdminMessageToLine', ['ALL', 'เปิดรอบ']);
await say(ADMIN, 'เปิดรอบ ROCKET F');
r = await round();
check('next rocket refused', p1.body?.success === false && /จ่ายไม่ครบ/.test(p1.body?.error || ''), JSON.stringify(p1.body).slice(0, 140));
check('price refused', p2.body?.success === false && /จ่ายไม่ครบ/.test(p2.body?.error || ''));
check('typed "เปิดรอบ" refused', p3.body?.success === false);
check('LINE "เปิดรอบ F" refused; the rocket stays closed with its lock', r?.name === 'ROCKET D' && r?.status === 'CLOSED' && r?.partialSettlement?.finalSeconds === 360);

// ── Money ──────────────────────────────────────────────────────────────────
console.log('\nMONEY');
const end = await balances();
const total = Object.values(end).reduce((a, b) => a + b, 0);
// One decided duel (500 pt, fee 50); the B duel was a draw; the open 200 refunded.
check('every point accounted for: 20000 - 50 fee', total === 19950, JSON.stringify(end));

await mf.dispose();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
