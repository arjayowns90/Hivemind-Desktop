// v1.3.29 unread chat badges: a chat that gets a new message while it is not on screen shows an unread dot in the
// left sidebar (and a count pill on its collapsed project folder / group); opening it clears the dot at once.
// Single source of truth = each thread's saved `unread` flag (the same one "Mark as unread" uses). Only LIVE
// "message" events can set it, so threads loaded on startup are never falsely marked unread.
// Pure node, milliseconds: drives the real web/unread_tracker.js + web/sidebar_tree.js and guards the app.js wiring.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shouldMarkUnread, threadsToMarkRead, isThreadOnScreen, unreadCount, foldedUnreadHtml } from "../web/unread_tracker.js";
import { buildSidebarModel } from "../web/sidebar_tree.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const APP = read("web", "app.js");
const CSS = read("web", "styles.css");

/** A tiny client: the same decisions app.js makes, on plain state (main window, no DOM). */
function client(threads, { active = "a", mainChatVisible = true, panes = [] } = {}) {
  const st = { threads: threads.map((t) => ({ ...t })) };
  const view = { activeThreadId: active, mainChatVisible, paneThreadIds: panes };
  const find = (id) => st.threads.find((t) => t.id === id);
  return {
    st, view,
    message(m) { if (shouldMarkUnread(m, { threads: st.threads, ...view })) find(m.threadId).unread = true; },
    open(id) { view.activeThreadId = id; view.mainChatVisible = true; const t = find(id); if (t) t.unread = false; },
    leaveChat() { view.mainChatVisible = false; },
    returnToChat() { view.mainChatVisible = true; for (const id of threadsToMarkRead({ threads: st.threads, ...view })) find(id).unread = false; },
    /** Sidebar rows as app.js renders them: unread dot on thread rows, count pill on collapsed folders. */
    sidebar(folded = new Set()) {
      const model = buildSidebarModel({ projects: st.projects || [{ id: "p1", name: "Proj" }], threads: st.threads });
      const rows = [];
      for (const { project, threads: ts } of model.folders) {
        const open = !folded.has(project.id);
        rows.push(`<li class="proj-group" data-proj-id="${project.id}">${project.name}${foldedUnreadHtml(ts, { open })}</li>`);
        if (open) rows.push(...ts.map((t) => `<li data-id="${t.id}">${t.unread ? '<span class="unread-dot"></span>' : ""}${t.title}</li>`));
      }
      rows.push(...model.loose.map((t) => `<li data-id="${t.id}">${t.unread ? '<span class="unread-dot"></span>' : ""}${t.title}</li>`));
      return rows.join("\n");
    },
  };
}
const THREADS = [
  { id: "a", title: "Active chat", updatedAt: 3 },
  { id: "b", title: "Background chat", updatedAt: 2 },
  { id: "c", title: "Folder chat", projectId: "p1", updatedAt: 1 },
];
const reply = (threadId, role = "queen") => ({ id: `m-${threadId}-${Math.random()}`, threadId, role, text: "done" });
const rowOf = (html, id) => html.split("\n").find((l) => l.includes(`data-id="${id}"`)) || "";

