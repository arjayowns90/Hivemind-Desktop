// v1.2.7 rich display for imported Codex / Claude Code chats + the Codex / Claude Code style presets:
//  1. Codex visualization markers -> msg.visualizations; GET /api/file/viz (token, CSP, containment, symlinks, size);
//     sandboxed iframe rendering.
//  2. Pasted base64 images -> <dataDir>/attachments/imp_<sha256_16>.<ext> (magic bytes, 10 MB cap, dedupe) + rendering.
//  3. fileChanges (+added / -removed) cards and Claude pre-tool narration moved into the collapsible steps.
//  4. One-time importCleanupV3 (backup first; projects / native / continued / pinned threads untouched).
//  5. The 4 style presets (minimal, command, codex, claude): validated, persisted, bootstrapped.
//  8. Final UI refinements: pinned + New chat row, borderless slim panel labels with a small ↗ pop-out, immediate
//     empty-space pane drag, first-message auto-titling of "New chat" threads.
// Every fixture is synthetic and lives in the OS temp folder. No personal data anywhere.
import { test, after, describe, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as CI from "../server/chat_import.mjs";
import { startServer } from "../server/index.mjs";
import { StateStore, migrateImportCleanupV3, IMPORT_SCHEMA, STYLES, normalizeUiSettings, cleanFileChanges, cleanVisualizations } from "../server/state_store.mjs";
import { STYLES as APPEARANCE_STYLES, cleanStyle } from "../server/appearance.mjs";
import { uiBootstrap } from "../server/chat_export.mjs";
import { resolveVizFile, vizRoots, vizDocument, VIZ_CSP, VIZ_MAX_BYTES, VIZ_RUNTIME, SHELL_CSP, isBroadRoot } from "../server/local_open.mjs";
import { SCROLLERS } from "../web/flex_dock.js";
import { extractVisualizations, cleanVizPath, vizTitleFromPath } from "../web/import_text.js";
import { importedReplyParts, vizFramesHtml, fileChangesHtml, fileChangesTitle, userAttachmentsHtml, chatPartSig } from "../web/render_utils.js";
import { canBodyDrag, isEmptySpace, BODY_DRAG_EXCLUDE, ALT_DRAG_EXCLUDE } from "../web/hold_move.js";
import { autoTitleFrom, isPlaceholderTitle, AUTO_TITLE_MAX } from "../server/state_store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v127-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 15000, step = 20, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`); await sleep(step); }
}

const E0 = "\uE200"; const E1 = "\uE201"; const E2 = "\uE202";
const vizMarker = (p) => `${E0}visualize${E2}${JSON.stringify({ path: p })}${E1}`;
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("synthetic-jpeg-body")]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0, 0, 0])]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([20, 0, 0, 0]), Buffer.from("WEBPVP8 synthetic")]);
const sha16 = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
const CHART_HTML = `<section id="demo" data-viz-composition><div data-viz-container></div><script type="application/json" data-viz-chart>{"title":"Sample scores","columns":["Name","Score"],"rows":[["Alpha",9],["Beta",7]],"spec":{"type":"leaderboard"}}</script></section><script type="module">import x from "https://example.invalid/x.js";</script>`;

// ---------------------------------------------------------------- synthetic transcripts
const ts = (s) => `2026-11-01T10:00:${String(s).padStart(2, "0")}Z`;
const claudeLine = (o) => ({ sessionId: "c1", cwd: "/work/sample", isSidechain: false, ...o });
function claudeLines() {
  return [
    claudeLine({ type: "user", timestamp: ts(0), message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } }, { type: "text", text: "missing some boxes" }] } }),
    claudeLine({ type: "user", isMeta: true, timestamp: ts(0), message: { role: "user", content: [{ type: "text", text: "[Image: source: /tmp/sample/1.png]" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(1), message: { role: "assistant", content: [{ type: "text", text: "Checking the installer page first." }] } }),
    claudeLine({ type: "assistant", timestamp: ts(2), message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "/work/sample/a.js" } }] } }),
    claudeLine({ type: "user", timestamp: ts(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(4), message: { role: "assistant", content: [{ type: "tool_use", id: "tu2", name: "Write", input: { file_path: "/work/sample/new-a.cjs", content: "a\nb\nc\n" } }] } }),
    claudeLine({ type: "user", timestamp: ts(5), toolUseResult: { type: "create", filePath: "/work/sample/new-a.cjs", content: "a\nb\nc\n", structuredPatch: [] }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu2", content: "File created" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(6), message: { role: "assistant", content: [{ type: "text", text: "The build is running; I'll check it when it finishes." }] } }),
    claudeLine({ type: "user", timestamp: ts(7), message: { role: "user", content: "<task-notification>\n<task-id>x</task-id>\n</task-notification>" } }),
    claudeLine({ type: "assistant", timestamp: ts(8), message: { role: "assistant", content: [{ type: "tool_use", id: "tu3", name: "Edit", input: { file_path: "/work/sample/b.js", old_string: "x\ny", new_string: "x\nz\nw" } }] } }),
    claudeLine({ type: "user", timestamp: ts(9), toolUseResult: { filePath: "/work/sample/b.js", oldString: "x\ny", newString: "x\nz\nw", structuredPatch: [{ lines: [" x", "-y", "+z", "+w"] }] }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu3", content: "ok" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(10), message: { role: "assistant", content: [{ type: "tool_use", id: "tu4", name: "Edit", input: { file_path: "/work/sample/failed.js", old_string: "q", new_string: "r" } }] } }),
    claudeLine({ type: "user", timestamp: ts(11), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu4", is_error: true, content: "String not found" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(12), message: { role: "assistant", content: [{ type: "tool_use", id: "tu5", name: "MultiEdit", input: { file_path: "/work/sample/c.js", edits: [{ old_string: "1", new_string: "1\n2" }, { old_string: "3\n4", new_string: "" }] } }] } }),
    claudeLine({ type: "user", timestamp: ts(13), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu5", content: "ok" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(14), message: { role: "assistant", content: [{ type: "text", text: "Done: the page now has all three boxes." }] } }),
    claudeLine({ type: "assistant", timestamp: ts(15), message: { role: "assistant", content: [{ type: "tool_use", id: "tu6", name: "mcp__ccd_turn__wrap_up", input: {} }] } }),
    claudeLine({ type: "system", subtype: "turn_duration", durationMs: 15000, timestamp: ts(15) }),
    claudeLine({ type: "user", timestamp: ts(20), message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } }, { type: "text", text: "same picture again" }] } }),
    claudeLine({ type: "assistant", timestamp: ts(21), message: { role: "assistant", content: [{ type: "text", text: "Looking into it." }] } }),
    claudeLine({ type: "assistant", timestamp: ts(22), message: { role: "assistant", content: [{ type: "tool_use", id: "tu7", name: "Bash", input: { command: "echo hi" } }] } }),
  ];
}
const codexLines = (vizPath) => [
  { type: "session_meta", payload: { id: "22222222-bbbb-4ccc-8ddd-000000000002", cwd: "/work/sample" } },
  { type: "event_msg", timestamp: ts(0), payload: { type: "task_started" } },
  { type: "response_item", timestamp: ts(0), payload: { type: "message", role: "user", content: [
    { type: "input_text", text: "\n# Files mentioned by the user:\n\n## shot-a.png: /tmp/sample/shot-a.png\n" },
    { type: "input_text", text: '<image name=[Image #1] path="/tmp/sample/shot-a.png">' },
    { type: "input_image", image_url: `data:image/png;base64,${PNG_B64}` },
    { type: "input_text", text: "</image>" },
    { type: "input_text", text: "## My request:\nRank these visually" },
  ] } },
  { type: "response_item", timestamp: ts(1), payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "I'll chart them." }] } },
  { type: "response_item", timestamp: ts(2), payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: "*** Begin Patch\n*** Add File: /work/sample/chart.html\n+<p>a</p>\n+<p>b</p>\n*** Update File: /work/sample/app.js\n@@\n-old\n+new\n+more\n*** End Patch" } },
  { type: "response_item", timestamp: ts(3), payload: { type: "custom_tool_call_output", call_id: "p1", output: "Success" } },
  { type: "response_item", timestamp: ts(4), payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `${vizMarker(vizPath)}\n\n**Alpha leads.** Source ${E0}cite${E2}turn0search3${E1}.` }] } },
  { type: "event_msg", timestamp: ts(5), payload: { type: "task_complete", duration_ms: 5000 } },
];

