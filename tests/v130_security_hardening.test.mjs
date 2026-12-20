// Hivemind Desktop v1.3.0 Wave 1: Security Hardening & Free Ed25519 Release Signing regression tests.
// 100% headless / window-free / offline: never touches real user data folders or live desktop windows.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { startServer, isAllowedOrigin } from "../server/index.mjs";
import { DEFAULT_REPO, normalizeUpdateSettings, pickSetupAsset, createUpdateChecker } from "../server/updater.mjs";
import { createUpdateInstaller, verifyInstaller, buildHandoffScript } from "../server/update_installer.mjs";
import { RELEASE_PUBLIC_KEY_PEM, PUBLIC_KEY_FINGERPRINT, signReleasePayload, verifyReleaseSignature, canonicalSignPayload } from "../server/update_signing.mjs";
import {
  SHELL_CSP, BLOCKED_EXTENSIONS, isBlockedExtension, isBlockedTarget,
  assertContainedReadableFile, validateFaviconUrl, fetchSafeFavicon,
} from "../server/local_open.mjs";
import {
  GITHUB_URL_RE, parseToml, sanitizePluginCss, loadPluginCss,
  installPluginFromDir, installPluginFromGithub,
} from "../server/extensions.mjs";
import { resolveDirectCommand } from "../server/subprocess.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createModelManager, safeModelUrl, MODEL_REDIRECT_HOSTS } from "../server/voice_models.mjs";
import { createTarSink, safeEntryPath, MAX_EXTRACTED_BYTES, MAX_FILES, MAX_META_BYTES } from "../server/untar.mjs";
import { emptyMcpConfigPath, configureMcp, mcpLaunchOptions, buildClaudeArgs } from "../server/runners.mjs";
import { isLocalUrl } from "../server/discovery.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-sec130-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let seq = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };

const sha256Hex = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const fakeExe = (size = 200_000) => { const b = Buffer.alloc(size, 0x41); b[0] = 0x4d; b[1] = 0x5a; return b; };
const makeKeypair = () => crypto.generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-bytes-for-test")]);

const quietServerOpts = (root, extra = {}) => ({
  port: 0,
  dataDir: path.join(root, "data"),
  swarmStatePath: path.join(root, "swarm.json"),
  homeDir: path.join(root, "home"),
  startScheduler: false,
  liveSyncOptions: false,
  workTimerOptions: false,
  discover: async () => ({ clis: {}, local: {}, providers: {} }),
  agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
  telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-tel", k)])),
  hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
  openLocal: async () => ({ ok: true }),
  ...extra,
});

