/**
 * Regression harness for the 18 Dec 2026 audit fixes that are plain logic
 * (the money flows themselves are covered by slip-retry, correction-payout,
 * concurrency-burst and board-bank-flag harnesses).
 *
 *  C1  the slip's receiver must be one of our deposit accounts; only
 *      Slip2Go's success codes count; the bank's transRef is required.
 *  M1  amounts with two decimals are accepted without float error.
 *  H4  the console no longer keeps the dashboard in localStorage.
 *
 * Usage:  node money-audit-harness.mjs
 */
import ts from 'typescript';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const scanner = readFileSync('src/slipScanner.ts', 'utf8');
const fnSrc = scanner.match(/export function receiverMatches[\s\S]*?\n}\n/);
if (!fnSrc) { console.error('  FAIL  receiverMatches not found'); process.exit(1); }
const receiverMatches = eval('(' + ts.transpileModule(fnSrc[0].replace('export ', ''), {}).outputText.trim().replace(/;$/, '') + ')');

console.log('C1 — RECEIVER MATCH');
const ours = '179-3-00107-5';
check('KBank mask with our digits', receiverMatches('xxx-x-x0107-x', ours));
check('upper-case X mask', receiverMatches('XXX-X-X0107-X', ours));
check('different digits refused', !receiverMatches('xxx-x-x9999-x', ours));
check('right digits, wrong position refused', !receiverMatches('xxx-x-0107x-x', ours));
check('mask of another width is not guessed at (last 4 only)', !receiverMatches('xxxx1075', ours));
check('digit runs found "somewhere" no longer count', !receiverMatches('x0107xxx', ours));
check('fewer than 4 digits shown refused', !receiverMatches('xxx-x-xx107-x', ours));
check('empty receiver refused', !receiverMatches('', ours));
check('nothing configured refused', !receiverMatches('xxx-x-x0107-x', ''));
check('second account', receiverMatches('xxx-x-x7406-x', '309-0-07406-7'));

const bankSrc = scanner.match(/const RECEIVER_BANKS[\s\S]*?\n\];/);
check('KBank and Krungthai have Slip2Go codes 01004 / 01006 and bank ids 004 / 006',
  bankSrc && /กสิกร[^\n]*'01004'[^\n]*'004'/.test(bankSrc[0]) && /กรุงไทย[^\n]*'01006'[^\n]*'006'/.test(bankSrc[0]));
check('the scan sends checkReceiver to Slip2Go', /checkCondition \? \{ checkCondition \} : \{\}/.test(scanner));
check('auto credit needs the provider\'s 200200 for the condition', /if \(code !== '200200'\)/.test(scanner));
check('and the slip\'s own bank id must match', /a\.bankId === receiver\.bankId && receiverMatches/.test(scanner));

console.log('\nC1 — SUCCESS CODES AND REFERENCE');
check('only 200000 / 200200 count as success', /SLIP_OK_CODES = new Set\(\['200000', '200200'\]\)/.test(scanner)
  && /const isSuccess = SLIP_OK_CODES\.has\(code\) && Boolean\(data\)/.test(scanner));
check('referenceId is no longer accepted as the bank reference', !/referenceId \|\|/.test(scanner) && /data\?\.transRef \|\| asRecord\(data\?\.rawSlip\)\?\.transRef/.test(scanner));
check('missing or unreadable time is held', /has no readable transfer time/.test(scanner));
check('future time is held', /is in the future/.test(scanner));

