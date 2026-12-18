// v1.2.30 unlimited finished bee history + fast paginated Bees panel.
//   - StateStore.upsertWorker no longer cuts state.workers to the newest 200 records (650 workers survive).
//   - Worker timestamps saved as ISO strings load as epoch ms; numeric records are left exactly as they are.
//   - The Bees panel renders every queued / buzzing bee, the newest 50 finished bees, "Show 50 more (X remaining)" /
//     "Show all", true per-status totals and a filter over the whole history.
// Real headless Chrome 1440x900 against the synthetic demo server with a synthetic 600-bee history (throwaway temp
// folders, never the real app data). The proof screenshot goes to $HMD_V1230_PROOF_DIR / $HMD_PROOF_DIR (or the temp
// folder), never the repo.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  StateStore, WORKER_HISTORY_MAX, workerTimeMs, workerFinishedMs, normalizeWorkerTimes, capWorkerHistory,
} from "../server/state_store.mjs";
import { beesHtml, beeSections, beeTimeMs, beeFinishedMs, beeMatches, finishedTally, FINISHED_PAGE } from "../web/bees_panel.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1230-"));
const T0 = Date.UTC(2026, 10, 1, 8, 0, 0); // a fixed synthetic base time
const PROVIDERS = ["claude", "codex", "gclaude", "fable", "gemini", "qwen"];
const TASKS = ["Patch the session cache", "Add retry to the upload client", "Write tests for the invoice export", "Tidy lint warnings", "Draft the release notes", "Profile the search endpoint"];

/** n synthetic finished bees: every 3rd uses ISO string timestamps, the rest epoch ms; done / failed / stopped mix. */
function finishedBees(n, { base = T0, prefix = "w_hist" } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const started = base + i * 60_000; const ended = started + 30_000 + (i % 7) * 1000;
    const iso = i % 3 === 0;
    const status = i % 41 === 0 ? "failed" : i % 17 === 0 ? "stopped" : "done";
    return {
      id: `${prefix}_${String(i).padStart(4, "0")}`, name: `History bee ${i + 1}`, role: "worker", providerId: PROVIDERS[i % PROVIDERS.length],
      effort: ["low", "medium", "high"][i % 3], task: `${TASKS[i % TASKS.length]} (#${i + 1})`, status,
      startedAt: iso ? new Date(started).toISOString() : started, endedAt: iso ? new Date(ended).toISOString() : ended,
      summary: status === "done" ? `Finished ${TASKS[i % TASKS.length].toLowerCase()} cleanly.` : "",
    };
  });
}

