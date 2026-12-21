// Hivemind Desktop v2.0.0 Phase 2 — Pillar #5: Ad & Tracker Blocking Engine.
// Pure, dependency-free rule engine shared by all three webview engines (see docs/V2_ADBLOCK_SPIKE.md).
// - Domain matching is a Set lookup per host label suffix: O(labels), no regex on request URLs (zero ReDoS).
// - Loopback hosts are ALWAYS exempt so the app's own backend/UI can never be blocked.
// - Exports compile to WebKit Content Rule Lists (macOS/Linux) and SCOPED WebView2 filter patterns (Windows).
// - v2.3 (GPU-12): Windows gets at most ADBLOCK_MAX_SCOPED_PATTERNS scoped `https://<host>/*` + `https://*.<host>/*`
//   filters; domains past that cap travel as CDP `Network.setBlockedURLs` patterns (`toCdpBlockedUrls`), and cosmetic
//   `##selector` rules hide ad containers with one strictly validated `<style id="hmd-adblock-cosmetic">`.

/** WebView2 scoped-filter cap (docs/DESIGN_RULES.md GPU-12); mirrors `ADBLOCK_MAX_SCOPED_PATTERNS` in native_browser.rs. */
export const ADBLOCK_MAX_SCOPED_PATTERNS = 250;
/** Largest user filter list (domain rules) that is accepted. */
export const ADBLOCK_MAX_RULES = 5000;
/** Largest number of cosmetic selectors that is accepted. */
export const ADBLOCK_MAX_COSMETIC = 1000;
const MAX_SELECTOR_LENGTH = 200;
const MAX_CUSTOM_TEXT = 512 * 1024;

const freezeList = (list) => Object.freeze([...list]);

// Strictly pure ad/tracker hosts — no dev/error-reporting services (e.g. sentry.io) so developer sites never break.
export const BUILTIN_TRACKER_DOMAINS = freezeList([
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "googletagservices.com",
  "adservice.google.com",
  "pagead2.googlesyndication.com",
  "connect.facebook.net",
  "analytics.tiktok.com",
  "ads-twitter.com",
  "amazon-adsystem.com",
  "adnxs.com",
  "criteo.com",
  "criteo.net",
  "taboola.com",
  "outbrain.com",
  "scorecardresearch.com",
  "quantserve.com",
  "rubiconproject.com",
  "pubmatic.com",
  "openx.net",
  "casalemedia.com",
  "hotjar.com",
  "mixpanel.com",
  "segment.io",
  "amplitude.com",
  "bat.bing.com",
  "clarity.ms",
  "ads.yahoo.com",
  "moatads.com",
  "adsrvr.org",
]);

// Conservative built-in ad-container selectors: only classes / ids that ad networks themselves inject, never generic
// words like ".ad" that real page content uses.
export const BUILTIN_COSMETIC_SELECTORS = freezeList([
  "ins.adsbygoogle",
  ".adsbygoogle",
  "[id^=\"google_ads_iframe\"]",
  "[id^=\"div-gpt-ad\"]",
  "[data-google-query-id]",
  "iframe[src*=\"doubleclick.net\"]",
  "iframe[src*=\"googlesyndication.com\"]",
  "iframe[src*=\"amazon-adsystem.com\"]",
  ".trc_rbox_container",
  "[id^=\"taboola-\"]",
  ".OUTBRAIN",
  "[data-widget-id^=\"AR_\"]",
  "[id^=\"criteo-\"]",
  ".adthrive-ad",
  "[id^=\"ezoic-pub-ad\"]",
]);

export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const HOSTNAME_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/;
const MAX_HOST_LENGTH = 253;

