// v2.0.0 Phase 2 (Pass 2B): Browser Tab Groups — Pillar #5.
// Pure, persistent tab-group manager for the built-in Browser. A tab belongs to at most one group; deleting a group
// only ungroups its tabs (never closes them). Colors are always looked up from TAB_GROUP_COLORS — user input never
// reaches CSS. Markup helpers escape every user string and emit zero inline handlers (wired by delegation upstream).
//
// v2.0.0 Beta.2-2 — ONE source of truth: the live tab/group model is web/browser_tabs.js (rendered + persisted by
// web/browser_panel.js / web/browser_strip.js). fromBrowserTabState() is a thin read-only adapter that maps that live
// state onto this module's group shape, so every v2 caller sees exactly the same groups the strip shows. The standalone
// store below is kept only for isolated callers/tests; the Browser panel never creates a second store.

const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Eight dark-mode-safe presets. */
export const TAB_GROUP_COLORS = Object.freeze([
  Object.freeze({ id: "gold", label: "Gold", hex: "#d4a72c" }),
  Object.freeze({ id: "blue", label: "Blue", hex: "#4c8dff" }),
  Object.freeze({ id: "purple", label: "Purple", hex: "#a371f7" }),
  Object.freeze({ id: "teal", label: "Teal", hex: "#2bb3a6" }),
  Object.freeze({ id: "green", label: "Green", hex: "#3fb950" }),
  Object.freeze({ id: "orange", label: "Orange", hex: "#f0883e" }),
  Object.freeze({ id: "pink", label: "Pink", hex: "#e85aad" }),
  Object.freeze({ id: "slate", label: "Slate", hex: "#8b98a9" }),
]);
export const DEFAULT_GROUP_COLOR = "blue";
export const DEFAULT_GROUP_NAME = "Group";
export const MAX_GROUP_NAME = 40;
export const TAB_GROUPS_KEY = "hmd_browser_tab_groups";

const COLOR_BY_ID = new Map(TAB_GROUP_COLORS.map((c) => [c.id, c]));
/** Valid preset id, else the default. */
export const normalizeColor = (c) => (typeof c === "string" && COLOR_BY_ID.has(c) ? c : DEFAULT_GROUP_COLOR);
/** Hex for a preset id (never user text). */
export const colorHex = (c) => COLOR_BY_ID.get(normalizeColor(c)).hex;
const HEX6 = /^#[0-9a-f]{6}$/i;
/** A validated #rrggbb (lowercased), else null — the only form of color that may ever reach a style attribute. */
const safeHex = (h) => (typeof h === "string" && HEX6.test(h) ? h.toLowerCase() : null);
/** Trimmed, whitespace-collapsed, max 40 chars; "" when empty. */
const cleanName = (n) => (typeof n === "string" ? n.replace(/\s+/g, " ").trim().slice(0, MAX_GROUP_NAME).trim() : "");
const validTabId = (t) => (typeof t === "string" && t.length > 0 && t.length <= 200) || (typeof t === "number" && Number.isFinite(t));
const clone = (g) => ({ ...g, tabIds: [...g.tabIds] });