console.log('\nM1 — TWO DECIMALS');
const idx = readFileSync('src/index.ts', 'utf8');
check('approval compares cents with a tolerance', /const twoDp = \(n: number\) => Math\.abs\(Math\.round\(n \* 100\) - n \* 100\) < 1e-6;/.test(idx));
const twoDp = (n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
check('1.15 accepted', twoDp(1.15));
check('0.25 accepted', twoDp(0.25));
check('1.155 refused', !twoDp(1.155));
check('payout sheet keeps a 0.25 balance', /Math\.abs\(Number\(p\.balance\) \|\| 0\) >= 0\.01/.test(idx));

console.log('\nH4 — NO DASHBOARD ON DISK, NO CROSS-SESSION DATA');
const app = readFileSync('../App.jsx', 'utf8');
check('dashboard never written to localStorage', !/localStorage\.setItem\('rocket_sci_dashboard_cache'/.test(app));
check('old copy removed on load and on logout', (app.match(/localStorage\.removeItem\('rocket_sci_dashboard_cache'\)/g) || []).length >= 2);
check('every session end (logout, expiry, 401) wipes the private lists', /wipePrivateState\(\);\n\s+\};/.test(app) && /setWipePrivateState\(\(\) => \{\n\s+setPlayers\(INITIAL_PLAYERS\);/.test(app));
check('a poll answered under another session is dropped', /if \(cancelled \|\| getAdminSession\(\) !== session\) return 'unchanged';/.test(app));
check('force refresh checks the session too', /if \(d && getAdminSession\(\) !== sessionAtStart\) return;/.test(app));

console.log('\nC2 — ONE TRANSFER IDENTITY');
const refSrc = readFileSync('src/slipRef.ts', 'utf8');
const refMod = await import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(refSrc, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText).toString('base64'));
const keys = (r) => refMod.slipClaims(r, {}).map((c) => c.key);
check('exact + alias claims', JSON.stringify(keys(' 0150ATF-99 ')) === JSON.stringify(['SLIP:0150ATF-99', 'SLIP_ALIAS:0150ATF99']));
check('case/dash variants share the alias', keys('0150atf99')[1] === keys('0150-ATF-99')[1]);
const sites = ['src/index.ts', 'src/queueHandler.ts'].map((f) => readFileSync(f, 'utf8')).join('\n');
check('no credit path claims SLIP: on its own any more', !/key: `SLIP:\$\{/.test(sites) && (sites.match(/slipClaims\(/g) || []).length >= 4);

console.log('\nREPORTS');
const fin = readFileSync('../useFinanceReport.js', 'utf8');
check('one effective time: paidAt, else createdAt', /export const txTime = tx => Number\(tx\.paidAt\) \|\| Number\(tx\.createdAt\) \|\| 0;/.test(fin));
check('PDF sorts by the same time', /sort\(\(a, b\) => txTime\(a\) - txTime\(b\)\)/.test(readFileSync('../financePdf.js', 'utf8')));
// Shared by App.jsx and SlipReviewModal.jsx since audit M03 (19 Dec 2026).
const { isWithdrawalTx } = await import('../slipRefs.js');
check('App and the slip window use the one shared rule',
  /import \{[^}]*isWithdrawalTx[^}]*\} from '\.\/slipRefs\.js'/.test(app) &&
  /isWithdrawalTx\(tx\)/.test(readFileSync('../SlipReviewModal.jsx', 'utf8')) && !/const isWithdrawalTx/.test(app));
check('a typed deposit whose reference contains "WD" stays a deposit', isWithdrawalTx({ type: 'deposit', slipRef: 'ABCWD123' }) === false);
check('a payout is money out', isWithdrawalTx({ type: 'withdraw', slipRef: 'ADMIN_PAYOUT' }) === true);
check('legacy untyped WD row still money out', isWithdrawalTx({ id: 'WD123' }) === true);

console.log('\nFINANCE PDF (R6-2)');
const pdf = await import('../financePdf.js');
const isWd = (t) => t.type === 'withdraw';
const paidRow = { id: 'POx', type: 'withdraw', slipRef: 'ADMIN_PAYOUT', receiptRef: 'KB-778899', status: 'success', requestedAmount: 500, actualAmount: 500, createdAt: Date.now(), paidAt: Date.now(), playerName: 'A', playerId: 'PL1' };
const fullCov = { source: 'ledger', complete: true, missing: 0, coverageFrom: '2026-12-01' };
const base = { rows: [paidRow], from: '2026-12-18', to: '2026-12-18', fees: 10, days: [], partial: false, historyOk: true, isWithdrawal: isWd, coverage: fullCov };
const htmlOk = pdf.financeReportHtml(base);
check('a complete report has no draft banner', !/ฉบับไม่สมบูรณ์/.test(htmlOk));
check('a payout row prints its bank receipt, not "ADMIN_PAYOUT"', /KB-778899/.test(htmlOk) && !/>ADMIN_PAYOUT</.test(htmlOk));
check('failed fee history → draft banner', /ฉบับไม่สมบูรณ์/.test(pdf.financeReportHtml({ ...base, historyOk: false })));
check('partial fee history → draft banner', /ฉบับไม่สมบูรณ์/.test(pdf.financeReportHtml({ ...base, partial: true })));
check('an open payout in the period → draft banner', /ฉบับไม่สมบูรณ์/.test(pdf.financeReportHtml({ ...base, rows: [paidRow, { ...paidRow, id: 'POy', status: 'sending' }] })));
check('incomplete coverage → draft banner', /ฉบับไม่สมบูรณ์/.test(pdf.financeReportHtml({ ...base, coverage: { ...fullCov, complete: false } })));

console.log('\nFACTORY RESET IN THE CONSOLE (R6-1 A)');
{
  const i = app.indexOf("runBackendFunction('resetGoogleSheetsDatabase'");
  const block = app.slice(i, i + 3000);
  const refuse = block.indexOf("if (!data || data.success !== true)");
  const okToast = block.indexOf("ล้างระเบียนข้อมูลระบบ (Factory Reset) สำเร็จแล้ว");
  const clear = block.indexOf('setInFlightRounds([])');
  check('success is shown only after an explicit success, and the screen is not cleared before it',
    refuse > 0 && refuse < clear && refuse < okToast && /return;\n\s+\}\n\s+if \(data\.players\)/.test(block));
  check('a refusal lists the open entries and reloads from the server', /data\.openEntries/.test(block) && /await forceSyncFreshData\(\);\n\s+return;/.test(block));
}

console.log('\nBUNDLER');
const bundler = readFileSync('../bundle_gas.py', 'utf8');
check('assets taken from the built page, extra chunks refused', /js_refs = re\.findall/.test(bundler) && /chunks cannot be inlined/.test(bundler) && !/js_files\[0\]/.test(bundler));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