function normalizeHost(value) {
  let host = String(value ?? "").trim().toLowerCase();
  if (!host) return "";
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

export function isLoopbackHost(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  if (LOOPBACK_HOSTS.has(h)) return true;
  if (h.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

export function isValidRuleHost(host) {
  const h = normalizeHost(host);
  if (!h || h.length > MAX_HOST_LENGTH) return false;
  if (!HOSTNAME_RE.test(h)) return false;
  if (h.startsWith(".") || h.startsWith("-") || h.includes("..")) return false;
  if (h.split(".").some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) return false;
  if (isLoopbackHost(h)) return false;
  return true;
}

function cleanRuleLine(raw) {
  let line = String(raw ?? "").trim();
  if (!line || line.startsWith("!") || line.startsWith("#")) return "";
  if (line.startsWith("@@")) return ""; // exception rules are not supported as block rules
  const dollar = line.indexOf("$");
  if (dollar >= 0) line = line.slice(0, dollar);
  if (line.startsWith("||")) line = line.slice(2);
  line = line.replace(/\^+$/, "").replace(/\/+$/, "");
  return normalizeHost(line);
}

export function parseDomainList(text, { maxRules = 5000 } = {}) {
  const cap = Math.max(0, Math.floor(Number(maxRules) || 0));
  const out = [];
  const seen = new Set();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    if (out.length >= cap) break;
    const host = cleanRuleLine(raw);
    if (!host || seen.has(host) || !isValidRuleHost(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

// Characters a plain CSS selector may use. Anything else (braces, semicolons, backslashes, `@`, `<`, comments, newlines)
// could escape the generated `{ display: none !important }` rule, so it is rejected outright.
const SELECTOR_CHARS_RE = /^[A-Za-z0-9\s#.\-_[\]="'^$*~|:(),>+]+$/;
const SELECTOR_FUNCS = new Set([":not(", ":is(", ":where(", ":has(", ":nth-child(", ":nth-of-type(", ":nth-last-child(", ":nth-last-of-type("]);

/** True for a plain CSS selector that is safe to drop into `<selector> { display: none !important; }`. */
export function isSafeCosmeticSelector(raw) {
  const sel = String(raw ?? "").trim();
  if (!sel || sel.length > MAX_SELECTOR_LENGTH) return false;
  if (!SELECTOR_CHARS_RE.test(sel)) return false;
  const lower = sel.toLowerCase();
  if (/url\s*\(|expression\s*\(|image\s*\(|@import|javascript:|\/\*|\*\//.test(lower)) return false;
  // every "(" must open an allowed pseudo-class function, and brackets / parentheses / quotes must balance
  for (let i = sel.indexOf("("); i >= 0; i = sel.indexOf("(", i + 1)) {
    const head = /:[a-z-]+\($/i.exec(sel.slice(Math.max(0, i - 20), i + 1));
    if (!head || !SELECTOR_FUNCS.has(head[0].toLowerCase())) return false;
  }
  let paren = 0; let bracket = 0; let quote = "";
  for (const ch of sel) {
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === "\"" || ch === "'") { quote = ch; continue; }
    if (ch === "(") paren += 1; else if (ch === ")") paren -= 1;
    else if (ch === "[") bracket += 1; else if (ch === "]") bracket -= 1;
    if (paren < 0 || bracket < 0) return false;
  }
  if (quote || paren !== 0 || bracket !== 0) return false;
  // Every comma-separated part must carry a class / id / attribute outside :not(): a bare `*`, `body`, `html`, `div`
  // or `script` rule would hide whole pages, not ad slots.
  return sel.split(",").every((part) => /[.#[]/.test(part.replace(/:not\((?:[^()]|\([^()]*\))*\)/gi, "")));
}

function sanitizeSelectors(list, cap = ADBLOCK_MAX_COSMETIC) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (out.length >= cap) break;
    const sel = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!sel || seen.has(sel) || !isSafeCosmeticSelector(sel)) continue;
    seen.add(sel);
    out.push(sel);
  }
  return out;
}

/**
 * Parse an EasyList / AdGuard style list into `{ domains, cosmetic, skipped }`: `||host^` / plain host lines become
 * domain rules, generic `##selector` lines become cosmetic rules (strictly validated). Site-specific cosmetic rules,
 * exceptions (`@@`, `#@#`), scriptlets (`#$#`, `##+js`) and extended selectors (`#?#`) are skipped, never guessed at.
 */
export function parseFilterList(text, { maxRules = ADBLOCK_MAX_RULES, maxCosmetic = ADBLOCK_MAX_COSMETIC } = {}) {
  const domainCap = Math.max(0, Math.floor(Number(maxRules) || 0));
  const cosmeticCap = Math.max(0, Math.floor(Number(maxCosmetic) || 0));
  const domains = []; const cosmetic = [];
  const seenD = new Set(); const seenC = new Set();
  let skipped = 0;
  for (const raw of String(text ?? "").slice(0, MAX_CUSTOM_TEXT).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("!") || line.startsWith("[")) continue;
    const hashAt = line.indexOf("#");
    if (hashAt >= 0 && /#[@?$%]#|##\+js|##\^/.test(line)) { skipped += 1; continue; }
    if (line.startsWith("##")) {
      const sel = line.slice(2).trim().replace(/\s+/g, " ");
      if (cosmetic.length < cosmeticCap && !seenC.has(sel) && isSafeCosmeticSelector(sel)) { seenC.add(sel); cosmetic.push(sel); } else skipped += 1;
      continue;
    }
    if (hashAt > 0 && line.includes("##")) { skipped += 1; continue; } // site-specific cosmetic rule
    if (line.startsWith("#")) continue; // hosts-file comment
    const host = cleanRuleLine(line.replace(/^(?:0\.0\.0\.0|127\.0\.0\.1)\s+/, ""));
    if (!host || seenD.has(host) || !isValidRuleHost(host) || domains.length >= domainCap) { if (host && !seenD.has(host)) skipped += 1; continue; }
    seenD.add(host);
    domains.push(host);
  }
  return { domains, cosmetic, skipped };
}

function sanitizeDomains(domains) {
  const out = [];
  const seen = new Set();
  for (const d of Array.isArray(domains) ? domains : []) {
    const host = normalizeHost(d);
    if (!host || seen.has(host) || !isValidRuleHost(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

// Returns the matched entry when `host` equals an entry or is a subdomain of one.
function matchSuffix(host, set) {
  if (!host || set.size === 0) return null;
  let candidate = host;
  for (;;) {
    if (set.has(candidate)) return candidate;
    const dot = candidate.indexOf(".");
    if (dot < 0) return null;
    candidate = candidate.slice(dot + 1);
  }
}

function hostFromUrl(value) {
  try {
    const u = new URL(String(value ?? ""));
    return { protocol: u.protocol, host: normalizeHost(u.hostname) };
  } catch {
    return null;
  }
}

export function createAdblockEngine({ enabled = true, domains = BUILTIN_TRACKER_DOMAINS, allowlist = [], customRules = "", cosmeticEnabled = true } = {}) {
  let isEnabled = Boolean(enabled);
  let blocked = new Set(sanitizeDomains(domains));
  let allowed = new Set(sanitizeDomains(allowlist));
  let blockedCount = 0;
  let cosmeticOn = cosmeticEnabled !== false;
  let customText = "";
  let custom = { domains: [], cosmetic: [], skipped: 0 };
  let effective = new Set(blocked);
  const rebuild = () => { effective = new Set([...blocked, ...custom.domains]); };
  const setCustom = (text) => {
    customText = String(text ?? "").slice(0, MAX_CUSTOM_TEXT);
    custom = parseFilterList(customText);
    rebuild();
  };
  setCustom(customRules);

  function shouldBlock(requestUrl, { pageUrl = "", resourceType = "other" } = {}) {
    if (!isEnabled) return { block: false, reason: "disabled" };
    if (String(resourceType).toLowerCase() === "document") return { block: false, reason: "document" };
    const target = hostFromUrl(requestUrl);
    if (!target || !target.host) return { block: false, reason: "invalid-url" };
    if (target.protocol !== "http:" && target.protocol !== "https:") return { block: false, reason: "non-http" };
    if (isLoopbackHost(target.host)) return { block: false, reason: "loopback" };
    if (pageUrl) {
      const page = hostFromUrl(pageUrl);
      if (page && page.host && matchSuffix(page.host, allowed)) return { block: false, reason: "site-allowed" };
    }
    const rule = matchSuffix(target.host, effective);
    if (rule) {
      blockedCount += 1;
      return { block: true, rule };
    }
    return { block: false, reason: "allowed" };
  }

  function setEnabled(value) {
    isEnabled = Boolean(value);
    return isEnabled;
  }

  function allowSite(host) {
    const h = normalizeHost(host);
    if (!isValidRuleHost(h)) return false;
    allowed.add(h);
    return true;
  }

  function unallowSite(host) {
    return allowed.delete(normalizeHost(host));
  }

  function isSiteAllowed(host) {
    return Boolean(matchSuffix(normalizeHost(host), allowed));
  }

  function stats() {
    return { enabled: isEnabled, blockedCount, ruleCount: effective.size, allowlistCount: allowed.size };
  }

  /** The cosmetic selectors in force (built-in starter set + the user's `##selector` rules). */
  function cosmeticSelectors() {
    return cosmeticOn ? sanitizeSelectors([...BUILTIN_COSMETIC_SELECTORS, ...custom.cosmetic]) : [];
  }

  /** stats() plus what each enforcement layer covers (for the Options card). */
  function details() {
    const all = [...effective];
    const scoped = toScopedWebView2Patterns(all);
    return {
      ...stats(),
      cosmeticEnabled: cosmeticOn,
      cosmeticCount: cosmeticSelectors().length,
      customDomainCount: custom.domains.length,
      customCosmeticCount: custom.cosmetic.length,
      customSkipped: custom.skipped,
      scopedDomainCount: scoped.length / 2,
      overflowDomainCount: Math.max(0, all.length - scoped.length / 2),
      allowlist: [...allowed],
    };
  }

  /**
   * The payload the host pushes to the native Browser (`browser_native_configure({ adblock })`). Rust re-validates
   * every field and builds its own filter patterns; `largeListUrls` only carries the domains past the scoped cap.
   */
  function nativeConfig({ webkit = false } = {}) {
    const all = [...effective];
    const scopedCount = toScopedWebView2Patterns(all).length / 2;
    const cfg = {
      enabled: isEnabled,
      cosmeticEnabled: cosmeticOn,
      domains: all,
      allowlist: [...allowed],
      cosmeticSelectors: cosmeticSelectors(),
      largeListUrls: toCdpBlockedUrls(all.slice(scopedCount)),
    };
    // macOS / Linux: the compiled WebKit content-rule list (WKContentRuleListStore / WebKitUserContentFilterStore)
    if (webkit) cfg.webkitRules = isEnabled ? toWebKitContentRuleList(all, { allowlist: cfg.allowlist, cosmeticSelectors: cfg.cosmeticSelectors }) : [];
    return cfg;
  }

  function setCosmeticEnabled(value) {
    cosmeticOn = Boolean(value);
    return cosmeticOn;
  }

  function setCustomRules(text) {
    setCustom(text);
    return { domains: custom.domains.length, cosmetic: custom.cosmetic.length, skipped: custom.skipped };
  }

  /** Fold in requests the native engine blocked since the last sync (monotonic, never negative). */
  function addBlocked(n) {
    const add = Math.floor(Number(n));
    if (Number.isFinite(add) && add > 0) blockedCount += Math.min(add, 1e9);
    return blockedCount;
  }

  function toJSON() {
    return { enabled: isEnabled, domains: [...blocked], allowlist: [...allowed], blockedCount, cosmeticEnabled: cosmeticOn, customRules: customText };
  }

  function load(raw) {
    let data = raw;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return false;
      }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    if (typeof data.enabled === "boolean") isEnabled = data.enabled;
    if (Array.isArray(data.domains)) blocked = new Set(sanitizeDomains(data.domains));
    if (Array.isArray(data.allowlist)) allowed = new Set(sanitizeDomains(data.allowlist));
    const count = Number(data.blockedCount);
    if (Number.isFinite(count) && count >= 0) blockedCount = Math.floor(count);
    if (typeof data.cosmeticEnabled === "boolean") cosmeticOn = data.cosmeticEnabled;
    if (typeof data.customRules === "string") setCustom(data.customRules);
    else rebuild();
    return true;
  }

  return {
    shouldBlock, setEnabled, allowSite, unallowSite, isSiteAllowed, stats, toJSON, load,
    details, nativeConfig, cosmeticSelectors, setCosmeticEnabled, setCustomRules, addBlocked,
    get customRules() { return customText; },
  };
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Safari / WKContentRuleListStore / WebKitUserContentFilterStore content-blocker JSON.
// Cosmetic rules become `css-display-none` actions (chunked, since WebKit compiles one selector list per rule).
const WEBKIT_SELECTORS_PER_RULE = 40;
export function toWebKitContentRuleList(domains, { allowlist = [], cosmeticSelectors = [] } = {}) {
  const unless = sanitizeDomains(allowlist).map((d) => `*${d}`);
  const rules = sanitizeDomains(domains).map((domain) => {
    const trigger = {
      "url-filter": `^https?://([a-z0-9-]+\\.)*${escapeRegex(domain)}[:/?#]`,
      "load-type": ["third-party"],
    };
    if (unless.length) trigger["unless-domain"] = [...unless];
    return { trigger, action: { type: "block" } };
  });
  const sels = sanitizeSelectors(cosmeticSelectors);
  for (let i = 0; i < sels.length; i += WEBKIT_SELECTORS_PER_RULE) {
    const trigger = { "url-filter": "^https?://" };
    if (unless.length) trigger["unless-domain"] = [...unless];
    rules.push({ trigger, action: { type: "css-display-none", selector: sels.slice(i, i + WEBKIT_SELECTORS_PER_RULE).join(", ") } });
  }
  return rules;
}

/** CDP `Network.setBlockedURLs` patterns for domains past the scoped WebView2 cap (never loopback, never a bare `*`). */
export function toCdpBlockedUrls(domains, { maxDomains = ADBLOCK_MAX_RULES } = {}) {
  const cap = Math.max(0, Math.floor(Number(maxDomains) || 0));
  const out = [];
  for (const domain of sanitizeDomains(domains).slice(0, cap)) out.push(`*://${domain}/*`, `*://*.${domain}/*`);
  return out;
}

/** CSS text for the injected `<style id="hmd-adblock-cosmetic">`: one rule per selector so one bad rule never voids the rest. */
export function cosmeticCss(selectors) {
  return sanitizeSelectors(selectors).map((s) => `${s} { display: none !important; }`).join("\n");
}

// Strictly scoped WebView2 AddWebResourceRequestedFilter URIs — never a global "*" filter, never loopback.
export function toScopedWebView2Patterns(domains, { maxPatterns = ADBLOCK_MAX_SCOPED_PATTERNS } = {}) {
  const cap = Math.max(0, Math.floor(Number(maxPatterns) || 0));
  const out = [];
  for (const domain of sanitizeDomains(domains)) {
    if (out.length + 2 > cap) break;
    out.push(`https://${domain}/*`, `https://*.${domain}/*`);
  }
  return out;
}
