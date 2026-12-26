// FlexLayout docking model (pure: no DOM, no globals). Shared by the browser dock engine (web/flex_dock.js) and the
// server's settings validation (server/state_store.mjs), so a layout the UI can build is exactly a layout the server
// accepts.
//
// Tree nodes:
//   split: { type: "row" | "col", sizes: number[] (percent, sum 100), children: Node[] }
//   tabs:  { type: "tabs", active: "<panelId>", panels: ["chat", "diffs", ...] }
// v1.2.3 (layout v2) optional node flags, written only when set (so v1 trees stay byte-identical):
//   closed: true      docked fully closed (keeps its place; an edge tab brings it back)   back: saved size (%) while closed
//   collapsed: true   tabs only: a 26 px title strip                                       rail: "icon64" | "slim40" (tabs, rows)
//   px: 20..4000      whole-pixel fixed size along the parent split
// Dynamic chat-thread panes use ids "chat:<threadId>" (multi-chat panes) next to the 15 fixed PANEL_IDS (v1.2.22: + "browser", v1.2.24: + "plan").
// v1.2.18: the old separate "projects" panel merged into "threads" (Projects & Threads); saved trees naming "projects"
// are migrated by migrateLegacyPanels() (renamed to "threads", or dropped when "threads" is already in the tree).
// Every panel id appears at most once in a tree. Trees are never mutated in place: every operation returns a new,
// normalized tree (empty tab stacks removed, single-child splits collapsed, same-direction splits flattened).

