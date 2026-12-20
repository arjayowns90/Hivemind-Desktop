// Mechanism: Workers — safe prompt transport, automatic design-rule briefs, fix-bee regression gate
// (docs/DESIGN_RULES.md WRK-01..WRK-03).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "workers",
  mechanism: "Workers",
  rules: ["workers:prompt-stdin-only", "workers:design-rules-injected", "workers:fix-guard-gate", "workers:safe-worktree-remove", "workers:no-unsafe-main-fallback"],
};

const ORCH = "server/orchestrator.mjs";
/** Body of a class method (`name(…) {` or `async name(…) {`), brace matched; "" when missing. */
const methodBody = (src, name) => {
  const m = new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`).exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);

export async function run(ctx) {
  const out = [];

  const q = [];
  try {
    const { cmdQuote } = await mod(ctx, "server/subprocess.mjs");
    for (const bad of ["a&b", "line1\nline2", "say \"hi\"", "%PATH%", "x|y", "a>b", "a^b", "wow!"]) {
      let threw = false;
      try { cmdQuote(bad); } catch { threw = true; }
      if (!threw) q.push(`server/subprocess.mjs: cmdQuote accepted ${JSON.stringify(bad)} (prompts must go through stdin)`);
    }
    if (cmdQuote("two words") !== "\"two words\"") q.push("server/subprocess.mjs: cmdQuote must quote arguments with spaces");
  } catch (e) { q.push(`server/subprocess.mjs: cmdQuote self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:prompt-stdin-only", q));

  const orch = ctx.text(ORCH) || "";
  const inj = [];
  if (!/import \{[^}]*\bresolveDesignRulesForTask\b[^}]*\} from "\.\/design_rules\.mjs"/.test(orch)) inj.push(`${ORCH}: must import resolveDesignRulesForTask from ./design_rules.mjs`);
  for (const m of ["launchWorker", "runSteered"]) if (!/resolveDesignRulesForTask\(/.test(methodBody(orch, m))) inj.push(`${ORCH}: ${m}() must add resolveDesignRulesForTask() to the bee brief`);
  try {
    const D = await mod(ctx, "server/design_rules.mjs");
    const parsed = D.parseDesignRules(ctx.text("docs/DESIGN_RULES.md") || "");
    const r = D.resolveDesignRulesForTask({ parsed, item: { taskType: "fix", task: "Fix flicker in src-tauri/src/lib.rs", owns: ["src-tauri/src/lib.rs"] } });
    if (!r.ruleIds.includes("GPU-01") || !r.block.includes(D.NO_NEW_GUARD_MARK)) inj.push("server/design_rules.mjs: a src-tauri fix bee must receive the GPU rules and the fix gate line");
    if (D.resolveDesignRulesForTask({ parsed, item: { taskType: "scout", readOnly: true, task: "read src-tauri/src/lib.rs" } }).block) inj.push("server/design_rules.mjs: read-only scouts must get no rules block");
  } catch (e) { inj.push(`server/design_rules.mjs: resolver self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:design-rules-injected", inj));

  const gate = [];
  if (!/checkFixGuardGate\(/.test(methodBody(orch, "runWorkers"))) gate.push(`${ORCH}: runWorkers() must run checkFixGuardGate() on finished bees`);
  if (!/guardGate/.test(ctx.text("server/wave_planner.mjs") || "")) gate.push("server/wave_planner.mjs: formatAuditBlock() must report the fix guard gate");
  try {
    const D = await mod(ctx, "server/design_rules.mjs");
    const item = { taskType: "fix" };
    const g = D.checkFixGuardGate([
      { ok: true, workerId: "a", item, diffStat: { files: [{ status: "M", path: "web/app.js" }] }, text: "done" },
      { ok: true, workerId: "b", item, diffStat: { files: ["tests/guards/gpu_css.guard.mjs"] } },
      { ok: true, workerId: "c", item, diffStat: { files: ["web/app.js"] }, text: "NO_NEW_GUARD_REASON: typo in a label" },
    ], { projectPath: ctx.root, exists: () => true });
    if (g.gaps.map((x) => x.workerId).join() !== "a" || g.satisfied.length !== 1 || g.waived.length !== 1) gate.push("server/design_rules.mjs: checkFixGuardGate must flag only the unprotected fix bee");
  } catch (e) { gate.push(`server/design_rules.mjs: gate self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:fix-guard-gate", gate));

  // WRK-10: orchestrator cleanup uses worktrees.removeSafe() which inspects diffStat before removing
  const wtSafe = [];
  const gwt = ctx.text("server/git_worktrees.mjs") || "";
  if (!/async function removeSafe\([\s\S]*diffStat\(/.test(gwt)) wtSafe.push("server/git_worktrees.mjs: must export removeSafe() that checks diffStat() before deleting");
  if (!/this\.worktrees\.removeSafe\(/.test(orch)) wtSafe.push(`${ORCH}: cleanupWorktree() must route through worktrees.removeSafe()`);
  out.push(verdict("workers:safe-worktree-remove", wtSafe));

  // WRK-11: no silent fallback to main tree on failed worktree creation + Direct writes reserve activeProjectWrites
  const iso = [];
  if (!/blocked unsafe write to main tree/.test(orch)) iso.push(`${ORCH}: must block unsafe main-tree fallback when required worktree creation fails`);
  if (!/directProjKey[\s\S]*activeProjectWrites\.get\(directProjKey\)/.test(orch)) iso.push(`${ORCH}: writable Direct runs must serialize through activeProjectWrites`);
  out.push(verdict("workers:no-unsafe-main-fallback", iso));
  return out;
}
