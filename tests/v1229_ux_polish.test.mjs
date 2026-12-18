// v1.2.29 UX polish: attached images sit side by side along a row and wrap onto the next row once the row reaches
// the chat column width (user messages right-aligned above the bubble; native uploads AND imported chats).
// Real headless Chrome 1440x900 against the synthetic demo server (throwaway temp folders, never the real app data).
// The full-window proof screenshot goes to $HMD_V1229_PROOF_DIR / $HMD_PROOF_DIR (or the temp folder), never the repo.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage, WIDE_CHAT_JS } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CSS = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");

// ---- a tiny dependency-free PNG writer (RGB, a soft diagonal gradient + a few bars so screenshots look like screenshots)
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
export function makePng(w, h, [r0, g0, b0], [r1, g1, b1]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1); raw[row] = 0;
    const bar = y > h * 0.12 && y < h * 0.9 && (y % Math.max(8, Math.round(h / 9))) < Math.max(3, Math.round(h / 30));
    for (let x = 0; x < w; x++) {
      const t = (x / w + y / h) / 2; const o = row + 1 + x * 3;
      const lit = bar && x > w * 0.08 && x < w * (0.35 + ((y * 7) % 50) / 100) ? 0.55 : 0;
      raw[o] = Math.round(r0 + (r1 - r0) * t + (255 - r0) * lit); raw[o + 1] = Math.round(g0 + (g1 - g0) * t + (255 - g0) * lit); raw[o + 2] = Math.round(b0 + (b1 - b0) * t + (255 - b0) * lit);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

describe("v1.2.29 attached images: horizontal wrapping row (CSS contract)", () => {
  test("att-tiles is a wrapping flex row; large tiles get a bounded per-image width so 2-3 fit side by side", () => {
    assert.match(CSS, /\.att-tiles \{ display: flex; flex-direction: row; flex-wrap: wrap; justify-content: flex-end; align-items: flex-start; gap: 6px;/);
    assert.match(CSS, /\.att-tiles\.att-large \{ gap: 8px; max-width: 100%; \}/);
    assert.match(CSS, /\.att-tiles\.att-large > \.att-tile-link, \.att-tiles\.att-large > img \{[^}]*flex: 0 1 auto;[^}]*max-width: min\(280px, 100%\)/);
    assert.match(CSS, /\.att-tiles\.att-large img\.att-tile, \.att-tiles\.att-large img\.att-img \{[^}]*max-width: min\(280px, 100%\); max-height: 220px;/);
  });
});

describe("v1.2.29 attached images wrap along a row (real headless Chrome 1440x900)", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  test("2 images share one row; 5 images wrap onto a 2nd row; right-aligned; zero horizontal overflow; lightbox + focus intact", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    let page = null;
    try {
      const attDir = path.join(demo.dataDir, "attachments");
      fs.mkdirSync(attDir, { recursive: true });
      const palette = [[[37, 99, 235], [17, 24, 39]], [[245, 185, 66], [120, 53, 15]], [[16, 185, 129], [6, 78, 59]], [[236, 72, 153], [76, 5, 25]], [[139, 92, 246], [30, 27, 75]]];
      const sizes = [[1600, 900], [1280, 800], [900, 1200], [1920, 1080], [1024, 768]];
      const files = palette.map(([a, b], i) => { const f = `v1229_img_${i + 1}.png`; fs.writeFileSync(path.join(attDir, f), makePng(sizes[i][0], sizes[i][1], a, b)); return f; });
      const att = (f, i) => ({ name: `screenshot-${i + 1}.png`, url: `/api/attachments/${f}` });
      // native uploads (small tiles), an imported 2-image turn and an imported 5-image turn (large previews)
      demo.app.store.addMessage(demo.threadId, { role: "user", text: "Here are the two login screens side by side, can you compare the spacing?", meta: { imported: true, attachments: files.slice(0, 2).map(att) } });
      demo.app.store.addMessage(demo.threadId, { role: "queen", text: "The left one has 4px more padding under the title; I'll align both to the 16px grid.", meta: { providerId: "fable" } });
      demo.app.store.addMessage(demo.threadId, { role: "user", text: "And here's the full flow, all five steps. Make them consistent.", meta: { imported: true, attachments: files.map(att) } });
      demo.app.store.addMessage(demo.threadId, { role: "queen", text: "Got it: unifying the header height, button radius and field spacing across all five steps.", meta: { providerId: "fable" } });
      demo.app.store.addMessage(demo.threadId, { role: "user", text: "Quick pasted ones too", meta: { attachments: files.slice(0, 4).map(att) } });

      page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
      await page.evaluate(WIDE_CHAT_JS);
      // the chat rests near the newest turn, so the oldest tiles sit above the nested scroller where loading="lazy"
      // never fetches them: flip the tiles to eager (re-applied each poll, survives a re-render) before measuring
      await page.waitFor(`(() => { const imgs = [...document.querySelectorAll("#chatList .att-tiles img")]; for (const i of imgs) if (i.loading !== "eager") i.loading = "eager"; return document.querySelectorAll("#chatList .att-tiles.att-large").length === 2 && imgs.every((i) => i.complete && i.naturalWidth > 0); })()`, 20000);
      await page.evaluate(`(() => { document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); const t = document.getElementById("tooltip"); if (t) t.hidden = true; return true; })()`);
      await sleep(400);

      const geo = `(() => { const out = [];
        for (const box of document.querySelectorAll("#chatList .att-tiles")) {
          const b = box.getBoundingClientRect(), chat = document.getElementById("chatList").getBoundingClientRect(), msg = box.closest(".msg").getBoundingClientRect();
          const imgs = [...box.querySelectorAll("img")].map((i) => { const r = i.getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; });
          out.push({ large: box.classList.contains("att-large"), dir: getComputedStyle(box).flexDirection, wrap: getComputedStyle(box).flexWrap, boxW: b.width, boxRight: b.right, chatRight: chat.right - parseFloat(getComputedStyle(document.getElementById("chatList")).paddingRight), msgRight: msg.right, scrollW: box.scrollWidth, clientW: box.clientWidth, imgs });
        }
        const sc = document.getElementById("chatScroll"); return { boxes: out, chatOverflow: sc.scrollWidth - sc.clientWidth, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`;
      const g = await page.evaluate(geo);
      const [two, five, small] = g.boxes;
      assert.equal(g.boxes.length, 3);
      for (const b of g.boxes) { assert.equal(b.dir, "row"); assert.equal(b.wrap, "wrap"); assert.ok(b.scrollW <= b.clientW + 1, `no overflow inside the tile row (${b.scrollW} > ${b.clientW})`); assert.ok(b.boxRight <= b.msgRight + 1, "tile row stays inside the message"); }
      assert.ok(g.chatOverflow <= 0 && g.docOverflow <= 0, `zero horizontal overflow (chat ${g.chatOverflow}, doc ${g.docOverflow})`);

      // (1) two large images on the SAME row, the 2nd right of the 1st
      assert.equal(two.large, true); assert.equal(two.imgs.length, 2);
      const [a, b] = two.imgs;
      assert.ok(Math.abs(a.top - b.top) < 8, `2 images share a row (tops ${a.top} / ${b.top})`);
      assert.ok(b.left >= a.right - 2, `2nd image sits to the right of the 1st (${b.left} >= ${a.right})`);
      assert.ok(a.w >= 150 && a.h >= 80, `single tiles stay generous (${a.w}x${a.h})`);
      assert.ok(Math.abs(b.right - two.msgRight) <= 2, `right-aligned above the user bubble (${b.right} vs ${two.msgRight})`);

      // (2) five large images: several per row, then wrap onto a second row within the chat column
      assert.equal(five.large, true); assert.equal(five.imgs.length, 5);
      const first = five.imgs[0], last = five.imgs[4];
      assert.ok(Math.abs(five.imgs[1].top - first.top) < 8, "the 2nd image is still on the first row");
      assert.ok(last.top > first.top + 40, `the 5th image wrapped onto a later row (${last.top} vs ${first.top})`);
      const rows = new Set(five.imgs.map((i) => Math.round(i.top / 20))).size;
      assert.ok(rows >= 2 && rows <= 3, `wrapped into 2-3 rows (${rows})`);
      for (const i of five.imgs) assert.ok(i.right <= five.msgRight + 1 && i.left >= 0, "every image within the chat column");

      // (3) native small tiles stay one tidy row of 52px squares
      assert.equal(small.large, false);
      assert.ok(small.imgs.every((i) => Math.abs(i.w - 52) <= 1 && Math.abs(i.h - 52) <= 1 && Math.abs(i.top - small.imgs[0].top) < 2), "4 small 52px tiles on one row");

      // (4) lightbox + keyboard focus ring still work on a large tile
      const ring = await page.evaluate(`(() => { const i = document.querySelector("#chatList .att-tiles.att-large img.att-img"); i.focus(); const cs = getComputedStyle(i); return { focused: document.activeElement === i, outline: cs.outlineStyle, cursor: cs.cursor }; })()`);
      assert.equal(ring.focused, true); assert.ok(["pointer", "zoom-in"].includes(ring.cursor), `clickable cursor (${ring.cursor})`);
      const p = await page.evaluate(`(() => { const r = document.querySelectorAll("#chatList .att-tiles.att-large img.att-img")[1].getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      // bring the 2-image turn into view before clicking
      await page.evaluate(`(() => { document.querySelectorAll("#chatList .att-tiles.att-large")[0].scrollIntoView({ block: "center" }); return true; })()`); await sleep(250);
      const p2 = await page.evaluate(`(() => { const r = document.querySelectorAll("#chatList .att-tiles.att-large img.att-img")[1].getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      assert.ok(p && p2);
      await page.click(p2.x, p2.y);
      await page.waitFor(`(() => { const lb = document.querySelector(".lightbox, #lightbox, [data-lightbox]"); return !!lb && !lb.hidden && getComputedStyle(lb).display !== "none"; })()`, 4000);
      await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
      await sleep(300);

      // (5) full-window proof: scroll so both image turns are in view
      await page.evaluate(`(() => { document.querySelectorAll("#chatList .att-tiles.att-large")[0].closest(".msg").scrollIntoView({ block: "start" }); document.getElementById("chatScroll").scrollBy(0, -14); const t = document.getElementById("tooltip"); if (t) t.hidden = true; document.activeElement?.blur?.(); return true; })()`);
      await page.hoverAt(5, 5); await sleep(400);
      const proofDir = process.env.HMD_V1229_PROOF_DIR || process.env.HMD_PROOF_DIR || os.tmpdir();
      const shot = await page.screenshot(path.join(proofDir, "v1229_img_row_proof.png"));
      const png = fs.readFileSync(shot);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900], "full-window 1440x900 PNG");
      console.log(`# 2-up row: ${Math.round(a.w)}x${Math.round(a.h)} + ${Math.round(b.w)}x${Math.round(b.h)} | 5 images in ${rows} rows (box ${Math.round(five.boxW)}px) | proof ${shot}`);
      assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), [], "no page errors");
    } finally {
      const removed = await page?.close();
      assert.notEqual(removed, false, "temp Chrome profile removed");
      try { await demo.close(); } catch { /* closed */ }
      await rmDirRetry(demo.dataDir);
    }
  });
});
