// v2.0.0 Integration Pass 1 — one modular router for every /api/v2/* route.
// server/index.mjs delegates here STRICTLY AFTER its Host / Origin / Sec-Fetch-Site / access-token checks, so nothing in
// this file re-implements auth. Every feature module is imported and instantiated lazily on first use (zero startup cost).
// Errors become a clean JSON `{ error }` (400 by default) — never a 500 with a stack trace.
//
// Owns: the paths below /api/v2, the proof-gate path, input limits and shapes, and the link between desktop cards and phone tickets.
// Does NOT own: any feature. Each route checks its input, calls the module that does the work, and sends the answer.
// Data flow: index.mjs gate -> handle -> route -> feature module -> JSON. The phone listener reaches the same calls by ticket.
// Partners: index.mjs (creates it), orchestrator.mjs, studio_services.mjs, remote_gateway.mjs, peer_collab.mjs, workflows.mjs.
// Rules: RMT-01, RMT-02, RMT-03, V2M-01, V2M-02, V2M-04, V2M-05, V2M-06, WRK-14, WRK-15, WRK-16, MTH-02, MTH-04, HIL-01, PST-01.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isUserVisibleThread } from "./state_store.mjs";
import { SEAT_TO_CLI, seatToCli, cliIdsFromWorkers, createCliLock } from "./cli_lock.mjs";
import { MAX_FOCUSED_FIXES, MAX_PIVOTS, productionGateOf } from "./production_gate.mjs";
import { PREDICATES } from "./methods.mjs";
import { createMediaRoutes } from "./media_routes.mjs";
import { METHODS_UPGRADE_PATH, registerMethodsUpgradeRoutes } from "./methods_upgrade.mjs";
export { METHODS_UPGRADE_PATH };

// ==== Fixed paths, page policies and small checks ====
const ID_SEG = "([A-Za-z0-9._:-]{1,128})";
const EMPTY_LEDGER = Object.freeze({
  byProject: [], byProvider: [], byModel: [], byTask: [],
  total: { events: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
});

// Remote Companion shell (read-only). The CSP header mirrors the <meta> CSP in web/remote_companion.html exactly.
const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
export const REMOTE_COMPANION_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const COMPANION_FILES = Object.freeze({
  "/api/v2/remote/companion": { file: "remote_companion.html", type: "text/html; charset=utf-8", csp: true },
  // The HTML loads `<script src="remote_companion.js">`, which resolves relative to /api/v2/remote/companion.
  "/api/v2/remote/remote_companion.js": { file: "remote_companion.js", type: "text/javascript; charset=utf-8", csp: false },
  "/api/v2/remote/companion.js": { file: "remote_companion.js", type: "text/javascript; charset=utf-8", csp: false },
});

/** v2.9.0: the production gate of one project. It sits beside the other project routes and is served by this router. */
export const PRODUCTION_GATE_PATH = /^\/api\/projects\/([A-Za-z0-9._:-]{1,128})\/production-gate(?:\/([a-z-]{1,24}))?(?:\/([A-Za-z0-9._-]{1,128})\/([1-9]))?$/;
const USER_CAPTURE_MAX_BODY = 28 * 1024 * 1024;
/** MTH-02: the exceptions a click on the card can ask for, with the rule each belongs to and what it may name. Nothing else is accepted. */
const USER_EXCEPTIONS = Object.freeze({
  capture_ladder_rung: { ruleId: "MTH-06", scope: "pillar" }, approved_playtest: { ruleId: "MTH-06", scope: "pillar" }, single_maker_connected: { ruleId: "MTH-07", scope: "pillar" },
  user_continue_unproven: { ruleId: "MTH-04", scope: "pillar" }, user_approved_greybox: { ruleId: "MTH-05", scope: "paths" }, registered_vector_or_hud: { ruleId: "MTH-05", scope: "paths" },
});

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const isUnc = (p) => typeof p === "string" && /^[\\/]{2}/.test(p.trim());

const REMOTE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// eslint-disable-next-line no-control-regex
const shortText = (v, n) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n) : "");
const DIFF_FILES_MAX = 200;

// ==== What a paired phone may see — names, counts and short questions ====
/**
 * v2.4 Wave C1: live git change summary for a project folder — repo-relative paths plus `+added / -removed` line
 * counts only (binary files have null counts, untracked files are flagged). Never file contents, never the absolute
 * folder path, never anything from inside `.env` or any other file. git runs through checkpoints.git() (execHiddenAsync).
 */
export async function liveDiffSummary(projectPath, { max = DIFF_FILES_MAX } = {}) {
  if (typeof projectPath !== "string" || !path.isAbsolute(projectPath) || isUnc(projectPath) || !fs.existsSync(projectPath))
    return [];
  const ck = await import("./checkpoints.mjs");
  const root = await ck.repoRoot(projectPath);
  if (!root) return [];
  const cap = Math.max(1, Math.min(Number(max) || DIFF_FILES_MAX, DIFF_FILES_MAX));
  const out = [];
  const head = await ck.headCommit(root);
  const tracked = await ck.git(["diff", "--numstat", "--no-renames", "--no-color", ...(head ? ["HEAD"] : ["--cached"]), "--"], { cwd: root, timeout: 15_000 });
  if (tracked.ok) {
    for (const line of tracked.stdout.split(/\r?\n/)) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!m) continue;
      const bin = m[1] === "-" || m[2] === "-";
      out.push({ path: shortText(m[3], 300), added: bin ? null : Number(m[1]), removed: bin ? null : Number(m[2]), binary: bin, untracked: false });
      if (out.length >= cap) return out;
    }
  }
  const untracked = await ck.git(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root, timeout: 15_000 });
  if (untracked.ok) {
    for (const f of untracked.stdout.split("\0")) {
      if (!f) continue;
      out.push({ path: shortText(f, 300), added: null, removed: null, binary: false, untracked: true });
      if (out.length >= cap) break;
    }
  }
  return out;
}

/** v2.4: pending Queen Bee choice cards (most recently updated threads first) — [{ threadId, messageId, card }]. */
function pendingQuestionCards(store, { maxThreads = 40 } = {}) {
  const threads = (Array.isArray(store?.state?.threads) ? store.state.threads : []).filter((t) => isUserVisibleThread(t) && typeof t.id === "string")
    .slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)).slice(0, maxThreads);
  const out = [];
  for (const t of threads) {
    let msgs = [];
    try { msgs = store.getMessages?.(t.id) || []; } catch { msgs = []; }
    for (const m of msgs.slice(-40)) {
      const q = m?.meta?.questions;
      if (q?.status === "pending" && typeof q.id === "string" && REMOTE_ID_RE.test(q.id) && Array.isArray(q.items) && q.items.length)
        out.push({ threadId: t.id, messageId: m.id, card: q });
    }
  }
  return out;
}

/**
 * Read-only, metadata-only view of app state for paired Remote Companion devices. Never exposes chats, settings,
 * vault, paths or providers' credentials — a busy flag, the active bees' name / status / short task, the active
 * project's changed-file stats (repo-relative paths + line counts only), short pending choice-card questions (so a
 * paired phone can answer them) and the honest Web Push state.
 */
export function remoteStateProvider(store, { diffSummary = liveDiffSummary, webPush = null, quotaSnapshot = null } = {}) {
  const workers = () => (Array.isArray(store?.state?.workers) ? store.state.workers : []).filter((w) => w && typeof w === "object");
  return {
    status() {
      const active = workers().filter((w) => w.status === "working");
      const questions = pendingQuestionCards(store).slice(0, 10).map(({ card }) => ({
        id: card.id,
        question: shortText(card.items[0]?.question, 200),
        options: (Array.isArray(card.items[0]?.options) ? card.items[0].options : []).slice(0, 8).map((o) => shortText(String(o ?? ""), 80)).filter(Boolean),
        more: card.items.length > 1 ? card.items.length - 1 : 0,
      }));
      let push = null;
      try { push = typeof webPush === "function" ? webPush() : null; } catch { push = null; }
      return {
        running: active.length > 0, activeBees: active.length, summary: active.length ? `${active.length} bee${active.length === 1 ? "" : "s"} working` : "Idle",
        questions,
        webPush: { enabled: push?.enabled === true, delivering: push?.delivering === true, mode: push?.mode === "opt-in-push" ? "opt-in-push" : "lan-polling" },
        ...remoteQuotas(quotaSnapshot),
      };
    },
    bees() {
      return workers().filter((w) => w.status === "working" && w.role !== "queen").slice(-50).map((w) => ({
        id: shortText(String(w.id ?? ""), 128), name: shortText(w.name, 60) || "bee", state: shortText(w.status, 30), task: shortText(w.task, 200),
      }));
    },
    async diffs() {
      const pid = store?.state?.activeProjectId;
      const proj = pid ? store?.getProject?.(pid) : null;
      if (!proj?.path) return [];
      try { return await diffSummary(proj.path); } catch { return []; }
    },
  };
}

/** v2.4 Wave C2: the non-secret quota snapshot a paired machine may pull for multi-machine pooling (percentages only). */
function remoteQuotas(quotaSnapshot) {
  if (typeof quotaSnapshot !== "function") return {};
  try {
    const q = quotaSnapshot();
    if (!q || typeof q.machineId !== "string" || !q.providers || typeof q.providers !== "object") return {};
    const providers = {};
    for (const [id, v] of Object.entries(q.providers).slice(0, 32)) {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || !v || typeof v !== "object") continue;
      const pct = (x) => (Number.isFinite(Number(x)) && x !== null ? Math.max(0, Math.min(100, Number(x))) : null);
      providers[id] = { weeklyPct: pct(v.weeklyPct), fiveHourPct: pct(v.fiveHourPct), activeBees: Math.max(0, Math.floor(Number(v.activeBees) || 0)) };
    }
    return { quotas: { machineId: q.machineId, label: shortText(q.label, 40) || "Machine", updatedAt: Number(q.updatedAt) || Date.now(), providers } };
  } catch { return {}; }
}

/** v2.4 Wave C2: the CSP an enabled v2 plugin's frame document is served with (no network, opaque sandboxed origin). */
export const PLUGIN_FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; sandbox allow-scripts";
/** Body cap for POST /api/v2/plugins/install (manifest JSON + its text files). */
export const PLUGIN_INSTALL_MAX_BODY = 1536 * 1024;

// ==== Web Push — off by default, keys and subscriptions stay on this PC (docs/V2_REMOTE_SECURITY_SPEC.md §6, RMT-02) ====
export const WEB_PUSH_FILE = "remote_web_push.json";
export const WEB_PUSH_MAX_SUBSCRIPTIONS = 10;
export const WEB_PUSH_REQUIREMENTS = Object.freeze([
  "HTTPS with a certificate your phone trusts (the LAN companion listener is plain HTTP)",
  "VAPID keys (generated here; the private key never leaves this computer)",
  "outbound calls to your browser vendor's push service (Apple, Google or Mozilla)",
]);
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

/** A fresh P-256 VAPID key pair: public key as base64url uncompressed point (what PushManager wants), private as PKCS#8 PEM. */
export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { publicKey: raw.toString("base64url"), privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) };
}

/** Validate a PushSubscription JSON ({ endpoint: https URL, keys: { p256dh, auth } }); returns a clean copy or null. */
export function cleanPushSubscription(sub) {
  if (!sub || typeof sub !== "object") return null;
  const endpoint = typeof sub.endpoint === "string" ? sub.endpoint.trim() : "";
  let u;
  try { u = new URL(endpoint); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || endpoint.length > 2048) return null;
  const p256dh = sub.keys?.p256dh;
  const auth = sub.keys?.auth;
  if (typeof p256dh !== "string" || !B64URL_RE.test(p256dh) || p256dh.length > 200) return null;
  if (typeof auth !== "string" || !B64URL_RE.test(auth) || auth.length > 100) return null;
  return { endpoint: u.href, keys: { p256dh, auth } };
}

