// v1.2.26 Round 3 deep audit: regression + stress tests for every Round 3 item.
//  R3-1  Stream scrubber holds only the trailing CREDENTIAL-character run (CJK / no-space text streams live), Bearer
//        needs a real token, and a non-text event never releases a held half-key (softFlush)
//  R3-2  Antigravity workspaces (~/.gemini/antigravity/{scratch,playground}/<name>) are valid MAIN project folders
//  R3-3  Folder checks refuse 8.3 names, ADS, loopback UNC / admin shares and device paths, and re-check real paths
//  R3-4  Live Sync: a failed listing never seeds or prunes a folder; transient per-file errors are retried
//  R3-5  Scheduler: run timeout releases runningIds; cron scans days first (Feb 30 instant null, Feb 29 found)
//  R3-6  cleanVizPath refuses //host and /\host network paths
//  R3-7  Updater: in-flight check keyed by repo, force honoured, only the newest request writes the cache
//  R3-8  FlexDock: a vanished drop target is a no-op + notice; a saved profile with bad sizes is repaired, not discarded
//  R3-9  Checkpoint Undo: restore before delete, per-file retry, partial result instead of 500, busy / double refusal
//  R3-10 Races: Chrome kill awaited before relaunch, Stop hold kept when a card answer / retry is queued, async kill
// Every StateStore gets an explicit temp { dataDir, swarmStatePath }; nothing touches %APPDATA% or ~/.gemini (the
// Antigravity tests pass a temp `home`). Child processes are hidden (windowsHide). Fully headless.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { StateStore, sensitiveFolderReason, unsafePathShape, isLoopbackHost, antigravityWorkspaceRest } from "../server/state_store.mjs";
import { Orchestrator, cleanPermissionPath } from "../server/orchestrator.mjs";
import { scrubWorkerText, redactSecrets, createStreamScrubber, looksLikeCredentialStart } from "../server/keystore.mjs";
import { createBrowserEngine } from "../server/browser_engine.mjs";
import { killProcessTree } from "../server/runners.mjs";
import { LiveSync, LIVE_SYNC_TRANSIENT_TRIES } from "../server/live_sync.mjs";
import { findChatFilesStrict, importRootLists, isTransientFsError } from "../server/chat_import.mjs";
import { computeNextRun, createScheduler, DEFAULT_RUN_TIMEOUT_MS, CRON_SCAN_YEARS } from "../server/scheduler.mjs";
import { cleanVizPath } from "../web/import_text.js";
import { createUpdateChecker } from "../server/updater.mjs";
import * as F from "../web/flex_tree.js";
import { createDock } from "../web/flex_dock.js";
import { snapshotTree, restoreFiles } from "../server/checkpoints.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = [];
after(() => { for (const d of cleanup) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } } });
const tmpDir = (prefix = "hmd-v1226r3-") => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
const makeStore = (dir = tmpDir()) => new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm_state.json") });
function rng(seed = 1226) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
const isWin = process.platform === "win32";

