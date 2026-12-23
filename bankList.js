// The banks themselves, without the logo files, so a plain Node test can read it.
//   autoSlip  can be a deposit account (the owner's list of 29): slips to a deposit account at this bank can be checked and
//             credited automatically (RECEIVER_BANKS in the Worker's slipScanner:
//             every receiving bank Slip2Go lists)
//   foreign   listed under ธนาคารต่างประเทศ
//   noLogo    not in the logo set; shown with the plain bank icon
export const BANK_LIST = [
  { id: 'kbank', code: 'KBANK', name: 'กสิกรไทย', color: '#138F2D', autoSlip: true, aliases: ['กสิกร', 'กสก', 'kasikorn', 'kasikornbank'] },
  { id: 'scb', code: 'SCB', name: 'ไทยพาณิชย์', color: '#4E2E7F', autoSlip: true, aliases: ['ไทยพาณิช', 'siamcommercial'] },
  { id: 'bbl', code: 'BBL', name: 'กรุงเทพ', color: '#1E4598', autoSlip: true, aliases: ['bangkokbank'] },
  { id: 'ktb', code: 'KTB', name: 'กรุงไทย', color: '#1BA5E1', autoSlip: true, aliases: ['krungthai'] },
  { id: 'bay', code: 'BAY', name: 'กรุงศรีอยุธยา', color: '#FEC43B', autoSlip: true, aliases: ['กรุงศรี', 'krungsri', 'ayudhya'] },
  { id: 'ttb', code: 'TTB', name: 'ทหารไทยธนชาต', color: '#0050F0', autoSlip: true, aliases: ['ทหารไทย', 'ธนชาต', 'ทีทีบี', 'ทีเอ็มบี', 'tmb', 'thanachart', 'tmbthanachart'] },
  { id: 'gsb', code: 'GSB', name: 'ออมสิน', color: '#EB198D', autoSlip: true, aliases: ['governmentsavings'] },
  { id: 'baac', code: 'BAAC', name: 'ธ.ก.ส.', color: '#4B9B1D', autoSlip: true, aliases: ['ธกส', 'กส', 'เพื่อการเกษตรและสหกรณ์การเกษตร', 'เพื่อการเกษตรและสหกรณ์', 'เพื่อการเกษตร'] },
  { id: 'ghb', code: 'GHB', name: 'อาคารสงเคราะห์', color: '#F57D23', autoSlip: true, aliases: ['ธอส', 'อส', 'governmenthousing'] },
  { id: 'ibank', code: 'IBANK', name: 'อิสลามแห่งประเทศไทย', color: '#184615', autoSlip: true, aliases: ['อิสลาม', 'islamicbank'] },
  { id: 'cimb', code: 'CIMB', name: 'ซีไอเอ็มบี', color: '#7E2F36', autoSlip: true, aliases: ['ซีไอเอ็มบีไทย', 'cimbthai'] },
  { id: 'uob', code: 'UOB', name: 'ยูโอบี', color: '#0B3979', autoSlip: true, aliases: ['unitedoverseas'] },
  { id: 'lhb', code: 'LHB', name: 'แลนด์ แอนด์ เฮ้าส์', color: '#6D6E71', autoSlip: true, aliases: ['lh', 'lhbank', 'landandhouses'] },
  { id: 'kk', code: 'KKP', name: 'เกียรตินาคินภัทร', color: '#199CC5', autoSlip: true, aliases: ['เกียรตินาคิน', 'kiatnakin'] },
  { id: 'tisco', code: 'TISCO', name: 'ทิสโก้', color: '#12549F', autoSlip: true, aliases: ['ทิสโก'] },
  { id: 'tcrb', code: 'TCRB', name: 'ไทยเครดิต', color: '#0A4AB3', autoSlip: true, aliases: ['tcd', 'thaicredit', 'ไทยเครดิตเพื่อรายย่อย'] },
  { id: 'clicx', code: 'CLICX', name: 'คลิกซ์', noLogo: true, autoSlip: true, aliases: [] },
  { id: 'sme', code: 'SME', name: 'ธพว. (SME Bank)', noLogo: true, autoSlip: true, aliases: ['ธพว', 'smebank'] },
  { id: 'icbc', code: 'ICBC', name: 'ไอซีบีซี (ไทย)', color: '#C50F1C', foreign: true, autoSlip: true, aliases: ['ไอซีบีซี'] },
  { id: 'boc', code: 'BOC', name: 'แห่งประเทศจีน (ไทย)', foreign: true, noLogo: true, autoSlip: true, aliases: ['แห่งประเทศจีน', 'bankofchina'] },
  { id: 'sc', code: 'SC', name: 'สแตนดาร์ดชาร์เตอร์ด', color: '#0F6EA1', foreign: true, autoSlip: true, aliases: ['standardchartered'] },
  { id: 'citi', code: 'CITI', name: 'ซิตี้แบงก์', color: '#1583C7', foreign: true, autoSlip: true, aliases: ['citibank', 'ซิตี้'] },
  { id: 'hsbc', code: 'HSBC', name: 'เอชเอสบีซี', color: '#FD0D1B', foreign: true, autoSlip: true, aliases: [] },
  { id: 'mufg', code: 'MUFG', name: 'เอ็มยูเอฟจี', color: '#D61323', foreign: true, aliases: [] },
  { id: 'mb', code: 'MIZUHO', name: 'มิซูโฮ', color: '#150B78', foreign: true, autoSlip: true, aliases: [] },
  { id: 'smbc', code: 'SMBC', name: 'ซูมิโตโม มิตซุย', color: '#7DAF1E', foreign: true, autoSlip: true, aliases: ['sumitomomitsui'] },
  { id: 'mega', code: 'MEGA', name: 'เมกะ สากลพาณิชย์', color: '#815E3B', foreign: true, aliases: [] },
  { id: 'boa', code: 'BOA', name: 'แห่งอเมริกา', color: '#E11E3C', foreign: true, aliases: ['bankofamerica'] },
  { id: 'jpm', code: 'JPM', name: 'เจพีมอร์แกน', color: '#321C10', foreign: true, autoSlip: true, aliases: ['jpmorgan'] },
  { id: 'db', code: 'DB', name: 'ดอยซ์แบงก์', color: '#0522A5', foreign: true, autoSlip: true, aliases: ['deutschebank'] },
  { id: 'bnp', code: 'BNP', name: 'บีเอ็นพี พารีบาส์', color: '#14925E', foreign: true, autoSlip: true, aliases: ['bnpparibas'] },
  { id: 'iob', code: 'IOB', name: 'อินเดียนโอเวอร์ซีส์', foreign: true, noLogo: true, autoSlip: true, aliases: ['indianoverseas'] },
  { id: 'cacib', code: 'CACIB', name: 'เครดิต อะกริโคล', color: '#0E765B', foreign: true, aliases: ['creditagricole'] },
];

