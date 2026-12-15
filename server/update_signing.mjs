// v1.3.0 Ed25519 release signing verification (zero external dependencies).
// ONLY the public key lives in the repository; the private key stays outside the repo in
// %USERPROFILE%\.hivemind-signing\release-ed25519.pem.
import crypto from "node:crypto";
import fs from "node:fs";

export const RELEASE_PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEA47WcKkACgt9AskJjcuLIS8oj66VGymVb1wcJTmCfgTE=",
  "-----END PUBLIC KEY-----",
].join("\n");

export const PUBLIC_KEY_FINGERPRINT = crypto
  .createHash("sha256")
  .update(crypto.createPublicKey(RELEASE_PUBLIC_KEY_PEM).export({ type: "spki", format: "der" }))
  .digest("hex");

const SHA256_RE = /^[0-9a-f]{64}$/i;
const normVersion = (v) => String(v ?? "").trim().replace(/^v/i, "");

/** Deterministic domain-separated payload signed by Ed25519. */
export function canonicalSignPayload({ version, sha256 }) {
  const v = normVersion(version);
  const h = String(sha256 ?? "").trim().toLowerCase();
  if (!v || /[\r\n\0]/.test(v)) throw new Error("invalid release version");
  if (!SHA256_RE.test(h)) throw new Error("invalid SHA-256 digest");
  return `hivemind-desktop-release-v1\nversion=${v}\nsha256=${h}\n`;
}

/** Sign { version, sha256 } with an Ed25519 private key PEM. Returns { version, sha256, signature }. */
export function signReleasePayload({ version, sha256 }, privateKeyPem) {
  if (!privateKeyPem) throw new Error("private signing key required");
  const v = normVersion(version);
  const h = String(sha256 ?? "").trim().toLowerCase();
  const payload = canonicalSignPayload({ version: v, sha256: h });
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKeyPem);
  return { version: v, sha256: h, signature: sig.toString("base64") };
}

/**
 * Verify a release .sig object (or JSON string) against an Ed25519 public key (fail closed).
 * Returns { ok: true, version, sha256 } or throws an Error explaining why verification failed.
 */
export function verifyReleaseSignature(sigInput, { expectedVersion = null, expectedSha256 = null, publicKey = RELEASE_PUBLIC_KEY_PEM } = {}) {
  if (sigInput == null) throw new Error("the release is missing a cryptographic signature");
  let obj = sigInput;
  if (typeof sigInput === "string" || Buffer.isBuffer(sigInput)) {
    try { obj = JSON.parse(String(sigInput)); } catch { throw new Error("the release signature file is not valid JSON"); }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("the release signature payload is invalid");
  const version = normVersion(obj.version);
  const sha256 = String(obj.sha256 ?? "").trim().toLowerCase();
  const rawSig = typeof obj.signature === "string" ? obj.signature.trim() : "";
  if (!version) throw new Error("the release signature is missing a version");
  if (!SHA256_RE.test(sha256)) throw new Error("the release signature has an invalid SHA-256 checksum");
  if (!rawSig) throw new Error("the release signature is empty");
  let sigBuf;
  try { sigBuf = Buffer.from(rawSig, "base64"); } catch { throw new Error("the release signature is not valid base64"); }
  if (sigBuf.length !== 64) throw new Error("the release signature has an invalid Ed25519 length");
  if (expectedVersion != null && version !== normVersion(expectedVersion)) {
    throw new Error(`the release signature version (${version}) does not match expected version (${normVersion(expectedVersion)})`);
  }
  if (expectedSha256 != null && sha256 !== String(expectedSha256).trim().toLowerCase()) {
    throw new Error("the release signature checksum does not match the downloaded installer");
  }
  const payload = canonicalSignPayload({ version, sha256 });
  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from(payload, "utf8"), publicKey, sigBuf);
  } catch {
    valid = false;
  }
  if (!valid) throw new Error("the release cryptographic signature is invalid");
  return { ok: true, version, sha256 };
}

/** Stream-free synchronous SHA-256 hex digest of a file on disk. */
export function hashFileSha256Sync(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}
