// Applying an edit from the player edit dialog to the console's player list.
//
// Only the fields the admin actually changed are written, with the values the
// server stored. A balance-only edit used to write the name from the form as
// well, and that name could be one another admin had already replaced (audit
// R33-06, 19 Dec 2026).

/**
 * @param {Array<object>} players the current list
 * @param {string} id the edited player's id
 * @param {{ name?: string, balance?: number }} edits only the saved fields;
 *   leave a field out (or undefined) to keep what the list holds
 * @returns {Array<object>} a new list
 */
export function applyPlayerEdit(players, id, edits = {}) {
  const hasName = typeof edits.name === 'string' && edits.name !== '';
  const hasBalance = edits.balance !== undefined && edits.balance !== null && Number.isFinite(Number(edits.balance));
  if (!hasName && !hasBalance) return players;
  return players.map((pl) => {
    if (!pl || pl.id !== id) return pl;
    const next = { ...pl };
    if (hasName) next.name = edits.name;
    if (hasBalance) next.balance = Number(edits.balance);
    return next;
  });
}

const isAmount = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * The figures to show after a credit edit, from the server's answer.
 *
 * `setTo` is what this edit set, from the ledger. `current` is the balance
 * now, which differs when another move landed after a late-confirmed edit
 * (audit R34-08). `listBalance` is what the player list should show: the
 * current figure when known, else the one the edit set, else null (reload
 * instead). The amount the admin typed is never used as a stored figure.
 *
 * @param {object|null|undefined} data the answer of adminSetPlayerBalance
 * @returns {{ setTo: number|null, current: number|null, listBalance: number|null }}
 */
export function editedBalance(data) {
  const setTo = data && isAmount(data.balance) ? data.balance : null;
  const current = data && isAmount(data.currentBalance) ? data.currentBalance : null;
  return { setTo, current, listBalance: current !== null ? current : setTo };
}
