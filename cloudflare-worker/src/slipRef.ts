/**
 * One identity for a bank transfer, used by every path that credits a slip:
 * the automatic scan, the scheduled re-check, the admin rescan and a manual
 * approval.
 *
 * The bank's reference is kept exactly as written (outer spaces trimmed) and
 * claimed as SLIP:<ref>. A second claim, SLIP_ALIAS:<ref>, uses the same
 * reference in capitals with everything but letters and digits removed. Banks
 * have not confirmed that case or dashes never matter, so a credit needs BOTH
 * keys to be free: two spellings of one transfer can never both be credited,
 * and a near-match is held for an admin instead of being treated as the same
 * or a different transfer.
 */
// 400 days. A manual approval is refused for an entry more than 365 days old
// (index.ts), so any reference that could still be approved is still claimed.
export const SLIP_CLAIM_TTL_MS = 400 * 24 * 60 * 60 * 1000;
export const SLIP_APPROVAL_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

export function slipRefExact(raw: unknown): string {
  return String(raw ?? '').trim();
}

export function slipRefAlias(raw: unknown): string {
  return slipRefExact(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** The ledger claims for one transfer. `payload` is stored on both. */
export function slipClaims(raw: unknown, payload: Record<string, unknown>) {
  const exact = slipRefExact(raw);
  const alias = slipRefAlias(raw);
  return [
    { key: `SLIP:${exact}`, payload: { ...payload, refCode: exact }, ttlMs: SLIP_CLAIM_TTL_MS },
    { key: `SLIP_ALIAS:${alias}`, payload: { ...payload, refCode: exact, alias }, ttlMs: SLIP_CLAIM_TTL_MS },
  ];
}
