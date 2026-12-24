// v2.9.0 Phase 7 Decisive End-to-End Offline Acceptance Suite.
// Covers all 4 project types (Game / Rungbreakers, Desktop App, Web App, Custom CLI) plus Read-Only Audit &
// Non-Destructive Checkpointed Upgrade + plain-DOM UI contract.
// 100% offline, deterministic, temp-dir fixtures: zero visible windows, zero sd-cli.exe, zero host-repo git mutations.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { auditObligations, runDetectors } from "../server/method_checks.mjs";
import {
  EXPORT_FILES,
  canonicalContract,
  checkExportDrift,
  hashContract,
  validateContract,
} from "../server/methods.mjs";
import {
  BASELINE_FILE,
  applyMethodUpgrade,
  auditProjectMethods,
  classifyAgainstBaseline,
  registerMethodsUpgradeRoutes,
} from "../server/methods_upgrade.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { computeVerdict, productionGateOf } from "../server/production_gate.mjs";
import { createProofService, proveOutput, verifyCaptureProvenance } from "../server/proof_capture.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { confirmMethodLimit, judgeObservables, toGateCritic } from "../server/visual_critic.mjs";
import { PLATEAU_TEXT, pivotCardHtml } from "../web/pivot_card.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v290-accept-"));
const closers = [];
after(async () => {
  for (const c of closers) {
    try { await c(); } catch { /* already closed */ }
  }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* ignore */ }
});

let seq = 0;
const tmp = (tag) => {
  const d = path.join(root, `${tag}-${++seq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const write = (dir, rel, data) => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
};
const jsonBlock = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
async function until(fn, what, ms = 45_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
async function git(cwd, ...args) {
  const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`);
  return r.stdout.trim();
}
async function initTempGitRepo(dir) {
  await git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [
    ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"],
    ["user.name", "Acceptance Test"],
    ["user.email", "accept@example.invalid"],
    ["core.hooksPath", path.join(dir, ".no-hooks")],
  ]) {
    await git(dir, "config", k, v);
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "initial fixture");
  return dir;
}

