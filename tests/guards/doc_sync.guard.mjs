// Meta-guard: docs/DESIGN_RULES.md and tests/guards/ never drift apart (docs/DESIGN_RULES.md WRK-04..WRK-07).
// Uses the same parser the worker prompt builder uses (server/design_rules.mjs), so the doc has one reader.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "doc_sync",
  mechanism: "Workers",
  rules: ["doc_sync:rules-have-guards", "doc_sync:checks-documented", "doc_sync:manual-cap", "doc_sync:contract-format"],
};

const DOC = "docs/DESIGN_RULES.md";

export async function run(ctx) {
  const D = await import(pathToFileURL(path.join(ctx.root, "server", "design_rules.mjs")).href);
  const text = ctx.text(DOC);
  if (text == null) return guardMeta.rules.map((rule) => verdict(rule, [`${DOC}: missing`]));
  const parsed = D.parseDesignRules(text);
  const { PREDICATES } = await import(pathToFileURL(path.join(ctx.root, "server", "methods.mjs")).href);
  const { errors, manualCount } = D.validateDesignRules(parsed, { manualCap: Infinity, predicates: Object.keys(PREDICATES) });

  // registered checks across every guard module (filled by scripts/run_guards.mjs before guards run)
  const registered = new Map();
  for (const g of ctx.guardMetas || []) for (const id of g.meta?.rules || []) registered.set(id, g.file || g.stem);
  const documented = new Map(parsed.rules.filter((r) => !r.manual && r.guard).map((r) => [r.guard, r.id]));

  const missing = [];
  if (!registered.size) missing.push("no guard metadata loaded (run through scripts/run_guards.mjs)");
  for (const r of parsed.rules) {
    if (r.manual || !r.guard) continue;
    const stem = r.guard.split(":")[0];
    if (!registered.has(r.guard)) missing.push(`${DOC}: ${r.id} names guard '${r.guard}' but no tests/guards/${stem}.guard.mjs registers it`);
  }
  const orphan = [];
  for (const [id, file] of registered) if (!documented.has(id)) orphan.push(`${file}: check '${id}' is not documented as a Guard: line in ${DOC}`);
  const dupGuards = new Map();
  for (const r of parsed.rules) if (!r.manual && r.guard) dupGuards.set(r.guard, [...(dupGuards.get(r.guard) || []), r.id]);
  for (const [g, ids] of dupGuards) if (ids.length > 1) orphan.push(`${DOC}: guard '${g}' is claimed by several rules (${ids.join(", ")}); give each rule its own check`);

  const cap = manualCount > D.MANUAL_CAP ? [`${DOC}: ${manualCount} MANUAL rules (cap ${D.MANUAL_CAP}): ${parsed.rules.filter((r) => r.manual).map((r) => r.id).join(", ")}`] : [];
  const format = errors.filter((e) => !/MANUAL rules \(cap/.test(e)).map((e) => `${DOC}: ${e}`);
  if (!parsed.mechanisms.length) format.push(`${DOC}: no '## Mechanism: <Name>' sections`);

  return [
    verdict("doc_sync:rules-have-guards", missing, `${parsed.rules.length - manualCount} automatic rules all guarded`),
    verdict("doc_sync:checks-documented", orphan, `${registered.size} registered checks all documented`),
    verdict("doc_sync:manual-cap", cap, `${manualCount}/${D.MANUAL_CAP} MANUAL rules`),
    verdict("doc_sync:contract-format", format, `${parsed.rules.length} rules in ${parsed.mechanisms.length} mechanisms`),
  ];
}
