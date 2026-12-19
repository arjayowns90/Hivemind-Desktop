// v2.0.0 Phase 4 — Pillar #15: installable plugin system (local-only, capability-checked, disabled by default).
// Zero third-party deps. Plugins never get the password vault, raw state, or filesystem access outside broker handlers.
import fs from "node:fs";
import path from "node:path";
import { isPathContained, isRemoteOrNetworkPath } from "./platform.mjs";

export const PLUGIN_PERMISSIONS = Object.freeze([
  "read_project", "write_project", "network", "notifications", "ui_panel", "commands", "skills",
]);
export const PLUGIN_TYPES = Object.freeze(["panel", "tool", "skill_pack"]);

/** Broker method → required permission. Anything not listed here is rejected outright. */
export const BROKER_METHOD_PERMISSIONS = Object.freeze({
  "project.read": "read_project",
  "project.list": "read_project",
  "project.write": "write_project",
  "net.fetch": "network",
  "notify": "notifications",
  "ui.render": "ui_panel",
  "ui.resize": "ui_panel",
  "commands.register": "commands",
  "commands.run": "commands",
  "skills.register": "skills",
  "skills.list": "skills",
});

const ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const GH_PART_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
const MAX_COPY_FILES = 2000;
const MAX_COPY_BYTES = 50 * 1024 * 1024;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Shared relative-path safety check (entry fields and archive entries). Returns an error string or null. */
function unsafeRelativePathReason(p) {
  if (typeof p !== "string" || p.length === 0) return "empty path";
  if (p.length > 260) return "path too long";
  if (p.includes("\0")) return "null byte";
  if (/[\u0000-\u001f]/.test(p)) return "control character";
  if (/^[\\/]{2}/.test(p)) return "UNC path";
  if (/^[\\/]/.test(p)) return "absolute path";
  if (/^[A-Za-z]:/.test(p) || p.includes(":")) return "drive letter or stream";
  if (p.split(/[\\/]+/).some((seg) => seg === "..")) return "parent traversal";
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return "URL scheme";
  return null;
}

export function validateManifest(raw) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ["manifest must be an object"] };
  const { id, name, version, type, description = "", entry, permissions = [] } = raw;
  if (typeof id !== "string" || !ID_RE.test(id)) errors.push("id must match ^[a-z0-9][a-z0-9-]{1,48}$");
  if (typeof name !== "string" || name.trim().length < 1 || name.length > 60) errors.push("name must be 1..60 chars");
  if (typeof version !== "string" || !SEMVER_RE.test(version)) errors.push("version must be semver X.Y.Z");
  if (!PLUGIN_TYPES.includes(type)) errors.push(`type must be one of ${PLUGIN_TYPES.join(", ")}`);
  if (typeof description !== "string" || description.length > 240) errors.push("description must be a string <= 240 chars");
  const entryReason = unsafeRelativePathReason(entry);
  if (entryReason) errors.push(`entry is unsafe (${entryReason})`);
  if (!Array.isArray(permissions)) errors.push("permissions must be an array");
  else {
    for (const p of permissions) {
      if (typeof p !== "string" || !PLUGIN_PERMISSIONS.includes(p)) errors.push(`unknown permission: ${String(p).slice(0, 40)}`);
    }
    if (new Set(permissions).size !== permissions.length) errors.push("permissions must not repeat");
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    manifest: Object.freeze({
      id, name: name.trim(), version, type, description, entry: entry.replace(/\\/g, "/"),
      permissions: Object.freeze([...permissions]),
    }),
  };
}

