import { projectFiles } from "./project_files.mjs";
import { createScheduler, templates as SCHEDULE_TEMPLATES } from "./scheduler.mjs";
// Local HTTP + SSE API server. Binds to 127.0.0.1 only.
//
// Owns: the start and stop order of every service, the request gate, and the HTTP routes outside /api/v2.
// Does NOT own: any feature itself. A route checks its input, calls the service that owns the work, and sends the answer.
// Data flow: request -> host, origin and token checks -> route -> service -> JSON answer. Changes reach every window as events.
// Partners: orchestrator.mjs, state_store.mjs, runners.mjs, studio_services.mjs, v2_routes.mjs (all /api/v2 routes).
// Rules: HST-08 (stop jobs before processes), DAT-02 (flush on exit), BRW-03, BRW-04, WRK-26 (scoped tokens), V2M-04 (CLI lock).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { execHidden, findGitRoot, launchDesktop } from "./subprocess.mjs";
import { validateWebUrl, resolveLocalPath, statTarget, isBlockedTarget, imageTypeFor, mediaTypeFor, parseByteRange, sniffImage, openCommand, looksBinary, effectiveExtension, isUncPath, PREVIEW_MAX_BYTES, CONTENT_MAX_BYTES, resolveVizFile, vizRoots, vizDocument, VIZ_CSP, SHELL_CSP, assertContainedReadableFile, fetchSafeFavicon } from "./local_open.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StateStore, resolveStorageMode, defaultDataDir, defaultSwarmStatePath, applyInstallerPreset, normalizeLiveSync, togglePlannedLine, addPlannedItem, savePlannedText, sensitiveFolderReason } from "./state_store.mjs";
import { validateBackgroundUpload, saveBackground, clearBackground, findBackground, BG_BODY_LIMIT } from "./appearance.mjs";
import { aboutInfo } from "./about.mjs"; // v1.2.34 Settings › About
import { providerMetaPayload } from "./providers_meta.mjs"; // v2.2.2 SET-05 single provider label/color source
import { discoverAll, buildModelCatalog, canonicalDirectModel, SIGNIN_CLIS } from "./discovery.mjs";
import { onboardingPayload, recommendSetupFromProviders, buildSetupPlan, applySetupPlan } from "./setup_defaults.mjs"; // v1.3.18 First-Time Setup
import { createTelemetry, TELEMETRY_MAX_AGE_MS, PROBE_TIMEOUT_MS, withTimeout, USAGE_CACHE_FILE } from "./telemetry.mjs";
import { claudeCredentialCandidates, readMacKeychainCreds } from "./claude_oauth_usage.mjs";
import { codexCredentialCandidates } from "./codex_oauth_usage.mjs";
import { listSlideFolder, resolveSlideFile, allowedSlideFolders, sameFolder, bgImageKey, savePanelImage, clearPanelImage, findPanelImage } from "./backgrounds.mjs";
import { buildRouterState, nextResetDelayMs, PROTOCOLS, slashCommandTable } from "./router.mjs";
import * as realRunners from "./runners.mjs";
import { Orchestrator } from "./orchestrator.mjs";
import { MetricsService } from "./metrics.mjs";
import { TerminalManager, TERMINAL_KINDS, SIGNIN_LAUNCH_CMDS, launchSignInTerminal, shellCommand } from "./terminal.mjs";
import { HardwareService } from "./hardware.mjs";
import { createKeyStore } from "./keystore.mjs";
import { detectProviderPlans, normalizePlanLabels } from "./plan_detect.mjs";
import { createVoiceService } from "./voice.mjs";
import { createMediaStudio } from "./media_studio.mjs"; // v2.11.0
import { leaseGuard, pictureCheck } from "./gpu_lease.mjs"; // v2.11.0 (MED-02)
import { signInSecretsOf, TOKEN_BLOB } from "./mcp_oauth.mjs"; // v2.11.0 (MED-04)
import { createModelManager, readMachineLocal, writeMachineLocal, modelsDirStatus, validateModelsDirPath, switchModelsDir } from "./voice_models.mjs";
import { createStorageHygiene, hygieneLock } from "./storage_hygiene.mjs"; // v2.4.3 DAT-09 / DAT-10 Settings › Storage
import { createSherpaHost } from "./sherpa_host.mjs";
import { notesStatus, readNotesForHandoff, markHandedOff } from "./notes_relay.mjs";
import { compactMessages } from "./context_meter.mjs";
import { createUpdateChecker, parseRepo, UPDATE_CACHE_MS } from "./updater.mjs";
import { createUpdateInstaller } from "./update_installer.mjs";
import { createUpdateGate } from "./update_gate.mjs";
import { refreshModels, buildOverlay, loadOverlayCache, applyModelOverlay, DEFAULT_MODELS_REPO, cliVersionsOf, createRefreshCoordinator, startModelAutoRefresh, noticeText, isFamilyUpgrade, seatModelEvidence } from "./model_updater.mjs";
import { createCliLock, seatToCli } from "./cli_lock.mjs"; // v2.5.0 (V2M-04): ONE shared per-CLI safety lock
import { listCliModels } from "./cli_models.mjs"; // v2.5.0 (MOD-03): the only `agy models` spawner
import { createCliPlugins, PLUGIN_CLIS } from "./cli_plugins.mjs"; // v2.5.0 (PLG-01 / PLG-02): the only CLI plugin spawner
import { createWorktreeManager, isWorkerId } from "./git_worktrees.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { createAppActions } from "./app_actions.mjs";
import { PROOF_LIMITS } from "./methods.mjs";
import { createStudioServices } from "./studio_services.mjs"; // v2.6.0 Hive Studio, Honey Climb, Ever-Buzz, Council
import { createCheckpointService, snapshotTree, restoreFiles, changedFiles, diffTrees, uncommittedDiff, branchDiff, resolveBaseBranch, repoRoot, findCheckpoint, pushCheckpoint, patchCheckpoint, newCheckpointId, safeRelPath } from "./checkpoints.mjs";
import * as gitOps from "./git_ops.mjs";
import { extensionsSnapshot, writeClaudeMcpConfig, discoverMcpServers, toggleExtension, upsertCustomMcp, installPluginFromDir, installPluginFromGithub, uninstallPlugin, loadPluginCss, previewBridge, applyBridge, isPortableSkill, computeReach, BRIDGE_TARGETS, discoverSkills, discoverRules, extensionsSummary, findSkillForSlash, loadSkillBody, PLUGIN_ID_RE, loadRulesText, readGlobalRules, writeGlobalRules, buildRulesImport, globalRuleSources, GLOBAL_RULES_MAX, HMD_RULES_FILE, RULES_TEXT_CAP } from "./extensions.mjs";
import { scanImportableChats, loadChat, importedKey, importChatIntoStore, autoImportChats, importRootLists, IMPORT_SOURCES, ALL_IMPORT_SOURCES } from "./chat_import.mjs";
import { LiveSync, validateSyncDir } from "./live_sync.mjs";
import { threadToMarkdown, markdownFileName, uiBootstrap, injectBootstrap } from "./chat_export.mjs";
import { handoffPrompt } from "./handoff.mjs";
import { resolveCapabilityRoute, resolveCapabilityChoice, buildCapabilityPromptPrefix, fetchYoutubeContext, generateImageViaApi, CAPABILITIES, detectBrowseIntent } from "./capabilities.mjs";
import { validateBrowserUrl, buildBrowserPromptBlock } from "./browser_engine.mjs";
import { createLocalImageService, LOCAL_IMAGE_BODY_MAX, LOCAL_IMAGE_ROUTE, LOCAL_IMAGE_TOKEN_HEADER } from "./local_image.mjs"; // v2.8.4 (WRK-25)
import { createToolCooldowns, isImageToolLimit } from "./tool_cooldowns.mjs"; // v2.8.4 (HST-12)
import { createAgentBrowser, isScopedBrowserPath, BROWSER_TOKEN_HEADER } from "./agent_browser.mjs"; // v2.3 (BRW-03/04) one signed-in native Browser
import { applyPermissionsPatch } from "./browser_approvals.mjs"; // v2.4.4 (BRW-04) revocable approval scopes
import { createBrowserStore } from "./browser_store.mjs";
import { detectInstalledBrowsers, importFromBrowsers } from "./browser_import.mjs";
import { createPasswordVault } from "./password_vault.mjs";
import { createEncryptedBackup, inspectEncryptedBackup, stageEncryptedRestore, applyStagedRestore, publishSyncForDataDir, syncStatusForDataDir } from "./backup_sync.mjs"; // v2.0 Pass 1B
import { createWorkTimerEngine, applyWorkTimersPatch, clearWorkTimers, workTimersView, hhmmOf } from "./work_timers.mjs";
import { fixGrammar } from "./grammar.mjs";
import { createProjectWizardService } from "./project_wizard.mjs";
import { quickLaunchView, launchPlan, revealPlan } from "./quick_launch.mjs"; // v1.2.34 (+ v1.3.12 revealPlan)
import { createUiMemory } from "./ui_memory.mjs"; // v1.2.34
import { createV2Router, PLUGIN_FRAME_CSP, PRODUCTION_GATE_PATH, METHODS_UPGRADE_PATH } from "./v2_routes.mjs";
import { createAccountStore } from "./account_pool.mjs"; // v2.4 Wave C2: one shared multi-account pool (runs + Options) // v2.0 Integration Pass 1: all /api/v2/* routes (lazy)

// ==== HTTP helpers — limits, file sending, uploads and body reading ====
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".bin": "application/octet-stream", ".ico": "image/x-icon", ".woff2": "font/woff2" };
const MAX_BODY = 2 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_MESSAGE_BODY = 36 * 1024 * 1024; // holds up to a 25 MB image (base64 ~33.3 MB) or 6 shrunk images + JSON
const IMAGE_TYPES = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };

/**
 * Validate and save up to 6 base64 image attachments under <dataDir>/attachments.
 * Rejects bad data URLs (400), empty data (400), images > 25 MB decoded (413), and non-image bytes (415).
 * Validates every item before writing any file so a failed attachment never leaves orphan files behind.
 */
export function saveMessageAttachments(rawList, dataDir) {
  const list = Array.isArray(rawList) ? rawList.slice(0, 6) : [];
  if (!list.length) return [];
  const prepared = [];
  for (const a of list) {
    const cleanName = String(a?.name || "image").replace(/[^\w .()-]/g, "_").slice(0, 80);
    const dm = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(a?.dataUrl || ""));
    if (!dm) throw Object.assign(new Error("attachments must be png / jpeg / gif / webp data URLs"), { status: 400 });
    const ext = IMAGE_TYPES[dm[1]];
    const b64 = dm[2];
    const approxBytes = Math.floor((b64.length * 3) / 4);
    if (approxBytes > MAX_IMAGE_ATTACHMENT_BYTES + 4) {
      throw Object.assign(new Error(`${cleanName} is larger than 25 MB`), { status: 413 });
    }
    const buf = Buffer.from(b64, "base64");
    if (!buf.length) throw Object.assign(new Error(`${cleanName} is empty`), { status: 400 });
    if (buf.length > MAX_IMAGE_ATTACHMENT_BYTES) {
      throw Object.assign(new Error(`${cleanName} is larger than 25 MB`), { status: 413 });
    }
    if (!sniffImage(buf, ext)) {
      throw Object.assign(new Error(`${cleanName} is not a valid image`), { status: 415 });
    }
    const file = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    prepared.push({ name: String(a?.name || file).replace(/[^\w .()-]/g, "_").slice(0, 80), file, buf });
  }
  const attDir = path.join(dataDir, "attachments");
  fs.mkdirSync(attDir, { recursive: true });
  return prepared.map(({ name, file, buf }) => {
    const full = path.join(attDir, file);
    fs.writeFileSync(full, buf);
    return { name, url: `/api/attachments/${file}`, path: full };
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

/**
 * v2.5.1: the ONLY way this server streams a file. The file is opened before any header is written, so a missing or
 * locked file is a clean JSON 404 / 500 instead of an unhandled stream error that would end the process. A client that
 * goes away mid-stream is normal; the file handle is always released. Never rejects for file or network errors.
 *   headers: response headers (content-length is added).  notFound: the 404 text.
 *   rangeOf(stat): { start, end } -> 206, "unsatisfiable" -> 416, null -> the whole file.
 */
export async function sendFileStream(req, res, filePath, { headers = {}, notFound = "not found", rangeOf = () => null } = {}) {
  let fh = null;
  try {
    let st;
    try {
      fh = await fs.promises.open(filePath, "r");
      st = await fh.stat();
    } catch (e) {
      if (["ENOENT", "ENOTDIR", "EISDIR"].includes(e?.code)) return send(res, 404, { error: notFound });
      if (e?.code === "ERR_INVALID_ARG_VALUE") return send(res, 400, { error: "invalid file name" });
      return send(res, 500, { error: "the file could not be read (it may be in use) - try again" });
    }
    if (!st.isFile()) return send(res, 404, { error: notFound });
    if (res.destroyed) return;
    const range = rangeOf(st);
    if (range === "unsatisfiable") { res.writeHead(416, { "content-range": `bytes */${st.size}` }); return res.end(); }
    const { start, end } = range || { start: 0, end: st.size - 1 };
    const expectedBytes = end - start + 1;
    res.writeHead(range ? 206 : 200, { ...headers, ...(range ? { "content-range": `bytes ${start}-${end}/${st.size}` } : {}), "content-length": expectedBytes });
    if (req.method === "HEAD" || end < start) return res.end();
    let bytesSent = 0;
    const rs = fh.createReadStream({ start, end });
    rs.on("data", (chunk) => { bytesSent += chunk.length; });
    try {
      await pipeline(rs, res);
      if (bytesSent < expectedBytes && !res.destroyed) res.destroy();
    } catch (e) {
      // Headers are gone, so the only honest signal is the dropped connection pipeline() already made.
      if (e?.code !== "ERR_STREAM_PREMATURE_CLOSE" && !res.destroyed) res.destroy();
    }
  } finally { await fh?.close().catch(() => { /* already closed by its stream */ }); }
}

const IMAGE_EXT_MIME = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
});
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".wmv", ".flv", ".mpg", ".mpeg", ".ts"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus", ".wma"]);
const LOCAL_TEXT_INLINE_MAX = 256 * 1024;

/**
 * v1.3.17: Classify local dropped/picked disk paths without uploading large or binary files.
 * - Directories -> folder_ref ([context: <path>])
 * - Supported images <= 25 MB -> image (dataUrl for vision + auto-shrink)
 * - Videos, audio, PDFs, >25 MB images, >256 KB text, or any binary -> file_ref (path reference only, ZERO size limit)
 * - Small UTF-8 text files <= 256 KB -> text (inline content + full disk path)
 */
export function resolveLocalAttachmentPaths(rawPaths) {
  if (!Array.isArray(rawPaths)) return [];
  const items = [];
  for (const raw of rawPaths.slice(0, 6)) {
    const p = String(raw || "").trim();
    if (!p || p.includes("\0") || !path.isAbsolute(p) || isUncPath(p)) continue; // v1.3.35: never touch UNC paths
    const resolved = path.resolve(p);
    if (isUncPath(resolved)) continue;
    let st;
    try { st = fs.statSync(resolved); } catch { continue; }
    const name = path.basename(resolved) || resolved;
    if (st.isDirectory()) {
      items.push({ kind: "folder_ref", name, path: resolved });
      continue;
    }
    if (!st.isFile()) continue;
    const ext = path.extname(name).toLowerCase();
    const imgMime = IMAGE_EXT_MIME[ext];
    if (imgMime && st.size > 0 && st.size <= MAX_IMAGE_ATTACHMENT_BYTES) {
      try {
        const buf = fs.readFileSync(resolved);
        items.push({ kind: "image", name, mime: imgMime, size: buf.length, path: resolved, dataUrl: `data:${imgMime};base64,${buf.toString("base64")}` });
        continue;
      } catch { /* fall through to path ref */ }
    }
    if (VIDEO_EXTS.has(ext)) {
      items.push({ kind: "file_ref", category: "video", name, path: resolved, size: st.size });
      continue;
    }
    if (AUDIO_EXTS.has(ext)) {
      items.push({ kind: "file_ref", category: "audio", name, path: resolved, size: st.size });
      continue;
    }
    if (ext === ".pdf") {
      items.push({ kind: "file_ref", category: "pdf", name, path: resolved, size: st.size });
      continue;
    }
    if (imgMime) {
      // Oversized image (> 25 MB): link by path instead of rejecting
      items.push({ kind: "file_ref", category: "image", name, path: resolved, size: st.size });
      continue;
    }
    if (st.size <= LOCAL_TEXT_INLINE_MAX) {
      try {
        const buf = fs.readFileSync(resolved);
        if (!buf.includes(0)) {
          items.push({ kind: "text", name, path: resolved, size: buf.length, content: buf.toString("utf8") });
          continue;
        }
      } catch { /* fall through to path ref */ }
    }
    items.push({ kind: "file_ref", category: "file", name, path: resolved, size: st.size });
  }
  return items;
}

// ==== Access checks and small readers — token, origin, git, planned.md ====
/** Constant-time token comparison. */
function tokenMatches(given, expected) {
  if (typeof given !== "string" || !given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Per-launch access token. HIVEMIND_ACCESS_TOKEN (set by the desktop shell) or an explicit accessToken turns auth on;
 * requireAuth: true with no token generates a random 32-byte one; requireAuth: false disables it entirely.
 */
export function resolveAccessToken({ requireAuth, accessToken, env = process.env } = {}) {
  if (requireAuth === false) return null;
  const t = typeof accessToken === "string" && accessToken ? accessToken : (typeof env.HIVEMIND_ACCESS_TOKEN === "string" && env.HIVEMIND_ACCESS_TOKEN.trim() ? env.HIVEMIND_ACCESS_TOKEN.trim() : null);
  if (t) return t;
  return requireAuth === true ? crypto.randomBytes(32).toString("hex") : null;
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/** Strict loopback + Tauri shell origin check for /api/* CSRF & DNS-rebinding defense. */
export function isAllowedOrigin(origin, port) {
  if (typeof origin !== "string" || !origin) return false;
  const o = origin.trim().toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}` || o === `http://[::1]:${port}` || o === "tauri://localhost";
}

/**
 * Run a read-only git command in a project folder. Zero-flash: git is never spawned for a folder that does not exist
 * or is not inside a git work tree (pure fs check), so idle non-git projects cost nothing on the 20 s UI poll.
 * Returns { ok, stdout, error, noGit?, spawned }.
 */
export function runGit(args, cwd, { maxBuffer = 20 * 1024 * 1024, execImpl = execHidden, findRoot = findGitRoot, env = null } = {}) {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd) || !findRoot(cwd)) return resolve({ ok: false, noGit: true, spawned: false, stdout: "", error: "not a git repository" });
    const fullEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(env || {}) };
    execImpl("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, env: fullEnv, windowsHide: true, timeout: 15_000, maxBuffer, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ ok: !err, spawned: true, stdout: stdout || "", error: err ? String(stderr || err.message).trim().slice(0, 400) : null });
    });
  });
}
const git = (args, cwd, opts) => runGit(args, cwd, opts);

/** Parse planned.md into waves: [{ title, done, total }] (headings with at least one checkbox item). */
export function parsePlannedWaves(text) {
  return parsePlannedDetailed(text).map(({ title, done, total }) => ({ title, done, total }));
}

/** v1.2.24: detailed planned.md parser including 0-based line numbers & checkbox items for the dockable Plan panel. */
export function parsePlannedDetailed(text) {
  const waves = [];
  let cur = null;
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      cur = { title: h[1].trim(), line: i, done: 0, total: 0, items: [] };
      waves.push(cur);
      continue;
    }
    const c = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (c && cur) {
      const done = c[1] !== " ";
      cur.total++;
      if (done) cur.done++;
      cur.items.push({ line: i, text: c[2].trim(), done });
    }
  }
  return waves.filter((w) => w.total > 0);
}

// ==== Start-up — build every service once and connect them, then listen ====
/**
 * Start the server. All dependencies are injectable for tests.
 * Returns { server, url, port, store, close() }.
 */
