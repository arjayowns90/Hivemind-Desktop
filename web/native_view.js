// v1.2.34 native Browser page: decides when the docked WebView2 page (src-tauri/src/native_browser.rs) is on screen.
//
// A native child window always paints above the page that hosts it, so it may only be visible while the Browser panel
// shows, has a page, and nothing of Hivemind's own UI has to be on top. Every such overlay is a named reason in
// `obscureReasons`; the page comes back when the last reason is gone. Before it hides under an overlay, a still picture
// of the page takes its place, so it looks like the overlay simply opened over it.
//
// No DOM in here: measure() returns { x, y, width, height } in window px (or null), still(dataUrl | null) shows or
// clears the picture. One pump sends the shell commands strictly one after the other; the latest state always wins.
//
// v1.3.0 tabs: the shell keeps one page per tab and only ever shows the active one, so everything above stays about "the
// page in front". switchTab() changes which one that is, `live` are the tabs that have a page. Opening, switching,
// closing and page commands run in order, so quick clicks never mix two tabs up.
//
// v2.6.1 fullscreen (BRW-11): a video that fills the monitor covers Hivemind's whole window, so nothing "over the stage"
// counts any more except a dialog. Entering fullscreen also resizes the window, and the reflow behind the video raises
// such reasons before this module even knows about fullscreen. So every hide tells the shell whether it is a real way out
// (`exitFullscreen`: a dialog, or the panel left the screen); any other hide waits in the shell until fullscreen ends.

/** Longest wait for the still picture before the page hides without one. */
export const STILL_MAX_MS = 180;
/** The only overlay reasons that end fullscreen. */
export const FULLSCREEN_EXIT_REASONS = Object.freeze(["modal"]);

