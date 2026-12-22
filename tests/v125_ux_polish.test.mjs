// v1.2.5 UX / Queen polish: Queen cross-thread awareness, "Queen Bee" display name, System Metrics panel hide / show,
// no native context menu (edit menu, panel-body menu, divider menu, top-bar menu), Antigravity-style centered chat.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildQueenContext, buildThreadIndex, QUEEN_THREAD_INDEX_LIMIT, Orchestrator, activitySteps, queenActivityMeta } from "../server/orchestrator.mjs";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState } from "../server/router.mjs";
import { beesHtml, beeDisplayName } from "../web/bees_panel.js";
import { tabsNode, splitNode, applyLayoutOp, defaultLayout, activeTree, hasPanel, listPanels, findTabs, panelSpot, hidePanel, restorePanel, nudgeSizes, evenSizes, LOCK_SAFE_OPS } from "../web/flex_tree.js";
import { editMenu, panelSubmenu, dividerMenu, topBarMenu, panelMenu } from "../web/menu_items.js";
import { normalizeItems, editableTarget, editState } from "../web/context_menu.js";
import { userAttachmentsHtml, relTime, footTimeHtml, attachmentsHtml, copyReplyFromClick, stepsSummary, stepsHtml } from "../web/render_utils.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v125-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows lock */ } });
const labels = (items) => normalizeItems(items).map((it) => (typeof it === "string" ? it : it.label));

