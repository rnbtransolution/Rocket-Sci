/**
 * Regression harness: group cards go out at once, as a free reply when possible.
 *
 * A push to a group costs one quota message per member. An ordinary chat
 * message leaves its reply token unused, so the next group card uses that
 * token instead. The card never waits for a token: with none at hand, or if
 * LINE refuses it, the card is pushed straight away.
 *
 * Usage:  node group-free-reply-harness.mjs
 */
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

const KEY = 'test_admin_key', SECRET = 'test_channel_secret', T0 = 1750000000000;
const GA = 'C' + '0'.repeat(28) + 'a001', GB = 'C' + '0'.repeat(28) + 'b002', GX = 'C' + '0'.repeat(28) + 'c003';
const player = (n) => ({ shortId: `PL00000${n}`, lineUserId: 'U' + 'a'.repeat(26) + `00000${n}`, name: `P${n}` });
const [P1, P2, P3, P4, P5, P6] = [1, 2, 3, 4, 5, 6].map(player);
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ' — ' + detail}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const outDir = mkdtempSync(join(tmpdir(), 'free-reply-'));
const bundlePath = join(outDir, 'worker.mjs');
await build({
  entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['worker', 'browser'], external: ['cloudflare:workers'], outfile: bundlePath, logLevel: 'error',
  banner: { js: `{ const __s=function(n){return this.get(this.idFromName(n));}; Object.defineProperty(Object.prototype,'getByName',{value:__s,configurable:true,writable:true,enumerable:false}); }` },
});

async function world(id, groups = [GA]) {
  const calls = []; // every reply/push that reached "LINE"
  const line = { reply: async () => 200, push: 200 };
  const mf = new Miniflare({
    modules: true, scriptPath: bundlePath, modulesRoot: outDir, compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: { KV_CACHE: `fr-c-${id}`, KV_ORDERS: `fr-o-${id}` },
    durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
    outboundService: async (req) => {
      const kind = req.url.endsWith('/message/push') ? 'push' : req.url.endsWith('/message/reply') ? 'reply' : null;
      if (!kind) return new Response('{}', { status: 200 });
      const body = await req.json(), at = Date.now();
      const status = kind === 'push' ? (String(body.to).startsWith('C') ? line.push : 200) : await line.reply(body);
      calls.push({ kind, at, status, ...body });
      return new Response(status === 200 ? '{}' : '{"message":"refused"}', { status });
    },
    bindings: { ADMIN_API_KEY: KEY, SESSION_SECRET: 'test_session_secret_0123456789', LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: 't', ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test' },
  });
  const kv = await mf.getKVNamespace('KV_CACHE');
  await kv.put('ACTIVE_GROUP_ID', groups[0]);
  await kv.put('LINE_GROUPS', JSON.stringify(groups.map((g) => ({ id: g, name: g.slice(-4) }))));
  await kv.put('ACTIVE_ROUND', JSON.stringify({ roundId: 'R1', name: 'R1', targetMin: 330, targetMax: 380, status: 'ACTIVE', quoteReleased: true }));
  const ps = [P1, P2, P3, P4, P5, P6].map((p) => ({ shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance: 9000, registeredAt: T0, updatedAt: T0 }));
  await kv.put('PLAYERS_LIST', JSON.stringify(ps));
  for (const p of ps) for (const k of [`USER_${p.lineUserId}`, `USER_${p.shortId}`]) await kv.put(k, JSON.stringify(p));
  for (const p of ps) await kv.put(`RAW_LINE_${p.shortId}`, p.lineUserId);
  let n = 0;
  const send = async (user, text, groupId, extra = {}) => {
    const token = `tok-${id}-${++n}-` + 'x'.repeat(20);
    const body = JSON.stringify({ destination: 'U', events: [{
      type: 'message', replyToken: token, webhookEventId: `${id}${n}`, timestamp: Date.now(),
      source: groupId ? { type: 'group', groupId, userId: user.lineUserId } : { type: 'user', userId: user.lineUserId },
      message: { id: `m${id}${n}`, type: 'text', text }, ...extra,
    }] });
    await (await mf.dispatchFetch('http://localhost/webhook', { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'x-line-signature': createHmac('sha256', SECRET).update(body).digest('base64') } })).text();
    return token;
  };
  const say = async (...a) => { const t = await send(...a); await wait(250); return t; };
  const rpc = async (functionName, args) => { const r = (await (await mf.dispatchFetch('http://localhost/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-key': KEY }, body: JSON.stringify({ functionName, args }) })).json())?.data; await wait(100); return r; };
  const replies = (t) => calls.filter((c) => c.kind === 'reply' && c.replyToken === t);
  const pushes = (g) => calls.filter((c) => c.kind === 'push' && c.to === g);
  return { say, send, rpc, calls, line, replies, pushes, stop: () => mf.dispose() };
}

