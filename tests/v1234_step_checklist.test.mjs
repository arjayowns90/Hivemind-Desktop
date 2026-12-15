// v1.2.34 live step checklist: the 3-step threshold, the Queen's STEPS section, automatic multi-bee status changes,
// persistence, and the card in a real browser.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanSteps, extractSteps, stepTitle, stepStatus, settleChecklist, resultStatus, createBatchChecklist, STEP_MAX } from "../server/step_checklist.mjs";
import { parseQueenOutput, Orchestrator } from "../server/orchestrator.mjs";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState } from "../server/router.mjs";
import { stepChecklistHtml, checklistSteps, stepCardSig } from "../web/step_checklist.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return; await sleep(5); } throw new Error(`timeout: ${what}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-steps-"));
after(() => rmDirRetry(tmp));
const S = (title, status) => ({ title, status });
const out = ({ reply = "Go.", plan = [], steps = null }) => `REPLY_TO_USER:\n${reply}\n\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`${steps ? `\n\nSTEPS:\n\`\`\`json\n${JSON.stringify(steps)}\n\`\`\`` : ""}`;

describe("STEPS parsing", () => {
  test("3 or more steps only; statuses are normalised, titles are one short line, the list is capped", () => {
    assert.deepEqual(cleanSteps([S("a"), S("b")]), []);
    assert.deepEqual(cleanSteps("x"), []);
    assert.deepEqual(cleanSteps([S("a"), S("  "), S("b"), null, 4]), [], "junk does not count towards 3");
    assert.deepEqual(cleanSteps([S("a\n b", "Completed"), S("b"), S("c", "in-progress")]), [S("a b", "done"), S("b", "pending"), S("c", "in_progress")]);
    assert.equal(cleanSteps(Array.from({ length: 50 }, (_, i) => S(`s${i}`))).length, STEP_MAX);
    assert.ok(cleanSteps([S("x".repeat(500)), S("b"), S("c")])[0].title.length <= 120);
    assert.equal(stepStatus("weird"), "pending");
  });

  test("parseQueenOutput takes the section out wherever it is; reply and plan stay whole", () => {
    const steps = [S("One [a]", "done"), S("Two \"b\"", "in_progress"), S("Three", "pending")];
    const p = parseQueenOutput(out({ reply: "All good.", plan: [{ task: "Do it" }], steps }));
    assert.deepEqual(p.steps, steps);
    assert.equal(p.reply, "All good.");
    assert.equal(p.dispatch.length, 1);
    const mid = parseQueenOutput(`REPLY_TO_USER:\nHi\n\n**STEPS:**\n${JSON.stringify(steps)}\n\nDISPATCH_PLAN:\n[{"task":"x"}]`);
    assert.deepEqual(mid.steps, steps);
    assert.equal(mid.reply, "Hi");
    assert.equal(mid.dispatch.length, 1);
    const two = parseQueenOutput(out({ steps: steps.slice(0, 2) }));
    assert.deepEqual(two.steps, [], "two steps = no card");
    assert.doesNotMatch(two.reply, /STEPS/);
  });

  test("a reply that only talks about steps is untouched", () => {
    for (const t of ["REPLY_TO_USER:\n## STEPS\n1. Open it\n2. Save\n\nDISPATCH_PLAN:\n[]", "REPLY_TO_USER:\nSTEPS to reproduce: click\nDISPATCH_PLAN:\n[]"]) {
      const p = parseQueenOutput(t);
      assert.deepEqual(p.steps, []);
      assert.match(p.reply, /STEPS/);
    }
    assert.equal(extractSteps("STEPS:\n[{bad json]").text, "STEPS:\n[{bad json]");
    assert.deepEqual(parseQueenOutput("just text").steps, []);
  });
});

describe("checklist model", () => {
  test("titles: the bee's name, else the first sentence of its task", () => {
    assert.equal(stepTitle({ name: "Login fix", task: "long" }), "Login fix");
    assert.equal(stepTitle({ task: "Fix the login form. Then run all tests." }), "Fix the login form");
    assert.ok(stepTitle({ task: "y".repeat(300) }).length <= 120);
  });

  test("threshold, outcomes and settling", () => {
    const seen = [];
    const write = (c) => seen.push(structuredClone(c));
    assert.equal(createBatchChecklist({ items: [{ task: "a" }, { task: "b" }], write }), null);
    assert.equal(seen.length, 0);
    const c = createBatchChecklist({ items: [{ task: "a" }, { task: "b" }, { task: "c" }], write });
    c.set(0, "in_progress", "w1");
    c.set(0, "done");
    c.set(1, "in_progress");
    c.finish();
    const now = () => seen.at(-1).steps.map((s) => s.status).join();
    assert.equal(seen[0].steps.map((s) => s.status).join(), "pending,pending,pending");
    assert.equal(now(), "done,skipped,skipped");
    assert.deepEqual([seen.at(-1).live, seen.at(-1).steps[0].workerId], [false, "w1"]);
    assert.deepEqual([{ ok: true }, { ok: false }, { blocked: true }, { userStopped: true }].map(resultStatus), ["done", "failed", "skipped", "skipped"]);
    const done = { live: false, steps: [S("a", "pending")] };
    assert.equal(settleChecklist(done), done);
    assert.equal(settleChecklist(null), null);
  });
});

describe("live checklist of a real batch", () => {
  const providers = {
    fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, available: true, defaultPrio: "burn", model: "claude-fable-5-2" },
    codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix"], quotaGroup: "codex", available: true, defaultPrio: "burn" },
  };
  let n = 0;
  function rig({ plan, steps = null, protocol = "normal" }) {
    const dir = path.join(tmp, `o${++n}`);
    const open = () => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
    const store = open();
    store.setProtocol(protocol);
    const gates = new Map();
    const startRun = ({ provider, prompt }) => {
      const runId = `r${Math.random()}`;
      if (provider.id === "fable") return { runId, promise: Promise.resolve({ ok: true, text: prompt.includes("## Worker results") ? out({ reply: "Reviewed." }) : out({ plan, steps }), steps: [] }) };
      const promise = new Promise((r) => {
        gates.set(/Job (\w)/.exec(prompt)[1], (ok = true) => r(ok ? { ok: true, text: "did it", steps: [] } : { ok: false, error: "boom", text: "", steps: [] }));
      });
      return { runId, promise };
    };
    const orch = new Orchestrator({
      store, launchStaggerMs: 0, runners: { startRun },
      getRouterState: async () => buildRouterState({ providers, order: ["codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
    });
    const tid = store.addThread({ title: "t" }).id;
    const card = (st = store, id = tid) => st.getMessages(id).find((m) => m.meta?.stepChecklist)?.meta.stepChecklist || null;
    const finish = async (keys) => { for (const k of keys) { await waitFor(() => gates.has(k), k); gates.get(k)(); } };
    return { store, orch, tid, gates, card, open, finish, now: () => card()?.steps.map((s) => s.status).join() };
  }
  const job = (k, name) => ({ task: `Job ${k} in the app. Details follow.`, taskType: "code", provider: "codex", ...(name ? { name } : {}) });

  test("one after the other: pending -> in_progress -> done | failed, and still there after a restart", async () => {
    const r = rig({ plan: [job("A", "Login fix"), job("B"), job("C")] });
    const p = r.orch.handleMessage(r.tid, "refactor everything");
    await waitFor(() => r.gates.has("A"), "A");
    assert.equal(r.now(), "in_progress,pending,pending");
    assert.equal(r.card().live, true);
    assert.deepEqual(r.card().steps.map((s) => s.title), ["Login fix", "Job B in the app", "Job C in the app"]);
    r.gates.get("A")();
    await waitFor(() => r.gates.has("B"), "B");
    assert.equal(r.now(), "done,in_progress,pending");
    r.gates.get("B")(false);
    await waitFor(() => r.gates.has("C"), "C");
    assert.equal(r.now(), "done,failed,in_progress");
    r.gates.get("C")();
    await p;
    assert.equal(r.now(), "done,failed,done");
    assert.equal(r.card().live, false);
    assert.deepEqual(r.card(r.open()), r.card());
    assert.equal(r.store.getMessages(r.tid).filter((m) => m.meta?.stepChecklist).length, 1, "one card for the batch");
  });

  test("parallel (Full Tilt) bees flip on their own", async () => {
    const r = rig({ protocol: "full_tilt", plan: [job("A"), job("B"), job("C")] });
    r.store.setSafety({ maxParallelWorkers: 3 });
    const p = r.orch.handleMessage(r.tid, "go");
    await waitFor(() => r.gates.size === 3, "all started");
    assert.equal(r.now(), "in_progress,in_progress,in_progress");
    r.gates.get("B")();
    await waitFor(() => r.now() === "in_progress,done,in_progress", "B done");
    await r.finish("AC");
    await p;
    assert.equal(r.now(), "done,done,done");
  });

  test("1-2 bees and plain answers never get a card", async () => {
    for (const keys of ["", "A", "AB"]) {
      const r = rig({ plan: [...keys].map((k) => job(k)) });
      const p = r.orch.handleMessage(r.tid, "hi");
      await r.finish(keys);
      await p;
      assert.equal(r.card(), null);
    }
  });

  test("the Queen's titles are used when she lists one per bee; her own list alone is shown as written", async () => {
    const own = [S("Plan", "done"), S("Build", "pending"), S("Test", "pending")];
    const a = rig({ plan: [job("A"), job("B"), job("C")], steps: own });
    const pa = a.orch.handleMessage(a.tid, "x");
    await a.finish("ABC");
    await pa;
    assert.deepEqual(a.card().steps.map((s) => [s.title, s.status]), [["Plan", "done"], ["Build", "done"], ["Test", "done"]]);
    const b = rig({ plan: [], steps: own });
    await b.orch.handleMessage(b.tid, "x");
    assert.deepEqual(b.card().steps, own);
    const c = rig({ plan: [job("A")], steps: own });
    const pc = c.orch.handleMessage(c.tid, "x");
    await waitFor(() => c.gates.has("A"), "A");
    assert.equal(c.now(), "done,in_progress,pending");
    await c.finish("A");
    await pc;
    assert.equal(c.now(), "done,done,pending");
    assert.equal(c.card().live, false);
  });

  test("a restart mid-batch and a forked chat never leave a spinning step", async () => {
    const r = rig({ plan: [job("A"), job("B"), job("C")] });
    const p = r.orch.handleMessage(r.tid, "x");
    await waitFor(() => r.gates.has("A"), "A");
    const f = r.store.forkThread(r.tid);
    assert.equal(r.card(r.store, f.id).live, false);
    assert.equal(r.card().live, true, "the original goes on");
    const again = r.card(r.open());
    assert.equal(again.live, false);
    assert.ok(again.steps.every((s) => s.status !== "in_progress"));
    await r.finish("ABC");
    await p;
  });

  test("Request Review: the approved plan runs its checklist", async () => {
    const r = rig({ plan: [job("A"), job("B"), job("C")] });
    r.store.updateThread(r.tid, { permissionMode: "review" });
    await r.orch.handleMessage(r.tid, "x");
    assert.equal(r.card(), null, "nothing runs before the click");
    const p = r.orch.decide(r.tid, "approve");
    await r.finish("ABC");
    await p;
    assert.equal(r.now(), "done,done,done");
  });
});

describe("card markup", () => {
  const m = (steps, live = true) => ({ id: "m1", meta: { stepChecklist: { live, steps } } });

  test("nothing under 3 steps; titles are escaped; unknown statuses read as not started", () => {
    assert.equal(stepChecklistHtml(m([S("a", "done"), S("b", "done")])), "");
    assert.equal(stepChecklistHtml({ id: "x" }), "");
    assert.deepEqual(checklistSteps(null), []);
    const h = stepChecklistHtml(m([S("<img src=x>", "done"), S("b", "odd"), S("c", "failed")]));
    assert.ok(!h.includes("<img") && h.includes("&lt;img"));
    assert.match(h, /data-status="pending"/);
    assert.match(h, /data-status="failed"/);
  });

  test("a status change keeps the reply's signature (patched in place), an added step does not", () => {
    const sig = (steps, live) => stepCardSig(`x${stepChecklistHtml(m(steps, live))}y`);
    const a = sig([S("a", "done"), S("b", "pending"), S("c", "pending")]);
    assert.equal(a, sig([S("a", "done"), S("b", "done"), S("c", "failed")], false));
    assert.notEqual(a, sig([S("a"), S("b"), S("c"), S("d")]));
  });
});

describe("real headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo;
  let page;
  let st;
  let tid;
  let q;
  const set = (steps, live = true) => st.updateMessageMeta(tid, q.id, { stepChecklist: { live, steps } });
  const rows = () => page.evaluate(`[...document.querySelectorAll("#chatList .step-card .sc-row")].map((r) => [r.querySelector(".sc-title").textContent, r.dataset.status])`);

  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
    st = demo.app.store;
    tid = st.addThread({ projectId: demo.projectId, title: "Steps" }).id;
    st.addMessage(tid, { role: "user", text: "Do it all" });
    q = st.addMessage(tid, { role: "queen", text: "On it.", meta: { providerId: "fable" } });
    st.addMessage(tid, { role: "queen", text: "Simple answer." });
    set([S("Find it", "done"), S("Fix it", "in_progress"), S("Test it", "pending"), S("Ship it", "pending")]);
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
    await page.openThread(tid);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("one compact dark rounded card inside the reply, one icon per row, only the running ring spins", async () => {
    assert.deepEqual(await rows(), [["Find it", "done"], ["Fix it", "in_progress"], ["Test it", "pending"], ["Ship it", "pending"]]);
    const g = await page.evaluate(`(() => {
      const c = document.querySelectorAll(".step-card"); const e = c[0]; const s = getComputedStyle(e);
      const r = e.getBoundingClientRect(); const l = document.getElementById("chatList").getBoundingClientRect(); const rr = [...e.querySelectorAll(".sc-row")];
      return { n: c.length, inReply: !!e.closest(".msg.queen"), bg: s.backgroundColor, rad: parseFloat(s.borderTopLeftRadius), inside: r.left >= l.left && r.right <= l.right, over: e.scrollWidth - e.clientWidth,
        rowH: rr.map((x) => x.getBoundingClientRect().height), icons: rr.every((x) => x.querySelector(".sc-ico svg").getBoundingClientRect().width > 8),
        spin: rr.map((x) => getComputedStyle(x.querySelector("svg")).animationName !== "none"), colors: rr.map((x) => getComputedStyle(x.querySelector(".sc-ico")).color) };
    })()`);
    assert.equal(g.n, 1, "the simple answer has none");
    assert.equal(g.inReply, true);
    assert.match(g.bg, /rgba\(18, 22, 28, 0\.72\)/);
    assert.ok(g.rad >= 8 && g.inside && g.over <= 0 && g.icons, JSON.stringify(g));
    assert.ok(g.rowH.every((h) => h <= 34), `compact rows ${g.rowH}`);
    assert.deepEqual(g.spin, [false, true, false, false]);
    assert.equal(new Set(g.colors.slice(0, 3)).size, 3);
  });

  test("a live status change lands in place over SSE: the card is not re-drawn and the view does not move", async () => {
    await page.evaluate(`window.__card = document.querySelector(".step-card"); window.__ring = window.__card.querySelector('[data-status="in_progress"] svg'); window.__top = document.getElementById("chatScroll").scrollTop; true`);
    set([S("Find it", "done"), S("Fix it", "in_progress"), S("Test it", "in_progress"), S("Ship it", "pending")]);
    await page.waitFor(`document.querySelectorAll('.sc-row[data-status="in_progress"]').length === 2`);
    assert.equal(await page.evaluate(`window.__card.isConnected && window.__ring.isConnected`), true, "a running ring never restarts");
    set([S("Find it", "done"), S("Fix it", "failed"), S("Test it", "done"), S("Ship it", "skipped")], false);
    await page.waitFor(`!!document.querySelector('.sc-row[data-status="failed"]')`);
    assert.deepEqual((await rows()).map((r) => r[1]), ["done", "failed", "done", "skipped"]);
    assert.equal(await page.evaluate(`window.__card.isConnected && document.getElementById("chatScroll").scrollTop === window.__top && !window.__card.classList.contains("live")`), true);
  });

  test("still there after a reload; no page errors", async () => {
    await page.evaluate(`location.reload(); true`);
    await sleep(500);
    await page.openThread(tid);
    assert.deepEqual((await rows()).map((r) => r[1]), ["done", "failed", "done", "skipped"]);
    assert.deepEqual(page.errors, []);
  });
});
