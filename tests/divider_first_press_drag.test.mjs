// Permanent focused regression test for first-attempt divider drags across all three divider kinds
// (.dock-splitter, .sp-grip, .composer-resize):
//  1. Element blur (textarea#composer, buttons, tabs, inputs) never cancels an active divider drag;
//     only a real window blur (ev.target === window) cancels it.
//  2. All three divider kinds scale viewport coordinates by CSS zoom (--ui-scale) so dragging at
//     125% / 85% UI scale tracks the pointer 1:1 instead of jumping/clamping.
//  3. A splitter whose entire side is collapsed/rigid is marked data-fixed (no misleading resize cursor);
//     any splitter showing a resize cursor moves on the very first press-and-drag.
//  4. Plain clicks without movement still do nothing; tiny upward drag on .composer-resize from
//     single-line responds from the first movement; double-click and right-click actions keep working.
// Headless Chrome (--headless=new) only; real CDP Input.dispatchMouseEvent; zero visible windows.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as holdMove from "../web/hold_move.js";
const { beginResize } = holdMove;
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait2Frames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

const classList = () => {
  const s = new Set();
  return { add: (...c) => c.forEach((x) => s.add(x)), remove: (...c) => c.forEach((x) => s.delete(x)), contains: (c) => s.has(c) };
};

describe("divider first-press unit: capture-phase blur guard and cssZoom", () => {
  test("beginResize ignores element blur (ev.target !== win) and still cancels on window blur (ev.target === win)", () => {
    const win = new EventTarget();
    const body = { classList: classList(), style: { cursor: "", userSelect: "" } };
    const doc = { body, defaultView: win };
    const handle = new EventTarget();
    handle.ownerDocument = doc;
    handle.classList = classList();
    handle.setPointerCapture = () => {};
    handle.releasePointerCapture = () => {};

    const moves = [];
    const ends = [];
    beginResize({ pointerId: 1, preventDefault() {}, stopPropagation() {} }, handle, {
      axis: "x",
      onMove: (e) => moves.push(e.clientX),
      onEnd: (_e, info) => ends.push(info),
    });

    // Simulate a descendant element blur reaching a capture listener on window (target !== win)
    const childEl = { tagName: "TEXTAREA", id: "composer" };
    const childBlur = new Event("blur");
    Object.defineProperty(childBlur, "target", { value: childEl });
    win.dispatchEvent(childBlur);

    assert.equal(ends.length, 0, "descendant element blur must NOT end the resize");
    assert.equal(body.classList.contains("dock-resize-x"), true, "resize stays active after descendant blur");

    const mv = new Event("pointermove");
    mv.clientX = 123;
    win.dispatchEvent(mv);
    assert.deepEqual(moves, [123], "pointermove still delivered after descendant blur");

    // Real window blur (target === win) must still cancel cleanly
    win.dispatchEvent(new Event("blur"));
    assert.equal(ends.length, 1, "real window blur ends the resize once");
    assert.equal(ends[0].cancelled, true, "real window blur marks cancelled");
    assert.equal(body.classList.contains("dock-resize-x"), false, "cursor class cleaned up on window blur");
  });

  test("cssZoom reads currentCSSZoom, falls back to rect/offset ratio, defaults to 1", () => {
    assert.equal(typeof holdMove.cssZoom, "function", "cssZoom helper exported");
    assert.equal(holdMove.cssZoom(null), 1);
    assert.equal(holdMove.cssZoom({ currentCSSZoom: 1.25 }), 1.25);
    assert.equal(holdMove.cssZoom({ offsetWidth: 200, getBoundingClientRect: () => ({ width: 250 }) }), 1.25);
    assert.equal(holdMove.cssZoom({ offsetWidth: 0 }), 1);
  });
});

