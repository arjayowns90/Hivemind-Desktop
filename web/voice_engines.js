// v1.2.34 Voice + Dictation engines: pure helpers shared by web/voice.js, Settings and the unit tests (no DOM at import).
//  - splitSentences / createSentenceStreamer: speak a reply sentence by sentence. Sentence 1 starts playing as soon as
//    it is synthesized while sentence 2 is synthesized in the background (prefetch), instead of synthesizing the
//    whole reply first. push() also accepts text that arrives in pieces.
//  - planTts / planStt: pick the engine that will really run, with a clear inline notice when the chosen offline
//    engine is not downloaded (offline choices fall back to the offline Windows voice, never to an online service).
//  - PCM helpers for offline dictation: downsample the mic to 16 kHz and pack 16-bit little-endian base64.

export const TTS_ENGINE_INFO = Object.freeze({
  edge: { label: "Edge Online", detail: "Free Microsoft neural voices - ready now, no download (needs internet)", offline: false },
  kokoro: { label: "Kokoro", detail: "Natural offline voice (download once)", offline: true },
  piper: { label: "Piper", detail: "Lightweight, very fast offline voice (download once)", offline: true },
  windows: { label: "Windows Built-in", detail: "The voices installed in Windows (Web Speech API)", offline: true },
  gpt: { label: "GPT Voice", detail: "OpenAI Realtime speech-to-speech (your OpenAI key)", offline: false },
});
export const STT_ENGINE_INFO = Object.freeze({
  parakeet: { label: "Parakeet", detail: "Fast, accurate offline dictation (shares the Kokoro runtime)", streaming: false },
  whisper: { label: "Whisper", detail: "High-accuracy push-to-talk dictation, offline", streaming: false },
  zipformer: { label: "Zipformer", detail: "Live streaming - words appear while you speak, offline", streaming: true },
  moonshine: { label: "Moonshine", detail: "Tiny live dictation - partial words while you speak, offline", streaming: true },
  windows: { label: "Windows Built-in", detail: "WebView2 speech recognition (no download)", streaming: true },
});
export const TTS_ENGINE_IDS = Object.freeze(Object.keys(TTS_ENGINE_INFO));
export const STT_ENGINE_IDS = Object.freeze(Object.keys(STT_ENGINE_INFO));

// ------------------------------------------------------------------ sentences
const ABBREV = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|approx|No|Fig|v)\.$/i;
const MAX_SENTENCE = 280;

