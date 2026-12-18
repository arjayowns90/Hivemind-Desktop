// v2.0.0 Phase 2 (Pass 2D): inline diff review comments (Pillar #7) — zero dependencies, XSS-safe.
// A small store of per-line review comments on the Diffs panel, HTML renderers for the inline row / composer / top bar,
// and a click-delegation wiring helper. Every interpolated field goes through `esc`; no inline event handlers.
import { esc as defaultEsc } from "./api.js";

export const DIFF_COMMENT_MAX_TEXT = 4000;
const SIDES = new Set(["old", "new"]);

const pickEsc = (opts) => (typeof opts?.esc === "function" ? opts.esc : defaultEsc);
const normSide = (side) => (SIDES.has(side) ? side : "new");
const oneLine = (s) => String(s ?? "").replace(/[\r\n\t]+/g, " ").trim();

function validText(text) {
  const t = String(text ?? "").trim();
  if (!t) throw new Error("Comment text is required");
  if (t.length > DIFF_COMMENT_MAX_TEXT) throw new Error(`Comment text exceeds ${DIFF_COMMENT_MAX_TEXT} characters`);
  return t;
}
function validFile(file) {
  const f = typeof file === "string" ? file.trim() : "";
  if (!f) throw new Error("Comment file is required");
  return f;
}
function validLine(line) {
  const n = Number(line);
  if (!Number.isInteger(n) || n <= 0) throw new Error("Comment line must be a positive integer");
  return n;
}
function cmp(a, b) {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
function sanitize(c) {
  if (!c || typeof c !== "object") return null;
  try {
    return {
      id: typeof c.id === "string" && c.id ? c.id : null,
      file: validFile(c.file),
      line: validLine(c.line),
      side: normSide(c.side),
      text: validText(c.text),
      snippet: oneLine(c.snippet).slice(0, 500),
      createdAt: Number.isFinite(c.createdAt) ? c.createdAt : 0,
      resolved: c.resolved === true,
    };
  } catch { return null; }
}

/** Create an in-memory (optionally persisted) inline diff comment store. */
export function createDiffCommentStore({ persistKey = null, storage = null } = {}) {
  let items = [];
  let seq = 0;
  let lastTs = 0;
  const nextId = () => `dc_${Date.now().toString(36)}_${(++seq).toString(36)}`;
  const now = () => { const t = Date.now(); lastTs = t > lastTs ? t : lastTs + 1; return lastTs; };
  const persist = () => {
    if (!persistKey || !storage || typeof storage.setItem !== "function") return;
    try { storage.setItem(persistKey, serialize()); } catch { /* quota / private mode — ignore */ }
  };
  const find = (id) => items.find((c) => c.id === id);
  const copy = (c) => ({ ...c });
  const matches = (c, file, includeResolved) => (file == null || c.file === file) && (includeResolved || !c.resolved);

  function add({ file, line, side = "new", text, snippet = "" } = {}) {
    const c = { id: nextId(), file: validFile(file), line: validLine(line), side: normSide(side), text: validText(text), snippet: oneLine(snippet).slice(0, 500), createdAt: now(), resolved: false };
    items.push(c); persist();
    return copy(c);
  }
  function update(id, text) {
    const c = find(id);
    if (!c) throw new Error("Comment not found");
    c.text = validText(text); persist();
    return copy(c);
  }
  function remove(id) {
    const before = items.length;
    items = items.filter((c) => c.id !== id);
    if (items.length === before) return false;
    persist(); return true;
  }
  function resolve(id, resolved = true) {
    const c = find(id);
    if (!c) return null;
    c.resolved = !!resolved; persist();
    return copy(c);
  }
  function clear({ file = null, resolvedOnly = false } = {}) {
    const before = items.length;
    items = items.filter((c) => !((file == null || c.file === file) && (!resolvedOnly || c.resolved)));
    const removed = before - items.length;
    if (removed) persist();
    return removed;
  }
  function list({ file = null, includeResolved = false } = {}) {
    return items.filter((c) => matches(c, file, includeResolved)).sort(cmp).map(copy);
  }
  function count({ file = null, includeResolved = false } = {}) {
    return items.reduce((n, c) => n + (matches(c, file, includeResolved) ? 1 : 0), 0);
  }
  function toPrompt({ intro = "Please address these inline diff review comments:" } = {}) {
    const open = list();
    if (!open.length) return "";
    const out = [String(intro ?? "").trim()].filter(Boolean);
    let cur = null;
    for (const c of open) {
      if (c.file !== cur) { cur = c.file; out.push("", `### ${c.file}`); }
      out.push(`- \`${c.file}:${c.line}\` (${c.side})`);
      if (c.snippet) out.push(`  - Code: \`${c.snippet.replace(/`/g, "'")}\``);
      const lines = c.text.split(/\r?\n/);
      out.push(`  - Comment: ${lines[0]}`, ...lines.slice(1).map((l) => `    ${l}`));
    }
    return out.join("\n").trim() + "\n";
  }
  function serialize() {
    return JSON.stringify(items.slice().sort(cmp));
  }
  function load(raw) {
    let data = raw;
    if (typeof raw === "string") { try { data = JSON.parse(raw); } catch { return false; } }
    if (!Array.isArray(data)) return false;
    const seen = new Set();
    const next = [];
    for (const r of data) {
      const c = sanitize(r);
      if (!c) continue;
      if (!c.id || seen.has(c.id)) c.id = nextId();
      seen.add(c.id);
      if (c.createdAt > lastTs) lastTs = c.createdAt;
      next.push(c);
    }
    items = next;
    return true;
  }

  if (persistKey && storage && typeof storage.getItem === "function") {
    try { const raw = storage.getItem(persistKey); if (raw) load(raw); } catch { /* ignore */ }
  }
  return { add, update, remove, resolve, clear, list, count, toPrompt, serialize, load };
}

