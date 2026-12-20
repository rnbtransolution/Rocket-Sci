/**
 * Regression harness: correcting a wrong flight time re-settles the round
 * exactly, and the evening payout takes points off once.
 *
 * THE ROUND (6 duels, 3 players, ranges 350–400 / 300–340 / 340–350)
 *  The admin first types 345 (should be 395). Each pair is settled on 345,
 *  then corrected to 395, then corrected again to 320.
 *
 * ASSERTED
 *  * every balance after a correction equals settling once on the new time;
 *  * the platform keeps exactly Σ round(stake × 10%) of the decided duels;
 *  * a clawback may leave a balance negative (owner decision 2026-11-01);
 *  * the correction needs no PIN (16 Dec 2026; an old console's PIN arg is ignored), and refuses the same time;
 *  * a round past its 20:00 payout cutoff is not offered for correction;
 *  * adminRecordPayout deducts once per request id, refuses more than the
 *    balance, and the payout sheet lists it;
 *  * "ถอน" no longer opens a withdrawal; a bank account typed in DM is saved.
 *
 * Usage:  node correction-payout-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADMIN_KEY = 'test_admin_key';
const PIN = '4821';
const START = 10_000;
const RATE = 0.10;

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'correction-harness-'));
const bundlePath = join(outDir, 'worker.mjs');
const linePushes = [];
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

const players = [1, 2, 3].map((n) => ({ shortId: `PL00000${n}`, lineUserId: `U${'b'.repeat(26)}00000${n}`, name: `P${n}` }));
const prof = (p, bal) => ({ shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance: bal, registeredAt: 1, updatedAt: 1 });
const RANGES = [[350, 400], [300, 340], [340, 350]];
const STAKES = [500, 1000, 333, 2500, 700, 4000];
const NOW = Date.now();

const orders = STAKES.map((amount, i) => {
  const c = players[i % 3], m = players[(i + 1) % 3];
  const [rangeMin, rangeMax] = RANGES[i % 3];
  return {
    orderNumber: String(7101 + i), id: `bet_${7101 + i}`, roundId: 'R_FIX', rocketName: 'บั้งไฟสด',
    creatorId: c.shortId, creatorName: c.name, creatorLineUserId: c.lineUserId,
    matcherId: m.shortId, matcherName: m.name, matcherLineUserId: m.lineUserId,
    side: i % 2 ? 'high' : 'low', amount, betType: 'custom_range', rangeMin, rangeMax,
    status: 'matched', createdAt: NOW - 60_000 + i, matchedAt: NOW - 60_000 + i,
  };
});

/** Balances after settling every order once on `t`, from the confirmed rules. */
function expectedOn(t) {
  const bal = new Map(players.map((p) => [p.shortId, START]));
  let fee = 0;
  for (const o of orders) {
    bal.set(o.creatorId, bal.get(o.creatorId) - o.amount);
    bal.set(o.matcherId, bal.get(o.matcherId) - o.amount);
    const side = t < o.rangeMin ? 'low' : t > o.rangeMax ? 'high' : 'draw';
    if (side === 'draw') {
      bal.set(o.creatorId, bal.get(o.creatorId) + o.amount);
      bal.set(o.matcherId, bal.get(o.matcherId) + o.amount);
    } else {
      const f = Math.round(o.amount * RATE);
      const w = o.side === side ? o.creatorId : o.matcherId;
      bal.set(w, bal.get(w) + o.amount * 2 - f);
      fee += f;
    }
  }
  return { bal, fee };
}

const mf = new Miniflare({
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'cp-c', KV_ORDERS: 'cp-o' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  outboundService: async (req) => {
    if (/\/message\/push$/.test(new URL(req.url).pathname)) linePushes.push(JSON.parse(await req.text()));
    return new Response('{}', { status: 200 });
  },
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't',
    ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
  },
});
const kvO = await mf.getKVNamespace('KV_ORDERS');
const kvC = await mf.getKVNamespace('KV_CACHE');
const call = async (functionName, args) => {
  // As the console: a reservation carries the account version the list showed.
  if (functionName === 'adminReservePayout' && args.length < 5) {
    const l = (await call('adminListPayouts', ['devListdevListdevList'])).data;
    args = [args[0], args[1], args[2], args[3] === true, (l?.players || []).find((r) => r.playerId === args[0])?.destRev || 'none'];
  }
  // The console sends the balance it showed; absolute edits need it now.
  if (functionName === 'adminSetPlayerBalance' && args.length < 4) { const __d = (await call('getDashboardData', [])).data; const __pl = (__d?.players || []).find((p) => p && [p.id, p.shortId, p.lineUserId].includes(args[0])); args = [...args.slice(0, 3), Number(__pl?.balance) || 0]; }
  args = await shownAccount(functionName, args || [], call);
  const r = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ functionName, args }),
  });
  let body = null;
  try { body = await r.json(); } catch (_) {}
  return { status: r.status, data: body?.data ?? body };
};
const rpc = async (fn, args) => (await call(fn, args)).data;

