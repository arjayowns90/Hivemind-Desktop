// v1.3.0 built-in Browser tabs: the pure model behind the tab strip (no DOM; unit-tested in Node).
//
// A state is a plain frozen-by-convention object: every operation returns a NEW state, or the very same object when
// nothing changed. Two rules always hold (arrange()): pinned tabs sit at the front and never belong to a group, and the
// members of a group sit next to each other. Ids come from counters inside the state, so results are repeatable.
//
// Wave 3: soft tab cap raised to 60 while keeping active WebView2 live cap at 24 via automatic LRU eviction,
// InPrivate tabs (`private: true`, never persisted or added to closed history), sleeping tabs (`sleeping: true`),
// and full Chrome shortcut set (`Ctrl+H`, `Ctrl+D`, `Ctrl+J`, `Ctrl+P`, `Ctrl+S`, `Ctrl+U`, `Ctrl+F`, `Ctrl+Shift+N`).
import { comboFromKeyEvent } from "./keybinds.js";
import { DEFAULT_HOMEPAGE } from "./address_bar.js";

export { DEFAULT_HOMEPAGE };
export const BROWSER_TABS_KEY = "hmd_browser_tabs_v1";
/** Soft tab strip cap (active live WebView2 pages are capped at MAX_LIVE_TABS via LRU eviction). */
export const MAX_TABS = 60;
/** Active WebView2 pages alive concurrently (matches MAX_LIVE_TABS in src-tauri/src/native_browser.rs). */
export const MAX_LIVE_TABS = 24;
export const MAX_CLOSED = 20;
export const SLEEP_IDLE_MS = 15 * 60 * 1000;
export const GROUP_COLORS = Object.freeze(["blue", "red", "yellow", "green", "pink", "purple", "cyan", "grey"]);
export const GROUP_HEX = Object.freeze({ blue: "#8ab4f8", red: "#f28b82", yellow: "#fdd663", green: "#81c995", pink: "#ff8bcb", purple: "#c58af9", cyan: "#78d9ec", grey: "#bdc1c6" });
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
export const normalizeGroupColor = (c) => (typeof c === "string" && GROUP_COLORS.includes(c) ? c : typeof c === "string" && HEX_COLOR_RE.test(c) ? c.toLowerCase() : null);
export const groupColorHex = (c) => GROUP_HEX[c] || (typeof c === "string" && HEX_COLOR_RE.test(c) ? c.toLowerCase() : GROUP_HEX.grey);

