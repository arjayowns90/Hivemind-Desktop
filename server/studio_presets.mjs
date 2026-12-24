// v2.6.0 Studio presets: plain JSON data the user can edit after picking one. A preset is only a starting list; there is
// no limit on how many departments a project has and nothing in the app switches on a department id.
//
// Every department uses one shape: { id, name, icon, scope, specialty, owns, modelPin, memoryMode, climbMode, archived, sort }.
// In the data below `id` is the template key; buildDepartmentsFromPreset() gives each created department a new
// permanent id. `owns` starts empty because folder names differ per project: the repo scan fills it in.
import crypto from "node:crypto";
import { FOLDER_HINTS, hintRank } from "./studio_folder_hints.mjs";
import { MAX_OWNED_PATHS_PER_DEPT, normalizeDeptPath } from "./studio_ownership.mjs";
import { normalizeSpecialty } from "./specialties.mjs";

export const CODE_ONLY_SUFFIX = "Code and wiring only; never generates meshes, textures, or audio assets.";
const codeOnly = (scope) => `${scope} ${CODE_ONLY_SUFFIX}`;

const freezeDeep = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v)) freezeDeep(x); }
  return v;
};
const dept = (id, icon, name, scope, specialty = "engineering") => ({ id, name, icon, scope, specialty, owns: [], modelPin: null, memoryMode: "inherit", climbMode: "inherit", archived: false, sort: 0 });
const list = (...items) => items.map((d, i) => ({ ...d, sort: i }));

/** Preset id -> { id, name, icon, description, sharedPaths (Queen-only), departments }. */
export const STUDIO_PRESETS = freezeDeep({
  game_dev: {
    id: "game_dev", name: "Game Development", icon: "🎮", description: "Nine departments for a game project (Unreal, Unity, Godot or any other engine).",
    // v2.9.0: Queen-only paths depend on the engine (sharedPathsFor()); without a known engine nothing is reserved.
    sharedPaths: [],
    // Unreal's Content holds binary .uasset / .umap files that cannot be merged, so only the Queen touches it.
    sharedPathsByEngine: { unreal: [".uproject", "Config", "Content"], unity: ["ProjectSettings", "Packages"], godot: ["project.godot", "export_presets.cfg"], generic: [] },
    departments: list(
      dept("combat", "⚔️", "Combat & Abilities", "Weapons, damage, abilities, hit detection and combat balance."),
      dept("character", "🏃", "Character & Movement", "Player character, input, camera, movement and physics feel."),
      dept("ai", "🧠", "AI & NPCs", "NPC behaviour, perception, pathfinding and spawning."),
      dept("world", "🌍", "World Systems", codeOnly("World streaming, day / night, interaction and environment systems.")),
      dept("art", "🖌️", "Art & Assets", "Final 2D and 3D art: textures, sprites, models, materials, icons and their import settings. Real asset files, never shapes drawn in code as a stand-in.", "visual_art"),
      dept("items", "🎒", "Items & Progression", "Inventory, equipment, loot, experience and unlocks."),
      dept("ui", "🖥️", "UI & HUD", "Menus, HUD, widgets, settings screens and accessibility.", "ui_ux"),
      dept("netcode", "🌐", "Netcode & Online", "Replication, prediction, sessions and online services."),
      dept("build", "🛠️", "Build, Tools & Tests", "Build scripts, editor tools, automation and tests."),
    ),
  },
  desktop_app: {
    id: "desktop_app", name: "Desktop App", icon: "🖥️", description: "Four departments for a desktop application.",
    sharedPaths: ["package.json", "Cargo.toml", "docs/DESIGN_RULES.md"],
    departments: list(
      dept("frontend", "🎨", "Frontend UI", "Screens, components, styling and client-side state.", "ui_ux"),
      dept("core", "⚙️", "Core Services", "Local server, business logic, storage and integrations."),
      dept("shell", "🧱", "Native Shell", "Windows, tray, installer hooks and operating system integration."),
      dept("build", "📦", "Build, Tests & Release", "Build scripts, tests, packaging and releases."),
    ),
  },
  web_app: {
    id: "web_app", name: "Web App", icon: "🌐", description: "Four departments for a website or web service.",
    sharedPaths: ["package.json", "docs/DESIGN_RULES.md"],
    departments: list(
      dept("frontend", "🎨", "Frontend", "Pages, components, styling and browser code.", "ui_ux"),
      dept("api", "🧩", "API & Server", "Routes, server logic, validation and background jobs."),
      dept("data", "🗄️", "Data & Schema", "Database schema, migrations, queries and seed data."),
      dept("infra", "☁️", "Infra, CI & E2E", "Deployment, CI pipelines, monitoring and end-to-end tests."),
    ),
  },
  blank: { id: "blank", name: "Blank", icon: "⬜", description: "No departments: the Queen owns everything until you add one.", sharedPaths: [], departments: [] },
});

