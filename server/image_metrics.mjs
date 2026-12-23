// v2.6.0 pure-Node PNG and WAV analyzers for Honey Climb and the Studio (node:zlib only, zero dependencies).
// They return raw deterministic diagnostics. There is deliberately no "match percentage" anywhere: a single friendly
// number would look like a quality score, which none of these signals is.
import crypto from "node:crypto";
import zlib from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const PNG_MAX_PIXELS = 64 * 1024 * 1024;
/** Mean absolute channel difference (0..1) below which two same-size images count as the same picture. */
export const NEAR_EXACT_PIXEL_DIFF = 0.005;

export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ------------------------------------------------------------------------------------------------ PNG

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const pngError = (why) => new Error(`invalid or unsupported PNG: ${why}`);

/** Decode a non-interlaced 8-bit RGB / RGBA PNG -> { width, height, channels, data }. Throws a clean Error otherwise. */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) throw pngError("not a buffer");
  const buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw pngError("bad signature");
  let width = 0; let height = 0; let channels = 0; let ended = false;
  const idat = [];
  for (let p = 8; p < buf.length && !ended;) {
    if (p + 12 > buf.length) throw pngError("truncated chunk");
    const len = buf.readUInt32BE(p);
    const end = p + 12 + len;
    if (end > buf.length) throw pngError("truncated chunk");
    const type = buf.toString("latin1", p + 4, p + 8);
    const body = buf.subarray(p + 8, p + 8 + len);
    if (crc32(buf.subarray(p + 4, p + 8 + len)) !== buf.readUInt32BE(end - 4)) throw pngError(`bad checksum in ${type}`);
    if (type === "IHDR") {
      if (len !== 13 || channels) throw pngError("bad header");
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      if (!width || !height || width * height > PNG_MAX_PIXELS) throw pngError(`unusable size ${width}x${height}`);
      if (body[8] !== 8) throw pngError(`${body[8]}-bit samples (only 8-bit is supported)`);
      channels = { 2: 3, 6: 4 }[body[9]] || 0;
      if (!channels) throw pngError(`color type ${body[9]} (only RGB and RGBA are supported)`);
      if (body[10] !== 0 || body[11] !== 0) throw pngError("unknown compression or filter method");
      if (body[12] !== 0) throw pngError("interlaced images are not supported");
    } else if (!channels) throw pngError("the header chunk is missing");
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") ended = true;
    p = end;
  }
  if (!channels) throw pngError("the header chunk is missing");
  if (!ended) throw pngError("truncated file");
  if (!idat.length) throw pngError("no image data");
  const stride = width * channels;
  const expected = (stride + 1) * height;
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 }); } catch (e) { throw pngError(`image data does not decompress (${e.code || e.message})`); }
  if (raw.length !== expected) throw pngError("image data has the wrong length");
  return { width, height, channels, data: unfilter(raw, stride, height, channels) };
}

function unfilter(raw, stride, height, bpp) {
  const out = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    if (filter > 4) throw pngError(`unknown scanline filter ${filter}`);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = y ? out[dst + i - stride] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const c = y && i >= bpp ? out[dst + i - stride - bpp] : 0;
        const est = a + b - c;
        const pa = Math.abs(est - a); const pb = Math.abs(est - b); const pc = Math.abs(est - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + i] = (raw[src + i] + pred) & 0xff;
    }
  }
  return out;
}

/** Mean absolute difference (0..1) over RGB (alpha-weighted) and alpha of two same-size images. */
export function pixelDifference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return 1;
  const n = a.width * a.height;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const pa = i * a.channels; const pb = i * b.channels;
    const aa = a.channels === 4 ? a.data[pa + 3] : 255;
    const ab = b.channels === 4 ? b.data[pb + 3] : 255;
    for (let c = 0; c < 3; c++) sum += Math.abs(a.data[pa + c] * aa - b.data[pb + c] * ab) / 255;
    sum += Math.abs(aa - ab);
  }
  return sum / (n * 4 * 255);
}

/** Per-pixel luminance (0..255, transparent = black) of a decoded image. */
export function luminance({ width, height, channels, data }) {
  const out = new Float32Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += channels) {
    const l = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
    out[i] = channels === 4 ? (l * data[p + 3]) / 255 : l;
  }
  return out;
}

export function meanAndDeviation(values) {
  let sum = 0; let sq = 0;
  for (const v of values) { sum += v; sq += v * v; }
  const mean = values.length ? sum / values.length : 0;
  return { mean, deviation: Math.sqrt(Math.max(0, (values.length ? sq / values.length : 0) - mean * mean)) };
}

