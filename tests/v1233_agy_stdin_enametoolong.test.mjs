// v1.2.33: "Queen Bee unavailable: spawn ENAMETOOLONG" - agy (Gemini 4 Neon / Google Claude) used to receive the whole
// Queen / Fast Coordinator prompt on its command line (`-p <prompt>`) and a long prompt overflowed the Windows
// 32,767-char command line. Prompts now ride on stdin (agy --input-format text) or, for CLIs that cannot read stdin
// (Copilot -p, Aider, OpenCode), a private temp prompt file. Every model a user can pick for the Fast Coordinator or
// Scout slot is checked: right provider / runner, one canonical --model / --effort pair, tiny argv, read-only enforced.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildAgyArgs, agyStdinLine, agyModelId, resolveAgyModel, buildRunInvocation, buildClaudeArgs, buildCodexArgs, buildCopilotArgs,
  buildGenericArgs, startRun, argvLength, ARGV_PROMPT_MAX, NO_EFFORT,
} from "../server/runners.mjs";
import { PROVIDER_CATALOG, buildModelCatalog } from "../server/discovery.mjs";
import { buildRouterState, pickCoordinator, pickScout } from "../server/router.mjs";
import { normalizeTaskModels } from "../server/state_store.mjs";
import { scoutModelOptions } from "../web/settings_modal.js";

const tmpRoot = () => fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-v1233-"));
const BIG = (n) => `SYSTEM RULES\n${"Queen context line with history and project notes. ".repeat(Math.ceil(n / 51))}`.slice(0, n);
const valueOf = (args, flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };

/** Every provider seat, installed and enabled (synthetic: binPath is a placeholder, never spawned here). */
const PROVIDERS = () => {
  const out = {};
  for (const [id, c] of Object.entries(PROVIDER_CATALOG)) {
    out[id] = { id, ...c, capabilities: [...c.capabilities], available: true, binPath: c.runner === "local" ? undefined : `${id}-cli` };
    if (c.runner === "local") { out[id].baseUrl = id === "ollama" ? "http://127.0.0.1:11434" : "http://127.0.0.1:1234"; out[id].models = [`${id}-demo-7b`]; out[id].localKind = c.local; }
  }
  return out;
};
const PRIOS = Object.fromEntries(Object.keys(PROVIDER_CATALOG).map((id) => [id, "normal"])); // nothing on SAVE
const routerState = () => buildRouterState({ providers: PROVIDERS(), priorities: PRIOS, order: Object.keys(PROVIDER_CATALOG), protocol: "normal" });
const EFFORT_CHOICES = [null, "low", "medium", "high", "xhigh"]; // Settings › Effort: "Model default" + Low..Extra

/** Mirror runQueenUnlocked / runWorkers -> startRun: the effective model / effort for a slot pick. */
const effective = (pick, provider) => ({ model: pick.model || provider.model || "", effort: pick.effort || (pick.coordinator ? NO_EFFORT : provider.effort || "medium") });

/** No agy pair may disagree: the --effort value equals the model id's own suffix (or is absent for suffix-less ids). */
function assertAgyPairOk(args, label) {
  const id = valueOf(args, "--model");
  const eff = valueOf(args, "--effort");
  const suf = /-(low|medium|high|xhigh)$/.exec(id || "");
  if (suf) assert.equal(eff, suf[1], `${label}: --model ${id} must pair with --effort ${suf[1]} (got ${eff})`);
  else assert.equal(eff, undefined, `${label}: suffix-less ${id} must not get --effort`);
  if (/^(claude|gemini-4-carbon)/.test(id || "")) assert.notEqual(suf?.[1], "xhigh", `${label}: ${id} tops out at high`);
}

