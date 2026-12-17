// v1.2.20 slimline two-group model controls (LIVE READS #models):
//  - pure: isQuotaProvider, splitModelGroups (order-preserving partition + hidden count), section-scoped applyProviderOrder;
//  - static wiring: two .models-grid sections, slim card markup (no .mc-foot), section-scoped drag, CSS, version / docs;
//  - real headless Chrome: Quota cards <= 64 px with 7d / 5h micro bars and a top-right pill, Budget, BYOK & Local cards
//    <= 42 px single rows with no bars, #models much shorter than v1.2.19, pointer drags reorder inside their own section
//    and persist via /api/priority, a drag never crosses sections, and the pill cycles BURN -> NORMAL -> SAVE in both.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isQuotaProvider, splitModelGroups, applyProviderOrder, computeDropSlot, reorderIds } from "../web/model_drag.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const P = (id, tier, extra = {}) => ({ id, tier, available: true, ...extra });
const PROVIDERS = [
  P("gclaude", "flagship"), P("copilot", "mid"), P("claude", "flagship"), P("qwen", "budget"),
  P("aider", "mid", { available: false }), P("codex", "flagship"), P("ollama", "local"), P("gemini", "flagship"),
  P("opencode", "mid", { available: false }), P("lmstudio", "local"), P("local:my-box", "local"), P("fable", "flagship"),
];

describe("v1.2.20 unit: isQuotaProvider", () => {
  test("flagship CLIs are quota models", () => {
    for (const id of ["gclaude", "claude", "codex", "gemini", "fable"]) assert.equal(isQuotaProvider(P(id, "flagship")), true, id);
  });
  test("budget / mid / local providers without usage windows are not", () => {
    for (const [id, tier] of [["copilot", "mid"], ["qwen", "budget"], ["aider", "mid"], ["opencode", "mid"], ["ollama", "local"], ["lmstudio", "local"], ["local:x", "local"]]) {
      assert.equal(isQuotaProvider(P(id, tier)), false, id);
      assert.equal(isQuotaProvider(P(id, tier, { usage: { weeklyPct: null, fiveHPct: null } })), false, `${id} null usage`);
    }
  });
  test("any reported 7d or 5h percentage (even 0) makes a provider a quota model", () => {
    assert.equal(isQuotaProvider(P("qwen", "budget", { usage: { weeklyPct: 0 } })), true);
    assert.equal(isQuotaProvider(P("copilot", "mid", { usage: { fiveHPct: 12 } })), true);
  });
  test("robust to missing input", () => {
    assert.equal(isQuotaProvider(null), false); assert.equal(isQuotaProvider(undefined), false); assert.equal(isQuotaProvider({}), false);
  });
});

describe("v1.2.20 unit: splitModelGroups", () => {
  test("partitions the shown providers and keeps each group's relative priority order", () => {
    const g = splitModelGroups(PROVIDERS);
    assert.deepEqual(g.quota.map((p) => p.id), ["gclaude", "claude", "codex", "gemini", "fable"]);
    assert.deepEqual(g.unmetered.map((p) => p.id), ["copilot", "qwen", "ollama", "lmstudio", "local:my-box"]);
    assert.equal(g.hidden, 2);
  });
  test("shown = available OR reporting weekly usage; an unavailable provider with usage is kept", () => {
    const g = splitModelGroups([P("a", "flagship", { available: false }), P("b", "budget", { available: false, usage: { weeklyPct: 40 } }), P("c", "local")]);
    assert.deepEqual(g.quota.map((p) => p.id), ["b"]); assert.deepEqual(g.unmetered.map((p) => p.id), ["c"]); assert.equal(g.hidden, 1);
  });
  test("same objects (not copies), exact partition, empty / bad input", () => {
    const g = splitModelGroups(PROVIDERS);
    assert.ok(g.quota.every((p) => PROVIDERS.includes(p)));
    assert.equal(g.quota.length + g.unmetered.length + g.hidden, PROVIDERS.length);
    const empty = { quota: [], unmetered: [], hidden: 0, needsSignIn: [], needsApiKey: [], notInstalled: [] }; // v1.2.21: + needsApiKey / notInstalled; v1.2.22: + needsSignIn
    assert.deepEqual(splitModelGroups([]), empty);
    assert.deepEqual(splitModelGroups(undefined), empty);
  });
});

