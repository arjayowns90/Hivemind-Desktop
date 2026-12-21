// v2.0.0 Integration Pass 1 — one modular router for every /api/v2/* route.
// server/index.mjs delegates here STRICTLY AFTER its Host / Origin / Sec-Fetch-Site / access-token checks, so nothing in
// this file re-implements auth. Every feature module is imported and instantiated lazily on first use (zero startup cost).
// Errors become a clean JSON `{ error }` (400 by default) — never a 500 with a stack trace.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const httpError = (status, message) => Object.assign(new Error(message), { status });
const isUnc = (p) => typeof p === "string" && /^[\\/]{2}/.test(p.trim());

/**
 * Read-only, metadata-only view of app state for paired Remote Companion devices. Never exposes chats, settings,
 * vault, paths or providers' credentials — just a busy flag and the active bees' name / status / short task.
 */
export function remoteStateProvider(store) {
  const workers = () => (Array.isArray(store?.state?.workers) ? store.state.workers : []).filter((w) => w && typeof w === "object");
  const short = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  return {
    status() {
      const active = workers().filter((w) => w.status === "working");
      return { running: active.length > 0, activeBees: active.length, summary: active.length ? `${active.length} bee${active.length === 1 ? "" : "s"} working` : "Idle" };
    },
    bees() {
      return workers().filter((w) => w.status === "working" && w.role !== "queen").slice(-50).map((w) => ({
        id: short(String(w.id ?? ""), 128), name: short(w.name, 60) || "bee", state: short(w.status, 30), task: short(w.task, 200),
      }));
    },
    diffs() { return []; },
  };
}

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
export function createV2Router({ dataDir, store = null, send, readBody, claimRegistry = null, noteBoard = null } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("createV2Router needs a dataDir");
  if (typeof send !== "function" || typeof readBody !== "function") throw new Error("createV2Router needs send + readBody");

  let closed = false;
  let previewsLoaded = null; // set once the preview manager exists, so close() never imports anything

  const workflows = lazy(async () => { const m = await import("./workflows.mjs"); return { m, store: new m.WorkflowStore({ dataDir }) }; });
  const previews = lazy(async () => { const m = await import("./worktree_preview.mjs"); previewsLoaded = m.createPreviewManager(); return previewsLoaded; });
  const live = (x) => { try { return (typeof x === "function" ? x() : x) || null; } catch { return null; } };
  const handoff = async () => { // v2.3: the orchestrator's live registry / board first; empty fallbacks only when none was passed in
    const claims = live(claimRegistry); const notes = live(noteBoard);
    if (claims && notes) return { claims, notes };
    const fb = await handoffFallback();
    return { claims: claims || fb.claims, notes: notes || fb.notes };
  };
  const handoffFallback = lazy(async () => { const m = await import("./handoff_notes.mjs"); return { claims: m.createClaimRegistry(), notes: m.createHandoffNoteBoard() }; });
  const batch = lazy(() => import("./batch_planner.mjs"));
  const cliWatcher = lazy(async () => (await import("./cli_watcher.mjs")).createCliWatcher({ dataDir }));
  const accounts = lazy(async () => (await import("./account_pool.mjs")).createAccountStore({ dataDir }));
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
    return {
      m,
      pairing: m.createPairingManager(),
      devices: m.createDeviceTokenStore({ dataDir }),
      approvals: m.createCommandApprovalStore(),
      audit: m.createAuditLogger(path.join(dataDir, "remote_audit.jsonl")),
    };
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
  const peers = lazy(async () => { const m = await import("./peer_collab.mjs"); return { m, registry: m.createPeerProjectRegistry({ dataDir }) }; });
  const dbStore = lazy(() => import("./db_store.mjs"));

  const body = (req, limit = 64 * 1024) => readBody(req, limit);
  const ok = (res, obj, status = 200) => { send(res, status, obj); return true; };

  async function route(req, res, url) {
    const m = req.method;
    const p = url.pathname;
    let mt;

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
      if (m === "GET") return ok(res, { workflows: wf.store.list({ projectId: url.searchParams.get("projectId") || null }) });
      if (m === "POST") return ok(res, { workflow: wf.store.create(await body(req)) }, 201);
    }
    if ((mt = new RegExp(`^/api/v2/workflows/${ID_SEG}$`).exec(p)) && m === "DELETE") {
      if (!(await workflows()).store.delete(mt[1])) throw httpError(404, "workflow not found");
      return ok(res, { ok: true });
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
      const cmdError = (await import("./worktree_preview.mjs")).validatePreviewCommand(b?.cmd, b?.args ?? []);
      if (cmdError) throw httpError(400, cmdError);
      if (typeof wt !== "string" || !path.isAbsolute(wt) || !fs.existsSync(wt) || !fs.statSync(wt).isDirectory()) {
        throw httpError(400, "worktreePath must be an existing absolute local folder");
      }
      const out = await (await previews()).start({ id: b.id, worktreePath: wt, cmd: b.cmd, args: b.args ?? [], portEnvVar: b.portEnvVar ?? "PORT", readyTimeoutMs: b.readyTimeoutMs });
      return ok(res, out, out?.status === "failed" ? 400 : 200);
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
      if (m === "GET") return ok(res, { notes: h.notes.list({ projectId: url.searchParams.get("projectId") || null }) });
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
      return ok(res, { preview: true, executed: false, ...wave });
    }

    // ---- CLI watcher
    if (m === "GET" && p === "/api/v2/cli-watcher/status") {
      const w = await cliWatcher();
      return ok(res, { autoUpdateEnabled: w.autoUpdateEnabled, clis: w.status() });
    }
    if ((mt = new RegExp(`^/api/v2/cli-watcher/${ID_SEG}/pin$`).exec(p)) && m === "POST") {
      const b = await body(req, 4 * 1024);
      const w = await cliWatcher();
      if (b?.version === null || b?.unpin === true) { w.unpinVersion(mt[1]); return ok(res, { ok: true, pinnedVersion: null }); }
      return ok(res, { ok: true, pinnedVersion: w.pinVersion(mt[1], b?.version) });
    }

    // ---- account pool (metadata only — never tokens)
    if (p === "/api/v2/accounts") {
      const a = await accounts();
      if (m === "GET") return ok(res, { accounts: a.list({ provider: url.searchParams.get("provider") || undefined }) });
      if (m === "POST") {
        const b = await body(req, 8 * 1024);
        if (isUnc(b?.configDir)) throw httpError(400, "configDir must be a local folder (UNC/network paths are not allowed)");
        return ok(res, { account: a.add({ provider: b?.provider, label: b?.label, configDir: b?.configDir }) }, 201);
      }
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

    // ---- plugins (local-only registry)
    if (m === "GET" && p === "/api/v2/plugins") return ok(res, { localOnly: true, plugins: (await plugins()).list() });
    if (m === "POST" && p === "/api/v2/plugins/install") {
      const b = await body(req, 8 * 1024);
      if (isUnc(b?.srcDir)) throw httpError(400, "network/UNC plugin sources are not allowed");
      return ok(res, { plugin: (await plugins()).installFromDir(b?.srcDir, { source: "local" }) }, 201);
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
    if (m === "GET" && p === "/api/v2/adblock/config") return ok(res, (await adblock()).nativeConfig({ webkit: process.platform !== "win32" }));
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

    // ---- remote gateway (disabled by default; these are local management routes only)
    if (m === "GET" && Object.hasOwn(COMPANION_FILES, p)) {
      const f = COMPANION_FILES[p];
      let buf;
      try { buf = fs.readFileSync(path.join(WEB_DIR, f.file)); } catch { throw httpError(404, "not found"); } // never echo a local path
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
      remoteGateway ||= r.m.createRemoteGatewayServer({
        pinManager: r.pairing, deviceStore: r.devices, approvalStore: r.approvals, auditLog: r.audit, stateProvider: remoteStateProvider(store),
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
    if (m === "GET" && p === "/api/v2/remote/devices") return ok(res, { devices: (await remote()).devices.list().map(publicDevice) });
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
    if (m === "GET" && p === "/api/v2/remote/approvals") return ok(res, { approvals: (await remote()).approvals.listPending() });

    // ---- peer collaboration
    if (m === "GET" && p === "/api/v2/peers") return ok(res, { peers: (await peers()).registry.listPeers({ projectId: url.searchParams.get("projectId") ?? undefined }) });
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

  async function handle(req, res, url) {
    if (closed || !url.pathname.startsWith("/api/v2/")) return false;
    try {
      return await route(req, res, url);
    } catch (e) {
      const status = [400, 404, 409, 413, 415].includes(e?.status) ? e.status : 400;
      if (!res.headersSent) send(res, status, { error: String(e?.message || e).split("\n")[0].slice(0, 500) });
      return true;
    }
  }

  async function close() {
    closed = true;
    const gw = remoteGateway;
    remoteGateway = null;
    if (gw) { try { await gw.stop(); } catch { /* best effort: never hang shutdown */ } }
    if (previewsLoaded) { try { await previewsLoaded.stopAll(); } catch { /* best effort */ } }
  }

  return { handle, close };
}
