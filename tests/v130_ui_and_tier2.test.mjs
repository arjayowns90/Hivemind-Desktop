// v1.3.0 Wave 4: UI Fixes, Sidebar Polish & Tier 2 Power-User Features
// Covers:
//  A1. Turn-scrubber (#turnScrubber) Auto-Hide glide coordination (open/close shift, pinned zero-shift)
//  A2. Zero scrollbars on metrics/charts/models/protocol + single-row .m-pills
//  A3. Tight default sidebar layout proportions
//  A4. Consistent Projects & Threads pill shapes across normal sidebar widths (~210-340 px)
//  B1. Sketchpad lossless Light/Dark toggle + bounded vector undo memory + composer unification
//  B2. Plan Markdown->Checklist & Settings dirty-close guards + Scheduled confirmBox (zero native confirm)
//  B3. Light-theme contrast fixes (.toast, .dock-ghost, .dock-undo, .composer-menu, .context-pop, board_graph)
//  B4. board_graph.js CSS-zoom coordinate conversion
//  B5. settings_modal listener cleanup + lazy per-section API load, Voice PTT blocking, memoMsgMd, notified cap, a11y
//  C1. Project File Explorer tree + containment + Code Viewer syntax highlighting (XSS-safe)
//  C2. Per-file Git stage / unstage / revert endpoints + option-injection & traversal rejection + confirm gate
//  C3. Chat in-thread Ctrl+F search (zero Browser conflict) + Regenerate Reply
//  C4. Voice mic selector persistence/fallback + voice_models.mjs HTTP Range resumable downloads (206 / 200 / 416 / hash)

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { scrubberAutoHideShift } from "../web/turn_scrubber.js";
import { MAX_SKETCH_UNDO } from "../web/sketchpad.js";
import { canvasPointerToWorld, boardThemePalette } from "../web/board_graph.js";
import { buildFileTree, filterFilePaths, fileIconFor, isImageFilePath } from "../web/file_explorer.js";
import { highlightCodeLine } from "../web/side_preview.js";
import { shouldHandleChatFind } from "../web/chat_search.js";
import { audioConstraintsFor, isVoicePttBlocked } from "../web/voice.js";
import { messageMenu } from "../web/menu_items.js";
import * as F from "../web/flex_tree.js";
import { migrateVoice, normalizeUiSettings } from "../server/state_store.mjs";
import { createModelManager } from "../server/voice_models.mjs";
import { stageFiles, unstageFiles, revertFiles } from "../server/git_ops.mjs";
import { startServer } from "../server/index.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const CSS = read("web", "styles.css");
const APP = read("web", "app.js");
const HTML = read("web", "index.html");
const SETTINGS = read("web", "settings_modal.js");
const PLAN = read("web", "plan_panel.js");
const SCHED = read("web", "scheduled_panel.js");
const SKETCH = read("web", "sketchpad.js");
const AUTOHIDE = read("web", "auto_hide.js");
const SCRUBBER = read("web", "turn_scrubber.js");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ====================================================================================== PART A
describe("v1.3.0 Part A: Auto-Hide Turn Scrubber, Zero Widget Scrollbars, Tight Layout & Consistent Pills", () => {
  test("A1: scrubberAutoHideShift glides inward on open left/right auto-hide sidebar and returns 0 when pinned/closed", () => {
    // Pinned / closed -> zero shift
    assert.equal(scrubberAutoHideShift({ leftOpen: false, rightOpen: false, railLeft: 20, hostWidth: 1100 }), 0);
    // Left auto-hide sidebar opens over left rail (240px wide) -> glides right cleanly beside it
    const shiftRight = scrubberAutoHideShift({ leftOpen: true, leftOverlayRight: 232, railLeft: 20, railWidth: 20, hostWidth: 1100 });
    assert.equal(shiftRight, 222);
    // Right auto-hide sidebar opens and overlaps rail -> glides left cleanly beside it
    const shiftLeft = scrubberAutoHideShift({ rightOpen: true, rightOverlayLeft: 800, railLeft: 820, railWidth: 20, hostWidth: 1100 });
    assert.equal(shiftLeft, -50);
    // Right auto-hide sidebar far from a left-side rail -> does NOT erroneously push rail off-screen
    assert.equal(scrubberAutoHideShift({ rightOpen: true, rightOverlayLeft: 800, railLeft: 20, railWidth: 20, hostWidth: 1100 }), 0);
    // Clamped inside host bounds
    assert.ok(scrubberAutoHideShift({ leftOpen: true, leftOverlayRight: 2000, railLeft: 20, railWidth: 20, hostWidth: 500 }) <= 452);

    // CSS + JS wiring checks: exact .18s ease match + reduced-motion + #turnScrubber id + hmd-autohide event
    assert.match(AUTOHIDE, /ahOpenLeft/);
    assert.match(AUTOHIDE, /ahOpenRight/);
    assert.match(AUTOHIDE, /new CustomEvent\("hmd-autohide"/);
    assert.match(SCRUBBER, /rail\.id = "turnScrubber"/);
    assert.match(SCRUBBER, /addEventListener\("hmd-autohide"/);
    assert.match(CSS, /\.turn-scrubber \{[^}]*transform: translateX\(var\(--ts-ah-shift, 0px\)\)[^}]*transition: transform \.18s ease;/);
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{ \.turn-scrubber \{ transition: none; \} \}/);
  });

  test("A2 & A3: zero scrollbars on metrics/charts/models/protocol, single-row .m-pills, zero overflow-x: auto|scroll, tight Minimalist Gen 1", () => {
    assert.doesNotMatch(CSS, /overflow-x\s*:\s*(auto|scroll)/i, "HARD RULE: zero overflow-x: auto/scroll in styles.css");
    assert.match(CSS, /\.dock-pane\[data-active="metrics"\] > \.dock-body,\s*\.dock-pane\[data-active="charts"\] > \.dock-body,\s*\.dock-pane\[data-active="models"\] > \.dock-body,\s*\.dock-pane\[data-active="protocol"\] > \.dock-body \{ overflow: hidden !important;/);
    assert.doesNotMatch(CSS, /\.m-pills\s*\{[^}]*flex-wrap:\s*wrap\b/, ".m-pills must NEVER wrap to 2 rows");
    assert.match(CSS, /\.m-pills \{[^}]*flex-wrap: nowrap;/);
    assert.match(CSS, /@container metrics \(max-width: 175px\)/);

    const t = F.builtinTree("Minimalist Gen 1");
    assert.deepEqual(t.sizes, [14, 46, 40]);
    assert.deepEqual(F.listPanels(t.children[0]), ["threads", "metrics"]);
    assert.deepEqual(F.listPanels(t.children[2]), ["charts", "models", "protocol", "bees"]);
    assert.ok(t.children[0].sizes[1] <= 26, "left metrics slot is snug");
    assert.ok(t.children[2].sizes[0] <= 36 && t.children[2].sizes[1] <= 18 && t.children[2].sizes[2] <= 17 && t.children[2].sizes[3] >= 29, "right Live Usage/Models/Protocol snug, Bees flexible");
  });

  test("A4: Projects & Threads pills locked to consistent shapes across normal widths (> 150 px) and exempt from data-tight padding jump", () => {
    assert.match(CSS, /\.dock-pane\[data-tight\]:not\(\[data-active="threads"\]\) \.dock-body\.scroll/);
    assert.match(CSS, /@container sb \(min-width: 151px\) \{[\s\S]*?#threadTop \.sb-new \{ height: 28px;[\s\S]*?#threadList li\.proj-group \{ height: 26px;[\s\S]*?#threadList li\[data-id\] \{ height: 28px;/);
  });
});

// ====================================================================================== PART B
describe("v1.3.0 Part B: Sketchpad, Unsaved Guards, Light Contrast, Board Zoom & Hygiene", () => {
  test("B1: Sketchpad uses lossless vector layer (no ImageData undo bloat) and composer + > Sketch routes to dockable tab", () => {
    assert.equal(MAX_SKETCH_UNDO, 30);
    assert.doesNotMatch(SKETCH, /getImageData\(/, "no 97 MB ImageData undo buffers");
    assert.doesNotMatch(SKETCH, /boardBtn\.onclick\s*=\s*\(\)\s*=>\s*\{[^}]*clear\(\)/, "Light/Dark toggle never wipes user strokes");
    assert.match(SKETCH, /globalCompositeOperation = "destination-out"/, "Eraser cleanly erases transparent layer");
    assert.match(read("web", "composer_menu.js"), /if \(openSketch\) openSketch\(\); else openSketchpad\(attach\);/);
    assert.match(APP, /openSketch: \(\) => setTab\("sketch"\)/);
  });

  test("B2: Plan Markdown->Checklist dirty guard, Settings dirty-close guard (stacked overlay), Scheduled confirmBox (zero native confirm)", () => {
    assert.match(PLAN, /confirmLeaveRaw/);
    assert.match(PLAN, /Discard unsaved edits\?/);
    assert.match(SETTINGS, /Discard unsaved settings\?/);
    assert.match(SETTINGS, /overlay: true/);
    assert.match(APP, /modal-back modal-overlay/);
    assert.doesNotMatch(SCHED, /\bconfirm\s*\(/, "zero native window.confirm() in scheduled_panel.js");
    assert.match(SCHED, /deps\.confirmBox/);
  });

  test("B3 & B4: Light-theme contrast rules + board_graph CSS-zoom coordinate conversion & light palette", () => {
    for (const sel of [
      'body[data-palette="light"] .toast',
      'body[data-palette="light"] .dock-ghost',
      'body[data-palette="light"] .dock-undo',
      'body[data-palette="light"] .composer-menu',
      'body[data-palette="light"] .context-pop',
      'body[data-palette="light"] .hive-seg',
    ]) assert.ok(CSS.includes(sel), `missing light-theme contrast rule: ${sel}`);

    const light = boardThemePalette(true);
    const dark = boardThemePalette(false);
    assert.notEqual(light.hexFill, dark.hexFill);
    assert.notEqual(light.workerName, dark.workerName);
    assert.notEqual(light.queenTitle, dark.queenTitle);

    // Zoom = 1.25 (125% UI scale): viewport offset (125, 250) -> CSS px (100, 200)
    const p1 = canvasPointerToWorld({ clientX: 135, clientY: 270, rect: { left: 10, top: 20 }, zoom: 1.25, mode: "project" });
    assert.deepEqual(p1, { x: 100, y: 200 });
    // All Hives with pan/zoom view { k: 2, x: 20, y: 40 } at 85% scale
    const p2 = canvasPointerToWorld({ clientX: 10 + 85 * 1.2, clientY: 20 + 85 * 2, rect: { left: 10, top: 20 }, zoom: 0.85, mode: "all", view: { k: 2, x: 20, y: 40 } });
    assert.ok(Math.abs(p2.x - 50) < 0.01 && Math.abs(p2.y - 80) < 0.01, `got ${JSON.stringify(p2)}`);
  });

  test("B5: Settings listener cleanup + lazy section loading, Voice PTT guard, renderChat memoization, notified Set cap, modal a11y", () => {
    // Listener cleanup in closeNow()
    assert.match(SETTINGS, /if \(onVoiceModels\) \{ window\.removeEventListener\("hmd:voiceModels", onVoiceModels\); onVoiceModels = null; \}/);
    // Lazy section loading (only ensureSection(sec) on open, not eager loop over all SECTIONS)
    assert.match(SETTINGS, /ensureSection\(sec\);/);
    assert.doesNotMatch(SETTINGS, /for \(const \[id\] of SECTIONS\) \{ section = id; render\(\); \}/);
    // openChatImport registered in activeModal for Escape cleanup
    assert.match(APP, /registerModal: \(rec\) => \{ activeModal = rec; \}/);
    assert.match(read("web", "chat_import_modal.js"), /aria-modal="true"/);
    assert.match(SETTINGS, /role="dialog" aria-modal="true"/);
    // Voice PTT blocked over modals / lightbox / quickSearch / dialog / menu / non-Chat panes
    assert.equal(isVoicePttBlocked({ chatVisible: true, activePaneId: "chat" }), false);
    assert.equal(isVoicePttBlocked({ chatVisible: true, modalOpen: true }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: true, lightboxOpen: true }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: true, quickSearchOpen: true }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: true, dialogOpen: true }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: true, menuOpen: true }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: true, activePaneId: "browser" }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: true, activePaneId: "terminal" }), true);
    assert.equal(isVoicePttBlocked({ chatVisible: false }), true);
    // Bounded renderChat markdown cache + bounded notified Set
    assert.match(APP, /export function memoMsgMd\(m, text\)/);
    assert.match(APP, /const NOTIFIED_MAX = 500;/);
    assert.match(APP, /function markNotified\(key\)/);
  });
});

