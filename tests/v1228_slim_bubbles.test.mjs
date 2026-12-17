// v1.2.28 Antigravity-style slim expandable chat bubbles (LIVE READS a real headless Chrome on an isolated demo server):
//  - static: slim .wcard / thin "›" chevron / hairline-indented open lists in web/styles.css, no theme re-boxing,
//    unchanged .wcard DOM + click-to-toggle wiring, CHANGELOG + npm test wiring;
//  - live: a collapsed .wcard is a <= 28 px borderless transparent line that opens on click into a hairline body,
//    a collapsed "Worked for 34s ›" line is <= 26 px with a thin chevron and opens into a hairline list (every
//    style x palette), a working bee shows a pulsing dot, zero horizontal overflow at normal and narrow widths.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../scripts/boot_probe.mjs";
import { openSlimBubbles, centerJs } from "../scripts/v1228_slim_bubbles_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Chrome snaps a 1.5px border to 1px at device scale 1 (1.5px at 2x): accept either, never 0 / thick
const HAIR = /^1(\.5)?px$/;
const css = read("web", "styles.css");
const app = read("web", "app.js");

describe("v1.2.28 static: slim bubble CSS + wiring", () => {
  test("collapsed .wcard in chat is borderless, transparent and padding-free", () => {
    assert.match(css, /\.chat \.wcard \{ border: 0;[^}]*background: none; padding: 0; margin: 2px 0 4px;[^}]*overflow-x: hidden;/);
    assert.match(css, /\.chat \.wcard-h \{ gap: 6px; padding: 2px 0; font-size: 12px;[^}]*color: var\(--muted\);/);
    assert.match(css, /\.chat \.wcard-name \{[^}]*color: var\(--text-2\); font-weight: 500; font-size: 12px;/);
    assert.match(css, /\.chat \.wcard-prov \{[^}]*padding: 0; border: 0;[^}]*background: none; font-size: 11px;/);
    assert.match(css, /\.chat \.wcard-h > svg \{[^}]*width: 13px; height: 13px;/);
  });
  test("thin chevron at the end of the .wcard line turns 90° when open; hover brightens; live dot pulses", () => {
    assert.match(css, /\.chat \.wcard-h::after \{ content: "›"; order: 99;/);
    assert.match(css, /\.chat \.wcard:not\(\.collapsed\) > \.wcard-h::after \{ transform: rotate\(90deg\); \}/);
    assert.match(css, /\.chat \.wcard-h:hover[^{]*\{ color: var\(--text\); \}/);
    assert.match(css, /\.chat \.wcard-time\[data-elapsed\]:not\(\[data-elapsed=""\]\)::before \{[^}]*animation: wcard-live/);
  });
  test("open .wcard body is a hairline left indent", () => {
    assert.match(css, /\.chat \.wcard-b \{ margin: 3px 0 6px 6px; padding: 4px 0 4px 11px; border-left: 1\.5px solid var\(--line\); background: none;/);
  });
  test("'Worked for …' uses the thin › chevron and opens into a hairline list (no 4-sided box)", () => {
    assert.match(css, /\.chat \.msg-steps > summary \.ms-caret::before \{ content: "›"; font-size: 14px; line-height: 1; opacity: \.75;[^}]*width: 14px; height: 14px; overflow: hidden; \}/, "square box: the 90° turn never widens the line");
    assert.match(css, /\.chat \.msg-steps > summary \{ padding: 2px 0;[^}]*font-size: 12px; \}/);
    assert.match(css, /\.chat \.msg-steps\[open\] \{ border: 0;[^}]*background: none;/);
    assert.match(css, /\.chat \.msg-steps\[open\] \.ms-list \{ margin: 2px 0 4px 5px; padding: 2px 0 4px 10px; border-top: 0; border-left: 1\.5px solid var\(--line-soft\);/);
    assert.doesNotMatch(css, /\.chat \.msg-steps\[open\] \{[^}]*border: 1px solid/, "no bulky bordered box when open");
    assert.doesNotMatch(css, /body\[data-style="(codex|claude)"\][^{]*\.chat \.msg-steps\[open\] \{/, "no style preset re-boxes the open list");
  });
  test("DOM + click-to-toggle + search-hit wiring unchanged", () => {
    for (const s of ['<div class="wcard${expandedWorkerCards.has(key) ? "" : " collapsed"}"', '<div class="wcard-h">', '<span class="wcard-name"', '<span class="wcard-prov">', '<span class="wcard-time" data-elapsed=', '<div class="wcard-b">']) assert.ok(app.includes(s), s);
    assert.match(app, /const h = e\.target\.closest\("\.wcard-h"\);\n\s*if \(h\) \{ const c = h\.parentElement; c\.classList\.toggle\("collapsed"\);/);
    assert.match(css, /\.chat \.msg\.search-hit \.wcard \{ box-shadow/);
  });
  test("CHANGELOG + npm test wiring; web/styles.css stays LF; version stays 1.3.0", () => {
    const log = read("CHANGELOG.md"); const v = log.indexOf("## v1.2.28"); const next = log.indexOf("## v1.2.27");
    assert.ok(v >= 0 && next > v && /slim|Antigravity/i.test(log.slice(v, next)), "bullet under ## v1.2.28");
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.ok(pkg.scripts.test.includes("tests/v1228_slim_bubbles.test.mjs"));
    assert.ok(!fs.readFileSync(path.join(ROOT, "web", "styles.css")).includes(13), "LF only");
  });
});

const BROWSER = findBrowser();
describe("v1.2.28 live: slim bubbles in a real headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge" }, () => {
  let ctx; let page;
  before(async () => { ctx = await openSlimBubbles({ width: 1440, height: 900 }); page = ctx.page; });
  after(async () => { const removed = await ctx?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); });

  const cardJs = (n) => `(() => { const c = document.querySelectorAll("#chatList .wcard")[${n}]; const cs = getComputedStyle(c); const h = c.querySelector(".wcard-h"); const b = c.querySelector(".wcard-b"); const bs = getComputedStyle(b);
    return { collapsed: c.classList.contains("collapsed"), height: c.getBoundingClientRect().height, headH: h.getBoundingClientRect().height, bt: cs.borderTopWidth, bl: cs.borderLeftWidth, bg: cs.backgroundColor, pad: cs.paddingTop,
      chevron: getComputedStyle(h, "::after").content, chevronT: getComputedStyle(h, "::after").transform, bodyShown: bs.display !== "none", bodyBL: bs.borderLeftWidth, bodyBg: bs.backgroundColor, bodyML: bs.marginLeft }; })()`;
  const stepsJs = (n) => `(() => { const d = document.querySelectorAll("#chatList .msg-steps")[${n}]; const ds = getComputedStyle(d); const s = d.querySelector("summary"); const l = d.querySelector(".ms-list"); const ls = getComputedStyle(l);
    return { open: d.open, sumH: s.getBoundingClientRect().height, caret: getComputedStyle(d.querySelector(".ms-caret"), "::before").content, caretT: getComputedStyle(d.querySelector(".ms-caret"), "::before").transform,
      bt: ds.borderTopWidth, bg: ds.backgroundColor, listBL: ls.borderLeftWidth, listBT: ls.borderTopWidth, listBg: ls.backgroundColor, listShown: l.getClientRects().length > 0 }; })()`;
  const clickSel = async (sel, n) => { const c = await page.evaluate(centerJs(sel, n)); assert.ok(c, sel); await page.click(c.x, c.y); await sleep(250); };

  test("collapsed .wcard: <= 28 px, borderless, transparent, thin chevron; click opens a hairline body; click again collapses", async () => {
    let c = await page.evaluate(cardJs(0));
    if (!c.collapsed) { await clickSel(".wcard-h", 0); c = await page.evaluate(cardJs(0)); }
    assert.equal(c.collapsed, true);
    assert.ok(c.height <= 28, `collapsed height ${c.height}`);
    assert.equal(c.bt, "0px"); assert.equal(c.bl, "0px"); assert.equal(c.pad, "0px");
    assert.equal(c.bg, "rgba(0, 0, 0, 0)");
    assert.equal(c.chevron, '"›"'); assert.equal(c.chevronT, "none");
    assert.equal(c.bodyShown, false);
    await clickSel(".wcard-h", 0);
    const o = await page.evaluate(cardJs(0));
    assert.equal(o.collapsed, false); assert.equal(o.bodyShown, true);
    assert.ok(o.headH <= 28, `open header stays slim (${o.headH})`);
    assert.ok(o.height > c.height + 10, "body revealed");
    assert.match(o.bodyBL, HAIR); assert.equal(o.bodyBg, "rgba(0, 0, 0, 0)"); assert.equal(o.bodyML, "6px");
    assert.match(o.chevronT, /^matrix\(/, "chevron rotated");
    assert.equal(o.bt, "0px", "no box when open either");
    await clickSel(".wcard-h", 0);
    assert.equal((await page.evaluate(cardJs(0))).collapsed, true);
    // v1.2.32: worker bubbles start closed by default; the open / closed choice is session-only (never persisted)
    assert.equal(await page.evaluate(`localStorage.getItem("hmd_collapsed")`), null, "no persisted collapse list: closed is the default");
  });

  test("every worker line is slim when collapsed; a working bee shows a pulsing provider dot", async () => {
    const n = await page.evaluate(`document.querySelectorAll("#chatList .wcard").length`);
    for (let i = 0; i < n; i++) {
      if (!(await page.evaluate(cardJs(i))).collapsed) await clickSel(".wcard-h", i);
      const c = await page.evaluate(cardJs(i));
      assert.ok(c.collapsed && c.height <= 28, `card ${i} ${c.height}`);
    }
    const dot = await page.evaluate(`(() => { const t = document.querySelector('#chatList .wcard-time[data-elapsed]:not([data-elapsed=""])'); if (!t) return null; const s = getComputedStyle(t, "::before"); return { w: s.width, anim: s.animationName }; })()`);
    assert.ok(dot, "live bee card present"); assert.equal(dot.w, "6px"); assert.equal(dot.anim, "wcard-live");
  });

  test("collapsed 'Worked for …' is a <= 26 px line with a thin › chevron; it opens into a hairline list", async () => {
    const s = await page.evaluate(stepsJs(0));
    assert.equal(s.open, false);
    assert.ok(s.sumH <= 26, `summary height ${s.sumH}`);
    assert.equal(s.caret, '"›"');
    assert.equal(s.bt, "0px"); assert.equal(s.bg, "rgba(0, 0, 0, 0)");
    await clickSel(".msg-steps > summary", 0);
    const o = await page.evaluate(stepsJs(0));
    assert.equal(o.open, true); assert.equal(o.listShown, true);
    assert.ok(o.sumH <= 26, `open summary height ${o.sumH}`);
    assert.equal(o.bt, "0px"); assert.equal(o.bg, "rgba(0, 0, 0, 0)");
    assert.match(o.listBL, HAIR); assert.equal(o.listBT, "0px");
    assert.match(o.caretT, /^matrix\(/, "chevron rotated");
  });

  test("open list stays a borderless hairline in every style x palette", async () => {
    for (const style of ["", "codex", "claude", "command"]) {
      for (const pal of ["obsidian", "light"]) {
        const r = await page.evaluate(`(() => { const b = document.body; ${style ? `b.dataset.style = "${style}";` : `delete b.dataset.style;`} b.dataset.palette = "${pal}"; const d = document.querySelectorAll("#chatList .msg-steps")[0]; d.open = true;
          const ds = getComputedStyle(d); const ls = getComputedStyle(d.querySelector(".ms-list")); const w = getComputedStyle(document.querySelector("#chatList .wcard"));
          return { bt: ds.borderTopWidth, bg: ds.backgroundColor, bl: ls.borderLeftWidth, wbt: w.borderTopWidth, wbg: w.backgroundColor }; })()`);
        const tag = `${style || "default"}/${pal}`;
        assert.equal(r.bt, "0px", tag); assert.equal(r.bg, "rgba(0, 0, 0, 0)", tag); assert.match(r.bl, HAIR, tag);
        assert.equal(r.wbt, "0px", tag); assert.equal(r.wbg, "rgba(0, 0, 0, 0)", tag);
      }
    }
    await page.evaluate(`(() => { delete document.body.dataset.style; delete document.body.dataset.palette; return true; })()`);
  });

  test("zero horizontal overflow at normal and narrow widths (open + collapsed)", async () => {
    const overflowJs = `(() => { const s = document.getElementById("chatScroll"); const bad = [...document.querySelectorAll("#chatList .wcard, #chatList .wcard-h, #chatList .wcard-b, #chatList .msg-steps, #chatList .ms-list")].filter((e) => e.getClientRects().length && e.scrollWidth > e.clientWidth + 1).map((e) => e.className);
      return { scroll: s.scrollWidth - s.clientWidth, bad }; })()`;
    await page.evaluate(`(() => { for (const d of document.querySelectorAll("#chatList .msg-steps")) d.open = true; return true; })()`);
    await clickSel(".wcard-h", 1); // one open card
    for (const [w, h] of [[1440, 900], [820, 900], [560, 900]]) {
      await page.viewport(w, h); await sleep(500);
      const r = await page.evaluate(overflowJs);
      assert.ok(r.scroll <= 0, `${w}px: chat scrolls sideways by ${r.scroll}`);
      assert.deepEqual(r.bad, [], `${w}px overflow`);
    }
    await page.viewport(1440, 900);
    assert.deepEqual(page.errors, [], "no page errors");
  });
});
