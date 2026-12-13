// v1.2.18 Wave 3: Side Panel sketch & comment annotations, auto-queued to the next chat message.
//  - pure helpers (web/image_annotator.js): normalizePoint clamping, formatAnnotationNotes numbering / empty cases,
//    summarizeAnnotation, annotationFileName, cloneAnnotationState, renderStrokesToContext (pen / arrow / box /
//    numbered pins) against a recording mock 2D context
//  - static wiring: lightbox Annotate button, right-click menu item, hold / drag exclusions, chip + send wiring
//  - real headless Chrome: lightbox -> Annotate -> Side Panel tools; strokes queue ONE composer chip; comment pins;
//    undo / clear; chip re-opens the editable drawing; Send posts the flattened PNG + numbered comments, then clears
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  normalizePoint, formatAnnotationNotes, summarizeAnnotation, renderStrokesToContext, annotationFileName, cloneAnnotationState,
  hasAnnotation, flattenAnnotatedImage, strokeWidthFor, pinRadiusFor, pinTextColor, ANNO_COLORS, ANNO_TOOLS,
} from "../web/image_annotator.js";
import { BODY_DRAG_EXCLUDE, HOLD_EXCLUDE } from "../web/hold_move.js";
import { imageMenu } from "../web/menu_items.js";
import { normalizeItems, SEPARATOR } from "../web/context_menu.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Recording 2D context: every method call -> [name, ...args]; every property write -> ["set", key, value]. */
function mockCtx() {
  const calls = [];
  const state = {};
  const ctx = new Proxy(state, {
    get: (t, k) => (k === "calls" ? calls : k in t ? t[k] : (...a) => { calls.push([k, ...a]); }),
    set: (t, k, v) => { t[k] = v; calls.push(["set", k, v]); return true; },
  });
  return ctx;
}
const names = (ctx) => ctx.calls.filter((c) => c[0] !== "set").map((c) => c[0]);

