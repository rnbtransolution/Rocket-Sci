// Exercise the Worker RPC without a listening socket or any real LINE traffic.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['src/index.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{
    name: 'local-durable-object',
    setup(builder) {
      builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'workers', namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export class DurableObject {}' }));
    },
  }],
});
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const main = 'C' + '1'.repeat(32);
const test = 'C' + '2'.repeat(32);
const empty = 'C' + '4'.repeat(32);
const pushes = [];
globalThis.fetch = async (url, init) => {
  assert.match(String(url), /\/v2\/bot\/message\/push$/);
  pushes.push(JSON.parse(init.body));
  return Response.json({});
};

async function scenario(method, target, expected, groups = [main, test]) {
  pushes.length = 0;
  const round = { roundId: 'R', name: 'BF-Test2', status: 'CLOSED', quoteReleased: true, targetMin: 300, targetMax: 350, matchedOrders: [] };
  const parked = method === 'adminResolveInFlightRound';
  const order = {
    orderNumber: '1234', roundId: 'R', settledRoundName: round.name, status: 'settled',
    settledAt: Date.now(), finalTime: 280, winnerSide: 'draw', creatorName: 'A', matcherName: 'B',
  };
  const orders = [main, test, undefined].map((groupId, i) => ({
    ...order, groupId, orderNumber: String(7101 + i), creatorName: 'Player' + i, amount: 100,
  }));
  const matched = orders.map(o => ({ ...o, status: 'matched', betType: 'range' }));
  if (parked) round.matchedOrders = matched;
  const day = new Date(order.settledAt + 7 * 3600_000).toISOString().slice(0, 10);
  const admin = 'U' + '9'.repeat(32);
  const lineCommand = method === 'สรุปวันนี้' || method === 'กระดานดวล';
  const store = new Map([
    ['USER_' + admin, JSON.stringify({ displayName: 'Admin', lineUserId: admin, shortId: 'PL999999' })],
    [`SETTLED_DAY_${day}`, JSON.stringify(orders)],
    ...matched.map(o => ['ORDER_' + o.orderNumber, JSON.stringify(o)]),
    ['MATCHED_ORDERS_LIST', JSON.stringify(parked ? [] : matched)],
    ['PENDING_ORDERS_LIST', JSON.stringify((method === 'sendAdminMessageToLine' || method === 'กระดานดวล')
      ? matched.map(o => ({ ...o, status: 'pending_match' })) : [])],
    ['ACTIVE_GROUP_ID', groups[0]],
    ['LINE_GROUPS', JSON.stringify(groups.map(id => ({ id })))],
    ['ACTIVE_ROUND', JSON.stringify(round)],
    ['IN_FLIGHT_ROUNDS', JSON.stringify(parked ? [round] : [])],
  ]);
  const kv = {
    get: async key => store.get(key) ?? null,
    put: async (key, value) => store.set(key, value),
    delete: async key => store.delete(key),
    list: async () => ({ keys: [], list_complete: true }),
  };
  const env = { ADMIN_LINE_USER_IDS: admin, ADMIN_API_KEY: 'local', LINE_CHANNEL_ACCESS_TOKEN: 'fake', KV_CACHE: kv, KV_ORDERS: kv };
  env.ROCKET_STATE = { getByName: () => ({
    ...kv,
    keys: async () => [],
    appendChatLog: async () => {},
    dmAppend: async () => {},
    txn: async () => JSON.stringify({
      ok: true, orders: Object.fromEntries(orders.map(o => [o.orderNumber, { ...o, finalTime: 285 }])), balances: [], transactions: {}, writes: [],
    }),
    manageGroup: async id => ({ approved: groups.includes(id), writes: [] }),
    // Since R33-01/07 a LINE user's player is found (or registered) by this DO
    // method. This stub only returns a player already in the store; nothing
    // here registers anyone.
    registerLinePlayer: async line => {
      const raw = store.get('USER_' + line);
      return JSON.stringify(raw ? { ok: true, status: 'existing', profile: JSON.parse(raw) } : { ok: false, reason: 'not_in_fixture' });
    },
    removeInFlight: async () => {
      store.set('IN_FLIGHT_ROUNDS', '[]');
      return JSON.stringify(round);
    },
  }) };
  const daily = method.endsWith('DailySummary');
  const preview = method === 'adminGetDailySummary';
  const board = method === 'sendAdminMessageToLine';
  const announcement = ['adminBroadcastRuleGuide', 'adminBroadcastRocketLaunched'].includes(method);
  const args = announcement ? []
    : daily ? [day]
    : board ? [target, 'board']
    : parked ? ['R', 285]
    : method === 'adminCorrectFlightTime' ? ['R', 285, 'old-pin']
    : [285, 300, 350, 'R'];
  if (!board && target !== undefined) args.push(target);
  const tasks = [];
  const request = lineCommand ? { functionName: 'simulateTextMessageFromDashboard', args: [method, admin, null, target] }
    : { functionName: method, args };
  const res = await worker.fetch(new Request('https://local/api/run', {
    method: 'POST', headers: { 'x-admin-key': 'local' }, body: JSON.stringify(request),
  }), env, { waitUntil(task) { tasks.push(task); } });
  await Promise.all(tasks);
  const result = await res.json();
  if (expected === null) {
    assert.equal(res.status, 400, JSON.stringify(result));
    assert.equal(store.get('ACTIVE_ROUND'), JSON.stringify(round));
    assert.equal(store.get('IN_FLIGHT_ROUNDS'), JSON.stringify(parked ? [round] : []));
  } else {
    assert.equal(result.data?.success, true, JSON.stringify(result));
  }
  if (daily && expected) {
    const withOrders = expected.filter(id => id !== empty);
    assert.equal(result.data.count, withOrders.length);
    if (preview) {
      assert.deepEqual(result.data.orders.map(o => o.groupId).sort(), withOrders);
      assert.equal(pushes.length, 0);
      console.log('PASS', method, target);
      return;
    }
  }
  if (lineCommand) {
    assert.deepEqual(pushes.map(p => p.to), [method === 'กระดานดวล' ? admin : target]);
    const card = JSON.stringify(pushes[0].messages);
    assert.ok(card.includes('7102') && !card.includes('7101') && !card.includes('7103'));
    console.log('PASS', method);
    return;
  }
  assert.deepEqual(pushes.map(p => p.to).sort(), expected ?? []);
  for (const push of pushes) {
    const text = JSON.stringify(push.messages);
    if (announcement) continue;
    if (push.to === empty) {
      assert.doesNotMatch(text, /710[123]|Player[012]/);
      assert.match(text, /ไม่มีคู่ดวล|ไม่มีแผลรอคู่/);
      continue;
    }
    if (!daily && !board) assert.match(push.messages[0].altText, /BF-Test2.*285/);
    assert.ok(text.includes(push.to === main ? '7101' : '7102'));
    assert.ok(!text.includes(push.to === main ? '7102' : '7101'), 'another group’s order leaked');
    assert.ok(!text.includes('7103'), 'order without a group leaked');
  }
  console.log('PASS', method, target ?? 'legacy', groups.length);
}

