// v1.2.18 Wave 4: Smart Capability Routing across every Hivemind seat.
// Pure detection + routing (no I/O) plus one SSRF-safe, read-only YouTube context fetch and one optional image API
// call (both with an injectable fetch). A message that clearly needs a tool only some seats have (YouTube / video /
// PDF reading, image generation, live web research, interactive charts, an independent code review) is routed to a
// seat that has it - automatically when exactly one fits, through an inline multiple-choice card when several do.
// Never nags: slash commands, pinned Direct models and smartRouting: false always win, and SAVE is never bypassed
// silently (a SAVE-only capability asks first, and that choice is never remembered).

/** Option ids that are API keys rather than seats. */
export const API_OPTIONS = Object.freeze({
  openai_image: Object.freeze({ id: "openai_image", label: "OpenAI · GPT Image", badge: "API key · image", color: "#10a37f", key: "openai" }),
  gemini_image: Object.freeze({ id: "gemini_image", label: "Gemini API · Image", badge: "API key · image", color: "#4285f4", key: "gemini" }),
});

/** v2.8.4: tools on this PC. No key, no seat and no limit; only offered while the server says they are ready. */
export const LOCAL_TOOL_OPTIONS = Object.freeze({
  local_image: Object.freeze({ id: "local_image", kind: "local_image", label: "Local GPU · Image", badge: "Local · Unlimited", color: "#f5b942" }),
});
/** Every image generator that is no seat (API key or local tool) by id, or null. */
export const imageToolOption = (id) => (Object.hasOwn(API_OPTIONS, id) ? API_OPTIONS[id] : Object.hasOwn(LOCAL_TOOL_OPTIONS, id) ? LOCAL_TOOL_OPTIONS[id] : null);

/**
 * The capability registry. `seats` = [providerId, short badge] in display order ("local:*" = every custom local server).
 * `apis` = API-key options (image generation only). `localTools` = tools on this PC (v2.8.4). `web: true` = the routed run gets live web tools.
 */
export const CAPABILITIES = Object.freeze({
  youtube: Object.freeze({
    id: "youtube", label: "YouTube video", title: "Choose model for YouTube Video", icon: "▶",
    seats: Object.freeze([["gemini", "native YouTube understanding"]]), apis: Object.freeze([]), web: true,
  }),
  video_audio: Object.freeze({
    id: "video_audio", label: "Video / Audio analysis", title: "Choose model for Video / Audio", icon: "🎞",
    seats: Object.freeze([["gemini", "native video / audio read_file"], ["codex", "native audio / video (GPT-6.3 Astra)"]]), apis: Object.freeze([]),
  }),
  pdf_vision: Object.freeze({
    id: "pdf_vision", label: "PDF analysis", title: "Choose model for PDF Analysis", icon: "📄",
    seats: Object.freeze([["gemini", "native PDF vision"], ["claude", "native PDF reading"], ["gclaude", "native PDF"]]), apis: Object.freeze([]),
  }),
  image_gen: Object.freeze({
    id: "image_gen", label: "Image generation", title: "Choose model for Image Generation", icon: "🎨",
    seats: Object.freeze([["gemini", "built-in image-generator"]]), apis: Object.freeze(["openai_image", "gemini_image"]),
    localTools: Object.freeze(["local_image"]),
  }),
  data_viz: Object.freeze({
    id: "data_viz", label: "Interactive chart / visualization", title: "Choose model for Interactive Chart", icon: "📊",
    seats: Object.freeze([["codex", "native inline charts"], ["gemini", "charts & HTML"], ["claude", "charts & HTML"], ["gclaude", "charts & HTML"], ["copilot", "charts & HTML"], ["qwen", "charts & HTML"], ["opencode", "charts & HTML"], ["ollama", "local"], ["lmstudio", "local"], ["local:*", "local"]]),
    apis: Object.freeze([]),
  }),
  code_review: Object.freeze({
    id: "code_review", label: "Code review / Second opinion", title: "Choose model for Code Review", icon: "🔍",
    seats: Object.freeze([["claude", "code review"], ["fable", "read-only deep review"], ["codex", "code review"], ["gemini", "code review"], ["gclaude", "code review"], ["copilot", "code review"], ["qwen", "code review"], ["aider", "code review"], ["opencode", "code review"], ["ollama", "local"], ["lmstudio", "local"], ["local:*", "local"]]),
    apis: Object.freeze([]),
  }),
  web_research: Object.freeze({
    id: "web_research", label: "Web / Deep Research", title: "Choose model for Web Research", icon: "🌐",
    seats: Object.freeze([["gemini", "Google search_web"], ["claude", "WebSearch & WebFetch"], ["gclaude", "Google search_web"], ["codex", "web search"], ["copilot", "web fetch"], ["qwen", "web search"]]),
    apis: Object.freeze([]), web: true,
  }),
});

/** Detection priority (the first matching capability wins). */
export const CAPABILITY_ORDER = Object.freeze(["youtube", "video_audio", "pdf_vision", "image_gen", "data_viz", "code_review", "web_research"]);
export const CAPABILITY_IDS = CAPABILITY_ORDER;

