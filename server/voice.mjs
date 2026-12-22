// Voice agent backend: settings, BYO-key handling, OpenAI Realtime ephemeral sessions and the voice tool bridge.
//  - The OpenAI key is read from the encrypted key store server-side and is ONLY ever sent to api.openai.com to mint a
//    short-lived ephemeral client secret. The browser receives that ephemeral secret, never the real key.
//  - Voice tools are a fixed whitelist (send_to_queen, get_hive_status, set_protocol, switch_project). Each returns a
//    short plain-English sentence that GPT Voice (or the local TTS fallback) reads back aloud.
import { PROTOCOLS } from "./router.mjs";
import crypto from "node:crypto";
import { REALTIME_MODELS, TTS_ENGINES, READ_ALOUD_ENGINES, STT_ENGINES, migrateVoice } from "./state_store.mjs";
import { redactSecrets } from "./keystore.mjs";
import { edgeSynthesize, EDGE_VOICES, EDGE_ATTEMPT_TIMEOUT_MS } from "./edge_tts.mjs";
import { OFFLINE_TTS, OFFLINE_STT, STREAMING_STT } from "./voice_models.mjs";
import { pcmToWav, pcm16ToFloat } from "./sherpa_host.mjs";

/** v1.2.34: one spoken sentence per /api/voice/tts call (the client streams sentence by sentence). */
export const TTS_MAX_CHARS = 1200;
/** v1.2.34: dictation audio is 16 kHz mono 16-bit PCM; one push may carry at most ~2 minutes. */
export const STT_SAMPLE_RATE = 16000;
export const STT_MAX_PUSH_BYTES = STT_SAMPLE_RATE * 2 * 120;
export const STT_SESSION_TTL_MS = 60_000;
/**
 * v2.4.3 (AUD-09): the ONE retry budget for Edge Online. A sentence gets at most EDGE_MAX_ATTEMPTS fresh WebSocket
 * attempts (1 automatic retry) on a transient premature close / truncation / timeout, all inside EDGE_TTS_DEADLINE_MS.
 * The browser never retries the same failing Edge sentence on top of this; a user abort is never retried.
 */
export const EDGE_MAX_ATTEMPTS = 2;
export const EDGE_TTS_DEADLINE_MS = 22_000;
const EDGE_MIN_RETRY_MS = 2_500; // never start a retry that cannot finish a short sentence before the deadline

export const OPENAI_REALTIME_SESSIONS_URL = "https://api.openai.com/v1/realtime/sessions"; // legacy (beta) fallback
export const OPENAI_REALTIME_CLIENT_SECRETS_URL = "https://api.openai.com/v1/realtime/client_secrets"; // GA, tried first
export const OPENAI_REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls"; // GA WebRTC SDP exchange
export const OPENAI_REALTIME_BETA_URL = "https://api.openai.com/v1/realtime"; // beta WebRTC SDP exchange (?model=)
export const OPENAI_TTS_URL = "https://api.openai.com/v1/audio/speech"; // v2.2.1: true 1-to-1 OpenAI TTS for Read Aloud when OpenAI key is saved
export const VOICE_TOOL_NAMES = Object.freeze(["send_to_queen", "get_hive_status", "set_protocol", "switch_project"]);
const PROTOCOL_LABEL = { full_tilt: "Full Tilt", normal: "Normal", wind_down: "Wind Down", end_now: "End Now" };

export const VOICE_INSTRUCTIONS = [
  "You are Hivemind Voice Assistant, the spoken front-end of a local multi-agent coding hub.",
  "Queen Bee is the orchestrator: she plans work and dispatches worker AIs. You never write code yourself.",
  "Use send_to_queen for any request about the user's projects, code, bugs or plans - pass the user's instruction faithfully.",
  "Use get_hive_status when asked what is running, usage, protocol or machine load.",
  "Use set_protocol only when the user clearly asks to start, pause, go full tilt, wind down or stop everything (end_now).",
  "Full tilt needs explicit confirmation: if set_protocol asks for it, read the question back, and only after the user clearly says yes call set_protocol again with confirmed: true.",
  "Use switch_project when the user names a different project.",
  "Speak briefly: one to three short sentences. Read tool results back in plain English, never read code or long lists aloud.",
].join(" ");