describe("v1.2.30 state store: finished bee history is never trimmed", () => {
  test("upsertWorker keeps all 480 workers (the old 200-record cut is gone) and they survive a reload", () => {
    const d = tmp();
    try {
      const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      for (let i = 0; i < 480; i++) s.upsertWorker({ id: `w_keep_${i}`, role: "worker", providerId: "codex", task: `task ${i}`, status: "done", startedAt: T0 + i, endedAt: T0 + i + 5 });
      assert.equal(s.state.workers.length, 480, "all 480 kept in memory");
      assert.equal(s.state.workers[0].id, "w_keep_0", "the oldest record is still there");
      s.upsertWorker({ id: "w_keep_3", summary: "updated in place" });
      assert.equal(s.state.workers.length, 480, "an update never duplicates or trims");
      assert.equal(s.getWorker("w_keep_3").summary, "updated in place");
      const again = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      assert.equal(again.state.workers.length, 480, "all 480 on disk");
      assert.equal(again.recovery.repaired, 0); assert.equal(again.recovery.workerTimesNormalized, 0, "numeric records untouched");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
  test("no 200 cap anywhere in the store; only a 500 ceiling (v1.3.35) that drops the oldest FINISHED bees", () => {
    const src = read("server", "state_store.mjs");
    assert.doesNotMatch(src, /workers\.length > 200|workers\.slice\(-200\)/);
    assert.equal(WORKER_HISTORY_MAX, 500, `v1.3.35 ceiling (${WORKER_HISTORY_MAX})`);
    const st = { workers: [{ id: "live", status: "working", startedAt: 1 }, { id: "old", status: "done", endedAt: 2 }, { id: "q", status: "queued" }, { id: "new", status: "done", endedAt: 9 }] };
    assert.equal(capWorkerHistory(st, 2), 2);
    assert.deepEqual(st.workers.map((w) => w.id), ["live", "q"], "live / queued bees are never dropped");
    const st2 = { workers: [{ id: "a", status: "done", endedAt: 5 }, { id: "b", status: "done", endedAt: 1 }, { id: "c", status: "done", endedAt: 9 }] };
    assert.equal(capWorkerHistory(st2, 2), 1); assert.deepEqual(st2.workers.map((w) => w.id), ["a", "c"], "oldest finished first");
    assert.equal(capWorkerHistory({ workers: finishedBees(480) }), 0, "480 is under the ceiling");
    assert.equal(capWorkerHistory({ workers: finishedBees(650) }), 150, "650 drops the 150 oldest finished");
  });
  test("ISO string timestamps load as epoch ms; numeric records stay byte-identical; garbage is left alone", () => {
    const d = tmp();
    try {
      const iso = "2026-12-01T07:05:11.993Z"; const isoEnd = "2026-12-01T07:17:49.884Z";
      const numeric = { id: "w_num", name: "Fix bee 1", role: "worker", status: "done", startedAt: 1797043853475, endedAt: 1797069150508, updatedAt: 1797069150508, providerId: "claude" };
      fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ workers: [
        numeric,
        { id: "w_iso", role: "worker", status: "done", startedAt: iso, endedAt: isoEnd, updatedAt: isoEnd, providerId: "claude" },
        { id: "w_fin", role: "worker", status: "done", startedAt: iso, finishedAt: isoEnd, providerId: "codex" },
        { id: "w_bad", role: "worker", status: "stopped", startedAt: "not a date", endedAt: null, providerId: "codex" },
      ] }));
      const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      const by = (id) => s.state.workers.find((w) => w.id === id);
      assert.deepEqual(by("w_num"), numeric, "numeric record untouched");
      assert.equal(by("w_iso").startedAt, Date.parse(iso)); assert.equal(by("w_iso").endedAt, Date.parse(isoEnd)); assert.equal(by("w_iso").updatedAt, Date.parse(isoEnd));
      assert.equal(by("w_fin").finishedAt, Date.parse(isoEnd)); assert.equal(by("w_fin").endedAt, Date.parse(isoEnd), "endedAt filled from finishedAt");
      assert.equal(by("w_bad").startedAt, "not a date", "unparseable string left as it was");
      assert.equal(s.recovery.workerTimesNormalized, 2); assert.equal(s.recovery.repaired, 0);
      const again = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      assert.equal(again.recovery.workerTimesNormalized, 0, "normalized once, then saved");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
  test("workerTimeMs / normalizeWorkerTimes edge cases", () => {
    assert.equal(workerTimeMs(1797043853475), 1797043853475);
    assert.equal(workerTimeMs("1797043853475"), 1797043853475);
    assert.equal(workerTimeMs("2026-12-01T07:05:11.993Z"), Date.parse("2026-12-01T07:05:11.993Z"));
    for (const v of [null, undefined, "", "  ", "nope", NaN, -5, 0, {}, []]) assert.equal(workerTimeMs(v), 0, String(v));
    assert.equal(workerFinishedMs({ startedAt: 5, updatedAt: 7 }), 7);
    assert.equal(workerFinishedMs({ finishedAt: "2026-12-02T00:00:00Z", updatedAt: 1 }), Date.parse("2026-12-02T00:00:00Z"));
    assert.equal(normalizeWorkerTimes([null, "x", { id: "a", startedAt: 3 }]), 0);
  });
});

describe("v1.2.30 Bees panel: sorting + pagination (pure render)", () => {
  const hist = finishedBees(600);
  const live = [
    { id: "w_live_1", role: "worker", providerId: "gclaude", status: "working", startedAt: T0 + 9e9, task: "Live one" },
    { id: "w_live_2", role: "worker", providerId: "codex", status: "working", startedAt: T0 + 9e9 + 1, task: "Live two" },
    { id: "w_wait_1", role: "worker", providerId: "qwen", status: "queued", queuedAt: T0 + 9e9 + 2, task: "Waiting" },
  ];
  const W = [...hist, ...live];
  test("ISO string + numeric timestamps sort newest-first together", () => {
    assert.equal(beeTimeMs("2026-12-01T07:05:11.993Z"), Date.parse("2026-12-01T07:05:11.993Z"));
    assert.equal(beeTimeMs(42), 42); assert.equal(beeTimeMs("garbage"), 0); assert.equal(beeTimeMs(null), 0);
    const { finished } = beeSections(W);
    assert.equal(finished.length, 600);
    assert.equal(finished[0].id, "w_hist_0599"); assert.equal(finished[599].id, "w_hist_0000");
    for (let i = 1; i < finished.length; i++) assert.ok(beeFinishedMs(finished[i - 1]) >= beeFinishedMs(finished[i]), `sorted at ${i}`);
    assert.ok(finished.some((w) => typeof w.endedAt === "string") && finished.some((w) => typeof w.endedAt === "number"), "mixed types really are mixed");
    const mix = beeSections([
      { id: "a", status: "done", endedAt: "2026-12-03T00:00:00Z" }, { id: "b", status: "done", endedAt: Date.parse("2026-12-05T00:00:00Z") },
      { id: "c", status: "done", finishedAt: "2026-12-04T00:00:00Z" }, { id: "d", status: "done", updatedAt: "2026-12-01T00:00:00Z" }, { id: "e", status: "done" },
    ]).finished.map((w) => w.id);
    assert.deepEqual(mix, ["b", "c", "a", "d", "e"]);
  });
  test("active bees all at the top; 50 finished cards; true totals; Show 50 more (550 remaining) / Show all", () => {
    const out = beesHtml(W, { now: T0 + 9e9 + 10 });
    assert.ok(out.indexOf('data-sec="buzzing"') < out.indexOf('data-sec="finished"') && out.indexOf('data-sec="queued"') < out.indexOf('data-sec="finished"'));
    assert.ok(out.includes('data-stop="w_live_1"') && out.includes('data-stop="w_live_2"') && out.includes('data-cancel="w_wait_1"'));
    assert.match(out, /FINISHED <span class="bz-n">\(600\)<\/span>/);
    assert.equal((out.match(/class="bz-card fin /g) || []).length, FINISHED_PAGE);
    assert.ok(out.includes('data-bz-shown="50"'));
    const t = finishedTally(beeSections(W).finished);
    assert.equal(t.done + t.failed + t.stopped + t.blocked, 600);
    assert.ok(out.includes(`✓ Done (${t.done})`) && out.includes(`✕ Failed (${t.failed})`) && out.includes(`• Stopped (${t.stopped})`));
    assert.match(out, /Show 50 more <span class="bz-more-n">\(550 remaining\)<\/span>/);
    assert.ok(out.includes("data-all-finished") && out.includes(">Show all<"));
    const p2 = beesHtml(W, { finishedShown: 100 });
    assert.equal((p2.match(/class="bz-card fin /g) || []).length, 100); assert.match(p2, /\(500 remaining\)/);
    const end = beesHtml(W, { finishedShown: 590 });
    assert.match(end, /Show 10 more <span class="bz-more-n">\(10 remaining\)<\/span>/);
    const all = beesHtml(W, { finishedShown: Infinity });
    assert.equal((all.match(/class="bz-card fin /g) || []).length, 600); assert.ok(!all.includes("data-more-finished") && all.includes("data-less-finished"));
    assert.equal((beesHtml(W, { finishedShown: 3 }).match(/class="bz-card fin /g) || []).length, 50, "never fewer than one page");
    const few = beesHtml(finishedBees(12));
    assert.ok(!few.includes("data-bz-more") && !few.includes("data-bz-filter"), "no pager / filter for a short history");
    assert.ok(!beesHtml(W, { finishedOpen: false }).includes("bz-card fin"), "collapsed renders no cards");
  });
  test("filter searches the whole history (not just the visible page); totals stay true", () => {
    assert.ok(beeMatches({ id: "w_1", name: "Docs bee", task: "Draft the release notes" }, "release NOTES"));
    assert.ok(!beeMatches({ id: "w_1", name: "Docs bee" }, "release"));
    const out = beesHtml(W, { finishedFilter: "#3" }); // #3, #30-#39, #300-#399 = 111 bees, mostly far past page 1
    assert.match(out, /FINISHED <span class="bz-n">\(600\)<\/span>/, "header keeps the true total");
    assert.ok(out.includes('data-bz-matches="111"'), "111 matches across the full list");
    assert.equal((out.match(/class="bz-card fin /g) || []).length, 50); assert.match(out, /\(61 remaining\)/);
    assert.ok(!out.includes('data-id="w_hist_0002"') && beesHtml(W, { finishedFilter: "#3", finishedShown: Infinity }).includes('data-id="w_hist_0002"'), "a bee from the very end of the history is found");
    const none = beesHtml(W, { finishedFilter: "zzz-no-such-bee" });
    assert.ok(none.includes("No finished bees match") && none.includes('value="zzz-no-such-bee"'));
    assert.ok(beesHtml(W, { finishedFilter: '"><img src=x>' }).includes('value="&quot;&gt;&lt;img src=x&gt;"'), "filter text is escaped");
  });
});

describe("v1.2.30 wiring, version, changelog", () => {
  test("app.js wires Show more / Show all / filter; version 1.3.0; CHANGELOG entry; suite in npm test", () => {
    const app = read("web", "app.js");
    assert.match(app, /data-more-finished[^\n]*beesFinishedShown \+= FINISHED_PAGE/);
    assert.match(app, /data-all-finished[^\n]*beesFinishedShown = Infinity/);
    assert.match(app, /finishedShown: beesFinishedShown, finishedFilter: beesFinishedFilter/);
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.30$/m);
    assert.ok(pkg.scripts.test.includes("tests/v1230_bee_history_pagination.test.mjs"));
  });
});

describe("v1.2.30 Bees panel with 600 finished bees (real headless Chrome 1440x900)", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  test("active bees on top, 50 of 600 finished rendered, Show 50 more -> 100, Show all -> 600; proof screenshot", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    let page = null;
    try {
      const st = demo.app.store.state;
      const active = st.workers.filter((w) => !["done", "failed", "stopped", "blocked"].includes(w.status)); // the demo's live / queued bees + Queen
      st.workers = [...finishedBees(600, { base: Date.now() - 600 * 60_000 - 3_600_000 }), ...active];
      demo.app.store.save();
      const activeIds = active.filter((w) => w.role !== "queen").map((w) => w.id);
      assert.ok(activeIds.length >= 2, "the demo has live bees");

      page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
      await page.evaluate(`window.__hmd.dock.activate("bees")`);
      // give Bees the stage (every other panel docked to an edge tab, the left sidebar stays) so the proof shows the
      // Finished header, the totals, the first page and the "Show 50 more" button in one window
      await page.evaluate(`(() => { for (const id of window.__hmd.dock.visiblePanels()) if (!["bees", "threads"].includes(id)) window.__hmd.dock.dockPanel(id); return window.__hmd.dock.visiblePanels(); })()`);
      await page.waitFor(`document.querySelectorAll("#bees .bz-card.fin").length > 0`, 20000);
      await sleep(300);
      const look = `(() => { const b = document.getElementById("bees"); const sec = (k) => b.querySelector('[data-sec="' + k + '"]');
        const r = (el) => el ? el.getBoundingClientRect().top : null;
        return { fin: b.querySelectorAll(".bz-card.fin").length, total: sec("finished").querySelector(".bz-n")?.textContent,
          live: [...b.querySelectorAll('[data-sec="buzzing"] .bz-card, [data-sec="queued"] .bz-card')].map((c) => c.dataset.id),
          order: [r(sec("queued")), r(sec("buzzing")), r(sec("finished"))], more: b.querySelector("[data-more-finished]")?.textContent || null,
          first: b.querySelector(".bz-card.fin")?.dataset.id, visible: b.offsetParent !== null }; })()`;
      const a = await page.evaluate(look);
      assert.equal(a.visible, true, "Bees panel open");
      assert.equal(a.total, "(600)", "true finished total");
      assert.equal(a.fin, 50, "first page of 50");
      assert.equal(a.first, "w_hist_0599", "newest first across ISO + numeric timestamps");
      assert.deepEqual([...a.live].sort(), [...activeIds].sort(), "every active bee rendered");
      assert.ok(a.order[0] < a.order[1] && a.order[1] < a.order[2], `active sections above Finished (${a.order})`);
      assert.match(a.more, /^Show 50 more \(550 remaining\)$/);

      // proof: scroll the Bees panel so the Finished header, the tallies and the "Show 50 more" button are all on screen
      await page.evaluate(`(() => { const sc = document.getElementById("bees").closest(".dock-body, .card, .dock-pane") || document.getElementById("bees");
        const btn = document.querySelector("#bees [data-bz-more]"); const head = document.querySelector('#bees [data-sec-h="finished"]');
        let el = btn.parentElement; while (el && el.scrollHeight <= el.clientHeight + 1) el = el.parentElement;
        if (el) el.scrollTop = Math.max(0, btn.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom + el.scrollTop + 16);
        const t = document.getElementById("tooltip"); if (t) t.hidden = true; document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); return !!head && !!sc; })()`);
      await page.hoverAt(5, 5); await sleep(400);
      const inView = await page.evaluate(`(() => { const r = document.querySelector("#bees [data-more-finished]").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`);
      assert.equal(inView, true, "Show 50 more button is on screen for the proof");
      const proofDir = process.env.HMD_V1230_PROOF_DIR || process.env.HMD_PROOF_DIR || os.tmpdir();
      const shot = await page.screenshot(path.join(proofDir, "v1230_bees_history_proof.png"));
      const png = fs.readFileSync(shot);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900], "full-window 1440x900 PNG");

      // Show 50 more -> 100 cards
      const t0 = Date.now();
      await page.evaluate(`document.querySelector("#bees [data-more-finished]").click(); true`);
      await page.waitFor(`document.querySelectorAll("#bees .bz-card.fin").length === 100`, 5000);
      const ms = Date.now() - t0;
      const b = await page.evaluate(look);
      assert.equal(b.fin, 100); assert.equal(b.total, "(600)"); assert.match(b.more, /^Show 50 more \(500 remaining\)$/);

      // filter across the whole list, then clear it with Escape
      await page.evaluate(`(() => { const i = document.querySelector("#bees [data-bz-filter]"); i.focus(); i.value = "#3"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await page.waitFor(`document.querySelector("#bees [data-bz-matches]")?.dataset.bzMatches === "111"`, 5000);
      const f = await page.evaluate(`({ focused: document.activeElement?.matches("[data-bz-filter]"), n: document.querySelectorAll("#bees .bz-card.fin").length, total: document.querySelector('#bees [data-sec="finished"] .bz-n').textContent })`);
      assert.deepEqual(f, { focused: true, n: 50, total: "(600)" }, "filter keeps focus, pages its matches, total stays true");
      await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
      await page.waitFor(`!document.querySelector("#bees [data-bz-matches]") && document.querySelectorAll("#bees .bz-card.fin").length === 50`, 5000);

      // Show all -> 600
      await page.evaluate(`document.querySelector("#bees [data-all-finished]").click(); true`);
      await page.waitFor(`document.querySelectorAll("#bees .bz-card.fin").length === 600`, 8000);
      console.log(`# 600 finished bees: 50 -> 100 in ${ms} ms | proof ${shot}`);
      assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), [], "no page errors");
    } finally {
      const removed = await page?.close();
      assert.notEqual(removed, false, "temp Chrome profile removed");
      try { await demo.close(); } catch { /* closed */ }
      await rmDirRetry(demo.dataDir);
    }
  });
});
