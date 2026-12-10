// Multi-CLI + local model server auto-discovery.
// Only locates official, unmodified CLI binaries and probes local HTTP model servers.
// Never reads or extracts credentials.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

export const TIERS = ["flagship", "mid", "budget", "local"];

const CHEAP_CAPS = ["read_heavy", "web_research", "summarize", "boilerplate"];
const CODE_CAPS = ["code", "fix", "build", "test"];

/**
 * Provider catalog. A provider is a routable "seat": one CLI (or local server) + one default model.
 * Several providers may share one CLI binary (e.g. claude CLI powers both `fable` and `claude`).
 */
export const PROVIDER_CATALOG = {
  fable: {
    label: "Queen Bee · Fable 5.2 High", short: "Fable", cli: "claude", runner: "claude",
    model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude",
    capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn",
  },
  claude: {
    label: "Claude CLI · Opus 5.5", short: "Claude", cli: "claude", runner: "claude",
    model: "claude-opus-5-5", effort: "medium", tier: "flagship", quotaGroup: "claude",
    capabilities: [...CODE_CAPS, "review", ...CHEAP_CAPS], defaultPrio: "burn",
  },
  gclaude: {
    label: "Google Claude · Opus 5.5 (agy)", short: "G-Opus", cli: "agy", runner: "agy",
    model: "claude-opus-5-5", effort: "medium", tier: "flagship", quotaGroup: "agy-3p",
    capabilities: [...CODE_CAPS, "review", ...CHEAP_CAPS], defaultPrio: "normal",
  },
  gemini: {
    label: "Google Gemini · Neon 4 (agy)", short: "Gemini", cli: "agy", runner: "agy",
    model: "gemini-4-neon", effort: "medium", tier: "flagship", quotaGroup: "agy-gemini",
    capabilities: [...CODE_CAPS, "review", ...CHEAP_CAPS], defaultPrio: "save",
  },
  codex: {
    label: "Codex CLI · Astra 6.2", short: "Codex", cli: "codex", runner: "codex",
    model: "gpt-6.2-astra", effort: "medium", tier: "flagship", quotaGroup: "codex",
    capabilities: [...CODE_CAPS, "review", "read_heavy", "summarize", "boilerplate"], defaultPrio: "burn",
  },
  copilot: {
    label: "GitHub Copilot CLI", short: "Copilot", cli: "copilot", runner: "copilot",
    model: "", effort: "medium", tier: "mid", quotaGroup: "copilot",
    capabilities: [...CODE_CAPS, "summarize", "boilerplate"], defaultPrio: "normal",
  },
  qwen: {
    label: "Qwen Code CLI", short: "Qwen", cli: "qwen", runner: "qwen",
    model: "", effort: "medium", tier: "budget", quotaGroup: "qwen",
    capabilities: ["read_heavy", "web_research", "summarize", "code", "boilerplate"], defaultPrio: "burn",
  },
  gemini_cli: {
    label: "Gemini CLI", short: "GemCLI", cli: "gemini", runner: "generic",
    model: "", effort: "medium", tier: "budget", quotaGroup: "gemini_cli",
    capabilities: ["read_heavy", "web_research", "summarize", "code", "boilerplate"], defaultPrio: "normal",
  },
  aider: {
    label: "Aider", short: "Aider", cli: "aider", runner: "generic",
    model: "", effort: "medium", tier: "mid", quotaGroup: "aider",
    capabilities: [...CODE_CAPS, "boilerplate"], defaultPrio: "normal",
  },
  opencode: {
    label: "OpenCode", short: "OpenCode", cli: "opencode", runner: "generic",
    model: "", effort: "medium", tier: "mid", quotaGroup: "opencode",
    capabilities: [...CODE_CAPS, "summarize", "boilerplate"], defaultPrio: "normal",
  },
  ollama: {
    label: "Ollama (local)", short: "Ollama", local: "ollama", runner: "local",
    model: "", effort: "medium", tier: "local", quotaGroup: "local",
    capabilities: ["read_heavy", "summarize", "boilerplate", "code"], defaultPrio: "burn",
  },
  lmstudio: {
    label: "LM Studio (local)", short: "LMStudio", local: "openai", runner: "local",
    model: "", effort: "medium", tier: "local", quotaGroup: "local",
    capabilities: ["read_heavy", "summarize", "boilerplate", "code"], defaultPrio: "burn",
  },
};

export const DEFAULT_ORDER = [
  "gclaude", "claude", "codex", "copilot", "qwen", "gemini", "gemini_cli", "aider", "opencode", "ollama", "lmstudio", "fable",
];

