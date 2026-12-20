// Apps Script Players sheet: one row per player, and a Factory Reset that
// forgets the balance versions (audit 19 Dec 2026: H02, M01).
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const check = (name, ok, info = '') => { if (ok) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + info : '')); } };

// The script lock, tracked so the tests can see what runs under it.
const lock = { held: false, log: [] };
function fakeSheet(rows, name = '') {
  return {
    rows,
    getRange(r, c) {
      return { getValue: () => rows[r - 1]?.[c - 1] ?? '', setValue: (v) => { rows[r - 1][c - 1] = v; } };
    },
    getDataRange() { return { getValues: () => rows.map((r) => r.slice()) }; },
    appendRow: (r) => rows.push(r),
    clearContents: () => { lock.log.push(name + ':' + (lock.held ? 'locked' : 'UNLOCKED')); if (lock.onClear) lock.onClear(name); rows.length = 0; },
  };
}
const HEAD = ['ID', 'Name', 'Balance', 'Joined', '', '', '', 'Line'];
const sheets = {
  Players: fakeSheet([HEAD.slice()], 'Players'),
  Transactions: fakeSheet([['Tx']], 'Transactions'),
  Bets: fakeSheet([['Order']], 'Bets'),
  LineChatLogs: fakeSheet([['Time']], 'LineChatLogs'),
};
const props = new Map();
const ctx = {
  SpreadsheetApp: { openById: () => ({ getSheetByName: (n) => sheets[n], insertSheet: (n) => sheets[n] }) },
  // A versioned write that finds the lock taken would wait in Apps Script; here
  // it throws, so a test can tell whether a write could slip in.
  LockService: { getScriptLock: () => ({
    waitLock() { if (lock.held) throw new Error('lock busy'); lock.held = true; },
    releaseLock() { lock.held = false; },
  }) },
  PropertiesService: { getScriptProperties: () => ({
    getProperty: (k) => props.get(k) ?? null,
    setProperty: (k, v) => props.set(k, v),
    deleteProperty: (k) => props.delete(k),
    getProperties: () => Object.fromEntries(props),
  }) },
  console,
};
vm.createContext(ctx);
const src = readFileSync('../google-apps-script/Code.gs', 'utf8');
const grab = (name) => { const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}\\n`)); if (!m) throw new Error('no ' + name); return m[0]; };
vm.runInContext(
  "var SHEET_ID='x';\n" + grab('adminSetPlayerBalance') + grab('sheetFloorRev_') + grab('sheetResetPending_') + grab('resetGoogleSheetsDatabase') +
  "function cleanUserId(u){return String(u||'').trim();}\nfunction getDashboardData(){return {players:[]};}\nfunction pushToLine(){}\nfunction invalidateDashboardCache(){}\n",
  ctx);
const P = sheets.Players.rows;
const rowsFor = (id) => P.filter((r) => r[0] === id || r[7] === id);

console.log('\nONE ROW PER PLAYER (H02)');
ctx.adminSetPlayerBalance('AB123456', 100, 'Legacy', true, 10);
ctx.adminSetPlayerBalance('AB123456', 120, 'Legacy', true, 20);
check('a legacy id updates its own row', rowsFor('AB123456').length === 1 && rowsFor('AB123456')[0][2] === 120, JSON.stringify(P));
check('no PL row invented for a legacy id', rowsFor('PL123456').length === 0);
ctx.adminSetPlayerBalance('PL777777', 50, 'Short', true, 10);
ctx.adminSetPlayerBalance('PL777777', 60, 'Short', true, 20);
check('a PL id updates its own row', rowsFor('PL777777').length === 1 && rowsFor('PL777777')[0][2] === 60);
const U1 = 'U' + '1'.repeat(26) + 'abc123';
ctx.adminSetPlayerBalance(U1, 300, 'Line', true, 10);
ctx.adminSetPlayerBalance(U1, 310, 'Line', true, 20);
check('a LINE id is filed once, under PL + last 6', rowsFor(U1).length === 1 && rowsFor(U1)[0][0] === 'PLABC123' && rowsFor(U1)[0][2] === 310, JSON.stringify(rowsFor(U1)));
// A legacy row with only the PL id and no LINE id is picked up, not
// duplicated, when the Worker says (6th argument, the ledger's short id) that
// this PL id is this LINE user's.
P.push(['PL000AAA', 'Old row', 5, '', '', '', '', '']);
const U2 = 'U' + '2'.repeat(26) + '000aaa';
ctx.adminSetPlayerBalance(U2, 7, 'Old row', true, 10, 'PL000AAA');
check('an existing PL row without a LINE id is reused when the ledger vouches for it', P.filter((r) => r[0] === 'PL000AAA').length === 1 && P.find((r) => r[0] === 'PL000AAA')[2] === 7);
check('  and the LINE id is filled in on that row', P.find((r) => r[0] === 'PL000AAA')[7] === U2);
ctx.adminSetPlayerBalance(U2, 8, 'Old row', true, 20);
check('  later updates find it by the LINE id', rowsFor(U2).length === 1 && rowsFor(U2)[0][2] === 8);

console.log('\nHAND-MADE PLAYER vs LINE USER WITH THE SAME LAST SIX (R32-04)');
P.push(['PL123456', 'Local', 500, '', '', '', '', '']);
const U4 = 'U' + '4'.repeat(26) + '123456';
// The ledger filed this LINE user under a longer id (the short one was taken).
ctx.adminSetPlayerBalance(U4, 70, 'Line four', true, 10, 'PL44123456');
check('the hand-made row keeps its balance', P.find((r) => r[0] === 'PL123456')[2] === 500, JSON.stringify(P.filter((r) => r[0].startsWith('PL') && r[0].endsWith('123456'))));
check('  and gets no LINE id', P.find((r) => r[0] === 'PL123456')[7] === '');
check('  the LINE user gets their own row under the ledger id', rowsFor(U4).length === 1 && rowsFor(U4)[0][0] === 'PL44123456' && rowsFor(U4)[0][2] === 70);
// An older Worker that sends no short id: still never written over Local.
const U5 = 'U' + '5'.repeat(26) + '123456';
ctx.adminSetPlayerBalance(U5, 33, 'Line five', true, 10);
check('without the ledger id a blank-LINE row is not taken either', P.find((r) => r[0] === 'PL123456')[2] === 500 && P.find((r) => r[0] === 'PL123456')[1] === 'Local');
check('  the LINE user is filed under a key nobody else holds', rowsFor(U5).length === 1 && rowsFor(U5)[0][0] !== 'PL123456' && P.filter((r) => r[0] === rowsFor(U5)[0][0]).length === 1, JSON.stringify(rowsFor(U5)));
// The hand-made player's own updates still land on their row.
ctx.adminSetPlayerBalance('PL123456', 450, 'Local', true, 30, 'PL123456');
check('the hand-made player updates its own row', P.find((r) => r[0] === 'PL123456')[2] === 450 && P.filter((r) => r[0] === 'PL123456').length === 1);
// Two LINE ids that end the same must not share a row.
const U3 = 'U' + '3'.repeat(26) + 'abc123';
ctx.adminSetPlayerBalance(U3, 999, 'Other', true, 10);
check('another LINE id with the same last 6 does not overwrite the first', rowsFor(U1)[0][2] === 310 && rowsFor(U3).length === 1 && rowsFor(U3)[0][2] === 999);

console.log('\nFACTORY RESET (M01)');
ctx.adminSetPlayerBalance('PL888888', 400, 'Before', true, 5000);
check('a version is on record before the reset', props.has('BALV_PL888888'));
props.set('LINE_GROUPS', '[]');
ctx.resetGoogleSheetsDatabase();
check('reset clears every BALV_ version', [...props.keys()].every((k) => !k.startsWith('BALV_')), [...props.keys()].join(','));
check('reset keeps other settings', props.get('LINE_GROUPS') === '[]');
const after = ctx.adminSetPlayerBalance('PL888888', 0, 'After', true, 1);
check('a low version after the reset is written, not skipped', after.skipped !== 'older' && rowsFor('PL888888').length === 1 && rowsFor('PL888888')[0][2] === 0, JSON.stringify(after) + ' ' + JSON.stringify(P));

console.log('\nFACTORY RESET WITH A SYNC ARRIVING MID-WAY (R32-05)');
check('every sheet was cleared while the lock was held', lock.log.length === 4 && lock.log.every((l) => l.endsWith(':locked')), lock.log.join(','));
check('the lock is released afterwards', lock.held === false);
// A balance copy that arrives while the reset clears the Players sheet.
lock.log = [];
let midway = null;
lock.onClear = (name) => {
  if (name !== 'Players' || midway) return;
  try { midway = ctx.adminSetPlayerBalance('PL999999', 300, 'Mid', true, 9000); } catch (e) { midway = { blocked: String(e.message) }; }
};
ctx.resetGoogleSheetsDatabase();
lock.onClear = null;
check('a sync during the reset cannot write (it waits for the lock)', midway && midway.blocked === 'lock busy', JSON.stringify(midway));
check('  so it leaves no version behind', !props.has('BALV_PL999999'));
// Retried after the reset, with a low version, it is written.
const retried = ctx.adminSetPlayerBalance('PL999999', 300, 'Mid', true, 1);
check('  and the next copy after the reset is written', retried.skipped !== 'older' && rowsFor('PL999999').length === 1 && rowsFor('PL999999')[0][2] === 300, JSON.stringify(P));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
