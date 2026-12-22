// v2.5.0 Wave 3: the unified Plugins & Skills storefront (Claude Code + Antigravity + Codex + Hivemind) inside
// Settings › Extensions & Plugins. DOM-only inside #modalBack (GPU-00: zero new windows / HWNDs / overlays):
//   - opaque, NON-sticky header (no backdrop-filter / will-change anywhere in .plg-*, GPU-09): title, Browse · Installed
//     tabs, Type + Provider pills, ONE 200 ms debounced search (the input is never re-rendered, so focus + caret stay),
//     Refresh with per-CLI freshness chips and an in-flow `+ Add` <details> (MNU-07: in-flow, never a popover).
//   - Browse: "Your plugins" strip (never @builtin), 2-column shelves, "Show unreviewed (N)" (default OFF), compact
//     cards; "Show all →" / search switch to a cursor-paged grid that REPLACES its page (PAGE_SIZE 24, MAX_CARDS 48 hard
//     cap, Previous / Next; nothing ever appends).
//   - Details: an in-flow view (← Back) with source, commit / review status, components, reach (only from the
//     server's computeReach(), PLG-03), two-step Install / Enable / Disable / Update / Uninstall (plan -> explicit
//     confirm -> apply; a plugin's declared command is shown verbatim for approval) and 1-click Share for skills.
//   - Installed: collapsible sections that stay mounted — native CLI plugins (+ toggle-only Built-in), Skills, MCP
//     Servers (•••• masked), Rules, HMD UI Plugins & Themes, Cross-CLI Bridge (rendered by extensions_panel.js) and the
//     Local v2 sandboxed plugins host ([data-v2o-host="plugins"]).
// Every catalog / CLI string is untrusted and passes through esc(). Targets are resolved server-side (PLG-01): the
// client only ever sends { cli, catalogId } / an installed id / a plan token.
import { esc } from "./api.js";

export const MAX_CARDS = 48;
export const PAGE_SIZE = 24;
export const SEARCH_DEBOUNCE_MS = 200;
export const YOUR_PLUGINS_MAX = 6;
export const STORE_TABS = Object.freeze([["browse", "Browse"], ["installed", "Installed"]]);
export const TYPE_PILLS = Object.freeze([["all", "All"], ["skills", "Skills"], ["connectors", "Connectors"], ["plugins", "Plugins"], ["themes", "Themes & Rules"]]);
export const PROVIDER_PILLS = Object.freeze([["all", "All"], ["claude", "Claude"], ["agy", "Antigravity"], ["codex", "Codex"], ["hmd", "Hivemind"]]);
export const NATIVE_CLIS = Object.freeze(["claude", "agy", "codex"]);
export const CLI_LABEL = Object.freeze({ claude: "Claude", agy: "Antigravity", codex: "Codex", hmd: "Hivemind" });
export const CLI_SHORT = Object.freeze({ claude: "Claude", agy: "AGY", codex: "Codex" });
export const REVIEW_BADGE = Object.freeze({ anthropic: "Anthropic Official", partner: "Partner Reviewed" });
export const ACTION_LABEL = Object.freeze({ install: "Install", enable: "Enable", disable: "Disable", update: "Update", uninstall: "Uninstall" });
/** Bridge target id per CLI for 1-click Share (server/extensions.mjs BRIDGE_TARGETS). */
export const SHARE_TARGET = Object.freeze({ claude: "claude", agy: "antigravity", codex: "codex" });
/** Which skill / MCP sources belong to which provider pill (unknown / project sources show under every provider). */
export const SOURCE_PROVIDER = Object.freeze({ "claude-code": "claude", antigravity: "agy", "antigravity-plugin": "agy", codex: "codex", "project-agents": "codex", "hmd-plugin": "hmd", hmd: "hmd" });
/** Installed-tab sections -> the Type pills that show them (and the providers, when not every provider). */
export const SECTION_TYPES = Object.freeze({
  native: ["plugins", "connectors", "skills"], skills: ["skills"], mcp: ["connectors"], rules: ["themes"], themes: ["themes", "plugins"],
  bridge: ["skills", "connectors", "themes"], local: ["plugins"],
});
export const SECTION_PROVIDERS = Object.freeze({ themes: ["hmd"], local: ["hmd"], native: ["claude", "agy", "codex"] });
const COMP_LABEL = Object.freeze({ skills: "Skills", commands: "Commands", agents: "Agents", hooks: "Hooks", mcpServers: "MCP", themes: "Themes" });
const HUES = 8;

// ------------------------------------------------------------------ pure helpers (unit-tested in Node)

export function sectionVisible(id, { type = "all", provider = "all" } = {}) {
  const types = SECTION_TYPES[id] || [];
  const provs = SECTION_PROVIDERS[id] || null;
  return (type === "all" || types.includes(type)) && (provider === "all" || !provs || provs.includes(provider));
}
export const providerMatches = (source, provider) => !provider || provider === "all" || !SOURCE_PROVIDER[source] || SOURCE_PROVIDER[source] === provider;

/** One or two crisp letters for the icon tile (no remote images, ever). */
export function monogram(name) {
  const words = String(name || "").replace(/@.*$/, "").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}
