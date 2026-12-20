/** Checks on stored JSON text, made before it is parsed and trusted. */

/**
 * Does this JSON text write one key twice in the same object? JSON.parse
 * keeps the last, so {"creatorId":"S","creatorId":"X"} reads as X's order
 * while the text says S's (R42-11). The text must already parse.
 */
export function hasDuplicateKeys(text: string): boolean {
  const stack: Array<{ obj: boolean; keys: Set<string>; expectKey: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top && top.obj && top.expectKey) {
        let k: string;
        try { k = JSON.parse(text.slice(i, j + 1)); } catch (_) { return true; }
        if (top.keys.has(k)) return true;
        top.keys.add(k);
        top.expectKey = false;
      }
      i = j;
    } else if (ch === '{' || ch === '[') {
      stack.push({ obj: ch === '{', keys: new Set(), expectKey: ch === '{' });
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    } else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top && top.obj) top.expectKey = true;
    }
  }
  return false;
}
