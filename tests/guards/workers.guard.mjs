// Mechanism: Workers — safe prompt transport, automatic design-rule briefs, fix-bee regression gate, safe worktrees,
// whole-plan Start Work gates and Model Controls drag-order routing (docs/DESIGN_RULES.md WRK-01..WRK-13).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, verdict, stripJsComments } from "./_scan.mjs";

export const guardMeta = {
  id: "workers",
  mechanism: "Workers",
  rules: ["workers:prompt-stdin-only", "workers:design-rules-injected", "workers:fix-guard-gate", "workers:safe-worktree-remove", "workers:no-unsafe-main-fallback", "workers:router-order-only", "workers:plan-run-gated"],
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

  // WRK-13: routing follows the Model Controls drag order (no pace-line demotion, no CHEAP_TASKS tier cascade)
  const ord = [];
  const router = stripJsComments(ctx.text("server/router.mjs") || "");
  const gBody = (/export function groupOf\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(router) || [])[1] || "";
  if (!gBody) ord.push("server/router.mjs: groupOf() not found");
  else if (/weeklyDelta/.test(gBody)) ord.push("server/router.mjs: groupOf() must not demote seats on the weekly pace line (weeklyDelta)");
  const pBody = (/export function pickForTask\([\s\S]*?\n\}/.exec(router) || [""])[0];
  if (/\.tier\s*===\s*"(?:local|budget)"[\s\S]*?pickFrom\(|local first|-> budget|pool fallback/.test(pBody.replace(/manual === "local"[^\n]*\n/g, ""))) ord.push("server/router.mjs: pickForTask() must not route CHEAP_TASKS through a local -> budget -> pool tier cascade");
  if (!/claudeFull && isConsumerClaude\(p, state\)/.test(router)) ord.push("server/router.mjs: rankCandidates() must keep the claude.exe concurrency-full spill");
  try {
    const R = await mod(ctx, "server/router.mjs");
    const seat = (id, tier, extra = {}) => ({ id, tier, runner: id, capabilities: ["code", "read_heavy", "summarize", "boilerplate", "web_research"], quotaGroup: id, prio: "normal", available: true, ...extra });
    const st = { protocol: "full_tilt", activeCount: 0, order: ["codex", "qwen", "ollama"], providers: { codex: seat("codex", "flagship", { weeklyDelta: 25 }), qwen: seat("qwen", "budget", { prio: "burn" }), ollama: seat("ollama", "local", { prio: "burn" }) } };
    if (R.groupOf(st.providers.codex, "worker", st) !== 0) ord.push("server/router.mjs: groupOf() demoted an over-pace NORMAL seat");
    if (R.pickForTask("code", st).providerId !== "codex") ord.push("server/router.mjs: an over-pace #1 NORMAL seat with headroom must win code tasks");
    for (const t of R.CHEAP_TASKS) if (R.pickForTask(t, st).providerId !== "codex") ord.push(`server/router.mjs: ${t} must pick #1 in drag order (got ${R.pickForTask(t, st).providerId})`);
    if (R.pickForTask("read_heavy", { ...st, providers: { ...st.providers, codex: { ...st.providers.codex, prio: "save" } } }).providerId !== "qwen") ord.push("server/router.mjs: SAVE #1 must spill to #2 in drag order");
  } catch (e) { ord.push(`server/router.mjs: router order self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:router-order-only", ord));

  // WRK-12: whole-plan Start Work - one entry point, one prompt, auto-advance only at turn exit behind every gate
  const pr = [];
  const orchCode = stripJsComments(orch);
  const adv = methodBody(orchCode, "advancePlanRun");
  if (!adv) pr.push(`${ORCH}: advancePlanRun() not found`);
  else {
    const gates = [
      [/proto === "end_now"/, "End Now must clear the run"], [/proto === "wind_down"/, "Wind Down must pause the run"],
      [/proto !== "normal" && proto !== "full_tilt"/, "only Normal / Full Tilt may advance"],
      [/this\.updateHold/, "an update hold must block advancing"], [/turn\?\.stopped/, "a stopped turn must never advance"],
      [/error \|\| result\?\.ok === false/, "an error turn must stop the run"], [/this\.pendingCard\(/, "a pending plan / question / permission card must block advancing"],
      [/this\.quotaPaused\.has\(/, "a quota-paused thread must not advance"], [/PLAN_RUN_MAX_ZERO_PASSES/, "the zero-progress cap must apply"],
      [/PLAN_RUN_MAX_ATTEMPTS/, "the per-wave attempt cap must apply"], [/planRunPrompt\(/, "passes must use the shared planRunPrompt()"],
    ];
    for (const [re, why] of gates) if (!re.test(adv)) pr.push(`${ORCH}: advancePlanRun(): ${why}`);
    const order = ["proto === \"end_now\"", "this.updateHold", "turn?.stopped", "this.pendingCard(", "this.quotaPaused.has(", "this.submitMessage("].map((k) => adv.indexOf(k));
    if (order.some((i, n) => i < 0 || (n && i < order[n - 1]))) pr.push(`${ORCH}: advancePlanRun() must check every gate before submitMessage()`);
    if (/decide\(threadId, "approve"|decideTurn\(/.test(adv)) pr.push(`${ORCH}: advancePlanRun() must never auto-approve a plan`);
  }
  if (!/planRunPrompt\(/.test(methodBody(orchCode, "startPlanRun"))) pr.push(`${ORCH}: startPlanRun() must use the shared planRunPrompt()`);
  for (const m of ["handleMessage", "decide"]) if (!/finally \{[^}]*this\.planTurnExit\(threadId, exit\)/.test(methodBody(orchCode, m))) pr.push(`${ORCH}: ${m}() must call planTurnExit() at turn exit (finally)`);
  if (!/this\.clearPlanRunForThread\(threadId\)/.test(methodBody(orchCode, "stopThread"))) pr.push(`${ORCH}: stopThread() must clear the thread's plan run`);
  const idx = stripJsComments(ctx.text("server/index.mjs") || "");
  if (!/p === "\/api\/planned\/start-run"[\s\S]{0,400}?startPlanRun\(/.test(idx)) pr.push("server/index.mjs: POST /api/planned/start-run must call startPlanRun()");
  const timer = (/const fireStartTimer = async[\s\S]*?\n  \};/.exec(idx) || [""])[0];
  if (!/startPlanRun\(/.test(timer) || /orchestrator\.submitMessage\(/.test(timer)) pr.push("server/index.mjs: the Start Work timer must go through startPlanRun() (no duplicated wave prompt)");
  const app = stripJsComments(ctx.text("web/app.js") || "");
  if (!/api\("\/api\/planned\/start-run"/.test(app) || /Start the next open wave in planned\.md/.test(app)) pr.push("web/app.js: the Start button must call POST /api/planned/start-run (no duplicated wave prompt)");
  try {
    const S = await mod(ctx, "server/state_store.mjs");
    const r = S.normalizePlanRuns({ p: { projectId: "p", threadId: "t", active: true, status: "running" }, q: { projectId: "q", threadId: "u", active: true, status: "paused" } }, { boot: true });
    if (r.p?.status !== "paused_on_restart" || r.p.active !== false || r.q?.active !== false) pr.push("server/state_store.mjs: normalizePlanRuns({ boot: true }) must load armed runs as paused_on_restart (active: false)");
  } catch (e) { pr.push(`server/state_store.mjs: plan-run boot self-test failed: ${e?.message || e}`); }
  if (!/normalizePlanRuns\(this\.state\.planRuns, \{[^}]*boot: true/.test(ctx.text("server/state_store.mjs") || "")) pr.push("server/state_store.mjs: the loader must normalize planRuns with { boot: true }");
  out.push(verdict("workers:plan-run-gated", pr));
  return out;
}
