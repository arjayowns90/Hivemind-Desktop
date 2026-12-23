// v2.4.1 regression suite (fully offline: fake runners, synthetic temp data dirs only):
//   1. agy reads `--input-format stream-json` (one NDJSON user event) and its prompt cap is no longer a 48 KB cliff.
//   2. A thread with a warm Deep Queen session stays on it instead of cold-switching to the Fast Coordinator; a new
//      thread starts on the Fast Coordinator and then resumes its OWN agy `--conversation` session.
//   3. buildQueenContext() keeps a 4 KB user checklist from 2 messages ago whole next to a 40 KB static frame, trimming
//      the thread index / skill summaries first when the byte cap is tight.
//   4. "Watch Agent": agent_browser_active is broadcast while a bee drives its background agent tab and cleared when its
//      token is revoked; the pill shows / hides per thread and only a click switches the Browser to that tab.
//   5. Browser UA strip + Google browser-nag CSS, and the Volume Mixer standalone icon + silent anchors (source wiring).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgyArgs, agyStdinLine, buildRunInvocation } from "../server/runners.mjs";
import { CLI_PROMPT_MAX_BYTES, cliPromptMaxBytes } from "../server/context_meter.mjs";
import { Orchestrator, buildQueenContext, preferWarmQueenTier, RECENT_TURNS_KEPT } from "../server/orchestrator.mjs";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState } from "../server/router.mjs";
import { createAgentBrowser, agentTabId } from "../server/agent_browser.mjs";
import { createWatchAgent, watchAgentHtml, watchAgentLabel, watchAgentHost } from "../web/watch_agent.js";

const ROOT = path.join(import.meta.dirname, "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v241-"));
const valueOf = (args, flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };

describe("v2.4.1 agy stream-json stdin (WRK-17)", () => {
  test("buildAgyArgs uses --input-format stream-json and the prompt rides as ONE NDJSON user event", () => {
    const a = buildAgyArgs({ model: "gemini-4-neon", effort: "medium", readOnly: true });
    assert.equal(valueOf(a, "--input-format"), "stream-json");
    assert.equal(valueOf(a, "--output-format"), "stream-json");
    assert.ok(!a.includes("text"), "the old --input-format text mode is gone");
    const prompt = `checklist:\n- "quoted" \\ backslash\n${"x".repeat(90 * 1024)}\nEND`;
    const line = agyStdinLine(prompt);
    assert.ok(line.endsWith("\n") && line.indexOf("\n") === line.length - 1, "exactly one line");
    assert.deepEqual(JSON.parse(line), { event: "user", message: { role: "user", content: prompt } });
    const inv = buildRunInvocation({ provider: { id: "gemini", runner: "agy", cli: "agy" }, fullPrompt: prompt, model: "gemini-4-neon", effort: "medium", readOnly: true });
    assert.equal(inv.stdinText, line, "a 90+ KB prompt is delivered whole");
    assert.equal(JSON.parse(inv.stdinText).message.content.length, prompt.length);
  });

  test("CLI_PROMPT_MAX_BYTES.agy >= 180 KB (256 KB): no more 48 KB cliff", () => {
    assert.ok(CLI_PROMPT_MAX_BYTES.agy >= 180 * 1024);
    assert.equal(CLI_PROMPT_MAX_BYTES.agy, 256 * 1024);
    assert.equal(cliPromptMaxBytes({ runner: "agy" }), 256 * 1024);
  });
});