export function monogramHue(name) {
  let h = 0;
  for (const ch of String(name || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % HUES;
}
export const isBuiltin = (p) => Boolean(p) && (p.builtin === true || /@builtin$/i.test(String(p.id || "")));
/** { user, builtin }: @builtin entries are toggle-only and never sit in "Your plugins". */
export function splitBuiltin(list) {
  const user = []; const builtin = [];
  for (const p of Array.isArray(list) ? list : []) (isBuiltin(p) ? builtin : user).push(p);
  return { user, builtin };
}
/** Up to YOUR_PLUGINS_MAX installed user plugins (never @builtin) for the Browse strip. */
export function yourPlugins(installedSnap, provider = "all") {
  const out = [];
  for (const cli of NATIVE_CLIS) {
    if (provider !== "all" && provider !== cli) continue;
    for (const p of splitBuiltin(installedSnap?.clis?.[cli]?.installed).user) out.push({ ...p, cli });
  }
  return { items: out.slice(0, YOUR_PLUGINS_MAX), total: out.length };
}
export function componentSummary(c) {
  return Object.keys(COMP_LABEL).filter((k) => Number(c?.[k]) > 0).map((k) => COMP_LABEL[k]).join(" · ");
}
/** Verified (reviewed + pinned) / Unpinned (published commit differs from the reviewed one) / Unreviewed. */
export function reviewStatus(it) {
  if (it?.unpinned) return { key: "unpinned", label: "Unpinned" };
  if (it && (it.reviewTier === "anthropic" || it.reviewTier === "partner")) return { key: "verified", label: "Verified", tier: it.reviewTier };
  return { key: "unreviewed", label: "Unreviewed" };
}
/** Honest reach badges, ONLY from a server computeReach() result ({ claude, agy, codex, accountScope }). */
export function reachBadges(reach) {
  if (!reach || typeof reach !== "object") return [];
  const on = NATIVE_CLIS.filter((c) => reach[c] === "native" || reach[c] === "bridged");
  if (!on.length) return [];
  const out = on.length === NATIVE_CLIS.length ? ["All Bees"] : on.map((c) => CLI_SHORT[c]);
  if (typeof reach.accountScope === "string" && reach.accountScope) out.push(reach.accountScope);
  return out;
}
export function freshnessLabel(f) {
  const st = f?.status;
  if (st === "fresh") return "Live";
  if (st === "stale") return "Cached";
  if (st === "probing") return "Checking…";
  if (st === "timeout") return "Timed out";
  return "Not found";
}
export function freshnessChipsHtml(freshness) {
  return ["claude", "codex", "agy"].map((cli) => {
    const f = freshness?.[cli];
    return `<span class="plg-chip" data-fresh="${esc(f?.status || "missing")}" data-tip="${esc(f?.error || "")}">${esc(CLI_SHORT[cli])}: ${esc(freshnessLabel(f))}</span>`;
  }).join("");
}

// ---- page-replace cursor pager (never appends; hard cap MAX_CARDS)
export function createPager() { return { cursor: null, stack: [], items: [], nextCursor: null, total: 0 }; }
export function applyPage(pager, resp) {
  pager.items = (Array.isArray(resp?.items) ? resp.items : []).slice(0, MAX_CARDS); // REPLACE the page
  pager.nextCursor = typeof resp?.nextCursor === "string" && resp.nextCursor ? resp.nextCursor : null;
  pager.total = Math.max(0, Number(resp?.total) || 0);
  return pager;
}
export function pagerNext(p) { if (!p.nextCursor) return false; p.stack.push(p.cursor); p.cursor = p.nextCursor; return true; }
export function pagerPrev(p) { if (!p.stack.length) return false; p.cursor = p.stack.pop(); return true; }
export function pagerReset(p) { p.cursor = null; p.stack = []; p.nextCursor = null; return p; }
export function pageLabel(p) {
  if (!p.items.length) return "0 results";
  const start = Number.parseInt(String(p.cursor || "0"), 10) || 0;
  return `${start + 1}–${start + p.items.length} of ${p.total}`;
}

export function catalogUrl({ provider = "all", type = "all", category = "", q = "", showUnreviewed = false, cursor = null } = {}) {
  const sp = new URLSearchParams();
  sp.set("cli", provider); sp.set("type", type);
  if (category) sp.set("category", String(category).slice(0, 60));
  if (q) sp.set("q", String(q).slice(0, 80));
  if (showUnreviewed) sp.set("showUnreviewed", "1");
  if (cursor) sp.set("cursor", String(cursor));
  sp.set("limit", String(Math.min(PAGE_SIZE, MAX_CARDS)));
  return `/api/cli-plugins/catalog?${sp}`;
}
export function shelvesUrl({ provider = "all", type = "all", showUnreviewed = false } = {}) {
  const sp = new URLSearchParams({ provider, type });
  if (showUnreviewed) sp.set("showUnreviewed", "1");
  return `/api/cli-plugins/shelves?${sp}`;
}
/** Shelf id -> the catalog `category` that "Show all →" pages through. */
export const shelfCategory = (id) => (id === "anthropic" || id === "partner" ? id : String(id || "").replace(/^cat:/, ""));

export function resultText(r) {
  const what = `${ACTION_LABEL[r?.action] || "Change"} ${r?.target || ""}`.trim();
  if (r?.status === "verified") return `${what}: done (verified)`;
  if (r?.status === "unchanged") return `${what}: nothing changed`;
  if (r?.status === "unverified") return `${what}: finished, but could not be verified`;
  return `${what} failed${r?.message ? ` — ${r.message}` : ""}`;
}

/** Keep focus + caret of a matching input across a re-render (fn may replace its DOM). */
export function preserveFocus(root, sel, fn) {
  const doc = root?.ownerDocument || globalThis.document;
  const a = doc?.activeElement;
  const had = Boolean(a && a.matches?.(sel) && root.contains?.(a));
  const s = had ? a.selectionStart : null; const e = had ? a.selectionEnd : null;
  fn();
  if (!had) return;
  const n = root.querySelector(sel);
  if (n && doc.activeElement !== n) { n.focus(); try { n.setSelectionRange(s, e); } catch { /* not a text input */ } }
}

// ------------------------------------------------------------------ HTML builders

const pillsHtml = (list, cur, attr) => list.map(([id, label]) => `<button type="button" class="plg-pill${cur === id ? " on" : ""}" ${attr}="${esc(id)}" aria-pressed="${cur === id}">${esc(label)}</button>`).join("");
const badge = (text, attrs = "") => `<span class="plg-badge"${attrs ? ` ${attrs}` : ""}>${esc(text)}</span>`;

export function reviewBadgeHtml(it) {
  const rs = reviewStatus(it);
  return rs.key === "verified" ? badge(REVIEW_BADGE[rs.tier], `data-review="${esc(rs.tier)}"`) : badge(rs.label, `data-review="${rs.key}"`);
}
const reachHtml = (reach) => reachBadges(reach).map((b) => badge(b, "data-reach")).join("");

/** One compact catalog / installed card (monogram tile, title, 2-line summary, metadata, + / … action). */
export function cardHtml(it) {
  const name = it?.name || it?.pluginId || it?.catalogId || it?.id || "Plugin";
  const id = it?.pluginId || it?.catalogId || it?.id || "";
  const cli = it?.cli || "";
  const meta = [CLI_LABEL[cli] || cli, componentSummary(it?.components)].filter(Boolean).join(" · ");
  const installed = Boolean(it?.installed) || Boolean(it?.id && !it?.catalogId);
  const action = installed
    ? `<button type="button" class="plg-act" data-plg-open="${esc(cli)}" data-id="${esc(id)}" aria-label="Manage ${esc(name)}" data-tip="Manage">…</button>`
    : it?.installable
      ? `<button type="button" class="plg-act plus" data-plg-install="${esc(cli)}" data-id="${esc(id)}" aria-label="Install ${esc(name)}" data-tip="Install">+</button>`
      : `<button type="button" class="plg-act" data-plg-open="${esc(cli)}" data-id="${esc(id)}" aria-label="Details for ${esc(name)}" data-tip="Details only">…</button>`;
  return `<div class="plg-card" data-cli="${esc(cli)}"><span class="plg-tile" data-hue="${monogramHue(name)}" aria-hidden="true">${esc(monogram(name))}</span>
    <button type="button" class="plg-card-main" data-plg-open="${esc(cli)}" data-id="${esc(id)}"><b class="plg-card-t">${esc(name)}</b><span class="plg-card-d">${esc(it?.description || "")}</span>
    <span class="plg-card-m"><span>${esc(meta)}</span>${it?.version ? `<span>v${esc(it.version)}</span>` : ""}${installed && !it?.catalogId ? (it?.enabled === false ? badge("Disabled") : badge("Installed", 'data-review="installed"')) : reviewBadgeHtml(it)}${reachHtml(it?.reach)}</span></button>${action}</div>`;
}

export function hmdCardHtml(p) {
  const name = p?.name || p?.id || "Plugin";
  return `<div class="plg-card" data-cli="hmd"><span class="plg-tile" data-hue="${monogramHue(name)}" aria-hidden="true">${esc(monogram(name))}</span>
    <button type="button" class="plg-card-main" data-plg-goto="themes"><b class="plg-card-t">${esc(name)}</b><span class="plg-card-d">${esc(p?.description || "")}</span>
    <span class="plg-card-m"><span>Hivemind${p?.hasCss ? " · Theme" : ""}${p?.skills ? " · Skills" : ""}</span>${p?.version ? `<span>v${esc(p.version)}</span>` : ""}</span></button>
    <input type="checkbox" class="sw" data-plg-hmd-toggle="${esc(p?.id || "")}" ${p?.enabled ? "checked" : ""} aria-label="Enable ${esc(name)}"></div>`;
}

/**
 * ONE shared Browse card budget: "Your plugins" + the result page (search / Show all) + every shelf + the HMD shelf
 * together mount at most `max` (MAX_CARDS) cards. Inputs are wanted counts (shelves: one count per shelf).
 */
export function allocateBrowseCards({ yours = 0, page = 0, shelves = [], hmd = 0 } = {}, max = MAX_CARDS) {
  let left = Math.max(0, Math.floor(Number(max) || 0));
  const take = (n) => { const k = Math.max(0, Math.min(left, Math.floor(Number(n) || 0))); left -= k; return k; };
  const out = { yours: take(yours), page: take(page), shelves: (Array.isArray(shelves) ? shelves : []).map(take), hmd: take(hmd) };
  out.total = out.yours + out.page + out.shelves.reduce((a, b) => a + b, 0) + out.hmd;
  return out;
}

export function yourPluginsHtml(yp, { budget = MAX_CARDS } = {}) {
  const items = (yp?.items || []).slice(0, Math.max(0, budget));
  if (!items.length) return "";
  return `<section class="plg-strip" data-plg-yours><header class="plg-shelf-h"><h4>Your plugins <span class="plg-count">${yp.total}</span></h4><button type="button" class="plg-link" data-plg-tab="installed">Show all →</button></header>
    <div class="plg-cards">${items.map(cardHtml).join("")}</div></section>`;
}

/** `budget` = one count per shelf (from allocateBrowseCards) or a single total shared in order. */
export function shelvesHtml(resp, { budget = MAX_CARDS } = {}) {
  const all = Array.isArray(resp?.shelves) ? resp.shelves : [];
  if (!all.length) return `<p class="plg-empty">No reviewed plugins to show yet — press <b>Refresh</b> to load each CLI's catalog${resp?.counts?.unreviewed ? ", or show unreviewed ones" : ""}.</p>`;
  const counts = Array.isArray(budget) ? budget : allocateBrowseCards({ shelves: all.map((s) => Math.min(6, (s.items || []).length)) }, budget).shelves;
  const shelves = all.map((s, i) => ({ s, n: Math.min(6, counts[i] || 0) })).filter((x) => x.n > 0);
  return `<div class="plg-shelves">${shelves.map(({ s, n }) => `<section class="plg-shelf" data-shelf="${esc(s.id)}"><header class="plg-shelf-h"><h4>${esc(s.title)} <span class="plg-count">${Number(s.total) || 0}</span></h4>${Number(s.total) > n ? `<button type="button" class="plg-link" data-plg-showall="${esc(shelfCategory(s.id))}" data-title="${esc(s.title)}">Show all →</button>` : ""}</header>
    <div class="plg-cards">${(s.items || []).slice(0, n).map(cardHtml).join("")}</div></section>`).join("")}</div>`;
}

export function pageHtml(pager, title = "Results", { budget = MAX_CARDS } = {}) {
  const cap = Math.max(0, Math.min(MAX_CARDS, budget));
  return `<section class="plg-page"><header class="plg-shelf-h"><h4>${esc(title)} <span class="plg-count">${pager.total}</span></h4><span class="muted">${esc(pageLabel(pager))}</span></header>
    ${pager.items.length ? `<div class="plg-cards plg-grid">${pager.items.slice(0, cap).map(cardHtml).join("")}</div>` : `<p class="plg-empty">Nothing matches.</p>`}
    <div class="plg-pager"><button type="button" class="btn sm" data-plg-page="prev" ${pager.stack.length ? "" : "disabled"}>← Previous</button><button type="button" class="btn sm" data-plg-page="next" ${pager.nextCursor ? "" : "disabled"}>Next →</button></div></section>`;
}

/**
 * The exact command a plugin declared (Claude `shownCommand`), shown COMPLETE and verbatim (escaped, newlines kept) in a
 * <pre> for an explicit approval. Without the full text there is nothing to approve: no Approve button is rendered.
 */
export function approvalHtml(r) {
  const cmd = r?.command || {};
  const text = typeof cmd.text === "string" ? cmd.text : "";
  if (!text.trim() || !r?.acceptCommandToken) {
    return `<div class="plg-confirm plg-approval" data-plg-approval><p class="plg-warn">${esc(r?.target || "This plugin")} declared a command that cannot be shown in full, so it cannot be approved. Nothing has run.</p>
    <div class="ext-actions"><button type="button" class="btn sm ghost" data-plg-cancel>Close</button></div></div>`;
  }
  return `<div class="plg-confirm plg-approval" data-plg-approval><b>${esc(r?.target || "This plugin")} wants to run a command</b>
    <p class="desc">Claude Code will run this exact command during install only if you approve it. Nothing has run yet.</p>
    <pre class="plg-cmd">${esc(text)}</pre><small class="muted">sha256 ${esc(String(cmd.sha256 || "").slice(0, 16))}…</small>
    <div class="ext-actions"><button type="button" class="btn sm primary" data-plg-accept="${esc(r?.acceptCommandToken || "")}">Approve command &amp; install</button><button type="button" class="btn sm ghost" data-plg-cancel>Cancel</button></div></div>`;
}

export function planHtml(plan, { running = false } = {}) {
  const label = ACTION_LABEL[plan?.action] || "Apply";
  const unreviewed = plan?.action === "install" && plan?.reviewTier === "none";
  return `<div class="plg-confirm" data-plg-confirm><b>${esc(label)} ${esc(plan?.target || "")}</b>${plan?.scope ? ` <span class="muted">· scope ${esc(plan.scope)}</span>` : ""}${unreviewed ? ` ${badge("Unreviewed", 'data-review="unreviewed"')}` : ""}
    ${(plan?.warnings || []).map((w) => `<p class="plg-warn">${esc(w)}</p>`).join("")}
    ${plan?.source?.repo ? `<p class="desc">Source: ${esc(plan.source.repo)}${plan.source.sha ? ` @ ${esc(String(plan.source.sha).slice(0, 12))}` : ""}</p>` : ""}
    <div class="ext-actions"><button type="button" class="btn sm primary" data-plg-apply ${running ? "disabled" : ""}>${running ? "Working…" : `Confirm ${esc(label)}`}</button><button type="button" class="btn sm ghost" data-plg-cancel ${running ? "disabled" : ""}>Cancel</button></div></div>`;
}

function pendingHtml(p) {
  if (!p) return "";
  if (p.kind === "plan") return planHtml(p.plan, { running: p.running });
  if (p.kind === "approval") return approvalHtml(p.result);
  if (p.kind === "result") return `<p class="plg-result" data-ok="${p.result?.ok ? 1 : 0}">${esc(resultText(p.result))}</p>`;
  if (p.kind === "share") return `<p class="plg-result" data-ok="1">${esc(p.text)}</p>`;
  return `<p class="plg-warn">${esc(p.error || "Something went wrong")}</p>`;
}

const REACH_WORD = Object.freeze({ native: "native", bridged: "shared copy", none: "not reached" });
function reachRowsHtml(reach) {
  if (!reach) return `<span class="muted">Not installed — no bee reaches it yet.</span>`;
  return `${NATIVE_CLIS.map((c) => `<span class="plg-reach" data-reach="${esc(reach[c] || "none")}">${esc(CLI_SHORT[c])}: ${esc(REACH_WORD[reach[c]] || "not reached")}</span>`).join("")}${reach.accountScope ? ` <span class="muted">(${esc(reach.accountScope)})</span>` : ""}`;
}

/** In-flow Details view for a native CLI plugin ({ cli, installed, catalog, actions, reach } from /api/cli-plugins/item). */
export function detailsHtml(d, { pending = null, error = null } = {}) {
  const back = `<button type="button" class="plg-back" data-plg-back>← Back to Plugins &amp; Skills</button>`;
  if (error) return `<div class="plg-details">${back}<p class="plg-warn">${esc(error)}</p></div>`;
  if (!d) return `<div class="plg-details">${back}<p class="muted">Loading…</p></div>`;
  const cat = d.catalog || {}; const inst = d.installed || null;
  const name = cat.name || inst?.name || inst?.id || cat.pluginId || "Plugin";
  const rs = reviewStatus(cat);
  const commit = rs.key === "verified" ? `Verified${cat.reviewedCommit ? ` — reviewed commit ${esc(String(cat.reviewedCommit).slice(0, 12))}` : ""}`
    : rs.key === "unpinned" ? "Unpinned — the published commit differs from the reviewed one, so the review badge does not apply"
      : inst && !d.catalog ? "Installed locally (not in the reviewed directory)" : "Unreviewed — not reviewed by Anthropic or a partner";
  const repo = cat.repoUrl ? `<button type="button" class="plg-link" data-plg-url="${esc(cat.repoUrl)}">${esc(cat.repoUrl)}</button>${cat.repoPath ? ` <span class="muted">/${esc(cat.repoPath)}</span>` : ""}` : esc(cat.marketplace || inst?.marketplace || "—");
  const actions = (d.actions || []).map((a) => `<button type="button" class="btn sm${a === "install" ? " primary" : a === "uninstall" ? " danger" : ""}" data-plg-action="${esc(a)}">${esc(ACTION_LABEL[a] || a)}</button>`).join("");
  return `<div class="plg-details" data-plg-detail-cli="${esc(d.cli || "")}">${back}
    <div class="plg-det-head"><span class="plg-tile lg" data-hue="${monogramHue(name)}" aria-hidden="true">${esc(monogram(name))}</span><div class="plg-det-title"><h3>${esc(name)}</h3>
      <div class="plg-card-m"><span>${esc(CLI_LABEL[d.cli] || d.cli || "")}</span>${(cat.version || inst?.version) ? `<span>v${esc(cat.version || inst.version)}</span>` : ""}${d.catalog ? reviewBadgeHtml(cat) : ""}${inst ? badge(inst.enabled === false ? "Disabled" : "Installed", 'data-review="installed"') : ""}${isBuiltin(inst) ? badge("Built-in") : ""}</div></div></div>
    <p class="plg-det-desc">${esc(cat.description || inst?.description || "No description.")}</p>
    <dl class="plg-facts"><dt>Source</dt><dd>${repo}</dd><dt>Review</dt><dd data-plg-review="${rs.key}">${commit}</dd>
      <dt>Includes</dt><dd>${esc(componentSummary(cat.components) || "—")}</dd><dt>Bee reach</dt><dd>${reachRowsHtml(inst ? d.reach : null)}</dd></dl>
    <div class="ext-actions plg-det-actions">${actions || `<span class="muted">${d.catalog && !d.catalog.installable ? "Details only — this listing is not in the CLI's current installable catalog." : "No actions available."}</span>`}</div>
    ${pendingHtml(pending)}</div>`;
}

/** In-flow Details view for one discovered SKILL.md skill (reach from /api/cli-plugins/reach -> computeReach()). */
export function skillDetailsHtml(skill, { reach = null, portable = false, pending = null, error = null } = {}) {
  const back = `<button type="button" class="plg-back" data-plg-back>← Back to Plugins &amp; Skills</button>`;
  if (!skill) return `<div class="plg-details">${back}<p class="plg-warn">${esc(error || "Skill not found")}</p></div>`;
  const name = skill.name || skill.slug || "Skill";
  const missing = reach ? NATIVE_CLIS.filter((c) => reach[c] === "none") : [];
  return `<div class="plg-details" data-plg-skill-detail="${esc(skill.id)}">${back}
    <div class="plg-det-head"><span class="plg-tile lg" data-hue="${monogramHue(name)}" aria-hidden="true">${esc(monogram(name))}</span><div class="plg-det-title"><h3>/${esc(skill.slug || name)}</h3>
      <div class="plg-card-m"><span>Skill · ${esc(skill.source || "")}</span>${badge(skill.enabled ? "Enabled" : "Disabled", 'data-review="installed"')}${reachHtml(reach)}</div></div></div>
    <p class="plg-det-desc">${esc(skill.description || "No description.")}</p>
    <dl class="plg-facts"><dt>File</dt><dd><code>${esc(skill.path || "")}</code></dd><dt>Bee reach</dt><dd>${reach ? reachRowsHtml(reach) : esc(error || "Checking…")}</dd></dl>
    <div class="ext-actions plg-det-actions"><button type="button" class="btn sm" data-kind="skill" data-plg-skill-toggle="${esc(skill.id)}">${skill.enabled ? "Disable" : "Enable"}</button>
      ${portable ? `<button type="button" class="btn sm primary" data-plg-share-skill="${esc(skill.id)}" ${missing.length ? "" : "disabled"}>Share skill to other CLIs${missing.length ? ` (${esc(missing.map((c) => CLI_SHORT[c]).join(", "))})` : ""}</button>` : `<span class="muted">Bundled with a plugin — share the plugin instead.</span>`}</div>
    ${pendingHtml(pending)}</div>`;
}

function nativeRowHtml(p, cli, { builtin = false } = {}) {
  const canToggle = cli !== "codex";
  return `<div class="ext-row plg-row"><span class="plg-tile sm" data-hue="${monogramHue(p.name || p.id)}" aria-hidden="true">${esc(monogram(p.name || p.id))}</span>
    <div class="ext-main"><b>${esc(p.name || p.id)}</b>${p.version ? `<small>v${esc(p.version)}</small>` : ""}${p.scope ? `<small>${esc(p.scope)}</small>` : ""}<small class="muted plg-row-d">${esc(p.description || p.id)}</small></div>
    ${builtin ? "" : `<button type="button" class="btn sm" data-plg-open="${esc(cli)}" data-id="${esc(p.id)}">…</button>`}
    ${canToggle ? `<input type="checkbox" class="sw" data-plg-native-toggle="${esc(cli)}" data-id="${esc(p.id)}" ${p.enabled !== false ? "checked" : ""} aria-label="Enable ${esc(p.name || p.id)}">` : ""}</div>`;
}

/** Installed › native CLI plugins: one block per CLI (+ a toggle-only Built-in subsection for Claude @builtin). */
export function nativeSectionHtml(snap, { provider = "all", q = "" } = {}) {
  const query = String(q || "").trim().toLowerCase();
  const match = (p) => !query || `${p.name} ${p.id} ${p.description || ""}`.toLowerCase().includes(query);
  const blocks = NATIVE_CLIS.filter((cli) => provider === "all" || provider === cli).map((cli) => {
    const s = snap?.clis?.[cli] || {};
    const { user, builtin } = splitBuiltin([...(s.installed || []), ...(s.builtin || [])]);
    const rows = user.filter(match).map((p) => nativeRowHtml(p, cli)).join("");
    const bRows = builtin.filter(match).map((p) => nativeRowHtml(p, cli, { builtin: true })).join("");
    const local = cli === "codex" ? [...(s.localSkills || []).map((x) => `<span class="ext-pill" data-tip="${esc(x.description || "")}">/${esc(x.name)}<span class="ext-badge">${esc(x.source)}</span></span>`), ...(s.localConnectors || []).map((x) => `<span class="ext-pill">${esc(x.name)}<span class="ext-badge">MCP</span></span>`)].join("") : "";
    return `<div class="plg-cli" data-plg-cli="${esc(cli)}"><h4>${esc(CLI_LABEL[cli])} <span class="plg-chip" data-fresh="${esc(s.status || "missing")}">${esc(freshnessLabel(s))}</span></h4>
      <div class="ext-list">${rows || `<span class="muted">No ${esc(CLI_LABEL[cli])} plugins installed.</span>`}</div>
      ${bRows ? `<details class="plg-sub" data-plg-builtin><summary>Built-in <span class="plg-count">${builtin.length}</span></summary><p class="desc">Claude Code's own built-in plugins: enable or disable only.</p><div class="ext-list">${bRows}</div></details>` : ""}
      ${local ? `<div class="ext-pills" data-plg-codex-local>${local}</div>` : ""}</div>`;
  }).join("");
  return blocks || `<span class="muted">No native CLI plugins for this provider.</span>`;
}

export function addPanelHtml() {
  return `<details class="ext-add plg-add" data-plg-add><summary>+ Add</summary><div class="plg-add-b">
    <div class="ext-install"><input type="text" data-plg-hmd-path placeholder="Hivemind plugin folder path"><button type="button" class="btn sm" data-plg-add-hmd="local">Install HMD Plugin from Folder</button></div>
    <div class="ext-install"><input type="text" data-plg-hmd-url placeholder="https://github.com/your-org/your-plugin"><button type="button" class="btn sm" data-plg-add-hmd="github">Install HMD Plugin from GitHub</button></div>
    <div class="ext-install"><input type="text" data-plg-agy-src placeholder="GitHub URL or local folder of an Antigravity plugin"><button type="button" class="btn sm" data-plg-add-agy>Install AGY Plugin</button></div>
    <form class="ext-form" data-plg-mcp-form><b>Add Custom MCP Server</b>
      <div class="grid2"><label class="field">Name<input type="text" name="name" maxlength="64" placeholder="my-server" required></label>
      <label class="field">Command (stdio)<input type="text" name="command" placeholder="npx"></label>
      <label class="field">Args (one per line)<textarea name="args" rows="2" placeholder="-y&#10;some-mcp-package"></textarea></label>
      <label class="field">…or URL (http)<input type="text" name="url" placeholder="http://127.0.0.1:8080/mcp"></label></div>
      <label class="field">Env (KEY=VALUE per line, stored locally — shown as ••••)<textarea name="env" rows="2" placeholder="LOG_LEVEL=info"></textarea></label>
      <div class="ext-actions"><button class="btn primary sm">Save MCP server</button></div></form></div></details>`;
}

/** The static shell: rendered ONCE, so the search input (focus + caret) and the Local v2 host are never replaced. */
export function shellHtml() {
  return `<div class="plg-store" data-plg-store>
    <header class="plg-head"><div class="plg-title-row"><h3 class="plg-title">Plugins &amp; Skills</h3><div class="plg-tabs" role="tablist" data-plg-tabs></div></div>
      <div class="plg-pills" data-plg-types aria-label="Type"></div><div class="plg-pills" data-plg-provs aria-label="Provider"></div>
      <div class="plg-search-row"><input type="search" class="ext-search plg-search" data-plg-q placeholder="Search plugins, skills, connectors…" aria-label="Search plugins and skills"><button type="button" class="btn sm" data-plg-refresh>Refresh</button></div>
      <div class="plg-fresh" data-plg-fresh></div>${addPanelHtml()}</header>
    <div class="plg-body" data-plg-details hidden></div>
    <div class="plg-body" data-plg-browse></div>
    <div class="plg-body" data-plg-installed hidden>
      <details class="plg-sec" data-plg-sec="native" open><summary class="plg-sec-h"><span>Native CLI Plugins</span><span class="plg-count" data-plg-native-count></span></summary><div class="plg-sec-b" data-plg-native></div></details>
      <div data-plg-ext></div>
      <details class="plg-sec" data-plg-sec="local" open><summary class="plg-sec-h"><span>Local v2 Sandboxed Plugins</span></summary><div class="plg-sec-b"><div data-v2o-host="plugins"></div></div></details>
    </div></div>`;
}

// ------------------------------------------------------------------ the mounted store

/**
 * Mount the storefront into `c`. deps: { api, apiDelete, toast, onChanged(snapshot), renderSections(host, deps, opts)
 * (extensions_panel.js), parseEnvLines, win } -> { reload, state }.
 */
export function mountPluginsStore(c, { api, apiDelete, toast = () => {}, onChanged = () => {}, renderSections = null, parseEnvLines = null, win = globalThis.window } = {}) {
  const ui = { tab: "browse", type: "all", provider: "all", q: "", showUnreviewed: false, category: "", categoryTitle: "", shelves: null, installed: null, snap: null, view: null, err: null };
  const pager = createPager();
  let browseSeq = 0; let searchT = 0; let evtT = 0;
  let detailSeq = 0; // monotonic Details view identity: every async Details step re-checks it before touching ui.view
  const newView = (v) => { ui.view = { ...v, seq: ++detailSeq }; return ui.view; };
  const isLive = (v) => Boolean(v) && ui.view === v && v.seq === detailSeq;
  c.innerHTML = shellHtml();
  const q$ = (s) => c.querySelector(s);
  const filt = () => ({ type: ui.type, provider: ui.provider, q: ui.q });
  const sections = typeof renderSections === "function"
    ? renderSections(q$("[data-plg-ext]"), { api, apiDelete, toast, onChanged: (snap) => { ui.snap = snap; onChanged(snap); drawTabs(); if (ui.tab === "browse" && !ui.view) drawBrowse(); } }, { embedded: true, filter: filt() })
    : null;

  const installedCount = () => {
    const native = NATIVE_CLIS.reduce((n, cli) => n + splitBuiltin(ui.installed?.clis?.[cli]?.installed).user.length, 0);
    return native + (ui.snap?.plugins || []).length + (ui.snap?.skills || []).length;
  };
  function drawTabs() {
    q$("[data-plg-tabs]").innerHTML = STORE_TABS.map(([id, label]) => `<button type="button" role="tab" class="plg-tab${ui.tab === id ? " on" : ""}" data-plg-tab="${id}" aria-selected="${ui.tab === id}">${esc(label)}${id === "installed" ? ` <span class="plg-count">${installedCount()}</span>` : ""}</button>`).join("");
  }
  function drawPills() {
    q$("[data-plg-types]").innerHTML = pillsHtml(TYPE_PILLS, ui.type, "data-plg-type");
    q$("[data-plg-provs]").innerHTML = pillsHtml(PROVIDER_PILLS, ui.provider, "data-plg-prov");
  }
  function drawFresh() {
    const f = ui.shelves?.freshness || ui.installed?.freshness || null;
    q$("[data-plg-fresh]").innerHTML = freshnessChipsHtml(f);
  }
  function showBodies() {
    q$("[data-plg-details]").hidden = !ui.view;
    q$("[data-plg-browse]").hidden = Boolean(ui.view) || ui.tab !== "browse";
    q$("[data-plg-installed]").hidden = Boolean(ui.view) || ui.tab !== "installed";
  }
  function drawBrowse() {
    showBodies();
    if (ui.tab !== "browse" || ui.view) return;
    const host = q$("[data-plg-browse]");
    const yp = yourPlugins(ui.installed, ui.provider);
    const counts = ui.shelves?.counts || null;
    const toggle = `<label class="chk plg-unrev"><input type="checkbox" data-plg-unrev ${ui.showUnreviewed ? "checked" : ""}> Show unreviewed${counts ? ` (${Number(counts.unreviewed || 0).toLocaleString("en-US")})` : ""}</label>`;
    const hmdAll = (ui.provider === "all" || ui.provider === "hmd") && (ui.type === "all" || ui.type === "themes" || ui.type === "plugins")
      ? (ui.snap?.plugins || []).filter((p) => !ui.q || `${p.name} ${p.description || ""}`.toLowerCase().includes(ui.q.toLowerCase())).slice(0, 6) : [];
    const listMode = Boolean(ui.q || ui.category);
    const showMain = ui.provider !== "hmd";
    const shelfList = Array.isArray(ui.shelves?.shelves) ? ui.shelves.shelves : [];
    // ONE shared MAX_CARDS budget across "Your plugins" + page / shelves + the HMD shelf
    const alloc = allocateBrowseCards({
      yours: listMode ? 0 : yp.items.length, page: showMain && listMode ? pager.items.length : 0,
      shelves: showMain && !listMode ? shelfList.map((sh) => Math.min(6, (sh.items || []).length)) : [], hmd: hmdAll.length,
    });
    const hmd = hmdAll.slice(0, alloc.hmd);
    const hmdShelf = hmd.length ? `<section class="plg-shelf" data-shelf="hmd"><header class="plg-shelf-h"><h4>Hivemind Plugins &amp; Themes <span class="plg-count">${(ui.snap?.plugins || []).length}</span></h4><button type="button" class="plg-link" data-plg-goto="themes">Show all →</button></header><div class="plg-cards">${hmd.map(hmdCardHtml).join("")}</div></section>` : "";
    const main = !showMain ? "" : listMode ? `${ui.category ? `<button type="button" class="plg-back" data-plg-clearcat>← All shelves</button>` : ""}${pageHtml(pager, ui.category ? ui.categoryTitle || ui.category : `Results for “${ui.q}”`, { budget: alloc.page })}` : shelvesHtml(ui.shelves, { budget: alloc.shelves });
    preserveFocus(host, "input", () => {
      host.innerHTML = `${ui.err ? `<p class="plg-warn">${esc(ui.err)}</p>` : ""}${listMode ? "" : yourPluginsHtml(yp, { budget: alloc.yours })}<div class="plg-browse-bar">${toggle}</div>${main}${hmdShelf ? `<div class="plg-shelves">${hmdShelf}</div>` : ""}`;
    });
  }
  function drawInstalled() {
    showBodies();
    q$("[data-plg-native]").innerHTML = nativeSectionHtml(ui.installed, filt());
    const n = NATIVE_CLIS.reduce((k, cli) => k + splitBuiltin(ui.installed?.clis?.[cli]?.installed).user.length, 0);
    q$("[data-plg-native-count]").textContent = String(n);
    for (const id of ["native", "local"]) { const el = q$(`[data-plg-sec="${id}"]`); if (el) el.hidden = !sectionVisible(id, filt()); }
  }
  function drawDetails() {
    showBodies();
    const host = q$("[data-plg-details]");
    if (!ui.view) { host.innerHTML = ""; return; }
    if (ui.view.kind === "skill") {
      const skill = (ui.snap?.skills || []).find((s) => s.id === ui.view.id) || null;
      host.innerHTML = skillDetailsHtml(skill, ui.view);
    } else host.innerHTML = detailsHtml(ui.view.data, ui.view);
  }
  const drawAll = () => { drawTabs(); drawPills(); drawFresh(); drawBrowse(); drawInstalled(); drawDetails(); };

  // ---- data
  async function loadInstalled() {
    try { ui.installed = await api("/api/cli-plugins/installed"); } catch (e) { ui.err = e.message; }
    drawTabs(); drawFresh(); drawInstalled(); if (ui.tab === "browse") drawBrowse();
  }
  async function loadBrowse() {
    const seq = ++browseSeq;
    try {
      if (ui.provider !== "hmd") {
        if (ui.q || ui.category) { const r = await api(catalogUrl({ ...ui, cursor: pager.cursor })); if (seq !== browseSeq) return; applyPage(pager, r); }
        else { const r = await api(shelvesUrl(ui)); if (seq !== browseSeq) return; ui.shelves = r; }
      }
      ui.err = null;
    } catch (e) {
      if (seq !== browseSeq) return;
      ui.err = e.message;
      if (ui.q || ui.category) applyPage(pager, null); // never leave an obsolete page under a failed query
    }
    drawFresh(); drawBrowse();
  }
  const reloadAll = () => Promise.all([loadInstalled(), loadBrowse()]);
  /** Panel open: Claude also reads its remote catalog; agy has none; Codex --available runs on explicit Refresh only. */
  function probeOnOpen() {
    for (const body of [{ cli: "claude" }, { cli: "agy", available: false }, { cli: "codex", available: false }]) api("/api/cli-plugins/refresh", body).catch(() => {});
  }
  const onPluginsEvent = () => {
    if (!c.isConnected) { win?.removeEventListener?.("hmd:cliPlugins", onPluginsEvent); return; }
    clearTimeout(evtT); evtT = setTimeout(reloadAll, 400);
  };
  win?.addEventListener?.("hmd:cliPlugins", onPluginsEvent);

  // ---- actions
  async function openDetails(cli, id, { start = null } = {}) {
    const v = newView({ kind: "plugin", cli, id, data: null, pending: null, error: null });
    drawDetails();
    let data = null; let error = null;
    try { data = await api(`/api/cli-plugins/item?cli=${encodeURIComponent(cli)}&id=${encodeURIComponent(id)}`); } catch (e) { error = e.message; }
    if (!isLive(v)) return; // Back / another plugin meanwhile: drop the stale answer
    v.data = data; v.error = error;
    drawDetails();
    if (start && v.data?.actions?.includes(start)) planAction(start);
  }
  async function openSkill(id, { pending = null } = {}) {
    const v = newView({ kind: "skill", id, reach: null, portable: false, pending, error: null });
    drawDetails();
    let r = null; let error = null;
    try { r = await api(`/api/cli-plugins/reach?skillId=${encodeURIComponent(id)}`); } catch (e) { error = e.message; }
    if (!isLive(v)) return;
    if (r) { v.reach = r.reach; v.portable = r.portable === true; } else v.error = error;
    drawDetails();
  }
  async function planAction(action, extra = {}) {
    const v = ui.view; if (!isLive(v)) return;
    const d = v.data || {};
    const body = { cli: d.cli || v.cli, action, ...extra };
    if (action === "install" && !extra.source) body.catalogId = d.catalog?.catalogId || d.catalog?.pluginId || v.id;
    else if (action !== "install") body.id = d.installed?.id || v.id;
    let pending;
    try { pending = { kind: "plan", plan: await api("/api/cli-plugins/plan", body) }; } catch (e) { pending = { kind: "error", error: e.message }; }
    if (!isLive(v)) return;
    v.pending = pending;
    drawDetails();
  }
  async function applyPending(acceptCommandToken = null) {
    const v = ui.view; if (!isLive(v) || !v.pending) return;
    const body = acceptCommandToken ? { acceptCommandToken } : { planToken: v.pending.plan?.planToken };
    if (!acceptCommandToken && !body.planToken) return;
    if (v.pending.kind === "plan") { v.pending.running = true; drawDetails(); }
    try {
      const r = await api("/api/cli-plugins/apply", body);
      if (r?.status === "needs_command_approval") { if (isLive(v)) { v.pending = { kind: "approval", result: r }; drawDetails(); } return; }
      toast(resultText(r), { error: !r?.ok });
      if (isLive(v)) v.pending = { kind: "result", result: r };
      await loadInstalled();
      if (isLive(v) && v.kind === "plugin" && v.cli && (v.data?.installed?.id || r?.target)) {
        let data = null;
        try { data = await api(`/api/cli-plugins/item?cli=${encodeURIComponent(v.cli)}&id=${encodeURIComponent(r?.target || v.id)}`); } catch { /* keep the last view */ }
        if (data && isLive(v)) v.data = data;
      }
      loadBrowse();
    } catch (e) { toast(e.message, { error: true }); if (isLive(v)) v.pending = { kind: "error", error: e.message }; }
    if (isLive(v)) drawDetails();
  }
  async function quickToggle(cli, id, enable) {
    try {
      const plan = await api("/api/cli-plugins/plan", { cli, action: enable ? "enable" : "disable", id });
      const r = await api("/api/cli-plugins/apply", { planToken: plan.planToken });
      toast(resultText(r), { error: !r?.ok });
    } catch (e) { toast(e.message, { error: true }); }
    loadInstalled();
  }
  async function shareSkill(id) {
    const v = ui.view;
    const reach = v?.kind === "skill" && v.id === id ? v.reach : null;
    const targets = (reach ? NATIVE_CLIS.filter((cli) => reach[cli] === "none") : NATIVE_CLIS).map((cli) => SHARE_TARGET[cli]);
    if (!targets.length) { toast("Every CLI already has this skill"); return; }
    try {
      const r = await api("/api/cli-plugins/share", { skillId: id, targets });
      const made = Number(r?.summary?.create || 0);
      const text = made ? `Shared to ${made} CLI${made === 1 ? "" : "s"} (nothing overwritten)` : "Nothing to share — the other CLIs already have a skill with this name";
      toast(text);
      // re-open ONLY when that exact skill view is still the live one (never reopen a dismissed skill)
      if (v?.kind === "skill" && v.id === id && isLive(v)) openSkill(id, { pending: { kind: "share", text } });
      sections?.reload?.();
    } catch (e) { toast(e.message, { error: true }); }
  }
  async function addHmd(kind) {
    try {
      if (kind === "local") await api("/api/extensions/plugins/install", { source: "local", path: q$("[data-plg-hmd-path]").value.trim() });
      else await api("/api/extensions/plugins/install", { source: "github", url: q$("[data-plg-hmd-url]").value.trim() });
      toast("Plugin installed & enabled");
      sections?.reload?.();
    } catch (e) { toast(e.message, { error: true }); }
  }
  function addAgy() {
    const source = q$("[data-plg-agy-src]").value.trim();
    if (!source) { toast("Paste a GitHub URL or a local folder first", { error: true }); return; }
    newView({ kind: "plugin", cli: "agy", id: null, data: { cli: "agy", installed: null, catalog: { name: source, description: "Antigravity plugin from a GitHub URL or a local folder you chose. It is not reviewed by Hivemind.", installable: true }, actions: [], reach: null }, pending: null, error: null });
    drawDetails();
    planAction("install", { source });
  }
  function saveMcp(f) {
    let env = {};
    try { env = parseEnvLines ? parseEnvLines(f.env.value) : {}; } catch (e) { toast(e.message, { error: true }); return; }
    const body = { action: "upsert", name: f.name.value.trim(), env };
    if (f.url.value.trim()) body.url = f.url.value.trim();
    else { body.command = f.command.value.trim(); body.args = f.args.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean); }
    api("/api/extensions/mcp", body).then(() => { toast("MCP server saved"); f.reset(); sections?.reload?.(); }).catch((e) => toast(e.message, { error: true }));
  }
  const openUrl = (url) => { if (/^https:\/\//.test(url)) api("/api/open/external", { url }).then(() => toast("Opened in your browser", { ms: 1200 })).catch((e) => toast(e.message, { error: true })); };
  const refilter = () => { pagerReset(pager); sections?.setFilter?.(filt()); drawPills(); drawInstalled(); loadBrowse(); };

  // ---- one delegated handler for the whole store (the embedded sections bind their own controls)
  c.addEventListener("click", (e) => {
    const t = e.target.closest?.("button, [data-plg-goto]");
    if (!t || !c.contains(t)) return;
    const d = t.dataset;
    if (d.plgTab) { ui.tab = d.plgTab; ui.view = null; drawTabs(); drawBrowse(); drawInstalled(); drawDetails(); return; }
    if (d.plgType) { ui.type = d.plgType; refilter(); return; }
    if (d.plgProv) { ui.provider = d.plgProv; refilter(); return; }
    if (d.plgGoto) { ui.tab = "installed"; ui.view = null; drawTabs(); drawInstalled(); drawDetails(); q$(`[data-plg-sec="${d.plgGoto}"]`)?.setAttribute("open", ""); return; }
    if ("plgRefresh" in d) { api("/api/cli-plugins/refresh", { available: true }).then((r) => { if (r?.freshness) { ui.installed = { ...(ui.installed || {}), freshness: r.freshness }; drawFresh(); } toast("Refreshing every CLI's plugins…", { ms: 1400 }); }).catch((err) => toast(err.message, { error: true })); sections?.reload?.(); return; }
    if (d.plgShowall !== undefined) { ui.category = d.plgShowall; ui.categoryTitle = d.title || ""; pagerReset(pager); loadBrowse(); return; }
    if ("plgClearcat" in d) { ui.category = ""; pagerReset(pager); loadBrowse(); return; }
    if (d.plgPage) { if ((d.plgPage === "next" ? pagerNext(pager) : pagerPrev(pager))) loadBrowse(); return; }
    if (d.plgInstall) { openDetails(d.plgInstall, d.id, { start: "install" }); return; }
    if (d.plgOpen) { openDetails(d.plgOpen, d.id); return; }
    if (d.plgSkill) { openSkill(d.plgSkill); return; }
    if ("plgBack" in d) { ui.view = null; detailSeq++; drawBrowse(); drawInstalled(); drawDetails(); return; }
    if (d.plgAction) { planAction(d.plgAction); return; }
    if ("plgApply" in d) { applyPending(); return; }
    if (d.plgAccept) { applyPending(d.plgAccept); return; }
    if ("plgCancel" in d) { if (ui.view) { ui.view.pending = null; drawDetails(); } return; }
    if (d.plgUrl) { openUrl(d.plgUrl); return; }
    if (d.plgShareSkill) { shareSkill(d.plgShareSkill); return; }
    if (d.plgSkillToggle) {
      const s = (ui.snap?.skills || []).find((x) => x.id === d.plgSkillToggle);
      if (s) api("/api/extensions/toggle", { kind: "skill", id: s.id, enabled: !s.enabled }).then(() => { sections?.reload?.().then?.(() => drawDetails()); }).catch((err) => toast(err.message, { error: true }));
      return;
    }
    if (d.plgAddHmd) { addHmd(d.plgAddHmd); return; }
    if ("plgAddAgy" in d) { addAgy(); return; }
  });
  c.addEventListener("change", (e) => {
    const t = e.target;
    if (!t?.dataset) return;
    if ("plgUnrev" in t.dataset) { ui.showUnreviewed = t.checked; pagerReset(pager); loadBrowse(); return; }
    if (t.dataset.plgNativeToggle) { quickToggle(t.dataset.plgNativeToggle, t.dataset.id, t.checked); return; }
    if (t.dataset.plgHmdToggle) api("/api/extensions/toggle", { kind: "plugin", id: t.dataset.plgHmdToggle, enabled: t.checked }).then(() => sections?.reload?.()).catch((err) => toast(err.message, { error: true }));
  });
  c.addEventListener("submit", (e) => { const f = e.target; if (f?.matches?.("[data-plg-mcp-form]")) { e.preventDefault(); saveMcp(f); } });
  const search = q$("[data-plg-q]");
  search.addEventListener("input", () => {
    const v = search.value;
    ++browseSeq; // invalidate any in-flight browse / search response NOW, before the debounce fires
    clearTimeout(searchT);
    searchT = setTimeout(() => { ui.q = v.trim().slice(0, 80); ui.category = ""; pagerReset(pager); sections?.setFilter?.(filt()); drawInstalled(); loadBrowse(); }, SEARCH_DEBOUNCE_MS);
  });

  drawAll();
  probeOnOpen();
  reloadAll();
  return { reload: () => { sections?.reload?.(); return reloadAll(); }, state: ui, pager };
}
