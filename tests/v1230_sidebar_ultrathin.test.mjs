// v1.2.30 final UX polish:
//  (1) left sidebar pill cards - every group (Hivemind / Antigravity / Claude Code / GPT / Codex) is ONE rounded card:
//      a full-width pill header that, when expanded, frames its chats INSIDE it (rows inset, header wider than rows);
//  (2) right dock auto density - LIVE USAGE / MODEL CONTROLS / PROTOCOL & WAVE / BEES pick normal -> compact ->
//      ultrathin from what fits (zero inner scrollbars), and the splitters stop at each panel's ultra-thin strip.
//  - static: pure density picker, floors wired into flex_tree minimums, Bees summary strip, CSS / app wiring
//  - real headless Chrome at 1440 x 900 on a synthetic demo (temp data dir, never the real app state): sidebar card
//    geometry + fold / keyboard toggle, zero scrollbars on the default dock, splitter drags into ultrathin with the
//    floors enforced. Full-window proof PNGs are written only when HMD_PROOF_DIR is set.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../web/flex_tree.js";
import { pickDensity, fitsBox, DENSITY_LEVELS, DENSITY_PANELS, DENSITY_FLOOR_PX } from "../web/dock_density.js";
import { beesHtml, beesStripHtml } from "../web/bees_panel.js";
import { findBrowser } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP = read("web", "app.js"); const CSS = read("web", "styles.css");

