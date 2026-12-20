/**
 * Regression harness for 14 Dec 2026:
 *  1. กระดานดวล lists orders waiting for the ช่าง's price in their own
 *     "รอราคาช่าง" section (command, no seconds), and they can be taken.
 *  2. A payout account set or changed in the last 24 hours is flagged on the
 *     payout page, and recording a payout to it needs a confirmation.
 *
 * Usage:  node board-bank-flag-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

const ADMIN_KEY = 'test_admin_key';
const CH = 'test_channel_secret';
const CREATED_AT = 1750000000000;
const GROUP = 'C0123456789abcdef0123456789abcdef';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'board-bank-harness-'));
const bundlePath = join(outDir, 'worker.mjs');
const banner = {
  js: `{ const __s=function(n){return this.get(this.idFromName(n));};
        Object.defineProperty(Object.prototype,'getByName',
          {value:__s,configurable:true,writable:true,enumerable:false}); }`,
};
await build({
  entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['worker', 'browser'],
  external: ['cloudflare:workers'], outfile: bundlePath, banner, logLevel: 'error',
});
const ftPath = join(outDir, 'ft.mjs');
await build({ entryPoints: ['src/flexTemplates.ts'], bundle: true, format: 'esm', platform: 'neutral', outfile: ftPath, logLevel: 'error' });
const ft = await import(ftPath);

console.log('BOARD + BANK FLAG HARNESS\n');

// ── 1. Board card ──────────────────────────────────────────────────────────
console.log('BOARD CARD');
const priced = { orderNumber: '4802', amount: 500, side: 'high', creatorName: 'A', rangeMin: 330, rangeMax: 380, status: 'pending_match' };
const waitHigh = { orderNumber: '5021', amount: 500, side: 'high', creatorName: 'B', offset: 0, betType: 'pre_quote', status: 'pending_hold' };
const waitLow = { orderNumber: '5058', amount: 1000, side: 'low', creatorName: 'C', offset: 5, betType: 'pre_quote', status: 'pending_hold' };
const stale = { orderNumber: '5100', amount: 100, side: 'low', creatorName: 'D', status: 'matched' };
const card = JSON.stringify(ft.generatePendingBoardFlex([priced, waitHigh, waitLow, stale]));
check('priced order listed with its seconds', card.includes('#4802') && card.includes('330-380s'));
check('"รอราคาช่าง · 2 แผล" section present', card.includes('รอราคาช่าง · 2 แผล'));
check('waiting orders show the command, not seconds', card.includes('ชล · B') && card.includes('ชถ +5 · C'));
check('refund rule explained on the card', card.includes('ถ้าช่างไม่ต่อยราคา คืนแต้มทั้งสองฝ่าย'));
check('waiting orders can be taken from the card', card.includes('"text":"ต #5021"') && card.includes('"text":"ต #5058"'));
check('a matched order is not listed', !card.includes('#5100'));
check('title counts priced + waiting (3)', card.includes('รอคู่ 3 แผล'));
const onlyWaiting = JSON.stringify(ft.generatePendingBoardFlex([waitHigh]));
check('board with only waiting orders still shows them', onlyWaiting.includes('รอราคาช่าง · 1 แผล') && onlyWaiting.includes('#5021'));
const onlyPriced = JSON.stringify(ft.generatePendingBoardFlex([priced]));
check('board with only priced orders has no waiting section', !onlyPriced.includes('รอราคาช่าง'));

// ── 2. Bank flag ───────────────────────────────────────────────────────────
console.log('\nBANK FLAG');
const players = [1, 2].map((n) => ({ shortId: `PL00000${n}`, lineUserId: `Uaaaaa000000000${n}`, name: `PLAYER ${n}` }));
const [P1, P2] = players;
const mf = new Miniflare({
  // Nothing leaves the machine. LINE answers the way it answers the fake
  // token these tests carry (401); any other host is refused.
  outboundService: (req) => /^https:\/\/api(-data)?\.line\.me\//.test(req.url)
    ? new Response('{"message":"Authentication failed (offline test stub)."}', { status: 401, headers: { 'content-type': 'application/json' } })
    : new Response('offline test', { status: 503 }),
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'bb-cache', KV_ORDERS: 'bb-orders' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: CH, LINE_CHANNEL_ACCESS_TOKEN: 't',
    ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
  },
});
const kvC = await mf.getKVNamespace('KV_CACHE');
const prof = (p, bal, extra = {}) => JSON.stringify({ shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance: bal, registeredAt: CREATED_AT, updatedAt: CREATED_AT, ...extra });
// P2 has had the same account for days (set before this feature existed).
const oldAcct = { bankName: 'กสิกรไทย', accountNumber: '111-1-11111-1', accountName: 'PLAYER 2' };
for (const p of players) {
  const extra = p === P2 ? oldAcct : {};
  await kvC.put(`USER_${p.lineUserId}`, prof(p, 3000, extra));
  await kvC.put(`USER_${p.shortId}`, prof(p, 3000, extra));
  await kvC.put(`RAW_LINE_${p.shortId}`, p.lineUserId);
}
await kvC.put('PLAYERS_LIST', JSON.stringify(players.map((p) => ({ id: p.shortId, shortId: p.shortId, lineUserId: p.lineUserId, name: p.name, balance: 3000, ...(p === P2 ? oldAcct : {}) }))));
await kvC.put('ACTIVE_GROUP_ID', GROUP);
await kvC.put('ACTIVE_ROUND', JSON.stringify({ roundId: 'R1', name: 'R', targetMin: 330, targetMax: 380, status: 'ACTIVE', quoteReleased: true, updatedAt: CREATED_AT }));

const call = async (functionName, args = []) => {
  // As the console: a reservation carries the account version the list showed.
  if (functionName === 'adminReservePayout' && args.length < 5) {
    const l = (await call('adminListPayouts', ['devListdevListdevList'])).body;
    args = [args[0], args[1], args[2], args[3] === true, (l?.players || []).find((r) => r.playerId === args[0])?.destRev || 'none'];
  }
  args = await shownAccount(functionName, args || [], call);
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ functionName, args }),
  });
  const j = await res.json();
  return { status: res.status, body: j?.data || j };
};
let seq = 0;
const dm = async (p, text, group = false) => {
  const eventId = `e${++seq}`;
  const body = JSON.stringify({
    destination: 'G1',
    events: [{
      type: 'message', replyToken: 'a'.repeat(64), webhookEventId: eventId,
      source: group ? { type: 'group', groupId: GROUP, userId: p.lineUserId } : { type: 'user', userId: p.lineUserId },
      timestamp: Date.now(), message: { id: `m${eventId}`, type: 'text', text },
    }],
  });
  const sig = createHmac('sha256', CH).update(body).digest('base64');
  await (await mf.dispatchFetch('http://localhost/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body })).text();
  await new Promise((r) => setTimeout(r, 350));
};
const payRow = async (p) => ((await call('adminListPayouts')).body.players || []).find((x) => x.playerId === p.shortId);

let row = await payRow(P2);
check('an account older than this feature is not flagged', row?.hasAccount && !row?.bankFlag, JSON.stringify(row));

await dm(P1, 'กสิกร 012-3-45678-9 ผู้เล่น หนึ่ง');
row = await payRow(P1);
check('a first account sent by DM is flagged "new"', row?.bankFlag === 'new' && row?.bankUpdatedBy === 'player' && !row?.previousBank, JSON.stringify(row));

await dm(P2, 'ไทยพาณิชย์ 222-2-22222-2 คนอื่น');
row = await payRow(P2);
check('replacing an account is flagged "changed" with the old one shown',
  row?.bankFlag === 'changed' && row?.previousBank?.accountNumber === 'xxx-1111' && row?.accountNumber === 'xxx-2222',
  JSON.stringify(row));

// Bets rewrite the player directory inside the ledger: the flag must survive.
await dm(P2, 'ชล500', true);
row = await payRow(P2);
check('the flag survives a bet (ledger rewrite of the player list)', row?.bankFlag === 'changed' && row?.balance === 2500, JSON.stringify(row));

const first = await call('adminReservePayout', [P2.shortId, 1000, 'reqAAAAAA1']);
row = await payRow(P2);
check('paying to a fresh account needs confirmation; nothing deducted',
  first.body?.success === false && first.body?.needsConfirm === 'recent_bank_change' && row?.balance === 2500,
  JSON.stringify(first.body).slice(0, 160));
const second = await call('adminReservePayout', [P2.shortId, 1000, 'reqAAAAAA2', true]);
row = await payRow(P2);
check('confirmed payout is reserved once, points held', second.body?.success === true && second.body?.payout?.status === 'reserved' && row?.balance === 1500, JSON.stringify(second.body).slice(0, 160));
check('  the reservation answer shows the account masked', second.body?.payout?.destination?.accountNumber === 'xxx-2222', JSON.stringify(second.body?.payout?.destination));
const st = await call('adminStartPayout', [second.body?.payout?.id, 'devBank1devBank1devB']);
check('  the account it was approved for is given at "start"', st.body?.destination?.accountNumber?.replace(/\D/g, '') === '2222222222' && st.body?.attemptId, JSON.stringify(st.body?.destination));
const done = await call('adminCompletePayout', [second.body?.payout?.id, 'devBank1devBank1devB', st.body?.attemptId, 'BANKREF1']);
row = await payRow(P2);
check('  completing it changes no balance', done.body?.success === true && row?.balance === 1500, JSON.stringify(done.body).slice(0, 160));
const again = await call('adminCompletePayout', [second.body?.payout?.id, 'devBank1devBank1devB', st.body?.attemptId, 'BANKREF1']);
check('  a second complete is refused', again.body?.success === false, JSON.stringify(again.body).slice(0, 160));

await call('adminSetPlayerBank', [P2.shortId, 'ไทยพาณิชย์', '222-2-22222-2', 'คนอื่น']);
row = await payRow(P2);
check('saving the same account again does not move the timestamp or previous account',
  row?.bankUpdatedBy === 'player' && row?.previousBank?.accountNumber === 'xxx-1111', JSON.stringify(row));
await call('adminSetPlayerBank', [P2.shortId, 'กสิกรไทย', '111-1-11111-1', 'PLAYER 2']);
row = await payRow(P2);
check('an admin change is flagged too, by "admin"', row?.bankFlag === 'changed' && row?.bankUpdatedBy === 'admin', JSON.stringify(row));

// 25 hours later the flag is gone.
const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
const stub = ns.get(ns.idFromName('rocket-global-state'));
const old = Date.now() - 25 * 3600_000;
const [u, list] = (await stub.multi([`USER_${P1.lineUserId}`, 'PLAYERS_LIST'])).map((v) => JSON.parse(v));
u.bankUpdatedAt = old;
const list2 = list.map((x) => (x.shortId === P1.shortId ? { ...x, bankUpdatedAt: old } : x));
await stub.writeMany([[`USER_${P1.lineUserId}`, JSON.stringify(u)], [`USER_${P1.shortId}`, JSON.stringify(u)], ['PLAYERS_LIST', JSON.stringify(list2)]]);
row = await payRow(P1);
check('after 24 hours the account is no longer flagged', row?.hasAccount && !row?.bankFlag, JSON.stringify(row));
const plain = await call('adminReservePayout', [P1.shortId, 100, 'reqBBBBBB1']);
check('  and a payout needs no extra confirmation', plain.body?.success === true, JSON.stringify(plain.body).slice(0, 120));

await mf.dispose();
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
