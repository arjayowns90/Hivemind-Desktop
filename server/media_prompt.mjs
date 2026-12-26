// Media Studio prompt compiler (v2.11.0). Pure: no files, no network, no clock. One shot, the project's bible and an
// optional motion sketch go in; a portable prompt that can be pasted into any image or video tool comes out.

const str = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").replace(/\r\n?/g, "\n").trim().slice(0, max) : "");
const line = (v, max) => str(v, max * 2).replace(/\s+/g, " ").slice(0, max).trim();
const ID_RE = /^[\w-]{1,80}$/;
const ids = (v, max) => [...new Set((Array.isArray(v) ? v : []).filter((x) => typeof x === "string" && ID_RE.test(x)))].slice(0, max);
const idOrNull = (v) => (typeof v === "string" && ID_RE.test(v) ? v : null);

/** The Director controls. "" always means "not set": nothing is written into the prompt for it. */
export const DIRECTOR = Object.freeze({
  shotSize: ["extreme wide shot", "wide shot", "full shot", "medium shot", "medium close-up", "close-up", "extreme close-up", "insert shot"],
  angle: ["eye level", "low angle", "high angle", "overhead", "dutch angle", "over the shoulder", "point of view"],
  movement: ["locked-off camera", "slow push in", "slow pull back", "pan left", "pan right", "tilt up", "tilt down", "tracking shot", "orbit left", "orbit right", "crane up", "crane down", "handheld"],
  lens: ["14mm ultra wide", "24mm wide", "35mm", "50mm", "85mm portrait", "135mm telephoto", "macro"],
  lighting: ["soft daylight", "golden hour", "blue hour", "overcast", "hard sunlight", "neon night", "candlelight", "studio three-point", "silhouette backlight"],
  mood: ["calm", "tense", "joyful", "mysterious", "melancholic", "epic", "playful", "ominous"],
  speed: ["slow motion", "natural speed", "time-lapse"],
});
export const ASPECTS = Object.freeze({ "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080], "4:3": [1440, 1080], "21:9": [2520, 1080] });
export const SHOT_STATUSES = Object.freeze(["draft", "ready", "done"]);
export const PROMPT_TARGETS = Object.freeze({ kling: 2500, higgsfield: 2500, comfy: 4000, plain: 6000 });
const DURATION = Object.freeze([1, 60]);
const HEX_RE = /^#[0-9a-f]{6}$/i;
const INK = Object.freeze({ "#ef4444": "red", "#f5b301": "amber", "#38bdf8": "blue", "#ffffff": "white" });

const unit = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 1e4) / 1e4)) : 0; };
/** Editable motion sketch data (same shape as web/image_annotator.js), bounded so one shot can never grow without limit. */
export function normalizeSketch(raw) {
  if (!raw || typeof raw !== "object") return { strokes: [], comments: [], frameId: null, guideId: null };
  const strokes = (Array.isArray(raw.strokes) ? raw.strokes : []).slice(0, 200)
    .filter((s) => ["pen", "arrow", "box"].includes(s?.tool) && Array.isArray(s.points) && s.points.length)
    .map((s, i) => ({ tool: s.tool, color: INK[s.color] ? s.color : "#ef4444", points: s.points.slice(0, 600).map((p) => ({ x: unit(p?.x), y: unit(p?.y) })), seq: Number.isFinite(Number(s.seq)) ? Number(s.seq) : i + 1 }));
  const comments = (Array.isArray(raw.comments) ? raw.comments : []).slice(0, 40)
    .map((c, i) => ({ id: idOrNull(c?.id) || `c${i + 1}`, x: unit(c?.x), y: unit(c?.y), text: str(c?.text, 400), color: INK[c?.color] ? c.color : "#ef4444", seq: Number.isFinite(Number(c?.seq)) ? Number(c.seq) : i + 1 }))
    .filter((c) => c.text);
  return { strokes, comments, frameId: idOrNull(raw.frameId), guideId: idOrNull(raw.guideId) };
}

