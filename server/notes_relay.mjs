// v1.2.2 Draft-to-notes.md Relay. A cheap / fast worker structures the user's note; HMD (not the worker) appends it
// to <project>/notes.md as one timestamped markdown entry with an atomic temp-file + rename write. Entries start as
// "- [ ]" (pending); "Hand off notes.md to Queen" ticks them "- [x]" once the Queen has received them.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./state_store.mjs";

export const NOTES_FILE = "notes.md";
export const NOTES_HEADER = "# Notes\n\nDrafted with Hivemind Desktop (Draft to notes.md). Unticked entries are waiting for Queen Bee.\n";
export const HANDOFF_PROMPT = "Review notes.md and propose the next wave for planned.md";
export const NOTES_ATTACH_MAX = 64 * 1024;
const PENDING_RE = /^- \[ \] \*\*\d{4}-\d{2}-\d{2} \d{2}:\d{2}\*\*/;

export const notesPath = (projectPath) => path.join(projectPath, NOTES_FILE);
const pad = (n) => String(n).padStart(2, "0");
export function stamp(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }

function readText(file) { try { return fs.readFileSync(file, "utf8").replace(/^﻿/, ""); } catch (e) { if (e.code === "ENOENT") return null; throw e; } }

/** Deterministic markdown entry: "- [ ] **<stamp>** · <provider> — <note first line>" + indented details. */
export function formatNoteEntry({ note, answer = "", providerId = "", now = Date.now() } = {}) {
  const lines = String(note || "").replace(/\r\n?/g, "\n").trim().split("\n");
  const head = lines.shift().trim() || "(empty note)";
  const body = lines.map((l) => l.trimEnd());
  const ans = String(answer || "").replace(/\r\n?/g, "\n").trim();
  if (ans) body.push("", ...ans.split("\n").map((l) => l.trimEnd()));
  return [`- [ ] **${stamp(now)}** · ${providerId || "worker"} — ${head}`, ...body.map((l) => (l ? `  ${l}` : ""))].join("\n").replace(/\n+$/, "") + "\n";
}

/** Append one entry to <project>/notes.md (created with a header when missing). Returns { path, pending }. */
export function appendNote(projectPath, entry) {
  const file = notesPath(projectPath);
  const cur = readText(file);
  const base = cur == null ? NOTES_HEADER : cur;
  const sep = base.endsWith("\n\n") ? "" : (base.endsWith("\n") ? "\n" : "\n\n");
  writeFileAtomic(file, `${base}${sep}${entry}`);
  return { path: file, pending: countPending(readText(file)) };
}

export function countPending(text) { return String(text || "").split(/\r?\n/).filter((l) => PENDING_RE.test(l)).length; }

/** { exists, path, pending } for a project folder (never throws for a missing file). */
export function notesStatus(projectPath) {
  if (!projectPath) return { exists: false, path: null, pending: 0 };
  const file = notesPath(projectPath);
  let text = null;
  try { text = readText(file); } catch { text = null; }
  return { exists: text != null, path: file, pending: countPending(text) };
}

/** notes.md text for the hand-off prompt (capped). null when the file is missing. */
export function readNotesForHandoff(projectPath) {
  const text = readText(notesPath(projectPath));
  if (text == null) return null;
  return text.length > NOTES_ATTACH_MAX ? `${text.slice(0, NOTES_ATTACH_MAX)}\n…[notes.md truncated at 64 KB]` : text;
}

/** Tick every pending entry ("- [ ]" -> "- [x]") after the Queen received them. Returns how many were ticked. */
export function markHandedOff(projectPath) {
  const file = notesPath(projectPath);
  const text = readText(file);
  if (text == null) return 0;
  let n = 0;
  const out = text.split("\n").map((l) => (PENDING_RE.test(l.replace(/\r$/, "")) ? (n++, l.replace("- [ ]", "- [x]")) : l)).join("\n");
  if (n) writeFileAtomic(file, out);
  return n;
}
