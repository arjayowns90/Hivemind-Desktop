// Start button (Protocol & Wave panel) while idle with an open planned.md wave: v2.3 WRK-12 whole-plan Start Work -
// one POST /api/planned/start-run posts the first wave prompt to the open thread, keeps the unsent composer draft,
// never sets Wind Down; with no open items it only shows the hint toast; while paused (Wind Down) it resumes to Normal
// and resumes the whole-plan run. Real headless Chrome against the demo server (fake Queen runner: no real model process).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { seedScrubberChats, openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START_RE = /^Start Work \(whole plan\): run /; // pass 1 of a wave (later auto passes say "continue")

describe("Start button while idle starts the next open planned wave", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; let ids; let plannedPath; let originalPlan;
  const protocolCalls = [];
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    ids = seedScrubberChats(demo.app.store, demo.projectId);
    // v1.2.30: a message sent into an imported chat forks it into a new native thread and the view follows the fork,
    // so these Start / Stop checks run on a native copy of the seeded (imported) chat
    ids.many = demo.app.store.forkImportedToNative(ids.many).id;
    for (const w of demo.app.store.state.workers) if (["working", "queued", "starting"].includes(w.status)) demo.app.store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    const orig = demo.app.store.setProtocol.bind(demo.app.store);
    demo.app.store.setProtocol = (p, ...rest) => { protocolCalls.push(p); return orig(p, ...rest); };
    plannedPath = demo.app.store.getProject(demo.projectId).plannedPath;
    originalPlan = fs.readFileSync(plannedPath, "utf8");
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1300, height: 800 });
    await page.openThread(ids.many); await sleep(400);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const startMsgs = (tid) => demo.app.store.getMessages(tid).filter((m) => m.role === "user" && START_RE.test(m.text));
  // the fake Queen ticks nothing, so the whole-plan run stops by itself after its zero-progress passes
  const waitPlanSettled = async () => { const t0 = Date.now(); while ((demo.app.store.getPlanRun(demo.projectId)?.active || demo.app.orchestrator.isThreadBusy(ids.many)) && Date.now() - t0 < 15000) await sleep(100); };
  const idle = () => page.waitFor(`document.querySelector("#btnStartPause .lbl").textContent === "Start"`, 4000);

  test("(a)+(b)+(e) idle + open wave: a double click sends exactly one start message, keeps the draft, never Wind Down", async () => {
    assert.equal(demo.app.store.getProtocol(), "normal");
    await idle();
    await page.waitFor(`(document.getElementById("btnStartPause").dataset.tip || "").startsWith("Start Work: run through every open wave in planned.md")`, 4000);
    assert.equal(startMsgs(ids.many).length, 0);
    await page.evaluate(`(() => { const c = document.getElementById("composer"); c.value = "my unsent draft"; c.dispatchEvent(new Event("input")); const b = document.getElementById("btnStartPause"); b.click(); b.click(); return true; })()`);
    await page.waitFor(`[...document.querySelectorAll("#chatList [data-mi]")].some((el) => el.textContent.includes("Start Work (whole plan)"))`, 5000);
    await sleep(800); // let the fake Queen answer and any late duplicate land
    const msgs = startMsgs(ids.many);
    assert.equal(msgs.length, 1, "double click sends once");
    assert.match(msgs[0].text, /^Start Work \(whole plan\): run wave \d+ of \d+ in planned\.md: Wave 4 — Auth & Sync \(/);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "my unsent draft", "composer draft kept");
    assert.equal(demo.app.store.getProtocol(), "normal");
    assert.ok(!protocolCalls.includes("wind_down"), `no Wind Down from an idle click (calls: ${protocolCalls.join(",")})`);
    await waitPlanSettled();
  });

  test("(c) idle + no open items: no message is sent and the hint toast shows", async () => {
    await idle();
    fs.writeFileSync(plannedPath, originalPlan.replace(/- \[ \]/g, "- [x]"));
    demo.app.broadcast("planned", {});
    await page.waitFor(`(document.getElementById("btnStartPause").dataset.tip || "").startsWith("Nothing is running")`, 4000);
    const before = demo.app.store.getMessages(ids.many).length;
    await page.evaluate(`document.getElementById("btnStartPause").click(); true`);
    await page.waitFor(`!document.getElementById("toast").hidden && document.getElementById("toast").textContent.startsWith("Nothing is running")`, 3000);
    await sleep(500);
    assert.equal(demo.app.store.getMessages(ids.many).length, before, "nothing sent");
    assert.equal(demo.app.store.getProtocol(), "normal");
    assert.ok(!protocolCalls.includes("wind_down"));
    fs.writeFileSync(plannedPath, originalPlan);
  });

  test("(d) paused (Wind Down) with an open wave: Start resumes to Normal and resumes the whole-plan run", async () => {
    fs.writeFileSync(plannedPath, originalPlan);
    demo.app.broadcast("planned", {});
    demo.app.store.setProtocol("wind_down");
    protocolCalls.length = 0;
    await idle();
    await page.waitFor(`(document.getElementById("btnStartPause").dataset.tip || "").startsWith("Resume (protocol Normal) · Start Work: run through every open wave")`, 4000);
    const before = startMsgs(ids.many).length;
    await page.evaluate(`document.getElementById("btnStartPause").click(); true`);
    const t0 = Date.now();
    while ((demo.app.store.getProtocol() !== "normal" || startMsgs(ids.many).length === before) && Date.now() - t0 < 5000) await sleep(50);
    assert.equal(demo.app.store.getProtocol(), "normal");
    assert.deepEqual(protocolCalls, ["normal"]);
    assert.equal(startMsgs(ids.many).length, before + 1, "resume restarts the whole-plan run from the next open wave");
    await waitPlanSettled();
  });

  test("(e) paused with no open wave: Start only resumes to Normal and sends nothing", async () => {
    fs.writeFileSync(plannedPath, originalPlan.replace(/- \[ \]/g, "- [x]"));
    demo.app.broadcast("planned", {});
    demo.app.store.setProtocol("wind_down");
    protocolCalls.length = 0;
    await idle();
    await page.waitFor(`(document.getElementById("btnStartPause").dataset.tip || "") === "Resume work (protocol Normal)"`, 4000);
    const before = demo.app.store.getMessages(ids.many).length;
    await page.evaluate(`document.getElementById("btnStartPause").click(); true`);
    const t0 = Date.now();
    while (demo.app.store.getProtocol() !== "normal" && Date.now() - t0 < 4000) await sleep(50);
    assert.equal(demo.app.store.getProtocol(), "normal");
    assert.deepEqual(protocolCalls, ["normal"]);
    assert.equal(demo.app.store.getMessages(ids.many).length, before, "resume sends no message");
    fs.writeFileSync(plannedPath, originalPlan);
  });
});
