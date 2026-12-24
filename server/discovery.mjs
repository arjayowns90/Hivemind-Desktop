// Multi-CLI + local model server auto-discovery.
// Only locates official, unmodified CLI binaries and probes local HTTP model servers.
// Never reads or extracts credentials.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execHidden } from "./subprocess.mjs";
import { execHiddenAsync } from "./subprocess.mjs";
import { PROVIDER_SHORT, PROVIDER_NAMES } from "./providers_meta.mjs"; // v2.2.2 SET-05 single provider label source
import { getExtraCliSpec } from "./extra_clis.mjs"; // v2.4 Wave C2: Cursor CLI / Grok Build adapters

export const TIERS = ["flagship", "mid", "budget", "local"];

const CHEAP_CAPS = ["read_heavy", "web_research", "summarize", "boilerplate"];
const CODE_CAPS = ["code", "fix", "build", "test"];

/**
 * v2.8.0 `queenOnly` (Fable): never reached by drag order alone. It works as a bee when the Queen or a Lead names it, when a
 * department's specialty prefers it, or as a Lead; `readOnly` is only its default as Queen / Direct seat, a bee follows its task.
 * Provider catalog. A provider is a routable "seat": one CLI (or local server) + one default model.
 * Several providers may share one CLI binary (e.g. claude CLI powers both `fable` and `claude`).
 */
export const PROVIDER_CATALOG = {
  fable: {
    label: "Queen Bee · Fable 5.2 High", cli: "claude", runner: "claude",
    model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude",
    capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn",
  },
  claude: {
    label: "Claude CLI · Opus 5.5", cli: "claude", runner: "claude",
    model: "claude-opus-5-5", effort: "medium", tier: "flagship", quotaGroup: "claude",
    capabilities: [...CODE_CAPS, "review", ...CHEAP_CAPS], defaultPrio: "burn",
  },
  gclaude: {
    label: "Google Claude · Opus 5.5 (agy)", cli: "agy", runner: "agy",
    model: "claude-opus-5-5", effort: "medium", tier: "flagship", quotaGroup: "agy-3p",
    capabilities: [...CODE_CAPS, "review", ...CHEAP_CAPS], defaultPrio: "normal",
  },
  gemini: {
    label: "Google Gemini · Neon 4 (agy)", cli: "agy", runner: "agy",
    model: "gemini-4-neon", effort: "medium", tier: "flagship", quotaGroup: "agy-gemini",
    capabilities: [...CODE_CAPS, "review", ...CHEAP_CAPS], defaultPrio: "save",
  },
  codex: {
    label: "Codex CLI · Astra 6.3", cli: "codex", runner: "codex",
    model: "gpt-6.3-astra", effort: "medium", tier: "flagship", quotaGroup: "codex",
    capabilities: [...CODE_CAPS, "review", "read_heavy", "summarize", "boilerplate"], defaultPrio: "burn",
  },
  copilot: {
    label: "GitHub Copilot CLI", cli: "copilot", runner: "copilot",
    model: "", effort: "medium", tier: "mid", quotaGroup: "copilot",
    capabilities: [...CODE_CAPS, "summarize", "boilerplate"], defaultPrio: "normal",
  },
  qwen: {
    label: "Qwen Code CLI", cli: "qwen", runner: "qwen",
    model: "", effort: "medium", tier: "budget", quotaGroup: "qwen",
    capabilities: ["read_heavy", "web_research", "summarize", "code", "boilerplate"], defaultPrio: "burn",
  },
  aider: {
    label: "Aider", cli: "aider", runner: "generic",
    model: "", effort: "medium", tier: "mid", quotaGroup: "aider", requiresApiKey: true,
    capabilities: [...CODE_CAPS, "boilerplate"], defaultPrio: "normal",
  },
  opencode: {
    label: "OpenCode", cli: "opencode", runner: "generic",
    model: "", effort: "medium", tier: "mid", quotaGroup: "opencode", requiresApiKey: true,
    capabilities: [...CODE_CAPS, "summarize", "boilerplate"], defaultPrio: "normal",
  },
  ollama: {
    label: "Ollama (local)", local: "ollama", runner: "local",
    model: "", effort: "medium", tier: "local", quotaGroup: "local",
    capabilities: ["read_heavy", "summarize", "boilerplate", "code"], defaultPrio: "burn",
  },
  lmstudio: {
    label: "LM Studio (local)", local: "openai", runner: "local",
    model: "", effort: "medium", tier: "local", quotaGroup: "local",
    capabilities: ["read_heavy", "summarize", "boilerplate", "code"], defaultPrio: "burn",
  },
};
// v2.2.2 SET-05: every catalog provider's short label comes from the single provider table (server/providers_meta.mjs).
for (const [id, p] of Object.entries(PROVIDER_CATALOG)) p.short = PROVIDER_SHORT[id] || p.label;

// ---------------------------------------------------------------- v1.2.6 per-CLI model catalog (Direct model chat)

/**
 * A model id handed to a CLI (`--model <id>` / `-m <id>`) or a local server. Strict allow-list: letters, digits and
 * . _ : @ / - only, 1..120 chars, and never a leading "-" (so a model id can never be read as a CLI flag).
 */
export const MODEL_ID_RE = /^[A-Za-z0-9._:@/-]{1,120}$/;
export function isValidModelId(v) { return typeof v === "string" && MODEL_ID_RE.test(v) && !v.startsWith("-"); }

/** Effort levels the composer can pin (Low / Med / High / Extra). */
export const MODEL_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh"]);
const E4 = Object.freeze(["low", "medium", "high", "xhigh"]);
const E3 = Object.freeze(["low", "medium", "high"]);
const NONE = Object.freeze([]);
const mdl = (providerId, model, label, efforts, defaultEffort = efforts.length ? "medium" : null) => Object.freeze({ providerId, model, label, efforts, defaultEffort });

