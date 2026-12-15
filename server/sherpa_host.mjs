// v1.2.34 offline voice host: owns ONE hidden node.exe worker (server/sherpa_worker.cjs) that keeps the sherpa-onnx
// models loaded between sentences. Lazy-started on first use, stopped after IDLE_MS of silence (frees the RAM a
// 500 MB Parakeet model holds), and stopped before a model folder is removed (Windows locks loaded DLLs / files).
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripAccessToken } from "./subprocess.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SHERPA_WORKER = path.join(HERE, "sherpa_worker.cjs");
export const IDLE_MS = 10 * 60_000;

/** Float32 PCM [-1, 1] -> 16-bit mono WAV bytes. */
export function pcmToWav(samples, sampleRate) {
  const n = samples.length; const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) { const v = Math.max(-1, Math.min(1, samples[i] || 0)); buf.writeInt16LE(Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), 44 + i * 2); }
  return buf;
}
/** Little-endian 16-bit PCM bytes (base64 from the browser) -> Float32Array. */
export function pcm16ToFloat(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const n = Math.floor(b.length / 2); const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = b.readInt16LE(i * 2) / 0x8000;
  return out;
}

export function createSherpaHost({ runtimeDir, forkImpl = fork, workerPath = SHERPA_WORKER, idleMs = IDLE_MS, timeoutMs = 90_000 } = {}) {
  let child = null; let seq = 0; let idleTimer = null; let lastErr = "";
  const pending = new Map();

  function failAll(err) { for (const [, p] of pending) { clearTimeout(p.timer); p.reject(err); } pending.clear(); }
  function start() {
    if (child) return child;
    const env = { ...stripAccessToken(process.env), HMD_SHERPA_RUNTIME: typeof runtimeDir === "function" ? runtimeDir() : runtimeDir };
    child = forkImpl(workerPath, [], { windowsHide: true, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], env, execArgv: [] });
    lastErr = "";
    child.stderr?.on("data", (d) => { lastErr = (lastErr + String(d)).slice(-1200); });
    child.on("message", (m) => {
      const p = m && pending.get(m.id);
      if (!p) return;
      pending.delete(m.id); clearTimeout(p.timer);
      if (m.ok) p.resolve(m); else p.reject(Object.assign(new Error(m.error || "offline voice failed"), { status: 500 }));
    });
    const c = child;
    c.on("exit", (code) => {
      if (child === c) child = null;
      const why = lastErr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/Creating a resampler|in_sample_rate|output_sample_rate/.test(l)).pop() || "";
      failAll(Object.assign(new Error(`offline voice engine stopped (exit ${code})${why ? `: ${why.slice(0, 200)}` : ""}`), { status: 500 }));
    });
    c.on("error", (e) => failAll(Object.assign(new Error(`offline voice engine failed to start: ${e.message}`), { status: 500 })));
    return child;
  }
  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!pending.size) stop(); else touch(); }, idleMs);
    idleTimer.unref?.();
  }
  function call(msg) {
    const c = start(); touch();
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error("offline voice engine timed out"), { status: 504 })); }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try { c.send({ ...msg, id }); } catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  /** Stop the worker (and wait for it to exit, so Windows releases file locks). */
  async function stop() {
    clearTimeout(idleTimer); idleTimer = null;
    const c = child; child = null;
    if (!c) return;
    failAll(Object.assign(new Error("offline voice engine stopped"), { status: 503 }));
    await new Promise((r) => {
      const t = setTimeout(() => { try { c.kill(); } catch { /* ignore */ } r(); }, 3000);
      t.unref?.();
      c.once("exit", () => { clearTimeout(t); r(); });
      try { c.disconnect(); } catch { try { c.kill(); } catch { /* ignore */ } }
    });
  }

  return {
    tts: (setup, text, { sid = 0, speed = 1 } = {}) => call({ op: "tts", engine: setup.id, config: setup.config, text, sid, speed }),
    stt: (setup, samples, sampleRate) => call({ op: "stt", engine: setup.id, kind: setup.kind, config: setup.config, samples, sampleRate }),
    streamPush: (setup, session, samples, sampleRate, { final = false, rolling = false } = {}) => call({ op: "streamPush", engine: setup.id, kind: setup.kind, config: setup.config, session, samples, sampleRate, final, rolling }),
    streamDrop: (session) => (child ? call({ op: "streamDrop", session }).catch(() => ({})) : Promise.resolve({})),
    stop, get running() { return Boolean(child); },
  };
}
