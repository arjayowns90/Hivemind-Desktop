# v2.0.0 Phase 2 — Pillar #5: Ad & Tracker Blocking — Per-Engine Spike

Status: spike / feasibility (pre-Phase-2, requested by the mini council).
Shared rule engine: `server/adblock_rules.mjs` (pure Node, zero dependencies).
Tests: `tests/v200_phase2_adblock.test.mjs`.

## 1. Shared engine (all platforms)

- One built-in, frozen starter list (`BUILTIN_TRACKER_DOMAINS`, ~30 pure ad/tracker hosts). Dev and
  error-reporting services (for example `sentry.io`) are deliberately excluded so developer sites keep working.
- Optional user lists via `parseDomainList()` (`||host^` or plain `host` lines, comments ignored,
  strict hostname validation, deduplicated, capped at 5000 rules).
- Matching is a `Set` lookup on the host and each parent suffix: `O(labels)`, no regex runs on request
  URLs, so there is no ReDoS surface.
- `shouldBlock()` never blocks: top-level `document` navigations, non-`http(s)` URLs, invalid URLs,
  pages on the per-site allowlist (including their subdomains), or loopback targets.
- **Fail-safe:** `localhost`, `127.0.0.1` (and all of `127.0.0.0/8`), `::1` and `[::1]` are **always
  exempt** — they are rejected at parse time, at engine construction, at `shouldBlock()` time, and in every
  exporter. The app's own backend/UI can never be blocked.

## 2. Why a global `*` WebResourceRequested filter is banned (Windows)

`tests/v131_gpu_design_rules.test.mjs` fails the build on `AddWebResourceRequestedFilter(w!("*"), …)`
and on any `HSTRING::from("*")`. A global filter routes **every** subresource (video segments, images,
fonts, XHR, the app's own loopback UI) through a synchronous cross-process callback on the UI thread.
In practice that stalls media playback, freezes scrolling under load, and delays every request on every
tab. The ad blocker must never reintroduce it.

## 3. Windows — WebView2

Recommended: **scoped per-domain filters**.

- `toScopedWebView2Patterns(domains, { maxPatterns = 250 })` emits only `https://<domain>/*` and
  `https://*.<domain>/*` pairs, capped (default 250 patterns ≈ 125 domains). It never emits `*`,
  `*://*`, `http://*/*`, or any loopback host.
- Rust registers each pattern with `AddWebResourceRequestedFilter(pattern, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)`.
  Only requests to listed tracker hosts ever reach the handler; all other traffic (video, loopback UI)
  never pays the callback cost.
- WebView2 wildcards are loose string globs, so the handler **must** re-check the real request with
  `shouldBlock(url, { pageUrl, resourceType })` before answering with a 403/empty response. That keeps
  the `document` exemption, per-site allowlist and loopback fail-safe authoritative.
- The same `webview_args()` GPU configuration stays identical across all windows and tabs; no new
  surface, window, or browser argument is introduced.

Alternatives evaluated:

| Option | Verdict |
| --- | --- |
| Scoped `AddWebResourceRequestedFilter` (capped) | **Chosen.** Zero cost for non-tracker traffic. |
| CDP `Network.setBlockedURLs` scoped to tracker URL patterns | Viable fallback; no per-request callback, but cannot distinguish main-frame vs. subresource or apply the per-site allowlist, so allowlisted sites need a re-push of the list. |
| Opt-in local filtering proxy | Deferred. Adds a network hop, TLS caveats and a new failure mode; only as an advanced opt-in. |
| Global `*` filter | **Banned** (see §2). |

## 4. macOS — WKWebView

- `toWebKitContentRuleList(domains, { allowlist })` emits Safari content-blocker JSON:
  `trigger: { "url-filter": "^https?://([a-z0-9-]+\\.)*example\\.com[:/?#]", "load-type": ["third-party"], "unless-domain": ["*allowed.site"] }`,
  `action: { type: "block" }`.
- Compile once with `WKContentRuleListStore.compileContentRuleList(forIdentifier:encodedContentRuleList:)`
  and attach via `WKUserContentController.add(_:)`. Matching runs inside WebKit's compiled bytecode —
  **zero per-request JS or IPC overhead**.
- Toggling the engine or the allowlist = recompile (cheap) and swap the list on the content controller.

## 5. Linux — WebKitGTK

- Same JSON schema as macOS. Compile with `webkit_user_content_filter_store_save()` into a
  `WebKitUserContentFilterStore`, then `webkit_user_content_manager_add_filter()`.
- Same zero per-request overhead and same recompile-on-change model.

## 6. Risks and limits (honest)

- v2.3 adds generic cosmetic (element-hiding) `##selector` rules: built-in ad-slot selectors plus the user's
  custom list, injected as one `<style id="hmd-adblock-cosmetic">` per page (WebKit: `css-display-none` rules).
  Selectors are strictly validated and must carry a class / id / attribute, so no rule can hide a whole page.
  Site-specific cosmetics, exceptions (`@@`), scriptlets and path-level rules are still not supported.
- `load-type: third-party` on WebKit means first-party tracker requests are not blocked there; Windows
  uses the engine's own logic, so behaviour can differ slightly per platform.
- The WebView2 pattern cap (`ADBLOCK_MAX_SCOPED_PATTERNS = 250`, i.e. 125 domains) bounds native filtering;
  since v2.3 domains past the cap are pushed per page through CDP `Network.setBlockedURLs` (fire-and-forget,
  never on the UI thread). That layer cannot see the per-site allowlist per request, so allowlisted sites simply
  skip the push. The Options card states this coverage split honestly.
- Some sites break without their ad/analytics scripts; the per-site allowlist is the escape hatch and
  must be one click away in the Browser UI.