function makeFakeRunners(handler = () => ({ ok: true, code: 0, text: "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]", steps: [] })) {
  let seq = 0; const calls = [];
  return {
    calls,
    startRun(opts) { calls.push(opts); const runId = `run_${++seq}`; return { runId, pid: 1000 + seq, promise: Promise.resolve().then(() => handler(opts)) }; },
    stopRun: async () => ({ ok: true }),
    scrubSecrets: (s) => s,
  };
}
const routerStateFor = (store) => async () => ({
  protocol: store.getProtocol(), activeCount: 0, order: ["claude", "fable"], telemetry: { providers: {} },
  providers: {
    fable: { id: "fable", label: "Queen", runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", capabilities: ["code", "review"], weeklyPct: 5, fiveHPct: 5, queenOnly: true },
    claude: { id: "claude", label: "Claude", runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", capabilities: ["code", "fix", "build", "test", "review"], weeklyPct: 10, fiveHPct: 10 },
  },
});
const makeOrch = (store, runners = makeFakeRunners(), extra = {}) => new Orchestrator({ store, getRouterState: routerStateFor(store), runners, emit: () => {}, launchStaggerMs: 0, ...extra });

// =================================================================================== R3-1 stream scrubber
describe("R3-1. stream scrubber: CJK streams live, split keys never leak, Bearer prose untouched, no half-key on non-text events", () => {
  const LITERAL = "Zq9xLm2Pw7Rt4Yv8Bn3Kc6Hd1Fg5Js0QaWe";
  const scrub = (s) => scrubWorkerText(s, [LITERAL]);
  const KEY = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEf";
  const GKEY = "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456";
  const SHAPES = {
    plain: `the key is ${KEY} ok`,
    json: `{"apiKey":"${KEY}","next":1}`,
    bearer: "curl -H \"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature123\" done",
    urlKey: `GET https://api.example.com/v1/models?key=${GKEY}&x=1 done`,
    literal: `stored ${LITERAL} end`,
    cjk: `密钥是${KEY}请勿泄露`,
  };
  const SECRET_OF = { plain: KEY, json: KEY, bearer: "eyJhbGciOiJIUzI1NiJ9.payload.signature123", urlKey: GKEY, literal: LITERAL, cjk: KEY };
  const fragments = (s, min = 10) => { const out = []; for (let i = 0; i + min <= s.length; i += 2) out.push(s.slice(i, i + min)); return out; };

  test("a 5,600-char CJK stream in 14-char chunks emits >= 95 % BEFORE flush (was 0 % until the stream ended)", () => {
    const text = "这是一个没有空格的中文段落用于测试流式输出是否及时".repeat(5600 / 25 + 1).slice(0, 5600);
    assert.equal(text.length, 5600);
    const sc = createStreamScrubber(scrub);
    let live = "";
    for (let i = 0; i < text.length; i += 14) live += sc.push(text.slice(i, i + 14));
    assert.ok(live.length / text.length >= 0.95, `emitted ${live.length}/${text.length} before flush`);
    assert.equal(live + sc.flush(), text);
    // Japanese / Korean / mixed CJK + digits behave the same; the held tail is only the trailing ASCII-credential run
    const mixed = "東京タワー한국어テスト2026年12月".repeat(300);
    const sc2 = createStreamScrubber(scrub); let out2 = "";
    for (let i = 0; i < mixed.length; i += 7) out2 += sc2.push(mixed.slice(i, i + 7));
    assert.ok(out2.length / mixed.length >= 0.95, `mixed: ${out2.length}/${mixed.length}`);
    assert.equal(out2 + sc2.flush(), mixed);
  });

  test("split-key matrix: every cut point x plain / JSON / Bearer / ?key= / literal / CJK == whole scrub, 0 fragments", () => {
    let cuts = 0;
    for (const [name, doc] of Object.entries(SHAPES)) {
      const whole = scrub(doc);
      for (const f of fragments(SECRET_OF[name])) assert.ok(!whole.includes(f), `${name}: whole-text scrub catches it`);
      for (let i = 0; i <= doc.length; i++) {
        const sc = createStreamScrubber(scrub);
        const out = sc.push(doc.slice(0, i)) + sc.push(doc.slice(i)) + sc.flush();
        assert.equal(out, whole, `${name} split at ${i}`);
        cuts++;
      }
      for (let i = 1; i < doc.length; i++) for (const j of [i + 1, i + 5, i + 13]) {
        if (j > doc.length) continue;
        const sc = createStreamScrubber(scrub);
        const out = sc.push(doc.slice(0, i)) + sc.push(doc.slice(i, j)) + sc.push(doc.slice(j)) + sc.flush();
        assert.equal(out, whole, `${name} 3-way split ${i}/${j}`);
        cuts++;
      }
    }
    assert.ok(cuts > 1000, `matrix size ${cuts}`);
  });

  test("Bearer: prose and paths are left alone; real tokens (digit, or mixed-case >= 20) are still redacted", () => {
    for (const s of ["Bearer token-based-authentication", "bearer src/auth/middleware.js", "Use a Bearer header for every call", "BEARER authentication-required-here"]) {
      assert.equal(scrubWorkerText(s), s, `scrubWorkerText kept: ${s}`);
      assert.equal(redactSecrets(s), s, `redactSecrets kept: ${s}`);
    }
    assert.equal(scrubWorkerText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def"), "Authorization: Bearer [redacted]");
    assert.equal(scrubWorkerText("bearer AbCdEfGhIjKlMnOpQrStUvWx"), "bearer [redacted]", "mixed case, no digit, >= 20");
    assert.equal(scrubWorkerText("Bearer abcdefgh12345678"), "Bearer [redacted]");
    assert.equal(redactSecrets("Bearer abc12345"), "Bearer [redacted]");
  });

  test("softFlush (before a non-text event) keeps a half key / Bearer / ?key= / stored-secret prefix, releases ordinary text", () => {
    const held = (pre, secrets = []) => { const sc = createStreamScrubber(scrub, { secrets: () => secrets }); const a = sc.push(pre); return { a, soft: sc.softFlush(), sc }; };
    for (const pre of ["config: sk-ant-api03-AbCd", "token sk", "Authorization: Bearer", "Authorization: Bearer eyJhbGci", "url?key=AIzaSy", "x ghp_AbCd", "y github_pat_1", "AIzaSyAb", "Bear"]) {
      const { soft } = held(pre);
      assert.equal(soft, "", `held across a tool event: ${JSON.stringify(pre)}`);
    }
    const { soft: lit } = held(`dump ${LITERAL.slice(0, 9)}`, [LITERAL]);
    assert.equal(lit, "", "a stored-secret prefix is held");
    for (const pre of ["Let me check the files", "running the tests now", "日本語のテキスト", "done."]) {
      const sc = createStreamScrubber(scrub);
      const out = sc.push(pre) + sc.softFlush();
      assert.equal(out, pre, `released: ${pre}`);
    }
    assert.equal(looksLikeCredentialStart("hello"), false);
    assert.equal(looksLikeCredentialStart("see sk-"), true);
    assert.equal(looksLikeCredentialStart("abc", ["xyzabc1234"]), false, "only a PREFIX of a stored secret counts");
  });

  test("Orchestrator.runProvider: a tool event between the two halves of a key never leaks either half (reproduced R2 leak)", async () => {
    const store = makeStore(); const events = [];
    const tid = store.addThread({ title: "scrub" }).id;
    const runners = {
      secretValues: () => [LITERAL],
      startRun(opts) {
        const promise = (async () => {
          const ev = (e) => opts.onEvent(e);
          ev({ type: "text", text: "Here: sk-ant-api03-AbCdEfGh" });
          ev({ type: "tool_use", name: "Read", input: { file: "a.txt" } });
          ev({ type: "text", text: "IjKlMnOpQrStUvWxYz0123456789 and stored Zq9xLm2Pw7" });
          ev({ type: "tool_use", name: "Read", input: { file: "b.txt" } });
          ev({ type: "text", text: "Rt4Yv8Bn3Kc6Hd1Fg5Js0QaWe fin" });
          ev({ type: "tool_use", name: "Bash", input: { command: "ls" } });
          ev({ type: "text", text: "plain words then a tool " });
          ev({ type: "tool_use", name: "Bash", input: { command: "pwd" } });
          return { ok: true, code: 0, text: "done", steps: [] };
        })();
        return { runId: "run_r3", pid: 4243, promise };
      },
      stopRun: async () => ({ ok: true }),
    };
    const orch = makeOrch(store, runners, { scrub, emit: (type, data) => { if (type === "worker_event") events.push(data.event); } });
    const res = await orch.runProvider({ provider: { id: "claude", runner: "claude" }, prompt: "p", cwd: tmpDir(), role: "worker", workerId: "w_r3", threadId: tid, task: "t" });
    assert.equal(res.ok, true);
    const text = events.filter((e) => e.type === "text").map((e) => e.text).join("");
    assert.ok(!/AbCdEfGh|IjKlMnOp|Zq9xLm2Pw7|Rt4Yv8Bn3K/.test(text), `no half key in live text: ${text}`);
    assert.match(text, /Here: \[redacted\] and stored \[redacted\] fin/);
    const lastTool = events.findLastIndex((e) => e.type === "tool_use");
    const before = events.slice(0, lastTool).filter((e) => e.type === "text").map((e) => e.text).join("");
    assert.ok(before.endsWith("then a tool "), `ordinary text is still released before a tool event: ${before}`);
  });

  test("source: orchestrator uses softFlush before non-text events and passes the stored secrets; runners exports secretValues", () => {
    const o = read("server", "orchestrator.mjs");
    assert.match(o, /createStreamScrubber\(this\.scrub, \{ secrets: /);
    assert.match(o, /textScrub\.softFlush\(\)/);
    assert.match(read("server", "runners.mjs"), /export function secretValues\(\)/);
  });
});

// =================================================================================== R3-2 + R3-3 folder checks
describe("R3-2/3. folder checks: Antigravity workspaces allowed as main folders; 8.3 / ADS / loopback UNC / junctions refused", () => {
  const home = tmpDir("hmd-r3-home-"); // a FAKE home: the real ~/.gemini is never touched
  const ag = (kind, ...rest) => path.join(home, ".gemini", "antigravity", kind, ...rest);

  test("~/.gemini/antigravity/{scratch,playground}/<proj> is a valid MAIN folder, never an extra folder", () => {
    for (const kind of ["scratch", "playground"]) {
      const p = ag(kind, "my-proj");
      fs.mkdirSync(p, { recursive: true });
      assert.equal(sensitiveFolderReason(p, { home }), null, `${kind} main folder accepted`);
      assert.equal(sensitiveFolderReason(path.join(p, "src", "lib"), { home }), null, "sub-folders of the workspace too");
      assert.equal(sensitiveFolderReason(p, { home, extra: true }), "a credential folder", `${kind} extra folder rejected`);
      assert.ok(antigravityWorkspaceRest(p, home));
    }
  });

  test(".gemini itself and every other sub-folder stay blocked; credential folders inside a workspace too", () => {
    for (const p of [path.join(home, ".gemini"), path.join(home, ".gemini", "config"), path.join(home, ".gemini", "antigravity"),
      ag("scratch"), ag("playground"), path.join(home, ".gemini", "antigravity", "brain", "x"), path.join(home, ".gemini", "antigravity", "conversations"),
      ag("scratch", "proj", ".ssh"), ag("scratch", "proj", ".aws", "x")]) {
      assert.equal(sensitiveFolderReason(p, { home }), "a credential folder", p.slice(home.length));
    }
    assert.equal(antigravityWorkspaceRest(path.join(home, "elsewhere", ".gemini", "antigravity", "scratch", "p"), home), null, "only under THIS home");
  });

  test("8.3 short names, ADS, loopback UNC / admin shares and device paths are refused (were all null)", () => {
    const cases = [
      ["C:\\PROGRA~1", {}], ["C:\\Data\\SOMEFO~1\\x", {}], ["C:\\FOO~2", {}],
      ["C:\\data\\.ssh::$INDEX_ALLOCATION", {}], ["C:\\proj:stream", {}], ["C:\\proj\\x::$DATA", { extra: true }],
      ["\\\\localhost\\C$\\Users", { extra: true }], ["\\\\localhost\\C$\\Users", {}], ["\\\\127.0.0.1\\c$", {}], ["\\\\127.1.2.3\\share", {}],
      ["//localhost/c$/x", {}], ["\\\\[::1]\\c$", {}], ["\\\\::1\\c$", {}], ["\\\\LOCALHOST.\\share", {}], ["\\\\0--1.ipv6-literal.net\\c$", {}],
      ["\\\\?\\C:\\Windows", {}], ["\\\\.\\PhysicalDrive0", {}], ["C:\\proj\\CON", {}], ["C:\\proj\\nul.txt", {}],
    ];
    for (const [p, o] of cases) assert.ok(sensitiveFolderReason(p, o), `refused: ${p} ${JSON.stringify(o)}`);
    // an ordinary network share stays usable as a project folder; a non-loopback host is not "loopback"
    assert.equal(unsafePathShape("\\\\nas\\share\\proj", { allowUnc: true }), null);
    assert.equal(isLoopbackHost("nas"), false); assert.equal(isLoopbackHost("127.0.0.1"), true); assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("localhost"), true); assert.equal(isLoopbackHost("128.0.0.1"), false);
    // a normal temp project folder is fine
    assert.equal(sensitiveFolderReason(tmpDir()), null);
  });

  test("an 8.3 name that resolves to a real long-name folder is judged by that folder", { skip: isWin ? false : "8.3 names are Windows-only" }, () => {
    const parent = tmpDir();
    const long = path.join(parent, "A Long Folder Name For Short Names");
    fs.mkdirSync(long);
    let short = null;
    try { short = execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${long}") do @echo %~sI`], { windowsHide: true, encoding: "utf8" }).trim(); } catch { short = null; }
    if (!short || !/~\d/.test(path.basename(short))) return; // 8.3 generation off on this volume: nothing to prove
    assert.equal(sensitiveFolderReason(short), null, "real folder behind the short name is a normal folder");
  });

  test("junction / symlink to a protected folder is caught on its REAL path (main + extra)", () => {
    const base = tmpDir();
    const secret = path.join(base, "fakehome", ".ssh");
    fs.mkdirSync(secret, { recursive: true });
    const link = path.join(base, "innocent-link");
    fs.symlinkSync(secret, link, isWin ? "junction" : "dir");
    assert.equal(sensitiveFolderReason(link), "a credential folder", "junction target re-checked");
    assert.equal(sensitiveFolderReason(link, { extra: true }), "a credential folder");
    const store = makeStore();
    assert.throws(() => store.addProject({ name: "x", path: link }), /credential folder/);
    // dataDir behind a junction
    fs.mkdirSync(store.dataDir, { recursive: true });
    const linkToData = path.join(base, "data-link");
    fs.symlinkSync(store.dataDir, linkToData, isWin ? "junction" : "dir");
    assert.equal(sensitiveFolderReason(linkToData, { dataDir: store.dataDir }), "Hivemind's own data folder");
  });

  test("normalizePlannedPath: the REAL .md must stay inside the REAL root (a junction out of the project is refused)", () => {
    const base = tmpDir();
    const proj = path.join(base, "proj"); const outside = path.join(base, "outside");
    fs.mkdirSync(proj); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "plan.md"), "# outside");
    fs.writeFileSync(path.join(proj, "planned.md"), "# inside");
    fs.symlinkSync(outside, path.join(proj, "escape"), isWin ? "junction" : "dir");
    const store = makeStore();
    assert.equal(store.normalizePlannedPath(path.join(proj, "planned.md"), [proj]), path.join(proj, "planned.md"));
    assert.throws(() => store.normalizePlannedPath(path.join(proj, "escape", "plan.md"), [proj]), /inside the project folder/);
    assert.throws(() => store.normalizePlannedPath(`${path.join(proj, "planned.md")}:ads`, [proj]), (e) => e.status === 400);
  });

  test("cleanPermissionPath reuses the shared shape rules (one rule set) and still refuses every bypass form", () => {
    const o = read("server", "orchestrator.mjs");
    assert.match(o, /import \{[^}]*unsafePathShape[^}]*\} from "\.\/state_store\.mjs"/);
    assert.match(o, /if \(unsafePathShape\(t, \{ allowUnc: false \}\)\) return null;/);
    for (const p of ["C:\\PROGRA~1\\x", "C:\\a\\.ssh::$INDEX_ALLOCATION", "\\\\localhost\\C$", "//host/share", "\\\\?\\C:\\x", "C:foo", "C:\\a\\..\\b"]) {
      assert.equal(cleanPermissionPath(p, { home: "C:\\Home\\nobody" }), null, p);
    }
    assert.equal(cleanPermissionPath(isWin ? "C:\\work\\project" : "/srv/work/project", { home: isWin ? "C:\\Home\\nobody" : "/home/nobody" }), isWin ? "C:\\work\\project" : "/srv/work/project");
  });
});

// =================================================================================== R3-4 live sync
describe("R3-4. Live Sync: failed listings never seed or prune; transient per-file errors are retried", () => {
  const claudeLog = (i, text = `hello ${i}`) => [
    { type: "user", sessionId: `s-${i}`, cwd: "/w", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: text } },
    { type: "assistant", sessionId: `s-${i}`, timestamp: "2026-12-01T10:00:01Z", message: { role: "assistant", content: [{ type: "text", text: `reply ${i}` }] } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n";
  const setup = () => {
    const home = tmpDir("hmd-r3-ls-home-"); const data = tmpDir("hmd-r3-ls-data-");
    const store = new StateStore({ dataDir: data, swarmStatePath: path.join(data, "swarm.json") });
    store.setLiveSyncConfig({ enabled: true, sources: { claude: true, codex: false, antigravity: false } });
    const root = importRootLists(home).claude[0];
    const sync = new LiveSync({ store, homeDir: home, dataDir: data, watch: false, pollMs: 0, startDelayMs: 1e9 });
    return { home, data, store, root, sync };
  };
  const patchReaddir = (pred, code = "EACCES") => {
    const orig = fs.readdirSync;
    fs.readdirSync = function (p, ...rest) { if (pred(String(p))) throw Object.assign(new Error(`${code}: simulated`), { code }); return orig.call(this, p, ...rest); };
    return () => { fs.readdirSync = orig; };
  };

  test("findChatFilesStrict tells an EMPTY folder from a MISSING / unreadable one", () => {
    const d = tmpDir();
    assert.deepEqual(findChatFilesStrict("claude", d), { files: [], ok: true });
    assert.equal(findChatFilesStrict("claude", path.join(d, "missing")).ok, false);
    const f = path.join(d, "file.txt"); fs.writeFileSync(f, "x");
    assert.equal(findChatFilesStrict("claude", f).ok, false, "a file is not a folder");
    assert.equal(findChatFilesStrict("nope", d).ok, false);
    fs.mkdirSync(path.join(d, "proj"));
    const restore = patchReaddir((p) => p === path.join(d, "proj"));
    try { assert.equal(findChatFilesStrict("claude", d).ok, false, "a sub-folder listing error fails the root"); } finally { restore(); }
    assert.ok(isTransientFsError({ code: "EBUSY" }) && !isTransientFsError({ code: "ENOENT" }));
  });

  test("a root that is missing on the first pass is NOT seeded: its old backlog later becomes a baseline, not a flood of imports", async () => {
    const { store, root, sync } = setup();
    try {
      await sync.syncNow({ reason: "startup" }); // root does not exist yet
      assert.equal(sync.index.seededRoots.length, 0, "a failed listing never marks the folder seen");
      fs.mkdirSync(path.join(root, "proj"), { recursive: true });
      for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(root, "proj", `old-${i}.jsonl`), claudeLog(i));
      const r = await sync.syncNow({ reason: "poll" });
      assert.equal(r.imported, 0, "old chats found on the first SUCCESSFUL look are a baseline");
      assert.equal(store.state.threads.filter((t) => t.importedFrom).length, 0);
      assert.equal(sync.index.seededRoots.length, 1, "seeded once the listing succeeded");
    } finally { await sync.stop(); }
  });

  test("an unreadable root (EACCES on listing) is neither seeded nor pruned (fingerprints kept)", async () => {
    const { root, sync } = setup();
    fs.mkdirSync(path.join(root, "proj"), { recursive: true });
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(root, "proj", `c-${i}.jsonl`), claudeLog(i));
    try {
      await sync.syncNow({ reason: "startup" });
      const before = Object.keys(sync.index.files).length;
      assert.equal(before, 3);
      // the folder becomes briefly unreadable AND its files briefly "vanish" (existsSync false during an AV lock)
      const restore = patchReaddir((p) => p.startsWith(root));
      const origExists = fs.existsSync;
      fs.existsSync = (p) => (String(p).startsWith(root) ? false : origExists(p));
      let r;
      try { r = await sync.syncNow({ reason: "poll" }); } finally { restore(); fs.existsSync = origExists; }
      assert.equal(r.removed, 0, "fingerprints of a failed root are not forgotten");
      assert.equal(r.failedRoots, 1);
      assert.equal(Object.keys(sync.index.files).length, before);
      // and a fresh root that fails is not seeded either
      const r2 = setup();
      const restore2 = patchReaddir((p) => p.startsWith(r2.root));
      fs.mkdirSync(r2.root, { recursive: true });
      try { await r2.sync.syncNow({ reason: "startup" }); } finally { restore2(); await r2.sync.stop(); }
      assert.equal(r2.sync.index.seededRoots.length, 0);
    } finally { await sync.stop(); }
  });

  test("a transient per-file error (EBUSY) records no error fingerprint and is retried; filed as broken only after 3 passes", async () => {
    const { store, root, sync } = setup();
    fs.mkdirSync(path.join(root, "proj"), { recursive: true });
    try {
      await sync.syncNow({ reason: "startup" }); // empty root: seeded, so the next log is NEW activity
      const f = path.join(root, "proj", "busy-1.jsonl");
      fs.writeFileSync(f, claudeLog(1, "please import me"));
      const origOpen = fs.promises.open; const origStream = fs.createReadStream;
      let busy = true; let hits = 0;
      fs.promises.open = async (p, ...rest) => { if (busy && String(p) === f) { hits++; throw Object.assign(new Error("EBUSY: simulated"), { code: "EBUSY" }); } return origOpen.call(fs.promises, p, ...rest); };
      fs.createReadStream = (p, ...rest) => { if (busy && String(p) === f) { const s = origStream.call(fs, p, ...rest); process.nextTick(() => s.destroy(Object.assign(new Error("EBUSY: simulated"), { code: "EBUSY" }))); return s; } return origStream.call(fs, p, ...rest); };
      try {
        const r1 = await sync.syncNow({ reason: "poll" });
        assert.ok(hits >= 1 && r1.errors === 1, `busy file hit (${hits}), counted as an error`);
        const fp = sync.index.files[Object.keys(sync.index.files).find((k) => k.endsWith("busy-1.jsonl"))];
        assert.equal(fp, undefined, "no fingerprint (error or 'empty') recorded for a transient error");
        busy = false;
        const r2 = await sync.syncNow({ reason: "poll" });
        assert.equal(r2.imported, 1, "retried on the next pass and imported");
        assert.equal(store.state.threads.filter((t) => t.importedFrom === "claude").length, 1);
        // a log that STAYS busy is fingerprinted as broken after LIVE_SYNC_TRANSIENT_TRIES passes (no endless re-parse)
        const g = path.join(root, "proj", "busy-2.jsonl");
        fs.writeFileSync(g, claudeLog(2, "always locked"));
        fs.promises.open = async (p, ...rest) => { if (String(p) === g) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return origOpen.call(fs.promises, p, ...rest); };
        for (let i = 0; i < LIVE_SYNC_TRANSIENT_TRIES; i++) await sync.syncNow({ reason: "poll" });
        const fp2 = sync.index.files[Object.keys(sync.index.files).find((k) => k.endsWith("busy-2.jsonl"))];
        assert.equal(fp2?.error, true, "filed as broken after the retry budget");
      } finally { fs.promises.open = origOpen; fs.createReadStream = origStream; }
    } finally { await sync.stop(); }
  });
});

