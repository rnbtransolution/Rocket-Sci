/**
 * Regression harness: a player may shift the ช่าง price by any whole second
 * from ±1 to ±50 (client request, 16 Dec 2026; was ±5 and ±10 only).
 *
 * Price 330-380 is out. Asserted through the real message handler:
 *  * +23ชล500 → 353-403, -50ถ200 → 280-330, 7ชถ300 (no sign) → 337-387;
 *  * +51ชล100 and 0ชล100 open nothing and take no points;
 *  * a player's own range (300-350ล200) is unaffected;
 *  * a corrected price (340-390) moves the +23 / -50 orders with their offset.
 *
 * Usage:  node quote-offset-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADMIN_KEY = 'test_admin_key';
const CREATED_AT = 1750000000000;

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'quote-offset-harness-'));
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
const [P1, P2, P3, P4] = players;

console.log('QUOTE OFFSET HARNESS\n');

const mf = new Miniflare({
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'qo-cache', KV_ORDERS: 'qo-orders' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  outboundService: () => new Response('{}', { status: 200 }),
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't',
    ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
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
await kvC.put('ACTIVE_GROUP_ID', 'C00000000000000000000000000000001');
await kvC.put('ACTIVE_ROUND', JSON.stringify({
  roundId: 'R_TEST_1', name: 'บั้งไฟทดสอบ', targetMin: 330, targetMax: 380,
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
const say = (p, text) => rpc('simulateTextMessageFromDashboard', [text, p.lineUserId]);
const settle = () => new Promise((r) => setTimeout(r, 300));
const dash = async () => { await settle(); return rpc('getDashboardData'); };
const bal = (d, p) => Number((d.players || []).find((x) => x.id === p.shortId || x.shortId === p.shortId)?.balance);
const mine = (d, p, amount) => (d.bets || []).find((b) => b.creatorId === p.shortId && Number(b.amount) === amount);
const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
const stub = ns.get(ns.idFromName('rocket-global-state'));
const order = async (no) => JSON.parse((await stub.multi([`ORDER_${no}`]))[0] || 'null');
const band = (o) => `${o?.rangeMin}-${o?.rangeMax}`;

// ── Orders with offsets ────────────────────────────────────────────────────
await say(P1, '+23ชล500');
await say(P2, '-50ถ200');
await say(P3, '7ชถ300');
await say(P4, '+51ชล100');
await say(P4, '0ชล100');
await say(P4, '300-350ล200');
let d = await dash();

const o1 = mine(d, P1, 500);
check('+23ชล500 opens 353-403 high', o1 && band(o1) === '353-403' && o1.side === 'high', JSON.stringify(o1 && [band(o1), o1.side]));
check('  ...stores offset +23', o1 && Number((await order(o1.orderNumber))?.offset) === 23);
const o2 = mine(d, P2, 200);
check('-50ถ200 opens 280-330 low', o2 && band(o2) === '280-330' && o2.side === 'low', JSON.stringify(o2 && [band(o2), o2.side]));
const o3 = mine(d, P3, 300);
check('7ชถ300 (no sign) opens 337-387', o3 && band(o3) === '337-387', JSON.stringify(o3 && band(o3)));
check('+51ชล100 opens nothing', !mine(d, P4, 100), JSON.stringify(mine(d, P4, 100)));
const own = mine(d, P4, 200);
check("player's own range 300-350 untouched", own && band(own) === '300-350', JSON.stringify(own && band(own)));
check('P4 charged only for the 200 pt own-range order', bal(d, P4) === 4800, String(bal(d, P4)));

// ── A corrected price carries the offset along ─────────────────────────────
console.log('\nCORRECTED PRICE 340-390');
const rq = await call('adminBroadcastQuote', ['ALL', 'ช่างทดสอบ', 340, 390, false]);
check('price correction accepted', rq.status === 200 && rq.body?.success !== false, JSON.stringify(rq.body).slice(0, 200));
await settle();
check('+23 order moves to 363-413', band(await order(o1?.orderNumber)) === '363-413', band(await order(o1?.orderNumber)));
check('-50 order moves to 290-340', band(await order(o2?.orderNumber)) === '290-340', band(await order(o2?.orderNumber)));
check('own range stays 300-350', band(await order(own?.orderNumber)) === '300-350', band(await order(own?.orderNumber)));

await mf.dispose();
rmSync(outDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
