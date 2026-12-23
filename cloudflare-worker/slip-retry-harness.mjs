/**
 * Regression harness for the automatic slip re-check, 24 Nov 2026.
 *
 * Bangkok Bank publishes a transfer a few minutes after it is made, so a slip
 * sent straight away fails the slip API and used to wait for an admin even
 * though the same image passes later (seen 23 Nov 2026).
 *
 *  1. A slip the API cannot verify yet is held with a re-check scheduled, the
 *     player is told not to resend, and nothing is credited.
 *  2. The cron does nothing before the re-check is due.
 *  3. When the bank has published it, the re-check credits the slip once and
 *     pushes the credited card.
 *  4. A slip that keeps failing is re-checked 3 times, then left for the admin.
 *  5. A slip already credited from another submission is not credited again.
 *  6. An entry the admin approved meanwhile is left alone (no double credit).
 *  7. A guard failure (slip too old) is never retried.
 *  8. Bangkok Bank "pending" (HTTP error) is retried too.
 *
 * Usage:  node slip-retry-harness.mjs
 */
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

const ADMIN_KEY = 'test_admin_key';
const CH = 'test_channel_secret';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'slip-retry-harness-'));
const bundlePath = join(outDir, 'worker.mjs');
await build({
  entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['worker', 'browser'],
  external: ['cloudflare:workers'], outfile: bundlePath,
  banner: { js: `{ const __s=function(n){return this.get(this.idFromName(n));};
    Object.defineProperty(Object.prototype,'getByName',{value:__s,configurable:true,writable:true,enumerable:false}); }` },
  logLevel: 'error',
});

/**
 * What the slip API says for each LINE message id. The image bytes the LINE
 * content mock serves are the message id itself, so the slip API mock knows
 * which slip it is looking at.
 */
const slips = new Map(); // messageId -> { mode: 'pending'|'bblPending'|'ok', ref, amount, dateTime }
const slipCalls = new Map();
let lastCondition = null;
const pushes = []; // pushes and replies
const mf = new Miniflare({
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'sr-cache', KV_ORDERS: 'sr-orders' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: CH, LINE_CHANNEL_ACCESS_TOKEN: 't', ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
    SLIP_API_KEY: 'slip_key',
  },
  outboundService: async (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith('/message/push') || url.pathname.endsWith('/message/reply')) { pushes.push(JSON.parse(await req.text())); return new Response('{}'); }
    const content = url.pathname.match(/\/message\/(\d+)\/content$/);
    if (content) return new Response(new TextEncoder().encode(content[1]), { headers: { 'content-type': 'image/jpeg' } });
    if (url.hostname === 'connect.slip2go.com') {
      const body = JSON.parse(await req.text());
      const id = atob(String(body.payload.imageBase64).split(',')[1]);
      slipCalls.set(id, (slipCalls.get(id) || 0) + 1);
      const s = slips.get(id);
      if (!s || s.mode === 'pending') {
        return Response.json({ code: '200404', message: 'Slip not found' });
      }
      // Slip2Go's documented answers for a picture without a slip QR, and with another QR.
      if (s.mode === 'noQr') return Response.json({ code: '400001', message: 'QR Code is missing.' }, { status: 400 });
      if (s.mode === 'otherQr') return Response.json({ code: '200406', message: 'QR Code is not support.', data: { referenceId: 'x' } });
      if (s.mode === 'bblPending') {
        return Response.json({ message: 'Bangkok Bank transaction is pending, please try again later' }, { status: 400 });
      }
      // Like Slip2Go: with a checkReceiver condition it answers 200200 when a
      // listed account (bank code + full number) is the real receiver, 200401
      // when none is; without one, 200000.
      const realReceiver = s.receiverFull || '1793001075';
      const realType = s.receiverType || '01004';
      const cond = body.payload.checkCondition?.checkReceiver;
      lastCondition = cond || null;
      const code = s.forceCode || (!cond ? '200000'
        : cond.some((c) => c.accountType === realType && String(c.accountNumber).replace(/\D/g, '') === realReceiver) ? '200200' : '200401');
      return Response.json({ code, message: 'slip', data: {
        transRef: s.ref, amount: s.amount, dateTime: s.noTime ? undefined : (s.dateTime || new Date().toISOString()),
        receiver: { account: { name: 'บจก. ทดสอบ', bank: { account: s.receiver || 'xxx-x-x0107-x' } }, bank: { id: s.receiverBankId || '004' } },
        sender: { bank: { abbr: 'BBL' }, account: { name: 'Test Payer', bank: { account: '000-0-xxx000' } } },
      } });
    }
    return new Response('{}', { status: 200 });
  },
});