/** `from` names the template department this add-on is usually split out of (null = stands alone). */
const addon = (from, presets, d) => ({ ...d, from, presets });
const GAME = ["game_dev"];
const DESKTOP = ["desktop_app"];
const WEB = ["web_app"];
const APPS = ["desktop_app", "web_app"];

/** One-click add-ons: a department template plus { from, presets }. */
export const STUDIO_ADDONS = freezeDeep([
  addon("world", GAME, dept("weather", "🌦️", "Weather & Atmosphere", "Weather states, wind, fog, sky and their gameplay effects.")),
  addon("character", GAME, dept("vehicles", "🚗", "Vehicles & Physics", "Vehicles, mounts and physics-driven movement.")),
  addon("combat", GAME, dept("magic", "🪄", "Magic & Spells", "Spell casting, effects logic, resources and cooldowns.")),
  addon("character", GAME, dept("animation", "🎞️", "Animation Systems", codeOnly("Animation graphs, state machines, blending and montage triggers."), "audio_video")),
  addon(null, GAME, dept("quests", "📜", "Quests & Dialogue Systems", "Quest state, objectives, dialogue flow and triggers.", "story_design")),
  addon("items", GAME, dept("save", "💾", "Save & Persistence", "Save games, versioned data and migration.")),
  addon("netcode", GAME, dept("dedicated_server", "🖥️", "Dedicated Server", "Dedicated server target, matchmaking hooks and server operations.")),
  addon("build", GAME, dept("perf", "🏎️", "Perf & Benchmarks", "Profiling, budgets, benchmarks and optimisation.", "qa_perf")),
  addon("ai", GAME, dept("creatures", "🐉", "Creatures", "Creature behaviour, abilities and encounter logic.")),
  addon("items", GAME, dept("economy", "🏪", "Economy", "Currency, shops, pricing and balance.", "story_design")),
  addon("items", GAME, dept("crafting", "🔨", "Crafting", "Recipes, stations, gathering and crafting flow.")),
  addon("world", GAME, dept("audio", "🔊", "Audio Systems", codeOnly("Sound triggers, mixing, occlusion and music state."), "audio_video")),
  addon("world", GAME, dept("rendering", "✨", "Rendering & Shaders", codeOnly("Shader source, render passes and quality settings."), "qa_perf")),
  addon("shell", DESKTOP, dept("updater", "🔄", "Updater & Installer", "Installer, update checks, signing and rollback.")),
  addon("core", DESKTOP, dept("plugins", "🔌", "Plugins & Extensions", "Extension points, sandboxing and plugin lifecycle.")),
  addon("core", DESKTOP, dept("local_data", "💽", "Local Data & Sync", "Local storage, backups, migrations and sync.")),
  addon("api", WEB, dept("auth", "🔑", "Auth & Accounts", "Sign-in, sessions, roles and account settings.")),
  addon("api", WEB, dept("payments", "💳", "Payments & Billing", "Checkout, subscriptions, invoices and webhooks.")),
  addon("frontend", WEB, dept("seo", "🔎", "Search & SEO", "Site search, metadata, sitemaps and page speed.")),
  addon("frontend", APPS, dept("accessibility", "♿", "Accessibility & Languages", "Keyboard use, screen readers, contrast and translations.", "ui_ux")),
  addon(null, APPS, dept("security", "🛡️", "Security & Privacy", "Permissions, input validation, secrets and privacy.")),
]);

export const STUDIO_ICON_PALETTE = Object.freeze([...new Set([
  "🐝", ...Object.values(STUDIO_PRESETS).flatMap((p) => p.departments.map((d) => d.icon)), ...STUDIO_ADDONS.map((a) => a.icon),
  "🍯", "🧪", "🧰", "🗺️", "🎯", "🏰", "🚀", "📚", "💬", "📷", "🎬", "🧬", "🌱", "🔥", "❄️", "⚡", "⭐",
])]);

/** One of the engines with its own Queen-only paths ("Unreal Engine 5" -> "unreal"), or null. */
export const normalizeEngine = (v) => (typeof v === "string" ? ["unreal", "unity", "godot"].find((e) => v.toLowerCase().includes(e)) || (/^generic$/i.test(v.trim()) ? "generic" : null) : null);
/** The engine a folder list gives away when nobody named one: Source + Content / Config is Unreal's own layout. */
function engineOfScan(repoScan) {
  if (repoScan?.kind === "unreal") return "unreal";
  const tops = new Set((Array.isArray(repoScan?.suggestions) ? repoScan.suggestions : []).map((s) => String(s?.path || "").split(/[\\/]/)[0].toLowerCase()));
  return tops.has("source") && (tops.has("content") || tops.has("config")) ? "unreal" : null;
}
/**
 * v2.9.0: the Queen-only paths of a preset for one engine. `root` is the folder of the engine project inside the
 * repository ("" = the repository itself); extension entries such as .uproject match everywhere and never get it.
 */
