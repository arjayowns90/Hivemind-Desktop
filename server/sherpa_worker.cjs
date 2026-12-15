// v1.2.34 offline voice worker. Runs in its own hidden node.exe (forked by server/sherpa_host.mjs) so a slow Kokoro
// sentence or a native crash never blocks or kills the Hivemind server. Loads the sherpa-onnx add-on from the
// downloaded runtime folder (<dataDir>/models/runtime) - nothing is bundled with the app.
// Protocol (IPC, advanced serialization): { id, op, ... } -> { id, ok, ... } | { id, ok: false, error }.
//   tts        { engine, config, text, sid, speed }          -> { samples: Float32Array, sampleRate }
//   stt        { engine, kind, config, samples, sampleRate }  -> { text }                (one-shot decode)
//   streamPush { engine, kind, config, session, samples, sampleRate, final } -> { partial, text? }
//   streamDrop { session }                                     -> {}
"use strict";
const path = require("path");

let sherpa = null;
const engines = new Map(); // engine id -> { key, obj }
const sessions = new Map(); // session id -> { engine, stream?, buf: Float32Array[], len, lastDecode }

function load() {
  if (sherpa) return sherpa;
  const rt = process.env.HMD_SHERPA_RUNTIME;
  if (!rt) throw new Error("runtime folder not set");
  sherpa = require(path.join(rt, "node_modules", "sherpa-onnx-node", "sherpa-onnx.js"));
  return sherpa;
}
function engine(id, kind, config) {
  const key = JSON.stringify(config);
  const cur = engines.get(id);
  if (cur && cur.key === key) return cur.obj;
  const s = load();
  const obj = kind === "tts" ? new s.OfflineTts(config) : kind === "online" ? new s.OnlineRecognizer(config) : new s.OfflineRecognizer(config);
  engines.set(id, { key, obj });
  return obj;
}
const tidy = (t) => {
  const x = String(t || "").replace(/\s+/g, " ").trim();
  // Streaming Zipformer emits UPPER CASE: sentence-case it for the chat box.
  if (x && x === x.toUpperCase() && /[A-Z]/.test(x)) return x.charAt(0) + x.slice(1).toLowerCase().replace(/\bi\b/g, "I");
  return x;
};
function concat(bufs, len) {
  const out = new Float32Array(len); let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}
function decodeOffline(rec, samples, sampleRate) {
  const st = rec.createStream();
  st.acceptWaveform({ samples, sampleRate });
  rec.decode(st);
  return tidy(rec.getResult(st).text);
}

const ROLLING_MIN_GAP = 450; // ms between rolling re-decodes (Moonshine live partials)

function handle(msg) {
  switch (msg.op) {
    case "ping": return { pong: true, version: load().version };
    case "tts": {
      const tts = engine(msg.engine, "tts", msg.config);
      const a = tts.generate({ text: String(msg.text || ""), sid: msg.sid | 0, speed: Number(msg.speed) || 1 });
      return { samples: a.samples, sampleRate: a.sampleRate };
    }
    case "stt": {
      const rec = engine(msg.engine, msg.kind, msg.config);
      if (msg.kind === "online") {
        const st = rec.createStream();
        st.acceptWaveform({ samples: msg.samples, sampleRate: msg.sampleRate });
        st.acceptWaveform({ samples: new Float32Array(Math.round(msg.sampleRate * 0.5)), sampleRate: msg.sampleRate });
        st.inputFinished();
        while (rec.isReady(st)) rec.decode(st);
        return { text: tidy(rec.getResult(st).text) };
      }
      return { text: decodeOffline(rec, msg.samples, msg.sampleRate) };
    }
    case "streamPush": {
      const rec = engine(msg.engine, msg.kind, msg.config);
      let s = sessions.get(msg.session);
      if (!s) { s = { engine: msg.engine, stream: msg.kind === "online" ? rec.createStream() : null, bufs: [], len: 0, lastDecode: 0, partial: "" }; sessions.set(msg.session, s); }
      const samples = msg.samples && msg.samples.length ? msg.samples : null;
      if (s.stream) {
        if (samples) s.stream.acceptWaveform({ samples, sampleRate: msg.sampleRate });
        if (msg.final) { s.stream.acceptWaveform({ samples: new Float32Array(Math.round(msg.sampleRate * 0.5)), sampleRate: msg.sampleRate }); s.stream.inputFinished(); }
        while (rec.isReady(s.stream)) rec.decode(s.stream);
        s.partial = tidy(rec.getResult(s.stream).text);
      } else {
        if (samples) { s.bufs.push(samples); s.len += samples.length; }
        const now = Date.now();
        // Rolling re-decode of everything heard so far (fast models only) gives live partial words.
        if (s.len && (msg.final || (msg.rolling && now - s.lastDecode >= ROLLING_MIN_GAP))) {
          s.lastDecode = now;
          s.partial = decodeOffline(rec, concat(s.bufs, s.len), msg.sampleRate);
        }
      }
      if (msg.final) { sessions.delete(msg.session); return { partial: s.partial, text: s.partial, final: true }; }
      return { partial: s.partial };
    }
    case "streamDrop": sessions.delete(msg.session); return {};
    case "unload": engines.clear(); sessions.clear(); return {};
    default: throw new Error(`unknown op ${msg.op}`);
  }
}

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  let reply;
  try { reply = { id: msg.id, ok: true, ...handle(msg) }; } catch (e) { reply = { id: msg.id, ok: false, error: String((e && e.message) || e).slice(0, 400) }; }
  try { process.send(reply); } catch { /* parent gone */ }
});
process.on("disconnect", () => process.exit(0));
