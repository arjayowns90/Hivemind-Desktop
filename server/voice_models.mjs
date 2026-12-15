// v1.2.34 one-click offline voice models. Everything lives in <dataDir>/models (e.g. %APPDATA%\HivemindDesktop\models),
// never in the repo or the installer, so the installer stays small.
//  - "runtime": the sherpa-onnx Node add-on (two npm tarballs, sha512-verified) shared by every offline engine
//    (Kokoro + Piper voices, Parakeet + Whisper + Zipformer + Moonshine dictation).
//  - one archive per engine from the official k2-fsa/sherpa-onnx GitHub releases (size-verified).
// Downloads run one at a time, stream to <id>.part with live progress, extract into <id>.staging with the built-in
// pure-JS unpacker (server/untar.mjs, in a worker thread - Windows' own tar.exe cannot read .tar.bz2), then swap into
// place atomically. Nothing is ever written
// outside <dataDir>/models. Zero npm dependencies.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { extractArchive } from "./untar.mjs";

export const SHERPA_VERSION = "1.13.8"; // last 1.x: 2.x dropped the built-in espeak phonemizer Kokoro / Piper need
const NPM = "https://registry.npmjs.org";
const GH = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
export const MODEL_HOSTS = Object.freeze(["registry.npmjs.org", "github.com"]);
export const MODEL_REDIRECT_HOSTS = Object.freeze([
  "registry.npmjs.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "huggingface.co",
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
]);
const MAX_MODEL_REDIRECTS = 5;
export const INSTALLED_MARKER = ".hmd_installed.json";

/** Validate an HTTPS model download or redirect hop URL against MODEL_REDIRECT_HOSTS. */
export function safeModelUrl(raw, base = undefined) {
  try {
    const u = base ? new URL(String(raw || ""), base) : new URL(String(raw || ""));
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    if (!MODEL_REDIRECT_HOSTS.includes(u.hostname)) return null;
    return u.toString();
  } catch { return null; }
}

/** Platform add-on packages we can verify (sha512 from the npm registry, pinned). */
const RUNTIME_PLATFORM = Object.freeze({
  "win32-x64": { pkg: "sherpa-onnx-win-x64", bytes: 8_894_875, integrity: "sha512-oZF1c9VPOKtMwn83Bboc5XSWL+76BRoyB3eUuVnCknBKxwSULZU2Foia9VHWzU+n4I12rPsP6z6H9Rp1hD9o8g==" },
});

/**
 * The catalog. kind: runtime | tts | stt. bytes = download size (for the badge; archives are size-checked when known).
 * Every engine needs the shared runtime.
 */
