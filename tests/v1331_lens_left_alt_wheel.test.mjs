// v1.3.31: the scroll-zoom (camera-lens) bind is Left Alt + Mouse wheel. Shift + wheel is normal sideways scrolling again.
// Fast fake-DOM unit test + source pins that keep the app (web/lens_zoom.js) and browser-tab (native_browser.rs) copies in sync.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLensZoom, isLensWheel, LENS_WHEEL_BIND, LENS_RESET_BIND } from "../web/lens_zoom.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

function fakeDom() {
  const listeners = {};
  const docListeners = {};
  const fire = (map, t, e) => { for (const fn of map[t] || []) fn(e); };
  const style = { _p: {}, removeProperty(k) { delete this._p[k]; delete this[k === "transform-origin" ? "transformOrigin" : k]; } };
  const classes = new Set();
  const win = {
    innerWidth: 1000, innerHeight: 800,
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
  };
  const body = { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) }, appendChild() {} };
  const doc = {
    defaultView: win, body, visibilityState: "visible",
    addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
    removeEventListener(t, fn) { docListeners[t] = (docListeners[t] || []).filter((f) => f !== fn); },
    createElement: () => ({ dataset: {}, setAttribute() {}, addEventListener() {}, remove() {}, hidden: true }),
  };
  const target = { ownerDocument: doc, style };
  const evt = (o) => {
    const e = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, repeat: false, prevented: false, ...o };
    e.preventDefault = () => { e.prevented = true; };
    e.stopPropagation = () => {};
    return e;
  };
  const wheel = (o) => { const e = evt({ deltaX: 0, deltaY: 0, clientX: 500, clientY: 400, ...o }); fire(listeners, "wheel", e); return e; };
  const key = (type, code, o = {}) => { const e = evt({ key: code.startsWith("Alt") ? "Alt" : code, code, ...o }); fire(listeners, type, e); return e; };
  const blur = () => fire(listeners, "blur", {});
  const hide = () => { doc.visibilityState = "hidden"; fire(docListeners, "visibilitychange", {}); doc.visibilityState = "visible"; };
  return { target, wheel, key, blur, hide, classes, listeners, docListeners };
}