const EMPTY_SHOT = Object.freeze({
  title: "", action: "", subject: "", setting: "", style: "", dialogue: "", negative: "", notes: "",
  shotSize: "", angle: "", movement: "", lens: "", lighting: "", mood: "", speed: "",
  aspect: "16:9", durationSec: 5, characterIds: [], paletteId: null, startFrameId: null, endFrameId: null, refIds: [],
  takeIds: [], selectedTakeId: null, voiceId: null, trimStart: 0, trimEnd: null, status: "draft", sketch: normalizeSketch(null),
});
const TEXT = Object.freeze({ title: 120, action: 2000, subject: 600, setting: 600, style: 400, dialogue: 1200, negative: 600, notes: 2000 });
const seconds = (v, lo, hi, dflt) => { const n = Number(v); return v !== null && v !== "" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n * 100) / 100)) : dflt; };

/** A whole, bounded shot from anything: unknown fields are dropped, a wrong value keeps what `base` had. */
export function normalizeShot(raw = {}, base = EMPTY_SHOT) {
  const r = raw && typeof raw === "object" ? raw : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(r, k);
  const out = { ...EMPTY_SHOT, ...base };
  for (const [k, max] of Object.entries(TEXT)) if (has(k) && typeof r[k] === "string") out[k] = k === "title" ? line(r[k], max) : str(r[k], max);
  for (const [k, list] of Object.entries(DIRECTOR)) if (has(k)) {
    const v = line(r[k], 60).toLowerCase();
    if (v === "" || list.includes(v)) out[k] = v;
  }
  if (has("aspect") && Object.hasOwn(ASPECTS, String(r.aspect))) out.aspect = r.aspect;
  if (has("durationSec")) out.durationSec = seconds(r.durationSec, ...DURATION, out.durationSec);
  if (has("characterIds")) out.characterIds = ids(r.characterIds, 8);
  if (has("refIds")) out.refIds = ids(r.refIds, 8);
  if (has("takeIds")) out.takeIds = ids(r.takeIds, 200);
  for (const k of ["paletteId", "startFrameId", "endFrameId", "selectedTakeId", "voiceId"]) if (has(k)) out[k] = idOrNull(r[k]);
  if (has("trimStart")) out.trimStart = seconds(r.trimStart, 0, 36_000, 0);
  if (has("trimEnd")) out.trimEnd = seconds(r.trimEnd, 0, 36_000, null);
  if (has("status") && SHOT_STATUSES.includes(r.status)) out.status = r.status;
  if (has("sketch")) out.sketch = normalizeSketch(r.sketch);
  return out;
}

export const BIBLE_KINDS = Object.freeze(["character", "palette", "workflow"]);
/** One bible row: a character (looks, outfit, reference pictures) or a palette (named, lockable hex colors). */
export function normalizeBibleEntry(kind, raw = {}, base = {}) {
  const r = raw && typeof raw === "object" ? raw : {};
  const pick = (k, max, one = false) => (typeof r[k] === "string" ? (one ? line(r[k], max) : str(r[k], max)) : base[k] || "");
  if (kind === "character")
    return { name: pick("name", 80, true), look: pick("look", 1200), outfit: pick("outfit", 600), voice: pick("voice", 200), avoid: pick("avoid", 400), refIds: Array.isArray(r.refIds) ? ids(r.refIds, 8) : base.refIds || [], locked: typeof r.locked === "boolean" ? r.locked : base.locked === true };
  if (kind === "palette") {
    const colors = Array.isArray(r.colors) ? r.colors.slice(0, 12).filter((c) => HEX_RE.test(String(c?.hex || ""))).map((c) => ({ hex: String(c.hex).toLowerCase(), name: line(c.name, 40) })) : base.colors || [];
    return { name: pick("name", 80, true), use: pick("use", 400), colors, locked: typeof r.locked === "boolean" ? r.locked : base.locked === true };
  }
  throw Object.assign(new Error("unknown bible entry type"), { status: 400 });
}

