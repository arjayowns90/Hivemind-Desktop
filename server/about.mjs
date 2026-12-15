// v1.2.34 Settings › About: app identity + local runtime info for GET /api/about.
// Pure: everything comes in as arguments (package.json object, process-like, os-like), so the version is never a
// hardcoded string and the shape is unit-testable. No paths, user names, tokens or host names are included.

export const PRODUCT_NAME = "Hivemind Desktop";

/** Build the About payload. `pkg` = the parsed package.json the server already reads at startup. */
export function aboutInfo({ pkg = {}, proc = globalThis.process, osMod = null, storage = "standalone", shell = null, nowMs = Date.now() } = {}) {
  const str = (v, max = 400) => (typeof v === "string" ? v.slice(0, max) : "");
  const licenseRaw = pkg.license;
  const license = typeof licenseRaw === "string" ? licenseRaw : typeof licenseRaw?.type === "string" ? licenseRaw.type : "";
  const safe = (fn) => { try { return fn(); } catch { return ""; } };
  return {
    ok: true,
    name: PRODUCT_NAME,
    packageName: str(pkg.name, 80),
    version: str(pkg.version, 40),
    description: str(pkg.description),
    license: str(license, 80),
    homepage: str(typeof pkg.homepage === "string" ? pkg.homepage : "", 200),
    runtime: {
      node: str(proc?.versions?.node, 40),
      v8: str(proc?.versions?.v8, 40),
      platform: str(proc?.platform, 20),
      arch: str(proc?.arch, 20),
      os: osMod ? str(`${safe(() => osMod.type())} ${safe(() => osMod.release())}`.trim(), 80) : "",
      cpus: osMod ? (safe(() => osMod.cpus().length) || 0) : 0,
      memoryGb: osMod ? Math.round((safe(() => osMod.totalmem()) || 0) / 1024 ** 3 * 10) / 10 : 0,
      uptimeSec: Math.max(0, Math.round(Number(safe(() => proc.uptime())) || 0)),
      shell: shell === "desktop" ? "desktop" : "browser",
      storage: storage === "antigravity-sync" ? "antigravity-sync" : "standalone",
      startedAt: new Date(nowMs - Math.max(0, Math.round(Number(safe(() => proc.uptime())) || 0)) * 1000).toISOString(),
    },
  };
}