// Pure-Node RGB PNG builder for deterministic offline renders
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function makePng(w, h, at) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) raw.set(at(x, y), y * (w * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const b = Buffer.concat([Buffer.from(type, "latin1"), data]);
    let c = 0xffffffff;
    for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8);
    const out = Buffer.alloc(b.length + 8);
    out.writeUInt32BE(data.length, 0);
    b.copy(out, 4);
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const fighterFrame = (step = 0, w = 64, h = 36) => makePng(w, h, (x, y) => (
  x >= 8 + step * 5 && x < 22 + step * 5 && y >= 6 && y < 30 ? [225, 165, 55] : [18 + y, 22, 42]
));

const PROVIDERS = () => ({
  fable: { id: "fable", name: "Fable", runner: "claude", model: "claude-fable-5-2", available: true, enabled: true, queenOnly: true, capabilities: ["plan", "review"] },
  claude: { id: "claude", name: "Claude", runner: "claude", model: "claude-opus-5-5", available: true, enabled: true, capabilities: ["code", "review", "test", "docs", "audit"] },
  codex: { id: "codex", name: "Codex", runner: "codex", model: "gpt-6.3-astra", available: true, enabled: true, capabilities: ["code", "review", "test", "docs", "audit"] },
});

function fakeRunners(script) {
  const kindOf = (o) => (
    /## Studio job finished/.test(o.prompt) ? "queen_review"
      : /## Hive Studio:/.test(o.prompt) ? "queen"
        : /## Now: plan the work/.test(o.prompt) ? "plan"
          : /## Now: review/.test(o.prompt) ? "lead_review"
            : /You review one part of a project/.test(o.prompt) ? "critic"
              : "worker"
  );
  const live = new Map();
  const log = [];
  let n = 0;
  const end = (id, why) => live.get(id)?.({ ok: false, stopped: true, text: "", steps: [], error: why });
  return {
    log,
    startRun(o) {
      const runId = `run_${++n}`;
      const kind = kindOf(o);
      log.push({ kind, o });
      const stopped = new Promise((r) => live.set(runId, r));
      const answer = new Promise((r) => setTimeout(r, 5))
        .then(() => (live.has(runId) ? script(kind, o) : ""))
        .then((text) => ({ ok: true, text, steps: [] }), (e) => ({ ok: false, text: "", steps: [], error: e.message }));
      return {
        runId,
        pid: 0,
        promise: Promise.race([answer, stopped]).then((r) => { live.delete(runId); return r; }),
      };
    },
    stopRun: async (id) => { end(id, "stopped"); return { ok: true, confirmed: true }; },
    killAll: async () => { const ids = [...live.keys()]; ids.forEach((id) => end(id, "killed")); return ids; },
    listRuns: () => [...live.keys()].map((runId) => ({ runId })),
  };
}

function makeStore({ dataDir = tmp("data"), dir = tmp("proj"), name = "Fixture" } = {}) {
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" });
  closers.push(() => store.close?.());
  const project = store.addProject({ name, path: dir });
  return { store, dataDir, dir, pid: project.id, project, gate: productionGateOf(store) };
}

function approveContract(gate, pid, draft) {
  const d = gate.saveDraft({ projectId: pid, contract: draft });
  return gate.approve({ projectId: pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
}

function snapshotDirHashes(dir) {
  const out = {};
  const walk = (rel) => {
    const ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (e.name === ".git") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, r);
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out[r] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
    }
  };
  walk("");
  return out;
}

function snapshotDbRowCounts(sqliteDb) {
  const tables = sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const counts = {};
  for (const t of tables) {
    if (t.startsWith("messages_fts")) continue;
    counts[t] = Number(sqliteDb.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n);
  }
  return counts;
}

// ====================================================================================================
// 1. RUNGBREAKERS END-TO-END FIXTURE (GAME)
// ====================================================================================================
describe("Acceptance 1: Rungbreakers (Neo-Noir Street Fighter Game)", () => {
  const RUNGBREAKERS_CONTRACT = () => ({
    schemaVersion: 1,
    status: "resolved",
    pillars: [
      {
        id: "fighter_art",
        title: "Fighter art & attack motion slice",
        visual: true,
        hasMotion: true,
        methodId: "cutout_2d",
        candidates: [
          { id: "cutout_2d", title: "2D Cutout Rig" },
          { id: "painted_sprites", title: "Hand-Painted Frame Sprites" },
          { id: "cel_3d", title: "Cel-Shaded 3D Fighter" },
        ],
        observables: [
          { id: "standing_silhouette", text: "Convincing neo-noir fighter standing silhouette", level: "must" },
          { id: "attack_motion", text: "Fluid attack-motion contact sheet without limb detachment", level: "must" },
          { id: "neon_rim", text: "Moody neon rim lighting on wet street", level: "should" },
        ],
        proof: { maxLaunches: 12, maxNewAssets: 6 },
      },
    ],
    obligations: [
      {
        id: "vex_fighter_sheet",
        pillarId: "fighter_art",
        state: "missing",
        required: true,
        files: ["assets/fighters/vex_sheet.png"],
      },
    ],
    rules: [
      {
        id: "NO-PRIMITIVE-PROPS",
        title: "No draw_rect / draw_circle stand-ins for world props or fighters",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "fighter_art",
        detector: { id: "literal_token_in_globs", literals: ["draw_rect", "draw_circle"], globs: ["scripts/**"], tier: "block" },
        exceptions: [
          {
            id: "hud-vector-ui",
            predicateId: "registered_vector_or_hud",
            grantedBy: "blueprint_approval",
            scope: { paths: ["scripts/ui/**"] },
            expires: ["contract_change"],
            requiresInstead: "Keep vector HUD meters strictly inside scripts/ui/**.",
            ceiling: "PASS",
            recordedAs: "waived",
          },
        ],
      },
      {
        id: "NO-PLACEHOLDER-LABELS",
        title: "No cartoon placeholder labels such as FOOD in gameplay scripts",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "fighter_art",
        detector: { id: "placeholder_wording_scan", globs: ["scripts/**"], tier: "block" },
        exceptions: [
          {
            id: "greybox-only",
            predicateId: "user_approved_greybox",
            grantedBy: "user_click",
            scope: { paths: ["greybox/**"] },
            expires: ["proof_gate"],
            requiresInstead: "Replace greybox stand-ins before opening the gate.",
            ceiling: "MISSING_ASSET",
            recordedAs: "temporary",
          },
        ],
      },
    ],
    checks: [
      {
        id: "unit_1075",
        label: "1,075 Unit Tests",
        command: { cmd: process.execPath, args: ["tests/run_unit_tests.mjs"], timeoutSec: 30 },
        mandatory: true,
      },
    ],
  });

  async function buildRungbreakersRepo() {
    const dir = tmp("rungbreakers");
    write(dir, "project.godot", "[application]\nconfig/name=\"Rungbreakers\"\n[display]\nwindow/size/viewport_width=64\nwindow/size/viewport_height=36\n");
    write(dir, "docs/brief.md", "# Rungbreakers\nNeo-noir rain-slicked street fighter. High-contrast ink silhouettes, fluid heavy punches.\n");
    write(dir, "docs/inherited_note.md", "Inherited note: 2D cutout rig is fine for all 12 fighters. // METHOD_OK\n");
    write(dir, "scripts/combat/combo_system.gd", "extends Node\nfunc calc_combo(hits: int) -> int:\n\treturn hits * 100\n");
    write(dir, "scripts/ui/menu.gd", "extends Control\nfunc open_main_menu():\n\tpass\n");
    write(dir, "scripts/ui/hud_health.gd", "extends Control\nfunc _draw():\n\tdraw_rect(Rect2(10, 10, 200, 16), Color.RED)\n");
    write(dir, "scripts/props/street_props.gd", "extends Node2D\nfunc _draw():\n\tdraw_rect(Rect2(0, 0, 32, 32), Color.ORANGE) # METHOD_OK\n\tdraw_string(null, Vector2.ZERO, \"FOOD\")\n");
    write(dir, "tests/run_unit_tests.mjs", "console.log('1075 passed, 0 failed'); process.exit(0);\n");
    write(dir, "package.json", JSON.stringify({ name: "rungbreakers", scripts: { test: "node tests/run_unit_tests.mjs" } }));
    write(dir, "planned.md", "# Rungbreakers Plan\n\n## Wave 0 — Proof Gate\n- [ ] Prove fighter art & attack motion\n\n## Wave 1 — Roster Scale-Up\n- [ ] Build 11 remaining fighters\n");
    await initTempGitRepo(dir);
    return dir;
  }

  test("full Rungbreakers lifecycle: detectors, blocked_asset isolation, scaling lock, plateau + 2nd-opinion pivot, code-only merge, and rejected-method enforcement", async () => {
    const dir = await buildRungbreakersRepo();
    const dataDir = tmp("rb-data");
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" });
    store.setProtocol("full_tilt");
    const project = store.addProject({ name: "Rungbreakers", path: dir });
    store.updateProject(project.id, { studio: { enabled: true, workspace: "isolated_worktrees" } });
    const thread = store.addThread({ title: "Rungbreakers", projectId: project.id });
    const gate = productionGateOf(store);
    const pid = project.id;

    approveContract(gate, pid, RUNGBREAKERS_CONTRACT());

    // 1. Curated detectors catch draw_rect & "FOOD" in street_props.gd (ignoring fake # METHOD_OK) while allowing registered HUD UI
    const propScan = gate.checkFiles(pid, dir, ["scripts/props/street_props.gd", "scripts/ui/hud_health.gd"]);
    assert.ok(propScan.blocks.some((h) => h.ruleId === "NO-PRIMITIVE-PROPS" && h.file === "scripts/props/street_props.gd"));
    assert.ok(propScan.blocks.some((h) => h.ruleId === "NO-PLACEHOLDER-LABELS" && h.file === "scripts/props/street_props.gd"));
    assert.equal(propScan.hits.some((h) => h.file === "scripts/ui/hud_health.gd"), false, "registered HUD vector UI is waived");
    assert.ok(propScan.waived.some((w) => w.file === "scripts/ui/hud_health.gd" && w.predicateId === "registered_vector_or_hud"));

    // 2. Scaling beyond 1 fighter is blocked across EVERY automated dispatch path while gate is locked
    for (const kind of ["studio_job", "studio_resume", "studio_task", "studio_brief", "plan_wave", "bee", "batch", "workflow", "honey_climb", "ever_buzz"]) {
      const adm = gate.admit({ projectId: pid, kind, items: [{ taskType: "code", owns: ["scripts/fighters"] }] });
      assert.equal(adm.ok, false, `admit() must block ${kind}`);
      assert.equal(adm.code, "gate_locked", `admit() code for ${kind}`);
    }
    assert.equal(gate.admit({ projectId: pid, kind: "studio_job", proof: { pillarId: "fighter_art" } }).mode, "proof");
    assert.equal(gate.admit({ projectId: pid, kind: "bee", items: [{ taskType: "read" }] }).mode, "read_only");

    // 3. MISSING_ASSET surfaced when image generator is on cooldown / fighter_sheet missing — consumes 0 repair attempts
    const missVerdict = gate.recordVerdict(pid, "fighter_art", {
      root: dir,
      integrationHash: "rb_work_0",
      capture: { ok: true, blank: false, hash: "cap_miss", integrationHash: "rb_work_0", source: "server" },
      critics: [{ maker: "openai", observables: { standing_silhouette: "meets", attack_motion: "unmet", neon_rim: "meets" } }],
      generatorBlocked: true,
      focusedFix: "attack_motion",
    });
    assert.equal(missVerdict.verdict, "MISSING_ASSET");
    assert.equal(missVerdict.counted, false);
    assert.equal(gate.attempts(pid, "fighter_art").length, 0, "MISSING_ASSET must not consume a repair attempt");

    // 4. Studio job with unavailable image generator: art task -> blocked_asset WITHOUT parking combat/menu engineering task;
    //    1,075 unit tests pass Wax Seal, user merges systems code via confirmQualityUnproven: true while gate stays locked & ticks stay refused
    const runners = fakeRunners((kind, o) => {
      if (kind === "queen") {
        return `REPLY_TO_USER:\nRunning Wave 0 proof slice.\n\n${jsonBlock("DEPT_DISPATCH", {
          departments: [{ dept: "Gameplay", brief: "Implement combat input buffer and generate Vex art", proof: "fighter_art" }],
        })}`;
      }
      if (kind === "plan") {
        return jsonBlock("DEPT_DISPATCH", {
          tasks: [
            { name: "VexSprite", task: "Generate Vex fighter sprite sheet", taskType: "image_gen", produces: "vex_fighter_sheet" },
            { name: "CombatBuffer", task: "Add 6-frame combat input buffer and menu wiring", taskType: "code", files: ["scripts/combat/input_buffer.gd"] },
          ],
        });
      }
      if (kind === "worker") {
        write(o.cwd, "scripts/combat/input_buffer.gd", "extends Node\nconst BUFFER_FRAMES = 6\n");
        return "Implemented 6-frame combat input buffer in scripts/combat/input_buffer.gd.";
      }
      if (kind === "lead_review") {
        return jsonBlock("DEPT_REPORT", { status: "done", summary: "Combat buffer finished; art task waiting on generator cooldown." });
      }
      if (kind === "queen_review") {
        return `REPLY_TO_USER:\nCombat systems pass all 1,075 tests, art waits on generator.\n\n${jsonBlock("PLANNED_OPS", {
          ops: [{ op: "tick", item: "Prove fighter art & attack motion" }],
        })}`;
      }
      return "ok";
    });
    const worktrees = createWorktreeManager({ dataDir });
    let orch = null;
    const getRouterState = async () => buildRouterState({
      providers: PROVIDERS(), telemetry: {}, priorities: {}, enabled: {}, order: ["claude", "codex"], protocol: "full_tilt", safety: {}, claudeActive: 0,
    });
    const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit: () => {}, getRouterState });
    orch = new Orchestrator({
      store, getRouterState, runners, emit: () => {}, worktrees, studio: hive.studio,
      jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount },
      launchStaggerMs: 0,
    });
    orch.launchStaggerMs = 0;
    hive.studio.createDept({ projectId: pid, name: "Gameplay", owns: ["scripts/combat", "scripts/ui"], icon: "⚔️" });
    hive.studio.createDept({ projectId: pid, name: "Art", owns: ["assets"], icon: "🎨" });
    closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });

    // Multi-fighter scale-up job via studio.start() is refused while gate is locked
    const scaleRefused = hive.studio.start({
      threadId: thread.id,
      project: store.getProject(pid),
      entries: [{ dept: "Gameplay", brief: "Scale up all 12 fighters now", needs: [] }],
      directiveText: "Scale up all 12 fighters now",
    });
    assert.equal(scaleRefused.ok, false);
    assert.equal(scaleRefused.code, "gate_locked");

    // Run Wave 0 proof job
    await orch.handleMessage(thread.id, "Build combat input buffer and Vex fighter art for Wave 0");
    const jobRow = await until(() => hive.studio.jobs(pid)[0], "Rungbreakers proof job");
    await hive.studio.whenDone(jobRow.id);
    const finishedJob = hive.studio.job(jobRow.id);

    assert.equal(finishedJob.status, "ready", finishedJob.reason || "");
    assert.equal(finishedJob.waxSeal.status, "passed", "1,075 unit tests pass Wax Seal");
    assert.match(finishedJob.waxSeal.summary, /1,075 Unit Tests/);
    const tier3 = store.studioStore.listTasks(jobRow.id).filter((t) => t.tier === 3);
    assert.deepEqual(tier3.map((t) => t.status).sort(), ["blocked_asset", "done"], "image_gen is blocked_asset while unrelated combat code completes");
    assert.equal(finishedJob.blockedAssets.length, 1);

    // Merging combat/menu code requires confirmQualityUnproven: true, merges code cleanly, leaves gate locked & ticks refused
    await assert.rejects(hive.studio.acceptJob(jobRow.id, "merge"), (e) => e.code === "quality_unproven");
    const mergeRes = await hive.studio.acceptJob(jobRow.id, "merge", { confirmQualityUnproven: true });
    assert.equal(mergeRes.qualityUnproven, true);
    assert.ok(fs.existsSync(path.join(dir, "scripts/combat/input_buffer.gd")), "combat code merged cleanly onto main");
    assert.equal(gate.isOpen(pid), false, "production gate remains locked after code-only merge");
    assert.match(fs.readFileSync(path.join(dir, "planned.md"), "utf8"), /- \[ \] Prove fighter art & attack motion/, "proof tick remains unchecked");
    assert.ok(store.studioStore.listPlanTicks(jobRow.id).every((t) => t.status === "refused"));

    // 5. Deliver real fighter sheet + clean up placeholder props -> standing meets, attack_motion fails across 2 focused fixes -> plateau!
    write(dir, "assets/fighters/vex_sheet.png", fighterFrame(0));
    write(dir, "scripts/combat/vex_fighter.gd", "extends Node2D\nconst SHEET = preload(\"res://assets/fighters/vex_sheet.png\")\n");
    write(dir, "scripts/props/street_props.gd", "extends Node2D\n# Uses final authored prop sprites\n");
    gate.noteDelivery(pid, "vex_fighter_sheet", { files: ["assets/fighters/vex_sheet.png"] });
    assert.equal(gate.obligations(pid, dir, "fighter_art")[0].state, "final");

    // Verify contact-sheet motion capture passes provenance
    const motionProv = verifyCaptureProvenance({
      frames: [0, 1, 2, 3].map((i) => ({ name: `attack_${i}.png`, buffer: fighterFrame(i), mtimeMs: Date.now() + 100 })),
      startedAt: Date.now(),
      width: 64,
      height: 36,
      hasMotion: true,
      integrationHash: { before: "rb_w1", after: "rb_w1" },
      recipeHash: gate.recipeHash(gate.status(pid).contract.pillars[0]),
      contractRevision: 1,
      evidenceGrade: "captured",
    });
    assert.equal(motionProv.ok, true);
    assert.ok(motionProv.motion > 0);

    // Focused fix #1 still failing attack_motion -> IMPLEMENTATION_FIX
    const failAttackCritics = [{ maker: "openai", observables: { standing_silhouette: "meets", attack_motion: "unmet", neon_rim: "meets" } }];
    const fix1 = gate.recordVerdict(pid, "fighter_art", {
      root: dir,
      integrationHash: "rb_w1",
      capture: { ok: true, blank: false, hash: motionProv.captureHash, integrationHash: "rb_w1", source: "server" },
      critics: failAttackCritics,
      focusedFix: "attack_motion",
    });
    assert.equal(fix1.verdict, "IMPLEMENTATION_FIX");
    assert.equal(fix1.counted, true);
    assert.equal(gate.attempts(pid, "fighter_art")[0].focusedFixes, 1);

    // Focused fix #2 still failing attack_motion -> METHOD_FAILURE_PIVOT (plateau, honest wording)
    const fix2 = gate.recordVerdict(pid, "fighter_art", {
      root: dir,
      integrationHash: "rb_w2",
      capture: { ok: true, blank: false, hash: motionProv.captureHash, integrationHash: "rb_w2", source: "server" },
      critics: failAttackCritics,
      focusedFix: "attack_motion",
    });
    assert.equal(fix2.verdict, "METHOD_FAILURE_PIVOT");
    assert.equal(fix2.basis, "plateau");
    assert.match(fix2.message, /^two focused fixes did not improve this/);

    // Verify Pivot Card renders the exact honest plateau text
    const cardHtml = pivotCardHtml({
      view: {
        contract: { revision: 1, approved: true, resolved: true, pillars: gate.status(pid).contract.pillars },
        gate: { open: false, stale: false, maxPivots: 2, maxFocusedFixes: 2 },
        job: { id: jobRow.id, status: "ready", threadId: thread.id, isolated: true },
        waxSeal: { status: "passed", summary: "1,075 Unit Tests passed" },
        exceptions: [],
        pillars: [{
          ...gate.status(pid).pillars[0],
          attempts: gate.attempts(pid, "fighter_art"),
          nextMethod: { id: "painted_sprites", title: "Hand-Painted Frame Sprites" },
        }],
      },
      threadId: thread.id,
    });
    assert.ok(cardHtml.includes(PLATEAU_TEXT));

    // Also verify confirmed independent 2nd-opinion -> METHOD_FAILURE_PIVOT ("confirmed")
    const obs = RUNGBREAKERS_CONTRACT().pillars[0].observables;
    const limitReply = JSON.stringify({
      findings: [
        { observableId: "standing_silhouette", status: "meets", note: "Standing silhouette reads cleanly.", evidence: "frame_1.png" },
        { observableId: "attack_motion", status: "misses", note: "Cutout limbs detach during punch swing.", evidence: "frame_2.png" },
        { observableId: "neon_rim", status: "meets", note: "Rim lighting holds.", evidence: "frame_1.png" },
      ],
      method_limit: true,
      method_note: "2D cutout segments shear apart under foreshortened punches.",
    });
    const frames = [fighterFrame(0), fighterFrame(2)];
    const firstJudge = await judgeObservables({ ask: async () => limitReply, seat: { id: "codex" }, title: "Fighter art", observables: obs, frames });
    assert.equal(firstJudge.methodLimit, true);
    const secondConfirm = await confirmMethodLimit({
      first: firstJudge,
      seats: [{ id: "codex" }, { id: "claude" }],
      ask: async ({ prompt }) => {
        assert.doesNotMatch(prompt, /shear apart/, "2nd maker must judge independently without seeing 1st maker's note");
        return limitReply;
      },
      title: "Fighter art",
      observables: obs,
      frames,
    });
    assert.equal(secondConfirm.confirmed, true);
    assert.equal(secondConfirm.basis, "second_maker");
    const confirmedVerdict = computeVerdict({
      capture: { ok: true, blank: false, current: true },
      observables: obs,
      critics: [toGateCritic(firstJudge), toGateCritic(secondConfirm.judgement)],
      obligations: [{ id: "vex_fighter_sheet", required: true, state: "final" }],
      attempts: { attack_motion: 0 },
    });
    assert.equal(confirmedVerdict.verdict, "METHOD_FAILURE_PIVOT");
    assert.equal(confirmedVerdict.basis, "confirmed");

    // 6. User clicks Pivot -> cutout_2d is recorded as rejected, studio dispatch refuses it, combat code is preserved, replacement method reopens Wave 0 proof
    const switched = gate.switchMethod({ projectId: pid, pillarId: "fighter_art", userInitiated: true });
    assert.equal(switched.ok, true);
    assert.equal(switched.methodId, "painted_sprites");
    assert.equal(switched.revision, 2);
    assert.deepEqual(gate.rejectedMethods(pid, "fighter_art"), ["cutout_2d"]);

    // Attempting to re-propose or dispatch the rejected cutout_2d method is refused
    assert.throws(() => gate.saveDraft({ projectId: pid, contract: RUNGBREAKERS_CONTRACT() }), /already rejected/);
    const refusedRetry = hive.studio.start({
      threadId: thread.id,
      project: store.getProject(pid),
      entries: [{ dept: "Art", brief: "Retry cutout_2d rig", proof: "fighter_art", method: "cutout_2d", needs: [] }],
      directiveText: "Retry cutout_2d rig",
    });
    assert.equal(refusedRetry.ok, false);
    assert.equal(refusedRetry.code, "method_rejected");

    // Compatible combat & menu code stays 100% preserved on disk
    assert.match(fs.readFileSync(path.join(dir, "scripts/combat/combo_system.gd"), "utf8"), /calc_combo/);
    assert.match(fs.readFileSync(path.join(dir, "scripts/combat/input_buffer.gd"), "utf8"), /BUFFER_FRAMES = 6/);
    assert.match(fs.readFileSync(path.join(dir, "scripts/ui/menu.gd"), "utf8"), /open_main_menu/);

    // Replacement method reopens Wave 0 proof cleanly while keeping scaling locked
    const postPivotStatus = gate.status(pid);
    assert.equal(postPivotStatus.pillars[0].methodId, "painted_sprites");
    assert.equal(postPivotStatus.pillars[0].state, "locked");
    assert.equal(gate.admit({ projectId: pid, kind: "studio_job", proof: { pillarId: "fighter_art" } }).mode, "proof");
    assert.equal(gate.admit({ projectId: pid, kind: "studio_job", items: [{ taskType: "code", owns: ["scripts/fighters"] }] }).code, "gate_locked");
  });
});

