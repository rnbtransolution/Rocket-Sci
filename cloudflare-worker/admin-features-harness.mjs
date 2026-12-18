// Offline regression checks. Run with Node 22.13+ from cloudflare-worker.
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const { outputFiles } = await build({
  stdin: { contents: `export {default, RocketStateDO} from './src/index.ts';
    export {processLineEvent, pushToLine} from './src/queueHandler.ts';
    export {issueSessionToken} from './src/auth.ts';
    export {FinanceReport} from '../FinanceReport.jsx';
    export {thaiDay,dateRange,txStamp} from '../useFinanceReport.js';`, resolveDir: process.cwd() },
  jsx: 'automatic', platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers', 'react'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { FinanceReport, default: worker, RocketStateDO, processLineEvent, pushToLine, thaiDay, dateRange, txStamp, issueSessionToken } = mod.exports;
const db = new DatabaseSync(':memory:');
const sql = { exec(query, ...args) {
  if (query.includes('CREATE TABLE')) return db.exec(query);
  const rows = db.prepare(query).all(...args);
  return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
} };
const ctx = { waitUntil() {}, storage: { sql, setAlarm() {}, transactionSync: fn => fn() } };
const kv = { list: async () => ({ keys: [], list_complete: true }), put: async () => {}, get: async () => null };
const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', SESSION_SECRET: 'test_session_secret_0123456789',
  ROCKET_STATE: { getByName: () => state }, LINE_CHANNEL_ACCESS_TOKEN: 'token' };
const state = new RocketStateDO(ctx, env);
let status = 200;
const calls = [];
const bodies = [];
globalThis.fetch = async (url, init) => {
  calls.push(String(url));
  bodies.push(String(init?.body || ''));
  if (String(url).endsWith('/summary')) return new Response(JSON.stringify({ groupName: 'Test Group' }), { status: 200 });
  return new Response('{}', { status });
};
// 'limited' = a signed session with the limited 'admin' role. Since Round 12
// no stored login holds that role, so the session itself is refused (401).
const limitedSession = await issueSessionToken('Operator', 'admin', 'test_session_secret_0123456789');
async function rpc(functionName, args = [], key = 'super') {
  const auth = key === 'limited' ? { 'x-admin-session': limitedSession } : { 'x-admin-key': key };
  const response = await worker.fetch(new Request('https://test.invalid/api/run', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName, args }),
  }), env, ctx);
  const json = await response.json();
  // A refused session comes back as 401 with no data: count it as a refusal.
  if (response.status === 401) return { success: false, status: 401, ...json };
  return json.data ?? json;
}

const midnight = Date.parse('2026-12-13T17:00:00Z');
assert.equal(thaiDay(midnight - 1), '2026-12-13');
assert.equal(thaiDay(midnight), '2026-12-14');
assert.match(txStamp({ createdAt: midnight }), /00:00:00/);
assert.deepEqual(dateRange('week', '2026-12-20'), ['2026-12-14', '2026-12-20']);
assert.deepEqual(dateRange('month', '2026-12-20'), ['2026-12-01', '2026-12-20']);

const renderReport = invalid => renderToStaticMarkup(createElement(FinanceReport, {
  report: { rows: [], history: {}, fees: 123, from: '2026-12-14', to: invalid ? '2026-12-13' : '2026-12-14', invalid }
}));
assert.match(renderReport(false), /123 pt/);
assert.match(renderReport(true), /role="alert"/);
assert.doesNotMatch(renderReport(true), /123 pt/);