// =================================================================================== R3-5 scheduler
describe("R3-5. scheduler: run timeout and days-first cron scan", () => {
  function withTZ(tz, fn) {
    const prev = process.env.TZ; process.env.TZ = tz;
    try { return fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  }
  const fastest = (fn, n = 5) => { let best = Infinity; for (let i = 0; i < n; i++) { const t = performance.now(); fn(); best = Math.min(best, performance.now() - t); } return best; };

  test("Feb 30 is rejected in < 5 ms (fast reject); Feb 29 from 2026-12-14 -> 2028-02-29 00:00 (was 'no upcoming occurrence')", () => {
    const from = new Date(2026, 11, 14, 10, 0).getTime();
    assert.equal(computeNextRun({ kind: "cron", cron: "0 0 30 2 *" }, from), null);
    assert.ok(fastest(() => computeNextRun({ kind: "cron", cron: "0 0 30 2 *" }, from)) < 5, "Feb 30 fast");
    assert.ok(fastest(() => computeNextRun({ kind: "cron", cron: "0 0 31 4,6,9,11 *" }, from)) < 5, "31st of 30-day months fast");
    assert.equal(computeNextRun({ kind: "cron", cron: "0 0 29 2 *" }, from), new Date(2028, 1, 29, 0, 0).getTime());
    assert.ok(fastest(() => computeNextRun({ kind: "cron", cron: "0 0 29 2 *" }, from)) < 50);
    // leap day across 4+ years: walk 3 occurrences
    let t = from; const seen = [];
    for (let i = 0; i < 3; i++) { t = computeNextRun({ kind: "cron", cron: "0 0 29 2 *" }, t); seen.push(new Date(t).getFullYear()); }
    assert.deepEqual(seen, [2028, 2032, 2036]);
    // Feb 29 that is also a Monday (DOM OR DOW when both restricted) -> the next Monday in Feb, quickly
    assert.ok(computeNextRun({ kind: "cron", cron: "0 0 30 2 1" }, from) > from, "both restricted: weekday alternative still fires");
    assert.ok(CRON_SCAN_YEARS >= 8);
  });

  test("days-first scan agrees with a brute-force minute walk on 400 random cron expressions (and keeps the DST rules)", () => {
    const r = rng(33);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const brute = (fields, from) => { // reference: plain minute walk over 400 days, no DST handling (UTC zone)
      const [mi, h, dom, mo, dow] = fields;
      const has = (f, v, lo, hi) => f === "*" || f.split(",").some((p) => { const m = /^(\d+)(?:-(\d+))?$/.exec(p); return m && v >= +m[1] && v <= +(m[2] ?? m[1]); });
      const start = (Math.floor(from / 60000) + 1) * 60000;
      for (let hr = Math.floor(start / 3600000) * 3600000; hr < from + 400 * 86400000; hr += 3600000) { // UTC: hours are whole
        const d = new Date(hr);
        if (!has(h, d.getUTCHours()) || !has(mo, d.getUTCMonth() + 1)) continue;
        const a = has(dom, d.getUTCDate()), b = has(dow, d.getUTCDay());
        if (!(dom !== "*" && dow !== "*" ? a || b : a && b)) continue;
        for (let m = 0; m < 60; m++) { const t = hr + m * 60000; if (t >= start && has(mi, m)) return t; }
      }
      return null;
    };
    withTZ("UTC", () => {
      for (let n = 0; n < 400; n++) {
        const fields = [pick(["0", "15", "59", "*", "5,35"]), pick(["0", "9", "23", "*", "1-3"]), pick(["*", "1", "15", "28", "31", "29"]), pick(["*", "2", "6", "12", "1-3"]), pick(["*", "0", "3", "6", "1-5"])];
        const from = Date.UTC(2026, Math.floor(r() * 12), 1 + Math.floor(r() * 28), Math.floor(r() * 24), Math.floor(r() * 60));
        const got = computeNextRun({ kind: "cron", cron: fields.join(" ") }, from);
        const want = brute(fields, from);
        if (want !== null) assert.equal(got, want, `${fields.join(" ")} from ${new Date(from).toISOString()}`);
        else assert.ok(got === null || got >= from + 399 * 86400000, `${fields.join(" ")}: no match within 400 days`);
      }
    });
    withTZ("America/New_York", () => {
      assert.equal(computeNextRun({ kind: "cron", cron: "30 2 * * *" }, Date.parse("2026-03-08T00:00:00-05:00")), Date.parse("2026-03-08T03:00:00-04:00"), "spring-forward skipped minute still fires once");
      const fb = computeNextRun({ kind: "cron", cron: "30 1 * * *" }, Date.parse("2026-11-01T01:30:00-04:00"));
      assert.equal(fb, Date.parse("2026-11-02T01:30:00-05:00"), "fall-back repeat skipped");
    });
  });

  test("a hung scheduled run times out: marked failed 'timed out', the thread is stopped, runningIds released (no 409 forever)", async () => {
    const dataDir = tmpDir();
    const store = makeStore();
    const stopped = [];
    let resolveHung;
    const orchestrator = {
      handleMessage: () => new Promise((r) => { resolveHung = r; }), // never settles on its own
      stopThread: async (id) => { stopped.push(id); },
    };
    const s = createScheduler({ store, dataDir, orchestrator, runTimeoutMs: 60 });
    const t = s.create({ title: "hung", prompt: "do it", schedule: { kind: "interval", everyMinutes: 60 } });
    const t0 = Date.now();
    const out = await s.run(t.id);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(out.lastStatus, "failed");
    assert.equal(out.lastError, "timed out");
    assert.equal(stopped.length, 1, "the hung turn's thread was stopped");
    assert.equal(s.list()[0].running, false, "runningIds released");
    assert.doesNotThrow(() => s.update(t.id, { title: "editable again" }), "no 409 'Task is running'");
    resolveHung({ ok: true }); // the abandoned turn settling later is harmless
    await sleep(5);
    const again = await (async () => { const o2 = { handleMessage: async () => ({ ok: true }), stopThread: async () => {} }; const s2 = createScheduler({ store, dataDir: tmpDir(), orchestrator: o2, runTimeoutMs: 1000 }); const t2 = s2.create({ title: "ok", prompt: "p", schedule: { kind: "interval", everyMinutes: 60 } }); return s2.run(t2.id); })();
    assert.equal(again.lastStatus, "done", "a normal run under the limit is unaffected");
    assert.equal(DEFAULT_RUN_TIMEOUT_MS, 2 * 3600 * 1000);
  });
});

// =================================================================================== R3-6 cleanVizPath
describe("R3-6. cleanVizPath refuses every UNC / network spelling", () => {
  test("//host, /\\host, \\/host and \\\\host are refused; local absolute paths still pass", () => {
    for (const p of ["//host/share/x.html", "/\\host\\share\\x.html", "\\/host/share/x.html", "\\\\host\\share\\x.html", "///x.html", "//?/C:/x.html"]) assert.equal(cleanVizPath(p), null, p);
    assert.equal(cleanVizPath("/home/user/report.html"), "/home/user/report.html");
    assert.equal(cleanVizPath("C:\\work\\chart.htm"), "C:\\work\\chart.htm");
    assert.equal(cleanVizPath("C:/work/chart.html"), "C:/work/chart.html");
  });
});

// =================================================================================== R3-7 updater
describe("R3-7. updater: in-flight check keyed by repo, force honoured, newest request owns the cache", () => {
  const release = (tag) => ({ ok: true, status: 200, json: async () => ({ tag_name: tag, html_url: `https://github.com/your-org/y/releases/tag/${tag}`, draft: false, prerelease: false }) });
  test("a repo change during an in-flight check starts a NEW request; the old repo's slow answer never overwrites the cache", async () => {
    let repo = "old/repo"; const calls = []; const gates = [];
    const fetchImpl = (url) => { calls.push(url); return new Promise((r) => gates.push({ url, r })); };
    const u = createUpdateChecker({ currentVersion: "1.2.26", getSettings: () => ({ check: true, repo }), fetchImpl, env: {} });
    const a = u.check();
    const a2 = u.check();
    assert.equal(calls.length, 1, "same repo, not forced: the in-flight request is reused");
    repo = "new/repo";
    const b = u.check();
    assert.equal(calls.length, 2, "repo changed: a new request (was: the old repo's promise was returned)");
    assert.match(calls[1], /new\/repo/);
    gates[1].r(release("v3.0.0")); // newest answers first
    const rb = await b;
    assert.equal(rb.repo, "new/repo"); assert.equal(rb.latest, "3.0.0");
    gates[0].r(release("v9.9.9")); // the stale one answers last
    await a; await a2;
    const st = u.status();
    assert.equal(st.latest, "3.0.0", "the older request never wrote the cache");
  });

  test("force: true starts a fresh request even while one is in flight; only the newest writes the cache", async () => {
    const gates = [];
    const fetchImpl = () => new Promise((r) => gates.push(r));
    const u = createUpdateChecker({ currentVersion: "1.2.26", getSettings: () => ({ check: true, repo: "o/r" }), fetchImpl, env: {} });
    const a = u.check();
    const b = u.check({ force: true });
    assert.equal(gates.length, 2, "force was honoured");
    gates[1](release("v2.0.0")); await b;
    gates[0](release("v1.0.0")); await a;
    assert.equal(u.status().latest, "2.0.0");
    const c = u.check(); // cached now
    assert.equal(gates.length, 2); await c;
  });
});

// =================================================================================== R3-8 flex dock / tree
describe("R3-8. FlexDock: vanished drop target is a no-op + notice; saved profiles with bad sizes are repaired", () => {
  test("a custom profile with one zero / null / NaN / negative / missing size is repaired, not replaced by the default", () => {
    const layout = F.migrateLayout({});
    const good = F.activeTree(layout);
    const name = "My layout";
    const bads = [0, null, NaN, -5, "x", undefined, 1e9];
    for (const bad of bads) {
      const t = JSON.parse(JSON.stringify(good));
      const split = t.type === "tabs" ? null : t;
      assert.ok(split, "default tree has a split root");
      split.sizes = split.sizes.map((s, i) => (i === 0 ? bad : s));
      const saved = { ...layout, profiles: { ...(layout.profiles || {}), [name]: t } };
      const out = F.profileTree(saved, name);
      assert.deepEqual(F.listPanels(out).sort(), F.listPanels(good).sort(), `bad size ${String(bad)}: the custom tree survives`);
      const walk = (n) => { if (n.type === "tabs") return; assert.ok(n.sizes.every((v) => Number.isFinite(v) && v > 0), `sizes ${JSON.stringify(n.sizes)}`); n.children.forEach(walk); };
      walk(out);
    }
    // a CUSTOM arrangement (not the default) with a missing sizes array survives with equal shares
    const custom = { type: "row", children: [{ type: "tabs", panels: ["chat"], active: "chat" }, { type: "tabs", panels: ["threads"], active: "threads" }] };
    const out = F.profileTree({ ...layout, profiles: { [name]: custom } }, name);
    assert.deepEqual(F.listPanels(out), ["chat", "threads"]);
    assert.deepEqual(out.sizes, [50, 50]);
    const r = F.repairTreeSizes({ type: "col", sizes: [30, 0, null], children: [{ type: "tabs", panels: ["chat"] }, { type: "tabs", panels: ["plan"] }, { type: "tabs", panels: ["bees"] }] });
    assert.ok(r.sizes.every((v) => v > 0) && Math.abs(r.sizes.reduce((a, b) => a + b, 0) - 100) < 0.01);
    assert.equal(r.sizes[1], r.sizes[2], "bad entries get equal shares");
    // something genuinely invalid (unknown panel) still falls back to the built-in default tree
    const fb = F.activeTree({ ...layout, active: name, profiles: { [name]: { type: "tabs", panels: ["not-a-panel"] } } });
    assert.ok(fb && F.listPanels(fb).length > 0);
  });

  test("applyLayoutOp really throws for a vanished target (the scenario) ...", () => {
    const layout = F.migrateLayout({});
    assert.throws(() => F.applyLayoutOp(layout, { kind: "move", panel: "threads", target: "gone", zone: "left" }), /not in the layout/);
    assert.throws(() => F.applyLayoutOp(layout, { kind: "reorder", panel: "threads", target: "gone", slot: 0 }), /not in the layout/);
  });

  describe("... and drop() in the dock catches it (fake DOM)", () => {
    const saved = { document: globalThis.document, window: globalThis.window };
    after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
    class FakeEl {
      constructor(tag) {
        this.tagName = String(tag).toUpperCase(); this.children = []; this.parentElement = null; this.dataset = {}; this.hidden = false;
        this.isConnected = false; this.attrs = {}; this.listeners = {}; this._cls = new Set(); this._html = ""; this._stubs = {}; this.rect = null;
        this.style = { setProperty() {}, removeProperty() {} };
        const cls = this._cls;
        this.classList = {
          add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), contains: (c) => cls.has(c),
          toggle: (c, on) => { const v = on === undefined ? !cls.has(c) : Boolean(on); if (v) cls.add(c); else cls.delete(c); return v; },
        };
      }
      get className() { return [...this._cls].join(" "); }
      set className(v) { this._cls.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) this._cls.add(c); }
      get innerHTML() { return this._html; }
      set innerHTML(v) { this._html = String(v); this.children = []; this._stubs = {}; }
      get textContent() { return ""; }
      set textContent(v) { this.children = []; }
      get firstElementChild() { return this.children[0] || null; }
      get nextSibling() { const p = this.parentElement; return p ? p.children[p.children.indexOf(this) + 1] || null : null; }
      appendChild(c) { if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.push(c); return c; }
      append(...cs) { for (const c of cs) this.appendChild(c); }
      prepend(...cs) { for (const c of cs.reverse()) { if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.unshift(c); } }
      insertBefore(c, ref) { if (!ref) return this.appendChild(c); if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.splice(this.children.indexOf(ref), 0, c); return c; }
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; return c; }
      remove() { this.parentElement?.removeChild(this); }
      querySelector(sel) { return (this._stubs[sel] ||= new FakeEl("span")); }
      querySelectorAll() { return []; }
      closest(sel) { return sel === ".dock-pane" && this.classList.contains("dock-pane") ? this : null; }
      contains(x) { for (let n = x; n; n = n.parentElement) if (n === this) return true; return false; }
      addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
      removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      getAttribute(k) { return this.attrs[k] ?? null; }
      removeAttribute(k) { delete this.attrs[k]; }
      toggleAttribute(k, on) { if (on) this.attrs[k] = ""; else delete this.attrs[k]; return Boolean(on); }
      getBoundingClientRect() { return this.rect || { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 }; }
      setPointerCapture() {}
      releasePointerCapture() {}
    }
    const fakeWindow = () => {
      const listeners = {};
      return { listeners, addEventListener(t, fn) { (listeners[t] ||= []).push(fn); }, removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); }, fire(t, e = {}) { for (const fn of [...(listeners[t] || [])]) fn(e); } };
    };
    const ev = (x, y, extra = {}) => ({ clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, shiftKey: false, key: "", preventDefault() {}, stopPropagation() {}, ...extra });

    test("dropping on the edge of a pane whose panel vanished mid-drag: no throw, no layout change, a notice", () => {
      const body = new FakeEl("body");
      let pane = null;
      globalThis.document = { body, createElement: (t) => new FakeEl(t), querySelectorAll: () => [], elementFromPoint: () => pane };
      globalThis.window = fakeWindow();
      let layout = F.migrateLayout({});
      const commits = []; const notices = [];
      const root = new FakeEl("div"); const store = new FakeEl("div");
      const dock = createDock(root, { store, getLayout: () => layout, commit: (l) => { commits.push(l); layout = l; }, notify: (m) => notices.push(m) });
      dock.render();
      // a pane element still on screen for a panel that is no longer in the layout (closed by a feature toggle mid-drag)
      pane = new FakeEl("section"); pane.classList.add("dock-pane"); pane.dataset.active = "gone-panel";
      root.appendChild(pane);
      pane._stubs[".dock-head"] = Object.assign(new FakeEl("div"), { rect: { left: 0, top: 0, right: 1000, bottom: 20, width: 1000, height: 20 } });
      const warn = console.warn; console.warn = () => {};
      try {
        assert.equal(dock.beginDrag("threads", ev(500, 400), new FakeEl("button")), true);
        globalThis.window.fire("pointermove", ev(120, 400));
        assert.doesNotThrow(() => globalThis.window.fire("pointerup", ev(120, 400, { buttons: 0 })));
      } finally { console.warn = warn; }
      assert.equal(commits.length, 0, "nothing was moved");
      assert.ok(notices.some((m) => /no longer in the layout/.test(m)), `notice shown: ${JSON.stringify(notices)}`);
      assert.equal(body.classList.contains("dock-dragging"), false, "drag visuals cleaned up");
    });
  });
});

