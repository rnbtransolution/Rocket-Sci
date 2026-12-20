// Factory Reset generations in the Apps Script mirror (Codex audit Round 33,
// R33-04). Copies from before a reset carry ledger revisions at or below the
// reset's fence and must not bring wiped rows back, however late they arrive.
// Offline: the real Code.gs functions in a VM with fake sheets and properties.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + String(info).slice(0, 300) : '')); }
};

const lock = { held: false };
let failClearOn = null;
function fakeSheet(name, rows) {
  const sheet = {
    rows,
    getRange(r, c, nr = 1, nc = 1) {
      return {
        getValue: () => rows[r - 1]?.[c - 1] ?? '',
        setValue: (v) => { while (rows.length < r) rows.push([]); rows[r - 1][c - 1] = v; },
        getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? '')),
        setValues: (vals) => vals.forEach((row, i) => row.forEach((v, j) => { rows[r - 1 + i][c - 1 + j] = v; })),
      };
    },
    getDataRange() { return { getValues: () => rows.map((r) => r.slice()) }; },
    getLastRow: () => rows.length,
    getMaxColumns: () => 10,
    insertColumnsAfter() {},
    appendRow: (r) => rows.push(r.slice()),
    clearContents: () => {
      if (failClearOn === name) { failClearOn = null; throw new Error('Sheets service error'); }
      rows.length = 0;
    },
  };
  return sheet;
}
const sheets = {
  Players: fakeSheet('Players', [['ID', 'Name', 'Balance', 'Joined', '', '', '', 'Line']]),
  Transactions: fakeSheet('Transactions', [['Tx', 'User', 'Name', 'Req', 'Act', 'Ref', 'Status', 'Reason', 'When', 'Version']]),
  Bets: fakeSheet('Bets', [['Order']]),
  LineChatLogs: fakeSheet('LineChatLogs', [['Time']]),
};
const props = new Map([['LINE_GROUPS', '[]'], ['ADMIN_API_KEY', 'k']]);
const ctx = {
  SpreadsheetApp: { openById: () => ({ getSheetByName: (n) => sheets[n], insertSheet: (n) => sheets[n] }) },
  LockService: { getScriptLock: () => ({
    waitLock() { if (lock.held) throw new Error('lock busy'); lock.held = true; },
    releaseLock() { lock.held = false; },
  }) },
  PropertiesService: { getScriptProperties: () => ({
    getProperty: (k) => props.get(k) ?? null,
    setProperty: (k, v) => props.set(k, String(v)),
    deleteProperty: (k) => props.delete(k),
    getProperties: () => Object.fromEntries(props),
  }) },
  console,
};
vm.createContext(ctx);
const src = readFileSync('../google-apps-script/Code.gs', 'utf8');
const grab = (name) => { const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}\\n`)); return m ? m[0] : ''; };
vm.runInContext(
  "var SHEET_ID='x';\nvar MIRROR_FINAL_STATUSES = ['success', 'rejected', 'cancelled', 'refunded'];\n" +
  grab('sheetFloorRev_') + grab('sheetResetPending_') + grab('adminSetPlayerBalance') + grab('mirrorTransaction') + grab('resetGoogleSheetsDatabase') +
  "function cleanUserId(u){return String(u||'').trim();}\nfunction getDashboardData(){return {players:[]};}\nfunction pushToLine(){}\nfunction invalidateDashboardCache(){}\n",
  ctx);

const P = sheets.Players.rows;
const T = sheets.Transactions.rows;
const row = (id) => P.find((r) => r[0] === id || r[7] === id);
const txRow = (id) => T.find((r) => r[0] === id);
const U = 'U' + 'a'.repeat(26) + '650650';
// The Worker's copy: id, balance, name, suppressPush, version (ledger revision), short id.
// Ledger revisions are the Worker's clock in microseconds (about 1.8e15);
// the mirror ignores a smaller number as a fence (it may be a PIN). Versions
// below are written as small offsets from R, the size real ones have.
const R = 1_800_000_000_000_000;
const bal = (b, v, id = U, short = 'PL650650') => ctx.adminSetPlayerBalance(id, b, 'Old', true, v ? R + v : 0, short);
const tx = (id, v, amt = 100) => ctx.mirrorTransaction(id, 'PL650650', 'Old', amt, amt, 'ADMIN_ADJUST', 'success', 'adj', v ? R + v : 0, 1);
const reset = (n) => ctx.resetGoogleSheetsDatabase(n === undefined ? undefined : R + n);
const floorIs = (n) => props.get('SHEET_FLOOR_REV') === String(R + n);

console.log('\nBEFORE THE FIRST RESET (unchanged behaviour)');
bal(650, 1000);
check('a versioned copy writes the row', row(U)?.[2] === 650);
ctx.adminSetPlayerBalance(U, 640, 'Old', true, 0, 'PL650650');
check('an unversioned copy (older Worker) still writes, as before', row(U)?.[2] === 640);
tx('ADJ-1', 1000);
check('an entry is mirrored', txRow('ADJ-1')?.[4] === 100);

console.log('\nRESET 1 (fence 2000) AND LATE COPIES FROM BEFORE IT');
check('the reset runs', reset(2000) !== undefined);
check('  the fence is recorded', floorIs(2000));
check('  other settings kept', props.get('LINE_GROUPS') === '[]' && props.get('ADMIN_API_KEY') === 'k');
check('  sheets cleared', P.length === 1 && T.length === 1);
const late = bal(650, 1500);
check("Codex's case: a delayed pre-reset copy (650) does not bring the player back", !row(U) && late.skipped === 'previous_period', JSON.stringify(late));
check('a pre-reset copy at exactly the fence is refused', bal(650, 2000).skipped === 'previous_period' && !row(U));
check('a retried pre-reset entry is refused', tx('ADJ-1', 1000).skipped === 'previous_period' && !txRow('ADJ-1'));
const legacy = ctx.adminSetPlayerBalance(U, 650, 'Old', true, 0, 'PL650650');
check('an unversioned copy after a fenced reset is refused', legacy.skipped === 'unversioned_after_reset' && !row(U), JSON.stringify(legacy));
check('an unversioned entry after a fenced reset is refused', tx('ADJ-0', 0).skipped === 'previous_period' && !txRow('ADJ-0'));
const staff = ctx.adminSetPlayerBalance('PL777001', 5, 'Staff', false, 0);
check('a direct edit made in the sheet tool itself is not blocked', row('PL777001')?.[2] === 5, JSON.stringify(staff));

console.log('\nNEW GENERATION, SAME IDS');
bal(0, 2001, U, 'PL650650');
check('the same player id comes back with a post-reset revision', row(U)?.[2] === 0);
tx('ADJ-2', 2002, 30);
check('a post-reset entry is written', txRow('ADJ-2')?.[4] === 30);
check('  an older version of it is ignored as before', tx('ADJ-2', 2001, 999).skipped === 'older' && txRow('ADJ-2')[4] === 30);

console.log('\nSYNC DURING A RESET');
let midway = null;
const realClear = sheets.Players.clearContents;
sheets.Players.clearContents = () => { try { midway = bal(999, 2500); } catch (e) { midway = { blocked: e.message }; } realClear(); };
reset(3000);
sheets.Players.clearContents = realClear;
check('a copy arriving mid-reset cannot write (lock held)', midway?.blocked === 'lock busy', JSON.stringify(midway));
check('  and on its retry it is below the new fence', bal(999, 2500).skipped === 'previous_period' && !row(U));

console.log('\nMULTIPLE RESETS');
check('fence moved to 3000', floorIs(3000));
check('copies from generations 1 and 2 are both refused', bal(1, 1500).skipped === 'previous_period' && bal(2, 2600).skipped === 'previous_period');
reset(2500);
check('a reset with a lower fence never lowers it', floorIs(3000));
reset();
check('a reset with no fence (older Worker) keeps the fence', floorIs(3000));

console.log('\nA RESET THAT FAILS PART-WAY, THEN RUNS AGAIN');
bal(70, 3100);
tx('ADJ-3', 3101, 70);
failClearOn = 'Transactions';
let threw = false;
try { reset(4000); } catch (_) { threw = true; }
check('the failure is reported', threw);
check('  the lock is released', lock.held === false);
check('  the fence is already in place', floorIs(4000));
check('  a late copy from before it is refused meanwhile', bal(70, 3200).skipped === 'previous_period');
check('  the half-cleared sheet still holds the old entry', Boolean(txRow('ADJ-3')));
reset(4000);
check('running it again finishes the clear', !txRow('ADJ-3') && !row(U) && P.length === 1);
check('  and new copies are written', bal(5, 4001).ok === true && row(U)?.[2] === 5);

console.log('\nR34-05 · A STALE, REPEATED OR UNDATED RESET NEVER CLEARS THE NEW PERIOD');
// State here: the reset at 4000 finished and U has a row at 4001.
tx('ADJ-9', 4002, 9);
const rowsNow = () => [P.length, T.length];
const kept = JSON.stringify(rowsNow());
const old = reset(3000);
check('a replayed older reset (3000 < 4000) is refused', old?.skipped === 'stale_reset' && JSON.stringify(rowsNow()) === kept, JSON.stringify([old, rowsNow()]));
const again = reset(4000);
check('the same reset sent again is answered without clearing', again?.alreadyDone === true && JSON.stringify(rowsNow()) === kept && Boolean(txRow('ADJ-9')), JSON.stringify([again, rowsNow()]));
const pin = ctx.resetGoogleSheetsDatabase('5839');
check('a call with the Danger PIN (console fallback) is not taken as a fence and clears nothing', pin?.skipped === 'fence_required' && floorIs(4000) && JSON.stringify(rowsNow()) === kept, JSON.stringify([pin, props.get('SHEET_FLOOR_REV')]));
const none = ctx.resetGoogleSheetsDatabase();
check('an undated reset after a fenced one is refused', none?.skipped === 'fence_required' && JSON.stringify(rowsNow()) === kept);

failClearOn = 'Transactions';
try { reset(5000); } catch (_) { /* reported */ }
check('a reset stopped part-way leaves the floor at its fence', floorIs(5000));
const during = bal(9, 5001);
check('  a new-period copy meanwhile is refused as a failure (the Worker logs it to re-send)', during.ok === false && during.error === 'reset_in_progress', JSON.stringify(during));
const duringTx = tx('ADJ-10', 5002, 10);
check('  a new-period entry meanwhile too', duringTx.success === false && !txRow('ADJ-10'), JSON.stringify(duringTx));
reset(5000);
check('  rerunning the same reset finishes it', props.get('SHEET_RESET_DONE') === String(R + 5000) && !txRow('ADJ-9'));
check('  and the re-sent copies are written after it', bal(9, 5001).ok === true && row(U)?.[2] === 9 && tx('ADJ-10', 5002, 10).success === true && Boolean(txRow('ADJ-10')));

{
  // Before any fenced reset (as today): an undated reset still works as before
  // and a PIN does not become a floor.
  const saved = [props.get('SHEET_FLOOR_REV'), props.get('SHEET_RESET_DONE')];
  props.delete('SHEET_FLOOR_REV'); props.delete('SHEET_RESET_DONE');
  ctx.resetGoogleSheetsDatabase('5839');
  check('with no floor yet, a PIN-only reset clears as before and sets no floor', P.length === 1 && !props.has('SHEET_FLOOR_REV'));
  props.set('SHEET_FLOOR_REV', saved[0]); props.set('SHEET_RESET_DONE', saved[1]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
