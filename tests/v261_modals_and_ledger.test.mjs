// v2.6.1 live-test regressions, proven on the real page (headless Chrome only, zero visible windows, synthetic demo data):
//  Bug 1: ⚙ Studio Setup / + Add Dept / room filters stayed dead (an ancestor's data-studio-sub swallowed every click, and
//         a dialog overwritten by another #modalBack writer left a stale session behind).
//  Bug 4: LIVE USAGE's Ledger opened as an empty grey box (hidden while empty, or squeezed into the ultrathin strip).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("v2.6.1 Studio dialogs and Ledger (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let ev;
  const post = async (path, body) => {
    const r = await fetch(`${demo.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, body: JSON.stringify(body) });
    assert.ok(r.ok, `${path}: ${r.status} ${r.ok ? "" : await r.text()}`); return r.json();
  };
  /** A real mouse click on the middle of the element (so an overlay or a dead ancestor handler is noticed). */
  const clickOn = async (sel) => {
    const p = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }; })()`);
    assert.ok(p && p.w > 0, `${sel} must be on screen`); await page.click(p.x, p.y); await sleep(120);
  };
  const setupOpen = () => ev(`(() => { const m = document.querySelector("#modalBack:not([hidden]) .modal.hs-setup"); return Boolean(m && m.getBoundingClientRect().height > 100); })()`);
  const closeAll = async () => {
    for (let i = 0; i < 4 && await ev(`!document.getElementById("modalBack").hidden || !!document.querySelector(".modal-overlay")`); i++) {
      await ev(`(document.querySelector(".modal-overlay .btn.danger, .modal-overlay .btn.primary") || document.querySelector("#modalBack [data-setup-close], #modalBack .set-close, #modalBack [data-x]"))?.click(); true`); await sleep(120);
    }
    const left = await ev(`(() => { const b = document.getElementById("modalBack"); return { closed: (b.hidden && !document.querySelector(".modal-overlay")) === true, html: (document.querySelector(".modal-overlay") || b).outerHTML.slice(0, 300) }; })()`);
    assert.equal(left.closed, true, `every dialog is closed again: ${left.html}`);
  };

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    await post("/api/v2/studio/config", { projectId: demo.projectId, patch: { enabled: true } });
    for (let i = 1; i <= 9; i++) await post("/api/v2/studio/departments", { projectId: demo.projectId, name: `Room ${i}`, icon: "🐝", owns: [`src/room${i}`] });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 }); ev = page.evaluate;
    await ev(`(() => { document.querySelector('[data-stage-tab="board"], [data-tab="board"]')?.click(); return true; })()`);
    await page.waitFor(`!!document.querySelector("[data-studio-bar] [data-studio-setup]")`);
    if (await ev(`document.getElementById("view-board").dataset.studioSub !== "hive"`)) await clickOn(`[data-studio-bar] [data-studio-sub="hive"]`);
    await page.waitFor(`document.getElementById("view-board").dataset.studioSub === "hive"`);
  });
  after(async () => { await page?.close(); await demo?.close(); if (demo) await rmDirRetry(demo.dataDir); });

  test("bug 1: Studio Setup, + Add Dept and the room filters work while #view-board carries data-studio-sub", async () => {
    assert.equal(await ev(`document.getElementById("view-board").dataset.studioSub`), "hive");
    await page.waitFor(`document.querySelectorAll("[data-studio-bar] [data-studio-filter]").length === 3`);
    await clickOn(`[data-studio-bar] [data-studio-filter="idle"]`);
    assert.equal(await ev(`document.querySelector('[data-studio-bar] [data-studio-filter="idle"]').getAttribute("aria-pressed")`), "true", "the Idle filter took the click");
    await clickOn(`[data-studio-bar] [data-studio-filter="all"]`);
    await clickOn("[data-studio-bar] [data-studio-setup]");
    assert.equal(await setupOpen(), true, "⚙ Studio Setup opened"); await closeAll();
    await clickOn("[data-studio-bar] [data-studio-add]");
    assert.equal(await setupOpen(), true, "+ Add Dept opened the setup");
    assert.equal(await ev(`!!document.querySelector('.modal.hs-setup [data-keep="name"]')`), true, "with a new department to name"); await closeAll();
    for (const sub of ["graph", "council", "hive"]) { await clickOn(`[data-studio-bar] [data-studio-sub="${sub}"]`); assert.equal(await ev(`document.getElementById("view-board").dataset.studioSub`), sub); }
  });

  test("bug 1: Setup opens again after Settings or a chat import replaced it in #modalBack", async () => {
    for (const [name, replace] of [["Settings", `window.__hmd.settings ? window.__hmd.settings.open("appearance") : document.getElementById("btnSettings").click()`], ["Import chats", `document.getElementById("importThreads").click()`], ["a raw overwrite", `(() => { const b = document.getElementById("modalBack"); b.innerHTML = '<div class="modal small"><button data-x>x</button></div>'; b.querySelector("button").onclick = () => { b.hidden = true; }; })()`]]) {
      await clickOn("[data-studio-bar] [data-studio-setup]"); assert.equal(await setupOpen(), true, `${name}: opened`);
      await ev(`${replace}; true`); await sleep(200);
      assert.equal(await ev(`!!document.querySelector("#modalBack .hs-setup")`), false, `${name} took the dialog's place`);
      await closeAll();
      await clickOn("[data-studio-bar] [data-studio-setup]"); assert.equal(await setupOpen(), true, `after ${name}: Studio Setup opens again`); await closeAll();
    }
    // the closed Import dialog must not keep swallowing keys: Escape still closes Settings
    await ev(`document.getElementById("importThreads").click(); true`); await sleep(150); await closeAll();
    await ev(`(window.__hmd.settings ? window.__hmd.settings.open("appearance") : document.getElementById("btnSettings").click()); true`); await sleep(150);
    assert.equal(await ev(`(() => { const c = document.querySelector("#modalBack:not([hidden]) .set-close"); return Boolean(c && c.getBoundingClientRect().height > 0); })()`), true, "Settings is open before Escape");
    await ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); true`); await sleep(150);
    assert.equal(await ev(`document.getElementById("modalBack").hidden`), true, "one Escape closes Settings");
  });

  /** Drags LIVE USAGE's dock cell to h px, like the divider does. */
  const paneHeight = async (h) => {
    await ev(`(() => { let cell = document.querySelector('.dpanel[data-panel="charts"]').closest(".dock-pane"); while (cell.parentElement && !cell.parentElement.classList.contains("dock-split")) cell = cell.parentElement;
      if (cell.dataset.v261 == null) cell.dataset.v261 = cell.getAttribute("style") || ""; ${h == null ? `cell.setAttribute("style", cell.dataset.v261);` : `cell.style.flex = "0 0 ${h}px"; cell.style.minHeight = "0";`} window.dispatchEvent(new Event("resize")); return true; })()`);
    await sleep(250);
  };
  const usage = () => ev(`(() => { const p = document.querySelector('.dpanel[data-panel="charts"]'); const b = p.parentElement; const l = p.querySelector("[data-v2-usage-ledger]"); const h = (e) => Math.round(e?.getBoundingClientRect().height || 0); const cs = getComputedStyle(b);
    return { density: p.dataset.density, open: p.dataset.ledgerOpen || null, bodyH: h(b), ledgerH: h(l), hidden: l.hidden, pills: l.querySelectorAll(".ul-pill").length, empty: l.querySelector(".ul-empty")?.textContent || "", oy: cs.overflowY, ox: cs.overflowX, sh: b.scrollHeight, ch: b.clientHeight, sideways: b.scrollWidth > b.clientWidth + 1, exp: h(document.getElementById("uExp")), min: h(document.getElementById("uMin")) }; })()`);

  test("bug 4: the Ledger shows its pills with 0 events, in panes from 90 to 200 px, and closing brings the bars back", async () => {
    await page.waitFor(`!!document.querySelector("[data-v2-ledger-toggle]")`);
    for (const h of [200, 160, 150, 120, 90]) {
      await paneHeight(h); const was = await usage(); assert.equal(was.open, null);
      await clickOn("[data-v2-ledger-toggle]"); await page.waitFor(`!!document.querySelector("[data-v2-usage-ledger] .ul-empty, [data-v2-usage-ledger] .ul-rows")`, 3000).catch(async (e) => assert.fail(`${h} px: ${e.message} ${JSON.stringify(await usage())}`)); await sleep(200);
      const s = await usage(); const at = `${h} px: ${JSON.stringify(s)}`;
      assert.equal(s.open, "1", at); assert.notEqual(s.density, "ultrathin", at); assert.equal(s.hidden, false, at);
      assert.ok(s.ledgerH > 40 && s.bodyH > 30, at); assert.equal(s.pills, 7, at); assert.match(s.empty, /No usage recorded/, at);
      assert.equal(s.exp + s.min, 0, `the bars make room: ${at}`); assert.equal(s.oy, "auto", at); assert.equal(s.sideways, false, at);
      if (s.sh > s.ch + 1) assert.ok(await ev(`(() => { const b = document.querySelector('.dpanel[data-panel="charts"]').parentElement; b.scrollTop = 9999; const ok = b.scrollTop > 0 && b.scrollTop + b.clientHeight >= b.scrollHeight - 1; b.scrollTop = 0; return ok; })()`), `scrolls to the end: ${at}`);
      await clickOn("[data-v2-ledger-toggle]"); await sleep(200);
      const back = await usage(); assert.deepEqual([back.density, back.open, back.hidden, back.exp, back.min], [was.density, null, true, was.exp, was.min], `restored at ${h} px`);
    }
    await paneHeight(null);
  });

  test("v2.6.2: a Ledger with recorded usage shows its rows and scrolls to the last one, in panes from 90 to 200 px", async () => {
    for (let i = 0; i < 12; i++) demo.app.store.recordUsage({ provider: `demo-provider-${i}`, model: `demo-model-${i}`, projectId: demo.projectId, taskType: "code", inputTokens: 1000 * (i + 1), outputTokens: 200, costUsd: 0.01 * (i + 1), durationMs: 5000 });
    for (const h of [200, 120, 90]) {
      await paneHeight(h); await clickOn("[data-v2-ledger-toggle]"); await page.waitFor(`document.querySelectorAll("[data-v2-usage-ledger] .ul-rows .ul-row").length > 0`, 4000); await sleep(200);
      const s = await usage(); const at = `${h} px: ${JSON.stringify(s)}`;
      assert.deepEqual([s.open, s.hidden, s.empty, s.pills, s.exp + s.min, s.oy, s.sideways], ["1", false, "", 7, 0, "auto", false], at); assert.notEqual(s.density, "ultrathin", at); assert.ok(s.ledgerH > 80 && s.bodyH > 30, at);
      const rows = await ev(`(() => { const p = document.querySelector('.dpanel[data-panel="charts"]'); const b = p.parentElement; const rows = [...p.querySelectorAll(".ul-rows .ul-row")]; b.scrollTop = 99999; const box = b.getBoundingClientRect(); const last = rows.at(-1).getBoundingClientRect(); const out = { n: rows.length, thin: rows.filter((r) => r.getBoundingClientRect().height < 12).length, lastSeen: last.bottom <= box.bottom + 1 && last.bottom > box.top, scrolled: b.scrollTop > 0 }; b.scrollTop = 0; return out; })()`);
      assert.ok(rows.n > 0, at); assert.deepEqual([rows.thin, rows.lastSeen, rows.scrolled], [0, true, true], `${at} ${JSON.stringify(rows)}`);
      await clickOn("[data-v2-ledger-toggle]"); await sleep(150);
    }
    await paneHeight(null);
  });

  test("v2.6.2: data-dd-scroll (even the tightest level does not fit) scrolls the pane body instead of clipping it", async () => {
    const oy = (on) => ev(`(() => { const p = document.querySelector('.dpanel[data-panel="protocol"]'); if (${on}) p.dataset.ddScroll = ""; else delete p.dataset.ddScroll; const cs = getComputedStyle(p.parentElement); const out = [cs.overflowX, cs.overflowY]; delete p.dataset.ddScroll; return out; })()`);
    assert.deepEqual(await oy(false), ["hidden", "hidden"]); assert.deepEqual(await oy(true), ["hidden", "auto"]);
  });

  test("bug 4: a narrow dock wraps the pills instead of running sideways", async () => {
    const width = (w) => ev(`(() => { let c = document.querySelector('.dpanel[data-panel="charts"]').closest(".dock-pane"); while (c.parentElement && !c.parentElement.classList.contains("row")) c = c.parentElement; ${w ? `c.style.flex = "0 0 ${w}px"; c.style.minWidth = "0";` : `c.style.flex = ""; c.style.minWidth = "";`} window.dispatchEvent(new Event("resize")); return true; })()`);
    await ev(`document.querySelector("[data-v2-ledger-toggle]").click(); true`);
    for (const w of [170, 220, 300]) { await width(w); await paneHeight(160); const s = await usage(); assert.deepEqual([s.sideways, s.hidden, s.density === "ultrathin"], [false, false, false], `${w} px wide: ${JSON.stringify(s)}`); assert.ok(s.ledgerH > 40); }
    await ev(`document.querySelector("[data-v2-ledger-toggle]").click(); true`); await width(0); await paneHeight(null);
  });

  test("the page raised no errors", () => assert.deepEqual(page.errors, []));
});
