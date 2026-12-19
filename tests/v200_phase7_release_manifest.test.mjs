import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLATFORM_TARGETS,
  buildReleaseManifest,
  validateReleaseManifest,
  selectPlatformArtifact,
  canonicalManifestBytes,
  signManifest,
  verifyManifestSignature,
} from "../scripts/release_manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "a".repeat(64);

function artifact(target, overrides = {}) {
  const ext = { "windows-x86_64": "exe", "darwin-aarch64": "dmg", "darwin-x86_64": "dmg", "linux-x86_64": "AppImage" }[target];
  return {
    target,
    filename: `Hivemind-Desktop-${target}.${ext}`,
    url: `https://example.com/releases/v2.0.0/Hivemind-Desktop-${target}.${ext}`,
    sha256: SHA,
    sizeBytes: 1024,
    ...overrides,
  };
}

function baseInput(overrides = {}) {
  return {
    version: "2.0.0",
    tag: "v2.0.0",
    commit: "abc1234",
    notes: "Release notes",
    publishedAt: "2026-12-18T00:00:00.000Z",
    artifacts: PLATFORM_TARGETS.map((t) => artifact(t)),
    ...overrides,
  };
}

test("PLATFORM_TARGETS is the frozen 4-target list", () => {
  assert.deepEqual([...PLATFORM_TARGETS], ["windows-x86_64", "darwin-aarch64", "darwin-x86_64", "linux-x86_64"]);
  assert.ok(Object.isFrozen(PLATFORM_TARGETS));
});

test("buildReleaseManifest covers all 4 targets; non-Windows default to preview", () => {
  const m = buildReleaseManifest(baseInput());
  assert.equal(m.schemaVersion, 1);
  assert.equal(m.version, "2.0.0");
  assert.equal(m.tag, "v2.0.0");
  assert.deepEqual(Object.keys(m.platforms), [...PLATFORM_TARGETS]);
  assert.equal(m.platforms["windows-x86_64"].preview, false);
  assert.equal(m.platforms["darwin-aarch64"].preview, true);
  assert.equal(m.platforms["darwin-x86_64"].preview, true);
  assert.equal(m.platforms["linux-x86_64"].preview, true);
  assert.deepEqual(validateReleaseManifest(m), { ok: true });
});

test("buildReleaseManifest is deterministic regardless of artifact input order", () => {
  const a = buildReleaseManifest(baseInput());
  const b = buildReleaseManifest(baseInput({ artifacts: PLATFORM_TARGETS.map((t) => artifact(t)).reverse() }));
  assert.deepEqual(canonicalManifestBytes(a), canonicalManifestBytes(b));
  assert.deepEqual(Object.keys(b.platforms), [...PLATFORM_TARGETS]);
});

test("explicit preview override is respected", () => {
  const m = buildReleaseManifest(baseInput({ artifacts: [artifact("linux-x86_64", { preview: false })] }));
  assert.equal(m.platforms["linux-x86_64"].preview, false);
});

test("rejects bad semver, mismatched tag, bad commit", () => {
  assert.throws(() => buildReleaseManifest(baseInput({ version: "2.0", tag: "v2.0" })), /semver/);
  assert.throws(() => buildReleaseManifest(baseInput({ tag: "v2.0.1" })), /tag must equal/);
  assert.throws(() => buildReleaseManifest(baseInput({ tag: "2.0.0" })), /tag must equal/);
  assert.throws(() => buildReleaseManifest(baseInput({ commit: "xyz" })), /commit/);
});

test("rejects bad sha256, non-HTTPS URL, path-traversal filename, bad size, unknown target", () => {
  const one = (o) => baseInput({ artifacts: [artifact("windows-x86_64", o)] });
  assert.throws(() => buildReleaseManifest(one({ sha256: "abc" })), /sha256/);
  assert.throws(() => buildReleaseManifest(one({ url: "http://example.com/a.exe" })), /https/);
  assert.throws(() => buildReleaseManifest(one({ filename: "../a.exe" })), /filename/);
  assert.throws(() => buildReleaseManifest(one({ filename: "dir/a.exe" })), /filename/);
  assert.throws(() => buildReleaseManifest(one({ filename: "dir\\a.exe" })), /filename/);
  assert.throws(() => buildReleaseManifest(one({ sizeBytes: 0 })), /sizeBytes/);
  assert.throws(() => buildReleaseManifest(baseInput({ artifacts: [artifact("windows-x86_64", { target: "freebsd-x86_64" })] })), /unknown target/);
  assert.throws(
    () => buildReleaseManifest(baseInput({ artifacts: [artifact("windows-x86_64"), artifact("windows-x86_64")] })),
    /duplicate target/,
  );
});

test("validateReleaseManifest reports errors on tampered manifests", () => {
  const m = buildReleaseManifest(baseInput());
  const bad = structuredClone(m);
  bad.tag = "v9.9.9";
  bad.platforms["linux-x86_64"].url = "http://example.com/x";
  bad.platforms["darwin-x86_64"].filename = "../evil.dmg";
  const r = validateReleaseManifest(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /tag/.test(e)));
  assert.ok(r.errors.some((e) => /https/.test(e)));
  assert.ok(r.errors.some((e) => /filename/.test(e)));
  assert.equal(validateReleaseManifest(null).ok, false);
});

