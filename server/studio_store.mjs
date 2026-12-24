// v2.6.0 Studio storage: row-level CRUD for the additive Studio / Honey Climb / Review Council tables of db_store.mjs.
//
//  - Every change writes only its own rows in one short transaction (DAT-06); nothing here rewrites the whole state.
//  - There is NO limit on the number of departments.
//  - Department memory is capped at 40 active entries / 8,000 characters. Entries are archived, never dropped.
//  - getStudioSummary() is the only shape meant for GET /api/state: counts and names, never memory text (DAT-08).
//  - pauseActiveJobsOnBoot() parks everything that was running, so a restart never starts a bee by itself.
//
// Mutations return { ok: true, ... } or { ok: false, error: "<code>", ... }; only programmer errors throw.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inTransaction, recordUsageEvent } from "./db_store.mjs";
import { defaultCaseInsensitive, normalizeDeptPath, validateOwnership } from "./studio_ownership.mjs";

export { recordUsageEvent };

export const STUDIO_MEMORY_MAX_ACTIVE = 40;
export const STUDIO_MEMORY_MAX_CHARS = 8000;
/** Statuses that mean "something is running right now" and must be parked after a restart. */
export const ACTIVE_STUDIO_STATUSES = Object.freeze(["working", "resting", "running"]);
export const PAUSED_ON_RESTART = "paused_on_restart";
/** `superseded_by` value of an entry archived because the department was full (it is not a memory id). */
export const MEMORY_ARCHIVED_OVERFLOW = "archived:overflow";
const RESTART_REASON = "Hivemind was restarted. Click Resume to continue.";
const TASK_DONE = Object.freeze(["done", "failed", "cancelled", "skipped"]);
/** Snapshot rows whose files are allowed to be gone. */
const SNAPSHOT_CLOSED = Object.freeze(["orphaned", "pruned"]);

const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (s, fallback = null) => { if (s == null) return fallback; try { return JSON.parse(s); } catch { return fallback; } };
const err = (error, extra = {}) => ({ ok: false, error, ...extra });
const marks = (n) => Array(n).fill("?").join(", ");

/**
 * Column maps: public field -> [column, "text" | "json" | "int" | "real" | "bool"]. `id` is implied. One table drives
 * insert, update and row reading, so a field can never be written under one name and read under another.
 */
const COLS = Object.freeze({
  studio_departments: {
    projectId: ["project_id"], name: ["name"], icon: ["icon"], scope: ["scope"], owns: ["owns_json", "json"], threadId: ["thread_id"],
    modelPin: ["lead_slot_json", "json"], memoryMode: ["memory_mode"], climbMode: ["climb_mode"], pinned: ["pinned", "bool"],
    sort: ["sort", "int"], archivedAt: ["archived_at", "int"], updatedAt: ["updated_at", "int"], specialty: ["specialty"],
  },
  studio_memory: {
    deptId: ["dept_id"], kind: ["kind"], text: ["text"], paths: ["paths_json", "json"], source: ["source"], pinned: ["pinned", "bool"],
    supersededBy: ["superseded_by"], createdAt: ["created_at", "int"],
  },
  studio_directives: {
    projectId: ["project_id"], jobId: ["job_id"], messageId: ["message_id"], text: ["text"], sha256: ["sha256"], amendsId: ["amends_id"],
    createdAt: ["created_at", "int"],
  },
  studio_jobs: {
    projectId: ["project_id"], threadId: ["thread_id"], status: ["status"], workspace: ["workspace"], directiveId: ["directive_id"],
    integrationRef: ["integration_ref"], leadPick: ["lead_pick_json", "json"], planRunId: ["plan_run_id"], council: ["council_json", "json"],
    limits: ["limits_json", "json"], spent: ["spent_json", "json"], reason: ["reason"], updatedAt: ["updated_at", "int"],
  },
  studio_tasks: {
    jobId: ["job_id"], deptId: ["dept_id"], parentId: ["parent_id"], tier: ["tier", "int"], workerId: ["worker_id"], claimToken: ["claim_token"],
    status: ["status"], attempt: ["attempt", "int"], brief: ["brief"], baseCommit: ["base_commit"], headCommit: ["head_commit"],
    snapshotId: ["snapshot_id"], verdict: ["verdict"], score: ["score", "real"], summary: ["summary"], updatedAt: ["updated_at", "int"],
  },
  studio_snapshots: {
    projectId: ["project_id"], jobId: ["job_id"], runId: ["run_id"], attempt: ["attempt", "int"], owns: ["owns_json", "json"],
    manifestPath: ["manifest_path"], status: ["status"], createdAt: ["created_at", "int"],
  },
  studio_plan_ticks: {
    projectId: ["project_id"], jobId: ["job_id"], planRev: ["plan_rev"], items: ["items_json", "json"], status: ["status"], updatedAt: ["updated_at", "int"],
  },
  hill_runs: {
    projectId: ["project_id"], deptId: ["dept_id"], jobId: ["job_id"], threadId: ["thread_id"], kind: ["kind"], spec: ["spec_json", "json"],
    specSha: ["spec_sha"], status: ["status"], baseline: ["baseline_json", "json"], best: ["best_json", "json"], bestCommit: ["best_commit"],
    spent: ["spent_json", "json"], deadlineAt: ["deadline_at", "int"], reason: ["reason"], updatedAt: ["updated_at", "int"],
  },
  hill_attempts: {
    runId: ["run_id"], n: ["n", "int"], commitSha: ["commit_sha"], snapshotId: ["snapshot_id"], workerId: ["worker_id"],
    measures: ["measures_json", "json"], guards: ["guards_json", "json"], visual: ["visual_json", "json"], decision: ["decision"],
    reason: ["reason"], at: ["at", "int"],
  },
  council_runs: {
    projectId: ["project_id"], threadId: ["thread_id"], source: ["source_json", "json"], targetHash: ["target_hash"], topic: ["topic"],
    status: ["status"], result: ["result_json", "json"], createdAt: ["created_at", "int"], updatedAt: ["updated_at", "int"],
  },
});