export const MODEL_CATALOG = Object.freeze([
  { id: "runtime", kind: "runtime", label: "Offline voice runtime", detail: `sherpa-onnx ${SHERPA_VERSION} (ONNX Runtime) - shared by every offline engine`, bytes: 8_906_829 },
  { id: "kokoro", kind: "tts", label: "Kokoro", detail: "Natural offline voice (int8, English)", bytes: 103_248_205, url: `${GH}/tts-models/kokoro-int8-en-v0_19.tar.bz2`, top: "kokoro-int8-en-v0_19" },
  { id: "piper", kind: "tts", label: "Piper", detail: "Lightweight, very fast offline voice (Lessac, English)", bytes: 67_230_653, url: `${GH}/tts-models/vits-piper-en_US-lessac-medium.tar.bz2`, top: "vits-piper-en_US-lessac-medium" },
  { id: "parakeet", kind: "stt", label: "Parakeet", detail: "Fast, accurate offline dictation (NVIDIA Parakeet TDT 0.6B v2, int8)", bytes: 482_440_461, url: `${GH}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2`, top: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8" },
  { id: "whisper", kind: "stt", label: "Whisper", detail: "High-accuracy push-to-talk dictation (Whisper base.en)", bytes: 208_576_005, url: `${GH}/asr-models/sherpa-onnx-whisper-base.en.tar.bz2`, top: "sherpa-onnx-whisper-base.en" },
  { id: "zipformer", kind: "stt", label: "Zipformer", detail: "True streaming dictation - words appear as you speak (English, 20M)", bytes: 127_887_156, url: `${GH}/asr-models/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17.tar.bz2`, top: "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17" },
  { id: "moonshine", kind: "stt", label: "Moonshine", detail: "Tiny live dictation - partial words while you speak (English, int8)", bytes: 107_600_538, url: `${GH}/asr-models/sherpa-onnx-moonshine-tiny-en-int8.tar.bz2`, top: "sherpa-onnx-moonshine-tiny-en-int8" },
]);
export const OFFLINE_TTS = Object.freeze(MODEL_CATALOG.filter((m) => m.kind === "tts").map((m) => m.id));
export const OFFLINE_STT = Object.freeze(MODEL_CATALOG.filter((m) => m.kind === "stt").map((m) => m.id));
/** Streaming dictation engines (live partial words). zipformer = true streaming, moonshine = fast rolling re-decode. */
export const STREAMING_STT = Object.freeze(["zipformer", "moonshine"]);
const byId = (id) => MODEL_CATALOG.find((m) => m.id === id) || null;
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

export const platformKey = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;

/** Download plan for one id: [{ url, bytes?, integrity?, layout: "npm" | "top", into, top? }]. */
export function downloadPlan(id, { platform = process.platform, arch = process.arch } = {}) {
  const m = byId(id);
  if (!m) throw httpError(400, `unknown voice model: ${id}`);
  if (m.kind === "runtime") {
    const plat = RUNTIME_PLATFORM[platformKey(platform, arch)];
    if (!plat) throw httpError(400, `Offline voice is not available on ${platformKey(platform, arch)} yet (Windows x64 only)`, { unsupported: true });
    return [
      { url: `${NPM}/sherpa-onnx-node/-/sherpa-onnx-node-${SHERPA_VERSION}.tgz`, bytes: 11_954, integrity: "sha512-MsDMBdhLFTZ1GwvcGSSQhnS7g/EA8OMH6IYysCVUOM7j8Icty9KRc0E6YT1A5fWBsZwRfKOeh88QC95aRvS8ag==", layout: "npm", into: "node_modules/sherpa-onnx-node" },
      { url: `${NPM}/${plat.pkg}/-/${plat.pkg}-${SHERPA_VERSION}.tgz`, bytes: plat.bytes, integrity: plat.integrity, layout: "npm", into: `node_modules/${plat.pkg}` },
    ];
  }
  return [{ url: m.url, bytes: m.bytes, layout: "top", top: m.top, into: "." }];
}

// ------------------------------------------------------------------ engine file resolution (pure, testable)
const pick = (files, tests) => { for (const t of tests) { const f = files.find((x) => t.test(x)); if (f) return f; } return null; };

/**
 * Find the files an engine needs inside its folder (pattern based, so a re-packed archive still works).
 * listing: file names in the folder (top level). Returns { ok, files: {...}, missing: [names] }.
 */
export function resolveEngineFiles(id, listing = []) {
  const L = listing.filter((x) => typeof x === "string");
  const need = {};
  if (id === "kokoro") {
    need.model = pick(L, [/^model\.int8\.onnx$/, /^model\.onnx$/, /\.onnx$/]);
    need.voices = pick(L, [/^voices\.bin$/]); need.tokens = pick(L, [/^tokens\.txt$/]); need.dataDir = pick(L, [/^espeak-ng-data$/]);
  } else if (id === "piper") {
    need.model = pick(L, [/\.onnx$/]); need.tokens = pick(L, [/^tokens\.txt$/]); need.dataDir = pick(L, [/^espeak-ng-data$/]);
  } else if (id === "parakeet") {
    need.encoder = pick(L, [/^encoder.*\.int8\.onnx$/, /^encoder.*\.onnx$/]); need.decoder = pick(L, [/^decoder.*\.int8\.onnx$/, /^decoder.*\.onnx$/]);
    need.joiner = pick(L, [/^joiner.*\.int8\.onnx$/, /^joiner.*\.onnx$/]); need.tokens = pick(L, [/^tokens\.txt$/]);
  } else if (id === "whisper") {
    need.encoder = pick(L, [/-encoder\.int8\.onnx$/, /-encoder\.onnx$/]); need.decoder = pick(L, [/-decoder\.int8\.onnx$/, /-decoder\.onnx$/]);
    need.tokens = pick(L, [/-tokens\.txt$/, /^tokens\.txt$/]);
  } else if (id === "zipformer") {
    need.encoder = pick(L, [/^encoder.*\.int8\.onnx$/, /^encoder.*\.onnx$/]); need.decoder = pick(L, [/^decoder.*(?<!\.int8)\.onnx$/, /^decoder.*\.onnx$/]);
    need.joiner = pick(L, [/^joiner.*\.int8\.onnx$/, /^joiner.*\.onnx$/]); need.tokens = pick(L, [/^tokens\.txt$/]);
  } else if (id === "moonshine") {
    need.preprocessor = pick(L, [/^preprocess.*\.onnx$/]); need.encoder = pick(L, [/^encode.*\.onnx$/]);
    need.uncachedDecoder = pick(L, [/^uncached_decode.*\.onnx$/]); need.cachedDecoder = pick(L, [/^cached_decode.*\.onnx$/]); need.tokens = pick(L, [/^tokens\.txt$/]);
  } else throw httpError(400, `unknown voice engine: ${id}`);
  const missing = Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
  return { ok: missing.length === 0, files: need, missing };
}

/** Build the sherpa-onnx config for an engine from resolved files in dir. threads: ONNX CPU threads. */
export function engineConfig(id, dir, files, { threads = defaultThreads() } = {}) {
  const p = (k) => path.join(dir, files[k]);
  switch (id) {
    case "kokoro": return { kind: "tts", config: { model: { kokoro: { model: p("model"), voices: p("voices"), tokens: p("tokens"), dataDir: p("dataDir") }, numThreads: threads, provider: "cpu" }, maxNumSentences: 1 } };
    case "piper": return { kind: "tts", config: { model: { vits: { model: p("model"), tokens: p("tokens"), dataDir: p("dataDir") }, numThreads: threads, provider: "cpu" }, maxNumSentences: 1 } };
    case "parakeet": return { kind: "offline", config: { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { transducer: { encoder: p("encoder"), decoder: p("decoder"), joiner: p("joiner") }, tokens: p("tokens"), numThreads: threads, provider: "cpu", modelType: "nemo_transducer" } } };
    case "whisper": return { kind: "offline", config: { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { whisper: { encoder: p("encoder"), decoder: p("decoder"), language: "en", task: "transcribe" }, tokens: p("tokens"), numThreads: threads, provider: "cpu" } } };
    case "moonshine": return { kind: "offline", config: { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { moonshine: { preprocessor: p("preprocessor"), encoder: p("encoder"), uncachedDecoder: p("uncachedDecoder"), cachedDecoder: p("cachedDecoder") }, tokens: p("tokens"), numThreads: threads, provider: "cpu" } } };
    case "zipformer": return { kind: "online", config: { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { transducer: { encoder: p("encoder"), decoder: p("decoder"), joiner: p("joiner") }, tokens: p("tokens"), numThreads: threads, provider: "cpu" }, enableEndpoint: false } };
    default: throw httpError(400, `unknown voice engine: ${id}`);
  }
}
export function defaultThreads(cpus = os.cpus()?.length || 2) { return Math.max(1, Math.min(4, Math.floor(cpus / 2))); }

const dirBytes = (dir) => {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) n += dirBytes(f); else { try { n += fs.statSync(f).size; } catch { /* ignore */ } }
    }
  } catch { /* ignore */ }
  return n;
};

