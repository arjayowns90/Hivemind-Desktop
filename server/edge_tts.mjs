// v1.2.34 Edge Online voice: free Microsoft Edge "Read Aloud" neural TTS, streamed over a WebSocket, zero download.
//  - Unofficial endpoint (the one Edge's Read Aloud uses). Microsoft can change it at any time, so every failure is
//    reported cleanly and the client falls back to the Windows built-in voice.
//  - Only the text being spoken is sent. No key, no account, no cookies besides a random per-connection MUID.
//  - Sec-MS-GEC v2 token: a port of rany2/edge-tts src/edge_tts/drm.py (LGPL-3.0 project, algorithm re-implemented).
//    Verified against that Python code: see tests/v1234_voice_dictation.test.mjs.
import crypto from "node:crypto";

export const EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
export const EDGE_CHROMIUM_FULL_VERSION = "143.0.3650.75";
export const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
export const EDGE_WSS_URL = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}`;
export const EDGE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
export const EDGE_DEFAULT_VOICE = "en-US-EmmaMultilingualNeural";
/** A short curated list (the full list is ~400 voices; any "xx-XX-NameNeural" id is accepted). */
export const EDGE_VOICES = Object.freeze([
  "en-US-EmmaMultilingualNeural", "en-US-AvaMultilingualNeural", "en-US-AndrewMultilingualNeural", "en-US-BrianMultilingualNeural",
  "en-US-AriaNeural", "en-US-JennyNeural", "en-US-GuyNeural", "en-GB-SoniaNeural", "en-GB-RyanNeural", "en-AU-NatashaNeural",
]);
export const EDGE_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[A-Za-z]+)?-[A-Za-z]+Neural$/;
const MAJOR = EDGE_CHROMIUM_FULL_VERSION.split(".")[0];
const EDGE_HEADERS = Object.freeze({
  Pragma: "no-cache", "Cache-Control": "no-cache", Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
  "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${MAJOR}.0.0.0 Safari/537.36 Edg/${MAJOR}.0.0.0`,
  "Accept-Language": "en-US,en;q=0.9",
});

// ------------------------------------------------------------------ Sec-MS-GEC v2 (custom SHA-256 + CS64)
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const SHA_INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const SHA_STATE = [0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2];
const SHA_SCHEDULE = [0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6, 0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564];
const SHA_ADJ = 0xc9dc06a7;
const K_BLOCK = [...K.slice(0, 14), SHA_ADJ, ...K.slice(15)];
const SIGMA0_ADJ = 0x059c0b80; const SIGMA1_ADJ = 0x000b92c0;
const CS64 = [[0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038], [0xc89c5933, 0xb328cbdf], [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c], [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb], [0x06064cf3, 0xfa51a3da], [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61], [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167]];
const CS64_FACTOR = 0x82893933; const CS64_ADJ0 = 0xf2f90b1a; const CS64_ADJ1 = 0x0b1a0000;

const u = (x) => x >>> 0;
const rotr = (x, n) => u((x >>> n) | (x << (32 - n)));
const rol16 = (x) => u((x << 16) | (x >>> 16));
const mul = (a, b) => u(Math.imul(a, b));
const sig0 = (x) => u(rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3));
const sig1 = (x) => u(rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10));

