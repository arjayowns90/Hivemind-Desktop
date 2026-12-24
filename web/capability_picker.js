// v1.2.18 Wave 4 Smart Capability Routing (client side, pure HTML builders - no DOM access at import time).
//  - capabilityPickerHtml(choice): the inline multiple-choice card shown above the composer when the server answers a
//    send with { needsChoice: true, choice } (one button per model that can handle the capability, "Remember my
//    choice", "Just use normal chat", "Cancel"). SAVE-override prompts never offer "Remember my choice".
//  - routedPillHtml(routed): the "⚡ Routed to Gemini · YouTube video" pill on a routed user message.
//  - capabilityDefaultsRows(defaults): the saved defaults listed in Settings › Smart Capability Routing.
import { esc } from "./api.js";

/** Capability id -> label (mirrors server/capabilities.mjs CAPABILITIES[id].label; a test keeps them in sync). */
export const CAPABILITY_LABELS = Object.freeze({
  youtube: "YouTube video", video_audio: "Video / Audio analysis", pdf_vision: "PDF analysis", image_gen: "Image generation",
  data_viz: "Interactive chart / visualization", code_review: "Code review / Second opinion", web_research: "Web / Deep Research",
});

/** Option id -> display name for saved defaults (seat ids + API-key options). */
export const OPTION_LABELS = Object.freeze({
  fable: "Fable 5.2", claude: "Claude Code", gclaude: "Google Claude (agy)", gemini: "Gemini (agy)", codex: "Codex",
  copilot: "GitHub Copilot", qwen: "Qwen Code", aider: "Aider", opencode: "OpenCode", ollama: "Ollama", lmstudio: "LM Studio",
  openai_image: "OpenAI · GPT Image", gemini_image: "Gemini API · Image", local_image: "Local GPU · Image",
});
export const optionLabel = (id) => OPTION_LABELS[id] || String(id || "").replace(/^local:/, "") || "?";

const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(String(c || "")) ? c : "#9aa0a6");

/** The inline choice card. remember = current state of the "Remember my choice" checkbox. "" when nothing to pick. */
export function capabilityPickerHtml(choice, { remember = false } = {}) {
  const opts = Array.isArray(choice?.options) ? choice.options : [];
  if (!opts.length) return "";
  const saveMode = choice.saveOverridePrompt === true;
  const title = choice.title || `Choose model for ${choice.label || "this message"}`;
  const sub = saveMode
    ? (choice.prompt || "This capability is only available on a model marked SAVE.")
    : (choice.prompt || "Several models can handle this - pick one for this message.");
  const buttons = opts.map((o, i) => `<button type="button" class="cap-opt${saveMode ? " cap-opt-save" : ""}" data-cap-opt="${esc(o.id)}" data-cap-i="${i}" style="--cc:${esc(safeColor(o.color))}">`
    + `<span class="cap-dot" aria-hidden="true"></span><span class="cap-name">${esc(saveMode && o.actionLabel ? o.actionLabel : o.label)}</span>`
    + `${o.badge ? `<span class="cap-badge">${esc(o.badge)}</span>` : ""}${o.save && !saveMode ? `<span class="cap-save">SAVE</span>` : ""}</button>`).join("");
  const rememberRow = saveMode ? "" : `<label class="cap-remember"><input type="checkbox" data-cap-remember ${remember ? "checked" : ""}> Remember my choice</label>`;
  const bypassLabel = saveMode ? (choice.bypassLabel || "Continue with default chat") : "Just use normal chat";
  return `<section class="cap-card${saveMode ? " cap-card-save" : ""}" role="group" aria-label="${esc(title)}" data-capability="${esc(choice.capability || "")}">`
    + `<div class="cap-head"><span class="cap-ico" aria-hidden="true">${esc(choice.icon || "⚡")}</span><span class="cap-title">${esc(title)}</span></div>`
    + `<p class="cap-sub">${esc(sub)}</p>`
    + `<div class="cap-opts">${buttons}</div>`
    + `<div class="cap-foot">${rememberRow}<span class="cap-spacer"></span><button type="button" class="btn sm ghost" data-cap-bypass>${esc(bypassLabel)}</button><button type="button" class="btn sm ghost" data-cap-cancel>Cancel</button></div>`
    + `</section>`;
}

/** Compact "⚡ Routed to X · Capability" pill for a user message carrying meta.routed. "" otherwise. */
export function routedPillHtml(routed) {
  if (!routed || typeof routed !== "object" || !routed.capability) return "";
  const who = routed.providerLabel || optionLabel(routed.providerId);
  const what = routed.label || CAPABILITY_LABELS[routed.capability] || routed.capability;
  const tip = [routed.reason ? `Smart routing: ${routed.reason}` : "Smart capability routing", routed.saveOverride ? "SAVE overridden for this message" : ""].filter(Boolean).join(" · ");
  return `<div class="routed-pill" data-routed="${esc(routed.capability)}" data-tip="${esc(tip)}"><span aria-hidden="true">⚡</span> Routed to ${esc(who)} · ${esc(what)}</div>`;
}

/** Saved "Remember my choice" defaults as [{ capability, label, optionId, optionLabel }], in capability order. */
export function capabilityDefaultsRows(defaults) {
  const d = defaults && typeof defaults === "object" ? defaults : {};
  return Object.keys(CAPABILITY_LABELS).filter((k) => typeof d[k] === "string" && d[k])
    .map((k) => ({ capability: k, label: CAPABILITY_LABELS[k], optionId: d[k], optionLabel: optionLabel(d[k]) }));
}

/**
 * v2.4.2 (M9, CTX-01): where a capability-picker answer goes. The card is pinned to the thread its message was typed in
 * (`p.threadId`, captured BEFORE any await); a thread switch while the card is open never re-routes the message into
 * the newly focused chat. Returns { threadId, ok, switched, reason }: ok = false when the original chat is gone.
 */
export function capPickTarget(p, { currentThreadId = null, threads = null } = {}) {
  const threadId = p && typeof p.threadId === "string" && p.threadId ? p.threadId : null;
  if (!threadId) return { threadId: null, ok: false, switched: false, reason: "no-thread" };
  const exists = !Array.isArray(threads) || threads.some((t) => t && t.id === threadId);
  if (!exists) return { threadId, ok: false, switched: currentThreadId !== threadId, reason: "thread-gone" };
  return { threadId, ok: true, switched: currentThreadId !== threadId, reason: "" };
}