const TITLE_MAX = 200; const GROUP_TITLE_MAX = 40; const URL_MAX = 8192; const ICON_MAX = 2048;
const ID_RE = /^[a-z0-9_-]{1,32}$/;
/** v2.3 (BRW-04): background agent tabs of the signed-in Browser (`agent-chat`, `agent-<10 hex>`); never private. */
export const AGENT_TAB_RE = /^agent-[a-z0-9_-]{1,26}$/;
export const isAgentTabId = (id) => typeof id === "string" && AGENT_TAB_RE.test(id);
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const webUrl = (v, max = URL_MAX) => (typeof v === "string" && v.length <= max && /^https?:\/\//i.test(v) ? v : "");
const makeTab = (id, t = {}) => ({
  id, url: webUrl(t.url), title: text(t.title, TITLE_MAX), favicon: webUrl(t.favicon, ICON_MAX), pinned: Boolean(t.pinned), groupId: t.groupId || null,
  muted: Boolean(t.muted), private: Boolean(t.private), sleeping: false, lastActiveAt: Number(t.lastActiveAt) || 0,
  playingAudio: false, loading: false, canGoBack: false, canGoForward: false, zoom: t.zoom >= 0.25 && t.zoom <= 5 ? Number(t.zoom) : 1,
  pageState: cleanPageState(t.pageState),
});

// ------------------------------------------------------------------ page memory (video second + scroll offset)
// v1.3.12: each tab remembers ONE page spot `{ key, t, sx, sy, at }`. `key` names the page (a YouTube video id, or the
// address without hash / time / tracking parameters), so a spot is only ever restored onto the same page: switching from
// video A to video B in one tab can never seek B to A's second, and a stale `&t=` in the address never changes the key.
/** Seconds below this (just started) and within MEDIA_END_GAP_S of the end (finished) are not worth resuming. */
export const MEDIA_MIN_S = 2;
export const MEDIA_END_GAP_S = 5;
const MEDIA_MAX_S = 1e6; const SCROLL_MAX = 1e7;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOST_RE = /(^|\.)youtube(-nocookie)?\.com$/i;
/** Address parameters that never change which page it is (media start times and ad tracking). */
const KEY_DROP_PARAM_RE = /^(t|time_continue|utm_[a-z0-9_]+|fbclid|gclid|msclkid)$/i;
const PAGE_KEY_RE = /^(yt:[A-Za-z0-9_-]{11}|https?:\/\/\S+)$/;

/** The YouTube video id of an address (watch, youtu.be, shorts, live, embed), or "". */
export function youTubeVideoId(url) {
  let u; try { u = new URL(url); } catch { return ""; }
  let id = "";
  if (u.hostname.toLowerCase() === "youtu.be") id = u.pathname.split("/")[1] || "";
  else if (YT_HOST_RE.test(u.hostname)) {
    if (u.pathname === "/watch") id = u.searchParams.get("v") || "";
    else id = /^\/(?:shorts|live|embed|v)\/([^/?#]+)/.exec(u.pathname)?.[1] || "";
  }
  return YT_ID_RE.test(id) ? id : "";
}
/** Which page an address shows, for page memory: `yt:<id>` for YouTube videos, else the address minus time/tracking params. */
export function pageStateKey(url) {
  if (typeof url !== "string" || !url || url.length > URL_MAX) return "";
  const yt = youTubeVideoId(url); if (yt) return `yt:${yt}`;
  let u; try { u = new URL(url); } catch { return ""; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  const kept = [...u.searchParams].filter(([k]) => !KEY_DROP_PARAM_RE.test(k));
  const q = kept.length ? `?${new URLSearchParams(kept)}` : "";
  const h = /^#[/!]/.test(u.hash) ? u.hash : ""; // hash routes (#/inbox) are pages; plain anchors (#section) are not
  return `${u.protocol}//${u.host}${u.pathname}${q}${h}`;
}
/** The second worth resuming from a media report `{ t, d, ended }`; 0 = nothing (not started, finished, or junk). */
export function mediaSecond({ t, d, ended } = {}) {
  const s = Number(t);
  if (ended || t === null || t === undefined || !Number.isFinite(s) || s < MEDIA_MIN_S || s > MEDIA_MAX_S) return 0;
  const dur = Number(d);
  if (d !== null && d !== undefined && Number.isFinite(dur) && dur > 0 && s >= dur - MEDIA_END_GAP_S) return 0;
  return Math.round(s * 10) / 10;
}
/** A saved page spot -> a clean one, or null (old saves without the field, junk, or nothing worth restoring). */
export function cleanPageState(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.key !== "string" || raw.key.length > URL_MAX || !PAGE_KEY_RE.test(raw.key)) return null;
  const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
  const ps = { key: raw.key, t: num(raw.t, MEDIA_MAX_S), sx: Math.round(num(raw.sx, SCROLL_MAX)), sy: Math.round(num(raw.sy, SCROLL_MAX)), at: num(raw.at, 1e14) };
  return ps.t || ps.sx || ps.sy ? ps : null;
}
const originOf = (url) => { try { return new URL(url).origin; } catch { return ""; } };
const sameSpot = (a, b) => (a && b ? a.key === b.key && a.t === b.t && a.sx === b.sx && a.sy === b.sy : a === b);
/**
 * Take in a page report `{ url, t, d, ended, sx, sy, mid }` for tab `id`. Unknown values (null: media mid-restore or
 * still loading, an ad, a YouTube player whose video id `mid` is not the address's video yet) keep the saved ones of
 * the SAME page; a different page starts from nothing. Reports from another site than the tab shows are ignored.
 */
export function recordPageState(s, id, report, now = Date.now()) {
  const t = tabById(s, id); if (!t || !report || typeof report !== "object") return s;
  const key = pageStateKey(report.url);
  if (!key || !t.url || originOf(report.url) !== originOf(t.url)) return s;
  const prev = t.pageState?.key === key ? t.pageState : null;
  const yt = key.startsWith("yt:") ? key.slice(3) : "";
  const mediaKnown = report.t !== null && report.t !== undefined && !(yt && report.mid && report.mid !== yt);
  const keep = (v, old) => (v === null || v === undefined ? old || 0 : v);
  const next = cleanPageState({ key, t: mediaKnown ? mediaSecond(report) : prev?.t || 0, sx: keep(report.sx, prev?.sx), sy: keep(report.sy, prev?.sy), at: now });
  if (sameSpot(next, t.pageState)) return s;
  return { ...s, tabs: s.tabs.map((x) => (x === t ? { ...x, pageState: next } : x)) };
}
/** What to restore when a fresh document of `url` starts in a tab that saved `saved`; null = nothing / another page. */
export function restorePlan(saved, url) {
  const ps = cleanPageState(saved);
  if (!ps || pageStateKey(url) !== ps.key) return null;
  return { t: ps.t, sx: ps.sx, sy: ps.sy };
}

// ------------------------------------------------------------------ state
/** One tab (blank by default; pass { url: DEFAULT_HOMEPAGE } for a pre-filled homepage tab). */
export function createTabsState({ url = "" } = {}) {
  return { tabs: [makeTab("t1", { url })], groups: [], activeId: "t1", closed: [], seq: 2, gseq: 1 };
}
export const tabById = (s, id) => s.tabs.find((t) => t.id === id) || null;
export const groupById = (s, id) => s.groups.find((g) => g.id === id) || null;
export const activeTab = (s) => tabById(s, s.activeId);
export const groupTabs = (s, groupId) => s.tabs.filter((t) => t.groupId === groupId);
/** Tabs the strip shows: everything except the members of collapsed groups. */
export const visibleTabs = (s) => s.tabs.filter((t) => !t.groupId || !groupById(s, t.groupId)?.collapsed);
/** The id the next addTab() / duplicateTab() / reopenClosedTab() will use. */
export const nextId = (s) => `t${s.seq}`;

/** Ungrouped pinned tabs first; groups stay in one contiguous piece (pinned members first inside each group); unknown/empty groups gone. */
function arrange(s) {
  const known = new Set(s.groups.map((g) => g.id));
  const list = s.tabs.map((t) => (t.groupId && !known.has(t.groupId) ? { ...t, groupId: null } : t));
  const tabs = list.filter((t) => t.pinned && !t.groupId); const done = new Set();
  for (const t of list) {
    if (t.pinned && !t.groupId) continue;
    if (!t.groupId) { tabs.push(t); continue; }
    if (done.has(t.groupId)) continue;
    done.add(t.groupId);
    const members = list.filter((x) => x.groupId === t.groupId);
    tabs.push(...members.filter((x) => x.pinned), ...members.filter((x) => !x.pinned));
  }
  return { ...s, tabs, groups: s.groups.filter((g) => done.has(g.id)) };
}

/** A saved state (JSON text or object) -> a clean one. Private tabs, junk, and transient flags are dropped. */
export function normalizeTabsState(raw) {
  let o = raw; if (typeof o === "string") { try { o = JSON.parse(o); } catch { o = null; } }
  if (!o || typeof o !== "object" || !Array.isArray(o.tabs)) return createTabsState();
  const seen = new Set(); const ok = (id) => typeof id === "string" && ID_RE.test(id) && !seen.has(id) && Boolean(seen.add(id));
  const groups = (Array.isArray(o.groups) ? o.groups : []).filter((g) => g && typeof g === "object" && ok(g.id)).slice(0, MAX_TABS)
    .map((g) => ({ id: g.id, title: text(g.title, GROUP_TITLE_MAX), color: normalizeGroupColor(g.color) || "grey", collapsed: Boolean(g.collapsed) }));
  seen.clear();
  const tabs = o.tabs.filter((t) => t && typeof t === "object" && !t.private && ok(t.id)).slice(0, MAX_TABS).map((t) => makeTab(t.id, t));
  if (!tabs.length) return { ...createTabsState(), closed: cleanClosed(o.closed) };
  const after = (list, letter) => 1 + Math.max(0, ...list.map((x) => Number(new RegExp(`^${letter}(\\d{1,9})$`).exec(x.id)?.[1]) || 0));
  const s = arrange({ tabs, groups, activeId: tabs.some((t) => t.id === o.activeId) ? o.activeId : tabs[0].id, closed: cleanClosed(o.closed), seq: after(tabs, "t"), gseq: after(groups, "g") });
  return s;
}
const cleanClosed = (list) => (Array.isArray(list) ? list : []).filter((c) => webUrl(c?.url)).slice(-MAX_CLOSED)
  .map((c) => ({ url: c.url, title: text(c.title, TITLE_MAX), pinned: Boolean(c.pinned), groupId: typeof c.groupId === "string" ? c.groupId : null }));

/** JSON text for storage: what comes back after a restart (private tabs & transient flags are NEVER persisted). */
export function serializeTabsState(s) {
  const pubTabs = s.tabs.filter((t) => !t.private);
  const pubIds = new Set(pubTabs.map((t) => t.id));
  const pubGroupIds = new Set(pubTabs.map((t) => t.groupId).filter(Boolean));
  const activeId = pubIds.has(s.activeId) ? s.activeId : (pubTabs[0]?.id || "t1");
  return JSON.stringify({
    v: 1, activeId, groups: s.groups.filter((g) => pubGroupIds.has(g.id)), closed: s.closed,
    tabs: pubTabs.map(({ id, url, title, favicon, pinned, groupId, muted, zoom, pageState }) => ({ id, url, title, favicon, pinned, groupId, muted, zoom, ...(pageState ? { pageState } : {}) })),
  });
}

// ------------------------------------------------------------------ tabs
/** Change fields of one tab (page events: url, title, favicon, loading, sleeping, ...). */
export function updateTab(s, id, patch) {
  const t = tabById(s, id); if (!t) return s;
  const next = { ...t };
  for (const k of ["loading", "canGoBack", "canGoForward", "playingAudio", "muted", "sleeping"]) if (k in patch) next[k] = Boolean(patch[k]);
  if ("url" in patch) next.url = webUrl(patch.url);
  if ("title" in patch) next.title = text(patch.title, TITLE_MAX);
  if ("favicon" in patch) next.favicon = webUrl(patch.favicon, ICON_MAX);
  if ("zoom" in patch) next.zoom = patch.zoom >= 0.25 && patch.zoom <= 5 ? Number(patch.zoom) : 1;
  if ("lastActiveAt" in patch && Number.isFinite(Number(patch.lastActiveAt))) next.lastActiveAt = Number(patch.lastActiveAt);
  if (Object.keys(next).every((k) => next[k] === t[k])) return s;
  return { ...s, tabs: s.tabs.map((x) => (x === t ? next : x)) };
}

/** Bring a tab to the front; a collapsed group it sits in opens; wakes a sleeping tab flag. */
export function setActiveTab(s, id, now = 0) {
  const t = tabById(s, id); if (!t) return s;
  const g = t.groupId ? groupById(s, t.groupId) : null;
  const stamp = now > 0 ? now : 0;
  const needStamp = stamp > 0 && t.lastActiveAt !== stamp;
  const needWake = Boolean(t.sleeping);
  if (s.activeId === id && !g?.collapsed && !needStamp && !needWake) return s;
  const tabs = needStamp || needWake ? s.tabs.map((x) => (x === t ? { ...x, sleeping: false, ...(needStamp ? { lastActiveAt: stamp } : {}) } : x)) : s.tabs;
  return { ...s, tabs, activeId: id, groups: g?.collapsed ? s.groups.map((x) => (x === g ? { ...g, collapsed: false } : x)) : s.groups };
}

/**
 * New tab at the end, or right after `afterId`. groupId: undefined = the group of `afterId`, null = none.
 * Returns the same state when MAX_TABS are open.
 */
export function addTab(s, { url = "", title = "", afterId = null, groupId, pinned = false, activate = true, muted = false, zoom = 1, favicon = "", private: isPrivate = false, lastActiveAt = 0, agentId = null } = {}) {
  if (s.tabs.length >= MAX_TABS) return s;
  if (agentId != null && (!isAgentTabId(agentId) || isPrivate || tabById(s, agentId))) return s; // an agent tab is unique and never private
  const id = agentId != null ? agentId : nextId(s); const from = afterId ? s.tabs.findIndex((t) => t.id === afterId) : -1;
  const gid = groupId === undefined ? (from >= 0 ? s.tabs[from].groupId : null) : groupById(s, groupId) ? groupId : null;
  let at = from >= 0 ? from + 1 : s.tabs.length;
  const members = (g) => s.tabs.reduce((a, t, i) => (t.groupId === g ? [...a, i] : a), []);
  if (gid && (from < 0 || s.tabs[from].groupId !== gid)) at = members(gid).at(-1) + 1; // joins at the end of the group
  else if (!gid && from >= 0 && s.tabs[from].groupId) at = members(s.tabs[from].groupId).at(-1) + 1; // never splits a group
  const tabs = s.tabs.slice(); tabs.splice(at, 0, makeTab(id, { url, title, pinned, groupId: gid, muted, zoom, favicon, private: isPrivate, lastActiveAt }));
  const next = arrange({ ...s, tabs, seq: s.seq + 1 });
  return activate ? setActiveTab(next, id, lastActiveAt) : next;
}
/** A copy right after the tab (same group, pinned stays pinned), in front. */
export function duplicateTab(s, id) {
  const t = tabById(s, id); if (!t) return s;
  return addTab(s, { url: t.url, title: t.title, favicon: t.favicon, pinned: t.pinned, muted: t.muted, zoom: t.zoom, private: t.private, afterId: id });
}

/** Close several tabs at once; private tabs are NEVER recorded in `closed`. */
function closeMany(s, ids, prefer = null) {
  const gone = new Set(ids.filter((id) => tabById(s, id))); if (!gone.size) return s;
  const closed = [...s.closed, ...s.tabs.filter((t) => gone.has(t.id) && t.url && !t.private).map(({ url, title, pinned, groupId }) => ({ url, title, pinned, groupId }))].slice(-MAX_CLOSED);
  const left = s.tabs.filter((t) => !gone.has(t.id));
  if (!left.length) { const id = nextId(s); return { ...s, tabs: [makeTab(id)], groups: [], activeId: id, closed, seq: s.seq + 1 }; }
  const next = arrange({ ...s, tabs: left, closed });
  if (!gone.has(s.activeId)) return next;
  const at = s.tabs.findIndex((t) => t.id === s.activeId); const home = s.tabs[at].groupId;
  const near = [...s.tabs.slice(at + 1), ...s.tabs.slice(0, at).reverse()].filter((t) => !gone.has(t.id)); // right neighbour first, like Chrome
  const shows = new Set(visibleTabs(next).map((t) => t.id));
  const pick = (prefer && near.find((t) => t.id === prefer)) || (home && near.find((t) => t.groupId === home)) || near.find((t) => shows.has(t.id)) || near[0];
  return setActiveTab(next, pick.id);
}
/** Close a tab. Closing the last one leaves one fresh blank tab. */
export const closeTab = (s, id) => closeMany(s, [id]);
/** Close everything except `keepId` and the pinned tabs. */
export const closeOtherTabs = (s, keepId) => (tabById(s, keepId) ? closeMany(s, s.tabs.filter((t) => !t.pinned && t.id !== keepId).map((t) => t.id), keepId) : s);
/** Close the unpinned tabs right of `fromId`. */
export function closeTabsToRight(s, fromId) {
  const at = s.tabs.findIndex((t) => t.id === fromId);
  return at < 0 ? s : closeMany(s, s.tabs.slice(at + 1).filter((t) => !t.pinned).map((t) => t.id), fromId);
}
/** Bring back the tab closed last (into its group while that still exists). */
export function reopenClosedTab(s) {
  const last = s.closed.at(-1); if (!last || s.tabs.length >= MAX_TABS) return s;
  return addTab({ ...s, closed: s.closed.slice(0, -1) }, { url: last.url, title: last.title, pinned: last.pinned, groupId: groupById(s, last.groupId) ? last.groupId : null });
}

/** Pin or unpin a tab. Grouped tabs KEEP their group (pinned members sit first inside their group); ungrouped tabs move to/from the front pinned block. */
export function togglePinTab(s, id) {
  const t = tabById(s, id); if (!t) return s;
  if (t.groupId) {
    return arrange({ ...s, tabs: s.tabs.map((x) => (x === t ? { ...x, pinned: !x.pinned } : x)) });
  }
  const rest = s.tabs.filter((x) => x !== t); const at = rest.filter((x) => x.pinned && !x.groupId).length;
  rest.splice(at, 0, { ...t, pinned: !t.pinned, groupId: null });
  return arrange({ ...s, tabs: rest });
}
export const toggleMuteTab = (s, id) => updateTab(s, id, { muted: !tabById(s, id)?.muted });

// ------------------------------------------------------------------ v2.4.2 (BRW-07) agent tab lifecycle
/** At most this many idle (no bee driving them), unviewed agent tabs stay open; older ones close automatically. */
export const MAX_IDLE_AGENT_TABS = 3;
/**
 * A bee ended (`agent_tab_release`): "close" its unviewed background tab, or "keep" it when the user is watching it
 * (in front), pinned it, it plays audio or the user opened it before (`watchedIds`). "none" = no such agent tab.
 */
export function agentTabReleaseDecision(s, id, { watchedIds = new Set() } = {}) {
  const t = isAgentTabId(id) ? tabById(s, id) : null;
  if (!t) return "none";
  return id === s.activeId || t.pinned || t.playingAudio || watchedIds.has(id) ? "keep" : "close";
}
/** Idle, unviewed agent tabs beyond MAX_IDLE_AGENT_TABS (oldest first) — never one a bee still drives (`ownedIds`). */
export function pickExcessIdleAgentTabs(s, ownedIds = new Set(), { max = MAX_IDLE_AGENT_TABS, watchedIds = new Set() } = {}) {
  const idle = s.tabs.filter((t) => isAgentTabId(t.id) && !ownedIds.has(t.id) && agentTabReleaseDecision(s, t.id, { watchedIds }) === "close");
  if (idle.length <= max) return [];
  idle.sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0));
  return idle.slice(0, idle.length - max).map((t) => t.id);
}
/** Close agent tabs without adding them to the "reopen closed tab" list (they were never the user's own tabs). */
export const closeAgentTabs = (s, ids) => { const next = closeMany(s, (ids || []).filter((id) => isAgentTabId(id))); return next === s ? s : { ...next, closed: s.closed }; };

// ------------------------------------------------------------------ LRU discard & auto-sleep
const isProtected = (t, activeId, downloadingIds, beeTabIds) =>
  t.id === activeId || t.pinned || t.playingAudio || downloadingIds?.has?.(t.id) || beeTabIds?.has?.(t.id);

/**
 * Pick the oldest idle live background tab to discard when live WebView2 pages reach MAX_LIVE_TABS.
 * Skips active, pinned, playingAudio, downloading, and bee-owned tabs.
 */
export function pickLruEvictTab(s, liveSet, { downloadingIds = new Set(), beeTabIds = new Set() } = {}) {
  const live = liveSet instanceof Set ? liveSet : new Set(liveSet || []);
  const candidates = s.tabs.filter((t) => live.has(t.id) && !isProtected(t, s.activeId, downloadingIds, beeTabIds));
  if (!candidates.length) return null;
  candidates.sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0));
  return candidates[0].id;
}

