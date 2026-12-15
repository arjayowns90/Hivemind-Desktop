// v1.2.34 zero-dependency archive unpacker for the offline voice models: .tar, .tar.gz/.tgz and .tar.bz2.
// Why not the system tar? Windows' built-in tar.exe (bsdtar) is built WITHOUT bzip2, and every sherpa-onnx model ships
// as .tar.bz2. extractArchive() runs the decoder in a worker thread so the server never stalls while unpacking.
// Safety: entries with absolute paths, drive letters or ".." segments are refused; links and devices are skipped;
// every write stays inside destDir.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

// ------------------------------------------------------------------ bzip2 (decoder only)
const BZ_CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1; t[i] = c >>> 0; }
  return t;
})();
const MAX_GROUPS = 6; const MAX_ALPHA = 258; const MAX_CODE_LEN = 20; const MAX_SELECTORS = 18002; const GROUP_SIZE = 50;
export const MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_FILES = 4096;
export const MAX_META_BYTES = 64 * 1024;

class BitReader {
  constructor(read) { this.read = read; this.buf = Buffer.alloc(1 << 20); this.len = 0; this.pos = 0; this.cur = 0; this.left = 0; }
  more() { this.len = this.read(this.buf); this.pos = 0; return this.len > 0; }
  bit() {
    if (!this.left) { if (this.pos >= this.len && !this.more()) throw new Error("bzip2 data ends too early"); this.cur = this.buf[this.pos++]; this.left = 8; }
    return (this.cur >>> --this.left) & 1;
  }
  bits(n) { let r = 0; for (let i = 0; i < n; i++) r = r * 2 + this.bit(); return r; }
  /** Skip to the next byte boundary; true when more input bytes exist. */
  align() { this.left = 0; return this.pos < this.len || this.more(); }
  /** Make sure n bytes are buffered at pos (only used between streams, byte aligned). */
  peekBytes(n) {
    if (this.len - this.pos < n) {
      const rest = Buffer.from(this.buf.subarray(this.pos, this.len));
      const nb = Buffer.alloc(Math.max(1 << 20, n)); rest.copy(nb); let len = rest.length;
      while (len < n) { const got = this.read(nb.subarray(len)); if (!got) break; len += got; }
      this.buf = nb; this.len = len; this.pos = 0;
    }
    return this.buf.subarray(this.pos, Math.min(this.len, this.pos + n));
  }
}

/**
 * Decompress a bzip2 source. read(buf) -> bytes read (0 = end). emit(chunk) gets decompressed bytes in order.
 * Verifies every block CRC and the stream CRC. Handles concatenated streams (pbzip2).
 */
