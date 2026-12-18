/**
 * Regression harness for two client requests (18 Dec 2026).
 *
 * 1. The "บั้งไฟขึ้นแล้ว" group card shows the price that rocket flew on
 *    ("ราคาช่าง 330–380 วิ"), or "ช่างไม่ต่อย" when the ช่าง never gave one.
 * 2. A take typed with no space between order and stake ("5937100") reads as
 *    order #5937 for 100. Order numbers are 4 digits; the rest is the stake.
 *
 * Usage:  node launch-quote-joined-take-harness.mjs
 */

import ts from 'typescript';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const qh = readFileSync('src/queueHandler.ts', 'utf8');
const idx = readFileSync('src/index.ts', 'utf8');
const fx = await import('data:text/javascript;base64,' + Buffer.from(
  ts.transpileModule(readFileSync('src/flexTemplates.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText
).toString('base64'));

console.log('LAUNCH CARD + JOINED TAKE HARNESS\n');

// ── 1. Launch card ──────────────────────────────────────────────────────────
console.log('LAUNCH CARD — price or ช่างไม่ต่อย');
{
  const L = fx.launchQuoteLine;
  check('priced rocket', L({ quoteReleased: true, targetMin: 330, targetMax: 380 }) === 'ราคาช่าง 330–380 วิ');
  check('priced ชตย rocket', L({ quoteReleased: true, targetMin: 300, targetMax: 350, isChotoy: true }) === 'ราคาช่าง 300–350 วิ (ชตย)');
  check('no price → ช่างไม่ต่อย', L({ quoteReleased: false, targetMin: 330, targetMax: 380 }) === 'ช่างไม่ต่อย');
  check('flag missing → ช่างไม่ต่อย', L({ targetMin: 330, targetMax: 380 }) === 'ช่างไม่ต่อย');
  check('no round → no line', L(null) === null);

  const texts = (card) => {
    const out = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'text') out.push(n.text);
      for (const k of ['header', 'body', 'footer']) if (n[k]) walk(n[k]);
      if (Array.isArray(n.contents)) n.contents.forEach(walk);
    };
    walk(card.contents);
    return out;
  };
  const priced = fx.generateRocketLaunchedFlex('ลำ 3', 'ราคาช่าง 330–380 วิ');
  check('priced card body shows the price', texts(priced).includes('ราคาช่าง 330–380 วิ'), texts(priced).join(' | '));
  check('priced card alt text shows the price', priced.altText.includes('330–380'), priced.altText);
  const unpriced = fx.generateRocketLaunchedFlex('ลำ 3', 'ช่างไม่ต่อย');
  check('unpriced card shows ช่างไม่ต่อย', texts(unpriced).includes('ช่างไม่ต่อย'));
  const band = { targetMin: 330, targetMax: 380 };
  const duel = { orderNumber: '1234', creatorName: 'A', matcherName: 'B', winnerSide: 'draw' };
  for (const [quoteReleased, expected] of [[false, 'ช่างไม่ต่อย'], [true, 'ราคาช่าง 330–380 วิ']]) {
    const line = L({ ...band, quoteReleased });
    const result = fx.generateSettlementFlex('บั้งไฟสด', 374, line, []);
    check('374-second result shows ' + expected, texts(result).includes('เวลาบิน 374 วิ') &&
      texts(result).includes(expected) && JSON.stringify(result).includes('330–380') === quoteReleased);
    const corrected = fx.generateCorrectedSettlementFlex('บั้งไฟสด', 374, 375, [{ ...duel, settledQuoteLine: line }]);
    check('correction retains ' + expected, texts(corrected).includes(expected + ' · ตัดสินผล 1 คู่'));
  }
  const legacy = fx.generateCorrectedSettlementFlex('บั้งไฟสด', 374, 375, [{ ...duel, settleTMin: 330, settleTMax: 380 }]);
  check('older correction avoids guessing a quote', texts(legacy).includes('ตัดสินผล 1 คู่') && !JSON.stringify(legacy).includes('330–380'));

  const bare = fx.generateRocketLaunchedFlex();
  check('no-arg card unchanged (no price line)', texts(bare).length === 3 && !texts(bare).some((t) => /ราคาช่าง|ช่างไม่ต่อย/.test(t)), texts(bare).join(' | '));

  const calls = idx.match(/generateRocketLaunchedFlex\(round\.name[^)]*\)\)?/g) || [];
  check('both launch paths pass the round price', calls.length === 2 && calls.every((c) => c.includes('launchQuoteLine(round)')), calls.join(' ; '));
}