// ====================================================================================== PART C
describe("v1.3.0 Part C: Tier 2 Power-User Features", () => {
  test("C1: Project File Explorer tree builder, filter & XSS-safe Code Viewer highlighter", () => {
    const paths = ["src/z.js", "README.md", "src/a.js", "docs/guide.md", "src/sub/deep.ts"];
    const tree = buildFileTree(paths);
    // Dirs before files, sorted alphabetically
    assert.deepEqual(tree.children.map((c) => `${c.kind}:${c.name}`), ["dir:docs", "dir:src", "file:README.md"]);
    const src = tree.children[1];
    assert.deepEqual(src.children.map((c) => `${c.kind}:${c.name}`), ["dir:sub", "file:a.js", "file:z.js"]);
    assert.deepEqual(filterFilePaths(paths, "src/"), ["src/z.js", "src/a.js", "src/sub/deep.ts"]);
    assert.equal(isImageFilePath("assets/logo.PNG"), true);
    assert.equal(isImageFilePath("server/index.mjs"), false);
    assert.ok(fileIconFor("app.js").length > 0);

    // Code Viewer syntax highlighter escapes HTML first -> zero XSS
    const hl = highlightCodeLine('const x = "<img src=x onerror=alert(1)>"; // 42', esc);
    assert.ok(!hl.includes("<img"), "raw HTML tag escaped");
    assert.ok(hl.includes("&lt;img"), "escaped entity present");
    assert.ok(hl.includes("sp-tok-kw"), "keyword highlighted");
    assert.ok(hl.includes("sp-tok-str"), "string highlighted");
    assert.ok(hl.includes("sp-tok-cmt"), "comment highlighted");
    assert.ok(HTML.includes('id="sbModeSeg"') && HTML.includes('id="fileExplorer"'));
  });

  test("C2: Per-file Git stage / unstage / revert endpoints + option-injection & traversal rejection + confirm gate", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v130-git-"));
    const dataDir = path.join(tmp, "data");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const gitExec = (args) => execFileSync("git", args, { cwd: repo, stdio: "pipe", encoding: "utf8", windowsHide: true });
    gitExec(["init"]);
    gitExec(["config", "core.autocrlf", "false"]);
    gitExec(["config", "user.email", "test@hivemind.local"]);
    gitExec(["config", "user.name", "Hivemind Test"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    fs.writeFileSync(path.join(repo, "b.txt"), "world\n");
    gitExec(["add", "-A"]);
    gitExec(["commit", "-m", "initial"]);

    // Modify a.txt + create untracked c.txt
    fs.writeFileSync(path.join(repo, "a.txt"), "hello modified\n");
    fs.writeFileSync(path.join(repo, "c.txt"), "untracked file\n");

    // Unit-level option-injection & traversal rejection
    await assert.rejects(() => stageFiles(repo, { paths: ["--all"] }), /invalid file path/);
    await assert.rejects(() => unstageFiles(repo, { paths: ["../escape.txt"] }), /invalid file path/);
    await assert.rejects(() => revertFiles(repo, { paths: ["-f"] }), /invalid file path/);

    // HTTP server integration test behind auth
    const app = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), homeDir: dataDir,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, error: "off", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dataDir, "n1"), fableRl: path.join(dataDir, "n2"), codexRl: path.join(dataDir, "n3"), codexSessions: path.join(dataDir, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 4, totalRamGb: 8, platform: "test", detectedAt: 1 }), freemem: () => 4e9, totalmem: () => 8e9, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      claudeUsageFetch: async () => { throw new Error("offline"); }, startScheduler: false,
      requireAuth: true, accessToken: "v130-git-token",
    });
    const call = async (p, body, auth = true) => {
      const r = await fetch(`${app.url}${p}`, {
        method: "POST",
        headers: { ...(auth ? { "x-hivemind-token": "v130-git-token" } : {}), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    try {
      const pr = app.store.addProject({ name: "GitProj", path: repo });
      app.store.setActiveProject(pr.id);

      // Auth gate
      assert.equal((await call("/api/git/stage", { projectId: pr.id, paths: ["a.txt"] }, false)).status, 401);

      // Stage a.txt
      const stg = await call("/api/git/stage", { projectId: pr.id, paths: ["a.txt"] });
      assert.equal(stg.status, 200);
      assert.match(gitExec(["status", "--porcelain=v1"]), /^M\s+a\.txt/m);

      // Unstage a.txt
      const uns = await call("/api/git/unstage", { projectId: pr.id, paths: ["a.txt"] });
      assert.equal(uns.status, 200);
      assert.match(gitExec(["status", "--porcelain=v1"]), /^ M a\.txt/m);

      // Revert without confirm -> 428
      assert.equal((await call("/api/git/revert", { projectId: pr.id, paths: ["a.txt"] })).status, 428);

      // Revert tracked a.txt + untracked c.txt with confirm: true
      const rev = await call("/api/git/revert", { projectId: pr.id, paths: ["a.txt", "c.txt"], confirm: true });
      assert.equal(rev.status, 200);
      assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "hello\n");
      assert.equal(fs.existsSync(path.join(repo, "c.txt")), false);

      // Option-injection via HTTP -> 400
      assert.equal((await call("/api/git/stage", { projectId: pr.id, paths: ["--force"] })).status, 400);
      assert.equal((await call("/api/git/revert", { projectId: pr.id, paths: ["../../etc/passwd"], confirm: true })).status, 400);
    } finally {
      await app.close();
      await rmDirRetry(tmp);
    }
  });

  test("C3: Chat Ctrl+F keybind guard (never steals from Browser or modals) + Regenerate Reply menu & footer", () => {
    assert.equal(shouldHandleChatFind({ ctrlKey: true, key: "f", chatVisible: true, activePaneId: "chat" }), true);
    assert.equal(shouldHandleChatFind({ ctrlKey: true, key: "f", chatVisible: true, browserFocused: true }), false, "never steal from Browser");
    assert.equal(shouldHandleChatFind({ ctrlKey: true, key: "f", chatVisible: true, modalOpen: true }), false, "never steal from open modal");
    assert.equal(shouldHandleChatFind({ ctrlKey: true, key: "f", chatVisible: true, activePaneId: "browser" }), false);
    assert.equal(shouldHandleChatFind({ ctrlKey: true, key: "f", chatVisible: true, activePaneId: "terminal" }), false);
    assert.equal(shouldHandleChatFind({ ctrlKey: true, key: "f", chatVisible: false }), false);
    assert.equal(shouldHandleChatFind({ ctrlKey: true, shiftKey: true, key: "f", chatVisible: true }), false);

    // Regenerate reply in context menu
    let called = -1;
    const queenItems = messageMenu({ text: "Answer", index: 1, role: "queen", canRegenerate: true }, { isBusy: () => false, regenerate: (i) => { called = i; } });
    const regenItem = queenItems.find((x) => x.label === "Regenerate reply");
    assert.ok(regenItem && !regenItem.disabled);
    regenItem.action();
    assert.equal(called, 1);

    const busyItems = messageMenu({ text: "Answer", index: 1, role: "queen", canRegenerate: true }, { isBusy: () => true });
    assert.equal(busyItems.find((x) => x.label === "Regenerate reply").disabled, true);

    const userItems = messageMenu({ text: "Hi", index: 0, role: "user", canRegenerate: false }, { isBusy: () => false });
    assert.equal(userItems.find((x) => x.label === "Regenerate reply"), undefined);
    assert.match(APP, /data-regenmsg=/);
  });

  test("C4: Voice Mic Selector persistence/constraints + Resumable model downloads (206 / 200 / 416 / SHA-256)", async () => {
    // Voice mic settings persistence & constraints
    const norm = normalizeUiSettings({ voice: { inputDeviceId: "mic-usb-01" } }, {});
    assert.equal(norm.voice.inputDeviceId, "mic-usb-01");
    assert.equal(migrateVoice({ inputDeviceId: "mic-usb-01" }).inputDeviceId, "mic-usb-01");
    assert.equal(migrateVoice({ inputDeviceId: "bad\0id" }).inputDeviceId, "");
    assert.throws(() => normalizeUiSettings({ voice: { inputDeviceId: "bad\nid" } }, {}), /valid device id/);
    assert.deepEqual(audioConstraintsFor("mic-usb-01").audio.deviceId, { exact: "mic-usb-01" });
    assert.equal(audioConstraintsFor("").audio.deviceId, undefined);

    // Resumable downloads via HTTP Range
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v130-vm-"));
    try {
      const payload = Buffer.from("A".repeat(4096) + "B".repeat(4096));
      const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
      const seenRanges = [];
      let attempt = 0;

      const makeStream = (buf, failAfter = null) => {
        let step = 0;
        return new ReadableStream({
          pull(ctrl) {
            if (failAfter != null) {
              if (step === 0) { step++; ctrl.enqueue(buf.subarray(0, failAfter)); }
              else ctrl.error(new Error("simulated network drop"));
            } else {
              ctrl.enqueue(buf);
              ctrl.close();
            }
          },
        });
      };

      const mm = createModelManager({
        modelsDir: tmp,
        platform: "win32",
        arch: "x64",
        plan: () => [{ url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/test.tar.bz2", bytes: payload.length, sha256, layout: "top", top: "pkg", into: "." }],
        extractImpl: async (archive, dest) => {
          assert.deepEqual(fs.readFileSync(archive), payload, "assembled archive matches full payload byte-for-byte");
          const pkg = path.join(dest, "pkg");
          fs.mkdirSync(pkg, { recursive: true });
          for (const f of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) fs.writeFileSync(path.join(pkg, f), "ok");
        },
        fetchImpl: async (_url, opts) => {
          attempt++;
          const range = opts?.headers?.Range || null;
          seenRanges.push(range);
          if (attempt === 1) {
            // Drop connection halfway through!
            return { ok: true, status: 200, headers: new Headers({ "content-length": String(payload.length) }), body: makeStream(payload, 3000) };
          }
          // Second attempt MUST send Range: bytes=3000- and receive 206 Partial Content!
          assert.equal(range, "bytes=3000-");
          const rest = payload.subarray(3000);
          return {
            ok: true, status: 206,
            headers: new Headers({ "content-length": String(rest.length), "content-range": `bytes 3000-${payload.length - 1}/${payload.length}` }),
            body: makeStream(rest),
          };
        },
      });

      // Pre-mark runtime installed so only parakeet runs
      fs.mkdirSync(path.join(tmp, "runtime"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "runtime", ".hmd_installed.json"), JSON.stringify({ id: "runtime", version: "1.13.8" }));

      // Attempt 1: drops at 3000 bytes -> .part MUST remain on disk at 3000 bytes!
      mm.download("parakeet");
      await mm.idle();
      const partPath = path.join(tmp, "parakeet.0.part");
      assert.equal(fs.existsSync(partPath), true, ".part preserved on network drop");
      assert.equal(fs.statSync(partPath).size, 3000);

      // Attempt 2: resumes with Range: bytes=3000- -> 206 Partial Content -> verifies SHA-256 -> installs cleanly!
      mm.download("parakeet");
      await mm.idle();
      assert.deepEqual(seenRanges, [null, "bytes=3000-"]);
      assert.equal(mm.installed("parakeet"), true);
      assert.equal(fs.existsSync(partPath), false, ".part cleaned after successful extraction");

      // Corrupt hash mismatch MUST delete .part
      const badTmp = path.join(tmp, "corrupt");
      fs.mkdirSync(path.join(badTmp, "runtime"), { recursive: true });
      fs.writeFileSync(path.join(badTmp, "runtime", ".hmd_installed.json"), JSON.stringify({ id: "runtime", version: "1.13.8" }));
      const mmBad = createModelManager({
        modelsDir: badTmp, platform: "win32", arch: "x64",
        plan: () => [{ url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/test.tar.bz2", bytes: payload.length, sha256: "0".repeat(64), layout: "top", top: "pkg", into: "." }],
        fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ "content-length": String(payload.length) }), body: makeStream(payload) }),
      });
      mmBad.download("parakeet");
      await mmBad.idle();
      assert.equal(mmBad.installed("parakeet"), false);
      assert.equal(fs.existsSync(path.join(badTmp, "parakeet.0.part")), false, "corrupt .part deleted on SHA-256 mismatch");
    } finally {
      await rmDirRetry(tmp);
    }
  });
});