const encode = (v, type) => {
  if (v == null) return null;
  if (type === "json") return JSON.stringify(v);
  if (type === "bool") return v ? 1 : 0;
  if (type === "int") return Math.trunc(Number(v));
  if (type === "real") return Number(v);
  return String(v);
};
const decode = (v, type) => (type === "json" ? parse(v) : type === "bool" ? Boolean(v) : v ?? null);

function readRow(table, row) {
  if (!row) return null;
  const out = row.id === undefined ? {} : { id: row.id };
  for (const [field, [col, type]] of Object.entries(COLS[table])) out[field] = decode(row[col], type);
  return out;
}

/**
 * Studio store over an open Hivemind database (openDatabase().db). `dataDir` resolves relative snapshot manifest paths;
 * `now` and `exists` are injectable for tests.
 */
export function createStudioStore(db, { dataDir = null, now = Date.now, exists = fs.existsSync, caseInsensitive = defaultCaseInsensitive() } = {}) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("createStudioStore requires an open database");
  const cache = new Map();
  const q = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
  const fold = (p) => (caseInsensitive ? p.toLowerCase() : p);

  // ---------------------------------------------------------------------------------------------- generic rows
  const get = (table, id) => readRow(table, q(`SELECT * FROM ${table} WHERE id = ?`).get(String(id)));
  const all = (table, where, ...params) => q(`SELECT * FROM ${table} WHERE ${where}`).all(...params).map((r) => readRow(table, r));
  function insert(table, row) {
    const cols = []; const vals = [];
    if (row.id !== undefined) { cols.push("id"); vals.push(String(row.id)); }
    for (const [field, [col, type]] of Object.entries(COLS[table])) {
      if (row[field] === undefined) continue;
      cols.push(col); vals.push(encode(row[field], type));
    }
    q(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${marks(cols.length)})`).run(...vals);
  }
  /** Update only the given known fields of one row. Unknown fields throw (a typo must not be a silent no-op). */
  function update(table, id, patch) {
    const sets = []; const vals = [];
    for (const [field, value] of Object.entries(patch)) {
      const def = COLS[table][field];
      if (!def) throw new TypeError(`${table}: unknown field "${field}"`);
      if (value === undefined) continue;
      sets.push(`${def[0]} = ?`); vals.push(encode(value, def[1]));
    }
    if (!sets.length) return get(table, id) != null;
    return Number(q(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`).run(...vals, String(id)).changes) > 0;
  }
  const touch = (table, id, patch) => update(table, id, { ...patch, updatedAt: now() });
  const patchRow = (table, key) => (id, patch = {}) => (touch(table, id, patch) ? { ok: true, [key]: get(table, id) } : err("not_found"));

  // ---------------------------------------------------------------------------------------------- departments
  const deptOf = (d) => d && { ...d, archived: d.archivedAt != null };
  const getDepartment = (id) => deptOf(get("studio_departments", id));
  const listDepartments = (projectId, { includeArchived = false } = {}) =>
    all("studio_departments", `project_id = ? ${includeArchived ? "" : "AND archived_at IS NULL"} ORDER BY sort, rowid`, String(projectId)).map(deptOf);

  /** Ownership errors a new / changed department would cause in its project (only the ones that involve it). */
  function ownershipErrors(dept, sharedPaths = []) {
    const others = listDepartments(dept.projectId).filter((d) => d.id !== dept.id);
    const v = validateOwnership({ departments: [...others, { ...dept, archived: false, archivedAt: null }], sharedPaths }, { caseInsensitive });
    return { errors: v.errors.filter((e) => e.deptId === dept.id), owns: v.departments.at(-1).owns };
  }

  function createDepartment({ projectId, id = newId("dept"), name, icon = "🐝", scope = "", owns = [], threadId = null, modelPin = null, memoryMode = "inherit", climbMode = "inherit", specialty = null, pinned = false, sort, archived = false } = {}, { sharedPaths = [] } = {}) {
    if (!projectId) return err("project_required");
    const cleanName = String(name ?? "").trim();
    if (!cleanName) return err("name_required");
    if (get("studio_departments", id)) return err("department_exists");
    const check = ownershipErrors({ id, projectId, name: cleanName, owns }, sharedPaths);
    if (check.errors.length) return err("ownership_conflict", { errors: check.errors });
    const at = now();
    const order = sort ?? Number(q("SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM studio_departments WHERE project_id = ?").get(String(projectId)).n);
    insert("studio_departments", { id, projectId, name: cleanName, icon, scope, owns: check.owns, threadId, modelPin, memoryMode, climbMode, specialty, pinned, sort: order, archivedAt: archived ? at : null, updatedAt: at });
    return { ok: true, department: getDepartment(id) };
  }

  /** Change any department field except its id, project or archive state. Memory follows the id, so a rename keeps it. */
  function updateDepartment(id, patch = {}, { sharedPaths = [] } = {}) {
    const cur = getDepartment(id);
    if (!cur) return err("not_found");
    const { id: _id, projectId: _p, archived: _a, archivedAt: _at, updatedAt: _u, ...fields } = patch;
    if (fields.name !== undefined) {
      fields.name = String(fields.name ?? "").trim();
      if (!fields.name) return err("name_required");
    }
    if (fields.owns !== undefined) {
      const check = ownershipErrors({ ...cur, owns: fields.owns }, sharedPaths);
      if (check.errors.length) return err("ownership_conflict", { errors: check.errors });
      fields.owns = check.owns;
    }
    touch("studio_departments", id, fields);
    return { ok: true, department: getDepartment(id) };
  }

  function reorderDepartments(projectId, orderedIds) {
    inTransaction(db, () => orderedIds.forEach((id, i) => q("UPDATE studio_departments SET sort = ?, updated_at = ? WHERE id = ? AND project_id = ?").run(i, now(), String(id), String(projectId))));
    return { ok: true, departments: listDepartments(projectId) };
  }

  function archiveDepartment(id, archived = true) {
    const cur = getDepartment(id);
    if (!cur) return err("not_found");
    if (archived === cur.archived) return { ok: true, department: cur };
    if (!archived) {
      const check = ownershipErrors(cur);
      if (check.errors.length) return err("ownership_conflict", { errors: check.errors });
    }
    touch("studio_departments", id, { archivedAt: archived ? now() : null });
    return { ok: true, department: getDepartment(id) };
  }

  const openTasks = (deptId) => all("studio_tasks", `dept_id = ? AND status NOT IN (${marks(TASK_DONE.length)})`, String(deptId), ...TASK_DONE);

  // ---------------------------------------------------------------------------------------------- memory
  const listActiveMemory = (deptId) => all("studio_memory", "dept_id = ? AND superseded_by IS NULL ORDER BY pinned DESC, created_at, rowid", String(deptId));
  const listArchivedMemory = (deptId) => all("studio_memory", "dept_id = ? AND superseded_by IS NOT NULL ORDER BY created_at, rowid", String(deptId));
  const charsOf = (list) => list.reduce((n, m) => n + m.text.length, 0);

  /** Which unpinned entries (oldest first) must be archived so `entry` fits; an error when pins alone fill the cap. */
  function planRoom(active, entry) {
    const pins = active.filter((m) => m.pinned);
    if (entry.text.length > STUDIO_MEMORY_MAX_CHARS) return err("memory_too_long", { maxChars: STUDIO_MEMORY_MAX_CHARS });
    if (pins.length >= STUDIO_MEMORY_MAX_ACTIVE) return err("memory_pin_cap", { max: STUDIO_MEMORY_MAX_ACTIVE });
    if (charsOf(pins) + entry.text.length > STUDIO_MEMORY_MAX_CHARS) return err("memory_char_cap", { maxChars: STUDIO_MEMORY_MAX_CHARS });
    const loose = active.filter((m) => !m.pinned);
    let count = active.length + 1;
    let chars = charsOf(active) + entry.text.length;
    const archive = [];
    while (count > STUDIO_MEMORY_MAX_ACTIVE || chars > STUDIO_MEMORY_MAX_CHARS) {
      const m = loose.shift();
      archive.push(m.id); count--; chars -= m.text.length;
    }
    return { ok: true, archive };
  }
  const archiveMemory = (ids, by = MEMORY_ARCHIVED_OVERFLOW) => { for (const id of ids) update("studio_memory", id, { supersededBy: by }); };

  /** The user's Clear: every active entry, pinned ones too, leaves the prompts. The rows stay readable as archived. */
  function clearMemory(deptId) {
    if (!getDepartment(deptId)) return err("not_found");
    const ids = listActiveMemory(deptId).map((m) => m.id);
    inTransaction(db, () => archiveMemory(ids, "archived:cleared"));
    return { ok: true, cleared: ids.length };
  }

  /**
   * Add one memory entry. A full department archives its oldest unpinned entries to make room (ids in `archived`);
   * when 40 pins fill it, the new entry is refused with { ok: false, error: "memory_pin_cap" }.
   */
  function addMemory({ deptId, kind = "note", text, paths = [], source = "user", pinned = false } = {}) {
    if (!getDepartment(deptId)) return err("not_found");
    const entry = { id: newId("mem"), deptId, kind, text: String(text ?? "").trim(), paths, source, pinned, createdAt: now() };
    if (!entry.text) return err("text_required");
    return inTransaction(db, () => {
      const room = planRoom(listActiveMemory(deptId), entry);
      if (!room.ok) return room;
      archiveMemory(room.archive);
      insert("studio_memory", entry);
      return { ok: true, memory: get("studio_memory", entry.id), archived: room.archive };
    });
  }

  /** Replace an active entry with a new version; the old one stays in the archive and points at its replacement. */
  function supersedeMemory(id, { text, kind, paths, source, pinned } = {}) {
    const old = get("studio_memory", id);
    if (!old) return err("not_found");
    if (old.supersededBy) return err("already_superseded");
    const entry = { ...old, id: newId("mem"), kind: kind ?? old.kind, paths: paths ?? old.paths, source: source ?? old.source, pinned: pinned ?? old.pinned, text: String(text ?? "").trim(), createdAt: now() };
    if (!entry.text) return err("text_required");
    return inTransaction(db, () => {
      const room = planRoom(listActiveMemory(old.deptId).filter((m) => m.id !== id), entry);
      if (!room.ok) return room;
      archiveMemory(room.archive);
      archiveMemory([id], entry.id);
      insert("studio_memory", entry);
      return { ok: true, memory: get("studio_memory", entry.id), archived: room.archive };
    });
  }

  /** Pin / unpin an active entry. It already counts toward the 40, so this can never exceed the cap. */
  function pinMemory(id, pinned = true) {
    const m = get("studio_memory", id);
    if (!m) return err("not_found");
    if (m.supersededBy) return err("already_superseded");
    update("studio_memory", id, { pinned });
    return { ok: true, memory: get("studio_memory", id) };
  }

  // ---------------------------------------------------------------------------------------------- split / merge / delete
  const inFolders = (p, folders) => {
    const n = normalizeDeptPath(p);
    if (!n.ok) return false;
    const k = fold(n.path);
    return folders.some((f) => k === fold(f) || k.startsWith(`${fold(f)}/`));
  };

  /** Memory entries of a department that mention the chosen folders (the pre-checked rows of the Split dialog). */
  function previewSplitMemory(deptId, paths) {
    const folders = paths.map(normalizeDeptPath).filter((n) => n.ok).map((n) => n.path);
    return listActiveMemory(deptId).filter((m) => (m.paths || []).some((p) => inFolders(p, folders)));
  }

  /**
   * Split folders out of a department into a new one with its own permanent id. `paths` must be the parent's folders or
   * sit inside them. `memoryIds` are the entries the user left checked (default: every path-matched entry); entries that
   * do not match the folders are never moved (`skippedMemory`). An entry that also covers other folders is copied.
   */
  function splitDepartment(id, { name, icon, scope, paths = [], memoryIds = null } = {}, { sharedPaths = [] } = {}) {
    const parent = getDepartment(id);
    if (!parent) return err("not_found");
    if (!String(name ?? "").trim()) return err("name_required");
    const chosen = [];
    for (const p of paths) {
      const n = normalizeDeptPath(p);
      if (!n.ok) return err("invalid_path", { path: p, message: n.message });
      if (!inFolders(n.path, parent.owns)) return err("path_not_owned", { path: n.path });
      chosen.push(n.path);
    }
    if (!chosen.length) return err("paths_required");
    const matched = previewSplitMemory(id, chosen);
    const wanted = memoryIds ? new Set(memoryIds) : null;
    const move = wanted ? matched.filter((m) => wanted.has(m.id)) : matched;
    const moving = new Set(move.map((m) => m.id));
    const skippedMemory = (memoryIds || []).filter((x) => !moving.has(x));
    let failed = null;
    try {
      return inTransaction(db, () => {
        const keep = parent.owns.filter((o) => !chosen.some((c) => fold(c) === fold(o)));
        touch("studio_departments", id, { owns: keep });
        const made = createDepartment({ projectId: parent.projectId, name, icon: icon || parent.icon, scope: scope ?? "", owns: chosen, modelPin: parent.modelPin, memoryMode: parent.memoryMode, climbMode: parent.climbMode, specialty: parent.specialty }, { sharedPaths });
        if (!made.ok) { failed = made; throw new Error(made.error); }
        const child = made.department;
        const from = `split:${parent.name} (${id})`;
        for (const m of move) {
          const source = `${from} | ${m.source}`;
          if (m.paths.every((p) => inFolders(p, chosen))) update("studio_memory", m.id, { deptId: child.id, source });
          else insert("studio_memory", { ...m, id: newId("mem"), deptId: child.id, source });
        }
        return { ok: true, department: child, parent: getDepartment(id), movedMemory: [...moving], skippedMemory };
      });
    } catch (e) { if (failed) return failed; throw e; }
  }

  /** Move folders, memory and waiting tasks of `sourceId` into `targetId` (inside the caller's transaction). */
  function mergeInto(source, target) {
    const owns = [...target.owns];
    for (const p of source.owns) if (!owns.some((o) => fold(o) === fold(p))) owns.push(p);
    const others = listDepartments(target.projectId).filter((d) => d.id !== source.id && d.id !== target.id);
    const v = validateOwnership({ departments: [...others, { ...target, owns, archived: false }] }, { caseInsensitive });
    const bad = v.errors.filter((e) => e.deptId === target.id);
    if (bad.length) return err("ownership_conflict", { errors: bad });
    touch("studio_departments", target.id, { owns });
    let active = listActiveMemory(target.id);
    // Pins first, then the newest entries; whatever does not fit is archived in the target, never dropped.
    const incoming = listActiveMemory(source.id).reverse().sort((a, b) => Number(b.pinned) - Number(a.pinned));
    const archived = [];
    for (const m of incoming) {
      const fits = active.length < STUDIO_MEMORY_MAX_ACTIVE && charsOf(active) + m.text.length <= STUDIO_MEMORY_MAX_CHARS;
      update("studio_memory", m.id, { deptId: target.id, source: `merged:${source.name} (${source.id}) | ${m.source}`, ...(fits ? {} : { supersededBy: MEMORY_ARCHIVED_OVERFLOW }) });
      if (fits) active = [...active, m]; else archived.push(m.id);
    }
    q("UPDATE studio_memory SET dept_id = ?, source = ? || source WHERE dept_id = ?").run(target.id, `merged:${source.name} (${source.id}) | `, source.id);
    q(`UPDATE studio_tasks SET dept_id = ?, updated_at = ? WHERE dept_id = ? AND status NOT IN (${marks(TASK_DONE.length)})`).run(target.id, now(), source.id, ...TASK_DONE);
    return { ok: true, archivedMemory: archived };
  }

  function checkMergePair(sourceId, targetId) {
    const source = getDepartment(sourceId);
    const target = getDepartment(targetId);
    if (!source || !target) return err("not_found");
    if (source.id === target.id) return err("same_department");
    if (source.projectId !== target.projectId) return err("different_project");
    if (target.archived) return err("target_archived");
    if (openTasks(source.id).some((t) => t.claimToken)) return err("department_busy");
    return { ok: true, source, target };
  }

  /** Merge one department into another. The source row stays, archived and without folders, so history keeps its name. */
  function mergeDepartments(sourceId, targetId) {
    const pair = checkMergePair(sourceId, targetId);
    if (!pair.ok) return pair;
    return inTransaction(db, () => {
      const r = mergeInto(pair.source, pair.target);
      if (!r.ok) return r;
      touch("studio_departments", sourceId, { owns: [], archivedAt: now() });
      return { ...r, department: getDepartment(targetId) };
    });
  }

  /**
   * Delete a department for good. With `mergeIntoDeptId` its folders, memory and waiting tasks move there first. Without
   * it, a department that still has memory is refused unless `discardMemory: true` says the user confirmed the loss.
   */
  function deleteDepartment(id, { mergeIntoDeptId = null, discardMemory = false } = {}) {
    if (!getDepartment(id)) return err("not_found");
    if (mergeIntoDeptId) {
      const pair = checkMergePair(id, mergeIntoDeptId);
      if (!pair.ok) return pair;
      return inTransaction(db, () => {
        const r = mergeInto(pair.source, pair.target);
        if (!r.ok) return r;
        q("DELETE FROM studio_departments WHERE id = ?").run(String(id));
        return { ...r, department: getDepartment(mergeIntoDeptId) };
      });
    }
    if (openTasks(id).length) return err("department_busy");
    const entries = Number(q("SELECT COUNT(*) AS n FROM studio_memory WHERE dept_id = ?").get(String(id)).n);
    if (entries && !discardMemory) return err("memory_needs_destination", { entries });
    return inTransaction(db, () => {
      q("DELETE FROM studio_memory WHERE dept_id = ?").run(String(id));
      q("DELETE FROM studio_departments WHERE id = ?").run(String(id));
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------------------------------------- directives, jobs, ticks
  /** Store the user's exact words with their SHA-256. Directives are never edited: a change is a new row (`amendsId`). */
  function addDirective({ projectId, jobId = null, messageId = null, text, amendsId = null } = {}) {
    if (!projectId || typeof text !== "string" || !text) return err("text_required");
    if (amendsId && !get("studio_directives", amendsId)) return err("not_found");
    const id = newId("dir");
    insert("studio_directives", { id, projectId, jobId, messageId, text, sha256: sha256(text), amendsId, createdAt: now() });
    return { ok: true, directive: get("studio_directives", id) };
  }

  function createJob({ id = newId("job"), projectId, threadId, status = "planning", workspace = "worktree", limits = {}, spent = {}, ...rest } = {}) {
    if (!projectId || !threadId) return err("project_and_thread_required");
    insert("studio_jobs", { ...rest, id, projectId, threadId, status, workspace, limits, spent, updatedAt: now() });
    return { ok: true, job: get("studio_jobs", id) };
  }

  function savePlanTick({ id = newId("tick"), projectId, jobId, planRev = null, items = [], status = "pending" } = {}) {
    if (!projectId || !jobId) return err("project_and_job_required");
    const row = { projectId, jobId, planRev, items, status, updatedAt: now() };
    if (!update("studio_plan_ticks", id, row)) insert("studio_plan_ticks", { id, ...row });
    return { ok: true, tick: get("studio_plan_ticks", id) };
  }

  // ---------------------------------------------------------------------------------------------- Pollen Queue
  function addTask({ id = newId("task"), jobId, deptId, parentId = null, tier = 1, brief, status = "queued", ...rest } = {}) {
    if (!jobId || !deptId || !brief) return err("job_department_and_brief_required");
    insert("studio_tasks", { ...rest, id, jobId, deptId, parentId, tier, brief, status, updatedAt: now() });
    return { ok: true, task: get("studio_tasks", id) };
  }

  /** Waiting, unclaimed tasks of a job (optionally one department), lowest tier first, then oldest first. */
  const listPollenQueue = (jobId, deptId = null) => (deptId
    ? all("studio_tasks", "job_id = ? AND dept_id = ? AND status = 'queued' AND claim_token IS NULL ORDER BY tier, rowid", String(jobId), String(deptId))
    : all("studio_tasks", "job_id = ? AND status = 'queued' AND claim_token IS NULL ORDER BY tier, rowid", String(jobId)));

  /** Claim a waiting task for one worker. The single conditional UPDATE lets exactly one caller win. */
  function claimTask(taskId, workerId) {
    if (!workerId) return err("worker_required");
    const token = newId("claim");
    const r = q("UPDATE studio_tasks SET claim_token = ?, worker_id = ?, status = 'working', attempt = attempt + 1, updated_at = ? WHERE id = ? AND claim_token IS NULL AND status = 'queued'")
      .run(token, String(workerId), now(), String(taskId));
    if (Number(r.changes) === 1) return { ok: true, claimToken: token, task: get("studio_tasks", taskId) };
    const cur = get("studio_tasks", taskId);
    return err(!cur ? "not_found" : cur.claimToken ? "already_claimed" : "not_queued");
  }

  /** Finish or give back a claimed task. Only the current claim holder may do this, so a late worker changes nothing. */
  function releaseTask(taskId, claimToken, patch = {}) {
    const cur = get("studio_tasks", taskId);
    if (!cur) return err("not_found");
    if (!claimToken || cur.claimToken !== claimToken) return err("claim_lost");
    touch("studio_tasks", taskId, { status: "queued", ...patch, claimToken: null });
    return { ok: true, task: get("studio_tasks", taskId) };
  }

  /** Put the tasks a restart interrupted back in the queue (called when the user resumes the job). */
  function requeuePausedTasks(jobId) {
    const r = q("UPDATE studio_tasks SET status = 'queued', claim_token = NULL, updated_at = ? WHERE job_id = ? AND status = ?").run(now(), String(jobId), PAUSED_ON_RESTART);
    return { ok: true, requeued: Number(r.changes) };
  }

  // ---------------------------------------------------------------------------------------------- snapshots
  function addSnapshot({ id, projectId, jobId = null, runId = null, attempt = null, owns = [], manifestPath, status = "ready" } = {}) {
    if (!id || !projectId || !manifestPath) return err("id_project_and_manifest_required");
    insert("studio_snapshots", { id, projectId, jobId, runId, attempt, owns, manifestPath, status, createdAt: now() });
    return { ok: true, snapshot: getSnapshot(id) };
  }
  const withUndo = (s) => s && { ...s, undoAvailable: !SNAPSHOT_CLOSED.includes(s.status) };
  const getSnapshot = (id) => withUndo(get("studio_snapshots", id));
  const manifestFile = (p) => (path.isAbsolute(p) || !dataDir ? p : path.join(dataDir, p));

  /**
   * Backups never contain the snapshot files, so after a restore (or a manual cleanup) their rows may point at nothing.
   * Marks those snapshots and their jobs "orphaned": Undo is disabled instead of failing halfway.
   */
  function reconcileOrphanedSnapshots() {
    const missing = all("studio_snapshots", `status NOT IN (${marks(SNAPSHOT_CLOSED.length)})`, ...SNAPSHOT_CLOSED).filter((s) => !exists(manifestFile(s.manifestPath)));
    const jobs = new Set();
    if (missing.length) {
      inTransaction(db, () => {
        for (const s of missing) {
          update("studio_snapshots", s.id, { status: "orphaned" });
          const job = s.jobId && get("studio_jobs", s.jobId);
          if (!job || job.status === "orphaned") continue;
          touch("studio_jobs", job.id, { status: "orphaned", reason: `Undo is not available: the saved file copies are missing on this PC (job was "${job.status}").` });
          jobs.add(job.id);
        }
      });
    }
    return { snapshots: missing.map((s) => s.id), jobs: [...jobs] };
  }

  // ---------------------------------------------------------------------------------------------- Honey Climb
  function createHillRun({ id = newId("hill"), projectId, kind, spec, status = "ready", spent = {}, ...rest } = {}) {
    if (!projectId || !kind || spec == null) return err("project_kind_and_spec_required");
    insert("hill_runs", { ...rest, id, projectId, kind, spec, specSha: sha256(json(spec)), status, spent, updatedAt: now() });
    return { ok: true, run: get("hill_runs", id) };
  }
  function addHillAttempt({ runId, n, at = now(), ...rest } = {}) {
    if (!get("hill_runs", runId)) return err("not_found");
    return inTransaction(db, () => {
      const num = n ?? Number(q("SELECT COALESCE(MAX(n), 0) + 1 AS n FROM hill_attempts WHERE run_id = ?").get(String(runId)).n);
      if (q("SELECT 1 AS x FROM hill_attempts WHERE run_id = ? AND n = ?").get(String(runId), num)) return err("attempt_exists");
      insert("hill_attempts", { ...rest, runId, n: num, at });
      return { ok: true, attempt: readRow("hill_attempts", q("SELECT * FROM hill_attempts WHERE run_id = ? AND n = ?").get(String(runId), num)) };
    });
  }

  // ---------------------------------------------------------------------------------------------- council runs
  function saveCouncilRun({ id = newId("council"), createdAt, ...run } = {}) {
    if (!run.projectId) return err("project_required");
    const at = now();
    if (!update("council_runs", id, { ...run, updatedAt: at })) insert("council_runs", { ...run, id, createdAt: createdAt ?? at, updatedAt: at });
    return { ok: true, run: get("council_runs", id) };
  }
  /** Newest first, without the (large) result payload; read one run for that. */
  const listCouncilRuns = (projectId, { limit = 50 } = {}) => all("council_runs", "project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", String(projectId), limit)
    .map(({ result, ...r }) => ({ ...r, headline: result?.headline ?? null }));

  // ---------------------------------------------------------------------------------------------- boot + summary
  /** Park everything that was running when the app closed. Nothing here ever starts work again by itself. */
  function pauseActiveJobsOnBoot() {
    const active = marks(ACTIVE_STUDIO_STATUSES.length);
    const at = now();
    return inTransaction(db, () => {
      const park = (table) => Number(q(`UPDATE ${table} SET status = ?, reason = ?, updated_at = ? WHERE status IN (${active})`).run(PAUSED_ON_RESTART, RESTART_REASON, at, ...ACTIVE_STUDIO_STATUSES).changes);
      const jobs = park("studio_jobs");
      const hillRuns = park("hill_runs");
      // The worker that held each claim died with the app, so the claim is cleared; the task waits for Resume.
      const tasks = Number(q(`UPDATE studio_tasks SET status = ?, claim_token = NULL, updated_at = ? WHERE status IN (${active})`).run(PAUSED_ON_RESTART, at, ...ACTIVE_STUDIO_STATUSES).changes);
      const councils = Number(q("UPDATE council_runs SET status = 'interrupted', updated_at = ? WHERE status = 'running'").run(at).changes);
      return { jobs, hillRuns, tasks, councils };
    });
  }

  /** Lightweight Studio block for GET /api/state: names, counts and statuses only (no memory, briefs or results). */
  function getStudioSummary(projectId) {
    const pid = String(projectId);
    const counts = new Map(q(`SELECT m.dept_id AS id, COUNT(*) AS n, SUM(m.pinned) AS pins FROM studio_memory m JOIN studio_departments d ON d.id = m.dept_id
      WHERE d.project_id = ? AND m.superseded_by IS NULL GROUP BY m.dept_id`).all(pid).map((r) => [r.id, r]));
    const tasks = new Map(q(`SELECT t.dept_id AS id, SUM(t.status = 'queued') AS queued, SUM(t.status = 'working') AS working FROM studio_tasks t JOIN studio_departments d ON d.id = t.dept_id
      WHERE d.project_id = ? GROUP BY t.dept_id`).all(pid).map((r) => [r.id, r]));
    const departments = listDepartments(pid).map((d) => ({
      id: d.id, name: d.name, icon: d.icon, threadId: d.threadId, sort: d.sort, pinned: d.pinned, climbMode: d.climbMode, ownsCount: d.owns.length,
      memoryCount: Number(counts.get(d.id)?.n || 0), memoryPinned: Number(counts.get(d.id)?.pins || 0),
      queued: Number(tasks.get(d.id)?.queued || 0), working: Number(tasks.get(d.id)?.working || 0),
    }));
    return {
      projectId: pid, departmentCount: departments.length, departments,
      archivedCount: Number(q("SELECT COUNT(*) AS n FROM studio_departments WHERE project_id = ? AND archived_at IS NOT NULL").get(pid).n),
      jobs: q(`SELECT id, thread_id AS threadId, status, workspace, reason, updated_at AS updatedAt FROM studio_jobs WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 10`).all(pid).map((r) => ({ ...r })),
      hillRuns: q(`SELECT id, dept_id AS deptId, kind, status, reason, deadline_at AS deadlineAt, updated_at AS updatedAt FROM hill_runs WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 10`).all(pid).map((r) => ({ ...r })),
    };
  }

  return {
    // departments
    createDepartment, getDepartment, listDepartments, updateDepartment, reorderDepartments, archiveDepartment,
    splitDepartment, previewSplitMemory, mergeDepartments, deleteDepartment,
    // memory
    addMemory, supersedeMemory, pinMemory, clearMemory, listActiveMemory, listArchivedMemory,
    // directives, jobs, plan ticks
    addDirective, getDirective: (id) => get("studio_directives", id),
    listDirectives: (projectId) => all("studio_directives", "project_id = ? ORDER BY created_at, rowid", String(projectId)),
    createJob, getJob: (id) => get("studio_jobs", id), updateJob: patchRow("studio_jobs", "job"),
    listJobs: (projectId) => all("studio_jobs", "project_id = ? ORDER BY updated_at DESC, rowid DESC", String(projectId)),
    savePlanTick, listPlanTicks: (jobId) => all("studio_plan_ticks", "job_id = ? ORDER BY rowid", String(jobId)),
    // Pollen Queue
    addTask, getTask: (id) => get("studio_tasks", id), updateTask: patchRow("studio_tasks", "task"),
    listTasks: (jobId) => all("studio_tasks", "job_id = ? ORDER BY tier, rowid", String(jobId)),
    listPollenQueue, claimTask, releaseTask, requeuePausedTasks,
    recordUsageEvent: (event) => recordUsageEvent(db, event),
    // snapshots
    addSnapshot, getSnapshot, reconcileOrphanedSnapshots,
    listSnapshots: (projectId) => all("studio_snapshots", "project_id = ? ORDER BY created_at DESC, rowid DESC", String(projectId)).map(withUndo),
    /** Every project's rows, oldest first (the storage clean-up). */
    listAllSnapshots: () => all("studio_snapshots", "1 = 1 ORDER BY created_at, rowid").map(withUndo),
    updateSnapshotStatus: (id, status) => (update("studio_snapshots", id, { status }) ? { ok: true, snapshot: getSnapshot(id) } : err("not_found")),
    // Honey Climb
    createHillRun, getHillRun: (id) => get("hill_runs", id), updateHillRun: patchRow("hill_runs", "run"),
    listHillRuns: (projectId) => all("hill_runs", "project_id = ? ORDER BY updated_at DESC, rowid DESC", String(projectId)),
    addHillAttempt, listHillAttempts: (runId) => all("hill_attempts", "run_id = ? ORDER BY n", String(runId)),
    // council
    saveCouncilRun, getCouncilRun: (id) => get("council_runs", id), listCouncilRuns,
    // app-level
    pauseActiveJobsOnBoot, getStudioSummary,
  };
}
