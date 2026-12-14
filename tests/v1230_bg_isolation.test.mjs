// v1.2.30 background layer isolation proof:
// When a chat pane has its own background (chat-level or project-level), ONLY that background is visible — the global
// background never bleeds through it, and dimming / panel opacity / blur apply over the chat background only.
// Synthetic flat RGB test PNGs in a temp folder only; headless Chrome (--headless=new), zero visible windows.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { rmDirRetry, findBrowser } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();

const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const pngChunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
function makeFlatPng(w, h, r, g, b) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * (w * 3 + 1) + 1 + x * 3;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

function decodePng(buf) {
  let pos = 8; let w = 0; let h = 0; let ct = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("latin1");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const rIn = y * (stride + 1) + 1;
    const rOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rIn + x];
      const a = x >= bpp ? out[rOut + x - bpp] : 0;
      const b = y > 0 ? out[rOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[rOut - stride + x - bpp] : 0;
      out[rOut + x] = (v + (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? ((a + b) >> 1) : paeth(a, b, c))) & 0xff;
    }
  }
  return {
    w, h,
    at(x, y) { const i = Math.round(y) * stride + Math.round(x) * bpp; return [out[i], out[i + 1], out[i + 2]]; },
  };
}

const waitTwoFrames = (page) => page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
const waitTransitionAndFrames = (page, ms = 500) => page.evaluate(`new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => r(true))), ${ms}))`);

test("styles.css never uses overflow-x: auto or overflow-x: scroll", () => {
  const css = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
  assert.ok(!/overflow-x\s*:\s*(auto|scroll)\b/i.test(css), "forbidden overflow-x rule");
});