export async function startServer({
  port = Number(process.env.PORT ?? 4789),
  host = "127.0.0.1",
  dataDir = defaultDataDir(),
  swarmStatePath = defaultSwarmStatePath(),
  runners = realRunners,
  discover = null,
  telemetryPaths = {},
  planPaths = {}, // v1.2.29 { claudeCredsPath, codexSessionsDir } for the Plan tooltip rows (tests inject temp files)
  agyRunner = undefined,
  webDir = path.join(ROOT, "web"),
  discoveryTtlMs = 5 * 60_000,
  telemetryMaxAgeMs = TELEMETRY_MAX_AGE_MS,
  metricsOptions = {},
  terminalOptions = {},
  syncPollMs = 3000,
  hardwareOptions = {},
  guardOptions = {},
  keystoreOptions = {},
  voiceFetch = undefined,
  voiceModelOptions = {}, // v1.2.34 { modelsDir, fetchImpl, extractImpl, platform, arch } (tests inject offline fakes)
  mediaOptions = {}, // v2.11.0 Media Studio (tests inject fetch, FFmpeg and sign-in fakes)
  studioOptions = {}, // v2.6.0 { runCheck, runClimb, runBuzz } (tests inject fakes)
  sherpaHost = undefined, // v1.2.34 injectable offline voice worker host (tests)
  edgeSynth = undefined, // v1.2.34 injectable Edge Online synthesizer (tests never hit the network)
  requireAuth = undefined,
  accessToken = undefined,
  homeDir = os.homedir(), // v1.2: root for skills / rules / MCP configs / bridges / CLI chat import (tests inject a temp folder)
  claudeUsageFetch = undefined, // v1.2.30 injectable fetch for the live Claude Code OAuth usage read (tests never hit the network)
  codexUsageFetch = undefined, // v1.3.2 injectable fetch for the live Codex OAuth usage read (tests never hit the network)
  pluginGitClone = null, // v1.2: injectable `git clone` for GitHub plugin installs (tests)
  schedulerClock = Date.now, // v1.2.1: injectable clock for the background scheduler (tests)
  schedulerStaggerMs = undefined, // v1.2.2: gap between missed scheduled tasks fired in the same tick (tests inject 0..50)
  startScheduler = true, // v1.2.1: tests drive scheduler.tick() by hand
  openLocal = null, // v1.2.2: injectable launcher for /api/open/* ({ file, args, verbatim } -> Promise); tests record calls
  updateFetch = null, // v1.2.5: injectable fetch for the GitHub Releases update check (tests)
  allowCustomRepo = false, // v1.3.0: lock updates.repo to DEFAULT_REPO unless explicitly enabled for unit tests
  updatePollMs = null, // v1.3.5: override periodic update check interval in tests (production uses UPDATE_CACHE_MS)
  updateInstallOptions = {}, // v1.2.34 one-click update: { fetchImpl, spawnImpl, tmpDir, platform, env, ... } (tests)
  faviconOptions = {}, // v1.3.0: injectable { fetchImpl, lookupImpl } for /api/browser/favicon (tests)
  requestExit = null, // v1.2.34: how the update helper ends this server when no desktop window does it
  modelUpdaterOptions = {}, // v1.2.28 "Update Models": { fetchImpl, codexCachePath, repo, timeoutMs } (tests)
  cliPluginsOptions = null, // v2.5.0: { execHiddenAsync, resolveCli, helpText } overrides for createCliPlugins() (tests)
  ghAvailable = null, // v1.2.5 Wave 3: injectable "is gh installed & authenticated?" probe for Open PR (tests)
  liveSyncOptions = {}, // v1.2.8: Live Folder Sync overrides ({ pollMs, startDelayMs, watch, debounceMs }); false = off (tests)
  capabilityEnv = process.env, // v1.2.18 Wave 4: where OPENAI_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY are read (tests inject {})
  youtubeFetch = undefined, // v1.2.18 Wave 4: injectable fetch for the read-only YouTube context lookup (tests)
  imageFetch = undefined, // v1.2.18 Wave 4: injectable fetch for API-key image generation (tests)
  browserOptions = {}, // v1.2.22 built-in browser: { autoBrowse, requestTimeoutMs, approvalTimeoutMs } (v2.3: native WebView2 bridge only; tests)
  launchSignIn = null, // v1.2.23: injectable interactive sign-in terminal launcher (cli, binPath, { cwd, onExit }) (tests)
  workTimerOptions = {}, // v1.2.29 Start / Stop Work timers: { clock, heartbeatMs, horizonMs }; false = engine off (tests)
  grammarOptions = {}, // one-shot Fix grammar options: { timeoutMs } (tests)
  storage = undefined, // v2.0.0: defaults to "sqlite" (auto-migrates state.json with backup); HIVEMIND_STORAGE=json overrides
  localImageOptions = {}, // v2.8.4: { spawnImpl, killTree, checkHardware, timeoutMs, ... } for createLocalImageService (tests inject fakes)
  storageHygiene = {}, // v2.4.3: weekly hygiene schedule { firstDelayMs, intervalMs, busyRetryMs }; false = off (tests)
} = {}) {
  const token = resolveAccessToken({ requireAuth, accessToken });
  // Keep the token in memory only: workers and the CLI terminal must never inherit it via process.env.
  delete process.env.HIVEMIND_ACCESS_TOKEN;
  const clients = new Set();
  const nativeHosts = new Set(); // v2.3: SSE clients that host the native signed-in Browser (the main desktop window)
  const sseFrame = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, at: Date.now(), data })}\n\n`;
  const broadcast = (type, data) => {
    const payload = sseFrame(type, data);
    for (const c of clients) { try { c.write(payload); } catch { /* client gone */ } }
  };
  const sendToNativeHosts = (type, data) => {
    const payload = sseFrame(type, data);
    for (const c of nativeHosts) { try { c.write(payload); } catch { /* client gone */ } }
  };

  // v2.0 Pass 1B: a restore staged by POST /api/backup/restore is applied here, before anything opens the data.
  const stagedRestore = await applyStagedRestore(dataDir);
  const resolvedStorage = resolveStorageMode(storage, process.env, "sqlite");
  // v2.1.4 pause-for-update gate (created once the orchestrator exists): every worker change lets it check "0 working"
  let updateGate = null;
  const store = new StateStore({ dataDir, swarmStatePath, storage: resolvedStorage, onChange: (type, data) => {
    broadcast(type, data);
    if (type === "worker") updateGate?.check();
  } });
  // v2.5.0 (V2M-04): ONE shared per-CLI lock. Busy = working / queued / launching / starting bees PLUS every live run
  // (runners.listRuns(): presence means active), normalized separately. Updates / installs hold it; runs wait for it.
  const cliLock = createCliLock({ getWorkers: () => store.state.workers, getRuns: () => (runners.listRuns ? runners.listRuns() : []) });
  const runnerLockOwned = runners.configureCliLock ? runners.configureCliLock(cliLock) : false;
  // v1.2.7: pasted images copied out of imported CLI chats live here as imp_<sha256_16>.<ext> (served by /api/attachments)
  const importAttDir = path.join(dataDir, "attachments");
  // v2.4 Wave C3: Aider keeps .aider.chat.history.md inside each project folder - scan the user's registered projects (read-only)
  const importProjectDirs = () => (store.state.projects || []).map((p) => p?.path).filter((x) => typeof x === "string" && x);
  // v1.2.1: one-time preset written by the Windows installer's "Select Installed AI CLIs" page (never throws).
  let installerPreset;
  try {
    installerPreset = applyInstallerPreset(store);
  } catch (e) {
    installerPreset = { status: "error", error: String(e?.message || e) };
  }
  // v1.2.3: the installer's "Import Chats from Other CLIs" page -> one-time, read-only, deduped import of the picked
  // folders. Runs after startup (never blocks the first paint); the count is recorded in setupPreset.chatImport.
  let chatImportTimer = null;
  let chatImportResolve = null;
  let chatImportStop = false;
  // v1.2.3 importCleanupV2: the one-time cleanup migration flags a clean re-import (default + custom folders) of the
  // CLIs that were imported before; it runs here too, after the installer's folders, in the same background job.
  const chatImportDone = new Promise((resolve) => {
    chatImportResolve = resolve;
    const dirs = installerPreset?.status === "applied" ? installerPreset.chatImport : null;
    const presetJob = Boolean(dirs && Object.values(dirs).some(Boolean));
    const reimport = store.state.importReimport?.pending ? store.state.importReimport : null;
    const refreshV3 = store.state.importRefreshV3?.pending === true; // v1.2.7 importCleanupV3 (one time)
    if (!presetJob && !reimport && !refreshV3) return resolve(null);
    // Async + chunked (yields between files, one state.json save at the end), so /api/health answers the splash poll.
    chatImportTimer = setTimeout(async () => {
      chatImportTimer = null;
      const sum = { imported: 0, skipped: 0, failed: 0, hidden: 0, sources: [] };
      const add = (r) => {
        for (const k of ["imported", "skipped", "failed", "hidden"]) sum[k] += Number(r?.[k]) || 0;
        for (const x of r?.sources || []) if (!sum.sources.includes(x)) sum.sources.push(x);
      };
      if (presetJob) {
        let r;
        try {
          r = await autoImportChats(store, dirs, { shouldStop: () => chatImportStop });
        } catch (e) {
          r = { imported: 0, skipped: 0, failed: 1, sources: [], error: String(e?.message || e) };
        }
        try { store.recordPresetChatImport(r); } catch { /* best effort */ }
        add(r);
      }
      if (reimport && !chatImportStop) {
        const all = importRootLists(homeDir, store.getChatImportDirs());
        const roots = {};
        for (const s of reimport.sources || []) if (IMPORT_SOURCES.includes(s)) roots[s] = all[s];
        let r;
        try {
          r = await autoImportChats(store, {}, { roots, shouldStop: () => chatImportStop });
        } catch (e) {
          r = { imported: 0, skipped: 0, failed: 1, sources: [] };
        }
        if (!chatImportStop) { try { store.finishImportReimport(r); } catch { /* best effort */ } }
        add(r);
        broadcast("state", { reimported: r.imported });
      }
      if (refreshV3 && !chatImportStop) {
        // v1.2.7 importCleanupV3: re-read every untouched, unpinned Claude Code / Codex import from its CLI log (real
        // pasted images, visualizations, file-change cards). Titles, ids, pins and projects are kept; one save at the end.
        const r = { refreshed: 0, failed: 0 };
        let i = 0;
        for (const t of store.pendingImportRefreshV3()) {
          if (chatImportStop) break;
          const k = t.importedKey.indexOf(":");
          const source = t.importedKey.slice(0, k);
          const id = t.importedKey.slice(k + 1);
          try {
            const chat = await loadChat({ homeDir, source, id, extraDirs: store.getChatImportDirs(), projectDirs: importProjectDirs(), attachmentsDir: importAttDir });
            if (store.refreshImportedThread(t.id, chat, { save: false, keepTitle: true })) r.refreshed++;
          } catch { r.failed++; }
          if (++i % 4 === 0) await new Promise((ok) => setImmediate(ok));
        }
        if (!chatImportStop) { try { store.finishImportRefreshV3(r); } catch { /* best effort */ } } else if (r.refreshed) { try { store.save(); } catch { /* best effort */ } }
        sum.refreshed = r.refreshed;
        if (r.refreshed) broadcast("state", { refreshed: r.refreshed });
      }
      resolve(sum);
    }, 0);
  });
  /** Import-list rows + whether each chat already has a Hivemind thread. */
  const markImported = (chats) => chats.map((c) => { const t = store.findThreadByImportedKey(c.key); return { ...c, alreadyImported: Boolean(t), threadId: t?.id || null }; });
  const applySafety = () => runners.configureSafety?.(store.getSafety());
  applySafety();
  const routerSafety = () => {
    const s = store.getSafety();
    const apiKey = runners.apiKeyModeActive ? runners.apiKeyModeActive() : false;
    return { ...s, apiKeyModeActive: apiKey, claudeMaxConcurrent: apiKey ? Infinity : s.claudeMaxConcurrent };
  };

  // ==== What this PC has — CLIs, models, quota, hardware and keys ====
  let disc = null;
  let discAt = 0;
  let discInflight = null;
  // v1.2.28 "Update Models": the last refreshed model overlay (loaded from <dataDir>/models_catalog_cache.json at boot,
  // no network) is applied to every discovery result, so new models / seat defaults survive restarts and re-scans.
  const bootModelCache = loadOverlayCache(dataDir);
  let modelOverlay = buildOverlay(bootModelCache);
  let modelLedger = bootModelCache.ledger; // v2.5.0: last accepted default per seat (resolver step 4) + notice ledger
  const suppressedModels = new Set(); // v2.5.0: session-only model ids a CLI rejected at runtime (never auto-retried)
  let discRaw = null;
  // v2.5.0 (MOD-01): every seat default goes through resolveSeatModel (family-preserving, numeric revisions, pins first)
  const overlaid = (raw) => ({ ...raw, providers: applyModelOverlay(raw?.providers || {}, modelOverlay, { pins: store.state.settings.modelPins, cliVersions: cliVersionsOf(raw), suppressed: [...suppressedModels], lastAccepted: modelLedger?.accepted || null }) });
  // v1.2.21: BYOK harnesses (Aider / OpenCode) also count a key saved in Hivemind's own key store - boolean status only,
  // the plaintext never reaches discovery or any provider object. (keystore is created below; discovery runs lazily.)
  const storedKeyPresent = () => { try { const st = keystore.status(); return st.hasOpenAiKey === true || st.hasAnthropicKey === true; } catch { return false; } };
  // v1.2.22: login CLIs that failed with a "not signed in" error at runtime (cleared by Recheck / a terminal exit), and
  // the last usage snapshot (a live quota reading proves a Claude / Codex sign-in). Telemetry is created below and only
  // read lazily here; before its first reading this is null.
  const authFailedClis = new Set();
  const telemetrySignal = () => {
    // v1.2.34: a cached last-known window (usage_bars_cache.json) is display-only and never proves a sign-in
    const liveOnly = (u) => (u?.cached ? { ...u, weeklyPct: u.weeklyCached ? null : u.weeklyPct, fiveHPct: u.fiveHCached ? null : u.fiveHPct } : u);
    try {
      const t = telemetry.peek();
      return t ? { ...Object.fromEntries(Object.entries(t.providers || {}).map(([id, u]) => [id, liveOnly(u)])), agy: t.agy || null } : null;
    } catch {
      return null;
    }
  };
  const runDiscover = discover || ((settings, { verify, telemetry: tel = null, authFailedClis: failed = null } = {}) => discoverAll({ overrides: settings.cliOverrides || {}, localEndpoints: settings.localEndpoints || [], localModel: settings.localModel || "", verify, hasStoredKey: storedKeyPresent(), telemetry: tel, authFailedClis: failed, hmdPort: boundPort }));
  const getDiscovery = async ({ force = false } = {}) => {
    if (!force && disc && Date.now() - discAt < discoveryTtlMs) return disc;
    // Whoever asks while a scan runs gets that same scan. A second one would start every CLI again.
    if (discInflight) return discInflight;
    discInflight = (async () => {
      try {
        discRaw = await runDiscover(store.state.settings, { verify: true, telemetry: telemetrySignal(), authFailedClis: new Set(authFailedClis) });
        disc = overlaid(discRaw);
        discAt = Date.now();
        return disc;
      } finally { discInflight = null; }
    })();
    return discInflight;
  };

  const telemetry = createTelemetry({
    getProviders: async () => (await getDiscovery()).providers,
    getAgyPath: async () => (await getDiscovery()).clis?.agy?.path || null,
    // Desktop's own claude.exe rate-limit events are kept in its data folder (standalone accuracy, no Antigravity).
    // v1.2.34: last-known usage bar readings (all providers) survive restarts and failed probes
    paths: { ownClaudeRl: path.join(dataDir, "claude_rate_limits.json"), ownFableRl: path.join(dataDir, "fable_rate_limits.json"), usageCache: path.join(dataDir, USAGE_CACHE_FILE), ...telemetryPaths },
    agyRunner,
    // v1.2.30 live Claude / Fable usage via Claude Code's OAuth usage endpoint (read-only, 5 s timeout, token never
    // logged). Off under the test runner unless a test injects its own fetch (tests never touch the network).
    // Credentials are discovered generically (CLAUDE_CONFIG_DIR, ~/.claude, XDG, %LOCALAPPDATA%\Claude-Data\*, macOS
    // Keychain); an injected test home only ever looks inside itself.
    oauthUsage: (process.env.NODE_TEST_CONTEXT && !claudeUsageFetch) ? null : (planPaths.claudeCredsPath !== undefined) ? {
      credsPath: planPaths.claudeCredsPath || null, fetchImpl: claudeUsageFetch || globalThis.fetch,
    } : (process.env.NODE_TEST_CONTEXT && homeDir === os.homedir()) ? null : {
      credsPaths: claudeCredentialCandidates(homeDir === os.homedir() ? {} : { env: {}, home: homeDir }),
      keychain: homeDir === os.homedir() && process.platform === "darwin" ? () => readMacKeychainCreds() : null,
      fetchImpl: claudeUsageFetch || globalThis.fetch,
    },
    codexOauthUsage: (process.env.NODE_TEST_CONTEXT && !codexUsageFetch) ? null : (planPaths.codexAuthPath !== undefined) ? {
      authPath: planPaths.codexAuthPath || null, fetchImpl: codexUsageFetch || globalThis.fetch,
    } : (process.env.NODE_TEST_CONTEXT && homeDir === os.homedir()) ? null : {
      authPaths: codexCredentialCandidates(homeDir === os.homedir() ? {} : { env: {}, home: homeDir }),
      fetchImpl: codexUsageFetch || globalThis.fetch,
    },
  });

  // ---- live system metrics (zero polling while OFF) ----
  const metrics = new MetricsService({ ...metricsOptions, onSample: (sample) => broadcast("metrics", { sample, enabled: true }) });
  if (store.state.settings.metricsEnabled) metrics.setEnabled(true);

  // ---- hardware spec awareness + anti-lockup guards ----
  const hardware = new HardwareService({ getMetricsLatest: () => (metrics.enabled ? metrics.history[metrics.history.length - 1] || null : null), ...hardwareOptions });

  // ---- encrypted key store (DPAPI on Windows). Keys never reach state.json, logs or HTTP responses. ----
  const keystore = createKeyStore({ dataDir, ...keystoreOptions });
  const refreshSecrets = async () => {
    let anthropicApiKey = null; let openaiApiKey = null;
    try { anthropicApiKey = keystore.status().hasAnthropicKey ? await keystore.getKey("anthropicApiKey") : null; } catch { anthropicApiKey = null; }
    let extra = []; try { extra = await signInSecretsOf(keystore); } catch { extra = []; } // v2.11.0 (MED-04): the Higgsfield tokens, after sign-in and after every refresh
    // v1.2.26 audit: the stored OpenAI key is scrubbed from worker output too (it was never handed to the scrubber)
    try { openaiApiKey = keystore.status().hasOpenAiKey ? await keystore.getKey("openaiApiKey") : null; } catch { openaiApiKey = null; }
    runners.configureSecrets?.({ anthropicApiKey, openaiApiKey, extra });
  };
  const secretsReady = (keystore.status().hasAnthropicKey || keystore.status().hasOpenAiKey || keystore.hasBlob(TOKEN_BLOB)) ? refreshSecrets() : Promise.resolve(runners.configureSecrets?.({ anthropicApiKey: null }));

  // ---- interactive CLI terminal ----
  const terminal = new TerminalManager({
    emit: broadcast,
    resolveCommand: async (kind) => {
      if (kind === "powershell") return { ...shellCommand(), label: "PowerShell" };
      const cli = TERMINAL_KINDS[kind]?.cli;
      const c = cli ? (await getDiscovery()).clis?.[cli] : null;
      return c?.found && c.path ? { file: c.path, args: [], label: TERMINAL_KINDS[kind].label } : null;
    },
    // v1.2.22: a CLI Terminal session ended (typically right after a sign-in): forget that CLI's runtime auth failure
    // (any, for a PowerShell session) and re-detect at once, so the model card unlocks with zero extra clicks.
    onExit: ({ kind } = {}) => {
      const cli = TERMINAL_KINDS[kind]?.cli || null;
      if (cli) authFailedClis.delete(cli); else authFailedClis.clear();
      refreshSignIn("terminal_exit", cli);
    },
    ...terminalOptions,
  });

  // Every routing decision first makes sure telemetry is younger than telemetryMaxAgeMs (coalesced refresh),
  // so the 85 % / 98 % caps are never checked against stale numbers.
  const freshTelemetry = () => telemetry.ensureFresh({ maxAgeMs: telemetryMaxAgeMs });
  const getRouterState = async () => {
    const d = await getDiscovery();
    const t = await freshTelemetry();
    return { ...buildRouterState({
      providers: d.providers, telemetry: t.providers, priorities: store.state.priorities,
      enabled: store.state.settings.enabled, order: store.state.order, protocol: store.getProtocol(),
      safety: routerSafety(), claudeActive: runners.claudeStatus ? runners.claudeStatus().active : 0,
    }), ...routerImageFlags() };
  };

  // v1.2.13: GET /api/state only needs provider availability for the slash table + model catalog. It used to await
  // getRouterState(), i.e. a forced quota read (`agy usage --json`, ~3 s) whenever telemetry was older than
  // telemetryMaxAgeMs - and every Claude run marks it stale - so each new reply reached the screen seconds late.
  // Now the cached discovery + last telemetry snapshot answer at once and a stale one is refreshed in the background.
  // Routing decisions still call getRouterState() and always see fresh numbers.
  const routerStateNow = async () => {
    const t = telemetry.peek();
    if (!disc || !t) return getRouterState(); // first load: nothing cached yet
    if (telemetry.isStale(telemetryMaxAgeMs) || Date.now() - discAt >= discoveryTtlMs)
      getRouterState().catch(() => { /* next request retries */ });
    return { ...buildRouterState({
      providers: disc.providers, telemetry: t.providers, priorities: store.state.priorities,
      enabled: store.state.settings.enabled, order: store.state.order, protocol: store.getProtocol(),
      safety: routerSafety(), claudeActive: runners.claudeStatus ? runners.claudeStatus().active : 0,
    }), ...routerImageFlags() };
  };

  // ---- automatic quota-reset wake-up ----
  let resetTimer = null;
  let closed = false;
  const scheduleResetWake = async () => {
    if (closed) return;
    try {
      clearTimeout(resetTimer);
      const delay = nextResetDelayMs(await getRouterState());
      if (delay == null || closed) return;
      resetTimer = setTimeout(async () => {
        if (closed) return;
        try {
          await telemetry.get({ force: true });
          broadcast("quota_reset", { at: Date.now() });
          await orchestrator.resumeQuotaPaused?.();
        } catch { /* telemetry / resume failed this time */ }
        finally { scheduleResetWake(); } // v1.2.26 audit: one failure must not end the wake-up chain until the next refresh
      }, Math.min(delay, 2 ** 31 - 1));
      resetTimer.unref();
    } catch { /* telemetry not ready */ }
  };

  // Worker events pass through here: Claude CLI rate-limit events update Desktop's own telemetry store.
  const providerRunner = (id) => disc?.providers?.[id]?.runner || null;
  const orchestratorEmit = (type, data) => {
    if (type === "worker_event" && data?.event?.type === "rate_limit" && (providerRunner(data.providerId) === "claude" || ["claude", "fable"].includes(data.providerId))) {
      try {
        const actualModel = typeof data.model === "string" && data.model ? data.model : (disc?.providers?.[data.providerId]?.model || "");
        if (telemetry.recordRateLimit(data.providerId, data.event.info, actualModel)) {
          broadcast("telemetry_rate_limit", { providerId: data.providerId, model: actualModel, info: data.event.info });
          scheduleResetWake();
        }
      } catch { /* never derail a run */ }
    }
    broadcast(type, data);
    if (type === "quota_paused") scheduleResetWake();
    // v1.2.8 Live Folder Sync: a thread whose sync was held back by the active-turn guard syncs as soon as it is idle.
    if (type === "queen_busy" && data?.busy === false && data.threadId) { try { liveSync?.turnFinished(data.threadId); } catch { /* not started yet */ } }
    // v2.2.1: re-check pending update hold when the final active worker leaves inFlight.
    if (type === "orchestrator" && data?.phase === "update_recheck") {
      try { updateGate?.check(); } catch { /* not ready */ }
    }
  };
  // ==== Extensions, app updates and model lists ====
  const activeProjectPath = () => { const pr = store.state.activeProjectId ? store.getProject(store.state.activeProjectId) : null; return pr?.path || null; };
  let extCache = null;
  const extOpts = (projectPath = activeProjectPath()) => ({ homeDir, dataDir, projectPath, extensions: store.getExtensions() });
  const skillsFor = (projectPath) => {
    const key = JSON.stringify([projectPath, store.getExtensions()]);
    if (extCache && extCache.key === key && Date.now() - extCache.at < 5000) return extCache;
    const o = extOpts(projectPath);
    let mcpServers = [];
    try { mcpServers = discoverMcpServers(o); } catch { mcpServers = []; }
    extCache = { key, at: Date.now(), skills: discoverSkills(o), rules: discoverRules(o), mcpServers };
    return extCache;
  };
  const extSnapshot = () => extensionsSnapshot(extOpts());
  // v1.2.5 Claude bees: enabled HMD MCP servers via --mcp-config, disabled Claude Code servers blocked (never --strict-mcp-config on writable runs; read-only runs get strict + an empty config).
  const refreshClaudeMcp = () => {
    if (typeof runners.configureMcp !== "function") return null;
    try { return runners.configureMcp(writeClaudeMcpConfig({ homeDir, dataDir, extensions: store.getExtensions() })); } catch { return runners.configureMcp({ mcpConfig: null, disallow: [] }); }
  };
  runners.configureMcp?.({ dataDir });
  refreshClaudeMcp();
  const extChanged = () => {
    extCache = null;
    refreshClaudeMcp();
    broadcast("extensions", { at: Date.now() });
  };
  // v2.5.0 (PLG-01 / PLG-02): native CLI plugins & catalog. Creating it runs NOTHING: probes happen only from the
  // /api/cli-plugins/* routes (panel open / Refresh), never at startup and never inside GET /api/extensions.
  const cliPlugins = createCliPlugins({
    homeDir, dataDir, cliLock, extChanged, emit: (type, data) => broadcast(type, data), projectPath: () => activeProjectPath(),
    resolveCli: async (cli) => { const d = await getDiscovery(); const c = d?.clis?.[cli]; return c?.path ? { path: c.path, version: c.version || null } : null; },
    ...(cliPluginsOptions || {}),
  });
  // v1.3.5: periodic conditional GitHub Releases check (5 min cache, ETag 304 = 0 quota) + live SSE push to all windows.
  const updates = createUpdateChecker({ currentVersion: PKG.version, getSettings: () => store.getUpdateSettings(), allowCustomRepo, ...(updateFetch ? { fetchImpl: updateFetch } : {}) });
  // v1.2.34 one-click update: downloads + installs only on the user's click (POST /api/updates/install).
  const updateInstaller = createUpdateInstaller({ getStatus: () => updates.status(), dataDir, emit: (p) => {
    broadcast("update_progress", p);
    updateGate?.onProgress(p);
  }, requestExit, ...updateInstallOptions });
  const updateView = (st) => ({ ...st, install: updateInstaller.progress(), pending: updateGate?.view() || null });
  let lastBroadcastUpdateKey = "";
  const pushUpdateStatus = (st) => {
    if (!st) return;
    const view = updateView(st);
    const key = `${view.enabled}|${view.updateAvailable}|${view.latest || ""}|${view.assetUrl || ""}`;
    if (key !== lastBroadcastUpdateKey) {
      lastBroadcastUpdateKey = key;
      broadcast("update_status", view);
    }
    return view;
  };
  const pollIntervalMs = Number.isFinite(updatePollMs) && updatePollMs > 0
    ? updatePollMs
    : (!process.env.NODE_TEST_CONTEXT ? UPDATE_CACHE_MS : 0);
  let updatePollTimer = null;
  let launchAutoUpdateTried = false;
  const ACTIVE_UPDATE_STAGES = new Set(["downloading", "verifying", "installing"]);
  // v1.3.30 seamless single-splash handoff: the shell asks with ?seamless=1, so a verified installer stops at "staged"
  // and its path + SHA-256 go back to the shell (token-authenticated loopback only), which installs and hands off.
  const stagedBootView = () => {
    const s = updateInstaller.staged?.();
    return s ? { state: "staged", stage: "staged", pct: 100, version: s.version, installer: s.installer, sha256: s.sha256 } : { state: "done", error: "staged installer missing" };
  };
  const bootUpdateStatus = async ({ seamless = false } = {}) => {
    const cfg = store.getUpdateSettings();
    if (closed || cfg.check === false || cfg.autoInstallOnLaunch === false) return { state: "done" };
    if (process.platform !== "win32" && !updateInstallOptions.allowAutoInstallInTest) return { state: "done" };
    if (process.env.NODE_TEST_CONTEXT && !updateInstallOptions.allowAutoInstallInTest) return { state: "done" };
    let prog = updateInstaller.progress();
    if (prog.restart) return { state: "restarting", stage: prog.stage, pct: 100, version: prog.version };
    if (prog.stage === "staged") return stagedBootView();
    if (ACTIVE_UPDATE_STAGES.has(prog.stage))
      return { state: "updating", stage: prog.stage, pct: prog.pct || 0, version: prog.version };
    if (launchAutoUpdateTried) return { state: "done", stage: prog.stage, error: prog.error || null };
    const st = await updates.check();
    if (closed) return { state: "done" };
    pushUpdateStatus(st);
    if (!st?.updateAvailable || !st?.assetUrl) return { state: "done" };
    launchAutoUpdateTried = true;
    try {
      prog = updateInstaller.install({ seamless });
    } catch (e) {
      return { state: "done", error: e?.message || String(e) };
    }
    if (prog?.stage === "staged") return stagedBootView();
    if (prog?.restart) return { state: "restarting", stage: prog.stage, pct: 100, version: prog.version || st.latest };
    if (ACTIVE_UPDATE_STAGES.has(prog?.stage))
      return { state: "updating", stage: prog.stage, pct: prog.pct || 0, version: prog.version || st.latest };
    return { state: "done" };
  };
  const runUpdatePoll = () => {
    if (closed || store.getUpdateSettings().check === false) return;
    updates.check({ force: true }).then((st) => {
      if (!closed) pushUpdateStatus(st);
    }).catch(() => {});
  };
  if (pollIntervalMs > 0) {
    // v1.3.15: start non-blocking GitHub check at server boot (races with splash; /api/updates/boot-status gates main window)
    setImmediate(runUpdatePoll);
    updatePollTimer = setInterval(runUpdatePoll, pollIntervalMs);
    updatePollTimer.unref?.();
  }

  // ---- v1.2.28 one-click "Update Models" (network only on a click; never at boot, never on a timer)
  const codexModelsCachePath = () => {
    if (modelUpdaterOptions.codexCachePath !== undefined) return modelUpdaterOptions.codexCachePath || null;
    if (process.env.NODE_TEST_CONTEXT) return null; // tests never read the host's real Codex cache
    return path.join(process.env.CODEX_HOME || path.join(homeDir, ".codex"), "models_cache.json");
  };
  // v2.5.0: single-flight with escalation (a manual / network request arriving mid-flight widens ONE queued follow-up)
  let lastModelCacheWrite = { ok: true };
  const runModelRefresh = async (scope = {}) => {
    // v2.5.0 (#9): the scopes are independent. `local` (autoReconcileLocal / a manual click / a CLI update) is the ONLY
    // scope that probes binaries, `agy models` or the Codex cache; an online-only pass re-uses the last discovery.
    // BYOK /models listings use saved API keys, so they run ONLY on an explicit user action (`manual`), never on a timer.
    const local = scope.local === true;
    const network = scope.network === true;
    const byok = network && scope.manual === true;
    // BYOK keys stay in this closure: they only ever reach the provider's request header (never a log / cache / reply)
    const keys = {};
    if (byok) {
      try {
        if (keystore.status().hasAnthropicKey) keys.anthropicApiKey = await keystore.getKey("anthropicApiKey");
      } catch { /* unreadable: skipped */ }
      try {
        if (keystore.status().hasOpenAiKey) keys.openaiApiKey = await keystore.getKey("openaiApiKey");
      } catch { /* unreadable: skipped */ }
    }
    // v2.5.0 (#8): no custom repo configured -> the official public repo (DEFAULT_MODELS_REPO = updater DEFAULT_REPO)
    const repo = modelUpdaterOptions.repo ?? (parseRepo(store.getUpdateSettings().repo) || DEFAULT_MODELS_REPO);
    const before = await getDiscovery();
    const agyPath = before?.clis?.agy?.path || null;
    const lastRaw = discRaw;
    const r = await refreshModels({
      dataDir, state: store.state, keys, repo, byok,
      fetchImpl: modelUpdaterOptions.fetchImpl || null,
      codexCachePath: local ? codexModelsCachePath() : null,
      ...(modelUpdaterOptions.timeoutMs ? { timeoutMs: modelUpdaterOptions.timeoutMs } : {}),
      discover: local || !lastRaw
        ? () => runDiscover(store.state.settings, { verify: true, telemetry: telemetrySignal(), authFailedClis: new Set(authFailedClis) })
        : () => lastRaw,
      beforeProviders: before.providers,
      network,
      suppressed: [...suppressedModels],
      // MOD-03: live `agy models` evidence only on a manual / local-reconcile pass (never per chat turn; skipped while
      // an agy update holds the lock); tests inject modelUpdaterOptions.listAgyModels or get none
      listAgyModels: local && (modelUpdaterOptions.listAgyModels || (agyPath && !process.env.NODE_TEST_CONTEXT))
        ? () => (modelUpdaterOptions.listAgyModels ? modelUpdaterOptions.listAgyModels() : listCliModels("agy", { exePath: agyPath, cliLock }))
        : null,
    });
    modelOverlay = r.overlay;
    modelLedger = r.ledger || modelLedger;
    discRaw = r.discovery;
    disc = overlaid(discRaw);
    discAt = Date.now();
    lastModelCacheWrite = r.cacheWrite || { ok: true };
    broadcast("discovery", { reason: "models" });
    // v2.5.0: "New models ready: Opus 5.6" is announced once per model / seat (deduplicated ledger); warm sessions
    // keep their model, fresh sessions pick up the resolved default from the re-applied discovery right away.
    broadcast("models", { added: r.added.length, fetchedAt: r.fetchedAt, ...(r.notices?.length ? { notices: r.notices, notice: noticeText(r.notices) } : {}), ...(r.cacheWrite?.ok === false ? { sessionOnly: true } : {}) });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}), added: r.added, updatedDefaults: r.updatedDefaults, sources: r.sources, catalog: r.catalog, fetchedAt: r.fetchedAt, notices: r.notices || [], cacheWrite: r.cacheWrite || { ok: true } };
  };
  const modelRefresh = createRefreshCoordinator(runModelRefresh);
  const refreshModelsNow = (scope = { manual: true, network: true, local: true }) => modelRefresh.request(scope);

  const hardwareSnapshot = () => hardware.snapshot(store.getSafety(), { heavyActive: orchestrator.heavyActive() });
  // v1.2.5 Wave 3: isolated worktrees under <dataDir>/worktrees and per-turn checkpoints (git via execHiddenAsync only)
  // v2.9.1 (MTH-02): every worktree starts with the approved production contract, also when the user's own copy is not committed
  const projectAt = (dir) => (store.state.projects || []).find((p) => p?.path && path.relative(path.resolve(p.path), path.resolve(dir)) === "") || null;
  const worktrees = createWorktreeManager({ dataDir, productionFiles: (dir) => { const p = projectAt(dir); return p ? productionGateOf(store).productionFiles(p.id) : null; } });
  const checkpoints = createCheckpointService();
  // v1.2.18 Wave 4 Smart Capability Routing: which API-key image options exist right now, and the image call itself.
  const envKey = (...names) => {
    for (const n of names) {
      const v = capabilityEnv?.[n];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  };
  const capabilityKeys = () => {
    let openai = Boolean(envKey("OPENAI_API_KEY"));
    try { openai = openai || keystore.status().hasOpenAiKey === true; } catch { /* key store unreadable: env only */ }
    return { openai, gemini: Boolean(envKey("GEMINI_API_KEY", "GOOGLE_API_KEY")) };
  };
  // v2.8.4 (WRK-25): the one generator on this PC. The folder is machine-local (never in a backup), like the voice models folder.
  let machineLocal = readMachineLocal(dataDir);
  let endingNow = 0; // END NOW runs that still tear things down: no picture is admitted, whatever the protocol says meanwhile
  const localImage = createLocalImageService({
    dataDir,
    getSavedDir: () => (typeof machineLocal.localImageGenDir === "string" && machineLocal.localImageGenDir ? machineLocal.localImageGenDir : null),
    getProjectPaths: () => (store.state.projects || []).map((x) => x?.path),
    getBlockedRoots: () => (store.state.projects || []).flatMap((x) => [x?.path, ...(Array.isArray(x?.extraFolders) ? x.extraFolders : [])]),
    getSettings: () => store.state.settings.localImage, getProtocol: () => (endingNow ? "end_now" : store.getProtocol()), isHeld: () => Boolean(orchestrator.updateHold),
    checkHardware: (o) => pictureCheck(media.lease, (x) => hardware.check(store.getSafety(), x))(o), // v2.11.0 (MED-02): never beside a Media Studio GPU job, whatever "one heavy task" says
    // everything heavy but the asking bee itself (it would wait for its own slot forever), and local models that hold video memory
    otherHeavy: (workerId) => [...orchestrator.heavyWorkers].filter((id) => id !== workerId).length + (runners.listRuns ? runners.listRuns() : []).filter((r) => r.kind === "local").length,
    onProgress: (workerId) => runners.noteRunProgress?.(workerId),
    onChange: () => toolCooldowns.publish(), onIdle: () => orchestrator.wakeGuardWaiters(),
    ...localImageOptions,
  });
  const toolCooldowns = createToolCooldowns({ store, emit: (type, data) => broadcast(type, data), getLocalImage: () => localImage.status(), scrub: (s) => (runners.scrubSecrets ? runners.scrubSecrets(s) : s) });
  /** Is this image run's failure Nano Banana's own limit? Pictures the bee made on this PC say nothing about Nano Banana. */
  const noteImageRun = ({ providerId, res, imageProduced = false, runId = null, workerId = null, startedAt = null }) => {
    toolCooldowns.noteImageRun({ providerId, res, runId, startedAt, imageProduced: imageProduced && !localImage.madeBy(workerId) });
    // any other failure, Gemini's own text quota included, is judged as usual
    return !imageProduced && providerId === "gemini" && toolCooldowns.isCooling() && isImageToolLimit(res);
  };
  const imageRouting = () => {
    const s = localImage.status();
    return { localImage: s.ready, localImageLabel: s.modelLabel, nanoBananaCoolingDown: toolCooldowns.isCooling() };
  };
  const routerImageFlags = () => ({ localImageReady: localImage.status().ready, nanoBananaCoolingDown: toolCooldowns.isCooling() });
  /** The pictures attached to a chat message, as reference bytes (attachments folder only, by plain file name). */
  const attachedPictures = (urls) => (Array.isArray(urls) ? urls : []).map((u) => /^\/api\/attachments\/([\w-]+\.(?:png|jpg|webp))$/.exec(String(u || ""))?.[1]).filter(Boolean).slice(0, 4)
    .map((name) => {
      try { return { bytes: fs.readFileSync(path.join(dataDir, "attachments", name)) }; } catch { return null; }
    }).filter(Boolean);
  const generateImage = async ({ optionId, prompt, signal = null, pictures = [] }) => {
    let key = null;
    if (optionId === "openai_image") { try { key = keystore.status().hasOpenAiKey ? await keystore.getKey("openaiApiKey") : null; } catch { key = null; } key = key || envKey("OPENAI_API_KEY"); }
    else if (optionId === "gemini_image") key = envKey("GEMINI_API_KEY", "GOOGLE_API_KEY");
    if (optionId === "local_image") {
      const l = await localImage.generate({ prompt, references: localImage.status().supportsReferenceImages ? attachedPictures(pictures) : [] }, { signal });
      if (!l.ok) return l; // cancelled, busy or failed: nothing is saved, and no paid service is tried from here
      const file = `gen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.png`;
      fs.mkdirSync(path.join(dataDir, "attachments"), { recursive: true });
      fs.writeFileSync(path.join(dataDir, "attachments", file), Buffer.from(l.base64, "base64"));
      toolCooldowns.noteLocalImageSuccess();
      return { ok: true, name: file, url: `/api/attachments/${file}`, text: `${l.modelLabel} · ${l.width} × ${l.height} · ${Math.max(1, Math.round(l.durationMs / 1000))} s on this PC` };
    }
    const r = await generateImageViaApi({ optionId, prompt, key, signal, ...(imageFetch ? { fetchImpl: imageFetch } : {}) });
    if (!r.ok) return r; // a cancelled call ends here too, so nothing is saved
    const ext = IMAGE_TYPES[r.mime] || ".png";
    const file = `gen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    fs.mkdirSync(path.join(dataDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "attachments", file), Buffer.from(String(r.base64), "base64"));
    return { ok: true, name: file, url: `/api/attachments/${file}`, text: r.text || "" };
  };

  // v2.4 Wave C2: ONE account pool instance shared by the orchestrator (per-run account env) and /api/v2/accounts.
  let accountStore = null;
  try { accountStore = createAccountStore({ dataDir }); } catch { accountStore = null; }
  // v2.4 Wave C2: this machine's NON-SECRET quota snapshot (usage % + active bees per provider) for multi-machine pooling.
  const localQuotaSnapshot = () => {
    const providers = {};
    let t = null;
    try { t = telemetry.peek(); } catch { t = null; }
    for (const [id, u] of Object.entries(t?.providers || {})) {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || !u || typeof u !== "object") continue;
      providers[id] = { weeklyPct: u.weeklyPct ?? null, fiveHourPct: u.fiveHPct ?? null, activeBees: 0 };
    }
    for (const w of Array.isArray(store.state.workers) ? store.state.workers : []) {
      if (w?.status !== "working") continue;
      const id = String(w.providerId || w.provider || "").split(":")[0];
      if (/^[a-z][a-z0-9_-]{0,31}$/.test(id))
        (providers[id] ||= { weeklyPct: null, fiveHourPct: null, activeBees: 0 }).activeBees += 1;
    }
    return { updatedAt: Date.now(), providers };
  };

  // ==== Orchestrator wiring — the services a turn needs, handed in once ====
  // v2.6.0: one job registry for Studio / 🍯 Honey Climb / 🐝 Ever-Buzz, plus the Review Council. Jobs that were running when
  // the app closed are parked before anything can start.
  const hive = createStudioServices({ store, dataDir, orchestrator: () => orchestrator, runners, worktrees, emit: (type, data) => broadcast(type, data), getRouterState, getTelemetry: freshTelemetry, localImage: () => localImage.status(),
    browserShot: async ({ url }) => { // v2.9.0 (BRW-03): a web proof is a picture from the user's own Browser, taken in a background tab
      const snap = await agentBrowser.openAndSnapshot(validateBrowserUrl(url, { blockedPort: boundPort }), { threadId: null });
      const data = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(snap.screenshot || "")); return data ? Buffer.from(data[1], "base64") : null;
    }, ...studioOptions });
  // v2.11.0 Media Studio: local jobs count as active work and stop with everything else (END NOW, Wind Down, updates, quit)
  const media = createMediaStudio({
    store, dataDir, homeDir, keystore, orchestrator: () => orchestrator, listRuns: () => (runners.listRuns ? runners.listRuns() : []), checkHardware: (o) => hardware.check(store.getSafety(), o),
    getProtocol: () => (endingNow > 0 ? "end_now" : store.getProtocol()), emit: (type, data) => broadcast(type, data), refreshSecrets, voice: () => voice, clientVersion: PKG.version, sessionToken: token || "",
    getMachine: () => machineLocal, setMachine: (patch) => { machineLocal = writeMachineLocal(dataDir, patch); }, openFolder: (dir) => launchOpen(openCommand("explorer", dir, { isDir: true })), ...mediaOptions,
  });
  const jobRegistry = { ...hive.registry, stopAll: (reason) => { const own = media.stopAll(reason); return Promise.all([hive.stopAll(reason), own]).then(([r]) => r); }, activeCount: () => hive.activeCount() + media.activeCount() };
  // v2.10.0 (ACT-01): the chat's action cards. The functions they call are the very ones the settings routes use (below).
  store.scannedProviderIds = () => Object.keys((disc || discRaw)?.providers || {});
  const appActions = createAppActions({
    store, gate: () => productionGateOf(store), proofLimits: PROOF_LIMITS, version: PKG.version,
    apply: { settings: (x) => sharedApply.settings(x), safety: (x) => sharedApply.safety(x), protocol: (x, why) => sharedApply.protocol(x, why), context: (x) => sharedApply.context(x), metrics: (x) => sharedApply.metrics(x), priority: (x) => sharedApply.priority(x), studio: (x) => sharedApply.studio(x), proofBudget: (x) => sharedApply.proofBudget(x) },
    providers: () => disc?.providers || null, catalog: () => (disc?.providers ? buildModelCatalog(disc.providers) : []),
    keys: () => { try { return keystore.status(); } catch { return {}; } },
  });
  appActions.sweepStored(); // no card survives a restart or a restored backup
  const orchestrator = new Orchestrator({
    studio: hive.studio, jobRegistry, appActions,
    worktrees, checkpoints, generateImage, accountPool: () => accountStore,
    store, getRouterState, getTelemetry: freshTelemetry, runners, emit: orchestratorEmit,
    endNow: (reason) => endNow(reason), // v1.2.34: "end now" typed in chat = the END NOW button
    undoCheckpoint: ({ threadId, checkpointId }) => revertCheckpoint(threadId, checkpointId, { allowBusy: true }), // v1.3.12: instant Checkpoint Undo from chat
    onAuthError: (info) => markAuthFailed(info), // v1.2.22: runtime "not signed in" -> Sign-In prompt bar
    // Anti-lockup guards run before EVERY worker start, against live RAM / GPU / VRAM readings.
    checkGuards: async ({ isLocal, isHeavy, isGpu, heavyActive }) => {
      const taken = leaseGuard(media.lease, { isLocal, isGpu }); if (taken) return taken; // v2.11.0 (MED-02)
      // v2.8.4 (WRK-25): a local model and a local render would both load gigabytes into the same video memory
      if (isLocal && localImage.running && store.getSafety()?.singleHeavyTask !== false) return { ok: false, guard: "localImage", reason: "anti-lockup: a picture is rendering on this PC's GPU" };
      const checked = await hardware.check(store.getSafety(), { isLocal, isHeavy, isGpu, heavyActive });
      return leaseGuard(media.lease, { isLocal, isGpu }) || checked; // looked at again: the check above takes a moment
    },
    localImage: { ready: () => localImage.status().ready, coolingDown: () => toolCooldowns.isCooling(), reset: () => toolCooldowns.snapshot().nano_banana, running: () => localImage.running, cancelAll: (reason) => localImage.cancelAll(reason), noteRun: noteImageRun },
    getHardware: async () => {
      await Promise.race([hardware.ready, new Promise((r) => setTimeout(r, 3000).unref?.())]);
      return hardwareSnapshot();
    },
    // Worker output is scrubbed of the stored Anthropic key before it is broadcast or saved.
    scrub: (s) => (runners.scrubSecrets ? runners.scrubSecrets(s) : s),
    // v2.5.0 (PLG-03): cli = the bee's CLI (claude / agy / codex) drops the skills it loads natively BEFORE the 40-slot
    // cap; cli null (the Queen) stays unfiltered. skillsFor() is cached, so per-CLI calls in one turn cost no rescan.
    getExtensions: async ({ project, cli = null } = {}) => ({ summary: extensionsSummary(skillsFor(project?.path || null), { cli }) }),
    modelUpdates: () => modelUpdates, // v2.5.0: runtime-rejected auto-promoted models are suppressed per seat (session only)
    // v1.2.15: the TEXT of the user's enabled global + project rule files (capped, deduplicated) for Queen Bee + bees
    getRules: async ({ project } = {}) => loadRulesText(skillsFor(project?.path || null).rules),
    // v1.2.2 Context meter: enabled skills / rules / MCP servers for the thread's project.
    getContextInputs: async ({ project } = {}) => {
      const c = skillsFor(project?.path || null);
      return { skills: c.skills, rules: c.rules, mcpServers: c.mcpServers };
    },
    getCachedProviders: () => disc?.providers || null,
    resolveSkill: async (name, { project } = {}) => {
      const sk = findSkillForSlash(skillsFor(project?.path || null).skills, name);
      const body = sk ? loadSkillBody(sk) : null;
      return sk && body ? { slug: sk.slug, name: sk.name, source: sk.source, body } : null;
    },
    ...guardOptions,
  });
  // v2.1.4: Update with bees working waits for them (or "Restart now"), saves what to resume, then installs + restarts.
  hive.boot();
  updateGate = createUpdateGate({ orchestrator, store, installer: updateInstaller, emit: (v) => broadcast("update_pending", v) });

  // v1.2.8 Live CLI Folder Sync (read-only on the CLI folders; first pass ~1.5 s after startup, after the one-time import).
  const liveSync = liveSyncOptions === false ? null : new LiveSync({
    store, homeDir, dataDir, broadcast, attachmentsDir: importAttDir, waitFor: chatImportDone,
    isThreadBusy: (id) => orchestrator.isThreadBusy(id), ...liveSyncOptions,
  });
  const liveSyncOff = () => ({ enabled: false, running: false, watching: 0, sources: {}, readOnly: true });

  // v1.2.1: background scheduler. Runs go through orchestrator.handleMessage, so protocol, SAVE locks,
  // Account Safety and Hardware Anti-Lockup guards all apply exactly as for a typed chat message.
  const scheduler = createScheduler({
    store, dataDir, orchestrator, emit: broadcast, clock: schedulerClock,
    ...(schedulerStaggerMs !== undefined ? { staggerMs: schedulerStaggerMs } : {}),
    // v1.2.2: live SAVE / BURN / NORMAL priority of a targeted provider (scheduled runs respect SAVE by default).
    getProviderPrio: async (id) => {
      try {
        return (await getRouterState()).providers?.[id]?.prio || null;
      } catch {
        return store.state.priorities?.[id] || null;
      }
    },
    // v2.4 Wave C1: a task linked to a saved workflow runs it through the v2 router (same engine, no second daemon)
    runWorkflow: (workflowId, opts) => v2.runWorkflow(workflowId, opts),
  });
  // ==== Schedules go live, and END NOW — stop first, save second (HST-08) ====
  if (startScheduler) scheduler.start();

  /**
   * END NOW: stop first, save second. Latch in memory (no I/O), cancel queued dispatches, kill every worker process
   * tree, stop the interactive terminal session, and only then persist. A locked state file can never block the kill.
   */
  const endNow = async (reason = "") => { endingNow++; try { return await endEverything(reason); } finally { endingNow--; } };
  const endEverything = async (reason) => {
    store.latchProtocol("end_now");
    // v1.2.24: mark every in-flight Queen/review turn stopped & hold every thread message queue BEFORE killing PIDs,
    // so no turn mid-await between workers and review (or waiting queue) can fire another step.
    const cancelledQueued = orchestrator.stopAllTurns ? orchestrator.stopAllTurns("protocol end_now") : orchestrator.cancelQueued("protocol end_now");
    const imagesStopped = localImage.cancelAll("END NOW"); // v2.8.4 (WRK-25)
    const jobsStopped = jobRegistry.stopAll("end_now"); // v2.6.0: marked stopped right here, so nothing relaunches what killAll() ends
    let killed = []; let killError = null;
    try { killed = await runners.killAll(); } catch (e) { killError = String(e?.message || e); }
    let terminalStopped = false;
    try { terminalStopped = await terminal.stopAll(); } catch { /* best effort */ }
    await Promise.race([Promise.all([jobsStopped, imagesStopped]), new Promise((r) => setTimeout(r, 5000).unref?.())]);
    let saveError = null;
    try { store.setProtocol("end_now", reason); } catch (e) { saveError = String(e?.message || e); }
    return { protocol: store.getProtocol(), killed, cancelledQueued, terminalStopped, saveError, killError };
  };

  // ==== One apply path per setting — the routes below and the chat's action cards call the same functions (ACT-01) ====
  /** Save a settings patch with everything that has to follow it: limits, waiting bees, the CLI scan and the open windows. */
  const applySettingsPatch = (patch) => {
    const discoveryKey = () => JSON.stringify([store.state.settings.cliOverrides || {}, store.state.settings.localEndpoints || [], store.state.settings.localModel || ""]);
    const before = discoveryKey();
    const pinsBefore = JSON.stringify(store.state.settings.modelPins || {});
    const plansBefore = JSON.stringify(store.state.settings.planLabels || {});
    const s = store.updateSettings(patch);
    if ("localImage" in patch) toolCooldowns.publish(); // v2.8.4: the header pill follows the switch at once
    applySafety();
    orchestrator.pumpSlots(); // a raised maxParallelWorkers releases queued dispatches immediately
    orchestrator.wakeGuardWaiters(); // relaxed anti-lockup thresholds re-check held-back items now
    // Re-scan installed CLIs ONLY when CLI paths / local endpoints / local model changed (never for style / theme).
    if (discoveryKey() !== before) {
      disc = null;
      broadcast("discovery", { reason: "settings" });
    } else if (JSON.stringify(store.state.settings.modelPins || {}) !== pinsBefore) {
      // v1.2.28: a Default model pin changed - re-apply the model overlay to the last scan (no CLI is re-spawned)
      if (discRaw && disc) disc = overlaid(discRaw); else disc = null;
      broadcast("discovery", { reason: "model_pins" });
    }
    if (JSON.stringify(store.state.settings.planLabels || {}) !== plansBefore)
      broadcast("providers", { reason: "plan_labels" }); // v1.2.29: tooltips redraw
    return s;
  };
  const applySafetyPatch = (patch) => {
    const safety = store.setSafety(patch);
    applySafety();
    orchestrator.pumpSlots(); // a raised maxParallelWorkers releases queued dispatches immediately
    orchestrator.wakeGuardWaiters();
    return { safety, claude: runners.claudeStatus ? runners.claudeStatus() : null };
  };
  const applyProtocol = async (protocol, reason = "") => {
    if (!PROTOCOLS.includes(protocol)) throw Object.assign(new Error(`protocol must be one of ${PROTOCOLS.join(", ")}`), { status: 400 });
    if (protocol === "end_now") return endNow(reason);
    store.setProtocol(protocol, reason);
    return { protocol: store.getProtocol(), killed: [] };
  };
  const applyContextSettings = ({ autoCompactAt } = {}) => {
    const context = store.setContextSettings({ autoCompactAt });
    broadcast("context", { context });
    return { context };
  };
  const applyMetrics = (enabled) => {
    const snap = metrics.setEnabled(enabled);
    try {
      store.updateSettings({ metricsEnabled: enabled });
    } catch { /* preference not saved; metrics still toggled */ }
    broadcast("metrics", { enabled: metrics.enabled, sample: null });
    return snap;
  };
  const sharedApply = Object.freeze({
    settings: applySettingsPatch, safety: applySafetyPatch, protocol: applyProtocol, context: applyContextSettings, metrics: applyMetrics,
    priority: (patch) => store.setPriority(patch),
    studio: (input) => hive.studio.setConfig(input),
    proofBudget: (input) => {
      const budget = productionGateOf(store).amendProofBudget(input);
      hive.studio?.changed?.(input.projectId);
      return budget;
    },
  });

  // ---- Antigravity Sync END NOW watcher ----
  // While syncAntigravity is ON, the shared cli_swarm_state.json is checked every syncPollMs. If Antigravity sets
  // protocol end_now, queued dispatches are cancelled and every active Desktop worker process tree is killed.
  let syncTimer = null;
  let lastShared = null;
  let syncKilling = false;
  const syncTick = async () => {
    if (!store.syncOn || syncKilling) return;
    const shared = store.sharedProtocol();
    if (shared && shared !== lastShared) broadcast("protocol", { protocol: shared, source: "antigravity" });
    lastShared = shared;
    if (shared !== "end_now") return;
    const active = runners.listRuns ? runners.listRuns().length : 0;
    const queued = orchestrator.workerSlots().queued;
    const busyThreads = orchestrator.busyThreadIds ? orchestrator.busyThreadIds().length : 0;
    if (!active && !queued && !busyThreads && !jobRegistry.activeCount() && !terminal.session?.running && !localImage.running && !localImage.queued) return;
    syncKilling = true; endingNow++;
    try {
      const cancelledQueued = orchestrator.stopAllTurns ? orchestrator.stopAllTurns("antigravity end_now") : orchestrator.cancelQueued("antigravity end_now");
      const imagesStopped = localImage.cancelAll("END NOW"); // v2.8.4 (WRK-25)
      const jobsStopped = jobRegistry.stopAll("end_now"); // v2.6.0: before killAll(), see endNow()
      let killed = [];
      try { killed = await runners.killAll(); } catch { /* best effort */ }
      await Promise.race([Promise.all([jobsStopped, imagesStopped]), new Promise((r) => setTimeout(r, 5000).unref?.())]);
      let terminalStopped = false;
      try { terminalStopped = await terminal.stopAll(); } catch { /* best effort */ }
      broadcast("sync_end_now", { killed, cancelledQueued, terminalStopped, at: Date.now() });
    } finally {
      syncKilling = false;
      endingNow--;
    }
  };
  const updateSyncWatcher = () => {
    if (store.syncOn && !syncTimer) {
      lastShared = null;
      syncTimer = setInterval(() => { syncTick().catch(() => {}); }, syncPollMs);
      syncTimer.unref();
      syncTick().catch(() => {});
    } else if (!store.syncOn && syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  };
  updateSyncWatcher();
  const unsubRuns = runners.onRunsChanged ? runners.onRunsChanged((runs) => broadcast("runs", runs)) : () => {};

  // v1.2.22: drop the discovery cache and push a live "providers" snapshot (Sign-In prompt bar + model cards update now).
  const refreshSignIn = (reason, cli = null) => {
    disc = null;
    broadcast("discovery", { reason, cli });
    providersPayload().then((p) => broadcast("providers", { reason, cli, ...p }), () => { /* discovery not ready: next request retries */ });
  };
  /** A worker / Direct / Queen run failed with a "not signed in" error: hide that CLI's seats until it is signed in. */
  const markAuthFailed = ({ cli } = {}) => {
    if (!SIGNIN_CLIS.includes(cli) || authFailedClis.has(cli)) return;
    authFailedClis.add(cli);
    refreshSignIn("auth_error", cli);
  };

  // ==== Seats for the UI — sign-in state, plans and usage; then voice and storage services ====
  const planPath = (key, fallback) => {
    if (planPaths[key] !== undefined) return planPaths[key] || null;
    if (process.env.NODE_TEST_CONTEXT && homeDir === os.homedir())
      return null; // tests never read the host's real CLI files
    return fallback();
  };
  let planCache = null;
  const providerPlans = (providers) => {
    const keys = {};
    for (const [id, x] of Object.entries(providers || {}))
      if (x?.requiresApiKey && x.configured === true && x.needsApiKey !== true) keys[id] = true;
    const live = telemetry.livePlans(); // v2.10.0: a plan change seen by any background poll relabels the seat at once
    const sig = JSON.stringify([Object.keys(providers || {}), keys, live]);
    if (!planCache || planCache.sig !== sig || Date.now() - planCache.at > 60_000) {
      const detected = detectProviderPlans({
        // CLAUDE_CONFIG_DIR / CODEX_HOME are honoured only for the real home (an injected homeDir stays fully isolated)
        claudeCredsPath: planPath("claudeCredsPath", () => claudeCredentialCandidates(homeDir === os.homedir() ? {} : { env: {}, home: homeDir })),
        codexSessionsDir: planPath("codexSessionsDir", () => telemetryPaths.codexSessions || path.join((homeDir === os.homedir() && process.env.CODEX_HOME) || path.join(homeDir, ".codex"), "sessions")),
        providers, keys, overrides: {}, live,
      });
      planCache = { sig, at: Date.now(), detected };
    }
    const ov = normalizePlanLabels(store.state.settings.planLabels);
    const out = {};
    for (const [id, plan] of Object.entries(planCache.detected))
      out[id] = Object.hasOwn(ov, id) ? { label: ov[id], source: "override", auto: plan.label } : { ...plan, auto: plan.label };
    return out;
  };

  /** force = rescan the CLIs and re-read usage; rescan = the CLIs only (Refresh has just read the usage, one `agy usage` run per click). */
  const providersPayload = async ({ force = false, rescan = false } = {}) => {
    const d = await getDiscovery({ force: force || rescan });
    // v1.2.34: before the first live usage read, answer at once with the cached last-known bars; the live read runs in
    // the background and a "telemetry" broadcast makes the UI re-fetch the fresh numbers.
    const seed = !force && !telemetry.hasLive ? telemetry.peek() : null;
    let t;
    let rs;
    if (seed) {
      t = seed;
      telemetry.ensureFresh({ maxAgeMs: telemetryMaxAgeMs }).then((fresh) => broadcast("telemetry", fresh), () => { /* next request retries */ });
      rs = buildRouterState({
        providers: d.providers, telemetry: seed.providers, priorities: store.state.priorities,
        enabled: store.state.settings.enabled, order: store.state.order, protocol: store.getProtocol(),
        safety: routerSafety(), claudeActive: runners.claudeStatus ? runners.claudeStatus().active : 0,
      });
    } else {
      t = await telemetry.get({ force });
      rs = await getRouterState();
    }
    if (force || rescan) planCache = null;
    const plans = providerPlans(rs.providers);
    return {
      at: Date.now(),
      clis: d.clis,
      local: d.local,
      order: rs.order,
      providers: rs.order.map((id) => ({ ...rs.providers[id], usage: t.providers[id] ? { ...t.providers[id], plan: plans[id] || null } : null, plan: plans[id] || null })),
      telemetry: { pacePerHour: t.pacePerHour, agy: t.agy, live: t.live || null, lastTelemetryAt: telemetry.lastTelemetryAt },
      slashCommands: slashCommandTable(rs.providers),
      modelCatalog: buildModelCatalog(rs.providers), // v1.2.6 grouped CLI -> models picker
      localModel: store.state.settings.localModel || "",
      localModels: rs.order.map((id) => rs.providers[id]).filter((x) => x && x.tier === "local").map((x) => ({
        providerId: x.id, baseUrl: x.baseUrl || null, available: x.available !== false, models: [...(x.models || [])],
        selected: x.model || "", source: x.modelSource || (x.model ? "auto" : "none"), missing: x.modelMissing || null,
      })),
    };
  };

  // v1.2.34 offline voice models live in <dataDir>/models (never in the app folder), run by one hidden worker.
  // v2.4.3 (SET-06): a machine-local custom folder (<dataDir>/machine_local.json, never exported / restored) may point
  // elsewhere; ONE dynamic resolver feeds the model manager and the Sherpa worker's runtime thunk.
  const voiceModelsDir = voiceModelOptions.modelsDir || path.join(dataDir, "models");
  const customModelsDir = () => (typeof machineLocal.modelsDir === "string" && machineLocal.modelsDir ? machineLocal.modelsDir : null);
  const resolveModelsDir = () => customModelsDir() || voiceModelsDir;
  const modelsFolderStatus = () => modelsDirStatus({ customDir: customModelsDir(), defaultDir: voiceModelsDir });
  const sherpa = sherpaHost || createSherpaHost({ runtimeDir: () => path.join(resolveModelsDir(), "runtime") });
  const voiceModels = createModelManager({
    ...voiceModelOptions, modelsDir: () => resolveModelsDir(), dirStatus: modelsFolderStatus,
    emit: (models) => broadcast("voiceModels", { models }),
    beforeRemove: () => sherpa.stop(), // Windows keeps loaded DLLs / model files locked
  });
  const voice = createVoiceService({
    store, keystore, orchestrator, endNow, emit: broadcast, models: voiceModels, sherpa, ...(edgeSynth ? { edgeSynth } : {}),
    getUsage: async () => (await providersPayload()).providers.map((p) => ({ id: p.id, weeklyPct: p.usage?.weeklyPct ?? null, fiveHPct: p.usage?.fiveHPct ?? null })),
    getHardware: () => hardwareSnapshot(),
    onSecretsChanged: async (name) => {
      await refreshSecrets(); // v1.2.26 audit: both stored keys feed the worker-output scrubber
      if (name === "anthropicApiKey") broadcast("safety", store.getSafety());
      disc = null; broadcast("discovery", { reason: "keys" }); // v1.2.21: a saved / cleared key can show or hide BYOK harnesses
    },
    ...(voiceFetch ? { fetchImpl: voiceFetch } : {}),
  });

  // v2.4.3 (SET-06): serialized models-folder switch. 409 while a download / extraction / Sherpa call runs; the Sherpa
  // worker stops first (Windows DLL locks); machine_local.json is committed before the old copies are removed.
  let modelsDirSwitching = false;
  const mdErr = (msg, status = 409) => Object.assign(new Error(msg), { status });
  async function setModelsDir(body = {}) {
    if (modelsDirSwitching) throw mdErr("A models folder change is already running");
    if (voiceModels.busy() || voice.sherpaBusy()) throw mdErr("Wait for the running voice model download or offline voice call to finish, then try again");
    modelsDirSwitching = true;
    try {
      const reset = body?.reset === true || body?.path === null;
      const target = reset ? voiceModelsDir : validateModelsDirPath(body?.path, { dataDir, installDir: ROOT, winDir: process.env.WINDIR || process.env.SystemRoot || null });
      const from = modelsFolderStatus();
      await sherpa.stop();
      if (voiceModels.busy() || voice.sherpaBusy()) throw mdErr("Wait for the running voice model download or offline voice call to finish, then try again");
      const migrate = body?.migrate !== false && (from.state === "ok" || from.state === "default");
      const r = await switchModelsDir({ fromDir: from.dir, toDir: target, migrate, commit: async () => {
        machineLocal = writeMachineLocal(dataDir, { modelsDir: reset ? null : target });
      } });
      broadcast("voiceModels", { models: voiceModels.status() });
      return { ...r, ...voice.modelStatus() };
    } finally { modelsDirSwitching = false; }
  }

  // v2.4.3 (DAT-09 / DAT-10): built-in AppData self-cleaning. Skips its weekly pass while bees, chat import, a backup
  // export / restore (the shared hygieneLock) or an update run; never runs on shutdown.
  let manualChatImports = 0;
  let autoImportSettled = false;
  chatImportDone.then(() => { autoImportSettled = true; }, () => { autoImportSettled = true; });
  const hygiene = createStorageHygiene({
    dataDir, store, currentVersion: PKG.version, emit: broadcast,
    isBusy: () => hygieneLock.busy || !autoImportSettled || manualChatImports > 0 || (store.state.workers || []).some((w) => ["working", "queued", "starting"].includes(w?.status)) || Boolean(updateInstaller.busy?.()),
    getModelsDirStatus: () => modelsFolderStatus(),
    getActiveModelIds: () => voiceModels.activeIds(),
    getStagedUpdateDir: () => updateInstaller.staged?.()?.stageDir || null,
  });

  const projectCwd = (url) => {
    const pid = url.searchParams.get("projectId") || store.state.activeProjectId;
    const proj = pid ? store.getProject(pid) : null;
    return proj ? proj.path : null;
  };

  const uiMemory = createUiMemory(dataDir); // v1.2.34 Full State Memory (hmd_* interface state, survives a port change)

  // ==== Files, links and git — what may be opened, read, compared and undone ====
  // ---- v1.2.2 smart chat links: open in browser / Explorer / default app (argv only, never a shell)
  // launchDesktop (subprocess.mjs) only starts explorer.exe / rundll32.exe / open / xdg-open, never a shell.
  const launchOpen = openLocal || ((cmd) => new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT) return resolve({ ok: false, error: "desktop launch disabled under tests" });
    try {
      launchDesktop(cmd.file, cmd.args, { verbatim: cmd.verbatim }, (err) => {
        // explorer.exe exits with code 1 even on success: only a missing launcher is an error.
        resolve(err && (err.code === "ENOENT" || err.code === "EACCES") ? { ok: false, error: `could not start ${cmd.file}` } : { ok: true });
      });
    } catch (e) { resolve({ ok: false, error: String(e?.message || e) }); }
  }));
  const linkBaseDir = (projectId) => {
    const pr = typeof projectId === "string" && projectId ? store.getProject(projectId) : null;
    if (projectId && !pr) throw Object.assign(new Error("unknown project"), { status: 404 });
    return (pr || (store.state.activeProjectId ? store.getProject(store.state.activeProjectId) : null))?.path || null;
  };
  const resolveLink = (raw, projectId) => resolveLocalPath(raw, { baseDir: linkBaseDir(projectId), attachmentsDir: path.join(dataDir, "attachments") });
  // v1.2.7 visualizations: allowed folders (CLI viz folders + the user's own project folders & extraFolders) and per-file viz tokens
  // v1.2.26 audit: extra folders are re-checked on use (a credential folder / the dataDir persisted by an older build is ignored)
  const safeExtraFolders = (pr) => (Array.isArray(pr?.extraFolders) ? pr.extraFolders : []).filter((f) => typeof f === "string" && f && !sensitiveFolderReason(f, { dataDir, extra: true }));
  const allowedReadableRoots = () => store.state.projects.flatMap((pr) => [pr?.path, ...safeExtraFolders(pr)]).filter(Boolean);
  const worktreesDir = path.join(dataDir, "worktrees"); // v2.8.1: the bees' own worktrees can be previewed (read-only)
  const containReadable = (abs) => assertContainedReadableFile(abs, {
    allowedRoots: allowedReadableRoots(),
    attachmentsDir: path.join(dataDir, "attachments"),
    worktreesDir,
    sensitiveCheck: (x) => Boolean(sensitiveFolderReason(x, { dataDir, home: homeDir })),
  });
  const allowedVizRoots = () => vizRoots({ homeDir, projectPaths: store.state.projects.flatMap((pr) => [pr?.path, ...safeExtraFolders(pr)]).filter(Boolean) });
  // v2.4 Wave C2: per-plugin sandbox frame token (HMAC of the access token + plugin id; the iframe never sees the real token)
  const pluginFrameToken = (id) => (token ? crypto.createHmac("sha256", token).update(`plugin-frame:${String(id ?? "")}`).digest("hex").slice(0, 40) : "");
  const vizToken = (vp) => (token ? crypto.createHmac("sha256", token).update(`viz:${String(vp ?? "")}`).digest("hex").slice(0, 40) : "");
  const runOpen = async (res, cmd, extra) => {
    const r = await launchOpen(cmd);
    if (r && r.ok === false) return send(res, 500, { error: r.error || "could not open" });
    return send(res, 200, { ok: true, ...extra });
  };

  // ---- v1.2.5 Wave 3 git helpers (worktrees / checkpoints / diff modes / commit / push / PR)
  const httpErr = (msg, status = 400) => Object.assign(new Error(msg), { status });
  const sendGitError = (res, e) => send(res, e.status || 400, {
    error: String(e?.message || e),
    ...(Array.isArray(e?.conflicts) ? { conflicts: e.conflicts } : {}),
    ...(Array.isArray(e?.dirty) ? { dirty: e.dirty } : {}),
  });
  const needConfirm = (body) => { if (body?.confirm !== true) throw httpErr("explicit confirmation required ({ confirm: true })", 428); };
  const projectFolder = (pr) => {
    if (!pr) throw httpErr("unknown project", 404);
    if (!pr.path || !fs.existsSync(pr.path)) throw httpErr("project folder not found", 404);
    return pr.path;
  };
  const latestCheckpoint = (projectId, threadId = null) => {
    const threads = threadId ? [store.getThread(threadId)].filter(Boolean) : store.state.threads.filter((t) => t.projectId === projectId);
    let best = null;
    let bestThread = null;
    for (const t of threads) for (const c of t.checkpoints || []) if (!best || (c.at || 0) > (best.at || 0)) {
      best = c;
      bestThread = t;
    }
    return best ? { cp: best, thread: bestThread } : null;
  };
  const ghCheck = ghAvailable || (() => gitOps.ghAvailable());

  async function gitRoutes(req, res, url, m, pr, kind, rest) {
    const dir = projectFolder(pr);
    let r;
    if (kind === "worktrees") {
      if (m === "GET" && rest === "") {
        const l = await worktrees.list(dir);
        const workers = store.state.workers || [];
        return send(res, 200, { projectId: pr.id, noGit: Boolean(l.noGit), worktrees: l.worktrees.map((w) => {
          const wk = workers.find((x) => x.id === w.workerId) || null;
          return { ...w, worker: wk ? { id: wk.id, status: wk.status, task: wk.task || "", providerId: wk.providerId || null, threadId: wk.threadId || null } : null };
        }) });
      }
      if (!(r = /^([\w-]+)(?:\/(diff|merge))?$/.exec(rest)) || !isWorkerId(r[1])) throw httpErr("not found", 404);
      const wid = r[1];
      if (m === "GET" && r[2] === "diff") return send(res, 200, await worktrees.diff(dir, wid));
      // v1.2.5: never merge or discard a worktree while its bee is still writing to it
      const busy = () => orchestrator.activeWorkers?.has(wid) || (store.state.workers || []).some((x) => x.id === wid && x.status === "working");
      if ((m === "POST" && r[2] === "merge") || (m === "DELETE" && !r[2])) {
        if (busy())
          throw httpErr("this bee is still working in that worktree — wait for it to finish (or stop it) before merging or discarding", 409);
        if (worktrees.isHeld(wid))
          throw httpErr("this branch belongs to an open Studio job. Merge, keep or stop it in the Studio tab", 409); // v2.6.0
      }
      if (m === "POST" && r[2] === "merge") {
        const body = await readBody(req, 16 * 1024);
        needConfirm(body);
        const out = await worktrees.merge(dir, wid, { message: typeof body.message === "string" ? body.message : "", removeAfter: body.keepWorktree !== true, ownFiles: productionGateOf(store).ownFiles(pr.id, dir) });
        if (out.merged && store.getWorker?.(wid)) {
          try {
            store.upsertWorker({ id: wid, worktreeMergedAt: Date.now(), ...(out.cleanedUp ? { worktreeRemovedAt: Date.now() } : {}) });
          } catch { /* record optional */ }
        }
        broadcast("worktrees", { projectId: pr.id, workerId: wid, merged: out.merged, cleanedUp: Boolean(out.cleanedUp) });
        return send(res, 200, out);
      }
      if (m === "DELETE" && !r[2]) {
        if (url.searchParams.get("confirm") !== "1") throw httpErr("explicit confirmation required (?confirm=1)", 428);
        const out = await worktrees.remove(dir, wid);
        if (store.getWorker?.(wid)) {
          try { store.upsertWorker({ id: wid, worktreeRemovedAt: Date.now() }); } catch { /* record optional */ }
        }
        broadcast("worktrees", { projectId: pr.id, workerId: wid, removed: true });
        return send(res, 200, out);
      }
      throw httpErr("not found", 404);
    }
    if (kind === "diff" && m === "GET" && rest === "") {
      const mode = url.searchParams.get("mode") || "uncommitted";
      const root = await repoRoot(dir);
      if (!root) return send(res, 200, { mode, noGit: true, diff: "", files: [] });
      if (mode === "uncommitted") {
        return send(res, 200, { mode, ...(await uncommittedDiff(root, { staged: url.searchParams.get("staged") === "1", file: url.searchParams.get("path") || null })) });
      }
      if (mode === "turn") {
        const tid = url.searchParams.get("threadId") || null;
        const hit = latestCheckpoint(pr.id, tid);
        if (!hit) return send(res, 200, { mode, diff: "", files: [], checkpoint: null });
        return send(res, 200, { mode, threadId: hit.thread.id, checkpoint: hit.cp, files: hit.cp.files || [], ...(await diffTrees(hit.cp.root, hit.cp.beforeTree, hit.cp.afterTree)) });
      }
      if (mode === "branch") {
        const base = await resolveBaseBranch(root, url.searchParams.get("base") || "");
        if (!base)
          return send(res, 200, { mode, base: null, diff: "", files: [], error: "no base branch (main / master) found" });
        const branch = await gitOps.currentBranch(root);
        return send(res, 200, { mode, base, branch, ...(await branchDiff(root, base)) });
      }
      throw httpErr("mode must be uncommitted, turn or branch");
    }
    if (kind === "git") {
      if (m === "GET" && rest === "info") return send(res, 200, await gitOps.gitInfo(dir));
      if (m === "GET" && rest === "pr-draft") {
        const d = await gitOps.draftPr(dir, { base: url.searchParams.get("base") || "" });
        return send(res, 200, { branch: d.branch, base: d.base, title: d.title, body: d.body, commits: d.commits.length });
      }
      if (m === "POST" && rest === "draft-message") {
        await readBody(req, 1024);
        return send(res, 200, await gitOps.draftFromRepo(dir));
      }
      if (m === "POST" && rest === "stage") {
        const body = await readBody(req, 64 * 1024);
        const out = await gitOps.stageFiles(dir, { paths: body.paths });
        broadcast("git", { projectId: pr.id, action: "stage", paths: out.staged });
        return send(res, 200, out);
      }
      if (m === "POST" && rest === "unstage") {
        const body = await readBody(req, 64 * 1024);
        const out = await gitOps.unstageFiles(dir, { paths: body.paths });
        broadcast("git", { projectId: pr.id, action: "unstage", paths: out.unstaged });
        return send(res, 200, out);
      }
      if (m === "POST" && rest === "revert") {
        const body = await readBody(req, 64 * 1024);
        needConfirm(body);
        const out = await gitOps.revertFiles(dir, { paths: body.paths });
        broadcast("git", { projectId: pr.id, action: "revert", paths: out.reverted });
        return send(res, 200, out);
      }
      if (m === "POST" && rest === "commit") {
        const body = await readBody(req, 64 * 1024);
        needConfirm(body);
        const out = await gitOps.commit(dir, { message: body.message, stageAll: body.stageAll === true, paths: Array.isArray(body.paths) ? body.paths : null });
        broadcast("git", { projectId: pr.id, action: "commit", commit: out.commit });
        return send(res, 200, out);
      }
      if (m === "POST" && rest === "push") {
        const body = await readBody(req, 4 * 1024);
        needConfirm(body);
        if (body.force !== undefined) throw httpErr("force push is never allowed", 403);
        const out = await gitOps.push(dir, { remote: body.remote === undefined ? "origin" : body.remote });
        broadcast("git", { projectId: pr.id, action: "push", branch: out.branch });
        return send(res, 200, out);
      }
      if (m === "POST" && rest === "pr") {
        const body = await readBody(req, 128 * 1024);
        needConfirm(body);
        const out = await gitOps.openPr(dir, { base: typeof body.base === "string" ? body.base : "", title: body.title, body: body.body, draft: body.draft === true }, { hasGh: ghCheck });
        if (out.via === "compare" && out.url) {
          const opened = await launchOpen(openCommand("external", validateWebUrl(out.url)));
          out.opened = !(opened && opened.ok === false);
        }
        return send(res, 200, out);
      }
    }
    throw httpErr("not found", 404);
  }

  const undoInFlight = new Set(); // v1.2.26 audit R3: threads with an Undo (checkpoint revert) in progress
  async function revertCheckpoint(threadId, cid, { allowBusy = false } = {}) {
    const th = store.getThread(threadId);
    if (!th) throw httpErr("unknown thread", 404);
    const targetId = (!cid || cid === "latest")
      ? ([...(th.checkpoints || [])].reverse().find((c) => c && !c.revertedAt)?.checkpointId || null)
      : cid;
    const cp = targetId ? findCheckpoint(th, targetId) : null;
    // v2.6.0: a whole-turn Undo would also put back files other people edited meanwhile, so Checkpointed projects never get it
    if ([cp?.projectId, th.projectId].some((id) => id && hive.studio.isInPlace(store.getProject(id)))) throw httpErr("One-click Undo is off in a Checkpointed project, because it could also put back files you edited yourself. Open the bee in the Bees panel, click \"Review changed files\" and pick what to put back.", 409);
    if (!cp) throw httpErr("unknown checkpoint", 404);
    const root = await repoRoot(cp.root);
    if (!root || path.resolve(root).toLowerCase() !== path.resolve(cp.root).toLowerCase())
      throw httpErr("the checkpoint's git repository is no longer available", 409);
    if (!allowBusy && orchestrator.isThreadBusy(threadId)) throw httpErr("Queen Bee is still working on this thread — wait for the turn to finish before undoing", 409);
    if (undoInFlight.has(threadId)) throw httpErr("an Undo is already running for this thread", 409);
    undoInFlight.add(threadId);
    try {
      const safety = await snapshotTree(root);
      if (!safety.ok) throw httpErr(`could not snapshot the current state: ${safety.error}`, 500);
      if (!allowBusy && orchestrator.isThreadBusy(threadId))
        throw httpErr("Queen Bee is still working on this thread — wait for the turn to finish before undoing", 409);
      const retryPaths = cp.partialRevertAt && Array.isArray(cp.failedFiles) && cp.failedFiles.length
        ? cp.failedFiles.map((f) => (typeof f === "string" ? f : f?.path)).filter(Boolean)
        : null;
      const out = await restoreFiles(root, cp.beforeTree, cp.afterTree, retryPaths?.length ? { onlyPaths: retryPaths } : {});
      const after = await snapshotTree(root);
      let undo = null;
      if (after.ok && after.tree !== safety.tree) {
        const files = await changedFiles(root, safety.tree, after.tree);
        undo = { checkpointId: newCheckpointId(), kind: "undo", undoOf: cp.checkpointId, turnIndex: cp.turnIndex ?? null, msgId: null, projectId: cp.projectId || null, root, beforeTree: safety.tree, afterTree: after.tree, at: Date.now(), filesChanged: files.length, files: files.slice(0, 200) };
        pushCheckpoint(store, threadId, undo);
        const undoNames = [...(out.restored || []), ...(out.removed || [])].map((x) => (typeof x === "string" ? x : x?.path)).filter(Boolean);
        const undoList = undoNames.length ? ` [${undoNames.slice(0, 8).join(", ")}${undoNames.length > 8 ? ` (+${undoNames.length - 8} more)` : ""}]` : "";
        const msg = store.addMessage(threadId, { role: "system", text: `↩ Undid this turn's file changes: ${out.restored.length} restored, ${out.removed.length} removed${undoList}${out.skipped?.length ? `, ${out.skipped.length} skipped (folder links outside the project)` : ""}${out.failed?.length ? `, ${out.failed.length} could not be restored (in use or locked?)` : ""}. (Undo again to bring them back.)`, meta: { checkpoint: { id: undo.checkpointId, filesChanged: undo.filesChanged, undo: true } } });
        patchCheckpoint(store, threadId, undo.checkpointId, { msgId: msg.id });
      }
      if (out.partial) {
        // v2.2.1: partial undo leaves failed files retryable instead of marking the checkpoint fully reverted.
        patchCheckpoint(store, threadId, cp.checkpointId, { partialRevertAt: Date.now(), failedFiles: out.failed || [], undoCheckpointId: undo?.checkpointId || null });
      } else {
        patchCheckpoint(store, threadId, cp.checkpointId, { revertedAt: Date.now(), partialRevertAt: null, failedFiles: [], undoCheckpointId: undo?.checkpointId || null });
      }
      broadcast("checkpoint", { threadId, checkpointId: cp.checkpointId, reverted: !out.partial, partial: Boolean(out.partial) });
      return { ok: !out.partial, threadId, checkpointId: cp.checkpointId, safetyTree: safety.tree, undoCheckpoint: undo, ...out };
    } finally { undoInFlight.delete(threadId); }
  }
  async function checkpointRoutes(req, res, m, threadId, cid, action) {
    const th = store.getThread(threadId);
    if (!th) throw httpErr("unknown thread", 404);
    if (!cid) {
      if (m !== "GET") throw httpErr("not found", 404);
      return send(res, 200, { threadId, checkpoints: [...(th.checkpoints || [])].reverse() });
    }
    const cp = findCheckpoint(th, cid);
    if (!cp) throw httpErr("unknown checkpoint", 404);
    const root = await repoRoot(cp.root);
    if (!root || path.resolve(root).toLowerCase() !== path.resolve(cp.root).toLowerCase())
      throw httpErr("the checkpoint's git repository is no longer available", 409);
    if (m === "GET" && (action === "diff" || action === null)) {
      return send(res, 200, { threadId, checkpoint: cp, files: cp.files || [], ...(await diffTrees(root, cp.beforeTree, cp.afterTree)) });
    }
    if (m === "POST" && action === "revert") {
      const body = await readBody(req, 4 * 1024);
      needConfirm(body);
      return send(res, 200, await revertCheckpoint(threadId, cid, { allowBusy: false }));
    }
    throw httpErr("not found", 404);
  }

  // ==== Browser, Plan panel and Start Work ====
  let boundPort = port;
  // ---- v2.3 (BRW-03) ONE browser engine: the user's native, signed-in WebView2 Browser in the main window. Agent browsing
  // and bee actions go to it over the SSE bridge (server/agent_browser.mjs); there is no hidden Chrome and no fallback.
  const { autoBrowse = true, requestTimeoutMs: abRequestMs, approvalTimeoutMs: abApprovalMs } = browserOptions || {};
  const browserStore = createBrowserStore({ dataDir });
  const passwordVault = createPasswordVault({ dataDir });
  // v1.3.16: one-time unified browser data import selected on the installer's "Import Browser Data" page (non-blocking)
  let browserImportTimer = null;
  if (installerPreset?.status === "applied" && installerPreset.browserImport?.browsers?.length) {
    const bimp = installerPreset.browserImport;
    browserImportTimer = setTimeout(() => {
      browserImportTimer = null;
      try {
        importFromBrowsers(browserStore, {
          browsers: bimp.browsers,
          bookmarks: bimp.bookmarks !== false,
          history: bimp.history !== false,
        });
      } catch { /* best effort, user can re-run anytime in Options */ }
    }, 0);
    browserImportTimer.unref?.();
  }
  const saveBrowserShot = (shot) => {
    const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(shot?.dataUrl || ""));
    if (!m) throw httpErr("screenshot failed", 502);
    const file = `brw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${m[1] === "jpeg" ? "jpg" : "png"}`;
    fs.mkdirSync(path.join(dataDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "attachments", file), Buffer.from(m[2], "base64"));
    return { file, url: `/api/attachments/${file}`, path: path.join(dataDir, "attachments", file) };
  };
  const agentBrowser = createAgentBrowser({
    send: sendToNativeHosts, broadcast, hostConnected: () => nativeHosts.size > 0, blockedPort: () => boundPort,
    saveShot: (dataUrl) => saveBrowserShot({ dataUrl }),
    // v2.4.4 (BRW-04): remembered origin / download approvals live in settings.browserApprovals (DAT-06 one kv row)
    getApprovalPolicy: () => store.getBrowserApprovals(), saveApprovalPolicy: (next) => store.setBrowserApprovals(next),
    ...(abRequestMs ? { requestTimeoutMs: abRequestMs } : {}), ...(abApprovalMs ? { approvalTimeoutMs: abApprovalMs } : {}),
  });
  // v2.3 (BRW-04): every CLI bee gets a per-run scoped browser token + the zero-dep CLI path (never the access token)
  const agentBrowserCli = path.join(HERE, "agent_browser_cli.mjs");
  runners.configureAgentBrowser?.({
    mint: ({ scope, label, tabKey = null }) => {
      const t = agentBrowser.mintToken({ scope, threadId: /^thread:/.test(String(scope || "")) ? String(scope).slice(7) : null, label, tabKey });
      return { env: { HIVEMIND_BROWSER_TOKEN: t.token, HIVEMIND_BROWSER_URL: `http://127.0.0.1:${boundPort}/api/agent-browser`, HIVEMIND_BROWSER_CLI: agentBrowserCli, HIVEMIND_BROWSER_NODE: process.execPath }, revoke: t.revoke };
    },
  });
  // v2.8.4 (WRK-25): the same for the generator on this PC, only while it is ready; the CLI's port is known at this point
  const localImageCli = path.join(HERE, "local_image_cli.mjs");
  runners.configureLocalImage?.({
    mint: ({ workerId }) => {
      if (!localImage.status().ready) return null;
      const t = localImage.mintToken({ workerId });
      return { env: { HIVEMIND_IMAGE_TOKEN: t.token, HIVEMIND_IMAGE_URL: `http://127.0.0.1:${boundPort}${LOCAL_IMAGE_ROUTE}`, HIVEMIND_IMAGE_CLI: localImageCli, HIVEMIND_IMAGE_NODE: process.execPath }, revoke: t.revoke };
    },
  });
  /**
   * Agent browsing ("open <url>" in chat): the page opens in a background tab of the user's real signed-in native Browser
   * and the active model gets its text snapshot (+ a screenshot when the page could paint). No host = an honest error.
   */
  const browseForAgent = async (rawUrl, threadId) => {
    let url = String(rawUrl || "");
    try {
      url = validateBrowserUrl(url, { blockedPort: boundPort });
      const snap = await agentBrowser.openAndSnapshot(url, { threadId });
      let attachment = null;
      if (typeof snap.screenshot === "string" && snap.screenshot.startsWith("data:image/")) {
        try {
          const saved = saveBrowserShot({ dataUrl: snap.screenshot });
          attachment = { name: path.basename(saved.path), url: saved.url, path: saved.path };
        } catch { /* the text snapshot alone still helps */ }
      }
      const finalUrl = String(snap.url || url);
      broadcast("browser_opened", { url: finalUrl, title: String(snap.title || ""), threadId, tabId: snap.tabId || null, screenshot: attachment?.url || null });
      return { url: finalUrl, title: String(snap.title || ""), block: buildBrowserPromptBlock({ ...snap, url: finalUrl, screenshotPath: attachment?.path || null }), attachment };
    } catch (e) {
      return { url, block: buildBrowserPromptBlock({ url, error: String(e?.message || e) }), attachment: null };
    }
  };
  const allowedHosts = () => new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);

  const plannedTarget = (pid) => {
    const id = pid || store.state.activeProjectId;
    const proj = id ? store.getProject(id) : null;
    if (!proj) return null;
    // v1.2.26 audit: re-validate on every use so a plannedPath / extraFolders entry persisted by an older build (any
    // existing file, a credential folder, the dataDir) can never be read or overwritten through the Plan panel.
    const extras = safeExtraFolders(proj);
    let filePath = null;
    if (proj.plannedPath) {
      try {
        filePath = store.normalizePlannedPath(proj.plannedPath, [proj.path, ...extras]);
      } catch {
        filePath = null;
      }
    }
    if (!filePath && proj.path && fs.existsSync(path.join(proj.path, "planned.md")))
      filePath = path.join(proj.path, "planned.md");
    if (!filePath) {
      for (const f of extras) if (fs.existsSync(path.join(f, "planned.md"))) {
        filePath = path.join(f, "planned.md");
        break;
      }
    }
    if (!filePath && proj.path) filePath = path.join(proj.path, "planned.md");
    return filePath ? { proj, filePath } : null;
  };
  /** v2.4 Wave C2 Share Active Plan: the project's planned.md text (bounded) + its name — never the folder path. */
  const readPlannedText = (pid) => {
    const target = plannedTarget(pid);
    if (!target) return null;
    let text = "";
    try { text = fs.readFileSync(target.filePath, "utf8"); } catch { return null; }
    return { projectId: target.proj.id, projectName: String(target.proj.name || "Project"), text: text.slice(0, 32 * 1024) };
  };
  const plannedPayload = (target, overrideText = null) => {
    if (!target) return { exists: false, projectId: null, projectName: null, waves: [], current: null, raw: "" };
    let text = overrideText;
    let exists = overrideText != null;
    if (text == null) {
      try {
        text = fs.readFileSync(target.filePath, "utf8");
        exists = true;
      }
      catch {
        text = "";
        exists = false;
      }
    }
    const waves = parsePlannedDetailed(text);
    const cur = waves.find((w) => w.done < w.total) || waves[waves.length - 1] || null;
    const current = cur ? { title: cur.title, done: cur.done, total: cur.total } : null;
    return { exists, projectId: target.proj.id, projectName: target.proj.name, waves, current, raw: text, planRun: store.getPlanRun(target.proj.id) };
  };
  // v2.3 WRK-12: the whole-plan Start Work controller re-reads planned.md through the same validated target
  orchestrator.readPlanned = (pid) => {
    const t = plannedTarget(pid);
    return t ? plannedPayload(t) : null;
  };
  /**
   * v2.3 WRK-12: the ONE server entry point for whole-plan Start Work (Start button + Start Work timer). resumeProtocol:
   * Start out of Wind Down / End Now returns to Normal first (the old Start-while-paused behaviour).
   */
  const startPlanRun = ({ projectId = null, threadId = null, resumeProtocol = false, source = "button" } = {}) => {
    const proto = store.getProtocol();
    if (resumeProtocol && (proto === "wind_down" || proto === "end_now")) store.setProtocol("normal", "Start Work");
    const r = orchestrator.startPlanRun({ projectId, threadId, source });
    return r;
  };

  // ---- v1.2.29 Start Work / Stop Work timers ----
  // Both actions reuse the exact same paths as the UI: Stop/END NOW = endNow() (turns stopped, queues held, every
  // worker process tree killed), Stop/Wind Down = setProtocol("wind_down"), Start = setProtocol + startPlanRun() (the
  // Start button's whole-plan Start Work entry point; END NOW-held queues drained first).
  const ACTIVE_BEE = ["working", "queued", "starting"];
  const timerLabel = (t) => hhmmOf(Number.isFinite(t?.scheduledFor) ? t.scheduledFor : Date.now());
  const PROTO_NAME = { full_tilt: "Full Tilt", normal: "Normal", wind_down: "Wind Down", end_now: "End Now" };
  const fireStopTimer = async (t) => {
    const label = timerLabel(t);
    if (t.mode === "wind_down") {
      // never loosen a stricter stop: END NOW already active stays END NOW
      const already = store.getProtocol() === "end_now";
      if (!already) store.setProtocol("wind_down", `Stop timer (${label})`);
      const message = already ? `Stop timer fired (${label}) — End Now is already active, kept it` : `Stop timer fired (${label}) — Wind Down: active bees finish, nothing new starts`;
      broadcast("work_timer_fired", { kind: "stop", mode: "wind_down", label, message });
      return { ok: true, message };
    }
    const r = await endNow(`Stop timer (${label})`);
    // every bee still marked active is stopped (its process tree was just killed)
    const now = Date.now();
    let bees = 0;
    for (const w of [...store.state.workers]) {
      if (!w || !ACTIVE_BEE.includes(w.status)) continue;
      try {
        store.upsertWorker({ id: w.id, status: "stopped", error: `Stop timer (${label}): END NOW`, endedAt: now });
        bees++;
      } catch { /* best effort */ }
    }
    const killed = (r.killed || []).length;
    const message = `Stop timer fired (${label}) — all work stopped (${bees} bee${bees === 1 ? "" : "s"} stopped · ${killed} process tree${killed === 1 ? "" : "s"} killed)`;
    broadcast("work_timer_fired", { kind: "stop", mode: "end_now", label, killed, bees, message });
    return { ok: !r.killError, message, killed, bees };
  };
  const fireStartTimer = async (t) => {
    const label = timerLabel(t);
    store.setProtocol(t.protocol, `Start timer (${label})`);
    const parts = [`switched to ${PROTO_NAME[t.protocol] || t.protocol}`];
    let resumed = [];
    try {
      resumed = orchestrator.releaseProtocolHolds ? orchestrator.releaseProtocolHolds() : [];
    } catch {
      resumed = [];
    }
    if (resumed.length) parts.push(`${resumed.length} queued message${resumed.length === 1 ? "" : "s"} resumed`);
    try { await orchestrator.resumeQuotaPaused?.(); } catch { /* best effort */ }
    // v2.3 WRK-12: whole-plan Start Work for the chosen (else active) project, through the SAME entry point as the Start button
    let wave = null;
    let threadId = null;
    const savedThread = t.threadId ? store.getThread(t.threadId) : null;
    const proj = (t.projectId && store.getProject(t.projectId)) || (savedThread?.projectId && store.getProject(savedThread.projectId))
      || (store.state.activeProjectId ? store.getProject(store.state.activeProjectId) : null);
    const run = proj ? startPlanRun({ projectId: proj.id, threadId: savedThread?.id || null, source: "timer" }) : { ok: false, reason: "no_project" };
    if (run.ok) {
      wave = run.wave;
      threadId = run.threadId;
      parts.push(run.waiting ? `whole plan armed — waiting on the ${run.waiting} card in the open thread`
        : run.armed ? `whole plan armed — “${run.wave}” follows the current turn`
          : `running every open planned.md wave, starting with “${run.wave}”${run.queued ? " (queued)" : ""}`);
    } else if (!resumed.length)
      parts.push(run.reason === "no_open_wave" ? "no open planned.md wave" : run.message || "no open planned.md wave");
    const message = `Start timer fired (${label}) — ${parts.join(" · ")}`;
    broadcast("work_timer_fired", { kind: "start", protocol: t.protocol, label, wave: wave || null, threadId, resumed: resumed.length, message });
    return { ok: true, message, wave: wave || null, threadId };
  };
  const workTimerStore = {
    getWorkTimers: () => store.getWorkTimers(),
    setWorkTimers: (next) => store.setWorkTimers(next),
  };
  const workTimers = workTimerOptions === false ? null : createWorkTimerEngine({
    store: workTimerStore, fireStart: fireStartTimer, fireStop: fireStopTimer, emit: broadcast, ...workTimerOptions,
  });
  const workTimerClock = () => (workTimerOptions && typeof workTimerOptions.clock === "function" ? workTimerOptions.clock() : Date.now());

  // lazy: no module loads until the first /api/v2/* call. v2.3: claims / notes are the orchestrator's LIVE registry + board.
  // v2.4 Wave C1: the orchestrator + scheduler back real workflow runs / schedules and the Remote Companion handlers.
  // v2.5.0: the CLI & Model Updates adapter (Settings › CLI & Model Updates; GET/POST /api/v2/cli-updates/*)
  const modelUpdates = {
    status: async () => {
      const d = await getDiscovery();
      const seats = {};
      const c = loadOverlayCache(dataDir);
      // v2.5.0 (#23): honest per-seat evidence (live | catalog | cached | unavailable), never "Live verified" for a pin
      // the live listing does not contain
      const versions = cliVersionsOf(discRaw || d);
      for (const [id, p] of Object.entries(d?.providers || {}))
        if (p?.modelResolution)
          seats[id] = { model: p.model, label: p.label, source: p.modelSource, ...p.modelResolution, seatLabel: p.label || id, cli: seatToCli(id), evidence: seatModelEvidence({ seat: id, model: p.model, resolution: p.modelResolution, overlay: modelOverlay, cliVersions: versions }) };
      return {
        catalogVersion: modelOverlay.catalogVersion || null,
        remote: c.remote ? { fetchedAt: c.remote.fetchedAt, catalogVersion: c.remote.catalog?.catalogVersion || null } : null,
        evidence: { agy: c.agy ? { checkedAt: c.agy.checkedAt, models: c.agy.models.length } : null, codex: c.codex ? { checkedAt: c.codex.readAt, models: c.codex.models.length } : null },
        seats, pins: { ...(store.state.settings.modelPins || {}) }, cacheWrite: lastModelCacheWrite, refreshing: modelRefresh.running, suppressed: [...suppressedModels],
      };
    },
    refresh: (scope) => modelRefresh.request(scope),
    // the ONLY non-Settings writer of a pin: an explicit user click on "Opus 5.6 available" for that pinned seat
    upgradePin: async (seat, modelId) => {
      if (!Object.hasOwn(store.state.settings.modelPins || {}, seat))
        return { ok: false, error: "that seat is not pinned (it already follows the latest model)" };
      const d = await getDiscovery();
      // v2.5.0 (#13): re-read the LATEST pins after the await (a Settings save may have landed meanwhile) and validate
      // against the real resolver evidence (installed CLI versions + live `agy models` / Codex cache listings)
      const pins = { ...(store.state.settings.modelPins || {}) };
      if (!Object.hasOwn(pins, seat))
        return { ok: false, error: "that seat is not pinned (it already follows the latest model)" };
      if (!isFamilyUpgrade(modelOverlay, seat, pins[seat], modelId, { cliVersions: cliVersionsOf(discRaw || d), suppressed: [...suppressedModels] }))
        return { ok: false, error: "not a newer model of the pinned family that the installed CLI can run" };
      store.updateSettings({ modelPins: { ...pins, [seat]: modelId } });
      if (discRaw && disc) disc = overlaid(discRaw); else disc = null;
      broadcast("discovery", { reason: "model_pins" });
      return { ok: true, seat, modelId, pins: { ...store.state.settings.modelPins } };
    },
    // a CLI binary changed: re-scan versions and reconcile the live model evidence (local only, no network)
    onCliUpdated: () => {
      disc = null;
      broadcast("discovery", { reason: "cli_updated" });
      modelRefresh.request({ local: true }).catch(() => {});
    },
    // suppress(modelId) = every seat; suppress(seat, modelId) = only that seat (a CLI rejected an auto-promoted model at
    // runtime). Session-only, in memory: never persisted, never auto-retried (MOD-01).
    suppress: (seatOrModel, maybeModel) => {
      const seat = typeof maybeModel === "string" ? String(seatOrModel || "").split(":")[0] : "";
      const modelId = typeof maybeModel === "string" ? maybeModel : seatOrModel;
      if (typeof modelId !== "string" || !modelId || modelId.length > 120 || (seat && !/^[a-z][a-z0-9_-]{0,31}$/.test(seat)))
        return false;
      suppressedModels.add(seat ? `${seat}:${modelId}` : modelId);
      if (discRaw && disc) disc = overlaid(discRaw);
      return true;
    },
  };
  // v2.7.0 Guided Project Creator: concept images, follow-up questions and the project scaffold (all user clicks)
  const wizard = createProjectWizardService({
    store, dataDir, orchestrator: () => orchestrator, studio: () => hive.studio, generateImage, imageKeys: capabilityKeys,
    localImage: () => localImage.status(), nanoBanana: () => toolCooldowns.snapshot().nano_banana, onImageRun: noteImageRun, // v2.8.4
    saveUpload: (list) => saveMessageAttachments(list, dataDir), ...(homeDir ? { home: homeDir } : {}),
  });
  const v2 = createV2Router({
    dataDir, store, send, readBody, cliLock, hive, wizard, media, sendFileStream, authOn: Boolean(token), modelUpdates, cliPlugins, claimRegistry: () => orchestrator.claimRegistry, noteBoard: () => orchestrator.noteBoard, orchestrator: () => orchestrator, scheduler: () => scheduler,
    accountStore, localQuotaSnapshot, readPlanned: (projectId) => readPlannedText(projectId), // v2.4 Wave C2: shared pool, machine quotas, Share Active Plan
    pluginFrameToken: (id) => pluginFrameToken(id), // v2.4 Wave C2: per-plugin sandbox frame URL token (never the access token)
    getDiscovery: (o) => getDiscovery(o), // v2.4 Wave C2: Cursor CLI / Grok Build install + sign-in status for Options
  });
  if (startScheduler) v2.startBackground(); // opt-in CLI auto-update timer (unref'd, stopped in v2.close())
  // v2.5.0: online model auto-refresh (default ON, its own unref'd timer — independent of CLI auto-update; reads the
  // autoRefreshModels / autoReconcileLocal toggles on every tick and does nothing while both are off)
  const modelAutoRefresh = startScheduler ? startModelAutoRefresh({ request: (s) => modelRefresh.request(s), getToggles: () => store.state.settings }) : null;
  // ==== Requests — every call passes the gate below before any route may run ====
  const server = http.createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only loopback Host headers.
      if (!allowedHosts().has(String(req.headers.host || "").toLowerCase())) return send(res, 403, { error: "forbidden host" });
      const url = new URL(req.url, `http://${req.headers.host}`);
      const p = url.pathname;
      const m = req.method;
      // v1.3.0 CSRF / cross-origin wall on /api/*: strict Origin and Sec-Fetch-Site validation.
      if (p.startsWith("/api/")) {
        if ("origin" in req.headers && !isAllowedOrigin(req.headers.origin, boundPort)) {
          return send(res, 403, { error: "forbidden origin" });
        }
        const sfs = req.headers["sec-fetch-site"];
        if (sfs !== undefined) {
          const v = String(sfs).trim().toLowerCase();
          if (v !== "same-origin" && v !== "none") return send(res, 403, { error: "forbidden cross-site request" });
        }
      }
      if ((m === "POST" || m === "PATCH" || m === "PUT") && !/^application\/json/i.test(String(req.headers["content-type"] || ""))) {
        return send(res, 415, { error: "content-type must be application/json" });
      }

      if (m === "GET" && p === "/api/health") {
        // Always reachable (splash / shell readiness probe); reveals nothing beyond liveness.
        return send(res, 200, { ok: true, name: PKG.name, version: PKG.version, pid: process.pid, uptimeSec: Math.round(process.uptime()), protocol: store.getProtocol(), storage: store.syncOn ? "antigravity-sync" : "standalone", auth: Boolean(token) });
      }
      // Per-launch access token: every other /api/* call needs X-Hivemind-Token (or ?token= for EventSource / <img>).
      // v1.2.7: GET /api/file/viz also takes a per-file token (HMAC of the access token + path) so the sandboxed iframe
      // never sees the real access token in its URL.
      const vizScoped = token && m === "GET" && p === "/api/file/viz" && tokenMatches(String(url.searchParams.get("token") || ""), vizToken(url.searchParams.get("path")));
      // v2.4 Wave C2: GET /api/plugins/frame takes ONLY its per-plugin token (the sandboxed plugin never sees the access token)
      const pluginScoped = token && m === "GET" && p === "/api/plugins/frame" && tokenMatches(String(url.searchParams.get("token") || ""), pluginFrameToken(url.searchParams.get("id")));
      // v2.3 (BRW-04): a bee's scoped HIVEMIND_BROWSER_TOKEN opens ONLY POST /api/agent-browser/action + /snapshot (401
      // everywhere else), and those two routes accept NOTHING but a live scoped token (never the full access token).
      const browserTok = req.headers[BROWSER_TOKEN_HEADER];
      const agentRec = browserTok !== undefined && m === "POST" && isScopedBrowserPath(p) ? agentBrowser.authenticate(String(browserTok)) : null;
      if ((browserTok !== undefined && !agentRec) || (isScopedBrowserPath(p) && !agentRec)) {
        return send(res, 401, { error: "unauthorized: browser tokens are only valid on /api/agent-browser/action and /api/agent-browser/snapshot while their bee runs" });
      }
      // v2.8.4 (WRK-25): a bee's local image token opens ONLY POST /api/tools/local-image, and that route takes nothing else
      const imageTok = req.headers[LOCAL_IMAGE_TOKEN_HEADER];
      const imageRec = imageTok !== undefined && m === "POST" && p === LOCAL_IMAGE_ROUTE ? localImage.authenticate(String(imageTok)) : null;
      if ((imageTok !== undefined && !imageRec) || (p === LOCAL_IMAGE_ROUTE && !imageRec)) {
        return send(res, 401, { error: "unauthorized: local image tokens are only valid on POST /api/tools/local-image while their bee runs" });
      }
      if (imageRec) {
        const gone = new AbortController(); res.on("close", () => { if (!res.writableEnded) gone.abort(); }); // the bee's command was stopped
        const body = await readBody(req, LOCAL_IMAGE_BODY_MAX);
        if (res.destroyed && !res.writableEnded) gone.abort();
        // the bee may have ended while its (up to 40 MB) body arrived
        if (localImage.authenticate(String(imageTok)) !== imageRec) return send(res, 401, { error: "unauthorized: this local image token has ended" });
        const r = await localImage.generateForToken(imageRec, body, { signal: gone.signal });
        if (r.ok) toolCooldowns.noteLocalImageSuccess();
        const requestId = /^[\w-]{1,64}$/.test(String(body?.requestId || "")) ? { requestId: String(body.requestId) } : {};
        const { ok, mime, base64, width, height, seed, durationMs, error, code, retryAfterSec } = r;
        return ok ? send(res, 200, { ok, mime, base64, width, height, seed, durationMs, ...requestId })
          : send(res, retryAfterSec ? 429 : code || r.cancelled ? 409 : 502, { ok: false, error, ...(retryAfterSec ? { retryAfterSec } : {}), ...requestId });
      }
      if (token && p.startsWith("/api/") && !vizScoped && !pluginScoped && !agentRec && !tokenMatches(String(req.headers["x-hivemind-token"] || url.searchParams.get("token") || ""), token)) {
        res.setHeader("www-authenticate", "X-Hivemind-Token");
        return send(res, 401, { error: "unauthorized: missing or invalid access token" });
      }
      if (m === "GET" && p === "/api/plugins/frame") { // v2.4 Wave C2: an ENABLED v2 plugin's entry, CSP-sandboxed (no token, no network, no parent DOM)
        const frame = await v2.pluginFrame(url.searchParams.get("id"));
        if (!frame) return send(res, 404, { error: "plugin not found or not enabled" });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": PLUGIN_FRAME_CSP, "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin" });
        return res.end(frame);
      }
      if ((p.startsWith("/api/v2/") || PRODUCTION_GATE_PATH.test(p) || METHODS_UPGRADE_PATH.test(p)) && await v2.handle(req, res, url))
        return; // v2.0: strictly after Host/Origin/Sec-Fetch-Site/token checks
      if (m === "GET" && p === "/api/about") { // v1.2.34 Settings › About: live package.json version + local runtime (no paths)
        return send(res, 200, aboutInfo({ pkg: PKG, proc: process, osMod: os, storage: store.syncOn ? "antigravity-sync" : "standalone", shell: Number(process.env.HIVEMIND_PARENT_PID) > 0 ? "desktop" : "browser" }));
      }
      if (m === "GET" && p === "/api/state") {
        let slashProviders = null;
        try { slashProviders = (await routerStateNow()).providers; } catch { /* discovery not ready: availability unknown (null) */ }
        // v2.4.2 (DAT-08): ?compact=1[&threadId=a,b] ships full messages only for the open thread(s); bare /api/state is unchanged
        const compact = url.searchParams.get("compact") === "1";
        const openIds = compact ? url.searchParams.getAll("threadId").flatMap((v) => String(v).split(",")).map((v) => v.trim()).filter((v) => /^[\w-]{1,80}$/.test(v)).slice(0, 16) : [];
        return send(res, 200, { ...(compact ? store.compactSnapshot({ threadIds: openIds }) : store.snapshot()), activeRuns: runners.listRuns ? runners.listRuns() : [], sharedBoard: store.sharedBoard(), slashCommands: slashCommandTable(slashProviders), providerMeta: providerMetaPayload(), machineQuotas: v2.machineQuotas(), modelCatalog: slashProviders ? buildModelCatalog(slashProviders) : [], claudeGate: runners.claudeStatus ? runners.claudeStatus() : null, localGate: runners.localStatus ? runners.localStatus() : null, workerSlots: orchestrator.workerSlots(), queenBusy: orchestrator.busyThreadIds?.() || [], recovery: store.recovery, metricsEnabled: metrics.enabled, terminal: terminal.info() });
      }
      // ==== Routes: setup, tools and terminal ====
      // ---- v1.3.18 First-Time Launch / Quick Setup: live detection + rankings-chart Smart Default (never a fixed preset)
      if (m === "GET" && p === "/api/onboarding") {
        const d = await getDiscovery({ force: url.searchParams.get("refresh") === "1" });
        return send(res, 200, onboardingPayload(d.providers, store.state.settings));
      }
      if (m === "POST" && p === "/api/onboarding/apply") {
        const body = await readBody(req);
        // The plan is rebuilt from the server's own live detection: a client can never route to a missing tool.
        const d = await getDiscovery();
        let plan;
        try {
          plan = buildSetupPlan(recommendSetupFromProviders(d.providers), body, { palette: store.state.settings.palette, existingPriorities: store.state.priorities });
        } catch (e) {
          return send(res, e.status || 400, { error: String(e?.message || e) });
        }
        const out = applySetupPlan(store, plan);
        applySafety();
        return send(res, 200, out);
      }
      if (m === "POST" && p === "/api/setup/dismiss") {
        await readBody(req);
        return send(res, 200, { ok: true, setupPreset: store.dismissSetupPreset() });
      }
      if (m === "POST" && p === "/api/setup/recheck") {
        // v1.2.22 "Recheck" / "Check sign-in": forget runtime auth failures, re-read usage, then re-detect every CLI with
        // the fresh usage snapshot (a quota reading proves a sign-in). Returns the updated providers snapshot.
        await readBody(req);
        authFailedClis.clear();
        disc = null;
        try {
          const t = await telemetry.get({ force: true });
          broadcast("telemetry", t);
        } catch { /* usage unavailable: file / env checks still apply */ }
        disc = null;
        const snap = await providersPayload(); // disc was dropped: re-detects now with the fresh usage snapshot
        broadcast("providers", { reason: "recheck", ...snap });
        return send(res, 200, { ok: true, ...snap });
      }
      if (m === "POST" && p === "/api/setup/signin") {
        // v1.2.23: launch a real native interactive terminal window (real TTY) for a whitelisted CLI sign-in so TUI
        // login flows (Qwen Code, OpenCode) and browser OAuth commands (Claude, Copilot, Codex, agy) never fail in
        // piped non-TTY mode, and auto-recheck sign-in status the moment the sign-in window closes.
        const body = await readBody(req);
        const cli = typeof body.cli === "string" ? body.cli.trim() : "";
        if (!SIGNIN_LAUNCH_CMDS[cli])
          return send(res, 400, { error: `unsupported sign-in CLI (use ${Object.keys(SIGNIN_LAUNCH_CMDS).join(", ")})` });
        const c = (await getDiscovery()).clis?.[cli];
        if (!c?.found || !c.path) return send(res, 404, { error: `${SIGNIN_LAUNCH_CMDS[cli].label} is not installed (or not discovered yet)` });
        const activeProj = store.state.activeProjectId ? store.getProject(store.state.activeProjectId) : null;
        const cwd = activeProj?.path && fs.existsSync(activeProj.path) ? activeProj.path : process.cwd();
        const onExit = () => {
          authFailedClis.delete(cli);
          refreshSignIn("signin_exit", cli);
        };
        const run = typeof launchSignIn === "function" ? launchSignIn : launchSignInTerminal;
        const out = await run(cli, c.path, { cwd, onExit });
        return send(res, 200, out);
      }
      // ---- v2.8.4 Local image generator (Settings) + tool cooldowns (right rail). Status only looks at files, never starts anything.
      if (m === "GET" && p === "/api/local-image/status") return send(res, 200, localImage.status({ fresh: true }));
      if (m === "POST" && p === "/api/local-image/detect") {
        await readBody(req, 1024);
        return send(res, 200, localImage.detect());
      }
      if (m === "POST" && p === "/api/local-image/dir") {
        const body = await readBody(req, 8 * 1024);
        const dir = body?.path === null || body?.path === "" ? null : body?.path;
        const v = dir === null ? { ok: true, dir: null } : localImage.validate(dir);
        if (!v.ok) return send(res, 400, { error: `This folder cannot be used: ${v.error}` });
        machineLocal = writeMachineLocal(dataDir, { localImageGenDir: v.dir });
        return send(res, 200, localImage.refresh());
      }
      if (m === "GET" && p === "/api/tool-cooldowns") return send(res, 200, toolCooldowns.snapshot());
      if (m === "POST" && p === "/api/tool-cooldowns/reset") {
        const body = await readBody(req, 1024);
        return send(res, 200, toolCooldowns.reset({ tool: body?.tool, action: body?.action, minutes: body?.minutes ?? null }));
      }
      if (m === "GET" && p === "/api/metrics") {
        return send(res, 200, metrics.snapshot());
      }
      if (m === "POST" && p === "/api/metrics/toggle") {
        const body = await readBody(req);
        if (typeof body.enabled !== "boolean") return send(res, 400, { error: "enabled must be true or false" });
        return send(res, 200, sharedApply.metrics(body.enabled));
      }
      if (m === "GET" && p === "/api/terminal/status") {
        return send(res, 200, terminal.status());
      }
      if (m === "POST" && p === "/api/terminal/start") {
        const body = await readBody(req);
        // v2.3 CTX-02: an EXPLICIT empty projectId (or noProject: true) is a New Chat / standalone chat -> the home folder;
        // only an omitted projectId falls back to the workspace's active project (projectCwd() is unchanged for Git routes).
        const noProject = body?.noProject === true || (url.searchParams.has("projectId") && !url.searchParams.get("projectId"));
        return send(res, 200, await terminal.start({ kind: body.kind, cwd: noProject ? homeDir : projectCwd(url) || undefined }));
      }
      if (m === "POST" && p === "/api/terminal/input") {
        const body = await readBody(req);
        return send(res, 200, terminal.input({ id: body.id, data: body.data }));
      }
      if (m === "POST" && p === "/api/terminal/stop") {
        const body = await readBody(req);
        return send(res, 200, await terminal.stop({ id: body.id }));
      }
      // ==== Routes: plan, providers, protocol and seat order ====
      if (m === "GET" && p === "/api/planned") {
        const target = plannedTarget(url.searchParams.get("projectId"));
        return send(res, 200, plannedPayload(target));
      }
      if (m === "POST" && p === "/api/planned/start-run") {
        const body = await readBody(req);
        const r = startPlanRun({ projectId: typeof body.projectId === "string" ? body.projectId : null, threadId: typeof body.threadId === "string" ? body.threadId : null, resumeProtocol: body.resumeProtocol === true, source: "button" });
        return send(res, r.ok ? 200 : r.reason === "no_project" ? 404 : 409, r);
      }
      if (m === "POST" && p === "/api/planned/toggle") {
        const body = await readBody(req);
        const target = plannedTarget(body.projectId);
        if (!target) return send(res, 404, { error: "no active project" });
        const r = togglePlannedLine(target.filePath, body.line, body.done, { expectText: typeof body.text === "string" ? body.text : undefined });
        const snap = plannedPayload(target, r.text);
        broadcast("planned", { projectId: target.proj.id, current: snap.current });
        return send(res, 200, { ok: true, ...snap });
      }
      if (m === "POST" && p === "/api/planned/add") {
        const body = await readBody(req);
        const target = plannedTarget(body.projectId);
        if (!target) return send(res, 404, { error: "no active project" });
        const r = addPlannedItem(target.filePath, { waveTitle: body.waveTitle, text: body.text });
        const snap = plannedPayload(target, r.text);
        broadcast("planned", { projectId: target.proj.id, current: snap.current });
        return send(res, 200, { ok: true, created: r.created, ...snap });
      }
      if (m === "POST" && p === "/api/planned/save") {
        const body = await readBody(req, 640 * 1024);
        const target = plannedTarget(body.projectId);
        if (!target) return send(res, 404, { error: "no active project" });
        const r = savePlannedText(target.filePath, body.content, { expectedRaw: typeof body.expectedRaw === "string" ? body.expectedRaw : undefined });
        const snap = plannedPayload(target, r.text);
        broadcast("planned", { projectId: target.proj.id, current: snap.current });
        return send(res, 200, { ok: true, ...snap });
      }
      if (m === "POST" && p === "/api/projects/active") {
        const body = await readBody(req);
        return send(res, 200, { activeProjectId: store.setActiveProject(body.projectId) });
      }
      let am;
      if (m === "GET" && (am = p.match(/^\/api\/attachments\/([\w-]+\.(png|jpg|gif|webp))$/))) {
        const full = path.join(dataDir, "attachments", am[1]);
        let ast = null;
        try { ast = await fs.promises.stat(full); } catch { ast = null; }
        // v2.4.3 (DAT-10) self-heal: a file still in the 30-day quarantine is renamed back, served, and auto GC latches off
        if (!ast && await hygiene.healAttachment(am[1]).catch(() => false)) { try { ast = await fs.promises.stat(full); } catch { ast = null; } }
        if (!ast || !ast.isFile()) return send(res, 404, { error: "not found" });
        return await sendFileStream(req, res, full, { headers: { "content-type": MIME[`.${am[2]}`] || (am[2] === "gif" ? "image/gif" : "image/webp"), "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
      }
      if (m === "POST" && p === "/api/models/refresh") {
        // v1.2.28 one-click "Update Models" (single-flight: concurrent clicks share one refresh)
        await readBody(req, 1024);
        return send(res, 200, await refreshModelsNow());
      }
      if (m === "GET" && p === "/api/providers") {
        const refresh = url.searchParams.get("refresh");
        return send(res, 200, await providersPayload({ force: refresh === "1", rescan: refresh === "discovery" }));
      }
      if (m === "POST" && p === "/api/telemetry/refresh") {
        // v1.2.30: every probe is bounded (12 s); the whole refresh is bounded too and falls back to the last snapshot
        const t = await withTimeout(telemetry.get({ force: true }), PROBE_TIMEOUT_MS + 500, () => telemetry.peek());
        if (!t) return send(res, 504, { error: "Live usage refresh timed out — try again" });
        planCache = null; // the plan labels are read again too (a plan upgrade shows with the same click)
        broadcast("telemetry", t);
        broadcast("providers", { reason: "telemetry_refresh" });
        scheduleResetWake();
        return send(res, 200, t);
      }
      if (m === "POST" && p === "/api/grammar/fix") {
        const body = await readBody(req, 64 * 1024);
        const abort = new AbortController();
        const onClose = () => { if (!res.writableEnded) abort.abort(); };
        req.on("aborted", onClose);
        res.on("close", onClose);
        try {
          const rs = await getRouterState();
          const proj = store.getProject(store.state.activeProjectId);
          const result = await fixGrammar({
            text: body?.text,
            routerState: rs,
            safety: store.getSafety(),
            hardware,
            heavyActive: orchestrator.heavyActive(),
            runners,
            cwd: (proj?.path && fs.existsSync(proj.path)) ? proj.path : process.cwd(),
            timeoutMs: grammarOptions?.timeoutMs,
            signal: abort.signal,
          });
          if (res.writableEnded || res.destroyed) return;
          if (!result.ok) return send(res, result.status || 400, { error: result.error });
          return send(res, 200, { ok: true, text: result.text, changed: result.changed, providerId: result.providerId, model: result.model });
        } finally {
          req.off("aborted", onClose);
          res.off("close", onClose);
        }
      }
      if (m === "POST" && p === "/api/protocol") {
        const body = await readBody(req);
        return send(res, 200, await sharedApply.protocol(body.protocol, body.reason || ""));
      }
      // v1.2.29 Start Work / Stop Work timers
      if (p === "/api/work-timers" || p.startsWith("/api/work-timers/")) {
        const now = workTimerClock();
        if (m === "GET" && p === "/api/work-timers") return send(res, 200, workTimersView(store.getWorkTimers(), now));
        if (m === "POST" && p === "/api/work-timers") {
          const body = await readBody(req, 16 * 1024);
          const next = applyWorkTimersPatch(store.getWorkTimers(), body, now, { isKnownProject: (id) => Boolean(store.getProject(id)), isKnownThread: (id) => Boolean(store.getThread(id)) });
          store.setWorkTimers(next, { rollback: true });
          workTimers?.rearm();
          const view = workTimersView(store.getWorkTimers(), workTimerClock());
          broadcast("workTimers", view);
          return send(res, 200, view);
        }
        let km;
        if (m === "DELETE" && (km = p.match(/^\/api\/work-timers\/(start|stop|all)$/))) {
          store.setWorkTimers(clearWorkTimers(store.getWorkTimers(), km[1]), { rollback: true });
          workTimers?.rearm();
          const view = workTimersView(store.getWorkTimers(), workTimerClock());
          broadcast("workTimers", view);
          return send(res, 200, view);
        }
        return send(res, m === "GET" || m === "POST" || m === "DELETE" ? 404 : 405, { error: "use GET / POST /api/work-timers or DELETE /api/work-timers/(start|stop|all)" });
      }
      if (m === "POST" && p === "/api/priority") {
        const body = await readBody(req);
        return send(res, 200, sharedApply.priority(body));
      }
      if ((m === "POST" || m === "PATCH") && p === "/api/settings") {
        const body = await readBody(req);
        return send(res, 200, sharedApply.settings(body));
      }
      // ==== Routes: look, voice, safety and app updates ====
      // ---- v1.1 custom background image (same-origin, size + MIME checked, stored as <dataDir>/bg_image.<ext>)
      if (m === "GET" && p === "/api/appearance/background") {
        const bg = findBackground(dataDir);
        if (!bg) return send(res, 404, { error: "no background image" });
        return await sendFileStream(req, res, bg.file, { notFound: "no background image", headers: { "content-type": bg.mime, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" } });
      }
      if (m === "POST" && p === "/api/appearance/background") {
        const body = await readBody(req, BG_BODY_LIMIT);
        if (body.clear === true) {
          clearBackground(dataDir);
          return send(res, 200, { ok: true, appearance: store.setBackgroundImage(null) });
        }
        const upload = validateBackgroundUpload(body);
        const meta = saveBackground(dataDir, upload);
        return send(res, 200, { ok: true, bytes: upload.buf.length, appearance: store.setBackgroundImage(meta) });
      }
      // ---- v1.2.30 folder slideshows + per-panel images. Only folders the user picked (settings) are listed / streamed;
      // every file is checked to be a direct, canonical child of that folder with an allowed image extension.
      if (p.startsWith("/api/bg/")) {
        const pickedFolder = (raw) => {
          const f = String(raw || "");
          if (!f || !allowedSlideFolders(store.state.settings).some((a) => sameFolder(a, f)))
            throw Object.assign(new Error("folder is not a selected background folder"), { status: 403 });
          return f;
        };
        if (m === "GET" && p === "/api/bg/folder") {
          // v1.2.30: sub=1 also scans subfolders (depth 5, 2,000 images, links never followed, confined to the folder)
          const r = listSlideFolder(pickedFolder(url.searchParams.get("folder")), { includeSubfolders: url.searchParams.get("sub") === "1" });
          return send(res, 200, { images: r.images, total: r.total, truncated: Boolean(r.truncated) });
        }
        if (m === "GET" && p === "/api/bg/image") {
          const f = resolveSlideFile(pickedFolder(url.searchParams.get("folder")), url.searchParams.get("name"));
          return await sendFileStream(req, res, f.file, { notFound: "image not found", headers: { "content-type": f.mime, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
        }
        if (m === "GET" && p === "/api/bg/panel-image") {
          const scope = url.searchParams.get("scope") || "panel";
          const img = findPanelImage(dataDir, bgImageKey(scope, scope === "panel" ? url.searchParams.get("panel") : url.searchParams.get("id")));
          if (!img) return send(res, 404, { error: "no panel image" });
          return await sendFileStream(req, res, img.file, { notFound: "no panel image", headers: { "content-type": img.mime, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" } });
        }
        if (m === "POST" && p === "/api/bg/panel-image") {
          const body = await readBody(req, BG_BODY_LIMIT);
          // v1.3.x: scope "zone" (left_sidebar | right_sidebar | main_chat), "project" or "thread" (targetId)
          // -> stored as z-<zone> / p-<id> / t-<id>. Per-card "panel" images were replaced by zones.
          const scope = body.scope === undefined ? (body.panelId !== undefined ? "panel" : "zone") : body.scope;
          if (scope === "panel")
            return send(res, 400, { error: "per-panel backgrounds were replaced by zone backgrounds: use scope \"zone\"" });
          if (!["zone", "project", "thread"].includes(scope))
            return send(res, 400, { error: "scope must be zone, project or thread" });
          const target = body.targetId;
          const key = bgImageKey(scope, target);
          if (!key) return send(res, 400, { error: `unknown ${scope}` });
          if (scope === "project" && !store.getProject(target)) return send(res, 404, { error: "unknown project" });
          if (scope === "thread" && !store.getThread(target)) return send(res, 404, { error: "unknown thread" });
          const mapKey = scope === "project" ? "projectBackgrounds" : scope === "thread" ? "threadBackgrounds" : "zoneBackgrounds";
          const id = scope === "zone" ? key.slice(2) : target;
          if (body.clear === true) {
            clearPanelImage(dataDir, key);
            return send(res, 200, { ok: true, scope, [mapKey]: store.setPanelBackgroundImage(id, null, scope) });
          }
          const meta = savePanelImage(dataDir, key, validateBackgroundUpload(body));
          return send(res, 200, { ok: true, scope, [mapKey]: store.setPanelBackgroundImage(id, meta, scope) });
        }
        return send(res, 404, { error: "not found" });
      }
      if (m === "GET" && p === "/api/hardware") {
        await Promise.race([hardware.ready, new Promise((r) => setTimeout(r, 3000).unref?.())]);
        return send(res, 200, hardwareSnapshot());
      }
      if (m === "GET" && p === "/api/voice/status") {
        const status = await voice.status();
        if (url.searchParams.has("image"))
          status.imageKeyConfigured = Boolean(status.hasOpenAiKey || process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
        return send(res, 200, status);
      }
      if (m === "POST" && p === "/api/voice/settings") {
        return send(res, 200, await voice.updateSettings(await readBody(req)));
      }
      if (m === "POST" && p === "/api/voice/key") {
        return send(res, 200, await voice.setKey(await readBody(req, 8 * 1024)));
      }
      if (m === "POST" && p === "/api/voice/session") {
        await readBody(req);
        try { return send(res, 200, await voice.createSession()); } catch (e) {
          return send(res, e.status || 500, { error: String(e?.message || e), ...(e.needsKey ? { needsKey: true } : {}), ...(e.fallback ? { fallback: e.fallback } : {}) });
        }
      }
      // ---- v1.2.34 voice / dictation engines + one-click offline models
      if (m === "POST" && p === "/api/voice/tts") {
        const body = await readBody(req, 16 * 1024);
        // v2.4.3 (AUD-09): cancel the Edge / OpenAI synthesis ONLY when the client really went away before the reply was
        // written (Stop, message switch, fetch aborted). req "close" fires on normal request completion, so it is never used.
        const ttsAbort = new AbortController();
        res.on("close", () => { if (!res.writableFinished) ttsAbort.abort(); });
        let r;
        try { r = await voice.tts(body, { signal: ttsAbort.signal }); } catch (e) {
          if (ttsAbort.signal.aborted || res.destroyed) return; // nobody is listening any more
          return send(res, e.status || 500, { error: String(e?.message || e), ...(e.needsDownload ? { needsDownload: e.needsDownload } : {}), ...(e.needsKey ? { needsKey: true } : {}), ...(e.truncated ? { truncated: true } : {}), ...(e.aborted ? { aborted: true } : {}), ...(e.fallback ? { fallback: e.fallback } : {}) });
        }
        if (ttsAbort.signal.aborted || res.destroyed) return;
        const mt = r.metrics; // timings only - the spoken text is never logged or echoed
        const timing = mt ? `handshake=${mt.handshakeMs ?? ""};first=${mt.firstByteMs ?? ""};total=${mt.totalMs ?? ""};attempts=${mt.attempts ?? 1}` : null;
        res.writeHead(200, { "content-type": r.mime, "content-length": r.audio.length, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-voice-engine": r.engine, ...(timing ? { "x-voice-timing": timing } : {}) });
        return res.end(r.audio);
      }
      if (m === "POST" && p === "/api/voice/stt") {
        try { return send(res, 200, await voice.stt(await readBody(req, 6 * 1024 * 1024))); } catch (e) {
          return send(res, e.status || 500, { error: String(e?.message || e), ...(e.needsDownload ? { needsDownload: e.needsDownload } : {}), ...(e.fallback ? { fallback: e.fallback } : {}) });
        }
      }
      if (m === "GET" && p === "/api/voice/models") return send(res, 200, voice.modelStatus());
      if (m === "POST" && p === "/api/voice/models/download") {
        const body = await readBody(req, 1024);
        if (modelsDirSwitching)
          return send(res, 409, { error: "The models folder is being changed - try again in a moment" });
        return send(res, 200, voice.modelDownload(body));
      }
      if (m === "POST" && p === "/api/voice/models/dir")
        return send(res, 200, await setModelsDir(await readBody(req, 4 * 1024))); // v2.4.3 SET-06
      if (m === "POST" && p === "/api/voice/models/remove")
        return send(res, 200, await voice.modelRemove(await readBody(req, 1024)));
      if (m === "POST" && p === "/api/voice/tool") {
        return send(res, 200, await voice.runTool(await readBody(req, 64 * 1024)));
      }
      if (m === "GET" && p === "/api/safety") {
        return send(res, 200, { safety: store.getSafety(), claude: runners.claudeStatus ? runners.claudeStatus() : null, local: runners.localStatus ? runners.localStatus() : null, workerSlots: orchestrator.workerSlots() });
      }
      if (m === "POST" && p === "/api/safety") {
        const body = await readBody(req);
        return send(res, 200, sharedApply.safety(body));
      }
      if (m === "POST" && p === "/api/sync-antigravity") {
        const body = await readBody(req);
        const on = store.setSyncAntigravity(Boolean(body.enabled));
        updateSyncWatcher();
        return send(res, 200, { syncAntigravity: on, protocol: store.getProtocol() });
      }
      // ---- v1.2.5 Ctrl+K full-text message search (fast in-memory scan, snippets + match offsets)
      if (m === "GET" && p === "/api/search") {
        const q = String(url.searchParams.get("q") || "").slice(0, 200);
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 30));
        return send(res, 200, { query: q, results: store.searchMessages(q, { limit }) });
      }
      // ---- GitHub Releases update check (5 min ETag cache + live SSE push + v1.3.15 splash boot gate)
      if (m === "GET" && p === "/api/updates/boot-status") {
        return send(res, 200, await bootUpdateStatus({ seamless: url.searchParams.get("seamless") === "1" }));
      }
      if (m === "GET" && (p === "/api/updates" || p === "/api/updates/check")) {
        const st = await updates.check({ force: url.searchParams.get("force") === "1", manual: url.searchParams.get("manual") === "1" });
        return send(res, 200, pushUpdateStatus(st));
      }
      // v2.1.4: with bees working, install pauses new work and waits (stage "pending"); restart-now / cancel resolve it
      if (m === "POST" && p === "/api/updates/install") {
        await readBody(req, 1024);
        return send(res, 202, updateGate.request());
      }
      if (m === "POST" && p === "/api/updates/restart-now") {
        await readBody(req, 1024);
        return send(res, 202, await updateGate.restartNow());
      }
      if (m === "POST" && p === "/api/updates/cancel") {
        await readBody(req, 1024);
        return send(res, 200, updateGate.view().pending ? updateGate.cancel() : updateInstaller.cancel());
      }
      if (m === "POST" && p === "/api/updates/settings") {
        const body = await readBody(req, 4 * 1024);
        const s = store.setUpdateSettings(body, { allowCustomRepo });
        const st = s.check ? await updates.check({ force: true }) : updates.status();
        pushUpdateStatus(st);
        return send(res, 200, { settings: s, status: st });
      }
      if (m === "POST" && p === "/api/updates/open") {
        await readBody(req, 1024);
        const st = updates.status();
        if (!st.url) return send(res, 409, { error: "no release page known yet — run the update check first" });
        return runOpen(res, openCommand("external", validateWebUrl(st.url)), { url: st.url });
      }
      // ==== Routes: projects, links and files ====
      if (m === "POST" && p === "/api/projects") {
        const body = await readBody(req);
        return send(res, 201, store.addProject(body));
      }
      if (m === "POST" && p === "/api/threads") {
        const body = await readBody(req);
        return send(res, 201, store.addThread(body));
      }
      // v1.2.3 Wave 2: Export chat to Markdown (thread menu "Export as Markdown")
      const mdMatch = m === "GET" ? /^\/api\/threads\/([^/]+)\/markdown$/.exec(p) : null;
      if (mdMatch) {
        const t = store.getThread(decodeURIComponent(mdMatch[1]));
        if (!t) return send(res, 404, { error: "unknown thread" });
        const proj = t.projectId ? store.getProject(t.projectId) : null;
        const text = threadToMarkdown(t, store.getMessages(t.id), { displayName: store.state.settings.displayName || "", projectName: proj?.name || "" });
        const name = markdownFileName(t.title);
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}` });
        return res.end(text);
      }
      // v1.2.8 Antigravity Catch-Up Handoff: (re)write <dataDir>/handoff/<id>.md and return a 1-line prompt to paste
      const hoMatch = m === "GET" ? /^\/api\/threads\/([\w-]+)\/handoff$/.exec(p) : null;
      if (hoMatch) {
        if (!store.getThread(hoMatch[1])) return send(res, 404, { error: "unknown thread" });
        const h = store.writeHandoff(hoMatch[1]);
        return send(res, 200, { ok: true, path: h.path, newTurnsCount: h.newTurnsCount, updatedAt: h.updatedAt, prompt: handoffPrompt(h.path) });
      }
      if (m === "GET" && p === "/api/project/files") {
        if ([...url.searchParams.keys()].some(k => k !== "projectId"))
          return send(res, 400, { error: "Unexpected path parameter" });
        const project = store.getProject(url.searchParams.get("projectId") || store.state.activeProjectId);
        if (!project || !fs.existsSync(project.path)) return send(res, 404, { error: "Unknown project" });
        if (project.id !== store.state.activeProjectId) return send(res, 403, { error: "Select this project first" });
        return send(res, 200, { files: await projectFiles(project) });
      }
      // ---- v1.2.2 smart chat links (token-protected like every /api route)
      if (m === "POST" && p === "/api/open/external") {
        const body = await readBody(req, 16 * 1024);
        const href = validateWebUrl(body.url);
        return runOpen(res, openCommand("external", href), { url: href });
      }
      if (m === "POST" && p === "/api/open/explorer") {
        const body = await readBody(req, 16 * 1024);
        const abs = resolveLink(body.path, body.projectId);
        const st = statTarget(abs);
        if (!st.isFile && !st.isDir) return send(res, 400, { error: "not a file or folder" });
        return runOpen(res, openCommand("explorer", abs, { isDir: st.isDir }), { path: abs, kind: st.isDir ? "folder" : "file" });
      }
      if (m === "POST" && p === "/api/open/default") {
        const body = await readBody(req, 16 * 1024);
        const abs = resolveLink(body.path, body.projectId);
        if (isBlockedTarget(abs))
          return send(res, 403, { error: `blocked: ${effectiveExtension(abs)} files are never opened from chat (executables and scripts)` });
        const st = statTarget(abs);
        if (!st.isFile && !st.isDir) return send(res, 400, { error: "not a file or folder" });
        return runOpen(res, openCommand("default", abs, { isDir: st.isDir }), { path: abs });
      }
      // ---- v1.2.34 Full State Memory: the interface's own storage, mirrored to <dataDir>/ui_memory.json
      if (p === "/api/ui-memory" && m === "GET") return send(res, 200, uiMemory.read());
      if (p === "/api/ui-memory" && m === "POST") {
        const body = await readBody(req, 8 * 1024 * 1024);
        return send(res, 200, uiMemory.write(body?.values, body?.at));
      }
      // ---- v1.2.34 Quick Launch bar
      if (p === "/api/quick-launch" && m === "GET") return send(res, 200, quickLaunchView(store.getQuickLaunch()));
      if (p === "/api/quick-launch" && m === "PATCH") { // bar options: { dock, autoHide, order }
        const body = await readBody(req, 64 * 1024);
        store.updateQuickLaunch(body);
        return send(res, 200, quickLaunchView(store.getQuickLaunch()));
      }
      if (p === "/api/quick-launch" && m === "POST") { // add, or update in place by id / latestKey. Never opens anything.
        const body = await readBody(req, 16 * 1024);
        const { approved, ...raw } = body && typeof body === "object" ? body : {}; // approval only comes from a click
        const r = store.addQuickLaunch(raw, { baseDir: linkBaseDir(null) });
        return send(res, r.updated || r.skipped ? 200 : 201, { ok: true, ...r, ...quickLaunchView(store.getQuickLaunch()) });
      }
      const qlMatch = /^\/api\/quick-launch\/(ql_[\w-]{1,40})(\/launch|\/reveal)?$/.exec(p);
      if (qlMatch && m === "DELETE" && !qlMatch[2]) {
        store.removeQuickLaunch(qlMatch[1]);
        return send(res, 200, { ok: true, ...quickLaunchView(store.getQuickLaunch()) });
      }
      if (qlMatch && m === "POST" && qlMatch[2] === "/reveal") { // v1.3.12 right-click > Open in File Explorer (user click only)
        const body = await readBody(req, 4 * 1024);
        if (body?.click !== true)
          return send(res, 428, { error: "File Explorer only opens from a click in the Quick Launch bar" });
        const item = store.getQuickLaunch().items.find((x) => x.id === qlMatch[1]);
        if (!item) return send(res, 404, { error: "shortcut not found" });
        const plan = revealPlan(item);
        return runOpen(res, plan.command, { kind: plan.kind, path: plan.path });
      }
      if (qlMatch && m === "POST" && qlMatch[2] === "/launch") {
        // STRICT: only the user's own click in the bar sends { click: true }. No bee, Queen turn or timer calls this.
        const body = await readBody(req, 4 * 1024);
        if (body?.click !== true)
          return send(res, 428, { error: "shortcuts only open from a click in the Quick Launch bar" });
        const item = store.getQuickLaunch().items.find((x) => x.id === qlMatch[1]);
        if (!item) return send(res, 404, { error: "shortcut not found" });
        let plan;
        try { plan = launchPlan(item, { confirm: body.confirm === true }); } catch (e) {
          if (e.needsConfirm) return send(res, 428, { error: e.message, needsConfirm: true, resolved: e.resolved });
          throw e;
        }
        if (plan.kind === "program" && item.addedBy === "queen" && !item.approved) store.approveQuickLaunch(item.id);
        return runOpen(res, plan.command, { kind: plan.kind, resolved: plan.resolved });
      }
      if (m === "GET" && p === "/api/file/preview") {
        const abs = resolveLink(url.searchParams.get("path"), url.searchParams.get("projectId"));
        const real = containReadable(abs);
        const type = imageTypeFor(real);
        if (!type)
          return send(res, 415, { error: "only .png, .jpg, .jpeg, .webp, .gif, .bmp and .svg images can be previewed" });
        const st = statTarget(real);
        if (!st.isFile) return send(res, 404, { error: "image not found" });
        if (st.size > PREVIEW_MAX_BYTES) return send(res, 413, { error: "image is larger than 20 MB" });
        const head = Buffer.alloc(16);
        const fd = fs.openSync(real, "r");
        try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
        if (!sniffImage(head, effectiveExtension(real)))
          return send(res, 415, { error: "file content is not a valid image" });
        // v1.2.18: an SVG never runs script or loads anything, even when its preview URL is opened directly
        const svgCsp = type === "image/svg+xml" ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" } : {};
        return await sendFileStream(req, res, real, { notFound: "image not found", headers: { "content-type": type, "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "content-disposition": "inline", ...svgCsp } });
      }
      // ---- v2.3 Side Panel audio / video player (Settings › Chat Links: media -> Side Panel). Same containment as
      // /api/file/preview, an extension-allowlisted MIME (nosniff) and byte-range streaming so <video> / <audio> can seek.
      if (m === "GET" && p === "/api/file/media") {
        const abs = resolveLink(url.searchParams.get("path"), url.searchParams.get("projectId"));
        const real = containReadable(abs);
        const type = mediaTypeFor(real);
        if (!type) return send(res, 415, { error: "only audio and video files can be played in the Side Panel" });
        const head = { "content-type": type, "accept-ranges": "bytes", "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "content-disposition": "inline", "content-security-policy": "default-src 'none'; sandbox" };
        // a Range request answers 206 (or 416 when it is outside the file)
        return await sendFileStream(req, res, real, { headers: head, notFound: "media file not found", rangeOf: (st) => parseByteRange(req.headers.range, st.size) });
      }
      // ---- v1.2.7 inline visualizations (Codex charts): strictly scoped, read-only, CSP-locked, sandboxed by the UI
      if (m === "GET" && p === "/api/file/viz") {
        const real = resolveVizFile(url.searchParams.get("path"), { roots: allowedVizRoots(), worktreesDir });
        const html = vizDocument(fs.readFileSync(real, "utf8"), { theme: url.searchParams.get("theme") === "light" ? "light" : "dark" });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": VIZ_CSP, "x-content-type-options": "nosniff", "cache-control": "private, no-cache", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin" });
        return res.end(html);
      }
      if (m === "POST" && p === "/api/file/viz-urls") {
        // Batch: path -> { ok, url } (per-file token) or { ok: false, status, error } (deleted file, outside the roots, ...)
        const body = await readBody(req, 64 * 1024);
        const paths = Array.isArray(body.paths) ? body.paths.filter((x) => typeof x === "string").slice(0, 24) : null;
        if (!paths) return send(res, 400, { error: "paths must be a list of visualization file paths" });
        const roots = allowedVizRoots();
        const out = {};
        for (const vp of paths) {
          try {
            resolveVizFile(vp, { roots, worktreesDir });
            const q = new URLSearchParams({ path: vp, ...(token ? { token: vizToken(vp) } : {}) });
            out[vp] = { ok: true, url: `/api/file/viz?${q}` };
          } catch (e) { out[vp] = { ok: false, status: e.status || 400, error: String(e?.message || e) }; }
        }
        return send(res, 200, { items: out });
      }
      if (m === "GET" && p === "/api/file/content") {
        const abs = resolveLink(url.searchParams.get("path"), url.searchParams.get("projectId"));
        const real = containReadable(abs);
        const st = statTarget(real);
        if (!st.isFile) return send(res, 400, { error: "not a file" });
        if (st.size > CONTENT_MAX_BYTES) return send(res, 413, { error: "file is larger than 256 KB" });
        const buf = fs.readFileSync(real);
        if (buf.length > CONTENT_MAX_BYTES) return send(res, 413, { error: "file is larger than 256 KB" });
        if (looksBinary(buf)) return send(res, 415, { error: "binary file (only text files can be copied)" });
        return send(res, 200, { path: abs, name: path.basename(abs), size: buf.length, text: buf.toString("utf8").replace(/^\uFEFF/, "") });
      }
      let mm;
      // v2.6.0: a department's own thread is written by its Lead only (it is read through the Studio detail endpoint)
      if (m !== "GET" && (mm = p.match(/^\/api\/threads\/([\w-]+)(?:\/|$)/)) && store.getThread(mm[1])?.kind === "dept")
        return send(res, 409, { error: "This is a department's own thread. Talk to Queen Bee instead." });
      // ==== Routes: chats, schedules, messages and the queue ====
      // ---- v1.2.2 thread / project context-menu actions
      // v1.2.6: PATCH /api/threads/:id (same validated fields as /update, plus directModel checked against the live catalog)
      if ((m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/update$/))) || (m === "PATCH" && (mm = p.match(/^\/api\/threads\/([\w-]+)$/)))) {
        const body = await readBody(req);
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        if (body && typeof body === "object" && !Array.isArray(body) && "directModel" in body && body.directModel !== null) {
          let catalog = [];
          try {
            catalog = buildModelCatalog((await getRouterState()).providers);
          } catch {
            catalog = buildModelCatalog({});
          }
          body.directModel = canonicalDirectModel(body.directModel, catalog);
        }
        return send(res, 200, store.patchThread(mm[1], body));
      }
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/fork$/))) {
        const body = await readBody(req);
        return send(res, 201, store.forkThread(mm[1], { upToMessageIndex: body.upToMessageIndex }));
      }
      // v1.2.18: 1-click folder-to-project (native thread -> moved; imported CLI thread -> copied as a native thread)
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/assign-project$/))) {
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, store.assignThreadToProject(mm[1], { path: body?.path }));
      }
      if (m === "DELETE" && (mm = p.match(/^\/api\/threads\/([\w-]+)$/))) {
        const tid = mm[1];
        const activeW = (store.state?.workers || []).some((w) => w?.threadId === tid && (w.status === "working" || w.status === "queued" || w.status === "starting"));
        if (orchestrator.isThreadBusy(tid) || activeW)
          return send(res, 409, { error: "Stop the running work on this thread before deleting it." });
        const studioBusy = hive.busyReason({ threadId: tid });
        if (studioBusy) return send(res, 409, { error: studioBusy });
        const deleted = store.deleteThread(tid);
        // v2.5.2: remove the empty per-thread standalone working folder if unused (non-recursive: never deletes files a chat wrote).
        if (dataDir && /^[\w-]+$/.test(tid)) {
          try { fs.rmdirSync(path.join(dataDir, "standalone-cwd", tid)); } catch { /* absent or non-empty */ }
        }
        return send(res, 200, deleted);
      }
      if (m === "GET" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/compacted-archive$/))) {
        // v2.4.2 (DAT-01): ALL snapshots from the append-only compacted_archives table (never a capped tail)
        const snapshots = store.getCompactedArchive(mm[1]);
        return send(res, 200, { threadId: mm[1], count: snapshots.length, snapshots });
      }
      if ((m === "POST" && (mm = p.match(/^\/api\/projects\/([\w-]+)\/update$/))) || (m === "PATCH" && (mm = p.match(/^\/api\/projects\/([\w-]+)$/)))) {
        const body = await readBody(req);
        if (body && typeof body === "object" && "studio" in body)
          return send(res, 400, { error: "Studio settings are changed through /api/v2/studio/config" }); // v2.6.0: it handles a running job
        return send(res, 200, store.updateProject(mm[1], body));
      }
      if (m === "DELETE" && (mm = p.match(/^\/api\/projects\/([\w-]+)$/))) {
        const studioBusy = hive.busyReason({ projectId: mm[1] });
        if (studioBusy) return send(res, 409, { error: studioBusy });
        return send(res, 200, store.removeProject(mm[1]));
      }
      // ---- v1.2.2 Context Window Meter & Auto-Compact
      if (m === "GET" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/context$/))) {
        const th = store.getThread(mm[1]);
        if (!th) return send(res, 404, { error: "unknown thread" });
        return send(res, 200, { threadId: th.id, ...(await orchestrator.threadContext(th.id, { project: th.projectId ? store.getProject(th.projectId) : null })) });
      }
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/compact$/))) {
        const th = store.getThread(mm[1]);
        if (!th) return send(res, 404, { error: "unknown thread" });
        await readBody(req);
        const project = th.projectId ? store.getProject(th.projectId) : null;
        const before = store.getMessages(th.id);
        const next = compactMessages(before);
        const compacted = next !== before && next.length < before.length;
        if (compacted) store.setMessages(th.id, next); // emits SSE "state"
        else broadcast("state", { threadId: th.id, compacted: false });
        return send(res, 200, { threadId: th.id, compacted, compactedCount: compacted ? next[0]?.meta?.compactedCount || 0 : 0, ...(await orchestrator.threadContext(th.id, { project })) });
      }
      if (m === "POST" && p === "/api/context/settings") {
        const body = await readBody(req);
        return send(res, 200, sharedApply.context(body));
      }
      // ---- v1.2.2 Draft-to-notes.md relay status (pending entries waiting for the Queen)
      if (m === "GET" && p === "/api/notes") {
        const pid = url.searchParams.get("projectId") || store.state.activeProjectId;
        const pr = pid ? store.getProject(pid) : null;
        if (pid && !pr) return send(res, 404, { error: "unknown project" });
        return send(res, 200, { projectId: pr?.id || null, ...notesStatus(pr?.path || null) });
      }
      // ---- v1.2.2 Direct Bee Steering
      if (m === "POST" && (mm = p.match(/^\/api\/workers\/([\w-]+)\/steer$/))) {
        const body = await readBody(req, MAX_MESSAGE_BODY);
        const w = store.getWorker(mm[1]);
        if (!w || w.role === "queen") return send(res, 404, { error: "unknown bee" });
        const steerAtts = saveMessageAttachments(body.attachments, dataDir);
        const rawText = typeof body.text === "string" ? body.text.trim() : "";
        const baseText = rawText || (steerAtts.length ? "See attached images." : "");
        const steerText = steerAtts.length
          ? `${baseText}\n\nAttached image file(s) (read them with your Read tool):\n${steerAtts.map((a) => `- ${a.path}`).join("\n")}`
          : body.text;
        return send(res, 200, await orchestrator.steer(mm[1], { mode: body.mode, text: steerText }));
      }
      // ---- v1.2.1 scheduled tasks / automations
      if (m === "GET" && p === "/api/scheduled") return send(res, 200, { tasks: scheduler.list(), templates: SCHEDULE_TEMPLATES });
      if (m === "POST" && p === "/api/scheduled")
        return send(res, 201, scheduler.create(await readBody(req, 64 * 1024)));
      if (m === "POST" && (mm = p.match(/^\/api\/scheduled\/([\w-]+)\/run$/))) {
        const task = scheduler.list().find((t) => t.id === mm[1]);
        if (!task) return send(res, 404, { error: "Unknown scheduled task" });
        await readBody(req);
        const running = scheduler.run(mm[1]);
        running.catch((e) => broadcast("error", { error: String(e?.message || e) }));
        // Surface synchronous rejections (e.g. 409 already running) to the caller; otherwise accept and run in background.
        const early = await Promise.race([running.then(() => null, (e) => e), new Promise((r) => setImmediate(() => r(null)))]);
        if (early) throw early;
        return send(res, 202, { accepted: true, id: mm[1] });
      }
      if (m === "POST" && (mm = p.match(/^\/api\/scheduled\/([\w-]+)$/)))
        return send(res, 200, scheduler.update(mm[1], await readBody(req, 64 * 1024)));
      if (m === "DELETE" && (mm = p.match(/^\/api\/scheduled\/([\w-]+)$/))) {
        scheduler.remove(mm[1]);
        return send(res, 200, { ok: true });
      }
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/(permission|approval)$/))) {
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        const body = await readBody(req);
        if (mm[2] === "permission") return send(res, 200, store.setPermission(mm[1], body.mode));
        return send(res, 200, await orchestrator.decide(mm[1], body.decision, body.id));
      }
      if (m === "GET" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/messages$/))) {
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        return send(res, 200, store.getMessages(mm[1]));
      }
      // v1.3.17: classify dropped/picked local disk paths without uploading videos/audio/large files
      if (m === "POST" && p === "/api/attachments/resolve-paths") {
        const body = await readBody(req, 64 * 1024);
        // v1.3.35: a UNC / network path would make Windows open an SMB connection; refuse the whole request
        if (Array.isArray(body?.paths) && body.paths.slice(0, 6).some((x) => isUncPath(String(x || "")))) return send(res, 400, { error: "network (UNC) paths are not allowed" });
        return send(res, 200, { items: resolveLocalAttachmentPaths(body?.paths) });
      }
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/message$/))) {
        const body = await readBody(req, MAX_MESSAGE_BODY);
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        if (store.getThread(mm[1]).pendingApproval) return send(res, 409, { error: "Resolve the pending plan first" });
        if (!body.text || typeof body.text !== "string") return send(res, 400, { error: "text required" });
        // v1.2.18 Wave 4 Smart Capability Routing: decide BEFORE anything is saved, so a "pick a model" answer adds no
        // message and writes no attachment (the client re-sends the same message with capabilityChoice).
        let capRoute = null;
        const choice = body.capabilityChoice && typeof body.capabilityChoice === "object" && !Array.isArray(body.capabilityChoice) ? body.capabilityChoice : null;
        if (body.capabilityChoice != null && !choice) return send(res, 400, { error: "capabilityChoice must be an object" });
        const localFiles = (Array.isArray(body.localFiles) ? body.localFiles : [])
          .filter((f) => f && typeof f === "object" && typeof f.path === "string" && f.path.trim() && !f.path.includes("\0"))
          .slice(0, 6)
          .map((f) => ({
            name: String(f.name || path.basename(f.path)).slice(0, 200),
            path: String(f.path).trim().slice(0, 1024),
            kind: f.kind === "folder_ref" ? "folder_ref" : "file_ref",
            category: String(f.category || "file").slice(0, 32),
            size: Math.max(0, Number(f.size) || 0),
          }));
        if (body.draftToNotes !== true && body.handoffNotes !== true && choice?.bypass !== true) {
          let provs = {};
          try { provs = (await routerStateNow()).providers || {}; } catch { provs = {}; }
          const capAtts = [
            ...(Array.isArray(body.attachments) ? body.attachments : []).map((a) => ({ name: String(a?.name || "") })),
            ...localFiles.map((f) => ({ name: f.name, path: f.path })),
          ];
          const ctx = { text: body.text, attachments: capAtts, providers: provs, keys: capabilityKeys(), ...imageRouting() };
          if (choice) {
            capRoute = resolveCapabilityChoice(choice, ctx); // 400 on an unknown / unavailable option
            if (choice.remember === true && !capRoute.saveOverride)
              store.updateSettings({ capabilityDefaults: { ...(store.state.settings.capabilityDefaults || {}), [capRoute.capability]: capRoute.optionId } });
          } else {
            const r = resolveCapabilityRoute({ ...ctx, settings: store.state.settings, directModel: store.getThread(mm[1]).directModel || null, webToggle: body.webSearch === true || body.deepResearch === true });
            if (r.action === "pick") return send(res, 200, { ok: true, needsChoice: true, choice: r });
            if (r.action === "auto") capRoute = r;
          }
        }
        // v1.2.2 Draft-to-notes.md relay: validated up front (a worker model + a project), never reaches the Queen.
        const draftToNotes = body.draftToNotes === true;
        if (draftToNotes) orchestrator.draftTarget(mm[1], body.text);
        // v1.2.2 "Hand off notes.md to Queen": notes.md is attached as context and its pending entries are ticked.
        let handoff = null;
        if (body.handoffNotes === true) {
          if (draftToNotes) return send(res, 400, { error: "handoffNotes and draftToNotes cannot be combined" });
          const th = store.getThread(mm[1]);
          const pr = th.projectId ? store.getProject(th.projectId) : null;
          if (!pr) return send(res, 400, { error: "hand-off needs a project" });
          const notes = readNotesForHandoff(pr.path);
          if (notes == null) return send(res, 404, { error: "notes.md not found in this project" });
          handoff = { project: pr, notes };
        }
        // v1.2.30 auto-fork on reply: an imported CLI chat stays a clean read-only live mirror. Once every check above
        // passed, its history is copied into a brand-new native Hivemind thread (same projectId, never a new project) and
        // this message goes there instead; the client switches to the returned threadId.
        let tid = mm[1];
        let forked = null;
        if (store.getThread(tid).importedFrom) {
          forked = store.forkImportedToNative(tid);
          tid = forked.id;
        }
        // Optional image attachments: [{ name, dataUrl }] -> validated (<= 25 MB, magic bytes) & saved under <dataDir>/attachments.
        const attachments = saveMessageAttachments(body.attachments, dataDir);
        // v1.2.22 agent browsing for EVERY model: "open / browse / preview / inspect <url>" -> Hivemind's built-in browser
        // opens the page and the active model (Queen Bee or a Direct model) gets its text snapshot + a PNG screenshot.
        // YouTube links stay with the youtube capability; notes relays never browse.
        let browsed = null;
        if (autoBrowse && !draftToNotes && !handoff && capRoute?.capability !== "youtube") {
          const intent = detectBrowseIntent(body.text);
          if (intent) {
            browsed = await browseForAgent(intent.url, tid);
            if (browsed.attachment) attachments.push(browsed.attachment);
          }
        }
        const meta = attachments.length ? { attachments: attachments.map(({ name, url }) => ({ name, url })) } : {};
        if (localFiles.length) meta.localFiles = localFiles;
        if (browsed)
          meta.browser = { url: browsed.url, title: browsed.title || "", screenshot: browsed.attachment?.url || null };
        let capabilityRoute = null;
        if (capRoute) {
          let youtubeContext = null;
          if (capRoute.capability === "youtube" && capRoute.youtubeUrls?.[0]) {
            youtubeContext = await fetchYoutubeContext(capRoute.youtubeUrls[0].replace(/^http:/i, "https:"), youtubeFetch ? { fetchImpl: youtubeFetch } : {});
          }
          const promptPrefix = buildCapabilityPromptPrefix(capRoute.capability, { youtubeContext, optionId: capRoute.optionId, youtubeUrls: capRoute.youtubeUrls || [], mediaPaths: capRoute.mediaPaths || [], pdfPaths: capRoute.pdfPaths || [] });
          meta.routed = { capability: capRoute.capability, label: capRoute.label, providerId: capRoute.providerId || capRoute.optionId, providerLabel: capRoute.providerLabel, reason: capRoute.reason, ...(capRoute.saveOverride ? { saveOverride: true } : {}) };
          capabilityRoute = { capability: capRoute.capability, label: capRoute.label, kind: capRoute.kind, optionId: capRoute.optionId, providerId: capRoute.providerId, providerLabel: capRoute.providerLabel, reason: capRoute.reason, saveOverride: capRoute.saveOverride === true, web: CAPABILITIES[capRoute.capability]?.web === true, promptPrefix };
        }
        if (draftToNotes) meta.draftToNotes = true;
        if (handoff) meta.notesHandoff = { name: "notes.md", path: path.join(handoff.project.path, "notes.md") };
        let prompt = attachments.length ? `${body.text}\n\nAttached image file(s) (read them with your Read tool):\n${attachments.map((a) => `- ${a.path}`).join("\n")}` : body.text;
        if (localFiles.length) {
          const refs = localFiles.map((f) => `- ${f.path}${f.kind === "folder_ref" ? " (folder)" : f.category && f.category !== "file" ? ` (${f.category})` : ""}`).join("\n");
          prompt += `\n\nLinked local file/folder reference(s) on disk (not uploaded — read or inspect directly from disk):\n${refs}`;
        }
        if (handoff) {
          prompt += `\n\n## notes.md (attached: ${path.join(handoff.project.path, "notes.md")})\n\`\`\`\`markdown\n${handoff.notes}\n\`\`\`\``;
        }
        if (browsed) prompt += `\n\n${browsed.block}`;
        // v1.2.5: Queen busy on this thread -> the message waits in the thread's FIFO queue (dispatched automatically).
        // v1.2.15 Alt+Enter ({ now: true }): send right away with Send-now semantics (stops a running Queen / Direct run;
        // bees keep working). Plain Enter keeps queueing while the thread is busy.
        const payload = { text: body.text, prompt, meta, options: { webSearch: body.webSearch === true, deepResearch: body.deepResearch === true, draftToNotes, ...(body.batchApproved === true && /^\s*\/batch\b/i.test(String(body.text || "")) ? { batchApproved: true } : {}), ...(draftToNotes ? {} : { chatText: String(body.text) }), ...(handoff ? { forceQueen: true } : {}), ...(capabilityRoute ? { capabilityRoute } : {}) } };
        const sub = body.now === true ? await orchestrator.submitNow(tid, payload) : orchestrator.submitMessage(tid, payload);
        if (sub?.error || (!sub?.queued && !sub?.messageId)) {
          return send(res, sub?.status || 500, { error: String(sub?.error || "message dispatch failed") });
        }
        // v2.2.1: mark notes.md handed off ONLY after the message turn was accepted (never drop notes on a 409/error).
        if (handoff) {
          let ticked = 0;
          try { ticked = markHandedOff(handoff.project.path); } catch { /* notes stay pending */ }
          broadcast("notes", { projectId: handoff.project.id, ticked, ...notesStatus(handoff.project.path) });
        }
        const routedOut = { ...(meta.routed ? { routed: meta.routed } : {}), ...(forked ? { threadId: tid, forkedFromImported: mm[1], thread: store.getThread(tid) } : {}) };
        return send(res, 202, sub.queued ? { accepted: true, queued: true, queueId: sub.queueId, position: sub.position, ...routedOut } : { accepted: true, messageId: sub.messageId, ...(sub.now ? { now: true, mode: sub.mode, stopped: sub.stopped || 0 } : {}), ...routedOut });
      }
      // ---- v1.2.5 queued messages while Queen Bee is busy: list / Send Now (steer) / cancel
      if (m === "GET" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/queue$/))) {
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        return send(res, 200, { threadId: mm[1], busy: orchestrator.isThreadBusy(mm[1]), held: orchestrator.isQueueHeld(mm[1]), pausedBy: orchestrator.queuePausedBy?.(mm[1]) ?? null, items: orchestrator.listQueue(mm[1]) });
      }
      // ---- v1.2.15 chat-box Stop: stop this thread's Queen / Direct run and bees, skip the review, hold its queue
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/stop$/))) {
        await readBody(req);
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        const r = await orchestrator.stopThread(mm[1]);
        return send(res, r.ok ? 200 : 500, r.ok ? r : { ...r, error: `Some runs could not be stopped: ${(r.errors || []).join("; ")}` });
      }
      if ((m === "POST" || m === "DELETE") && (mm = p.match(/^\/api\/threads\/([\w-]+)\/queue\/([\w-]+)(?:\/(send-now|cancel))?$/))) {
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        if (m === "POST") await readBody(req);
        if (m === "POST" && mm[3] === "send-now") return send(res, 200, await orchestrator.sendQueuedNow(mm[1], mm[2]));
        if (m === "DELETE" || mm[3] === "cancel") return send(res, 200, orchestrator.cancelQueuedMessage(mm[1], mm[2]));
        return send(res, 404, { error: "not found" });
      }
      // ---- v1.2.5 Edit & Resend: truncate from that user message, save the edit, clear stale CLI sessions, rerun Queen
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/edit-resend$/))) {
        const body = await readBody(req, MAX_MESSAGE_BODY);
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        if (orchestrator.isThreadBusy(mm[1]))
          return send(res, 409, { error: "Queen Bee is still working on this thread — wait for her to finish (or stop her) before editing" });
        if (!Number.isInteger(body.index)) return send(res, 400, { error: "index must be an integer" });
        const addedAtts = saveMessageAttachments(body.attachments, dataDir);
        // v1.2.30: Edit & Resend on an imported CLI chat never mutates the read-only mirror: the chat is forked into a new
        // native thread (same history, same indexes) and the edit is applied + resent there; the client switches to it.
        let tid = mm[1];
        let forked = null;
        if (store.getThread(tid).importedFrom) {
          const src = store.getMessages(tid)[body.index];
          if (src?.role !== "user") { for (const a of addedAtts) try { fs.unlinkSync(a.path); } catch { /* ignore */ } return send(res, 400, { error: "only a user message can be edited and resent" }); }
          if (typeof body.text !== "string" || !body.text.trim()) {
            for (const a of addedAtts) try { fs.unlinkSync(a.path); } catch { /* ignore */ }
            return send(res, 400, { error: "text required" });
          }
          forked = store.forkImportedToNative(tid);
          tid = forked.id;
        }
        let r;
        try { r = store.editResend(tid, body.index, body.text); } catch (e) {
          if (forked) { try { store.deleteThread(forked.id); } catch { /* best effort */ } }
          for (const a of addedAtts) try { fs.unlinkSync(a.path); } catch { /* ignore */ }
          throw e;
        }
        if (addedAtts.length) {
          r.message.meta = r.message.meta || {};
          const prevAtts = Array.isArray(r.message.meta.attachments) ? r.message.meta.attachments : [];
          r.message.meta.attachments = [...prevAtts, ...addedAtts.map(({ name, url }) => ({ name, url }))].slice(0, 6);
          store.save();
        }
        orchestrator.quotaPaused.delete(tid); orchestrator.quotaPaused.delete(mm[1]); // v1.2.26 audit: the edited turn replaces the quota-paused request
        const atts = (r.message.meta?.attachments || []).map((a) => /^\/api\/attachments\/([\w.-]+)$/.exec(String(a?.url || ""))?.[1]).filter(Boolean).map((f) => path.join(dataDir, "attachments", f)).filter((f) => fs.existsSync(f));
        const prompt = atts.length ? `${r.message.text}\n\nAttached image file(s) (read them with your Read tool):\n${atts.map((f) => `- ${f}`).join("\n")}` : r.message.text;
        // v1.2.31: the user's own edited text may lift END NOW / WIND DOWN ("start working"); appended blocks never do
        orchestrator.handleMessage(tid, prompt, { chatText: String(r.message.text || "") }).catch((e) => broadcast("error", { threadId: tid, error: String(e?.message || e) }));
        return send(res, 202, { accepted: true, messageId: r.message.id, index: body.index, removed: r.removed, threadId: tid, ...(forked ? { forkedFromImported: mm[1] } : {}) });
      }
      // ---- v2.5.0 (MOD-01) non-destructive "Retry with <model>": re-sends ONLY the failed run's own prompt as a NEW message
      // at the end of the chat (never edit-resend: no later message is truncated and no CLI session is cleared), and only
      // while the seat's live resolved default still IS the suggested fallbackModel (409 when it changed meanwhile).
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/retry-model$/))) {
        const body = await readBody(req);
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        if (orchestrator.isThreadBusy(mm[1]))
          return send(res, 409, { error: "Wait for the active turn to finish before retrying" });
        let target;
        try { target = store.unsupportedRetryTarget(mm[1], body.messageId, body.fallbackModel); } catch (e) { return send(res, e.status || 400, { error: String(e.message || e) }); }
        const live = (disc?.providers || {})[target.info.providerId || target.info.seat] || null;
        if (!live || live.model !== target.info.retryModel) return send(res, 409, { error: `${target.info.retryModel} is no longer the resolved model for this seat — refresh and try again` });
        const atts = (target.user.meta?.attachments || []).map((a) => /^\/api\/attachments\/([\w.-]+)$/.exec(String(a?.url || ""))?.[1]).filter(Boolean).map((f) => path.join(dataDir, "attachments", f)).filter((f) => fs.existsSync(f));
        const text = String(target.user.text);
        const prompt = atts.length ? `${text}\n\nAttached image file(s) (read them with your Read tool):\n${atts.map((f) => `- ${f}`).join("\n")}` : text;
        const meta = { retryOf: { noticeId: target.notice.id, userMessageId: target.user.id, model: target.info.retryModel }, ...(target.user.meta?.attachments ? { attachments: target.user.meta.attachments } : {}) };
        store.updateMessageMeta(mm[1], target.notice.id, { unsupportedModel: { ...target.info, retried: true } });
        let sub;
        try { sub = orchestrator.submitMessage(mm[1], { text, prompt, meta, options: {} }); } catch (e) { sub = { error: String(e?.message || e), status: e?.status || 500 }; }
        if (sub?.error || (!sub?.queued && !sub?.messageId)) {
          try {
            store.updateMessageMeta(mm[1], target.notice.id, { unsupportedModel: { ...target.info, retried: false } });
          } catch { /* notice only */ }
          return send(res, sub?.status || 500, { error: String(sub?.error || "retry dispatch failed") });
        }
        return send(res, 202, { accepted: true, threadId: mm[1], messageId: sub.messageId || null, queued: sub.queued === true, model: target.info.retryModel, removed: 0 });
      }
      if (m === "GET" && (mm = p.match(/^\/api\/workers\/([\w-]+)$/))) { // v2.4.2 (DAT-08): one bee's full record on demand
        const w = store.getWorker(mm[1]);
        return w ? send(res, 200, { worker: w }) : send(res, 404, { error: "unknown worker" });
      }
      if (m === "POST" && (mm = p.match(/^\/api\/workers\/([\w-]+)\/stop$/))) {
        // v1.2.15 one-click Stop: sticky user-stopped flag (never relaunched), queued / launching bees cancelled, the live
        // process tree killed and confirmed gone (one retry). Already finished: never relabelled "stopped".
        const r = await orchestrator.stopWorker(mm[1]);
        if (r.notFound) { // not a worker id: a raw tracked run id (e.g. a run listed in activeRuns)
          const rr = await runners.stopRun(mm[1], { confirm: true });
          return send(res, rr.ok ? 200 : 404, rr);
        }
        return send(res, r.ok ? 200 : 500, r);
      }
      // ==== Routes: git, rules, cards and extensions ====
      // ---- v1.2.5 Wave 3: worktrees, per-turn checkpoints, diff view modes, Commit / Push / Open PR
      // Every mutating call needs an explicit { confirm: true } (DELETE: ?confirm=1) from the user's click.
      if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/(worktrees|diff|git)(?:\/(.*))?$/))) {
        try { return await gitRoutes(req, res, url, m, store.getProject(mm[1]) || null, mm[2], mm[3] || ""); }
        catch (e) { return sendGitError(res, e); }
      }
      if ((mm = p.match(/^\/api\/threads\/([\w-]+)\/checkpoints(?:\/([\w-]+)(?:\/(diff|revert))?)?$/))) {
        try { return await checkpointRoutes(req, res, m, mm[1], mm[2] || null, mm[3] || null); }
        catch (e) { return sendGitError(res, e); }
      }
      if (m === "GET" && p === "/api/git/status") {
        const cwd = projectCwd(url);
        if (!cwd) return send(res, 400, { error: "no project selected" });
        const r = await git(["status", "--porcelain=v1", "-b"], cwd);
        if (r.noGit) return send(res, 200, { branch: null, head: "", changes: [], count: 0, noGit: true });
        if (!r.ok) return send(res, 500, { error: r.error });
        const lines = r.stdout.split(/\r?\n/).filter(Boolean);
        const head = lines[0]?.startsWith("## ") ? lines.shift().slice(3) : "";
        return send(res, 200, { branch: head.replace(/^(?:No commits yet|Initial commit) on /, "").split("...")[0].replace(/ \[.*\]$/, ""), head, changes: lines.map((l) => ({ status: l.slice(0, 2), path: l.slice(3) })), count: lines.length });
      }
      if (m === "GET" && p === "/api/git/diff") {
        const cwd = projectCwd(url);
        if (!cwd) return send(res, 400, { error: "no project selected" });
        const args = ["diff", ...(url.searchParams.get("staged") === "1" ? ["--cached"] : []), "--no-color", "--no-ext-diff"];
        const file = url.searchParams.get("path");
        if (file != null && file !== "") {
          if (!safeRelPath(file)) return send(res, 400, { error: "invalid file path" });
          args.push("--", file);
        }
        const r = await git(args, cwd, file ? { env: { GIT_LITERAL_PATHSPECS: "1" } } : undefined);
        if (r.noGit) return send(res, 200, { diff: "", noGit: true });
        if (!r.ok) return send(res, 500, { error: r.error });
        return send(res, 200, { diff: r.stdout });
      }
      if (m === "POST" && (p === "/api/git/stage" || p === "/api/git/unstage" || p === "/api/git/revert")) {
        try {
          const body = await readBody(req, 64 * 1024);
          const pid = typeof body.projectId === "string" && body.projectId ? body.projectId : (url.searchParams.get("projectId") || store.state.activeProjectId);
          const pr = pid ? store.getProject(pid) : null;
          const dir = projectFolder(pr);
          if (p === "/api/git/stage") {
            const out = await gitOps.stageFiles(dir, { paths: body.paths });
            broadcast("git", { projectId: pr.id, action: "stage", paths: out.staged });
            return send(res, 200, out);
          }
          if (p === "/api/git/unstage") {
            const out = await gitOps.unstageFiles(dir, { paths: body.paths });
            broadcast("git", { projectId: pr.id, action: "unstage", paths: out.unstaged });
            return send(res, 200, out);
          }
          needConfirm(body);
          const out = await gitOps.revertFiles(dir, { paths: body.paths });
          broadcast("git", { projectId: pr.id, action: "revert", paths: out.reverted });
          return send(res, 200, out);
        } catch (e) { return sendGitError(res, e); }
      }
      // ---- v1.2.15 Global User Rules (<dataDir>/rules.md) + one-click import from Antigravity / Claude Code / Codex
      if (m === "GET" && p === "/api/rules/global") {
        const sources = globalRuleSources(homeDir).map((g) => {
          let bytes = null;
          try {
            const st = fs.statSync(g.file);
            bytes = st.isFile() ? st.size : null;
          } catch {
            bytes = null;
          }
          return { source: g.source, label: g.label, path: g.file, exists: bytes != null, bytes };
        });
        const active = loadRulesText(skillsFor(activeProjectPath()).rules);
        return send(res, 200, { path: path.join(dataDir, HMD_RULES_FILE), text: readGlobalRules(dataDir), maxBytes: GLOBAL_RULES_MAX, sources, active: { files: active.files, chars: active.text.length, truncated: active.truncated, omitted: active.omitted, cap: RULES_TEXT_CAP, hash: active.hash } });
      }
      if (m === "PUT" && p === "/api/rules/global") {
        const body = await readBody(req, GLOBAL_RULES_MAX * 2);
        const r = writeGlobalRules(dataDir, body.text);
        extChanged();
        return send(res, 200, { ok: true, ...r, text: readGlobalRules(dataDir) });
      }
      if (m === "POST" && p === "/api/rules/import") {
        const body = await readBody(req);
        const allowed = ["antigravity", "claude-code", "codex"];
        const sources = Array.isArray(body.sources) ? body.sources.filter((x) => allowed.includes(x)) : allowed;
        if (!sources.length) return send(res, 400, { error: `sources must be some of ${allowed.join(", ")}` });
        const r = buildRulesImport({ homeDir, current: readGlobalRules(dataDir), sources });
        if (Buffer.byteLength(r.text, "utf8") > GLOBAL_RULES_MAX)
          return send(res, 413, { error: `the merged rules would exceed ${GLOBAL_RULES_MAX / 1024} KB - trim rules.md first` });
        if (body.dryRun !== true && r.added > 0) {
          writeGlobalRules(dataDir, r.text);
          extChanged();
        }
        return send(res, 200, { ok: true, dryRun: body.dryRun === true, added: r.added, imported: r.imported, text: body.dryRun === true ? r.text : readGlobalRules(dataDir) });
      }
      // ---- v1.2.15 inline permission cards: allow once / always / deny (only Hivemind's own gates)
      if (m === "POST" && p === "/api/permissions/respond") {
        const body = await readBody(req);
        if (typeof body.threadId !== "string" || typeof body.messageId !== "string")
          return send(res, 400, { error: "threadId and messageId are required" });
        try {
          return send(res, 200, await orchestrator.respondPermission(body.threadId, body.messageId, body.decision));
        }
        catch (e) {
          return send(res, e.status || 500, { error: String(e?.message || e) });
        }
      }
      // ---- v2.10.0 app action cards (ACT-03): the desktop window's own token in the header, and nothing but the click itself
      if (m === "POST" && p === "/api/app-actions/respond") {
        if (token && !tokenMatches(String(req.headers["x-hivemind-token"] || ""), token)) return send(res, 401, { error: "unauthorized: only the desktop window can answer an action card" });
        const r = await appActions.respond(await readBody(req, 4 * 1024));
        return send(res, r.status, r.body);
      }
      // "Ask Queen Bee" under a pinned model's answer: the same words once more, to her. The pinned model stays pinned.
      if (m === "POST" && (mm = p.match(/^\/api\/threads\/([\w-]+)\/ask-queen$/))) {
        const body = await readBody(req, 4 * 1024);
        const r = orchestrator.askQueenOnce(mm[1], body.messageId);
        return send(res, r.status || 202, r.error ? { error: r.error } : { accepted: true, threadId: mm[1], messageId: r.messageId || null, queued: r.queued === true });
      }
      // ---- v1.2.24 inline Queen Bee clickable choice cards (single / multi-select + optional Other)
      if (m === "POST" && p === "/api/questions/respond") {
        const body = await readBody(req);
        if (typeof body.threadId !== "string" || typeof body.messageId !== "string")
          return send(res, 400, { error: "threadId and messageId are required" });
        try {
          return send(res, 200, await orchestrator.respondQuestions(body.threadId, body.messageId, { answers: body.answers, dismiss: body.dismiss === true, change: body.change === true }));
        }
        catch (e) {
          return send(res, e.status || 500, { error: String(e?.message || e) });
        }
      }
      // ---- v1.2 Plugins, Skills, MCP manager & Cross-CLI bridges (secret values are always masked)
      if (m === "GET" && p === "/api/extensions") {
        return send(res, 200, extSnapshot());
      }
      if (m === "POST" && p === "/api/extensions/toggle") {
        const body = await readBody(req);
        store.setExtensions(toggleExtension(store.getExtensions(), body));
        extChanged();
        return send(res, 200, extSnapshot());
      }
      if (m === "POST" && p === "/api/extensions/mcp") {
        const body = await readBody(req, 64 * 1024);
        const r = upsertCustomMcp(dataDir, body);
        extChanged();
        return send(res, 200, { ...r, mcpServers: extSnapshot().mcpServers });
      }
      if (m === "POST" && p === "/api/extensions/plugins/install") {
        const body = await readBody(req, 8 * 1024);
        let plugin;
        if (body.source === "local") plugin = installPluginFromDir(body.path, dataDir);
        else if (body.source === "github")
          plugin = await installPluginFromGithub(body.url, dataDir, { gitImpl: pluginGitClone });
        else return send(res, 400, { error: "source must be local or github" });
        store.setExtensions(toggleExtension(store.getExtensions(), { kind: "plugin", id: plugin.id, enabled: true }));
        extChanged();
        return send(res, 201, { ok: true, plugin, ...extSnapshot() });
      }
      let pm;
      if (m === "DELETE" && (pm = p.match(/^\/api\/extensions\/plugins\/([^/]+)$/))) {
        const id = decodeURIComponent(pm[1]);
        if (!PLUGIN_ID_RE.test(id)) return send(res, 400, { error: "invalid plugin id" });
        uninstallPlugin(dataDir, id);
        store.setExtensions(toggleExtension(store.getExtensions(), { kind: "plugin", id, enabled: false }));
        extChanged();
        return send(res, 200, { ok: true, id, ...extSnapshot() });
      }
      if (m === "GET" && (pm = p.match(/^\/api\/extensions\/plugins\/([^/]+)\/style\.css$/))) {
        let cssText;
        try {
          cssText = loadPluginCss(dataDir, decodeURIComponent(pm[1]));
        } catch (e) {
          return send(res, e.status || 400, { error: String(e?.message || e) });
        }
        const css = Buffer.from(cssText, "utf8");
        res.writeHead(200, { "content-type": "text/css; charset=utf-8", "content-length": css.length, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
        return res.end(css);
      }
      // ---- v2.5.0 Unified CLI Plugins & Skills (PLG-01..03): bounded queries, two-step mutations, 1-click skill share
      if (p.startsWith("/api/cli-plugins/")) {
        const q = (k) => url.searchParams.get(k);
        const flag = (k) => q(k) === "1" || q(k) === "true";
        const cliErr = (e) => send(res, e?.status || 500, { error: String(e?.message || e), ...(e?.code ? { code: e.code } : {}), ...(e?.unsupported ? { unsupported: true } : {}), ...(e?.installable === false ? { installable: false } : {}) });
        try {
          if (m === "GET" && p === "/api/cli-plugins/installed")
            return send(res, 200, await cliPlugins.installedSnapshot());
          if (m === "GET" && p === "/api/cli-plugins/shelves")
            return send(res, 200, await cliPlugins.shelves({ provider: q("provider") || "all", type: q("type") || "all", showUnreviewed: flag("showUnreviewed") }));
          if (m === "GET" && p === "/api/cli-plugins/catalog") {
            return send(res, 200, await cliPlugins.catalog({ cli: q("cli") || "all", type: q("type") || "all", category: q("category") || "", q: q("q") || "", showUnreviewed: flag("showUnreviewed"), cursor: q("cursor"), limit: q("limit") }));
          }
          if (m === "GET" && p === "/api/cli-plugins/item")
            return send(res, 200, await cliPlugins.item({ cli: q("cli"), id: q("id") }));
          if (m === "GET" && p === "/api/cli-plugins/reach") {
            // Wave 3 Details view: honest per-CLI reach of ONE discovered skill, only from computeReach() (PLG-03)
            const o = extOpts();
            const all = discoverSkills(o);
            const skill = all.find((s) => s.id === q("skillId"));
            if (!skill) return send(res, 404, { error: "skill not found" });
            return send(res, 200, { skillId: skill.id, portable: isPortableSkill(skill), reach: computeReach(skill, { skills: all, homeDir: o.homeDir, projectPath: o.projectPath }) });
          }
          if (m === "POST" && p === "/api/cli-plugins/refresh") {
            const body = await readBody(req, 4 * 1024);
            const list = body.cli ? [body.cli] : [...PLUGIN_CLIS];
            if (list.some((c) => !PLUGIN_CLIS.includes(c))) return send(res, 400, { error: "unknown cli" });
            for (const c of list) cliPlugins.refresh(c, { available: body.available !== false }).catch(() => {}); // async single-flight
            return send(res, 202, { ok: true, refreshing: list, freshness: cliPlugins.status() });
          }
          if (m === "POST" && p === "/api/cli-plugins/plan") {
            const body = await readBody(req, 8 * 1024);
            return send(res, 200, await cliPlugins.planMutation({ cli: body.cli, action: body.action, catalogId: body.catalogId ?? null, id: body.id ?? null, source: body.source ?? null }));
          }
          if (m === "POST" && p === "/api/cli-plugins/apply") {
            const body = await readBody(req, 4 * 1024);
            return send(res, 200, await cliPlugins.applyMutation({ planToken: body.planToken ?? null, acceptCommandToken: body.acceptCommandToken ?? null }));
          }
          if (m === "POST" && p === "/api/cli-plugins/share") {
            // 1-click "Share skill to other CLIs": ONE portable SKILL.md through the non-destructive Bridge engine
            const body = await readBody(req, 4 * 1024);
            // v2.5.0: strictly ONE exact record — an ambiguous id (two colliding folders) is refused, never bridged twice
            const matches = typeof body.skillId === "string" && body.skillId ? discoverSkills(extOpts()).filter((s) => s.id === body.skillId) : [];
            if (matches.length > 1) return send(res, 409, { error: "skillId matches more than one skill — refresh and pick it again" });
            const skill = matches[0] || null;
            if (!skill || !isPortableSkill(skill))
              return send(res, 400, { error: "skillId must name an installed, portable SKILL.md skill" });
            const targets = Array.isArray(body.targets) ? [...new Set(body.targets)].filter((t) => BRIDGE_TARGETS.includes(t)) : [];
            if (!targets.length)
              return send(res, 400, { error: `targets must list some of ${BRIDGE_TARGETS.join(", ")}` });
            const opts = { ...extOpts(), targets, skillIds: [skill.id], includeSkills: true, includeRules: false, includeMcp: false };
            if (body.dryRun === true) return send(res, 200, { dryRun: true, ...previewBridge(opts) });
            const r = applyBridge(opts);
            extChanged();
            return send(res, 200, { dryRun: false, ...r });
          }
        } catch (e) { return cliErr(e); }
      }
      if (m === "POST" && (p === "/api/extensions/bridge/preview" || p === "/api/extensions/bridge/apply")) {
        const body = await readBody(req, 16 * 1024);
        const opts = { ...extOpts(), targets: body.targets, includeSkills: body.includeSkills !== false, includeRules: body.includeRules !== false, includeMcp: body.includeMcp !== false };
        if (p.endsWith("/preview")) return send(res, 200, { dryRun: true, ...previewBridge(opts) });
        const r = applyBridge(opts);
        extChanged();
        return send(res, 200, { dryRun: false, ...r });
      }
      // ==== Routes: chat sync, chat import and the browser ====
      // ---- v1.2.8 Live CLI Folder Sync
      if (m === "GET" && p === "/api/sync/status") return send(res, 200, liveSync ? liveSync.status() : liveSyncOff());
      if (m === "POST" && p === "/api/sync/now") {
        if (!liveSync) return send(res, 200, { result: null, status: liveSyncOff() });
        const result = await liveSync.syncNow({ reason: "manual" });
        return send(res, 200, { result, status: liveSync.status() });
      }
      if ((m === "PATCH" || m === "POST") && p === "/api/sync/config") {
        const body = await readBody(req, 16 * 1024);
        if (!body || typeof body !== "object" || Array.isArray(body))
          return send(res, 400, { error: "config must be an object" });
        const bad = Object.keys(body).find((k) => !["enabled", "sources", "dirs"].includes(k));
        if (bad) return send(res, 400, { error: `unknown key: ${bad} (allowed: enabled, sources, dirs)` });
        let dirs = null;
        if ("dirs" in body) {
          if (!body.dirs || typeof body.dirs !== "object" || Array.isArray(body.dirs))
            return send(res, 400, { error: "dirs must be an object" });
          dirs = {};
          for (const [k, v] of Object.entries(body.dirs)) {
            if (!IMPORT_SOURCES.includes(k))
              return send(res, 400, { error: `dirs keys must be ${IMPORT_SOURCES.join(", ")}` });
            dirs[k] = validateSyncDir(v); // absolute, existing folder, no ".." (throws a 400)
          }
        }
        const cfg = {};
        if ("enabled" in body) cfg.enabled = body.enabled;
        if ("sources" in body) cfg.sources = body.sources;
        // validate everything before saving anything
        if (Object.keys(cfg).length) {
          const { explicit: _x, ...cur } = store.getLiveSyncConfig();
          normalizeLiveSync(cfg, cur);
        }
        if (dirs && Object.keys(dirs).length) store.setChatImportDirs(dirs);
        if (Object.keys(cfg).length) store.setLiveSyncConfig(cfg);
        return send(res, 200, liveSync ? await liveSync.reconfigure() : liveSyncOff());
      }
      if (m === "POST" && (mm = p.match(/^\/api\/sync\/thread\/([\w-]+)$/))) {
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        return send(res, 200, liveSync ? await liveSync.syncThread(mm[1]) : { synced: false, reason: "disabled" });
      }
      if (m === "GET" && (mm = p.match(/^\/api\/threads\/([\w-]+)$/))) {
        if (!store.getThread(mm[1])) return send(res, 404, { error: "unknown thread" });
        // Opening an imported thread: one stat() of its CLI log, re-parsed only when it changed (capped wait).
        let sync = null;
        if (liveSync) {
          try {
            sync = await Promise.race([liveSync.syncThread(mm[1]), new Promise((r) => setTimeout(() => r({ synced: false, reason: "timeout" }), 4000).unref?.())]);
          } catch (e) {
            sync = { synced: false, reason: String(e?.message || e) };
          }
        }
        return send(res, 200, { thread: store.getThread(mm[1]), messages: store.getMessages(mm[1]), sync });
      }
      // ---- v1.2 1-click CLI chat import (Claude Code / Codex / Antigravity session logs, read-only)
      if (m === "GET" && p === "/api/import/chats") {
        // v1.2.3: real top-level chats only (classified from each log's head); ?all=1 adds worker / sub-agent runs.
        const scan = await scanImportableChats({ homeDir, extraDirs: store.getChatImportDirs(), projectDirs: importProjectDirs(), limit: Number(url.searchParams.get("limit")) || 200, includeHidden: url.searchParams.get("all") === "1" });
        return send(res, 200, { chats: markImported(scan.chats), hidden: scan.hidden, zstdSupported: scan.zstdSupported });
      }
      if (m === "POST" && p === "/api/import/rescan") {
        // v1.2.3 Re-scan: re-read every UNTOUCHED imported thread from its CLI log (fresh turns, title, tool steps) and
        // return the refreshed list. Threads continued inside Hivemind are never rewritten. Read-only on the CLI side.
        const body = await readBody(req, 4 * 1024);
        const refreshed = [];
        const failed = [];
        for (const t of store.state.threads.filter((x) => x.importedKey && store.isUntouchedImport(x))) {
          const i = t.importedKey.indexOf(":");
          const source = t.importedKey.slice(0, i);
          const id = t.importedKey.slice(i + 1);
          if (!ALL_IMPORT_SOURCES.includes(source))
            continue; // v2.4 Wave C3: Qwen / Copilot / Aider / OpenCode imports refresh too
          try {
            const chat = await loadChat({ homeDir, source, id, extraDirs: store.getChatImportDirs(), projectDirs: importProjectDirs(), attachmentsDir: importAttDir });
            if (store.refreshImportedThread(t.id, chat, { save: false })) refreshed.push(t.id);
          }
          catch (e) {
            failed.push({ threadId: t.id, reason: String(e?.message || e) });
          }
        }
        if (refreshed.length) store.save();
        let auto = null;
        if (body?.importAll === true) {
          auto = await autoImportChats(store, {}, { roots: importRootLists(homeDir, store.getChatImportDirs()) });
        }
        const scan = await scanImportableChats({ homeDir, extraDirs: store.getChatImportDirs(), projectDirs: importProjectDirs(), includeHidden: body?.all === true });
        if (refreshed.length || auto?.imported) broadcast("state", { rescanned: refreshed.length });
        return send(res, 200, { refreshed: refreshed.length, failed, imported: auto?.imported || 0, chats: markImported(scan.chats), hidden: scan.hidden, zstdSupported: scan.zstdSupported });
      }
      if (m === "POST" && p === "/api/import/chats") {
        const body = await readBody(req, 64 * 1024);
        if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50)
          return send(res, 400, { error: "items must list 1-50 { source, id } chats" });
        const imported = [];
        const skipped = [];
        manualChatImports++; // v2.4.3: the weekly storage hygiene pass waits for a running import
        try {
        for (const it of body.items) {
          const source = it?.source;
          const id = it?.id;
          const key = typeof source === "string" && typeof id === "string" ? importedKey(source, id) : null;
          const existing = key ? store.findThreadByImportedKey(key) : null;
          if (existing) {
            skipped.push({ source, id, reason: "already imported", threadId: existing.id, thread: existing });
            continue;
          }
          let chat;
          try {
            chat = await loadChat({ homeDir, source, id, extraDirs: store.getChatImportDirs(), projectDirs: importProjectDirs(), attachmentsDir: importAttDir });
          } catch (e) {
            if (e.status === 400 && body.items.length === 1) return send(res, 400, { error: String(e.message) });
            skipped.push({ source, id, reason: String(e?.message || e) });
            continue;
          }
          const { thread, created } = importChatIntoStore(store, chat);
          if (created)
            imported.push({ ...thread, messageCount: chat.messages.filter((x) => x.role !== "system").length, truncated: Boolean(chat.truncated) });
          else skipped.push({ source, id, reason: "already imported", threadId: thread.id, thread });
        }
        } finally { manualChatImports--; }
        return send(res, 200, { imported, skipped });
      }
      // ---- v1.2.22 Built-In Interactive Browser
      if (p.startsWith("/api/browser/")) {
        const r = p.slice("/api/browser/".length);
        if (m === "GET" && r === "favicon") {
          const fav = await fetchSafeFavicon(url.searchParams.get("url"), faviconOptions);
          res.writeHead(200, { "content-type": fav.contentType, "content-length": fav.body.length, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'" });
          return res.end(fav.body);
        }
        // v2.3: the native Browser host answers an "agent_browser_request" here (the hidden Chrome routes are gone)
        if (m === "POST" && r === "agent-result") {
          const body = await readBody(req, 4 * 1024 * 1024);
          return send(res, agentBrowser.deliver(body) ? 200 : 404, { ok: true });
        }
        return send(res, 404, { error: "not found" });
      }
      // ---- v2.3 (BRW-04) agent browser: scoped bee actions + the user's approval decisions
      if (p.startsWith("/api/agent-browser/")) {
        const r = p.slice("/api/agent-browser/".length);
        if (agentRec && (r === "action" || r === "snapshot")) {
          const body = await readBody(req, 16 * 1024);
          const gone = new AbortController();
          res.on("close", () => { if (!res.writableFinished) gone.abort(); }); // v2.5.3 (BRW-08)
          return send(res, 200, await agentBrowser.runAction(agentRec, r === "snapshot" ? { ...body, action: "snapshot" } : body, { signal: gone.signal }));
        }
        if (m === "GET" && r === "approvals") return send(res, 200, { approvals: agentBrowser.listApprovals() });
        // v2.4.4: { approvalId, decision: allow_once | allow_site | allow_always | deny } (bare "allow" stays compatible);
        // password / purchase answer 400 for anything but allow_once / deny (never remembered)
        if (m === "POST" && (r === "approval" || r === "approve" || r === "deny")) {
          const body = await readBody(req, 4 * 1024);
          const out = agentBrowser.decide(body?.approvalId, r === "approval" ? body?.decision : r === "approve" ? "allow" : "deny");
          return out ? send(res, 200, out) : send(res, 404, { error: "that approval request is no longer waiting" });
        }
        // v2.4.4 Settings › Safety: view / revoke remembered approvals; reset also forgets every in-memory chat approval
        if (r === "permissions" && m === "GET") return send(res, 200, store.getBrowserApprovals());
        if (r === "permissions" && m === "POST") {
          const body = await readBody(req, 4 * 1024);
          const { policy, revokedOrigins, reset } = applyPermissionsPatch(store.getBrowserApprovals(), body);
          const saved = store.setBrowserApprovals(policy);
          const forgotten = reset ? agentBrowser.forgetApprovals() : revokedOrigins.length ? agentBrowser.forgetApprovals(revokedOrigins) : 0;
          return send(res, 200, { ...saved, forgotten });
        }
        return send(res, 404, { error: "not found" });
      }
      // ---- v1.3.0 Persistent Browser Data (History, Bookmarks, Downloads, Settings)
      if (p.startsWith("/api/browser-data/")) {
        const r = p.slice("/api/browser-data/".length);
        if (r === "history") {
          if (m === "GET")
            return send(res, 200, browserStore.getHistory({ q: url.searchParams.get("q") || "", limit: url.searchParams.get("limit") || 200 }));
          if (m === "POST") {
            const body = await readBody(req, 32 * 1024);
            if (body?.private === true) return send(res, 200, { skipped: true });
            const item = browserStore.recordHistory(body, { isPrivate: false });
            return send(res, 200, { item });
          }
          if (m === "DELETE") {
            const body = await readBody(req, 16 * 1024).catch(() => ({}));
            const id = url.searchParams.get("id") || body?.id || null;
            const sinceRaw = url.searchParams.get("sinceMs") ?? body?.sinceMs;
            const sinceMs = sinceRaw !== null && sinceRaw !== undefined && sinceRaw !== "" ? Number(sinceRaw) : null;
            return send(res, 200, browserStore.deleteHistory({ id, sinceMs, all: Boolean(body?.all) || (!id && sinceMs === null) }));
          }
          return send(res, 405, { error: "method not allowed" });
        }
        if (r === "bookmarks") {
          if (m === "GET") return send(res, 200, browserStore.getBookmarks());
          if (m === "POST") {
            const body = await readBody(req, 32 * 1024);
            return send(res, 200, { bookmark: browserStore.addBookmark(body) });
          }
          return send(res, 405, { error: "method not allowed" });
        }
        if (r === "bookmarks/import" && m === "POST") {
          const body = await readBody(req, 4 * 1024 * 1024);
          return send(res, 200, browserStore.importBookmarks(body?.content));
        }
        if (r.startsWith("bookmarks/")) {
          const id = decodeURIComponent(r.slice("bookmarks/".length));
          if (!id || id.includes("/")) return send(res, 400, { error: "invalid bookmark id" });
          if (m === "PATCH") {
            const body = await readBody(req, 32 * 1024);
            return send(res, 200, { bookmark: browserStore.updateBookmark(id, body) });
          }
          if (m === "DELETE") return send(res, 200, browserStore.deleteBookmark(id));
          return send(res, 405, { error: "method not allowed" });
        }
        if (r === "downloads") {
          if (m === "GET") return send(res, 200, browserStore.getDownloads());
          if (m === "POST") {
            const body = await readBody(req, 32 * 1024);
            if (body?.private === true) return send(res, 200, { skipped: true });
            return send(res, 200, { item: browserStore.recordDownload(body, { isPrivate: false }) });
          }
          if (m === "DELETE") {
            const body = await readBody(req, 16 * 1024).catch(() => ({}));
            const id = url.searchParams.get("id") || body?.id || null;
            const sinceRaw = url.searchParams.get("sinceMs") ?? body?.sinceMs;
            const sinceMs = sinceRaw !== null && sinceRaw !== undefined && sinceRaw !== "" ? Number(sinceRaw) : null;
            return send(res, 200, browserStore.deleteDownloads({ id, sinceMs, all: Boolean(body?.all) || (!id && sinceMs === null) }));
          }
          return send(res, 405, { error: "method not allowed" });
        }
        if (r === "downloads/open" && m === "POST") {
          const body = await readBody(req, 16 * 1024);
          const rawPath = String(body?.path || "").trim();
          const mode = body?.mode === "reveal" ? "reveal" : "open";
          if (!rawPath || !path.isAbsolute(rawPath)) return send(res, 400, { error: "absolute file path required" });
          if (isUncPath(rawPath)) return send(res, 400, { error: "network (UNC) paths are not allowed" }); // v1.3.35
          const resolved = path.resolve(rawPath);
          if (isUncPath(resolved)) return send(res, 400, { error: "network (UNC) paths are not allowed" });
          if (!fs.existsSync(resolved)) return send(res, 404, { error: "downloaded file no longer exists on disk" });
          if (mode === "open" && isBlockedTarget(resolved)) {
            return send(res, 403, { error: "executable downloads cannot be auto-launched; use Show in folder instead" });
          }
          const cmd = openCommand(mode === "reveal" ? "explorer" : "default", resolved);
          const launched = await launchOpen(cmd);
          return send(res, launched?.ok === false ? 500 : 200, { ok: launched?.ok !== false, mode, path: resolved });
        }
        if (r === "settings") {
          if (m === "GET") return send(res, 200, browserStore.getSettings());
          if (m === "PATCH" || m === "POST") {
            const body = await readBody(req, 64 * 1024);
            return send(res, 200, browserStore.updateSettings(body));
          }
          return send(res, 405, { error: "method not allowed" });
        }
        if (r === "save-mhtml" && m === "POST") {
          const body = await readBody(req, 16 * 1024 * 1024);
          const mhtml = typeof body?.mhtml === "string" ? body.mhtml : "";
          if (!mhtml) return send(res, 400, { error: "mhtml snapshot is empty" });
          const rawName = String(body?.name || "page").replace(/[^\w .-]/g, "_").trim().slice(0, 80) || "page";
          const fileName = rawName.toLowerCase().endsWith(".mhtml") ? rawName : `${rawName}.mhtml`;
          const cfgDir = browserStore.getSettings().settings.downloadsDir;
          const outDir = cfgDir && fs.existsSync(cfgDir) && fs.statSync(cfgDir).isDirectory() ? cfgDir : path.join(dataDir, "saved-pages");
          fs.mkdirSync(outDir, { recursive: true });
          const dest = path.join(outDir, fileName);
          fs.writeFileSync(dest, mhtml, "utf8");
          if (body?.private !== true) {
            browserStore.recordDownload({ name: fileName, url: body?.url || "", path: dest, state: "done", receivedBytes: Buffer.byteLength(mhtml), totalBytes: Buffer.byteLength(mhtml) }, { isPrivate: false });
          }
          return send(res, 200, { ok: true, name: fileName, path: dest });
        }
        if (r === "image-fetch" && m === "POST") {
          const body = await readBody(req, 16 * 1024);
          const img = await fetchSafeFavicon(body?.url, { ...faviconOptions, maxBytes: 8 * 1024 * 1024 });
          return send(res, 200, { ok: true, contentType: img.contentType, dataUrl: `data:${img.contentType};base64,${img.body.toString("base64")}` });
        }
        // ---- v1.3.16 Google Profile Badge, Unified Browser Import, and Encrypted Local Password Vault
        if (r === "profile") {
          if (m === "GET") return send(res, 200, { profile: browserStore.getGoogleProfile() });
          if (m === "POST" || m === "PATCH") {
            const body = await readBody(req, 16 * 1024);
            return send(res, 200, { profile: browserStore.setGoogleProfile(body) });
          }
          return send(res, 405, { error: "method not allowed" });
        }
        if (r === "import/detect" && m === "GET") {
          return send(res, 200, { browsers: detectInstalledBrowsers().map(({ profileDirs, ...pub }) => pub) });
        }
        if (r === "import" && m === "POST") {
          const body = await readBody(req, 32 * 1024);
          const summary = importFromBrowsers(browserStore, {
            browsers: Array.isArray(body?.browsers) ? body.browsers : null,
            bookmarks: body?.bookmarks !== false,
            history: body?.history !== false,
          });
          return send(res, 200, summary);
        }
        if (r === "vault" && m === "GET") {
          return send(res, 200, await passwordVault.listMeta({ q: url.searchParams.get("q") || "" }));
        }
        if (r === "vault/entry" && m === "POST") {
          const body = await readBody(req, 32 * 1024);
          return send(res, 200, { entry: await passwordVault.upsert(body) });
        }
        if (r.startsWith("vault/entry/") && m === "DELETE") {
          const id = decodeURIComponent(r.slice("vault/entry/".length));
          if (!id || id.includes("/")) return send(res, 400, { error: "invalid entry id" });
          return send(res, 200, await passwordVault.remove(id));
        }
        if (r === "vault/import-csv" && m === "POST") {
          const body = await readBody(req, 8 * 1024 * 1024);
          return send(res, 200, await passwordVault.importCsv(body?.csv ?? body?.content ?? "", { sourceLabel: body?.sourceLabel || "CSV import" }));
        }
        if (r === "vault/reveal" && m === "POST") {
          const body = await readBody(req, 8 * 1024);
          return send(res, 200, await passwordVault.reveal(String(body?.id || "")));
        }
        if (r === "vault/for-origin" && m === "POST") {
          const body = await readBody(req, 16 * 1024);
          const includeSecrets = body?.includeSecrets === true;
          return send(res, 200, await passwordVault.forOrigin(body?.url || body?.origin || "", { includeSecrets }));
        }
        return send(res, 404, { error: "not found" });
      }
      // ==== Routes: shutdown, storage, backup, live events and the web files ====
      // ---- v2.2.1 (DAT-02): authenticated bounded flush endpoint called by the desktop shell before process-tree exit
      if (m === "POST" && p === "/api/shutdown") {
        try { hygiene.stop(); } catch { /* v2.4.3: storage hygiene never runs on shutdown */ }
        void localImage.close(); // v2.8.4 (WRK-25): the render's process tree goes now, the shell gives this call 500 ms
        void jobRegistry.stopAll("shutdown"); // v2.6.0: parked and saved right here; the shell gives this call 500 ms, so never wait
        try { store.flushHandoffs?.(); } catch { /* best effort */ }
        try { store.flush?.(); } catch { /* best effort */ }
        try { browserStore.flush(); } catch { /* best effort (DAT-07): pending debounced browser_data.json write */ }
        return send(res, 200, { ok: true, flushed: true });
      }
      // ---- v2.4.3 Settings › Storage (DAT-09 / DAT-10): server-owned expiring preview plans; the client never sends paths
      if (m === "GET" && p === "/api/storage/summary") return send(res, 200, await hygiene.summary());
      if (m === "POST" && p === "/api/storage/clean") {
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, await hygiene.clean({ planId: body?.planId, categories: body?.categories, action: body?.action, confirm: body?.confirm === true }));
      }
      if (m === "POST" && p === "/api/storage/config")
        return send(res, 200, hygiene.setConfig(await readBody(req, 4 * 1024)));
      // ---- v2.0 Pass 1B: encrypted .hmdbackup export / inspect / staged restore + immutable snapshot folder sync
      if (m === "POST" && (p.startsWith("/api/backup/") || p.startsWith("/api/sync/"))) {
        const body = await readBody(req, 16 * 1024);
        try { browserStore.flush(); } catch { /* DAT-07: the backup reads browser_data.json from disk */ }
        try { store.flush?.(); if (!store.db && !fs.existsSync(path.join(dataDir, "state.json"))) store.save(); } catch { /* the backup reads the last saved copy */ }
        const vaultExport = () => passwordVault.exportForBackup();
        if (p === "/api/backup/export") {
          // v2.4.2 (DAT-03 / H1): streamed export; the response always carries includedAttachments + skippedAttachments
          // (an optional smaller maxAttachmentBytes ceiling is honoured, never a bigger one than BACKUP_ATT_MAX_BYTES)
          // v2.5.1: saved browser logins are exported only on an explicit opt-in (includeVault / includeLogins: true)
          // v2.4.3 (DAT-03 / DAT-10): still-referenced quarantined attachments are reconciled back before the export
          return send(res, 200, await createEncryptedBackup({ dataDir, outPath: body?.outPath, password: body?.password, includeVault: body?.includeVault === true || body?.includeLogins === true, appVersion: PKG.version, vaultExport, maxAttachmentBytes: body?.maxAttachmentBytes, collectAttachmentRefs: () => hygiene.collectRefs() }));
        }
        if (p === "/api/backup/inspect") { const r = inspectEncryptedBackup(body?.filePath); return send(res, r.valid ? 200 : 400, r); }
        if (p === "/api/backup/restore") {
          return send(res, 200, await stageEncryptedRestore({ dataDir, filePath: body?.filePath, password: body?.password, vaultImport: (v) => passwordVault.importFromBackup(v) }));
        }
        if (p === "/api/sync/publish") {
          return send(res, 200, await publishSyncForDataDir({ dataDir, db: store.db, syncDir: body?.syncDir, password: body?.password, includeVault: body?.includeVault === true, retain: body?.retain, appVersion: PKG.version, vaultExport, collectAttachmentRefs: () => hygiene.collectRefs() }));
        }
        if (p === "/api/sync/status")
          return send(res, 200, syncStatusForDataDir({ dataDir, syncDir: body?.syncDir, db: store.db }));
        return send(res, 404, { error: "not found" });
      }
      if (m === "GET" && p === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(`event: hello\ndata: ${JSON.stringify({ type: "hello", at: Date.now(), data: { protocol: store.getProtocol() } })}\n\n`);
        const curUpd = updates.status();
        if (curUpd.updateAvailable)
          res.write(`event: update_status\ndata: ${JSON.stringify({ type: "update_status", at: Date.now(), data: updateView(curUpd) })}\n\n`);
        const curProg = updateInstaller.progress();
        if (curProg && curProg.stage !== "idle") res.write(`event: update_progress\ndata: ${JSON.stringify({ type: "update_progress", at: Date.now(), data: curProg })}\n\n`);
        clients.add(res);
        const isNativeHost = url.searchParams.get("host") === "native-browser"; // v2.3: the main window that hosts the native Browser
        if (isNativeHost) nativeHosts.add(res);
        res.write(sseFrame("tool_cooldowns", toolCooldowns.snapshot())); // v2.8.4: right after a reconnect too
        for (const card of agentBrowser.listApprovals())
          res.write(sseFrame("agent_browser_approval", card)); // cards survive a reconnect
        for (const live of agentBrowser.listActive()) res.write(sseFrame("agent_browser_active", live)); // v2.4.1 Watch Agent pill survives a reconnect
        req.on("close", () => { clients.delete(res); nativeHosts.delete(res); });
        return;
      }
      if (p.startsWith("/api/")) return send(res, 404, { error: "not found" });

      // ---- static web/ ----
      if (m !== "GET" && m !== "HEAD") return send(res, 405, { error: "method not allowed" });
      const rel = decodeURIComponent(p === "/" ? "/index.html" : p);
      // The path is resolved first and compared after: a crafted address must not leave the web folder.
      const full = path.resolve(webDir, "." + rel);
      if (!full.startsWith(path.resolve(webDir) + path.sep)) return send(res, 403, { error: "forbidden" });
      if (rel === "/index.html") { // v1.2.3 Wave 2: zero-flash bootstrap (public UI look + layout only, never tokens / keys)
        return fs.readFile(full, "utf8", (err, html) => {
          if (err) return send(res, 404, { error: "not found" });
          let out = html;
          try { out = injectBootstrap(html, { ...uiBootstrap(store.state.settings), memAt: uiMemory.at(), quickLaunch: { dock: store.getQuickLaunch().dock, autoHide: store.getQuickLaunch().autoHide } }); } catch { /* serve the plain page */ }
          res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": SHELL_CSP });
          res.end(m === "HEAD" ? undefined : out);
        });
      }
      return await sendFileStream(req, res, full, { headers: { "content-type": MIME[path.extname(full).toLowerCase()] || "application/octet-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff" } });
    } catch (e) {
      send(res, e.status || 400, { error: String(e?.message || e) });
    }
  });

  // ==== Listen and close — resume what waited, and shut down in a safe order (DAT-02) ====
  const heartbeat = setInterval(() => {
    for (const c of clients) { try { c.write(": ping\n\n"); } catch { /* gone */ } }
  }, 15_000);
  heartbeat.unref();

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  boundPort = server.address().port;
  liveSync?.start();
  // v2.1.4: work interrupted by an update restart resumes once (the payload is cleared before anything is dispatched)
  setImmediate(() => {
    if (closed) return;
    try {
      const r = updateGate.resumeOnBoot({ stagedRestore });
      if (r) broadcast("update_resumed", r);
    } catch (e) { broadcast("error", { error: `update auto-resume failed: ${String(e?.message || e)}` }); }
  });
  workTimers?.start(); // v1.2.29: a timer that came due while HMD was closed / the PC slept fires right now
  if (storageHygiene !== false) hygiene.startSchedule(storageHygiene || {}); // v2.4.3: one .unref()'d weekly timer
  // v1.3.0: arm quota-reset auto-resume timer on startup if persisted quota-paused work exists.
  if (orchestrator.quotaPaused.size > 0 && ["full_tilt", "normal"].includes(store.getProtocol())) {
    scheduleResetWake();
  }
  const url = `http://${host}:${boundPort}`;

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await localImage.close();
      toolCooldowns.close();
      runners.configureLocalImage?.(null);
    } catch { /* best effort: v2.8.4 no render outlives the app */ }
    await Promise.race([jobRegistry.stopAll("shutdown"), new Promise((r) => setTimeout(r, 4000).unref?.())]); // v2.6.0: parked, resumed only by the user
    await Promise.race([media.close(), new Promise((r) => setTimeout(r, 4000).unref?.())]); // v2.11.0
    hive.close();
    appActions.close();
    hygiene.stop(); // v2.4.3: storage hygiene never runs on shutdown (DAT-02)
    clearInterval(heartbeat); clearTimeout(resetTimer); if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; } unsubRuns(); scheduler.stop();
    try { await workTimers?.stop(); } catch { /* best effort: v1.2.29 no dangling timer keeps Node alive */ }
    try { await liveSync?.stop(); } catch { /* best effort */ }
    try { voiceModels.close(); await sherpa.stop(); } catch { /* best effort: v1.2.34 never leave the hidden voice worker running */ }
    try {
      const prog = updateInstaller.progress?.();
      if (prog?.stage === "installing" || prog?.restart === true) updateGate?.syncCaptured?.();
    } catch { /* best effort */ }
    try { updateGate?.dispose?.(); } catch { /* prevent recover() during shutdown */ }
    try { updateInstaller.cancel(); } catch { /* no download running */ }
    chatImportStop = true; // a running auto-import stops at its next chunk (and saves what it already inserted)
    if (chatImportTimer) {
      clearTimeout(chatImportTimer);
      chatImportTimer = null;
      chatImportResolve?.(null);
    }
    if (browserImportTimer) {
      clearTimeout(browserImportTimer);
      browserImportTimer = null;
    }
    try { await chatImportDone; } catch { /* never rejects */ }
    clearInterval(syncTimer);
    syncTimer = null;
    // Writes before closes: the store may still hold unsaved changes, and it needs its open database to save them.
    try { store.flushHandoffs(); } catch { /* best effort */ }
    try { store.flush?.(); } catch { /* best effort: flush any pending debounced state write */ }
    try { browserStore.flush(); } catch { /* best effort (DAT-07): pending debounced browser_data.json write */ }
    try { store.close?.(); } catch { /* best effort: checkpoint & close SQLite WAL cleanly */ }
    metrics.close();
    try { await terminal.stopAll(); } catch { /* best effort */ }
    try { agentBrowser.close(); runners.configureAgentBrowser?.(null); } catch { /* best effort: v2.3 settle pending bridge calls */ }
    try { await v2.close(); } catch { /* best effort: v2.0 stop every running worktree preview */ }
    try {
      modelAutoRefresh?.stop();
      if (runners.configureCliLock && runnerLockOwned) runners.configureCliLock(null);
    } catch { /* best effort */ }
    for (const c of clients) { try { c.end(); } catch { /* gone */ } }
    clients.clear();
    nativeHosts.clear();
    // Windows keep their connections open for the next request, so they are cut below. Otherwise closing would wait for them.
    const closeP = new Promise((r) => server.close(() => r()));
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await closeP;
  };

  return { server, url, localImage, toolCooldowns, port: boundPort, accessToken: token, requireAuth: Boolean(token), store, stagedRestore, hygiene, installerPreset, chatImportDone, hive, jobRegistry, orchestrator, appActions, worktrees, checkpoints, updates, updateInstaller, scheduler, workTimers, telemetry, metrics, terminal, hardware, keystore, voice, voiceModels, sherpa, secretsReady, endNow, getDiscovery, broadcast, syncTick, scheduleResetWake, liveSync, agentBrowser, browserStore, close };
}

