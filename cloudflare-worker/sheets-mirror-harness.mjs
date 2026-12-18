// The Google Sheet is a reporting copy. Updates can arrive late, twice, or out
// of order; the sheet must end on the newest state with each entry's own date.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const check = (name, ok, info = '') => { if (ok) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + info : '')); } };

function fakeSheet(rows) {
  return {
    rows,
    getMaxColumns: () => 10,
    getLastRow: () => rows.length,
    getRange(r, c, nr = 1, nc = 1) {
      return {
        getValues: () => rows.slice(r - 1, r - 1 + nr).map((row) => Array.from({ length: nc }, (_, k) => row[c - 1 + k] ?? '')),
        getValue: () => rows[r - 1]?.[c - 1] ?? '',
        setValue: (v) => { rows[r - 1][c - 1] = v; },
        setValues: (vals) => { vals.forEach((vr, k) => { rows[r - 1 + k] = rows[r - 1 + k] || []; vr.forEach((v, j) => { rows[r - 1 + k][c - 1 + j] = v; }); }); },
      };
    },
    getDataRange() { return { getValues: () => rows.map((r) => r.slice()) }; },
    appendRow: (r) => rows.push(r),
    insertColumnsAfter() {},
  };
}
const tx = fakeSheet([['ID', 'User', 'Name', 'Req', 'Act', 'Ref', 'Status', 'Reason', 'Date', 'Version']]);
const players = fakeSheet([['ID', 'Name', 'Balance', 'Joined', '', '', '', 'Line'], ['PL0001', 'Somchai', 100, '', '', '', '', 'Uaaa']]);
const props = new Map();
const ctx = {
  SpreadsheetApp: { openById: () => ({ getSheetByName: (n) => (n === 'Transactions' ? tx : players) }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
  console,
};
vm.createContext(ctx);
const src = readFileSync('../google-apps-script/Code.gs', 'utf8');
const grab = (name) => { const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}\\n`)); if (!m) throw new Error('no ' + name); return m[0]; };
vm.runInContext(
  "var SHEET_ID='x';\nvar MIRROR_FINAL_STATUSES = ['success', 'rejected', 'cancelled', 'refunded'];\n" +
  grab('mirrorTransaction') + grab('adminSetPlayerBalance') +
  "function cleanUserId(u){return String(u||'').trim();}\nfunction getDashboardData(){return {players:[]};}\nfunction pushToLine(){}\n",
  ctx);

console.log('\nTRANSACTIONS');
const paidAt = Date.UTC(2026, 11, 17, 16, 30); // 23:30 Bangkok, 17 Dec
ctx.mirrorTransaction('WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'success', 'paid', 300, paidAt);
const late = ctx.mirrorTransaction('WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'reserved', 'reserved', 100, paidAt - 3600e3);
let row = tx.rows.find((r) => r[0] === 'WD1');
check('an older update arriving late is ignored', late.skipped === 'older' && row[6] === 'success', JSON.stringify(row));
const again = ctx.mirrorTransaction('WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'success', 'paid', 300, paidAt);
check('the same update twice changes nothing', again.skipped === 'older' && tx.rows.filter((r) => r[0] === 'WD1').length === 1);
ctx.mirrorTransaction('WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'sending', 'x', 999, paidAt);
row = tx.rows.find((r) => r[0] === 'WD1');
check('a finished entry is never put back to an open status', row[6] === 'success', row[6]);
check('the row keeps the entry\'s own time, not the arrival time', row[8].getTime() === paidAt, String(row[8]));
ctx.mirrorTransaction('DP1', 'PL0001', 'Somchai', 200, 0, '', 'escalated', 'review', 10, paidAt);
ctx.mirrorTransaction('DP1', 'PL0001', 'Somchai', 200, 200, 'REF1', 'success', 'ok', 20, paidAt);
check('a newer update still applies', tx.rows.find((r) => r[0] === 'DP1')[6] === 'success');

console.log('\nBALANCES');
ctx.adminSetPlayerBalance('Uaaa', 900, 'Somchai', true, 2000);
const old = ctx.adminSetPlayerBalance('Uaaa', 400, 'Somchai', true, 1000);
check('a late older balance does not overwrite the newer one', old.skipped === 'older' && players.rows[1][2] === 900, String(players.rows[1][2]));
ctx.adminSetPlayerBalance('Uaaa', 950, 'Somchai', true, 3000);
check('a newer balance applies', players.rows[1][2] === 950);
ctx.adminSetPlayerBalance('Uaaa', 10, 'Somchai', true);
check('an unversioned call (old Worker) still writes', players.rows[1][2] === 10);

console.log('\nWORKER SIDE');
const q = readFileSync('src/queueHandler.ts', 'utf8');
const idx = readFileSync('src/index.ts', 'utf8');
check('balance copies carry a version', /args: \[lineUserId, bal, name, true, version\]/.test(q));
check('transaction copies carry a version and the entry time', /sheetVersion\(\),\n\s+Number\(\(tx as any\)\.paidAt\) \|\| Number\(tx\.createdAt\)/.test(q));
check('a write counts only on the script\'s success answer, with retries and a failure log',
  /data\?\.success === false \|\| data\?\.ok === false/.test(q) && /const delays = \[0, 2000, 6000\]/.test(q) && /SHEET_SYNC_FAILURES/.test(q));
const sync = idx.slice(idx.indexOf("functionName === 'syncWithSheets'"), idx.indexOf("functionName === 'sendAdminMessageToLine'"));
check('the sheet check never feeds sheet data into the view', /players: kvPlayers,\n\s+transactions: kvTx,/.test(sync) && !/rawMerged|sheetsData\.transactions/.test(sync));

console.log('\nLIVE WORKER: a refused write is retried and logged; the check reports differences');
{
  const outDir = mkdtempSync(join(tmpdir(), 'sheets-mirror-harness-'));
  const bundlePath = join(outDir, 'worker.mjs');
  await build({
    entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'neutral',
    mainFields: ['module', 'main'], conditions: ['worker', 'browser'],
    external: ['cloudflare:workers'], outfile: bundlePath,
    banner: { js: `{ const __s=function(n){return this.get(this.idFromName(n));};
    Object.defineProperty(Object.prototype,'getByName',{value:__s,configurable:true,writable:true,enumerable:false}); }` },
    logLevel: 'error',
  });
  const gasCalls = [];
  const mf = new Miniflare({
    modules: true, scriptPath: bundlePath, modulesRoot: outDir,
    compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: { KV_CACHE: 'sm-cache', KV_ORDERS: 'sm-orders' },
    durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
    bindings: {
      ADMIN_API_KEY: 'k', SESSION_SECRET: 'test_session_secret_0123456789',
      LINE_CHANNEL_SECRET: 'c', LINE_CHANNEL_ACCESS_TOKEN: 't', ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
      GAS_FALLBACK_URL: 'https://script.google.com/macros/s/TEST/exec',
    },
    outboundService: async (req) => {
      const url = new URL(req.url);
      if (url.hostname === 'script.google.com') {
        if (req.method === 'GET') return Response.json({ success: true, data: { players: [{ id: 'PLSTALE', balance: 99999 }] } });
        const body = JSON.parse(await req.text());
        gasCalls.push(body);
        // The script answers, but refuses the write (e.g. sheet protected).
        return Response.json({ success: true, data: { success: false, error: 'sheet is protected' } });
      }
      return new Response('{}');
    },
  });
  const rpc = async (functionName, args = []) => {
    const res = await mf.dispatchFetch('http://localhost/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-key': 'k' },
      body: JSON.stringify({ functionName, args }),
    });
    const j = await res.json();
    return j?.data || j;
  };
  try {
    await rpc('adminSimulatePrivateUserMessage', ['สวัสดี', 'U0123456789abcdef0123456789abcd77']);
    const p = ((await rpc('getDashboardData', []))?.players || []).find((x) => x.lineUserId === 'U0123456789abcdef0123456789abcd77');
    const set = await rpc('adminSetPlayerBalance', [p?.shortId || p?.id, 700, p?.name || '', Number(p?.balance) || 0]);
    check('balance edit itself succeeds (the sheet is only a copy)', set?.success !== false, JSON.stringify(set).slice(0, 200));
    await new Promise((r) => setTimeout(r, 9500));
    const txCalls = gasCalls.filter((b) => b.functionName === 'mirrorTransaction');
    check('a refused sheet write is tried 3 times', txCalls.length === 3, String(txCalls.length));
    check('  each with a version and the entry time', txCalls.every((b) => Number(b.args[8]) > 0 && Number(b.args[9]) > 0));
    const chk = await rpc('syncWithSheets', []);
    check('the failure is in the sheet check', (chk?.sheetCheck?.failedWrites || []).some((f) => /sheet is protected/.test(f.error)), JSON.stringify(chk?.sheetCheck).slice(0, 300));
    check('  the check lists the player whose sheet balance differs', (chk?.sheetCheck?.differences || []).some((d) => d.ledger === 700 && d.sheet === null));
    check('  and the sheet\'s stale player never appears in the view', !(chk?.players || []).some((x) => x.balance === 99999 || x.shortId === 'PLSTALE'));
  } catch (e) {
    fail++; console.error('harness error:', e);
  } finally {
    await mf.dispose();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
