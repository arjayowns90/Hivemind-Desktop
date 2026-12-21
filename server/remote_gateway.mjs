// Remote Companion Gateway core (v2.0 Phase 6, Pillar #17).
// Security rules: docs/V2_REMOTE_SECURITY_SPEC.md. Node built-ins only.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Route allowlist (deny by default)
// ---------------------------------------------------------------------------

export const REMOTE_ROUTE_ALLOWLIST = Object.freeze([
  Object.freeze({ method: "POST", pattern: "/remote/pair" }), // pre-pairing: PIN-gated, rate-limited, no token
  Object.freeze({ method: "GET", pattern: "/remote/status" }),
  Object.freeze({ method: "GET", pattern: "/remote/bees" }),
  Object.freeze({ method: "GET", pattern: "/remote/diffs" }),
  Object.freeze({ method: "GET", pattern: "/remote/approvals" }),
  Object.freeze({ method: "POST", pattern: "/remote/approve/:id" }), // exact command-binding verification
  Object.freeze({ method: "POST", pattern: "/remote/deny/:id" }),
  Object.freeze({ method: "POST", pattern: "/remote/answer/:id" }),
  Object.freeze({ method: "POST", pattern: "/remote/stop/:id" }),
]);

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const SUSPICIOUS_PATH = /\.\.|%2e|%2f|%5c|%00|\\|\0/i;

