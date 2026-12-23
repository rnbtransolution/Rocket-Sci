import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Landmark, Search } from 'lucide-react';
import { BANKS, bankOf } from './banks.js';
import { groupAccount } from './bankList.js';

/** A bank's logo on its own colour, or a plain bank icon when unknown. */
export function BankLogo({ name, size = 24 }) {
  const bank = bankOf(name);
  if (!bank?.logo) {
    return (
      <span className="shrink-0 inline-flex items-center justify-center text-[#64748B]" style={{ width: size, height: size }}>
        <Landmark size={Math.round(size * 0.8)} strokeWidth={1.7} aria-hidden="true" />
      </span>
    );
  }
  return (
    <img
      src={bank.logo}
      alt=""
      width={size}
      height={size}
      className="shrink-0 inline-block object-contain max-w-none"
      style={{ width: size, height: size, backgroundColor: bank.color, padding: Math.round(size * 0.06) }}
    />
  );
}

/** Logo and saved name on one line. The saved text is shown as it is. */
export function BankName({ name, size = 22, className = '' }) {
  return (
    <span className={`inline-flex items-center gap-1.5 align-middle ${className}`}>
      <BankLogo name={name} size={size} />
      <span>{name}</span>
    </span>
  );
}

/**
 * Bank list with logos. Picking the bank that is already set leaves the saved
 * text alone ("ธนาคารกรุงไทย" stays), so opening the list never counts as a
 * change of account. Pick only: the search box filters the list and is never
 * saved, so a bank name cannot be mistyped. `payee` limits the list to banks
 * whose accounts Slip2Go can check, for the accounts players pay into.
 */
export function BankPicker({ value, onChange, disabled = false, payee = false, labelId }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const boxRef = useRef(null);
  const buttonRef = useRef(null);
  const current = bankOf(value);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e) => { if (!boxRef.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);

  const q = query.trim().toLowerCase();
  const named = bankOf(query);
  const hits = BANKS.filter(b => !payee || b.autoSlip).filter(b => !q || b.id === named?.id || [b.name, b.code, ...b.aliases].some(s => s.toLowerCase().includes(q)));
  const close = () => { setOpen(false); setQuery(''); buttonRef.current?.focus(); };
  const pick = (bank) => {
    if (bank.id !== current?.id) onChange(bank.name);
    close();
  };

  const row = (b) => {
    const on = b.id === current?.id;
    return (
      <button
        key={b.id}
        type="button"
        aria-pressed={on}
        onClick={() => pick(b)}
        className={`w-full min-h-[44px] px-3 py-1.5 flex items-center gap-3 text-left text-sm cursor-pointer ${on ? 'bg-[#EEF2FF]' : 'hover:bg-[#F1F5F9]'}`}
      >
        <BankLogo name={b.name} size={30} />
        <span className="flex-1 min-w-0 text-[#0F172A] font-medium">{b.name}</span>
        <span className="text-[12px] text-[#526077]">{b.code}</span>
        {on && <Check size={16} className="shrink-0 text-[#4F46E5]" />}
      </button>
    );
  };

  return (
    <div
      ref={boxRef}
      className="relative"
      onKeyDown={(e) => { if (open && e.key === 'Escape') { e.stopPropagation(); close(); } }}
    >
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-labelledby={labelId}
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className="w-full min-h-[44px] px-3 py-1.5 border border-[#C3CDDA] bg-white flex items-center gap-2.5 text-left text-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
      >
        {value ? <BankLogo name={value} size={28} /> : null}
        <span className={`flex-1 min-w-0 truncate ${value ? 'text-[#0F172A]' : 'text-[#64748B]'}`}>{value || 'เลือกธนาคาร'}</span>
        <ChevronDown size={16} className="shrink-0 text-[#526077]" />
      </button>

      {open && (
        <div className="mt-1 border border-[#C3CDDA] bg-white">
          <div className="relative border-b border-[#DCE3EC]">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#64748B]" />
            <input
              autoFocus
              type="text"
              aria-label="ค้นหาธนาคาร"
              placeholder="ค้นหา เช่น กสิกร หรือ KTB"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (hits.length === 1) pick(hits[0]);
              }}
              className="w-full min-h-[42px] pl-9 pr-3 text-sm bg-white text-[#0F172A] outline-none"
            />
          </div>
          <div className="max-h-[min(280px,38vh)] overflow-y-auto">
            {hits.filter(b => !b.foreign).map(row)}
            {hits.some(b => b.foreign) && (
              <div className="px-3 pt-2.5 pb-1 text-[12px] font-semibold text-[#526077]">ธนาคารต่างประเทศ</div>
            )}
            {hits.filter(b => b.foreign).map(row)}
            {hits.length === 0 && <p className="m-0 px-3 py-3 text-sm text-[#526077]">ไม่พบธนาคารนี้ในรายการ</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/** The account about to be saved, for the confirmation dialog (inline tags only: it sits in a <p>). */
export function AccountSummary({ bankName, accountNumber, accountName, previous, note }) {
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const changed = previous && digits(previous) && digits(previous) !== digits(accountNumber);
  return (
    <span className="block">
      <span className="flex items-center gap-3 p-3 border border-[#DCE3EC] bg-[#F8FAFC]">
        <BankLogo name={bankName} size={56} />
        <span className="min-w-0 flex flex-col">
          <span className="text-[15px] font-semibold text-[#0F172A]">{bankName}</span>
          <span className="text-[22px] leading-snug font-mono font-semibold text-[#0F172A] whitespace-nowrap">{groupAccount(accountNumber)}</span>
          <span className="text-[15px] text-[#0F172A]">{accountName}</span>
        </span>
      </span>
      {changed && <span className="block mt-2">เลขเดิม <span className="font-mono">{groupAccount(previous)}</span></span>}
      {note && <span className="block mt-2">{note}</span>}
    </span>
  );
}
