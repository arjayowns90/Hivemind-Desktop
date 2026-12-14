// v1.2.18 smooth pointer-based model card drag reorder (LIVE READS #models).
//  - pure geometry: computeDropSlot (single row, multi-row wrap, gaps between cards, before first / past last card,
//    no-op drops on the same slot, vertical clamping) and applyProviderOrder (hidden providers keep their positions);
//  - static wiring: no HTML5 draggable on .mcard, .mcard in BODY_DRAG_EXCLUDE + HOLD_EXCLUDE, renderModels deferral,
//    optimistic reorder, CSS for ghost / placeholder / drop bar;
//  - real headless Chrome: press -> 5 px slop -> lifted .mcard-ghost + .mcard-drop-bar + placeholder, renderModels()
//    paused mid-drag, drop persists the exact order via /api/priority, nothing left behind after a drop / Escape /
//    right-click / blur, pointer moves coalesced to one paint per frame, and the BURN / NORMAL / SAVE pill still cycles.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeDropSlot, applyProviderOrder, reorderIds, groupRows, DRAG_SLOP, DRAG_IGNORE } from "../web/model_drag.js";
import { BODY_DRAG_EXCLUDE, HOLD_EXCLUDE } from "../web/hold_move.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a grid of 120 x 80 cards with 8 px gaps starting at (10, 20)
const W = 120; const H = 80; const GAP = 8; const X0 = 10; const Y0 = 20;
const grid = (ids, cols) => ids.map((id, i) => ({ id, left: X0 + (i % cols) * (W + GAP), top: Y0 + Math.floor(i / cols) * (H + GAP), width: W, height: H }));
const at = (cards, id) => cards.find((c) => c.id === id);
const right = (c) => c.left + c.width;
const cy = (c) => c.top + c.height / 2;
const orderAfter = (cards, dragId, slot) => reorderIds(cards.map((c) => c.id), dragId, slot.insertBeforeId);

describe("v1.2.18 unit: computeDropSlot — single row", () => {
  const cards = grid(["a", "b", "c", "d"], 4);
  test("over the right half of c -> lands between c and d, bar centered in the c|d gap", () => {
    const c = at(cards, "c"); const s = computeDropSlot(cards, c.left + W * 0.75, cy(c), "a");
    assert.equal(s.insertBeforeId, "d"); assert.equal(s.changed, true); assert.equal(s.insertIndex, 2);
    assert.deepEqual(orderAfter(cards, "a", s), ["b", "c", "a", "d"]);
    assert.equal(s.barX, (right(c) + at(cards, "d").left) / 2); assert.equal(s.barTop, Y0); assert.equal(s.barHeight, H);
  });
  test("over the left half of c -> lands before c", () => {
    const c = at(cards, "c"); const s = computeDropSlot(cards, c.left + 10, cy(c), "a");
    assert.equal(s.insertBeforeId, "c"); assert.deepEqual(orderAfter(cards, "a", s), ["b", "a", "c", "d"]);
  });
  test("released inside the 8 px gap between b and c still resolves (no lost drop)", () => {
    const b = at(cards, "b"); const s = computeDropSlot(cards, right(b) + 4, cy(b), "d");
    assert.equal(s.insertBeforeId, "c"); assert.equal(s.changed, true); assert.deepEqual(orderAfter(cards, "d", s), ["a", "b", "d", "c"]);
    assert.equal(s.barX, right(b) + GAP / 2);
  });
  test("before the first card (even left of the grid) -> index 0, bar left of the first card", () => {
    const s = computeDropSlot(cards, 0, cy(cards[0]), "d");
    assert.equal(s.insertBeforeId, "a"); assert.equal(s.insertIndex, 0); assert.deepEqual(orderAfter(cards, "d", s), ["d", "a", "b", "c"]);
    assert.equal(s.barX, X0 - GAP / 2);
  });
  test("past the last card -> end of the list, bar right of the last card", () => {
    const d = at(cards, "d"); const s = computeDropSlot(cards, right(d) + 60, cy(d), "a");
    assert.equal(s.insertBeforeId, null); assert.equal(s.insertIndex, 3); assert.deepEqual(orderAfter(cards, "a", s), ["b", "c", "d", "a"]);
    assert.equal(s.barX, right(d) + GAP / 2);
  });
  test("no-op drops (on itself, either neighbouring gap) report changed = false", () => {
    const b = at(cards, "b");
    for (const x of [b.left + 5, b.left + W - 5, b.left - 3, at(cards, "a").left + W * 0.7, at(cards, "c").left + 10]) {
      const s = computeDropSlot(cards, x, cy(b), "b");
      assert.equal(s.changed, false, `x=${x}`); assert.equal(s.insertIndex, 1);
      assert.deepEqual(orderAfter(cards, "b", s), ["a", "b", "c", "d"]);
    }
    const last = computeDropSlot(cards, 9999, cy(b), "d"); assert.equal(last.changed, false);
    const first = computeDropSlot(cards, -50, cy(b), "a"); assert.equal(first.changed, false);
  });
  test("empty input -> null; unknown drag id -> never changed", () => {
    assert.equal(computeDropSlot([], 10, 10, "a"), null);
    assert.equal(computeDropSlot(cards, 300, cy(cards[0]), "zz").changed, false);
  });
});

