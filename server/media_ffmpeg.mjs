// Reel engine (v2.11.0, docs/DESIGN_RULES.md MED-07): trim, join, sound, frame grabs and plain resize with the FFmpeg that is
// already on this PC (nothing is downloaded). Arguments only, never a shell. CPU encoding (libx264), so it needs no GPU lease.
// One job at a time, a time limit that follows the clip length, a 60 second silence watchdog, and the whole process tree
// ends on cancel. The result appears in the library only when FFmpeg finished and the file is playable.
import fs from "node:fs";
import { findFfmpeg } from "./hill_verify.mjs";
import { treeKiller } from "./runners.mjs";
import { spawnHidden } from "./subprocess.mjs";

export const STALL_MS = 60_000;
/** No export may grow past this: the library takes no larger clip, and a runaway file would fill the drive. */
export const OUTPUT_MAX_BYTES = 8 * 1024 ** 3;
const FRAME_MAX_BYTES = 256 * 1024 ** 2;
export const REEL_LIMITS = Object.freeze({ clips: 60, clipSec: 3600, totalSec: 3 * 3600 });
const BASE = Object.freeze(["-nostdin", "-hide_banner", "-y"]);
const LOCAL = Object.freeze(["-protocol_whitelist", "file"]); // before every -i: a playlist can never reach the network
const ERR_KEEP = 16_000;
const OUT_KEEP = 512_000; // the encoder list is long
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const num = (n) => String(Math.round(Number(n) * 1000) / 1000);
const even = (n) => Math.max(2, Math.round(Number(n) / 2) * 2);
export const exportLimitMs = (totalSec) => Math.min(2 * 3600_000, Math.max(120_000, 60_000 + Math.ceil(totalSec) * 20_000));

