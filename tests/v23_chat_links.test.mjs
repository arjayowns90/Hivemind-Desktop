// v2.3 Settings › Chat Links: link classification, per-type click defaults / allowlist validation, the store round-trip,
// the Side Panel media endpoint (byte ranges) and the Settings / app wiring.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LINK_CLICK_TYPES, LINK_CLICK_OPTIONS, LINK_CLICK_DEFAULTS, classifyLinkTarget, normalizeLinkClick, linkClickAction, linkExtension, mediaKind,
} from "../web/link_click.js";
import { StateStore } from "../server/state_store.mjs";
import { parseByteRange, mediaTypeFor } from "../server/local_open.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("v2.3 chat link classification", () => {
  test("web, web PDF, images, attachments, data: images", () => {
    assert.equal(classifyLinkTarget("web", "https://example.com/docs"), "web");
    assert.equal(classifyLinkTarget("web", "https://example.com/guide.pdf?x=1#p2"), "pdf");
    assert.equal(classifyLinkTarget("image", "shots/a.png"), "image");
    assert.equal(classifyLinkTarget("image", "/api/attachments/ab12.webp"), "image");
    assert.equal(classifyLinkTarget("file", "C:/art/logo.svg"), "image");
    assert.equal(classifyLinkTarget("image", "data:image/png;base64,AAAA"), "image");
  });
  test("code, markdown, pdf, media, folders and other files", () => {
    for (const p of ["src/app.js", "server/index.mjs", "C:\\proj\\main.rs", "notes.txt", "build.log", "Makefile", "docs/README", ".gitignore", "config.yaml"]) assert.equal(classifyLinkTarget("file", p), "code", p);
    for (const p of ["README.md", "docs/guide.markdown", "a/b.mdx"]) assert.equal(classifyLinkTarget("file", p), "markdown", p);
    assert.equal(classifyLinkTarget("file", "C:/docs/spec.PDF"), "pdf");
    for (const p of ["clip.mp4", "talk.webm", "song.mp3", "memo.wav", "C:/v/movie.mov"]) assert.equal(classifyLinkTarget("file", p), "media", p);
    for (const p of ["C:/projects/game/", "src\\assets\\", "C:/projects/game", "assets"]) assert.equal(classifyLinkTarget("file", p), "folder", p);
    for (const p of ["setup.zip", "model.bin", "photo.psd"]) assert.equal(classifyLinkTarget("file", p), "other", p);
    assert.equal(classifyLinkTarget("file", ""), "other");
  });
  test("helpers: extension + media kind", () => {
    assert.equal(linkExtension("a/b/C.TXT?x#y"), "txt"); assert.equal(linkExtension("folder/"), ""); assert.equal(linkExtension(".env"), "");
    assert.equal(mediaKind("x.mp4"), "video"); assert.equal(mediaKind("x.flac"), "audio"); assert.equal(mediaKind("x.txt"), null);
  });
});

