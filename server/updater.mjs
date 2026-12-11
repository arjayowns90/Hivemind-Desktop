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

/** "owner/repo" from a plain slug or a github.com URL (https / git / ssh forms); null when it is neither. */
export function parseRepo(v) {
  const s = String(v ?? "").trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!s) return null;
  if (REPO_RE.test(s)) return s;
  const m = /^(?:https?:\/\/|git\+https:\/\/|git:\/\/|ssh:\/\/git@|git@)?(?:www\.)?github\.com[/:]([^/\s]+\/[^/\s#?]+)/i.exec(s);
  const slug = m ? m[1].replace(/\.git$/i, "") : null;
  return slug && REPO_RE.test(slug) ? slug : null;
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

/** -1 / 0 / 1 for dotted versions ("v1.2.10" > "1.2.9"); pre-release tags sort before the release. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ""] = String(v ?? "").trim().replace(/^v/i, "").split("-", 2);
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
  return A.pre > B.pre ? 1 : -1;
}

/** Only GitHub release pages of the configured repository are ever opened. */
export function safeReleaseUrl(raw, repo) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:" || u.hostname !== "github.com") return null;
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
  let cache = null; let inflight = null;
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
    if (!force && cache && cache.repo === b.repo && now() - cache.checkedAt < cacheMs) return status();
    if (inflight) return inflight;
    inflight = (async () => {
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
        cache = { repo: b.repo, latest, url, updateAvailable: !j.draft && !j.prerelease && compareVersions(latest, b.current) > 0, checkedAt: now(), error: null };
      } catch (e) {
        cache = { repo: b.repo, latest: null, url: null, updateAvailable: false, checkedAt: now(), error: e?.name === "AbortError" ? "timed out" : String(e?.message || e).slice(0, 200) };
      } finally { clearTimeout(t); }
      return status();
    })();
    try { return await inflight; } finally { inflight = null; }
  }
  return { check, status };
}