// ============================================================ 1. Queen Bee cross-thread awareness
describe("v1.2.5 Queen Bee workspace thread index", () => {
  const DAY = 86_400_000; const now = Date.UTC(2026, 11, 11, 12);
  const threads = Array.from({ length: 30 }, (_, i) => ({ id: `thr_${i}`, title: `Synthetic chat ${i}`, updatedAt: now - i * DAY, ...(i % 3 === 1 ? { importedFrom: "claude" } : i % 3 === 2 ? { importedFrom: "antigravity" } : {}) }));

  test("lists the 25 newest threads (title, source CLI, message count, date, id) and never message text", () => {
    const lines = buildThreadIndex({ threads, activeThreadId: "thr_0", messageCount: (id) => Number(id.split("_")[1]) + 1 });
    const body = lines.join("\n");
    assert.equal(QUEEN_THREAD_INDEX_LIMIT, 25);
    assert.match(body, /## Available workspace threads \(read-only index, newest 25 of 30\)/);
    assert.equal(lines.filter((l) => l.startsWith("- ")).length, 25);
    assert.ok(body.includes('- "Synthetic chat 0" · Hivemind · 1 msg · updated 2026-12-11 · id thr_0 (this thread)'));
    assert.ok(body.includes('"Synthetic chat 1" · Claude Code · 2 msg'));
    assert.ok(body.includes('"Synthetic chat 2" · Antigravity · 3 msg'));
    assert.ok(!body.includes("Synthetic chat 25"), "only the newest 25");
    assert.match(body, /attach it with @ or the \+ menu/);
    assert.match(body, /GET \/api\/threads\/<id>\/markdown/);
  });

  test("archived threads are skipped, titles are single-line + scrubbed, nothing besides the active thread = no block", () => {
    const lines = buildThreadIndex({ threads: [{ id: "a", title: "key sk-live-123\nsecond line", updatedAt: 2 }, { id: "b", title: "old", archived: true, updatedAt: 3 }], scrub: (s) => s.replace(/sk-live-\d+/g, "[redacted]") });
    const body = lines.join("\n");
    assert.ok(body.includes('"key [redacted] second line"') && !body.includes("sk-live") && !body.includes('"old"'));
    assert.deepEqual(buildThreadIndex({ threads: [{ id: "only", title: "x" }], activeThreadId: "only" }), []);
    assert.deepEqual(buildThreadIndex({}), []);
  });

  test("buildQueenContext: workspace access note with the real project cwd + the index before the history", () => {
    const idx = buildThreadIndex({ threads: threads.slice(0, 3), activeThreadId: "thr_0" });
    const ctx = buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] }, project: { name: "atlas", path: "C:/work/atlas" }, thread: { title: "t" }, threadIndex: idx, messages: [{ role: "user", text: "can you see my threads from other chats?" }] });
    assert.match(ctx, /Workspace access: read-only access to the active project folder \(cwd = C:\/work\/atlas\)/);
    assert.ok(ctx.indexOf("## Available workspace threads") < ctx.indexOf("## Recent thread history"));
    assert.match(buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] } }), /no project is selected/);
  });

  test("end to end: project chats carry the workspace index + project cwd, while standalone New Chats stay isolated with zero context", async () => {
    const d = fs.mkdtempSync(path.join(tmpRoot, "orch-"));
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    store.setProtocol("end_now");
    const projDir = fs.mkdtempSync(path.join(tmpRoot, "proj-"));
    const proj = store.addProject({ name: "nova", path: projDir });
    const other = store.addThread({ projectId: proj.id, title: "Earlier design chat" });
    store.state.messages[other.id].push({ role: "user", text: "SECRET-BODY-TEXT never in the index", at: 1 });
    const th = store.addThread({ projectId: proj.id, title: "Project chat" });
    const standalone = store.addThread({ title: "New chat" }); // standalone: zero project / zero other-chat context (v2.5.2)
    const providers = { fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true } };
    const calls = [];
    const orch = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers, order: ["fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider, prompt, cwd }) => { calls.push({ id: provider.id, prompt, cwd }); return { runId: "q", pid: null, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nYes.", steps: [], providerId: provider.id }) }; } },
    });
    assert.equal(orch.projectFor(th)?.path, projDir);
    assert.equal(orch.projectFor(standalone), null, "standalone New Chat never inherits activeProjectId");
    await orch.handleMessage(th.id, "can you see my threads from other chats?");
    const q = calls.find((c) => c.id === "fable");
    assert.ok(q, "Queen ran");
    assert.equal(q.cwd, projDir, "the exact project path is the Queen's cwd");
    assert.match(q.prompt, /## Available workspace threads/);
    assert.ok(q.prompt.includes(`"Earlier design chat" · Hivemind · 1 msg`) && q.prompt.includes(`id ${other.id}`));
    assert.ok(!q.prompt.includes("SECRET-BODY-TEXT"), "other threads' message text never reaches the prompt");
    assert.match(q.prompt, new RegExp(`cwd = ${projDir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
    calls.length = 0;
    await orch.handleMessage(standalone.id, "Hello, how's it going?");
    const qs = calls.find((c) => c.id === "fable");
    assert.ok(qs, "Queen ran on standalone chat");
    assert.notEqual(qs.cwd, projDir, "standalone chat never runs inside active project folder");
    assert.doesNotMatch(qs.prompt, /## Available workspace threads/, "standalone chat gets zero other-chat index");
    assert.doesNotMatch(qs.prompt, /Active project:/, "standalone chat gets zero active-project header");
  });
});

// ============================================================ 2. "Queen Bee" in the BEES panel
describe("v1.2.5 BEES panel: Queen Bee name, never the raw id", () => {
  test("working + standby Queen cards read 'Queen Bee' and keep data-id", () => {
    for (const status of ["working", "done"]) {
      const html = beesHtml([{ id: "queen_mxiv3iyf_uvyu", role: "queen", status, name: "queen_mxiv3iyf_uvyu", startedAt: 1, endedAt: 2 }]);
      assert.ok(html.includes('<span class="bz-name">Queen Bee</span>'), status);
      assert.ok(!/bz-name">queen_/.test(html) && !html.includes("Inspect queen_"), "no raw id as the visible name / tooltip");
      assert.ok(html.includes('data-id="queen_mxiv3iyf_uvyu"'), "click still opens the inspector");
    }
    assert.equal(beeDisplayName({ id: "queen_abc", role: "worker" }), "Queen Bee");
    assert.equal(beeDisplayName({ id: "w1", name: "Codex #2" }), "Codex #2");
    assert.match(read("web", "board_graph.js"), /<h3 title="\$\{esc\(w\.id\)\}">\$\{esc\(beeDisplayName\(w\)\)\}<\/h3>/); // v1.2.15
  });
});

// ============================================================ 3. System Metrics panel hide / show
describe("v1.2.5 System Metrics OFF removes the panel, ON restores it", () => {
  const tree = splitNode("row", [tabsNode(["threads"]), tabsNode(["chat"]), splitNode("col", [tabsNode(["bees"]), tabsNode(["metrics"])], [60, 40])], [20, 55, 25]);

  test("hidePanel removes it completely (neighbour reclaims the space) and remembers the spot", () => {
    const { tree: t2, spot } = hidePanel(tree, "metrics");
    assert.ok(!hasPanel(t2, "metrics"));
    assert.deepEqual(spot, { near: "bees", zone: "bottom", share: 40 });
    assert.ok(findTabs(t2, "bees"), "bees stays");
    const back = restorePanel(t2, "metrics", spot);
    const f = findTabs(back, "metrics");
    assert.ok(f && f.parent.type === "col" && f.parent.children[f.index - 1].panels.includes("bees"), "back below Bees");
    assert.equal(Math.round(f.parent.sizes[f.index] / f.parent.sizes.reduce((a, x) => a + x, 0) * 100), 40, "with its old share");
  });

  test("stacked tab spot + fallback re-open; layout ops are lock-safe and only change the active profile", () => {
    const stacked = splitNode("row", [tabsNode(["threads", "metrics"]), tabsNode(["chat"])], [30, 70]);
    assert.deepEqual(panelSpot(stacked, "metrics"), { near: "threads", zone: "center" });
    const h = hidePanel(stacked, "metrics");
    assert.deepEqual(findTabs(restorePanel(h.tree, "metrics", h.spot), "metrics").node.panels, ["threads", "metrics"]);
    assert.ok(hasPanel(restorePanel(h.tree, "metrics", { near: "gone", zone: "left" }), "metrics"), "stale spot falls back");
    assert.ok(LOCK_SAFE_OPS.includes("hidePanel") && LOCK_SAFE_OPS.includes("showPanel"));
    const l = { ...defaultLayout(), locked: true };
    const had = hasPanel(activeTree(l), "metrics");
    const off = applyLayoutOp(l, { kind: "hidePanel", panel: "metrics" });
    if (had) { assert.ok(off.changed); assert.ok(!listPanels(off.tree).includes("metrics")); }
    const on = applyLayoutOp(off.layout, { kind: "showPanel", panel: "metrics", spot: null });
    assert.ok(hasPanel(on.tree, "metrics"));
  });

  test("app.js: OFF hides via the gauge button / Settings / SSE (applyMetrics), ON restores; button state in sync", () => {
    const app = read("web", "app.js");
    assert.match(app, /function applyMetrics\(snap\) \{[\s\S]*?syncMetricsPanel\(on\);/);
    assert.match(app, /dock\.apply\(\{ kind: "hidePanel", panel: "metrics" \}/);
    assert.match(app, /dock\.apply\(\{ kind: "showPanel", panel: "metrics", spot:/);
    assert.match(app, /const on = Boolean\(S\.st\?\.metricsEnabled\) && \(POPOUT \|\| !S\.layout \|\| dock\.hasPanel\("metrics"\)\);/);
    assert.match(app, /\$\("#btnMetrics"\)\.classList\.toggle\("on", on\);/);
    assert.match(read("web", "flex_dock.js"), /op\.kind !== "hidePanel" && op\.kind !== "showPanel"/, "not an undo step");
  });
});

// ============================================================ 4 + 5. no native menu, panel body, divider, top bar
describe("v1.2.5 context menus everywhere (never the white WebView2 menu)", () => {
  const ctx = { isLocked: () => false, paneState: () => ({}), dockedPanels: () => [] };

  test("global handler always prevents the native menu; edit / wrap / fallback hooks wired", () => {
    const cm = read("web", "context_menu.js");
    assert.match(cm, /doc\.addEventListener\("contextmenu", \(e\) => \{\n\s+e\.preventDefault\(\); \/\/ never the white native browser menu, anywhere/);
    const app = read("web", "app.js");
    for (const s of ["edit: (st, target) =>", "wrap: (items, el, e, selector) =>", "fallback: (target) =>", "return panelMenu(id, menuCtx);", "return topBarMenu(menuCtx);", 'ctxMenu.register(".dock-splitter"', "dividerMenu(info, menuCtx)", "panelSubmenu(id, menuCtx)"]) assert.ok(app.includes(s), s);
  });

  test("edit menu: Cut / Copy / Paste / Select All for fields, Copy + Select All for page selections", () => {
    assert.deepEqual(labels(editMenu({ editable: true, selection: "x" }, {})), ["Cut", "Copy", "Paste", "Select All"]);
    const sel = normalizeItems(editMenu({ editable: false, selection: "hello" }, {}));
    assert.deepEqual(sel.map((i) => i.label), ["Copy", "Select All"]);
    const ro = normalizeItems(editMenu({ editable: true, readOnly: true, selection: "" }, {}));
    assert.ok(ro.find((i) => i.label === "Cut").disabled && ro.find((i) => i.label === "Paste").disabled && ro.find((i) => i.label === "Copy").disabled);
  });

  test("editableTarget / editState: text fields only, selection read from the field", () => {
    const field = (tag, type, value = "", a = 0, b = 0) => ({ tagName: tag, value, selectionStart: a, selectionEnd: b, getAttribute: (k) => (k === "type" ? type : null), closest() { return this; } });
    assert.equal(editableTarget(field("INPUT", "checkbox")), null);
    const t = field("TEXTAREA", null, "hello world", 6, 11);
    assert.deepEqual(editState(t, {}), { field: t, editable: true, readOnly: false, selection: "world" });
    assert.equal(editState({ closest: () => null }, { getSelection: () => "picked" }).selection, "picked");
  });

  test("panel body = the exact tab menu; specific menus get a 'Panel ›' submenu", () => {
    const full = labels(panelMenu("charts", ctx));
    for (const l of ["Pop out window ↗", "Lock Layout", "Close panel", "Dock closed (edge tab)", "Collapse to strip", "Show docked panels", "Undo layout", "Reset Layout"]) assert.ok(full.includes(l), l);
    const sub = panelSubmenu("threads", ctx);
    assert.equal(sub.label, "Panel");
    assert.deepEqual(labels(sub.submenu), labels(panelMenu("threads", ctx)));
  });

  test("divider menu: dynamic pane titles + every action routed to the dock", () => {
    const calls = [];
    const items = dividerMenu({ prevTitle: "Threads", nextTitle: "Bees", canSwap: true }, { ...ctx, dividerAction: (n) => calls.push(n), setLocked: (v) => calls.push(`lock:${v}`), toggleLayoutEditor: () => calls.push("editor"), resetLayout: () => calls.push("reset") });
    assert.deepEqual(labels(items), ["Expand Threads", "Shrink Threads", "Split Evenly (50 / 50)", "-", "Dock Threads Closed", "Dock Bees Closed", "Swap Neighbours", "-", "Lock Layout", "Visual Layout Editor", "Reset Layout"]);
    for (const it of normalizeItems(items)) if (typeof it !== "string") it.action();
    assert.deepEqual(calls, ["expandPrev", "shrinkPrev", "equalize", "dockPrev", "dockNext", "swap", "lock:true", "editor", "reset"]);
    const locked = normalizeItems(dividerMenu({ prevTitle: "A", nextTitle: "B" }, { isLocked: () => true }));
    assert.ok(locked.find((i) => i.label === "Expand A").disabled && locked.find((i) => i.label === "Unlock Layout") && !locked.find((i) => i.label === "Unlock Layout").disabled);
    assert.equal(normalizeItems(dividerMenu({ prevTitle: "A", nextTitle: "B", canSwap: false }, ctx)).find((i) => i.label === "Swap Neighbours").disabled, true);
    const dock = read("web", "flex_dock.js");
    for (const s of ['case "expandPrev": case "shrinkPrev":', 'case "dockPrev": case "dockNext":', 'case "swap":', "dividerInfo: (sp) =>", "dividerAction: (name, sp) =>"]) assert.ok(dock.includes(s), s);
  });

  test("divider size math: ±10 % of the split, minimum kept; Split Evenly balances", () => {
    assert.deepEqual(nudgeSizes([30, 70], 0, 1, 10), [40, 60]);
    assert.deepEqual(nudgeSizes([30, 70], 0, 1, -10), [20, 80]);
    assert.deepEqual(nudgeSizes([10, 90], 0, 1, -10), [5, 95], "never under 5 %");
    assert.deepEqual(nudgeSizes([20, 30, 50], 1, 2, 10), [20, 40, 40]);
    assert.deepEqual(evenSizes([20, 30, 50], 1, 2), [20, 40, 40]);
  });

  test("top-bar menu", () => {
    assert.deepEqual(labels(topBarMenu(ctx)), ["Toggle Layout Editor", "Lock Layout", "Quick Search", "Settings", "-", "Exit Hivemind Desktop"]);
  });
});

// ============================================================ 6. Antigravity-style chat
describe("v1.2.5 Antigravity-style centered chat", () => {
  const css = read("web", "styles.css"); const app = read("web", "app.js");

  test("centered 820 px column for chat + composer, right-aligned user bubble, square 52 px tiles", () => {
    assert.match(css, /\.chat \{ max-width: 820px; width: 100%; margin: 0 auto; padding: 20px 24px 12px;/);
    assert.match(css, /\.composer-wrap > :not\(\.composer-menu\) \{ max-width: 820px; width: 100%; margin-left: auto; margin-right: auto;/);
    assert.match(css, /\.composer-wrap \.composer \{ border-radius: 14px;/);
    assert.match(css, /\.msg-bubble \{ margin: 0 0 0 auto; max-width: min\(76%, 620px\); background: var\(--surface\); border: 1px solid var\(--line\); border-radius: 16px; padding: 10px 15px;/);
    assert.match(css, /img\.att-tile, \.att-tiles img\.att-img \{ display: block; width: 52px; height: 52px; object-fit: cover; border-radius: 8px;/);
    assert.match(css, /\.att-tiles \{ display: flex; flex-direction: row; flex-wrap: wrap; justify-content: flex-end; align-items: flex-start; gap: 6px;/);
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/, "zero horizontal scrollbars");
  });

  test("user turn: no avatar / name header; tiles above the bubble; replies: steps on top, footer below", () => {
    // v1.2.5 Wave 2: the bubble is followed by the hover tools row (edited mark + Edit & Resend)
    // v1.2.18 Wave 4: a routed message carries its "⚡ Routed to ..." pill above the tiles
    assert.ok(app.includes('<div class="msg user" data-mi="${mi}">${routedPillHtml(m.meta?.routed)}${att.tiles}<div class="msg-body msg-bubble"${when}>${memoMsgMd(m, msgText(m))}${att.chips}${refChips}</div><div class="msg-user-tools">')); // + reference chips inside the bubble
    assert.ok(!app.includes('<div class="avatar">${esc(me.slice(0, 1).toUpperCase())}</div>'), "no Y-You avatar");
    assert.ok(app.includes('<div class="msg queen" data-mi="${mi}"><div class="msg-body">${stepsHtml(m.meta)}${memoMsgMd(m, m.text)}${stepChecklistHtml(m)}</div>${msgFootHtml(mi, m, badge, { canRegen })}</div>'));
    assert.match(app, /const msgFootHtml = \(mi, m, badge(?:, \{ canRegen = false \} = \{\})?\) => `<div class="msg-foot"><button type="button" class="mf-btn" data-copymsg=/);
    assert.match(read("web", "render_utils.js"), /closest\?\.\("\[data-copymsg\]"\)/);
    assert.match(css, /\.chat \.msg\.user \{ align-items: flex-end;/);
    assert.match(css, /\.chat \.msg-steps > summary \.ms-caret \{ order: 2;/, "'Worked for 2m ›' caret after the text");
  });

  test("userAttachmentsHtml: images -> tiles (preview + image menu), files -> chips", () => {
    const src = (u) => `/thumb?p=${encodeURIComponent(u)}`;
    const r = userAttachmentsHtml([{ url: "/api/attachments/a.png", name: "a.png" }, { kind: "image", path: "C:/shots/b.png", name: "b.png" }, { kind: "file", path: "C:/docs/c.txt", name: "c.txt" }, { kind: "image", path: null, name: "Pasted" }], { imageSrc: src });
    assert.ok(r.tiles.startsWith('<div class="att-tiles">'));
    assert.ok(r.tiles.includes('<img class="att-img att-tile" src="/thumb?p=%2Fapi%2Fattachments%2Fa.png" data-src="/api/attachments/a.png"'));
    assert.ok(r.tiles.includes('data-link-kind="image" data-href="C:/shots/b.png"') && r.tiles.includes('<img class="att-tile" src="/thumb?p=C%3A%2Fshots%2Fb.png"'));
    assert.ok(!r.tiles.includes("c.txt") && r.chips.includes('data-link-kind="file" data-href="C:/docs/c.txt"') && r.chips.includes('<span class="att-chip off">'));
    assert.deepEqual(userAttachmentsHtml([]), { tiles: "", chips: "" });
    assert.ok(!userAttachmentsHtml([{ url: '"><script>x', name: "<b>" }]).tiles.includes("<script>"));
    assert.equal(attachmentsHtml([]), "");
  });

  test("footer time: now / Xm ago / today's clock / Xd ago", () => {
    const now = Date.UTC(2026, 11, 11, 20); const o = { now, locale: "en-GB", timeZone: "UTC" };
    assert.equal(relTime(now - 5_000, o), "now");
    assert.equal(relTime(now - 5 * 60_000, o), "5m ago");
    assert.equal(relTime(Date.UTC(2026, 11, 11, 10, 47), o), "10:47");
    assert.equal(relTime(now - 7 * 86_400_000, o), "7d ago");
    assert.equal(relTime(0, o), "");
    assert.match(footTimeHtml(now - 7 * 86_400_000, o), /^<span class="msg-time" data-at="\d+" data-tip="[^"]+">7d ago<\/span>$/);
  });
});

