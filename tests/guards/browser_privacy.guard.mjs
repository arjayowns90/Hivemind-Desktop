// Mechanism: Data & Isolation — Browser Import / Vault flat POST contract, origin-verified autofill, fail-closed private
// browsing, ONE unified native browser engine and token-scoped / approval-gated agent browsing
// (docs/DESIGN_RULES.md BRW-01..06): v2.4.1 Watch Agent switches tabs only on a click, and Browser tabs / popups send
// a clean Chromium User-Agent (no Edge token, so no browser-download nags).
import { stripJsComments, verdict, blockAfter, matchParen } from "./_scan.mjs";

export const guardMeta = {
  id: "browser_privacy",
  mechanism: "Data & Isolation",
  rules: [
    "browser_privacy:flat-post-and-origin-check",
    "browser_privacy:private-tabs-fail-closed",
    "browser_privacy:single-browser-engine",
    "browser_privacy:agent-browser-gated",
    "browser_privacy:watch-agent-click-only",
    "browser_privacy:clean-chromium-ua",
    "browser_privacy:agent-tabs-per-bee",
    "browser_privacy:agent-origin-bound",
    "browser_privacy:agent-tabs-no-popups",
    "browser_privacy:browser-hint-parity",
    "browser_privacy:fullscreen-explicit-exit",
    "browser_privacy:page-scripts-stay-light",
  ],
};

