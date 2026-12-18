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
check('last-4-only mask with our tail', receiverMatches('xxxx1075', ours));
check('fewer than 4 digits shown refused', !receiverMatches('xxx-x-xx107-x', ours));
check('empty receiver refused', !receiverMatches('', ours));
check('nothing configured refused', !receiverMatches('xxx-x-x0107-x', ''));
check('second account', receiverMatches('xxx-x-x7406-x', '309-0-07406-7'));

console.log('\nC1 — SUCCESS CODES AND REFERENCE');
check('only 200000 / 200200 count as success', /SLIP_OK_CODES = new Set\(\['200000', '200200'\]\)/.test(scanner)
  && /const isSuccess = SLIP_OK_CODES\.has\(String\(payload\?\.code \?\? ''\)\) && Boolean\(data\)/.test(scanner));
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

console.log('\nH4 — NO DASHBOARD ON DISK');
const app = readFileSync('../App.jsx', 'utf8');
check('dashboard never written to localStorage', !/localStorage\.setItem\('rocket_sci_dashboard_cache'/.test(app));
check('old copy removed on load and on logout', (app.match(/localStorage\.removeItem\('rocket_sci_dashboard_cache'\)/g) || []).length >= 2);
check('logout clears players and transactions in memory',
  /clearAdminSession\(\);\n\s+setPlayers\(INITIAL_PLAYERS\);\n\s+setTransactions\(\[\]\);/.test(app));
check('late poll after logout is ignored', /if \(!playerUserId && !getAdminSession\(\)\) return;/.test(app));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
