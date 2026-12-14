// Chat-box rooftop seasonal pile suite (headless Chrome --headless=new):
// Verifies snow / autumn leaves / spring petals pile along the outside top edge of #composerBox
// (taller, clearly visible drift up to the 17 px ROOF_MAX_CAP, never covering the inside of the box), summer does not pile,
// pointer-events: none + aria-hidden="true", zero per-frame layout reads, reflow on composer resize
// (single-line -> multi-line), roof handoff to #choiceDock when a question panel is docked,
// clean clearing when Off, prefers-reduced-motion disabling, and popped-out chat window parity.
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

describe("seasonal chat-box roof pile (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let demo;
  let page;
  let orch;
  let store;

  before(async () => {
    const isWin = process.platform === "win32";
    const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
    demo = await startDemo({
      port: 0,
      tmpRoot,
      names: { user: "Demo", projects: ["acme-web-app", "billing-service"] },
      serverOptions: { requireAuth: true },
    });
    ({ orchestrator: orch, store } = demo.app);
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, {
      width: 1440,
      height: 900,
      browserPath: BROWSER,
    });
    await page.waitFor(`!!window.__hmd?.seasons`, 8000);
    await waitTwoFrames(page);
  });

  after(async () => {
    const removed = await page?.close();
    assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("winter snow builds a tall, bright, uneven roof pile <= 17px strictly outside #composerBox, pointer-events none, aria-hidden, 0 per-frame layout reads", async () => {
    await page.evaluate(`window.__hmd.seasons.set("winter"); true`);
    await waitTwoFrames(page);
    const snap = await page.evaluate(`(() => {
      const s = window.__hmd.seasons.advance(40);
      const canvas = document.getElementById("seasons");
      const box = document.getElementById("composerBox");
      const br = box.getBoundingClientRect();
      const cs = getComputedStyle(canvas);
      // Sample canvas pixels in a band directly above the flat top edge of #composerBox
      const ctx = canvas.getContext("2d");
      const dpr = canvas.width / Math.max(1, window.innerWidth);
      const sx = Math.round((br.left + 30) * dpr);
      const sw = Math.max(1, Math.round((br.width - 60) * dpr));
      const syAbove = Math.max(0, Math.round((br.top - 17) * dpr));
      const shAbove = Math.max(1, Math.round(17 * dpr));
      const data = ctx.getImageData(sx, syAbove, sw, shAbove).data;
      let litPixels = 0;
      let brightPixels = 0;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > 40) litPixels++;
        if (data[i] > 200 && data[i - 3] > 200 && data[i - 2] > 200 && data[i - 1] > 200) brightPixels++;
      }
      return {
        snap: s,
        pointerEvents: cs.pointerEvents,
        ariaHidden: canvas.getAttribute("aria-hidden"),
        box: { left: br.left, top: br.top, right: br.right, width: br.width, bottom: br.bottom },
        litPixels,
        brightPixels,
      };
    })()`);

    assert.equal(snap.pointerEvents, "none", "overlay never blocks mouse");
    assert.equal(snap.ariaHidden, "true", "hidden from screen readers");
    assert.equal(snap.snap.active, true);
    const main = snap.snap.roofs.find((r) => r.key === "main");
    assert.ok(main, "main chat roof exists");
    assert.equal(main.kind, "composer");
    assert.equal(main.targetId, "composerBox");
    assert.ok(main.maxHeight > 8, `tall, clearly visible snow drift built up (maxHeight=${main.maxHeight})`);
    assert.equal(main.cap, 17, "winter roof cap is 17px");
    assert.ok(main.maxHeight <= 17, `height stays within cap (maxHeight=${main.maxHeight})`);
    assert.ok(main.maxHeight > main.avgHeight + 0.2, "uneven mound outline, not a flat bar");
    assert.ok(main.topY < snap.box.top, `pile rises outside top edge (topY=${main.topY}, boxTop=${snap.box.top})`);
    assert.ok(main.topY >= snap.box.top - 17.5, "pile never reaches far above the 17px cap");
    // On the flat top segment (away from rounded corners), baseY equals box.top; overall bottomY never exceeds box.top + rL
    assert.ok(main.bottomY <= snap.box.top + Math.max(main.rL, main.rR) + 0.5, "pile follows outer corner curve, never inside box");
    assert.ok(snap.litPixels > 400, `visible snow pixels painted above #composerBox (lit=${snap.litPixels})`);
    assert.ok(snap.brightPixels > 200, `bright near-white opaque snow pixels (bright=${snap.brightPixels})`);

    // Zero layout reads across 20 idle frames (no resize / no DOM change)
    const idle = await page.evaluate(`new Promise((resolve) => {
      const before = window.__hmd.seasons.roofState().measureCount;
      let k = 0;
      const tick = () => (++k >= 20 ? resolve({ before, after: window.__hmd.seasons.roofState().measureCount }) : requestAnimationFrame(tick));
      requestAnimationFrame(tick);
    })`);
    assert.equal(idle.after, idle.before, "0 layout reads during idle animation frames");
  });

  test("autumn leaves and spring petals pile cleanly; summer does not pile", async () => {
    for (const mode of ["autumn", "spring"]) {
      await page.evaluate(`window.__hmd.seasons.set(${JSON.stringify(mode)}); true`);
      await waitTwoFrames(page);
      const st = await page.evaluate(`window.__hmd.seasons.advance(45)`);
      const main = st.roofs.find((r) => r.key === "main");
      assert.ok(main, `${mode}: roof tracked`);
      assert.ok(main.maxHeight > 5, `${mode}: clearly visible pile built (max=${main.maxHeight})`);
      assert.ok(main.maxHeight <= 17, `${mode}: capped <= 17px (max=${main.maxHeight})`);
    }
    await page.evaluate(`window.__hmd.seasons.set("summer"); true`);
    await waitTwoFrames(page);
    const sum = await page.evaluate(`window.__hmd.seasons.advance(30)`);
    const sumMain = sum.roofs.find((r) => r.key === "main");
    assert.equal(sumMain?.cap ?? 0, 0, "summer cap is 0");
    assert.equal(sumMain?.maxHeight ?? 0, 0, "summer builds no pile");
  });

  test("pile follows #composerBox when resized from single-line to multi-line", async () => {
    await page.evaluate(`window.__hmd.seasons.set("winter"); window.__hmd.seasons.advance(30); true`);
    await waitTwoFrames(page);
    const before = await page.evaluate(`(() => ({
      boxTop: document.getElementById("composerBox").getBoundingClientRect().top,
      roofTop: window.__hmd.seasons.roofState().roofs.find((r) => r.key === "main").top,
    }))()`);
    assert.ok(Math.abs(before.roofTop - before.boxTop) <= 1.5, "aligned before resize");

    // Grow composer to multi-line
    await page.evaluate(`(() => {
      const ta = document.getElementById("composer");
      ta.value = "Line one\\nLine two\\nLine three\\nLine four\\nLine five";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitTwoFrames(page);
    await waitTwoFrames(page);

    const after = await page.evaluate(`(() => ({
      boxTop: document.getElementById("composerBox").getBoundingClientRect().top,
      roofTop: window.__hmd.seasons.roofState().roofs.find((r) => r.key === "main").top,
      maxH: window.__hmd.seasons.roofState().roofs.find((r) => r.key === "main").maxHeight,
    }))()`);
    assert.ok(after.boxTop < before.boxTop - 20, `composer grew upward (${before.boxTop} -> ${after.boxTop})`);
    assert.ok(Math.abs(after.roofTop - after.boxTop) <= 1.5, `roof moved with composer (${after.roofTop} vs ${after.boxTop})`);
    assert.ok(after.maxH > 0.5, "existing snow pile preserved across resize");

    // Reset back to single-line
    await page.evaluate(`(() => {
      const ta = document.getElementById("composer");
      ta.value = "";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitTwoFrames(page);
  });

  test("pile moves onto #choiceDock when a question panel is docked above the chat box", async () => {
    const tid = store.addThread({ title: "Roof Choice Thread", projectId: demo.projectId }).id;
    store.addMessage(tid, { role: "user", text: "Need a choice." });
    const card = orch.offerQuestions(tid, [
      {
        question: "Pick a rollout mode",
        multiSelect: false,
        options: ["(Recommended) Gradual", "Canary", "Immediate"],
      },
    ]);
    await page.openThread(tid);
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel[data-choice-card="${card.id}"]')`, 8000);
    await page.evaluate(`window.__hmd.seasons.set("winter"); true`);
    await waitTwoFrames(page);
    await waitTwoFrames(page);

    const res = await page.evaluate(`(() => {
      const s = window.__hmd.seasons.advance(20);
      const panel = document.querySelector("#choiceDock .choice-panel");
      const pr = panel.getBoundingClientRect();
      const br = document.getElementById("composerBox").getBoundingClientRect();
      return { roof: s.roofs.find((r) => r.key === "main"), panelTop: pr.top, boxTop: br.top };
    })()`);

    assert.ok(res.roof, "roof present with choice dock");
    assert.equal(res.roof.kind, "choiceDock", "roof targets docked question panel");
    assert.ok(Math.abs(res.roof.top - res.panelTop) <= 1.5, `roof sits on choice panel top (${res.roof.top} vs ${res.panelTop})`);
    assert.ok(res.roof.top < res.boxTop - 40, "choice panel roof is well above composerBox");
    assert.ok(res.roof.maxHeight > 1.0 && res.roof.maxHeight <= 17, `capped pile on choice panel (max=${res.roof.maxHeight})`);
  });

  test("switching effect Off clears the pile; prefers-reduced-motion disables it", async () => {
    await page.evaluate(`window.__hmd.seasons.set("off"); true`);
    await waitTwoFrames(page);
    const off = await page.evaluate(`(() => ({
      state: window.__hmd.seasons.roofState(),
      hidden: document.getElementById("seasons").hidden,
      running: window.__hmd.seasons.running,
    }))()`);
    assert.equal(off.state.active, false);
    assert.equal(off.state.roofs.length, 0);
    assert.equal(off.hidden, true);
    assert.equal(off.running, false);

    // Enable prefers-reduced-motion: reduce via CDP
    await page.S("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await page.evaluate(`window.__hmd.seasons.set("winter"); true`);
    await waitTwoFrames(page);
    const rm = await page.evaluate(`(() => ({
      state: window.__hmd.seasons.roofState(),
      hidden: document.getElementById("seasons").hidden,
      running: window.__hmd.seasons.running,
    }))()`);
    assert.equal(rm.state.reducedMotion, true, "reduced motion detected");
    assert.equal(rm.state.active, false, "disabled under reduced motion");
    assert.equal(rm.state.roofs.length, 0, "no roof piles under reduced motion");
    assert.equal(rm.hidden, true, "canvas hidden under reduced motion");
    assert.equal(rm.running, false, "rAF loop stopped under reduced motion");

    // Restore normal motion and confirm it resumes
    await page.S("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    await waitTwoFrames(page);
    const resumed = await page.evaluate(`window.__hmd.seasons.advance(25)`);
    assert.equal(resumed.reducedMotion, false);
    assert.equal(resumed.active, true);
    assert.ok(resumed.roofs.find((r) => r.key === "main")?.maxHeight > 0.5, "resumes piling after reduced motion clears");
  });

  test("popped-out chat window gets its own roof pile when season is active", async () => {
    const cleanTid = store.addThread({ title: "Popout Clean Thread", projectId: demo.projectId }).id;
    store.addMessage(cleanTid, { role: "user", text: "Hello from popout." });
    await page.openThread(cleanTid);
    await page.evaluate(`window.__hmd.seasons.set("winter"); true`);
    await waitTwoFrames(page);
    const popPage = await openCdpPage(`${demo.url}/?popout=chat&noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, {
      width: 900,
      height: 700,
      browserPath: BROWSER,
    });
    try {
      await popPage.waitFor(`!!window.__hmd?.seasons`, 8000);
      await popPage.evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(cleanTid)}); window.__hmd.seasons.set("winter"); true`);
      await waitTwoFrames(popPage);
      const pop = await popPage.evaluate(`(() => {
        const s = window.__hmd.seasons.advance(35);
        const br = document.getElementById("composerBox").getBoundingClientRect();
        return { roof: s.roofs.find((r) => r.key === "main"), boxTop: br.top };
      })()`);
      assert.ok(pop.roof, "popout chat has a roof pile");
      assert.equal(pop.roof.kind, "composer", "popout roof targets composerBox");
      assert.ok(Math.abs(pop.roof.top - pop.boxTop) <= 1.5, `popout roof aligned with composerBox (${pop.roof.top} vs ${pop.boxTop})`);
      assert.ok(pop.roof.maxHeight > 1.0 && pop.roof.maxHeight <= 17, `popout roof capped (max=${pop.roof.maxHeight})`);
      assert.equal(popPage.errors.length, 0, `popout page errors: ${popPage.errors.join("; ")}`);
    } finally {
      const removed = await popPage.close();
      assert.notEqual(removed, false, "popout temp Chrome profile removed");
    }
    assert.equal(page.errors.length, 0, `main page errors: ${page.errors.join("; ")}`);
  });
});
