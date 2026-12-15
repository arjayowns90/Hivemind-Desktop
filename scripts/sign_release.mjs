#!/usr/bin/env node
// v1.3.0 Ed25519 release signer & verifier.
// Usage:
//   node scripts/sign_release.mjs <installer-path> [--version <ver>] [--key <private-pem>]
//   node scripts/sign_release.mjs --verify <installer-path> [--sig <sig-path>] [--pubkey <public-pem>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RELEASE_PUBLIC_KEY_PEM,
  PUBLIC_KEY_FINGERPRINT,
  signReleasePayload,
  verifyReleaseSignature,
  hashFileSha256Sync,
} from "../server/update_signing.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DEFAULT_KEY_PATH = path.join(os.homedir(), ".hivemind-signing", "release-ed25519.pem");

function parseArgs(argv) {
  const opts = { verify: false, file: null, version: null, key: null, sig: null, pubkey: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verify" || a === "-v") opts.verify = true;
    else if (a === "--version") opts.version = argv[++i] || null;
    else if (a === "--key") opts.key = argv[++i] || null;
    else if (a === "--sig") opts.sig = argv[++i] || null;
    else if (a === "--pubkey") opts.pubkey = argv[++i] || null;
    else if (!a.startsWith("-") && !opts.file) opts.file = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function inferVersion(installerPath) {
  const base = path.basename(installerPath);
  const m = /(?:^|[_-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[_.-]|$)/.exec(base);
  if (m) return m[1];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    if (pkg?.version) return String(pkg.version);
  } catch { /* ignore */ }
  throw new Error("could not infer version — pass --version <x.y.z>");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.file) {
    console.error("Usage:\n  node scripts/sign_release.mjs <installer-path> [--version <ver>] [--key <priv.pem>]\n  node scripts/sign_release.mjs --verify <installer-path> [--sig <file.sig>] [--pubkey <pub.pem>]");
    process.exit(2);
  }
  const target = path.resolve(opts.file);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    console.error(`Error: installer not found: ${target}`);
    process.exit(1);
  }
  const sigPath = opts.sig ? path.resolve(opts.sig) : `${target}.sig`;
  const actualSha256 = hashFileSha256Sync(target);

  if (opts.verify) {
    if (!fs.existsSync(sigPath)) {
      console.error(`Error: signature file not found: ${sigPath}`);
      process.exit(1);
    }
    const pubKey = opts.pubkey ? fs.readFileSync(path.resolve(opts.pubkey), "utf8") : RELEASE_PUBLIC_KEY_PEM;
    const raw = fs.readFileSync(sigPath, "utf8");
    const res = verifyReleaseSignature(raw, {
      expectedVersion: opts.version || null,
      expectedSha256: actualSha256,
      publicKey: pubKey,
    });
    console.log(`VERIFIED OK: ${path.basename(target)} v${res.version} sha256=${res.sha256}`);
    return;
  }

  const keyPath = opts.key ? path.resolve(opts.key) : (process.env.HIVEMIND_SIGNING_KEY || DEFAULT_KEY_PATH);
  if (!fs.existsSync(keyPath)) {
    console.error(`Error: private signing key not found at ${keyPath}`);
    process.exit(1);
  }
  const version = opts.version || inferVersion(target);
  const privPem = fs.readFileSync(keyPath, "utf8");
  const signed = signReleasePayload({ version, sha256: actualSha256 }, privPem);
  fs.writeFileSync(sigPath, `${JSON.stringify(signed, null, 2)}\n`, "utf8");
  console.log(`SIGNED OK: ${path.basename(target)} -> ${path.basename(sigPath)}`);
  console.log(`  version:     ${signed.version}`);
  console.log(`  sha256:      ${signed.sha256}`);
  console.log(`  fingerprint: ${PUBLIC_KEY_FINGERPRINT}`);
}

try {
  main();
} catch (e) {
  console.error(`Error: ${e?.message || e}`);
  process.exit(1);
}
