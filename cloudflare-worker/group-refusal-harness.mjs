/**
 * Regression harness: an order the bot cannot take is answered in the group.
 *
 * Typed in the group, a refusal about the round or the wording is a free reply
 * there, also with the monthly quota used up. Credit and match notices stay in
 * the player's private chat. "Closed" is answered once per group per 20 s.
 *
 * Usage:  node group-refusal-harness.mjs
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

const outDir = mkdtempSync(join(tmpdir(), 'group-refusal-'));
const bundlePath = join(outDir, 'worker.mjs');
await build({
  entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['worker', 'browser'], external: ['cloudflare:workers'], outfile: bundlePath, logLevel: 'error',
  banner: { js: `{ const __s=function(n){return this.get(this.idFromName(n));}; Object.defineProperty(Object.prototype,'getByName',{value:__s,configurable:true,writable:true,enumerable:false}); }` },
});

async function world(id, groups = [GA], round = {}, balance = 9000) {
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
  await kv.put('ACTIVE_ROUND', JSON.stringify({ roundId: 'R1', name: 'R1', targetMin: 330, targetMax: 380, status: 'ACTIVE', quoteReleased: true, ...round }));
  const ps = [P1, P2, P3, P4, P5, P6].map((p) => ({ shortId: p.shortId, lineUserId: p.lineUserId, displayName: p.name, balance, registeredAt: T0, updatedAt: T0 }));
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

const DM = (w, p) => w.pushes(p.lineUserId);
const txt = (c) => JSON.stringify(c?.messages || '');
const cases = {
  async 'no open round, quota used up'() {
    for (const [id, status] of [['v', 'VOID'], ['r', 'RESOLVED'], ['c', 'CLOSED']]) {
      const w = await world(id, [GA], { status });
      w.line.push = 429;
      const t = await w.say(P1, '280-350ถ500', GA);
      check(`${status}: answered in the group with the free reply`, w.replies(t).length === 1 && txt(w.replies(t)[0]).includes('ปิดรับออเดอร์แล้ว'), JSON.stringify(w.calls.map((c) => c.kind)));
      check(`${status}: nothing pushed, no private menu on the group card`, w.calls.every((c) => c.kind === 'reply') && !txt(w.replies(t)[0]).includes('quickReply'));
      await w.stop();
    }
  },
  async 'everyone types after closing'() {
    const w = await world('m', [GA, GB], { status: 'CLOSED' });
    const ts = await Promise.all([P1, P2, P3, P4, P5, P6].map((p, i) => w.send(p, i % 2 ? 'ต 1234 500' : `ชล${500 + i}`, GA)));
    await wait(800);
    check('six players at once: one answer, no pushes', ts.reduce((n, t) => n + w.replies(t).length, 0) === 1 && w.calls.length === 1, `${w.calls.length} calls`);
    const tb = await w.say(P1, 'ชล500', GB);
    check('another group still gets its own answer', w.replies(tb).length === 1);
    const r = await w.rpc('adminBroadcastRuleGuide', [GA]);
    check('an unanswered message still pays for the next group card', r?.success === true && w.pushes(GA).length === 0);
    const td = await w.say(P2, 'ชล500'), te = await w.say(P2, 'ชล500');
    check('private chat: always answered there', w.replies(td).length === 1 && w.replies(te).length === 1);
    await w.stop();
  },
  async 'typing mistakes'() {
    const w = await world('t');
    for (const [text, want] of [['ชล10', 'ยอดดวลไม่อยู่ในเกณฑ์'], ['350-300ล500', 'ช่วงเวลาไม่ถูกต้อง'], ['300-390ล500', 'ช่วงราคาห่างเกินไป'], ['+99ชล500', 'ปรับราคาช่างไม่ถูกต้อง'], ['ชล500 ชตย', 'ใส่ ชตย ไม่ได้'], ['300-350ล500 ชตย', 'ช่างต่อยราคาแล้ว']]) {
      const t = await w.say(P1, text, GA);
      check(`"${text}" answered in the group`, w.replies(t).length === 1 && txt(w.replies(t)[0]).includes(want) && DM(w, P1).length === 0, txt(w.replies(t)[0]).slice(0, 120));
    }
    await w.stop();
  },
  async 'personal notices stay private'() {
    const w = await world('p', [GA], {}, 100);
    const t = await w.say(P1, 'ชล500', GA);
    check('not enough credit: private chat only', w.replies(t).length === 0 && DM(w, P1).length === 1 && w.pushes(GA).length === 0);
    const t2 = await w.say(P2, 'ยอด', GA);
    check('balance: private chat only', w.replies(t2).length === 0 && DM(w, P2).length === 1);
    const o = await w.say(P3, 'ชล100', GA);
    const no = txt(w.replies(o)[0]).match(/#(\d{4})/)?.[1];
    const own = await w.say(P3, `ต ${no} 100`, GA);
    check('own order: private chat only', !!no && w.replies(own).length === 0 && DM(w, P3).length === 1, `order ${no}`);
    const take = await w.say(P4, `ต ${no} 100`, GA);
    check('a match card never goes to the group', w.replies(take).length === 0 && w.pushes(GA).length === 0 && DM(w, P4).length === 1);
    await w.stop();
  },
  async 'LINE refuses the reply'() {
    const w = await world('f', [GA], { status: 'VOID' });
    w.line.reply = async () => 400;
    await w.say(P1, 'ชล500', GA);
    check('falls back to private chat', DM(w, P1).length === 1 && w.pushes(GA).length === 0);
    await w.stop();
  },
  async 'a good order'() {
    const w = await world('g');
    const t = await w.say(P1, 'ชล500', GA);
    check('its card is still the answer in the group', w.replies(t).length === 1 && /#\d{4}/.test(txt(w.replies(t)[0])));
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
