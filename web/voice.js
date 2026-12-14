// Voice agent controller (v1.2.1): Discord-style inline Voice Bar that flips the chat box in place (mic button inside the
// composer, top-bar mic, or hold Space while the composer is empty) with a live dotted audio-wave, status + elapsed timer,
// mute, voice settings and × to return to text input. There is no permanent voice footer any more.
//  - OpenAI Realtime mode (WebRTC): POST /api/voice/session mints an ephemeral secret server-side (the real key never
//    reaches the browser), then RTCPeerConnection + the "oai-events" data channel. Mic audio is only sent while
//    push-to-talk is held (or while hands-free is toggled on, with an auto-mute silence timer). Function calls from GPT
//    Voice are executed by POST /api/voice/tool and answered with function_call_output so GPT Voice speaks the result.
//  - Free local fallback: SpeechRecognition / webkitSpeechRecognition on push-to-talk -> send_to_queen -> the Queen's
//    reply is read back with speechSynthesis (mute toggle on the voice bar).
import { api, $, toast } from "./api.js";
import { createLocalErrorPolicy } from "./voice_errors.js";

export const VOICE_STATUS = Object.freeze({
  ready: "Ready", listening: "Listening...", thinking: "Thinking...", speaking: "Speaking", muted: "Auto-Muted",
  needsKey: "Needs API Key -> Using Local Fallback", connecting: "Connecting...", unsupported: "Voice unavailable",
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

export function createVoice({ getState = () => ({}), isBlocked = () => false, openSettings = () => {}, onActivity = () => {} } = {}) {
  const bar = $("#voiceBar"); const box = $("#composerBox"); const textEl = $("#voiceText"); const stateEl = $("#voiceState"); const timerEl = $("#voiceTimer");
  const waveEl = bar.querySelector(".vb-wave");
  const micBtn = $("#btnVoice"); const chatMicBtn = $("#btnChatVoice"); const muteBtn = $("#voiceMute"); const gearBtn = $("#voiceGear"); const closeBtn = $("#voiceClose");
  waveEl.innerHTML = Array.from({ length: BARS }, (_, i) => `<i style="--i:${i}"></i>`).join("");
  const bars = [...waveEl.children];

  let cfg = { mode: "realtime", realtimeModel: "gpt-realtime-mini", autoMuteSec: 20, pushToTalkKey: "Space", pushToTalk: true, hasOpenAiKey: false };
  let state = "ready"; let held = false; let heldAt = 0; let handsFree = false;
  let ttsMuted = localStorage.getItem("hmd_voice_tts_muted") === "1";
  let stream = null; let audioCtx = null; let analyser = null; let sourceNode = null; let raf = 0; let lastLoud = 0; let idleTimer = 0;
  let pc = null; let dc = null; let micTrack = null; let remoteAudio = null; let connecting = null; let pendingCalls = 0; let audioOut = false;
  let rtApi = "beta"; let realtimeFailedAt = 0;
  let rec = null; let transcript = ""; let localBusy = false;
  const localErrors = createLocalErrorPolicy(); // stops hands-free on fatal / 3 consecutive transient errors
  let barOpenAt = 0; let barTimer = 0;

  // ------------------------------------------------------------ status + labels
  const modeLabel = () => (cfg.mode === "local" ? "Local Voice" : "GPT Voice");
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
      barOpenAt = performance.now(); timerEl.textContent = voiceClock(0);
      barTimer = setInterval(() => { timerEl.textContent = voiceClock(performance.now() - barOpenAt); }, 500);
    } else if (!open && barOpenAt) { barOpenAt = 0; clearInterval(barTimer); barTimer = 0; }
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
    try { cfg = { ...cfg, ...(await api("/api/voice/status")) }; } catch { /* server offline: keep defaults */ }
    if (`${cfg.mode}|${cfg.hasOpenAiKey}|${cfg.realtimeModel}` !== before) realtimeFailedAt = 0; // new key / model: retry GPT Voice
    if (state === "ready" || state === "needsKey") setStatus("ready");
    renderMute();
  }

  // ------------------------------------------------------------ mic level meter + auto-mute
  async function getMic() {
    if (stream && stream.getAudioTracks().some((t) => t.readyState === "live")) return stream;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone access is not available here");
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    return stream;
  }
  function drawBars(levels) {
    bars.forEach((b, i) => { b.style.transform = `scaleY(${levels ? Math.max(0.12, Math.min(1, levels[i])) : 0.12})`; });
  }
  /**
   * Fully release the microphone: stop EVERY MediaStream track (so Windows turns the mic indicator off), drop the
   * stream, disconnect the analyser graph and suspend the (single, reused) AudioContext.
   */
  function releaseMic() {
    clearTimeout(idleTimer); idleTimer = 0;
    stopMeter();
    if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } }
    stream = null; micTrack = null;
    if (audioCtx && audioCtx.state === "running") audioCtx.suspend().catch(() => {});
  }
  /** After MIC_IDLE_RELEASE_MS without listening, close GPT Voice and release the mic. */
  function scheduleIdleRelease() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (state === "listening" || held || handsFree || connecting || pendingCalls || audioOut) { scheduleIdleRelease(); return; }
      teardownRealtime(); releaseMic();
    }, MIC_IDLE_RELEASE_MS);
  }
  function startMeter(s) {
    stopMeter();
    if (!s) return;
    try {
      audioCtx = audioCtx && audioCtx.state !== "closed" ? audioCtx : new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      analyser = audioCtx.createAnalyser(); analyser.fftSize = 512;
      sourceNode = audioCtx.createMediaStreamSource(s);
      sourceNode.connect(analyser);
    } catch { analyser = null; sourceNode = null; return; }
    const buf = new Uint8Array(analyser.fftSize);
    lastLoud = performance.now();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      analyser.getByteTimeDomainData(buf);
      let sum = 0; for (const v of buf) { const x = (v - 128) / 128; sum += x * x; }
      const rms = Math.sqrt(sum / buf.length);
      if (rms > 0.03) lastLoud = performance.now();
      const step = Math.floor(buf.length / BARS);
      drawBars(bars.map((_, i) => { let p = 0; for (let k = i * step; k < (i + 1) * step; k++) p = Math.max(p, Math.abs(buf[k] - 128) / 128); return p * 2.4 + rms; }));
      if (handsFree && performance.now() - lastLoud > (cfg.autoMuteSec || 20) * 1000) autoMute();
    };
    raf = requestAnimationFrame(loop);
  }
  function stopMeter() {
    cancelAnimationFrame(raf); raf = 0; drawBars(null);
    try { sourceNode?.disconnect(); } catch { /* ignore */ }
    try { analyser?.disconnect(); } catch { /* ignore */ }
    sourceNode = null; analyser = null;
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

  // ------------------------------------------------------------ OpenAI Realtime (WebRTC)
  const sendEvent = (ev) => { if (dc?.readyState === "open") dc.send(JSON.stringify(ev)); };
  /** session.update for turn detection in the shape the minted session expects (GA vs legacy beta). */
  const setTurnDetection = (td) => sendEvent(rtApi === "ga"
    ? { type: "session.update", session: { type: "realtime", audio: { input: { turn_detection: td } } } }
    : { type: "session.update", session: { turn_detection: td } });
  function teardownRealtime() {
    try { dc?.close(); } catch { /* ignore */ }
    try { pc?.getSenders().forEach((sn) => { try { sn.track?.stop(); } catch { /* ignore */ } }); } catch { /* ignore */ }
    try { pc?.close(); } catch { /* ignore */ }
    if (remoteAudio) { try { remoteAudio.srcObject = null; } catch { /* ignore */ } }
    pc = null; dc = null; pendingCalls = 0; audioOut = false;
  }
  /** GPT Voice failed: release everything and switch to Free Local Voice (retried after REALTIME_RETRY_MS). */
  function fallbackToLocal(reason) {
    teardownRealtime(); releaseMic();
    realtimeFailedAt = performance.now();
    toast(`GPT Voice unavailable (${reason}) - using Free Local Voice`, { error: true, ms: 4200 });
  }
  async function connectRealtime() {
    if (pc && dc?.readyState === "open" && pc.connectionState !== "failed" && pc.connectionState !== "closed") return;
    if (connecting) return connecting;
    connecting = (async () => {
      teardownRealtime();
      const sess = await api("/api/voice/session", {});
      const eph = sess?.client_secret?.value;
      if (!eph) throw new Error("No ephemeral voice session was returned");
      rtApi = sess.api === "ga" ? "ga" : "beta";
      const s = await getMic();
      micTrack = s.getAudioTracks()[0]; micTrack.enabled = false;
      pc = new RTCPeerConnection();
      if (!remoteAudio) { remoteAudio = document.createElement("audio"); remoteAudio.autoplay = true; }
      pc.ontrack = (e) => { remoteAudio.srcObject = e.streams[0]; };
      pc.addTrack(micTrack, s);
      pc.onconnectionstatechange = () => {
        const cs = pc?.connectionState;
        if (cs === "failed") { const wasLive = held || handsFree; fallbackToLocal("connection failed"); setStatus("ready"); if (wasLive) startLocal(); }
        else if (cs === "closed") { teardownRealtime(); if (state !== "ready") setStatus("ready"); }
      };
      dc = pc.createDataChannel("oai-events");
      dc.onmessage = (e) => { let ev = null; try { ev = JSON.parse(e.data); } catch { return; } onRealtimeEvent(ev); };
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
        dc.onopen = () => { clearTimeout(t); resolve(); };
      });
    })().catch((e) => { teardownRealtime(); releaseMic(); throw e; }).finally(() => { connecting = null; });
    return connecting;
  }

  async function onRealtimeEvent(ev) {
    switch (ev.type) {
      case "output_audio_buffer.started": case "response.audio.delta": case "response.output_audio.delta":
        audioOut = true; if (state !== "listening") setStatus("speaking"); break;
      case "output_audio_buffer.stopped": case "output_audio_buffer.cleared":
        audioOut = false; if (state === "speaking" && !pendingCalls) setStatus(handsFree ? "listening" : "ready"); break;
      case "response.done":
        if (!audioOut && !pendingCalls && state !== "listening") setStatus(handsFree ? "listening" : "ready"); break;
      case "response.audio_transcript.done": case "response.output_audio_transcript.done":
        if (ev.transcript) textEl.textContent = ev.transcript.slice(0, 160); break;
      case "response.function_call_arguments.done": {
        pendingCalls++; setStatus("thinking", `Running ${ev.name}…`);
        let output;
        try { const r = await api("/api/voice/tool", { name: ev.name, arguments: ev.arguments, wait: true }); output = r.result || "Done."; }
        catch (e) { output = `That did not work: ${e.message}`; }
        sendEvent({ type: "conversation.item.create", item: { type: "function_call_output", call_id: ev.call_id, output } });
        pendingCalls = Math.max(0, pendingCalls - 1);
        if (!pendingCalls) sendEvent({ type: "response.create" });
        onActivity();
        break;
      }
      case "error": {
        const code = ev.error?.code || "";
        if (!/commit_empty|buffer_too_small|response_cancel_not_active/.test(code)) toast(`GPT Voice: ${ev.error?.message || "error"}`, { error: true });
        if (state === "thinking" && !pendingCalls) setStatus("ready");
        break;
      }
      default: break;
    }
  }

  // ------------------------------------------------------------ free local fallback
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  function startLocal() {
    if (!SR) { toast("Speech recognition is not available in this browser", { error: true }); setStatus("ready"); return; }
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    transcript = "";
    rec = new SR();
    rec.lang = navigator.language || "en-US"; rec.interimResults = true; rec.continuous = handsFree;
    rec.onresult = (e) => {
      let interim = "";
      localErrors.onResult();
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) { if (handsFree) submitLocal(t.trim()); else transcript += t; } else interim += t;
      }
      textEl.textContent = (transcript + interim).trim().slice(-160) || "Listening…";
      lastLoud = performance.now();
    };
    rec.onerror = (e) => {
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
    rec.onend = () => {
      const r = rec; rec = null;
      if (handsFree && r) { try { startLocal(); } catch { /* ignore */ } return; }
      const text = transcript.trim(); transcript = "";
      if (text) submitLocal(text); else if (state === "listening") setStatus("ready");
    };
    try { rec.start(); } catch (e) { toast(`Local voice: ${e.message}`, { error: true }); setStatus("ready"); return; }
    setStatus("listening", "Listening…");
    getMic().then((s) => { if (state === "listening" && rec) startMeter(s); else if (!pc) releaseMic(); }).catch(() => { /* meter is optional */ });
  }
  function stopLocal(silent = false) {
    stopMeter();
    releaseMic(); // the meter's getUserMedia stream is released too (SpeechRecognition owns its own capture)
    if (!rec) return;
    if (silent) { transcript = ""; const r = rec; rec = null; try { r.abort(); } catch { /* ignore */ } return; }
    try { rec.stop(); } catch { /* ignore */ }
  }
  async function submitLocal(text) {
    if (!text || localBusy) return;
    localBusy = true;
    setStatus("thinking", text.slice(0, 160));
    try {
      const r = await api("/api/voice/tool", { name: "send_to_queen", arguments: { instruction: text }, wait: true });
      onActivity();
      speak(r.result || "Done.");
    } catch (e) { toast(e.message, { error: true }); setStatus("ready"); }
    finally { localBusy = false; }
  }
  function speak(text) {
    if (ttsMuted || !window.speechSynthesis || !window.SpeechSynthesisUtterance) { setStatus(handsFree ? "listening" : "ready", text.slice(0, 160)); return; }
    const u = new SpeechSynthesisUtterance(text);
    u.onend = () => { if (state === "speaking") setStatus(handsFree ? "listening" : "ready"); };
    u.onerror = u.onend;
    setStatus("speaking", text.split("\n")[0].slice(0, 160));
    window.speechSynthesis.speak(u);
  }

  // ------------------------------------------------------------ push-to-talk / toggle
  async function begin() {
    if (cfg.mode === "realtime" && !cfg.hasOpenAiKey) {
      setStatus("needsKey", "Add an OpenAI key in Settings › Voice for GPT Voice"); await new Promise((r) => setTimeout(r, 900));
      if (!held && !handsFree) { setStatus("ready"); return; } // closed (×) or released during the notice
    }
    if (effectiveMode() === "local") { startLocal(); return; }
    setStatus("connecting", "Connecting to GPT Voice…");
    try { await connectRealtime(); } catch (e) {
      if (/No OpenAI API key/i.test(e.message)) { cfg.hasOpenAiKey = false; setStatus("needsKey"); if (held || handsFree) startLocal(); return; }
      // Any other GPT Voice failure (session mint, SDP exchange, WebRTC, data channel): fall back to Free Local Voice.
      fallbackToLocal(e.message || "connect failed"); setStatus("ready");
      if (held || handsFree) startLocal();
      return;
    }
    if (!held && !handsFree) { setStatus("ready"); return; } // released while connecting: nothing to send
    if (audioOut) { sendEvent({ type: "response.cancel" }); sendEvent({ type: "output_audio_buffer.clear" }); }
    sendEvent({ type: "input_audio_buffer.clear" });
    if (handsFree) setTurnDetection({ type: "server_vad", silence_duration_ms: 600 });
    if (!micTrack || micTrack.readyState !== "live") { fallbackToLocal("microphone unavailable"); setStatus("ready"); if (held || handsFree) startLocal(); return; }
    clearTimeout(idleTimer);
    micTrack.enabled = true;
    setStatus("listening", handsFree ? "Listening (hands-free)…" : "Listening… release to send");
    startMeter(stream);
  }
  function end() {
    if (effectiveMode() === "local") { stopLocal(); return; }
    if (!micTrack?.enabled) { if (state === "connecting") setStatus("ready"); return; }
    micTrack.enabled = false; stopMeter();
    if (Date.now() - heldAt < MIN_HOLD_MS) { sendEvent({ type: "input_audio_buffer.clear" }); setStatus("ready"); return; }
    sendEvent({ type: "input_audio_buffer.commit" });
    sendEvent({ type: "response.create" });
    setStatus("thinking");
    scheduleIdleRelease();
  }
  /** × on the voice bar: stop listening / speaking and return to the text chat box. */
  function close() {
    if (handsFree) toggle();
    else if (held) { held = false; end(); }
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    if (audioOut || state === "speaking") { sendEvent({ type: "response.cancel" }); sendEvent({ type: "output_audio_buffer.clear" }); audioOut = false; }
    if (state !== "ready") setStatus("ready"); else syncBar();
    try { document.getElementById("composer")?.focus(); } catch { /* ignore */ }
  }
  function toggle() {
    if (handsFree) {
      handsFree = false;
      if (effectiveMode() === "realtime") { if (micTrack) micTrack.enabled = false; stopMeter(); setTurnDetection(null); setStatus("ready"); scheduleIdleRelease(); }
      else { stopLocal(true); setStatus("ready"); }
      return;
    }
    handsFree = true; heldAt = Date.now();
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
    held = true; heldAt = Date.now();
    syncBar();
    begin();
  });
  window.addEventListener("keyup", (e) => {
    if (e.code !== (cfg.pushToTalkKey || "Space") || !held) return;
    e.preventDefault();
    held = false; end(); syncBar();
  });
  window.addEventListener("blur", () => { if (held) { held = false; end(); } });

  chatMicBtn.onclick = (e) => { e.preventDefault(); if (voiceBarOpen({ state, held, handsFree })) close(); else toggle(); };
  closeBtn.onclick = (e) => { e.stopPropagation(); close(); };
  gearBtn.onclick = (e) => { e.stopPropagation(); openSettings(); };
  muteBtn.onclick = (e) => {
    e.stopPropagation(); ttsMuted = !ttsMuted; localStorage.setItem("hmd_voice_tts_muted", ttsMuted ? "1" : "0");
    if (ttsMuted) { try { window.speechSynthesis?.cancel(); } catch { /* ignore */ } if (state === "speaking") setStatus("ready"); }
    renderMute();
  };
  // Leaving / reloading the page: stop every mic track and close the audio graph for good.
  window.addEventListener("pagehide", () => {
    teardownRealtime(); releaseMic();
    if (audioCtx && audioCtx.state !== "closed") { audioCtx.close().catch(() => {}); audioCtx = null; }
  });
  setStatus("ready"); renderMute();

  return { refresh, toggle, close, get state() { return state; }, get mode() { return effectiveMode(); }, get open() { return voiceBarOpen({ state, held, handsFree }); } };
}