function createWebPushConfig(dataDir) {
  const file = path.join(dataDir, WEB_PUSH_FILE);
  const cfg = { enabled: false, vapidPublicKey: null, vapidPrivateKeyPem: null, subscriptions: [], updatedAt: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object") {
      cfg.enabled = raw.enabled === true;
      if (typeof raw.vapidPublicKey === "string" && B64URL_RE.test(raw.vapidPublicKey) && typeof raw.vapidPrivateKeyPem === "string") {
        cfg.vapidPublicKey = raw.vapidPublicKey;
        cfg.vapidPrivateKeyPem = raw.vapidPrivateKeyPem;
      }
      cfg.subscriptions = (Array.isArray(raw.subscriptions) ? raw.subscriptions : []).map(cleanPushSubscription).filter(Boolean).slice(0, WEB_PUSH_MAX_SUBSCRIPTIONS);
      cfg.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : null;
    }
  } catch { /* missing / corrupt: off by default */ }
  const save = () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...cfg }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  /** Public view: never the private key, never subscription endpoints / keys. */
  const view = () => {
    const hasKeys = Boolean(cfg.vapidPublicKey && cfg.vapidPrivateKeyPem);
    return {
      enabled: cfg.enabled, hasKeys, vapidPublicKey: hasKeys ? cfg.vapidPublicKey : null, subscriptionCount: cfg.subscriptions.length,
      delivering: false, mode: cfg.enabled ? "opt-in-push" : "lan-polling", requirements: [...WEB_PUSH_REQUIREMENTS],
      status: cfg.enabled
        ? `Opt-in Web Push is on${hasKeys ? " and its VAPID keys are ready" : ""}, but nothing is pushed from plain LAN mode: browsers only allow push subscriptions on an HTTPS page with a trusted certificate. Your phone keeps polling every 5 seconds.`
        : "Off (default). Plain LAN mode stays 100% offline and your phone polls every 5 seconds.",
      updatedAt: cfg.updatedAt,
    };
  };
  return {
    view,
    update(b = {}) {
      if (b.enabled !== undefined && typeof b.enabled !== "boolean") throw httpError(400, "enabled must be true or false");
      if (typeof b.enabled === "boolean") cfg.enabled = b.enabled;
      if ((cfg.enabled && !cfg.vapidPublicKey) || b.regenerateKeys === true) {
        const k = generateVapidKeys();
        cfg.vapidPublicKey = k.publicKey;
        cfg.vapidPrivateKeyPem = k.privateKeyPem;
        cfg.subscriptions = []; // subscriptions are bound to the old public key
      }
      if (b.subscription !== undefined) {
        if (!cfg.enabled) throw httpError(409, "turn on Opt-in Web Push first");
        const sub = cleanPushSubscription(b.subscription);
        if (!sub) throw httpError(400, "subscription must be { endpoint: https URL, keys: { p256dh, auth } }");
        cfg.subscriptions = [...cfg.subscriptions.filter((x) => x.endpoint !== sub.endpoint), sub].slice(-WEB_PUSH_MAX_SUBSCRIPTIONS);
      }
      if (b.clearSubscriptions === true) cfg.subscriptions = [];
      cfg.updatedAt = Date.now();
      save();
      return view();
    },
  };
}

// ==== CLI names, lazy loading and run limits ====
/**
 * v2.4 / v2.5.0: worker records -> the watched CLIs busy right now (CLI auto-update never touches a busy CLI). The ONE
 * seat -> CLI map is SEAT_TO_CLI in server/cli_lock.mjs (gclaude / gemini run on agy, claude / fable on claude).
 * runners.listRuns() records are normalized separately by the shared cliLock (they carry no status field).
 */
export { SEAT_TO_CLI, seatToCli };
export function activeCliIdsFromWorkers(workers) { return cliIdsFromWorkers(workers); }

/** v2.5.0: the three independent Settings › CLI & Model Updates toggles. */
export const CLI_UPDATE_TOGGLES = Object.freeze(["autoUpdateClis", "autoReconcileLocal", "autoRefreshModels"]);

/** Memoize an async factory so the module import + instantiation happens exactly once, on first call. */
function lazy(factory) {
  let p = null;
  return () => (p ||= Promise.resolve().then(factory).catch((e) => { p = null; throw e; }));
}

/**
 * claimRegistry / noteBoard: the orchestrator's LIVE claim registry and handoff note board (or getters returning them),
 * so GET /api/v2/claims and /api/v2/notes show what the bees really hold. Isolated unit tests may omit them; the router
 * then falls back to its own empty instances.
 */
export const WORKFLOW_RUN_TRACK_MS = 5000;
export const WORKFLOW_RUN_MAX_MS = 6 * 3600_000;

// ==== The router — every module is loaded on its first use ====
/**
 * v2.4 Wave C1: orchestrator / scheduler (objects or getters) wire real workflow runs + schedules and the Remote
 * Companion approve / deny / answer / stop handlers. activeWorkerClis() -> Set of watched CLI ids busy right now.
 */
