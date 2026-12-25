// App action cards — a change of Hivemind's own settings that Queen Bee suggested, waiting for the user's click.
// Everything on a card was written by the server (meta.appAction, server/app_actions.mjs); model text never lands here.
// A click sends which card and which button, never a value: the server keeps what it may do (docs/DESIGN_RULES.md ACT-03).
import { esc } from "./shared_utils.js";

/** Finished cards shrink to one line: [icon, tone, fallback text]. */
const DONE = Object.freeze({
  applied: ["✓", "ok", "Applied"], undone: ["↩", "muted", "Undone"], dismissed: ["–", "muted", "Dismissed. Nothing changed."],
  superseded: ["–", "muted", "Replaced by a newer card"], expired: ["–", "muted", "Expired — ask again"],
  failed: ["!", "warn", "Nothing changed"], unclear: ["?", "warn", "The result is unclear"],
});
const button = (decision, label, kind = "") => `<button type="button" class="btn sm ${kind}" data-aac="${decision}">${label}</button>`;
const openButton = (a, label, kind = "") => (a.panel ? `<button type="button" class="btn sm ${kind}" data-aac-open="${esc(a.panel)}">${esc(label)}</button>` : "");
const wrap = (cls, a, m, threadId, inner) => `<div class="msg perm-row"><div class="aac ${cls}" data-aac-id="${esc(a.actionId)}" data-aac-msg="${esc(m.id || "")}" data-aac-thread="${esc(threadId || "")}">${inner}</div></div>`;

/** One action card as in-flow chat content. */
export function appActionCardHtml(m, { threadId = "", now = Date.now() } = {}) {
  const a = m?.meta?.appAction;
  if (!a) return "";
  if (a.tier === "panel")
    return wrap("aac-line", a, m, threadId, `<span class="aac-text"><b>${esc(a.title)}</b> ${esc(a.effect)}</span>${openButton(a, "Open " + a.panelLabel)}`);
  const state = a.state === "pending" && a.expiresAt <= now ? "expired" : a.state;
  if (state !== "pending") {
    const [icon, tone, words] = DONE[state] || DONE.unclear;
    const about = ["dismissed", "superseded", "expired"].includes(state) && !a.receipt ? a.title + ": " : "";
    return wrap(`aac-line aac-${tone}`, a, m, threadId, `<span class="aac-icon" aria-hidden="true">${icon}</span><span class="aac-text">${esc(about)}${esc(a.receipt || words)}${a.note ? ` <small>${esc(a.note)}</small>` : ""}</span>${state === "applied" && a.undo ? button("undo", "Undo") : state === "unclear" ? openButton(a, "Check result") : ""}`);
  }
  return wrap("aac-card", a, m, threadId, `
    <div class="aac-head"><b>${esc(a.title)}</b><span class="aac-pill">Confirm · 1 click</span></div>
    <div class="aac-body"><div class="aac-label">${esc(a.detailLabel)}</div><div class="aac-change">${esc(a.before)} <span aria-label="changes to">→</span> ${esc(a.after)}</div><div class="aac-effect">${esc(a.effect)}</div>${a.note ? `<div class="aac-note">${esc(a.note)}</div>` : ""}</div>
    <div class="aac-actions">${button("dismiss", "Dismiss")}${button("apply", "Apply", "primary")}</div>`);
}

/** The quiet line under a pinned model's answer when the user asked for something only Queen Bee can do. */
export function askQueenHtml(m, { threadId = "" } = {}) {
  const ask = m?.meta?.askQueen;
  if (!ask) return "";
  return `<div class="msg perm-row"><div class="aac aac-ask" data-aac-msg="${esc(m.id || "")}" data-aac-thread="${esc(threadId)}"><span class="aac-text">${ask.used ? "Queen Bee was asked." : esc(m.text)}</span>${ask.used ? "" : '<button type="button" class="btn sm" data-aac-ask>Ask Queen Bee</button>'}</div></div>`;
}

/** What a pane has to redraw for: the state of every card in it. */
export const appCardSig = (m) => (m?.meta?.appAction ? `${m.id}:${m.meta.appAction.actionId}:${m.meta.appAction.state}:${m.meta.appAction.undo}` : m?.meta?.askQueen ? `${m.id}:${m.meta.askQueen.used}` : "");

/** Clicks on the cards. onClick(event) -> true when it was one. */
export function createAppActionCards({ api, toast, refresh, openPanel }) {
  const lock = (card, on) => { for (const b of card.querySelectorAll("button")) b.disabled = on; };
  function send(card, path, body) {
    lock(card, true);
    api(path, body)
      .catch((e) => { toast(e.message, { error: true }); lock(card, false); }) // the server has already redrawn the card if it moved on
      .finally(refresh);
  }
  return {
    onClick(e) {
      const card = e.target.closest?.(".aac");
      const btn = card && e.target.closest("button");
      if (!btn) return false;
      const { aacThread: threadId, aacMsg: messageId, aacId: actionId } = card.dataset;
      if (btn.dataset.aacOpen) openPanel(btn.dataset.aacOpen);
      else if ("aacAsk" in btn.dataset) send(card, `/api/threads/${encodeURIComponent(threadId)}/ask-queen`, { messageId });
      else if (btn.dataset.aac) send(card, "/api/app-actions/respond", { threadId, messageId, actionId, decision: btn.dataset.aac });
      else return false;
      return true;
    },
  };
}
