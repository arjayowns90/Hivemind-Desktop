// v1.2.29 Model Plan / Subscription Tier hover tooltips.
//  (a) Claude credentials -> "Claude Max (20×)" & co.; fake access / refresh tokens never reach any payload
//  (b) Codex session JSONL tail parser -> "ChatGPT Plus" / "ChatGPT Pro"; missing / corrupt / giant files are safe
//  (c) Local, BYOK and defaults; settings.planLabels validation (<= 40 chars, control chars, __proto__)
//  (d) real server: /api/providers exposes { plan }, PATCH /api/settings planLabels (400 on junk), zero token leaks
//  (e) headless Chrome: hover Weekly + 5-hour quota bars (Expanded + Minimal) and Model cards -> "Plan: …" row, no overflow
// Every test uses throwaway temp folders (never the real app data, ~/.claude, ~/.codex or ~/.gemini). The UI proof
// screenshot goes to $HMD_PROOF_DIR (or the temp folder) and never into the repository.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../server/index.mjs";
import { StateStore } from "../server/state_store.mjs";
import {
  formatClaudePlan, formatCodexPlan, readClaudePlanFields, readCodexPlanType, normalizePlanLabels, detectProviderPlans, defaultPlanLabel, PLAN_LABEL_MAX,
} from "../server/plan_detect.mjs";
import { normalizePlanLabels as storeNormalize } from "../server/plan_detect.mjs";
import { planTipText } from "../web/usage_chart.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAKE_ACCESS = "sk-ant-oat01-FAKEACCESSTOKEN-do-not-leak-1234567890";
const FAKE_REFRESH = "sk-ant-ort01-FAKEREFRESHTOKEN-do-not-leak-0987654321";
const mkRoot = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `hmd-plan-${n}-`));

function writeCreds(dir, oauth) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ".credentials.json");
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_ACCESS, refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 3600e3, scopes: ["user:inference"], ...oauth } }));
  return file;
}
function writeSession(sessionsDir, day, name, lines, mtime = null) {
  const dir = path.join(sessionsDir, ...day.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}
const rlLine = (plan) => ({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 12 }, secondary: { used_percent: 30 }, plan_type: plan } } });
const noLeak = (obj, what = "payload") => {
  const s = typeof obj === "string" ? obj : JSON.stringify(obj);
  for (const t of [FAKE_ACCESS, FAKE_REFRESH, "FAKEACCESSTOKEN", "FAKEREFRESHTOKEN", "accessToken", "refreshToken"]) assert.ok(!s.includes(t), `${what} leaks ${t}`);
};

// ---------------------------------------------------------------------------------------------------- (a) Claude

