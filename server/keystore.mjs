// Secure local key store for optional BYO API keys (OpenAI Realtime voice, Anthropic API-key mode).
//  - Keys live ONLY in <dataDir>/secrets.bin, each value encrypted at rest:
//      Windows: DPAPI, CurrentUser scope (System.Security.Cryptography.ProtectedData) with an app-specific entropy.
//               The plaintext is handed to a hidden PowerShell over STDIN only (never on a command line).
//      POSIX / tests: AES-256-GCM with a random 256-bit master key in <dataDir>/secrets.key (file mode 0600).
//  - Keys are NEVER written to state.json, NEVER logged / printed, and NEVER returned over HTTP. getKey() is for
//    server-internal use only (voice session minting, claude.exe API-key mode). status() only reports presence.
//  - Decrypted values are cached in this process's memory after first use so DPAPI is not re-run per request.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { writeFileAtomic } from "./state_store.mjs";
import { psHiddenArgs, spawnHidden } from "./subprocess.mjs";

export const KEY_NAMES = Object.freeze(["openaiApiKey", "anthropicApiKey"]);
const ENTROPY = "HivemindDesktop.keystore.v1";
const FILE_VERSION = 1;

/** Validate a key value without ever echoing it. */
export function validateKeyValue(value) {
  if (typeof value !== "string") throw Object.assign(new Error("apiKey must be a string"), { status: 400 });
  const v = value.trim();
  if (v.length < 20 || v.length > 400) throw Object.assign(new Error("apiKey must be 20-400 characters"), { status: 400 });
  if (!/^[\x21-\x7e]+$/.test(v)) throw Object.assign(new Error("apiKey must be a single token without spaces"), { status: 400 });
  return v;
}

function assertName(name) {
  if (!KEY_NAMES.includes(name)) throw Object.assign(new Error(`unknown key name (use ${KEY_NAMES.join(", ")})`), { status: 400 });
}

/** Remove any occurrence of secrets from a message (defence in depth for upstream error texts). */
export function redactSecrets(text, secrets = []) {
  let s = String(text ?? "");
  for (const k of secrets) if (k && k.length >= 8) s = s.split(k).join("[redacted]");
  return s.replace(/\b(sk|ek|rk|pk)-[A-Za-z0-9_\-*.]{6,}/g, "[redacted]").replace(/Bearer\s+[A-Za-z0-9_\-.]{8,}/g, "Bearer [redacted]");
}

/**
 * Scrub secrets from free-form worker output (stdout / stderr / saved logs). Narrower than redactSecrets so normal
 * worker text is never mangled: only the exact known keys plus anything shaped like an Anthropic key (sk-ant-...).
 */
export function scrubWorkerText(text, secrets = []) {
  if (typeof text !== "string" || !text) return text;
  let s = text;
  for (const k of secrets) if (typeof k === "string" && k.length >= 8 && s.includes(k)) s = s.split(k).join("[redacted]");
  return s.replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted]");
}

// ---------------------------------------------------------------- DPAPI (Windows, CurrentUser)

