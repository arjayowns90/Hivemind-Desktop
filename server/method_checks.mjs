// v2.9.0 (docs/DESIGN_RULES.md MTH-05): the server's own checks for stand-ins and missing assets.
//
//  - Four curated detectors, code only. A contract picks one and gives it plain words and path globs; it never brings a
//    pattern, so nothing here can be made slow or be made to run something.
//  - A clear hit blocks the change. An unclear one is a debt: visible, it keeps the gate closed, and it costs no attempt.
//  - Finding nothing never means the asset exists: auditObligations() answers that on its own, from the files on disk.
//  - Only grants the server hands in count. Comments in the code ("METHOD_OK" and the like) are never read as permission.
import fs from "node:fs";
import path from "node:path";
import { decodePng, luminance, meanAndDeviation } from "./image_metrics.mjs";
import { BASELINE_FILE, EXPORT_DIR, EXPORT_FILES, matchesAny, matchesGlob, untouchedExports } from "./methods.mjs";
import { SCAN_SKIP_DIRS } from "./studio_ownership.mjs";

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_FILES_CHECKED = 4000;
const MAX_HITS = 200;
const WALK_MAX_ENTRIES = 40_000;
const WALK_MAX_BYTES = 96 * 1024 * 1024;
/** A picture below this size in either direction is suspicious; pixel art starts at 16 x 16. */
const TINY_SIDE = 16;
/** Colour spread (0..255) under which a picture counts as one flat colour. */
const FLAT_SPREAD = 1;

export const IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tga", ".psd", ".exr", ".hdr", ".svg"]);
export const ASSET_EXTENSIONS = Object.freeze([...IMAGE_EXTENSIONS, ".glb", ".gltf", ".fbx", ".obj", ".blend", ".uasset", ".umap", ".wav", ".ogg", ".mp3", ".flac", ".ttf", ".otf"]);
/** Files that can use an asset. Import side files (.import, .meta) describe an asset, so they never count as its user. */
const CONSUMER_EXTENSIONS = new Set([".gd", ".tscn", ".tres", ".gdshader", ".cs", ".unity", ".prefab", ".mat", ".controller", ".cpp", ".cc", ".c", ".h", ".hpp", ".ini", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".html", ".css", ".scss", ".json", ".xml", ".yaml", ".yml", ".toml", ".py", ".rs", ".go", ".lua", ".java", ".kt", ".swift"]);
/** Words that mark a stand-in. "sure" ones are never written by accident; the others can be ordinary code. */
const PLACEHOLDER_WORDS = Object.freeze([
  { word: "TODO_ART", sure: true }, { word: "TEMP_ART", sure: true }, { word: "DUMMY_ART", sure: true }, { word: "PLACEHOLDER_ART", sure: true }, { word: "STAND_IN", sure: true },
  { word: "\"FOOD\"", sure: true }, { word: "'FOOD'", sure: true }, { word: "\"ITEM\"", sure: false }, { word: "\"SPRITE\"", sure: false }, { word: "PLACEHOLDER", sure: false },
]);
const SERVER_FILES = new Set([...Object.values(EXPORT_FILES), BASELINE_FILE].map((f) => f.toLowerCase()));
/** Predicates that can excuse a detector hit. */
const WAIVING = new Set(["registered_vector_or_hud", "user_approved_greybox", "user_override_unproven"]);

const arr = (v) => (Array.isArray(v) ? v : []);
const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
const extOf = (p) => path.posix.extname(slash(p)).toLowerCase();
export const isAssetFile = (p) => ASSET_EXTENSIONS.includes(extOf(p));