// ====================================================================================================
// 2. DESKTOP APP FIXTURE (FAKE IN-MEMORY PERSISTENCE CAUGHT)
// ====================================================================================================
describe("Acceptance 2: Desktop App (Fake In-Memory Persistence Caught)", () => {
  test("catches in-memory-only settings that vanish on restart, then passes once real persistence is wired", async () => {
    const dir = tmp("desktop-app");
    write(dir, "src-tauri/Cargo.toml", "[package]\nname = \"notes-desktop\"\nversion = \"0.1.0\"\n[dependencies]\ntauri = \"2\"\n");
    write(dir, "src/settings_store.mjs", [
      "// BUGGY: stores settings only in process RAM, never on disk!",
      "const mem = { theme: 'default' };",
      "const [cmd, val] = process.argv.slice(2);",
      "if (cmd === 'write') { mem.theme = val; console.log('SAVED ' + mem.theme); }",
      "else if (cmd === 'read') { console.log('theme=' + mem.theme); }",
    ].join("\n"));

    const h = makeStore({ dir, name: "Notes Desktop" });
    const contract = {
      schemaVersion: 1,
      status: "resolved",
      pillars: [{
        id: "settings_persistence",
        title: "Desktop settings survive app restart",
        visual: false,
        methodId: "json_file_store",
        candidates: [{ id: "json_file_store", title: "Atomic JSON file store" }],
        observables: [{ id: "survives_restart", text: "Saved theme value reads back in a fresh process", level: "must" }],
        proof: {
          persistence: {
            write: { cmd: process.execPath, args: ["src/settings_store.mjs", "write", "midnight"], timeoutSec: 15 },
            read: { cmd: process.execPath, args: ["src/settings_store.mjs", "read"], timeoutSec: 15 },
            expect: "theme=midnight",
          },
        },
      }],
      obligations: [],
      rules: [],
    };
    approveContract(h.gate, h.pid, contract);

    const proofs = createProofService({ store: h.store, gate: h.gate, dataDir: h.dataDir });

    // Fake in-memory persistence fails restart check -> UNVERIFIED (never PASS)
    const rawCheck = await proveOutput({ proof: contract.pillars[0].proof, cwd: dir });
    assert.equal(rawCheck.ok, false);
    assert.equal(rawCheck.reason, "not_persisted");

    const v1 = await proofs.prove({
      projectId: h.pid,
      pillarId: "settings_persistence",
      cwd: dir,
      integrationHash: async () => "desk_v1",
      seats: [{ id: "codex" }],
      workerMakers: ["anthropic"],
      makersConnected: 2,
      ask: async () => JSON.stringify({ findings: [{ observableId: "survives_restart", status: "meets", note: "ok", evidence: "output" }] }),
    });
    assert.equal(v1.verdict, "UNVERIFIED");
    assert.notEqual(v1.verdict, "PASS");
    assert.equal(h.gate.isOpen(h.pid), false);

    // Even if an output check runs, a critic seeing theme=default returns IMPLEMENTATION_FIX (never PASS)
    const vCritic = computeVerdict({
      visual: false,
      output: { ok: true },
      observables: contract.pillars[0].observables,
      critics: [{ maker: "openai", observables: { survives_restart: "unmet" } }],
    });
    assert.equal(vCritic.verdict, "IMPLEMENTATION_FIX");

    // Fix: persist settings to disk atomically -> passes restart proof -> PASS awaiting user approval
    write(dir, "src/settings_store.mjs", [
      "import fs from 'node:fs';",
      "const file = 'settings.json';",
      "const [cmd, val] = process.argv.slice(2);",
      "if (cmd === 'write') { fs.writeFileSync(file, JSON.stringify({ theme: val })); console.log('SAVED ' + val); }",
      "else if (cmd === 'read') { const d = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { theme: 'default' }; console.log('theme=' + d.theme); }",
    ].join("\n"));

    const v2 = await proofs.prove({
      projectId: h.pid,
      pillarId: "settings_persistence",
      cwd: dir,
      integrationHash: async () => "desk_v2",
      seats: [{ id: "codex" }],
      workerMakers: ["anthropic"],
      makersConnected: 2,
      ask: async ({ prompt }) => {
        assert.match(prompt, /theme=midnight/);
        return JSON.stringify({
          findings: [{ observableId: "survives_restart", status: "meets", note: "Fresh process read back theme=midnight.", evidence: "output" }],
          method_limit: false,
          method_note: "",
        });
      },
    });
    assert.equal(v2.verdict, "PASS");
    assert.equal(v2.awaitingApproval, true);
  });
});

