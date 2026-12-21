import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PLUGIN_PERMISSIONS, PLUGIN_TYPES, validateManifest, parsePinnedGithubSource, checkArchiveEntriesSafe,
  diffPermissions, createPluginRegistry,
} from "../server/plugins.mjs";
import { sandboxIframeHtml, createPluginMessageBridge, permissionBadgeHtml } from "../web/plugin_sandbox.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const base = () => ({
  id: "demo-plugin", name: "Demo", version: "1.0.0", type: "panel",
  description: "A demo", entry: "ui/index.html", permissions: ["ui_panel"],
});

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-plg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writePlugin(dir, manifest) {
  fs.mkdirSync(path.join(dir, "ui"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ui", "index.html"), "<p>hi</p>");
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  return dir;
}
function clock() { let t = 1000; return () => ++t; }

test("allowlists are frozen and never include vault/state", () => {
  assert.ok(Object.isFrozen(PLUGIN_PERMISSIONS));
  assert.deepEqual([...PLUGIN_TYPES], ["panel", "tool", "skill_pack"]);
  assert.ok(!PLUGIN_PERMISSIONS.includes("vault"));
  assert.ok(!PLUGIN_PERMISSIONS.includes("state_raw"));
});

test("validateManifest accepts valid and rejects bad fields", () => {
  const ok = validateManifest(base());
  assert.equal(ok.ok, true);
  assert.equal(ok.manifest.id, "demo-plugin");
  const bad = (patch) => validateManifest({ ...base(), ...patch });
  assert.equal(bad({ id: "Bad_ID" }).ok, false);
  assert.equal(bad({ id: "-x" }).ok, false);
  assert.equal(bad({ version: "1.0" }).ok, false);
  assert.equal(bad({ version: "1.0.0-beta" }).ok, false);
  assert.equal(bad({ entry: "../entry.js" }).ok, false);
  assert.equal(bad({ entry: "a/../../x.js" }).ok, false);
  assert.equal(bad({ entry: "/abs.js" }).ok, false);
  assert.equal(bad({ entry: "\\abs.js" }).ok, false);
  assert.equal(bad({ entry: "C:/x.js" }).ok, false);
  assert.equal(bad({ type: "daemon" }).ok, false);
  assert.equal(bad({ name: "" }).ok, false);
  assert.equal(bad({ description: "x".repeat(241) }).ok, false);
  const vault = bad({ permissions: ["vault"] });
  assert.equal(vault.ok, false);
  assert.match(vault.errors.join(" "), /unknown permission: vault/);
  assert.equal(bad({ permissions: ["state_raw"] }).ok, false);
  assert.equal(validateManifest(null).ok, false);
});

test("parsePinnedGithubSource enforces full commit pinning", () => {
  assert.deepEqual(parsePinnedGithubSource(`https://github.com/your-org/widget@${SHA}`), { ok: true, owner: "your-org", repo: "widget", commit: SHA });
  assert.equal(parsePinnedGithubSource(`https://github.com/your-org/widget/tree/${SHA}`).commit, SHA);
  for (const bad of [
    "https://github.com/your-org/widget@main",
    "https://github.com/your-org/widget/tree/main",
    "https://github.com/your-org/widget@0123abc",
    `https://gitlab.com/your-org/widget@${SHA}`,
    `https://github.com.evil.example/your-org/widget@${SHA}`,
    `http://github.com/your-org/widget@${SHA}`,
    `javascript:alert(1)//github.com/your-org/widget@${SHA}`,
    `file:///github.com/your-org/widget@${SHA}`,
    "https://github.com/your-org/widget",
    42,
  ]) assert.equal(parsePinnedGithubSource(bad).ok, false, String(bad));
});

test("checkArchiveEntriesSafe blocks zip-slip entries", () => {
  assert.equal(checkArchiveEntriesSafe(["plugin.json", "ui/index.html"]).ok, true);
  for (const e of ["../evil", "a/../../evil", "/etc/passwd", "C:\\a", "\\\\host\\share\\x", "a\0b", "\\root"]) {
    assert.equal(checkArchiveEntriesSafe(["ok.txt", e]).ok, false, JSON.stringify(e));
  }
});

test("diffPermissions reports added/removed", () => {
  assert.deepEqual(diffPermissions(["ui_panel"], ["ui_panel", "network"]), { added: ["network"], removed: [], requiresReapproval: true });
  assert.deepEqual(diffPermissions(["ui_panel", "network"], ["ui_panel"]), { added: [], removed: ["network"], requiresReapproval: false });
});

test("registry: install disabled, approval, update re-approval, broker, uninstall", async (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, "data");
  const src = writePlugin(path.join(root, "src"), base());
  const reg = createPluginRegistry({ dataDir, now: clock() });
  assert.equal(reg.localOnly, true);

  const rec = reg.installFromDir(src);
  assert.equal(rec.enabled, false);
  assert.deepEqual(rec.approvedPermissions, []);
  assert.ok(fs.existsSync(path.join(dataDir, "plugins-v2", "demo-plugin", "ui", "index.html")));
  const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "plugins.json"), "utf8"));
  assert.equal(persisted.localOnly, true);
  assert.equal(persisted.plugins["demo-plugin"].enabled, false);

  const broker = reg.createBroker("demo-plugin", {
    "ui.render": async (args) => `rendered:${args}`,
    "net.fetch": async () => "leak",
    "vault.read": async () => "secret",
  });
  await assert.rejects(broker.call("ui.render", "x"), /disabled/);

  assert.throws(() => reg.approveAndEnable("demo-plugin", []), /missing approval/);
  const enabled = reg.approveAndEnable("demo-plugin", ["ui_panel"]);
  assert.equal(enabled.enabled, true);
  assert.equal(await broker.call("ui.render", "x"), "rendered:x");
  await assert.rejects(broker.call("net.fetch"), /permission denied/);
  await assert.rejects(broker.call("vault.read"), /not allowed/);
  await assert.rejects(broker.call("state.raw"), /not allowed/);
  await assert.rejects(broker.call("__proto__"), /not allowed/);

  // Update with an ADDED permission → auto-disabled + requiresReapproval.
  writePlugin(src, { ...base(), version: "1.1.0", permissions: ["ui_panel", "network"] });
  const upd = reg.installFromDir(src);
  assert.equal(upd.enabled, false);
  assert.equal(upd.requiresReapproval, true);
  assert.deepEqual(upd.pendingPermissions, ["network"]);
  await assert.rejects(broker.call("ui.render", "x"), /disabled/);
  assert.throws(() => reg.approveAndEnable("demo-plugin", ["ui_panel"]), /network/);
  assert.equal(reg.approveAndEnable("demo-plugin", ["ui_panel", "network"]).enabled, true);
  assert.equal(await broker.call("net.fetch"), "leak");

  // Update that only REMOVES a permission keeps the plugin enabled and drops the approval.
  writePlugin(src, { ...base(), version: "1.2.0", permissions: ["ui_panel"] });
  const shrink = reg.installFromDir(src);
  assert.equal(shrink.enabled, true);
  assert.deepEqual(shrink.approvedPermissions, ["ui_panel"]);
  await assert.rejects(broker.call("net.fetch"), /permission denied/);

  // Reload from disk.
  const reg2 = createPluginRegistry({ dataDir });
  assert.equal(reg2.get("demo-plugin").manifest.version, "1.2.0");
  assert.equal(reg2.list().length, 1);

  reg.disable("demo-plugin");
  assert.equal(reg.get("demo-plugin").enabled, false);

  // Uninstall removes only inside plugins dir; sibling data survives.
  fs.writeFileSync(path.join(dataDir, "keep.txt"), "keep");
  assert.equal(reg.uninstall("demo-plugin"), true);
  assert.ok(!fs.existsSync(path.join(dataDir, "plugins-v2", "demo-plugin")));
  assert.ok(fs.existsSync(path.join(dataDir, "plugins-v2")));
  assert.ok(!fs.existsSync(path.join(dataDir, "plugins")), "v2.4: never creates server/extensions.mjs's plugins folder");
  assert.ok(fs.existsSync(path.join(dataDir, "keep.txt")));
  assert.equal(reg.get("demo-plugin"), null);
  assert.equal(reg.uninstall("demo-plugin"), false);
});