// ====================================================================================== static
describe("v1.2.30 right-dock density: pure logic + wiring", () => {
  test("pickDensity keeps the roomiest level that fits, else the thinnest; fitsBox allows 1 px rounding", () => {
    const L = ["normal", "compact", "ultrathin"];
    assert.equal(pickDensity(L, () => true), "normal");
    assert.equal(pickDensity(L, (l) => l !== "normal"), "compact");
    assert.equal(pickDensity(L, (l) => l === "ultrathin"), "ultrathin");
    assert.equal(pickDensity(L, () => false), "ultrathin", "nothing fits -> the thinnest strip");
    assert.equal(fitsBox({ scrollHeight: 101, clientHeight: 100 }), true);
    assert.equal(fitsBox({ scrollHeight: 102, clientHeight: 100 }), false);
  });
  test("the four right-dock panels have three levels and real shortest-height floors (= their strips)", () => {
    assert.deepEqual([...DENSITY_PANELS].sort(), ["bees", "charts", "models", "protocol"]);
    for (const id of DENSITY_PANELS) assert.deepEqual([...DENSITY_LEVELS[id]], ["normal", "compact", "ultrathin"]);
    // v1.3.35: models / protocol / bees floors include the v1.3.12 docked-module chrome (margins + border + 28 px header)
    const range = { charts: [38, 44], models: [58, 66], protocol: [58, 66], bees: [58, 66] };
    for (const [id, [lo, hi]] of Object.entries(range)) {
      assert.ok(DENSITY_FLOOR_PX[id] >= lo && DENSITY_FLOOR_PX[id] <= hi, `${id} floor ${DENSITY_FLOOR_PX[id]}`);
      assert.equal(F.DEFAULT_MIN_SIZES[id].h, DENSITY_FLOOR_PX[id], `${id}: the splitter minimum IS the strip`);
    }
    assert.equal(F.DEFAULT_MIN_SIZES.chat.h, 60, "other panes keep their one-title-bar minimum");
    assert.equal(F.DEFAULT_MIN_SIZES.commands.h, 40);
    const right = F.builtinTree("Minimalist Gen 1").children[2];
    assert.deepEqual(F.listPanels(right), ["charts", "models", "protocol", "bees"]);
    assert.equal(F.minAlong(right, "h"), DENSITY_FLOOR_PX.charts + DENSITY_FLOOR_PX.models + DENSITY_FLOOR_PX.protocol + DENSITY_FLOOR_PX.bees);
  });
  test("Bees summary strip: queen state + queued / buzzing / done counts (ultrathin only, via CSS)", () => {
    const strip = beesStripHtml({ queen: { status: "done" }, queued: [{}], buzzing: [{}, {}], finished: new Array(569).fill({}) });
    assert.match(strip, /^<div class="bz-strip" data-bz-strip /);
    assert.match(strip, /👑<\/span> Queen Standby/);
    assert.match(strip, /<b>1<\/b> Queued.*<b>2<\/b> Buzzing.*<b>569<\/b> Done/);
    assert.match(beesStripHtml({ queen: { status: "working" } }), /Queen Reviewing/);
    assert.ok(beesHtml([]).endsWith("</div>") && beesHtml([]).includes('data-bz-strip'), "beesHtml appends the strip");
    assert.match(CSS, /\.dpanel \.bz-strip, \.dpanel \.mc-short, \.dpanel \.mc-pct \{ display: none; \}/);
  });
  test("app wiring: density created after the dock, refit after every dock render, model chips markup", () => {
    assert.match(APP, /import \{ createDockDensity, DENSITY_PANELS \} from "\.\/dock_density\.js";/);
    assert.match(APP, /let dockDensity = null;[^\n]*\nconst dock = createDock\(/);
    assert.match(APP, /dockDensity = createDockDensity\(\{/);
    assert.match(APP, /dockDensity\?\.schedule\(\); \/\/ fresh pane bodies/);
    assert.match(APP, /<span class="mc-short">\$\{esc\(shortName\(p\.id\)\)\}<\/span>\$\{pct == null \? "" : `<span class="mc-pct">/);
    assert.match(read("package.json"), /tests\/v1230_sidebar_ultrathin\.test\.mjs/);
  });
});

describe("v1.2.30 sidebar pill cards: wiring", () => {
  test("rows are tagged after a real rebuild only; the fold click marks the opening group for the slide-in", () => {
    assert.match(APP, /if \(setHtml\(\$\("#threadList"\), rows\.join\(""\)\)\) markGroupCards\(\$\("#threadList"\), sidebarOpening\);/);
    assert.match(APP, /function markGroupCards\(ul, opening = null\) \{/);
    assert.match(APP, /sidebarOpening = group\.getAttribute\("aria-expanded"\) === "true" \? null : group\.dataset\.origin;/);
    assert.match(CSS, /#threadList li\.tg-item \{ position: relative; margin: 0 7px; overflow: visible; max-width: none; \}/);
    assert.match(CSS, /#threadList li\.tg-item::before \{ content: ""; position: absolute; z-index: -1; top: 0; bottom: 0; left: -7px; right: -7px;/);
    assert.match(CSS, /@container sb \(min-width: 85px\) \{/, "the <= 84 px icon rail keeps its own look");
  });
});

// ====================================================================================== real headless Chrome
const BROWSER = findBrowser();
const PROOF_DIR = process.env.HMD_PROOF_DIR || "";
describe("v1.2.30 real headless Chrome 1440 x 900: sidebar pill cards + right-dock ultrathin", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  const W = 1440; const H = 900;
  const ev = (js) => page.evaluate(js);

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "beta-lib"] }, serverOptions: { requireAuth: true } });
    const st = demo.app.store;
    for (const w of st.state.workers) if (["working", "queued", "starting"].includes(w.status)) st.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    st.addThread({ title: "Loose chat about caching" });
    for (const [o, n] of [["antigravity", 3], ["claude", 2], ["codex", 2]]) for (let i = 0; i < n; i++) {
      st.importThread({ title: `${o} import ${i + 1}`, importedFrom: o, importedKey: `demo:${o}:${i}`, messages: [{ role: "user", text: "hi", at: 1_700_000_000_000 + i }] });
    }
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: W, height: H });
    await page.openThread(demo.threadId);
    await page.waitFor(`document.querySelectorAll("#threadList li.thread-group").length >= 4 && !!window.__hmd.densities().charts`, 10000);
    await sleep(500);
  });
  after(async () => { await page?.close(); await demo?.close(); });

  const cards = () => ev(`[...document.querySelectorAll("#threadList > li.thread-group")].map((h) => {
    const hr = h.getBoundingClientRect(); const rows = [];
    for (let n = h.nextElementSibling; n && n.classList.contains("tg-item"); n = n.nextElementSibling) {
      const r = n.getBoundingClientRect(); const fr = getComputedStyle(n, "::before");
      rows.push({ l: r.left, r: r.right, w: r.width, t: r.top, frameL: parseFloat(fr.left), frameR: parseFloat(fr.right), last: n.classList.contains("tg-last"), proj: n.classList.contains("proj-group") });
    }
    const b = h.querySelector("[data-origin]");
    return { origin: b.dataset.origin, expanded: b.getAttribute("aria-expanded") === "true", open: h.classList.contains("tg-open"), l: hr.left, r: hr.right, w: hr.width, b: hr.bottom, radius: parseFloat(getComputedStyle(h).borderTopLeftRadius), list: document.getElementById("threadList").clientWidth, rows };
  })`);

  test("sidebar: each group is one full-width rounded card whose (narrower, inset) chats sit INSIDE it", async () => {
    const gs = await cards();
    assert.deepEqual(gs.map((g) => g.origin).sort(), ["antigravity", "claude", "codex", "hivemind"]);
    for (const g of gs) {
      assert.ok(g.expanded && g.open, `${g.origin} expanded`);
      assert.ok(g.radius >= 10, `${g.origin} rounded pill (${g.radius})`);
      assert.ok(Math.abs(g.w - g.list) <= 1, `${g.origin} header spans the full sidebar width (${g.w} vs ${g.list})`);
      assert.ok(g.rows.length > 0, `${g.origin} has rows inside`);
      for (const r of g.rows) {
        assert.ok(g.w >= r.w + 10, `${g.origin}: header (${g.w}) wider than its chat row (${r.w})`);
        assert.ok(r.l > g.l && r.r < g.r, `${g.origin}: row inset inside the card`);
        assert.ok(r.t >= g.b - 0.5, `${g.origin}: rows sit below the header`);
        assert.ok(Math.abs(r.l + r.frameL - g.l) <= 1 && Math.abs(r.r - r.frameR - g.r) <= 1, `${g.origin}: card frame lines up with the header edges`);
      }
      assert.equal(g.rows.filter((r) => r.last).length, 1, `${g.origin}: one closing row`);
      assert.ok(g.rows[g.rows.length - 1].last);
    }
    assert.ok(gs.find((g) => g.origin === "hivemind").rows.some((r) => r.proj), "project folder rows live inside the Hivemind card");
    assert.ok(await ev(`!!document.querySelector("#threadList li.tg-item.on[data-id]")`), "active thread highlight kept");
  });

  test("sidebar: click + keyboard fold / unfold keep the card whole (collapsed = a clean full-width pill)", async () => {
    const sel = `#threadList button[data-origin="claude"]`;
    const c = await ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    const n0 = (await cards()).find((x) => x.origin === "claude").rows.length;
    assert.ok(n0 >= 2);
    await page.click(c.x, c.y);
    await page.waitFor(`document.querySelector('${sel}').getAttribute("aria-expanded") === "false"`);
    let g = (await cards()).find((x) => x.origin === "claude");
    assert.equal(g.open, false); assert.equal(g.rows.length, 0); assert.ok(Math.abs(g.w - g.list) <= 1);
    assert.equal(await ev(`getComputedStyle(document.querySelector('${sel}').closest("li")).borderBottomLeftRadius`), "12px", "folded: fully rounded pill");
    await ev(`document.querySelector('${sel}').focus(); true`);
    for (const type of ["keyDown", "keyUp"]) await page.S("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
    await page.waitFor(`document.querySelector('${sel}').getAttribute("aria-expanded") === "true"`);
    g = (await cards()).find((x) => x.origin === "claude");
    assert.ok(g.open && g.rows.length === n0, "keyboard Enter re-opens it");
    assert.equal(await ev(`document.querySelectorAll("#threadList li.tg-item.tg-anim").length`), n0, "only the opening group's rows slide in");
    assert.deepEqual(page.errors, []);
  });

  const panes = () => ev(`(() => { const o = {}; for (const id of ["charts", "models", "protocol", "bees"]) {
    const el = document.querySelector('.dpanel[data-panel="' + id + '"]'); const body = el.parentElement; const pane = body.closest(".dock-pane"); const pr = pane.getBoundingClientRect();
    const kids = [...pane.querySelectorAll("*")].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden" && !e.closest(".bz-sec[data-sec=finished] .bz-grid, .bz-sec[data-sec=finished] .bz-more, .bz-sec[data-sec=finished] .bz-tally, .bz-sec[data-sec=finished] .bz-filter, .u-tip"));
    const out = kids.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.top < pr.top - 0.5 || r.bottom > pr.bottom + 0.5 || r.left < pr.left - 0.5 || r.right > pr.right + 0.5); }).map((e) => e.className || e.tagName);
    const pcs = getComputedStyle(pane); const mY = (parseFloat(pcs.marginTop) || 0) + (parseFloat(pcs.marginBottom) || 0); // v1.3.12 module box margin: the floor sizes the dock cell
    o[id] = { h: Math.round(pr.height + mY), density: el.dataset.density, sh: body.scrollHeight, ch: body.clientHeight, sw: body.scrollWidth, cw: body.clientWidth, out: out.slice(0, 5) };
  } return o; })()`);

  test("default 1440 x 900 right dock: zero inner scrollbars on Live Usage, Model Controls and Protocol & Wave", async () => {
    const p = await panes();
    for (const id of ["charts", "models", "protocol", "bees"]) {
      assert.ok(p[id].sh <= p[id].ch + 1, `${id}: no vertical scrollbar (${p[id].sh} > ${p[id].ch})`);
      assert.ok(p[id].sw <= p[id].cw + 1, `${id}: no horizontal scrollbar`);
      assert.deepEqual(p[id].out, [], `${id}: nothing clipped by the pane`);
    }
    assert.notEqual(p.charts.density, "ultrathin", "Live Usage shows both bar charts (not collapsed to ultrathin) at the default size");
    assert.notEqual(p.protocol.density, "ultrathin", "Protocol shows the toolbar + wave card (not collapsed to ultrathin)");
    // v1.3.12 docked module chrome fits 5 stacked panels into 900 px by folding Model Controls to ultrathin instead of overflowing
    assert.ok(["normal", "compact", "ultrathin"].includes(p.models.density), `models valid density (${p.models.density})`);
    assert.ok(["normal", "compact", "ultrathin"].includes(p.bees.density), `bees valid density (${p.bees.density})`);
    // Bees: only the Finished archive scrolls, inside itself
    const fin = await ev(`(() => { const s = document.querySelector('#bees .bz-sec[data-sec="finished"]'); return { o: getComputedStyle(s).overflowY, scrolls: s.scrollHeight > s.clientHeight, h: s.clientHeight }; })()`);
    assert.equal(fin.o, "auto"); assert.ok(fin.h >= 56, `the archive shows a row of cards (${fin.h})`);
    if (PROOF_DIR) { await page.hoverAt(560, 640); await sleep(450); await page.screenshot(path.join(PROOF_DIR, "v1230_sidebar_dock_normal_proof.png")); }
  });

  // drag the line between right-dock panes `i - 1` and `i` (1-based splitter index) by dy px with real mouse input
  const splitAt = (i) => ev(`(() => { const col = document.querySelector('#dock .dock-pane[data-active="charts"]').closest(".dock-split.col");
    const sp = [...col.children].find((c) => c.classList.contains("dock-splitter") && c.dataset.index === "${i}"); const r = sp.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: r.top + r.height / 2 }; })()`);
  async function dragSplit(i, dy) {
    const { x, y } = await splitAt(i);
    await page.hoverAt(x, y); await page.mouse("mousePressed", x, y);
    const steps = 12;
    for (let k = 1; k <= steps; k++) { await page.mouse("mouseMoved", x, y + (dy * k) / steps); await sleep(16); }
    await page.mouse("mouseReleased", x, y + dy, { buttons: 0 });
    await sleep(350); // commit + re-render + the density frame
    await ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
  }
  const fits = (p, id) => { assert.ok(p[id].sh <= p[id].ch + 1, `${id} no scrollbar (${p[id].sh}/${p[id].ch})`); assert.deepEqual(p[id].out, [], `${id} nothing clipped`); };

  test("dragging Model Controls / Protocol / Bees short: each becomes an ultrathin strip and stops at its floor", async () => {
    let p = await panes();
    const slack = ["models", "protocol", "bees"].reduce((a, id) => a + p[id].h - DENSITY_FLOOR_PX[id], 0);
    await dragSplit(1, slack + 14); // push-through: models, protocol and bees all shrink to their minimums (+14 px past)
    p = await panes();
    for (const id of ["models", "protocol", "bees"]) {
      assert.equal(p[id].density, "ultrathin", `${id} ultrathin`);
      assert.ok(Math.abs(p[id].h - DENSITY_FLOOR_PX[id]) <= 1, `${id} stopped at its ${DENSITY_FLOOR_PX[id]} px floor (${p[id].h})`);
      fits(p, id);
    }
    assert.equal(p.charts.density, "normal"); fits(p, "charts");
    // pushing again past the floors does not shrink anything further
    await dragSplit(2, 18);
    const q = await panes();
    for (const id of ["models", "protocol", "bees"]) assert.ok(Math.abs(q[id].h - p[id].h) <= 1, `${id} refuses to shrink below its floor`);
    const strip = await ev(`(() => { const s = document.querySelector("#bees .bz-strip"); const r = s.getBoundingClientRect(); return { vis: getComputedStyle(s).display, t: s.textContent, h: r.height, w: s.scrollWidth <= s.clientWidth + 1 }; })()`);
    assert.equal(strip.vis, "flex"); assert.match(strip.t, /Queen Standby\s*·\s*0 Queued\s*·\s*0 Buzzing\s*·\s*\d+ Done/); assert.ok(strip.w, "strip text unclipped");
    const chips = await ev(`(() => { const box = document.querySelector('.dpanel[data-panel="models"]').parentElement.getBoundingClientRect(); return [...document.querySelectorAll("#models .mcard")].map((c) => { const r = c.getBoundingClientRect(); return { h: Math.round(r.height), inside: r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5, prio: !!c.querySelector(".prio") && c.querySelector(".prio").getBoundingClientRect().width >= 10 && !!c.querySelector(".prio").dataset.tip, tip: !!c.dataset.tip, name: c.querySelector(".mc-short").scrollWidth <= c.querySelector(".mc-short").clientWidth + 1 || c.querySelector(".mc-short").clientWidth >= 24 }; }); })()`);
    assert.ok(chips.length >= 5);
    for (const c of chips) { assert.equal(c.h, 22, "single-line chip"); assert.ok(c.inside, "chip unclipped"); assert.ok(c.prio && c.tip, "BURN / NORMAL / SAVE dot + tooltips kept"); assert.ok(c.name, "the short name stays readable"); }
    // the chip's priority dot still cycles BURN -> NORMAL -> SAVE with a plain click
    const dot = await ev(`(() => { const b = document.querySelector("#models .mcard .prio"); const r = b.getBoundingClientRect(); return { id: b.dataset.prio, cls: b.className, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await page.click(dot.x, dot.y);
    await page.waitFor(`document.querySelector('#models .prio[data-prio="${dot.id}"]').className !== ${JSON.stringify(dot.cls)}`, 5000);
    await page.hoverAt(560, 640);
    const proto = await ev(`(() => { const ps = [...document.querySelectorAll('.dpanel[data-panel="protocol"] .proto-row > .btn, .dpanel[data-panel="protocol"] .seg button, #wtPill, #waveBox')].map((e) => e.getBoundingClientRect()); return { rows: new Set(ps.map((r) => Math.round(r.top + r.height / 2))).size, n: ps.length }; })()`);
    assert.equal(proto.rows, 1, "Protocol: ONE toolbar row (buttons + inline wave badge)"); assert.equal(proto.n, 7);
  });

  test("dragging Live Usage short: it folds to its header strip of live % pills (5 pills + Minimal toggle, unclipped)", async () => {
    let p = await panes();
    await dragSplit(3, -(p.charts.h - DENSITY_FLOOR_PX.charts + 14)); // protocol + models are at their floors: charts gives way
    p = await panes();
    assert.equal(p.charts.density, "ultrathin");
    assert.ok(Math.abs(p.charts.h - DENSITY_FLOOR_PX.charts) <= 1, `Live Usage stopped at its ${DENSITY_FLOOR_PX.charts} px floor (${p.charts.h})`);
    for (const id of ["charts", "models", "protocol", "bees"]) fits(p, id);
    assert.equal(p.models.density, "ultrathin"); assert.equal(p.protocol.density, "ultrathin");
    assert.notEqual(p.bees.density, "ultrathin", "Bees took the room");
    const pills = await ev(`(() => { const pr = document.querySelector('#dock .dock-pane[data-active="charts"]').getBoundingClientRect(); return [...document.querySelectorAll("#uHead .u-chip, #uHead .u-toggle")].map((c) => { const r = c.getBoundingClientRect(); return r.width > 0 && r.left >= pr.left && r.right <= pr.right + 0.5 && r.top >= pr.top && r.bottom <= pr.bottom; }); })()`);
    assert.equal(pills.length, 6); assert.ok(pills.every(Boolean), "every pill visible inside the strip");
    if (PROOF_DIR) { await page.hoverAt(560, 640); await sleep(450); await page.screenshot(path.join(PROOF_DIR, "v1230_dock_ultrathin_proof.png")); }
    assert.deepEqual(page.errors, []);
  });

  // zero-gap pixel sweep: each panel's pane is pinned to an exact height and walked DOWN from roomy to its floor in
  // 4 px steps (then back up). At EVERY step, after the density frame: body scrollHeight <= clientHeight + 1, the body
  // is overflow-y: hidden (a scrollbar can never paint), no scrollbar gutter, and the pane is never below its floor.
  const pinPane = (id, h) => ev(`(() => { const pane = document.querySelector('.dpanel[data-panel="${id}"]').closest(".dock-pane");
    let cell = pane; while (cell.parentElement && !cell.parentElement.classList.contains("dock-split")) cell = cell.parentElement;
    cell.style.flex = "0 0 ${h}px"; cell.style.minHeight = "0"; return true; })()`);
  const frames = (n = 3) => ev(`new Promise((r) => { let k = ${n}; const f = () => (--k > 0 ? requestAnimationFrame(f) : r(true)); requestAnimationFrame(f); })`);
  const probe = (id) => ev(`(() => { const el = document.querySelector('.dpanel[data-panel="${id}"]'); const body = el.parentElement; const pane = body.closest(".dock-pane"); const cs = getComputedStyle(body);
    const pcs = getComputedStyle(pane); const mY = (parseFloat(pcs.marginTop) || 0) + (parseFloat(pcs.marginBottom) || 0); // v1.3.12 module box margin
    return { h: Math.round(pane.getBoundingClientRect().height + mY), density: el.dataset.density, sh: body.scrollHeight, ch: body.clientHeight, oy: cs.overflowY, gutter: body.offsetWidth - body.clientWidth - (parseFloat(cs.borderLeftWidth) || 0) - (parseFloat(cs.borderRightWidth) || 0), ddScroll: el.hasAttribute("data-dd-scroll") }; })()`);

  test("pixel sweep (4 px steps, normal -> floor -> back): LIVE USAGE / MODEL CONTROLS / PROTOCOL & WAVE never overflow or show a scrollbar", async () => {
    await page.hoverAt(560, 640);
    const seen = {};
    for (const id of ["charts", "models", "protocol"]) {
      const floor = DENSITY_FLOOR_PX[id];
      const top = { charts: 340, models: 300, protocol: 180 }[id]; // roomy = normal + the v1.3.12 module chrome + UP_HYST_PX
      const heights = [];
      for (let h = top; h > floor; h -= 4) heights.push(h);
      heights.push(floor);
      for (let h = floor + 2; h <= top; h += 4) heights.push(h); // and back up (hysteresis path)
      seen[id] = new Set();
      for (const h of heights) {
        await pinPane(id, h); await frames(3);
        const p = await probe(id);
        const at = `${id} @ ${h}px (${p.density})`;
        assert.ok(p.sh <= p.ch + 1, `${at}: scrollHeight ${p.sh} > clientHeight ${p.ch}`);
        assert.equal(p.oy, "hidden", `${at}: the body can never paint a scrollbar`);
        assert.ok(Math.abs(p.gutter) <= 0.5, `${at}: no scrollbar gutter (${p.gutter})`);
        assert.equal(p.ddScroll, false, `${at}: the tightest level fits`);
        assert.ok(p.h >= floor - 1, `${at}: pane ${p.h} px is not below its ${floor} px floor`);
        seen[id].add(p.density);
      }
      assert.deepEqual([...seen[id]].sort(), ["compact", "normal", "ultrathin"], `${id} stepped through every density`);
      const back = await probe(id); assert.equal(back.density, "normal", `${id} returns to normal once roomy again`);
    }
    assert.deepEqual(page.errors, []);
  });
});