function normalizeRemotePath(pathname) {
  if (typeof pathname !== "string" || pathname.length === 0 || pathname.length > 2048) return null;
  let p = pathname;
  const q = p.search(/[?#]/);
  if (q !== -1) p = p.slice(0, q);
  if (!p.startsWith("/")) return null;
  if (SUSPICIOUS_PATH.test(p)) return null;
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function matchPattern(pattern, p) {
  const a = pattern.split("/");
  const b = p.split("/");
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(":")) {
      if (!ID_SEGMENT.test(b[i])) return false;
    } else if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function isRouteAllowed(method, pathname) {
  if (typeof method !== "string") return false;
  const m = method.toUpperCase();
  const p = normalizeRemotePath(pathname);
  if (!p) return false;
  return REMOTE_ROUTE_ALLOWLIST.some((r) => r.method === m && matchPattern(r.pattern, p));
}

// ---------------------------------------------------------------------------
// Host / Origin allowlists (DNS rebinding + CSRF)
// ---------------------------------------------------------------------------

function cleanList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((v) => typeof v === "string" && v.trim() && !v.includes("*"))
    .map((v) => v.trim().toLowerCase());
}

export function isAllowedHost(hostHeader, allowedHosts) {
  if (typeof hostHeader !== "string") return false;
  const h = hostHeader.trim().toLowerCase();
  if (!h || h.includes("*") || /[\s/@\\]/.test(h)) return false;
  return cleanList(allowedHosts).includes(h);
}

export function isAllowedOrigin(originHeader, allowedOrigins) {
  if (typeof originHeader !== "string") return false;
  const raw = originHeader.trim();
  if (!raw || raw === "null" || raw.includes("*")) return false;
  let origin;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return false;
    origin = u.origin.toLowerCase();
  } catch {
    return false;
  }
  if (raw.replace(/\/$/, "").toLowerCase() !== origin) return false;
  return cleanList(allowedOrigins).some((o) => o.replace(/\/$/, "") === origin);
}

/** Sec-Fetch-Site check for mutating routes: absent (non-browser) or same-origin only. */
export function isAllowedFetchSite(secFetchSite) {
  if (secFetchSite === undefined || secFetchSite === null || secFetchSite === "") return true;
  return String(secFetchSite).trim().toLowerCase() === "same-origin";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    // Burn comparable time, then fail.
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Pairing PIN manager
// ---------------------------------------------------------------------------

export function createPairingManager({
  now = Date.now,
  pinTtlMs = 5 * 60 * 1000,
  maxAttempts = 5,
  lockoutMs = 10 * 60 * 1000,
  globalMaxFailures = maxAttempts * 4,
} = {}) {
  let active = null; // { pin, expiresAt }
  let globalFailures = 0;
  const perIp = new Map(); // ip -> { count, windowStart, lockedUntil }

  function ipState(ip) {
    const t = now();
    let s = perIp.get(ip);
    if (!s || (s.lockedUntil <= t && t - s.windowStart >= lockoutMs)) {
      s = { count: 0, windowStart: t, lockedUntil: 0 };
      perIp.set(ip, s);
    }
    return s;
  }

  function fail(s, reason) {
    s.count += 1;
    globalFailures += 1;
    if (s.count >= maxAttempts) s.lockedUntil = now() + lockoutMs;
    if (active && globalFailures >= globalMaxFailures) active = null;
    return { ok: false, reason };
  }

  return {
    issuePin() {
      const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
      active = { pin, expiresAt: now() + pinTtlMs };
      globalFailures = 0;
      return { pin, expiresAt: active.expiresAt };
    },
    cancel() {
      active = null;
    },
    hasActivePin() {
      return !!active && active.expiresAt > now();
    },
    /** Expiry of the active PIN (ms epoch) or null — never the PIN itself. */
    activeExpiresAt() {
      return active && active.expiresAt > now() ? active.expiresAt : null;
    },
    verifyPin(pin, { clientIp = "unknown" } = {}) {
      const ip = typeof clientIp === "string" && clientIp ? clientIp : "unknown";
      const s = ipState(ip);
      const t = now();
      if (s.lockedUntil > t) {
        return { ok: false, reason: "locked_out", retryAfterMs: s.lockedUntil - t };
      }
      if (!active) return fail(s, "no_active_pin");
      if (active.expiresAt <= t) {
        active = null;
        return fail(s, "expired");
      }
      const candidate = typeof pin === "string" && /^\d{6}$/.test(pin) ? pin : "xxxxxx";
      if (!safeEqualStrings(candidate, active.pin)) return fail(s, "bad_pin");
      active = null; // single-use
      perIp.delete(ip);
      return { ok: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Device token store (SHA-256 hashes only)
// ---------------------------------------------------------------------------

const VALID_SCOPES = new Set(["read", "approve"]);
/** v2.4.2 R2-M3: a poll only re-writes remote_devices.json when a device's lastSeenAt advanced at least this much. */
export const DEVICE_LAST_SEEN_SAVE_MS = 60_000;

function publicRecord(r) {
  const { tokenHash, ...rest } = r;
  return { ...rest, scopes: [...r.scopes] };
}

export function createDeviceTokenStore({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("dataDir is required");
  const file = path.join(dataDir, "remote_devices.json");
  let devices = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && Array.isArray(parsed.devices)) {
      devices = parsed.devices.filter(
        (d) => d && typeof d.deviceId === "string" && /^[0-9a-f]{64}$/.test(d.tokenHash || ""),
      );
    }
  } catch {
    devices = []; // missing or corrupt -> fail closed (no devices authorized)
  }

  // R2-M3: lastSeenAt bumps from polls are coalesced. `savedSeen` remembers what is on disk per device; verify() only
  // writes when lastSeenAt moved >= DEVICE_LAST_SEEN_SAVE_MS, and flush() (pair / revoke / listener stop) writes the rest.
  const savedSeen = new Map(devices.map((d) => [d.deviceId, d.lastSeenAt ?? null]));
  let seenDirty = false;
  const save = () => {
    writeJsonAtomic(file, { version: 1, devices });
    for (const d of devices) savedSeen.set(d.deviceId, d.lastSeenAt ?? null);
    seenDirty = false;
  };

  return {
    file,
    /** Persist any coalesced lastSeenAt bumps now (explicit pair / revoke / shutdown). */
    flush() {
      if (!seenDirty) return false;
      save();
      return true;
    },
    issue({ label = "Remote device", scopes = ["read", "approve"], ttlMs } = {}) {
      const cleanScopes = [...new Set((Array.isArray(scopes) ? scopes : []).filter((s) => VALID_SCOPES.has(s)))];
      const token = crypto.randomBytes(32).toString("base64url");
      const t = now();
      const record = {
        deviceId: crypto.randomUUID(),
        label: String(label).slice(0, 80),
        scopes: cleanScopes,
        tokenHash: sha256Hex(token),
        createdAt: t,
        lastSeenAt: null,
        expiresAt: Number.isFinite(ttlMs) && ttlMs > 0 ? t + ttlMs : null,
        revokedAt: null,
      };
      devices.push(record);
      save();
      return { deviceId: record.deviceId, token, record: publicRecord(record) };
    },
    verify(token) {
      if (typeof token !== "string" || token.length < 16 || token.length > 256) return null;
      const hash = Buffer.from(sha256Hex(token), "hex");
      const t = now();
      let match = null;
      for (const d of devices) {
        // Compare every record (no early exit) to keep timing uniform.
        const eq = crypto.timingSafeEqual(hash, Buffer.from(d.tokenHash, "hex"));
        if (eq && !match) match = d;
      }
      if (!match || match.revokedAt || (match.expiresAt && match.expiresAt <= t)) return null;
      match.lastSeenAt = t;
      const onDisk = savedSeen.get(match.deviceId);
      if (!Number.isFinite(onDisk) || t - onDisk >= DEVICE_LAST_SEEN_SAVE_MS) save();
      else seenDirty = true;
      return publicRecord(match);
    },
    revoke(deviceId) {
      const d = devices.find((x) => x.deviceId === deviceId);
      if (!d || d.revokedAt) return false;
      d.revokedAt = now();
      save();
      return true;
    },
    revokeAll() {
      const t = now();
      let n = 0;
      for (const d of devices) {
        if (!d.revokedAt) {
          d.revokedAt = t;
          n += 1;
        }
      }
      save();
      return n;
    },
    list() {
      return devices.map(publicRecord);
    },
  };
}

// ---------------------------------------------------------------------------
// Command approval tickets (transaction-authorization binding)
// ---------------------------------------------------------------------------

function canonicalCommand({ command, args = [], cwd } = {}) {
  if (typeof command !== "string" || !command.trim()) throw new Error("command is required");
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new Error("args must be an array of strings");
  }
  if (typeof cwd !== "string" || !cwd) throw new Error("cwd is required");
  return JSON.stringify({ command, args: [...args], cwd });
}

export function computeCommandBinding(spec) {
  return sha256Hex(canonicalCommand(spec));
}

function ticketView(t) {
  return Object.freeze({
    id: t.id,
    command: t.command,
    args: Object.freeze([...t.args]),
    cwd: t.cwd,
    reason: t.reason,
    binding: t.binding,
    expiresAt: t.expiresAt,
    singleUse: true,
    status: t.status,
    decidedBy: t.decidedBy,
  });
}

/** v2.4.2 R2-M2: at most this many settled (denied / consumed / expired / failed) tickets are kept in memory. */
export const MAX_TERMINAL_TICKETS = 100;
const TERMINAL_TICKET_STATUSES = new Set(["denied", "consumed", "expired", "failed"]);

export function createCommandApprovalStore({ now = Date.now, defaultTtlMs = 5 * 60 * 1000, maxTerminal = MAX_TERMINAL_TICKETS } = {}) {
  const tickets = new Map();
  const keepTerminal = Number.isInteger(maxTerminal) && maxTerminal >= 0 ? maxTerminal : MAX_TERMINAL_TICKETS;

  function expired(t) {
    return t.expiresAt <= now();
  }
  const settle = (t, status) => { t.status = status; t.settledAt = now(); };

  /**
   * R2-M2: bounded memory. Pending / approved tickets past their expiry become `expired`, and only the newest
   * `maxTerminal` settled tickets are kept (oldest dropped first). Runs on every create / list / decide / consume.
   */
  function prune() {
    const terminal = [];
    for (const t of tickets.values()) {
      if ((t.status === "pending" || t.status === "approved") && expired(t)) settle(t, "expired");
      if (TERMINAL_TICKET_STATUSES.has(t.status)) terminal.push(t);
    }
    if (terminal.length <= keepTerminal) return 0;
    terminal.sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
    const drop = terminal.slice(0, terminal.length - keepTerminal);
    for (const t of drop) tickets.delete(t.id);
    return drop.length;
  }

  return {
    prune,
    size: () => tickets.size,
    create({ command, args = [], cwd, reason = "", ttlMs } = {}) {
      prune();
      const binding = computeCommandBinding({ command, args, cwd });
      const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : defaultTtlMs;
      const t = {
        id: crypto.randomUUID(),
        command,
        args: [...args],
        cwd,
        reason: String(reason).slice(0, 500),
        binding,
        expiresAt: now() + ttl,
        status: "pending",
        decidedBy: null,
      };
      tickets.set(t.id, t);
      return ticketView(t);
    },
    decide(id, { decision, deviceId, binding } = {}) {
      const t = tickets.get(id);
      if (!t) { prune(); return { ok: false, reason: "not_found" }; }
      if (t.status !== "pending") return { ok: false, reason: "already_decided" };
      if (expired(t)) {
        settle(t, "expired");
        prune();
        return { ok: false, reason: "expired" };
      }
      if (decision !== "approve" && decision !== "deny") return { ok: false, reason: "invalid_decision" };
      if (typeof deviceId !== "string" || !deviceId) return { ok: false, reason: "missing_device" };
      if (!safeEqualStrings(binding, t.binding)) return { ok: false, reason: "binding_mismatch" };
      if (decision === "approve") t.status = "approved"; else settle(t, "denied");
      t.decidedBy = deviceId;
      prune();
      return { ok: true, ticket: ticketView(t) };
    },
    consume(id, { command, args = [], cwd } = {}) {
      const t = tickets.get(id);
      if (!t) return { ok: false, reason: "not_found" };
      if (t.status === "consumed") return { ok: false, reason: "already_consumed" };
      if (t.status !== "approved") return { ok: false, reason: "not_approved" };
      if (expired(t)) {
        settle(t, "expired");
        return { ok: false, reason: "expired" };
      }
      let candidate;
      try {
        candidate = computeCommandBinding({ command, args, cwd });
      } catch {
        return { ok: false, reason: "binding_mismatch" };
      }
      if (!safeEqualStrings(candidate, t.binding)) return { ok: false, reason: "binding_mismatch" };
      settle(t, "consumed");
      prune();
      return { ok: true, ticket: ticketView(t) };
    },
    /**
     * R2-M1: the decision was recorded but the desktop action behind it (onApprove / onDeny) threw or refused.
     * The ticket becomes `failed` (terminal, never re-decidable) so nobody is told it went through.
     */
    markFailed(id, reason = "failed") {
      const t = tickets.get(id);
      if (!t) return false;
      settle(t, "failed");
      t.failureReason = String(reason || "failed").slice(0, 120);
      prune();
      return true;
    },
    get(id) {
      const t = tickets.get(id);
      return t ? ticketView(t) : null;
    },
    listPending() {
      prune();
      return [...tickets.values()].filter((t) => t.status === "pending" && !expired(t)).map(ticketView);
    },
  };
}

// ---------------------------------------------------------------------------
// Route handlers for the companion's pre-pairing + approvals list
// (pure: the gateway listener does Host / Origin checks first, then calls these)
// ---------------------------------------------------------------------------

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{16,256})$/i;

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name); // Node lowercases; plain objects may not
  const v = key === undefined ? undefined : headers[key];
  return Array.isArray(v) ? v[0] : v;
}

/** Resolve a device from `Authorization: Bearer <token>`; null when missing/invalid/revoked/expired. */
export function authenticateBearer(devices, authorization) {
  if (!devices || typeof authorization !== "string") return null;
  const m = BEARER_RE.exec(authorization.trim());
  return m ? devices.verify(m[1]) : null;
}

/**
 * POST /remote/pair  body `{ pin }` -> 200 `{ ok, token, deviceId }` | 401 `{ ok:false, reason }` | 429 locked_out | 403 fetch-site.
 * Guarded by the PIN manager (6 digits, single-use, 5 min TTL, 5 fails/IP/10 min, global failure ceiling).
 */
export function handleRemotePair({ pairing, devices, body, clientIp = "unknown", headers = {}, audit = null, label = "Remote device" } = {}) {
  if (!pairing || !devices) throw new Error("pairing and devices are required");
  if (!isAllowedFetchSite(headerValue(headers, "sec-fetch-site"))) {
    audit?.log("pairing_attempt", { clientIp, ok: false, reason: "forbidden_fetch_site" });
    return { status: 403, body: { ok: false, reason: "forbidden" } };
  }
  const pin = body && typeof body === "object" && typeof body.pin === "string" ? body.pin.trim() : "";
  const r = pairing.verifyPin(pin, { clientIp });
  if (!r.ok) {
    audit?.log("pairing_attempt", { clientIp, ok: false, reason: r.reason });
    if (r.reason === "locked_out") {
      return { status: 429, body: { ok: false, reason: "locked_out", retryAfterMs: r.retryAfterMs } };
    }
    return { status: 401, body: { ok: false, reason: r.reason } };
  }
  const issued = devices.issue({ label, scopes: ["read", "approve"] });
  audit?.log("pairing_attempt", { clientIp, ok: true, deviceId: issued.deviceId });
  audit?.log("device_token_issued", { deviceId: issued.deviceId });
  return { status: 200, body: { ok: true, token: issued.token, deviceId: issued.deviceId } };
}

/**
 * GET /remote/approvals (Bearer, `approve` scope) -> `{ ok, approvals: [{ id, command, args, cwd, binding, expiresAt }] }`.
 * v2.4.2 R2-M3: the listener passes the `device` it already verified, so a poll never re-verifies (and re-saves) twice.
 */
export function handleRemoteApprovals({ devices, approvals, headers = {}, device: verified = null } = {}) {
  if (!devices || !approvals) throw new Error("devices and approvals are required");
  const device = verified && Array.isArray(verified.scopes) ? verified : authenticateBearer(devices, headerValue(headers, "authorization"));
  if (!device) return { status: 401, body: { ok: false, reason: "unauthorized" } };
  if (!device.scopes.includes("approve")) return { status: 403, body: { ok: false, reason: "insufficient_scope" } };
  const list = approvals.listPending().map((t) => ({
    id: t.id, command: t.command, args: [...t.args], cwd: t.cwd, binding: t.binding, expiresAt: t.expiresAt,
  }));
  return { status: 200, body: { ok: true, approvals: list } };
}

// ---------------------------------------------------------------------------
// Audit logger (append-only JSONL, secrets stripped)
// ---------------------------------------------------------------------------

const SENSITIVE_KEYS = new Set(["pin", "token", "password", "secret", "authorization"]);

function stripSensitive(value, depth = 0) {
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value)) return value.map((v) => stripSensitive(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) continue;
      out[k] = stripSensitive(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function createAuditLogger(logPath, { now = Date.now } = {}) {
  if (typeof logPath !== "string" || !logPath) throw new Error("logPath is required");
  return {
    path: logPath,
    log(event, fields = {}) {
      const safe = stripSensitive(fields && typeof fields === "object" ? fields : {});
      delete safe.at;
      delete safe.event;
      const line = JSON.stringify({ at: new Date(now()).toISOString(), event: String(event), ...safe });
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, line + "\n", { encoding: "utf8", mode: 0o600 });
      return JSON.parse(line);
    },
  };
}

// ---------------------------------------------------------------------------
// Optional standalone HTTP listener (Beta.2-1). node:http only. NEVER listens until .start() is called.
// Serves the companion shell + the 9 allowlisted /remote/* routes; every other path is 404 and nothing is ever
// proxied to the main local backend (/api/* stays loopback-only behind its own token wall).
// ---------------------------------------------------------------------------

const DEFAULT_WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
/** Mirrors the `<meta http-equiv="Content-Security-Policy">` tag in web/remote_companion.html exactly. */
export const REMOTE_GATEWAY_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const REMOTE_GATEWAY_MAX_BODY = 16 * 1024;
const STATIC_ROUTES = Object.freeze({
  "/": { file: "remote_companion.html", type: "text/html; charset=utf-8", csp: true },
  "/remote/companion": { file: "remote_companion.html", type: "text/html; charset=utf-8", csp: true },
  "/remote_companion.js": { file: "remote_companion.js", type: "text/javascript; charset=utf-8", csp: false },
  "/remote/remote_companion.js": { file: "remote_companion.js", type: "text/javascript; charset=utf-8", csp: false },
});

/**
 * Non-internal IPv4 addresses of this machine (for showing the LAN URL when bound to 0.0.0.0).
 * Returns bare dotted-quad strings only — never interface names, hostnames or usernames. Link-local 169.254.x is skipped.
 */
export function detectLanAddresses(interfaces = null) {
  let ifaces = interfaces;
  if (!ifaces) { try { ifaces = os.networkInterfaces(); } catch { ifaces = {}; } }
  const out = new Set();
  for (const list of Object.values(ifaces || {})) {
    for (const a of Array.isArray(list) ? list : []) {
      const v4 = a && (a.family === "IPv4" || a.family === 4);
      if (!v4 || a.internal || typeof a.address !== "string") continue;
      if (net.isIPv4(a.address) && !a.address.startsWith("169.254.") && !a.address.startsWith("127.")) out.add(a.address);
    }
  }
  return [...out];
}

const hostPort = (h, port) => (net.isIPv6(h) ? `[${h}]:${port}` : `${h}:${port}`);

function sendBuffer(res, status, buf, headers = {}) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    "content-length": buf.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...headers,
  });
  res.end(buf);
}
function sendJsonRes(res, status, obj) {
  sendBuffer(res, status, Buffer.from(JSON.stringify(obj), "utf8"), { "content-type": "application/json; charset=utf-8" });
}

function readLimitedBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) { reject(Object.assign(new Error("too_large"), { status: 413 })); return; }
    let size = 0;
    const chunks = [];
    let done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(Object.assign(new Error("too_large"), { status: 413 })); req.resume(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      if (!chunks.length) { resolve({}); return; }
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(v && typeof v === "object" && !Array.isArray(v) ? v : {});
      } catch { reject(Object.assign(new Error("invalid_json"), { status: 400 })); }
    });
    req.on("error", (e) => { if (!done) { done = true; reject(e); } });
  });
}

/** JSON-safe, secret-stripped copy of provider output (drops functions / cycles / pin / token / password / secret keys). */
function safeData(value) {
  try { return stripSensitive(JSON.parse(JSON.stringify(value ?? null))); } catch { return null; }
}
const cleanLabel = (v) => (typeof v === "string" ? v.replace(/[^\p{L}\p{N} ._()-]/gu, "").trim().slice(0, 80) : "") || "Remote device";
const auditPath = (p) => String(p || "").slice(0, 200);

/**
 * Create the optional Remote Companion listener. Nothing listens until `.start()`.
 * @param {object} o
 * @param {string} [o.host]           default bind (127.0.0.1). `start({ lan: true })` binds 0.0.0.0 instead.
 * @param {number} [o.port]           default port (0 = ephemeral).
 * @param {string} [o.webDir]         folder holding remote_companion.html / remote_companion.js.
 * @param {object} [o.stateProvider]  `{ status(), bees(), diffs() }` (sync or async; every field optional).
 * @param {Function} [o.onApprove]    `(ticket, { deviceId })` after an exact-binding approval.
 * @param {Function} [o.onDeny]       `(ticket, { deviceId })` after a denial.
 * @param {Function} [o.onAnswer]     `({ id, answer, deviceId })` -> truthy / `{ ok }`; absent -> 501.
 * @param {Function} [o.onStop]       `({ id, deviceId })` -> truthy / `{ ok }`; absent -> 501.
 * @param {object} [o.auditLog]       `createAuditLogger(...)` instance (optional).
 * @param {object} [o.pinManager]     `createPairingManager()` instance (created if absent).
 * @param {object} [o.deviceStore]    `createDeviceTokenStore()` instance (or pass `dataDir`).
 * @param {object} [o.approvalStore]  `createCommandApprovalStore()` instance (created if absent).
 */