const escrow = expectedOn(0).bal; // placeholder start; escrow = START − stakes
for (const p of players) escrow.set(p.shortId, START - orders.reduce((a, o) => a + (o.creatorId === p.shortId || o.matcherId === p.shortId ? o.amount : 0), 0));
for (const o of orders) await kvO.put(`ORDER_${o.orderNumber}`, JSON.stringify(o));
await kvC.put('MATCHED_ORDERS_LIST', JSON.stringify(orders));
await kvC.put('PLAYERS_LIST', JSON.stringify(players.map((p) => prof(p, escrow.get(p.shortId)))));
for (const p of players) {
  await kvC.put(`USER_${p.lineUserId}`, JSON.stringify(prof(p, escrow.get(p.shortId))));
  await kvC.put(`USER_${p.shortId}`, JSON.stringify(prof(p, escrow.get(p.shortId))));
  await kvC.put(`RAW_LINE_${p.shortId}`, p.lineUserId);
}
await kvC.put('ACTIVE_ROUND', JSON.stringify({ roundId: 'R_FIX', name: 'ลำทดสอบ', targetMin: 350, targetMax: 400, status: 'ACTIVE' }));

const balances = async () => {
  const d = (await rpc('getDashboardData', [])) || {};
  return new Map((d.players || []).map((p) => [p.shortId, Number(p.balance)]));
};
const sameAs = (got, exp) => players.every((p) => got.get(p.shortId) === exp.get(p.shortId));
const show = (m) => players.map((p) => `${p.name}=${m.get(p.shortId)}`).join(' ');

console.log('CORRECTION + PAYOUT HARNESS\n');

check('PIN set', (await call('adminSetDangerPin', [PIN])).status === 200);

const res = await rpc('adminResolveBets', [345, 350, 400]);
check('first settlement (wrong time 345) succeeds', res?.success === true && res?.resolvedCount === 6, JSON.stringify(res));
const b345 = await balances();
check('balances match settling on 345', sameAs(b345, expectedOn(345).bal), `${show(b345)} vs ${show(expectedOn(345).bal)}`);

const list = await rpc('adminListCorrectableRounds', []);
const round = (list?.rounds || []).find((r) => r.key === 'R_FIX');
check('round is offered for correction', !!round && round.finalTime === 345 && round.pairs === 6, JSON.stringify(list));
// Bets were placed as "บั้งไฟสด", the rocket was renamed "ลำทดสอบ" before the result.
check('the correction uses the name on the result card, not the name at bet time', round?.name === 'ลำทดสอบ', round?.name);

const same = await rpc('adminCorrectFlightTime', ['R_FIX', 345]);
check('same time is refused', same?.success === false, JSON.stringify(same));

const fix1 = await rpc('adminCorrectFlightTime', ['R_FIX', 395, '0000']);
check('correction 345 → 395 succeeds', fix1?.success === true && fix1?.correctedCount === 6, JSON.stringify(fix1));
{
  // No LINE group in this harness: the players' DMs carry the same names
  // (the group card uses the same round name, checked above).
  const alts = linePushes.flatMap((p) => (p.messages || []).map((m) => String(m.altText || '')));
  const resultCard = alts.find((a) => a.startsWith('ผล '));
  const correctionCard = alts.find((a) => a.startsWith('แก้ผลรอบ'));
  check('  result and correction messages name the same rocket',
    /ลำทดสอบ/.test(resultCard || '') && /ลำทดสอบ/.test(correctionCard || '') && !alts.some((a) => /บั้งไฟสด/.test(a)), JSON.stringify({ resultCard, correctionCard }));
}
const b395 = await balances();
const e395 = expectedOn(395);
{
  const cor = ((await rpc('getDashboardData', []))?.transactions || []).filter((t) => t.slipRef === 'RESULT_CORRECTION');
  const moved = (fix1?.changes || []).filter((c) => Math.round(c.delta * 100) !== 0);
  check('one correction audit entry per moved balance, with before/after',
    cor.length === moved.length && moved.every((c) => cor.some((t) => t.playerId === c.playerId && t.balanceBefore === c.before && t.balanceAfter === c.after && t.newTime === 395)),
    `${cor.length} entries vs ${moved.length} moved`);
}
check('balances equal settling once on 395', sameAs(b395, e395.bal), `${show(b395)} vs ${show(e395.bal)}`);
const total = (m) => [...m.values()].reduce((a, b) => a + b, 0);
const stakes = orders.reduce((a, o) => a + o.amount * 2, 0);
check('platform keeps exactly the 395 fees', total(escrow) + stakes - total(b395) === e395.fee,
  `kept ${total(escrow) + stakes - total(b395)}, fees ${e395.fee}`);

