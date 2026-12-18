// v1.3.35: the jigsaw frame (CapturePreview of the cloaked main window) must show the COMPLETE first screen.
// main_painted used to fire right after the sidebar + chat render, before Live Usage / Model Controls / System Metrics /
// git + project info / plan / extensions / timers / Quick Launch had loaded, so the assembled image did not match the
// real window uncloaked under it. These tests pin the gate (web/reveal_gate.js) and its wiring in web/app.js.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { whenInitialPanelsReady } from "../web/reveal_gate.js";

const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const deferred = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };
const tick = () => new Promise((r) => setImmediate(r));
// manual timer: the deadline only fires when the test says so (no real waiting)
const manualTimer = () => { const t = { fire: null, cleared: false, ms: null }; return { t, setTimer: (fn, ms) => { t.fire = fn; t.ms = ms; return 1; }, clearTimer: () => { t.cleared = true; } }; };

describe("v1.3.35 reveal-ready gate (web/reveal_gate.js)", () => {
  test("waits for EVERY initial panel load before resolving", async () => {
    const a = deferred(), b = deferred(), c = deferred();
    const { t, setTimer, clearTimer } = manualTimer();
    let done = null;
    whenInitialPanelsReady([a.p, b.p, c.p], { deadlineMs: 4000, setTimer, clearTimer }).then((r) => { done = r; });
    a.resolve(); await tick(); assert.equal(done, null, "1/3 settled -> still waiting");
    c.resolve(); await tick(); assert.equal(done, null, "2/3 settled -> still waiting");
    b.resolve(); await tick();
    assert.deepEqual(done, { timedOut: false, total: 3, settled: 3, failed: 0, fonts: "none" });
    assert.equal(t.cleared, true, "deadline timer cleared");
  });

  test("failed / offline panel fetches count as settled: the gate resolves, never rejects", async () => {
    const { setTimer, clearTimer } = manualTimer();
    const r = await whenInitialPanelsReady([Promise.reject(new Error("offline")), Promise.resolve(1), Promise.reject(new Error("500")), undefined],
      { deadlineMs: 4000, setTimer, clearTimer });
    assert.deepEqual(r, { timedOut: false, total: 4, settled: 4, failed: 2, fonts: "none" });
  });

  test("a slow panel is cut off at the bounded deadline (launch can never hang)", async () => {
    const slow = deferred();
    const { t, setTimer, clearTimer } = manualTimer();
    let done = null;
    whenInitialPanelsReady([Promise.resolve(), slow.p], { deadlineMs: 3200, setTimer, clearTimer }).then((r) => { done = r; });
    await tick(); assert.equal(done, null);
    assert.equal(t.ms, 3200);
    t.fire(); await tick();
    assert.equal(done.timedOut, true); assert.equal(done.settled, 1); assert.equal(done.total, 2);
  });

  test("a deadline already in the past (slow boot) resolves at once instead of waiting more", async () => {
    const { t, setTimer, clearTimer } = manualTimer();
    whenInitialPanelsReady([new Promise(() => {})], { deadlineMs: -250, setTimer, clearTimer });
    assert.equal(t.ms, 0);
  });

  test("waits for document.fonts.ready after the panels; a failed font load does not block", async () => {
    const fonts = deferred();
    const { setTimer, clearTimer } = manualTimer();
    let done = null;
    whenInitialPanelsReady([Promise.resolve()], { deadlineMs: 4000, fonts: { ready: fonts.p }, setTimer, clearTimer }).then((r) => { done = r; });
    await tick(); assert.equal(done, null, "panels in, fonts still loading -> waiting");
    fonts.resolve(); await tick();
    assert.equal(done.fonts, "ready"); assert.equal(done.timedOut, false);
    const r2 = await whenInitialPanelsReady([], { deadlineMs: 4000, fonts: { ready: Promise.reject(new Error("x")) }, ...manualTimer() });
    assert.equal(r2.fonts, "failed"); assert.equal(r2.timedOut, false);
  });

  test("fonts that never load are also cut off at the deadline", async () => {
    const { t, setTimer, clearTimer } = manualTimer();
    let done = null;
    whenInitialPanelsReady([], { deadlineMs: 4000, fonts: { ready: new Promise(() => {}) }, setTimer, clearTimer }).then((r) => { done = r; });
    await tick(); assert.equal(done, null);
    t.fire(); await tick();
    assert.equal(done.timedOut, true); assert.equal(done.fonts, "deadline");
  });
});

describe("v1.3.35 app.js boot wiring: main_painted only after the complete first screen", () => {
  const boot = app.slice(app.indexOf("(async function boot() {"), app.indexOf("// Automation hook (screenshots / diagnostics)"));

  test("afterFirstPaint() is called ONLY from the gate, not right after the sidebar / chat render", () => {
    const calls = boot.match(/afterFirstPaint\(/g) || [];
    assert.equal(calls.length, 1, "exactly one call in boot");
    assert.match(boot, /whenInitialPanelsReady\(initialPanels, \{ deadlineMs: PANELS_GATE_BUDGET_MS - \(performance\.now\(\) - BOOT_T0\), fonts: document\.fonts \}\)\s*\.catch\(\(\) => null\)\s*\.then\(\(res\) => \{ renderKpis\(\); afterFirstPaint\(res\?\.timedOut \? "gate-timeout" : "painted"\); \}\)/);
    assert.ok(boot.indexOf("const initialPanels = [") < boot.indexOf("afterFirstPaint("));
  });

  test("the gate covers every panel and background image loaded at launch", () => {
    const list = boot.slice(boot.indexOf("const initialPanels = ["), boot.indexOf("];", boot.indexOf("const initialPanels = [")));
    for (const want of ['api("/api/metrics")', "applyMetrics", "refreshProviders()", "loadGit()", "loadPlanned()", "loadExtensions()", "workTimersUi.load()", "quickLaunchLoad", "voiceRefresh", "backgrounds?.whenReady?.()", "appBgDecode"]) {
      assert.ok(list.includes(want), `initialPanels includes ${want}`);
    }
    assert.match(boot, /const voiceRefresh = voice\.refresh\(\);/);
    assert.match(boot, /const quickLaunchLoad = quickLaunch\?\.load\(\);/);
  });

  test("fallback and gate-timeout disable jigsaw motion so a blank frame is never animated", () => {
    assert.match(app, /const motion = reason !== "fallback" && reason !== "gate-timeout" && initialStateReady && revealMotionAllowed\(\);/);
    assert.match(boot, /initialStateReady = Boolean\(S\.st\);/);
  });

  test("one failing panel can no longer abort boot (allSettled, not Promise.all)", () => {
    assert.match(boot, /await Promise\.allSettled\(initialPanels\);/);
    assert.doesNotMatch(boot, /await Promise\.all\(\[refreshProviders\(\)/);
  });

  test("the gate budget stays inside the 14 s main_painted safety cut-off", () => {
    const budget = Number(/const PANELS_GATE_BUDGET_MS = (\d+);/.exec(app)?.[1]);
    const fallback = Number(/const MAIN_PAINTED_FALLBACK_MS = (\d+);/.exec(app)?.[1]);
    assert.equal(fallback, 14000);
    assert.ok(budget > 0 && budget <= fallback - 600 - 200, `gate budget ${budget} ms leaves room for the paint settle before ${fallback} ms`);
    assert.match(app, /setTimeout\(\(\) => signalMainPainted\("fallback"\), MAIN_PAINTED_FALLBACK_MS\);/);
    assert.match(app, /^import \{ whenInitialPanelsReady \} from "\.\/reveal_gate\.js";/m);
  });
});
