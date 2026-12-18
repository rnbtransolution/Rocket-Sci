import { useEffect, useState } from 'react';

const dayMs = 86400000;
export const thaiDay = (time = Date.now()) => new Date(Number(time) + 7 * 3600000).toISOString().slice(0, 10);
const stamp = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'Asia/Bangkok', day: '2-digit', month: 'short', year: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
/**
 * When an entry counts in the cash reports: a payout on the day the transfer
 * was confirmed (paidAt), everything else when it was created. The payout
 * panel and the PDF use the same rule, so a payout reserved at 23:55 and
 * confirmed at 00:05 lands on the same day in both. Entries from before
 * paidAt existed fall back to createdAt.
 */
export const txTime = tx => Number(tx.paidAt) || Number(tx.createdAt) || 0;
export const txStamp = tx => txTime(tx) ? stamp.format(txTime(tx)) : tx.timestamp;

export function dateRange(period, today, custom) {
  const midnight = Date.parse(today);
  const monday = midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * dayMs;
  if (period === 'week') return [thaiDay(monday), today];
  if (period === 'month') return [today.slice(0, 8) + '01', today];
  if (period === 'custom') return custom;
  if (period === 'all') return ['', ''];
  return [today, today];
}

export function useFinanceReport(enabled, backend, transactions) {
  const [period, setPeriod] = useState('today');
  const [custom, setCustom] = useState(() => [thaiDay(), thaiDay()]);
  const [history, setHistory] = useState(null);
  const [today, setToday] = useState(thaiDay);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false, timer;
    async function refresh() {
      setToday(thaiDay());
      try {
        const result = await backend.current('adminCommissionHistory', []);
        if (!stopped) setHistory(result?.days || false);
      } catch {
        if (!stopped) setHistory(false);
      }
      if (!stopped) timer = setTimeout(refresh, 15000);
    }
    refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [enabled, backend]);

  const [from, to] = dateRange(period, today, custom);
  const invalid = period === 'custom' && (!from || !to || from > to);
  const includes = day => !invalid && (!from || day >= from) && (!to || day <= to);

  // The dashboard list holds only recent entries; a dated period is read from
  // the permanent ledger records instead. Until that answer arrives (or if it
  // fails) the recent list is used and `complete` is false.
  const [ranged, setRanged] = useState(null);
  useEffect(() => {
    if (!enabled || invalid || !from || !to) return;
    let live = true;
    const load = async () => {
      try {
        const res = await backend.current('adminTransactionsForRange', [from, to]);
        if (!live) return;
        if (res?.success) {
          setRanged({
            key: `${from}|${to}`,
            rows: res.transactions || [],
            complete: res.complete === true,
            coverageFrom: res.coverageFrom || '',
            missing: Number(res.missing) || 0,
          });
        } else {
          setRanged({ key: `${from}|${to}`, rows: null, error: res?.error || 'อ่านบันทึกถาวรไม่สำเร็จ' });
        }
      } catch {
        if (live) setRanged(null);
      }
    };
    load();
    const timer = setInterval(load, 30000);
    return () => { live = false; clearInterval(timer); };
  }, [enabled, backend, from, to, invalid, transactions.length]);
  const current = ranged && ranged.key === `${from}|${to}` ? ranged : null;
  const fromLedger = current?.rows || null;
  const rows = !enabled || period === 'all' ? transactions :
    fromLedger || transactions.filter(t => txTime(t) && includes(thaiDay(txTime(t))));
  // Complete only when the server says every record in the period was found
  // and the period starts on or after the day permanent records began.
  const complete = period !== 'all' && Boolean(fromLedger) && current.complete === true;
  const coverage = {
    source: fromLedger ? 'ledger' : 'recent',
    complete,
    coverageFrom: current?.coverageFrom || '',
    missing: current?.missing || 0,
    error: current?.error || '',
  };
  const days = Object.entries(history || {}).filter(([day]) => includes(day));
  const fees = days.reduce((sum, [, d]) => sum + d.fees, 0);
  const partial = days.some(([, d]) => d.partial);
  return { rows, period, setPeriod, from, to, setCustom, fees, partial, invalid, history, days, complete, coverage };
}