/** Half the L1 distance of the normalized 32-bin RGB histograms, averaged over channels: 0 = same colors, 1 = disjoint. */
function histogramDistance(a, b) {
  const hist = (img) => {
    const h = new Float64Array(96);
    const n = img.width * img.height;
    for (let i = 0, p = 0; i < n; i++, p += img.channels) {
      const alpha = img.channels === 4 ? img.data[p + 3] / 255 : 1;
      for (let c = 0; c < 3; c++) h[c * 32 + ((img.data[p + c] * alpha) >> 3)] += 1 / n;
    }
    return h;
  };
  const ha = hist(a); const hb = hist(b);
  let d = 0;
  for (let i = 0; i < 96; i++) d += Math.abs(ha[i] - hb[i]);
  return Math.min(1, d / 6);
}

function sobel(l, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = l[i - w + 1] + 2 * l[i + 1] + l[i + w + 1] - l[i - w - 1] - 2 * l[i - 1] - l[i + w - 1];
      const gy = l[i + w - 1] + 2 * l[i + w] + l[i + w + 1] - l[i - w - 1] - 2 * l[i - w] - l[i - w + 1];
      out[i] = Math.hypot(gx, gy);
    }
  }
  return out;
}

/** Pearson correlation clamped to 0..1. Two flat maps agree (1), one flat map against a detailed one does not (0). */
function correlation(a, b) {
  const ma = meanAndDeviation(a); const mb = meanAndDeviation(b);
  const flatA = ma.deviation < 1e-3; const flatB = mb.deviation < 1e-3;
  if (flatA || flatB) return flatA && flatB ? 1 : 0;
  let cov = 0;
  for (let i = 0; i < a.length; i++) cov += (a[i] - ma.mean) * (b[i] - mb.mean);
  return Math.max(0, Math.min(1, cov / a.length / (ma.deviation * mb.deviation)));
}

/** Mean SSIM over non-overlapping 8x8 luminance blocks, clamped to 0..1. */
function blockStructure(a, b, w, h) {
  const C1 = (0.01 * 255) ** 2; const C2 = (0.03 * 255) ** 2;
  let total = 0; let blocks = 0;
  for (let by = 0; by < h; by += 8) {
    for (let bx = 0; bx < w; bx += 8) {
      let n = 0; let sa = 0; let sb = 0; let saa = 0; let sbb = 0; let sab = 0;
      for (let y = by; y < Math.min(by + 8, h); y++) {
        for (let x = bx; x < Math.min(bx + 8, w); x++) {
          const va = a[y * w + x]; const vb = b[y * w + x];
          n++; sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb;
        }
      }
      const ma = sa / n; const mb = sb / n;
      const va = saa / n - ma * ma; const vb = sbb / n - mb * mb; const cov = sab / n - ma * mb;
      total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      blocks++;
    }
  }
  return Math.max(0, Math.min(1, total / blocks));
}

/**
 * Raw deterministic diagnostics of a candidate against a reference:
 *   { sameSize, blockStructure (0..1, 1 = same structure), colorDelta, lumaDelta, edgeDelta (0..1, 0 = same),
 *     pixelDiff, identicalToPrev, warnings }
 * identicalToPrev compares with opts.prevBuf (the previous render), or with refBuf when no previous render is given.
 * mode "ui" warns about small layout shifts that are normal between two renders of a "scene".
 */
export function comparePngBuffers(refBuf, candBuf, { mode = "scene", prevBuf = null } = {}) {
  if (mode !== "scene" && mode !== "ui") throw new TypeError(`unknown compare mode: ${String(mode).slice(0, 40)}`);
  const ref = decodePng(refBuf);
  const cand = decodePng(candBuf);
  const prev = prevBuf ? decodePng(prevBuf) : ref;
  const warnings = [];
  const identicalToPrev = pixelDifference(prev, cand) === 0;
  const lc = luminance(cand);
  if (meanAndDeviation(lc).deviation < 0.5) warnings.push("blank_frame");
  if (identicalToPrev) warnings.push("identical_to_previous");
  const size = { reference: { width: ref.width, height: ref.height }, candidate: { width: cand.width, height: cand.height } };
  if (ref.width !== cand.width || ref.height !== cand.height) {
    warnings.unshift("size_mismatch");
    return { sameSize: false, ...size, blockStructure: null, colorDelta: null, lumaDelta: null, edgeDelta: null, pixelDiff: null, identicalToPrev, warnings };
  }
  const { width: w, height: h } = ref;
  const lr = luminance(ref);
  let luma = 0;
  for (let i = 0; i < lr.length; i++) luma += Math.abs(lr[i] - lc[i]);
  const edgeDelta = 1 - correlation(sobel(lr, w, h), sobel(lc, w, h));
  if (edgeDelta > (mode === "ui" ? 0.1 : 0.5)) warnings.push("edges_differ");
  return {
    sameSize: true, ...size,
    blockStructure: blockStructure(lr, lc, w, h),
    colorDelta: histogramDistance(ref, cand),
    lumaDelta: luma / lr.length / 255,
    edgeDelta,
    pixelDiff: pixelDifference(ref, cand),
    identicalToPrev, warnings,
  };
}