/** Length, size and sound of a file from FFmpeg's own description (ffprobe is not needed). */
export function parseMediaInfo(text) {
  const t = String(text || ""); const d = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(t);
  const v = /Stream #[^\n]*Video:[^\n]*/.exec(t)?.[0] || ""; const size = /[ ,](\d{2,5})x(\d{2,5})[ ,[]/.exec(`${v} `);
  return { durationSec: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null, width: size ? Number(size[1]) : null, height: size ? Number(size[2]) : null, fps: Number(/([\d.]+) fps/.exec(v)?.[1]) || null, hasVideo: Boolean(v), hasAudio: /Stream #[^\n]*Audio:/.test(t) };
}

/**
 * One export: every clip trimmed, scaled and padded to the same picture, joined, with optional music / voice on top.
 * clips: [{ path, start, duration, hasAudio, still? }], tracks: [{ path, volume, startSec }]
 */
export function buildReelArgs({ clips, tracks = [], width, height, fps = 30, out }) {
  const w = even(width); const h = even(height); const a = [...BASE]; const f = []; const total = clips.reduce((s, c) => s + c.duration, 0);
  let input = 0; const silent = [];
  for (const c of clips) {
    if (c.still) a.push("-loop", "1", "-t", num(c.duration), ...LOCAL, "-i", c.path);
    else a.push("-ss", num(c.start), "-t", num(c.duration), ...LOCAL, "-i", c.path);
    input++;
  }
  clips.forEach((c, i) => { if (!c.hasAudio) { a.push("-f", "lavfi", "-t", num(c.duration), "-i", "anullsrc=r=48000:cl=stereo"); silent[i] = input++; } });
  const trackAt = tracks.map((t) => { a.push(...LOCAL, "-i", t.path); return input++; });
  clips.forEach((c, i) => {
    f.push(`[${i}:v:0]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${num(fps)},format=yuv420p,setpts=PTS-STARTPTS[v${i}]`);
    f.push(`[${c.hasAudio ? `${i}:a:0` : `${silent[i]}:a:0`}]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${num(c.duration)},asetpts=PTS-STARTPTS[a${i}]`);
  });
  f.push(`${clips.map((_c, i) => `[v${i}][a${i}]`).join("")}concat=n=${clips.length}:v=1:a=1[v][base]`);
  tracks.forEach((t, i) => { const ms = Math.max(0, Math.round((t.startSec || 0) * 1000)); f.push(`[${trackAt[i]}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${num(t.volume ?? 1)},adelay=${ms}|${ms}[t${i}]`); });
  f.push(tracks.length ? `[base]${tracks.map((_t, i) => `[t${i}]`).join("")}amix=inputs=${tracks.length + 1}:duration=first:normalize=0[a]` : "[base]anull[a]");
  a.push("-filter_complex", f.join(";"), "-map", "[v]", "-map", "[a]", "-t", num(total), "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", "-fs", String(OUTPUT_MAX_BYTES), "-f", "mp4", out);
  return { args: a, totalSec: total };
}
export const buildFrameArgs = ({ file, at, out }) => [...BASE, "-ss", num(at), ...LOCAL, "-i", file, "-frames:v", "1", "-an", "-c:v", "png", "-f", "image2", "-update", "1", out];
/** Plain resize of one clip. It makes the picture larger or smaller; it adds no detail and is never called upscaling. */
export const buildResizeArgs = ({ file, width, height, out }) => [...BASE, ...LOCAL, "-i", file, "-vf", `scale=${even(width)}:${even(height)}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${even(width)}:${even(height)}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`, "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", "-fs", String(OUTPUT_MAX_BYTES), "-f", "mp4", out];

export function createMediaFfmpeg({ getSavedPath = () => null, find = findFfmpeg, spawnImpl = null, killTree = null, stallMs = STALL_MS, onProgress = () => {}, outputMax = OUTPUT_MAX_BYTES } = {}) {
  let active = null; // the one slot: { label, signal, cancel(), done, release() }
  let known = null; // { path, x264 } of the last successful look
  const underTests = () => Boolean(process.env.NODE_TEST_CONTEXT);

  /** Run FFmpeg once. -> { ok, code, stderr, stdout, reason?: "stopped" | "stalled" | "timeout" | "too_large" } */
  function run(file, args, { limitMs = 30_000, signal = null, totalSec = 0, watch = false } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve({ ok: false, code: null, stderr: "", stdout: "", reason: "stopped" });
      let child;
      try { child = spawnHidden(file, args, { stdio: ["ignore", "pipe", "pipe"], reapTree: true, ...(spawnImpl ? { spawnImpl } : {}) }); } catch (e) { return resolve({ ok: false, code: null, stderr: String(e?.message || e), stdout: "", reason: "failed" }); }
      const kill = treeKiller(child, killTree ? { killTree } : spawnImpl ? { killTree: async () => { child.kill?.(); } } : {});
      let stdout = ""; let stderr = ""; let reason = null; let quiet = null; let settled = false; let seen = -1;
      const stop = (why) => { if (reason || settled) return; reason = why; void kill(); };
      const beat = () => { if (!watch) return; clearTimeout(quiet); quiet = setTimeout(() => stop("stalled"), stallMs); };
      const limit = setTimeout(() => stop("timeout"), limitMs); const onAbort = () => stop("stopped");
      signal?.addEventListener("abort", onAbort, { once: true });
      const end = (code) => { if (settled) return; settled = true; clearTimeout(limit); clearTimeout(quiet); signal?.removeEventListener("abort", onAbort); resolve({ ok: code === 0 && !reason, code, stdout, stderr, ...(reason ? { reason } : {}) }); };
      child.stdout?.on("data", (c) => {
        const s = String(c); stdout = (stdout + s).slice(-OUT_KEEP);
        const us = [...s.matchAll(/out_time_(?:us|ms)=(\d+)/g)].at(-1); if (us && Number(us[1]) > seen) { seen = Number(us[1]); beat(); if (totalSec > 0) onProgress(Math.min(1, seen / 1e6 / totalSec)); } // only real progress counts as a sign of life
        const size = [...s.matchAll(/total_size=(\d+)/g)].at(-1); if (watch && size && Number(size[1]) >= outputMax) stop("too_large");
      });
      child.stderr?.on("data", (c) => { stderr = (stderr + String(c)).slice(-ERR_KEEP); });
      child.on("error", (e) => { stderr += String(e?.message || e); end(null); }); child.on("close", (code) => end(code));
      beat();
    });
  }

  /** Is FFmpeg here and can it write H.264? Looked up only when the user asks for something that needs it. */
  async function probe({ fresh = false, signal = null } = {}) {
    if (known && !fresh) return { ok: true, ...known };
    if (!spawnImpl && underTests() && find === findFfmpeg) return { ok: false, code: "ffmpeg_missing", reason: "FFmpeg is not looked up in tests" };
    const file = find(getSavedPath());
    if (!file) return { ok: false, code: "ffmpeg_missing", reason: getSavedPath() ? "The saved FFmpeg path does not work. Pick ffmpeg.exe again." : "FFmpeg was not found on this PC. Install it, or choose where ffmpeg.exe is." };
    const r = await run(file, ["-hide_banner", "-encoders"], { limitMs: 20_000, signal }); const v = await run(file, ["-hide_banner", "-version"], { limitMs: 20_000, signal });
    if (signal?.aborted) throw err(499, "stopped", "stopped");
    if (!r.ok) return { ok: false, code: "ffmpeg_broken", reason: "FFmpeg was found but does not start." };
    if (!/\blibx264\b/.test(r.stdout) && !/\blibx264\b/.test(r.stderr)) return { ok: false, code: "no_libx264", reason: "This FFmpeg cannot write H.264 video (libx264 is missing). Use a full FFmpeg build." };
    known = { path: file, x264: true, version: /ffmpeg version (\S{1,60})/.exec(v.stdout)?.[1] || "" };
    return { ok: true, ...known };
  }
  const need = async (signal = null) => { const p = await probe({ signal }); if (!p.ok) throw err(409, p.reason, p.code); return p.path; };
  const why = (r) => (r.reason === "stopped" ? "stopped" : r.reason === "stalled" ? "FFmpeg gave no sign of life for a minute and was ended" : r.reason === "timeout" ? "the export took too long and was ended" : r.reason === "too_large" ? "the finished file got too large and was removed" : `FFmpeg could not finish: ${String(r.stderr).trim().split("\n").at(-1)?.replace(/(?:[A-Za-z]:|(?<![\w.]))[\\/](?:[^\\/:*?"'<>|\r\n]+[\\/])*/g, "").slice(0, 200) || "unknown error"}`);

  async function info(file, { signal = null } = {}) {
    const r = await run(await need(signal), ["-nostdin", "-hide_banner", ...LOCAL, "-i", file], { limitMs: 30_000, signal }); // no output file: FFmpeg always ends with an error code here
    if (signal?.aborted) throw err(499, "stopped", "stopped");
    const m = parseMediaInfo(r.stderr);
    if (!m.hasVideo && !m.hasAudio) throw err(415, "FFmpeg cannot read this file", "unreadable");
    return m;
  }
  /**
   * Take the one FFmpeg slot. Whoever prepares a longer job claims it before the first wait, so a stop reaches the
   * preparation as well, and keeps it until the result is in the library. release() is safe to call twice.
   */
  function claim(label) {
    if (active) throw err(409, `${active.label} is still running`, "busy");
    const ac = new AbortController(); let finish; const done = new Promise((r) => { finish = r; });
    const slot = { label, signal: ac.signal, cancel: () => ac.abort(), done, release: () => { if (active === slot) active = null; finish(); } };
    active = slot; return slot;
  }
  /** One job at a time. `make(tmpFile)` gives the arguments; the finished temp file is checked, then handed back. */
  async function job({ label, make, tmp, totalSec = 0, limitMs, video = true, slot = null }) {
    if (slot && active !== slot) throw err(499, "stopped", "stopped");
    const mine = slot || claim(label); const { signal } = mine;
    try {
      const file = await need(signal); if (signal.aborted) throw err(499, "stopped", "stopped");
      const r = await run(file, make(tmp), { limitMs, signal, totalSec, watch: video });
      if (!r.ok) throw err(r.reason === "stopped" ? 499 : 502, why(r), r.reason || "failed");
      const st = fs.existsSync(tmp) ? fs.statSync(tmp) : null; if (!st?.size) throw err(502, "FFmpeg wrote an empty file", "empty");
      if (st.size >= (video ? outputMax : FRAME_MAX_BYTES)) throw err(502, "the finished file got too large and was removed", "too_large"); // -fs ends FFmpeg without an error
      const m = video ? await info(tmp, { signal }) : null;
      if (video && (!m.hasVideo || !(m.durationSec > 0))) throw err(502, "the finished file is not playable", "not_playable");
      return { file: tmp, bytes: st.size, info: m };
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } finally { if (!slot) mine.release(); }
  }
  return {
    probe, info, claim,
    forget: () => { known = null; },
    reel({ clips, tracks, width, height, fps, tmp, slot = null }) {
      if (!clips.length || clips.length > REEL_LIMITS.clips) throw err(400, `a reel has 1 to ${REEL_LIMITS.clips} clips`, "bad_reel");
      if (clips.some((c) => !(c.duration > 0) || c.duration > REEL_LIMITS.clipSec)) throw err(400, "every clip needs a length above zero", "bad_reel");
      const total = clips.reduce((s, c) => s + c.duration, 0); if (total > REEL_LIMITS.totalSec) throw err(400, "this reel is too long", "bad_reel");
      return job({ label: "The reel export", make: (out) => buildReelArgs({ clips, tracks, width, height, fps, out }).args, tmp, slot, totalSec: total, limitMs: exportLimitMs(total) });
    },
    resize: ({ file, width, height, durationSec, tmp, slot = null }) => job({ label: "The resize", make: (out) => buildResizeArgs({ file, width, height, out }), tmp, slot, totalSec: durationSec || 1, limitMs: exportLimitMs(durationSec || 600) }),
    frame: ({ file, at, tmp, slot = null }) => job({ label: "The frame grab", make: (out) => buildFrameArgs({ file, at, out }), tmp, slot, limitMs: 60_000, video: false }),
    active: () => (active ? 1 : 0),
    label: () => active?.label || null,
    async stopAll() { const a = active; if (!a) return; a.cancel(); await Promise.race([a.done, new Promise((r) => { const t = setTimeout(r, 5000); t.unref?.(); })]); },
  };
}
