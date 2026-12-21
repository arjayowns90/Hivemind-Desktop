// v2.1.7 live bee activity + stall visibility. PURE (no DOM, no timers, importable in Node): shared by the server
// (orchestrator activity tracker, Queen Bee Board context, worker records) and the web UI (Bees panel), so both sides
// use ONE stall threshold, ONE text sanitizer and ONE duration format. Lives in web/ because the UI can only import
// files under web/ (same shared-module pattern as web/address_bar.js and web/import_text.js).

import { beeLiveLine, BEE_LIVE_IDLE } from "./bee_live_status.js";

/**
 * Quiet time before a running bee is flagged as possibly stalled. CLIs stream a text / tool event every few seconds
 * while they work, so 2 minutes of silence means a long silent command or a hang, and it still warns well before the
 * 360 s worker silence watchdog (safety.workerStallSec) kills the run.
 */
export const WORKER_STALL_SEC = 120;
/** Max length of the one-line "current step" text. */
export const ACTIVITY_TEXT_MAX = 160;
/** Server: rewrite the persisted worker record at most this often per bee (live updates ride on worker_event). */
export const ACTIVITY_PERSIST_MS = 60_000;
const TAIL_MAX = 1200;

// CSI (ESC [ ... final), OSC (ESC ] ... BEL / ESC \), other 2-char ESC sequences, and bare 8-bit CSI.
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
// C0 / C1 controls (tabs and newlines are handled by the whitespace collapse) plus zero-width / bidi marks.
const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

/** Strip ANSI + control chars and collapse whitespace into one plain line ("" for null / non-strings). */
export function stripTerminalNoise(raw) {
  if (raw == null) return "";
  return String(raw).replace(ANSI_RE, "").replace(/\r/g, "\n").replace(CTRL_RE, "").replace(/\s+/g, " ").trim();
}

/** True for lines with no real content: separators, spinner / progress glyphs, bare punctuation or numbers. */
export function isNoiseLine(line) {
  const s = String(line || "").trim();
  if (!s) return true;
  // fewer than 2 letters: "-----", "...", "⠋", "42%", "[####   ]", "> x"
  return s.replace(/[^\p{L}]/gu, "").length < 2;
}

/** Clean, single-line, capped activity text; "" when the input is blank / noise only. */
export function sanitizeActivityText(raw, max = ACTIVITY_TEXT_MAX) {
  const s = stripTerminalNoise(raw);
  if (isNoiseLine(s)) return "";
  const n = Math.max(2, Number(max) || ACTIVITY_TEXT_MAX);
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}

/** The last meaningful line of a multi-line chunk (newest real output wins), sanitized; "" when none. */
export function lastMeaningfulLine(text, max = ACTIVITY_TEXT_MAX) {
  const lines = String(text ?? "").replace(ANSI_RE, "").split(/\r\n|\r|\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = sanitizeActivityText(lines[i], max);
    if (s) return s;
  }
  return "";
}

/** Fresh tracker state for one run. */
export function createActivityState(now = Date.now()) {
  return { startedAt: now, lastActivityAt: now, lastActivityText: "", textTail: "", persistedAt: 0 };
}

/**
 * Record one runner event (worker_event payload `event`). EVERY event refreshes lastActivityAt (the process is
 * producing output); only events with real content change lastActivityText. Tool lines reuse the Bees panel's
 * privacy-safe wording (file basenames only; never shell command text, URLs or search patterns).
 * Returns true when lastActivityText changed.
 */