describe("divider first-press real headless Chrome (CDP mouse input)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo = null;
  let page = null;

  before(async () => {
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["alpha-app", "beta-app"] },
      serverOptions: { requireAuth: true },
    });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await wait2Frames(page);
  });

  after(async () => {
    await page?.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  async function cdpDrag(x0, y0, x1, y1, { steps = 6, stepMs = 8 } = {}) {
    await page.mouse("mouseMoved", Math.max(4, x0 - 30), Math.max(4, y0 - 30), { buttons: 0 });
    await page.mouse("mouseMoved", x0, y0, { buttons: 0 });
    await wait2Frames(page);
    await page.mouse("mousePressed", x0, y0, { buttons: 1 });
    for (let i = 1; i <= steps; i++) {
      await page.mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, { buttons: 1 });
      await sleep(stepMs);
    }
    await page.mouse("mouseReleased", x1, y1, { buttons: 0 });
    await wait2Frames(page);
  }

  test(".dock-splitter (row and col) moves on the FIRST press-and-drag when composer, button, or tab has focus", async () => {
    const ROW_SP = "#dock > .dock-split.row > .dock-splitter:not([data-fixed])";
    const COL_SP = "#dock .dock-split.col > .dock-splitter:not([data-fixed])";

    for (const [label, focusSel, spSel, axis, delta] of [
      ["row after composer focus", "#composer", ROW_SP, "x", 50],
      ["row after Send button focus", "#btnSend", ROW_SP, "x", -45],
      ["row after top-bar tab focus", "#tabs .tab", ROW_SP, "x", 40],
      ["row after dock-tab focus", ".dock-tab", ROW_SP, "x", -40],
      ["col after composer focus", "#composer", COL_SP, "y", 40],
      ["col after button focus", "#btnStartPause", COL_SP, "y", -35],
    ]) {
      await page.evaluate(`document.querySelector(${JSON.stringify(focusSel)})?.focus(); true`);
      await wait2Frames(page);
      const before = await page.evaluate(`(() => {
        const s = document.querySelector(${JSON.stringify(spSel)});
        const r = s.getBoundingClientRect();
        const a = s.previousElementSibling.getBoundingClientRect();
        return {
          x: r.left + r.width / 2,
          y: r.top + Math.min(r.height / 2, 200),
          metric: ${axis === "x" ? "a.width" : "a.height"},
          activeTag: document.activeElement?.tagName,
        };
      })()`);
      assert.ok(before.activeTag && before.activeTag !== "BODY", `${label}: control is focused (${before.activeTag})`);
      const x1 = before.x + (axis === "x" ? delta : 0);
      const y1 = before.y + (axis === "y" ? delta : 0);
      await cdpDrag(before.x, before.y, x1, y1);
      const afterMetric = await page.evaluate(`(() => {
        const s = document.querySelector(${JSON.stringify(spSel)});
        const a = s.previousElementSibling.getBoundingClientRect();
        return ${axis === "x" ? "a.width" : "a.height"};
      })()`);
      const moved = Math.abs(afterMetric - before.metric);
      assert.ok(moved >= Math.abs(delta) * 0.6, `${label}: expected >= ${Math.abs(delta) * 0.6}px move on first press, got ${moved.toFixed(1)}px`);
    }
  });

  test(".sp-grip and .composer-resize keep dragging when a descendant element blurs mid-drag", async () => {
    // .sp-grip
    await page.evaluate(`(() => {
      const sp = document.getElementById("sidePreview");
      const vc = document.getElementById("view-chat");
      sp.hidden = false; vc.classList.add("sp-open"); vc.style.setProperty("--sp-w", "360px");
      document.getElementById("composer").focus();
      return true;
    })()`);
    await wait2Frames(page);
    const sp0 = await page.evaluate(`(() => {
      const r = document.getElementById("spGrip").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + 150, w: document.getElementById("sidePreview").getBoundingClientRect().width };
    })()`);
    await page.mouse("mouseMoved", sp0.x, sp0.y, { buttons: 0 });
    await page.mouse("mousePressed", sp0.x, sp0.y, { buttons: 1 });
    await page.evaluate(`document.getElementById("composer").blur(); true`);
    await page.mouse("mouseMoved", sp0.x - 60, sp0.y, { buttons: 1 });
    await sleep(30);
    await page.mouse("mouseReleased", sp0.x - 60, sp0.y, { buttons: 0 });
    await wait2Frames(page);
    const spW1 = await page.evaluate(`document.getElementById("sidePreview").getBoundingClientRect().width`);
    assert.ok(spW1 - sp0.w >= 45, `.sp-grip resized despite descendant blur (${Math.round(sp0.w)} -> ${Math.round(spW1)})`);

    await page.evaluate(`(() => { document.getElementById("sidePreview").hidden = true; document.getElementById("view-chat").classList.remove("sp-open"); return true; })()`);
    await wait2Frames(page);

    // .composer-resize
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      localStorage.setItem("hmd_composer_h", "90");
      c.style.height = "90px";
      c.focus();
      return true;
    })()`);
    await wait2Frames(page);
    const cr0 = await page.evaluate(`(() => {
      const r = document.getElementById("composerResize").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: document.getElementById("composer").getBoundingClientRect().height };
    })()`);
    await page.mouse("mouseMoved", cr0.x, cr0.y, { buttons: 0 });
    await page.mouse("mousePressed", cr0.x, cr0.y, { buttons: 1 });
    await page.evaluate(`document.getElementById("composer").blur(); true`);
    await page.mouse("mouseMoved", cr0.x, cr0.y - 50, { buttons: 1 });
    await sleep(30);
    await page.mouse("mouseReleased", cr0.x, cr0.y - 50, { buttons: 0 });
    await wait2Frames(page);
    const crH1 = await page.evaluate(`document.getElementById("composer").getBoundingClientRect().height`);
    assert.ok(crH1 - cr0.h >= 35, `.composer-resize resized despite descendant blur (${Math.round(cr0.h)} -> ${Math.round(crH1)})`);
  });

  test("all three divider kinds track the pointer accurately at 125% UI scale without jumping or clamping", async () => {
    await page.evaluate(`window.__hmd.setAppearance({ scale: 125 }); true`);
    await page.waitFor(`getComputedStyle(document.documentElement).getPropertyValue("--ui-scale").trim() === "1.25"`);
    await wait2Frames(page);
    try {
      // 1. .sp-grip at 125%: drag 40 viewport px left -> visual width grows by ~40 viewport px (not jumping +125px)
      await page.evaluate(`(() => {
        const sp = document.getElementById("sidePreview");
        const vc = document.getElementById("view-chat");
        sp.hidden = false; vc.classList.add("sp-open"); vc.style.setProperty("--sp-w", "320px");
        return true;
      })()`);
      await wait2Frames(page);
      const sp0 = await page.evaluate(`(() => {
        const r = document.getElementById("spGrip").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + 150, w: document.getElementById("sidePreview").getBoundingClientRect().width };
      })()`);
      await cdpDrag(sp0.x, sp0.y, sp0.x - 40, sp0.y);
      const sp1 = await page.evaluate(`document.getElementById("sidePreview").getBoundingClientRect().width`);
      assert.ok(Math.abs((sp1 - sp0.w) - 40) <= 6, `.sp-grip at 125% scale: expected +40px visual change, got ${(sp1 - sp0.w).toFixed(1)}px`);
      await cdpDrag(sp0.x - 40, sp0.y, sp0.x, sp0.y);
      const sp2 = await page.evaluate(`document.getElementById("sidePreview").getBoundingClientRect().width`);
      assert.ok(Math.abs(sp2 - sp0.w) <= 6, `.sp-grip at 125% scale returned to start (${sp0.w.toFixed(1)} vs ${sp2.toFixed(1)})`);
      await page.evaluate(`(() => { document.getElementById("sidePreview").hidden = true; document.getElementById("view-chat").classList.remove("sp-open"); return true; })()`);
      await wait2Frames(page);

      // 2. .composer-resize at 125%: drag 40 viewport px up -> visual height grows by ~40 viewport px
      await page.evaluate(`(() => {
        const c = document.getElementById("composer");
        localStorage.setItem("hmd_composer_h", "96");
        c.style.height = "96px";
        return true;
      })()`);
      await wait2Frames(page);
      const cr0 = await page.evaluate(`(() => {
        const r = document.getElementById("composerResize").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: document.getElementById("composer").getBoundingClientRect().height };
      })()`);
      await cdpDrag(cr0.x, cr0.y, cr0.x, cr0.y - 40);
      const cr1 = await page.evaluate(`document.getElementById("composer").getBoundingClientRect().height`);
      assert.ok(Math.abs((cr1 - cr0.h) - 40) <= 6, `.composer-resize at 125% scale: expected +40px visual change, got ${(cr1 - cr0.h).toFixed(1)}px`);

      // 3. .dock-splitter at 125%: drag 50 viewport px right -> left pane visual width grows by ~50px
      const ds0 = await page.evaluate(`(() => {
        const s = document.querySelector("#dock > .dock-split.row > .dock-splitter:not([data-fixed])");
        const r = s.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + 150, w: s.previousElementSibling.getBoundingClientRect().width };
      })()`);
      await cdpDrag(ds0.x, ds0.y, ds0.x + 50, ds0.y);
      const ds1 = await page.evaluate(`document.querySelector("#dock > .dock-split.row > .dock-splitter:not([data-fixed])").previousElementSibling.getBoundingClientRect().width`);
      assert.ok(Math.abs((ds1 - ds0.w) - 50) <= 6, `.dock-splitter at 125% scale: expected +50px visual change, got ${(ds1 - ds0.w).toFixed(1)}px`);
    } finally {
      await page.evaluate(`window.__hmd.setAppearance({ scale: 100 }); true`);
      await page.waitFor(`getComputedStyle(document.documentElement).getPropertyValue("--ui-scale").trim() === "1"`);
      await wait2Frames(page);
    }
  });

  test("collapsed outer strip marks its immovable splitter data-fixed (no misleading resize cursor); live splitter still drags", async () => {
    await page.evaluate(`window.__hmd.dock.collapse("threads", true); true`);
    await wait2Frames(page);
    try {
      const info = await page.evaluate(`(() => {
        const sps = [...document.querySelectorAll("#dock > .dock-split.row > .dock-splitter")];
        return sps.map((s) => ({ fixed: s.dataset.fixed || null, cursor: getComputedStyle(s).cursor }));
      })()`);
      assert.equal(info[0].fixed, "1", "splitter next to outermost collapsed strip is marked data-fixed");
      assert.equal(info[0].cursor, "default", "immovable splitter does not show a resize cursor");
      assert.equal(info[1].fixed, null, "remaining live splitter between open panes stays draggable");
      assert.equal(info[1].cursor, "col-resize", "live splitter shows col-resize cursor");
    } finally {
      await page.evaluate(`window.__hmd.dock.collapse("threads", false); true`);
      await wait2Frames(page);
    }
  });

  test("tiny upward drag (2px) on single-line .composer-resize moves it; plain click (0px) does nothing", async () => {
    await page.evaluate(`(() => {
      localStorage.removeItem("hmd_composer_h");
      document.getElementById("composerResize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return true;
    })()`);
    await wait2Frames(page);
    const c0 = await page.evaluate(`(() => {
      const r = document.getElementById("composerResize").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: document.getElementById("composer").getBoundingClientRect().height, multi: document.getElementById("composerBox").classList.contains("multi") };
    })()`);
    assert.equal(c0.multi, false);

    // Plain click (0px move) must do nothing
    await page.mouse("mouseMoved", c0.x, c0.y, { buttons: 0 });
    await page.mouse("mousePressed", c0.x, c0.y, { buttons: 1 });
    await page.mouse("mouseReleased", c0.x, c0.y, { buttons: 0 });
    await wait2Frames(page);
    const afterClick = await page.evaluate(`({ h: document.getElementById("composer").getBoundingClientRect().height, multi: document.getElementById("composerBox").classList.contains("multi") })`);
    assert.equal(afterClick.multi, false, "plain click keeps single-line box unchanged");
    assert.equal(Math.round(afterClick.h), Math.round(c0.h), "plain click does not change height");

    // 2px upward drag responds from the first movement
    await cdpDrag(c0.x, c0.y, c0.x, c0.y - 2, { steps: 2, stepMs: 8 });
    const afterTiny = await page.evaluate(`({ h: document.getElementById("composer").getBoundingClientRect().height, multi: document.getElementById("composerBox").classList.contains("multi") })`);
    assert.ok(afterTiny.h > c0.h + 0.5, `2px upward drag grew composer (${c0.h.toFixed(1)} -> ${afterTiny.h.toFixed(1)})`);
    assert.deepEqual(page.errors, []);
  });
});
