// v1.2.34 / v1.3.0 Chrome-style address bar rules, multi-search-engine resolution, and Omnibox ranking.
// Shared by the app (native browser view) and server/browser_engine.mjs (the headless browser). Pure: no DOM, no Node.

export const URL_MAX = 8192;
export const DEFAULT_HOMEPAGE = "https://www.google.com";
const httpErr = (msg, status = 400) => Object.assign(new Error(msg), { status });
export const isPrivateBare = (host) => /^(?:localhost|[\w-]+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|\[[0-9a-f:.]+\])$/i.test(host);

export const SEARCH_ENGINES = Object.freeze({
  google: Object.freeze({ id: "google", label: "Google", template: "https://www.google.com/search?q=%s" }),
  duckduckgo: Object.freeze({ id: "duckduckgo", label: "DuckDuckGo", template: "https://duckduckgo.com/?q=%s" }),
  bing: Object.freeze({ id: "bing", label: "Bing", template: "https://www.bing.com/search?q=%s" }),
  brave: Object.freeze({ id: "brave", label: "Brave", template: "https://search.brave.com/search?q=%s" }),
  perplexity: Object.freeze({ id: "perplexity", label: "Perplexity", template: "https://www.perplexity.ai/search?q=%s" }),
});

export function searchUrl(q, { searchEngine = "google", customSearchUrl = "" } = {}) {
  const encoded = encodeURIComponent(String(q || ""));
  if (searchEngine === "custom" && typeof customSearchUrl === "string" && customSearchUrl.includes("%s")) {
    const trimmed = customSearchUrl.trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/%s/g, encoded);
  }
  const tpl = SEARCH_ENGINES[searchEngine]?.template || SEARCH_ENGINES.google.template;
  return tpl.replace("%s", encoded);
}

/** Schemes the address bar refuses outright (never turned into a search, so the user sees why nothing opened). */
const BLOCKED_SCHEMES = new Set(["file", "javascript", "vbscript", "data", "blob", "filesystem", "view-source", "chrome", "chrome-extension", "chrome-untrusted", "devtools", "edge", "brave", "about", "ftp", "ws", "wss", "mailto", "tel", "ms-settings", "shell"]);
// Country codes + the common generic endings. "node.js", "app.mjs" or "notes.txt" are not sites: they are searched.
const TLDS = new Set(`ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ga gd ge gf gg gh gi gl gm gn gp gq gr gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc sd se sg sh si sk sl sm sn so sr ss st su sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw
com org net edu gov mil int info biz name pro mobi aero asia cat coop jobs museum post tel travel arpa
academy agency app art audio auto band bank bar beer best bet bid bike bio black blog blue boutique build builders business buzz cab cafe camera camp capital car cards care careers cars casa cash casino center chat cheap church city claims cleaning click clinic clothing cloud club coach codes coffee college community company computer consulting contact cooking cool courses credit cricket dance data date dating day deals delivery democrat dental design dev diet digital direct directory discount doctor dog domains download earth eco education email energy engineer engineering equipment estate events exchange expert express fail faith family fan fans farm fashion film finance financial fish fit fitness flights florist flowers foo football forum foundation fun fund furniture futbol fyi gallery game games garden gay gift gifts gives glass global gold golf google graphics gratis green gripe group guide guitars guru hair health healthcare help hockey holdings holiday homes horse hospital host hosting hotel house how icu immo ink institute insurance insure international investments jewelry kaufen kim kitchen land lat law lawyer lease legal lgbt life lighting limited limo link live loan loans lol london love ltd luxury maison management market marketing markets mba media meme memorial men menu miami moda moe money monster mortgage mov movie nagoya network new news ngo ninja now nyc observer one onl online ooo organic page paris partners parts party pet pharmacy photo photography photos pics pictures pink pizza place plumbing plus poker press productions promo properties property pub quest racing radio realty recipes red rehab reise rent rentals repair report republican rest restaurant review reviews rip rocks rodeo run sale salon school science security services sexy shiksha shoes shop shopping show singles site ski soccer social software solar solutions space sport store stream studio study style sucks supplies supply support surf surgery sydney systems tattoo tax taxi team tech technology tennis theater tickets tienda tips tires today tokyo tools top tours town toys trade trading training tube university uno vacations vegas ventures vet viajes video villas vin vip vision vodka vote voting voyage wales wang watch webcam website wedding wiki win wine work works world wtf xyz yoga zip zone`.split(/\s+/));
const isIpv4 = (h) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) && h.split(".").every((n) => Number(n) <= 255);
const HOST_LABEL_RE = /^[\p{L}\p{N}_](?:[\p{L}\p{N}_-]{0,61}[\p{L}\p{N}_])?$/u;
const isHostName = (h) => h.length > 0 && h.length <= 253 && h.split(".").every((l) => HOST_LABEL_RE.test(l));
function isDomain(h) {
  const labels = h.replace(/\.$/, "").toLowerCase().split(".");
  const tld = labels[labels.length - 1];
  return labels.length >= 2 && isHostName(labels.join(".")) && (TLDS.has(tld) || /^xn--[a-z0-9-]+$/.test(tld));
}