describe("v1.2.5 release", () => {
  test("version synced everywhere; this suite is part of npm test; CHANGELOG lists v1.2.5", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.ok(pkg.scripts.test.includes("tests/v125_ux_polish.test.mjs"));
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []);
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.5$/m);
  });
});

// ============================================================ Copy reply footer button (QB blocker 1)
describe("v1.2.5 Copy reply footer button is wired to the main chat", () => {
  const app = read("web", "app.js");
  // Minimal DOM: elements with parentElement, dataset and closest() for attribute selectors, plus a bubbling click
  // dispatched from the innermost <path> of the footer button up to the #chatList listener.
  const el = (tag, attrs = {}, parent = null) => {
    const node = { tagName: tag, attrs, parentElement: parent, listeners: [], dataset: {} };
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith("data-")) node.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    node.closest = (sel) => { const a = /^\[([\w-]+)\]$/.exec(sel)?.[1]; for (let n = node; n; n = n.parentElement) if (a && a in n.attrs) return n; return null; };
    node.addEventListener = (type, fn) => node.listeners.push({ type, fn });
    return node;
  };
  const click = (target) => { const e = { type: "click", target, stopped: false }; for (let n = target; n; n = n.parentElement) for (const l of n.listeners) if (l.type === "click") l.fn(e); return e; };
  const msgs = { thr_main: [{ role: "user", text: "hi" }, { role: "queen", text: "MAIN reply" }], thr_pane: [{ role: "user", text: "yo" }, { role: "queen", text: "PANE reply" }] };

  test("clicking the icon inside the footer Copy button copies that reply from the rendered thread", () => {
    const chatList = el("div", { id: "chatList" });
    const msg = el("div", { class: "msg queen", "data-mi": "1" }, chatList);
    const foot = el("div", { class: "msg-foot" }, msg);
    const btn = el("button", { "data-copymsg": "1" }, foot);
    const icon = el("path", {}, el("svg", {}, btn));
    const copied = [];
    const copy = (t, kind) => copied.push([t, kind]);
    chatList.addEventListener("click", (e) => { copyReplyFromClick(e.target, msgs.thr_main, copy); });
    click(icon);
    assert.deepEqual(copied, [["MAIN reply", "reply"]]);
    // a pane copies from its own thread id, not the main chat's
    const pane = el("div", { class: "chatpane" }); const pbtn = el("button", { "data-copymsg": "1" }, pane);
    pane.addEventListener("click", (e) => { copyReplyFromClick(e.target, msgs.thr_pane, copy); });
    click(pbtn);
    assert.deepEqual(copied[1], ["PANE reply", "reply"]);
    // clicks elsewhere are not swallowed, out-of-range indexes copy nothing
    assert.equal(copyReplyFromClick(msg, msgs.thr_main, copy), false);
    assert.equal(copyReplyFromClick(el("b", { "data-copymsg": "9" }), msgs.thr_main, copy), true);
    assert.equal(copied.length, 2);
  });

  test("#chatList's click handler (not only createChatPane) calls the copy helper with the right thread", () => {
    // v1.2.32: the inline Edit & Resend attachment handler is a separate, earlier #chatList click listener; the copy
    // helper lives in the main one (the listener that handles the footer buttons)
    const start = app.lastIndexOf('$("#chatList").addEventListener("click"');
    assert.ok(start > 0);
    const body = app.slice(start, app.indexOf("\n});", start));
    assert.ok(body.includes("copyReplyFromClick(e.target, S.st?.messages?.[S.threadId], copyText, msgText)"));
    const pane = app.slice(app.indexOf("function createChatPane("), app.indexOf("const form = el.querySelector(\".cp-form\")"));
    assert.ok(pane.includes("copyReplyFromClick(e.target, S.st?.messages?.[tid], copyText, msgText)"));
    assert.ok(!pane.includes("S.threadId"), "a pane never reads the main chat's thread");
  });
});

