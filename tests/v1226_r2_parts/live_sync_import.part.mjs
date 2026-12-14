// v1.2.26 audit R2-A: Live Folder Sync + chat import adversarial regressions. Self-contained: every home / data / CLI
// folder is an isolated temp dir (never the real profile or any real chat history) and every StateStore gets an explicit
// { dataDir, swarmStatePath } inside it. The child process (giant-line crash check) runs headless (windowsHide).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseChatFile, parseClaudeSession, streamLines, scanImportableChats, loadChat, importChatIntoStore, importRootLists, autoImportChats } from "../../server/chat_import.mjs";
import { StateStore } from "../../server/state_store.mjs";
import { LiveSync } from "../../server/live_sync.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHAT_IMPORT_URL = pathToFileURL(path.resolve(HERE, "..", "..", "server", "chat_import.mjs")).href;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-r2a-sync-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let seq = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const newStore = (dir) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json") });

// Deterministic PRNG (mulberry32): the "random" garbage is identical on every run.
const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/** 500 malformed lines of every flavour a live / damaged JSONL log can hold. */
function garbageLines(rand, n = 500) {
  const kinds = [
    () => "{\"type\":\"user\",\"message\":{\"content\":\"half writ", // partial line
    () => "not json at all",
    () => "﻿{\"type\":\"user\",\"message\":", // stray BOM + truncated
    () => "42", () => "null", () => "\"a string\"", () => "[1,2,3]", () => "true", // valid JSON, not an object
    () => "{\"type\":\"user\"}}}", () => "{\"type\":\"assistant\",\"message\":{\"content\":[null,7,{}]}}",
    () => "\0".repeat(1 + Math.floor(rand() * 4000)), // NUL run (crash leftover)
    () => "\r", () => "", () => "   ",
    () => "{\"type\":\"user\",\"message\":{\"content\":" + JSON.stringify("x".repeat(Math.floor(rand() * 2000))), // unterminated
    () => String.fromCharCode(...Array.from({ length: 64 }, () => Math.floor(rand() * 0xd7ff))), // random UTF-16 junk
  ];
  return Array.from({ length: n }, () => kinds[Math.floor(rand() * kinds.length)]());
}

