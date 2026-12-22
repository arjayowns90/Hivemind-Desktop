// Mechanism: Data & Isolation — v2 module hardening (docs/DESIGN_RULES.md V2M-01..V2M-07): peer sync never truncates or
// wipes a snapshot, plugin upgrades are transactional, the plugin sandbox never leaks listeners, CLI updates are verified
// honestly under one lock, remote approvals surface failures with bounded tickets, account usage stays honest, and chat
// import picks one canonical transcript, parses one-line JSONL, streams the extra importers and reports failed saves.
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "v2_modules",
  mechanism: "Data & Isolation",
  rules: [
    "v2_modules:peer-sync-transfer-safe",
    "v2_modules:plugin-upgrade-transactional",
    "v2_modules:plugin-sandbox-open-gen",
    "v2_modules:cli-update-verified",
    "v2_modules:remote-approvals-bounded",
    "v2_modules:account-usage-honest",
    "v2_modules:chat-import-deterministic-bounded",
  ],
};

/** Body `{ … }` of the first function / method whose header matches `re` (its "(" must be inside the match). */
const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
const order = (body, a, b) => { const i = body.indexOf(a); const j = body.indexOf(b); return i >= 0 && j >= 0 && i < j; };

export async function run(ctx) {
  const out = [];
  const src = (f) => stripJsComments(ctx.text(f) || "");

  // V2M-01: peer sync — one >= 1 MiB transfer ceiling, errors never wipe the last good snapshot, serialized lifecycle,
  // superseded peer ids pruned.
  {
    const F = "server/peer_collab.mjs";
    const pc = src(F);
    const p = [];
    const cap = /export const PEER_TRANSFER_MAX_BYTES = (\d+) \* 1024 \* 1024;/.exec(pc);
    if (!cap || Number(cap[1]) < 1) p.push(`${F}: PEER_TRANSFER_MAX_BYTES must be one validated ceiling >= 1 MiB (50 x 16 KiB items + envelope)`);
    if (!/export const PEER_PUSH_MAX_BYTES = PEER_TRANSFER_MAX_BYTES;/.test(pc)) p.push(`${F}: push and pull must share PEER_TRANSFER_MAX_BYTES`);
    const fetchJson = fnBody(pc, /\basync function peerFetchJson\(/);
    if (/\.slice\(0,/.test(fetchJson) || /json \|\| \{\}/.test(fetchJson) || !/> PEER_TRANSFER_MAX_BYTES/.test(fetchJson)) p.push(`${F}: peerFetchJson() must refuse (never slice) an oversized reply and never turn bad JSON into {}`);
    const sync = fnBody(pc, /export async function syncWithPeer\(/);
    if (!order(sync, "if (!Array.isArray(pulled.items)) return fail(", "state.receive(")) p.push(`${F}: syncWithPeer() may only call receive() after a validated items array (errors return { ok: false })`);
    if (/items\.slice\(1\)/.test(sync) || /\bthrow e;/.test(sync)) p.push(`${F}: syncWithPeer() must return { ok: false, error } and never silently trim the push`);
    if (!/if \(!b \|\| !Array\.isArray\(b\.items\)\) return sendPeerJson\(res, 400/.test(fnBody(pc, /\n\s+async function handle\(req, res\)/))) p.push(`${F}: /peer/push must reject a snapshot without an items array (never wipe)`);
    if (!/if \(pendingStart\) return pendingStart;/.test(fnBody(pc, /\n\s+async function start\(\{ lan/))) p.push(`${F}: start() must coalesce on the in-flight pendingStart`);
    if (!/if \(pendingStart\) \{ try \{ await pendingStart; \}/.test(fnBody(pc, /\n\s+async function stop\(\)/))) p.push(`${F}: stop() must await an in-flight start() so a just-bound server is closed`);
    if (!/delete data\.received\[r\.remoteId\]/.test(fnBody(pc, /\n\s+function addRemote\(/))) p.push(`${F}: re-pairing a remote must prune the superseded remote's received collection`);
    if (!/pruneSupersededPeers\(cid, peerId\)/.test(fnBody(pc, /\n\s+function redeemInvite\(/))) p.push(`${F}: a peer re-joining with the same clientId must prune its superseded peer ids`);
    out.push(verdict("v2_modules:peer-sync-transfer-safe", p));
  }

  // V2M-02: plugin upgrades — staged entry validated, old folder moved to a backup (never deleted first), registry
  // committed, backup removed only after, restored on any failure.
  {
    const F = "server/plugins.mjs";
    const pl = src(F);
    const p = [];
    const commit = fnBody(pl, /\n\s+function commitInstall\(/);
    if (!order(commit, "pluginEntryStagingError(", "fs.renameSync(installDir, backup)") || !order(commit, "if (entryErr) throw new Error(entryErr);", "fs.renameSync(installDir, backup)")) p.push(`${F}: commitInstall() must validate the staged entry before touching the working folder`);
    if (!order(commit, "fs.renameSync(installDir, backup)", "fs.renameSync(staging, installDir)")) p.push(`${F}: commitInstall() must move the working plugin to <id>.bak-<ts>, never delete it up front`);
    if (!order(commit, "recordInstall(", "fs.rmSync(backup")) p.push(`${F}: the backup may only be deleted after the registry commit`);
    if (!/fs\.renameSync\(backup, installDir\)/.test(commit)) p.push(`${F}: a failed swap / registry write must restore the backup folder`);
    if (!/if \(prev\) state\.plugins\[manifest\.id\] = prev; else delete state\.plugins\[manifest\.id\];/.test(fnBody(pl, /\n\s+function recordInstall\(/))) p.push(`${F}: a failed registry write must restore the previous record`);
    const stage = fnBody(pl, /export function pluginEntryStagingError\(/);
    if (!/PLUGIN_ENTRY_MAX_BYTES/.test(stage) || !/"\.mjs"/.test(stage)) p.push(`${F}: pluginEntryStagingError() must enforce the 512 KiB frame limit and reject .mjs / ESM entries`);
    out.push(verdict("v2_modules:plugin-upgrade-transactional", p));
  }

  // V2M-03: plugin sandbox — a stale open() never mounts a frame or registers a `message` listener.
  {
    const F = "web/plugin_sandbox.js";
    const ps = src(F);
    const p = [];
    const open = fnBody(ps, /\n\s+async function open\(plugin, mountEl\)/);
    if (!order(open, "const gen = bumpGen(id);", "await api(")) p.push(`${F}: open() must take a generation before awaiting the frame URL`);
    if (!order(open, "if (stale()) return", "createPluginMessageBridge(") || !order(open, "await api(", "if (stale()) return")) p.push(`${F}: open() must bail out after the await when a newer open() / close() won (no leaked listener)`);
    if (!/bumpGen\(pluginId\)/.test(fnBody(ps, /\n\s+function close\(pluginId\)/))) p.push(`${F}: close() must cancel an in-flight open()`);
    out.push(verdict("v2_modules:plugin-sandbox-open-gen", p));
  }

  // V2M-04: CLI watcher — failed --help keeps the good snapshot; ONE shared per-CLI lock (cli_lock.mjs withLock) spans
  // install + verify + save; honest status. v2.5.0: ONE SEAT_TO_CLI map (gclaude / gemini -> agy), runs and workers
  // normalized separately, and no await between the runner's final holder() check and its spawn.
  {
    const F = "server/cli_watcher.mjs";
    const cw = src(F);
    const p = [];
    const probe = fnBody(cw, /\n\s+async function probeCli\(/);
    if (!/const capabilities = h\.ok \? parseHelpCapabilities\(h\.text\) : null;/.test(probe) || !/if \(!capabilities \|\| !capabilities\.flags\.length\)/.test(probe)) p.push(`${F}: probeCli() must ignore a failed / timed-out / empty --help and keep the last good capabilities`);
    const upd = fnBody(cw, /\n\s+async function updateCli\(/);
    const locked = fnBody(upd, /lock\.withLock\(cliId, \{ op: "binary-update"/);
    const lockedBody = (() => { const i = upd.indexOf('lock.withLock(cliId, { op: "binary-update"'); return i < 0 ? "" : upd.slice(i); })();
    if (!/import \{ createCliLock \} from "\.\/cli_lock\.mjs";/.test(cw) || /\bnew Set\(\)[^\n]*\n?[^\n]*\bupdating\b|\bconst updating = /.test(cw) || /updating\.(?:add|delete|has)\(/.test(cw)) p.push(`${F}: updates must use the shared cli_lock (no closure-private \`updating\` Set)`);
    if (!locked && !lockedBody) p.push(`${F}: updateCli() must hold cliLock.withLock(cliId, { op: "binary-update" }) across install, version verification and persist`);
    else if (!order(lockedBody, "runImpl(", "probeCli(cliId, verifyExe)") || !order(lockedBody, "probeCli(cliId, verifyExe)", "persist()")) p.push(`${F}: updateCli() must hold the per-CLI lock across install, version verification and persist (one withLock)`);
    if (!/ok: versionVerified,/.test(upd) || !/installExitOk/.test(upd)) p.push(`${F}: updateCli() must distinguish installExitOk from versionVerified and only report ok for a verified new version`);
    if (!/if \(r\.ok && r\.versionVerified\) updated\.push\(id\);/.test(fnBody(cw, /\n\s+async function autoUpdateTick\(/))) p.push(`${F}: autoUpdateTick() may only count verified upgrades as updated`);
    // the shared lock: one SEAT_TO_CLI map, runs never filtered by worker status, release in finally
    const L = "server/cli_lock.mjs";
    const cl = src(L);
    const map = /export const SEAT_TO_CLI = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(cl)?.[1] || "";
    if (!/gclaude: "agy"/.test(map) || !/gemini: "agy"/.test(map) || !/claude: "claude"/.test(map) || !/fable: "claude"/.test(map) || !/codex: "codex"/.test(map)) p.push(`${L}: SEAT_TO_CLI must map claude / fable -> claude, gclaude / gemini / agy -> agy, codex -> codex`);
    const busy = fnBody(cl, /\n\s+function busy\(\)/);
    if (!/cliIdsFromWorkers\(read\(getWorkers\)\)/.test(busy) || !/cliIdsFromRuns\(read\(getRuns\)\)/.test(busy) || /cliIdsFromWorkers\([^)]*getRuns/.test(busy)) p.push(`${L}: busy() must normalize workers and listRuns() SEPARATELY (runs have no status field)`);
    if (/status|ACTIVE_WORKER_STATUSES/.test(fnBody(cl, /export function cliIdsFromRuns\(/))) p.push(`${L}: cliIdsFromRuns() must count EVERY live run (presence means active), never a status filter`);
    if (!/finally \{\s*got\.release\(\);\s*\}/.test(fnBody(cl, /\n\s+async function withLock\(/))) p.push(`${L}: withLock() must always release in finally`);
    for (const { rel, text } of ctx.list({ under: "server" })) {
      if (rel === L || !/\.m?js$/.test(rel)) continue;
      const t = stripJsComments(text);
      if (/\bPROVIDER_TO_CLI\b/.test(t) || /gclaude:\s*["']claude["']/.test(t)) p.push(`${rel}: a second provider -> CLI map (SEAT_TO_CLI in ${L} is the only one; gclaude runs on agy)`);
    }
    // the runner: wait visibly, then holder() + spawn in ONE synchronous tick
    const R = "server/runners.mjs";
    const rn = src(R);
    const wait = fnBody(rn, /\nasync function spawnWhenCliFree\(/);
    const hAt = wait.indexOf("cliLock.holder(cli)"); const sAt = wait.indexOf("handle: launch()");
    if (!/export function configureCliLock\(/.test(rn) || hAt < 0 || sAt < 0 || hAt > sAt || /\bawait\b/.test(wait.slice(hAt, sAt))) p.push(`${R}: spawnWhenCliFree() must re-check cliLock.holder() and spawn in the same tick (no await in between)`);
    // v2.5.0 (#5 / #6): cancellation + live permission are re-checked in that same tick; waitFree never answers ok to an aborted caller
    if (!/if \(signal\?\.aborted \|\| isCancelled\?\.\(\)\) return \{ ok: false, reason: "aborted"/.test(wait) || !/const perm = revalidate \? revalidate\(\) : null;/.test(wait)) p.push(`${R}: spawnWhenCliFree() must re-check cancellation and the live permission right before launch`);
    const wf = fnBody(src("server/cli_lock.mjs"), /async function waitFree\(/);
    if (!/if \(signal\?\.aborted\) return \{ ok: false, reason: "aborted", holder: holder\(cli\) \};\n\s*return \{ ok: true \};/.test(wf)) p.push("server/cli_lock.mjs: waitFree() must check signal.aborted before every { ok: true }");
    const sr = fnBody(rn, /export function startRun\(/);
    if (!/if \(!\(cliLock && runCli && cliLock\.holder\(runCli\)\)\) \{[^\n]*\n\s*let h;\n\s*try \{ h = spawnNow\(null\);/.test(sr) || !/spawnWhenCliFree\(runCli, \(\) => spawnNow\(runId\)/.test(sr)) p.push(`${R}: startRun() must route every CLI spawn through the shared lock (fast path or spawnWhenCliFree)`);
    const idx = src("server/index.mjs");
    if (!/createCliLock\(\{ getWorkers: \(\) => store\.state\.workers, getRuns: \(\) => \(runners\.listRuns/.test(idx) || !/runners\.configureCliLock\(cliLock\)/.test(idx) || !/createV2Router\(\{\s*dataDir, store, send, readBody, cliLock,/.test(idx)) p.push("server/index.mjs: ONE cliLock (workers + listRuns) must be shared by the runners and the v2 router");
    if (!/createCliWatcher\(\{\s*dataDir, cliLock: lock,/.test(src("server/v2_routes.mjs"))) p.push("server/v2_routes.mjs: the CLI watcher must use the shared cliLock");
    out.push(verdict("v2_modules:cli-update-verified", p));
  }

  // V2M-05: remote approvals — callback failures surfaced, tickets pruned, polls never double-verify or re-save.
  {
    const F = "server/remote_gateway.mjs";
    const gw = src(F);
    const p = [];
    if (/\/\* the decision itself is recorded \*\//.test(ctx.text(F) || "") || !/approvals\.markFailed\(r\.ticket\.id, why\)/.test(gw)) p.push(`${F}: an onApprove / onDeny throw or { ok: false } must mark the ticket failed and answer an error`);
    const cap = /export const MAX_TERMINAL_TICKETS = (\d+);/.exec(gw);
    if (!cap || Number(cap[1]) > 1000) p.push(`${F}: settled tickets must be capped (MAX_TERMINAL_TICKETS <= 1000)`);
    for (const [name, re] of [["create", /\n\s+create\(\{ command/], ["decide", /\n\s+decide\(id, \{/], ["listPending", /\n\s+listPending\(\)/]]) if (!/prune\(\)/.test(fnBody(gw, re))) p.push(`${F}: ${name}() must prune expired / excess tickets`);
    const verify = fnBody(gw, /\n\s+verify\(token\)/);
    if (!/DEVICE_LAST_SEEN_SAVE_MS/.test(verify) || /match\.lastSeenAt = t;\s*save\(\);/.test(verify)) p.push(`${F}: verify() must coalesce lastSeenAt writes (>= DEVICE_LAST_SEEN_SAVE_MS)`);
    if (!/handleRemoteApprovals\(\{ devices, approvals, device \}\)/.test(gw)) p.push(`${F}: the listener must pass its already-verified device into handleRemoteApprovals()`);
    if (!/devices\.flush\?\.\(\)/.test(fnBody(gw, /\n\s+async function stop\(\)/))) p.push(`${F}: stop() must flush coalesced device writes`);
    out.push(verdict("v2_modules:remote-approvals-bounded", p));
  }

  // V2M-06: account pool — unknown usage stays null, one freshness window, monotonic snapshots, usage cleaned on remove.
  {
    const F = "server/account_pool.mjs";
    const ap = src(F);
    const p = [];
    const pct = fnBody(ap, /export function finitePct\(/);
    if (!/v === null \|\| v === undefined/.test(pct) || !/typeof v === "boolean"/.test(pct) || !/v\.trim\(\) === ""/.test(pct)) p.push(`${F}: finitePct() must return null for null / undefined / "" / booleans (never a fake 0 %)`);
    if (!/export const DEFAULT_USAGE_FRESHNESS_MS = /.test(ap) || !/staleMs = DEFAULT_USAGE_FRESHNESS_MS/.test(ap) || !/export const MACHINE_STALE_MS = DEFAULT_USAGE_FRESHNESS_MS;/.test(ap) || /staleMs = \d/.test(ap)) p.push(`${F}: every freshness default must use the one DEFAULT_USAGE_FRESHNESS_MS`);
    if (!/snap\.updatedAt >= existing\.updatedAt/.test(fnBody(ap, /\n\s+function upsert\(/))) p.push(`${F}: an older machine snapshot must never overwrite a newer one`);
    if (!/usage\.delete\(gone\.id\)/.test(fnBody(ap, /\n\s+function remove\(id\)/))) p.push(`${F}: removing an account must drop its in-memory usage`);
    out.push(verdict("v2_modules:account-usage-honest", p));
  }

  // V2M-07: chat import — one canonical candidate order, one-line JSONL, OpenCode sibling fingerprint, async bounded
  // extra importers with an image RAM cap, and a failed final save surfaced.
  {
    const F = "server/chat_import.mjs";
    const ci = src(F);
    const p = [];
    if (!/\.sort\(compareCandidates\)/.test(fnBody(ci, /export async function scanImportableChats\(/)) || !/cands\.sort\(compareCandidates\)/.test(fnBody(ci, /export async function loadChat\(/))) p.push(`${F}: listing and loadChat() must order duplicate candidates with the same compareCandidates()`);
    if (!/createFlexibleFeeder\(/.test(fnBody(ci, /export function parseFlexibleTranscript\(/))) p.push(`${F}: parseFlexibleTranscript() must feed a one-record (single-line JSONL) transcript`);
    if (!/openCodeSiblingFingerprint\(/.test(ci.slice(ci.indexOf("const cacheKey ="), ci.indexOf("function rememberSummary(")))) p.push(`${F}: the summary cache key must include OpenCode's sibling message / part mtimes`);
    const doc = fnBody(ci, /\nasync function parseDocChat\(/) + fnBody(ci, /\nasync function loadOpenCodeSession\(/);
    if (!doc || /\breadText\(|readFileSync|\breadJsonFile\(/.test(doc)) p.push(`${F}: the extra importers must read asynchronously (no blocking readFileSync of up to 64 MiB)`);
    if (!/export const PENDING_IMAGE_RAM_MAX = (?:[1-9]|[12]\d|3[0-2]) \* 1024 \* 1024;/.test(ci) || !/this\.imgBudget\.left/.test(fnBody(ci, /\n  user\(raw, at/))) p.push(`${F}: pending pasted images must stay under one aggregate RAM cap (<= 32 MiB)`);
    const auto = fnBody(ci, /export async function autoImportChats\(/);
    if (!/result\.saveError =/.test(auto) || /store\.save\(\); \} catch \{ result\.failed\+\+; \}/.test(auto)) p.push(`${F}: autoImportChats() must surface a failed final save instead of reporting imported: N`);
    out.push(verdict("v2_modules:chat-import-deterministic-bounded", p));
  }
  return out;
}