const stored = await Promise.all(orders.map(async (o) => JSON.parse(await kvO.get(`ORDER_${o.orderNumber}`))));
check('orders record the corrected time and history', stored.every((o) => o.finalTime === 395 && o.corrections?.length === 1 && o.corrections[0].fromTime === 345),
  JSON.stringify(stored.map((o) => [o.finalTime, o.corrections])));

const sum = await rpc('adminGetDailySummary', []);
check('daily summary shows the corrected result', sum?.count === 6 && (sum.orders || []).every((o) => Number(o.finalTime ?? o.flightTime ?? 395) === 395), JSON.stringify((sum?.orders || []).map((o) => o.finalTime)));

const fix2 = await rpc('adminCorrectFlightTime', ['R_FIX', 320]);
const b320 = await balances();
check('second correction 395 → 320 equals settling once on 320', fix2?.success === true && sameAs(b320, expectedOn(320).bal), `${show(b320)} vs ${show(expectedOn(320).bal)}`);

// Negative balance: P2 spends almost everything, then a correction claws back.
const p2 = players[1];
await rpc('adminSetPlayerBalance', [p2.shortId, 10, p2.name]);
const before = await balances();
const fix3 = await rpc('adminCorrectFlightTime', ['R_FIX', 395, PIN]);
const b3 = await balances();
const exp3 = new Map([...expectedOn(395).bal].map(([k, v]) => [k, v - expectedOn(320).bal.get(k) + before.get(k)]));
check('clawback may go negative and is exact', fix3?.success === true && sameAs(b3, exp3), `${show(b3)} vs ${show(exp3)}`);
check('negative balances are reported to the admin', (fix3?.negative || []).every((n) => n.balance < 0) && (fix3?.negative || []).length === [...b3.values()].filter((v) => v < 0).length,
  JSON.stringify(fix3?.negative));

// A round past its cutoff (settled 2 days ago) is not offered.
const old = { ...orders[0], orderNumber: '7199', roundId: 'R_OLD', status: 'settled', finalTime: 360, winnerSide: 'draw', payout: 0, settledAt: NOW - 3 * 86400_000, createdAt: NOW - 3 * 86400_000 };
const oldDay = new Date(NOW - 86400_000 + 7 * 3600_000).toISOString().slice(0, 10);
await kvO.put('ORDER_7199', JSON.stringify(old));
await kvC.put(`SETTLED_DAY_${oldDay}`, JSON.stringify([old]));
const list2 = await rpc('adminListCorrectableRounds', []);
check('round past its 20:00 cutoff is not offered', !(list2?.rounds || []).some((r) => r.key === 'R_OLD'), JSON.stringify(list2?.rounds?.map((r) => r.key)));
const lateFix = await rpc('adminCorrectFlightTime', ['R_OLD', 300, PIN]);
check('correcting it is refused', lateFix?.success === false, JSON.stringify(lateFix));

// ── Payout ──
// Payouts use the second player: the bank-capture checks below need p1 without an account.
const p1 = players[0];
const pp = players[1];
const before0 = (await balances()).get(pp.shortId);
const stale = await rpc('adminSetPlayerBalance', [pp.shortId, 5000, '', before0 + 123]);
check('balance edit from a stale view is refused', stale?.success === false && (await balances()).get(pp.shortId) === before0, JSON.stringify(stale));
const setOk = await rpc('adminSetPlayerBalance', [pp.shortId, 5000, '', before0]);
const adj = ((await rpc('getDashboardData', []))?.transactions || []).find((t) => t.slipRef === 'ADMIN_ADJUST' && t.playerId === pp.shortId);
check('balance edit writes its audit entry in the same commit, with before/after',
  setOk?.success !== false && adj && adj.balanceBefore === before0 && adj.balanceAfter === 5000 && adj.actualAmount === 5000 - before0, JSON.stringify(adj));
