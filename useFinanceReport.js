import { useEffect, useState } from 'react';

const dayMs = 86400000;
export const thaiDay = (time = Date.now()) => new Date(Number(time) + 7 * 3600000).toISOString().slice(0, 10);
const stamp = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'Asia/Bangkok', day: '2-digit', month: 'short', year: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export const txStamp = tx => Number(tx.createdAt) ? stamp.format(Number(tx.createdAt)) : tx.timestamp;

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
  const rows = !enabled || period === 'all' ? transactions :
    transactions.filter(t => Number(t.createdAt) && includes(thaiDay(t.createdAt)));
  const days = Object.entries(history || {}).filter(([day]) => includes(day));
  const fees = days.reduce((sum, [, d]) => sum + d.fees, 0);
  const partial = days.some(([, d]) => d.partial);
  return { rows, period, setPeriod, from, to, setCustom, fees, partial, invalid, history, days };
}
