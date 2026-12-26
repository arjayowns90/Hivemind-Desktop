// Permanent offline guard tests for scripts/publish_release.mjs.
// Ensures failed-upload empty drafts and duplicate drafts are always cleaned up,
// and that verification catches any leftover draft, duplicate tag, or missing asset.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findEmoji, PLAIN_TEXT_DOCS, plainTextProblems } from "../scripts/plain_text_check.mjs";
import { planReleaseCleanup, verifyReleasesClean, CANONICAL_ASSETS, isPrereleaseTag, releaseFlagsForTag, readmeGalleryPreflight, plainTextPreflight, clientMetadataPreflight } from "../scripts/publish_release.mjs";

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

  test("MED-03 a release waits until the live Higgsfield sign-in file is the one in this repo (no network here)", async () => {
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "oauth", "higgsfield-client-metadata.json"), "utf8")); const asked = [];
    const live = (body, { status = 200, type = "application/json; charset=utf-8" } = {}) => clientMetadataPreflight({ fetchImpl: async (u, o) => { asked.push([u, o.redirect]); return new Response(body, { status, headers: { "content-type": type } }); } });
    assert.deepEqual(await live(JSON.stringify(doc)), { ok: true, errors: [] }); assert.deepEqual(asked, [[doc.client_id, "manual"]]);
    for (const [r, re] of [[live("", { status: 404 }), /GitHub Pages/], [live("", { status: 301 }), /HTTP 301/], [live(JSON.stringify(doc), { type: "text/html" }), /application\/json/], [live(JSON.stringify({ ...doc, redirect_uris: [] })), /differs/], [clientMetadataPreflight({ fetchImpl: async () => { throw new Error("offline"); } }), /could not be read/], [clientMetadataPreflight({ url: "https://example.com/x", fetchImpl: () => assert.fail("must not ask") }), /client_id must be/]]) { const x = await r; assert.equal(x.ok, false); assert.match(x.errors.join(), re); }
    assert.match(fs.readFileSync(path.join(ROOT, "scripts", "publish_release.mjs"), "utf8"), /if \(higgsfieldConnectEnabled\(\)\) \{[^\n]*\n\s*const client = await clientMetadataPreflight\(\);[^\n]*\n\s*if \(!client\.ok\) \{[^}]*\}[^}]*process\.exit\(1\);/);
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

  // WRK-28. Banned characters are written as escapes, so this file stays readable everywhere.
  const TYPOGRAPHY = "Safe \u2014 1\u20132 \u00B7 A \u2192 B \u2190 \u2191 \u2193 \u00A9 2026 \u00AE \u2122 3\u00D74 \u2265 \u2212 \u2022 \u2026 \u203A \u201Cquoted\u201D it\u2019s caf\u00E9 100 %";
  const preflight = (over = {}, docs = {}) => plainTextPreflight({ title: "Hivemind Desktop v2.10.4", notes: "- Fixed the tooltip.", readFile: (p) => docs[path.basename(p)] ?? "# Clean", ...over });

  test("WRK-28 release notes, title and GitHub page files with an emoji are refused, with the line", () => {
    assert.deepEqual(preflight(), { ok: true, errors: [] });
    assert.deepEqual(preflight({ notes: "## Fixes\r\n\r\n- \u{1F41D} Faster bees" }).errors, ["release notes:3: emoji or icon character U+1F41D"]);
    assert.match(preflight({ title: "v2.10.4 \u2728" }).errors.join(), /^release title:1: /);
    for (const rel of PLAIN_TEXT_DOCS) assert.match(preflight({}, { [path.basename(rel)]: "a\n\u{1F36F} b" }).errors.join(), new RegExp(`^${rel}:2: `), rel);
    assert.equal(preflight({ readFile: () => { throw new Error("gone"); } }).errors.length, PLAIN_TEXT_DOCS.length, "a missing file blocks too");
    assert.deepEqual([...PLAIN_TEXT_DOCS], ["README.md", "CHANGELOG.md", "docs/GITHUB_PAGE_GUIDE.md"]);
    assert.deepEqual(plainTextPreflight({ title: "Hivemind Desktop", notes: "Clean" }).errors, [], "the real files are clean");
  });

  test("WRK-28 normal typography, code and Markdown stay allowed", () => {
    assert.deepEqual(preflight({ title: TYPOGRAPHY, notes: TYPOGRAPHY }, { "README.md": TYPOGRAPHY }).errors, []);
    for (const ok of ["At 10:30:45 it ran", "| a | b |\n|:---:|---:|", "https://127.0.0.1:4789/x", "`:bee:` and ``a :tada: b``", "```md\n:bee: &#x2728;\n```\nafter", "&copy; &amp; &#8212; &#xA9;", "Note: this: that", ""]) assert.deepEqual(findEmoji(ok), [], ok);
  });

  test("WRK-28 every way to put an emoji or icon on the page is caught", () => {
    const chars = [0x2713, 0x2715, 0x270E, 0x270F, 0x21BB, 0x21A9, 0x2197, 0x221E, 0x22EE, 0x25A0, 0x25B6, 0x25B8, 0x25BE, 0x2699, 0x26A1, 0x23F1, 0x2922, 0x2B22, 0x2B50, 0x1F310, 0x1F33C, 0x1F451, 0x1F4CE, 0x1F4F7, 0x1F52C, 0x1F6E1, 0x1FAE0, 0xE0A0, 0xFE0F, 0x20E3, 0x200D];
    for (const c of chars) assert.equal(findEmoji(`a ${String.fromCodePoint(c)} b`).length, 1, `U+${c.toString(16)}`);
    assert.equal(findEmoji("`\u2713 Done`").length, 1, "a real character is shown inside code too");
    for (const bad of ["\u{1F1E9}\u{1F1EA}", "1\uFE0F\u20E3", ":bee:", "done :tada:", ":+1:", ":100:", ":bee::honey_pot:", "&#10024;", "&#x1F41D;", "&check;", "unclosed `tick\n\n:bee: and `more`"]) assert.ok(findEmoji(bad).length > 0, bad);
    const utf16 = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from("notes", "utf16le")]).toString("utf8");
    assert.match(findEmoji(utf16)[0].what, /UTF-8/, "a file that is not UTF-8 cannot hide one");
  });

  test("WRK-28 only plain print signs may be written as HTML entities, with or without zeros and semicolon", () => {
    const plain = "amp lt gt quot apos nbsp ndash mdash hellip middot bull copy reg trade times larr uarr rarr darr lsquo rsquo ldquo rdquo lsaquo rsaquo laquo raquo deg plusmn minus le ge ne lceil rceil lfloor rfloor";
    for (const name of plain.split(" ")) assert.deepEqual(findEmoji(`a &${name}; b`), [], name);
    for (const name of "nearr nearrow orarr circlearrowright larrhk rArr Checkmark check blacktriangleright bigcirc sung zwj star infin vellip equiv colon".split(" ")) assert.equal(findEmoji(`a &${name}; b`).length, 1, name);
    for (const bad of ["&#10024;", "&#000010024;", "&#x0001F41D;", "&#X1f41d;", "&#00128029;", "&#10024", "&#x2728 b", "<code>&#x2728;</code>", "<td>&nearr;</td>"]) assert.equal(findEmoji(bad).length, 1, bad);
    for (const ok of ["&#8212;", "&#0008212;", "&#xA9;", "&#x2264;", `&#${"9".repeat(400)};`, "&#x110000;", "R & D; Q&A", "`&nearr;`"]) assert.deepEqual(findEmoji(ok), [], ok);
  });

  test("WRK-28 code paths, guard IDs, links and times are not emoji shortcodes", () => {
    for (const ok of [
      "gates:github-page-plain-text: passed", "tauri::webview::WebviewWindow", "std::fs::read", "npm run desktop:build: runs guards",
      "button:hover:focus", "https://[2001:db8::1]/", "https://example.com/api:v2:status", "see (https://example.com/:v2:/x)", "C:\\Temp\\file.md:100:2", "app.js:100:",
      "12:30:00", "10:30am:started", "urn:ietf:params:oauth", "<code>std::vector::push_back</code>", "<code>:hover:focus</code>", "<code class=\"x\">:bee:</code>",
    ]) assert.deepEqual(findEmoji(ok), [], ok);
    for (const bad of [":bee:", ":tada:", ":honey_pot:", ":bee::honey_pot:", "**:bee:**", "(:tada:)", "<td>:bee:</td>", ":+1:", ":-1:", ":100:", "Done :tada:!", "https://example.com :bee:", "<code>x</code> :bee:"]) assert.equal(findEmoji(bad).length, 1, bad);
    assert.match(findEmoji(":hover:")[0].what, /put code in backticks/, "the message says how to write real code");
  });

  test("WRK-28 only a real code span hides text from the shortcode and entity check", () => {
    for (const bad of [
      "\\`not code :bee: \\`", "Use \\` here :bee: and \\`code\\`", "\\`&nearr;\\`", "`a` :bee: `b`", "``a` :bee: b", "`a\\` :bee: `b`",
      "- open ` tick\n- :bee: and `code`", "1. open ` tick\n2. :bee: and `code`", "open ` tick\n# :bee: `code`", "# open ` tick\n:bee: `code`",
      "| open ` tick |\n| :bee: `code` |", "open ` tick\n> :bee: `code`", "> open ` tick\n>\n> :bee: `code`", "> - open ` tick\n> - :bee: `code`", "open ` tick\n\n:bee: `code`",
    ]) assert.equal(findEmoji(bad).length, 1, bad);
    for (const ok of ["`:bee:`", "``a ` :bee:``", "\\\\`:bee:`", "`wrapped\n:bee: span`", "> `wrapped\n> :bee: span`", "- `wrapped\n  :bee: span`", "~~~\n:bee:\n~~~"]) assert.deepEqual(findEmoji(ok), [], ok);
    assert.deepEqual(findEmoji("ok\n`a\nb`\n:bee:").map((h) => h.line), [4], "line numbers survive the blanking");
  });

  test("WRK-28 icon fonts, look-alike signs and files that are not UTF-8 are refused", () => {
    for (const c of [0xE0A0, 0xF0000, 0xF02D7, 0x100001, 0x2261, 0x229E, 0x22A0, 0x29C9]) assert.equal(findEmoji(`a ${String.fromCodePoint(c)} b`).length, 1, `U+${c.toString(16)}`);
    assert.deepEqual(findEmoji("\u2308x\u2309 \u230Ax\u230B"), [], "ceiling and floor are math");
    assert.match(findEmoji("a\0b")[0].what, /UTF-8/);
    const bytes = { utf16: Buffer.from("notes\nmore", "utf16le"), utf16bom: Buffer.from("\uFEFFnotes\nmore", "utf16le"), latin1: Buffer.from("caf\u00E9", "latin1") };
    for (const [name, raw] of Object.entries(bytes)) {
      assert.equal(plainTextProblems("README.md", raw).length, 1, name);
      assert.match(plainTextProblems("README.md", raw)[0], /UTF-8/, name);
      assert.match(plainTextProblems("README.md", raw.toString("utf8")).join(), /UTF-8/, `${name} read as text`);
      assert.match(preflight({}, { "README.md": raw }).errors.join(), /^README\.md:.*UTF-8/, `${name} in the preflight`);
    }
    assert.deepEqual(plainTextProblems("README.md", Buffer.from(`\uFEFF${TYPOGRAPHY}`)), [], "UTF-8 with a byte order mark is fine");
  });
});