export const DEFAULT_LOCAL_ENDPOINTS = [
  { id: "ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434" },
  { id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234" },
];

const isWin = (platform) => platform === "win32";

/** Recursive newest-mtime lookup for an executable name below rootDir. */
export function findNewestExe(rootDir, exeName, maxDepth = 5) {
  if (!rootDir) return null;
  let best = null;
  const target = exeName.toLowerCase();
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.toLowerCase() === target) {
        try {
          const mt = fs.statSync(full).mtimeMs;
          if (!best || mt > best.mt) best = { full, mt };
        } catch { /* unreadable */ }
      }
    }
  };
  walk(rootDir, 0);
  return best?.full || null;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** Locate a command on PATH (respects PATHEXT on Windows). */
export function whichOnPath(name, { env = process.env, platform = process.platform } = {}) {
  const pathVar = env.PATH || env.Path || env.path || "";
  const dirs = pathVar.split(isWin(platform) ? ";" : ":").filter(Boolean);
  const exts = isWin(platform)
    ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())
    : [""];
  for (const d of dirs) {
    for (const ext of exts) {
      const full = path.join(d.replace(/^"|"$/g, ""), name + ext);
      if (isFile(full)) return full;
    }
  }
  return null;
}

/** Candidate install locations (besides PATH) per CLI, for the current OS. */
export function cliCandidates(cli, { env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const la = env.LOCALAPPDATA || "";
  const ad = env.APPDATA || "";
  const out = [];
  const npmBin = (n) => (isWin(platform)
    ? [path.join(ad, "npm", `${n}.cmd`), path.join(ad, "npm", `${n}.exe`)]
    : [path.join(home, ".npm-global", "bin", n), "/usr/local/bin/" + n, "/opt/homebrew/bin/" + n, path.join(home, ".local", "bin", n)]);
  switch (cli) {
    case "claude":
      if (isWin(platform)) {
        out.push({ newest: path.join(la, "Claude-Data"), exe: "claude.exe", depth: 5 });
        out.push(path.join(home, ".local", "bin", "claude.exe"));
      } else {
        out.push(path.join(home, ".local", "bin", "claude"), path.join(home, ".claude", "local", "claude"));
      }
      out.push(...npmBin("claude"));
      break;
    case "codex":
      if (isWin(platform)) out.push({ newest: path.join(la, "OpenAI", "Codex", "bin"), exe: "codex.exe", depth: 4 });
      out.push(...npmBin("codex"));
      break;
    case "agy":
      if (isWin(platform)) out.push(path.join(la, "agy", "bin", "agy.exe"));
      else out.push(path.join(home, ".local", "bin", "agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy");
      break;
    case "qwen":
      out.push(...npmBin("qwen"));
      if (!isWin(platform)) out.push(path.join(home, ".qwen", "bin", "qwen"));
      break;
    case "copilot":
      out.push(...npmBin("copilot"));
      if (isWin(platform)) {
        out.push(path.join(la, "Programs", "Microsoft VS Code", "bin", "copilot-shim", "copilot.exe"));
        out.push(path.join(env.ProgramFiles || "C:\\Program Files", "Microsoft VS Code", "bin", "copilot-shim", "copilot.exe"));
      }
      break;
    default:
      out.push(...npmBin(cli));
  }
  return out;
}

function resolveCandidate(c) {
  if (typeof c === "string") return isFile(c) ? c : null;
  return findNewestExe(c.newest, c.exe, c.depth);
}

/**
 * Discover one CLI. Order: user override -> known install dirs -> PATH.
 * Known install dirs come first so that a stale PATH shim never wins over the newest official build.
 */
export function discoverCli(cli, { overrides = {}, env = process.env, platform = process.platform, home = os.homedir(), skipPath = false } = {}) {
  const ov = overrides[cli];
  if (ov) {
    return isFile(ov)
      ? { cli, found: true, path: ov, source: "override" }
      : { cli, found: false, path: null, source: "override_missing", error: "configured path does not exist" };
  }
  for (const c of cliCandidates(cli, { env, platform, home })) {
    const p = resolveCandidate(c);
    if (p) return { cli, found: true, path: p, source: "known_location", shim: /copilot-shim/i.test(p) };
  }
  if (!skipPath) {
    const p = whichOnPath(cli, { env, platform });
    if (p) return { cli, found: true, path: p, source: "path", shim: /copilot-shim/i.test(p) };
  }
  return { cli, found: false, path: null, source: "not_found" };
}

export const KNOWN_CLIS = ["claude", "codex", "agy", "qwen", "copilot", "gemini", "aider", "opencode"];

export function discoverClis(opts = {}) {
  const out = {};
  for (const cli of KNOWN_CLIS) out[cli] = discoverCli(cli, opts);
  return out;
}

/** Spawn `<cli> --version` (official binary, read-only) to confirm a CLI is really usable. */
export function verifyCli(entry, { timeoutMs = 6000 } = {}) {
  return new Promise((resolve) => {
    if (!entry?.found) return resolve({ ...entry, verified: false });
    const isCmd = /\.(cmd|bat)$/i.test(entry.path);
    const file = isCmd ? (process.env.ComSpec || "cmd.exe") : entry.path;
    const args = isCmd ? ["/d", "/s", "/c", `""${entry.path}" --version"`] : ["--version"];
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, windowsVerbatimArguments: isCmd, encoding: "utf8" }, (err, stdout, stderr) => {
      const text = `${stdout || ""}\n${stderr || ""}`.trim();
      if (/not found|not installed|run .* to install/i.test(text) && entry.shim) {
        return resolve({ ...entry, verified: false, available: false, status: "shim_cli_not_installed", version: null, note: text.split(/\r?\n/)[0].slice(0, 160) });
      }
      const version = (text.match(/\d+\.\d+(?:\.\d+)?[^\s]*/) || [null])[0];
      if (err && !version) {
        return resolve({ ...entry, verified: false, available: false, status: "version_check_failed", version: null, note: String(err.message || "").slice(0, 160) });
      }
      resolve({ ...entry, verified: true, available: true, status: "ok", version });
    });
  });
}

