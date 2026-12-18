// Live Usage small-panel & narrow day-label geometry proof:
//  - Symptom 1: at every reachable panel width (120..480 px) and height (>= 120 px), both Weekly and 5-hour charts
//    stay visible with painted bars, the LIVE USAGE heading stays pinned at the top, and no element overflows sideways
//    (scrollWidth <= clientWidth). Tight heights scroll vertically inside the panel body rather than blanking charts.
//  - Symptom 2: weekly day labels switch to "1".."7" whenever full "Day 1".."Day 7" labels would touch or overlap
//    in the chart's real width, across default and larger UI scales (100% and 120%).
//  - Explicit Minimal toggle still collapses and restores Expanded; sibling right-dock panels never blank out.
// Headless Chrome (--headless=new) only; zero visible windows; neutral temp root.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const WIDTHS = [120, 150, 170, 190, 220, 320, 480];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

describe("Live Usage small-panel + narrow day-label geometry (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo;
  let page;

  const setSize = async (w, h) => {
    await page.evaluate(`(() => {
      // v1.2.33: size the REAL right-dock column - the cell that sits in the top-level row split, exactly what the
      // vertical divider resizes - so the chat column grows into the freed space. (Pinning an inner .dock-split.col
      // to a fixed width used to leave a fake empty strip beside the dock that no real drag can produce.)
      let rowCell = document.querySelector('#dock .dock-pane[data-active="charts"]');
      while (rowCell && rowCell.parentElement && !rowCell.parentElement.classList.contains('row')) rowCell = rowCell.parentElement;
      if (rowCell) { rowCell.style.flex = '0 0 ${w}px'; rowCell.style.minWidth = '0'; }
      if (${h != null}) {
        const pane = document.querySelector('.dpanel[data-panel="charts"]').closest('.dock-pane');
        let cell = pane; while (cell.parentElement && !cell.parentElement.classList.contains('dock-split')) cell = cell.parentElement;
        cell.style.flex = '0 0 ${h}px'; cell.style.minHeight = '0';
      }
      window.dispatchEvent(new Event('resize'));
      return true;
    })()`);
    await sleep(70);
    await waitTwoFrames(page);
    await sleep(40);
    await waitTwoFrames(page);
  };

  const inspectCharts = () => page.evaluate(`(() => {
    const panel = document.querySelector('.dpanel[data-panel="charts"]');
    const body = panel.parentElement;
    const pane = body.closest('.dock-pane');
    const head = pane.querySelector(':scope > .dock-head');
    const pr = pane.getBoundingClientRect();
    const hr = head.getBoundingClientRect();
    // v1.3.12 docked modules float inside their dock cell with a small margin; the cell edge is what the divider moves
    const pcs = getComputedStyle(pane);
    const mL = parseFloat(pcs.marginLeft) || 0, mR = parseFloat(pcs.marginRight) || 0;

    const checkChart = (sel) => {
      const plot = document.querySelector(sel + ' .hb-plot');
      if (!plot) return { exists: false };
      const r = plot.getBoundingClientRect();
      const fills = [...plot.querySelectorAll('.hb-fill')].map((f) => {
        const fr = f.getBoundingClientRect();
        const cs = getComputedStyle(f);
        return fr.width > 0 && fr.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
      });
      const spans = [...plot.querySelectorAll('.hb-axis span')].map((s) => {
        const sr = s.getBoundingClientRect();
        return { text: s.textContent, left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom };
      });
      const overlaps = [];
      let minGap = Infinity;
      for (let i = 0; i < spans.length; i++) {
        for (let j = i + 1; j < spans.length; j++) {
          const a = spans[i], b = spans[j];
          if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
            overlaps.push([a.text, b.text]);
          }
        }
        if (i + 1 < spans.length) minGap = Math.min(minGap, spans[i + 1].left - spans[i].right);
      }
      return {
        exists: true,
        w: r.width,
        h: r.height,
        insideX: r.left >= pr.left - 0.5 && r.right <= pr.right + 0.5,
        paintedBars: fills.filter(Boolean).length,
        labels: spans.map((s) => s.text),
        overlaps,
        minGap,
      };
    };

    const overflow = [];
    for (const el of [body, panel, ...panel.querySelectorAll('*')]) {
      if (!el.getClientRects().length) continue;
      if (el.classList.contains('hb-pace')) continue; // 3px tick with wider invisible ::after hover hitbox
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      if (cs.textOverflow === 'ellipsis' && cs.overflowX === 'hidden') continue;
      if (el.scrollWidth > el.clientWidth + 1) {
        overflow.push({ tag: el.tagName, cls: String(el.className || ''), sw: el.scrollWidth, cw: el.clientWidth });
      }
    }

    return {
      density: panel.dataset.density,
      paneW: pr.width + mL + mR,
      rightGap: innerWidth - (pr.right + mR),
      headTopOff: Math.abs(hr.top - pr.top),
      headH: head.offsetHeight,
      wk: checkChart('#wkChart'),
      fh: checkChart('#fhChart'),
      overflow,
    };
  })()`);

  before(async () => {
    const isWin = process.platform === "win32";
    const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
    demo = await startDemo({
      port: 0,
      tmpRoot,
      names: { user: "Demo", projects: ["acme-web-app", "billing-service"] },
      serverOptions: { requireAuth: true },
    });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.openThread(demo.threadId);
    await page.waitFor(`document.querySelectorAll("#wkChart .hb-axis span").length === 7`, 10_000);
    await sleep(200);
    await waitTwoFrames(page);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("widths 120..480 px at heights 120, 210, 300 px: charts stay visible, heading at top, zero horizontal overflow, zero day-label overlap", async () => {
    for (const h of [300, 210, 120]) {
      for (const w of WIDTHS) {
        await setSize(w, h);
        const r = await inspectCharts();
        const tag = `${w}x${h}`;

        assert.ok(Math.abs(r.paneW - w) <= 2, `${tag}: the real dock column is ${w}px wide (${r.paneW})`);
        assert.ok(Math.abs(r.rightGap) <= 0.5, `${tag}: right dock flush with the window edge (gap ${r.rightGap}px)`);
        assert.notEqual(r.density, "ultrathin", `${tag}: never auto-blanks into ultrathin`);
        assert.ok(r.headTopOff <= 1.5, `${tag}: heading stays pinned at top (off=${r.headTopOff})`);
        assert.ok(r.headH <= 36, `${tag}: heading stays compact bar, not stretched (${r.headH}px)`);

        assert.equal(r.wk.exists, true, `${tag}: weekly chart exists`);
        assert.ok(r.wk.w > 0 && r.wk.h > 0, `${tag}: weekly chart has non-zero visible size`);
        assert.equal(r.wk.insideX, true, `${tag}: weekly chart lies inside panel horizontally`);
        assert.ok(r.wk.paintedBars >= 4, `${tag}: weekly bars are painted (${r.wk.paintedBars})`);
        assert.deepEqual(r.wk.overlaps, [], `${tag}: no weekly day-label rectangles intersect`);
        assert.ok(r.wk.minGap >= 1.5, `${tag}: weekly day labels do not touch (minGap=${r.wk.minGap.toFixed(1)})`);

        assert.equal(r.fh.exists, true, `${tag}: 5h chart exists`);
        assert.ok(r.fh.w > 0 && r.fh.h > 0, `${tag}: 5h chart has non-zero visible size`);
        assert.equal(r.fh.insideX, true, `${tag}: 5h chart lies inside panel horizontally`);
        assert.ok(r.fh.paintedBars >= 4, `${tag}: 5h bars are painted (${r.fh.paintedBars})`);
        assert.deepEqual(r.fh.overlaps, [], `${tag}: no 5h label rectangles intersect`);

        assert.deepEqual(r.overflow, [], `${tag}: no element scrollWidth exceeds clientWidth`);
      }
    }
  });

  test("v1.2.33: dragging the REAL vertical dock divider to ~185 / 170 px keeps the right dock flush (zero right gap), chat fills to the divider, charts readable", async () => {
    await page.openThread(demo.threadId); // fresh layout (drops the inline sizes of the tests above)
    await page.waitFor(`document.querySelectorAll("#wkChart .hb-axis span").length === 7`, 10_000);
    await waitTwoFrames(page);
    const measure = () => page.evaluate(`(() => {
      const R = (el) => el.getBoundingClientRect();
      // v1.3.12 docked modules float inside their dock cell with a small margin: measure the cell's outer box
      const cp = document.querySelector('.dpanel[data-panel="charts"]').closest('.dock-pane');
      const cr = R(cp); const ccs = getComputedStyle(cp);
      const cmL = parseFloat(ccs.marginLeft) || 0, cmR = parseFloat(ccs.marginRight) || 0;
      const charts = { left: cr.left - cmL, right: cr.right + cmR, width: cr.width + cmL + cmR };
      const chat = R(document.querySelector('.dpanel[data-panel="chat"]').closest('.dock-pane'));
      const sps = [...document.querySelectorAll('#dock .dock-splitter[aria-orientation="vertical"]')].filter((s) => s.offsetParent).map((s) => { const r = R(s); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; });
      const sp = sps.filter((s) => s.r <= charts.left + 2).sort((a, b) => b.r - a.r)[0];
      return { vw: innerWidth, dockR: R(document.getElementById('dock')).right, charts: { l: charts.left, r: charts.right, w: charts.width }, chatR: chat.right, sp };
    })()`);
    for (const target of [185, 170]) {
      const m0 = await measure();
      const x0 = (m0.sp.l + m0.sp.r) / 2, y = (m0.sp.t + m0.sp.b) / 2;
      const x1 = m0.vw - target - (m0.sp.r - m0.sp.l) / 2;
      await page.hoverAt(x0, y); await sleep(40);
      await page.mouse("mousePressed", x0, y);
      for (let i = 1; i <= 10; i++) { await page.mouse("mouseMoved", x0 + ((x1 - x0) * i) / 10, y); await sleep(16); }
      await page.mouse("mouseReleased", x1, y, { buttons: 0 });
      await sleep(250); await waitTwoFrames(page);
      const m = await measure();
      const tag = `real drag ${target}px`;
      assert.ok(Math.abs(m.charts.w - target) <= 4, `${tag}: right dock is ~${target}px (${m.charts.w})`);
      assert.ok(Math.abs(m.vw - m.charts.r) <= 0.5, `${tag}: right dock flush with the window edge (gap ${m.vw - m.charts.r}px)`);
      assert.ok(Math.abs(m.vw - m.dockR) <= 0.5, `${tag}: dock spans the full window`);
      assert.ok(Math.abs(m.chatR - m.sp.l) <= 1, `${tag}: chat column reaches the divider (${m.chatR} vs ${m.sp.l})`);
      assert.ok(Math.abs(m.sp.r - m.charts.l) <= 1, `${tag}: dock starts right at the divider`);
      const r = await inspectCharts();
      assert.ok(r.wk.exists && r.wk.w > 0 && r.wk.h > 0 && r.wk.paintedBars >= 4, `${tag}: weekly chart visible with bars`);
      assert.ok(r.fh.exists && r.fh.w > 0 && r.fh.h > 0 && r.fh.paintedBars >= 4, `${tag}: 5h chart visible with bars`);
      assert.equal(r.wk.insideX && r.fh.insideX, true, `${tag}: charts inside the panel`);
      assert.deepEqual(r.wk.overlaps, [], `${tag}: no weekly day-label overlap`);
      assert.ok(r.wk.minGap >= 1.5, `${tag}: weekly day labels do not touch (${r.wk.minGap})`);
      assert.deepEqual(r.fh.overlaps, [], `${tag}: no 5h label overlap`);
      assert.deepEqual(r.overflow, [], `${tag}: no horizontal overflow`);
    }
  });

  test("larger UI scale (120%): widths 120..480 px at heights 140 and 220 px stay visible with zero overlaps or horizontal overflow", async () => {
    await page.evaluate(`window.__hmd.setAppearance({ scale: 120 }); true`);
    await sleep(120);
    await waitTwoFrames(page);
    for (const h of [220, 140]) {
      for (const w of WIDTHS) {
        await setSize(w, h);
        const r = await inspectCharts();
        const tag = `s120 ${w}x${h}`;

        assert.notEqual(r.density, "ultrathin", `${tag}: never auto-blanks into ultrathin at 120% scale`);
        assert.ok(r.headTopOff <= 1.5, `${tag}: heading stays pinned at top`);
        assert.ok(r.wk.exists && r.wk.w > 0 && r.wk.h > 0 && r.wk.paintedBars >= 4, `${tag}: weekly chart visible with bars`);
        assert.ok(r.fh.exists && r.fh.w > 0 && r.fh.h > 0 && r.fh.paintedBars >= 4, `${tag}: 5h chart visible with bars`);
        assert.equal(r.wk.insideX, true, `${tag}: weekly chart inside panel`);
        assert.equal(r.fh.insideX, true, `${tag}: 5h chart inside panel`);
        assert.deepEqual(r.wk.overlaps, [], `${tag}: no weekly day-label overlap`);
        assert.ok(r.wk.minGap >= 1.5, `${tag}: weekly day labels do not touch`);
        assert.deepEqual(r.overflow, [], `${tag}: no horizontal overflow`);
      }
    }
    await page.evaluate(`window.__hmd.setAppearance({ scale: 100 }); true`);
    await sleep(80);
    await waitTwoFrames(page);
  });

  test("explicit Minimal toggle still collapses and restores Expanded at narrow (160 px) and wide (320 px) widths", async () => {
    for (const w of [160, 320]) {
      await setSize(w, 210);
      await page.evaluate(`document.querySelector('#uToggle').click(); true`);
      await waitTwoFrames(page);
      const minState = await page.evaluate(`(() => ({
        mode: document.querySelector('#usage').dataset.mode,
        expVis: getComputedStyle(document.querySelector('#uExp')).display !== 'none',
        minVis: getComputedStyle(document.querySelector('#uMin')).display !== 'none',
        trackW: document.querySelector('#uTrackWk').getBoundingClientRect().width,
      }))()`);
      assert.equal(minState.mode, "minimal", `${w}px: toggled to minimal`);
      assert.equal(minState.expVis, false, `${w}px: expanded hidden in minimal`);
      assert.equal(minState.minVis, true, `${w}px: minimal tracks visible`);
      assert.ok(minState.trackW > 0, `${w}px: minimal track has non-zero width`);

      await page.evaluate(`document.querySelector('#uToggle').click(); true`);
      await waitTwoFrames(page);
      const expState = await page.evaluate(`(() => ({
        mode: document.querySelector('#usage').dataset.mode,
        expVis: getComputedStyle(document.querySelector('#uExp')).display !== 'none',
        minVis: getComputedStyle(document.querySelector('#uMin')).display !== 'none',
        plotW: document.querySelector('#wkChart .hb-plot').getBoundingClientRect().width,
      }))()`);
      assert.equal(expState.mode, "expanded", `${w}px: restored to expanded`);
      assert.equal(expState.expVis, true, `${w}px: expanded visible again`);
      assert.equal(expState.minVis, false, `${w}px: minimal hidden again`);
      assert.ok(expState.plotW > 0, `${w}px: expanded chart restored`);
    }
    assert.deepEqual(page.errors, []);
  });
});