// ====================================================================================== pure helpers
describe("web/image_annotator.js pure helpers", () => {
  test("normalizePoint maps into [0..1] and clamps outside / degenerate rects", () => {
    const r = { left: 100, top: 50, width: 200, height: 100 };
    assert.deepEqual(normalizePoint(200, 100, r), { x: 0.5, y: 0.5 });
    assert.deepEqual(normalizePoint(100, 50, r), { x: 0, y: 0 });
    assert.deepEqual(normalizePoint(300, 150, r), { x: 1, y: 1 });
    assert.deepEqual(normalizePoint(-500, 9999, r), { x: 0, y: 1 }, "clamped");
    assert.deepEqual(normalizePoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }), { x: 0, y: 0 }, "zero-size rect");
    assert.deepEqual(normalizePoint(NaN, 10, r), { x: 0, y: 0 });
    assert.deepEqual(normalizePoint(5, 5, null), { x: 0, y: 0 });
  });

  test("formatAnnotationNotes numbers comments like the pins; drawings only -> empty string", () => {
    assert.equal(formatAnnotationNotes("foo.png", [{ text: "Fix alignment here" }, { text: " Brighter glow " }]),
      "[Image annotations on foo.png]\n1. Fix alignment here\n2. Brighter glow");
    assert.equal(formatAnnotationNotes("foo.png", []), "");
    assert.equal(formatAnnotationNotes("foo.png", undefined), "");
    assert.equal(formatAnnotationNotes("foo.png", [{ text: "   " }]), "");
    assert.equal(formatAnnotationNotes("a.png", [{ text: "line one\r\nline two" }]), "[Image annotations on a.png]\n1. line one\n   line two", "multi-line comments stay under their number");
    assert.equal(formatAnnotationNotes("", [{ text: "x" }]), "[Image annotations on image]\n1. x");
  });

  test("summarizeAnnotation / hasAnnotation", () => {
    const s = [{ tool: "pen", points: [{ x: 0, y: 0 }] }];
    assert.equal(summarizeAnnotation(s, [{ text: "a" }, { text: "b" }]), "2 comments · sketch");
    assert.equal(summarizeAnnotation([], [{ text: "a" }]), "1 comment");
    assert.equal(summarizeAnnotation(s, []), "sketch");
    assert.equal(summarizeAnnotation([], []), "");
    assert.equal(summarizeAnnotation(null, [{ text: " " }]), "", "blank comments do not count");
    assert.equal(hasAnnotation(s, []), true); assert.equal(hasAnnotation([], []), false);
  });

  test("annotationFileName: annotated_<basename>.png, sanitized; data / blob URLs -> annotated_image.png", () => {
    assert.equal(annotationFileName("shots/foo.png"), "annotated_foo.png");
    assert.equal(annotationFileName("C:\\work\\My Shot (2).jpeg"), "annotated_My_Shot_2.png");
    assert.equal(annotationFileName("/api/attachments/img_abc.png"), "annotated_img_abc.png");
    assert.equal(annotationFileName("/api/file/preview?path=a.png"), "annotated_preview.png");
    assert.equal(annotationFileName("data:image/png;base64,AAAA"), "annotated_image.png");
    assert.equal(annotationFileName("blob:http://x/1"), "annotated_image.png");
    assert.equal(annotationFileName(""), "annotated_image.png");
    assert.match(annotationFileName("../../evil<>|name.png"), /^annotated_[\w.-]+\.png$/);
  });

  test("cloneAnnotationState validates + deep-copies (bad tools / colors / empty comments dropped, points clamped)", () => {
    const src = { strokes: [{ tool: "pen", color: "#38bdf8", points: [{ x: 2, y: -1 }], seq: 3 }, { tool: "laser", points: [{ x: 0, y: 0 }] }, { tool: "box", color: "hotpink", points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] }],
      comments: [{ id: "a", x: 0.5, y: 0.5, text: " hi ", color: "#ffffff" }, { id: "b", x: 0, y: 0, text: "" }] };
    const c = cloneAnnotationState(src);
    assert.equal(c.strokes.length, 2);
    assert.deepEqual(c.strokes[0].points, [{ x: 1, y: 0 }]);
    assert.equal(c.strokes[1].color, ANNO_COLORS[0], "unknown color -> red");
    assert.deepEqual(c.comments.map((x) => [x.id, x.text]), [["a", "hi"]]);
    c.strokes[0].points[0].x = 0.3; assert.equal(src.strokes[0].points[0].x, 2, "input untouched");
    assert.deepEqual(cloneAnnotationState(null), { strokes: [], comments: [] });
    assert.deepEqual(ANNO_COLORS, ["#ef4444", "#f5b301", "#38bdf8", "#ffffff"]);
    assert.deepEqual(ANNO_TOOLS, ["pen", "arrow", "box", "comment"]);
  });

  test("renderStrokesToContext: smooth pen with round caps / joins at the target resolution", () => {
    const ctx = mockCtx();
    renderStrokesToContext(ctx, 400, 200, [{ tool: "pen", color: "#38bdf8", points: [{ x: 0, y: 0 }, { x: 0.25, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 }] }], []);
    const sets = Object.fromEntries(ctx.calls.filter((c) => c[0] === "set").map((c) => [c[1], c[2]]));
    assert.equal(sets.lineCap, "round"); assert.equal(sets.lineJoin, "round"); assert.equal(sets.strokeStyle, "#38bdf8");
    assert.equal(sets.lineWidth, strokeWidthFor(400, 200));
    const n = names(ctx);
    assert.ok(n.includes("quadraticCurveTo"), "smoothed through midpoints");
    assert.deepEqual(ctx.calls.find((c) => c[0] === "moveTo"), ["moveTo", 0, 0]);
    const last = ctx.calls.filter((c) => c[0] === "lineTo").pop();
    assert.deepEqual(last, ["lineTo", 400, 200], "the stroke ends exactly at the last point, scaled to w x h");
    assert.equal(n.filter((x) => x === "stroke").length, 1);
    assert.equal(n.filter((x) => x === "save").length, n.filter((x) => x === "restore").length, "balanced save / restore");
    const dot = mockCtx(); renderStrokesToContext(dot, 100, 100, [{ tool: "pen", points: [{ x: 0.5, y: 0.5 }] }], []);
    assert.ok(names(dot).includes("arc") && names(dot).includes("fill"), "a single click draws a dot");
  });

  test("renderStrokesToContext: arrow = shaft + filled triangular head pointing at the drag end", () => {
    const ctx = mockCtx();
    renderStrokesToContext(ctx, 200, 200, [{ tool: "arrow", color: "#ef4444", points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }] }], []);
    const n = names(ctx);
    assert.equal(n.filter((x) => x === "stroke").length, 1, "shaft");
    assert.equal(n.filter((x) => x === "fill").length, 1, "head");
    const mv = ctx.calls.filter((c) => c[0] === "moveTo");
    assert.deepEqual(mv[0], ["moveTo", 0, 100], "shaft starts at the tail");
    assert.deepEqual(mv[1], ["moveTo", 200, 100], "head tip at the drag end");
    const shaftEnd = ctx.calls.find((c) => c[0] === "lineTo");
    assert.ok(shaftEnd[1] < 200 && Math.abs(shaftEnd[2] - 100) < 1e-9, "the shaft stops inside the head");
    const head = ctx.calls.filter((c) => c[0] === "lineTo").slice(1, 3);
    assert.ok(head.every(([, x]) => x < 200), "head wings trail behind the tip");
    assert.ok((head[0][2] - 100) * (head[1][2] - 100) < 0 && Math.abs(head[0][2] + head[1][2] - 200) < 1e-6, "symmetric wings on both sides of the shaft");
    assert.ok(n.includes("closePath"));
    const zero = mockCtx(); renderStrokesToContext(zero, 200, 200, [{ tool: "arrow", points: [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }] }], []);
    assert.ok(!names(zero).includes("stroke"), "a zero-length arrow draws nothing");
  });

  test("renderStrokesToContext: box = rounded rectangle (stroke + soft highlight fill), any drag direction", () => {
    const ctx = mockCtx();
    renderStrokesToContext(ctx, 100, 100, [{ tool: "box", color: "#f5b301", points: [{ x: 0.8, y: 0.9 }, { x: 0.2, y: 0.1 }] }], []);
    const n = names(ctx);
    assert.equal(n.filter((x) => x === "quadraticCurveTo").length, 4, "4 rounded corners");
    assert.ok(n.includes("fill") && n.includes("stroke"));
    const xs = ctx.calls.filter((c) => ["moveTo", "lineTo"].includes(c[0])).map((c) => c[1]);
    assert.ok(Math.min(...xs) >= 20 - 1e-9 && Math.max(...xs) <= 80 + 1e-9, "normalized to the top-left corner");
    const alphas = ctx.calls.filter((c) => c[0] === "set" && c[1] === "globalAlpha").map((c) => c[2]);
    assert.ok(alphas.some((a) => a > 0 && a < 0.3), "translucent highlight fill");
  });

  test("renderStrokesToContext: numbered comment pins 1, 2, ... at their points, readable ink", () => {
    const ctx = mockCtx();
    renderStrokesToContext(ctx, 300, 150, [], [{ x: 0.1, y: 0.2, text: "a", color: "#ef4444" }, { x: 0.9, y: 0.8, text: "b", color: "#ffffff" }]);
    const texts = ctx.calls.filter((c) => c[0] === "fillText");
    assert.deepEqual(texts.map((c) => c[1]), ["1", "2"]);
    const arcs = ctx.calls.filter((c) => c[0] === "arc");
    assert.deepEqual(arcs.map((c) => [Math.round(c[1]), Math.round(c[2]), c[3]]), [[30, 30, pinRadiusFor(300, 150)], [270, 120, pinRadiusFor(300, 150)]]);
    assert.equal(pinTextColor("#ffffff"), "#111318"); assert.equal(pinTextColor("#ef4444"), "#ffffff");
    const none = mockCtx(); renderStrokesToContext(none, 300, 150, [], [{ x: 0.5, y: 0.5, text: "x" }], { pins: false });
    assert.equal(none.calls.length, 0, "pins: false (the live overlay draws pins as DOM)");
    const bad = mockCtx(); renderStrokesToContext(bad, 0, 100, [{ tool: "pen", points: [{ x: 0, y: 0 }] }], []);
    assert.equal(bad.calls.length, 0, "a zero-size target draws nothing");
  });

  test("flattenAnnotatedImage: caps the longest side at maxDim, draws base + sketch, never throws on a tainted canvas", () => {
    const made = [];
    const doc = { createElement: () => { const ctx = mockCtx(); const c = { width: 0, height: 0, getContext: () => ctx, toDataURL: () => `data:image/png;base64,${made.length}`, ctx }; made.push(c); return c; } };
    const img = { naturalWidth: 4000, naturalHeight: 1000 };
    const r = flattenAnnotatedImage(img, [{ tool: "pen", points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }], [{ x: 0.5, y: 0.5, text: "hi" }], { doc });
    assert.deepEqual([r.width, r.height], [2048, 512]); assert.match(r.dataUrl, /^data:image\/png;base64,/);
    assert.deepEqual(made[0].ctx.calls.find((c) => c[0] === "drawImage"), ["drawImage", img, 0, 0, 2048, 512]);
    assert.ok(made[0].ctx.calls.some((c) => c[0] === "fillText" && c[1] === "1"), "numbered pin baked in");
    const small = flattenAnnotatedImage({ naturalWidth: 300, naturalHeight: 200 }, [], [], { doc, maxDim: 2048 });
    assert.deepEqual([small.width, small.height], [300, 200], "never upscaled");
    let n = 0;
    const taintDoc = { createElement: () => { const ctx = mockCtx(); return { getContext: () => ctx, toDataURL: () => { if (n++ === 0) throw new Error("SecurityError: tainted"); return "data:image/png;base64,QQ=="; } }; } };
    const t = flattenAnnotatedImage({ naturalWidth: 10, naturalHeight: 10 }, [], [], { doc: taintDoc });
    assert.equal(t.tainted, true); assert.equal(t.dataUrl, "data:image/png;base64,QQ==");
    assert.equal(flattenAnnotatedImage({ naturalWidth: 0 }, [], [], { doc }).dataUrl, "", "not loaded yet -> empty, no throw");
  });
});

