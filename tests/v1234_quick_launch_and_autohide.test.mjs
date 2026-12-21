// v1.2.34 Quick Launch bar (store, API, click-only launching, Queen Bee suggestions, docking) and app-wide Auto-hide.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeQuickLaunch, upsertItem, removeItem, launchPlan, newestMatch, resolveItem, patternToRegExp, cleanQuickLaunchSuggestions, patchQuickLaunch, QL_MAX_PER_TURN } from "../server/quick_launch.mjs";
import { QUEEN_FORMAT, parseQueenOutput, Orchestrator } from "../server/orchestrator.mjs";
import { dockForPoint } from "../web/quick_launch.js";
import { readAutoHide, stayOpenReason, onEdgeStrip, edgeRevealPlan, BROWSER_EDGE_HOLD_MS } from "../web/auto_hide.js";
import { METRICS_MIN_H_PX, DEFAULT_MIN_SIZES, STAGE_PANELS, LAYOUT_VERSION } from "../web/flex_tree.js";
import { panelMenu } from "../web/menu_items.js";
import { normalizeItems } from "../web/context_menu.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-ql-"));
const EMPTY = normalizeQuickLaunch(null);
const touch = (f, at) => { fs.writeFileSync(f, "x"); fs.utimesSync(f, at, at); return f; };

