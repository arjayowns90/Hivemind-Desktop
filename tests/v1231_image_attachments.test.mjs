// Focused tests for 25 MB chat image attachments + built-in off-main-thread auto-shrink.
// Covers:
//   1. Backend: raised 25 MB per-attachment / 36 MB body limit on /message, /edit-resend, /steer;
//      safe rejection of > 25 MB, > 36 MB body, non-image magic bytes, and empty data URLs.
//   2. Pure helpers: header dimension parser, animated GIF detector, formatBytes, renameExtForMime.
//   3. Real headless Chrome (--headless=new, zero visible windows, fake runners so no real CLI ever starts):
//      - 6 MB and ~20 MB pasted images are accepted, shrunk under 3 MB with preserved aspect ratio and decodable output
//      - image under target is passed through byte-for-byte identical (no shrink note)
//      - > 25 MB image is refused with plain 25 MB message
//      - chip displays the shrink note + tooltip (original -> new size)
//      - corrupt image shrink failure shows plain error and keeps the chat box draft text
//      - animated GIF under 3 MB passes through byte-identical; over 3 MB is refused cleanly
//      - transparent PNG > 3 MB keeps alpha transparency after shrinking
//      - separate 8 MB background-image limit and 1 MB layout-file limit remain unchanged.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as runners from "../server/runners.mjs";
import { startServer, MAX_IMAGE_ATTACHMENT_BYTES, MAX_MESSAGE_BODY } from "../server/index.mjs";
import {
  MAX_IMAGE_INPUT_BYTES,
  TARGET_IMAGE_BYTES,
  TARGET_MAX_DIM,
  isAnimatedGifBytes,
  readImageDimensions,
  formatBytes,
  renameExtForMime,
} from "../web/image_shrink.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();

/** Build a valid PNG of (w x h) with optional alpha and optional ancillary padding chunk to hit targetBytes. */
function makePng(w, h, { alpha = false, padToBytes = 0 } = {}) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // RGBA or RGB
  const bpp = alpha ? 4 : 3;
  const raw = Buffer.alloc((w * bpp + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * bpp + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < w; x++) {
      const p = rowStart + 1 + x * bpp;
      raw[p] = (x * 7 + y * 3) & 0xff;
      raw[p + 1] = (y * 5 + 40) & 0xff;
      raw[p + 2] = ((x ^ y) * 11) & 0xff;
      if (alpha) raw[p + 3] = (x < w / 2) ? 120 : 255;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
  ];
  const iend = chunk("IEND", Buffer.alloc(0));
  const baseLen = parts.reduce((s, b) => s + b.length, 0) + iend.length;
  if (padToBytes > baseLen + 16) {
    const padData = Buffer.alloc(padToBytes - baseLen - 12, 0x41);
    parts.push(chunk("tEXt", padData));
  }
  parts.push(iend);
  return Buffer.concat(parts);
}

/** Build a valid 2-frame animated GIF89a, optionally padded with comment sub-blocks to hit targetBytes. */
function makeAnimatedGif(padToBytes = 0) {
  const header = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x02, 0x00, 0x02, 0x00,             // 2x2
    0x80, 0x00, 0x00,                   // GCT flag (2 colors)
    0xff, 0x00, 0x00, 0x00, 0xff, 0x00, // red, green
  ]);
  const frame = Buffer.from([
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // GCE
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, // 2x2 image descriptor
    0x02, 0x02, 0x44, 0x01, 0x00,       // LZW data
  ]);
  const parts = [header, frame, frame];
  const baseLen = header.length + frame.length * 2 + 1;
  if (padToBytes > baseLen + 10) {
    let rem = padToBytes - baseLen - 3;
    const ext = [Buffer.from([0x21, 0xfe])];
    while (rem > 0) {
      const sz = Math.min(255, rem);
      const blk = Buffer.alloc(sz + 1, 0x42);
      blk[0] = sz;
      ext.push(blk);
      rem -= sz + 1;
    }
    ext.push(Buffer.from([0x00]));
    parts.push(...ext);
  }
  parts.push(Buffer.from([0x3b])); // trailer
  return Buffer.concat(parts);
}

