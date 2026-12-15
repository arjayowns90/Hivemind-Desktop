// v1.2.34 Live Usage zoom & pan: cursor-anchored wheel zoom, full-range drag, adaptive axis, double-click reset.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { zoomView, panView, viewZoom, viewPos, isZoomed, usageTicks, tickLabel, FULL_VIEW, USAGE_ZOOM_MAX } from "../web/usage_chart.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} ~ ${b}`);

describe("v1.2.34 unit: zoom & pan maths", () => {
  test("the timeline spot under the cursor stays under it", () => {
    let v = FULL_VIEW;
    for (const f of [0.3, 0.3, 0.3]) { const at = v.start + f * (v.end - v.start); v = zoomView(v, 1.5, f, 14); near(viewPos(v, at), f * 100); }
    near(viewZoom(v), 3.375);
  });
  test("limits: 14x weekly, 10x 5-hour, never below 1x, never outside 0..100", () => {
    assert.deepEqual(USAGE_ZOOM_MAX, { "7d": 14, "5h": 10 });
    near(viewZoom(zoomView(FULL_VIEW, 1e6, 0.5, 14)), 14); assert.deepEqual(zoomView({ start: 40, end: 60 }, 1e-6, 0.5, 14), FULL_VIEW);
    const edge = zoomView(FULL_VIEW, 4, 1, 14); near(edge.end, 100); near(edge.start, 75); assert.equal(isZoomed(FULL_VIEW), false);
  });
  test("pan reaches both ends of the window and stops there", () => {
    let v = zoomView(FULL_VIEW, 14, 0, 14); const span = v.end - v.start;
    for (let i = 0; i < 20; i++) v = panView(v, -1);
    near(v.end, 100); near(v.end - v.start, span); assert.ok(v.start > (6 / 7) * 100, "Day 7 is in view");
    for (let i = 0; i < 20; i++) v = panView(v, 1);
    near(v.start, 0);
  });
  test("labels adapt and never overlap at any zoom, position or width", () => {
    assert.equal(tickLabel("7d", 1440 + 720), "Day 2 12h"); assert.equal(tickLabel("7d", 2880), "Day 3 0h"); assert.equal(tickLabel("5h", 90), "1h 30m"); assert.equal(tickLabel("5h", 120), "2h");
    for (const win of ["7d", "5h"]) for (const z of [1.2, 2, 3.5, 6, 10, 14]) for (const c of [0, 0.37, 1]) for (const px of [150, 320, 900]) {
      const w = win === "7d" ? 58 : 42; const t = usageTicks(win, zoomView(FULL_VIEW, z, c, USAGE_ZOOM_MAX[win]), px, w);
      const xs = t.labels.map((l) => (l.pos / 100) * px);
      xs.forEach((x, i) => { assert.ok(x - w / 2 >= -1 && x + w / 2 <= px + 1, "inside the plot"); if (i) assert.ok(x - xs[i - 1] >= w, `overlap ${win} ${z}x ${px}px`); });
      assert.ok(t.lines.every((x) => x > 0 && x < 100));
    }
    const day = usageTicks("7d", { start: (1 / 7) * 100, end: (3 / 7) * 100 }, 520, 58);
    assert.ok(day.labels.some((l) => l.text === "Day 2 12h") && day.labels.some((l) => l.text === "Day 3 0h"), JSON.stringify(day));
  });
});