// ============================================================ 1. P0 Auto-Updater + Ed25519 Signing
describe("1. P0: Ed25519 Release Signing & Auto-Updater Hardening", () => {
  test("update_signing.mjs: baked public key + fingerprint, valid sign/verify, forged/wrong-key/tampered rejected", () => {
    assert.match(RELEASE_PUBLIC_KEY_PEM, /^-----BEGIN PUBLIC KEY-----\r?\n[\s\S]+\r?\n-----END PUBLIC KEY-----$/);
    assert.doesNotMatch(RELEASE_PUBLIC_KEY_PEM, /PRIVATE KEY/);
    assert.match(PUBLIC_KEY_FINGERPRINT, /^[0-9a-f]{64}$/);
    const kp1 = makeKeypair();
    const kp2 = makeKeypair();
    const digest = sha256Hex(Buffer.from("release-binary"));
    const sig = signReleasePayload({ version: "1.3.0", sha256: digest }, kp1.privateKey);
    assert.equal(sig.version, "1.3.0");
    assert.equal(sig.sha256, digest);
    assert.equal(typeof sig.signature, "string");
    assert.ok(canonicalSignPayload({ version: "1.3.0", sha256: digest }).includes(digest));

    // Valid verification
    const ok = verifyReleaseSignature(sig, { expectedVersion: "1.3.0", expectedSha256: digest, publicKey: kp1.publicKey });
    assert.equal(ok.ok, true);

    // Wrong key fails closed
    assert.throws(() => verifyReleaseSignature(sig, { expectedVersion: "1.3.0", expectedSha256: digest, publicKey: kp2.publicKey }), /signature/i);
    // Forged signature fails closed
    const forged = { ...sig, signature: Buffer.alloc(64, 0xaa).toString("base64") };
    assert.throws(() => verifyReleaseSignature(forged, { expectedVersion: "1.3.0", expectedSha256: digest, publicKey: kp1.publicKey }), /signature/i);
    // Version mismatch fails closed
    assert.throws(() => verifyReleaseSignature(sig, { expectedVersion: "9.9.9", expectedSha256: digest, publicKey: kp1.publicKey }), /version/i);
    // Hash mismatch fails closed
    assert.throws(() => verifyReleaseSignature(sig, { expectedVersion: "1.3.0", expectedSha256: "0".repeat(64), publicKey: kp1.publicKey }), /checksum|sha-?256|hash/i);
    // Missing signature fails closed
    assert.throws(() => verifyReleaseSignature(null, { expectedVersion: "1.3.0", expectedSha256: digest, publicKey: kp1.publicKey }), /signature/i);
  });

  test("scripts/sign_release.mjs: signs an installer to <path>.sig and --verify catches tampering", () => {
    const dir = tmp("sign-cli");
    const kp = makeKeypair();
    const privFile = path.join(dir, "test-priv.pem");
    const pubFile = path.join(dir, "test-pub.pem");
    const binFile = path.join(dir, "Hivemind-Desktop-Setup.exe");
    fs.writeFileSync(privFile, kp.privateKey, { mode: 0o600 });
    fs.writeFileSync(pubFile, kp.publicKey);
    fs.writeFileSync(binFile, fakeExe(150_000));

    const script = path.join(ROOT, "scripts", "sign_release.mjs");
    const out = execFileSync(process.execPath, [script, binFile, "--version", "1.3.0", "--key", privFile], { encoding: "utf8", windowsHide: true });
    assert.doesNotMatch(out, /PRIVATE KEY/, "must never print private key");
    const sigFile = `${binFile}.sig`;
    assert.ok(fs.existsSync(sigFile));
    const parsed = JSON.parse(fs.readFileSync(sigFile, "utf8"));
    assert.equal(parsed.version, "1.3.0");
    assert.equal(parsed.sha256, sha256Hex(fs.readFileSync(binFile)));

    // Verify succeeds
    execFileSync(process.execPath, [script, "--verify", binFile, "--pubkey", pubFile], { encoding: "utf8", windowsHide: true });

    // Tamper 1 byte -> --verify exits non-zero
    const tampered = fs.readFileSync(binFile);
    tampered[500] ^= 0xff;
    fs.writeFileSync(binFile, tampered);
    assert.throws(() => execFileSync(process.execPath, [script, "--verify", binFile, "--pubkey", pubFile], { stdio: "pipe", windowsHide: true }));
  });

  test("updater.mjs: extracts sha256 + sigUrl and locks updates.repo to DEFAULT_REPO unless allowCustomRepo: true", async (t) => {
    assert.ok(DEFAULT_REPO && DEFAULT_REPO.includes("/"));
    const gh = ["https://github", "com"].join(".");
    const dl = `${gh}/${DEFAULT_REPO}/releases/download/v2.0.0`;
    const assets = [
      { name: "Hivemind-Desktop-Setup.exe", size: 200_000, state: "uploaded", digest: `sha256:${"ab".repeat(32)}`, browser_download_url: `${dl}/Hivemind-Desktop-Setup.exe` },
      { name: "Hivemind-Desktop-Setup.exe.sig", size: 256, state: "uploaded", browser_download_url: `${dl}/Hivemind-Desktop-Setup.exe.sig` },
    ];
    const picked = pickSetupAsset(assets, DEFAULT_REPO, { arch: "x64" });
    assert.equal(picked.sha256, "ab".repeat(32));
    assert.equal(picked.sigUrl, `${dl}/Hivemind-Desktop-Setup.exe.sig`);

    // normalizeUpdateSettings rejects custom repo when allowCustomRepo: false
    assert.throws(() => normalizeUpdateSettings({ repo: "evil-org/hijack" }, undefined, { allowCustomRepo: false }), (e) => e.status === 403);
    // Accepts DEFAULT_REPO
    assert.equal(normalizeUpdateSettings({ check: true, repo: DEFAULT_REPO }, undefined, { allowCustomRepo: false }).repo, DEFAULT_REPO);

    // Server rejects arbitrary updates.repo via POST /api/updates/settings by default
    const root = tmp("upd-lock");
    const app = await startServer(quietServerOpts(root, { requireAuth: false }));
    t.after(() => app.close());
    const r = await fetch(`${app.url}/api/updates/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ check: true, repo: "attacker/fake-hmd" }),
    });
    assert.equal(r.status, 403);
  });

  test("update_installer.mjs: fails closed on missing SHA-256, missing/forged/wrong-key Ed25519 sig, stages in <dataDir>/updates/<rand>", async () => {
    const body = fakeExe(200_000);
    const digest = sha256Hex(body);
    const kp = makeKeypair();
    const otherKp = makeKeypair();
    const sig = signReleasePayload({ version: "2.0.0", sha256: digest }, kp.privateKey);

    // verifyInstaller fails closed without expectedSha256
    assert.throws(() => verifyInstaller({ head: body.subarray(0, 2), size: body.length, sha256: digest, expectedSha256: null, signature: sig, version: "2.0.0", publicKey: kp.publicKey }), /checksum|sha-?256/i);
    // verifyInstaller fails closed without signature when requireSignature is true (default)
    assert.throws(() => verifyInstaller({ head: body.subarray(0, 2), size: body.length, sha256: digest, expectedSha256: digest, signature: null, version: "2.0.0", publicKey: kp.publicKey }), /signature/i);
    // verifyInstaller fails closed with wrong key
    assert.throws(() => verifyInstaller({ head: body.subarray(0, 2), size: body.length, sha256: digest, expectedSha256: digest, signature: sig, version: "2.0.0", publicKey: otherKp.publicKey }), /signature/i);
    // verifyInstaller passes with valid SHA-256 + Ed25519 signature
    verifyInstaller({ head: body.subarray(0, 2), size: body.length, sha256: digest, expectedSha256: digest, signature: sig, version: "2.0.0", publicKey: kp.publicKey });

    // Handoff script fails closed when sha256 is empty (no `-not $sha256 -or`)
    const ps = buildHandoffScript({ installer: "C:\\x\\a.exe", sha256: digest, self: "C:\\x\\a.ps1", ready: "C:\\x\\a.ready" });
    assert.doesNotMatch(ps, /-not \$sha256 -or/i, "handoff script must never skip SHA-256 verification");
    assert.throws(() => buildHandoffScript({ installer: "C:\\x\\a.exe", sha256: "", self: "C:\\x\\a.ps1", ready: "C:\\x\\a.ready" }), /sha-?256|checksum/i);

    // End-to-end staging under <dataDir>/updates/<rand> (never os.tmpdir())
    const dataDir = tmp("upd-stage");
    const gh = ["https://github", "com"].join(".");
    const dl = `${gh}/${DEFAULT_REPO}/releases/download/v2.0.0`;
    let spawnedPs1 = null;
    const inst = createUpdateInstaller({
      dataDir,
      platform: "win32",
      publicKey: kp.publicKey,
      getStatus: () => ({
        repo: DEFAULT_REPO, updateAvailable: true, latest: "2.0.0",
        assetUrl: `${dl}/Hivemind-Desktop-Setup.exe`, assetSize: body.length,
        assetSha256: digest, assetSigUrl: `${dl}/Hivemind-Desktop-Setup.exe.sig`,
      }),
      fetchImpl: async (u) => {
        if (String(u).endsWith(".sig")) return new Response(JSON.stringify(sig), { status: 200 });
        return new Response(body, { status: 200, headers: { "content-length": String(body.length) } });
      },
      spawnImpl: (_f, args) => {
        spawnedPs1 = args[args.indexOf("-File") + 1];
        fs.writeFileSync(spawnedPs1.replace(/\.ps1$/, ".ready"), "ready");
        return { on() {}, unref() {} };
      },
      readyPollMs: 5, readyTimeoutMs: 400, exitFallbackMs: 5000,
    });
    inst.install();
    await inst.done();
    assert.equal(inst.progress().stage, "installing");
    assert.ok(spawnedPs1, "helper launched");
    const updatesDir = path.join(dataDir, "updates");
    assert.ok(path.resolve(spawnedPs1).startsWith(path.resolve(updatesDir) + path.sep), "staged inside <dataDir>/updates/<rand>");
    assert.notEqual(path.dirname(path.resolve(spawnedPs1)), path.resolve(updatesDir), "staged inside a random subdir, not flat");
  });
});

// ============================================================ 2. P0 Standalone Auth + Origin/Sec-Fetch-Site Wall
describe("2. P0: Standalone Auth & Origin / Sec-Fetch-Site Wall", () => {
  test("isAllowedOrigin accepts only loopback:<port> and tauri://localhost", () => {
    assert.equal(isAllowedOrigin("http://127.0.0.1:4789", 4789), true);
    assert.equal(isAllowedOrigin("http://localhost:4789", 4789), true);
    assert.equal(isAllowedOrigin("http://[::1]:4789", 4789), true);
    assert.equal(isAllowedOrigin("tauri://localhost", 4789), true);
    for (const bad of ["https://evil.example", "http://127.0.0.1:9999", "http://localhost:80", "null", "", "https://127.0.0.1:4789", "http://127.0.0.1.evil.com:4789"]) {
      assert.equal(isAllowedOrigin(bad, 4789), false, String(bad));
    }
  });

  test("server enforces Origin and Sec-Fetch-Site on /api/* (403 on cross-site / bad origin)", async (t) => {
    const root = tmp("csrf");
    const TOKEN = "a".repeat(64);
    const app = await startServer(quietServerOpts(root, { requireAuth: true, accessToken: TOKEN }));
    t.after(() => app.close());

    // Valid same-origin passes
    const ok = await fetch(`${app.url}/api/about`, {
      headers: { "x-hivemind-token": TOKEN, origin: `http://127.0.0.1:${app.port}`, "sec-fetch-site": "same-origin" },
    });
    assert.equal(ok.status, 200);

    // Cross-site Origin -> 403
    const badOrigin = await fetch(`${app.url}/api/about`, {
      headers: { "x-hivemind-token": TOKEN, origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    // Null Origin (sandboxed iframe) -> 403
    const nullOrigin = await fetch(`${app.url}/api/about`, {
      headers: { "x-hivemind-token": TOKEN, origin: "null" },
    });
    assert.equal(nullOrigin.status, 403);

    // Wrong loopback port Origin -> 403
    const wrongPort = await fetch(`${app.url}/api/about`, {
      headers: { "x-hivemind-token": TOKEN, origin: `http://127.0.0.1:${app.port + 1}` },
    });
    assert.equal(wrongPort.status, 403);

    // Sec-Fetch-Site: cross-site -> 403 even without Origin
    const crossSite = await fetch(`${app.url}/api/about`, {
      headers: { "x-hivemind-token": TOKEN, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    // Sec-Fetch-Site: same-site -> 403
    const sameSite = await fetch(`${app.url}/api/about`, {
      headers: { "x-hivemind-token": TOKEN, "sec-fetch-site": "same-site" },
    });
    assert.equal(sameSite.status, 403);
  });

  test("standalone server/index.mjs defaults requireAuth: true and prints #token= launch URL", async () => {
    const root = tmp("standalone");
    const env = { ...process.env, PORT: "0", HIVEMIND_DESKTOP_DATA_DIR: path.join(root, "data") };
    delete env.HIVEMIND_ACCESS_TOKEN;
    delete env.HIVEMIND_PARENT_PID;
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [path.join(ROOT, "server", "index.mjs")], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    try {
      const urlWithToken = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for server startup; stdout=${stdout}`)), 10_000);
        child.stdout.on("data", (d) => {
          stdout += d.toString("utf8");
          const m = /(http:\/\/127\.0\.0\.1:\d+)\/#token=([0-9a-f]{32,})/.exec(stdout);
          if (m) { clearTimeout(timer); resolve({ base: m[1], token: m[2] }); }
        });
        child.once("exit", (c) => { clearTimeout(timer); reject(new Error(`server exited early (${c}); stdout=${stdout}`)); });
      });
      // Without token -> 401
      const unauth = await fetch(`${urlWithToken.base}/api/about`);
      assert.equal(unauth.status, 401);
      // With printed token -> 200
      const authed = await fetch(`${urlWithToken.base}/api/about`, { headers: { "x-hivemind-token": urlWithToken.token } });
      assert.equal(authed.status, 200);
    } finally {
      child.kill("SIGTERM");
    }
  });
});

// ============================================================ 3. P1 File Read Containment
describe("3. P1: /api/file/content & /api/file/preview Containment", () => {
  test("blocks files outside project folders, symlinks escaping project, and sensitive folders with 403", async (t) => {
    const root = tmp("contain");
    const proj = path.join(root, "proj");
    const outside = path.join(root, "outside");
    const fakeSsh = path.join(proj, ".ssh");
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(fakeSsh, { recursive: true });
    fs.writeFileSync(path.join(proj, "ok.txt"), "safe");
    fs.writeFileSync(path.join(proj, "ok.png"), PNG);
    fs.writeFileSync(path.join(outside, ".env"), "SECRET=123");
    fs.writeFileSync(path.join(outside, "leak.png"), PNG);
    fs.writeFileSync(path.join(fakeSsh, "id_rsa"), "PRIVATE");

    const app = await startServer(quietServerOpts(root, { requireAuth: false }));
    t.after(() => app.close());
    const pr = await (await fetch(`${app.url}/api/projects`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Proj", path: proj }),
    })).json();

    // Allowed project file works
    const okTxt = await fetch(`${app.url}/api/file/content?path=${encodeURIComponent("ok.txt")}&projectId=${pr.id}`);
    assert.equal(okTxt.status, 200);
    const okPng = await fetch(`${app.url}/api/file/preview?path=${encodeURIComponent("ok.png")}&projectId=${pr.id}`);
    assert.equal(okPng.status, 200);

    // Outside project -> 403
    const outTxt = await fetch(`${app.url}/api/file/content?path=${encodeURIComponent(path.join(outside, ".env"))}`);
    assert.equal(outTxt.status, 403);
    const outPng = await fetch(`${app.url}/api/file/preview?path=${encodeURIComponent(path.join(outside, "leak.png"))}`);
    assert.equal(outPng.status, 403);
    // Traversal outside project -> 403
    const trav = await fetch(`${app.url}/api/file/content?path=${encodeURIComponent("../outside/.env")}&projectId=${pr.id}`);
    assert.equal(trav.status, 403);
    // Sensitive folder inside project (.ssh) -> 403
    const ssh = await fetch(`${app.url}/api/file/content?path=${encodeURIComponent(".ssh/id_rsa")}&projectId=${pr.id}`);
    assert.equal(ssh.status, 403);

    // Symlink inside project pointing outside -> 403 (best-effort if OS permits symlinks)
    const linkFile = path.join(proj, "escape.txt");
    let linked = false;
    try { fs.symlinkSync(path.join(outside, ".env"), linkFile); linked = true; } catch { /* unprivileged Windows without Dev Mode */ }
    if (linked) {
      const sym = await fetch(`${app.url}/api/file/content?path=${encodeURIComponent("escape.txt")}&projectId=${pr.id}`);
      assert.equal(sym.status, 403);
    }

    // Direct helper check for symlink/containment
    assert.throws(() => assertContainedReadableFile(path.join(outside, ".env"), { allowedRoots: [proj] }), (e) => e.status === 403);
  });
});

// ============================================================ 4. P1 CSP, Referrer-Policy, Favicon Proxy, Plugin Security
describe("4. P1: Strict CSP, Referrer-Policy, Favicon Proxy, Plugin CSS & Symlink/TOML Containment", () => {
  test("index.html serves hardened CSP + Referrer-Policy: no-referrer, and tauri.conf.json sets a non-null CSP", async (t) => {
    for (const part of ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "frame-src 'self'", "object-src 'none'", "base-uri 'none'"]) {
      assert.ok(SHELL_CSP.includes(part), `SHELL_CSP includes ${part}`);
    }
    const conf = JSON.parse(read("src-tauri", "tauri.conf.json"));
    assert.equal(typeof conf.app.security.csp, "string");
    assert.ok(conf.app.security.csp.includes("default-src 'self'"));

    const root = tmp("csp");
    const app = await startServer(quietServerOpts(root, { requireAuth: false }));
    t.after(() => app.close());
    const r = await fetch(`${app.url}/`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-security-policy"), SHELL_CSP);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  });

  test("favicon proxy blocks SSRF (loopback, private IPs, metadata, bad redirect, oversized, non-image)", async () => {
    for (const bad of [
      "http://127.0.0.1/favicon.ico",
      "http://localhost:4789/api/state",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/a.png",
      "http://192.168.1.1/a.png",
      "http://172.16.0.1/a.png",
      "http://[::1]/a.png",
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
    ]) {
      await assert.rejects(() => validateFaviconUrl(bad, { lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }] }), (e) => e.status === 400 || e.status === 403, bad);
    }

    // DNS rebinding to loopback blocked
    await assert.rejects(() => validateFaviconUrl("https://rebind.example/fav.png", { lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }] }), (e) => e.status === 403);

    // Redirect to loopback blocked
    await assert.rejects(() => fetchSafeFavicon("https://pub.example/fav.png", {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:4789/secret" } }),
    }), (e) => e.status === 403);

    // Non-image content-type blocked
    await assert.rejects(() => fetchSafeFavicon("https://pub.example/fav.png", {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => new Response("<html>x</html>", { status: 200, headers: { "content-type": "text/html" } }),
    }), (e) => e.status === 415);

    // Oversized (> 64 KB) blocked
    await assert.rejects(() => fetchSafeFavicon("https://pub.example/big.png", {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => new Response(Buffer.alloc(70 * 1024, 1), { status: 200, headers: { "content-type": "image/png" } }),
    }), (e) => e.status === 413);

    // Valid small raster image succeeds
    const ok = await fetchSafeFavicon("https://pub.example/fav.png", {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }),
    });
    assert.equal(ok.contentType, "image/png");
    assert.deepEqual(ok.body, PNG);
  });

  test("plugin CSS sanitizer strips @import and external url(http/https///), preserves safe rules", () => {
    const evil = `
      @import url("https://evil.example/steal.css");
      @im/*x*/port "http://evil.example/a.css";
      body { background: url(https://evil.example/leak?t=1); color: #fff; }
      .a { background-image: url("//evil.example/leak.png"); }
      .b { background-image: u\\72 l("https://evil.example/escaped.png"); }
      .ok { border: 1px solid #333; }
    `;
    const clean = sanitizePluginCss(evil);
    assert.doesNotMatch(clean, /evil\.example/i);
    assert.doesNotMatch(clean, /@import/i);
    assert.match(clean, /color:\s*#fff/);
    assert.match(clean, /border:\s*1px solid #333/);

    const data = tmp("plug-css");
    const pdir = path.join(data, "plugins", "demo-theme");
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, "hivemind-plugin.json"), JSON.stringify({ id: "demo-theme", name: "Demo", cssFile: "theme.css" }));
    fs.writeFileSync(path.join(pdir, "theme.css"), evil);
    const loaded = loadPluginCss(data, "demo-theme");
    assert.doesNotMatch(loaded, /evil\.example/i);
    assert.match(loaded, /color:\s*#fff/);
  });

  test("plugin installer rejects dot-only GitHub repos, passes hardened git clone flags, blocks TOML prototype pollution", async () => {
    for (const bad of ["https://github.com/your-org/..", "https://github.com/your-org/.", "https://github.com/your-org/..git", "https://github.com/../repo"]) {
      assert.equal(GITHUB_URL_RE.test(bad), false, bad);
    }
    assert.equal(GITHUB_URL_RE.test("https://github.com/your-org/my-plugin"), true);

    const extSrc = read("server", "extensions.mjs");
    assert.match(extSrc, /"core\.symlinks=false"/);
    assert.match(extSrc, /"core\.hooksPath=\/dev\/null"/);

    // TOML prototype pollution blocked & null-prototype tables
    assert.throws(() => parseToml("[__proto__]\npolluted = true\n"), /forbidden/i);
    assert.throws(() => parseToml("[a.constructor]\nx = 1\n"), /forbidden/i);
    assert.throws(() => parseToml("[a]\nprototype = 1\n"), /forbidden/i);
    assert.throws(() => parseToml('a = { __proto__ = 1 }\n'), /forbidden/i);
    const safe = parseToml('[mcp_servers.demo]\ncommand = "node"\n');
    assert.equal(Object.getPrototypeOf(safe), null);
    assert.equal(Object.getPrototypeOf(safe.mcp_servers), null);
    assert.equal(({}).polluted, undefined);

    // Symlink containment in installPluginFromDir (junction/symlink test when OS allows)
    const dir = tmp("plug-sym");
    const src = path.join(dir, "src");
    const data = path.join(dir, "data");
    const secret = path.join(dir, "secret.css");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(secret, "body { color: red; }");
    fs.writeFileSync(path.join(src, "hivemind-plugin.json"), JSON.stringify({ id: "sym-test", name: "Sym", cssFile: "sub/theme.css" }));
    const outsideDir = path.join(dir, "outside-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "theme.css"), "body { color: red; }");
    let junctionOk = false;
    try { fs.symlinkSync(outsideDir, path.join(src, "sub"), "junction"); junctionOk = true; } catch { /* skip if disallowed */ }
    if (junctionOk) {
      assert.throws(() => installPluginFromDir(src, data), /escapes/i);
    }
    // Verify installPluginFromGithub rejects dot-only repo
    await assert.rejects(() => installPluginFromGithub("https://github.com/your-org/..", data, { gitImpl: async () => ({ ok: true }) }), /GitHub/i);
  });
});

// ============================================================ 5. P2 & Low Hardening
describe("5. P2 & Low Hardening", () => {
  test("subprocess.mjs & state_store.mjs reject shell metacharacters in .cmd/.bat paths and cliOverrides", () => {
    for (const bad of ["C:\\x\\a&calc.cmd", "C:\\x\\a|b.bat", "C:\\x\\a%PATH%.cmd", "C:\\x\\a\"b.cmd", "C:\\x\\a\nb.cmd"]) {
      assert.throws(() => resolveDirectCommand(bad, [], { platform: "win32" }), /unsafe/i, bad);
    }
    const root = tmp("store-cli");
    const st = new StateStore({ dataDir: path.join(root, "data"), swarmStatePath: path.join(root, "swarm.json") });
    assert.throws(() => st.updateSettings({ cliOverrides: { claude: "C:\\bin\\claude.cmd & calc.exe" } }), /metacharacter|unsafe|invalid/i);
    assert.throws(() => st.updateSettings({ cliOverrides: { claude: "C:\\bin\\claude%OS%.cmd" } }), /metacharacter|unsafe|invalid/i);
    // Legitimate path with spaces and parentheses still works
    st.updateSettings({ cliOverrides: { claude: "C:\\Program Files (x86)\\Claude\\claude.exe" } });
    assert.equal(st.state.settings.cliOverrides.claude, "C:\\Program Files (x86)\\Claude\\claude.exe");
  });

  test("voice_models.mjs: manual redirects (HTTPS + allowlist) and optional pinned sha256", async () => {
    assert.ok(MODEL_REDIRECT_HOSTS.includes("objects.githubusercontent.com"));
    assert.ok(MODEL_REDIRECT_HOSTS.includes("huggingface.co"));
    assert.equal(safeModelUrl("http://github.com/your-org/b"), null);
    assert.equal(safeModelUrl("https://evil.example/a.tar.bz2"), null);
    assert.ok(safeModelUrl("https://cas-bridge.xethub.hf.co/file.bin"));

    const modelsDir = path.join(tmp("vm-sec"), "models");
    // Redirect to evil host fails closed
    const badRedir = createModelManager({
      modelsDir,
      platform: "win32",
      arch: "x64",
      plan: () => [{ url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1/a.tar.gz", layout: "top", top: "a", into: "." }],
      fetchImpl: async (_u, o) => {
        assert.equal(o.redirect, "manual");
        return new Response(null, { status: 302, headers: { location: "https://evil.example/payload.tar.gz" } });
      },
    });
    fs.mkdirSync(path.join(modelsDir, "runtime"), { recursive: true });
    fs.writeFileSync(path.join(modelsDir, "runtime", ".hmd_installed.json"), "{}");
    badRedir.download("piper");
    await badRedir.idle();
    assert.match(badRedir.status().find((x) => x.id === "piper").error, /refusing|redirect|evil\.example/i);

    // Pinned sha256 mismatch fails closed
    const badSha = createModelManager({
      modelsDir,
      platform: "win32",
      arch: "x64",
      plan: () => [{ url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1/a.tar.gz", sha256: "0".repeat(64), layout: "top", top: "a", into: "." }],
      fetchImpl: async () => new Response(Buffer.from("wrong-bytes"), { status: 200 }),
    });
    badSha.download("piper");
    await badSha.idle();
    assert.match(badSha.status().find((x) => x.id === "piper").error, /sha-?256|checksum/i);
  });

  test("untar.mjs: blocks NTFS ADS colons and enforces bomb limits (bytes, files, meta)", () => {
    assert.ok(MAX_EXTRACTED_BYTES <= 2 * 1024 * 1024 * 1024);
    assert.ok(MAX_FILES <= 4096);
    assert.equal(MAX_META_BYTES, 64 * 1024);
    const dest = tmp("untar-sec");
    assert.throws(() => safeEntryPath(dest, "foo.txt:evil"), /unsafe/i);
    assert.throws(() => safeEntryPath(dest, "dir/bar:$DATA"), /unsafe/i);

    // Helper to build a single tar header
    const tarHeader = (name, size, type = "0") => {
      const h = Buffer.alloc(512);
      h.write(name, 0, "utf8");
      h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
      h.write(type, 156, "ascii");
      h.write("ustar\0", 257, "ascii");
      return h;
    };

    // Exceed maxFiles
    const sinkFiles = createTarSink(path.join(dest, "f"), { maxFiles: 2 });
    sinkFiles.feed(tarHeader("a.txt", 0));
    sinkFiles.feed(tarHeader("b.txt", 0));
    assert.throws(() => sinkFiles.feed(tarHeader("c.txt", 0)), /too many files/i);

    // Exceed maxBytes
    const sinkBytes = createTarSink(path.join(dest, "b"), { maxBytes: 100 });
    assert.throws(() => sinkBytes.feed(tarHeader("huge.bin", 200)), /maximum extracted size/i);

    // Exceed maxMetaBytes
    const sinkMeta = createTarSink(path.join(dest, "m"), { maxMetaBytes: 64 });
    assert.throws(() => sinkMeta.feed(tarHeader("PaxHeaders", 128, "x")), /metadata/i);
  });

  test("runners.mjs emptyMcpConfigPath uses configured dataDir (never predictable %TEMP%)", () => {
    const dir = tmp("mcp-data");
    const prev = mcpLaunchOptions();
    try {
      configureMcp({ mcpConfig: null, disallow: [], dataDir: dir });
      const p = emptyMcpConfigPath();
      assert.equal(path.dirname(path.resolve(p)), path.resolve(dir));
      const args = buildClaudeArgs({ model: "m", readOnly: true });
      assert.equal(args[args.indexOf("--mcp-config") + 1], p);
    } finally {
      configureMcp(prev);
    }
  });

  test("git hardening: /api/git/diff rejects unsafe pathspecs, passes --no-ext-diff & -c core.fsmonitor=false", async (t) => {
    const root = tmp("git-hard");
    const proj = path.join(root, "repo");
    fs.mkdirSync(proj, { recursive: true });
    execFileSync("git", ["init"], { cwd: proj, stdio: "ignore", windowsHide: true });
    const app = await startServer(quietServerOpts(root, { requireAuth: false }));
    t.after(() => app.close());
    await fetch(`${app.url}/api/projects`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Repo", path: proj }),
    });
    // Unsafe path (traversal / .git) rejected with 400
    assert.equal((await fetch(`${app.url}/api/git/diff?path=${encodeURIComponent("../secret")}`)).status, 400);
    assert.equal((await fetch(`${app.url}/api/git/diff?path=${encodeURIComponent(".git/config")}`)).status, 400);
    // Source verification for flags
    const idx = read("server", "index.mjs");
    assert.match(idx, /"--no-ext-diff"/);
    assert.match(idx, /GIT_LITERAL_PATHSPECS/);
    assert.match(idx, /core\.fsmonitor=false/);
    assert.match(read("server", "checkpoints.mjs"), /core\.fsmonitor=false/);
  });

  test("local_open.mjs expands BLOCKED_EXTENSIONS and checks realpathSync target extension", () => {
    for (const ext of [".xlsm", ".docm", ".pptm", ".iso", ".img", ".vhd", ".vhdx", ".appinstaller", ".jnlp", ".ps2", ".psc1", ".msh", ".command", ".app", ".pkg", ".desktop", ".appimage"]) {
      assert.ok(BLOCKED_EXTENSIONS.includes(ext), ext);
      assert.equal(isBlockedExtension(`test${ext}`), true, ext);
    }
    const dir = tmp("open-sym");
    const realExe = path.join(dir, "payload.xlsm");
    fs.writeFileSync(realExe, "x");
    const link = path.join(dir, "innocent.txt");
    let linked = false;
    try { fs.symlinkSync(realExe, link); linked = true; } catch { /* skip if unprivileged */ }
    if (linked) {
      assert.equal(isBlockedTarget(link), true, "symlink to blocked extension must be blocked");
    }
    assert.equal(isBlockedTarget(realExe), true);
  });

  test("lib.rs stores server log under data_dir() instead of predictable temp_dir()", () => {
    const rs = read("src-tauri", "src", "lib.rs");
    const fnStart = rs.indexOf("fn log_path()");
    assert.ok(fnStart > 0);
    const fnBody = rs.slice(fnStart, fnStart + 320);
    assert.match(fnBody, /data_dir\(\)/);
  });

  test("discovery.mjs excludes hmdPort on loopback from isLocalUrl", () => {
    assert.equal(isLocalUrl("http://127.0.0.1:4789", { hmdPort: 4789 }), false);
    assert.equal(isLocalUrl("http://localhost:4789", { hmdPort: 4789 }), false);
    assert.equal(isLocalUrl("http://[::1]:4789", { hmdPort: 4789 }), false);
    assert.equal(isLocalUrl("http://127.0.0.1:11434", { hmdPort: 4789 }), true);
    assert.equal(isLocalUrl("http://192.168.1.10:4789", { hmdPort: 4789 }), true, "non-loopback LAN port is fine");
  });

  test("web/settings_modal.js & web/app.js wrap mm.id and providerColor(...) in esc(...)", () => {
    const sm = read("web", "settings_modal.js");
    assert.doesNotMatch(sm, /data-vm(?:rm|dl|row)="\$\{mm\.id\}"/);
    assert.doesNotMatch(sm, /style="color:\$\{providerColor\(/);
    const appJs = read("web", "app.js");
    assert.doesNotMatch(appJs, /style="--wc:\$\{providerColor\(/);
  });
});
