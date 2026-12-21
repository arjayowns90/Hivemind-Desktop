# Hivemind Desktop v2.0 — Remote Companion Gateway Security Spec

Status: **Phase 6 entry gate.** No remote feature may be enabled or shipped
unless it follows every rule below. Reference implementation:
`server/remote_gateway.mjs`. Guard tests: `tests/v200_phase6_remote_gw.test.mjs`.

## 1. Defaults and network exposure

1. **Off by default.** A fresh install has no remote listener, no pairing PIN,
   and no device tokens. Enabling it is an explicit user action in Settings.
2. **The main backend (`server/index.mjs`) stays bound to `127.0.0.1` forever.**
   Remote access never widens the main backend's bind address and never proxies
   arbitrary paths to it.
3. **Separate gateway listener.** The remote gateway is its own `node:http`
   listener (`createRemoteGatewayServer` in `server/remote_gateway.mjs`, zero
   third-party dependencies). Creating it does **not** listen; it binds only when
   the user clicks **Start Remote Listener** in Options (`POST /api/v2/remote/start`
   on the token-protected local backend). It binds **`127.0.0.1` by default**.
   Binding `0.0.0.0` happens only when the user ticks **Allow LAN access (phone on
   same Wi-Fi)** (`{ lan: true }`) — an explicit, labelled opt-in. The bind host
   must be an IP literal (never a hostname). When bound to `0.0.0.0`, the UI shows
   the real LAN URL(s) from `detectLanAddresses()` (non-internal, non-link-local
   IPv4 addresses only — never interface names, hostnames, or usernames).
4. Disabling remote access (**Stop Remote Listener**, `POST /api/v2/remote/stop`,
   or app shutdown via `v2.close()`) closes the listener with
   `server.close()` + `server.closeAllConnections()` (every socket destroyed, no
   hanging handles) and invalidates any pending PIN.

### Live listener (v2.0.0 Beta.2-1)

The companion port serves **only**:

| Method | Path | Response |
| --- | --- | --- |
| GET | `/`, `/remote/companion` | `web/remote_companion.html` — `text/html; charset=utf-8`, `Content-Security-Policy` identical to the page's `<meta>` CSP, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer` |
| GET | `/remote_companion.js`, `/remote/remote_companion.js` | `web/remote_companion.js` — `text/javascript; charset=utf-8`, `nosniff`, `no-store` |
| * | the 9 allowlisted `/remote/*` routes (section 2) | JSON |

**Every other path** — including `/api/*`, `/api/v2/previews/start`, `/../`, and
encoded traversal — returns `404 { error: "not found" }`. The listener never
proxies anything to the main local backend, so the companion port has zero
access to `/api/*`, the vault, settings, previews, or the shell. Every response
carries an explicit `Content-Length`. Requests are capped at **16 KB** of body
(`413` beyond that), with header/request timeouts against slow clients.

Local management routes (main backend, `127.0.0.1`, access-token wall):

| Route | Purpose |
| --- | --- |
| `GET /api/v2/remote/status` | `{ enabled, host, port, url, lanUrls, pairedCount, pendingApprovals, activePinExpiresAt }` — never a token or PIN |
| `POST /api/v2/remote/start` | `{ lan = false, port = 0 }` → starts the listener (idempotent) |
| `POST /api/v2/remote/stop` | closes the listener, cancels the PIN |
| `POST /api/v2/remote/pin` | `{ ok, pin, expiresAt }` — only while listening; the PIN appears **only** in this response (never on disk, in `/status`, or in logs) |
| `GET /api/v2/remote/devices` | `[{ id, label, createdAt, permissions, revoked }]` — never the token or its hash |
| `POST /api/v2/remote/revoke` | `{ deviceId }` → revoked immediately (next request is `401`) |
| `GET /api/v2/remote/approvals` | live tickets (refreshed from pending permission cards first) — same shape as `/remote/approvals` |
| `POST /api/v2/remote/approvals/:id/decide` | `{ decision: "approve" \| "deny" }` → desktop Approve / Deny of a live ticket; resolves the same permission card |
| `GET /api/v2/remote/web-push/config` | Web Push view: `{ enabled, hasKeys, vapidPublicKey, subscriptionCount, delivering, mode, requirements, status }` — never the private key or subscription endpoints / keys |
| `POST /api/v2/remote/web-push/config` | `{ enabled?, regenerateKeys?, clearSubscriptions? }` → opt-in toggle and local VAPID key (re)generation (section 6) |

