// Media Studio rows and files (v2.11.0, docs/DESIGN_RULES.md MED-06).
//  - Rows: boards, shots, bible entries, assets and runs. SQLite tables media_* or, in JSON mode, <dataDir>/media_store.json.
//  - Files: <dataDir>/media-library/<projectId>/refs|renders/<assetId>.<ext>. Never in attachments/. Finished renders are
//    never deleted by the app itself; temp files live in <dataDir>/media-staging/ and go after 24 hours.
//  - Everything that leaves this module names a file by its asset id. A path only ever comes in through importPickedFile().
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { inTransaction } from "./db_store.mjs";
import { insideWithoutLinks, isUncPath } from "./local_open.mjs";
import { normalizeBibleEntry, normalizeShot } from "./media_prompt.mjs";
import { renameWithRetry, writeFileAtomic } from "./state_store.mjs";

export const MEDIA_TABLES = Object.freeze(["media_boards", "media_shots", "media_bible", "media_assets", "media_runs"]);
export const MEDIA_STORE_FILE = "media_store.json";
export const MEDIA_LIBRARY_DIR = "media-library";
export const MEDIA_STAGING_DIR = "media-staging";
export const STAGING_TTL_MS = 24 * 3600_000;
export const MEDIA_ID_RE = /^[\w-]{1,80}$/;
const MB = 1024 * 1024;
export const IMPORT_MAX_BYTES = Object.freeze({ image: 40 * MB, audio: 512 * MB, video: 8192 * MB });
/** Room that must stay free on the drive after a copy or an export. */
export const DISK_RESERVE_BYTES = 1024 * MB;
const MAX_ROWS = 5000;
/** How long the overview may believe "this file is there": an export redraws the panel more than once a second. */
export const STAT_CACHE_MS = 3000;

