// Mechanism: Model Catalog — the v2.5.0 hot model catalog (docs/DESIGN_RULES.md MOD-01..MOD-03, MOD-05): one family-preserving
// seat resolver with numeric revision tuples, one writer of models_catalog_cache.json that never touches the user's
// pins, and `agy models` spawned only from server/cli_models.mjs (hidden, bounded, auto-update disabled for the child).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "model_catalog",
  mechanism: "Model Catalog",
  rules: [
    "model_catalog:sole-seat-resolver",
    "model_catalog:sole-cache-writer",
    "model_catalog:agy-models-bounded",
    "model_catalog:difficulty-tier",
  ],
};

const CM = "server/cli_models.mjs";
const MU = "server/model_updater.mjs";
/** Body `{ … }` of the first function whose header matches `re` (its "(" must be inside the match). */
const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};

export async function run(ctx) {
  const out = [];
  const code = (rel) => stripJsComments(ctx.text(rel) || "");
  const serverFiles = ctx.list({ under: "server" }).filter((f) => /\.(?:mjs|js|cjs)$/.test(f.rel));

  // MOD-01: resolveSeatModel is the sole resolver; numeric revision tuples; never cross-family, never a downgrade
  {
    const p = [];
    const cm = code(CM);
    const cmp = fnBody(cm, /export function compareRevision\(/);
    if (!cmp) p.push(`${CM}: compareRevision() is missing`);
    else if (!/Number\(/.test(cmp) || !/p < q \? -1 : 1/.test(cmp) || /localeCompare|\.join\(|String\(|`/.test(cmp)) p.push(`${CM}: compareRevision() must compare numeric tuples part by part ([5, 10] > [5, 9]), never lexically`);
    const res = fnBody(cm, /export function resolveSeatModel\(/);
    if (!res) p.push(`${CM}: resolveSeatModel() is missing`);
    else {
      if (!/m\.family !== family/.test(res)) p.push(`${CM}: resolveSeatModel() must only promote inside the seat's own family (no cross-family moves)`);
      if (!/compareRevision\(m\.revision, floor\) < 0/.test(res)) p.push(`${CM}: resolveSeatModel() must never pick a revision below the baseline (no downgrades)`);
      if (/modelPins\s*(?:\[[^\]]*\])?\s*=(?!=)|\.modelPins\s*=/.test(res)) p.push(`${CM}: resolveSeatModel() must never write modelPins`);
    }
    for (const { rel, text } of serverFiles) {
      if (rel === CM) continue;
      if (/function resolveSeatModel\s*\(|function compareRevision\s*\(/.test(stripJsComments(text))) p.push(`${rel}: a second seat model resolver / revision comparator (resolveSeatModel in ${CM} is the only one)`);
    }
    if (!/resolveSeatModel\(\{/.test(fnBody(code(MU), /export function applyModelOverlay\(/))) p.push(`${MU}: applyModelOverlay() must decide every seat default through resolveSeatModel()`);
    out.push(verdict("model_catalog:sole-seat-resolver", p));
  }

  // MOD-02: model_updater.mjs is the sole writer of models_catalog_cache.json; a refresh never writes modelPins
  {
    const p = [];
    const mu = code(MU);
    if (!/export const MODELS_CACHE_FILE = "models_catalog_cache\.json";/.test(mu)) p.push(`${MU}: MODELS_CACHE_FILE must name models_catalog_cache.json`);
    if (!/writeJsonAtomic\(cachePath\(dataDir\), out\)/.test(fnBody(mu, /export function saveOverlayCache\(/))) p.push(`${MU}: saveOverlayCache() must write the cache atomically (writeJsonAtomic)`);
    for (const { rel, text } of serverFiles) {
      if (rel === MU) continue;
      const t = stripJsComments(text);
      if (/saveOverlayCache\(/.test(t)) p.push(`${rel}: only ${MU} may call saveOverlayCache()`);
      for (const m of t.matchAll(/models_catalog_cache\.json|MODELS_CACHE_FILE/g)) {
        const near = t.slice(Math.max(0, m.index - 160), m.index + 160);
        if (/write(?:File|JsonAtomic|Atomic)|appendFile|renameSync|createWriteStream/.test(near)) p.push(`${rel}: writes models_catalog_cache.json (only ${MU} may)`);
      }
    }
    if (/modelPins\s*(?:\[[^\]]*\])?\s*=(?!=)|\.modelPins\s*=(?!=)|updateSettings\(|setSettings\(/.test(mu)) p.push(`${MU}: a model refresh must never write settings.modelPins (pins change only through the user)`);
    const save = fnBody(mu, /export function saveOverlayCache\(/);
    if (/exePath|binPath|\.path\b|\benv\b|apiKey|accessToken|credential/i.test(save)) p.push(`${MU}: saveOverlayCache() must store ids / labels / timestamps only (no exePath, env or credentials — DAT-04)`);
    out.push(verdict("model_catalog:sole-cache-writer", p));
  }

  // MOD-03: `agy models` is spawned ONLY in cli_models.mjs, via execHiddenAsync, bounded, AGY_CLI_DISABLE_AUTO_UPDATE=true
  {
    const p = [];
    const cm = code(CM);
    for (const { rel, text } of serverFiles) {
      if (rel === CM) continue;
      const t = stripJsComments(text);
      if (/\[\s*["'`]models["'`]\s*\]/.test(t)) p.push(`${rel}: spawns \`agy models\` (only ${CM} may)`);
      if (/listCliModels\(/.test(t) && !["server/index.mjs"].includes(rel)) p.push(`${rel}: calls listCliModels() (only the refresh path in server/index.mjs may; never per chat turn)`);
    }
    const list = fnBody(cm, /export async function listCliModels\(/);
    if (!/execImpl = execHiddenAsync/.test(cm.slice(cm.indexOf("export async function listCliModels("), cm.indexOf("export async function listCliModels(") + 400))) p.push(`${CM}: listCliModels() must default to execHiddenAsync (BG-01..BG-03)`);
    if (!/execImpl\(exePath, \["models"\], \{/.test(list)) p.push(`${CM}: \`agy models\` must run as argv through the injected hidden executor`);
    if (!/maxBuffer: AGY_MODELS_MAX_BUFFER/.test(list) || !/timeout: Math\.min\(/.test(list)) p.push(`${CM}: \`agy models\` must be bounded (timeout + maxBuffer)`);
    if (!/AGY_CLI_DISABLE_AUTO_UPDATE: "true"/.test(list)) p.push(`${CM}: \`agy models\` must set AGY_CLI_DISABLE_AUTO_UPDATE=true for the child only`);
    if (!/if \(cliLock\?\.holder\?\.\("agy"\)\)/.test(list)) p.push(`${CM}: \`agy models\` must be skipped while an update / install holds the agy CLI`);
    const t = /export const AGY_MODELS_TIMEOUT_MS = ([\d_]+);/.exec(cm);
    const b = /export const AGY_MODELS_MAX_BUFFER = (\d+) \* 1024 \* 1024;/.exec(cm);
    if (!t || Number(t[1].replace(/_/g, "")) > 10_000) p.push(`${CM}: AGY_MODELS_TIMEOUT_MS must be <= 10 s`);
    if (!b || Number(b[1]) > 4) p.push(`${CM}: AGY_MODELS_MAX_BUFFER must be <= 4 MiB`);
    if (!/replace\(\/\^\\uFEFF\/, ""\)/.test(fnBody(cm, /export function parseAgyModelsOutput\(/))) p.push(`${CM}: parseAgyModelsOutput() must strip a UTF-8 BOM`);
    out.push(verdict("model_catalog:agy-models-bounded", p));
  }

  // MOD-05: the difficulty tier never goes past the resolver, a pin or the user's switch, and is never "the user's choice"
  {
    const p = []; const RT = "server/router.mjs"; const OR = "server/orchestrator.mjs";
    const need = (ok, why) => { if (!ok) p.push(why); };
    const tier = fnBody(code(RT), /export function pickClaudeTier\(/); const orch = code(OR);
    need(/state\?\.smartModelTiering === false/.test(tier), `${RT}: pickClaudeTier() must respect smartModelTiering: false`);
    need(/p\.modelSource === "pin" \|\| state\?\.modelPins\?\.\[p\.id\]/.test(tier), `${RT}: pickClaudeTier() must never replace a pinned model`);
    need(/new Set\(\[\.\.\.\(p\.blockedModels \|\| \[\]\), \.\.\.\(p\.unlistedModels \|\| \[\]\)\]\)/.test(tier), `${RT}: pickClaudeTier() must leave out blockedModels and unlistedModels`);
    need(/if \(!pick\?\.ok \|\| opts\.manual \|\| \(pick\.scout && !pick\.fallback\)\) return pick;/.test(orch), `${OR}: resolveWorker() must keep the model of a manual bee and of the user's Scout slot`);
    need(/explicitModel: false, tieredModel: true/.test(orch) && /typeof explicitModel === "boolean" \? explicitModel : Boolean\(model\) && !tieredModel/.test(orch) && /explicitModel: pick\.modelPinned === true/.test(orch), `${OR}: a tiered model must never count as the user's explicit choice`);
    need(/prose: role === "queen" \|\| role === "direct"/.test(orch) && /\$\{prose \? /.test(orch), `${OR}: a bee's own prose must never suppress a model (only the CLI's error and stderr)`);
    for (const { rel, text } of serverFiles) if (rel !== RT && /CLAUDE_TIER_MODELS/.test(stripJsComments(text))) p.push(`${rel}: only ${RT} may map a difficulty to a Claude model`);
    const { pickClaudeTier } = await import(pathToFileURL(path.join(ctx.root, RT)).href);
    const seat = (o = {}) => ({ id: "claude", model: "claude-opus-5-5", modelSource: "latest", ...o });
    const ask = (item, o, st = {}) => pickClaudeTier(st, seat(o), { taskType: "code", ...item })?.model ?? null;
    need(ask({ effort: "high" }) === "claude-opus-5-6" && ask({}) === "claude-opus-5-5" && ask({ effort: "low" }) === "claude-sonnet-5-5" && ask({ attempt: 2, effort: "low" }) === "claude-opus-5-6", `${RT}: pickClaudeTier() self-test failed`);
    need(ask({ effort: "high" }, { blockedModels: ["claude-opus-5-6"] }) === "claude-opus-5-5" && ask({ effort: "high" }, { modelSource: undefined }) === "claude-opus-5-5", `${RT}: Opus 5.6 needs a seat whose resolver accepted it`);
    need(ask({ effort: "high" }, { modelSource: "pin" }) === null && ask({ effort: "high" }, {}, { smartModelTiering: false }) === null && ask({ effort: "high", model: "claude-opus-5-5" }) === null, `${RT}: a pin, the switch and a named model must win`);
    out.push(verdict("model_catalog:difficulty-tier", p));
  }
  return out;
}
