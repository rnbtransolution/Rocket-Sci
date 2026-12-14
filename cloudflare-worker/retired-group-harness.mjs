/**
 * Regression harness: the old .Test group is gone for good.
 *
 * 11 Dec 2026: the bot moved to a new LINE OA on 18 Nov and was never invited
 * to the .Test group (C61efb2a…), but that id was still hardcoded as the
 * fallback active group and kept in stored LINE_GROUPS, so every broadcast
 * also pushed there and failed.
 *
 * Now:
 *   - the dashboard never invents a .Test group
 *   - a retired id left in ACTIVE_GROUP_ID / LINE_GROUPS gets no pushes
 *   - the minute cron removes it from stored state
 *   - adminSetActiveGroupId refuses it
 *   - a LINE "leave" event removes that group and moves the active group on
 *
 * Usage:  node retired-group-harness.mjs
 */

import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

const ADMIN_KEY = 'test_admin_key';
const CH = 'test_channel_secret';
const RETIRED = 'C61efb2aa1ad6fc26fefdc41fb710b431';
const LIVE = 'C00000000000000000000000000000001';
const OTHER = 'C00000000000000000000000000000002';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'retired-group-harness-'));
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

async function freshEnv(suffix) {
  const pushes = [];
  const mf = new Miniflare({
    modules: true, scriptPath: bundlePath, modulesRoot: outDir,
    compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: { KV_CACHE: `rg-cache-${suffix}`, KV_ORDERS: `rg-ord-${suffix}` },
    durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
    outboundService: async (req) => {
      if (req.url.includes('/v2/bot/message/push')) pushes.push(await req.json());
      return new Response('{}', { status: 200 });
    },
    bindings: {
      ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
      LINE_CHANNEL_SECRET: CH, LINE_CHANNEL_ACCESS_TOKEN: 't',
      ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
    },
  });
  const kvC = await mf.getKVNamespace('KV_CACHE');
  const rpc = async (functionName, args = []) => {
    const res = await mf.dispatchFetch('http://localhost/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ functionName, args }),
    });
    const j = await res.json();
    return j?.data || j;
  };
  const worker = await mf.getWorker();
  const cron = async () => {
    await worker.scheduled({ scheduledTime: new Date(), cron: '* * * * *' });
    await new Promise((r) => setTimeout(r, 300));
  };
  let seq = 0;
  const leave = async (groupId) => {
    const body = JSON.stringify({ destination: 'Utest', events: [{
      type: 'leave', webhookEventId: `lv${suffix}${++seq}`, timestamp: Date.now(),
      source: { type: 'group', groupId },
    }] });
    const sig = createHmac('sha256', CH).update(body).digest('base64');
    await (await mf.dispatchFetch('http://localhost/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body,
    })).text();
    await new Promise((r) => setTimeout(r, 350));
  };
  const group = (id) => ({ id, name: `g${id.slice(-4)}`, lastMessage: '', timestamp: 'Live' });
  return { mf, kvC, rpc, cron, leave, group, pushes, dispose: () => mf.dispose() };
}

const ids = (list) => (list || []).map((g) => g.id).sort().join(',');

console.log('RETIRED GROUP HARNESS\n');

console.log('EMPTY STATE — no invented .Test group');
{
  const env = await freshEnv('a');
  const d = await env.rpc('getDashboardData');
  check('lineGroups is empty', Array.isArray(d.lineGroups) && d.lineGroups.length === 0, JSON.stringify(d.lineGroups));
  check('activeGroupId is empty', !d.activeGroupId, String(d.activeGroupId));
  check('no ".Test" anywhere in the dashboard', !JSON.stringify(d).includes('.Test') && !JSON.stringify(d).includes(RETIRED));
  await env.dispose();
}

console.log('\nRETIRED ID LEFT IN STATE');
{
  const env = await freshEnv('b');
  await env.kvC.put('ACTIVE_GROUP_ID', RETIRED);
  await env.kvC.put('LINE_GROUPS', JSON.stringify([env.group(RETIRED), env.group(LIVE)]));

  const d = await env.rpc('getDashboardData');
  check('dashboard hides the retired group', ids(d.lineGroups) === LIVE, ids(d.lineGroups));
  check('dashboard does not report it as active', d.activeGroupId !== RETIRED, String(d.activeGroupId));

  await env.rpc('sendAdminMessageToLine', ['ALL', 'ประกาศทดสอบ']);
  await new Promise((r) => setTimeout(r, 300));
  const targets = env.pushes.map((p) => p.to);
  check('broadcast reaches the live group', targets.includes(LIVE), targets.join(','));
  check('broadcast skips the retired group', !targets.includes(RETIRED), targets.join(','));

  await env.cron();
  const stored = JSON.parse((await env.kvC.get('LINE_GROUPS')) || '[]');
  check('cron removes it from stored LINE_GROUPS', ids(stored) === LIVE, ids(stored));
  check('cron moves ACTIVE_GROUP_ID to the live group', (await env.kvC.get('ACTIVE_GROUP_ID')) === LIVE,
    String(await env.kvC.get('ACTIVE_GROUP_ID')));

  const r = await env.rpc('adminSetActiveGroupId', [RETIRED]);
  check('adminSetActiveGroupId refuses the retired id', r?.success === false, JSON.stringify(r));
  check('...and the active group is unchanged', (await env.kvC.get('ACTIVE_GROUP_ID')) === LIVE);

  const ok = await env.rpc('adminSetActiveGroupId', [OTHER]);
  check('adminSetActiveGroupId still accepts a normal group', ok?.success === true && (await env.kvC.get('ACTIVE_GROUP_ID')) === OTHER,
    JSON.stringify(ok));
  await env.dispose();
}

console.log('\nLEAVE EVENT');
{
  const env = await freshEnv('c');
  await env.kvC.put('ACTIVE_GROUP_ID', OTHER);
  await env.kvC.put('LINE_GROUPS', JSON.stringify([env.group(LIVE), env.group(OTHER)]));
  // Read the Worker's own view: the KV copy is written in the background.
  const view = async () => {
    const d = await env.rpc('getDashboardData');
    return { groups: d.lineGroups || [], active: d.activeGroupId || '' };
  };
  await env.leave(OTHER);
  const stored = (await view()).groups;
  check('group the bot left is removed', ids(stored) === LIVE, ids(stored));
  check('active group moves to the remaining group', (await view()).active === LIVE,
    String((await view()).active));

  await env.leave(LIVE);
  const after = (await view()).groups;
  check('leaving the last group empties the list', after.length === 0, ids(after));
  check('...and clears the active group', !(await view()).active, String((await view()).active));
  check('no push was sent for a leave event', env.pushes.length === 0, String(env.pushes.length));
  await env.dispose();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