describe("v1.2.18 unit: computeDropSlot — multi-row wrap", () => {
  const cards = grid(["a", "b", "c", "d", "e", "f", "g"], 3); // rows: a b c | d e f | g
  test("rows are grouped by top (tolerating sub-pixel jitter)", () => {
    const rows = groupRows(cards.map((c, i) => ({ ...c, top: c.top + (i % 2 ? 0.4 : 0) })));
    assert.deepEqual(rows.map((r) => r.cards.map((c) => c.id)), [["a", "b", "c"], ["d", "e", "f"], ["g"]]);
  });
  test("past the end of row 1 -> before d, but the bar stays at the end of row 1", () => {
    const c = at(cards, "c"); const s = computeDropSlot(cards, right(c) + 30, cy(c), "a");
    assert.equal(s.insertBeforeId, "d"); assert.deepEqual(orderAfter(cards, "a", s), ["b", "c", "a", "d", "e", "f", "g"]);
    assert.equal(s.barTop, Y0); assert.equal(s.barX, right(c) + GAP / 2);
  });
  test("start of row 2 -> before d with the bar at the start of row 2", () => {
    const d = at(cards, "d"); const s = computeDropSlot(cards, d.left + 5, cy(d), "g");
    assert.equal(s.insertBeforeId, "d"); assert.equal(s.barTop, d.top); assert.equal(s.barX, d.left - GAP / 2);
    assert.deepEqual(orderAfter(cards, "g", s), ["a", "b", "c", "g", "d", "e", "f"]);
  });
  test("between e and f on row 2, from row 1", () => {
    const e = at(cards, "e"); const s = computeDropSlot(cards, right(e) + 3, cy(e), "a");
    assert.equal(s.insertBeforeId, "f"); assert.equal(s.insertIndex, 4); assert.deepEqual(orderAfter(cards, "a", s), ["b", "c", "d", "e", "a", "f", "g"]);
  });
  test("short last row: anywhere right of g -> end of list", () => {
    const g = at(cards, "g"); const s = computeDropSlot(cards, right(g) + 200, cy(g), "a");
    assert.equal(s.insertBeforeId, null); assert.deepEqual(orderAfter(cards, "a", s), ["b", "c", "d", "e", "f", "g", "a"]);
  });
  test("vertical gap between rows picks the nearest row; above / below the grid clamps to first / last row", () => {
    const b = at(cards, "b");
    assert.equal(computeDropSlot(cards, b.left + 5, b.top + H + 2, "g").barTop, Y0, "2 px under row 1 = row 1");
    assert.equal(computeDropSlot(cards, b.left + 5, b.top + H + GAP - 2, "g").barTop, Y0 + H + GAP, "2 px above row 2 = row 2");
    const above = computeDropSlot(cards, b.left + 5, -400, "g"); assert.equal(above.barTop, Y0); assert.equal(above.insertBeforeId, "b");
    const below = computeDropSlot(cards, at(cards, "g").left + 5, 5000, "a"); assert.equal(below.barTop, Y0 + 2 * (H + GAP)); assert.equal(below.insertBeforeId, "g");
  });
});