// =================================================================================== R3-9 checkpoints
describe("R3-9. checkpoint Undo: restore before delete, per-file retry, partial result, busy refusal", () => {
  const gitOk = (() => { try { execFileSync("git", ["--version"], { windowsHide: true, stdio: "ignore" }); return true; } catch { return false; } })();
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Hivemind Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd, windowsHide: true, encoding: "utf8" });

  test("a failing checkout chunk is retried file by file; the failed file is reported (partial) instead of a 500; adds removed AFTER restore", { skip: gitOk ? false : "git not installed" }, async () => {
    const repo = tmpDir("hmd-r3-cp-");
    g(repo, "init", "-q"); g(repo, "config", "core.autocrlf", "false");
    for (const f of ["a.txt", "b.txt", "c.txt"]) fs.writeFileSync(path.join(repo, f), `orig ${f}\n`);
    g(repo, "add", "-A"); g(repo, "commit", "-q", "-m", "init");
    const before = await snapshotTree(repo);
    assert.ok(before.ok, before.error);
    fs.writeFileSync(path.join(repo, "a.txt"), "turn edit a\n");
    fs.writeFileSync(path.join(repo, "b.txt"), "turn edit b\n");
    fs.rmSync(path.join(repo, "c.txt"));
    fs.mkdirSync(path.join(repo, "newdir")); fs.writeFileSync(path.join(repo, "newdir", "added.txt"), "added by the turn\n");
    const afterSnap = await snapshotTree(repo);
    const { git } = await import("../server/checkpoints.mjs");
    const order = [];
    const runGit = async (args, opts) => {
      if (args[0] === "checkout-index") {
        order.push({ files: args.slice(3), addedStillThere: fs.existsSync(path.join(repo, "newdir", "added.txt")) });
        if (args.length > 4) return { ok: false, stderr: "simulated: chunk failed (file in use)" };
        if (args[3] === "b.txt") return { ok: false, stderr: "simulated: b.txt is locked" };
      }
      return git(args, opts);
    };
    const out = await restoreFiles(repo, before.tree, afterSnap.tree, { runGit, chunkSize: 100 });
    assert.equal(out.partial, true);
    assert.deepEqual(out.restored.sort(), ["a.txt", "c.txt"]);
    assert.deepEqual(out.failed.map((f) => f.path), ["b.txt"]);
    assert.match(out.failed[0].error, /locked/);
    assert.deepEqual(out.removed, ["newdir/added.txt"]);
    assert.ok(order.every((o) => o.addedStillThere), "every restore ran BEFORE the added file was deleted");
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "orig a.txt\n");
    assert.equal(fs.readFileSync(path.join(repo, "c.txt"), "utf8"), "orig c.txt\n");
    assert.equal(fs.readFileSync(path.join(repo, "b.txt"), "utf8"), "turn edit b\n", "the failed file is left as it was");
    assert.equal(fs.existsSync(path.join(repo, "newdir")), false, "empty folder created by the turn tidied up");
    // a clean run: no partial flag
    const again = await restoreFiles(repo, before.tree, afterSnap.tree);
    assert.equal(again.partial, false); assert.deepEqual(again.failed, []);
  });

  test("route: busy thread -> 409, double Undo -> 409, safety snapshot first, partial surfaces in the message / toast", () => {
    const idx = read("server", "index.mjs");
    // the route body moved into revertCheckpoint() (shared with Choice Card reopen); the POST route keeps allowBusy: false
    assert.match(idx, /if \(m === "POST" && action === "revert"\) \{[\s\S]{0,200}revertCheckpoint\(threadId, cid, \{ allowBusy: false \}\)/);
    const route = idx.slice(idx.indexOf("async function revertCheckpoint("), idx.indexOf("let boundPort = port;"));
    assert.ok(route.length > 500, "revertCheckpoint found");
    assert.ok(route.indexOf("isThreadBusy(threadId)") < route.indexOf("snapshotTree(root)"), "busy refusal first");
    assert.ok(route.indexOf("snapshotTree(root)") < route.indexOf("restoreFiles(root"), "pre-undo snapshot before the restore");
    assert.match(route, /undoInFlight\.has\(threadId\)\) throw httpErr\([^)]*409\)/);
    assert.match(route, /finally \{ undoInFlight\.delete\(threadId\); \}/);
    assert.match(route, /out\.failed\?\.length/);
    assert.match(read("web", "app.js"), /could not be restored \(in use\?\)/);
    const cp = read("server", "checkpoints.mjs");
    const body = cp.slice(cp.indexOf("export async function restoreFiles"), cp.indexOf("// ------------------------------------------------------------------ per-thread checkpoint records"));
    assert.ok(body.indexOf('"checkout-index"') < body.indexOf("fs.rmSync(abs"), "restore before delete");
  });
});

