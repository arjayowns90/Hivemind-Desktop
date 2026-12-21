// v2.2.2 single source of truth for provider display labels and colors (docs/DESIGN_RULES.md SET-05).
// server/appearance.mjs, server/discovery.mjs import it directly; the web UI (web/api.js, web/customizer.js) receives
// the same table through GET /api/state (`providerMeta`) and fills its live maps with setProviderMeta(). Never copy
// these hex values or names into another module: add or change a provider here only.

/** id -> { short, name, color }. Color order is fixed per provider (color follows the provider, never its rank). */
export const PROVIDER_META = Object.freeze({
  // v1.2: the exact HiveMind plugin defaults (G-Opus purple, Astra green, Opus gold, Fable coral, Neon blue).
  gclaude: Object.freeze({ short: "G-Opus", name: "Google Claude", color: "#a855f7" }),
  claude: Object.freeze({ short: "Opus", name: "Claude Opus", color: "#f59e0b" }),
  fable: Object.freeze({ short: "Fable", name: "Queen Fable", color: "#f43f5e" }),
  codex: Object.freeze({ short: "Astra", name: "Codex Astra", color: "#10b981" }),
  gemini: Object.freeze({ short: "Neon", name: "Google Gemini", color: "#3b82f6" }),
  qwen: Object.freeze({ short: "Qwen", name: "Qwen Code", color: "#06b6d4" }),
  copilot: Object.freeze({ short: "Copilot", name: "Copilot", color: "#e879f9" }),
  aider: Object.freeze({ short: "Aider", name: "Aider", color: "#fb923c" }),
  opencode: Object.freeze({ short: "OpenCode", name: "OpenCode", color: "#f472b6" }),
  // v2.4 Wave C2: extra CLI seats (discovered only when the binary is installed — server/discovery.mjs EXTRA_CLI_CATALOG)
  cursor: Object.freeze({ short: "Cursor", name: "Cursor CLI", color: "#a3e635" }),
  grok: Object.freeze({ short: "Grok", name: "Grok Build", color: "#e2e8f0" }),
  ollama: Object.freeze({ short: "Ollama", name: "Ollama", color: "#94a3b8" }),
  lmstudio: Object.freeze({ short: "LM Studio", name: "LM Studio", color: "#7dd3fc" }),
  // "local" covers every local model server (local:<name>); it has a color but no display name of its own.
  local: Object.freeze({ color: "#94a3b8" }),
});

/** Providers whose bar color the user can customize in Settings › Appearance (order = picker order). */
export const PROVIDER_COLOR_KEYS = Object.freeze(["gclaude", "claude", "fable", "codex", "gemini", "qwen", "local"]);
/** Neutral color for an unknown provider id. */
export const PROVIDER_FALLBACK_COLOR = "#9ca3af";

const pick = (field, ids = Object.keys(PROVIDER_META)) => Object.freeze(Object.fromEntries(ids.filter((id) => PROVIDER_META[id][field]).map((id) => [id, PROVIDER_META[id][field]])));
/** id -> color for every provider. */
export const PROVIDER_COLORS = pick("color");
/** The customizable subset (Settings › Appearance defaults / reset). */
export const DEFAULT_PROVIDER_COLORS = pick("color", PROVIDER_COLOR_KEYS);
/** id -> short label ("Opus", "Astra", …). */
export const PROVIDER_SHORT = pick("short");
/** id -> long display name ("Claude Opus", …). */
export const PROVIDER_NAMES = pick("name");

/** JSON payload for GET /api/state (`providerMeta`), consumed by setProviderMeta() in web/api.js. */
export function providerMetaPayload() {
  return {
    providers: Object.fromEntries(Object.entries(PROVIDER_META).map(([id, m]) => [id, { ...m }])),
    colorKeys: [...PROVIDER_COLOR_KEYS],
    fallbackColor: PROVIDER_FALLBACK_COLOR,
  };
}