describe("v1.2.30 chat / project / global background isolation (headless Chrome pixel proof)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let popPage; let tmpDir; let H;
  let tidBlue; let tidProjGreen; let tidGlobal; let pidA; let pidB;

  const post = (p, body) => fetch(`${demo.url}${p}`, { method: "POST", headers: H, body: JSON.stringify(body) });
  const shot = async (p, name) => {
    const file = path.join(tmpDir, `${name}.png`);
    await p.screenshot(file);
    return decodePng(fs.readFileSync(file));
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-bg-iso-"));
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["alpha-app", "beta-app"] }, serverOptions: { requireAuth: true } });
    H = { "x-hivemind-token": demo.app.accessToken, "content-type": "application/json" };
    const store = demo.app.store;
    pidA = store.state.projects[0].id;
    pidB = store.state.projects[1].id;
    tidBlue = store.addThread({ title: "Blue chat", projectId: pidA }).id;
    tidProjGreen = store.addThread({ title: "Green project chat", projectId: pidB }).id;
    tidGlobal = store.addThread({ title: "Global chat", projectId: pidA }).id;
    for (const id of [tidBlue, tidProjGreen, tidGlobal]) store.addMessage(id, { role: "user", text: "ok" });

    const redUrl = `data:image/png;base64,${makeFlatPng(16, 16, 255, 0, 0).toString("base64")}`;
    const blueUrl = `data:image/png;base64,${makeFlatPng(16, 16, 0, 0, 255).toString("base64")}`;
    const greenUrl = `data:image/png;base64,${makeFlatPng(16, 16, 0, 255, 0).toString("base64")}`;

    assert.equal((await post("/api/appearance/background", { dataUrl: redUrl })).status, 200);
    assert.equal((await post("/api/bg/panel-image", { scope: "thread", targetId: tidBlue, dataUrl: blueUrl })).status, 200);
    assert.equal((await post("/api/bg/panel-image", { scope: "project", targetId: pidB, dataUrl: greenUrl })).status, 200);
    assert.equal((await post("/api/settings", { appearance: { surface: "image", panelAlpha: 50, bgDim: 0, panelBlur: 0, bgScope: "app" } })).status, 200);

    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
  });

  after(async () => {
    if (popPage) await popPage.close();
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
    await rmDirRetry(tmpDir);
  });

  const samplePoints = () => page.evaluate(`JSON.stringify((() => {
    const chat = document.querySelector('#chatScroll').getBoundingClientRect();
    const head = document.querySelector('.dock-pane[data-active="chat"] > .dock-head')?.getBoundingClientRect();
    const side = document.querySelector('.dock-pane[data-active="threads"] > .dock-body').getBoundingClientRect();
    return {
      chatPt: { x: Math.round(chat.left + 40), y: Math.round(chat.bottom - 50) },
      headPt: head && head.height > 4 ? { x: Math.round(head.left + head.width * 0.5), y: Math.round(head.top + head.height * 0.5) } : null,
      sidePt: { x: Math.round(side.left + side.width * 0.5), y: Math.round(side.bottom - 50) },
    };
  })())`).then(JSON.parse);

  test("image + image (panelAlpha=50 & 84), dimming over chat only, project bg, and fallback to global", async () => {
    await page.openThread(tidBlue);
    await page.waitFor(`(() => { const b = document.querySelector('.dock-pane[data-active="chat"] > .dock-body'); return b && b.dataset.pbg === "image" && (b.dataset.bgsA === "in" || b.dataset.bgsB === "in"); })()`, 10000);
    await waitTransitionAndFrames(page, 550);

    const pts = await samplePoints();
    const img50 = await shot(page, "after_image_image_50");
    const chat50 = img50.at(pts.chatPt.x, pts.chatPt.y);
    const side50 = img50.at(pts.sidePt.x, pts.sidePt.y);
    // --bg is #18191c (24,25,28); at 50% panelAlpha over pure blue (0,0,255), R must be ~12 (zero red from global 255,0,0)
    assert.ok(chat50[0] <= 15, `chat pixel has no red bleed at 50% opacity: rgb(${chat50})`);
    assert.ok(chat50[2] >= 130, `chat pixel shows blue background at 50% opacity: rgb(${chat50})`);
    assert.ok(side50[0] >= 130 && side50[2] <= 25, `sidebar shows global red at 50% opacity: rgb(${side50})`);
    if (pts.headPt) {
      const head50 = img50.at(pts.headPt.x, pts.headPt.y);
      assert.ok(head50[0] <= 28, `chat pane header blocks global red: rgb(${head50})`);
    }

    // Default 84% panel opacity + 50% dimming applies over chat blue only
    assert.equal((await post("/api/settings", { appearance: { surface: "image", panelAlpha: 84, bgDim: 0, panelBlur: 0 } })).status, 200);
    await waitTransitionAndFrames(page, 250);
    const img84 = await shot(page, "after_image_image_84");
    const chat84 = img84.at(pts.chatPt.x, pts.chatPt.y);
    const side84 = img84.at(pts.sidePt.x, pts.sidePt.y);
    assert.ok(chat84[0] <= 23, `chat pixel has no red bleed at 84% opacity: rgb(${chat84})`);
    assert.ok(chat84[2] >= 55, `chat pixel shows blue at 84% opacity: rgb(${chat84})`);
    assert.ok(side84[0] >= 55, `sidebar shows global red at 84% opacity: rgb(${side84})`);

    assert.equal((await post("/api/settings", { appearance: { surface: "image", panelAlpha: 50, bgDim: 50, panelBlur: 0 } })).status, 200);
    await waitTransitionAndFrames(page, 250);
    const imgDim = await shot(page, "after_image_image_dim50");
    const chatDim = imgDim.at(pts.chatPt.x, pts.chatPt.y);
    assert.ok(chatDim[0] <= 15, `dimmed chat has no red bleed: rgb(${chatDim})`);
    assert.ok(chatDim[2] < chat50[2] - 40 && chatDim[2] > 50, `bgDim=50 dims chat blue only: rgb(${chatDim}) vs undimmed rgb(${chat50})`);

    // Project-level green background (no chat-level override)
    assert.equal((await post("/api/settings", { appearance: { surface: "image", panelAlpha: 50, bgDim: 0, panelBlur: 0 } })).status, 200);
    await page.openThread(tidProjGreen);
    await page.waitFor(`(() => { const b = document.querySelector('.dock-pane[data-active="chat"] > .dock-body'); return b && b.dataset.pbgSrc === "project" && (b.dataset.bgsA === "in" || b.dataset.bgsB === "in"); })()`, 10000);
    await waitTransitionAndFrames(page, 550);
    const imgProj = await shot(page, "after_project_green");
    const chatProj = imgProj.at(pts.chatPt.x, pts.chatPt.y);
    assert.ok(chatProj[0] <= 15 && chatProj[2] <= 20 && chatProj[1] >= 130, `project chat shows green only: rgb(${chatProj})`);

    // Chat with NO chat/project override shows global red
    await page.openThread(tidGlobal);
    await page.waitFor(`!document.querySelector('.dock-pane[data-active="chat"] > .dock-body')?.dataset.pbg`, 10000);
    await waitTwoFrames(page);
    const imgGlob = await shot(page, "after_chat_global_fallback");
    const chatGlob = imgGlob.at(pts.chatPt.x, pts.chatPt.y);
    assert.ok(chatGlob[0] >= 130 && chatGlob[2] <= 25, `chat without override shows global red: rgb(${chatGlob})`);
  });

  test("pattern + image, bgScope=chat isolation, blur on, and Window effect (Mica / Acrylic)", async () => {
    await page.openThread(tidBlue);
    await page.waitFor(`document.querySelector('.dock-pane[data-active="chat"] > .dock-body')?.dataset.pbg === "image"`, 10000);

    // Pattern + Image (global pattern, chat blue image) + bgScope="chat"
    assert.equal((await post("/api/settings", { appearance: { surface: "pattern", pattern: "hex", bgScope: "chat", panelAlpha: 50, bgDim: 0, panelBlur: 0 } })).status, 200);
    await waitTransitionAndFrames(page, 300);
    const patStyle = JSON.parse(await page.evaluate(`JSON.stringify({ bodyBg: getComputedStyle(document.querySelector('.dock-pane[data-active="chat"] > .dock-body')).backgroundImage, appBg: getComputedStyle(document.getElementById("appBg")).backgroundImage })`));
    assert.equal(patStyle.bodyBg, "none", "bgScope=chat pattern never paints under a chat override");
    assert.equal(patStyle.appBg, "none", "bgScope=chat keeps .app-bg clear");

    // Global image + Blur on (12px): backdrop-filter on .dock-pane disabled, .pbg-veil blurs only chat image, zero red bleed
    assert.equal((await post("/api/settings", { appearance: { surface: "image", bgScope: "app", panelAlpha: 50, bgDim: 0, panelBlur: 12 } })).status, 200);
    await waitTransitionAndFrames(page, 350);
    const blurInfo = JSON.parse(await page.evaluate(`JSON.stringify({ paneBf: getComputedStyle(document.querySelector('.dock-pane[data-active="chat"]')).backdropFilter, veilBf: getComputedStyle(document.querySelector('.dock-pane[data-active="chat"] > .dock-body > .pbg-veil')).backdropFilter })`));
    assert.equal(blurInfo.paneBf, "none", "chat pane with own bg does not blur .app-bg");
    assert.match(blurInfo.veilBf, /blur\(12px\)/, "veil applies panelBlur over chat background only");
    const pts = await samplePoints();
    const imgBlur = await shot(page, "after_blur_12");
    const chatBlur = imgBlur.at(pts.chatPt.x, pts.chatPt.y);
    assert.ok(chatBlur[0] <= 15 && chatBlur[2] >= 130, `blur on still has zero red bleed: rgb(${chatBlur})`);

    // Window effect (Mica / Acrylic) mode: body.win-effect-live
    assert.equal((await post("/api/settings", { appearance: { surface: "image", bgScope: "app", panelAlpha: 50, bgDim: 0, panelBlur: 0 } })).status, 200);
    await page.evaluate(`document.body.classList.add("win-effect-live"); true`);
    await waitTransitionAndFrames(page, 250);
    const imgMica = await shot(page, "after_win_effect");
    const chatMica = imgMica.at(pts.chatPt.x, pts.chatPt.y);
    const sideMica = imgMica.at(pts.sidePt.x, pts.sidePt.y);
    assert.ok(chatMica[0] <= 15 && chatMica[2] >= 130, `win-effect-live chat has zero red bleed: rgb(${chatMica})`);
    assert.ok(sideMica[0] >= 75, `win-effect-live sidebar still shows global red: rgb(${sideMica})`);
    await page.evaluate(`document.body.classList.remove("win-effect-live"); true`);
  });

  test("split view with two chat panes (blue vs green, global red) + popped-out chat window", async () => {
    await page.openThread(tidBlue);
    await page.waitFor(`document.querySelector('.dock-pane[data-active="chat"] > .dock-body')?.dataset.pbg === "image"`, 10000);
    // Open second docked chat pane ("chat:<tid>") in split view beside the main chat
    const opened = await page.evaluate(`window.__hmd.dock.move("chat:${tidProjGreen}", "chat", "right")`);
    assert.equal(opened, true, "second chat pane opened in split view");
    await page.waitFor(`(() => { const b = document.querySelector('.dock-pane[data-active="chat:${tidProjGreen}"] > .dock-body'); return b && b.dataset.pbg === "image" && (b.dataset.bgsA === "in" || b.dataset.bgsB === "in"); })()`, 10000);
    await waitTransitionAndFrames(page, 550);

    const splitPts = JSON.parse(await page.evaluate(`JSON.stringify((() => {
      const c1 = document.querySelector('#chatScroll').getBoundingClientRect();
      const c2 = document.querySelector('.dock-pane[data-active="chat:${tidProjGreen}"] .cp-list').getBoundingClientRect();
      const side = document.querySelector('.dock-pane[data-active="threads"] > .dock-body').getBoundingClientRect();
      return {
        c1: { x: Math.round(c1.left + 40), y: Math.round(c1.bottom - 50) },
        c2: { x: Math.round(c2.left + 40), y: Math.round(c2.bottom - 50) },
        side: { x: Math.round(side.left + side.width * 0.5), y: Math.round(side.bottom - 50) },
      };
    })())`));
    const imgSplit = await shot(page, "after_split_view");
    const p1 = imgSplit.at(splitPts.c1.x, splitPts.c1.y);
    const p2 = imgSplit.at(splitPts.c2.x, splitPts.c2.y);
    const ps = imgSplit.at(splitPts.side.x, splitPts.side.y);
    assert.ok(p1[0] <= 15 && p1[1] <= 16 && p1[2] >= 130, `split pane 1 shows blue only: rgb(${p1})`);
    assert.ok(p2[0] <= 15 && p2[1] >= 130 && p2[2] <= 20, `split pane 2 shows green only: rgb(${p2})`);
    assert.ok(ps[0] >= 130 && ps[2] <= 25, `sidebar still shows global red in split view: rgb(${ps})`);

    // Popped-out chat window (share the active thread via localStorage just like a real popout from the same origin)
    popPage = await openCdpPage(`${demo.url}/?popout=chat#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 900, height: 700 });
    await popPage.evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(tidBlue)}); location.reload(); true`);
    await popPage.waitFor(`(() => { const b = document.querySelector('.dock-pane[data-active="chat"] > .dock-body'); return b && b.dataset.pbg === "image" && (b.dataset.bgsA === "in" || b.dataset.bgsB === "in"); })()`, 15000);
    await waitTransitionAndFrames(popPage, 550);
    const popPt = JSON.parse(await popPage.evaluate(`JSON.stringify((() => {
      const c = document.querySelector('#chatScroll').getBoundingClientRect();
      return { x: Math.round(c.left + 40), y: Math.round(c.bottom - 50) };
    })())`));
    const imgPop = await shot(popPage, "after_popout_chat");
    const popRgb = imgPop.at(popPt.x, popPt.y);
    assert.ok(popRgb[0] <= 15 && popRgb[2] >= 130, `popped-out chat shows blue only, zero red bleed: rgb(${popRgb})`);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(popPage.errors, []);
  });
});