test("registry rejects UNC sources, invalid manifests, and symlink escapes", (t) => {
  const root = tmpDir(t);
  const reg = createPluginRegistry({ dataDir: path.join(root, "data"), now: clock() });
  assert.throws(() => reg.installFromDir("\\\\server\\share\\plugin"), /UNC/);
  assert.throws(() => reg.installFromDir("//server/share/plugin"), /UNC/);

  const badSrc = writePlugin(path.join(root, "bad"), { ...base(), permissions: ["vault"] });
  assert.throws(() => reg.installFromDir(badSrc), /invalid manifest/);

  const outside = path.join(root, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "index.js"), "steal()");
  const esc = path.join(root, "escape");
  fs.mkdirSync(esc, { recursive: true });
  fs.writeFileSync(path.join(esc, "plugin.json"), JSON.stringify({ ...base(), id: "escaper", entry: "lib/index.js" }));
  try {
    fs.symlinkSync(outside, path.join(esc, "lib"), "junction");
  } catch {
    t.diagnostic("symlink/junction creation unavailable; skipping escape check");
    return;
  }
  assert.throws(() => reg.installFromDir(esc), /escapes/);
  assert.equal(reg.get("escaper"), null);
  assert.ok(!fs.existsSync(path.join(root, "data", "plugins-v2", "escaper")));
});