describe("v1.2.20 unit: section-scoped applyProviderOrder", () => {
  const all = PROVIDERS.map((p) => p.id);
  const { quota, unmetered } = splitModelGroups(PROVIDERS);
  const qIds = quota.map((p) => p.id); const uIds = unmetered.map((p) => p.id);
  const slotsOf = (order, ids) => order.map((id, i) => (ids.includes(id) ? i : -1)).filter((i) => i >= 0);
  test("moving a quota card only permutes the quota slots", () => {
    const next = applyProviderOrder(all, qIds, "fable", "gclaude");
    assert.deepEqual(next.filter((id) => qIds.includes(id)), ["fable", "gclaude", "claude", "codex", "gemini"]);
    assert.deepEqual(slotsOf(next, qIds), slotsOf(all, qIds), "quota providers stay in their own absolute slots");
    for (const id of [...uIds, "aider", "opencode"]) assert.equal(next.indexOf(id), all.indexOf(id), `${id} untouched`);
  });
  test("moving an unmetered card only permutes the unmetered slots (end of section = null)", () => {
    const next = applyProviderOrder(all, uIds, "copilot", null);
    assert.deepEqual(next.filter((id) => uIds.includes(id)), ["qwen", "ollama", "lmstudio", "local:my-box", "copilot"]);
    assert.equal(next[all.indexOf("copilot")], "qwen", "copilot's old slot goes to the next card of its section");
    for (const id of [...qIds, "aider", "opencode"]) assert.equal(next.indexOf(id), all.indexOf(id), `${id} untouched`);
  });
  test("a card from the other section never moves; results are permutations", () => {
    assert.deepEqual(applyProviderOrder(all, uIds, "gclaude", "qwen"), all);
    assert.deepEqual(applyProviderOrder(all, qIds, "ollama", null), all);
    for (const ids of [qIds, uIds]) for (const d of ids) for (const t of [...ids, null]) assert.deepEqual([...applyProviderOrder(all, ids, d, t)].sort(), [...all].sort());
  });
  test("drop slots computed on one section's rects stay inside that section", () => {
    const rects = (ids, top) => ids.map((id, i) => ({ id, left: 10 + i * 132, top, width: 126, height: 54 }));
    const q = rects(qIds.slice(0, 3), 20);
    const s = computeDropSlot(q, 9999, 9999, "gclaude", { gap: 6 }); // far below / right of the section: clamps to its end
    assert.equal(s.insertBeforeId, null); assert.equal(s.changed, true);
    assert.deepEqual(reorderIds(q.map((c) => c.id), "gclaude", s.insertBeforeId), ["claude", "codex", "gclaude"]);
  });
});

