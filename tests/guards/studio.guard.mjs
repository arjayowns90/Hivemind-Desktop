// Mechanism: Hive Studio — off means untouched, three tiers, verbatim directives, one writer per folder, any number of
// departments, hidden Lead threads, safe file restore, Lead routing and the stop order (docs/DESIGN_RULES.md
// HST-01..HST-11, HST-13). Structure and pure self-tests only: anything with files, git or processes lives in tests/v260_*.
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, findCalls, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "studio",
  mechanism: "Hive Studio",
  rules: ["studio:off-is-identical", "studio:depth-cap", "studio:directive-verbatim", "studio:one-writer-admission", "studio:no-dept-cap", "studio:hidden-threads-and-slim-state", "studio:safe-checkpointed-restore", "studio:lead-routing-and-stop-registry", "studio:parallel-tasks-stay-safe", "studio:quota-failover-and-launch-limit", "studio:specialty-is-a-preference", "studio:rest-cards-hide-while-busy"],
};

const ORCH = "server/orchestrator.mjs"; const STUDIO = "server/studio.mjs"; const INDEX = "server/index.mjs"; const SNAP = "server/scoped_snapshots.mjs"; const ROUTER = "server/router.mjs"; const STATE = "server/state_store.mjs";
const STUDIO_MARKERS = ["DEPT_DISPATCH", "DEPT_REPORT", "DEPT_PROPOSE_CLIMB", "SHARED_FILE_REQUEST"];

