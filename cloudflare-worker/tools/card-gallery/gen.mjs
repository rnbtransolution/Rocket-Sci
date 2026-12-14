/**
 * Card gallery generator (the "Bangfai Commander LINE Cards" page).
 *
 * The gallery page holds each card as LINE Flex JSON on one line
 * (`const CARDS = [...]`) and draws it with a small renderer. This script
 * takes the live page, rebuilds the cards below from src/flexTemplates.ts,
 * and writes the updated page:
 *
 *   node tools/card-gallery/gen.mjs <live page.html> <out.html>
 *
 * Cards with sample data here are rebuilt from the real generators. Any
 * other card is kept as it is on the live page. Before replacing a card,
 * the script checks that the old one matches the new output apart from the
 * known change (EXPECTED_DIFF), so a sample that drifted shows up.
 * The DM menu section shows tools/rich-menu/richmenu.jpg (the LINE rich menu,
 * live since 25 Nov 2026), embedded as a data URL so the page stays one file.
 * A page that still has the old Quick Reply chip row is converted on the way.
 */

import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , livePath, outPath] = process.argv;
if (!livePath || !outPath) {
  console.error('usage: node tools/card-gallery/gen.mjs <live page.html> <out.html>');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'card-gallery-'));
const bundle = join(tmp, 'ft.mjs');
await build({
  entryPoints: [join(root, 'src', 'flexTemplates.ts')],
  bundle: true, format: 'esm', platform: 'neutral', outfile: bundle, logLevel: 'error',
});
const ft = await import(bundle);
rmSync(tmp, { recursive: true, force: true });
ft.setPublicBaseUrl('https://rocket-science-cf-worker.rnbtransolution.workers.dev', '');

// ── Sample data (same names and numbers as the rest of the gallery) ──────────
const board = [
  ['4802', 500, 'high', 'ITT (อิท)'],
  ['4839', 1000, 'low', 'A-K'],
  ['4876', 300, 'high', 'ปลาทู'],
  ['4913', 2000, 'low', 'สมชาย'],
  ['4950', 200, 'high', 'Nok'],
  ['4987', 800, 'low', 'บอย'],
].map(([orderNumber, amount, side, creatorName]) => ({
  orderNumber, amount, side, creatorName, rangeMin: 330, rangeMax: 380, status: 'pending_match',
}));

// 14 Dec: orders opened before the ช่าง's price, shown in their own section.
const boardWithWaiting = [
  ...board.slice(0, 3),
  ...[
    ['5021', 500, 'high', 'Nok', 0],
    ['5058', 1000, 'low', 'สมชาย', 5],
  ].map(([orderNumber, amount, side, creatorName, offset]) => ({
    orderNumber, amount, side, creatorName, offset, betType: 'pre_quote', status: 'pending_hold',
  })),
];

const sampleBank = {
  bankName: 'กสิกรไทย', accountNumber: '012-3-45678-9', accountName: 'บจก. ตัวอย่าง',
  note: 'โอนจากบัญชีชื่อตัวเองเท่านั้น',
};

const ambiguousNo = '4802';
const ambiguous = ft.generateNoticeFlex(
  `แผล #${ambiguousNo} ปิดไปแล้ว`,
  `ถ้าต้องการรับดวล ${parseInt(ambiguousNo, 10).toLocaleString()} แต้มจากแผลล่าสุด พิมพ์ "ต ${ambiguousNo} แต้ม"`,
  'warning',
  'พิมพ์ "กระดานดวล" เพื่อดูแผลที่ยังว่าง'
);

/** name → { where, build, rename?, expectedDiff?, after? } */
const CARD_SPECS = {
  'กระดานดวล': {
    where: 'กลุ่ม',
    build: () => ft.generatePendingBoardFlex(board),
    // 21 Nov: the accept button sends "ต #NNNN" instead of "ต NNNN".
    expectedDiff: (s) => s.replace(/"text":"ต #(\d{4})"/g, '"text":"ต $1"'),
  },
  'กระดานดวล (มีแผลรอราคาช่าง)': {
    where: 'กลุ่ม',
    build: () => ft.generatePendingBoardFlex(boardWithWaiting),
    after: 'กระดานดวล',
  },
  // 14 Dec: a rocket with no pairs gets a kilo card with one body line, so it
  // lines up with the other group cards instead of a wider header-only strip.
  'ผลการแข่งขัน (ไม่มีคู่ดวล)': {
    where: 'กลุ่ม',
    build: () => ft.generateSettlementFlex('บั้งไฟสด', 176, 330, 380, []),
    after: 'ผลการแข่งขัน + ผลดวล',
  },
  'จับคู่ไม่สำเร็จ': {
    rename: 'จับคู่ไม่สำเร็จ (กดในกลุ่ม: ส่งครั้งเดียวต่อแผล)',
  },
  'แผลปิดแล้ว (กดการ์ดกระดานเก่า)': {
    where: 'DM',
    build: () => ambiguous,
    after: 'จับคู่ไม่สำเร็จ',
  },
  'ฝากเงิน': {
    where: 'DM',
    build: () => ft.generateDepositFlex(sampleBank),
    // 25 Nov: one-tap "คัดลอกเลขบัญชี" button under the account panel.
    expectedDiff: (s) => s.replace(/,\{"type":"button"[^{}]*"action":\{"type":"clipboard"[^{}]*\}\}/, ''),
  },
};

