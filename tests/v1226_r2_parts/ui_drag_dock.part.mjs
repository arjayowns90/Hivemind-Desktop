// v1.2.26 deep audit R2-D: model card drag (web/model_drag.js), merged sidebar model (web/sidebar_tree.js), dock engine
// (web/flex_dock.js) and saved-layout recovery (web/flex_tree.js). Pure Node: the dock runs against a tiny fake DOM that
// is installed on globalThis only for the duration of its test and removed again afterwards.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import * as F from "../../web/flex_tree.js";
import { reorderIds, applyProviderOrder } from "../../web/model_drag.js";
import { buildSidebarModel } from "../../web/sidebar_tree.js";
import { createDock } from "../../web/flex_dock.js";

/** Deterministic PRNG so every run fuzzes the same blobs. */
const prng = (seed) => () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
const PROTO_NAMES = ["valueOf", "hasOwnProperty", "toLocaleString", "propertyIsEnumerable", "toString", "constructor", "__proto__", "isPrototypeOf"];

/** Structural invariants of a renderable tree: valid nodes, unique known panels, sizes finite and positive, something shows. */
function assertRenderable(tree, label) {
  assert.ok(tree && typeof tree === "object", `${label}: a tree`);
  const walk = (n) => {
    if (n.type === "tabs") { assert.ok(n.panels.length > 0 && n.panels.includes(n.active), `${label}: tabs node`); return; }
    assert.ok(["row", "col"].includes(n.type), `${label}: node type`);
    assert.ok(n.children.length >= 2 && n.sizes.length === n.children.length, `${label}: split shape`);
    assert.ok(n.sizes.every((s) => Number.isFinite(s) && s > 0), `${label}: sizes ${JSON.stringify(n.sizes)}`);
    n.children.forEach(walk);
  };
  walk(tree);
  const ids = F.listPanels(tree);
  assert.equal(new Set(ids).size, ids.length, `${label}: duplicate panel ids`);
  assert.ok(ids.every(F.isPanelId), `${label}: unknown panel id`);
  assert.ok(openStacks(tree) > 0, `${label}: nothing on screen (blank dock): ${JSON.stringify(tree)}`);
}
/** Stacks drawn on screen (a collapsed 26 px strip counts, as in the dock engine); the root's own flag never hides it. */
const openStacks = (tree) => { let k = 0; const walk = (n, root) => { if (!root && n.closed) return; if (n.type === "tabs") k++; else n.children.forEach((c) => walk(c, false)); }; walk(tree, true); return k; };

