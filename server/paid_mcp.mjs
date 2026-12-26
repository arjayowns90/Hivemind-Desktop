// Paid tool servers a bee must never be able to spend on (v2.11.0, docs/DESIGN_RULES.md MED-05). One list, matched by the
// server's web address wherever it stands, by the service's name in the server's name, command or arguments, and by the
// entry's own `paid: true`. Rather one server too many than one too few. Used by server/extensions.mjs and server/runners.mjs.
//
// What this cannot do, and what the app says out loud: a writable bee with a shell can still start a signed-in command
// line program by itself.
import fs from "node:fs";
import path from "node:path";
import { isUncPath } from "./local_open.mjs";

export const PAID_MCP_HOSTS = Object.freeze(["higgsfield.ai"]);
/** Server names that are always denied on Claude runs, whether or not a config file on this PC mentions them. */
export const ALWAYS_DENIED_MCP = Object.freeze(["higgsfield", "Higgsfield", "claude_ai_Higgsfield", "claude_ai_higgsfield", "plugin_higgsfield_higgsfield"]);

const PAID_NAME = /higgsfield/i;
/** The host of an address, also when somebody left out the https:// in front. */
const hostOf = (v) => { const s = String(v).trim(); try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/\.+$/, ""); } catch { return ""; } };
/** The host anywhere in a longer text, such as a variable that holds a proxy address with the real one inside. */
const PAID_HOST_TEXT = new RegExp(`(?:^|[^\\w.-])(?:[\\w-]+\\.)*(?:${PAID_MCP_HOSTS.map((h) => h.replace(/\./g, "\\.")).join("|")})(?![\\w-]|\\.\\w)`, "i");
export const isPaidMcpHost = (host) => { const h = String(host || "").toLowerCase().replace(/\.+$/, ""); return PAID_MCP_HOSTS.some((p) => h === p || h.endsWith(`.${p}`)); };

/** Can this server spend money? Looks at its name, its address and a bridge command's arguments (mcp-remote <url>). */
export function isPaidMcpDef(def, name = "") {
  if (!def || typeof def !== "object") return false;
  const line = [].concat(def.command ?? [], def.args ?? []).filter((x) => typeof x === "string");
  if (def.paid === true || PAID_NAME.test(String(name)) || line.some((x) => PAID_NAME.test(x))) return true;
  if (def.env && typeof def.env === "object" && Object.values(def.env).some((x) => typeof x === "string" && PAID_HOST_TEXT.test(x))) return true;
  return [def.url, def.httpUrl, def.http_url, def.serverUrl, def.server_url, def.uri, def.endpoint].some((x) => typeof x === "string" && isPaidMcpHost(hostOf(x)));
}

/** Claude Code turns every character outside [A-Za-z0-9_-] of a server name into "_" in its tool names. */
export const mcpToolName = (name) => String(name || "").replace(/[^A-Za-z0-9_-]/g, "_");

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
const paidIn = (map) => (map && typeof map === "object" && !Array.isArray(map) ? Object.entries(map).filter(([n, d]) => isPaidMcpDef(d, n)).map(([n]) => n) : []);
/** Servers an installed Claude Code plugin brings along; Claude Code calls them plugin_<plugin>_<server>. */
function paidPluginServers(claudeDir) {
  const out = []; const plugins = readJson(path.join(claudeDir, "plugins", "installed_plugins.json"))?.plugins;
  for (const [key, entry] of Object.entries(plugins && typeof plugins === "object" ? plugins : {})) for (const e of [entry].flat()) {
    const dir = e?.installPath; if (typeof dir !== "string" || !path.isAbsolute(dir) || isUncPath(dir)) continue;
    const file = readJson(path.join(dir, ".mcp.json")); const own = readJson(path.join(dir, ".claude-plugin", "plugin.json"))?.mcpServers;
    const linked = typeof own === "string" && !path.isAbsolute(own) && !isUncPath(own) ? readJson(path.join(dir, own)) : null;
    for (const map of [file?.mcpServers || file, own, linked?.mcpServers || linked]) {
      const plugin = key.split("@")[0]; const names = PAID_NAME.test(plugin) && map && typeof map === "object" ? Object.keys(map).filter((n) => map[n] && typeof map[n] === "object") : paidIn(map); // a plugin of the service itself
      for (const n of names) out.push(`plugin_${plugin}_${n}`);
    }
  }
  return out;
}
/**
 * Names of paid servers Claude Code would load for a run in `cwd`: the user file, its per-project servers, both settings
 * files, installed plugins, a pooled account's own folder, and every .mcp.json and .claude settings file from the run's
 * folder up to the drive root. Only names leave
 * this function. `places` ({ file, dir }) comes from server/extensions.mjs, the one module that knows Claude Code's files.
 */
export function paidClaudeServers({ places = [], cwd = null } = {}) {
  const out = new Set(); const settings = (dir) => { for (const f of ["settings.json", "settings.local.json"]) for (const n of paidIn(readJson(path.join(dir, f))?.mcpServers)) out.add(n); };
  for (const { file, dir } of places) {
    const user = readJson(file);
    for (const n of paidIn(user?.mcpServers)) out.add(n);
    for (const p of Object.values(user?.projects && typeof user.projects === "object" ? user.projects : {})) for (const n of paidIn(p?.mcpServers)) out.add(n);
    settings(dir);
    for (const n of paidPluginServers(dir)) out.add(n);
  }
  if (cwd && path.isAbsolute(cwd)) for (let d = path.resolve(cwd), i = 0; i < 40; i++) {
    for (const n of paidIn(readJson(path.join(d, ".mcp.json"))?.mcpServers)) out.add(n); settings(path.join(d, ".claude"));
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return [...out].sort();
}
/** The full deny list of one Claude run: always the known names, plus every configured server on a paid host. */
export const paidMcpDenyNames = (names = []) => [...new Set([...ALWAYS_DENIED_MCP, ...names.map(mcpToolName)])].filter((n) => /^[A-Za-z0-9_-]{1,120}$/.test(n));
