// Voice agent controller (v1.2.1): Discord-style inline Voice Bar that flips the chat box in place (mic button inside the
// composer, top-bar mic, or hold Space while the composer is empty) with a live dotted audio-wave, status + elapsed timer,
// mute, voice settings and × to return to text input. There is no permanent voice footer any more.
//  - OpenAI Realtime mode (WebRTC): POST /api/voice/session mints an ephemeral secret server-side (the real key never
//    reaches the browser), then RTCPeerConnection + the "oai-events" data channel. Mic audio is only sent while
//    push-to-talk is held (or while hands-free is toggled on, with an auto-mute silence timer). Function calls from GPT
//    Voice are executed by POST /api/voice/tool and answered with function_call_output so GPT Voice speaks the result.
//  - Free local fallback: SpeechRecognition / webkitSpeechRecognition on push-to-talk -> send_to_queen -> the Queen's
//    reply is read back with speechSynthesis (mute toggle on the voice bar).
//  - v1.2.34 Voice Engine switcher (Edge Online / Kokoro / Piper / Windows Built-in / GPT Voice): local-mode replies are
//    spoken sentence by sentence (createSentenceStreamer) so speech starts on the first finished sentence.
//  - v1.2.34 Dictation Engine switcher (Parakeet / Whisper / Zipformer / Moonshine / Windows Built-in) drives the chat-box
//    mic: offline engines capture 16 kHz PCM and POST it to /api/voice/stt (live partial words for streaming engines).
//    An offline engine that is not downloaded falls back to the Windows engine with a clear inline notice.
//
// Owns: the microphone, the voice bar, both talk modes, dictation into the chat box, and what is read aloud.
// Does NOT own: speech engines (voice_engines.js, server/voice.mjs), API keys (server), what the Queen does with the words.
// Data flow: microphone -> live session, browser recogniser or offline engine -> text -> owning chat -> reply -> sentences -> sound.
// Partners: voice_engines.js (which engine, sentence streamer), voice_level.js (AI Head level), audio_focus.js through app.js.
// Rules: AUD-05, AUD-06, AUD-09, AUD-10, AUD-11, CTX-01 and CTX-02 (words stay with their own chat).
import { api, $, toast, authToken } from "./api.js";
import { createLocalErrorPolicy } from "./voice_errors.js";
import { createSentenceStreamer, createWindowsSpeaker, createTtsFailurePolicy, isPermanentTtsError, planTts, planStt, activeVoice, nextTtsFallback, downsample, floatToPcm16Base64, rms, TTS_ENGINE_INFO, STT_ENGINE_INFO } from "./voice_engines.js";
import { markdownToSpeech } from "./audio_focus.js";
import { createOutputLevelMeter } from "./voice_level.js";

// ==== Pure helpers — states, clock, echo guard and microphone options ====
export const VOICE_STATUS = Object.freeze({
  ready: "Ready", listening: "Listening...", thinking: "Thinking...", speaking: "Speaking", muted: "Auto-Muted",
  needsKey: "No OpenAI Key -> Free Edge Online", connecting: "Connecting...", unsupported: "Voice unavailable",
});
const KEY_LABEL = (code) => (code === "Space" ? "Space" : String(code || "Space").replace(/^Key/, "").replace(/(Left|Right)$/, " $1"));
const BARS = 24;
/** States in which the inline voice bar replaces the chat box (besides push-to-talk held / hands-free on). */
export const VOICE_BAR_STATES = Object.freeze(["listening", "thinking", "speaking", "connecting"]);
/** Pure: is the voice bar shown for this state? */
export const voiceBarOpen = ({ state, held = false, handsFree = false }) => Boolean(held || handsFree || VOICE_BAR_STATES.includes(state));
/** Pure: m:ss elapsed label for the voice bar timer. */
export function voiceClock(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
const MIN_HOLD_MS = 250;
const MIC_IDLE_RELEASE_MS = 30_000; // release the mic (Windows mic indicator off) after 30 s idle
const REALTIME_RETRY_MS = 120_000; // after a failed GPT Voice connect, use Free Local Voice for 2 min before retrying
/** v2.5.2: post-playback speaker echo tail guard (WASAPI output buffer + room reverb) before reopening the mic. */
export const SPEAKER_ECHO_TAIL_MS = 550;

/**
 * v2.5.2 (AUD-11): pure derived half-duplex speaker-to-mic echo guard. Speaking state is derived live from active
 * playback handles (`isPlaying`), so a missed end event can only lose the tail — it can never permanently latch shut.
 */
export function createSpeakerEchoGuard({ isPlaying = () => false, tailMs = SPEAKER_ECHO_TAIL_MS, now = () => performance.now() } = {}) {
  const safeTail = Math.max(0, Number(tailMs) || 0);
  let cooldownUntil = 0;
  return {
    onPlaybackEnd() { cooldownUntil = now() + safeTail; },
    clearForBargeIn() { cooldownUntil = 0; },
    isBlocked() { return Boolean(isPlaying()) || now() < cooldownUntil; },
    remainingMs() { return isPlaying() ? safeTail : Math.max(0, Math.ceil(cooldownUntil - now())); },
  };
}

/** Pure: standard WebAudio getUserMedia constraints with echo cancellation, noise suppression, auto gain and mono. */
export function audioConstraintsFor(deviceId = "", { extended = true } = {}) {
  const base = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...(extended ? { channelCount: 1 } : {}),
  };
  const id = String(deviceId || "").trim();
  return { audio: id ? { ...base, deviceId: { exact: id } } : base };
}

/** Pure: should Voice push-to-talk be blocked right now? Blocks over ANY modal/lightbox/dialog/menu or non-Chat pane. */
export function isVoicePttBlocked({
  chatVisible = true, modalOpen = false, lightboxOpen = false, quickSearchOpen = false,
  dialogOpen = false, menuOpen = false, activePaneId = null,
} = {}) {
  if (!chatVisible || modalOpen || lightboxOpen || quickSearchOpen || dialogOpen || menuOpen) return true;
  if (activePaneId && activePaneId !== "chat") return true;
  return false;
}

