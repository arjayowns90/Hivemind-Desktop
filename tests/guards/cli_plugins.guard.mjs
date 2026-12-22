// Mechanism: CLI Plugins — the v2.5.0 Unified CLI Plugins & Skills backend (docs/DESIGN_RULES.md PLG-01..PLG-03): one
// sole spawner of native `plugin` commands with server-resolved, strictly validated targets and a server-held
// `--accept-command` sha256; bounded, dormant discovery probes with a disposable path-free cache; read-only Claude runs
// with every hook disabled, per-CLI skill summaries filtered before the cap, and reach badges only from computeReach().
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "cli_plugins",
  mechanism: "CLI Plugins",
  rules: [
    "cli_plugins:sole-plugin-spawner",
    "cli_plugins:bounded-dormant-probes",
    "cli_plugins:readonly-hooks-and-skill-summary",
  ],
};

const CP = "server/cli_plugins.mjs";
const IDX = "server/index.mjs";
const EXT = "server/extensions.mjs";
const RUN = "server/runners.mjs";
const STORE = "web/plugins_store.js";
const CSS = "web/styles.css";
/** Every `selector { body }` rule in a stylesheet (comments stripped; nested @container / @media bodies included). */
const cssRules = (css) => {
  const out = [];
  const t = String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of t.matchAll(/([^{}]+)\{([^{}]*)\}/g)) out.push({ sel: m[1].trim(), body: m[2] });
  return out;
};
/** Body `{ … }` of the first function whose header matches `re` (its "(" must be inside the match). */
const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
/** The `(...)` argument text of every call `name(` in src. */
const callArgs = (src, name) => {
  const out = [];
  const re = new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(`, "g");
  for (const m of src.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(src, open);
    out.push(close < 0 ? src.slice(open) : src.slice(open, close + 1));
  }
  return out;
};
/** The text of the `if (p.startsWith("/api/cli-plugins/")) { … }` route block in server/index.mjs. */
const routeBlock = (idx) => {
  const i = idx.indexOf('if (p.startsWith("/api/cli-plugins/")) {');
  return i < 0 ? "" : blockAfter(idx, i);
};

export async function run(ctx) {
  const out = [];
  const code = (rel) => stripJsComments(ctx.text(rel) || "");
  const serverFiles = ctx.list({ under: "server" }).filter((f) => /\.(?:mjs|js|cjs)$/.test(f.rel));
  const cp = code(CP);
  const idx = code(IDX);

  // PLG-01: plugin argv only in cli_plugins.mjs via execHiddenAsync; never -y / --bare; `-s user --json`; server-held
  // accept-command sha256; strict validation + server-side membership resolution; re-probe after every mutation.
  {
    const p = [];
    if (!cp) p.push(`${CP} is missing`);
    for (const { rel, text } of serverFiles) {
      if (rel === CP) continue;
      const t = stripJsComments(text);
      if (/\[\s*["'`]plugin["'`]\s*,/.test(t)) p.push(`${rel}: builds a CLI \`plugin\` argv (only ${CP} may spawn plugin commands)`);
      if (/createCliPlugins\(/.test(t) && rel !== IDX) p.push(`${rel}: creates the CLI plugin engine (only ${IDX} may)`);
    }
    if (!/execHiddenAsync: execImpl = execHiddenAsync/.test(cp)) p.push(`${CP}: createCliPlugins() must default to execHiddenAsync (BG-01..BG-03)`);
    if (/from "node:child_process"|shell:\s*true/.test(cp)) p.push(`${CP}: no child_process import or shell (argv only through execHiddenAsync)`);
    if (/["'`](?:-y|--yes|--bare)["'`]/.test(cp)) p.push(`${CP}: never pass -y / --yes / --bare to a CLI plugin command`);
    if (!/return \["plugin", "install", target, "-s", "user", "--json", \.\.\.\(acceptSha \? \["--accept-command", acceptSha\] : \[\]\)\];/.test(cp)) p.push(`${CP}: Claude install argv must be ["plugin", "install", <id>, "-s", "user", "--json"] (+ --accept-command <server-held sha256>)`);
    const apply = fnBody(cp, /async function applyMutation\(/);
    if (!/async function applyMutation\(\{ planToken = null, acceptCommandToken = null \} = \{\}\)/.test(cp)) p.push(`${CP}: applyMutation() takes only { planToken, acceptCommandToken } (never a client sha / target)`);
    if (!/plan = a\.plan; acceptSha = a\.sha256;/.test(apply)) p.push(`${CP}: --accept-command must use the sha256 held server-side with the accept token`);
    if (!/const \{ cli, action, pluginId \} = plan;/.test(apply)) p.push(`${CP}: the mutation target must come from the server-side plan`);
    if (!/cliLock\.withLock\(cli, \{ op: "plugin-mutation"/.test(apply)) p.push(`${CP}: mutations must run inside cliLock.withLock(cli, { op: "plugin-mutation" }) (409 CLI_BUSY)`);
    if (!/probeInstalled\(cli, exe, \{ underLock: true \}\)/.test(apply)) p.push(`${CP}: every mutation must re-probe the installed list under the lock`);
    if (!/export const PLUGIN_TARGET_RE = \/\^\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,80\}\(\?:@\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,80\}\)\?\$\/;/.test(cp)) p.push(`${CP}: PLUGIN_TARGET_RE must stay the strict <name>[@<marketplace>] pattern`);
    const val = fnBody(cp, /export function validatePluginTarget\(/);
    if (!/id\.startsWith\("-"\)/.test(val) || !/id\.includes\("\.\."\)/.test(val) || !/PLUGIN_TARGET_RE\.test\(id\)/.test(val)) p.push(`${CP}: validatePluginTarget() must reject a leading "-", "..", and anything outside PLUGIN_TARGET_RE`);
    // v2.5.0 sweep: verbatim command approval, exact review tiers, plans bound to the catalog entry and revalidated
    // under the lock right before every spawn (initial install AND the --accept-command retry)
    if (/str\(shown\.(?:command|text)/.test(apply) || !/shownCommandText\(/.test(apply)) p.push(`${CP}: a declared shownCommand must go through shownCommandText() (complete, newline-preserving, <= 16 KiB) — never str()`);
    if (!/await revalidatePlan\(plan\);\s*const argv = mutationArgv\(/.test(apply)) p.push(`${CP}: applyMutation() must call revalidatePlan(plan) inside the lock immediately before building argv / spawning`);
    if (!/plan\.catalogRev !== catalogRev/.test(fnBody(cp, /async function revalidatePlan\(/))) p.push(`${CP}: revalidatePlan() must reject (409) when catalogRev changed since the plan`);
    if (/\/anthropic\|official|\/partner\|verified/.test(cp)) p.push(`${CP}: reviewTierOf() must be an exact allowlist, never a substring regex`);
    const resolve = fnBody(cp, /async function resolveTarget\(/);
    if (!/dir\?\.entryNames\.get\(key\)/.test(resolve) || !/avail\.has\(mapped\)/.test(resolve)) p.push(`${CP}: a Browse install must resolve catalogId -> entryNames -> a pluginId that is a member of the current available snapshot`);
    if (!/validatePluginTarget\(pluginId\)/.test(resolve)) p.push(`${CP}: the resolved pluginId must be validated before it can reach argv`);
    const route = routeBlock(idx);
    if (!route) p.push(`${IDX}: the /api/cli-plugins/* routes are missing`);
    else {
      if (!/planMutation\(\{ cli: body\.cli, action: body\.action, catalogId: body\.catalogId \?\? null, id: body\.id \?\? null, source: body\.source \?\? null \}\)/.test(route)) p.push(`${IDX}: POST /api/cli-plugins/plan must pass only { cli, action, catalogId, id, source } (the server resolves the argv target)`);
      if (/body\.(?:pluginId|target|sha256|acceptSha)\b/.test(route)) p.push(`${IDX}: /api/cli-plugins/* must never take a plugin target or sha from the request body`);
    }
    out.push(verdict("cli_plugins:sole-plugin-spawner", p));
  }

  // PLG-02: bounded probes (timeout + maxBuffer, 16 MiB for --available), BOM strip, nothing at startup or in
  // /api/extensions, MAX_CATALOG_LIMIT <= 48, disposable path-free cache.
  {
    const p = [];
    const execCalls = callArgs(cp, "await exec");
    if (!execCalls.length) p.push(`${CP}: no CLI calls found`);
    for (const a of execCalls) if (!/timeout:/.test(a) || !/maxBuffer:/.test(a)) p.push(`${CP}: every CLI call needs a timeout and a maxBuffer (${a.slice(0, 80).replace(/\s+/g, " ")})`);
    const num = (name) => { const m = new RegExp(`export const ${name} = ([\\d_]+)(?: \\* 1024 \\* 1024)?;`).exec(cp); return m ? Number(m[1].replace(/_/g, "")) * (/\* 1024 \* 1024/.test(m[0]) ? 1024 * 1024 : 1) : NaN; };
    if (!(num("LIST_TIMEOUT_MS") <= 10_000)) p.push(`${CP}: LIST_TIMEOUT_MS must be <= 10 s`);
    if (!(num("AVAILABLE_TIMEOUT_MS") <= 30_000)) p.push(`${CP}: AVAILABLE_TIMEOUT_MS must be <= 30 s`);
    if (num("AVAILABLE_MAX_BUFFER") !== 16 * 1024 * 1024) p.push(`${CP}: AVAILABLE_MAX_BUFFER must be 16 MiB`);
    if (!(num("MAX_CATALOG_LIMIT") <= 48)) p.push(`${CP}: MAX_CATALOG_LIMIT must be <= 48`);
    const avail = fnBody(cp, /async function probeAvailable\(/);
    if (!/maxBuffer: AVAILABLE_MAX_BUFFER/.test(avail) || !/stripBom\(/.test(avail)) p.push(`${CP}: the --available probe must use AVAILABLE_MAX_BUFFER and strip a UTF-8 BOM`);
    if (!/export const stripBom = \(t\) => String\(t \?\? ""\)\.replace\(\/\^\\uFEFF\/, ""\);/.test(cp)) p.push(`${CP}: stripBom() must remove a leading \\uFEFF`);
    if (!/Math\.min\(MAX_CATALOG_LIMIT,/.test(fnBody(cp, /async function catalog\(/))) p.push(`${CP}: catalog() must clamp limit to MAX_CATALOG_LIMIT`);
    if (!/export const CLI_PLUGINS_CACHE_FILE = "cli_plugins_cache\.json";/.test(cp)) p.push(`${CP}: CLI_PLUGINS_CACHE_FILE must name cli_plugins_cache.json`);
    if (/exePath|installPath|\.path\b|\benv\b|token|credential/i.test(fnBody(cp, /export function sanitizeCacheForDisk\(/))) p.push(`${CP}: cli_plugins_cache.json must store no exePath, path, env or token (DAT-04)`);
    if (/description|keywords|scope|repo/.test(fnBody(cp, /export function sanitizeCacheForDisk\(/)) || !/pickCacheFields\(/.test(fnBody(cp, /export function sanitizeCacheForDisk\(/))) p.push(`${CP}: cli_plugins_cache.json keeps only CACHE_FIELDS via pickCacheFields() (no free-text description / keywords / scope / repo)`);
    const refreshBody = fnBody(cp, /function refresh\(cli,/);
    if (!/const gen = s\.gen;/.test(refreshBody) || !/if \(gen !== s\.gen\)/.test(refreshBody)) p.push(`${CP}: refresh() must capture s.gen and discard a probe answer after a mutation / markStale bumped it`);
    if (/state\.claude\.available \? await directory\(\)/.test(cp)) p.push(`${CP}: catalogItems() reads the local Claude directory unconditionally (instant details-only shelves)`);
    const bsync = code("server/backup_sync.mjs");
    if (!/BACKUP_DISPOSABLE = Object\.freeze\(\[[^\]]*CLI_PLUGINS_CACHE_FILE[^\]]*\]\)/.test(bsync)) p.push("server/backup_sync.mjs: cli_plugins_cache.json must be in BACKUP_DISPOSABLE (DAT-03)");
    // dormant: refresh only from the /api/cli-plugins/* routes; never in GET /api/extensions; never at startup
    const route = routeBlock(idx);
    const refreshes = (idx.match(/cliPlugins\??\.refresh\(/g) || []).length;
    const inRoute = (route.match(/cliPlugins\??\.refresh\(/g) || []).length;
    if (refreshes !== inRoute) p.push(`${IDX}: cliPlugins.refresh() may only run from the /api/cli-plugins/* routes (no startup / background probe)`);
    const ext = (() => { const i = idx.indexOf('if (m === "GET" && p === "/api/extensions") {'); return i < 0 ? "" : blockAfter(idx, i); })();
    if (!ext) p.push(`${IDX}: GET /api/extensions not found`);
    else if (/cliPlugins|cli_plugins|execHidden/.test(ext)) p.push(`${IDX}: GET /api/extensions must never probe a CLI`);
    for (const { rel, text } of serverFiles) {
      if (rel === IDX || rel === CP) continue;
      if (/cliPlugins\??\.(?:refresh|planMutation|applyMutation)\(/.test(stripJsComments(text))) p.push(`${rel}: only the /api/cli-plugins/* routes may probe or mutate CLI plugins`);
    }
    // Wave 3 storefront: MAX_CARDS <= 48 with page-REPLACE paging (nothing appends cards), and zero compositor layer
    // churn in any .plg-* rule (GPU-09: no backdrop-filter / will-change; MNU-08: no two-axis / horizontal scrolling).
    const store = code(STORE);
    if (!store) p.push(`${STORE} is missing`);
    else {
      const mc = /export const MAX_CARDS = (\d+);/.exec(store);
      if (!mc || !(Number(mc[1]) <= 48)) p.push(`${STORE}: MAX_CARDS must be a literal <= 48`);
      if (!/\.slice\(0, MAX_CARDS\)/.test(fnBody(store, /export function applyPage\(/))) p.push(`${STORE}: applyPage() must replace the page and cap it at MAX_CARDS`);
      const appendRe = /insertAdjacentHTML|\.append(?:Child)?\(|\.prepend\(|innerHTML\s*\+=|\.items\s*=\s*\[\s*\.\.\.|\.items\.(?:push|concat|unshift)\(|\.items\s*=\s*[\w.]+\.items\.concat\(/;
      const am = appendRe.exec(store);
      if (am) p.push(`${STORE}: cards must page-replace, never append (found \`${am[0]}\`)`);
    }
    for (const { sel, body } of cssRules(ctx.text(CSS) || "")) {
      if (!/\.plg-/.test(sel)) continue;
      if (/backdrop-filter|will-change/i.test(body)) p.push(`${CSS}: ${sel.slice(0, 60)} must not use backdrop-filter / will-change (GPU-09)`);
      if (/(?:^|;|\s)overflow(?:-x)?\s*:\s*(?:auto|scroll)\b/i.test(body)) p.push(`${CSS}: ${sel.slice(0, 60)} must not scroll on two axes / horizontally (MNU-08)`);
    }
    out.push(verdict("cli_plugins:bounded-dormant-probes", p));
  }

  // PLG-03: read-only Claude runs disable all hooks (never --bare); summaries sort + filter BEFORE the slice; unknown
  // skill sources rank last; reach badges only from computeReach().
  {
    const p = [];
    const run = code(RUN);
    if (!/export const CLAUDE_READONLY_SETTINGS = Object\.freeze\(\{ disableAllHooks: true \}\);/.test(run)) p.push(`${RUN}: CLAUDE_READONLY_SETTINGS must be { disableAllHooks: true }`);
    const args = fnBody(run, /export function buildClaudeArgs\(/);
    const ro = (() => { const i = args.indexOf("if (readOnly) {"); return i < 0 ? "" : blockAfter(args, i); })();
    if (!/a\.push\("--settings", JSON\.stringify\(CLAUDE_READONLY_SETTINGS\)\);/.test(ro)) p.push(`${RUN}: read-only Claude args must pass --settings {"disableAllHooks":true}`);
    if (!/--strict-mcp-config/.test(ro)) p.push(`${RUN}: read-only Claude args must keep --strict-mcp-config`);
    for (const { rel, text } of serverFiles) if (/["'`]--bare["'`]/.test(stripJsComments(text))) p.push(`${rel}: never pass --bare (it breaks Claude Max OAuth)`);
    const ext = code(EXT);
    if (!/export const skillRank = \(source\) => \{ const idx = SKILL_PRIORITY\.indexOf\(source\); return idx < 0 \? 999 : idx; \};/.test(ext)) p.push(`${EXT}: skillRank() must rank unknown skill sources LAST (999), never -1`);
    const slash = fnBody(ext, /export function findSkillForSlash\(/);
    if (!/skillRank\(a\.source\) - skillRank\(b\.source\)/.test(slash) || /\.indexOf\(a\.source\)/.test(slash)) p.push(`${EXT}: findSkillForSlash() must sort by skillRank() (unknown sources never ahead of "project")`);
    const sum = fnBody(ext, /export function extensionsSummary\(/);
    const iSort = sum.indexOf("skillRank(a.s.source)");
    const iFilter = sum.indexOf("!native || !native.has(s.source)");
    const iSlice = sum.indexOf(".slice(0, maxSkills)");
    if (iSort < 0 || iFilter < 0 || iSlice < 0 || !(iSort < iSlice && iFilter < iSlice)) p.push(`${EXT}: extensionsSummary() must sort by SKILL_PRIORITY and drop natively loaded skills BEFORE slicing to maxSkills`);
    if (/skills\.slice\(|\.slice\(0, maxSkills\)[\s\S]*?\.filter\(/.test(sum)) p.push(`${EXT}: extensionsSummary() must never slice before filtering`);
    const reach = fnBody(ext, /export function computeReach\(/);
    if (!reach || !/fileSha256\(c\) === srcHash/.test(reach) || !/accountScope: "Default account"/.test(reach)) p.push(`${EXT}: computeReach() must mark "bridged" only for a hash-equal SKILL.md copy and label the Default account`);
    for (const { rel, text } of serverFiles) {
      const t = stripJsComments(text);
      for (const m of t.matchAll(/\breach:\s*(?!computeReach\()/g)) {
        const line = t.slice(m.index, t.indexOf("\n", m.index));
        if (/\breach:\s*\{\s*(?:claude|agy|codex)\b|\breach:\s*["'`]/.test(line)) p.push(`${rel}: reach badges must come from computeReach(), never a hand-built object`);
      }
    }
    out.push(verdict("cli_plugins:readonly-hooks-and-skill-summary", p));
  }
  return out;
}