describe("R2-A. live sync + chat import: malformed / giant JSONL lines, UNC viz paths and duplicate-thread keys", () => {
  test("500 random malformed lines + a UTF-8 BOM + CRLF + a partial last line: every good turn survives (Claude and Codex)", async () => {
    const rand = rng(1226);
    const dir = tmp("malformed");
    const goodClaude = []; const goodCodex = [];
    const claudeRows = []; const codexRows = [];
    const junk = garbageLines(rand);
    for (let i = 0; i < 40; i++) {
      const ts = new Date(Date.UTC(2026, 11, 1, 10, 0, i)).toISOString();
      goodClaude.push(`user turn ${i}`);
      claudeRows.push(JSON.stringify({ type: "user", cwd: path.join(dir, "proj"), timestamp: ts, message: { content: `user turn ${i}` } }));
      claudeRows.push(JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "text", text: `reply ${i}` }] } }));
      goodCodex.push(`codex ask ${i}`);
      codexRows.push(JSON.stringify({ type: "response_item", timestamp: ts, payload: { type: "message", role: "user", content: [{ type: "input_text", text: `codex ask ${i}` }] } }));
      codexRows.push(JSON.stringify({ type: "response_item", timestamp: ts, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `codex done ${i}` }] } }));
      for (let k = 0; k < 12; k++) { const g = junk.pop(); if (g !== undefined) { claudeRows.push(g); codexRows.push(g); } }
    }
    const meta = JSON.stringify({ type: "session_meta", timestamp: "2026-12-01T09:59:59Z", payload: { id: "5a1e0c1e-aaaa-4a2b-9c3d-000000000a21", cwd: path.join(dir, "codex-proj") } });
    const eol = () => (rand() < 0.5 ? "\r\n" : "\n");
    // BOM on the very first record (Windows editors / PowerShell Out-File write one) and a partial last line (still being written)
    const claudeFile = path.join(dir, "c0ffee00-1111-4222-8333-000000000001.jsonl");
    fs.writeFileSync(claudeFile, "﻿" + claudeRows.map((l) => l + eol()).join("") + "{\"type\":\"user\",\"message\":{\"content\":\"still being wri");
    const codexFile = path.join(dir, "rollout-2026-12-01T10-00-00-5a1e0c1e-aaaa-4a2b-9c3d-000000000a21.jsonl");
    fs.writeFileSync(codexFile, "﻿" + [meta, ...codexRows].map((l) => l + eol()).join("") + "{\"type\":\"response_item\",\"payload\":{\"type\":\"mess");

    const c = await parseChatFile({ source: "claude", root: dir, file: claudeFile, stem: path.basename(claudeFile, ".jsonl") });
    assert.deepEqual(c.messages.filter((m) => m.role === "user").map((m) => m.text), goodClaude, "every good Claude user turn survives, in order (incl. the BOM'd first one)");
    assert.equal(c.messages.filter((m) => m.role === "assistant").length, 40);
    assert.equal(c.projectPath, path.join(dir, "proj"), "cwd from the BOM'd first record is kept");
    assert.ok(!c.messages.some((m) => /still being wri|half writ/.test(m.text)), "partial lines are never imported");

    const x = await parseChatFile({ source: "codex", root: dir, file: codexFile, stem: path.basename(codexFile, ".jsonl") });
    assert.deepEqual(x.messages.filter((m) => m.role === "user").map((m) => m.text), goodCodex);
    assert.equal(x.projectPath, path.join(dir, "codex-proj"), "the BOM'd session_meta (cwd -> project) is not lost");
  });

  test("streamLines: a line over the cap is dropped while it streams by (never buffered); its neighbours survive", async () => {
    const dir = tmp("cap");
    const f = path.join(dir, "big.jsonl");
    const big = "{\"type\":\"user\",\"message\":{\"content\":\"" + "z".repeat(3 * 1024 * 1024) + "\"}}";
    fs.writeFileSync(f, ["{\"a\":1}", big, "{\"b\":2}", "\0".repeat(2 * 1024 * 1024) + "{\"c\":3}", "{\"d\":4}"].join("\n"));
    const got = [];
    for await (const l of streamLines(f, { maxLine: 1024 * 1024 })) got.push(l);
    assert.ok(got.every((l) => l.length <= 1024 * 1024), "no line longer than maxLine is ever yielded");
    assert.deepEqual(got, ["{\"a\":1}", "{\"b\":2}", "{\"d\":4}"]);
  });

  test("a newline-free 520 MiB NUL run (crash leftover) no longer kills the process; the turns around it import", { timeout: 240_000 }, async () => {
    const dir = tmp("nul");
    const f = path.join(dir, "c0ffee00-1111-4222-8333-000000000002.jsonl");
    fs.writeFileSync(f, JSON.stringify({ type: "user", message: { content: "before the hole" } }) + "\n");
    // > V8's max string length (~536.9 M chars) of NULs with no newline: readline's line buffer used to throw
    // "Invalid string length" from a stream 'data' handler, i.e. an uncaught exception.
    const fd = fs.openSync(f, "r+"); fs.ftruncateSync(fd, 520 * 1024 * 1024); fs.closeSync(fd);
    fs.appendFileSync(f, "\n" + JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "after the hole" }] } }) + "\n");
    const script = `import(${JSON.stringify(CHAT_IMPORT_URL)}).then(async (m) => { const r = await m.parseChatFile({ source: "claude", root: ${JSON.stringify(dir)}, file: ${JSON.stringify(f)}, stem: "s" }); process.stdout.write(JSON.stringify(r.messages.map((x) => x.text))); });`;
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let so = ""; let se = "";
      p.stdout.on("data", (d) => { so += d; }); p.stderr.on("data", (d) => { se += d; });
      p.on("close", (code) => resolve({ code, so, se }));
    });
    try { fs.rmSync(f, { force: true }); } catch { /* after() retries */ }
    assert.equal(out.code, 0, `child crashed: ${out.se.slice(0, 400)}`);
    assert.deepEqual(JSON.parse(out.so), ["before the hole", "after the hole"]);
  });

  test("UNC / network viz paths in an imported transcript are never stat'ed at import time (no SMB / NTLM leak)", () => {
    const touched = [];
    const orig = fs.statSync;
    fs.statSync = function (p, ...rest) {
      const s = String(p);
      if (/^[\\/]{2}/.test(s)) { touched.push(s); throw Object.assign(new Error("network path blocked by test"), { code: "ENOENT" }); }
      return orig.call(this, p, ...rest);
    };
    try {
      const evil = ["//192.0.2.10/share/chart.html", "/\\192.0.2.10\\share\\chart.html", "//192.0.2.10/c$/x/y.html"];
      for (const p of evil) {
        const rows = [
          { type: "user", message: { content: "make a chart" } },
          { type: "assistant", message: { content: [{ type: "text", text: `[[visualize:${JSON.stringify({ path: p })}]]\nDone.` }] } },
        ];
        const r = parseClaudeSession(rows, "c0ffee00-1111-4222-8333-000000000003");
        assert.equal(r.messages.length, 2);
      }
      assert.deepEqual(touched, [], "no network path reached fs.statSync");
    } finally { fs.statSync = orig; }
  });

  test("one Codex conversation = ONE thread when Live Sync, the Import modal and auto-import race on the same log", async () => {
    const home = tmp("home"); const data = tmp("data");
    const roots = importRootLists(home);
    const dayDir = path.join(roots.codex[0], "2026", "12", "01");
    fs.mkdirSync(dayDir, { recursive: true });
    const store = newStore(data);
    store.setLiveSyncConfig({ enabled: true, sources: { claude: false, codex: true, antigravity: false } });
    const sync = new LiveSync({ store, homeDir: home, dataDir: data, watch: false, pollMs: 0, startDelayMs: 1e9 });
    try {
      await sync.syncNow({ reason: "startup" }); // first look at the (empty) folder: baseline only
      // A Codex log whose file name carries no uuid (custom / renamed rollout): the session id lives in session_meta.
      const sid = "r2a-session-0001";
      const row = (role, text, s) => ({ type: "response_item", timestamp: `2026-12-01T10:00:0${s}Z`, payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
      const files = [];
      for (let i = 0; i < 6; i++) {
        const f = path.join(dayDir, `handoff-${i}.jsonl`);
        fs.writeFileSync(f, [{ type: "session_meta", timestamp: "2026-12-01T10:00:00Z", payload: { id: `${sid}-${i}` } }, row("user", `ask ${i}`, 1), row("assistant", `done ${i}`, 2)].map((r) => JSON.stringify(r)).join("\n") + "\n");
        files.push(f);
      }
      const scan = await scanImportableChats({ homeDir: home, sources: ["codex"] });
      assert.equal(scan.chats.length, 6);
      const manual = async (c) => { const chat = await loadChat({ homeDir: home, source: "codex", id: c.id }); return importChatIntoStore(store, chat, { save: false }); };
      await Promise.all([
        sync.syncNow({ reason: "change" }), sync.syncNow({ reason: "change" }),
        ...scan.chats.map(manual),
        autoImportChats(store, {}, { roots: { codex: roots.codex } }),
        ...scan.chats.map(manual),
      ]);
      await sync.syncNow({ reason: "poll" });
      const threads = store.state.threads.filter((t) => t.importedFrom === "codex");
      assert.equal(threads.length, 6, `expected one thread per conversation, got ${threads.map((t) => t.importedKey).join(", ")}`);
      // the Import modal's key matches the thread every importer created (so "already imported" is shown)
      for (const c of scan.chats) assert.ok(store.findThreadByImportedKey(c.key), `listed key ${c.key} has its thread`);
      // resuming still uses the CLI's real session id from session_meta
      for (const t of threads) assert.match(String(t.resumeSessionId), /^r2a-session-0001-\d$/);
    } finally { await sync.stop(); }
  });
});