describe("v2.4.1 warm Queen sessions stay continuous (WRK-17)", () => {
  const base = { fastProviderId: "gemini", fastRunner: "agy", deepProviderId: "fable", deepRunner: "claude" };
  const sessions = (map) => (runner) => map[runner] || null;
  test("preferWarmQueenTier: warm Deep Queen -> stay deep; new thread / warm coordinator / explicit deep -> unchanged", () => {
    const fast = { tier: "fast", reason: "routine turn" };
    const warmDeep = preferWarmQueenTier(fast, { ...base, lastQueenProviderId: "fable", sessionFor: sessions({ claude: "fable-sess-0001" }) });
    assert.equal(warmDeep.tier, "deep"); assert.match(warmDeep.reason, /warm Deep Queen session/); assert.equal(warmDeep.warmSession, true);
    assert.equal(preferWarmQueenTier(fast, { ...base, lastQueenProviderId: null, sessionFor: sessions({}) }), fast, "brand-new thread");
    assert.equal(preferWarmQueenTier(fast, { ...base, lastQueenProviderId: "gemini", sessionFor: sessions({ agy: "agy-conv-0001", claude: "fable-sess-0001" }) }), fast, "already warm on the coordinator");
    assert.equal(preferWarmQueenTier(fast, { ...base, lastQueenProviderId: "fable", sessionFor: sessions({}) }), fast, "deep seat has no stored session");
    assert.equal(preferWarmQueenTier(fast, { ...base, lastQueenProviderId: "fable", sessionFor: sessions({ claude: "s-1" }), directTurnsSinceQueen: true }), fast, "Direct turns break the warm session anyway");
    assert.equal(preferWarmQueenTier(fast, { ...base, fastProviderId: "fable", fastRunner: "claude", lastQueenProviderId: "fable", sessionFor: sessions({ claude: "s-1" }) }), fast, "same seat: nothing to switch");
    const deep = { tier: "deep", reason: "explicit /queen" };
    assert.equal(preferWarmQueenTier(deep, { ...base, lastQueenProviderId: "gemini", sessionFor: sessions({ agy: "a-1" }) }), deep);
  });

  test("orchestrator: a warm Deep Queen thread stays warm; a new thread runs + resumes its own agy Fast Coordinator session", async () => {
    const d = tmp();
    try {
      const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      store.updateSettings({ taskModels: { coordinator: { providerId: "gemini", model: "gemini-4-neon", effort: "medium" } } });
      const prov = {
        fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", available: true, model: "claude-fable-5-2" },
        gemini: { id: "gemini", runner: "agy", tier: "flagship", capabilities: ["code", "fix", "read_heavy"], quotaGroup: "gemini", available: true, model: "gemini-4-neon" },
      };
      const calls = [];
      const startRun = ({ provider, resume }) => {
        calls.push({ id: provider.id, resume: resume || null });
        const sessionId = provider.id === "fable" ? "fable-sess-0001" : "agy-conv-0001";
        return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\n- Done.", steps: [], providerId: provider.id, sessionId }) };
      };
      const orch = new Orchestrator({ store, runners: { startRun }, launchStaggerMs: 0,
        getRouterState: async () => buildRouterState({ providers: prov, priorities: store.state.priorities, order: ["fable", "gemini"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }) });
      const lastQueen = (id) => store.getMessages(id).filter((m) => m.role === "queen").at(-1);

      const warm = store.addThread({ title: "warm deep" });
      await orch.handleMessage(warm.id, "Design the architecture for the new sync service");
      assert.deepEqual(calls.at(-1), { id: "fable", resume: null }); assert.equal(lastQueen(warm.id).meta.queenTier, "deep");
      await orch.handleMessage(warm.id, "What's the status?");
      assert.deepEqual(calls.at(-1), { id: "fable", resume: "fable-sess-0001" }, "routine turn stays on the warm resumed Deep Queen session");
      assert.equal(lastQueen(warm.id).meta.queenTier, "deep"); assert.match(lastQueen(warm.id).meta.tierReason, /warm Deep Queen/);

      const fresh = store.addThread({ title: "fresh" });
      await orch.handleMessage(fresh.id, "What's the status?");
      assert.deepEqual(calls.at(-1), { id: "gemini", resume: null }, "a brand-new thread starts on the Fast Coordinator");
      assert.equal(lastQueen(fresh.id).meta.queenTier, "fast");
      await orch.handleMessage(fresh.id, "any update on the bees?");
      assert.deepEqual(calls.at(-1), { id: "gemini", resume: "agy-conv-0001" }, "the coordinator resumes its OWN agy --conversation");
      assert.equal(lastQueen(fresh.id).meta.queenTier, "fast");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("v2.4.1 buildQueenContext never drops recent turns for static boilerplate (WRK-17)", () => {
  const checklist = `## My checklist\n${Array.from({ length: 80 }, (_, i) => `- [ ] step ${i + 1}: verify part ${i + 1} of the rollout`).join("\n")}\nCHECKLIST-END`;
  const frameArgs = () => ({
    protocol: "normal",
    routerState: { protocol: "normal", order: [], providers: {} },
    extensions: Array.from({ length: 100 }, (_, i) => `- skill-${i}: ${"verbose skill summary text ".repeat(7)}`),
    threadIndex: ["## Thread index", ...Array.from({ length: 100 }, (_, i) => `- chat ${i}: ${"older chat title and summary ".repeat(7)}`)],
    messages: [
      ...Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "queen" : "user", text: `old turn ${i} ${"filler ".repeat(30)}` })),
      { role: "user", text: checklist },
      { role: "queen", text: "Got it, working through the checklist." },
      { role: "user", text: "Please continue with step 3." },
    ],
  });
  test("fixture: ~40 KB static frame and a ~4 KB checklist", () => {
    const a = frameArgs();
    const staticBytes = Buffer.byteLength([...a.extensions, ...a.threadIndex].join("\n"), "utf8");
    assert.ok(staticBytes >= 38 * 1024 && staticBytes <= 46 * 1024, `static frame ${staticBytes}`);
    assert.ok(Buffer.byteLength(checklist) >= 3.5 * 1024 && Buffer.byteLength(checklist) <= 5 * 1024, `checklist ${Buffer.byteLength(checklist)}`);
    assert.ok(RECENT_TURNS_KEPT >= 3);
  });
  test("agy cap: the whole checklist from 2 messages ago is preserved", () => {
    const ctx = buildQueenContext({ ...frameArgs(), maxPromptBytes: cliPromptMaxBytes({ runner: "agy" }), tailBytes: 512 });
    assert.ok(ctx.includes(checklist), "checklist preserved 100%");
    assert.ok(ctx.includes("Please continue with step 3."));
    assert.ok(ctx.includes("chat 99:"), "no trimming needed under the 256 KB cap");
  });
  test("tight cap: thread index and skill summaries are trimmed first, the checklist survives whole", () => {
    const cap = 32 * 1024;
    const ctx = buildQueenContext({ ...frameArgs(), maxPromptBytes: cap, tailBytes: 512 });
    assert.ok(ctx.includes(checklist), "checklist preserved 100% even under a tight cap");
    assert.ok(ctx.includes("Got it, working through the checklist.") && ctx.includes("Please continue with step 3."));
    assert.match(ctx, /Thread index left out to fit/);
    assert.match(ctx, /100 skill \/ rule summaries left out to fit/);
    assert.ok(!ctx.includes("chat 99:") && !ctx.includes("skill-99:"));
    assert.ok(Buffer.byteLength(ctx, "utf8") + 512 <= cap, `prompt ${Buffer.byteLength(ctx, "utf8")} fits the cap`);
  });
});

describe("v2.4.1 Watch Agent (BRW-05)", () => {
  test("server: agent_browser_active is broadcast when a bee's request runs and cleared when its token is revoked", async () => {
    const events = []; let host = null;
    const ab = createAgentBrowser({ hostConnected: () => true, broadcast: (type, data) => events.push({ type, data }),
      send: (type, payload) => { host = payload; } });
    const t = ab.mintToken({ scope: "thread:th1", threadId: "th1", label: "Claude bee" });
    ab.approveOrigin(t.scope, "https://www.google.com");
    const running = ab.runAction(ab.authenticate(t.token), { action: "navigate", url: "https://www.google.com/search?q=hive" });
    const start = events.find((e) => e.type === "agent_browser_active");
    assert.deepEqual(start.data, { active: true, tabId: agentTabId("thread:th1"), url: "https://www.google.com/search?q=hive", action: "navigate", threadId: "th1", label: "Claude bee" });
    assert.ok(host?.requestId && host.background === true, "the request still runs in the background agent tab");
    ab.deliver({ requestId: host.requestId, ok: true, result: { url: "https://www.google.com/search?q=hive&hl=en" } });
    await running;
    assert.equal(ab.listActive().length, 1);
    assert.equal(ab.listActive()[0].url, "https://www.google.com/search?q=hive&hl=en", "the reached page updates the pill");
    t.revoke();
    const end = events.filter((e) => e.type === "agent_browser_active").at(-1);
    assert.deepEqual(end.data, { active: false, tabId: agentTabId("thread:th1"), threadId: "th1" });
    assert.equal(ab.listActive().length, 0);
    ab.close();
  });

  test("pill state: shows for its own thread, hides on finish / tab close / other threads", () => {
    const w = createWatchAgent();
    assert.equal(w.current("th1"), null);
    assert.equal(w.apply({ active: true, tabId: "user-tab", url: "https://x.test" }), false, "never tracks non-agent tabs");
    assert.equal(w.apply({ active: true, tabId: "agent-abc123", url: "https://www.google.com/search?q=x", threadId: "th1", label: "Bee" }), true);
    assert.equal(w.current("th1").tabId, "agent-abc123");
    assert.equal(w.current("th2"), null, "another thread never shows this agent");
    assert.equal(watchAgentLabel(w.current("th1")), "👁 Watch Agent · google.com");
    assert.equal(watchAgentHost("about:blank"), "");
    assert.equal(w.apply({ active: true, tabId: "agent-abc123", url: "https://www.google.com/search?q=x", threadId: "th1", label: "Bee" }), false, "same page: no re-render");
    assert.equal(w.apply({ active: false, tabId: "agent-abc123", threadId: "th1" }), true);
    assert.equal(w.current("th1"), null, "hidden once the agent finishes");
    w.apply({ active: true, tabId: "agent-def456", url: "https://example.org/", threadId: "th1" });
    assert.equal(w.tabClosed("agent-def456"), true);
    assert.equal(w.current("th1"), null, "hidden once the tab closes");
    const html = watchAgentHtml({ tabId: "agent-abc123", url: "https://example.org/", label: "<b>x</b>" }, (s) => String(s).replace(/</g, "&lt;"));
    assert.match(html, /data-watch-agent="agent-abc123"/); assert.ok(!html.includes("<b>"), "escaped");
  });

  test("wiring: pill above #composerBox, event only renders, click switches the Browser to the agent tab", () => {
    const html = read("web", "index.html"); const app = read("web", "app.js"); const bp = read("web", "browser_panel.js"); const css = read("web", "styles.css");
    assert.ok(html.indexOf('id="watchAgentRow"') > 0 && html.indexOf('id="watchAgentRow"') < html.indexOf('id="composerBox"'));
    assert.match(app, /on\("agent_browser_active", \(d\) => \{ if \(S\.watchAgent\.apply\(d\)\) renderWatchAgent\(\); \}\)/);
    assert.match(app, /\$\("#watchAgentRow"\)\.addEventListener\("click", \(e\) => \{ const b = e\.target\.closest\("\[data-watch-agent\]"\); if \(b\) watchAgentTab\(b\.dataset\.watchAgent\); \}\)/);
    const fn = app.slice(app.indexOf("function watchAgentTab("), app.indexOf("/** v2.3 (BRW-03): run an agent request"));
    assert.match(fn, /redockBrowserForMain\(\)/); assert.match(fn, /else if \(!dock\.isVisible\("browser"\)\) setTab\("browser"\);/); assert.match(fn, /browserPanel\.showAgentTab\(tabId\)/);
    const handle = bp.slice(bp.indexOf("async function handleAgentRequest("), bp.indexOf("/** A link from outside the browser"));
    assert.doesNotMatch(handle, /activateTab\(|showAgentTab\(/, "agents never hijack the tab in front");
    assert.match(bp, /showAgentTab\(tabId\) \{[\s\S]{0,200}activateTab\(id, \{ focusPage: false \}\);/);
    assert.match(bp, /if \(T\.isAgentTabId\(id\)\) onAgentTabClosed\?\.\(id\);/);
    assert.doesNotMatch(/\.watch-agent-row \{[^}]*\}/.exec(css)[0], /position:\s*(absolute|fixed)/);
    assert.match(/\.watch-agent-btn \{[^}]*\}/.exec(css)[0], /transition: none/);
    assert.match(read("server", "index.mjs"), /agentBrowser\.listActive\(\)\) res\.write\(sseFrame\("agent_browser_active", live\)\)/);
  });
});

describe("v2.4.1 Browser UA + Volume Mixer wiring (BRW-06, AUD-07)", () => {
  test("native Browser tabs / popups strip the Edge UA token; Google's browser-download callout is hidden on Google only", () => {
    const nb = read("src-tauri", "src", "native_browser.rs");
    assert.match(nb, /pub\(crate\) fn strip_edge_ua_token\(ua: &str\) -> String/);
    assert.match(nb, /settings2\.UserAgent\(&mut raw\)/); assert.match(nb, /settings2\.SetUserAgent\(/);
    assert.match(nb, /pub fn seed_clean_user_agent\(main: &tauri::WebviewWindow\)/); assert.doesNotMatch(nb, /ua_known_before/, "v2.6.1: known before the first tab, so no reload");
    assert.match(nb, /apply_clean_user_agent\(&core\);\n\s+apply_tracking_level_core\(&core, level\);/);
    assert.ok((nb.match(/\.user_agent\(ua\)/g) || []).length >= 2);
    assert.ok(nb.includes(`iframe[name="callout"][src*="ogs.google.com/widget/callout"], div[aria-label*="Choose Chrome"], div[data-promo-id*="chrome"] { display: none !important; }`));
    assert.ok(nb.includes(String.raw`if (/(^|\.)google\.[a-z.]+$/i.test(location.hostname)) {`));
  });
  test("Volume Mixer: standalone .ico, IAudioSessionEvents re-brand, two never-started silent anchors", () => {
    const rs = read("src-tauri", "src", "audio_branding.rs");
    assert.match(rs, /include_bytes!\("\.\.\/icons\/icon\.ico"\)/); assert.match(rs, /"hivemind-mixer\.ico"/);
    assert.match(rs, /#\[implement\(IAudioSessionEvents\)\]/);
    assert.match(rs, /fn OnDisplayNameChanged\([^)]*\) -> WinResult<\(\)> \{\s*let _ = self\.tx\.send\(Msg::Rebrand\(/);
    assert.match(rs, /\.Initialize\(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, format, Some\(&guid\)\)/);
    assert.match(rs, /CoTaskMemFree\(Some\(format as \*const _\)\)/);
    assert.doesNotMatch(rs, /\.Start\(\)/, "anchors are never started");
    const imp = rs.slice(rs.indexOf("mod imp {"), rs.indexOf("#[cfg(test)]\n    mod tests"));
    assert.doesNotMatch(imp, /Command::new|\.unwrap\(\)|\.expect\(|thread::sleep|recv_timeout/);
  });
});
