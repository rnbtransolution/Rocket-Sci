/**
 * The console's bank list (bankList.js) against the Worker's own rules:
 * the name a pick saves must be the name the Worker uses, "autoSlip" must match
 * RECEIVER_BANKS, and hand-typed names must never get the wrong bank's logo.
 *
 * Usage:  node bank-picker-harness.mjs
 */
import { readFileSync, existsSync } from 'node:fs';
import { BANK_LIST, matchBank } from '../bankList.js';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};
const id = (v) => matchBank(v)?.id ?? null;

const queue = readFileSync('src/queueHandler.ts', 'utf8');
const aliasBlock = queue.slice(queue.indexOf('const BANK_ALIASES'), queue.indexOf('};', queue.indexOf('const BANK_ALIASES')));
const aliases = [...aliasBlock.matchAll(/'([^']+)': '([^']+)'/g)].map(m => [m[1], m[2]]).filter(([, to]) => to !== 'พร้อมเพย์');
check('Worker aliases were read', aliases.length > 30, String(aliases.length));
const wrong = aliases.filter(([typed, saved]) => matchBank(typed)?.name !== saved || matchBank(saved)?.name !== saved);
check('every name the Worker accepts gets the same bank, under the same saved name', wrong.length === 0, JSON.stringify(wrong));

const scanner = readFileSync('src/slipScanner.ts', 'utf8');
const block = scanner.slice(scanner.indexOf('const RECEIVER_BANKS'), scanner.indexOf('];', scanner.indexOf('const RECEIVER_BANKS')));
const auto = [...block.matchAll(/match: \/(.+?)\/i, accountType: '(\d+)'/g)].map(m => ({ re: new RegExp(m[1], 'i'), type: m[2] }));
check('Worker receiver banks were read', auto.length > 0, String(auto.length));
const badAuto = BANK_LIST.filter(b => Boolean(b.autoSlip) !== auto.some(a => a.re.test(b.name)));
check('autoSlip matches RECEIVER_BANKS for every saved name', badAuto.length === 0, badAuto.map(b => b.id).join());
check('as many autoSlip banks as RECEIVER_BANKS', BANK_LIST.filter(b => b.autoSlip).length === auto.length);
check('no saved name fits two receiver banks', BANK_LIST.every(b => auto.filter(a => a.re.test(b.name)).length < 2));

const own = BANK_LIST.filter(b => id(b.name) !== b.id || id(b.code) !== b.id || id(`ธนาคาร${b.name}`) !== b.id || b.aliases.some(a => id(a) !== b.id));
check('every name, code and alias finds its own bank only', own.length === 0, own.map(b => b.id).join());
check('ids are unique', new Set(BANK_LIST.map(b => b.id)).size === BANK_LIST.length);
check('every bank has a logo file unless marked noLogo', BANK_LIST.every(b => (existsSync(`../bank-logos/${b.id}.svg`) || existsSync(`../bank-logos/${b.id}.webp`)) === !b.noLogo));

for (const [typed, want] of [
  ['ธนาคารกรุงไทย', 'ktb'], ['SCB (ไทยพาณิชย์)', 'scb'], ['ธนาคาร กสิกรไทย จำกัด (มหาชน)', 'kbank'], ['ธ.กสิกรไทย', 'kbank'],
  ['K-Bank', 'kbank'], ['TMB', 'ttb'], ['LH', 'lhb'], ['TCD', 'tcrb'], ['ธ.ก.ส.', 'baac'], ['ธอส.', 'ghb'], ['Bangkok Bank', 'bbl'],
  ['กรุงเทพ / กรุงไทย', null], ['พร้อมเพย์', null], ['ไทย', null], ['ก', null], ['-', null], ['', null], [undefined, null],
]) check(`"${typed}" → ${want ?? 'no logo'}`, id(typed) === want, String(id(typed)));

console.log(`\nRESULT\n  ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