// ====================================================================================== REAL HEADLESS CHROME GEOMETRY
describe("v1.3.0 Real Headless Chrome: Metrics 1-Row Pills, Consistent Sidebar Pills, Sketchpad Lossless Theme, Ctrl+F & Files", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let demo; let page;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    demo.app.store.updateSettings({ metricsEnabled: true });
    fs.writeFileSync(path.join(demo.projectDir, "hello.js"), "export const greet = (name) => `hi ${name}`;\n");
    demo.app.store.addMessage(demo.threadId, { role: "user", text: "Explain the alpha bravo charlie mechanism." });
    demo.app.store.addMessage(demo.threadId, { role: "queen", text: "The alpha mechanism runs cleanly alongside bravo." });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900, browserPath: BROWSER });
    await page.openThread(demo.threadId);
    await sleep(400);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("System Metrics has zero scrollbar and all 4 CPU/GPU/VRAM/RAM pills stay on 1 single row", async () => {
    const m = await page.evaluate(`(() => {
      const btn = document.getElementById("btnMetrics");
      if (btn && !document.querySelector('.dock-pane[data-active="metrics"]')) btn.click();
      return new Promise((r) => setTimeout(() => {
        const body = document.querySelector('.dock-pane[data-active="metrics"] > .dock-body');
        const pills = [...document.querySelectorAll('#metricsWidget .m-pill')].map((p) => { const rc = p.getBoundingClientRect(); return { t: Math.round(rc.top), b: Math.round(rc.bottom), w: rc.width }; });
        const cs = body ? getComputedStyle(body) : null;
        r({ overflowY: cs?.overflowY, overflowX: cs?.overflowX, sh: body?.scrollHeight, ch: body?.clientHeight, pills, distinctRows: new Set(pills.map((p) => p.t)).size });
      }, 300));
    })()`);
    assert.equal(m.overflowY, "hidden");
    assert.equal(m.overflowX, "hidden");
    assert.equal(m.pills.length, 4);
    assert.equal(m.distinctRows, 1, `all 4 metric pills stay on 1 row (${JSON.stringify(m.pills)})`);
  });

  test("Projects & Threads pills keep identical height and border-radius across normal widths (210, 240, 260, 320 px)", async () => {
    const snapshots = [];
    for (const w of [210, 240, 260, 320]) {
      const snap = await page.evaluate(`(() => {
        let cell = document.querySelector('#dock .dock-pane[data-active="threads"]');
        while (cell && cell.parentElement && !cell.parentElement.classList.contains('row')) cell = cell.parentElement;
        if (cell) { cell.style.flex = '0 0 ${w}px'; cell.style.minWidth = '0'; }
        window.dispatchEvent(new Event('resize'));
        return new Promise((r) => setTimeout(() => {
          const btn = document.getElementById('addThread');
          const grp = document.querySelector('#threadList li.thread-group > button');
          const thr = document.querySelector('#threadList li[data-id]');
          const info = (el) => el ? { h: Math.round(el.getBoundingClientRect().height), rad: getComputedStyle(el).borderTopLeftRadius } : null;
          r({ w: ${w}, add: info(btn), grp: info(grp), thr: info(thr) });
        }, 120));
      })()`);
      snapshots.push(snap);
    }
    for (const s of snapshots) {
      assert.deepEqual(s.add, snapshots[0].add, `New chat pill identical at ${s.w}px`);
      assert.deepEqual(s.grp, snapshots[0].grp, `Group pill identical at ${s.w}px`);
      if (snapshots[0].thr && s.thr) assert.deepEqual(s.thr, snapshots[0].thr, `Thread pill identical at ${s.w}px`);
    }
  });

  test("Sketchpad Light/Dark toggle preserves strokes; File Explorer opens Code Viewer; Chat Ctrl+F highlights matches safely", async () => {
    // 1. Sketchpad lossless Light/Dark toggle
    const sk = await page.evaluate(`(() => {
      document.querySelector('#tabs [data-tab="sketch"]')?.click();
      const canvas = document.querySelector('#view-sketch canvas');
      const r = canvas.getBoundingClientRect();
      // v1.3.11: the canvas letterboxes (object-fit: contain) and ignores presses in the margin, so draw around the
      // centre, which is always on the drawing surface
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: cx - 20, clientY: cy - 10, bubbles: true }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: cx + 20, clientY: cy + 10, bubbles: true }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: cx + 20, clientY: cy + 10, bubbles: true }));
      const beforeCount = window.__hmd.sketchPanel.strokeCount;
      const beforeDark = window.__hmd.sketchPanel.darkBoard;
      document.querySelector('#view-sketch [data-board]').click();
      const afterCount = window.__hmd.sketchPanel.strokeCount;
      const afterDark = window.__hmd.sketchPanel.darkBoard;
      return { beforeCount, beforeDark, afterCount, afterDark };
    })()`);
    assert.equal(sk.beforeCount, 1);
    assert.equal(sk.afterCount, 1, "strokes preserved across Light/Dark board toggle");
    assert.equal(sk.afterDark, !sk.beforeDark);

    // 2. Project File Explorer -> Code Viewer in #sidePreview
    await page.evaluate(`document.querySelector('#tabs [data-tab="chat"]')?.click(); document.querySelector('#sbModeSeg [data-sb-mode="files"]')?.click(); true`);
    await page.waitFor(`!!document.querySelector('#fileExplorer [data-fe-file="hello.js"]')`, 8000);
    await page.evaluate(`document.querySelector('#fileExplorer [data-fe-file="hello.js"]').click(); true`);
    await page.waitFor(`!document.getElementById('sidePreview').hidden && !!document.querySelector('#spBody .sp-code-wrap')`, 8000);
    const codeInfo = await page.evaluate(`({ title: document.getElementById('spTitle').textContent, text: document.querySelector('#spBody .sp-code-wrap').textContent })`);
    assert.equal(codeInfo.title, "hello.js");
    assert.match(codeInfo.text, /greet/);
    await page.evaluate(`document.querySelector('#sidePreview [data-sp="close"]')?.click(); true`);

    // 3. In-thread Ctrl+F search highlights matches
    const find = await page.evaluate(`(() => {
      window.__hmd.chatSearch.open();
      const inp = document.querySelector('#chatFind [data-cf-input]');
      inp.value = 'alpha';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const count = document.querySelector('#chatFind [data-cf-count]').textContent;
      const marks = document.querySelectorAll('#chatList mark.cf-hit').length;
      window.__hmd.chatSearch.close();
      const afterClose = document.querySelectorAll('#chatList mark.cf-hit').length;
      return { count, marks, afterClose };
    })()`);
    assert.ok(find.marks >= 2, `found >= 2 highlights for 'alpha' (got ${find.marks})`);
    assert.match(find.count, /^1 \/ \d+$/);
    assert.equal(find.afterClose, 0, "all highlights removed on close");
    assert.deepEqual(page.errors, []);
  });
});