// =================================================================================== R3-10 small races
describe("R3-10. races: Chrome kill awaited before relaunch, Stop hold kept for card answers / retries, async kill", () => {
  test("a relaunch after a dropped DevTools socket waits until the old Chrome is really gone", async () => {
    const children = []; const sockets = []; const kills = [];
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.pid = 999_999 - 2 * children.length; child.exitCode = null; child.signalCode = null;
      child.stderr = new EventEmitter();
      child.kill = () => true; // exit is driven by the test
      children.push(child);
      setImmediate(() => child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:1/devtools/browser/x\n"));
      return child;
    };
    class FakeWS {
      constructor() { this.readyState = 0; sockets.push(this); setImmediate(() => { this.readyState = 1; this.onopen?.(); }); }
      send(raw) {
        const m = JSON.parse(raw);
        const result = m.method === "Target.getTargets" ? { targetInfos: [{ type: "page", targetId: "t1" }] }
          : m.method === "Target.attachToTarget" ? { sessionId: "s1" }
            : m.method === "Page.getFrameTree" ? { frameTree: { frame: { id: "f1" } } }
              : m.method === "Page.navigate" ? { frameId: "f1" } : {};
        setImmediate(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }));
        if (m.method === "Page.navigate") setImmediate(() => this.onmessage?.({ data: JSON.stringify({ method: "Page.loadEventFired", sessionId: "s1", params: {} }) }));
      }
      close() { this.readyState = 3; setImmediate(() => this.onclose?.()); }
    }
    let releaseKill;
    const killTreeImpl = (pid) => { kills.push(pid); return new Promise((r) => { releaseKill = r; }); };
    const eng = createBrowserEngine({ dataDir: tmpDir(), browserPath: "fake-chrome", findBrowser: () => "fake-chrome", spawnImpl, wsImpl: FakeWS, killTreeImpl, loadTimeoutMs: 500, launchTimeoutMs: 2000 });
    await eng.navigate("https://example.com/");
    const first = children[0];
    sockets[0].readyState = 3; sockets[0].onclose(); // socket dropped, Chrome still alive
    const nav = eng.navigate("https://example.com/again");
    await sleep(60);
    assert.equal(children.length, 1, "no 2nd Chrome while the old one still holds the profile");
    if (isWin) { assert.equal(kills.length, 1); releaseKill({ ok: true }); }
    first.exitCode = 0; first.emit("exit", 0);
    await nav;
    assert.equal(children.length, 2, "relaunched once the old Chrome was gone");
    children[1].exitCode = 0;
    await eng.close?.();
  });

  const setup = () => {
    const store = makeStore(); const events = []; const runners = makeFakeRunners();
    const orch = makeOrch(store, runners, { emit: (type, data) => events.push({ type, data }) });
    const tid = store.addThread({ title: "t" }).id;
    return { store, orch, tid, runners };
  };
  const waitIdle = async (orch, tid) => { for (let i = 0; i < 200 && orch.isThreadBusy(tid); i++) await sleep(10); await sleep(20); };

  test("answering a choice card after Stop sends ONLY the answer; older held messages stay held (was: the hold was released)", async () => {
    const { store, orch, tid, runners } = setup();
    const card = orch.offerQuestions(tid, [{ question: "Which?", multiSelect: false, options: ["Alpha", "Beta"] }]);
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "older 1" }), orch.newQueueItem({ text: "older 2" })]);
    await orch.stopThread(tid);
    assert.equal(orch.heldQueues.has(tid), true);
    const r = await orch.respondQuestions(tid, card.id, { answers: [{ selected: ["Beta"] }] });
    assert.equal(r.sent, true);
    await waitIdle(orch, tid);
    assert.ok(runners.calls.some((c) => /Beta/.test(String(c.prompt))), "the answer was dispatched");
    assert.deepEqual(orch.listQueue(tid).map((q) => q.text), ["older 1", "older 2"], "older messages still held");
    assert.equal(orch.isQueueHeld(tid), true); assert.equal(orch.queuePausedBy(tid), "stopped");
    assert.ok(!store.getMessages(tid).some((m) => m.role === "user" && /^older/.test(m.text)), "no held message was dispatched");
  });

  test("answer queued while Queen Bee is mid-reply goes out first after the turn; the Stop hold keeps the rest", async () => {
    const { orch, tid } = setup();
    const card = orch.offerQuestions(tid, [{ question: "Go?", multiSelect: false, options: ["Yes", "No"] }]);
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "held one" })]);
    orch.heldQueues.add(tid); // the user pressed Stop earlier
    // v1.2.32: an answer only queues while Queen Bee herself is replying (bees-only busy sends at once, see
    // tests/v1231_choice_card_send_bees_busy.test.mjs)
    orch.markBusy(tid, 1); orch.trackQueen(tid, "queen_fake", true);
    await orch.respondQuestions(tid, card.id, { answers: [{ selected: ["Yes"] }] });
    assert.deepEqual(orch.listQueue(tid).map((q) => q.text), ["Yes", "held one"]);
    assert.equal(orch.queuePausedBy(tid), "busy", "the answer is next: not labelled 'stopped'");
    orch.trackQueen(tid, "queen_fake", false); orch.markBusy(tid, -1);
    const d = orch.drainQueue(tid);
    assert.ok(d, "the answer is dispatched despite the hold");
    await waitIdle(orch, tid);
    assert.deepEqual(orch.listQueue(tid).map((q) => q.text), ["held one"]);
    assert.equal(orch.drainQueue(tid), null, "the held message is still held");
    assert.equal(orch.isQueueHeld(tid), true);
  });

  test("Allow on a permission card while busy queues ONLY the retry past the Stop hold", async () => {
    const { store, orch, tid } = setup();
    orch.offerPermissions(tid, [{ kind: "web_search", reason: "need web" }], { text: "find the latest release" });
    const perm = store.getMessages(tid).find((m) => m.meta?.permission);
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "held message" })]);
    orch.heldQueues.add(tid);
    orch.markBusy(tid, 1);
    const r = await orch.respondPermission(tid, perm.id, "once");
    assert.equal(r.retried, "queued");
    assert.equal(orch.heldQueues.has(tid), true, "the Stop hold was not released");
    orch.markBusy(tid, -1);
    assert.ok(orch.drainQueue(tid), "the retry goes out");
    await waitIdle(orch, tid);
    assert.deepEqual(orch.listQueue(tid).map((q) => q.text), ["held message"]);
    assert.equal(orch.drainQueue(tid), null);
  });

  test("runners.killProcessTree is async (no execFileSync / spawnSync anywhere in runners.mjs) and the event loop keeps ticking", async () => {
    const src = read("server", "runners.mjs");
    assert.ok(!/\b(?:execFileSync|execSync|spawnSync)\b/.test(src), "no synchronous child-process call in runners.mjs");
    const kill = src.slice(src.indexOf("export function killProcessTree"), src.indexOf("export function isRunActive"));
    assert.match(kill, /execHidden\("taskkill", \[[^\]]*\], \{ timeout: timeoutMs \}, \(err, stdout, stderr\) =>/, "callback (async) taskkill");
    let ticks = 0;
    const iv = setInterval(() => { ticks++; }, 5);
    const r = await killProcessTree(999_999); // odd fake pid: never a real Windows process
    clearInterval(iv);
    assert.equal(r.pid, 999_999);
    if (isWin) assert.ok(ticks >= 1, `timers kept firing while taskkill ran (${ticks})`);
    assert.match(read("server", "index.mjs"), /process\.on\("exit", \(\) => \{[\s\S]{0,300}browserEngine\.killOnExit\(\)/, "the exit hook kills what is left (v1.2.34: the whole Chrome tree, without blocking)");
  });
});

// =================================================================================== hygiene
describe("R3 hygiene", () => {
  test("the Round 3 suite is wired into npm test and no personal paths / usernames leaked into Round 3 files", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.scripts.test, /tests\/v1226_deep_audit_r3\.test\.mjs/);
    const files = ["server/keystore.mjs", "server/state_store.mjs", "server/live_sync.mjs", "server/chat_import.mjs", "server/scheduler.mjs", "web/import_text.js",
      "server/updater.mjs", "web/flex_dock.js", "web/flex_tree.js", "server/checkpoints.mjs", "server/browser_engine.mjs", "server/orchestrator.mjs", "server/runners.mjs", "server/index.mjs", "tests/v1226_deep_audit_r3.test.mjs"];
    const user = os.userInfo().username;
    const homeDir = os.homedir();
    for (const f of files) {
      const src = read(f);
      assert.ok(!src.includes(homeDir), `${f}: contains the home path`);
      if (user && user.length >= 3 && !["user", "admin", "runner"].includes(user.toLowerCase())) assert.ok(!new RegExp(`\\b${user}\\b`, "i").test(src), `${f}: contains the OS username`);
    }
  });
});
