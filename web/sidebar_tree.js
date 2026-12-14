// v1.2.18 merged "Projects & Threads" sidebar: the pure model behind #threadList (no DOM; runs in Node tests too).
//
//   ▾ ⬡ Hivemind (N)            native chats: project folders first (pinned first), then loose native chats
//       ▾ 📁 Project A  3  +     a project's native chats are listed ONLY inside its folder (never again loose)
//           chat …
//       loose chat …             no projectId, or a projectId whose project was removed
//   ── IMPORTED CHATS ──
//   ▾ Antigravity / Claude Code / GPT / Codex …   imported CLI chats by origin (always here, whatever their project)
//   ▸ Archived (n)

/** Pinned first, then most recently updated. */
export const byPinThenRecent = (a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));

/**
 * Build the sidebar model from app state. Returns
 *   { folders: [{ project, threads }], loose, groups: Map(origin -> threads), nativeCount, archived }
 * `folders` keeps the saved project order with pinned projects first; every non-archived thread appears exactly once.
 */
export function buildSidebarModel({ projects = [], threads = [] } = {}) {
  const list = (Array.isArray(threads) ? threads : []).filter((t) => t && typeof t === "object"); // v1.2.26 audit R2: primitives (true / 7) rendered as id-less rows
  // v1.2.26 audit R2: a null / non-object project entry (corrupted state.json) threw in the sort (`b.p.pinned`) and blanked
  // the whole sidebar, and two projects sharing one id both received the SAME thread list (every chat listed twice).
  // Non-objects are skipped and only the first project of each id is kept.
  const seenIds = new Set();
  const projs = (Array.isArray(projects) ? projects : []).filter((p) => p && typeof p === "object" && !seenIds.has(p.id) && seenIds.add(p.id)).map((p, i) => ({ p, i }))
    .sort((a, b) => (Number(Boolean(b.p.pinned)) - Number(Boolean(a.p.pinned))) || (a.i - b.i)).map((x) => x.p);
  const ids = new Set(projs.map((p) => p.id));
  const live = list.filter((t) => t && !t.archived).sort(byPinThenRecent);
  const byProject = new Map(projs.map((p) => [p.id, []]));
  const loose = []; const groups = new Map();
  for (const t of live) {
    if (t.importedFrom) { if (!groups.has(t.importedFrom)) groups.set(t.importedFrom, []); groups.get(t.importedFrom).push(t); continue; }
    if (t.projectId && ids.has(t.projectId)) byProject.get(t.projectId).push(t);
    else loose.push(t);
  }
  // v1.2.26 audit R2: a non-string importedFrom (number / boolean / object from a corrupted import) became a Map key that
  // web/app.js then called `origin.charAt()` on (TypeError -> blank sidebar). Such keys are folded into string keys.
  for (const k of [...groups.keys()]) {
    if (typeof k === "string") continue;
    const items = groups.get(k); groups.delete(k); const key = String(k);
    groups.set(key, [...(groups.get(key) || []), ...items].sort(byPinThenRecent));
  }
  const folders = projs.map((project) => ({ project, threads: byProject.get(project.id) }));
  const nativeCount = loose.length + folders.reduce((n, f) => n + f.threads.length, 0);
  const archived = list.filter((t) => t && t.archived).sort(byPinThenRecent);
  return { folders, loose, groups, nativeCount, archived };
}

/** Folder fold state: expanded unless the user folded it ("1" stored under hmd_fold_proj_<id>). */
export const projFoldKey = (id) => `hmd_fold_proj_${id}`;

/** Tooltip of a thread row's 1-click folder button. */
export function folderButtonTip(t) {
  if (t?.importedFrom) return "Copy into a Hivemind project (pick folder)";
  return t?.projectId ? "Move to another project folder" : "Turn into project (pick folder)";
}

/** Small crisp folder icon (inherits currentColor). */
export const FOLDER_SVG = '<svg class="fold-ico" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false"><path d="M1.75 4.25a1 1 0 0 1 1-1h3.2l1.4 1.5h5.9a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
