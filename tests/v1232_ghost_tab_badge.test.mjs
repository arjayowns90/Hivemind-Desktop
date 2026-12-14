// Ghost suggestion 'Tab' badge geometry tests (Issue 1):
// Verifies the 'Tab' badge always stays on the same line right after the grey suggestion text
// across heights (one-line, ~100px, ~250px, ~400px), two widths, wrapped multi-line suggestions,
// single-line truncation, and disappears when the suggestion disappears.
// Headless Chrome (--headless=new) only; no visible windows; no real model process starts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();

const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

describe("ghost suggestion Tab badge positioning (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let demo;
  let page;
  let threadId;

  const measureGhost = () =>
    page.evaluate(`(() => {
      const g = document.querySelector("#composerGhost");
      const box = document.querySelector("#composerBox");
      const ta = document.querySelector("#composer");
      const txt = g?.querySelector(".cg-text");
      const kbd = g?.querySelector(".cg-kbd");
      const tools = document.querySelector(".composer-tools");
      const add = document.querySelector("#btnComposerAdd");
      if (!g || !ta || !txt || !kbd) return null;
      const hidden = g.hidden || getComputedStyle(g).display === "none";
      const taR = ta.getBoundingClientRect();
      const boxR = box.getBoundingClientRect();
      const kbdR = kbd.getBoundingClientRect();
      const toolsR = tools.getBoundingClientRect();
      const addR = add.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(txt);
      const rawRects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
      // Group rects by vertical line (within 4px)
      const lines = [];
      for (const r of rawRects) {
        const mid = r.top + r.height / 2;
        const cur = lines.find((l) => Math.abs(l.midY - mid) < 4);
        if (cur) {
          cur.left = Math.min(cur.left, r.left);
          cur.right = Math.max(cur.right, r.right);
          cur.top = Math.min(cur.top, r.top);
          cur.bottom = Math.max(cur.bottom, r.bottom);
          cur.midY = (cur.top + cur.bottom) / 2;
        } else {
          lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, midY: mid });
        }
      }
      const lastLine = lines[lines.length - 1] || (() => {
        const r = txt.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, midY: r.top + r.height / 2 };
      })();
      // In single-line ellipsis mode, Range.getClientRects() reports the unclipped text width;
      // clamp right edge to the visible clipped .cg-text box.
      const txtR = txt.getBoundingClientRect();
      const visibleRight = g.classList.contains("cg-single") ? Math.min(lastLine.right, txtR.right) : lastLine.right;
      const kbdMidY = kbdR.top + kbdR.height / 2;
      const overlap = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
        * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      const visibleLastLine = { ...lastLine, right: visibleRight };
      return {
        hidden,
        singleClass: g.classList.contains("cg-single"),
        taH: Math.round(taR.height),
        boxH: Math.round(boxR.height),
        taW: Math.round(taR.width),
        lineCount: lines.length,
        lastLine: visibleLastLine,
        kbd: { left: kbdR.left, right: kbdR.right, top: kbdR.top, bottom: kbdR.bottom, midY: kbdMidY, w: kbdR.width, h: kbdR.height },
        dy: Math.abs(kbdMidY - lastLine.midY),
        dx: kbdR.left - visibleRight,
        insideTa: kbdR.left >= taR.left - 1 && kbdR.right <= taR.right + 1 && kbdR.top >= taR.top - 1 && kbdR.bottom <= taR.bottom + 1,
        overlapText: overlap(kbdR, visibleLastLine),
        overlapTools: overlap(kbdR, toolsR),
        overlapAdd: overlap(kbdR, addR),
      };
    })()`);

  const setResizeHeight = async (targetTaH) => {
    // Double-click grip to reset to 1-line first
    await page.evaluate(`document.querySelector("#composerResize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); true`);
    await waitTwoFrames(page);
    if (targetTaH == null) return;
    const cur = await page.evaluate(`(() => {
      const ta = document.querySelector("#composer").getBoundingClientRect();
      const g = document.querySelector("#composerResize").getBoundingClientRect();
      return { taH: ta.height, gx: g.left + g.width / 2, gy: g.top + g.height / 2 };
    })()`);
    const delta = Math.max(0, Math.round(targetTaH - cur.taH));
    await page.mouse("mouseMoved", cur.gx, cur.gy, { buttons: 0 });
    await page.mouse("mousePressed", cur.gx, cur.gy);
    await page.mouse("mouseMoved", cur.gx, cur.gy - delta, { buttons: 1 });
    await page.mouse("mouseReleased", cur.gx, cur.gy - delta, { buttons: 0 });
    await waitTwoFrames(page);
  };

  before(async () => {
    const isWin = process.platform === "win32";
    const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
    demo = await startDemo({
      port: 0,
      tmpRoot,
      names: { user: "Demo", projects: ["acme-web-app", "billing-service"] },
      serverOptions: { requireAuth: true },
    });
    const own = demo.app.store.state.threads.find((t) => t.projectId === demo.projectId && !t.importedFrom);
    threadId = own.id;
    demo.app.store.setThreadSuggestion(threadId, "Run the focused tests");
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, {
      width: 1440,
      height: 900,
      browserPath: BROWSER,
    });
    await page.waitFor(`!document.querySelector("#composerGhost").hidden`, 10_000);
    await waitTwoFrames(page);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("Tab badge aligns with the suggestion line across heights (1-line, ~100px, ~250px, ~400px) and two widths", async () => {
    for (const vpWidth of [1440, 1024]) {
      await page.S("Emulation.setDeviceMetricsOverride", { width: vpWidth, height: 900, deviceScaleFactor: 1, mobile: false });
      await waitTwoFrames(page);

      for (const targetH of [null, 100, 250, 400]) {
        await setResizeHeight(targetH);
        const m = await measureGhost();
        assert.equal(m.hidden, false, `visible at width=${vpWidth} targetH=${targetH}`);
        if (targetH != null) {
          assert.ok(Math.abs(m.taH - targetH) <= 24, `textarea near ${targetH}px (got ${m.taH}px)`);
        } else {
          assert.ok(m.taH <= 46, `1-line textarea (got ${m.taH}px)`);
        }
        assert.ok(m.dy <= 4, `vertical centre within 4px at width=${vpWidth} taH=${m.taH} (dy=${m.dy.toFixed(1)})`);
        assert.ok(m.dx >= 2 && m.dx <= 16, `badge sits right after text at width=${vpWidth} taH=${m.taH} (dx=${m.dx.toFixed(1)})`);
        assert.equal(m.insideTa, true, `badge inside textarea bounds at width=${vpWidth} taH=${m.taH}`);
        assert.equal(m.overlapText, 0, "badge does not overlap suggestion text");
        assert.equal(m.overlapTools, 0, "badge does not overlap composer controls");
        assert.equal(m.overlapAdd, 0, "badge does not overlap add button");
      }
    }
  });

  test("wrapped multi-line suggestion places Tab badge right after the last word of the last line", async () => {
    await page.S("Emulation.setDeviceMetricsOverride", { width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
    await setResizeHeight(180);
    const longSug = "Check the layout on narrow screens and confirm the wrapped hint badge follows the final word cleanly";
    demo.app.store.setThreadSuggestion(threadId, longSug);
    await page.waitFor(`document.querySelector("#composerGhost .cg-text")?.textContent === ${JSON.stringify(longSug)}`, 5000);
    await waitTwoFrames(page);

    const m = await measureGhost();
    assert.equal(m.hidden, false);
    assert.ok(m.lineCount >= 2, `suggestion wrapped onto >=2 lines (got ${m.lineCount}, taW=${m.taW})`);
    assert.ok(m.dy <= 4, `badge vertically aligned with last wrapped line (dy=${m.dy.toFixed(1)})`);
    assert.ok(m.dx >= 2 && m.dx <= 16, `badge sits right after last wrapped word (dx=${m.dx.toFixed(1)})`);
    assert.equal(m.insideTa, true, "wrapped badge stays inside textarea bounds");
    assert.equal(m.overlapText, 0);
    assert.equal(m.overlapTools, 0);

    // In 1-line mode the same long suggestion truncates on line 1 and keeps the Tab badge visible
    await setResizeHeight(null);
    const one = await measureGhost();
    assert.equal(one.hidden, false);
    assert.equal(one.singleClass, true);
    assert.ok(one.dy <= 4, `1-line truncated badge aligned (dy=${one.dy.toFixed(1)})`);
    assert.equal(one.insideTa, true, "1-line truncated badge stays visible inside textarea");
    assert.equal(one.overlapTools, 0);
  });

  test("Tab badge disappears when the suggestion disappears and returns when cleared", async () => {
    await setResizeHeight(180);
    await page.evaluate(`(() => { const c = document.querySelector("#composer"); c.value = "hello"; c.dispatchEvent(new Event("input")); return true; })()`);
    await waitTwoFrames(page);
    const hiddenTyped = await measureGhost();
    assert.equal(hiddenTyped.hidden, true, "badge hidden while text is typed");

    await page.evaluate(`(() => { const c = document.querySelector("#composer"); c.value = ""; c.dispatchEvent(new Event("input")); return true; })()`);
    await waitTwoFrames(page);
    const back = await measureGhost();
    assert.equal(back.hidden, false, "badge returns when text is cleared");

    // Server clearing suggestion hides the badge
    demo.app.store.setThreadSuggestion(threadId, null);
    await page.waitFor(`document.querySelector("#composerGhost").hidden === true`, 5000);
    await waitTwoFrames(page);
    const gone = await measureGhost();
    assert.equal(gone.hidden, true, "badge gone when suggestion is cleared");
    assert.deepEqual(page.errors, []);
  });
});