export function createNativeView({ invoke, measure, still = () => {}, onError = () => {}, isFullscreen = () => false, stillMaxMs = STILL_MAX_MS } = {}) {
  const obscureReasons = new Set();
  let active = false; let loaded = false; let shown = false; let stillOn = false;
  let softHidden = false; // the last hide may still be waiting behind a fullscreen video
  let sent = ""; let lastShot = null; let cutWait = null;
  let running = null; let again = false;
  let tab = null; const live = new Set(); let swaps = 0;
  let queue = Promise.resolve();
  const inOrder = (fn) => (queue = queue.then(fn, fn));
  const dropStill = () => { lastShot = null; cutWait?.(); if (stillOn) { stillOn = false; still(null, true); } };
  const spot = () => measure() || { x: 0, y: 0, width: 1, height: 1 };

  const dialogOpen = () => FULLSCREEN_EXIT_REASONS.some((r) => obscureReasons.has(r));
  const covered = () => (isFullscreen() ? dialogOpen() : obscureReasons.size > 0);
  const want = () => active && loaded && !covered();
  const hide = () => { const exitFullscreen = !active || dialogOpen(); shown = false; softHidden = !exitFullscreen; return invoke("browser_native_visible", { visible: false, exitFullscreen }); };
  const keyOf = (r) => `${r.x},${r.y},${r.width},${r.height}@${globalThis.devicePixelRatio || 1}`;
  const capture = (args) => Promise.resolve(invoke("browser_native_capture", args)).then((d) => { if (typeof d !== "string" || !d.startsWith("data:image/")) throw new Error("no picture of the page"); lastShot = d; return d; });

  async function step() {
    if (!loaded) return;
    if (want()) {
      const r = measure(); if (!r) return;
      if (r.width < 2 || r.height < 2) {
        if (shown) await hide();
        return;
      }
      if (keyOf(r) !== sent) { sent = keyOf(r); await invoke("browser_native_bounds", r); }
      if (!want()) return;
      if (!shown) { shown = true; softHidden = false; await invoke("browser_native_visible", { visible: true }); }
      if (stillOn && want()) {
        if (typeof requestAnimationFrame === "function") await new Promise((res) => requestAnimationFrame(() => res()));
        if (stillOn && want()) { stillOn = false; still(null); }
      }
      return;
    }
    if (!shown) { if (softHidden && (!active || dialogOpen())) await hide(); return; }
    if (active && !stillOn) { // an overlay opened over the visible page: put the picture down first
      let timer = 0; const swap = swaps;
      const shot = await Promise.race([capture({ quick: true }).catch(() => null), new Promise((res) => { cutWait = () => res(null); timer = setTimeout(cutWait, stillMaxMs); })]);
      clearTimeout(timer); cutWait = null;
      if (swap !== swaps) { again = true; return; } // another tab came to the front meanwhile: look again
      if (want() || !loaded) return;
      if (shot && active) { stillOn = true; try { await still(shot); } catch { /* shown without a picture */ } }
      if (swap !== swaps) { again = true; return; }
      if (want() || !loaded) return;
    }
    await hide();
  }
  /** Bring the shell in line with the wanted state; resolves once it is. */
  function sync() {
    again = true;
    running ??= (async () => {
      try { while (again) { again = false; try { await step(); } catch (e) { sent = ""; onError(e); } } } finally { running = null; }
    })();
    return running;
  }

  return {
    obscureReasons, sync, measure,
    /** Fullscreen began or ended: the shell placed the page itself, so send the stage's place again whatever was sent last. */
    refit() { sent = ""; return sync(); },
    get loaded() { return loaded; }, get shown() { return shown; }, get active() { return active; }, get obscured() { return obscureReasons.size > 0; },
    setActive(on) { active = Boolean(on); if (!active) cutWait?.(); return sync(); },
    setObscured(reason, on) {
      if (on === obscureReasons.has(reason)) return running || Promise.resolve();
      if (on) obscureReasons.add(reason); else obscureReasons.delete(reason);
      return sync();
    },
    /** The tab in front, and the tabs that have a page. */
    get tab() { return tab; }, live,
    /** Open an address in the tab in front; its page is created on first use. Rejects with the shell's reason.
     *  False = the user already went on to another tab, nothing was opened. */
    open: (url, id = tab, opts = {}) => inOrder(async () => {
      if (id !== tab) return false;
      if (loaded) {
        try { await invoke("browser_native_nav", { action: "go", url }); return true; }
        catch (e) { if (!/no page is open/i.test(String(e?.message || e))) throw e; loaded = false; shown = false; live.delete(id); }
      }
      const r = spot();
      const showNow = active && !covered();
      const openArgs = { url, ...(id === null ? {} : { tabId: id }), ...r, visible: showNow };
      if (opts?.muted) openArgs.muted = true;
      if (opts?.private) openArgs.private = true;
      await invoke("browser_native_open", openArgs);
      sent = keyOf(r); loaded = true; shown = showNow; live.add(id); // respects obscured state so it never flashes over a modal/menu
      if (!showNow) await hide();
      await sync();
      return true;
    }),
    /** Bring a tab to the front. Resolves true when it has a page (false: open() has to load its address first). */
    switchTab: (id) => inOrder(async () => {
      if (id === tab) return loaded;
      swaps++; dropStill();
      const had = loaded; tab = id;
      if (!had && !live.has(id)) return false; // from one empty tab to another: the shell has nothing to do
      const r = spot(); let ok = false;
      try { ok = (await invoke("browser_native_switch", { tabId: id, ...r })) === true; }
      catch (e) { onError(e); await Promise.resolve(hide()).catch(() => {}); }
      if (!ok) { live.delete(id); shown = false; } // the shell keeps "shown / hidden" across tabs that have a page
      sent = ok ? keyOf(r) : ""; loaded = ok;
      await sync();
      return loaded;
    }),
    /** Close one tab's page (nothing to do for a tab that never loaded). */
    closeTab: (id) => inOrder(async () => {
      if (!live.delete(id)) return;
      if (id === tab) { swaps++; loaded = false; shown = false; sent = ""; dropStill(); }
      await invoke("browser_native_close_tab", { tabId: id });
    }),
    nav: (action, extra = {}) => inOrder(() => invoke("browser_native_nav", { action, ...extra })),
    /** PNG data URL of the live page, or of its last still while an overlay covers it. */
    capture: () => (shown ? capture() : lastShot && stillOn ? Promise.resolve(lastShot) : Promise.reject(new Error("the page is not visible right now"))),
    /** Close every tab's page. */
    close: () => inOrder(async () => {
      swaps++; loaded = false; shown = false; sent = ""; live.clear(); dropStill();
      await invoke("browser_native_close");
    }),
  };
}