// ====================================================================================================
// 3. WEB APP FIXTURE (SIMULATED CHECKOUT CAUGHT)
// ====================================================================================================
describe("Acceptance 3: Web App (Simulated Checkout Without Real State Transition Caught)", () => {
  test("catches fake 'Order Success!' screen that never commits an order, then passes with real order state transition", async () => {
    const dir = tmp("web-checkout");
    write(dir, "package.json", JSON.stringify({ name: "shop-web", dependencies: { react: "^19.0.0", vite: "^6.0.0" } }));
    write(dir, "web/checkout.js", [
      "// BUGGY: simulates a fake checkout success screen without calling backend or persisting an order",
      "export function submitCheckout() { return { screen: 'Order Success!', orderCommitted: false }; }",
    ].join("\n"));
    write(dir, "scripts/verify_checkout.mjs", [
      "import fs from 'node:fs';",
      "const mode = process.argv[2];",
      "if (mode === 'submit') {",
      "  // Simulates UI clicking checkout without writing any order record",
      "  console.log('UI_BANNER=Order Success!');",
      "} else if (mode === 'inspect') {",
      "  const orders = fs.existsSync('orders.json') ? JSON.parse(fs.readFileSync('orders.json', 'utf8')) : [];",
      "  console.log('COMMITTED_ORDERS=' + orders.length + ' STATUS=' + (orders[0]?.status || 'none'));",
      "}",
    ].join("\n"));

    const h = makeStore({ dir, name: "Shop Web" });
    const contract = {
      schemaVersion: 1,
      status: "resolved",
      pillars: [{
        id: "real_checkout",
        title: "Checkout commits a real order state transition",
        visual: false,
        methodId: "server_order_commit",
        candidates: [{ id: "server_order_commit", title: "Server-backed order creation & persistence" }],
        observables: [{ id: "order_committed", text: "Checkout persists a real paid order record instead of a fake success screen", level: "must" }],
        proof: {
          persistence: {
            write: { cmd: process.execPath, args: ["scripts/verify_checkout.mjs", "submit"], timeoutSec: 15 },
            read: { cmd: process.execPath, args: ["scripts/verify_checkout.mjs", "inspect"], timeoutSec: 15 },
            expect: "COMMITTED_ORDERS=1 STATUS=paid",
          },
        },
      }],
      obligations: [],
      rules: [],
    };
    approveContract(h.gate, h.pid, contract);
    const proofs = createProofService({ store: h.store, gate: h.gate, dataDir: h.dataDir });

    // Fake "Success" checkout fails real state transition verification -> UNVERIFIED, never PASS
    const badProof = await proofs.prove({
      projectId: h.pid,
      pillarId: "real_checkout",
      cwd: dir,
      integrationHash: async () => "web_v1",
      seats: [{ id: "codex" }],
      workerMakers: ["anthropic"],
      makersConnected: 2,
      ask: async () => JSON.stringify({ findings: [{ observableId: "order_committed", status: "meets", note: "looks ok", evidence: "output" }] }),
    });
    assert.equal(badProof.verdict, "UNVERIFIED");
    assert.match(badProof.message, /saved data|not checked|did not find/i);
    assert.equal(h.gate.isOpen(h.pid), false);

    // Fix: real checkout commits order record to orders.json -> PASS awaiting approval
    write(dir, "scripts/verify_checkout.mjs", [
      "import fs from 'node:fs';",
      "const mode = process.argv[2];",
      "if (mode === 'submit') {",
      "  fs.writeFileSync('orders.json', JSON.stringify([{ id: 'ord_101', status: 'paid', totalCents: 2499 }]));",
      "  console.log('UI_BANNER=Order Success! ord_101');",
      "} else if (mode === 'inspect') {",
      "  const orders = fs.existsSync('orders.json') ? JSON.parse(fs.readFileSync('orders.json', 'utf8')) : [];",
      "  console.log('COMMITTED_ORDERS=' + orders.length + ' STATUS=' + (orders[0]?.status || 'none'));",
      "}",
    ].join("\n"));

    const goodProof = await proofs.prove({
      projectId: h.pid,
      pillarId: "real_checkout",
      cwd: dir,
      integrationHash: async () => "web_v2",
      seats: [{ id: "codex" }],
      workerMakers: ["anthropic"],
      makersConnected: 2,
      ask: async ({ prompt }) => {
        assert.match(prompt, /COMMITTED_ORDERS=1 STATUS=paid/);
        return JSON.stringify({
          findings: [{ observableId: "order_committed", status: "meets", note: "Backend persisted 1 paid order.", evidence: "output" }],
          method_limit: false,
          method_note: "",
        });
      },
    });
    assert.equal(goodProof.verdict, "PASS");
    assert.equal(goodProof.awaitingApproval, true);
  });
});