describe("v1.2.34 real headless Chrome: wheel, drag, double-click", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; let box;
  const view = (w = "7d") => page.evaluate(`window.__hmd.usage.view("${w}")`);
  const labels = (id = "wkChart") => page.evaluate(`[...document.querySelectorAll("#${id} .hb-axis span")].map((s) => { const r = s.getBoundingClientRect(); return { t: s.textContent, l: r.left, r: r.right }; })`);
  const plot = (id) => page.evaluate(`(() => { const r = document.querySelector("#${id} .hb-plot").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  const wheel = async (x, y, dy, n = 1) => { for (let i = 0; i < n; i++) { await page.S("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: dy }); await sleep(30); } await sleep(450); };
  const drag = async (y, x0, x1) => {
    await page.hoverAt(x0, y); await page.mouse("mousePressed", x0, y);
    for (let i = 1; i <= 6; i++) await page.mouse("mouseMoved", x0 + ((x1 - x0) * i) / 6, y);
    await page.mouse("mouseReleased", x1, y, { buttons: 0 }); await sleep(60);
  };
  const cursor = () => page.evaluate(`getComputedStyle(document.querySelector("#wkChart .hb-plot")).cursor`);
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
    await page.waitFor(`document.querySelectorAll("#wkChart .hb-row").length > 2`); await sleep(300); box = await plot("wkChart");
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("wheel up zooms in at the cursor; the page does not scroll", async () => {
    assert.deepEqual((await labels()).map((l) => l.t), ["Day 1", "Day 2", "Day 3", "Day 4", "Day 5", "Day 6", "Day 7"]);
    await page.evaluate(`window.__pd = null; document.getElementById("wkChart").addEventListener("wheel", (e) => setTimeout(() => { window.__pd = e.defaultPrevented; })); true`);
    await wheel(box.x + box.w * 0.4, box.y + 12, -120, 5);
    const v = await view(); assert.ok(viewZoom(v) > 3 && viewZoom(v) <= 14, JSON.stringify(v)); near(viewPos(v, 40), 40, 0.6); assert.equal(await page.evaluate(`window.__pd`), true);
    const l = await labels(); assert.ok(l.some((q) => /^Day \d \d+h$/.test(q.t)), JSON.stringify(l)); l.forEach((q, i) => { if (i) assert.ok(q.l >= l[i - 1].r, "labels never overlap"); });
    assert.equal(await page.evaluate(`document.querySelector("[data-zoom-reset='7d']").textContent`), "1×"); assert.equal((await view("5h")).end, 100, "the other chart is untouched");
    assert.equal(await cursor(), "grab");
  });
  test("max zoom, then dragging goes all the way from Day 1 to Day 7 without moving the panel", async () => {
    const y = box.y + 12; const L = box.x + 15; const R = box.x + box.w - 15;
    await wheel(box.x + 5, y, -120, 14); near(viewZoom(await view()), 14, 0.01);
    for (let i = 0; i < 20; i++) await drag(y, L, R);
    near((await view()).start, 0, 0.01); assert.match((await labels())[0].t, /^Day 1 /);
    const panes = await page.evaluate(`JSON.stringify(window.__hmd.layout().profiles)`);
    await page.hoverAt(R, y); await page.mouse("mousePressed", R, y); await sleep(700);
    assert.equal(await cursor(), "grabbing"); assert.equal(await page.evaluate(`document.body.classList.contains("dock-dragging")`), false, "a long press pans, it never picks the panel up");
    await page.mouse("mouseReleased", R, y, { buttons: 0 });
    for (let i = 0; i < 20; i++) await drag(y, R, L);
    near((await view()).end, 100, 0.01); assert.match((await labels()).pop().t, /^Day 7 /); assert.ok(await page.evaluate(`!!document.querySelector("#wkChart .hb-end")`), "the reset line is in view");
    assert.equal(await page.evaluate(`JSON.stringify(window.__hmd.layout().profiles)`), panes);
  });
  test("bars and pace ticks stay clipped to the plot", async () => {
    const r = await page.evaluate(`(() => { const p = document.querySelector("#wkChart .hb-plot").getBoundingClientRect(); return { clip: getComputedStyle(document.querySelector("#wkChart .hb-row")).clipPath, out: [...document.querySelectorAll("#wkChart .hb-pace")].filter((e) => { const q = e.getBoundingClientRect(); return q.right < p.left || q.left > p.right; }).length }; })()`);
    assert.match(r.clip, /inset/); assert.equal(r.out, 0);
  });
  test("double-click resets; wheel down ends at 1x; the 1x pill resets; the zoom survives a data refresh", async () => {
    const x = box.x + box.w / 2; const y = box.y + 12; await page.hoverAt(x, y);
    for (const n of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await page.S("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: n });
    await sleep(500); assert.deepEqual(await view(), FULL_VIEW); assert.deepEqual((await labels()).map((l) => l.t).slice(0, 2), ["Day 1", "Day 2"]);
    await wheel(x, y, -120, 3); const v = await view(); await page.evaluate(`window.__hmd.usage.render(); true`);
    assert.deepEqual(await view(), v); assert.ok(await page.evaluate(`!!document.querySelector("#wkChart .hb-plot.zoomed")`));
    await wheel(x, y, 120, 8); assert.deepEqual(await view(), FULL_VIEW);
    const f = await plot("fhChart"); await wheel(f.x + f.w / 2, f.y + 12, -120, 20); near(viewZoom(await view("5h")), 10, 0.01); assert.ok((await labels("fhChart")).some((l) => /m$/.test(l.t)));
    await page.evaluate(`document.querySelector("[data-zoom-reset='5h']").click(); true`); await sleep(500); assert.deepEqual(await view("5h"), FULL_VIEW);
    assert.deepEqual(page.errors, []);
  });
});
