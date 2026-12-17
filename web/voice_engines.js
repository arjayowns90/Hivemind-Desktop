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

/** Split a whole reply into speakable sentences (the unfinished tail counts as the last sentence). */
export function splitSentences(text) {
  const { sentences, rest } = takeSentences(text);
  if (rest.trim()) sentences.push(...hardWrap(rest.trim()));
  // Merge tiny fragments ("OK." "Yes.") into the next sentence so playback does not stutter.
  const out = [];
  for (const s of sentences) {
    if (out.length && out[out.length - 1].length < 12 && out[out.length - 1].length + s.length < MAX_SENTENCE) out[out.length - 1] += ` ${s}`;
    else out.push(s);
  }
  return out;
}

/**
 * Sentence-by-sentence streaming playback.
 *  synth(sentence) -> Promise<clip>   (e.g. fetch /api/voice/tts -> blob URL)
 *  play(clip) -> Promise<void>        (resolves when that clip finished playing)
 *  prefetch: how many sentences are synthesized ahead of the one playing (default 1).
 *  onFirstAudio(): fired when sentence 1 starts playing. onError(err, sentence) -> "retry" | "skip" | "stop" (default "stop").
 *  onDone(): all queued sentences played (after end()).
 * push(text) adds text (whole replies or streamed pieces), end() flushes the tail, cancel() stops at once.
 */
export function createSentenceStreamer({ synth, play, prefetch = 1, onFirstAudio = () => {}, onSentence = () => {}, onError = () => "stop", onDone = () => {}, dispose = () => {} } = {}) {
  let buffer = ""; let ended = false; let cancelled = false; let started = false; let finished = false;
  const queue = []; // { text, clip: Promise|null }
  let playing = false;

  const fill = () => {
    let ahead = 0;
    for (const item of queue) {
      if (ahead > prefetch) break;
      if (!item.clip) { item.clip = Promise.resolve().then(() => synth(item.text)); item.clip.catch(() => {}); }
      ahead++;
    }
  };
  const finish = () => { if (finished) return; finished = true; try { onDone(); } catch { /* ignore */ } };
  // "retry" means the caller switched to a fallback engine: drop every clip prefetched with the failed engine so the
  // queued sentences are synthesized again with the new one (a stale clip would fail again and stop the reply).
  const resynthQueued = () => { for (const item of queue) { if (item.clip) { item.clip.then(dispose, () => {}); item.clip = null; } } };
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
          queue.shift();
          if (verdict === "skip" || verdict === "retry") continue;
          cancel(); return;
        }
        if (cancelled) { dispose(clip); break; }
        queue.shift();
        fill();
        if (!started) { started = true; try { onFirstAudio(); } catch { /* ignore */ } }
        try { onSentence(item.text); } catch { /* ignore */ }
        try { await play(clip); } catch (e) {
          if (cancelled) break;
          const verdict = onError(e, item.text);
          // A clip that synthesized fine but could not PLAY (e.g. blocked audio source): the same "retry" contract as a
          // synthesis error - put the sentence back and speak it with the fallback engine instead of ending the reply.
          if (verdict === "retry" && !item.retried) { item.retried = true; item.clip = null; queue.unshift(item); resynthQueued(); continue; }
          if (verdict !== "skip" && verdict !== "retry") { cancel(); return; }
        } finally { dispose(clip); }
      }
    } finally { playing = false; }
    if (!cancelled && ended && !queue.length) finish();
  }
  function enqueue(list) { for (const t of list) queue.push({ text: t, clip: null }); fill(); pump(); }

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
    for (const item of queue.splice(0)) item.clip?.then(dispose, () => {});
    finish();
  }
  /** Speak a complete reply: chunk it into sentences and start the pipeline. */
  function speakAll(text) { enqueue(splitSentences(text)); end(); }
  return { push, end, cancel, speakAll, get cancelled() { return cancelled; }, get started() { return started; }, get pending() { return queue.length + (playing ? 1 : 0); } };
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