/**
 * Model manager.
 *  modelsDir: <dataDir>/models.  fetchImpl / extractImpl: injectable (tests run fully offline).
 *  emit(status[]): called (throttled) on every progress / state change.  beforeRemove(id): e.g. stop the sherpa worker
 *  so Windows releases the DLL / model file locks first.
 */
export function createModelManager({ modelsDir, fetchImpl = (...a) => globalThis.fetch(...a), extractImpl = extractArchive, plan = downloadPlan, emit = () => {}, beforeRemove = async () => {}, platform = process.platform, arch = process.arch, emitEveryMs = 250, now = () => Date.now() } = {}) {
  if (!modelsDir) throw new Error("modelsDir is required");
  const jobs = new Map(); // id -> { state, received, total, error, abort }
  const errors = new Map(); // id -> last error (until the next try)
  let queue = Promise.resolve();
  let lastEmit = 0; let emitTimer = null;

  const dirOf = (id) => path.join(modelsDir, id);
  const inside = (p) => { const rel = path.relative(modelsDir, p); return rel && !rel.startsWith("..") && !path.isAbsolute(rel); };
  const readMarker = (id) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), INSTALLED_MARKER), "utf8")); } catch { return null; } };
  const installed = (id) => Boolean(readMarker(id));
  const supported = () => Boolean(RUNTIME_PLATFORM[platformKey(platform, arch)]);

  function entry(m) {
    const job = jobs.get(m.id); const marker = readMarker(m.id);
    const state = job ? job.state : marker ? "installed" : errors.has(m.id) ? "error" : "not_installed";
    const total = job?.total || m.bytes || 0;
    return {
      id: m.id, kind: m.kind, label: m.label, detail: m.detail, bytes: m.bytes || 0,
      installed: Boolean(marker) && !job, state, progress: job ? (total ? Math.min(1, job.received / total) : 0) : marker ? 1 : 0,
      receivedBytes: job?.received || 0, totalBytes: total, diskBytes: marker?.diskBytes || 0, version: marker?.version || null,
      error: job ? null : errors.get(m.id) || null, needsRuntime: m.kind !== "runtime" && !installed("runtime"),
      supported: supported(),
    };
  }
  const status = () => MODEL_CATALOG.map(entry);
  /** { kokoro: true, ... } ready = engine + runtime both installed. */
  const readyMap = () => Object.fromEntries(MODEL_CATALOG.filter((m) => m.kind !== "runtime").map((m) => [m.id, installed(m.id) && installed("runtime") && !jobs.has(m.id) && !jobs.has("runtime")]));

  function notify(force = false) {
    const t = now();
    if (force || t - lastEmit >= emitEveryMs) { lastEmit = t; clearTimeout(emitTimer); emitTimer = null; try { emit(status()); } catch { /* ignore */ } return; }
    if (!emitTimer) emitTimer = setTimeout(() => { emitTimer = null; lastEmit = now(); try { emit(status()); } catch { /* ignore */ } }, emitEveryMs);
    emitTimer.unref?.();
  }

  /** Verify full-file integrity (SRI hash and/or SHA-256) by streaming from disk (handles resumed 206 downloads too). */
  async function verifyFileHashes(file, step) {
    const hash = step.integrity ? crypto.createHash(step.integrity.split("-")[0]) : null;
    const sha256Hash = step.sha256 ? crypto.createHash("sha256") : null;
    if (!hash && !sha256Hash) return;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(file);
      rs.on("data", (chunk) => { hash?.update(chunk); sha256Hash?.update(chunk); });
      rs.on("error", reject);
      rs.on("end", resolve);
    });
    if (hash && `${step.integrity.split("-")[0]}-${hash.digest("base64")}` !== step.integrity) {
      throw Object.assign(new Error("download failed its integrity check"), { corrupt: true });
    }
    if (sha256Hash && sha256Hash.digest("hex") !== String(step.sha256).trim().toLowerCase()) {
      throw Object.assign(new Error("download failed its SHA-256 checksum check"), { corrupt: true });
    }
  }

  async function fetchTo(file, step, job, allowRetry416 = true) {
    let cur = step.url;
    let initHost;
    try { initHost = new URL(cur).hostname; } catch { initHost = String(cur || ""); }
    if (!MODEL_HOSTS.includes(initHost) || !safeModelUrl(cur)) throw new Error(`refusing to download from ${initHost}`);

    // v1.3.0 Resumable downloads: check existing .part byte length on disk
    let offset = 0;
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 0) offset = st.size;
    } catch { offset = 0; }
    if (step.bytes && offset > step.bytes) {
      fs.rmSync(file, { force: true });
      offset = 0;
    }
    // Already have all expected bytes on disk: verify checksum before skipping network transfer
    if (step.bytes && offset === step.bytes) {
      try {
        await verifyFileHashes(file, step);
        job.received += offset;
        notify();
        return;
      } catch (e) {
        if (!e?.corrupt) throw e;
        fs.rmSync(file, { force: true });
        offset = 0;
      }
    }

    let res = null;
    const reqHeaders = offset > 0 ? { Range: `bytes=${offset}-` } : undefined;
    for (let hop = 0; hop <= MAX_MODEL_REDIRECTS; hop++) {
      res = await fetchImpl(cur, { signal: job.abort.signal, redirect: "manual", ...(reqHeaders ? { headers: reqHeaders } : {}) });
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        const loc = res.headers?.get?.("location");
        const next = loc ? safeModelUrl(loc, cur) : null;
        if (!next) {
          let badHost = "unknown";
          try { badHost = new URL(String(loc || ""), cur).hostname; } catch { /* ignore */ }
          throw new Error(`refusing to download from ${badHost} (disallowed redirect)`);
        }
        cur = next;
        res = null;
        continue;
      }
      break;
    }
    if (!res) throw new Error("too many redirects");

    // 416 Range Not Satisfiable: verify complete file on disk if size matches, else restart cleanly from 0
    if (res.status === 416 && offset > 0 && allowRetry416) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (step.bytes && offset === step.bytes) {
        try {
          await verifyFileHashes(file, step);
          job.received += offset;
          notify();
          return;
        } catch { /* fall through to clean restart */ }
      }
      fs.rmSync(file, { force: true });
      return fetchTo(file, step, job, false);
    }

    if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`);

    let appendMode = false;
    const len = Number(res.headers?.get?.("content-length")) || 0;
    if (offset > 0 && res.status === 206) {
      const cr = String(res.headers?.get?.("content-range") || "");
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
      if (m && Number(m[1]) === offset) {
        const total = m[3] === "*" ? 0 : Number(m[3]);
        if (step.bytes && total && total !== step.bytes) throw Object.assign(new Error(`unexpected download size (${total} bytes, expected ${step.bytes})`), { corrupt: true });
        if (step.bytes && len && offset + len !== step.bytes) throw Object.assign(new Error(`unexpected download size (${offset + len} bytes, expected ${step.bytes})`), { corrupt: true });
        appendMode = true;
      } else {
        // Server sent a mismatched Content-Range: discard partial and restart cleanly from 0
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        fs.rmSync(file, { force: true });
        if (allowRetry416) return fetchTo(file, step, job, false);
        throw Object.assign(new Error("invalid Content-Range response"), { corrupt: true });
      }
    } else {
      // 200 OK (or fresh download): server ignored Range -> restart cleanly from 0
      if (step.bytes && len && len !== step.bytes) throw Object.assign(new Error(`unexpected download size (${len} bytes, expected ${step.bytes})`), { corrupt: true });
      offset = 0;
      appendMode = false;
    }

    const out = fs.createWriteStream(file, { flags: appendMode ? "a" : "w" });
    const stepStart = job.received;
    if (appendMode && offset > 0) {
      job.received += offset;
      notify();
    }
    try {
      for await (const chunk of res.body) {
        const b = Buffer.from(chunk);
        if (!out.write(b)) await new Promise((r) => out.once("drain", r));
        job.received += b.length;
        notify();
      }
    } finally { await new Promise((r) => out.end(r)); }
    const got = job.received - stepStart;
    if (step.bytes && got !== step.bytes) throw new Error(`download incomplete (${got} of ${step.bytes} bytes)`);
    await verifyFileHashes(file, step);
  }

  async function install(id, job) {
    const steps = plan(id, { platform, arch });
    fs.mkdirSync(modelsDir, { recursive: true });
    const staging = path.join(modelsDir, `${id}.staging`);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    job.total = steps.reduce((n, s) => n + (s.bytes || 0), 0) || byId(id).bytes || 0;
    try {
      for (const [i, step] of steps.entries()) {
        const part = path.join(modelsDir, `${id}.${i}.part`);
        job.state = "downloading"; notify(true);
        // v1.3.0: keep .part on network drops/timeouts/aborts so retry resumes via HTTP Range; delete ONLY on corrupt hash/size mismatch!
        try { await fetchTo(part, step, job); } catch (e) { if (e?.corrupt) fs.rmSync(part, { force: true }); throw e; }
        job.state = "extracting"; notify(true);
        const unpack = path.join(staging, `_unpack${i}`);
        fs.mkdirSync(unpack, { recursive: true });
        try { await extractImpl(part, unpack); } finally { fs.rmSync(part, { force: true }); }
        if (job.abort.signal.aborted) throw new Error("cancelled");
        const src = step.layout === "npm" ? path.join(unpack, "package") : path.join(unpack, step.top);
        if (!fs.existsSync(src)) throw new Error("the download did not contain the expected files");
        const dest = path.join(staging, step.into);
        if (step.into === ".") { for (const n of fs.readdirSync(src)) fs.renameSync(path.join(src, n), path.join(staging, n)); }
        else { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.renameSync(src, dest); }
        fs.rmSync(unpack, { recursive: true, force: true });
      }
      if (id !== "runtime") {
        const r = resolveEngineFiles(id, fs.readdirSync(staging));
        if (!r.ok) throw new Error(`the ${byId(id).label} download is missing ${r.missing.join(", ")}`);
      }
      const diskBytes = dirBytes(staging);
      fs.writeFileSync(path.join(staging, INSTALLED_MARKER), JSON.stringify({ id, version: id === "runtime" ? SHERPA_VERSION : path.basename(steps[0].url), diskBytes, installedAt: new Date(now()).toISOString() }, null, 2));
      fs.rmSync(dirOf(id), { recursive: true, force: true });
      fs.renameSync(staging, dirOf(id));
    } catch (e) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw e;
    }
  }

  function enqueue(id) {
    if (jobs.has(id)) return;
    const job = { state: "queued", received: 0, total: byId(id)?.bytes || 0, abort: new AbortController() };
    jobs.set(id, job); errors.delete(id); notify(true);
    queue = queue.then(async () => {
      if (job.abort.signal.aborted) return;
      try { await install(id, job); } catch (e) {
        if (!job.abort.signal.aborted) errors.set(id, String(e?.name === "AbortError" ? "cancelled" : e?.message || e).slice(0, 240));
      } finally { if (jobs.get(id) === job) jobs.delete(id); notify(true); }
    });
  }

  /** One click: queue the shared runtime first when it is missing, then the engine. */
  function download(id) {
    const m = byId(id);
    if (!m) throw httpError(400, `unknown voice model: ${id}`);
    if (!supported()) throw httpError(400, `Offline voice is not available on ${platformKey(platform, arch)} yet (Windows x64 only)`, { unsupported: true });
    if (m.kind !== "runtime" && !installed("runtime")) enqueue("runtime");
    if (!installed(id)) enqueue(id);
    return status();
  }

  async function remove(id) {
    const m = byId(id);
    if (!m) throw httpError(400, `unknown voice model: ${id}`);
    const job = jobs.get(id);
    if (job) { job.abort.abort(); jobs.delete(id); }
    errors.delete(id);
    try { await beforeRemove(id); } catch { /* best effort */ }
    const d = dirOf(id);
    if (!inside(d)) throw httpError(400, "bad model folder");
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) { throw httpError(409, `could not remove ${m.label}: ${e.code === "EBUSY" || e.code === "EPERM" ? "files are still in use, try again in a moment" : e.message}`); }
    // Explicit remove/cancel cleans up any partial download files for this model
    try {
      for (const f of fs.readdirSync(modelsDir)) {
        if (f.startsWith(`${id}.`) && f.endsWith(".part")) fs.rmSync(path.join(modelsDir, f), { force: true });
      }
    } catch { /* modelsDir may not exist yet */ }
    notify(true);
    return status();
  }

  /** Engine folder + resolved sherpa config, or a 409 error with needsDownload. */
  function engineSetup(id) {
    const m = byId(id);
    if (!m || m.kind === "runtime") throw httpError(400, `unknown voice engine: ${id}`);
    if (!installed("runtime") || !installed(id) || jobs.has(id) || jobs.has("runtime")) {
      throw httpError(409, `${m.label} is not downloaded yet - download it in Settings > Voice`, { needsDownload: id });
    }
    const dir = dirOf(id);
    const r = resolveEngineFiles(id, fs.readdirSync(dir));
    if (!r.ok) throw httpError(409, `${m.label} is damaged (missing ${r.missing.join(", ")}) - remove and download it again`, { needsDownload: id });
    return { id, dir, ...engineConfig(id, dir, r.files) };
  }

  /** Cancel any running download (server shutdown). */
  function close() { for (const j of jobs.values()) j.abort.abort(); clearTimeout(emitTimer); }

  return { status, readyMap, download, remove, engineSetup, installed, close, runtimeDir: () => dirOf("runtime"), modelsDir, idle: () => queue };
}
