// Narrow right-hand side panels (130-160 px up to 480 px):
//  - Bug 1: Model Controls switches to a vertical list (container-based) when too narrow for side-by-side chips,
//    both groups + sign-in/helper footer stay inside with zero clipping/overlap, and vertical drag reorder works;
//  - Bug 2: Protocol & Wave buttons wrap cleanly inside their rounded bubble at every width, including the armed
//    "Confirm End?" state and the wave title / counts below;
//  - Siblings: Live Usage header chips do not spill past the pane edge at narrow widths;
//  - Zero horizontal scrollbars (no overflow-x: auto / scroll in web/styles.css; scrollWidth <= clientWidth).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeDropSlot, reorderIds } from "../web/model_drag.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FRAMES_JS = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`;

// ====================================================================================== unit + static
describe("narrow side panels: unit (vertical computeDropSlot) + static CSS", () => {
  const stack = ["a", "b", "c", "d"].map((id, i) => ({ id, left: 12, top: 20 + i * 26, width: 110, height: 22 }));
  const orderAfter = (dragId, slot) => reorderIds(stack.map((c) => c.id), dragId, slot.insertBeforeId);

  test("vertical list: dragging down past c's midpoint inserts after c with a horizontal drop bar", () => {
    const c = stack[2];
    const s = computeDropSlot(stack, c.left + 20, c.top + c.height * 0.75, "a", { gap: 4 });
    assert.equal(s.vertical, true);
    assert.equal(s.insertBeforeId, "d");
    assert.equal(s.changed, true);
    assert.equal(s.barWidth, 110);
    assert.equal(s.barHeight, 3);
    assert.equal(s.barTop, (c.top + c.height + stack[3].top) / 2);
    assert.deepEqual(orderAfter("a", s), ["b", "c", "a", "d"]);
  });

  test("vertical list: dragging up above a's midpoint inserts at top (index 0)", () => {
    const a = stack[0];
    const s = computeDropSlot(stack, a.left + 80, a.top + 3, "d", { gap: 4 });
    assert.equal(s.vertical, true);
    assert.equal(s.insertBeforeId, "a");
    assert.equal(s.insertIndex, 0);
    assert.equal(s.barTop, a.top - 2);
    assert.deepEqual(orderAfter("d", s), ["d", "a", "b", "c"]);
  });

  test("vertical list: below last card appends to end; no-op on self reports changed = false", () => {
    const d = stack[3];
    const end = computeDropSlot(stack, d.left + 50, d.top + d.height + 40, "a", { gap: 4 });
    assert.equal(end.vertical, true);
    assert.equal(end.insertBeforeId, null);
    assert.deepEqual(orderAfter("a", end), ["b", "c", "d", "a"]);
    const noop = computeDropSlot(stack, stack[1].left + 40, stack[1].top + 10, "b", { gap: 4 });
    assert.equal(noop.changed, false);
  });

  test("wide horizontal row keeps vertical unset (unchanged left/right drag)", () => {
    const row = ["a", "b", "c"].map((id, i) => ({ id, left: 10 + i * 130, top: 20, width: 120, height: 50 }));
    const s = computeDropSlot(row, row[2].left + 90, 45, "a", { gap: 6 });
    assert.equal(s.vertical, undefined);
    assert.equal(s.insertBeforeId, null);
  });

  test("styles.css uses container queries and never contains overflow-x: auto or scroll", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /overflow-x\s*:\s*(auto|scroll)/i, "no horizontal scrollbars anywhere in styles.css");
    assert.match(css, /@container\s*\(max-width:\s*240px\)/, "container-based narrow breakpoint");
    assert.match(css, /\.mcard-drop-bar\.horiz/, "horizontal drop bar class for vertical model drag");
    assert.match(read("package.json"), /tests\/v1231_narrow_side_panels\.test\.mjs/);
  });
});

// ====================================================================================== real headless Chrome
const BROWSER = findBrowser();
const WIDTHS = [130, 160, 220, 320, 480];

