// v2.4.5: pure chat-turn helpers shared by renderChat() and tests (no DOM).

/**
 * One forward pass: for every index i, the index of the nearest user message strictly before i (or -1). Same
 * semantics as findPrecedingUserIndex(msgs, i) for every i, but O(N) for the whole list instead of O(N^2) on
 * assistant-heavy threads.
 */
export function precedingUserIndexes(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  const out = new Array(list.length);
  let lastUserIdx = -1;
  for (let i = 0; i < list.length; i++) {
    out[i] = lastUserIdx;
    if (list[i]?.role === "user") lastUserIdx = i;
  }
  return out;
}
