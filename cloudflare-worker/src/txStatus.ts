/**
 * Transactions still awaiting an admin decision are never trimmed out of the
 * ledger. 'reserved' = a payout whose points are held; 'sending' = one operator
 * has taken it and may be transferring the money right now.
 */
export const OPEN_TX_STATUSES = new Set(['pending', 'escalated', 'reserved', 'sending']);

/**
 * An entry that may still hold money, so it is never trimmed from the list:
 * an open status, or a status that is not text and so cannot be called
 * finished (Round 51; the delete guard reads it the same way). The Durable
 * Object and the no-Durable-Object path both use this one rule (Round 53).
 */
export function txStillOpen(t: any): boolean {
  return typeof t?.status !== 'string' || OPEN_TX_STATUSES.has(t.status);
}
