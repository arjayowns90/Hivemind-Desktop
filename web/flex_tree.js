// FlexLayout docking model (pure: no DOM, no globals). Shared by the browser dock engine (web/flex_dock.js) and the
// server's settings validation (server/state_store.mjs), so a layout the UI can build is exactly a layout the server
// accepts.
//
// Tree nodes:
//   split: { type: "row" | "col", sizes: number[] (percent, sum 100), children: Node[] }
//   tabs:  { type: "tabs", active: "<panelId>", panels: ["chat", "diffs", ...] }
// Every panel id appears at most once in a tree. Trees are never mutated in place: every operation returns a new,
// normalized tree (empty tab stacks removed, single-child splits collapsed, same-direction splits flattened).

export const PANEL_IDS = Object.freeze(["projects", "threads", "metrics", "chat", "diffs", "terminal", "board", "arcade", "scheduled", "charts", "models", "protocol", "bees", "commands"]);
export const PANEL_TITLES = Object.freeze({
  projects: "Projects", threads: "Threads", metrics: "System Metrics", chat: "Chat", diffs: "Diffs", terminal: "CLI Terminal",
  board: "Board & Graph", arcade: "Arcade", scheduled: "Scheduled", charts: "Live Usage", models: "Model Controls", protocol: "Protocol & Wave", bees: "Bees",
  commands: "Commands",
});
/** v1.2: the slash-commands strip docks as a short pane directly above the Chat stack. */
export const COMMANDS_PANEL = "commands";
/** Center-stage panels (the top-bar tabs). */
export const STAGE_PANELS = Object.freeze(["chat", "diffs", "terminal", "board", "arcade", "scheduled"]);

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
export const MAX_PROFILES = 40;
export const PROFILE_NAME_MAX = 48;
export const LAYOUT_EXPORT_FORMAT = "hivemind-desktop-layout";

const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const known = (id) => PANEL_IDS.includes(id);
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

/** Normalize any (possibly sloppy) tree. Unknown / duplicate panels are dropped. Returns null when nothing is left. */
export function normalizeTree(node, seen = new Set()) {
  if (!isObj(node)) return null;
  if (node.type === "tabs") {
    const panels = [];
    for (const p of Array.isArray(node.panels) ? node.panels : []) if (known(p) && !seen.has(p)) { seen.add(p); panels.push(p); }
    if (!panels.length) return null;
    return { type: "tabs", active: panels.includes(node.active) ? node.active : panels[0], panels };
  }
  if (node.type !== "row" && node.type !== "col") return null;
  const kids = []; const sizes = [];
  const src = Array.isArray(node.children) ? node.children : [];
  const raw = scale100(src.map((_, i) => Number(node.sizes?.[i])));
  src.forEach((c, i) => {
    const n = normalizeTree(c, seen);
    if (!n) return;
    if (n.type === node.type) { // flatten same-direction nesting
      n.children.forEach((cc, j) => { kids.push(cc); sizes.push((raw[i] * n.sizes[j]) / 100); });
    } else { kids.push(n); sizes.push(raw[i]); }
  });
  if (!kids.length) return null;
  if (kids.length === 1) return kids[0];
  return { type: node.type, sizes: scale100(sizes), children: kids };
}

