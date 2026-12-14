// v1.2.28 Antigravity-style slim chat bubbles: a 100 % SYNTHETIC native Hivemind chat with "Worked for 34s ›" activity
// lines and slim worker run lines (.wcard), used by tests/v1228_slim_bubbles.test.mjs and for a full-window proof PNG:
//   node scripts/v1228_slim_bubbles_proof.mjs <out.png>
// Runs against a throwaway demo server in os.tmpdir() and a temp headless Chrome profile (never the real app data).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startDemo } from "./demo_server.mjs";
import { openCdpPage } from "./v1210_scrubber_proof.mjs";
import { rmDirRetry } from "./boot_probe.mjs";

const step = (kind, name, summary, status = "done") => ({ kind, name, summary, status });

/** Seeds one native chat: 2 Queen Bee replies with activity steps, 2 finished worker runs and 1 live (working) bee. */
export function seedSlimBubbles(store, projectId) {
  const t = store.addThread({ projectId, title: "Slim activity bubbles" });
  const now = Date.now();
  const ago = (s) => now - s * 1000;
  store.addMessage(t.id, { role: "user", text: "Harden the session refresh path and add clock-skew tests, then summarize." });
  store.addMessage(t.id, { role: "queen", text: "I split this into two bees: one patches `SessionVerify.ts`, one extends the session tests.", meta: { providerId: "fable", durationMs: 34_000, steps: [
    step("read", "Read", "src/auth/SessionVerify.ts"), step("search", "Search", "refreshToken("), step("thinking", "Thinking", "Plan the split between patch and tests"),
    step("command", "Shell", "npm test -- auth"), step("agent", "Dispatch", "Fix bee 1 on Codex CLI"),
  ] } });
  store.upsertWorker({ id: "w_slim_fix", name: "Fix bee 1", threadId: t.id, role: "worker", providerId: "codex", effort: "high", task: "Patch SessionVerify.ts to verify the session before refresh", status: "done", startedAt: ago(420), endedAt: ago(165) });
  store.addMessage(t.id, { role: "worker", text: "Patched `SessionVerify.ts`: the session is now verified before any token refresh.\n```diff\n- oldTokenCheck()\n+ verifySession()\n```", meta: { workerId: "w_slim_fix", providerId: "codex", ok: true }, usage: { inputTokens: 18_400, outputTokens: 2_150, costUsd: 0.21 } });
  store.upsertWorker({ id: "w_slim_tests", name: "Test bee 2", threadId: t.id, role: "worker", providerId: "claude", effort: "medium", task: "Extend the session tests with clock-skew cases", status: "done", startedAt: ago(400), endedAt: ago(250) });
  store.addMessage(t.id, { role: "worker", text: "Added 6 clock-skew cases to `session.test.ts`; all 14 tests pass.", meta: { workerId: "w_slim_tests", providerId: "claude", ok: true }, usage: { inputTokens: 9_800, outputTokens: 1_240, costUsd: 0.09 } });
  store.addMessage(t.id, { role: "queen", text: "Both bees finished. The refresh path now verifies the session first, and the suite covers clock skew.", meta: { providerId: "fable", durationMs: 72_000, steps: [
    step("read", "Read", "src/auth/SessionVerify.ts"), step("edit", "Edit", "tests/session.test.ts"), step("command", "Shell", "npm test"), step("tool", "Review", "Council: 3 approve"),
  ] } });
  store.upsertWorker({ id: "w_slim_live", name: "Docs bee 3", threadId: t.id, role: "worker", providerId: "gemini", effort: "low", task: "Write the refresh-flow notes for the README", status: "working", startedAt: ago(48) });
  return t.id;
}

/** Spins up the isolated demo + headless Chrome on the seeded chat. Returns { demo, page, tid, close }. */
export async function openSlimBubbles({ width = 1440, height = 900 } = {}) {
  const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
  const tid = seedSlimBubbles(demo.app.store, demo.projectId);
  let page;
  try {
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width, height });
    await page.openThread(tid);
    await page.waitFor(`document.querySelectorAll("#chatList .wcard").length >= 3 && document.querySelectorAll("#chatList .msg-steps").length >= 2`);
  } catch (e) { await page?.close(); await demo.close().catch(() => {}); await rmDirRetry(demo.dataDir); throw e; }
  const close = async () => { const removed = await page.close(); try { await demo.close(); } catch { /* closed */ } await rmDirRetry(demo.dataDir); return removed; };
  return { demo, page, tid, close };
}

/** Center of the n-th element matching sel inside #chatList (for real pointer clicks). */
export const centerJs = (sel, n = 0) => `(() => { const el = document.querySelectorAll("#chatList ${sel}")[${Number(n)}]; if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + Math.min(r.width / 2, 60)), y: Math.round(r.top + r.height / 2) }; })()`;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const out = process.argv[2]; if (!out) { console.error("usage: node scripts/v1228_slim_bubbles_proof.mjs <out.png>"); process.exit(2); }
  const { page, close } = await openSlimBubbles();
  try {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // collapse Fix bee 1, keep Test bee 2 open; open the 2nd "Worked for" line, keep the 1st collapsed
    let c = await page.evaluate(centerJs(".wcard-h", 0)); await page.click(c.x, c.y); await sleep(250);
    c = await page.evaluate(centerJs(".msg-steps > summary", 1)); await page.click(c.x, c.y); await sleep(250);
    await page.evaluate(`(() => { const s = document.getElementById("chatScroll"); s.scrollTop = 0; return true; })()`);
    await page.hoverAt(5, 5); await sleep(400);
    const st = await page.evaluate(`(() => ({ cards: [...document.querySelectorAll("#chatList .wcard")].map((w) => (w.classList.contains("collapsed") ? "collapsed" : "open")), steps: [...document.querySelectorAll("#chatList .msg-steps")].map((d) => (d.open ? "open" : "collapsed")) }))()`);
    console.log(JSON.stringify(st));
    console.log(JSON.stringify(await page.evaluate(`(() => { const px = (e) => Math.round(e.getBoundingClientRect().height * 10) / 10; const c = document.querySelector("#chatList .wcard.collapsed"); const o = document.querySelector("#chatList .wcard:not(.collapsed)"); const sc = document.querySelector("#chatList .msg-steps:not([open]) > summary"); const so = document.querySelector("#chatList .msg-steps[open]");
      const cs = getComputedStyle(c); return { wcardCollapsedH: px(c), wcardBorderTop: cs.borderTopWidth, wcardBg: cs.backgroundColor, wcardOpenHeadH: px(o.querySelector(".wcard-h")), wcardBodyBorderLeft: getComputedStyle(o.querySelector(".wcard-b")).borderLeftWidth,
        stepsSummaryH: px(sc), stepsCaret: getComputedStyle(sc.querySelector(".ms-caret"), "::before").content, stepsOpenBorderTop: getComputedStyle(so).borderTopWidth, stepsListBorderLeft: getComputedStyle(so.querySelector(".ms-list")).borderLeftWidth,
        chatOverflowX: document.getElementById("chatScroll").scrollWidth - document.getElementById("chatScroll").clientWidth }; })()`)));
    console.log(await page.screenshot(out));
  } finally { await close(); }
}
