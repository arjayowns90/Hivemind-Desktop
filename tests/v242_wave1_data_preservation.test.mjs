// v2.4.2 Wave 1 — Stop Silent Data Loss (H1, H2, H3, H5, M11).
//  1. Backup & restore is complete and verifiable: >30 MB of attachments, every user-config store, plugins-v2 code,
//     SHA-256 per file, streamed (non-blocking) export, legacy v2 bundles still restore, skippedAttachments surfaced.
//  2. Compaction archives are durable and append-only: 5 compactions of a 507-message thread keep all 5 snapshots.
//  3. The Context meter is honest about each CLI's single-turn byte cap (byteTrimmed).
//  4. Rules: 32K cap, project rules first, explicit truncation markers and a Settings badge.
// Temp data lives in os.tmpdir() and is removed after each test.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  createEncryptedBackup, restoreEncryptedBackup, decryptBackupFile, BACKUP_STORES, BACKUP_ATT_MAX_BYTES, BACKUP_PLUGIN_DIR,
  BACKUP_MACHINE_LOCAL, BACKUP_MAGIC, KDF_PARAMS, safePluginRelPath,
} from "../server/backup_sync.mjs";
import { StateStore } from "../server/state_store.mjs";
import { DB_FILENAME, openDatabase, readFullState, writeFullState, readCompactedArchives, canonicalJson } from "../server/db_store.mjs";
import { compactMessages, computeThreadContext, CLI_PROMPT_MAX_BYTES, cliPromptMaxBytes } from "../server/context_meter.mjs";
import { loadRulesText, discoverRules, RULES_TEXT_CAP, fitRulesSections } from "../server/extensions.mjs";
import { WORKER_RULES_CHARS, workerRulesText } from "../server/orchestrator.mjs";
import { startServer } from "../server/index.mjs";
import { exportResultHtml } from "../web/backup_sync_panel.js";
import { contextPill, historyNoteHtml, byteCapNote } from "../web/context_widget.js";
import { rulesTruncatedBadgeHtml } from "../web/settings_modal.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const PW = "wave1-test-password";
const temps = [];
const tmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v242-${name}-`)); temps.push(d); return d; };
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const w = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };

/** Every file under `dir` (relative, forward slashes) -> sha256, optionally filtered by a prefix list. */
function hashTree(dir, only = null) {
  const out = {};
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else if (!only || only.some((p) => r === p || r.startsWith(`${p}/`))) out[r] = sha(fs.readFileSync(path.join(abs, e.name)));
    }
  };
  walk(dir, "");
  return out;
}

/** A realistic data folder: SQLite state, >30 MB of attachments, every config store, a plugin, machine-local secrets. */
function seedProfile() {
  const d = tmp("src");
  const store = new StateStore({ dataDir: d, storage: "sqlite" });
  const t = store.addThread({ title: "Backed up" });
  store.addMessage(t.id, { role: "user", text: "keep me" });
  store.close();
  for (let i = 0; i < 40; i++) w(path.join(d, "attachments", `att_${String(i).padStart(3, "0")}.bin`), crypto.randomBytes(800 * 1024)); // 31.25 MiB, incompressible
  w(path.join(d, "rules.md"), "# My rules\n\n- Short answers.\n");
  w(path.join(d, "mcp_servers.json"), JSON.stringify({ servers: [{ id: "fs", command: "npx", args: ["fs-mcp"] }] }));
  w(path.join(d, "adblock.json"), JSON.stringify({ enabled: true, allowlist: ["example.com"] }));
  w(path.join(d, "cli_watcher_state.json"), JSON.stringify({ autoUpdateEnabled: false, pins: { codex: true } }));
  w(path.join(d, "plugins.json"), JSON.stringify({ plugins: [{ id: "demo-plugin", enabled: true }] }));
  w(path.join(d, BACKUP_PLUGIN_DIR, "demo-plugin", "plugin.json"), JSON.stringify({ id: "demo-plugin", version: "1.0.0" }));
  w(path.join(d, BACKUP_PLUGIN_DIR, "demo-plugin", "index.html"), "<h1>demo</h1>");
  w(path.join(d, BACKUP_PLUGIN_DIR, "demo-plugin", "lib", "main.js"), "export const x = 1;\n");
  w(path.join(d, "remote_devices.json"), JSON.stringify({ devices: [{ id: "phone", tokenHash: "ab".repeat(32) }] }));
  return d;
}

const CONFIG = ["rules.md", "mcp_servers.json", "adblock.json", "cli_watcher_state.json", "plugins.json"];

describe("v2.4.2 H1 / M11: complete, verifiable, non-truncating backup & restore", { timeout: 120_000 }, () => {
  test("BACKUP_STORES registers every user-config store; machine-local secrets are documented, never exported", () => {
    for (const s of ["browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json", ...CONFIG]) assert.ok(BACKUP_STORES.includes(s), s);
    assert.ok(!BACKUP_STORES.includes("remote_devices.json"));
    assert.ok(BACKUP_MACHINE_LOCAL.includes("remote_devices.json"));
    assert.ok(BACKUP_ATT_MAX_BYTES >= 512 * 1024 * 1024, "generous attachment ceiling (no 25 MB cliff)");
    assert.equal(safePluginRelPath("../evil.js"), null);
    assert.equal(safePluginRelPath("C:/x.js"), null);
    assert.equal(safePluginRelPath("demo/lib/a.js"), "demo/lib/a.js");
  });

  test(">30 MB of attachments + config stores + plugins-v2 restore with matching SHA-256 and nothing skipped", async () => {
    const src = seedProfile();
    const out = path.join(tmp("out"), "full.hmdbackup");
    // the export is streamed through async gzip + cipher: the event loop keeps ticking throughout
    let last = Date.now(); let maxGap = 0;
    const beat = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 5);
    let r;
    try { r = await createEncryptedBackup({ dataDir: src, outPath: out, password: PW, includeVault: false }); } finally { clearInterval(beat); }
    assert.ok(maxGap < 750, `event loop stalled ${maxGap} ms during export`);
    assert.equal(r.ok, true);
    assert.equal(r.includedAttachments, 40);
    assert.ok(r.includedAttachmentBytes > 30 * 1024 * 1024);
    assert.deepEqual(r.skippedAttachments, []);
    assert.equal(r.skippedAttachmentCount, 0);
    assert.equal(r.includedPluginFiles, 3);
    for (const s of CONFIG) assert.ok(r.includedStores.includes(s), `included ${s}`);
    assert.ok(r.bytes > 30 * 1024 * 1024, "the attachments really are inside the file");

    const { bundle } = await decryptBackupFile({ filePath: out, password: PW });
    assert.equal(bundle.manifestVersion, 3);
    assert.ok(bundle.extras.attachments.every((a) => a.verified === true));
    assert.equal(JSON.stringify(bundle).includes("tokenHash"), false, "remote_devices.json never leaves the machine");

    const dst = tmp("dst");
    const rr = await restoreEncryptedBackup({ filePath: out, password: PW, dataDir: dst, backupExisting: false });
    assert.equal(rr.ok, true);
    assert.deepEqual(rr.extraErrors, []);
    assert.equal(rr.restoredAttachments, 40);
    assert.equal(rr.verifiedAttachments, 40);
    assert.equal(rr.restoredPluginFiles, 3);
    for (const s of CONFIG) assert.ok(rr.restoredStores.includes(s), `restored ${s}`);
    const only = ["attachments", BACKUP_PLUGIN_DIR, ...CONFIG];
    assert.deepEqual(hashTree(dst, only), hashTree(src, only), "every attachment, config store and plugin file matches by SHA-256");
    assert.ok(!fs.existsSync(path.join(dst, "remote_devices.json")));
    const st = new StateStore({ dataDir: dst });
    try { assert.ok(st.state.threads.some((t) => t.title === "Backed up")); } finally { st.close(); }
  });

  test("a forced small ceiling keeps the NEWEST files and reports every skipped one (never silent)", async () => {
    const d = tmp("cap");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ threads: [], messages: {} }));
    for (let i = 0; i < 5; i++) {
      const p = path.join(d, "attachments", `f${i}.bin`);
      w(p, crypto.randomBytes(100 * 1024));
      const t = new Date(Date.UTC(2026, 0, 1 + i));
      fs.utimesSync(p, t, t);
    }
    const r = await createEncryptedBackup({ dataDir: d, outPath: path.join(tmp("o"), "c.hmdbackup"), password: PW, includeVault: false, maxAttachmentBytes: 250 * 1024 });
    assert.equal(r.includedAttachments, 2);
    assert.deepEqual(r.skippedAttachments.map((s) => s.name).sort(), ["f0.bin", "f1.bin", "f2.bin"]);
    assert.ok(r.skippedAttachments.every((s) => s.reason === "exceeds_backup_cap" && s.size === 100 * 1024));
    const html = exportResultHtml(r);
    assert.match(html, /data-bs-export-skipped/);
    assert.match(html, /3 attachments were NOT included/);
    assert.match(html, /f0\.bin/);
    assert.doesNotMatch(exportResultHtml({ ...r, skippedAttachments: [] }), /data-bs-export-skipped/);
  });

  test("legacy v2 single-JSON backups (base64 attachments) still restore", async () => {
    const src = tmp("legacy");
    const bundle = {
      sourceType: "json", stateJson: JSON.stringify({ threads: [{ id: "t_old", title: "Legacy" }], messages: { t_old: [] } }), vault: null,
      extras: { manifestVersion: 2, stores: { "workflows.json": JSON.stringify({ workflows: [] }) }, attachments: [{ name: "old.txt", base64: Buffer.from("legacy bytes").toString("base64") }] },
      meta: { createdAt: 1, deviceId: "dev_legacy", revision: 0, manifestVersion: 2 },
    };
    const header = { format: 1, kdf: "scrypt", kdfParams: { ...KDF_PARAMS }, salt: crypto.randomBytes(32).toString("base64"), cipher: "aes-256-gcm", iv: crypto.randomBytes(12).toString("base64"), deviceId: "dev_legacy", revision: 0, createdAt: 1, includesVault: false, sourceType: "json", appVersion: "2.4.1" };
    const headerBytes = Buffer.from(canonicalJson(header), "utf8");
    const key = crypto.scryptSync(PW, Buffer.from(header.salt, "base64"), 32, { N: KDF_PARAMS.N, r: KDF_PARAMS.r, p: KDF_PARAMS.p, maxmem: 64 * 1024 * 1024 });
    const c = crypto.createCipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: 16 });
    c.setAAD(headerBytes);
    const ct = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(bundle)))), c.final()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(headerBytes.length);
    const file = path.join(src, "legacy.hmdbackup");
    fs.writeFileSync(file, Buffer.concat([Buffer.from(BACKUP_MAGIC), len, headerBytes, c.getAuthTag(), ct]));
    const dst = tmp("legacy-dst");
    const r = await restoreEncryptedBackup({ filePath: file, password: PW, dataDir: dst, backupExisting: false });
    assert.equal(r.ok, true);
    assert.equal(r.restoredAttachments, 1);
    assert.equal(fs.readFileSync(path.join(dst, "attachments", "old.txt"), "utf8"), "legacy bytes");
    assert.deepEqual(r.restoredStores, ["workflows.json"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dst, "state.json"), "utf8")).threads[0].title, "Legacy");
  });

  test("POST /api/backup/export returns includedAttachments + skippedAttachments (forced small cap)", async (t) => {
    const d = tmp("app");
    const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, requireAuth: true, updatePollMs: 0 });
    t.after(() => app.close());
    for (let i = 0; i < 3; i++) w(path.join(d, "attachments", `a${i}.bin`), crypto.randomBytes(64 * 1024));
    const post = (p, body) => fetch(`${app.url}${p}`, { method: "POST", headers: { "x-hivemind-token": app.accessToken, "content-type": "application/json" }, body: JSON.stringify(body) });
    const full = await (await post("/api/backup/export", { outPath: path.join(tmp("x"), "a.hmdbackup"), password: PW })).json();
    assert.equal(full.includedAttachments, 3);
    assert.deepEqual(full.skippedAttachments, []);
    const capped = await (await post("/api/backup/export", { outPath: path.join(tmp("x"), "b.hmdbackup"), password: PW, maxAttachmentBytes: 100 * 1024 })).json();
    assert.equal(capped.ok, true);
    assert.equal(capped.includedAttachments, 1);
    assert.equal(capped.skippedAttachments.length, 2);
    assert.match(exportResultHtml(capped), /2 attachments were NOT included/);
  });

  test("the panel and route surface the skipped list; export never uses gzipSync", () => {
    const panel = read("web", "backup_sync_panel.js");
    assert.match(panel, /show\(exportMsg, exportResultHtml\(res, esc, outPath\)\)/);
    assert.match(read("server", "index.mjs"), /maxAttachmentBytes: body\?\.maxAttachmentBytes/);
    const bk = read("server", "backup_sync.mjs");
    assert.doesNotMatch(bk, /gzipSync\(/);
    assert.match(bk, /zlib\.createGzip\(\)/);
  });
});

describe("v2.4.2 H2: durable append-only compaction archives", { timeout: 60_000 }, () => {
  test("5 compactions of a 507-message thread keep all 5 snapshots across a clean reopen", () => {
    const d = tmp("compact");
    const store = new StateStore({ dataDir: d, storage: "sqlite" });
    const t = store.addThread({ title: "Long" });
    const original = [];
    for (let i = 0; i < 507; i++) original.push(store.addMessage(t.id, { role: i % 2 ? "queen" : "user", text: `orig-${i}` }).text);
    for (let pass = 0; pass < 5; pass++) {
      if (pass > 0) for (let i = 0; i < 20; i++) store.addMessage(t.id, { role: "user", text: `pass${pass}-${i}` });
      const next = compactMessages(store.getMessages(t.id), { now: Date.now() + pass });
      store.setMessages(t.id, next);
    }
    const th = store.getThread(t.id);
    assert.equal(th.compactedArchive, undefined, "no full snapshots inside thread.payload");
    assert.equal(th.compactedArchiveMeta.count, 5);
    store.close();

    const db = openDatabase(path.join(d, DB_FILENAME)).db;
    try {
      const snaps = readCompactedArchives(db, t.id);
      assert.equal(snaps.length, 5);
      for (const row of db.prepare("SELECT payload FROM threads").all()) assert.doesNotMatch(row.payload, /orig-100/, "thread payload stays light");
    } finally { db.close(); }

    const again = new StateStore({ dataDir: d });
    try {
      const arch = again.getCompactedArchive(t.id);
      assert.equal(arch.length, 5, "every snapshot survives");
      assert.equal(arch[0].count, 507);
      assert.deepEqual(arch[0].messages.map((m) => m.text), original, "snapshot #1 is the exact original transcript");
      assert.ok(arch[4].messages.some((m) => m.text === "pass4-19"));
      assert.ok(arch.every((s) => typeof s.summary === "string" && s.summary.length > 0));
    } finally { again.close(); }
  });

  test("legacy thread.compactedArchive arrays migrate into compacted_archives exactly once", () => {
    const d = tmp("migrate");
    const { db } = openDatabase(path.join(d, DB_FILENAME));
    const snap = (n, at) => ({ at, count: n, messages: Array.from({ length: n }, (_, i) => ({ role: "user", text: `legacy-${at}-${i}` })) });
    writeFullState(db, { threads: [{ id: "t_leg", title: "Legacy", compactedArchive: [snap(3, 100), snap(4, 200)] }], messages: { t_leg: [] }, projects: [], workers: [] });
    db.close();
    for (let i = 0; i < 2; i++) {
      const s = new StateStore({ dataDir: d });
      try {
        assert.equal(s.getCompactedArchive("t_leg").length, 2, `open #${i + 1}: no duplicates`);
        assert.equal(s.getThread("t_leg").compactedArchive, undefined);
        assert.deepEqual(s.getThread("t_leg").compactedArchiveMeta, { count: 2, latestAt: 200 });
      } finally { s.close(); }
    }
    const db2 = openDatabase(path.join(d, DB_FILENAME)).db;
    try { assert.equal(readFullState(db2).threads[0].compactedArchive, undefined); } finally { db2.close(); }
  });

  test("JSON (non-SQLite) mode keeps every snapshot too", () => {
    const d = tmp("jsonmode");
    const s = new StateStore({ dataDir: d, storage: "json" });
    const t = s.addThread({ title: "J" });
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i < 8; i++) s.addMessage(t.id, { role: "user", text: `j${pass}-${i}` });
      s.setMessages(t.id, compactMessages(s.getMessages(t.id)));
    }
    assert.equal(s.getCompactedArchive(t.id).length, 4);
    s.flush();
  });
});

