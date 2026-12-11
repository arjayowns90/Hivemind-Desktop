// v1.2.3 Wave 2: "Export as Markdown" for a chat thread + the zero-flash UI bootstrap injected into index.html.
// Pure functions (unit-tested): no file system, no secrets.

import { cleanStyle } from "./appearance.mjs";
const SPEAKER = { user: "You", assistant: "Queen Bee", queen: "Queen Bee", system: "System", worker: "Worker", tool: "Tool" };

/** Safe download name "<thread-title>.md" (Windows-reserved characters / names removed, at most 80 chars). */
export function markdownFileName(title) {
  let base = String(title ?? "").replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 80).trim();
  if (!base || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = "chat";
  return `${base}.md`;
}

const iso = (ms) => { const d = new Date(Number(ms)); return Number.isFinite(d.getTime()) ? d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC") : ""; };

/** One thread as clean Markdown: title, metadata, then every message with its speaker label and timestamp. */
export function threadToMarkdown(thread, messages, { displayName = "", projectName = "", now = Date.now() } = {}) {
  const t = thread || {};
  const title = String(t.title || "Untitled chat").replace(/[\r\n]+/g, " ");
  const lines = [`# ${title}`, ""];
  const meta = [];
  if (projectName) meta.push(`- **Project:** ${projectName}`);
  if (t.createdAt) meta.push(`- **Created:** ${iso(t.createdAt)}`);
  if (t.importedFrom || t.origin) meta.push(`- **Imported from:** ${t.importedFrom || t.origin}`);
  meta.push(`- **Messages:** ${(messages || []).length}`, `- **Exported:** ${iso(now)} from Hivemind Desktop`);
  lines.push(...meta, "", "---", "");
  for (const m of messages || []) {
    const role = String(m?.role || "system");
    const who = role === "user" && displayName ? displayName : (m?.meta?.worker || m?.meta?.provider ? `${SPEAKER[role] || role} · ${m.meta.worker || m.meta.provider}` : SPEAKER[role] || role);
    lines.push(`### ${who}${m?.at ? ` — ${iso(m.at)}` : ""}`, "", String(m?.text ?? "").replace(/\r\n/g, "\n").trimEnd() || "_(empty message)_", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The public UI subset of settings for the pre-paint bootstrap: style, palette, appearance, layout. Never secrets. */
export function uiBootstrap(settings = {}) {
  const s = settings || {};
  const ap = s.appearance && typeof s.appearance === "object" ? { ...s.appearance } : null;
  return { v: 1, style: cleanStyle(s.style), palette: typeof s.palette === "string" ? s.palette : "obsidian", appearance: ap, layout: s.layout && typeof s.layout === "object" ? s.layout : null };
}

/** JSON safe inside <script type="application/json">: "</" -> "<\/" and "<!--" never appears. */
export const safeScriptJson = (obj) => JSON.stringify(obj).replace(/<\//g, "<\\/").replace(/<!--/g, "\\u003c!--").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** index.html with the bootstrap JSON placed right after <body ...> (before any other markup / script). */
export function injectBootstrap(html, data) {
  const tag = `<script id="hmdBootstrap" type="application/json">${safeScriptJson(data)}</script>`;
  const m = /<body[^>]*>/i.exec(html);
  return m ? `${html.slice(0, m.index + m[0].length)}\n${tag}${html.slice(m.index + m[0].length)}` : html;
}
