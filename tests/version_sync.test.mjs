// Single source of truth for version consistency across package.json, tauri.conf.json, Cargo.toml, and Cargo.lock.
// Replaces ~33 legacy hardcoded version-pin checks so bumping a release only touches the real manifest files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

test("all app manifests share the exact same valid semver version", () => {
  const pkg = JSON.parse(read("package.json"));
  const ver = String(pkg.version || "");
  assert.match(ver, /^\d+\.\d+\.\d+(?:-[\w.]+)?$/, `invalid package.json version: ${ver}`);

  const tauriConf = JSON.parse(read("src-tauri", "tauri.conf.json"));
  assert.equal(tauriConf.version, ver, "tauri.conf.json version must match package.json");

  const cargoToml = read("src-tauri", "Cargo.toml");
  const esc = ver.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(cargoToml, new RegExp(`^version = "${esc}"$`, "m"), "Cargo.toml version must match package.json");

  const cargoLock = read("src-tauri", "Cargo.lock");
  assert.match(cargoLock, new RegExp(`name = "hivemind-desktop"\\r?\\nversion = "${esc}"`), "Cargo.lock version must match package.json");
});

test("no test file hardcodes the current package version or pins README changelog version range", () => {
  const pkgVer = JSON.parse(read("package.json")).version;
  const esc = pkgVer.replace(/\./g, "\\.");
  const hardcodedEq = new RegExp(`assert\\.equal\\([^\\n]*\\.version\\s*,\\s*["']${esc}["']\\)`);
  const readmePin = /assert\.match\(\s*read\(\s*["']README\.md["']\s*\)\s*,\s*\/[^/]*through v\d/;
  const offenders = [];
  for (const f of fs.readdirSync(path.join(ROOT, "tests")).filter((x) => x.endsWith(".test.mjs"))) {
    if (f === "version_sync.test.mjs") continue;
    const txt = read("tests", f);
    if (hardcodedEq.test(txt)) offenders.push(`${f}: hardcoded .version === "${pkgVer}" assertion`);
    if (readmePin.test(txt)) offenders.push(`${f}: hardcoded README.md "through vX.Y.Z" assertion`);
  }
  assert.deepEqual(offenders, [], "Use tests/version_sync.test.mjs instead of hardcoding the release version in individual tests");
});