describe("v1.3.29 unread chat badge", () => {
  test("initial load of existing threads marks nothing unread (only live messages set the flag)", () => {
    const c = client(THREADS);
    assert.equal(unreadCount(c.st.threads), 0);
    assert.doesNotMatch(c.sidebar(), /unread-dot|pg-unread/);
    // a saved flag (user's own "Mark as unread") is kept as-is, never re-derived
    const kept = client([...THREADS.slice(0, 2), { ...THREADS[2], unread: true }]);
    assert.equal(unreadCount(kept.st.threads), 1);
    // the app has no startup seeding path: the flag is only ever set from the live "message" handler
    const sets = [...APP.matchAll(/setThreadUnread\([^)]*,\s*true\)/g)];
    assert.equal(sets.length, 1, "exactly one place may mark a thread unread");
    assert.match(APP, /on\("message", \(m\) => \{\s*if \(insertLiveMessage\(S\.st\?\.messages, m\)\) \{[\s\S]{0,400}?shouldMarkUnread\(m, \{ threads: S\.st\?\.threads, \.\.\.unreadView\(\) \}\)\) setThreadUnread\(m\.threadId, true\)/);
  });

  test("a new message on a background thread marks it unread and renders the dot", () => {
    const c = client(THREADS);
    c.message(reply("b"));
    assert.equal(c.st.threads.find((t) => t.id === "b").unread, true);
    assert.match(rowOf(c.sidebar(), "b"), /class="unread-dot"/);
    assert.doesNotMatch(rowOf(c.sidebar(), "a"), /unread-dot/);
    for (const role of ["worker", "direct", "system", "scout"]) {
      const d = client(THREADS); d.message(reply("b", role));
      assert.equal(d.st.threads[1].unread, true, `${role} message marks unread`);
    }
  });

  test("a new message on the active, visible chat thread does not mark it unread", () => {
    const c = client(THREADS);
    c.message(reply("a"));
    assert.equal(Boolean(c.st.threads[0].unread), false);
    assert.doesNotMatch(c.sidebar(), /unread-dot/);
    // a thread shown in a visible chat pane is on screen too
    const p = client(THREADS, { panes: ["b"] }); p.message(reply("b"));
    assert.equal(Boolean(p.st.threads[1].unread), false);
    // the user's own message never marks anything unread
    const u = client(THREADS); u.message(reply("b", "user"));
    assert.equal(Boolean(u.st.threads[1].unread), false);
    // unknown thread / junk events are ignored
    assert.equal(shouldMarkUnread({ threadId: "zzz", role: "queen" }, { threads: THREADS }), false);
    assert.equal(shouldMarkUnread(null, { threads: THREADS }), false);
  });

  test("on a non-chat view (Browser / Options) the active thread is marked, and cleared on return", () => {
    const c = client(THREADS);
    c.leaveChat();
    c.message(reply("a"));
    assert.equal(c.st.threads[0].unread, true);
    c.returnToChat();
    assert.equal(c.st.threads[0].unread, false);
    assert.equal(isThreadOnScreen("a", { activeThreadId: "a", mainChatVisible: false }), false);
    // wiring: chat panel / chat pane shown again and Options (modal) closing both read what is on screen
    assert.match(APP, /if \(on && \(id === "chat" \|\| isChatPane\(id\)\)\) readThreadsOnScreen\(\);/);
    assert.match(APP, /new MutationObserver\(\(\) => \{ if \(back\.hidden\) readThreadsOnScreen\(\); \}\)/);
    assert.match(APP, /function unreadView\(\) \{[\s\S]{0,200}?modalBack[\s\S]{0,120}?mainChatVisible: false/);
  });

  test("switching to an unread thread clears its badge immediately", () => {
    const c = client(THREADS);
    c.message(reply("b"));
    c.open("b");
    assert.equal(c.st.threads[1].unread, false);
    assert.doesNotMatch(c.sidebar(), /unread-dot/);
    // app.js: cleared locally first (no waiting on the server round trip), AFTER renderChat read the flag for its "new" pill
    const open = APP.match(/function openThread\(id\) \{[\s\S]*?\n\}/)[0];
    assert.match(open, /renderChat\(true\)[\s\S]*setThreadUnread\(id, false\)/);
    const setFn = APP.match(/function setThreadUnread\(id, unread\) \{[\s\S]*?\n\}/)[0];
    assert.match(setFn, /t\.unread = unread; renderSidebar\(\);\s*api\(/, "local flag + sidebar update before the API call");
  });

  test("a collapsed project folder holding an unread thread shows an unread indicator", () => {
    const c = client(THREADS);
    c.message(reply("c"));
    const closed = c.sidebar(new Set(["p1"]));
    assert.match(closed, /data-proj-id="p1">Proj<span class="pg-unread" aria-label="1 unread chat"[^>]*>1<\/span>/);
    assert.doesNotMatch(c.sidebar(), /pg-unread/, "an open folder shows the thread's own dot instead");
    assert.match(rowOf(c.sidebar(), "c"), /unread-dot/);
    assert.equal(foldedUnreadHtml([{ unread: true }, { unread: true }, {}]).includes("2 unread chats"), true);
    // app.js: the real folder row + folded group headers use the same helper
    assert.match(APP, /<span class="li-t">\$\{esc\(p\.name\)\}<\/span>\$\{foldedUnreadHtml\(threads, \{ open \}\)\}/);
    assert.equal((APP.match(/foldedUnreadHtml\(/g) || []).length, 3, "project folder + Hivemind group + imported groups");
  });

  test("styling: static badge only (no animation, will-change or backdrop-filter on the new rules)", () => {
    const rules = CSS.split("\n").filter((l) => /pg-unread|tg-unread|has-unread/.test(l));
    assert.ok(rules.length >= 5, "badge rules present (normal + icon-rail sidebar)");
    for (const r of rules) assert.doesNotMatch(r, /animation|transition|will-change|backdrop-filter|filter:/, r);
    // thread row keeps the dot BEFORE the pin star, the title and the folder button (no overlap)
    assert.match(APP, /\$\{t\.unread \? '<span class="unread-dot" aria-label="Unread"><\/span>' : ""\}\$\{t\.pinned \? '<span class="pin-ico"/);
  });
});
