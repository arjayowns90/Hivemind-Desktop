// v2.0.0 Phase 4 — Pillar #15: installable plugin system (local-only, capability-checked, disabled by default).
// v2.4 Wave C2: installs live in <dataDir>/plugins-v2 (PLUGINS_V2_DIR). <dataDir>/plugins belongs to server/extensions.mjs
// (HMD UI plugins & themes) alone, so the two systems can never overwrite or uninstall each other's folders.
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
export const PLUGINS_V2_DIR = "plugins-v2";
/** JSON installs (Install Plugin in Options): at most this many files / bytes. */
export const PLUGIN_JSON_MAX_FILES = 64;
export const PLUGIN_JSON_MAX_BYTES = 1024 * 1024;
/** The sandboxed frame serves an entry of at most this size. */
export const PLUGIN_ENTRY_MAX_BYTES = 512 * 1024;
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
  const pluginsRoot = path.join(dataDir, PLUGINS_V2_DIR);

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(registryFile, "utf8"));
      if (isPlainObject(parsed) && isPlainObject(parsed.plugins)) return parsed;
    } catch { /* fresh */ }
    return { version: 1, localOnly: true, plugins: {} };
  }
  let state = load();
  state.localOnly = true;
  // v2.4 Wave C2: a record from an older build that installed into the shared <dataDir>/plugins folder is never served
  // from there again: it stays listed, disabled, flagged for a reinstall into plugins-v2.
  for (const rec of Object.values(state.plugins)) {
    if (rec && typeof rec === "object" && (typeof rec.installDir !== "string" || !isPathContained(pluginsRoot, rec.installDir).ok)) {
      rec.enabled = false; rec.needsReinstall = true;
    }
  }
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

    return commitInstall(manifest, (staging) => safeCopyDir(srcDir, staging), source);
  }

  /** Copy into a staging folder, swap it into <pluginsRoot>/<id>, then record it (permission re-approval on change). */
  function commitInstall(manifest, fill, source) {
    fs.mkdirSync(pluginsRoot, { recursive: true });
    const installDir = path.join(pluginsRoot, manifest.id);
    const staging = path.join(pluginsRoot, `.staging-${manifest.id}-${now()}`);
    try {
      fill(staging);
      if (!fs.existsSync(path.join(staging, manifest.entry))) throw new Error("entry was not copied (symlinked entries are refused)");
      if (fs.existsSync(installDir)) {
        if (!isPathContained(pluginsRoot, installDir).ok) throw new Error("existing install dir escapes the plugins root");
        fs.rmSync(installDir, { recursive: true, force: true });
      }
      fs.renameSync(staging, installDir);
    } finally {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }

    return recordInstall(manifest, installDir, source);
  }

  function recordInstall(manifest, installDir, source) {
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
      delete record.needsReinstall;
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

  /**
   * v2.4 Wave C2: install from a manifest JSON + its text files ({ "ui/index.html": "<!doctype html>…" }) — the Options
   * "Install Plugin" path. Same manifest validation; every file path is checked for traversal / UNC / drive / streams.
   */
  function installFromManifest(rawManifest, files = {}, { source = "json" } = {}) {
    const v = validateManifest(rawManifest);
    if (!v.ok) { const err = new Error(`invalid manifest: ${v.errors.join("; ")}`); err.errors = v.errors; throw err; }
    const manifest = v.manifest;
    if (!isPlainObject(files)) throw new Error("files must be an object of relative path -> text");
    const entries = Object.entries(files);
    if (entries.length > PLUGIN_JSON_MAX_FILES) throw new Error(`a plugin may contain at most ${PLUGIN_JSON_MAX_FILES} files`);
    let bytes = 0;
    const clean = [];
    for (const [rel, text] of entries) {
      const reason = unsafeRelativePathReason(rel);
      if (reason) throw new Error(`unsafe file path ${String(rel).slice(0, 80)} (${reason})`);
      const norm = rel.replace(/\\/g, "/");
      if (norm.toLowerCase() === "plugin.json") continue; // the manifest is written from the validated object only
      if (typeof text !== "string") throw new Error(`file ${norm.slice(0, 80)} must be text`);
      bytes += Buffer.byteLength(text, "utf8");
      if (bytes > PLUGIN_JSON_MAX_BYTES) throw new Error("plugin is too large");
      clean.push([norm, text]);
    }
    if (!clean.some(([rel]) => rel === manifest.entry)) throw new Error(`files must include the entry ${manifest.entry}`);
    return commitInstall(manifest, (staging) => {
      fs.mkdirSync(staging, { recursive: true });
      for (const [rel, text] of clean) {
        const dest = path.join(staging, ...rel.split("/"));
        const relOut = path.relative(staging, dest);
        if (!relOut || relOut.startsWith("..") || path.isAbsolute(relOut)) throw new Error("file escapes the plugin folder"); // rel was already validated
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, text, "utf8");
      }
      fs.writeFileSync(path.join(staging, "plugin.json"), JSON.stringify({ ...manifest, permissions: [...manifest.permissions] }, null, 2), "utf8");
    }, source);
  }

  /** v2.4 Wave C2 Reload: re-read <pluginsRoot>/<id>/plugin.json; new permissions disable it until re-approved. */
  function reload(id) {
    const rec = state.plugins[id];
    if (!rec) throw new Error("unknown plugin");
    if (!ID_RE.test(id)) throw new Error("invalid plugin id");
    const dir = path.join(pluginsRoot, id);
    if (!fs.existsSync(dir) || !isPathContained(pluginsRoot, dir).ok) throw new Error("plugin folder is missing; install it again");
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf8")); } catch { throw new Error("plugin.json is not valid JSON"); }
    const v = validateManifest(raw);
    if (!v.ok) throw new Error(`invalid manifest: ${v.errors.join("; ")}`);
    if (v.manifest.id !== id) throw new Error("plugin.json id changed; install it as a new plugin");
    const entryAbs = path.join(dir, v.manifest.entry);
    if (!isPathContained(dir, entryAbs).ok || !fs.existsSync(entryAbs)) throw new Error("entry is missing");
    return recordInstall(v.manifest, dir, rec.source || "local");
  }

  /**
   * v2.4 Wave C2: the HTML document an ENABLED plugin runs in (served by GET /api/plugins/frame under a sandbox CSP).
   * .html entries are served as-is; .js entries are wrapped in a minimal page. null when disabled / missing / too big.
   */
  function frameDocument(id) {
    const rec = typeof id === "string" && ID_RE.test(id) ? state.plugins[id] : null;
    if (!rec || !rec.enabled || rec.needsReinstall) return null;
    const dir = path.join(pluginsRoot, id);
    const entryAbs = path.join(dir, rec.manifest.entry);
    const c = isPathContained(dir, entryAbs);
    if (!c.ok) return null;
    let st;
    try { st = fs.lstatSync(entryAbs); } catch { return null; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > PLUGIN_ENTRY_MAX_BYTES) return null;
    const text = fs.readFileSync(entryAbs, "utf8");
    if (/\.html?$/i.test(rec.manifest.entry)) return text;
    if (/\.m?js$/i.test(rec.manifest.entry)) return `<!doctype html><meta charset="utf-8"><body><script>${text.replace(/<\/script/gi, "<\\/script")}</script></body>`;
    return null;
  }

  function approveAndEnable(id, approvedPermissions = []) {
    const rec = state.plugins[id];
    if (!rec) throw new Error("unknown plugin");
    if (rec.needsReinstall) throw new Error("this plugin was installed by an older version; install it again first");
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
    installFromDir, installFromManifest, reload, frameDocument, approveAndEnable, disable, uninstall, list, get, createBroker,
  });
}