test("selectPlatformArtifact maps Node platform/arch to manifest entries", () => {
  const m = buildReleaseManifest(baseInput());
  assert.equal(selectPlatformArtifact(m, { platform: "win32", arch: "x64" }).target, "windows-x86_64");
  assert.equal(selectPlatformArtifact(m, { platform: "darwin", arch: "arm64" }).target, "darwin-aarch64");
  assert.equal(selectPlatformArtifact(m, { platform: "darwin", arch: "x64" }).target, "darwin-x86_64");
  assert.equal(selectPlatformArtifact(m, { platform: "linux", arch: "x64" }).target, "linux-x86_64");
  assert.equal(selectPlatformArtifact(m, { platform: "linux", arch: "arm64" }), null);
  assert.equal(selectPlatformArtifact(m, { platform: "win32", arch: "arm64" }), null);
  assert.equal(selectPlatformArtifact(m, { platform: "freebsd", arch: "x64" }), null);
  const winOnly = buildReleaseManifest(baseInput({ artifacts: [artifact("windows-x86_64")] }));
  assert.equal(selectPlatformArtifact(winOnly, { platform: "darwin", arch: "arm64" }), null);
});

test("canonicalManifestBytes sorts keys and is UTF-8", () => {
  const bytes = canonicalManifestBytes({ b: 1, a: { d: 2, c: "é" } });
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(bytes.toString("utf8"), '{"a":{"c":"é","d":2},"b":1}');
});

test("Ed25519 sign + verifyManifestSignature: valid passes, 1-char tamper fails", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const m = buildReleaseManifest(baseInput());

  const sig = crypto.sign(null, canonicalManifestBytes(m), privateKeyPem).toString("base64");
  assert.equal(signManifest(m, privateKeyPem), sig); // Ed25519 is deterministic
  assert.equal(verifyManifestSignature(m, sig, publicKeyPem), true);

  // Key order of the object must not matter for verification.
  const reordered = Object.fromEntries(Object.entries(m).reverse());
  assert.equal(verifyManifestSignature(reordered, sig, publicKeyPem), true);

  const tampered = structuredClone(m);
  tampered.platforms["windows-x86_64"].sha256 = "b" + SHA.slice(1);
  assert.equal(verifyManifestSignature(tampered, sig, publicKeyPem), false);

  const tamperedNotes = structuredClone(m);
  tamperedNotes.notes = m.notes.slice(0, -1) + "S";
  assert.equal(verifyManifestSignature(tamperedNotes, sig, publicKeyPem), false);

  const other = crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  assert.equal(verifyManifestSignature(m, sig, other), false);
  assert.equal(verifyManifestSignature(m, "", publicKeyPem), false);
  assert.equal(verifyManifestSignature(m, "not-a-sig", publicKeyPem), false);
});

test("release.yml workflow: tags, Tauri CLI pin, matrix OSes, ad-hoc signing, Open Anyway guidance", () => {
  const file = path.join(ROOT, ".github", "workflows", "release.yml");
  assert.ok(fs.existsSync(file), "release.yml must exist");
  const yml = fs.readFileSync(file, "utf8");
  assert.match(yml, /tags:\s*\n\s*-\s*"v\*\.\*\.\*"/);
  assert.match(yml, /workflow_dispatch:/);
  assert.match(yml, /@tauri-apps\/cli@2\.13\.0/);
  assert.match(yml, /macos-latest/);
  assert.match(yml, /ubuntu-latest/);
  assert.match(yml, /aarch64-apple-darwin/);
  assert.match(yml, /x86_64-apple-darwin/);
  assert.match(yml, /codesign --force --deep --sign -/);
  assert.match(yml, /ad-hoc/i);
  assert.match(yml, /APPLE_SIGNING_IDENTITY/);
  assert.match(yml, /System Settings -> Privacy & Security/);
  assert.match(yml, /Open Anyway/);
  assert.match(yml, /continue-on-error: true/);
  assert.match(yml, /actions\/upload-artifact@v4/);
  assert.match(yml, /node-version: "24"/);
  // Safety: never pushes, never echoes secrets.
  assert.doesNotMatch(yml, /git push/);
  assert.doesNotMatch(yml, /echo[^\n]*\$\{\{\s*secrets\./);
  assert.doesNotMatch(yml, /echo[^\n]*\$APPLE_SIGNING_IDENTITY/);
});

test("owned files contain no local paths or drive letters", () => {
  for (const rel of ["scripts/release_manifest.mjs", ".github/workflows/release.yml"]) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotMatch(text, /\b[A-Za-z]:[\\/]/, `${rel} contains a drive-letter path`);
    assert.doesNotMatch(text, /\/Users\/|\/home\//, `${rel} contains a home path`);
  }
});