/** Friendly display names per seat (short, used on the picker + routed pill). */
export const SEAT_NAMES = Object.freeze({
  fable: "Fable 5.2", claude: "Claude Code", gclaude: "Google Claude (agy)", gemini: "Gemini (agy)", codex: "Codex",
  copilot: "GitHub Copilot", qwen: "Qwen Code", aider: "Aider", opencode: "OpenCode", ollama: "Ollama", lmstudio: "LM Studio",
});

const SEAT_COLORS = Object.freeze({
  fable: "#f5b942", claude: "#d97757", gclaude: "#a78bfa", gemini: "#4285f4", codex: "#10a37f", copilot: "#8b949e",
  qwen: "#615ced", aider: "#14b8a6", opencode: "#f97316", ollama: "#e5e7eb", lmstudio: "#6366f1",
});

const OPTION_ID_RE = /^[a-z][a-z0-9_-]{0,31}(?::[A-Za-z0-9_.-]{1,64})?$/;
export const isCapabilityId = (v) => typeof v === "string" && Object.hasOwn(CAPABILITIES, v);
export const isOptionId = (v) => typeof v === "string" && OPTION_ID_RE.test(v);

/** settings.capabilityDefaults: a plain object of { capabilityId: optionId }. Throws on anything else. */
export function normalizeCapabilityDefaults(v) {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) throw new Error("capabilityDefaults must be an object of { capability: optionId }");
  const out = {};
  for (const [k, id] of Object.entries(v)) {
    if (!isCapabilityId(k)) throw new Error(`unknown capability '${String(k).slice(0, 40)}'`);
    if (id === null || id === "") continue; // null / "" = reset that default
    if (!isOptionId(id)) throw new Error(`capabilityDefaults.${k} must be a provider / option id`);
    out[k] = id;
  }
  return out;
}

// ---------------------------------------------------------------- detection

const YT_RE = /(?:\bhttps?:\/\/|(?<![\w./-]))(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^\s<>"')\]]*?\bv=[\w-]{6,}|shorts\/[\w-]{6,})|youtu\.be\/[\w-]{6,})[^\s<>"')\]]*/gi;
const MEDIA_EXT = "mp4|mov|webm|mkv|avi|mp3|wav|m4a|ogg|flac";
const MEDIA_PATH_RE = new RegExp(String.raw`(?:^|[\s"'(\[<])((?![a-z]+://)[^\s"'()<>\[\]]*[\w)-]\.(?:${MEDIA_EXT}))(?=$|[\s"'),.;:!?\]>])`, "gi");
const PDF_PATH_RE = /(?:^|[\s"'(\[<])((?![a-z]+:\/\/)[^\s"'()<>[\]]*[\w)-]\.pdf)(?=$|[\s"'),.;:!?\]>])/gi;
const MEDIA_NAME_RE = new RegExp(String.raw`\.(?:${MEDIA_EXT})$`, "i");