/**
 * Pick live, non-sleeping background tabs idle longer than `idleMs` (default 15 min) for automatic TrySuspend sleep.
 */
export function pickIdleSleepTabs(s, liveSet, { now = Date.now(), idleMs = SLEEP_IDLE_MS, downloadingIds = new Set(), beeTabIds = new Set() } = {}) {
  const live = liveSet instanceof Set ? liveSet : new Set(liveSet || []);
  return s.tabs
    .filter((t) => live.has(t.id) && !t.sleeping && !isProtected(t, s.activeId, downloadingIds, beeTabIds) && t.lastActiveAt > 0 && now - t.lastActiveAt >= idleMs)
    .map((t) => t.id);
}

// ------------------------------------------------------------------ groups
/** A new group from `tabIds` (pinned tabs stay pinned inside the group!), gathered at the first of them. Default colour: the first free one. */
export function createGroup(s, tabIds, { title = "", color } = {}) {
  const ids = new Set((tabIds || []).filter((id) => tabById(s, id))); if (!ids.size) return s;
  const id = `g${s.gseq}`; const used = new Set(s.groups.map((g) => g.color));
  const group = { id, title: text(title, GROUP_TITLE_MAX), color: normalizeGroupColor(color) || GROUP_COLORS.find((c) => !used.has(c)) || GROUP_COLORS[(s.gseq - 1) % GROUP_COLORS.length], collapsed: false };
  // a tab taken out of the middle of another group must not split it: the new group goes behind that group
  const first = s.tabs.findIndex((t) => ids.has(t.id)); const home = s.tabs[first].groupId;
  const members = s.tabs.filter((t) => ids.has(t.id)).map((t) => ({ ...t, groupId: id }));
  const rest = s.tabs.filter((t) => !ids.has(t.id));
  const before = s.tabs.slice(0, first).filter((t) => !ids.has(t.id)).length;
  const homeEnd = home ? rest.reduce((a, t, i) => (t.groupId === home ? i + 1 : a), -1) : -1;
  const splits = home && rest[before - 1]?.groupId === home && rest[before]?.groupId === home;
  rest.splice(splits ? homeEnd : before, 0, ...members);
  return arrange({ ...s, tabs: rest, groups: [...s.groups, group], gseq: s.gseq + 1 });
}
/** Rename, recolour (preset name or #rrggbb hex), collapse. Collapsing the group in front moves on to the nearest tab that still shows. */
export function updateGroup(s, groupId, patch = {}) {
  const g = groupById(s, groupId); if (!g) return s;
  const n = { ...g };
  if ("title" in patch) n.title = text(patch.title, GROUP_TITLE_MAX);
  const nc = normalizeGroupColor(patch.color);
  if (nc) n.color = nc;
  if ("collapsed" in patch) n.collapsed = Boolean(patch.collapsed);
  if (Object.keys(n).every((k) => n[k] === g[k])) return s;
  const next = { ...s, groups: s.groups.map((x) => (x === g ? n : x)) };
  if (!n.collapsed || g.collapsed || activeTab(s)?.groupId !== groupId) return next;
  const at = s.tabs.findIndex((t) => t.id === s.activeId); const shows = new Set(visibleTabs(next).map((t) => t.id));
  const near = [...s.tabs.slice(at + 1), ...s.tabs.slice(0, at).reverse()].find((t) => shows.has(t.id));
  return near ? { ...next, activeId: near.id } : next;
}
/** Move a tab into a group (pinned tabs stay pinned inside the group!). */
export function addTabToGroup(s, tabId, groupId) {
  const t = tabById(s, tabId); if (!t || !groupById(s, groupId) || t.groupId === groupId) return s;
  const rest = s.tabs.filter((x) => x !== t);
  const end = rest.reduce((a, x, i) => (x.groupId === groupId ? i + 1 : a), rest.length);
  rest.splice(end, 0, { ...t, groupId });
  const next = arrange({ ...s, tabs: rest });
  return s.activeId === tabId ? setActiveTab(next, tabId) : next; // the tab in front never vanishes into a collapsed group
}
/** Take a tab out of its group; it lands right behind it. */
export function removeTabFromGroup(s, tabId) {
  const t = tabById(s, tabId); if (!t?.groupId) return s;
  const rest = s.tabs.filter((x) => x !== t);
  const end = rest.reduce((a, x, i) => (x.groupId === t.groupId ? i + 1 : a), s.tabs.indexOf(t));
  rest.splice(end, 0, { ...t, groupId: null });
  return arrange({ ...s, tabs: rest });
}
/** Dissolve a group; its tabs stay where they are. */
export const ungroup = (s, groupId) => (groupById(s, groupId) ? arrange({ ...s, groups: s.groups.filter((g) => g.id !== groupId) }) : s);
/** Close a group with all its tabs. */
export const closeGroup = (s, groupId) => closeMany(s, groupTabs(s, groupId).map((t) => t.id));

