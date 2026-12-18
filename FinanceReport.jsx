import { financeTotals, printFinanceReport } from './financePdf.js';

export function FinanceReport({ report, isWithdrawal }) {
  const { rows, period, setPeriod, from, to, setCustom, fees, partial, invalid, history, days, complete } = report;
  const { deposits, payouts } = financeTotals(rows, isWithdrawal);
  const exportPdf = () => printFinanceReport({ rows, from, to, fees, days, partial, historyOk: Boolean(history), isWithdrawal });
  const feeText = history === null ? 'กำลังโหลด…' : history === false ? 'โหลดไม่สำเร็จ' : fees.toLocaleString('th-TH') + ' pt';
  return <section aria-label="สรุปการเงิน" className="space-y-3 text-xs text-[#3B424C]">
    <div className="flex flex-wrap items-center gap-2">
      {Object.entries({ today: 'วันนี้', week: 'สัปดาห์นี้', month: 'เดือนนี้', custom: 'กำหนดเอง', all: 'ทั้งหมด' }).map(([key, label]) =>
        <button key={key} aria-pressed={period === key} onClick={() => setPeriod(key)}
          className="rounded-lg border border-[#D9DDE2] px-3 py-2 aria-pressed:bg-[#1E4DB7] aria-pressed:text-white">{label}</button>)}
      <span>กรุงเทพฯ (GMT+7)</span>
      <button onClick={exportPdf} disabled={invalid || history === null}
        className="ml-auto rounded-lg border border-[#1E4DB7] px-3 py-2 font-semibold text-[#1E4DB7] hover:bg-[#EEF4FF] disabled:opacity-40">
        ส่งออก PDF
      </button>
    </div>
    <div className="flex flex-wrap gap-3">
      {[from, to].map((value, i) => <label key={i}>{i ? 'ถึง' : 'จาก'}
        <input className="ml-2 rounded-lg border border-[#D9DDE2] p-2" type="date" value={value}
          onChange={e => { setCustom(i ? [from, e.target.value] : [e.target.value, to]); setPeriod('custom'); }} />
      </label>)}
    </div>
    {invalid ? <p role="alert">กรุณาระบุวันที่ให้ครบ โดยวันเริ่มต้นต้องไม่เกินวันสิ้นสุด</p> :
      <div className="grid sm:grid-cols-3 gap-px rounded-lg overflow-hidden border border-[#D9DDE2] bg-[#D9DDE2]">
        {[['ค่าธรรมเนียมเกม', feeText], ['ฝากสำเร็จ', deposits.toLocaleString('th-TH') + ' บาท'], ['จ่ายแล้ว', payouts.toLocaleString('th-TH') + ' บาท']].map(([label, value], i) =>
          <div key={label} className={i ? 'p-3 bg-white' : 'p-3 bg-[#EEF4FF] text-[#1E4DB7]'}>{label}
            <strong className="block mt-1 text-xl tabular-nums">{value}</strong>
          </div>)}
      </div>}
    <p>ยอดรวมตามช่วงวันที่ ก่อนกรองตาราง · {complete ? 'ธุรกรรมจากบันทึกถาวร ครบตั้งแต่วันที่เปิดใช้ (นับรายการจ่ายตามวันที่ยืนยันโอน)' : 'กำลังโหลดบันทึกถาวร ตอนนี้แสดงเฉพาะ 500 รายการล่าสุด'} · ค่าธรรมเนียมตามวันตัดสินที่ระบบเก็บไว้ ข้อมูลก่อนอัปเดตอาจไม่ครบ {partial && ' (พบวันที่ถึงขีดจำกัด 1,000 คู่)'}</p>
  </section>;
}