// ==== Motion sketch -> words ====
const col = (x) => (x < 1 / 3 ? "left" : x > 2 / 3 ? "right" : "center");
const rowOf = (y) => (y < 1 / 3 ? "top" : y > 2 / 3 ? "bottom" : "middle");
export const placeWord = (p) => { const c = col(p.x); const r = rowOf(p.y); return r === "middle" ? (c === "center" ? "the center" : `the ${c} side`) : c === "center" ? `the ${r}` : `the ${r} ${c}`; };
/** Screen direction of a drag: y grows downward. */
export function directionWord(a, b) {
  const dx = b.x - a.x; const dy = b.y - a.y;
  if (Math.hypot(dx, dy) < 0.02) return "in place";
  const h = dx > 0 ? "right" : "left"; const v = dy > 0 ? "down" : "up";
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  return ax > ay * 2 ? h : ay > ax * 2 ? v : `${v} and ${h}`;
}
/** The arrows, paths, boxes and comments of a sketch as numbered notes, in the order they were drawn. */
export function sketchNotes(sketch) {
  const s = normalizeSketch(sketch);
  const items = [
    ...s.strokes.map((k) => {
      const a = k.points[0]; const b = k.points[k.points.length - 1]; const ink = INK[k.color];
      if (k.tool === "arrow") return { seq: k.seq, text: `${ink} arrow: move ${directionWord(a, b)}, from ${placeWord(a)} to ${placeWord(b)}` };
      if (k.tool === "box") return { seq: k.seq, text: `${ink} box: keep the focus on ${placeWord({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })}` };
      return { seq: k.seq, text: `${ink} path: follow the drawn line, ending ${directionWord(a, b)} at ${placeWord(b)}` };
    }),
    ...s.comments.map((c) => ({ seq: c.seq, text: `at ${placeWord(c)}: ${c.text.replace(/\s+/g, " ")}` })),
  ].sort((x, y) => x.seq - y.seq);
  return items.slice(0, 40).map((x) => x.text);
}

// ==== The compiler ====
const sentence = (s) => { const t = String(s || "").trim(); return !t ? "" : /[.!?]$/.test(t) ? t : `${t}.`; };
/** Cut at a sentence or word end, never in the middle of a word. */
function fit(text, max) {
  if (text.length <= max) return { text, cut: false };
  const head = text.slice(0, max);
  const at = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(". ") + 1, head.lastIndexOf(" "));
  return { text: head.slice(0, at > max * 0.5 ? at : max).trim(), cut: true };
}

/**
 * One portable prompt. Missing characters or palettes are reported, never invented.
 * -> { prompt, negative, target, truncated, missing: [ids], notes: [motion notes], settings: { aspect, width, height, durationSec } }
 */
export function compileShot({ shot, characters = [], palettes = [], target = "plain" } = {}) {
  const s = normalizeShot(shot);
  const t = Object.hasOwn(PROMPT_TARGETS, target) ? target : "plain";
  const missing = [];
  const cast = s.characterIds.map((id) => characters.find((c) => c.id === id) || (missing.push(id), null)).filter(Boolean);
  const palette = s.paletteId ? palettes.find((p) => p.id === s.paletteId) || (missing.push(s.paletteId), null) : null;
  const camera = [s.shotSize, s.angle, s.lens && `${s.lens} lens`, s.movement, s.speed].filter(Boolean).join(", ");
  const notes = sketchNotes(s.sketch);
  const parts = [
    sentence(s.action), s.subject && sentence(`Subject: ${s.subject}`), s.setting && sentence(`Setting: ${s.setting}`),
    ...cast.map((c) => sentence(`${c.name || "Character"}: ${[c.look, c.outfit && `wearing ${c.outfit}`].filter(Boolean).join(", ") || "as in the reference picture"}`)),
    camera && sentence(`Camera: ${camera}`),
    s.lighting && sentence(`Lighting: ${s.lighting}`), s.mood && sentence(`Mood: ${s.mood}`), s.style && sentence(`Style: ${s.style}`),
    palette?.colors?.length ? sentence(`Color palette${palette.locked ? " (use only these colors)" : ""}: ${palette.colors.map((c) => (c.name ? `${c.name} ${c.hex}` : c.hex)).join(", ")}`) : "",
    notes.length ? `Motion:\n${notes.map((n, i) => `${i + 1}. ${n}`).join("\n")}` : "",
    s.dialogue && sentence(`Spoken line: "${s.dialogue.replace(/"/g, "'")}"`),
  ].filter(Boolean);
  const cutTo = fit(parts.join("\n"), PROMPT_TARGETS[t]);
  const negative = [...new Set([s.negative, ...cast.map((c) => c.avoid)].map((x) => String(x || "").trim()).filter(Boolean))].join(", ").slice(0, 1200);
  const [width, height] = ASPECTS[s.aspect];
  return { prompt: cutTo.text, negative, target: t, truncated: cutTo.cut, missing, notes, settings: { aspect: s.aspect, width, height, durationSec: s.durationSec } };
}