for (const method of ['adminResolveBets', 'adminResolveInFlightRound', 'adminCorrectFlightTime']) {
  await scenario(method, test, [test]);
  await scenario(method, 'ALL', [main, test]);
  await scenario(method, undefined, null);
  await scenario(method, 'C' + '3'.repeat(32), null);
  await scenario(method, 'GROUP_STREAM', null);
  await scenario(method, undefined, [main], [main]);
  await scenario(method, 'NONE', [], []);
}

for (const method of ['adminBroadcastDailySummary', 'adminGetDailySummary', 'sendAdminMessageToLine']) {
  await scenario(method, test, [test]);
  await scenario(method, 'ALL', [main, test]);
  await scenario(method, 'C' + '3'.repeat(32), null);
  if (method !== 'adminGetDailySummary') await scenario(method, undefined, null);
}
await scenario('สรุปวันนี้', test, [test]);
await scenario('กระดานดวล', test, [test]);

for (const method of ['adminBroadcastRuleGuide', 'adminBroadcastRocketLaunched']) {
  await scenario(method, undefined, null);
  await scenario(method, test, [test]);
  await scenario(method, 'ALL', [main, test]);
}

const threeGroups = [main, test, empty];
for (const method of ['adminBroadcastDailySummary', 'adminGetDailySummary', 'sendAdminMessageToLine',
  'adminResolveBets', 'adminResolveInFlightRound']) {
  await scenario(method, 'ALL', threeGroups, threeGroups);
}
await scenario('adminCorrectFlightTime', 'ALL', [main, test], threeGroups);