// ------------------------------------------------------------------ order
/**
 * Move a tab so that it ends up at `toIndex` (its place in the finished list). targetGroupId: a group id joins that
 * group, null leaves any group, undefined decides by the new neighbours. Pinned tabs may belong to groups (pinned
 * members stay first inside their group); ungrouped pinned tabs stay at the front of the strip.
 */
export function moveTab(s, fromId, toIndex, { targetGroupId } = {}) {
  const t = tabById(s, fromId); if (!t) return s;
  const rest = s.tabs.filter((x) => x !== t); const ungroupedPins = rest.filter((x) => x.pinned && !x.groupId).length;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
  const span = (g) => { const i = rest.findIndex((x) => x.groupId === g); return i < 0 ? null : [i, rest.findLastIndex((x) => x.groupId === g) + 1]; };
  let at = clamp(toIndex, t.pinned ? 0 : ungroupedPins, rest.length);
  const left = rest[at - 1]?.groupId || null; const right = rest[at]?.groupId || null;
  let gid = null;
  if (targetGroupId === undefined) gid = left && left === right ? left : t.groupId && (left === t.groupId || right === t.groupId || !span(t.groupId)) ? t.groupId : null;
  else gid = groupById(s, targetGroupId) ? targetGroupId : null;
  if (gid) {
    const r = span(gid);
    if (r) at = clamp(at, ...r);
    else if (left && left === right) at = span(left)[1];
  } else if (t.pinned) {
    at = clamp(at, 0, ungroupedPins);
  } else if (left && left === right) {
    const r = span(left); at = at - r[0] < r[1] - at ? r[0] : r[1]; // not into the middle of a group
  }
  rest.splice(at, 0, { ...t, groupId: gid });
  const next = arrange({ ...s, tabs: rest });
  if (gid === t.groupId && next.tabs.every((x, i) => x.id === s.tabs[i].id && x.groupId === s.tabs[i].groupId)) return s;
  return s.activeId === fromId ? setActiveTab(next, fromId) : next;
}
/**
 * Where a dragged tab lands. `items` are the strip's pills from left to right, without the dragged tab:
 * { kind: "tab" | "group", id, left, right }. Returns { index, targetGroupId, x } for moveTab(); x = the drop mark.
 */