export function createV2Router({ hive = null, wizard = null, media = null, sendFileStream = null, authOn = undefined, dataDir, store = null, send, readBody, claimRegistry = null, noteBoard = null, orchestrator = null, scheduler = null, activeWorkerClis = null, accountStore = null, localQuotaSnapshot = null, readPlanned = null, pluginFrameToken = null, fetchImpl = null, getDiscovery = null, cliLock = null, modelUpdates = null, cliPlugins = null } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("createV2Router needs a dataDir");
  if (typeof send !== "function" || typeof readBody !== "function")
    throw new Error("createV2Router needs send + readBody");

  // Set first thing in close(). New requests, the CLI timer and the run tracker look at it before they start anything.
  let closed = false;
  let mediaRoutes = null; // v2.11.0, made on the first Media Studio call
  let previewsLoaded = null; // set once the preview manager exists, so close() never imports anything

  const workflows = lazy(async () => {
    const m = await import("./workflows.mjs");
    return { m, store: new m.WorkflowStore({ dataDir }) };
  });
  const bootAt = Date.now();
  const previews = lazy(async () => {
    const m = await import("./worktree_preview.mjs");
    previewsLoaded = m.createPreviewManager();
    return previewsLoaded;
  });
  const live = (x) => { try { return (typeof x === "function" ? x() : x) || null; } catch { return null; } };
  const handoff = async () => { // v2.3: the orchestrator's live registry / board first; empty fallbacks only when none was passed in
    const claims = live(claimRegistry);
    const notes = live(noteBoard);
    if (claims && notes) return { claims, notes };
    const fb = await handoffFallback();
    return { claims: claims || fb.claims, notes: notes || fb.notes };
  };
  const handoffFallback = lazy(async () => {
    const m = await import("./handoff_notes.mjs");
    return { claims: m.createClaimRegistry(), notes: m.createHandoffNoteBoard() };
  });
  const batch = lazy(() => import("./batch_planner.mjs"));
  let cliLoaded = null; // the watcher once created (close() stops its timer without importing anything)
  // v2.5.0 (V2M-04): ONE shared per-CLI lock (server/index.mjs passes the instance its runners use; isolated tests get one
  // that reads store.state.workers). Updates / installs hold it; bees wait for it.
  const lock = cliLock && typeof cliLock.withLock === "function" && typeof cliLock.holder === "function" ? cliLock : createCliLock({ getWorkers: () => store?.state?.workers });
  // v2.5.0 (#17): Cursor / Grok live in discovery's `extraClis` — look a binary up in BOTH maps so they are refreshable too
  const cliPath = async (id) => { try { const d = typeof getDiscovery === "function" ? await getDiscovery() : null; return (await import("./discovery.mjs")).cliBinaryPath(d, id); } catch { return null; } };
  const cliWatcher = lazy(async () => {
    cliLoaded = (await import("./cli_watcher.mjs")).createCliWatcher({
      dataDir, cliLock: lock, resolveExePath: cliPath,
      onUpdated: (id, info) => {
        try { modelUpdates?.onCliUpdated?.(id, info); } catch { /* cache invalidation is best effort */ }
        try {
          cliPlugins?.markStale?.(id);
        } catch { /* v2.5.0: that CLI's plugin snapshot is stale (re-probed on demand) */ }
      },
    });
    return cliLoaded;
  });
  const activeClis = () => {
    try {
      if (typeof activeWorkerClis === "function") return activeWorkerClis() || new Set();
    } catch { /* fall through */ }
    return lock.busy();
  };
  const settingsToggle = (k) => store?.state?.settings?.[k] !== false;
  // v2.4 Wave C2: the SAME pool instance the orchestrator picks run accounts from (server/index.mjs passes it in)
  const accounts = lazy(async () => accountStore || (await import("./account_pool.mjs")).createAccountStore({ dataDir }));
  const accountMod = lazy(() => import("./account_pool.mjs"));
  // ==== Shared services — quota of other PCs, plugins, ad blocker, remote and peers ====
  // Multi-machine quota snapshots: loaded synchronously on first use (GET /api/state reads them too).
  let machinesStore = null;
  let machinesMod = null;
  const machines = () => {
    if (!machinesStore && machinesMod) machinesStore = machinesMod.createMachineQuotaStore({ dataDir });
    return machinesStore;
  };
  const machineLabel = () => shortText(String(store?.state?.settings?.machineLabel || ""), 40) || "This machine";
  /** This machine's exportable snapshot: { machineId, label, updatedAt, providers: { id: { weeklyPct, fiveHourPct, activeBees } } }. */
  const localSnapshot = () => {
    const ms = machines();
    let q = null;
    try { q = typeof localQuotaSnapshot === "function" ? localQuotaSnapshot() : null; } catch { q = null; }
    return { machineId: ms ? ms.localMachineId() : "local", label: machineLabel(), updatedAt: Number(q?.updatedAt) || Date.now(), providers: q?.providers && typeof q.providers === "object" ? q.providers : {} };
  };
  /** combineMachineQuotas() over this machine + every synced machine (stale ones flagged, excluded from the max). */
  function machineQuotas() {
    if (!machinesMod) return { machines: [], providers: {} };
    try {
      const remote = machines().list();
      const local = localSnapshot();
      return {
        localMachineId: local.machineId,
        machines: remote.map((m) => ({ machineId: m.machineId, label: m.label, updatedAt: m.updatedAt, source: m.source, stale: Date.now() - m.updatedAt > machinesMod.MACHINE_STALE_MS })),
        providers: machinesMod.combineMachineQuotas([local, ...remote], { staleMs: machinesMod.MACHINE_STALE_MS }),
      };
    } catch { return { machines: [], providers: {} }; }
  }
  const machinesReady = accountMod().then((m) => { machinesMod = m; }).catch(() => {});
  const fetchFn = () => (typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch);
  const plugins = lazy(async () => (await import("./plugins.mjs")).createPluginRegistry({ dataDir }));
  const adblockFile = path.join(dataDir, "adblock.json");
  const adblock = lazy(async () => {
    const engine = (await import("./adblock_rules.mjs")).createAdblockEngine();
    try { engine.load(fs.readFileSync(adblockFile, "utf8")); } catch { /* first run: built-in defaults */ }
    return engine;
  });
  const saveAdblock = (engine) => {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${adblockFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(engine.toJSON(), null, 2) + "\n", "utf8");
    fs.renameSync(tmp, adblockFile);
  };
  // Remote Companion: stores are created on first use; the standalone listener is created only on POST /remote/start.
  let remoteGateway = null; // createRemoteGatewayServer instance once started (close() stops it without importing)
  const remote = lazy(async () => {
    const m = await import("./remote_gateway.mjs");
    const r = {
      m,
      pairing: m.createPairingManager(),
      devices: m.createDeviceTokenStore({ dataDir }),
      approvals: m.createCommandApprovalStore(),
      audit: m.createAuditLogger(path.join(dataDir, "remote_audit.jsonl")),
      webPush: createWebPushConfig(dataDir),
    };
    // v2.4: every desktop permission card also becomes a SHA-256-bound single-use approval ticket (retired the moment
    // the desktop resolves the card), so a paired phone with the approve scope resolves the SAME card.
    const o = orch();
    if (o && typeof o.onPermissionChange === "function" && !unsubPermissions) {
      unsubPermissions = o.onPermissionChange((evt) => {
        try {
          if (evt?.type === "offered" && evt.permission?.status === "pending")
            issueTicket(r, evt.threadId, evt.messageId, evt.permission);
          else if (evt?.type === "resolved") retireCard(r, evt.messageId, evt.status);
        } catch { /* a ticket problem never breaks the desktop card */ }
      });
    }
    return r;
  });
  const remoteStatus = (r) => {
    const gw = remoteGateway?.isListening() ? remoteGateway.status() : null;
    const paired = r.devices.list().filter((d) => !d.revokedAt).length;
    const pinExp = gw ? r.pairing.activeExpiresAt() : null;
    return {
      enabled: !!gw, host: gw?.host ?? null, port: gw?.port ?? null, url: gw?.url ?? null, lanUrls: gw?.lanUrls ?? [],
      pairedCount: paired, deviceCount: paired, pendingApprovals: r.approvals.listPending().length,
      activePinExpiresAt: pinExp, pairingActive: pinExp !== null,
    };
  };
  const publicDevice = (d) => ({ id: d.deviceId, label: d.label, createdAt: d.createdAt, permissions: [...(d.scopes || [])], revoked: !!d.revokedAt });
  const orch = () => live(orchestrator);
  const sched = () => live(scheduler);

  // ==== Desktop card and phone ticket — one decision for both (docs/V2_REMOTE_SECURITY_SPEC.md §5, RMT-01) ====
  let unsubPermissions = null;
  const permTickets = new Map(); // ticketId -> { threadId, messageId, spec }
  const ticketByCard = new Map(); // permission card messageId -> ticketId
  function permissionSpec(threadId, messageId, perm) {
    const th = store?.getThread?.(threadId);
    const proj = th?.projectId ? store?.getProject?.(th.projectId) : null;
    return {
      command: "hivemind-permission",
      args: [shortText(String(perm?.kind ?? ""), 40) || "permission", shortText(perm?.label, 160) || "Permission request", `thread:${threadId}`, `card:${messageId}`],
      cwd: shortText(proj?.name, 80) || "chat", // a label, never a local path
    };
  }
  function cardPending(threadId, messageId) {
    try {
      return (store?.getMessages?.(threadId) || []).some((m) => m?.id === messageId && m?.meta?.permission?.status === "pending");
    } catch {
      return false;
    }
  }
  function issueTicket(r, threadId, messageId, perm) {
    if (typeof threadId !== "string" || typeof messageId !== "string" || ticketByCard.has(messageId)) return null;
    const spec = permissionSpec(threadId, messageId, perm);
    const t = r.approvals.create({ ...spec, reason: shortText(perm?.detail || perm?.label, 400) });
    permTickets.set(t.id, { threadId, messageId, spec });
    ticketByCard.set(messageId, t.id);
    return t;
  }
  function retireCard(r, messageId, status) {
    const id = ticketByCard.get(messageId);
    if (!id) return;
    ticketByCard.delete(messageId);
    permTickets.delete(id);
    const t = r.approvals.get(id);
    if (t?.status === "pending")
      r.approvals.decide(id, { decision: status === "allowed" ? "approve" : "deny", deviceId: "desktop", binding: t.binding });
  }
  /** Retire tickets whose card was resolved / deleted; re-issue a fresh ticket when a still-pending card's ticket expired. */
  function refreshTickets(r) {
    const pendingIds = new Set(r.approvals.listPending().map((t) => t.id));
    for (const [messageId, id] of [...ticketByCard]) {
      const link = permTickets.get(id);
      if (!link || !cardPending(link.threadId, messageId)) {
        retireCard(r, messageId, "denied");
        continue;
      }
      if (!pendingIds.has(id)) {
        ticketByCard.delete(messageId);
        permTickets.delete(id);
        const perm = (store?.getMessages?.(link.threadId) || []).find((m) => m?.id === messageId)?.meta?.permission;
        if (perm) issueTicket(r, link.threadId, messageId, perm);
      }
    }
  }
  /** Cards offered before the remote module loaded (bounded scan of the most recently updated threads). */
  function scanPendingPermissions(r) {
    const threads = (Array.isArray(store?.state?.threads) ? store.state.threads : []).filter((t) => isUserVisibleThread(t) && typeof t.id === "string")
      .slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)).slice(0, 100);
    for (const t of threads) {
      let msgs = [];
      try { msgs = store.getMessages?.(t.id) || []; } catch { msgs = []; }
      for (const m of msgs.slice(-40))
        if (m?.meta?.permission?.status === "pending" && !ticketByCard.has(m.id))
          issueTicket(r, t.id, m.id, m.meta.permission);
    }
    refreshTickets(r);
  }
  /** Apply an approve / deny decision on the exact desktop card the ticket was issued for (consumed exactly once). */
  async function applyTicketDecision(r, ticket, decision, deviceId) {
    const link = permTickets.get(ticket?.id);
    if (!link) return { ok: false, reason: "not_linked" };
    // Unlinked before the decision runs, so a second tap finds nothing to decide.
    permTickets.delete(ticket.id);
    ticketByCard.delete(link.messageId);
    const o = orch();
    if (!o?.respondPermission) return { ok: false, reason: "not_available" };
    if (decision === "approve") {
      const c = r.approvals.consume(ticket.id, link.spec); // spec §5: the executor consumes with the exact bound command
      r.audit.log("command_consumed", { ticketId: ticket.id, deviceId, ok: c.ok, reason: c.ok ? undefined : c.reason });
      if (!c.ok) return { ok: false, reason: c.reason };
    }
    try {
      await o.respondPermission(link.threadId, link.messageId, decision === "approve" ? "once" : "deny");
      return { ok: true };
    } catch (e) { return { ok: false, reason: shortText(String(e?.message || e), 80) || "failed" }; }
  }
  async function answerQuestion({ id, answer }) {
    const o = orch();
    if (!o?.respondQuestions) return { ok: false, reason: "not_available" };
    const hit = pendingQuestionCards(store, { maxThreads: 200 }).find((x) => x.card.id === id);
    if (!hit) return { ok: false, reason: "not_found" };
    const text = String(answer ?? "").replace(/\s+/g, " ").trim().slice(0, 4000);
    if (!text) return { ok: false, reason: "invalid_answer" };
    const answers = hit.card.items.map((q, i) => {
      if (i !== 0) return {};
      return Array.isArray(q.options) && q.options.includes(text) ? { selected: [text] } : { other: text };
    });
    try {
      await o.respondQuestions(hit.threadId, hit.messageId, { answers });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: shortText(String(e?.message || e), 80) || "failed" };
    }
  }
  async function stopBee({ id }) {
    const o = orch();
    if (!o?.stopWorker) return { ok: false, reason: "not_available" };
    const bee = (Array.isArray(store?.state?.workers) ? store.state.workers : []).find((w) => w?.id === id && w.status === "working" && w.role !== "queen");
    if (!bee) return { ok: false, reason: "not_found" };
    try {
      const res = await o.stopWorker(id, { reason: "remote" });
      return res?.ok === false ? { ok: false, reason: "stop_failed" } : { ok: true };
    } catch { return { ok: false, reason: "stop_failed" }; }
  }

  // ==== Saved workflows — runs as normal messages, times in the one scheduler (WRK-14) ====
  let runTracker = null;
  function ensureRunTracker() {
    if (runTracker || closed) return;
    runTracker = setInterval(() => { settleRuns().catch(() => {}); }, WORKFLOW_RUN_TRACK_MS);
    runTracker.unref?.();
  }
  /** Settle running runs: done once the run's thread is idle with an empty queue; failed on timeout / app restart. */
  async function settleRuns(now = Date.now()) {
    const wf = await workflows();
    const running = wf.store.runningRuns();
    if (!running.length) {
      if (runTracker) {
        clearInterval(runTracker);
        runTracker = null;
      }
      return 0;
    }
    const o = orch();
    let settled = 0;
    for (const r of running) {
      let status = null;
      let summary = "";
      if (r.startedAt < bootAt) { status = "failed"; summary = "interrupted: Hivemind restarted before this run finished"; }
      else if (now - r.startedAt > WORKFLOW_RUN_MAX_MS) {
        status = "failed";
        summary = "timed out";
      } else if (r.threadId && o && now - r.startedAt >= 1500) {
        const busy = Boolean(o.isThreadBusy?.(r.threadId)) || Number(o.activeWorkerCount?.(r.threadId) || 0) > 0;
        const queued = (o.listQueue?.(r.threadId) || []).length;
        if (!busy && !queued) {
          status = "done";
          summary = `${r.stepCount} step${r.stepCount === 1 ? "" : "s"} finished in the run's chat`;
        }
      }
      if (status) {
        try {
          wf.store.finishRun(r.id, { status, summary });
          settled++;
        } catch { /* already finished */ }
      }
    }
    return settled;
  }
  async function runWorkflow(workflowId, { trigger = "manual", threadId = null, values = {} } = {}) {
    const wf = await workflows();
    if (!wf.store.get(workflowId)) return { ok: false, status: 404, error: "workflow not found" };
    const o = orch();
    if (!o?.submitMessage || !store?.addThread)
      return { ok: false, status: 409, error: "workflow runs need the desktop orchestrator" };
    if (threadId !== null && threadId !== undefined && threadId !== "" && !store.getThread?.(threadId))
      return { ok: false, status: 404, error: "thread not found" };
    // v2.9.0 (MTH-04): a saved workflow is automated work, also when its chat is pinned to one model and never reaches runWorkers()
    const gateFor = productionGateOf(store).admit({ projectId: (threadId && store.getThread?.(threadId)?.projectId) || wf.store.get(workflowId).projectId || store.state?.activeProjectId || null, kind: "workflow" });
    if (!gateFor.ok) return { ok: false, status: 409, error: gateFor.reason, code: gateFor.code };
    const r = await wf.m.executeWorkflowRun({
      store: wf.store, workflowId, threadId: threadId || null, values, trigger,
      createThread: (t) => store.addThread(t),
      submitMessage: (tid, payload) => {
        const sub = o.submitMessage(tid, payload);
        if (sub?.error) throw new Error(String(sub.error));
        return sub;
      },
    });
    if (r.ok) ensureRunTracker();
    return r;
  }
  const linkedTask = (workflowId) => {
    const s = sched();
    return s ? s.list().find((t) => t.workflowId === workflowId) || null : null;
  };
  function decorateWorkflow(wf, w) {
    const t = linkedTask(w.id);
    const last = wf.store.listRuns({ workflowId: w.id, limit: 1 })[0] || null;
    return {
      ...w,
      scheduledTask: t ? { id: t.id, enabled: t.enabled === true, nextRunAt: t.nextRunAt ?? null, schedule: t.schedule, running: t.running === true, lastStatus: t.lastStatus ?? null } : null,
      lastRun: last ? { id: last.id, status: last.status, trigger: last.trigger, threadId: last.threadId ?? null, startedAt: last.startedAt, finishedAt: last.finishedAt, summary: last.summary || "" } : null,
    };
  }
  /** Create / update / remove the scheduled task that runs this workflow (visible + manageable in the Scheduled panel). */
  function linkSchedule(wf, w, raw, { enabled } = {}) {
    const s = sched();
    if (!s) throw httpError(409, "the scheduler is not available");
    const existing = linkedTask(w.id);
    const remove = raw === null || raw?.remove === true || raw?.kind === "manual" || raw?.kind === "off";
    if (remove) {
      if (existing) s.remove(existing.id);
      return null;
    }
    const schedule = raw === undefined ? null : wf.m.toSchedulerSchedule(raw);
    const on = typeof enabled === "boolean" ? enabled : typeof raw?.enabled === "boolean" ? raw.enabled : (existing ? existing.enabled !== false : true);
    const projectId = w.projectId && store?.getProject?.(w.projectId) ? w.projectId : null;
    const base = { title: `Workflow: ${w.name}`.slice(0, 120), prompt: `Runs the saved workflow "${w.name}" (${w.steps.length} step${w.steps.length === 1 ? "" : "s"}).`, workflowId: w.id, projectId };
    if (existing) return s.update(existing.id, { ...base, ...(schedule ? { schedule } : {}), enabled: on });
    if (!schedule) throw httpError(400, "choose a schedule (cron, interval, daily or weekly)");
    return s.create({ ...base, schedule, enabled: on });
  }
  // ==== Peers, and the two short answers every route uses ====
  const peers = lazy(async () => {
    const m = await import("./peer_collab.mjs");
    return { m, registry: m.createPeerProjectRegistry({ dataDir }), sync: m.createPeerSyncState({ dataDir }) };
  });
  // v2.4 Wave C2 (RMT-03): the opt-in peer listener exists ONLY after the user starts it (POST /api/v2/peers/sync/start).
  let peerServer = null;
  const peerLabel = () => shortText(String(store?.state?.settings?.machineLabel || ""), 40) || "Hivemind peer";
  const peerSyncView = (pc) => ({ listener: peerServer ? peerServer.status() : { listening: false, host: null, port: null, lan: false, url: null, lanUrls: [] }, ...pc.sync.view() });
  const dbStore = lazy(() => import("./db_store.mjs"));

  const body = (req, limit = 64 * 1024) => readBody(req, limit);
  const ok = (res, obj, status = 200) => { send(res, status, obj); return true; };

  // ==== Routes: Guided Project Creator ====
  /**
   * v2.7.0 Guided Project Creator. Every POST is one user click. Closing the dialog drops the request, which also stops
   * the AI run it started.
   */
  async function wizardRoute(req, res, action) {
    if (!wizard) throw httpError(404, "The Guided Project Creator is not available");
    if (req.method === "GET" && action === "meta") return ok(res, await wizard.meta());
    if (req.method !== "POST") return false;
    const input = async (limit) => {
      const v = await body(req, limit);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw httpError(400, "a JSON object is required");
      return v;
    };
    if (action === "check-target") return ok(res, wizard.checkTarget(await input()));
    if (action === "upload")
      return ok(res, wizard.uploadConcept(await input(36 * 1024 * 1024))); // one 25 MB picture as base64
    if (action === "scaffold") return ok(res, await wizard.scaffold(await input(256 * 1024)), 201);
    if (action === "method-approve")
      return ok(res, wizard.approveMethod(await input(256 * 1024))); // v2.9.0: the user's click on Approve & Lock Method
    if (action !== "questions" && action !== "concept" && action !== "method") return false;
    const { typeId, slotId, name, answers, followUps, approvedConcepts, customPrompt, backend } = await input(256 * 1024);
    const gone = new AbortController();
    const onClose = () => { if (!res.writableEnded) gone.abort(); };
    res.on("close", onClose);
    try {
      const r = action === "method" ? await wizard.investigateMethod({ typeId, name, answers, followUps, approvedConcepts, signal: gone.signal }) : action === "questions" ? await wizard.generateFollowUps({ typeId, answers, signal: gone.signal }) : await wizard.generateConcept({ typeId, slotId, answers, customPrompt, backend, signal: gone.signal });
      return res.destroyed ? true : ok(res, r);
    } catch (e) {
      if (res.destroyed) return true;
      throw e;
    } finally {
      res.off("close", onClose);
    }
  }

  // ==== Routes: Studio, Honey Climb, Ever-Buzz and Council ====
  const WIZARD_PATH = /^\/api\/v2\/wizard\/([a-z-]{1,24})$/;
  const HIVE_PATH = /^\/api\/v2\/(studio|honey-climb|ever-buzz|council)\/(.+)$/;
  const HIVE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
  /**
   * v2.6.0 Hive Studio, 🍯 Honey Climb, 🐝 Ever-Buzz (∞) and Review Council. Every start, arm, resume and accept below is
   * one user click in the UI (this API needs the user's access token; bees never get it).
   */
  async function hiveRoute(req, res, url, area, rest) {
    if (!hive) throw httpError(404, "Hive Studio is not available");
    const { studio, honeyClimb, everBuzz, council } = hive;
    const m = req.method;
    const q = url.searchParams;
    const seg = rest.split("/");
    if (seg.length > 3 || !seg.every((s) => HIVE_ID.test(s))) return false;
    const [a, b, c] = seg;
    const key = `${m} ${area}`;
    const n = seg.length;
    const input = async (limit = 64 * 1024) => {
      const v = await body(req, limit);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw httpError(400, "a JSON object is required");
      return v;
    };
    const project = () => {
      const id = q.get("projectId");
      if (!id) throw httpError(400, "projectId is required");
      return id;
    };
    const done = (obj, status = 200) => ok(res, { ok: true, ...obj }, status);

    if (key === "GET studio") {
      if (rest === "presets") return ok(res, studio.presets());
      if (rest === "summary") {
        const id = project();
        return done({ studio: studio.settings(id), summary: studio.summary(id) });
      }
      if (rest === "departments")
        return done({ departments: studio.departments(project(), { includeArchived: q.get("includeArchived") === "1" }) });
      if (rest === "jobs") return done({ jobs: studio.jobs(project()) });
      if (n === 3 && a === "departments" && c === "detail") return done(studio.detail(b));
      if (n === 3 && a === "snapshots" && c === "diff") return done(await studio.snapshotDiff(b));
    }
    if (key === "POST studio") {
      if (rest === "config") return done(await studio.setConfig(await input()));
      if (rest === "suggest-from-repo") return done(studio.suggestFromRepo((await input()).projectId));
      if (rest === "apply-preset") return done(studio.applyPreset(await input(512 * 1024)));
      if (rest === "departments") return done({ department: studio.createDept(await input()) }, 201);
      if (rest === "departments/reorder") {
        const i = await input();
        studio.reorder(i.projectId, i.orderedIds);
        return done({});
      }
      if (n === 3 && a === "departments") {
        if (c === "split") return done(studio.split(b, await input()));
        if (c === "merge") {
          const i = await input();
          if (typeof i.targetDeptId !== "string") throw httpError(400, "targetDeptId is required");
          return done(studio.merge(b, i.targetDeptId));
        }
        if (c === "memory") return done({ memory: studio.memoryAction(b, await input()) });
      }
      if (n === 3 && a === "snapshots" && c === "restore")
        return done(await studio.snapshotRestore(b, await input(1024 * 1024)));
      if (n === 3 && a === "jobs") {
        const i = await input();
        if (c === "stop") return done({ job: await studio.stopJob(b, i.mode ?? "now") });
        if (c === "resume") return done({ job: studio.resumeJob(b, { userInitiated: true }) });
        if (c === "accept") return done(await studio.acceptJob(b, i.action, { confirmUnverified: i.confirmUnverified === true, confirmQualityUnproven: i.confirmQualityUnproven === true }));
        if (c === "wax-seal") { // the project's tests can take minutes: answer at once, the result arrives as studio_update
          const run = studio.sealJob(b);
          run.catch(() => {});
          let timer;
          const first = await Promise.race([run, new Promise((r) => { timer = setTimeout(r, 1000, null); })]);
          clearTimeout(timer);
          return done({ job: studio.job(b), waxSeal: first || studio.job(b).waxSeal });
        }
      }
    }
    if (area === "studio" && n === 2 && a === "departments") {
      if (m === "PATCH") return done({ department: studio.updateDept(b, await input()) });
      if (m === "DELETE") {
        const i = await input();
        return done(studio.remove(b, { mergeIntoDeptId: i.mergeIntoDeptId ?? q.get("mergeIntoDeptId"), discardMemory: i.discardMemory === true || q.get("discardMemory") === "1" }));
      }
    }
    if (key === "POST honey-climb") {
      if (rest === "arm") return done({ run: await honeyClimb.arm(await input(256 * 1024)) });
      if (n === 2 && b === "decision") {
        const i = await input();
        return done({ run: await honeyClimb.decide(a, i.action, { mode: i.mode ?? "now" }) });
      }
    }
    if (key === "GET honey-climb" && n === 2 && b === "capture") { // the client only names the run: the file name is the server's own
      const png = honeyClimb.capture(a);
      if (!png) throw httpError(404, "no picture of this climb is saved");
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" });
      res.end(png);
      return true;
    }
    if (key === "POST ever-buzz") {
      if (rest === "start") return done({ run: await everBuzz.start(await input(256 * 1024)) }, 201);
      if (n === 2 && b === "stop") return done({ run: await everBuzz.stop(a, (await input()).mode ?? "now") });
      if (n === 2 && b === "resume") return done({ run: await everBuzz.resume(a, { userInitiated: true }) }); // PST-01: only the user's click lands here
    }
    if (key === "POST council") {
      if (rest === "estimate") return done(await council.estimate(await input()));
      if (rest === "run") {
        const run = await council.run(await input(1024 * 1024));
        return done({ runId: run.id, run }, 201);
      }
    }
    if (key === "GET council") {
      if (rest === "runs") return done({ runs: council.runs(project()) });
      if (n === 2 && a === "runs") return done({ run: council.get(b) });
    }
    return false;
  }

  // ==== Routes: production gate — what the card shows and what a click may change ====
  /** What the pivot card shows: contract, gate, both seals, the newest pictures and the exceptions in force. A legacy project has contract: null. */
  function gateView(projectId) {
    const g = productionGateOf(store);
    const st = g.status(projectId);
    if (!st) return { contract: null, gate: null };
    const job = hive?.studio?.summary?.(projectId)?.activeJob || null; const base = `/api/projects/${encodeURIComponent(projectId)}/production-gate/evidence`;
    return {
      contract: {
        revision: st.revision, approved: st.approved, resolved: st.resolved, contractHash: st.contractHash,
        pillars: st.contract.pillars.map((p) => ({ id: p.id, title: p.title, visual: p.visual !== false, methodId: p.methodId || null, observables: p.observables, candidates: (p.candidates || []).map((c) => ({ id: c.id, title: c.title || c.id })) })),
      },
      gate: { open: st.open, stale: st.stale, staleReason: st.staleReason, maxPivots: MAX_PIVOTS, maxFocusedFixes: MAX_FOCUSED_FIXES },
      job: job?.id ? { id: job.id, status: job.status, threadId: job.threadId, isolated: job.workspace !== "in_place_checkpointed" } : null,
      waxSeal: job?.id ? job.waxSeal : null, proofSeal: job?.proofSeal || null,
      pillars: st.pillars.map((p) => {
        const e = hive?.proofs?.evidenceView(projectId, p.id) || null;
        const next = g.otherMethods(projectId, st.contract.pillars.find((x) => x.id === p.id))[0] || null;
        return {
          id: p.id, title: p.title, state: p.state, open: p.open, verdict: p.verdict, basis: p.basis, message: p.message, awaitingApproval: p.awaitingApproval, captureHash: p.captureHash, checkedAt: p.checkedAt, methodId: p.methodId, rejectedMethods: p.rejectedMethods,
          nextMethod: next ? { id: next.id, title: next.title || next.id } : null, pivots: p.pivots, reviewRequired: p.reviewRequired, needs: p.needs, awaits: p.awaits, reviewer: p.reviewer, debt: p.debt.length, budget: p.proof,
          attempts: g.attempts(projectId, p.id).map((a) => ({ observableId: a.observableId, focusedFixes: a.focusedFixes })),
          evidence: e ? { ...e, current: e.revision === st.revision, frames: e.frames.map((f) => ({ n: f.n, url: `${base}/${encodeURIComponent(e.id)}/${f.n}` })) } : null,
        };
      }),
      exceptions: st.grants.map((x) => ({ id: x.id, ruleId: x.ruleId, predicateId: x.predicateId, about: PREDICATES[x.predicateId]?.about || "", scope: x.scope, ceiling: x.ceiling, recordedAs: x.recordedAs, grantedBy: x.grantedBy, expiresAt: x.expiresAt, revocable: x.grantedBy === "user_click" })),
    };
  }

  /** Every POST here is one click of the user (this API needs the user's access token; bees never get it). */
  async function gateRoute(req, res, projectId, action, arg, n) {
    const m = req.method;
    if (!store?.getProject?.(projectId)) throw httpError(404, "unknown project");
    const g = productionGateOf(store);
    if (m === "GET" && !action) return ok(res, { ok: true, ...gateView(projectId) });
    if (m === "GET" && action === "evidence" && arg) { // the client names a picture by its id: the file name and its hash are the server's own
      const f = hive?.proofs?.readFrame(projectId, arg, Number(n));
      if (!f) throw httpError(404, "this picture is gone or was changed");
      res.writeHead(200, { "Content-Type": f.type, "Content-Length": f.buffer.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" });
      res.end(f.buffer);
      return true;
    }
    if (m !== "POST" || arg || !["approve-proof", "pivot", "grant-exception", "revoke-exception", "user-capture"].includes(action))
      return false;
    const i = await body(req, action === "user-capture" ? USER_CAPTURE_MAX_BODY : 64 * 1024);
    if (!i || typeof i !== "object" || Array.isArray(i)) throw httpError(400, "a JSON object is required");
    if (!g.hasContract(projectId))
      throw httpError(409, "This project has no production contract.", { code: "no_contract" });
    const only = (...keys) => {
      const x = Object.keys(i).find((k) => !keys.includes(k));
      if (x) throw httpError(400, `unknown field "${x.slice(0, 40)}"`);
    };
    const pillarId = () => {
      if (typeof i.pillarId !== "string" || !i.pillarId) throw httpError(400, "pillarId is required");
      return i.pillarId;
    };
    let result;
    if (action === "approve-proof") {
      only("pillarId", "captureHash");
      result = g.approveProof({ projectId, pillarId: pillarId(), captureHash: i.captureHash ?? null, userInitiated: true });
    } else if (action === "pivot") {
      only("pillarId", "methodId");
      const id = pillarId();
      if (!g.status(projectId).pillars.some((p) => p.id === id)) throw httpError(404, "unknown pillar");
      const saved = (await hive?.studio?.checkpointWork(projectId)) || null;
      result = g.switchMethod({ projectId, pillarId: id, methodId: i.methodId ?? null, userInitiated: true });
      if (!result.ok) throw httpError(409, result.reason, { code: result.code });
      result = { ...result, saved };
    } else if (action === "grant-exception") {
      only("predicateId", "pillarId", "paths", "reason");
      const x = Object.hasOwn(USER_EXCEPTIONS, String(i.predicateId)) ? USER_EXCEPTIONS[i.predicateId] : null; if (!x) throw httpError(400, "this exception cannot be granted here");
      if (x.scope === "paths" && !(Array.isArray(i.paths) && i.paths.length && i.paths.length <= 40))
        throw httpError(400, "name the folders this exception is for");
      const reason = typeof i.reason === "string" ? i.reason : null;
      const grant = i.predicateId === "user_continue_unproven" ? g.acceptUnproven({ projectId, pillarId: pillarId(), reason, userInitiated: true })
        : g.issueGrant({ projectId, ruleId: x.ruleId, predicateId: i.predicateId, scope: x.scope === "paths" ? { paths: i.paths } : { pillarId: pillarId() }, reason, userInitiated: true });
      result = { grantId: grant.id };
    } else if (action === "revoke-exception") {
      only("grantId"); if (!g.status(projectId).grants.some((x) => x.id === i.grantId)) throw httpError(404, "unknown exception"); // never another project's
      result = { revoked: g.revokeGrant(i.grantId, { userInitiated: true }) };
    } else {
      only("pillarId", "dataUrl");
      const png = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof i.dataUrl === "string" ? i.dataUrl : "");
      if (!png) throw httpError(415, "Only a PNG screenshot can be added.");
      if (!hive?.proofs) throw httpError(404, "Hive Studio is not available");
      result = hive.proofs.addUserCapture({ projectId, pillarId: pillarId(), buffer: Buffer.from(png[1], "base64") });
    }
    hive?.studio?.changed?.(projectId);
    return ok(res, { ok: true, result, ...gateView(projectId) });
  }

  // ==== Routes: the main table — usage, workflows, previews and claims ====
  async function route(req, res, url) {
    const m = req.method;
    const p = url.pathname;
    if (METHODS_UPGRADE_PATH.test(p)) {
      const mu = registerMethodsUpgradeRoutes(null, { store, readBody: body, send, onUpgraded: (id) => hive?.studio?.changed?.(id) });
      if (await mu.handle(req, res, url)) return true;
    }
    let mt;
    const pg = PRODUCTION_GATE_PATH.exec(p);

    const wiz = WIZARD_PATH.exec(p);
    if (p.startsWith("/api/v2/media/")) { // v2.11.0
      if (!media) throw httpError(404, "The Media Studio is not available");
      mediaRoutes ||= createMediaRoutes({ media: () => media, readBody: body, send, sendFileStream, authOn });
      try { return await mediaRoutes(req, res, url); } catch (e) {
        if (res.headersSent) { res.destroy(); return true; }
        if (e?.code === "stopped" && res.destroyed) return true;
        const status = e?.code === "signed_out" ? 409 : [400, 401, 403, 404, 409, 413, 415, 502, 507].includes(e?.status) ? e.status : e?.status === 499 ? 409 : 500;
        send(res, status, { error: e?.status ? String(e.message).split("\n")[0].slice(0, 500) : "the Media Studio could not do this", ...(typeof e?.code === "string" && e?.status ? { code: e.code } : {}), ...(e?.current ? { current: { id: e.current.id, rev: e.current.rev } } : {}), ...(e?.details ? { details: e.details } : {}), ...(e?.needsDownload ? { needsDownload: e.needsDownload } : {}) });
        return true;
      }
    }
    if (pg || wiz || (mt = HIVE_PATH.exec(p))) {
      try {
        return await (pg ? gateRoute(req, res, ...pg.slice(1)) : wiz ? wizardRoute(req, res, wiz[1]) : hiveRoute(req, res, url, mt[1], mt[2]));
      } catch (e) {
        const status = [400, 403, 404, 409, 413, 415].includes(e?.status) ? e.status : e?.status ? 500 : 400;
        if (!res.headersSent)
          send(res, status, { error: String(e?.message || e).split("\n")[0].slice(0, 500), ...(e?.status && typeof e.code === "string" ? { code: e.code } : {}), ...(e?.jobId ? { jobId: e.jobId } : {}), ...(e?.details ? { details: e.details } : {}), ...(e?.conflicts ? { conflicts: e.conflicts } : {}) });
        return true;
      }
    }

    // ---- usage ledger
    if (m === "GET" && p === "/api/v2/usage/ledger") {
      const q = url.searchParams;
      const filters = { since: q.get("since") || null, projectId: q.get("projectId") || null, provider: q.get("provider") || null };
      if (!store?.db) return ok(res, { ...structuredClone(EMPTY_LEDGER), storage: "json" });
      const r = (await dbStore()).queryUsageSummary(store.db, filters);
      return ok(res, { ...r, total: r.totals, byTask: r.byTaskType, storage: "sqlite" });
    }

    // ---- workflows
    if (p === "/api/v2/workflows") {
      const wf = await workflows();
      if (m === "GET")
        return ok(res, { workflows: wf.store.list({ projectId: url.searchParams.get("projectId") || null }).map((w) => decorateWorkflow(wf, w)) });
      if (m === "POST") {
        const b = await body(req);
        const { schedule, ...def } = b && typeof b === "object" ? b : {};
        const wants = schedule !== undefined && schedule !== null && schedule?.kind !== "manual" && schedule?.kind !== "off" && schedule?.enabled !== false;
        if (wants) wf.m.toSchedulerSchedule(schedule); // validate before anything is saved
        const created = wf.store.create(def);
        if (wants) {
          try {
            linkSchedule(wf, created, schedule);
          } catch (e) {
            wf.store.delete(created.id);
            throw e;
          }
        }
        return ok(res, { workflow: decorateWorkflow(wf, created) }, 201);
      }
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      const wf = await workflows();
      if (!wf.store.get(mt[1])) throw httpError(404, "workflow not found");
      const t = linkedTask(mt[1]);
      if (t) sched().remove(t.id); // its schedule goes with it (a running task refuses with 409 and nothing is deleted)
      wf.store.delete(mt[1]);
      return ok(res, { ok: true });
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}$`).exec(p)) && m === "POST") { // v2.4: edit
      const wf = await workflows();
      if (!wf.store.get(mt[1])) throw httpError(404, "workflow not found");
      const b = await body(req);
      const { schedule, ...patch } = b && typeof b === "object" ? b : {};
      const removing = schedule === null || schedule?.kind === "manual" || schedule?.kind === "off" || schedule?.remove === true;
      if (schedule !== undefined && !removing) wf.m.toSchedulerSchedule(schedule);
      const updated = Object.keys(patch).length ? wf.store.update(mt[1], patch) : wf.store.get(mt[1]);
      if (schedule !== undefined) {
        if (removing || linkedTask(updated.id) || schedule?.enabled !== false) linkSchedule(wf, updated, schedule);
      } else if (linkedTask(updated.id) && (patch.name !== undefined || patch.steps !== undefined))
        linkSchedule(wf, updated, undefined); // refresh its title
      return ok(res, { workflow: decorateWorkflow(wf, updated) });
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}/run$`).exec(p)) && m === "POST") {
      const b = await body(req);
      const r = await runWorkflow(mt[1], { trigger: "manual", threadId: typeof b?.threadId === "string" ? b.threadId : null, values: b?.values && typeof b.values === "object" ? b.values : {} });
      if (r.status === 404 || r.status === 409) throw httpError(r.status, r.error);
      return ok(res, r.ok ? { ok: true, run: r.run, threadId: r.threadId, ...(r.duplicate ? { duplicate: true } : {}) } : { ok: false, error: r.error, run: r.run ?? null, threadId: r.threadId ?? null }, r.ok ? 200 : 400);
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}/runs$`).exec(p)) && m === "GET") {
      const wf = await workflows();
      if (!wf.store.get(mt[1])) throw httpError(404, "workflow not found");
      return ok(res, { runs: wf.store.listRuns({ workflowId: mt[1], limit: Math.min(Number(url.searchParams.get("limit")) || 20, 200) }) });
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}/schedule$`).exec(p)) && m === "POST") {
      const wf = await workflows();
      const w = wf.store.get(mt[1]);
      if (!w) throw httpError(404, "workflow not found");
      const b = await body(req);
      const raw = b?.remove === true ? null : b?.schedule;
      if (raw === undefined && !linkedTask(w.id))
        throw httpError(400, "choose a schedule (cron, interval, daily or weekly)");
      const task = linkSchedule(wf, w, raw, { enabled: typeof b?.enabled === "boolean" ? b.enabled : undefined });
      return ok(res, { ok: true, task, workflow: decorateWorkflow(wf, w) });
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}/expand$`).exec(p)) && m === "POST") {
      const wf = await workflows();
      const b = await body(req);
      const def = wf.store.get(mt[1]);
      if (!def) throw httpError(404, "workflow not found");
      return ok(res, { workflowId: def.id, steps: wf.m.expandWorkflowSteps(def, b?.values || {}) });
    }

    // ---- worktree previews
    if (m === "GET" && p === "/api/v2/previews") return ok(res, { previews: (await previews()).list() });
    if (m === "POST" && p === "/api/v2/previews/start") {
      const b = await body(req);
      const wt = b?.worktreePath;
      if (isUnc(wt)) throw httpError(400, "UNC worktree paths are not allowed");
      const wp = await import("./worktree_preview.mjs");
      const noCmd = b?.cmd === undefined || b?.cmd === null || b?.cmd === "";
      if (!noCmd) {
        const cmdError = wp.validatePreviewCommand(b?.cmd, b?.args ?? []);
        if (cmdError) throw httpError(400, cmdError);
      }
      if (typeof wt !== "string" || !path.isAbsolute(wt) || !fs.existsSync(wt) || !fs.statSync(wt).isDirectory()) {
        throw httpError(400, "worktreePath must be an existing absolute local folder");
      }
      // v2.4: no cmd -> the worktree's own allowlisted `npm run dev|start|preview|serve` script (validated again)
      const auto = noCmd ? wp.detectPreviewCommand(wt) : null;
      if (noCmd && !auto) throw httpError(400, "no dev / start / preview / serve script found in this worktree's package.json");
      const cmd = auto ? auto.cmd : b.cmd;
      const args = auto ? auto.args : (b.args ?? []);
      const cmdError = wp.validatePreviewCommand(cmd, args);
      if (cmdError) throw httpError(400, cmdError);
      const out = await (await previews()).start({ id: b.id, worktreePath: wt, cmd, args, portEnvVar: b.portEnvVar ?? "PORT", readyTimeoutMs: b.readyTimeoutMs ?? (auto ? 45_000 : undefined) });
      return ok(res, { ...out, ...(auto ? { script: auto.script } : {}) }, out?.status === "failed" ? 400 : 200);
    }
    if (m === "POST" && p === "/api/v2/previews/stop") { // v2.4: body form of /api/v2/previews/:id/stop
      const b = await body(req, 1024);
      if (typeof b?.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.id))
        throw httpError(400, "id is required");
      return ok(res, await (await previews()).stop(b.id));
    }
    if ((mt = new RegExp(`^/api/v2/previews/${ID_SEG}/stop$`).exec(p)) && m === "POST") {
      await body(req, 1024);
      return ok(res, await (await previews()).stop(mt[1]));
    }

    // ---- claims + handoff notes
    if (m === "GET" && p === "/api/v2/claims") {
      return ok(res, { claims: (await handoff()).claims.list({ projectId: url.searchParams.get("projectId") || null }) });
    }
    if (p === "/api/v2/notes") {
      const h = await handoff();
      if (m === "GET")
        return ok(res, { notes: h.notes.list({ projectId: url.searchParams.get("projectId") || null }) });
      if (m === "POST") {
        const b = await body(req, 16 * 1024);
        const r = h.notes.post({
          fromWorkerId: typeof b?.fromWorkerId === "string" && b.fromWorkerId ? b.fromWorkerId : "user",
          toWorkerId: b?.toWorkerId ?? "*", projectId: b?.projectId ?? "", paths: Array.isArray(b?.paths) ? b.paths : [],
          topic: b?.topic ?? "", body: b?.body, source: b?.source === "peer" ? "peer" : "worker",
        });
        if (!r.ok) throw httpError(400, r.error);
        return ok(res, r, 201);
      }
    }

    // ---- /batch preview (plans only; never dispatches)
    if (m === "POST" && p === "/api/v2/batch/preview") {
      const b = await body(req, 64 * 1024);
      const bp = await batch();
      const parsed = bp.parseBatchCommand(String(b?.text ?? ""));
      if (!parsed) throw httpError(400, "text must start with /batch");
      const wave = bp.buildBatchWave({ template: parsed.template, targets: parsed.targets, baseBranch: b?.baseBranch || "main", role: b?.role || "code", type: b?.type || "code", model: b?.model ?? null });
      // v2.4 Wave C1: the provider each sub-task would get right now (Model Controls order, SAVE / caps respected) —
      // a prediction for the Preview card only; the real pick still happens at dispatch.
      let providers = null;
      const o = orch();
      if (o?.routerState) {
        try {
          const { pickForTask } = await import("./router.mjs");
          const st = await o.routerState();
          const label = (pid) => shortText(String(st?.providers?.[pid]?.label || st?.providers?.[pid]?.name || pid || ""), 60);
          const pickOf = (type) => {
            const r = pickForTask(type, st, {});
            return r?.ok ? { providerId: r.providerId, label: label(r.providerId) } : { providerId: null, label: "", blocked: shortText(String(r?.reason || "no eligible model"), 120) };
          };
          providers = { items: wave.items.map((it) => pickOf(it.type)), integration: pickOf(wave.integrationStep.type) };
        } catch { providers = null; }
      }
      return ok(res, { preview: true, executed: false, ...wave, ...(providers ? { providers } : {}) });
    }

    // ==== Routes: CLI updates, accounts and quota of other PCs ====
    if (m === "GET" && p === "/api/v2/cli-watcher/status") {
      const w = await cliWatcher();
      return ok(res, { autoUpdateEnabled: w.autoUpdateEnabled, lastAutoCheckAt: w.lastAutoCheckAt, autoCheckScheduled: w.autoTimerRunning, clis: w.status() });
    }
    if (m === "POST" && p === "/api/v2/cli-watcher/config") { // v2.4: the persisted opt-in toggle (default off)
      const b = await body(req, 1024);
      if (typeof b?.autoUpdateEnabled !== "boolean") throw httpError(400, "autoUpdateEnabled must be true or false");
      const w = await cliWatcher();
      w.setAutoUpdate(b.autoUpdateEnabled);
      return ok(res, { ok: true, autoUpdateEnabled: w.autoUpdateEnabled, clis: w.status() });
    }
    if ((mt = new RegExp(`^/api/v2/cli-watcher/${ID_SEG}/check$`).exec(p)) && m === "POST") { // v2.4: Check Now
      await body(req, 1024);
      const w = await cliWatcher();
      const probe = await w.probeCli(mt[1]);
      const latest = probe.version ? await w.checkLatest(mt[1]) : null;
      return ok(res, { ok: true, cliId: mt[1], installed: Boolean(probe.version), version: probe.version, latestVersion: latest, cli: w.status()[mt[1]] });
    }
    if ((mt = new RegExp(`^/api/v2/cli-watcher/${ID_SEG}/update$`).exec(p)) && m === "POST") { // v2.4: Update Now (manual)
      await body(req, 1024);
      const w = await cliWatcher();
      const r = await w.updateCli(mt[1], { forceManual: true, activeWorkerClis: activeClis() });
      // R2-M6: a refused / failed / unverified update is an error; "unchanged" (already the latest) is reported honestly as such
      if (!r.ok && r.status !== "unchanged") throw httpError(409, r.reason || "update refused");
      return ok(res, { ...r, cli: w.status()[mt[1]] });
    }
    if ((mt = new RegExp(`^/api/v2/cli-watcher/${ID_SEG}/pin$`).exec(p)) && m === "POST") {
      const b = await body(req, 4 * 1024);
      const w = await cliWatcher();
      if (b?.version === null || b?.unpin === true) { w.unpinVersion(mt[1]); return ok(res, { ok: true, pinnedVersion: null }); }
      return ok(res, { ok: true, pinnedVersion: w.pinVersion(mt[1], b?.version) });
    }

    // ---- v2.5.0 CLI & Model Updates (consolidated for Settings › CLI & Model Updates)
    if (m === "GET" && p === "/api/v2/cli-updates/status") {
      const w = await cliWatcher();
      for (const id of Object.keys(w.status())) {
        try { await w.detectChannel(id); } catch { /* unknown stays unknown */ }
      }
      const clis = w.status();
      for (const id of Object.keys(clis))
        clis[id] = { ...clis[id], installed: Boolean(clis[id].version) || Boolean(await cliPath(id)), busy: lock.busy().has(id) };
      let models = null;
      try {
        models = modelUpdates?.status ? await modelUpdates.status() : null;
      } catch (e) {
        models = { error: String(e?.message || e).slice(0, 160) };
      }
      return ok(res, {
        clis, locks: lock.holders(), models,
        autoUpdateClis: w.autoUpdateEnabled, autoReconcileLocal: settingsToggle("autoReconcileLocal"), autoRefreshModels: settingsToggle("autoRefreshModels"),
        lastAutoCheckAt: w.lastAutoCheckAt, autoCheckScheduled: w.autoTimerRunning,
      });
    }
    if (m === "POST" && p === "/api/v2/cli-updates/refresh") { // manual: CLI versions + live model probes + remote models.json
      await body(req, 1024);
      const w = await cliWatcher();
      const probed = [];
      for (const id of Object.keys(w.status())) {
        const exe = await cliPath(id);
        if (!exe) continue; // not installed: never spawn a missing CLI
        if (lock.holder(id)) {
          probed.push({ cliId: id, skipped: true, reason: "update in progress" });
          continue;
        }
        try {
          const r = await w.probeCli(id, exe);
          const latest = r.version ? await w.checkLatest(id) : null;
          probed.push({ cliId: id, version: r.version, latestVersion: latest });
        } catch (e) {
          probed.push({ cliId: id, error: String(e?.message || e).slice(0, 160) });
        }
      }
      let models = null;
      try {
        models = modelUpdates?.refresh ? await modelUpdates.refresh({ manual: true, network: true, local: true }) : null;
      } catch (e) {
        models = { ok: false, error: String(e?.message || e).slice(0, 160) };
      }
      return ok(res, { ok: true, probed, models, clis: w.status() });
    }
    if (m === "POST" && p === "/api/v2/cli-updates/update-cli") {
      const b = await body(req, 1024);
      const w = await cliWatcher();
      if (typeof b?.cliId !== "string" || !Object.hasOwn(w.status(), b.cliId))
        throw httpError(400, "cliId must name a watched CLI");
      const r = await w.updateCli(b.cliId, { forceManual: true, activeWorkerClis: activeClis() });
      if (r.code === "CLI_BUSY") return ok(res, { ...r, error: r.reason, cli: w.status()[b.cliId] }, 409);
      if (!r.ok && r.status !== "unchanged") throw httpError(409, r.reason || "update refused");
      return ok(res, { ...r, cli: w.status()[b.cliId] });
    }
    if (m === "POST" && p === "/api/v2/cli-updates/config") {
      const b = await body(req, 1024);
      const keys = CLI_UPDATE_TOGGLES.filter((k) => b && Object.hasOwn(b, k));
      if (!keys.length) throw httpError(400, `send at least one of ${CLI_UPDATE_TOGGLES.join(", ")}`);
      for (const k of keys) if (typeof b[k] !== "boolean") throw httpError(400, `${k} must be true or false`);
      const w = await cliWatcher();
      if (keys.includes("autoUpdateClis")) w.setAutoUpdate(b.autoUpdateClis); // stays in cli_watcher_state.json (default off)
      const patch = Object.fromEntries(keys.filter((k) => k !== "autoUpdateClis").map((k) => [k, b[k]]));
      if (Object.keys(patch).length) {
        if (typeof store?.updateSettings !== "function") throw httpError(409, "settings are unavailable");
        store.updateSettings(patch);
        try { modelUpdates?.onConfig?.(patch); } catch { /* the next timer tick reads the toggles anyway */ }
      }
      return ok(res, { ok: true, autoUpdateClis: w.autoUpdateEnabled, autoReconcileLocal: settingsToggle("autoReconcileLocal"), autoRefreshModels: settingsToggle("autoRefreshModels") });
    }
    if (m === "POST" && p === "/api/v2/cli-updates/upgrade-pin") { // the user clicked "Opus 5.6 available" on a pinned seat
      const b = await body(req, 2048);
      if (typeof b?.seat !== "string" || typeof b?.modelId !== "string")
        throw httpError(400, "seat and modelId are required");
      if (!modelUpdates?.upgradePin) throw httpError(409, "model updates are unavailable");
      const r = await modelUpdates.upgradePin(b.seat, b.modelId);
      if (!r?.ok) throw httpError(409, r?.error || "upgrade refused");
      return ok(res, r);
    }

    // ---- account pool (metadata only — never tokens)
    if (p === "/api/v2/accounts") {
      const a = await accounts();
      if (m === "GET") {
        const am = await accountMod();
        await machinesReady;
        const usage = typeof a.usage === "function" ? a.usage() : {};
        const list = a.list({ provider: url.searchParams.get("provider") || undefined }).map((x) => {
          const u = usage[x.id];
          return { ...x, headroom: am.accountHeadroom(u), runs: Number(u?.runs) || 0, limitedUntil: Number(u?.limitedUntil) > Date.now() ? u.limitedUntil : null };
        });
        const policy = Object.fromEntries(am.ACCOUNT_PROVIDERS.map((pr) => [pr, a.getPolicy(pr)]));
        return ok(res, { accounts: list, providers: [...am.ACCOUNT_PROVIDERS], policy, machineQuotas: machineQuotas() });
      }
      if (m === "POST") {
        const b = await body(req, 8 * 1024);
        const rawDir = b?.configDir ?? b?.folder; // `folder` = the Options "Custom config folder" box
        if (isUnc(rawDir)) throw httpError(400, "configDir must be a local folder (UNC/network paths are not allowed)");
        let configDir = typeof rawDir === "string" && rawDir.trim() ? rawDir.trim() : null;
        if (!configDir) { // v2.4 Wave C2: no custom folder -> a fresh isolated one under <dataDir>/accounts (sign in there once)
          const am = await accountMod();
          if (!am.isValidProvider(b?.provider))
            throw httpError(400, `unknown provider: ${shortText(String(b?.provider ?? ""), 40)}`);
          configDir = path.join(dataDir, "accounts", `${b.provider}-${crypto.randomBytes(5).toString("hex")}`);
        }
        const account = a.add({ provider: b?.provider, label: b?.label, configDir });
        try {
          fs.mkdirSync(account.configDir, { recursive: true });
        } catch { /* the CLI creates it on first sign-in */ }
        return ok(res, { account }, 201);
      }
    }
    if (m === "POST" && p === "/api/v2/accounts/policy") { // explicit per-provider opt-in (autoRotate needs tosAcknowledged)
      const b = await body(req, 1024);
      const a = await accounts();
      return ok(res, { ok: true, provider: b?.provider, policy: a.setPolicy(b?.provider, { autoRotate: b?.autoRotate === true, tosAcknowledged: b?.tosAcknowledged === true }) });
    }
    // ---- v2.4 Wave C2 extra CLIs (Cursor CLI / Grok Build): honest install / version / sign-in status from discovery
    if (m === "GET" && p === "/api/v2/extra-clis") {
      const disc = await import("./discovery.mjs");
      let d = null;
      try {
        d = typeof getDiscovery === "function" ? await getDiscovery({ force: url.searchParams.get("refresh") === "1" }) : null;
      } catch {
        d = null;
      }
      const extra = d?.extraClis || await disc.discoverExtraClis({});
      return ok(res, { clis: disc.extraCliStatus(extra) });
    }
    // ---- v2.4 Wave C2 multi-machine quota pooling (non-secret snapshots only)
    if (m === "GET" && p === "/api/v2/accounts/machines/export") {
      await machinesReady;
      return ok(res, { snapshot: localSnapshot() });
    }
    if (m === "POST" && p === "/api/v2/accounts/machines/sync") {
      const b = await body(req, 32 * 1024);
      await machinesReady;
      const ms = machines();
      if (b?.snapshot !== undefined)
        return ok(res, { ok: true, machine: ms.upsert(b.snapshot, { source: "import" }), machineQuotas: machineQuotas() });
      // Pull: a paired machine's read-only GET /remote/status (Remote Companion listener) with a device token it issued.
      const pm = await import("./peer_collab.mjs");
      const origin = pm.cleanPeerUrl(b?.peerUrl);
      if (!origin) throw httpError(400, "send { snapshot } or { peerUrl: http(s)://host:port, deviceToken }");
      if (typeof b?.deviceToken !== "string" || !/^[A-Za-z0-9._~+/=-]{16,300}$/.test(b.deviceToken))
        throw httpError(400, "deviceToken is required to read a paired machine's status");
      let r;
      try {
        r = await fetchFn()(`${origin}/remote/status`, { headers: { authorization: `Bearer ${b.deviceToken}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(6000) });
      } catch {
        throw httpError(409, "could not reach that machine");
      }
      const text = (await r.text()).slice(0, 64 * 1024);
      if (!r.ok) throw httpError(409, `that machine answered HTTP ${r.status}`);
      let j = null;
      try { j = JSON.parse(text); } catch { j = null; }
      if (!j?.quotas) throw httpError(409, "that machine did not share a quota snapshot (update Hivemind there)");
      return ok(res, { ok: true, machine: ms.upsert(j.quotas, { source: "peer", peerUrl: origin }), machineQuotas: machineQuotas() });
    }
    if ((mt = new RegExp(`^/api/v2/accounts/machines/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      await machinesReady;
      if (!machines().remove(mt[1])) throw httpError(404, "machine not found");
      return ok(res, { ok: true, machineQuotas: machineQuotas() });
    }
    if ((mt = new RegExp(`^/api/v2/accounts/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      if (!(await accounts()).remove(mt[1])) throw httpError(404, "account not found");
      return ok(res, { ok: true });
    }
    if ((mt = new RegExp(`^/api/v2/accounts/${ID_SEG}/activate$`).exec(p)) && m === "POST") {
      await body(req, 1024);
      const a = await accounts();
      const acc = a.list().find((x) => x.id === mt[1]);
      if (!acc) throw httpError(404, "account not found");
      return ok(res, { account: a.setActive(acc.provider, acc.id) });
    }

    // ==== Routes: plugins and ad blocker ====
    if (m === "GET" && p === "/api/v2/plugins") return ok(res, { localOnly: true, plugins: (await plugins()).list() });
    if (m === "POST" && p === "/api/v2/plugins/install") {
      // v2.4 Wave C2: { manifest, files } (Install Plugin in Options) or { srcDir } (a local folder) -> <dataDir>/plugins-v2
      const b = await body(req, PLUGIN_INSTALL_MAX_BODY);
      if (b?.manifest !== undefined)
        return ok(res, { plugin: (await plugins()).installFromManifest(b.manifest, b?.files ?? {}, { source: "json" }) }, 201);
      if (isUnc(b?.srcDir)) throw httpError(400, "network/UNC plugin sources are not allowed");
      if (typeof b?.srcDir !== "string" || !path.isAbsolute(b.srcDir))
        throw httpError(400, "send { manifest, files } or an absolute local { srcDir }");
      return ok(res, { plugin: (await plugins()).installFromDir(b.srcDir, { source: "local" }) }, 201);
    }
    if ((mt = new RegExp(`^/api/v2/plugins/${ID_SEG}/reload$`).exec(p)) && m === "POST") {
      await body(req, 1024);
      return ok(res, { plugin: (await plugins()).reload(mt[1]) });
    }
    if ((mt = new RegExp(`^/api/v2/plugins/${ID_SEG}/frame-url$`).exec(p)) && m === "POST") {
      await body(req, 1024);
      const rec = (await plugins()).get(mt[1]);
      if (!rec) throw httpError(404, "plugin not found");
      if (!rec.enabled) throw httpError(409, "enable the plugin first");
      const tok = typeof pluginFrameToken === "function" ? pluginFrameToken(rec.id) : "";
      return ok(res, { url: `/api/plugins/frame?${new URLSearchParams({ id: rec.id, ...(tok ? { token: tok } : {}) })}` });
    }
    if ((mt = new RegExp(`^/api/v2/plugins/${ID_SEG}/approve$`).exec(p)) && m === "POST") {
      const b = await body(req, 8 * 1024);
      return ok(res, { plugin: (await plugins()).approveAndEnable(mt[1], b?.approvedPermissions ?? []) });
    }
    if ((mt = new RegExp(`^/api/v2/plugins/${ID_SEG}/disable$`).exec(p)) && m === "POST") {
      await body(req, 1024);
      return ok(res, { plugin: (await plugins()).disable(mt[1]) });
    }
    if ((mt = new RegExp(`^/api/v2/plugins/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      if (!(await plugins()).uninstall(mt[1])) throw httpError(404, "plugin not found");
      return ok(res, { ok: true });
    }

    // ---- ad blocker
    if (m === "GET" && p === "/api/v2/adblock/status") return ok(res, (await adblock()).details());
    // v2.3 (GPU-12): what the host pushes into the native Browser (Rust re-validates every field)
    if (m === "GET" && p === "/api/v2/adblock/config")
      return ok(res, (await adblock()).nativeConfig({ webkit: process.platform !== "win32" }));
    if (m === "GET" && p === "/api/v2/adblock/rules") return ok(res, { text: (await adblock()).customRules });
    if (m === "POST" && p === "/api/v2/adblock/toggle") {
      const b = await body(req, 1024);
      const e = await adblock();
      e.setEnabled(typeof b?.enabled === "boolean" ? b.enabled : !e.stats().enabled);
      saveAdblock(e);
      return ok(res, e.details());
    }
    if (m === "POST" && p === "/api/v2/adblock/cosmetic") {
      const b = await body(req, 1024);
      const e = await adblock();
      e.setCosmeticEnabled(typeof b?.enabled === "boolean" ? b.enabled : !e.details().cosmeticEnabled);
      saveAdblock(e);
      return ok(res, e.details());
    }
    if (m === "POST" && p === "/api/v2/adblock/rules") {
      const b = await body(req, 600 * 1024);
      if (typeof b?.text !== "string") throw httpError(400, "text must be a string");
      const e = await adblock();
      const parsed = e.setCustomRules(b.text);
      saveAdblock(e);
      return ok(res, { ...e.details(), parsed });
    }
    if (m === "POST" && p === "/api/v2/adblock/count") {
      const b = await body(req, 1024);
      const e = await adblock();
      e.addBlocked(b?.blocked);
      saveAdblock(e);
      return ok(res, e.details());
    }
    if (m === "POST" && p === "/api/v2/adblock/allow") {
      const b = await body(req, 4 * 1024);
      const e = await adblock();
      const changed = b?.allow === false ? e.unallowSite(b?.host) : e.allowSite(b?.host);
      if (!changed && b?.allow !== false) throw httpError(400, "invalid host");
      saveAdblock(e);
      return ok(res, { ok: true, ...e.details() });
    }

    // ==== Routes: phone access — off by default, these only manage it from this PC ====
    if (m === "GET" && Object.hasOwn(COMPANION_FILES, p)) {
      const f = COMPANION_FILES[p];
      let buf;
      try {
        buf = fs.readFileSync(path.join(WEB_DIR, f.file));
      } catch {
        throw httpError(404, "not found");
      } // never echo a local path
      const headers = {
        "content-type": f.type, "content-length": buf.length, "cache-control": "no-store",
        "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      };
      if (f.csp) headers["content-security-policy"] = REMOTE_COMPANION_CSP;
      res.writeHead(200, headers);
      res.end(buf);
      return true;
    }
    if (m === "GET" && p === "/api/v2/remote/status") return ok(res, remoteStatus(await remote()));
    if (m === "POST" && p === "/api/v2/remote/start") {
      const b = await body(req, 1024);
      const r = await remote();
      const lan = b?.lan === true;
      const port = b?.port === undefined || b?.port === null || b?.port === "" ? 0 : Number(b.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw httpError(400, "port must be an integer 0-65535");
      scanPendingPermissions(r);
      remoteGateway ||= r.m.createRemoteGatewayServer({
        pinManager: r.pairing, deviceStore: r.devices, auditLog: r.audit,
        // the phone's approval list refreshes ticket <-> card links first (resolved cards retired, expired tickets re-issued)
        approvalStore: { ...r.approvals, listPending: () => {
          refreshTickets(r);
          return r.approvals.listPending();
        } },
        stateProvider: remoteStateProvider(store, { webPush: () => r.webPush.view(), quotaSnapshot: () => (machinesMod ? localSnapshot() : null) }),
        onApprove: (ticket, { deviceId }) => applyTicketDecision(r, ticket, "approve", deviceId),
        onDeny: (ticket, { deviceId }) => applyTicketDecision(r, ticket, "deny", deviceId),
        onAnswer: (a) => answerQuestion(a),
        onStop: (a) => stopBee(a),
      });
      const gw = remoteGateway;
      const alreadyRunning = gw.isListening();
      try { await gw.start({ lan, port }); } catch (e) { // idempotent: a running (or starting) listener is reused as-is
        if (remoteGateway === gw) remoteGateway = null;
        throw httpError(409, e?.code === "EADDRINUSE" ? "that port is already in use" : "could not start the remote listener");
      }
      return ok(res, { ok: true, alreadyRunning, ...remoteStatus(r) });
    }
    if (m === "POST" && p === "/api/v2/remote/stop") {
      await body(req, 1024);
      const r = await remote();
      const gw = remoteGateway;
      remoteGateway = null;
      if (gw) await gw.stop();
      r.pairing.cancel();
      return ok(res, { ok: true, ...remoteStatus(r) });
    }
    if (m === "POST" && p === "/api/v2/remote/pin") {
      await body(req, 1024);
      const r = await remote();
      if (!remoteGateway?.isListening()) throw httpError(409, "start the remote listener before generating a PIN");
      const { pin, expiresAt } = r.pairing.issuePin(); // returned once, here only — never persisted or echoed by /status
      return ok(res, { ok: true, pin, expiresAt });
    }
    if (m === "GET" && p === "/api/v2/remote/devices")
      return ok(res, { devices: (await remote()).devices.list().map(publicDevice) });
    if (m === "POST" && p === "/api/v2/remote/revoke") {
      const b = await body(req, 1024);
      const id = typeof b?.deviceId === "string" ? b.deviceId : "";
      const r = await remote();
      if (!id || !r.devices.revoke(id)) throw httpError(404, "device not found");
      r.audit.log("device_token_revoked", { deviceId: id });
      return ok(res, { ok: true });
    }
    if ((mt = new RegExp(`^/api/v2/remote/devices/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      const r = await remote();
      if (!r.devices.revoke(mt[1])) throw httpError(404, "device not found");
      r.audit.log("device_token_revoked", { deviceId: mt[1] });
      return ok(res, { ok: true });
    }
    if (m === "GET" && p === "/api/v2/remote/approvals") {
      const r = await remote();
      scanPendingPermissions(r);
      return ok(res, { approvals: r.approvals.listPending() });
    }
    // v2.4: desktop Approve / Deny on a ticket resolves the same permission card a paired phone would (and vice versa)
    if ((mt = new RegExp(`^/api/v2/remote/approvals/${ID_SEG}/decide$`).exec(p)) && m === "POST") {
      const b = await body(req, 1024);
      const decision = b?.decision === "approve" ? "approve" : b?.decision === "deny" ? "deny" : null;
      if (!decision) throw httpError(400, "decision must be approve or deny");
      const r = await remote();
      refreshTickets(r);
      const t = r.approvals.get(mt[1]);
      if (!t) throw httpError(404, "approval not found");
      const d = r.approvals.decide(mt[1], { decision, deviceId: "desktop", binding: t.binding });
      r.audit.log("command_decision", { deviceId: "desktop", ticketId: mt[1], decision, ok: d.ok, reason: d.ok ? undefined : d.reason });
      if (!d.ok) throw httpError(409, d.reason);
      const applied = await applyTicketDecision(r, d.ticket, decision, "desktop");
      return ok(res, { ok: true, status: d.ticket.status, applied: applied.ok, ...(applied.ok ? {} : { reason: applied.reason }), approvals: r.approvals.listPending() });
    }
    // v2.4 Opt-in Web Push (§6): off by default; never returns the VAPID private key or subscription secrets
    if (p === "/api/v2/remote/web-push/config") {
      const r = await remote();
      if (m === "GET") return ok(res, r.webPush.view());
      if (m === "POST") return ok(res, r.webPush.update(await body(req, 8 * 1024)));
    }

    // ==== Routes: peers ====
    if (m === "GET" && p === "/api/v2/peers") {
      const pc = await peers();
      return ok(res, { peers: pc.registry.listPeers({ projectId: url.searchParams.get("projectId") ?? undefined }), sync: peerSyncView(pc) });
    }
    // v2.4 Wave C2 (RMT-03) opt-in LAN peer sync — every one of these is an explicit user action
    if (m === "POST" && p.startsWith("/api/v2/peers/sync/")) {
      const b = await body(req, 48 * 1024);
      const pc = await peers();
      const act = p.slice("/api/v2/peers/sync/".length);
      if (act === "start") {
        const port = b?.port === undefined || b?.port === null || b?.port === "" ? 0 : Number(b.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535)
          throw httpError(400, "port must be an integer 0-65535");
        peerServer ||= pc.m.createPeerSyncServer({ state: pc.sync, label: peerLabel() });
        const srv = peerServer;
        try { await srv.start({ lan: b?.lan === true, port }); } catch (e) {
          if (peerServer === srv) peerServer = null;
          throw httpError(409, e?.code === "EADDRINUSE" ? "that port is already in use" : "could not start the peer listener");
        }
        return ok(res, { ok: true, ...peerSyncView(pc) });
      }
      if (act === "stop") { const srv = peerServer; peerServer = null; if (srv) await srv.stop(); return ok(res, { ok: true, ...peerSyncView(pc) }); }
      if (act === "invite") {
        if (!peerServer?.isListening()) throw httpError(409, "start the peer listener before creating an invite");
        const inv = pc.sync.createInvite();
        return ok(res, { ok: true, code: inv.code, expiresAt: inv.expiresAt, ...peerSyncView(pc) }); // the code is returned once, here only
      }
      if (act === "join") {
        const r = await pc.m.joinPeer(pc.sync, { url: b?.url, code: b?.code, label: peerLabel() }, { fetchImpl: fetchFn() });
        return ok(res, { ok: true, remoteId: r.remoteId, ...peerSyncView(pc) });
      }
      if (act === "share") {
        let item;
        if (b?.kind === "plan") {
          const pid = typeof b?.projectId === "string" && b.projectId ? b.projectId : store?.state?.activeProjectId;
          const plan = typeof readPlanned === "function" && pid ? readPlanned(pid) : null;
          if (!plan || !String(plan.text || "").trim())
            throw httpError(404, "the active project has no plan (planned.md) to share");
          item = pc.sync.share({ id: `plan_${String(plan.projectId).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "active"}`, kind: "plan", title: `Plan: ${shortText(plan.projectName, 100)}`, body: plan.text });
        } else item = pc.sync.share({ kind: b?.kind, title: b?.title, body: b?.body });
        return ok(res, { ok: true, item, ...peerSyncView(pc) });
      }
      if (act === "unshare") {
        if (!pc.sync.unshare(String(b?.id ?? ""))) throw httpError(404, "shared item not found");
        return ok(res, { ok: true, ...peerSyncView(pc) });
      }
      if (act === "now") {
        const r = await pc.m.syncWithPeer(pc.sync, String(b?.remoteId ?? ""), { fetchImpl: fetchFn(), label: peerLabel() });
        if (!r.ok)
          throw httpError(r.status === 401 ? 401 : r.status === 413 ? 413 : 409, r.error || "peer sync failed"); // R2-H1: honest failure, last good snapshot kept
        return ok(res, { ok: true, receivedCount: r.received, pushedCount: r.pushed, ...peerSyncView(pc) });
      }
      if (act === "revoke") {
        const done = b?.remoteId ? pc.sync.removeRemote(String(b.remoteId)) : pc.sync.revokePeer(String(b?.peerId ?? ""));
        if (!done) throw httpError(404, "peer not found");
        return ok(res, { ok: true, ...peerSyncView(pc) });
      }
      throw httpError(404, "unknown peer sync action");
    }
    if (m === "POST" && p === "/api/v2/peers/invite") {
      const b = await body(req, 4 * 1024);
      return ok(res, (await peers()).registry.createInvite({ projectId: b?.projectId, label: b?.label, ttlMs: b?.ttlMs }), 201);
    }
    if ((mt = new RegExp(`^/api/v2/peers/board/${ID_SEG}$`).exec(p)) && m === "GET") {
      const pc = await peers();
      const snap = pc.m.projectScopedBoardSnapshot(store?.state, (await handoff()).claims, mt[1]);
      if (!snap) throw httpError(404, "project not found");
      return ok(res, snap);
    }
    if ((mt = new RegExp(`^/api/v2/peers/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      const r = (await peers()).registry.revokePeer(mt[1]);
      if (!r.ok) throw httpError(404, "peer not found");
      return ok(res, r);
    }
    return false;
  }

  // ==== Entry, background work and shutdown ====
  async function handle(req, res, url) {
    if (closed || !(url.pathname.startsWith("/api/v2/") || PRODUCTION_GATE_PATH.test(url.pathname) || METHODS_UPGRADE_PATH.test(url.pathname)))
      return false;
    try {
      return await route(req, res, url);
    } catch (e) {
      const status = [400, 401, 404, 409, 413, 415].includes(e?.status) ? e.status : 400;
      if (!res.headersSent) send(res, status, { error: String(e?.message || e).split("\n")[0].slice(0, 500) });
      return true;
    }
  }

  /** v2.4: background work that must exist without any /api/v2 call: the opt-in CLI auto-update timer (unref'd). */
  let cliBoot = null;
  function startBackground({ cliCheckDelayMs = 60_000, cliIntervalMs } = {}) {
    if (closed || cliBoot) return;
    cliBoot = setTimeout(() => {
      cliWatcher().then((w) => {
        if (!closed)
          w.startAutoUpdateTimer({ ...(cliIntervalMs ? { intervalMs: cliIntervalMs } : {}), activeWorkerClis: activeClis });
      }).catch(() => {});
    }, Math.max(0, Number(cliCheckDelayMs) || 0));
    cliBoot.unref?.();
    workflows().then((wf) => { if (!closed && wf.store.runningRuns().length) ensureRunTracker(); }).catch(() => {});
  }

  async function close() {
    closed = true;
    if (cliBoot) {
      clearTimeout(cliBoot);
      cliBoot = null;
    }
    if (cliLoaded) { try { cliLoaded.stopAutoUpdateTimer(); } catch { /* best effort */ } }
    if (runTracker) {
      clearInterval(runTracker);
      runTracker = null;
    }
    if (unsubPermissions) {
      try { unsubPermissions(); } catch { /* best effort */ }
      unsubPermissions = null;
    }
    const gw = remoteGateway;
    remoteGateway = null;
    if (gw) { try { await gw.stop(); } catch { /* best effort: never hang shutdown */ } }
    if (previewsLoaded) { try { await previewsLoaded.stopAll(); } catch { /* best effort */ } }
    const ps = peerServer; // v2.4 Wave C2 (RMT-03): the opt-in peer listener closes every connection on shutdown
    peerServer = null;
    if (ps) { try { await ps.stop(); } catch { /* best effort: never hang shutdown */ } }
  }

  /** v2.4 Wave C2: an enabled plugin's sandboxed frame document (GET /api/plugins/frame in server/index.mjs) or null. */
  async function pluginFrame(id) {
    if (closed || typeof id !== "string") return null;
    try { return (await plugins()).frameDocument(id); } catch { return null; }
  }

  return { handle, close, startBackground, runWorkflow, settleRuns, machineQuotas, pluginFrame, localSnapshot: () => localSnapshot() };
}
