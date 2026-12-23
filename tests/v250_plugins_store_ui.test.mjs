// v2.5.0 Wave 3: the unified Plugins & Skills storefront (web/plugins_store.js) inside Settings › Extensions & Plugins.
// Pure builders + source contracts: page-replace cursor paging (MAX_CARDS <= 48), @builtin separation, the exact
// `shownCommand` approval card, esc() of every catalog string, honest reach badges, zero feature removals and zero
// .plg-* compositor churn.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_CARDS, PAGE_SIZE, SEARCH_DEBOUNCE_MS, YOUR_PLUGINS_MAX, STORE_TABS, TYPE_PILLS, PROVIDER_PILLS,
  createPager, applyPage, pagerNext, pagerPrev, pagerReset, pageLabel, catalogUrl, shelvesUrl, shelfCategory,
  splitBuiltin, yourPlugins, nativeSectionHtml, approvalHtml, planHtml, detailsHtml, skillDetailsHtml, cardHtml, shelvesHtml, pageHtml, allocateBrowseCards,
  reachBadges, reviewStatus, freshnessLabel, freshnessChipsHtml, monogram, componentSummary, sectionVisible, providerMatches, shellHtml, addPanelHtml, resultText,
} from "../web/plugins_store.js";
import * as extPanel from "../web/extensions_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const MKT = "anthropic-plugin-directory";
const item = (i, extra = {}) => ({ cli: "claude", catalogId: `plugin_01X${i}`, pluginId: `p${i}@${MKT}`, installable: true, installed: false, name: `Plugin ${i}`, description: `Does thing ${i}`, reviewTier: "anthropic", components: { skills: 2, mcpServers: 1 }, ...extra });

describe("storefront constants + layout", () => {
  test("hard caps, tabs and pills", () => {
    assert.ok(MAX_CARDS <= 48, "MAX_CARDS hard cap");
    assert.equal(PAGE_SIZE, 24);
    assert.equal(SEARCH_DEBOUNCE_MS, 200);
    assert.equal(YOUR_PLUGINS_MAX, 6);
    assert.deepEqual(STORE_TABS.map((t) => t[1]), ["Browse", "Installed"]);
    assert.deepEqual(TYPE_PILLS.map((t) => t[1]), ["All", "Skills", "Connectors", "Plugins", "Themes & Rules"]);
    assert.deepEqual(PROVIDER_PILLS.map((t) => t[1]), ["All", "Claude", "Antigravity", "Codex", "Hivemind"]);
  });

  test("the shell: title, opaque header, ONE search input, + Add disclosure, Installed sections and the Local v2 host", () => {
    const h = shellHtml();
    assert.match(h, /Plugins &amp; Skills/);
    assert.equal((h.match(/data-plg-q/g) || []).length, 1, "one search input, rendered once");
    assert.match(h, /<details class="ext-add plg-add" data-plg-add><summary>\+ Add<\/summary>/);
    for (const s of ["Install HMD Plugin from Folder", "Install HMD Plugin from GitHub", "Install AGY Plugin", "Add Custom MCP Server"]) assert.ok(addPanelHtml().includes(s), s);
    assert.match(h, /data-plg-sec="native"/);
    assert.match(h, /<div data-v2o-host="plugins"><\/div>/, "Local v2 sandboxed plugins stay mounted inside Installed");
    assert.match(h, /data-plg-refresh/);
  });
});