/** Function tool schemas for the OpenAI Realtime session. */
export const VOICE_TOOLS = Object.freeze([
  { type: "function", name: "send_to_queen", description: "Send an instruction or question to Queen Bee (the orchestrator) for the active project. Returns her reply summary.", parameters: { type: "object", properties: { instruction: { type: "string", description: "The user's request, in their words." } }, required: ["instruction"], additionalProperties: false } },
  { type: "function", name: "get_hive_status", description: "Get the live hive status: protocol, active and queued workers, usage of the top seats and machine load.", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { type: "function", name: "set_protocol", description: "Change the work protocol. full_tilt = parallel, normal = one worker at a time, wind_down = finish current work and start nothing new, end_now = stop every worker immediately. full_tilt requires confirmed: true after the user explicitly confirmed.", parameters: { type: "object", properties: { mode: { type: "string", enum: [...PROTOCOLS] }, confirmed: { type: "boolean", description: "Set true only after the user explicitly confirmed switching to full_tilt." } }, required: ["mode"], additionalProperties: false } },
  { type: "function", name: "switch_project", description: "Switch the active project by (part of) its name.", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false } },
]);

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
/** A request the client cancelled (Stop / message switch / page gone): 499, never a fallback, never retried. */
const abortedError = () => httpError(499, "voice request cancelled", { aborted: true });
/** AbortSignal that fires on the caller's signal OR after ms. */
const withTimeout = (signal, ms) => (signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** Markdown reply -> short plain-English text suitable for speech. */
export function plainSpeech(md, { maxLines = 8, maxChars = 900 } = {}) {
  const text = String(md || "")
    .replace(/```[\s\S]*?```/g, " (code omitted) ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|\s)\*([^*\n]+)\*/g, "$1$2").replace(/__([^_]+)__/g, "$1");
  const lines = text.split(/\r?\n/).map((l) => l.replace(/^\s*#{1,6}\s+/, "").replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  let out = lines.slice(0, maxLines).map((l) => (/[.!?:]$/.test(l) ? l : `${l}.`)).join("\n");
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1).replace(/\s+\S*$/, "")}…`;
  return out || "Queen Bee replied without any text.";
}

/** Normalise a spoken protocol name ("full tilt", "pause", "end now"...) to a protocol id, or null. */
export function normalizeProtocol(mode) {
  const m = String(mode || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (PROTOCOLS.includes(m)) return m;
  const alias = { fulltilt: "full_tilt", full: "full_tilt", start: "normal", resume: "normal", go: "normal", pause: "wind_down", winddown: "wind_down", end: "end_now", endnow: "end_now", stop_everything: "end_now", stop_all: "end_now" };
  return alias[m] || null;
}

/** Parse tool arguments that may arrive as a JSON string (Realtime) or an object (local fallback). */
export function parseToolArgs(a) {
  if (a == null || a === "") return {};
  if (typeof a === "object" && !Array.isArray(a)) return a;
  if (typeof a === "string") { try { const j = JSON.parse(a); if (j && typeof j === "object" && !Array.isArray(j)) return j; } catch { /* fall through */ } }
  throw httpError(400, "tool arguments must be a JSON object");
}

/**
 * Voice service.
 *  store, keystore, orchestrator: live server objects.
 *  endNow(reason): the server's END NOW path (cancel queued + kill workers + stop terminal + save).
 *  getUsage(): async [{ id, weeklyPct, fiveHPct }] in priority order (optional).
 *  getHardware(): hardware snapshot (optional). onSecretsChanged(): called after a key is saved / cleared.
 *  fetchImpl: injectable fetch (tests run fully offline).
 */
export const FULL_TILT_CONFIRM_TTL_MS = 60_000;

export function createVoiceService({ store, keystore, orchestrator, endNow, getUsage = async () => [], getHardware = () => null, onSecretsChanged = () => {}, fetchImpl = (...a) => globalThis.fetch(...a), emit = () => {}, pollMs = 250, now = () => Date.now(), confirmTtlMs = FULL_TILT_CONFIRM_TTL_MS, models = null, sherpa = null, edgeSynth = edgeSynthesize } = {}) {
  const voiceSettings = () => migrateVoice(store.state.settings.voice);
  // Server-side confirmation gate for full_tilt: { expiresAt } after the user was asked, else null. A client cannot
  // skip the question by sending confirmed: true on the first turn - the server must have asked within the TTL.
  let pendingFullTiltConfirm = null;
  // v2.4.3 (SET-06): in-flight offline TTS / STT calls - the models-folder switch answers 409 while any is active
  let activeSherpaCalls = 0;
  // v2.5.1: offline sentences run one at a time, so a sentence cancelled while it waits never reaches the voice worker
  let offlineTail = Promise.resolve();
  const trackSherpa = async (fn) => { activeSherpaCalls++; try { return await fn(); } finally { activeSherpaCalls--; } };

  async function status() {
    const v = voiceSettings(); const k = keystore.status();
    return {
      mode: v.mode, realtimeModel: v.realtimeModel, autoMuteSec: v.autoMuteSec, pushToTalkKey: v.pushToTalkKey, pushToTalk: v.pushToTalk, hasOpenAiKey: k.hasOpenAiKey, hasAnthropicKey: k.hasAnthropicKey, toolNames: [...VOICE_TOOL_NAMES], realtimeModels: [...REALTIME_MODELS], keyProtector: keystore.protector,
      // v1.2.34 / v2.2.1 engine switchers + dedicated Read Aloud voice + which offline engines are downloaded and ready
      ttsEngine: v.ttsEngine, readAloudEngine: v.readAloudEngine, sttEngine: v.sttEngine, edgeVoice: v.edgeVoice, inputDeviceId: v.inputDeviceId || "", autoReadAloud: Boolean(v.autoReadAloud), singleAudioAutoPause: v.singleAudioAutoPause !== false, ttsEngines: [...TTS_ENGINES], readAloudEngines: [...READ_ALOUD_ENGINES], sttEngines: [...STT_ENGINES], edgeVoices: [...EDGE_VOICES],
      streamingStt: [...STREAMING_STT], modelsReady: models ? models.readyMap() : {},
    };
  }

  async function updateSettings(body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "voice settings must be an object");
    const patch = {};
    for (const k of ["mode", "realtimeModel", "autoMuteSec", "pushToTalkKey", "pushToTalk", "ttsEngine", "readAloudEngine", "sttEngine", "edgeVoice", "inputDeviceId", "voiceInputDeviceId", "autoReadAloud", "singleAudioAutoPause"]) if (k in body) patch[k] = body[k];
    for (const k of Object.keys(body)) if (/key$/i.test(k) && k !== "pushToTalkKey") throw httpError(400, "API keys are saved with POST /api/voice/key, never in settings");
    store.updateSettings({ voice: patch });
    return status();
  }

  async function setKey(body = {}) {
    const provider = body.provider ?? "openai";
    if (!["openai", "anthropic"].includes(provider)) throw httpError(400, "provider must be openai or anthropic");
    const name = provider === "openai" ? "openaiApiKey" : "anthropicApiKey";
    if (body.clear === true) await keystore.clearKey(name);
    else if ("apiKey" in body) await keystore.setKey(name, body.apiKey);
    else throw httpError(400, "send { provider, apiKey } to save or { provider, clear: true } to remove");
    try { await onSecretsChanged(name); } catch { /* the key is saved; runner refresh is best effort */ }
    const s = keystore.status();
    emit("voice", { hasOpenAiKey: s.hasOpenAiKey, hasAnthropicKey: s.hasAnthropicKey });
    return { ok: true, hasOpenAiKey: s.hasOpenAiKey, hasAnthropicKey: s.hasAnthropicKey };
  }

  /**
   * Mint an ephemeral OpenAI Realtime client secret (the real key never leaves the server).
   * Tries the GA endpoint POST /v1/realtime/client_secrets first, then falls back to the legacy /v1/realtime/sessions.
   */
  async function createSession() {
    const key = await keystore.getKey("openaiApiKey");
    if (!key) throw httpError(400, "No OpenAI API key saved - add one in Settings > Voice, or use the free local voice mode", { needsKey: true, fallback: "local" });
    const v = voiceSettings();
    const post = async (url, body) => {
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) { return { error: `OpenAI Realtime unreachable: ${redactSecrets(e?.message || e, [key])}` }; }
      let j = null;
      try { j = await res.json(); } catch { j = null; }
      if (!res.ok) return { error: `OpenAI Realtime session failed (HTTP ${res.status}): ${redactSecrets(j?.error?.message || "no details", [key])}`, status: res.status };
      return { j };
    };
    const validSecret = (x) => typeof x === "string" && x && x !== key;

    // 1) GA: POST /v1/realtime/client_secrets -> { value, expires_at, session }
    const ga = await post(OPENAI_REALTIME_CLIENT_SECRETS_URL, {
      session: {
        type: "realtime", model: v.realtimeModel, instructions: VOICE_INSTRUCTIONS, tools: VOICE_TOOLS, tool_choice: "auto",
        audio: { input: { turn_detection: null }, output: { voice: "alloy" } }, // push-to-talk: the client commits each turn
      },
    });
    const gaSecret = ga.j?.value ?? ga.j?.client_secret?.value;
    if (validSecret(gaSecret)) {
      return {
        client_secret: { value: gaSecret, expires_at: ga.j.expires_at ?? ga.j.client_secret?.expires_at ?? null },
        model: ga.j.session?.model || v.realtimeModel, sessionId: ga.j.session?.id || null, voice: ga.j.session?.audio?.output?.voice || "alloy",
        api: "ga", connectUrl: OPENAI_REALTIME_CALLS_URL,
      };
    }

    // 2) Legacy beta: POST /v1/realtime/sessions -> { id, model, client_secret: { value, expires_at } }
    const body = {
      model: v.realtimeModel, modalities: ["audio", "text"], voice: "alloy", instructions: VOICE_INSTRUCTIONS,
      tools: VOICE_TOOLS, tool_choice: "auto", turn_detection: null, // push-to-talk: the client commits each turn
    };
    const legacy = await post(OPENAI_REALTIME_SESSIONS_URL, body);
    if (legacy.error) throw httpError(502, legacy.error, { fallback: "local" });
    const secret = legacy.j?.client_secret?.value;
    if (!validSecret(secret)) throw httpError(502, "OpenAI Realtime returned no ephemeral client secret", { fallback: "local" });
    const model = legacy.j.model || v.realtimeModel;
    return {
      client_secret: { value: secret, expires_at: legacy.j.client_secret.expires_at ?? null }, model, sessionId: legacy.j.id || null, voice: legacy.j.voice || body.voice,
      api: "beta", connectUrl: `${OPENAI_REALTIME_BETA_URL}?model=${encodeURIComponent(model)}`,
    };
  }

  // ---------------------------------------------------------------- tools

  async function sendToQueen(args, { wait = true, waitMs = 90_000, threadId = null } = {}) {
    const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
    if (!instruction) throw httpError(400, "send_to_queen needs an instruction");
    if (instruction.length > 4000) throw httpError(400, "instruction too long (max 4000 characters)");
    // v2.5.2 (CTX-02): require an explicit valid threadId; never fall back to a stale project Voice thread.
    const rawThreadId = typeof threadId === "string" ? threadId.trim() : "";
    if (!rawThreadId) throw httpError(400, "send_to_queen needs a threadId");
    const thread = store.getThread(rawThreadId);
    if (!thread) throw httpError(404, "unknown thread");
    if (thread.importedFrom) throw httpError(409, "imported chat is read-only — reply by text once to continue it");
    if (orchestrator.updateHold || orchestrator.isThreadBusy?.(thread.id) || orchestrator.messageQueues?.get?.(thread.id)?.length) {
      throw httpError(409, "this chat already has a running turn — wait a moment or send by text to queue it");
    }
    const msg = store.addMessage(thread.id, { role: "user", text: instruction, meta: { voice: true } });
    // v1.2.26 audit R2: a rejected turn (e.g. "Resolve the pending plan first", unknown thread) posts no reply message,
    // so the poll below spun for the full 90 s and then claimed Queen Bee was "still thinking". Remember the failure
    // (sync throws too) and answer with it at once.
    let failed = null;
    try {
      Promise.resolve(orchestrator.handleMessage(thread.id, instruction)).catch((e) => { failed = e || new Error("failed"); emit("error", { threadId: thread.id, error: String(e?.message || e) }); });
    } catch (e) { failed = e || new Error("failed"); emit("error", { threadId: thread.id, error: String(e?.message || e) }); }
    if (!wait) return { result: "Sent to Queen Bee. Her reply will appear in this chat.", threadId: thread.id };
    const t0 = Date.now();
    for (;;) {
      const msgs = store.getMessages(thread.id);
      const i = msgs.findIndex((m) => m.id === msg.id);
      // v1.2.6: a thread pinned to a Direct model answers with a direct reply (role "direct", or a worker
      // message flagged meta.direct) instead of a Queen reply.
      const isDirect = (m) => m.role === "direct" || (m.role === "worker" && m.meta?.direct === true);
      const reply = msgs.slice(i + 1).find((m) => m.role === "queen" || isDirect(m) || m.role === "system");
      if (reply) {
        const answered = reply.role === "queen" || isDirect(reply);
        const spoken = answered ? plainSpeech(reply.text) : `Queen Bee could not answer: ${plainSpeech(reply.text)}`;
        return { result: spoken, reply: reply.text, threadId: thread.id, ok: answered };
      }
      if (failed) {
        const why = redactSecrets(String(failed?.message || failed), []).slice(0, 300);
        return { result: `Queen Bee could not answer: ${plainSpeech(why)}`, reply: "", error: why, threadId: thread.id, ok: false };
      }
      if (Date.now() - t0 > waitMs) return { result: "Queen Bee is still thinking. Her reply will appear in this chat.", threadId: thread.id, pending: true };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async function hiveStatus({ threadId = null } = {}) {
    const protocol = store.getProtocol();
    const workers = (store.state.workers || []).filter((w) => w.status === "working" && w.role !== "queen");
    const slots = orchestrator.workerSlots?.() || { queued: 0, max: 0 };
    const rawTid = typeof threadId === "string" ? threadId.trim() : "";
    const thr = rawTid ? store.getThread?.(rawTid) || null : null;
    const proj = thr ? (orchestrator.projectFor?.(thr) ?? (thr.projectId ? store.getProject?.(thr.projectId) || null : null)) : null;
    const parts = [`Protocol is ${PROTOCOL_LABEL[protocol] || protocol}.`];
    parts.push(proj?.name ? `Project: ${proj.name}.` : "This chat has no project.");
    parts.push(workers.length ? `${workers.length} worker${workers.length === 1 ? " is" : "s are"} running${workers.length <= 4 ? `: ${workers.map((w) => w.providerId || "worker").join(", ")}` : ""}.` : "No workers are running.");
    if (slots.queued) parts.push(`${slots.queued} more ${slots.queued === 1 ? "is" : "are"} queued.`);
    let usage = [];
    try { usage = (await getUsage()) || []; } catch { usage = []; }
    const top = usage.filter((u) => u.weeklyPct != null).slice(0, 3);
    if (top.length) parts.push(`Weekly usage: ${top.map((u) => `${u.id} ${Math.round(u.weeklyPct)} percent`).join(", ")}.`);
    let hw = null;
    try { hw = getHardware?.(); } catch { hw = null; } // v1.2.26 audit R2: a failing hardware probe broke the whole status tool
    if (hw?.live) {
      const l = hw.live;
      parts.push(`Machine: ${l.freeRamGb != null ? `${Math.round(l.freeRamGb)} gigabytes RAM free` : "RAM unknown"}${l.cpuPct != null ? `, CPU ${Math.round(l.cpuPct)} percent` : ""}${l.gpuPct != null ? `, GPU ${Math.round(l.gpuPct)} percent` : ""}.`);
    }
    return { result: parts.join(" ") };
  }

  async function setProtocol(args) {
    const p = normalizeProtocol(args.mode);
    if (!p) throw httpError(400, `set_protocol mode must be one of ${PROTOCOLS.join(", ")}`);
    if (p === "end_now") {
      const r = await endNow("voice: end_now");
      return { result: `End Now is active. ${r.killed?.length || 0} worker process${(r.killed?.length || 0) === 1 ? "" : "es"} stopped${r.terminalStopped ? " and the terminal session was closed" : ""}.`, protocol: "end_now" };
    }
    if (p === "full_tilt" && store.getProtocol() !== "full_tilt") {
      const pendingActive = Boolean(pendingFullTiltConfirm && now() < pendingFullTiltConfirm.expiresAt);
      if (!(pendingActive && args.confirmed === true)) {
        pendingFullTiltConfirm = { expiresAt: now() + confirmTtlMs };
        const max = store.getSafety?.()?.maxParallelWorkers ?? 6;
        return { ok: false, needsConfirmation: true, protocol: store.getProtocol(), result: `Full Tilt runs up to ${max} workers in parallel and burns quota fast. Do you want me to switch to Full Tilt? Say yes to confirm.` };
      }
    }
    pendingFullTiltConfirm = null; // any applied protocol change consumes / cancels a pending confirmation
    store.setProtocol(p, "set by voice");
    return { result: `Protocol set to ${PROTOCOL_LABEL[p]}.`, protocol: p };
  }

  async function switchProject(args) {
    const q = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";
    if (!q) throw httpError(400, "switch_project needs a project name");
    const projects = store.state.projects || [];
    const norm = (s) => s.toLowerCase().replace(/[\s_-]+/g, " ").trim();
    const nq = norm(q);
    let hits = projects.filter((p) => norm(p.name) === nq);
    if (!hits.length) hits = projects.filter((p) => norm(p.name).startsWith(nq));
    if (!hits.length) hits = projects.filter((p) => norm(p.name).includes(nq));
    if (!hits.length) return { result: projects.length ? `I could not find a project called ${args.name}. Projects are: ${projects.map((p) => p.name).join(", ")}.` : "There are no projects yet.", ok: false };
    if (hits.length > 1) return { result: `${hits.length} projects match ${args.name}: ${hits.map((p) => p.name).join(", ")}. Which one?`, ok: false };
    store.setActiveProject(hits[0].id);
    return { result: `Switched to ${hits[0].name}.`, projectId: hits[0].id };
  }

  /** Execute one whitelisted tool call. Returns { ok, name, result (plain English), ... }. */
  async function runTool({ name, arguments: rawArgs, args: altArgs, wait, threadId } = {}) {
    if (!VOICE_TOOL_NAMES.includes(name)) throw httpError(400, `unknown voice tool (allowed: ${VOICE_TOOL_NAMES.join(", ")})`);
    const args = parseToolArgs(rawArgs ?? altArgs);
    let r;
    const tid = typeof threadId === "string" ? threadId : null;
    if (name === "send_to_queen") r = await sendToQueen(args, { wait: wait !== false, threadId: tid });
    else if (name === "get_hive_status") r = await hiveStatus({ threadId: tid });
    else if (name === "set_protocol") r = await setProtocol(args);
    else r = await switchProject(args);
    return { ok: r.ok !== false, name, ...r };
  }

  // ---------------------------------------------------------------- v1.2.34 engines: TTS + dictation

  /**
   * Speak one sentence. engine: edge | kokoro | piper (windows + gpt are played by the browser itself).
   * Returns { audio: Buffer, mime, engine }. Offline engine not downloaded -> 409 { needsDownload, fallback: "windows" }.
   */
  /**
   * v2.4.3 (AUD-09): Edge Online with the SINGLE server-side retry budget. The full clip is buffered (edgeSynth only
   * resolves after Path:turn.end with audio), attempt 2 runs on a FRESH connection only after a transient failure, and
   * both share one overall deadline. Aborts (client gone) are never retried and never counted as truncation.
   */
  async function edgeWithRetry(text, voice, signal) {
    const deadline = now() + EDGE_TTS_DEADLINE_MS;
    let lastErr = null;
    for (let attempt = 1; attempt <= EDGE_MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) throw abortedError();
      const left = deadline - now();
      if (attempt > 1 && left < EDGE_MIN_RETRY_MS) break;
      try {
        const r = await edgeSynth(text, { voice, signal, totalMs: Math.min(EDGE_ATTEMPT_TIMEOUT_MS, Math.max(1, left)) });
        return { ...r, metrics: { ...(r.metrics || {}), attempts: attempt } };
      } catch (e) {
        if (signal?.aborted || e?.aborted) throw abortedError();
        lastErr = e;
        if (!(e?.transient || e?.truncated || e?.timeout)) break; // a hard failure (no WebSocket, bad endpoint) is not retried
      }
    }
    throw httpError(502, String(lastErr?.message || lastErr || "Edge voice failed"), { fallback: "windows", ...(lastErr?.truncated ? { truncated: true } : {}) });
  }

  /**
   * v2.5.1: offline synthesis that Stop really cancels. An abort rejects at once and the late clip is dropped. The worker
   * cannot interrupt a sentence it already started, so that call stays counted in sherpaBusy() until it truly ends.
   */
  function offlineSynth(setup, text, signal) {
    const before = offlineTail;
    const job = (async () => {
      await before;
      if (signal?.aborted) throw abortedError();
      const r = await trackSherpa(() => sherpa.tts(setup, text, { speed: 1 }));
      return r;
    })();
    offlineTail = job.then(() => {}, () => {});
    if (!signal) return job;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortedError());
      signal.addEventListener("abort", onAbort, { once: true });
      job.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  async function tts(body = {}, { signal = null } = {}) {
    if (signal?.aborted) throw abortedError();
    const text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
    if (!text) throw httpError(400, "text is required");
    if (text.length > TTS_MAX_CHARS) throw httpError(400, `text too long (max ${TTS_MAX_CHARS} characters per sentence)`);
    const v = voiceSettings();
    let engine = body.engine ?? (v.ttsEngine === "gpt" ? "gpt" : v.ttsEngine);
    if (engine === "openai" || engine === "gpt") {
      const apiKey = await keystore.getKey("openaiApiKey");
      if (!apiKey) {
        if (body.engine === "openai") {
          throw httpError(400, "No OpenAI API key saved — add one in Settings › Voice or pick Edge Online.", { needsKey: true, fallback: "edge" });
        }
        engine = "edge"; // GPT Voice default without an OpenAI key gracefully falls back to Edge Online
      } else {
        try {
          const resp = await fetchImpl(OPENAI_TTS_URL, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-4o-mini-tts", voice: "coral", input: text, response_format: "mp3" }),
            signal: withTimeout(signal, 20_000),
          });
          if (!resp.ok) {
            const raw = await resp.text().catch(() => "");
            throw httpError(resp.status >= 500 ? 502 : resp.status, redactSecrets(`OpenAI TTS HTTP ${resp.status}: ${raw.slice(0, 200)}`, [apiKey]), { fallback: "edge" });
          }
          const audio = Buffer.from(await resp.arrayBuffer());
          if (!audio.length) throw httpError(502, "OpenAI TTS returned empty audio", { fallback: "edge" });
          return { audio, mime: "audio/mpeg", engine: "openai" };
        } catch (e) {
          if (signal?.aborted) throw abortedError(); // the client went away: no fallback, nothing forwarded anywhere
          if (e?.status) throw e;
          throw httpError(502, redactSecrets(String(e?.message || e), [apiKey]), { fallback: "edge" });
        }
      }
    }
    if (engine === "edge") {
      const r = await edgeWithRetry(text, typeof body.voice === "string" ? body.voice : v.edgeVoice, signal);
      return { audio: r.audio, mime: r.mime, engine, metrics: r.metrics || null };
    }
    if (OFFLINE_TTS.includes(engine)) {
      if (!models || !sherpa) throw httpError(409, "offline voices are not available in this build", { fallback: "windows" });
      let setup;
      try { setup = models.engineSetup(engine); } catch (e) { throw Object.assign(e, { fallback: "windows" }); }
      const r = await offlineSynth(setup, text, signal);
      if (signal?.aborted) throw abortedError();
      return { audio: pcmToWav(r.samples, r.sampleRate), mime: "audio/wav", engine };
    }
    throw httpError(400, `voice engine ${engine} is played by the browser (use edge, kokoro or piper here)`);
  }

  // Dictation sessions: id -> { engine, lastAt }. Audio arrives as base64 16 kHz 16-bit PCM pushes.
  const sttSessions = new Map();
  function sweepSessions() {
    for (const [id, s] of sttSessions) if (now() - s.lastAt > STT_SESSION_TTL_MS) { sttSessions.delete(id); sherpa?.streamDrop(id); }
  }
  /**
   * POST /api/voice/stt { engine?, session?, pcm (base64), final }. Streaming engines return live { partial };
   * final: true returns { text }. Push-to-talk engines (parakeet, whisper) send one final push.
   */
  async function stt(body = {}) {
    sweepSessions();
    const v = voiceSettings();
    const engine = body.engine ?? v.sttEngine;
    if (!OFFLINE_STT.includes(engine)) throw httpError(400, `dictation engine ${engine} runs in the browser (use parakeet, whisper, zipformer or moonshine here)`);
    if (!models || !sherpa) throw httpError(409, "offline dictation is not available in this build", { fallback: "windows" });
    let setup;
    try { setup = models.engineSetup(engine); } catch (e) { throw Object.assign(e, { fallback: "windows" }); }
    const b64 = typeof body.pcm === "string" ? body.pcm : "";
    if (b64.length > Math.ceil(STT_MAX_PUSH_BYTES / 3) * 4) throw httpError(413, "audio too long");
    const samples = pcm16ToFloat(Buffer.from(b64, "base64"));
    const final = body.final === true;
    let session = typeof body.session === "string" && /^[\w-]{8,64}$/.test(body.session) ? body.session : null;
    if (!session && final) {
      if (!samples.length) return { engine, text: "" };
      const r = await trackSherpa(() => sherpa.stt(setup, samples, STT_SAMPLE_RATE));
      return { engine, text: r.text || "" };
    }
    if (!session) session = crypto.randomUUID();
    const known = sttSessions.get(session);
    if (known && known.engine !== engine) throw httpError(400, "session belongs to another engine");
    sttSessions.set(session, { engine, lastAt: now() });
    const r = await trackSherpa(() => sherpa.streamPush(setup, session, samples, STT_SAMPLE_RATE, { final, rolling: STREAMING_STT.includes(engine) }));
    if (final) { sttSessions.delete(session); return { engine, session, text: r.text || "", partial: r.partial || "" }; }
    return { engine, session, partial: r.partial || "" };
  }

  // v2.4.3 (SET-06): the machine-local models folder ({ dir, state, isDefault, defaultDir }) is projected into the status
  const modelStatus = () => ({ models: models ? models.status() : [], ready: models ? models.readyMap() : {}, modelsDir: models?.dirStatus ? models.dirStatus() : null });
  const modelDownload = (body = {}) => { if (!models) throw httpError(400, "offline models are not available in this build"); models.download(String(body.id || "")); return modelStatus(); };
  const modelRemove = async (body = {}) => { if (!models) throw httpError(400, "offline models are not available in this build"); await models.remove(String(body.id || "")); return modelStatus(); };

  /** True while an offline TTS / STT call is running (SET-06 busy lock). */
  const sherpaBusy = () => activeSherpaCalls > 0;
  return { status, updateSettings, setKey, createSession, runTool, tts, stt, modelStatus, modelDownload, modelRemove, sherpaBusy };
}
