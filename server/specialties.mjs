// v2.8.0 Studio department specialties: pure data + helpers shared by the router, the department store and Studio Setup.
// A specialty is only a PREFERENCE (which seats to try first). SAVE, caps, cooldowns and an explicit Lead pin are decided
// in server/router.mjs, and whatever the specialty cannot place falls back to the user's own model order.

/**
 * id -> { label, hint, seats }. `seats` is a list of steps tried in order. Seats inside one step are equally good for the
 * work, so the user's Model Controls order decides between them. "fable" counts for the Department Lead only: a bee runs on
 * Fable when its task names it, never because of its department (router.pickForTask).
 */
export const SPECIALTIES = Object.freeze(Object.fromEntries(Object.entries({
  engineering: { label: "Engineering", hint: "Core code and systems", seats: [["claude"], ["codex"], ["gclaude"], ["gemini"]] },
  qa_perf: { label: "QA & Performance", hint: "Tests, performance, shaders and physics", seats: [["codex"], ["claude"], ["gemini"]] },
  audio_video: { label: "Audio, Animation & VFX", hint: "Audio, music, animation and effects", seats: [["codex", "gemini"], ["claude"]] },
  visual_art: { label: "Visual Art", hint: "Character and environment art", seats: [["gemini"], ["claude"], ["codex"]] },
  ui_ux: { label: "UI & UX", hint: "Screens, layout and usability", seats: [["claude"], ["codex"], ["gemini"]] },
  story_design: { label: "Story & Game Design", hint: "Story, narrative and game design", seats: [["fable"], ["claude"], ["codex"]] },
  research: { label: "Research & Docs", hint: "Research and documentation", seats: [["gemini"], ["claude"], ["codex"]] },
  auto: { label: "No preference", hint: "Your model order decides", seats: [] },
}).map(([id, s]) => [id, Object.freeze({ id, label: s.label, hint: s.hint, seats: Object.freeze(s.seats.map((x) => Object.freeze(x))) })])));
export const SPECIALTY_IDS = Object.freeze(Object.keys(SPECIALTIES));

export const isSpecialty = (v) => typeof v === "string" && Object.hasOwn(SPECIALTIES, v);

/** null / "" = not set (the name decides). Anything else must be a known id. */
export function normalizeSpecialty(v) {
  if (v == null || v === "") return null;
  if (!isSpecialty(v)) throw new Error(`Unknown department specialty: ${String(v).slice(0, 40)}`);
  return v;
}

// First match wins, so the specific words come before the general ones ("Sound Design" is audio, "UI Design" is UI,
// "Animation Systems" is animation, "Quest Systems" is story). "design" and "balancing" alone say little: technical names
// ("Database Design", "Load Balancing") are engineering, and only what is left ("Design", "Design & Balance") is game design.
const NAME_RULES = Object.freeze([
  ["ui_ux", /\b(?:ui|ux|hud|gui)\b|\binterfaces?\b|\bfront[ -]?end\b|\bmenus?\b|\bwidgets?\b|\baccessibility\b|\busability\b|(?<!\bgame )\bdesign systems?\b|\b(?:web|product|interaction|visual) design\b/],
  ["audio_video", /\baudio\b|\bmusic\b|\bsounds?\b|\bsfx\b|\bvfx\b|\bfx\b|\banimat\w*|\bcinematics?\b|\bvideos?\b|\bvoice\b|\bcutscenes?\b/],
  ["qa_perf", /\bqa\b|\bquality\b|\bperf\b|\bperformance\b|\bbenchmark\w*|\bprofiling\b|\boptimi[sz]\w*|\bshaders?\b|\brendering\b|\bphysics\b/],
  ["visual_art", /\bart\b|\bartists?\b|\bartwork\b|\billustrat\w*|\btextur\w*|\bsculpt\w*|\bsprites?\b|\bgraphics\b|\b3d\b/],
  ["research", /\bresearch\b|\bdocs?\b|\bdocumentation\b|\bwiki\b|\bknowledge\b/],
  ["story_design", /\bstory\b|\bstories\b|\bnarrative\b|\blore\b|\bquests?\b|\bdialogu?e?s?\b|\bwrit(?:ing|ers?)\b|\beconomy\b|\b(?:game|gameplay|level|world|mission|encounter|combat|character|creature|puzzle) design(?:ers?)?\b|\b(?:game|gameplay|combat|weapon|difficulty) balanc\w*/],
  ["engineering", /\bengineer\w*|\bcod(?:e|ing)\b|\bcore\b|\bsystems?\b|\bgameplay\b|\bback[ -]?end\b|\bservers?\b|\bapis?\b|\bnet(?:code|work\w*)\b|\bonline\b|\bdata\w*|\bschema\b|\bbuild\b|\btools?\b|\binfra\w*|\bdevops\b|\bshell\b|\bplugins?\b|\bcombat\b|\bmovement\b|\bai\b|\bnpcs?\b|\bitems\b|\bsave\b|\bsecurity\b|\bauth\b|\bpayments?\b|\binstaller\b|\bupdater\b|\bsoftware\b|\barchitect\w*|\bcloud\b|\bmicroservices?\b|\bprotocols?\b|\balgorithms?\b|\bload[ -]?balanc\w*/],
  ["qa_perf", /\btest(?:s|ing|ers?)?\b/],
  ["story_design", /^design(?:ers?)?(?: (?:team|dept|department|studio))?$|^design(?:ers?)? ?(?:&|\+|,|and\b)|^balanc(?:e|ing)$/],
]);

/** The specialty a department name suggests, or null when the name says nothing. Pure. */
export function inferSpecialty(name) {
  const s = String(name ?? "").toLowerCase().replace(/[_/\s]+/g, " ").trim();
  return NAME_RULES.find(([, re]) => re.test(s))?.[0] || null;
}

/** What routing uses for a department: its own setting, else what its name suggests, else "auto" (no preference). */
export function effectiveSpecialty(dept) {
  if (!dept) return "auto";
  return isSpecialty(dept.specialty) ? dept.specialty : inferSpecialty(dept.name) || "auto";
}

/** Flat seat order of a specialty; seats of one step follow the user's own model order. [] = no preference. */
export function specialtySeats(specialty, order = []) {
  if (!isSpecialty(specialty)) return [];
  const rank = (id) => { const i = (order || []).indexOf(id); return i < 0 ? 999 : i; };
  return SPECIALTIES[specialty].seats.flatMap((step) => [...step].sort((a, b) => rank(a) - rank(b)));
}

/** For Studio Setup: [{ id, label, hint }]. */
export const specialtyChoices = () => Object.values(SPECIALTIES).map(({ id, label, hint }) => ({ id, label, hint }));