const old = 'C' + '1'.repeat(32), id = 'C' + '2'.repeat(32);
await state.put('ACTIVE_GROUP_ID', old);
const event = { type: 'message', source: { groupId: id, userId: 'U42' }, message: { type: 'text', text: '!groupid' }, replyToken: 'reply' };
await processLineEvent(event, env, ctx);
assert.equal(await state.get('CHAT_LOGS'), null);
assert.equal((await pushToLine(id, 'blocked', env)).success, false);
assert.equal(calls.length, 0);
assert.deepEqual((await rpc('getDashboardData')).pendingGroups, [{ id, name: 'Test Group' }]);
// Only a Super Admin may approve, switch or remove a group.
for (const fn of ['adminApproveGroup', 'adminSetActiveGroupId', 'adminRemoveGroup']) {
  assert.equal((await rpc(fn, [id], 'limited')).success, false, fn);
}
assert.equal((await state.manageGroup(id, 'check')).approved, false);
assert.equal((await rpc('adminApproveGroup', [id])).activeGroupId, old);
assert.equal(JSON.parse(await state.get('LINE_GROUPS')).find(g => g.id === id).name, 'Test Group');
// An approved group stays while play is live on the shared board.
await state.put('PENDING_ORDERS_LIST', JSON.stringify([{ orderNumber: '9', status: 'pending_match' }]));
const busy = await rpc('adminRemoveGroup', [id]);
assert.equal(busy.success, false);
assert.match(busy.error, /แผลเปิด/);
assert.equal((await state.manageGroup(id, 'check')).approved, true);
await state.put('PENDING_ORDERS_LIST', '[]');
assert.equal((await state.manageGroup(id, 'check')).approved, true);
status = 503;
assert.equal((await rpc('adminRemoveGroup', [id])).success, false);
assert.equal((await state.manageGroup(id, 'check')).approved, false);
// A blocked group is listed apart and never offered for approval again.
const afterFail = await rpc('getDashboardData');
assert.deepEqual(afterFail.pendingGroups, []);
assert.deepEqual(afterFail.blockedGroups, [id]);
await processLineEvent(event, env, ctx);
assert.deepEqual((await rpc('getDashboardData')).pendingGroups, []);
status = 200;
assert.equal((await rpc('adminRemoveGroup', [id])).success, true);
assert.deepEqual((await rpc('getDashboardData')).pendingGroups, []);
assert.deepEqual((await rpc('getDashboardData')).blockedGroups, []);
assert.ok(calls.includes('https://api.line.me/v2/bot/group/' + id + '/leave'));
assert.equal((await state.manageGroup(id, 'check')).approved, false);
assert.equal((await state.manageGroup(old, 'check')).approved, true);

const first = { bankName: 'A', accountNumber: '001', accountName: 'First' };
await state.put('PAYMENT_BANK_DETAILS', JSON.stringify(first));
const second = ['B', '002', 'Second', '', 1];
assert.equal((await rpc('adminSetBankDetails', second, 'limited')).success, false);
assert.equal((await rpc('adminSetBankDetails', second)).bank.accountNumber, '002');
assert.deepEqual((await rpc('adminGetBankDetails')).accounts[0], first);
// Saving the spare account does not change what players are told.
const player = { shortId: 'PL000009', lineUserId: 'U' + '9'.repeat(32), balance: 0, displayName: 'P' };
await state.put('USER_' + player.shortId, JSON.stringify(player));
await state.put('USER_' + player.lineUserId, JSON.stringify(player));
const depositCard = async () => {
  bodies.length = 0;
  await processLineEvent({ type: 'message', source: { type: 'user', userId: player.lineUserId },
    message: { type: 'text', text: 'ฝากเงิน' }, replyToken: 'r'.repeat(32) }, env, ctx);
  return bodies.join('\n');
};
assert.equal((await rpc('adminGetBankDetails')).active, 0);
assert.match(await depositCard(), /"001"/);
assert.doesNotMatch(await depositCard(), /"002"/);
// Switching is its own call, Super Admin only, and the bot follows it.
assert.equal((await rpc('adminSetActiveBank', [1], 'limited')).success, false);
const switched = await rpc('adminSetActiveBank', [1]);
assert.equal(switched.success, true);
assert.equal(switched.active, 1);
assert.match(await depositCard(), /"002"/);
assert.doesNotMatch(await depositCard(), /"001"/);
// Editing account 1 while account 2 is live keeps account 2 live.
await rpc('adminSetBankDetails', [...Object.values(first), '', 0]);
assert.equal((await rpc('adminGetBankDetails')).active, 1);
assert.match(await depositCard(), /"002"/);
assert.equal((await rpc('adminGetBankDetails')).accounts[1].accountNumber, '002');
await rpc('adminSetActiveBank', [0]);
assert.match(await depositCard(), /"001"/);
// An empty slot cannot be switched to.
await state.put('PAYMENT_BANK_DETAILS', JSON.stringify(first));
assert.equal((await rpc('adminSetActiveBank', [1])).success, false);