// ==== The voice controller — elements, live handles and state ====
export function createVoice({ getState = () => ({}), getActiveThreadId = () => null, ensureThread = null, isBlocked = () => false, openSettings = () => {}, onActivity = () => {}, onSpeechState = () => {}, onReadAloudChange = () => {}, composer = null } = {}) {
  const bar = $("#voiceBar");
  const box = $("#composerBox");
  const textEl = $("#voiceText");
  const stateEl = $("#voiceState");
  const timerEl = $("#voiceTimer");
  const waveEl = bar.querySelector(".vb-wave");
  const micBtn = $("#btnVoice"); const chatMicBtn = $("#btnChatVoice"); const dictateBtn = $("#btnDictate"); const muteBtn = $("#voiceMute"); const gearBtn = $("#voiceGear"); const closeBtn = $("#voiceClose");
  waveEl.innerHTML = Array.from({ length: BARS }, (_, i) => `<i style="--i:${i}"></i>`).join("");
  const bars = [...waveEl.children];

  let cfg = { mode: "realtime", realtimeModel: "gpt-realtime-mini", autoMuteSec: 20, pushToTalkKey: "Space", pushToTalk: true, hasOpenAiKey: false, ttsEngine: "gpt", readAloudEngine: "match", sttEngine: "windows", inputDeviceId: "", autoReadAloud: false, singleAudioAutoPause: true, modelsReady: {} };
  let state = "ready";
  let held = false;
  let heldAt = 0;
  let handsFree = false;
  let ttsMuted = localStorage.getItem("hmd_voice_tts_muted") === "1";
  let stream = null; let audioCtx = null; let analyser = null; let sourceNode = null; let raf = 0; let lastLoud = 0; let idleTimer = 0;
  let pc = null;
  let dc = null;
  let micTrack = null;
  let remoteAudio = null;
  let connecting = null;
  let pendingCalls = 0;
  let audioOut = false;
  // v2.4 Wave C3: live OUTPUT level (AnalyserNode taps on the audio that already plays; AUD-05: never a second source)
  const outLevel = createOutputLevelMeter();
  let remoteTapOff = null;
  let speechKind = null; // v2.2.0: "voice" | "read_aloud" | null (notifies single-audio-source coordinator)
  let readAloudId = null; let readAloudPhase = null; // v2.2.0: active Read Aloud message id + "loading" | "speaking" | null
  const notifySpeech = (kind, playing) => {
    if (playing) {
      if (speechKind !== kind) {
        speechKind = kind;
        try { onSpeechState(kind, true); } catch { /* ignore */ }
      }
    } else if (!kind || speechKind === kind) {
      const prev = speechKind;
      speechKind = null;
      if (prev) { try { onSpeechState(prev, false); } catch { /* ignore */ } }
    }
  };
  const setReadAloudState = (id, phase) => {
    if (readAloudId === id && readAloudPhase === phase) return;
    readAloudId = id;
    readAloudPhase = phase;
    try { onReadAloudChange(id, phase); } catch { /* ignore */ }
  };
  let rtApi = "beta";
  let realtimeFailedAt = 0;
  let rtThreadId = null;
  let rtUtteranceThreadId = null;
  let rec = null;
  let recThreadId = null;
  let transcript = "";
  let localBusy = false;
  let voiceGen = 0;
  let ensuringThread = false;
  let recPausedForPlayback = false;
  let echoResumeTimer = 0;
  // Asks the live playback handles each time instead of keeping a flag, so a missed end event cannot mute the microphone for good.
  const echoGuard = createSpeakerEchoGuard({ isPlaying: () => Boolean(streamer || curAudio || curUtter || audioOut) });
  const localErrors = createLocalErrorPolicy(); // stops hands-free on fatal / 3 consecutive transient errors
  let barOpenAt = 0;
  let barTimer = 0;
  // ==== Which chat owns the words — pinned per utterance, dropped on a switch (CTX-01) ====
  const currentThreadId = () => {
    try {
      const tid = getActiveThreadId?.();
      return typeof tid === "string" && tid.trim() ? tid.trim() : null;
    } catch {
      return null;
    }
  };
  let lastKnownThreadId = currentThreadId();
  async function resolveVoiceThreadId(pinned = null) {
    const direct = (typeof pinned === "string" && pinned.trim()) ? pinned.trim() : currentThreadId();
    if (direct) return direct;
    if (typeof ensureThread !== "function") return null;
    ensuringThread = true;
    try {
      const created = await ensureThread();
      const id = typeof created === "string" && created.trim() ? created.trim() : null;
      if (id) {
        lastKnownThreadId = id;
        if (pc && !rtThreadId) rtThreadId = id;
      }
      return id;
    } finally {
      ensuringThread = false;
    }
  }
  /** v2.5.2: isolate Voice sessions across chat switches (null -> id from ensureThread is adopted, not reset). */
  function onThreadChange(nextTid) {
    const tid = typeof nextTid === "string" && nextTid.trim() ? nextTid.trim() : null;
    if (tid === lastKnownThreadId) return;
    const prev = lastKnownThreadId;
    lastKnownThreadId = tid;
    if (prev === null && tid !== null && ensuringThread) {
      rtThreadId = tid;
      return;
    }
    // Answers that were asked for in the old chat compare this number and are dropped.
    voiceGen++;
    recThreadId = handsFree ? null : tid;
    rtUtteranceThreadId = null;
    transcript = "";
    localBusy = false;
    if (dict) dict.threadId = handsFree ? null : tid;
    if (speechKind === "voice") stopSpeaking();
    if (pc) {
      teardownRealtime();
      if (handsFree) begin();
    }
  }
  // ==== Microphone against speaker — pause while it plays, one way back (AUD-11) ====
  /** v2.5.2: mute / pause active mic capture whenever speakers play (or Queen Bee is thinking in hands-free). */
  function pauseMicForPlayback() {
    clearTimeout(echoResumeTimer);
    echoResumeTimer = 0;
    if (rec) {
      recPausedForPlayback = true;
      transcript = "";
      const r = rec;
      rec = null;
      try { r.abort(); } catch { /* ignore */ }
    }
    if (compDict?.sr) {
      const csr = compDict.sr;
      compDict.sr = null;
      try { csr.abort(); } catch { /* ignore */ }
    }
    if (dict) {
      dict.bufs.length = 0;
      dict.len = 0;
      dict.heard = false;
      if (dict.streaming) dict.session = newSession();
    }
    if (handsFree && micTrack) micTrack.enabled = false;
  }
  /** v2.5.2 (AUD-11): single idempotent reconciler for reopening hands-free mic capture after speech / thinking / tail. */
  function reconcileMic() {
    clearTimeout(echoResumeTimer);
    echoResumeTimer = 0;
    if (!handsFree) return;
    if (echoGuard.isBlocked()) {
      echoResumeTimer = setTimeout(reconcileMic, echoGuard.remainingMs() + 30);
      return;
    }
    if (localBusy || pendingCalls || speechKind) return;
    if (stream) { for (const t of stream.getAudioTracks()) { if (t.readyState === "live") t.enabled = true; } }
    if (micTrack && micTrack.readyState === "live") micTrack.enabled = true;
    if (effectiveMode() === "realtime") {
      if (pc && dc?.readyState === "open") {
        sendEvent({ type: "input_audio_buffer.clear" });
        setStatus("listening", "Listening (hands-free)…");
        if (stream) startMeter(stream);
      }
      return;
    }
    if (dict) {
      dict.bufs.length = 0;
      dict.len = 0;
      dict.heard = false;
      setStatus("listening", `Listening… (${STT_ENGINE_INFO[dict.engine]?.label || "Local Voice"})`);
      return;
    }
    if (recPausedForPlayback && !rec) {
      recPausedForPlayback = false;
      try { startLocal(); } catch { /* ignore */ }
    }
  }
  /** v2.5.2: mark playback ended (arming the post-playback echo tail) and reconcile hands-free capture. */
  function resumeMicAfterEchoTail() {
    echoGuard.onPlaybackEnd();
    reconcileMic();
  }
  /** Build mic source -> 100 Hz high-pass filter (cuts speaker rumble / fan hum) -> capture node. */
  function connectMicFilter(ctx, mediaStream, node) {
    const src = ctx.createMediaStreamSource(mediaStream);
    let hp = null;
    if (typeof ctx.createBiquadFilter === "function") {
      hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 100;
      hp.Q.value = 0.707;
      src.connect(hp);
      hp.connect(node);
    } else {
      src.connect(node);
    }
    node.connect(ctx.destination);
    return { src, hp };
  }

  // ==== Status and labels — what the bar says and which engine it names ====
  // v1.2.34: the idle label names the engine that will really speak / listen (GPT Voice, else the local voice engine).
  // The active voice also says WHY it differs from the Settings choice (e.g. "Edge Online (free) - no OpenAI key saved").
  const voiceNow = () => activeVoice(cfg.mode === "realtime" ? "gpt" : cfg.ttsEngine, { hasOpenAiKey: cfg.hasOpenAiKey, realtimeDown: Boolean(realtimeDown()), ready: cfg.modelsReady || {}, hasSpeechSynthesis: Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance) });
  const modeLabel = () => (effectiveMode() === "realtime" ? "GPT Voice" : `${voiceNow().text} · ${STT_ENGINE_INFO[sttPlan().engine]?.label || "Local Voice"} dictation`);
  const ttsPlan = () => planTts(cfg.ttsEngine, { ready: cfg.modelsReady || {}, hasSpeechSynthesis: Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance) });
  const sttPlan = () => planStt(cfg.sttEngine, { ready: cfg.modelsReady || {}, hasSpeechRecognition: Boolean(SR) });
  /** v1.2.34 inline notice in the voice bar (plus a toast once per message so it is not missed when the bar closes). */
  const shownNotices = new Set();
  function inlineNotice(msg) {
    if (!msg) return;
    textEl.textContent = msg;
    bar.dataset.notice = "1";
    setTimeout(() => { delete bar.dataset.notice; }, 4000);
    if (!shownNotices.has(msg)) {
      shownNotices.add(msg);
      toast(msg, { ms: 5000 });
    }
  }
  const idleText = () => `Hold ${KEY_LABEL(cfg.pushToTalkKey)} · ${modeLabel()}`;
  function setStatus(st, text) {
    state = st;
    bar.dataset.state = st;
    stateEl.textContent = VOICE_STATUS[st] || st;
    if (text != null) textEl.textContent = text;
    else if (st === "ready" || st === "muted" || st === "needsKey") textEl.textContent = idleText();
    bar.classList.toggle("live", st === "listening");
    micBtn.classList.toggle("on", st === "listening" || handsFree);
    if (st !== "listening") drawBars(null);
    syncBar();
  }
  /** Flip the chat box <-> the inline voice bar (same slot), with an elapsed timer while it is open. */
  function syncBar() {
    const open = voiceBarOpen({ state, held, handsFree });
    if (open && !barOpenAt) {
      barOpenAt = performance.now();
      timerEl.textContent = voiceClock(0);
      barTimer = setInterval(() => { timerEl.textContent = voiceClock(performance.now() - barOpenAt); }, 500);
    } else if (!open && barOpenAt) {
      barOpenAt = 0;
      clearInterval(barTimer);
      barTimer = 0;
    }
    bar.hidden = !open;
    box.dataset.voice = open ? "on" : "off";
    chatMicBtn.classList.toggle("on", open);
    chatMicBtn.setAttribute("aria-pressed", String(open));
  }
  function renderMute() {
    muteBtn.classList.toggle("off", ttsMuted);
    muteBtn.textContent = ttsMuted ? "🔇" : "🔊";
    muteBtn.dataset.tip = ttsMuted ? "Spoken replies muted (local voice) — click to unmute" : "Mute spoken replies (local voice)";
  }
  // Free Local Voice is used when no key is saved OR when GPT Voice (WebRTC) recently failed to connect.
  const realtimeDown = () => realtimeFailedAt && performance.now() - realtimeFailedAt < REALTIME_RETRY_MS;
  const effectiveMode = () => (cfg.mode === "realtime" && cfg.hasOpenAiKey && !realtimeDown() ? "realtime" : "local");

  async function refresh() {
    const before = `${cfg.mode}|${cfg.hasOpenAiKey}|${cfg.realtimeModel}`;
    const prevMic = cfg.inputDeviceId || "";
    try { cfg = { ...cfg, ...(await api("/api/voice/status")) }; } catch { /* server offline: keep defaults */ }
    shownNotices.clear(); // a new engine / download state may change what the notices say
    if (`${cfg.mode}|${cfg.hasOpenAiKey}|${cfg.realtimeModel}` !== before)
      realtimeFailedAt = 0; // new key / model: retry GPT Voice
    if ((cfg.inputDeviceId || "") !== prevMic && state === "ready" && !held && !handsFree && !compDict) releaseMic();
    if (state === "ready" || state === "needsKey") setStatus("ready");
    renderMute();
  }

  // ==== Microphone — open, level bars, silence timer and release ====
  async function getMic() {
    if (stream && stream.getAudioTracks().some((t) => t.readyState === "live")) return stream;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone access is not available here");
    const devId = cfg.inputDeviceId || "";
    const open = async (id) => {
      try { return await navigator.mediaDevices.getUserMedia(audioConstraintsFor(id, { extended: true })); }
      catch (e) {
        if (e?.name === "OverconstrainedError" || e?.name === "TypeError") {
          return await navigator.mediaDevices.getUserMedia(audioConstraintsFor(id, { extended: false }));
        }
        throw e;
      }
    };
    try {
      stream = await open(devId);
    } catch (e) {
      if (!devId || e?.name === "NotAllowedError") throw e;
      // Graceful fallback when the saved microphone was unplugged or unavailable
      stream = await open("");
      toast("Saved microphone unavailable — using System default", { ms: 2600 });
    }
    return stream;
  }
  function drawBars(levels) {
    bars.forEach((b, i) => {
      b.style.transform = `scaleY(${levels ? Math.max(0.12, Math.min(1, levels[i])) : 0.12})`;
    });
  }
  /**
   * Fully release the microphone: stop EVERY MediaStream track (so Windows turns the mic indicator off), drop the
   * stream, disconnect the analyser graph and suspend the (single, reused) AudioContext.
   */
  function releaseMic() {
    clearTimeout(idleTimer);
    idleTimer = 0;
    stopMeter();
    if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } }
    stream = null;
    micTrack = null;
    if (audioCtx && audioCtx.state === "running") audioCtx.suspend().catch(() => {});
  }
  /** After MIC_IDLE_RELEASE_MS without listening, close GPT Voice and release the mic. */
  function scheduleIdleRelease() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (state === "listening" || held || handsFree || connecting || pendingCalls || audioOut) {
        scheduleIdleRelease();
        return;
      }
      teardownRealtime();
      releaseMic();
    }, MIC_IDLE_RELEASE_MS);
  }
  function startMeter(s) {
    stopMeter();
    if (!s) return;
    try {
      audioCtx = audioCtx && audioCtx.state !== "closed" ? audioCtx : new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      sourceNode = audioCtx.createMediaStreamSource(s);
      sourceNode.connect(analyser);
    } catch {
      analyser = null;
      sourceNode = null;
      return;
    }
    const buf = new Uint8Array(analyser.fftSize);
    lastLoud = performance.now();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) {
        const x = (v - 128) / 128;
        sum += x * x;
      }
      const rms = Math.sqrt(sum / buf.length);
      if (rms > 0.03) lastLoud = performance.now();
      const step = Math.floor(buf.length / BARS);
      drawBars(bars.map((_, i) => {
        let p = 0;
        for (let k = i * step; k < (i + 1) * step; k++) p = Math.max(p, Math.abs(buf[k] - 128) / 128);
        return p * 2.4 + rms;
      }));
      if (state !== "listening" || echoGuard.isBlocked() || localBusy || pendingCalls) lastLoud = performance.now();
      if (handsFree && performance.now() - lastLoud > (cfg.autoMuteSec || 20) * 1000) autoMute();
    };
    raf = requestAnimationFrame(loop);
  }
  function stopMeter() {
    cancelAnimationFrame(raf);
    raf = 0;
    drawBars(null);
    try { sourceNode?.disconnect(); } catch { /* ignore */ }
    try { analyser?.disconnect(); } catch { /* ignore */ }
    sourceNode = null;
    analyser = null;
  }

  function autoMute() {
    handsFree = false;
    stopMeter();
    if (effectiveMode() === "realtime") teardownRealtime();
    else stopLocal(true);
    releaseMic(); // auto-mute really lets go of the microphone
    setStatus("muted");
    toast(`Voice auto-muted after ${cfg.autoMuteSec} s of silence`);
  }

  // ==== GPT Voice — live session with a short-lived secret; the real key stays on the server ====
  const sendEvent = (ev) => { if (dc?.readyState === "open") dc.send(JSON.stringify(ev)); };
  /** session.update for turn detection in the shape the minted session expects (GA vs legacy beta). */
  const setTurnDetection = (td) => sendEvent(rtApi === "ga"
    ? { type: "session.update", session: { type: "realtime", audio: { input: { turn_detection: td } } } }
    : { type: "session.update", session: { turn_detection: td } });
  function teardownRealtime() {
    const wasAudioOut = audioOut;
    try { dc?.close(); } catch { /* ignore */ }
    try {
      pc?.getSenders().forEach((sn) => { try { sn.track?.stop(); } catch { /* ignore */ } });
    } catch { /* ignore */ }
    try { pc?.close(); } catch { /* ignore */ }
    if (remoteAudio) { try { remoteAudio.srcObject = null; } catch { /* ignore */ } }
    if (remoteTapOff) {
      remoteTapOff();
      remoteTapOff = null;
    }
    pc = null;
    dc = null;
    pendingCalls = 0;
    audioOut = false;
    rtThreadId = null;
    rtUtteranceThreadId = null;
    if (wasAudioOut) { notifySpeech("voice", false); echoGuard.onPlaybackEnd(); }
    reconcileMic();
  }
  /** GPT Voice failed: release everything and switch to Free Local Voice (retried after REALTIME_RETRY_MS). */
  function fallbackToLocal(reason) {
    teardownRealtime();
    releaseMic();
    realtimeFailedAt = performance.now();
    toast(`GPT Voice unavailable (${reason}) - using Free Local Voice`, { error: true, ms: 4200 });
  }
  async function connectRealtime() {
    if (pc && dc?.readyState === "open" && pc.connectionState !== "failed" && pc.connectionState !== "closed" && rtThreadId === currentThreadId())
      return;
    if (connecting) return connecting;
    connecting = (async () => {
      teardownRealtime();
      rtThreadId = currentThreadId();
      const sess = await api("/api/voice/session", {});
      const eph = sess?.client_secret?.value;
      if (!eph) throw new Error("No ephemeral voice session was returned");
      rtApi = sess.api === "ga" ? "ga" : "beta";
      const s = await getMic();
      micTrack = s.getAudioTracks()[0];
      micTrack.enabled = false;
      pc = new RTCPeerConnection();
      if (!remoteAudio) {
        remoteAudio = document.createElement("audio");
        remoteAudio.autoplay = true;
      }
      pc.ontrack = (e) => {
        remoteAudio.srcObject = e.streams[0];
        // v2.4 Wave C3: measure GPT Voice's remote stream for the AI Head (analyser only - the <audio> element plays it)
        if (remoteTapOff) remoteTapOff();
        remoteTapOff = outLevel.tapStream(e.streams[0]);
      };
      pc.addTrack(micTrack, s);
      pc.onconnectionstatechange = () => {
        const cs = pc?.connectionState;
        if (cs === "failed") {
          const wasLive = held || handsFree;
          fallbackToLocal("connection failed");
          setStatus("ready");
          if (wasLive) startLocal();
        } else if (cs === "closed") {
          teardownRealtime();
          if (state !== "ready") setStatus("ready");
        }
      };
      const myDc = pc.createDataChannel("oai-events");
      dc = myDc;
      myDc.onmessage = (e) => {
        if (dc !== myDc) return;
        let ev = null;
        try { ev = JSON.parse(e.data); } catch { return; }
        onRealtimeEvent(ev, myDc);
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const connectUrl = typeof sess.connectUrl === "string" && /^https:\/\/api\.openai\.com\/v1\/realtime/.test(sess.connectUrl)
        ? sess.connectUrl : `https://api.openai.com/v1/realtime?model=${encodeURIComponent(sess.model || cfg.realtimeModel)}`;
      const r = await fetch(connectUrl, {
        method: "POST", body: offer.sdp, headers: { authorization: `Bearer ${eph}`, "content-type": "application/sdp" },
        // v1.2.26 audit R2: no timeout here left the bar on "Connecting..." forever (and `connecting` never cleared,
        // so every later press re-awaited the same hung promise) when the SDP exchange stalled.
        signal: AbortSignal.timeout(20_000),
      });
      if (!r.ok) throw new Error(`OpenAI Realtime connect failed (HTTP ${r.status})`);
      await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
      await new Promise((resolve, reject) => {
        if (dc.readyState === "open") return resolve();
        const t = setTimeout(() => reject(new Error("voice data channel did not open")), 10_000);
        dc.onopen = () => {
          clearTimeout(t);
          resolve();
        };
      });
    })().catch((e) => {
      teardownRealtime();
      releaseMic();
      throw e;
    }).finally(() => { connecting = null; });
    return connecting;
  }

  async function onRealtimeEvent(ev, myDc = dc) {
    if (myDc && dc !== myDc) return;
    switch (ev.type) {
      case "input_audio_buffer.speech_started":
        rtUtteranceThreadId = currentThreadId();
        break;
      case "output_audio_buffer.started": case "response.audio.delta": case "response.output_audio.delta":
        if (!audioOut) {
          stopReadAloud();
          notifySpeech("voice", true);
          pauseMicForPlayback();
        }
        audioOut = true;
        if (state !== "listening") setStatus("speaking");
        break;
      case "output_audio_buffer.stopped": case "output_audio_buffer.cleared":
        audioOut = false;
        notifySpeech("voice", false);
        if (state === "speaking" && !pendingCalls) setStatus("ready");
        if (held) {
          clearTimeout(echoResumeTimer);
          echoResumeTimer = 0;
          echoGuard.clearForBargeIn();
        } else resumeMicAfterEchoTail();
        break;
      case "response.done":
        if (!audioOut && !pendingCalls && state !== "listening") {
          if (handsFree) reconcileMic();
          else setStatus("ready");
        }
        break;
      case "response.audio_transcript.done": case "response.output_audio_transcript.done":
        if (ev.transcript) textEl.textContent = ev.transcript.slice(0, 160);
        break;
      case "response.function_call_arguments.done": {
        const callGen = voiceGen;
        pendingCalls++;
        setStatus("thinking", `Running ${ev.name}…`);
        let output;
        try {
          const payload = { name: ev.name, arguments: ev.arguments, wait: true };
          const tid = await resolveVoiceThreadId(rtUtteranceThreadId);
          if (ev.name === "send_to_queen" && !tid) {
            toast("Voice cancelled — chat changed", { ms: 2600 });
            output = "Cancelled because the chat changed.";
          } else {
            if (tid) payload.threadId = tid;
            const r = await api("/api/voice/tool", payload);
            output = r.result || "Done.";
          }
        }
        catch (e) { output = `That did not work: ${e.message}`; }
        pendingCalls = Math.max(0, pendingCalls - 1);
        if (myDc && dc !== myDc || callGen !== voiceGen) {
          reconcileMic();
          break;
        }
        sendEvent({ type: "conversation.item.create", item: { type: "function_call_output", call_id: ev.call_id, output } });
        if (!pendingCalls) sendEvent({ type: "response.create" });
        onActivity();
        reconcileMic();
        break;
      }
      case "error": {
        const code = ev.error?.code || "";
        if (!/commit_empty|buffer_too_small|response_cancel_not_active/.test(code))
          toast(`GPT Voice: ${ev.error?.message || "error"}`, { error: true });
        if (state === "thinking" && !pendingCalls) setStatus("ready");
        reconcileMic();
        break;
      }
      default: break;
    }
  }

  // ==== Browser recogniser — the free mode without a key ====
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  function startLocal() {
    const plan = sttPlan();
    if (plan.notice) inlineNotice(plan.notice);
    if (plan.engine && plan.engine !== "windows") { startDictation(plan); return; }
    if (!SR) {
      toast("Speech recognition is not available in this browser", { error: true });
      setStatus("ready");
      return;
    }
    recPausedForPlayback = false;
    stopSpeaking({ forBargeIn: Boolean(held) });
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    transcript = "";
    recThreadId = handsFree ? null : currentThreadId();
    const r = new SR();
    rec = r;
    r.lang = navigator.language || "en-US";
    r.interimResults = true;
    r.continuous = handsFree;
    r.onresult = (e) => {
      if (rec !== r) return;
      // v2.5.2: never capture speaker playback or post-playback room echo
      if (echoGuard.isBlocked() || recPausedForPlayback || state === "speaking" || state === "thinking" || localBusy || speechKind)
        return;
      if (!recThreadId) recThreadId = currentThreadId();
      let interim = "";
      localErrors.onResult();
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) {
          if (handsFree) {
            const tid = recThreadId || currentThreadId();
            recThreadId = null;
            submitLocal(t.trim(), tid);
          } else transcript += t;
        } else interim += t;
      }
      textEl.textContent = (transcript + interim).trim().slice(-160) || "Listening…";
      lastLoud = performance.now();
    };
    r.onerror = (e) => {
      if (rec !== r) return;
      const verdict = localErrors.onError(e.error);
      if (verdict.action === "ignore") return;
      if (verdict.action === "stop") {
        // Fatal (permission / no mic / language) or too many transient errors in a row: stop for good, one toast only.
        handsFree = false; stopLocal(true); setStatus("ready");
        toast(verdict.fatal ? `Local voice stopped: ${e.error}` : `Local voice stopped after ${verdict.count} errors in a row (${e.error})`, { error: true, ms: 4200 });
        return;
      }
      if (!handsFree && e.error !== "no-speech") toast(`Local voice: ${e.error}`, { error: true });
    };
    r.onend = () => {
      if (rec !== r) return;
      rec = null;
      if (recPausedForPlayback || echoGuard.isBlocked() || state === "speaking" || state === "thinking" || localBusy)
        return;
      if (handsFree) {
        try { startLocal(); } catch { /* ignore */ }
        return;
      }
      const text = transcript.trim();
      transcript = "";
      const tid = recThreadId || currentThreadId();
      recThreadId = null;
      if (text) submitLocal(text, tid); else if (state === "listening") setStatus("ready");
    };
    try {
      r.start();
    } catch (e) {
      if (rec === r) rec = null;
      toast(`Local voice: ${e.message}`, { error: true });
      setStatus("ready");
      return;
    }
    setStatus("listening", plan.notice || "Listening…"); // v1.2.34: the fallback notice stays inline until words arrive
    getMic().then((s) => {
      if (state === "listening" && rec) startMeter(s); else if (!pc) releaseMic();
    }).catch(() => { /* meter is optional */ });
  }
  function stopLocal(silent = false) {
    clearTimeout(echoResumeTimer);
    echoResumeTimer = 0;
    recPausedForPlayback = false;
    if (dict) {
      stopMeter();
      stopDictation(silent);
      releaseMic();
      return;
    } // v1.2.34: audio is already captured
    stopMeter();
    releaseMic(); // the meter's getUserMedia stream is released too (SpeechRecognition owns its own capture)
    if (!rec) return;
    if (silent) {
      transcript = "";
      const r = rec;
      rec = null;
      try { r.abort(); } catch { /* ignore */ }
      return;
    }
    try { rec.stop(); } catch { /* ignore */ }
  }
  // ==== Offline engine — microphone samples to the local speech engine ====
  let dict = null; // { engine, streaming, session, src, node, bufs, len, sent, chain, heard, lastVoice, startedAt }
  const DICT_FLUSH_SAMPLES = 16000 * 0.3; // streaming engines: push every ~300 ms of audio
  const DICT_MAX_SAMPLES = 16000 * 110; // push-to-talk engines: one upload of at most ~110 s
  const HANDS_FREE_GAP_MS = 900; // hands-free: this much silence after speech ends an utterance
  const newSession = () => (crypto.randomUUID ? crypto.randomUUID() : `s${Date.now()}${Math.random().toString(36).slice(2)}`);
  // Pushes run one after the other. Two at once could swap words or finish a sentence before its middle arrived.
  async function sttPush(d, final) {
    const take = d.bufs.splice(0);
    const n = take.reduce((a, b) => a + b.length, 0);
    d.len = 0;
    const pcm = new Float32Array(n);
    let o = 0;
    for (const b of take) {
      pcm.set(b, o);
      o += b.length;
    }
    const body = { engine: d.engine, pcm: floatToPcm16Base64(pcm), final };
    if (d.streaming) body.session = d.session;
    return api("/api/voice/stt", body);
  }
  /** Queue one push (pushes run strictly in order). Resolves with the server reply (or null on error). */
  function dictFlush(d, final) {
    d.chain = d.chain.then(async () => {
      if (dict !== d && !final) return null;
      try {
        const r = await sttPush(d, final);
        if (!final && r?.partial && dict === d && state === "listening") {
          textEl.textContent = r.partial.slice(-160);
          lastLoud = performance.now();
        }
        return r;
      } catch (e) {
        if (e.data?.needsDownload || e.status === 409) { cfg.modelsReady = { ...cfg.modelsReady, [d.engine]: false }; inlineNotice(`${STT_ENGINE_INFO[d.engine].label} is not downloaded - switch to Windows dictation or download it in Settings › Voice.`); }
        else toast(`Dictation: ${e.message}`, { error: true });
        return null;
      }
    });
    return d.chain;
  }
  async function startDictation(plan) {
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    stopSpeaking({ forBargeIn: Boolean(held) });
    const d = { engine: plan.engine, streaming: plan.streaming, session: newSession(), bufs: [], len: 0, chain: Promise.resolve(), heard: false, lastVoice: 0, startedAt: performance.now(), threadId: handsFree ? null : currentThreadId() };
    dict = d;
    setStatus("listening", `Listening… (${STT_ENGINE_INFO[d.engine].label})`);
    let s;
    try {
      s = await getMic();
    } catch (e) {
      if (dict === d) dict = null;
      toast(`Dictation: ${e.message}`, { error: true });
      setStatus("ready");
      return;
    }
    if (dict !== d) return; // stopped while the mic permission prompt was open
    if (!held && !handsFree) {
      dict = null;
      setStatus("ready");
      return;
    } // released before the mic opened
    for (const t of s.getAudioTracks()) { if (t.readyState === "live") t.enabled = true; }
    try {
      audioCtx = audioCtx && audioCtx.state !== "closed" ? audioCtx : new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
      d.node = audioCtx.createScriptProcessor(4096, 1, 1);
      d.node.onaudioprocess = (ev) => {
        if (dict !== d) return;
        // v2.5.2: never transcribe Queen Bee's own spoken reply or its post-playback speaker echo tail
        if (echoGuard.isBlocked() || speechKind || (handsFree && (state === "speaking" || state === "thinking" || localBusy))) {
          d.bufs.length = 0;
          d.len = 0;
          d.heard = false;
          return;
        }
        const f = downsample(ev.inputBuffer.getChannelData(0), audioCtx.sampleRate, 16000);
        d.bufs.push(f);
        d.len += f.length;
        const now = performance.now();
        if (rms(f) > 0.025) {
          if (!d.heard) d.threadId = currentThreadId();
          d.heard = true;
          d.lastVoice = now;
        }
        if (d.streaming && d.len >= DICT_FLUSH_SAMPLES) dictFlush(d, false);
        if (!d.streaming && d.len >= DICT_MAX_SAMPLES && !handsFree) {
          held = false;
          end();
          syncBar();
          return;
        }
        // Hands-free: a pause after speech ends the utterance; keep listening for the next one.
        if (handsFree && d.heard && now - d.lastVoice > HANDS_FREE_GAP_MS) finishUtterance(d, true);
      };
      const chain = connectMicFilter(audioCtx, s, d.node);
      d.src = chain.src;
      d.hp = chain.hp;
    } catch (e) {
      dict = null;
      toast(`Dictation: ${e.message}`, { error: true });
      setStatus("ready");
      return;
    }
    startMeter(s);
  }
  function detachDictation(d) {
    try { d.node && (d.node.onaudioprocess = null); } catch { /* ignore */ }
    try { d.src?.disconnect(); } catch { /* ignore */ }
    try { d.hp?.disconnect(); } catch { /* ignore */ }
    try { d.node?.disconnect(); } catch { /* ignore */ }
  }
  /** Send the final push for the current utterance and hand the text to Queen Bee. keepListening: hands-free. */
  async function finishUtterance(d, keepListening) {
    const segment = { ...d, bufs: d.bufs.splice(0), len: 0, threadId: d.threadId || currentThreadId() };
    d.len = 0;
    d.heard = false;
    d.threadId = null;
    d.session = newSession();
    if (!keepListening) {
      detachDictation(d);
      if (dict === d) dict = null;
    }
    if (!segment.bufs.length && !segment.streaming) {
      if (!keepListening) setStatus("ready");
      return;
    }
    if (!keepListening) setStatus("thinking", "Transcribing…");
    const r = await (d.chain = d.chain.then(async () => {
      try {
        return await sttPush(segment, true);
      } catch (e) {
        toast(`Dictation: ${e.message}`, { error: true });
        return null;
      }
    }));
    const text = String(r?.text || "").trim();
    if (text) submitLocal(text, segment.threadId);
    else if (!keepListening && state !== "speaking") setStatus("ready");
  }
  function stopDictation(silent = false) {
    const d = dict;
    if (!d) return;
    dict = null;
    detachDictation(d);
    if (silent) {
      if (d.streaming)
        api("/api/voice/stt", { engine: d.engine, session: d.session, pcm: "", final: true }).catch(() => {});
      return;
    }
    finishUtterance(d, false);
  }

  // ==== Spoken replies — first sentence first, one stop for everything (AUD-09, AUD-10) ====
  let streamer = null;
  let curAudio = null;
  let curUtter = null;
  let speakGen = 0;
  let lastFirstAudioMs = null;
  /** v2.4.3: honest first-audio latency - called from the real <audio> "playing" / utterance "start" event. */
  const markPlaying = () => { try { streamer?.markPlaying?.(); } catch { /* ignore */ } };
  // v2.4.3 (AUD-10): the Windows voice speaks <= 160-char chunks through ONE generation-aware speaker: it settles after a
  // cancel() before speak(), "interrupted" / "canceled" count as success only for an intentional stop (gen !== speakGen),
  // a never-started utterance is retried once, and a progress watchdog advances without replaying spoken words.
  const winSpeaker = createWindowsSpeaker({
    getSynth: () => window.speechSynthesis, getUtterance: () => window.SpeechSynthesisUtterance,
    isCurrent: (gen) => gen === speakGen,
    onStart: (u) => { if (curUtter === u) { outLevel.pulseWord(4); markPlaying(); } },
    onUtterance: (u) => {
      curUtter = u;
      // v2.4 Wave C3: speechSynthesis exposes no samples in WebView2 - each word boundary drives a short speech envelope
      u.onboundary = (e) => { if (curUtter === u && (!e?.name || e.name === "word")) outLevel.pulseWord(Number(e?.charLength) || 0); };
    },
  });
  function stopSpeaking({ keepFocus = false, forNewSpeech = false, forBargeIn = false } = {}) {
    const wasSpeaking = Boolean(streamer || curAudio || curUtter || audioOut || readAloudId || speechKind);
    speakGen++; // a sentence still awaiting the meter context never starts after a stop
    const st = streamer;
    streamer = null;
    st?.cancel(); // aborts every in-flight /api/voice/tts request too
    winSpeaker.cancel();
    if (curAudio) {
      try {
        curAudio.pause();
        curAudio.src = "";
      } catch { /* ignore */ }
      curAudio = null;
    }
    curUtter = null;
    outLevel.reset(); // the AI Head's mouth closes smoothly (level decays to 0)
    if (audioOut) {
      try {
        sendEvent({ type: "response.cancel" });
        sendEvent({ type: "output_audio_buffer.clear" });
      } catch { /* ignore */ }
      audioOut = false;
    }
    if (state === "speaking" && !forNewSpeech && !forBargeIn) setStatus("ready");
    if (readAloudId) setReadAloudState(null, null);
    if (!keepFocus) notifySpeech(null, false);
    if (forBargeIn) {
      clearTimeout(echoResumeTimer);
      echoResumeTimer = 0;
      echoGuard.clearForBargeIn();
    } else if (wasSpeaking && !forNewSpeech) resumeMicAfterEchoTail();
  }
  function stopReadAloud() {
    if (!readAloudId && speechKind !== "read_aloud") return;
    stopSpeaking();
  }
  function speakWindows(text) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance)
      return Promise.reject(new Error("no Windows voice"));
    return winSpeaker.speak(text, speakGen);
  }
  async function playUrl(url) {
    const gen = speakGen;
    // bounded, and shared with the prepare() started when the reply began (concurrent with sentence 1 synthesis); a
    // cached no-gesture verdict answers at once, so Auto-Read never stalls per sentence
    await outLevel.prepare();
    if (gen !== speakGen) return; // stopped while waiting: never start this sentence (the streamer disposes the clip)
    return new Promise((resolve, reject) => {
      let a = new Audio(url); curAudio = a;
      // v2.4 Wave C3: the same <audio> element plays through an AnalyserNode (measured, never duplicated); null = untapped
      const untap = outLevel.tapElement(a);
      // v2.4.3: a captured-but-silent element, or a routed context that is no longer running, fails OPEN to a fresh
      // untapped <audio> so the sentence stays audible (the meter just misses it)
      const live = untap && !untap.broken && outLevel.isRunning() ? untap : null;
      if (untap && !live) { try { untap(); } catch { /* ignore */ } try { a.src = ""; } catch { /* ignore */ } a = new Audio(url); curAudio = a; }
      const done = () => { if (live) live(); };
      a.addEventListener?.("playing", markPlaying, { once: true });
      a.onended = () => {
        if (curAudio === a) curAudio = null;
        done();
        resolve();
      };
      a.onerror = () => {
        if (curAudio === a) curAudio = null;
        done();
        reject(new Error("audio playback failed"));
      };
      a.play().catch((e) => {
        if (curAudio === a) curAudio = null;
        done();
        reject(e);
      });
    });
  }
  async function synthServer(text, engine, signal) {
    // v2.4.3 (AUD-09): the streamer's per-sentence AbortSignal cancels the request on Stop / switch / fallback; the
    // server owns the single Edge retry budget, so a failed response is never re-requested for the same engine here
    const res = await fetch("/api/voice/tts", { method: "POST", signal, headers: { ...(authToken() ? { "x-hivemind-token": authToken() } : {}), "content-type": "application/json" }, body: JSON.stringify({ text, engine }) });
    if (!res.ok) {
      let j = null;
      try { j = await res.json(); } catch { j = null; }
      throw Object.assign(new Error(j?.error || `HTTP ${res.status}`), { status: res.status, data: j });
    }
    return { kind: "url", url: URL.createObjectURL(await res.blob()) };
  }

  async function submitLocal(text, threadId = null) {
    if (!text || localBusy) return;
    const gen = voiceGen;
    localBusy = true;
    if (handsFree) pauseMicForPlayback();
    setStatus("thinking", text.slice(0, 160));
    try {
      const tid = await resolveVoiceThreadId(threadId);
      if (gen !== voiceGen) return;
      if (!tid) {
        toast("Voice cancelled — chat changed", { ms: 2600 });
        setStatus("ready");
        return;
      }
      const payload = { name: "send_to_queen", arguments: { instruction: text }, wait: true, threadId: tid };
      const r = await api("/api/voice/tool", payload);
      if (gen !== voiceGen) return;
      onActivity();
      speak(r.result || "Done.");
    } catch (e) {
      if (gen === voiceGen) {
        toast(e.message, { error: true });
        setStatus("ready");
      }
    }
    finally {
      if (gen === voiceGen) localBusy = false;
      reconcileMic();
    }
  }
  /** Speak a reply with the chosen Voice Engine, sentence by sentence (speechSynthesis for the Windows engine). */
  function speak(text) {
    stopSpeaking({ forNewSpeech: true });
    const idle = () => {
      setStatus("ready");
      resumeMicAfterEchoTail();
    };
    if (ttsMuted) {
      idle();
      textEl.textContent = text.slice(0, 160);
      return;
    }
    const plan = ttsPlan();
    if (plan.notice) inlineNotice(plan.notice);
    if (!plan.engine) {
      idle();
      textEl.textContent = text.slice(0, 160);
      return;
    }
    let engine = plan.engine;
    const hasWin = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
    pauseMicForPlayback();
    setStatus("speaking", text.split("\n")[0].slice(0, 160));
    notifySpeech("voice", true);
    // v2.4.3: resume the meter context WHILE sentence 1 synthesizes (never sequentially after it)
    if (engine !== "windows") outLevel.prepare();
    // v2.4.3: one failed sentence falls back alone; only 2 consecutive failures switch the rest of the reply
    const fails = createTtsFailurePolicy();
    let fbEngine = null;
    const engineFor = (o) => (o?.fallback && fbEngine ? fbEngine : engine);
    const t0 = performance.now();
    const st = createSentenceStreamer({
      prefetch: 1, awaitPlaying: true,
      synth: (sentence, signal, o) => (engineFor(o) === "windows" ? { kind: "windows", text: sentence } : synthServer(sentence, engineFor(o), signal)),
      play: (clip) => (clip.kind === "windows" ? speakWindows(clip.text) : playUrl(clip.url)),
      dispose: (clip) => { if (clip?.kind === "url") URL.revokeObjectURL(clip.url); },
      onFirstAudio: () => { lastFirstAudioMs = Math.round(performance.now() - t0); },
      onSentence: (sentence, info) => {
        if (!info?.fallback) fails.ok();
        if (streamer === st && state === "speaking") textEl.textContent = sentence.slice(0, 160);
      },
      onError: (e) => {
        const next = nextTtsFallback(engine, { hasSpeechSynthesis: hasWin });
        if (!next) { toast(`Voice: ${e.message}`, { error: true }); return "stop"; }
        if (e.data?.needsDownload) cfg.modelsReady = { ...cfg.modelsReady, [engine]: false };
        if (fails.fail({ permanent: isPermanentTtsError(e) }) === "fallback") { fbEngine = next; return "fallback"; }
        inlineNotice(`${TTS_ENGINE_INFO[engine].label} could not speak (${e.message}) - using the Windows voice.`);
        engine = next;
        return "retry";
      },
      onDone: () => {
        if (streamer === st) {
          streamer = null;
          notifySpeech("voice", false);
          if (state === "speaking") setStatus("ready");
          resumeMicAfterEchoTail();
        }
      },
    });
    streamer = st;
    st.speakAll(text);
  }
  /** v2.2.0 / v2.2.1 Read Aloud (Fix 1 + Fix 2): true 1-to-1 OpenAI TTS when OpenAI key is saved + dedicated Read Aloud voice picker. */
  let warnedNoOpenAiKey = false;
  function readAloud(id, rawText) {
    const key = String(id || "");
    if (key && readAloudId === key) {
      stopReadAloud();
      return false;
    }
    const clean = markdownToSpeech(rawText);
    if (!clean) {
      toast("Nothing to read aloud in this message.", { ms: 2000 });
      return false;
    }
    const hasWin = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
    const raPref = cfg.readAloudEngine && cfg.readAloudEngine !== "match" ? cfg.readAloudEngine : cfg.ttsEngine;
    let engine = null;
    if (raPref === "openai" || raPref === "gpt") {
      if (cfg.hasOpenAiKey) engine = "openai";
      else {
        const fb = planTts("edge", { ready: cfg.modelsReady || {}, hasSpeechSynthesis: hasWin });
        engine = fb.engine;
        if (engine === "edge" && (cfg.readAloudEngine === "openai" || !warnedNoOpenAiKey)) {
          warnedNoOpenAiKey = true;
          toast("No OpenAI API key saved — reading aloud with free Edge Online.", { ms: 2800 });
        }
      }
    } else {
      const plan = planTts(raPref, { ready: cfg.modelsReady || {}, hasSpeechSynthesis: hasWin });
      if (plan.notice) toast(plan.notice, { ms: 3400 });
      engine = plan.engine;
    }
    if (!engine) {
      toast("No text-to-speech voice is available on this system.", { error: true });
      return false;
    }
    // Keep audio focus continuously held across back-to-back Read Aloud switches (prevents Browser tab resume bounce).
    stopSpeaking({ keepFocus: true, forNewSpeech: true });
    pauseMicForPlayback();
    setReadAloudState(key || "__msg__", "loading");
    notifySpeech("read_aloud", true);
    if (engine !== "windows") outLevel.prepare(); // v2.4.3: concurrent with sentence 1 synthesis
    const fails = createTtsFailurePolicy();
    let fbEngine = null;
    const engineFor = (o) => (o?.fallback && fbEngine ? fbEngine : engine);
    const t0 = performance.now();
    const st = createSentenceStreamer({
      prefetch: 1, awaitPlaying: true,
      synth: (sentence, signal, o) => (engineFor(o) === "windows" ? { kind: "windows", text: sentence } : synthServer(sentence, engineFor(o), signal)),
      onFirstAudio: () => { lastFirstAudioMs = Math.round(performance.now() - t0); },
      onSentence: (_sentence, info) => { if (!info?.fallback) fails.ok(); },
      play: (clip) => {
        if (streamer === st && readAloudPhase !== "speaking") setReadAloudState(key || "__msg__", "speaking");
        return clip.kind === "windows" ? speakWindows(clip.text) : playUrl(clip.url);
      },
      dispose: (clip) => { if (clip?.kind === "url") URL.revokeObjectURL(clip.url); },
      onError: (e) => {
        // v2.2.1: only fall back from OpenAI TTS to Edge Online when the key is missing (never silently forward text on runtime errors).
        const next = engine === "openai"
          ? (e.data?.needsKey ? "edge" : null)
          : nextTtsFallback(engine, { hasSpeechSynthesis: hasWin });
        if (!next) {
          toast(`Read Aloud: ${e.message}`, { error: true });
          return "stop";
        }
        if (e.data?.needsDownload) cfg.modelsReady = { ...cfg.modelsReady, [engine]: false };
        if (fails.fail({ permanent: isPermanentTtsError(e) }) === "fallback") { fbEngine = next; return "fallback"; } // this sentence only
        const lbl = engine === "openai" ? "OpenAI TTS" : (TTS_ENGINE_INFO[engine]?.label || engine);
        toast(`${lbl} could not speak (${e.message}) — falling back to ${next === "edge" ? "Edge Online" : "Windows voice"}.`, { ms: 3600 });
        engine = next;
        return "retry";
      },
      onDone: () => {
        if (streamer === st) {
          streamer = null;
          setReadAloudState(null, null);
          notifySpeech("read_aloud", false);
          resumeMicAfterEchoTail();
        }
      },
    });
    streamer = st;
    st.speakAll(clean);
    return true;
  }

  // ==== Push-to-talk and hands-free — begin, end, close, toggle ====
  async function begin() {
    rtUtteranceThreadId = currentThreadId();
    stopSpeaking({ forBargeIn: Boolean(held) }); // always stop active speech / Read Aloud before opening the mic
    if (cfg.mode === "realtime" && !cfg.hasOpenAiKey) {
      setStatus("needsKey", `${voiceNow().text}. Add an OpenAI key in Settings › Voice for GPT Voice.`); await new Promise((r) => setTimeout(r, 900));
      if (!held && !handsFree) {
        setStatus("ready");
        return;
      } // closed (×) or released during the notice
    }
    if (effectiveMode() === "local") {
      startLocal();
      return;
    }
    setStatus("connecting", "Connecting to GPT Voice…");
    try { await connectRealtime(); } catch (e) {
      if (/No OpenAI API key/i.test(e.message)) {
        cfg.hasOpenAiKey = false;
        setStatus("needsKey");
        if (held || handsFree) startLocal();
        return;
      }
      // Any other GPT Voice failure (session mint, SDP exchange, WebRTC, data channel): fall back to Free Local Voice.
      fallbackToLocal(e.message || "connect failed"); setStatus("ready");
      if (held || handsFree) startLocal();
      return;
    }
    if (!held && !handsFree) {
      setStatus("ready");
      return;
    } // released while connecting: nothing to send
    if (audioOut) {
      sendEvent({ type: "response.cancel" });
      sendEvent({ type: "output_audio_buffer.clear" });
    }
    sendEvent({ type: "input_audio_buffer.clear" });
    if (handsFree) setTurnDetection({ type: "server_vad", silence_duration_ms: 600 });
    if (!micTrack || micTrack.readyState !== "live") {
      fallbackToLocal("microphone unavailable");
      setStatus("ready");
      if (held || handsFree) startLocal();
      return;
    }
    clearTimeout(idleTimer);
    if (handsFree) {
      reconcileMic();
      return;
    }
    micTrack.enabled = true;
    setStatus("listening", "Listening… release to send");
    startMeter(stream);
  }
  function end() {
    if (effectiveMode() === "local") {
      stopLocal();
      return;
    }
    if (!micTrack?.enabled) {
      if (state === "connecting") setStatus("ready");
      return;
    }
    micTrack.enabled = false;
    stopMeter();
    if (Date.now() - heldAt < MIN_HOLD_MS) {
      sendEvent({ type: "input_audio_buffer.clear" });
      setStatus("ready");
      return;
    }
    sendEvent({ type: "input_audio_buffer.commit" });
    sendEvent({ type: "response.create" });
    setStatus("thinking");
    scheduleIdleRelease();
  }
  /** × on the voice bar: stop listening / speaking and return to the text chat box. */
  function close() {
    if (handsFree) toggle();
    else if (held) {
      held = false;
      end();
    }
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    stopSpeaking();
    if (audioOut || state === "speaking") {
      sendEvent({ type: "response.cancel" });
      sendEvent({ type: "output_audio_buffer.clear" });
      audioOut = false;
    }
    if (state !== "ready") setStatus("ready"); else syncBar();
    try { document.getElementById("composer")?.focus(); } catch { /* ignore */ }
  }
  function toggle() {
    if (compDict) stopComposeDictate({ cancel: true });
    if (handsFree) {
      handsFree = false;
      if (effectiveMode() === "realtime") {
        if (micTrack) micTrack.enabled = false;
        stopMeter();
        setTurnDetection(null);
        setStatus("ready");
        scheduleIdleRelease();
      } else {
        stopLocal(true);
        setStatus("ready");
      }
      return;
    }
    handsFree = true;
    heldAt = Date.now();
    localErrors.reset();
    begin();
  }

  // Holding the push-to-talk key works anywhere except while typing — an EMPTY chat composer counts as "not typing".
  const composerEmpty = () => { const el = document.activeElement; return el?.id === "composer" && !el.value; };
  const typing = () => !composerEmpty() && (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable);
  window.addEventListener("keydown", (e) => {
    if (e.code !== (cfg.pushToTalkKey || "Space") || e.repeat || held || handsFree || typing() || isBlocked()) return;
    if (cfg.pushToTalk === false) return;
    e.preventDefault();
    held = true;
    heldAt = Date.now();
    syncBar();
    begin();
  });
  window.addEventListener("keyup", (e) => {
    if (e.code !== (cfg.pushToTalkKey || "Space") || !held) return;
    e.preventDefault();
    held = false;
    end();
    syncBar();
  });
  window.addEventListener("blur", () => {
    if (held) {
      held = false;
      end();
    }
  });

  // ==== Dictate button (#btnDictate) — speech straight into the chat box ====
  // Transcribes speech straight into #composer using the chosen Dictation Engine (Parakeet / Whisper / Zipformer /
  // Moonshine / Windows built-in) without opening the voice bar or auto-sending.
  let compDict = null;
  const composerEl = () => composer || document.getElementById("composer");
  function syncDictateBtn() {
    if (!dictateBtn) return;
    const active = Boolean(compDict && !compDict.busy);
    const busy = Boolean(compDict && compDict.busy);
    const eng = STT_ENGINE_INFO[cfg.sttEngine]?.label || "Dictation";
    dictateBtn.classList.toggle("on", active);
    dictateBtn.classList.toggle("busy", busy);
    dictateBtn.setAttribute("aria-pressed", String(active || busy));
    dictateBtn.dataset.tip = busy
      ? `Transcribing (${eng})…`
      : active
        ? `Dictating (${eng}) — click to stop & insert`
        : `Dictate into chat box (${eng} · Settings › Voice)`;
  }
  // v2.1.7 invariant: a dictation session writes into the chat box only until it is closed (stopped, cancelled, or
  // consumed by a send). Late recognizer results / onend / offline final transcripts of a closed session are dropped, so a
  // sent message can never be written back into the emptied chat box.
  function applyDictatedText(d, spoken, { final = false } = {}) {
    if (d.closed) return;
    const ta = composerEl();
    if (!ta) return;
    const clean = String(spoken || "").trim();
    const joinLeft = d.prefix && clean && !/[\s\n]$/.test(d.prefix) ? " " : "";
    const joinRight = d.suffix && clean && !/^[\s\n]/.test(d.suffix) ? " " : "";
    const next = d.prefix + joinLeft + clean + joinRight + d.suffix;
    ta.value = next;
    const caret = (d.prefix + joinLeft + clean).length;
    try { ta.setSelectionRange(caret, caret); } catch { /* ignore */ }
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    if (final) { try { ta.focus(); } catch { /* ignore */ } }
  }
  async function startComposeDictate() {
    if (voiceBarOpen({ state, held, handsFree })) close();
    if (speechKind || streamer || readAloudId)
      stopSpeaking(); // stop speaker playback while keeping the 550 ms echo tail
    const ta = composerEl();
    if (!ta) return;
    const plan = sttPlan();
    if (plan.notice) toast(plan.notice, { ms: 3400 });
    const selStart = Number.isInteger(ta.selectionStart) ? ta.selectionStart : ta.value.length;
    const selEnd = Number.isInteger(ta.selectionEnd) ? ta.selectionEnd : ta.value.length;
    const d = {
      mode: plan.engine && plan.engine !== "windows" ? "offline" : "windows",
      engine: plan.engine || "windows",
      streaming: Boolean(plan.streaming),
      session: newSession(),
      bufs: [], len: 0, chain: Promise.resolve(),
      prefix: ta.value.slice(0, selStart),
      suffix: ta.value.slice(selEnd),
      liveText: "", finalText: "", busy: false, sr: null,
    };
    compDict = d;
    syncDictateBtn();

    if (d.mode === "windows") {
      if (!SR) {
        compDict = null;
        syncDictateBtn();
        toast("Speech recognition is not available in this browser — pick an offline Dictation Engine in Settings › Voice.", { error: true });
        return;
      }
      const r = new SR();
      d.sr = r;
      r.lang = navigator.language || "en-US";
      r.interimResults = true;
      r.continuous = true;
      r.onresult = (e) => {
        if (compDict !== d || speechKind || echoGuard.isBlocked()) return;
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = e.results[i][0].transcript;
          if (e.results[i].isFinal) d.finalText += (d.finalText ? " " : "") + t.trim();
          else interim += t;
        }
        d.liveText = [d.finalText, interim.trim()].filter(Boolean).join(" ");
        applyDictatedText(d, d.liveText);
      };
      r.onerror = (e) => {
        if (compDict !== d) return;
        if (e.error !== "no-speech" && e.error !== "aborted") toast(`Dictation: ${e.error}`, { error: true });
        stopComposeDictate({ cancel: true });
      };
      r.onend = () => {
        if (compDict !== d) return;
        const txt = d.liveText || d.finalText;
        compDict = null;
        syncDictateBtn();
        if (txt) applyDictatedText(d, txt, { final: true });
        d.closed = true;
      };
      try {
        r.start();
      } catch (e) {
        compDict = null;
        syncDictateBtn();
        toast(`Dictation: ${e.message}`, { error: true });
      }
      return;
    }

    let s;
    try {
      s = await getMic();
    } catch (e) {
      if (compDict === d) {
        compDict = null;
        syncDictateBtn();
      }
      toast(`Dictation: ${e.message}`, { error: true });
      return;
    }
    if (compDict !== d || d.closed) {
      if (!compDict && !held && !handsFree && !connecting && state !== "listening") releaseMic();
      return;
    }
    for (const t of s.getAudioTracks()) { if (t.readyState === "live") t.enabled = true; }
    try {
      audioCtx = audioCtx && audioCtx.state !== "closed" ? audioCtx : new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
      d.node = audioCtx.createScriptProcessor(4096, 1, 1);
      d.node.onaudioprocess = (ev) => {
        if (compDict !== d || d.busy || speechKind || echoGuard.isBlocked()) return;
        const f = downsample(ev.inputBuffer.getChannelData(0), audioCtx.sampleRate, 16000);
        d.bufs.push(f);
        d.len += f.length;
        if (d.streaming && d.len >= DICT_FLUSH_SAMPLES) {
          d.chain = d.chain.then(async () => {
            if (compDict !== d || d.busy) return;
            try {
              const r = await sttPush(d, false);
              if (r?.partial && compDict === d) {
                d.liveText = r.partial;
                applyDictatedText(d, d.liveText);
              }
            } catch { /* handled on finalize */ }
          });
        }
        if (!d.streaming && d.len >= DICT_MAX_SAMPLES) stopComposeDictate();
      };
      const chain = connectMicFilter(audioCtx, s, d.node);
      d.src = chain.src;
      d.hp = chain.hp;
    } catch (e) {
      compDict = null;
      releaseMic();
      syncDictateBtn();
      toast(`Dictation: ${e.message}`, { error: true });
    }
  }
  /** Stop dictating. Not cancelled: the last words are put in the chat box first. Resolves once the session is closed
   *  (offline engines: after the final transcript landed), so a send can await it and then read the chat box. */
  async function stopComposeDictate({ cancel = false } = {}) {
    const d = compDict;
    if (!d) return;
    if (d.finishing) { // the offline final transcript is already on its way
      if (!cancel) return d.finishing;
      d.closed = true;
      compDict = null;
      syncDictateBtn();
      return;
    }
    if (d.mode === "windows") {
      compDict = null;
      syncDictateBtn();
      try { if (cancel) d.sr?.abort(); else d.sr?.stop(); } catch { /* ignore */ }
      if (!cancel && (d.liveText || d.finalText)) applyDictatedText(d, d.liveText || d.finalText, { final: true });
      d.closed = true;
      return;
    }
    detachDictation(d);
    releaseMic();
    if (cancel) {
      d.closed = true;
      compDict = null;
      syncDictateBtn();
      if (d.streaming)
        api("/api/voice/stt", { engine: d.engine, session: d.session, pcm: "", final: true }).catch(() => {});
      return;
    }
    d.busy = true;
    syncDictateBtn();
    d.finishing = finishOffline(d);
    return d.finishing;
  }
  async function finishOffline(d) {
    const r = await (d.chain = d.chain.then(async () => {
      try { return await sttPush(d, true); }
      catch (e) {
        if (e.data?.needsDownload || e.status === 409) {
          cfg.modelsReady = { ...cfg.modelsReady, [d.engine]: false };
          toast(`${STT_ENGINE_INFO[d.engine].label} is not downloaded — open Settings › Voice to download it.`, { error: true, ms: 4000 });
        } else toast(`Dictation: ${e.message}`, { error: true });
        return null;
      }
    }));
    if (compDict === d) {
      compDict = null;
      syncDictateBtn();
    }
    const text = String(r?.text || d.liveText || "").trim();
    if (text) applyDictatedText(d, text, { final: true });
    d.closed = true;
  }
  function toggleDictate() { if (compDict) stopComposeDictate(); else startComposeDictate(); }
  if (dictateBtn) {
    dictateBtn.addEventListener("mousedown", (e) => { e.preventDefault(); });
    dictateBtn.onclick = (e) => {
      e.preventDefault();
      toggleDictate();
    };
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && compDict) {
      e.preventDefault();
      stopComposeDictate({ cancel: true });
    }
  });

  // ==== Buttons, page exit and the public calls ====
  chatMicBtn.onclick = (e) => { e.preventDefault(); if (voiceBarOpen({ state, held, handsFree })) close(); else toggle(); };
  closeBtn.onclick = (e) => { e.stopPropagation(); close(); };
  gearBtn.onclick = (e) => {
    e.stopPropagation();
    openSettings();
  };
  muteBtn.onclick = (e) => {
    e.stopPropagation();
    ttsMuted = !ttsMuted;
    localStorage.setItem("hmd_voice_tts_muted", ttsMuted ? "1" : "0");
    if (ttsMuted) {
      try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
      stopSpeaking();
      if (state === "speaking") setStatus("ready");
    }
    renderMute();
  };
  // Leaving / reloading the page: stop every mic track and close the audio graph for good.
  window.addEventListener("pagehide", () => {
    if (compDict) stopComposeDictate({ cancel: true });
    teardownRealtime();
    releaseMic();
    if (audioCtx && audioCtx.state !== "closed") { audioCtx.close().catch(() => {}); audioCtx = null; }
  });
  setStatus("ready");
  renderMute();
  syncDictateBtn();

  return { refresh: async () => { await refresh(); syncDictateBtn(); }, toggle, close, toggleDictate, stopDictate: stopComposeDictate, readAloud, stopReadAloud, stopSpeaking, onThreadChange, get readingId() { return readAloudId; }, getOutputLevel: () => outLevel.read(), get firstAudioMs() { return lastFirstAudioMs; }, get readingPhase() { return readAloudPhase; }, get dictating() { return Boolean(compDict); }, get state() { return state; }, get mode() { return effectiveMode(); }, get open() { return voiceBarOpen({ state, held, handsFree }); } };
}
