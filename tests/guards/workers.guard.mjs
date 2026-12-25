// Mechanism: Workers — safe prompt transport, automatic design-rule briefs, fix-bee regression gate, safe worktrees,
// whole-plan Start Work gates and Model Controls drag-order routing (docs/DESIGN_RULES.md WRK-01..WRK-24, WRK-27).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, verdict, stripJsComments } from "./_scan.mjs";

export const guardMeta = {
  id: "workers",
  mechanism: "Workers",
  rules: ["workers:prompt-stdin-only", "workers:design-rules-injected", "workers:fix-guard-gate", "workers:safe-worktree-remove", "workers:no-unsafe-main-fallback", "workers:router-order-only", "workers:plan-run-gated", "workers:workflows-one-engine", "workers:batch-preview-gated", "workers:preview-allowlisted", "workers:agy-stream-json-and-warm-session", "workers:fixture-repo-owners", "workers:queen-slot-and-native-fallback", "workers:permission-grant-only", "workers:queen-idle-clears-thinking", "workers:headless-no-popups", "workers:run-watchdogs", "workers:question-queue"],
};

/** v2.5.3 (WRK-18): the only github.com/<owner>/ placeholder owners permitted in tests/** fixtures. */
export const FIXTURE_REPO_OWNERS = Object.freeze(["your-org", "example", "other", "k2-fsa"]);

