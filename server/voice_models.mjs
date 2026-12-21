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
export function createModelManager({ modelsDir, dirStatus = null, fetchImpl = (...a) => globalThis.fetch(...a), extractImpl = extractArchive, plan = downloadPlan, emit = () => {}, beforeRemove = async () => {}, platform = process.platform, arch = process.arch, emitEveryMs = 250, now = () => Date.now() } = {}) {
  if (!modelsDir) throw new Error("modelsDir is required");
  // v2.4.3 (SET-06): ONE dynamic resolver - modelsDir may be a getter (the machine-local custom folder or the default)
  const root = () => (typeof modelsDir === "function" ? modelsDir() : modelsDir);
  /** { dir, state: "default" | "ok" | "missing" | "unwritable" } of the active folder (plain string -> always usable). */
  const folderStatus = () => (typeof dirStatus === "function" ? dirStatus() : { dir: root(), state: "default", isDefault: true });
  const assertUsable = () => {
    const ds = folderStatus();
    if (ds?.state === "missing" || ds?.state === "unwritable") throw httpError(409, MODELS_DIR_UNAVAILABLE_ERROR, { modelsDirState: ds.state, modelsDir: ds.dir });
    return ds;
  };
  const jobs = new Map(); // id -> { state, received, total, error, abort }
  const errors = new Map(); // id -> last error (until the next try)
  let queue = Promise.resolve();
  let lastEmit = 0; let emitTimer = null;

  const dirOf = (id) => path.join(root(), id);
  const inside = (p) => { const rel = path.relative(root(), p); return rel && !rel.startsWith("..") && !path.isAbsolute(rel); };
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
    assertUsable(); // a folder that vanished (unplugged drive) after queueing is never silently re-created on C:
    const modelsDir = root();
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
    assertUsable(); // v2.4.3 (SET-06): a missing / unwritable custom folder BLOCKS downloads - never a silent C: fallback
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
      for (const f of fs.readdirSync(root())) {
        if (f.startsWith(`${id}.`) && f.endsWith(".part")) fs.rmSync(path.join(root(), f), { force: true });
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

  /** True while any download / extraction is queued or running (the models-folder switch answers 409 then). */
  const busy = () => jobs.size > 0;
  const activeIds = () => new Set(jobs.keys());
  return { status, readyMap, download, remove, engineSetup, installed, close, runtimeDir: () => dirOf("runtime"), get modelsDir() { return root(); }, dirStatus: folderStatus, busy, activeIds, idle: () => queue };
}

// ------------------------------------------------------------------ v2.4.3 (SET-06) machine-local custom models folder
/** Machine-local settings file in <dataDir> (never exported in portable backups, never restored over this PC's copy). */
export const MACHINE_LOCAL_FILE = "machine_local.json";
export const MODELS_DIR_UNAVAILABLE_ERROR = "Models folder unavailable — reconnect drive or reset to default";
/** Only these catalog subfolders are ever copied / removed by a models-folder move (never unrelated files). */
export const MODEL_SUBFOLDERS = Object.freeze(MODEL_CATALOG.map((m) => m.id));

export function readMachineLocal(dataDir) {
  try { const v = JSON.parse(fs.readFileSync(path.join(dataDir, MACHINE_LOCAL_FILE), "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
/** Durable atomic write (fsync'd temp file + rename) of machine_local.json. */
export function writeMachineLocal(dataDir, patch) {
  const next = { ...readMachineLocal(dataDir), ...patch };
  for (const [k, v] of Object.entries(next)) if (v === null || v === undefined) delete next[k];
  const fp = path.join(dataDir, MACHINE_LOCAL_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${fp}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, JSON.stringify(next, null, 2), null, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, fp); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw e; }
  return next;
}

const canonPath = (p) => { const r = path.resolve(p).replace(/[\\/]+$/, "") || path.resolve(p); return process.platform === "win32" ? r.toLowerCase() : r; };
const sameOrInside = (child, parent) => { const c = canonPath(child); const p = canonPath(parent); return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep); };
const isUncLike = (p) => /^[\\/]{2}/.test(p);

/** Writable probe (Windows ignores W_OK on folders): create + remove a tiny file. */
export function probeWritable(dir) {
  const probe = path.join(dir, `.hmd-write-probe-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  try { fs.writeFileSync(probe, "ok"); fs.rmSync(probe, { force: true }); return true; } catch { try { fs.rmSync(probe, { force: true }); } catch { /* ignore */ } return false; }
}

/** { dir, state, isDefault, defaultDir } for a configured custom folder (or the default when none is set). */
export function modelsDirStatus({ customDir = null, defaultDir }) {
  if (!customDir) return { dir: defaultDir, state: "default", isDefault: true, defaultDir };
  let st = null;
  try { st = fs.statSync(customDir); } catch { st = null; }
  if (!st || !st.isDirectory()) return { dir: customDir, state: "missing", isDefault: false, defaultDir };
  return { dir: customDir, state: probeWritable(customDir) ? "ok" : "unwritable", isDefault: false, defaultDir };
}

/**
 * Strict validation of a user-chosen models folder (SET-06). Rejects UNC paths, drive roots, %WINDIR%, the install
 * folder, anything inside <dataDir>, `..` traversal and junction / symlink escapes (the deepest existing ancestor must
 * resolve to itself). Returns the resolved absolute path or throws a 400.
 */
export function validateModelsDirPath(raw, { dataDir, installDir = null, winDir = process.env.WINDIR || process.env.SystemRoot || null, realpath = (p) => fs.realpathSync.native(p) } = {}) {
  const bad = (msg) => httpError(400, msg);
  if (typeof raw !== "string" || !raw.trim()) throw bad("Pick a folder for the voice models");
  const s = raw.trim();
  if (s.includes("\0") || /[<>"|?*]/.test(s.replace(/^[A-Za-z]:/, ""))) throw bad("That folder path has invalid characters");
  if (isUncLike(s)) throw bad("Network (UNC) folders are not allowed for voice models - pick a local or external drive folder");
  if (!path.isAbsolute(s) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(s))) throw bad("Use a full folder path such as <drive>:\\HivemindModels");
  if (s.split(/[\\/]+/).some((seg) => seg === "..")) throw bad("'..' is not allowed in the models folder path");
  const abs = path.resolve(s);
  if (path.parse(abs).root.replace(/[\\/]+$/, "").toLowerCase() === abs.replace(/[\\/]+$/, "").toLowerCase()) throw bad("Pick a folder on the drive, not the drive root itself");
  if (winDir && sameOrInside(abs, winDir)) throw bad("The Windows folder cannot hold voice models");
  if (installDir && sameOrInside(abs, installDir)) throw bad("The app's install folder cannot hold voice models (it is replaced on every update)");
  if (dataDir && sameOrInside(abs, dataDir)) throw bad("Pick a folder outside the Hivemind data folder (or use Reset to default)");
  // junction / symlink escape: every EXISTING component from the drive root down must be a real folder (lstat), and
  // the deepest existing one must still resolve outside the protected locations
  const parts = abs.slice(path.parse(abs).root.length).split(/[\\/]+/).filter(Boolean);
  let cur = path.parse(abs).root;
  let deepest = cur;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    let lst;
    try { lst = fs.lstatSync(cur); } catch (e) { if (e?.code === "ENOENT") break; throw bad(`That folder cannot be checked (${e?.code || "error"})`); }
    if (lst.isSymbolicLink()) throw bad("That folder goes through a junction or symbolic link - pick the real folder instead");
    if (!lst.isDirectory()) throw bad("That path points at a file, not a folder");
    deepest = cur;
  }
  let real = deepest;
  try { real = realpath(deepest); } catch { real = deepest; }
  if ((winDir && sameOrInside(real, winDir)) || (installDir && sameOrInside(real, installDir)) || (dataDir && sameOrInside(real, dataDir))) throw bad("That folder resolves into a protected location");
  return abs;
}

/** Recursive { rel -> size } map of a folder (symlinks / junctions never followed). */
function treeSizes(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else if (e.isFile()) out.set(r, fs.statSync(path.join(abs, e.name)).size);
    }
  };
  walk(dir, "");
  return out;
}

/**
 * A model folder is valid only when its marker parses AND its real files are present: the runtime needs the
 * sherpa-onnx-node package + a platform add-on with a native .node / .dll, an engine needs resolveEngineFiles() ok.
 */
export function validateInstalledModel(modelsDir, id) {
  const dir = path.join(modelsDir, id);
  let marker = null;
  try { marker = JSON.parse(fs.readFileSync(path.join(dir, INSTALLED_MARKER), "utf8")); } catch { return { ok: false, reason: "no install marker" }; }
  if (!marker || marker.id !== id) return { ok: false, reason: "foreign install marker" };
  try {
    if (id === "runtime") {
      if (!fs.existsSync(path.join(dir, "node_modules", "sherpa-onnx-node", "package.json"))) return { ok: false, reason: "sherpa-onnx-node missing" };
      const mods = fs.readdirSync(path.join(dir, "node_modules")).filter((n) => n.startsWith("sherpa-onnx-") && n !== "sherpa-onnx-node");
      const native = mods.some((n) => { try { return fs.readdirSync(path.join(dir, "node_modules", n)).some((f) => /\.(node|dll)$/i.test(f)); } catch { return false; } });
      return native ? { ok: true, marker } : { ok: false, reason: "native add-on missing" };
    }
    const r = resolveEngineFiles(id, fs.readdirSync(dir));
    return r.ok ? { ok: true, marker } : { ok: false, reason: `missing ${r.missing.join(", ")}` };
  } catch (e) { return { ok: false, reason: String(e?.code || e?.message || e) }; }
}

/**
 * Switch the models folder (SET-06). The caller holds the switch mutex, has refused (409) while any download /
 * extraction / Sherpa call is active and has stopped the Sherpa worker (releasing Windows DLL locks).
 *  - Valid models already in the destination are adopted (validated files, never a marker alone).
 *  - migrate: true copies each installed catalog subfolder into `<dest>/<id>.hmd-migrating`, verifies file counts and
 *    sizes (and the marker's diskBytes), renames it into place, commits machine_local.json durably, and ONLY THEN
 *    removes the known owned catalog subfolders from the old folder. migrate: false ("Switch only") leaves the old
 *    folder untouched. Unrelated files in either folder are never touched.
 */
export async function switchModelsDir({ fromDir, toDir, migrate = true, commit, ids = MODEL_SUBFOLDERS }) {
  if (typeof commit !== "function") throw new Error("commit is required");
  const same = canonPath(fromDir) === canonPath(toDir);
  fs.mkdirSync(toDir, { recursive: true });
  if (!probeWritable(toDir)) throw httpError(400, "That folder is not writable - pick another one");
  const adopted = []; const moved = []; const conflicts = []; const staged = [];
  const plan = [];
  for (const id of ids) {
    const destValid = validateInstalledModel(toDir, id).ok;
    if (destValid) { adopted.push(id); continue; }
    if (fs.existsSync(path.join(toDir, id))) { if (!same && migrate && validateInstalledModel(fromDir, id).ok) conflicts.push(id); continue; }
    if (!same && migrate && validateInstalledModel(fromDir, id).ok) plan.push(id);
  }
  if (conflicts.length) throw httpError(409, `The new folder already has ${conflicts.map((c) => `"${c}"`).join(", ")} that is not a valid Hivemind model - move it away or pick another folder`, { conflicts });
  try {
    for (const id of plan) {
      const src = path.join(fromDir, id);
      const stage = path.join(toDir, `${id}.hmd-migrating`);
      fs.rmSync(stage, { recursive: true, force: true });
      staged.push(stage);
      await fs.promises.cp(src, stage, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      const a = treeSizes(src); const b = treeSizes(stage);
      if (a.size !== b.size || [...a].some(([rel, size]) => b.get(rel) !== size)) throw new Error(`copy of ${id} did not verify (file count / size mismatch)`);
      if (!resolveCopiedMarker(stage, id)) throw new Error(`copy of ${id} did not verify (install marker)`);
    }
    for (const id of plan) { fs.renameSync(path.join(toDir, `${id}.hmd-migrating`), path.join(toDir, id)); moved.push(id); }
    staged.length = 0;
    for (const id of moved) if (!validateInstalledModel(toDir, id).ok) throw new Error(`${id} failed validation in the new folder`);
    await commit(); // machine_local.json is durable BEFORE anything is removed from the old folder
  } catch (e) {
    for (const st of staged) { try { fs.rmSync(st, { recursive: true, force: true }); } catch { /* ignore */ } }
    for (const id of moved) { try { fs.rmSync(path.join(toDir, id), { recursive: true, force: true }); } catch { /* ignore */ } }
    throw e.status ? e : httpError(500, `Moving the voice models failed - nothing was changed (${String(e?.message || e).slice(0, 200)})`);
  }
  const removed = [];
  const removeErrors = [];
  for (const id of moved) {
    if (!MODEL_SUBFOLDERS.includes(id)) continue; // only known owned catalog subfolders, never unrelated files
    try { fs.rmSync(path.join(fromDir, id), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); removed.push(id); } catch (e) { removeErrors.push({ id, error: String(e?.code || e) }); }
  }
  return { ok: true, adopted, moved, removedFromOld: removed, removeErrors, migrated: migrate && !same };
}
/** The staged copy keeps the original marker (id = the catalog id), so verify it against the source id. */
function resolveCopiedMarker(stageDir, id) {
  try { const mk = JSON.parse(fs.readFileSync(path.join(stageDir, INSTALLED_MARKER), "utf8")); return mk?.id === id; } catch { return false; }
}