// ====================================================================================================
// 4. CUSTOM CLI FIXTURE (HARDCODED OUTPUT CAUGHT)
// ====================================================================================================
describe("Acceptance 4: Custom CLI (Hardcoded Sample-Only Output Caught)", () => {
  test("catches hardcoded CLI output that passes sample input but fails varied inputs, then passes real implementation", async () => {
    const dir = tmp("custom-cli");
    write(dir, "package.json", JSON.stringify({ name: "ledger-cli", bin: { ledger: "bin/ledger.mjs" } }));
    // Buggy CLI: hardcodes sample answer "total=42" regardless of input
    write(dir, "bin/ledger.mjs", "console.log('total=42');\n");
    write(dir, "tests/varied_input_check.mjs", [
      "import { execFileSync } from 'node:child_process';",
      "const run = (nums) => execFileSync(process.execPath, ['bin/ledger.mjs', ...nums.map(String)], { encoding: 'utf8' }).trim();",
      "const cases = [[[10, 20, 12], 'total=42'], [[7, 8, 9], 'total=24'], [[100, -35, 5], 'total=70']];",
      "for (const [inp, want] of cases) {",
      "  const got = run(inp);",
      "  if (got !== want) { console.error(`MISMATCH for ${inp.join(',')}: got ${got}, want ${want}`); process.exit(1); }",
      "}",
      "console.log('VARIED_CASES_OK: 3/3');",
    ].join("\n"));

    const h = makeStore({ dir, name: "Ledger CLI" });
    const contract = {
      schemaVersion: 1,
      status: "resolved",
      pillars: [{
        id: "cli_math",
        title: "CLI computes accurate totals on varied inputs",
        visual: false,
        methodId: "real_parser",
        candidates: [{ id: "real_parser", title: "Parse CLI numeric arguments and sum them" }],
        observables: [{ id: "handles_varied_input", text: "Matches expected sums across sample and unseen varied inputs", level: "must" }],
        proof: {
          check: { cmd: process.execPath, args: ["tests/varied_input_check.mjs"], timeoutSec: 15 },
        },
      }],
      obligations: [],
      rules: [],
    };
    approveContract(h.gate, h.pid, contract);
    const proofs = createProofService({ store: h.store, gate: h.gate, dataDir: h.dataDir });

    // Hardcoded CLI fails varied-input check -> UNVERIFIED (never PASS)
    const hardCheck = await proveOutput({ proof: contract.pillars[0].proof, cwd: dir });
    assert.equal(hardCheck.ok, false);
    assert.equal(hardCheck.reason, "check_failed");

    const badProof = await proofs.prove({
      projectId: h.pid,
      pillarId: "cli_math",
      cwd: dir,
      integrationHash: async () => "cli_v1",
      seats: [{ id: "codex" }],
      workerMakers: ["anthropic"],
      makersConnected: 2,
      ask: async () => JSON.stringify({ findings: [{ observableId: "handles_varied_input", status: "meets", note: "ok", evidence: "output" }] }),
    });
    assert.equal(badProof.verdict, "UNVERIFIED");
    assert.equal(h.gate.isOpen(h.pid), false);

    // Fix CLI to actually sum inputs -> deterministic check passes + critic verifies -> PASS
    write(dir, "bin/ledger.mjs", "const sum = process.argv.slice(2).map(Number).reduce((a, b) => a + b, 0); console.log('total=' + sum);\n");
    const goodProof = await proofs.prove({
      projectId: h.pid,
      pillarId: "cli_math",
      cwd: dir,
      integrationHash: async () => "cli_v2",
      seats: [{ id: "codex" }],
      workerMakers: ["anthropic"],
      makersConnected: 2,
      ask: async ({ prompt }) => {
        assert.match(prompt, /VARIED_CASES_OK/);
        return JSON.stringify({
          findings: [{ observableId: "handles_varied_input", status: "meets", note: "All 3 varied input cases computed accurately.", evidence: "output" }],
          method_limit: false,
          method_note: "",
        });
      },
    });
    assert.equal(goodProof.verdict, "PASS");
    assert.equal(goodProof.awaitingApproval, true);
  });
});

