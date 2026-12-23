import { useState, useEffect, useCallback, useRef } from 'react';
import { BankName } from './BankPicker.jsx';

/**
 * Two console panels that move money after a round:
 *
 *   CorrectionPanel  re-settles a round whose flight time was typed wrong.
 *                    Allowed until the first 20:00 (ICT) after it was settled,
 *                    the hour the admin starts transferring money by hand.
 *   PayoutPanel      the evening payout sheet. Each payout goes
 *                    จองยอด (points held) → เริ่มโอน (one console takes it and
 *                    only that console sees the account) → ยืนยันโอนแล้ว with
 *                    the bank's transfer reference. "ยังไม่ได้โอน" hands it
 *                    back; "ยกเลิก" (only before anyone starts) returns the
 *                    points. Two staff can no longer both send the same payout.
 *
 * Both take the console's own helpers as props so they look and behave like
 * the rest of App.jsx.
 */

/**
 * The console passes `run` and `addToast` as new functions on every render, and
 * it re-renders every few seconds while it polls. Depending on them directly
 * made each panel reload on every render, so the button flickered between
 * "กำลังโหลด" and "รีเฟรช" and the Worker was called non-stop. The ref always
 * holds the latest function without being a dependency.
 */
function useLatest(value) {
  const ref = useRef(value);
  useEffect(() => { ref.current = value; });
  return ref;
}

const fmt = (n) => Number(n || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });

/**
 * This console tab, so a payout taken here is not sent from another screen
 * too. Random per tab; kept in sessionStorage so a refresh keeps it. Where
 * storage is blocked, a random id for this page load (never a shared fixed
 * value: two such screens would look like one sender).
 */