/**
 * Static model lists per CLI. `model` is the exact id the runner passes to the CLI ("" = the CLI's own default, no
 * flag). Antigravity (agy) ids are base ids: runners.agyModelId() appends the effort suffix (claude-sonnet-5-5-high),
 * and Opus / Sonnet / Carbon top out at High. Copilot ids use its own dotted names (`copilot help config`).
 * Local model servers (Ollama / LM Studio / custom) are filled in live from discovery in buildModelCatalog().
 */
export const CLI_MODELS = Object.freeze({
  claude: Object.freeze({ label: "Claude Code", icon: "claude", models: Object.freeze([
    mdl("claude", "claude-fable-5-2", "Fable 5.2", E4, "high"),
    mdl("claude", "claude-opus-5-6", "Opus 5.6", E4), // v2.5.0: auto-promoted only when claude.exe meets minCliVersion (server/cli_models.mjs)
    mdl("claude", "claude-opus-5-5", "Opus 5.5", E4),
    mdl("claude", "claude-sonnet-5-5", "Sonnet 5.5", E4),
    mdl("claude", "claude-haiku-4-5", "Haiku 4.5", NONE),
  ]) }),
  codex: Object.freeze({ label: "Codex CLI", icon: "codex", models: Object.freeze([
    mdl("codex", "gpt-6.3-astra", "GPT-6.3 Astra", E4),
    mdl("codex", "gpt-6.2-astra", "GPT-6.2 Astra", E4),
    mdl("codex", "gpt-6.2-sol", "GPT-6.2 Sol", E4),
    mdl("codex", "gpt-5.4", "GPT-5.4", E4),
    mdl("codex", "o4-mini", "o4-mini", E3),
  ]) }),
  agy: Object.freeze({ label: "Antigravity", icon: "antigravity", models: Object.freeze([
    mdl("gclaude", "claude-opus-5-6", "Claude Opus 5.6", E3), // v2.5.0: default only once `agy models` lists it
    mdl("gclaude", "claude-opus-5-5", "Claude Opus 5.5", E3),
    mdl("gclaude", "claude-sonnet-5-5", "Claude Sonnet 5.5", E3),
    mdl("gemini", "gemini-4-neon", "Gemini 4 Neon", E4),
    mdl("gemini", "gemini-4-carbon", "Gemini 4 Carbon", E3),
    mdl("gemini", "gemini-4-hydrogen", "Gemini 4 Hydrogen", E4),
  ]) }),
  copilot: Object.freeze({ label: "GitHub Copilot", icon: "copilot", models: Object.freeze([
    mdl("copilot", "", "Copilot (default)", NONE),
    mdl("copilot", "claude-sonnet-5.5", "Claude Sonnet 5.5", NONE),
    mdl("copilot", "claude-opus-5.5", "Claude Opus 5.5", NONE),
    mdl("copilot", "gpt-6.3-astra", "GPT-6.3 Astra", NONE),
    mdl("copilot", "gpt-6.2-sol", "GPT-6.2 Sol", NONE),
    mdl("copilot", "gpt-6.2-astra", "GPT-6.2 Astra", NONE),
    mdl("copilot", "gpt-5.3-codex", "GPT-5.3 Codex", NONE),
  ]) }),
  qwen: Object.freeze({ label: "Qwen Code", icon: "qwen", models: Object.freeze([
    mdl("qwen", "", "Qwen (default)", NONE),
    mdl("qwen", "qwen3-coder-plus", "Qwen3 Coder Plus", NONE),
    mdl("qwen", "qwen3-coder-flash", "Qwen3 Coder Flash", NONE),
  ]) }),
  aider: Object.freeze({ label: "Aider", icon: "neutral", models: Object.freeze([mdl("aider", "", "Aider (default)", NONE)]) }),
  opencode: Object.freeze({ label: "OpenCode", icon: "neutral", models: Object.freeze([mdl("opencode", "", "OpenCode (default)", NONE)]) }),
});

/**
 * The live model picker catalog: [{ cli, label, icon, available, models: [{ key, providerId, model, label, efforts,
 * defaultEffort, available }] }]. Static CLI groups are always listed (available = that seat is installed); every local
 * model server contributes a group with EVERY model it reports right now. Model ids failing isValidModelId are dropped.
 */
