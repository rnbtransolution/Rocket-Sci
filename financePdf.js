// Printable finance report for the selected period. Opens the browser print
// dialog on a hidden page; "Save as PDF" there gives the file. The document
// title becomes the suggested file name.
import { txStamp, txTime } from './useFinanceReport.js';

const SKIP = ['ADMIN_ADJUST', 'RESULT_CORRECTION'];
const money = n => (Number(n) || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayLabel = d => d ? new Date(d + 'T00:00:00+07:00').toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', year: 'numeric' }) : '';

export function financeTotals(rows, isWithdrawal) {
  let deposits = 0, payouts = 0, depositCount = 0, payoutCount = 0;
  for (const t of rows) {
    if (t.status !== 'success' || SKIP.includes(t.slipRef)) continue;
    if (isWithdrawal(t)) { payouts += Math.abs(Number(t.actualAmount) || 0); payoutCount++; }
    else { deposits += Number(t.actualAmount) || 0; depositCount++; }
  }
  return { deposits, payouts, depositCount, payoutCount };
}

function typeLabel(t, isWithdrawal) {
  if (t.slipRef === 'RESULT_CORRECTION') return 'แก้ผล';
  if (t.slipRef === 'ADMIN_ADJUST') return 'ปรับยอด';
  return isWithdrawal(t) ? 'จ่ายเงิน' : 'ฝากเงิน';
}
const STATUS = { success: 'อนุมัติแล้ว', escalated: 'รออนุมัติ', rejected: 'ปฏิเสธ', reserved: 'จองยอด รอโอน' };

/** One line on how complete the transaction list is (screen and PDF). */
export function coverageText(c) {
  if (!c || c.source !== 'ledger') {
    return c?.error ? `ไม่ครบ: ${c.error} · แสดงเฉพาะ 500 รายการล่าสุด` : 'ไม่ครบ: แสดงเฉพาะ 500 รายการล่าสุด (กำลังโหลดบันทึกถาวร)';
  }
  if (c.complete) return 'ครบทุกรายการในช่วงนี้ จากบันทึกถาวร (รายการจ่ายนับตามวันที่ยืนยันโอน)';
  const why = [];
  if (c.missing > 0) why.push(`หาบันทึกไม่พบ ${c.missing.toLocaleString('th-TH')} รายการ`);
  if (c.coverageFrom) why.push(`บันทึกถาวรเริ่ม ${c.coverageFrom} รายการก่อนหน้านั้นอาจขาด`);
  return `ไม่ครบ: ${why.join(' · ') || 'ยังยืนยันความครบไม่ได้'}`;
}

const OPEN = new Set(['pending', 'escalated', 'reserved', 'sending']);

/**
 * Why a report cannot be used to close a period. Empty = final. Every
 * condition counts on its own: transactions complete, fee history loaded and
 * whole, nothing still open (R6-2).
 */
export function reportBlockers({ rows, coverage, historyOk, partial }) {
  const out = [];
  if (!coverage?.complete) out.push(coverageText(coverage));
  if (!historyOk) out.push('โหลดค่าธรรมเนียมไม่สำเร็จ');
  if (partial) out.push('ค่าธรรมเนียมบางวันไม่ครบ (เกิน 1,000 คู่)');
  const open = (rows || []).filter((t) => OPEN.has(String(t.status))).length;
  if (open > 0) out.push(`ยังมี ${open.toLocaleString('th-TH')} รายการค้าง (รอตรวจ / รอโอน / กำลังโอน)`);
  return out;
}

/** The bank reference to print: the transfer receipt for a payout, the slip reference otherwise. */
const printedRef = (t) => (t.slipRef === 'ADMIN_PAYOUT' ? (t.receiptRef || '—') : (t.slipRef || ''));

export function financeReportHtml({ rows, from, to, fees, days, partial, historyOk, isWithdrawal, coverage, now = Date.now() }) {
  const { deposits, payouts, depositCount, payoutCount } = financeTotals(rows, isWithdrawal);
  const range = !from && !to ? 'ทั้งหมด' : from === to ? dayLabel(from) : `${dayLabel(from)} – ${dayLabel(to)}`;
  const sorted = [...rows].sort((a, b) => txTime(a) - txTime(b));
  const blockers = reportBlockers({ rows, coverage, historyOk, partial });
  const feeDays = [...days].sort(([a], [b]) => a.localeCompare(b)).filter(([, d]) => d.fees);
  const txRows = sorted.map(t => {
    const out = isWithdrawal(t);
    return `<tr><td class="m">${esc(t.id)}<br><span>${esc(txStamp(t))}</span></td>
      <td>${esc(t.playerName)}<br><span class="m">${esc(t.playerId)}</span></td>
      <td>${typeLabel(t, isWithdrawal)}</td>
      <td class="r m">${out ? '-' : ''}${money(t.requestedAmount)}</td>
      <td class="r m">${money(Math.abs(Number(t.actualAmount) || 0))}</td>
      <td>${STATUS[t.status] || esc(t.status)}</td>
      <td class="m ref">${esc(printedRef(t))}</td></tr>`;
  }).join('');
  const feeRows = feeDays.map(([day, d]) =>
    `<tr><td>${dayLabel(day)}${d.partial ? ' *' : ''}</td><td class="r m">${money(d.fees)}</td></tr>`).join('');
  const title = `Bangfai_Finance_${from || 'all'}${to && to !== from ? '_' + to : ''}`;
  const printed = new Date(now).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' });
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Thai:wght@400;600;700&family=IBM+Plex+Mono:wght@400;600&display=swap">
<style>
@page{size:A4;margin:14mm 12mm}
*{box-sizing:border-box}body{font-family:'IBM Plex Sans Thai',sans-serif;color:#16191D;font-size:9.5pt;margin:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}
header{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #1E4DB7;padding-bottom:3mm;margin-bottom:5mm}
h1{font-size:16pt;margin:0}h2{font-size:11pt;margin:7mm 0 2mm}
.sub{color:#5B636E;font-size:9pt}.m{font-family:'IBM Plex Mono',monospace}.r{text-align:right}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:3mm}
.card{border:1px solid #D9DDE2;border-radius:2mm;padding:3mm 4mm}.card b{display:block;font-size:15pt;margin-top:1mm}
.card.fee{background:#EEF4FF;color:#1E4DB7}.card small{color:#5B636E}
table{width:100%;border-collapse:collapse;font-size:8.5pt}th{background:#F1F3F5;text-align:left;font-weight:600}
th,td{padding:1.2mm 2mm;border-bottom:1px solid #E6E9ED;vertical-align:top}td span{color:#8A929D;font-size:7.8pt}
.ref{max-width:38mm;word-break:break-all}tr{break-inside:avoid}thead{display:table-header-group}
table.fees{width:95mm}.star{color:#5B636E;font-size:7.8pt;margin-top:1.4mm}
.note{color:#5B636E;font-size:8pt;margin-top:4mm}
.draft{border:1px solid #E7B4AE;background:#FBEAE8;color:#B42318;font-weight:600;font-size:9pt;padding:2mm 3mm;margin-bottom:3mm}
</style>
${blockers.length === 0 ? '' : `<div class="draft">ฉบับไม่สมบูรณ์ ใช้ปิดยอดไม่ได้ · ${blockers.map(esc).join(' · ')}</div>`}
<header><div><h1>รายงานการเงิน Bangfai Commander</h1><div class="sub">ช่วงวันที่ ${esc(range)} · เวลากรุงเทพฯ (GMT+7)</div></div>
<div class="sub">พิมพ์เมื่อ ${esc(printed)}</div></header>
<div class="cards">
<div class="card fee">ค่าธรรมเนียมเกม<b>${historyOk ? money(fees) + ' pt' : 'โหลดไม่สำเร็จ'}</b><small>${partial ? 'บางวันถึงขีดจำกัด 1,000 คู่' : 'ตามวันตัดสินผล'}</small></div>
<div class="card">ฝากสำเร็จ<b>${money(deposits)} บาท</b><small>${depositCount.toLocaleString('th-TH')} รายการ</small></div>
<div class="card">จ่ายแล้ว<b>${money(payouts)} บาท</b><small>${payoutCount.toLocaleString('th-TH')} รายการ</small></div>
</div>
${feeRows ? `<h2>ค่าธรรมเนียมรายวัน</h2><table class="fees"><thead><tr><th>วันที่</th><th class="r">ค่าธรรมเนียม (pt)</th></tr></thead><tbody>${feeRows}</tbody></table>${feeDays.some(([, d]) => d.partial) ? '<div class="star">* วันที่มีคู่เกิน 1,000 คู่ ยอดอาจต่ำกว่าจริง</div>' : ''}` : ''}
<h2>รายการธุรกรรม (${sorted.length.toLocaleString('th-TH')} รายการ)</h2>
${sorted.length ? `<table><thead><tr><th>TX ID / เวลา</th><th>ผู้เล่น</th><th>ประเภท</th><th class="r">ยอดสั่ง</th><th class="r">ยอดจริง</th><th>สถานะ</th><th>เลขอ้างอิง</th></tr></thead><tbody>${txRows}</tbody></table>` : '<p class="sub">ไม่มีธุรกรรมในช่วงนี้</p>'}
<p class="note">ยอดฝากและจ่ายนับเฉพาะรายการที่อนุมัติแล้ว ไม่รวมการปรับยอดและการแก้ผล · ${esc(coverageText(coverage))}</p>`;
}

export function printFinanceReport(input) {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  doc.open(); doc.write(financeReportHtml(input)); doc.close();
  doc.documentElement.lang = 'th';
  const outerTitle = document.title;
  const go = () => {
    // Chrome names the PDF after the top page title, so borrow it while printing.
    document.title = doc.title;
    frame.contentWindow.focus();
    frame.contentWindow.print();
    document.title = outerTitle;
    setTimeout(() => frame.remove(), 1000);
  };
  (doc.fonts?.ready || Promise.resolve()).then(() => setTimeout(go, 150));
}

