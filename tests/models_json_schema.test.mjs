// v2.5.0 (MOD-01): CI guard for the repo-hosted models.json on `main` — every installed Hivemind Desktop (v2.4.x included)
// fetches this file, so it must stay schema 1, pass the v2.4.x validator unchanged (the new family / revision /
// minCliVersion fields are additive and ignored there), keep conservative legacy defaults, and carry valid metadata.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateRemoteCatalog, CATALOG_PROVIDERS } from "../server/model_updater.mjs";
import { parseFamily, compareRevision, compareSemver } from "../server/cli_models.mjs";
import { PROVIDER_CATALOG } from "../server/discovery.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// LF-normalized: a core.autocrlf=true checkout may hold CRLF on disk; the committed blob is pinned LF by .gitattributes
const TEXT = fs.readFileSync(path.join(ROOT, "models.json"), "utf8").replace(/\r\n/g, "\n");
const DOC = JSON.parse(TEXT);

// ---- a frozen copy of the v2.4.x validator (server/model_updater.mjs normModelEntry / normalizeCatalogTree as shipped
// in v2.4.5). It must accept models.json as-is: anything it rejects would break every v2.4.x client's model refresh.
const V24_EFFORTS = ["low", "medium", "high", "xhigh"];
const V24_MODEL_ID_RE = /^[A-Za-z0-9._:@/-]{1,120}$/;
const V24_PROVIDERS = ["codex", "claude", "fable", "gclaude", "gemini", "copilot", "qwen", "aider", "opencode"];
const V24_EMPTY_DEFAULT_OK = new Set(["copilot", "qwen", "aider", "opencode"]);
const v24Valid = (id) => typeof id === "string" && V24_MODEL_ID_RE.test(id) && !id.startsWith("-");
function v24NormModelEntry(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("model must be an object");
  if (!v24Valid(m.id)) throw new Error("invalid model id");
  if (typeof m.label !== "string") throw new Error("model label must be a string");
  const label = m.label.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim(); // eslint-disable-line no-control-regex
  if (label.length < 1 || label.length > 60) throw new Error("model label must be 1-60 characters");
  const raw = m.efforts == null ? [] : m.efforts;
  if (!Array.isArray(raw)) throw new Error("efforts must be an array");
  const seen = new Set();
  for (const e of raw) { if (!V24_EFFORTS.includes(e)) throw new Error("unknown effort"); if (seen.has(e)) throw new Error("duplicate effort"); seen.add(e); }
  const efforts = V24_EFFORTS.filter((e) => seen.has(e));
  const de = m.defaultEffort;
  if (!(de === undefined || de === null || (typeof de === "string" && efforts.includes(de)))) throw new Error("defaultEffort must be one of efforts");
  return { id: m.id, label, efforts, defaultEffort: de === undefined ? (efforts.includes("medium") ? "medium" : efforts[0] ?? null) : de };
}
function v24Validate(root) {
  if (root.schema !== 1) throw new Error("schema must be 1");
  if (typeof root.catalogVersion !== "string" || !/^[\w.-]{1,32}$/.test(root.catalogVersion)) throw new Error("invalid catalogVersion");
  const out = {};
  for (const id of V24_PROVIDERS) {
    if (!Object.hasOwn(root.providers, id)) continue;
    const p = root.providers[id];
    const models = id === "fable" ? [] : (p.models || []).map(v24NormModelEntry);
    if (models.length > 40) throw new Error("more than 40 models");
    if (new Set(models.map((m) => m.id)).size !== models.length) throw new Error("duplicate model id");
    if (p.default === "") { if (!V24_EMPTY_DEFAULT_OK.has(id)) throw new Error(`${id}: default must name a model`); }
    else if (p.default != null) {
      if (!v24Valid(p.default)) throw new Error(`${id}: invalid default`);
      if (id !== "fable" && !models.some((m) => m.id === p.default)) throw new Error(`${id}: default is not in models`);
    }
    out[id] = { default: p.default, models };
  }
  return out;
}