const dpapiScript = (op) => String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($in)
$ent = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $ent, $scope)
[Console]::Out.Write([Convert]::ToBase64String($out))
`;

/** Run DPAPI Protect / Unprotect over stdin -> stdout (base64 in, base64 out). */
export function dpapi(op, inputB64, { spawnImpl = spawn, timeoutMs = 15_000 } = {}) {
  if (op !== "Protect" && op !== "Unprotect") return Promise.reject(new Error("bad DPAPI op"));
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(dpapiScript(op), "utf16le").toString("base64");
    let child;
    try {
      child = spawnHidden("powershell.exe", psHiddenArgs(["-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]), { stdio: ["pipe", "pipe", "pipe"], ...(spawnImpl !== spawn ? { spawnImpl } : {}) });
    } catch { return reject(new Error(`secure key store: DPAPI ${op} could not start`)); }
    let out = ""; let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill(); } catch { /* ignore */ } reject(new Error(`secure key store: DPAPI ${op} timed out`)); } }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", () => { /* never surfaced: could only ever describe the failure, but stay silent */ });
    child.stdin.on("error", () => { /* child died early */ });
    child.on("error", () => { if (!done) { done = true; clearTimeout(timer); reject(new Error(`secure key store: DPAPI ${op} failed to start`)); } });
    child.on("close", (code) => {
      if (done) return; done = true; clearTimeout(timer);
      const b64 = out.trim();
      if (code !== 0 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return reject(new Error(`secure key store: DPAPI ${op} failed (exit ${code})`));
      resolve(b64);
    });
    child.stdin.end(inputB64, "utf8");
  });
}

// ---------------------------------------------------------------- AES-256-GCM (POSIX fallback / tests)

function loadOrCreateMasterKey(keyPath) {
  try {
    const raw = Buffer.from(fs.readFileSync(keyPath, "utf8").trim(), "base64");
    if (raw.length === 32) return raw;
  } catch { /* create below */ }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, k.toString("base64"), { mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch { /* best effort on Windows */ }
  return k;
}

function aesEncrypt(masterKey, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function aesDecrypt(masterKey, e, aad) {
  const d = crypto.createDecipheriv("aes-256-gcm", masterKey, Buffer.from(e.iv, "base64"));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(e.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(e.data, "base64")), d.final()]).toString("utf8");
}

// ---------------------------------------------------------------- store

/**
 * createKeyStore({ dataDir, protector: "auto" | "dpapi" | "aes", platform, dpapiImpl })
 * Returns { setKey, getKey, clearKey, status, has, path, protector }.
 */
export function createKeyStore({ dataDir, protector = "auto", platform = process.platform, dpapiImpl = dpapi } = {}) {
  if (!dataDir) throw new Error("keystore: dataDir required");
  const file = path.join(dataDir, "secrets.bin");
  const keyFile = path.join(dataDir, "secrets.key");
  const mode = protector === "auto" ? (platform === "win32" ? "dpapi" : "aes") : protector;
  if (!["dpapi", "aes"].includes(mode)) throw new Error("keystore: protector must be auto, dpapi or aes");
  const cache = new Map();
  let queue = Promise.resolve();
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  const read = () => {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (j && typeof j === "object" && j.entries && typeof j.entries === "object") return j;
    } catch { /* missing or unreadable -> empty */ }
    return { version: FILE_VERSION, entries: {} };
  };
  const write = (j) => {
    if (!Object.keys(j.entries).length) { try { fs.unlinkSync(file); } catch { /* already gone */ } return; }
    writeFileAtomic(file, JSON.stringify(j));
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
  };

  const encrypt = async (name, value) => {
    if (mode === "dpapi") return { alg: "dpapi-currentuser", data: await dpapiImpl("Protect", Buffer.from(value, "utf8").toString("base64")) };
    return { alg: "aes-256-gcm", ...aesEncrypt(loadOrCreateMasterKey(keyFile), value, `${ENTROPY}:${name}`) };
  };
  const decrypt = async (name, e) => {
    if (e.alg === "dpapi-currentuser") return Buffer.from(await dpapiImpl("Unprotect", e.data), "base64").toString("utf8");
    if (e.alg === "aes-256-gcm") return aesDecrypt(loadOrCreateMasterKey(keyFile), e, `${ENTROPY}:${name}`);
    throw new Error("secure key store: unknown cipher");
  };

  const store = {
    path: file,
    protector: mode,
    /** Encrypt and save. Never returns or logs the value. */
    setKey(name, value) {
      assertName(name);
      const v = validateKeyValue(value);
      return serial(async () => {
        const enc = await encrypt(name, v);
        const j = read();
        j.version = FILE_VERSION;
        j.entries[name] = { ...enc, savedAt: Date.now() };
        write(j);
        cache.set(name, v);
        return store.status();
      });
    },
    /** Server-internal only: decrypted value or null. */
    getKey(name) {
      assertName(name);
      return serial(async () => {
        if (cache.has(name)) return cache.get(name);
        const e = read().entries[name];
        if (!e) return null;
        let v;
        try { v = await decrypt(name, e); } catch { throw new Error("secure key store: could not decrypt the saved key (saved by another Windows user or machine?) - save it again"); }
        cache.set(name, v);
        return v;
      });
    },
    clearKey(name) {
      assertName(name);
      return serial(async () => {
        const j = read();
        delete j.entries[name];
        write(j);
        cache.delete(name);
        return store.status();
      });
    },
    has(name) { assertName(name); return cache.has(name) || Boolean(read().entries[name]); },
    status() {
      const e = read().entries;
      return { hasOpenAiKey: Boolean(e.openaiApiKey), hasAnthropicKey: Boolean(e.anthropicApiKey) };
    },
  };
  return store;
}