function rounds(state, w, first = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const k = first === 14 ? K_BLOCK : K;
  for (let i = first; i < 64; i++) {
    const t1 = u(h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + (g ^ (e & (f ^ g))) + k[i] + w[i]);
    const t2 = u((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) | (c & (a | b))));
    h = g; g = f; f = e; e = u(d + t1); d = c; c = b; b = a; a = u(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}
function expand(w, from = 16) {
  for (let i = from; i < 64; i++) w.push(u(sig1(w[i - 2]) + w[i - 7] + sig0(w[i - 15]) + w[i - 16]));
}
function shaInit(data7) {
  const w = new Array(14).fill(0);
  w.push(u((data7[0] << 16) | (data7[1] << 8) | data7[2]));
  w.push(data7.readUInt32BE(3));
  for (let i = 16; i < 30; i++) {
    let v = SHA_SCHEDULE[i - 16];
    if (i - 2 >= 14) v += i === 16 ? u(sig1(w[i - 2]) ^ SIGMA1_ADJ) : sig1(w[i - 2]);
    if (i - 7 >= 14) v += w[i - 7];
    if (i - 15 >= 14) v += i === 29 ? u(sig0(w[i - 15]) ^ SIGMA0_ADJ) : sig0(w[i - 15]);
    w.push(u(v));
  }
  w.push(u(sig1(w[28]) + w[23] + sig0(w[15]) + w[14] + SHA_ADJ - K[14]));
  expand(w, 31);
  const working = rounds(SHA_STATE, w, 14);
  return SHA_INITIAL.map((x, i) => u(x + working[i]));
}
function shaDigest(data) {
  const length = 57 + data.length;
  const padLen = (((55 - length) % 64) + 64) % 64;
  const lenBuf = Buffer.alloc(8); lenBuf.writeBigUInt64BE(BigInt(length * 8));
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), Buffer.alloc(padLen), lenBuf]);
  let state = shaInit(data.subarray(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const w = []; for (let j = 0; j < 16; j++) w.push(padded.readUInt32BE(off + j * 4));
    expand(w);
    const working = rounds(state, w);
    state = state.map((x, i) => u(x + working[i]));
  }
  const out = Buffer.alloc(32); state.forEach((x, i) => out.writeUInt32BE(x, i * 4));
  return out;
}
function cs64Digest(data, digest) {
  const keyA = u(digest.readUInt32LE(0) | 1); const keyB = u(digest.readUInt32LE(4) | 1);
  const factors = [mul(keyA, CS64_FACTOR), mul(keyB, CS64_FACTOR)];
  const terms = CS64.map(([coef], i) => mul(coef, factors[i % 2]));
  const offsets = CS64.map(([, off]) => off);
  let src = Buffer.concat([Buffer.from([0]), data]);
  if (src.length % 4) src = Buffer.concat([src, Buffer.alloc(4 - (src.length % 4))]);
  const words = []; for (let i = 0; i < src.length; i += 4) words.push(src.readUInt32LE(i));
  if (words.length % 2) words.push(0);
  words.forEach((word, i) => {
    let term = mul(word, i % 2 === 0 ? keyA : keyB);
    let offset = mul(rol16(word), i % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (i === 0) { term = u(term + mul(CS64_ADJ0, factors[0])); offset = u(offset + CS64_ADJ1); }
    terms.push(term); offsets.push(offset);
  });
  let swapAcc = 0; let swapLast = 0; let state = 0; let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]; const y = terms[i + 1];
    let t = rol16(u(offsets[i] + x)); let q = mul(t, 0x76f50f34);
    swapAcc = u(swapAcc + u(mul(rol16(q), 0xc3efea97) + q));
    t = rol16(u(offsets[i + 1] + y)); q = mul(t, 0x1881ce3c);
    swapLast = u(mul(rol16(q), 0x35bd1ec9) + q);
    swapAcc = u(swapAcc + swapLast);
    state = u(mul(state, keyA) + x);
    state = mul(rol16(state), 0xcf98b111); state = mul(rol16(state), 0x87085b9f);
    state = mul(rol16(state), 0x12ceb96d); state = mul(rol16(state), 0x257e1d83);
    acc = u(acc + state);
    t = u(mul(state, keyB) + y);
    t = mul(rol16(t), 0xa27416f5); t = mul(rol16(t), 0xd38396ff);
    state = mul(rol16(mul(rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = u(acc + state);
  }
  return [u(swapLast ^ state), u(swapAcc ^ acc)];
}

/** Sec-MS-GEC v2 token "<16 hex>-<64 hex>" for a unix timestamp (seconds). Rounded down to 5-minute windows. */
export function secMsGecV2(unixSeconds = Date.now() / 1000) {
  let ticks = Number(unixSeconds) + 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e9 / 100;
  const data = Buffer.from(`${BigInt(Math.round(ticks))}${EDGE_TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = shaDigest(data);
  const [c0, c1] = cs64Digest(data, digest);
  const cs = Buffer.alloc(8); cs.writeUInt32LE(c0, 0); cs.writeUInt32LE(c1, 4);
  return `${cs.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}

// ------------------------------------------------------------------ synthesis
const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const pct = (n) => { const v = Math.max(-50, Math.min(100, Math.round(Number(n) || 0))); return `${v >= 0 ? "+" : ""}${v}%`; };

/** SSML for one utterance. rate is a percentage offset (-50..+100). */
export function edgeSsml(text, { voice = EDGE_DEFAULT_VOICE, rate = 0 } = {}) {
  const v = EDGE_VOICE_RE.test(voice) ? voice : EDGE_DEFAULT_VOICE;
  const lang = v.split("-").slice(0, 2).join("-");
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'><voice name='${v}'><prosody pitch='+0Hz' rate='${pct(rate)}' volume='+0%'>${xmlEscape(text)}</prosody></voice></speak>`;
}

/** Edge's JS-style Date string, e.g. "Mon Dec 15 2026 10:00:00 GMT+0000 (Coordinated Universal Time)". */
const edgeDate = (d = new Date()) => {
  const [wd, day, mon, yr, time] = d.toUTCString().replace(",", "").split(" "); // "Mon 15 Dec 2026 10:00:00 GMT"
  return `${wd} ${mon} ${day} ${yr} ${time} GMT+0000 (Coordinated Universal Time)`;
};

/** Pull the audio payload out of one binary WebSocket frame (2-byte header length, headers, then audio). */
export function edgeAudioPayload(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 2) return null;
  const hl = b.readUInt16BE(0);
  if (2 + hl > b.length) return null;
  const head = b.subarray(2, 2 + hl).toString("utf8");
  if (!/Path:audio\r?\n/.test(head) && !/Path:audio$/.test(head)) return null;
  return b.subarray(2 + hl);
}

/** Parse the "Key:Value" header block of one Edge frame (text frames: before the blank line; binary: the 2-byte prefixed head). */
export function edgeFrameHeaders(head) {
  const out = {};
  for (const line of String(head || "").split(/\r?\n/)) {
    if (!line) break;
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}
/** Headers of one binary frame (null when the frame is malformed). */
function binaryFrameHeaders(b) {
  if (b.length < 2) return null;
  const hl = b.readUInt16BE(0);
  if (2 + hl > b.length) return null;
  return edgeFrameHeaders(b.subarray(2, 2 + hl).toString("utf8"));
}

// v2.4.3 (AUD-09): bounded per-attempt timers. The SINGLE retry budget lives in server/voice.mjs (never here, never in
// the browser), so one premature close costs at most one fresh connection.
export const EDGE_IDLE_TIMEOUT_MS = 6_000;
export const EDGE_ATTEMPT_TIMEOUT_MS = 12_000;

/** A cancelled request (client went away / Stop): never treated as truncation, never retried. */
export function edgeAbortError() { return Object.assign(new Error("Edge voice request was cancelled"), { name: "AbortError", aborted: true }); }
const transientError = (message, extra = {}) => Object.assign(new Error(message), { transient: true, ...extra });

/**
 * Synthesize one utterance to MP3 with Edge Online TTS (ONE attempt on ONE WebSocket).
 *  wsFactory(url, { headers }) -> a WHATWG-style WebSocket (tests inject a fake one).
 *  signal: AbortSignal - aborting closes the socket at once and rejects with { aborted: true }.
 * Resolves { audio: Buffer, mime: "audio/mpeg", metrics: { handshakeMs, firstByteMs, totalMs, attempts } } ONLY after a
 * `Path:turn.end` text frame for THIS request id with non-empty audio. A close / error before that rejects with
 * { truncated: true, transient: true } (a half-sentence is never returned as success); idle / total timeouts reject with
 * { timeout: true, transient: true }. Metrics carry timings only - the spoken text is never logged.
 */
export function edgeSynthesize(text, { voice = EDGE_DEFAULT_VOICE, rate = 0, timeoutMs, totalMs = timeoutMs ?? EDGE_ATTEMPT_TIMEOUT_MS, idleMs = EDGE_IDLE_TIMEOUT_MS, signal = null, now = () => Date.now(), wsFactory = defaultWsFactory } = {}) {
  const clean = String(text || "").trim();
  if (!clean) return Promise.reject(new Error("nothing to speak"));
  if (signal?.aborted) return Promise.reject(edgeAbortError());
  return new Promise((resolve, reject) => {
    const t0 = now();
    const requestId = crypto.randomUUID().replace(/-/g, "");
    const url = `${EDGE_WSS_URL}&ConnectionId=${requestId}&Sec-MS-GEC=${secMsGecV2(t0 / 1000)}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}`;
    const chunks = []; let audioBytes = 0;
    let sawTurnEnd = false; let done = false;
    let handshakeMs = null; let firstByteMs = null;
    let idleTimer = null; let totalTimer = null;
    let frames = Promise.resolve(); // every frame / close / error is handled IN ARRIVAL ORDER (Blob frames decode async)
    let ws = null;
    const onAbort = () => finish(edgeAbortError());
    const finish = (err) => {
      if (done) return; done = true;
      clearTimeout(idleTimer); clearTimeout(totalTimer);
      try { signal?.removeEventListener?.("abort", onAbort); } catch { /* ignore */ }
      if (ws) { ws.onopen = null; ws.onmessage = null; ws.onerror = null; ws.onclose = null; try { ws.close(); } catch { /* ignore */ } }
      if (err) { reject(err); return; }
      resolve({ audio: Buffer.concat(chunks, audioBytes), mime: "audio/mpeg", metrics: { handshakeMs, firstByteMs, totalMs: now() - t0, attempts: 1 } });
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(transientError("Edge voice stalled (no data)", { timeout: true })), idleMs);
      idleTimer.unref?.();
    };
    totalTimer = setTimeout(() => finish(transientError("Edge voice timed out", { timeout: true })), totalMs);
    totalTimer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    try { ws = wsFactory(url, { headers: { ...EDGE_HEADERS, Cookie: `muid=${crypto.randomBytes(16).toString("hex").toUpperCase()};` } }); } catch (e) { finish(new Error(`Edge voice unavailable: ${e.message}`)); return; }
    if (done) { try { ws.close(); } catch { /* ignore */ } return; }
    armIdle();
    try { ws.binaryType = "arraybuffer"; } catch { /* ignore */ }
    const ours = (headers) => !headers["x-requestid"] || headers["x-requestid"].toLowerCase() === requestId;
    const handleText = (d) => {
      const headers = edgeFrameHeaders(d);
      if (!ours(headers)) return; // a frame of another turn: ignore
      if (String(headers.path || "").toLowerCase() !== "turn.end") return;
      if (!audioBytes) { finish(transientError("Edge voice returned no audio", { truncated: true, emptyTurn: true })); return; }
      sawTurnEnd = true;
      finish(null);
    };
    const handleBinary = (buf) => {
      const headers = binaryFrameHeaders(buf);
      if (!headers || !ours(headers)) return;
      const audio = edgeAudioPayload(buf);
      if (!audio || !audio.length) return;
      if (firstByteMs == null) firstByteMs = now() - t0;
      chunks.push(Buffer.from(audio)); audioBytes += audio.length;
    };
    const enqueue = (fn) => { frames = frames.then(() => (done ? null : fn())).catch((e) => finish(transientError(`Edge voice frame error: ${e?.message || e}`, { truncated: true }))); };
    ws.onopen = () => {
      if (done) return;
      handshakeMs = now() - t0;
      armIdle();
      const ts = edgeDate();
      try {
        ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${EDGE_OUTPUT_FORMAT}"}}}}\r\n`);
        ws.send(`X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${edgeSsml(clean, { voice, rate })}`);
      } catch (e) { finish(transientError(`Edge voice send failed: ${e?.message || e}`, { truncated: true })); }
    };
    ws.onmessage = (ev) => {
      if (done) return;
      armIdle();
      const d = ev?.data;
      if (typeof d === "string") { enqueue(() => handleText(d)); return; }
      if (d && typeof d.arrayBuffer === "function" && !(d instanceof ArrayBuffer) && !Buffer.isBuffer(d)) {
        const pending = d.arrayBuffer(); // Blob frame: start decoding now, consume in order
        enqueue(async () => handleBinary(Buffer.from(await pending)));
        return;
      }
      if (d == null) return;
      enqueue(() => handleBinary(Buffer.isBuffer(d) ? d : ArrayBuffer.isView(d) ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : Buffer.from(d)));
    };
    // A close / error is judged AFTER every earlier frame was handled: only a seen turn.end counts as complete.
    ws.onerror = () => enqueue(() => { if (!sawTurnEnd) finish(transientError("Edge voice connection failed (offline, or Microsoft changed the endpoint)", { truncated: audioBytes > 0 })); });
    ws.onclose = () => enqueue(() => { if (!sawTurnEnd) finish(transientError(audioBytes ? "Edge voice connection closed mid-sentence (truncated audio)" : "Edge voice connection closed before any audio", { truncated: true })); });
  });
}

function defaultWsFactory(url, { headers }) {
  // Node 22+ ships a WHATWG WebSocket (undici) that accepts a non-standard { headers } init.
  if (typeof globalThis.WebSocket !== "function") throw new Error("this Node build has no WebSocket");
  return new globalThis.WebSocket(url, { headers });
}