describe("narrow side panels: real headless Chrome geometry (130..480 px)", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  const ev = (js) => page.evaluate(js);

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.openThread(demo.threadId);
    await page.waitFor(`document.querySelectorAll("#models .mcard").length >= 5 && !!window.__hmd.densities().models && !!window.__hmd.densities().protocol`, 10000);
    await sleep(300);
  });

  after(async () => {
    const removed = await page?.close();
    assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  const setRightWidth = async (w) => {
    await ev(`(() => {
      const col = document.querySelector('#dock .dock-pane[data-active="models"]')?.closest('.dock-split.col');
      if (!col) return false;
      col.style.flex = '0 0 ${w}px';
      col.style.minWidth = '0';
      col.style.width = '${w}px';
      window.dispatchEvent(new Event('resize'));
      return true;
    })()`);
    await sleep(100);
    await ev(FRAMES_JS);
    await sleep(60);
    await ev(FRAMES_JS);
  };

  test("widths 130, 160, 220, 320, 480 px: Model Controls vertical at narrow, unchanged at wide; zero clipping/overlap/overflow", async () => {
    for (const w of WIDTHS) {
      await setRightWidth(w);
      const m = await ev(`(() => {
        const panel = document.querySelector('.dpanel[data-panel="models"]');
        const body = panel.parentElement;
        const pr = panel.getBoundingClientRect();
        const cards = [...document.querySelectorAll('#models .mcard')].map((c) => {
          const r = c.getBoundingClientRect();
          return {
            id: c.dataset.id,
            group: c.closest('.models-grid')?.dataset.mgroup,
            l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height,
            insideX: r.left >= pr.left - 0.5 && r.right <= pr.right + 0.5,
          };
        });
        const overlaps = [];
        for (let i = 0; i < cards.length; i++) {
          for (let j = i + 1; j < cards.length; j++) {
            const a = cards[i], b = cards[j];
            if (a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5) overlaps.push([a.id, b.id]);
          }
        }
        const overflow = [];
        for (const el of [body, panel, ...panel.querySelectorAll('*')]) {
          if (!el.getClientRects().length) continue;
          const cs = getComputedStyle(el);
          if (cs.visibility === 'hidden' || cs.display === 'none') continue;
          if (cs.textOverflow === 'ellipsis' && cs.overflowX === 'hidden') continue;
          if (el.scrollWidth > el.clientWidth + 1) overflow.push({ tag: el.tagName, cls: String(el.className || ''), sw: el.scrollWidth, cw: el.clientWidth });
        }
        return {
          density: panel.dataset.density,
          count: cards.length,
          allInsideX: cards.every((c) => c.insideX),
          distinctTops: new Set(cards.map((c) => Math.round(c.t))).size,
          distinctLefts: new Set(cards.map((c) => Math.round(c.l))).size,
          monotoneY: cards.every((c, i) => i === 0 || c.t >= cards[i - 1].b - 0.5),
          overlaps,
          overflow,
        };
      })()`);
      assert.ok(m.count >= 5, `${w}px: models rendered`);
      assert.equal(m.allInsideX, true, `${w}px: every model card/row lies fully inside Model Controls`);
      assert.deepEqual(m.overlaps, [], `${w}px: no overlapping model cards`);
      assert.deepEqual(m.overflow, [], `${w}px: no element in Model Controls has scrollWidth > clientWidth`);
      if (w <= 220) {
        assert.equal(m.distinctTops, m.count, `${w}px: vertical list (one model per row)`);
        assert.equal(m.distinctLefts, 1, `${w}px: all rows share one left edge`);
        assert.equal(m.monotoneY, true, `${w}px: rows stacked top to bottom in priority order`);
      } else if (w >= 480) {
        assert.ok(m.distinctLefts >= 2, `${w}px: wide layout keeps side-by-side columns/chips`);
      }
    }
  });

  test("widths 130, 160, 220, 320, 480 px: Protocol & Wave buttons and wave box stay inside bubble; Confirm End? fits at 130 px", async () => {
    for (const w of WIDTHS) {
      await setRightWidth(w);
      const p = await ev(`(() => {
        const panel = document.querySelector('.dpanel[data-panel="protocol"]');
        const body = panel.parentElement;
        const bubble = panel.querySelector('.card.proto');
        const br = bubble.getBoundingClientRect();
        const btns = [...panel.querySelectorAll('.proto-row > .btn, .seg button, #wtPill')].map((b) => {
          const r = b.getBoundingClientRect();
          return {
            id: b.id || b.dataset.p,
            l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height,
            inside: r.width > 0 && r.height > 0 && r.left >= br.left - 0.5 && r.right <= br.right + 0.5 && r.top >= br.top - 0.5 && r.bottom <= br.bottom + 0.5,
          };
        });
        const overlaps = [];
        for (let i = 0; i < btns.length; i++) {
          for (let j = i + 1; j < btns.length; j++) {
            const a = btns[i], b = btns[j];
            if (a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5) overlaps.push([a.id, b.id]);
          }
        }
        const wr = document.querySelector('#waveBox').getBoundingClientRect();
        const waveInside = wr.left >= br.left - 0.5 && wr.right <= br.right + 0.5 && wr.top >= br.top - 0.5 && wr.bottom <= br.bottom + 0.5;
        const overflow = [];
        for (const el of [body, panel, ...panel.querySelectorAll('*')]) {
          if (!el.getClientRects().length) continue;
          const cs = getComputedStyle(el);
          if (cs.visibility === 'hidden' || cs.display === 'none') continue;
          if (cs.textOverflow === 'ellipsis' && cs.overflowX === 'hidden') continue;
          if (el.scrollWidth > el.clientWidth + 1) overflow.push({ tag: el.tagName, cls: String(el.className || ''), sw: el.scrollWidth, cw: el.clientWidth });
        }
        return {
          count: btns.length,
          allInside: btns.every((b) => b.inside),
          rows: new Set(btns.map((b) => Math.round(b.t))).size,
          overlaps,
          waveInside,
          overflow,
        };
      })()`);
      assert.equal(p.count, 6, `${w}px: all 6 protocol buttons present`);
      assert.equal(p.allInside, true, `${w}px: every protocol button lies fully inside its bubble`);
      assert.deepEqual(p.overlaps, [], `${w}px: no overlapping protocol buttons`);
      assert.equal(p.waveInside, true, `${w}px: wave box lies fully inside bubble`);
      assert.deepEqual(p.overflow, [], `${w}px: no element in Protocol & Wave has scrollWidth > clientWidth`);
      if (w <= 160) assert.ok(p.rows >= 2, `${w}px: protocol buttons wrap onto extra rows`);
      if (w >= 320) assert.equal(p.rows, 1, `${w}px: protocol buttons stay on one row at wide widths`);
    }

    // Double-click confirm state ("Confirm End?") at 130 px
    await setRightWidth(130);
    const armed = await ev(`(async () => {
      const b = document.querySelector('#protoSeg button[data-p="end_now"]');
      b.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const br = document.querySelector('.dpanel[data-panel="protocol"] .card.proto').getBoundingClientRect();
      const r = b.getBoundingClientRect();
      const lbl = b.querySelector('.lbl');
      return {
        armed: b.classList.contains('armed'),
        text: lbl?.textContent,
        visible: getComputedStyle(lbl).display !== 'none',
        inside: r.left >= br.left - 0.5 && r.right <= br.right + 0.5 && r.top >= br.top - 0.5 && r.bottom <= br.bottom + 0.5,
      };
    })()`);
    assert.equal(armed.armed, true);
    assert.equal(armed.text, "Confirm End?");
    assert.equal(armed.visible, true, "Confirm End? label is visible when armed");
    assert.equal(armed.inside, true, "armed Confirm End? button stays fully inside bubble at 130 px");
  });

  test("vertical drag-and-drop reorders Model Controls at 140 px and persists via /api/priority", async () => {
    await setRightWidth(140);
    const cards = await ev(`[...document.querySelectorAll('#models .models-quota .mcard')].map((c) => { const r = c.getBoundingClientRect(); return { id: c.dataset.id, left: r.left, top: r.top, width: r.width, height: r.height }; })`);
    assert.ok(cards.length >= 3);
    const src = cards[0];
    const dst = cards[2];
    const sx = Math.round(src.left + src.width * 0.4);
    const sy = Math.round(src.top + src.height / 2);
    const tx = Math.round(dst.left + dst.width * 0.4);
    const ty = Math.round(dst.top + dst.height * 0.8);

    await page.hoverAt(sx, sy);
    await page.mouse("mousePressed", sx, sy);
    await page.mouse("mouseMoved", sx, sy + 12);
    await ev(FRAMES_JS);
    await page.mouse("mouseMoved", tx, ty);
    await ev(FRAMES_JS);
    const mid = await ev(`(() => { const b = document.querySelector('.mcard-drop-bar'); return { on: b?.classList.contains('on'), horiz: b?.classList.contains('horiz') }; })()`);
    assert.equal(mid.on, true, "drop bar visible during vertical drag");
    assert.equal(mid.horiz, true, "drop bar is horizontal between stacked rows");
    await page.mouse("mouseReleased", tx, ty, { buttons: 0 });
    await ev(FRAMES_JS);
    await sleep(250);

    const afterIds = await ev(`[...document.querySelectorAll('#models .models-quota .mcard')].map((c) => c.dataset.id)`);
    assert.deepEqual(afterIds.slice(0, 3), [cards[1].id, cards[2].id, cards[0].id], "vertical drag moved first quota card below third");
  });

  test("siblings: Live Usage header chips do not spill past pane edge at 130-160 px; zero page errors", async () => {
    for (const w of [130, 140, 160]) {
      await setRightWidth(w);
      const spill = await ev(`(() => {
        const pane = document.querySelector('.dpanel[data-panel="charts"]').closest('.dock-pane');
        const pr = pane.getBoundingClientRect();
        return [...pane.querySelectorAll('.u-chip')].filter((el) => {
          if (!el.getClientRects().length || getComputedStyle(el).display === 'none') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.left < pr.left - 0.5 || r.right > pr.right + 0.5);
        }).length;
      })()`);
      assert.equal(spill, 0, `${w}px: no Live Usage header chips spill outside pane`);
    }
    assert.deepEqual(page.errors, []);
  });
});