// ==== Run as a program — signals, the parent watch and the last flush ====
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  let shutdown = null;
  const app = await startServer({ requireAuth: true, requestExit: () => shutdown?.("update") });
  console.log(`Hivemind Desktop server listening on ${app.url}${app.requireAuth ? " (access token required)" : ""}`);
  if (!process.env.HIVEMIND_PARENT_PID && app.accessToken) {
    console.log(`Open in browser: ${app.url}/#token=${app.accessToken}`);
  }
  let stopping = false;
  shutdown = async (sig) => {
    if (stopping) return; stopping = true;
    console.log(`\n${sig}: stopping active runs, terminal and metrics helper, then closing server...`);
    const force = setTimeout(() => process.exit(1), 10_000); // never hang on shutdown
    force.unref();
    try { app.metrics.close(); } catch { /* ignore */ }
    void app.jobRegistry.stopAll("shutdown"); // v2.6.0: before killAll(), so nothing relaunches
    try { await Promise.race([realRunners.killAll(), new Promise((r) => setTimeout(r, 3000).unref?.())]); } catch { /* ignore */ }
    try { app.store.flush?.(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  // SIGHUP: console window closed / terminal hung up. SIGBREAK: Ctrl+Break on Windows. Both must clean up too.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
    try { process.on(sig, () => shutdown(sig)); } catch { /* signal not supported on this platform */ }
  }
  // Desktop shell: exit by ourselves if the parent (Tauri) process disappears without killing us.
  const parentPid = Number(process.env.HIVEMIND_PARENT_PID);
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const watch = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        clearInterval(watch);
        shutdown("parent exited");
      }
    }, 2000);
    watch.unref();
  }
  // Last resort for any other exit path: synchronously kill the GPU helper (it also exits by itself via its PID watchdog).
  process.on("exit", () => {
    try { app.store.flush?.(); } catch { /* ignore */ }
    try { app.store.close?.(); } catch { /* ignore */ }
    try { app.metrics.close(); } catch { /* ignore */ }
  });
}