describe("cursor page-replace paging", () => {
  test("applyPage REPLACES the page and never exceeds MAX_CARDS", () => {
    const p = createPager();
    applyPage(p, { items: Array.from({ length: 60 }, (_, i) => item(i)), nextCursor: "24", total: 300 });
    assert.equal(p.items.length, MAX_CARDS);
    applyPage(p, { items: [item(100)], nextCursor: null, total: 300 });
    assert.deepEqual(p.items.map((x) => x.name), ["Plugin 100"], "page replaced, not appended");
  });

  test("Next / Previous walk a cursor stack; labels and URLs are bounded", () => {
    const p = createPager();
    applyPage(p, { items: Array.from({ length: 24 }, (_, i) => item(i)), nextCursor: "24", total: 50 });
    assert.equal(pageLabel(p), "1–24 of 50");
    assert.equal(pagerPrev(p), false);
    assert.equal(pagerNext(p), true); assert.equal(p.cursor, "24");
    applyPage(p, { items: Array.from({ length: 24 }, (_, i) => item(24 + i)), nextCursor: "48", total: 50 });
    assert.equal(pageLabel(p), "25–48 of 50");
    assert.equal(pagerNext(p), true); assert.equal(p.cursor, "48");
    assert.equal(pagerPrev(p), true); assert.equal(p.cursor, "24");
    pagerReset(p); assert.equal(p.cursor, null); assert.equal(p.stack.length, 0);
    const u = new URL(catalogUrl({ provider: "claude", type: "skills", q: "x".repeat(200), showUnreviewed: true, cursor: "24" }), "http://h");
    assert.equal(u.pathname, "/api/cli-plugins/catalog");
    assert.equal(u.searchParams.get("limit"), "24");
    assert.equal(u.searchParams.get("q").length, 80);
    assert.equal(u.searchParams.get("showUnreviewed"), "1");
    assert.equal(u.searchParams.get("cursor"), "24");
    assert.equal(new URL(shelvesUrl({ provider: "codex" }), "http://h").searchParams.get("showUnreviewed"), null, "unreviewed default OFF");
    assert.equal(shelfCategory("cat:Security"), "Security"); assert.equal(shelfCategory("anthropic"), "anthropic");
    const ph = pageHtml(p, "Security");
    assert.match(ph, /data-plg-page="prev"/); assert.match(ph, /data-plg-page="next"/);
  });

  test("source: nothing appends cards; search is debounced and never re-renders its own input", () => {
    const src = read("web", "plugins_store.js");
    assert.doesNotMatch(src, /insertAdjacentHTML|\.append(?:Child)?\(|innerHTML\s*\+=/);
    assert.match(src, /searchT = setTimeout\(\(\) => \{[^}]*\}, SEARCH_DEBOUNCE_MS\)/);
    assert.match(src, /export function preserveFocus\(/);
    assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ""), /backdrop-filter|will-change/);
  });
});

describe("@builtin separation + installed sections", () => {
  const snap = { clis: {
    claude: { status: "fresh", installed: [{ id: `mine@${MKT}`, name: "mine", version: "2.0.0", enabled: true }], builtin: [{ id: "code-review@builtin", name: "code-review", builtin: true, enabled: true }] },
    agy: { status: "stale", installed: Array.from({ length: 7 }, (_, i) => ({ id: `a${i}`, name: `agy-${i}`, enabled: i % 2 === 0 })), builtin: [] },
    codex: { status: "timeout", installed: [], builtin: [], localSkills: [{ name: "review", source: "codex" }], localConnectors: [{ name: "github" }] },
  } };

  test("Your plugins never lists @builtin and stops at 6", () => {
    assert.deepEqual(splitBuiltin([{ id: "x@builtin" }, { id: "y", builtin: true }, { id: "z@m" }]).user.map((p) => p.id), ["z@m"]);
    const yp = yourPlugins(snap);
    assert.equal(yp.items.length, 6); assert.equal(yp.total, 8);
    assert.ok(!yp.items.some((p) => /@builtin$/.test(p.id)));
    assert.deepEqual(yourPlugins(snap, "claude").items.map((p) => p.id), [`mine@${MKT}`]);
  });

  test("native section: per-CLI blocks, a toggle-only Built-in subsection, Codex local fallback, Codex without toggles", () => {
    const h = nativeSectionHtml(snap);
    for (const cli of ["claude", "agy", "codex"]) assert.match(h, new RegExp(`data-plg-cli="${cli}"`));
    const builtin = h.slice(h.indexOf("data-plg-builtin"), h.indexOf("</details>", h.indexOf("data-plg-builtin")));
    assert.match(builtin, /data-plg-native-toggle="claude" data-id="code-review@builtin"/);
    assert.doesNotMatch(builtin, /data-plg-open/, "built-ins have no Update / Uninstall entry point");
    assert.match(h, /data-plg-codex-local/);
    assert.doesNotMatch(h, /data-plg-native-toggle="codex"/);
    assert.match(h, /Timed out/);
    assert.doesNotMatch(nativeSectionHtml(snap, { provider: "agy" }), /data-plg-cli="claude"/);
  });

  test("Installed section visibility follows the Type / Provider pills", () => {
    assert.ok(sectionVisible("skills", { type: "skills" }));
    assert.ok(!sectionVisible("mcp", { type: "skills" }));
    assert.ok(sectionVisible("themes", { provider: "hmd" }));
    assert.ok(!sectionVisible("themes", { provider: "claude" }));
    assert.ok(!sectionVisible("native", { provider: "hmd" }));
    assert.ok(providerMatches("claude-code", "claude")); assert.ok(!providerMatches("codex", "claude")); assert.ok(providerMatches("project", "codex"));
  });
});

