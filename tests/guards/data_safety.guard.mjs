// Mechanism: Data & Isolation — non-destructive compaction, bounded shutdown flush, complete backup manifest,
// thread-pinned sends, project-scoped drafts/diff comments + New Chat isolation, and no personal literals in shipped code
// (docs/DESIGN_RULES.md DAT-01..04, CTX-01..02).
import os from "node:os";
import { verdict } from "./_scan.mjs";

// DAT-04 helpers. The retired personal Stop Work default is assembled from parts so no file in this repo carries it.
const LEGACY_PERSONAL_TIME = new RegExp(String.raw`\b${"09"}:${"58"}\b`);
/** Generic / placeholder Windows account names that may appear in docs, tests and examples. */
export const SAFE_USER_NAMES = Object.freeze(["user", "users", "yourname", "your-name", "username", "alice", "bob", "test", "example", "dev", "admin", "name", "me", "default", "public", "all users", "runneradmin"]);
const WIN_USER_PATH = /\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\\/\s"'`<>|*?:;,)\]]+)/g;
const PLACEHOLDER = /[${}%<>\[\]]|\.\.\./;
const NO_PERSONAL_ROOTS = ["server", "web", "src-tauri/src", "scripts"];

export const guardMeta = {
  id: "data_safety",
  mechanism: "Data & Isolation",
  rules: [
    "data_safety:non-destructive-compaction",
    "data_safety:bounded-shutdown-flush",
    "data_safety:backup-stores-manifest",
    "data_safety:thread-pinned-before-await",
    "data_safety:project-scoped-drafts",
    "data_safety:no-personal-literals",
  ],
};

/** The runtime OS account name when it is specific enough to be personal (>= 4 chars, not a generic name), else null. */
function personalUserName() {
  let n = "";
  try { n = String(os.userInfo().username || ""); } catch { n = ""; }
  n = n.trim().toLowerCase();
  return n.length >= 4 && !SAFE_USER_NAMES.includes(n) ? n : null;
}