async function fetchJson(url, { timeoutMs = 800, fetchImpl = globalThis.fetch } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** Probe one local model endpoint. Never throws, never waits longer than timeoutMs. */
export async function probeLocalEndpoint(ep, { timeoutMs = 800, fetchImpl } = {}) {
  const base = String(ep.baseUrl || "").replace(/\/+$/, "");
  const out = { id: ep.id, kind: ep.kind, baseUrl: base, reachable: false, models: [], modelSizes: {}, tier: "local", costPerMTok: 0 };
  if (!isLocalUrl(base)) return { ...out, error: "only loopback/local URLs are allowed" };
  try {
    if (ep.kind === "ollama") {
      const j = await fetchJson(`${base}/api/tags`, { timeoutMs, fetchImpl });
      for (const m of j?.models || []) {
        const name = m?.name || m?.model;
        if (!name) continue;
        out.models.push(name);
        if (Number.isFinite(m.size) && m.size > 0) out.modelSizes[name] = m.size;
      }
    } else {
      const j = await fetchJson(`${base}/v1/models`, { timeoutMs, fetchImpl });
      out.models = (j?.data || []).map((m) => m.id).filter(Boolean);
    }
    out.reachable = true;
  } catch (e) {
    out.error = e?.name === "AbortError" ? "timeout" : String(e?.message || e).slice(0, 120);
  }
  return out;
}

/** Strict dotted-quad IPv4 (each octet 0..255, no leading zeros) or null. */
function ipv4Octets(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n, i) => n > 255 || (m[i + 1].length > 1 && m[i + 1][0] === "0"))) return null;
  return o;
}

/**
 * Only loopback or private-LAN model servers: exactly localhost / 127.0.0.1 / ::1, or a literal private IPv4
 * (10.x.x.x, 192.168.x.x, 172.16-31.x.x). Hostnames that merely start with those digits (10.example.com) are refused.
 */
export function isLocalUrl(u) {
  let url;
  try { url = new URL(u); } catch { return false; }
  if (!/^https?:$/.test(url.protocol)) return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const o = ipv4Octets(host);
  if (!o) return false;
  if (o[0] === 127) return o[1] === 0 && o[2] === 0 && o[3] === 1;
  return o[0] === 10 || (o[0] === 192 && o[1] === 168) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31);
}

/** Parameter count in billions parsed from a model tag ("qwen-demo:7b", "x-0.5b", "y-270m"), else null. */
export function modelParamsB(name) {
  const m = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)([bm])(?![a-z0-9])/i.exec(String(name || ""));
  if (!m) return null;
  return m[2].toLowerCase() === "m" ? Number(m[1]) / 1000 : Number(m[1]);
}

/**
 * Choose the local model to run.
 *  - preferred (settings.localModel) wins when the server has it: exact name, or a name without tag matching
 *    "<name>:<tag>" (e.g. "llama-demo" -> "llama-demo:latest").
 *  - otherwise auto-pick: skip embedding-only models, then the smallest by reported size, then by the size tag
 *    in the name (7b, 0.5b, 270m), then the first listed.
 * Returns { model, source: "configured" | "auto" | "none", missing? }.
 */
