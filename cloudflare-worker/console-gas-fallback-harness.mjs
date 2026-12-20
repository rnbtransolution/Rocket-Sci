/**
 * The console's backend call (App.jsx runBackendFunction) inside Apps Script.
 *
 * It used to hand any failed call to google.script.run, including an answer
 * the Worker had already given (HTTP 409 refusing a delete) and account
 * commands Apps Script cannot check. The sheet could then lose a player the
 * ledger kept, and the screen showed success (Round 55 review, Medium).
 *
 * The real function is taken from App.jsx and run with a fake fetch and a
 * fake google.script.run. Nothing leaves this process.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 300) : '')); }
};

const app = readFileSync(path.resolve('../App.jsx'), 'utf8');
const start = app.indexOf('const runBackendFunction = async (functionName, args = []) => {');
const end = app.indexOf('// Security and Mode States', start);
if (start < 0 || end < 0) { console.log('  FAIL runBackendFunction not found in App.jsx'); process.exit(1); }
const body = app.slice(start, end).trim();

function make({ answer }) {
  const gasCalls = [];
  const runner = {};
  const gasRun = new Proxy(runner, {
    get(_, prop) {
      if (prop === 'withSuccessHandler') return (ok) => { runner._ok = ok; return gasRun; };
      if (prop === 'withFailureHandler') return (bad) => { runner._bad = bad; return gasRun; };
      return (...args) => { gasCalls.push({ fn: String(prop), args }); runner._ok?.({ success: true, players: [] }); };
    },
  });
  const window = { google: { script: { run: gasRun } } };
  const fetch = async () => {
    if (answer === 'network') throw new TypeError('Failed to fetch');
    const { status, json } = answer;
    return { ok: status >= 200 && status < 300, status, headers: { get: () => 'application/json' }, json: async () => json };
  };
  const factory = new Function('API_BASE_URL', 'CF_WORKER_BASE_URL', 'getAdminSession', 'clearAdminSession', 'setAdminAuthenticated', 'adminRole', 'isGAS', 'window', 'fetch',
    `${body}\nreturn runBackendFunction;`);
  const run = factory('https://worker.invalid', 'https://worker.invalid', () => 'session-1', () => {}, () => {}, 'super', true, window, fetch);
  return { run, gasCalls };
}
const outcome = async (run, fn, args) => { try { return { value: await run(fn, args) }; } catch (e) { return { error: String(e?.message || e) }; } };
const ACCOUNT = { accountId: 'acc-1', registeredAt: 1000 };

console.log('\nTHE WORKER\'S OWN ANSWER IS FINAL');
{
  const refusal = { status: 409, json: { success: false, error: 'ลบผู้เล่นนี้ยังไม่ได้ — มีแผลค้างอยู่' } };
  const { run, gasCalls } = make({ answer: refusal });
  const r = await outcome(run, 'adminDeletePlayer', ['PL123456', ACCOUNT]);
  check('a delete refused with 409 shows the refusal; Apps Script is not called', r.error === refusal.json.error && gasCalls.length === 0, JSON.stringify({ r, gasCalls }));
}
{
  const refusal = { status: 409, json: { success: false, error: 'คำขอนี้ถูกปฏิเสธ' } };
  const { run, gasCalls } = make({ answer: refusal });
  const r = await outcome(run, 'adminApproveDeposit', ['TX1']);
  check('any other command refused by the Worker is not retried through Apps Script either', r.error === refusal.json.error && gasCalls.length === 0, JSON.stringify({ r, gasCalls }));
}
{
  const { run, gasCalls } = make({ answer: { status: 401, json: { error: 'Unauthorized' } } });
  const r = await outcome(run, 'adminSetPlayerBalance', ['PL123456', 100, '', 500, ACCOUNT]);
  check('a 401 is not retried through Apps Script', Boolean(r.error) && gasCalls.length === 0, JSON.stringify({ r, gasCalls }));
}

console.log('\nACCOUNT COMMANDS NEVER GO TO APPS SCRIPT');
for (const [fn, args] of [
  ['adminDeletePlayer', ['PL123456', ACCOUNT]],
  ['adminSetPlayerBalance', ['PL123456', 100, '', 500, ACCOUNT]],
  ['adminSetPlayerBank', ['PL123456', 'KBANK', '0123456789', 'Name', ACCOUNT]],
  ['adminUpdatePlayerName', ['PL123456', 'New', ACCOUNT]],
]) {
  const { run, gasCalls } = make({ answer: 'network' });
  const r = await outcome(run, fn, args);
  check(`${fn} with no answer from the Worker fails; Apps Script is not called`, Boolean(r.error) && gasCalls.length === 0, JSON.stringify({ r, gasCalls }));
}

console.log('\nCONTROLS');
{
  const { run, gasCalls } = make({ answer: 'network' });
  const r = await outcome(run, 'getDashboardData', []);
  check('control: a read with no answer from the Worker still falls back to Apps Script', gasCalls.length === 1 && gasCalls[0].fn === 'getDashboardData' && !r.error, JSON.stringify({ r, gasCalls }));
}
{
  const { run, gasCalls } = make({ answer: { status: 200, json: { data: { success: true, deletedIds: ['PL123456'] } } } });
  const r = await outcome(run, 'adminDeletePlayer', ['PL123456', ACCOUNT]);
  check('control: a delete the Worker accepts returns its data; Apps Script is not called', r.value?.success === true && gasCalls.length === 0, JSON.stringify({ r, gasCalls }));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