test("copy skips symlinks inside an otherwise valid plugin", (t) => {
  const root = tmpDir(t);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "s");
  const src = writePlugin(path.join(root, "src"), base());
  try { fs.symlinkSync(outside, path.join(src, "linked"), "junction"); } catch { t.diagnostic("no junctions; skipping"); return; }
  const reg = createPluginRegistry({ dataDir: path.join(root, "data"), now: clock() });
  reg.installFromDir(src);
  assert.ok(!fs.existsSync(path.join(root, "data", "plugins-v2", "demo-plugin", "linked")));
});

test("sandboxIframeHtml is locked down and escaped", () => {
  const html = sandboxIframeHtml("demo-plugin", "/api/plugins/demo-plugin/ui/index.html", { title: `<b>"x"</b>` });
  assert.match(html, /sandbox="allow-scripts"/);
  assert.match(html, /referrerpolicy="no-referrer"/);
  assert.match(html, /class="plg-frame"/);
  assert.match(html, /data-plg-id="demo-plugin"/);
  for (const banned of ["allow-same-origin", "allow-top-navigation", "allow-forms", "allow-popups"]) assert.ok(!html.includes(banned), banned);
  assert.ok(html.includes("&lt;b&gt;&quot;x&quot;&lt;/b&gt;"));
  assert.ok(!html.includes("<b>"));
  assert.match(sandboxIframeHtml("p1", "http://127.0.0.1:4100/plugin/p1"), /src="http:\/\/127\.0\.0\.1:4100\/plugin\/p1"/);
  assert.ok(sandboxIframeHtml("p1", "blob:http://127.0.0.1:4100/0d3c1f2a-1111-2222-3333-444455556666"));
  for (const bad of [
    "javascript:alert(1)", "data:text/html,<script>1</script>", "https://evil.example/x", "http://localhost:1/x",
    "http://127.0.0.1.evil.example/x", "//evil.example/x", "/api/plugins/../vault", "/api/state", "/api/plugins/x\" onload=\"y",
  ]) assert.throws(() => sandboxIframeHtml("p1", bad), /src/, bad);
});

test("permissionBadgeHtml uses plain-English labels", () => {
  assert.match(permissionBadgeHtml("read_project"), />Reads project files</);
  assert.match(permissionBadgeHtml("network"), />Uses internet</);
  for (const p of PLUGIN_PERMISSIONS) assert.doesNotMatch(permissionBadgeHtml(p), /Unknown/);
  assert.match(permissionBadgeHtml("<vault>"), /Unknown permission/);
  assert.ok(!permissionBadgeHtml("<vault>").includes("<vault>"));
});

test("createPluginMessageBridge enforces source, nonce, pluginId, and method", async () => {
  const sent = [];
  const win = { postMessage: (msg, origin) => sent.push({ msg, origin }) };
  const other = { postMessage: () => assert.fail("should not reply to foreign windows") };
  const calls = [];
  const nonce = "n".repeat(24);
  const bridge = createPluginMessageBridge({
    pluginId: "demo-plugin", iframe: { contentWindow: win }, allowedMethods: new Set(["ui.render"]), nonce, target: null,
    onCall: async (method, args) => { calls.push([method, args]); if (args === "boom") throw new Error("kaboom"); return { done: args }; },
  });
  const req = (patch = {}) => ({ type: "hmd-plugin-req", id: "r1", pluginId: "demo-plugin", nonce, method: "ui.render", args: 1, ...patch });
  const flush = () => new Promise((r) => setTimeout(r, 5));

  assert.equal(bridge.handleMessage({ source: other, data: req() }), false);
  assert.equal(bridge.handleMessage({ source: win, data: req({ nonce: "wrong".repeat(5) }) }), false);
  assert.equal(bridge.handleMessage({ source: win, data: req({ pluginId: "other-plugin" }) }), false);
  assert.equal(bridge.handleMessage({ source: win, data: req({ method: "vault.read" }) }), false);
  await flush();
  assert.equal(calls.length, 0);
  assert.deepEqual(sent.map((s) => s.msg), [{ type: "hmd-plugin-res", id: "r1", ok: false, error: "method not allowed" }]);

  sent.length = 0;
  assert.equal(bridge.handleMessage({ source: win, data: req({ id: "r2", args: 7 }) }), true);
  await flush();
  assert.deepEqual(calls, [["ui.render", 7]]);
  assert.deepEqual(sent[0].msg, { type: "hmd-plugin-res", id: "r2", ok: true, result: { done: 7 } });

  bridge.handleMessage({ source: win, data: req({ id: "r3", args: "boom" }) });
  await flush();
  assert.deepEqual(sent[1].msg, { type: "hmd-plugin-res", id: "r3", ok: false, error: "kaboom" });

  bridge.destroy();
  assert.equal(bridge.handleMessage({ source: win, data: req({ id: "r4" }) }), false);
  assert.throws(() => createPluginMessageBridge({ pluginId: "p", iframe: {}, onCall() {}, nonce: "short", target: null }), /nonce/);
});