/** Body of `function <name>(` (JS), `fn <name>(` (Rust), or `if (` up to its matching brace, skipping destructured `{}` in params. */
const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const open = src.indexOf("(", m.index);
  const close = open >= 0 ? matchParen(src, open) : m.index + m[0].length;
  return close < 0 ? "" : blockAfter(src, close);
};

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
    if (!/action !== "wait" && !isOriginApproved\(scope, origin\) && !storedAllows\("origin", origin\)\)[\s\S]*?requestApproval\(\{[^}]*kind: "origin"/.test(runAction)) brw4.push("server/agent_browser.mjs: runAction() must ask a per-origin approval before acting on a new origin");
    if (!/sensitiveFromRequest\(action, args\)[\s\S]*?requestApproval\(/.test(runAction) || !/res\?\.needsApproval[\s\S]*?requestApproval\(/.test(runAction)) brw4.push("server/agent_browser.mjs: runAction() must always gate sensitive actions (pre-check + native needsApproval)");
    // v2.4.4 approval scopes: password / purchase are never remembered nor bypassed by allowAll*
    if (!/const storedAllows = \(kind, origin\) => !ONCE_ONLY_APPROVAL_KINDS\.includes\(kind\) && policyAllows\(/.test(ab)) brw4.push("server/agent_browser.mjs: storedAllows() must refuse ONCE_ONLY_APPROVAL_KINDS before reading the stored policy");
    const settleFn = fnBody(ab, /function settle\([^)]*\)\s*/);
    if (!/normalizeApprovalDecision\(kind, decision\)/.test(settleFn) || !/d !== "allow_once" && !ONCE_ONLY_APPROVAL_KINDS\.includes\(kind\)/.test(settleFn)) brw4.push("server/agent_browser.mjs: settle() must validate the decision and never persist allow_once or a password / purchase approval");
    if (!/internal && decision === "expired"/.test(settleFn)) brw4.push("server/agent_browser.mjs: settle() must restrict 'expired' to internal timeouts only");
    if (/if \(allowed && a\.card\.kind === "origin"\) approveOrigin/.test(settleFn)) brw4.push("server/agent_browser.mjs: allow_once must never remember the origin in the chat scope");
  }
  const appr = stripJsComments(ctx.text("server/browser_approvals.mjs") || "");
  if (!appr) brw4.push("server/browser_approvals.mjs: missing (approval scope policy)");
  else {
    if (!/ONCE_ONLY_APPROVAL_KINDS = Object\.freeze\(\["password", "purchase"\]\)/.test(appr) || !/PERSISTABLE_APPROVAL_KINDS = Object\.freeze\(\["origin", "download"\]\)/.test(appr)) brw4.push("server/browser_approvals.mjs: only origin / download may be remembered; password / purchase are once-only");
    if (!/APPROVAL_DECISIONS = Object\.freeze\(\["allow_once", "allow_site", "allow_always", "deny"\]\)/.test(appr)) brw4.push("server/browser_approvals.mjs: decisions must be allow_once / allow_site / allow_always / deny");
    if (!/export function policyAllows\([^)]*\)\s*\{\s*if \(ONCE_ONLY_APPROVAL_KINDS\.includes\(kind\)\) return false;/.test(appr)) brw4.push("server/browser_approvals.mjs: policyAllows() must return false for password / purchase before reading allowAll*");
    if (!/\(d === "allow_site" \|\| d === "allow_always"\) && !PERSISTABLE_APPROVAL_KINDS\.includes\(k\)\)\s*\{\s*throw httpErr\(/.test(appr)) brw4.push("server/browser_approvals.mjs: normalizeApprovalDecision() must reject allow_site / allow_always on password / purchase");
    if (!/export function policyAfterDecision\([^)]*\)\s*\{\s*if \(!PERSISTABLE_APPROVAL_KINDS\.includes\(kind\)\) return null;/.test(appr)) brw4.push("server/browser_approvals.mjs: policyAfterDecision() must never persist a password / purchase decision");
  }
  if (!/r === "permissions" && m === "POST"[\s\S]{0,400}agentBrowser\.forgetApprovals\(\)/.test(idx) || !/r === "approval" \|\| r === "approve" \|\| r === "deny"/.test(idx)) brw4.push("server/index.mjs: /api/agent-browser/approval + /permissions (reset also forgets in-memory chat approvals) must stay wired");
  const appSrc = stripJsComments(ctx.text("web/app.js") || "");
  if (!/password: \[\["allow_once", "Allow once", true\], \["deny", "Deny"\]\],\s*purchase: \[\["allow_once", "Allow once", true\], \["deny", "Deny"\]\],/.test(appSrc)) brw4.push("web/app.js: password / purchase approval cards must offer ONLY Allow once / Deny");
  if (!/data-abp-reset/.test(ctx.text("web/settings_modal.js") || "") || !/Password typing and checkout\/payment actions always ask every time\./.test(ctx.text("web/settings_modal.js") || "")) brw4.push("web/settings_modal.js: Settings › Safety must keep the revocable Agent Browser Permissions block");
  if (!/isScopedBrowserPath\(p\) \? agentBrowser\.authenticate\(/.test(idx) || !/\(browserTok !== undefined && !agentRec\) \|\| \(isScopedBrowserPath\(p\) && !agentRec\)/.test(idx)) {
    brw4.push("server/index.mjs: browser tokens must be accepted ONLY on the scoped routes, and those routes ONLY with a live browser token");
  }
  const run = stripJsComments(ctx.text("server/runners.mjs") || "");
  if (!/\/\^HIVEMIND_BROWSER_\[A-Z_\]\+\$\//.test(run) || !/const finish = \(\{[^}]*\}\) => \{\s*cleanupPrompt\(\); browser\.revoke\(\);/.test(run)) brw4.push("server/runners.mjs: bee runs get only HIVEMIND_BROWSER_* env from mintRunBrowserEnv() and revoke it when they end");
  if (!/ro \? \{ env: \{\}, revoke: \(\) => \{\} \} : mintRunBrowserEnv\(\{ scope: browserScope,/.test(run)) brw4.push("server/runners.mjs: startRun() must never mint a browser token for a read-only run");
  if (!/otp\|2fa\|mfa\|one\.\?time/.test(ab)) brw4.push("server/agent_browser.mjs: PASSWORD_HINT_RE must cover otp / 2fa / mfa / one-time fields");
  if (!/settle\(id, "expired", \{ internal: true \}\)/.test(fnBody(ab, /function close\(\)\s*/))) brw4.push("server/agent_browser.mjs: close() must settle pending approvals internally");
  if ((nb.match(/ac\.indexOf\('one-time-code'\)>=0/g) || []).length < 2) brw4.push("src-tauri/src/native_browser.rs: both native preflight and submit checks must detect autocomplete=one-time-code");
  if ((nb.match(/passw\|cvv\|cvc\|card\.\?num\|otp\|2fa\|mfa\|one\.\?time/g) || []).length < 2) brw4.push("src-tauri/src/native_browser.rs: both native preflight and submit checks must detect otp / 2fa / mfa / one-time fields");
  if ((nb.match(/authori\[sz\]e\|grant access\|allow access\|continue as/g) || []).length < 2) brw4.push("src-tauri/src/native_browser.rs: both native preflight and submit checks must gate OAuth / sign-in consent phrases");
  if ((nb.match(/escalate_sign_in\(&mut pre\)/g) || []).length < 2) brw4.push("src-tauri/src/native_browser.rs: both preflight and submit_gate must call escalate_sign_in(&mut pre)");
  for (const cmd of ["browser_native_snapshot", "browser_native_agent_action"]) {
    const body = fnBody(nb, new RegExp(`pub async fn ${cmd}\\(`));
    if (!body || !/only_host\(&webview\)\?/.test(body)) brw4.push(`src-tauri/src/native_browser.rs: ${cmd} must start with only_host(&webview)?`);
  }
  const act = fnBody(nb, /pub async fn browser_native_agent_action\(/);
  if (!/validate_agent_tab_id\(/.test(act) || !/parse_agent_action\(/.test(act)) brw4.push("src-tauri/src/native_browser.rs: browser_native_agent_action must validate the agent tab id and the action allowlist");
  if (!/const AGENT_ACTIONS: &\[&str\] = &\["click", "type", "press_key", "scroll", "wait", "navigate", "snapshot"\]/.test(nb)) brw4.push("src-tauri/src/native_browser.rs: the agent action allowlist changed");
  if (!/Input\.insertText/.test(nb) || !/Input\.dispatchMouseEvent/.test(nb)) brw4.push("src-tauri/src/native_browser.rs: agents type with Input.insertText and click with real Input.dispatchMouseEvent");
  out.push(verdict("browser_privacy:agent-browser-gated", brw4));

  // BRW-05 (v2.4.1): "Watch Agent" pill — agents never hijack the tab in front; only a click on the pill switches tabs
  const wa = [];
  const abSrc = stripJsComments(ctx.text("server/agent_browser.mjs") || "");
  const abIdx = stripJsComments(ctx.text("server/index.mjs") || "");
  const appJs = stripJsComments(ctx.text("web/app.js") || "");
  const html = ctx.text("web/index.html") || "";
  const css = ctx.text("web/styles.css") || "";
  const wjs = stripJsComments(ctx.text("web/watch_agent.js") || "");
  if (!/broadcast\("agent_browser_active", payload\)/.test(fnBody(abSrc, /function markActive\([^)]*\)\s*/))) wa.push("server/agent_browser.mjs: markActive() must broadcast agent_browser_active { active: true, … }");
  if (!/broadcast\("agent_browser_active", \{ active: false, tabId: cur\.tabId, threadId: cur\.threadId \}\)/.test(fnBody(abSrc, /function endActive\(/))) wa.push("server/agent_browser.mjs: endActive() must broadcast agent_browser_active { active: false }");
  if (!/endActive\(keyOf\(gone\)\)/.test(fnBody(abSrc, /function revokeToken\(/))) wa.push("server/agent_browser.mjs: revoking a run's token must end its Watch Agent state");
  if (!/markActive\(rec, \{ tabId: pg\.tabId, url: action === "navigate" \? args\.url : pg\.url, action \}\);\s*let res = await call\(\);/.test(fnBody(abSrc, /async function runAction\(/))) wa.push("server/agent_browser.mjs: runAction() must mark the agent tab active when a request starts");
  if (!/agentBrowser\.listActive\(\)\) res\.write\(sseFrame\("agent_browser_active", live\)\)/.test(abIdx)) wa.push("server/index.mjs: live agent tabs must be replayed on SSE reconnect");
  const handle = fnBody(bpCode, /async function handleAgentRequest\(/);
  if (/activateTab\(|showAgentTab\(|setTab\(/.test(handle)) wa.push("web/browser_panel.js: handleAgentRequest() must never switch the tab in front (agents work in the background)");
  if (!/on\("agent_browser_active", \(d\) => \{ if \(S\.watchAgent\.apply\(d\)\) renderWatchAgent\(\); \}\)/.test(appJs)) wa.push("web/app.js: agent_browser_active may only update the pill (never switch tabs)");
  const calls = (appJs.match(/\bwatchAgentTab\(/g) || []).length;
  if (calls !== 2 || !/\$\("#watchAgentRow"\)\.addEventListener\("click", \(e\) => \{ const b = e\.target\.closest\("\[data-watch-agent\]"\); if \(b\) watchAgentTab\(b\.dataset\.watchAgent\); \}\)/.test(appJs)) wa.push("web/app.js: watchAgentTab() runs only from a click on the Watch Agent pill");
  if ((appJs.match(/\bshowAgentTab\(/g) || []).length !== 1) wa.push("web/app.js: browserPanel.showAgentTab() is called only by watchAgentTab()");
  const rowAt = html.indexOf('id="watchAgentRow"'); const boxAt = html.indexOf('id="composerBox"');
  if (rowAt < 0 || boxAt < 0 || rowAt > boxAt) wa.push("web/index.html: #watchAgentRow must sit right above #composerBox");
  const rowCss = /\.watch-agent-row \{[^}]*\}/.exec(css)?.[0] || ""; const btnCss = /\.watch-agent-btn \{[^}]*\}/.exec(css)?.[0] || "";
  if (!rowCss || /position:\s*(?:absolute|fixed)/.test(rowCss + btnCss) || !/transition: none/.test(btnCss)) wa.push("web/styles.css: the Watch Agent row stays in-flow (no absolute / fixed overlay) with transition: none");
  if (!/export function createWatchAgent\(/.test(wjs) || !/AGENT_TAB_RE = \/\^agent-/.test(wjs)) wa.push("web/watch_agent.js: createWatchAgent() must only track agent-… tabs");
  out.push(verdict("browser_privacy:watch-agent-click-only", wa));

  // BRW-07 (v2.4.2): per-bee agent tabs, per-tab serialized steps, aligned timeout, release on exit
  const iso = [];
  const tabsJs = stripJsComments(ctx.text("web/browser_tabs.js") || "");
  const orchSrc = stripJsComments(ctx.text("server/orchestrator.mjs") || "");
  const runSrc = stripJsComments(ctx.text("server/runners.mjs") || "");
  const numOf = (name) => { const m = new RegExp(`export const ${name} = ([0-9_]+);`).exec(abSrc); return m ? Number(m[1].replace(/_/g, "")) : NaN; };
  if (!/export const beeTabId = \(workerId\) =>/.test(abSrc) || !/key\.startsWith\("bee:"\)[\s\S]{0,40}return beeTabId\(/.test(fnBody(abSrc, /export function tabIdForRecord\(/))) iso.push("server/agent_browser.mjs: each bee must get its own agent-bee-<hash of workerId> tab (tabIdForRecord / beeTabId)");
  if (!/tabId: tabIdForRecord\(rec\)/.test(abSrc) || !/const pg = pageOf\(rec\);/.test(fnBody(abSrc, /async function runAction\(/))) iso.push("server/agent_browser.mjs: runAction() pages must be keyed by the bee's own tab (pageOf(rec))");
  if (!/const call = \(\) => withTabLock\(pg\.tabId,/.test(fnBody(abSrc, /async function runAction\(/))) iso.push("server/agent_browser.mjs: every runAction() page step must run through withTabLock(pg.tabId, …)");
  const oas = fnBody(abSrc, /async function openAndSnapshot\(url, \{ threadId = null \} = \{\}\)\s*/);
  if (!/const tabId = chatTabId\(threadId\);/.test(oas) || !/withTabLock\(tabId,/.test(oas) || /tabId: CHAT_AGENT_TAB/.test(oas)) iso.push("server/agent_browser.mjs: chat open <url> must use a per-thread chatTabId() tab through withTabLock (never one global agent-chat tab)");
  if (!/const run = prev \? prev\.then\(\(\) => fn\(\)\)/.test(fnBody(abSrc, /function withTabLock\(/))) iso.push("server/agent_browser.mjs: withTabLock() must chain each tab's steps on its own queue");
  const budget = numOf("NATIVE_LOAD_MS") + numOf("NATIVE_SETTLE_MS") + numOf("NATIVE_SNAPSHOT_MS") + numOf("NATIVE_SHOT_MS");
  if (!/NATIVE_STEP_BUDGET_MS = NATIVE_LOAD_MS \+ NATIVE_SETTLE_MS \+ NATIVE_SNAPSHOT_MS \+ NATIVE_SHOT_MS/.test(abSrc) || !(numOf("DEFAULT_REQUEST_TIMEOUT_MS") > budget)) iso.push("server/agent_browser.mjs: DEFAULT_REQUEST_TIMEOUT_MS must exceed the native load + settle + snapshot + screenshot budget");
  if (!/const AGENT_LOAD_TIMEOUT: Duration = Duration::from_secs\(15\);/.test(nb) || !/const AGENT_SHOT_TIMEOUT: Duration = Duration::from_millis\(2500\);/.test(nb) || numOf("NATIVE_LOAD_MS") !== 15000 || numOf("NATIVE_SHOT_MS") !== 2500) iso.push("server/agent_browser.mjs: NATIVE_LOAD_MS / NATIVE_SHOT_MS must mirror the native AGENT_LOAD_TIMEOUT / AGENT_SHOT_TIMEOUT");
  if (!/releaseTab\(gone\)/.test(fnBody(abSrc, /function revokeToken\(/)) || !/send\("agent_tab_release", \{ tabId: pg\.tabId/.test(fnBody(abSrc, /function releaseTab\(/))) iso.push("server/agent_browser.mjs: revoking a bee's last token must send agent_tab_release for its tab");
  if (!/browserTabKey: `bee:\$\{workerId\}`/.test(orchSrc) || !/tabKey: browserTabKey/.test(runSrc)) iso.push("server/orchestrator.mjs + server/runners.mjs: each run's browser token must carry its own bee:<workerId> tab key");
  if (!/on\("agent_tab_release", \(d\) => \{ try \{ browserPanel\.releaseAgentTab\(d\?\.tabId\)/.test(appJs)) iso.push("web/app.js: agent_tab_release must call browserPanel.releaseAgentTab()");
  const rel = fnBody(bpCode, /function releaseAgentTab\(/);
  if (!/beeTabIds\.delete\(id\)/.test(rel) || !/T\.agentTabReleaseDecision\(tabs, id, \{ watchedIds: watchedAgentIds \}\)/.test(rel) || !/capIdleAgentTabs\(\)/.test(rel)) iso.push("web/browser_panel.js: releaseAgentTab() must unlock the tab, close it only when unviewed, and cap idle agent tabs");
  if (!/if \(T\.isAgentTabId\(t\.id\)\) watchedAgentIds\.add\(t\.id\)/.test(bpCode)) iso.push("web/browser_panel.js: an agent tab the user brings to the front must be remembered as watched (never auto-closed)");
  const dec = fnBody(tabsJs, /export function agentTabReleaseDecision\(s, id, \{ watchedIds = new Set\(\) \} = \{\}\)\s*/);
  if (!/id === s\.activeId \|\| t\.pinned \|\| t\.playingAudio \|\| watchedIds\.has\(id\) \? "keep" : "close"/.test(dec) || !/export const MAX_IDLE_AGENT_TABS = [1-9];/.test(tabsJs)) iso.push("web/browser_tabs.js: agentTabReleaseDecision() must keep watched / front / pinned tabs and MAX_IDLE_AGENT_TABS must cap idle ones");
  out.push(verdict("browser_privacy:agent-tabs-per-bee", iso));

  // BRW-06 (v2.4.1): every native Browser tab / popup sends the clean Chromium UA (no Edg/ token -> no browser nags)
  const ua = [];
  const strip = fnBody(nb, /fn strip_edge_ua_token\(/);
  if (!/\["Edg\/", "EdgA\/", "EdgW\/", "EdgiOS\/"\]/.test(strip) || !/split_whitespace\(\)/.test(strip) || !/\.join\(" "\)/.test(strip)) ua.push("src-tauri/src/native_browser.rs: strip_edge_ua_token() must drop only Edg/ EdgA/ EdgW/ EdgiOS/ tokens and normalize spaces");
  const apply = fnBody(nb, /fn apply_clean_user_agent\(/);
  if (!/settings2\.UserAgent\(&mut raw\)/.test(apply) || !/strip_edge_ua_token\(&current\)/.test(apply) || !/settings2\.SetUserAgent\(/.test(apply)) ua.push("src-tauri/src/native_browser.rs: apply_clean_user_agent() must read ICoreWebView2Settings2::UserAgent, strip it and SetUserAgent");
  if (!/apply_clean_user_agent\(core\)/.test(fnBody(nb, /fn watch_page\(app: &AppHandle/))) ua.push("src-tauri/src/native_browser.rs: every Browser tab (watch_page) must apply the clean UA");
  if (!/apply_clean_user_agent\(&core\)/.test(fnBody(nb, /fn guard_popup_webview\(app: &AppHandle/))) ua.push("src-tauri/src/native_browser.rs: every Browser popup (guard_popup_webview) must apply the clean UA");
  if ((nb.match(/\.user_agent\(ua\)/g) || []).length < 2) ua.push("src-tauri/src/native_browser.rs: tab and popup builders must start with the cached clean UA");
  if (!/hmd-no-browser-nag/.test(nb) || !/iframe\[name="callout"\]\[src\*="ogs\.google\.com\/widget\/callout"\]/.test(nb)) ua.push("src-tauri/src/native_browser.rs: BROWSER_UX_INIT_JS must hide Google's browser-download callout");
  if (!/google\\\.\[a-z\.\]\+\$\/i\.test\(location\.hostname\)\) \{\s*const addNag/.test(nb)) ua.push("src-tauri/src/native_browser.rs: the browser-nag CSS is scoped to Google hosts only");
  if (/\.Reload\(\)/.test(fnBody(nb, /fn watch_page\(app: &AppHandle/)) || !/native_browser::seed_clean_user_agent\(&main\)/.test(ctx.text("src-tauri/src/lib.rs") || "")) ua.push("src-tauri/src/lib.rs: the clean UA is seeded from the main window at start-up, never applied by reloading a tab");
  if (/SetUserAgent\(/.test(fnBody(nb, /fn seed_clean_user_agent\(/))) ua.push("src-tauri/src/native_browser.rs: seed_clean_user_agent() must only read the main window's UA");
  out.push(verdict("browser_privacy:clean-chromium-ua", ua));

  // BRW-08 (v2.5.3): agent steps bound to approved live origin + live run / client connection
  const ob = [];
  const runAct = fnBody(abSrc, /async function runAction\(/);
  const reqFn = fnBody(abSrc, /function request\(/);
  const revFn = fnBody(abSrc, /function revokeToken\(/);
  if (!/expectsOrigin \? \{ expectedOrigin: origin \} : \{\}/.test(runAct) || !/, \{ alive \}\)/.test(runAct)) ob.push("server/agent_browser.mjs: runAction() must send expectedOrigin and pass { alive } to request()");
  const needsOriginAt = runAct.indexOf("res?.needsOrigin !== undefined");
  const needsApprAt = runAct.indexOf("if (res?.needsApproval) {");
  if (needsOriginAt < 0 || needsApprAt < 0 || needsOriginAt > needsApprAt) ob.push("server/agent_browser.mjs: runAction() must handle res?.needsOrigin before res?.needsApproval");
  if (!/const now = res\?\.url \|\| res\?\.pageUrl;/.test(runAct)) ob.push("server/agent_browser.mjs: runAction() must prefer live res?.url over cached pageUrl");
  if (!/if \(alive && !alive\(\)\) return Promise\.reject\(/.test(reqFn)) ob.push("server/agent_browser.mjs: request() must reject immediately when alive() is false");
  if (!/expireApprovalsOf\(gone\.id\)/.test(revFn)) ob.push("server/agent_browser.mjs: revokeToken() must expire pending approvals bound to gone.id");
  if (!/!res\.writableFinished\) gone\.abort\(\)/.test(abIdx) || !/\{ signal: gone\.signal \}/.test(abIdx)) ob.push("server/index.mjs: /api/agent-browser/* must abort pending approvals on premature disconnect");
  if (!/"screenshot", "expectedOrigin"\]/.test(bpCode)) ob.push("web/browser_panel.js: AGENT_ARG_KEYS must forward screenshot and expectedOrigin");
  if (!/fn origin_mismatch\(/.test(nb)) ob.push("src-tauri/src/native_browser.rs: origin_mismatch() helper is required");
  const gateAt = act.indexOf("agent_origin_gate(");
  const stepAt = act.indexOf("agent_run_step(");
  if (gateAt < 0 || stepAt < 0 || gateAt > stepAt) ob.push("src-tauri/src/native_browser.rs: browser_native_agent_action must run agent_origin_gate() before agent_run_step()");
  out.push(verdict("browser_privacy:agent-origin-bound", ob));

  // BRW-09 (v2.5.3): agent tabs never open desktop popups or orphan user tabs
  const pop = [];
  if (!/fn is_agent_opener\(/.test(nb)) pop.push("src-tauri/src/native_browser.rs: is_agent_opener() is required");
  if (!/match popup_policy\([\s\S]{0,300}\)\s*\{\s*_ if is_agent_opener\(&popup_id\) => NewWindowResponse::Deny/.test(nb)) pop.push("src-tauri/src/native_browser.rs: on_new_window must deny is_agent_opener(&popup_id) as its first match arm");
  out.push(verdict("browser_privacy:agent-tabs-no-popups", pop));

  // BRW-10 (v2.5.3): resumed Queen remembers Browser; one shared PowerShell+Bash browserCliHint() across all writable paths
  const hp = [];
  const hintFn = fnBody(orchSrc, /export function browserCliHint\(\)\s*/);
  if (!hintFn || !/& \$env:HIVEMIND_BROWSER_NODE \$env:HIVEMIND_BROWSER_CLI/.test(hintFn) || !/\\?"\$HIVEMIND_BROWSER_NODE\\?" \\?"\$HIVEMIND_BROWSER_CLI\\?"/.test(hintFn)) hp.push("server/orchestrator.mjs: browserCliHint() must include both PowerShell and Bash command forms");
  if ((orchSrc.match(/\$HIVEMIND_BROWSER_NODE\b/g) || []).length !== 1) hp.push("server/orchestrator.mjs: \"$HIVEMIND_BROWSER_NODE\" must appear only once (inside browserCliHint)");
  if ((orchSrc.match(/\bbrowserCliHint\(/g) || []).length < 4) hp.push("server/orchestrator.mjs: browserCliHint() must be defined and wired into launchWorker, runSteered, and directPrompt");
  const bqcSrc = fnBody(orchSrc, /export function buildQueenContext\(/);
  const resBlock = fnBody(bqcSrc, /if \(resuming\)\s*/);
  if (!/lines\.push\(BROWSER_REMINDER\)/.test(resBlock)) hp.push("server/orchestrator.mjs: buildQueenContext() must push BROWSER_REMINDER on resumed sessions");
  out.push(verdict("browser_privacy:browser-hint-parity", hp));

  // BRW-11 (v2.6.1): only an explicit exit ends monitor fullscreen
  const fs = []; const nv = stripJsComments(ctx.text("web/native_view.js") || "");
  const fsAt = nb.indexOf("ContainsFullScreenElementChangedEventHandler::create("); const fsCb = fsAt < 0 ? "" : nb.slice(fsAt, nb.indexOf("add_ContainsFullScreenElementChanged(", fsAt));
  const evAt = fsCb.indexOf('"kind": "fullscreen"');
  if (evAt < 0 || evAt > fsCb.indexOf("set_page_fullscreen(")) fs.push("src-tauri/src/native_browser.rs: the fullscreen event must be emitted before the window changes");
  if (!/if hide_ends_fullscreen\(visible, exit_fullscreen\)/.test(fnBody(nb, /pub fn browser_native_visible\(/)) || !/page_on_screen\(/.test(fnBody(nb, /fn apply_visible\(/))) fs.push("src-tauri/src/native_browser.rs: a plain hide must wait behind a fullscreen video (hide_ends_fullscreen / page_on_screen)");
  if (!/may_fill_monitor\(active_tab\(app\)/.test(fnBody(nb, /fn set_page_fullscreen\(/))) fs.push("src-tauri/src/native_browser.rs: only the tab in front may fill the monitor");
  if (!/FULLSCREEN_EXIT_REASONS = Object\.freeze\(\["modal"\]\)/.test(nv) || /browser_native_visible", \{ visible: false \}/.test(nv)) fs.push("web/native_view.js: every hide must say whether it may end fullscreen (exitFullscreen), and only a modal may");
  if (!/if \(!initial && screenFilled\(\)\) return;/.test(appJs)) fs.push("web/app.js: a fullscreen video must not switch the layout profile");
  out.push(verdict("browser_privacy:fullscreen-explicit-exit", fs));

  // BRW-12 (v2.6.1): scripts inside web pages never watch every change
  const light = []; const dock = stripJsComments(ctx.text("src-tauri/src/page_dock_init.js") || ""); const mem = stripJsComments(ctx.text("src-tauri/src/page_state_init.js") || "");
  if (/attributeFilter: \[[^\]]*"style"|YT_ATTRS = \[[^\]]*"style"/.test(dock)) light.push('src-tauri/src/page_dock_init.js: never observe "style"');
  const start = fnBody(dock, /function startObserver\(/);
  if ((start.match(/subtree: true/g) || []).length !== 1 || !/if \(mode === "page"\) \{\s*observer\.observe\(document\.documentElement/.test(start)) light.push("src-tauri/src/page_dock_init.js: on YouTube only single elements may be watched, never a subtree");
  if (!/movesBars\(m\)/.test(dock) || !/Math\.min\(SCAN_MAX_MS, scanGap \* 2\)/.test(dock)) light.push("src-tauri/src/page_dock_init.js: scans must ignore feeds / players and back off");
  if (!/kind\?\.size > MAX_CHECKED \|\| movesBars\(m\)/.test(dock) || !/attributes: new Set\(\)/.test(dock)) light.push("src-tauri/src/page_dock_init.js: one batch may look at no more than MAX_CHECKED elements, attribute changes included");
  if (/new MutationObserver\(check\)/.test(mem) || !/new MutationObserver\(checkSoon\)/.test(mem)) light.push("src-tauri/src/page_state_init.js: a restore must not measure the page on every mutation");
  if (/new ResizeObserver\((?!checkSoon\))/.test(mem) || !/new ResizeObserver\(checkSoon\)/.test(mem)) light.push("src-tauri/src/page_state_init.js: page growth must share the checkSoon throttle with mutations");
  out.push(verdict("browser_privacy:page-scripts-stay-light", light));

  return out;
}