## 2. Deny-by-default route allowlist

Every request is rejected (`404`, audited as `denied`) unless its method and
path exactly match one of these **9** entries (`REMOTE_ROUTE_ALLOWLIST`):

| Method | Path | Auth | Extra rules |
| --- | --- | --- | --- |
| POST | `/remote/pair` | **None** (pre-pairing) — the 6-digit PIN is the credential | PIN rules + rate limit (section 3); `Sec-Fetch-Site` absent or `same-origin` else `403`; Host/Origin checks (section 4). `200 { ok: true, token, deviceId }` on a valid PIN; `401 { ok: false, reason }` (`bad_pin` / `expired` / `no_active_pin`); `429 { ok: false, reason: "locked_out", retryAfterMs }`. |
| GET  | `/remote/status` | Device Bearer token | metadata-only status (busy flag, summary, pending question cards `{ id, question ≤ 200 chars, options ≤ 8 }`, Web Push `{ enabled, delivering, mode }`, and since v2.4 Wave C2 a non-secret `quotas` snapshot `{ machineId, label, updatedAt, providers: { id: { weeklyPct, fiveHourPct, activeBees } } }` for multi-machine usage pooling — percentages and counts only) |
| GET  | `/remote/bees` | Device Bearer token | active bees: name / state / short task only |
| GET  | `/remote/diffs` | Device Bearer token | git stats only for the active project: `[{ path, added, removed, binary, untracked }]` (≤ 200 entries) — never file contents, patches, or absolute paths |
| GET  | `/remote/approvals` | Device Bearer token with `approve` scope | `401` without a valid token, `403` without the scope. Returns `{ ok: true, approvals: [{ id, command, args, cwd, binding, expiresAt }] }` for pending, unexpired tickets only — no tokens, PINs, token hashes, device records, or other secrets. |
| POST | `/remote/approve/:id` | Device Bearer token with `approve` scope | body `{ binding }` (64 hex) **required**; exact binding rules (section 5); `409 binding_mismatch` / `409 already_decided` / `410 expired` |
| POST | `/remote/deny/:id` | Device Bearer token with `approve` scope | denial never runs anything; a supplied `binding` must still match |
| POST | `/remote/answer/:id` | Device Bearer token with `approve` scope | body `{ answer }` (≤ 4000 chars); answers the pending question card `:id` (an exact option label selects it, anything else is sent as free text) |
| POST | `/remote/stop/:id` | Device Bearer token with `approve` scope | stops a working, non-queen bee `:id` (same path as the desktop Stop button) |

Every authenticated route also enforces the `Host` / `Origin` / `Sec-Fetch-Site`
rules (section 4) and the 16 KB body cap, and writes a non-secret audit entry
(method, path, device id, client IP).

Reference handlers: `handleRemotePair` and `handleRemoteApprovals` in
`server/remote_gateway.mjs`. `POST /remote/pair` is the **only** route that
accepts a request without a device token.

The companion page is served by the live listener itself (see "Live listener"
above), so a phone never needs the desktop access token. It is additionally
served read-only by the **local** backend at `GET /api/v2/remote/companion`
and `GET /api/v2/remote/remote_companion.js` (alias `/api/v2/remote/companion.js`)
behind the normal access-token wall, with `X-Content-Type-Options: nosniff` and
(for the HTML) a `Content-Security-Policy` header identical to the page's
`<meta>` CSP. These are not gateway routes and do not widen the allowlist.

