#!/usr/bin/env node
// Idempotent GitHub Release publisher for Hivemind Desktop.
// Why this exists: retrying `gh release create` after a transient GitHub HTTP 500 creates
// duplicate empty draft releases pinned above the real latest release.
// This script:
//   1. Checks for and deletes any empty leftover drafts (and duplicate drafts for the same tag).
//   2. Reuses an existing release for the tag if one already exists; otherwise creates ONE draft.
//   3. Uploads canonical assets via `gh release upload --clobber` with retries against the SAME tag.
//   4. Publishes the single release (`draft: false`, `make_latest: "true"`; pre-release tags such as
//      v2.0.0-beta.1 publish with `prerelease: true`, `make_latest: "false"`).
//   5. On unrecoverable failure of a brand-new empty draft, deletes that draft before exiting.
//   6. Re-reads all releases and fails if ANY draft remains, ANY duplicate tag exists, or the
//      target release is missing either canonical asset.
//   0. (v1.3.35) Before touching GitHub, a git preflight refuses to publish from a dirty tree, with unpushed
//      commits, unmerged hmd/* bee branches, extra worktrees, or a tag that does not match the app version; the
//      release is then pinned to the exact local HEAD commit via target_commitish.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CLIENT_ID } from "../server/mcp_oauth.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { PLAIN_TEXT_DOCS, plainTextProblems } from "./plain_text_check.mjs";
import { hasSeriesShowcase, screenshotRefs } from "./readme_gallery.mjs";
import { runGuardsGate } from "./run_guards.mjs";
import { higgsfieldConnectEnabled } from "../server/provider_higgsfield.mjs";

export const CANONICAL_ASSETS = ["Hivemind-Desktop-Setup.exe", "Hivemind-Desktop-Setup.exe.sig"];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Decide which existing releases to delete (empty/duplicate drafts) and which single release to
 * reuse for `tag` (if any). Pure function for offline testing.
 */
export function planReleaseCleanup(releases, tag) {
  const list = Array.isArray(releases) ? releases : [];
  const deleteIds = new Set();

  // 1. Every empty draft (0 assets) across the whole repo is a broken failed upload — remove it.
  for (const r of list) {
    const assetCount = Array.isArray(r.assets) ? r.assets.length : Number(r.assets) || 0;
    if (r.draft && assetCount === 0) deleteIds.add(r.id);
  }

  // 2. For the target tag, keep a published release if one exists (deleting any draft copies of it).
  //    Otherwise keep at most the single newest surviving draft for that tag.
  const forTag = list.filter((r) => r.tag_name === tag && !deleteIds.has(r.id));
  const published = forTag.filter((r) => !r.draft);
  const drafts = forTag
    .filter((r) => r.draft)
    .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));

  let reuse = null;
  if (published.length > 0) {
    reuse = published[0];
    for (const d of drafts) deleteIds.add(d.id);
  } else if (drafts.length > 0) {
    reuse = drafts[0];
    for (const d of drafts.slice(1)) deleteIds.add(d.id);
  }

  return { deleteIds: [...deleteIds], reuse };
}

/**
 * Verify the final live release list has zero drafts, zero duplicate tags, and (when `tag` is
 * provided) that `tag` is published with every required canonical asset.
 */