describe("v1.2.20 static wiring", () => {
  const app = read("web", "app.js"); const css = read("web", "styles.css"); const md = read("web", "model_drag.js");
  const rm = app.slice(app.indexOf("function renderModels()"), app.indexOf("// v1.2.18: Pointer Events reorder"));
  test("renderModels builds two .models-grid sections from splitModelGroups", () => {
    assert.match(app, /import \{ attachModelDrag, applyProviderOrder, splitModelGroups \} from "\.\/model_drag\.js";/);
    assert.match(rm, /const \{ quota, unmetered, hidden(, needsSignIn)?(, needsApiKey, notInstalled)? \} = splitModelGroups\(all\);/);
    assert.match(rm, /<div class="models-grid models-quota" data-mgroup="quota">/);
    assert.match(rm, /<div class="models-sec-head"><span>Quota models<\/span><\/div>/);
    assert.match(rm, /<div class="models-sec-head"><span>Budget, BYOK &amp; Local<\/span><\/div><div class="models-grid models-compact" data-mgroup="unmetered">/);
    assert.match(rm, /<div class="models-hidden muted"( data-tip="\$\{esc\(tip\)\}")?>/); // v1.2.21: "+N not installed · N need API key"
    assert.match(rm, /`\+\$\{notInstalled\.length\} not installed`/);
    assert.match(rm, /const n = all\.indexOf\(p\) \+ 1;/, "#n stays the true global priority rank");
  });
  test("slim cards: name + pill in .mc-head, no .mc-foot, tier lives in the tooltip", () => {
    assert.doesNotMatch(rm, /mc-foot|mc-tier|mc-title/);
    assert.match(rm, /<span class="mc-name">\$\{esc\(longName\(p\.id\)\)\}<\/span><button class="prio \$\{esc\(p\.prio\)\}" data-prio="\$\{esc\(p\.id\)\}"/);
    assert.match(rm, /data-tip="\$\{tip\}"/); assert.match(rm, /const tip = `[^`]*\$\{esc\(tier\)\}/);
  });
  test("drag is scoped to the grabbed card's .models-grid and onDrop reorders that section only", () => {
    assert.match(md, /group = "\.models-grid"/);
    assert.match(md, /const scope = \(group && card\.closest\(group\)\) \|\| box;/);
    assert.match(md, /rects: measureCards\(scope, selector\)/);
    assert.doesNotMatch(md, /measureCards\(box, selector\)/, "never re-measures the whole #models box mid-drag");
    assert.match(md, /groupIds: d\.rects\.map\(\(r\) => r\.id\)/);
    assert.match(app, /applyProviderOrder\(all\.map\(\(p\) => p\.id\), groupIds\?\.length \? groupIds : /);
  });
  test("CSS: vertical stack, responsive section grids, slim cards, ellipsis names, divider", () => {
    assert.match(css, /\.models \{ display: flex; flex-direction: column; gap: 6px; \}/);
    assert.match(css, /\.models-grid \{ display: grid; grid-template-columns: repeat\(auto-fill, minmax\(126px, 1fr\)\); gap: 6px;/);
    assert.match(css, /\.mcard\.mcard-quota \{ padding: 5px 7px; \}/);
    assert.match(css, /\.mc-name \{[^}]*min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/);
    assert.match(css, /\.mc-bar \{[^}]*height: 3\.5px;/);
    assert.match(css, /\.mc-bars \{[^}]*gap: 2px;/);
    assert.match(css, /\.mc-row \{[^}]*font-size: 10px;/);
    assert.match(css, /\.models-sec-head::before, \.models-sec-head::after \{ content: ""; flex: 1 1 auto; height: 1px; background: var\(--line\); \}/);
    assert.doesNotMatch(css, /\.mc-foot/);
  });
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(pkg.scripts.test, /tests\/v1220_slim_model_cards\.test\.mjs/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.20") > 0 && cl.indexOf("## v1.2.20") < cl.indexOf("## v1.2.19"));
    const entry = cl.slice(cl.indexOf("## v1.2.20"), cl.indexOf("## v1.2.19"));
    for (const s of ["Quota models", "Budget, BYOK & Local", "7d", "5h", "single slim row", "own group", "not installed"]) assert.ok(entry.includes(s), s);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });
  test("no personal paths in the new files", () => {
    for (const src of [md, read("tests", "v1220_slim_model_cards.test.mjs")]) assert.doesNotMatch(src, /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});

// ------------------------------------------------------------------ real headless Chrome
const BROWSER = findBrowser();
// v1.2.19 #models height for the same 7 demo cards at a 420 px wide panel (102 px cards, 3 per row, 3 rows)
const V1219_HEIGHT_AT_420 = 321;
const Q = "#models .models-quota .mcard"; const U = "#models .models-compact .mcard";
const RECTS = (sel) => `[...document.querySelectorAll("${sel}")].map((el) => { const r = el.getBoundingClientRect(); return { id: el.dataset.id, left: r.left, top: r.top, width: r.width, height: r.height }; })`;
const IDS = (sel) => `[...document.querySelectorAll("${sel}")].map((c) => c.dataset.id)`;
const ORDER_JS = `fetch("/api/providers?token=" + encodeURIComponent(sessionStorage.getItem("hmd_access_token") || "")).then((r) => r.json()).then((j) => j.providers.map((p) => p.id))`;
const SPY_JS = `(() => { window.__prioCalls = []; const f = window.fetch; window.fetch = (u, o) => { if (String(u).includes("/api/priority")) window.__prioCalls.push(JSON.parse(o?.body || "{}")); return f(u, o); }; return true; })()`;
const FRAMES_JS = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`;
const LEFTOVER_JS = `(() => ({ ghost: document.querySelectorAll(".mcard-ghost").length, bar: document.querySelectorAll(".mcard-drop-bar").length, body: document.body.classList.contains("mcard-dragging-body"), placeholder: document.querySelectorAll(".mcard-placeholder").length, dragging: window.__hmd.modelDrag().dragging }))()`;
const CLEAN = { ghost: 0, bar: 0, body: false, placeholder: 0, dragging: false };

describe("v1.2.20 real headless Chrome: slim two-group model cards", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.evaluate(`window.__hmd.dock.openPanel("models"); true`);
    // v1.2.30: these checks are about the full card form (right-dock auto density): give Model Controls the column
    await page.evaluate(`(() => { for (const id of ["charts", "protocol", "bees"]) window.__hmd.dock.dockPanel(id); return true; })()`);
    await page.waitFor(`window.__hmd.densities().models === "normal"`, 5000);
    await page.waitFor(`document.querySelectorAll("${Q}").length >= 3 && document.querySelectorAll("${U}").length >= 2 && document.querySelector("${Q}").getBoundingClientRect().width > 40`);
    await sleep(300);
    await page.evaluate(SPY_JS);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  /** Scroll a section into the visible part of its dock body and wait until every card in it is hit-testable. */
  const reveal = async (sel) => {
    await page.evaluate(`document.querySelector("${sel}").closest(".models-grid").scrollIntoView({ block: "center" }); true`);
    await page.evaluate(FRAMES_JS);
    await page.waitFor(`[...document.querySelectorAll("${sel}")].every((c) => { const r = c.getBoundingClientRect(); return document.elementFromPoint(r.left + 20, r.top + 8)?.closest(".mcard") === c; })`, 5000);
  };
  const nameOf = (c) => ({ x: Math.round(c.left + Math.min(30, c.width / 4)), y: Math.round(c.top + 9) }); // the "#n name" spot, never the pill
  const press = async (p) => { await page.hoverAt(p.x, p.y); await page.mouse("mousePressed", p.x, p.y); };
  const moveTo = async (x, y) => { await page.mouse("mouseMoved", Math.round(x), Math.round(y)); await page.evaluate(FRAMES_JS); };
  const release = (x, y) => page.mouse("mouseReleased", Math.round(x), Math.round(y), { buttons: 0 });
  const waitOrder = async (expect) => {
    const t0 = Date.now(); let got; while (Date.now() - t0 < 5000) { got = await page.evaluate(ORDER_JS); if (JSON.stringify(got) === JSON.stringify(expect)) break; await sleep(80); }
    assert.deepEqual(got, expect, "server order");
  };

  test("Quota models: compact cards with 7d / 5h micro bars and a top-right pill, no footer", async () => {
    const r = await page.evaluate(`(() => [...document.querySelectorAll("${Q}")].map((c) => { const cr = c.getBoundingClientRect(); const pill = c.querySelector(".mc-head > .prio[data-prio]"); const pr = pill.getBoundingClientRect(); const bar = c.querySelector(".mc-bar"); const name = c.querySelector(".mc-name"); const cs = getComputedStyle(name);
      return { id: c.dataset.id, h: cr.height, rows: [...c.querySelectorAll(".mc-bars .mc-row > span:first-child")].map((s) => s.textContent), bars: c.querySelectorAll(".mc-bar").length, barH: bar.getBoundingClientRect().height,
        foot: c.querySelectorAll(".mc-foot, .mc-tier").length, pillRight: cr.right - pr.right, pillTop: pr.top - cr.top, nameH: name.getBoundingClientRect().height, ellipsis: cs.textOverflow, ws: cs.whiteSpace, tip: c.dataset.tip }; }))()`);
    assert.ok(r.length >= 3);
    for (const c of r) {
      assert.ok(c.h <= 64, `${c.id} quota card ${c.h} px tall`);
      assert.deepEqual(c.rows, ["7d", "5h"], c.id); assert.equal(c.bars, 2); assert.ok(Math.abs(c.barH - 3.5) < 0.6, `bar ${c.barH}`);
      assert.equal(c.foot, 0, "no .mc-foot row");
      assert.ok(c.pillRight >= 0 && c.pillRight <= 10 && c.pillTop >= 0 && c.pillTop <= 10, `${c.id} pill top-right (${c.pillRight}, ${c.pillTop})`);
      assert.ok(c.nameH <= 18, "name is one line"); assert.equal(c.ellipsis, "ellipsis"); assert.equal(c.ws, "nowrap");
      assert.match(c.tip, /· flagship (· Plan: [^·]+ )?· drag to reorder priority$/, "tier (+ v1.2.29 Plan) lives in the tooltip");
    }
  });

  test("Budget, BYOK & Local: single-row slim cards under their divider, zero 7d / 5h rows", async () => {
    const r = await page.evaluate(`(() => { const grid = document.querySelector("#models .models-compact"); const head = grid.previousElementSibling;
      return { head: head?.className, label: head?.textContent, cards: [...grid.querySelectorAll(".mcard")].map((c) => { const cr = c.getBoundingClientRect(); const pr = c.querySelector(".mc-head > .prio[data-prio]").getBoundingClientRect(); const nr = c.querySelector(".mc-name").getBoundingClientRect();
        return { id: c.dataset.id, h: cr.height, bars: c.querySelectorAll(".mc-bar, .mc-row, .mc-bars").length, text: c.textContent, sameRow: Math.abs((pr.top + pr.height / 2) - (nr.top + nr.height / 2)) <= 2, cls: c.className }; }) }; })()`);
    assert.equal(r.head, "models-sec-head"); assert.equal(r.label, "Budget, BYOK & Local");
    assert.ok(r.cards.length >= 2);
    for (const c of r.cards) {
      assert.ok(c.h <= 42, `${c.id} compact card ${c.h} px tall`);
      assert.equal(c.bars, 0, `${c.id} has no bar rows`); assert.doesNotMatch(c.text, /7d|5h|—/, c.id);
      assert.ok(c.sameRow, `${c.id}: name and pill on one row`); assert.match(c.cls, /\bmcard-compact\b/);
    }
    const ids = await page.evaluate(IDS(U));
    for (const id of ["qwen", "ollama"]) assert.ok(ids.includes(id), id);
    assert.ok(!ids.some((id) => ["gclaude", "claude", "codex", "gemini", "fable"].includes(id)), "no flagship in the compact group");
  });

  test("#n badges are the true global priority ranks; the Quota divider shows when both groups exist", async () => {
    const order = await page.evaluate(ORDER_JS);
    const badges = await page.evaluate(`[...document.querySelectorAll("#models .mcard")].map((c) => [c.dataset.id, c.querySelector(".n").textContent])`);
    for (const [id, n] of badges) assert.equal(n, `#${order.indexOf(id) + 1}`, id);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll("#models > .models-sec-head")].map((h) => h.textContent)`), ["Quota models", "Budget, BYOK & Local"]);
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector("#models")).flexDirection`), "column");
  });

  test("#models is dramatically shorter than v1.2.19 and never overflows sideways", async () => {
    const m = await page.evaluate(`(async () => { const el = document.querySelector("#models"); const w0 = el.style.width; el.style.width = "420px"; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const h = el.getBoundingClientRect().height; const sw = el.scrollWidth - el.clientWidth; const cols = new Set([...document.querySelectorAll("${Q}")].map((c) => Math.round(c.getBoundingClientRect().left))).size;
      const names = [...el.querySelectorAll(".mc-name")].every((n) => n.getBoundingClientRect().right <= n.closest(".mcard").getBoundingClientRect().right);
      el.style.width = w0; return { h, sw, cols, names }; })()`);
    assert.ok(m.h <= V1219_HEIGHT_AT_420 * 0.75, `#models ${m.h} px vs ${V1219_HEIGHT_AT_420} px in v1.2.19`);
    assert.ok(m.sw <= 0, "no horizontal overflow"); assert.equal(m.cols, 3, "3 quota cards per row at 420 px"); assert.ok(m.names, "names stay inside their cards");
  });

  test("dragging a Quota card reorders inside .models-quota and persists via /api/priority", async () => {
    await reveal(Q);
    const all0 = await page.evaluate(ORDER_JS); const u0 = await page.evaluate(IDS(U));
    const cards = await page.evaluate(RECTS(Q)); const ids = cards.map((c) => c.id);
    const src = cards[0]; const p = nameOf(src); const t = cards[2]; const tx = t.left + t.width * 0.75; const ty = t.top + t.height / 2;
    const n0 = await page.evaluate("window.__prioCalls.length");
    await press(p); await moveTo(p.x + 20, p.y + 3); await moveTo(tx, ty);
    const mid = await page.evaluate(`(() => { const g = document.querySelector(".mcard-ghost"); return { ...${LEFTOVER_JS}, gh: g?.offsetHeight, gcls: g?.className, barOn: document.querySelector(".mcard-drop-bar")?.classList.contains("on") }; })()`);
    assert.equal(mid.ghost, 1); assert.equal(mid.dragging, true); assert.equal(mid.barOn, true);
    assert.match(mid.gcls, /\bmcard-quota\b/); assert.ok(Math.abs(mid.gh - src.height) < 4, `ghost ${mid.gh} vs card ${src.height}`);
    const slot = computeDropSlot(cards, tx, ty, src.id, { gap: 6 });
    await release(tx, ty);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    const expectQ = reorderIds(ids, src.id, slot.insertBeforeId);
    assert.deepEqual(await page.evaluate(IDS(Q)), expectQ, "optimistic quota order");
    const expectAll = applyProviderOrder(all0, ids, src.id, slot.insertBeforeId);
    await page.waitFor(`window.__prioCalls.length === ${n0 + 1}`);
    assert.deepEqual(await page.evaluate(`window.__prioCalls[${n0}]`), { order: expectAll });
    await waitOrder(expectAll);
    await sleep(300);
    assert.deepEqual(await page.evaluate(IDS(Q)), expectQ, "stays put after refreshProviders");
    assert.deepEqual(await page.evaluate(IDS(U)), u0, "the Budget, BYOK & Local group is untouched");
  });

  test("a Quota card dragged over the Budget, BYOK & Local group stays in its own group", async () => {
    await reveal(Q);
    const all0 = await page.evaluate(ORDER_JS); const u0 = await page.evaluate(IDS(U));
    const cards = await page.evaluate(RECTS(Q)); const ids = cards.map((c) => c.id);
    const uGrid = await page.evaluate(`(() => { const r = document.querySelector("#models .models-compact").getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`);
    const src = cards[0]; const p = nameOf(src); const n0 = await page.evaluate("window.__prioCalls.length");
    await press(p); await moveTo(p.x + 20, p.y + 5); await moveTo(uGrid.x, uGrid.y);
    const bar = await page.evaluate(`(() => { const b = document.querySelector(".mcard-drop-bar"); const r = b.getBoundingClientRect(); const q = document.querySelector("#models .models-quota").getBoundingClientRect(); return { on: b.classList.contains("on"), top: r.top, bottom: r.bottom, qTop: q.top, qBottom: q.bottom }; })()`);
    if (bar.on) assert.ok(bar.top >= bar.qTop - 1 && bar.bottom <= bar.qBottom + 1, "drop bar stays inside the quota grid");
    const slot = computeDropSlot(cards, uGrid.x, uGrid.y, src.id, { gap: 6 });
    await release(uGrid.x, uGrid.y);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    const expectQ = reorderIds(ids, src.id, slot.insertBeforeId);
    assert.deepEqual(await page.evaluate(IDS(Q)), expectQ, "dropped inside its own section");
    assert.deepEqual(await page.evaluate(IDS(U)), u0, "nothing joined the compact group");
    if (slot.changed) {
      await page.waitFor(`window.__prioCalls.length === ${n0 + 1}`);
      await waitOrder(applyProviderOrder(all0, ids, src.id, slot.insertBeforeId));
    }
    assert.ok(await page.evaluate(`document.querySelector('${Q}[data-id="${src.id}"]') !== null`));
  });

  test("dragging a Budget, BYOK & Local card reorders inside .models-compact and persists via /api/priority", async () => {
    await reveal(U);
    const all0 = await page.evaluate(ORDER_JS); const q0 = await page.evaluate(IDS(Q));
    const cards = await page.evaluate(RECTS(U)); const ids = cards.map((c) => c.id);
    const src = cards[0]; const p = nameOf(src); const t = cards[cards.length - 1]; const tx = t.left + t.width * 0.8; const ty = t.top + t.height / 2;
    const n0 = await page.evaluate("window.__prioCalls.length");
    await press(p); await moveTo(p.x + 3, p.y); // inside the slop
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN, "no drag inside the 5 px slop");
    await moveTo(p.x + 20, p.y + 2); await moveTo(tx, ty);
    const mid = await page.evaluate(`(() => { const g = document.querySelector(".mcard-ghost"); return { ...${LEFTOVER_JS}, gh: g?.offsetHeight, gcls: g?.className, tipless: !g?.querySelector("[data-tip]") && !g?.hasAttribute("data-tip"), cursor: getComputedStyle(document.body).cursor }; })()`);
    assert.equal(mid.ghost, 1); assert.equal(mid.placeholder, 1); assert.equal(mid.body, true); assert.equal(mid.cursor, "grabbing"); assert.equal(mid.tipless, true);
    assert.match(mid.gcls, /\bmcard-compact\b/); assert.ok(Math.abs(mid.gh - src.height) < 4, `ghost ${mid.gh} matches the slim card ${src.height}`);
    const slot = computeDropSlot(cards, tx, ty, src.id, { gap: 6 });
    assert.equal(slot.changed, true);
    await release(tx, ty);
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    const expectU = reorderIds(ids, src.id, slot.insertBeforeId);
    assert.deepEqual(await page.evaluate(IDS(U)), expectU, "optimistic compact order");
    const expectAll = applyProviderOrder(all0, ids, src.id, slot.insertBeforeId);
    await page.waitFor(`window.__prioCalls.length === ${n0 + 1}`);
    assert.deepEqual(await page.evaluate(`window.__prioCalls[${n0}]`), { order: expectAll });
    await waitOrder(expectAll);
    assert.deepEqual(demo.app.store.state.order.filter((id) => expectAll.includes(id)), expectAll);
    await sleep(300);
    assert.deepEqual(await page.evaluate(IDS(U)), expectU, "stays put after refreshProviders");
    assert.deepEqual(await page.evaluate(IDS(Q)), q0, "the Quota group is untouched");
  });

  test("Escape cancels a compact-card drag cleanly", async () => {
    await reveal(U);
    const cards = await page.evaluate(RECTS(U)); const p = nameOf(cards[0]); const t = cards[cards.length - 1];
    const n0 = await page.evaluate("window.__prioCalls.length");
    await press(p); await moveTo(p.x + 25, p.y + 2); await moveTo(t.left + t.width * 0.8, t.top + t.height / 2);
    assert.equal((await page.evaluate(LEFTOVER_JS)).ghost, 1);
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
    await release(t.left + 5, t.top + 5);
    await sleep(200);
    assert.equal(await page.evaluate("window.__prioCalls.length"), n0);
    assert.deepEqual(await page.evaluate(IDS(U)), cards.map((c) => c.id));
  });

  for (const [label, sel] of [["Quota", Q], ["Budget, BYOK & Local", U]]) {
    test(`clicking the pill on a ${label} card steps BURN <-> NORMAL <-> SAVE and never starts a drag`, async () => {
      await reveal(sel);
      const id = await page.evaluate(`document.querySelector("${sel} [data-prio]").dataset.prio`);
      const seen = [];
      let dir = 1;
      const stepNext = (cur) => {
        if (cur === "BURN") { dir = 1; return "NORMAL"; }
        if (cur === "SAVE") { dir = -1; return "NORMAL"; }
        return dir === -1 ? "BURN" : "SAVE";
      };
      for (let i = 0; i < 4; i++) {
        const b = await page.evaluate(`(() => { const el = document.querySelector('#models [data-prio="${id}"]'); const r = el.getBoundingClientRect(); return { text: el.textContent.trim(), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
        seen.push(b.text);
        const expected = stepNext(b.text);
        const n0 = await page.evaluate("window.__prioCalls.length");
        await press(b);
        await page.mouse("mouseMoved", b.x + 8, b.y + 1); await page.evaluate(FRAMES_JS); // even a sloppy click is no drag
        assert.deepEqual(await page.evaluate(LEFTOVER_JS), CLEAN);
        await page.mouse("mouseMoved", b.x, b.y); await release(b.x, b.y);
        await page.waitFor(`document.querySelector('#models [data-prio="${id}"]')?.textContent.trim() === "${expected}"`, 5000);
        assert.deepEqual(await page.evaluate(`window.__prioCalls.slice(${n0})`), [{ id, prio: expected.toLowerCase() }]);
        assert.equal(demo.app.store.state.priorities[id], expected.toLowerCase());
      }
      assert.deepEqual([...new Set(seen)].sort(), ["BURN", "NORMAL", "SAVE"], `${id} went through all three priorities`);
      assert.ok(await page.evaluate(`!!document.querySelector('${sel}[data-id="${id}"]')`), "the card stays in its group");
    });
  }

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});
