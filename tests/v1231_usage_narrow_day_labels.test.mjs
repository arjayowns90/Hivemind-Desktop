// v1.2.31 Live Usage narrow weekly day labels proof:
// Weekly axis shows plain numbers ("1".."7") when the chart container is too narrow for "Day 1".."Day 7" without
// overlap, and keeps full "Day 1".."Day 7" when there is room. Decided from the chart's own width (container-based),
// not window width. 5-hour labels ("1h".."5h") stay untouched with zero overlap across 130..480 px.
// Headless Chrome (--headless=new) only; zero visible windows; no real model process starts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { weeklyShortAxisNeeded } from "../web/usage_chart.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

describe("v1.2.31 narrow weekly day labels: unit + static", () => {
  test("weeklyShortAxisNeeded switches based on plot width, font size, and measured label width", () => {
    assert.equal(weeklyShortAxisNeeded(100, 10.5), true);
    assert.equal(weeklyShortAxisNeeded(130, 10.5), true);
    assert.equal(weeklyShortAxisNeeded(170, 10.5), true);
    assert.equal(weeklyShortAxisNeeded(190, 10.5), true);
    assert.equal(weeklyShortAxisNeeded(240, 10.5), false);
    assert.equal(weeklyShortAxisNeeded(278, 10.5), false);
    assert.equal(weeklyShortAxisNeeded(0, 10.5), false);
    // When actual rendered max label width is measured, decision is exact: 7 * (maxLabel + gap)
    assert.equal(weeklyShortAxisNeeded(200, 10.5, 31), true);
    assert.equal(weeklyShortAxisNeeded(250, 10.5, 31), false);
  });

  test("styles.css stays LF-only and never uses overflow-x: auto or overflow-x: scroll", () => {
    const raw = fs.readFileSync(path.join(ROOT, "web", "styles.css"));
    assert.ok(!raw.includes(13), "web/styles.css must stay LF-only");
    assert.ok(!/overflow-x\s*:\s*(auto|scroll)\b/i.test(raw.toString("utf8")), "forbidden overflow-x rule");
  });
});

describe("v1.2.31 Live Usage weekly day labels geometry (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo;
  let page;

  const setRightWidth = async (w) => {
    await page.evaluate(`(() => {
      const col = document.querySelector('#dock .dock-pane[data-active="charts"]')?.closest('.dock-split.col');
      if (!col) return false;
      col.style.flex = '0 0 ${w}px';
      col.style.minWidth = '0';
      col.style.width = '${w}px';
      window.dispatchEvent(new Event('resize'));
      return true;
    })()`);
    await sleep(80);
    await waitTwoFrames(page);
  };

  const measureAxis = (sel) =>
    page.evaluate(`(() => {
      const plot = document.querySelector(${JSON.stringify(sel)} + " .hb-plot");
      const spans = [...document.querySelectorAll(${JSON.stringify(sel)} + " .hb-axis span")];
      const rects = spans.map((s) => {
        const r = s.getBoundingClientRect();
        return { text: s.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      const overlaps = [];
      let minGap = Infinity;
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i], b = rects[j];
          if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
            overlaps.push([a.text, b.text]);
          }
        }
        if (i + 1 < rects.length) minGap = Math.min(minGap, rects[i + 1].left - rects[i].right);
      }
      return { plotW: plot ? plot.getBoundingClientRect().width : 0, labels: rects.map((r) => r.text), overlaps, minGap };
    })()`);

  before(async () => {
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["alpha-app", "beta-app"] },
      serverOptions: { requireAuth: true },
    });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.waitFor(`document.querySelectorAll("#wkChart .hb-axis span").length === 7`, 10_000);
    await waitTwoFrames(page);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("widths 120..480 px across fonts & UI scale: zero day-label overlaps or touching, numbers-only when full labels do not fit", async () => {
    const SHORT = ["1", "2", "3", "4", "5", "6", "7"];
    const FULL = ["Day 1", "Day 2", "Day 3", "Day 4", "Day 5", "Day 6", "Day 7"];
    const FIVE_H = ["1h", "2h", "3h", "4h", "5h"];

    for (const cfg of [
      { label: "system@100%", font: "system", scale: 100 },
      { label: "mono@100%", font: "mono", scale: 100 },
      { label: "system@120%", font: "system", scale: 120 },
    ]) {
      await page.evaluate(`window.__hmd.setAppearance({ font: ${JSON.stringify(cfg.font)}, scale: ${cfg.scale} }); true`);
      await sleep(80);
      await waitTwoFrames(page);
      for (const w of [120, 150, 170, 190, 220, 320, 480]) {
        await setRightWidth(w);
        const wk = await measureAxis("#wkChart");
        const fh = await measureAxis("#fhChart");

        assert.ok(wk.plotW > 0, `${cfg.label} ${w}px: weekly chart stays visible`);
        assert.ok(fh.plotW > 0, `${cfg.label} ${w}px: 5h chart stays visible`);
        assert.deepEqual(wk.overlaps, [], `${cfg.label} ${w}px: no weekly day-label rectangles intersect`);
        assert.ok(wk.minGap >= 1.5, `${cfg.label} ${w}px: weekly day labels do not touch (minGap=${wk.minGap.toFixed(1)}px)`);
        assert.deepEqual(fh.overlaps, [], `${cfg.label} ${w}px: no 5h label rectangles intersect`);
        assert.deepEqual(fh.labels, FIVE_H, `${cfg.label} ${w}px: 5h labels remain unchanged`);

        if (w <= 170) {
          assert.deepEqual(wk.labels, SHORT, `${cfg.label} ${w}px: narrow weekly axis uses plain numbers 1..7`);
        } else if (w >= 320) {
          assert.deepEqual(wk.labels, FULL, `${cfg.label} ${w}px: wide weekly axis keeps Day 1..Day 7`);
        }
      }
    }
    await page.evaluate(`window.__hmd.setAppearance({ font: "system", scale: 100 }); true`);
    await sleep(60);
    await waitTwoFrames(page);
  });

  test("decision is container-based (works at wide window with narrow chart and vice versa, and after Minimal -> Expanded)", async () => {
    await setRightWidth(150);
    let wk = await measureAxis("#wkChart");
    assert.deepEqual(wk.labels, ["1", "2", "3", "4", "5", "6", "7"], "narrow chart inside 1440px window uses numbers-only");
    assert.deepEqual(wk.overlaps, []);

    // Toggle Minimal -> Expanded while narrow
    await page.evaluate(`document.querySelector("#uToggle").click(), true`);
    await waitTwoFrames(page);
    await page.evaluate(`document.querySelector("#uToggle").click(), true`);
    await sleep(60);
    await waitTwoFrames(page);
    wk = await measureAxis("#wkChart");
    assert.deepEqual(wk.labels, ["1", "2", "3", "4", "5", "6", "7"], "remains numbers-only after Minimal -> Expanded");
    assert.deepEqual(wk.overlaps, []);

    await setRightWidth(340);
    wk = await measureAxis("#wkChart");
    assert.deepEqual(wk.labels, ["Day 1", "Day 2", "Day 3", "Day 4", "Day 5", "Day 6", "Day 7"], "widening chart restores Day 1..Day 7");
    assert.deepEqual(wk.overlaps, []);
    assert.deepEqual(page.errors, []);
  });
});