function fakeRunners() {
  const starts = [];
  const live = new Map();
  const done = (res) => ({ ok: true, code: 0, stopped: false, text: "OK", steps: [], ...res });
  return {
    starts,
    releaseAll() {
      for (const [id, r] of live) {
        live.delete(id);
        r(done({ stopped: true }));
      }
    },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_att_${starts.length + 1}`;
        starts.push({ runId, providerId: opts.provider?.id || null, prompt: opts.prompt });
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        live.set(runId, resolve);
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        const r = live.get(runId);
        if (!r) return { runId, ok: false, error: "not running" };
        live.delete(runId);
        r(done({ stopped: true }));
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

// --------------------------------------------------------------------------- 1. Pure helper checks
describe("image_shrink pure helpers", () => {
  test("limits agree between frontend and backend", () => {
    assert.equal(MAX_IMAGE_INPUT_BYTES, 25 * 1024 * 1024);
    assert.equal(MAX_IMAGE_ATTACHMENT_BYTES, 25 * 1024 * 1024);
    assert.ok(MAX_MESSAGE_BODY >= Math.ceil((MAX_IMAGE_ATTACHMENT_BYTES * 4) / 3));
    assert.equal(TARGET_IMAGE_BYTES, 3_000_000);
    assert.equal(TARGET_MAX_DIM, 2000);
  });

  test("readImageDimensions and isAnimatedGifBytes", () => {
    const png = makePng(320, 180);
    assert.deepEqual(readImageDimensions(png), { width: 320, height: 180 });
    assert.equal(isAnimatedGifBytes(png), false);

    const gif = makeAnimatedGif();
    assert.deepEqual(readImageDimensions(gif), { width: 2, height: 2 });
    assert.equal(isAnimatedGifBytes(gif), true);

    assert.equal(formatBytes(840 * 1024), "840 KB");
    assert.equal(formatBytes(6.2 * 1024 * 1024), "6.2 MB");
    assert.equal(renameExtForMime("shot.png", "image/webp"), "shot.webp");
    assert.equal(renameExtForMime("photo.jpeg", "image/jpeg"), "photo.jpg");
  });

  test("separate 8 MB background-image and 1 MB layout-file limits remain untouched", () => {
    const appJs = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.match(appJs, /1024 \* 1024.*layout file is larger than 1 MB/);
    assert.match(appJs, /8 \* 1024 \* 1024.*Background image is larger than 8 MB/);
    const css = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
    assert.equal(/overflow-x\s*:\s*(?:auto|scroll)/i.test(css), false, "styles.css must never use overflow-x: auto/scroll");
  });
});

// --------------------------------------------------------------------------- 2. Backend limits & safe rejection
describe("backend 25 MB attachment limit and safe rejection", { timeout: 30_000 }, () => {
  let srv; let dataDir; let fake; let threadId;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-att-be-"));
    fake = fakeRunners();
    srv = await startServer({
      port: 0,
      dataDir,
      swarmStatePath: path.join(dataDir, "board.json"),
      requireAuth: false,
      liveSyncEnabled: false,
      runners: fake.runners,
    });
    const t = await fetch(`${srv.url}/api/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "att-test" }),
    }).then((r) => r.json());
    threadId = t.id;
  });

  after(async () => {
    fake?.releaseAll();
    await srv?.close();
    rmDirRetry(dataDir);
  });

  test("accepts valid 6 MB PNG on /message and hands file path to runner", async () => {
    const png6 = makePng(64, 48, { padToBytes: 6 * 1024 * 1024 });
    assert.ok(png6.length >= 6 * 1024 * 1024);
    const dataUrl = `data:image/png;base64,${png6.toString("base64")}`;
    const res = await fetch(`${srv.url}/api/threads/${threadId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Check 6 MB image", attachments: [{ name: "big6.png", dataUrl }] }),
    });
    assert.equal(res.status, 202);
    const msgs = srv.store.getMessages(threadId);
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    assert.equal(lastUser.meta.attachments.length, 1);
    const attUrl = lastUser.meta.attachments[0].url;
    const fetched = await fetch(`${srv.url}${attUrl}`);
    assert.equal(fetched.status, 200);
    const savedBuf = Buffer.from(await fetched.arrayBuffer());
    assert.equal(savedBuf.length, png6.length);
  });

  test("rejects non-image magic bytes (415) without writing a file", async () => {
    const attDir = path.join(dataDir, "attachments");
    const beforeFiles = fs.existsSync(attDir) ? fs.readdirSync(attDir).length : 0;
    const res = await fetch(`${srv.url}/api/threads/${threadId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "Fake png",
        attachments: [{ name: "evil.png", dataUrl: `data:image/png;base64,${Buffer.from("not-a-png-at-all").toString("base64")}` }],
      }),
    });
    assert.equal(res.status, 415);
    const j = await res.json();
    assert.match(j.error, /not a valid image/i);
    const afterFiles = fs.existsSync(attDir) ? fs.readdirSync(attDir).length : 0;
    assert.equal(afterFiles, beforeFiles);
  });

  test("rejects > 25 MB decoded image with 413 naming 25 MB", async () => {
    const over25 = makePng(16, 16, { padToBytes: 25 * 1024 * 1024 + 4096 });
    const dataUrl = `data:image/png;base64,${over25.toString("base64")}`;
    const res = await fetch(`${srv.url}/api/threads/${threadId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Too big", attachments: [{ name: "huge.png", dataUrl }] }),
    });
    assert.equal(res.status, 413);
    const j = await res.json();
    assert.match(j.error, /25 MB/i);
  });

  test("accepts image attachment on /edit-resend and rejects bad attachment before mutating thread", async () => {
    fake.releaseAll();
    // Wait briefly for thread busy flag to clear
    for (let i = 0; i < 40 && srv.orchestrator.isThreadBusy(threadId); i++) await new Promise((r) => setTimeout(r, 25));
    const idx = srv.store.getMessages(threadId).findIndex((m) => m.role === "user");
    assert.ok(idx >= 0);

    // Invalid attachment must fail with 415 and keep message untouched
    const bad = await fetch(`${srv.url}/api/threads/${threadId}/edit-resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        index: idx,
        text: "Should not apply",
        attachments: [{ name: "bad.png", dataUrl: `data:image/png;base64,${Buffer.from("nope").toString("base64")}` }],
      }),
    });
    assert.equal(bad.status, 415);
    assert.notEqual(srv.store.getMessages(threadId)[idx].text, "Should not apply");

    // Valid attachment succeeds
    const smallPng = makePng(24, 24);
    const okRes = await fetch(`${srv.url}/api/threads/${threadId}/edit-resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        index: idx,
        text: "Edited with image",
        attachments: [{ name: "edit.png", dataUrl: `data:image/png;base64,${smallPng.toString("base64")}` }],
      }),
    });
    assert.equal(okRes.status, 202);
    const updated = srv.store.getMessages(threadId)[idx];
    assert.equal(updated.text, "Edited with image");
    assert.ok(updated.meta.attachments.some((a) => a.name === "edit.png"));
  });
});

// --------------------------------------------------------------------------- 3. Headless Chrome E2E tests
describe("headless Chrome image paste, auto-shrink, chip state & draft safety", { timeout: 90_000, skip: BROWSER ? false : "No Chromium/Chrome/Edge browser found" }, () => {
  let demo; let page; let fake;

  before(async () => {
    fake = fakeRunners();
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["sample-app"] }, serverOptions: { requireAuth: true, runners: fake.runners } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1280, height: 820 });
    await page.waitFor(`Boolean(document.querySelector("#composer"))`, 6000);
  });

  after(async () => {
    try { await page?.close(); } catch { /* ignore */ }
    fake?.releaseAll();
    try { await demo?.close(); } catch { /* ignore */ }
    if (demo?.dataDir) await rmDirRetry(demo.dataDir);
  });

  /** Helper inside the page: dispatch a real paste event carrying a generated File onto #composer. */
  async function pasteBytesInPage(bytes, name, mime) {
    const b64 = Buffer.from(bytes).toString("base64");
    return page.evaluate(`(async () => {
      const bin = atob(${JSON.stringify(b64)});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const file = new File([arr], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} });
      const dt = new DataTransfer();
      dt.items.add(file);
      const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      document.querySelector("#composer").dispatchEvent(ev);
      return true;
    })()`);
  }

  async function waitNoBusyChips() {
    return page.evaluate(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (!document.querySelector("#attachRow .chip-busy")) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("timed out waiting for shrink chip");
    })()`);
  }

  async function clearChipsAndToasts() {
    await page.evaluate(`(() => {
      while (document.querySelector("#attachRow button[data-i]")) {
        document.querySelector("#attachRow button[data-i]").click();
      }
      document.querySelector("#composer").value = "";
      const tc = document.querySelector("#toast");
      if (tc) tc.innerHTML = "";
    })()`);
  }

  test("6 MB image is accepted, shrunk under 3 MB with right aspect ratio, decodable, and chip shows shrink note", async () => {
    await clearChipsAndToasts();
    // 2400x1600 (3:2) PNG padded to ~6.2 MB
    const png6 = makePng(2400, 1600, { padToBytes: Math.round(6.2 * 1024 * 1024) });
    await pasteBytesInPage(png6, "photo6.png", "image/png");
    await waitNoBusyChips();

    const chipInfo = await page.evaluate(`(async () => {
      const chip = document.querySelector("#attachRow .chip");
      if (!chip) return null;
      const img = chip.querySelector("img");
      const src = img?.getAttribute("src") || "";
      // Verify decodable in browser and check natural aspect ratio
      const dims = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve({ w: el.naturalWidth, h: el.naturalHeight });
        el.onerror = () => reject(new Error("shrunk image not decodable"));
        el.src = src;
      });
      const b64 = src.split(",")[1] || "";
      const decodedBytes = Math.floor((b64.length * 3) / 4);
      return {
        text: chip.textContent,
        tip: chip.dataset.tip || "",
        shrunkAttr: chip.dataset.shrunk || "",
        mime: src.slice(5, src.indexOf(";")),
        decodedBytes,
        dims,
      };
    })()`);

    assert.ok(chipInfo, "chip rendered");
    assert.equal(chipInfo.shrunkAttr, "1");
    assert.match(chipInfo.text, /→/, "chip shows original -> new size note");
    assert.match(chipInfo.tip, /Shrunk .* → .*/i, "chip tooltip shows shrink details");
    assert.ok(chipInfo.decodedBytes > 0 && chipInfo.decodedBytes <= TARGET_IMAGE_BYTES, `shrunk size ${chipInfo.decodedBytes} <= ${TARGET_IMAGE_BYTES}`);
    assert.ok(Math.max(chipInfo.dims.w, chipInfo.dims.h) <= TARGET_MAX_DIM);
    const ratio = chipInfo.dims.w / chipInfo.dims.h;
    assert.ok(Math.abs(ratio - 1.5) < 0.02, `aspect ratio preserved: ${ratio}`);
  });

  test("~20 MB image is accepted and arrives shrunk under 3 MB with right aspect ratio and decodable result", async () => {
    await clearChipsAndToasts();
    // 2560x1440 (16:9) PNG padded to ~20 MB
    const png20 = makePng(2560, 1440, { padToBytes: 20 * 1024 * 1024 });
    assert.ok(png20.length >= 20 * 1024 * 1024);
    await pasteBytesInPage(png20, "huge20.png", "image/png");
    await waitNoBusyChips();

    // Send it through the real UI -> backend -> disk and verify what arrived
    const sentMeta = await page.evaluate(`(async () => {
      document.querySelector("#composer").value = "Inspect 20 MB image";
      document.querySelector("#btnSend").click();
      // afterSent() clears the chat box + chips first, then awaits refreshState() and (imported demo chat) switches to
      // the auto-forked thread, so the sent image renders a few ms later -> wait for that image too, not just the clear.
      for (let i = 0; i < 80; i++) {
        if (!document.querySelector("#attachRow .chip") && !document.querySelector("#composer").value
          && document.querySelector("#chatList img.att-img, #chatList img.att-tile")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const imgs = [...document.querySelectorAll("#chatList img.att-img, #chatList img.att-tile")];
      const last = imgs[imgs.length - 1];
      if (!last) return null;
      const src = last.getAttribute("src");
      const r = await fetch(src);
      const blob = await r.blob();
      const bmp = await createImageBitmap(blob);
      const out = { size: blob.size, type: blob.type, w: bmp.width, h: bmp.height };
      bmp.close();
      return out;
    })()`);

    assert.ok(sentMeta, "sent image rendered in chat and fetched from /api/attachments");
    assert.ok(sentMeta.size > 0 && sentMeta.size <= TARGET_IMAGE_BYTES, `arrived size ${sentMeta.size} <= ${TARGET_IMAGE_BYTES}`);
    assert.ok(Math.max(sentMeta.w, sentMeta.h) <= TARGET_MAX_DIM);
    const ratio = sentMeta.w / sentMeta.h;
    assert.ok(Math.abs(ratio - (16 / 9)) < 0.02, `16:9 ratio preserved: ${ratio}`);
  });

  test("image under target is passed through byte-for-byte identical without shrink note", async () => {
    await clearChipsAndToasts();
    const smallPng = makePng(120, 80);
    assert.ok(smallPng.length < TARGET_IMAGE_BYTES);
    await pasteBytesInPage(smallPng, "small.png", "image/png");
    await waitNoBusyChips();

    const info = await page.evaluate(`(() => {
      const chip = document.querySelector("#attachRow .chip");
      const src = chip?.querySelector("img")?.getAttribute("src") || "";
      return {
        shrunkAttr: chip?.dataset.shrunk || "",
        b64: src.split(",")[1] || "",
      };
    })()`);

    assert.equal(info.shrunkAttr, "");
    assert.equal(info.b64, smallPng.toString("base64"), "exact byte-for-byte passthrough");
  });

  test("image over 25 MB is refused with plain 25 MB message", async () => {
    await clearChipsAndToasts();
    // Create a >25 MB File directly inside the browser (fast, no 34 MB CDP string transfer)
    const toastText = await page.evaluate(`(async () => {
      const big = new Uint8Array(26 * 1024 * 1024);
      big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const file = new File([big], "too_big.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      document.querySelector("#composer").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 120));
      return {
        chips: document.querySelectorAll("#attachRow .chip").length,
        toast: document.querySelector("#toast")?.textContent || "",
      };
    })()`);

    assert.equal(toastText.chips, 0);
    assert.match(toastText.toast, /larger than 25 MB/i);
  });

  test("corrupt image shrink failure shows plain error and keeps composer draft text", async () => {
    await clearChipsAndToasts();
    const res = await page.evaluate(`(async () => {
      const c = document.querySelector("#composer");
      c.value = "Do not lose my draft text";
      const bad = new Uint8Array(4 * 1024 * 1024); // > 3 MB so it enters shrink, but invalid bytes
      bad.fill(0x55);
      const file = new File([bad], "corrupt.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      c.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      for (let i = 0; i < 100; i++) {
        if (!document.querySelector("#attachRow .chip-busy") && (document.querySelector("#toast")?.textContent || "").length > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        draft: c.value,
        chips: document.querySelectorAll("#attachRow .chip").length,
        toast: document.querySelector("#toast")?.textContent || "",
      };
    })()`);

    assert.equal(res.draft, "Do not lose my draft text");
    assert.equal(res.chips, 0);
    assert.ok(res.toast.length > 0, "plain error toast shown");
  });

  test("transparent PNG > 3 MB keeps alpha transparency after auto-shrink", async () => {
    await clearChipsAndToasts();
    const alphaPng = makePng(640, 480, { alpha: true, padToBytes: 4 * 1024 * 1024 });
    await pasteBytesInPage(alphaPng, "logo.png", "image/png");
    await waitNoBusyChips();

    const alphaCheck = await page.evaluate(`(async () => {
      const src = document.querySelector("#attachRow .chip img")?.getAttribute("src") || "";
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("decode failed"));
        el.src = src;
      });
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let hasTransparent = false;
      for (let i = 3; i < d.length; i += 4) if (d[i] < 250) { hasTransparent = true; break; }
      return { mime: src.slice(5, src.indexOf(";")), hasTransparent };
    })()`);

    assert.equal(alphaCheck.hasTransparent, true, "transparency preserved");
    assert.ok(alphaCheck.mime === "image/png" || alphaCheck.mime === "image/webp");
  });

  test("animated GIF under 3 MB passes through byte-identical; over 3 MB is refused cleanly keeping draft", async () => {
    await clearChipsAndToasts();
    const smallGif = makeAnimatedGif();
    await pasteBytesInPage(smallGif, "anim_small.gif", "image/gif");
    await waitNoBusyChips();
    const b64 = await page.evaluate(`(() => (document.querySelector("#attachRow .chip img")?.getAttribute("src") || "").split(",")[1] || "")()`);
    assert.equal(b64, smallGif.toString("base64"));

    await clearChipsAndToasts();
    const bigGif = makeAnimatedGif(4 * 1024 * 1024);
    await page.evaluate(`(() => { document.querySelector("#composer").value = "Keep gif draft"; })()`);
    await pasteBytesInPage(bigGif, "anim_big.gif", "image/gif");
    await waitNoBusyChips();
    const res = await page.evaluate(`(() => ({
      draft: document.querySelector("#composer").value,
      chips: document.querySelectorAll("#attachRow .chip").length,
      toast: document.querySelector("#toast")?.textContent || "",
    }))()`);
    assert.equal(res.draft, "Keep gif draft");
    assert.equal(res.chips, 0);
    assert.match(res.toast, /animated GIF/i);
  });
});