export function createTabGroupStore({ storage = null, key = TAB_GROUPS_KEY } = {}) {
  /** @type {{id:string,name:string,color:string,collapsed:boolean,tabIds:(string|number)[],createdAt:number}[]} */
  let groups = [];
  let seq = 0;
  const newId = () => {
    let id;
    do id = `tg_${Date.now().toString(36)}_${(seq++).toString(36)}`; while (groups.some((g) => g.id === id));
    return id;
  };
  const find = (id) => groups.find((g) => g.id === id) || null;

  const persist = () => {
    if (!storage || typeof storage.setItem !== "function") return;
    try { storage.setItem(key, serialize()); } catch { /* quota / private mode: keep in memory */ }
  };
  /** Pull tabIds out of every group except `keep`; drop groups that become empty because of it. */
  const detach = (tabIds, keep = null) => {
    const set = new Set(tabIds);
    const emptied = [];
    for (const g of groups) {
      if (g === keep) continue;
      const before = g.tabIds.length;
      g.tabIds = g.tabIds.filter((t) => !set.has(t));
      if (before > 0 && g.tabIds.length === 0) emptied.push(g.id);
    }
    if (emptied.length) groups = groups.filter((g) => !emptied.includes(g.id));
    return emptied;
  };

  function serialize() {
    return JSON.stringify({ v: 1, groups });
  }

  function load(raw) {
    let data = raw;
    if (typeof raw === "string") {
      try { data = JSON.parse(raw); } catch { data = null; }
    }
    const list = Array.isArray(data) ? data : Array.isArray(data?.groups) ? data.groups : [];
    const seenTabs = new Set();
    const seenIds = new Set();
    const out = [];
    for (const g of list) {
      if (!g || typeof g !== "object") continue;
      let id = typeof g.id === "string" && /^[\w-]{1,64}$/.test(g.id) ? g.id : "";
      if (!id || seenIds.has(id)) id = `tg_l${out.length}_${(seq++).toString(36)}`;
      seenIds.add(id);
      const tabIds = [];
      for (const t of Array.isArray(g.tabIds) ? g.tabIds : []) {
        if (!validTabId(t) || seenTabs.has(t)) continue;
        seenTabs.add(t);
        tabIds.push(t);
      }
      out.push({
        id,
        name: cleanName(g.name) || DEFAULT_GROUP_NAME,
        color: normalizeColor(g.color),
        collapsed: g.collapsed === true,
        tabIds,
        createdAt: Number.isFinite(g.createdAt) ? g.createdAt : Date.now(),
      });
    }
    groups = out;
    return listGroups();
  }

  function listGroups() { return groups.map(clone); }
  function groupOfTab(tabId) { const g = groups.find((x) => x.tabIds.includes(tabId)); return g ? clone(g) : null; }

  function createGroup({ name = DEFAULT_GROUP_NAME, color = DEFAULT_GROUP_COLOR, tabIds = [] } = {}) {
    const ids = [...new Set((Array.isArray(tabIds) ? tabIds : []).filter(validTabId))];
    detach(ids);
    const g = { id: newId(), name: cleanName(name) || DEFAULT_GROUP_NAME, color: normalizeColor(color), collapsed: false, tabIds: ids, createdAt: Date.now() };
    groups.push(g);
    persist();
    return clone(g);
  }

  function renameGroup(groupId, name) {
    const g = find(groupId); const n = cleanName(name);
    if (!g || !n) return null;
    g.name = n; persist();
    return clone(g);
  }

  function setGroupColor(groupId, color) {
    const g = find(groupId);
    if (!g || typeof color !== "string" || !COLOR_BY_ID.has(color)) return null;
    g.color = color; persist();
    return clone(g);
  }

  function toggleCollapsed(groupId, force) {
    const g = find(groupId);
    if (!g) return null;
    g.collapsed = typeof force === "boolean" ? force : !g.collapsed;
    persist();
    return clone(g);
  }

  /** Removes the group; its tabs stay open, just ungrouped. Returns the ungrouped tab ids (or null). */
  function deleteGroup(groupId) {
    const g = find(groupId);
    if (!g) return null;
    groups = groups.filter((x) => x !== g);
    persist();
    return [...g.tabIds];
  }

  function addTab(groupId, tabId) {
    const g = find(groupId);
    if (!g || !validTabId(tabId)) return null;
    detach([tabId], g);
    if (!g.tabIds.includes(tabId)) g.tabIds.push(tabId);
    persist();
    return clone(g);
  }

  function removeTab(tabId) {
    const g = groups.find((x) => x.tabIds.includes(tabId));
    if (!g) return { removedFrom: null, deletedGroup: false };
    g.tabIds = g.tabIds.filter((t) => t !== tabId);
    const deletedGroup = g.tabIds.length === 0;
    if (deletedGroup) groups = groups.filter((x) => x !== g);
    persist();
    return { removedFrom: g.id, deletedGroup };
  }

  /** Drop closed tabs everywhere; empty groups go too. Returns ids of deleted groups. */
  function pruneTabs(validTabIds) {
    const valid = new Set(Array.isArray(validTabIds) || validTabIds instanceof Set ? validTabIds : []);
    let changed = false;
    for (const g of groups) {
      const next = g.tabIds.filter((t) => valid.has(t));
      if (next.length !== g.tabIds.length) { g.tabIds = next; changed = true; }
    }
    const deleted = groups.filter((g) => g.tabIds.length === 0).map((g) => g.id);
    if (deleted.length) { groups = groups.filter((g) => g.tabIds.length > 0); changed = true; }
    if (changed) persist();
    return deleted;
  }

  /** Ordered tabs -> which are on screen. Collapsed groups hide their tabs (except the active tab). */
  function visibleTabs(tabs, { activeTabId = null } = {}) {
    const order = (Array.isArray(tabs) ? tabs : []).map((t) => t?.id).filter(validTabId);
    const present = new Set(order);
    const byTab = new Map();
    for (const g of groups) for (const t of g.tabIds) byTab.set(t, g);
    const visibleTabIds = [];
    let hiddenCount = 0;
    for (const id of order) {
      const g = byTab.get(id);
      if (g && g.collapsed && id !== activeTabId) hiddenCount++;
      else visibleTabIds.push(id);
    }
    const out = groups
      .map((g) => ({ ...clone(g), tabIds: order.filter((id) => byTab.get(id) === g), count: g.tabIds.filter((t) => present.has(t)).length }))
      .filter((g) => g.count > 0);
    return { groups: out, visibleTabIds, hiddenCount };
  }

  if (storage && typeof storage.getItem === "function") {
    try { load(storage.getItem(key)); } catch { groups = []; }
  }

  return {
    createGroup, renameGroup, setGroupColor, toggleCollapsed, deleteGroup,
    addTab, removeTab, pruneTabs, groupOfTab, listGroups, visibleTabs, serialize, load,
  };
}