describe("v2.4.2 H3: the Context meter reflects each CLI's single-turn byte cap", () => {
  const thread350k = () => Array.from({ length: 175 }, (_, i) => ({ role: i % 2 ? "queen" : "user", text: `m${i} ${"z".repeat(2_000)}` })); // ~350 KB
  for (const runner of ["claude", "qwen"]) {
    test(`a 350 KB thread on ${runner} (${CLI_PROMPT_MAX_BYTES[runner] / 1024} KB) reports byteTrimmed > 0 and needsCompact`, () => {
      const messages = thread350k();
      const plain = computeThreadContext({ messages, autoCompactAt: 400_000 });
      assert.equal(plain.trimmedMessages, 0, "the token budget alone keeps everything");
      assert.equal(plain.needsCompact, false);
      const ctx = computeThreadContext({ messages, autoCompactAt: 400_000, maxPromptBytes: cliPromptMaxBytes({ runner }) });
      assert.ok(ctx.byteTrimmed > 0, `byteTrimmed ${ctx.byteTrimmed}`);
      assert.equal(ctx.trimmedMessages, ctx.byteTrimmed);
      assert.equal(ctx.sentMessages + ctx.trimmedMessages, messages.length);
      assert.ok(ctx.historyBytes <= ctx.historyMaxBytes);
      assert.equal(ctx.needsCompact, true);
      assert.ok(ctx.usedTokens < plain.usedTokens, "usedTokens counts only what is really sent");
      const pill = contextPill(ctx);
      assert.equal(pill.level, "warn", "never a green meter while history is dropped");
      assert.match(byteCapNote(ctx), new RegExp(`^${ctx.byteTrimmed} older messages exceed this CLI's single-turn byte cap \\(${CLI_PROMPT_MAX_BYTES[runner] / 1024} KB\\) — compact to fold them cleanly$`));
      assert.match(historyNoteHtml(ctx), /data-ctx-bytecap/);
    });
  }
  test("qwen trims more than claude; no byte cap -> byteTrimmed 0", () => {
    const messages = thread350k();
    const c = computeThreadContext({ messages, maxPromptBytes: CLI_PROMPT_MAX_BYTES.claude });
    const q = computeThreadContext({ messages, maxPromptBytes: CLI_PROMPT_MAX_BYTES.qwen });
    assert.ok(q.byteTrimmed > c.byteTrimmed);
    assert.equal(computeThreadContext({ messages }).byteTrimmed, 0);
    assert.equal(historyNoteHtml({ sentMessages: 3, trimmedMessages: 0, byteTrimmed: 0 }).includes("data-ctx-bytecap"), false);
  });
  test("the orchestrator passes the active runner's byte cap into the meter", () => {
    assert.match(read("server", "orchestrator.mjs"), /maxPromptBytes: cliPromptMaxBytes\(this\.contextRunHint\(thread\)\)/);
  });
});

