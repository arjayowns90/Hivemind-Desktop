#!/usr/bin/env node
// v2.0.0 Phase 7A — multi-OS signed release manifest.
// A release manifest lists one artifact per platform target. Windows is the primary (stable)
// target; macOS and Linux ship as Preview by default until they are tested on real hardware.
// The manifest is signed with Ed25519 over its canonical (sorted-key, UTF-8) JSON bytes, matching
// the Ed25519 conventions already used for installer signatures (scripts/sign_release.mjs).
// Node built-ins only — zero third-party dependencies.
import crypto from "node:crypto";

export const MANIFEST_SCHEMA_VERSION = 1;

export const PLATFORM_TARGETS = Object.freeze([
  "windows-x86_64",
  "darwin-aarch64",
  "darwin-x86_64",
  "linux-x86_64",
]);

// Node process.platform/process.arch -> manifest target.
const NODE_TARGET_MAP = Object.freeze({
  "win32/x64": "windows-x86_64",
  "darwin/arm64": "darwin-aarch64",
  "darwin/x64": "darwin-x86_64",
  "linux/x64": "linux-x86_64",
});

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function filenameErrors(filename, where) {
  const errors = [];
  if (typeof filename !== "string" || filename.trim() === "") {
    errors.push(`${where}: filename must be a non-empty string`);
    return errors;
  }
  if (filename.includes("/") || filename.includes("\\")) errors.push(`${where}: filename must not contain path separators`);
  if (filename.includes("..")) errors.push(`${where}: filename must not contain ".."`);
  if (/[\u0000-\u001f]/.test(filename)) errors.push(`${where}: filename must not contain control characters`);
  return errors;
}

function urlErrors(url, where) {
  if (typeof url !== "string" || !url.startsWith("https://")) return [`${where}: url must start with https://`];
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !u.hostname) return [`${where}: url must be a valid https URL`];
    if (u.username || u.password) return [`${where}: url must not embed credentials`];
  } catch {
    return [`${where}: url is not a valid URL`];
  }
  return [];
}

function artifactErrors(target, entry) {
  const where = `platforms.${target}`;
  const errors = [];
  if (!PLATFORM_TARGETS.includes(target)) errors.push(`${where}: unknown target (expected one of ${PLATFORM_TARGETS.join(", ")})`);
  if (!isPlainObject(entry)) return [...errors, `${where}: entry must be an object`];
  if (entry.target !== undefined && entry.target !== target) errors.push(`${where}: target field does not match key`);
  errors.push(...filenameErrors(entry.filename, where));
  errors.push(...urlErrors(entry.url, where));
  if (typeof entry.sha256 !== "string" || !SHA256_RE.test(entry.sha256)) errors.push(`${where}: sha256 must be 64 hex characters`);
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes <= 0) errors.push(`${where}: sizeBytes must be a positive integer`);
  if (entry.signature !== null && entry.signature !== undefined) {
    if (typeof entry.signature !== "string" || !BASE64_RE.test(entry.signature)) errors.push(`${where}: signature must be base64 or null`);
  }
  if (typeof entry.preview !== "boolean") errors.push(`${where}: preview must be a boolean`);
  return errors;
}

function headerErrors({ version, tag, commit, publishedAt, notes }) {
  const errors = [];
  if (typeof version !== "string" || !SEMVER_RE.test(version)) errors.push("version must be valid semver (e.g. 2.0.0)");
  if (typeof tag !== "string" || tag !== `v${version}`) errors.push(`tag must equal "v" + version`);
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) errors.push("commit must be 7..40 hex characters");
  if (typeof publishedAt !== "string" || Number.isNaN(Date.parse(publishedAt))) errors.push("publishedAt must be an ISO-8601 date string");
  if (typeof notes !== "string") errors.push("notes must be a string");
  return errors;
}

/**
 * Build a deterministic release manifest. Throws an Error listing every validation problem.
 */
export function buildReleaseManifest({ version, tag, commit, notes = "", publishedAt, artifacts = [] } = {}) {
  const errors = headerErrors({ version, tag, commit, publishedAt, notes });
  if (!Array.isArray(artifacts)) errors.push("artifacts must be an array");
  const platforms = {};
  const list = Array.isArray(artifacts) ? artifacts : [];
  list.forEach((a, i) => {
    if (!isPlainObject(a)) {
      errors.push(`artifacts[${i}]: must be an object`);
      return;
    }
    const { target } = a;
    if (!PLATFORM_TARGETS.includes(target)) {
      errors.push(`artifacts[${i}]: unknown target ${JSON.stringify(target)}`);
      return;
    }
    if (platforms[target]) {
      errors.push(`artifacts[${i}]: duplicate target ${target}`);
      return;
    }
    const entry = {
      filename: a.filename,
      url: a.url,
      sha256: typeof a.sha256 === "string" ? a.sha256.toLowerCase() : a.sha256,
      sizeBytes: a.sizeBytes,
      signature: a.signature ?? null,
      preview: a.preview === undefined ? target !== "windows-x86_64" : a.preview,
    };
    errors.push(...artifactErrors(target, entry));
    platforms[target] = entry;
  });
  if (errors.length) throw new Error(`invalid release manifest:\n  - ${errors.join("\n  - ")}`);

  // Deterministic platform ordering (follows PLATFORM_TARGETS, independent of input order).
  const ordered = {};
  for (const t of PLATFORM_TARGETS) if (platforms[t]) ordered[t] = platforms[t];
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    version,
    tag,
    commit: commit.toLowerCase(),
    publishedAt: new Date(publishedAt).toISOString(),
    notes,
    platforms: ordered,
  };
}

/** Validate an existing manifest object. Returns { ok: true } or { ok: false, errors }. */
export function validateReleaseManifest(manifest) {
  if (!isPlainObject(manifest)) return { ok: false, errors: ["manifest must be an object"] };
  const errors = [];
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) errors.push(`schemaVersion must be ${MANIFEST_SCHEMA_VERSION}`);
  errors.push(...headerErrors(manifest));
  if (!isPlainObject(manifest.platforms)) {
    errors.push("platforms must be an object");
  } else {
    const keys = Object.keys(manifest.platforms);
    if (keys.length === 0) errors.push("platforms must contain at least one target");
    for (const k of keys) errors.push(...artifactErrors(k, manifest.platforms[k]));
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

/** Map a Node platform/arch pair (defaults to the current process) to its manifest entry, or null. */
export function selectPlatformArtifact(manifest, { platform = process.platform, arch = process.arch } = {}) {
  const target = NODE_TARGET_MAP[`${platform}/${arch}`];
  if (!target || !manifest || !isPlainObject(manifest.platforms)) return null;
  const entry = manifest.platforms[target];
  return isPlainObject(entry) ? { target, ...entry } : null;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalize(value[k]);
    }
    return out;
  }
  return value;
}

/** Sorted-key UTF-8 JSON bytes used for Ed25519 signing and verification. */
export function canonicalManifestBytes(manifest) {
  return Buffer.from(JSON.stringify(canonicalize(manifest)), "utf8");
}

/** Sign a manifest with an Ed25519 private key (PEM or KeyObject). Returns base64. */
export function signManifest(manifest, privateKeyPem) {
  return crypto.sign(null, canonicalManifestBytes(manifest), privateKeyPem).toString("base64");
}

/** Verify an Ed25519 manifest signature. Returns false on any malformed input. */
export function verifyManifestSignature(manifest, signatureBase64, publicKeyPem) {
  if (typeof signatureBase64 !== "string" || !signatureBase64) return false;
  try {
    return crypto.verify(null, canonicalManifestBytes(manifest), publicKeyPem, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}