/**
 * Read-only adapter over the live web/browser_tabs.js state ({ tabs:[{id,groupId}], groups:[{id,title,color,collapsed}] }).
 * Returns groups in this module's shape — { id, name, color, hex, collapsed, tabIds (strip order), count } — so v2 callers
 * read the exact live groups instead of a second store. `hexOf(color)` resolves live colors (pass browser_tabs.js
 * groupColorHex); every resolved hex is validated, falling back to the preset lookup. Empty groups are skipped.
 */
export function fromBrowserTabState(tabsState, { hexOf = null } = {}) {
  const tabs = Array.isArray(tabsState?.tabs) ? tabsState.tabs : [];
  const list = Array.isArray(tabsState?.groups) ? tabsState.groups : [];
  const out = [];
  for (const g of list) {
    if (!g || typeof g !== "object" || !validTabId(g.id)) continue;
    const tabIds = tabs.filter((t) => t && t.groupId === g.id && validTabId(t.id)).map((t) => t.id);
    if (!tabIds.length) continue;
    let hex = null;
    if (typeof hexOf === "function") { try { hex = safeHex(hexOf(g.color)); } catch { hex = null; } }
    out.push({
      id: g.id,
      name: cleanName(g.title ?? g.name) || DEFAULT_GROUP_NAME,
      color: typeof g.color === "string" ? g.color : DEFAULT_GROUP_COLOR,
      hex: hex || safeHex(g.color) || colorHex(g.color),
      collapsed: g.collapsed === true,
      tabIds,
      count: tabIds.length,
    });
  }
  return out;
}

/** Compact color-coded group pill (delegated click via [data-btg-id]). */
export function groupPillHtml(group, { count, esc = escHtml } = {}) {
  if (!group) return "";
  const hex = safeHex(group.hex) || colorHex(group.color);
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : Array.isArray(group.tabIds) ? group.tabIds.length : 0;
  const name = cleanName(group.name) || DEFAULT_GROUP_NAME;
  const collapsed = group.collapsed === true;
  const badge = collapsed ? `<span class="btg-count">${n}</span>` : "";
  return `<button type="button" class="btg-pill${collapsed ? " collapsed" : ""}" data-btg-id="${esc(group.id)}" aria-expanded="${collapsed ? "false" : "true"}" title="${esc(name)}" style="--btg-color:${hex}"><span class="btg-dot"></span><span class="btg-name">${esc(name)}</span>${badge}</button>`;
}

/** Inline group edit menu: rename input, 8 swatches, ungroup. */
export function groupMenuHtml(group, { esc = escHtml } = {}) {
  if (!group) return "";
  const current = normalizeColor(group.color);
  const name = cleanName(group.name) || DEFAULT_GROUP_NAME;
  const swatches = TAB_GROUP_COLORS.map((c) => `<button type="button" class="btg-swatch${c.id === current ? " active" : ""}" data-btg-color="${c.id}" aria-label="${esc(c.label)}" aria-pressed="${c.id === current}" style="--btg-color:${c.hex}"></button>`).join("");
  return `<div class="btg-menu" role="dialog" data-btg-menu="${esc(group.id)}">`
    + `<input class="btg-rename" type="text" data-btg-rename maxlength="${MAX_GROUP_NAME}" value="${esc(name)}" aria-label="Group name">`
    + `<div class="btg-swatches" role="group" aria-label="Group color">${swatches}</div>`
    + `<button type="button" class="btg-ungroup" data-btg-ungroup>Ungroup</button>`
    + `</div>`;
}