describe("v1.2.18 unit: applyProviderOrder / reorderIds", () => {
  const all = ["a", "x", "b", "c", "y", "d"]; const shown = ["a", "b", "c", "d"]; // x, y are hidden (not installed)
  test("hidden providers keep their absolute positions; shown ones take the requested relative order", () => {
    assert.deepEqual(applyProviderOrder(all, shown, "a", "d"), ["b", "x", "c", "a", "y", "d"]);
    assert.deepEqual(applyProviderOrder(all, shown, "d", "a"), ["d", "x", "a", "b", "y", "c"]);
    assert.deepEqual(applyProviderOrder(all, shown, "b", null), ["a", "x", "c", "d", "y", "b"]);
  });
  test("no-op / unknown drags leave the order untouched", () => {
    assert.deepEqual(applyProviderOrder(all, shown, "d", null), all);
    assert.deepEqual(applyProviderOrder(all, shown, "b", "c"), all);
    assert.deepEqual(applyProviderOrder(all, shown, "b", "b"), all);
    assert.deepEqual(applyProviderOrder(all, shown, "x", "a"), all, "a hidden provider is never moved by a card drop");
    assert.deepEqual(applyProviderOrder(all, shown, "zz", "a"), all);
  });
  test("the result is always a permutation of the input", () => {
    for (const d of shown) for (const t of [...shown, null]) assert.deepEqual([...applyProviderOrder(all, shown, d, t)].sort(), [...all].sort());
  });
  test("reorderIds basics", () => {
    assert.deepEqual(reorderIds(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
    assert.deepEqual(reorderIds(["a", "b", "c"], "a", null), ["b", "c", "a"]);
    assert.deepEqual(reorderIds(["a", "b", "c"], "a", "nope"), ["b", "c", "a"], "unknown target = end");
  });
  test("constants", () => {
    assert.equal(DRAG_SLOP, 5);
    for (const s of ["[data-prio]", "button", "a", "input"]) assert.ok(DRAG_IGNORE.split(", ").includes(s), s);
  });
});

describe("v1.2.18 static wiring", () => {
  const app = read("web", "app.js"); const css = read("web", "styles.css"); const md = read("web", "model_drag.js");
  test("no native HTML5 drag on model cards", () => {
    assert.doesNotMatch(app, /class="mcard[^>]*draggable/);
    assert.doesNotMatch(app, /box\.addEventListener\("(dragstart|dragover|drop|dragend)"/);
    assert.match(app, /import \{ attachModelDrag, applyProviderOrder(, splitModelGroups)? \} from "\.\/model_drag\.js";/);
  });
  test(".mcard is excluded from both the immediate pane drag and the press-and-hold pane move", () => {
    assert.ok(BODY_DRAG_EXCLUDE.split(", ").includes(".mcard"));
    assert.ok(HOLD_EXCLUDE.split(", ").includes(".mcard"));
  });
  test("renderModels() defers while a card is dragged and is flushed when the drag ends", () => {
    assert.match(app, /if \(modelDrag\?\.isDragging\(\)\) \{ pendingModelsRender = true; return; \}/);
    assert.match(app, /onEnd: \(\) => \{ if \(pendingModelsRender\) renderModels\(\); \}/);
  });
  test("optimistic reorder renders before the request, and failures restore server truth", () => {
    const i = app.indexOf("onDrop: async"); const blk = app.slice(i, i + 900);
    assert.ok(blk.indexOf("renderModels(); renderCharts();") < blk.indexOf('api("/api/priority", { order })'));
    assert.match(blk, /catch \(err\) \{ toast\(err\.message, \{ error: true \}\); \}\s*await refreshProviders\(\);/);
  });
  test("drag paints are frame-coalesced and rects are measured once (not per pointermove)", () => {
    assert.match(md, /import \{ frameCoalescer \} from "\.\/hold_move\.js";/);
    const mv = md.slice(md.indexOf("function move("), md.indexOf("function start("));
    assert.doesNotMatch(mv, /getBoundingClientRect|measureCards/); assert.match(mv, /frame\.schedule\(\)/);
    assert.match(md, /translate3d\(/);
  });
  test("CSS: ghost, placeholder, drop bar and body class", () => {
    assert.match(css, /\.mcard\.mcard-ghost \{ position: fixed; left: 0; top: 0; margin: 0;[^}]*pointer-events: none; z-index: 9500; will-change: transform;/);
    assert.match(css, /\.mcard\.mcard-placeholder \{ opacity: \.28; border: 1px dashed/);
    assert.match(css, /\.mcard-drop-bar \{ position: fixed;[^}]*width: 3px;[^}]*pointer-events: none; z-index: 9499; will-change: transform;/);
    assert.match(css, /body\.mcard-dragging-body, body\.mcard-dragging-body \* \{ user-select: none !important; cursor: grabbing !important; \}/);
    assert.doesNotMatch(css, /\.mcard\.(dragging|over)\b/);
  });
  test("no personal paths in the new files", () => {
    for (const src of [md, read("tests", "v1218_model_drag.test.mjs")]) assert.doesNotMatch(src, /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});

// ------------------------------------------------------------------ real headless Chrome
const BROWSER = findBrowser();
const LEFTOVER_JS = `(() => ({ ghost: document.querySelectorAll(".mcard-ghost").length, bar: document.querySelectorAll(".mcard-drop-bar").length, body: document.body.classList.contains("mcard-dragging-body"), placeholder: document.querySelectorAll(".mcard-placeholder").length, dragging: window.__hmd.modelDrag().dragging }))()`;
const CLEAN = { ghost: 0, bar: 0, body: false, placeholder: 0, dragging: false };
// v1.2.20: drags stay inside their own section (.models-grid); this suite drives the Quota models section
const QCARDS = `#models .models-quota .mcard`;
const CARDS_JS = `[...document.querySelectorAll("${QCARDS}")].map((el) => { const r = el.getBoundingClientRect(); return { id: el.dataset.id, left: r.left, top: r.top, width: r.width, height: r.height }; })`;
const ORDER_JS = `fetch("/api/providers?token=" + encodeURIComponent(sessionStorage.getItem("hmd_access_token") || "")).then((r) => r.json()).then((j) => j.providers.map((p) => p.id))`;
const SPY_JS = `(() => { window.__prioCalls = []; const f = window.fetch; window.fetch = (u, o) => { if (String(u).includes("/api/priority")) window.__prioCalls.push(JSON.parse(o?.body || "{}")); return f(u, o); }; return true; })()`;
const FRAMES_JS = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`;

describe("v1.2.18 real headless Chrome: pointer-based model card reorder", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.evaluate(`window.__hmd.dock.openPanel("models"); true`);
    await page.waitFor(`document.querySelectorAll("${QCARDS}").length >= 3 && document.querySelector("#models .mcard").getBoundingClientRect().width > 40`);
    await sleep(300);
    // every card is really on screen and hit-testable (no tab, header or overlay covering it)
    await page.waitFor(`[...document.querySelectorAll("${QCARDS}")].every((c) => { const r = c.getBoundingClientRect(); return document.elementFromPoint(r.left + 20, r.top + 10)?.closest(".mcard") === c; })`);
    // v1.2.31: under full-suite load, late usage telemetry can still add / re-sort quota cards after they first become
    // hit-testable; wait until ids + positions hold still for 600 ms so the drag targets the card it measured
    { let last = ""; let since = Date.now(); const t0 = Date.now();
      while (Date.now() - since < 600 && Date.now() - t0 < 15_000) {
        const now = JSON.stringify((await page.evaluate(CARDS_JS)).map((c) => [c.id, Math.round(c.left), Math.round(c.top)]));
        if (now !== last) { last = now; since = Date.now(); }
        await sleep(100);
      } }
    await page.evaluate(SPY_JS);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const titleOf = (c) => ({ x: Math.round(c.left + Math.min(30, c.width / 4)), y: Math.round(c.top + 10) }); // the "#n · name" line, never the pill
  const press = async (p) => { await page.hoverAt(p.x, p.y); await page.mouse("mousePressed", p.x, p.y); };
  const moveTo = async (x, y) => { await page.mouse("mouseMoved", Math.round(x), Math.round(y)); await page.evaluate(FRAMES_JS); };
  const release = (x, y) => page.mouse("mouseReleased", Math.round(x), Math.round(y), { buttons: 0 });

  test("press -> 5 px slop -> lifted ghost + drop bar; renderModels paused; drop persists the exact order", async () => {
    const cards = await page.evaluate(CARDS_JS); const ids = cards.map((c) => c.id);
    const all0 = await page.evaluate(ORDER_JS);
    const src = cards[0]; const p = titleOf(src);
    await press(p);
    await moveTo(p.x + 3, p.y); // inside the slop: still a plain click
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN, "no drag inside the 5 px slop");

    // target: the right half of the 3rd card (between it and the next one)
    const t = cards[2]; const tx = t.left + t.width * 0.75; const ty = t.top + t.height / 2;
    await moveTo(p.x + 20, p.y + 4); await moveTo((p.x + tx) / 2, (p.y + ty) / 2); await moveTo(tx, ty);
    const mid = await page.evaluate(`(() => { const g = document.querySelector(".mcard-ghost"); const b = document.querySelector(".mcard-drop-bar"); const gr = g?.getBoundingClientRect(); const br = b?.getBoundingClientRect();
      return { ...${LEFTOVER_JS}, ghostId: g?.dataset.id, ghostCx: gr && gr.left + gr.width / 2, ghostCy: gr && gr.top + gr.height / 2, ghostZ: g && getComputedStyle(g).zIndex, ghostPE: g && getComputedStyle(g).pointerEvents, ghostPos: g && getComputedStyle(g).position,
        barOn: b?.classList.contains("on"), barX: br && br.left + br.width / 2, barTop: br?.top, barH: br?.height, phOpacity: getComputedStyle(document.querySelector(".mcard-placeholder")).opacity, cursor: getComputedStyle(document.body).cursor }; })()`);
    assert.equal(mid.ghost, 1); assert.equal(mid.bar, 1); assert.equal(mid.body, true); assert.equal(mid.placeholder, 1); assert.equal(mid.dragging, true);
    assert.equal(mid.ghostId, src.id); assert.equal(mid.ghostPos, "fixed"); assert.equal(mid.ghostPE, "none"); assert.equal(mid.ghostZ, "9500");
    assert.equal(mid.phOpacity, "0.28"); assert.equal(mid.cursor, "grabbing");
    // anchored at the grab offset: the ghost moved by exactly the pointer delta (center within the lift's few px)
    assert.ok(Math.abs(mid.ghostCx - (src.left + src.width / 2 + (tx - p.x))) < 8, `ghost x ${mid.ghostCx}`);
    assert.ok(Math.abs(mid.ghostCy - (src.top + src.height / 2 + (ty - p.y))) < 8, `ghost y ${mid.ghostCy}`);
    const slot = computeDropSlot(cards, tx, ty, src.id);
    assert.equal(slot.changed, true); assert.equal(mid.barOn, true);
    assert.ok(Math.abs(mid.barX - slot.barX) <= 1.5, `bar x ${mid.barX} vs ${slot.barX}`); assert.ok(Math.abs(mid.barTop - slot.barTop) <= 1); assert.ok(Math.abs(mid.barH - slot.barHeight) <= 1);

    // background renderModels() mid-drag keeps the DOM; it is flushed after the drop
    const paused = await page.evaluate(`(() => { const c = document.querySelector('#models .mcard'); window.__hmd.renderModels(); return { same: document.querySelector('#models .mcard') === c && c.isConnected, ...window.__hmd.modelDrag() }; })()`);
    assert.deepEqual(paused, { same: true, dragging: true, pending: true });

    await release(tx, ty);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN, "nothing left behind after the drop");
    const expectShown = reorderIds(ids, src.id, slot.insertBeforeId);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll("${QCARDS}")].map((c) => c.dataset.id)`), expectShown, "optimistic order shown at once");
    const expectAll = applyProviderOrder(all0, ids, src.id, slot.insertBeforeId);
    await page.waitFor(`window.__prioCalls.length === 1`);
    assert.deepEqual(await page.evaluate(`window.__prioCalls[0]`), { order: expectAll });
    const t0 = Date.now(); let all1; while (Date.now() - t0 < 5000) { all1 = await page.evaluate(ORDER_JS); if (JSON.stringify(all1) === JSON.stringify(expectAll)) break; await sleep(80); }
    assert.deepEqual(all1, expectAll, "server order"); assert.deepEqual(demo.app.store.state.order.filter((id) => all1.includes(id)), expectAll);
    await sleep(300);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll("${QCARDS}")].map((c) => c.dataset.id)`), expectShown, "stays put after refreshProviders");
    assert.equal((await page.evaluate("window.__hmd.modelDrag()")).pending, false);
  });

  const lift = async () => {
    const cards = await page.evaluate(CARDS_JS); const p = titleOf(cards[0]); const t = cards[2];
    await press(p); await moveTo(p.x + 30, p.y + 2); await moveTo(t.left + t.width * 0.75, t.top + t.height / 2);
    assert.equal((await page.evaluate(LEFTOVER_JS)).ghost, 1, "lifted");
    return { cards, t };
  };
  const unchanged = async (cards) => {
    await sleep(200);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll("${QCARDS}")].map((c) => c.dataset.id)`), cards.map((c) => c.id));
  };

  test("Escape cancels: everything removed at once, no request, order unchanged", async () => {
    const n0 = await page.evaluate("window.__prioCalls.length");
    const { cards, t } = await lift();
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    await moveTo(t.left + 5, t.top + 5); await release(t.left + 5, t.top + 5);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    assert.equal(await page.evaluate("window.__prioCalls.length"), n0); await unchanged(cards);
  });

  test("right-click and window blur cancel too", async () => {
    const n0 = await page.evaluate("window.__prioCalls.length");
    let { cards, t } = await lift();
    await page.S("Input.dispatchMouseEvent", { type: "mousePressed", x: Math.round(t.left + 10), y: Math.round(t.top + 10), button: "right", buttons: 3, clickCount: 1 });
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN, "right button");
    await page.S("Input.dispatchMouseEvent", { type: "mouseReleased", x: Math.round(t.left + 10), y: Math.round(t.top + 10), button: "right", buttons: 1, clickCount: 1 });
    await release(t.left + 10, t.top + 10);
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); // close any context menu
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    ({ cards, t } = await lift());
    await page.evaluate(`window.dispatchEvent(new Event("blur")); true`);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN, "blur");
    await release(t.left + 10, t.top + 10);
    assert.equal(await page.evaluate("window.__prioCalls.length"), n0); await unchanged(cards);
  });

  test("dropping on the card's own slot is a no-op (no request, bar hidden)", async () => {
    const n0 = await page.evaluate("window.__prioCalls.length");
    const cards = await page.evaluate(CARDS_JS); const c = cards[1]; const p = titleOf(c);
    await press(p); await moveTo(p.x + 12, p.y + 3);
    assert.equal((await page.evaluate(LEFTOVER_JS)).ghost, 1);
    assert.equal(await page.evaluate(`document.querySelector(".mcard-drop-bar").classList.contains("on")`), false);
    await release(p.x + 12, p.y + 3);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    assert.equal(await page.evaluate("window.__prioCalls.length"), n0); await unchanged(cards);
  });

  test("120 synchronous pointermoves -> zero synchronous ghost writes, one paint on the next frame", async () => {
    const r = await page.evaluate(`(async () => {
      const card = document.querySelectorAll("#models .mcard")[0]; const rc = card.getBoundingClientRect(); const x0 = rc.left + 20; const y0 = rc.top + 10;
      const ev = (type, x, y, buttons) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 77, pointerType: "mouse", isPrimary: true, button: 0, buttons, clientX: x, clientY: y, view: window });
      card.dispatchEvent(ev("pointerdown", x0, y0, 1));
      window.dispatchEvent(ev("pointermove", x0 + 30, y0, 1)); // activates (one immediate paint)
      const g = document.querySelector(".mcard-ghost"); let seen = 0; const mo = new MutationObserver((recs) => { seen += recs.length; }); mo.observe(g, { attributes: true, attributeFilter: ["style"] });
      for (let i = 1; i <= 120; i++) window.dispatchEvent(ev("pointermove", x0 + 30 + i, y0 + (i % 5), 1));
      const sync = seen + mo.takeRecords().length;
      await new Promise((r) => requestAnimationFrame(() => r()));
      const after = seen + mo.takeRecords().length - sync; const tf = g.style.transform;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      mo.disconnect(); return { sync, after, tf };
    })()`);
    assert.equal(r.sync, 0, "no layout / style write per raw pointermove"); assert.equal(r.after, 1, "exactly one write per frame");
    assert.match(r.tf, /^translate3d\(.+\) scale\(1\.035\) rotate\(-0\.8deg\)$/);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
  });

  test("clicking the BURN / NORMAL / SAVE pill cycles priority and never starts a drag", async () => {
    const n0 = await page.evaluate("window.__prioCalls.length");
    const b = await page.evaluate(`(() => { const el = document.querySelector("#models .mcard [data-prio]"); const r = el.getBoundingClientRect(); return { id: el.dataset.prio, text: el.textContent.trim(), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    const NEXT = { BURN: "NORMAL", NORMAL: "SAVE", SAVE: "NORMAL" };
    await press(b);
    await page.mouse("mouseMoved", b.x + 8, b.y + 1); await page.evaluate(FRAMES_JS); // even a sloppy click on the pill is no drag
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    await page.mouse("mouseMoved", b.x, b.y); await release(b.x, b.y);
    await page.waitFor(`document.querySelector('#models [data-prio="${b.id}"]')?.textContent.trim() === "${NEXT[b.text]}"`, 5000);
    const calls = await page.evaluate(`window.__prioCalls.slice(${n0})`);
    assert.deepEqual(calls, [{ id: b.id, prio: NEXT[b.text].toLowerCase() }]);
    assert.equal(demo.app.store.state.priorities[b.id], NEXT[b.text].toLowerCase());
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
  });

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});