export function dropTarget(s, fromId, items, x) {
  const rest = s.tabs.filter((t) => t.id !== fromId); const list = items.filter((it) => it.kind === "group" || it.id !== fromId);
  let k = list.findIndex((it) => x < (it.left + it.right) / 2); if (k < 0) k = list.length;
  const prev = list[k - 1] || null; const next = list[k] || null;
  const groupOf = (it) => (it?.kind === "tab" ? tabById(s, it.id)?.groupId || null : null);
  const mark = prev ? prev.right : next ? next.left : 0;
  if (!prev) return { index: 0, targetGroupId: null, x: mark };
  if (prev.kind === "group") {
    const first = rest.findIndex((t) => t.groupId === prev.id);
    if (groupById(s, prev.id)?.collapsed) return { index: rest.findLastIndex((t) => t.groupId === prev.id) + 1, targetGroupId: null, x: mark };
    if (first >= 0) return { index: first, targetGroupId: prev.id, x: mark };
    const before = list[k - 2]; // the dragged tab is the only member: it stays in its group here
    return { index: !before ? 0 : before.kind === "tab" ? rest.findIndex((t) => t.id === before.id) + 1 : rest.findLastIndex((t) => t.groupId === before.id) + 1, targetGroupId: prev.id, x: mark };
  }
  const g = groupOf(prev); const stays = g && (groupOf(next) === g || x <= prev.right); // past the group's last tab = out of it
  return { index: rest.findIndex((t) => t.id === prev.id) + 1, targetGroupId: stays ? g : null, x: mark };
}

