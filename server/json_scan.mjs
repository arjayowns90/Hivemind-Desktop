/** End index (exclusive) of the JSON value that starts at `from`, or -1. Strings and escapes are respected. */
export function jsonEnd(text, from) {
  let depth = 0; let inStr = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") { depth--; if (!depth) return i + 1; }
  }
  return -1;
}