describe("v1.2.33 agy prompt over stdin (no ENAMETOOLONG)", () => {
  test("a 60,000-char Queen / Fast Coordinator prompt: tiny argv, --input-format stream-json (v2.4.1), full prompt on stdin", () => {
    const prompt = BIG(60000);
    for (const id of ["gemini", "gclaude"]) {
      const provider = { id, ...PROVIDER_CATALOG[id], binPath: "agy" };
      const inv = buildRunInvocation({ provider, fullPrompt: prompt, model: provider.model, effort: "medium", readOnly: true });
      assert.equal(inv.stdinText, agyStdinLine(prompt), `${id}: the whole prompt is piped over stdin as one NDJSON user event`);
      assert.equal(JSON.parse(inv.stdinText).message.content.length, 60000);
      assert.ok(inv.stdinText.endsWith("}\n") && inv.stdinText.split("\n").length === 2, `${id}: exactly one NDJSON line`);
      assert.equal(inv.promptFile, null);
      assert.equal(valueOf(inv.args, "--input-format"), "stream-json");
      assert.equal(valueOf(inv.args, "--output-format"), "stream-json");
      assert.ok(!inv.args.includes("-p") && !inv.args.includes("--print"), `${id}: never -p <prompt>`);
      assert.ok(!inv.args.some((a) => a.includes("Queen context line")), `${id}: no prompt text on argv`);
      assert.ok(argvLength("agy.exe", inv.args) < 500, `${id}: argv ${argvLength("agy.exe", inv.args)} chars`);
      assert.ok(!inv.args.includes("--dangerously-skip-permissions"), `${id}: read-only`);
      assertAgyPairOk(inv.args, id);
    }
    // the legacy `prompt` argument is accepted but never placed on argv
    const a = buildAgyArgs({ prompt: "-starts-with-dash " + BIG(40000), model: "gemini-4-neon", effort: "low", readOnly: true });
    assert.ok(argvLength("agy.exe", a) < 500 && !a.some((x) => x.includes("starts-with-dash")));
  });

  test("startRun really spawns agy with a 60,000-char prompt: no ENAMETOOLONG, stdin carries every char", async () => {
    const dir = tmpRoot();
    try {
      const report = path.join(dir, "report.json");
      const script = path.join(dir, "fake_agy.mjs");
      fs.writeFileSync(script, `import fs from "node:fs";
let input = ""; process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const argv = process.argv.slice(2);
  const ev = JSON.parse(input.trim());
  const content = ev.message.content;
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv, argvChars: argv.join(" ").length, event: ev.event, role: ev.message.role, stdinChars: content.length, tail: content.slice(-24) }));
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "c-demo", status: "SUCCESS", response: "OK " + content.length } }) + "\\n");
});\n`);
      const shim = path.join(dir, process.platform === "win32" ? "agy.cmd" : "agy");
      if (process.platform === "win32") fs.writeFileSync(shim, `@ECHO off\r\nnode "%~dp0\\fake_agy.mjs" %*\r\n`);
      else { fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`); fs.chmodSync(shim, 0o755); }
      const prompt = BIG(60000 - 10) + "END-MARKER";
      const provider = { id: "gemini", ...PROVIDER_CATALOG.gemini, binPath: shim };
      const run = startRun({ provider, prompt, cwd: dir, model: "gemini-4-neon", effort: "medium", readOnly: true });
      const res = await run.promise;
      assert.equal(res.error, null, `spawn error: ${res.error}`);
      assert.doesNotMatch(String(res.error || "") + res.stderr, /ENAMETOOLONG/);
      assert.equal(res.code, 0);
      const r = JSON.parse(fs.readFileSync(report, "utf8"));
      assert.equal(r.stdinChars, 60000, "the full prompt arrived on stdin");
      assert.equal(r.event, "user"); assert.equal(r.role, "user");
      assert.ok(r.tail.endsWith("END-MARKER"));
      assert.ok(r.argvChars < 500, `argv ${r.argvChars} chars`);
      assert.deepEqual(r.argv.slice(0, 2), ["--input-format", "stream-json"]);
      assert.match(res.text, /OK 60000/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("--model and --effort always agree (agy rejects mismatched pairs)", () => {
    const cases = [
      ["gemini-4-neon-medium", "low", "gemini-4-neon-medium", "medium"],
      ["claude-opus-5-5", "xhigh", "claude-opus-5-5-high", "high"],
      ["claude-opus-5-5", "max", "claude-opus-5-5-high", "high"],
      ["gemini-4-neon", "max", "gemini-4-neon-xhigh", "xhigh"],
      ["gemini-4-carbon", "xhigh", "gemini-4-carbon-high", "high"],
      ["gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh", "xhigh"],
      ["claude-sonnet-5-5-low", "high", "claude-sonnet-5-5-low", "low"],
      ["gemini-4-neon", NO_EFFORT, "gemini-4-neon-medium", "medium"],
      ["gemini-4-neon", undefined, "gemini-4-neon-medium", "medium"],
      ["", "low", "gemini-4-neon-low", "low"],
    ];
    for (const [model, effort, id, eff] of cases) {
      const a = buildAgyArgs({ model, effort, readOnly: true });
      assert.equal(valueOf(a, "--model"), id, `${model}/${effort}`);
      assert.equal(valueOf(a, "--effort"), eff, `${model}/${effort}`);
      assert.deepEqual(resolveAgyModel(model, effort), { model: id, effort: eff });
      assert.equal(agyModelId(model, effort), id);
      assertAgyPairOk(a, `${model}/${effort}`);
    }
    const orch = buildAgyArgs({ model: "gemini-pro-orchestrator", effort: "high", readOnly: true });
    assert.equal(valueOf(orch, "--model"), "gemini-pro-orchestrator");
    assert.ok(!orch.includes("--effort"), "orchestrator ids have no effort variants: no --effort flag");
  });

  test("claude / codex / qwen keep the prompt on stdin; Haiku never gets --effort; codex max -> xhigh, o4-mini <= high", () => {
    const prompt = BIG(50000);
    for (const runner of ["claude", "codex", "qwen"]) {
      const inv = buildRunInvocation({ provider: { id: runner, runner, cli: runner }, fullPrompt: prompt, model: "", effort: "medium", readOnly: true });
      assert.equal(inv.stdinText, prompt, runner);
      assert.ok(argvLength(runner, inv.args) < 4000, runner);
    }
    const h = buildClaudeArgs({ model: "claude-haiku-4-5", effort: "xhigh", readOnly: true, emptyMcpConfig: null });
    assert.ok(!h.includes("--effort"), "Haiku 4.5 has no effort control");
    const s = buildClaudeArgs({ model: "claude-sonnet-5-5", effort: "xhigh", readOnly: true, emptyMcpConfig: null });
    assert.equal(valueOf(s, "--effort"), "xhigh");
    const cmax = buildCodexArgs({ model: "gpt-6.3-astra", effort: "max", readOnly: true });
    assert.ok(cmax.includes('model_reasoning_effort="xhigh"') && valueOf(cmax, "-s") === "read-only");
    const o4 = buildCodexArgs({ model: "o4-mini", effort: "xhigh", readOnly: true });
    assert.ok(o4.includes('model_reasoning_effort="high"'));
    const resumed = buildCodexArgs({ model: "gpt-6.2-sol", effort: "low", readOnly: true, resume: "t1" });
    assert.ok(resumed.includes('sandbox_mode="read-only"'));
  });

  test("Copilot / Aider / OpenCode: a long prompt goes to a temp file (cleaned up), never argv; short prompts unchanged", () => {
    const dir = tmpRoot();
    try {
      const prompt = BIG(50000);
      const cases = [
        [{ id: "copilot", runner: "copilot", cli: "copilot" }, (a, f) => valueOf(a, "--add-dir") === f.dir && valueOf(a, "-p").includes(f.file)],
        [{ id: "aider", runner: "generic", cli: "aider" }, (a, f) => valueOf(a, "--message-file") === f.file && !a.includes("--message")],
        [{ id: "opencode", runner: "generic", cli: "opencode" }, (a, f) => valueOf(a, "--file") === f.file],
      ];
      for (const [provider, shape] of cases) {
        const inv = buildRunInvocation({ provider, fullPrompt: prompt, model: "", readOnly: true, tmpDir: dir });
        assert.ok(inv.promptFile, `${provider.id}: temp prompt file`);
        assert.equal(fs.readFileSync(inv.promptFile.file, "utf8"), prompt, `${provider.id}: file holds the whole prompt`);
        assert.ok(shape(inv.args, inv.promptFile), `${provider.id}: ${JSON.stringify(inv.args)}`);
        assert.ok(!inv.args.some((a) => a.includes("Queen context line")), `${provider.id}: no prompt text on argv`);
        assert.ok(argvLength(provider.id, inv.args) < 4000, `${provider.id}: argv ${argvLength(provider.id, inv.args)}`);
        assert.equal(inv.stdinText, null);
        inv.promptFile.cleanup();
        assert.ok(!fs.existsSync(inv.promptFile.dir), `${provider.id}: temp dir removed`);
        inv.promptFile.cleanup(); // idempotent
        const short = buildRunInvocation({ provider, fullPrompt: "hi", model: "", readOnly: false, tmpDir: dir });
        assert.equal(short.promptFile, null, `${provider.id}: short prompt stays inline`);
      }
      assert.deepEqual(fs.readdirSync(dir), [], "no temp prompt files left behind");
      assert.equal(ARGV_PROMPT_MAX <= 6000, true, "stays under cmd.exe's 8,191-char line");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("read-only enforcement per CLI", () => {
    assert.ok(buildCopilotArgs({ prompt: "p", readOnly: true }).includes("--deny-tool=write"));
    assert.ok(buildCopilotArgs({ prompt: "p", readOnly: true }).includes("--deny-tool=shell"));
    assert.ok(!buildCopilotArgs({ prompt: "p", readOnly: true }).includes("--allow-all-tools"));
    assert.ok(buildCopilotArgs({ prompt: "p", readOnly: false }).includes("--allow-all-tools"));
    assert.ok(buildGenericArgs("aider", { prompt: "p", readOnly: true }).includes("--dry-run"));
    assert.ok(!buildGenericArgs("aider", { prompt: "p", readOnly: false }).includes("--dry-run"));
    assert.equal(valueOf(buildGenericArgs("opencode", { prompt: "p", readOnly: true }), "--agent"), "plan");
    assert.ok(!buildGenericArgs("opencode", { prompt: "p", readOnly: false }).includes("--agent"));
  });
});

describe("v1.2.33 ALL-MODELS MATRIX: every Fast Coordinator & Scout choice", () => {
  const catalog = buildModelCatalog(PROVIDERS());
  const choices = catalog.flatMap((g) => g.models.map((m) => ({ ...m, group: g.cli })));
  // plus the slot ids a user can reach outside the dropdown groups: the Fable Queen seat and the "best local" alias
  const extra = [{ providerId: "fable", model: "claude-fable-5-2", group: "claude" }, { providerId: "local", model: "", group: "local" }];

  test("the catalog covers every provider seat", () => {
    const pids = new Set(choices.map((c) => c.providerId));
    for (const id of ["claude", "gclaude", "gemini", "codex", "qwen", "copilot", "aider", "opencode", "ollama", "lmstudio"]) assert.ok(pids.has(id), `${id} selectable`);
    assert.ok(choices.length >= 25, `${choices.length} models`);
  });

  for (const slotName of ["coordinator", "scout"]) {
    test(`${slotName}: persist + reload, right runner, valid args, argv < 4,000 chars on a 50,000-char prompt, read-only`, async () => {
      const dir = tmpRoot();
      const pending = [];
      try {
        const st = routerState();
        const prompt = BIG(50000);
        let checked = 0;
        for (const c of [...choices, ...extra]) {
          for (const effort of EFFORT_CHOICES) {
            const label = `${slotName} ${c.providerId}::${c.model || "default"} @${effort ?? "default"}`;
            // Settings: <option value="pid::model"> -> persist -> normalize (strict) -> reload re-selects the same option
            const key = `${c.providerId}::${c.model || ""}`;
            const [providerId, ...rest] = key.split("::");
            const saved = normalizeTaskModels({ [slotName]: { providerId, model: rest.join("::"), effort } }, { strict: true });
            const slot = saved[slotName];
            assert.deepEqual(slot, { providerId: c.providerId, model: c.model || "", effort }, `${label}: persisted`);
            const reloaded = normalizeTaskModels(JSON.parse(JSON.stringify(saved)), { strict: true })[slotName];
            assert.deepEqual(reloaded, slot, `${label}: reload`);
            if (c.providerId !== "local" && c.providerId !== "fable") assert.match(scoutModelOptions(catalog, reloaded), new RegExp(`value="${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" selected`), `${label}: dropdown re-selects`);

            const pick = slotName === "coordinator" ? pickCoordinator(st, slot) : pickScout(st, slot);
            assert.ok(pick.ok, `${label}: ${pick.reason}`);
            const provider = pick.provider;
            // (a) right provider / runner: a gemini-* / gpt-* / qwen id never lands on claude.exe and vice versa
            const expectRunner = c.providerId === "local" ? "local" : PROVIDER_CATALOG[c.providerId === "fable" ? "fable" : c.providerId]?.runner ?? "local";
            if (slotName === "scout" && c.providerId === "fable") assert.notEqual(provider.id, "fable", `${label}: Scout never takes the Queen-only seat`);
            else assert.equal(provider.runner, expectRunner, `${label}: runner`);
            const { model, effort: eff } = effective(pick, provider);
            if (provider.runner === "claude") assert.ok(!model || /^claude-/.test(model), `${label}: claude.exe got ${model}`);
            if (/^(gemini|gpt|o\d|qwen)/.test(model)) assert.notEqual(provider.runner, "claude", `${label}: ${model} on claude.exe`);
            if (provider.runner === "local") {
              // local seats: HTTP POST body, no argv at all - startRun must accept it without throwing
              const r = startRun({ provider, prompt, model, effort: eff, readOnly: true, fetchImpl: async () => { throw new Error("offline (test)"); } });
              assert.equal(r.pid, null);
              pending.push(r.promise.then((res) => assert.equal(res.ok, false, `${label}: offline fetch reported, not thrown`)));
              checked++; continue;
            }
            // (b)-(d) the exact invocation startRun spawns
            const inv = buildRunInvocation({ provider, fullPrompt: prompt, model, effort: eff, readOnly: true, tmpDir: dir });
            try {
              const argv = argvLength(provider.binPath, inv.args);
              assert.ok(argv < 4000, `${label}: argv ${argv} chars`);
              assert.ok(!inv.args.some((a) => a.includes("Queen context line")), `${label}: prompt text on argv`);
              assert.ok(inv.stdinText === prompt || (provider.runner === "agy" && inv.stdinText === agyStdinLine(prompt)) || (inv.promptFile && fs.readFileSync(inv.promptFile.file, "utf8") === prompt), `${label}: prompt delivered whole`);
              const m = valueOf(inv.args, "--model") ?? valueOf(inv.args, "-m");
              switch (provider.runner) {
                case "agy":
                  assertAgyPairOk(inv.args, label);
                  assert.equal(valueOf(inv.args, "--input-format"), "stream-json");
                  assert.ok(!inv.args.includes("--dangerously-skip-permissions"), `${label}: read-only`);
                  break;
                case "claude":
                  assert.equal(m, model || "claude-opus-5-5");
                  if (/^claude-haiku-/.test(m) || eff === NO_EFFORT) assert.ok(!inv.args.includes("--effort"), `${label}: no --effort`);
                  else assert.ok(["low", "medium", "high", "xhigh", "max"].includes(valueOf(inv.args, "--effort")), label);
                  assert.ok(inv.args.includes("--strict-mcp-config") && valueOf(inv.args, "--tools") === "Read,Grep,Glob", `${label}: read-only tools`);
                  assert.ok(!inv.args.includes("--dangerously-skip-permissions"), `${label}: read-only`);
                  break;
                case "codex": {
                  assert.equal(valueOf(inv.args, "-s"), "read-only", `${label}: sandbox`);
                  const re = /model_reasoning_effort="(\w+)"/.exec(inv.args.join(" "))?.[1];
                  assert.ok(["low", "medium", "high", "xhigh"].includes(re), `${label}: effort ${re}`);
                  if (/^o\d/.test(m)) assert.notEqual(re, "xhigh", label);
                  break;
                }
                case "qwen": assert.ok(!inv.args.includes("--yolo"), `${label}: read-only`); break;
                case "copilot": assert.ok(inv.args.includes("--deny-tool=write") && !inv.args.includes("--allow-all-tools"), `${label}: read-only`); break;
                case "generic":
                  if (provider.cli === "aider") assert.ok(inv.args.includes("--dry-run"), `${label}: read-only`);
                  if (provider.cli === "opencode") assert.equal(valueOf(inv.args, "--agent"), "plan", `${label}: read-only`);
                  break;
                default: assert.fail(`${label}: unexpected runner ${provider.runner}`);
              }
              if (model && provider.runner !== "agy") assert.equal(m, model, `${label}: model flag`);
            } finally { inv.promptFile?.cleanup(); }
            checked++;
          }
        }
        assert.ok(checked >= (choices.length + extra.length) * EFFORT_CHOICES.length - 1, `${checked} combinations`);
        assert.deepEqual(fs.readdirSync(dir), [], "every temp prompt file cleaned up");
        await Promise.all(pending);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
});