/** Accepts only commit-pinned GitHub sources: https://github.com/<owner>/<repo>@<sha40> or /tree/<sha40>. */
export function parsePinnedGithubSource(url) {
  if (typeof url !== "string") return { ok: false, error: "source must be a string" };
  const s = url.trim();
  if (!/^https:\/\//i.test(s)) return { ok: false, error: "only https://github.com sources are allowed" };
  let rest;
  const m = /^https:\/\/github\.com\/(.+)$/.exec(s);
  if (!m) return { ok: false, error: "only https://github.com sources are allowed" };
  rest = m[1].replace(/\/+$/, "");
  let owner, repo, commit;
  const at = /^([^/@]+)\/([^/@]+)@([^/@?#]+)$/.exec(rest);
  const tree = /^([^/@]+)\/([^/@]+)\/tree\/([^/@?#]+)$/.exec(rest);
  if (at) [, owner, repo, commit] = at;
  else if (tree) [, owner, repo, commit] = tree;
  else return { ok: false, error: "source must be pinned: <owner>/<repo>@<40-hex commit>" };
  repo = repo.replace(/\.git$/i, "");
  if (!GH_PART_RE.test(owner) || !GH_PART_RE.test(repo) || owner.includes("..") || repo.includes("..")) {
    return { ok: false, error: "invalid owner or repo" };
  }
  if (!SHA_RE.test(commit)) return { ok: false, error: "commit must be a full 40-hex SHA (floating refs are rejected)" };
  return { ok: true, owner, repo, commit };
}

/** Zip Slip / traversal guard for archive entry names. */
export function checkArchiveEntriesSafe(entries) {
  if (!Array.isArray(entries)) return { ok: false, bad: [{ entry: String(entries), reason: "entries must be an array" }] };
  const bad = [];
  for (const e of entries) {
    const reason = unsafeRelativePathReason(e);
    if (reason) bad.push({ entry: String(e).replace(/\0/g, "\\0"), reason });
  }
  return { ok: bad.length === 0, bad };
}

export function diffPermissions(approvedPerms = [], nextPerms = []) {
  const a = new Set(approvedPerms || []);
  const b = new Set(nextPerms || []);
  const added = [...b].filter((p) => !a.has(p));
  const removed = [...a].filter((p) => !b.has(p));
  return { added, removed, requiresReapproval: added.length > 0 };
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/** Recursive copy that never follows or recreates symlinks/junctions and caps size. */
function safeCopyDir(src, dest, budget = { files: 0, bytes: 0 }) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (unsafeRelativePathReason(ent.name)) continue;
    const from = path.join(src, ent.name);
    const to = path.join(dest, ent.name);
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) safeCopyDir(from, to, budget);
    else if (st.isFile()) {
      budget.files += 1; budget.bytes += st.size;
      if (budget.files > MAX_COPY_FILES || budget.bytes > MAX_COPY_BYTES) throw new Error("plugin is too large");
      fs.copyFileSync(from, to);
    }
  }
}

export function createPluginRegistry({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("dataDir is required");
  const registryFile = path.join(dataDir, "plugins.json");
  const pluginsRoot = path.join(dataDir, "plugins");

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(registryFile, "utf8"));
      if (isPlainObject(parsed) && isPlainObject(parsed.plugins)) return parsed;
    } catch { /* fresh */ }
    return { version: 1, localOnly: true, plugins: {} };
  }
  let state = load();
  state.localOnly = true;
  const save = () => atomicWriteJson(registryFile, { version: 1, localOnly: true, plugins: state.plugins });
  const clone = (r) => (r ? JSON.parse(JSON.stringify(r)) : null);

  function installFromDir(srcDir, { source = "local" } = {}) {
    if (typeof srcDir !== "string" || !srcDir.trim()) throw new Error("source directory is required");
    if (/^[\\/]{2}/.test(srcDir.trim()) || isRemoteOrNetworkPath(srcDir)) throw new Error("network/UNC plugin sources are not allowed");
    const srcStat = fs.statSync(srcDir);
    if (!srcStat.isDirectory()) throw new Error("source must be a directory");
    const manifestPath = path.join(srcDir, "plugin.json");
    if (!isPathContained(srcDir, manifestPath).ok) throw new Error("plugin.json escapes the source directory");
    if (fs.lstatSync(manifestPath).isSymbolicLink()) throw new Error("plugin.json must not be a symlink");
    let raw;
    try { raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { throw new Error("plugin.json is not valid JSON"); }
    const v = validateManifest(raw);
    if (!v.ok) { const err = new Error(`invalid manifest: ${v.errors.join("; ")}`); err.errors = v.errors; throw err; }
    const manifest = v.manifest;
    const entryAbs = path.join(srcDir, manifest.entry);
    const contained = isPathContained(srcDir, entryAbs);
    if (!contained.ok) throw new Error(`entry escapes the plugin directory (${contained.reason})`);
    if (!fs.statSync(entryAbs).isFile()) throw new Error("entry must be a file");

    fs.mkdirSync(pluginsRoot, { recursive: true });
    const installDir = path.join(pluginsRoot, manifest.id);
    const staging = path.join(pluginsRoot, `.staging-${manifest.id}-${now()}`);
    try {
      safeCopyDir(srcDir, staging);
      if (!fs.existsSync(path.join(staging, manifest.entry))) throw new Error("entry was not copied (symlinked entries are refused)");
      if (fs.existsSync(installDir)) {
        if (!isPathContained(pluginsRoot, installDir).ok) throw new Error("existing install dir escapes the plugins root");
        fs.rmSync(installDir, { recursive: true, force: true });
      }
      fs.renameSync(staging, installDir);
    } finally {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }

    const ts = now();
    const prev = state.plugins[manifest.id];
    let record;
    if (prev) {
      const diff = diffPermissions(prev.approvedPermissions, manifest.permissions);
      const keptApproved = prev.approvedPermissions.filter((p) => manifest.permissions.includes(p));
      record = {
        ...prev, manifest, installDir, source: String(source), updatedAt: ts,
        approvedPermissions: keptApproved,
        enabled: diff.requiresReapproval ? false : Boolean(prev.enabled),
        requiresReapproval: diff.requiresReapproval || Boolean(prev.requiresReapproval && !prev.enabled),
        pendingPermissions: diff.added,
      };
    } else {
      record = {
        id: manifest.id, manifest, installDir, source: String(source),
        enabled: false, approvedPermissions: [], installedAt: ts, updatedAt: ts,
        requiresReapproval: manifest.permissions.length > 0, pendingPermissions: [...manifest.permissions],
      };
    }
    state.plugins[manifest.id] = record;
    save();
    return clone(record);
  }

  function approveAndEnable(id, approvedPermissions = []) {
    const rec = state.plugins[id];
    if (!rec) throw new Error("unknown plugin");
    if (!Array.isArray(approvedPermissions)) throw new Error("approvedPermissions must be an array");
    const approved = new Set(approvedPermissions.filter((p) => PLUGIN_PERMISSIONS.includes(p)));
    const missing = rec.manifest.permissions.filter((p) => !approved.has(p));
    if (missing.length) {
      const err = new Error(`missing approval for: ${missing.join(", ")}`);
      err.missing = missing;
      throw err;
    }
    rec.approvedPermissions = [...rec.manifest.permissions];
    rec.enabled = true;
    rec.requiresReapproval = false;
    rec.pendingPermissions = [];
    rec.updatedAt = now();
    save();
    return clone(rec);
  }

  function disable(id) {
    const rec = state.plugins[id];
    if (!rec) throw new Error("unknown plugin");
    rec.enabled = false;
    rec.updatedAt = now();
    save();
    return clone(rec);
  }

  function uninstall(id) {
    const rec = state.plugins[id];
    if (!rec) return false;
    if (!ID_RE.test(id)) throw new Error("invalid plugin id");
    const dir = path.join(pluginsRoot, id);
    if (fs.existsSync(dir)) {
      const c = isPathContained(pluginsRoot, dir);
      if (!c.ok || path.resolve(c.resolvedTarget) === path.resolve(c.resolvedRoot)) throw new Error("refusing to remove outside the plugins dir");
      fs.rmSync(dir, { recursive: true, force: true });
    }
    delete state.plugins[id];
    save();
    return true;
  }

  const list = () => Object.values(state.plugins).map(clone);
  const get = (id) => clone(state.plugins[id]);

  function createBroker(id, handlers = {}) {
    const methods = new Map();
    for (const [name, fn] of Object.entries(handlers || {})) {
      if (typeof fn === "function" && Object.hasOwn(BROKER_METHOD_PERMISSIONS, name)) methods.set(name, fn);
    }
    async function call(method, args) {
      const rec = state.plugins[id];
      if (!rec) throw new Error("unknown plugin");
      if (!rec.enabled) throw new Error("plugin is disabled");
      if (typeof method !== "string" || !Object.hasOwn(BROKER_METHOD_PERMISSIONS, method)) throw new Error(`method not allowed: ${String(method).slice(0, 60)}`);
      const need = BROKER_METHOD_PERMISSIONS[method];
      if (!rec.approvedPermissions.includes(need)) throw new Error(`permission denied: ${method} requires ${need}`);
      const fn = methods.get(method);
      if (!fn) throw new Error(`method not available: ${method}`);
      return fn(args, Object.freeze({ pluginId: id, permission: need }));
    }
    return Object.freeze({ call, methods: () => [...methods.keys()] });
  }

  return Object.freeze({
    localOnly: true, registryFile, pluginsRoot,
    installFromDir, approveAndEnable, disable, uninstall, list, get, createBroker,
  });
}
