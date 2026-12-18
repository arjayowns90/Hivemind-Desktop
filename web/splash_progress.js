// v1.3.30 honest splash bar helpers (pure, no DOM; unit-tested in tests/v1330_seamless_update_handoff.test.mjs).
// The desktop shell maps every real boot step to a fixed band (src-tauri/src/boot_progress.rs): 1/5 Launch,
// 2/5 Checking for updates, 3/5 Downloading (real %), 4/5 Installing, 5/5 Opening - or 1/4 .. 4/4 when no update is
// installed. One bar for the whole boot, so it only ever moves forward: no reset when a download starts.

/** The next bar fraction: monotonic, clamped 0..1; a missing or junk value keeps the current one. */
export function nextShown(cur, progress) {
  const p = Number(progress);
  if (progress == null || !Number.isFinite(p)) return cur;
  return Math.max(cur, Math.min(1, Math.max(0, p)));
}

/** "2/5" step label; empty when the shell sends no (valid) step. */
export function stepLabel(step, steps) {
  const a = Number(step), b = Number(steps);
  return Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a ? `${a}/${b}` : "";
}