const bal1 = (await balances()).get(pp.shortId);
await rpc('adminSetPlayerBank', [pp.shortId, 'กสิกรไทย', '123-4-56789-0', 'P2']);
const old1 = await rpc('adminRecordPayout', [pp.shortId, 1000, 'req_old111']);
check('old one-step payout is refused (reserve first)', old1?.success === false && (await balances()).get(pp.shortId) === bal1, JSON.stringify(old1));
const pay = await rpc('adminReservePayout', [pp.shortId, 1000, 'req_abc123', true]);
check('payout reserved before the transfer', pay?.success === true && pay?.balance === bal1 - 1000 && pay?.payout?.status === 'reserved', JSON.stringify(pay));
const dup = await rpc('adminReservePayout', [pp.shortId, 1000, 'req_abc123', true]);
check('same request id does not deduct twice', dup?.success === true && dup?.duplicate === true && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(dup));
const tooMuch = await rpc('adminReservePayout', [pp.shortId, 10_000_000, 'req_big999', true]);
check('payout above the balance is refused', tooMuch?.success === false, JSON.stringify(tooMuch));
const frac = await rpc('adminReservePayout', [pp.shortId, 10.555, 'req_frac99', true]);
check('payout with more than 2 decimals is refused, not rounded', frac?.success === false && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(frac));
const conflict = await rpc('adminReservePayout', [pp.shortId, 999, 'req_abc123', true]);
check('reusing a request id for another amount is refused', conflict?.success === false && conflict?.conflict === true && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(conflict));

const A = 'devAAAA1devAAAA1devA', B = 'devBBBB2devBBBB2devB';
const sheetA = await rpc('adminListPayouts', [A]);
const rowA = (sheetA?.reserved || []).find((t) => t.id === pay?.payout?.id);
check('reserved payout is listed as reserved, not paid', rowA?.status === 'reserved' && !(sheetA?.paidToday || []).some((t) => t.id === pay?.payout?.id), JSON.stringify(sheetA?.reserved));
check('  account is masked until someone takes it', rowA && !/56789/.test(rowA.destination?.accountNumber || ''), JSON.stringify(rowA?.destination));
const viaReject = await rpc('adminRejectTransaction', [pay?.payout?.id, 'x']);
check('generic reject cannot close a reservation', viaReject?.success === false && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(viaReject));
const early = await rpc('adminCompletePayout', [pay?.payout?.id, A, 'noattempt', 'KB123456']);
check('cannot confirm a transfer nobody started', early?.success === false, JSON.stringify(early));

const [startA, startB] = await Promise.all([
  rpc('adminStartPayout', [pay?.payout?.id, A]),
  rpc('adminStartPayout', [pay?.payout?.id, B]),
]);
check('two consoles start the same payout at once: exactly one gets it',
  [startA, startB].filter((r) => r?.success === true).length === 1, JSON.stringify([startA?.success, startB?.success]));
const winner = startA?.success ? A : B, loser = startA?.success ? B : A;
const win = startA?.success ? startA : startB;
check('  only the winner is given the full account', /56789/.test(win?.destination?.accountNumber || '') && !(startA?.success && startB?.success), JSON.stringify(win?.destination));
const sheetL = await rpc('adminListPayouts', [loser]);
const rowL = (sheetL?.reserved || []).find((t) => t.id === pay?.payout?.id);
check('  the other console sees "sending" with the account masked', rowL?.status === 'sending' && !rowL.mine && !/56789/.test(rowL.destination?.accountNumber || ''), JSON.stringify(rowL));
const att = win?.attemptId;
const cancelWhileSending = await rpc('adminCancelPayout', [pay?.payout?.id, loser, 'x']);
check('a payout being sent cannot be cancelled', cancelWhileSending?.success === false && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(cancelWhileSending));
const otherDone = await rpc('adminCompletePayout', [pay?.payout?.id, loser, att, 'KB123456']);
check('the other console cannot confirm it', otherDone?.success === false, JSON.stringify(otherDone));
const noRef = await rpc('adminCompletePayout', [pay?.payout?.id, winner, att, '']);
check('confirming needs the bank transfer reference', noRef?.success === false, JSON.stringify(noRef));
const fin = await rpc('adminCompletePayout', [pay?.payout?.id, winner, att, 'KB-123456']);
check('the sender confirms with the reference; balance unchanged', fin?.success === true && fin?.payout?.receiptRef === 'KB-123456' && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(fin));
const again = await rpc('adminCompletePayout', [pay?.payout?.id, winner, att, 'KB-123456']);
check('  confirming twice is refused', again?.success === false, JSON.stringify(again));
const retryDone = await rpc('adminReservePayout', [pp.shortId, 1000, 'req_abc123', true]);
check('a late retry of the reservation returns the finished payout, nothing new',
  retryDone?.success === true && retryDone?.duplicate === true && retryDone?.payout?.status === 'success' && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(retryDone?.payout?.status));