// ==== Shot ideas from a normal chat reply ====
export const DRAFT_MAX_SHOTS = 40;
const LABELS = Object.freeze({ action: "action", description: "action", subject: "subject", setting: "setting", location: "setting", style: "style", dialogue: "dialogue", line: "dialogue", "spoken line": "dialogue", negative: "negative", avoid: "negative", size: "shotSize", "shot size": "shotSize", angle: "angle", camera: "movement", movement: "movement", lens: "lens", lighting: "lighting", mood: "mood", speed: "speed", aspect: "aspect", duration: "durationSec" });
const toShot = (raw) => {
  const r = { ...raw };
  if (r.durationSec === undefined && r.duration !== undefined) r.durationSec = parseFloat(r.duration);
  if (!r.action && typeof r.description === "string") r.action = r.description;
  const s = normalizeShot(r);
  return s.title || s.action ? { ...s, characterIds: [], paletteId: null, startFrameId: null, endFrameId: null, refIds: [], takeIds: [], selectedTakeId: null, voiceId: null, sketch: normalizeSketch(null) } : null;
};
/**
 * Shots written in a plain answer: a fenced JSON list, or "Shot 1: Title" blocks with "Label: text" lines. Text only,
 * nothing runs, and ids in the text are ignored. [] when the answer holds no shots.
 */
export function parseShotDrafts(text) {
  const src = String(text ?? "").slice(0, 200_000);
  for (const m of src.matchAll(/```[\w-]*[ \t]*\n([\s\S]*?)```/g)) {
    let j; try { j = JSON.parse(m[1]); } catch { continue; }
    const list = Array.isArray(j) ? j : Array.isArray(j?.shots) ? j.shots : null;
    const shots = (list || []).filter((x) => x && typeof x === "object" && !Array.isArray(x)).slice(0, DRAFT_MAX_SHOTS).map(toShot).filter(Boolean);
    if (shots.length) return shots;
  }
  const out = []; let cur = null;
  const flush = () => { if (cur) { const s = toShot(cur); if (s) out.push(s); } cur = null; };
  for (const raw of src.split("\n")) {
    const ln = raw.replace(/^[\s>#*-]+/, "").replace(/\*\*|__/g, "").trim();
    const head = /^shot\s+\d{1,3}\s*[:.\-\u2013\u2014]\s*(.+)$/i.exec(ln);
    if (head) { flush(); if (out.length >= DRAFT_MAX_SHOTS) break; cur = { title: head[1] }; continue; }
    if (!cur) continue;
    const f = /^([A-Za-z ]{3,14}):\s*(.+)$/.exec(ln);
    const key = f && LABELS[f[1].trim().toLowerCase()];
    if (key) cur[key] = key === "durationSec" ? parseFloat(f[2]) : f[2];
  }
  flush();
  return out;
}

/** The normal chat message behind "Ask Queen to draft shots". She answers in chat; nothing is imported by itself. */
export function draftRequest({ idea = "", count = 6, characters = [] } = {}) {
  const n = Math.min(20, Math.max(1, Math.round(Number(count)) || 6));
  const cast = characters.map((c) => c.name).filter(Boolean).slice(0, 12);
  return [
    `Draft ${n} storyboard shots for this idea: ${str(idea, 2000) || "(use what we discussed in this chat)"}`,
    ...(cast.length ? [`Characters: ${cast.join(", ")}`] : []),
    "Answer in this chat only. Do not change files and do not generate pictures or video.",
    "Put the shots in one fenced json block: a list of objects with title, action, subject, setting, shotSize, angle, movement, lens, lighting, mood, durationSec and dialogue.",
    `Allowed values: shotSize: ${DIRECTOR.shotSize.join(" | ")}. angle: ${DIRECTOR.angle.join(" | ")}. movement: ${DIRECTOR.movement.join(" | ")}. lighting: ${DIRECTOR.lighting.join(" | ")}. mood: ${DIRECTOR.mood.join(" | ")}.`,
  ].join("\n");
}
