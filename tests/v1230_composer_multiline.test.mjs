// v1.2.30 multi-line composer layout proof:
// Multi-line text uses the full width of #composerBox with the scrollbar at the right edge and controls on their own
// bottom row (no dead band, zero overlap), while the empty single-line state keeps controls inline.
// Headless Chrome (--headless=new) only; zero visible windows.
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

const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

const LONG_LINES = Array.from(
  { length: 10 },
  (_, i) => `Line ${i + 1}: This is a realistic long paragraph sentence intended to wrap across the full width of the chat composer box without leaving any dead band.`
).join("\n");

test("styles.css never uses overflow-x: auto or overflow-x: scroll", () => {
  const css = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
  assert.ok(!/overflow-x\s*:\s*(auto|scroll)\b/i.test(css), "forbidden overflow-x rule");
});

describe("v1.2.30 multi-line composer geometry (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo;
  let page;
  let tid;

  const measure = () =>
    page.evaluate(`(() => {
      const box = document.querySelector("#composerBox");
      const ta = document.querySelector("#composer");
      const add = document.querySelector("#btnComposerAdd");
      const tools = document.querySelector(".composer-tools");
      const br = box.getBoundingClientRect();
      const tr = ta.getBoundingClientRect();
      const ar = add.getBoundingClientRect();
      const cr = tools.getBoundingClientRect();
      const bcs = getComputedStyle(box);
      const borderR = parseFloat(bcs.borderRightWidth) || 0;
      const borderL = parseFloat(bcs.borderLeftWidth) || 0;
      const innerRight = br.right - borderR;
      const innerLeft = br.left + borderL;
      const controls = [add, ...tools.querySelectorAll("button")].filter((el) => !el.hidden && el.offsetParent !== null);
      const overlaps = controls.map((el) => {
        const r = el.getBoundingClientRect();
        const ox = Math.max(0, Math.min(tr.right, r.right) - Math.max(tr.left, r.left));
        const oy = Math.max(0, Math.min(tr.bottom, r.bottom) - Math.max(tr.top, r.top));
        return { id: el.id || el.className, overlapArea: ox * oy, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      });
      return {
        multi: box.classList.contains("multi"),
        box: { left: br.left, right: br.right, top: br.top, bottom: br.bottom, width: br.width, height: br.height, innerLeft, innerRight },
        ta: { left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom, width: tr.width, height: tr.height, scrollHeight: ta.scrollHeight, overflowY: getComputedStyle(ta).overflowY },
        add: { left: ar.left, right: ar.right, top: ar.top, bottom: ar.bottom },
        tools: { left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom, width: cr.width, height: cr.height },
        rightGapPx: innerRight - tr.right,
        maxOverlapArea: Math.max(0, ...overlaps.map((o) => o.overlapArea)),
        controls: overlaps,
        stopVisible: !document.querySelector("#btnStop").hidden,
        horizOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);

  const setComposer = async (text) => {
    await page.evaluate(`(() => {
      const c = document.querySelector("#composer");
      c.value = ${JSON.stringify(text)};
      c.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitTwoFrames(page);
  };

  before(async () => {
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["alpha-app", "beta-app"] },
      serverOptions: { requireAuth: true },
    });
    tid = demo.app.store.state.threads[0].id;
    demo.app.store.setThreadSuggestion(tid, "Run the composer layout checks");
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await waitTwoFrames(page);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  test("empty single-line state keeps controls inline and compact", async () => {
    await setComposer("");
    const m = await measure();
    assert.equal(m.multi, false);
    assert.ok(m.box.height <= 46, `compact single-line height (${m.box.height}px)`);
    assert.ok(m.tools.left >= m.ta.right - 1, "tools sit to the right of textarea inline");
    assert.ok(Math.abs(m.tools.top - m.ta.top) <= 4, "tools share the same row as textarea");
    assert.equal(m.maxOverlapArea, 0, "zero overlap in single-line state");
    assert.equal(m.stopVisible, true, "busy demo thread shows Stop button");
  });

  test("10 long lines fill the full composer width with scrollbar at right edge and controls below", async () => {
    const single = await measure();
    await setComposer(LONG_LINES);
    const m = await measure();
    assert.equal(m.multi, true);
    assert.ok(Math.abs(m.rightGapPx) <= 4, `textarea right edge within 4px of box inner right edge (got ${m.rightGapPx.toFixed(1)}px)`);
    assert.ok(m.ta.width > single.ta.width + 200, `textarea widened cleanly (${Math.round(single.ta.width)}px -> ${Math.round(m.ta.width)}px)`);
    assert.equal(m.ta.overflowY, "auto", "multi-line overflow shows vertical scrollbar");
    assert.equal(m.maxOverlapArea, 0, "zero control overlap with text rows");
    for (const c of m.controls) {
      assert.ok(c.top >= m.ta.bottom - 1, `control ${c.id} sits below textarea (${c.top} >= ${m.ta.bottom})`);
    }
    assert.equal(m.stopVisible, true, "Stop button visible in busy multi-line state without overlap");
  });

  test("single-paragraph wrap transitions to multi-line without oscillation and returns to inline when cleared", async () => {
    const onePara = "word ".repeat(35).trim();
    await setComposer(onePara);
    const first = await measure();
    assert.equal(first.multi, true, "wrapped single paragraph switches to .multi");
    assert.ok(Math.abs(first.rightGapPx) <= 4, `rightGapPx=${first.rightGapPx}`);
    await setComposer(onePara + " more");
    const second = await measure();
    assert.equal(second.multi, true, "typing another word stays .multi (no oscillation)");
    assert.equal(second.maxOverlapArea, 0);
    await setComposer("");
    const cleared = await measure();
    assert.equal(cleared.multi, false, "clearing returns to compact inline state");
    assert.ok(cleared.box.height <= 46);
  });

  test("Tab ghost-suggestion overlay stays pixel-aligned in single-line and resized-empty states", async () => {
    await setComposer("");
    await page.waitFor(`!document.querySelector("#composerGhost").hidden`);
    const readGhost = () =>
      page.evaluate(`(() => {
        const g = document.querySelector("#composerGhost");
        const c = document.querySelector("#composer");
        const gr = g.getBoundingClientRect();
        const cr = c.getBoundingClientRect();
        const gcs = getComputedStyle(g); const ccs = getComputedStyle(c);
        return {
          hidden: g.hidden,
          dx: Math.abs(gr.left - cr.left),
          dy: Math.abs(gr.top - cr.top),
          dw: Math.abs(gr.width - cr.width),
          padMatch: gcs.padding === ccs.padding,
          fontMatch: gcs.fontSize === ccs.fontSize && gcs.lineHeight === ccs.lineHeight,
        };
      })()`);
    const g1 = await readGhost();
    assert.equal(g1.hidden, false);
    assert.ok(g1.dx < 1 && g1.dy < 1, `single-line ghost aligned (dx=${g1.dx}, dy=${g1.dy})`);
    assert.equal(g1.padMatch, true);
    assert.equal(g1.fontMatch, true);

    // Drag resize handle up 80px while empty -> .multi activates and ghost re-aligns
    const gripPt = await page.evaluate(`(() => { const r = document.querySelector("#composerResize").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await page.mouse("mouseMoved", gripPt.x, gripPt.y, { buttons: 0 });
    await page.mouse("mousePressed", gripPt.x, gripPt.y);
    await page.mouse("mouseMoved", gripPt.x, gripPt.y - 80, { buttons: 1 });
    await page.mouse("mouseReleased", gripPt.x, gripPt.y - 80, { buttons: 0 });
    await waitTwoFrames(page);
    const resized = await measure();
    assert.equal(resized.multi, true, "dragging resize handle up activates full-width .multi");
    assert.ok(Math.abs(resized.rightGapPx) <= 4);
    const g2 = await readGhost();
    assert.equal(g2.hidden, false);
    assert.ok(g2.dx < 1 && g2.dy < 1, `resized-empty ghost aligned (dx=${g2.dx}, dy=${g2.dy})`);

    // Double-click resize handle resets back to compact single-line
    await page.evaluate(`document.querySelector("#composerResize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`);
    await waitTwoFrames(page);
    const reset = await measure();
    assert.equal(reset.multi, false, "double-click resize handle resets to inline");
    assert.ok(reset.box.height <= 46);
  });

  test("attachments row and queue chip sit cleanly above the multi-line composer", async () => {
    await setComposer(LONG_LINES);
    const rows = await page.evaluate(`(() => {
      const att = document.querySelector("#attachRow");
      const q = document.querySelector("#queueRow");
      const prevAtt = att.innerHTML; const prevAttH = att.hidden;
      const prevQ = q.innerHTML; const prevQH = q.hidden;
      att.innerHTML = '<span class="chip">notes.md</span>'; att.hidden = false;
      q.innerHTML = '<span class="qchip-h">Queued</span><span class="qchip"><span class="qchip-n">1</span><span class="qchip-t">Follow up task</span></span>'; q.hidden = false;
      const ar = att.getBoundingClientRect();
      const qr = q.getBoundingClientRect();
      const br = document.querySelector("#composerBox").getBoundingClientRect();
      att.innerHTML = prevAtt; att.hidden = prevAttH;
      q.innerHTML = prevQ; q.hidden = prevQH;
      return { attBottom: ar.bottom, queueBottom: qr.bottom, boxTop: br.top, attH: ar.height, queueH: qr.height };
    })()`);
    assert.ok(rows.attH > 0 && rows.attBottom <= rows.boxTop + 1, "attachments row sits above composerBox");
    assert.ok(rows.queueH > 0 && rows.queueBottom <= rows.boxTop + 1, "queue chip sits above composerBox");
  });

  test("narrow window widths and UI scale settings keep full width and zero overlap", async () => {
    await setComposer(LONG_LINES);
    for (const width of [520, 360]) {
      await page.viewport(width, 800);
      await waitTwoFrames(page);
      const m = await measure();
      assert.equal(m.multi, true, `narrow ${width}px stays multi`);
      assert.ok(Math.abs(m.rightGapPx) <= 4, `narrow ${width}px rightGapPx=${m.rightGapPx.toFixed(1)}`);
      assert.equal(m.maxOverlapArea, 0, `narrow ${width}px zero overlap`);
      assert.ok(m.horizOverflow <= 1, `narrow ${width}px no horizontal overflow (${m.horizOverflow})`);
    }
    await page.viewport(1440, 900);
    await waitTwoFrames(page);

    for (const scale of ["1.2", "0.85", "1"]) {
      await page.evaluate(`document.documentElement.style.setProperty("--ui-scale", ${JSON.stringify(scale)}), true`);
      await waitTwoFrames(page);
      const m = await measure();
      assert.equal(m.multi, true, `scale ${scale} stays multi`);
      assert.ok(Math.abs(m.rightGapPx) <= 4, `scale ${scale} rightGapPx=${m.rightGapPx.toFixed(1)}`);
      assert.equal(m.maxOverlapArea, 0, `scale ${scale} zero overlap`);
    }
  });

  test("split-pane mini composer has no internal dead band or control overlap", async () => {
    const secondTid = demo.app.store.state.threads[1]?.id || tid;
    await page.evaluate(`window.__hmd.dock.move("chat:" + ${JSON.stringify(secondTid)}, "chat", "right"), true`);
    await page.waitFor(`!!document.querySelector(".chatpane .cp-form textarea")`, 6000);
    await page.evaluate(`(() => {
      const ta = document.querySelector(".chatpane .cp-form textarea");
      ta.value = ${JSON.stringify(LONG_LINES)};
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitTwoFrames(page);
    const cp = await page.evaluate(`(() => {
      const form = document.querySelector(".chatpane .cp-form");
      const ta = form.querySelector("textarea");
      const btn = form.querySelector("button[type=submit]");
      const tr = ta.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const ox = Math.max(0, Math.min(tr.right, br.right) - Math.max(tr.left, br.left));
      const oy = Math.max(0, Math.min(tr.bottom, br.bottom) - Math.max(tr.top, br.top));
      return { taWidth: tr.width, btnLeft: br.left, taRight: tr.right, overlap: ox * oy, hasOwnBorder: parseFloat(getComputedStyle(ta).borderRightWidth) > 0 };
    })()`);
    assert.equal(cp.hasOwnBorder, true, "mini composer textarea owns its own border box");
    assert.equal(cp.overlap, 0, "Send button never overlaps mini composer textarea");
    assert.ok(cp.btnLeft >= cp.taRight, "Send button sits outside to the right of textarea");
    assert.deepEqual(page.errors, []);
  });
});