const res2 = await rpc('adminReservePayout', [pp.shortId, 200, 'req_cancel1', true]);
const st2 = await rpc('adminStartPayout', [res2?.payout?.id, A]);
const reuse = await rpc('adminCompletePayout', [res2?.payout?.id, A, st2?.attemptId, 'kb123456']);
check('a bank reference already used (any case/dashes) is refused', reuse?.success === false, JSON.stringify(reuse));
const rel = await rpc('adminReleasePayout', [res2?.payout?.id, A, st2?.attemptId]);
check('the sender can hand it back ("not sent")', rel?.success === true, JSON.stringify(rel));
const can = await rpc('adminCancelPayout', [res2?.payout?.id, A, 'ยังไม่โอน']);
check('cancelling a reservation returns the points once', can?.success === true && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(can));
const can2 = await rpc('adminCancelPayout', [res2?.payout?.id, A, 'ยังไม่โอน']);
check('  a second cancel is refused', can2?.success === false && (await balances()).get(pp.shortId) === bal1 - 1000, JSON.stringify(can2));

const quarter = await rpc('adminReservePayout', [pp.shortId, 0.25, 'req_quarter1', true]);
check('a satang amount can be paid out (clears a balance below one baht)', quarter?.success === true, JSON.stringify(quarter));

// A reservation finished in place behind 500 newer entries must not vanish.
{
  const res3 = await rpc('adminReservePayout', [pp.shortId, 100, 'req_roll500', true]);
  const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
  const stub = ns.get(ns.idFromName('rocket-global-state'));
  const list = JSON.parse((await stub.multi(['TRANSACTIONS_LIST']))[0] || '[]');
  const filler = Array.from({ length: 520 }, (_, n) => ({ id: `FILL${n}`, playerId: 'PLX', status: 'success', type: 'deposit', requestedAmount: 1, actualAmount: 1, createdAt: Date.now() }));
  await stub.writeMany([['TRANSACTIONS_LIST', JSON.stringify([...filler, ...list])]]);
  const st3 = await rpc('adminStartPayout', [res3?.payout?.id, A]);
  const done3 = await rpc('adminCompletePayout', [res3?.payout?.id, A, st3?.attemptId, 'KB-ROLL-500']);
  const dash3 = await rpc('getDashboardData', []);
  check('a payout completed behind 500 newer entries stays in the list', done3?.success === true && (dash3?.transactions || []).some((t) => t.id === res3?.payout?.id), JSON.stringify(done3));
  const sheet3 = await rpc('adminListPayouts', [A]);
  check('  and in "paid today" (from the permanent records)', (sheet3?.paidToday || []).some((t) => t.id === res3?.payout?.id), JSON.stringify((sheet3?.paidToday || []).map((t) => t.id)));
  const rec = JSON.parse((await stub.multi([`TXREC_${res3?.payout?.id}`]))[0] || 'null');
  check('  its permanent record holds the receipt', rec?.status === 'success' && rec?.receiptRef === 'KB-ROLL-500', JSON.stringify(rec));
  const day = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  const range = await rpc('adminTransactionsForRange', [day, day]);
  check('  and the finance range read finds it', range?.success === true && (range.transactions || []).some((t) => t.id === res3?.payout?.id), JSON.stringify(range?.error));
  check('  balance edits and corrections are in the permanent records too',
    (range.transactions || []).some((t) => t.slipRef === 'ADMIN_ADJUST') && (range.transactions || []).some((t) => t.slipRef === 'RESULT_CORRECTION'));
}