/**
 * Anti-cheat: which newly added images are just the reference again? `added` = [{ path, buffer }].
 * -> [{ path, kind: "same_file" | "near_exact_pixels" }]. A file that is not a decodable PNG is compared by hash only.
 */
export function findReferenceCopies(refBuf, added = []) {
  const refHash = sha256(refBuf);
  let ref = null;
  try { ref = decodePng(refBuf); } catch { ref = null; }
  const hits = [];
  for (const { path, buffer } of added) {
    if (!buffer) continue;
    if (sha256(buffer) === refHash) { hits.push({ path, kind: "same_file" }); continue; }
    if (!ref) continue;
    let img = null;
    try { img = decodePng(buffer); } catch { continue; }
    if (pixelDifference(ref, img) < NEAR_EXACT_PIXEL_DIFF) hits.push({ path, kind: "near_exact_pixels" });
  }
  return hits;
}

// ------------------------------------------------------------------------------------------------ WAV

const DB_FLOOR = -120;
export const SILENCE_RMS_DB = -55;
export const CLIPPING_PEAK_DB = -0.1;
const CLIP_LEVEL = 0.999;
/** Band edges in Hz: low < 250 <= mid < 4000 <= high. */
export const BAND_EDGES_HZ = Object.freeze([250, 4000]);
const FFT_SIZE = 2048;
const FFT_WINDOWS = 64;
const toDb = (v) => (v > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(v)) : DB_FLOOR);
const wavError = (why) => new Error(`invalid or unsupported WAV: ${why}`);

export const isWavBuffer = (b) => Buffer.isBuffer(b) && b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE";

/** Parse a 16 / 24 / 32-bit PCM or 32 / 64-bit float WAV -> { sampleRate, channels, bits, frames, read(frame, channel), truncated }. */
export function parseWav(buffer) {
  if (!isWavBuffer(buffer)) throw wavError("not a RIFF/WAVE file");
  let fmt = null; let data = null; let truncated = false;
  for (let p = 12; p + 8 <= buffer.length && !data;) {
    const id = buffer.toString("latin1", p, p + 4);
    const len = buffer.readUInt32LE(p + 4);
    const start = p + 8;
    if (id === "fmt ") {
      if (len < 16 || start + len > buffer.length) throw wavError("bad format chunk");
      let tag = buffer.readUInt16LE(start);
      if (tag === 0xfffe) { if (len < 26) throw wavError("bad extensible format chunk"); tag = buffer.readUInt16LE(start + 24); }
      fmt = { tag, channels: buffer.readUInt16LE(start + 2), sampleRate: buffer.readUInt32LE(start + 4), bits: buffer.readUInt16LE(start + 14) };
    } else if (id === "data") {
      truncated = start + len > buffer.length; // also the 0xFFFFFFFF length of streamed files
      data = buffer.subarray(start, Math.min(buffer.length, start + len));
    }
    p = start + len + (len & 1);
  }
  if (!fmt) throw wavError("the format chunk is missing");
  if (!data) throw wavError("the data chunk is missing");
  const { tag, channels, sampleRate, bits } = fmt;
  if (!channels || channels > 64 || !sampleRate) throw wavError("bad channel count or sample rate");
  const reader = tag === 1 && bits === 16 ? (o) => data.readInt16LE(o) / 0x8000
    : tag === 1 && bits === 24 ? (o) => data.readIntLE(o, 3) / 0x800000
      : tag === 1 && bits === 32 ? (o) => data.readInt32LE(o) / 0x80000000
        : tag === 3 && bits === 32 ? (o) => data.readFloatLE(o)
          : tag === 3 && bits === 64 ? (o) => data.readDoubleLE(o) : null;
  if (!reader) throw wavError(`format ${tag} with ${bits}-bit samples`);
  const bytes = bits / 8;
  return { sampleRate, channels, bits, frames: Math.floor(data.length / (bytes * channels)), truncated, read: (frame, ch) => reader((frame * channels + ch) * bytes) };
}

