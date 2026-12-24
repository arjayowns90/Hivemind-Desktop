// v2.7.1 Studio: folder-name words that suggest a department (studio_presets.mjs) and rank the folders of a project
// without code yet (studio_ownership.mjs). A module of its own, so those two never import each other in a circle.
// Keys are template ids. A picked add-on always wins over its parent department, so a parent may list the same words.
const BUILD = ["build", "tools", "test", "tests", "scripts", "editor", "ci"];

/** Game templates, add-ons first: ranking counts a folder for the first key that matches. */
export const GAME_HINTS = Object.freeze({
  weather: ["weather", "atmosphere", "sky"],
  vehicles: ["vehicle", "vehicles"],
  magic: ["magic", "spell", "spells"],
  animation: ["animation", "animations", "anim"],
  quests: ["quest", "quests", "dialogue", "dialog"],
  save: ["save", "savegame", "persistence"],
  dedicated_server: ["dedicated"],
  perf: ["perf", "benchmark", "benchmarks"],
  creatures: ["creature", "creatures", "monster", "monsters", "boss", "bosses"],
  economy: ["economy", "shop", "shops", "vendor"],
  crafting: ["crafting", "craft"],
  audio: ["audio", "sound", "sounds", "music"],
  rendering: ["rendering", "render", "shader", "shaders"],
  combat: ["combat", "ability", "abilities", "weapon", "weapons", "damage"],
  character: ["character", "characters", "movement", "player", "camera"],
  ai: ["ai", "npc", "npcs", "enemy", "enemies", "boss", "bosses"],
  art: ["art", "assets", "textures", "sprites", "props"], // v2.9.0: real art files belong to Art & Assets, never to the code-only World Systems
  world: ["world", "environment", "environments", "level", "levels", "scene", "scenes", "audio", "sound", "sounds", "music", "shader", "shaders"],
  items: ["item", "items", "inventory", "loot", "progression", "equipment", "save", "savegame"],
  ui: ["ui", "hud", "widgets", "menu", "menus", "settings"],
  netcode: ["net", "netcode", "network", "networking", "online", "multiplayer", "replication"],
  build: BUILD,
});

/** Desktop and web app templates. */
export const APP_HINTS = Object.freeze({
  updater: ["updater", "update", "installer"],
  plugins: ["plugins", "extensions"],
  local_data: ["storage", "sync", "backup"],
  auth: ["auth", "accounts"],
  payments: ["payments", "billing"],
  seo: ["seo", "search"],
  accessibility: ["a11y", "i18n", "locales"],
  security: ["security"],
  frontend: ["web", "frontend", "client", "ui", "components", "pages", "app", "styles", "views"],
  core: ["server", "core", "backend", "services", "engine"],
  shell: ["tauri", "electron", "native", "shell", "desktop"],
  api: ["api", "server", "backend", "routes", "controllers"],
  data: ["db", "database", "data", "schema", "prisma", "migrations", "models"],
  infra: ["infra", "deploy", "ci", "e2e", "terraform", "docker", "scripts", "test", "tests"],
  build: BUILD,
});

export const FOLDER_HINTS = Object.freeze({ ...GAME_HINTS, ...APP_HINTS });

/** The words of a folder's own name: "Source/HUDWidgets" -> ["hud", "widgets"]. */
const wordsOf = (p) => p.split("/").pop().replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
/** Position of the first word that names the folder (each list starts with its strongest word), or -1. */
export const hintRank = (folder, words) => { const own = wordsOf(folder); return (words || []).findIndex((w) => own.includes(w)); };
