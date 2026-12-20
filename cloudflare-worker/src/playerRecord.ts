/**
 * Rules for reading one player's stored records, shared by the ledger, the
 * player list and the single-player reads so they cannot disagree (R44-08,
 * R44-09).
 */
import { amountInput, toSatang } from './balance.js';

/**
 * The payout account number on a record. Older records keep it in
 * `bankAccount`, newer ones in `accountNumber`, and an edit writes both.
 * Returns '' when there is none, and null when the two fields hold
 * different numbers: then nobody can tell which one to pay (R44-09).
 */
export function payoutNumberOf(p: any): string | null {
  const a = typeof p?.accountNumber === 'string' ? p.accountNumber.trim() : p?.accountNumber ? String(p.accountNumber).trim() : '';
  const b = typeof p?.bankAccount === 'string' ? p.bankAccount.trim() : p?.bankAccount ? String(p.bankAccount).trim() : '';
  if (a && b && a !== b) return null;
  return a || b;
}

/**
 * Why a player's two records (under the LINE id and under the short id, one
 * owner) cannot be read as one account, or ''. Every write keeps them equal;
 * when the balances or the openings differ, choosing either one shows one
 * amount and pays from another (R44-08).
 */
export function splitProblem(byLine: any, byShort: any): string {
  if (!byLine || !byShort) return '';
  const x = amountInput(byLine.balance === undefined ? 0 : byLine.balance);
  const y = amountInput(byShort.balance === undefined ? 0 : byShort.balance);
  if (x === null || y === null) return 'balance unreadable';
  if (toSatang(x) !== toSatang(y)) return `the two records of the player hold different balances (${x} and ${y})`;
  const idA = typeof byLine.accountId === 'string' ? byLine.accountId : '';
  const idB = typeof byShort.accountId === 'string' ? byShort.accountId : '';
  if (idA && idB && idA !== idB) return 'the two records of the player are different openings of the account';
  if (payoutNumberOf(byLine) === null || payoutNumberOf(byShort) === null) return 'two payout numbers on one record';
  // The payout account is one set: bank, number and name. Merging the two
  // records field by field made a set neither record holds, and a payout
  // to it passed the destination check (R46-03).
  const set = (p: any) => JSON.stringify([String(p.bankName || '').trim(), payoutNumberOf(p), String(p.accountName || '').trim()]);
  if (set(byLine) !== set(byShort)) return 'the two records of the player hold different payout accounts';
  return '';
}

/** The two records read as one: the newer one's fields on top, as the ledger does. */
export function mergeSplit(byLine: any, byShort: any): any {
  if (!byLine || !byShort) return byLine || byShort || null;
  return (Number(byShort.updatedAt) || 0) > (Number(byLine.updatedAt) || 0)
    ? { ...byLine, ...byShort }
    : { ...byShort, ...byLine };
}