export const PANEL_IDS = Object.freeze(["threads", "metrics", "chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media", "charts", "models", "protocol", "bees", "commands"]);
export const PANEL_TITLES = Object.freeze({
  threads: "Projects & Threads", metrics: "System Metrics", chat: "Chat", plan: "Plan", diffs: "Diffs", terminal: "CLI Terminal", browser: "Browser",
  board: "Studio", arcade: "Arcade", scheduled: "Scheduled", sketch: "Sketchpad", media: "Media", charts: "Live Usage", models: "Model Controls", protocol: "Protocol & Wave", bees: "Bees",
  commands: "Commands",
});
/** v1.2: the slash-commands strip docks as a short pane directly above the Chat stack. */
export const COMMANDS_PANEL = "commands";
/** Center-stage panels (the top-bar tabs). */
export const STAGE_PANELS = Object.freeze(["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]);
/** v1.3.12: Right-sidebar docked modules (Concept 2 — self-contained tab-free boxes, never tab-stacked). Left sidebar ("threads") is intentionally excluded and untouched. */
export const SIDEBAR_MODULE_PANELS = Object.freeze(["charts", "protocol", "models", "bees", "metrics"]);
export const isSidebarModule = (id) => SIDEBAR_MODULE_PANELS.includes(id);
/** v1.3.24: every sidebar panel (left Projects & Threads + the right-sidebar modules). A sidebar is NEVER removed from
 *  the layout: its most-closed state is docked shut (edge tab) - a "remove" (× / Close panel) docks it instead. */
export const SIDEBAR_PANELS = Object.freeze(["threads", ...SIDEBAR_MODULE_PANELS]);
export const isSidebarPanel = (id) => SIDEBAR_PANELS.includes(id);
/** v1.3.24: the only panel a pane-close gesture (Ctrl+middle-click -> flex_dock "closePane") may remove. */
export const GESTURE_CLOSABLE_PANELS = Object.freeze(["browser"]);
/** v1.3.24: Chat is on screen (the Chat tab): its stack is open, not collapsed and shows Chat. */
export function chatOnScreen(tree) { return visiblePanels(tree).includes("chat") && !isPanelClosed(tree, "chat"); }
/** v1.3.24: Chat's stack is still open and expanded (a tab switch inside it is fine; removed / docked / collapsed is not). */
function chatStackOpen(tree) { const f = findTabs(tree, "chat"); return Boolean(f) && !isPanelClosed(tree, "chat") && !(f.node.collapsed && f.path.length); }

/**
 * v1.2.1: a Commands-only tab stack sitting directly above a stack holding Chat (in a column split) is rendered
 * ATTACHED: one slim inline strip right above the chat composer instead of its own pane. `node` is the split, `i` the
 * index of the Commands stack. The tree itself is unchanged, so dragging the strip out (or back) is a normal move.
 */
export function attachesCommands(node, i) {
  if (!isObj(node) || node.type !== "col" || !Array.isArray(node.children)) return false;
  const a = node.children[i]; const b = node.children[i + 1];
  return a?.type === "tabs" && a.panels.length === 1 && a.panels[0] === COMMANDS_PANEL && b?.type === "tabs" && b.panels.includes("chat");
}
/** True when the tree shows the Commands strip attached above the chat composer. */
export function commandsAttached(tree) {
  let hit = false;
  const walk = (n) => { if (hit || !n || n.type === "tabs") return; n.children.forEach((c, i) => { if (attachesCommands(n, i)) hit = true; walk(c); }); };
  walk(tree);
  return hit;
}
/**
 * v1.2.1: a stack of 2+ center-stage panels (and nothing else) is switched from the top-bar tabs only, so the dock
 * hides its redundant inner tab bar. A stage panel split out on its own (or mixed with other panels) keeps its header.
 */
export const isMergedStage = (node) => isObj(node) && node.type === "tabs" && node.panels.length > 1 && node.panels.every((p) => STAGE_PANELS.includes(p));
export const ZONES = Object.freeze(["left", "right", "top", "bottom", "center"]);
export const ZONE_LABELS = Object.freeze({ left: "Left Split", right: "Right Split", top: "Top Split", bottom: "Bottom Split", center: "Stack as Tab" });
/** Drop target id meaning "the edge of the whole dock" (wraps the root). */
export const ROOT_TARGET = "__root__";
export const MAX_DEPTH = 8;
export const MAX_CHILDREN = 12;
/** Alias used by the docking review: most children one split may hold. */
export const MAX_PER_SPLIT = MAX_CHILDREN;
export const MAX_PROFILES = 40;
export const PROFILE_NAME_MAX = 48;
export const LAYOUT_EXPORT_FORMAT = "hivemind-desktop-layout";

const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
/** v1.2.3 multi-chat panes: "chat:<threadId>" (a thread opened in its own docked pane). */
export const CHAT_PANE_PREFIX = "chat:";
export const MAX_CHAT_PANES = 6;
const CHAT_PANE_RE = /^chat:[A-Za-z0-9_.-]{1,64}$/;
export const isChatPane = (id) => typeof id === "string" && CHAT_PANE_RE.test(id);
export const chatPaneId = (threadId) => `${CHAT_PANE_PREFIX}${threadId}`;
export const threadOfPane = (id) => (isChatPane(id) ? id.slice(CHAT_PANE_PREFIX.length) : null);
/** Any id that may live in a tree: one of the 14 panels or a chat-thread pane. */
export const isPanelId = (id) => PANEL_IDS.includes(id) || isChatPane(id);
export const panelTitle = (id, threadTitle) => PANEL_TITLES[id] || (isChatPane(id) ? `Chat · ${threadTitle || threadOfPane(id)}` : String(id));
const known = isPanelId;
export const RAIL_KINDS = Object.freeze(["icon64", "slim40"]);

/** Monotonic LIFO sequence stamp for docked-closed panes (last docked -> first restored). */
let dockOrderSeq = 0;
function nextDockOrder() {
  const now = Date.now();
  dockOrderSeq = Math.max(now, dockOrderSeq + 1);
  return dockOrderSeq;
}

/** Copy the v2 flags of `src` onto `out` (only valid ones; tabs-only flags only for tabs). */
function copyFlags(src, out) {
  if (src.closed === true) {
    out.closed = true;
    const b = Number(src.back); if (Number.isFinite(b) && b > 0 && b <= 100) out.back = Math.round(b * 1000) / 1000;
    const d = Number(src.dockedAt); if (Number.isFinite(d) && d > 0) out.dockedAt = Math.floor(d);
  }
  if (out.type === "tabs") {
    if (src.collapsed === true) out.collapsed = true;
    if (RAIL_KINDS.includes(src.rail)) out.rail = src.rail;
  }
  if (Number.isInteger(src.px) && src.px >= 20 && src.px <= 4000) out.px = src.px;
  return out;
}
const hasFlags = (n) => Boolean(n.closed || n.px);
/** A node shows on screen: not closed itself and (for splits) at least one child shows. */
export function isOpenNode(n) {
  if (!n || n.closed) return false;
  return n.type === "tabs" ? true : n.children.some(isOpenNode);
}
const round = (n) => Math.round(n * 1000) / 1000;
const clone = (v) => JSON.parse(JSON.stringify(v));

export const tabsNode = (panels, active = panels[0]) => ({ type: "tabs", active, panels: [...panels] });
export const splitNode = (type, children, sizes) => ({ type, sizes: sizes ? [...sizes] : children.map(() => 100 / children.length), children });

function scale100(sizes) {
  const ok = sizes.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const fallback = ok.every((s) => s === 0);
  const vals = fallback ? ok.map(() => 1) : ok.map((s) => (s === 0 ? Math.max(1e-3, Math.min(...ok.filter((x) => x > 0))) : s));
  const tot = vals.reduce((a, b) => a + b, 0);
  return vals.map((s) => round((s / tot) * 100));
}

/** v1.2.18: retired panel ids and the panel that replaced them. */
export const LEGACY_PANEL_ALIASES = Object.freeze({ projects: "threads" });
const legacyTarget = (p) => (typeof p === "string" && Object.prototype.hasOwnProperty.call(LEGACY_PANEL_ALIASES, p) ? LEGACY_PANEL_ALIASES[p] : null);
/**
 * v1.2.18: rewrite retired panel ids in a (raw, possibly unvalidated) tree. A retired id becomes its replacement when
 * the tree does not already hold it, otherwise it is dropped; tab stacks / splits left empty are removed with their
 * sizes, so a saved layout never ends up with an empty or broken pane. Trees without retired ids are returned as-is.
 */
export function migrateLegacyPanels(tree) {
  if (!isObj(tree)) return tree;
  const raw = listPanelsRaw(tree);
  if (!raw.some(legacyTarget)) return tree;
  const taken = new Set(raw.filter((p) => !legacyTarget(p)));
  const walk = (n) => {
    if (!isObj(n)) return n;
    if (n.type === "tabs") {
      if (!Array.isArray(n.panels)) return n;
      const panels = [];
      for (const p of n.panels) {
        const to = legacyTarget(p);
        if (!to) { panels.push(p); continue; }
        if (taken.has(to)) continue;
        taken.add(to); panels.push(to);
      }
      if (!panels.length) return null;
      const out = { ...n, panels };
      const act = legacyTarget(n.active);
      if (act) out.active = panels.includes(act) ? act : panels[0];
      return out;
    }
    if (!Array.isArray(n.children)) return n;
    const children = []; const sizes = [];
    n.children.forEach((c, i) => { const m = walk(c); if (m) { children.push(m); sizes.push(Array.isArray(n.sizes) ? n.sizes[i] : undefined); } });
    if (!children.length) return null;
    return { ...n, children, ...(Array.isArray(n.sizes) ? { sizes } : {}) };
  };
  return walk(clone(tree));
}

/** Normalize any (possibly sloppy) tree. Unknown / duplicate panels are dropped. Returns null when nothing is left. */
export function normalizeTree(node, seen) {
  return seen ? normTree(node, seen) : normTree(migrateLegacyPanels(node), new Set());
}
function normTree(node, seen) {
  if (!isObj(node)) return null;
  if (node.type === "tabs") {
    const panels = [];
    for (const p of Array.isArray(node.panels) ? node.panels : []) if (known(p) && !seen.has(p)) { seen.add(p); panels.push(p); }
    if (!panels.length) return null;
    return copyFlags(node, { type: "tabs", active: panels.includes(node.active) ? node.active : panels[0], panels });
  }
  if (node.type !== "row" && node.type !== "col") return null;
  const kids = []; const sizes = [];
  const src = Array.isArray(node.children) ? node.children : [];
  const raw = scale100(src.map((_, i) => Number(node.sizes?.[i])));
  src.forEach((c, i) => {
    const n = normTree(c, seen);
    if (!n) return;
    if (n.type === node.type && !hasFlags(n)) { // flatten same-direction nesting (not a closed / fixed-px group)
      n.children.forEach((cc, j) => { kids.push(cc); sizes.push((raw[i] * n.sizes[j]) / 100); });
    } else { kids.push(n); sizes.push(raw[i]); }
  });
  if (!kids.length) return null;
  if (kids.length === 1) {
    const only = kids[0];
    if (node.closed === true && !only.closed) {
      only.closed = true;
      if (Number.isFinite(node.back)) only.back = node.back;
      if (Number.isFinite(node.dockedAt) && node.dockedAt > 0) only.dockedAt = node.dockedAt;
    }
    return only;
  }
  return copyFlags(node, { type: node.type, sizes: scale100(sizes), children: kids });
}

/** Strict validation (server side / imports): throws a readable Error, returns the normalized tree. */
export function validateTree(input) {
  const tree = migrateLegacyPanels(input); // v1.2.18: "projects" -> "threads"
  const seen = new Set();
  const flags = (n) => {
    for (const k of ["closed", "collapsed"]) if (k in n && typeof n[k] !== "boolean") throw new Error(`layout node '${k}' must be true or false`);
    if ("back" in n && !(Number.isFinite(n.back) && n.back > 0 && n.back <= 100)) throw new Error("layout node 'back' must be a size between 0 and 100");
    if ("rail" in n && !RAIL_KINDS.includes(n.rail)) throw new Error(`layout node 'rail' must be ${RAIL_KINDS.join(" or ")}`);
    if ("px" in n && !(Number.isInteger(n.px) && n.px >= 20 && n.px <= 4000)) throw new Error("layout node 'px' must be a whole number of pixels (20-4000)");
    if (n.type !== "tabs" && ("collapsed" in n || "rail" in n)) throw new Error("only tab stacks can be collapsed or shown as a rail");
  };
  const walk = (n, depth) => {
    if (!isObj(n)) throw new Error("layout node must be an object");
    if (depth > MAX_DEPTH) throw new Error(`layout is nested deeper than ${MAX_DEPTH} levels`);
    flags(n);
    if (n.type === "tabs") {
      if (!Array.isArray(n.panels) || !n.panels.length || n.panels.length > PANEL_IDS.length + MAX_CHAT_PANES) throw new Error("tabs.panels must be a non-empty list of panel ids");
      for (const p of n.panels) {
        if (!known(p)) throw new Error(`unknown panel id '${String(p).slice(0, 40)}'`);
        if (seen.has(p)) throw new Error(`panel '${p}' appears twice`);
        seen.add(p);
      }
      if (n.active !== undefined && !n.panels.includes(n.active)) throw new Error("tabs.active must be one of its panels");
      return;
    }
    if (n.type !== "row" && n.type !== "col") throw new Error("layout node type must be row, col or tabs");
    if (!Array.isArray(n.children) || !n.children.length || n.children.length > MAX_CHILDREN) throw new Error(`split children must be a list of 1-${MAX_CHILDREN} nodes`);
    if (!Array.isArray(n.sizes) || n.sizes.length !== n.children.length || !n.sizes.every((s) => Number.isFinite(s) && s > 0 && s <= 1e6)) throw new Error("split sizes must be positive numbers, one per child");
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(tree, 1);
  if (listPanelsRaw(tree).filter(isChatPane).length > MAX_CHAT_PANES) throw new Error(`at most ${MAX_CHAT_PANES} chat-thread panes`);
  const out = normalizeTree(tree);
  if (!out) throw new Error("layout must contain at least one panel");
  return out;
}

function listPanelsRaw(n, out = []) { if (isObj(n)) { if (n.type === "tabs") out.push(...(Array.isArray(n.panels) ? n.panels : [])); else if (Array.isArray(n.children)) n.children.forEach((c) => listPanelsRaw(c, out)); } return out; }
export function listPanels(tree) {
  const out = [];
  const walk = (n) => { if (!n) return; if (n.type === "tabs") out.push(...n.panels); else n.children.forEach(walk); };
  walk(tree);
  return out;
}
export const hasPanel = (tree, id) => listPanels(tree).includes(id);
/** Panels shown right now (the active tab of every open, expanded stack; the root always shows). */
export function visiblePanels(tree) {
  const out = [];
  const walk = (n, root) => { if (!n || (!root && n.closed)) return; if (n.type === "tabs") { if (!n.collapsed || root) out.push(n.active); } else n.children.forEach((c) => walk(c, false)); };
  walk(tree, true);
  return out;
}
/** Closed (docked) stacks: [{ path, panels, node }] in tree order, outermost closed node only. */
export function closedNodes(tree) {
  const out = [];
  const walk = (n, path) => {
    if (!n) return;
    if (path.length && !isOpenNode(n)) { out.push({ path, node: n, panels: listPanels(n) }); return; }
    if (n.type !== "tabs") n.children.forEach((c, i) => walk(c, [...path, i]));
  };
  walk(tree, []);
  return out;
}
export const closedPanels = (tree) => closedNodes(tree).flatMap((c) => c.panels);

/** Locate the tab stack holding `panelId`: { node, parent, index, path } (path = child indexes from the root). */
export function findTabs(tree, panelId) {
  let hit = null;
  const walk = (n, parent, index, path) => {
    if (hit || !n) return;
    if (n.type === "tabs") { if (n.panels.includes(panelId)) hit = { node: n, parent, index, path }; return; }
    n.children.forEach((c, i) => walk(c, n, i, [...path, i]));
  };
  walk(tree, null, -1, []);
  return hit;
}

export function nodeAt(tree, path) {
  let n = tree;
  for (const i of path || []) { if (!n || n.type === "tabs") return null; n = n.children[i]; }
  return n || null;
}

/** Remove a panel (closing it from the layout). Returns the new tree, or null when it was the last panel - or when
 *  removing it would leave no open pane on screen (v1.2.3: same "at least one pane stays open" rule as dock / resize). */
export function removePanel(tree, panelId) {
  const t = clone(tree);
  const f = findTabs(t, panelId);
  if (!f) return normalizeTree(t);
  f.node.panels = f.node.panels.filter((p) => p !== panelId);
  if (f.node.active === panelId) f.node.active = f.node.panels[0];
  const next = normalizeTree(t);
  if (!next || !isOpenNode(next)) return null; // only docked (closed) stacks would be left: blank dock
  return next;
}

/** v1.2.3: true when a tree breaks the structural limits validateTree enforces (MAX_DEPTH levels, MAX_PER_SPLIT children). */
export function exceedsLimits(tree) {
  const walk = (n, depth) => {
    if (!n) return false;
    if (depth > MAX_DEPTH) return true;
    if (n.type === "tabs") return false;
    if ((n.children || []).length > MAX_PER_SPLIT) return true;
    return n.children.some((c) => walk(c, depth + 1));
  };
  return walk(tree, 1);
}

/** Stack `panelId` as a tab in the stack holding `targetId` (optionally at `index`) and make it active.
 *  v1.2.3: a drop that would break MAX_DEPTH / MAX_PER_SPLIT is refused - the SAME `tree` object comes back. */
export function tabDrop(tree, panelId, targetId, index = -1) {
  const out = tabDropRaw(tree, panelId, targetId, index);
  return out && exceedsLimits(out) ? tree : out;
}
function tabDropRaw(tree, panelId, targetId, index = -1) {
  if (!known(panelId)) throw new Error(`unknown panel '${panelId}'`);
  const t = clone(tree);
  const dst = findTabs(t, targetId);
  if (!dst) throw new Error(`drop target '${targetId}' is not in the layout`);
  const src = findTabs(t, panelId);
  if (src) {
    src.node.panels = src.node.panels.filter((p) => p !== panelId);
    if (src.node.active === panelId) src.node.active = src.node.panels[0];
  }
  const at = index >= 0 && index <= dst.node.panels.length ? index : dst.node.panels.length;
  dst.node.panels.splice(at, 0, panelId);
  dst.node.active = panelId;
  return normalizeTree(t);
}

/** Split the stack holding `targetId` (or the whole dock for ROOT_TARGET) and put `panelId` on the `zone` side.
 *  v1.2.3: a drop that would break MAX_DEPTH / MAX_PER_SPLIT is refused - the SAME `tree` object comes back. */
export function splitDrop(tree, panelId, targetId, zone) {
  if (zone === "center") return tabDrop(tree, panelId, targetId);
  const out = splitDropRaw(tree, panelId, targetId, zone);
  return out && exceedsLimits(out) ? tree : out;
}
function splitDropRaw(tree, panelId, targetId, zone) {
  if (!["left", "right", "top", "bottom"].includes(zone)) throw new Error(`unknown drop zone '${zone}'`);
  if (!known(panelId)) throw new Error(`unknown panel '${panelId}'`);
  const t = clone(tree);
  const src = findTabs(t, panelId);
  const dir = zone === "left" || zone === "right" ? "row" : "col";
  const first = zone === "left" || zone === "top";
  const fresh = tabsNode([panelId]);
  if (targetId === ROOT_TARGET) {
    if (src) { src.node.panels = src.node.panels.filter((p) => p !== panelId); if (src.node.active === panelId) src.node.active = src.node.panels[0]; }
    const rest = normalizeTree(t);
    if (!rest) return fresh;
    return normalizeTree(splitNode(dir, first ? [fresh, rest] : [rest, fresh], first ? [28, 72] : [72, 28]));
  }
  const dst = findTabs(t, targetId);
  if (!dst) throw new Error(`drop target '${targetId}' is not in the layout`);
  if (src && src.node === dst.node && dst.node.panels.length === 1) return normalizeTree(t); // splitting a pane by itself: no-op
  if (src) { src.node.panels = src.node.panels.filter((p) => p !== panelId); if (src.node.active === panelId) src.node.active = src.node.panels[0]; }
  const wrap = splitNode(dir, first ? [fresh, dst.node] : [dst.node, fresh], [50, 50]);
  if (dst.parent) dst.parent.children[dst.index] = wrap;
  else return normalizeTree(wrap);
  return normalizeTree(t);
}

/** Drag-and-drop entry point: center = tab stack, edges = split. A panel missing from the tree is added. */
export function movePanel(tree, panelId, targetId, zone = "center") {
  if (panelId === targetId && zone === "center") return normalizeTree(clone(tree));
  // v1.2.1: dropping the Commands strip onto the Chat stack re-attaches it right above the composer.
  if (panelId === COMMANDS_PANEL && zone === "center" && findTabs(tree, targetId)?.node.panels.includes("chat")) return commandsAboveChat(tree);
  return zone === "center" ? tabDrop(tree, panelId, targetId) : splitDrop(tree, panelId, targetId, zone);
}

/** Re-open a closed panel: stacked next to `nearId` when given, else into the center stage stack (or the largest). */
export function addPanel(tree, panelId, nearId) {
  if (hasPanel(tree, panelId)) {
    const t = clone(tree); const f = findTabs(t, panelId); f.node.active = panelId; return normalizeTree(t);
  }
  if (!tree) return tabsNode([panelId]);
  if (panelId === COMMANDS_PANEL && !nearId && hasPanel(tree, "chat")) return commandsAboveChat(tree);
  const near = nearId && hasPanel(tree, nearId) ? nearId : (STAGE_PANELS.find((p) => hasPanel(tree, p) && !isPanelClosed(tree, p)) || STAGE_PANELS.find((p) => hasPanel(tree, p)) || listPanels(tree)[0]);
  return tabDrop(tree, panelId, near);
}

/** Dock the Commands strip as a short pane (7 %) directly above the stack holding Chat. */
export function commandsAboveChat(tree) {
  const t = splitDrop(tree, COMMANDS_PANEL, "chat", "top");
  if (t === tree) return tree; // refused (layout limits)
  const f = findTabs(t, COMMANDS_PANEL);
  const parent = f?.path?.length ? nodeAt(t, f.path.slice(0, -1)) : null;
  if (!parent || parent.type !== "col") return t;
  const i = f.path[f.path.length - 1]; const below = i + 1 < parent.children.length ? i + 1 : -1;
  if (below < 0) return t;
  const pair = parent.sizes[i] + parent.sizes[below];
  const sizes = [...parent.sizes]; sizes[i] = pair * 0.07; sizes[below] = pair * 0.93;
  return setSizes(t, f.path.slice(0, -1), sizes);
}

/** True when `panelId` sits inside a docked-closed node (itself or any ancestor split is closed). */
export function isPanelClosed(tree, panelId) {
  const f = findTabs(tree, panelId);
  if (!f) return false;
  let n = tree;
  for (const i of f.path) {
    if (n.closed) return true;
    n = n.children[i];
  }
  return Boolean(f.node.closed);
}

/** Make a panel the active tab of its stack (v1.2.3: re-opening it when docked closed, expanding it when collapsed). */
export function activatePanel(tree, panelId) {
  const t = clone(tree); const f = findTabs(t, panelId);
  if (f) { f.node.active = panelId; openPathIn(t, f.path); delete f.node.collapsed; }
  return t;
}

/**
 * Top-bar stage tab click (v1.3.4): if a stage panel was split out into its own pane and docked closed (e.g. via
 * Ctrl+Middle-click), clicking its top-bar tab merges it back into the main open center stage stack instead of
 * re-opening the old split. Only dragging a top-bar tab down splits/docks it into its own pane again.
 */
export function activateStagePanel(tree, panelId) {
  if (!STAGE_PANELS.includes(panelId)) return activatePanel(tree, panelId);
  const f = findTabs(tree, panelId);
  if (!f) return addPanel(tree, panelId);
  if (!isPanelClosed(tree, panelId)) return activatePanel(tree, panelId);
  const openStage = STAGE_PANELS.filter((p) => p !== panelId && hasPanel(tree, p) && !isPanelClosed(tree, p));
  const target = (openStage.includes("chat") ? "chat" : null)
    || openStage.find((p) => isMergedStage(findTabs(tree, p)?.node))
    || openStage[0]
    || null;
  if (!target) return activatePanel(tree, panelId);
  const merged = tabDrop(tree, panelId, target);
  return merged === tree ? activatePanel(tree, panelId) : merged;
}
/** Re-open every closed node along `path` (in place), restoring each one's saved `back` size. */
function openPathIn(t, path) {
  let n = t;
  for (let d = 0; d < path.length; d++) {
    const parent = n; const i = path[d]; n = parent.children[i];
    if (n.closed) reopenChild(parent, i);
  }
  if (n && n.type !== "tabs" && !n.children.some(isOpenNode)) { // a group whose members are all docked: open its first
    openPathIn(t, [...path, 0]);
  }
}
function reopenChild(parent, i) {
  const c = parent.children[i];
  const back = Number(c.back);
  delete c.closed; delete c.back; delete c.dockedAt;
  if (Number.isFinite(back) && back > 0) { parent.sizes[i] = back; parent.sizes = scale100(parent.sizes); }
}

/** Replace the sizes of the split at `path`. */
export function setSizes(tree, path, sizes) {
  const t = clone(tree);
  const n = nodeAt(t, path);
  if (!n || n.type === "tabs" || !Array.isArray(sizes) || sizes.length !== n.children.length) throw new Error("invalid split path / sizes");
  n.sizes = scale100(sizes.map(Number));
  return t;
}

// ------------------------------------------------------------------ aspect-ratio buckets

export const ASPECT_BUCKETS = Object.freeze(["portrait_9_16", "narrow_dock", "standard_16_9", "ultrawide_21_9", "superwide_32_9"]);
export const ASPECT_LABELS = Object.freeze({
  portrait_9_16: "9:16 Portrait", narrow_dock: "Narrow Dock", standard_16_9: "16:9 Standard", ultrawide_21_9: "21:9 Ultrawide", superwide_32_9: "32:9 Super-Ultrawide",
});
/** narrow_dock: width < 720 px; otherwise by ratio: < 0.85 portrait, < 1.95 standard, < 2.75 ultrawide, else superwide. */
export function aspectBucket(width, height) {
  const w = Number(width); const h = Number(height);
  if (!(w > 0) || !(h > 0)) return "standard_16_9";
  if (w < 720) return "narrow_dock";
  const r = w / h;
  if (r < 0.85) return "portrait_9_16";
  if (r < 1.95) return "standard_16_9";
  if (r < 2.75) return "ultrawide_21_9";
  return "superwide_32_9";
}

// ------------------------------------------------------------------ built-in profiles

const T = tabsNode; const row = (c, s) => splitNode("row", c, s); const col = (c, s) => splitNode("col", c, s);
// v1.2: every built-in docks the Commands strip as a short pane right above the Chat stack (`stage(...)`).
const stage = (panels, cmdPct = 7) => col([T(["commands"]), T(panels)], [cmdPct, 100 - cmdPct]);
const BUILTINS = {
  // Mock 1 v2: sidebar | center stage | dashboard rail.
  "Minimalist Gen 1": () => row([
    col([T(["threads"]), T(["metrics"])], [76, 24]),
    stage(["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]),
    // v1.2.1: taller 4-section Bees panel. v1.3.0: snug right-sidebar default (Live Usage + Models + Protocol sized
    // tightly to content, Bees gets flexible middle/remaining height, zero empty gaps, zero scrollbars).
    col([T(["charts"]), T(["models"]), T(["protocol"]), T(["bees"])], [36, 18, 17, 29]),
  ], [14, 46, 40]),
  "Command Center Gen 2": () => row([
    stage(["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]),
    col([row([T(["charts"]), T(["metrics", "threads"])], [58, 42]), T(["models"]), T(["protocol"]), T(["bees"])], [36, 27, 14, 23]),
  ], [53, 47]),
  "Coding Focus": () => row([
    T(["threads"]),
    stage(["diffs", "chat", "plan", "browser", "board", "scheduled", "sketch", "media"]),
    col([T(["terminal"]), T(["bees", "protocol", "charts", "models", "metrics", "arcade"])], [62, 38]),
  ], [14, 46, 40]),
  "Monitoring": () => row([
    col([T(["metrics"]), T(["charts"])], [34, 66]),
    col([T(["models"]), T(["bees"])], [46, 54]),
    col([T(["protocol"]), T(["commands"]), T(["chat", "plan", "board", "diffs", "terminal", "browser", "arcade", "scheduled", "sketch", "media", "threads"])], [18, 8, 74]),
  ], [33, 33, 34]),
  "Compact Dock": () => col([
    T(["commands"]),
    T(["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]),
    T(["bees", "protocol", "charts", "models", "metrics", "threads"]),
  ], [7, 57, 36]),
};
export const BUILTIN_PROFILE_NAMES = Object.freeze(Object.keys(BUILTINS));
export const DEFAULT_PROFILE = "Minimalist Gen 1";
export const isBuiltinProfile = (name) => BUILTIN_PROFILE_NAMES.includes(name);
// v1.2.26 audit R2: `BUILTINS[name]` also resolved inherited Object.prototype members, so a profile name such as
// "valueOf" / "hasOwnProperty" called them with no receiver and threw (activeTree() of such a layout = blank dock).
export const builtinTree = (name) => (isBuiltinProfile(name) ? normalizeTree(BUILTINS[name]()) : null);

// v1.3.0: every aspect ratio starts with the user's own base layout — never a surprise hardcoded preset.
// Editing while in another aspect ratio automatically forks & remembers that aspect's own layout independently.
export const DEFAULT_ASPECT_PROFILES = Object.freeze({
  portrait_9_16: DEFAULT_PROFILE, narrow_dock: DEFAULT_PROFILE, standard_16_9: DEFAULT_PROFILE, ultrawide_21_9: DEFAULT_PROFILE, superwide_32_9: DEFAULT_PROFILE,
});
const LEGACY_ASPECT_DEFAULTS = Object.freeze({
  portrait_9_16: "Compact Dock", narrow_dock: "Compact Dock", ultrawide_21_9: "Coding Focus", superwide_32_9: "Monitoring",
});

// v3 (v1.2.22): saved v1 / v2 profiles gain the new "browser" panel ONCE on load;
// v4 (v1.2.24): saved v1..v3 profiles gain the new "plan" (planned.md) panel ONCE on load;
// v5 (v1.2.34): saved v1..v4 profiles gain the new "sketch" (Sketchpad) panel ONCE on load;
// v6 (v1.3.0): clear unsolicited legacy hardcoded aspect presets so every aspect mirrors the user's own layout until edited;
// v7 (v1.3.1): also heal legacy forced presets saved to `profiles` by a tab-click (identical topology to the built-in);
// v8 (v1.3.12): un-tab any right-sidebar modules (e.g. protocol + models) into separate visible Concept 2 docked modules;
// v9 (v2.11.0): saved v1..v8 profiles gain the new "media" (Media Studio) panel ONCE on load.
export const LAYOUT_VERSION = 9;
export function defaultLayout() {
  return { version: LAYOUT_VERSION, locked: false, autoSwitchByAspect: true, active: DEFAULT_PROFILE, profiles: {}, aspectProfiles: { ...DEFAULT_ASPECT_PROFILES }, profileOpts: {} };
}

/** Clean profile name or throw. */
export function cleanProfileName(name) {
  if (typeof name !== "string") throw new Error("profile name must be text");
  const s = name.replace(/\s+/g, " ").trim();
  if (!s || s.length > PROFILE_NAME_MAX) throw new Error(`profile name must be 1-${PROFILE_NAME_MAX} characters`);
  if (/[<>\u0000-\u001f\u007f]/.test(s) || s === ROOT_TARGET || ["__proto__", "constructor", "prototype"].includes(s)) throw new Error("profile name contains characters that are not allowed");
  return s;
}

/** Every profile name: built-ins first, then custom ones in saved order. */
export function profileNames(layout) {
  const custom = Object.keys(layout?.profiles || {}).filter((n) => !isBuiltinProfile(n));
  return [...BUILTIN_PROFILE_NAMES, ...custom];
}
/** The tree of a profile: the user's saved version (edited built-ins included) or the built-in default. */
export function profileTree(layout, name) {
  const saved = layout?.profiles?.[name];
  // v1.2.26 audit R3: bad / zero / missing split sizes are repaired BEFORE validation; one broken size used to fail
  // validateTree() and silently replace the whole custom layout with the built-in default
  if (saved) { try { return ensureOpenTree(validateTree(repairTreeSizes(saved))); } catch { /* fall back */ } }
  return builtinTree(name);
}
/**
 * v1.2.26 audit R3: a copy of a raw (unvalidated) tree whose split `sizes` are usable: one entry per child, every entry
 * a positive finite number (a bad / zero / null / missing entry gets an equal share = the mean of the good ones, all
 * bad = equal shares), rescaled to 100. Anything else in the tree is left for validateTree() to judge.
 */
export function repairTreeSizes(tree) {
  const fix = (n, depth) => {
    if (!isObj(n) || depth > MAX_DEPTH + 2) return n;
    if ((n.type !== "row" && n.type !== "col") || !Array.isArray(n.children)) return n;
    const count = n.children.length;
    const raw = Array.isArray(n.sizes) ? n.sizes : [];
    const vals = n.children.map((_, i) => { const v = Number(raw[i]); return raw[i] !== null && Number.isFinite(v) && v > 0 && v <= 1e6 ? v : 0; });
    const good = vals.filter((v) => v > 0);
    const share = good.length ? good.reduce((a, b) => a + b, 0) / good.length : 1;
    const sizes = count ? scale100(vals.map((v) => (v > 0 ? v : share))) : [];
    return { ...n, sizes, children: n.children.map((c) => fix(c, depth + 1)) };
  };
  return isObj(tree) ? fix(clone(tree), 1) : tree;
}
/**
 * v1.2.26 audit R2: a saved / imported tree whose every stack is docked closed passed validateTree() and rendered as a
 * blank dock with no splitter, so no edge tab to bring anything back; a `closed` flag on a split ROOT made removePanel()
 * refuse every close ("last panel"). The root can never be docked: drop its flag, and re-open the first stack along the
 * first-child path when nothing would show (the same "one pane always stays open" rule dockAt / applyResize enforce).
 */
function ensureOpenTree(tree) {
  if (!isObj(tree) || (!tree.closed && openStackCount(tree))) return tree;
  const t = clone(tree);
  delete t.closed; delete t.back;
  if (!openStackCount(t)) { let n = t; while (n && n.type !== "tabs") { n = n.children[0]; if (n) { delete n.closed; delete n.back; } } }
  return normalizeTree(t) || tree;
}
export const activeTree = (layout) => profileTree(layout, layout?.active) || builtinTree(DEFAULT_PROFILE);

/** Strict validation of a whole layout settings object (server side). Unknown keys are dropped. */
export function normalizeLayout(input, base = defaultLayout()) {
  if (!isObj(input)) throw new Error("layout must be an object");
  const out = { ...defaultLayout(), ...clone(base || {}) };
  if ("locked" in input) { if (typeof input.locked !== "boolean") throw new Error("layout.locked must be true or false"); out.locked = input.locked; }
  if ("autoSwitchByAspect" in input) { if (typeof input.autoSwitchByAspect !== "boolean") throw new Error("layout.autoSwitchByAspect must be true or false"); out.autoSwitchByAspect = input.autoSwitchByAspect; }
  if ("profiles" in input) {
    if (!isObj(input.profiles)) throw new Error("layout.profiles must map profile names to layout trees");
    const names = Object.keys(input.profiles);
    if (names.length > MAX_PROFILES) throw new Error(`at most ${MAX_PROFILES} layout profiles`);
    const profiles = {};
    for (const n of names) {
      const name = cleanProfileName(n);
      try { profiles[name] = validateTree(input.profiles[n]); } catch (e) { throw new Error(`layout profile '${name}': ${e.message}`); }
    }
    out.profiles = profiles;
  }
  const exists = (n) => isBuiltinProfile(n) || Object.prototype.hasOwnProperty.call(out.profiles || {}, n);
  if ("active" in input) {
    const a = cleanProfileName(input.active);
    if (!exists(a)) throw new Error(`layout.active '${a}' is not a saved profile`);
    out.active = a;
  }
  if (!exists(out.active)) out.active = DEFAULT_PROFILE;
  if ("aspectProfiles" in input) {
    if (!isObj(input.aspectProfiles)) throw new Error("layout.aspectProfiles must map aspect buckets to profile names");
    const map = { ...DEFAULT_ASPECT_PROFILES };
    for (const [k, v] of Object.entries(input.aspectProfiles)) {
      if (!ASPECT_BUCKETS.includes(k)) throw new Error(`unknown aspect bucket '${String(k).slice(0, 40)}' (use ${ASPECT_BUCKETS.join(", ")})`);
      const name = cleanProfileName(v);
      if (!exists(name)) throw new Error(`aspect bucket '${k}' points to unknown profile '${name}'`);
      map[k] = name;
    }
    out.aspectProfiles = map;
  }
  if ("profileOpts" in input) {
    if (!isObj(input.profileOpts)) throw new Error("layout.profileOpts must map profile names to layout options");
    const opts = {};
    for (const [n, o] of Object.entries(input.profileOpts)) {
      const name = cleanProfileName(n);
      if (!exists(name)) continue; // options of a deleted profile are dropped quietly
      try { opts[name] = normalizeProfileOpts(o); } catch (e) { throw new Error(`layout options of '${name}': ${e.message}`); }
    }
    out.profileOpts = opts;
  }
  if (!isObj(out.profileOpts)) out.profileOpts = {};
  for (const n of Object.keys(out.profileOpts)) if (!exists(n)) delete out.profileOpts[n];
  out.version = LAYOUT_VERSION;
  for (const k of Object.keys(out)) if (!["version", "locked", "autoSwitchByAspect", "active", "profiles", "aspectProfiles", "profileOpts"].includes(k)) delete out[k];
  return out;
}

/**
 * v1.2.22: add a new center-stage panel to a saved tree that predates it, without touching anything else: it joins
 * the main stage stack (the one holding Chat, else Terminal / Board / any stage panel) right after Terminal (else
 * Board, else Diffs, else at the end); with no stage stack at all it becomes the last tab of the first tab stack. Returns the tree unchanged when the panel is already there.
 */
export function addMissingStagePanel(tree, panelId = "browser") {
  if (!isObj(tree) || !PANEL_IDS.includes(panelId) || hasPanel(tree, panelId)) return tree;
  // the main stage stack (the one holding Chat) first, then a Terminal / Board / any stage stack
  const hit = findTabs(tree, "chat") || findTabs(tree, "terminal") || findTabs(tree, "board") || STAGE_PANELS.map((p) => findTabs(tree, p)).find(Boolean) || null;
  const out = clone(tree);
  let node = null; let at = -1;
  if (hit) {
    node = nodeAt(out, hit.path);
    const after = ["terminal", "board", "diffs"].find((p) => node.panels.includes(p));
    at = after ? node.panels.indexOf(after) + 1 : node.panels.length;
  } else {
    const walk = (n) => { if (node || !n) return; if (n.type === "tabs") node = n; else n.children.forEach(walk); };
    walk(out); at = node ? node.panels.length : -1;
  }
  if (!node) return tree;
  node.panels.splice(at, 0, panelId);
  return normalizeTree(out) || tree;
}

function treeTopologySig(n) {
  if (!isObj(n)) return "";
  if (n.type === "tabs") return `T[${(n.panels || []).join(",")}]`;
  return `${n.type}(${(n.children || []).map(treeTopologySig).join("|")})`;
}

/**
 * v1.3.12: un-tab any stack holding 2+ right-sidebar modules (e.g. ["protocol", "models"]) into separate visible
 * panes stacked in a column, leaving the Left Sidebar ("threads"), stage tabs and all other panel sizes untouched.
 */
export function unstackSidebarModules(tree) {
  if (!isObj(tree)) return tree;
  let changed = false;
  const walk = (n) => {
    if (!isObj(n)) return n;
    if (n.type === "tabs" && Array.isArray(n.panels) && n.panels.length > 1) {
      const mods = n.panels.filter(isSidebarModule);
      if (mods.length >= 2) {
        changed = true;
        const rest = n.panels.filter((p) => !isSidebarModule(p));
        const kids = mods.map((p) => tabsNode([p], p));
        if (rest.length) kids.push(tabsNode(rest, rest.includes(n.active) ? n.active : rest[0]));
        return copyFlags(n, splitNode("col", kids));
      }
      return n;
    }
    if ((n.type === "row" || n.type === "col") && Array.isArray(n.children)) {
      return { ...n, children: n.children.map(walk) };
    }
    return n;
  };
  const next = walk(clone(tree));
  return changed ? (normalizeTree(next) || tree) : tree;
}

/** Lenient load of a stored layout: anything invalid falls back to defaults instead of throwing. */
export function migrateLayout(stored) {
  const base = defaultLayout();
  if (!isObj(stored)) return base;
  const out = { ...base };
  if (typeof stored.locked === "boolean") out.locked = stored.locked;
  if (typeof stored.autoSwitchByAspect === "boolean") out.autoSwitchByAspect = stored.autoSwitchByAspect;
  const preV3 = !(Number(stored.version) >= 3);
  const preV4 = !(Number(stored.version) >= 4);
  const preV5 = !(Number(stored.version) >= 5);
  const preV7 = !(Number(stored.version) >= 7);
  const preV8 = !(Number(stored.version) >= 8);
  const preV9 = !(Number(stored.version) >= 9);
  if (isObj(stored.profiles)) {
    for (const [n, t] of Object.entries(stored.profiles).slice(0, MAX_PROFILES)) {
      try {
        let tree = validateTree(t);
        if (preV3) tree = addMissingStagePanel(tree, "browser");
        if (preV4) tree = addMissingStagePanel(tree, "plan");
        if (preV5) tree = addMissingStagePanel(tree, "sketch");
        if (preV8) tree = unstackSidebarModules(tree);
        if (preV9) tree = addMissingStagePanel(tree, "media");
        out.profiles[cleanProfileName(n)] = tree;
      } catch { /* skip a broken profile */ }
    }
  }
  const exists = (n) => isBuiltinProfile(n) || Object.prototype.hasOwnProperty.call(out.profiles, n);
  if (typeof stored.active === "string" && exists(stored.active)) out.active = stored.active;
  if (isObj(stored.aspectProfiles)) for (const [k, v] of Object.entries(stored.aspectProfiles)) if (ASPECT_BUCKETS.includes(k) && typeof v === "string" && exists(v)) out.aspectProfiles[k] = v;
  if (isObj(stored.profileOpts)) for (const [n, o] of Object.entries(stored.profileOpts)) if (exists(n)) { const v = migrateProfileOpts(o); if (Object.keys(v).length) out.profileOpts[n] = v; }
  if (preV7) {
    const baseProfile = out.aspectProfiles.standard_16_9 || DEFAULT_PROFILE;
    const isStockLegacy = (name) => {
      if (!Object.values(LEGACY_ASPECT_DEFAULTS).includes(name)) return false;
      if (!Object.prototype.hasOwnProperty.call(out.profiles, name)) return true;
      const bi = builtinTree(name);
      return Boolean(bi && treeTopologySig(out.profiles[name]) === treeTopologySig(bi));
    };
    const toDrop = new Set();
    for (const [k, legacyName] of Object.entries(LEGACY_ASPECT_DEFAULTS)) {
      if (out.aspectProfiles[k] === legacyName && isStockLegacy(legacyName)) {
        out.aspectProfiles[k] = baseProfile;
        toDrop.add(legacyName);
      }
    }
    if (isStockLegacy(out.active)) {
      toDrop.add(out.active);
      out.active = baseProfile;
    }
    for (const name of toDrop) {
      if (out.active !== name && !Object.values(out.aspectProfiles).includes(name)) {
        delete out.profiles[name];
      }
    }
  }
  return out; // v1 layouts (no version, percent sizes, nothing closed) upgrade to v2 as-is
}

// ------------------------------------------------------------------ profile + layout operations (lock-aware)

/** Save `tree` as profile `name` (new custom profile, or overwrite) and make it active. */
export function saveProfile(layout, name, tree) {
  const n = cleanProfileName(name);
  const out = clone(layout);
  if (!Object.prototype.hasOwnProperty.call(out.profiles, n) && !isBuiltinProfile(n) && Object.keys(out.profiles).length >= MAX_PROFILES) throw new Error(`at most ${MAX_PROFILES} layout profiles`);
  out.profiles[n] = validateTree(tree);
  out.active = n;
  return out;
}
export function renameProfile(layout, from, to) {
  if (isBuiltinProfile(from)) throw new Error("built-in profiles cannot be renamed (save a copy instead)");
  const a = cleanProfileName(from); const b = cleanProfileName(to);
  if (!Object.prototype.hasOwnProperty.call(layout.profiles || {}, a)) throw new Error(`no profile '${a}'`);
  if (a === b) return clone(layout);
  if (isBuiltinProfile(b) || Object.prototype.hasOwnProperty.call(layout.profiles, b)) throw new Error(`a profile named '${b}' already exists`);
  const out = clone(layout);
  const profiles = {};
  for (const [k, v] of Object.entries(out.profiles)) profiles[k === a ? b : k] = v; // keep order
  out.profiles = profiles;
  if (out.profileOpts?.[a]) { out.profileOpts[b] = out.profileOpts[a]; delete out.profileOpts[a]; }
  if (out.active === a) out.active = b;
  for (const k of Object.keys(out.aspectProfiles)) if (out.aspectProfiles[k] === a) out.aspectProfiles[k] = b;
  return out;
}
/** Delete a custom profile, or reset an edited built-in back to its default. */
export function deleteProfile(layout, name) {
  const out = clone(layout);
  delete out.profiles[name];
  if (out.profileOpts) delete out.profileOpts[name];
  if (isBuiltinProfile(name)) return out;
  if (out.active === name) out.active = DEFAULT_PROFILE;
  for (const k of Object.keys(out.aspectProfiles)) if (out.aspectProfiles[k] === name) out.aspectProfiles[k] = DEFAULT_ASPECT_PROFILES[k];
  return out;
}
/** Remember `name` as the profile for an aspect bucket (the user's last active profile there). */
export function recordAspectProfile(layout, bucket, name) {
  if (!ASPECT_BUCKETS.includes(bucket)) return layout;
  const out = clone(layout); out.aspectProfiles[bucket] = name; return out;
}
export const profileForBucket = (layout, bucket) => {
  const n = layout?.aspectProfiles?.[bucket] || DEFAULT_ASPECT_PROFILES[bucket];
  return profileTree(layout, n) ? n : DEFAULT_PROFILE;
};

/**
 * When the user edits their layout in a non-base aspect ratio (e.g. 32:9, 21:9, 9:16, Narrow) whose bucket is still
 * sharing the base (16:9) profile, fork the edit into its own per-aspect profile so the user's 16:9 layout stays
 * untouched and switching between aspect ratios restores each aspect's exact user-customized layout.
 */
export function forkAspectProfileOnEdit(prevLayout, nextLayout, bucket) {
  if (!prevLayout || !nextLayout || !nextLayout.autoSwitchByAspect) return nextLayout;
  if (!ASPECT_BUCKETS.includes(bucket) || bucket === "standard_16_9") return nextLayout;
  const sharedName = prevLayout.active;
  if (!sharedName || nextLayout.active !== sharedName) return nextLayout;
  const sharedWithOther = ASPECT_BUCKETS.some((b) => b !== bucket && profileForBucket(prevLayout, b) === sharedName);
  if (!sharedWithOther) return nextLayout;

  const baseLabel = ASPECT_LABELS[bucket] || bucket;
  const out = clone(nextLayout);
  let target = baseLabel;
  let n = 2;
  while (isBuiltinProfile(target) || (Object.prototype.hasOwnProperty.call(out.profiles, target) && prevLayout.aspectProfiles?.[bucket] !== target)) {
    target = `${baseLabel} ${n++}`;
  }
  if (!Object.prototype.hasOwnProperty.call(out.profiles, target) && Object.keys(out.profiles).length >= MAX_PROFILES) {
    return nextLayout;
  }

  // Keep the edited tree/opts in the new per-aspect profile, and restore prevLayout's untouched tree/opts in sharedName
  const editedTree = out.profiles[sharedName] ? clone(out.profiles[sharedName]) : activeTree(out);
  const editedOpts = out.profileOpts?.[sharedName] ? clone(out.profileOpts[sharedName]) : null;
  if (Object.prototype.hasOwnProperty.call(prevLayout.profiles || {}, sharedName)) {
    out.profiles[sharedName] = clone(prevLayout.profiles[sharedName]);
  } else {
    delete out.profiles[sharedName];
  }
  if (prevLayout.profileOpts?.[sharedName]) {
    out.profileOpts[sharedName] = clone(prevLayout.profileOpts[sharedName]);
  } else if (out.profileOpts) {
    delete out.profileOpts[sharedName];
  }

  out.profiles[target] = editedTree;
  if (editedOpts) {
    out.profileOpts = out.profileOpts || {};
    out.profileOpts[target] = editedOpts;
  }
  out.active = target;
  out.aspectProfiles = { ...(out.aspectProfiles || {}), [bucket]: target };
  return out;
}

/** JSON export of profiles (all custom + edited built-ins by default). */
export function exportProfiles(layout, names) {
  const pick = names || Object.keys(layout.profiles || {});
  const profiles = {};
  for (const n of pick) { const t = profileTree(layout, n); if (t) profiles[n] = t; }
  return JSON.stringify({ format: LAYOUT_EXPORT_FORMAT, version: 1, profiles, aspectProfiles: { ...layout.aspectProfiles } }, null, 2);
}
/** Merge profiles from an export. Returns { layout, imported: [names] }. Throws on a malformed file. */
export function importProfiles(layout, text) {
  let data;
  try { data = typeof text === "string" ? JSON.parse(text) : text; } catch { throw new Error("layout import: not valid JSON"); }
  if (!isObj(data) || data.format !== LAYOUT_EXPORT_FORMAT || !isObj(data.profiles)) throw new Error(`layout import: expected a ${LAYOUT_EXPORT_FORMAT} file`);
  let out = clone(layout); const imported = [];
  for (const [n, t] of Object.entries(data.profiles)) {
    const name = cleanProfileName(n);
    let tree;
    try { tree = validateTree(t); } catch (e) { throw new Error(`layout import: profile '${name}': ${e.message}`); }
    if (!Object.prototype.hasOwnProperty.call(out.profiles, name) && !isBuiltinProfile(name) && Object.keys(out.profiles).length >= MAX_PROFILES) throw new Error(`layout import: at most ${MAX_PROFILES} profiles`);
    out.profiles[name] = tree; imported.push(name);
  }
  if (isObj(data.aspectProfiles)) {
    for (const [k, v] of Object.entries(data.aspectProfiles)) if (ASPECT_BUCKETS.includes(k) && typeof v === "string" && (isBuiltinProfile(v) || out.profiles[v])) out.aspectProfiles[k] = v;
  }
  out = normalizeLayout(out, defaultLayout());
  return { layout: out, imported };
}

// ------------------------------------------------------------------ v1.2.3 layout v2: per-profile options

/** Snap steps (percent of the group) a profile may use; 0 = off. Alt held while dragging always skips snapping. */
export const SNAP_STEPS = Object.freeze([0, 1, 2, 5, 10]);
export const DEFAULT_PROFILE_OPTS = Object.freeze({
  gap: 0, padding: 0, radius: 0, snapPct: 0, mirror: false, minSizes: Object.freeze({}),
  titleBarH: 0, topBarH: 0, animateLayout: true, autoSwitchMargin: 8, // titleBarH / topBarH 0 = follow the density setting
});
export const PROFILE_OPT_LIMITS = Object.freeze({
  gap: [0, 32], padding: [0, 32], radius: [0, 24], titleBarH: [20, 48], topBarH: [36, 200], autoSwitchMargin: [0, 50], minW: [40, 2000], minH: [24, 2000],
});
const AUTO_ZERO = ["titleBarH", "topBarH"];

/** Strict per-profile options (server side): only the keys given are returned; throws a readable Error. */
export function normalizeProfileOpts(input) {
  if (!isObj(input)) throw new Error("layout options must be an object");
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === "mirror" || k === "animateLayout") { if (typeof v !== "boolean") throw new Error(`${k} must be true or false`); out[k] = v; }
    else if (k === "snapPct") { if (!SNAP_STEPS.includes(v)) throw new Error(`snapPct must be one of ${SNAP_STEPS.join(", ")}`); out[k] = v; }
    else if (k === "minSizes") {
      if (!isObj(v)) throw new Error("minSizes must map panel ids to { w, h }");
      const m = {};
      for (const [legacyId, sz] of Object.entries(v)) {
        const id = legacyTarget(legacyId) || legacyId; // v1.2.18: "projects" -> "threads"
        if (id !== legacyId && Object.prototype.hasOwnProperty.call(v, id)) continue;
        if (!PANEL_IDS.includes(id)) throw new Error(`minSizes: unknown panel '${String(id).slice(0, 40)}'`);
        if (!isObj(sz)) throw new Error(`minSizes.${id} must be { w, h }`);
        const e = {};
        for (const [ax, lim] of [["w", PROFILE_OPT_LIMITS.minW], ["h", PROFILE_OPT_LIMITS.minH]]) {
          if (!(ax in sz)) continue;
          if (!Number.isInteger(sz[ax]) || sz[ax] < lim[0] || sz[ax] > lim[1]) throw new Error(`minSizes.${id}.${ax} must be a whole number ${lim[0]}-${lim[1]}`);
          e[ax] = sz[ax];
        }
        m[id] = e;
      }
      out.minSizes = m;
    } else if (k in PROFILE_OPT_LIMITS) {
      const [lo, hi] = PROFILE_OPT_LIMITS[k];
      const ok = Number.isInteger(v) && ((v >= lo && v <= hi) || (AUTO_ZERO.includes(k) && v === 0));
      if (!ok) throw new Error(`${k} must be a whole number ${AUTO_ZERO.includes(k) ? "0 (auto) or " : ""}${lo}-${hi}`);
      out[k] = v;
    } else throw new Error(`unknown layout option '${String(k).slice(0, 40)}'`);
  }
  return out;
}
/** Lenient: keep every valid option, drop the rest. */
export function migrateProfileOpts(input) {
  if (!isObj(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) { try { Object.assign(out, normalizeProfileOpts({ [k]: v })); } catch { /* dropped */ } }
  return out;
}
/** The full options of a profile (defaults + saved). */
export function profileOptions(layout, name = layout?.active) {
  const saved = layout?.profileOpts?.[name] || {};
  return { ...DEFAULT_PROFILE_OPTS, ...saved, minSizes: { ...(saved.minSizes || {}) } };
}
export function setProfileOpts(layout, name, patch) {
  const clean = normalizeProfileOpts(patch);
  const out = clone(layout);
  out.profileOpts = out.profileOpts || {};
  out.profileOpts[name] = { ...(out.profileOpts[name] || {}), ...clean };
  return out;
}

/** Aspect bucket with hysteresis: stay in `prev` while the window is within `marginPct` % of its ratio boundaries. */
export function aspectBucketSticky(width, height, prev, marginPct = DEFAULT_PROFILE_OPTS.autoSwitchMargin) {
  const next = aspectBucket(width, height);
  if (!prev || next === prev || !ASPECT_BUCKETS.includes(prev) || !(marginPct > 0)) return next;
  const m = marginPct / 100;
  const w = Number(width); const h = Number(height);
  const lo = aspectBucket(w * (1 - m), h); const hi = aspectBucket(w * (1 + m), h);
  return lo === prev || hi === prev ? prev : next;
}

// ------------------------------------------------------------------ v1.2.3 profile helpers (duplicate / rename built-in / mirror)

/** First free "<name> copy", "<name> copy 2", ... (trimmed to the name limit). */
export function uniqueProfileName(layout, wanted) {
  const taken = (n) => isBuiltinProfile(n) || Object.prototype.hasOwnProperty.call(layout?.profiles || {}, n);
  const base = cleanProfileName(String(wanted).slice(0, PROFILE_NAME_MAX));
  if (!taken(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const sfx = ` ${i}`; const n = `${base.slice(0, PROFILE_NAME_MAX - sfx.length)}${sfx}`;
    if (!taken(n)) return n;
  }
  throw new Error("no free profile name");
}
/** Duplicate a profile (built-in or custom) as "<name> copy" with its options, and make the copy active. */
export function duplicateProfile(layout, name) {
  const tree = profileTree(layout, name);
  if (!tree) throw new Error(`no profile '${name}'`);
  const copy = uniqueProfileName(layout, `${name.slice(0, PROFILE_NAME_MAX - 5)} copy`);
  const out = saveProfile(layout, copy, tree);
  if (layout?.profileOpts?.[name]) out.profileOpts = { ...(out.profileOpts || {}), [copy]: clone(layout.profileOpts[name]) };
  return out;
}
/** "Rename" a built-in: it is kept (built-ins are permanent), the renamed copy takes its place in the aspect buckets. */
export function renameBuiltinProfile(layout, from, to) {
  if (!isBuiltinProfile(from)) return renameProfile(layout, from, to);
  const b = cleanProfileName(to);
  if (isBuiltinProfile(b) || Object.prototype.hasOwnProperty.call(layout.profiles || {}, b)) throw new Error(`a profile named '${b}' already exists`);
  const out = saveProfile(layout, b, profileTree(layout, from));
  if (layout?.profileOpts?.[from]) out.profileOpts = { ...(out.profileOpts || {}), [b]: clone(layout.profileOpts[from]) };
  for (const k of Object.keys(out.aspectProfiles)) if (out.aspectProfiles[k] === from) out.aspectProfiles[k] = b;
  return out;
}
/** v1.2.3 Wave 2 (arrangement editor): move the child at `path` one place up / down among its siblings (size travels with it). */
export function moveChild(tree, path, delta) {
  if (!Array.isArray(path) || !path.length || !Number.isInteger(delta)) return tree;
  const t = clone(tree);
  const parent = nodeAt(t, path.slice(0, -1)); const i = path[path.length - 1]; const j = i + delta;
  if (!parent || parent.type === "tabs" || j < 0 || j >= parent.children.length) return tree;
  [parent.children[i], parent.children[j]] = [parent.children[j], parent.children[i]];
  [parent.sizes[i], parent.sizes[j]] = [parent.sizes[j], parent.sizes[i]];
  return normalizeTree(t);
}
/** Left <-> right mirror of a tree (every row reversed, recursively). */
export function mirrorTree(tree) {
  const walk = (n) => {
    if (n.type === "tabs") return n;
    const kids = n.children.map(walk);
    if (n.type === "row") { kids.reverse(); n.sizes = [...n.sizes].reverse(); }
    n.children = kids; return n;
  };
  return normalizeTree(walk(clone(tree)));
}

// ------------------------------------------------------------------ v1.2.3 dock closed / open / collapse / rail / swap / reorder

/** Panels that have an icons-only rail form (list / sidebar panes). */
export const RAIL_PANELS = Object.freeze(["threads", "bees", "models", "protocol"]);
export const canRail = (node) => isObj(node) && node.type === "tabs" && node.panels.every((p) => RAIL_PANELS.includes(p));
export const RIGID_PANELS = Object.freeze([COMMANDS_PANEL]);
/** A Commands-only stack keeps its height and moves with the lines beside it (a "box"). */
export const isRigidNode = (node) => isObj(node) && node.type === "tabs" && node.panels.length === 1 && RIGID_PANELS.includes(node.panels[0]);
export const COMMANDS_BOX_PX = 72;

/** Number of stacks that show on screen (collapsed strips count). */
function openStackCount(tree) {
  let k = 0;
  const walk = (n, root) => { if (!n || (!root && n.closed)) return; if (n.type === "tabs") k++; else n.children.forEach((c) => walk(c, false)); };
  walk(tree, true);
  return k;
}
/** Dock the node at `path` fully closed (its size is remembered in `back`). Refused (same tree) for the root or when
 *  nothing would be left on screen (rule 14: something always shows, every docked pane keeps an edge tab). */
export function dockAt(tree, path, back) {
  if (!Array.isArray(path) || !path.length) return tree;
  const t = clone(tree);
  const parent = nodeAt(t, path.slice(0, -1)); const i = path[path.length - 1];
  const n = parent?.children?.[i];
  if (!n || n.closed) return tree;
  n.closed = true;
  n.dockedAt = nextDockOrder();
  const b = Number.isFinite(back) && back > 0 ? back : parent.sizes[i];
  n.back = round(Math.min(100, Math.max(0.001, b)));
  if (!openStackCount(t)) return tree;
  return normalizeTree(t);
}
/** Dock the stack holding `panelId`. */
export function dockPanel(tree, panelId) {
  const f = findTabs(tree, panelId);
  return f ? dockAt(tree, f.path) : tree;
}
/** Re-open a docked node at `path` (or the stack of a panel id), restoring its `back` size. */
export function openAt(tree, path) {
  const t = clone(tree);
  if (!nodeAt(t, path)) return tree;
  openPathIn(t, path);
  return normalizeTree(t);
}
export function openPanel(tree, panelId) {
  const f = findTabs(tree, panelId);
  return f ? openAt(tree, f.path) : tree;
}
export function setCollapsed(tree, panelId, on) {
  const t = clone(tree); const f = findTabs(t, panelId);
  if (!f || !f.path.length) return tree;
  if (on) f.node.collapsed = true; else delete f.node.collapsed;
  return t;
}
/** Rail step of a list pane in a row: null (full) | "icon64" | "slim40". */
export function setRail(tree, panelId, kind) {
  const t = clone(tree); const f = findTabs(t, panelId);
  if (!f || !canRail(f.node)) return tree;
  if (kind && RAIL_KINDS.includes(kind)) f.node.rail = kind; else delete f.node.rail;
  return t;
}
/** The next width step of a list pane: full -> icons (64 px) -> slim (40 px) -> docked. */
export const nextRailStep = (rail) => (!rail ? "icon64" : rail === "icon64" ? "slim40" : "close");

/** Center drop: swap two panes. A dragged panel alone in its stack trades places with the whole target
 *  stack; a dragged tab out of a bigger stack trades places with the target's active panel. */
export function swapPanels(tree, a, b) {
  if (a === b) return tree;
  const t = clone(tree);
  const fa = findTabs(t, a); const fb = findTabs(t, b);
  if (!fa || !fb || fa.node === fb.node) return tree;
  if (fa.node.panels.length === 1) {
    const keys = ["panels", "active", "collapsed", "rail"];
    const A = {}; const B = {};
    for (const k of keys) { A[k] = fa.node[k]; B[k] = fb.node[k]; delete fa.node[k]; delete fb.node[k]; }
    for (const k of keys) { if (B[k] !== undefined) fa.node[k] = B[k]; if (A[k] !== undefined) fb.node[k] = A[k]; }
  } else {
    const other = fb.node.active;
    fa.node.panels = fa.node.panels.map((p) => (p === a ? other : p)); if (fa.node.active === a) fa.node.active = other;
    fb.node.panels = fb.node.panels.map((p) => (p === other ? a : p)); fb.node.active = a;
  }
  return normalizeTree(t);
}
/** Reorder / insert a tab: `slot` is the insertion index among the target stack's CURRENT tabs (0..length). */
export function reorderTab(tree, panelId, targetId, slot) {
  const dst = findTabs(tree, targetId);
  if (!dst) throw new Error(`drop target '${targetId}' is not in the layout`);
  const from = dst.node.panels.indexOf(panelId);
  let at = Math.max(0, Math.min(dst.node.panels.length, Number(slot) | 0));
  if (from >= 0 && at > from) at -= 1;
  return tabDrop(tree, panelId, targetId, at);
}
/** Apply the outcome of a divider drag to the split at `path`: new `sizes` (one per child), children to dock closed
 *  (`close`: indexes, their pre-drag size kept as `back`), and rail steps (`rail`: { index: kind | null }). */
export function applyResize(tree, path, { sizes, close = [], rail = {} } = {}) {
  const t = clone(tree);
  const n = nodeAt(t, path);
  if (!n || n.type === "tabs") throw new Error("invalid split path / sizes");
  if (sizes) { if (!Array.isArray(sizes) || sizes.length !== n.children.length) throw new Error("invalid split path / sizes"); n.sizes = scale100(sizes.map(Number)); }
  for (const [k, kind] of Object.entries(rail || {})) {
    const c = n.children[Number(k)];
    if (c?.type === "tabs" && canRail(c)) { if (kind) c.rail = kind; else delete c.rail; }
  }
  for (const i of close) { const c = n.children[i]; if (c && !c.closed) { c.closed = true; c.dockedAt = nextDockOrder(); c.back = round(Math.max(0.001, n.sizes[i])); } }
  if (!openStackCount(t)) return tree;
  return normalizeTree(t);
}

// ------------------------------------------------------------------ v1.2.3 resize algorithms (pure)

/** How close to nothing a pane must be dragged before it docks closed. */
export const CLOSE_PX = 24;
/** Icon rail and slim rail widths of list panes. */
export const COMPACT_PX = 64;
export const SLIM_PX = 40;
/** A collapsed pane: one title strip. */
export const COLLAPSED_PX = 26;
/** A dragged line catches on another parallel line within this many px (Alt passes through). */
export const CATCH_PX = 6;
/** Outer dock edge drop zone and the dashed strip that marks it. */
export const EDGE_DROP_PX = 22;
export const EDGE_STRIP_PX = 48;
/** Edge tabs: 10 x 56 px, merged when closer than 64 px on the same edge. */
export const EDGE_TAB = Object.freeze({ w: 10, h: 56, merge: 64 });
export const UNDO_LIMIT = 20;
export const UNDO_CHIP_MS = 8000;
export const HOLD_MOVE_MS = 500;
export const HOLD_SLOP_PX = 5;
export const railPx = (kind) => (kind === "slim40" ? SLIM_PX : kind === "icon64" ? COMPACT_PX : 0);

/** v1.2.18: narrowest drag width of the left sidebar panels (the ultra-thin icon rail). */
export const SIDEBAR_MIN_PX = 52;
export const SIDEBAR_RAIL_PANELS = Object.freeze(["threads", "metrics"]);
/** v1.2.30: shortest pane heights of the right-dock panels = their single-strip ultra-thin form (web/dock_density.js),
 *  title bar included: a splitter stops there, so the strip is never squeezed or clipped.
 *  v1.3.35: sized for the v1.3.12 docked-module box (3 px margins + 1 px border + 28 px header strip = 36 px of chrome
 *  around a 26 px strip body); the old 54 / 50 px floors clipped the 22 px chip / toolbar / Bees strips by ~8 px. */
export const DENSITY_FLOOR_PX = Object.freeze({ charts: 42, models: 62, protocol: 62, bees: 62 });
/** v1.2.34: System Metrics card minimum height (header + card, zero scrollbar). */
export const METRICS_MIN_H_PX = 192;
/** Smallest pane sizes (w, h in px): roughly one title bar high; list panes may be narrower. */
export const DEFAULT_MIN_SIZES = Object.freeze(Object.fromEntries(PANEL_IDS.map((p) => [p, Object.freeze({
  // v1.2.18: the Projects & Threads sidebar (and the System Metrics card stacked under it) can be dragged down to a
  // 52 px icon rail (its <= 84 px container query shows centered icons only).
  w: SIDEBAR_RAIL_PANELS.includes(p) ? SIDEBAR_MIN_PX : RAIL_PANELS.includes(p) ? 120 : p === COMMANDS_PANEL ? 120 : 150,
  h: p === COMMANDS_PANEL ? 40 : p === "metrics" ? METRICS_MIN_H_PX : DENSITY_FLOOR_PX[p] ?? 60,
})])));
/** Smallest size of a node along `axis` ("w" | "h"): stacks take their largest panel minimum; a split adds them up
 *  along its own direction and takes the largest across it. Closed nodes need nothing. */
export function minAlong(node, axis, mins = {}) {
  if (!node || node.closed) return 0;
  if (node.type === "tabs") {
    if (node.collapsed) return COLLAPSED_PX;
    if (axis === "w" && node.rail) return railPx(node.rail);
    return Math.max(...node.panels.map((p) => (mins[p]?.[axis] ?? (DEFAULT_MIN_SIZES[p] || DEFAULT_MIN_SIZES.chat)[axis])));
  }
  const along = (node.type === "row") === (axis === "w");
  const v = node.children.map((c) => minAlong(c, axis, mins));
  return along ? v.reduce((a, b) => a + b, 0) : Math.max(0, ...v);
}
/** When the room is smaller than all minimums together, every minimum shrinks in proportion. */
export function scaleMins(mins, room) {
  const tot = mins.reduce((a, b) => a + b, 0);
  return tot > room && tot > 0 ? mins.map((m) => (m * Math.max(0, room)) / tot) : [...mins];
}

/** Whether a divider drag has gone far enough to dock the pane it pushes against: a rail pane once it
 *  would be narrower than CLOSE_PX; any other once the pointer is `max(CLOSE_PX, min - CLOSE_PX)` past where it stopped. */
export function dragCloses({ px, min, delta, room, rail }) {
  const d = Math.abs(delta);
  if (rail) return px - d < CLOSE_PX;
  return d - Math.max(0, room) >= Math.max(CLOSE_PX, min - CLOSE_PX);
}
/** The line a dragged divider catches on: the nearest of `lines` within CATCH_PX of `at`, else `at`. */
export function catchLine(at, lines) {
  let best = at; let dist = CATCH_PX + 1;
  for (const l of lines || []) { const d = Math.abs(l - at); if (d < dist) { best = l; dist = d; } }
  return best;
}
/** Snap a line position (px from the group start) to `snapPct` % steps of the group. */
export function snapLine(at, groupPx, snapPct) {
  if (!(snapPct > 0) || !(groupPx > 0)) return at;
  const step = (groupPx * snapPct) / 100;
  return Math.round(at / step) * step;
}

/**
 * The divider drag engine. `kids`: the panes of one group in order, each { px, min, fixed?, rigid?, closable?, canRail?,
 * rail? } (fixed = collapsed strip, rigid = a box that keeps its size and moves with the line). The divider lies between
 * kids[at] and kids[at + 1]; `delta` px moves it towards kids[at + 1]. Always computed from the drag-START snapshot, so
 * dragging back re-opens what docked earlier in the same drag.
 *  1. push-through: the pane the line moves towards shrinks first; at its minimum the next one gives way, down the line
 *     (rigid boxes last); panes behind the line are never pulled (never-pull).
 *  2. past every minimum, panes dock edge-first (the one nearest the group's far edge goes first): a list pane steps to
 *     its 64 px icon rail, then the 40 px slim rail, then docks; any other docks once dragCloses says so.
 *  3. the pane on the other side takes the room; a rail there re-opens to full once dragged past half-way.
 * Returns { px: number[], closed: boolean[], rail: (kind | null)[], moved } or null when the line cannot move.
 */
export function planDividerDrag(kids, at, delta, { row = true } = {}) {
  const n = kids.length;
  if (at < 0 || at + 1 >= n || !Number.isFinite(delta) || !delta) return null;
  if (delta < 0) { // mirror: always solve the "forward" case
    const r = planDividerDrag([...kids].reverse(), n - 2 - at, -delta, { row });
    return r && { px: r.px.reverse(), closed: r.closed.reverse(), rail: r.rail.reverse(), moved: -r.moved };
  }
  const px = kids.map((k) => k.px);
  const closed = kids.map(() => false);
  const rail = kids.map((k) => k.rail || null);
  const railable = (k) => row && Boolean(kids[k].canRail);
  let g = -1;
  for (let k = at; k >= 0; k--) if (!kids[k].rigid && !kids[k].fixed) { g = k; break; }
  if (g < 0) return null;
  const near = []; for (let k = at + 1; k < n; k++) near.push(k);
  const line = [...near.filter((k) => !kids[k].rigid), ...near.filter((k) => kids[k].rigid)];
  const floor = (k) => (rail[k] ? railPx(rail[k]) : kids[k].min);
  const slack = (k) => (kids[k].fixed || kids[k].rigid ? 0 : Math.max(0, kids[k].px - floor(k)));

  // a rail on the growing side opens again once dragged past half-way to its full width (slim -> icons first)
  let want = delta;
  if (rail[g] && railable(g)) {
    const raw = px[g] + delta;
    if (raw >= (COMPACT_PX + kids[g].min) / 2) { rail[g] = null; want = Math.max(delta, kids[g].min - px[g]); }
    else if (rail[g] === "slim40" && raw >= (COMPACT_PX + SLIM_PX) / 2) { rail[g] = "icon64"; want = COMPACT_PX - px[g]; }
    else return { px, closed, rail, moved: 0 };
  }

  const room = line.reduce((s, k) => s + slack(k), 0);
  let grow = 0;
  if (want <= room) {
    let left = want;
    for (const k of line) { const take = Math.min(slack(k), left); px[k] -= take; left -= take; if (left <= 0) break; }
    grow = want;
  } else {
    for (const k of line) px[k] -= slack(k);
    grow = room;
    let E = want - room; // how far the pointer is past the point where everything stopped
    const far = [...near].reverse().filter((k) => !kids[k].fixed && !kids[k].rigid && kids[k].closable !== false);
    for (let j = 0; j < far.length && E > 0; j++) {
      const k = far[j]; const s = px[k];
      let next = s; let shut = false;
      if (railable(k)) {
        const raw = (rail[k] ? railPx(rail[k]) : kids[k].min) - E;
        if (raw < CLOSE_PX) shut = true;
        else if (raw < (COMPACT_PX + SLIM_PX) / 2) next = SLIM_PX;
        else if (!rail[k] && raw < (COMPACT_PX + kids[k].min) / 2) next = COMPACT_PX;
        if (!shut && next !== s) {
          rail[k] = next === SLIM_PX ? "slim40" : "icon64";
          const freed = s - next; px[k] = next; grow += freed; // the line snaps to the rail
          E -= freed; if (E < 0) E = 0;
        }
        if (!shut) break; // sequential: a nearer pane only docks once this one has
      } else if (dragCloses({ px: s, min: kids[k].min, delta: E, room: 0, rail: false })) shut = true;
      else break;
      // dock it: its room goes to the line; any surplus to the next open pane outward (it now meets the edge)
      closed[k] = true; px[k] = 0;
      grow += Math.min(E, s); E -= s;
      if (E < 0) {
        const heir = far.slice(j + 1).find((x) => !closed[x]) ?? line.find((x) => !closed[x] && !kids[x].rigid);
        if (heir != null) px[heir] += -E; else grow += -E;
        E = 0;
      }
    }
  }
  if (kids[g].max != null) grow = Math.min(grow, Math.max(0, kids[g].max - kids[g].px));
  if (rail[g] !== (kids[g].rail || null)) { // the growing rail opened / stepped up: only if the other side gave enough
    const need = (rail[g] ? railPx(rail[g]) : kids[g].min) - kids[g].px;
    if (grow < need) return { px: kids.map((k) => k.px), closed: kids.map(() => false), rail: kids.map((k) => k.rail || null), moved: 0 };
  }
  px[g] = kids[g].px + grow;
  if (!grow && !closed.some(Boolean) && rail.every((r, k) => r === (kids[k].rail || null))) return null;
  return { px: px.map((v) => Math.max(0, Math.round(v))), closed, rail, moved: grow };
}

/** Double-click on a divider: only the pane on the side nearer the group's edge steps down one step:
 *  a list pane in a row full -> icons -> slim -> docked; any other pane docks. null: nothing to do. */
export function doubleClickStep({ outer, a, b, row = true }) {
  const k = outer === "a" ? a : b;
  if (!k) return null;
  if (row && k.canRail) {
    const s = nextRailStep(k.rail);
    if (s !== "close") return { side: outer, action: s };
  }
  return k.closable === false ? null : { side: outer, action: "close" };
}
/** Which side of a divider at `linePx` in a group `groupPx` long is "outer" (nearer the group's edge). */
export const outerSide = (linePx, groupPx) => (linePx <= groupPx / 2 ? "a" : "b");

/** Whole pixels: every visible member of every group but its largest gets a fixed `px` size (pxOf(path) = on-screen size
 *  along the group, or null to leave alone). Lines measured from one side then stay in line at every window size. */
export function pixelizeTree(tree, pxOf) {
  const t = clone(tree);
  const walk = (n, at) => {
    if (n.type === "tabs") return;
    const seen = n.children.map((c, i) => ({ c, i, px: pxOf([...at, i]) })).filter((k) => k.px != null && k.px > 0 && !k.c.closed);
    if (seen.length > 1) {
      const main = seen.reduce((a, b) => (b.px > a.px ? b : a));
      for (const k of seen) if (k !== main) k.c.px = Math.min(4000, Math.max(20, Math.round(k.px))); else delete k.c.px;
    }
    n.children.forEach((c, i) => walk(c, [...at, i]));
  };
  walk(t, []);
  return normalizeTree(t);
}

// ------------------------------------------------------------------ v1.2.3 undo history (pure)

/** Push a layout snapshot (keeps the last UNDO_LIMIT). Returns a new stack. */
export function pushUndo(stack, layout, limit = UNDO_LIMIT) {
  const next = [...(stack || []), clone(layout)];
  return next.length > limit ? next.slice(next.length - limit) : next;
}
/** { stack, layout } with the newest snapshot popped (layout null when empty). */
export function popUndo(stack) {
  if (!stack?.length) return { stack: [], layout: null };
  return { stack: stack.slice(0, -1), layout: stack[stack.length - 1] };
}

/**
 * v1.2.3: undo snapshot of ONLY the active profile (its saved tree + per-profile options). Undo never replaces
 * layout.profiles as a whole, so Ctrl+Z can never delete / resurrect / rename a saved profile.
 */
export function profileSnapshot(layout) {
  const name = layout?.active;
  const has = (o) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, name);
  return {
    profile: name,
    tree: has(layout?.profiles) ? clone(layout.profiles[name]) : null,
    opts: has(layout?.profileOpts) ? clone(layout.profileOpts[name]) : null,
  };
}
/** Put a profileSnapshot back into `layout` (new object). null when the snapshot belongs to another / missing profile. */
export function restoreProfileSnapshot(layout, snap) {
  if (!snap || !layout || snap.profile !== layout.active || !profileNames(layout).includes(snap.profile)) return null;
  const out = clone(layout);
  out.profiles = { ...(out.profiles || {}) };
  if (snap.tree) out.profiles[snap.profile] = clone(snap.tree); else delete out.profiles[snap.profile];
  out.profileOpts = { ...(out.profileOpts || {}) };
  if (snap.opts) out.profileOpts[snap.profile] = clone(snap.opts); else delete out.profileOpts[snap.profile];
  return out;
}

// ------------------------------------------------------------------ edits of the active profile (lock-aware)

/** Ops allowed while the layout is locked (bring things back into view, never rearrange). v1.2.5: hidePanel /
 *  showPanel follow a feature switch (System Metrics ON / OFF), so they work while locked too. */
export const LOCK_SAFE_OPS = Object.freeze(["activate", "activateStage", "open", "hidePanel", "showPanel"]);

// ------------------------------------------------------------------ v1.2.5 feature-driven hide / restore + divider nudges

/**
 * Where a panel sits, so it can be put back after being hidden: { near, zone, share? }. A panel stacked with others
 * comes back as a tab next to its first stack mate (zone "center"); a pane of its own comes back split off the
 * neighbouring pane on the same side it was on (row: left / right, col: top / bottom). null = not in the tree.
 */
export function panelSpot(tree, panelId) {
  const f = findTabs(tree, panelId); if (!f) return null;
  const mates = f.node.panels.filter((p) => p !== panelId);
  if (mates.length) return { near: mates[0], zone: "center" };
  if (!f.parent) return null;
  const before = f.parent.children[f.index - 1]; const after = f.parent.children[f.index + 1];
  const sib = before || after; const near = sib ? listPanels(sib)[0] : null;
  if (!near) return null;
  const row = f.parent.type === "row";
  const zone = before ? (row ? "right" : "bottom") : (row ? "left" : "top");
  const total = (f.parent.sizes || []).reduce((a, x) => a + x, 0) || 0;
  const share = total ? Math.round(((f.parent.sizes[f.index] || 0) / total) * 1000) / 10 : null;
  return { near, zone, ...(share ? { share } : {}) };
}

/** Hide a panel completely (neighbours reclaim its space). Returns { tree, spot } (tree unchanged when it can't go). */
export function hidePanel(tree, panelId) {
  const spot = panelSpot(tree, panelId);
  if (!spot && !hasPanel(tree, panelId)) return { tree, spot: null };
  const next = removePanel(tree, panelId);
  return next ? { tree: next, spot } : { tree, spot: null };
}

/** Put a hidden panel back at its remembered spot (falls back to the normal re-open rule). Already shown = activated. */
export function restorePanel(tree, panelId, spot) {
  if (hasPanel(tree, panelId)) return activatePanel(tree, panelId);
  if (spot && typeof spot === "object" && spot.near && hasPanel(tree, spot.near) && ZONES.includes(spot.zone)) {
    let out = spot.zone === "center" ? tabDrop(tree, panelId, spot.near) : splitDrop(tree, panelId, spot.near, spot.zone);
    if (out !== tree && out && spot.zone !== "center" && Number(spot.share) > 0 && Number(spot.share) < 100) {
      // give the restored pane its old share of the new split (the neighbour keeps the rest)
      const f = findTabs(out, panelId);
      if (f?.parent && f.parent.children.length === 2) {
        const p = f.parent; const tot = p.sizes.reduce((a, x) => a + x, 0) || 100;
        const mine = Math.max(5, Math.min(95, Number(spot.share))) / 100 * tot;
        const t = clone(out); const tp = nodeAt(t, f.path.slice(0, -1));
        tp.sizes = tp.children.map((_, i) => (i === f.index ? mine : tot - mine));
        out = normalizeTree(t);
      }
    }
    if (out && out !== tree) return out;
  }
  return addPanel(tree, panelId);
}

/**
 * Divider "Expand / Shrink <pane>": move `pct` % of the whole split from one neighbour to the other (a = index before
 * the divider grows by +pct, b = the one after shrinks). Neither side drops under `minPct` %. Returns new sizes.
 */
export function nudgeSizes(sizes, a, b, pct = 10, minPct = 5) {
  const out = [...sizes]; const tot = out.reduce((x, y) => x + y, 0) || 1;
  if (out[a] == null || out[b] == null) return out;
  const want = (pct / 100) * tot; const min = (minPct / 100) * tot;
  const d = want >= 0 ? Math.min(want, Math.max(0, out[b] - min)) : -Math.min(-want, Math.max(0, out[a] - min));
  out[a] += d; out[b] -= d;
  return out;
}
/** Divider "Split Evenly (50 / 50)": the two neighbours share their combined size equally. */
export function evenSizes(sizes, a, b) {
  const out = [...sizes]; if (out[a] == null || out[b] == null) return out;
  const avg = (out[a] + out[b]) / 2; out[a] = avg; out[b] = avg; return out;
}

/**
 * Apply one edit to the ACTIVE profile's tree. Refused (changed: false, reason: "locked") while the layout is locked,
 * except `activate` and `open`.
 * op: { kind: "move", panel, target, zone } | { kind: "remove", panel } | { kind: "add", panel, near? }
 *   | { kind: "sizes", path, sizes } | { kind: "activate", panel }
 *   v1.2.3: | { kind: "swap", panel, target } | { kind: "reorder", panel, target, slot }
 *   | { kind: "dock", panel } | { kind: "dock", path, back? } | { kind: "open", panel } | { kind: "open", path }
 *   | { kind: "collapse", panel, on } | { kind: "rail", panel, rail } | { kind: "resize", path, sizes?, close?, rail? }
 *   | { kind: "mirror" } | { kind: "setOpts", opts } | v1.2.3 Wave 2: { kind: "moveChild", path, delta }
 */
export function applyLayoutOp(layout, op) {
  const tree = activeTree(layout);
  if (layout.locked && !LOCK_SAFE_OPS.includes(op.kind)) return { layout, tree, changed: false, reason: "locked" };
  if (op.kind === "setOpts") {
    const out = setProfileOpts(layout, layout.active, op.opts || {});
    const same = JSON.stringify(out.profileOpts?.[layout.active]) === JSON.stringify(layout.profileOpts?.[layout.active]);
    return same ? { layout, tree, changed: false, reason: "no change" } : { layout: out, tree, changed: true };
  }
  let next;
  switch (op.kind) {
    case "move": next = movePanel(tree, op.panel, op.target, op.zone); if (next === tree) return { layout, tree, changed: false, reason: "limit" }; break;
    case "remove":
      // v1.3.24: a sidebar is never closed - its most-closed state is docked shut
      if (isSidebarPanel(op.panel)) { next = dockPanel(tree, op.panel); if (next === tree) return { layout, tree, changed: false, reason: "last panel" }; break; }
      next = removePanel(tree, op.panel); if (!next) return { layout, tree, changed: false, reason: "last panel" }; break;
    case "add": next = addPanel(tree, op.panel, op.near); if (next === tree) return { layout, tree, changed: false, reason: "limit" }; break;
    case "sizes": next = setSizes(tree, op.path, op.sizes); break;
    case "activate": next = activatePanel(tree, op.panel); break;
    case "activateStage": next = activateStagePanel(tree, op.panel); break;
    case "swap":
      if (hasPanel(tree, op.panel)) next = swapPanels(tree, op.panel, op.target);
      else { next = tabDrop(tree, op.panel, op.target); if (next === tree) return { layout, tree, changed: false, reason: "limit" }; }
      break;
    case "reorder": next = reorderTab(tree, op.panel, op.target, op.slot); break;
    case "dock": next = op.path ? dockAt(tree, op.path, op.back) : dockPanel(tree, op.panel); if (next === tree) return { layout, tree, changed: false, reason: "last panel" }; break;
    case "open": next = op.path ? openAt(tree, op.path) : openPanel(tree, op.panel); break;
    case "collapse": next = setCollapsed(tree, op.panel, op.on !== false); break;
    case "rail": next = setRail(tree, op.panel, op.rail); break;
    case "resize": next = applyResize(tree, op.path, op); if (next === tree) return { layout, tree, changed: false, reason: "last panel" }; break;
    case "mirror": next = mirrorTree(tree); break;
    case "moveChild": next = moveChild(tree, op.path, op.delta); break;
    case "hidePanel": next = hidePanel(tree, op.panel).tree; break;
    case "showPanel": next = restorePanel(tree, op.panel, op.spot); break;
    default: throw new Error(`unknown layout op '${op.kind}'`);
  }
  if (JSON.stringify(next) === JSON.stringify(tree)) return { layout, tree, changed: false, reason: "no change" };
  // v1.3.24: on the Chat tab, Chat can never be closed, docked shut or collapsed by ANY op (× / Close panel, dock,
  // divider double-click / dock menu, drag-to-dock, Ctrl+middle-click). Splits, moves and tab switches stay allowed.
  if (chatOnScreen(tree) && !chatStackOpen(next)) return { layout, tree, changed: false, reason: "chat stays open" };
  const out = clone(layout);
  out.profiles[out.active] = next;
  if (op.kind === "mirror") out.profileOpts = { ...(out.profileOpts || {}), [out.active]: { ...(out.profileOpts?.[out.active] || {}), mirror: !profileOptions(layout).mirror } };
  return { layout: out, tree: next, changed: true };
}
