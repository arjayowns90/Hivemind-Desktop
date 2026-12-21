// v2.4 Wave C3: live voice OUTPUT level for the AI Head lip-sync (AUD-05 compliant).
//
// This module never creates a second audio source: it only TAPS audio that already plays.
//  - GPT Voice: the remote WebRTC MediaStream (already playing through its own <audio> element) feeds
//    createMediaStreamSource -> AnalyserNode, and the analyser is NOT connected to the speakers (no double audio).
//  - OpenAI TTS / Edge Online / Kokoro / Piper: the <audio> element that plays each sentence is routed
//    createMediaElementSource -> AnalyserNode -> destination (the same single source, just measured on its way out).
//  - Windows Built-in (speechSynthesis) exposes zero samples in Chromium / WebView2, so each `onboundary` word event
//    fires a short speech envelope (fast attack, smooth decay) instead of a flat constant.
// The pure helpers (rmsLevel, smoothLevel, boundaryEnvelope) have no DOM and are unit-tested in Node.

/** Normalized RMS (0..1) of an AnalyserNode getByteTimeDomainData() buffer (128 = silence). */
export function rmsLevel(buf) {
  const n = buf?.length || 0;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) { const x = (buf[i] - 128) / 128; sum += x * x; }
  const rms = Math.sqrt(sum / n);
  // speech RMS rarely passes ~0.35; a gentle gain + soft knee maps normal speech into 0.3..0.95
  const v = rms < 0.008 ? 0 : 1 - Math.exp(-rms * 6.5);
  return Math.max(0, Math.min(1, v));
}

export const LEVEL_ATTACK_RATE = 28; // per second: mouth opens fast on a syllable
export const LEVEL_RELEASE_RATE = 9; // per second: and closes smoothly in pauses (decays to 0 when silent)

/** Frame-rate independent attack / release smoothing toward `target` over `dtSec`. */
export function smoothLevel(prev, target, dtSec, { attack = LEVEL_ATTACK_RATE, release = LEVEL_RELEASE_RATE } = {}) {
  const p = Number.isFinite(prev) ? prev : 0;
  const t = Number.isFinite(target) ? Math.max(0, Math.min(1, target)) : 0;
  const dt = Math.max(0, Math.min(0.25, Number(dtSec) || 0));
  const rate = t > p ? attack : release;
  const next = p + (t - p) * (1 - Math.exp(-rate * dt));
  return next < 0.002 ? 0 : Math.min(1, next);
}

export const IDLE_SUSPEND_MS = 6000;
export const BOUNDARY_ATTACK_MS = 45;
export const BOUNDARY_DECAY_MS = 210;
export const BOUNDARY_HOLD_MS = 900; // past this a word envelope is fully gone

/** Speech envelope `msSince` a word boundary: 0 -> peak in ~45 ms, then a smooth exponential decay (0 after 900 ms). */
export function boundaryEnvelope(msSince, peak = 0.82) {
  const ms = Number(msSince);
  if (!Number.isFinite(ms) || ms < 0 || ms >= BOUNDARY_HOLD_MS) return 0;
  const p = Math.max(0, Math.min(1, Number(peak) || 0));
  if (ms < BOUNDARY_ATTACK_MS) return p * (ms / BOUNDARY_ATTACK_MS);
  return p * Math.exp(-(ms - BOUNDARY_ATTACK_MS) / BOUNDARY_DECAY_MS);
}

/** Word-length-weighted envelope peak (short words close sooner, long words a touch wider). */
export function boundaryPeak(charLength) {
  const n = Number(charLength);
  if (!Number.isFinite(n) || n <= 0) return 0.7;
  return Math.max(0.45, Math.min(0.92, 0.5 + n * 0.05));
}

/**
 * Output level meter. `makeContext` returns a Web Audio context (injected for tests). read() returns the smoothed live
 * level 0..1 and decays to exactly 0 once every tap is released and the last word envelope has faded.
 */