export function bunzip2(read, emit, { maxOutputBytes = MAX_EXTRACTED_BYTES } = {}) {
  const br = new BitReader(read);
  const out = Buffer.alloc(1 << 16); let op = 0; let totalOut = 0;
  const flush = () => {
    if (op) {
      totalOut += op;
      if (totalOut > maxOutputBytes) throw new Error("bzip2 stream exceeds maximum decompressed size");
      emit(Buffer.from(out.subarray(0, op))); op = 0;
    }
  };
  let streams = 0;
  for (;;) {
    const head = br.peekBytes(4);
    if (head.length < 4 || head[0] !== 0x42 || head[1] !== 0x5a || head[2] !== 0x68 || head[3] < 0x31 || head[3] > 0x39) {
      if (!streams) throw new Error("not a bzip2 file");
      break; // trailing bytes after the last stream are ignored (like bzip2 itself)
    }
    br.pos += 4;
    const blockMax = (head[3] - 0x30) * 100000;
    const tt = new Uint32Array(blockMax);
    let combined = 0;
    for (;;) {
      const m1 = br.bits(24); const m2 = br.bits(24);
      if (m1 === 0x177245 && m2 === 0x385090) {
        const want = br.bits(32) >>> 0;
        if (want !== combined >>> 0) throw new Error("bzip2 stream CRC mismatch");
        break;
      }
      if (m1 !== 0x314159 || m2 !== 0x265359) throw new Error("bad bzip2 block header");
      const blockCrc = br.bits(32) >>> 0;
      if (br.bit()) throw new Error("randomised bzip2 blocks are not supported");
      const origPtr = br.bits(24);
      // symbol map
      const used = br.bits(16); const seqToUnseq = new Uint8Array(256); let nInUse = 0;
      for (let i = 0; i < 16; i++) if (used & (0x8000 >> i)) { const u = br.bits(16); for (let j = 0; j < 16; j++) if (u & (0x8000 >> j)) seqToUnseq[nInUse++] = i * 16 + j; }
      if (!nInUse) throw new Error("bad bzip2 symbol map");
      const alphaSize = nInUse + 2;
      const nGroups = br.bits(3); if (nGroups < 2 || nGroups > MAX_GROUPS) throw new Error("bad bzip2 group count");
      const nSelectors = br.bits(15); if (nSelectors < 1) throw new Error("bad bzip2 selector count");
      const mtfGroups = [0, 1, 2, 3, 4, 5].slice(0, nGroups); const selectors = new Uint8Array(Math.min(nSelectors, MAX_SELECTORS));
      for (let i = 0; i < nSelectors; i++) {
        let j = 0; while (br.bit()) { if (++j >= nGroups) throw new Error("bad bzip2 selector"); }
        const v = mtfGroups[j]; for (let k = j; k > 0; k--) mtfGroups[k] = mtfGroups[k - 1]; mtfGroups[0] = v;
        if (i < MAX_SELECTORS) selectors[i] = v;
      }
      // Huffman tables
      const tables = [];
      for (let t = 0; t < nGroups; t++) {
        const len = new Uint8Array(alphaSize); let cur = br.bits(5);
        for (let i = 0; i < alphaSize; i++) {
          for (;;) { if (cur < 1 || cur > MAX_CODE_LEN) throw new Error("bad bzip2 code length"); if (!br.bit()) break; cur += br.bit() ? -1 : 1; }
          len[i] = cur;
        }
        let minLen = 32; let maxLen = 0; for (const l of len) { if (l > maxLen) maxLen = l; if (l < minLen) minLen = l; }
        const perm = new Int32Array(MAX_ALPHA); const base = new Int32Array(MAX_CODE_LEN + 2); const limit = new Int32Array(MAX_CODE_LEN + 2).fill(-1);
        let pp = 0; for (let i = minLen; i <= maxLen; i++) for (let j = 0; j < alphaSize; j++) if (len[j] === i) perm[pp++] = j;
        for (let i = 0; i < alphaSize; i++) base[len[i] + 1]++;
        for (let i = 1; i < base.length; i++) base[i] += base[i - 1];
        let vec = 0;
        for (let i = minLen; i <= maxLen; i++) { vec += base[i + 1] - base[i]; limit[i] = vec - 1; vec <<= 1; }
        for (let i = minLen + 1; i <= maxLen; i++) base[i] = ((limit[i - 1] + 1) << 1) - base[i];
        tables.push({ minLen, maxLen, perm, base, limit });
      }
      // MTF + RLE2 decode into tt (low 8 bits = byte)
      const mtf = new Uint8Array(256); for (let i = 0; i < 256; i++) mtf[i] = i;
      const counts = new Uint32Array(256);
      const EOB = nInUse + 1;
      let nblock = 0; let groupIdx = -1; let groupLeft = 0; let tab = null; let runPos = 0; let runLen = 0;
      for (;;) {
        if (!groupLeft) { if (++groupIdx >= selectors.length) throw new Error("bzip2 selectors exhausted"); groupLeft = GROUP_SIZE; tab = tables[selectors[groupIdx]]; }
        groupLeft--;
        let n = tab.minLen; let v = br.bits(n);
        while (v > tab.limit[n]) { if (++n > tab.maxLen) throw new Error("bad bzip2 Huffman code"); v = (v << 1) | br.bit(); }
        const sym = tab.perm[v - tab.base[n]];
        if (sym <= 1) { if (!runPos) { runPos = 1; runLen = 0; } runLen += runPos << sym; runPos <<= 1; if (runLen > blockMax) throw new Error("bzip2 run too long"); continue; }
        if (runPos) {
          runPos = 0;
          const uc = seqToUnseq[mtf[0]];
          if (nblock + runLen > blockMax) throw new Error("bzip2 block too large");
          counts[uc] += runLen; tt.fill(uc, nblock, nblock + runLen); nblock += runLen;
        }
        if (sym === EOB) break;
        const idx = sym - 1; const val = mtf[idx];
        mtf.copyWithin(1, 0, idx); mtf[0] = val;
        const uc = seqToUnseq[val];
        if (nblock >= blockMax) throw new Error("bzip2 block too large");
        counts[uc]++; tt[nblock++] = uc;
      }
      if (origPtr >= nblock) throw new Error("bad bzip2 origin pointer");
      // inverse BWT
      let sum = 0; for (let i = 0; i < 256; i++) { const c = counts[i]; counts[i] = sum; sum += c; }
      for (let i = 0; i < nblock; i++) { const uc = tt[i] & 0xff; tt[counts[uc]++] |= i << 8; }
      let pos = tt[origPtr] >>> 8;
      // RLE1 decode + CRC
      let crc = 0xffffffff; let last = -1; let rl = 0;
      const put = (b) => { out[op++] = b; crc = ((crc << 8) ^ BZ_CRC[((crc >>> 24) ^ b) & 0xff]) >>> 0; if (op === out.length) flush(); };
      for (let i = 0; i < nblock; i++) {
        const e = tt[pos]; const ch = e & 0xff; pos = e >>> 8;
        if (rl === 4) { for (let k = 0; k < ch; k++) put(last); rl = 0; continue; }
        if (ch !== last) { last = ch; rl = 1; } else rl++;
        put(ch);
      }
      crc = (~crc) >>> 0;
      if (crc !== blockCrc) throw new Error("bzip2 block CRC mismatch (corrupt download)");
      combined = (((combined << 1) | (combined >>> 31)) ^ crc) >>> 0;
    }
    streams++;
    flush();
    if (!br.align()) break;
  }
  flush();
}