describe("v1.3.31 scroll-zoom bind is Left Alt + Mouse wheel", () => {
  test("bind constants", () => {
    assert.equal(LENS_WHEEL_BIND, "Left Alt+Mouse wheel");
    assert.equal(LENS_RESET_BIND, "Ctrl+Shift+0");
  });

  test("isLensWheel: Left Alt alone zooms; Right Alt, Shift, Ctrl, Ctrl+Shift, Win and plain wheel do not", () => {
    const e = (o) => ({ ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, deltaX: 0, deltaY: -120, ...o });
    assert.equal(isLensWheel(e({ altKey: true }), true), true);
    assert.equal(isLensWheel(e({ altKey: true }), false), false, "Right Alt (altKey without AltLeft held) never zooms");
    assert.equal(isLensWheel(e({}), true), false, "stale Left Alt flag without altKey never zooms");
    assert.equal(isLensWheel(e({}), false), false, "plain wheel scrolls normally");
    assert.equal(isLensWheel(e({ shiftKey: true }), false), false, "Shift+wheel is sideways scroll");
    assert.equal(isLensWheel(e({ shiftKey: true, deltaY: 0, deltaX: -120 }), false), false);
    assert.equal(isLensWheel(e({ ctrlKey: true, shiftKey: true }), false), false, "old Ctrl+Shift bind no longer zooms");
    assert.equal(isLensWheel(e({ altKey: true, ctrlKey: true }), true), false, "AltGr / Ctrl+Alt never zooms");
    assert.equal(isLensWheel(e({ altKey: true, shiftKey: true }), true), false);
    assert.equal(isLensWheel(e({ altKey: true, metaKey: true }), true), false);
    assert.equal(isLensWheel(e({ altKey: true, deltaY: 0, deltaX: -120 }), true), false, "zero vertical delta ignored");
  });

  test("createLensZoom: Left Alt + wheel zooms in and out; keyup after a zoom blocks Alt menu activation", () => {
    const { target, wheel, key, classes } = fakeDom();
    const lz = createLensZoom(target);
    key("keydown", "AltLeft", { altKey: true });
    const up = wheel({ altKey: true, deltaY: -120 });
    assert.equal(up.prevented, true);
    assert.equal(lz.scale, 1.15);
    assert.ok(classes.has("lens-zoomed"));
    wheel({ altKey: true, deltaY: -120 });
    assert.equal(lz.scale, 1.3);
    wheel({ altKey: true, deltaY: 120 });
    wheel({ altKey: true, deltaY: 120 });
    assert.equal(lz.scale, 1);
    assert.ok(!classes.has("lens-zoomed"));
    assert.equal(key("keyup", "AltLeft").prevented, true, "stray Alt menu focus suppressed after a zoom");
    key("keydown", "AltLeft", { altKey: true });
    assert.equal(key("keyup", "AltLeft").prevented, false, "a lone Left Alt tap without zoom is left alone here");
    lz.destroy();
  });

  test("createLensZoom: Right Alt, Shift, Ctrl+Shift and plain wheel pass straight through", () => {
    const { target, wheel, key } = fakeDom();
    const lz = createLensZoom(target);
    key("keydown", "AltRight", { altKey: true });
    assert.equal(wheel({ altKey: true, deltaY: -120 }).prevented, false, "Right Alt + wheel does not zoom");
    key("keyup", "AltRight");
    assert.equal(wheel({ shiftKey: true, deltaX: -120 }).prevented, false, "Shift + wheel stays sideways scroll");
    assert.equal(wheel({ shiftKey: true, deltaY: -120 }).prevented, false);
    assert.equal(wheel({ deltaY: -120 }).prevented, false, "plain wheel");
    assert.equal(wheel({ ctrlKey: true, shiftKey: true, deltaY: -120 }).prevented, false, "Ctrl+Shift+wheel");
    key("keydown", "AltLeft", { altKey: true });
    assert.equal(wheel({ altKey: true, shiftKey: true, deltaY: -120 }).prevented, false, "Shift + Left Alt + wheel");
    assert.equal(wheel({ altKey: true, ctrlKey: true, deltaY: -120 }).prevented, false, "Ctrl + Left Alt + wheel");
    assert.equal(lz.scale, 1);
    lz.destroy();
  });

  test("window blur and hidden tab clear held Left Alt so zoom never sticks", () => {
    const { target, wheel, key, blur, hide, listeners, docListeners } = fakeDom();
    const lz = createLensZoom(target);
    key("keydown", "AltLeft", { altKey: true });
    blur(); // Alt released in another window: no keyup ever arrives here
    assert.equal(wheel({ altKey: true, deltaY: -120 }).prevented, false, "blur cleared Left Alt");
    key("keydown", "AltLeft", { altKey: true });
    hide();
    assert.equal(wheel({ altKey: true, deltaY: -120 }).prevented, false, "visibilitychange cleared Left Alt");
    key("keydown", "AltLeft", { altKey: true });
    wheel({ deltaY: -120 }); // wheel without altKey proves Alt is up
    assert.equal(wheel({ altKey: true, deltaY: -120 }).prevented, false, "a wheel without altKey clears stale state");
    assert.equal(lz.scale, 1);
    lz.destroy();
    for (const t of ["wheel", "keydown", "keyup", "blur"]) assert.equal((listeners[t] || []).length, 0, `${t} listener removed`);
    assert.equal((docListeners.visibilitychange || []).length, 0);
  });

  test("Ctrl+Shift+0 still resets", () => {
    const { target, wheel, key } = fakeDom();
    const lz = createLensZoom(target);
    key("keydown", "AltLeft", { altKey: true });
    wheel({ altKey: true, deltaY: -120 });
    key("keyup", "AltLeft");
    assert.equal(lz.scale, 1.15);
    assert.equal(key("keydown", "Digit0", { key: "0", ctrlKey: true, shiftKey: true }).prevented, true);
    assert.equal(lz.scale, 1);
    lz.destroy();
  });

  test("unfocused main pane: async physical Left Alt check zooms smoothly; Right Alt never zooms", async () => {
    const { target, wheel, blur } = fakeDom();
    let probeCalls = 0;
    let physLeftAlt = true;
    const lz = createLensZoom(target, {
      checkLeftAlt: () => {
        probeCalls++;
        return Promise.resolve(physLeftAlt);
      },
    });
    // No keydown(AltLeft) ever arrived here (focus is in browser tab or another app).
    wheel({ altKey: true, deltaY: -120 });
    await Promise.resolve();
    assert.equal(probeCalls, 1, "probed physical Left Alt on first unfocused wheel");
    assert.equal(lz.scale, 1.15, "unfocused Left Alt + wheel zoomed in");
    // Second tick uses cached leftAlt synchronously without another IPC call.
    const tick2 = wheel({ altKey: true, deltaY: -120 });
    assert.equal(tick2.prevented, true);
    assert.equal(probeCalls, 1, "subsequent ticks while held stay synchronous");
    assert.equal(lz.scale, 1.3);
    // Normal wheel without altKey clears state; now Right Alt is held in another pane -> probe returns false.
    wheel({ deltaY: 120 });
    physLeftAlt = false;
    const rAltTick1 = wheel({ altKey: true, deltaY: -120 });
    await Promise.resolve();
    assert.equal(rAltTick1.prevented, false, "unfocused Right Alt + wheel must not zoom");
    assert.equal(probeCalls, 2);
    assert.equal(lz.scale, 1.3, "scale unchanged on Right Alt");
    // Subsequent Right Alt tick short-circuits without re-probing until Alt is released.
    wheel({ altKey: true, deltaY: -120 });
    await Promise.resolve();
    assert.equal(probeCalls, 2, "Right Alt cached until released");
    assert.equal(lz.scale, 1.3);
    // Stale in-flight probe cancelled if blur happens before it resolves.
    wheel({ deltaY: 0 });
    blur();
    let resolveStale;
    const lz2 = createLensZoom(target, { checkLeftAlt: () => new Promise((r) => { resolveStale = r; }) });
    wheel({ altKey: true, deltaY: -120 });
    blur();
    resolveStale(true);
    await Promise.resolve();
    assert.equal(lz2.scale, 1, "stale probe after blur must not zoom");
    lz2.destroy();
    lz.destroy();
  });

  test("cross-pane Left Alt relay (setLeftAlt / onLeftAltChange / noteExternalZoom)", () => {
    const { target, wheel, key } = fakeDom();
    const relayed = [];
    let probeCalls = 0;
    const lz = createLensZoom(target, {
      checkLeftAlt: () => { probeCalls++; return true; },
      onLeftAltChange: (down) => relayed.push(down),
    });
    // Browser tab relays Left Alt down -> first wheel over chat zooms synchronously with preventDefault & zero IPC.
    lz.setLeftAlt(true);
    const w1 = wheel({ altKey: true, deltaY: -120 });
    assert.equal(w1.prevented, true, "relayed Left Alt prevents scroll on tick 1");
    assert.equal(lz.scale, 1.15);
    assert.equal(probeCalls, 0, "no fallback IPC needed when relay already synced Left Alt");
    lz.setLeftAlt(false);
    // Focus in chat, Left Alt held locally -> relayed to browser tab; zooming in browser tab suppresses Alt menu on keyup.
    key("keydown", "AltLeft", { altKey: true });
    assert.deepEqual(relayed, [true]);
    lz.noteExternalZoom();
    assert.equal(key("keyup", "AltLeft").prevented, true, "Alt menu suppressed after zooming sibling browser tab");
    assert.deepEqual(relayed, [true, false]);
    lz.destroy();
  });

  test("browser-tab copy (native_browser.rs) matches; no Shift or Ctrl+Shift wheel bind left in labels", () => {
    const nb = read("src-tauri/src/native_browser.rs");
    const lib = read("src-tauri/src/lib.rs");
    const cap = read("src-tauri/capabilities/default.json");
    const inject = nb.slice(nb.indexOf("const BROWSER_UX_INIT_JS"), nb.indexOf("include_str!(\"page_dock_init.js\")"));
    assert.ok(inject.includes("hmd_lens:in"), "found the injected browser-tab script");
    assert.match(inject, /if \(!rAlt && e\.altKey && !e\.ctrlKey && !e\.shiftKey && !e\.metaKey && e\.deltaY\) \{/);
    assert.match(inject, /if \(lAlt\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); altZoomed = true; \}/);
    assert.match(inject, /window\.__hmdSetLAlt = \(v\) => \{ lAlt = !!v; if \(!lAlt\) altZoomed = false; \};/);
    assert.match(inject, /post\('hmd_alt_left:1'\)/);
    assert.match(inject, /post\('hmd_alt_left:0'\)/);
    assert.match(inject, /e\.code === 'AltLeft'/);
    assert.match(inject, /if \(altZoomed\) e\.preventDefault\(\)/);
    assert.match(inject, /window\.addEventListener\('blur', altClear\)/);
    assert.match(inject, /document\.addEventListener\('visibilitychange'/);
    assert.doesNotMatch(inject, /e\.shiftKey && !e\.ctrlKey && !e\.altKey/, "Shift+wheel is not intercepted in tabs");
    assert.match(nb, /"hmd_lens:in" \| "hmd_lens:out" => left_alt && !right_alt && !ctrl && !shift,/);
    assert.match(nb, /let held = \|key: VIRTUAL_KEY\| GetAsyncKeyState\(i32::from\(key\.0\)\) < 0;/);
    assert.match(nb, /lens_keys_held\(&msg, held\(VK_CONTROL\), held\(VK_SHIFT\), held\(VK_LMENU\), held\(VK_RMENU\)\)/);
    assert.match(lib, /fn win_left_alt_held\(\) -> bool/);
    assert.match(lib, /GetAsyncKeyState\(i32::from\(VK_LMENU\.0\)\) < 0/);
    assert.match(cap, /"allow-win-left-alt-held"/);
    assert.match(cap, /"allow-win-sync-left-alt"/);
    for (const f of ["web/lens_zoom.js", "web/app.js", "web/styles.css", "web/browser_panel.js"]) {
      const src = read(f);
      assert.doesNotMatch(src, /Ctrl\s*\+\s*Shift\s*\+\s*(Scroll|Wheel|Mouse)/i, `${f} still names the old Ctrl+Shift bind`);
      assert.doesNotMatch(src, /v1\.3\.31: Shift\s*\+\s*Scroll/i, `${f} still labels the Shift+Scroll bind`);
    }
    for (const f of ["web/app.js", "web/styles.css"]) assert.match(read(f), /v1\.3\.31: Left Alt \+ Mouse wheel/);
  });
});