// ── 2. Joined order + stake ────────────────────────────────────────────────
console.log('\nJOINED TAKE — "5937100" = #5937 for 100');
{
  const regexLine = qh.match(/const JOINED_ORDER_AMOUNT_REGEX = (\/.*\/[a-z]*);/);
  const fnSrc = qh.match(/export function splitJoinedOrderAmount[\s\S]*?\n}\n/);
  if (!regexLine || !fnSrc) {
    console.error('  FAIL  could not locate JOINED_ORDER_AMOUNT_REGEX / splitJoinedOrderAmount');
    process.exit(1);
  }
  const R = eval(regexLine[1]);
  const split = eval('(' + ts.transpileModule(fnSrc[0].replace('export ', ''), {}).outputText.trim().replace(/;$/, '') + ')');

  const parse = (raw) => {
    const m = raw.replace(/,/g, '').match(R);
    return m ? split(m[1]) : null;
  };
  const is = (raw, orderNo, amount) => {
    const p = parse(raw);
    check(`"${raw}" → #${orderNo} ${amount}`, p && p.orderNo === orderNo && p.amount === amount, JSON.stringify(p));
  };
  const none = (raw, why) => check(`"${raw}" is not a joined take (${why})`, parse(raw) === null, JSON.stringify(parse(raw)));

  is('5937100', '5937', 100);
  is('5937500', '5937', 500);
  is('59371000', '5937', 1000);
  is('ต5937100', '5937', 100);
  is('ต 5937100', '5937', 100);
  is('ติด5937200', '5937', 200);
  is('#5937100', '5937', 100);
  is('ต #5937100', '5937', 100);
  is('5937100 แต้ม', '5937', 100);
  is('59371,000', '5937', 1000);

  none('5937', 'order only');
  none('5937 100', 'spaced form has its own rule');
  none('15000', 'stake would start with 0');
  none('ต 50000', 'stake would start with 0');
  none('100000', 'stake would start with 0');
  none('ชล5937100', 'not a take keyword');
  none('59371000000', 'too long to be a stake');
  none('0812345678', 'order numbers never start with 0');

  // Placement and live-order gate, read from the handler.
  const at = (s) => qh.indexOf(s);
  check('joined check runs before the DM typed-amount hint', at('── 1.25 Order number and stake joined') > 0 && at('── 1.25 Order number and stake joined') < at('── 1.3 Typed Amount'));
  check('bare joined digits need a live order', /saysTake && joined!\[1\]\.length >= 7\) \|\| \(await isLiveOrder\(split\.orderNo, env, groupId\)\)/.test(qh));
  check('it goes to handleMatchOrder with the split order and stake',
    /handleMatchOrder\(split\.orderNo, split\.amount, profile/.test(qh));
  check('spaced "5937 100" rule is untouched', /const orderAndAmountRegex = \/\^\(\?:\(ต\|ติด\|รับ\|เค\|ดีล\)\\s\*\)\?#\?\(\\d\{4,6\}\)\\s\+\(\\d\+\)/.test(qh));
}

// ── Void card ───────────────────────────────────────────────────────────────
console.log('\nVOID CARD — names the rocket');
{
  const card = fx.generateVoidRoundFlex('บั้งไฟเพชรมงคล');
  check('the void card title is the rocket name', JSON.stringify(card.contents).includes('"text":"บั้งไฟเพชรมงคล"'));
  check('  and so is the chat preview', card.altText.includes('บั้งไฟเพชรมงคล'), card.altText);
  const voidAt = idx.indexOf("functionName === 'adminBroadcastVoidRound'");
  const handler = idx.slice(voidAt, idx.indexOf('voidAllRoundOrders(', voidAt));
  check('voiding the current rocket passes its name to the card', /generateVoidRoundFlex\(round\.name/.test(handler));
}

// ── Payout sent card ────────────────────────────────────────────────────────
console.log('\nPAYOUT SENT CARD — money received, so green');
{
  const card = JSON.stringify(fx.generatePayoutSentFlex(5000, 'ไทยพาณิชย์', '0642356566', 0).contents);
  check('the header uses the incoming green', card.includes('#0B6B3F') && !card.includes('#B4400F'));
  check('  and the amount is green, not orange', card.includes('#0F7B4A') && !card.includes('#C2410C'));
  check('  and the label says money received, not money out', card.includes('รับเงิน · โอนให้แล้ว') && !card.includes('เงินออก'));
  fx.setPublicBaseUrl(undefined, 'https://cards.test');
  const withIcon = JSON.stringify(fx.generatePayoutSentFlex(5000, 'ไทยพาณิชย์', '0642356566', 0).contents);
  check('  and its icon is the incoming arrow', withIcon.includes('https://cards.test/icons/deposit.png?v=2') && !withIcon.includes('withdraw.png'));
  const plus = JSON.stringify(fx.generateCreditAdjustmentFlex('ITT', 0, 5000).contents);
  const minus = JSON.stringify(fx.generateCreditAdjustmentFlex('ITT', 5000, 3000).contents);
  check('adding credit shows the incoming arrow', plus.includes('/icons/deposit.png?v=2'));
  check('removing credit shows the outgoing arrow', minus.includes('/icons/withdraw.png?v=2'));
  fx.setPublicBaseUrl(undefined, '');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
