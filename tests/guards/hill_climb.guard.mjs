// Mechanism: Honey Climb — a locked spec armed only by the user, server-measured strict gains, honest pictures inside
// contained worktrees, and a bounded Ever-Buzz (docs/DESIGN_RULES.md HIL-01..HIL-03, PST-01). Structure and pure
// self-tests only: real git, processes and full runs live in tests/v260_cycle_and_honey_climb.test.mjs.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "hill_climb",
  mechanism: "Honey Climb",
  rules: ["hill_climb:spec-and-user-arm", "hill_climb:server-measured-and-strict", "hill_climb:visual-honesty-and-reset", "hill_climb:ever-buzz-bounded"],
};

const HILL = "server/hill_climb.mjs"; const VERIFY = "server/hill_verify.mjs"; const ENGINE = "server/cycle_engine.mjs"; const STUDIO = "server/studio.mjs"; const WT = "server/git_worktrees.mjs"; const ROUTES = "server/v2_routes.mjs";
const fn = (src, name) => {
  const m = new RegExp(`\\n\\s*(?:export\\s+)?(?:async\\s+)?function ${name}\\(`).exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
const before = (src, a, b) => { const i = src.search(a); const j = src.search(b); return i >= 0 && j >= 0 && i < j; };
const codeOf = (f) => { try { f(); return null; } catch (e) { return e?.code || "threw"; } };

export async function run(ctx) {
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const hill = src(HILL); const verify = src(VERIFY); const engine = src(ENGINE); const studio = src(STUDIO); const wt = src(WT); const routes = src(ROUTES);
  const climbService = fn(studio, "createHoneyClimbService"); const buzzService = fn(studio, "createEverBuzzService");
  const server = ctx.list({ under: "server", ext: [".mjs"] }).map((f) => (typeof f === "string" ? f : f.rel));
  const out = [];
  const check = async (rule, body) => {
    const problems = [];
    try { await body((ok, message) => { if (!ok) problems.push(message); }); } catch (e) { problems.push(`self-test failed: ${e?.message || e}`); }
    out.push(verdict(rule, problems));
  };
  const SPEC = { goal: "Raise the benchmark score to 5 points", kind: "numeric", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], verifier: { cmd: "node", args: ["bench.mjs"], regex: "score: (\\S+)", direction: "higher", target: 5 } };

  // HIL-01
  await check("hill_climb:spec-and-user-arm", async (need) => {
    need(/if \(userConfirmed !== true \|\| source !== "user"\) fail\("ERR_USER_ARM_REQUIRED"/.test(fn(hill, "arm")), `${HILL}: arm() must refuse everything but the user's own click`);
    const start = fn(hill, "runHoneyClimb");
    need(/armory\.consume\(armToken, /.test(start) && /isolated !== true\) fail\("ERR_WORKSPACE_NOT_ISOLATED"/.test(start), `${HILL}: runHoneyClimb() must spend an arm token and refuse a shared folder`);
    const armers = server.filter((rel) => rel !== HILL && /\barmory\.arm\(|\barmClimb\b/.test(src(rel)));
    need(armers.join() === STUDIO && (studio.match(/armory\.arm\(/g) || []).length === 1 && /armory\.arm\(/.test(fn(climbService, "arm")), `only createHoneyClimbService().arm() may arm a climb (found: ${armers.join(", ") || "none"})`);
    const callers = server.filter((rel) => /honeyClimb\??\.arm\b/.test(src(rel)));
    need(callers.join() === ROUTES, `only the user's HTTP route may call honeyClimb.arm() (found: ${callers.join(", ") || "none"})`);
    need(buzzService && !/\.arm\(|armToken/.test(buzzService), `${STUDIO}: Ever-Buzz may propose a climb, never arm one`);
    const { validateClimbSpec, createClimbArmory } = await mod(ctx, HILL);
    const v = validateClimbSpec(SPEC);
    need(v.ok && Object.isFrozen(v.spec) && Object.isFrozen(v.spec.owns) && /^[a-f0-9]{64}$/.test(v.specSha), `${HILL}: a valid spec must come back frozen with its SHA-256 (${(v.errors || []).join("; ")})`);
    for (const [name, patch] of [["no guards", { guards: [] }], ["the whole project", { owns: ["."] }], ["a vague goal", { goal: "make it better" }], ["no target", { verifier: { ...SPEC.verifier, target: null } }], ["an unknown field", { autoArm: true }], ["a shell", { verifier: { ...SPEC.verifier, cmd: "powershell" } }], ["its own check", { owns: ["bench.mjs"] }], ["too many attempts", { limits: { attempts: 99 } }]]) need(!validateClimbSpec({ ...SPEC, ...patch }).ok, `${HILL}: validateClimbSpec() accepted ${name}`);
    const armory = createClimbArmory(); const p = armory.propose(SPEC, { workspaceRevision: "rev" }); const good = { proposalId: p.proposalId, userConfirmed: true, source: "user", revisionHash: p.revisionHash, handsOffConsent: true, namedFiles: ["ui"] };
    for (const bad of [{ userConfirmed: undefined }, { userConfirmed: "true" }, ...["lead", "turbo", "start_work", "ever_buzz"].map((source) => ({ source }))]) need(codeOf(() => armory.arm({ ...good, ...bad })) === "ERR_USER_ARM_REQUIRED", `${HILL}: arm() accepted ${JSON.stringify(bad)}`);
    need(codeOf(() => armory.arm({ ...good, revisionHash: "old" })) === "ERR_REVISION_MISMATCH" && codeOf(() => armory.arm({ ...good, handsOffConsent: false })) === "ERR_CONSENT_REQUIRED", `${HILL}: arm() must check the revision and the consent`);
    const { armToken } = armory.arm(good);
    need(codeOf(() => armory.consume(armToken, { workspaceRevision: "changed" })) === "ERR_REVISION_MISMATCH", `${HILL}: a changed workspace must burn the arm token`);
  });

  // HIL-02
  await check("hill_climb:server-measured-and-strict", async (need) => {
    need(/> Math\.max\(minDelta, 2 \* baselineNoise\);/.test(fn(verify, "isStrictImprovement")), `${VERIFY}: isStrictImprovement() must need MORE than max(minDelta, 2 x noise)`);
    need(/shell/i.test(verify) && !/shell:\s*true/.test(verify), `${VERIFY}: a verifier never runs through a shell`);
    const climb = fn(hill, "runHoneyClimb");
    need(/measureCandidate\(\{/.test(climb) && /m\.improved \? \{ keep: true/.test(climb), `${HILL}: a numeric attempt is kept only on the server's own measurement`);
    need(/else \{[^}]*\}?[^]*?workspace\.restore\(state\.best\)/.test(climb), `${HILL}: a rejected attempt must restore the best checkpoint`);
    for (const rel of [HILL, VERIFY, STUDIO, "server/image_metrics.mjs", "web/hill_card.js", "web/studio_hive_view.js"]) {
      const at = src(rel).search(/\bmatch(?:Pct|Percent(?:age)?)\b|\bsimilarityPct\b|% (?:match|similar|identical)\b/i);
      need(at < 0, `${rel}: invented match percentages are banned`);
    }
    const V = await mod(ctx, VERIFY); const { runSwappedVisualCritic } = await mod(ctx, HILL);
    need(V.median([9, 1, 5]) === 5 && V.median([1, 2, 3, 4]) === 2.5 && Math.abs(V.madNoise([10, 11, 12, 13, 14]) - 1.4826) < 1e-9 && V.madNoise([7, 7, 7]) === 0, `${VERIFY}: median / MAD noise are wrong`);
    const strict = (o) => V.isStrictImprovement({ direction: "higher", best: 100, candidate: 110, minDelta: 0, baselineNoise: 0, ...o });
    need(strict({}) && !strict({ candidate: 100 }) && !strict({ baselineNoise: 5 }) && !strict({ minDelta: 10 }) && strict({ baselineNoise: 4.9 }) && !strict({ direction: "lower" }) && !strict({ candidate: NaN }), `${VERIFY}: ties, noise and unknown values must lose`);
    need(V.checkBaseline({ baseline: { ok: true, median: 10, noise: 9 }, target: 12 }).ok === false, `${VERIFY}: a baseline noisier than the distance to its target must be refused`);
    const said = await runSwappedVisualCritic({ workerProvider: "claude", criticProvider: "codex", goal: "g", reference: 0, baseline: 1, candidate: 2, critic: async ({ A }) => ({ better: A === 2 ? "A" : "B", assessment: "tunable", notes: "about 93% there" }) });
    need(said.verdict === "improved" && !/\d\s*%/.test(said.notes.join()), `${HILL}: percentages a critic makes up must be stripped`);
  });

  // HIL-03
  await check("hill_climb:visual-honesty-and-reset", async (need) => {
    const climb = fn(hill, "runHoneyClimb");
    need(before(climb, /checkVisualHonestyDiff\(changed, diffText\)/, /await guardsPass\(\);\s*if \(!g\.ok\) return reject\("guard_failed"/), `${HILL}: the Visual Honesty check must run before an attempt is judged`);
    need(/r\.rendered && !state\.firstRenderReviewed && !\(await firstRenderGate\(\)\)/.test(climb) && /registry\.waitForUser\(id, \{ reason: "first_render" \}\)/.test(climb), `${HILL}: the first render must wait for the user`);
    const { checkVisualHonestyDiff, runSwappedVisualCritic } = await mod(ctx, HILL);
    need(checkVisualHonestyDiff(["src/light.ts"], "+++ b/src/light.ts\n+intensity = 2;").ok, `${HILL}: an ordinary tuning change must pass`);
    for (const [files, diff] of [[["art/tree.fbx"], ""], [["gen.py"], "+++ b/gen.py\n+import bpy"], [["m.js"], "+++ b/m.js\n+const g = new THREE.BufferGeometry();"]]) need(!checkVisualHonestyDiff(files, diff).ok, `${HILL}: a generated mesh must trip the asset policy (${files[0]})`);
    const ask = (critic, o = {}) => runSwappedVisualCritic({ critic, workerProvider: "claude", criticProvider: "codex", goal: "g", reference: "r", baseline: "old", candidate: "new", ...o });
    const sides = []; const biased = await ask(async ({ A, B }) => { sides.push([A, B].join()); return { better: "A", assessment: "tunable" }; });
    need(sides.join("|") === "old,new|new,old" && biased.verdict === "disagreement", `${HILL}: the critic must be asked twice with A and B swapped, and a side preference never wins`);
    let same = null; try { await ask(async () => ({}), { criticProvider: "fable" }); } catch (e) { same = e.code; }
    need(same === "ERR_CRITIC_SAME_PROVIDER", `${HILL}: the critic must come from another maker than the worker`);

    const reset = fn(wt, "resetTo"); const own = fn(wt, "ownWorktree");
    need(before(reset, /await ownWorktree\(worktreePath, expectedBranch\)/, /\["reset", "--hard"/), `${WT}: resetTo() must pass ownWorktree() before it resets`);
    need(/HMD_BRANCH_RE\.test\(expectedBranch\)/.test(own) && /realpathSync/.test(own) && /isInside\(real, base\)/.test(own) && /samePath\(topReal, real\)/.test(own) && /symbolic-ref/.test(own), `${WT}: ownWorktree() must check the hmd/* branch, the real path, the folder and HEAD`);
    const re = /HMD_BRANCH_RE = (\/[^\n]+\/[a-z]*);/.exec(wt)?.[1] || "";
    need(/^\/\^hmd\\\//.test(re), `${WT}: HMD_BRANCH_RE must be anchored to hmd/`);
    need(before(fn(wt, "resetToTree"), /await ownWorktree\(worktreePath, expectedBranch\)/, /snapshotTree\(/) && /await resetTo\(\{ worktreePath, commitSha: best, expectedBranch \}\)/.test(fn(wt, "resetToTree")), `${WT}: resetToTree() must pass ownWorktree() and go through resetTo()`);
    need(before(fn(climb, "visualGate"), /emit\("rendered"/, /return reject\(/), `${HILL}: the first render must be handed over before anything is put back`);
    need(/busy \|\| \(action === "continue" && !imageUrl\) \? " disabled"/.test(fn(src("web/hill_card.js"), "firstRenderCardHtml")), "web/hill_card.js: \"Looks right\" must be disabled when there is no picture");
    for (const rel of server) if (rel !== WT) need(!/\[\s*["']reset["']\s*,\s*["']--hard["']|\[\s*["']clean["']\s*,\s*["']-[a-z]*f/.test(src(rel)), `${rel}: git reset --hard / clean -f belong in ${WT} resetTo() only`);
  });

  // PST-01
  await check("hill_climb:ever-buzz-bounded", async (need) => {
    const { validateEverBuzzSpec } = await mod(ctx, HILL); const E = await mod(ctx, ENGINE);
    const goal = "Finish every open step of the release plan"; const stopCondition = { type: "command", check: { cmd: "node", args: ["done.mjs"] } };
    const v = validateEverBuzzSpec({ goal, stopCondition });
    need(v.ok && ["hours", "maxCycles", "cycleMinutes", "noProgress", "maxLaunches"].every((k) => v.spec.limits[k] > 0), `${HILL}: every Ever-Buzz run needs all its limits`);
    for (const bad of [{}, { stopCondition: { type: "never" } }, { stopCondition, limits: { hours: 13 } }, { stopCondition, limits: { maxCycles: 13 } }, { stopCondition, limits: { maxLaunches: 25 } }, { stopCondition, limits: { hours: Infinity } }]) need(!validateEverBuzzSpec({ goal, ...bad }).ok, `${HILL}: validateEverBuzzSpec() accepted ${JSON.stringify(bad)}`);
    const C = E.CYCLE_CEILINGS;
    need(Object.isFrozen(C) && C.STUDIO_MAX_LAUNCHES <= 24 && C.EVER_BUZZ_MAX_HOURS <= 12 && C.EVER_BUZZ_MAX_CYCLES <= 12 && C.AUTONOMOUS_5H_LAUNCH_CEILING <= 70 && C.AUTONOMOUS_5H_DELTA_CAP <= 15 && C.AUTONOMOUS_WEEKLY_DELTA_CAP <= 10, `${ENGINE}: a hard ceiling was raised`);

    // quota: a window reset adds up instead of refunding, and no reading means no launch
    const at = 1_800_000_000_000; let t = at; const HOUR = 3_600_000;
    const read = (pct, resetsAt) => ({ fiveHPct: pct, weeklyPct: 1, fiveHAt: t, weeklyAt: t, at: t, fiveHResetsAt: resetsAt, weeklyResetsAt: at + 99 * HOUR });
    const q = E.createQuotaBudget(null, { now: () => t });
    q.check(read(50, at + HOUR)); t += HOUR / 2; q.check(read(58, at + HOUR)); t += HOUR; const after = q.check(read(4, at + 6 * HOUR));
    need(after.cumulativeFiveHDelta === 12, `${ENGINE}: spend must stay 12 after a reset (8 before + 4 after), got ${after.cumulativeFiveHDelta}`);
    need(E.createQuotaBudget(null, { now: () => t, saved: { cumulativeFiveHDelta: 15 } }).check(read(1, at + 6 * HOUR)).reason === "five_hour_delta_cap", `${ENGINE}: a resumed job must keep what it already spent`);
    need(q.check(null).reason === "telemetry_unavailable" && q.check(read(70, at + 6 * HOUR)).allowed === false, `${ENGINE}: unknown or high usage must refuse a launch`);

    // v2.10.0: weekly-only plans run on the weekly limit alone, but only on the provider's own fresh word
    const weeklyOnly = (weeklyPct, o = {}) => ({ fiveHPct: null, fiveHAbsent: true, fiveHAbsentAt: t, weeklyPct, weeklyAt: t, at: t, weeklyResetsAt: at + 99 * HOUR, ...o });
    const wo = E.createQuotaBudget(null, { now: () => t }); const first = wo.check(weeklyOnly(80));
    need(first.allowed && first.cumulativeFiveHDelta === 0 && first.fiveHStart == null, `${ENGINE}: a fresh weekly-only reading must pass without a made-up 5h value or a weekly start ceiling`);
    need(wo.check(weeklyOnly(90)).reason === "weekly_delta_cap", `${ENGINE}: the 10 % weekly cap must hold for a weekly-only plan`);
    for (const [what, o] of [["no flag", { fiveHAbsent: undefined }], ["a flag that is not true", { fiveHAbsent: "true" }], ["an undated flag", { fiveHAbsentAt: null }], ["a 16-minute-old flag", { fiveHAbsentAt: t - 16 * 60_000 }], ["an old weekly reading", { weeklyAt: t - 16 * 60_000 }]]) {
      need(E.createQuotaBudget(null, { now: () => t }).check(weeklyOnly(5, o)).reason === "telemetry_unavailable", `${ENGINE}: a missing 5h window with ${what} must refuse a launch`);
    }
    need(/reading\.fiveHAbsent === true && reading\.fiveHPct == null && isFresh\(finiteOrNull\(reading\.fiveHAbsentAt\)\)/.test(fn(engine, "freshReading")), `${ENGINE}: freshReading() must demand the provider's own, fresh "no 5h window"`);
    // v2.10.0: a live read correcting an old value inside the same window costs nothing and refunds nothing
    const spend = (toReset, fromReset = at + 9 * HOUR) => { const b = E.createQuotaBudget(null, { now: () => t }); b.check(read(40, fromReset)); b.check(read(43, fromReset)); return b.check(read(41, toReset)).cumulativeFiveHDelta; };
    need(spend(at + 9 * HOUR) === 3 && spend(at + 9 * HOUR + 60_000) === 3, `${ENGINE}: 43 % -> 41 % inside one window must add 0 spend and refund nothing`);
    need(spend(at + 14 * HOUR) === 44 && spend(at + 8 * HOUR) === 44 && spend(null) === 44 && spend(null, null) === 44, `${ENGINE}: a drop with a moved or unknown reset must be charged as a new window`);
    need(/const reset = moved \|\| expired \|\| \(dropped && !sameWindow\);/.test(fn(engine, "advanceWindow")) && /Math\.abs\(r\.resetsAt - w\.resetsAt\) <= RESET_JITTER_MS && r\.at < w\.resetsAt/.test(fn(engine, "advanceWindow")), `${ENGINE}: only a drop inside the same known, running window may be free`);

    const T = await mod(ctx, "server/telemetry.mjs");
    need(!/Date\.now\(\)/.test(fn(src("server/telemetry.mjs"), "windowAt")) && typeof T.buildTelemetry === "function", "server/telemetry.mjs: windowAt() must never invent the time of a reading");

    // resting: no CLI may be alive. Resuming: only the user.
    need(/assertNoRuns\(j\);/.test(fn(engine, "setResting")), `${ENGINE}: a job may only rest once all its CLIs have exited`);
    const reg = E.createJobRegistry({ stopRun: async () => ({ confirmed: true }) });
    reg.restore([{ id: "b", kind: "ever_buzz", startedAt: Date.now(), maxMinutes: 60, status: "running" }]);
    need(reg.get("b")?.status === "parked", `${ENGINE}: a restart must bring a job back parked`);
    for (const o of [{}, { userInitiated: "true" }, { userInitiated: true, source: "work_timer" }, { source: "user" }]) need(codeOf(() => reg.resumeJob("b", o)) === "ERR_USER_RESUME_REQUIRED", `${ENGINE}: resumeJob() accepted ${JSON.stringify(o)}`);
    const buzz = fn(hill, "runEverBuzz");
    need(/\(resume \? resume\.userInitiated : userInitiated\) !== true\) fail\("ERR_USER_REQUIRED"/.test(buzz), `${HILL}: runEverBuzz() must refuse a start or resume that is not the user's`);
    need(before(fn(buzz, "buzz"), /const first = await checkStop\(\);/, /for \(;;\)/) && !/if \(!resume\) \{\s*const first/.test(buzz), `${HILL}: the stop condition must be checked before the first cycle, after a resume too`);
    const resume = fn(buzzService, "resume");
    need(/^\{\s*if \(userInitiated !== true\) throw httpError\(403/.test(resume), `${STUDIO}: Ever-Buzz resume() must first require the user's click`);
    need(before(resume, /createQuotaGate\(\{[^\n]*saved: paused\.spent\.state\.quota/, /registry\.restore\(/) && /startedAt: run\.deadlineAt - /.test(resume), `${STUDIO}: resume() must read the quota fresh, keep the old spend and keep the original deadline`);
    const again = fn(climbService, "resumeClimb");
    need(before(again, /registry\.busyJob\(\)/, /backToBest\(/) && /createQuotaGate\(\{[^\n]*saved: saved\.quota/.test(again) && /v\.specSha !== saved\.specSha/.test(again) && /ERR_REVISION_MISMATCH/.test(again) && /userInitiated: true/.test(again), `${STUDIO}: resumeClimb() must check for a busy engine, the armed spec and the old quota spend before it goes on`);
    const callers = server.filter((rel) => /\beverBuzz\??\.(?:start|resume)\b/.test(src(rel)));
    need(callers.join() === ROUTES && /b === "resume"\) return done\(\{ run: await everBuzz\.resume\(a, \{ userInitiated: true \}\) \}\)/.test(routes), `only the user's HTTP route may start or resume Ever-Buzz (found: ${callers.join(", ") || "none"})`);
    for (const rel of server.filter((f) => /work_timers|scheduler|live_sync|update_gate/.test(f))) need(!/everBuzz|ever-buzz|resumeJob|honeyClimb/.test(src(rel)), `${rel}: a timer must have no path into Ever-Buzz`);
    for (const rel of ["server/runners.mjs", STUDIO, HILL, ENGINE, "server/orchestrator.mjs"]) need(!/["'`](?:--)?persistent["'`=]|features\.(?:persistent|goals)|\/goal\b/.test(src(rel)), `${rel}: Codex's own persistent mode is never used`);
  });
  return out;
}