export function sharedPathsFor(presetId, { engine = null, root = "", repoScan = null } = {}) {
  const preset = Object.hasOwn(STUDIO_PRESETS, presetId) ? STUDIO_PRESETS[presetId] : null;
  if (!preset) return [];
  if (!preset.sharedPathsByEngine) return [...preset.sharedPaths];
  const list = preset.sharedPathsByEngine[normalizeEngine(engine) || engineOfScan(repoScan) || "generic"];
  return [...new Set([...preset.sharedPaths, ...list.map((p) => (root && !p.startsWith(".") ? `${root}/${p}` : p))])];
}

export const newDepartmentId = () => `dept_${crypto.randomBytes(8).toString("hex")}`;

const modeOf = (v) => {
  if (v == null || v === "") return "inherit";
  if (typeof v !== "string" || !/^[a-z][a-z_-]{0,31}$/.test(v)) throw new Error(`Unknown department mode: ${String(v).slice(0, 40)}`);
  return v;
};

/**
 * One department in the shared shape with a new permanent id. Throws an Error with a readable message when the name is
 * missing, a folder is invalid, or more than 64 folders are listed.
 */
export function createCustomDepartment(fields = {}) {
  const name = String(fields.name ?? "").trim();
  if (!name) throw new Error("Give the department a name.");
  if (name.length > 80) throw new Error("A department name can be at most 80 characters.");
  const owns = [];
  for (const p of Array.isArray(fields.owns) ? fields.owns : []) {
    const n = normalizeDeptPath(p);
    if (!n.ok) throw new Error(n.message);
    if (!owns.includes(n.path)) owns.push(n.path);
  }
  if (owns.length > MAX_OWNED_PATHS_PER_DEPT) throw new Error(`"${name}" lists ${owns.length} folders; the limit is ${MAX_OWNED_PATHS_PER_DEPT}.`);
  return {
    id: newDepartmentId(), name, icon: String(fields.icon || "🐝"), scope: String(fields.scope ?? "").trim(), owns,
    modelPin: fields.modelPin && typeof fields.modelPin === "object" ? { ...fields.modelPin } : null,
    specialty: normalizeSpecialty(fields.specialty), // v2.8.0: null = the name decides (server/specialties.mjs)
    memoryMode: modeOf(fields.memoryMode), climbMode: modeOf(fields.climbMode),
    archived: fields.archived === true, sort: Number.isFinite(fields.sort) ? Math.trunc(fields.sort) : 0,
  };
}

/**
 * Create the departments of a preset. `selectedKeys` picks template keys (preset departments and / or add-ons; default:
 * every preset department). `repoScan` (scanRepoForSuggestions()) pre-fills `owns`: each suggested folder goes to the
 * first selected department whose hint words match, and never into a Queen-only shared path. Unmatched folders stay
 * with the Queen.
 */
export function buildDepartmentsFromPreset(presetId, { selectedKeys = null, repoScan = null, engine = null, engineRoot = "" } = {}) {
  const preset = Object.hasOwn(STUDIO_PRESETS, presetId) ? STUDIO_PRESETS[presetId] : null;
  if (!preset) throw new Error(`Unknown Studio preset: ${String(presetId).slice(0, 60)}`);
  let templates = [...preset.departments];
  if (Array.isArray(selectedKeys)) {
    const all = new Map([...STUDIO_ADDONS, ...preset.departments].map((d) => [d.id, d]));
    const unknown = selectedKeys.filter((k) => !all.has(k));
    if (unknown.length) throw new Error(`Unknown department template: ${unknown.join(", ").slice(0, 200)}`);
    templates = [...new Set(selectedKeys)].map((k) => all.get(k));
  }
  const owns = new Map(templates.map((t) => [t.id, [...t.owns]]));
  // Add-ons first: "Spells" belongs to Magic when that add-on was picked, not to its parent department.
  const addonIds = new Set(STUDIO_ADDONS.map((a) => a.id));
  const order = [...templates].sort((a, b) => Number(!addonIds.has(a.id)) - Number(!addonIds.has(b.id)));
  const shared = sharedPathsFor(presetId, { engine, root: engineRoot, repoScan }).map((s) => s.toLowerCase());
  const mixed = normalizeEngine(engine) === "unity" ? `${engineRoot ? `${engineRoot}/` : ""}assets`.toLowerCase() : null; // Unity keeps its code in Assets too: never one department's folder
  for (const s of Array.isArray(repoScan?.suggestions) ? repoScan.suggestions : []) {
    const n = normalizeDeptPath(s?.path);
    if (!n.ok || n.path.toLowerCase() === mixed || shared.some((x) => n.path.toLowerCase() === x || n.path.toLowerCase().startsWith(`${x}/`))) continue;
    const hit = order.find((t) => hintRank(n.path, FOLDER_HINTS[t.id]) >= 0);
    if (hit && owns.get(hit.id).length < MAX_OWNED_PATHS_PER_DEPT) owns.get(hit.id).push(n.path);
  }
  return templates.map((t, i) => createCustomDepartment({ ...t, owns: owns.get(t.id), sort: i }));
}
