// Mechanism: Data & Isolation — non-destructive compaction, bounded shutdown flush, complete backup manifest,
// thread-pinned sends, and project-scoped drafts/diff comments (docs/DESIGN_RULES.md DAT-01..03, CTX-01..02).
import { verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "data_safety",
  mechanism: "Data & Isolation",
  rules: [
    "data_safety:non-destructive-compaction",
    "data_safety:bounded-shutdown-flush",
    "data_safety:backup-stores-manifest",
    "data_safety:thread-pinned-before-await",
    "data_safety:project-scoped-drafts",
  ],
};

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
  out.push(verdict("data_safety:project-scoped-drafts", scope));

  return out;
}
