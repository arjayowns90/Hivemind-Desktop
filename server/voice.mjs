// Voice agent backend: settings, BYO-key handling, OpenAI Realtime ephemeral sessions and the voice tool bridge.
//  - The OpenAI key is read from the encrypted key store server-side and is ONLY ever sent to api.openai.com to mint a
//    short-lived ephemeral client secret. The browser receives that ephemeral secret, never the real key.
//  - Voice tools are a fixed whitelist (send_to_queen, get_hive_status, set_protocol, switch_project). Each returns a
//    short plain-English sentence that GPT Voice (or the local TTS fallback) reads back aloud.
import { PROTOCOLS } from "./router.mjs";
import { REALTIME_MODELS, migrateVoice } from "./state_store.mjs";
import { redactSecrets } from "./keystore.mjs";

export const OPENAI_REALTIME_SESSIONS_URL = "https://api.openai.com/v1/realtime/sessions"; // legacy (beta) fallback
export const OPENAI_REALTIME_CLIENT_SECRETS_URL = "https://api.openai.com/v1/realtime/client_secrets"; // GA, tried first
export const OPENAI_REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls"; // GA WebRTC SDP exchange
export const OPENAI_REALTIME_BETA_URL = "https://api.openai.com/v1/realtime"; // beta WebRTC SDP exchange (?model=)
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

export function createVoiceService({ store, keystore, orchestrator, endNow, getUsage = async () => [], getHardware = () => null, onSecretsChanged = () => {}, fetchImpl = (...a) => globalThis.fetch(...a), emit = () => {}, pollMs = 250, now = () => Date.now(), confirmTtlMs = FULL_TILT_CONFIRM_TTL_MS } = {}) {
  const voiceSettings = () => migrateVoice(store.state.settings.voice);
  // Server-side confirmation gate for full_tilt: { expiresAt } after the user was asked, else null. A client cannot
  // skip the question by sending confirmed: true on the first turn - the server must have asked within the TTL.
  let pendingFullTiltConfirm = null;

  async function status() {
    const v = voiceSettings(); const k = keystore.status();
    return { mode: v.mode, realtimeModel: v.realtimeModel, autoMuteSec: v.autoMuteSec, pushToTalkKey: v.pushToTalkKey, pushToTalk: v.pushToTalk, hasOpenAiKey: k.hasOpenAiKey, hasAnthropicKey: k.hasAnthropicKey, toolNames: [...VOICE_TOOL_NAMES], realtimeModels: [...REALTIME_MODELS], keyProtector: keystore.protector };
  }

  async function updateSettings(body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "voice settings must be an object");
    const patch = {};
    for (const k of ["mode", "realtimeModel", "autoMuteSec", "pushToTalkKey", "pushToTalk"]) if (k in body) patch[k] = body[k];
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

  function voiceThread() {
    const pid = store.state.activeProjectId || null;
    const t = store.state.threads.filter((x) => x.title === "Voice" && (x.projectId || null) === pid).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return t || store.addThread({ projectId: pid || undefined, title: "Voice" });
  }

  async function sendToQueen(args, { wait = true, waitMs = 90_000 } = {}) {
    const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
    if (!instruction) throw httpError(400, "send_to_queen needs an instruction");
    if (instruction.length > 4000) throw httpError(400, "instruction too long (max 4000 characters)");
    const thread = voiceThread();
    const msg = store.addMessage(thread.id, { role: "user", text: instruction, meta: { voice: true } });
    // v1.2.26 audit R2: a rejected turn (e.g. "Resolve the pending plan first", unknown thread) posts no reply message,
    // so the poll below spun for the full 90 s and then claimed Queen Bee was "still thinking". Remember the failure
    // (sync throws too) and answer with it at once.
    let failed = null;
    try {
      Promise.resolve(orchestrator.handleMessage(thread.id, instruction)).catch((e) => { failed = e || new Error("failed"); emit("error", { threadId: thread.id, error: String(e?.message || e) }); });
    } catch (e) { failed = e || new Error("failed"); emit("error", { threadId: thread.id, error: String(e?.message || e) }); }
    if (!wait) return { result: "Sent to Queen Bee. Her reply will appear in the Voice chat thread.", threadId: thread.id };
    const t0 = Date.now();
    for (;;) {
      const msgs = store.getMessages(thread.id);
      const i = msgs.findIndex((m) => m.id === msg.id);
      // v1.2.6: a Voice thread pinned to a Direct model answers with a direct reply (role "direct", or a worker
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
      if (Date.now() - t0 > waitMs) return { result: "Queen Bee is still thinking. Her reply will appear in the Voice chat thread.", threadId: thread.id, pending: true };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async function hiveStatus() {
    const protocol = store.getProtocol();
    const workers = (store.state.workers || []).filter((w) => w.status === "working" && w.role !== "queen");
    const slots = orchestrator.workerSlots?.() || { queued: 0, max: 0 };
    const proj = store.state.projects.find((p) => p.id === store.state.activeProjectId);
    const parts = [`Protocol is ${PROTOCOL_LABEL[protocol] || protocol}.`];
    parts.push(proj ? `Active project: ${proj.name}.` : "No project is selected.");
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
  async function runTool({ name, arguments: rawArgs, args: altArgs, wait } = {}) {
    if (!VOICE_TOOL_NAMES.includes(name)) throw httpError(400, `unknown voice tool (allowed: ${VOICE_TOOL_NAMES.join(", ")})`);
    const args = parseToolArgs(rawArgs ?? altArgs);
    let r;
    if (name === "send_to_queen") r = await sendToQueen(args, { wait: wait !== false });
    else if (name === "get_hive_status") r = await hiveStatus();
    else if (name === "set_protocol") r = await setProtocol(args);
    else r = await switchProject(args);
    return { ok: r.ok !== false, name, ...r };
  }

  return { status, updateSettings, setKey, createSession, runTool };
}
