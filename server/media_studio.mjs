// The Media Studio service (v2.11.0): ties the library, FFmpeg, ComfyUI, the GPU lease and Higgsfield together.
// Everything in here starts from a click in the Media panel. It is never called by the Queen, a bee, a workflow or a timer.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AMD_NOTICE, CUSTOM_NODE_WARNING, EXPERIMENTAL_VIDEO_NOTICE, STARTER_IMAGE, checkNodes, createComfyBridge, fillWorkflow, normalizeComfyUrl, parseWorkflow } from "./comfy_bridge.mjs";
import { paidServerReport } from "./extensions.mjs";
import { createGpuLease } from "./gpu_lease.mjs";
import { createMcpClient } from "./mcp_http_client.mjs";
import { createMcpOAuth } from "./mcp_oauth.mjs";
import { createMediaFfmpeg } from "./media_ffmpeg.mjs";
import { isUncPath } from "./local_open.mjs";
import { ASPECTS, DIRECTOR, compileShot, draftRequest, parseShotDrafts } from "./media_prompt.mjs";
import { createSpendGate, priceState, requestHash } from "./media_spend.mjs";
import { createMediaStore, sniffMedia } from "./media_store.mjs";
import { buildArgs, createHiggsfield, higgsfieldConnectEnabled, priceArgs, HIGGSFIELD_HOSTS, HIGGSFIELD_MCP_URL, HIGGSFIELD_RESOURCE_METADATA, HIGGSFIELD_WEB } from "./provider_higgsfield.mjs";

export const HANDOFF_SITES = Object.freeze({ kling: { name: "Kling", url: "https://app.klingai.com/" }, higgsfield: { name: "Higgsfield", url: HIGGSFIELD_WEB } });
/** Voices that cannot cost anything. OpenAI's paid voice is not on this list and is never a fallback. */
const OFFLINE_VOICES = Object.freeze(["kokoro", "piper"]); // the panel picks one of these first; Edge is always the user's own choice
export const DRAFT_VOICES = Object.freeze({ kokoro: "Kokoro, on this PC", piper: "Piper, on this PC", edge: "Edge, online (the text is sent to Microsoft)" });
export const COMFY_LIMITS = Object.freeze({ pollMs: 1500, lostPollMs: 5000, maxMs: 6 * 3600_000, cancelWaitMs: 6000 });
/** The largest finished file that is fetched from ComfyUI or Higgsfield. */
const FETCH_MAX_BYTES = 4096 * 1024 * 1024;
const REPORT_CACHE_MS = 3000;
const UNCERTAIN = "Refused or uncertain \u2014 check the Higgsfield website before trying again.";
const NOT_STARTED = "The generation was not started.";
export const PAID_POLL = Object.freeze({ firstMs: 5000, maxMs: 20_000, totalMs: 45 * 60_000 });
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const short = (e) => (e?.status ? String(e.message).split("\n")[0].slice(0, 300) : "something went wrong");