test("models.json: schema 1, catalogVersion 2026.12.21-1, every provider seat present, strict JSON with no forbidden keys", () => {
  assert.equal(DOC.schema, 1);
  assert.equal(DOC.catalogVersion, "2026.12.21-1");
  assert.equal(DOC.updatedAt, "2026-12-21");
  assert.deepEqual(Object.keys(DOC.providers).sort(), [...CATALOG_PROVIDERS].sort());
  const c = validateRemoteCatalog(TEXT); // the current fail-closed validator
  assert.equal(c.schema, 1);
  assert.doesNotMatch(TEXT, /__proto__|"constructor"|"prototype"/);
  assert.doesNotMatch(TEXT, /@|[A-Za-z]:[\\/]|\/Users\/|\/home\/|github\.com/, "no personal paths / handles");
  assert.equal(TEXT.includes("\r"), false, "no stray CR once CRLF is normalized");
  const attrs = fs.existsSync(path.join(ROOT, ".gitattributes")) ? fs.readFileSync(path.join(ROOT, ".gitattributes"), "utf8") : "";
  assert.match(attrs, /^models\.json\s+text\s+eol=lf\s*$/m, ".gitattributes pins models.json to LF");
});

test("v2.4.x backwards compatibility: the shipped v2.4.x validator accepts it and ignores family / revision / minCliVersion", () => {
  const old = v24Validate(DOC);
  for (const id of ["codex", "claude", "gclaude", "gemini"]) {
    assert.deepEqual(old[id].models.map((m) => Object.keys(m).sort()), old[id].models.map(() => ["defaultEffort", "efforts", "id", "label"]), id);
  }
  // legacy defaults stay conservative: v2.4.x clients keep Opus 5.5 as the seat default (no surprise promotion there)
  assert.equal(DOC.providers.claude.default, "claude-opus-5-5");
  assert.equal(DOC.providers.gclaude.default, "claude-opus-5-5");
  for (const id of CATALOG_PROVIDERS) assert.equal(DOC.providers[id].default, PROVIDER_CATALOG[id].model, `${id}: default = the built-in`);
});

test("additive metadata: numeric revision tuples, valid families matching the id, valid minCliVersion semvers", () => {
  let n = 0;
  for (const [pid, p] of Object.entries(DOC.providers)) {
    for (const m of p.models) {
      if (!("revision" in m || "family" in m || "minCliVersion" in m)) continue;
      n++;
      assert.ok(Array.isArray(m.revision) && m.revision.length >= 1 && m.revision.length <= 4, `${pid}/${m.id}: revision is a 1-4 part tuple`);
      for (const x of m.revision) assert.ok(Number.isInteger(x) && x >= 0, `${pid}/${m.id}: revision parts are non-negative integers (never strings)`);
      assert.match(m.family, /^[a-z0-9][a-z0-9.-]{0,47}$/, `${pid}/${m.id}: family`);
      const parsed = parseFamily(m.id);
      assert.equal(m.family, parsed.family, `${pid}/${m.id}: family matches the id`);
      assert.equal(compareRevision(m.revision, parsed.revision), 0, `${pid}/${m.id}: revision matches the id`);
      if ("minCliVersion" in m) {
        assert.match(m.minCliVersion, /^\d{1,6}\.\d{1,6}\.\d{1,6}$/, `${pid}/${m.id}: minCliVersion is a plain semver`);
        assert.equal(compareSemver(m.minCliVersion, m.minCliVersion), 0);
      }
    }
  }
  assert.ok(n >= 15, `every Claude / Codex / Gemini entry carries metadata (${n})`);
  for (const pid of ["codex", "claude", "gclaude", "gemini"]) for (const m of DOC.providers[pid].models) assert.ok(Array.isArray(m.revision), `${pid}/${m.id} has a revision`);
});

test("claude-opus-5-6 is present on the Claude CLI (min CLI 2.1.340) and Google Claude seats; Opus 5.5 stays selectable", () => {
  const claude = DOC.providers.claude.models.find((m) => m.id === "claude-opus-5-6");
  assert.deepEqual(claude, { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", family: "claude-opus", revision: [5, 6], minCliVersion: "2.1.340" });
  const g = DOC.providers.gclaude.models.find((m) => m.id === "claude-opus-5-6");
  assert.deepEqual(g, { id: "claude-opus-5-6", label: "Claude Opus 5.6", efforts: ["low", "medium", "high"], defaultEffort: "medium", family: "claude-opus", revision: [5, 6] });
  for (const pid of ["claude", "gclaude"]) assert.ok(DOC.providers[pid].models.some((m) => m.id === "claude-opus-5-5"), `${pid}: Opus 5.5 still selectable`);
  assert.equal(compareRevision([5, 6], [5, 5]), 1);
  assert.equal(compareRevision([5, 10], [5, 9]), 1, "numeric, never lexical");
});