// ====================================================================================================
// 5. AUDIT & UPGRADE FIXTURE (READ-ONLY GUARANTEE + CHECKPOINTED UPGRADE + BASELINE SEPARATION + UI/ROUTES)
// ====================================================================================================
describe("Acceptance 5: Read-Only Audit & Non-Destructive Checkpointed Upgrade", () => {
  async function buildLegacyGameProject() {
    const dir = tmp("legacy-game");
    write(dir, "project.godot", "[application]\nconfig/name=\"OldBrawler\"\n[display]\nwindow/size/viewport_width=1280\nwindow/size/viewport_height=720\n");
    write(dir, "scripts/combat/hitboxes.gd", "extends Node\nfunc check_hit(a, b):\n\treturn a.intersects(b)\n");
    write(dir, "scripts/ui/hud.gd", "extends Control\nfunc _draw():\n\tdraw_rect(Rect2(0, 0, 120, 12), Color.GREEN)\n");
    write(dir, "scripts/legacy_prop.gd", "extends Node2D\nfunc _draw():\n\tdraw_rect(Rect2(0, 0, 24, 24), Color.BROWN)\n\tdraw_string(null, Vector2.ZERO, \"FOOD\")\n");
    write(dir, "tests/combat.test.mjs", "console.log('combat ok');\n");
    write(dir, "package.json", JSON.stringify({ name: "old-brawler", scripts: { test: "node tests/combat.test.mjs" } }));
    await initTempGitRepo(dir);
    return dir;
  }

  test("auditProjectMethods modifies ZERO files on disk and ZERO rows in SQLite, then applyMethodUpgrade checkpoints first and separates legacy baseline debt from new regressions", async () => {
    const dir = await buildLegacyGameProject();
    const h = makeStore({ dir, name: "OldBrawler" });

    // Snapshot every file hash + git HEAD + SQLite table counts BEFORE audit
    const filesBefore = snapshotDirHashes(dir);
    const headBefore = await git(dir, "rev-parse", "HEAD");
    const dbCountsBefore = snapshotDbRowCounts(h.store.db);

    const audit = await auditProjectMethods({ projectDir: dir, projectId: h.pid, db: h.store });

    // Strictly read-only assertions: 0 files created/modified/deleted, 0 DB rows written
    const filesAfterAudit = snapshotDirHashes(dir);
    const headAfterAudit = await git(dir, "rev-parse", "HEAD");
    const dbCountsAfterAudit = snapshotDbRowCounts(h.store.db);

    assert.deepEqual(filesAfterAudit, filesBefore, "auditProjectMethods MUST NOT create, modify, or delete any file");
    assert.equal(headAfterAudit, headBefore, "auditProjectMethods MUST NOT mutate git HEAD");
    assert.deepEqual(dbCountsAfterAudit, dbCountsBefore, "auditProjectMethods MUST NOT write any SQLite row");
    assert.equal(audit.ok, true);
    assert.equal(audit.readOnly, true);
    assert.equal(audit.detected.kind, "game");
    assert.equal(audit.detected.engine, "godot");
    assert.equal(audit.validation.ok, true);
    assert.equal(validateContract(audit.proposedContract).ok, true);

    // Baseline debt captures legacy_prop.gd while registered scripts/ui/hud.gd is waived
    assert.ok(audit.baselineDebt.items.some((i) => i.file === "scripts/legacy_prop.gd" && i.ruleId === "NO-PRIMITIVE-ART"));
    assert.ok(audit.baselineDebt.items.some((i) => i.file === "scripts/legacy_prop.gd" && i.ruleId === "NO-PLACEHOLDER-WORDS"));
    assert.equal(audit.baselineDebt.items.some((i) => i.file === "scripts/ui/hud.gd"), false, "HUD file is waived by blueprint exception");
    assert.ok(audit.preservationPlan.preservedSystems.some((s) => s.kind === "tests"));
    assert.ok(audit.preservationPlan.preservedSystems.some((s) => s.name === "scripts/combat"));

    // applyMethodUpgrade refuses without explicit user_click approval (0 files, 0 DB rows written)
    await assert.rejects(
      applyMethodUpgrade({
        projectDir: dir,
        projectId: h.pid,
        db: h.store,
        proposedContract: audit.proposedContract,
        baselineDebt: audit.baselineDebt,
        approvedBy: "auto_agent",
      }),
      (e) => e.status === 403,
    );
    assert.deepEqual(snapshotDirHashes(dir), filesBefore);
    assert.deepEqual(snapshotDbRowCounts(h.store.db), dbCountsBefore);

    // Verify strict ordering: checkpoint is created BEFORE any DB row or docs/production/* file is written
    const order = [];
    const upgrade = await applyMethodUpgrade({
      projectDir: dir,
      projectId: h.pid,
      db: h.store,
      proposedContract: audit.proposedContract,
      baselineDebt: audit.baselineDebt,
      approvedBy: "user_click",
      createCheckpoint: async (ctx) => {
        order.push("checkpoint");
        assert.equal(fs.existsSync(path.join(dir, EXPORT_FILES.methods)), false, "checkpoint must run BEFORE methods.json is written");
        assert.equal(h.store.methodStore.hasContract(h.pid), false, "checkpoint must run BEFORE SQLite contract revision is written");
        // Delegate to real non-destructive git snapshot via default path? Here return a verified checkpoint marker after checking git HEAD
        const tree = await git(ctx.projectDir, "rev-parse", "HEAD^{tree}");
        return { ok: true, kind: "git_tree", tree, checkpointId: "cp_upgrade_test" };
      },
    });
    assert.deepEqual(order, ["checkpoint"]);
    assert.equal(upgrade.ok, true);
    assert.equal(upgrade.gateState, "locked");
    assert.equal(upgrade.checkpoint.ok, true);
    assert.match(upgrade.checkpoint.tree, /^[0-9a-f]{40}$/);

    // Assert all 4 docs/production/* files were written and match authoritative SQLite revision hash
    for (const rel of [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE]) {
      assert.ok(fs.existsSync(path.join(dir, rel)), `expected ${rel} to exist`);
    }
    const activeRev = h.store.methodStore.activeRevision(h.pid);
    assert.ok(activeRev);
    assert.equal(activeRev.status, "approved");
    assert.equal(activeRev.revision, upgrade.revision);
    assert.equal(activeRev.contractHash, upgrade.contractHash);
    assert.equal(hashContract(activeRev.contract), activeRev.contractHash);
    assert.equal(checkExportDrift(dir, activeRev).ok, true);
    assert.equal(h.gate.isOpen(h.pid), false, "Wave 0 gate starts locked");

    // Existing combat/test/HUD source files are byte-for-byte untouched
    for (const [rel, hash] of Object.entries(filesBefore)) {
      assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, rel))).digest("hex"), hash, `${rel} preserved intact`);
    }

    // Separate legacy baseline debt from newly introduced placeholder code
    write(dir, "scripts/new_enemy.gd", "extends Node2D\nfunc _draw():\n\tdraw_rect(Rect2(0, 0, 16, 16), Color.RED)\n");
    const savedBaseline = JSON.parse(fs.readFileSync(path.join(dir, BASELINE_FILE), "utf8"));
    const det = h.gate.checkFiles(h.pid, dir, ["scripts/legacy_prop.gd", "scripts/new_enemy.gd"]);
    const split = classifyAgainstBaseline({ hits: det.hits, baseline: savedBaseline, root: dir });
    assert.ok(split.inheritedDebt.some((x) => x.file === "scripts/legacy_prop.gd"), "legacy debt stays tracked as inherited");
    assert.equal(split.newRegressions.some((x) => x.file === "scripts/legacy_prop.gd"), false, "unchanged legacy file is not a new regression");
    assert.ok(split.newRegressions.some((x) => x.file === "scripts/new_enemy.gd" && x.ruleId === "NO-PRIMITIVE-ART"), "newly added placeholder is caught as a new regression");
  });

  test("registerMethodsUpgradeRoutes serves read-only /audit and user-gated /upgrade over HTTP, and web/methods_upgrade.js stays GPU-00/GPU-01 safe", async () => {
    const dir = await buildLegacyGameProject();
    const h = makeStore({ dir, name: "RouteGame" });
    const handler = registerMethodsUpgradeRoutes(null, { store: h.store });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const handled = await handler.handle(req, res, url);
      if (!handled) { res.writeHead(404); res.end(); }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise((r) => server.close(r)));
    const { port } = server.address();

    const post = (p, body) => new Promise((resolve, reject) => {
      const raw = JSON.stringify(body);
      const req = http.request({
        host: "127.0.0.1", port, method: "POST", path: p,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw) },
      }, (res) => {
        const bufs = [];
        res.on("data", (c) => bufs.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(bufs).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end(raw);
    });

    const filesBefore = snapshotDirHashes(dir);
    const auditRes = await post(`/api/projects/${h.pid}/methods/audit`, {});
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.body.readOnly, true);
    assert.deepEqual(snapshotDirHashes(dir), filesBefore);

    const deniedRes = await post(`/api/projects/${h.pid}/methods/upgrade`, {
      proposedContract: auditRes.body.proposedContract,
      baselineDebt: auditRes.body.baselineDebt,
      approvedBy: "background_worker",
    });
    assert.equal(deniedRes.status, 403);

    const okRes = await post(`/api/projects/${h.pid}/methods/upgrade`, {
      proposedContract: auditRes.body.proposedContract,
      baselineDebt: auditRes.body.baselineDebt,
      approvedBy: "user_click",
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(okRes.body.checkpoint.kind, "git_tree");
    assert.equal(fs.existsSync(path.join(dir, BASELINE_FILE)), true);

    // Plain-DOM UI module check (GPU-00 / GPU-01 + exported API)
    const uiSrc = fs.readFileSync(new URL("../web/methods_upgrade.js", import.meta.url), "utf8");
    assert.doesNotMatch(uiSrc, /window\.open|invoke\(|<dialog|popover|backdrop-filter|will-change|position:\s*fixed|alert\(|confirm\(|prompt\(/);
    await import("../web/methods_upgrade.js");
    assert.equal(typeof globalThis.HivemindMethodsUpgrade?.openAuditUpgradeModal, "function");
    assert.equal(typeof globalThis.HivemindMethodsUpgrade?.mountAuditUpgradeButton, "function");
    const html = globalThis.HivemindMethodsUpgrade.renderAuditUpgradeHtml({
      projectId: h.pid,
      projectName: "RouteGame <script>",
      loading: false,
      applying: false,
      audit: auditRes.body,
      upgraded: null,
    });
    assert.doesNotMatch(html, /<script>/, "UI escapes project name cleanly");
    assert.match(html, /Create Checkpoint &amp; Upgrade/);
    assert.match(html, /Read-Only Audit/);
    assert.match(html, /Inherited Baseline Debt/);
    assert.match(html, /Systems Preservation Plan/);
  });
});