describe("v1.2.34 unit: Quick Launch shortcuts", () => {
  test("defaults and damaged settings are safe", () => {
    assert.deepEqual(EMPTY, { dock: "chat-bottom", autoHide: false, items: [], dismissed: [] });
    const q = normalizeQuickLaunch({ dock: "moon", autoHide: "yes", items: [null, { target: "\\\\server\\share\\a.exe" }, { target: "javascript:alert(1)" }, { label: "Ok", target: "https://example.com" }] });
    assert.equal(q.dock, "chat-bottom"); assert.equal(q.autoHide, false); assert.deepEqual(q.items.map((i) => i.label), ["Ok"]);
  });
  test("latestKey updates one button in place; same target is never doubled", () => {
    const dir = os.tmpdir();
    let r = upsertItem(EMPTY, { label: "Build", target: path.join(dir, "v1.exe"), latestKey: "app" });
    r = upsertItem(r.state, { label: "Build", target: path.join(dir, "v2.exe"), latestKey: "APP" });
    assert.equal(r.updated, true); assert.equal(r.state.items.length, 1); assert.match(r.item.target, /v2\.exe$/);
    r = upsertItem(r.state, { target: "https://example.com/a" }); r = upsertItem(r.state, { label: "A", target: "https://example.com/a" });
    assert.equal(r.state.items.length, 2);
    assert.throws(() => patchQuickLaunch(EMPTY, { dock: "nowhere" }), /dock must be/);
  });
  test("a shortcut the user removed is not re-added by Queen Bee, but the user can add it again", () => {
    const it = { label: "Out", target: "https://example.com/out", latestKey: "k", addedBy: "queen" };
    const a = upsertItem(EMPTY, it); const b = removeItem(a.state, a.item.id);
    assert.equal(upsertItem(b, it).skipped, true);
    const c = upsertItem(b, { ...it, addedBy: "user" }); assert.equal(c.skipped, false); assert.deepEqual(c.state.dismissed, []);
  });
  test("latestPattern opens the newest matching file, now and after the next build", () => {
    const dir = tmp();
    try {
      touch(path.join(dir, "App_1_setup.exe"), 1000); touch(path.join(dir, "App_2_setup.exe"), 2000); touch(path.join(dir, "notes.txt"), 9000);
      const it = upsertItem(EMPTY, { target: dir, latestPattern: "App*_setup.exe" }).item;
      assert.equal(resolveItem(it).name, "App_2_setup.exe");
      touch(path.join(dir, "App_3_setup.exe"), 3000); assert.equal(newestMatch(dir, it.latestPattern).name, "App_3_setup.exe");
      assert.equal(resolveItem(it).kind, "program");
      assert.ok(!patternToRegExp("a.c").test("abc")); assert.ok(patternToRegExp("*********x").test("aaax"));
      assert.throws(() => upsertItem(EMPTY, { target: dir, latestPattern: "..\\*.exe" }), /file name/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("launchPlan: URL, folder, file, and a one-time confirmation for a program Queen Bee added", () => {
    const dir = tmp(); const exe = touch(path.join(dir, "tool.exe"), 1000);
    try {
      assert.equal(launchPlan({ target: "https://example.com/" }, { platform: "win32" }).command.file, "rundll32.exe");
      assert.equal(launchPlan({ target: dir }, { platform: "win32" }).command.file, "explorer.exe");
      assert.equal(launchPlan({ target: exe, addedBy: "user" }, { platform: "win32" }).kind, "program");
      assert.throws(() => launchPlan({ target: exe, addedBy: "queen" }), (e) => e.status === 428 && e.needsConfirm && e.resolved === exe);
      assert.equal(launchPlan({ target: exe, addedBy: "queen" }, { confirm: true, platform: "win32" }).kind, "program");
      assert.throws(() => launchPlan({ target: path.join(dir, "gone.exe") }), (e) => e.status === 404);
      const q = upsertItem(EMPTY, { target: exe, latestKey: "t", addedBy: "queen", approved: true }); assert.ok(!q.item.approved, "she cannot approve herself");
      q.state.items[0].approved = true;
      assert.ok(!upsertItem(q.state, { target: path.join(dir, "other.exe"), latestKey: "t", addedBy: "queen" }).item.approved, "a new program must be confirmed again");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("v1.2.34 unit: Queen Bee QUICK_LAUNCH suggestions", () => {
  const out = (json) => `REPLY_TO_USER:\nDone, the installer is ready.\n\nDISPATCH_PLAN:\n\`\`\`json\n[]\n\`\`\`\n\nQUICK_LAUNCH:\n\`\`\`json\n${json}\n\`\`\``;
  test("documented, parsed, capped and never part of the reply", () => {
    assert.match(QUEEN_FORMAT, /QUICK_LAUNCH:/); assert.match(QUEEN_FORMAT, /nothing is ever opened for the user/);
    const p = parseQueenOutput(out('[{"label":"Latest build","target":"https://example.com/x","latestKey":"b","addedBy":"user","approved":true}]'));
    assert.equal(p.reply, "Done, the installer is ready."); assert.deepEqual(p.dispatch, []);
    assert.equal(p.quickLaunch.length, 1); assert.equal(p.quickLaunch[0].addedBy, "queen"); assert.ok(!("approved" in p.quickLaunch[0]));
    assert.deepEqual(parseQueenOutput("REPLY_TO_USER:\nHi").quickLaunch, []);
    assert.equal(cleanQuickLaunchSuggestions(Array.from({ length: 9 }, (_, i) => ({ target: `https://example.com/${i}` }))).length, QL_MAX_PER_TURN);
  });
  test("offerQuickLaunch stores good ones, drops unsafe ones, opens nothing", () => {
    const added = []; const o = Object.create(Orchestrator.prototype);
    o.store = { addQuickLaunch: (it) => { if (/^\\\\/.test(it.target)) throw new Error("unsafe"); added.push(it); return { skipped: false }; } };
    assert.equal(o.offerQuickLaunch({ path: os.tmpdir() }, [{ target: "\\\\srv\\x" }, { target: "https://example.com" }]), 1); assert.equal(added.length, 1);
  });
});

describe("v1.2.34 unit: docking + auto-hide rules", () => {
  const app = { left: 0, top: 40, right: 1440, bottom: 900 }; const chat = { left: 200, top: 40, right: 860, bottom: 900 };
  test("drop point picks the right side", () => {
    assert.equal(dockForPoint(530, 860, app, chat), "chat-bottom"); assert.equal(dockForPoint(530, 90, app, chat), "chat-top");
    assert.equal(dockForPoint(215, 500, app, chat), "chat-left"); assert.equal(dockForPoint(850, 500, app, chat), "chat-right");
    assert.equal(dockForPoint(5, 500, app, chat), "app-left"); assert.equal(dockForPoint(1430, 500, app, chat), "app-right"); assert.equal(dockForPoint(1100, 890, app, chat), "app-bottom");
  });
  test("an overlay stays open while it is in use", () => {
    assert.equal(stayOpenReason({}), ""); assert.equal(stayOpenReason({ hovered: true }), "hover"); assert.equal(stayOpenReason({ typing: true }), "typing");
    assert.equal(stayOpenReason({ menuOpen: true }), "menu"); assert.equal(stayOpenReason({ dropdownOpen: true }), "dropdown"); assert.equal(stayOpenReason({ pressed: true }), "drag");
    assert.deepEqual(readAutoHide({ getItem: () => '["threads",5,"threads"]' }), ["threads"]); assert.deepEqual(readAutoHide({ getItem: () => "{" }), []);
  });
  test("a tucked edge reveals only from its own thin strip, never from the old divider-line footprint", () => {
    const left = { left: 0, top: 40, right: 8, bottom: 900 };
    assert.equal(onEdgeStrip({ x: 3, y: 300, rect: left, side: "left" }), true);
    assert.equal(onEdgeStrip({ x: 180, y: 300, rect: left, side: "left" }), false, "old divider footprint no longer reveals");
    assert.equal(onEdgeStrip({ x: 3, y: 20, rect: left, side: "left" }), false);
    const right = { left: 1432, top: 40, right: 1440, bottom: 900 };
    assert.equal(onEdgeStrip({ x: 1437, y: 300, rect: right, side: "right" }), true);
    assert.equal(onEdgeStrip({ x: 1200, y: 300, rect: right, side: "right" }), false);
    const bottom = { left: 0, top: 892, right: 1440, bottom: 900 };
    assert.equal(onEdgeStrip({ x: 500, y: 897, rect: bottom, side: "bottom" }), true);
    assert.equal(onEdgeStrip({ x: 500, y: 868, rect: bottom, side: "bottom" }), false);
  });
  test("edgeRevealPlan: instant on Chat, 0.2 s edge hold on Browser", () => {
    assert.deepEqual(edgeRevealPlan({ onStrip: true, browserActive: false }), { reveal: true, holdMs: 0 });
    assert.deepEqual(edgeRevealPlan({ onStrip: true, browserActive: true }), { reveal: true, holdMs: BROWSER_EDGE_HOLD_MS });
    assert.equal(BROWSER_EDGE_HOLD_MS, 200);
  });
  test("Sketchpad is a top-bar stage panel (layout v5) and System Metrics has a hard min height", () => {
    assert.ok(STAGE_PANELS.includes("sketch"));
    assert.ok(LAYOUT_VERSION >= 5, "layout v5+ (sketch stage panel)");
    assert.equal(METRICS_MIN_H_PX, 192);
    assert.equal(DEFAULT_MIN_SIZES.metrics.h, 192);
  });
  test("the panel menu shows Auto-hide (checked when on) only for panels at an edge", () => {
    const item = (state) => normalizeItems(panelMenu("threads", { autoHideState: () => state, toggleAutoHide: () => {} })).find((x) => x.label === "Auto-hide");
    assert.equal(item(true).checked, true); assert.equal(item(false).checked, false); assert.equal(item(null), undefined);
  });
});

describe("v1.2.34 API: /api/quick-launch", () => {
  let demo; const opened = []; let call;
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true, openLocal: async (c) => { opened.push(c); return { ok: true }; } } });
    call = async (method, p = "", body) => {
      const r = await fetch(`${demo.url}/api/quick-launch${p}`, { method, headers: { "x-hivemind-token": demo.app.accessToken, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, data: await r.json() };
    };
  });
  after(async () => { await demo?.close(); await rmDirRetry(demo?.dataDir); });
  test("add, update in place, dock, remove; nothing is opened by any of it", async () => {
    assert.equal((await fetch(`${demo.url}/api/quick-launch`)).status, 401);
    const a = await call("POST", "", { label: "Build", target: demo.projectDir, latestPattern: "*.zip", latestKey: "b", addedBy: "queen" });
    assert.equal(a.status, 201); assert.equal(a.data.item.addedBy, "queen"); assert.equal(a.data.items[0].kind, "missing");
    const b = await call("POST", "", { label: "Build", target: demo.projectDir, latestKey: "b", addedBy: "queen" });
    assert.equal(b.status, 200); assert.equal(b.data.items.length, 1); assert.equal(b.data.items[0].kind, "folder");
    assert.equal((await call("POST", "", { target: "\\\\server\\share" })).status, 400);
    assert.equal((await call("PATCH", "", { dock: "app-right", autoHide: true })).data.dock, "app-right");
    assert.equal((await call("GET")).data.autoHide, true); assert.equal(opened.length, 0);
    assert.equal((await call("DELETE", `/${b.data.item.id}`)).data.items.length, 0); assert.equal((await call("DELETE", "/ql_nope")).status, 404);
  });
  test("launch works only with an explicit click, and a Queen-added program asks first", async () => {
    const exe = path.join(demo.dataDir, "tool.exe"); fs.writeFileSync(exe, "x");
    const id = (await call("POST", "", { label: "Tool", target: exe, addedBy: "queen", approved: true })).data.item.id;
    assert.equal((await call("POST", `/${id}/launch`, {})).status, 428); assert.equal((await call("POST", `/${id}/launch`, { click: "true" })).status, 428);
    const ask = await call("POST", `/${id}/launch`, { click: true }); assert.equal(ask.status, 428); assert.equal(ask.data.needsConfirm, true); assert.equal(ask.data.resolved, exe);
    assert.equal(opened.length, 0, "still nothing opened");
    assert.equal((await call("POST", `/${id}/launch`, { click: true, confirm: true })).status, 200); assert.equal(opened.length, 1); assert.ok(opened[0].args.join(" ").includes(exe));
    assert.equal((await call("POST", `/${id}/launch`, { click: true })).status, 200, "confirmed once = remembered"); assert.equal(opened.length, 2);
  });
});

describe("v1.2.34 real headless Chrome: Quick Launch bar + Auto-hide", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; const opened = [];
  const rect = (sel) => page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom }; })()`);
  const CHAT = '#dock .dock-pane[data-active="chat"]';
  const rightClick = async (x, y) => {
    await page.hoverAt(x, y);
    for (const type of ["mousePressed", "mouseReleased"]) await page.S("Input.dispatchMouseEvent", { type, x, y, button: "right", buttons: type === "mousePressed" ? 2 : 0, clickCount: 1 });
    await sleep(150);
  };
  const escape = () => page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const menu = () => page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].map((b) => ({ t: b.textContent, on: b.classList.contains("checked") }))`);
  const pick = async (label) => {
    const c = await page.evaluate(`(() => { const b = [...document.querySelectorAll(".ctx-menu .ctx-item")].filter((x) => x.textContent.includes(${JSON.stringify(label)})).pop(); const r = b.getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; })()`);
    await page.click(...c); await sleep(400);
  };
  const units = () => page.evaluate(`window.__hmd.autoHide.units`);
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true, openLocal: async (c) => { opened.push(c); return { ok: true }; } } });
    demo.app.store.addQuickLaunch({ label: "Docs", target: "https://example.com/docs" });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`); await sleep(500);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("the bar spans the whole chat pane, right below it, and follows its width", async () => {
    const p = await rect(CHAT); const q = await rect("#quickLaunch"); const c = await rect("#composerWrap");
    assert.ok(Math.abs(q.l - p.l) < 1 && Math.abs(q.w - p.w) < 1 && Math.abs(q.b - p.b) < 1, JSON.stringify({ p, q })); assert.ok(c.b <= q.t + 1, "under the chat box, nothing covered");
    await page.viewport(1200, 800); await sleep(400);
    const p2 = await rect(CHAT); const q2 = await rect("#quickLaunch"); assert.ok(p2.w < p.w && Math.abs(q2.w - p2.w) < 1);
    await page.viewport(1440, 900); await sleep(300);
  });
  test("a Queen-added shortcut appears live with a small tag and opens nothing; only a real click opens", async () => {
    demo.app.store.addQuickLaunch({ label: "Release page", target: "https://example.com/rel", addedBy: "queen" });
    await page.waitFor(`document.querySelectorAll(".ql-item").length === 2`, 4000);
    assert.equal(await page.evaluate(`document.querySelector('.ql-item[data-by="queen"] .ql-tag').textContent`), "added by Queen"); assert.equal(opened.length, 0);
    await page.evaluate(`document.querySelector('.ql-item[data-by="queen"] .ql-open').click()`); await sleep(300); assert.equal(opened.length, 0, "a scripted click is ignored");
    const r = await rect('.ql-item[data-by="queen"] .ql-open'); await page.click(r.l + 12, r.t + r.h / 2); await sleep(400);
    assert.equal(opened.length, 1); assert.ok(opened[0].args.includes("https://example.com/rel"));
  });
  test("+ adds a shortcut through the form", async () => {
    const r = await rect(".ql-add"); await page.click(r.l + r.w / 2, r.t + r.h / 2); await page.waitFor(`!!document.querySelector(".ql-form")`, 3000);
    await page.evaluate(`(() => { const f = document.querySelector(".ql-form"); f.elements.namedItem("target").value = "https://example.com/three"; f.elements.namedItem("label").value = "Three"; f.requestSubmit(); return true; })()`);
    await page.waitFor(`document.querySelectorAll(".ql-item").length === 3 && document.getElementById("modalBack").hidden`, 4000);
  });
  test("right-click menu: add, remove, dock position, auto-hide; every dock position fits", async () => {
    const r = await rect(".ql-item"); await rightClick(r.l + 14, r.t + r.h / 2);
    const m = (await menu()).map((x) => x.t).join("|"); for (const t of ["Add shortcut", "Remove shortcut", "Dock position", "Auto-hide"]) assert.ok(m.includes(t), `${t} in ${m}`);
    await escape();
    for (const d of ["chat-top", "chat-left", "chat-right", "app-bottom", "app-top", "app-left", "app-right"]) {
      await page.evaluate(`window.__hmd.quickLaunch.setDock("${d}")`); await sleep(250);
      const q = await rect("#quickLaunch"); const host = await rect(d.startsWith("chat") ? CHAT : ".dock-wrap"); const root = await rect("#dock"); const s = d.split("-")[1];
      const k = { left: "l", right: "r", top: "t", bottom: "b" }[s]; assert.ok(Math.abs(q[k] - host[k]) < 1.5, `${d}: ${JSON.stringify({ q, host })}`);
      if (d.startsWith("app")) assert.ok(q.r <= root.l + 1 || q.l >= root.r - 1 || q.b <= root.t + 1 || q.t >= root.b - 1, `${d} covers nothing`);
    }
    assert.equal(demo.app.store.getQuickLaunch().dock, "app-right");
  });
  test("dragging the bar's empty space (no ⋮⋮ grip) docks the bar where it is dropped", async () => {
    assert.equal(await rect(".ql-grip"), null, "no visible grip");
    const q = await rect("#quickLaunch .ql-bar"); const p = await rect(CHAT);
    const g = { l: q.r - 6, t: q.b - 6, w: 4, h: 4 }; // the bar's own empty corner (right end / bottom end)
    await page.hoverAt(g.l + g.w / 2, g.t + g.h / 2); await page.mouse("mousePressed", g.l + g.w / 2, g.t + g.h / 2);
    await page.mouse("mouseMoved", p.l + p.w / 2, p.b - 150); await page.mouse("mouseMoved", p.l + p.w / 2, p.b - 60); assert.ok(await rect(".ql-drop"), "drop preview");
    await page.mouse("mouseReleased", p.l + p.w / 2, p.b - 60, { buttons: 0 }); await sleep(400);
    assert.equal(demo.app.store.getQuickLaunch().dock, "chat-bottom"); assert.equal(await rect(".ql-drop"), null);
  });
  test("right-click the left sidebar > Auto-hide: it tucks to an 8 px strip and the chat takes the room", async () => {
    const p0 = await rect(CHAT); const t0 = await rect('#dock .dock-pane[data-active="threads"]');
    await rightClick(t0.l + 60, t0.t + 10); assert.equal((await menu()).find((x) => x.t.includes("Auto-hide")).on, false); await pick("Auto-hide");
    const p1 = await rect(CHAT); const strip = await rect(".ah-strip");
    assert.ok(strip.w >= 6 && strip.w <= 8, `strip ${strip.w}`); assert.ok(p1.l <= 9 && p1.w > p0.w + 100, `${p0.w} -> ${p1.w}`);
    const q = await rect("#quickLaunch"); assert.ok(Math.abs(q.w - p1.w) < 1, "the Quick Launch bar grows with the chat");
  });
  test("Chat tab: hovering the original sidebar footprint slides it out toward the cursor, preserves global wallpaper, and retracts after grace", async () => {
    await page.hoverAt(700, 400); await sleep(700);
    const p0 = await rect(CHAT);
    // v1.3.17b: on Chat, x=165 (inside the ~202px original sidebar width, off the 8px strip) opens it — the old cursor hover
    await page.hoverAt(165, 400); await sleep(450);
    const t = await rect('#dock .dock-pane[data-active="threads"]'); const p1 = await rect(CHAT);
    assert.equal((await units())[0].open, true, "Chat opens at the original divider footprint");
    assert.ok(Math.abs(t.l) < 1 && t.w >= 180, JSON.stringify(t)); assert.deepEqual(p1, p0, "nothing moved");
    assert.ok(await page.evaluate(`document.elementFromPoint(100, 400).closest(".ah-cell") !== null`), "the overlay is on top");
    // Verify global wallpaper mirror layer exists & keeps .ah-panel background transparent when surface=image
    const bgCheck = await page.evaluate(`(() => {
      const prev = document.body.dataset.surface;
      document.body.dataset.surface = "image";
      const panel = document.querySelector(".dock-cell.ah-cell > .ah-panel");
      const clip = panel?.querySelector(":scope > .ah-bg-clip");
      const res = {
        panelBg: panel ? getComputedStyle(panel).backgroundColor : "",
        clipDisplay: clip ? getComputedStyle(clip).display : "",
        bgW: panel?.style.getPropertyValue("--ah-bg-w") || "",
      };
      if (prev) document.body.dataset.surface = prev; else delete document.body.dataset.surface;
      return res;
    })()`);
    assert.equal(bgCheck.panelBg, "rgba(0, 0, 0, 0)", `transparent over wallpaper: ${JSON.stringify(bgCheck)}`);
    assert.equal(bgCheck.clipDisplay, "block", `mirror layer active: ${JSON.stringify(bgCheck)}`);
    assert.ok(parseInt(bgCheck.bgW, 10) >= 1200, `mirror width synced: ${JSON.stringify(bgCheck)}`);
    // Verify selected chat row (not project folder) gets the gold highlight
    const hl = await page.evaluate(`(() => {
      const chat = document.querySelector("#threadList li[data-id].on");
      const proj = document.querySelector("#threadList li.proj-group.on");
      return { chatBg: chat ? getComputedStyle(chat).backgroundColor : "", projBg: proj ? getComputedStyle(proj).backgroundColor : "" };
    })()`);
    if (hl.chatBg) assert.notEqual(hl.chatBg, "rgba(0, 0, 0, 0)", "selected chat row highlighted");
    if (hl.projBg) assert.equal(hl.projBg, "rgba(0, 0, 0, 0)", "project folder row not highlighted");
    await page.hoverAt(100, 400); await sleep(400); assert.equal((await units())[0].open, true, "stays while hovered");
    await page.hoverAt(700, 400); await sleep(60); assert.equal((await units())[0].open, true, "grace time"); await sleep(700); assert.equal((await units())[0].open, false);
  });
  test("it stays open while its right-click menu is open, then closes", async () => {
    await page.hoverAt(3, 400); await sleep(400); await rightClick(100, 48); assert.ok((await menu()).find((x) => x.t.includes("Auto-hide")).on, "checked while on");
    await page.hoverAt(700, 600); await sleep(700); assert.equal((await units())[0].open, true);
    await escape(); await sleep(800); assert.equal((await units())[0].open, false);
  });
  test("right column and Quick Launch bar auto-hide too, and all of it survives a reload", async () => {
    await page.evaluate(`window.__hmd.autoHide.toggle("bees"); window.__hmd.quickLaunch.setAutoHide(true); true`); await sleep(500);
    assert.deepEqual((await units()).map((u) => u.side), ["left", "right"]); assert.equal(await page.evaluate(`window.__hmd.autoHide.state("chat")`), null, "the chat itself never hides");
    const sizes = await page.evaluate(`JSON.stringify(window.__hmd.layout().profiles)`);
    await page.evaluate(`location.reload(); true`); await sleep(400);
    await page.waitFor(`document.readyState === "complete" && !!window.__hmd && window.__hmd.autoHide.units.length === 2`); await sleep(600);
    const p = await rect(CHAT); assert.ok(p.l <= 9 && p.r >= 1431, JSON.stringify(p)); const q = await rect("#quickLaunch"); assert.ok(q.h <= 8.5);
    assert.equal(await page.evaluate(`JSON.stringify(window.__hmd.layout().profiles)`), sizes, "the saved column widths are untouched");
    const compBefore = await rect("#composerWrap, .composer, #composer");
    await page.hoverAt(700, 897); await sleep(450); const bar = await rect(".ql-bar");
    const compOpen = await rect("#composerWrap, .composer, #composer");
    assert.ok(Math.abs(bar.h - 38) < 1.5 && bar.b <= 901, JSON.stringify(bar));
    assert.deepEqual(await rect(CHAT), p);
    assert.ok(compOpen.b <= bar.t + 1, `Quick Launch pushes chatbox up instead of covering it: composer.b=${compOpen.b} bar.t=${bar.t}`);
    assert.ok(compOpen.b < compBefore.b - 20, `chatbox shifted up cleanly: before=${compBefore.b} open=${compOpen.b}`);
  });
  test("turning it off puts the column back at its old width, Sketchpad tab opens, and System Metrics has zero scrollbar", async () => {
    await page.hoverAt(700, 300); await page.evaluate(`window.__hmd.autoHide.toggle("threads"); window.__hmd.autoHide.toggle("charts"); window.__hmd.quickLaunch.setAutoHide(false); true`); await sleep(500);
    assert.deepEqual(await units(), []); const t = await rect('#dock .dock-pane[data-active="threads"]'); assert.ok(Math.abs(t.w - 1440 * 0.14) < 6, `${t.w}`);
    // Sketchpad top-bar button switches to the dockable #view-sketch canvas
    const skTab = await rect('#tabs [data-tab="sketch"]'); assert.ok(skTab && skTab.w > 10, "Sketchpad tab in top bar");
    await page.click(skTab.l + skTab.w / 2, skTab.t + skTab.h / 2); await sleep(250);
    assert.ok(await page.evaluate(`!!document.querySelector("#view-sketch canvas") && !document.querySelector("#view-sketch").closest(".panel-store")`), "Sketchpad panel mounted");
    // System Metrics never shows a vertical scrollbar
    const met = await page.evaluate(`(() => { const p = document.querySelector('.dpanel[data-panel="metrics"]'); const s = p ? getComputedStyle(p) : null; return { ovY: s?.overflowY || "", diff: p ? p.scrollHeight - p.clientHeight : -1 }; })()`);
    assert.equal(met.ovY, "hidden", `metrics overflowY: ${JSON.stringify(met)}`);
    assert.deepEqual(page.errors, []);
  });
  test("v1.3.5: dragging another divider while a sidebar is auto-hidden never collapses it to an 8px/1px line on disable", async () => {
    // 1. Measure exact Left sidebar width before auto-hide
    const before = await rect('#dock .dock-pane[data-active="threads"]');
    assert.ok(before.w > 100, `before width ${before.w}`);
    // 2. Enable Auto-hide on Left sidebar
    await page.evaluate(`window.__hmd.autoHide.toggle("threads", true); true`); await sleep(200);
    // 3. Drag the divider between Center and Right sidebar while Left is auto-hidden
    const sp = await page.evaluate(`(() => {
      const split = document.querySelector('#dock > .dock-split.row');
      const lines = [...split.children].filter((c) => c.classList.contains('dock-splitter') && !c.classList.contains('ah-line'));
      const r = lines[0]?.getBoundingClientRect();
      return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`);
    assert.ok(sp, "visible center/right splitter");
    await page.mouse("mousePressed", sp.x, sp.y);
    await page.mouse("mouseMoved", sp.x - 40, sp.y);
    await page.mouse("mouseReleased", sp.x - 40, sp.y, { buttons: 0 });
    await sleep(250);
    // 4. Disable Auto-hide on Left sidebar -> MUST restore exact pre-auto-hide width (NOT 8px/1px!)
    await page.evaluate(`window.__hmd.autoHide.toggle("threads", false); true`); await sleep(250);
    const after = await rect('#dock .dock-pane[data-active="threads"]');
    assert.ok(Math.abs(after.w - before.w) < 6, `left sidebar restored cleanly: before=${before.w} after=${after.w}`);
    assert.deepEqual(page.errors, []);
  });
});