describe("R2-D. model drag + sidebar tree + flex dock: corrupted layouts recover, hostile sidebar data never throws, drag order never loses ids, blur cancels a dock drag", () => {
  // ------------------------------------------------------------------ flex_tree: saved layout recovery
  test("300 random corrupted layout blobs never throw at boot and always yield a valid, visible layout", () => {
    const rnd = prng(2026);
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const junk = () => pick([null, 0, -1, NaN, 1e308, "", "x", "__proto__", [], {}, true, [1, 2], { type: "tabs" }, "chat", "projects"]);
    const size = () => pick([1, 25, 50, 0, -5, NaN, 1e6, 1e9, "30", null, Infinity]);
    let pool = [];
    const panel = () => (rnd() < 0.95 && pool.length ? pool.pop() : pick(["chat:<img>", "__proto__", "chat", junk()])); // rare duplicate / junk id
    const node = (d) => {
      if (d > 3 || pool.length < 4 || rnd() < 0.35) {
        const panels = rnd() < 0.04 ? junk() : Array.from({ length: 1 + Math.floor(rnd() * 3) }, panel);
        return { type: rnd() < 0.95 ? "tabs" : "x", active: Array.isArray(panels) && rnd() < 0.9 ? panels[0] : junk(), panels, ...(rnd() < 0.6 ? { closed: rnd() < 0.95 ? true : junk(), ...(rnd() < 0.5 ? { back: size() } : {}) } : {}), ...(rnd() < 0.1 ? { collapsed: true } : {}), ...(rnd() < 0.1 ? { px: pick([20, 100, 5000, -3]) } : {}) };
      }
      const n = 1 + Math.floor(rnd() * 3);
      return { type: rnd() < 0.95 ? pick(["row", "col"]) : junk(), sizes: rnd() < 0.08 ? junk() : Array.from({ length: n }, () => (rnd() < 0.9 ? pick([10, 25, 50, 70]) : size())), children: Array.from({ length: n }, () => node(d + 1)), ...(rnd() < 0.25 ? { closed: true } : {}) };
    };
    // corruption: every leaf of a (possibly valid) tree docked closed, as a hand-edited / half-written save can leave it
    const dockAll = (n) => { if (n && typeof n === "object" && !Array.isArray(n)) { if (n.type === "tabs") { n.closed = true; delete n.back; delete n.px; if (Array.isArray(n.panels)) n.active = n.panels[0]; } else if (Array.isArray(n.children)) { n.sizes = n.children.map(() => 50); delete n.closed; n.children.forEach(dockAll); } } return n; };
    let customKept = 0; let repaired = 0;
    for (let i = 0; i < 300; i++) {
      const name = rnd() < 0.6 ? pick(["Mine", "Minimalist Gen 1", "Coding Focus"]) : pick(PROTO_NAMES);
      pool = [...F.PANEL_IDS, "projects", "chat:t1", "chat:t2"].sort(() => rnd() - 0.5);
      let blob = { version: pick([1, 2, 3, 4, "4", null, junk()]), locked: junk(), active: rnd() < 0.7 ? name : junk(), profiles: rnd() < 0.1 ? junk() : { [name]: rnd() < 0.3 ? dockAll(node(0)) : node(0), [pick(PROTO_NAMES)]: node(0) }, aspectProfiles: rnd() < 0.2 ? junk() : { standard_16_9: name, [pick(["__proto__", "x"])]: name }, profileOpts: { [name]: { gap: junk(), snapPct: junk(), minSizes: junk() } } };
      const r = rnd();
      if (r < 0.1) { const s = JSON.stringify(blob); try { blob = JSON.parse(s.slice(0, Math.floor(s.length * rnd()))); } catch { blob = s.slice(0, 40); } } // truncated JSON
      else if (r < 0.15) blob = pick([null, [], [blob], 42, "layout", true]);
      let layout; let tree;
      assert.doesNotThrow(() => { layout = F.migrateLayout(blob); tree = F.activeTree(layout); F.profileOptions(layout); }, `blob #${i}`);
      assertRenderable(tree, `blob #${i}`);
      if (Object.keys(layout.profiles).length) customKept++;
      const saved = layout.profiles[layout.active];
      if (saved && !openStacks(F.validateTree(saved))) repaired++; // stored all-docked: must have been re-opened

    }
    assert.ok(customKept > 60, `the fuzz must exercise real saved profiles too (${customKept})`);
    assert.ok(repaired > 5, `the fuzz must include saved all-docked layouts (${repaired})`);
  });

  test("a saved layout whose every pane is docked closed re-opens one pane (no blank dock), a closed split ROOT stops blocking closes", () => {
    const allDocked = { type: "row", sizes: [50, 50], children: [{ type: "tabs", active: "chat", panels: ["chat"], closed: true, back: 50 }, { type: "tabs", active: "threads", panels: ["threads"], closed: true }] };
    const tree = F.activeTree(F.migrateLayout({ version: 4, active: "Mine", profiles: { Mine: allDocked } }));
    assert.deepEqual(F.visiblePanels(tree), ["chat"], "the first pane comes back");
    assert.ok(F.closedPanels(tree).includes("threads"), "the other stays docked (edge tab)");
    const nested = { type: "col", sizes: [30, 70], children: [{ type: "row", sizes: [50, 50], closed: true, children: [{ type: "tabs", panels: ["bees"] }, { type: "tabs", panels: ["models"] }] }, { type: "tabs", panels: ["chat"], closed: true }] };
    assertRenderable(F.activeTree(F.migrateLayout({ version: 4, active: "Mine", profiles: { Mine: nested } })), "nested all-docked");
    const rootClosed = { type: "row", sizes: [30, 30, 40], closed: true, back: 10, children: [{ type: "tabs", panels: ["chat"] }, { type: "tabs", panels: ["threads"] }, { type: "tabs", panels: ["bees"] }] };
    const layout = F.migrateLayout({ version: 4, active: "Mine", profiles: { Mine: rootClosed } });
    assert.equal(F.activeTree(layout).closed, undefined, "the root is never docked");
    const r = F.applyLayoutOp(layout, { kind: "remove", panel: "bees" });
    assert.equal(r.changed, true, `closing one of three open panes must work (was refused: ${r.reason})`);
    assert.deepEqual(F.visiblePanels(r.tree), ["chat", "threads"]);
  });

  test("profile names that are Object.prototype members never throw in activeTree / profileTree / builtinTree", () => {
    for (const n of PROTO_NAMES) {
      assert.doesNotThrow(() => F.builtinTree(n), n);
      assert.equal(F.builtinTree(n), null, `${n} is not a built-in`);
      let t;
      assert.doesNotThrow(() => { t = F.activeTree({ active: n, profiles: {} }); }, `activeTree active=${n}`);
      assert.deepEqual(t, F.builtinTree(F.DEFAULT_PROFILE), `${n}: falls back to the default profile`);
      assert.doesNotThrow(() => F.profileForBucket({ active: n, profiles: {}, aspectProfiles: { standard_16_9: n } }, "standard_16_9"), `bucket ${n}`);
    }
  });

  // ------------------------------------------------------------------ sidebar_tree: hostile / corrupted state
  test("buildSidebarModel: 300 corrupted project / thread lists never throw, every live thread listed exactly once, origins are strings", () => {
    const rnd = prng(77);
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const junk = () => pick([null, undefined, 0, 7, -1, NaN, "", "__proto__", "constructor", [], {}, true, false, '<img src=x onerror=alert(1)>']);
    for (let i = 0; i < 300; i++) {
      const projects = rnd() < 0.08 ? junk() : Array.from({ length: Math.floor(rnd() * 5) }, () => (rnd() < 0.2 ? junk() : { id: pick(["p1", "p2", "__proto__", junk()]), pinned: junk(), name: junk() }));
      const threads = rnd() < 0.08 ? junk() : Array.from({ length: Math.floor(rnd() * 7) }, (_, k) => (rnd() < 0.15 ? junk() : { id: `t${i}_${k}`, title: junk(), projectId: pick(["p1", "p2", "__proto__", junk()]), importedFrom: pick([undefined, undefined, "claude", "__proto__", 5, true, {}, ["codex"]]), archived: rnd() < 0.15, pinned: junk(), updatedAt: junk() }));
      let m;
      assert.doesNotThrow(() => { m = buildSidebarModel({ projects, threads }); }, `case #${i}`);
      for (const origin of m.groups.keys()) {
        assert.equal(typeof origin, "string", `case #${i}: group key must be a string (app.js calls origin.charAt)`);
        assert.doesNotThrow(() => origin.charAt(0).toUpperCase() + origin.slice(1));
      }
      const listed = [...m.folders.flatMap((f) => f.threads), ...m.loose, ...[...m.groups.values()].flat()];
      const live = (Array.isArray(threads) ? threads : []).filter((t) => t && typeof t === "object" && !t.archived);
      assert.equal(listed.length, live.length, `case #${i}: every live thread exactly once`);
      assert.equal(new Set(listed).size, listed.length, `case #${i}: no thread listed twice`);
      assert.equal(new Set(m.folders.map((f) => f.project.id)).size, m.folders.length, `case #${i}: one folder per project id`);
    }
  });

  test("buildSidebarModel: a null project entry and duplicate project ids are tolerated (no crash, no double rows)", () => {
    const threads = [{ id: "a", projectId: "p1", updatedAt: 2 }, { id: "b", importedFrom: 42, updatedAt: 1 }];
    const m = buildSidebarModel({ projects: [null, { id: "p1", name: "One" }, { id: "p1", name: "One again" }, { id: "p2", pinned: true }], threads });
    assert.deepEqual(m.folders.map((f) => f.project.id), ["p2", "p1"]);
    assert.equal(m.folders.find((f) => f.project.id === "p1").project.name, "One", "the first project of an id wins");
    assert.equal(m.nativeCount, 1);
    assert.deepEqual([...m.groups.keys()], ["42"]);
  });

  // ------------------------------------------------------------------ model_drag: reorder never drops / invents ids
  test("reorderIds / applyProviderOrder keep every id (duplicates, unknown and prototype-ish ids included)", () => {
    assert.deepEqual(reorderIds(["a", "b", "a"], "a", null), ["b", "a", "a"], "a duplicated id must not shrink the list");
    assert.deepEqual(reorderIds(["b", "a", "c"], "a", "b"), ["a", "b", "c"], "unique ids: unchanged behaviour");
    const order = applyProviderOrder(["a", "a", "b"], ["a", "a", "b"], "a", null);
    assert.ok(!order.includes(undefined), `no undefined slot in the saved priority order: ${JSON.stringify(order)}`);
    const rnd = prng(5);
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const pool = ["claude", "codex", "gemini", "__proto__", "constructor", "x", "y"];
    const sorted = (a) => [...a].map(String).sort();
    for (let i = 0; i < 300; i++) {
      const all = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => pick(pool));
      const shown = all.filter(() => rnd() < 0.7);
      const dragId = pick([...pool, "ghost", undefined, null]); const before = pick([...pool, "ghost", undefined, null]);
      const r1 = reorderIds(all, dragId, before);
      assert.deepEqual(sorted(r1), sorted(all), `reorderIds #${i} ${JSON.stringify({ all, dragId, before })}`);
      const r2 = applyProviderOrder(all, shown, dragId, before);
      assert.deepEqual(sorted(r2), sorted(all), `applyProviderOrder #${i} ${JSON.stringify({ all, shown, dragId, before })}`);
    }
  });

  // ------------------------------------------------------------------ flex_dock: a drag interrupted by window blur
  describe("flex_dock (fake DOM)", () => {
    const saved = { document: globalThis.document, window: globalThis.window };
    after(() => {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
    });

    class FakeEl {
      constructor(tag) {
        this.tagName = String(tag).toUpperCase(); this.children = []; this.parentElement = null; this.dataset = {}; this.hidden = false;
        this.isConnected = false; this.attrs = {}; this.listeners = {}; this._cls = new Set(); this._html = ""; this._stubs = {};
        this.style = { setProperty() {}, removeProperty() {} };
        const cls = this._cls;
        this.classList = {
          add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), contains: (c) => cls.has(c),
          toggle: (c, on) => { const v = on === undefined ? !cls.has(c) : Boolean(on); if (v) cls.add(c); else cls.delete(c); return v; },
        };
      }
      get className() { return [...this._cls].join(" "); }
      set className(v) { this._cls.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) this._cls.add(c); }
      get innerHTML() { return this._html; }
      set innerHTML(v) { this._html = String(v); this.children = []; this._stubs = {}; }
      get textContent() { return ""; }
      set textContent(v) { this.children = []; }
      get firstElementChild() { return this.children[0] || null; }
      get nextSibling() { const p = this.parentElement; return p ? p.children[p.children.indexOf(this) + 1] || null : null; }
      appendChild(c) { if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.push(c); return c; }
      append(...cs) { for (const c of cs) this.appendChild(c); }
      prepend(...cs) { for (const c of cs.reverse()) { if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.unshift(c); } }
      insertBefore(c, ref) { if (!ref) return this.appendChild(c); if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.splice(this.children.indexOf(ref), 0, c); return c; }
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; return c; }
      remove() { this.parentElement?.removeChild(this); }
      querySelector(sel) { return (this._stubs[sel] ||= new FakeEl("span")); }
      querySelectorAll() { return []; }
      closest() { return null; }
      contains(x) { for (let n = x; n; n = n.parentElement) if (n === this) return true; return false; }
      addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
      removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      getAttribute(k) { return this.attrs[k] ?? null; }
      removeAttribute(k) { delete this.attrs[k]; }
      toggleAttribute(k, on) { if (on) this.attrs[k] = ""; else delete this.attrs[k]; return Boolean(on); }
      getBoundingClientRect() { return { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 }; }
      setPointerCapture() {}
      releasePointerCapture() {}
    }
    const fakeWindow = () => {
      const listeners = {};
      return {
        listeners,
        addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
        removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
        fire(t, e = {}) { for (const fn of [...(listeners[t] || [])]) fn(e); },
      };
    };
    const ev = (x, y, extra = {}) => ({ clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, shiftKey: false, key: "", preventDefault() {}, stopPropagation() {}, ...extra });
    function setup() {
      const body = new FakeEl("body");
      globalThis.document = { body, createElement: (t) => new FakeEl(t), querySelectorAll: () => [], elementFromPoint: () => null };
      globalThis.window = fakeWindow();
      let layout = F.migrateLayout({});
      const commits = [];
      const root = new FakeEl("div"); const store = new FakeEl("div");
      const dock = createDock(root, { store, getLayout: () => layout, commit: (l) => { commits.push(l); layout = l; }, notify() {} });
      dock.render();
      return { dock, body, commits, win: globalThis.window };
    }

    test("control: the fake DOM harness really performs a drop on pointerup (so the blur test below is meaningful)", () => {
      const { dock, body, commits, win } = setup();
      assert.equal(dock.beginDrag("threads", ev(100, 100), new FakeEl("button")), true);
      win.fire("pointermove", ev(500, 5));
      assert.ok(body.classList.contains("dock-dragging"), "drag visuals are on");
      win.fire("pointerup", ev(500, 5, { buttons: 0 }));
      assert.equal(commits.length, 1, "the drop onto the top dock edge commits a layout move");
      assert.equal(body.classList.contains("dock-dragging"), false);
    });

    test("a window blur mid tab-drag (Alt+Tab, capture lost) cancels the drag: no stuck ghost / body class, the next click drops nothing", () => {
      const { dock, body, commits, win } = setup();
      assert.equal(dock.beginDrag("threads", ev(100, 100), new FakeEl("button")), true);
      win.fire("pointermove", ev(500, 5));
      assert.ok(body.classList.contains("dock-dragging"));
      win.fire("blur");
      assert.equal(body.classList.contains("dock-dragging"), false, "body.dock-dragging must not outlive a blur");
      assert.equal(dock.dragging, false, "the drag is over");
      win.fire("pointermove", ev(600, 5, { buttons: 0 }));
      win.fire("pointerup", ev(600, 5, { buttons: 0 }));
      assert.equal(commits.length, 0, "the click after coming back must not move a panel");
      assert.equal(body.classList.contains("dock-dragging"), false);
    });
  });
});
