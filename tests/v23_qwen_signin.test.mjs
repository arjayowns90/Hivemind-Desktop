// v2.3 Qwen Code sign-in detection: a bare ~/.qwen/settings.json is NOT a sign-in (Qwen writes it before any login and
// then fails with "No auth type is selected"); a selected auth type, OAuth creds or an API key env var are.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasCliSignIn, looksLikeAuthError, qwenAuthTypeSelected, buildProviders } from "../server/discovery.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-qwen-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
let n = 0;
/** A fixture home with ~/.qwen/<file> = content for each entry. */
function home(files = {}) {
  const h = path.join(tmpRoot, `home-${++n}`);
  fs.mkdirSync(path.join(h, ".qwen"), { recursive: true });
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(h, ".qwen", f), typeof c === "string" ? c : JSON.stringify(c));
  return h;
}
const signedIn = (h, env = {}) => hasCliSignIn("qwen", { env, home: h, platform: "win32" });
const qwenProvider = (h, opts = {}) => buildProviders({ clis: { qwen: { found: true, path: "qwen.cmd" } }, env: {}, home: h, platform: "win32", ...opts }).qwen;

describe("v2.3 Qwen sign-in from fixture homes", () => {
  test("bare settings.json with no auth type -> needsSignIn: true", () => {
    const h = home({ "settings.json": { theme: "Dracula", mcpServers: {} } });
    assert.equal(signedIn(h), false);
    const p = qwenProvider(h);
    assert.equal(p.needsSignIn, true); assert.equal(p.signedIn, false); assert.equal(p.available, false);
  });
  test("settings.json with selectedAuthType (or the newer security.auth.selectedType / authType) -> signed in", () => {
    for (const cfg of [{ selectedAuthType: "qwen-oauth" }, { security: { auth: { selectedType: "openai" } } }, { authType: "qwen-oauth" }]) {
      const h = home({ "settings.json": cfg });
      assert.equal(signedIn(h), true, JSON.stringify(cfg));
      assert.equal(qwenProvider(h).needsSignIn, false, JSON.stringify(cfg));
    }
  });
  test("empty / blank / non-string auth types, corrupt JSON, an array and a huge file all stay signed out", () => {
    for (const c of [{ selectedAuthType: "" }, { selectedAuthType: "   " }, { selectedAuthType: 7 }, { security: { auth: {} } }, "{ not json", "[]", "", `{"selectedAuthType":"x","pad":"${"a".repeat(300 * 1024)}"}`]) {
      assert.equal(signedIn(home({ "settings.json": c })), false, String(typeof c === "string" ? c.slice(0, 30) : JSON.stringify(c)));
    }
    assert.equal(signedIn(home({ "settings.json": "﻿{\"selectedAuthType\":\"qwen-oauth\"}" })), true, "a UTF-8 BOM is fine");
  });
  test("OAuth creds or an API key env var sign in without any settings.json", () => {
    assert.equal(signedIn(home({ "oauth_creds.json": { x: 1 } })), true);
    assert.equal(signedIn(home({}), { DASHSCOPE_API_KEY: "k" }), true);
    assert.equal(signedIn(home({ "settings.json": {} }), { QWEN_API_KEY: "k" }), true);
    assert.equal(signedIn(home({})), false, "nothing at all");
  });
  test("privacy: the settings reader only ever sees settings.json and the result is a plain boolean", () => {
    const seen = [];
    const h = path.join(tmpRoot, "virtual-home");
    const r = hasCliSignIn("qwen", { env: {}, home: h, exists: () => true, readSettings: (p) => { seen.push(p); return JSON.stringify({ selectedAuthType: "openai", apiKey: "sk-secret" }); } });
    // oauth_creds.json "exists" here, so the reader is never needed
    assert.equal(r, true); assert.deepEqual(seen, []);
    const r2 = hasCliSignIn("qwen", { env: {}, home: h, exists: (f) => f.endsWith("settings.json"), readSettings: (p) => { seen.push(p); return "{\"apiKey\":\"sk-secret\"}"; } });
    assert.equal(r2, false); assert.equal(typeof r2, "boolean");
    assert.deepEqual(seen, [path.join(h, ".qwen", "settings.json")], "only settings.json is read, never a credential file");
    assert.equal(qwenAuthTypeSelected(""), false); assert.equal(qwenAuthTypeSelected(path.join(h, "missing.json")), false);
  });
});

describe("v2.3 runtime 'No auth type is selected' flags needsSignIn", () => {
  test("looksLikeAuthError matches Qwen's message case-insensitively", () => {
    for (const t of ["No auth type is selected. Please configure an auth type in settings.json", "Error: no auth type selected", "[API Error] NO AUTH TYPE IS SELECTED"]) assert.equal(looksLikeAuthError(t), true, t);
    assert.equal(looksLikeAuthError("selected the auth module type for the report"), false);
  });
  test("a runtime auth failure marks a configured Qwen as needsSignIn: true", () => {
    const h = home({ "settings.json": { selectedAuthType: "qwen-oauth" } });
    assert.equal(qwenProvider(h).needsSignIn, false);
    const p = qwenProvider(h, { authFailedClis: new Set(looksLikeAuthError("No auth type is selected") ? ["qwen"] : []) });
    assert.equal(p.needsSignIn, true); assert.equal(p.available, false);
  });
});