describe("v2.3 settings.linkClick defaults and validation", () => {
  test("defaults: web + PDF -> built-in Browser, image -> full-window viewer (v2.8.4), code / markdown / media -> Side Panel, folder / other -> Explorer", () => {
    assert.deepEqual({ ...LINK_CLICK_DEFAULTS }, { web: "browser", image: "lightbox", code: "side_panel", markdown: "side_panel", pdf: "browser", media: "side_panel", folder: "explorer", other: "explorer" });
    assert.deepEqual(LINK_CLICK_TYPES, ["web", "image", "code", "markdown", "pdf", "media", "folder", "other"]);
    for (const t of LINK_CLICK_TYPES) assert.ok(LINK_CLICK_OPTIONS[t].includes(LINK_CLICK_DEFAULTS[t]), t);
    assert.deepEqual([...LINK_CLICK_OPTIONS.image], ["side_panel", "lightbox", "default", "explorer"]);
    assert.deepEqual([...LINK_CLICK_OPTIONS.folder], ["explorer", "default"]);
  });
  test("normalize merges per type, resets with null, drops junk leniently and throws in strict mode", () => {
    const cur = normalizeLinkClick({ image: "side_panel" });
    assert.equal(cur.image, "side_panel"); assert.equal(cur.web, "browser");
    assert.equal(normalizeLinkClick({ web: "external" }, cur).image, "side_panel", "merges onto the current choice");
    assert.equal(normalizeLinkClick({ image: null }, cur).image, "lightbox", "null resets to the default");
    assert.deepEqual(normalizeLinkClick({ folder: "side_panel", bogus: "x" }), { ...LINK_CLICK_DEFAULTS }, "lenient: invalid entries ignored");
    assert.deepEqual(normalizeLinkClick("junk", { web: "rm -rf" }), { ...LINK_CLICK_DEFAULTS }, "corrupt base + patch -> defaults");
    assert.throws(() => normalizeLinkClick({ folder: "side_panel" }, undefined, { strict: true }), /linkClick\.folder must be one of explorer, default/);
    assert.throws(() => normalizeLinkClick({ exe: "default" }, undefined, { strict: true }), /unknown file type/);
    assert.throws(() => normalizeLinkClick([], undefined, { strict: true }), /must be an object/);
  });
  test("linkClickAction always returns an allowed action", () => {
    assert.equal(linkClickAction({}, "code"), "side_panel");
    assert.equal(linkClickAction({ linkClick: { code: "explorer" } }, "code"), "explorer");
    assert.equal(linkClickAction({ linkClick: { code: "lightbox" } }, "code"), "side_panel", "an action not allowed for the type falls back");
    assert.equal(linkClickAction(null, "nope"), "explorer", "unknown type -> other");
  });
  test("StateStore: defaults on a fresh store, strict PATCH, persisted across reloads, corrupt value repaired", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-linkclick-"));
    try {
      let s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
      assert.deepEqual(s.state.settings.linkClick, { ...LINK_CLICK_DEFAULTS });
      s.updateSettings({ linkClick: { pdf: "default", web: "external" } });
      assert.equal(s.state.settings.linkClick.pdf, "default"); assert.equal(s.state.settings.linkClick.image, "lightbox");
      assert.throws(() => s.updateSettings({ linkClick: { web: "side_panel" } }), /linkClick\.web must be one of browser, external/);
      assert.equal(s.state.settings.linkClick.web, "external", "a rejected patch changes nothing");
      s.flush?.(); s.close?.();
      s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
      assert.equal(s.state.settings.linkClick.pdf, "default"); assert.equal(s.state.settings.linkClick.web, "external");
      s.state.settings.linkClick = { web: 42, image: "side_panel" }; s.save(); s.flush?.(); s.close?.();
      s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
      assert.deepEqual(s.state.settings.linkClick, { ...LINK_CLICK_DEFAULTS, image: "side_panel" }, "corrupt entries repaired on load");
      s.close?.();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("v2.3 Side Panel media endpoint helpers", () => {
  test("only allowlisted audio / video types stream", () => {
    assert.equal(mediaTypeFor("C:/a/b.mp4"), "video/mp4"); assert.equal(mediaTypeFor("x.MP3"), "audio/mpeg");
    assert.equal(mediaTypeFor("x.exe"), null); assert.equal(mediaTypeFor("x.html"), null); assert.equal(mediaTypeFor("x.mp4.exe"), null);
  });
  test("byte ranges", () => {
    assert.equal(parseByteRange(undefined, 100), null); assert.equal(parseByteRange("bytes=-", 100), null);
    assert.deepEqual(parseByteRange("bytes=0-", 100), { start: 0, end: 99 });
    assert.deepEqual(parseByteRange("bytes=10-19", 100), { start: 10, end: 19 });
    assert.deepEqual(parseByteRange("bytes=90-500", 100), { start: 90, end: 99 });
    assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
    assert.equal(parseByteRange("bytes=100-", 100), "unsatisfiable"); assert.equal(parseByteRange("bytes=5-2", 100), "unsatisfiable");
  });
});

describe("v2.3 Chat Links wiring", () => {
  const app = read("web/app.js"); const set = read("web/settings_modal.js"); const sp = read("web/side_preview.js"); const idx = read("server/index.mjs");
  test("openLink classifies and dispatches to the configured action", () => {
    const body = app.slice(app.indexOf("function openLink("), app.indexOf("async function copyText("));
    for (const s of ["classifyLinkTarget(kind, target)", "linkClickAction(S.st?.settings, type)", "openInBuiltinBrowser(target)", "openExternal(target)", "openExplorer(target)", "openDefault(target)", "openLightbox(target, from)", "sidePreview.showImage(target)", "sidePreview.showMedia(", "openFileInSidePanel(target, type)"]) assert.ok(body.includes(s), s);
    assert.match(app, /sidePreview\.showMarkdown\(/); assert.match(app, /sidePreview\.showInfo\(/);
  });
  test("Side Panel renders video / audio players, Markdown and an info fallback with Explorer / Default app", () => {
    assert.match(sp, /<video class="sp-video" controls/); assert.match(sp, /<audio class="sp-audio" controls/);
    assert.match(sp, /function showMarkdown\(/); assert.match(sp, /function showInfo\(/);
    assert.match(sp, /showMedia, showMarkdown, showInfo/);
    assert.match(sp, /data-sp="explorer">📂 Show in Explorer<\/button><button type="button" class="btn sm" data-sp="default">/);
  });
  test("Settings › Chat Links: one dropdown per type, saved through /api/settings", () => {
    assert.match(set, /id: "window::links", sec: "window", label: "Chat Links"/);
    assert.match(set, /data-links-sec/); assert.match(set, /data-link-click="\$\{t\}"/);
    assert.match(set, /api\("\/api\/settings", \{ linkClick: \{ \[sel\.dataset\.linkClick\]: sel\.value \} \}\)/);
  });
  test("server streams media with ranges and nosniff, contained like the image preview", () => {
    const blk = idx.slice(idx.indexOf('p === "/api/file/media"'), idx.indexOf("// ---- v1.2.7 inline visualizations"));
    for (const s of ["containReadable(abs)", "mediaTypeFor(real)", "parseByteRange(req.headers.range, st.size)", "\"x-content-type-options\": \"nosniff\"", "206", "416"]) assert.ok(blk.includes(s), s);
  });
});
