import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ACCOUNT_ENV_VARS,
  createAccountStore,
  envForAccount,
  combineMachineQuotas,
} from "../server/account_pool.mjs";
import { EXTRA_CLI_SPECS, getExtraCliSpec, extraCliPromptMaxBytes } from "../server/extra_clis.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hmd-accounts-"));
}

test("ACCOUNT_ENV_VARS maps every provider to its isolated config-dir var", () => {
  assert.deepEqual({ ...ACCOUNT_ENV_VARS }, {
    claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", opencode: "XDG_CONFIG_HOME",
    cursor: "CURSOR_CONFIG_DIR", grok: "GROK_CONFIG_DIR", agy: "ANTIGRAVITY_HOME",
  });
  assert.ok(Object.isFrozen(ACCOUNT_ENV_VARS));
});

test("add / list / getActive / setActive / remove", () => {
  const dir = tmpDir();
  const store = createAccountStore({ dataDir: dir, now: () => 42 });
  const a = store.add({ provider: "claude", label: "  Work  ", configDir: path.join(dir, "c1") });
  const b = store.add({ provider: "claude", label: "x".repeat(80), configDir: path.join(dir, "c2") });
  const c = store.add({ provider: "codex", label: "Main", configDir: path.join(dir, "x1") });
  assert.equal(a.label, "Work");
  assert.equal(b.label.length, 40);
  assert.equal(a.createdAt, 42);
  assert.deepEqual(Object.keys(a).sort(), ["active", "configDir", "createdAt", "id", "label", "provider"]);
  assert.equal(store.list().length, 3);
  assert.equal(store.list({ provider: "claude" }).length, 2);
  assert.equal(store.getActive("claude").id, a.id);
  assert.equal(store.getActive("codex").id, c.id);
  store.setActive("claude", b.id);
  assert.equal(store.getActive("claude").id, b.id);
  assert.equal(store.list({ provider: "claude" }).filter((r) => r.active).length, 1);
  assert.throws(() => store.setActive("codex", b.id), /not found/);
  assert.throws(() => store.add({ provider: "nope", configDir: path.join(dir, "z") }), /unknown provider/);
  assert.equal(store.remove(b.id), true);
  assert.equal(store.remove(b.id), false);
  assert.equal(store.getActive("claude"), null, "removing the active account never auto-promotes another");
  // mutating returned records does not touch the store
  store.list()[0].label = "hacked";
  assert.notEqual(store.list()[0].label, "hacked");
});

test("duplicate configDir per provider is rejected; other providers may share it", () => {
  const dir = tmpDir();
  const store = createAccountStore({ dataDir: dir });
  const cfg = path.join(dir, "shared");
  store.add({ provider: "claude", label: "A", configDir: cfg });
  assert.throws(() => store.add({ provider: "claude", label: "B", configDir: cfg + path.sep }), /already uses/);
  assert.doesNotThrow(() => store.add({ provider: "codex", label: "C", configDir: cfg }));
});

test("UNC, relative and empty configDir paths are rejected", () => {
  const store = createAccountStore({ dataDir: tmpDir() });
  assert.throws(() => store.add({ provider: "claude", configDir: "\\\\server\\share\\cfg" }), /UNC/);
  assert.throws(() => store.add({ provider: "claude", configDir: "//server/share/cfg" }), /UNC/);
  assert.throws(() => store.add({ provider: "claude", configDir: "relative/cfg" }), /absolute/);
  assert.throws(() => store.add({ provider: "claude", configDir: "" }), /required/);
});

test("persists across reload and never stores secrets", () => {
  const dir = tmpDir();
  const s1 = createAccountStore({ dataDir: dir });
  const a = s1.add({ provider: "grok", label: "G", configDir: path.join(dir, "g"), token: "sk-secret", apiKey: "k" });
  const b = s1.add({ provider: "grok", label: "H", configDir: path.join(dir, "h") });
  s1.setActive("grok", b.id);
  const raw = fs.readFileSync(path.join(dir, "accounts.json"), "utf8");
  assert.doesNotMatch(raw, /sk-secret|apiKey|token|password/i);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "atomic write leaves no temp files");
  const s2 = createAccountStore({ dataDir: dir });
  assert.deepEqual(s2.list(), s1.list());
  assert.equal(s2.getActive("grok").id, b.id);
  assert.equal(s2.list().find((r) => r.id === a.id).label, "G");
});

test("autoRotate is off by default and requires tosAcknowledged", () => {
  const dir = tmpDir();
  const store = createAccountStore({ dataDir: dir });
  assert.deepEqual(store.getPolicy("claude"), { autoRotate: false, tosAcknowledged: false });
  assert.throws(() => store.setPolicy("claude", { autoRotate: true }), /tosAcknowledged/);
  assert.deepEqual(store.setPolicy("claude", { autoRotate: true, tosAcknowledged: true }), { autoRotate: true, tosAcknowledged: true });
  assert.deepEqual(store.getPolicy("codex"), { autoRotate: false, tosAcknowledged: false }, "opt-in is per provider");
  assert.equal(createAccountStore({ dataDir: dir }).getPolicy("claude").autoRotate, true);
  // a hand-edited file cannot enable autoRotate without the acknowledgement
  fs.writeFileSync(path.join(dir, "accounts.json"), JSON.stringify({ accounts: [], policy: { codex: { autoRotate: true } } }));
  assert.equal(createAccountStore({ dataDir: dir }).getPolicy("codex").autoRotate, false);
});