const rpc = async (functionName, args = []) => {
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ functionName, args }),
  });
  const j = await res.json();
  return j?.data || j;
};
let seq = 0;
const sendSlip = async (userId, messageId, groupId = '') => {
  const body = JSON.stringify({ destination: 'G1', events: [{
    type: 'message', replyToken: `${++seq}`.padStart(64, 'r'), webhookEventId: `ev_${seq}`,
    source: groupId ? { type: 'group', groupId, userId } : { type: 'user', userId }, timestamp: Date.now(), message: { id: messageId, type: 'image' },
  }] });
  const sig = createHmac('sha256', CH).update(body).digest('base64');
  await (await mf.dispatchFetch('http://localhost/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body,
  })).text();
  await new Promise((r) => setTimeout(r, 500));
};
const worker = await mf.getWorker();
const cronAt = async (ms) => {
  await worker.scheduled({ scheduledTime: new Date(ms), cron: '* * * * *' });
  await new Promise((r) => setTimeout(r, 300));
};
const dash = () => rpc('getDashboardData');
const balanceOf = async (u) => (await dash()).players.find((p) => p.lineUserId === u)?.balance ?? null;
const txOf = async (msg) => (await dash()).transactions.find((t) => t.messageId === msg || t.slipRef === msg);
const pushText = (p) => JSON.stringify(p);
const MIN = 60_000;

const U1 = 'U0123456789abcdef0123456789abcde1';
const U2 = 'U0123456789abcdef0123456789abcde2';
const U3 = 'U0123456789abcdef0123456789abcde3';