const squash = (v) => String(v || '').toLowerCase().replace(/[\s.\-_,]/g, '');
const spellings = (b) => [b.name, b.code, ...b.aliases].map(squash);

/**
 * The bank a saved name means, or null. Names were typed by hand for a long
 * time ("ธนาคารกรุงไทย", "SCB (ไทยพาณิชย์)"), so each part is tried as well as
 * the whole. A name that points at two banks gets none: no logo is better
 * than the wrong one next to an account money is sent to.
 */
export function matchBank(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const parts = [text, ...text.split(/[()/|,]+/), ...text.split(/[\s()/|,]+/)];
  const found = new Set();
  for (const part of parts) {
    const p = squash(part).replace(/[()/|]/g, '').replace(/^ธนาคาร/, '');
    if (!p) continue;
    for (const b of BANK_LIST) {
      const all = spellings(b).map(s => s.replace(/[()]/g, ''));
      if (all.includes(p) || all.includes(p.replace(/^ธ(?=[ก-๙])/, '')) || all.includes(p.replace(/(bank|จำกัด(มหาชน)?)$/, ''))) found.add(b);
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

// Digits in an account number. Only banks whose length is confirmed are strict;
// the rest take 10 to 15, the range the Worker accepts (fullAccountNumber).
const ACCOUNT_DIGITS = {
  kbank: [10], scb: [10], bbl: [10], ktb: [10], bay: [10], ttb: [10],
  gsb: [12, 15], // 15 on older passbooks
  baac: [12],
};

/** What is wrong with a typed account number, in Thai, or '' when it is fine. */
export function accountProblem(bankName, raw) {
  const text = String(raw || '').trim();
  if (!text) return 'กรุณากรอกเลขบัญชี';
  if (!/^[\d\s-]+$/.test(text)) return 'เลขบัญชีใส่ได้เฉพาะตัวเลขและขีด';
  const n = text.replace(/\D/g, '').length;
  const bank = matchBank(bankName);
  const allowed = bank && ACCOUNT_DIGITS[bank.id];
  if (allowed ? allowed.includes(n) : n >= 10 && n <= 15) return '';
  const want = allowed ? allowed.join(' หรือ ') : '10 ถึง 15';
  return `เลขบัญชี${bank ? bank.name : ''}ต้องมี ${want} หลัก ตอนนี้มี ${n} หลัก`;
}

/** An account number in short groups, easier to compare with a passbook. */
export function groupAccount(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 4)}-${d.slice(4, 9)}-${d.slice(9)}`;
  return d.replace(/(\d{3})(?=\d)/g, '$1 ');
}
