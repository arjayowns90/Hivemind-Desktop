// v1.2.5 opt-in GitHub Releases update check. One small GET to the public GitHub API (releases/latest of the repository
// configured in Settings or HIVEMIND_UPDATE_REPO), a short timeout and a 6-hour cache. It never downloads or runs
// anything: when a newer version exists the UI shows a subtle pill that opens the release page in the default browser.
// Disabled under `node --test` (unless a fetch is injected) and whenever the user has not opted in.

export const UPDATE_CACHE_MS = 6 * 60 * 60 * 1000;
export const UPDATE_TIMEOUT_MS = 4000;
/** The only two hosts the update check ever touches (public GitHub API + the release page in the user's browser). */
export const GITHUB_API = "https://api.github.com";
export const GITHUB_WEB = "https://github.com";
export const DEFAULT_UPDATE_SETTINGS = Object.freeze({ check: false, repo: "" });
/** owner/repo (GitHub naming rules, no URL parts). */
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const DOT_REPO_RE = /\/\.+$/;
/** v1.2.26 audit R2: a failed check (offline at boot, rate limit, timeout) is retried after 5 min, not the full 6 h. */
export const UPDATE_ERROR_RETRY_MS = 5 * 60 * 1000;

/** "owner/repo" from a plain slug or a github.com URL (https / git / ssh forms); null when it is neither. */
export function parseRepo(v) {
  const s = String(v ?? "").trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!s) return null;
  // v1.2.26 audit R2: REPO_RE allowed "owner/.." (and "owner/."), which new URL() resolved to /repos/releases/latest -
  // a path outside the configured repository. GitHub forbids dot-only repository names, so reject them.
  if (REPO_RE.test(s)) return DOT_REPO_RE.test(s) ? null : s;
  const m = /^(?:https?:\/\/|git\+https:\/\/|git:\/\/|ssh:\/\/git@|git@)?(?:www\.)?github\.com[/:]([^/\s]+\/[^/\s#?]+)/i.exec(s);
  const slug = m ? m[1].replace(/\.git$/i, "") : null;
  return slug && REPO_RE.test(slug) && !DOT_REPO_RE.test(slug) ? slug : null;
}

/** Validate an updates settings patch ({ check?: boolean, repo?: "owner/repo" | github URL | "" }). Throws on bad input. */
export function normalizeUpdateSettings(patch = {}, cur = DEFAULT_UPDATE_SETTINGS) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("updates must be an object");
  const out = { check: Boolean(cur?.check), repo: typeof cur?.repo === "string" ? cur.repo : "" };
  if ("check" in patch) {
    if (typeof patch.check !== "boolean") throw new Error("updates.check must be true or false");
    out.check = patch.check;
  }
  if ("repo" in patch) {
    if (patch.repo === "" || patch.repo == null) out.repo = "";
    else {
      const r = parseRepo(patch.repo);
      if (!r) throw new Error("updates.repo must be owner/repo (a public GitHub repository)");
      out.repo = r;
    }
  }
  return out;
}

/** -1 / 0 / 1 for dotted versions ("v1.2.10" > "1.2.9"); pre-release tags sort before the release (SemVer 2 rules). */
export function compareVersions(a, b) {
  // v1.2.26 audit R2: split("-", 2) DROPPED everything after a second "-" ("rc-2" == "rc-1"), pre-releases were
  // compared as whole strings ("beta.10" < "beta.9") and "+build" metadata counted as a pre-release-free newer
  // version. Now: build metadata is ignored, the pre-release is everything after the FIRST "-", and its dot-separated
  // identifiers compare numerically when numeric (numeric < alphanumeric; a shorter identifier list sorts first).
  const parse = (v) => {
    const s = String(v ?? "").trim().replace(/^v/i, "").replace(/\+.*$/, "");
    const dash = s.indexOf("-");
    const core = dash >= 0 ? s.slice(0, dash) : s; const pre = dash >= 0 ? s.slice(dash + 1) : "";
    return { nums: core.split(".").map((x) => Number.parseInt(x, 10) || 0), pre };
  };
  const A = parse(a); const B = parse(b);
  for (let i = 0; i < Math.max(A.nums.length, B.nums.length, 3); i++) {
    const d = (A.nums[i] || 0) - (B.nums[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;
  if (!B.pre) return -1;
  const pa = A.pre.split("."); const pb = B.pre.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]); const nb = /^\d+$/.test(pb[i]);
    if (na && nb) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d > 0 ? 1 : -1; continue; }
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/** Only GitHub release pages of the configured repository are ever opened. */
export function safeReleaseUrl(raw, repo) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:" || u.hostname !== "github.com") return null;
    // v1.2.26 audit R2: release URLs with embedded user:pass credentials or a non-default port passed the host check.
    if (u.username || u.password || u.port) return null;
    if (!u.pathname.toLowerCase().startsWith(`/${String(repo).toLowerCase()}/releases`)) return null;
    return u.toString();
  } catch { return null; }
}