const randomId = () => (typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID().replace(/-/g, '')
  : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`);
let pageDeviceId = '';
function consoleDeviceId() {
  try {
    let id = sessionStorage.getItem('rocket_console_device');
    if (!id || id.length < 16) {
      id = randomId();
      sessionStorage.setItem('rocket_console_device', id);
    }
    return id;
  } catch {
    if (!pageDeviceId) pageDeviceId = randomId();
    return pageDeviceId;
  }
}

/**
 * The request id for a reservation is kept until the server gives a clear
 * answer, so a timeout followed by a retry (or a page refresh) asks about the
 * same reservation instead of making a second one.
 */
const REQ_KEY = (playerId) => `rocket_payout_req_${playerId}`;
function payoutRequestId(playerId, amount) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(REQ_KEY(playerId)) || 'null');
    if (saved && saved.amount === amount && saved.id) return saved.id;
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(REQ_KEY(playerId), JSON.stringify({ id, amount }));
    return id;
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
}
const clearPayoutRequest = (playerId) => { try { sessionStorage.removeItem(REQ_KEY(playerId)); } catch { /* ignore */ } };
const hoursSince = (ts) => (Number(ts) > 0 ? (Date.now() - Number(ts)) / 3600000 : 0);
/** "14 ธ.ค. 16:05" in Bangkok time, for when a payout account was set. */
const when = (ts) => (Number(ts) > 0
  ? new Date(Number(ts)).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '-');
const clock = (ts) => new Date(ts).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Bangkok' });
const dayLabel = (ts) => new Date(ts).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' });

export function CorrectionPanel({ resultGroupField, run, ask, addToast, ui, onDone, refreshKey }) {
  const [rounds, setRounds] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState(null);
  const runRef = useLatest(run);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await runRef.current('adminListCorrectableRounds', []);
      setRounds(Array.isArray(res?.rounds) ? res.rounds : []);
    } catch (err) {
      console.error('adminListCorrectableRounds', err);
    } finally {
      setLoading(false);
    }
  }, [runRef]);

  // Started from a resolved promise so the effect itself sets no state.
  useEffect(() => { Promise.resolve().then(load); }, [load, refreshKey]);

  const correct = async (r) => {
    const ok = await ask({
      title: `แก้เวลาบิน “${r.name}”`,
      tone: 'danger',
      body: `ตอนนี้ใช้เวลา ${r.finalTime} วิ ตัดสินไป ${r.pairs} คู่`,
      items: [
        'ระบบดึงเงินที่จ่ายตามเวลาเดิมคืน แล้วจ่ายใหม่ตามเวลาที่ถูกต้อง',
        'ผู้เล่นที่ใช้เงินรางวัลไปแล้ว ยอดอาจติดลบ และเล่นต่อไม่ได้จนกว่าจะเติม',
        'กลุ่มที่เลือกได้รับการ์ดแก้ไขผล ผู้เล่นที่ยอดเปลี่ยนได้รับแจ้งทาง DM',
        `แก้ได้ถึง ${dayLabel(r.cutoff)} ${clock(r.cutoff)} น.`,
      ],
      fields: [
        {
          name: 'time',
          label: 'เวลาบินที่ถูกต้อง (วินาที)',
          type: 'number',
          inputMode: 'decimal',
          placeholder: String(r.finalTime),
          validate: (v) => (Number(v) > 0 ? (Number(v) === r.finalTime ? 'เป็นเวลาเดิม' : null) : 'กรอกเวลาบิน'),
        },
        resultGroupField,
      ],
      confirmLabel: 'แก้ผลและคำนวณใหม่',
    });
    if (!ok) return;
    setBusyKey(r.key);
    try {
      const res = await run('adminCorrectFlightTime', [r.key, Number(ok.values.time), null, ok.values.resultGroup]);
      if (!res || res.success === false) {
        addToast(`แก้ผลไม่สำเร็จ: ${res?.error || 'เกิดข้อผิดพลาด'}`, 'danger');
        return;
      }
      const neg = res.negative || [];
      addToast(
        `แก้ผล "${r.name}" ${res.oldTime} → ${res.newTime} วิ คำนวณใหม่ ${res.correctedCount} คู่ ปรับยอด ${(res.changes || []).length} คน` +
          (neg.length ? ` · ยอดติดลบ: ${neg.map((n) => `${n.name} ${fmt(n.balance)}`).join(', ')}` : ''),
        neg.length ? 'warning' : 'success'
      );
      await onDone?.();
      await load();
    } catch (err) {
      addToast(`แก้ผลไม่สำเร็จ: ${err.message || err}`, 'danger');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section aria-labelledby="correct-title" className={ui.panel}>
      <div className={ui.panelHead}>
        <div className="flex flex-col gap-0.5">
          <h2 id="correct-title" className={ui.h2}>แก้เวลาบิน (รอบที่ตัดสินแล้ว)</h2>
          <span className={ui.sub}>ใส่เวลาผิด แก้ได้จนถึง 20:00 น. ก่อนแอดมินโอนเงิน</span>
        </div>
        <button type="button" onClick={load} className={ui.secondary} disabled={loading}>
          {loading ? 'กำลังโหลด' : 'รีเฟรช'}
        </button>
      </div>
      {rounds.length === 0 ? (
        <p className="m-0 px-4 py-6 text-sm text-[#526077]">ยังไม่มีรอบที่แก้ได้</p>
      ) : (
        <div className="divide-y divide-[#E8EDF3]">
          {rounds.map((r) => (
            <div key={r.key} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-col">
                <span className="text-sm font-medium text-[#0F172A]">
                  {r.name}
                  {r.corrected && <span className={`${ui.chip} ml-2 bg-[#FFF7E6] text-[#92400E]`}>แก้ไขแล้ว</span>}
                </span>
                <span className="text-[12px] text-[#526077]">
                  เวลาบิน <span className="font-mono">{r.finalTime}</span> วิ · {r.pairs} คู่ · ตัดสิน {clock(r.settledAt)} · แก้ได้ถึง {dayLabel(r.cutoff)} {clock(r.cutoff)}
                </span>
              </div>
              <button type="button" onClick={() => correct(r)} disabled={busyKey === r.key} className={ui.secondary}>
                {busyKey === r.key ? 'กำลังคำนวณ' : 'แก้เวลาบิน'}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function PayoutPanel({ run, ask, addToast, ui, onDone, isSuper = false }) {
  const device = consoleDeviceId();
  const [sheet, setSheet] = useState({ players: [], paidToday: [], reserved: [] });
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const runRef = useLatest(run);
  const toastRef = useLatest(addToast);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await runRef.current('adminListPayouts', [device]);
      if (res?.success) setSheet({ players: res.players || [], paidToday: res.paidToday || [], paidTodayComplete: res.paidTodayComplete !== false, reserved: res.reserved || [], day: res.day });
      else if (res?.error) toastRef.current(res.error, 'danger');
    } catch (err) {
      toastRef.current(`โหลดรายการจ่ายเงินไม่สำเร็จ: ${err.message || err}`, 'danger');
    } finally {
      setLoading(false);
    }
  }, [runRef, toastRef, device]);

  useEffect(() => { Promise.resolve().then(load); }, [load]);

  const toPay = sheet.players.filter((p) => p.balance > 0);
  const negative = sheet.players.filter((p) => p.balance < 0);
  const totalToPay = toPay.reduce((a, p) => a + p.balance, 0);
  const totalPaid = sheet.paidToday.reduce((a, t) => a + t.amount, 0);
  const totalReserved = sheet.reserved.reduce((a, t) => a + t.amount, 0);

  // Money leaves to this account tonight. One set or changed in the last
  // 24 hours (perhaps from a LINE account someone else has taken over) is
  // shown with what it replaced, and the admin checks with the player first.
  const bankWarning = (p) => (p.bankFlag === 'changed'
    ? [`บัญชีนี้เพิ่งเปลี่ยนเมื่อ ${when(p.bankUpdatedAt)} โดย${p.bankUpdatedBy === 'admin' ? 'แอดมิน' : 'ผู้เล่น'} (เดิม ${p.previousBank?.bankName || ''} ${p.previousBank?.accountNumber || ''})`, 'โทรหรือทักผู้เล่นยืนยันบัญชีก่อนโอน']
    : p.bankFlag === 'new'
      ? [`บัญชีนี้เพิ่งแจ้งครั้งแรกเมื่อ ${when(p.bankUpdatedAt)}`, 'ตรวจชื่อบัญชีให้ตรงกับผู้เล่นก่อนโอน']
      : []);

  const call = async (fn, args, okText) => {
    try {
      const res = await run(fn, args);
      if (!res || res.success === false) {
        addToast(res?.error || 'เกิดข้อผิดพลาด', 'danger');
        return null;
      }
      if (okText) addToast(okText, 'success');
      return res;
    } catch (err) {
      addToast(`ติดต่อระบบไม่สำเร็จ: ${err.message || err} — รีเฟรชแล้วตรวจสถานะก่อนทำซ้ำ`, 'danger');
      return null;
    }
  };

  // The transfer itself. Only the console that took the payout gets here.
  const transferDialog = async (t, dest, attemptId) => {
    const ok = await ask({
      title: `โอน ${fmt(t.amount)} บาท ให้ ${t.name}`,
      body: `${dest.bankName || ''} ${dest.accountNumber || ''}\n${dest.accountName || ''}`,
      items: [
        'รายการนี้ล็อกไว้ที่หน้าจอนี้ คนอื่นโอนซ้ำไม่ได้',
        'โอนตามบัญชีนี้ แล้วกรอกเลขอ้างอิงจากแอปธนาคาร',
        'ถ้ายังไม่ได้โอน กด "ยังไม่ได้โอน" เพื่อปล่อยรายการ',
      ],
      fields: [{
        name: 'ref',
        label: 'เลขอ้างอิงการโอน',
        type: 'text',
        placeholder: 'จากสลิปของแอปธนาคาร',
        validate: (v) => (String(v).replace(/[^0-9A-Za-z]/g, '').length >= 6 ? null : 'กรอกเลขอ้างอิงอย่างน้อย 6 ตัว'),
      }],
      confirmLabel: 'ยืนยันโอนแล้ว',
      extraAction: { label: 'ยังไม่ได้โอน', value: 'release' },
      cancelLabel: 'ปิด (ยังล็อกไว้)',
    });
    if (!ok) return;
    setBusyId(t.id);
    try {
      if (ok.action === 'release') {
        await call('adminReleasePayout', [t.id, device, attemptId], 'ปล่อยรายการแล้ว ยังจองยอดไว้');
      } else {
        await call('adminCompletePayout', [t.id, device, attemptId, ok.values.ref], `ยืนยันโอน ${fmt(t.amount)} บาท ให้ ${t.name} แล้ว`);
        await onDone?.();
      }
    } finally {
      setBusyId(null);
      await load();
    }
  };

  // Take a reserved payout for this console, then show where to send it.
  const startPayout = async (t) => {
    setBusyId(t.id);
    let res;
    try {
      res = await call('adminStartPayout', [t.id, device]);
    } finally {
      setBusyId(null);
    }
    await load();
    if (res?.destination && res.attemptId) await transferDialog(t, res.destination, res.attemptId);
  };

  const cancelPayout = async (t) => {
    const sure = await ask({
      title: `ยกเลิกการจอง ${fmt(t.amount)} บาท ของ ${t.name}?`,
      tone: 'danger',
      items: ['ยกเลิกได้เฉพาะรายการที่ยังไม่มีใครเริ่มโอน แต้มคืนเข้ายอดผู้เล่นทันที'],
      typeToConfirm: 'ยังไม่ได้โอน',
      confirmLabel: 'ยกเลิก คืนแต้ม',
    });
    if (!sure) return;
    setBusyId(t.id);
    try {
      if (await call('adminCancelPayout', [t.id, device, 'ยกเลิกจากหน้าจ่ายเงิน'], `ยกเลิกแล้ว คืน ${fmt(t.amount)} pt ให้ ${t.name}`)) await onDone?.();
    } finally {
      setBusyId(null);
      await load();
    }
  };

  // Super Admin only, for a transfer another screen took (e.g. that screen was
  // closed). Check the bank statement first; what it showed is recorded. Both
  // actions name the attempt shown here, so they do nothing if the payout has
  // been started again since.
  const noteField = {
    name: 'note',
    label: 'สิ่งที่เห็นในรายการเดินบัญชี',
    type: 'text',
    placeholder: 'เช่น ไม่มีรายการเงินออก 18/12 ถึง 21:30',
    validate: (v) => (String(v).trim().length >= 10 ? null : 'เขียนอย่างน้อย 10 ตัวอักษร'),
  };
  const superResolve = async (t) => {
    const ok = await ask({
      title: `รายการที่ ${t.sendingBy} กำลังโอน ${fmt(t.amount)} บาท ให้ ${t.name}`,
      tone: 'danger',
      items: [
        'เปิดรายการเดินบัญชีธนาคารก่อน',
        'มีรายการเงินออกยอดนี้แล้ว: กรอกเลขอ้างอิงแล้วกด "โอนแล้ว"',
        'ไม่มีรายการเงินออก: กด "ยังไม่ได้โอน" รายการจะกลับไปรอโอน',
      ],
      fields: [
        { name: 'ref', label: 'เลขอ้างอิงการโอน (ถ้าโอนแล้ว)', type: 'text', placeholder: 'จากรายการเดินบัญชี' },
        noteField,
      ],
      confirmLabel: 'โอนแล้ว บันทึก',
      extraAction: { label: 'ยังไม่ได้โอน', value: 'release' },
      cancelLabel: 'ปิด',
    });
    if (!ok) return;
    if (String(ok.values.note || '').trim().length < 10) {
      addToast('เขียนสิ่งที่เห็นในรายการเดินบัญชีอย่างน้อย 10 ตัวอักษร', 'danger');
      return;
    }
    setBusyId(t.id);
    try {
      if (ok.action === 'release') {
        await call('adminReleasePayout', [t.id, device, t.attemptId, null, ok.values.note], 'ปล่อยรายการแล้ว ยังจองยอดไว้');
      } else if (String(ok.values.ref || '').replace(/[^0-9A-Za-z]/g, '').length < 6) {
        addToast('กรอกเลขอ้างอิงการโอนอย่างน้อย 6 ตัว ก่อนบันทึกว่าโอนแล้ว', 'danger');
      } else {
        await call('adminCompletePayout', [t.id, device, t.attemptId, ok.values.ref, ok.values.note], `บันทึกการโอน ${fmt(t.amount)} บาท ให้ ${t.name} แล้ว`);
        await onDone?.();
      }
    } finally {
      setBusyId(null);
      await load();
    }
  };

  // Step 1, before any money moves: hold the points and fix the account.
  const reservePayout = async (p) => {
    const warn = bankWarning(p);
    const ok = await ask({
      title: `จองยอดโอนให้ ${p.name}`,
      body: `${p.bankName} ${p.accountNumber} · ${p.accountName}`,
      items: [
        ...warn,
        `ยอดคงเหลือ ${fmt(p.balance)} pt`,
        'จองยอดก่อนโอน ระบบหักแต้มไว้ แล้วหน้าจอนี้จะได้สิทธิ์โอนรายการนี้คนเดียว',
      ],
      ...(warn.length > 0 ? { tone: 'danger', typeToConfirm: 'ยืนยันบัญชี' } : {}),
      fields: [{
        name: 'amount',
        label: 'ยอดที่จะโอน (บาท)',
        type: 'number',
        inputMode: 'decimal',
        defaultValue: String(Math.round(p.balance * 100) / 100),
        validate: (v) => {
          const n = Number(v);
          if (!(n > 0) || Math.abs(Math.round(n * 100) - n * 100) > 1e-6) return 'กรอกยอดมากกว่า 0 ทศนิยมไม่เกิน 2 ตำแหน่ง';
          if (n > p.balance + 1e-9) return 'มากกว่ายอดคงเหลือ';
          return null;
        },
      }],
      confirmLabel: 'จองยอด',
    });
    if (!ok) return;
    const amount = Number(ok.values.amount);
    const requestId = payoutRequestId(p.playerId, amount);
    setBusyId(p.playerId);
    let payout;
    try {
      // p.destRev = the account version shown in this dialog; the server
      // refuses if the player's account has changed since.
      let res = await run('adminReservePayout', [p.playerId, amount, requestId, warn.length > 0, p.destRev]);
      if (res && res.needsConfirm === 'destination_changed') {
        // Nothing was held. Show the new account and ask from the start.
        clearPayoutRequest(p.playerId);
        addToast(`บัญชีรับเงินของ ${p.name} เปลี่ยนไประหว่างนี้${res.destination ? ` เป็น ${res.destination.bankName} ${res.destination.accountNumber}` : ''} ยังไม่ได้จองยอด ตรวจแล้วกดจองใหม่`, 'danger');
        return;
      }
      if (res && res.needsConfirm === 'recent_bank_change') {
        const again = await ask({
          title: `บัญชีของ ${p.name} เพิ่งเปลี่ยน`,
          items: [...bankWarning({ ...p, ...res }), 'ยังไม่ได้จองยอด ตรวจบัญชีใหม่ก่อน'],
          tone: 'danger',
          typeToConfirm: 'ยืนยันบัญชี',
          confirmLabel: 'จองยอด',
        });
        if (!again) { clearPayoutRequest(p.playerId); return; }
        res = await run('adminReservePayout', [p.playerId, amount, requestId, true, p.destRev]);
        if (res && res.needsConfirm === 'destination_changed') {
          clearPayoutRequest(p.playerId);
          addToast(`บัญชีรับเงินของ ${p.name} เปลี่ยนอีกครั้ง ยังไม่ได้จองยอด ตรวจแล้วกดจองใหม่`, 'danger');
          return;
        }
      }
      // A clear answer from the server: the saved request id is done with.
      clearPayoutRequest(p.playerId);
      if (!res || res.success === false) {
        addToast(`จองยอดไม่สำเร็จ: ${res?.error || 'เกิดข้อผิดพลาด'}`, 'danger');
        return;
      }
      payout = res.payout;
      await onDone?.();
    } catch (err) {
      // No answer: keep the request id so a retry finds this reservation.
      addToast(`ติดต่อระบบไม่สำเร็จ: ${err.message || err} — กดจองยอดอีกครั้งด้วยยอดเดิม ระบบจะไม่จองซ้ำ`, 'danger');
      return;
    } finally {
      setBusyId(null);
      await load();
    }
    if (!payout) return;
    const view = { id: payout.id, name: payout.playerName, amount: Number(payout.requestedAmount) || 0 };
    // A retried request may find a reservation that is already finished.
    if (payout.status === 'success') {
      addToast(`รายการนี้โอนเสร็จแล้ว (อ้างอิง ${payout.receiptRef || '-'})`, 'info');
    } else if (payout.status === 'rejected') {
      addToast('รายการนี้ถูกยกเลิกไปแล้ว', 'info');
    } else if (payout.status === 'sending') {
      addToast('รายการนี้มีคนเริ่มโอนอยู่แล้ว ดูในรายการรอโอน', 'warning');
    } else {
      await startPayout(view);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <section className={`${ui.panel} p-4 grid grid-cols-1 sm:grid-cols-3 gap-4`}>
        <div className="flex flex-col gap-0.5">
          <span className="text-[12px] text-[#526077]">ต้องโอนวันนี้</span>
          <span className="font-mono tabular-nums text-xl font-medium text-[#0F172A]">{fmt(totalToPay)} บาท</span>
          <span className="text-[12px] text-[#526077]">{toPay.length} คน</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-[12px] text-[#526077]">โอนแล้ววันนี้</span>
          <span className="font-mono tabular-nums text-xl font-medium text-[#0F172A]">{fmt(totalPaid)} บาท</span>
          <span className="text-[12px] text-[#526077]">{sheet.paidToday.length} รายการ</span>
          {sheet.paidTodayComplete === false && (
            <span className="text-[12px] text-[#C81E1E]">ยอดวันนี้อาจไม่ครบ (บันทึกเริ่มหลังเที่ยงคืน หรือหาบางรายการไม่พบ)</span>
          )}
        </div>
        {sheet.reserved.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] text-[#92400E]">จองแล้ว รอยืนยันโอน</span>
            <span className="font-mono tabular-nums text-xl font-medium text-[#92400E]">{fmt(totalReserved)} บาท</span>
            <span className="text-[12px] text-[#526077]">{sheet.reserved.length} รายการ</span>
          </div>
        )}
        <div className="flex flex-col gap-0.5">
          <span className="text-[12px] text-[#526077]">รอบโอน</span>
          <span className="text-sm text-[#0F172A]">ทุกวันหลัง 20:00 น.</span>
          <span className="text-[12px] text-[#526077]">หลัง 20:00 แก้เวลาบินรอบก่อนหน้าไม่ได้แล้ว</span>
        </div>
      </section>

      <section aria-labelledby="payout-title" className={ui.panel}>
        <div className={ui.panelHead}>
          <h2 id="payout-title" className={ui.h2}>รายการจ่ายเงิน</h2>
          <button type="button" onClick={load} className={ui.secondary} disabled={loading}>{loading ? 'กำลังโหลด' : 'รีเฟรช'}</button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[640px]">
            <thead className="border-b border-[#DCE3EC]">
              <tr>
                <th className={ui.th}>ผู้เล่น</th>
                <th className={ui.th}>บัญชีรับเงิน</th>
                <th className={`${ui.th} text-right`}>ยอดคงเหลือ</th>
                <th className={ui.th}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E8EDF3]">
              {toPay.length === 0 ? (
                <tr><td colSpan={4} className="py-10 text-center text-sm text-[#526077]">ไม่มีผู้เล่นที่มียอดค้าง</td></tr>
              ) : toPay.map((p) => (
                <tr key={p.playerId}>
                  <td className={ui.td}>
                    <div className="font-medium">{p.name}</div>
                    <div className="text-[12px] text-[#64748B] font-mono">{p.playerId}</div>
                  </td>
                  <td className={ui.td}>
                    {p.hasAccount ? (
                      <div className="flex flex-col gap-1">
                        {/* Masked here; the full number is shown after "เริ่มโอน". */}
                        <div>
                          <div><BankName name={p.bankName} /> <span className="font-mono">{p.accountNumber}</span></div>
                          <div className="text-[12px] text-[#526077]">{p.accountName}</div>
                        </div>
                        {p.bankFlag === 'changed' && (
                          <div className="text-[12px] text-[#C81E1E]">
                            <span className={`${ui.chip} bg-[#FDDADA] text-[#A31616]`}>เปลี่ยนบัญชี {when(p.bankUpdatedAt)}</span>
                            <span className="ml-1.5">เดิม {p.previousBank?.bankName} <span className="font-mono">{p.previousBank?.accountNumber}</span></span>
                          </div>
                        )}
                        {p.bankFlag === 'new' && (
                          <span className={`${ui.chip} bg-[#FDE9C0] text-[#92400E] self-start`}>บัญชีใหม่ {when(p.bankUpdatedAt)}</span>
                        )}
                      </div>
                    ) : (
                      <span className={`${ui.chip} bg-[#FDDADA] text-[#A31616]`}>ยังไม่แจ้งบัญชี</span>
                    )}
                  </td>
                  <td className={`${ui.td} text-right font-mono tabular-nums font-semibold`}>{fmt(p.balance)}</td>
                  <td className={`${ui.td} text-right`}>
                    <button type="button" onClick={() => reservePayout(p)} disabled={busyId === p.playerId || !p.hasAccount} className={ui.primary}>
                      {busyId === p.playerId ? 'กำลังจองยอด' : 'จองยอดโอน'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {sheet.reserved.length > 0 && (
        <section aria-labelledby="reserved-title" className={`${ui.panel} border-[#F3CB82]`}>
          <div className={ui.panelHead}>
            <h2 id="reserved-title" className={ui.h2}>จองยอดแล้ว รอโอน</h2>
            <span className={ui.sub}>แต้มหักไว้แล้ว รายการที่ค้างเกิน 24 ชม. ต้องตรวจกับบัญชีธนาคาร</span>
          </div>
          <div className="divide-y divide-[#E8EDF3]">
            {sheet.reserved.map((t) => {
              const age = hoursSince(t.sendingAt || t.createdAt);
              const old = age >= 24;
              return (
                <div key={t.id} className="px-4 py-2.5 flex flex-wrap items-center gap-3 text-sm">
                  <span className="flex-1 min-w-[180px]">
                    <span className="font-medium">{t.name}</span>
                    <span className="block text-[12px] text-[#526077]">
                      {t.destination?.bankName && <BankName name={t.destination.bankName} size={18} />} <span className="font-mono">{t.destination?.accountNumber}</span>
                    </span>
                    <span className={`block text-[12px] ${old ? 'text-[#C81E1E] font-semibold' : age >= 12 ? 'text-[#92400E]' : 'text-[#526077]'}`}>
                      {t.status === 'sending'
                        ? `กำลังโอนโดย ${t.mine ? 'หน้าจอนี้' : t.sendingBy} · ${when(t.sendingAt)}`
                        : `จองเมื่อ ${when(t.createdAt)}`}
                      {old ? ' · ค้างเกิน 24 ชม.' : ''}
                    </span>
                  </span>
                  <span className="font-mono tabular-nums font-semibold">{fmt(t.amount)} บาท</span>
                  {t.status === 'reserved' && (
                    <>
                      <button type="button" onClick={() => startPayout(t)} disabled={busyId === t.id} className={ui.primary}>
                        {busyId === t.id ? 'กำลังบันทึก' : 'เริ่มโอน'}
                      </button>
                      <button type="button" onClick={() => cancelPayout(t)} disabled={busyId === t.id} className={ui.secondary}>ยกเลิก</button>
                    </>
                  )}
                  {t.status === 'sending' && t.mine && (
                    <button type="button" onClick={() => startPayout(t)} disabled={busyId === t.id} className={ui.primary}>
                      {busyId === t.id ? 'กำลังบันทึก' : 'โอนต่อ / ยืนยัน'}
                    </button>
                  )}
                  {t.status === 'sending' && !t.mine && isSuper && (
                    <button type="button" onClick={() => superResolve(t)} disabled={busyId === t.id} className={ui.secondary}>ตรวจกับบัญชีธนาคาร</button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {negative.length > 0 && (
        <section aria-labelledby="neg-title" className={`${ui.panel} border-[#F5B5B5]`}>
          <div className={ui.panelHead}>
            <h2 id="neg-title" className={ui.h2}>ยอดติดลบ (จากการแก้ผล)</h2>
            <span className={ui.sub}>เล่นต่อไม่ได้จนกว่าจะเติมเครดิต</span>
          </div>
          <div className="divide-y divide-[#E8EDF3]">
            {negative.map((p) => (
              <div key={p.playerId} className="px-4 py-2.5 flex items-center justify-between text-sm">
                <span>{p.name} <span className="text-[#64748B] font-mono text-[12px]">{p.playerId}</span></span>
                <span className="font-mono tabular-nums text-[#C81E1E] font-semibold">{fmt(p.balance)} pt</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {sheet.paidToday.length > 0 && (
        <section aria-labelledby="paid-title" className={ui.panel}>
          <div className={ui.panelHead}>
            <h2 id="paid-title" className={ui.h2}>โอนแล้ววันนี้</h2>
          </div>
          <div className="divide-y divide-[#E8EDF3]">
            {sheet.paidToday.map((t) => (
              <div key={t.id} className="px-4 py-2.5 flex items-center justify-between text-sm">
                <span className="text-[#64748B] font-mono">{t.paidAt ? clock(t.paidAt) : t.timestamp}</span>
                <span className="flex-1 px-3">{t.name}{t.receiptRef ? <span className="ml-2 text-[12px] text-[#64748B] font-mono">อ้างอิง {t.receiptRef}</span> : null}</span>
                <span className="font-mono tabular-nums">{fmt(t.amount)} บาท</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
