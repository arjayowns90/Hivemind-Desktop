// Priority back-and-forth ("ping-pong") tests (Issue 2):
// 1. Pure-logic unit tests: >=8 clicks from each starting state (burn, normal, save),
//    never jumping directly SAVE <-> BURN, per-model independence, external change observation.
// 2. Headless Chrome test: clicking a real model card priority badge through the full
//    back-and-forth sequence, including across a forced provider refresh / re-render in the middle.
// Headless Chrome (--headless=new) only; no visible windows; no real model process starts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nextPriorityStep, createPriorityCycle } from "../web/priority_cycle.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();

describe("priority ping-pong pure logic", () => {
  const runSeq = (start, clicks = 8) => {
    const cycle = createPriorityCycle();
    let cur = start;
    const seq = [cur];
    for (let i = 0; i < clicks; i++) {
      const prev = cur;
      cur = cycle.step("m1", cur);
      assert.notEqual(`${prev}->${cur}`, "save->burn", "SAVE must never jump straight to BURN");
      assert.notEqual(`${prev}->${cur}`, "burn->save", "BURN must never jump straight to SAVE");
      seq.push(cur);
    }
    return seq;
  };

  test("starting from BURN: 8 clicks ping-pong BURN -> NORMAL -> SAVE -> NORMAL -> BURN ...", () => {
    assert.deepEqual(runSeq("burn", 8), [
      "burn", "normal", "save", "normal", "burn", "normal", "save", "normal", "burn",
    ]);
  });

  test("starting from NORMAL (default direction toward SAVE): 8 clicks ping-pong cleanly", () => {
    assert.deepEqual(runSeq("normal", 8), [
      "normal", "save", "normal", "burn", "normal", "save", "normal", "burn", "normal",
    ]);
  });

  test("starting from SAVE: 8 clicks ping-pong SAVE -> NORMAL -> BURN -> NORMAL -> SAVE ...", () => {
    assert.deepEqual(runSeq("save", 8), [
      "save", "normal", "burn", "normal", "save", "normal", "burn", "normal", "save",
    ]);
  });

  test("direction is remembered independently per model and survives no-op provider refreshes", () => {
    const cycle = createPriorityCycle();
    cycle.observe([{ id: "a", prio: "burn" }, { id: "b", prio: "save" }]);
    // Step both to NORMAL from opposite ends
    assert.equal(cycle.step("a", "burn"), "normal"); // a heading toward save (+1)
    assert.equal(cycle.step("b", "save"), "normal"); // b heading toward burn (-1)
    // Repeated provider refreshes with unchanged priorities must not reset direction
    cycle.observe([{ id: "a", prio: "normal" }, { id: "b", prio: "normal" }]);
    cycle.observe([{ id: "a", prio: "normal" }, { id: "b", prio: "normal" }]);
    assert.equal(cycle.step("a", "normal"), "save");
    assert.equal(cycle.step("b", "normal"), "burn");
  });

  test("external priority changes update direction cleanly and nextPriorityStep handles unknown values", () => {
    const cycle = createPriorityCycle();
    cycle.observe([{ id: "x", prio: "save" }]);
    // External caller changes x from save -> normal
    cycle.observe([{ id: "x", prio: "normal" }]);
    assert.equal(cycle.step("x", "normal"), "burn", "coming from SAVE externally continues to BURN");

    assert.deepEqual(nextPriorityStep("burn", -1), { prio: "normal", dir: 1 });
    assert.deepEqual(nextPriorityStep("save", 1), { prio: "normal", dir: -1 });
    assert.deepEqual(nextPriorityStep("unknown", 1), { prio: "save", dir: 1 });
  });
});

describe("priority ping-pong on real model cards (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let demo;
  let page;

  before(async () => {
    const isWin = process.platform === "win32";
    const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
    demo = await startDemo({
      port: 0,
      tmpRoot,
      names: { user: "Demo", projects: ["acme-web-app"] },
      serverOptions: { requireAuth: true },
    });
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, {
      width: 1440,
      height: 900,
      browserPath: BROWSER,
    });
    await page.waitFor(`!!document.querySelector('#models [data-prio="gclaude"]')`, 10_000);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("clicking a model card priority badge steps BURN -> NORMAL -> SAVE -> NORMAL -> BURN across a forced refresh", async () => {
    const id = "gclaude";
    const readPill = () => page.evaluate(`(() => {
      const el = document.querySelector('#models [data-prio="${id}"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { text: el.textContent.trim(), tip: el.dataset.tip || "", x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);

    const start = await readPill();
    assert.equal(start.text, "BURN");
    assert.match(start.tip, /BURN\s*↔\s*NORMAL\s*↔\s*SAVE/, `updated tooltip (got: ${start.tip})`);

    const expected = ["NORMAL", "SAVE", "NORMAL", "BURN", "NORMAL", "SAVE", "NORMAL", "BURN"];
    for (let i = 0; i < expected.length; i++) {
      await page.evaluate(`document.querySelector('#models [data-prio="${id}"]')?.scrollIntoView({ block: "center" }); true`);
      await page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
      const beforeClick = await readPill();
      await page.click(beforeClick.x, beforeClick.y);
      try {
        await page.waitFor(`document.querySelector('#models [data-prio="${id}"]')?.textContent.trim() === "${expected[i]}"`, 5000);
      } catch (e) {
        const cur = await readPill();
        throw new Error(`step ${i + 1} (${beforeClick.text} -> ${expected[i]}): still ${cur?.text} (store=${demo.app.store.state.priorities[id]}, errors=${JSON.stringify(page.errors)})`);
      }
      assert.equal(demo.app.store.state.priorities[id], expected[i].toLowerCase(), `step ${i + 1} stored on server`);

      // Right after stepping SAVE -> NORMAL (index 2), force a live provider refresh + card re-render
      // to prove the per-model direction of travel (-1 toward BURN) survives!
      if (i === 2) {
        demo.app.store.emit("priority", { order: demo.app.store.state.order, priorities: demo.app.store.state.priorities });
        await page.evaluate(`document.querySelector("#btnModelsRefresh")?.click(); true`);
        await page.evaluate(`new Promise((r) => setTimeout(r, 250))`);
        const afterRefresh = await readPill();
        assert.equal(afterRefresh.text, "NORMAL", "still NORMAL after forced refresh");
      }
    }
    assert.deepEqual(page.errors, []);
  });
});
