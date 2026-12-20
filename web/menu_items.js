// v1.2.2 context-menu definitions for every surface. Pure functions: each takes the clicked object plus an `ctx` of
// app actions and returns context_menu.js items, so the exact menus (labels, order, enabled state, which action each
// item calls) are unit-tested without a DOM. app.js supplies the real ctx.

/** Mirror of server/local_open.mjs BLOCKED_EXTENSIONS (a test keeps both lists identical). */
export const BLOCKED_OPEN_EXTENSIONS = Object.freeze([
  ".exe", ".bat", ".cmd", ".com", ".msi", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".scr", ".pif", ".hta", ".reg", ".lnk",
  ".msp", ".mst", ".cpl", ".msc", ".jar", ".psm1", ".psd1", ".ps1xml", ".wsh", ".ws", ".scf", ".url", ".application",
  ".appref-ms", ".settingcontent-ms", ".gadget", ".inf", ".chm", ".dll", ".sys", ".vb", ".appx", ".msix", ".appxbundle", ".msixbundle",
  ".py", ".pyw", ".pyz", ".sh", ".wsc", ".sct", ".xll", ".library-ms", ".search-ms", ".diagcab", ".theme", ".themepack", ".website",
  ".xlsm", ".docm", ".pptm", ".iso", ".img", ".vhd", ".vhdx", ".appinstaller", ".jnlp", ".ps2", ".psc1", ".msh", ".command", ".app", ".pkg", ".desktop", ".appimage",
]);
export function blockedForOpen(p) {
  const name = String(p ?? "").replace(/[. ]+$/, "").split(/[\\/]/).pop() || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && BLOCKED_OPEN_EXTENSIONS.includes(name.slice(dot).toLowerCase());
}
const fileName = (p) => String(p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(p ?? "");
const call = (fn, ...a) => () => fn?.(...a);

// 1. Threads (#threadList items)
export function threadMenu(t, ctx) {
  const projects = ctx.projects?.() || [];
  const projectName = t.projectId ? projects.find((p) => p.id === t.projectId)?.name || "" : "";
  return [
    { label: "Open", icon: "→", action: call(ctx.openThread, t) },
    { label: "Split into side pane", icon: "◫", action: call(ctx.splitThread, t) },
    "-",
    { label: t.pinned ? "Unpin" : "Pin", icon: t.pinned ? "✧" : "✦", action: call(ctx.updateThread, t, { pinned: !t.pinned }) },
    { label: t.unread ? "Mark as read" : "Mark as unread", icon: t.unread ? "○" : "●", action: call(ctx.updateThread, t, { unread: !t.unread }) },
    { label: "Rename", icon: "✎", hint: "F2", action: call(ctx.renameThread, t) },
    { label: "Fork thread", icon: "⑂", action: call(ctx.forkThread, t) },
    {
      label: "Move to project", icon: "⇄",
      submenu: [
        ...projects.map((p) => ({ label: p.name, checked: p.id === t.projectId, disabled: p.id === t.projectId, action: call(ctx.updateThread, t, { projectId: p.id }) })),
        ...(t.projectId ? ["-", { label: "No project", icon: "∅", action: call(ctx.updateThread, t, { projectId: null }) }] : []),
      ],
    },
    {
      label: "Copy", icon: "⧉",
      submenu: [
        { label: "Thread name", action: call(ctx.copy, t.title || "", "thread name") },
        { label: "Thread ID", action: call(ctx.copy, t.id, "thread ID") },
        { label: "Project name", disabled: !projectName, action: call(ctx.copy, projectName, "project name") },
      ],
    },
    // v1.2.3 Wave 2: <thread-title>.md with timestamps, speaker labels and message bodies
    { label: "Export as Markdown", icon: "⤓", title: "Download this chat as a .md file", action: call(ctx.exportMarkdown, t) },
    // v1.2.8 Antigravity Catch-Up Handoff: writes <dataDir>/handoff/<id>.md, copies a 1-line "catch up" prompt
    { label: "Copy Catch-Up for Antigravity", icon: "⇢", title: "Save this chat's Hivemind turns as a catch-up file and copy a prompt for Antigravity", action: call(ctx.copyHandoff, t) },
    "-",
    { label: t.archived ? "Unarchive" : "Archive", icon: "▤", action: call(ctx.updateThread, t, { archived: !t.archived }) },
    { label: "Delete", icon: "✕", danger: true, action: call(ctx.deleteThread, t) },
  ];
}

// 2. Projects (#threadList li.proj-group rows, v1.2.18 merged sidebar)
export function projectMenu(p, ctx) {
  return [
    { label: "New chat in project", icon: "+", action: call(ctx.newChatInProject, p.id) },
    { label: p.pinned ? "Unpin project" : "Pin project", icon: p.pinned ? "✧" : "✦", action: call(ctx.updateProject, p, { pinned: !p.pinned }) },
    { label: "Open in File Explorer", icon: "📂", action: call(ctx.openExplorer, p.path, p.id) },
    { label: "Project settings", icon: "⚙", action: call(ctx.projectSettings, p) },
    { label: "Copy path", icon: "⧉", action: call(ctx.copy, p.path, "project path") },
    // v1.2.5: no pane toggle here any more: clicking a project only selects it and opens its latest thread.
    "-",
    { label: "Remove project", icon: "✕", danger: true, title: "Removes it from this list only — files on disk are never touched", action: call(ctx.removeProject, p) },
  ];
}

// 3. Local file & folder links in chat ([data-link-kind="file"])
export function fileLinkMenu(target, ctx) {
  const blocked = blockedForOpen(target);
  return [
    { label: "Show in Explorer", icon: "📂", action: call(ctx.openExplorer, target) },
    { label: "Open in Default app", icon: "↗", disabled: blocked, title: blocked ? "Executables and scripts are never opened from chat" : "", action: call(ctx.openDefault, target) },
    { label: "Attach as context", icon: "+", action: call(ctx.attachContext, target) },
    "-",
    {
      label: "Copy", icon: "⧉",
      submenu: [
        { label: "Copy path", action: call(ctx.copy, target, "path") },
        { label: "Copy filename", action: call(ctx.copy, fileName(target), "filename") },
        { label: "Copy file contents", action: call(ctx.copyFileContents, target) },
      ],
    },
  ];
}

// 4. Images in chat ([data-link-kind="image"] links and img.att-img thumbnails)
export function imageMenu(target, ctx) {
  return [
    { label: "Open in Side Panel", icon: "◫", action: call(ctx.openSidePanel, target) },
    { label: "Annotate / Sketch in side panel", icon: "✎", action: call(ctx.annotateSidePanel, target) }, // v1.2.18 Wave 3
    { label: "Open in File Explorer", icon: "📂", action: call(ctx.openExplorer, target) },
    { label: "Open in Default app", icon: "↗", action: call(ctx.openDefault, target) },
    { label: "Attach as context", icon: "+", action: call(ctx.attachContext, target) },
    "-",
    { label: "Copy path", icon: "⧉", action: call(ctx.copy, target, "path") },
    { label: "Save as…", icon: "⤓", action: call(ctx.saveImage, target) },
  ];
}

// 5. Web links in chat ([data-link-kind="web"])
export function webLinkMenu(url, ctx) {
  return [
    { label: "Open in Browser", icon: "↗", action: call(ctx.openExternal, url) },
    // v1.2.22: http(s) links can open in Hivemind's own interactive Browser tab
    ...(/^https?:\/\//i.test(String(url)) && ctx.openInBrowser ? [{ label: "Open in Built-in Browser", icon: "🌐", action: call(ctx.openInBrowser, url) }] : []),
    { label: "Copy link", icon: "⧉", action: call(ctx.copy, url, "link") },
  ];
}

// 6. Chat messages & code blocks. msg: { text, index, code?, role?, canRegenerate? }
export function messageMenu(msg, ctx) {
  const editable = msg.role === "user" && Number.isInteger(msg.index);
  const regenerable = Boolean(msg.canRegenerate) && Number.isInteger(msg.index);
  const canRead = Boolean(ctx.readAloud && String(msg.text || "").trim());
  const isReading = Boolean(canRead && msg.id && ctx.readingId?.() === msg.id);
  return [
    ...(msg.code != null ? [{ label: "Copy code block", icon: "⧉", action: call(ctx.copy, msg.code, "code block") }] : []),
    { label: "Copy message", icon: "⧉", action: call(ctx.copy, msg.text || "", "message") },
    ...(canRead ? [{ label: isReading ? "Stop reading aloud" : "Read aloud", icon: isReading ? "⏹" : "🔊", action: () => (isReading ? ctx.stopReadAloud?.() : ctx.readAloud(msg.id || `idx_${msg.index}`, msg.text || "")) }] : []),
    { label: "Quote into composer", icon: "❝", action: call(ctx.quote, msg.text || "") },
    // v1.2.5: edit an earlier user message and rerun the conversation from there
    ...(editable ? [{ label: "Edit & Resend", icon: "✎", disabled: ctx.isBusy?.() === true, title: ctx.isBusy?.() === true ? "Queen Bee is still working on this thread" : "Edit this message, drop everything after it and ask Queen Bee again", action: call(ctx.editResend, msg.index) }] : []),
    // v1.3.0: regenerate a Queen / assistant / Direct reply from its preceding user prompt
    ...(regenerable ? [{ label: "Regenerate reply", icon: "↻", disabled: ctx.isBusy?.() === true, title: ctx.isBusy?.() === true ? "Queen Bee is still working on this thread" : "Re-run the preceding prompt to generate a new reply", action: call(ctx.regenerate, msg.index) }] : []),
    "-",
    { label: "Fork thread from here", icon: "⑂", disabled: !Number.isInteger(msg.index), action: call(ctx.forkFrom, msg.index) },
  ];
}

// 7. Bees (Queen / Queued / Buzzing / Finished cards)
const BEE_ACTIVE = { working: "Stop bee", queued: "Cancel bee", starting: "Cancel bee" };
export function beeMenu(w, ctx) {
  const summary = String(w.summary || w.output || w.error || w.task || "").trim();
  return [
    { label: "Inspect bee", icon: "⌕", action: call(ctx.inspectBee, w) },
    // v1.2.2: selects this bee in the composer's "🐝 Steer a Bee" dropdown and focuses #composer.
    { label: "Steer / Follow-up", icon: "🐝", hidden: !BEE_ACTIVE[w.status], title: w.status === "working" ? "Queue a follow-up or interrupt & steer this bee" : "Append instructions to this queued bee's brief", action: call(ctx.steerBee, w) },
    { label: BEE_ACTIVE[w.status] || "Stop bee", icon: "■", danger: true, hidden: !BEE_ACTIVE[w.status], action: call(ctx.stopBee, w) },
    "-",
    { label: "Copy bee ID", icon: "⧉", action: call(ctx.copy, w.id, "bee ID") },
    { label: "Copy summary", icon: "⧉", disabled: !summary, action: call(ctx.copy, summary, "summary") },
  ];
}

// 8. Dock panel headers (.dock-head)
const RAIL_LABEL = { null: "Icons only (64 px rail)", icon64: "Slim rail (40 px)", slim40: "Full width" };
/** v1.2.34 "Auto-hide" toggle of the sidebar / edge column a panel sits in, or null when it is not at an edge. */
export function autoHideItem(panelId, ctx) {
  const on = ctx.autoHideState?.(panelId);
  return typeof on === "boolean" ? { label: "Auto-hide", icon: "⇥", checked: on, title: "Tuck this side away; move the mouse to the edge to slide it out", action: call(ctx.toggleAutoHide, panelId) } : null;
}
export function panelMenu(panelId, ctx) {
  const locked = Boolean(ctx.isLocked?.());
  const raw = ctx.paneState?.(panelId); const st = raw && typeof raw === "object" ? raw : {};
  const docked = Array.isArray(ctx.dockedPanels?.()) ? ctx.dockedPanels() : [];
  const chatPane = String(panelId).startsWith("chat:");
  const lockTip = locked ? "Unlock the layout to rearrange panels" : "";
  let bg = null; try { bg = ctx.panelBackground?.(panelId) || null; } catch { bg = null; } // v1.2.30 "Background ▸"
  const ah = autoHideItem(panelId, ctx); // v1.2.34 (only for panels in an edge column)
  return [
    ...(bg ? [bg, "-"] : []),
    { label: "Pop out window ↗", icon: "↗", hidden: chatPane, action: call(ctx.popout, panelId) },
    { label: locked ? "Unlock Layout" : "Lock Layout", icon: locked ? "🔓" : "🔒", action: call(ctx.setLocked, !locked) },
    { label: "Close panel", icon: "×", disabled: locked, title: locked ? "Unlock the layout to close panels" : "", action: call(ctx.closePanel, panelId) },
    "-",
    // v1.2.3: dock closed to an edge tab, 26 px strip, rail steps for list panes, docked list, undo
    { label: "Dock closed (edge tab)", icon: "⇤", hint: "Ctrl+Middle", disabled: locked, title: lockTip || "Close it to a small tab on the edge — click the tab to bring it back at its old size", action: call(ctx.dockPanel, panelId) },
    { label: st.collapsed ? "Expand strip" : "Collapse to strip", icon: st.collapsed ? "▭" : "▬", disabled: locked, title: lockTip, action: call(ctx.collapsePanel, panelId, !st.collapsed) },
    { label: RAIL_LABEL[st.rail || null] || "Icons only (64 px rail)", icon: "▥", hidden: !st.canRail, disabled: locked, title: lockTip || "Width steps: full → icons (64 px) → slim (40 px)", action: call(ctx.stepRail, panelId) },
    {
      label: "Show docked panels", icon: "⇥", disabled: !docked.length,
      submenu: docked.length ? docked.map((d) => ({ label: d.label, action: call(ctx.openDocked, d.path) })) : [{ label: "Nothing docked", disabled: true }],
    },
    ...(ah ? [ah] : []),
    { label: "Undo layout", icon: "↶", hint: "Ctrl+Z", disabled: locked || ctx.canUndoLayout?.() === false, action: call(ctx.undoLayout) },
    "-",
    { label: "Reset Layout", icon: "↺", danger: true, action: call(ctx.resetLayout) },
  ];
}

// ------------------------------------------------------------------ v1.2.5 menus (never the white native WebView2 menu)

// 9. Text fields & selected text: optional offline spelling suggestions + the dark Cut / Copy / Paste / Select All menu.
export function spellMenuItems(info, ctx = {}) {
  if (!info?.word) return [];
  const sugs = (Array.isArray(info.suggestions) ? info.suggestions : []).slice(0, 5);
  return [
    ...sugs.map((s) => ({ label: s, icon: "✓", strong: true, action: call(ctx.replaceSpell, info, s) })),
    ...(sugs.length ? ["-"] : []),
    { label: "Add to dictionary", icon: "+", action: call(ctx.addSpellWord, info.word) },
    { label: "Ignore", icon: "○", action: call(ctx.ignoreSpellWord, info.word) },
  ];
}

export function editMenu(st, ctx, evt = null) {
  const sel = Boolean(st?.selection); const field = Boolean(st?.editable); const ro = Boolean(st?.readOnly);
  const spell = field && !ro && typeof ctx?.spellItems === "function" ? ctx.spellItems(st, evt) : null;
  const base = [
    { label: "Cut", icon: "✂", hint: "Ctrl+X", hidden: !field, disabled: !sel || ro, action: call(ctx.cut, st) },
    { label: "Copy", icon: "⧉", hint: "Ctrl+C", disabled: !sel, action: call(ctx.copySelection, st) },
    { label: "Paste", icon: "📋", hint: "Ctrl+V", hidden: !field, disabled: ro, action: call(ctx.paste, st) },
    { label: "Select All", icon: "▣", hint: "Ctrl+A", action: call(ctx.selectAll, st) },
  ];
  if (field && !ro && typeof ctx?.fixGrammar === "function") {
    const busy = Boolean(ctx.isGrammarBusy?.());
    const hint = typeof ctx.fixGrammarHint === "function" ? ctx.fixGrammarHint() : "Alt+Shift+G";
    const canFix = busy || (typeof ctx.canFixGrammar === "function" ? ctx.canFixGrammar(st) : true);
    base.push("-", {
      label: busy ? "Cancel grammar fix" : "Fix grammar",
      icon: "A✓",
      hint,
      disabled: !canFix,
      action: call(ctx.fixGrammar, st),
    });
  }
  return Array.isArray(spell) && spell.length ? [...spell, "-", ...base] : base;
}

// 10. "Panel ›" submenu appended to specific menus (thread, message, link, bee...) inside a dock pane.
export function panelSubmenu(panelId, ctx) {
  return { label: "Panel", icon: "▦", submenu: panelMenu(panelId, ctx) };
}

// 11. Divider lines (.dock-splitter). info: { prev, next, prevTitle, nextTitle, canSwap, fixed } from the dock.
export function dividerMenu(info, ctx) {
  const locked = Boolean(ctx.isLocked?.());
  const lockTip = locked ? "Unlock the layout to rearrange panels" : "";
  const off = locked || Boolean(info?.fixed);
  const a = info?.prevTitle || "previous pane"; const b = info?.nextTitle || "next pane";
  return [
    { label: `Expand ${a}`, icon: "⇲", disabled: off, title: lockTip || `Grow ${a} by 10 %`, action: call(ctx.dividerAction, "expandPrev") },
    { label: `Shrink ${a}`, icon: "⇱", disabled: off, title: lockTip || `Shrink ${a} by 10 %`, action: call(ctx.dividerAction, "shrinkPrev") },
    { label: "Split Evenly (50 / 50)", icon: "⇹", disabled: off, title: lockTip, action: call(ctx.dividerAction, "equalize") },
    "-",
    { label: `Dock ${a} Closed`, icon: "⇤", disabled: off, title: lockTip || "Close it to an edge tab", action: call(ctx.dividerAction, "dockPrev") },
    { label: `Dock ${b} Closed`, icon: "⇥", disabled: off, title: lockTip || "Close it to an edge tab", action: call(ctx.dividerAction, "dockNext") },
    { label: "Swap Neighbours", icon: "⇄", disabled: off || info?.canSwap === false, title: lockTip, action: call(ctx.dividerAction, "swap") },
    "-",
    { label: locked ? "Unlock Layout" : "Lock Layout", icon: locked ? "🔓" : "🔒", action: call(ctx.setLocked, !locked) },
    { label: "Visual Layout Editor", icon: "▦", hint: "Alt+L", action: call(ctx.toggleLayoutEditor) },
    { label: "Reset Layout", icon: "↺", danger: true, action: call(ctx.resetLayout) },
  ];
}

// 12. Top bar / app chrome.
export function topBarMenu(ctx) {
  const locked = Boolean(ctx.isLocked?.());
  const topAh = typeof ctx?.topBarAutoHideState === "function" ? ctx.topBarAutoHideState() : null;
  return [
    { label: "Toggle Layout Editor", icon: "▦", hint: "Alt+L", action: call(ctx.toggleLayoutEditor) },
    { label: locked ? "Unlock Layout" : "Lock Layout", icon: locked ? "🔓" : "🔒", action: call(ctx.setLocked, !locked) },
    ...(typeof topAh === "boolean" ? [{ label: "Auto-hide Top Bar", icon: "⇥", checked: topAh, title: "Collapse the top bar to the top edge; hover to slide it down", action: call(ctx.toggleTopBarAutoHide) }] : []),
    { label: "Quick Search", icon: "⌕", hint: "Ctrl+K", action: call(ctx.quickSearch) },
    { label: "Settings", icon: "⚙", action: call(ctx.openSettings) },
    "-",
    { label: "Exit Hivemind Desktop", icon: "⏻", danger: true, action: call(ctx.quitApp) },
  ];
}