/**
 * createUpdateChecker({ currentVersion, getSettings() -> { check, repo }, env, fetchImpl, now, timeoutMs, cacheMs })
 *  -> { check({ force }) -> Promise<status>, status() }
 * status: { enabled, configured, repo, current, latest, updateAvailable, url, checkedAt, cached, error, reason }
 */
export function createUpdateChecker({ currentVersion, getSettings = () => DEFAULT_UPDATE_SETTINGS, env = process.env, fetchImpl = null, now = Date.now, timeoutMs = UPDATE_TIMEOUT_MS, cacheMs = UPDATE_CACHE_MS } = {}) {
  const underTest = Boolean(env.NODE_TEST_CONTEXT) && !fetchImpl;
  const doFetch = fetchImpl || globalThis.fetch;
  // v1.2.26 audit R3: inflight = { repo, promise, seq }: reused only for the SAME repo and a non-forced check; only the
  // newest request (highest seq) may write the cache, so a slow answer for an old repo never overwrites a newer one
  let cache = null; let inflight = null; let seqCounter = 0; let newestSeq = 0;
  const base = () => {
    let s = DEFAULT_UPDATE_SETTINGS;
    try { s = { ...DEFAULT_UPDATE_SETTINGS, ...(getSettings() || {}) }; } catch { /* defaults */ }
    const repo = parseRepo(env.HIVEMIND_UPDATE_REPO) || parseRepo(s.repo);
    const off = env.HIVEMIND_NO_UPDATE_CHECK === "1";
    const enabled = Boolean(s.check) && !off && !underTest && typeof doFetch === "function";
    const reason = underTest ? "disabled under tests" : off ? "disabled by HIVEMIND_NO_UPDATE_CHECK" : !s.check ? "update check is off (Settings › Profile, Data & Sync)" : !repo ? "no GitHub repository configured" : null;
    return { enabled: enabled && Boolean(repo), configured: Boolean(repo), repo: repo || null, current: String(currentVersion || ""), reason };
  };
  const status = () => {
    const b = base();
    const fresh = cache && cache.repo === b.repo ? cache : null;
    return { ...b, latest: fresh?.latest ?? null, updateAvailable: Boolean(b.enabled && fresh?.updateAvailable), url: fresh?.url ?? null, checkedAt: fresh?.checkedAt ?? null, cached: Boolean(fresh), error: fresh?.error ?? null };
  };
  async function check({ force = false } = {}) {
    const b = base();
    if (!b.enabled) return status();
    // v1.2.26 audit R2: an error result was cached for the full 6 h, so one offline boot hid updates for 6 hours.
    const ttl = cache?.error ? Math.min(cacheMs, UPDATE_ERROR_RETRY_MS) : cacheMs;
    if (!force && cache && cache.repo === b.repo && now() - cache.checkedAt < ttl) return status();
    if (!force && inflight && inflight.repo === b.repo) return inflight.promise;
    const seq = ++seqCounter; newestSeq = seq;
    const promise = (async () => {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      t.unref?.();
      try {
        const res = await doFetch(new URL(`/repos/${b.repo}/releases/latest`, GITHUB_API).toString(), {
          signal: ac.signal, headers: { accept: "application/vnd.github+json", "user-agent": "HivemindDesktop-update-check" },
        });
        if (!res.ok) throw new Error(res.status === 404 ? "no published release yet" : `GitHub HTTP ${res.status}`);
        const j = await res.json();
        const tag = String(j?.tag_name || j?.name || "").trim();
        if (!tag) throw new Error("release has no version tag");
        const latest = tag.replace(/^v/i, "");
        const url = safeReleaseUrl(j.html_url, b.repo) || new URL(`/${b.repo}/releases/latest`, GITHUB_WEB).toString();
        if (seq === newestSeq) cache = { repo: b.repo, latest, url, updateAvailable: !j.draft && !j.prerelease && compareVersions(latest, b.current) > 0, checkedAt: now(), error: null };
      } catch (e) {
        if (seq === newestSeq) cache = { repo: b.repo, latest: null, url: null, updateAvailable: false, checkedAt: now(), error: e?.name === "AbortError" ? "timed out" : String(e?.message || e).slice(0, 200) };
      } finally { clearTimeout(t); }
      return status();
    })();
    const mine = { repo: b.repo, promise, seq };
    inflight = mine;
    try { return await promise; } finally { if (inflight === mine) inflight = null; }
  }
  return { check, status };
}
