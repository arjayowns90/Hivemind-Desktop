// v1.3.35 reveal-ready gate. The shell captures the cloaked main window (CapturePreview) the moment app.js sends
// `main_painted`; that PNG becomes the honeycomb jigsaw. It used to be sent right after the sidebar + chat render,
// before Live Usage, Model Controls, System Metrics, git/project info, plan, extensions, timers and the Quick Launch
// bar had loaded, so the assembled image did not match the window uncloaked under it.
// Invariant: `main_painted` waits until EVERY initial visible panel load has settled (fulfilled OR rejected), the
// fonts are loaded, and only then the caller's double-rAF paint settle runs. A failed / offline panel never blocks the
// gate (Promise.allSettled), and a slow one is cut off at `deadlineMs` so the 5 s main_painted safety cut-off in app.js
// always stays the hard upper bound. No guessed sleeps: the only timer is that bounded deadline.

/**
 * @param {Array<Promise<unknown>|unknown>} tasks  the initial panel loads (each renders its own panel when it settles)
 * @param {{ deadlineMs: number, fonts?: { ready?: Promise<unknown> } | null, setTimer?: Function, clearTimer?: Function }} opts
 * @returns {Promise<{ timedOut: boolean, total: number, settled: number, failed: number, fonts: string }>} never rejects
 */
export async function whenInitialPanelsReady(tasks, { deadlineMs, fonts = null, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const list = Array.from(tasks || []);
  let settled = 0, failed = 0;
  const tracked = list.map((t) => Promise.resolve(t).then(() => { settled++; }, () => { settled++; failed++; }));
  let timer = null;
  const deadline = new Promise((resolve) => { timer = setTimer(() => resolve("deadline"), Math.max(0, Number(deadlineMs) || 0)); });
  try {
    const panels = await Promise.race([Promise.allSettled(tracked).then(() => "panels"), deadline]);
    if (panels === "deadline") return { timedOut: true, total: list.length, settled, failed, fonts: "skipped" };
    let fontState = "none";
    if (fonts?.ready) {
      fontState = await Promise.race([Promise.resolve(fonts.ready).then(() => "ready", () => "failed"), deadline]);
    }
    return { timedOut: fontState === "deadline", total: list.length, settled, failed, fonts: fontState };
  } finally {
    clearTimer(timer);
  }
}