// ── Rebuild ─────────────────────────────────────────────────────────────────
const html = readFileSync(livePath, 'utf8');
const lines = html.split('\n');
const cardsIdx = lines.findIndex((l) => l.startsWith('const CARDS = '));
if (cardsIdx < 0) throw new Error('CARDS line not found in the live page');

const cards = JSON.parse(lines[cardsIdx].slice('const CARDS = '.length).replace(/;\s*$/, ''));
const originalNames = cards.map((c) => c.name);
const flexToCard = (where, name, msg) => ({ where, name, altText: msg.altText, contents: msg.contents });

for (const [name, spec] of Object.entries(CARD_SPECS)) {
  const i = cards.findIndex((c) => c.name === name || c.name === spec.rename);
  if (spec.build && i >= 0) {
    const fresh = flexToCard(spec.where, cards[i].name, spec.build());
    const a = JSON.stringify(cards[i]);
    const b = (spec.expectedDiff || ((s) => s))(JSON.stringify(fresh));
    if (a !== b && JSON.stringify(cards[i]) !== JSON.stringify(fresh)) {
      throw new Error(`"${name}": the live card differs from the code beyond the expected change; check the sample data`);
    }
    cards[i] = fresh;
    console.log(`rebuilt   ${name}`);
  } else if (spec.build) {
    const at = spec.after ? cards.findIndex((c) => c.name === spec.after || c.name === CARD_SPECS[spec.after]?.rename) : -1;
    const card = flexToCard(spec.where, name, spec.build());
    if (at >= 0) cards.splice(at + 1, 0, card); else cards.push(card);
    console.log(`added     ${name}`);
  }
  if (spec.rename && i >= 0 && cards[i].name !== spec.rename) {
    cards[i].name = spec.rename;
    console.log(`renamed   ${name} → ${spec.rename}`);
  }
}

lines[cardsIdx] = `const CARDS = ${JSON.stringify(cards)};`;
let page = lines.join('\n');

// ── DM menu: rich menu image (replaces the Quick Reply chip row) ─────────────
const RM_SECTION = `  <section aria-labelledby="q-title" style="display:flex;flex-direction:column;gap:10px">
    <h2 id="q-title">เมนูใน DM (Rich menu)</h2>
    <div class="lane"><figure class="rm">
      <img id="rich-menu-img" alt="เมนู: กระดานดวล, เช็คยอด, ฝากเงิน, บัญชีรับเงิน, กติกา" src="">
      <div class="rm-bar">เมนู ▾</div>
      <figcaption><i class="ph">ปักไว้ใต้ช่องพิมพ์ในแชตส่วนตัวกับบอท</i> <i class="ph">เปิดเองเมื่อผู้เล่นเข้าแชต</i><span><i class="ph">แตะช่องไหนก็ส่งคำบนช่องนั้นแทนผู้เล่น</i> <i class="ph">ไม่แสดงในกลุ่ม</i> <i class="ph">และไม่กินโควตาข้อความ</i></span></figcaption>
    </figure></div>
  </section>`;
const RM_CSS = `.rm { width: min(420px, 100%); gap: 0; }
.rm img { display: block; width: 100%; border-radius: 10px 10px 0 0; }
.rm figcaption span { max-width: none; }
.rm .ph { font-style: normal; white-space: nowrap; }
.rm-bar { background: #FFFFFF; color: #111; border-top: 1px solid #E3E5E8; border-radius: 0 0 10px 10px; text-align: center; font-size: 13px; padding: 7px 0; margin-bottom: 8px; }`;
if (page.includes('id="lane-qr"')) {
  page = page
    .replace(/  <section aria-labelledby="q-title"[\s\S]*?<\/section>/, RM_SECTION)
    .replace(/\.qr-lane \{[^\n]*\n\.qr \{[^\n]*\n\.qr-chip \{[^\n]*/, RM_CSS)
    .replace(/\nconst QR = [^\n]*/, '')
    .replace(/\nconst qrBox = [^\n]*\nfor \(const label of QR\)[^\n]*/, '')
    .replace('การ์ดไม่มีอีโมจิ (มีเฉพาะปุ่มเมนูลอยใน DM)', 'การ์ดไม่มีอีโมจิ');
  if (/lane-qr|const QR|qr-chip/.test(page)) throw new Error('Quick Reply row not fully removed; the live page layout changed');
  console.log('converted Quick Reply row → rich menu');
}
if (!page.includes('id="rich-menu-img"')) throw new Error('rich menu section not found in the page');
const small = join(mkdtempSync(join(tmpdir(), 'rm-')), 'rm.jpg');
execFileSync('sips', ['-Z', '1250', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80',
  join(root, 'tools', 'rich-menu', 'richmenu.jpg'), '--out', small], { stdio: 'ignore' });
const dataUrl = 'data:image/jpeg;base64,' + readFileSync(small).toString('base64');
page = page.replace(/(<img id="rich-menu-img"[^>]*?src=")[^"]*(")/, `$1${dataUrl}$2`);
writeFileSync(outPath, page);
console.log(`${originalNames.length} → ${cards.length} cards, written to ${outPath}`);