const ORCH = "server/orchestrator.mjs";
/** Body of a class method (`name(…) {` or `async name(…) {`), brace matched; "" when missing. */
const methodBody = (src, name) => {
  const m = new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`).exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
/** Body of a top-level function, also with a destructured parameter; "" when missing. */
const topFn = (src, name) => {
  const at = src.indexOf(`function ${name}(`);
  const close = at < 0 ? -1 : matchParen(src, src.indexOf("(", at));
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
  // v2.4.2 (M7 / M8): arming behind an unrelated turn burns no pass; a denied card never wedges the run in "waiting"
  if (!/const armed = \{ \.\.\.base, attemptsOnWave: 0 \};/.test(methodBody(orchCode, "startPlanRun"))) pr.push(`${ORCH}: startPlanRun() must arm behind a card / busy turn with attemptsOnWave: 0 (no wave pass dispatched yet)`);
  const advBody = methodBody(orchCode, "advancePlanRun");
  if (!/const firstPass = run\.attemptsOnWave === 0;/.test(advBody) || !/if \(firstPass\) patch = \{ attemptsOnWave: 1, zeroProgressPasses: 0 \}/.test(advBody)) pr.push(`${ORCH}: advancePlanRun() must start pass #1 cleanly after an unrelated turn (never burn attemptsOnWave)`);
  if (!/this\.reconcilePlanRunAfterDenial\(threadId, perm\.kind\)/.test(methodBody(orchCode, "respondPermission"))) pr.push(`${ORCH}: denying a permission card must reconcile the plan run (reconcilePlanRunAfterDenial)`);
  if (!/status: "stopped", reason/.test(methodBody(orchCode, "reconcilePlanRunAfterDenial"))) pr.push(`${ORCH}: reconcilePlanRunAfterDenial() must move the run out of "waiting" with an explicit reason`);
  out.push(verdict("workers:plan-run-gated", pr));
  // WRK-14 (v2.4): saved workflows run through submitMessage and schedule through the ONE scheduler.mjs engine
  const fnBody = (src, re) => { const m = re.exec(src); if (!m) return ""; const close = matchParen(src, src.indexOf("(", m.index)); return close < 0 ? "" : blockAfter(src, close); };
  const wfo = [];
  const WF = "server/workflows.mjs";
  const wfSrc = stripJsComments(ctx.text(WF) || "");
  const v2 = stripJsComments(ctx.text("server/v2_routes.mjs") || "");
  const sch = stripJsComments(ctx.text("server/scheduler.mjs") || "");
  const exec = fnBody(wfSrc, /export async function executeWorkflowRun\(/);
  if (!/store\.beginRun\(/.test(exec) || !/await submitMessage\(tid,/.test(exec)) wfo.push(`${WF}: executeWorkflowRun() must record the run (beginRun) and submit each step through submitMessage()`);
  if (/\bset(?:Interval|Timeout)\(/.test(wfSrc)) wfo.push(`${WF}: must own no timer (workflow schedules run from server/scheduler.mjs only)`);
  if (/\bdueWorkflows\(/.test(v2) || /\bdueWorkflows\(/.test(idx)) wfo.push("server/v2_routes.mjs / server/index.mjs: nothing may poll dueWorkflows() (that would be a second scheduler daemon)");
  if (!/runWorkflow = null/.test(sch) || !/await runWorkflow\(t\.workflowId,/.test(sch)) wfo.push("server/scheduler.mjs: tasks with workflowId must run through the injected runWorkflow hook");
  if (!/runWorkflow: \(workflowId, opts\) => v2\.runWorkflow\(workflowId, opts\)/.test(idx) || !/scheduler: \(\) => scheduler/.test(idx)) wfo.push("server/index.mjs: wire createScheduler({ runWorkflow }) and createV2Router({ scheduler, orchestrator })");
  if (!/\/run\$`\)\.exec\(p\)\) && m === "POST"/.test(v2) || !/wf\.m\.executeWorkflowRun\(/.test(v2)) wfo.push("server/v2_routes.mjs: POST /api/v2/workflows/:id/run must call executeWorkflowRun()");
  if (!/return s\.create\(\{ \.\.\.base, schedule, enabled: on \}\)/.test(fnBody(v2, /\bfunction linkSchedule\(/))) wfo.push("server/v2_routes.mjs: workflow schedules must be created as scheduler.mjs tasks (linkSchedule)");
  out.push(verdict("workers:workflows-one-engine", wfo));

  // WRK-15 (v2.4): /batch fans out only after the Batch Preview card's Run Batch (or in Turbo)
  const bat = [];
  if (!/this\.mode\(threadId\) === "turbo" \|\| \(options\.batchApproved === true && this\.mode\(threadId\) !== "readonly"\)/.test(orch)) bat.push(`${ORCH}: a /batch fans out only in Turbo or with options.batchApproved in a writable chat`);
  if (!/body\.batchApproved === true && \/\^\\s\*\\\/batch\\b\/i\.test\(/.test(idx)) bat.push("server/index.mjs: forward batchApproved only for text that starts with /batch");
  const appSrc = stripJsComments(ctx.text("web/app.js") || "");
  const si = appSrc.indexOf("async function sendInner(");
  const sendBody = si >= 0 ? appSrc.slice(si, appSrc.indexOf("\nasync function ", si + 10) > 0 ? appSrc.indexOf("\nasync function ", si + 10) : appSrc.length) : "";
  if (!/if \(isBatchCommand\(text\) && !batchOk[^)]*\) \{ await openBatchPreview\(text\); return; \}/.test(sendBody)) bat.push("web/app.js: sendInner() must show the Batch Preview card before any /batch is sent");
  if (!/\.\.\.\(batchOk \? \{ batchApproved: true \} : \{\}\)/.test(sendBody)) bat.push("web/app.js: only the approved (Run Batch) send may carry batchApproved");
  if (!/return ok\(res, \{ preview: true, executed: false,/.test(v2)) bat.push("server/v2_routes.mjs: POST /api/v2/batch/preview must only plan (executed: false)");
  out.push(verdict("workers:batch-preview-gated", bat));

  // WRK-16 (v2.4): one-click previews run only the worktree's validated allowlisted npm script
  const pv = [];
  const wp = stripJsComments(ctx.text("server/worktree_preview.mjs") || "");
  const det = fnBody(wp, /export function detectPreviewCommand\(/);
  if (!/PREVIEW_SCRIPT_NAMES/.test(det) || !/validatePreviewCommand\("npm", args\) === null/.test(det)) pv.push("server/worktree_preview.mjs: detectPreviewCommand() must only return allowlisted npm scripts that pass validatePreviewCommand()");
  if (!/export const PREVIEW_SCRIPT_NAMES = Object\.freeze\(\["dev", "start", "preview", "serve"\]\)/.test(wp)) pv.push("server/worktree_preview.mjs: PREVIEW_SCRIPT_NAMES must stay dev / start / preview / serve");
  const startRoute = v2.slice(v2.indexOf('p === "/api/v2/previews/start"'), v2.indexOf('p === "/api/v2/previews/stop"'));
  if (!/isUnc\(wt\)/.test(startRoute) || !/const cmdError = wp\.validatePreviewCommand\(cmd, args\);\s*if \(cmdError\) throw/.test(startRoute)) pv.push("server/v2_routes.mjs: /api/v2/previews/start must reject UNC paths and re-validate the final cmd / args");
  if (!/spawnImpl = spawnHidden\b/.test(wp)) pv.push("server/worktree_preview.mjs: previews must start through spawnHidden() by default");
  out.push(verdict("workers:preview-allowlisted", pv));

  // WRK-17 (v2.4.1): agy reads official stream-json stdin (no ~64 KB text cutoff / 48 KB cap) and threads keep warm
  // Queen sessions; buildQueenContext() trims static sections before ever dropping recent chat turns.
  const agy = [];
  const run = stripJsComments(ctx.text("server/runners.mjs") || "");
  const argsFn = fnBody(run, /export function buildAgyArgs\(/);
  if (!/"--input-format", "stream-json", "--output-format", "stream-json"/.test(argsFn) || /"--input-format", "text"/.test(run)) agy.push("server/runners.mjs: buildAgyArgs() must use --input-format stream-json (never text)");
  if (!/if \(readOnly && planMode === true\) a\.push\("--mode", "plan"\);/.test(argsFn) || !/planMode: provider\.agyPlanMode \}\)/.test(run)) agy.push("server/runners.mjs: a read-only agy run must pass --mode plan only when this agy.exe positively has it (unknown = the old arguments); a writable run never does");
  if (!/JSON\.stringify\(\{ event: "user", message: \{ role: "user", content: String\(prompt \?\? ""\) \} \}\) \+ "\\n"/.test(fnBody(run, /export function agyStdinLine\(/))) agy.push("server/runners.mjs: agyStdinLine() must write ONE NDJSON user event line");
  if (!/case "agy": args = buildAgyArgs\([^)]*\); stdinText = agyStdinLine\(text\);/.test(run)) agy.push("server/runners.mjs: the agy run must send its prompt as agyStdinLine(text)");
  const cm = stripJsComments(ctx.text("server/context_meter.mjs") || "");
  const cap = /CLI_PROMPT_MAX_BYTES = Object\.freeze\(\{\s*agy: (\d+) \* 1024,/.exec(cm);
  if (!cap || Number(cap[1]) < 180) agy.push("server/context_meter.mjs: CLI_PROMPT_MAX_BYTES.agy must be >= 180 KB (stream-json has no 64 KB cliff)");
  const warmFn = fnBody(orch, /export function preferWarmQueenTier\(/);
  if (!/lastQueenProviderId === providerId && Boolean\(sessionFor\(runner\)\)/.test(warmFn) || !/if \(warm\(fastProviderId, fastRunner\) \|\| !warm\(deepProviderId, deepRunner\)\) return tier;/.test(warmFn)) agy.push(`${ORCH}: preferWarmQueenTier() must keep a warm Deep Queen session unless the Fast Coordinator is warm`);
  if (!/tierInfo = preferWarmQueenTier\(tierInfo, \{/.test(methodBody(orch, "runQueenUnlocked"))) agy.push(`${ORCH}: runQueenUnlocked() must route fast turns through preferWarmQueenTier()`);
  const bqc = fnBody(orch, /export function buildQueenContext\(/);
  const trimAt = bqc.indexOf("const recentNeed = hist.slice(start)");
  if (trimAt < 0 || trimAt > bqc.indexOf("packHistory(hist,") || !/lines\.splice\(cut\.start, cut\.count, \.\.\.cut\.stub\)/.test(bqc) || !/rank: 1, stub: \["\(Thread index left out/.test(bqc)) agy.push(`${ORCH}: buildQueenContext() must trim threadIndex / skill summaries BEFORE packing (never drop recent turns first)`);
  out.push(verdict("workers:agy-stream-json-and-warm-session", agy));

  // WRK-18 (v2.5.3): test fixtures use only placeholder github.com/<owner>/ owners (no personal/private repo names)
  const fro = [];
  const ownerRe = /github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\//g;
  for (const { rel, text } of ctx.list({ under: "tests" })) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      ownerRe.lastIndex = 0;
      let m;
      while ((m = ownerRe.exec(lines[i])) !== null) {
        if (!FIXTURE_REPO_OWNERS.includes(m[1].toLowerCase())) {
          fro.push(`${rel}:${i + 1}: non-placeholder github.com owner in test fixture (use one of: ${FIXTURE_REPO_OWNERS.join(", ")})`);
        }
      }
    }
  }
  out.push(verdict("workers:fixture-repo-owners", fro));

  // WRK-19 (v2.5.4): customizable Deep Queen slot + native-CLI-first Queen & Coordinator fallback (never silently agy)
  const qfb = [];
  const modal = ctx.text("web/settings_modal.js") || "";
  if (!/data-queen-model/.test(modal) || !/data-queen-effort/.test(modal) || !/data-queen-reset/.test(modal)) {
    qfb.push("web/settings_modal.js: Settings › Routing must expose data-queen-model, data-queen-effort and data-queen-reset");
  }
  if (!/queenSlot:\s*manualProvider\s*\?\s*null\s*:\s*this\.queenSlot\(\)/.test(orchCode)) {
    qfb.push(`${ORCH}: runQueenUnlocked() must pass queenSlot: this.queenSlot() into pickForTask("queen")`);
  }
  try {
    const R = await mod(ctx, "server/router.mjs");
    if (!R.TASK_MODEL_SLOTS.includes("queen")) qfb.push("server/router.mjs: TASK_MODEL_SLOTS must include 'queen'");
    const baseProviders = {
      fable: { id: "fable", runner: "claude", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, prio: "burn", available: true },
      claude: { id: "claude", runner: "claude", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
      gclaude: { id: "gclaude", runner: "agy", tier: "flagship", quotaGroup: "agy-3p", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
      codex: { id: "codex", runner: "codex", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
    };
    // 1. Fable capped with gclaude #1 in drag order -> Queen fallback MUST pick native claude Opus 5.6, never toolless gclaude
    const stFableCap = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, fable: { ...baseProviders.fable, weeklyPct: 99 } } };
    const p1 = R.pickForTask("queen", stFableCap);
    if (!p1.ok || p1.providerId !== "claude" || p1.model !== "claude-opus-5-6") {
      qfb.push(`server/router.mjs: capped fable with gclaude #1 must fall back to native claude Opus 5.6 (got ${p1.providerId}/${p1.model})`);
    }
    // 2. Shared Claude 5h full -> MUST pick native codex Astra ahead of gclaude #1
    const st5h = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, fable: { ...baseProviders.fable, fiveHPct: 99 }, claude: { ...baseProviders.claude, fiveHPct: 99 } } };
    const p2 = R.pickForTask("queen", st5h, { queenSlot: R.DEFAULT_QUEEN_MODEL });
    if (!p2.ok || p2.providerId !== "codex") qfb.push(`server/router.mjs: shared Claude 5h cap must fall back to codex ahead of gclaude (got ${p2.providerId})`);
    // 3. Coordinator spillover with gclaude #1 and codex on SAVE while Fable is healthy -> MUST return ok:false (hand off to Deep Queen), never toolless gclaude
    const stCoord = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, claude: { ...baseProviders.claude, prio: "save" }, codex: { ...baseProviders.codex, prio: "save" } } };
    const p3 = R.pickCoordinator(stCoord, R.DEFAULT_COORDINATOR_MODEL);
    if (p3.ok) qfb.push(`server/router.mjs: pickCoordinator spillover must not silently pick toolless agy seat while native Queen is alive (got ${p3.providerId})`);
    // 4. Fable on SAVE with slot claude::claude-fable-5-2 -> MUST NOT run claude-fable-5-2 on providers.claude
    const stFableSave = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, fable: { ...baseProviders.fable, prio: "save" } } };
    const p4 = R.pickQueen(stFableSave, { providerId: "claude", model: "claude-fable-5-2", effort: "high" });
    if (!p4.ok || p4.providerId !== "claude" || /fable/i.test(p4.model || "")) {
      qfb.push(`server/router.mjs: blocked Fable slot must never run claude-fable-5-2 on claude seat (got ${p4.providerId}/${p4.model})`);
    }
    // 5. CLI < 2.1.340 (blockedModels contains claude-opus-5-6) -> must drop back to seat default ("") instead of forcing 5.6
    const stOldCli = { protocol: "normal", activeCount: 0, order: ["claude", "codex", "fable"], providers: { ...baseProviders, claude: { ...baseProviders.claude, model: "claude-opus-5-5", blockedModels: ["claude-opus-5-6"] } } };
    const p5 = R.pickQueen(stOldCli, R.DEFAULT_QUEEN_MODEL);
    if (!p5.ok || p5.providerId !== "claude" || p5.model !== "") {
      qfb.push(`server/router.mjs: blockedModels must prevent forcing claude-opus-5-6 on older Claude CLI (got ${p5.providerId}/${p5.model})`);
    }
    // 6. Google-only setup (zero native Queen seats alive) -> coordinator allows warned agy Medium spillover
    const stGOnly = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, claude: { ...baseProviders.claude, available: false }, codex: { ...baseProviders.codex, available: false }, fable: { ...baseProviders.fable, available: false } } };
    const p6 = R.pickCoordinator(stGOnly, R.DEFAULT_COORDINATOR_MODEL);
    if (!p6.ok || p6.providerId !== "gclaude" || !p6.warning) {
      qfb.push(`server/router.mjs: Google-only coordinator spillover must allow warned agy Medium fallback (got ok=${p6.ok} id=${p6.providerId})`);
    }
  } catch (e) { qfb.push(`server/router.mjs: WRK-19 self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:queen-slot-and-native-fallback", qfb));

  // WRK-21 (v2.6.2): a permission card of a turn that already runs only grants
  const grant = []; const code = stripJsComments(orch);
  if (!/const noResend = \(o\) => \(\{ text: "", options: retryOptions\(o\) \}\);/.test(code)) grant.push(`${ORCH}: noResend() must carry no text`);
  if (!/parsed\.permissionRequests\], willDispatch \? noResend\(options\) : \{ text: originalText,/.test(code)) grant.push(`${ORCH}: a turn that dispatches bees must offer its cards with noResend()`);
  if (!/ask\(r\.ok \? noResend\(\) : resend\)/.test(methodBody(code, "dispatchStudio"))) grant.push(`${ORCH}: a started Studio job must offer its cards with noResend()`);
  const fin = methodBody(code, "finish");
  if (!/const cardRetry = started \? noResend\(retry\?\.options\) : retry;/.test(fin) || /this\.offerPermissions\([^\n]*, retry\);/.test(fin)) grant.push(`${ORCH}: finish() must offer its cards with cardRetry (nothing is re-sent once a bee ran)`);
  if (!/if \(perm\.retry\?\.text\)/.test(methodBody(code, "respondPermission"))) grant.push(`${ORCH}: respondPermission() may only re-send a retry that has text`);
  // v2.7.0: an approved Request Review plan runs its request, so its cards and its queued retry must not send it again
  const decide = methodBody(code, "decideTurn"); const only = methodBody(code, "grantOnly");
  if (!/if \(r\.ok\) this\.grantOnly\(threadId, plan\);/.test(decide) || !/\n\s*this\.grantOnly\(threadId, plan\);\s*if \(!plan\.items\.length\)/.test(decide) || decide.indexOf("this.grantOnly(") < decide.indexOf('decision === "reject") return')) grant.push(`${ORCH}: decideTurn() must call grantOnly() for an approved plan and a started Studio job, never for a rejected plan or a job that did not start`);
  if (!/perm\.retry\?\.text !== text/.test(only) || !/retry: noResend\(perm\.retry\.options\)/.test(only) || !/q\.meta\?\.permissionRetry && q\.prompt === text/.test(only)) grant.push(`${ORCH}: grantOnly() must strip open cards and drop queued retries of exactly this request`);
  if (!/q\.options\?\.webSearch === true\)\) this\.webOnce\.add\(threadId\)/.test(only)) grant.push(`${ORCH}: grantOnly() must keep an "Allow once" for web search`);
  if (!/resendText: originalText/.test(code)) grant.push(`${ORCH}: a paused plan must remember the text its cards would send`);
  out.push(verdict("workers:permission-grant-only", grant));

  // WRK-22 (v2.6.2): the thinking indicator ends with the Queen's own run
  const idle = [];
  if (!/!this\.threadQueens\.get\(threadId\)\?\.size\) this\.emit\("orchestrator", \{ threadId, phase: "queen_idle" \}\)/.test(methodBody(code, "queenIdle"))) idle.push(`${ORCH}: queenIdle() must stay silent while a Queen / Direct run is live`);
  if (!/^\s*\{?\s*this\.queenIdle\(threadId\);/.test(methodBody(code, "runWorkers"))) idle.push(`${ORCH}: runWorkers() must start with queenIdle()`);
  if ((code.match(/\.finally\(\(\) => this\.queenIdle\(threadId\)\)/g) || []).length < 2) idle.push(`${ORCH}: failure reviews and the Studio review must end with queenIdle()`);
  if (!/if \(d\.phase === "done" \|\| d\.phase === "queen_idle"\) clearThinking\(d\.threadId\)/.test(app)) idle.push("web/app.js: queen_idle must clear the thinking indicator");
  if (!/const wasThinking = !d\.busy && S\.thinking\.has\(d\.threadId\);\s*if \(wasThinking\) clearThinking\(d\.threadId\);\s*setThreadBusy\(d\.threadId, d\.busy\);/.test(app)) idle.push("web/app.js: a thread that is no longer busy must not keep the thinking indicator");
  if (!/S\.busy\.delete\(tid\);/.test(topFn(app, "setThreadBusy")) || !/S\.thinking\.delete\(threadId\);/.test(topFn(app, "clearThinking"))) idle.push("web/app.js: the end of a turn must clear both the busy state and the thinking indicator");
  if (!/thinkSeen\.set\(threadId, \+\+busySeq\);/.test(topFn(app, "noteThinking")) || !/thinkSeen\.set\(threadId, \+\+busySeq\);/.test(topFn(app, "clearThinking")) || (app.match(/S\.thinking\.set\(/g) || []).length !== 1) idle.push("web/app.js: every change of the thinking indicator must be numbered (noteThinking / clearThinking)");
  if (/\bsetThinking\(/.test(app) && !/function setThinking\(/.test(app)) idle.push("web/app.js: setThinking() is used but not defined");
  if (!/Date\.now\(\) - lastEventAt >= ALIVE_EVENT_MS/.test(ctx.text("server/runners.mjs") || "")) idle.push("server/runners.mjs: event-less stream lines must send a throttled alive event");
  out.push(verdict("workers:queen-idle-clears-thinking", idle));

  // WRK-23 (v2.8.2): every prompt that can start a program carries the No pop-ups / headless-only rule
  const pop = []; const RULES = "server/headless_rules.mjs"; const STUDIO = "server/studio.mjs";
  const need = (ok, detail) => { if (!ok) pop.push(detail); };
  const studio = stripJsComments(ctx.text(STUDIO) || ""); const rules = stripJsComments(ctx.text(RULES) || "");
  const between = (src, from, to) => { const a = src.indexOf(from); const b = a < 0 ? -1 : src.indexOf(to, a); return b < 0 ? "" : src.slice(a, b); };
  const FULL = /\bNO_POPUP_RULES\b/;
  need(FULL.test(methodBody(code, "launchWorker")), `${ORCH}: launchWorker() must add NO_POPUP_RULES`);
  need(FULL.test(methodBody(code, "runSteered")) && /\bNO_POPUP_REMINDER\b/.test(methodBody(code, "runSteered")), `${ORCH}: runSteered() must keep the rule in fresh and resumed relaunches`);
  need(/if \(!resuming\) lines\.push\("", NO_POPUP_RULES\)/.test(methodBody(code, "directPrompt")), `${ORCH}: directPrompt() must add NO_POPUP_RULES to every fresh session`);
  need(between(code, "export const QUEEN_FORMAT = `", "`;\n").includes("${QUEEN_NO_POPUP_RULE}"), `${ORCH}: QUEEN_FORMAT must include QUEEN_NO_POPUP_RULE`);
  need(FULL.test(between(studio, "function workerPrompt(", "async function runTask(")), `${STUDIO}: workerPrompt() must add NO_POPUP_RULES`);
  need(FULL.test(between(studio, "function leadFrame(", "const leadPlan =")), `${STUDIO}: leadFrame() must add NO_POPUP_RULES`);
  need(/\bLEAD_NO_POPUP_RULE\b/.test(between(studio, "const leadPlan =", "const LEAD_REVIEW =")), `${STUDIO}: leadPlan() must add LEAD_NO_POPUP_RULE`);
  for (const start of ["prompt: [`Improve one measured result.", "prompt: [`You work in cycles"]) need(FULL.test(between(studio, start, "].filter(Boolean).join(")), `${STUDIO}: the bee prompt "${start.slice(10)}" must add NO_POPUP_RULES`);
  need(rules && !/\bimport\b|\brequire\s*\(/.test(rules), `${RULES}: must stay a text-only module`);
  // checked on the source, so an edited rule text is caught too
  const text = { bees: between(rules, "export const NO_POPUP_RULES", "export const NO_POPUP_REMINDER"), Queen: between(`${rules}\n//end`, "export const QUEEN_NO_POPUP_RULE", "//end") };
  for (const [who, t] of Object.entries(text)) {
    for (const word of ["Godot", "${HEADLESS}", "-NullRHI -unattended -nop4 -nosplash", "-batchmode -nographics -quit", "--background", "${HEADLESS}=new", "explicitly asks to launch, play or preview", "ask first", "cannot be verified headless or needs", "Is it okay to launch a headed window for this next test?", "only after approval"]) need(t.includes(word), `${RULES}: the rule for ${who} must keep "${word}"`);
    need(/Godot[^.;,]*\\`\$\{HEADLESS\}\\`/.test(t), `${RULES}: the rule for ${who} must pair Godot with the bare switch`); // "=new" is for browsers only
  }
  need(text.Queen.includes("ask first with USER_QUESTIONS"), `${RULES}: Queen must ask with USER_QUESTIONS`);
  need(between(rules, "export const NO_POPUP_REMINDER", "export const LEAD_NO_POPUP_RULE").includes("approved a headed window"), `${RULES}: the reminder must keep the approved-test exception`);
  need(between(rules, "export const LEAD_NO_POPUP_RULE", "export const QUEEN_NO_POPUP_RULE").includes("a Honey Climb / Ever-Buzz check command"), `${RULES}: Leads must write the switches into check commands too`);
  need(/const HEADLESS = `--\$\{\["head", "less"\]\.join\(""\)\}`;/.test(rules), `${RULES}: HEADLESS must stay the real switch`);
  out.push(verdict("workers:headless-no-popups", pop));

  // WRK-24 (v2.8.3): silence, passive-poll streak and hard ceiling; one idempotent kill; a hung run is retried once
  const wd = []; const RUN = "server/runners.mjs"; const STORE = "server/state_store.mjs"; const WATCH = "server/run_watch.mjs";
  const must = (ok, detail) => { if (!ok) wd.push(detail); };
  const runners = stripJsComments(ctx.text(RUN) || ""); const store = stripJsComments(ctx.text(STORE) || "");
  const safetyOf = (src) => between(src, "export const DEFAULT_SAFETY = Object.freeze({", "});").replace(/\s+/g, "");
  for (const [rel, src] of [[RUN, runners], [STORE, store]]) for (const k of ["workerMaxSec", "queenMaxSec"]) must(new RegExp(`\\b${k}:[1-9]\\d+`).test(safetyOf(src)), `${rel}: DEFAULT_SAFETY must have ${k}, on by default`);
  must(safetyOf(runners) === safetyOf(store), `${RUN} and ${STORE}: the two DEFAULT_SAFETY copies must be identical`);
  must(/RUN_CEILING_RANGES = Object\.freeze\(\{ workerMaxSec: \[/.test(store) && /Object\.entries\(RUN_CEILING_RANGES\)/.test(between(store, "export function normalizeSafety(", "\n}\n")), `${STORE}: normalizeSafety() must validate both run ceilings`);
  const spawnFn = between(runners, "export function spawnTracked(", "\nconst EFFORTS"); const localFn = between(runners, "export async function runLocal(", "\nconst ACCOUNT_ENV_NAMES"); const startFn = between(runners, "export function startRun(", "\nfunction redactArgs(");
  must(/\bmaxRunMs = 0\b/.test(spawnFn), `${RUN}: spawnTracked() must default to no run ceiling`);
  for (const kind of ["silence", "poll", "deadline"]) must(spawnFn.includes(`terminateRun("${kind}"`), `${RUN}: the ${kind} watchdog must end a run through terminateRun()`);
  must(/terminateRun = async \(stallKind, error\) => \{\s*if \(finished\(\)\) return false;\s*killing = true;/.test(spawnFn), `${RUN}: terminateRun() must claim the run before its first await`);
  must(/finished = \(\) => settled \|\| killing \|\| childExited \|\| Boolean\(resultTimer\) \|\| rec\.stopped;/.test(spawnFn), `${RUN}: a settled, ending, exited, answered or user-stopped run is no watchdog's business`);
  must(/await probe\(child\.pid\)[^]{0,80}if \(finished\(\)/.test(spawnFn), `${RUN}: the silence watchdog must check again after its activity probe`);
  must(/const gone = await killTree\(\);[^]*?fin\(null, null, [^\n]*, stallKind, gone\)/.test(spawnFn), `${RUN}: the process tree must be gone before the run settles, and an unconfirmed kill must be reported`);
  must(/once\("error", \(\) => \{ if \(!child\.pid\) r\(true\); \}\)/.test(between(runners, "export function treeKiller(", "\n}\n")) && /on\("error", \(e\) => \{ if \(!killing && !child\.pid\) fin\(/.test(spawnFn), `${RUN}: an error event of a started process is a failed kill, never its exit`);
  must(/markResult = \(\) => \{[^]{0,120}cancelWatchdogs\(\);/.test(spawnFn) && /childExited = true;\s*cancelWatchdogs\(\);/.test(spawnFn) && /r\.stopped = true;\s*r\.cancelWatchdogs\?\.\(\);/.test(runners), `${RUN}: a result, an exit and a Stop must cancel every watchdog`);
  must(/return \{[^}]*\bmarkResult, markPoll, markProgress \}/.test(spawnFn), `${RUN}: the handle must offer markPoll() and markProgress()`);
  for (const [name, fn] of [["spawnTracked", spawnFn], ["runLocal", localFn]]) must(/createAwakeClock\(\{ now, sleepGapMs: sleepGap\(tick\) \}\)/.test(fn) && /awake\.read\(\)/.test(fn) && !/setTimeout\([^;]*,\s*max(?:Run)?Ms\)/.test(fn), `${RUN}: ${name}() must count its ceiling in awake time`);
  must(/timedOut = true;\s*inner\.abort\(/.test(localFn), `${RUN}: runLocal() must abort its own request at the ceiling`);
  must((startFn.match(/\bstallTimeoutMs, (?:firstTokenGraceMs, )?maxRunMs, /g) || []).length === 2, `${RUN}: startRun() must pass maxRunMs to spawnTracked() and runLocal()`);
  must(/if \(signal === "poll"\) handle\?\.markPoll\?\.\(\); else if \(signal === "progress"\) handle\?\.markProgress\?\.\(\);/.test(startFn), `${RUN}: every line must be reported as poll or progress`);
  must(/signal = polls\.classify\(ev\);/.test(runners), `${RUN}: polls must be recognized on the raw event`);
  must(/const finish = [^]{0,600}\btimedOut, stallKind,/.test(startFn), `${RUN}: finish() must forward timedOut and stallKind`);
  must(/runCeilingMs\(role, safety, \{ heavy \}\)/.test(methodBody(code, "runProvider")) && /stallTimeoutMs, maxRunMs, \.\.\.\(role === "direct" \? \{ pollStallMs: 0 \} : \{\}\),/.test(methodBody(code, "runProvider")), `${ORCH}: runProvider() must pass the ceiling of its role, and no polling limit to a Direct chat`);
  const cls = between(code, "export function classifyWorkerFailure(", "\n}\n");
  must(cls.includes('return "timeout"') && cls.indexOf('return "timeout"') < cls.indexOf('return "quota"'), `${ORCH}: a hung run must be recognized before quota and other errors`);
  const rw = methodBody(code, "runWorkers");
  must(/failureKind === "timeout"\s*\? \{ \.\.\.item, task: [^\n]*hungRunFeedback\(res/.test(rw) && /if \(failureKind !== "timeout" && \(postRetryKind === "quota" \|\| postRetryKind === "stall" \|\| postRetryKind === "spawn_error"\) && canAutoRecover\(\)\)/.test(rw), `${ORCH}: a hung run gets one corrective retry on the same provider and never a failover`);
  must(/if \(r\.stalled \|\| r\.timedOut\) return \{ ok: false,[^]*?parseLeadReply\(r\.text\)/.test(between(studio, "async function lead(", "function arbitrateShared(")), `${STUDIO}: a stalled or timed-out Lead must fail before its text is read`);
  must(/STUDIO_TIMEOUT_ATTEMPTS = 2;/.test(studio) && /if \(r\.timedOut\) maxAttempts = STUDIO_TIMEOUT_ATTEMPTS;/.test(studio) && /n <= maxAttempts;/.test(studio), `${STUDIO}: a task that hung may be tried twice at most`);
  for (const word of ["cap every loop with a max-iteration or elapsed-time counter that exits non-zero", "--quit-after <frames>"]) must(text.bees.includes(word), `${RULES}: bees must be told "${word}"`);
  const watch = stripJsComments(ctx.text(WATCH) || "");
  must(/if \(role === "direct"\) return 0;/.test(watch), `${WATCH}: Direct chat must have no run ceiling`);
  must(/if \(ev\.type === "stream_event"\) return null;/.test(watch), `${WATCH}: Claude's streaming deltas must never count as polls`);
  must(/\bmanage_task\b/.test(watch) && /if \(d > 0 && d <= sleepGapMs\) awake \+= d;/.test(watch), `${WATCH}: must know agy's manage_task polls and never count sleep as run time`);
  out.push(verdict("workers:run-watchdogs", wd));

  // WRK-27 (v2.10.3): question boxes wait in line, typing is safe, answers arrive in order
  const qs = []; const ask = (ok, detail) => { if (!ok) qs.push(detail); };
  const ui = stripJsComments(ctx.text("web/app.js") || ""); const uiFn = (name) => between(ui, `function ${name}(`, "\n}\n");
  const dockFn = uiFn("renderChoiceDockFor");
  ask(/dockEl\._choiceSig === sig && dockEl\.firstElementChild && \(!force \|\| focused\)/.test(dockFn) && /syncChoiceQueueBadgeInPlace\(dockEl, queued\);\s*return;/.test(dockFn), "web/app.js: an unchanged question box with the focus inside must never be rebuilt");
  ask(/const focusedOther = sameCard && /.test(dockFn), "web/app.js: the cursor may only return to the same card");
  ask(/msg: pending\[0\]/.test(uiFn("activeChoiceForThread")) && /choiceAnswerChangeable\(msgs, reopen\.messageId\)/.test(uiFn("activeChoiceForThread")), "web/app.js: the oldest open card is shown, after an answer the user is changing");
  ask((uiFn("bindChoiceDock").match(/shownChoice\(dockEl, tid\)/g) || []).length === 3, "web/app.js: input, click and keys in the question box must go through shownChoice()");
  ask(/keepSettledChoices\(st\.messages, busySince\);\s*S\.st = st;/.test(ui) && /if \(q && isOldChoice\(d\.threadId, d\.id, q\)\) return;/.test(ui), "web/app.js: a late snapshot or event must not bring an answered card back");
  const keep = uiFn("keepSettledChoices");
  ask(/choiceRevision\(m\.meta\.questions\) < choiceRevision\(questions\)\) m\.meta = /.test(keep) && /since > at && !S\.threadLoads\?\.has\(threadId\)\) settledChoices\.delete\(id\)/.test(keep) && /choiceRevision\(questions\) < Math\.max\(choiceRevision\(shown\), /.test(uiFn("isOldChoice")) && !/status === "pending"/.test(uiFn("settleChoice")), "web/app.js: a changed answer must win over every older state of its card, and confirmed cards must be forgotten");
  const respond = methodBody(code, "respondQuestions");
  ask(/const resolvedAt = Math\.max\(Date\.now\(\), \(Number\(card\.resolvedAt\) \|\| 0\) \+ 1\);/.test(respond) && (respond.match(/ok: true, status: "\w+",(?: replyText,)? resolvedAt,/g) || []).length === 4, `${ORCH}: every settled card must return a rising resolvedAt`);
  ask(/findIndex\(\(q\) => !q\.bypassHold\)/.test(methodBody(code, "queueBehindCardReplies")) && /this\.queueBehindCardReplies\(threadId, \{ \.\.\.item, bypassHold: true \}\)/.test(methodBody(code, "queueCardReply")) && !/\.unshift\(/.test(respond + methodBody(code, "respondPermission") + methodBody(code, "resumeAfterUpdate")), `${ORCH}: answers must keep the order of the clicks (queueCardReply)`);
  ask(/!overrideCards && !list\[0\]\?\.bypassHold && \(this\.hasPendingQuestions/.test(methodBody(code, "drainQueue")), `${ORCH}: another open card must never hold back an answer`);
  ask(/this\.openQuestions\(threadId\), \.\.\.this\.unreadAnsweredQuestions\(threadId\)\]\.map\(questionKey\)/.test(methodBody(code, "offerQuestions")) && /return !asked\.has\(key\) && Boolean\(asked\.add\(key\)\);/.test(methodBody(code, "offerQuestions")), `${ORCH}: a question that is already open must not be added again`);
  ask((code.match(/openQuestions: this\.openQuestions\(threadId\)/g) || []).length === 3 && (code.match(/if \(openCards\) lines\.push\(openCards\);/g) || []).length === 2, `${ORCH}: every Queen prompt must name the open question cards`);
  out.push(verdict("workers:question-queue", qs));
  return out;
}
