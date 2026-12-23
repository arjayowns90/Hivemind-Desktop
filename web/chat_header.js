// v1.2.30 (pure, Node-testable): what the top-bar project pill and the slim centered chat title header show.
//  - An imported chat with no project folder shows a muted "— Imported" pill (never an unrelated project's name).
//  - The chat header shows the open thread's title plus a subtle source tag (Antigravity / Claude Code / Codex for
//    imported chats, the project name for native project chats).

export const IMPORTED_PILL_LABEL = "— Imported";
export const IMPORT_SOURCE_LABELS = Object.freeze({ antigravity: "Antigravity", claude: "Claude Code", codex: "Codex", qwen: "Qwen Code", copilot: "Copilot" });

/** Display label of an imported chat's source CLI ("" for a native chat). */
export function importSourceLabel(importedFrom) {
  const k = String(importedFrom || "").trim();
  if (!k) return "";
  return IMPORT_SOURCE_LABELS[k.toLowerCase()] || k.charAt(0).toUpperCase() + k.slice(1);
}

/**
 * v2.1.5: single source of truth for which project the open view belongs to.
 *  - When a chat is open: ONLY that chat's own project (null for standalone / New chat / unassigned imported chats —
 *    never borrows an unrelated workspace project's Plan, Git/Diffs, or Files).
 *  - When no chat is open (e.g. clicking an empty project folder): the active workspace project.
 */
export function effectiveProjectId({ thread = null, projects = [], activeProjectId = null } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const has = (id) => Boolean(id && list.some((p) => p && p.id === id));
  if (thread) return has(thread.projectId) ? thread.projectId : null;
  return has(activeProjectId) ? activeProjectId : null;
}

/**
 * projectPillState({ thread, projects, activeProjectId }) -> { label, muted, imported, projectId, tip }
 *  - open imported chat without a project: muted "— Imported" (projectId null)
 *  - open native standalone / New chat without a project: muted "No project" (projectId null)
 *  - open chat assigned to a project folder: that project, shown normally
 *  - no open chat: the active workspace project (or "No project")
 */
export function projectPillState({ thread = null, projects = [], activeProjectId = null } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const byId = (id) => (id ? list.find((p) => p && p.id === id) || null : null);
  if (thread) {
    const own = byId(thread.projectId);
    if (thread.importedFrom) {
      if (!own) {
        const src = importSourceLabel(thread.importedFrom);
        return { label: IMPORTED_PILL_LABEL, muted: true, imported: true, projectId: null, tip: `Imported ${src} chat — not in a project folder. Click to switch project.` };
      }
      return { label: own.name, muted: false, imported: true, projectId: own.id, tip: "Switch project" };
    }
    if (!own) {
      return { label: "No project", muted: true, imported: false, projectId: null, tip: "Standalone chat — not in a project folder. Click to link it to a project." };
    }
    return { label: own.name, muted: false, imported: false, projectId: own.id, tip: "Switch project" };
  }
  const act = byId(activeProjectId);
  return { label: act?.name || "No project", muted: !act, imported: false, projectId: act?.id || null, tip: "Switch project" };
}

/**
 * chatHeaderModel({ thread, projects, newChat, activeProjectId }) -> { title, tag, tagKind, tip, empty }
 * tagKind: "import" (source CLI), "project" (native chat in a project) or "" (no tag).
 */
export function chatHeaderModel({ thread = null, projects = [], newChat = false, activeProjectId = null } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const proj = (id) => (id ? list.find((p) => p && p.id === id) || null : null);
  if (!thread) {
    const p = proj(activeProjectId);
    return { title: "New chat", tag: newChat && p ? p.name : "", tagKind: newChat && p ? "project" : "", tip: "New chat", empty: true };
  }
  const title = String(thread.title || "").trim() || "Untitled chat";
  if (thread.importedFrom) {
    const tag = importSourceLabel(thread.importedFrom);
    return { title, tag, tagKind: "import", tip: `${title} · imported from ${tag}`, empty: false };
  }
  const p = proj(thread.projectId);
  return { title, tag: p ? p.name : "", tagKind: p ? "project" : "", tip: p ? `${title} · ${p.name}` : title, empty: false };
}

// v1.2.30 auto-fork on reply: the chat box hints that replying to an imported (read-only live mirror) chat forks it
// into a new native Hivemind chat; native chats keep the normal placeholder.
export const COMPOSER_PLACEHOLDER = "Message Queen Bee or type /g /o /a /f /n...";
export const IMPORTED_FORK_PLACEHOLDER = "Reply to fork into a new Hivemind chat…";
/** The chat input placeholder for the open thread. */
export function composerPlaceholder(thread = null) {
  return thread && thread.importedFrom ? IMPORTED_FORK_PLACEHOLDER : COMPOSER_PLACEHOLDER;
}
