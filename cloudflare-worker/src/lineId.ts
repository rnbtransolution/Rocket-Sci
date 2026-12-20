/**
 * LINE user id policy (audit R33-05, 19 Dec 2026).
 *
 * LINE documents a user id as "U" followed by 32 lowercase hexadecimal
 * characters (Messaging API reference, "user ID": ^U[0-9a-f]{32}$). An id
 * typed or pasted by staff must match that exactly. Nothing is lower- or
 * upper-cased to make it fit: a different casing is a different string, and
 * treating it as the same player would be a guess. Surrounding spaces are the
 * only thing removed, since they cannot be part of an id.
 *
 * Ids that arrive inside a signed LINE webhook event are used as delivered.
 */
export const LINE_USER_ID_PATTERN = /^U[0-9a-f]{32}$/;

export function isLineUserId(id: unknown): id is string {
  return typeof id === 'string' && LINE_USER_ID_PATTERN.test(id);
}

/** Staff input: trimmed, then held to the pattern. '' when it does not match. */
export function cleanLineUserId(input: unknown): string {
  const s = typeof input === 'string' ? input.trim() : '';
  return isLineUserId(s) ? s : '';
}