/** Body of a function or method whose head matches `re` (up to its opening parenthesis), brace matched; "" when missing. */
const bodyOf = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
const method = (src, name) => bodyOf(src, new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`));
const fn = (src, name) => bodyOf(src, new RegExp(`\\n\\s*(?:export\\s+)?(?:async\\s+)?function ${name}\\(`));
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
/** a appears, and before the first b after it. */
const before = (src, a, b) => { const i = src.search(a); const j = src.search(b); return i >= 0 && j >= 0 && i < j; };

export async function run(ctx) {
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const orch = src(ORCH); const studio = src(STUDIO); const index = src(INDEX); const snap = src(SNAP); const router = src(ROUTER); const state = src(STATE);
  const out = [];
  /** One check: `problems` collects findings; a crashing self-test is a finding, never a pass. */
  const check = async (rule, body) => {
    const problems = [];
    try { await body((ok, message) => { if (!ok) problems.push(message); }); } catch (e) { problems.push(`self-test failed: ${e?.message || e}`); }
    out.push(verdict(rule, problems));
  };

  // HST-01
  await check("studio:off-is-identical", async (need) => {
    need(/export const studioOn = \(project\) => project\?\.studio\?\.enabled === true;/.test(studio), `${STUDIO}: studioOn() must be exactly project?.studio?.enabled === true`);
    const block = fn(studio, "queenBlock");
    need(/^\{\s*if \(!studioOn\(project\)/.test(block), `${STUDIO}: queenBlock() must return "" first when Studio is off`);
    const calls = findCalls(orch, /this\.studioTurn\(/);
    need(calls.length > 0, `${ORCH}: studioTurn() is never used`);
    for (const c of calls) need(/studioOn\(project\)/.test(orch.split("\n")[c.line - 1]), `${ORCH}:${c.line}: studioTurn() must be gated by studioOn(project)`);
    need(/studioTurn \? parseQueenDispatch\(/.test(orch), `${ORCH}: DEPT_DISPATCH may only be read when Studio is on`);
    need(/const hs = studio && studio\.enabled === true \? studio : null;/.test(src("web/bees_panel.js")), "web/bees_panel.js: beesHtml() must gate every Studio part on studio.enabled === true");
    const { beesHtml } = await mod(ctx, "web/bees_panel.js");
    const workers = [{ id: "q", role: "queen", status: "working", startedAt: 1000, task: "Plan" }, { id: "w", name: "fix", providerId: "codex", status: "working", startedAt: 2000, deptId: "d1" }, { id: "x", providerId: "claude", status: "done", startedAt: 1000, endedAt: 3000 }];
    const departments = [{ id: "d1", name: "UI", status: "working", owns: [] }]; const html = (o) => beesHtml(workers, { now: 9000, ...o });
    for (const [name, value] of [["null", null], ["off", { enabled: false, departments }], ["unset", { departments }]]) need(html({ studio: value }) === html({}), `web/bees_panel.js: beesHtml() differs from the plain panel when Studio is ${name}`);
    need(html({ studio: { enabled: true, departments } }).includes('data-sec="departments"'), "web/bees_panel.js: beesHtml() must show departments when Studio is on");
  });

  // HST-02
  await check("studio:depth-cap", async (need) => {
    need(/export const STUDIO_MAX_TIER = 3;/.test(studio), `${STUDIO}: STUDIO_MAX_TIER must be 3 (Queen, Lead, worker)`);
    const enqueue = fn(studio, "enqueueTask");
    need(before(enqueue, /if \(tier > STUDIO_MAX_TIER\) throw/, /\.addTask\(/), `${STUDIO}: enqueueTask() must refuse tier > STUDIO_MAX_TIER before addTask()`);
    need((studio.match(/\.addTask\(/g) || []).length === 1, `${STUDIO}: enqueueTask() must be the only caller of addTask()`);
    need(/noSubagents: true/.test(method(orch, "studioRunOptions")) && /noSubagents: true/.test(method(orch, "runJobSeat")), `${ORCH}: Studio workers and seats must run with noSubagents: true`);
    for (const [rel, name] of [["server/wave_planner.mjs", "neutralizeControlMarkers"], ["server/handoff_notes.mjs", "neutralizeHandoffMarkers"]]) {
      const text = ctx.text(rel) || ""; const neutralize = (await mod(ctx, rel))[name];
      for (const marker of STUDIO_MARKERS) {
        need(new RegExp(`\\|${marker}[|)]`).test(text), `${rel}: the marker list must contain ${marker}`);
        need(!new RegExp(`^${marker}:`, "m").test(neutralize(`note\n${marker}:\n{}`)), `${rel}: ${name}() leaves ${marker} active`);
      }
    }
  });

  // HST-03
  await check("studio:directive-verbatim", async (need) => {
    need(/sha256\(body\) !== directive\.sha256/.test(fn(studio, "verifyDirective")), `${STUDIO}: verifyDirective() must compare the SHA-256 of the text found in the prompt`);
    for (const [name, launch] of [["launchWorker", /this\.runProvider\(/], ["runSteered", /this\.runProvider\(/], ["runLead", /this\.runJobSeat\(/]]) {
      const body = method(orch, name);
      need(before(body, /verifyDirective\(prompt, /, launch) && /this\.directiveRefusal\(/.test(body), `${ORCH}: ${name}() must check verifyDirective(prompt, …) and refuse before it launches`);
    }
    const { directiveBlock, verifyDirective } = await mod(ctx, STUDIO);
    const text = "Make the menu blue.\nKeep \"every\" word — exactly."; const d = { id: "dir_1", text, sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex") };
    const prompt = `Brief\n${directiveBlock(d)}\nEnd`;
    need(verifyDirective(prompt, d).ok === true, `${STUDIO}: an untouched directive must pass`);
    for (const bad of [prompt.replace("blue", "red"), prompt.replace("\"every\"", "each"), prompt.slice(0, prompt.indexOf("Keep")), "no directive"]) need(verifyDirective(bad, d).ok === false, `${STUDIO}: a changed or clipped directive must be refused`);
  });

  // HST-04
  await check("studio:one-writer-admission", async (need) => {
    need(/useGitWorktrees !== false && !isInPlace\(project\)/.test(method(orch, "worktreesAllowed")), `${ORCH}: worktreesAllowed() must combine the safety switch with !isInPlace(project)`);
    need((orch.match(/\.useGitWorktrees\s*[!=]==/g) || []).length === 1, `${ORCH}: only worktreesAllowed() may read useGitWorktrees`);
    need(/const on = this\.worktreesAllowed\(project\);/.test(method(orch, "isolationPlan")), `${ORCH}: isolationPlan() must ask worktreesAllowed()`);
    const rw = method(orch, "runWorkers");
    need(/const wtEnabled = this\.worktreesAllowed\(project\);/.test(rw) && /const wtAllowed = this\.worktreesAllowed\(project\);/.test(rw) && /const wantsWt = writes && wtAllowed && /.test(rw), `${ORCH}: runWorkers() must gate both planning and each worktree on worktreesAllowed()`);
    for (const m of orch.matchAll(/const multiWtPause = [^\n]*|if \(!reuseWt && uniqueUnmergedWts[^\n]*/g)) need(/this\.worktreesAllowed\(project\)/.test(m[0]), `${ORCH}: a rework path ignores worktreesAllowed(): ${m[0].slice(0, 70)}`);
    const undo = bodyOf(index, /async function revertCheckpoint\(/);
    need(before(undo, /hive\.studio\.isInPlace\(store\.getProject\(id\)\)\)\) throw httpErr\([^\n]*, 409\)/, /repoRoot\(/), `${INDEX}: revertCheckpoint() must answer 409 for a Checkpointed project before it touches git`);
  });

  // HST-05
  await check("studio:no-dept-cap", async (need) => {
    const files = [...ctx.list({ under: "server", ext: [".mjs"] }), ...ctx.list({ under: "web", ext: [".js"] })].map((f) => (typeof f === "string" ? f : f.rel)).filter((f) => /^(?:server|web)\/studio[^/]*$/.test(f));
    need(files.length >= 7, `expected the Studio modules, found ${files.length}`);
    const caps = [
      [/\b(?:MAX|LIMIT)_(?:STUDIO_)?DEP(?:T|ARTMENT)S?\b|\bSTUDIO_MAX_DEP(?:T|ARTMENT)S\b|\bmaxDep(?:t|artment)s\b/, "a department count limit"],
      [/\b(?:depts|departments|listDepartments\([^)]*\))\.length\s*>=?\s*(?!0\b)[\dA-Z]/, "a comparison of the department count with a limit"],
      [/\b(?:depts|departments|listDepartments\([^)]*\))\.slice\(\s*0\s*,/, "a shortened department list"],
      [/switch\s*\(\s*(?:\w+\.)?(?:deptId|dept\.(?:id|name|key))\s*\)/, "a switch over department ids"],
      [/\bdeptId\s*[!=]==?\s*["'`][^"'`]/, "a hardcoded department id"],
    ];
    for (const rel of files) {
      const lines = src(rel).split("\n");
      lines.forEach((l, i) => { for (const [re, what] of caps) if (re.test(l) && !/SOFT_HINT_ABOVE|DEPT_SEARCH_MIN/.test(l)) need(false, `${rel}:${i + 1}: ${what} (any number of departments must work)`); });
    }
  });

  // HST-06
  await check("studio:hidden-threads-and-slim-state", async (need) => {
    need(/export const isUserVisibleThread = \(t\) => Boolean\(t\) && t\.kind !== "dept";/.test(state), `${STATE}: isUserVisibleThread() must hide kind "dept"`);
    need(/filter\(isUserVisibleThread\)/.test(fn(state, "searchMessages")), `${STATE}: searchMessages() must skip department threads`);
    need(/threads: this\.state\.threads\.filter\(isUserVisibleThread\)/.test(method(state, "snapshot")), `${STATE}: snapshot() must leave department threads out`);
    need(/data\?\.kind === "dept"\) return/.test(method(state, "emit")), `${STATE}: emit() must not broadcast department threads`);
    need((src("server/v2_routes.mjs").match(/isUserVisibleThread\(t\)/g) || []).length >= 2, "server/v2_routes.mjs: question and permission cards must use isUserVisibleThread()");
    const store = src("server/studio_store.mjs"); const slim = fn(store, "getStudioSummary");
    need(slim && !/SELECT \*|m\.text|\bbrief|result_json|listActiveMemory|listMemory/.test(slim), "server/studio_store.mjs: getStudioSummary() may only return names, counts and statuses");
    const sum = fn(studio, "summary");
    need(sum && !/listActiveMemory|listMemory|\bmemory:/.test(sum), `${STUDIO}: summary() must never hold memory text`);
    const { isUserVisibleThread } = await mod(ctx, STATE);
    need(isUserVisibleThread({ id: "a" }) && !isUserVisibleThread({ id: "b", kind: "dept" }) && !isUserVisibleThread(null), `${STATE}: isUserVisibleThread() self-test failed`);
  });

  // HST-07
  await check("studio:safe-checkpointed-restore", async (need) => {
    need(!/child_process|subprocess|checkpoints\.mjs|\bgit\(|execHidden|spawn/.test(snap), `${SNAP}: must not start a process or import a git helper`);
    need(!/["'`](?:checkout|reset|clean|stash)["'`]/.test(snap), `${SNAP}: destructive git commands are banned here`);
    need(/const lstatOrNull = \(p\) => \{ try \{ return fs\.lstatSync\(p\)/.test(snap) && /isSymbolicLink\(\)/.test(fn(snap, "parentsAreReal")), `${SNAP}: links must be detected with lstat`);
    const pick = fn(snap, "restoreSelectedFiles");
    need(before(pick, /if \(!selected\.length\) return \{ ok: true, status: "nothing_selected"/, /restoreContext\(/), `${SNAP}: restoreSelectedFiles() must return before any work when nothing is selected`);
    const prepare = fn(snap, "prepareFile"); const commit = fn(snap, "commitFile");
    need(before(prepare, /safeRelFile\(rawRel\)/, /copyFile\(/) && /parentsAreReal\(/.test(prepare), `${SNAP}: prepareFile() must reject unsafe paths and links first`);
    need(/copyFile\(target, rejectedPath\)/.test(prepare) && /copied !== expected/.test(prepare) && !/renameSync|unlinkSync/.test(prepare), `${SNAP}: prepareFile() must keep a verified copy of the current version and replace nothing`);
    need(before(commit, /live !== expected/, /renameSync\(temp, target\)/), `${SNAP}: commitFile() must re-check the reviewed hash right before it replaces the file`);
    const prune = fn(snap, "pruneClosedSnapshots");
    need(before(prune, /updateSnapshotStatus\(row\.id, "pruned"\)/, /await remove\(/) && /closedAt\(row, studioStore, getWorker\)/.test(prune) && !/rejected/.test(prune), `${SNAP}: pruneClosedSnapshots() must close the row first, ask closedAt() and never touch rejected/`);
    const jobs = /const PRUNABLE_JOB = Object\.freeze\(\[([^\]]*)\]\)/.exec(snap)?.[1] || "";
    need(jobs === '"merged", "kept", "cancelled", "orphaned"', `${SNAP}: only merged, kept, cancelled and orphaned jobs may lose their file copies`);
    need(/ENDED_WORKER\.includes\(/.test(snap) && /getWorker/.test(fn(snap, "closedAt")), `${SNAP}: closedAt() must ask whether an ordinary bee has ended before its copies may go`);
    need(/claimProjectWrite(?:\?\.)?\(/.test(fn(studio, "snapshotRestore")), `${STUDIO}: snapshotRestore() must hold the project's write claim`);
    need(/data-snap-review=/.test(src("web/bees_panel.js")) && /Review changed files/.test(index), "a Checkpointed bee must offer the Review changed files button that the Undo message names");
    const { safeRelFile, restoreSelectedFiles } = await mod(ctx, SNAP);
    for (const bad of ["a.txt:stream", "../a", "a/../../b", "C:/x", "/etc/x", "\\\\srv\\x", "a\u0000b", ""]) need(safeRelFile(bad) === null, `${SNAP}: safeRelFile() accepted ${JSON.stringify(bad)}`);
    need(safeRelFile("src\\a.txt") === "src/a.txt", `${SNAP}: safeRelFile() must accept a normal path`);
    const none = await restoreSelectedFiles({ dataDir: "", snapshotId: "none", selectedPaths: [] });
    need(none.status === "nothing_selected" && none.restored.length === 0, `${SNAP}: an empty selection must write nothing`);
  });

  // HST-08
  await check("studio:lead-routing-and-stop-registry", async (need) => {
    need(/export const LEAD_POOL_5H_CAP = 85;/.test(router), `${ROUTER}: LEAD_POOL_5H_CAP must be 85`);
    need(/!isToollessQueenRunner\(p\)/.test(fn(router, "pickLead")), `${ROUTER}: pickLead() must leave tool-less seats out of the automatic pick`);
    const { pickLead } = await mod(ctx, ROUTER);
    const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: "m", effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review"], prio: "normal", available: true, enabled: true, fiveHPct: 5, weeklyPct: 5, ...o });
    const lead = (list) => pickLead({ providers: Object.fromEntries(list.map((p) => [p.id, p])), order: list.map((p) => p.id), protocol: "normal" }, { queenProviderId: "claude" });
    need(lead([seat("claude"), seat("codex")]).providerId === "codex", `${ROUTER}: pickLead() must prefer another quota pool than the Queen's`);
    need(lead([seat("claude"), seat("codex", { prio: "save" })]).providerId === "claude", `${ROUTER}: pickLead() must respect SAVE`);
    need(lead([seat("claude"), seat("codex", { fiveHPct: 85 })]).providerId === "claude", `${ROUTER}: pickLead() must apply the 85 % cap to every pool`);
    const agy = lead([seat("claude", { prio: "save" }), seat("gemini", { cli: "agy", runner: "agy", quotaGroup: "agy-gemini" })]);
    need(agy.ok === false && agy.providerId !== "gemini", `${ROUTER}: pickLead() must never fall back to agy silently`);

    const seatRun = method(orch, "runJobSeat");
    need(/wind_down/.test(seatRun) && /role !== "council"/.test(seatRun) && /held: true/.test(seatRun), `${ORCH}: runJobSeat() must refuse new seats under WIND DOWN (held: true), except for a running council`);

    // stop order: jobs are marked stopped / parked before anything is killed, so nothing relaunches
    const kills = (rel, text, re, wanted) => {
      let n = 0;
      for (const m of text.matchAll(re)) { n++; const head = text.slice(Math.max(0, m.index - 600), m.index); need(/jobRegistry\??\.stopAll(?:\?\.)?\(/.test(head), `${rel}:${text.slice(0, m.index).split("\n").length}: jobRegistry.stopAll() must run before killAll()`); }
      need(n >= wanted, `${rel}: expected at least ${wanted} killAll() call(s), found ${n}`);
    };
    kills(INDEX, index, /\b(?:runners|realRunners)\.killAll\(/g, 3);
    kills(ORCH, orch, /this\.runners\??\.killAll\?\.\(/g, 2);
    need(/stopAll\?\.\("update_hold"\)/.test(method(orch, "setUpdateHold")), `${ORCH}: setUpdateHold() must park the jobs`);
    need((index.match(/jobRegistry\.stopAll\("shutdown"\)/g) || []).length >= 3, `${INDEX}: /api/shutdown, close() and the signal handler must each park the jobs`);
    need(/STOP_ALL_STATUS = Object\.freeze\(\{ end_now: "stopped", update_hold: "parked", shutdown: "parked" \}\)/.test(src("server/cycle_engine.mjs")), "server/cycle_engine.mjs: END NOW stops; an update and a shutdown park");
  });

  // HST-09
  await check("studio:parallel-tasks-stay-safe", async (need) => {
    need(/const parallelJob = \(ctx\) => ctx\.isolated && fullTilt\(\);/.test(studio), `${STUDIO}: only an Isolated job in Full Tilt may overlap its writers`);
    const tasks = fn(studio, "runTasks"); const one = fn(studio, "runTask");
    need(/const cap = parallelJob\(ctx\) \? Math\.max\(1, orch\(\)\.maxWorkers\(\)\) : 1;/.test(tasks), `${STUDIO}: runTasks() must run one task at a time outside parallelJob() and stay within maxWorkers()`);
    need(/if \(!running\.size\) return /.test(tasks) && (tasks.match(/\breturn \{ results/g) || []).length === 1, `${STUDIO}: runTasks() may only return once none of its tasks runs`);
    need(/lockIf\(!parallelJob\(ctx\), `dept:/.test(one) && /lockIf\(grants\.length > 0, `shared:/.test(one) && /lockIf\(!ctx\.isolated && !readOnly, `write:/.test(one), `${STUDIO}: runTask() must keep the department, shared-file and in-place writer locks`);
    for (const m of studio.matchAll(/worktrees\.integrate\(|commitSnapshot\([^\n]*ctx\.integration\.ownerId[^\n]*"Studio integration"\)\)/g)) need(/lockFor\(`merge:\$\{ctx\.id\}`\)\(\(\) => $/.test(studio.slice(Math.max(0, m.index - 60), m.index).replace(/worktrees\.$/, "")), `${STUDIO}: the job's branch may only be changed inside lockFor("merge:" + job)`);
    const { taskWaits } = await mod(ctx, STUDIO); const t = (id, o = {}) => ({ id, name: id, needs: [], files: [], ...o });
    const w = taskWaits([t("a", { files: ["src/ui"] }), t("b", { files: ["src/ui/x.js"] }), t("c", { needs: ["a"] }), t("d", { needs: ["nobody"] }), t("e")]);
    const x = taskWaits([t("use", { needs: ["make"], files: ["w.js"] }), t("make", { files: ["./*.js"] }), t("p", { needs: ["q"] }), t("q", { needs: ["p"] })]);
    need(x[0].needs.join() === "make" && !x[1].after.includes("use") && x[1].after.length === 0 && !x[2].needs.length && x[3].needs.join() === "p", `${STUDIO}: \`needs\` must win over list order, and taskWaits() must never leave a circle`);
    need(/if \(reaches\(j, i\)\) return false;/.test(fn(studio, "waitGraph")), `${STUDIO}: waitGraph() must leave out whatever would close a circle`);
    need((studio.match(/waitGraph\(/g) || []).length >= 3 && /const \{ on, circular \} = waitGraph\(/.test(fn(studio, "runDepartments")) && !/open\[0\]/.test(tasks), `${STUDIO}: tasks and departments must both be ordered by waitGraph(), without a fallback that skips a need`);
    need(/let snapshotId = null;/.test(one) && before(one, /let snapshotId = null;/, /for \(let n = 1;/) && /if \(!ctx\.isolated && !readOnly && !snapshotId\)/.test(one) && before(one, /snapshotId && !r\.ok \? await checkLeftovers\(/, /ran out of quota/), `${STUDIO}: runTask() must keep one snapshot per task and check what an unfinished bee left behind before the next one starts`);
    need(w[1].after.join() === "a" && w[2].needs.join() === "a" && w[3].after.join() === "a,b,c" && !w[4].after.length && !w[4].needs.length, `${STUDIO}: taskWaits() self-test failed`);
  });

  // HST-10
  await check("studio:quota-failover-and-launch-limit", async (need) => {
    const { pickLead } = await mod(ctx, ROUTER); const { classifyWorkerFailure } = await mod(ctx, ORCH); const E = await mod(ctx, "server/cycle_engine.mjs");
    need(classifyWorkerFailure({ ok: false, error: "code = resource_exhausted" }) === "quota", `${ORCH}: RESOURCE_EXHAUSTED must count as quota`);
    const seat = (id) => ({ id, label: id, cli: id, runner: id, model: "m", effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review"], prio: "normal", available: true, enabled: true });
    const st = { providers: { a: seat("a"), b: seat("b") }, order: ["a", "b"], protocol: "full_tilt" };
    need(pickLead(st, { exclude: ["a"], dept: { modelPin: { providerId: "a" } } }).providerId === "b" && pickLead(st, { exclude: ["a", "b"] }).ok === false, `${ROUTER}: pickLead() must never return an excluded seat`);
    need(/const quotaOut = item\.studio \?/.test(method(orch, "runWorkers")) && /exclude: quotaOut/.test(method(orch, "runWorkers")), `${ORCH}: runWorkers() must leave out seats without quota for Studio bees`);
    need(/ctx\.quotaRefunds >= STUDIO_MAX_QUOTA_REFUNDS/.test(fn(studio, "refundQuota")) && (studio.match(/reservation\.refund\(\)/g) || []).length === 1, `${STUDIO}: refundQuota() must be the only refund and must be bounded`);
    need(E.studioLaunchLimit(1) === 24 && E.studioLaunchLimit(9) === 144 && E.studioLaunchLimit(500, 9999) === 240, "server/cycle_engine.mjs: studioLaunchLimit() must stay between 24 and 240");
    need(E.studioMinuteLimit(1) === 120 && E.studioMinuteLimit(9) === 270 && E.studioMinuteLimit(500, 9999) === 720 && E.CYCLE_CEILINGS.CLIMB_MAX_MINUTES === 120, "server/cycle_engine.mjs: a Studio job runs 30 minutes per department (120 to 720), a climb at most 120");
    need(/if \(j\.kind !== "studio"\) fail\(/.test(fn(src("server/cycle_engine.mjs"), "raiseMinutes")), "server/cycle_engine.mjs: raiseMinutes() must refuse Honey Climb and Ever-Buzz");
    const reg = E.createJobRegistry({ stopRun: async () => ({ confirmed: true }) }); const refused = (f) => { try { f(); return false; } catch { return true; } };
    reg.restore([{ id: "s", kind: "studio", startedAt: Date.now(), maxMinutes: 120, status: "parked" }, { id: "c", kind: "honey_climb", startedAt: Date.now(), maxMinutes: 60, status: "parked" }]);
    need(reg.raiseMinutes("s", 270).maxMinutes === 270 && reg.raiseMinutes("s", 60).maxMinutes === 270 && refused(() => reg.raiseMinutes("c", 120)) && refused(() => reg.register({ kind: "honey_climb", maxMinutes: 121 })), "server/cycle_engine.mjs: raiseMinutes() may only lengthen a Studio job");
    const launch = method(orch, "runProvider");
    need(before(launch, /\n\s+restIfEmpty\(res\);/, /\} finally \{\s*this\.runIdOf\.delete\(workerId\)/) && /if \(noteQuota && classifyWorkerFailure\(res\) === "quota"\) this\.noteQuotaExhausted\(/.test(launch) && /noteQuota: true/.test(method(orch, "studioRunOptions")) && /noteQuota: skipQuotaOut/.test(method(orch, "runJobSeat")), `${ORCH}: runProvider() must rest an empty seat before it wakes the waiting bees`);
    need(classifyWorkerFailure({ ok: false, stalled: true, error: "stalled: no output", text: "429 rate limit" }) === "stall" && classifyWorkerFailure({ ok: false, error: "build failed", text: "429 rate limit" }) === "error", `${ORCH}: a bee that writes about rate limits must never rest a quota pool`);
    need(!/ctx\.park \|\|= (?!why;|"WIND DOWN)/.test(studio) && /ctx\.park \|\|= why; drainQueued\(ctx\);/.test(studio), `${STUDIO}: a job is paused through parkJob(), which also ends the bees that wait for a slot`);
    need(E.createJobBudget({ maxLaunches: 240 }).maxLaunches === 24 && !E.reserveAttempt({ jobBudget: { ...E.createStudioBudget({ departments: 9 }), used: 24 }, estimatedCalls: 1 }).ok, "server/cycle_engine.mjs: only createStudioBudget() may pass 24 launches");
  });

  // HST-11
  await check("studio:specialty-is-a-preference", async (need) => {
    const R = await mod(ctx, ROUTER); const S = await mod(ctx, "server/specialties.mjs");
    const leadFn = fn(router, "pickLead"); const seatFn = fn(router, "pickSpecialtySeat");
    need(/const match = preferred\.map\(\(id\) => usable\.find\(/.test(leadFn), `${ROUTER}: pickLead() may only match a specialty among its usable seats (SAVE, caps and resting pools already removed)`);
    need(/st\.specialtyRouting === false \? "auto"/.test(leadFn) && /state\.specialtyRouting === false/.test(seatFn), `${ROUTER}: specialtyRouting: false must switch the specialty off for Leads and bees`);
    need(/const able = capable\.filter\(/.test(seatFn) && /pickFrom\(\{ \.\.\.state, order: seats \}, able, "worker"/.test(seatFn), `${ROUTER}: pickSpecialtySeat() must go through pickFrom() with capable seats only`);
    need(/const workers = all\.filter\(\(p\) => !p\.queenOnly\);/.test(fn(router, "pickForTask")), `${ROUTER}: a bee must never reach a queenOnly seat (Fable) by drag order or specialty`);
    need(/const ordinary = usable\.filter\(\(p\) => !p\.queenOnly\);/.test(leadFn), `${ROUTER}: a Lead reaches Fable only by a pin or a specialty`);
    need(/pickForTask\(beeTaskType\(item\.taskType\), st,/.test(method(orch, "pickWorkerSeat")) && /pickForTask\(beeTaskType\(taskType\), rs\)/.test(orch), `${ORCH}: a bee with taskType review / plan must never take the Queen's own route`);
    need(/p\.agyPlanMode === true/.test(router), `${ROUTER}: only a positively detected plan mode makes an agy seat a Lead`);
    need(/withRoutingPrefs\(/.test(method(orch, "routerState")) && /pickLead\(withRoutingPrefs\(/.test(fn(studio, "suggestionFor")), `${ORCH} / ${STUDIO}: routing and the Lead preview must read the switches through withRoutingPrefs()`);
    need(/export const beeReadOnly = \(item, provider, manual = false\) => item\?\.readOnly === true \|\|/.test(orch), `${ORCH}: beeReadOnly() must never make a read-only task writable`);
    const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: "m", effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review"], prio: "normal", available: true, enabled: true, ...o });
    const st = (o = {}, x = {}) => ({ providers: Object.fromEntries(["codex", "claude", "gemini", "fable"].map((id) => [id, seat(id, { ...(id === "fable" ? { queenOnly: true } : {}), ...(o[id] || {}) })])), order: ["fable", "codex", "claude", "gemini"], protocol: "full_tilt", ...x });
    const bee = (s, specialty) => R.pickForTask("code", s, { specialty }).providerId; const boss = (s, specialty) => R.pickLead(s, { dept: { name: "x", specialty } }).providerId;
    need(bee(st(), "visual_art") === "gemini" && bee(st(), "story_design") === "claude" && boss(st(), "story_design") === "fable" && boss(st(), "ui_ux") === "claude" && boss(st(), "auto") === "codex", `${ROUTER}: the specialty's first free seat must win`);
    need(bee(st({ gemini: { prio: "save" } }), "visual_art") === "claude" && boss(st({ fable: { prio: "save" } }), "story_design") === "claude" && boss(st({ claude: { prio: "save" } }), "ui_ux") === "codex", `${ROUTER}: SAVE and caps must beat a specialty`);
    need(bee(st(), null) === "codex" && bee(st({}, { specialtyRouting: false }), "visual_art") === "codex", `${ROUTER}: without a specialty the drag order decides, and never picks Fable`);
    need(R.isPlanModeAgy({ runner: "agy" }) === false && R.isPlanModeAgy({ runner: "agy", agyPlanMode: true }) === true, `${ROUTER}: an unknown plan mode is not a plan mode`);
    need(S.effectiveSpecialty({ name: "Character Art" }) === "visual_art" && S.effectiveSpecialty({ name: "Character Art", specialty: "auto" }) === "auto", "server/specialties.mjs: a stored specialty must beat the name");
  });

  // HST-13 (v2.10.3)
  await check("studio:rest-cards-hide-while-busy", async (need) => {
    const HILL = "web/hill_card.js"; const APP = "web/app.js"; const cards = fn(src(HILL), "studioChatCards"); const app = src(APP);
    for (const [re, what] of [[/if \(isBuzzPaused\(job\.everBuzz\) && !threadBusy\)/, "paused Ever-Buzz"], [/if \(isClimbPaused\(c\) && !threadBusy\)/, "paused Honey Climb"], [/if \(phase === "paused" && !threadBusy\)/, "paused job"], [/if \(phase === "review" && !threadBusy /, "finished job"], [/\(\(phase !== "live" && !threadBusy\) \|\| \(ui\.restore\?\.open && ui\.restore\?\.snapshotId === job\.snapshotId\)\)/, "closed restore"]]) need(re.test(cards), `${HILL}: the ${what} card must wait while the chat works`);
    for (const make of ["createStudioCards", "createPivotCard"]) { const at = app.indexOf(`= ${make}({`); need(at > 0 && app.slice(at, app.indexOf("\n});", at)).includes("isBusy: (tid) => threadIsBusy(tid)"), `${APP}: ${make}() must get threadIsBusy()`); }
    need(/if \(threadBusy\) return false;/.test(fn(src("web/pivot_card.js"), "hasPivotCard")), "web/pivot_card.js: the proof gate must wait while the chat works");
    const busy = fn(app, "threadIsBusy"); need(/S\.busy\.has\(tid\)/.test(busy) && /S\.thinking\.has\(tid\)/.test(busy) && /\["queued", "starting", "working"\]/.test(busy), `${APP}: threadIsBusy() must cover turns, thinking and bees`);
    const set = fn(app, "setThreadBusy"); need(/if \(busy \|\| now\) \{\s*clearTimeout\(busyOff\.get\(tid\)\);/.test(set) && /setTimeout\(settle, BUSY_SETTLE_MS\)/.test(set) && /S\.busy\.delete\(tid\);\s*redrawBusy\(tid\);/.test(set) && /if \(!wasBusy && redraw\) redrawBusy\(tid\);/.test(set), `${APP}: setThreadBusy() must settle before idle and redraw`);
    for (const word of ["add", "delete"]) need(app.split(`S.busy.${word}(`).length === 2 && set.includes(`S.busy.${word}(`), `${APP}: only setThreadBusy() may call S.busy.${word}()`);
    const sync = fn(app, "syncBusyFrom"); need(/new Set\(\[\.\.\.S\.busy, \.\.\.S\.thinking\.keys\(\)\]\)/.test(sync) && /\(thinkSeen\.get\(tid\) \|\| 0\) <= since\) clearThinking\(tid\)/.test(sync) && /busyFloor = Math\.max\(busyFloor, since\)/.test(sync), `${APP}: a snapshot must end a stuck turn and a stuck thinking indicator, never a newer one`);
    need(/const since = \+\+busySeq;/.test(fn(app, "loadQueue")) && /if \(isNewestTurnFact\(threadId, since\)\) setThreadBusy\(threadId, r\.busy, \{ since \}\)/.test(fn(app, "loadQueue")) && /const busySince = \+\+busySeq;/.test(fn(app, "refreshState")), `${APP}: an overtaken queue or state answer must not change the busy state`);
    for (const name of ["stopThread", "regenerateReply"]) need(/clearThinking\(tid\);\s*setThreadBusy\(tid, false, \{ now: true \}\);/.test(fn(app, name)), `${APP}: ${name}() must end the turn at once through setThreadBusy()`);
    need(/syncBusyFrom\(st\.queenBusy, busySince\)/.test(fn(app, "refreshState")), `${APP}: refreshState() must correct the busy state`);
    for (const ev of ["queen_busy", "queue"]) { const at = app.indexOf(`on("${ev}", (d)`); need(at > 0 && app.slice(at, app.indexOf("\n  });", at)).includes("setThreadBusy(d.threadId, d.busy)"), `${APP}: the ${ev} event must go through setThreadBusy()`); }
  });
  return out;
}
