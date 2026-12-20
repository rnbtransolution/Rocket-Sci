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

// Money leaving a player: the daily payout (PO… ids, slipRef ADMIN_PAYOUT,
// type 'withdraw') and the old WD… withdrawal requests.
// A row's own type decides. The old guesses (an id, reference or note that
// happens to contain "WD"/"withdraw") only apply to legacy rows with no type,
// because a deposit whose slip reference contained "WD" was shown as money out.
// Shared by the main lists and the slip review window so both classify a row
// the same way (audit M03).
export function isWithdrawalTx(tx) {
  if (!tx) return false;
  if (tx.slipRef === 'ADMIN_PAYOUT' || tx.type === 'withdraw') return true;
  if (tx.type) return false;
  const id = String(tx.id || '');
  if (id.startsWith('WD')) return true;
  if (tx.slipRef && tx.slipRef.toString().toUpperCase().includes('WD')) return true;
  return Boolean(tx.reviewReason && tx.reviewReason.toString().toLowerCase().includes('withdraw'));
}
