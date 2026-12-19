// v2.0.0 Integration Pass 4A: web/v2_ui_bridge.js glue for rich chat, tab group chips, Graph | Kanban, diff comments
// and the usage ledger, plus the surgical hooks in web/app.js and web/browser_panel.js.
// Runs on a tiny in-test fake DOM (parser + simple selectors + bubbling events), so it needs no browser.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import os from "node:os";

// ---------------------------------------------------------------- tiny fake DOM
const VOID = new Set(["input", "br", "img", "hr", "meta", "link"]);
const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#96;/g, "`").replace(/&amp;/g, "&");
const encText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const encAttr = (s) => encText(s).replace(/"/g, "&quot;");

class Text {
  constructor(v) { this.nodeType = 3; this.data = v; this.parentNode = null; }
  get textContent() { return this.data; }
  get outerHTML() { return encText(this.data); }
}
class El {
  constructor(tag) {
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.childNodes = []; this.parentNode = null;
    this.listeners = []; const self = this;
    this.classList = {
      contains: (c) => self.cls().includes(c),
      add: (c) => { if (!self.cls().includes(c)) self.setAttribute("class", [...self.cls(), c].join(" ")); },
      remove: (c) => self.setAttribute("class", self.cls().filter((x) => x !== c).join(" ")),
      toggle: (c, on) => { const want = on === undefined ? !self.cls().includes(c) : on; if (want) self.classList.add(c); else self.classList.remove(c); return want; },
    };
    this.style = { setProperty: (k, v) => { self.styleProps[k] = v; } };
    this.styleProps = {};
  }
  cls() { return (this.attrs.get("class") || "").split(/\s+/).filter(Boolean); }
  get className() { return this.attrs.get("class") || ""; }
  set className(v) { this.attrs.set("class", String(v)); }
  get id() { return this.attrs.get("id") || ""; }
  get hidden() { return this.attrs.has("hidden"); }
  set hidden(v) { if (v) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  hasAttribute(n) { return this.attrs.has(n); }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children.at(-1) || null; }
  sib(d) { const p = this.parentNode; if (!p) return null; const k = p.children; return k[k.indexOf(this) + d] || null; }
  get previousElementSibling() { return this.sib(-1); }
  get nextElementSibling() { return this.sib(1); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v) { this.childNodes = []; this.appendChild(new Text(String(v))); }
  get innerHTML() { return this.childNodes.map((c) => c.outerHTML).join(""); }
  set innerHTML(html) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; for (const n of parse(html)) this.appendChild(n); }
  get outerHTML() {
    const a = [...this.attrs].map(([k, v]) => (v === "" ? ` ${k}` : ` ${k}="${encAttr(v)}"`)).join("");
    const t = this.tagName.toLowerCase();
    return VOID.has(t) ? `<${t}${a}>` : `<${t}${a}>${this.innerHTML}</${t}>`;
  }
  detach(n) { if (n.parentNode) { const k = n.parentNode.childNodes; k.splice(k.indexOf(n), 1); n.parentNode = null; } }
  appendChild(n) { this.detach(n); n.parentNode = this; this.childNodes.push(n); return n; }
  append(...ns) { for (const n of ns) this.appendChild(n); }
  insertBefore(n, ref) { if (!ref) return this.appendChild(n); this.detach(n); n.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(ref), 0, n); return n; }
  remove() { this.parentNode?.detach(this); }
  insertAdjacentHTML(pos, html) {
    const nodes = parse(html);
    if (pos === "beforeend") nodes.forEach((n) => this.appendChild(n));
    else if (pos === "afterbegin") { const first = this.childNodes[0] || null; nodes.forEach((n) => this.insertBefore(n, first)); }
    else if (pos === "beforebegin") nodes.forEach((n) => this.parentNode.insertBefore(n, this));
    else if (pos === "afterend") { const p = this.parentNode; const next = p.childNodes[p.childNodes.indexOf(this) + 1] || null; nodes.forEach((n) => p.insertBefore(n, next)); }
  }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  matches(sel) { return sel.split(",").some((s) => matchOne(this, s.trim())); }
  closest(sel) { for (let x = this; x && x.nodeType === 1; x = x.parentNode) if (x.matches(sel)) return x; return null; }
  querySelectorAll(sel) { const out = []; const walk = (e) => { for (const c of e.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture: Boolean(capture) }); }
  removeEventListener(type, fn, capture) { this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === Boolean(capture))); }
  focus() {}
}
function matchOne(el, s) {
  const m = /^([a-z]*)((?:[.#][\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/i.exec(s);
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const p of m[2].match(/[.#][\w-]+|\[[^\]]+\]/g) || []) {
    if (p[0] === ".") { if (!el.cls().includes(p.slice(1))) return false; }
    else if (p[0] === "#") { if (el.id !== p.slice(1)) return false; }
    else { const [, k, v] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(p); if (!el.attrs.has(k) || (v !== undefined && el.attrs.get(k) !== v)) return false; }
  }
  return true;
}
function parse(html) {
  const root = new El("root"); let cur = root;
  const re = /<\/([a-z0-9]+)\s*>|<([a-z0-9]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/gi;
  for (const m of String(html).matchAll(re)) {
    if (m[1]) { let x = cur; while (x !== root && x.tagName !== m[1].toUpperCase()) x = x.parentNode; if (x !== root) cur = x.parentNode; }
    else if (m[2]) {
      const el = new El(m[2]);
      for (const a of m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) el.attrs.set(a[1], a[2] === undefined ? "" : decode(a[2]));
      cur.appendChild(el);
      if (!VOID.has(m[2].toLowerCase())) cur = el;
    } else if (m[4]) cur.appendChild(new Text(decode(m[4])));
  }
  const out = [...root.childNodes]; for (const n of out) n.parentNode = null; return out;
}
function fire(target, type, extra = {}) {
  const path = []; for (let x = target; x; x = x.parentNode) path.push(x);
  let stopped = false;
  const ev = { type, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; }, ...extra };
  for (const x of [...path].reverse()) for (const l of x.listeners) if (l.type === type && l.capture) l.fn(ev);
  for (const x of path) { if (stopped) break; for (const l of x.listeners) if (l.type === type && !l.capture) l.fn(ev); }
  return ev;
}
globalThis.document = { createElement: (t) => new El(t) };
const frag = (html) => { const d = new El("div"); d.innerHTML = html; return d; };
const tick = () => new Promise((r) => setTimeout(r, 0));

const B = await import("../web/v2_ui_bridge.js");
const SRC = readFileSync(new URL("../web/v2_ui_bridge.js", import.meta.url), "utf8");
const APP = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const BROWSER = readFileSync(new URL("../web/browser_panel.js", import.meta.url), "utf8");
const SELF = readFileSync(new URL(import.meta.url), "utf8");

const codeBlock = (lines, lang = "js", extra = "") => `<div class="code-block"><div class="code-head"><span class="code-lang">${lang}</span><button type="button" class="code-copy" data-copy-code>Copy</button></div><pre class="code"><code>${Array.from({ length: lines }, (_, i) => `line ${i}${extra}`).join("\n")}</code></pre></div>`;

// ---------------------------------------------------------------- every helper is a safe no-op on missing / minimal DOM
test("all bridge helpers are safe no-ops on null / plain objects / minimal DOM", () => {
  for (const bad of [null, undefined, {}, "x", 5]) {
    assert.doesNotThrow(() => B.attachRichChat(bad));
    assert.equal(B.enhanceLongBlocks(bad), 0);
    assert.doesNotThrow(() => B.attachTabGroupChips(bad, {}).render());
    assert.doesNotThrow(() => B.attachBoardKanbanToggle(bad, {}).render());
    assert.doesNotThrow(() => B.attachDiffComments(bad, {}).refresh());
    assert.doesNotThrow(() => B.attachUsageLedgerSummary(bad, {}).render());
    assert.doesNotThrow(() => B.refreshDiffComments(bad));
    assert.doesNotThrow(() => B.renderTabGroupChips(bad));
  }
  const empty = new El("section");
  B.attachBoardKanbanToggle(empty, {});
  B.attachDiffComments(empty, {});
  assert.equal(empty.innerHTML, "", "an unbuilt board / diffs panel is left untouched");
});

// ---------------------------------------------------------------- rich chat
test("attachRichChat wires once (WeakSet-style idempotency) and forwards card clicks", () => {
  const list = frag(`<div class="msg"><div class="msg-body"><div class="rc-card" data-rc-card="file" role="button" tabindex="0"><span class="rc-card-title">a.js</span></div></div></div>`);
  const opened = [];
  const h1 = B.attachRichChat(list, { onOpenCard: (i) => opened.push(i.kind) });
  const h2 = B.attachRichChat(list, { onOpenCard: () => opened.push("dup") });
  assert.equal(h1, h2);
  assert.equal(list.listeners.filter((l) => l.type === "click").length, 1, "one delegated click listener");
  fire(list.querySelector(".rc-card-title"), "click");
  assert.deepEqual(opened, ["file"]);
  h1.dispose();
  assert.equal(list.listeners.length, 0);
});

test("enhanceLongBlocks folds only > 40-line blocks, keeps the original node and never double-wraps", () => {
  const list = frag(`<div class="msg"><div class="msg-body">${codeBlock(41)}${codeBlock(40, "py")}</div></div>`);
  const long = list.querySelectorAll(".code-block")[0];
  assert.equal(B.enhanceLongBlocks(list), 1);
  const fold = list.querySelector("details.rc-fold");
  assert.ok(fold && !fold.hasAttribute("open"), "collapsed by default");
  assert.equal(fold.querySelector(".rc-fold-body").firstElementChild, long, "same node moved, markup untouched");
  assert.ok(long.querySelector("[data-copy-code]"), "copy button survives");
  assert.match(fold.querySelector(".rc-fold-count").textContent, /41 lines/);
  assert.equal(B.enhanceLongBlocks(list), 0, "second pass is a no-op");
  assert.equal(list.querySelectorAll("details.rc-fold").length, 1);
});

test("enhanceLongBlocks escapes the summary title and skips worker cards / edit forms", () => {
  const list = frag(`<div class="msg-body">${codeBlock(60, "&lt;img src=x onerror=alert(1)&gt;")}</div><div class="wcard"><pre>${"x\n".repeat(80)}</pre></div><form class="msg-edit-form"><pre>${"y\n".repeat(80)}</pre></form>`);
  assert.equal(B.enhanceLongBlocks(list), 1);
  const html = list.innerHTML;
  assert.ok(!/<img/i.test(html), "no live tag injected via the language label");
  assert.match(list.querySelector(".rc-fold-title").outerHTML, /&lt;img src=x onerror=alert\(1\)&gt; block/);
  assert.equal(list.querySelector(".wcard").querySelector("details"), null);
});

// ---------------------------------------------------------------- tab group chips
test("tab group chips stay hidden and empty until a group exists, then render escaped pills", () => {
  const strip = frag(`<span class="br-strip-grip"></span><div class="br-tablist"></div><button type="button" class="br-newtab">+</button>`);
  const before = strip.children.map((c) => c.className);
  let groups = [];
  const h = B.attachTabGroupChips(strip, { getGroups: () => groups });
  assert.deepEqual(strip.children.slice(0, 3).map((c) => c.className), before, "existing strip children untouched");
  assert.equal(h.host.hidden, true);
  assert.equal(h.host.innerHTML, "");
  assert.equal(h.host.getAttribute("style"), null, "no layout style while empty");
  groups = [{ id: "g1", name: "<b>Docs</b>", color: "teal", collapsed: false, tabIds: ["a"] }];
  B.renderTabGroupChips(strip);
  assert.equal(h.host.hidden, false);
  assert.match(h.host.innerHTML, /class="btg-pill"/);
  assert.ok(!h.host.innerHTML.includes("<b>"), "group name escaped");
  assert.ok(!/overflow-x:\s*(auto|scroll)/.test(h.host.getAttribute("style")));
  assert.equal(B.attachTabGroupChips(strip, {}), h, "idempotent");
  assert.equal(strip.querySelectorAll("[data-v2-tab-groups]").length, 1);
});

test("tab group chips toggle collapse through the v2 store and stop the click reaching the strip", () => {
  const strip = frag(`<div class="br-tablist"></div>`);
  let stripClicks = 0;
  strip.addEventListener("click", () => stripClicks++);
  const h = B.attachTabGroupChips(strip, { storage: null });
  assert.equal(h.host.hidden, true);
  const g = h.store.createGroup({ name: "Work", color: "gold", tabIds: ["t1", "t2"] });
  h.render();
  fire(h.host.querySelector("[data-btg-id]"), "click");
  assert.equal(h.store.listGroups()[0].collapsed, true);
  assert.equal(stripClicks, 0);
  assert.match(h.host.innerHTML, /btg-count">2</);
  h.store.deleteGroup(g.id); h.render();
  assert.equal(h.host.hidden, true);
});

test("tab group chips delegate to the live browser_tabs.js state (single source of truth)", () => {
  let st = { tabs: [{ id: "t1", groupId: "g1" }, { id: "t2", groupId: "g1" }, { id: "t3", groupId: null }], groups: [{ id: "g1", title: "<i>Live</i>", color: "red", collapsed: false }], activeId: "t3" };
  const strip = frag(`<div class="br-tablist"></div>`);
  let stripClicks = 0;
  strip.addEventListener("click", () => stripClicks++);
  const h = B.attachTabGroupChips(strip, { getTabsState: () => st, setTabsState: (n) => { st = n; } });
  assert.equal(h.store, null, "no second hidden store when bound to live state");
  assert.equal(h.host.hidden, false);
  assert.match(h.host.innerHTML, /data-btg-id="g1"/);
  assert.match(h.host.innerHTML, /--btg-color:#f28b82/i, "live palette hex, not a v2 preset");
  assert.ok(!h.host.innerHTML.includes("<i>"), "live title escaped");
  fire(h.host.querySelector("[data-btg-id]"), "click");
  assert.equal(st.groups[0].collapsed, true, "collapse written back through browser_tabs.updateGroup");
  assert.equal(stripClicks, 0);
  assert.match(h.host.innerHTML, /btg-count">2</);
  h.dispose();
});

test("tab group chips never duplicate the strip's own live group pills", () => {
  const st = { tabs: [{ id: "t1", groupId: "g1" }], groups: [{ id: "g1", title: "Docs", color: "blue", collapsed: false }], activeId: "t1" };
  const strip = frag(`<div class="br-tablist"><span data-br-group="g1">Docs</span><span data-br-tab="t1"></span></div>`);
  const h = B.attachTabGroupChips(strip, { getTabsState: () => st });
  assert.equal(h.host.hidden, true);
  assert.equal(h.host.innerHTML, "");
  assert.equal(strip.querySelectorAll("[data-btg-id]").length, 0);
  assert.equal(strip.querySelectorAll("[data-br-group]").length, 1, "exactly one pill per group");
});

// ---------------------------------------------------------------- Graph | Kanban
const boardDom = () => frag(`<div class="board"><div class="graph-wrap"><canvas></canvas><div class="graph-legend"><span>Queen Bee</span></div><div class="graph-head"><div class="hive-seg" role="tablist"><button type="button" data-graph-mode="project">This Project</button></div></div></div><div class="stream"></div></div>`);

test("Kanban toggle defaults to Graph and leaves the graph untouched", () => {
  const el = boardDom();
  const h = B.attachBoardKanbanToggle(el, { getCards: () => [{ id: "1", title: "t", column: "review" }] });
  assert.equal(h.view(), "graph");
  const seg = el.querySelector("[data-v2-board-toggle]");
  assert.equal(seg.querySelector(".on").getAttribute("data-v2-board-view"), "graph");
  const host = el.querySelector("[data-v2-kanban]");
  assert.equal(host.hidden, true);
  assert.equal(host.innerHTML, "");
  assert.ok(el.querySelector("canvas") && el.querySelector("[data-graph-mode]"), "existing graph DOM still there");
  assert.equal(B.attachBoardKanbanToggle(el, {}), h, "idempotent");
  assert.equal(el.querySelectorAll("[data-v2-board-toggle]").length, 1);
  fire(seg.querySelector('[data-v2-board-view="kanban"]'), "click");
  assert.equal(h.view(), "kanban");
  assert.equal(host.hidden, false);
  assert.equal(host.querySelectorAll(".kb-col").length, 5);
  const note = host.querySelector("[data-v2-kanban-view-only]");
  assert.ok(note, "view-only notice rendered in the Kanban view");
  assert.match(note.textContent, /Board view only/);
  assert.match(note.textContent, /does not merge branches/);
  fire(seg.querySelector('[data-v2-board-view="graph"]'), "click");
  assert.equal(host.hidden, true);
});

test("moving a card to Done always requires confirmation; declining or no confirm keeps it put", async () => {
  const el = boardDom();
  const cards = [{ id: "c1", title: "<script>x</script>", column: "review" }];
  const asked = []; const moves = [];
  let answer = false;
  const h = B.attachBoardKanbanToggle(el, { getCards: () => cards, confirm: (t) => { asked.push(t); return answer; }, onMove: (m) => moves.push(m) });
  h.setView("kanban");
  assert.ok(!el.innerHTML.includes("<script>"), "card titles escaped");
  assert.deepEqual(await h.requestMove("c1", "done"), { moved: false, reason: "not confirmed" });
  assert.equal(asked.length, 1);
  assert.equal(asked[0], B.KANBAN_DONE_CONFIRM_TEXT);
  assert.match(asked[0], /only marks the card Done in the local board view/);
  assert.match(asked[0], /does NOT merge code or close any branch/);
  assert.doesNotMatch(asked[0], /^Merge worktree/, "prompt never claims to merge");
  assert.equal(moves.length, 0);
  answer = true;
  const r = await h.requestMove("c1", "done");
  assert.equal(r.moved, true);
  assert.equal(moves[0].action, "mark_done_local", "no merge handler -> honest local-only action");
  assert.equal(moves[0].merged, false);
  assert.ok(el.querySelector('[data-kb-col="done"]').querySelector('[data-kb-id="c1"]'));
  assert.deepEqual(await B.attachBoardKanbanToggle(boardDom(), { getCards: () => cards }).requestMove("c1", "done"), { moved: false, reason: "not confirmed" }, "no confirm handler -> never Done");
  assert.equal((await h.requestMove("c1", "buzzing")).action, "dispatch_via_planwave");
  assert.equal((await h.requestMove("c1", "nowhere")).moved, false);
});

test("workersToKanbanCards maps worker status onto columns", () => {
  const c = B.workersToKanbanCards([{ id: 1, status: "working", task: "a" }, { id: 2, status: "done" }, { id: 3, status: "merged" }, { id: 4, status: "failed" }, null]);
  assert.deepEqual(c.map((x) => x.column), ["buzzing", "review", "done", "backlog"]);
  assert.deepEqual(B.workersToKanbanCards(null), []);
});

test("workersToKanbanCards carries worktree metadata; hasWorktree only for a live unmerged worktree", () => {
  const wt = (extra = {}) => ({ worktree: { branch: "hmd/w1", ownerId: "w1", projectId: "p1" }, ...extra });
  const [live, merged, gone, plain] = B.workersToKanbanCards([
    { id: "w1", status: "done", ...wt() },
    { id: "w2", status: "done", ...wt({ worktreeMergedAt: 1 }) },
    { id: "w3", status: "done", ...wt({ worktreeRemovedAt: 1 }) },
    { id: "w4", status: "done" },
  ]);
  assert.deepEqual({ h: live.hasWorktree, b: live.worktreeBranch, w: live.workerId, p: live.projectId, br: live.branch, c: live.column }, { h: true, b: "hmd/w1", w: "w1", p: "p1", br: "hmd/w1", c: "review" });
  assert.equal(merged.hasWorktree, false); assert.equal(merged.column, "done", "merged worktree shows in Done");
  assert.equal(gone.hasWorktree, false);
  assert.equal(plain.hasWorktree, false); assert.equal(plain.worktreeBranch, ""); assert.equal(plain.workerId, "w4");
});

const wtCard = () => ({ id: "w1", title: "fix", column: "review", branch: "hmd/w1<b>", worktreeBranch: "hmd/w1<b>", hasWorktree: true, workerId: "w1", projectId: "p1" });

test("Case A: worktree card -> confirm names the branch -> onMergeWorktree -> Done + success toast", async () => {
  const el = boardDom(); const cards = [wtCard()];
  const asked = []; const merges = []; const toasts = []; const moves = [];
  const h = B.attachBoardKanbanToggle(el, { getCards: () => cards, confirm: (t) => { asked.push(t); return true; },
    onMergeWorktree: async (c) => { merges.push(c); return { merged: true, into: "main", branch: c.worktreeBranch }; },
    notify: (t, o) => toasts.push({ t, o }), onMove: (m) => moves.push(m) });
  h.setView("kanban");
  assert.equal(el.querySelector("[data-v2-kanban-view-only]").textContent, B.KANBAN_MERGE_LABEL, "header reflects real merge behavior");
  assert.ok(!el.innerHTML.includes("hmd/w1<b>"), "branch pill escaped");
  const r = await h.requestMove("w1", "done");
  assert.deepEqual(r, { moved: true, action: "merge_and_close", merged: true });
  assert.equal(asked[0], B.kanbanMergeConfirmText(cards[0]));
  assert.match(asked[0], /^Merge worktree branch "hmd\/w1<b>" and mark Done\? This will run git merge into your project branch\.$/);
  assert.notEqual(asked[0], B.KANBAN_DONE_CONFIRM_TEXT);
  assert.equal(merges.length, 1); assert.equal(merges[0].workerId, "w1");
  assert.ok(el.querySelector('[data-kb-col="done"]').querySelector('[data-kb-id="w1"]'), "card moved to Done");
  assert.equal(moves[0].merged, true);
  assert.equal(toasts.length, 1); assert.match(toasts[0].t, /Merged "hmd\/w1<b>" into main/); assert.ok(!toasts[0].o?.error);
});

test("Case A: declined confirm never calls onMergeWorktree; no confirm handler never merges", async () => {
  let merges = 0;
  const h = B.attachBoardKanbanToggle(boardDom(), { getCards: () => [wtCard()], confirm: () => false, onMergeWorktree: async () => { merges++; return { merged: true }; } });
  assert.deepEqual(await h.requestMove("w1", "done"), { moved: false, reason: "not confirmed" });
  const h2 = B.attachBoardKanbanToggle(boardDom(), { getCards: () => [wtCard()], onMergeWorktree: async () => { merges++; return { merged: true }; } });
  assert.deepEqual(await h2.requestMove("w1", "done"), { moved: false, reason: "not confirmed" });
  assert.equal(merges, 0);
});

test("Case A: merge conflict / rejection keeps the card in its previous column and never marks Done", async () => {
  for (const mergeImpl of [
    async () => { const e = new Error("merge refused: 2 conflicting file(s)"); e.status = 409; throw e; },
    async () => ({ ok: false, conflict: true, conflicts: ["a.js"] }),
  ]) {
    const el = boardDom(); const toasts = []; const moves = [];
    const h = B.attachBoardKanbanToggle(el, { getCards: () => [wtCard()], confirm: () => true, onMergeWorktree: mergeImpl, notify: (t, o) => toasts.push({ t, o }), onMove: (m) => moves.push(m) });
    h.setView("kanban");
    const r = await h.requestMove("w1", "done");
    assert.equal(r.moved, false); assert.equal(r.reason, "merge failed");
    assert.match(r.error, /conflict/);
    assert.equal(moves.length, 0, "onMove never fires on a failed merge");
    assert.ok(el.querySelector('[data-kb-col="review"]').querySelector('[data-kb-id="w1"]'), "still in Review");
    assert.equal(el.querySelector('[data-kb-col="done"]').querySelector('[data-kb-id="w1"]'), null, "not in Done");
    assert.equal(toasts.length, 1); assert.equal(toasts[0].o.error, true);
    assert.match(toasts[0].t, /kept in Review, nothing discarded/);
  }
});

test("Case B: non-worktree card (or no merge handler) gets the honest local-only confirm", async () => {
  let merges = 0; const asked = [];
  const el = boardDom();
  const h = B.attachBoardKanbanToggle(el, { getCards: () => [{ id: "p1", title: "plain", column: "review" }], confirm: (t) => { asked.push(t); return true; }, onMergeWorktree: async () => { merges++; return { merged: true }; } });
  h.setView("kanban");
  assert.deepEqual(await h.requestMove("p1", "done"), { moved: true, action: "mark_done_local" });
  assert.equal(asked[0], B.KANBAN_DONE_CONFIRM_TEXT); assert.equal(merges, 0);
  assert.ok(el.querySelector('[data-kb-col="done"]').querySelector('[data-kb-id="p1"]'));
  const el2 = boardDom(); const asked2 = [];
  const h2 = B.attachBoardKanbanToggle(el2, { getCards: () => [wtCard()], confirm: (t) => { asked2.push(t); return true; } });
  h2.setView("kanban");
  assert.equal(el2.querySelector("[data-v2-kanban-view-only]").textContent, B.KANBAN_VIEW_ONLY_LABEL);
  assert.deepEqual(await h2.requestMove("w1", "done"), { moved: true, action: "mark_done_local" });
  assert.equal(asked2[0], B.KANBAN_DONE_CONFIRM_TEXT, "worktree card without a handler is honest: local only");
});

test("app.js wires onMergeWorktree to the existing worktree merge route", () => {
  const i = APP.indexOf("attachBoardKanbanToggle($(");
  const call = APP.slice(i, APP.indexOf('console.warn("[v2] kanban toggle"', i));
  assert.match(call, /onMergeWorktree:/);
  assert.ok(call.includes("/worktrees/${enc(card.workerId || card.id)}/merge`, { confirm: true })"), "same route + confirm body as the Diffs Merge button");
  assert.match(call, /refreshState\(\)/);
  assert.doesNotMatch(call, /apiDelete|\?confirm=1/, "never discards from the board");
});

// ---------------------------------------------------------------- diff comments
const diffDom = () => frag(`<div class="diff-view"><pre id="diffPre" class="diff-pre"><span class="dl meta">diff --git a/src/a.js b/src/a.js</span><span class="dl meta">+++ b/src/a.js</span><span class="dl hunk">@@ -10,3 +10,4 @@</span><span class="dl">&nbsp;ctx</span><span class="dl del">-old</span><span class="dl add">+new &lt;tag&gt;</span><span class="dl add">+two</span></pre></div>`);

test("diffLineTargets maps add / del / context rows to file + line + side", () => {
  const el = diffDom();
  const t = B.diffLineTargets(el.querySelector("pre"));
  assert.deepEqual(t.map((x) => [x.file, x.side, x.line]), [["src/a.js", "new", 10], ["src/a.js", "old", 11], ["src/a.js", "new", 11], ["src/a.js", "new", 12]]);
  assert.deepEqual(B.diffLineTargets(null), []);
});

test("diff comments: bar hidden when empty, double-click composer, save renders an escaped row, send hands off the prompt", () => {
  const el = diffDom();
  const sent = [];
  const h = B.attachDiffComments(el, { onSend: (p) => sent.push(p) });
  assert.equal(B.attachDiffComments(el, {}), h, "idempotent");
  const bar = el.querySelector("[data-v2-diff-comments]");
  assert.equal(bar.hidden, true);
  assert.equal(bar.innerHTML, "");
  const addLine = el.querySelectorAll(".dl.add")[0];
  fire(addLine, "dblclick");
  const box = el.querySelector(".dc-composer");
  assert.equal(box.getAttribute("data-dc-line"), "11");
  assert.equal(box.getAttribute("data-dc-file"), "src/a.js");
  box.querySelector("textarea").value = "<img src=x> rename this";
  fire(box.querySelector('[data-dc-act="save"]'), "click");
  assert.equal(el.querySelector(".dc-composer"), null);
  const row = el.querySelector(".dc-row");
  assert.ok(row, "comment row rendered");
  assert.equal(row.previousElementSibling, addLine, "row anchored under its line");
  assert.ok(!/<img/i.test(el.innerHTML));
  assert.equal(bar.hidden, false);
  // diff view re-renders: rows re-anchor exactly once
  el.querySelector("pre").innerHTML = diffDom().querySelector("pre").innerHTML;
  B.refreshDiffComments(el); B.refreshDiffComments(el);
  assert.equal(el.querySelectorAll(".dc-row").length, 1);
  fire(bar.querySelector('[data-dc-act="send"]'), "click");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /src\/a\.js/);
  fire(bar.querySelector('[data-dc-act="clear"]'), "click");
  assert.equal(bar.hidden, true);
  assert.equal(el.querySelectorAll(".dc-row").length, 0);
});

// ---------------------------------------------------------------- usage ledger
const LEDGER = { total: { events: 3, inputTokens: 300, outputTokens: 30, costUsd: 0.5 }, byProject: [{ key: "p1", events: 2, inputTokens: 200, outputTokens: 20, costUsd: 0.4 }, { key: "p2", events: 1, inputTokens: 100, outputTokens: 10, costUsd: 0.1 }] };

test("usage ledger is collapsed (zero height) by default and renders escaped rows on toggle", async () => {
  const usage = frag(`<div class="u-head"><span class="u-chips"></span></div>`);
  const head = usage.querySelector(".u-head");
  const calls = [];
  const h = B.attachUsageLedgerSummary(usage, { toggleIn: head, load: (f) => { calls.push(f); return LEDGER; }, projectNames: () => ({ p1: "<i>Alpha</i>" }) });
  assert.equal(B.attachUsageLedgerSummary(usage, {}), h, "idempotent");
  assert.equal(usage.querySelectorAll("[data-v2-ledger-toggle]").length, 1);
  assert.equal(h.host.hidden, true);
  assert.equal(h.host.innerHTML, "");
  assert.equal(calls.length, 0, "nothing loads while collapsed");
  fire(head.querySelector("[data-v2-ledger-toggle]"), "click");
  await tick(); await tick();
  assert.equal(h.isOpen(), true);
  assert.equal(h.host.hidden, false);
  assert.equal(h.host.querySelectorAll(".ul-row").length, 2);
  assert.ok(!h.host.innerHTML.includes("<i>"), "project names escaped");
  assert.equal(calls[0].range, "7d");
  fire(h.host.querySelector('[data-ul-range="30d"]'), "click");
  await tick(); await tick();
  assert.equal(calls.at(-1).range, "30d");
  await h.setOpen(false);
  assert.equal(h.host.hidden, true);
  assert.equal(h.host.innerHTML, "");
});

test("usage ledger stays hidden when the first load is empty or fails", async () => {
  const usage = new El("div");
  const h = B.attachUsageLedgerSummary(usage, { load: () => ({ total: { events: 0 }, byProject: [] }) });
  await h.setOpen(true);
  assert.equal(h.host.hidden, true);
  const h2 = B.attachUsageLedgerSummary(new El("div"), { load: () => { throw new Error("offline"); } });
  await h2.setOpen(true);
  assert.equal(h2.host.hidden, true);
});

// ---------------------------------------------------------------- hooks + static rules
test("app.js and browser_panel.js hooks are small, guarded and keep the strip markup", () => {
  assert.match(APP, /from "\.\/v2_ui_bridge\.js"/);
  for (const fn of ["attachRichChat(", "enhanceLongBlocks(", "attachBoardKanbanToggle(", "attachDiffComments(", "refreshDiffComments(", "attachUsageLedgerSummary("]) assert.ok(APP.includes(fn), fn);
  assert.equal((APP.match(/v2_ui_bridge|Int 4A/g) || []).length <= 12, true, "hook footprint stays tiny");
  // Beta.2-2: ONE tab-group source of truth — the strip draws browser_tabs.js groups itself; no second v2 pill bar.
  assert.ok(!/attachTabGroupChips|renderTabGroupChips|createTabGroupStore/.test(BROWSER), "browser_panel.js never attaches a duplicate pill bar");
  assert.match(BROWSER, /toggleGroup: \(id\) => setTabs\(T\.updateGroup\(/);
  for (const fn of ["T.updateGroup(tabs, id, { title: v })", "T.updateGroup(tabs, id, { color: c })", "T.ungroup(tabs, id)"]) assert.ok(BROWSER.includes(fn), fn);
  assert.match(BROWSER, /tabsStripEl\.className = "br-tabs";/);
  assert.match(BROWSER, /<span class="br-strip-grip"|createTabStrip\(tabsStripEl/);
});

test("bridge source obeys the GPU / markup rules", () => {
  assert.ok(!/backdrop-filter|will-change|transition:\s*all/i.test(SRC));
  assert.ok(!/overflow-x:\s*(auto|scroll)/i.test(SRC));
  assert.ok(!/\son[a-z]+=/i.test(SRC.replace(/\/\/.*$/gm, "")), "no inline on*= handlers");
  assert.ok(!/\$\{(?!esc\()/.test(SRC.match(/`<[^`]*`/g)?.join("") || ""), "every interpolation in built markup goes through esc()");
});

test("privacy: no personal names, user paths or drive letters", () => {
  const user = (() => { try { return os.userInfo().username; } catch { return ""; } })();
  for (const [name, text] of [["bridge", SRC], ["test", SELF]]) {
    assert.ok(!/(?<![\w-])[A-Za-z]:[\\/]+[A-Za-z]/.test(text), `${name}: drive letter path`);
    assert.ok(!/[\\/]Users[\\/]|\/home\//i.test(text), `${name}: user home path`);
    if (user && user.length > 2) assert.ok(!new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text), `${name}: local username`);
  }
});