const cases = {
  async 'busy group'() {
    const w = await world('a');
    const t1 = await w.say(P2, 'สวัสดีครับ', GA);
    check('ordinary chat gets no answer', w.calls.length === 0);
    await w.say(P1, 'ชล500'); // private chat
    check('private order: card reaches the group as a free reply', w.replies(t1).length === 1 && w.pushes(GA).length === 0, JSON.stringify(w.calls.map((c) => [c.kind, c.to || c.replyToken])));
    await w.say(P1, 'ชล400');
    check('the token is not used again: the next card is pushed', w.replies(t1).length === 1 && w.pushes(GA).length === 1);
    await wait(900);
    const t2 = await w.say(P2, 'มาแล้ว', GA);
    const q = await w.rpc('adminBroadcastQuote', [GA, 'R1', 340, 390]);
    check('price card from the console is free', q?.success === true && w.replies(t2).length === 1 && w.pushes(GA).length === 1, JSON.stringify(q));
    await wait(900);
    const t3 = await w.say(P2, 'ไปเลย', GA);
    const l = await w.rpc('adminBroadcastRocketLaunched', [GA]);
    check('launch card from the console is free', l?.success === true && w.replies(t3).length === 1 && w.pushes(GA).length === 1, JSON.stringify(l));
    await w.stop();
  },
  async 'quiet group'() {
    const w = await world('b');
    const start = Date.now();
    const q = await w.rpc('adminBroadcastQuote', [GA, 'R1', 340, 390]);
    const card = w.pushes(GA)[0];
    check('no token: pushed at once, without waiting', q?.success === true && w.pushes(GA).length === 1 && card.at - start < 1500, `${card?.at - start} ms`);
    await w.stop();
  },
  async 'order typed in the group'() {
    const w = await world('c');
    const t = await w.say(P1, 'ชล500', GA);
    check('answered with its own token', w.replies(t).length === 1 && w.pushes(GA).length === 0);
    await w.rpc('adminBroadcastQuote', [GA, 'R1', 340, 390]);
    check('that used token is never offered again', w.replies(t).length === 1 && w.pushes(GA).length === 1);
    await w.stop();
  },
  async 'two groups'() {
    const w = await world('d', [GA, GB]);
    const tb = await w.say(P2, 'hello', GB);
    await w.rpc('adminBroadcastQuote', [GA, 'R1', 340, 390]);
    check("group A's card never uses group B's token", w.replies(tb).length === 0 && w.pushes(GA).length === 1);
    await w.rpc('adminBroadcastRuleGuide', [GB]);
    check("group B's card uses it", w.replies(tb).length === 1 && w.pushes(GB).length === 0);
    const tx = await w.say(P2, 'hello', GX);
    await w.rpc('adminBroadcastRuleGuide', [GX]);
    check('an unapproved group gets neither reply nor push', w.replies(tx).length === 0 && w.pushes(GX).length === 0);
    await w.stop();
  },
  async 'stale tokens'() {
    const w = await world('e');
    const old = await w.say(P2, 'old', GA, { timestamp: Date.now() - 55_000 });
    const re = await w.say(P2, 'again', GA, { deliveryContext: { isRedelivery: true } });
    await w.rpc('adminBroadcastRuleGuide', [GA]);
    check('expired and redelivered tokens are not tried', w.replies(old).length + w.replies(re).length === 0 && w.pushes(GA).length === 1);
    await w.stop();
  },
  async 'LINE refuses the reply'() {
    const w = await world('f');
    w.line.reply = async () => 400;
    const t = await w.say(P2, 'hi', GA);
    const r = await w.rpc('adminBroadcastRuleGuide', [GA]);
    check('pushed once, straight after the refusal', r?.success === true && w.replies(t).length === 1 && w.pushes(GA).length === 1 && w.pushes(GA)[0].at - w.replies(t)[0].at < 500);
    await w.stop();
  },
  async 'LINE does not answer the reply'() {
    const w = await world('g');
    w.line.reply = async () => { await wait(6000); return 400; };
    await w.say(P2, 'hi', GA);
    const start = Date.now();
    const r = await w.rpc('adminBroadcastRuleGuide', [GA]);
    const took = w.pushes(GA)[0]?.at - start;
    check('given up after 3 s and pushed', r?.success === true && w.pushes(GA).length === 1 && took < 4500, `${took} ms`);
    await w.stop();
  },
  async 'monthly quota used up'() {
    const w = await world('h');
    w.line.push = 429;
    const none = await w.rpc('adminBroadcastRuleGuide', [GA]);
    check('quiet group: the console still hears the quota is out', none?.success === false && none?.isQuotaExhausted === true, JSON.stringify(none));
    const t = await w.say(P2, 'hi', GA);
    const r = await w.rpc('adminBroadcastRuleGuide', [GA]);
    check('busy group: the card still arrives', r?.success === true && w.replies(t).length === 1, JSON.stringify(r));
    await w.stop();
  },
  async 'burst'() {
    const w = await world('i');
    for (let i = 0; i < 3; i++) { await w.say(P6, `chat ${i}`, GA); await wait(850); }
    await Promise.all([P1, P2, P3, P4, P5].map((p, i) => w.send(p, `ชล${500 + i}`)));
    await wait(1200);
    const free = w.calls.filter((c) => c.kind === 'reply' && /แผล|ออเดอร์|#/.test(JSON.stringify(c.messages)) && /^tok-i-[123]-/.test(c.replyToken));
    const cards = [...free, ...w.pushes(GA)].map((c) => JSON.stringify(c.messages));
    check('5 private orders at once: 5 different cards, none lost or doubled', cards.length === 5 && new Set(cards).size === 5, `${cards.length} cards, ${new Set(cards).size} different`);
    check('3 were free on 3 different tokens, 2 pushed', free.length === 3 && new Set(free.map((c) => c.replyToken)).size === 3 && w.pushes(GA).length === 2, `free ${free.length}, pushed ${w.pushes(GA).length}`);
    await w.stop();
  },
};
const names = Object.entries(cases);
await Promise.all(names.map(async ([name, run]) => {
  try { await run(); } catch (e) { check(`${name} ran`, false, e.stack); }
}));
rmSync(outDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