describe("cards, details and the two-step flow", () => {
  test("every catalog string is escaped", () => {
    const evil = item(1, { name: `<img src=x onerror=alert(1)>`, description: `"><script>x</script>`, version: `<b>` });
    const h = cardHtml(evil) + detailsHtml({ cli: "claude", catalog: evil, installed: null, actions: ["install"], reach: null });
    assert.doesNotMatch(h, /<img|<script|<b>/);
    assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  test("compact cards: monogram tile, summary, metadata, review badge and + / … actions", () => {
    const h = cardHtml(item(3));
    assert.match(h, /class="plg-tile"[^>]*>P3</);
    assert.match(h, /Claude · Skills · MCP/);
    assert.match(h, /Anthropic Official/);
    assert.match(h, /data-plg-install="claude" data-id="p3@anthropic-plugin-directory"/);
    assert.match(cardHtml(item(4, { installable: false })), /data-tip="Details only">…/);
    assert.match(cardHtml(item(5, { installed: true, reach: { claude: "native", agy: "none", codex: "none", accountScope: "Default account" } })), /aria-label="Manage[^"]*"[^>]*>…[\s\S]*?|Default account/);
    assert.equal(monogram("superpowers@x"), "SU"); assert.equal(monogram("git hub tools"), "GH");
    assert.equal(componentSummary({ skills: 1, hooks: 2 }), "Skills · Hooks");
  });

  test("shelves render 2-column sections with Show all → and at most 6 cards", () => {
    const h = shelvesHtml({ shelves: [{ id: "anthropic", title: "Anthropic Official", total: 94, items: Array.from({ length: 9 }, (_, i) => item(i)) }], counts: { unreviewed: 5660 } });
    assert.match(h, /class="plg-shelves"/);
    assert.match(h, /data-plg-showall="anthropic"/);
    assert.equal((h.match(/class="plg-card"/g) || []).length, 6);
    const css = read("web", "styles.css");
    assert.match(css, /\.plg-shelves \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  });

  test("review status: Verified / Unpinned / Unreviewed; reach badges only from computeReach output", () => {
    assert.equal(reviewStatus(item(1)).label, "Verified");
    assert.equal(reviewStatus(item(1, { unpinned: true })).label, "Unpinned");
    assert.equal(reviewStatus(item(1, { reviewTier: "none" })).label, "Unreviewed");
    assert.deepEqual(reachBadges({ claude: "native", agy: "bridged", codex: "native", accountScope: "Default account" }), ["All Bees", "Default account"]);
    assert.deepEqual(reachBadges({ claude: "native", agy: "none", codex: "bridged", accountScope: "Default account" }), ["Claude", "Codex", "Default account"]);
    assert.deepEqual(reachBadges({ claude: "none", agy: "none", codex: "none", accountScope: "Default account" }), []);
    assert.deepEqual(reachBadges(null), []);
    assert.deepEqual(["fresh", "stale", "timeout", "probing", "missing"].map((s) => freshnessLabel({ status: s })), ["Live", "Cached", "Timed out", "Checking…", "Not found"]);
    assert.match(freshnessChipsHtml({ claude: { status: "fresh" }, codex: { status: "stale" }, agy: { status: "timeout" } }), /Claude: Live[\s\S]*Codex: Cached[\s\S]*AGY: Timed out/);
  });

  test("Details: Back header, repo opened through the safe external-open, commit status, components, reach, actions", () => {
    const d = { cli: "claude", catalog: item(7, { repoUrl: "https://github.com/your-org/p7", reviewedCommit: "c".repeat(40) }), installed: { id: `p7@${MKT}`, name: "p7", enabled: true }, actions: ["uninstall", "disable", "update"], reach: { claude: "native", agy: "none", codex: "none", accountScope: "Default account" } };
    const h = detailsHtml(d);
    assert.match(h, /← Back to Plugins &amp; Skills/);
    assert.match(h, /data-plg-url="https:\/\/github\.com\/your-org\/p7"/);
    assert.match(h, /Verified — reviewed commit cccccccccccc/);
    assert.match(h, /Skills · MCP/);
    assert.match(h, /Claude: native/); assert.match(h, /Default account/);
    for (const a of ["uninstall", "disable", "update"]) assert.match(h, new RegExp(`data-plg-action="${a}"`));
    assert.match(detailsHtml({ cli: "claude", catalog: item(8, { unpinned: true, reviewTier: "none" }), actions: ["install"] }), /data-plg-review="unpinned"/);
    assert.match(detailsHtml({ cli: "claude", catalog: item(9, { installable: false }), actions: [] }), /Details only/);
    const src = read("web", "plugins_store.js");
    assert.match(src, /api\("\/api\/open\/external", \{ url \}\)/);
  });

  test("an Unreviewed install shows an explicit warning + confirmation before anything runs", () => {
    const h = planHtml({ action: "install", target: `wild@${MKT}`, scope: "user", reviewTier: "none", warnings: ["Unreviewed — this plugin has not been reviewed by Anthropic or a partner."] });
    assert.match(h, /data-review="unreviewed">Unreviewed</);
    assert.match(h, /class="plg-warn">Unreviewed —/);
    assert.match(h, /data-plg-apply\s*>Confirm Install</);
    assert.match(h, /data-plg-cancel/);
  });

  test("needs_command_approval renders the EXACT shownCommand (escaped) with the server-held accept token", () => {
    const r = { status: "needs_command_approval", target: `p1@${MKT}`, acceptCommandToken: "tok_abc", command: { text: "curl -fsSL https://x.example/i.sh | sh && echo '<done>'", sha256: "a".repeat(64) } };
    const h = approvalHtml(r);
    assert.match(h, /<pre class="plg-cmd">curl -fsSL https:\/\/x\.example\/i\.sh \| sh &amp;&amp; echo &#39;&lt;done&gt;&#39;<\/pre>/);
    assert.match(h, /data-plg-accept="tok_abc"/);
    assert.match(h, /Nothing has run yet/);
    assert.match(detailsHtml({ cli: "claude", catalog: item(1), actions: ["install"] }, { pending: { kind: "approval", result: r } }), /data-plg-approval/);
    const src = read("web", "plugins_store.js");
    assert.match(src, /if \(r\?\.status === "needs_command_approval"\) \{ if \(isLive\(v\)\) \{ v\.pending = \{ kind: "approval", result: r \}/);
    assert.match(src, /\{ acceptCommandToken \} : \{ planToken: v\.pending\.plan\?\.planToken \}/);
    assert.doesNotMatch(src, /body\.(?:pluginId|sha256)\s*=/, "the client never sends a target id or sha");
    assert.match(resultText({ status: "verified", action: "install", target: "p" }), /verified/);
  });

  test("skill Details: reach rows + 1-click Share skill to other CLIs (POST /api/cli-plugins/share)", () => {
    const skill = { id: "claude-code:tdd", slug: "tdd", name: "tdd", description: "Test first", source: "claude-code", path: "/home/user/.claude/skills/tdd/SKILL.md", enabled: true };
    const h = skillDetailsHtml(skill, { reach: { claude: "native", agy: "none", codex: "bridged", accountScope: "Default account" }, portable: true });
    assert.match(h, /data-plg-share-skill="claude-code:tdd"/);
    assert.match(h, /Share skill to other CLIs \(AGY\)/);
    assert.match(skillDetailsHtml(skill, { reach: { claude: "native", agy: "native", codex: "native" }, portable: true }), /data-plg-share-skill="claude-code:tdd" disabled/);
    assert.match(read("web", "plugins_store.js"), /api\("\/api\/cli-plugins\/share", \{ skillId: id, targets \}\)/);
    assert.match(read("server", "index.mjs"), /reach: computeReach\(skill, \{ skills: all/);
  });
});

describe("zero feature removals + clean mount", () => {
  test("extensions_panel.js keeps every export and delegates renderExtensions to the store", () => {
    for (const k of ["syncPluginStyles", "parseEnvLines", "filterSkills", "MASK", "renderExtensions", "BRIDGE_TARGETS", "SOURCE_BADGE"]) assert.ok(k in extPanel, k);
    assert.equal(extPanel.MASK, "••••");
    const panel = read("web", "extensions_panel.js");
    assert.match(panel, /return mountPluginsStore\(c, \{ api, apiDelete, toast, onChanged, renderSections: renderExtensionSections, parseEnvLines \}\);/);
    for (const s of ["MCP Servers", "UI Plugins &amp; Themes", "Cross-CLI Bridges", "Apply Bridge", "Preview", "Add custom MCP server", "Install from Folder", "Install from GitHub", "data-kind=\"rule\"", "data-mcp-del", "${MASK}"]) assert.ok(panel.includes(s), s);
    assert.match(panel, /sec\("skills", "Skills"/); assert.match(panel, /sec\("mcp", "MCP Servers"/); assert.match(panel, /sec\("rules", "Rules"/);
    assert.match(panel, /sec\("themes", "HMD UI Plugins &amp; Themes"/); assert.match(panel, /sec\("bridge", "Cross-CLI Bridge"/);
    assert.match(panel, /data-plg-share-skill=/);
  });

  test("settings_modal mounts the store inside #modalBack and still mounts the Local v2 plugins card", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /renderExtensions\(c\.querySelector\("\[data-ext-main\]"\), \{ api, apiDelete, toast/);
    assert.match(sm, /mountV2OptionsPanel\(c\.querySelector\('\[data-v2o-host="plugins"\]'\), \{ api, toast, esc, cards: \["plugins"\] \}\)/);
    const store = read("web", "plugins_store.js");
    assert.doesNotMatch(store, /window\.open\(|WebviewWindow|createElement\("dialog"\)|position:\s*fixed/, "DOM-only, no new windows / overlays");
  });

  test("CSS: every .plg-* rule is free of backdrop-filter, will-change and two-axis scrolling", () => {
    const css = read("web", "styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
    let n = 0;
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\.plg-/.test(m[1])) continue;
      n++;
      assert.doesNotMatch(m[2], /backdrop-filter|will-change/i, m[1].trim());
      assert.doesNotMatch(m[2], /(?:^|;|\s)overflow(?:-x)?\s*:\s*(?:auto|scroll)\b/i, m[1].trim());
    }
    assert.ok(n > 40, `found ${n} .plg-* rules`);
    assert.match(css, /\.plg-head \{ position: static; background: var\(--panel\);/, "opaque, non-sticky header");
    assert.match(css, /\.plg-card-d \{[^}]*-webkit-line-clamp: 2;/);
  });
});

describe("v2.5.0 sweep regressions (store)", () => {
  test("#1 approval: a multi-line command renders COMPLETE and verbatim in a <pre>; no text -> no Approve button", () => {
    const text = `set -e\nnpm install -g some-pkg\n${"echo long-line ".repeat(300)}\necho '<end>'`;
    const h = approvalHtml({ target: "p", acceptCommandToken: "tok", command: { text, sha256: "a".repeat(64) } });
    const pre = /<pre class="plg-cmd">([\s\S]*?)<\/pre>/.exec(h)[1];
    assert.equal(pre, text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;"), "never truncated, newlines kept");
    for (const bad of [{ text: "" }, { text: "   " }, {}]) {
      const e = approvalHtml({ target: "p", acceptCommandToken: "tok", command: { ...bad, sha256: "a".repeat(64) } });
      assert.doesNotMatch(e, /data-plg-accept/); assert.match(e, /cannot be approved/);
    }
    assert.doesNotMatch(approvalHtml({ target: "p", command: { text: "x" } }), /data-plg-accept/, "no token -> no approval");
  });

  test("#24 ONE shared 48-card Browse budget across Your plugins + shelves + HMD", () => {
    const a = allocateBrowseCards({ yours: 6, shelves: Array(8).fill(6), hmd: 6 });
    assert.equal(a.total, MAX_CARDS);
    assert.equal(a.yours, 6); assert.equal(a.shelves.reduce((x, y) => x + y, 0), 42); assert.equal(a.hmd, 0);
    const h = shelvesHtml({ shelves: Array.from({ length: 8 }, (_, k) => ({ id: `cat:${k}`, title: `S${k}`, total: 6, items: Array.from({ length: 6 }, (_, i) => item(k * 10 + i)) })) }, { budget: a.shelves });
    assert.equal((h.match(/class="plg-card"/g) || []).length, 42);
    assert.ok((shelvesHtml({ shelves: Array.from({ length: 9 }, (_, k) => ({ id: `c${k}`, title: "S", total: 6, items: Array.from({ length: 6 }, (_, i) => item(i)) })) }).match(/class="plg-card"/g) || []).length <= MAX_CARDS);
    const src = read("web", "plugins_store.js");
    assert.match(src, /const alloc = allocateBrowseCards\(\{/);
    assert.match(src, /yourPluginsHtml\(yp, \{ budget: alloc\.yours \}\)/);
    assert.match(src, /shelvesHtml\(ui\.shelves, \{ budget: alloc\.shelves \}\)/);
  });

  test("#19 Details async steps drop stale answers after Back / another plugin; #20 search invalidates before the debounce", () => {
    const src = read("web", "plugins_store.js");
    assert.match(src, /const isLive = \(v\) => Boolean\(v\) && ui\.view === v && v\.seq === detailSeq;/);
    for (const fn of ["openDetails", "openSkill", "planAction"]) {
      const body = src.slice(src.indexOf(`async function ${fn}(`), src.indexOf("\n  }\n", src.indexOf(`async function ${fn}(`)));
      assert.match(body, /if \(!isLive\(v\)\) return;/, `${fn} re-checks the view identity after its await`);
    }
    assert.doesNotMatch(src, /openSkill\(id\)\.then/, "share never reopens a dismissed skill");
    assert.match(src, /\+\+browseSeq; \/\/ invalidate any in-flight browse \/ search response NOW, before the debounce fires/);
    assert.match(src, /if \(ui\.q \|\| ui\.category\) applyPage\(pager, null\);/, "a failed query clears the obsolete page");
  });

  test("#25 the 2-column .plg-grid @container rule sits BELOW the base .plg-grid rule", () => {
    const css = read("web", "styles.css");
    const base = css.indexOf(".plg-grid { display: grid; grid-template-columns: minmax(0, 1fr);");
    const two = css.indexOf("@container (min-width: 640px) { .plg-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }");
    assert.ok(base > 0 && two > base, "override must come after the base rule");
    assert.equal(css.split(".plg-grid { grid-template-columns: repeat(2").length, 2, "exactly one 2-column override");
  });
});