export function createMediaStudio({
  store, dataDir, homeDir, keystore, orchestrator, listRuns, checkHardware, getProtocol, emit = () => {}, refreshSecrets = async () => {}, voice = () => null,
  getMachine = () => ({}), setMachine = () => {}, openFolder = async () => ({ ok: false }), fetchImpl, comfyFetch, ffmpegOptions = {}, oauthOptions = {}, storeOptions = {}, openOutput,
  comfyLimits = {}, paidPoll = {}, now = Date.now, clientVersion = "1", sessionToken = "", higgsfieldEnabled = higgsfieldConnectEnabled(),
} = {}) {
  const LIMITS = { ...COMFY_LIMITS, ...comfyLimits }; const POLL = { ...PAID_POLL, ...paidPoll };
  const lib = createMediaStore({ store, dataDir, now, ...storeOptions });
  const changed = (projectId) => emit("media_update", { projectId }); const connectionsChanged = () => emit("media_connections", {});
  const lease = createGpuLease({ orchestrator, listRuns, checkHardware, getProtocol, onChange: connectionsChanged });
  const comfy = createComfyBridge({ getUrl: () => getMachine().comfyUrl, ...(comfyFetch ? { fetchImpl: comfyFetch } : {}) });
  let caps = null; let balance = null; // what the signed-in account offers, read on a click
  let progress = null; // { runId, projectId, value } of the running FFmpeg job
  let lastEmit = 0;
  const ffmpeg = createMediaFfmpeg({ getSavedPath: () => getMachine().ffmpegPath || null, onProgress: (v) => { if (progress) { progress.value = v; if (now() - lastEmit > 700) { lastEmit = now(); changed(progress.projectId); } } }, ...ffmpegOptions });
  const oauth = createMcpOAuth({ resource: HIGGSFIELD_MCP_URL, resourceMetadataUrl: HIGGSFIELD_RESOURCE_METADATA, hosts: HIGGSFIELD_HOSTS, keystore, onTokens: refreshSecrets, onAccount: () => { caps = null; balance = null; higgs.forget(); gate.clear(); }, onChange: connectionsChanged, now, ...(fetchImpl ? { fetchImpl } : {}), ...oauthOptions });
  const higgs = createHiggsfield({ client: createMcpClient({ url: HIGGSFIELD_MCP_URL, getToken: () => oauth.accessToken(), clientInfo: { name: "Hivemind Desktop", version: clientVersion }, ...(fetchImpl ? { fetchImpl } : {}) }), ...(openOutput ? { open: openOutput } : {}) });
  // An approval belongs to this launch of the app (its window token, or a random one) and to the sign-in it was asked under.
  const launch = crypto.createHash("sha256").update(sessionToken || crypto.randomBytes(32)).digest("hex");
  const gate = createSpendGate({ now, session: () => `${launch}:${oauth.signInId()}` });
  const mayConnect = () => { if (!higgsfieldEnabled) throw err(403, "the Higgsfield connection is switched off in this version; use the website", "switched_off"); };

  let closed = false; let recovered = false; let job = null; // the one ComfyUI job: { run, ac, promptId, leaseId, done }
  let lastComfy = null; const busy = new Map(); // runId -> AbortController of a paid call or a download in flight
  const watchers = new Map(); // runId -> timer of a read-only status look
  /** Work that was cut off by a restart is named as such, once. Nothing is started again. */
  function recover() {
    if (recovered) return; recovered = true; lib.pruneStaging();
    for (const r of lib.runs.open()) {
      if (r.provider === "higgsfield") { if (r.status === "submitting") lib.runs.update(r.id, { status: "unknown", message: "Hivemind closed while this was being sent. It is not sent again. Look at Higgsfield's website." }); } else lib.runs.update(r.id, { status: "interrupted", message: "Hivemind was closed during this run." });
    }
  }
  const mayStart = () => { if (closed || ["end_now", "wind_down"].includes(getProtocol()) || orchestrator().updateHold) throw err(409, "nothing new starts right now", "held_back"); };
  const runOut = (r) => ({ id: r.id, projectId: r.projectId, shotId: r.shotId ?? null, provider: r.provider, kind: r.outputKind || null, status: r.status, message: r.message || "", label: r.label || "", price: r.price || null, assetIds: r.assetIds || [], canCheck: r.provider === "higgsfield" && Boolean(r.jobId), canClose: closable(r), progress: progress?.runId === r.id ? progress.value : null, createdAt: r.createdAt, updatedAt: r.updatedAt });
  const setRun = (id, patch) => { const r = lib.runs.update(id, patch); changed(r.projectId); return r; };
  /** The user may close a paid run whose end Hivemind cannot learn: unclear, a check that failed, or no end after the whole waiting time. */
  const closable = (r) => r.provider === "higgsfield" && !busy.has(r.id) && (r.status === "unknown" || (r.status === "submitted" && Boolean(r.message || now() - r.createdAt > POLL.totalMs)));
  const own = (row, projectId, what) => { if (row.projectId !== projectId) throw err(404, `unknown ${what}`); return row; };
  const compile = (shot, target) => { const all = lib.bible.list(shot.projectId); return compileShot({ shot, characters: all.filter((x) => x.kind === "character"), palettes: all.filter((x) => x.kind === "palette"), target }); };
  /** A result joins its shot. The shot may be gone by now; the file stays in the library either way. */
  const joinShot = (shotId, assetId) => { if (shotId) try { lib.shots.addTake(shotId, assetId); gate.voidShot(shotId); } catch { /* the shot was removed */ } };

  // ==== Reading ====
  function overview(projectId) {
    lib.project(projectId); recover();
    return { boards: lib.boards.list(projectId), shots: lib.shots.list(projectId), bible: lib.bible.list(projectId).map(({ workflow, ...x }) => x), assets: lib.assets.list(projectId), runs: lib.runs.list(projectId).map(runOut), summary: lib.assets.summary(projectId), options: { director: DIRECTOR, aspects: Object.keys(ASPECTS) } };
  }
  let report = null; // { at, list }: read again after a few seconds, the panel asks more than once a second during an export
  const paidServers = () => { if (!report || Math.abs(now() - report.at) >= REPORT_CACHE_MS) report = { at: now(), list: paidServerReport({ homeDir, dataDir }) }; return report.list; };
  async function connections() {
    const v = (() => { try { return voice()?.modelStatus?.().ready || {}; } catch { return {}; } })(); const m = getMachine(); const l = lease.status(); const s = higgsfieldEnabled ? await oauth.status() : { connected: false, signingIn: false, account: "", error: "" };
    if (!s.connected) { caps = null; balance = null; }
    return {
      higgsfield: { enabled: higgsfieldEnabled, ...s, checked: Boolean(caps), balance, image: caps?.image ? { models: caps.image.models } : null, video: caps?.video ? { models: caps.video.models } : null, references: Boolean(caps?.upload) },
      comfy: { url: comfy.url(), checked: lastComfy, starter: { id: STARTER_IMAGE.id, name: STARTER_IMAGE.name }, lease: l ? { state: l.state, label: l.label, since: l.since, lost: Boolean(job?.lost) } : null, amdNotice: AMD_NOTICE, customNodeWarning: CUSTOM_NODE_WARNING, videoNotice: EXPERIMENTAL_VIDEO_NOTICE },
      ffmpeg: { savedPath: m.ffmpegPath || "", checked: ffmpegState },
      voices: Object.entries(DRAFT_VOICES).filter(([id]) => id === "edge" || v[id] === true).map(([id, label]) => ({ id, label, offline: OFFLINE_VOICES.includes(id) })),
      bees: { claude: "blocked", others: paidServers() },
      sites: Object.entries(HANDOFF_SITES).map(([id, x]) => ({ id, ...x })),
    };
  }
  let ffmpegState = null;
  async function checkFfmpeg() { const p = await ffmpeg.probe({ fresh: true }); ffmpegState = p.ok ? { ok: true, version: p.version } : { ok: false, reason: p.reason }; connectionsChanged(); return ffmpegState; }
  async function setFfmpegPath(raw) { const p = String(raw ?? "").trim(); if (p && (!path.isAbsolute(p) || isUncPath(p) || isUncPath(path.resolve(p)) || !/^ffmpeg(?:\.exe)?$/i.test(path.basename(p)))) throw err(400, "pick the file ffmpeg.exe on this PC (no network folders)", "bad_path"); setMachine({ ffmpegPath: p || null }); ffmpeg.forget(); return checkFfmpeg(); }

  // ==== FFmpeg work ====
  const sha256File = (file) => new Promise((resolve, reject) => { const h = crypto.createHash("sha256"); fs.createReadStream(file).on("data", (c) => h.update(c)).on("error", reject).on("end", () => resolve(h.digest("hex"))); });
  /** A finished temp file becomes an asset, or it is removed: whatever goes wrong here leaves no file behind. */
  async function keep(file, { projectId, group, name, origin, extra }) {
    try {
      const fh = await fs.promises.open(file, "r"); let head; try { head = Buffer.alloc(4096); const { bytesRead } = await fh.read(head, 0, 4096, 0); head = head.subarray(0, bytesRead); } finally { await fh.close(); }
      const type = sniffMedia(head); if (!type) throw err(502, "the finished file is not readable", "unreadable");
      return lib.assets.adopt(file, { projectId, group, type, name, origin, sha256: await sha256File(file), bytes: fs.statSync(file).size, extra });
    } catch (e) { fs.rmSync(file, { force: true }); throw e; }
  }
  /**
   * Everything FFmpeg does for the user. The slot is taken before the first wait, so END NOW also reaches the preparation,
   * and it is given back when the result is in the library: here, or by background() once `handOn()` was called.
   */
  async function withFfmpeg(label, prepare) {
    const slot = ffmpeg.claim(label); let handedOn = false;
    const alive = () => { if (slot.signal.aborted) throw err(499, "stopped", "stopped"); mayStart(); };
    try { return await prepare(slot, alive, () => { handedOn = true; }); } catch (e) { const stopped = slot.signal.aborted; slot.cancel(); throw stopped ? err(499, "stopped", "stopped") : e; } finally { if (!handedOn) slot.release(); }
  }
  /** One background job with a run row. The caller gets the row at once; the panel follows it live. */
  function background({ projectId, shotId = null, label, kind, slot }, work) {
    const run = lib.runs.create({ projectId, shotId, provider: "ffmpeg", status: "running", label, outputKind: kind }); progress = { runId: run.id, projectId, value: 0 };
    work(run).then((a) => { setRun(run.id, { status: "done", assetIds: [a.id] }); }, (e) => { setRun(run.id, { status: e?.code === "stopped" ? "stopped" : "failed", message: short(e) }); }).catch(() => {}).finally(() => { if (progress?.runId === run.id) progress = null; slot.release(); changed(projectId); });
    changed(projectId); return runOut(run);
  }
  async function startReel({ projectId, boardId, aspect = "16:9", fps = 30, musicId = null, musicVolume = 0.5, voices = true }) {
    recover(); mayStart(); own(lib.boards.list(projectId).find((b) => b.id === boardId) || { projectId: null }, projectId, "board");
    if (!Object.hasOwn(ASPECTS, aspect)) throw err(400, "unknown picture format", "bad_reel"); if (![24, 25, 30, 60].includes(Number(fps))) throw err(400, "choose 24, 25, 30 or 60 frames per second", "bad_reel");
    return withFfmpeg("The reel export", async (slot, alive, handOn) => {
      const p = await ffmpeg.probe({ signal: slot.signal }); if (!p.ok) throw err(409, p.reason, p.code); alive();
      const shots = lib.shots.list(projectId, boardId).filter((s) => s.selectedTakeId); if (!shots.length) throw err(409, "no shot has a chosen take yet; import or make one first", "no_takes");
      const clips = []; const tracks = []; let at = 0; let size = 0;
      for (const s of shots) {
        const a = lib.assets.row(s.selectedTakeId); const file = lib.assets.path(a.id); size += a.bytes;
        if (a.type === "image") clips.push({ path: file, still: true, start: 0, duration: s.durationSec, hasAudio: false });
        else {
          const m = await ffmpeg.info(file, { signal: slot.signal }); if (!m.hasVideo || !(m.durationSec > 0)) throw err(415, `the take of "${s.title || "a shot"}" is not a video`, "unreadable");
          const start = Math.min(s.trimStart || 0, Math.max(0, m.durationSec - 0.1)); const end = s.trimEnd && s.trimEnd > start ? Math.min(s.trimEnd, m.durationSec) : m.durationSec;
          clips.push({ path: file, start, duration: Math.round((end - start) * 1000) / 1000, hasAudio: m.hasAudio });
        }
        if (voices && s.voiceId) tracks.push({ path: lib.assets.path(s.voiceId), volume: 1, startSec: at });
        at += clips.at(-1).duration;
      }
      if (musicId) { const a = own(lib.assets.row(musicId), projectId, "file"); if (a.type !== "audio") throw err(415, "choose an audio file as music", "bad_reel"); tracks.push({ path: lib.assets.path(a.id), volume: Math.min(2, Math.max(0, Number(musicVolume) || 0)), startSec: 0 }); }
      const [width, height] = ASPECTS[aspect]; await lib.needRoom(Math.max(size * 2, 200 * 1024 * 1024)); alive();
      const work = ffmpeg.reel({ clips, tracks, width, height, fps: Number(fps), tmp: lib.stagingPath("mp4"), slot }); work.catch(() => {}); // the run row reports it
      const out = background({ projectId, label: "Reel", kind: "video", slot }, async () => { const r = await work; return keep(r.file, { projectId, group: "render", name: `Reel ${aspect.replace(":", "x")}.mp4`, origin: "reel", extra: { durationSec: r.info.durationSec, width, height } }); }); handOn(); return out;
    });
  }
  async function startResize({ projectId, assetId, width, height, shotId = null }) {
    recover(); mayStart(); const a = own(lib.assets.row(assetId), projectId, "file"); if (a.type !== "video") throw err(415, "only a video can be resized here", "unreadable");
    const w = Number(width); const h = Number(height); if (![w, h].every((n) => Number.isInteger(n) && n >= 64 && n <= 4096)) throw err(400, "choose a size between 64 and 4096", "bad_size");
    return withFfmpeg("The resize", async (slot, alive, handOn) => {
      const file = lib.assets.path(a.id); const m = await ffmpeg.info(file, { signal: slot.signal }); await lib.needRoom(a.bytes * 4); alive();
      const work = ffmpeg.resize({ file, width: w, height: h, durationSec: m.durationSec, tmp: lib.stagingPath("mp4"), slot }); work.catch(() => {});
      const row = background({ projectId, shotId, label: `Resize to ${w} x ${h}`, kind: "video", slot }, async () => { const r = await work; const out = await keep(r.file, { projectId, group: "render", name: `${a.name} ${w}x${h}.mp4`, origin: "resized", extra: { durationSec: r.info.durationSec, width: w, height: h } }); joinShot(shotId, out.id); return out; }); handOn(); return row;
    });
  }
  async function grabFrame({ projectId, assetId, at = 0 }) {
    recover(); mayStart(); const a = own(lib.assets.row(assetId), projectId, "file"); if (a.type !== "video") throw err(415, "pick a video to take a picture from", "unreadable");
    const t = Number(at); if (!Number.isFinite(t) || t < 0) throw err(400, "choose a time in the clip", "bad_time");
    return withFfmpeg("The frame grab", async (slot, alive) => {
      await lib.needRoom(50 * 1024 * 1024); alive(); const r = await ffmpeg.frame({ file: lib.assets.path(a.id), at: t, tmp: lib.stagingPath("png"), slot });
      const out = await keep(r.file, { projectId, group: "ref", name: `Frame of ${a.name}.png`, origin: "frame" }); changed(projectId); return out;
    });
  }
  /** A spoken draft line. The engine is the user's own pick; an engine that is not ready is an error, never a switch to another one. */
  async function draftVoice({ projectId, shotId, text, engine }, { signal = null } = {}) {
    lib.project(projectId); mayStart(); if (!Object.hasOwn(DRAFT_VOICES, String(engine))) throw err(400, "choose Kokoro, Piper or Edge", "bad_voice");
    const shot = own(lib.shots.get(shotId), projectId, "shot"); const say = String(text ?? shot.dialogue ?? "").trim(); if (!say) throw err(400, "write a line first", "no_text"); if (say.length > 1200) throw err(400, "one draft line has at most 1200 characters", "too_long");
    const v = voice(); if (!v) throw err(409, "voices are not available", "no_voice");
    const r = await v.tts({ text: say, engine }, { signal }); if (r.engine !== engine) throw err(502, "another voice answered than the one you picked, so it was not kept", "wrong_voice");
    const a = await lib.assets.intake([Buffer.from(r.audio)], { projectId, group: "render", name: `Draft voice ${shot.title || "line"}`, origin: `draft voice ${engine}`, kinds: ["audio"] });
    const next = lib.shots.update(shotId, { voiceId: a.id }, null); gate.voidShot(shotId); changed(projectId); return { asset: a, shot: next };
  }

  // ==== Browser handoff — the user does the rest by hand on the website ====
  const handoffs = new Map(); // id -> folder
  function handoff({ projectId, shotId, site }) {
    const s = HANDOFF_SITES[site]; if (!s) throw err(400, "unknown website", "bad_site");
    const shot = own(lib.shots.get(shotId), projectId, "shot"); const c = compile(shot, site); const frames = [shot.startFrameId, shot.endFrameId, shot.sketch.guideId, ...shot.refIds].filter(Boolean);
    let id = null; let files = []; if (frames.length) { const h = lib.stageHandoff(projectId, frames); id = path.basename(h.dir); files = h.files; handoffs.set(id, h.dir); }
    return { site, name: s.name, url: s.url, prompt: c.prompt, negative: c.negative, truncated: c.truncated, handoffId: id, files };
  }
  async function openHandoff(id) { const dir = handoffs.get(String(id)); if (!dir || !fs.existsSync(dir)) throw err(404, "these frames are gone; prepare them again", "gone"); return openFolder(dir); }

  // ==== ComfyUI ====
  const sleep = (ms, signal) => new Promise((resolve) => { if (signal?.aborted) return resolve(); const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }; const t = setTimeout(done, ms); t.unref?.(); signal?.addEventListener("abort", done, { once: true }); });
  async function checkComfy({ signal = null } = {}) {
    try { const r = await comfy.check({ signal }); lastComfy = { ok: true, device: r.device, version: r.version, checkpoints: r.checkpoints, busy: r.busy, starter: checkNodes(parseWorkflow(STARTER_IMAGE.graph).classes, r.objectInfo).ok && r.checkpoints.length > 0, at: now() }; } catch (e) { if (signal?.aborted) throw e; lastComfy = { ok: false, reason: short(e), at: now() }; }
    connectionsChanged(); return lastComfy;
  }
  function setComfyUrl(raw) { if (job) throw err(409, "a ComfyUI job is still running", "busy"); const v = String(raw ?? "").trim(); setMachine({ comfyUrl: v ? normalizeComfyUrl(v) : null }); lastComfy = null; connectionsChanged(); return { url: comfy.url() }; }
  function importWorkflow({ projectId, text, name }) { const w = parseWorkflow(text); const row = lib.bible.addWorkflow({ projectId, name, workflow: w.graph, info: { classes: w.classes, slots: w.slots, kind: w.kind } }); changed(projectId); const { workflow, ...out } = row; return out; }
  /** Would this workflow run here? Asked before every start, and shown before the button is active. */
  async function workflowCheck({ projectId, workflowId }, { signal = null } = {}) {
    const w = workflowId === STARTER_IMAGE.id ? { name: STARTER_IMAGE.name, ...parseWorkflow(STARTER_IMAGE.graph) } : (() => { const b = own(lib.bible.get(workflowId), projectId, "workflow"); if (b.kind !== "workflow") throw err(404, "unknown workflow"); return { name: b.name, ...parseWorkflow(b.workflow) }; })();
    const info = await comfy.objectInfo({ signal }); const n = checkNodes(w.classes, info);
    return { ...w, ok: n.ok, missing: n.missing, custom: n.custom, needsCheckpoint: w.slots.includes("checkpoint") };
  }
  async function startComfy({ projectId, shotId, workflowId = STARTER_IMAGE.id, checkpoint = "", seed = null, acceptCustom = false, acceptVideo = false }) {
    recover(); mayStart(); const shot = own(lib.shots.get(shotId), projectId, "shot"); if (job) throw err(409, "a ComfyUI job is still running", "busy");
    // On the books before the first wait: END NOW and a restart see it, and a second click cannot start a second one.
    let finish; const mine = { ac: new AbortController(), wake: new AbortController(), promptId: null, lost: false, done: new Promise((r) => { finish = r; }), projectId }; job = mine; const { signal } = mine.ac; let got = null;
    const over = () => { got?.release?.(); if (job === mine) job = null; connectionsChanged(); finish(); };
    const alive = () => { if (signal.aborted) throw err(499, "stopped", "stopped"); mayStart(); };
    try {
      const w = await workflowCheck({ projectId, workflowId }, { signal }); alive();
      if (!w.ok) throw err(409, `this ComfyUI does not have: ${w.missing.slice(0, 5).join(", ")}`, "missing_nodes");
      if (w.custom.length && acceptCustom !== true) throw err(409, CUSTOM_NODE_WARNING, "custom_nodes", { details: { custom: w.custom.slice(0, 40) } });
      if (w.kind === "video" && acceptVideo !== true) throw err(409, EXPERIMENTAL_VIDEO_NOTICE, "experimental_video");
      const c = compile(shot, "comfy"); if (!c.prompt) throw err(400, "describe the shot first", "no_prompt");
      const ratio = c.settings.width / c.settings.height; const side = (n) => Math.max(256, Math.round(n / 64) * 64); const size = [side(1024 * Math.sqrt(ratio)), side(1024 / Math.sqrt(ratio))]; // about one megapixel, in steps every model takes
      const values = { prompt: c.prompt, negative: c.negative, seed: Number.isSafeInteger(seed) && seed >= 0 ? seed : crypto.randomInt(0, 2 ** 47), width: size[0], height: size[1], frames: Math.min(241, Math.round(shot.durationSec * 16) + 1) };
      if (w.needsCheckpoint) { const list = lastComfy?.checkpoints || (await checkComfy({ signal })).checkpoints || []; if (!list.includes(checkpoint)) throw err(400, "choose one of the models ComfyUI has", "bad_model"); values.checkpoint = checkpoint; }
      const frame = w.slots.includes("start_frame") ? (shot.startFrameId ? lib.assets.outboundImage(shot.startFrameId, projectId) : (() => { throw err(400, "this workflow needs a start picture", "no_frame"); })()) : null;
      await lib.needRoom(500 * 1024 * 1024); alive();
      got = await lease.acquire({ label: "ComfyUI", signal }).catch((e) => ({ ok: false, reason: short(e), code: "gpu_busy" }));
      if (!got.ok) throw err(409, got.reason, got.code);
      mine.leaseId = got.id;
      const run = lib.runs.create({ projectId, shotId, provider: "comfy", status: "running", label: w.name, outputKind: w.kind, seed: values.seed });
      mine.runId = run.id; changed(projectId);
      driveComfy(mine, { graph: w.graph, values, frame, shotId }).catch((e) => ({ status: "failed", message: short(e) })).then((end) => { try { setRun(run.id, end); } finally { over(); } }).catch(() => {});
      return runOut(run);
    } catch (e) { over(); throw signal.aborted ? err(499, "stopped", "stopped") : e; }
  }
  /** Follows one job to its confirmed end. The GPU lease is given back only after this returns. */
  async function driveComfy(j, { graph, values, frame, shotId }) {
    const stopped = { status: "stopped", message: "Stopped." }; const signal = j.ac.signal; const started = now();
    const over = async () => { // our job must be out of ComfyUI before the GPU counts as free again
      const until = now() + LIMITS.cancelWaitMs;
      while (now() < until) { try { if (!j.promptId) { const q = await comfy.queue({ ms: 2000 }); if (!q.running.length && !q.pending.length) return true; } else { if (!(await comfy.cancel(j.promptId))) return true; } } catch { /* not reachable right now */ } if (j.forced || closed) return true; await sleep(300); if (j.forced || closed) return true; } // the app is closing: one try, then nobody waits any longer
      return false;
    };
    const stop = async () => { if (await over()) return stopped; return hold("ComfyUI did not confirm the stop. The GPU stays reserved until it does, or until you release it."); };
    const hold = async (why) => { // contact lost: keep the GPU reserved and keep looking, slowly
      j.lost = true; setRun(j.runId, { status: "lost", message: why }); connectionsChanged();
      while (!j.forced && !closed) { await sleep(LIMITS.lostPollMs, j.wake?.signal); try { if (await over()) break; } catch { /* still gone */ } }
      j.lost = false; return j.forced ? { status: "stopped", message: "The GPU was released by hand." } : stopped;
    };
    try {
      if (frame) values.start_frame = await comfy.uploadImage({ bytes: frame.bytes, mime: frame.mime, name: `hivemind_${frame.sha256.slice(0, 16)}.${frame.mime.split("/")[1]}` }, { signal });
      if (signal.aborted) return stopped;
      const filled = fillWorkflow(graph, values);
      try { j.promptId = await comfy.submit(filled, { signal }); } catch (e) { if (e?.posted && ["unreachable", "bad_answer"].includes(e.code)) return await hold("ComfyUI stopped answering while the job was sent. It is not sent again."); throw e; }
      setRun(j.runId, { promptId: j.promptId }); let misses = 0;
      for (;;) {
        await sleep(misses ? LIMITS.lostPollMs : LIMITS.pollMs, signal);
        if (signal.aborted) return await stop();
        if (now() - started > LIMITS.maxMs) { await stop(); return { status: "failed", message: "This job took longer than 6 hours and was stopped." }; }
        let s; try { s = await comfy.poll(j.promptId, { signal }); } catch { if (signal.aborted) return await stop(); misses++; if (!j.lost) { j.lost = true; setRun(j.runId, { status: "lost", message: "ComfyUI does not answer. The GPU stays reserved until this job is known to be over, or until you release it." }); connectionsChanged(); } continue; }
        if (j.lost) { j.lost = false; misses = 0; setRun(j.runId, { status: "running", message: "" }); connectionsChanged(); }
        if (s.state === "failed") return { status: "failed", message: s.error };
        if (s.state === "gone") return { status: "failed", message: "ComfyUI no longer knows this job (was it restarted or cleared there?)." };
        if (s.state !== "done") continue;
        const ids = [];
        for (const f of s.outputs.filter((x) => /\.(?:png|jpe?g|webp|mp4|webm|mov|mkv)$/i.test(x.filename)).slice(0, 16)) { const a = await lib.assets.intake(await comfy.output(f, { signal }), { projectId: j.projectId, group: "render", name: f.filename, origin: "ComfyUI", kinds: ["image", "video"], maxBytes: FETCH_MAX_BYTES, signal }); ids.push(a.id); joinShot(shotId, a.id); }
        return ids.length ? { status: "done", assetIds: ids, message: "" } : { status: "failed", message: "ComfyUI finished, but the workflow saved no picture or video." };
      }
    } catch (e) { if (signal.aborted) return j.promptId ? await stop() : stopped; throw e; }
  }
  function stopComfy() { if (!job) return false; job.ac.abort(); return true; }
  /** The user's own "Release GPU" button after a lost connection. */
  function releaseGpu() { if (!job) return false; if (!job.lost) throw err(409, "ComfyUI still answers; stop the job instead", "not_lost"); job.forced = true; job.wake?.abort(); job.ac.abort(); lease.release(job.leaseId); return true; }

  // ==== Higgsfield — every paid step below needs a fresh approval from server/media_spend.mjs ====
  async function refreshHiggsfield() { mayConnect(); caps = await higgs.capabilities({ fresh: true }); try { balance = await higgs.balance(); } catch { balance = null; } connectionsChanged(); return (await connections()).higgsfield; }
  const signIn = async () => { mayConnect(); return oauth.begin(); };
  /** After a paid run the number under Connections is old. Nobody waits for it, and a sign-out meanwhile wins. */
  function refreshBalance() { const who = oauth.signInId(); higgs.balance().then((b) => { if (b === null || closed || who !== oauth.signInId()) return; balance = b; connectionsChanged(); }).catch(() => {}); }
  async function signOut() { for (const [id, t] of watchers) { clearTimeout(t); watchers.delete(id); } gate.clear(); await oauth.disconnect(); return connections(); }
  /**
   * The lock on new paid runs: one whose outcome is unclear holds back every other one, and one of unknown cost holds back
   * the next one of unknown cost. A run of a deleted project cannot be looked at any more, so it cannot lock anybody out.
   */
  function unknownOpen(price) {
    const r = lib.runs.open().find((x) => x.provider === "higgsfield" && store.getProject?.(x.projectId) && (x.status === "unknown" || (price.kind !== "known" && x.price?.kind !== "known"))); if (!r) return;
    throw err(409, `one Higgsfield run in the project "${String(store.getProject(r.projectId).name || "").slice(0, 80)}" is still open and may have used credits; check or close it there first`, "unknown_open");
  }
  /** Exactly what one click would send, rebuilt from the saved shot every time. Read-only. */
  async function paidRequest({ projectId, shotId, kind = "video", model = "" }) {
    mayConnect(); if (!["image", "video"].includes(kind)) throw err(400, "choose picture or video", "bad_kind");
    const account = await oauth.accountId(); if (!account) throw err(401, "sign in to Higgsfield first", "signed_out");
    const shot = own(lib.shots.get(shotId), projectId, "shot"); const c = compile(shot, "higgsfield"); if (!c.prompt) throw err(400, "describe the shot first", "no_prompt");
    const tool = await higgs.toolFor(kind); const refs = shot.startFrameId ? [lib.assets.outboundImage(shot.startFrameId, projectId)] : [];
    if (refs.length && !(await higgs.canUpload())) throw err(409, "Higgsfield offers no picture upload Hivemind can use. Open this shot in Higgsfield Web instead.", "no_upload");
    const settings = { prompt: c.prompt, negative: c.negative, model, aspect: shot.aspect, durationSec: kind === "video" ? shot.durationSec : null };
    const args = buildArgs(tool, { ...settings, uploaded: refs.map((r) => r.id) }); const price = priceState(await higgs.quote(tool, priceArgs(tool, args)));
    const request = { account, projectId, shotId, shotRev: shot.rev, provider: "higgsfield", tool: tool.name, model, settings: { kind, negative: c.negative, aspect: shot.aspect, durationSec: settings.durationSec, args: requestHash({ ...args, uploaded: refs.length }) }, prompt: c.prompt, refHashes: refs.map((r) => r.sha256), quantity: 1, price };
    return { request, tool, settings, refs, price, truncated: c.truncated };
  }
  async function offer(input) {
    recover(); mayStart(); mayConnect(); caps = await higgs.capabilities({ fresh: true }); // what is offered right now; it also wakes up a connection that went to sleep
    const r = await paidRequest(input); unknownOpen(r.price);
    const o = gate.offer(r.request); return { approval: o.token, expiresAt: o.expiresAt, price: r.price, prompt: r.request.prompt, truncated: r.truncated, model: r.request.model, aspect: r.settings.aspect, durationSec: r.settings.durationSec, references: r.refs.length, quantity: 1, web: HIGGSFIELD_WEB };
  }
  /** The click. Used up before anything is sent; sent once; never sent again by the app. */
  async function submit({ approval, ...input }) {
    recover(); mayStart(); mayConnect(); const who = oauth.signInId(); const r = await paidRequest(input); const { projectId, shotId } = r.request;
    if ((await oauth.accountId()) !== r.request.account || oauth.signInId() !== who || lib.shots.get(shotId).rev !== r.request.shotRev) { gate.voidShot(shotId); throw err(409, "the shot or the account changed; check the price again", "approval_changed"); }
    mayStart(); gate.consume(approval, r.request); // from here to the saved row nothing waits, so two clicks can never both pass
    unknownOpen(r.price);
    const run = lib.runs.create({ projectId, shotId, provider: "higgsfield", status: "submitting", label: r.request.model || "Higgsfield", outputKind: input.kind || "video", price: r.price, requestHash: requestHash(r.request) });
    const ac = new AbortController(); busy.set(run.id, ac); changed(projectId);
    /** Still the same sign-in, and nobody stopped it? Asked before every upload and in the very step in which the paid request leaves. */
    const guard = () => { if (ac.signal.aborted || closed) throw err(499, "It was stopped.", "stopped"); if (oauth.signInId() !== who) throw err(409, "The Higgsfield sign-in changed.", "account_changed"); };
    const end = (patch) => { busy.delete(run.id); return runOut(setRun(run.id, patch)); };
    const unsent = (e) => end({ status: ["stopped", "account_changed"].includes(e?.code) ? "stopped" : "failed", message: `${short(e).replace(/[.\s]+$/, "")}. ${NOT_STARTED}` });
    let jobId = null;
    try {
      let args;
      try { const uploaded = []; for (const ref of r.refs) { guard(); uploaded.push(await higgs.upload(ref, { guard })); } args = buildArgs(r.tool, { ...r.settings, uploaded }); guard(); } catch (e) { return unsent(e); }
      try { ({ jobId } = await higgs.submit(r.tool, args, { guard })); } catch (e) { return e?.sent === false ? unsent(e) : end({ status: "unknown", message: UNCERTAIN }); }
      const out = end({ status: "submitted", jobId, message: "" }); watch(run.id, POLL.firstMs, now()); return out;
    } catch (e) { // the request may be out and its row could not be written: it must not look as if nothing had happened
      try { return end({ status: "unknown", ...(jobId ? { jobId } : {}), message: UNCERTAIN }); } catch { throw e; } // the row says "submitting", which the next start turns into "unknown"
    } finally { busy.delete(run.id); }
  }
  /** Read-only look at one job, by hand or by the timer. Fetches the result once it is there. */
  async function checkRun(id) {
    const run = lib.runs.get(id); if (run.provider !== "higgsfield") throw err(400, "this run has no online status", "no_status");
    if (!["submitted", "unknown"].includes(run.status)) return runOut(run);
    if (!run.jobId) throw err(409, "Higgsfield gave no job number for this one. Look at the website, then close this entry.", "no_job_id");
    if (busy.has(id)) return runOut(run); mayConnect();
    const ac = new AbortController(); busy.set(id, ac); const end = (patch) => { busy.delete(id); return runOut(setRun(id, patch)); };
    try {
      let s; try { s = await higgs.status(run.jobId); } catch (e) { end({ message: `The status could not be checked: ${short(e)}` }); throw e; } // with a message the user can also close it
      if (s.state === "failed") return end({ status: "failed", message: "Higgsfield says this generation failed." });
      if (s.state !== "done") return end(s.state === "running" ? { status: "submitted", message: "" } : { status: "unknown", message: "Higgsfield gave no clear status. Check again later or look at the website." });
      if (!s.urls.length) return end({ status: "unknown", message: "Higgsfield says it is done but named no file. Get it from the website and import it." });
      const ids = []; const urls = s.urls.slice(0, 4); let missed = "";
      try {
        for (const url of urls) { const res = await higgs.download(url, { signal: ac.signal, maxBytes: FETCH_MAX_BYTES }); await lib.needRoom(Number(res.headers?.["content-length"]) || 200 * 1024 * 1024); const a = await lib.assets.intake(res, { projectId: run.projectId, group: "render", name: `Higgsfield ${run.outputKind || "result"}`, origin: "Higgsfield", kinds: ["image", "video"], maxBytes: FETCH_MAX_BYTES, signal: ac.signal }); ids.push(a.id); joinShot(run.shotId, a.id); }
      } catch (e) {
        if (!ids.length) return end({ status: "unknown", message: `It is finished at Higgsfield, but the file could not be fetched: ${short(e)}. Check again, or get it from the website and import it.` });
        missed = `${ids.length} of ${urls.length} files were fetched. Get the rest from Higgsfield's website.`;
      }
      const out = end({ status: "done", assetIds: ids, message: missed }); refreshBalance(); return out;
    } finally { busy.delete(id); }
  }
  function watch(id, ms, since) {
    if (closed) return; clearTimeout(watchers.get(id));
    if (now() - since > POLL.totalMs) { try { if (lib.runs.get(id).status === "submitted") setRun(id, { message: "It takes unusually long, so Hivemind stopped looking. Check the status later, or look at Higgsfield's website." }); } catch { /* the run is gone */ } return; }
    const t = setTimeout(async () => { watchers.delete(id); if (closed) return; let r = null; try { r = await checkRun(id); } catch { /* the button stays */ } if (r === null || (r.status === "submitted" && !r.message)) watch(id, Math.min(POLL.maxMs, ms * 1.5), since); }, ms); t.unref?.(); watchers.set(id, t);
  }
  /** "I looked at the website": closes an entry whose outcome Hivemind cannot learn. */
  function closeRun(id) { const r = lib.runs.get(id); if (!closable(r)) throw err(409, "this run cannot be closed now", "not_closable"); clearTimeout(watchers.get(id)); watchers.delete(id); return runOut(setRun(id, { status: "closed", message: "Closed by you." })); }
  function stopRun(id) {
    const r = lib.runs.get(id);
    if (r.provider === "comfy" && job?.runId === id) { stopComfy(); return true; } if (r.provider === "ffmpeg" && progress?.runId === id) { void ffmpeg.stopAll(); return true; }
    throw err(409, r.provider === "higgsfield" ? "A generation that was sent can only be stopped on Higgsfield's website." : "this run is already over", "not_stoppable");
  }

  // ==== Shot drafts from the chat ====
  const lastQueen = (threadId) => { const t = store.getThread?.(threadId); return t ? { thread: t, msg: (store.getMessages(threadId) || []).filter((m) => m.role === "queen" || m.role === "assistant").at(-1) || null } : null; };
  function drafts({ projectId, threadId }) { lib.project(projectId); const q = lastQueen(String(threadId || "")); if (!q || q.thread.projectId !== projectId || !q.msg) return { count: 0, messageId: null, shots: [] }; const shots = parseShotDrafts(q.msg.text); return { count: shots.length, messageId: q.msg.id, shots: shots.map((s) => ({ title: s.title, action: s.action.slice(0, 200) })) }; }
  function importDrafts({ projectId, boardId, threadId, messageId }) { const q = lastQueen(String(threadId || "")); if (!q || q.thread.projectId !== projectId || !q.msg || q.msg.id !== messageId) throw err(409, "the Queen has answered again since; look at the new drafts", "stale"); const list = parseShotDrafts(q.msg.text); if (!list.length) throw err(409, "there are no shots in her last answer", "no_drafts"); const out = lib.shots.createMany({ projectId, boardId, list }); changed(projectId); return out; }

  // ==== Stopping ====
  /** END NOW, an update restart and shutdown. Local work ends; a paid job that was sent stays listed and is never sent again. */
  async function stopAll() {
    const waits = [ffmpeg.stopAll()]; if (job) { const d = job.done; job.ac.abort(); if (d) waits.push(Promise.race([d, new Promise((r) => { const t = setTimeout(r, 5000); t.unref?.(); })])); }
    for (const ac of busy.values()) ac.abort(); oauth.cancel(); gate.clear(); await Promise.allSettled(waits); return { ok: true };
  }
  return {
    lib, lease, overview, connections, compile, recover, stopAll,
    activeCount: () => (job ? 1 : 0) + ffmpeg.active() + busy.size,
    shotChanged: (id) => gate.voidShot(id), changed,
    checkFfmpeg, setFfmpegPath, startReel, startResize, grabFrame, draftVoice, handoff, openHandoff, openFolder: (projectId, group) => openFolder(lib.assets.folder(projectId, group)),
    checkComfy, setComfyUrl, importWorkflow, workflowCheck, startComfy, stopComfy, releaseGpu, freeComfy: async () => { if (job) throw err(409, "a ComfyUI job is still running", "busy"); return comfy.freeMemory(); },
    signIn, cancelSignIn: () => oauth.cancel(), signOut, refreshHiggsfield, offer, submit, checkRun, closeRun, stopRun,
    draftRequest: ({ projectId, idea, count }) => ({ text: draftRequest({ idea, count, characters: lib.bible.list(projectId).filter((x) => x.kind === "character") }) }), drafts, importDrafts,
    async close() { closed = true; job?.wake.abort(); for (const t of watchers.values()) clearTimeout(t); watchers.clear(); await stopAll(); oauth.close(); },
    higgsfieldEnabled,
  };
}
