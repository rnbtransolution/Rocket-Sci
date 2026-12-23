import { financeTotals, printFinanceReport, coverageText, reportBlockers } from './financePdf.js';

export function FinanceReport({ report, isWithdrawal }) {
  const { rows, period, setPeriod, from, to, setCustom, fees, partial, invalid, history, days, coverage } = report;
  const { deposits, payouts } = financeTotals(rows, isWithdrawal);
  const exportPdf = () => printFinanceReport({ rows, from, to, fees, days, partial, historyOk: Boolean(history), isWithdrawal, coverage });
  const feeText = history === null ? 'กำลังโหลด…' : history === false ? 'โหลดไม่สำเร็จ' : fees.toLocaleString('th-TH') + ' pt';
  return <section aria-label="สรุปการเงิน" className="space-y-3 text-xs text-[#334155]">
    <div className="flex flex-wrap items-center gap-2">
      {Object.entries({ today: 'วันนี้', week: 'สัปดาห์นี้', month: 'เดือนนี้', custom: 'กำหนดเอง', all: 'ทั้งหมด' }).map(([key, label]) =>
        <button key={key} aria-pressed={period === key} onClick={() => setPeriod(key)}
          className="rounded-lg border border-[#DCE3EC] px-3 py-2 aria-pressed:bg-[#4F46E5] aria-pressed:text-white">{label}</button>)}
      <span>กรุงเทพฯ (GMT+7)</span>
      <button onClick={exportPdf} disabled={invalid || history === null}
        className="ml-auto rounded-lg border border-[#4F46E5] px-3 py-2 font-semibold text-[#4F46E5] hover:bg-[#EEF2FF] disabled:opacity-40">
        ส่งออก PDF
      </button>
    </div>
    <div className="flex flex-wrap gap-3">
      {[from, to].map((value, i) => <label key={i}>{i ? 'ถึง' : 'จาก'}
        <input className="ml-2 rounded-lg border border-[#DCE3EC] p-2" type="date" value={value}
          onChange={e => { setCustom(i ? [from, e.target.value] : [e.target.value, to]); setPeriod('custom'); }} />
      </label>)}
    </div>
    {!invalid && period !== 'all' && (() => {
      const blockers = reportBlockers({ rows, coverage, historyOk: Boolean(history), partial });
      return blockers.length === 0
        ? <p className="rounded-lg border border-[#A3E3C6] bg-[#E6F8F0] px-3 py-2 text-[#047857] font-medium">ครบ ใช้ปิดยอดได้</p>
        : <p className="rounded-lg border border-[#F5B5B5] bg-[#FEF0F0] px-3 py-2 text-[#C81E1E] font-medium">ยังใช้ปิดยอดไม่ได้ · {blockers.join(' · ')}</p>;
    })()}
    {invalid ? <p role="alert">กรุณาระบุวันที่ให้ครบ โดยวันเริ่มต้นต้องไม่เกินวันสิ้นสุด</p> :
      <div className="grid sm:grid-cols-3 gap-px rounded-lg overflow-hidden border border-[#DCE3EC] bg-[#DCE3EC]">
        {[['ค่าธรรมเนียมเกม', feeText], ['ฝากสำเร็จ', deposits.toLocaleString('th-TH') + ' บาท'], ['จ่ายแล้ว', payouts.toLocaleString('th-TH') + ' บาท']].map(([label, value], i) =>
          <div key={label} className={i ? 'p-3 bg-white' : 'p-3 bg-[#EEF2FF] text-[#4F46E5]'}>{label}
            <strong className="block mt-1 text-xl tabular-nums">{value}</strong>
          </div>)}
      </div>}
    <p>ยอดรวมตามช่วงวันที่ ก่อนกรองตาราง · {coverageText(coverage)} · ค่าธรรมเนียมตามวันตัดสินที่ระบบเก็บไว้ ข้อมูลก่อนอัปเดตอาจไม่ครบ {partial && ' (พบวันที่ถึงขีดจำกัด 1,000 คู่)'}</p>
  </section>;
}