await state.put('SETTLED_DAY_2025-01-01', JSON.stringify([{ status:'settled', commission:7 }]));
for (const n of [1,2]) {
  const player = { shortId: 'PL00000'+n, lineUserId: 'U'+n, balance: 1000 };
  await state.put('USER_'+player.shortId, JSON.stringify(player));
  await state.put('USER_'+player.lineUserId, JSON.stringify(player));
}
await state.put('ORDER_1', JSON.stringify({ orderNumber:'1', status:'matched', side:'low', amount:500,
  creatorId:'PL000001', matcherId:'PL000002', creatorLineUserId:'U1', matcherLineUserId:'U2',
  betType:'range', rangeMin:330, rangeMax:380 }));
for (const [action, finalSeconds, expected] of [['settle', 300, 50], ['resettle', 350, 0]]) {
  const result = JSON.parse(await state.txn(JSON.stringify({ orders: [{ orderNumber:'1',
    [action]: { finalSeconds, tMin:330, tMax:380, commissionRate:0.1 } }] })));
  assert.ok(result.ok, JSON.stringify(result));
  const { days } = await rpc('adminCommissionHistory');
  assert.equal(days['2025-01-01'].fees, 7);
  assert.equal(days[thaiDay()].fees, expected);
}
// Durable Object out of quota: the group check answers from the KV copy.
{
  const approvedId = 'C' + '3'.repeat(32), strangerId = 'C' + '4'.repeat(32), blockedId = 'C' + '5'.repeat(32);
  const store = new Map([
    ['LINE_GROUPS', JSON.stringify([{ id: approvedId, name: 'Live' }])],
    ['ACTIVE_GROUP_ID', approvedId],
    ['BLOCKED_LINE_GROUPS', JSON.stringify([blockedId])],
  ]);
  const quotaError = () => { throw new Error('Exceeded allowed volume of requests in Durable Objects free tier.'); };
  const downStub = new Proxy({}, { get: () => async () => quotaError() });
  const kvDown = { get: async k => store.get(k) ?? null, put: async () => {}, list: async () => ({ keys: [], list_complete: true }) };
  const envDown = { ...env, KV_CACHE: kvDown, ROCKET_STATE: { getByName: () => downStub } };
  calls.length = 0;
  assert.equal((await pushToLine(approvedId, 'ok', envDown)).success, true, 'approved group still gets pushes');
  assert.ok(calls.some(c => c.includes('/message/push')));
  calls.length = 0;
  assert.equal((await pushToLine(strangerId, 'no', envDown)).success, false, 'unknown group stays refused');
  assert.equal((await pushToLine(blockedId, 'no', envDown)).success, false, 'blocked group stays refused');
  assert.equal(calls.length, 0);
  // Changing a group still needs the Durable Object.
  const approveDown = await worker.fetch(new Request('https://test.invalid/api/run', {
    method: 'POST', headers: { 'x-admin-key': 'super', 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName: 'adminApproveGroup', args: [strangerId] }),
  }), envDown, ctx).then(r => r.json());
  assert.notEqual((approveDown.data ?? approveDown).success, true, 'approve must not succeed without the Durable Object');
}

console.log('PASS: Bangkok dates, group check falls back to KV when the DO is out of quota, group isolation and removal (Super Admin only, busy board, blocked list, names), bank permissions, edit vs switch, deposit card follows the live account, commission and correction');
