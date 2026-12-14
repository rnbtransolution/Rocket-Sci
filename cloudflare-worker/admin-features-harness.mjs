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
    export {FinanceReport} from '../FinanceReport.jsx';
    export {thaiDay,dateRange,txStamp} from '../useFinanceReport.js';`, resolveDir: process.cwd() },
  jsx: 'automatic', platform: 'node', format: 'cjs', bundle: true, write: false, external: ['cloudflare:workers', 'react'],
});
const mod = {};
const require = createRequire(import.meta.url);
new Function('module', 'require', outputFiles[0].text)(mod, id => id === 'cloudflare:workers'
  ? { DurableObject: class { constructor(ctx, env) { Object.assign(this, { ctx, env }); } } } : require(id));
const { FinanceReport, default: worker, RocketStateDO, processLineEvent, pushToLine, thaiDay, dateRange, txStamp } = mod.exports;
const db = new DatabaseSync(':memory:');
const sql = { exec(query, ...args) {
  if (query.includes('CREATE TABLE')) return db.exec(query);
  const rows = db.prepare(query).all(...args);
  return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
} };
const ctx = { waitUntil() {}, storage: { sql, setAlarm() {}, transactionSync: fn => fn() } };
const kv = { list: async () => ({ keys: [], list_complete: true }), put: async () => {}, get: async () => null };
const env = { KV_CACHE: kv, KV_ORDERS: kv, ADMIN_API_KEY: 'super', ADMIN1_API_KEY: 'limited',
  ROCKET_STATE: { getByName: () => state }, LINE_CHANNEL_ACCESS_TOKEN: 'token' };
const state = new RocketStateDO(ctx, env);
let status = 200;
const calls = [];
globalThis.fetch = async url => { calls.push(String(url)); return new Response('{}', { status }); };
async function rpc(functionName, args = [], key = 'super') {
  const response = await worker.fetch(new Request('https://test.invalid/api/run', {
    method: 'POST', headers: { 'x-admin-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName, args }),
  }), env, ctx);
  const json = await response.json();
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
assert.deepEqual((await rpc('getDashboardData')).pendingGroups, [id]);
assert.equal((await rpc('adminApproveGroup', [id])).activeGroupId, old);
assert.equal((await state.manageGroup(id, 'check')).approved, true);
status = 503;
assert.equal((await rpc('adminRemoveGroup', [id])).success, false);
assert.equal((await state.manageGroup(id, 'check')).approved, false);
assert.deepEqual((await rpc('getDashboardData')).pendingGroups, [id]);
status = 200;
assert.equal((await rpc('adminRemoveGroup', [id])).success, true);
assert.deepEqual((await rpc('getDashboardData')).pendingGroups, []);
assert.ok(calls.includes('https://api.line.me/v2/bot/group/' + id + '/leave'));
assert.equal((await state.manageGroup(id, 'check')).approved, false);
assert.equal((await state.manageGroup(old, 'check')).approved, true);

const first = { bankName: 'A', accountNumber: '001', accountName: 'First' };
await state.put('PAYMENT_BANK_DETAILS', JSON.stringify(first));
const second = ['B', '002', 'Second', '', 1];
assert.equal((await rpc('adminSetBankDetails', second, 'limited')).success, false);
assert.equal((await rpc('adminSetBankDetails', second)).bank.accountNumber, '002');
assert.deepEqual((await rpc('adminGetBankDetails')).accounts[0], first);
await rpc('adminSetBankDetails', [...Object.values(first), '', 0]);
assert.equal((await rpc('adminGetBankDetails')).accounts[1].accountNumber, '002');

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
console.log('PASS: Bangkok dates, group isolation and removal, bank permissions and selection, commission and correction');