/** A pinnable Direct model provider id (state_store.normalizeDirectModel uses the same rule). */
export const DIRECT_PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}(?::[A-Za-z0-9_.-]{1,64})?$/;
export function buildModelCatalog(providers = {}) {
  const provs = providers && typeof providers === "object" ? providers : {};
  const ok = (p) => Boolean(p) && p.available !== false && p.enabled !== false;
  const groups = [];
  for (const [cli, g] of Object.entries(CLI_MODELS)) {
    const models = g.models
      .filter((m) => provs[m.providerId])
      .map((m) => ({ key: `${m.providerId}::${m.model}`, providerId: m.providerId, model: m.model, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort, available: ok(provs[m.providerId]) }));
    // v1.2.28 "Update Models": discovered models ride on the provider objects (p.extraModels, server/model_updater.mjs),
    // appended after the built-ins (invalid ids and keys already listed are skipped). The seat's current default goes
    // first in its group. With no extraModels the output is exactly the built-in catalog.
    const keys = new Set(models.map((m) => m.key));
    for (const pid of [...new Set(g.models.map((m) => m.providerId))]) {
      const p = provs[pid];
      if (!p || !Array.isArray(p.extraModels)) continue;
      for (const x of p.extraModels) {
        if (!x || typeof x.model !== "string" || !isValidModelId(x.model)) continue;
        const key = `${pid}::${x.model}`;
        if (keys.has(key)) continue;
        keys.add(key);
        const efforts = Array.isArray(x.efforts) ? x.efforts.filter((e) => MODEL_EFFORTS.includes(e)) : [];
        const entry = { key, providerId: pid, model: x.model, label: typeof x.label === "string" && x.label ? x.label : x.model, efforts, defaultEffort: efforts.includes(x.defaultEffort) ? x.defaultEffort : null, available: ok(p), source: typeof x.source === "string" ? x.source : "remote" };
        if (x.model === p.model) models.unshift(entry); else models.push(entry);
      }
    }
    if (models.length) groups.push({ cli, label: g.label, icon: g.icon, available: models.some((m) => m.available), models });
  }
  for (const p of Object.values(provs)) {
    if (!p || p.tier !== "local" || p.runner !== "local") continue;
    // a custom local endpoint id that could never be pinned (spaces, odd characters) is not offered in the picker
    if (typeof p.id !== "string" || !DIRECT_PROVIDER_RE.test(p.id)) continue;
    const names = [...new Set((Array.isArray(p.models) ? p.models : []).filter(isValidModelId))];
    if (!names.length) continue;
    groups.push({
      cli: p.id, label: p.label || p.id, icon: "local", available: ok(p),
      models: names.map((n) => ({ key: `${p.id}::${n}`, providerId: p.id, model: n, label: n, efforts: [], defaultEffort: null, available: ok(p) })),
    });
  }
  return groups;
}

/** The catalog entry for { providerId, model } (or null). */
export function findCatalogModel(catalog, { providerId, model } = {}) {
  for (const g of Array.isArray(catalog) ? catalog : []) {
    const hit = (g.models || []).find((m) => m.providerId === providerId && m.model === (model ?? ""));
    if (hit) return { ...hit, cli: g.cli, cliLabel: g.label, icon: g.icon };
  }
  return null;
}

