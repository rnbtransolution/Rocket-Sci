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
  grab('mirrorTransaction') + grab('sheetFloorRev_') + grab('sheetResetPending_') + grab('adminSetPlayerBalance') + grab('reconciliationSnapshot') + grab('executeAdminAction') +
  "function cleanUserId(u){return String(u||'').trim();}\nfunction getDashboardData(){return {players:[]};}\nfunction pushToLine(){}\n" +
  "function invalidateDashboardCache(){}\nfunction getAdminApiKey_(){return 'K';}\nfunction getScriptSecret_(){return '';}\n",
  ctx);

// Every call goes through executeAdminAction, the way doPost runs it, so an
// argument the dispatcher drops is caught here.
const viaPost = (fn, ...args) => ctx.executeAdminAction(fn, args, 'K');

console.log('\nTRANSACTIONS');
const paidAt = Date.UTC(2026, 11, 17, 16, 30); // 23:30 Bangkok, 17 Dec
viaPost('mirrorTransaction', 'WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'success', 'paid', 300, paidAt);
const late = viaPost('mirrorTransaction', 'WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'reserved', 'reserved', 100, paidAt - 3600e3);
let row = tx.rows.find((r) => r[0] === 'WD1');
check('an older update arriving late is ignored', late.skipped === 'older' && row[6] === 'success', JSON.stringify(row));
const again = viaPost('mirrorTransaction', 'WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'success', 'paid', 300, paidAt);
check('the same update twice changes nothing', again.skipped === 'older' && tx.rows.filter((r) => r[0] === 'WD1').length === 1);
viaPost('mirrorTransaction', 'WD1', 'PL0001', 'Somchai', 500, 500, 'ADMIN_PAYOUT', 'sending', 'x', 999, paidAt);
row = tx.rows.find((r) => r[0] === 'WD1');
check('a finished entry is never put back to an open status', row[6] === 'success', row[6]);
check('the row keeps the entry\'s own time, not the arrival time', row[8].getTime() === paidAt, String(row[8]));
viaPost('mirrorTransaction', 'DP1', 'PL0001', 'Somchai', 200, 0, '', 'escalated', 'review', 10, paidAt);
viaPost('mirrorTransaction', 'DP1', 'PL0001', 'Somchai', 200, 200, 'REF1', 'success', 'ok', 20, paidAt);
check('a newer update still applies', tx.rows.find((r) => r[0] === 'DP1')[6] === 'success');

console.log('\nBALANCES');
viaPost('adminSetPlayerBalance', 'Uaaa', 900, 'Somchai', true, 2000);
const old = viaPost('adminSetPlayerBalance', 'Uaaa', 400, 'Somchai', true, 1000);
check('a late older balance does not overwrite the newer one', old.skipped === 'older' && players.rows[1][2] === 900, String(players.rows[1][2]));
viaPost('adminSetPlayerBalance', 'Uaaa', 950, 'Somchai', true, 3000);
check('a newer balance applies', players.rows[1][2] === 950);
viaPost('adminSetPlayerBalance', 'Uaaa', 10, 'Somchai', true);
check('an unversioned call (old Worker) still writes', players.rows[1][2] === 10);

console.log('\nSHEET CHECK READ');
const snap = viaPost('reconciliationSnapshot');
check('the snapshot is a verified read of every player row', snap?.verified === true && snap.players.length === 1 && snap.players[0].balance === 10, JSON.stringify(snap));
check('  and needs the admin key', ctx.executeAdminAction('reconciliationSnapshot', [], 'wrong')?.success === false);

console.log('\nWORKER SIDE');
const q = readFileSync('src/queueHandler.ts', 'utf8');
const idx = readFileSync('src/index.ts', 'utf8');
// Since R32-04 the ledger's short id follows the version.
check('balance copies carry a version', /args: \[lineUserId, bal, name, true, version, shortId\]/.test(q));
check('transaction copies carry the ledger revision and the entry time', /sheetVersionOf\(tx as any\),\n\s+Number\(\(tx as any\)\.paidAt\) \|\| Number\(tx\.createdAt\)/.test(q));
check('versions come from the ledger revision, not the send time', /return Number\(v\?\._rev\) \|\| Number\(v\?\.rev\) \|\| 1;/.test(q) && !/sheetVersion\(\)/.test(q));
check('a write counts only on the script\'s success answer, with retries and a failure log',
  /data\?\.success === false \|\| data\?\.ok === false/.test(q) && /const delays = \[0, 2000, 6000\]/.test(q) && /SHEET_SYNC_FAILURES/.test(q));
const syncAt = idx.indexOf("functionName === 'syncWithSheets'");
const sync = idx.slice(syncAt, idx.indexOf("functionName === 'sendAdminMessageToLine'", syncAt));
check('the sheet check never feeds sheet data into the view', /players: kvPlayers,\n\s+transactions: \(kvTx as any\[\]\)\.map\(maskPayoutTx\),/.test(sync) && !/rawMerged|sheetsData\.transactions/.test(sync));
check('  and reads the sheet by authenticated POST, not the public GET', /functionName: 'reconciliationSnapshot'/.test(sync) && !/action=getDashboardData/.test(sync));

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
  let snapMode = 'ok';
  let sheetRows = [];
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
        // The public GET is redacted, as the real script does without a key.
        if (req.method === 'GET') return Response.json({ success: true, data: { players: [] } });
        const body = JSON.parse(await req.text());
        gasCalls.push(body);
        if (body.functionName === 'reconciliationSnapshot') {
          if (snapMode === 'old') return Response.json({ success: true, data: { success: false, error: 'Unknown function' } });
          return Response.json({ success: true, data: { success: true, verified: true, players: sheetRows } });
        }
        // The script answers, but refuses the write (e.g. sheet protected).
        return Response.json({ success: true, data: { success: false, error: 'sheet is protected' } });
      }
      return new Response('{}');
    },
  });
  const rpc = async (functionName, args = []) => {
    args = await shownAccount(functionName, args || [], rpc);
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
    const pl = (await rpc('getDashboardData', []))?.players.find((x) => x.lineUserId === 'U0123456789abcdef0123456789abcd77');
    sheetRows = [{ id: pl.shortId, lineUserId: pl.lineUserId, balance: 650 }, { id: 'PLSTALE', lineUserId: '', balance: 99999 }];
    let chk = await rpc('syncWithSheets', []);
    check('the failure is in the sheet check', (chk?.sheetCheck?.failedWrites || []).some((f) => /sheet is protected/.test(f.error)), JSON.stringify(chk?.sheetCheck).slice(0, 300));
    check('  a real difference is listed with both figures', chk?.sheetCheck?.verified === true && (chk.sheetCheck.differences || []).some((d) => d.ledger === 700 && d.sheet === 650), JSON.stringify(chk?.sheetCheck?.differences));
    check('  a sheet-only row is listed', (chk?.sheetCheck?.sheetOnly || []).some((r) => r.id === 'PLSTALE'), JSON.stringify(chk?.sheetCheck?.sheetOnly));
    check('  and the sheet\'s rows never appear in the view', !(chk?.players || []).some((x) => x.balance === 99999 || x.shortId === 'PLSTALE' || x.balance === 650));
    sheetRows = [{ id: pl.shortId, lineUserId: pl.lineUserId, balance: 700 }];
    chk = await rpc('syncWithSheets', []);
    check('matching sheet → no differences', chk?.sheetCheck?.verified === true && chk.sheetCheck.differences.length === 0 && chk.sheetCheck.sheetOnly.length === 0, JSON.stringify(chk?.sheetCheck));
    snapMode = 'old';
    chk = await rpc('syncWithSheets', []);
    check('an unverified answer (old script) is reported as such, not as "everything missing"',
      chk?.sheetCheck?.verified === false && chk.sheetCheck.differences.length === 0 && /Unknown function|verified/.test(chk.sheetCheck.error || ''), JSON.stringify(chk?.sheetCheck));
  } catch (e) {
    fail++; console.error('harness error:', e);
  } finally {
    await mf.dispose();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Every caller sends the account it was looking at (Round 50, R46-04 rest),
// as the console does from its player list. A call here that leaves it out
// acts like a console that has just loaded the list; a call that sends one,
// old or current, is passed on unchanged.
async function shownAccount(functionName, args, send) {
  const at = { adminSetPlayerBalance: 4, adminSetPlayerBank: 4, adminUpdatePlayerName: 2, adminDeletePlayer: 1 }[functionName];
  if (at === undefined || args.length > at) return args;
  const r = await send('getDashboardData', []);
  const d = [r, r?.body, r?.data, r?.body?.data, r?.data?.data].find((x) => x && Array.isArray(x.players)) || {};
  const p = [...(d.players || []), ...(d.playersHeld || [])].find((x) => x && [x.id, x.shortId, x.lineUserId].includes(args[0]));
  const out = [...args];
  while (out.length < at) out.push(undefined);
  out[at] = { accountId: p?.accountId || '', registeredAt: p?.registeredAt || 0 };
  return out;
}