// ------------------------------------------------------------------ tar
const octal = (b) => {
  if (b[0] & 0x80) { let v = 0; for (let i = 1; i < b.length; i++) v = v * 256 + b[i]; return v; } // GNU base-256
  const s = b.toString("ascii").replace(/\0.*$/s, "").trim();
  return s ? parseInt(s, 8) : 0;
};
const cstr = (b) => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString("utf8"); };

/** Safe relative path inside destDir for an archive entry name, or null (skip). Throws on traversal or ADS colons. */
export function safeEntryPath(destDir, name) {
  const clean = String(name || "").replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (!clean || clean === ".") return null;
  if (clean.startsWith("/") || clean.includes(":") || clean.split("/").some((p) => p === "..")) throw new Error(`unsafe path in archive: ${clean.slice(0, 80)}`);
  const full = path.resolve(destDir, clean);
  const rel = path.relative(path.resolve(destDir), full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`unsafe path in archive: ${clean.slice(0, 80)}`);
  return full;
}

/** Streaming tar writer: feed(chunk) bytes in order, end() when done. Returns { files, dirs, skipped, bytes }. */
export function createTarSink(destDir, { maxBytes = MAX_EXTRACTED_BYTES, maxFiles = MAX_FILES, maxMetaBytes = MAX_META_BYTES } = {}) {
  const stats = { files: 0, dirs: 0, skipped: 0, bytes: 0 };
  let head = Buffer.alloc(0); let fd = null; let left = 0; let pad = 0; let ended = false; let zeroBlocks = 0;
  let longName = null; let paxPath = null; let meta = null; let metaBuf = []; let metaBytes = 0;
  fs.mkdirSync(destDir, { recursive: true });
  const closeFile = () => { if (fd != null) { fs.closeSync(fd); fd = null; } };
  function onHeader(h) {
    if (h.every((x) => x === 0)) { if (++zeroBlocks >= 2) ended = true; return; }
    zeroBlocks = 0;
    const size = octal(h.subarray(124, 136)); const type = String.fromCharCode(h[156] || 0x30);
    if (!Number.isFinite(size) || size < 0) throw new Error("invalid archive entry size");
    const magic = h.subarray(257, 263).toString("ascii");
    let name = cstr(h.subarray(0, 100));
    if (magic.startsWith("ustar")) { const prefix = cstr(h.subarray(345, 500)); if (prefix) name = `${prefix}/${name}`; }
    if (type === "L" || type === "x" || type === "g") {
      if (size > maxMetaBytes) throw new Error("archive metadata entry is too large");
      meta = type; metaBuf = []; metaBytes = 0; left = size; pad = (512 - (size % 512)) % 512; return;
    }
    if (longName) { name = longName; longName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    left = size; pad = (512 - (size % 512)) % 512;
    if (type === "5") {
      if (stats.dirs + stats.files >= maxFiles) throw new Error("archive contains too many files");
      const p = safeEntryPath(destDir, name);
      if (p) { fs.mkdirSync(p, { recursive: true }); stats.dirs++; }
      return;
    }
    if (type === "0" || type === "\0" || type === "7") {
      if (stats.files >= maxFiles) throw new Error("archive contains too many files");
      if (stats.bytes + size > maxBytes) throw new Error("archive exceeds maximum extracted size");
      const p = safeEntryPath(destDir, name);
      if (!p) { stats.skipped++; return; }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fd = fs.openSync(p, "w"); stats.files++;
      if (!left) closeFile();
      return;
    }
    stats.skipped++; // symlinks, hard links, devices: never created
  }
  function onMetaDone() {
    const txt = Buffer.concat(metaBuf).toString("utf8");
    if (meta === "L") longName = txt.replace(/\0.*$/s, "");
    else if (meta === "x") { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(txt); if (m) paxPath = m[1]; }
    meta = null; metaBuf = []; metaBytes = 0;
  }
  function feed(chunk) {
    let b = chunk; let i = 0;
    while (i < b.length && !ended) {
      if (left > 0) {
        const n = Math.min(left, b.length - i); const part = b.subarray(i, i + n);
        if (meta) {
          metaBytes += n;
          if (metaBytes > maxMetaBytes) throw new Error("archive metadata entry is too large");
          metaBuf.push(Buffer.from(part));
        } else if (fd != null) {
          if (stats.bytes + n > maxBytes) { closeFile(); throw new Error("archive exceeds maximum extracted size"); }
          fs.writeSync(fd, part); stats.bytes += n;
        }
        left -= n; i += n;
        if (!left) { if (meta) onMetaDone(); else closeFile(); }
        continue;
      }
      if (pad > 0) { const n = Math.min(pad, b.length - i); pad -= n; i += n; continue; }
      const need = 512 - head.length; const n = Math.min(need, b.length - i);
      head = Buffer.concat([head, b.subarray(i, i + n)]); i += n;
      if (head.length === 512) { const h = head; head = Buffer.alloc(0); onHeader(h); }
    }
  }
  function end() { closeFile(); if (left > 0 && !ended) throw new Error("archive ends in the middle of a file"); return stats; }
  return { feed, end };
}

/** Synchronous extraction (call from a worker thread). Detects gzip / bzip2 / plain tar by magic bytes. */
export function extractArchiveSync(archive, destDir, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_EXTRACTED_BYTES;
  const fdIn = fs.openSync(archive, "r");
  try {
    const sig = Buffer.alloc(3); fs.readSync(fdIn, sig, 0, 3, 0);
    const sink = createTarSink(destDir, opts);
    let pos = 0;
    const read = (buf) => { const n = fs.readSync(fdIn, buf, 0, buf.length, pos); pos += n; return n; };
    if (sig[0] === 0x42 && sig[1] === 0x5a && sig[2] === 0x68) bunzip2(read, (c) => sink.feed(c), { maxOutputBytes: maxBytes });
    else if (sig[0] === 0x1f && sig[1] === 0x8b) sink.feed(zlib.gunzipSync(fs.readFileSync(archive), { maxOutputLength: maxBytes }));
    else { const buf = Buffer.alloc(1 << 20); let n; while ((n = read(buf)) > 0) sink.feed(buf.subarray(0, n)); }
    return sink.end();
  } finally { fs.closeSync(fdIn); }
}

export const UNTAR_WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "untar_worker.mjs");

/** Extract in a worker thread (keeps the HTTP server responsive). Resolves the stats, rejects with a short error. */
export function extractArchive(archive, destDir, { workerPath = UNTAR_WORKER } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const w = new Worker(workerPath, { workerData: { archive, destDir } });
    w.once("message", (m) => { settled = true; if (m?.ok) resolve(m.stats); else reject(new Error(`could not unpack the download (${m?.error || "unknown error"})`)); });
    w.once("error", (e) => { if (!settled) { settled = true; reject(new Error(`could not unpack the download (${e.message})`)); } });
    w.once("exit", (code) => { if (!settled) { settled = true; reject(new Error(`could not unpack the download (worker exit ${code})`)); } });
  });
}