// ====================================================================================== static wiring
describe("v1.2.18 Wave 3 static wiring", () => {
  const APP = read("web", "app.js"); const IDX = read("web", "index.html"); const CSS = read("web", "styles.css"); const SP = read("web", "side_preview.js");
  test("lightbox: subtle Annotate button right before × (data-lb-annotate) opens the Side Panel in annotation mode", () => {
    assert.match(IDX, /hidden><button type="button" class="lightbox-annotate" id="lightboxAnnotate" data-lb-annotate aria-label="[^"]+"[^>]*><svg[^>]*>[\s\S]*?<\/svg><span>Annotate<\/span><\/button><button type="button" class="lightbox-close" id="lightboxClose"/);
    assert.match(APP, /\$\("#lightboxAnnotate"\)\.addEventListener\("click", \(e\) => \{ e\.stopPropagation\(\); const t = lightboxTarget; closeLightbox\(\); if \(t\) annotateInSidePanel\(t\); \}\);/);
    assert.match(CSS, /\.lightbox-annotate \{ position: absolute; top: 14px; right: 58px;[^}]*background: rgba\(20, 22, 26, 0\.55\);/);
    assert.match(APP, /\$\("#lightbox"\)\.onclick = \(e\) => \{ if \(e\.target !== \$\("#lightboxImg"\)\) closeLightbox\(\); \};/, "plain clicks still close / open the viewer");
  });
  test("right-click menu keeps Explorer / Default app / Copy path and adds 'Annotate / Sketch in side panel'", () => {
    const calls = []; const ctx = new Proxy({}, { get: (_, k) => (...a) => calls.push([k, ...a]) });
    const items = normalizeItems(imageMenu("shots/a.png", ctx)).filter((i) => i !== SEPARATOR);
    const labels = items.map((i) => i.label);
    for (const l of ["Open in Side Panel", "Annotate / Sketch in side panel", "Open in File Explorer", "Open in Default app", "Copy path"]) assert.ok(labels.includes(l), l);
    items.find((i) => i.label === "Annotate / Sketch in side panel").action();
    assert.deepEqual(calls.pop(), ["annotateSidePanel", "shots/a.png"]);
    assert.match(APP, /annotateSidePanel: \(t\) => annotateInSidePanel\(t\)/);
  });
  test("drawing / typing a comment never starts a pane drag or press-and-hold", () => {
    for (const sel of [".sp-draw", ".sp-pin", ".sp-comment-pop", ".sp-anno-bar", ".sp-anno-list"]) {
      assert.ok(HOLD_EXCLUDE.split(/,\s*/).includes(sel), `HOLD_EXCLUDE ${sel}`);
      assert.ok(BODY_DRAG_EXCLUDE.split(/,\s*/).includes(sel), `BODY_DRAG_EXCLUDE ${sel}`);
    }
  });
  test("side_preview: wrap + canvas, tool bar, comment list, ResizeObserver, Ctrl+Z; app: one chip per target, send combines notes", () => {
    assert.match(SP, /<div class="sp-img-wrap"><img class="sp-img"/);
    assert.match(SP, /createImageAnnotator\(\{ wrap: body\.querySelector\("\.sp-img-wrap"\), img/);
    assert.match(SP, /new globalThis\.ResizeObserver\(/);
    assert.match(SP, /e\.key\.toLowerCase\(\) === "z"\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); annotator\.undo\(\);/);
    assert.match(APP, /const annotationEntry = \(t\) => S\.attachments\.find\(\(a\) => a\.annotationTarget != null && a\.annotationTarget === t\)/);
    assert.match(APP, /\.\.\.S\.attachments\.map\(a => a\.text \|\| a\.annotationNotes\)/);
    assert.match(APP, /const sentAtt = \[\.\.\.S\.attachments\];[\s\S]{0,400}attachments: outgoingAttachments\(sentAtt\)/);
    assert.match(APP, /\.map\(\(a\) => \(\{ name: a\.name, dataUrl: a\.dataUrl \}\)\)/, "drafts never leak editor state to the server");
    assert.match(CSS, /\.sp-img-wrap \{ position: relative; display: inline-block;/);
    assert.match(CSS, /body\[data-palette="light"\] \.sp-comment-pop \{/);
    assert.match(read("package.json"), /tests\/v1218_sketch_annotate\.test\.mjs/);
  });
  test("no personal data, paths or private references in the new files", () => {
    for (const f of ["web/image_annotator.js", "web/side_preview.js", "tests/v1218_sketch_annotate.test.mjs"]) {
      assert.doesNotMatch(read(f), /[A-Z]:\\\\Users\\\\|\/home\/[a-z]|\/Users\/[a-z]|@gmail\.com/, f);
    }
  });
});

// ====================================================================================== real headless Chrome
function makePng(w, h) { // a real RGBA PNG: soft gray-blue gradient (so a red stroke is easy to find in the output)
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([60 + Math.round((x / w) * 40), 80, 110 + Math.round((y / h) * 40), 255], y * (w * 4 + 1) + 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const BROWSER = findBrowser();
describe("v1.2.18 Wave 3 real headless Chrome: sketch & comment annotations", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let tid;
  const FILE = "anno_0123456789.png"; const TARGET = `/api/attachments/${FILE}`;
  const W = 1500; const H = 950;
  const LB = `document.getElementById("lightbox")`;
  const center = (sel) => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const clickSel = async (sel) => { await page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 4000); const c = await center(sel); await page.click(c.x, c.y); };
  const canvasRect = () => page.evaluate(`(() => { const r = document.querySelector("#sidePreview .sp-draw").getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  /** Drag on the drawing canvas from (fx0, fy0) to (fx1, fy1), fractions of the canvas. */
  const drag = async (fx0, fy0, fx1, fy1, steps = 8) => {
    const r = await canvasRect(); const P = (fx, fy) => [Math.round(r.l + fx * r.w), Math.round(r.t + fy * r.h)];
    const [x0, y0] = P(fx0, fy0);
    await page.hoverAt(x0, y0); await page.mouse("mousePressed", x0, y0);
    for (let i = 1; i <= steps; i++) { const [x, y] = P(fx0 + ((fx1 - fx0) * i) / steps, fy0 + ((fy1 - fy0) * i) / steps + (i % 2 ? 0.01 : 0)); await page.mouse("mouseMoved", x, y); }
    const [x1, y1] = P(fx1, fy1); await page.mouse("mouseReleased", x1, y1, { buttons: 0 });
    await sleep(60);
  };
  const clickCanvas = async (fx, fy) => { const r = await canvasRect(); await page.click(Math.round(r.l + fx * r.w), Math.round(r.t + fy * r.h)); await sleep(60); };
  const chips = () => page.evaluate(`[...document.querySelectorAll("#attachRow .chip.anno-chip")].map((c) => ({ sum: c.querySelector(".anno-sum").textContent, img: !!c.querySelector("img[src^='data:image/png']") }))`);
  const tool = (k) => clickSel(`#sidePreview [data-anno-tool="${k}"]`);
  const addComment = async (fx, fy, text, { viaEnter = false } = {}) => {
    await tool("comment"); await clickCanvas(fx, fy);
    await page.waitFor(`!!document.querySelector("#sidePreview .sp-comment-pop textarea") && document.activeElement === document.querySelector("#sidePreview .sp-comment-pop textarea")`, 3000);
    await page.evaluate(`document.querySelector("#sidePreview .sp-comment-pop textarea").value = ${JSON.stringify(text)}; true`);
    if (viaEnter) await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }).then(() => page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }));
    else await clickSel("#sidePreview .sp-comment-pop [data-scp='save']");
    await page.waitFor(`!document.querySelector("#sidePreview .sp-comment-pop")`, 3000);
  };

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(demo.dataDir, "attachments", FILE), makePng(320, 200));
    const st = demo.app.store;
    for (const w of st.state.workers) if (["working", "queued", "starting"].includes(w.status)) st.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    tid = st.addThread({ projectId: demo.projectId, title: "Annotate demo" }).id;
    st.addMessage(tid, { role: "user", text: "here is the screen", meta: { attachments: [{ name: "screen.png", url: TARGET }] } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: W, height: H });
    await page.openThread(tid);
    // record the outgoing /message payload (the request still goes to the real server)
    await page.evaluate(`(() => { window.__sent = []; const f = window.fetch; window.fetch = function (u, o) { if (/\\/api\\/threads\\/[^/]+\\/message$/.test(String(u)) && o?.body) window.__sent.push(JSON.parse(o.body)); return f.apply(this, arguments); }; return true; })()`);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("clicking a chat image still opens the full-window viewer, with a subtle Annotate button right next to ×", async () => {
    await clickSel("#chatList img.att-img");
    await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth === 320`, 6000);
    const s = await page.evaluate(`(() => { const a = document.getElementById("lightboxAnnotate"), x = document.getElementById("lightboxClose"); const ar = a.getBoundingClientRect(), xr = x.getBoundingClientRect(), lr = ${LB}.getBoundingClientRect();
      return { lb: [lr.width, lr.height], text: a.textContent.trim(), a: [ar.left, ar.top, ar.width, ar.height], x: [xr.left, xr.top, xr.width, xr.height], bg: getComputedStyle(a).backgroundColor, has: a.hasAttribute("data-lb-annotate"), side: !document.getElementById("sidePreview").hidden }; })()`);
    assert.deepEqual(s.lb, [W, H], "full window");
    assert.equal(s.text, "Annotate"); assert.equal(s.has, true); assert.equal(s.side, false, "Side Panel still closed");
    assert.ok(s.a[0] + s.a[2] <= s.x[0] && s.x[0] - (s.a[0] + s.a[2]) <= 16, `right next to ×: ${s.a} | ${s.x}`);
    assert.ok(Math.abs(s.a[1] + s.a[3] / 2 - (s.x[1] + s.x[3] / 2)) <= 1, "same row as ×");
    assert.ok(s.a[3] <= 36, "compact");
    assert.equal(s.bg, "rgba(20, 22, 26, 0.55)", "same semi-translucent chrome as ×");
  });

  test("Annotate closes the viewer and opens the Side Panel with the canvas + Pen / Arrow / Box / Comment, colors, Undo, Clear", async () => {
    await clickSel("#lightboxAnnotate");
    await page.waitFor(`${LB}.hidden && !document.getElementById("sidePreview").hidden && !!document.querySelector("#sidePreview .sp-draw") && document.querySelector("#sidePreview .sp-img").naturalWidth === 320`, 6000);
    await sleep(150);
    const s = await page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); const i = sp.querySelector(".sp-img").getBoundingClientRect(), c = sp.querySelector(".sp-draw").getBoundingClientRect();
      return { tools: [...sp.querySelectorAll("[data-anno-tool]")].map((b) => b.getAttribute("aria-label")), on: sp.querySelector("[data-anno-tool].on")?.dataset.annoTool,
        colors: [...sp.querySelectorAll("[data-anno-color]")].map((b) => b.dataset.annoColor), color: sp.querySelector("[data-anno-color].on")?.dataset.annoColor,
        undo: !!sp.querySelector("[data-anno='undo']"), clear: !!sp.querySelector("[data-anno='clear']"), title: sp.querySelector("#spTitle").textContent,
        img: [i.left, i.top, i.width, i.height], cv: [c.left, c.top, c.width, c.height], wrapPos: getComputedStyle(sp.querySelector(".sp-img-wrap")).position, headH: sp.querySelector(".sp-head").getBoundingClientRect().height }; })()`);
    assert.deepEqual(s.tools, ["Pen", "Arrow", "Box", "Comment"]); assert.equal(s.on, "pen");
    assert.deepEqual(s.colors, ["#ef4444", "#f5b301", "#38bdf8", "#ffffff"]); assert.equal(s.color, "#ef4444", "red by default");
    assert.ok(s.undo && s.clear); assert.equal(s.title, FILE);
    assert.equal(s.wrapPos, "relative");
    assert.deepEqual(s.cv.map(Math.round), s.img.map(Math.round), "canvas pixel-aligned to the image");
    assert.ok(s.img[2] > 320, "small images are fitted up to the panel for comfortable drawing");
    assert.ok(s.headH <= 44, "header not bloated");
    assert.deepEqual(await chips(), [], "nothing queued before the first stroke");
  });

  test("a stroke queues ONE composer chip; a second stroke updates the same chip; pane never drags", async () => {
    const panes = await page.evaluate(`window.__hmd.dock.visiblePanels().join(",")`);
    await drag(0.15, 0.2, 0.6, 0.5);
    await page.waitFor(`document.querySelectorAll("#attachRow .chip.anno-chip").length === 1`, 3000);
    let c = await chips();
    assert.deepEqual(c, [{ sum: "sketch", img: true }]);
    const url1 = await page.evaluate(`document.querySelector("#attachRow .anno-chip img").src`);
    await tool("arrow"); await drag(0.8, 0.8, 0.55, 0.55);
    await tool("box"); await drag(0.1, 0.6, 0.35, 0.9);
    c = await chips();
    assert.equal(c.length, 1, "still ONE chip after three strokes");
    assert.notEqual(await page.evaluate(`document.querySelector("#attachRow .anno-chip img").src`), url1, "thumbnail re-flattened");
    assert.equal(await page.evaluate(`document.querySelectorAll("#attachRow .chip").length`), 1);
    assert.equal(await page.evaluate(`window.__hmd.dock.visiblePanels().join(",")`), panes, "drawing never moved a pane");
    assert.equal(await page.evaluate(`document.querySelector("#sidePreview .sp-draw").width > 0 && document.querySelector("#sidePreview [data-anno-tool='box']").classList.contains("on")`), true);
  });

  test("Comment tool: click drops pin 1 + inline box; saving updates the chip to '1 comment · sketch' and the list", async () => {
    await addComment(0.7, 0.3, "Fix alignment here");
    const s = await page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); return { pins: [...sp.querySelectorAll(".sp-pin")].map((p) => p.textContent), list: [...sp.querySelectorAll(".sp-anno-row")].map((r) => r.textContent.replace("×", "").trim()), listShown: !sp.querySelector(".sp-anno-list").hidden }; })()`);
    assert.deepEqual(s.pins, ["1"]); assert.deepEqual(s.list, ["#1Fix alignment here"]); assert.equal(s.listShown, true);
    assert.deepEqual(await chips(), [{ sum: "1 comment · sketch", img: true }]);
    // the pin sits where the user clicked
    const pin = await center("#sidePreview .sp-pin"); const r = await canvasRect();
    assert.ok(Math.abs(pin.x - (r.l + 0.7 * r.w)) <= 2 && Math.abs(pin.y - (r.t + 0.3 * r.h)) <= 2, "pin at the click point");
    // Enter saves a second one; Escape cancels a third (nothing added, Side Panel stays open)
    await addComment(0.3, 0.7, "Brighter glow", { viaEnter: true });
    assert.deepEqual(await chips(), [{ sum: "2 comments · sketch", img: true }]);
    await clickCanvas(0.5, 0.15);
    await page.waitFor(`!!document.querySelector("#sidePreview .sp-comment-pop")`, 3000);
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitFor(`!document.querySelector("#sidePreview .sp-comment-pop")`, 3000);
    assert.equal(await page.evaluate(`document.getElementById("sidePreview").hidden`), false, "Escape in the comment box never closes the panel");
    assert.equal(await page.evaluate(`document.querySelectorAll("#sidePreview .sp-pin").length`), 2);
    // clicking a pin re-opens its comment for editing
    await clickSel(`#sidePreview .sp-pin[aria-label="Comment 1"]`);
    await page.waitFor(`document.querySelector("#sidePreview .sp-comment-pop textarea")?.value === "Fix alignment here"`, 3000);
    await page.evaluate(`document.querySelector("#sidePreview .sp-comment-pop textarea").value = "Fix the alignment here"; true`);
    await clickSel("#sidePreview .sp-comment-pop [data-scp='save']");
    await page.waitFor(`document.querySelector("#sidePreview .sp-anno-row .sp-anno-txt").textContent === "Fix the alignment here"`, 3000);
  });

  test("Undo pops the newest stroke / comment (button + Ctrl+Z); Clear removes the queued chip", async () => {
    await clickSel("#sidePreview [data-anno='undo']"); // newest = comment 2
    await page.waitFor(`document.querySelectorAll("#sidePreview .sp-pin").length === 1`, 3000);
    assert.deepEqual(await chips(), [{ sum: "1 comment · sketch", img: true }]);
    await page.evaluate(`document.getElementById("sidePreview").focus(); true`);
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 });
    await page.waitFor(`document.querySelectorAll("#sidePreview .sp-pin").length === 0`, 3000);
    assert.deepEqual(await chips(), [{ sum: "sketch", img: true }], "Ctrl+Z inside the Side Panel undid comment 1");
    assert.equal(await page.evaluate(`document.querySelector("#sidePreview .sp-anno-list").hidden`), true, "empty list hidden");
    await clickSel("#sidePreview [data-anno='clear']");
    await page.waitFor(`document.querySelectorAll("#attachRow .chip").length === 0 && document.getElementById("attachRow").hidden`, 3000);
  });

  test("the chip re-opens the exact drawing + pins; zoom keeps the canvas aligned; × on the chip drops the draft", async () => {
    await tool("pen"); await drag(0.2, 0.2, 0.4, 0.4);
    await addComment(0.5, 0.5, "keep me");
    await clickSel("#sidePreview [data-sp='close']");
    await page.waitFor(`document.getElementById("sidePreview").hidden`, 3000);
    await clickSel("#attachRow .anno-chip .anno-badge");
    await page.waitFor(`!document.getElementById("sidePreview").hidden && document.querySelectorAll("#sidePreview .sp-pin").length === 1 && document.querySelector("#sidePreview .sp-img").naturalWidth > 0`, 4000);
    assert.equal(await page.evaluate(`document.querySelector("#sidePreview .sp-anno-txt").textContent`), "keep me", "comments restored");
    await clickSel("#sidePreview [data-sp='zin']"); await sleep(250);
    const al = await page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); const i = sp.querySelector(".sp-img").getBoundingClientRect(), c = sp.querySelector(".sp-draw").getBoundingClientRect(); return { i: [i.left, i.top, i.width, i.height].map(Math.round), c: [c.left, c.top, c.width, c.height].map(Math.round), z: sp.querySelector("[data-sp-z]").textContent }; })()`);
    assert.notEqual(al.z, "Fit"); assert.deepEqual(al.c, al.i, "still pixel-aligned after a zoom step");
    await clickSel("#sidePreview [data-sp='fit']"); await sleep(150);
    // restored strokes still count: one more stroke keeps it ONE chip with "1 comment · sketch"
    const n0 = await page.evaluate(`document.querySelector("#attachRow .anno-chip img").src.length`);
    await tool("pen"); await drag(0.6, 0.1, 0.9, 0.2);
    assert.deepEqual(await chips(), [{ sum: "1 comment · sketch", img: true }]);
    assert.notEqual(await page.evaluate(`document.querySelector("#attachRow .anno-chip img").src.length`), n0, "the restored drawing grew by one stroke");
    await clickSel("#attachRow .anno-chip button[data-i]");
    await page.waitFor(`document.querySelectorAll("#attachRow .chip").length === 0 && document.querySelectorAll("#sidePreview .sp-pin").length === 0`, 3000);
  });

  test("right-click on a chat image -> 'Annotate / Sketch in side panel' opens annotation mode (other items intact)", async () => {
    await clickSel("#sidePreview [data-sp='close']");
    const c = await center("#chatList img.att-img");
    await page.evaluate(`document.querySelector("#chatList img.att-img").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${c.x}, clientY: ${c.y}, button: 2 })); true`);
    await page.waitFor(`!!document.querySelector(".ctx-menu")`, 3000);
    const labels = await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-label")].map((e) => e.textContent)`);
    for (const l of ["Annotate / Sketch in side panel", "Open in File Explorer", "Open in Default app", "Copy path"]) assert.ok(labels.includes(l), l);
    await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].find((e) => e.textContent.includes("Annotate / Sketch"))?.click(); true`);
    await page.waitFor(`!document.getElementById("sidePreview").hidden && !!document.querySelector("#sidePreview .sp-draw") && document.querySelector("#sidePreview .sp-img").naturalWidth > 0`, 4000);
    await sleep(120);
  });

  test("Send posts the flattened annotated PNG + numbered comments, then clears the chip and the draft", async () => {
    await tool("pen"); await drag(0.1, 0.5, 0.9, 0.5, 12);
    await addComment(0.5, 0.25, "Fix alignment here");
    await addComment(0.25, 0.75, "Brighter glow");
    assert.deepEqual(await chips(), [{ sum: "2 comments · sketch", img: true }]);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "", "no typed text: annotations alone can be sent");
    await clickSel("#btnSend");
    await page.waitFor(`window.__sent.length === 1`, 5000);
    const sent = await page.evaluate(`window.__sent[0]`);
    assert.equal(sent.text, `[Image annotations on ${FILE}]\n1. Fix alignment here\n2. Brighter glow`);
    assert.equal(sent.attachments.length, 1);
    assert.deepEqual(Object.keys(sent.attachments[0]).sort(), ["dataUrl", "name"], "only the wire fields");
    assert.equal(sent.attachments[0].name, "annotated_anno_0123456789.png");
    assert.match(sent.attachments[0].dataUrl, /^data:image\/png;base64,/);
    // the flattened PNG holds the base image (320 x 200), the red stroke and the numbered pins
    const px = await page.evaluate(`new Promise((res) => { const im = new Image(); im.onload = () => { const c = document.createElement("canvas"); c.width = im.width; c.height = im.height; const x = c.getContext("2d"); x.drawImage(im, 0, 0);
      const at = (fx, fy) => [...x.getImageData(Math.round(fx * im.width), Math.round(fy * im.height), 1, 1).data];
      const reddest = (fx, fy0, fy1) => { let best = [0, 0, 0, 0]; for (let fy = fy0; fy <= fy1; fy += 0.005) { const p = at(fx, fy); if (p[0] - p[2] > best[0] - best[2]) best = p; } return best; };
      res({ w: im.width, h: im.height, stroke: reddest(0.3, 0.44, 0.57), base: at(0.95, 0.05), pin: [-0.02, -0.01, 0.01, 0.02].map((d) => at(0.5 + d, 0.25 + d / 2)).reduce((m, p) => (p[0] - p[2] > m[0] - m[2] ? p : m)) }); }; im.src = window.__sent[0].attachments[0].dataUrl; })`);
    assert.deepEqual([px.w, px.h], [320, 200], "original resolution");
    assert.ok(px.stroke[0] > 200 && px.stroke[1] < 110 && px.stroke[2] < 110, `red stroke baked in: ${px.stroke}`);
    assert.ok(Math.abs(px.base[0] - 98) < 8 && Math.abs(px.base[1] - 80) < 8, `base image kept: ${px.base}`);
    assert.ok(px.pin[0] > 200, `numbered pin drawn: ${px.pin}`);
    await page.waitFor(`document.querySelectorAll("#attachRow .chip").length === 0 && document.getElementById("attachRow").hidden`, 4000);
    assert.equal(await page.evaluate(`document.querySelectorAll("#sidePreview .sp-pin").length + document.querySelectorAll("#sidePreview .sp-anno-row").length`), 0, "the open Side Panel starts fresh");
    // the server stored the annotated image with the message
    const msgs = demo.app.store.getMessages(tid);
    const m = msgs.filter((x) => x.role === "user").pop();
    assert.match(m.text, /^\[Image annotations on anno_0123456789\.png\]\n1\. Fix alignment here\n2\. Brighter glow$/);
    assert.equal(m.meta.attachments[0].name, "annotated_anno_0123456789.png");
    assert.match(m.meta.attachments[0].url, /^\/api\/attachments\/img_[\w]+\.png$/);
    // a fresh stroke after sending starts a NEW draft
    await tool("pen"); await drag(0.2, 0.2, 0.3, 0.3);
    assert.deepEqual(await chips(), [{ sum: "sketch", img: true }]);
    await clickSel("#sidePreview [data-anno='clear']");
    await page.waitFor(`document.querySelectorAll("#attachRow .chip").length === 0`, 3000);
  });

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});
