/**
 * The largest balance (in baht) the ledger holds: 15 digits in satang. Every
 * amount up to here survives baht -> satang -> baht exactly, so adding 0.01
 * adds exactly one satang. The old ceiling (MAX_SAFE_INTEGER / 100) kept the
 * satang an integer, but a baht amount that large is not exact as a number:
 * +0.01 added 2 satang and +0.99 added 98 (R42-09). Past ~1.8e308 the number
 * becomes Infinity and JSON writes it as null (R40-06).
 */
export const MAX_BALANCE = 9_999_999_999_999.99;

/** A balance or amount the ledger can hold exactly. */
export function balanceInRange(n: number): boolean {
  return Number.isFinite(n) && Math.abs(n) <= MAX_BALANCE;
}

/**
 * Is `n` a whole number of satang? Allows the last-digit error of ordinary
 * arithmetic (0.1 + 0.2 = 0.30000000000000004, as old records may hold): a
 * few units in the last place, never more than 0.000001. A real fraction of a
 * satang is refused: -0.005 rounded to -0 and let a debt be deleted as zero
 * (R42-09); -1e-10, and 9000000000000.003 where a relative tolerance alone
 * was wider than the fraction, passed too (R44-10).
 */
export function wholeSatang(n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const cents = Number(n.toFixed(2));
  return Math.abs(n - cents) <= Math.min(1e-6, Math.max(Math.abs(n) * Number.EPSILON * 8, 1e-12));
}

/** Text of an amount with at most two decimals, such as "500" or "-12.5". */
const AMOUNT_TEXT = /^\s*-?\d+(?:\.\d{1,2})?\s*$/;

/**
 * An amount a person typed or a request sent: a number in whole satang, or
 * text with at most two decimals. 1.005 is refused, not rounded to 1
 * (R44-10). Returns the number, or null.
 */
export function amountInput(v: unknown, exact = false): number | null {
  if (typeof v === 'string') return AMOUNT_TEXT.test(v) && balanceInRange(Number(v)) ? Number(v) : null;
  if (typeof v === 'number') {
    if (!balanceInRange(v) || !wholeSatang(v)) return null;
    // A new amount from a person or a request is taken only as written: the
    // last-digit allowance is for old stored values, and 1e-13 was stored
    // as 0 (R46-11).
    return exact && v !== Number(v.toFixed(2)) ? null : v;
  }
  return null;
}

/** Baht to integer satang, for an amount within MAX_BALANCE. */
export function toSatang(n: number): number {
  return Math.round(n * 100) + 0;
}

/** Integer satang back to baht: the number nearest the two-decimal amount. */
export function fromSatang(s: number): number {
  return s / 100 + 0;
}

/**
 * Can a stored balance be used? A finite number, or (old records) the same
 * number written as text such as "500", within MAX_BALANCE and in whole
 * satang. Missing counts as 0 (records from before the field existed).
 * Anything else, including null and text that only converts to Infinity or
 * past the exact range, is unreadable and never taken for 0 (R38-06, R40-06,
 * R42-09).
 */
export function balanceReadable(v: unknown): boolean {
  if (v === undefined) return true;
  return amountInput(v) !== null;
}

/**
 * An order's stake as stored, or null when it is not a usable amount: not a
 * number (or numeric text), negative, finer than a satang or out of range.
 * The ledger refuses to refund or settle on such an amount (R40-04).
 */
export function stakeOf(v: unknown): number | null {
  const n = amountInput(v);
  return n === null || n < 0 ? null : n;
}