export async function run(ctx) {
  const out = [];

  // DAT-01: setMessages archives pre-compaction transcripts in compactedArchive
  const comp = [];
  const store = ctx.text("server/state_store.mjs") || "";
  const idx = ctx.text("server/index.mjs") || "";
  if (!/t\.compactedArchive\s*=/.test(store)) comp.push("server/state_store.mjs: setMessages() must archive pre-compaction messages in compactedArchive");
  if (!/getCompactedArchive\(/.test(store) || !/compacted-archive/.test(idx)) comp.push("server/index.mjs: must expose read-only /api/threads/:id/compacted-archive");
  out.push(verdict("data_safety:non-destructive-compaction", comp));

  // DAT-02: kill_backend calls bounded flush_backend_before_kill() -> POST /api/shutdown
  const shut = [];
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  if (!/fn flush_backend_before_kill\(/.test(lib) || !/flush_backend_before_kill\(app\);/.test(lib)) shut.push("src-tauri/src/lib.rs: kill_backend() must call bounded flush_backend_before_kill(app) before taskkill");
  if (!/POST \/api\/shutdown[\s\S]*Content-Type: application\/json/.test(lib) || !/p === "\/api\/shutdown"/.test(idx)) shut.push("server/index.mjs & lib.rs: must pair POST /api/shutdown (with Content-Type: application/json) bounded flush");
  out.push(verdict("data_safety:bounded-shutdown-flush", shut));

  // DAT-03: backup manifest registers browser_data, scheduled_tasks, workflows, workflow_runs + attachments
  const bak = [];
  const bsync = ctx.text("server/backup_sync.mjs") || "";
  for (const s of ["BACKUP_STORES", "browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json", "collectBackupExtras", "restoreBackupExtras"]) {
    if (!bsync.includes(s)) bak.push(`server/backup_sync.mjs: missing ${s}`);
  }
  out.push(verdict("data_safety:backup-stores-manifest", bak));

  // CTX-01: sendInner pins origThreadId before awaits and re-checks after dictation & attachments
  const pin = [];
  const app = ctx.text("web/app.js") || "";
  const sIdx = app.indexOf("async function sendInner(");
  const sendBody = sIdx >= 0 ? app.slice(sIdx, app.indexOf("const sentDraft = composer.value;", sIdx)) : "";
  if (!/const origThreadId = S\.threadId;/.test(sendBody)) pin.push("web/app.js: sendInner() must capture origThreadId before any await");
  const checks = [...sendBody.matchAll(/S\.threadId !== origThreadId/g)];
  if (checks.length < 2) pin.push("web/app.js: sendInner() must verify S.threadId === origThreadId after both stopDictate() and waitPendingAttachments()");
  out.push(verdict("data_safety:thread-pinned-before-await", pin));

  // CTX-02: Plan panel parks drafts per project and diff comments use projectScopedKey
  const scope = [];
  const plan = ctx.text("web/plan_panel.js") || "";
  const bridge = ctx.text("web/v2_ui_bridge.js") || "";
  if (!/parkedDrafts\s*=\s*new Map\(\)/.test(plan)) scope.push("web/plan_panel.js: must park unsaved planned.md drafts per projectId in parkedDrafts");
  if (!/export function projectScopedKey\(/.test(bridge)) scope.push("web/v2_ui_bridge.js: must export projectScopedKey() for diff comment namespacing");
  if (!/getScope:\s*\(\)\s*=>\s*currentProjectId\(\)/.test(app)) scope.push("web/app.js: attachDiffComments() must pass project-scoped getScope");
  // v2.3 New Chat isolation: the open chat's project (currentProjectId()), never the workspace's active project
  const fnBody = (start, end) => { const i = app.indexOf(start); return i < 0 ? null : app.slice(i, app.indexOf(end, i + start.length)); };
  const notesFn = fnBody("async function loadNotes() {", "function renderHandoff(");
  if (notesFn == null || !/currentProjectId\(\)/.test(notesFn) || /activeProjectId|activeProject\(\)/.test(notesFn)) scope.push("web/app.js: loadNotes() must use currentProjectId(), never S.st.activeProjectId (New Chat isolation)");
  const termFn = fnBody("async function startTerminal(kind) {", "\n}\n");
  if (termFn == null || !/currentProjectId\(\)/.test(termFn) || !/noProject:\s*true/.test(termFn) || /activeProjectId|activeProject\(\)/.test(termFn)) scope.push("web/app.js: startTerminal() must use currentProjectId() and send noProject: true for a New Chat (never S.st.activeProjectId)");
  if (!/const linkProjectId = \(\) => currentProjectId\(\)/.test(app)) scope.push("web/app.js: linkProjectId must resolve through currentProjectId()");
  if (/projectId:\s*activeProject\(\)\?\.id/.test(app)) scope.push("web/app.js: thread creation must use currentProjectId(), never activeProject()?.id");
  const openFn = fnBody("function openThread(id) {", "\n}\n");
  if (openFn == null || !/loadNotes\(\)/.test(openFn)) scope.push("web/app.js: openThread() must re-run loadNotes() so another project's notes.md banner clears");
  const termRoute = (() => { const i = idx.indexOf('p === "/api/terminal/start"'); return i < 0 ? "" : idx.slice(i, idx.indexOf("if (m === ", i + 30)); })();
  if (!/noProject/.test(termRoute) || !/searchParams\.has\("projectId"\)/.test(termRoute) || !/homeDir/.test(termRoute)) scope.push("server/index.mjs: POST /api/terminal/start must start an explicit empty projectId / noProject request in homeDir, not the active project");
  out.push(verdict("data_safety:project-scoped-drafts", scope));

  // DAT-04: shipped code never carries personal defaults, real Windows user folders or the builder's account name
  const personal = [];
  const me = personalUserName();
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mine = me ? new RegExp(String.raw`Users(?:\\{1,2}|/)${esc(me)}(?=[\\/"'\s\`]|$)`, "i") : null;
  const lineOf = (text, i) => text.slice(0, i).split("\n").length;
  for (const { rel, text } of ctx.list({}).filter((f) => NO_PERSONAL_ROOTS.some((r) => f.rel.startsWith(`${r}/`)))) {
    const t = LEGACY_PERSONAL_TIME.exec(text);
    if (t) personal.push(`${rel}:${lineOf(text, t.index)}: retired personal time default literal (use a neutral default such as 17:00)`);
    for (const m of text.matchAll(WIN_USER_PATH)) {
      const name = m[1].toLowerCase();
      if (SAFE_USER_NAMES.includes(name) || PLACEHOLDER.test(name)) continue;
      personal.push(`${rel}:${lineOf(text, m.index)}: hardcoded Windows user folder (use os.homedir() / %USERPROFILE% or a generic placeholder name)`);
    }
    if (mine) { const u = mine.exec(text); if (u) personal.push(`${rel}:${lineOf(text, u.index)}: contains the current OS account's user folder (<runtime-username>)`); }
  }
  out.push(verdict("data_safety:no-personal-literals", personal));

  return out;
}