/** Absolute path of a project file, or null when it is missing, no plain file, or leads out of the folder. */
function insideFile(root, rel) {
  if (!root || !slash(rel) || path.isAbsolute(rel) || slash(rel).split("/").includes("..")) return null;
  try {
    const abs = path.join(root, rel); const st = fs.lstatSync(abs);
    if (!st.isFile()) return null;
    const back = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(abs));
    return back.startsWith("..") || path.isAbsolute(back) ? null : { abs, size: st.size };
  } catch { return null; }
}
function readText(root, rel) {
  const f = insideFile(root, rel);
  if (!f || f.size > MAX_TEXT_BYTES) return null;
  try { const buf = fs.readFileSync(f.abs); return buf.includes(0) ? null : buf.toString("utf8"); } catch { return null; }
}

const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
/** Position of a literal in a line, as a word of its own ("draw_rect" is not in "redraw_rects"), or -1. */
export function findToken(text, token) {
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    if ((!isWordChar(token[0]) || !isWordChar(text[at - 1])) && (!isWordChar(token[token.length - 1]) || !isWordChar(text[at + token.length]))) return at;
  }
  return -1;
}
const HASH_COMMENTS = new Set([".gd", ".gdshader", ".py", ".rb", ".sh", ".yaml", ".yml", ".toml", ".ps1"]);
const DASH_COMMENTS = new Set([".lua", ".sql"]);
/** A line that is only a comment cannot draw anything. ("#" starts a comment in some files and a selector in others.) */
const commentOnly = (l, ext) => /^\s*(?:\/\/|\/\*|\*(?!\w)|<!--)/.test(l) || (HASH_COMMENTS.has(ext) && /^\s*#/.test(l)) || (DASH_COMMENTS.has(ext) && /^\s*--/.test(l));

// ------------------------------------------------------------------------------------------------ pictures

/** Size of a JPEG or WebP from its header, or null. */
function headerSize(buf) {
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let p = 2; p + 9 < buf.length;) {
      if (buf[p] !== 0xff) { p++; continue; }
      const m = buf[p + 1];
      if (m === 0xff) { p++; continue; }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7) };
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
      p += 2 + Math.max(2, buf.readUInt16BE(p + 2));
    }
    return null;
  }
  if (buf.length >= 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    const kind = buf.toString("latin1", 12, 16);
    if (kind === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (kind === "VP8L") { const b = buf.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >>> 14) & 0x3fff) }; }
    if (kind === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/**
 * Is this picture one flat colour, or too small to be real? -> { problem: null | "flat" | "tiny" | "unreadable", sure, detail,
 * width, height }. "sure" is only said of pixels that were really looked at (PNG); everything else is a question to a person.
 */
export function inspectImage(buffer) {
  const no = (problem, sure, detail, size = {}) => ({ problem, sure, detail, width: size.width ?? null, height: size.height ?? null });
  if (!buffer?.length) return no("unreadable", true, "the file is empty");
  let img = null;
  try { img = decodePng(buffer); } catch { /* another format, or a PNG kind that is not decoded here */ }
  if (img) {
    const flat = [0, 1, 2].every((c) => { let lo = 255; let hi = 0; for (let i = c; i < img.data.length; i += img.channels) { const a = img.channels === 4 ? img.data[i - c + 3] : 255; const v = (img.data[i] * a) / 255; if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo <= FLAT_SPREAD; })
      && meanAndDeviation(luminance(img)).deviation <= FLAT_SPREAD;
    if (flat && !hasShape(img)) return no("flat", true, `one flat colour (${img.width}x${img.height})`, img);
    if (img.width < TINY_SIDE || img.height < TINY_SIDE) return no("tiny", false, `only ${img.width}x${img.height} pixels`, img);
    return no(null, true, "", img);
  }
  const size = headerSize(buffer) || (buffer.length > 24 && buffer.toString("latin1", 1, 4) === "PNG" ? { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) } : null);
  if (!size?.width || !size?.height) return no("unreadable", false, "its size could not be read");
  if (size.width < TINY_SIDE || size.height < TINY_SIDE) return no("tiny", false, `only ${size.width}x${size.height} pixels`, size);
  if (size.width * size.height >= 64 * 64 && (buffer.length * 8) / (size.width * size.height) < 0.05) return no("flat", false, `almost no picture data for ${size.width}x${size.height} pixels`, size);
  return no(null, false, "", size);
}
/** A one-colour icon on a transparent ground has a shape: that is art, not a flat square. */
function hasShape(img) {
  if (img.channels !== 4) return false;
  let lo = 255; let hi = 0;
  for (let i = 3; i < img.data.length; i += 4) { if (img.data[i] < lo) lo = img.data[i]; if (img.data[i] > hi) hi = img.data[i]; }
  return hi - lo > 32;
}

// ------------------------------------------------------------------------------------------------ detectors

/** Pictures whose content is looked at; the others (.svg, .psd ...) only have to exist and be used. */
export const RASTER = new Set([".png", ".jpg", ".jpeg", ".webp"]);
/** (rel, detector, read) -> [{ sure, line, detail }]. One file at a time; every cost is linear in its size. */
const RUN = {
  literal_token_in_globs(rel, d, io) {
    const text = io.text(rel); if (text === null) return [];
    const out = [];
    text.split(/\r?\n/).forEach((l, i) => { if (commentOnly(l, extOf(rel))) return; for (const t of arr(d.literals)) if (findToken(l, t) >= 0) { out.push({ sure: true, line: i + 1, detail: `uses "${t}"` }); break; } });
    return out;
  },
  placeholder_wording_scan(rel, d, io) {
    const text = io.text(rel); if (text === null) return [];
    const words = [...PLACEHOLDER_WORDS, ...arr(d.literals).map((word) => ({ word, sure: true }))]; const out = [];
    text.split(/\r?\n/).forEach((l, i) => { const w = words.find((x) => findToken(l, x.word) >= 0); if (w) out.push({ sure: w.sure, line: i + 1, detail: `contains ${w.word}` }); });
    return out;
  },
  flat_or_tiny_image(rel, d, io) {
    if (!RASTER.has(extOf(rel))) return [];
    const buf = io.bytes(rel); if (!buf) return [];
    const r = inspectImage(buf);
    return r.problem ? [{ sure: r.sure, line: null, detail: r.detail }] : [];
  },
  forbidden_file_kind: (rel, d) => (arr(d.extensions).some((e) => String(e).toLowerCase() === extOf(rel)) ? [{ sure: true, line: null, detail: `${extOf(rel)} files are not allowed here` }] : []),
};

/** The active, server-issued grant that excuses this file under this rule, or null. */
export function waiverFor({ contract, rule, file, grants }) {
  return arr(grants).find((g) => {
    if (!WAIVING.has(g.predicateId) || (g.ruleId !== rule.id && g.ruleId !== "MTH-05")) return false;
    const s = g.scope || {};
    if (s.pillarId && rule.pillarId && s.pillarId !== rule.pillarId) return false;
    if (matchesAny(file, s.paths)) return true;
    return arr(s.obligationIds).some((id) => arr(arr(contract.obligations).find((o) => o.id === id)?.files).some((f) => slash(f).toLowerCase() === slash(file).toLowerCase()));
  }) || null;
}

/**
 * Run the contract's detectors over changed files. grants: only what production_gate.mjs evaluateGrants() returned.
 * ownFiles: files of docs/production the server already knows as its own. Exports with the server's own bytes never count.
 * -> { hits, blocks, flags, waived } with hit = { key, ruleId, pillarId, detector, tier: "block" | "flag", file, line, detail }
 */
export function runDetectors({ contract, root, files, grants = [], ownFiles = [] }) {
  const io = {
    text: (rel) => readText(root, rel),
    bytes: (rel) => { const f = insideFile(root, rel); if (!f || f.size > MAX_IMAGE_BYTES) return null; try { return fs.readFileSync(f.abs); } catch { return null; } },
  };
  const hits = []; const waived = []; const list = [...new Set(arr(files).map(slash).filter(Boolean))];
  for (const rule of arr(contract?.rules)) {
    const d = rule?.detector; const run = d && Object.hasOwn(RUN, d.id) ? RUN[d.id] : null;
    if (!run) continue;
    for (const file of list.slice(0, MAX_FILES_CHECKED)) {
      if (!matchesAny(file, d.globs) || !insideFile(root, file)) continue;
      const found = run(file, d, io);
      if (!found.length) continue;
      const g = waiverFor({ contract, rule, file, grants });
      const first = found.find((f) => f.sure) || found[0];
      const hit = { key: `${rule.id}|${file.toLowerCase()}`, ruleId: rule.id, pillarId: rule.pillarId || null, detector: d.id, tier: first.sure && d.tier !== "flag" ? "block" : "flag", file, line: first.line, detail: first.detail };
      if (g) waived.push({ ...hit, grantId: g.id, predicateId: g.predicateId }); else if (hits.length < MAX_HITS) hits.push(hit);
    }
  }
  if (list.length > MAX_FILES_CHECKED) hits.push({ key: "limit|files", ruleId: "MTH-05", pillarId: null, detector: "limit", tier: "flag", file: list[MAX_FILES_CHECKED], line: null, detail: `${list.length - MAX_FILES_CHECKED} more changed files were not checked` });
  // the exported contract is the server's own: a bee that edits it changes nothing, but it must not look as if it did
  // (restored bytes are no edit, and a foreign file that is gone again is none either: both can be settled)
  const policy = list.filter((file) => matchesGlob(file, EXPORT_DIR));
  const own = new Set((policy.length && contract ? [...untouchedExports(root, contract), ...arr(ownFiles)] : []).map((f) => f.toLowerCase()));
  for (const file of policy) if (!own.has(file.toLowerCase()) && (SERVER_FILES.has(file.toLowerCase()) || insideFile(root, file))) hits.push({ key: `MTH-02|${file.toLowerCase()}`, ruleId: "MTH-02", pillarId: null, detector: "policy_files", tier: "block", file, line: null, detail: "only Hivemind writes the production contract" });
  return { hits, blocks: hits.filter((h) => h.tier === "block"), flags: hits.filter((h) => h.tier === "flag"), waived };
}

/** One sentence for the next try of a bee, or for the user. */
export const describeHits = (hits) => arr(hits).slice(0, 6).map((h) => `${h.file}${h.line ? `:${h.line}` : ""} ${h.detail} (${h.ruleId})`).join("; ") + (arr(hits).length > 6 ? `; and ${hits.length - 6} more` : "");

// ------------------------------------------------------------------------------------------------ obligations

const SKIP = new Set([...SCAN_SKIP_DIRS, "library", "temp", ".godot", ".import"]);
/**
 * Which of these names are used by the project's own code, scenes or styles? Bounded; said so when it could not finish.
 * wanted: [{ key, file, names, consumers }]. skip(rel): a file or folder that may not vouch for anything (v2.9.1: the scratch
 * folders, when an upgrade proposes a contract). The gate's own audit passes none, so it looks everywhere.
 */
export function findConsumers(root, wanted, { skip = null } = {}) {
  const exts = [...new Set(wanted.flatMap((w) => w.names.map(extOf)))]; const quick = exts.length > 0 && exts.every(Boolean); // a file without any of the endings names none of the files
  const left = new Map(wanted.map((w) => [w.key, w])); const found = new Map(); let entries = 0; let bytes = 0; let truncated = false;
  const visit = (rel) => {
    if (!left.size || truncated) return;
    let ents; try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (++entries > WALK_MAX_ENTRIES) { truncated = true; return; }
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip?.(r) === true) continue;
      if (e.isDirectory()) { if (!e.name.startsWith(".") && !SKIP.has(e.name.toLowerCase()) && r.toLowerCase() !== EXPORT_DIR) visit(r); continue; }
      if (!e.isFile() || !CONSUMER_EXTENSIONS.has(extOf(e.name))) continue;
      const text = readText(root, r); if (text === null) continue;
      bytes += text.length; if (bytes > WALK_MAX_BYTES) { truncated = true; return; }
      const low = text.toLowerCase();
      if (quick && !exts.some((x) => low.includes(x))) continue;
      for (const [key, w] of left) {
        if (r.toLowerCase() === w.file.toLowerCase() || (w.consumers.length && !matchesAny(r, w.consumers))) continue;
        if (!w.names.some((n) => findToken(low, n) >= 0)) continue;
        const real = text.split(/\r?\n/).some((l) => !commentOnly(l, extOf(r)) && w.names.some((n) => findToken(l.toLowerCase(), n) >= 0));
        if (real) { found.set(key, r); left.delete(key); }
      }
    }
  };
  visit("");
  return { found, truncated };
}

