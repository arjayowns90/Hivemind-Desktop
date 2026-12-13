// v1.2.18 polish: (1) the merged "Projects & Threads" sidebar never lets text bleed past a pill border at any width and
// turns into a centered ultra-thin icon rail <= 84 px; (2) Annotate temporarily shrinks the left sidebar to that icon
// rail and the right dashboard to a slim strip, grows the Side Panel, and puts everything back on Done / × without
// ever writing the temporary sizes into the saved layout.
//  - static wiring: tg-chev / tg-lbl / sd-lbl markup + tooltips, the "sb" size container and its 150 / 84 px queries,
//    the 52 px sidebar drag minimum, dock.setTemporaryRootSizes / restoreTemporarySizes, side panel hooks
//  - real headless Chrome: zero overflow at ~110 px, centered unclipped icons at ~56 px, Annotate shrink + restore via
//    × and via Done, saved layout (server + localStorage) untouched, profile switch drops the temporary sizes
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as F from "../web/flex_tree.js";
import { SP_MIN, SP_MAX_FRAC } from "../web/side_preview.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP = read("web", "app.js"); const CSS = read("web", "styles.css"); const DOCK = read("web", "flex_dock.js"); const SP = read("web", "side_preview.js");

// ====================================================================================== static
describe("v1.2.18 sidebar narrow / icon-rail markup + CSS", () => {
  test("group pills: chevron, badge and label are separate spans with a full-name tooltip; divider label wrapped", () => {
    assert.match(APP, /<button data-origin="hivemind" aria-expanded="\$\{!folded\}" data-tip="Hivemind \(\$\{model\.nativeCount\}\)"><span class="tg-chev" aria-hidden="true">/);
    assert.match(APP, /<span class="tg-lbl">Hivemind \(\$\{model\.nativeCount\}\)<\/span><\/button>/);
    assert.match(APP, /<button data-origin="\$\{esc\(origin\)\}" aria-expanded="\$\{!folded\}" data-tip="\$\{esc\(label\)\} \(\$\{items\.length\}\)"><span class="tg-chev"/);
    assert.match(APP, /<span class="tg-lbl">\$\{esc\(label\)\} \(\$\{items\.length\}\)<\/span><\/button>/);
    assert.match(APP, /<li class="sidebar-divider" role="separator" aria-label="Imported chats" data-tip="Imported chats"><span class="sd-lbl">Imported chats<\/span><\/li>/);
    assert.match(APP, /data-tip="\$\{esc\(p\.name\)\} \(\$\{threads\.length\} chat/, "project rows: name + chat count tooltip");
    assert.match(APP, /<span class="thr-ico" aria-hidden="true"><\/span>/, "thread rows carry the icon-rail dot");
    assert.match(APP, /\$\("#gitInd"\)\.dataset\.tip = /, "git footer tooltip names the branch");
  });
  test("CSS: a named 'sb' size container, clipped pills, the 150 px and 84 px container queries (vertical panes only)", () => {
    assert.match(CSS, /\.dpanel\[data-panel="threads"\] \{ container-type: inline-size; container-name: sb;/);
    assert.match(CSS, /\.thread-group button, \.thread-archived-toggle button \{ display: flex; align-items: center; gap: 6px; width: 100%; max-width: 100%; min-width: 0; overflow: hidden; \}/);
    assert.match(CSS, /\.tg-lbl \{ flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; \}/);
    const q150 = CSS.slice(CSS.indexOf("@container sb (max-width: 150px)"), CSS.indexOf("@container sb (max-width: 84px)"));
    const q84 = CSS.slice(CSS.indexOf("@container sb (max-width: 84px)"), CSS.indexOf("/* the pane holding Projects & Threads is a size container"));
    assert.ok(q150.length > 100 && q84.length > 100);
    assert.match(q150, /#threadTop \.sb-new \.lbl \{ display: none; \}/); assert.match(q150, /#addThread \{ padding: 0; width: 28px; flex: 1 1 0;/);
    assert.match(q84, /#threadTop \{ flex-direction: column; align-items: center; gap: 5px; \}/);
    assert.match(q84, /\.thread-group button \.tg-lbl \{ display: none; \}/);
    assert.match(q84, /#gitText \{ display: none; \}/);
    for (const q of [q150, q84]) assert.ok(q.split("\n").filter((l) => l.includes("{") && !l.startsWith("@")).every((l) => l.includes('.dock-pane:not([data-orient="horizontal"])')), "horizontal strips untouched");
  });
  test("the left sidebar (Threads + Metrics) drags down to a 52 px icon rail", () => {
    assert.equal(F.SIDEBAR_MIN_PX, 52); assert.equal(F.DEFAULT_MIN_SIZES.threads.w, 52); assert.equal(F.DEFAULT_MIN_SIZES.metrics.w, 52);
    assert.equal(F.minAlong(F.builtinTree("Minimalist Gen 1").children[0], "w"), 52);
    assert.equal(F.DEFAULT_MIN_SIZES.chat.w, 150, "other panes keep their minimums");
  });
});

describe("v1.2.18 Annotate focus layout wiring", () => {
  test("dock: temporary root sizes live in the DOM only (never committed), survive re-renders, end on manual root drags", () => {
    assert.match(DOCK, /setTemporaryRootSizes\(widths\) \{/); assert.match(DOCK, /restoreTemporarySizes\(\) \{/);
    assert.match(DOCK, /root\.appendChild\(build\(tree, \[\], restore\)\);\n    applyTemp\(\);/);
    assert.match(DOCK, /\(getLayout\(\)\?\.active \?\? null\) !== temp\.profile/, "a profile switch drops them");
    assert.match(DOCK, /if \(temp && \(op\.kind === "resize" \|\| op\.kind === "sizes"\) && Array\.isArray\(op\.path\) && !op\.path\.length\) forgetTemp\(\{ restore: false \}\);/);
    const fns = DOCK.slice(DOCK.indexOf("let temp = null;"), DOCK.indexOf("function render()"));
    assert.doesNotMatch(fns, /commit\(/, "never commits");
  });
  test("side panel reports annotate on / off once; app snapshots ONCE and restores sizes + --sp-w", () => {
    assert.equal(SP_MIN, 260); assert.equal(SP_MAX_FRAC, 0.72);
    assert.match(SP, /function setAnnoMode\(on\) \{\n    if \(annoMode === Boolean\(on\)\) return;/);
    assert.match(APP, /onAnnotateMode: \(on\) => \(on \? enterAnnotateLayout\(\) : exitAnnotateLayout\(\)\)/);
    assert.match(APP, /if \(!annoLayout\) annoLayout = \{ rootSizes: dock\.rootSizes\(\), spWidth: sidePreview\.width \};/);
    assert.match(APP, /sidePreview\.setTemporaryWidth\(Math\.round\(chatW \* ANNO_SP_FRAC\)\)/);
    assert.match(APP, /requestAnimationFrame\(\(\) => sidePreview\.refit\(\)\)/);
    assert.match(read("package.json"), /tests\/v1218_sidebar_annotate_layout\.test\.mjs/);
  });
});

// ====================================================================================== real headless Chrome
function makePng(w, h) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([70, 90 + Math.round((x / w) * 60), 120, 255], y * (w * 4 + 1) + 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const BROWSER = findBrowser();
describe("v1.2.18 real headless Chrome: narrow sidebar, icon rail, Annotate focus layout", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let tid;
  const W = 1440; const H = 900; const FILE = "focus_0123456789.png";
  const LB = `document.getElementById("lightbox")`;
  const center = (sel) => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const clickSel = async (sel) => { await page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 4000); const c = await center(sel); await page.click(c.x, c.y); };
  // widths of the root columns holding Threads / Charts, the Side Panel and its --sp-w
  const sizes = () => page.evaluate(`(() => { const cellOf = (p) => document.querySelector('#dock .dock-pane[data-active="' + p + '"]')?.closest("#dock > .dock-split > .dock-cell");
    const w = (el) => el ? Math.round(el.getBoundingClientRect().width) : null; const sp = document.getElementById("sidePreview");
    return { left: w(cellOf("threads")), right: w(cellOf("charts")), chat: w(document.getElementById("view-chat")), sp: sp.hidden ? 0 : w(sp), spVar: document.getElementById("view-chat").style.getPropertyValue("--sp-w").trim(), temp: window.__hmd.dock.hasTemporarySizes }; })()`);
  const lsSnap = () => page.evaluate(`JSON.stringify(Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)])))`);
  const setLeft = (px) => page.evaluate(`(() => { const ok = window.__hmd.dock.setTemporaryRootSizes(window.__hmd.dock.rootPanels().map((p) => p && p.includes("threads") ? ${px} : null)); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(ok)))); })()`);
  const restore = () => page.evaluate(`(() => { window.__hmd.dock.restoreTemporarySizes(); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))); })()`);

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "beta-lib"] }, serverOptions: { requireAuth: true } });
    fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(demo.dataDir, "attachments", FILE), makePng(480, 300));
    const st = demo.app.store;
    for (const w of st.state.workers) if (["working", "queued", "starting"].includes(w.status)) st.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    st.addThread({ title: "A loose chat with a really quite long title that must ellipsize" });
    st.importThread({ title: "Antigravity import", importedFrom: "antigravity", importedKey: "demo:ag:1", messages: [{ role: "user", text: "hi", at: 1_700_000_000_000 }] });
    tid = st.addThread({ projectId: demo.projectId, title: "Annotate focus demo" }).id;
    st.addMessage(tid, { role: "user", text: "look at this", meta: { attachments: [{ name: "focus.png", url: `/api/attachments/${FILE}` }] } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: W, height: H });
    await page.openThread(tid);
    await page.waitFor(`document.querySelectorAll("#threadList li.thread-group").length >= 3 && document.querySelectorAll("#threadList li.proj-group").length === 2`);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("~110 px sidebar: every pill label ellipsizes INSIDE its border; rows, divider and + stay inside the panel", async () => {
    assert.equal(await setLeft(110), true);
    const s = await page.evaluate(`(() => { const R = (el) => el.getBoundingClientRect(); const panel = R(document.querySelector('.dpanel[data-panel="threads"]'));
      const groups = [...document.querySelectorAll("#threadList .thread-group button")].map((b) => { const r = R(b), l = R(b.querySelector(".tg-lbl")), c = R(b.querySelector(".cli-badge")), v = R(b.querySelector(".tg-chev"));
        return { tip: b.dataset.tip, bl: r.left, br: r.right, ll: l.left, lr: l.right, lw: l.width, cr: c.right, vr: v.right, clip: getComputedStyle(b.querySelector(".tg-lbl")).textOverflow, ov: getComputedStyle(b).overflow }; });
      const rows = [...document.querySelectorAll("#threadList > li")].map((li) => ({ cls: li.className, r: R(li).right, l: R(li).left }));
      const div = document.querySelector("#threadList li.sidebar-divider"); const sd = R(div.querySelector(".sd-lbl"));
      const add = document.getElementById("addThread"), pl = R(add.querySelector(".pl")), ar = R(add);
      const top = [...document.querySelectorAll("#threadTop > button")].map((b) => R(b));
      return { panel: { l: panel.left, r: panel.right, w: panel.width }, groups, rows, sd: { l: sd.left, r: sd.right }, divR: R(div).right,
        addLbl: getComputedStyle(add.querySelector(".lbl")).display, plC: pl.left + pl.width / 2, addC: ar.left + ar.width / 2, top: top.map((r) => [r.left, r.right]) }; })()`);
    assert.ok(s.panel.w <= 150 && s.panel.w >= 80, `panel ${s.panel.w}`);
    assert.ok(s.groups.length >= 4, "Hivemind + 3 CLI groups");
    for (const g of s.groups) {
      assert.match(g.tip, /^(Hivemind|Antigravity|Claude Code|GPT \/ Codex) \(\d+\)$/, g.tip);
      assert.ok(g.lr <= g.br + 0.5 && g.ll >= g.bl - 0.5, `${g.tip}: label ${g.ll}-${g.lr} inside pill ${g.bl}-${g.br}`);
      assert.ok(g.cr <= g.br && g.vr <= g.br, `${g.tip}: chevron + badge inside`);
      assert.ok(g.br <= s.panel.r + 0.5, `${g.tip}: pill inside the panel`);
      assert.equal(g.clip, "ellipsis"); assert.equal(g.ov, "hidden");
    }
    for (const r of s.rows) assert.ok(r.r <= s.panel.r + 0.5 && r.l >= s.panel.l - 0.5, `${r.cls} row inside the panel`);
    assert.ok(s.sd.r <= s.divR + 0.5, "IMPORTED CHATS label clipped inside the divider");
    assert.equal(s.addLbl, "none", "'New chat' label hidden, just the +");
    assert.ok(Math.abs(s.plC - s.addC) <= 1.5, `+ centered (${s.plC} vs ${s.addC})`);
    for (const [l, r] of s.top) assert.ok(l >= s.panel.l - 0.5 && r <= s.panel.r + 0.5, "top buttons inside");
    assert.deepEqual(page.errors, []);
  });

  test("~56 px sidebar: a centered icon rail - badges, folders, dots, stacked top buttons, zero clipping", async () => {
    assert.equal(await setLeft(56), true);
    const s = await page.evaluate(`(() => { const R = (el) => el.getBoundingClientRect(); const pEl = document.querySelector('.dpanel[data-panel="threads"]'); const panel = R(pEl); const cx = panel.left + panel.width / 2;
      const vis = (el) => el && getComputedStyle(el).display !== "none" && R(el).width > 0;
      const box = (el) => { const r = R(el); return { l: r.left, r: r.right, t: r.top, b: r.bottom, c: r.left + r.width / 2, w: r.width }; };
      const groups = [...document.querySelectorAll("#threadList .thread-group button")].map((b) => ({ tip: b.dataset.tip, chev: vis(b.querySelector(".tg-chev")), lbl: vis(b.querySelector(".tg-lbl")), badge: vis(b.querySelector(".cli-badge")) ? box(b.querySelector(".cli-badge")) : null, btn: box(b) }));
      const folders = [...document.querySelectorAll("#threadList li.proj-group")].map((li) => ({ tip: li.dataset.tip, ico: vis(li.querySelector(".fold-ico")) ? box(li.querySelector(".fold-ico")) : null, t: vis(li.querySelector(".li-t")), row: box(li) }));
      const threads = [...document.querySelectorAll("#threadList li[data-id]")].map((li) => ({ dot: vis(li.querySelector(".thr-ico")) ? box(li.querySelector(".thr-ico")) : null, t: vis(li.querySelector(".li-t")), fb: vis(li.querySelector(".thr-folder-btn")), row: box(li), tip: li.dataset.tip }));
      const top = [...document.querySelectorAll("#threadTop > button")].map(box);
      const div = document.querySelector("#threadList li.sidebar-divider");
      return { panel: { l: panel.left, r: panel.right, w: panel.width, cx }, cq: pEl.scrollWidth <= pEl.clientWidth, groups, folders, threads, top,
        div: { lbl: vis(div.querySelector(".sd-lbl")), b: box(div) }, gitText: vis(document.getElementById("gitText")), git: box(document.querySelector("#gitInd svg")), gitInd: box(document.getElementById("gitInd")), list: document.getElementById("threadList").scrollWidth <= document.getElementById("threadList").clientWidth }; })()`);
    assert.ok(s.panel.w <= 84, `icon-rail container ${s.panel.w}`);
    const inside = (b, what) => assert.ok(b.l >= s.panel.l - 0.5 && b.r <= s.panel.r + 0.5, `${what} inside the rail (${b.l}-${b.r} vs ${s.panel.l}-${s.panel.r})`);
    const centered = (b, what) => assert.ok(Math.abs(b.c - s.panel.cx) <= 1.5, `${what} centered (${b.c} vs ${s.panel.cx})`);
    assert.ok(s.groups.length >= 4);
    for (const g of s.groups) {
      assert.equal(g.chev, false, `${g.tip}: chevron hidden`); assert.equal(g.lbl, false, `${g.tip}: label hidden`);
      assert.ok(g.badge && g.badge.w >= 12, `${g.tip}: badge visible`); inside(g.badge, `${g.tip} badge`); centered(g.badge, `${g.tip} badge`); inside(g.btn, `${g.tip} pill`);
    }
    assert.equal(s.folders.length, 2);
    for (const f of s.folders) { assert.ok(f.ico, "folder icon visible"); assert.equal(f.t, false, "name hidden"); inside(f.ico, "folder icon"); centered(f.ico, "folder icon"); inside(f.row, "folder pill"); assert.match(f.tip, /\(\d+ chats?\)/); }
    assert.ok(s.threads.length > 0);
    for (const t of s.threads) { assert.ok(t.dot, `${t.tip}: dot shown`); assert.equal(t.t, false); assert.equal(t.fb, false); inside(t.row, "thread pill"); centered(t.dot, "thread dot"); }
    assert.equal(s.div.lbl, false, "divider label hidden"); assert.ok(s.div.b.w <= 26, "thin divider bar"); centered(s.div.b, "divider bar");
    assert.ok(s.top.length === 3);
    for (let i = 0; i < s.top.length; i++) { inside(s.top[i], `top button ${i}`); centered(s.top[i], `top button ${i}`); if (i) assert.ok(s.top[i].t >= s.top[i - 1].b - 0.5, "stacked without overlap"); }
    assert.equal(s.gitText, false, "branch text hidden"); centered(s.git, "git icon"); inside(s.git, "git icon");
    assert.equal(s.list, true, "no horizontal overflow in the list"); assert.equal(s.cq, true, "no horizontal overflow in the panel");
    await restore();
    const back = await sizes(); assert.equal(back.temp, false); assert.ok(back.left > 150, `restored ${back.left}`);
    assert.deepEqual(page.errors, []);
  });

  const openAnnotate = async () => {
    await clickSel("#chatList img.att-img");
    await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth === 480`, 6000);
    await clickSel("#lightboxAnnotate");
    await page.waitFor(`${LB}.hidden && !!document.querySelector("#sidePreview .sp-draw") && document.querySelector("#sidePreview .sp-img").naturalWidth === 480`, 6000);
    await sleep(250);
  };
  const aligned = () => page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); const i = sp.querySelector(".sp-img").getBoundingClientRect(), c = sp.querySelector(".sp-draw").getBoundingClientRect(), s = sp.getBoundingClientRect();
    return { d: Math.max(Math.abs(i.left - c.left), Math.abs(i.top - c.top), Math.abs(i.width - c.width), Math.abs(i.height - c.height)), iw: i.width, inside: i.left >= s.left - 0.5 && i.right <= s.right + 0.5 }; })()`);
  const savedLayout = () => JSON.stringify(demo.app.store.state.settings?.layout ?? null);

  test("Annotate (lightbox): left -> icon rail, right -> slim strip, Side Panel grows; nothing saved; × restores exactly", async () => {
    const before0 = await sizes(); const ls0 = await lsSnap(); const lay0 = await page.evaluate(`JSON.stringify(window.__hmd.layout())`); const disk0 = savedLayout();
    assert.ok(before0.left > 150 && before0.right > 300 && before0.temp === false, JSON.stringify(before0));
    await openAnnotate();
    const s = await sizes();
    assert.ok(s.left <= 72 && s.left >= 52, `left icon rail ${s.left}`);
    assert.ok(s.right <= 170 && s.right >= 100, `right slim strip ${s.right}`);
    assert.ok(s.sp >= 500, `side panel ${s.sp}`); assert.ok(s.sp > before0.sp + 150, "significantly bigger");
    assert.ok(s.sp <= Math.round(s.chat * 0.72) + 1, "within SP_MAX_FRAC of the chat pane");
    assert.equal(s.temp, true);
    assert.ok(await page.evaluate(`getComputedStyle(document.querySelector("#threadList .thread-group button .tg-lbl")).display === "none" && getComputedStyle(document.querySelector("#threadList .thread-group button .cli-badge")).display !== "none"`), "the icon rail is showing");
    const a = await aligned(); assert.ok(a.d <= 1.5, `canvas aligned to the image (${a.d})`); assert.ok(a.inside && a.iw > 300, "image fills the bigger panel");
    await sleep(600); // past the 350 ms debounced layout save
    assert.equal(await page.evaluate(`JSON.stringify(window.__hmd.layout())`), lay0, "in-memory layout untouched");
    assert.equal(savedLayout(), disk0, "server-saved layout untouched");
    assert.equal(await lsSnap(), ls0, "localStorage untouched (incl. hmd_sp_w)");
    await clickSel('#sidePreview [data-sp="close"]');
    await page.waitFor(`document.getElementById("sidePreview").hidden`);
    await sleep(100);
    const r = await sizes();
    assert.equal(r.left, before0.left, "left restored"); assert.equal(r.right, before0.right, "right restored"); assert.equal(r.spVar, before0.spVar, "--sp-w restored"); assert.equal(r.temp, false);
    assert.equal(savedLayout(), disk0); assert.equal(await lsSnap(), ls0);
    assert.deepEqual(page.errors, []);
  });

  test("Annotate again, then Done: the same shrink, and Done puts the original widths back", async () => {
    const before0 = await sizes();
    await openAnnotate();
    const s = await sizes(); assert.ok(s.left <= 72 && s.right <= 170 && s.sp >= 500, JSON.stringify(s));
    await clickSel('#sidePreview [data-sp="annotate"]'); // "Done"
    await page.waitFor(`!document.querySelector("#sidePreview .sp-draw") && !document.getElementById("sidePreview").hidden`);
    await sleep(150);
    const r = await sizes();
    assert.equal(r.left, before0.left); assert.equal(r.right, before0.right); assert.equal(r.spVar, before0.spVar); assert.equal(r.temp, false);
    assert.equal((await aligned().catch(() => null)), null, "no drawing canvas after Done");
    // toggling Annotate ON inside the Side Panel enters the focus layout too
    await clickSel('#sidePreview [data-sp="annotate"]');
    await page.waitFor(`!!document.querySelector("#sidePreview .sp-draw")`); await sleep(150);
    assert.ok((await sizes()).left <= 72, "toggle ON inside the panel shrinks too");
    await clickSel('#sidePreview [data-sp="close"]'); await sleep(150);
    assert.equal((await sizes()).left, before0.left);
    assert.deepEqual(page.errors, []);
  });

  test("a layout profile switch while annotating drops the temporary sizes (the new profile is never stomped on)", async () => {
    const prof0 = await page.evaluate(`window.__hmd.layout().active`);
    await openAnnotate();
    assert.equal((await sizes()).temp, true);
    await page.evaluate(`window.__hmd.switchProfile("Coding Focus", { toastText: false }); true`);
    await page.waitFor(`window.__hmd.layout().active === "Coding Focus"`); await sleep(150);
    assert.equal((await sizes()).temp, false, "dropped on the switch");
    const tree = await page.evaluate(`JSON.stringify(window.__hmd.dock.rootSizes())`);
    await clickSel('#sidePreview [data-sp="close"]'); await sleep(150);
    assert.equal(await page.evaluate(`JSON.stringify(window.__hmd.dock.rootSizes())`), tree, "closing never rewrites the new profile");
    await page.evaluate(`window.__hmd.switchProfile(${JSON.stringify(prof0)}, { toastText: false }); true`);
    await page.waitFor(`window.__hmd.layout().active === ${JSON.stringify(prof0)}`);
    assert.deepEqual(page.errors, []);
  });
});
