// v1.3.31 Sketchpad clipboard paste.
// Bug: the Sketchpad had no paste handler and its canvas could not take focus, so Ctrl+V landed in whatever had focus
// last — usually the chat box, whose own paste handler attached the image to chat instead of the drawing.
// Fix: focusable canvas (focused on draw + on opening the tab) and ONE root-scoped paste path (handleSketchPaste) that
// places the image as an undoable layer record, centered and fit to the canvas, kept by Attach (canvas.toDataURL).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  fitImageToCanvas, sketchImageFromClipboard, isTextEntry, handleSketchPaste, createVectorBoard,
} from "../web/sketchpad.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

// ---- tiny fakes (no browser): a recording 2D context + canvas
function fakeCanvas(w, h, log) {
  const ctx = new Proxy({}, {
    get: (t, k) => (k in t ? t[k] : (...args) => { log.push([k, ...args]); }),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const c = { width: w, height: h, getContext: () => ctx };
  c.ownerDocument = { createElement: () => fakeCanvas(w, h, log) };
  return c;
}
const pngFile = (type = "image/png") => ({ type, name: "shot.png" });
const clip = ({ items = [], files = [], data = {} } = {}) => ({ items, files, getData: (t) => data[t] || "" });
const el = (tagName, props = {}) => ({ nodeType: 1, tagName, ...props });
function pasteEvent(target, clipboardData) {
  return { target, clipboardData, defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
}
function sketchRoot(...inside) {
  const set = new Set(inside);
  return { isConnected: true, contains: (n) => set.has(n) };
}

test("fit: a large image shrinks to fit, keeps its aspect ratio, and is centered", () => {
  const r = fitImageToCanvas(2560, 1440, 1280, 760);
  assert.equal(r.scaled, true);
  assert.ok(r.w <= 1280 && r.h <= 760);
  assert.ok(Math.abs(r.w / r.h - 2560 / 1440) < 0.01, "aspect ratio kept");
  assert.equal(r.x, Math.floor((1280 - r.w) / 2)); assert.equal(r.y, Math.floor((760 - r.h) / 2));
  const tall = fitImageToCanvas(400, 3000, 1280, 760);
  assert.equal(tall.h, 760); assert.ok(tall.w < 400);
});

test("fit: an image that fits stays crisp 1:1 at an integer offset", () => {
  const r = fitImageToCanvas(301, 201, 1280, 760);
  assert.deepEqual(r, { x: 489, y: 279, w: 301, h: 201, scaled: false });
  assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y));
});

test("clipboard: image items, image files, and data URLs (text or HTML) are found; plain text and remote URLs are not", () => {
  const f = pngFile();
  assert.equal(sketchImageFromClipboard(clip({ items: [{ kind: "string", type: "text/plain" }, { kind: "file", type: "image/png", getAsFile: () => f }] })).file, f);
  assert.equal(sketchImageFromClipboard(clip({ files: [{ type: "text/plain" }, f] })).file, f);
  const url = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(sketchImageFromClipboard(clip({ data: { "text/plain": `  ${url}\n` } })).dataUrl, url);
  assert.equal(sketchImageFromClipboard(clip({ data: { "text/html": `<meta charset="utf-8"><img alt="x" src="${url}">` } })).dataUrl, url);
  assert.equal(sketchImageFromClipboard(clip({ data: { "text/plain": "hello world" } })), null);
  assert.equal(sketchImageFromClipboard(clip({ data: { "text/html": '<img src="https://example.com/a.png">' } })), null, "remote image would taint the canvas");
  assert.equal(sketchImageFromClipboard(null), null);
});

test("text entry detection: text inputs keep native paste; range / select / canvas do not", () => {
  assert.equal(isTextEntry(el("TEXTAREA")), true);
  assert.equal(isTextEntry(el("INPUT", { type: "text" })), true);
  assert.equal(isTextEntry(el("DIV", { isContentEditable: true })), true);
  assert.equal(isTextEntry(el("INPUT", { type: "range" })), false);
  assert.equal(isTextEntry(el("SELECT")), false);
  assert.equal(isTextEntry(el("CANVAS")), false);
  assert.equal(isTextEntry(el("TEXTAREA", { readOnly: true })), false);
});

test("paste an image on the Sketchpad: drawn on the canvas, one undo step, stroke count + export keep it", async () => {
  const log = []; const canvas = fakeCanvas(1280, 760, log);
  const board = createVectorBoard(canvas);
  const target = el("CANVAS"); const root = sketchRoot(target);
  const img = { width: 2560, height: 1440, id: "pasted" };
  const e = pasteEvent(target, clip({ items: [{ kind: "file", type: "image/png", getAsFile: () => pngFile() }] }));
  const p = handleSketchPaste(e, { root, board, decode: async () => img });
  assert.ok(p, "the Sketchpad took the paste");
  assert.equal(e.defaultPrevented, true); assert.equal(e.stopped, true, "no outer handler may also attach it to chat");
  assert.equal(await p, true);
  assert.equal(board.strokeCount, 1, "has-content state includes the pasted image");
  assert.equal(board.undoCount, 1);
  const rec = board.strokes.at(-1);
  assert.equal(rec.type, "image"); assert.equal(rec.img, img);
  assert.deepEqual({ x: rec.x, y: rec.y, w: rec.w, h: rec.h }, (({ x, y, w, h }) => ({ x, y, w, h }))(fitImageToCanvas(2560, 1440, 1280, 760)));
  const draws = log.filter((c) => c[0] === "drawImage" && c[1] === img);
  assert.ok(draws.length >= 1, "image drawn onto the layer that is composited into the exported canvas");
  assert.deepEqual(draws.at(-1).slice(2), [rec.x, rec.y, rec.w, rec.h]);

  // Light/Dark redraw keeps it; Undo removes it; Clear is undoable back to it.
  board.setDarkBoard(true); assert.equal(board.strokeCount, 1);
  assert.equal(board.undo(), true); assert.equal(board.strokeCount, 0);
  await handleSketchPaste(pasteEvent(target, clip({ files: [pngFile()] })), { root, board, decode: async () => img });
  board.clear(); assert.equal(board.strokeCount, 0);
  board.undo(); assert.equal(board.strokeCount, 1, "undoing Clear brings the pasted image back");
});

test("scoping: paste outside the Sketchpad, into a text input inside it, or with no image is NOT hijacked", () => {
  const board = createVectorBoard(fakeCanvas(1280, 760, []));
  const canvasEl = el("CANVAS"); const textIn = el("INPUT", { type: "text" }); const composer = el("TEXTAREA");
  const root = sketchRoot(canvasEl, textIn);
  const imageClip = () => clip({ files: [pngFile()] });
  const decode = async () => ({ width: 10, height: 10 });

  const outside = pasteEvent(composer, imageClip()); // chat box outside the Sketchpad (closed / unfocused Sketchpad)
  assert.equal(handleSketchPaste(outside, { root, board, decode }), null); assert.equal(outside.defaultPrevented, false);
  const text = pasteEvent(textIn, imageClip());
  assert.equal(handleSketchPaste(text, { root, board, decode }), null); assert.equal(text.defaultPrevented, false);
  const noImage = pasteEvent(canvasEl, clip({ data: { "text/plain": "just text" } }));
  assert.equal(handleSketchPaste(noImage, { root, board, decode }), null); assert.equal(noImage.defaultPrevented, false);
  assert.equal(board.strokeCount, 0); assert.equal(board.undoCount, 0);
});

test("a Sketchpad closed while the image decodes does not draw, and a decode failure reports without throwing", async () => {
  const board = createVectorBoard(fakeCanvas(1280, 760, []));
  const t = el("CANVAS"); const root = sketchRoot(t);
  const late = handleSketchPaste(pasteEvent(t, clip({ files: [pngFile()] })), {
    root, board, decode: async () => { root.isConnected = false; return { width: 5, height: 5 }; } });
  assert.equal(await late, false); assert.equal(board.strokeCount, 0);
  root.isConnected = true; let reported = null;
  const bad = handleSketchPaste(pasteEvent(t, clip({ files: [pngFile()] })), {
    root, board, decode: async () => { throw new Error("corrupt"); }, onError: (e) => { reported = e.message; } });
  assert.equal(await bad, false); assert.equal(reported, "corrupt"); assert.equal(board.undoCount, 0);
});

test("wiring: both Sketchpad surfaces use the root-scoped paste path; canvas is focusable; tab open focuses it", () => {
  const sp = read("web", "sketchpad.js"); const app = read("web", "app.js");
  assert.match(sp, /root\.addEventListener\("paste",[\s\S]{0,80}handleSketchPaste\(e, \{ root, board/);
  assert.match(sp, /dialog\.addEventListener\("paste",[\s\S]{0,40}handleSketchPaste\(e, \{ root: dialog, board/);
  assert.equal((sp.match(/<canvas [^>]*tabindex="0"/g) || []).length, 2, "panel + modal canvases are focusable");
  assert.equal((sp.match(/canvas\.focus\(\{ preventScroll: true \}\)/g) || []).length >= 2, true, "drawing focuses the canvas");
  assert.match(app, /if \(tab === "sketch" && prev !== tab\) sketchPanel\.focus\(\)/);
  // The Sketchpad must never install a document/window-wide paste hook, and the chat paste handlers stay element-scoped.
  for (const [name, src] of [["sketchpad.js", sp], ["app.js", app]]) {
    assert.doesNotMatch(src, /(?:document|window)\.addEventListener\(\s*["']paste/, `${name} has a global paste hook`);
  }
  assert.match(app, /composer\.addEventListener\("paste"/);
});