try {
  // The deposit account slips must be paid into (masked on the slip as xxx-x-x0107-x).
  const bankSet = await rpc('adminSetBankDetails', ['กสิกรไทย', '179-3-00107-5', 'บจก. ทดสอบ', '', 0]);
  check('deposit account configured', bankSet?.success === true, JSON.stringify(bankSet));

  // ── 1–3: Bangkok Bank slip, published a few minutes late ──
  console.log('\n1–3. Slip passes on the first re-check');
  const m1 = '700000000000000001';
  await sendSlip(U1, m1);
  let t1 = await txOf(m1);
  check('held, not credited', t1?.status === 'escalated' && (await balanceOf(U1)) === 0, JSON.stringify(t1));
  check('re-check scheduled about 2 min after arrival',
    t1?.slipRetry?.attempts === 0 && Math.abs(t1.slipRetry.nextAt - t1.createdAt - 2 * MIN) < 5000, JSON.stringify(t1?.slipRetry));
  check('player told it will be re-checked, no need to resend',
    pushes.some((p) => /รอธนาคารยืนยัน/.test(pushText(p)) && /ไม่ต้องส่งสลิปซ้ำ/.test(pushText(p))));

  await cronAt(t1.createdAt + 60_000);
  check('cron before due does not scan', (slipCalls.get(m1) || 0) === 1, `calls=${slipCalls.get(m1)}`);

  slips.set(m1, { mode: 'ok', ref: '2026112300000000000000001', amount: 100 });
  const pushesBefore = pushes.length;
  await cronAt(t1.createdAt + 2 * MIN);
  t1 = await txOf(m1);
  check('credited on re-check', t1?.status === 'success' && t1.actualAmount === 100 && (await balanceOf(U1)) === 100, JSON.stringify(t1));
  check('entry carries the bank reference', t1?.slipRef === '2026112300000000000000001' && t1.slipVerified === true);
  check('credited card pushed to player', pushes.slice(pushesBefore).some((p) => p.to === U1 && /เงินเข้า/.test(pushText(p))));
  await cronAt(t1.createdAt + 5 * MIN);
  await cronAt(t1.createdAt + 10 * MIN);
  check('no further scans or credit after success', slipCalls.get(m1) === 2 && (await balanceOf(U1)) === 100, `calls=${slipCalls.get(m1)}`);

  // ── 4: never verifies ──
  console.log('\n4. Slip that keeps failing goes to the admin after 3 re-checks');
  const m2 = '700000000000000002';
  await sendSlip(U2, m2);
  let t2 = await txOf(m2);
  for (const min of [2, 5, 10]) await cronAt(t2.createdAt + min * MIN);
  t2 = await txOf(m2);
  check('scanned 1 + 3 times', slipCalls.get(m2) === 4, `calls=${slipCalls.get(m2)}`);
  check('still held, retries finished', t2?.status === 'escalated' && t2.slipRetry?.attempts === 3 && t2.slipRetry.nextAt === undefined, JSON.stringify(t2?.slipRetry));
  check('reason tells the admin', /needs admin/.test(t2?.reviewReason || ''), t2?.reviewReason);
  await cronAt(t2.createdAt + 30 * MIN);
  check('no scans after the last retry', slipCalls.get(m2) === 4);
  check('nothing credited', (await balanceOf(U2)) === 0);

  // ── 5: credited from another submission meanwhile ──
  console.log('\n5. Same slip already credited from a later submission');
  const m3a = '641930000000000001', m3b = '641930000000000002';
  const ref3 = '2026112400010000000000001';
  await sendSlip(U3, m3a); // bank not ready
  slips.set(m3a, { mode: 'ok', ref: ref3, amount: 500 });
  slips.set(m3b, { mode: 'ok', ref: ref3, amount: 500 });
  await sendSlip(U3, m3b); // player resent after the bank published it: credited now
  check('resend credited once', (await balanceOf(U3)) === 500);
  const t3 = await txOf(m3a);
  await cronAt(t3.createdAt + 2 * MIN);
  const t3b = await txOf(m3a);
  check('re-check does not credit again', (await balanceOf(U3)) === 500, `balance=${await balanceOf(U3)}`);
  check('marked as duplicate for the admin, retries stopped',
    t3b?.status === 'escalated' && /duplicate/.test(t3b.reviewReason || '') && t3b.slipRetry?.nextAt === undefined, JSON.stringify(t3b));
  check('  flagged slipDuplicate', t3b?.slipDuplicate === true && t3b?.slipRef === ref3, JSON.stringify(t3b));
  const dupAppr = await rpc('adminApproveTransaction', [t3b.id, 500]);
  check('  approving the duplicate entry is refused, nothing credited', dupAppr?.success === false && (await balanceOf(U3)) === 500, JSON.stringify(dupAppr));
  const dupAppr2 = await rpc('adminApproveTransaction', [t3b.id, 500, 'OTHERREF12345']);
  check('  even with another typed reference', dupAppr2?.success === false && (await balanceOf(U3)) === 500, JSON.stringify(dupAppr2));

  // ── 6: admin approved by typing the amount before the re-check ──
  console.log('\n6. Admin settles it first');
  const m4 = '641930000000000004';
  const U4 = 'U0123456789abcdef0123456789abcde4';
  await sendSlip(U4, m4);
  const t4 = await txOf(m4);
  const noRef = await rpc('adminApproveTransaction', [t4.id, 100]);
  check('approve without the slip reference is refused', noRef?.success === false && (await balanceOf(U4)) === 0, JSON.stringify(noRef));
  const appr = await rpc('adminApproveTransaction', [t4.id, 100, '2026112400040000000000004']);
  check('admin approve ok with the typed reference', appr?.success === true, JSON.stringify(appr));
  slips.set(m4, { mode: 'ok', ref: '2026112400040000000000004', amount: 100 });
  await cronAt(t4.createdAt + 2 * MIN);
  check('re-check leaves an approved entry alone', (await balanceOf(U4)) === 100 && slipCalls.get(m4) === 1,
    `balance=${await balanceOf(U4)} calls=${slipCalls.get(m4)}`);
  // The same transfer sent again later is caught by the reference the admin typed.
  const m4b = '641930000000000044';
  slips.set(m4b, { mode: 'ok', ref: '2026112400040000000000004', amount: 100 });
  await sendSlip(U4, m4b);
  check('the admin-approved transfer cannot be credited again by a resend', (await balanceOf(U4)) === 100, `balance=${await balanceOf(U4)}`);

  // ── 7: guard failure is final ──
  console.log('\n7. Old slip is not retried');
  const m5 = '641930000000000005';
  const U5 = 'U0123456789abcdef0123456789abcde5';
  slips.set(m5, { mode: 'ok', ref: '2026112000050000000000005', amount: 100, dateTime: new Date(Date.now() - 3 * 24 * 3600_000).toISOString() });
  await sendSlip(U5, m5);
  const t5 = await txOf(m5);
  check('held without a re-check', t5?.status === 'escalated' && !t5.slipRetry, JSON.stringify(t5));

  // ── 8: Bangkok Bank pending as an HTTP error ──
  console.log('\n8. Bangkok Bank "pending" error is retried');
  const m6 = '641930000000000006';
  const U6 = 'U0123456789abcdef0123456789abcde6';
  slips.set(m6, { mode: 'bblPending' });
  await sendSlip(U6, m6);
  const t6 = await txOf(m6);
  check('re-check scheduled', t6?.slipRetry?.nextAt > 0, JSON.stringify(t6));
  slips.set(m6, { mode: 'ok', ref: '2026112400060000000000006', amount: 500 });
  await cronAt(t6.createdAt + 2 * MIN);
  check('credited on re-check', (await balanceOf(U6)) === 500);

  // ── 9: paid to someone else's account ──
  console.log('\n9. Slip paid to another account is held, not credited');
  const m7 = '641930000000000007';
  const U7 = 'U0123456789abcdef0123456789abcde7';
  slips.set(m7, { mode: 'ok', ref: '2026112400070000000000007', amount: 900, receiver: 'xxx-x-x9999-x', receiverFull: '1110009999' });
  await sendSlip(U7, m7);
  const t7 = await txOf(m7);
  check('the scan asked Slip2Go to check our account (KBank 01004, digits only)',
    Array.isArray(lastCondition) && lastCondition.some((c) => c.accountType === '01004' && c.accountNumber === '1793001075'), JSON.stringify(lastCondition));
  check('not credited', (await balanceOf(U7)) === 0, `balance=${await balanceOf(U7)}`);
  check('paid to another account: rejected as invalid on arrival, no retry',
    t7?.status === 'rejected' && t7.slipInvalid === true && /INVALID, paid to another account/.test(t7.reviewReason || '') && !t7.slipRetry, JSON.stringify(t7));
  const forceOk = await rpc('adminApproveTransaction', [t7.id, 900, t7.slipRef || '2026112400070000000000007']);
  check('  staff cannot approve it', forceOk?.success === false && (await balanceOf(U7)) === 0, JSON.stringify(forceOk));

  // Provider says "not ours" but the slip shows our KBank account: they disagree, so an admin checks.
  const m7b2 = '641930000000000082';
  slips.set(m7b2, { mode: 'ok', ref: '2026112400070000000000082', amount: 150, forceCode: '200401' });
  await sendSlip(U7, m7b2);
  const t7b2 = await txOf(m7b2);
  check('provider and slip disagree → held for an admin, not rejected',
    t7b2?.status === 'escalated' && !t7b2.slipInvalid && /check the bank statement/.test(t7b2.reviewReason || ''), JSON.stringify(t7b2?.reviewReason));
  check('  bank reference kept on the entry', t7?.slipRef === '2026112400070000000000007', t7?.slipRef);
  const m7b = '641930000000000077';
  slips.set(m7b, { mode: 'ok', ref: '2026112400070000000000077', amount: 300, receiver: 'xxx-x-x0107-x' });
  await sendSlip(U7, m7b);
  check('a slip to our account still credits', (await balanceOf(U7)) === 300, `balance=${await balanceOf(U7)}`);

  // Provider confirms, but the slip shows another bank: held.
  const m7c = '641930000000000078';
  slips.set(m7c, { mode: 'ok', ref: '2026112400070000000000078', amount: 200, receiverBankId: '014' });
  await sendSlip(U7, m7c);
  check('provider OK but slip shows another bank → held', (await balanceOf(U7)) === 300 && /does not match a deposit account/.test((await txOf(m7c))?.reviewReason || ''), (await txOf(m7c))?.reviewReason);
  // Provider answers plain 200000 (condition not evaluated): held.
  const m7d = '641930000000000079';
  slips.set(m7d, { mode: 'ok', ref: '2026112400070000000000079', amount: 200, forceCode: '200000' });
  await sendSlip(U7, m7d);
  check('200000 without the condition result → held', (await balanceOf(U7)) === 300 && /without confirming the receiver/.test((await txOf(m7d))?.reviewReason || ''), (await txOf(m7d))?.reviewReason);
  // A mask of another width is not guessed at.
  const m7e = '641930000000000080';
  slips.set(m7e, { mode: 'ok', ref: '2026112400070000000000080', amount: 200, receiver: 'xxxx1075' });
  await sendSlip(U7, m7e);
  check('mask of a different width → held', (await balanceOf(U7)) === 300, `balance=${await balanceOf(U7)}`);

  // Same transfer, reference typed in another case/with dashes, cannot be credited twice.
  const m7f = '641930000000000081';
  const U9 = 'U0123456789abcdef0123456789abcde9';
  slips.set(m7f, { mode: 'pending' });
  await sendSlip(U9, m7f);
  const t7f = await txOf(m7f);
  const nearDup = await rpc('adminApproveTransaction', [t7f.id, 300, '2026112400070000000000077'.toLowerCase().replace(/(\d{4})/, '$1-')]);
  check('typed reference that differs only by case/dash from a credited slip is refused',
    nearDup?.success === false && (await balanceOf(U9)) === 0, JSON.stringify(nearDup));

  // ── 10: no transfer time ──
  console.log('\n10. Slip without a transfer time is held');
  const m8 = '641930000000000008';
  const U8 = 'U0123456789abcdef0123456789abcde8';
  slips.set(m8, { mode: 'ok', ref: '2026112400080000000000008', amount: 100, noTime: true });
  await sendSlip(U8, m8);
  check('not credited', (await balanceOf(U8)) === 0);
  check('held for the admin', /no readable transfer time/.test((await txOf(m8))?.reviewReason || ''), (await txOf(m8))?.reviewReason);

  // ── 11: future time ──
  const m9 = '641930000000000009';
  slips.set(m9, { mode: 'ok', ref: '2026112400090000000000009', amount: 100, dateTime: new Date(Date.now() + 3 * 3600_000).toISOString() });
  await sendSlip(U8, m9);
  check('slip dated 3 h ahead is held', (await balanceOf(U8)) === 0 && /in the future/.test((await txOf(m9))?.reviewReason || ''));

  // ── 11b: deposit account at a bank outside the first four ──
  console.log('\n11b. Deposit accounts at other banks Slip2Go can check, and one it cannot');
  {
    const U11 = 'U0123456789abcdef0123456789abcd11';
    let n = 0;
    const slipTo = async (s) => {
      const id = `6419300000000001${String(++n).padStart(2, '0')}`;
      slips.set(id, { mode: 'ok', ref: `20261223000100000000001${String(n).padStart(2, '0')}`, amount: 100, ...s });
      await sendSlip(U11, id);
      // A slip credited at once is stored under its bank reference.
      const ref = slips.get(id).ref;
      return (await dash()).transactions.find((t) => t.messageId === id || t.slipRef === id || t.slipRef === ref);
    };
    const gsb = { receiverType: '01030', receiverBankId: '030', receiverFull: '020123456789' };
    await rpc('adminSetBankDetails', ['ออมสิน', '020123456789', 'บจก. ทดสอบ', '', 1]);
    const g1 = await slipTo({ ...gsb, receiver: 'xxxx-xxxx-6789' });
    check('GSB account: slip credited once, 100', g1?.status === 'success' && (await balanceOf(U11)) === 100, `${JSON.stringify(g1)} balance=${await balanceOf(U11)}`);
    check('  Slip2Go was asked about both accounts', lastCondition?.length === 2 && lastCondition.some((c) => c.accountType === '01030' && c.accountNumber === '020123456789'), JSON.stringify(lastCondition));
    const g2 = await slipTo({ ...gsb, receiver: 'xxxx-xxxx-1111', receiverFull: '020999991111' });
    check('  slip to a stranger at GSB is rejected', g2?.status === 'rejected' && g2.slipInvalid === true, JSON.stringify(g2));
    const g3 = await slipTo({ ...gsb, receiver: 'xxx-x-x6789-x' });
    check('  GSB mask of another width is held, not guessed', g3?.status === 'escalated' && !g3.slipInvalid, JSON.stringify(g3));

    await rpc('adminSetBankDetails', ['เอ็มยูเอฟจี', '1234567890', 'บจก. ทดสอบ', '', 1]);
    const mufg = await slipTo({ receiverType: 'none', receiverBankId: '010', receiverFull: '1234567890', receiver: 'xxx-x-x6789-x' });
    check('account at a bank Slip2Go cannot check: held for an admin, not rejected', mufg?.status === 'escalated' && !mufg.slipInvalid, JSON.stringify(mufg));
    const okd = await rpc('adminApproveTransaction', [mufg.id, 100, mufg.slipRef]);
    check('  and an admin can approve it', okd?.success === true && (await balanceOf(U11)) === 200, JSON.stringify(okd));
    const k = await slipTo({});
    check('  the KBank account beside it still credits', k?.status === 'success' && (await balanceOf(U11)) === 300, `${JSON.stringify(k)} balance=${await balanceOf(U11)}`);
  }

  // ── 11c: a picture that is not a slip ──
  console.log('\n11c. Pictures that are not slips');
  {
    const U12 = 'U0123456789abcdef0123456789abcd12';
    const listLen = async () => (await dash()).transactions.length;
    const before = await listLen();
    let mark = pushes.length;
    const p1 = '641930000000000201';
    slips.set(p1, { mode: 'noQr' });
    await sendSlip(U12, p1);
    check('no QR: no deposit entry for the admin', !(await txOf(p1)) && (await listLen()) === before, JSON.stringify(await txOf(p1)));
    const said = pushes.slice(mark).map(pushText).join();
    check('  the player is told it is not a slip, and what to do if it was', /ไม่พบ QR ของสลิป/.test(said) && /สลิปเต็มใบ/.test(said), said.slice(0, 300));
    check('  and not told to wait for the bank or an admin', !/รอธนาคารยืนยัน|รอแอดมินตรวจ/.test(said));
    for (const min of [2, 5, 10]) await cronAt(Date.now() + min * MIN);
    check('  scanned once, never re-checked', slipCalls.get(p1) === 1, `calls=${slipCalls.get(p1)}`);
    const dm = await rpc('getDmThread', [U12, false]);
    check('  the picture is still in the player chat for the admin', JSON.stringify(dm).includes(p1), JSON.stringify(dm).slice(0, 200));

    const free = (from) => pushes.length === from + 1 && Boolean(pushes[from].replyToken);
    check('  answered with the one free reply, no push', free(mark), JSON.stringify(pushes.slice(mark)).slice(0, 200));

    // Real slip straight after: credited as usual.
    mark = pushes.length;
    const p2 = '641930000000000202';
    slips.set(p2, { mode: 'ok', ref: '2026122300020000000000202', amount: 100 });
    await sendSlip(U12, p2);
    check('a real slip afterwards still credits', (await balanceOf(U12)) === 100, `balance=${await balanceOf(U12)}`);

    check('  the credited card is the one free reply, no push', free(mark) && /เงินเข้า/.test(pushText(pushes[mark])), JSON.stringify(pushes.slice(mark)).slice(0, 200));

    // Another kind of QR may be a wallet slip: a person looks, but no re-checks.
    const p3 = '641930000000000203';
    slips.set(p3, { mode: 'otherQr' });
    await sendSlip(U12, p3);
    const t3q = await txOf(p3);
    check('picture with another kind of QR waits for an admin, without re-checks', t3q?.status === 'escalated' && !t3q.slipRetry, JSON.stringify(t3q));

    // First check never reached the picture; the re-check finds it is no slip.
    const p4 = '641930000000000204';
    slips.set(p4, { mode: 'pending' });
    await sendSlip(U12, p4);
    const t4q = await txOf(p4);
    slips.set(p4, { mode: 'noQr' });
    await cronAt(t4q.createdAt + 2 * MIN);
    const t4r = await txOf(p4);
    check('found to be no slip on a re-check: closed, nothing credited', t4r?.status === 'rejected' && (await balanceOf(U12)) === 100, JSON.stringify(t4r));

    // A photo posted in the betting group: nobody is messaged about it.
    const G = 'C0123456789abcdef0123456789abcdef';
    await rpc('adminApproveGroup', [G]);
    const p5 = '641930000000000205';
    slips.set(p5, { mode: 'noQr' });
    mark = pushes.length;
    await sendSlip(U12, p5, G);
    check('group photo was looked at', slipCalls.get(p5) === 1, `calls=${slipCalls.get(p5)}`);
    check('  no entry and no message', !(await txOf(p5)) && pushes.length === mark, JSON.stringify(pushes.slice(mark)).slice(0, 300));
    const p6 = '641930000000000206';
    slips.set(p6, { mode: 'ok', ref: '2026122300020000000000206', amount: 50 });
    await sendSlip(U12, p6, G);
    check('  a real slip posted in the group still credits', (await balanceOf(U12)) === 150, `balance=${await balanceOf(U12)}`);
  }

  // ── 12: one-time backfills for data from before the change ──
  console.log('\n12. Backfill: aliases for old slip claims, permanent records for old entries');
  {
    const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
    const stub = ns.get(ns.idFromName('rocket-global-state'));
    const list = JSON.parse((await stub.multi(['TRANSACTIONS_LIST']))[0] || '[]');
    await stub.writeMany([
      ['CLAIM_SLIP:old-ref-777', JSON.stringify({ refCode: 'old-ref-777', amount: 100 })],
      ['CLAIM_SLIP:OLDREF777', JSON.stringify({ refCode: 'OLDREF777', amount: 100 })],
      ['CLAIM_SLIP:SOLO888ABC', JSON.stringify({ refCode: 'SOLO888ABC', amount: 50 })],
      ['TRANSACTIONS_LIST', JSON.stringify([{ id: 'OLDTX0001', playerId: 'PLOLD', status: 'success', type: 'deposit', requestedAmount: 5, actualAmount: 5, createdAt: Date.now() }, ...list])],
    ]);
    const out = await stub.backfillLedgerIndexes(true);
    const [solo, coll, rep, rec] = (await stub.multi(['CLAIM_SLIP_ALIAS:SOLO888ABC', 'CLAIM_SLIP_ALIAS:OLDREF777', 'SLIP_ALIAS_BACKFILL_REPORT', 'TXREC_OLDTX0001'])).map((v) => (v ? JSON.parse(v) : null));
    check('old claim gets its alias', solo?.refCode === 'SOLO888ABC', JSON.stringify(solo));
    check('two old spellings of one reference are quarantined under the alias', coll?.quarantined === true && coll.refs.length === 2, JSON.stringify(coll));
    check('  the collision is in the report', (rep?.collisions || []).some((c) => c.alias === 'OLDREF777'), JSON.stringify(rep));
    check('old list entry gets a permanent record', rec?.id === 'OLDTX0001' && out.txrec >= 1, JSON.stringify(out));
    const m10 = '641930000000000010';
    const U10 = 'U0123456789abcdef0123456789abcd10';
    slips.set(m10, { mode: 'pending' });
    await sendSlip(U10, m10);
    const t10 = await txOf(m10);
    const viaOld = await rpc('adminApproveTransaction', [t10.id, 100, 'SOLO-888-abc']);
    check('a typed variant of an old (pre-change) credited reference is refused', viaOld?.success === false && (await balanceOf(U10)) === 0, JSON.stringify(viaOld));

    // R4-3: an alias already stored (expired, or shorter-lived) must not hide a live collision.
    const day = 86400_000, nowMs = Date.now();
    await stub.writeMany([['CLAIM_SLIP:ab-c999', '{}'], ['CLAIM_SLIP:ABC999', '{}']], nowMs + 50 * day);
    await stub.writeMany([['CLAIM_SLIP_ALIAS:ABC999', JSON.stringify({ refCode: 'ab-c999' })]], nowMs - 1000); // expired
    await stub.writeMany([['CLAIM_SLIP:LONG777XY', '{}']], nowMs + 300 * day);
    await stub.writeMany([['CLAIM_SLIP_ALIAS:LONG777XY', JSON.stringify({ refCode: 'LONG777XY' })]], nowMs + 5 * day); // shorter
    await stub.writeMany([['CLAIM_SLIP:FOREVER55', '{}']]); // never expires
    await stub.writeMany([['CLAIM_SLIP_ALIAS:FOREVER55', JSON.stringify({ refCode: 'FOREVER55' })]], nowMs + 5 * day);
    await stub.writeMany([['CLAIM_SLIP:LIVE-1234Q', '{}']], nowMs + 50 * day);
    await stub.writeMany([['CLAIM_SLIP_ALIAS:LIVE1234Q', JSON.stringify({ refCode: 'live1234q' })]], nowMs + 50 * day); // live alias, other spelling
    await stub.backfillLedgerIndexes(true);
    const expOf = async (k) => stub.expiryOf(k);
    const [a1, a2, a3, a4, rep2] = (await stub.multi(['CLAIM_SLIP_ALIAS:ABC999', 'CLAIM_SLIP_ALIAS:LONG777XY', 'CLAIM_SLIP_ALIAS:FOREVER55', 'CLAIM_SLIP_ALIAS:LIVE1234Q', 'SLIP_ALIAS_BACKFILL_REPORT'])).map((v) => (v ? JSON.parse(v) : null));
    check('expired alias + two live spellings → replaced by a quarantine', a1?.quarantined === true && a1.refs.length === 2, JSON.stringify(a1));
    check('  and reported', (rep2?.collisions || []).some((c) => c.alias === 'ABC999'), JSON.stringify(rep2?.collisions));
    check('shorter existing alias is extended to the source\'s expiry', a2 && (await expOf('CLAIM_SLIP_ALIAS:LONG777XY')) >= nowMs + 299 * day, String(await expOf('CLAIM_SLIP_ALIAS:LONG777XY')));
    check('never-expiring source keeps a never-expiring alias', a3 && (await expOf('CLAIM_SLIP_ALIAS:FOREVER55')) === 0, String(await expOf('CLAIM_SLIP_ALIAS:FOREVER55')));
    check('a live alias naming another spelling is merged into a quarantine', a4?.quarantined === true && a4.refs.includes('live1234q') && a4.refs.includes('LIVE-1234Q'), JSON.stringify(a4));
    const again = await stub.backfillLedgerIndexes(true);
    check('a second run changes nothing', again.aliases === 0, JSON.stringify(again));
  }
} catch (err) {
  fail++;
  console.error('harness error:', err);
} finally {
  await mf.dispose();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