/** Every YouTube URL in the text (in order, de-duplicated). */
export function extractYoutubeUrls(text) {
  const out = [];
  for (const m of String(text || "").matchAll(YT_RE)) {
    let u = m[0].replace(/[.,;:!?]+$/, "");
    // v1.2.26 audit: http:// links are upgraded too (parseYoutubeUrl only accepts https, so they used to fail later)
    u = /^https?:\/\//i.test(u) ? u.replace(/^https?:\/\//i, "https://") : `https://${u}`;
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

const pathsIn = (text, re) => {
  const out = [];
  for (const m of String(text || "").matchAll(re)) { const p = m[1]; if (p && !out.includes(p)) out.push(p); }
  return out;
};
/** Local video / audio file paths mentioned in the text (URLs are ignored). */
export const extractMediaPaths = (text) => pathsIn(text, MEDIA_PATH_RE);
/** Local .pdf paths mentioned in the text (URLs are ignored). */
export const extractPdfPaths = (text) => pathsIn(text, PDF_PATH_RE);

const attNames = (attachments) => (Array.isArray(attachments) ? attachments : []).map((a) => String(a?.path || a?.name || "")).filter(Boolean);

// Image generation: an explicit verb + (optional me / us) + a / an / some / a number + up to 4 describing words + an
// image noun. "the / this / my ..." never match ("make the logo bigger" is a UI tweak), and a code-ish word right after
// the noun ("create an icon component", "render an image tag") is refused.
const IMG_VERB = String.raw`(?:generate|create|make|draw|render|design|paint|produce|illustrate|mock\s+up|sketch)`;
const IMG_NOUN = String.raw`(?:image|picture|photo|photograph|logo|icon|illustration|artwork|concept\s+art|wallpaper|poster|banner|mock-?up|wireframe|(?:ui|ux|design|layout|screen|page|settings|options)\s+(?:mock|mock-?up|concept|draft))s?`;
const IMG_FILLER = String.raw`(?:(?!(?:the|this|that|these|those|my|our|your|its|their)\b)[a-z0-9'-]+\s+){0,4}?`;
const IMG_CODE_AFTER = String.raw`(?!\s*(?:component|components|button|buttons|class|element|elements|tag|tags|prop|props|field|file\s+upload|upload|uploader|loader|cache|carousel|slider|gallery|viewer|picker|placeholder|sprite|font|set\s+in|library|css|style|styles|url|urls|path|paths|src|attribute|widget|module|function|endpoint|api|route|handler|grid|list|table|row|column|container|wrapper|data|server|fetch|response|service|client|store|db|database|object|test|tests|http|backend|for\s+the\s+(?:button|nav|navbar|header|footer|sidebar|menu|toolbar)|in\s+(?:react|vue|svelte|angular|css|html|the\s+(?:dom|ui|app|code|component))))`;
// Without a / an / some / a number / me, the noun must be followed by "of" ("generate image of a fox"), so "render
// images lazily" or "make images smaller" never match.
const IMAGE_GEN_RE = new RegExp(String.raw`\b${IMG_VERB}\s+(?:(?:(?:me|us)\s+)?(?:an?|some|\d+)\s+${IMG_FILLER}${IMG_NOUN}\b${IMG_CODE_AFTER}|(?:me|us)\s+${IMG_FILLER}${IMG_NOUN}\b${IMG_CODE_AFTER}|${IMG_FILLER}${IMG_NOUN}\s+of\b)`, "i");

const DATA_VIZ_RE = /\b(?:plot\s+(?:a|an|the|this|my|some)?\s*(?:chart|graph|histogram|scatter\s*plot)|(?:make|create|build|generate)\s+(?:me\s+)?(?:an?\s+|the\s+)?interactive\s+(?:chart|graph|dashboard|visuali[sz]ation)|(?:make|create|build|generate)\s+(?:me\s+)?(?:an?\s+)(?:bar\s+|line\s+|pie\s+)?(?:chart|graph)\s+(?:of|from|for|showing)\b|visuali[sz]e\s+(?:this|the|my|our|these)\s+(?:data|dataset|numbers|results|csv)|draw\s+(?:me\s+)?(?:an?\s+)(?:bar\s+|line\s+|pie\s+)?(?:chart|graph)\s+(?:of|from|for|showing))/i;
const CODE_REVIEW_RE = /\b(?:give\s+me\s+a\s+second\s+opinion|(?:a\s+)?second\s+opinion\s+on|review\s+my\s+(?:code|changes|diff|pr|pull\s+request)|code\s+review|audit\s+this\s+(?:pr|pull\s+request))\b/i;
const WEB_RESEARCH_RE = /\b(?:deep\s+research|search\s+the\s+web|web\s+search|search\s+online\s+for|look\s+(?:it\s+|this\s+)?up\s+online|latest\s+news\s+(?:about|on))\b/i;

const stripCode = (text) => String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");

/**
 * Which capabilities does this message need? Returns { ids: [...in priority order], youtubeUrls, mediaPaths, pdfPaths }.
 * attachments: [{ name, path? }] (file names / paths of what was attached to this message).
 */
export function detectCapabilities(text, { attachments = [] } = {}) {
  const raw = String(text || "");
  const prose = stripCode(raw); // fenced / inline code never triggers a capability
  const names = attNames(attachments);
  const youtubeUrls = extractYoutubeUrls(prose);
  const mediaPaths = [...new Set([...names.filter((n) => MEDIA_NAME_RE.test(n)), ...extractMediaPaths(prose)])];
  const pdfPaths = [...new Set([...names.filter((n) => /\.pdf$/i.test(n)), ...extractPdfPaths(prose)])];
  const hit = {
    youtube: youtubeUrls.length > 0,
    video_audio: mediaPaths.length > 0,
    pdf_vision: pdfPaths.length > 0,
    image_gen: IMAGE_GEN_RE.test(prose),
    data_viz: DATA_VIZ_RE.test(prose),
    code_review: CODE_REVIEW_RE.test(prose),
    web_research: WEB_RESEARCH_RE.test(prose),
  };
  return { ids: CAPABILITY_ORDER.filter((id) => hit[id]), youtubeUrls, mediaPaths, pdfPaths };
}

// ---------------------------------------------------------------- v1.2.22 built-in browser intent

// A live web URL or a bare local dev server (localhost:5173, 127.0.0.1:8080).
const BROWSE_URL = String.raw`(?:https?:\/\/[^\s<>"'\x60)\]]+|(?<![\w./@-])(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{2,5})?(?:\/[^\s<>"'\x60)\]]*)?)`;
// An explicit "open / browse / preview / inspect / visit / review / audit ... <url>" (a few filler words allowed between) ...
const BROWSE_VERB_RE = new RegExp(String.raw`\b(?:open(?:\s+up)?|browse(?:\s+to)?|preview|inspect|review|audit|look\s+at|check\s+out|visit|load|navigate\s+to|go\s+to|screenshot|take\s+a\s+screenshot\s+of|pull\s+up|show\s+me)\s+(?:(?:the|my|this|our|page|site|website|web\s+page|url|app|dev\s+server|at|on)\s+){0,3}(${BROWSE_URL})`, "gi");
// ... or "<url> inspect / review / audit / check this out / open this" (same line only, bounded polite fillers) ...
const AFTER_FILLER = String.raw`(?:(?:[-–—:,]|please|pls|can\s+you|could\s+you|would\s+you|and|then|just)[ \t]+){0,4}`;
const AFTER_STRONG = String.raw`(?:inspect|review|audit|browse|preview|visit|screenshot|look[ \t]+at|check[ \t]+out)(?![-\w])`;
const AFTER_WEAK = String.raw`(?:open(?:[ \t]+up)?|read|load|check)[ \t]+(?:this|that|it|them|the[ \t]+(?:page|site|link|url|repo))\b`;
const BROWSE_AFTER_URL_RE = new RegExp(String.raw`(${BROWSE_URL})[)\]>*_"']*[ \t]+${AFTER_FILLER}(?:${AFTER_STRONG}|${AFTER_WEAK})`, "gi");
// ... or any URL plus "in the (built-in) browser" / "visually" anywhere in the message.
const BROWSE_HINT_RE = /\b(?:in\s+(?:the\s+|your\s+|hivemind'?s?\s+)?(?:built[-\s]?in\s+|hivemind\s+|internal\s+)?browser|visually|with\s+the\s+browser)\b/i;
const BROWSE_ANY_URL_RE = new RegExp(BROWSE_URL, "gi");
const NOT_A_PAGE_RE = /\.(?:pdf|mp4|mov|webm|mkv|avi|mp3|wav|m4a|ogg|flac|zip|exe|msi|dmg|7z|tar|gz)(?:[?#]|$)/i;
const isYoutubeUrl = (u) => /^(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com|youtu\.be)(?:[/:?#]|$)/i.test(u);

/**
 * v1.2.22: does this message explicitly ask to open a live web page / localhost dev server in a browser? Returns
 * { url } (raw, not yet validated) or null. YouTube links stay with the `youtube` capability, media / PDF / archive
 * links are not pages, and code blocks never trigger it.
 */
export function detectBrowseIntent(text) {
  const prose = stripCode(text);
  if (!prose.trim()) return null;
  const tidy = (u) => String(u || "").replace(/[.,;:!?*]+$/, "");
  const ok = (u) => u && !isYoutubeUrl(u) && !NOT_A_PAGE_RE.test(u);
  for (const m of prose.matchAll(BROWSE_VERB_RE)) { const u = tidy(m[1]); if (ok(u)) return { url: u }; }
  for (const m of prose.matchAll(BROWSE_AFTER_URL_RE)) { const u = tidy(m[1]); if (ok(u)) return { url: u }; }
  if (BROWSE_HINT_RE.test(prose)) for (const m of prose.matchAll(BROWSE_ANY_URL_RE)) { const u = tidy(m[0]); if (ok(u)) return { url: u }; }
  return null;
}

// ---------------------------------------------------------------- options + routing

// v1.2.21: never offer a BYOK harness that is installed but still waiting for an API key.
const usable = (p) => Boolean(p) && p.available !== false && p.enabled !== false && p.needsApiKey !== true && p.needsSignIn !== true; // v1.2.22: + login CLIs waiting on sign-in
/** Does the message start with a slash command (/o, /n, /council, /skill ...)? */
export const startsWithSlash = (text) => /^\s*\/[A-Za-z]/.test(String(text || ""));

function seatName(p) {
  if (!p) return "";
  if (SEAT_NAMES[p.id]) return SEAT_NAMES[p.id];
  return String(p.short || p.label || p.id).replace(/\s*\(local\)$/i, "") || p.id;
}

/**
 * Every option for one capability that is usable right now: installed / reachable, switched on, and (for API options)
 * with its key configured. Each: { id, kind: "seat" | "api" | "local_image", providerId, label, badge, color, save }.
 * keys: { openai: boolean, gemini: boolean }. localImage: the generator on this PC is ready (localImageLabel names its model).
 */
export function capabilityOptions(capability, { providers = {}, keys = {}, localImage = false, localImageLabel = null, nanoBananaCoolingDown = false } = {}) {
  const cap = CAPABILITIES[capability];
  if (!cap) return [];
  const provs = providers && typeof providers === "object" ? providers : {};
  const out = [];
  const add = (p, badge) => {
    if (!usable(p) || out.some((o) => o.id === p.id)) return;
    out.push({ id: p.id, kind: "seat", providerId: p.id, label: seatName(p), badge, color: SEAT_COLORS[p.id] || (p.tier === "local" ? SEAT_COLORS.ollama : "#9aa0a6"), save: p.prio === "save", local: p.tier === "local", ...(capability === "image_gen" && p.id === "gemini" && nanoBananaCoolingDown === true ? { coolingDown: true } : {}) });
  };
  for (const [id, badge] of cap.seats) {
    if (id === "local:*") { for (const p of Object.values(provs)) if (p && typeof p.id === "string" && p.id.startsWith("local:") && p.tier === "local") add(p, badge); continue; }
    add(provs[id], badge);
  }
  // image_gen through Antigravity needs agy itself, i.e. the gemini seat - already covered by `seats`.
  for (const apiId of cap.apis) {
    const a = API_OPTIONS[apiId];
    if (keys?.[a.key] === true) out.push({ id: a.id, kind: "api", providerId: null, label: a.label, badge: a.badge, color: a.color, save: false, local: false });
  }
  for (const toolId of cap.localTools || []) {
    const t = LOCAL_TOOL_OPTIONS[toolId];
    if (toolId === "local_image" && localImage === true) out.push({ id: t.id, kind: t.kind, providerId: null, label: t.label, badge: localImageLabel ? `${t.badge} · ${clip(localImageLabel, 40)}` : t.badge, color: t.color, save: false, local: true });
  }
  return out;
}

const routeOf = (capability, option, reason, extra = {}) => ({
  action: "auto", capability, label: CAPABILITIES[capability].label, optionId: option.id, kind: option.kind,
  providerId: option.providerId, providerLabel: option.label, badge: option.badge, saveOverride: option.save === true, reason, ...extra,
});

/**
 * Decide how to route one message.
 *  { action: "none", reason }                         - send normally (Queen Bee / pinned model).
 *  { action: "auto", capability, optionId, providerId, providerLabel, reason, ... } - route without asking.
 *  { action: "pick", capability, label, title, prompt, options, saveOverridePrompt } - ask with an inline card.
 * ctx: { text, attachments, providers (router-state shape: prio / available / enabled), settings: { smartRouting,
 *        capabilityDefaults }, directModel, keys: { openai, gemini }, webToggle (🌐 / 🔬 already on) }.
 */
export function resolveCapabilityRoute({ text = "", attachments = [], providers = {}, settings = {}, directModel = null, keys = {}, webToggle = false, localImage = false, localImageLabel = null, nanoBananaCoolingDown = false } = {}) {
  if (settings?.smartRouting === false) return { action: "none", reason: "smart routing off" };
  if (startsWithSlash(text)) return { action: "none", reason: "slash command" };
  if (directModel) return { action: "none", reason: "direct model pinned" };
  const det = detectCapabilities(text, { attachments });
  const ids = det.ids.filter((id) => !(webToggle && id === "web_research"));
  const extra = { youtubeUrls: det.youtubeUrls, mediaPaths: det.mediaPaths, pdfPaths: det.pdfPaths };
  for (const capability of ids) {
    const options = capabilityOptions(capability, { providers, keys, localImage, localImageLabel, nanoBananaCoolingDown });
    if (!options.length) continue; // nothing installed for it: try the next match, else send normally
    const cap = CAPABILITIES[capability];
    let open = options.filter((o) => !o.save);
    // v2.8.4: while Nano Banana cools down, Gemini is no automatic choice as long as something else can make the picture
    const resting = open.find((o) => o.coolingDown) || null;
    if (resting && open.length > 1) open = open.filter((o) => o !== resting);
    const savedId = normalizeSafe(settings?.capabilityDefaults)[capability];
    const saved = savedId ? open.find((o) => o.id === savedId) : null;
    if (saved) return routeOf(capability, saved, `your saved default for ${cap.label}`, extra);
    // v2.8.4: ...and the free generator on this PC takes over at once, without a card and never on a paid key
    const local = resting && open.find((o) => o.id === "local_image");
    if (local) return routeOf(capability, local, `Nano Banana (${resting.label}) is cooling down, so ${local.label} makes this picture`, extra);
    // v2.8.4: the saved default cannot run and only a paid key is left: that is the user's decision, never an automatic one
    const lost = savedId && open.length && open.every((o) => o.kind === "api") ? imageToolOption(savedId)?.label || (providers?.[savedId] ? seatName(providers[savedId]) : savedId) : null;
    if (lost && !resting) return { action: "pick", capability, label: cap.label, title: cap.title, icon: cap.icon, prompt: `Your default for ${cap.label.toLowerCase()} (${lost}) is not available right now. ${open.length === 1 ? `${open[0].label} is billed to your API key. Use it for this message?` : "These services are billed to your API keys. Use one for this message?"}`, options: open, saveOverridePrompt: false, ...extra };
    if (open.length === 1 && !(resting && open[0].kind === "api")) return routeOf(capability, open[0], `only ${open[0].label} has ${cap.label}`, extra);
    if (open.length >= 2 || resting) {
      if (resting && !open.includes(resting)) open = [...open, { ...resting, badge: `${resting.badge} · cooling down` }]; // still there for an explicit choice
      return { action: "pick", capability, label: cap.label, title: cap.title, icon: cap.icon, prompt: `${open.length} models can handle ${cap.label.toLowerCase()} - pick one for this message.`, options: open, saveOverridePrompt: false, ...extra };
    }
    // every option is on SAVE: never bypass silently - ask once (and never remember the answer)
    return {
      action: "pick", capability, label: cap.label, title: cap.title, icon: cap.icon, saveOverridePrompt: true,
      prompt: `${options.map((o) => o.label).join(" / ")} ${options.length === 1 ? "is" : "are"} on SAVE. Use ${options.length === 1 ? "it" : "one"} for this message only, or continue with the default chat.`,
      options: options.map((o) => ({ ...o, actionLabel: `Use ${o.label} (currently SAVE) for this message` })),
      bypassLabel: "Continue with default chat", ...extra,
    };
  }
  return { action: "none", reason: ids.length ? "no installed model has that capability" : "no capability matched" };
}

function normalizeSafe(v) { try { return normalizeCapabilityDefaults(v); } catch { return {}; } }

/**
 * Validate an explicit inline-card choice ({ capability, optionId }) against what is usable right now. Returns an
 * "auto"-shaped route (saveOverride: true when the user picked a SAVE seat on purpose) or throws a 400 error.
 */
export function resolveCapabilityChoice(choice, { text = "", attachments = [], providers = {}, keys = {}, localImage = false, localImageLabel = null, nanoBananaCoolingDown = false } = {}) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) throw bad("capabilityChoice must be an object");
  if (!isCapabilityId(choice.capability)) throw bad("capabilityChoice.capability is not a known capability");
  if (!isOptionId(choice.optionId)) throw bad("capabilityChoice.optionId is required");
  const opt = capabilityOptions(choice.capability, { providers, keys, localImage, localImageLabel, nanoBananaCoolingDown }).find((o) => o.id === choice.optionId);
  if (!opt) throw bad(`${String(choice.optionId)} is not available for ${CAPABILITIES[choice.capability].label} right now`);
  const det = detectCapabilities(text, { attachments });
  return routeOf(choice.capability, opt, opt.save ? `you chose ${opt.label} (SAVE overridden for this message)` : `you chose ${opt.label}`, { youtubeUrls: det.youtubeUrls, mediaPaths: det.mediaPaths, pdfPaths: det.pdfPaths });
}

// ---------------------------------------------------------------- prompt prefix

const clip = (s, n) => { const t = String(s || ""); return t.length > n ? `${t.slice(0, n)}…` : t; };

/**
 * The short instruction block put in front of the user's message for a routed turn.
 * opts: { youtubeContext, optionId, youtubeUrls, mediaPaths, pdfPaths }.
 */
export function buildCapabilityPromptPrefix(capability, { youtubeContext = null, optionId = null, youtubeUrls = [], mediaPaths = [], pdfPaths = [] } = {}) {
  const list = (xs) => xs.map((x) => `- ${x}`).join("\n");
  switch (capability) {
    case "youtube": {
      const url = youtubeContext?.url || youtubeUrls[0] || "";
      const yc = youtubeContext?.ok ? youtubeContext : null;
      if (yc && (yc.title || yc.transcript)) {
        const lines = ["## YouTube video (context fetched by Hivemind)", `URL: ${url}`];
        if (yc.title) lines.push(`Title: ${clip(yc.title, 200)}`);
        if (yc.author) lines.push(`Channel: ${clip(yc.author, 120)}`);
        if (yc.transcript) lines.push("Transcript (public captions, may be cut short):", "```text", neutralizeFences(yc.transcript), "```");
        else lines.push("No public transcript was available - use your own YouTube / web tools for the video content if you need it.");
        lines.push("Answer the user's message below using this video.");
        return lines.join("\n");
      }
      return `## YouTube video\nThe user linked ${youtubeUrls.length > 1 ? "these YouTube videos" : "this YouTube video"}:\n${list(youtubeUrls.length ? youtubeUrls : [url])}\nOpen / look it up with your own YouTube and Google search_web tools, then answer the user's message below.`;
    }
    case "video_audio":
      // v1.2.27: Codex (GPT-6.3 Astra) understands audio / video natively but has no tool literally named read_file
      return `## Video / audio file\nRead ${mediaPaths.length > 1 ? "these files" : "this file"} directly ${optionId === "codex" ? "(native audio / video understanding)" : "with your read_file tool (native video / audio understanding)"} before answering:\n${list(mediaPaths.length ? mediaPaths : ["(the attached file)"])}`;
    case "pdf_vision":
      return `## PDF\nRead ${pdfPaths.length > 1 ? "these PDFs" : "this PDF"} directly (native PDF reading - text, tables and figures) before answering:\n${list(pdfPaths.length ? pdfPaths : ["(the attached file)"])}`;
    case "image_gen":
      if (optionId === "gemini" || optionId == null) {
        return "## Image generation\nUse your built-in image-generator subagent to create the image the user describes below. Save it as a .png file and end your reply with the absolute path of the saved .png on its own line, so Hivemind shows it inline. Keep the text reply short.";
      }
      return "## Image generation\nCreate the image the user describes below.";
    case "data_viz":
      return optionId === "codex"
        ? "## Interactive chart\nBuild the chart / visualization the user asks for below with your native inline charts. If you write a file, prefer one self-contained .html file (inline JS / SVG, no CDN) and give its absolute path."
        : "## Interactive chart\nBuild the chart / visualization the user asks for below as one self-contained interactive .html file (inline JS / SVG, no CDN). Give the absolute path of the file in your reply so Hivemind can show it inline.";
    case "code_review":
      return "## Independent code review / second opinion\nYou are a second reviewer. Read the relevant code yourself, then list concrete findings ordered by severity (file:line, what is wrong, a fix). Say clearly what you checked and what looks fine. Do not edit files.";
    case "web_research":
      return "## Live web research\nUse your live web search / fetch tools for this. Check several sources, prefer recent primary ones, and cite every claim with its URL.";
    default: return "";
  }
}

// ---------------------------------------------------------------- YouTube context (read-only, SSRF-safe)

/** The only origin the YouTube lookup ever talks to. */
export const YOUTUBE_ORIGIN = "https://www.youtube.com";
export const YOUTUBE_HOSTS = Object.freeze(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
export const TRANSCRIPT_MAX_CHARS = 12_000;

/** Strict parse: https only, one of YOUTUBE_HOSTS, a plausible video id. Returns { videoId, url } or null. */
export function parseYoutubeUrl(input) {
  let u;
  try { u = new URL(String(input || "")); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  const host = u.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.includes(host)) return null;
  let id = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1] || null;
  else if (u.pathname === "/watch") id = u.searchParams.get("v");
  else { const m = u.pathname.match(/^\/shorts\/([\w-]+)/); id = m ? m[1] : null; }
  if (!id || !/^[\w-]{6,20}$/.test(id)) return null;
  return { videoId: id, url: `${YOUTUBE_ORIGIN}/watch?v=${id}` };
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", nbsp: " " };
const decodeEntities = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e) => {
  if (ENTITIES[e.toLowerCase()] != null) return ENTITIES[e.toLowerCase()];
  const code = e[0] === "#" ? (e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : NaN;
  return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
});

/** Plain text from a caption track body (timedtext XML or json3). */
export function parseTranscript(body) {
  const s = String(body || "").trim();
  if (!s) return "";
  let parts = [];
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s);
      for (const ev of Array.isArray(j.events) ? j.events : []) parts.push((ev.segs || []).map((x) => x?.utf8 || "").join(""));
    } catch { parts = []; }
  } else {
    for (const m of s.matchAll(/<(?:text|p)\b[^>]*>([\s\S]*?)<\/(?:text|p)>/gi)) {
      const strip = (x) => x.replace(/<[^>]*>/g, "");
      parts.push(strip(decodeEntities(strip(decodeEntities(strip(m[1]))))));
    }
  }
  const text = parts.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return text.length > TRANSCRIPT_MAX_CHARS ? `${text.slice(0, TRANSCRIPT_MAX_CHARS)}…` : text;
}

/** The best caption track URL in a watch page (manual English > any English > first), only on a YouTube host. */
export function captionTrackUrl(html) {
  const m = String(html || "").match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*,\s*"(?:audioTracks|translationLanguages|defaultAudioTrackIndex)"/);
  if (!m) return null;
  let tracks;
  try { tracks = JSON.parse(m[1]); } catch { return null; }
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const en = (t) => /^en\b/i.test(String(t?.languageCode || ""));
  const pick = tracks.find((t) => en(t) && t.kind !== "asr") || tracks.find(en) || tracks[0];
  let url;
  try { url = new URL(String(pick?.baseUrl || "").replace(/\\u0026/g, "&"), YOUTUBE_ORIGIN); } catch { return null; }
  if (url.protocol !== "https:" || !["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname.toLowerCase())) return null;
  return url.toString();
}

/** Byte caps on the three untrusted YouTube responses, so a huge or endless body can never balloon memory. */
export const OEMBED_MAX_BYTES = 64 * 1024;
export const WATCH_HTML_MAX_BYTES = 2 * 1024 * 1024;
export const CAPTIONS_MAX_BYTES = 512 * 1024;

/**
 * Reads at most maxBytes of a fetch Response body as UTF-8 text, cancelling the stream once the cap is hit.
 * Falls back to res.text().slice(0, maxBytes) for minimal mock responses without a readable .body.
 */
export async function readBoundedText(res, maxBytes) {
  const cap = Math.max(0, Number(maxBytes) || 0);
  const reader = res?.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (!reader) return String(await res.text()).slice(0, cap);
  const chunks = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, cap - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder("utf-8").decode(buf);
}

/** Breaks up ``` runs in untrusted text so it can't close the ```text fence it is wrapped in. */
export const neutralizeFences = (s) => String(s ?? "").replace(/`{3,}/g, (m) => m.split("").join(" "));

/**
 * Title / channel (oEmbed) and, when public captions exist, a clean transcript (<= ~12 KB) for one YouTube URL.
 * Never throws and never takes longer than timeoutMs: { ok: true, url, videoId, title, author, transcript } or
 * { ok: false, error }. Only ever requests YOUTUBE_ORIGIN (non-YouTube URLs are refused up front).
 */
export async function fetchYoutubeContext(url, { fetchImpl = globalThis.fetch, timeoutMs = 4500 } = {}) {
  const parsed = parseYoutubeUrl(url);
  if (!parsed) return { ok: false, error: "not a YouTube video URL" };
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch unavailable" };
  const ctrl = new AbortController();
  const out = { ok: false, url: parsed.url, videoId: parsed.videoId, title: "", author: "", transcript: "" };
  let timer = null;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => { ctrl.abort(); resolve("timeout"); }, Math.max(1, timeoutMs)); timer.unref?.(); });
  const get = async (u, kind) => {
    const r = await fetchImpl(u, { signal: ctrl.signal, redirect: "error", headers: { accept: kind === "json" ? "application/json" : "text/html,text/xml,*/*", "accept-language": "en" } });
    if (!r || !r.ok) throw new Error(`HTTP ${r?.status ?? "?"}`);
    const text = await readBoundedText(r, kind === "json" ? OEMBED_MAX_BYTES : kind === "captions" ? CAPTIONS_MAX_BYTES : WATCH_HTML_MAX_BYTES);
    return kind === "json" ? JSON.parse(text) : text;
  };
  const work = (async () => {
    try {
      const o = await get(`${YOUTUBE_ORIGIN}/oembed?url=${encodeURIComponent(parsed.url)}&format=json`, "json");
      out.title = clip(String(o?.title || "").trim(), 300); out.author = clip(String(o?.author_name || "").trim(), 160);
      out.ok = Boolean(out.title);
    } catch { /* no oEmbed: keep going, the transcript alone is still useful */ }
    try {
      const page = await get(parsed.url, "text");
      const track = captionTrackUrl(page);
      if (track) { out.transcript = parseTranscript(await get(track, "captions")); if (out.transcript) out.ok = true; }
    } catch { /* no public captions */ }
    return "done";
  })().catch(() => "done");
  const how = await Promise.race([work, deadline]);
  clearTimeout(timer);
  if (how === "timeout") ctrl.abort();
  const result = { ...out };
  if (!result.ok) return { ok: false, url: parsed.url, videoId: parsed.videoId, error: how === "timeout" ? "timed out" : "video details unavailable" };
  return result;
}

// ---------------------------------------------------------------- optional API-key image generation

export const OPENAI_IMAGES_URL = "https://api.openai.com/v1/images/generations";
export const OPENAI_IMAGE_MODEL = "gpt-image-1";
export const GEMINI_IMAGE_MODEL = "gemini-2.5-flash-image";
export const GEMINI_API_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
export const geminiImageUrl = (model = GEMINI_IMAGE_MODEL) => `${GEMINI_API_MODELS_URL}${encodeURIComponent(model)}:generateContent`;

/**
 * Generate one image with an API key (OpenAI Images or the Gemini API). Returns { ok: true, mime, base64, text } or
 * { ok: false, error }. Never throws; the key is only ever sent to the matching official API host.
 * v2.7.0: the caller's signal cancels the request -> { ok: false, cancelled: true, error: "cancelled" }.
 */
export async function generateImageViaApi({ signal = null, ...request } = {}) {
  const cancelled = { ok: false, cancelled: true, error: "cancelled" };
  if (signal?.aborted) return cancelled;
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const r = await requestImage(request, ctrl);
    return signal?.aborted ? cancelled : r;
  } finally { signal?.removeEventListener("abort", stop); }
}
async function requestImage({ optionId, prompt, key, fetchImpl = globalThis.fetch, timeoutMs = 120_000 }, ctrl) {
  if (!key) return { ok: false, error: "no API key configured" };
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch unavailable" };
  const timer = setTimeout(() => ctrl.abort(), timeoutMs); timer.unref?.();
  try {
    if (optionId === "openai_image") {
      const r = await fetchImpl(OPENAI_IMAGES_URL, { method: "POST", signal: ctrl.signal, redirect: "error", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model: OPENAI_IMAGE_MODEL, prompt: String(prompt).slice(0, 4000), n: 1, size: "1024x1024" }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, error: clip(j?.error?.message || `HTTP ${r.status}`, 300) };
      const b64 = j?.data?.[0]?.b64_json;
      return b64 ? { ok: true, mime: "image/png", base64: b64, text: j?.data?.[0]?.revised_prompt || "" } : { ok: false, error: "no image returned" };
    }
    if (optionId === "gemini_image") {
      const r = await fetchImpl(geminiImageUrl(), { method: "POST", signal: ctrl.signal, redirect: "error", headers: { "x-goog-api-key": key, "content-type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: String(prompt).slice(0, 4000) }] }] }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, error: clip(j?.error?.message || `HTTP ${r.status}`, 300) };
      const parts = j?.candidates?.[0]?.content?.parts || [];
      const img = parts.find((p) => p?.inlineData?.data);
      const text = parts.map((p) => p?.text || "").join("").trim();
      return img ? { ok: true, mime: img.inlineData.mimeType || "image/png", base64: img.inlineData.data, text } : { ok: false, error: text ? clip(text, 300) : "no image returned" };
    }
    return { ok: false, error: "unknown image API" };
  } catch (e) {
    return { ok: false, error: ctrl.signal.aborted ? "timed out" : clip(String(e?.message || e), 300) };
  } finally { clearTimeout(timer); }
}