/**
 * Chrome-style address bar resolution with configurable search engine. Pure; throws 400 on empty text or a blocked
 * scheme. Returns { url, kind: "url" | "local" | "domain" | "search" | "ctrl-enter", retryWithWww, fallbackSearchUrl }.
 */
export function resolveAddressInput(raw, { ctrlEnter = false, searchEngine = "google", customSearchUrl = "" } = {}) {
  if (typeof raw !== "string") throw httpErr("url must be text");
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s) throw httpErr("enter a web address or something to search for");
  if (s.length > URL_MAX) throw httpErr(`URL is too long (max ${URL_MAX} characters)`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw httpErr("URL must not contain control characters");
  const search = (q) => searchUrl(q, { searchEngine, customSearchUrl });
  const as = (url, kind, extra = {}) => ({ url, kind, retryWithWww: false, fallbackSearchUrl: null, ...extra });
  const scheme = /^([a-z][a-z0-9+.-]*):(?!\d)/i.exec(s)?.[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return as(s.replace(/ /g, "%20"), "url");
  if (/^about:blank$/i.test(s)) return as("about:blank", "url");
  if (scheme && (BLOCKED_SCHEMES.has(scheme) || s.toLowerCase().startsWith(`${scheme}://`))) throw httpErr(`only http:// and https:// pages can be opened in the built-in browser (not ${scheme}:)`);
  if (s.includes(" ")) return as(search(s), "search");
  if (ctrlEnter === true && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(s) && !/^localhost$/i.test(s)) { const site = `www.${s.toLowerCase()}.com`; return as(`https://${site}/`, "ctrl-enter"); }
  const bare = s.replace(/^\/\//, "");
  const m = /^(\[[0-9a-f:.]+\]|[^/?#:@[\]]+)(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(bare);
  if (!m || (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65535))) return as(search(s), "search");
  const host = m[1]; const port = m[2];
  if (isPrivateBare(host) || isIpv4(host) || (port && port !== "443" && isHostName(host))) return as(`http://${bare}`, "local");
  if (port && isHostName(host)) return as(`https://${bare}`, "url");
  if (/\.(?:local|lan|internal|test|home\.arpa)$/i.test(host) && isHostName(host)) return as(`http://${bare}`, "local");
  if (isDomain(host)) return as(`https://${bare}`, "domain", { retryWithWww: !/^www\./i.test(host), fallbackSearchUrl: search(s) });
  return as(search(s), "search");
}

/**
 * Pure Omnibox autocomplete ranking across Open Tabs ("Switch to tab"), Bookmarks, and History.
 * Deduplicates by normalized URL and excludes private tabs from suggestions.
 */
export function rankOmniboxSuggestions(rawQuery, { tabs = [], bookmarks = [], history = [], activeTabId = null, limit = 8 } = {}) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const scoreField = (text, weight) => {
    const s = String(text || "").toLowerCase();
    if (!s) return 0;
    if (s === q) return weight * 4;
    if (s.startsWith(q)) return weight * 3;
    if (tokens.every((t) => s.includes(t))) return weight * (s.includes(q) ? 2 : 1.2);
    return 0;
  };
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
  const normKey = (u) => String(u || "").replace(/\/+$/, "").toLowerCase();

  const best = new Map();
  const consider = (cand, baseScore) => {
    if (baseScore <= 0 || !cand.url) return;
    const key = normKey(cand.url);
    const prev = best.get(key);
    if (!prev || baseScore > prev.score) best.set(key, { ...cand, score: baseScore });
  };

  for (const t of tabs) {
    if (!t?.url || t.private || t.id === activeTabId) continue;
    const sc = Math.max(scoreField(hostOf(t.url), 40), scoreField(t.url, 32), scoreField(t.title, 34));
    if (sc > 0) consider({ kind: "tab", tabId: t.id, url: t.url, title: t.title || hostOf(t.url) || t.url, favicon: t.favicon || "" }, sc + 50);
  }
  for (const b of bookmarks) {
    if (!b?.url) continue;
    const sc = Math.max(scoreField(hostOf(b.url), 36), scoreField(b.title, 34), scoreField(b.url, 28), scoreField(b.folder, 12));
    if (sc > 0) consider({ kind: "bookmark", id: b.id, url: b.url, title: b.title || hostOf(b.url) || b.url, folder: b.folder || "", favicon: b.favicon || "" }, sc + 30);
  }
  for (const h of history) {
    if (!h?.url) continue;
    const sc = Math.max(scoreField(hostOf(h.url), 30), scoreField(h.title, 26), scoreField(h.url, 24));
    if (sc > 0) {
      const freqBonus = Math.min(18, Math.log2(1 + (Number(h.visitCount) || 1)) * 5);
      consider({ kind: "history", id: h.id, url: h.url, title: h.title || hostOf(h.url) || h.url, favicon: h.favicon || "" }, sc + freqBonus);
    }
  }

  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit)).map(({ score: _s, ...item }) => item);
}