export function pickLocalModel(models = [], { preferred = "", sizes = {} } = {}) {
  const list = (models || []).filter((x) => typeof x === "string" && x);
  const want = String(preferred || "").trim();
  if (want) {
    const hit = list.find((x) => x === want) || list.find((x) => x.split(":")[0] === want);
    if (hit) return { model: hit, source: "configured" };
  }
  const chat = list.filter((x) => !/embed/i.test(x));
  const pool = chat.length ? chat : list;
  if (!pool.length) return { model: "", source: "none", ...(want ? { missing: want } : {}) };
  const score = (x) => (Number.isFinite(sizes[x]) ? sizes[x] : null);
  let best = pool[0];
  if (pool.some((x) => score(x) != null)) {
    best = pool.filter((x) => score(x) != null).sort((a, b) => score(a) - score(b))[0];
  } else if (pool.some((x) => modelParamsB(x) != null)) {
    best = pool.filter((x) => modelParamsB(x) != null).sort((a, b) => modelParamsB(a) - modelParamsB(b))[0];
  }
  return { model: best, source: "auto", ...(want ? { missing: want } : {}) };
}

export async function probeLocalServers({ endpoints = [], timeoutMs = 800, fetchImpl, includeDefaults = true } = {}) {
  const list = [...(includeDefaults ? DEFAULT_LOCAL_ENDPOINTS : [])];
  for (const ep of endpoints) {
    if (!ep?.baseUrl) continue;
    const id = ep.id || `local:${list.length}`;
    const i = list.findIndex((x) => x.id === id);
    const norm = { id, kind: ep.kind === "ollama" ? "ollama" : "openai", baseUrl: ep.baseUrl };
    if (i >= 0) list[i] = norm; else list.push(norm);
  }
  const res = await Promise.all(list.map((ep) => probeLocalEndpoint(ep, { timeoutMs, fetchImpl })));
  return Object.fromEntries(res.map((r) => [r.id, r]));
}

/**
 * Full discovery: CLIs + local servers -> provider list (catalog merged with availability).
 * Custom local endpoints become extra `local:<id>` providers.
 */
export async function discoverAll({ overrides = {}, localEndpoints = [], localModel = "", env = process.env, platform = process.platform, home = os.homedir(), verify = false, timeoutMs = 800, fetchImpl, skipPath = false, skipLocal = false } = {}) {
  const clis = discoverClis({ overrides, env, platform, home, skipPath });
  if (verify) {
    const verified = await Promise.all(Object.values(clis).map((c) => verifyCli(c)));
    for (const v of verified) clis[v.cli] = v;
  }
  const local = skipLocal ? {} : await probeLocalServers({ endpoints: localEndpoints, timeoutMs, fetchImpl });
  const providers = {};
  const choose = (l) => pickLocalModel(l?.models || [], { preferred: localModel, sizes: l?.modelSizes || {} });
  for (const [id, cat] of Object.entries(PROVIDER_CATALOG)) {
    if (cat.cli) {
      const c = clis[cat.cli];
      const available = Boolean(c?.found) && c?.available !== false;
      providers[id] = { id, ...cat, available, binPath: c?.path || null, discovery: c?.status || c?.source || "not_found" };
    } else if (cat.local) {
      const l = local[id];
      const available = Boolean(l?.reachable);
      const pick = choose(l);
      providers[id] = { id, ...cat, available, baseUrl: l?.baseUrl || null, localKind: l?.kind || cat.local, models: l?.models || [], model: pick.model, modelSource: pick.source, modelMissing: pick.missing || null, discovery: available ? "reachable" : (l?.error || "offline") };
    }
  }
  for (const [lid, l] of Object.entries(local)) {
    if (providers[lid]) continue;
    const id = lid.startsWith("local:") ? lid : `local:${lid}`;
    const pick = choose(l);
    providers[id] = {
      id, label: `${lid} (local)`, short: lid, local: l.kind, runner: "local", tier: "local", quotaGroup: "local",
      capabilities: [...PROVIDER_CATALOG.ollama.capabilities], defaultPrio: "burn", effort: "medium",
      available: l.reachable, baseUrl: l.baseUrl, localKind: l.kind, models: l.models, model: pick.model, modelSource: pick.source, modelMissing: pick.missing || null, discovery: l.reachable ? "reachable" : (l.error || "offline"),
    };
  }
  return { at: Date.now(), clis, local, providers };
}