/** One compact inline comment row. */
export function diffCommentRowHtml(comment, opts = {}) {
  const e = pickEsc(opts);
  const c = comment || {};
  const side = normSide(c.side);
  const resolved = c.resolved === true;
  const snip = c.snippet ? `<code class="dc-snip">${e(oneLine(c.snippet))}</code>` : "";
  return `<div class="dc-row${resolved ? " resolved" : ""}" data-dc-id="${e(c.id)}">`
    + `<span class="dc-pill" title="${e(c.file)}">${e(side === "old" ? "−" : "+")}${e(c.line)}</span>`
    + `<div class="dc-body">${snip}<div class="dc-text">${e(c.text)}</div></div>`
    + `<span class="dc-acts">`
    + `<button type="button" class="btn ghost sm" data-dc-act="resolve" data-dc-id="${e(c.id)}">${resolved ? "Reopen" : "Resolve"}</button>`
    + `<button type="button" class="btn ghost sm" data-dc-act="delete" data-dc-id="${e(c.id)}">Delete</button>`
    + `</span></div>`;
}

/** Compact inline composer (reply box) anchored to a diff line. */
export function diffCommentComposerHtml({ file, line, side = "new", snippet = "" } = {}, opts = {}) {
  const e = pickEsc(opts);
  const s = normSide(side);
  return `<div class="dc-composer" data-dc-file="${e(file)}" data-dc-line="${e(line)}" data-dc-side="${e(s)}"${snippet ? ` data-dc-snippet="${e(oneLine(snippet).slice(0, 500))}"` : ""}>`
    + `<textarea class="dc-input" rows="2" maxlength="${DIFF_COMMENT_MAX_TEXT}" placeholder="Leave a review comment…" aria-label="${e(`Review comment on ${file ?? ""}:${line ?? ""}`)}"></textarea>`
    + `<div class="dc-acts">`
    + `<button type="button" class="btn sm primary" data-dc-act="save">Save</button>`
    + `<button type="button" class="btn ghost sm" data-dc-act="cancel">Cancel</button>`
    + `</div></div>`;
}

/** Compact top bar badge; empty when there are no comments. */
export function diffCommentBarHtml(count, opts = {}) {
  const e = pickEsc(opts);
  const n = Number.isInteger(Number(count)) && Number(count) > 0 ? Number(count) : 0;
  if (!n) return "";
  return `<div class="dc-bar">`
    + `<span class="dc-count">${e(`${n} review comment${n === 1 ? "" : "s"}`)}</span>`
    + `<button type="button" class="btn sm primary" data-dc-act="send">Send to worker</button>`
    + `<button type="button" class="btn ghost sm" data-dc-act="clear">Clear</button>`
    + `</div>`;
}

/** Wire click delegation on `container`; returns an unwire function. */
export function wireDiffComments(container, store, { onSend, onChange, esc } = {}) {
  if (!container || typeof container.addEventListener !== "function" || !store) return () => {};
  void esc; // renderers take `esc` directly; values from the DOM are only passed to the store / callbacks as plain text
  const changed = (why) => { if (typeof onChange === "function") onChange(why); };
  const handler = (ev) => {
    const btn = ev?.target?.closest?.("[data-dc-act]");
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const act = btn.getAttribute("data-dc-act");
    if (act === "save" || act === "cancel") {
      const box = btn.closest(".dc-composer");
      if (!box) return;
      if (act === "cancel") { box.remove?.(); changed({ type: "cancel" }); return; }
      const ta = box.querySelector("textarea");
      const text = ta ? String(ta.value ?? "") : "";
      if (!text.trim()) { ta?.focus?.(); return; }
      try {
        const c = store.add({ file: box.getAttribute("data-dc-file"), line: Number(box.getAttribute("data-dc-line")), side: box.getAttribute("data-dc-side"), text, snippet: box.getAttribute("data-dc-snippet") || "" });
        box.remove?.();
        changed({ type: "add", comment: c });
      } catch (err) { box.setAttribute?.("data-dc-error", String(err?.message || err)); }
      return;
    }
    if (act === "resolve" || act === "delete") {
      const id = btn.getAttribute("data-dc-id") || btn.closest("[data-dc-id]")?.getAttribute("data-dc-id");
      if (!id) return;
      if (act === "delete") { if (store.remove(id)) changed({ type: "delete", id }); return; }
      const cur = store.list({ includeResolved: true }).find((c) => c.id === id);
      if (cur) { store.resolve(id, !cur.resolved); changed({ type: "resolve", id, resolved: !cur.resolved }); }
      return;
    }
    if (act === "send") {
      const prompt = store.toPrompt();
      if (prompt && typeof onSend === "function") onSend(prompt, store.list());
      return;
    }
    if (act === "clear") { const n = store.clear(); if (n) changed({ type: "clear", removed: n }); }
  };
  container.addEventListener("click", handler);
  return () => container.removeEventListener("click", handler);
}
