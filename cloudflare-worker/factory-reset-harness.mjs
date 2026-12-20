/**
 * Regression harness for the Factory Reset (resetGoogleSheetsDatabase).
 *
 * A reset is meant to leave nothing of the test period behind. It used to
 * clear players, transactions and the open board but keep every order record,
 * the matched and settled lists and the daily summaries, so orders naming
 * deleted players stayed visible to the admin tools — and a DO miss would
 * re-adopt an order straight from KV_ORDERS.
 *
 * Run: node factory-reset-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

const ADMIN_KEY = 'test_admin_key';
const CH = 'test_secret';
const GID = 'C0123456789abcdef0123456789abcdef';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'factory-reset-harness-'));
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

const P1 = { shortId: 'PL000001', lineUserId: 'U' + 'a'.repeat(26) + '000001', name: 'เสือใหญ่' };
const P2 = { shortId: 'PL000002', lineUserId: 'U' + 'a'.repeat(26) + '000002', name: 'สิงห์เหนือ' };
const ADM = { shortId: 'PL000009', lineUserId: 'U' + 'a'.repeat(26) + '000009', name: 'แอดมิน' };
const START = 5000;

const mf = new Miniflare({
  // Nothing leaves the machine. LINE answers the way it answers the fake
  // token these tests carry (401); any other host is refused.
  outboundService: (req) => /^https:\/\/api(-data)?\.line\.me\//.test(req.url)
    ? new Response('{"message":"Authentication failed (offline test stub)."}', { status: 401, headers: { 'content-type': 'application/json' } })
    : new Response('offline test', { status: 503 }),
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'fr-c', KV_ORDERS: 'fr-o' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: CH, LINE_CHANNEL_ACCESS_TOKEN: 't',
    ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test', ADMIN_LINE_USER_IDS: ADM.lineUserId,
  },
});

// Seed players, plus a round and two open orders for the round-binding test:
// #7001 belongs to an OLD rocket, #7002 to the current one.
const kvC = await mf.getKVNamespace('KV_CACHE');
const kvO = await mf.getKVNamespace('KV_ORDERS');
const everyone = [P1, P2, ADM];
for (const p of everyone) {
  const prof = JSON.stringify({ shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance: START, registeredAt: 1, updatedAt: 1 });
  await kvC.put(`USER_${p.lineUserId}`, prof);
  await kvC.put(`USER_${p.shortId}`, prof);
  await kvC.put(`RAW_LINE_${p.shortId}`, p.lineUserId);
}
await kvC.put('PLAYERS_LIST', JSON.stringify(everyone.map((p) => ({ id: p.shortId, shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance: START }))));
await kvC.put('ACTIVE_GROUP_ID', GID);
await kvC.put('ACTIVE_ROUND', JSON.stringify({ roundId: 'RND_CURRENT', name: 'SEED', targetMin: 330, targetMax: 380, status: 'ACTIVE', isChotoy: false, quoteReleased: true, updatedAt: 1 }));
const seedOrder = (no, roundId) => ({
  orderNumber: no, creatorId: P1.shortId, creatorName: P1.name, creatorLineUserId: P1.lineUserId,
  side: 'high', amount: 300, betType: 'custom_range', rangeMin: 300, rangeMax: 350, status: 'pending_match',
  groupId: GID, rocketName: 'SEED', roundId, createdAt: 1750000000000 + Number(no), id: `bet_${no}`,
  playerHighId: P1.shortId, playerHighName: P1.name,
});
const o7001 = seedOrder('7001', 'RND_OLD');
const o7002 = seedOrder('7002', 'RND_CURRENT');
await kvO.put('ORDER_7001', JSON.stringify(o7001));
await kvO.put('ORDER_7002', JSON.stringify(o7002));
await kvC.put('PENDING_ORDERS_LIST', JSON.stringify([o7001, o7002]));

// A matched order, a settled day and a used slip, as the test period leaves them.
const matched = { ...o7002, orderNumber: '7003', id: 'bet_7003', status: 'matched', matcherId: P2.shortId, matcherName: P2.name };
await kvO.put('ORDER_7003', JSON.stringify(matched));
await kvC.put('MATCHED_ORDERS_LIST', JSON.stringify([matched]));
await kvC.put('SETTLED_ORDERS_LIST', JSON.stringify([{ ...matched, status: 'settled' }]));
await kvC.put('SETTLED_DAY_2026-10-25', JSON.stringify([{ ...matched, status: 'settled', settledAt: 1 }]));

const rpc = async (functionName, args = []) => {
  // As the console: a reservation carries the account version the list showed.
  if (functionName === 'adminReservePayout' && args.length < 5) {
    const l = await rpc('adminListPayouts', ['devListdevListdevList']);
    args = [args[0], args[1], args[2], args[3] === true, (l?.players || []).find((r) => r.playerId === args[0])?.destRev || 'none'];
  }
  args = await shownAccount(functionName, args || [], rpc);
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ functionName, args }),
  });
  return (await res.json())?.data;
};

console.log('\nFACTORY RESET HARNESS\n');

// Touch the orders through the Worker so the DO holds its own copies too.
for (const no of ['7001', '7002', '7003']) await rpc('adminInspectOrder', [no]);
const before = await rpc('adminListOrders', []);
check('seeded orders are visible before the reset', before?.count === 3, `count=${before?.count}`);

const refused = await rpc('resetGoogleSheetsDatabase', ['000000']);
check('reset without the right PIN is refused', !refused?.success, JSON.stringify(refused));

await rpc('adminSetDangerPin', ['5839']);
const res = await rpc('resetGoogleSheetsDatabase', ['5839']);
check('reset with the PIN succeeds', res?.success === true, JSON.stringify(res));
check('reset reports the orders it cleared', Number(res?.ordersCleared) >= 3, `ordersCleared=${res?.ordersCleared}`);

const after = await rpc('adminListOrders', []);
check('no order records remain', after?.count === 0, `count=${after?.count}`);
for (const no of ['7001', '7002', '7003']) {
  const r = await rpc('adminInspectOrder', [no]);
  check(`order #${no} is gone from DO and KV (not re-adopted)`, r?.found === false, JSON.stringify(r)?.slice(0, 120));
}
const dash = await rpc('getDashboardData', []);
check('players, transactions and board are empty', dash?.players?.length === 0 && dash?.transactions?.length === 0 && dash?.bets?.length === 0,
  JSON.stringify({ p: dash?.players?.length, t: dash?.transactions?.length, b: dash?.bets?.length }));
check('active LINE group is kept', dash?.activeGroupId === GID, dash?.activeGroupId);
const sum = await rpc('adminGetDailySummary', ['2026-10-25']);
check('daily summary for the test period is empty', sum?.count === 0, `count=${sum?.count}`);
const pin = await rpc('adminGetDangerPinStatus', []);
check('reset PIN stays configured', pin?.configured === true, JSON.stringify(pin));

// ── Race: the Admin Console keeps polling while the reset runs ──
// The reset deleted PLAYERS_LIST first and the player records after. A
// dashboard poll in between found the list missing, rebuilt it from the
// records not yet deleted and wrote it back — every balance included. The
// list then outlived the reset, and a player who messaged the bot got the
// old balance back from it.
console.log('\n  -- reset while the console polls --');
const racers = Array.from({ length: 80 }, (_, i) => ({
  lineUserId: `U${String(i).padStart(32, 'e')}`,
  name: `Racer ${i}`,
}));
for (const r of racers) await rpc('adminCreatePlayer', [r.lineUserId, r.name, 5000]);
const seeded = await rpc('getDashboardData', []);
check('racers are seeded with credit', (seeded?.players || []).filter((p) => p.balance === 5000).length === racers.length,
  `players=${seeded?.players?.length}`);
let polling = true;
const poller = (async () => { while (polling) await rpc('getDashboardData', []); })();
const pollers = [poller, ...Array.from({ length: 5 }, () => (async () => { while (polling) await rpc("getDashboardData", []); })())];
const raced = await rpc('resetGoogleSheetsDatabase', ['5839']);
polling = false;
await Promise.all(pollers);
check('reset under polling succeeds', raced?.success === true, JSON.stringify(raced)?.slice(0, 120));
const afterRace = await rpc('getDashboardData', []);
check('no player and no credit survive a reset under polling', (afterRace?.players || []).length === 0,
  JSON.stringify((afterRace?.players || []).map((p) => [p.shortId, p.balance])));
const back = await rpc('adminCreatePlayer', [racers[0].lineUserId, racers[0].name, 0]);
const again = await rpc('getDashboardData', []);
const reborn = (again?.players || []).find((p) => p.lineUserId === racers[0].lineUserId);
check('a returning player starts at 0, not the old balance', reborn && reborn.balance === 0, JSON.stringify(reborn));

// ── R6-1: period close ──
console.log('\nPERIOD CLOSE');
{
  const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
  const stub = ns.get(ns.idFromName('rocket-global-state'));
  const U = 'U0123456789abcdef0123456789abc999';
  await rpc('adminCreatePlayer', [U, 'Payee', 0]);
  const pl = (await rpc('getDashboardData', []))?.players.find((p) => p.lineUserId === U);
  await rpc('adminSetPlayerBalance', [pl.shortId, 1000, 'Payee', 0]);
  await rpc('adminSetPlayerBank', [pl.shortId, 'กสิกรไทย', '123-4-56789-0', 'Payee']);
  // Claim a slip reference so we can see it survives.
  await stub.writeMany([['CLAIM_SLIP:KEEP-ME-123', '{}']], Date.now() + 86400_000);
  const r = await rpc('adminReservePayout', [pl.shortId, 300, 'req_reset_1', true]);
  check('a payout is reserved', r?.success === true, JSON.stringify(r));
  const b1 = await rpc('resetGoogleSheetsDatabase', ['5839']);
  check('reset refuses while a payout is reserved, nothing deleted',
    b1?.success === false && (b1.openEntries || []).some((t) => t.status === 'reserved') && (await rpc('getDashboardData', []))?.players.some((p) => p.lineUserId === U), JSON.stringify(b1).slice(0, 200));
  const dev = 'devResetdevResetdevR';
  const st = await rpc('adminStartPayout', [r.payout.id, dev]);
  const b2 = await rpc('resetGoogleSheetsDatabase', ['5839']);
  check('reset refuses while a payout is being sent', b2?.success === false && (b2.openEntries || []).some((t) => t.status === 'sending'), JSON.stringify(b2).slice(0, 200));
  await rpc('adminCompletePayout', [r.payout.id, dev, st.attemptId, 'KB-RESET-01']);

  // While a reset is under way no money moves (a reservation racing the reset).
  const begun = JSON.parse(await stub.periodClose('begin', '[]'));
  const otherEnd = JSON.parse(await stub.periodClose('end', JSON.stringify({ closeId: 'someone-else' })));
  check('  another operation cannot end this close', otherEnd.ok === false && otherEnd.reason === 'not_owner', JSON.stringify(otherEnd));
  const racing = await rpc('adminReservePayout', [pl.shortId, 100, 'req_reset_2', true]);
  const balNow = (await rpc('getDashboardData', []))?.players.find((p) => p.lineUserId === U)?.balance;
  check('during the reset a reservation is refused and the balance is unchanged', begun.ok === true && racing?.success === false && balNow === 700, JSON.stringify({ racing, balNow }).slice(0, 200));
  // An interrupted reset (no "end") keeps money frozen until the next attempt.
  const stillFrozen = await rpc('adminReservePayout', [pl.shortId, 100, 'req_reset_3', true]);
  check('  an interrupted reset leaves money movements frozen', stillFrozen?.success === false);
  // A second reset while this close is running is refused and leaves it frozen.
  const second = await rpc('resetGoogleSheetsDatabase', ['5839']);
  const frozen2 = await rpc('adminReservePayout', [pl.shortId, 100, 'req_reset_4', true]);
  check('overlapping reset is refused and does not release the first close', second?.success === false && /กำลังทำอยู่/.test(second?.error || '') && frozen2?.success === false, JSON.stringify(second).slice(0, 160));
  // A deposit that arrives during the close is parked, not lost.
  const parkedTx = { id: 'TXPARKED0001', playerId: pl.shortId, lineUserId: U, playerName: 'Payee', status: 'escalated', type: 'deposit', requestedAmount: 777, actualAmount: 0, slipRef: 'MIDRESET77', createdAt: Date.now() };
  await stub.upsertTransaction(JSON.stringify(parkedTx));
  // That close dies after deleting (marked failed); the next reset resumes it.
  await stub.periodClose('fail', JSON.stringify({ closeId: begun.closeId, why: 'test' }));
  // The resumed reset itself fails after deletion has started (Worker error handler).
  await stub.writeMany([['TEST_RESET_FAIL_ONCE', '1']]);
  const forced = await rpc('resetGoogleSheetsDatabase', ['5839']);
  const frozen3 = await rpc('adminReservePayout', [pl.shortId, 100, 'req_reset_6', true]);
  const closingRow = JSON.parse((await stub.multi(['LEDGER_CLOSING']))[0] || 'null');
  check('a failure after deletion starts is reported, not success', forced?.success === false && forced?.incomplete === true, JSON.stringify(forced).slice(0, 200));
  check('  money stays frozen and the close is marked failed for the next reset', frozen3?.success === false && closingRow?.state === 'failed', JSON.stringify(closingRow));
  check('  the deposit parked mid-reset is still parked', (await stub.multi(['CLOSE_DEFERRED_TXPARKED0001']))[0] !== null);
  const stillFrozen2 = await rpc('adminReservePayout', [pl.shortId, 100, 'req_reset_5', true]);
  check('  a failed close stays frozen (nothing unfreezes on its own)', stillFrozen2?.success === false);

  const done = await rpc('resetGoogleSheetsDatabase', ['5839']);
  check('the next reset resumes the failed close and succeeds', done?.success === true, JSON.stringify(done).slice(0, 200));
  const after = await rpc('getDashboardData', []);
  const survived = (after?.transactions || []).find((t) => t.id === 'TXPARKED0001');
  check('  the deposit that arrived mid-reset survives for review in the new period', survived?.status === 'escalated' && done?.restoredDuringReset === 1, JSON.stringify({ s: survived?.status, r: done?.restoredDuringReset }));
  const afterRec = JSON.parse((await stub.multi(['TXREC_TXPARKED0001']))[0] || 'null');
  check('  with its permanent record', afterRec?.id === 'TXPARKED0001');
  const unfrozen = JSON.parse(await stub.txn(JSON.stringify({ balances: [] })));
  check('  and money moves again', unfrozen.ok === true, JSON.stringify(unfrozen.reason));
  // Clear the parked deposit so later checks start from an empty period.
  await rpc('adminRejectTransaction', ['TXPARKED0001', 'test']);
  const counts = JSON.parse(await stub.periodClose('count', JSON.stringify(['TXREC_', 'TXDAY_', 'USER_', 'CLAIM_SLIP:', 'CLAIM_PAYOUT_RECEIPT:']))).counts;
  check('  no old permanent records are left (only the parked deposit, re-recorded)', counts.TXREC_ === 1 && counts.TXDAY_ === 1 && counts.USER_ === 0, JSON.stringify(counts));
  check('  used slip and payout references are kept', counts['CLAIM_SLIP:'] >= 1 && counts['CLAIM_PAYOUT_RECEIPT:'] >= 1, JSON.stringify(counts));
  const since = Number((await stub.multi(['LEDGER_RECORDS_SINCE']))[0]);
  check('  a new coverage period starts at the reset', since > Date.now() - 60_000, String(since));
  const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() + 7 * 3600_000 - 86400_000).toISOString().slice(0, 10);
  const oldRange = await rpc('adminTransactionsForRange', [yesterday, today]);
  check('  a period starting before the reset is not complete', oldRange?.success === true && oldRange.complete === false, JSON.stringify(oldRange).slice(0, 200));
  const todayOnly = await rpc('adminTransactionsForRange', [today, today]);
  check('  a reset in the middle of the day makes that day partial, not complete', todayOnly?.success === true && todayOnly.complete === false, JSON.stringify(todayOnly).slice(0, 200));
  // First money of the new period works.
  await rpc('adminCreatePlayer', [U, 'Payee', 0]);
  const pl2 = (await rpc('getDashboardData', []))?.players.find((p) => p.lineUserId === U);
  const first = await rpc('adminSetPlayerBalance', [pl2.shortId, 50, 'Payee', 0]);
  check('  the first balance change of the new period goes through', first?.success !== false && (await rpc('getDashboardData', []))?.players.find((p) => p.lineUserId === U)?.balance === 50, JSON.stringify(first).slice(0, 200));
}

console.log(`\n${pass} passed, ${fail} failed`);
await mf.dispose();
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