export function createRemoteGatewayServer({
  host = "127.0.0.1",
  port = 0,
  webDir = DEFAULT_WEB_DIR,
  stateProvider = null,
  onApprove = null,
  onDeny = null,
  onAnswer = null,
  onStop = null,
  auditLog = null,
  pinManager = null,
  deviceStore = null,
  approvalStore = null,
  dataDir = null,
  maxBodyBytes = REMOTE_GATEWAY_MAX_BODY,
  lanAddresses = detectLanAddresses,
} = {}) {
  const pairing = pinManager || createPairingManager();
  const devices = deviceStore || createDeviceTokenStore({ dataDir });
  const approvals = approvalStore || createCommandApprovalStore();
  const bodyCap = Math.min(Number(maxBodyBytes) || REMOTE_GATEWAY_MAX_BODY, REMOTE_GATEWAY_MAX_BODY);
  const audit = (event, fields) => { try { auditLog?.log(event, fields); } catch { /* audit must never break a request */ } };

  let server = null;
  let bound = null; // { host, port, lan }
  let starting = null;
  const sockets = new Set();

  function lanList() {
    if (!bound?.lan) return [];
    try { return (typeof lanAddresses === "function" ? lanAddresses() : lanAddresses) || []; } catch { return []; }
  }
  function allowedHosts() {
    if (!bound) return [];
    const p = bound.port;
    const hs = new Set([hostPort("127.0.0.1", p), `localhost:${p}`]);
    if (bound.host !== "0.0.0.0" && bound.host !== "127.0.0.1") hs.add(hostPort(bound.host, p));
    for (const a of lanList()) hs.add(hostPort(a, p));
    return [...hs];
  }

  async function provide(name) {
    const fn = stateProvider && typeof stateProvider[name] === "function" ? stateProvider[name] : null;
    return fn ? safeData(await fn.call(stateProvider)) : null;
  }

  async function serveStatic(res, route) {
    let buf;
    try { buf = await fs.promises.readFile(path.join(webDir, route.file)); } catch { sendJsonRes(res, 404, { error: "not found" }); return; }
    const headers = { "content-type": route.type };
    if (route.csp) headers["content-security-policy"] = REMOTE_GATEWAY_CSP;
    sendBuffer(res, 200, buf, headers);
  }

  function decisionStatus(reason) {
    if (reason === "not_found") return 404;
    if (reason === "expired") return 410;
    if (reason === "binding_mismatch" || reason === "already_decided") return 409;
    return 400;
  }

  async function handle(req, res) {
    const method = String(req.method || "").toUpperCase();
    const rawUrl = typeof req.url === "string" ? req.url : "";
    const clientIp = req.socket?.remoteAddress || "unknown";
    const p = normalizeRemotePath(rawUrl);
    const hostHeader = req.headers.host;

    // DNS-rebinding guard: Host must be one of this listener's own host:port values.
    if (!isAllowedHost(hostHeader, allowedHosts())) {
      audit("denied", { method, path: auditPath(p || "[invalid]"), clientIp, reason: "host" });
      sendJsonRes(res, 403, { error: "forbidden" });
      return;
    }
    if (!p) { sendJsonRes(res, 404, { error: "not found" }); return; }

    if (method === "GET" && Object.hasOwn(STATIC_ROUTES, p)) { await serveStatic(res, STATIC_ROUTES[p]); return; }

    if (!isRouteAllowed(method, p)) {
      audit("denied", { method, path: auditPath(p), clientIp, reason: "not_allowlisted" });
      sendJsonRes(res, 404, { error: "not found" });
      return;
    }

    // CSRF: Sec-Fetch-Site absent (non-browser) or same-origin; Origin, when sent, must be this listener's own origin.
    const fetchSite = req.headers["sec-fetch-site"];
    const origin = req.headers.origin;
    const originOk = origin === undefined
      ? !(method === "POST" && fetchSite !== undefined) // browsers always send Origin on POST
      : isAllowedOrigin(origin, allowedHosts().map((h) => `http://${h}`));
    if (!isAllowedFetchSite(fetchSite) || !originOk) {
      audit("denied", { method, path: auditPath(p), clientIp, reason: "cross_site" });
      sendJsonRes(res, 403, { ok: false, reason: "forbidden" });
      return;
    }

    let body = {};
    if (method === "POST") {
      try { body = await readLimitedBody(req, bodyCap); } catch (e) {
        const status = e?.status === 413 ? 413 : 400;
        audit("denied", { method, path: auditPath(p), clientIp, reason: status === 413 ? "body_too_large" : "bad_body" });
        sendJsonRes(res, status, { ok: false, reason: status === 413 ? "body_too_large" : "invalid_json" });
        return;
      }
    }

    if (p === "/remote/pair") {
      const r = handleRemotePair({ pairing, devices, body, clientIp, headers: req.headers, audit: auditLog ? { log: audit } : null, label: cleanLabel(body.label) });
      sendJsonRes(res, r.status, r.body);
      return;
    }

    const device = authenticateBearer(devices, req.headers.authorization);
    if (!device) {
      audit("denied", { method, path: auditPath(p), clientIp, reason: "unauthorized" });
      sendJsonRes(res, 401, { ok: false, reason: "unauthorized" });
      return;
    }
    const deviceId = device.deviceId;
    audit("request", { method, path: auditPath(p), clientIp, deviceId });
    const segs = p.split("/"); // ["", "remote", action, id?]
    const action = segs[2];
    const id = segs[3];
    const needApprove = () => {
      if (device.scopes.includes("approve")) return false;
      sendJsonRes(res, 403, { ok: false, reason: "insufficient_scope" });
      return true;
    };

    if (method === "GET") {
      if (action === "status") { sendJsonRes(res, 200, { ok: true, ...((await provide("status")) || {}) }); return; }
      if (action === "bees") { const b = await provide("bees"); sendJsonRes(res, 200, { ok: true, bees: Array.isArray(b) ? b : [] }); return; }
      if (action === "diffs") { const d = await provide("diffs"); sendJsonRes(res, 200, { ok: true, diffs: Array.isArray(d) ? d : [] }); return; }
      if (action === "approvals") { const r = handleRemoteApprovals({ devices, approvals, device }); sendJsonRes(res, r.status, r.body); return; }
    }

    if (action === "approve" || action === "deny") {
      if (needApprove()) return;
      const approve = action === "approve";
      let binding = typeof body.binding === "string" ? body.binding : "";
      if (approve && !/^[0-9a-f]{64}$/.test(binding)) {
        audit("command_decision", { deviceId, ticketId: id, decision: "approve", ok: false, reason: "binding_required" });
        sendJsonRes(res, 400, { ok: false, reason: "binding_required" });
        return;
      }
      if (!approve && !binding) binding = approvals.get(id)?.binding || ""; // denying never runs anything
      const r = approvals.decide(id, { decision: approve ? "approve" : "deny", deviceId, binding });
      audit("command_decision", { deviceId, ticketId: id, decision: approve ? "approve" : "deny", ok: r.ok, reason: r.ok ? undefined : r.reason });
      if (!r.ok) { sendJsonRes(res, decisionStatus(r.reason), { ok: false, reason: r.reason }); return; }
      // v2.4.2 R2-M1: the desktop action behind the decision must succeed before the phone hears `ok`. A throw or an
      // `{ ok: false }` result marks the ticket `failed` (terminal) and is surfaced, never swallowed.
      let applied;
      try { applied = await (approve ? onApprove : onDeny)?.(r.ticket, { deviceId }); } catch (e) { applied = { ok: false, reason: String(e?.message || e || "failed") }; }
      if (applied && typeof applied === "object" && applied.ok === false) {
        const why = typeof applied.reason === "string" && applied.reason ? applied.reason.slice(0, 80) : "failed";
        approvals.markFailed(r.ticket.id, why);
        audit("command_apply_failed", { deviceId, ticketId: r.ticket.id, decision: approve ? "approve" : "deny", reason: why });
        sendJsonRes(res, 502, { ok: false, reason: "apply_failed", detail: why, id: r.ticket.id, status: "failed" });
        return;
      }
      sendJsonRes(res, 200, { ok: true, id: r.ticket.id, status: approvals.get(r.ticket.id)?.status || r.ticket.status });
      return;
    }

    if (action === "answer" || action === "stop") {
      if (needApprove()) return;
      const fn = action === "answer" ? onAnswer : onStop;
      if (typeof fn !== "function") { sendJsonRes(res, 501, { ok: false, reason: "not_available" }); return; }
      const args = { id, deviceId };
      if (action === "answer") {
        if (typeof body.answer !== "string" || !body.answer.trim() || body.answer.length > 4000) { sendJsonRes(res, 400, { ok: false, reason: "invalid_answer" }); return; }
        args.answer = body.answer;
      }
      let out;
      try { out = await fn(args); } catch { out = { ok: false, reason: "failed" }; }
      const ok = out === true || (out && typeof out === "object" && out.ok !== false);
      audit(action === "answer" ? "choice_answer" : "bee_stop", { deviceId, targetId: id, ok });
      sendJsonRes(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, reason: typeof out?.reason === "string" ? out.reason.slice(0, 80) : "failed" });
      return;
    }

    sendJsonRes(res, 404, { error: "not found" });
  }

  function status() {
    if (!server || !bound) return { enabled: false, host: null, port: null, url: null, lanUrls: [] };
    const lanUrls = lanList().map((a) => `http://${hostPort(a, bound.port)}/`);
    const localHost = bound.host === "0.0.0.0" ? "127.0.0.1" : bound.host;
    return { enabled: true, host: bound.host, port: bound.port, lan: bound.lan, url: `http://${hostPort(localHost, bound.port)}/`, lanUrls };
  }

  async function start({ host: h, port: pt, lan = false } = {}) {
    if (server) return status();
    if (starting) return starting;
    const bindHost = typeof h === "string" && h ? h : lan === true ? "0.0.0.0" : host;
    if (!net.isIP(bindHost)) throw new Error("host must be an IP address literal");
    const bindPort = pt === undefined || pt === null ? port : Number(pt);
    if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) throw new Error("port must be an integer 0-65535");
    starting = (async () => {
      const srv = http.createServer((req, res) => {
        handle(req, res).catch(() => sendJsonRes(res, 500, { ok: false, reason: "internal_error" }));
      });
      srv.keepAliveTimeout = 5000;
      srv.headersTimeout = 10_000;
      srv.requestTimeout = 15_000;
      srv.maxHeadersCount = 64;
      srv.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
      srv.on("clientError", (_e, s) => { try { s.destroy(); } catch { /* ignore */ } });
      await new Promise((resolve, reject) => {
        const onErr = (e) => reject(e);
        srv.once("error", onErr);
        srv.listen(bindPort, bindHost, () => { srv.off("error", onErr); resolve(); });
      });
      server = srv;
      bound = { host: bindHost, port: srv.address().port, lan: bindHost === "0.0.0.0" || lan === true };
      audit("listener_started", { host: bindHost, port: bound.port, lan: bound.lan });
      return status();
    })();
    try { return await starting; } finally { starting = null; }
  }

  async function stop() {
    if (starting) { try { await starting; } catch { /* failed start leaves nothing to stop */ } }
    const srv = server;
    server = null;
    bound = null;
    try { pairing.cancel?.(); } catch { /* ignore */ }
    try { devices.flush?.(); } catch { /* best effort (R2-M3): coalesced lastSeenAt bumps */ }
    if (!srv) return;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
    });
    audit("listener_stopped", {});
  }

  return {
    start,
    stop,
    status,
    isListening: () => !!server,
    pairing,
    devices,
    approvals,
    get server() { return server; },
  };
}