export function verifyReleasesClean(releases, tag = null, expectedAssets = CANONICAL_ASSETS) {
  const list = Array.isArray(releases) ? releases : [];
  const errors = [];

  const drafts = list.filter((r) => r.draft);
  if (drafts.length > 0) {
    errors.push(`found ${drafts.length} leftover draft release(s): ${drafts.map((d) => `${d.tag_name || "untagged"}#${d.id}`).join(", ")}`);
  }

  const byTag = new Map();
  for (const r of list) {
    const key = String(r.tag_name || "");
    if (!key) continue;
    byTag.set(key, (byTag.get(key) || 0) + 1);
  }
  const dupes = [...byTag.entries()].filter(([, n]) => n > 1);
  if (dupes.length > 0) {
    errors.push(`found duplicate release tag(s): ${dupes.map(([t, n]) => `${t} (${n}x)`).join(", ")}`);
  }

  if (tag) {
    const match = list.find((r) => r.tag_name === tag && !r.draft);
    if (!match) {
      errors.push(`published release ${tag} not found`);
    } else {
      const names = new Set((match.assets || []).map((a) => (typeof a === "string" ? a : a?.name)));
      const missing = expectedAssets.filter((n) => !names.has(n));
      if (missing.length > 0) {
        errors.push(`release ${tag} is missing asset(s): ${missing.join(", ")}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Read the app version from package.json, src-tauri/tauri.conf.json and src-tauri/Cargo.toml ([package] only). */
export function readAppVersions(root = ROOT, readFile = (p) => fs.readFileSync(p, "utf8")) {
  const out = {};
  try { out["package.json"] = JSON.parse(readFile(path.join(root, "package.json"))).version || null; } catch { out["package.json"] = null; }
  try { out["src-tauri/tauri.conf.json"] = JSON.parse(readFile(path.join(root, "src-tauri", "tauri.conf.json"))).version || null; } catch { out["src-tauri/tauri.conf.json"] = null; }
  try {
    const toml = readFile(path.join(root, "src-tauri", "Cargo.toml"));
    const pkg = /^\[package\][^\[]*/m.exec(toml)?.[0] || "";
    out["src-tauri/Cargo.toml"] = /^\s*version\s*=\s*"([^"]+)"/m.exec(pkg)?.[1] || null;
  } catch { out["src-tauri/Cargo.toml"] = null; }
  return out;
}

/**
 * Fix 3 (v2.0.0 Beta-1): GitHub release flags derived from the tag. A SemVer pre-release suffix
 * ("v2.0.0-beta.1", "-alpha.1", "-rc.1") is published as a GitHub pre-release and never marked latest, so
 * /releases/latest (the auto-updater's only endpoint) keeps serving the newest STABLE release.
 */
export function isPrereleaseTag(tag) {
  const core = String(tag || "").trim().replace(/^v/i, "").replace(/\+.*$/, "");
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(core);
}

export function releaseFlagsForTag(tag) {
  const prerelease = isPrereleaseTag(tag);
  return { prerelease, make_latest: prerelease ? "false" : "true" };
}

function defaultGitRunner(root) {
  return (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).trim();
}

/**
 * v1.3.35 git preflight (run before ANY GitHub release call). `git(args)` returns trimmed stdout or throws; it is
 * injectable so the checks are testable offline. Returns { ok, errors, headSha }. Checks:
 *   1. clean working tree (`git status --porcelain` empty)
 *   2. 0 unpushed commits when an upstream is configured (`git rev-list --count @{u}..HEAD`)
 *   3. 0 unmerged hmd/* bee branches and no extra git worktrees
 *   4. tag vX.Y.Z == package.json == tauri.conf.json == Cargo.toml version
 *   5. a local tag of the same name (if any) points at HEAD
 */
export function gitPreflight({ tag, root = ROOT, git = defaultGitRunner(root), versions = null } = {}) {
  const errors = [];
  const run = (args) => { try { return { ok: true, out: git(args) }; } catch (e) { return { ok: false, out: "", err: String(e?.stderr || e?.message || e).trim() }; } };

  const head = run(["rev-parse", "HEAD"]);
  const headSha = head.ok && /^[0-9a-f]{40}$/i.test(head.out) ? head.out : null;
  if (!headSha) errors.push(`cannot resolve HEAD commit${head.err ? `: ${head.err}` : ""}`);

  const status = run(["status", "--porcelain"]);
  if (!status.ok) errors.push(`git status failed${status.err ? `: ${status.err}` : ""}`);
  else if (status.out) errors.push(`working tree is not clean (${status.out.split(/\r?\n/).filter(Boolean).length} changed path(s)); commit or stash first`);

  const upstream = run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (upstream.ok && upstream.out) {
    const ahead = run(["rev-list", "--count", "@{u}..HEAD"]);
    const n = Number(ahead.out);
    if (!ahead.ok || !Number.isFinite(n)) errors.push("cannot count unpushed commits");
    else if (n > 0) errors.push(`${n} unpushed commit(s) on the current branch; push first`);
  }

  const unmerged = run(["branch", "--no-merged", "HEAD", "--list", "hmd/*"]);
  if (!unmerged.ok) errors.push("cannot list unmerged hmd/* branches");
  else {
    const names = unmerged.out.split(/\r?\n/).map((l) => l.replace(/^[*+]?\s*/, "").trim()).filter(Boolean);
    if (names.length) errors.push(`${names.length} unmerged hmd/* bee branch(es): ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`);
  }

  const wts = run(["worktree", "list", "--porcelain"]);
  if (!wts.ok) errors.push("cannot list git worktrees");
  else {
    const count = wts.out.split(/\r?\n/).filter((l) => l.startsWith("worktree ")).length;
    if (count > 1) errors.push(`${count - 1} extra git worktree(s) exist; merge or remove them first`);
  }

  const want = String(tag || "").trim().replace(/^v/i, "");
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(want)) errors.push(`tag ${tag || "(empty)"} is not vX.Y.Z`);
  else {
    const v = versions || readAppVersions(root);
    for (const [file, ver] of Object.entries(v)) {
      if (ver !== want) errors.push(`tag ${tag} does not match ${file} version ${ver ?? "(missing)"}`);
    }
    const localTag = run(["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
    if (localTag.ok && localTag.out && headSha && localTag.out !== headSha) errors.push(`local tag ${tag} points at ${localTag.out.slice(0, 12)}, not HEAD ${headSha.slice(0, 12)}`);
  }

  return { ok: errors.length === 0, errors, headSha };
}

/**
 * WRK-20: verify README.md gallery & screenshots before publishing.
 * - Every `docs/screenshots/...` image referenced in README.md must exist on disk (all releases).
 * - Every stable release needs a README.md section whose heading names its `vX.Y` series and that holds at least one
 *   existing screenshot. A patch release passes with the section of its series ("### New in v2.7" covers v2.7.1); a
 *   `vX.Y` mention anywhere else, or screenshots of older sections, do not count.
 */
export function readmeGalleryPreflight({
  tag,
  root = ROOT,
  readFile = (p) => fs.readFileSync(p, "utf8"),
  existsSync = (p) => fs.existsSync(p),
} = {}) {
  const errors = [];
  const readmePath = path.join(root, "README.md");
  let readme = "";
  try {
    readme = readFile(readmePath);
  } catch {
    return { ok: false, errors: ["README.md is missing or unreadable"] };
  }

  const exists = (rel) => existsSync(path.join(root, rel));
  const refs = screenshotRefs(readme);
  if (!refs.length) errors.push("README.md has no docs/screenshots/* images");
  for (const rel of refs) if (!exists(rel)) errors.push(`README.md references missing screenshot: ${rel}`);

  const clean = String(tag || "").trim().replace(/^v/i, "").replace(/\+.*$/, "");
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(clean);
  if (m) {
    const minorSeries = `v${m[1]}.${m[2]}`;
    if (!hasSeriesShowcase(readme, minorSeries, exists)) {
      errors.push(`README.md has no ${minorSeries} section with a screenshot (a heading such as "### New in ${minorSeries}") for release ${tag}; update scripts/v250_gallery_screenshots.mjs, docs/screenshots/ and README.md before publishing`);
    }
  }

  return { ok: errors.length === 0, errors, screenshotsChecked: refs.length };
}

/**
 * MED-03: the Higgsfield sign-in only works while GitHub Pages serves docs/oauth/higgsfield-client-metadata.json under the
 * address that is written inside it. Before a release the live file must answer without a redirect, as JSON, and be the same
 * as the one in this repo. Returns { ok, errors }. Tests pass their own fetchImpl; nothing here writes anything.
 */
export async function clientMetadataPreflight({ root = ROOT, fetchImpl = globalThis.fetch, readFile = (p) => fs.readFileSync(p, "utf8"), url = CLIENT_ID } = {}) {
  let doc;
  try { doc = JSON.parse(readFile(path.join(root, "docs", "oauth", "higgsfield-client-metadata.json"))); } catch { return { ok: false, errors: ["docs/oauth/higgsfield-client-metadata.json: missing or not JSON"] }; }
  if (doc.client_id !== url) return { ok: false, errors: [`docs/oauth/higgsfield-client-metadata.json: client_id must be ${url}`] };
  try {
    const r = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(20_000), headers: { "cache-control": "no-cache" } });
    if (r.status !== 200) return { ok: false, errors: [`${url}: HTTP ${r.status}; turn on GitHub Pages (source: GitHub Actions) and run the Pages workflow`] };
    if (!/^application\/json\b/i.test(r.headers.get("content-type") || "")) return { ok: false, errors: [`${url}: is not served as application/json`] };
    if (!isDeepStrictEqual(await r.json(), doc)) return { ok: false, errors: [`${url}: the live file differs from this repo; wait for the Pages workflow`] };
  } catch (e) { return { ok: false, errors: [`${url}: could not be read (${String(e?.message || e).slice(0, 120)})`] }; }
  return { ok: true, errors: [] };
}

/**
 * WRK-28: no emoji and no icon characters on the GitHub page (docs/GITHUB_PAGE_GUIDE.md). Checks the release title, the
 * release notes and every file of PLAIN_TEXT_DOCS (as raw bytes, so a wrong encoding is refused) with the same helper as
 * the guard suite. Returns { ok, errors }.
 */
export function plainTextPreflight({ title = "", notes = "", root = ROOT, readFile = (p) => fs.readFileSync(p) } = {}) {
  const errors = [...plainTextProblems("release title", title), ...plainTextProblems("release notes", notes)];
  for (const rel of PLAIN_TEXT_DOCS) {
    let text;
    try { text = readFile(path.join(root, rel)); } catch { errors.push(`${rel}: missing or unreadable`); continue; }
    errors.push(...plainTextProblems(rel, text));
  }
  return { ok: errors.length === 0, errors };
}

function gh(args, opts = {}) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
    windowsHide: true,
  }).trim();
}

function listAllReleases(repo) {
  const raw = gh(["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`]);
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed[0]) ? parsed.flat() : parsed;
}

function deleteRelease(repo, id) {
  gh(["api", "-X", "DELETE", `repos/${repo}/releases/${id}`]);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function uploadWithRetry(repo, tag, files, attempts = 3) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      gh(["release", "upload", tag, ...files, "--repo", repo, "--clobber"]);
      return;
    } catch (err) {
      lastErr = err;
      if (i < attempts) sleepSync(2000 * i);
    }
  }
  throw lastErr;
}

