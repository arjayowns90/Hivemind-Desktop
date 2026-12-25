// v1.2.30 top-bar Refresh (#btnRefresh): re-entrancy guard, a hard client-side bound (AbortController + 12 s timer)
// and a finally block, so the gold "on" state can NEVER stick - not on an error, a stalled probe or a dropped request.
export const REFRESH_TIMEOUT_MS = 12_000;

/**
 * createRefreshButton(btn, { run(signal), toast, timeoutMs }) -> { click(), refreshing }
 * run(signal) performs the refresh; it is aborted (and the click settles) after timeoutMs. A text it resolves with is
 * shown instead of "Live usage refreshed" (always one toast per click).
 */
export function createRefreshButton(btn, { run, toast = () => {}, timeoutMs = REFRESH_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let refreshing = false;
  async function click() {
    if (refreshing || !btn) return false; // a second click while a refresh runs is ignored
    refreshing = true;
    btn.classList.add("on"); btn.disabled = true; btn.setAttribute("aria-busy", "true");
    const ctl = new AbortController();
    let timer = null;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimer(() => { ctl.abort(); reject(Object.assign(new Error("Live usage refresh timed out — showing the last readings"), { timeout: true })); }, timeoutMs); });
      const note = await Promise.race([Promise.resolve().then(() => run(ctl.signal)), timeout]);
      toast(typeof note === "string" && note ? note : "Live usage refreshed");
    } catch (e) {
      toast(e?.timeout || e?.name === "AbortError" ? "Live usage refresh timed out — showing the last readings" : (e?.message || "Refresh failed"), { error: true });
    } finally {
      if (timer != null) clearTimer(timer);
      refreshing = false;
      btn.classList.remove("on"); btn.disabled = false; btn.removeAttribute("aria-busy");
    }
    return true;
  }
  btn.onclick = () => { click(); };
  return { click, get refreshing() { return refreshing; } };
}