/** In-place radix-2 FFT. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let k = 0; k < len / 2; k++) {
      const wr = Math.cos(ang * k); const wi = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + len / 2;
        const xr = re[j] * wr - im[j] * wi; const xi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - xr; im[j] = im[i] - xi; re[i] += xr; im[i] += xi;
      }
    }
  }
}

/** Share of the spectral energy per band ({ low, mid, high } sums to 1, or all 0 for silence). Channels are summed as power. */
function bandEnergy(wav, sample) {
  const sums = [0, 0, 0];
  const windows = Math.max(1, Math.min(FFT_WINDOWS, Math.floor(wav.frames / FFT_SIZE)));
  const step = windows > 1 ? (wav.frames - FFT_SIZE) / (windows - 1) : 0;
  for (let ch = 0; ch < Math.min(2, wav.channels); ch++) {
    for (let k = 0; k < windows; k++) {
      const start = Math.floor(k * step);
      const re = new Float64Array(FFT_SIZE); const im = new Float64Array(FFT_SIZE);
      const n = Math.min(FFT_SIZE, wav.frames - start);
      let mean = 0;
      for (let i = 0; i < n; i++) { re[i] = sample(start + i, ch); mean += re[i] / n; }
      for (let i = 0; i < n; i++) re[i] = (re[i] - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, n - 1)));
      fft(re, im);
      for (let i = 1; i < FFT_SIZE / 2; i++) {
        const hz = (i * wav.sampleRate) / FFT_SIZE;
        sums[hz < BAND_EDGES_HZ[0] ? 0 : hz < BAND_EDGES_HZ[1] ? 1 : 2] += re[i] * re[i] + im[i] * im[i];
      }
    }
  }
  const total = sums[0] + sums[1] + sums[2];
  const [low, mid, high] = total > 1e-12 ? sums.map((s) => s / total) : [0, 0, 0];
  return { low, mid, high };
}

const wrongDuration = (actual, expected, tolerance) => Math.abs(actual - expected) > (tolerance ?? Math.max(0.1, expected * 0.05));

/**
 * Objective metrics of one WAV clip plus automatic tripwires ("clipping", "dead_audio", and "wrong_duration" when
 * expectedDurationSec is given). Levels are dBFS with a -120 floor.
 */
export function analyzeWavBuffer(buffer, { expectedDurationSec = null, durationToleranceSec = null } = {}) {
  const wav = parseWav(buffer);
  let nonFinite = 0;
  const sample = (f, c) => { const v = wav.read(f, c); if (Number.isFinite(v)) return v; nonFinite++; return 0; };
  let sq = 0; let peak = 0; let clippingSamples = 0;
  for (let f = 0; f < wav.frames; f++) {
    for (let c = 0; c < wav.channels; c++) {
      const v = Math.abs(sample(f, c));
      sq += v * v;
      if (v > peak) peak = v;
      if (v >= CLIP_LEVEL) clippingSamples++;
    }
  }
  const warnings = [];
  if (nonFinite) warnings.push("non_finite_samples");
  if (wav.truncated) warnings.push("truncated_data");
  const durationSec = wav.frames / wav.sampleRate;
  const rmsDb = toDb(Math.sqrt(sq / Math.max(1, wav.frames * wav.channels)));
  const peakDb = toDb(peak);
  const isSilent = rmsDb < SILENCE_RMS_DB;
  const isClipping = peakDb >= CLIPPING_PEAK_DB;
  const tripwires = [];
  if (isClipping) tripwires.push("clipping");
  if (isSilent) tripwires.push("dead_audio");
  if (Number.isFinite(expectedDurationSec) && wrongDuration(durationSec, expectedDurationSec, durationToleranceSec)) tripwires.push("wrong_duration");
  return { durationSec, sampleRate: wav.sampleRate, channels: wav.channels, bitsPerSample: wav.bits, rmsDb, peakDb, clippingSamples, isSilent, isClipping, bands: bandEnergy(wav, sample), tripwires, warnings };
}

/** Candidate minus reference. bandDelta.total is 0 for the same spectral balance and 1 for a disjoint one. */
export function compareWavBuffers(refBuf, candBuf, { durationToleranceSec = null } = {}) {
  const reference = analyzeWavBuffer(refBuf);
  const candidate = analyzeWavBuffer(candBuf, { expectedDurationSec: reference.durationSec, durationToleranceSec });
  const d = (k) => candidate.bands[k] - reference.bands[k];
  const bandDelta = { low: d("low"), mid: d("mid"), high: d("high") };
  bandDelta.total = (Math.abs(bandDelta.low) + Math.abs(bandDelta.mid) + Math.abs(bandDelta.high)) / 2;
  return {
    durationDelta: candidate.durationSec - reference.durationSec,
    loudnessDeltaDb: candidate.rmsDb - reference.rmsDb,
    bandDelta, reference, candidate, tripwires: candidate.tripwires,
  };
}