test("envForAccount clones baseEnv and never mutates inputs or process.env", () => {
  const dir = tmpDir();
  const store = createAccountStore({ dataDir: dir });
  const acct = store.add({ provider: "codex", label: "X", configDir: path.join(dir, "codex-a") });
  const base = Object.freeze({ PATH: "/bin", CODEX_HOME: "old" });
  const before = process.env.CODEX_HOME;
  const env = envForAccount(acct, base);
  assert.notEqual(env, base);
  assert.equal(env.CODEX_HOME, acct.configDir);
  assert.equal(env.PATH, "/bin");
  assert.equal(base.CODEX_HOME, "old");
  assert.equal(process.env.CODEX_HOME, before);
  assert.deepEqual(envForAccount({ ...acct, provider: "agy" }), { ANTIGRAVITY_HOME: acct.configDir });
  assert.throws(() => envForAccount({ provider: "claude", configDir: "\\\\srv\\x" }), /configDir/);
  assert.throws(() => envForAccount({ provider: "bogus", configDir: acct.configDir }), /invalid account/);
});

test("combineMachineQuotas aggregates fresh machines and flags stale ones", () => {
  const now = () => 10_000_000;
  const out = combineMachineQuotas([
    { machineId: "m1", label: "Desk", updatedAt: 10_000_000 - 1000,
      providers: { claude: { weeklyPct: 40, fiveHourPct: 70, activeBees: 2 }, codex: { weeklyPct: 10, fiveHourPct: 5, activeBees: 1 } } },
    { machineId: "m2", label: "Laptop", updatedAt: 10_000_000 - 2000,
      providers: { claude: { weeklyPct: 65, fiveHourPct: 20, activeBees: 3 } } },
    { machineId: "m3", label: "Old", updatedAt: 10_000_000 - 40 * 60 * 1000, // v2.4.2 R2-M8: one shared 30-minute freshness window
      providers: { claude: { weeklyPct: 99, fiveHourPct: 99, activeBees: 9 } } },
  ], { now });
  assert.equal(out.claude.advisory, true);
  assert.equal(out.claude.maxWeeklyPct, 65);
  assert.equal(out.claude.maxFiveHourPct, 70);
  assert.equal(out.claude.totalActiveBees, 5);
  assert.equal(out.claude.freshCount, 2);
  assert.equal(out.claude.staleCount, 1);
  assert.equal(out.claude.machines.length, 3);
  assert.equal(out.claude.machines.find((m) => m.machineId === "m3").stale, true);
  assert.equal(out.claude.machines.find((m) => m.machineId === "m1").stale, false);
  assert.equal(out.codex.totalActiveBees, 1);
  assert.equal(out.codex.advisory, true);
  assert.deepEqual(combineMachineQuotas(null), {});
  const custom = combineMachineQuotas([{ machineId: "a", updatedAt: 0, providers: { grok: { weeklyPct: 5 } } }], { now: () => 100, staleMs: 50 });
  assert.equal(custom.grok.staleCount, 1);
  assert.equal(custom.grok.maxWeeklyPct, null);
});

test("EXTRA_CLI_SPECS covers opencode, cursor, grok with honest conservative descriptors", () => {
  assert.deepEqual(Object.keys(EXTRA_CLI_SPECS).sort(), ["cursor", "grok", "opencode"]);
  assert.ok(Object.isFrozen(EXTRA_CLI_SPECS));
  for (const [id, spec] of Object.entries(EXTRA_CLI_SPECS)) {
    assert.ok(Object.isFrozen(spec));
    assert.equal(spec.id, id);
    assert.equal(spec.supportsQuotaReadout, false);
    assert.equal(spec.experimental, true);
    assert.equal(spec.requiresSpike, true);
    assert.equal(spec.stdinMode, "pipe");
    assert.ok(Number.isFinite(spec.promptMaxBytes) && spec.promptMaxBytes > 0);
    assert.ok(Array.isArray(spec.binaries) && spec.binaries.length > 0);
    assert.equal(typeof spec.supportsJsonStream, "boolean");
    assert.equal(getExtraCliSpec(id), spec);
    assert.equal(extraCliPromptMaxBytes(id), spec.promptMaxBytes);

    const prompt = "summarize the repo";
    const ro = spec.buildReadOnlyArgs(prompt);
    const wk = spec.buildWorkerArgs(prompt, { model: "some-model-1", cwd: os.tmpdir() });
    for (const inv of [ro, wk]) {
      assert.ok(Array.isArray(inv.args));
      assert.ok(inv.args.every((a) => typeof a === "string"));
      assert.notEqual(inv.shell, true);
      assert.equal(inv.shell, false);
      assert.equal(inv.stdin, prompt);
      assert.ok(!inv.args.includes(prompt), "prompt is piped over stdin, never on argv");
    }
    assert.ok(wk.args.includes("some-model-1"));
    assert.equal(wk.cwd, os.tmpdir());
    assert.throws(() => spec.buildWorkerArgs(prompt, { model: "bad model; rm -rf" }), /invalid model/);
    assert.throws(() => spec.buildReadOnlyArgs("x".repeat(spec.promptMaxBytes + 1)), /exceeds/);
    assert.throws(() => spec.buildReadOnlyArgs(null), /string/);
  }
  assert.equal(extraCliPromptMaxBytes("grok"), 48 * 1024);
  assert.equal(extraCliPromptMaxBytes("cursor"), 48 * 1024);
  assert.equal(extraCliPromptMaxBytes("opencode"), 128 * 1024);
  assert.equal(getExtraCliSpec("nope"), null);
  assert.equal(extraCliPromptMaxBytes("toString"), null);
});
