// v1.2.31 tight two-row composer drag proof:
// Dragging #composerResize down smoothly reaches the tight two-row height (one text line directly above the controls
// row, ~2.75x pill height, no empty strip) before dropping to the one-line box; reverse drag leaves the one-line box
// at the same point; the chosen height survives reload; typing many lines still grows it; UI scales, narrow widths,
// attachments row, queue chip, and docked question panel all stay intact.
// Headless Chrome (--headless=new) only; zero visible windows; no real model process starts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();

const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

const LONG_LINES = Array.from(
  { length: 8 },
  (_, i) => `Line ${i + 1}: Multi-line input should continue to auto-grow the composer box above its tight two-row floor.`
).join("\n");

describe("v1.2.31 tight two-row composer drag geometry (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo;
  let page;

  const measure = () =>
    page.evaluate(`(() => {
      const box = document.querySelector("#composerBox");
      const ta = document.querySelector("#composer");
      const pill = document.querySelector("#btnModel");
      const add = document.querySelector("#btnComposerAdd");
      const tools = document.querySelector(".composer-tools");
      const br = box.getBoundingClientRect();
      const tr = ta.getBoundingClientRect();
      const pr = pill.getBoundingClientRect();
      const ar = add.getBoundingClientRect();
      const cr = tools.getBoundingClientRect();
      const tcs = getComputedStyle(ta);
      const padTop = parseFloat(tcs.paddingTop) || 0;
      const lineH = parseFloat(tcs.lineHeight) || 20;
      const controlsTop = Math.min(ar.top, cr.top);
      return {
        multi: box.classList.contains("multi"),
        boxH: br.height,
        taH: tr.height,
        pillH: pr.height,
        ratio: br.height / pr.height,
        controlsTop,
        textBottom: tr.top + padTop + lineH,
        textToControlsGap: controlsTop - (tr.top + padTop + lineH),
        overflowY: tcs.overflowY,
        stored: localStorage.getItem("hmd_composer_h"),
        horizOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);

  const gripCenter = () =>
    page.evaluate(`(() => {
      const r = document.querySelector("#composerResize").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);

  before(async () => {
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["alpha-app", "beta-app"] },
      serverOptions: { requireAuth: true },
    });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.waitFor(`!!document.querySelector("#composerResize") && !!document.querySelector("#btnModel")`, 10_000);
    await waitTwoFrames(page);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("drag down reaches tight two-row height before 1-line drop, and reverse drag leaves 1-line at the same point", async () => {
    // Start from a tall two-row box by dragging up 90px
    const g0 = await gripCenter();
    await page.mouse("mousePressed", g0.x, g0.y);
    await page.mouse("mouseMoved", g0.x, g0.y - 90, { buttons: 1 });
    await page.mouse("mouseReleased", g0.x, g0.y - 90, { buttons: 0 });
    await waitTwoFrames(page);
    const tall = await measure();
    assert.equal(tall.multi, true, "dragged-up box is in multi mode");
    assert.ok(tall.boxH >= 150, `tall box height (${tall.boxH.toFixed(1)}px)`);

    // Drag down step by step until it drops to the 1-line box
    const g1 = await gripCenter();
    await page.mouse("mousePressed", g1.x, g1.y);
    let smallestMulti = null;
    let dropDy = null;
    for (let dy = 0; dy <= 140; dy += 2) {
      await page.mouse("mouseMoved", g1.x, g1.y + dy, { buttons: 1 });
      await waitTwoFrames(page);
      const m = await measure();
      if (m.multi) {
        smallestMulti = m;
      } else {
        dropDy = dy;
        assert.ok(m.boxH <= 46, `dropped to 1-line box (${m.boxH.toFixed(1)}px)`);
        break;
      }
    }
    assert.ok(smallestMulti, "reached tight two-row state before 1-line drop");
    assert.ok(dropDy != null, "dropped to 1-line box below tight two-row");
    assert.ok(smallestMulti.boxH <= 76 && smallestMulti.boxH >= 68, `tight two-row box height (${smallestMulti.boxH.toFixed(1)}px)`);
    assert.ok(smallestMulti.ratio >= 2.6 && smallestMulti.ratio <= 2.95, `tight two-row ratio to pill (${smallestMulti.ratio.toFixed(2)}x)`);
    assert.ok(smallestMulti.textToControlsGap >= 0 && smallestMulti.textToControlsGap <= 8, `normal padding gap between text line and controls (${smallestMulti.textToControlsGap.toFixed(1)}px)`);
    assert.equal(smallestMulti.overflowY, "hidden", "no scrollbar on empty tight two-row textarea");

    // Reverse drag back up to just above the drop point -> leaves 1-line at the same point
    const backDy = dropDy - 2;
    await page.mouse("mouseMoved", g1.x, g1.y + backDy, { buttons: 1 });
    await waitTwoFrames(page);
    const reversed = await measure();
    assert.equal(reversed.multi, true, "reverse drag leaves 1-line box at the same threshold");
    assert.ok(Math.abs(reversed.boxH - smallestMulti.boxH) <= 2.5, `reverse drag returns to tight two-row (${reversed.boxH.toFixed(1)}px vs ${smallestMulti.boxH.toFixed(1)}px)`);

    // Release at the tight two-row height and verify persistence
    await page.mouse("mouseReleased", g1.x, g1.y + backDy, { buttons: 0 });
    await waitTwoFrames(page);
    const released = await measure();
    assert.equal(released.multi, true, "stays tight two-row after release");
    assert.ok(Number(released.stored) >= 32 && Number(released.stored) <= 38, `saved tight manual height (${released.stored})`);

    // Reload and confirm the tight two-row height survives
    await page.evaluate(`location.reload(), true`);
    await page.waitFor(`!!window.__hmd && !!document.querySelector("#composerBox") && !!document.querySelector("#btnModel")`, 10_000); // the markup is static: wait for app.js too
    await waitTwoFrames(page);
    const reloaded = await measure();
    assert.equal(reloaded.multi, true, "tight two-row survives reload");
    assert.ok(Math.abs(reloaded.boxH - released.boxH) <= 1.5, `reloaded height matches (${reloaded.boxH.toFixed(1)}px vs ${released.boxH.toFixed(1)}px)`);
  });

  test("typing many lines still auto-grows from tight two-row and clearing restores tight two-row", async () => {
    const tight = await measure();
    assert.equal(tight.multi, true);
    await page.evaluate(`(() => {
      const c = document.querySelector("#composer");
      c.value = ${JSON.stringify(LONG_LINES)};
      c.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitTwoFrames(page);
    const grown = await measure();
    assert.equal(grown.multi, true);
    assert.ok(grown.boxH > tight.boxH + 80, `box auto-grew for multi-line text (${tight.boxH.toFixed(1)}px -> ${grown.boxH.toFixed(1)}px)`);

    await page.evaluate(`(() => {
      const c = document.querySelector("#composer");
      c.value = "";
      c.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitTwoFrames(page);
    const restored = await measure();
    assert.equal(restored.multi, true, "clearing restores remembered tight two-row");
    assert.ok(Math.abs(restored.boxH - tight.boxH) <= 1.5, `height restored (${restored.boxH.toFixed(1)}px)`);
  });

  test("UI scales, narrow widths, attachments row, queue chip, and docked question panel stay intact", async () => {
    const above = await page.evaluate(`(() => {
      const att = document.querySelector("#attachRow");
      const q = document.querySelector("#queueRow");
      const dock = document.querySelector("#choiceDock");
      const prevAtt = [att.innerHTML, att.hidden];
      const prevQ = [q.innerHTML, q.hidden];
      const prevDock = [dock.innerHTML, dock.hidden];
      att.innerHTML = '<span class="chip">spec.md</span>'; att.hidden = false;
      q.innerHTML = '<span class="qchip-h">Queued</span><span class="qchip"><span class="qchip-n">1</span><span class="qchip-t">Next item</span></span>'; q.hidden = false;
      dock.innerHTML = '<div class="choice-panel"><div class="choice-q">Pick a target?</div></div>'; dock.hidden = false;
      const ar = att.getBoundingClientRect();
      const qr = q.getBoundingClientRect();
      const dr = dock.getBoundingClientRect();
      const br = document.querySelector("#composerBox").getBoundingClientRect();
      [att.innerHTML, att.hidden] = prevAtt;
      [q.innerHTML, q.hidden] = prevQ;
      [dock.innerHTML, dock.hidden] = prevDock;
      return { attOk: ar.height > 0 && ar.bottom <= br.top + 1, qOk: qr.height > 0 && qr.bottom <= br.top + 1, dockOk: dr.height > 0 && dr.bottom <= br.top + 1 };
    })()`);
    assert.equal(above.attOk, true, "attachments row sits cleanly above tight two-row composer");
    assert.equal(above.qOk, true, "queue chip sits cleanly above tight two-row composer");
    assert.equal(above.dockOk, true, "docked question panel sits cleanly above tight two-row composer");

    for (const width of [520, 360]) {
      await page.viewport(width, 800);
      await waitTwoFrames(page);
      const m = await measure();
      assert.equal(m.multi, true, `narrow ${width}px stays multi`);
      assert.ok(m.textToControlsGap >= 0 && m.textToControlsGap <= 8, `narrow ${width}px keeps tight gap (${m.textToControlsGap.toFixed(1)}px)`);
      assert.ok(m.horizOverflow <= 1, `narrow ${width}px no horizontal overflow`);
    }
    await page.viewport(1440, 900);
    await waitTwoFrames(page);

    for (const scale of ["1.2", "0.85", "1"]) {
      await page.evaluate(`document.documentElement.style.setProperty("--ui-scale", ${JSON.stringify(scale)}), true`);
      await waitTwoFrames(page);
      const m = await measure();
      assert.equal(m.multi, true, `scale ${scale} stays multi`);
      assert.ok(m.ratio >= 2.55 && m.ratio <= 2.95, `scale ${scale} keeps tight proportion (${m.ratio.toFixed(2)}x)`);
    }
    assert.deepEqual(page.errors, []);
  });
});
