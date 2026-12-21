// Mechanism: Data & Isolation — Browser Import / Vault flat POST contract, origin-verified autofill, fail-closed private
// browsing, ONE unified native browser engine and token-scoped / approval-gated agent browsing
// (docs/DESIGN_RULES.md BRW-01..04).
import { stripJsComments, verdict, blockAfter } from "./_scan.mjs";

export const guardMeta = {
  id: "browser_privacy",
  mechanism: "Data & Isolation",
  rules: [
    "browser_privacy:flat-post-and-origin-check",
    "browser_privacy:private-tabs-fail-closed",
    "browser_privacy:single-browser-engine",
    "browser_privacy:agent-browser-gated",
  ],
};

/** Body of `function <name>(` (JS) or `fn <name>(` (Rust) up to its matching brace, or "". */
const fnBody = (src, re) => { const m = re.exec(src); return m ? blockAfter(src, m.index + m[0].length) : ""; };

export async function run(ctx) {
  const out = [];
  const bp = ctx.text("web/browser_panel.js") || "";
  const bpCode = stripJsComments(bp);

  // BRW-01: no double-wrapped `{ method: "POST", body: ... }` calls to api() in Browser Import / Vault + origin check
  const brw1 = [];
  for (const rel of ["web/browser_import_panel.js", "web/browser_panel.js"]) {
    const src = stripJsComments(ctx.text(rel) || "");
    if (!src) { brw1.push(`${rel}: missing`); continue; }
    if (/\bapi\(\s*["'`]\/api\/browser-data\/[^"'`]+["'`]\s*,\s*\{\s*method\s*:\s*["']POST["']\s*,\s*body\s*:/.test(src)) {
      brw1.push(`${rel}: must pass flat JSON payload to api() (never double-wrapped { method: "POST", body: ... })`);
    }
  }
  if (!/tabs\.activeId !== targetTabId[\s\S]*curOrigin !== targetOrigin/.test(bp)) {
    brw1.push("web/browser_panel.js: autofillLoginById() must re-verify active tab id and origin after async secret reveal");
  }
  out.push(verdict("browser_privacy:flat-post-and-origin-check", brw1));

  // BRW-02: private tabs fail closed (loadFront) and agent browsing never touches a private tab (web + native)
  const brw2 = [];
  const loadFront = fnBody(bpCode, /async function loadFront\(/);
  if (!loadFront) brw2.push("web/browser_panel.js: loadFront() is missing");
  else {
    if (!/if \(usesNative\(\)\) return nativeLoad\(url\);/.test(loadFront)) brw2.push("web/browser_panel.js: loadFront() must load only through nativeLoad() on the native page");
    if (!/front\(\)\?\.private[\s\S]*return false;/.test(loadFront)) brw2.push("web/browser_panel.js: loadFront() must fail closed (return false) for a private tab without a native page");
    if (/pictureLoad|\/api\/browser\//.test(loadFront)) brw2.push("web/browser_panel.js: loadFront() must never fall back to another engine");
  }
  const agentReq = fnBody(bpCode, /async function handleAgentRequest\(/);
  if (!/req\?\.private === true\) throw/.test(agentReq) || !/T\.tabById\(tabs, tabId\)\?\.private\) throw/.test(agentReq)) {
    brw2.push("web/browser_panel.js: handleAgentRequest() must refuse private requests and private tabs");
  }
  const nb = ctx.rust("src-tauri/src/native_browser.rs") || "";
  if (!/fn agent_tab_allowed\([^)]*\)[^{]*\{[\s\S]{0,400}private tabs are never available to agents/.test(nb)) {
    brw2.push("src-tauri/src/native_browser.rs: agent_tab_allowed() must reject private tab ids");
  }
  out.push(verdict("browser_privacy:private-tabs-fail-closed", brw2));

  // BRW-03: ONE browser engine — no hidden Chrome launcher, no hidden-browser routes, no live-picture fallback
  const brw3 = [];
  const BANNED_ENGINE = [
    [/\bnode:child_process\b|\bchild_process\b/, "imports child_process"], [/(?<![.\w])(?:spawn(?:Hidden|Sync)?|exec(?:File|FileSync|Sync|Hidden|HiddenAsync)?|fork)\s*\(/, "starts a process"],
    [/--headless|--remote-debugging-port|DevTools listening/, "launches a headless / DevTools browser"], [/chrome\.exe|msedge\.exe|brave\.exe|CHROME_PATH/, "looks for a Chrome / Edge / Brave executable"],
    [/\bWebSocket\b/, "opens a DevTools WebSocket"], [/\bcreateBrowserEngine\b|\bfindSystemBrowser\b|\bstartScreencast\b|\bkillTreeAsync\b/, "keeps the hidden-engine API"],
  ];
  const engine = stripJsComments(ctx.text("server/browser_engine.mjs") || "");
  if (!engine) brw3.push("server/browser_engine.mjs: missing (keep the pure URL / prompt helpers)");
  for (const [re, why] of BANNED_ENGINE) if (re.test(engine)) brw3.push(`server/browser_engine.mjs: ${why} — it must stay a Chrome-free helper module`);
  for (const { rel, text } of ctx.list({ under: "server", ext: [".mjs", ".js", ".cjs"] })) {
    const code = stripJsComments(text);
    if (/--headless|--remote-debugging-port|\bcreateBrowserEngine\s*\(|Page\.startScreencast/.test(code)) brw3.push(`${rel}: spawns or drives a second hidden browser engine`);
  }
  const idx = stripJsComments(ctx.text("server/index.mjs") || "");
  if (/\bbrowserEngine\b/.test(idx)) brw3.push("server/index.mjs: must not keep a hidden browserEngine instance");
  if (/r === "(?:navigate|nav|input|viewport|stream|screenshot|close)"/.test(idx)) brw3.push("server/index.mjs: hidden-browser /api/browser/* routes must stay removed (favicon + agent-result only)");
  const browse = /const browseForAgent = async[\s\S]{0,1600}?\n {2}\};/.exec(idx)?.[0] || "";
  if (!/agentBrowser\.openAndSnapshot\(/.test(browse) || !/buildBrowserPromptBlock\(\{ url, error:/.test(browse)) {
    brw3.push("server/index.mjs: browseForAgent() must go through agentBrowser.openAndSnapshot() and return an honest error block");
  }
  if (/pictureLoad|EventSourceImpl|br-canvas|live picture|\/api\/browser\/(?:navigate|nav|input|viewport|stream|screenshot|close|status)\b/i.test(bpCode)) {
    brw3.push("web/browser_panel.js: no pictureLoad() / screencast canvas / live-picture fallback may come back");
  }
  if (!/HOST_ONLY_NOTICE = "The built-in Browser lives in the main Hivemind window"/.test(bpCode)) brw3.push("web/browser_panel.js: windows without the native page must show the honest host-only notice");
  if (/data-br="mode"|live picture/i.test(stripJsComments(ctx.text("web/browser_home.js") || ""))) brw3.push("web/browser_home.js: the live-picture mode toggle must stay removed");
  out.push(verdict("browser_privacy:single-browser-engine", brw3));

  // BRW-04: scoped per-run browser tokens + per-origin and sensitive-action approval gates + native allowlists
  const brw4 = [];
  const ab = stripJsComments(ctx.text("server/agent_browser.mjs") || "");
  if (!ab) brw4.push("server/agent_browser.mjs: missing");
  else {
    if (!/AGENT_BROWSER_SCOPED_PATHS = Object\.freeze\(\["\/api\/agent-browser\/action", "\/api\/agent-browser\/snapshot"\]\)/.test(ab)) brw4.push("server/agent_browser.mjs: scoped tokens must be limited to /api/agent-browser/action + /snapshot");
    if (!/randomBytes\(32\)/.test(ab)) brw4.push("server/agent_browser.mjs: browser tokens must be 32 random bytes");
    if (/HIVEMIND_ACCESS_TOKEN/.test(ab)) brw4.push("server/agent_browser.mjs: must never touch HIVEMIND_ACCESS_TOKEN (BG-02)");
    if (!/SENSITIVE_KINDS = Object\.freeze\(\["password", "download", "purchase"\]\)/.test(ab)) brw4.push("server/agent_browser.mjs: password / download / purchase must stay sensitive kinds");
    const runAction = fnBody(ab, /async function runAction\(/);
    if (!/action !== "wait" && !isOriginApproved\(scope, origin\)\)[\s\S]*?requestApproval\(\{[^}]*kind: "origin"/.test(runAction)) brw4.push("server/agent_browser.mjs: runAction() must ask a per-origin approval before acting on a new origin");
    if (!/sensitiveFromRequest\(action, args\)[\s\S]*?requestApproval\(/.test(runAction) || !/res\?\.needsApproval[\s\S]*?requestApproval\(/.test(runAction)) brw4.push("server/agent_browser.mjs: runAction() must always gate sensitive actions (pre-check + native needsApproval)");
  }
  if (!/isScopedBrowserPath\(p\) \? agentBrowser\.authenticate\(/.test(idx) || !/\(browserTok !== undefined && !agentRec\) \|\| \(isScopedBrowserPath\(p\) && !agentRec\)/.test(idx)) {
    brw4.push("server/index.mjs: browser tokens must be accepted ONLY on the scoped routes, and those routes ONLY with a live browser token");
  }
  const run = stripJsComments(ctx.text("server/runners.mjs") || "");
  if (!/\/\^HIVEMIND_BROWSER_\[A-Z_\]\+\$\//.test(run) || !/const finish = \(\{[^}]*\}\) => \{\s*cleanupPrompt\(\); browser\.revoke\(\);/.test(run)) brw4.push("server/runners.mjs: bee runs get only HIVEMIND_BROWSER_* env from mintRunBrowserEnv() and revoke it when they end");
  for (const cmd of ["browser_native_snapshot", "browser_native_agent_action"]) {
    const body = fnBody(nb, new RegExp(`pub async fn ${cmd}\\(`));
    if (!body || !/only_host\(&webview\)\?/.test(body)) brw4.push(`src-tauri/src/native_browser.rs: ${cmd} must start with only_host(&webview)?`);
  }
  const act = fnBody(nb, /pub async fn browser_native_agent_action\(/);
  if (!/validate_agent_tab_id\(/.test(act) || !/parse_agent_action\(/.test(act)) brw4.push("src-tauri/src/native_browser.rs: browser_native_agent_action must validate the agent tab id and the action allowlist");
  if (!/const AGENT_ACTIONS: &\[&str\] = &\["click", "type", "press_key", "scroll", "wait", "navigate", "snapshot"\]/.test(nb)) brw4.push("src-tauri/src/native_browser.rs: the agent action allowlist changed");
  if (!/Input\.insertText/.test(nb) || !/Input\.dispatchMouseEvent/.test(nb)) brw4.push("src-tauri/src/native_browser.rs: agents type with Input.insertText and click with real Input.dispatchMouseEvent");
  out.push(verdict("browser_privacy:agent-browser-gated", brw4));

  return out;
}
