// Hivemind Desktop v2.0.0 Phase 2 — Pillar #5: Ad & Tracker Blocking Engine.
// Pure, dependency-free rule engine shared by all three webview engines (see docs/V2_ADBLOCK_SPIKE.md).
// - Domain matching is a Set lookup per host label suffix: O(labels), no regex on request URLs (zero ReDoS).
// - Loopback hosts are ALWAYS exempt so the app's own backend/UI can never be blocked.
// - Exports compile to WebKit Content Rule Lists (macOS/Linux) and SCOPED WebView2 filter patterns (Windows).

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

export function createAdblockEngine({ enabled = true, domains = BUILTIN_TRACKER_DOMAINS, allowlist = [] } = {}) {
  let isEnabled = Boolean(enabled);
  let blocked = new Set(sanitizeDomains(domains));
  let allowed = new Set(sanitizeDomains(allowlist));
  let blockedCount = 0;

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
    const rule = matchSuffix(target.host, blocked);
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
    return { enabled: isEnabled, blockedCount, ruleCount: blocked.size, allowlistCount: allowed.size };
  }

  function toJSON() {
    return { enabled: isEnabled, domains: [...blocked], allowlist: [...allowed], blockedCount };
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
    return true;
  }

  return { shouldBlock, setEnabled, allowSite, unallowSite, isSiteAllowed, stats, toJSON, load };
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Safari / WKContentRuleListStore / WebKitUserContentFilterStore content-blocker JSON.
export function toWebKitContentRuleList(domains, { allowlist = [] } = {}) {
  const unless = sanitizeDomains(allowlist).map((d) => `*${d}`);
  return sanitizeDomains(domains).map((domain) => {
    const trigger = {
      "url-filter": `^https?://([a-z0-9-]+\\.)*${escapeRegex(domain)}[:/?#]`,
      "load-type": ["third-party"],
    };
    if (unless.length) trigger["unless-domain"] = [...unless];
    return { trigger, action: { type: "block" } };
  });
}

// Strictly scoped WebView2 AddWebResourceRequestedFilter URIs — never a global "*" filter, never loopback.
export function toScopedWebView2Patterns(domains, { maxPatterns = 250 } = {}) {
  const cap = Math.max(0, Math.floor(Number(maxPatterns) || 0));
  const out = [];
  for (const domain of sanitizeDomains(domains)) {
    if (out.length + 2 > cap) break;
    out.push(`https://${domain}/*`, `https://*.${domain}/*`);
  }
  return out;
}
