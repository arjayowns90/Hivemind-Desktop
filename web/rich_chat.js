// v2.0.0 Phase 2 (Pillar #4) - rich chat replies: collapsible long sections + interactive preview cards.
// Pure string helpers (no DOM needed to build HTML) + one tiny delegated wiring function. Everything user-supplied is
// HTML-escaped exactly once; card links accept only http(s), "#fragment" or same-origin "/path" targets.
// GPU/DWM safe: native <details>/<summary> (works with content-visibility: auto and history pagination), no inline
// handlers, no height polling or size observers, no compositor-layer CSS.

const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** Default strict escaper (callers may inject their own `esc`, it must be at least this strict). */
export const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC_MAP[c]);

const FOLD_KINDS = new Set(["section", "code", "table", "list", "quote", "output"]);
const CARD_KINDS = new Set(["file", "link", "diff", "image"]);
const CARD_ICON = { file: "≡", link: "↗", diff: "±", image: "▣" };

/**
 * Wrap long rendered HTML in a native collapsible <details>. Returns `html` unchanged when lineCount <= threshold.
 * The summary shows the escaped title plus "(N lines)".
 */
export function wrapCollapsible(html, { title = "", lineCount = 0, threshold = 24, kind = "section", defaultOpen = false, esc = escHtml } = {}) {
  const body = String(html ?? "");
  const n = Math.max(0, Math.floor(Number(lineCount) || 0));
  const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : 24;
  if (n <= limit) return body;
  const k = FOLD_KINDS.has(kind) ? kind : "section";
  const label = String(title ?? "").trim() || "Show section";
  return `<details class="rc-fold" data-rc-kind="${esc(k)}"${defaultOpen ? " open" : ""}><summary class="rc-fold-sum"><span class="rc-fold-title">${esc(label)}</span> <span class="rc-fold-count">(${n} lines)</span></summary><div class="rc-fold-body">${body}</div></details>`;
}

/**
 * Safe card target: "http(s)://host/..." -> { href, external: true }; "#frag" or same-origin "/path" -> { href, external: false };
 * anything else (javascript:, data:, vbscript:, file://, other schemes, UNC \\server\share, protocol-relative //host,
 * backslashes, control characters) -> null (the card renders without a link).
 */
export function safeCardHref(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/[\u0000-\u001f\u007f\s\\]/.test(s)) return null; // hidden tabs/newlines ("java\tscript:") and any backslash (UNC)
  if (s.startsWith("#")) return { href: s, external: false };
  if (s.startsWith("//")) return null; // protocol-relative / UNC-style
  if (s.startsWith("/")) return { href: s, external: false };
  if (!/^https?:\/\//i.test(s)) return null; // only http(s) schemes; no bare relative words either
  try {
    const u = new URL(s);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return { href: s, external: true };
  } catch { return null; }
}

/** One interactive preview card (file / link / diff / image). All text escaped; unsafe hrefs are dropped. */
export function previewCardHtml({ kind = "file", title = "", subtitle = "", meta = "", href = "", badge = "" } = {}, { esc = escHtml } = {}) {
  const k = CARD_KINDS.has(kind) ? kind : "file";
  const link = safeCardHref(href);
  const inner = `<span class="rc-card-ico" aria-hidden="true">${CARD_ICON[k]}</span>`
    + `<span class="rc-card-main"><span class="rc-card-title">${esc(title)}</span>`
    + (subtitle ? `<span class="rc-card-sub">${esc(subtitle)}</span>` : "")
    + (meta ? `<span class="rc-card-meta">${esc(meta)}</span>` : "")
    + `</span>`
    + (badge ? `<span class="rc-card-badge">${esc(badge)}</span>` : "");
  const attrs = `class="rc-card" data-rc-card="${esc(k)}" data-rc-kind="${esc(k)}"`;
  if (link) {
    const ext = link.external ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<a ${attrs} href="${esc(link.href)}"${ext}>${inner}</a>`;
  }
  return `<div ${attrs} role="button" tabindex="0">${inner}</div>`;
}

/**
 * Delegated listeners on a chat container: onToggle({ details, open, kind }) when a <details class="rc-fold"> opens or
 * closes (so the chat backdrop can re-measure once), onOpenCard({ card, kind, href, event }) when a [data-rc-card] is
 * clicked or activated with Enter / Space. Returns a disposer.
 */
export function wireRichChat(container, { onToggle, onOpenCard } = {}) {
  if (!container || typeof container.addEventListener !== "function") return () => {};
  const onToggleEv = (e) => {
    const d = e.target;
    if (!d || typeof d.matches !== "function" || !d.matches("details.rc-fold")) return;
    onToggle?.({ details: d, open: !!d.open, kind: d.getAttribute("data-rc-kind") || "section" });
  };
  const fireCard = (e) => {
    const card = e.target?.closest?.("[data-rc-card]");
    if (!card || (typeof container.contains === "function" && !container.contains(card))) return;
    onOpenCard?.({ card, kind: card.getAttribute("data-rc-card") || "file", href: card.getAttribute("href") || "", event: e });
  };
  const onKey = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target?.closest?.("[data-rc-card]");
    if (!card || card.tagName === "A") return; // anchors already turn Enter into a click
    e.preventDefault?.();
    fireCard(e);
  };
  container.addEventListener("toggle", onToggleEv, true); // toggle does not bubble: listen in the capture phase
  container.addEventListener("click", fireCard);
  container.addEventListener("keydown", onKey);
  return () => {
    container.removeEventListener("toggle", onToggleEv, true);
    container.removeEventListener("click", fireCard);
    container.removeEventListener("keydown", onKey);
  };
}