/** Split long text at the last comma / semicolon / space before `max` characters. */
function hardWrap(s, max = MAX_SENTENCE) {
  const out = []; let rest = s.trim();
  while (rest.length > max) {
    const win = rest.slice(0, max);
    let cut = Math.max(win.lastIndexOf(", "), win.lastIndexOf("; "), win.lastIndexOf(": "));
    if (cut < max * 0.4) cut = win.lastIndexOf(" ");
    if (cut < 1) cut = max - 1;
    out.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Pull the complete sentences out of `buffer`. Returns { sentences, rest } where rest is the unfinished tail.
 * A sentence ends at . ! ? … (plus closing quotes / brackets) followed by whitespace, or at a line break.
 * Common abbreviations ("Dr.", "e.g.") and decimals ("3.5") do not end a sentence.
 */
export function takeSentences(buffer) {
  const text = String(buffer ?? "");
  const sentences = []; let start = 0;
  const re = /([.!?…]+["'”’)\]]*)(\s+)|(\r?\n)+/g;
  let m;
  while ((m = re.exec(text))) {
    const end = m.index + (m[1] ? m[1].length : 0);
    const piece = text.slice(start, end).trim();
    if (m[1] && ABBREV.test(piece)) continue; // "Dr. Smith" - keep going
    if (piece) sentences.push(...hardWrap(piece));
    start = m.index + m[0].length;
  }
  return { sentences, rest: text.slice(start) };
}

/** v2.4.3: the first spoken chunk is kept short so speech starts sooner (split at a clause boundary 35..100 chars in). */
export const FIRST_SENTENCE_MAX = 100;
export const FIRST_CLAUSE_MIN = 35;
const CLAUSE_SEPS = [", ", "; ", ": ", " — ", " - "];
const NO_CLAUSE_CUT = /\b(?:e\.g|i\.e|vs|approx|No|Fig|Mr|Mrs|Ms|Dr|Prof|St)\.?,?$/i;

/**
 * Split ONE over-long sentence at its last natural clause boundary between `min` and `max` characters. Returns
 * [head, tail] (100% of the text kept, never mid-word, never right after an abbreviation) or null when there is none.
 */
export function splitFirstClause(sentence, { max = FIRST_SENTENCE_MAX, min = FIRST_CLAUSE_MIN } = {}) {
  const s = String(sentence ?? "");
  if (s.length <= max) return null;
  let best = -1; let bestLen = 0;
  for (const sep of CLAUSE_SEPS) {
    for (let i = s.indexOf(sep); i >= 0; i = s.indexOf(sep, i + 1)) {
      const headEnd = sep.startsWith(" ") ? i + sep.trimEnd().length : i + 1; // "x —" | "x,"
      if (headEnd < min || headEnd > max) continue;
      const head = s.slice(0, headEnd).trimEnd();
      if (NO_CLAUSE_CUT.test(head.replace(/[,;:—-]+$/, "").trimEnd() + (sep === ", " ? "," : ""))) continue;
      if (/\d$/.test(head) && /^\d/.test(s.slice(i + sep.length))) continue; // "1, 2" style lists stay readable
      if (headEnd > best) { best = headEnd; bestLen = sep.length - (headEnd - i); }
    }
  }
  if (best < 0) return null;
  const head = s.slice(0, best).trim(); const tail = s.slice(best + bestLen).trim();
  return head && tail.length >= 12 ? [head, tail] : null;
}

/**
 * Split a whole reply into speakable sentences (the unfinished tail counts as the last sentence). v2.4.3: when the
 * FIRST sentence is longer than `firstMax` (default 100) it is split at a clause boundary so the first clip is short.
 */
export function splitSentences(text, { firstMax = FIRST_SENTENCE_MAX } = {}) {
  const { sentences, rest } = takeSentences(text);
  if (rest.trim()) sentences.push(...hardWrap(rest.trim()));
  // Merge tiny fragments ("OK." "Yes.") into the next sentence so playback does not stutter.
  const out = [];
  for (const s of sentences) {
    if (out.length && out[out.length - 1].length < 12 && out[out.length - 1].length + s.length < MAX_SENTENCE) out[out.length - 1] += ` ${s}`;
    else out.push(s);
  }
  if (firstMax && out.length) {
    const cut = splitFirstClause(out[0], { max: firstMax });
    if (cut) out.splice(0, 1, ...cut);
  }
  return out;
}

/**
 * Sentence-by-sentence streaming playback.
 *  synth(sentence, signal, { fallback }) -> Promise<clip>   (e.g. fetch /api/voice/tts -> blob URL). `signal` is a
 *      per-sentence AbortSignal: cancel() / Stop and an engine switch abort every in-flight request at once, so stale
 *      HTTP requests never clog Edge or the offline worker. `fallback: true` = speak THIS sentence with the fallback engine.
 *  play(clip) -> Promise<void>        (resolves when that clip finished playing)
 *  prefetch: how many sentences are synthesized ahead of the one playing (default 1 -> 2 concurrent syntheses).
 *  onFirstAudio(): fired when sentence 1 starts playing. With `awaitPlaying: true` it fires only when the player calls
 *      markPlaying() from the real <audio> "playing" / utterance "start" event (an honest first-audio latency).
 *  onError(err, sentence) -> "retry" | "fallback" | "skip" | "stop" (default "stop"):
 *      "retry"    the caller switched engines for the REST of the reply: this sentence + every prefetched one resynthesize.
 *      "fallback" speak only THIS sentence with the fallback engine (synth(..., { fallback: true })); the rest stays.
 *  onSentence(sentence, { fallback }) fires in play order (a primary-engine success resets the caller's failure streak).
 *  onDone(): all queued sentences played (after end()).
 * push(text) adds text (whole replies or streamed pieces), end() flushes the tail, cancel() stops at once.
 */
export function createSentenceStreamer({ synth, play, prefetch = 1, awaitPlaying = false, onFirstAudio = () => {}, onSentence = () => {}, onError = () => "stop", onDone = () => {}, dispose = () => {} } = {}) {
  let buffer = ""; let ended = false; let cancelled = false; let started = false; let finished = false;
  const queue = []; // { text, clip: Promise|null, ac: AbortController|null, fellBack, retried }
  let playing = false;

  const newAbort = () => (typeof AbortController === "function" ? new AbortController() : null);
  const abortItem = (item) => { try { item.ac?.abort(); } catch { /* ignore */ } item.ac = null; };
  const startSynth = (item, opts = {}) => {
    abortItem(item);
    const ac = newAbort(); item.ac = ac;
    item.clip = Promise.resolve().then(() => synth(item.text, ac?.signal, opts));
    item.clip.catch(() => {});
  };
  const fill = () => {
    let ahead = 0;
    for (const item of queue) {
      if (ahead > prefetch) break;
      if (!item.clip) startSynth(item, { fallback: Boolean(item.fellBack) });
      ahead++;
    }
  };
  const finish = () => { if (finished) return; finished = true; try { onDone(); } catch { /* ignore */ } };
  const markStarted = () => { if (started || cancelled) return; started = true; try { onFirstAudio(); } catch { /* ignore */ } };
  // "retry" means the caller switched to a fallback engine: abort + drop every clip prefetched with the failed engine so
  // the queued sentences are synthesized again with the new one (a stale clip would fail again and stop the reply).
  const resynthQueued = () => { for (const item of queue) { if (item.clip) { abortItem(item); item.clip.then(dispose, () => {}); item.clip = null; } } };
  async function pump() {
    if (playing || cancelled) return;
    playing = true;
    try {
      while (queue.length && !cancelled) {
        fill();
        const item = queue[0];
        let clip;
        try { clip = await item.clip; } catch (e) {
          if (cancelled) break;
          const verdict = onError(e, item.text);
          // "retry": synthesize this sentence once more (the caller switched to a fallback engine first)
          if (verdict === "retry" && !item.retried) { item.retried = true; resynthQueued(); continue; }
          // "fallback": only THIS sentence goes to the fallback engine (no double retry of the same failing engine)
          if (verdict === "fallback" && !item.fellBack) { item.fellBack = true; startSynth(item, { fallback: true }); continue; }
          queue.shift();
          if (verdict === "skip" || verdict === "retry" || verdict === "fallback") continue;
          cancel(); return;
        }
        if (cancelled) { dispose(clip); break; }
        queue.shift();
        item.ac = null;
        fill();
        if (!awaitPlaying) markStarted();
        try { onSentence(item.text, { fallback: Boolean(item.fellBack) }); } catch { /* ignore */ }
        try { await play(clip); } catch (e) {
          if (cancelled) break;
          const verdict = onError(e, item.text);
          // A clip that synthesized fine but could not PLAY (e.g. blocked audio source): the same "retry" contract as a
          // synthesis error - put the sentence back and speak it with the fallback engine instead of ending the reply.
          if (verdict === "retry" && !item.retried) { item.retried = true; item.clip = null; queue.unshift(item); resynthQueued(); continue; }
          if (verdict === "fallback" && !item.fellBack) { item.fellBack = true; queue.unshift(item); startSynth(item, { fallback: true }); continue; }
          if (verdict !== "skip" && verdict !== "retry" && verdict !== "fallback") { cancel(); return; }
        } finally { dispose(clip); }
      }
    } finally { playing = false; }
    if (!cancelled && ended && !queue.length) finish();
  }
  function enqueue(list) { for (const t of list) queue.push({ text: t, clip: null, ac: null }); fill(); pump(); }

  function push(text) {
    if (cancelled || ended) return;
    buffer += String(text ?? "");
    const { sentences, rest } = takeSentences(buffer);
    buffer = rest;
    if (sentences.length) enqueue(sentences);
  }
  function end() {
    if (cancelled || ended) return;
    ended = true;
    const tail = buffer.trim(); buffer = "";
    if (tail) enqueue(hardWrap(tail));
    else if (!queue.length && !playing) finish();
  }
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    for (const item of queue.splice(0)) { abortItem(item); item.clip?.then(dispose, () => {}); }
    finish();
  }
  /** Speak a complete reply: chunk it into sentences and start the pipeline. */
  function speakAll(text) { enqueue(splitSentences(text)); end(); }
  return { push, end, cancel, speakAll, markPlaying: markStarted, get cancelled() { return cancelled; }, get started() { return started; }, get pending() { return queue.length + (playing ? 1 : 0); } };
}

/**
 * v2.4.3: per-sentence fallback policy. The server owns the Edge retry budget, so the client never retries the SAME
 * failing sentence on the same engine: one failure speaks just that sentence with the fallback engine ("fallback"); only
 * TTS_SWITCH_AFTER_FAILURES consecutive failures (or a permanent error: no key / not downloaded) switch the rest of the
 * reply ("switch"). A primary-engine sentence that plays resets the streak.
 */
export const TTS_SWITCH_AFTER_FAILURES = 2;
export const isPermanentTtsError = (e) => Boolean(e?.data?.needsDownload || e?.data?.needsKey || e?.status === 400 || e?.status === 409);
export function createTtsFailurePolicy({ switchAfter = TTS_SWITCH_AFTER_FAILURES } = {}) {
  let streak = 0;
  return {
    fail({ permanent = false } = {}) { streak++; return permanent || streak >= switchAfter ? "switch" : "fallback"; },
    ok() { streak = 0; },
    get streak() { return streak; },
  };
}
/** True when an error is a cancelled request (Stop / switch) - never a fallback, never counted as a failure. */
export const isAbortError = (e) => Boolean(e && (e.name === "AbortError" || e.aborted === true || e.status === 499));

// ------------------------------------------------------------------ Windows Built-in (speechSynthesis) robustness
/**
 * v2.4.3 (AUD-10): Chromium silently cuts long utterances and drops the first utterance spoken right after cancel(). So
 * the Windows voice speaks chunks of at most WINDOWS_CHUNK_MAX characters (clause / word boundaries), settles after a
 * cancel() before speak(), treats "interrupted" / "canceled" as success ONLY for an intentional stop (generation moved
 * on), retries once only when the utterance never started, and a progress watchdog cancels a stuck utterance and
 * advances (never replaying words already spoken, no pause()/resume() keep-alive).
 */
export const WINDOWS_CHUNK_MAX = 160;
export const WIN_CANCEL_SETTLE_MS = 80;
export const WIN_START_WATCHDOG_MS = 3000;
export const WIN_END_SLACK_MS = 4000;
/** Rough speaking time of `text` at `rate` (~13 chars / second at rate 1, never under 1.5 s). */
export const estimateSpeechMs = (text, rate = 1) => Math.round(Math.max(1500, String(text ?? "").length * 75) / Math.max(0.5, Number(rate) || 1));
/** Chunks of at most `max` chars for speechSynthesis (100% of the text, cut at clause / word boundaries). */
export function windowsSpeechChunks(text, max = WINDOWS_CHUNK_MAX) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t ? hardWrap(t, max) : [];
}

export function createWindowsSpeaker({
  getSynth = () => globalThis.speechSynthesis, getUtterance = () => globalThis.SpeechSynthesisUtterance,
  isCurrent = () => true, onStart = () => {}, onUtterance = () => {},
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t),
  startTimeoutMs = WIN_START_WATCHDOG_MS, endSlackMs = WIN_END_SLACK_MS, settleMs = WIN_CANCEL_SETTLE_MS, estimate = estimateSpeechMs,
} = {}) {
  let lastCancelAt = -Infinity;
  function cancel() { lastCancelAt = now(); try { getSynth()?.cancel(); } catch { /* ignore */ } }
  /** After a cancel(): one task tick, then micro-poll until speaking === false (bounded) before the next speak(). */
  async function settle() {
    const s = getSynth();
    if (!(now() - lastCancelAt <= settleMs) && !s?.speaking) return;
    await sleep(0);
    const t0 = now();
    while (s?.speaking && now() - t0 < settleMs) await sleep(10);
  }
  function speakOnce(text, gen) {
    return new Promise((resolve, reject) => {
      const s = getSynth(); const U = getUtterance();
      if (!s || !U) { reject(new Error("no Windows voice")); return; }
      const u = new U(text);
      let started = false; let settled = false; let timer = null;
      const done = (err, info) => { if (settled) return; settled = true; clearTimer(timer); if (err) reject(err); else resolve(info); };
      const watch = (ms, phase) => {
        clearTimer(timer);
        timer = setTimer(() => {
          if (settled) return;
          if (!isCurrent(gen)) { done(null, { stopped: true }); return; }
          settled = true; clearTimer(timer); // the cancel below fires onerror "interrupted" - already settled, ignored
          cancel();
          if (phase === "start" && !started) reject(Object.assign(new Error("Windows voice did not start"), { retryable: true, started: false, watchdog: "start" }));
          else resolve({ watchdog: phase, started }); // advance - never replay words that were already spoken
        }, ms);
      };
      u.onstart = () => {
        started = true;
        if (isCurrent(gen)) { try { onStart(u); } catch { /* ignore */ } }
        watch(estimate(text, u.rate) + endSlackMs, "end");
      };
      u.onend = () => done(null, { started: true });
      u.onerror = (e) => {
        const code = e?.error || "speech failed";
        if (code === "interrupted" || code === "canceled") {
          if (!isCurrent(gen)) { done(null, { stopped: true }); return; } // intentional Stop / switch: success
          if (started) { done(null, { interrupted: true, started: true }); return; } // advance without duplicating words
          done(Object.assign(new Error(code), { retryable: true, started: false })); return; // dropped before it began
        }
        done(Object.assign(new Error(code), { started }));
      };
      try { onUtterance(u); } catch { /* ignore */ }
      watch(startTimeoutMs, "start");
      try { s.speak(u); } catch (e) { done(e); }
    });
  }
  /** Speak `text` for generation `gen` (resolves when spoken, stopped or advanced past; rejects on a real error). */
  async function speak(text, gen) {
    for (const chunk of windowsSpeechChunks(text)) {
      if (!isCurrent(gen)) return;
      for (let attempt = 0; ; attempt++) {
        await settle();
        if (!isCurrent(gen)) return;
        let r;
        try { r = await speakOnce(chunk, gen); } catch (e) {
          if (!isCurrent(gen)) return;
          if (e?.retryable && !e.started && attempt === 0) continue; // retry once ONLY if it never started
          if (e?.watchdog) break; // still silent after the retry: advance to the next chunk
          throw e;
        }
        if (r?.stopped) return;
        break;
      }
    }
  }
  return { speak, cancel, settle, get lastCancelAt() { return lastCancelAt; } };
}

// ------------------------------------------------------------------ fallback planning
const offlineTts = (e) => e === "kokoro" || e === "piper";
const offlineStt = (e) => e === "parakeet" || e === "whisper" || e === "zipformer" || e === "moonshine";

/**
 * Which voice engine really speaks local-mode replies.
 *  engine: the Settings choice. ready: { kokoro: bool, ... } from /api/voice/status.
 *  "gpt" in local fallback (no key / GPT Voice down) speaks with Edge Online.
 * Returns { engine, notice } - notice is a short inline message when the choice could not be honoured.
 */
export function planTts(engine, { ready = {}, hasSpeechSynthesis = true } = {}) {
  const want = TTS_ENGINE_IDS.includes(engine) ? engine : "edge";
  const winOr = (notice) => (hasSpeechSynthesis ? { engine: "windows", notice } : { engine: null, notice: `${notice ? `${notice} ` : ""}No Windows voice is available either.` });
  if (want === "gpt" || want === "edge") return { engine: "edge", notice: null };
  if (offlineTts(want)) {
    if (ready[want]) return { engine: want, notice: null };
    return winOr(`${TTS_ENGINE_INFO[want].label} is not downloaded yet - using the Windows voice. Download it in Settings › Voice.`);
  }
  return winOr(null);
}

/**
 * The voice that will REALLY speak, with a plain reason when it is not the Settings choice. Single source for the
 * voice bar label and the Settings › Voice hint. GPT Voice without a saved OpenAI key keeps free Edge Online as the
 * default (never silent, never a paid call).
 * Returns { engine, label, reason, fallback, text }.
 */
export function activeVoice(engine, { hasOpenAiKey = false, realtimeDown = false, ready = {}, hasSpeechSynthesis = true } = {}) {
  const want = TTS_ENGINE_IDS.includes(engine) ? engine : "edge";
  if (want === "gpt" && hasOpenAiKey && !realtimeDown) return { engine: "gpt", label: TTS_ENGINE_INFO.gpt.label, reason: null, fallback: false, text: TTS_ENGINE_INFO.gpt.label };
  const plan = planTts(want, { ready, hasSpeechSynthesis });
  const label = !plan.engine ? "No voice" : plan.engine === "edge" && want === "gpt" ? "Edge Online (free)" : TTS_ENGINE_INFO[plan.engine].label;
  let reason = null;
  if (want === "gpt") reason = hasOpenAiKey ? "GPT Voice is unavailable right now" : "no OpenAI key saved";
  else if (plan.engine !== want) reason = offlineTts(want) && !ready[want] ? `${TTS_ENGINE_INFO[want].label} is not downloaded` : `${TTS_ENGINE_INFO[want].label} is unavailable`;
  return { engine: plan.engine, label, reason, fallback: plan.engine !== want, text: reason ? `${label} - ${reason}` : label };
}

/** Which dictation engine really listens. hasSpeechRecognition: WebView2 SpeechRecognition exists. */
export function planStt(engine, { ready = {}, hasSpeechRecognition = true } = {}) {
  const want = STT_ENGINE_IDS.includes(engine) ? engine : "windows";
  const winOr = (notice) => (hasSpeechRecognition ? { engine: "windows", notice } : { engine: null, notice: `${notice ? `${notice} ` : ""}Windows speech recognition is not available here either.` });
  if (offlineStt(want)) {
    if (ready[want]) return { engine: want, notice: null, streaming: STT_ENGINE_INFO[want].streaming };
    return { ...winOr(`${STT_ENGINE_INFO[want].label} is not downloaded yet - using Windows dictation. Download it in Settings › Voice.`), streaming: true };
  }
  return { ...winOr(null), streaming: true };
}

/** After a synthesis error with an online / offline engine, the next engine to try (or null). */
export const nextTtsFallback = (engine, { hasSpeechSynthesis = true } = {}) => (engine !== "windows" && hasSpeechSynthesis ? "windows" : null);

// ------------------------------------------------------------------ PCM helpers (offline dictation)
/** Average-downsample Float32 audio from `fromRate` to `toRate` (16 kHz). */
export function downsample(samples, fromRate, toRate = 16000) {
  if (!samples || !samples.length) return new Float32Array(0);
  if (fromRate === toRate) return Float32Array.from(samples);
  const ratio = fromRate / toRate; const n = Math.floor(samples.length / ratio); const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio); const b = Math.min(samples.length, Math.max(a + 1, Math.floor((i + 1) * ratio)));
    let s = 0; for (let k = a; k < b; k++) s += samples[k];
    out[i] = s / (b - a);
  }
  return out;
}
/** Float32 [-1, 1] -> base64 of 16-bit little-endian PCM (what POST /api/voice/stt expects). */
export function floatToPcm16Base64(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i] || 0)); const x = Math.round(v < 0 ? v * 0x8000 : v * 0x7fff);
    bytes[i * 2] = x & 0xff; bytes[i * 2 + 1] = (x >> 8) & 0xff;
  }
  let bin = ""; const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return typeof btoa === "function" ? btoa(bin) : Buffer.from(bin, "binary").toString("base64");
}
/** Root-mean-square level of a Float32 frame (silence detection for hands-free offline dictation). */
export function rms(samples) { let s = 0; for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i]; return samples.length ? Math.sqrt(s / samples.length) : 0; }

/** Human size: 103248205 -> "98 MB". */
export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(1)} GB`;
  if (v >= 1024 ** 2) return `${Math.round(v / 1024 ** 2)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}