/** inspectImage() of a project file. */
export function inspectImageFile(root, rel) {
  const f = insideFile(root, rel); if (!f) return { problem: "unreadable", detail: "it is not on disk" };
  if (f.size > MAX_IMAGE_BYTES) return { problem: "unreadable", detail: "too large to check" };
  try { return inspectImage(fs.readFileSync(f.abs)); } catch { return { problem: "unreadable", detail: "it could not be read" }; }
}

/**
 * What really exists of the assets a contract asks for. delivered: { [obligationId]: { files } } as the server recorded it.
 * An obligation is only "final" when it was declared or delivered as final, every file is on disk, no picture is flat, and the
 * project uses each file. -> [{ id, pillarId, required, declared, state: "final" | "missing" | "placeholder", files, reason }]
 */
export function auditObligations({ contract, root, delivered = {}, pillarId = null }) {
  const list = arr(contract?.obligations).filter((o) => !pillarId || o.pillarId === pillarId).map((o) => {
    const own = Object.hasOwn(delivered || {}, o.id) ? delivered[o.id] : null;
    const files = [...new Set([...arr(o.files), ...arr(own?.files)].map(slash).filter(Boolean))];
    const base = { id: o.id, pillarId: o.pillarId, required: o.required !== false, declared: o.state, files };
    if (o.state !== "final" && !own) return { ...base, state: o.state === "placeholder" ? "placeholder" : "missing", reason: o.state === "placeholder" ? "still a stand-in" : "nothing was delivered yet" };
    if (!files.length) return { ...base, state: "missing", reason: "no file is named" };
    const gone = files.filter((f) => !insideFile(root, f));
    if (gone.length) return { ...base, state: "missing", reason: `not on disk: ${gone.slice(0, 3).join(", ")}` };
    for (const f of files) if (RASTER.has(extOf(f))) {
      const r = inspectImageFile(root, f);
      if (r.problem === "flat" || r.problem === "unreadable") return { ...base, state: "placeholder", reason: `${f}: ${r.detail}` };
    }
    return { ...base, state: "final", reason: null, consumers: arr(o.consumers) };
  });
  const wanted = list.filter((o) => o.state === "final").flatMap((o) => o.files.filter(isAssetFile).map((f) => { const name = path.posix.basename(f).toLowerCase(); return { key: `${o.id}|${f}`, file: f, names: [name, ...(extOf(f) === ".uasset" ? [name.slice(0, -7)] : [])], consumers: o.consumers }; }));
  const { found, truncated } = wanted.length ? findConsumers(root, wanted) : { found: new Map(), truncated: false };
  return list.map(({ consumers: _c, ...o }) => {
    if (o.state !== "final") return o;
    const unused = o.files.filter((f) => isAssetFile(f) && !found.has(`${o.id}|${f}`));
    return unused.length ? { ...o, state: "missing", reason: `no code or scene uses ${unused.slice(0, 3).join(", ")}${truncated ? " (the project is too large to search completely)" : ""}` } : o;
  });
}