describe("plan detect: Claude credentials", () => {
  test("formatClaudePlan: Max 20× / 5×, Pro, Team, clean title-case fallback, never raw internal strings", () => {
    assert.equal(formatClaudePlan("max", "default_claude_max_20x"), "Claude Max (20×)");
    assert.equal(formatClaudePlan("max", "default_claude_max_5x"), "Claude Max (5×)");
    assert.equal(formatClaudePlan("pro", "default_claude_pro"), "Claude Pro");
    assert.equal(formatClaudePlan("pro", null), "Claude Pro");
    assert.equal(formatClaudePlan("max", null), "Claude Max");
    assert.equal(formatClaudePlan(null, "default_claude_max_20x"), "Claude Max (20×)", "tier alone still names Max");
    assert.equal(formatClaudePlan("team", "default_raven"), "Claude Team");
    assert.equal(formatClaudePlan("enterprise", ""), "Claude Enterprise");
    assert.equal(formatClaudePlan("some_new_plan", "x"), "Claude Some New Plan");
    for (const junk of ["<script>", "a".repeat(80), "", null, 42, { x: 1 }, "max\nevil"]) assert.equal(formatClaudePlan(junk, null), null, String(junk));
  });

  test("readClaudePlanFields + detectProviderPlans: only the two plan fields, fake tokens never appear anywhere", () => {
    const root = mkRoot("claude");
    try {
      const creds = writeCreds(path.join(root, ".claude"), { subscriptionType: "max", rateLimitTier: "default_claude_max_20x" });
      const fields = readClaudePlanFields(creds);
      assert.deepEqual(fields, { subscriptionType: "max", rateLimitTier: "default_claude_max_20x" });
      noLeak(fields, "readClaudePlanFields");
      const plans = detectProviderPlans({ claudeCredsPath: creds, codexSessionsDir: path.join(root, "none") });
      assert.deepEqual(plans.claude, { label: "Claude Max (20×)", source: "detected" });
      assert.deepEqual(plans.fable, { label: "Claude Max (20×)", source: "detected" });
      noLeak(plans, "detectProviderPlans");
      noLeak(Object.keys(plans).join(","), "plan keys");
      // 5× and Pro
      writeCreds(path.join(root, ".claude"), { subscriptionType: "max", rateLimitTier: "default_claude_max_5x" });
      assert.equal(detectProviderPlans({ claudeCredsPath: creds, providers: ["claude"] }).claude.label, "Claude Max (5×)");
      writeCreds(path.join(root, ".claude"), { subscriptionType: "pro", rateLimitTier: "default_claude_pro" });
      assert.equal(detectProviderPlans({ claudeCredsPath: creds, providers: ["claude"] }).claude.label, "Claude Pro");
      // tokens only (no plan fields), corrupt JSON that quotes a token, missing file, a folder: safe default, no throw, no leak
      writeCreds(path.join(root, ".claude"), {});
      assert.equal(readClaudePlanFields(creds), null);
      assert.deepEqual(detectProviderPlans({ claudeCredsPath: creds, providers: ["claude"] }).claude, { label: "Claude Account", source: "default" });
      fs.writeFileSync(creds, `{"claudeAiOauth":{"accessToken":"${FAKE_ACCESS}", BROKEN`);
      const broken = detectProviderPlans({ claudeCredsPath: creds, providers: ["claude", "fable"] });
      assert.equal(broken.claude.source, "default");
      noLeak(broken, "corrupt-file result");
      assert.equal(readClaudePlanFields(path.join(root, "missing.json")), null);
      assert.equal(readClaudePlanFields(root), null, "a folder is ignored");
      assert.equal(readClaudePlanFields(null), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------------- (b) Codex

describe("plan detect: Codex session JSONL tail parser", () => {
  test("plus / pro / team / enterprise / free labels; newest file wins; missing & corrupt -> safe fallback", () => {
    assert.equal(formatCodexPlan("plus"), "ChatGPT Plus"); assert.equal(formatCodexPlan("pro"), "ChatGPT Pro");
    assert.equal(formatCodexPlan("team"), "ChatGPT Team"); assert.equal(formatCodexPlan("enterprise"), "ChatGPT Enterprise");
    assert.equal(formatCodexPlan("free"), "ChatGPT Free"); assert.equal(formatCodexPlan("PLUS"), "ChatGPT Plus");
    for (const junk of [null, "", "<b>", 7, "a".repeat(50)]) assert.equal(formatCodexPlan(junk), null);
    const root = mkRoot("codex");
    try {
      const sess = path.join(root, "sessions");
      const t0 = Date.now() - 3 * 86400e3;
      writeSession(sess, "2026/12/11", "rollout-old.jsonl", [rlLine("plus")], t0);
      assert.equal(readCodexPlanType(sess), "plus");
      assert.deepEqual(detectProviderPlans({ claudeCredsPath: null, codexSessionsDir: sess, providers: ["codex"] }).codex, { label: "ChatGPT Plus", source: "detected" });
      // a newer day folder with a "pro" entry (last rate_limits line wins inside a file)
      writeSession(sess, "2026/12/14", "rollout-new.jsonl", [{ type: "session_meta", payload: { cwd: "x" } }, rlLine("plus"), "not json at all", rlLine("pro"), { type: "event_msg", payload: { type: "agent_message", message: "hi" } }]);
      assert.equal(detectProviderPlans({ claudeCredsPath: null, codexSessionsDir: sess, providers: ["codex"] }).codex.label, "ChatGPT Pro");
      // a giant rollout (8 MB of filler) is tail-read: instant, still finds the newest plan_type
      const filler = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(900) } });
      const big = path.join(sess, "2026", "12", "15"); fs.mkdirSync(big, { recursive: true });
      const fd = fs.openSync(path.join(big, "rollout-big.jsonl"), "w");
      fs.writeSync(fd, JSON.stringify(rlLine("team")) + "\n");
      for (let i = 0; i < 9000; i++) fs.writeSync(fd, filler + "\n");
      fs.writeSync(fd, JSON.stringify(rlLine("enterprise")) + "\n");
      fs.closeSync(fd);
      const t1 = performance.now();
      assert.equal(readCodexPlanType(sess), "enterprise");
      assert.ok(performance.now() - t1 < 500, "bounded tail read stays fast");
      // missing folder, a corrupt-only file, a plan_type with junk -> safe fallback
      assert.equal(readCodexPlanType(path.join(root, "nope")), null);
      assert.deepEqual(detectProviderPlans({ claudeCredsPath: null, codexSessionsDir: path.join(root, "nope"), providers: ["codex"] }).codex, { label: "ChatGPT Account", source: "default" });
      const bad = path.join(root, "bad");
      writeSession(bad, "2026/12/14", "r.jsonl", ['{"payload":{"rate_limits":{"plan_type":"pro"', '{"payload":{"rate_limits":{"plan_type":"<img src=x>"}}}', "\u0000\u0001garbage"]);
      assert.equal(readCodexPlanType(bad), null);
      assert.equal(readCodexPlanType(null), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------------- (c) defaults + overrides

describe("plan detect: Local, BYOK, defaults & settings.planLabels", () => {
  test("Local (Free), API Key (Pay-as-you-go) / API Key, honest defaults", () => {
    const p = detectProviderPlans({ claudeCredsPath: null, codexSessionsDir: null, keys: { aider: true } });
    assert.equal(p.ollama.label, "Local (Free)"); assert.equal(p.lmstudio.label, "Local (Free)");
    assert.deepEqual(p.aider, { label: "API Key (Pay-as-you-go)", source: "detected" });
    assert.deepEqual(p.opencode, { label: "API Key", source: "default" });
    assert.equal(p.gclaude.label, "Antigravity Subscription"); assert.equal(p.gemini.label, "Antigravity Subscription");
    assert.equal(p.copilot.label, "GitHub Copilot"); assert.equal(p.qwen.label, "Free / OAuth");
    // a discovered provider map: BYOK configured flag + an extra local endpoint
    const m = detectProviderPlans({ claudeCredsPath: null, codexSessionsDir: null, providers: { opencode: { id: "opencode", requiresApiKey: true, configured: true, needsApiKey: false }, local_9000: { id: "local_9000", tier: "local" } } });
    assert.equal(m.opencode.label, "API Key (Pay-as-you-go)"); assert.equal(m.local_9000.label, "Local (Free)");
    assert.equal(defaultPlanLabel("unknown_seat"), null);
  });

  test("planLabels: <= 40 chars, control chars stripped, unknown seats & __proto__ rejected, override wins", () => {
    assert.equal(PLAN_LABEL_MAX, 40);
    assert.deepEqual(normalizePlanLabels({ gemini: "  Google AI\u0007 Ultra\u202e ", copilot: "Copilot Pro", qwen: "" }), { gemini: "Google AI Ultra", copilot: "Copilot Pro" });
    assert.deepEqual(normalizePlanLabels({ gemini: "x".repeat(40) }), { gemini: "x".repeat(40) });
    assert.throws(() => normalizePlanLabels({ gemini: "x".repeat(41) }, { strict: true }), /40 characters/);
    assert.deepEqual(normalizePlanLabels({ gemini: "x".repeat(41) }), {}, "lenient load drops it");
    assert.throws(() => normalizePlanLabels(JSON.parse('{"__proto__":"Evil"}'), { strict: true }), /unknown seat '__proto__'/);
    assert.throws(() => normalizePlanLabels({ constructor: "x" }, { strict: true }), /unknown seat/);
    assert.throws(() => normalizePlanLabels({ gemini: 5 }, { strict: true }), /string/);
    assert.throws(() => normalizePlanLabels(["x"], { strict: true }), /object/);
    assert.throws(() => normalizePlanLabels("x", { strict: true }), /object/);
    assert.deepEqual(storeNormalize(null), {});
    assert.equal({}.polluted, undefined);
    const p = detectProviderPlans({ claudeCredsPath: null, codexSessionsDir: null, providers: ["gemini", "copilot", "claude"], overrides: { gemini: "Google AI Ultra", copilot: "Copilot Pro", claude: "My Team Plan" } });
    assert.deepEqual(p.gemini, { label: "Google AI Ultra", source: "override" });
    assert.deepEqual(p.copilot, { label: "Copilot Pro", source: "override" });
    assert.deepEqual(p.claude, { label: "My Team Plan", source: "override" });
    assert.equal(planTipText({ plan: { label: "Claude Max (20×)" } }), "Plan: Claude Max (20×)");
    assert.equal(planTipText({ usage: { plan: { label: "ChatGPT Pro" } } }), "Plan: ChatGPT Pro");
    assert.equal(planTipText({}), ""); assert.equal(planTipText(null), "");
  });
});

// ---------------------------------------------------------------------------------------------------- (d) real server

const TOKEN = "plan-tooltip-test-token";
const PROVIDERS = {
  claude: { id: "claude", label: "Claude CLI · Opus 5.5", tier: "flagship", available: true, defaultPrio: "burn", capabilities: ["code"] },
  fable: { id: "fable", label: "Queen Bee · Fable 5.2 High", tier: "flagship", available: true, queenOnly: true, defaultPrio: "burn", capabilities: ["queen"] },
  codex: { id: "codex", label: "Codex CLI · Astra 6.3", tier: "flagship", available: true, defaultPrio: "burn", capabilities: ["code"] },
  gemini: { id: "gemini", label: "Google Gemini · Neon 4 (agy)", tier: "flagship", available: true, defaultPrio: "save", capabilities: ["code"] },
  aider: { id: "aider", label: "Aider", tier: "mid", available: true, requiresApiKey: true, configured: true, needsApiKey: false, defaultPrio: "normal", capabilities: ["code"] },
  ollama: { id: "ollama", label: "Ollama (local)", tier: "local", available: true, defaultPrio: "burn", capabilities: ["code"] },
};

describe("plan detect: real server", () => {
  test("(d) /api/providers exposes plan per seat, planLabels PATCH validates, zero token leaks in HTTP + state.json", async () => {
    const root = mkRoot("server");
    const creds = writeCreds(path.join(root, "home", ".claude"), { subscriptionType: "max", rateLimitTier: "default_claude_max_20x" });
    const sess = path.join(root, "home", ".codex", "sessions");
    writeSession(sess, "2026/12/14", "rollout.jsonl", [rlLine("plus")]);
    const app = await startServer({
      port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: path.join(root, "home"), accessToken: TOKEN,
      startScheduler: false, liveSyncOptions: false,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
      planPaths: { claudeCredsPath: creds, codexSessionsDir: sess },
      discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS }),
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    });
    const H = { "content-type": "application/json", "x-hivemind-token": TOKEN };
    const call = async (method, url, body) => {
      const res = await fetch(app.url + url, { method, headers: H, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)) });
      const text = await res.text();
      return { status: res.status, text, data: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };
    try {
      let r = await call("GET", "/api/providers");
      assert.equal(r.status, 200);
      noLeak(r.text, "/api/providers");
      const by = Object.fromEntries(r.data.providers.map((p) => [p.id, p]));
      assert.deepEqual([by.claude.plan.label, by.claude.plan.source], ["Claude Max (20×)", "detected"]);
      assert.equal(by.fable.plan.label, "Claude Max (20×)");
      assert.equal(by.codex.plan.label, "ChatGPT Plus");
      assert.equal(by.gemini.plan.label, "Antigravity Subscription");
      assert.equal(by.aider.plan.label, "API Key (Pay-as-you-go)");
      assert.equal(by.ollama.plan.label, "Local (Free)");
      // user override for Gemini (wins, keeps the auto value for the Settings placeholder)
      r = await call("PATCH", "/api/settings", { planLabels: { gemini: "Google AI Ultra", codex: "  ChatGPT\u0000 Pro " } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.data.planLabels, { gemini: "Google AI Ultra", codex: "ChatGPT Pro" });
      r = await call("GET", "/api/providers");
      const by2 = Object.fromEntries(r.data.providers.map((p) => [p.id, p]));
      assert.deepEqual(by2.gemini.plan, { label: "Google AI Ultra", source: "override", auto: "Antigravity Subscription" });
      assert.equal(by2.codex.plan.label, "ChatGPT Pro"); assert.equal(by2.codex.plan.auto, "ChatGPT Plus");
      // junk is refused with 400 and never touches persisted state
      const readPlanLabels = () => { const st = new StateStore({ dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json") }); try { return JSON.stringify(st.state.settings.planLabels); } finally { st.close(); } };
      const before = readPlanLabels();
      for (const bad of [{ planLabels: { gemini: "x".repeat(41) } }, { planLabels: { nope: "x" } }, { planLabels: ["x"] }, { planLabels: { gemini: 1 } }, '{"planLabels":{"__proto__":"x"}}']) {
        r = await call("PATCH", "/api/settings", bad);
        assert.equal(r.status, 400, JSON.stringify(bad));
      }
      assert.equal({}.polluted, undefined);
      assert.equal(readPlanLabels(), before);
      // clearing the overrides returns to auto
      r = await call("PATCH", "/api/settings", { planLabels: {} });
      assert.equal(r.status, 200);
      r = await call("GET", "/api/providers");
      assert.equal(r.data.providers.find((p) => p.id === "gemini").plan.source, "default");
      // nothing secret anywhere: /api/state, state.json, the data folder
      const st = await call("GET", "/api/state");
      noLeak(st.text, "/api/state");
      for (const f of fs.readdirSync(path.join(root, "state"))) { const fp = path.join(root, "state", f); if (fs.statSync(fp).isFile()) noLeak(fs.readFileSync(fp, "utf8"), f); }
    } finally { await app.close(); await rmDirRetry(root); }
  });
});

// ---------------------------------------------------------------------------------------------------- (e) headless Chrome UI

describe("plan tooltips UI (real headless Chrome)", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  test("(e) Weekly + 5-hour bars (Expanded + Minimal) and Model cards show the Plan row, zero overflow; 1440x900 proof", async () => {
    const seed = mkRoot("ui");
    const creds = writeCreds(path.join(seed, ".claude"), { subscriptionType: "max", rateLimitTier: "default_claude_max_20x" });
    const sess = path.join(seed, "sessions");
    writeSession(sess, "2026/12/14", "rollout.jsonl", [rlLine("pro")]);
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true, planPaths: { claudeCredsPath: creds, codexSessionsDir: sess } } });
    demo.app.store.updateSettings({ planLabels: { gemini: "Google AI Ultra" } });
    let page = null;
    try {
      // a Stop timer so the new Work Timers countdown shows in the proof
      const r = await fetch(`${demo.url}/api/work-timers`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, body: JSON.stringify({ stop: { targetAt: Date.now() + 2 * 3600e3 + 60e3, mode: "wind_down" } }) });
      assert.equal(r.status, 200);
      page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
      await page.waitFor(`document.readyState === "complete" && !!window.__hmd && !!document.querySelector('#wkChart .hb-row[data-pid="claude"]') && !!document.querySelector('#models .mcard[data-id="codex"]')`, 20000);
      await page.waitFor(`/^stop in /.test(document.getElementById("wtCountdown").textContent)`, 5000);
      const center = (sel) => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return r.width && r.height ? { x: Math.round(r.left + Math.min(r.width / 2, 60)), y: Math.round(r.top + r.height / 2) } : null; })()`);
      const away = async () => { await page.hoverAt(5, 895); await sleep(60); };
      const tipCheck = `(() => { const t = document.getElementById("uTip"); if (t.hidden) return { hidden: true }; const u = document.getElementById("usage").getBoundingClientRect(); const r = t.getBoundingClientRect(); const row = t.querySelector(".u-tip-plan");
        return { text: t.textContent, plan: row ? row.textContent : null, inside: r.left >= u.left - 1 && r.right <= u.right + 1 && r.top >= u.top - 1, rowFits: row ? row.scrollWidth <= row.clientWidth + 1 : false, docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }; })()`;
      const hoverUsage = async (sel, expectPlan) => {
        await away();
        const pt = await center(sel); assert.ok(pt, `visible: ${sel}`);
        await page.hoverAt(pt.x, pt.y);
        await page.waitFor(`!document.getElementById("uTip").hidden`, 3000);
        const t = await page.evaluate(tipCheck);
        assert.equal(t.plan, expectPlan, `${sel}: ${t.text}`);
        assert.ok(t.inside, `${sel}: tooltip stays inside the Live Usage panel`); assert.ok(t.rowFits, `${sel}: Plan row not clipped`); assert.equal(t.docOverflow, false);
        return t;
      };
      // Expanded view (default): Weekly + 5-hour bars
      assert.equal(await page.evaluate(`document.getElementById("usage").dataset.mode`), "expanded");
      const wk = await hoverUsage('#wkChart .hb-row[data-pid="claude"]', "Plan: Claude Max (20×)");
      assert.match(wk.text, /7d \d+%/);
      await hoverUsage('#fhChart .hb-row[data-pid="claude"]', "Plan: Claude Max (20×)");
      await hoverUsage('#wkChart .hb-row[data-pid="codex"]', "Plan: ChatGPT Pro");
      await hoverUsage('#wkChart .hb-row[data-pid="gemini"]', "Plan: Google AI Ultra");
      // Model card hover tooltip (global #tooltip) carries the Plan too, without growing the slim card
      const cardH = await page.evaluate(`document.querySelector('#models .mcard[data-id="codex"]').getBoundingClientRect().height`);
      for (const [id, plan] of [["claude", "Plan: Claude Max (20×)"], ["codex", "Plan: ChatGPT Pro"], ["gemini", "Plan: Google AI Ultra"]]) {
        await away();
        // v1.2.30: the #n badge shows in both the card and the (auto density) chip form
        const pt = await center(`#models .mcard[data-id="${id}"] .mc-head > .n`); assert.ok(pt, `card ${id} visible`);
        await page.hoverAt(pt.x, pt.y);
        await page.waitFor(`!document.getElementById("tooltip").hidden`, 3000);
        const tt = await page.evaluate(`(() => { const t = document.getElementById("tooltip"); const r = t.getBoundingClientRect(); return { text: t.textContent, inView: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }; })()`);
        assert.ok(tt.text.includes(plan), `card ${id}: ${tt.text}`);
        assert.ok(tt.inView, `card ${id}: tooltip inside the window`);
      }
      assert.equal(await page.evaluate(`document.querySelector('#models .mcard[data-id="codex"]').getBoundingClientRect().height`), cardH, "slim card height unchanged");
      // Minimal view: Weekly + 5-hour markers
      await away();
      await page.evaluate(`document.getElementById("uToggle").click(); true`);
      await page.waitFor(`document.getElementById("usage").dataset.mode === "minimal"`, 3000);
      await hoverUsage('#uTrackWk .u-marker[data-pid="claude"]', "Plan: Claude Max (20×)");
      await hoverUsage('#uTrackFh .u-marker[data-pid="codex"]', "Plan: ChatGPT Pro");
      // back to Expanded for the full-window proof: Weekly bar hover + the Work Timers countdown in one shot
      await away();
      await page.evaluate(`document.getElementById("uToggle").click(); true`);
      await page.waitFor(`document.getElementById("usage").dataset.mode === "expanded"`, 3000);
      await page.evaluate(`(() => { document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); return true; })()`);
      await hoverUsage('#wkChart .hb-row[data-pid="claude"]', "Plan: Claude Max (20×)");
      const timersVisible = await page.evaluate(`(() => { const r = document.getElementById("wtPill").getBoundingClientRect(); return r.width >= 24 && r.height >= 24 && r.top >= 0 && r.bottom <= innerHeight; })()`);
      assert.ok(timersVisible, "Work Timers ⏱ icon visible alongside the tooltip");
      const proofDir = process.env.HMD_PROOF_DIR || os.tmpdir();
      const proof = path.join(proofDir, "v1229_plan_tooltip_proof.png");
      await page.screenshot(proof);
      const png = fs.readFileSync(proof);
      assert.ok(png.length > 20_000);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900], "full-window 1440x900 PNG");
      console.log(`# (e) UI proof: ${proof}`);
      // nothing secret reached the page
      noLeak(await page.evaluate(`document.documentElement.outerHTML + JSON.stringify(localStorage)`), "page");
      assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), [], "no page errors");
    } finally {
      const removed = await page?.close();
      assert.notEqual(removed, false, "temp Chrome profile removed");
      try { await demo.close(); } catch { /* closed */ }
      await rmDirRetry(demo.dataDir);
      fs.rmSync(seed, { recursive: true, force: true });
    }
  });
});
