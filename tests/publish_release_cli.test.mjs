// WRK-28 end to end: the real publisher process refuses release notes with an emoji before any git or GitHub call.
// Its own file, because it starts child processes (integration tier); the unit tests stay in publish_release.test.mjs (fast tier).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("publish_release.mjs plain-text preflight (CLI)", () => {
  for (const flags of [[], ["--skip-git-check"]]) {
    test(`stops on emoji release notes ${flags.length ? `with ${flags.join(" ")}` : "in a normal run"}`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-plain-"));
      try {
        const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
        const exe = file("setup.exe", "x");
        file("setup.exe.sig", "x");
        const notes = file("notes.md", "- \u2728 New");
        // an empty PATH: neither gh nor git can be found, so nothing can reach GitHub even if the check were broken
        const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH")), PATH: dir };
        const args = [path.join(ROOT, "scripts", "publish_release.mjs"), "--tag", "v0.0.1", "--repo", "example/none", ...flags, "--installer", exe, "--notes-file", notes];
        const r = spawnSync(process.execPath, args, { encoding: "utf8", env, windowsHide: true, timeout: 60_000 });
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stderr, /PLAIN TEXT PREFLIGHT FAILED[\s\S]*release notes:1: emoji or icon character U\+2728/);
        assert.doesNotMatch(r.stdout + r.stderr, /skip-git-check set|GIT PREFLIGHT|ENOENT|draft release/);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
});