function parseArgs(argv) {
  const out = {
    repo: DEFAULT_REPO,
    tag: "",
    title: "",
    notesFile: "",
    installer: path.join(ROOT, "dist", "Hivemind Desktop Setup.exe"),
    auditOnly: false,
    pruneEmptyDrafts: false,
    skipGitCheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") out.repo = argv[++i];
    else if (a === "--tag") out.tag = argv[++i];
    else if (a === "--title") out.title = argv[++i];
    else if (a === "--notes-file") out.notesFile = argv[++i];
    else if (a === "--installer") out.installer = argv[++i];
    else if (a === "--audit-only") out.auditOnly = true;
    else if (a === "--prune-empty-drafts") out.pruneEmptyDrafts = true;
    else if (a === "--skip-git-check") out.skipGitCheck = true; // isolated tests only: never for a real release
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));

  if (cfg.auditOnly) {
    const releases = listAllReleases(cfg.repo);
    const check = verifyReleasesClean(releases, cfg.tag || null);
    if (!check.ok) {
      console.error(`RELEASE AUDIT FAILED:\n- ${check.errors.join("\n- ")}`);
      process.exit(1);
    }
    console.log(`RELEASE AUDIT OK: ${releases.length} published releases, 0 drafts, 0 duplicates`);
    return;
  }

  // Release gate (docs/DESIGN_RULES.md WRK-09): nothing is read, checked or published unless the design-rule guard
  // suite passes. --audit-only above stays ungated: it is a read-only check of live GitHub releases.
  const guardStatus = runGuardsGate({ label: "publish_release" });
  if (guardStatus !== 0) process.exit(guardStatus);

  if (!cfg.tag) throw new Error("--tag is required (e.g. --tag v1.3.20)");
  if (!cfg.notesFile || !fs.existsSync(cfg.notesFile)) throw new Error("--notes-file must point to an existing file");
  const sigPath = `${cfg.installer}.sig`;
  if (!fs.existsSync(cfg.installer)) throw new Error(`installer not found: ${cfg.installer}`);
  if (!fs.existsSync(sigPath)) throw new Error(`signature not found: ${sigPath}`);

  const title = cfg.title || `Hivemind Desktop ${cfg.tag}`;
  const body = fs.readFileSync(cfg.notesFile, "utf8");

  // WRK-28: checked before any git or GitHub call, and --skip-git-check does not switch it off.
  const plain = plainTextPreflight({ title, notes: body });
  if (!plain.ok) {
    console.error(`PLAIN TEXT PREFLIGHT FAILED (no emoji or icon characters, see docs/GITHUB_PAGE_GUIDE.md):\n- ${plain.errors.join("\n- ")}`);
    process.exit(1);
  }

  // 0. v1.3.35 git preflight: never publish from a dirty / unpushed / unmerged tree or a mismatched version.
  let targetCommitish = null;
  if (cfg.skipGitCheck) {
    console.warn("WARNING: --skip-git-check set; git preflight skipped (isolated tests only)");
  } else {
    const pre = gitPreflight({ tag: cfg.tag });
    if (!pre.ok) {
      console.error(`GIT PREFLIGHT FAILED:\n- ${pre.errors.join("\n- ")}`);
      process.exit(1);
    }
    targetCommitish = pre.headSha;
    const gallery = readmeGalleryPreflight({ tag: cfg.tag });
    if (!gallery.ok) {
      console.error(`README GALLERY PREFLIGHT FAILED:\n- ${gallery.errors.join("\n- ")}`);
      process.exit(1);
    }
    if (higgsfieldConnectEnabled()) { // MED-03: a version without the connection does not need the public file
      const client = await clientMetadataPreflight();
      if (!client.ok) {
        console.error(`HIGGSFIELD SIGN-IN FILE PREFLIGHT FAILED:\n- ${client.errors.join("\n- ")}`);
        process.exit(1);
      }
    } else console.log("Higgsfield connection is switched off: its public sign-in file is not checked");
    console.log(`Git preflight OK: clean tree at ${pre.headSha.slice(0, 12)}, versions match ${cfg.tag}`);
  }

  // 1. Clean any leftover empty or duplicate drafts first.
  const initial = listAllReleases(cfg.repo);
  const plan = planReleaseCleanup(initial, cfg.tag);
  for (const id of plan.deleteIds) {
    deleteRelease(cfg.repo, id);
    console.log(`Removed leftover draft release #${id}`);
  }

  // 2. Reuse existing release for tag, or create ONE draft.
  const flags = releaseFlagsForTag(cfg.tag);
  if (flags.prerelease) console.log(`${cfg.tag} is a pre-release: marking it as a GitHub pre-release (not latest)`);
  let releaseId = plan.reuse?.id || null;
  let createdNew = false;
  if (!releaseId) {
    const payload = JSON.stringify({
      tag_name: cfg.tag,
      ...(targetCommitish ? { target_commitish: targetCommitish } : {}),
      name: title,
      body,
      draft: true,
      prerelease: flags.prerelease,
    });
    const created = JSON.parse(gh(["api", "-X", "POST", `repos/${cfg.repo}/releases`, "--input", "-"], { input: payload }));
    releaseId = created.id;
    createdNew = true;
    console.log(`Created draft release ${cfg.tag} (#${releaseId})`);
  } else {
    // a reused DRAFT has no tag yet: pin it to the verified HEAD too (a published release's tag is never moved)
    const payload = JSON.stringify({ name: title, body, prerelease: flags.prerelease, ...(targetCommitish && plan.reuse?.draft ? { target_commitish: targetCommitish } : {}) });
    gh(["api", "-X", "PATCH", `repos/${cfg.repo}/releases/${releaseId}`, "--input", "-"], { input: payload });
    console.log(`Reusing existing release ${cfg.tag} (#${releaseId})`);
  }

  // 3. Stage canonical filenames and upload with retry against this single release.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-rel-"));
  const stagedExe = path.join(tmpDir, CANONICAL_ASSETS[0]);
  const stagedSig = path.join(tmpDir, CANONICAL_ASSETS[1]);
  try {
    fs.copyFileSync(cfg.installer, stagedExe);
    fs.copyFileSync(sigPath, stagedSig);
    uploadWithRetry(cfg.repo, cfg.tag, [stagedExe, stagedSig], 3);

    // 4. Publish and mark latest.
    const pubPayload = JSON.stringify({ draft: false, prerelease: flags.prerelease, make_latest: flags.make_latest });
    const pub = JSON.parse(gh(["api", "-X", "PATCH", `repos/${cfg.repo}/releases/${releaseId}`, "--input", "-"], { input: pubPayload }));
    console.log(`Published ${pub.html_url || cfg.tag}`);
  } catch (err) {
    // 5. Never leave a newly created broken draft sitting on GitHub.
    if (createdNew && releaseId) {
      try {
        deleteRelease(cfg.repo, releaseId);
        console.error(`Cleaned up failed draft release #${releaseId}`);
      } catch { /* best-effort cleanup */ }
    }
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Hard post-publish verification: 0 drafts, 0 duplicates, both canonical assets present.
  const after = listAllReleases(cfg.repo);
  const check = verifyReleasesClean(after, cfg.tag);
  if (!check.ok) {
    console.error(`POST-PUBLISH VERIFICATION FAILED:\n- ${check.errors.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`VERIFIED OK: ${cfg.tag} published with ${CANONICAL_ASSETS.join(" + ")}, 0 drafts, 0 duplicates`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.stderr?.toString?.() || err?.message || String(err));
    process.exit(1);
  });
}