export function noteActivity(state, ev, now = Date.now()) {
  if (!state || !ev || typeof ev !== "object") return false;
  state.lastActivityAt = now;
  const type = String(ev.type || "").toLowerCase();
  let text = "";
  if (type === "text" && typeof ev.text === "string") {
    state.textTail = (state.textTail + ev.text).slice(-TAIL_MAX); // streamed deltas: a line may span several events
    text = lastMeaningfulLine(state.textTail);
  } else if (type === "tool") {
    state.textTail = "";
    const line = beeLiveLine(ev);
    text = line === BEE_LIVE_IDLE ? sanitizeActivityText(`Using ${String(ev.name || "a tool").slice(0, 40)}`) : line;
  } else if (type === "stderr" || type === "raw") {
    text = lastMeaningfulLine(ev.text) ? "Running command…" : "";
  } else if (type === "status") {
    text = lastMeaningfulLine(ev.text);
  } else if (type === "error") {
    text = lastMeaningfulLine(ev.text) ? "Hit an error" : "";
  } else if (type === "thinking" || type === "reasoning") {
    text = "Thinking…";
  }
  if (!text || text === state.lastActivityText) return false;
  state.lastActivityText = text;
  return true;
}

/** Server throttle: should the persisted worker record be refreshed now? (always true for the first write) */
export function shouldPersistActivity(state, now = Date.now(), everyMs = ACTIVITY_PERSIST_MS) {
  return Boolean(state) && (!state.persistedAt || now - state.persistedAt >= everyMs);
}

const ms = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** { elapsedSec, idleSec, stalled } for a record with startedAt / lastActivityAt (epoch ms). idleSec null = unknown. */
export function activityTiming(w, now = Date.now(), stallSec = WORKER_STALL_SEC) {
  const started = ms(w?.startedAt);
  const last = ms(w?.lastActivityAt) || started;
  const elapsedSec = started ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
  const idleSec = last ? Math.max(0, Math.floor((now - last) / 1000)) : null;
  return { elapsedSec, idleSec, stalled: isStalled(idleSec, stallSec) };
}

/** Stall rule: quiet for at least `stallSec` seconds (unknown idle time is never a stall). */
export function isStalled(idleSec, stallSec = WORKER_STALL_SEC) {
  return typeof idleSec === "number" && Number.isFinite(idleSec) && idleSec >= stallSec;
}

/** 45s · 3m 05s · 1h 02m (same shape as the Bees panel timers). */
export function fmtSecs(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`;
}

/** Short UI label: "last active 12s ago" / "quiet 2m 05s — may be stalled" / "" when unknown. */
export function idleLabel(idleSec, stallSec = WORKER_STALL_SEC) {
  if (typeof idleSec !== "number" || !Number.isFinite(idleSec)) return "";
  return isStalled(idleSec, stallSec) ? `No output for ${fmtSecs(idleSec)} — may be stalled` : `last active ${fmtSecs(idleSec)} ago`;
}

/**
 * One compact Queen Bee Board line for a running bee:
 * `- Fix bee 2 [w_x] running 4m 12s · last activity 8s ago · now: Editing app.js`
 * A stalled bee reads `· STALLED (no output for 2m 05s)`.
 */
export function formatWorkerActivityLine(b, now = Date.now(), stallSec = WORKER_STALL_SEC) {
  const { elapsedSec, idleSec, stalled } = activityTiming(b, now, stallSec);
  const name = sanitizeActivityText(b?.name || "bee", 32) || "bee";
  const quiet = idleSec == null ? "last activity unknown"
    : stalled ? `STALLED (no output for ${fmtSecs(idleSec)})` : `last activity ${fmtSecs(idleSec)} ago`;
  const text = sanitizeActivityText(b?.lastActivityText || "", 100);
  return `- ${name} [${String(b?.id || "?").slice(0, 48)}] running ${fmtSecs(elapsedSec)} · ${quiet}${text ? ` · now: ${text}` : ""}`;
}

/**
 * v2.4 Wave C3: AI Head cue for one live worker_event. Every tool call (reading / searching / inspecting files, running a
 * command, browsing) maps to "reading" and fires the head's tool pulse; plain text / thinking deltas return null (the
 * thread's busy state already shows "thinking"). Pure, so the mapping is unit-tested.
 */
export const HEAD_READING_HOLD_MS = 2500;
export function headCueForEvent(ev) {
  if (!ev || typeof ev !== "object") return null;
  const type = String(ev.type || "").toLowerCase();
  if (type !== "tool") return null;
  const name = String(ev.name ?? "").trim();
  return name ? "reading" : null;
}
