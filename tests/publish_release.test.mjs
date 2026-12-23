// Permanent offline guard tests for scripts/publish_release.mjs.
// Ensures failed-upload empty drafts and duplicate drafts are always cleaned up,
// and that verification catches any leftover draft, duplicate tag, or missing asset.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planReleaseCleanup, verifyReleasesClean, CANONICAL_ASSETS, isPrereleaseTag, releaseFlagsForTag, readmeGalleryPreflight } from "../scripts/publish_release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("publish_release cleanup & verification guards", () => {
  test("deletes all empty leftover drafts across the repo and reuses published release for the tag", () => {
    const releases = [
      { id: 1, tag_name: "v1.3.17", draft: true, assets: [], created_at: "2026-12-17T15:59:06Z" },
      { id: 2, tag_name: "v1.3.17", draft: true, assets: [], created_at: "2026-12-17T15:59:07Z" },
      { id: 3, tag_name: "v1.3.19", draft: true, assets: [], created_at: "2026-12-17T19:00:00Z" },
      { id: 4, tag_name: "v1.3.19", draft: false, assets: CANONICAL_ASSETS.map((name) => ({ name })), created_at: "2026-12-17T19:03:00Z" },
    ];
    const plan = planReleaseCleanup(releases, "v1.3.19");
    assert.deepEqual(plan.deleteIds.sort((a, b) => a - b), [1, 2, 3]);
    assert.equal(plan.reuse?.id, 4);
  });

  test("deletes non-empty draft copies when a published release already exists for the tag", () => {
    const releases = [
      { id: 10, tag_name: "v1.3.20", draft: true, assets: [{ name: CANONICAL_ASSETS[0] }], created_at: "2026-12-18T10:00:00Z" },
      { id: 11, tag_name: "v1.3.20", draft: false, assets: CANONICAL_ASSETS.map((name) => ({ name })), created_at: "2026-12-18T10:05:00Z" },
    ];
    const plan = planReleaseCleanup(releases, "v1.3.20");
    assert.deepEqual(plan.deleteIds, [10]);
    assert.equal(plan.reuse?.id, 11);
  });

  test("keeps only the newest non-empty draft when retrying an unpublished tag", () => {
    const releases = [
      { id: 20, tag_name: "v1.3.20", draft: true, assets: [{ name: CANONICAL_ASSETS[0] }], created_at: "2026-12-18T10:00:00Z" },
      { id: 21, tag_name: "v1.3.20", draft: true, assets: [{ name: CANONICAL_ASSETS[0] }], created_at: "2026-12-18T10:02:00Z" },
    ];
    const plan = planReleaseCleanup(releases, "v1.3.20");
    assert.deepEqual(plan.deleteIds, [20]);
    assert.equal(plan.reuse?.id, 21);
  });

  test("verifyReleasesClean flags leftover drafts, duplicate tags, and missing canonical assets", () => {
    const bad = [
      { id: 1, tag_name: "v1.3.17", draft: true, assets: [] },
      { id: 2, tag_name: "v1.3.17", draft: false, assets: CANONICAL_ASSETS.map((name) => ({ name })) },
      { id: 3, tag_name: "v1.3.19", draft: false, assets: [{ name: CANONICAL_ASSETS[0] }] },
    ];
    const res = verifyReleasesClean(bad, "v1.3.19");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /draft/.test(e)));
    assert.ok(res.errors.some((e) => /duplicate/.test(e)));
    assert.ok(res.errors.some((e) => /missing asset/.test(e)));

    const good = [
      { id: 2, tag_name: "v1.3.17", draft: false, assets: CANONICAL_ASSETS.map((name) => ({ name })) },
      { id: 3, tag_name: "v1.3.19", draft: false, assets: CANONICAL_ASSETS.map((name) => ({ name })) },
    ];
    assert.deepEqual(verifyReleasesClean(good, "v1.3.19"), { ok: true, errors: [] });
  });

  test("publish_release.mjs never calls raw `gh release create`", () => {
    const src = fs.readFileSync(path.join(ROOT, "scripts", "publish_release.mjs"), "utf8");
    const codeOnly = src.replace(/\/\/[^\n]*/g, "");
    assert.doesNotMatch(codeOnly, /release["']?\s*,\s*["']?create/);
  });

  test("pre-release tags publish with prerelease: true and are never marked latest", () => {
    for (const tag of ["v2.0.0-beta.1", "v2.0.0-alpha.1", "v2.0.0-rc.1", "2.0.0-beta.1", "v2.0.0-beta.1+build.5"]) {
      assert.equal(isPrereleaseTag(tag), true, tag);
      assert.deepEqual(releaseFlagsForTag(tag), { prerelease: true, make_latest: "false" }, tag);
    }
  });

  test("stable tags publish with prerelease: false and make_latest: true", () => {
    for (const tag of ["v2.0.0", "v1.3.36", "1.3.36", "v2.0.0+build.5"]) {
      assert.equal(isPrereleaseTag(tag), false, tag);
      assert.deepEqual(releaseFlagsForTag(tag), { prerelease: false, make_latest: "true" }, tag);
    }
  });

  test("every release payload uses the tag-derived flags (no hardcoded prerelease/make_latest)", () => {
    const codeOnly = fs.readFileSync(path.join(ROOT, "scripts", "publish_release.mjs"), "utf8").replace(/\/\/[^\n]*/g, "");
    assert.doesNotMatch(codeOnly, /prerelease:\s*(?:true|false)\b/);
    assert.doesNotMatch(codeOnly, /make_latest:\s*["'](?:true|false)["']/);
    assert.match(codeOnly, /prerelease:\s*flags\.prerelease/);
    assert.match(codeOnly, /make_latest:\s*flags\.make_latest/);
  });

  test("WRK-20 readmeGalleryPreflight blocks releases without a vX.Y section or with missing screenshot files", () => {
    const goodReadme = "## Visual Tour\n### New in v2.6 — Studio\n<img src=\"docs/screenshots/31-studio-hive-view.png\">";
    const ok = readmeGalleryPreflight({
      tag: "v2.6.0",
      readFile: () => goodReadme,
      existsSync: () => true,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.screenshotsChecked, 1);

    const missingMinor = readmeGalleryPreflight({
      tag: "v2.7.0",
      readFile: () => goodReadme,
      existsSync: () => true,
    });
    assert.equal(missingMinor.ok, false);
    assert.ok(missingMinor.errors.some((e) => /v2\.7/.test(e)));

    const patch = (tag) => readmeGalleryPreflight({ tag, readFile: () => goodReadme, existsSync: () => true });
    assert.equal(patch("v2.6.1").ok, true, "a patch release passes with the section of its series");
    assert.equal(patch("v2.7.1").ok, false, "a patch release of a series without a section does not");

    const brokenImg = readmeGalleryPreflight({
      tag: "v2.6.1",
      readFile: () => goodReadme,
      existsSync: () => false,
    });
    assert.equal(brokenImg.ok, false);
    assert.ok(brokenImg.errors.some((e) => /missing screenshot/.test(e)));
  });

  test("WRK-20 the screenshot must be inside the section of the release's own series", () => {
    const shot = (n) => `<img src="docs/screenshots/${n}.png">`;
    const check = (tag, lines, missing = []) => readmeGalleryPreflight({ tag, readFile: () => lines.join("\r\n"), existsSync: (p) => !missing.some((n) => p.endsWith(`${n}.png`)) });
    const old = ["### New in v2.6 — Studio", shot("31-old")];
    const good = ["## Screenshots", "### New in v2.7 — Creator", shot("35-new"), ...old];
    for (const tag of ["v2.7.0", "v2.7.1"]) {
      assert.deepEqual(check(tag, good).errors, [], tag);
      assert.equal(check(tag, ["## What's new in v2.7.0", "#### Pictures", shot("35-new"), ...old]).ok, true, `${tag}: a deeper heading stays inside the section`);
      for (const [why, lines] of Object.entries({
        "a mention in the text": ["v2.7 is out.", "## Screenshots", ...old],
        "a mention in an older section": ["## Screenshots", ...old, "Better in v2.7."],
        "a section without a screenshot": ["### New in v2.7", "Soon.", ...old],
        "another series": ["### New in v2.70", shot("35-new"), "### New in v12.7", shot("36-new")],
        "a heading in a code block": ["```md", "### New in v2.7", shot("35-new"), "```", ...old],
        "a commented-out section": ["<!--", "### New in v2.7", shot("35-new"), "-->", ...old],
      })) { const r = check(tag, lines); assert.equal(r.ok, false, `${tag}: ${why}`); assert.match(r.errors.join(), /no v2\.7 section with a screenshot/); }
    }
    const broken = check("v2.7.1", good, ["31-old"]); assert.deepEqual(broken.errors, ["README.md references missing screenshot: docs/screenshots/31-old.png"], "a broken picture anywhere still blocks");
    assert.equal(check("v2.7.1", good, ["35-new"]).errors.length, 2); assert.equal(check("v2.8.0-beta.1", good).ok, true, "pre-releases need no section");
  });
});
