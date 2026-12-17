// v1.3.11 Sketchpad cursor-to-drawing alignment.
// Bug: the dockable Sketchpad canvas is `width:100%; height:100%; object-fit: contain` inside .sketch-stage, so the
// 1280x760 bitmap is LETTERBOXED inside a much wider CSS box (dark margins when sidebars collapse). The old point()
// mapped the pointer against the full border box, so strokes landed far from the cursor along the letterboxed axis
// (and the 1px border was ignored). Fix: one shared mapper (mapClientToCanvas / canvasPointFromEvent) for every tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mapClientToCanvas, canvasPointFromEvent } from "../web/sketchpad.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} !== ${b}`);
const W = 1280; const H = 760;

// Wide stage after collapsing sidebars: 1802x760 CSS box, 1px border -> 1800x758 content; contain scale = 758/760.
const wide = { rect: { left: 100, top: 50, width: 1802, height: 760 }, layoutW: 1802, layoutH: 760, bitmapW: W, bitmapH: H, border: [1, 1, 1, 1], fit: "contain" };
const k = 758 / 760; const dw = W * k; const ox = (1800 - dw) / 2; // letterbox margin on each side

test("letterboxed contain: cursor on a bitmap point maps back to that exact bitmap point", () => {
  for (const [bx, by] of [[0, 0], [W, H], [640, 380], [100, 700], [1200, 20]]) {
    const cx = 100 + 1 + ox + bx * k; const cy = 50 + 1 + by * k;
    const p = mapClientToCanvas(cx, cy, wide);
    near(p.x, bx, `x for ${bx}`); near(p.y, by, `y for ${by}`); assert.equal(p.inside, true);
  }
});

test("the old full-rect formula is wrong under the same letterbox (reproduces the reported mismatch)", () => {
  const cx = 100 + 1 + ox + 100 * k; const cy = 50 + 1 + 380 * k;
  const r = wide.rect; const oldX = (cx - r.left) * W / r.width;
  assert.ok(Math.abs(oldX - 100) > 100, `old mapping was off by ${oldX - 100}px`);
  near(mapClientToCanvas(cx, cy, wide).x, 100, "new mapping");
});

test("pointer in the dark letterbox margin is flagged outside (no stroke starts there)", () => {
  assert.equal(mapClientToCanvas(100 + 1 + ox / 2, 300, wide).inside, false);
  assert.equal(mapClientToCanvas(100 + 1 + ox + dw + ox / 2, 300, wide).inside, false);
});

test("tall stage letterboxes vertically (top/bottom margins)", () => {
  const tall = { rect: { left: 0, top: 0, width: 640, height: 900 }, layoutW: 640, layoutH: 900, bitmapW: W, bitmapH: H, fit: "contain" };
  const s = 640 / W; const oy = (900 - H * s) / 2;
  const p = mapClientToCanvas(320, oy + 380 * s, tall); near(p.x, 640, "x"); near(p.y, 380, "y");
  assert.equal(mapClientToCanvas(320, oy / 2, tall).inside, false);
});

test("non-1:1 CSS vs backing scale with fill (modal canvas) maps per-axis", () => {
  const p = mapClientToCanvas(10 + 450, 20 + 135, { rect: { left: 10, top: 20, width: 900, height: 270 }, layoutW: 900, layoutH: 270, bitmapW: 900, bitmapH: 540, fit: "fill" });
  near(p.x, 450, "x"); near(p.y, 270, "y");
});

test("CSS zoom / --ui-scale 1.25 and DPR independence: visual rect vs layout size", () => {
  // layout 1802x760, zoomed 1.25 -> visual 2252.5x950. Bitmap size is explicit, so devicePixelRatio never enters.
  const z = 1.25; const zoomed = { ...wide, rect: { left: 80, top: 40, width: 1802 * z, height: 760 * z } };
  const cx = 80 + (1 + ox + 900 * k) * z; const cy = 40 + (1 + 500 * k) * z;
  const p = mapClientToCanvas(cx, cy, zoomed); near(p.x, 900, "x"); near(p.y, 500, "y");
});

test("resize: same bitmap point stays aligned across stage sizes (no cached geometry)", () => {
  for (const [w, h] of [[1802, 760], [1000, 760], [1280, 760], [700, 1200]]) {
    const cw = w - 2; const ch = h - 2; const s = Math.min(cw / W, ch / H);
    const opts = { rect: { left: 0, top: 0, width: w, height: h }, layoutW: w, layoutH: h, bitmapW: W, bitmapH: H, border: [1, 1, 1, 1], fit: "contain" };
    const p = mapClientToCanvas(1 + (cw - W * s) / 2 + 333 * s, 1 + (ch - H * s) / 2 + 222 * s, opts);
    near(p.x, 333, `x @${w}x${h}`); near(p.y, 222, `y @${w}x${h}`);
  }
});

test("cover / none / scale-down and object-position keywords", () => {
  const base = { rect: { left: 0, top: 0, width: 640, height: 640 }, layoutW: 640, layoutH: 640, bitmapW: 1280, bitmapH: 640 };
  near(mapClientToCanvas(320, 320, { ...base, fit: "cover" }).x, 640, "cover center");
  near(mapClientToCanvas(0, 0, { ...base, fit: "none", position: "left top" }).x, 0, "none left");
  near(mapClientToCanvas(0, 0, { ...base, fit: "contain", position: "top left" }).y, 0, "contain top");
  near(mapClientToCanvas(10, 0, { ...base, fit: "scale-down", position: "0 0" }).x, 20, "scale-down");
});

test("canvasPointFromEvent reads live border / object-fit / offset size from the canvas", () => {
  const cs = { borderTopWidth: "1px", borderRightWidth: "1px", borderBottomWidth: "1px", borderLeftWidth: "1px", paddingTop: "0px", paddingRight: "0px", paddingBottom: "0px", paddingLeft: "0px", objectFit: "contain", objectPosition: "50% 50%" };
  const canvas = { width: W, height: H, offsetWidth: 1802, offsetHeight: 760, getBoundingClientRect: () => wide.rect, ownerDocument: { defaultView: { getComputedStyle: () => cs } } };
  const p = canvasPointFromEvent(canvas, { clientX: 100 + 1 + ox + 640 * k, clientY: 50 + 1 + 380 * k });
  near(p.x, 640, "x"); near(p.y, 380, "y");
});

test("wiring: every Sketchpad pointer path uses the single shared mapper (no ad-hoc rect math)", () => {
  const src = read("web", "sketchpad.js");
  assert.doesNotMatch(src, /\bpoint\(e\)/, "old per-surface point() helper is gone");
  assert.equal((src.match(/getBoundingClientRect\(\)/g) || []).length, 1, "only canvasPointFromEvent reads the rect");
  assert.ok((src.match(/canvasPointFromEvent\(canvas, e\)/g) || []).length >= 4, "modal + panel down/move share it");
  assert.match(src, /if \(!inside\) return;/);
  // the CSS that letterboxes is still there, so the mapper MUST stay fit-aware
  assert.match(read("web", "styles.css"), /\.sketch-stage canvas \{[^}]*object-fit: contain/);
});