// ============================================================ "Worked for …" on native Queen replies
describe("v1.2.5 native Queen replies record durationMs + tool steps", () => {
  test("activitySteps maps runner tool events; queenActivityMeta keeps duration", () => {
    const steps = activitySteps([{ type: "text", text: "hi" }, { type: "tool", name: "Bash", detail: "npm test" }, { type: "tool", name: "Read", detail: "a.js" }, { type: "tool", name: "Grep", detail: "foo" }, { type: "tool", name: "mcp__x__y", detail: "" }, { type: "result", text: "x" }]);
    assert.deepEqual(steps.map((x) => x.kind), ["command", "read", "search", "tool"]);
    assert.deepEqual(queenActivityMeta({ durationMs: 62_400, steps: [] }), { durationMs: 62_400 });
    assert.deepEqual(queenActivityMeta({}), {});
    assert.equal(activitySteps(Array.from({ length: 90 }, () => ({ type: "tool", name: "Read", detail: "f" }))).length, 40);
  });

  test("the stored Queen message carries durationMs / steps so the footer shows 'Worked for …'", async () => {
    const d = fs.mkdtempSync(path.join(tmpRoot, "orch-dur-"));
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    store.setProtocol("end_now");
    const th = store.addThread({ title: "Timing chat" });
    const providers = { fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true } };
    const orch = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers, order: ["fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider }) => ({ runId: "q", pid: null, promise: new Promise((r) => setTimeout(() => r({ ok: true, text: "REPLY_TO_USER:\nDone.", steps: [{ type: "tool", name: "Read", detail: "README.md" }], providerId: provider.id }), 30)) }) },
    });
    await orch.handleMessage(th.id, "how long did that take?");
    const m = store.getMessages(th.id).find((x) => x.role === "queen");
    assert.ok(m, "Queen replied");
    assert.ok(m.meta.durationMs >= 25, `durationMs ${m.meta.durationMs}`);
    assert.deepEqual(m.meta.steps, [{ kind: "read", name: "Read", summary: "README.md", status: "done" }]);
    assert.match(stepsSummary(m.meta), /^Worked for .* · Read 1 file$/);
    assert.match(stepsHtml(m.meta), /<details class="msg-steps">/);
  });
});
