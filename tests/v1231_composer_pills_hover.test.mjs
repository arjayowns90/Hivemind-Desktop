// v1.2.31 chat composer pills hover-expand proof:
// At rest #btnModel, #btnPermissions and #btnContext show only their icons (context shows only its filled ring);
// hover, keyboard focus and an open menu smoothly reveal the label + caret without changing #composerBox height
// or #composer textarea width across single-line, multi-line, narrow widths, UI scales, light/dark presets and busy state.
// Headless Chrome (--headless=new) only; zero visible windows; no real model process starts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

test("styles.css stays LF-only and never uses overflow-x: auto or overflow-x: scroll", () => {
  const raw = fs.readFileSync(path.join(ROOT, "web", "styles.css"));
  assert.ok(!raw.includes(13), "web/styles.css must stay LF-only");
  assert.ok(!/overflow-x\s*:\s*(auto|scroll)\b/i.test(raw.toString("utf8")), "forbidden overflow-x rule");
});

describe("v1.2.31 composer pills hover/focus/open behavior (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo;
  let page;

  const measure = () =>
    page.evaluate(`(() => {
      const box = document.querySelector("#composerBox");
      const ta = document.querySelector("#composer");
      const br = box.getBoundingClientRect();
      const tr = ta.getBoundingClientRect();
      const pillInfo = (id, lblSel) => {
        const el = document.querySelector(id);
        const r = el.getBoundingClientRect();
        const lbl = el.querySelector(lblSel);
        const lr = lbl ? lbl.getBoundingClientRect() : null;
        const lcs = lbl ? getComputedStyle(lbl) : null;
        const caret = el.querySelector(".cp-caret");
        const cr = caret ? caret.getBoundingClientRect() : null;
        const ring = el.querySelector(".ctx-ring");
        const fg = el.querySelector(".ctx-ring-fg");
        return {
          width: r.width,
          height: r.height,
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          expanded: el.getAttribute("aria-expanded"),
          lblWidth: lr ? lr.width : 0,
          lblOpacity: lcs ? parseFloat(lcs.opacity) : 0,
          caretWidth: cr ? cr.width : 0,
          ringVisible: ring ? ring.getBoundingClientRect().width >= 10 : false,
          ringDash: fg ? fg.getAttribute("stroke-dasharray") : null,
        };
      };
      return {
        boxH: br.height,
        taW: tr.width,
        stopVisible: !document.querySelector("#btnStop").hidden,
        horizOverflow: document.documentElement.scrollWidth - window.innerWidth,
        model: pillInfo("#btnModel", ".cp-lbl"),
        perms: pillInfo("#btnPermissions", ".cp-lbl"),
        ctx: pillInfo("#btnContext", ".ctx-pill-pct"),
      };
    })()`);

  const parkMouse = async () => {
    await page.evaluate(`(() => { document.activeElement?.blur?.(); const t = document.querySelector("#toast"); if (t) t.hidden = true; return true; })()`);
    await page.hoverAt(10, 10);
    await sleep(320);
    await waitTwoFrames(page);
  };

  before(async () => {
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["alpha-app", "beta-app"] },
      serverOptions: { requireAuth: true },
    });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.waitFor(`!!document.querySelector("#btnModel .cp-lbl") && !!document.querySelector("#btnContext .ctx-ring")`);
    await parkMouse();
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  test("at rest all three pills are icon-width with labels hidden and context ring visible", async () => {
    await parkMouse();
    const m = await measure();
    assert.equal(m.stopVisible, true, "busy demo thread shows Stop button");
    for (const [name, p] of [["model", m.model], ["perms", m.perms], ["ctx", m.ctx]]) {
      assert.ok(p.width <= 32, `${name} pill is icon-width at rest (${p.width.toFixed(1)}px)`);
      assert.ok(p.lblWidth <= 1, `${name} label hidden at rest (${p.lblWidth.toFixed(1)}px)`);
      assert.equal(p.lblOpacity, 0, `${name} label opacity 0 at rest`);
    }
    assert.ok(m.model.caretWidth <= 1, "model caret hidden at rest");
    assert.ok(m.perms.caretWidth <= 1, "permissions caret hidden at rest");
    assert.equal(m.ctx.ringVisible, true, "context ring stays visible at rest");
    assert.ok(m.ctx.ringDash && m.ctx.ringDash.includes(" "), "context ring stroke-dasharray present");
  });

  test("mouse hover reveals each pill label without changing composer height or textarea width", async () => {
    await parkMouse();
    const rest = await measure();
    for (const [key, id] of [["model", "#btnModel"], ["perms", "#btnPermissions"], ["ctx", "#btnContext"]]) {
      await parkMouse();
      const beforeHover = await measure();
      await page.hoverAt(beforeHover[key].x, beforeHover[key].y);
      await sleep(320);
      await waitTwoFrames(page);
      const hovered = await measure();
      assert.ok(hovered[key].lblWidth > 10, `${id} label expands on hover (${hovered[key].lblWidth.toFixed(1)}px)`);
      assert.equal(hovered[key].lblOpacity, 1, `${id} label visible on hover`);
      assert.ok(hovered[key].width > beforeHover[key].width + 12, `${id} pill widens on hover`);
      assert.ok(Math.abs(hovered.boxH - rest.boxH) <= 0.5, `${id} hover must not change box height (${rest.boxH} -> ${hovered.boxH})`);
      assert.ok(Math.abs(hovered.taW - rest.taW) <= 0.5, `${id} hover must not change textarea width (${rest.taW} -> ${hovered.taW})`);
    }
    await parkMouse();
  });

  test("keyboard focus reveals each pill label without shifting layout", async () => {
    await parkMouse();
    const rest = await measure();
    for (const [key, id] of [["model", "#btnModel"], ["perms", "#btnPermissions"], ["ctx", "#btnContext"]]) {
      await page.evaluate(`document.querySelector(${JSON.stringify(id)}).focus(), true`);
      await sleep(320);
      await waitTwoFrames(page);
      const focused = await measure();
      assert.ok(focused[key].lblWidth > 10, `${id} label expands on focus (${focused[key].lblWidth.toFixed(1)}px)`);
      assert.equal(focused[key].lblOpacity, 1, `${id} label visible on focus`);
      assert.ok(Math.abs(focused.boxH - rest.boxH) <= 0.5, `${id} focus keeps box height steady`);
      assert.ok(Math.abs(focused.taW - rest.taW) <= 0.5, `${id} focus keeps textarea width steady`);
    }
    await parkMouse();
  });

  test("an open menu keeps its pill expanded even after mouse moves away", async () => {
    for (const [key, id, menuSel] of [
      ["model", "#btnModel", "#composerMenu"],
      ["perms", "#btnPermissions", "#composerMenu"],
      ["ctx", "#btnContext", "#contextPop"],
    ]) {
      await parkMouse();
      const b = await measure();
      await page.click(b[key].x, b[key].y);
      await page.waitFor(`!document.querySelector(${JSON.stringify(menuSel)}).hidden`);
      await page.evaluate(`document.activeElement?.blur?.(), true`);
      await page.hoverAt(10, 10);
      await sleep(320);
      await waitTwoFrames(page);
      const opened = await measure();
      assert.equal(opened[key].expanded, "true", `${id} sets aria-expanded=true while menu open`);
      assert.ok(opened[key].lblWidth > 10, `${id} stays expanded while menu open (${opened[key].lblWidth.toFixed(1)}px)`);
      assert.equal(opened[key].lblOpacity, 1, `${id} label stays visible while menu open`);
      await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
      await page.waitFor(`document.querySelector(${JSON.stringify(menuSel)}).hidden`);
    }
    await parkMouse();
  });

  test("narrow widths, UI scales, light & dark presets keep steady layout with zero horizontal overflow", async () => {
    for (const width of [520, 360]) {
      await page.viewport(width, 800);
      await parkMouse();
      const rest = await measure();
      await page.hoverAt(rest.model.x, rest.model.y);
      await sleep(320);
      await waitTwoFrames(page);
      const hov = await measure();
      assert.ok(hov.model.lblWidth > 10, `narrow ${width}px hover reveals label`);
      assert.ok(Math.abs(hov.boxH - rest.boxH) <= 0.5, `narrow ${width}px box height steady`);
      assert.ok(Math.abs(hov.taW - rest.taW) <= 0.5, `narrow ${width}px textarea width steady`);
      assert.ok(hov.horizOverflow <= 1, `narrow ${width}px no horizontal overflow (${hov.horizOverflow})`);
    }
    await page.viewport(1440, 900);
    await parkMouse();

    for (const palette of ["light", "obsidian"]) {
      await page.evaluate(`document.body.dataset.palette = ${JSON.stringify(palette)}, true`);
      await parkMouse();
      const rest = await measure();
      await page.hoverAt(rest.ctx.x, rest.ctx.y);
      await sleep(320);
      await waitTwoFrames(page);
      const hov = await measure();
      assert.ok(hov.ctx.lblWidth > 10, `${palette} palette context label reveals on hover (${hov.ctx.lblWidth.toFixed(1)}px)`);
      assert.ok(Math.abs(hov.taW - rest.taW) <= 0.5, `${palette} palette textarea width steady`);
    }

    for (const scale of ["1.2", "0.85", "1"]) {
      await page.evaluate(`document.documentElement.style.setProperty("--ui-scale", ${JSON.stringify(scale)}), true`);
      await parkMouse();
      const rest = await measure();
      await page.hoverAt(rest.perms.x, rest.perms.y);
      await sleep(320);
      await waitTwoFrames(page);
      const hov = await measure();
      assert.ok(hov.perms.lblWidth > 10, `scale ${scale} permissions label reveals on hover`);
      assert.ok(Math.abs(hov.taW - rest.taW) <= 0.5, `scale ${scale} textarea width steady`);
    }
    assert.deepEqual(page.errors, []);
  });
});
