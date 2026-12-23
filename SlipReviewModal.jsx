import { useState, useEffect, useRef } from 'react';
import { slipMessageId, storedBankRef, isWithdrawalTx } from './slipRefs.js';

/**
 * Pending deposit / withdrawal detail.
 *
 * Shows the slip image the player actually sent (fetched from LINE through
 * getDmImage), lets the admin run it through the slip scanner again, or type
 * the amount they checked against the bank statement before approving.
 * There is no drawn "sample slip" here on purpose: the admin must only ever
 * see what the player sent.
 *
 * Props: tx, run (runBackendFunction), onClose,
 * onApprove(txId, amount|undefined, bankRef|undefined, accountConfirmed), onReject(txId, reason),
 * onRescanned(result).
 *
 * Every deposit approval locks the slip's bank reference so one transfer is
 * credited once. A slip the scanner could not read has no reference on
 * record, so the admin types the one printed on the slip. A slip whose
 * reference was already credited (slipDuplicate) can only be rejected.
 */

const fmt = (n) => Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function SlipReviewModal({ tx, run, onClose, onApprove, onReject, onRescanned }) {
  const isWithdrawal = isWithdrawalTx(tx);
  const messageId = isWithdrawal ? '' : slipMessageId(tx);
  const stored = Number(tx.requestedAmount) || 0;
  const verified = tx.slipVerified === true && stored > 0;
  const pending = tx.status === 'escalated';
  const duplicate = !isWithdrawal && tx.slipDuplicate === true;
  const needsRef = !isWithdrawal && !storedBankRef(tx);

  const [img, setImg] = useState(null);
  const [imgErr, setImgErr] = useState('');
  const [amount, setAmount] = useState(stored > 0 ? String(stored) : '');
  const [bankRef, setBankRef] = useState('');
  const [busy, setBusy] = useState('');
  // An entry held before slips recorded their account: the admin confirms
  // the player now holding the account is the one who sent the slip.
  const [accountConfirmed, setAccountConfirmed] = useState(false);
  const [msg, setMsg] = useState(null);

  // The parent passes a new `run` on every render; the slip image should load
  // once per slip, so the effect reads the latest one through a ref.
  const runRef = useRef(run);
  useEffect(() => { runRef.current = run; }, [run]);

  useEffect(() => {
    if (!messageId) return;
    let live = true;
    runRef.current('getDmImage', [messageId])
      .then((res) => {
        if (!live) return;
        if (res?.success && res.dataUrl) setImg(res.dataUrl);
        else setImgErr(res?.error || 'โหลดรูปสลิปไม่สำเร็จ');
      })
      .catch((e) => live && setImgErr(e?.message || 'โหลดรูปสลิปไม่สำเร็จ'));
    return () => { live = false; };
  }, [messageId]);

  const typed = Number(amount);
  const cleanRef = bankRef.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const refOk = !needsRef || cleanRef.length >= 8;
  const needsAccountConfirm = !isWithdrawal && !(tx.accountRef && typeof tx.accountRef === 'object');
  const amountOk = !duplicate && refOk && (!needsAccountConfirm || accountConfirmed) && (isWithdrawal || verified || (Number.isFinite(typed) && typed > 0));
  const approveAmount = isWithdrawal ? stored : verified ? stored : typed;

  const rescan = async () => {
    setBusy('rescan');
    setMsg(null);
    try {
      const res = await run('adminRescanSlip', [tx.id]);
      if (res?.success) {
        onRescanned?.(res);
        return;
      }
      setMsg({ tone: 'error', text: res?.error || 'ตรวจสลิปไม่สำเร็จ' });
    } catch (e) {
      setMsg({ tone: 'error', text: e?.message || 'ตรวจสลิปไม่สำเร็จ' });
    } finally {
      setBusy('');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 font-sans"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-white rounded-lg w-full max-w-3xl overflow-hidden border border-[#DCE3EC] max-h-[92vh] flex flex-col">
        <div
          className="px-6 py-4 flex items-start justify-between gap-4"
          style={{ backgroundColor: isWithdrawal ? '#B4400F' : '#047857', color: '#ffffff' }}
        >
          <div className="min-w-0">
            <h3 className="font-semibold text-base flex flex-wrap items-center gap-2" style={{ color: '#ffffff' }}>
              {isWithdrawal ? 'รายละเอียดการจ่ายเงิน' : 'รายละเอียดการแจ้งสลิปเติมเงิน'}
              <span className="px-2 py-0.5 rounded font-mono text-xs" style={{ backgroundColor: 'rgba(255,255,255,0.18)', color: '#ffffff' }}>{tx.id}</span>
            </h3>
            <p className="text-xs mt-0.5" style={{ color: 'rgba(255,255,255,0.9)' }}>ผู้เล่น: {tx.playerName} ({tx.playerId})</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิด"
            className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center font-bold"
            style={{ backgroundColor: 'rgba(255,255,255,0.18)', color: '#ffffff' }}
          >
            ✕
          </button>
        </div>

        <div className="p-6 overflow-y-auto flex-1 text-xs text-[#0F172A]">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="flex justify-center">
              {isWithdrawal ? (
                <div className="w-full bg-[#F8FAFC] border border-[#F5B5B5] rounded-lg p-4 text-center space-y-3">
                  <span className="text-[12px] text-[#C81E1E] font-semibold bg-[#FDDADA] px-2 py-0.5 rounded-md">จ่ายเงิน</span>
                  <h4 className="text-2xl font-semibold text-[#C81E1E] font-mono">-{fmt(stored)} THB</h4>
                  <div className="bg-white border border-[#F5B5B5] rounded-lg p-2 text-[12px] text-[#C81E1E] font-bold">
                    {String(tx.reviewReason || '').replace('Withdrawal request to ', '')}
                  </div>
                </div>
              ) : img ? (
                <a href={img} target="_blank" rel="noreferrer" title="เปิดรูปเต็ม" className="block">
                  <img src={img} alt="สลิปที่ผู้เล่นส่งมา" className="max-h-[60vh] w-auto rounded-md border border-[#DCE3EC] bg-white" />
                </a>
              ) : (
                <div className="w-full min-h-[240px] rounded-lg border border-dashed border-[#C3CDDA] bg-[#F8FAFC] flex items-center justify-center p-4 text-center text-[13px] text-[#526077]">
                  {!messageId ? 'รายการนี้ไม่มีรูปสลิปเก็บไว้' : imgErr || 'กำลังโหลดรูปสลิป…'}
                </div>
              )}
            </div>

            <div className="space-y-3">
              <div className="bg-[#F8FAFC] p-3.5 rounded-lg border border-[#DCE3EC] space-y-2">
                <div className="flex justify-between items-center border-b border-[#DCE3EC] pb-2">
                  <span className="text-[#526077] font-bold">สถานะ</span>
                  {tx.status === 'success' && <span className="badge-success px-2 py-0.5 rounded-lg font-bold">อนุมัติแล้ว</span>}
                  {tx.status === 'escalated' && <span className="badge-warning px-2 py-0.5 rounded-lg font-bold">รอแอดมินตรวจ</span>}
                  {tx.status === 'rejected' && <span className="badge-high px-2 py-0.5 rounded-lg font-bold">ปฏิเสธแล้ว</span>}
                </div>
                <div className="space-y-1 text-[12px]">
                  <div><span className="text-[#64748B]">ยอดในรายการ:</span> <strong className="font-mono">{stored > 0 ? `${fmt(stored)} THB` : 'ยังไม่มียอด'}</strong>{verified && <span className="ml-1 text-[#047857] font-bold">(ตรวจสลิปแล้ว)</span>}</div>
                  <div><span className="text-[#64748B]">เลขอ้างอิง:</span> <strong className="font-mono break-all">{tx.slipRef || '-'}</strong></div>
                  <div><span className="text-[#64748B]">เวลา:</span> <strong className="font-mono">{tx.timestamp}</strong></div>
                  <div><span className="text-[#64748B]">หมายเหตุ:</span> <span className="text-[#C81E1E] break-words">{tx.reviewReason}</span></div>
                </div>
              </div>

              {pending && !isWithdrawal && messageId && (
                <div className="rounded-lg border border-[#DCE3EC] p-3.5 space-y-2">
                  <p className="text-[12px] text-[#334155]">
                    ส่งรูปนี้ให้ระบบตรวจสลิปอีกครั้ง ถ้าผ่านจะเติมเครดิตตามยอดในสลิปทันที และสลิปเดียวกันจะเติมซ้ำไม่ได้
                  </p>
                  <button
                    type="button"
                    onClick={rescan}
                    disabled={!!busy}
                    className="w-full min-h-[38px] rounded-lg bg-[#047857] hover:bg-[#065F46] text-white text-[13px] font-semibold disabled:opacity-50"
                  >
                    {busy === 'rescan' ? 'กำลังตรวจสลิป…' : 'ตรวจสลิปอีกครั้ง'}
                  </button>
                </div>
              )}

              {pending && !isWithdrawal && !verified && (
                <div className="rounded-lg border border-[#DCE3EC] p-3.5 space-y-2">
                  <label className="block text-[12px] font-bold text-[#334155]" htmlFor="slip-amount">
                    หรือกรอกยอดที่ตรวจกับบัญชีธนาคารแล้ว (บาท)
                  </label>
                  <input
                    id="slip-amount"
                    type="number"
                    inputMode="decimal"
                    min="1"
                    step="0.01"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="เช่น 500"
                    className="w-full min-h-[38px] px-3 rounded-lg border border-[#C3CDDA] font-mono text-[14px]"
                  />
                </div>
              )}

              {pending && needsRef && !duplicate && (
                <div className="rounded-lg border border-[#DCE3EC] p-3.5 space-y-2">
                  <label className="block text-[12px] font-bold text-[#334155]" htmlFor="slip-ref">
                    เลขอ้างอิงจากสลิป (เลขที่รายการ)
                  </label>
                  <input
                    id="slip-ref"
                    type="text"
                    autoComplete="off"
                    value={bankRef}
                    onChange={(e) => setBankRef(e.target.value)}
                    placeholder="เช่น 015073144041ATF00999"
                    className="w-full min-h-[38px] px-3 rounded-lg border border-[#C3CDDA] font-mono text-[14px]"
                  />
                  <p className="text-[12px] text-[#526077]">พิมพ์ให้ตรงกับสลิป และตรวจว่ามีรายการเงินเข้าในบัญชีธนาคารจริงก่อนอนุมัติ สลิปเดียวกันอนุมัติได้ครั้งเดียว</p>
                </div>
              )}

              {pending && duplicate && (
                <div className="rounded-lg px-3 py-2 text-[12px] font-medium bg-[#FEF0F0] text-[#C81E1E] border border-[#F5B5B5]">
                  สลิปนี้ (เลขอ้างอิง {tx.slipRef}) ถูกเติมเครดิตไปแล้ว อนุมัติซ้ำไม่ได้ กดปฏิเสธรายการ
                </div>
              )}

              {tx.slipInvalid === true && (
                <div className="rounded-lg px-3 py-2 text-[12px] font-medium bg-[#FEF0F0] text-[#C81E1E] border border-[#F5B5B5]">
                  สลิปนี้โอนเข้าบัญชีที่ไม่ใช่บัญชีรับฝากของเรา ระบบปฏิเสธแล้ว ไม่เติมเครดิต
                </div>
              )}

              {msg && (
                <div className={`rounded-lg px-3 py-2 text-[12px] font-medium ${msg.tone === 'error' ? 'bg-[#FEF0F0] text-[#C81E1E] border border-[#F5B5B5]' : 'bg-[#E6F8F0] text-[#047857] border border-[#A3E3C6]'}`}>
                  {msg.text}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="px-6 py-3 bg-[#F8FAFC] border-t border-[#DCE3EC] flex flex-wrap justify-between items-center gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 border border-[#C3CDDA] rounded-lg text-[#334155] font-bold text-xs hover:bg-[#F1F5F9]"
          >
            ปิดหน้าต่าง
          </button>
          {pending && needsAccountConfirm && (
            <label className="flex items-start gap-2 text-[12px] text-[#334155] max-w-[320px]">
              <input type="checkbox" checked={accountConfirmed} onChange={(e) => setAccountConfirmed(e.target.checked)} className="mt-0.5" />
              <span>รายการนี้ค้างมาจากก่อนระบบบันทึกรุ่นบัญชี ตรวจแล้วว่าผู้เล่นตอนนี้คือคนที่ส่งสลิปนี้</span>
            </label>
          )}
          {pending && (
            <div className="flex gap-2">
              <button
                type="button"
                disabled={!!busy}
                onClick={() => onReject(tx.id, isWithdrawal ? 'ปฏิเสธคำขอและส่งแต้มคืนเข้าบัญชี' : 'ปฏิเสธเนื่องจากไม่มียอดโอนจริง')}
                className="px-4 py-2 bg-[#FEF0F0] border border-[#F5B5B5] hover:bg-[#C81E1E] text-[#C81E1E] hover:text-white rounded-lg text-xs font-bold disabled:opacity-50"
              >
                ✕ ปฏิเสธรายการ
              </button>
              <button
                type="button"
                disabled={!!busy || !amountOk}
                onClick={() => onApprove(tx.id, isWithdrawal || verified ? undefined : typed, needsRef ? bankRef.trim() : undefined, needsAccountConfirm && accountConfirmed)}
                className="px-5 py-2 bg-[#047857] hover:bg-[#065F46] text-white rounded-lg text-xs font-semibold disabled:opacity-40"
              >
                {duplicate ? 'อนุมัติไม่ได้ (สลิปซ้ำ)' : !refOk ? 'กรอกเลขอ้างอิงก่อนอนุมัติ' : needsAccountConfirm && !accountConfirmed ? 'ติ๊กยืนยันผู้รับก่อนอนุมัติ' : amountOk ? `อนุมัติ ${fmt(approveAmount)} THB` : 'กรอกยอดก่อนอนุมัติ'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