const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(6).toString("hex")}`;
const mustId = (v, what) => { if (typeof v !== "string" || !MEDIA_ID_RE.test(v)) throw err(400, `${what} is not valid`); return v; };
const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);

// ==== File types — decided by the bytes, never by the name alone ====
const ascii = (b, at, s) => b.length >= at + s.length && b.toString("latin1", at, at + s.length) === s;
/** { kind, mime, ext } of a file's first bytes, or null. */
export function sniffMedia(head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.alloc(0);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", mime: "image/png", ext: "png" };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: "image", mime: "image/jpeg", ext: "jpg" };
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return { kind: "image", mime: "image/webp", ext: "webp" };
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WAVE")) return { kind: "audio", mime: "audio/wav", ext: "wav" };
  if (ascii(b, 4, "ftyp")) {
    const brand = b.toString("latin1", 8, 12);
    if (/^M4[AB] /.test(brand)) return { kind: "audio", mime: "audio/mp4", ext: "m4a" };
    if (/^(?:avif|avis|heic|heix|mif1)$/.test(brand)) return null;
    return brand === "qt  " ? { kind: "video", mime: "video/quicktime", ext: "mov" } : { kind: "video", mime: "video/mp4", ext: "mp4" };
  }
  if (b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3) return b.includes("webm") ? { kind: "video", mime: "video/webm", ext: "webm" } : { kind: "video", mime: "video/x-matroska", ext: "mkv" };
  if (ascii(b, 0, "OggS")) return { kind: "audio", mime: "audio/ogg", ext: "ogg" };
  if (ascii(b, 0, "fLaC")) return { kind: "audio", mime: "audio/flac", ext: "flac" };
  if (ascii(b, 0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return { kind: "audio", mime: "audio/mpeg", ext: "mp3" };
  return null;
}

/** Picture bytes without camera data, comments or location (JPEG APPn / COM, PNG text + eXIf, WebP EXIF + XMP). Throws on a damaged file. */
export function stripImageMetadata(buf) {
  const t = sniffMedia(buf);
  const broken = () => err(415, "this picture could not be read");
  if (t?.mime === "image/jpeg") {
    const out = [buf.subarray(0, 2)]; let i = 2;
    while (i + 4 <= buf.length) {
      if (buf[i] !== 0xff) throw broken();
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xda) { out.push(buf.subarray(i)); return Buffer.concat(out); }
      const len = buf.readUInt16BE(i + 2); if (len < 2 || i + 2 + len > buf.length) throw broken();
      const drop = (m >= 0xe1 && m <= 0xef && m !== 0xe2 && m !== 0xee) || m === 0xfe; // E2 = color profile, EE = Adobe color
      if (!drop) out.push(buf.subarray(i, i + 2 + len));
      i += 2 + len;
    }
    throw broken();
  }
  if (t?.mime === "image/png") {
    const out = [buf.subarray(0, 8)]; let i = 8;
    while (i + 12 <= buf.length) {
      const len = buf.readUInt32BE(i); const type = buf.toString("latin1", i + 4, i + 8); const end = i + 12 + len;
      if (end > buf.length) throw broken();
      if (!["tEXt", "iTXt", "zTXt", "eXIf", "tIME"].includes(type)) out.push(buf.subarray(i, end));
      i = end;
      if (type === "IEND") return Buffer.concat(out);
    }
    throw broken();
  }
  if (t?.mime === "image/webp") {
    const out = []; let i = 12;
    while (i + 8 <= buf.length) {
      const type = buf.toString("latin1", i, i + 4); const len = buf.readUInt32LE(i + 4); const end = Math.min(buf.length, i + 8 + len + (len & 1));
      if (i + 8 + len > buf.length) throw broken();
      if (type !== "EXIF" && type !== "XMP ") {
        const c = Buffer.from(buf.subarray(i, end));
        if (type === "VP8X") c[8] &= ~0x0c; // the "has EXIF / XMP" flags
        out.push(c);
      }
      i = end;
    }
    const body = Buffer.concat(out); const head = Buffer.from("RIFF\0\0\0\0WEBP", "latin1"); head.writeUInt32LE(body.length + 4, 4);
    return Buffer.concat([head, body]);
  }
  throw err(415, "only PNG, JPEG and WebP pictures can be sent");
}

// ==== Rows — the same five calls for SQLite and for JSON mode ====
const rowOf = (r) => ({ ...JSON.parse(r.data_json), id: r.id, projectId: r.project_id, parentId: r.parent_id ?? null, kind: r.kind ?? null, sort: Number(r.sort), rev: Number(r.rev), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const META = new Set(["id", "projectId", "parentId", "kind", "sort", "rev", "createdAt", "updatedAt"]);
const dataOf = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => !META.has(k))));

function sqliteRows(getDb) {
  const q = (sql) => getDb().prepare(sql);
  const put = (t, o) => q(`INSERT INTO ${t} (id, project_id, parent_id, kind, sort, rev, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, kind = excluded.kind, sort = excluded.sort, rev = excluded.rev, data_json = excluded.data_json, updated_at = excluded.updated_at`)
    .run(o.id, o.projectId, o.parentId ?? null, o.kind ?? null, o.sort ?? 0, o.rev ?? 1, dataOf(o), o.createdAt, o.updatedAt);
  return {
    list: (t, projectId) => q(`SELECT * FROM ${t} WHERE project_id = ? ORDER BY sort, created_at, id`).all(projectId).map(rowOf),
    get: (t, id) => { const r = q(`SELECT * FROM ${t} WHERE id = ?`).get(id); return r ? rowOf(r) : null; },
    put, remove: (t, id) => Number(q(`DELETE FROM ${t} WHERE id = ?`).run(id).changes) > 0,
    batch: (fn) => inTransaction(getDb(), fn),
    every: (t) => q(`SELECT * FROM ${t}`).all().map(rowOf),
  };
}
function jsonRows(file) {
  let mem = null; let depth = 0;
  const load = () => {
    if (mem) return mem;
    mem = Object.fromEntries(MEDIA_TABLES.map((t) => [t, new Map()]));
    let raw = null;
    try { raw = fs.readFileSync(file, "utf8"); } catch (e) { if (e?.code !== "ENOENT") { mem = null; throw err(500, "the Media Studio file could not be read"); } }
    if (raw !== null) {
      let j; try { j = JSON.parse(raw); } catch { fs.copyFileSync(file, `${file}.damaged-${Date.now()}.bak`); j = {}; } // kept beside it, never lost
      for (const t of MEDIA_TABLES) for (const o of Array.isArray(j?.[t]) ? j[t] : []) if (o && MEDIA_ID_RE.test(String(o.id)) && MEDIA_ID_RE.test(String(o.projectId))) mem[t].set(o.id, o);
    }
    return mem;
  };
  const save = () => { if (depth === 0) writeFileAtomic(file, JSON.stringify({ version: 1, ...Object.fromEntries(MEDIA_TABLES.map((t) => [t, [...load()[t].values()]])) })); };
  const copy = (o) => (o ? structuredClone(o) : null);
  const order = (a, b) => a.sort - b.sort || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
  return {
    list: (t, projectId) => [...load()[t].values()].filter((o) => o.projectId === projectId).sort(order).map(copy),
    get: (t, id) => copy(load()[t].get(id)),
    put: (t, o) => { load()[t].set(o.id, copy({ parentId: null, kind: null, sort: 0, rev: 1, ...o })); save(); },
    remove: (t, id) => { const hit = load()[t].delete(id); if (hit) save(); return hit; },
    batch: (fn) => { const before = structuredClone(load()); depth++; try { const r = fn(); depth--; save(); return r; } catch (e) { depth = Math.max(0, depth - 1); mem = before; throw e; } },
    every: (t) => [...load()[t].values()].map(copy),
  };
}

/**
 * deps: { store: StateStore (storage + db), dataDir, now?, statfs? }
 * Every project id is checked against the app's own project list, so a row can never belong to nobody.
 */
export function createMediaStore({ store, dataDir, now = Date.now, statfs = (d) => fs.promises.statfs(d) } = {}) {
  const jsonFile = path.join(dataDir, MEDIA_STORE_FILE);
  const useDb = () => store?.storage === "sqlite" && Boolean(store.db);
  const json = jsonRows(jsonFile); const sql = sqliteRows(() => store.db);
  let merged = false;
  const rows = () => {
    if (!useDb()) return json;
    if (!merged) { // made while this PC ran in JSON mode, or restored from such a backup: bring the rows over once
      merged = true;
      if (fs.existsSync(jsonFile)) {
        sql.batch(() => { for (const t of MEDIA_TABLES) for (const o of json.every(t)) if (!sql.get(t, o.id)) sql.put(t, o); });
        renameWithRetry(jsonFile, `${jsonFile}.imported-${now()}.bak`);
      }
    }
    return sql;
  };
  const project = (id) => { mustId(id, "projectId"); if (!store.getProject?.(id)) throw err(404, "unknown project"); return id; };
  const must = (t, id, what) => rows().get(t, mustId(id, `${what} id`)) || (() => { throw err(404, `unknown ${what}`); })();
  const nextSort = (list) => list.reduce((m, x) => Math.max(m, x.sort + 1), 0);
  const insert = (t, projectId, prefix, data, { parentId = null, kind = null, sort = null } = {}) => {
    const list = rows().list(t, projectId);
    if (list.length >= MAX_ROWS) throw err(409, "this project holds too many Media items");
    const at = now(); const o = { ...data, id: newId(prefix), projectId, parentId, kind, sort: sort ?? nextSort(parentId ? list.filter((x) => x.parentId === parentId) : list), rev: 1, createdAt: at, updatedAt: at };
    rows().put(t, o); return o;
  };
  /** Every change needs the revision the user saw, so two windows can never overwrite each other silently. */
  const change = (t, id, what, rev, fn) => {
    const cur = must(t, id, what);
    if (rev !== undefined && rev !== null && Number(rev) !== cur.rev) throw err(409, `this ${what} was changed somewhere else; it was loaded again`, { code: "stale", current: cur });
    const next = { ...cur, ...fn(cur), rev: cur.rev + 1, updatedAt: now() };
    rows().put(t, next); return next;
  };

  // ==== Boards, shots, bible ====
  const boards = {
    list: (pid) => rows().list("media_boards", project(pid)),
    get: (id) => must("media_boards", id, "board"),
    create: ({ projectId, title }) => insert("media_boards", project(projectId), "mbd", { title: clean(title, 120) || "Storyboard" }),
    update: (id, { title, rev } = {}) => change("media_boards", id, "board", rev, (c) => ({ title: clean(title, 120) || c.title })),
    remove(id) { // its shots go with it; every picture and clip stays in the library
      const b = must("media_boards", id, "board");
      return rows().batch(() => { for (const s of rows().list("media_shots", b.projectId)) if (s.parentId === id) rows().remove("media_shots", s.id); return rows().remove("media_boards", id); });
    },
  };
  const shotOut = (s) => ({ ...normalizeShot(s), id: s.id, projectId: s.projectId, boardId: s.parentId, sort: s.sort, rev: s.rev, createdAt: s.createdAt, updatedAt: s.updatedAt });
  /** A shot can only point at files and bible rows of its own project. */
  const ownIds = (pid, s) => {
    const a = (id) => (id && rows().get("media_assets", id)?.projectId === pid ? id : null);
    const b = (id) => (id && rows().get("media_bible", id)?.projectId === pid ? id : null);
    const list = (l, f) => l.map(f).filter(Boolean);
    return { ...s, startFrameId: a(s.startFrameId), endFrameId: a(s.endFrameId), refIds: list(s.refIds, a), takeIds: list(s.takeIds, a), selectedTakeId: a(s.selectedTakeId), voiceId: a(s.voiceId), characterIds: list(s.characterIds, b), paletteId: b(s.paletteId), sketch: { ...s.sketch, frameId: a(s.sketch.frameId), guideId: a(s.sketch.guideId) } };
  };
  const shots = {
    list: (pid, boardId = null) => rows().list("media_shots", project(pid)).filter((s) => !boardId || s.parentId === boardId).map(shotOut),
    get: (id) => shotOut(must("media_shots", id, "shot")),
    create({ projectId, boardId, shot = {} }) {
      const pid = project(projectId); if (must("media_boards", boardId, "board").projectId !== pid) throw err(404, "unknown board");
      return shotOut(insert("media_shots", pid, "msh", ownIds(pid, normalizeShot(shot)), { parentId: boardId }));
    },
    createMany: ({ projectId, boardId, list }) => rows().batch(() => list.map((shot) => shots.create({ projectId, boardId, shot }))),
    update: (id, patch, rev) => shotOut(change("media_shots", id, "shot", rev, (c) => ownIds(c.projectId, normalizeShot(patch, normalizeShot(c))))),
    /** Add a finished take without a revision check: a result must never be lost because the text was edited meanwhile. */
    addTake: (id, assetId, { select = true } = {}) => shotOut(change("media_shots", id, "shot", null, (c) => { const s = normalizeShot(c); return ownIds(c.projectId, { ...s, takeIds: [...new Set([...s.takeIds, assetId])], selectedTakeId: select || !s.selectedTakeId ? assetId : s.selectedTakeId }); })),
    reorder({ projectId, boardId, orderedIds }) {
      const have = shots.list(projectId, mustId(boardId, "boardId")); const want = Array.isArray(orderedIds) ? orderedIds : [];
      if (want.length !== have.length || new Set(want).size !== want.length || !have.every((s) => want.includes(s.id))) throw err(409, "the shot list was changed somewhere else; it was loaded again", { code: "stale" });
      rows().batch(() => want.forEach((id, i) => rows().put("media_shots", { ...rows().get("media_shots", id), sort: i })));
      return shots.list(projectId, boardId);
    },
    remove: (id) => { must("media_shots", id, "shot"); return rows().remove("media_shots", id); },
  };
  const bible = {
    list: (pid) => rows().list("media_bible", project(pid)),
    get: (id) => must("media_bible", id, "bible entry"),
    create({ projectId, kind, entry }) {
      const pid = project(projectId); const e = normalizeBibleEntry(kind, entry);
      if (!e.name) throw err(400, "give it a name");
      return insert("media_bible", pid, "mbb", { ...e, ...(e.refIds ? { refIds: e.refIds.filter((id) => rows().get("media_assets", id)?.projectId === pid) } : {}) }, { kind });
    },
    /** A locked entry only accepts the unlock itself: a palette that was agreed on cannot drift by accident. */
    update: (id, entry = {}, rev) => change("media_bible", id, "bible entry", rev, (c) => {
      if (c.kind === "workflow") throw err(400, "import the workflow again to change it");
      if (c.locked && entry.locked !== false) throw err(409, "this entry is locked; unlock it first", { code: "locked" });
      const e = normalizeBibleEntry(c.kind, entry, c);
      return { ...e, ...(e.refIds ? { refIds: e.refIds.filter((x) => rows().get("media_assets", x)?.projectId === c.projectId) } : {}) };
    }),
    remove: (id) => { const e = must("media_bible", id, "bible entry"); if (e.locked) throw err(409, "this entry is locked; unlock it first", { code: "locked" }); return rows().remove("media_bible", id); },
    addWorkflow: ({ projectId, name, workflow, info }) => insert("media_bible", project(projectId), "mwf", { name: clean(name, 80) || "Workflow", workflow, info }, { kind: "workflow" }),
  };

  // ==== Runs — what was started, and where the result went ====
  const runs = {
    list: (pid, { limit = 60 } = {}) => rows().list("media_runs", project(pid)).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    get: (id) => must("media_runs", id, "run"),
    create: ({ projectId, shotId = null, provider, status = "queued", ...data }) => insert("media_runs", project(projectId), "mrn", { ...data, provider, status, shotId }, { parentId: shotId, kind: provider, sort: 0 }),
    update: (id, patch) => change("media_runs", id, "run", null, () => patch),
    open: () => rows().every("media_runs").filter((r) => ["queued", "running", "lost", "submitting", "submitted", "unknown"].includes(r.status)),
  };

  // ==== The library — files by asset id ====
  const library = path.join(dataDir, MEDIA_LIBRARY_DIR); const staging = path.join(dataDir, MEDIA_STAGING_DIR);
  const kindDir = (pid, group) => path.join(library, mustId(pid, "projectId"), group === "ref" ? "refs" : "renders");
  /** A folder or file of the library, or an error: a link must never lead a read, a write or a delete somewhere else. */
  const own = (p) => { if (!insideWithoutLinks(dataDir, p)) throw err(409, "the media folder leads to another place on this PC; Hivemind does not use it", { code: "linked_folder" }); return p; };
  /** Absolute path of an asset (server-side only; never sent to a client or a provider). */
  const fileOf = (a) => {
    if (!/^[\w-]{1,80}\.[a-z0-9]{2,5}$/.test(String(a?.file || ""))) throw err(404, "unknown file");
    const dir = kindDir(a.projectId, a.kind); const p = path.join(dir, a.file);
    if (path.dirname(p) !== dir) throw err(404, "unknown file");
    return p;
  };
  const there = (a) => { const p = fileOf(a); return fs.existsSync(p) && insideWithoutLinks(dataDir, p); };
  const seen = new Map(); // asset id -> { at, there }
  const lately = (a) => { const hit = seen.get(a.id); if (hit && Math.abs(now() - hit.at) < STAT_CACHE_MS) return hit.there; if (seen.size > MAX_ROWS) seen.clear(); const v = { at: now(), there: there(a) }; seen.set(a.id, v); return v.there; };
  const publicAsset = (a, look = there) => ({ id: a.id, projectId: a.projectId, group: a.kind, type: a.type, mime: a.mime, name: a.name, bytes: a.bytes, sha256: a.sha256, origin: a.origin || "", durationSec: a.durationSec ?? null, width: a.width ?? null, height: a.height ?? null, createdAt: a.createdAt, missing: !look(a) });
  async function needRoom(bytes) {
    fs.mkdirSync(own(staging), { recursive: true });
    let free; try { const s = await statfs(staging); free = Number(s.bavail) * Number(s.bsize); } catch { return; } // unknown is not "full"
    if (Number.isFinite(free) && free < bytes + DISK_RESERVE_BYTES) throw err(507, `not enough free disk space (${Math.ceil((bytes + DISK_RESERVE_BYTES) / MB)} MB needed)`, { code: "disk_full" });
  }
  const stagingPath = (ext) => { fs.mkdirSync(own(staging), { recursive: true }); return path.join(staging, `${newId("tmp")}.${ext}`); };
  const readHead = async (file) => { const fh = await fs.promises.open(file, "r"); try { const b = Buffer.alloc(4096); const { bytesRead } = await fh.read(b, 0, b.length, 0); return b.subarray(0, bytesRead); } finally { await fh.close(); } };
  /** Move a finished staging file into the library and add its row. The file is in place before the row points to it. */
  function adopt(tmp, { projectId, group, type, name, origin, sha256, bytes, extra = {} }) {
    const pid = project(projectId); const id = newId("mas"); const file = `${id}.${type.ext}`; const dir = own(kindDir(pid, group));
    fs.mkdirSync(dir, { recursive: true }); const dest = own(path.join(dir, file));
    renameWithRetry(tmp, dest);
    const at = now(); const a = { ...extra, id, projectId: pid, parentId: null, kind: group, sort: 0, rev: 1, createdAt: at, updatedAt: at, type: type.kind, mime: type.mime, file, name: clean(name, 160) || file, bytes, sha256, origin: clean(origin, 60) };
    try { rows().put("media_assets", a); } catch (e) { fs.rmSync(dest, { force: true }); throw e; } // no file without a row
    return publicAsset(a);
  }
  const groupOf = (g) => (g === "ref" || g === "render" ? g : (() => { throw err(400, "choose reference or render"); })());
  /** Stream any source into the library: hashed on the way, stopped at the size limit, checked by its bytes. */
  async function intake(source, { projectId, group, name, origin, kinds = ["image", "audio", "video"], maxBytes = null, signal = null, extra = {} }) {
    project(projectId); groupOf(group);
    const tmp = stagingPath("part"); const hash = crypto.createHash("sha256"); let bytes = 0;
    const cap = maxBytes ?? Math.max(...kinds.map((k) => IMPORT_MAX_BYTES[k]));
    const meter = new Transform({ transform(c, _e, cb) { bytes += c.length; if (bytes > cap) return cb(err(413, `this file is larger than ${Math.round(cap / MB)} MB`)); hash.update(c); cb(null, c); } });
    try {
      await pipeline(source, meter, fs.createWriteStream(tmp, { flags: "wx" }), ...(signal ? [{ signal }] : []));
      const type = bytes ? sniffMedia(await readHead(tmp)) : null;
      if (!type || !kinds.includes(type.kind)) throw err(415, `this is not a supported ${kinds.join(" or ")} file`);
      if (bytes > IMPORT_MAX_BYTES[type.kind]) throw err(413, `this ${type.kind} is larger than ${Math.round(IMPORT_MAX_BYTES[type.kind] / MB)} MB`);
      return adopt(tmp, { projectId, group, type, name, origin, sha256: hash.digest("hex"), bytes, extra });
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  }
  const assets = {
    list: (pid) => rows().list("media_assets", project(pid)).map((a) => publicAsset(a, lately)),
    row: (id) => must("media_assets", id, "file"),
    get: (id) => publicAsset(must("media_assets", id, "file")),
    path(id) { const a = must("media_assets", id, "file"); const p = own(fileOf(a)); if (!fs.existsSync(p)) throw err(404, "this file is missing on this PC", { code: "missing_file" }); return p; },
    /** The bytes that may leave this PC for one asset of `projectId`: pictures only, metadata removed. */
    outboundImage(id, projectId) {
      const a = must("media_assets", id, "file"); if (a.projectId !== projectId) throw err(404, "unknown file");
      if (a.type !== "image") throw err(415, "only pictures can be sent as a reference");
      const bytes = stripImageMetadata(fs.readFileSync(assets.path(id)));
      return { id, mime: a.mime, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
    },
    intake, adopt,
    async importPickedFile({ projectId, path: raw, group = "render", signal = null }) {
      project(projectId); groupOf(group);
      const p = String(raw ?? "").trim();
      if (!p || p.length > 1000 || p.includes("\0") || !path.isAbsolute(p) || isUncPath(p) || isUncPath(path.resolve(p))) throw err(400, "pick a file on this PC (no network folders)");
      let real; let st;
      try { real = fs.realpathSync.native(p); st = fs.statSync(real); } catch { throw err(404, "that file could not be opened"); }
      if (isUncPath(real) || !st.isFile()) throw err(400, "pick a normal file on this PC");
      const type = sniffMedia(await readHead(real));
      if (!type) throw err(415, "this file type is not supported (use PNG, JPEG, WebP, MP4, MOV, WebM, MKV, WAV, MP3, M4A, OGG or FLAC)");
      if (st.size > IMPORT_MAX_BYTES[type.kind]) throw err(413, `this ${type.kind} is larger than ${Math.round(IMPORT_MAX_BYTES[type.kind] / MB)} MB`);
      await needRoom(st.size);
      return intake(fs.createReadStream(real), { projectId, group, name: path.basename(p), origin: "imported file", kinds: [type.kind], signal });
    },
    async importBytes({ projectId, dataUrl, name = "", group = "ref", origin = "added picture" }) {
      const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof dataUrl === "string" ? dataUrl : "");
      if (!m) throw err(415, "only PNG, JPEG and WebP pictures can be added here");
      const buf = Buffer.from(m[1], "base64"); await needRoom(buf.length);
      return intake([buf], { projectId, group: groupOf(group), name, origin, kinds: ["image"] });
    },
    /** The user's own click only (the route asks for confirm: true). */
    remove(id) {
      const a = must("media_assets", id, "file");
      const shotsWith = rows().list("media_shots", a.projectId).filter((s) => [s.startFrameId, s.endFrameId, s.selectedTakeId, ...(s.takeIds || []), s.voiceId, s.sketch?.frameId, s.sketch?.guideId, ...(s.refIds || [])].includes(id)).length;
      const cast = rows().list("media_bible", a.projectId).filter((b) => (b.refIds || []).includes(id)).length;
      const used = [shotsWith && `${shotsWith} shot${shotsWith === 1 ? "" : "s"}`, cast && `${cast} Bible entr${cast === 1 ? "y" : "ies"}`].filter(Boolean);
      if (used.length) throw err(409, `still used by ${used.join(" and ")}; remove it there first`, { code: "in_use" });
      fs.rmSync(own(fileOf(a)), { force: true }); seen.delete(id); return rows().remove("media_assets", id);
    },
    summary(pid) {
      const list = assets.list(pid); const of = (g) => { const l = list.filter((a) => a.group === g && !a.missing); return { count: l.length, bytes: l.reduce((s, a) => s + a.bytes, 0) }; };
      return { refs: of("ref"), renders: of("render"), missing: list.filter((a) => a.missing).length };
    },
    folder: (pid, group) => { const d = own(kindDir(project(pid), groupOf(group))); fs.mkdirSync(d, { recursive: true }); return d; },
  };

  // ==== Temp files ====
  /** Remove temp files older than a day. Only this folder is ever touched, and links are never followed. */
  function pruneStaging() {
    let removed = 0; let names = []; if (!insideWithoutLinks(dataDir, staging)) return 0;
    try { names = fs.readdirSync(staging); } catch { return 0; }
    for (const n of names) {
      if (!/^(?:tmp|handoff)_[\w-]+(?:\.[a-z0-9]{2,5})?$/.test(n)) continue;
      const p = path.join(staging, n);
      try { const st = fs.lstatSync(p); if (now() - st.mtimeMs < STAGING_TTL_MS) continue; fs.rmSync(p, { recursive: st.isDirectory() && !st.isSymbolicLink(), force: true }); removed++; } catch { /* in use: next time */ }
    }
    return removed;
  }
  /** A folder that holds copies of exactly these pictures, for dragging into a website by hand. */
  function stageHandoff(projectId, assetIds) {
    const dir = own(path.join(staging, newId("handoff"))); const files = [];
    const list = [...new Set(assetIds)].map((id) => { const a = must("media_assets", id, "file"); if (a.projectId !== projectId) throw err(404, "unknown file"); return { a, from: assets.path(id) }; });
    fs.mkdirSync(dir, { recursive: true });
    list.forEach(({ a, from }, i) => { const name = `${String(i + 1).padStart(2, "0")}_${a.type}.${a.file.split(".").pop()}`; if (a.type === "image") fs.writeFileSync(path.join(dir, name), stripImageMetadata(fs.readFileSync(from))); else fs.copyFileSync(from, path.join(dir, name)); files.push(name); });
    return { dir, files };
  }

  return { boards, shots, bible, runs, assets, needRoom, stagingPath, stagingDir: staging, libraryDir: library, pruneStaging, stageHandoff, project };
}
