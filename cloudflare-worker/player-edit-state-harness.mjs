// Admin Console player list after an edit (Codex audit Round 33, R33-06).
// Tests the update the edit dialog applies (playerEdit.js), which App.jsx
// uses for its setPlayers call. No browser: the React state change is the
// pure function below; a guard checks App.jsx still goes through it.
import { readFileSync } from 'node:fs';
import { applyPlayerEdit, editedBalance } from '../playerEdit.js';

let pass = 0, fail = 0;
const check = (name, ok, info = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (info ? ' — ' + info : '')); }
};

const list = () => [
  { id: 'PL600001', name: 'New', balance: 0, bankName: 'KBank' },   // admin B already renamed GHOST → New
  { id: 'PL600002', name: 'Other', balance: 50 },
];

console.log('\nBALANCE-ONLY EDIT FROM A STALE FORM');
// Admin A opened the form while the name was GHOST and changes only the credit.
const a = applyPlayerEdit(list(), 'PL600001', { name: undefined, balance: 100 });
check('the newer name stays', a[0].name === 'New', a[0].name);
check('the balance is the stored one', a[0].balance === 100);
check('other fields are kept', a[0].bankName === 'KBank');
check('other players untouched', a[1].name === 'Other' && a[1].balance === 50);

console.log('\nNAME EDIT');
const b = applyPlayerEdit(list(), 'PL600001', { name: 'Renamed' });
check('a saved rename is shown', b[0].name === 'Renamed' && b[0].balance === 0);

console.log('\nLEDGER ROUNDING');
const c = applyPlayerEdit(list(), 'PL600001', { balance: 7.78 });
check('the ledger figure is kept as returned', c[0].balance === 7.78);

console.log('\nNOTHING SAVED');
const before = list();
check('no saved field: the list is returned as it was', applyPlayerEdit(before, 'PL600001', {}) === before);
check('an unparseable balance is not written', applyPlayerEdit(list(), 'PL600001', { balance: 'x' })[0].balance === 0);
check('an empty name is not written', applyPlayerEdit(list(), 'PL600001', { name: '' })[0].name === 'New');

console.log('\nAPP.JSX USES IT');
const app = readFileSync('../App.jsx', 'utf8');
check('App.jsx imports applyPlayerEdit', /import \{[^}]*\bapplyPlayerEdit\b[^}]*\} from '\.\/playerEdit\.js'/.test(app));
check('the edit dialog no longer writes the form name into the list on every save',
  !/pl\.id === p\.id \? \{ \.\.\.pl, name: playerEditForm\.name\.trim\(\)/.test(app));

console.log('\nFIGURES AFTER A CREDIT EDIT (R34-08)');
const normal = editedBalance({ success: true, balance: 7.78, before: 0 });
check('a normal answer: the ledger figure, for the toast and the list', normal.setTo === 7.78 && normal.listBalance === 7.78 && normal.current === null);
const late = editedBalance({ success: true, confirmedLate: true, balance: 100, currentBalance: 150 });
check('late, with another move since: the edit set 100, the list shows 150', late.setTo === 100 && late.current === 150 && late.listBalance === 150, JSON.stringify(late));
const unread = editedBalance({ success: true, confirmedLate: true, balance: null, currentBalance: null });
check('late with nothing readable: no figure at all (the list reloads instead)', unread.setTo === null && unread.listBalance === null, JSON.stringify(unread));
check('null is not read as 0', editedBalance({ balance: null }).setTo === null);
check('the typed amount is never used: no answer, no figure', editedBalance(undefined).listBalance === null);
check('App.jsx takes its figures from editedBalance', /editedBalance\(lastData\)/.test(app) && !/storedBalance/.test(app));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