Path matching strips the query string, collapses repeated `/`, removes one
trailing `/`, and **rejects** any path containing `..`, `%2e`, `%2f`, `%5c`,
`\`, NUL, or other encoded traversal. `:id` matches `[A-Za-z0-9_-]{1,128}` only.

### Explicitly denied remotely (no route, no flag, no exceptions)

- Password vault (any read, unlock, or write).
- Raw `state.json` / `hivemind.db` access.
- Backup export / restore.
- Plugin install / uninstall.
- Settings mutation.
- Raw filesystem read / write.
- **Raw interactive terminal / shell** — deferred to `v2.1`, which needs its own
  spec. `v2.0` only offers approve-only command tickets (section 5).

## 3. Pairing and credentials

- **Pairing PIN:** 6 digits from `crypto.randomInt(0, 1_000_000)`, zero-padded,
  shown only on the desktop. One active PIN at a time. Expires after **5 min**.
  **Single-use:** burned on the first successful verify.
- **Rate limit:** at most **5 failed attempts per client IP per 10 min**; the next
  attempt returns `locked_out` with `retryAfterMs` until the lockout ends. A global
  failure ceiling across all IPs burns the active PIN so IP rotation cannot
  brute-force it.
- PIN comparison uses `crypto.timingSafeEqual`.
- **Device token:** a successful pairing issues a random **32-byte** token
  (base64url). The gateway stores **only its SHA-256 hash** in
  `remote_devices.json` (atomic temp-file + rename). Plaintext tokens are
  returned once to the device and never written to disk or logs.
- Tokens are **per device**, carry scopes (`read`, `approve`), and are
  **individually revocable** (plus "revoke all"). Revocation takes effect on the
  next request. Hash comparison is constant-time (`timingSafeEqual`).
- Tokens travel only in the `Authorization: Bearer` header, never in URLs.

## 4. DNS rebinding and CSRF

- **`Host` allowlist:** the request `Host` must exactly match (case-insensitive)
  one of the configured `host:port` values for the chosen interface. Missing,
  foreign, or wildcard (`*`) hosts are rejected.
- **`Origin` allowlist:** when present, `Origin` must exactly match a configured
  origin (`http(s)://host[:port]`). `null`, malformed, wildcard, or foreign
  origins are rejected. Mutating routes (`POST`) **require** an allowed `Origin`.
- **`Sec-Fetch-Site`:** on every `/remote/*` route, reject unless it is absent
  (non-browser client) or `same-origin`.
- The live listener derives its `Host` / `Origin` allowlist from its own bound
  port: `127.0.0.1:<port>`, `localhost:<port>`, plus each detected LAN IPv4
  `<addr>:<port>` in LAN mode. A `POST` carrying `Sec-Fetch-Site` (a browser) but
  no `Origin` is rejected; non-browser clients send neither.
- No CORS `Access-Control-Allow-Origin: *`, ever.

## 5. Approve-only terminal commands (v2.0)

A command request is a ticket:
`{ id, command, args, cwd, binding, expiresAt, singleUse: true }`
where `binding = SHA-256(canonical JSON of { command, args, cwd })`
(the `sha256` field of the council's transaction-authorization shape).

- Approval follows OWASP transaction-authorization: the remote approver submits
  the **binding** it was shown. Any change to `command`, `args`, or `cwd` changes
  the binding, so approving ticket A can **never** authorize a different command.
- `decide` works once (`already_decided` afterwards) and fails after
  `expiresAt` (`expired`) or on `binding_mismatch`.
- The executor must `consume` the ticket with the exact `{ command, args, cwd }`
  it is about to run; the ticket moves to `consumed` and cannot be replayed.
- Default ticket TTL: 5 min. Requires the `approve` scope.

### Permission cards mirror as tickets (v2.4)

Every pending desktop permission card is registered as a ticket with
`command: "hivemind-permission"`, `args: [kind, label, "thread:<id>", "card:<messageId>"]`
and `cwd` = the project **name** (or `chat`) — never a local path. Approving or
denying it from a paired phone (or with the desktop Approve / Deny buttons on
the Remote card) first `consume`s the ticket with its exact bound spec and only
then resolves **that same card** (`once` / `deny`). Resolving the card on the
desktop retires its ticket, so a decision can never be applied twice.

## 6. Web Push (opt-in, honest)

Web Push is **not** offline. It requires HTTPS (a trusted certificate), a
service worker, VAPID keys, and **outbound calls to browser-vendor push
services** (Apple, Google, Mozilla). It is opt-in only, off by default, and the
UI must say so. Plain LAN mode stays **100% offline** and uses polling.

v2.4 implementation: the Options → Remote card has an **Opt-in Web Push**
section, unchecked by default. Turning it on generates a P-256 VAPID key pair
locally (`crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })`),
stored in `remote_web_push.json` with file mode `0o600`; the private key and any
subscription endpoints are never returned by any route. Because the companion
is served over plain-HTTP LAN, browsers refuse push subscriptions there, so the
status honestly reports `delivering: false` and the phone keeps polling every
5 seconds; the companion never registers a service worker or calls an outside
URL.

## 7. Audit log

Append-only JSONL (`remote_audit.jsonl`), one `{ at, event, ... }` object per
line, recording: pairing attempts (success/failure/lockout), device token
issue/revocation, allowed and denied requests (method, path, device id, IP),
and command approval decisions/consumption. The logger strips any key named
`pin`, `token`, `password`, `secret`, `authorization` (any case, any depth).
PINs and tokens are **never** logged.