/** Strict validation (server side / imports): throws a readable Error, returns the normalized tree. */
export function validateTree(tree) {
  const seen = new Set();
  const walk = (n, depth) => {
    if (!isObj(n)) throw new Error("layout node must be an object");
    if (depth > MAX_DEPTH) throw new Error(`layout is nested deeper than ${MAX_DEPTH} levels`);
    if (n.type === "tabs") {
      if (!Array.isArray(n.panels) || !n.panels.length || n.panels.length > PANEL_IDS.length) throw new Error("tabs.panels must be a non-empty list of panel ids");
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
  const out = normalizeTree(tree);
  if (!out) throw new Error("layout must contain at least one panel");
  return out;
}

export function listPanels(tree) {
  const out = [];
  const walk = (n) => { if (!n) return; if (n.type === "tabs") out.push(...n.panels); else n.children.forEach(walk); };
  walk(tree);
  return out;
}
export const hasPanel = (tree, id) => listPanels(tree).includes(id);
/** Panels shown right now (the active tab of every stack). */
export function visiblePanels(tree) {
  const out = [];
  const walk = (n) => { if (!n) return; if (n.type === "tabs") out.push(n.active); else n.children.forEach(walk); };
  walk(tree);
  return out;
}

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

/** Remove a panel (closing it from the layout). Returns the new tree, or null when it was the last panel. */
export function removePanel(tree, panelId) {
  const t = clone(tree);
  const f = findTabs(t, panelId);
  if (!f) return normalizeTree(t);
  f.node.panels = f.node.panels.filter((p) => p !== panelId);
  if (f.node.active === panelId) f.node.active = f.node.panels[0];
  return normalizeTree(t);
}

/** Stack `panelId` as a tab in the stack holding `targetId` (optionally at `index`) and make it active. */
export function tabDrop(tree, panelId, targetId, index = -1) {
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

/** Split the stack holding `targetId` (or the whole dock for ROOT_TARGET) and put `panelId` on the `zone` side. */
export function splitDrop(tree, panelId, targetId, zone) {
  if (zone === "center") return tabDrop(tree, panelId, targetId);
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
  const near = nearId && hasPanel(tree, nearId) ? nearId : (STAGE_PANELS.find((p) => hasPanel(tree, p)) || listPanels(tree)[0]);
  return tabDrop(tree, panelId, near);
}

/** Dock the Commands strip as a short pane (7 %) directly above the stack holding Chat. */
export function commandsAboveChat(tree) {
  const t = splitDrop(tree, COMMANDS_PANEL, "chat", "top");
  const f = findTabs(t, COMMANDS_PANEL);
  const parent = f?.path?.length ? nodeAt(t, f.path.slice(0, -1)) : null;
  if (!parent || parent.type !== "col") return t;
  const i = f.path[f.path.length - 1]; const below = i + 1 < parent.children.length ? i + 1 : -1;
  if (below < 0) return t;
  const pair = parent.sizes[i] + parent.sizes[below];
  const sizes = [...parent.sizes]; sizes[i] = pair * 0.07; sizes[below] = pair * 0.93;
  return setSizes(t, f.path.slice(0, -1), sizes);
}

/** Make a panel the active tab of its stack. */
export function activatePanel(tree, panelId) {
  const t = clone(tree); const f = findTabs(t, panelId);
  if (f) f.node.active = panelId;
  return t;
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
    col([T(["projects"]), T(["threads"]), T(["metrics"])], [30, 42, 28]),
    stage(["chat", "diffs", "terminal", "board", "arcade", "scheduled"]),
    col([T(["charts"]), T(["models"]), T(["protocol"]), T(["bees"])], [32, 20, 16, 32]), // v1.2.1: taller 4-section Bees panel
  ], [14, 46, 40]),
  "Command Center Gen 2": () => row([
    stage(["chat", "diffs", "terminal", "board", "arcade", "scheduled"]),
    col([row([T(["charts"]), T(["metrics", "projects", "threads"])], [58, 42]), T(["models"]), T(["protocol"]), T(["bees"])], [36, 27, 14, 23]),
  ], [53, 47]),
  "Coding Focus": () => row([
    col([T(["projects"]), T(["threads"])], [40, 60]),
    stage(["diffs", "chat", "board", "scheduled"]),
    col([T(["terminal"]), T(["bees", "protocol", "charts", "models", "metrics", "arcade"])], [62, 38]),
  ], [14, 46, 40]),
  "Monitoring": () => row([
    col([T(["metrics"]), T(["charts"])], [34, 66]),
    col([T(["models"]), T(["bees"])], [46, 54]),
    col([T(["protocol"]), T(["commands"]), T(["chat", "board", "diffs", "terminal", "arcade", "scheduled", "projects", "threads"])], [18, 8, 74]),
  ], [33, 33, 34]),
  "Compact Dock": () => col([
    T(["commands"]),
    T(["chat", "diffs", "terminal", "board", "arcade", "scheduled"]),
    T(["bees", "protocol", "charts", "models", "metrics", "projects", "threads"]),
  ], [7, 57, 36]),
};
export const BUILTIN_PROFILE_NAMES = Object.freeze(Object.keys(BUILTINS));
export const DEFAULT_PROFILE = "Minimalist Gen 1";
export const isBuiltinProfile = (name) => BUILTIN_PROFILE_NAMES.includes(name);
export const builtinTree = (name) => (BUILTINS[name] ? normalizeTree(BUILTINS[name]()) : null);

export const DEFAULT_ASPECT_PROFILES = Object.freeze({
  portrait_9_16: "Compact Dock", narrow_dock: "Compact Dock", standard_16_9: "Minimalist Gen 1", ultrawide_21_9: "Coding Focus", superwide_32_9: "Monitoring",
});

export function defaultLayout() {
  return { locked: false, autoSwitchByAspect: true, active: DEFAULT_PROFILE, profiles: {}, aspectProfiles: { ...DEFAULT_ASPECT_PROFILES } };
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
  if (saved) { try { return validateTree(saved); } catch { /* fall back */ } }
  return builtinTree(name);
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
  for (const k of Object.keys(out)) if (!["locked", "autoSwitchByAspect", "active", "profiles", "aspectProfiles"].includes(k)) delete out[k];
  return out;
}

/** Lenient load of a stored layout: anything invalid falls back to defaults instead of throwing. */
export function migrateLayout(stored) {
  const base = defaultLayout();
  if (!isObj(stored)) return base;
  const out = { ...base };
  if (typeof stored.locked === "boolean") out.locked = stored.locked;
  if (typeof stored.autoSwitchByAspect === "boolean") out.autoSwitchByAspect = stored.autoSwitchByAspect;
  if (isObj(stored.profiles)) {
    for (const [n, t] of Object.entries(stored.profiles).slice(0, MAX_PROFILES)) {
      try { out.profiles[cleanProfileName(n)] = validateTree(t); } catch { /* skip a broken profile */ }
    }
  }
  const exists = (n) => isBuiltinProfile(n) || Object.prototype.hasOwnProperty.call(out.profiles, n);
  if (typeof stored.active === "string" && exists(stored.active)) out.active = stored.active;
  if (isObj(stored.aspectProfiles)) for (const [k, v] of Object.entries(stored.aspectProfiles)) if (ASPECT_BUCKETS.includes(k) && typeof v === "string" && exists(v)) out.aspectProfiles[k] = v;
  return out;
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
  if (out.active === a) out.active = b;
  for (const k of Object.keys(out.aspectProfiles)) if (out.aspectProfiles[k] === a) out.aspectProfiles[k] = b;
  return out;
}
/** Delete a custom profile, or reset an edited built-in back to its default. */
export function deleteProfile(layout, name) {
  const out = clone(layout);
  delete out.profiles[name];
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

/**
 * Apply one edit to the ACTIVE profile's tree. Refused (changed: false, reason: "locked") while the layout is locked.
 * op: { kind: "move", panel, target, zone } | { kind: "remove", panel } | { kind: "add", panel, near? }
 *   | { kind: "sizes", path, sizes } | { kind: "activate", panel }
 */
export function applyLayoutOp(layout, op) {
  const tree = activeTree(layout);
  if (layout.locked && op.kind !== "activate") return { layout, tree, changed: false, reason: "locked" };
  let next;
  switch (op.kind) {
    case "move": next = movePanel(tree, op.panel, op.target, op.zone); break;
    case "remove": next = removePanel(tree, op.panel); if (!next) return { layout, tree, changed: false, reason: "last panel" }; break;
    case "add": next = addPanel(tree, op.panel, op.near); break;
    case "sizes": next = setSizes(tree, op.path, op.sizes); break;
    case "activate": next = activatePanel(tree, op.panel); break;
    default: throw new Error(`unknown layout op '${op.kind}'`);
  }
  if (JSON.stringify(next) === JSON.stringify(tree)) return { layout, tree, changed: false, reason: "no change" };
  const out = clone(layout);
  out.profiles[out.active] = next;
  return { layout: out, tree: next, changed: true };
}
