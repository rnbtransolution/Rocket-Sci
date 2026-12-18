/** LINE image id of a deposit's slip (older entries kept it in slipRef). */
export function slipMessageId(tx) {
  if (tx.messageId) return String(tx.messageId);
  return /^\d{10,25}$/.test(String(tx.slipRef || '')) ? String(tx.slipRef) : '';
}

/** The bank reference already on the entry (not the LINE image id), if any. */
export function storedBankRef(tx) {
  const ref = String(tx.slipRef || '');
  return ref && ref !== slipMessageId(tx) ? ref : '';
}
