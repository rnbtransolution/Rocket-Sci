/**
 * Regression harness: a take typed in one LINE group never reaches an order
 * opened in another group (Codex Round 28).
 *
 * Before the fix, the latest-order search and the order-number lookup used the
 * shared board, so a player in group B could commit points to an order that
 * was only on group A's board. A take from B now finds only B's orders; a
 * foreign order answers like a missing one and nothing moves. The ledger also
 * pins the order's group inside the atomic commit.
 *
 * Private-chat takes carry no group and keep their old reach (separate policy).
 *
 * Usage:  node cross-group-take-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

const ADMIN_KEY = 'test_admin_key';
const CHANNEL_SECRET = 'test_channel_secret';
const CREATED_AT = Date.now() - 2 * 86400000;
const GA = 'C' + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const GB = 'C' + 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const outDir = mkdtempSync(join(tmpdir(), 'cross-group-harness-'));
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

const player = (n) => ({
  shortId: `PL${String(n).padStart(6, '0')}`,
  lineUserId: `Uaaaaa${String(n).padStart(10, '0')}`,
  name: `P${n}`,
});

let envSeq = 0;
async function freshEnv(players, startBalance = 1000) {
  const suffix = `${Date.now()}-${++envSeq}`;
  const sent = [];
  const mf = new Miniflare({
    modules: true, scriptPath: bundlePath, modulesRoot: outDir,
    compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: { KV_CACHE: `cg-c-${suffix}`, KV_ORDERS: `cg-o-${suffix}` },
    durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
    outboundService: async (req) => {
      if (req.url.includes('api.line.me') && req.method === 'POST') {
        try { sent.push(await req.json()); } catch { /* not JSON */ }
      }
      return new Response('{}', { status: 200 });
    },
    bindings: {
      ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
      LINE_CHANNEL_SECRET: CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN: 't',
      ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
    },
  });
  const kvC = await mf.getKVNamespace('KV_CACHE');
  const prof = (p, bal) => ({
    shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name,
    balance: bal, registeredAt: CREATED_AT, updatedAt: CREATED_AT,
  });
  await kvC.put('PLAYERS_LIST', JSON.stringify(players.map((p) => prof(p, startBalance))));
  for (const p of players) {
    await kvC.put(`USER_${p.lineUserId}`, JSON.stringify(prof(p, startBalance)));
    await kvC.put(`USER_${p.shortId}`, JSON.stringify(prof(p, startBalance)));
    await kvC.put(`RAW_LINE_${p.shortId}`, p.lineUserId);
  }
  await kvC.put('LINE_GROUPS', JSON.stringify([{ id: GA, name: 'A' }, { id: GB, name: 'B' }]));
  await kvC.put('ACTIVE_GROUP_ID', GA);
  await kvC.put('ACTIVE_ROUND', JSON.stringify({
    roundId: 'R1', name: 'TEST', targetMin: 330, targetMax: 380, status: 'ACTIVE',
    isChotoy: false, quoteReleased: true, updatedAt: CREATED_AT,
  }));

  let seq = 0;
  async function send(event) {
    const body = JSON.stringify({ destination: 'Utest', events: [event] });
    const sig = createHmac('sha256', CHANNEL_SECRET).update(body).digest('base64');
    await (await mf.dispatchFetch('http://localhost/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-line-signature': sig },
      body,
    })).text();
    await sleep(300);
  }
  const source = (user, group) => group === 'NO_ID'
    ? { type: 'group', userId: user.lineUserId }
    : group
      ? { type: 'group', groupId: group, userId: user.lineUserId }
      : { type: 'user', userId: user.lineUserId };
  const say = (user, group, text) => {
    const id = `e${++seq}-${Math.random()}`;
    return send({
      type: 'message', replyToken: 'a'.repeat(64), webhookEventId: id,
      source: source(user, group), timestamp: Date.now(),
      message: { id: `m${id}`, type: 'text', text },
    });
  };
  const tap = (user, group, orderNo, amount) => {
    const id = `e${++seq}-${Math.random()}`;
    return send({
      type: 'postback', replyToken: 'a'.repeat(64), webhookEventId: id,
      source: source(user, group), timestamp: Date.now(),
      postback: { data: `action=match_order&order_id=${orderNo}&amount=${amount}` },
    });
  };
  async function dashboard() {
    return (await (await mf.dispatchFetch('http://localhost/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ functionName: 'getDashboardData', args: [] }),
    })).json())?.data || {};
  }
  async function snapshot() {
    const d = await dashboard();
    const bal = Object.fromEntries((d.players || []).map((p) => [p.shortId, Number(p.balance)]));
    const orders = d.bets || [];
    return { bal, orders };
  }
  const orderBy = (snap, p) => snap.orders.find((o) => o.creatorId === p.shortId);
  const numberOf = (o) => String(o?.orderNumber || o?.id || '').replace(/^(#|bet_)/, '');
  /** Everything sent to LINE while `fn` runs, with reply tokens and targets removed. */
  async function capture(fn) {
    const from = sent.length;
    await fn();
    await sleep(300);
    return JSON.stringify(sent.slice(from).map(({ replyToken, to, ...rest }) => rest));
  }
  return { mf, say, tap, snapshot, orderBy, numberOf, capture, dispose: () => mf.dispose() };
}

console.log('CROSS-GROUP TAKE HARNESS\n');

const A = player(1), B = player(2), T = player(3), U = player(4);

// ── 1. Bare take and amount-only take from B pick B's order, not A's ────────
console.log('LATEST-ORDER TAKE — only this group\'s board');
{
  const env = await freshEnv([A, B, T, U]);
  await env.say(A, GA, 'ชล500');   // A's order is first on the shared board
  await env.say(B, GB, 'ชล500');   // B's order second
  let s = await env.snapshot();
  const oa = env.orderBy(s, A), ob = env.orderBy(s, B);
  check('both orders are open', oa && ob && String(oa.status).startsWith('pending') && String(ob.status).startsWith('pending'),
    JSON.stringify(s.orders.map((o) => [o.creatorId, o.status])));

  await env.say(T, GB, 'ต');
  s = await env.snapshot();
  check('a bare "ต" in B takes B\'s order', String(env.orderBy(s, B)?.status).startsWith('matched'), env.orderBy(s, B)?.status);
  check('  and leaves A\'s order open', String(env.orderBy(s, A)?.status).startsWith('pending'), env.orderBy(s, A)?.status);
  check('  T paid 500 for it', s.bal[T.shortId] === 500, `T=${s.bal[T.shortId]}`);
  await env.dispose();
}

// ── 2. An empty B board has nothing to take ─────────────────────────────────
console.log('\nEMPTY GROUP — nothing to match');
{
  const env = await freshEnv([A, T]);
  await env.say(A, GA, 'ชล500');
  await env.say(T, GB, 'ต');
  await env.say(T, GB, 'ต 300');
  const s = await env.snapshot();
  check('A\'s order is still open after "ต" and "ต 300" in B', String(env.orderBy(s, A)?.status).startsWith('pending'), env.orderBy(s, A)?.status);
  check('  T\'s balance is unchanged', s.bal[T.shortId] === 1000, `T=${s.bal[T.shortId]}`);
  check('  A\'s balance is unchanged (stake still held)', s.bal[A.shortId] === 500, `A=${s.bal[A.shortId]}`);
  await env.dispose();
}

// ── 3. Explicit number, joined number and card tap from B are all refused ──
console.log('\nFOREIGN ORDER NUMBER — refused on every entry path');
{
  const env = await freshEnv([A, T]);
  await env.say(A, GA, 'ชล500');
  const no = env.numberOf(env.orderBy(await env.snapshot(), A));
  check('A\'s order number is known', /^\d{4}$/.test(no), no);

  await env.say(T, GB, `ต ${no}`);
  await env.say(T, GB, `ต ${no} 200`);
  await env.say(T, GB, `ต${no}200`);
  await env.say(T, GB, `${no}200`);
  await env.tap(T, GB, no, 500);
  const s = await env.snapshot();
  check('A\'s order is still open', String(env.orderBy(s, A)?.status).startsWith('pending'), env.orderBy(s, A)?.status);
  check('  T\'s balance is unchanged', s.bal[T.shortId] === 1000, `T=${s.bal[T.shortId]}`);
  check('  A\'s balance is unchanged', s.bal[A.shortId] === 500, `A=${s.bal[A.shortId]}`);

  // Control: the same order is takeable from its own group.
  await env.say(T, GA, `ต ${no}`);
  const s2 = await env.snapshot();
  check('the same take typed in A matches', String(env.orderBy(s2, A)?.status).startsWith('matched'), env.orderBy(s2, A)?.status);
  check('  and T paid 500', s2.bal[T.shortId] === 500, `T=${s2.bal[T.shortId]}`);
  await env.dispose();
}

// ── 4. Private chat keeps its old reach ─────────────────────────────────────
console.log('\nPRIVATE CHAT — unchanged');
{
  const env = await freshEnv([A, T]);
  await env.say(A, GA, 'ชล500');
  const no = env.numberOf(env.orderBy(await env.snapshot(), A));
  await env.say(T, null, `ต ${no}`);
  const s = await env.snapshot();
  check('a DM take of a group order still matches', String(env.orderBy(s, A)?.status).startsWith('matched'), env.orderBy(s, A)?.status);
  await env.dispose();
}

// ── 5. A group event without its group ID is not a private chat ────────────
console.log('\nGROUP EVENT WITHOUT AN ID — ignored, not treated as a DM');
{
  const env = await freshEnv([A, T]);
  await env.say(A, GA, 'ชล500');
  const no = env.numberOf(env.orderBy(await env.snapshot(), A));
  await env.say(T, 'NO_ID', 'ต');
  await env.say(T, 'NO_ID', `ต ${no}`);
  await env.tap(T, 'NO_ID', no, 500);
  const s = await env.snapshot();
  check('A\'s order is still open', String(env.orderBy(s, A)?.status).startsWith('pending'), env.orderBy(s, A)?.status);
  check('  T\'s balance is unchanged', s.bal[T.shortId] === 1000, `T=${s.bal[T.shortId]}`);
  await env.dispose();
}

// ── 6. Another group's order and a missing order look the same from B ──────
console.log('\nFOREIGN vs MISSING — identical replies');
{
  const env = await freshEnv([A, B, T]);
  await env.say(A, GA, 'ชล500');
  await env.say(B, GB, 'ชล500');            // B has an open order of its own
  let s = await env.snapshot();
  const no = env.numberOf(env.orderBy(s, A));
  const absent = String((Number(no) + 4321) % 9000 + 1000);
  const foreignReply = await env.capture(() => env.say(T, GB, `ต #${no}`));
  const missingReply = (await env.capture(() => env.say(T, GB, `ต #${absent}`))).split(absent).join(no);
  check('"ต #<A order>" and "ต #<missing>" get the same reply in B', foreignReply === missingReply && foreignReply.includes('ไม่พบออเดอร์'),
    `${foreignReply.slice(0, 160)} | ${missingReply.slice(0, 160)}`);
  s = await env.snapshot();
  check('  nothing moved: T 1000, both orders open', s.bal[T.shortId] === 1000
    && String(env.orderBy(s, A)?.status).startsWith('pending') && String(env.orderBy(s, B)?.status).startsWith('pending'),
    `T=${s.bal[T.shortId]}`);

  // A recently cancelled A order: B is not told it "closed", and "ต <no>" is
  // still never read as a stake on B's own open order.
  await env.say(A, GA, `ยกเลิก ${no}`);
  s = await env.snapshot();
  check('A cancelled the order (fixture)', !String(env.orderBy(s, A)?.status || '').startsWith('pending'), env.orderBy(s, A)?.status);
  const closedReply = await env.capture(() => env.say(T, GB, `ต ${no}`));
  check('  "ต <cancelled A number>" in B does not reveal its status', !closedReply.includes('ปิดไปแล้ว') && closedReply.includes(`ไม่พบออเดอร์ #${no}`),
    closedReply.slice(0, 200));
  s = await env.snapshot();
  check('  and is not taken as a stake on B\'s order', s.bal[T.shortId] === 1000 && String(env.orderBy(s, B)?.status).startsWith('pending'),
    `T=${s.bal[T.shortId]} B=${env.orderBy(s, B)?.status}`);
  await env.dispose();
}

// ── 7. The commit itself re-checks the group ────────────────────────────────
console.log('\nATOMIC COMMIT — group pinned in the ledger step');
{
  const qh = readFileSync('src/queueHandler.ts', 'utf8');
  const fn = qh.slice(qh.indexOf('async function handleMatchOrder'));
  const body = fn.slice(0, fn.indexOf('\nasync function '));
  check('the match ledger step expects the order\'s groupId', /expectFields: \{ \.\.\.\(roundId[^\n]*\.\.\.\(groupId \? \{ groupId \} : \{\}\) \}/.test(body));
  check('a foreign order answers like a missing one', /found && takeableFrom\(found, groupId\) \? found : null/.test(body));
}

console.log(`\n${pass} passed, ${fail} failed`);
rmSync(outDir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
