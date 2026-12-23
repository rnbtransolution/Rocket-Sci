/**
 * The console's bank list (bankList.js) against the Worker's own rules:
 * the name a pick saves must be the name the Worker uses, "autoSlip" must match
 * RECEIVER_BANKS, and hand-typed names must never get the wrong bank's logo.
 *
 * Usage:  node bank-picker-harness.mjs
 */
import { readFileSync, existsSync } from 'node:fs';
import { BANK_LIST, matchBank, accountProblem, groupAccount } from '../bankList.js';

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
check('all 29 Slip2Go receiving banks, each code once', auto.length === 29 && new Set(auto.map(a => a.type)).size === 29, String(auto.length));
const ids = [...block.matchAll(/accountType: '01(\d{3})', bankId: '(\d{3})'/g)];
check('bank id on the slip is the last three digits of the code', ids.length === 29 && ids.every(m => m[1] === m[2]));
const S2G = { bbl: '002', kbank: '004', ktb: '006', jpm: '008', ttb: '011', scb: '014', citi: '017', smbc: '018', sc: '020', cimb: '022', uob: '024', bay: '025', iob: '029', gsb: '030', hsbc: '031', db: '032', ghb: '033', baac: '034', mb: '039', bnp: '045', boc: '052', ibank: '066', tisco: '067', kk: '069', icbc: '070', tcrb: '071', lhb: '073', clicx: '088', sme: '098' };
const badCode = BANK_LIST.filter(b => auto.filter(a => a.re.test(b.name)).map(a => a.type).join() !== (S2G[b.id] ? `01${S2G[b.id]}` : ''));
check('each saved name gets its own Slip2Go code', badCode.length === 0, badCode.map(b => b.id).join());
const crossed = aliases.filter(([typed]) => auto.filter(a => a.re.test(typed)).some(a => a.type !== `01${S2G[matchBank(typed).id]}`));
check('no hand-typed name is taken for another bank', crossed.length === 0, JSON.stringify(crossed));
// The owner's list of banks a deposit account can be at, 23 Dec 2026.
const PAYEE = ['ธนาคารกรุงเทพ', 'ธนาคารกสิกรไทย', 'ธนาคารกรุงไทย', 'ธนาคารทหารไทยธนชาต', 'ธนาคารไทยพาณิชย์', 'ธนาคารกรุงศรีอยุธยา', 'ธนาคารเกียรตินาคินภัทร', 'ธนาคารซีไอเอ็มบีไทย', 'ธนาคารทิสโก้', 'ธนาคารยูโอบี', 'ธนาคารไทยเครดิตเพื่อรายย่อย', 'ธนาคารแลนด์ แอนด์ เฮ้าส์', 'ธนาคารไอซีบีซี (ไทย)', 'ธนาคารเพื่อการเกษตรและสหกรณ์', 'ธนาคารออมสิน', 'ธนาคารอาคารสงเคราะห์', 'ธนาคารอิสลามแห่งประเทศไทย', 'ธนาคารเจพีมอร์แกน เชส', 'ธนาคารซิตี้แบงก์', 'ธนาคารซูมิโตโม มิตซุย', 'ธนาคารสแตนดาร์ดชาร์เตอร์ด', 'ธนาคารอินเดียนโอเวอร์ซีส์', 'ธนาคารเอชเอสบีซี', 'ธนาคารดอยซ์แบงก์ เอจี', 'ธนาคารมิซูโฮ', 'ธนาคารบีเอ็นพี พารีบาส์', 'ธนาคารแห่งประเทศจีน (ไทย)', 'ธนาคารคลิกซ์', 'ธพว.'];
const payeeIds = PAYEE.map(n => id(n));
check('the 29 payee banks are exactly the ones offered for deposits', payeeIds.length === 29 && !payeeIds.includes(null)
  && payeeIds.slice().sort().join() === BANK_LIST.filter(b => b.autoSlip).map(b => b.id).sort().join(), JSON.stringify(PAYEE.filter(n => !id(n))));
const badPayee = PAYEE.filter(n => auto.filter(a => a.re.test(n)).map(a => a.type).join() !== `01${S2G[id(n)]}`);
check('the Worker reads each payee name as the right bank', badPayee.length === 0, badPayee.join());
check('the live names still work', ['SCB (ไทยพาณิชย์)', 'ธนาคารกรุงไทย', 'กสิกรไทย'].every(n => auto.filter(a => a.re.test(n)).length === 1));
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

for (const [bank, no, ok] of [
  ['กสิกรไทย', '123-4-56789-0', true], ['ธนาคารกรุงไทย', '1234567890', true], ['กสิกรไทย', '123-4-56789', false], ['SCB', '12345678901', false],
  ['ออมสิน', '123456789012', true], ['ออมสิน', '123456789012345', true], ['ออมสิน', '1234567890', false], ['ธ.ก.ส.', '123456789012', true], ['ธ.ก.ส.', '1234567890', false],
  ['ยูโอบี', '1234567890', true], ['ทิสโก้', '12345678901234', true], ['ยูโอบี', '123456789', false], ['ยูโอบี', '1234567890123456', false],
  ['กสิกรไทย', 'xxx-x-x5678-x', false], ['กสิกรไทย', '12345O7890', false], ['กสิกรไทย', '', false],
]) check(`${bank} "${no}" is ${ok ? 'accepted' : 'refused'}`, (accountProblem(bank, no) === '') === ok, accountProblem(bank, no));
// The Worker takes 10 to 15 digits: nothing accepted here may be refused there.
check('Worker still accepts 10 to 15 digits', /\\d\{10,15\}/.test(queue));
check('grouping keeps every digit', ['1234567890', '123456789012', '12345678901234'].every(n => groupAccount(n).replace(/\D/g, '') === n));

console.log(`\nRESULT\n  ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