// ── R4-1: actions are bound to one attempt ──
{
  const r = await rpc('adminReservePayout', [pp.shortId, 50, 'req_attempt1', true]);
  const id = r?.payout?.id;
  const a1 = await rpc('adminStartPayout', [id, A]);
  await rpc('adminReleasePayout', [id, A, a1?.attemptId]);
  const b1 = await rpc('adminStartPayout', [id, B]);
  check('each start gets its own attempt id', a1?.attemptId && b1?.attemptId && a1.attemptId !== b1.attemptId);
  const lateSuper = await rpc('adminReleasePayout', [id, A, a1?.attemptId, null, 'no debit on statement at 21:30']);
  check('a delayed Super Admin release for the old attempt does nothing to the new one', lateSuper?.success === false && lateSuper?.stale === true, JSON.stringify(lateSuper));
  const lateDone = await rpc('adminCompletePayout', [id, A, a1?.attemptId, 'LATE00001']);
  check('a delayed completion for the old attempt is refused', lateDone?.success === false, JSON.stringify(lateDone));
  const shortNote = await rpc('adminReleasePayout', [id, A, b1?.attemptId, null, 'short']);
  check('a Super Admin release without a bank-statement note is refused', shortNote?.success === false, JSON.stringify(shortNote));
  const sup = await rpc('adminReleasePayout', [id, A, b1?.attemptId, null, 'statement 18 Dec: no debit of 50']);
  check('Super Admin release naming the current attempt, with a note, works', sup?.success === true, JSON.stringify(sup));
  const recA = JSON.parse((await (await mf.getDurableObjectNamespace('ROCKET_STATE')).get((await mf.getDurableObjectNamespace('ROCKET_STATE')).idFromName('rocket-global-state')).multi([`TXREC_${id}`]))[0] || 'null');
  check('  who reconciled it, when and why is recorded', recA?.reconcileNote === 'statement 18 Dec: no debit of 50' && recA?.reconciledAttempt === b1?.attemptId && recA?.reconciledAt > 0, String(JSON.stringify(recA)).slice(0, 200));
  check('  and the permanent record keeps the status history', Array.isArray(recA?._history) && recA._history.map((h) => h.status).join('>') === 'reserved>sending>reserved>sending>reserved', JSON.stringify(recA?._history));
  // Back to the same person: their old attempt still cannot finish the new one.
  const a2 = await rpc('adminStartPayout', [id, A]);
  const oldAgain = await rpc('adminCompletePayout', [id, A, a1?.attemptId, 'OLD000001']);
  check('same sender, new attempt: the old attempt\'s completion is refused', oldAgain?.success === false && a2?.attemptId !== a1?.attemptId, JSON.stringify(oldAgain));
  // Lost screen: the Super Admin records the transfer seen on the statement.
  const sd = await rpc('adminCompletePayout', [id, B, a2?.attemptId, 'KB-LOST-01', 'statement shows 50 to xxx-6789 at 21:40']);
  check('recovery: Super Admin records a transfer the sender\'s closed screen never confirmed', sd?.success === true && sd?.payout?.status === 'success', JSON.stringify(sd));
  const shortDev = await rpc('adminStartPayout', [id, 'nostorage']);
  check('a short or fixed console id is refused', shortDev?.success === false, JSON.stringify(shortDev));
}

// ── R4-4: the account number only on the started transfer ──
{
  const r = await rpc('adminReservePayout', [pp.shortId, 20, 'req_mask001', true]);
  check('reserve answer masks the account', r?.payout?.destination?.accountNumber === 'xxx-7890' && !/56789/.test(r?.payout?.reviewReason || ''), String(JSON.stringify(r?.payout)).slice(0, 300));
  const dash = await rpc('getDashboardData', []);
  const leaked = (dash?.transactions || []).filter((t) => t.slipRef === 'ADMIN_PAYOUT' && /56789/.test(JSON.stringify(t)));
  check('dashboard payout rows never carry the full account (destination or reason)', leaked.length === 0, String(JSON.stringify(leaked[0])).slice(0, 300));
  const list = await rpc('adminListPayouts', [A]);
  check('payout player list masks the account', !(list?.players || []).some((x) => /56789/.test(x.accountNumber || '')), JSON.stringify(list?.players?.[0]));
  const day = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  const range = await rpc('adminTransactionsForRange', [day, day]);
  check('finance range rows mask it too', !(range?.transactions || []).some((t) => t.slipRef === 'ADMIN_PAYOUT' && /56789/.test(JSON.stringify(t))));
  check('records began today, so today is a partial day, not complete', range?.complete === false && range?.missing === 0 && range?.coverageFrom === day, JSON.stringify({ c: range?.complete, m: range?.missing, f: range?.coverageFrom }));
  {
    const ns2 = await mf.getDurableObjectNamespace('ROCKET_STATE');
    const stub2 = ns2.get(ns2.idFromName('rocket-global-state'));
    const realSince = (await stub2.multi(['LEDGER_RECORDS_SINCE']))[0];
    await stub2.writeMany([['LEDGER_RECORDS_SINCE', String(Date.parse(`${day}T00:00:00+07:00`) - 1000)]]);
    const whole = await rpc('adminTransactionsForRange', [day, day]);
    check('  with records since before midnight the day is complete', whole?.complete === true, JSON.stringify({ c: whole?.complete, m: whole?.missing }));
    await stub2.writeMany([['LEDGER_RECORDS_SINCE', realSince]]);
  }
  const st = await rpc('adminStartPayout', [r?.payout?.id, A]);
  check('the started transfer gets the full account', /56789/.test(st?.destination?.accountNumber || ''), JSON.stringify(st?.destination));
  await rpc('adminReleasePayout', [r?.payout?.id, A, st?.attemptId]);
  await rpc('adminCancelPayout', [r?.payout?.id, A, 'test']);
}