/** The next (dir > 0) or previous tab that shows, around the ends. */
export function nextTabId(s, dir = 1) {
  const ids = visibleTabs(s).map((t) => t.id); if (!ids.length) return s.activeId;
  const at = ids.indexOf(s.activeId);
  return at < 0 ? ids[dir > 0 ? 0 : ids.length - 1] : ids[(at + (dir > 0 ? 1 : -1) + ids.length) % ids.length];
}
/** Ctrl+1..8 = the nth tab that shows, Ctrl+9 = the last one. null = there is none. */
export function tabIdByIndex(s, n) {
  const list = visibleTabs(s);
  return (n === 9 ? list.at(-1) : n >= 1 && n <= 8 ? list[n - 1] : null)?.id ?? null;
}

// ------------------------------------------------------------------ shortcuts
/** Keys in Settings › Keybinds spelling -> action. Ctrl+Tab and Ctrl+Alt+1..6 are Hivemind's own and not in here. */
export const BROWSER_SHORTCUTS = Object.freeze({
  "Ctrl+T": "new_tab", "Ctrl+W": "close_tab", "Ctrl+Shift+T": "reopen_tab", "Ctrl+Shift+N": "new_private_tab",
  "Ctrl+L": "focus_url", "Ctrl+R": "reload", F5: "reload",
  "Ctrl+H": "history", "Ctrl+D": "bookmark", "Ctrl+J": "downloads",
  "Ctrl+P": "print", "Ctrl+S": "save_page", "Ctrl+U": "view_source", "Ctrl+F": "find",
  "Alt+Left": "back", "Alt+Right": "forward", "Ctrl+PageUp": "prev_tab", "Ctrl+PageDown": "next_tab", F12: "devtools",
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`Ctrl+${n}`, `tab_${n}`])),
});
const has = (combos, c) => (typeof combos?.has === "function" ? combos.has(c) : Array.isArray(combos) && combos.includes(c));
/** The browser action of a keydown, or null. A combination in `blockedCombos` (Hivemind's keybinds) is never taken. */
export function browserShortcutFromEvent(e, blockedCombos) {
  if (!e || e.isComposing || e.getModifierState?.("AltGraph")) return null;
  const combo = comboFromKeyEvent(e);
  return combo && Object.hasOwn(BROWSER_SHORTCUTS, combo) && !has(blockedCombos, combo) ? BROWSER_SHORTCUTS[combo] : null;
}