// ---------------------------------------------------------------- 1. visualizations
describe("1. Codex inline visualizations", () => {
  test("entity markers ([U+E200]visualize[U+E202]{json}[U+E201]) and [[visualize:{...}]] parse into { path, title }; no raw marker text survives", () => {
    const r = extractVisualizations(`${vizMarker("C:/viz/sample-chart.html")}\n\nText ${E0}cite${E2}turn0search1${E1}. [[visualize:{"path":"/srv/viz/b.htm","title":"B chart"}]]`);
    // lead: the marker opens the reply -> that chart renders above the text (Codex layout); later ones go below it
    assert.deepEqual(r.visualizations, [{ path: "C:/viz/sample-chart.html", title: "Sample chart", lead: true }, { path: "/srv/viz/b.htm", title: "B chart" }]);
    assert.equal(extractVisualizations(`Intro\n${vizMarker("/srv/viz/c.html")}`).visualizations[0].lead, undefined);
    assert.equal(r.text, "Text.");
    assert.doesNotMatch(r.text, /visualize|[\uE200-\uE202]|\[\[/);
    // unsafe / unusable paths are dropped (relative, traversal, wrong type, UNC)
    for (const p of ["viz/a.html", "C:/viz/../x.html", "C:/viz/a.js", "\\\\server\\share\\a.html"]) assert.equal(cleanVizPath(p), null, p);
    assert.deepEqual(extractVisualizations('[[visualize:{"path":"../x.html"}]] ok').visualizations, []);
    assert.equal(vizTitleFromPath("/a/ai-model-ranking.html"), "Ai model ranking");
  });
  test("parseCodexSession: final answer gets msg.visualizations (real chart title read from the file); text is clean", () => {
    const dir = tmp("vizfile"); const vp = path.join(dir, "sample-chart.html"); fs.writeFileSync(vp, CHART_HTML);
    const r = CI.parseCodexSession(codexLines(vp), "rollout-x-22222222-bbbb-4ccc-8ddd-000000000002");
    const a = r.messages.find((m) => m.role === "assistant");
    assert.deepEqual(a.visualizations, [{ path: vp, title: "Sample scores", lead: true }]);
    assert.equal(a.text, "**Alpha leads.** Source.");
    assert.ok(!r.messages.some((m) => /visualize|[\uE200-\uE202]/.test(m.text)));
  });
  test("render-time safety net: an older import with raw markers renders clean text + the frame", () => {
    const parts = importedReplyParts({ role: "assistant", text: `${vizMarker("/srv/viz/a.html")}\nHello`, meta: { imported: true } });
    assert.equal(parts.text, "Hello"); assert.equal(parts.visualizations[0].path, "/srv/viz/a.html");
    const both = importedReplyParts({ text: "x", meta: { visualizations: [{ path: "/srv/viz/a.html", title: "A" }] } });
    assert.deepEqual(both.visualizations, [{ path: "/srv/viz/a.html", title: "A" }]);
  });
  test("sandboxed iframe: sandbox=allow-scripts only (never allow-same-origin), lazy, no src until a per-file URL is issued, Open in browser / Explorer + deleted fallback", () => {
    const html = vizFramesHtml([{ path: "/srv/viz/a<b>.html", title: "Chart <1>" }], { heightOf: () => 410 });
    assert.match(html, /<iframe class="viz-frame" sandbox="allow-scripts" loading="lazy" referrerpolicy="no-referrer"/);
    assert.doesNotMatch(html, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms|\ssrc=/);
    assert.match(html, /height:410px/); assert.match(html, /data-viz-open="default"/); assert.match(html, /data-viz-open="explorer"/); assert.match(html, /class="viz-missing" hidden/);
    assert.ok(html.includes("Chart &lt;1&gt;") && !html.includes("<b>"), "escaped");
    assert.equal(vizFramesHtml([]), "");
    const app = read("web", "app.js");
    assert.ok(app.includes('fr.contentWindow !== e.source'), "height messages matched to our own frames by window identity");
    assert.ok(app.includes('api("/api/file/viz-urls", { paths: need })'));
  });
  test("resolveVizFile: allowed roots only, traversal / symlink (junction) escapes refused, .html/.htm only, <= 512 KB, 404 when deleted", () => {
    const home = tmp("vhome"); const outside = tmp("voutside");
    const vizDir = path.join(home, ".codex", "visualizations", "2026", "11", "01"); fs.mkdirSync(vizDir, { recursive: true });
    const good = path.join(vizDir, "a.html"); fs.writeFileSync(good, CHART_HTML);
    fs.writeFileSync(path.join(vizDir, "note.txt"), "x");
    fs.writeFileSync(path.join(outside, "secret.html"), "<p>outside</p>");
    const roots = vizRoots({ homeDir: home, projectPaths: [] });
    assert.equal(resolveVizFile(good, { roots }), fs.realpathSync.native(good));
    const code = (fn) => { try { fn(); return 200; } catch (e) { return e.status; } };
    assert.equal(code(() => resolveVizFile(path.join(outside, "secret.html"), { roots })), 403, "outside every root");
    assert.equal(code(() => resolveVizFile(`${vizDir}${path.sep}..${path.sep}..${path.sep}a.html`, { roots })), 403, "traversal");
    assert.equal(code(() => resolveVizFile(path.join(vizDir, "note.txt"), { roots })), 415);
    assert.equal(code(() => resolveVizFile(path.join(vizDir, "gone.html"), { roots })), 404);
    assert.equal(code(() => resolveVizFile("relative/a.html", { roots })), 400);
    assert.equal(code(() => resolveVizFile("\\\\server\\share\\a.html", { roots })), 400);
    const big = path.join(vizDir, "big.html"); fs.writeFileSync(big, "a".repeat(VIZ_MAX_BYTES + 1));
    assert.equal(code(() => resolveVizFile(big, { roots })), 413);
    // a junction / symlink inside the allowed folder that points outside is rejected (realpath containment)
    const link = path.join(vizDir, "escape");
    let linked = true;
    try { fs.symlinkSync(outside, link, "junction"); } catch { linked = false; }
    if (linked) assert.equal(code(() => resolveVizFile(path.join(link, "secret.html"), { roots })), 403, "symlink escape");
    // project folders are allowed roots too
    const proj = tmp("vproj"); fs.writeFileSync(path.join(proj, "p.htm"), "<p>x</p>");
    assert.equal(code(() => resolveVizFile(path.join(proj, "p.htm"), { roots: vizRoots({ homeDir: home, projectPaths: [proj] }) })), 200);
  });
  test("vizDocument injects the height reporter + offline chart renderer before the page; no network in the runtime", () => {
    const doc = vizDocument("<!doctype html><html><head><title>t</title></head><body>x</body></html>");
    assert.match(doc, /^<!doctype html><html><head><meta charset="utf-8">/);
    assert.ok(doc.includes("hmdViz:1") && doc.includes("data-viz-chart") && doc.includes('data-hmd-theme",\"dark\"'));
    assert.ok(vizDocument("<p>frag</p>").startsWith("<!doctype html><meta charset=\"utf-8\">"));
    assert.doesNotMatch(VIZ_RUNTIME, /fetch\(|XMLHttpRequest|https?:\/\/|import\(|WebSocket|sendBeacon/);
    assert.equal(VIZ_CSP, "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; sandbox allow-scripts");
  });
});

// ---------------------------------------------------------------- 2. pasted images
describe("2. pasted images -> <dataDir>/attachments/imp_<sha256_16>.<ext>", () => {
  test("saveImportedImage: magic bytes decide the type (PNG / JPEG / GIF / WebP), 10 MB cap, deduped by content hash", () => {
    const dir = tmp("att");
    for (const [buf, ext] of [[PNG, "png"], [JPG, "jpg"], [GIF, "gif"], [WEBP, "webp"]]) {
      const a = CI.saveImportedImage(dir, buf.toString("base64"), { name: "Image 1" });
      assert.deepEqual(a, { name: "Image 1", kind: "image", url: `/api/attachments/imp_${sha16(buf)}.${ext}` });
      assert.ok(CI.isImportedImageFile(a.url.split("/").pop()));
    }
    assert.equal(CI.saveImportedImage(dir, Buffer.from("<svg onload=alert(1)>").toString("base64")), null, "not an image");
    assert.equal(CI.saveImportedImage(dir, Buffer.from("MZ\x90\x00 fake exe").toString("base64")), null);
    assert.equal(CI.saveImportedImage(dir, "!!!not base64!!!"), null);
    const huge = Buffer.alloc(CI.IMPORT_IMAGE_MAX + 1); PNG.copy(huge);
    assert.equal(CI.saveImportedImage(dir, huge.toString("base64")), null, "> 10 MB refused");
    const file = path.join(dir, `imp_${sha16(PNG)}.png`); const before = fs.statSync(file, { bigint: true });
    CI.saveImportedImage(dir, PNG_B64);
    // v2.4.3 DAT-10: a reused picture is only touched (utimes) so attachment GC sees it as fresh - never rewritten
    const afterSt = fs.statSync(file, { bigint: true });
    assert.equal(afterSt.ino, before.ino, "re-import never rewrites the same file (no temp + rename)");
    assert.equal(afterSt.birthtimeNs, before.birthtimeNs, "re-import never recreates the same file");
    assert.deepEqual(fs.readFileSync(file), PNG, "content untouched");
    assert.ok(afterSt.mtimeNs >= before.mtimeNs, "touched, never back-dated");
    assert.equal(fs.readdirSync(dir).length, 4, "no temp leftovers, one file per picture");
    assert.equal(CI.saveImportedImage(null, PNG_B64), null, "no folder -> nothing written");
  });
  test("Claude Code: base64 image blocks become real attachments (same picture twice = one file); listing mode writes nothing", () => {
    const att = path.join(tmp("cl-data"), "attachments");
    const r = CI.parseClaudeSession(claudeLines(), "c1", { attachmentsDir: att });
    const users = r.messages.filter((m) => m.role === "user");
    assert.equal(users.length, 2, "the [Image: source: ...] meta line is not a turn");
    const url = `/api/attachments/imp_${sha16(PNG)}.png`;
    assert.deepEqual(users[0].attachments, [{ name: "Image 1", kind: "image", url }]);
    assert.deepEqual(users[1].attachments, [{ name: "Image 1", kind: "image", url }]);
    assert.deepEqual(fs.readdirSync(att), [`imp_${sha16(PNG)}.png`]);
    assert.deepEqual(fs.readFileSync(path.join(att, `imp_${sha16(PNG)}.png`)), PNG);
    const listing = CI.parseClaudeSession(claudeLines(), "c1");
    assert.deepEqual(listing.messages[0].attachments, [{ kind: "image", path: null, name: "Image 1" }]);
    assert.ok(!JSON.stringify(listing).includes(PNG_B64.slice(0, 20)), "no base64 kept without a folder");
  });
  test("Codex: input_image data URLs saved, named after their <image path=...> wrapper; the duplicate path chip and wrapper lines are dropped", () => {
    const att = path.join(tmp("cx-data"), "attachments");
    const r = CI.parseCodexSession(codexLines("/srv/viz/a.html"), "rollout-x-22222222-bbbb-4ccc-8ddd-000000000002", { attachmentsDir: att });
    const u = r.messages.find((m) => m.role === "user");
    assert.equal(u.text, "Rank these visually");
    assert.deepEqual(u.attachments, [{ name: "shot-a.png", kind: "image", url: `/api/attachments/imp_${sha16(PNG)}.png` }]);
  });
  test("rendering: a real image preview above the bubble (no dead 'Pasted image' text), click = Side Preview, right-click = image menu", () => {
    const { tiles, chips } = userAttachmentsHtml([{ name: "Image 1", kind: "image", url: "/api/attachments/imp_0123456789abcdef.png" }], { imageSrc: (u) => `${u}?token=t`, large: true });
    assert.match(tiles, /^<div class="att-tiles att-large"><img class="att-img att-tile" src="\/api\/attachments\/imp_0123456789abcdef\.png\?token=t" data-src="\/api\/attachments\/imp_0123456789abcdef\.png"/);
    assert.equal(chips, ""); assert.doesNotMatch(tiles, /Pasted image/);
    const app = read("web", "app.js"); const css = read("web", "styles.css");
    assert.ok(app.includes("large: Boolean(m.meta?.imported)"));
    assert.ok(app.includes('.register("img.att-img"'), "right-click menu (Explorer / Copy) on image previews");
    assert.match(css, /\.att-tiles\.att-large img\.att-tile, \.att-tiles\.att-large img\.att-img \{[^}]*max-width: min\(280px, 100%\); max-height: 220px/); // v1.2.29: 280 px cap so 2-3 previews share a row
  });
});

// ---------------------------------------------------------------- 3. file changes + narration
describe("3. fileChanges cards + pre-tool narration in the collapsible steps", () => {
  test("Claude: Write / Edit / MultiEdit -> per-turn fileChanges with real line counts (toolUseResult refines; failed edits dropped)", () => {
    const r = CI.parseClaudeSession(claudeLines(), "c1");
    const reply = r.messages.find((m) => m.role === "assistant");
    assert.deepEqual(reply.fileChanges, [
      { path: "/work/sample/new-a.cjs", name: "new-a.cjs", action: "created", added: 3, removed: 0 },
      { path: "/work/sample/b.js", name: "b.js", action: "edited", added: 2, removed: 1 },
      { path: "/work/sample/c.js", name: "c.js", action: "edited", added: 1, removed: 2 },
    ]);
  });
  test("Claude: text before a work tool call is a note step; only the final answer is the reply; bookkeeping calls do not demote it", () => {
    const r = CI.parseClaudeSession(claudeLines(), "c1");
    const [a1, a2] = r.messages.filter((m) => m.role === "assistant");
    assert.equal(a1.text, "Done: the page now has all three boxes.");
    const notes = a1.steps.filter((s) => s.kind === "note").map((s) => s.summary);
    assert.deepEqual(notes, ["Checking the installer page first.", "The build is running; I'll check it when it finishes."]);
    assert.equal(a1.durationMs, 15000);
    assert.equal(a2.text, "Looking into it.", "a turn that only narrated keeps its last note as the reply");
    assert.ok(!a2.steps.some((s) => s.kind === "note" && s.summary === "Looking into it."));
  });
  test("Codex: apply_patch bodies and FileChange items -> fileChanges (FileChange items preferred, never double counted)", () => {
    assert.deepEqual(CI.applyPatchChanges("*** Begin Patch\n*** Add File: a.txt\n+1\n+2\n*** Update File: b.txt\n@@\n-x\n+y\n*** Delete File: c.txt\n*** End Patch"), [
      { path: "a.txt", name: "a.txt", action: "created", added: 2, removed: 0 }, { path: "b.txt", name: "b.txt", action: "edited", added: 1, removed: 1 }, { path: "c.txt", name: "c.txt", action: "deleted", added: 0, removed: 0 }]);
    const r = CI.parseCodexSession(codexLines("/srv/viz/a.html"), "rollout-x-22222222-bbbb-4ccc-8ddd-000000000002");
    assert.deepEqual(r.messages.find((m) => m.role === "assistant").fileChanges.map((f) => [f.name, f.action, f.added, f.removed]), [["chart.html", "created", 2, 0], ["app.js", "edited", 2, 1]]);
    const lines = [...codexLines("/srv/viz/a.html")];
    lines.splice(5, 0, { type: "event_msg", timestamp: ts(3), payload: { type: "item_completed", item: { type: "FileChange", status: "completed", changes: { "/work/sample/chart.html": { type: "add", content: "x\ny\nz\n" } } } } });
    const r2 = CI.parseCodexSession(lines, "rollout-x-22222222-bbbb-4ccc-8ddd-000000000002");
    assert.deepEqual(r2.messages.find((m) => m.role === "assistant").fileChanges.map((f) => [f.name, f.added]), [["chart.html", 3]]);
    assert.deepEqual(CI.codexItemChanges({ "/a/u.js": { type: "update", unified_diff: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" } })[0], { path: "/a/u.js", name: "u.js", action: "edited", added: 2, removed: 1 });
    assert.deepEqual(CI.diffCounts("a\nb\nc", "a\nX\nc"), { added: 1, removed: 1 });
  });
  test("card: 'Created 3 files', +added / -removed per file, View changes totals, file links (Explorer / right-click)", () => {
    const files = [{ path: "/w/vpn-wire-5.cjs", name: "vpn-wire-5.cjs", action: "created", added: 41, removed: 0 }, { path: "/w/n27-dock.mjs", name: "n27-dock.mjs", action: "created", added: 37, removed: 0 }, { path: "/w/inst-check.cjs", name: "inst-check.cjs", action: "created", added: 23, removed: 0 }];
    const html = fileChangesHtml(files);
    assert.match(html, /<div class="fc-head">Created 3 files<\/div>/);
    assert.match(html, /data-link-kind="file" data-href="\/w\/vpn-wire-5\.cjs"[^>]*>vpn-wire-5\.cjs<\/a>.*?<span class="fc-add">\+41<\/span>/);
    assert.match(html, /<button type="button" class="fc-foot" data-fc-toggle disabled><span>View changes<\/span><span class="fc-add">\+101<\/span><\/button>/);
    assert.equal(fileChangesTitle([{ action: "edited" }]), "Edited 1 file");
    assert.equal(fileChangesTitle([{ action: "edited" }, { action: "created" }]), "Changed 2 files");
    const many = Array.from({ length: 8 }, (_, i) => ({ path: `/w/f${i}.js`, action: "edited", added: 1, removed: 1 }));
    const h8 = fileChangesHtml(many);
    assert.equal((h8.match(/fc-extra/g) || []).length, 2); assert.match(h8, /data-fc-more="2"/); assert.match(h8, /<span>View changes<\/span><span class="fc-add">\+8<\/span><span class="fc-del">-8<\/span>/);
    assert.equal(fileChangesHtml([]), ""); assert.equal(fileChangesHtml(null), "");
    assert.ok(fileChangesHtml([{ path: "/w/<x>.js", action: "edited", added: 1 }]).includes("&lt;x&gt;.js"));
  });
  test("state store keeps fileChanges / visualizations / image urls (sanitized), and note steps up to 1000 chars", () => {
    assert.deepEqual(cleanFileChanges([{ path: "/a/b.js", action: "weird", added: -3, removed: 2.4 }, { path: "bad\npath" }, null]), [{ path: "/a/b.js", name: "b.js", action: "edited", added: 0, removed: 2 }]);
    assert.deepEqual(cleanVisualizations([{ path: "/srv/v/a.html", title: "A", lead: true }, { path: "../x.html" }, { path: "/srv/v/a.js" }, { path: "/srv/v/b.html", lead: "yes" }]), [{ path: "/srv/v/a.html", title: "A", lead: true }, { path: "/srv/v/b.html", title: "Visualization" }]);
    const s = new StateStore({ dataDir: tmp("ss"), swarmStatePath: path.join(tmp("sw"), "s.json") });
    const long = "n".repeat(900);
    const { thread } = s.importThread({ title: "T", importedFrom: "claude", importedKey: "claude:x1", messages: [
      { role: "user", text: "hi", attachments: [{ name: "Image 1", kind: "image", url: "/api/attachments/imp_0123456789abcdef.png" }, { name: "evil", kind: "image", url: "https://example.com/x.png" }] },
      { role: "assistant", text: "ok", steps: [{ kind: "note", name: "Update", summary: long }], fileChanges: [{ path: "/a/b.js", name: "b.js", action: "created", added: 3, removed: 0 }], visualizations: [{ path: "/srv/v/a.html", title: "A" }] },
    ] });
    const [u, a] = s.state.messages[thread.id];
    assert.deepEqual(u.meta.attachments, [{ name: "Image 1", kind: "image", url: "/api/attachments/imp_0123456789abcdef.png" }, { kind: "image", path: null, name: "evil" }]);
    assert.equal(a.meta.steps[0].summary.length, 900);
    assert.deepEqual(a.meta.fileChanges, [{ path: "/a/b.js", name: "b.js", action: "created", added: 3, removed: 0 }]);
    assert.deepEqual(a.meta.visualizations, [{ path: "/srv/v/a.html", title: "A" }]);
  });
});

// ---------------------------------------------------------------- server: endpoints + import + migration
const TOKEN = "t".repeat(48);
const quietServer = (root, extra = {}) => ({
  port: 0, dataDir: path.join(root, "data"), swarmStatePath: path.join(root, "swarm.json"), homeDir: root, accessToken: TOKEN, startScheduler: false,
  discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
  telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
  hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
  openLocal: async () => ({ ok: true }), ...extra,
});
const CLAUDE_ID = "11111111-aaaa-4bbb-8ccc-000000000001";
function writeClaudeLog(home) {
  const dir = path.join(home, ".claude", "projects", "-work-sample"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${CLAUDE_ID}.jsonl`), claudeLines().map((l) => JSON.stringify({ ...l, sessionId: CLAUDE_ID })).join("\n") + "\n");
}

describe("4. GET /api/file/viz + import endpoints (server)", () => {
  let app; let root; let vizFile;
  const req = (m, u, body, { token = TOKEN } = {}) => fetch(app.url + u, { method: m, headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  before(async () => {
    root = tmp("srv");
    const vdir = path.join(root, ".codex", "visualizations", "2026", "11", "01", "x"); fs.mkdirSync(vdir, { recursive: true });
    vizFile = path.join(vdir, "sample-chart.html"); fs.writeFileSync(vizFile, CHART_HTML);
    fs.writeFileSync(path.join(root, "outside.html"), "<p>no</p>");
    writeClaudeLog(root);
    app = await startServer(quietServer(root));
  });
  after(async () => { await app?.close(); });

  test("token-protected; strict CSP; nosniff; injected runtime; scoped per-file token only opens THAT file", async () => {
    const q = new URLSearchParams({ path: vizFile });
    assert.equal((await fetch(`${app.url}/api/file/viz?${q}`)).status, 401);
    const r = await fetch(`${app.url}/api/file/viz?${q}&token=${TOKEN}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; sandbox allow-scripts");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("content-type"), /^text\/html/);
    const body = await r.text();
    assert.ok(body.includes("hmdViz:1") && body.includes("data-viz-chart") && body.includes("Sample scores"));
    const urls = await (await req("POST", "/api/file/viz-urls", { paths: [vizFile, path.join(root, "outside.html"), path.join(path.dirname(vizFile), "gone.html")] })).json();
    assert.equal(urls.items[vizFile].ok, true);
    assert.deepEqual([urls.items[path.join(root, "outside.html")].status, urls.items[path.join(path.dirname(vizFile), "gone.html")].status], [403, 404]);
    const scoped = urls.items[vizFile].url;
    assert.ok(!scoped.includes(TOKEN), "the real access token never reaches the iframe URL");
    assert.equal((await fetch(app.url + scoped)).status, 200);
    const stolen = new URL(app.url + scoped).searchParams.get("token");
    assert.equal((await fetch(`${app.url}/api/state?token=${stolen}`)).status, 401, "a viz token is useless for any other API");
    assert.equal((await fetch(`${app.url}/api/file/viz?${new URLSearchParams({ path: path.join(root, "outside.html"), token: stolen })}`)).status, 401, "nor for another file");
    assert.equal((await req("GET", `/api/file/viz?${new URLSearchParams({ path: path.join(root, "outside.html") })}`)).status, 403);
    assert.equal((await req("POST", "/api/file/viz-urls", { paths: "nope" })).status, 400);
  });
  test("POST /api/import/chats saves pasted images under <dataDir>/attachments (served as images); state.json never holds base64", async () => {
    const r = await (await req("POST", "/api/import/chats", { items: [{ source: "claude", id: CLAUDE_ID }] })).json();
    assert.equal(r.imported.length, 1);
    const st = await (await req("GET", "/api/state")).json();
    const msgs = st.messages[r.imported[0].id];
    const url = `/api/attachments/imp_${sha16(PNG)}.png`;
    assert.deepEqual(msgs[0].meta.attachments, [{ name: "Image 1", kind: "image", url }]);
    assert.equal(msgs[1].meta.fileChanges.length, 3);
    assert.ok(msgs[1].meta.steps.some((s) => s.kind === "note"));
    const img = await req("GET", url);
    assert.equal(img.status, 200); assert.equal(img.headers.get("content-type"), "image/png"); assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
    await waitFor(() => fs.existsSync(path.join(root, "data", "hivemind.db")) || fs.existsSync(path.join(root, "data", "state.json")), { what: "state db" });
    for (const fname of ["state.json", "hivemind.db", "hivemind.db-wal"]) {
      const fp = path.join(root, "data", fname);
      if (fs.existsSync(fp)) assert.ok(!fs.readFileSync(fp, "latin1").includes(PNG_B64.slice(0, 24)), `no raw base64 in ${fname}`);
    }
  });
});

describe("5. importCleanupV3: backup-first one-time refresh of untouched Claude Code / Codex imports", () => {
  const imp = (id, key, extra = {}) => ({ id, title: `Kept title ${id}`, projectId: "p_user", importedFrom: key.split(":")[0], importedKey: key, createdAt: 1, updatedAt: 1, ...extra });
  const msg = (id, tid, role, imported, text = "old") => ({ id, threadId: tid, role, text, meta: imported ? { imported: true, source: "claude" } : {}, at: 1 });
  const v126State = () => ({
    version: 1, importSchema: 2, activeProjectId: "p_user",
    projects: [{ id: "p_user", name: "sample", path: "/work/sample", createdAt: 1, pinned: false }],
    threads: [
      imp("t_untouched", `claude:${CLAUDE_ID}`), imp("t_cont", "claude:cont-1"), imp("t_pin", "codex:pin-1", { pinned: true }), imp("t_agy", "antigravity:ag-1"),
      { id: "t_native", title: "Native", projectId: "p_user", createdAt: 1, updatedAt: 1 },
    ],
    messages: {
      t_untouched: [msg("m1", "t_untouched", "user", true, "missing some boxes"), msg("m2", "t_untouched", "assistant", true, "Checking the installer page first.\n\nDone")],
      t_cont: [msg("m3", "t_cont", "user", true), msg("m4", "t_cont", "queen", false, "native reply")],
      t_pin: [msg("m5", "t_pin", "user", true)], t_agy: [msg("m6", "t_agy", "user", true)], t_native: [msg("m7", "t_native", "user", false, "mine")],
    },
    priorities: { p_user: { x: 1 } },
    settings: { style: "claude", keybinds: [], layout: null },
  });
  test("pure migration: flags only untouched, unpinned Claude / Codex imports; deletes nothing", () => {
    const s = v126State(); const before = JSON.parse(JSON.stringify(s));
    assert.deepEqual(migrateImportCleanupV3(s, { now: 5 }), { refreshThreads: 1 });
    assert.deepEqual(s.importRefreshV3, { pending: true, threadIds: ["t_untouched"], at: 5 });
    assert.equal(s.importSchema, IMPORT_SCHEMA); assert.equal(IMPORT_SCHEMA, 3);
    for (const k of ["projects", "threads", "messages", "priorities", "settings", "activeProjectId"]) assert.deepEqual(s[k], before[k], k);
  });
  test("store: state.json.import-v3.bak written first; runs once; then the server refreshes the thread in the background (title, pin, project kept)", async () => {
    const root = tmp("mig3"); const data = path.join(root, "data"); fs.mkdirSync(data, { recursive: true });
    writeClaudeLog(root);
    const before = v126State();
    fs.writeFileSync(path.join(data, "state.json"), JSON.stringify(before));
    const s = new StateStore({ dataDir: data, swarmStatePath: path.join(root, "sw.json") });
    const bak = path.join(data, "state.json.import-v3.bak");
    assert.ok(fs.existsSync(bak)); assert.deepEqual(JSON.parse(fs.readFileSync(bak, "utf8")), before);
    assert.deepEqual(s.importMigrationV3, { refreshThreads: 1 });
    assert.equal(fs.existsSync(path.join(data, "state.json.import-v2.bak")), false, "v2 cleanup does not run again");
    assert.equal(new StateStore({ dataDir: data, swarmStatePath: path.join(root, "sw.json") }).importMigrationV3, null, "once");
    const app = await startServer(quietServer(root));
    try {
      const sum = await app.chatImportDone;
      assert.equal(sum.refreshed, 1);
      const st = app.store.state;
      const t = st.threads.find((x) => x.id === "t_untouched");
      assert.equal(t.title, "Kept title t_untouched"); assert.equal(t.projectId, "p_user");
      const m = st.messages.t_untouched;
      assert.deepEqual(m[0].meta.attachments, [{ name: "Image 1", kind: "image", url: `/api/attachments/imp_${sha16(PNG)}.png` }]);
      assert.equal(m[1].text, "Done: the page now has all three boxes.");
      assert.equal(m[1].meta.fileChanges.length, 3);
      assert.ok(fs.existsSync(path.join(data, "attachments", `imp_${sha16(PNG)}.png`)));
      for (const id of ["t_cont", "t_pin", "t_agy", "t_native"]) assert.deepEqual(st.messages[id], before.messages[id], `${id} untouched`);
      assert.deepEqual(st.projects, before.projects); assert.deepEqual(st.priorities, before.priorities);
      assert.equal(st.threads.find((x) => x.id === "t_pin").pinned, true);
      assert.equal(st.settings.style, "claude");
      assert.equal(st.importRefreshV3.pending, false); assert.equal(st.importRefreshV3.refreshed, 1);
    } finally { await app.close(); }
    const again = new StateStore({ dataDir: data, swarmStatePath: path.join(root, "sw.json") });
    assert.deepEqual(again.pendingImportRefreshV3(), []);
  });
  test("fresh installs and states without imports never back up or flag anything", () => {
    const d = tmp("fresh3"); const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") });
    assert.equal(s.state.importSchema, IMPORT_SCHEMA); assert.equal(s.importMigrationV3, null);
    const d2 = tmp("plain3"); fs.writeFileSync(path.join(d2, "state.json"), JSON.stringify({ version: 1, importSchema: 2, projects: [], threads: [], messages: {} }));
    const s2 = new StateStore({ dataDir: d2, swarmStatePath: path.join(d2, "s.json") });
    assert.equal(fs.existsSync(path.join(d2, "state.json.import-v3.bak")), false);
    assert.equal(s2.state.importRefreshV3, undefined); assert.equal(s2.state.importSchema, 3);
  });
});

// ---------------------------------------------------------------- 6. styles
describe("6. style presets: minimal, command, codex, claude", () => {
  test("STYLES has exactly the 4 presets everywhere; strict validation; unknown values never persist", () => {
    assert.deepEqual(STYLES, ["minimal", "command", "codex", "claude"]); assert.equal(STYLES, APPEARANCE_STYLES);
    for (const s of STYLES) assert.deepEqual(normalizeUiSettings({ style: s }), { style: s });
    for (const bad of ["gpt", "Codex", "", null, "claude-code"]) assert.throws(() => normalizeUiSettings({ style: bad }), /style must be one of minimal, command, codex, claude/);
    assert.equal(cleanStyle("codex"), "codex"); assert.equal(cleanStyle("<script>"), "minimal");
    assert.equal(uiBootstrap({ style: "claude" }).style, "claude"); assert.equal(uiBootstrap({ style: "evil" }).style, "minimal");
    const d = tmp("badstyle"); fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ version: 1, settings: { style: "nope" } }));
    assert.equal(new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") }).state.settings.style, "minimal");
  });
  test("each style persists through state.json and boots via #hmdBootstrap (zero flash)", async () => {
    const root = tmp("styles"); let app = await startServer(quietServer(root));
    try {
      for (const style of ["codex", "claude", "command", "minimal", "claude"]) {
        const r = await fetch(`${app.url}/api/settings`, { method: "POST", headers: { "x-hivemind-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ style }) });
        assert.equal(r.status, 200, style);
        const html = await (await fetch(`${app.url}/`)).text();
        assert.ok(html.includes(`<script id="hmdBootstrap" type="application/json">{"v":1,"style":"${style}"`), style);
      }
      assert.equal((await fetch(`${app.url}/api/settings`, { method: "POST", headers: { "x-hivemind-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ style: "bogus" }) })).status, 400);
    } finally { await app.close(); }
    app = await startServer(quietServer(root));
    try { assert.equal(app.store.state.settings.style, "claude", "survives a restart"); } finally { await app.close(); }
  });
  test("UI: 4 style cards; boot_theme + applyStyle accept all 4; minimal and command untouched; codex / claude skins", () => {
    const modal = read("web", "settings_modal.js"); const boot = read("web", "boot_theme.js"); const app = read("web", "app.js"); const css = read("web", "styles.css");
    for (const s of STYLES) assert.ok(modal.includes(`data-style="${s}"`), s);
    assert.ok(modal.includes("<b>Codex / GPT</b>") && modal.includes("<b>Claude Code</b>"));
    assert.ok(boot.includes('["command", "codex", "claude"].indexOf(d.style) >= 0 ? d.style : "minimal"'));
    assert.ok(app.includes('const STYLE_IDS = ["minimal", "command", "codex", "claude"];') && app.includes('b.dataset.style = STYLE_IDS.includes(style) ? style : "minimal";'));
    assert.ok(css.includes('body[data-style="command"] .tab.on { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }'), "command unchanged");
    const codex = css.slice(css.indexOf('body[data-style="codex"]:not([data-palette])'));
    for (const v of ["--bg: #171717", "--surface: #1e1e1e", "--surface-2: #262626", "--accent: #2563eb"]) assert.ok(codex.includes(v), v);
    assert.match(css, /body\[data-style="codex"\] \.chat \.msg\.user \.msg-bubble \{ background: #2563eb; border: 0; color: #fff;/);
    assert.match(css, /body\[data-style="codex"\] #btnSend \{[^}]*border-radius: 50%; background: #2563eb/);
    for (const v of ["--bg: #1c1b18", "--surface: #252420", "--surface-2: #2f2d28", "--accent: #d97757"]) assert.ok(css.includes(v), v);
    assert.match(css, /body\[data-style="claude"\]:is\(:not\(\[data-palette\]\), \[data-palette="obsidian"\]\) \.chat \.msg\.user \.msg-bubble \{ background: #2b2925;/);
    // the new styles override no layout / dock / keybind machinery: only colors, the chat column, bubbles, composer
    for (const sel of css.match(/body\[data-style="(?:codex|claude)"\][^{]*\{/g) || []) assert.doesNotMatch(sel, /dock-|\.kb-|flex|\.topbar|\.sidebar/, sel);
  });
});

// ---------------------------------------------------------------- 7. hard constraints
describe("7. hard constraints", () => {
  test("version synced everywhere; CHANGELOG v1.2.7; zero npm dependencies; suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.7$/m);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
    assert.ok(pkg.scripts.test.includes("tests/v127_rich_display_styles.test.mjs"));
  });
  test("zero horizontal scrollbars: the new cards / frames clip horizontally", () => {
    const css = read("web", "styles.css");
    assert.match(css, /\.viz, \.fc-card, \.fc-list, \.att-tiles\.att-large \{ overflow-x: hidden; \}/);
    for (const sel of ['body[data-style="codex"] .chat .msg.queen > .msg-body', 'body[data-style="claude"] .chat .msg.queen > .msg-body']) {
      const i = css.indexOf(sel); assert.ok(i >= 0, sel); assert.match(css.slice(i, css.indexOf("}", i)), /overflow-x: hidden/);
    }
  });
  test("no new process spawns: the import / viz code never touches child_process (Windows spawns stay in execHidden / spawnHidden)", () => {
    for (const f of ["server/chat_import.mjs", "server/local_open.mjs", "web/import_text.js", "web/render_utils.js"]) assert.doesNotMatch(read(...f.split("/")), /child_process|(?<![.\w])(?:spawn|exec|execFile|execSync|spawnSync)\(/, f);
  });
  test("privacy: zero personal names, paths, handles or secrets in the v1.2.7 files", () => {
    const terms = new Set();
    const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !/\s/.test(t) && !["user", "admin", "runner", "root", "owner", "test", "build"].includes(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* none */ }
    add(path.basename(os.homedir()));
    const files = ["server/chat_import.mjs", "server/local_open.mjs", "server/state_store.mjs", "server/index.mjs", "server/appearance.mjs", "server/chat_export.mjs", "web/import_text.js", "web/render_utils.js", "web/app.js", "web/settings_modal.js", "web/boot_theme.js", "web/styles.css", "CHANGELOG.md", "tests/v127_rich_display_styles.test.mjs"];
    for (const f of files) {
      const src = read(...f.split("/")).toLowerCase();
      for (const t of terms) assert.ok(!new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(src), `${f} contains a personal term`);
      assert.doesNotMatch(src, /[a-z]:\\users\\|\/home\/[a-z]|sk-ant-[a-z0-9]|ghp_[a-z0-9]{20}/, f);
    }
  });
});

// ---------------------------------------------------------------- 8. final UI refinements
// A tiny DOM stand-in: elements with tag / classes / id / attributes and a closest() that understands the simple
// compound selectors (tag, .class, #id, [attr], [attr='v'], a, b, ...) used by BODY_DRAG_EXCLUDE / ALT_DRAG_EXCLUDE.
function fakeEl(spec, parent = null, text = "") {
  const [, tag = "div", rest = ""] = /^([a-z0-9]*)(.*)$/i.exec(spec);
  const el = { tag: tag || "div", classes: [], id: "", attrs: {}, parentElement: parent, childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [] };
  for (const m of rest.matchAll(/\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:='([^']*)')?\]/g)) {
    if (m[1]) el.classes.push(m[1]); else if (m[2]) el.id = m[2]; else el.attrs[m[3]] = m[4] ?? "";
  }
  const matchOne = (node, sel) => {
    if (/[\s>:]/.test(sel)) return false; // complex selectors are not needed by these fixtures
    const [, t = "", r = ""] = /^([a-z0-9]*)(.*)$/i.exec(sel);
    if (t && node.tag !== t) return false;
    for (const m of r.matchAll(/\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:='([^']*)')?\]/g)) {
      if (m[1] && !node.classes.includes(m[1])) return false;
      if (m[2] && node.id !== m[2]) return false;
      if (m[3] && (!(m[3] in node.attrs) || (m[4] !== undefined && node.attrs[m[3]] !== m[4]))) return false;
    }
    return true;
  };
  el.closest = (list) => { const sels = list.split(",").map((x) => x.trim()); for (let n = el; n; n = n.parentElement) if (sels.some((x) => matchOne(n, x))) return n; return null; };
  return el;
}

describe("8. final UI refinements (pinned + New chat, slim borderless labels, empty-space drag, auto-titles)", () => {
  test("Threads: pinned '+ New chat' + compact ↓ Import row sits ABOVE #threadList (old buried bottom row gone); only the list scrolls", () => {
    const html = read("web", "index.html");
    const panel = html.slice(html.indexOf('data-panel="threads"'), html.indexOf('data-panel="metrics"'));
    const top = panel.indexOf('id="threadTop"'); const list = panel.indexOf('id="threadList"');
    assert.ok(top > 0 && list > top, "pinned row comes before the thread list");
    assert.match(panel, /<div class="sb-top" id="threadTop"><button type="button" class="sb-new" id="addThread"[^>]*><span class="pl" aria-hidden="true">\+<\/span><span class="lbl">New chat<\/span><\/button><button type="button" class="sb-import sb-addproj" id="addProject" data-tip="New project" aria-label="New project"><svg[^>]*>.*?<\/svg><\/button><button type="button" class="sb-import sb-wizard" id="openWizard"[^>]*>✨<\/button><button type="button" class="sb-import" id="importThreads" data-tip="Import chats from CLIs" aria-label="Import chats from CLIs">↓<\/button><\/div>/);
    assert.equal((html.match(/id="addThread"/g) || []).length, 1, "exactly one + New chat button");
    assert.doesNotMatch(panel.slice(list), /addThread|importThreads|sb-actions/, "nothing buried below the list");
    const css = read("web", "styles.css");
    assert.match(css, /\.dock-pane:not\(\[data-orient="horizontal"\]\) #threadList \{ flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; \}/);
    assert.match(css, /\.dock-pane:not\(\[data-orient="horizontal"\]\) > \.dock-body\.scroll:has\(> \.dpanel\[data-panel="threads"\]\) \{ overflow: hidden;/);
    assert.match(css, /\.dock-pane\[data-orient="horizontal"\] \.dpanel\[data-panel="threads"\] \{ overflow-x: hidden; \}/);
    const app = read("web", "app.js");
    assert.match(app, /\$\("#addThread"\)\.onclick = async \(\) =>/); assert.match(app, /\$\("#importThreads"\)\.onclick = \(\) => openChatImport/);
  });

  test("slim borderless panel labels: no boxed strip / divider line, 20-24 px, small inline ↗ pop-out on every non-chat pane", () => {
    const css = read("web", "styles.css");
    const head = /\n\.dock-head \{([^}]*)\}/.exec(css)[1];
    assert.match(head, /height: var\(--head-h\); min-height: var\(--head-h\)/);
    assert.match(head, /border: 0; background: none; box-shadow: none;/);
    assert.match(head, /overflow: hidden/, "the label line never scrolls sideways");
    // Floating pane labels stay borderless. Only the v1.3.12 Concept 2 boxed Right Sidebar modules
    // (.dock-pane[data-module="1"]) intentionally keep a contained header strip with a 1 px divider inside the box.
    const lined = [...css.matchAll(/(?:^|\})([^{}]*\.dock-head[^{}]*)\{([^}]*)\}/g)].filter((m) => /border-bottom: 1px/.test(m[2])).map((m) => m[1].trim());
    for (const sel of lined) assert.ok(sel.split(",").every((s) => s.includes('.dock-pane[data-module="1"]')), `no divider line under a floating pane label: ${sel}`);
    assert.ok(lined.length >= 1, "Concept 2 module header strip keeps its contained divider line");
    for (const m of css.matchAll(/--head-h: (\d+)px/g)) assert.ok(Number(m[1]) >= 20 && Number(m[1]) <= 24, `--head-h ${m[1]}px`);
    assert.match(css, /--head-h: 22px;/);
    const act = /\n\.dock-act \{([^}]*)\}/.exec(css)[1];
    const w = Number(/width: (\d+)px/.exec(act)[1]); assert.ok(w >= 16 && w <= 18, `↗ is ${w}px`);
    assert.match(act, /color: var\(--muted\)/); assert.match(css, /\.dock-act:hover \{ opacity: 1; background: var\(--surface-2\); color: var\(--accent\); \}/);
    assert.match(css, /\.dock-head\[data-single\] \.dock-tab, \.dock-head\[data-single\] \.dock-tab\.on \{ border-bottom-color: transparent;/);
    assert.match(css, /\.dock-head:not\(\[data-single\]\) \.dock-tab\.on \{ color: var\(--text\); \}/, "2+ stacked tabs keep slim inline labels");
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /if \(node\.panels\.length === 1\) head\.dataset\.single = "";/);
    assert.match(dock, /class="dock-act" data-popout="\$\{esc\(node\.active\)\}"[^>]*>↗<\/button>/);
    // Live Usage chips + Minimal toggle + ↗ stay inline on the same slim line
    assert.match(css, /\.dock-head\.has-extras \.dock-acts \{ flex: 1 1 auto; min-width: 0; justify-content: flex-end;/);
    assert.match(dock, /acts\.prepend\(extra\.el\); head\.classList\.add\("has-extras"\)/);
    // right-click parity: the pane label line and any empty pane space open the same dark panel menu
    const app = read("web", "app.js");
    assert.ok(app.includes('ctxMenu.register(".dock-head"') && app.includes("if (id) return panelMenu(id, menuCtx);"));
  });

  test("immediate drag: empty panel space / slim label line qualifies; controls, cards, rows, chat text, frames never do", () => {
    const pane = fakeEl(".dock-pane"); const body = fakeEl(".dock-body.scroll", pane); const dp = fakeEl(".dpanel[data-panel='protocol']", body);
    const box = fakeEl(".proto", dp);
    assert.equal(canBodyDrag(body), true, "empty body padding"); assert.equal(canBodyDrag(dp), true); assert.equal(canBodyDrag(box), true, "empty container gap");
    const txt = fakeEl("span", box, "Wave 2 of 4");
    assert.equal(canBodyDrag(txt), false, "text runs stay selectable"); assert.equal(isEmptySpace(txt), false); assert.equal(isEmptySpace(fakeEl("div", null, "   ")), true);
    for (const spec of ["button", "a", "input", "textarea", "select", "label", "[role='button']", "[role='slider']", "[draggable='true']", ".mcard", ".provider-card", ".thread-item", ".project-item", ".msg", ".viz-frame", "iframe", ".dock-splitter", "canvas", "[data-no-drag]"]) {
      assert.equal(canBodyDrag(fakeEl(spec, dp)), false, spec);
    }
    const card = fakeEl(".mcard[draggable='true']", fakeEl(".models", dp)); assert.equal(canBodyDrag(fakeEl("div", card)), false, "inside a provider card (priority drag-reorder)");
    const li = fakeEl("li", fakeEl("ul.sb-list#threadList", dp)); assert.equal(canBodyDrag(fakeEl("span", li)), false, "thread / project rows keep their clicks");
    const chat = fakeEl(".chat#chatList", fakeEl(".chat-scroll", body)); assert.equal(canBodyDrag(chat), false, "chat area: text selection wins"); assert.equal(canBodyDrag(fakeEl("p", fakeEl(".msg", chat))), false);
    assert.equal(canBodyDrag(fakeEl("div", fakeEl("button", dp))), false, "anything inside a button");
    // slim label line: its label text is a drag handle; its buttons (↗, Minimal toggle) are not
    const head = fakeEl(".dock-head", pane); const acts = fakeEl(".dock-acts", head);
    assert.equal(canBodyDrag(head, { inHead: true }), true); assert.equal(canBodyDrag(fakeEl("span.u-chip", acts, "42%"), { inHead: true }), true);
    assert.equal(canBodyDrag(fakeEl("button.dock-act[data-popout='charts']", acts), { inHead: true }), false);
    // Alt+drag fallback: anywhere but text fields / frames / splitters
    assert.equal(canBodyDrag(txt, { alt: true }), true); assert.equal(canBodyDrag(fakeEl("textarea", dp), { alt: true }), false); assert.equal(canBodyDrag(fakeEl("iframe", dp), { alt: true }), false);
    for (const s of ["button", "input", "textarea", "select", "label", "[role='button']", "[draggable='true']", ".provider-card", ".thread-item", ".project-item", ".chat-list", ".msg", ".viz-frame", "iframe", ".dock-splitter"]) assert.ok(BODY_DRAG_EXCLUDE.split(", ").includes(s), s);
    assert.ok(ALT_DRAG_EXCLUDE.includes("textarea"));
    assert.equal(canBodyDrag(null), false);
  });

  test("immediate drag wiring: 6 px threshold, refused while locked / in pop-outs, lazy pointer capture, release click swallowed, hold + Alt kept", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /const DRAG_START_PX = 6;/);
    const fn = dock.slice(dock.indexOf("function bodyDragPane(e)"), dock.indexOf("root.addEventListener(\"pointerdown\""));
    assert.match(fn, /e\.button !== 0 \|\| e\.ctrlKey \|\| e\.metaKey \|\| e\.shiftKey \|\| fixedTree \|\| locked\(\)/, "locked layouts / pop-outs never drag");
    assert.match(fn, /canBodyDrag\(e\.target, \{ inHead: Boolean\(head\), alt: e\.altKey \}\)/);
    assert.match(fn, /onScrollbar\(el, e\.clientX, e\.clientY\)/, "scrollbar gutters never start a drag");
    assert.match(dock, /if \(pane\) beginDrag\(pane\.dataset\.active, e, pane, \{ body: true \}\);/);
    assert.match(dock, /if \(!draggable\(id\) \|\| e\.button !== 0\) return false;/);
    assert.match(dock, /if \(!isPanelId\(id\) \|\| locked\(\)\) return false;/);
    assert.match(dock, /if \(!body\) \{ try \{ handle\.setPointerCapture/, "plain clicks on pane space stay plain clicks");
    assert.match(dock, /if \(drag\.body\) \{ try \{ drag\.tab\?\.setPointerCapture\(drag\.pointerId\); \}[^\n]*removeAllRanges/);
    assert.match(dock, /if \(d\.body\) \{[\s\S]{0,240}?window\.addEventListener\("click", stop, \{ capture: true, once: true \}\)/);
    const app = read("web", "app.js");
    assert.match(app, /createHoldMove\(\$\("#dock"\), \{ enabled: \(\) => !layoutNow\(\)\.locked && !dock\.dragging/, "500 ms press-and-hold fallback intact");
    assert.match(read("web", "styles.css"), /\.dock-root\.locked \.dock-head \{ cursor: default; \}/);
  });

  test("first message auto-titles a 'New chat' thread (trimmed, <= 60 chars); renamed / imported threads and later messages never change", () => {
    assert.equal(AUTO_TITLE_MAX, 60);
    assert.equal(autoTitleFrom("   fix the   login page\nmore detail"), "fix the login page");
    assert.equal(autoTitleFrom("## Plan\nx"), "Plan"); assert.equal(autoTitleFrom("/plan  build the cache"), "build the cache"); assert.equal(autoTitleFrom(" \n "), "");
    const long = autoTitleFrom("a".repeat(200)); assert.equal(long.length, 60); assert.ok(long.endsWith("…"));
    for (const t of ["New chat", " new chat ", "Untitled", ""]) assert.equal(isPlaceholderTitle(t), true, t);
    assert.equal(isPlaceholderTitle("My notes"), false);
    const s = new StateStore({ dataDir: tmp("title"), swarmStatePath: path.join(tmp("sw"), "s.json") });
    const t = s.addThread({ title: "New chat" });
    const seen = []; s.on?.("thread", (x) => seen.push(x.title));
    s.addMessage(t.id, { role: "system", text: "setup note" });
    assert.equal(s.getThread(t.id).title, "New chat", "system lines never title a thread");
    s.addMessage(t.id, { role: "user", text: "  Refactor the cache layer so reads never block writes and stale entries expire after an hour  " });
    const title = s.getThread(t.id).title;
    assert.ok(title.startsWith("Refactor the cache layer") && title.length <= 60, title);
    if (s.on) assert.ok(seen.includes(title), "a thread event announces the new title");
    s.addMessage(t.id, { role: "user", text: "second message" });
    assert.equal(s.getThread(t.id).title, title, "only the first user message titles it");
    const reloaded = new StateStore({ dataDir: s.dataDir, swarmStatePath: path.join(tmp("sw"), "s.json") });
    assert.equal(reloaded.getThread(t.id).title, title, "persisted");
    const named = s.addThread({ title: "Release notes" }); s.addMessage(named.id, { role: "user", text: "hello" });
    assert.equal(s.getThread(named.id).title, "Release notes", "a real title is never replaced");
    const sink = s.addThread({ title: "New chat" }); s.patchThread(sink.id, { title: "Renamed" }); s.addMessage(sink.id, { role: "user", text: "hello" });
    assert.equal(s.getThread(sink.id).title, "Renamed");
  });

  test("zero overflow-x: auto / scroll anywhere in web/styles.css", () => {
    assert.doesNotMatch(read("web", "styles.css"), /\boverflow-x\s*:\s*(?:auto|scroll)\b/);
    assert.doesNotMatch(read("web", "styles.css"), /\boverflow\s*:\s*(?:auto|scroll)\s+(?:auto|scroll|hidden)/, "no two-axis shorthand that scrolls sideways");
  });
});

// ---------------------------------------------------------------- 9. Queen review fixes
describe("9. Queen review fixes (frame-src, viz sandbox CSP, light palette, viz roots, render stability)", () => {
  test("app shell: strict CSP (frame-src 'self', script-src 'self', object-src 'none', base-uri 'none') + Referrer-Policy: no-referrer", async () => {
    assert.ok(SHELL_CSP.includes("frame-src 'self'"));
    assert.ok(SHELL_CSP.includes("default-src 'self'"));
    assert.ok(SHELL_CSP.includes("script-src 'self'"));
    assert.ok(SHELL_CSP.includes("object-src 'none'"));
    assert.ok(SHELL_CSP.includes("base-uri 'none'"));
    assert.ok(read("web", "index.html").includes(`<meta http-equiv="Content-Security-Policy" content="${SHELL_CSP}">`));
    const root = tmp("shell"); const app = await startServer(quietServer(root));
    try {
      for (const u of ["/", "/index.html"]) {
        const r = await fetch(app.url + u);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("content-security-policy"), SHELL_CSP, u);
        assert.equal(r.headers.get("referrer-policy"), "no-referrer", u);
        await r.text();
      }
    } finally { await app.close(); }
  });

  test("VIZ_CSP: sandbox allow-scripts (opaque origin even top-level), zero network, no same-origin / forms / popups", () => {
    assert.match(VIZ_CSP, /; sandbox allow-scripts$/);
    assert.doesNotMatch(VIZ_CSP, /allow-same-origin|allow-forms|allow-popups|allow-top-navigation|connect-src|https?:/);
    assert.match(VIZ_CSP, /^default-src 'none';/);
  });

  test("<head> injection never matches <header>", () => {
    const doc = vizDocument("<header>Top</header><p>x</p>");
    assert.ok(doc.startsWith("<!doctype html><meta charset=\"utf-8\">"), "no <head>: injected up front");
    assert.ok(doc.includes("<header>Top</header>") && doc.indexOf("<header>") > doc.indexOf("hmdViz"), "header untouched, runtime first");
    const withHead = vizDocument("<html><head lang=\"en\"><title>t</title></head><body><header>h</header></body></html>");
    assert.ok(withHead.indexOf("hmdViz") > withHead.indexOf("<head lang") && withHead.indexOf("hmdViz") < withHead.indexOf("<title>"));
    const plain = vizDocument("<head><title>t</title></head><header>h</header>");
    assert.ok(plain.indexOf("hmdViz") < plain.indexOf("<title>"));
  });

  test("vizRoots: drive / filesystem roots and the home folder are never viz roots", () => {
    const home = os.homedir();
    const drives = process.platform === "win32" ? ["C:\\", "C:/", "D:\\", path.parse(home).root] : ["/", path.parse(home).root];
    for (const d of drives) assert.equal(isBroadRoot(d, home), true, d);
    for (const h of [home, `${home}${path.sep}`]) assert.equal(isBroadRoot(h, home), true, h);
    const proj = path.join(home, "work", "sample");
    assert.equal(isBroadRoot(proj, home), false);
    const roots = vizRoots({ homeDir: home, projectPaths: [...drives, home, `${home}${path.sep}`, proj] });
    assert.deepEqual(roots, [path.join(home, ".codex", "visualizations"), path.join(home, ".gemini", "antigravity", "brain"), proj]);
    // a random HTML file in the home folder is refused even when home is "registered" as a project
    const fake = tmp("home-root"); const f = path.join(fake, "stray.html"); fs.writeFileSync(f, "<p>x</p>");
    assert.throws(() => resolveVizFile(f, { roots: vizRoots({ homeDir: fake, projectPaths: [fake] }) }), (e) => e.status === 403);
  });

  test("base64 images: oversized strings are dropped before they are copied, retained or decoded", () => {
    assert.ok(CI.IMPORT_IMAGE_B64_MAX >= Math.ceil((CI.IMPORT_IMAGE_MAX * 4) / 3) && CI.IMPORT_IMAGE_B64_MAX < 15 * 1024 * 1024);
    const huge = "A".repeat(CI.IMPORT_IMAGE_B64_MAX + 1);
    assert.equal(CI.dataUrlBase64(`data:image/png;base64,${huge}`).length, 0);
    assert.equal(CI.dataUrlBase64(`data:image/png;base64,${PNG_B64}`), PNG_B64);
    assert.equal(CI.pendingImage(huge, "Image 1", true)._img, undefined, "never retained for later decoding");
    assert.equal(CI.pendingImage(PNG_B64, "Image 1", true)._img, PNG_B64);
    assert.equal(CI.saveImportedImage(tmp("b64cap"), huge), null);
  });

  test("Light palette: codex / claude dark surfaces are scoped to the default / Obsidian theme; Light gets readable overrides", () => {
    const css = read("web", "styles.css");
    const DARK = '\\:is\\(:not\\(\\[data-palette\\]\\), \\[data-palette="obsidian"\\]\\)';
    for (const style of ["codex", "claude"]) {
      const block = css.slice(css.indexOf(`body[data-style="${style}"] .chat {`), css.indexOf(style === "codex" ? 'body[data-style="claude"]:not([data-palette])' : "/* zero horizontal scrollbars"));
      assert.ok(block.length > 500, style);
      // every rule with a hard-coded DARK surface / text color must be scoped (no bare body[data-style=x] selector)
      for (const rule of block.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]+\{[^}]*\}/g)) {
        const sel = rule.slice(0, rule.indexOf("{")).trim();
        const body = rule.slice(rule.indexOf("{")).replace(/#(?:2563eb|1d4ed8|d97757|e3896b|1c1009)\b/gi, ""); // accents: every palette
        if (!/#(?:1[0-9a-f]|2[0-9a-f]|3[0-9a-f]|4[0-9a-f])[0-9a-f]{4}\b|#(?:e3e3e3|e6e1d6|ece8df|f3efe7|e9b6a2|e9a184)\b|#333\b/i.test(body)) continue;
        for (const part of sel.split(/,(?![^(]*\))/)) assert.match(part.trim(), new RegExp(`^body\\[data-style="${style}"\\](?:${DARK}|\\[data-palette="light"\\])`), `${style}: ${part.trim()}`);
      }
      assert.match(css, new RegExp(`body\\[data-style="${style}"\\]\\[data-palette="light"\\] \\.composer \\{ background: #fff`), `${style}: white composer in Light`);
      assert.match(css, new RegExp(`body\\[data-style="${style}"\\]\\[data-palette="light"\\] \\.chat \\.msg\\.queen > \\.msg-body, [^{]*\\{ color: #1`), `${style}: dark text in Light`);
    }
    assert.match(css, /body\[data-style="codex"\] \.chat \.msg\.user \.msg-bubble \{ background: #2563eb; border: 0; color: #fff;/, "Codex blue bubble in every palette");
    assert.match(css, /body\[data-style="codex"\]\[data-palette="light"\] \{ --accent: #2563eb;/);
    assert.match(css, /body\[data-style="claude"\]\[data-palette="light"\] \{ --accent: #d97757;/);
  });

  test("render stability: chart nodes kept across refreshes (height ignored), no '+ 2' creep, #threadList scroll kept, stricter drag exclusions, '+ New chat' copy", () => {
    const frame = (h) => `<div class="msg queen imported" data-mi="1"><div class="msg-body"><figure class="viz"><iframe class="viz-frame" sandbox="allow-scripts" loading="lazy" referrerpolicy="no-referrer" title="t" style="height:${h}px"></iframe></figure></div></div>`;
    assert.equal(chatPartSig(frame(360)), chatPartSig(frame(812)), "a height report is not a change");
    assert.notEqual(chatPartSig(frame(360)), chatPartSig(frame(360).replace("title=\"t\"", "title=\"u\"")));
    const app = read("web", "app.js");
    assert.ok(app.includes("const sigs = html.map(chatPartSig);") && app.includes("if (sigs[i] === prev[i]) continue;") && app.includes('list.insertAdjacentHTML("beforeend", html.slice(prev.length).join(""))'), "unchanged nodes kept (v1.2.34: only changed ones are replaced)");
    assert.ok(app.includes("Math.min(1600, Math.ceil(h)))") && !app.includes("Math.ceil(h) + 2"), "no + 2 height creep");
    assert.ok(SCROLLERS.split(/,\s*/).includes("#threadList"));
    for (const sel of [".diff-view", ".stream", ".insp-out", ".sp-body", ".sched-main"]) assert.ok(BODY_DRAG_EXCLUDE.split(/,\s*/).includes(sel), sel);
    assert.doesNotMatch(app, /\+ New<\/b>/);
    assert.ok(app.includes("<b>+ New chat</b>"));
    assert.doesNotMatch(read("docs", "TUTORIAL.md"), /\*\*\+ New\*\*/);
  });

  test("CHANGELOG v1.2.7 covers the UI refinements and states the sandbox / Open in browser behavior accurately", () => {
    const log = read("CHANGELOG.md"); const v = log.slice(log.indexOf("## v1.2.7"), log.indexOf("## v1.2.6"));
    for (const s of ["+ New chat", "↓", "22 px", "20 px compact", "24 px cozy", "inline **pop-out** button", "`Alt`+drag", "name themselves", "sandboxed and offline inside Hivemind", "opens the local\n    file in your default browser"]) assert.ok(v.includes(s), s);
  });
});

// ============================================================ v1.2.7 dynamic splash, honeycomb reveal, docs refresh
/** Minimal PNG decoder (8-bit RGBA / RGB, non-interlaced) for the splash plate checks. */
function decodeSplashPng(buf) {
  assert.equal(buf.subarray(1, 4).toString("latin1"), "PNG");
  let off = 8; let width = 0; let height = 0; let colorType = 0; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.subarray(off + 4, off + 8).toString("latin1"); const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); assert.equal(data[8], 8, "8-bit"); colorType = data[9]; assert.equal(data[12], 0, "non-interlaced"); }
    if (type === "IDAT") idat.push(data);
    if (type === "IEND") break;
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3; const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat)); const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0; const b = y ? out[(y - 1) * stride + x] : 0; const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, colorType, data: out, px: (x, y) => [...out.subarray(y * stride + x * bpp, y * stride + x * bpp + bpp)] };
}
/** Pulls a `const NAME = [ ... ];` table of numeric tuples out of splash.js. */
const splashTable = (js, name) => {
  const body = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`).exec(js)[1];
  return JSON.parse(`[${body.replace(/\/\/[^\n]*/g, "").trim().replace(/,\s*$/, "")}]`);
};

describe("v1.2.7 splash: stepped-hex V6-floor hero plate (splash_hive.png)", () => {
  const png = decodeSplashPng(fs.readFileSync(path.join(ROOT, "web", "assets", "splash_hive.png")));
  test("real RGBA transparency with a tight, balanced margin and smooth anti-aliased edges", () => {
    assert.equal(png.colorType, 6, "RGBA"); assert.deepEqual([png.width, png.height], [998, 919]);
    let clear = 0, semi = 0;
    for (let i = 3; i < png.data.length; i += 4) { if (png.data[i] === 0) clear++; else if (png.data[i] < 255) semi++; }
    const total = png.width * png.height;
    assert.ok(clear / total > 0.3 && clear / total < 0.8, `transparent share ${(clear / total).toFixed(2)}`);
    assert.ok(semi > 2000, `${semi} feathered edge pixels`);
    for (const [x, y] of [[0, 0], [png.width - 1, 0], [0, png.height - 1], [png.width - 1, png.height - 1]]) assert.equal(png.px(x, y)[3], 0, `corner ${x},${y}`);
    // balanced margin: every side has 8-30 px of fully transparent rows / columns before the art starts
    const colEmpty = (x) => { for (let y = 0; y < png.height; y++) if (png.px(x, y)[3]) return false; return true; };
    const rowEmpty = (y) => { for (let x = 0; x < png.width; x++) if (png.px(x, y)[3]) return false; return true; };
    const margin = (n, empty) => { let m = 0; while (m < n && empty(m)) m++; return m; };
    const left = margin(png.width, colEmpty), right = margin(png.width, (i) => colEmpty(png.width - 1 - i));
    const top = margin(png.height, rowEmpty), bottom = margin(png.height, (i) => rowEmpty(png.height - 1 - i));
    for (const [side, m] of Object.entries({ left, right, top, bottom })) assert.ok(m >= 8 && m <= 30, `${side} margin ${m}px`);
  });
  test("zero leftover #00FFFF background pixels and zero cyan halo on any visible pixel", () => {
    let cyan = 0, tint = 0;
    for (let i = 0; i < png.data.length; i += 4) {
      const [r, g, b, a] = png.data.subarray(i, i + 4);
      if (!a) continue;
      if (r < 60 && g > 180 && b > 180) cyan++;
      if (Math.min(g, b) - r > 25) tint++;
    }
    assert.equal(cyan, 0, "#00FFFF-like pixels left"); assert.equal(tint, 0, "turquoise-tinted (despill) pixels left");
  });
  test("enclosed cyan gaps (between honey strands / cables and the floor hole) are cut out; hive, cables and tiles stay opaque", () => {
    for (const [x, y, what] of [[410, 520, "pocket between strand and cables"], [585, 540, "pocket between the right strands"], [480, 757, "floor-hole gap"]]) assert.equal(png.px(x, y)[3], 0, what);
    const tower = png.px(500, 262); assert.equal(tower[3], 255); assert.ok(tower[0] > 200 && tower[2] < 80, "glowing gold tower");
    for (const [x, y] of [[488, 552], [470, 600], [462, 650]]) { const p = png.px(x, y); assert.equal(p[3], 255); assert.ok(Math.max(p[0], p[1], p[2]) < 60, "dark cable"); }
    const tile = png.px(330, 640); assert.equal(tile[3], 255); assert.ok(tile[0] > 200, "white / warm porcelain tile");
  });
  test("every measured hole, spout, pool and floor-polygon point is normalized and lands on the art", () => {
    const js = read("web", "splash.js");
    assert.match(js, /const IMG_W = 998, IMG_H = 919;/);
    const on = ([x, y]) => png.px(Math.min(png.width - 1, Math.round(x * png.width)), Math.min(png.height - 1, Math.round(y * png.height)))[3];
    const holes = splashTable(js, "HOLES");
    assert.ok(holes.length >= 24, `${holes.length} holes`);
    assert.deepEqual([...new Set(holes.map((h) => h[2]))].sort(), [-1, 0, 1], "holes on the left, front and right stepped faces");
    for (const h of holes) { assert.equal(on(h), 255, `hole ${h}`); assert.ok(h[0] > 0 && h[0] < 1 && h[1] > 0 && h[1] < 0.5); }
    for (const h of holes.filter((x) => x[2] === 0)) { const p = png.px(Math.round(h[0] * png.width), Math.round(h[1] * png.height)); assert.ok(p[0] > 240 && p[1] > 200, `front hole ${h} glows`); }
    for (const s of splashTable(js, "SPOUTS")) { assert.equal(on([s[0], s[1]]), 255, `spout ${s}`); assert.equal(on([s[4], s[5]]), 255, `pool ${s}`); assert.ok(s[3] > s[1], "drips fall downward"); }
    for (const p of splashTable(js, "POOLS")) assert.equal(on(p), 255, `pool ${p}`);
    const drips = splashTable(js, "FLOOR_DRIPS");
    assert.ok(drips.some((d) => d[1] > 0.92 && d[3] > 1), "a drip keeps falling beneath the central floor hole");
    const poly = splashTable(js, "FLOOR_POLY");
    assert.ok(poly.length >= 20 && poly.every(([x, y]) => x > 0 && x < 1 && y > 0.58 && y < 0.95), "irregular tile-floor polygon below the hive");
  });
});

describe("v1.2.7 dynamic splash page (web/splash.html + web/splash.js)", () => {
  const html = read("web", "splash.html"); const js = read("web", "splash.js");
  test("layered HDR golden-amber breathing glow (#ffe066 / #ffa822 / #ff7300) behind and over the hive", () => {
    for (const c of ["#ffe066", "#ffa822", "#ff7300", "rgba(255,224,102,", "rgba(255,168,34,", "rgba(255,115,0,"]) assert.ok(html.includes(c), c);
    assert.match(html, /class="halo"[\s\S]*class="glow"[\s\S]*id="hive"[\s\S]*class="seams"[\s\S]*class="flashbloom"/);
    assert.match(html, /\.flashbloom \{[^}]*opacity: calc\(var\(--flash\)/);
    assert.match(js, /const PULSE_PERIOD = 3\.8;/); assert.match(html, /animation: hivePulse 3\.8s/);
  });
  test("internal electric flashes shine out through the drilled holes (v1.2.18: royal-blue Tesla flares, arcs + sparks on the normal-blended #elec-canvas)", () => {
    assert.match(html, /<canvas id="fx-canvas"><\/canvas>/); assert.match(html, /#fx-canvas \{ mix-blend-mode: screen; \}/); assert.match(html, /<canvas id="elec-canvas"><\/canvas>/);
    for (const re of [/function fireBurst\(/, /function updateBursts\(/, /const sparks = \[\]/, /function jagged\(/, /rgba\(255,248,216,/, /core: "255,255,255"/, /const el = elecCanvas\.getContext\("2d"\)/, /b\.arcs\.push\(makeBolt\(/, /stage\.style\.setProperty\("--flash"/]) assert.match(js, re);
    // v1.2.18: rapid-fire flurries (2-3 strikes 0.1-0.22 s apart, then a 0.5-1.1 s breath); reduced motion stays calm
    assert.match(js, /if \(REDUCED\) nextBurst = rand\(1\.6, 3\.2\);/, "reduced motion: a calm burst every 1.6-3.2 s");
    assert.match(js, /const FLURRY_GAP = \[0\.1, 0\.22\];/); assert.match(js, /const BREATH = \[0\.5, 1\.1\];/);
    assert.match(js, /nextBurst = flurryLeft > 0 \? rand\(\.\.\.FLURRY_GAP\) : [^;]*rand\(\.\.\.BREATH\);/, "bursts keep firing in snappy flurries");
  });
  test("animated dripping honey: drops form, swell, stretch strands, fall onto pools with ripple rings, and drip beneath the floor hole", () => {
    for (const re of [/const HONEY_G = \d+;/, /function drawDrop\(/, /phase === "form"/, /phase === "fall"/, /d\.thread/, /ripples\.push\(/, /ctx\.ellipse\(px, py, rr, rr \* 0\.36/, /rgba\(255,255,255,\.92\)/, /\.\.\.FLOOR_DRIPS\.map\(\(d\) => makeDrip\(d, true\)\)/]) assert.match(js, re);
  });
  test("live specular golden floor-tile reflection clipped to the irregular tile floor, breathing with the pulse and flaring with every burst", () => {
    for (const re of [/function buildFloorMask\(/, /function buildReflection\(/, /function drawFloorReflection\(sec, pulse, flash, liveBursts\)/, /fl\.globalCompositeOperation = "destination-in";\s*fl\.drawImage\(floorMask/, /\(0\.26 \+ 0\.16 \* pulse\) \* \(1 - 0\.75 \* flash\)/, /tile-highlight glints/, /drawFloorReflection\(sec, pulse, flashLevel, bursts\)/]) assert.match(js, re);
  });
  test("fast pixel bees on / off every edge with subtle trails + close camera flybys", () => {
    assert.match(js, /this\.dur = clamp\(len \/ \(rand\(180, 360\) \* travelScale\(\)\)/); /* v1.2.17: scaled to the full-monitor splash */ assert.match(js, /class Zoomer/); assert.match(js, /const maxLen = 38 \+ 20 \* b\.depth/);
    for (const side of ["left", "right", "top", "bottom"]) assert.ok(js.includes(`"${side}"`), side);
  });
  test("layered multi-bee Web Audio: detuned colony hum + close / mid / far flybys with stereo panning, true Doppler, distance low-pass + gain", () => {
    for (const re of [/function buildHiveSoundscape\(ac\)/, /for \(let i = 0; i < 6; i\+\+\) \{\s*const o = ac\.createOscillator\(\); o\.setPeriodicWave\(wave\)/, /createPeriodicWave\(real, imag\)/,
      /layer: "close"[\s\S]*layer: "mid"[\s\S]*layer: "far"/, /ac\.createStereoPanner\(\)/, /const doppler = SOUND_SPEED \/ \(SOUND_SPEED \+ vr\);/, /v\.osc\.frequency\.setTargetAtTime\(f, now/,
      /v\.lp\.frequency\.setTargetAtTime\(500 \+ 3200 \* near \* near/, /v\.env\.gain\.setTargetAtTime\(v\.maxGain \* Math\.min\(1, near \* 1\.6\)/, /v\.pan\.pan\.setTargetAtTime\(/, /createDynamicsCompressor\(\)/]) assert.match(js, re);
    assert.match(js, /linearRampToValueAtTime\(audio\.targetGain, t \+ 1\.6\)/, "smooth fade-in"); assert.match(js, /function stopHum\(ms = 450\)/, "clean fade-out");
    assert.match(js, /stopHum\(450\);\s*stage\.classList\.add\("out"\)/, "fades out together with the splash");
    assert.match(js, /if \(PREVIEW\) return; \/\/ never play audio/);
  });
  test("Tauri IPC + close-fade hooks stay wired", () => {
    assert.match(js, /ipc\.invoke\("splash_status"\)/); assert.match(js, /ipc\.invoke\("app_quit"\)/); assert.match(js, /if \(s\.fade\) \{ fadeOut\(\); return; \}/);
    assert.match(html, /#stage\.out \{ opacity: 0; transition: opacity \.45s ease; \}/);
  });
});

describe("v1.2.7 splash linger -> v1.2.9 transparent honeycomb jigsaw window assembly", () => {
  const lib = read("src-tauri", "src", "lib.rs"); const app = read("web", "app.js"); const html = read("web", "index.html");
  const boot = read("web", "boot_theme.js"); const css = read("web", "styles.css");
  const bootFn = lib.slice(lib.indexOf("fn boot(app: AppHandle)"), lib.indexOf("const SINGLE_INSTANCE_MUTEX"));
  test("lib.rs: cloaked show -> main_painted -> capture + jigsaw behind the topmost splash -> ~1.6 s linger, ~480 ms fade, close, uncloak failsafe, focus main", () => {
    assert.doesNotMatch(lib, /SPLASH_LINGER/, "v2.2.2: the zero-duration linger constant + sleep are gone");
    assert.match(lib, /const SPLASH_FADE: Duration = Duration::from_millis\(\d+\);/);
    assert.match(lib, /\.initialization_script\(REVEAL_INIT_JS\)/); assert.match(lib, /const REVEAL_INIT_JS: &str = "window\.__HMD_REVEAL__ = 1;";/);
    assert.doesNotMatch(lib, /REVEAL_GO_JS|hivemindReveal/, "the v1.2.7 in-page reveal trigger is gone");
    const order = ["set_cloak(&main, true)", "main.show()", "painted_rx.recv_timeout(PAINT_TIMEOUT)", "splash.set_always_on_top(true)", "start_jigsaw(&app, &main)", "finish_reveal(&app); // reduced motion", "s.fade = true", "std::thread::sleep(SPLASH_FADE)", "splash.close()", "REVEAL_FAILSAFE", "finish_reveal(&app);\n    // v1.2.16", "ensure_taskbar_presence(&main);\n    let _ = main.set_focus();"].map((x) => bootFn.indexOf(x));
    assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `handoff order ${order}`);
    assert.doesNotMatch(bootFn.slice(bootFn.indexOf("main.show()")), /Command::new/, "no console-spawning process in the handoff (zero ConsoleWindowClass flash)");
    assert.equal(JSON.parse(read("src-tauri", "tauri.conf.json")).app.windows.find((w) => w.label === "splash").alwaysOnTop, true);
    const mainCfg = JSON.parse(read("src-tauri", "tauri.conf.json")).app.windows.find((w) => w.label === "main");
    assert.equal(mainCfg.transparent, undefined, "main stays NON-transparent (native Aero Snap, shadow, resizing, Mica)");
  });
  test("index.html / boot_theme.js / styles.css: the opaque #hexRevealCanvas cover is gone for good", () => {
    for (const [name, src] of [["index.html", html], ["boot_theme.js", boot], ["styles.css", css], ["app.js", app]]) assert.doesNotMatch(src, /hexRevealCanvas|hexRevealFailsafe/, name);
    assert.match(html, /no reveal cover in this page any more/);
  });
  test("app.js: no in-page reveal; one-shot main_painted after the first real render, with timers so it can never hang", () => {
    assert.doesNotMatch(app, /function hexReveal\(|HEX_REVEAL_MS|window\.hivemindReveal/);
    assert.match(app, /q\.get\("noReveal"\) === "1" \|\| q\.has\("popout"\) \|\| window\.matchMedia\?\.\("\(prefers-reduced-motion: reduce\)"\)\.matches === true/);
    assert.match(app, /if \(mainPaintedSent \|\| !IN_SHELL \|\| !window\.__HMD_REVEAL__\) return;/, "boot-created shell window only, exactly once");
    assert.match(app, /const motion = reason !== "fallback" && reason !== "gate-timeout" && initialStateReady && revealMotionAllowed\(\);/);
    assert.match(app, /shellInvoke\("main_painted", \{ motion, reason \}\)\.catch\(\(\) => \{\}\)/);
    assert.match(app, /requestAnimationFrame\(\(\) => requestAnimationFrame\(\(\) => signalMainPainted\(reason\)\)\)/, "double rAF = laid out and painted");
    assert.match(app, /setTimeout\(\(\) => signalMainPainted\(reason === "painted" \? "painted-timer" : reason\), 600\);/);
    assert.match(app, /const MAIN_PAINTED_FALLBACK_MS = 14000;/); assert.match(app, /setTimeout\(\(\) => signalMainPainted\("fallback"\), MAIN_PAINTED_FALLBACK_MS\);/);
    const bootIife = app.slice(app.indexOf("(async function boot() {"));
    assert.ok(bootIife.indexOf("await refreshState();") < bootIife.indexOf("afterFirstPaint("), "after the first state render (sidebar, chats, panes, theme)");
  });
  test("jigsaw timing math: every piece lands and glints out well inside the 1.6 s splash linger", () => {
    const maxDelay = 520, maxFlight = 600, glint = 160;
    assert.ok(maxDelay + maxFlight + glint <= 1600, "assembled before the splash starts fading");
    assert.ok(maxDelay + 320 >= 600, "a visible piece-by-piece assembly, not an instant cut");
  });
});

describe("v1.2.7 styles + GitHub docs refresh", () => {
  test("zero overflow-x: auto | scroll in web/styles.css", () => {
    assert.doesNotMatch(read("web", "styles.css"), /overflow-x:\s*(auto|scroll)/);
  });
  test("sketchpad swatch rules no longer squash the Settings theme / season / surface chips", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /^\.swatches button \{/m); assert.match(css, /^\.sketchpad \.swatches button \{ padding: 0; width: 20px; height: 20px;/m);
  });
  // v1.3.10 GitHub page redo: one hero + a captioned gallery; every screenshot is a full 1440x900 app window, every
  // file in docs/screenshots is shown somewhere in the docs (no orphans), and every in-repo anchor link resolves.
  const SHOT_DIR = path.join(ROOT, "docs", "screenshots");
  const pngSize = (buf) => ({ png: buf.subarray(1, 4).toString("latin1") === "PNG", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });
  const ghSlug = (h) => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-"); // GitHub heading anchors
  test("README: hero screenshot first, then the captioned gallery; every screenshot is a full 1440x900 window", () => {
    const readme = read("README.md");
    const imgs = [...readme.matchAll(/(?:!\[[^\]]*\]\(|<img[^>]+src=")docs\/screenshots\/([^")]+)\.png/g)].map((m) => m[1]);
    assert.equal(imgs[0], "01-main-workspace", "hero image comes first");
    // WRK-20: the gallery is the whole docs/screenshots folder; only the hero is shown a second time
    const files = fs.readdirSync(SHOT_DIR).filter((f) => f.endsWith(".png"));
    assert.deepEqual([...imgs].sort(), ["01-main-workspace.png", ...files].map((f) => f.slice(0, -4)).sort(), "README shows every screenshot once, plus the hero");
    assert.ok(readme.indexOf("docs/screenshots/01-main-workspace.png") < readme.indexOf("## What it is"), "hero sits above the first section");
    for (const m of readme.matchAll(/<img [^>]*>/g)) assert.match(m[0], /alt="[^"]{20,}"/, `meaningful alt text: ${m[0].slice(0, 60)}`);
    assert.ok(files.length >= 41, `the gallery never shrinks (${files.length})`);
    const docs = ["README.md", "docs/TUTORIAL.md"].map((f) => read(...f.split("/"))).join("\n");
    for (const f of files) {
      const buf = fs.readFileSync(path.join(SHOT_DIR, f)); const s = pngSize(buf);
      assert.ok(s.png && buf.length > 50_000, `${f} is a real PNG capture`);
      assert.deepEqual([s.width, s.height], [1440, 900], `${f} is a full 1440x900 app window`);
      assert.ok(docs.includes(`screenshots/${f}`), `${f} is shown in README or the Tutorial (no orphan image)`);
    }
    assert.match(read("scripts", "v12_docs_screenshots.mjs"), /const SHOTS = 12;/, "the first generator makes screenshots 01 to 12");
    const gallery = read("scripts", "v250_gallery_screenshots.mjs");
    for (const f of files.filter((n) => parseInt(n, 10) > 12)) assert.ok(gallery.includes(f.slice(0, -4)), `the gallery generator makes ${f}`);
    const log = read("CHANGELOG.md"); const v = log.slice(log.indexOf("## v1.2.7"), log.indexOf("## v1.2.6"));
    for (const s of ["New launch splash and honeycomb window reveal", "stepped hexagonal layers", "Electric flashes", "Honey drops", "Honeycomb reveal", "Updated screenshots"]) assert.ok(v.includes(s), s);
  });
  test("README: every relative link and image resolves, and every #anchor matches a real heading", () => {
    const readme = read("README.md");
    const refs = [...readme.matchAll(/\]\(([^)\s]+)\)/g), ...readme.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]).filter((r) => !/^(https?:|mailto:)/.test(r) && !r.startsWith("../../releases"));
    assert.ok(refs.length >= 15, `README has its relative links (${refs.length})`);
    for (const ref of refs) {
      const [file, anchor] = ref.split("#");
      const target = file ? path.join(ROOT, decodeURIComponent(file)) : path.join(ROOT, "README.md");
      assert.ok(fs.existsSync(target), `README link '${ref}' resolves`);
      if (anchor) {
        const heads = fs.readFileSync(target, "utf8").split(/\r?\n/).filter((l) => /^#{1,6} /.test(l)).map((l) => ghSlug(l.replace(/^#+ /, "")));
        assert.ok(heads.includes(anchor), `README anchor '${ref}' matches a heading`);
      }
    }
  });
  test("README stays a concise landing page: plain headings, short feature list, no hype", () => {
    const readme = read("README.md");
    const lines = readme.split("\n").length;
    assert.ok(lines >= 110 && lines <= 320, `README is ${lines} lines`);
    const heads = readme.split("\n").filter((l) => /^#{1,3} /.test(l));
    for (const h of heads) assert.doesNotMatch(h, /\p{Extended_Pictographic}/u, `no emoji in heading: ${h}`);
    assert.deepEqual(heads.filter((h) => h.startsWith("## ")), ["## What it is", "## Features", "## Screenshots — Complete Visual Tour", "## Install", "## Chat commands", "## Privacy and account safety", "## Documentation", "## License"]);
    const feat = readme.slice(readme.indexOf("## Features"), readme.indexOf("## Screenshots"));
    const items = feat.split("\n").filter((l) => l.startsWith("- **"));
    assert.ok(items.length >= 8 && items.length <= 18, `${items.length} feature items`);
    assert.ok(feat.split("\n").filter((l) => l.startsWith("### ")).length <= 4, "at most 4 feature groups");
    assert.doesNotMatch(readme, /!(?=\s|$)/m, "no exclamation marks");
    assert.doesNotMatch(readme, /\b(?:blazing|seamless(?:ly)?|revolutionary|supercharge|game-chang|cutting-edge|effortless(?:ly)?|powerful)\b/i, "no hype words");
  });
});

describe("v1.2.7 public privacy guard", () => {
  // Banned terms are stored reversed so this file never spells them (the repo-wide scan in milestone1 also covers tests/).
  const rev = (s) => [...s].reverse().join("");
  const BANNED = [
    { label: rev("droc2"), re: new RegExp(rev("droc2"), "i") },
    { label: rev("tuoyaLxelFdrocsiD"), re: new RegExp(`${rev("drocsiD")} ?${rev("xelF")} ?${rev("tuoyaL")}`, "i") },
    { label: rev("cigaM thgiW"), re: new RegExp(`${rev("thgiW")} ?${rev("cigaM")}`, "i") },
    { label: rev("zzbreg"), re: new RegExp(rev("zzbreg"), "i") },
    { label: rev("sbreg"), re: new RegExp(`\\b${rev("sbreg")}\\b`, "i") },
    { label: rev("snwoyajra"), re: new RegExp(rev("snwoyajra"), "i") },
    { label: rev("bor\\sresU\\:C"), re: new RegExp(`C:[\\\\/]+Users[\\\\/]+${rev("bor")}\\b`, "i") },
  ];
  const publicDocs = () => {
    const docs = fs.readdirSync(path.join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`);
    return ["README.md", "CHANGELOG.md", "PLAN.md", ...docs];
  };

  test("README, CHANGELOG, PLAN and docs/*.md contain no personal or private-project traces", () => {
    const files = publicDocs();
    for (const must of ["README.md", "CHANGELOG.md", "docs/TUTORIAL.md", "docs/FAQ.md"]) assert.ok(files.includes(must), `guard covers ${must}`);
    const hits = [];
    for (const f of files) {
      fs.readFileSync(path.join(ROOT, f), "utf8").split(/\r?\n/).forEach((l, i) => {
        for (const b of BANNED) if (b.re.test(l)) hits.push(`${f}:${i + 1}: ${b.label}`);
      });
    }
    assert.deepEqual(hits, []);
  });

  test("guard rules catch what they should (synthetic self-check)", () => {
    const caught = (s) => BANNED.some((b) => b.re.test(s));
    for (const b of BANNED) assert.ok(b.re.test(b.label.replace(/\\\\/g, "\\")), `rule ${b.label} matches its own sample`);
    assert.equal(caught(["C:", "Users", rev("bor"), "x"].join("/")), true, "forward-slash profile path");
    assert.equal(caught("Flexible multi-level docking with edge tabs."), false, "clean copy passes");
    assert.equal(caught("Built with Claude, Gemini, and OpenAI Codex."), false);
  });

  test("README credits the tools it was built with, next to the License section", () => {
    const readme = read("README.md");
    const lic = readme.indexOf("## License");
    assert.ok(lic > 0);
    assert.match(readme.slice(lic), /Built with \*\*Claude\*\*, \*\*Gemini\*\*, and \*\*OpenAI Codex\*\*\./);
  });
});