// ── R6-3: the reservation is for the account staff confirmed ──
{
  const DEVL = 'devListdevListdevList';
  const seen = ((await rpc('adminListPayouts', [DEVL]))?.players || []).find((r) => r.playerId === pp.shortId);
  const bal0 = (await balances()).get(pp.shortId);
  // Two edits after the dialog was opened.
  await rpc('adminSetPlayerBank', [pp.shortId, 'กรุงไทย', '999-9-99999-9', 'Someone']);
  await rpc('adminSetPlayerBank', [pp.shortId, 'กสิกรไทย', '888-8-88888-8', 'Someone Else']);
  const stale = await call('adminReservePayout', [pp.shortId, 10, 'req_dest_01', true, seen?.destRev]);
  const list2 = await rpc('adminListPayouts', [DEVL]);
  check('a reservation for an account that changed since it was shown is refused, nothing held',
    stale.data?.success === false && stale.data?.needsConfirm === 'destination_changed' && (await balances()).get(pp.shortId) === bal0
      && !(list2?.reserved || []).some((t) => t.amount === 10), JSON.stringify(stale.data).slice(0, 200));
  check('  and the answer shows the new account masked', stale.data?.destination?.accountNumber === 'xxx-8888', JSON.stringify(stale.data?.destination));
  // The same check inside the ledger commit (account changes between read and commit).
  const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
  const stub = ns.get(ns.idFromName('rocket-global-state'));
  const raced = JSON.parse(await stub.txn(JSON.stringify({
    balances: [{ shortId: pp.shortId, delta: -10, requireSufficient: true, expectDestination: { bankName: 'กรุงไทย', accountNumber: '999-9-99999-9', accountName: 'Someone' } }],
  })));
  check('  the ledger refuses a hold whose account no longer matches', raced.ok === false && raced.reason === 'destination_changed' && (await balances()).get(pp.shortId) === bal0, JSON.stringify(raced.reason));
  // Put the original account back for the remaining checks.
  await rpc('adminSetPlayerBank', [pp.shortId, 'กสิกรไทย', '123-4-56789-0', 'P2']);
}

// ── R6-4: a finished entry keeps its identity ──
{
  const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
  const stub = ns.get(ns.idFromName('rocket-global-state'));
  const id = fin?.payout?.id;
  const rec0 = JSON.parse((await stub.multi([`TXREC_${id}`]))[0]);
  await stub.upsertTransaction(JSON.stringify({ ...rec0, _history: undefined, playerId: 'PLOTHER', createdAt: rec0.createdAt - 86400_000 * 3 }));
  const rec1 = JSON.parse((await stub.multi([`TXREC_${id}`]))[0]);
  check('an equal-amount upsert cannot move a finished entry to another player or date', rec1.playerId === rec0.playerId && rec1.createdAt === rec0.createdAt, JSON.stringify({ p: rec1.playerId, c: rec1.createdAt }));
  const { _history: _h0, ...plain } = rec0; void _h0;
  await stub.upsertTransaction(JSON.stringify(plain));
  const rec2 = JSON.parse((await stub.multi([`TXREC_${id}`]))[0]);
  check('  an identical retry writes nothing', rec2._rev === rec0._rev, `${rec0._rev} → ${rec2._rev}`);
  await stub.upsertTransaction(JSON.stringify({ ...plain, reviewReason: 'note added later' }));
  const rec3 = JSON.parse((await stub.multi([`TXREC_${id}`]))[0]);
  check('  a metadata change (reason) is still allowed', rec3.reviewReason === 'note added later' && rec3.playerId === rec0.playerId && rec3.actualAmount === rec0.actualAmount);
}

// ── R6-5: storage is measured and warned about ──
{
  const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
  const stub = ns.get(ns.idFromName('rocket-global-state'));
  const st = JSON.parse(await stub.storageStats(1024));
  check('storage stats report bytes and growing row counts', st.bytes > 0 && st.counts.slipClaims >= 0 && st.counts.records > 0 && st.pct >= 0, JSON.stringify(st));
  const quiet = await rpc('getDashboardData', []);
  check('  no warning far below the limit', !quiet?.storageWarning, quiet?.storageWarning);
  await stub.storageStats(0.01); // a tiny limit: well over 70%
  const loud = await rpc('getDashboardData', []);
  check('  the console is warned from 70%', /พื้นที่ฐานข้อมูลใช้ไป/.test(loud?.storageWarning || ''), loud?.storageWarning);
  await stub.storageStats(1024);
}