export function createOutputLevelMeter({ makeContext = () => new (globalThis.AudioContext || globalThis.webkitAudioContext)(), now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now()), gestureTarget = globalThis } = {}) {
  let ctx = null;
  const taps = new Set();
  let level = 0; let lastRead = 0;
  let wordAt = -Infinity; let wordPeak = 0;
  let idleTimer = 0;
  // v2.4.3 (AUD-06): an in-flight ctx.suspend() is awaited by prepare() so a new sentence never routes into a context
  // that is still suspending (silent mid-sentence)
  let suspendPromise = null;
  // v2.4.3 (AUD-06): negative no-gesture verdict. When prepare() could not resume (no user gesture, e.g. Auto-Read
  // Aloud) it is cached until the next pointer / key gesture or the context reports "running", so every later sentence
  // skips the bounded wait instead of stalling ~400 ms each.
  let noGestureVerdict = false;
  let preparing = null;
  const clearNoGesture = () => { noGestureVerdict = false; };
  try {
    gestureTarget?.addEventListener?.("pointerdown", clearNoGesture, { capture: true, passive: true });
    gestureTarget?.addEventListener?.("keydown", clearNoGesture, { capture: true, passive: true });
  } catch { /* ignore */ }

  function context() {
    if (!ctx || ctx.state === "closed") {
      ctx = makeContext();
      try { ctx.onstatechange = () => { if (ctx?.state === "running") noGestureVerdict = false; }; } catch { /* ignore */ }
    }
    if (ctx.state === "suspended" && !suspendPromise) { try { ctx.resume?.().catch?.(() => {}); } catch { /* ignore */ } }
    return ctx;
  }
  /** Idle a few seconds with no taps -> suspend the context (back-to-back sentences reuse the running context). */
  function scheduleIdleSuspend() {
    if (taps.size || !ctx || ctx.state !== "running") return false;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (taps.size || !ctx || ctx.state !== "running") return;
      let p = null;
      try { p = Promise.resolve(ctx.suspend?.()).catch(() => {}); } catch { p = null; }
      if (!p) return;
      const mine = p.then(() => { if (suspendPromise === mine) suspendPromise = null; });
      suspendPromise = mine;
    }, IDLE_SUSPEND_MS);
    idleTimer?.unref?.();
    return true;
  }
  function addTap(source, analyser, routed) {
    const tap = { source, analyser, routed, buf: new Uint8Array(analyser.fftSize || 512) };
    clearTimeout(idleTimer); // a new sentence / stream: never suspend under it
    taps.add(tap);
    return () => {
      if (!taps.delete(tap)) return;
      try { source.disconnect(); } catch { /* ignore */ }
      try { analyser.disconnect(); } catch { /* ignore */ } // the sentence ended (routed) or the stream went away
      scheduleIdleSuspend();
    };
  }
  function makeAnalyser(c) {
    const a = c.createAnalyser();
    a.fftSize = 512;
    a.smoothingTimeConstant = 0.2;
    return a;
  }
  return {
    /**
     * Resume the shared context before a sentence plays (bounded, never throws) so tapElement() can route it. Cancels a
     * pending idle suspend and AWAITS one already in flight first; concurrent calls share one attempt; a cached
     * no-gesture verdict answers false at once (the sentence plays untapped, never delayed).
     */
    prepare(timeoutMs = 400) {
      clearTimeout(idleTimer);
      if (preparing) return preparing;
      const run = (async () => {
        try {
          if (suspendPromise) await suspendPromise;
          const c = context();
          clearTimeout(idleTimer);
          if (c.state === "running") { noGestureVerdict = false; return true; }
          if (noGestureVerdict) return false;
          await Promise.race([Promise.resolve(c.resume?.()).catch(() => {}), new Promise((r) => setTimeout(r, timeoutMs))]);
          if (c.state === "running") return true;
          noGestureVerdict = true; // no user gesture yet: stop waiting on every sentence
          return false;
        } catch { return false; }
      })();
      preparing = run;
      run.then(() => { if (preparing === run) preparing = null; }, () => { if (preparing === run) preparing = null; });
      return run;
    },
    /** True while the shared context runs (a routed <audio> is audible only then). */
    isRunning() { return Boolean(ctx && ctx.state === "running" && !suspendPromise); },
    get noGesture() { return noGestureVerdict; },
    /** Measure a MediaStream that already plays elsewhere (GPT Voice remote track). Analyser only: never to speakers. */
    tapStream(stream) {
      if (!stream) return () => {};
      try {
        const c = context();
        const src = c.createMediaStreamSource(stream);
        const an = makeAnalyser(c);
        src.connect(an);
        return addTap(src, an, false);
      } catch { return () => {}; }
    },
    /**
     * Route an <audio> element through an analyser on its way to the speakers (one source, measured). Returns null when
     * the context cannot run, so the caller plays the element untapped instead of risking silence.
     */
    tapElement(el) {
      if (!el) return null;
      let c; let an;
      try {
        c = context();
        if (c.state !== "running") return null;
        if (suspendPromise) return null; // suspending: never route into it
        an = makeAnalyser(c); // v2.4.3: build the analyser BEFORE the element is captured (nothing to undo if it throws)
      } catch { return null; }
      let src;
      try { src = c.createMediaElementSource(el); } catch { return null; } // not captured: the element plays untapped
      // From here the element is captured by the context: it is audible ONLY through it. Transactional: any failure
      // wires the source straight to the speakers, and if even that fails the caller recreates an untapped <audio>.
      try {
        src.connect(an);
        an.connect(c.destination);
        return addTap(src, an, true);
      } catch {
        try { an.disconnect(); } catch { /* ignore */ }
        try { src.disconnect(); } catch { /* ignore */ }
        try {
          src.connect(c.destination);
          const off = () => { try { src.disconnect(); } catch { /* ignore */ } };
          off.direct = true;
          return off;
        } catch {
          const broken = () => {};
          broken.broken = true; // captured but silent: the caller must play a fresh, untapped <audio> instead
          return broken;
        }
      }
    },
    /** Windows speechSynthesis word boundary: start a short speech envelope. */
    pulseWord(charLength = 0) { wordAt = now(); wordPeak = boundaryPeak(charLength); },
    /** Live smoothed level 0..1. */
    read() {
      const t = now();
      const dt = lastRead ? (t - lastRead) / 1000 : 1 / 60;
      lastRead = t;
      let target = boundaryEnvelope(t - wordAt, wordPeak);
      for (const tap of taps) {
        try { tap.analyser.getByteTimeDomainData(tap.buf); target = Math.max(target, rmsLevel(tap.buf)); } catch { /* ignore */ }
      }
      level = smoothLevel(level, target, dt);
      return level;
    },
    get tapCount() { return taps.size; },
    /**
     * Stop / cancel: drop the sentence <audio> taps and the word envelope (a live GPT Voice stream tap stays). v2.4.2
     * (M12): with no tap left, the idle AudioContext suspend is scheduled too (the next prepare() / tap clears it).
     */
    reset() {
      for (const tap of [...taps]) if (tap.routed) { taps.delete(tap); try { tap.source.disconnect(); } catch { /* ignore */ } try { tap.analyser.disconnect(); } catch { /* ignore */ } }
      wordAt = -Infinity;
      scheduleIdleSuspend();
    },
  };
}