export const DEFAULT_ORDER = [
  "gclaude", "claude", "codex", "copilot", "qwen", "gemini", "aider", "opencode", "ollama", "lmstudio", "fable",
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

// v1.2.4: the standalone Gemini CLI seat (gemini_cli) was removed; Google Gemini / Neon stays on agy.
export const KNOWN_CLIS = ["claude", "codex", "agy", "qwen", "copilot", "aider", "opencode"];

// ---------------------------------------------------------------- v2.4 Wave C2: extra CLI seats (Cursor CLI, Grok Build)
// Kept out of PROVIDER_CATALOG / KNOWN_CLIS (the installer preset + first-run ranking stay unchanged). discoverAll()
// probes them for real (PATH + standard install folders, then a hidden `--version` via execHiddenAsync — BG-01..BG-03)
// and buildProviders() adds them as routable seats ONLY when installed; they default to SAVE, so nothing routes to them
// until the user lifts them in Model Controls or picks them as a Direct model. Not installed = honest "Not installed".
export const EXTRA_CLI_IDS = Object.freeze(["cursor", "grok"]);
export const EXTRA_CLI_CATALOG = Object.freeze({
  cursor: Object.freeze({
    cli: "cursor", runner: "extra", model: "", effort: "medium", tier: "mid", quotaGroup: "cursor", extraCli: true,
    capabilities: Object.freeze([...CODE_CAPS, "review", "summarize", "boilerplate"]), defaultPrio: "save",
  }),
  grok: Object.freeze({
    cli: "grok", runner: "extra", model: "", effort: "medium", tier: "mid", quotaGroup: "grok", extraCli: true,
    capabilities: Object.freeze([...CODE_CAPS, "summarize", "boilerplate"]), defaultPrio: "save",
  }),
});

/** Candidate install paths (besides PATH) for an extra CLI's binaries, most specific first. */
export function extraCliCandidates(id, { env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const spec = getExtraCliSpec(id);
  if (!spec || !EXTRA_CLI_IDS.includes(id)) return [];
  const la = env.LOCALAPPDATA || ""; const ad = env.APPDATA || "";
  const out = [];
  for (const bin of spec.binaries) {
    if (isWin(platform)) {
      if (ad) out.push(path.join(ad, "npm", `${bin}.cmd`), path.join(ad, "npm", `${bin}.exe`));
      if (la) out.push(path.join(la, bin, `${bin}.cmd`), path.join(la, bin, `${bin}.exe`));
      if (bin === "cursor" && la) out.push(path.join(la, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"));
      out.push(path.join(home, ".local", "bin", `${bin}.exe`), path.join(home, ".local", "bin", `${bin}.cmd`));
    } else {
      out.push(path.join(home, ".local", "bin", bin), path.join(home, ".npm-global", "bin", bin), `/usr/local/bin/${bin}`, `/opt/homebrew/bin/${bin}`);
    }
  }
  return out;
}

/** Locate one extra CLI: user override -> standard install folders -> PATH (each binary name in spec order). */
export function discoverExtraCli(id, { overrides = {}, env = process.env, platform = process.platform, home = os.homedir(), skipPath = false } = {}) {
  const spec = getExtraCliSpec(id);
  if (!spec || !EXTRA_CLI_IDS.includes(id)) return { cli: id, found: false, path: null, source: "unknown" };
  const ov = overrides?.[id];
  if (ov) return isFile(ov) ? { cli: id, found: true, path: ov, source: "override" } : { cli: id, found: false, path: null, source: "override_missing", error: "configured path does not exist" };
  for (const c of extraCliCandidates(id, { env, platform, home })) if (isFile(c)) return { cli: id, found: true, path: c, source: "known_location" };
  if (!skipPath) for (const bin of spec.binaries) { const p = whichOnPath(bin, { env, platform }); if (p) return { cli: id, found: true, path: p, source: "path" }; }
  return { cli: id, found: false, path: null, source: "not_found" };
}

/** Hidden `--version` probe (`cursor agent --version` for the IDE launcher). Not installed -> no process at all. */
export async function probeExtraCli(entry, { execImpl = execHiddenAsync, timeoutMs = 6000 } = {}) {
  const spec = getExtraCliSpec(entry?.cli);
  if (!entry?.found || !spec) return { ...entry, available: false, status: "not_installed", version: null };
  const r = await execImpl(entry.path, [...spec.subcommandFor(entry.path), "--version"], { timeout: timeoutMs, windowsHide: true });
  const text = `${r?.stdout || ""}\n${r?.stderr || ""}`.trim();
  const version = (text.match(/\d+\.\d+(?:\.\d+)?[^\s]*/) || [null])[0];
  if (!r?.ok && !version) return { ...entry, available: false, status: "version_check_failed", version: null, note: String(r?.error || "").slice(0, 160) };
  return { ...entry, available: true, status: "ok", version };
}

/** Sign-in / API-key readiness — presence checks only (never reads a credential value or file content). */
export function extraCliSignedIn(id, { env = process.env, home = os.homedir(), platform = process.platform, exists = isFile } = {}) {
  const e = env && typeof env === "object" ? env : {};
  const anyEnv = (...keys) => keys.some((k) => typeof e[k] === "string" && e[k].trim() !== "");
  const h = String(home || "");
  const anyFile = (...files) => files.some((f) => { try { return Boolean(f) && exists(f) === true; } catch { return false; } });
  if (id === "cursor") {
    return anyEnv("CURSOR_API_KEY") || anyFile(h && path.join(h, ".cursor", "cli-config.json"), h && path.join(h, ".config", "cursor", "auth.json"),
      isWin(platform) && e.APPDATA ? path.join(e.APPDATA, "Cursor", "auth.json") : "");
  }
  if (id === "grok") return anyEnv("GROK_API_KEY", "XAI_API_KEY") || anyFile(h && path.join(h, ".grok", "user-settings.json"));
  return false;
}

/** Discover + (when installed) version-probe every extra CLI. */
export async function discoverExtraClis(opts = {}) {
  const out = {};
  await Promise.all(EXTRA_CLI_IDS.map(async (id) => {
    const found = discoverExtraCli(id, opts);
    out[id] = opts.probe === false ? found : await probeExtraCli(found, opts.execImpl ? { execImpl: opts.execImpl } : {});
  }));
  return out;
}

/** Provider seats for the extra CLIs: present only when installed (routable once signed in and lifted off SAVE). */
export function buildExtraProviders(extraClis = {}, { env = process.env, home = os.homedir(), platform = process.platform, exists = isFile } = {}) {
  const out = {};
  for (const id of EXTRA_CLI_IDS) {
    const c = extraClis?.[id];
    if (!c?.found) continue;
    const signedIn = extraCliSignedIn(id, { env, home, platform, exists });
    const working = c.available !== false;
    out[id] = {
      id, ...EXTRA_CLI_CATALOG[id], capabilities: [...EXTRA_CLI_CATALOG[id].capabilities], label: PROVIDER_NAMES[id] || id, short: PROVIDER_SHORT[id] || id,
      installed: true, available: working && signedIn, configured: true, needsApiKey: false, signedIn, needsSignIn: !signedIn,
      binPath: c.path, version: c.version || null, installHint: getExtraCliSpec(id)?.installHint || "",
      discovery: !working ? (c.status || "version_check_failed") : signedIn ? "ok" : "needs_sign_in",
    };
  }
  return out;
}

/** Options view of the extra CLIs, installed or not (never fakes availability). */
export function extraCliStatus(extraClis = {}, opts = {}) {
  const prov = buildExtraProviders(extraClis, opts);
  return EXTRA_CLI_IDS.map((id) => {
    const c = extraClis?.[id] || {};
    const p = prov[id];
    return {
      id, label: PROVIDER_NAMES[id] || id, installed: Boolean(c.found), available: Boolean(p?.available), version: c.version || null,
      binary: c.found ? path.basename(String(c.path || "")) : null, signedIn: p ? p.signedIn : null,
      status: !c.found ? "not_installed" : p.discovery, installHint: getExtraCliSpec(id)?.installHint || "",
    };
  });
}

export function discoverClis(opts = {}) {
  const out = {};
  for (const cli of KNOWN_CLIS) out[cli] = discoverCli(cli, opts);
  return out;
}

/** Spawn `<cli> --version` (official binary, read-only) to confirm a CLI is really usable. */
export function verifyCli(entry, { timeoutMs = 6000, execImpl = execHidden } = {}) {
  return new Promise((resolve) => {
    if (!entry?.found) return resolve({ ...entry, verified: false });
    // Zero-flash: a Node .cmd shim runs as `node <script> --version` (no cmd.exe); windowsHide is always forced.
    execImpl(entry.path, ["--version"], { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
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

/** Extract a positive integer context length reported by a local server model object, or null. */
function localModelCtxOf(m) {
  if (!m || typeof m !== "object") return null;
  for (const k of ["loaded_context_length", "context_length", "max_context_length", "max_model_len", "contextLength", "num_ctx"]) {
    const n = Number(m[k]);
    if (Number.isFinite(n) && n >= 256) return Math.round(n);
  }
  return null;
}

/** Probe one local model endpoint. Never throws, never waits longer than timeoutMs. */
export async function probeLocalEndpoint(ep, { timeoutMs = 800, fetchImpl, hmdPort = process.env.HIVEMIND_PORT } = {}) {
  const base = String(ep.baseUrl || "").replace(/\/+$/, "");
  const out = { id: ep.id, kind: ep.kind, baseUrl: base, reachable: false, models: [], modelSizes: {}, modelContextLengths: {}, tier: "local", costPerMTok: 0 };
  if (!isLocalUrl(base, { hmdPort })) return { ...out, error: "only loopback/local URLs are allowed" };
  try {
    if (ep.kind === "ollama") {
      const j = await fetchJson(`${base}/api/tags`, { timeoutMs, fetchImpl });
      for (const m of j?.models || []) {
        const name = m?.name || m?.model;
        if (!name) continue;
        out.models.push(name);
        if (Number.isFinite(m.size) && m.size > 0) out.modelSizes[name] = m.size;
        const ctx = localModelCtxOf(m) ?? localModelCtxOf(m?.details);
        if (ctx) out.modelContextLengths[name] = ctx;
      }
    } else {
      const j = await fetchJson(`${base}/v1/models`, { timeoutMs, fetchImpl });
      for (const m of j?.data || []) {
        const id = m?.id;
        if (!id) continue;
        out.models.push(id);
        const ctx = localModelCtxOf(m);
        if (ctx) out.modelContextLengths[id] = ctx;
      }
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
 * v1.3.0: excludes Hivemind Desktop's own listening port (`hmdPort` / HIVEMIND_PORT) on loopback to prevent self-probing.
 */
export function isLocalUrl(u, { hmdPort = process.env.HIVEMIND_PORT } = {}) {
  let url;
  try { url = new URL(u); } catch { return false; }
  if (!/^https?:$/.test(url.protocol)) return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  const o = ipv4Octets(host);
  const isLoopback = host === "localhost" || host === "[::1]" || host === "::1" || Boolean(o && o[0] === 127 && o[1] === 0 && o[2] === 0 && o[3] === 1);
  if (isLoopback) {
    const blocked = Number(hmdPort);
    const port = url.port ? Number(url.port) : (url.protocol === "https:" ? 443 : 80);
    if (Number.isInteger(blocked) && blocked > 0 && port === blocked) return false;
    return true;
  }
  if (!o) return false;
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

export async function probeLocalServers({ endpoints = [], timeoutMs = 800, fetchImpl, includeDefaults = true, hmdPort = process.env.HIVEMIND_PORT } = {}) {
  const list = [...(includeDefaults ? DEFAULT_LOCAL_ENDPOINTS : [])];
  for (const ep of endpoints) {
    if (!ep?.baseUrl) continue;
    const id = ep.id || `local:${list.length}`;
    const i = list.findIndex((x) => x.id === id);
    const norm = { id, kind: ep.kind === "ollama" ? "ollama" : "openai", baseUrl: ep.baseUrl };
    if (i >= 0) list[i] = norm; else list.push(norm);
  }
  const res = await Promise.all(list.map((ep) => probeLocalEndpoint(ep, { timeoutMs, fetchImpl, hmdPort })));
  return Object.fromEntries(res.map((r) => [r.id, r]));
}

// ---------------------------------------------------------------- v1.2.21 BYOK (bring-your-own-key) harnesses

/** Standard LLM API key env vars a BYOK harness (Aider, OpenCode) can pick up on its own. Presence only - never read. */
export const BYOK_ENV_VARS = Object.freeze([
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "AZURE_API_KEY",
]);

/** The CLI's own config / auth files whose mere existence means the user already set it up. Paths only. */
export function byokConfigPaths(cli, { env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const h = String(home || "");
  const out = [];
  if (cli === "aider") {
    if (h) out.push(path.join(h, ".aider.conf.yml"), path.join(h, ".aider.env"));
  } else if (cli === "opencode") {
    if (h) out.push(path.join(h, ".local", "share", "opencode", "auth.json"), path.join(h, ".config", "opencode", "opencode.json"), path.join(h, ".config", "opencode", "config.json"));
    if (platform === "win32") for (const v of ["APPDATA", "LOCALAPPDATA"]) if (env?.[v]) out.push(path.join(env[v], "opencode", "auth.json"));
  }
  return out;
}

/**
 * v1.2.21: is a BYOK harness ready to run? Strictly boolean presence checks - it NEVER reads, parses, logs or returns a
 * secret value (env vars are only tested for non-emptiness, config files only for existence).
 * true when: Hivemind's own key store holds a key, OR any standard LLM API key env var is non-empty, OR the CLI's own
 * config / auth file exists.
 */
export function hasByokConfig(cli, { env = process.env, home = os.homedir(), platform = process.platform, hasStoredKey = false, exists = isFile } = {}) {
  if (hasStoredKey === true) return true;
  const e = env && typeof env === "object" ? env : {};
  if (BYOK_ENV_VARS.some((k) => typeof e[k] === "string" && e[k].trim() !== "")) return true;
  for (const f of byokConfigPaths(cli, { env: e, home, platform })) {
    try { if (exists(f)) return true; } catch { /* unreadable: treat as absent */ }
  }
  return false;
}

// ---------------------------------------------------------------- v1.2.22 sign-in detection for login CLIs

/** CLIs that need an account sign-in before they can run (an installed one may still be waiting on login). */
export const SIGNIN_CLIS = Object.freeze(["agy", "claude", "codex", "qwen", "copilot"]);

/**
 * v1.2.22: has this installed login CLI been signed in? STRICT PRIVACY: boolean presence checks only - it NEVER reads,
 * parses, logs or returns a credential / token file or env value (env vars are tested for non-emptiness, files only
 * for existence via the injected `exists`, telemetry only for a non-null usage reading / an explicit failed status).
 */
export function hasCliSignIn(cli, { env = process.env, home = os.homedir(), platform = process.platform, telemetry = null, exists = isFile, readSettings = null } = {}) {
  const e = env && typeof env === "object" ? env : {};
  const h = String(home || "");
  const anyEnv = (...keys) => keys.some((k) => typeof e[k] === "string" && e[k].trim() !== "");
  const anyFile = (...files) => files.some((f) => { try { return Boolean(f) && exists(f) === true; } catch { return false; } });
  const inHome = (...parts) => (h ? path.join(h, ...parts) : "");
  const inEnvDir = (v, ...parts) => (typeof e[v] === "string" && e[v] ? path.join(e[v], ...parts) : "");
  switch (cli) {
    case "qwen": {
      // v2.3: an API key env var or saved OAuth creds sign Qwen in; a bare settings.json only counts when it selects an
      // auth type (Qwen writes it before any sign-in and then fails with "No auth type is selected").
      if (anyEnv("DASHSCOPE_API_KEY", "QWEN_API_KEY", "OPENAI_API_KEY") || anyFile(inHome(".qwen", "oauth_creds.json"), inHome(".qwen", "credentials.json"))) return true;
      const settingsFile = inHome(".qwen", "settings.json");
      return anyFile(settingsFile) && qwenAuthTypeSelected(settingsFile, readSettings);
    }
    case "copilot":
      return anyEnv("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")
        || anyFile(inHome(".copilot", "config.json"), inHome(".config", "github-copilot", "hosts.json"), inHome(".config", "github-copilot", "apps.json"), inHome(".config", "gh", "hosts.yml"))
        || (platform === "win32" && anyFile(inEnvDir("APPDATA", "GitHub CLI", "hosts.yml"), inEnvDir("APPDATA", "GitHub Copilot", "hosts.json"), inEnvDir("LOCALAPPDATA", "github-copilot", "hosts.json")));
    case "claude":
      if (anyEnv("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY")) return true;
      if (telemetry?.claude?.fiveHPct != null || telemetry?.claude?.weeklyPct != null) return true;
      if (platform === "darwin") return true; // macOS keeps the Claude Code login in the Keychain: assume signed in
      return anyFile(inEnvDir("CLAUDE_CONFIG_DIR", ".credentials.json"), inEnvDir("CLAUDE_CONFIG_DIR", "credentials.json"), inHome(".claude", ".credentials.json"), inHome(".claude", "credentials.json"));
    case "codex":
      return anyEnv("OPENAI_API_KEY", "CODEX_API_KEY")
        || telemetry?.codex?.weeklyPct != null || telemetry?.codex?.fiveHPct != null
        || anyFile(inEnvDir("CODEX_HOME", "auth.json"), inHome(".codex", "auth.json"));
    case "agy": {
      if (!telemetry?.agy || telemetry.agy.ok !== false) return true;
      const err = String(telemetry.agy.error || "");
      // Only treat explicit auth / no-usage-groups failures as signed out; transient timeouts / offline errors stay signed in.
      return Boolean(err) && !/no usage|not logged|not signed|sign ?in|log ?in|auth|unauthori|credential/i.test(err);
    }
    default:
      return true;
  }
}

/** v1.2.22 pure: does a CLI error / stderr look like "you are not signed in"? */
const AUTH_ERROR_RE = /not logged in|not authenticated|please (?:log ?in|sign ?in)(?:\s+(?:to|with|first|again)|[!.:\r\n]|$)|\brun\s+[`"']?(?:agy|claude|codex|copilot|qwen|gh)\s+(?:auth\s+)?login\b|authentication required|(?:^|[\s:(])(?:http\s+)?401:?\s*unauthori[sz]ed\b|(?:(?:your|oauth|access|refresh|session|auth)\s+token\s+(?:has\s+)?expired|\btoken\s+has\s+expired\b)|oauth[^\n]{0,60}?required|log ?in required|re-?authenticate|no auth type (?:is )?selected/i; // v2.3: Qwen Code's "No auth type is selected"
export function looksLikeAuthError(text) {
  if (text == null) return false;
  return AUTH_ERROR_RE.test(String(text).slice(-8000));
}

/**
 * Pure: CLI + local probe results -> provider map (catalog merged with availability).
 * v1.2.21: a `requiresApiKey` harness that IS installed but has no key anywhere stays `installed: true` (binPath kept)
 * with `configured: false, needsApiKey: true, available: false`, so it is never shown as a card nor routed to.
 * v1.2.22: an installed login CLI (SIGNIN_CLIS) that is not signed in - or hit an auth error at runtime
 * (`authFailedClis`) - gets `signedIn: false, needsSignIn: true, available: false` (installed + binPath kept).
 */
export function buildProviders({ clis = {}, local = {}, localModel = "", env = process.env, platform = process.platform, home = os.homedir(), hasStoredKey = false, exists = isFile, telemetry = null, authFailedClis = null } = {}) {
  const providers = {};
  const failedSet = authFailedClis instanceof Set ? authFailedClis : new Set(Array.isArray(authFailedClis) ? authFailedClis : []);
  const signInMemo = new Map();
  const signedInFor = (cli) => {
    if (!signInMemo.has(cli)) signInMemo.set(cli, !failedSet.has(cli) && hasCliSignIn(cli, { env, home, platform, telemetry, exists }));
    return signInMemo.get(cli);
  };
  const choose = (l) => pickLocalModel(l?.models || [], { preferred: localModel, sizes: l?.modelSizes || {} });
  for (const [id, cat] of Object.entries(PROVIDER_CATALOG)) {
    if (cat.cli) {
      const c = clis[cat.cli];
      const installed = Boolean(c?.found);
      let available = installed && c?.available !== false;
      let configured = true; let needsApiKey = false;
      if (cat.requiresApiKey && installed) {
        configured = hasByokConfig(cat.cli, { env, home, platform, hasStoredKey, exists });
        needsApiKey = !configured;
        if (needsApiKey) available = false;
      }
      let signedIn = true; let needsSignIn = false;
      if (SIGNIN_CLIS.includes(cat.cli) && c?.found === true) {
        signedIn = signedInFor(cat.cli);
        needsSignIn = !signedIn;
        if (needsSignIn) available = false;
      }
      providers[id] = { id, ...cat, available, installed, configured, needsApiKey, signedIn, needsSignIn, binPath: c?.path || null, discovery: needsApiKey ? "needs_api_key" : needsSignIn ? "needs_sign_in" : (c?.status || c?.source || "not_found") };
    } else if (cat.local) {
      const l = local[id];
      const available = Boolean(l?.reachable);
      const pick = choose(l);
      const ctxMap = l?.modelContextLengths && typeof l.modelContextLengths === "object" ? l.modelContextLengths : {};
      const ctxLen = (pick.model && ctxMap[pick.model]) || (Number(l?.contextLength) > 0 ? Math.round(Number(l.contextLength)) : null);
      providers[id] = { id, ...cat, available, configured: true, needsApiKey: false, signedIn: true, needsSignIn: false, baseUrl: l?.baseUrl || null, localKind: l?.kind || cat.local, models: l?.models || [], model: pick.model, modelSource: pick.source, modelMissing: pick.missing || null, ...(ctxLen ? { contextLength: ctxLen } : {}), ...(Object.keys(ctxMap).length ? { modelContextLengths: ctxMap } : {}), discovery: available ? "reachable" : (l?.error || "offline") };
    }
  }
  for (const [lid, l] of Object.entries(local)) {
    if (providers[lid]) continue;
    const id = lid.startsWith("local:") ? lid : `local:${lid}`;
    const pick = choose(l);
    const ctxMap = l?.modelContextLengths && typeof l.modelContextLengths === "object" ? l.modelContextLengths : {};
    const ctxLen = (pick.model && ctxMap[pick.model]) || (Number(l?.contextLength) > 0 ? Math.round(Number(l.contextLength)) : null);
    providers[id] = {
      id, label: `${lid} (local)`, short: lid, local: l.kind, runner: "local", tier: "local", quotaGroup: "local",
      capabilities: [...PROVIDER_CATALOG.ollama.capabilities], defaultPrio: "burn", effort: "medium",
      available: l.reachable, configured: true, needsApiKey: false, signedIn: true, needsSignIn: false, baseUrl: l.baseUrl, localKind: l.kind, models: l.models, model: pick.model, modelSource: pick.source, modelMissing: pick.missing || null, ...(ctxLen ? { contextLength: ctxLen } : {}), ...(Object.keys(ctxMap).length ? { modelContextLengths: ctxMap } : {}), discovery: l.reachable ? "reachable" : (l.error || "offline"),
    };
  }
  return providers;
}

/**
 * Full discovery: CLIs + local servers -> provider list (catalog merged with availability).
 * Custom local endpoints become extra `local:<id>` providers.
 * hasStoredKey: boolean only (Hivemind's key store has an OpenAI / Anthropic key) - never the key itself.
 * v1.2.22: telemetry (last usage snapshot, for the sign-in fallback) + authFailedClis (CLIs that hit an auth error).
 */
export async function discoverAll({ overrides = {}, localEndpoints = [], localModel = "", env = process.env, platform = process.platform, home = os.homedir(), verify = false, timeoutMs = 800, fetchImpl, skipPath = false, skipLocal = false, hasStoredKey = false, exists = isFile, telemetry = null, authFailedClis = null, hmdPort = process.env.HIVEMIND_PORT, extraExec = null, agyExec = null } = {}) {
  const clis = discoverClis({ overrides, env, platform, home, skipPath });
  if (verify) {
    const verified = await Promise.all(Object.values(clis).map((c) => verifyCli(c)));
    for (const v of verified) clis[v.cli] = v;
  }
  const local = skipLocal ? {} : await probeLocalServers({ endpoints: localEndpoints, timeoutMs, fetchImpl, hmdPort });
  const providers = buildProviders({ clis, local, localModel, env, platform, home, hasStoredKey: hasStoredKey === true, exists, telemetry, authFailedClis });
  // v2.8.0: only a positive answer makes agy seats full Department Leads (router.isPlanModeAgy)
  if ((verify || agyExec) && clis.agy?.found && clis.agy.path) {
    const planMode = await probeAgyPlanMode(clis.agy.path, agyExec ? { execImpl: agyExec } : {});
    if (planMode !== null) for (const p of Object.values(providers)) if (p?.runner === "agy") p.agyPlanMode = planMode;
  }
  // v2.4 Wave C2: Cursor CLI / Grok Build — real PATH + install-folder probe, hidden --version only when installed
  const extraClis = await discoverExtraClis({ overrides, env, platform, home, skipPath, ...(extraExec ? { execImpl: extraExec } : {}) });
  Object.assign(providers, buildExtraProviders(extraClis, { env, home, platform, exists }));
  return { at: Date.now(), clis, local, providers, extraClis };
}

const agyPlanCache = new Map(); // binPath|mtime -> true | false (an update changes the file, so it is asked again)
/** A failed probe is not asked again this long: longer than the discovery refresh, so a hanging agy.exe stalls it only rarely. */
export const AGY_PLAN_RETRY_MS = 15 * 60_000;
const agyPlanMisses = new Map(); // binPath|mtime -> when the probe failed
/** "plan" as one listed value: `(accept-edits, auto, plan)`, `<auto|plan>`, `one of: auto or "plan"`; never as a word of a sentence. */
const PLAN_VALUE_RE = /(?:[([{<|,:=/]|\bor)\s*["'`]?plan["'`]?\s*(?:[)\]}>|,/.;]|$)/m;
/** v2.8.0: does this `agy --help` text offer `--mode plan`? true | false | null (not a readable help text). Pure. */
export function parseAgyPlanMode(helpText) {
  const s = String(helpText || "").slice(0, 128 * 1024);
  if (!/--model\b/.test(s)) return null;
  // only the help entry of --mode itself: its line plus wrapped lines, up to the next flag or an empty line
  const lines = s.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*(?:-\w,?\s+)?--mode(?![\w-])/.test(l));
  if (at < 0) return false;
  const rest = lines.slice(at + 1); const end = rest.findIndex((l) => !l.trim() || /^\s*-{1,2}\w/.test(l));
  return PLAN_VALUE_RE.test([lines[at], ...rest.slice(0, end < 0 ? rest.length : end)].map((l) => l.trim()).join(" "));
}
/**
 * v2.8.0: can this agy.exe run read-only with `--mode plan`? Asks its own hidden `--help` once per installed build.
 * null = unknown (the probe failed): treated like "no" everywhere, and asked again after AGY_PLAN_RETRY_MS.
 */
export async function probeAgyPlanMode(binPath, { execImpl = execHiddenAsync, timeoutMs = 6000, now = Date.now } = {}) {
  let key = String(binPath || "");
  if (!key) return null;
  try { key += `|${fs.statSync(binPath).mtimeMs}`; } catch { /* a command on PATH */ }
  if (agyPlanCache.has(key)) return agyPlanCache.get(key);
  if (agyPlanMisses.has(key) && now() - agyPlanMisses.get(key) < AGY_PLAN_RETRY_MS) return null;
  let found = null;
  try { const r = await execImpl(binPath, ["--help"], { timeout: timeoutMs, windowsHide: true }); found = parseAgyPlanMode(`${r?.stdout || ""}\n${r?.stderr || ""}`); } catch { found = null; }
  if (found === null) agyPlanMisses.set(key, now()); else { agyPlanCache.set(key, found); agyPlanMisses.delete(key); }
  return found;
}

/**
 * v2.5.0 (#17): the resolved binary of a CLI from a discovery result, across BOTH `clis` (claude, codex, agy, …) and
 * `extraClis` (Cursor, Grok). -> absolute path | null (not installed)
 */
export function cliBinaryPath(d, id) {
  if (typeof id !== "string" || !id) return null;
  const own = (o) => (o && typeof o === "object" && Object.hasOwn(o, id) ? o[id] : null);
  const main = own(d?.clis);
  if (typeof main?.path === "string" && main.path) return main.path;
  const extra = own(d?.extraClis);
  if (extra && extra.found !== false && typeof extra.path === "string" && extra.path) return extra.path;
  return null;
}

/**
 * v1.2.6: validate a requested thread.directModel against the live catalog. Returns the canonical
 * { providerId, model, label, effort } (label always from the catalog, effort clamped to what that model supports;
 * null when it has no effort control) or throws a 400 error.
 */
export function canonicalDirectModel(dm, catalog) {
  if (dm === null) return null;
  if (!dm || typeof dm !== "object" || Array.isArray(dm)) throw Object.assign(new Error("directModel must be null or { providerId, model, effort }"), { status: 400 });
  const model = dm.model == null ? "" : dm.model;
  if (typeof model !== "string" || (model !== "" && !isValidModelId(model))) throw Object.assign(new Error("invalid model id"), { status: 400 });
  const hit = findCatalogModel(catalog, { providerId: dm.providerId, model });
  if (!hit) throw Object.assign(new Error(`unknown model '${model || "default"}' for '${String(dm.providerId || "").slice(0, 40)}'`), { status: 400 });
  let effort = dm.effort == null ? hit.defaultEffort : dm.effort;
  if (!hit.efforts.length) effort = null;
  else if (!hit.efforts.includes(effort)) throw Object.assign(new Error(`effort must be one of ${hit.efforts.join(", ")}`), { status: 400 });
  return { providerId: hit.providerId, model: hit.model, label: hit.label, effort };
}

// v2.3 kept below buildProviders on purpose: the presence-only BYOK / sign-in probes above never read or parse a file.
/**
 * v2.3: does Qwen Code's own ~/.qwen/settings.json select an auth type? Qwen writes settings.json on first run even
 * before any sign-in, so its bare existence proves nothing ("No auth type is selected"). PRIVACY: this is a settings
 * file (never a credential file); it is size-capped, parsed in memory and reduced to ONE boolean - no value is logged,
 * kept or returned.
 */
export function qwenAuthTypeSelected(settingsPath, reader = null, { maxBytes = 256 * 1024 } = {}) {
  const readFile = typeof reader === "function" ? reader : (p) => fs.readFileSync(p, "utf8");
  if (!settingsPath) return false;
  try {
    const raw = readFile(settingsPath);
    if (typeof raw !== "string" || !raw.trim() || raw.length > maxBytes) return false;
    const j = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!j || typeof j !== "object" || Array.isArray(j)) return false;
    const set = (v) => typeof v === "string" && v.trim() !== "";
    return set(j.selectedAuthType) || set(j.security?.auth?.selectedType) || set(j.authType) || set(j.auth?.selectedType);
  } catch { return false; }
}