// ── R4-2: a permanent record is never created twice or reopened ──
{
  const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
  const stub = ns.get(ns.idFromName('rocket-global-state'));
  const old = JSON.parse((await stub.multi([`TXREC_${pay?.payout?.id}`]))[0]);
  // Push it out of the recent list, then try to create the same id again.
  const list = JSON.parse((await stub.multi(['TRANSACTIONS_LIST']))[0] || '[]').filter((t) => t.id !== old.id);
  await stub.writeMany([['TRANSACTIONS_LIST', JSON.stringify(list)]]);
  const before = (await balances()).get(pp.shortId);
  const dup = JSON.parse(await stub.txn(JSON.stringify({
    balances: [{ shortId: pp.shortId, delta: 333 }],
    transactions: [{ id: old.id, insert: { id: old.id, playerId: pp.shortId, status: 'success', requestedAmount: 333, actualAmount: 333, createdAt: Date.now() } }],
  })));
  const after = JSON.parse((await stub.multi([`TXREC_${old.id}`]))[0]);
  check('creating an id that already has a permanent record is refused, nothing moves',
    dup.ok === false && dup.reason === 'tx_exists' && (await balances()).get(pp.shortId) === before && after.actualAmount === old.actualAmount, JSON.stringify({ r: dup.reason, amt: after.actualAmount }));
  await stub.upsertTransaction(JSON.stringify({ ...old, status: 'escalated', actualAmount: 1 }));
  const after2 = JSON.parse((await stub.multi([`TXREC_${old.id}`]))[0]);
  check('an upsert cannot turn a finished entry back into an open one', after2.status === 'success' && after2.actualAmount === old.actualAmount, JSON.stringify({ s: after2.status, a: after2.actualAmount }));
  await stub.patchTransactionStatus(fin?.payout?.id || old.id, 'rejected', 'x', 0);
  const after3 = JSON.parse((await stub.multi([`TXREC_${old.id}`]))[0]);
  check('a status patch cannot re-close a finished entry', after3.status === 'success', after3.status);
}

const sheet = await rpc('adminListPayouts', [A]);
check('payout sheet lists today\'s payout', (sheet?.paidToday || []).some((t) => t.playerId === pp.shortId && t.amount === 1000), JSON.stringify(sheet?.paidToday));
check('payout sheet lists players with points', (sheet?.players || []).some((r) => r.playerId === pp.shortId), JSON.stringify(sheet?.players));
const noSeen = await rpc('adminSetPlayerBalance', [pp.shortId, 1, '', undefined]);
check('a balance edit without the balance it was made from is refused', noSeen?.success === false, JSON.stringify(noSeen));

// ── LINE: no withdrawal, bank account capture ──
const dm = async (text) => rpc('adminSimulatePrivateUserMessage', [text, p1.lineUserId]);
const grp = async (text) => rpc('simulateTextMessageFromDashboard', [text, p1.lineUserId]);
const balW = (await balances()).get(p1.shortId);
await dm('ถอน 500');
check('"ถอน 500" no longer deducts anything', (await balances()).get(p1.shortId) === balW);
const txs = (await rpc('getDashboardData', []))?.transactions || [];
check('"ถอน 500" opens no WD request', !txs.some((t) => String(t.id).startsWith('WD')));

await grp('กสิกร 0123456789 คนอื่น พิมพ์ในกลุ่ม');
const inGroup = JSON.parse(await kvC.get(`USER_${p1.lineUserId}`) || '{}');
check('an unprefixed account typed in the group is ignored', !inGroup.accountNumber, JSON.stringify(inGroup));
await grp('ถอน 500');
check('"ถอน 500" in the group deducts nothing', (await balances()).get(p1.shortId) === balW);
await dm('กสิกร 012-3-45678-9 สมชาย ใจดี');
const prof1 = JSON.parse(await kvC.get(`USER_${p1.lineUserId}`) || '{}');
const dir = ((await rpc('getDashboardData', []))?.players || []).find((p) => p.shortId === p1.shortId) || {};
const acct = prof1.accountNumber || dir.accountNumber || dir.bankAccount;
check('bank account typed in DM is saved', acct === '0123456789' && (prof1.bankName || dir.bankName) === 'กสิกรไทย', JSON.stringify({ prof1, dir }));

await mf.dispose();
rmSync(outDir, { recursive: true, force: true });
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
