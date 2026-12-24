// v2.8.4 (HST-12) Tool cooldowns: limits that have nothing to do with a model's weekly / 5h quota bars.
//  - nano_banana: Antigravity's own image tool. It has its own limit and reports it only when a picture fails, so a
//    cooldown is recorded ONLY from an image run on the Gemini seat that made no picture and failed with a quota error.
//    Words such as "429" in a chat, in code or in a finished coding run never count. An error that does not name the image
//    tool may be Gemini's text quota, so that is noted as usual too. A picture that was made ends the cooldown.
//  - local_image: the generator on this PC. It has no limit; "busy" is always read live and never saved.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const COOLDOWN_MIN_MS = 60_000;
export const COOLDOWN_MAX_MS = 24 * 3600_000;
export const COOLDOWN_FALLBACK_MS = 5 * 3600_000;

const QUOTA_ERROR_RE = /\b429\b|resource[_ ]exhausted|resource\s+has\s+been\s+exhausted|quota\s+(?:exceeded|exhausted|reached|limit)|(?:exceeded|exhausted|reached|hit)\s+(?:your|the|its|my)\s+(?:[\w-]+\s+){0,4}(?:quota|limit)|rate[- ]?limit(?:ed|s)?\b|too\s+many\s+requests|usage\s+limit|capacity\s+(?:cap|limit|exhausted|exceeded|reached)/i;
/** Words of a finished run prove less than an error line: a number ("house number 429") or "hit the limit" alone is no limit. */
const LIMIT_WORDS_RE = /\b(?:http|status|error|code)[\s:=#(]{0,3}(?:code\s*)?429\b|\b429\b[\s:()-]{0,3}(?:too\s+many|resource|rate|quota|error)|resource[_ ]exhausted|too\s+many\s+requests|quota\s+(?:was\s+|is\s+|has\s+been\s+)?(?:exceeded|exhausted|reached)|(?:exceeded|exhausted|reached|hit)\s+(?:your|the|its|my|an?)\s+(?:[\w-]+\s+){0,3}(?:quota|(?:usage|rate|daily|hourly|request|api|image|generation)\s+limits?)|rate[- ]?limited\b|rate[- ]?limit\s+(?:was\s+|is\s+)?(?:exceeded|reached|hit)|capacity\s+(?:cap|exhausted|exceeded|reached)/i;
const FAILED_RE = /\b(?:fail(?:ed|s|ure|ing)?|errors?|errored|unable|(?:could|can|was|were|did|does|do)\s*(?:not|n['’]t)|cannot|unavailable|blocked|denied|rejected|refused|unsuccessful|try\s+again|retry|resets?\s+(?:in|at)|cool(?:ing|s)?[\s-]?down)\b/i;
const DENIED_RE = /\b(?:not|no|never|without|none|\w+n['’]t)\b/i;
const SUPPOSED_RE = /\b(?:if|when|whenever|unless|in\s+case|would|might|should|avoid)\b/i;
/** "Here is the poster that says HTTP 429": the picture was made and the words are on it. */
const MADE_RE = /\b(?:here(?:['’]s|\s+is|\s+are)|i(?:['’]ve|\s+have)?\s+(?:drew|drawn|made|created|painted|generated|rendered|saved|added|designed))\b/i;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const PART = String.raw`\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
/** One part directly followed by the next digit ("4h21m") is allowed, so the "no letter behind" rule is per unit. */
const SPAN = String.raw`(${PART}(?:[\s,]*(?:and\s+)?${PART})*)`;
const WAIT_RE = new RegExp(String.raw`\b(?:resets?|retry(?:delay)?|try\s+again|available|wait|cool(?:s|ing)?[\s-]?down)\b[^\n\d]{0,32}${SPAN}`, "i");
const COMPACT_RE = new RegExp(String.raw`(?:^|[^\w.])~?\s*(\d+\s*h(?:ours?|rs?)?\s*\d+\s*m(?:in(?:ute)?s?)?)(?![a-z])`, "i");
const ISO_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;

const spanMs = (s) => { let ms = 0; for (const [, n, u] of String(s).matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * UNIT_MS[u.toLowerCase()]; return ms; };

/** Milliseconds until the limit named in an error ends, or null when it names none. */
export function parseCooldownMs(text, nowMs = Date.now()) {
  const s = String(text || "");
  const until = (t) => (Number.isFinite(t) && t > nowMs ? t - nowMs : null);
  const header = /\bretry[-_ ]?after\b["']?[ \t]*[:=][ \t]*["']?([^\r\n"']+)/i.exec(s)?.[1]?.trim();
  if (header) {
    const num = /^(\d+(?:\.\d+)?)(?![\d.]*\s*[a-z-])/i.exec(header);
    if (num && Number(num[1]) > 0) return Number(num[1]) * 1000;
    const date = /^[A-Z][a-z]{2},/.test(header) ? until(Date.parse(header.replace(/(GMT|UTC).*$/, "$1"))) : null;
    if (date) return date;
  }
  const wait = WAIT_RE.exec(s); if (wait && spanMs(wait[1]) > 0) return spanMs(wait[1]);
  const iso = ISO_RE.exec(s); const at = iso ? until(Date.parse(iso[1])) : null; if (at) return at;
  const compact = COMPACT_RE.exec(s); if (compact && spanMs(compact[1]) > 0) return spanMs(compact[1]);
  return null;
}

/** An answer without its code: fenced blocks and `inline code` say nothing about what happened to this run. */
const withoutCode = (t) => String(t || "").replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/`[^`\n]*`/g, " ");

const ABOUT_IMAGES_RE = /\b(?:images?|pictures?|imagen|nano[\s_-]?banana|generate_image|image_gen\w*)\b/i;

/**
 * The sentence of an answer that reports a limit, with the failure beside it, or null. A question, a denial ("I haven't hit
 * the limit"), a condition and a sentence about the finished picture say nothing.
 */
function limitInProse(text) {
  const all = withoutCode(text).slice(-3000).split(/(?<=[.!?])\s+|\n+/).filter((x) => x.trim());
  for (const [i, line] of all.entries()) {
    if (line.trim().endsWith("?") || MADE_RE.test(line)) continue;
    const said = line.split(/[,;:]\s|\s[–—-]\s|\b(?:because|since|so|but|and|as)\b/i);
    // cut only where the limit itself stays whole ("error: 429" is one thing)
    const part = said.find((x) => LIMIT_WORDS_RE.test(x)) || (LIMIT_WORDS_RE.test(line) ? line : null);
    if (!part) continue;
    const before = part.slice(0, LIMIT_WORDS_RE.exec(part).index);
    if (DENIED_RE.test(before) || SUPPOSED_RE.test(before)) continue;
    const near = [all[i - 1], line, all[i + 1]].filter((x) => x && !x.trim().endsWith("?")).join(" ");
    if (FAILED_RE.test(near)) return near;
  }
  return null;
}

/**
 * -> { text, image } | null: the quota error of a run that made no picture. res = a runner result ({ ok, error, stderr, steps,
 * text }). What the CLI itself reports comes first; its answer is read last, without code. image: the limit belongs to the
 * image tool (its own step failed, the line names pictures, or the text model still answered), not to Gemini's text quota.
 */
function quotaEvidence(res) {
  if (!res || res.stopped || res.userStopped) return null;
  const steps = Array.isArray(res.steps) ? res.steps : []; const said = (x) => String(x?.text || x?.detail || "");
  const limit = res.ok ? LIMIT_WORDS_RE : QUOTA_ERROR_RE; // the run went on: a number inside a failed call is not enough
  const tool = steps.filter((x) => x?.isError === true && /image|banana/i.test(String(x?.name || ""))).map(said).join("\n");
  if (limit.test(tool)) return { text: tool, image: true };
  const own = [res.error, res.ok ? "" : String(res.stderr || "").slice(-4000), ...steps.filter((x) => x?.type === "error").map(said)].filter(Boolean).join("\n");
  if (limit.test(own)) return { text: own, image: own.split(/\r?\n/).some((l) => limit.test(l) && ABOUT_IMAGES_RE.test(l)) };
  const answer = limitInProse(res.text);
  return answer ? { text: answer, image: res.ok === true || ABOUT_IMAGES_RE.test(answer) } : null;
}
/** The quota error of an image run that made no picture, or null. */
export function imageQuotaEvidence(res, { imageProduced = false } = {}) {
  if (!res || imageProduced || res.stopped || res.userStopped) return null;
  return quotaEvidence(res)?.text || null;
}
/** Is that error the image tool's own limit? Otherwise it may be Gemini's text quota, which is then noted as for any other run. */
export const isImageToolLimit = (res) => quotaEvidence(res)?.image === true;

const IMAGE_END_RE = /\.(?:png|jpe?g|webp)(?!\w|\.\w)/gi;
/** The file names a text may mean by one ".png": from the last drive or file:// start (spaces allowed), else from any word before it. */
function namesBefore(seg) {
  const starts = [...seg.matchAll(/file:\/\/|(?<![A-Za-z])[A-Za-z]:[\\/]/gi)]; const out = [];
  const link = starts.findLast((x) => x[0].length > 3);
  if (link) out.push(seg.slice(link.index)); // S: inside file:///S:/... belongs to the link
  else if (starts.length) out.push(seg.slice(starts.at(-1).index));
  const words = [...seg.matchAll(/(?:^|[\s()[\]{}'"`<>|*=,;:])(?=[^\s])/g)].slice(-10).reverse();
  for (const w of words) out.push(seg.slice(w.index + w[0].length));
  return out;
}
/** A named file as an absolute local path, or null. Network paths are judged by their text: looking would contact that host. */
function localFile(name, cwd) {
  let f = name.trim();
  if (/^file:/i.test(f)) {
    if (!/^file:\/\/\/(?!\/)/i.test(f)) return null;
    try { if (/^[\\/]{2}/.test(decodeURIComponent(f.slice(8)))) return null; f = fileURLToPath(f.replace(/[#?]/g, encodeURIComponent)); } catch { return null; }
  }
  if (!f || /["<>|*?`]/.test(f) || /^[\\/]{2}/.test(f)) return null;
  return path.isAbsolute(f) ? f : cwd ? path.resolve(cwd, f) : null;
}
/** Did this reply name a picture that is really there and is newer than the run? Relative names count from `cwd`. */
export function replyHasFreshImage(text, { cwd = null, sinceMs = 0 } = {}) {
  const seen = new Set(); let from = 0; let pictures = 0; const s = String(text || "");
  for (const m of s.matchAll(IMAGE_END_RE)) {
    if (++pictures > 40) break;
    const end = m.index + m[0].length; const seg = s.slice(Math.max(from, end - 600), end).split(/[\r\n]/).at(-1); from = end;
    for (const name of namesBefore(seg)) {
      const file = localFile(name, cwd);
      if (!file || seen.has(file)) continue; seen.add(file);
      try { const st = fs.statSync(file); if (st.isFile() && st.size > 0 && st.mtimeMs >= sinceMs - 2000) return true; } catch { /* only mentioned */ }
    }
  }
  return false;
}

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
/** The saved part, whatever is on disk (a damaged value starts empty; "busy" is never part of it). */
export function normalizeToolCooldowns(raw) {
  const n = raw?.nano_banana && typeof raw.nano_banana === "object" ? raw.nano_banana : {};
  return {
    nano_banana: {
      resetsAt: num(n.resetsAt), estimated: n.estimated === true, windowStartedAt: num(n.windowStartedAt), imagesObserved: Math.floor(num(n.imagesObserved)),
      lastError: typeof n.lastError === "string" ? n.lastError.slice(0, 240) : "", updatedAt: num(n.updatedAt),
    },
    local_image: { imagesGenerated: Math.floor(num(raw?.local_image?.imagesGenerated)) },
  };
}

/**
 * deps: store (state + saveRows), emit(type, data), getLocalImage() -> the generator's live status, scrub(text).
 * now / setTimer / clearTimer are for tests.
 */
export function createToolCooldowns({ store, emit = () => {}, getLocalImage = () => null, scrub = (s) => s, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t) }) {
  let timer = null; let closed = false;
  const seenRuns = new Set(); // one run counts once, however often it is reported
  const firstReport = (runId) => { if (!runId) return true; if (seenRuns.has(runId)) return false; seenRuns.add(runId); if (seenRuns.size > 500) seenRuns.delete(seenRuns.values().next().value); return true; };
  let state = normalizeToolCooldowns(store.state.toolCooldowns);
  const nano = () => state.nano_banana;
  let coolingSince = nano().updatedAt;
  const windowOpen = () => { const t = nano().windowStartedAt; return t > 0 && t <= now() && now() - t < COOLDOWN_FALLBACK_MS; };
  /** When the saved values stop being true: the cooldown's end, else the end of the observation window (0 = nothing runs). */
  const dueAt = () => nano().resetsAt || (nano().windowStartedAt ? nano().windowStartedAt + COOLDOWN_FALLBACK_MS : 0);

  const save = () => { store.state.toolCooldowns = state; try { store.saveRows({ kv: ["toolCooldowns"] }); } catch { /* locked disk: kept in memory, the next save writes it */ } };
  const publish = () => { if (!closed) emit("tool_cooldowns", snapshot()); };
  const cooling = () => nano().resetsAt > now();

  function snapshot() {
    const n = nano(); const cool = cooling();
    let l = null; try { l = getLocalImage(); } catch { l = null; }
    return {
      at: now(),
      nano_banana: { status: cool ? "cooling_down" : "ready", resetsAt: cool ? n.resetsAt : null, estimated: cool && n.estimated, imagesObserved: windowOpen() ? n.imagesObserved : 0, lastError: cool ? n.lastError : "", updatedAt: n.updatedAt || null },
      local_image: { status: l?.state || "not_configured", enabled: l?.enabled !== false, queueLength: l?.queueLength || 0, modelLabel: l?.modelLabel || null, error: l?.missing ? null : l?.error || null, imagesGenerated: state.local_image.imagesGenerated },
    };
  }
  const ended = () => { state = { ...state, nano_banana: { ...normalizeToolCooldowns(null).nano_banana, updatedAt: now() } }; };
  function arm() {
    if (timer) { clearTimer(timer); timer = null; }
    if (closed || !dueAt()) return;
    timer = setTimer(() => {
      timer = null;
      if (dueAt() > now()) { arm(); return; } // the PC slept or the clock moved
      ended(); save(); publish();
    }, Math.max(0, Math.min(COOLDOWN_MAX_MS, dueAt() - now())));
    timer?.unref?.();
  }
  function startCooldown(ms, { estimated, error = "" }) {
    const wait = Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, ms));
    const line = String(scrub(error)).split(/\r?\n/).map((l) => l.trim()).find((l) => QUOTA_ERROR_RE.test(l)) || "";
    state = { ...state, nano_banana: { ...nano(), resetsAt: now() + wait, estimated, lastError: line.replace(/(?:[A-Za-z]:)?[\\/][^\s'"]+/g, "(path)").slice(0, 240), updatedAt: now() } };
    coolingSince = now(); save(); arm(); publish();
    return true;
  }

  /**
   * One finished image run. providerId = the seat that ran it; anything but the Gemini seat (API keys included) is ignored.
   * A picture that was made ends a cooldown, unless its run started before that cooldown (startedAt, when known).
   * -> "image" | "cooldown" | null. A known reset time is never pushed back by another error; an estimate may be replaced by a real time.
   */
  function noteImageRun({ providerId, res, imageProduced = false, runId = null, startedAt = null } = {}) {
    if (String(providerId || "") !== "gemini") return null;
    if (imageProduced) {
      if (!firstReport(runId)) return null;
      const works = cooling() && (startedAt == null || startedAt >= coolingSince); // it paints again, whatever the estimate said
      const n = nano(); const open = windowOpen();
      state = { ...state, nano_banana: { ...n, ...(works ? { resetsAt: 0, estimated: false, lastError: "" } : {}), windowStartedAt: open ? n.windowStartedAt : now(), imagesObserved: open ? n.imagesObserved + 1 : 1, updatedAt: now() } };
      save(); arm(); publish();
      return "image";
    }
    const evidence = imageQuotaEvidence(res);
    if (!evidence) return null;
    if (!firstReport(runId)) return null;
    const ms = parseCooldownMs(evidence, now());
    if (cooling() && (ms == null || !nano().estimated)) return null;
    startCooldown(ms ?? COOLDOWN_FALLBACK_MS, { estimated: ms == null, error: evidence });
    return "cooldown";
  }

  /** The user's own button: "clear" ends the cooldown, "mark" starts one (5 hours unless `minutes` says otherwise). */
  function reset({ tool = "nano_banana", action = "clear", minutes = null } = {}) {
    if (tool !== "nano_banana") throw Object.assign(new Error("only nano_banana has a cooldown"), { status: 400 });
    if (action === "clear") { ended(); save(); arm(); publish(); return snapshot(); }
    if (action !== "mark") throw Object.assign(new Error("action must be clear or mark"), { status: 400 });
    if (minutes != null && !(Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440)) throw Object.assign(new Error("minutes must be 1 to 1440"), { status: 400 });
    startCooldown(minutes == null ? COOLDOWN_FALLBACK_MS : minutes * 60_000, { estimated: minutes == null });
    return snapshot();
  }

  if (nano().resetsAt > now() + COOLDOWN_MAX_MS) { state = { ...state, nano_banana: { ...nano(), resetsAt: now() + COOLDOWN_MAX_MS } }; save(); } // damaged, or the clock was set back
  if (nano().windowStartedAt > now()) { state = { ...state, nano_banana: { ...nano(), windowStartedAt: 0, imagesObserved: 0 } }; save(); }
  if (dueAt() && dueAt() <= now()) { ended(); save(); } // it ran out while the app was closed
  arm();
  return {
    snapshot, publish, noteImageRun, reset, isCooling: cooling,
    noteLocalImageSuccess() { state = { ...state, local_image: { imagesGenerated: state.local_image.imagesGenerated + 1 } }; save(); publish(); },
    close() { closed = true; if (timer) clearTimer(timer); timer = null; },
  };
}