describe("v2.4.2 H5: rules cap & priority ordering", () => {
  const para = (tag, n) => Array.from({ length: n }, (_, i) => `${tag} rule ${i}: ${"r".repeat(60)}`).join("\n\n");
  function rulesSetup({ globalChars, projectChars }) {
    const home = tmp("rhome"); const data = tmp("rdata"); const project = tmp("rproj");
    w(path.join(home, ".claude", "CLAUDE.md"), para("GLOBAL", Math.ceil(globalChars / 80)));
    w(path.join(project, "AGENTS.md"), para("PROJECT", Math.ceil(projectChars / 80)));
    return { rules: discoverRules({ homeDir: home, dataDir: data, projectPath: project }), project };
  }

  test("a 15 KB rule set keeps 100% of the project AGENTS.md with no truncation", () => {
    const { rules, project } = rulesSetup({ globalChars: 11_000, projectChars: 4_000 });
    const t = loadRulesText(rules);
    assert.equal(RULES_TEXT_CAP, 32_000);
    assert.equal(t.truncated, false);
    assert.deepEqual(t.omitted, []);
    assert.ok(t.text.includes(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8").trim()), "project rules intact");
    assert.doesNotMatch(t.text, /rules truncated/);
  });

  test(">32 KB keeps the project rules whole and marks the omitted global tail explicitly", () => {
    const { rules, project } = rulesSetup({ globalChars: 40_000, projectChars: 5_000 });
    const t = loadRulesText(rules);
    assert.ok(t.text.length <= RULES_TEXT_CAP, `${t.text.length}`);
    assert.equal(t.truncated, true);
    assert.ok(t.text.includes(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8").trim()), "project rules intact");
    assert.match(t.text, /…\[rules truncated: [\d,]+ chars omitted from CLAUDE\.md\]/);
    assert.deepEqual(t.omitted.map((o) => o.id), ["user:CLAUDE.md"]);
    assert.ok(t.omitted[0].omittedChars > 8_000);
    assert.ok(t.text.indexOf("GLOBAL rule 0") < t.text.indexOf("PROJECT rule 0"), "text keeps discovery order");
    // workers get 12K: still project-first
    assert.equal(WORKER_RULES_CHARS, 12_000);
    const wt = workerRulesText(t);
    assert.ok(wt.length <= WORKER_RULES_CHARS);
    assert.ok(wt.includes(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8").trim()));
    assert.match(wt, /rules truncated: [\d,]+ chars omitted from CLAUDE\.md/);
    assert.equal(fitRulesSections([], 100).text, "");
    // Settings badge
    const badge = rulesTruncatedBadgeHtml({ truncated: true, omitted: t.omitted, cap: RULES_TEXT_CAP });
    assert.match(badge, /data-rules-truncated/);
    assert.match(badge, /Claude Code Global Rules: [\d,]+ chars omitted/);
    assert.equal(rulesTruncatedBadgeHtml({ truncated: false, omitted: [] }), "");
    assert.match(read("web", "settings_modal.js"), /rulesTruncatedBadgeHtml\(r\.active, esc\)/);
  });
});
