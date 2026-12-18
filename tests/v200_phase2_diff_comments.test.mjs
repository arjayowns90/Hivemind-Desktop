// v2.0.0 Phase 2 (Pass 2D): inline diff review comments — store, prompt, persistence, escaping, wiring.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDiffCommentStore, diffCommentRowHtml, diffCommentComposerHtml, diffCommentBarHtml, wireDiffComments, DIFF_COMMENT_MAX_TEXT,
} from "../web/diff_comments.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(ROOT, "web", "diff_comments.js"), "utf8");
const HOSTILE_FILE = 'a"><script>x</script>';
const HOSTILE_TEXT = "<img src=x onerror=1>";
const HOSTILE_SNIP = '<svg onload="alert(1)">';
// Real attribute names only: drop quoted attribute values (escaped payloads live there) before scanning tags.
const hasHandlerAttr = (html) => /<[^>]*\son[a-z]+\s*=/i.test(html.replace(/"[^"]*"/g, '""'));

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), _m: m };
}

describe("store CRUD", () => {
  test("add returns a full record", () => {
    const s = createDiffCommentStore();
    const c = s.add({ file: "src/a.js", line: 3, text: "  fix this  ", snippet: "const x = 1;" });
    assert.match(c.id, /^dc_/);
    assert.equal(c.file, "src/a.js"); assert.equal(c.line, 3); assert.equal(c.side, "new");
    assert.equal(c.text, "fix this"); assert.equal(c.snippet, "const x = 1;"); assert.equal(c.resolved, false);
    assert.equal(typeof c.createdAt, "number");
    assert.equal(s.add({ file: "f", line: 1, side: "old", text: "t" }).side, "old");
    assert.equal(s.add({ file: "f", line: 1, side: "bogus", text: "t" }).side, "new");
  });
  test("validation rejects bad input", () => {
    const s = createDiffCommentStore();
    assert.throws(() => s.add({ file: "f", line: 1, text: "   " }), /text/);
    assert.throws(() => s.add({ file: "f", line: 1 }), /text/);
    assert.throws(() => s.add({ file: "f", line: 0, text: "t" }), /line/);
    assert.throws(() => s.add({ file: "f", line: -2, text: "t" }), /line/);
    assert.throws(() => s.add({ file: "f", line: 1.5, text: "t" }), /line/);
    assert.throws(() => s.add({ line: 1, text: "t" }), /file/);
    assert.throws(() => s.add({ file: "  ", line: 1, text: "t" }), /file/);
    assert.throws(() => s.add({ file: "f", line: 1, text: "x".repeat(DIFF_COMMENT_MAX_TEXT + 1) }), /exceeds/);
    assert.equal(s.add({ file: "f", line: 1, text: "x".repeat(DIFF_COMMENT_MAX_TEXT) }).text.length, DIFF_COMMENT_MAX_TEXT);
    assert.equal(s.count(), 1);
  });
  test("update / remove / resolve", () => {
    const s = createDiffCommentStore();
    const c = s.add({ file: "f", line: 1, text: "a" });
    assert.equal(s.update(c.id, " b ").text, "b");
    assert.throws(() => s.update(c.id, ""), /text/);
    assert.throws(() => s.update("nope", "x"), /not found/);
    assert.equal(s.resolve(c.id).resolved, true);
    assert.equal(s.count(), 0); assert.equal(s.count({ includeResolved: true }), 1);
    assert.equal(s.resolve(c.id, false).resolved, false);
    assert.equal(s.resolve("nope"), null);
    assert.equal(s.remove("nope"), false);
    assert.equal(s.remove(c.id), true);
    assert.equal(s.count({ includeResolved: true }), 0);
  });
  test("clear: all / per file / resolved only", () => {
    const s = createDiffCommentStore();
    const a = s.add({ file: "a", line: 1, text: "1" });
    s.add({ file: "a", line: 2, text: "2" });
    s.add({ file: "b", line: 1, text: "3" });
    s.resolve(a.id);
    assert.equal(s.clear({ resolvedOnly: true }), 1);
    assert.equal(s.count({ includeResolved: true }), 2);
    assert.equal(s.clear({ file: "b" }), 1);
    assert.deepEqual(s.list().map((c) => c.text), ["2"]);
    assert.equal(s.clear(), 1);
    assert.equal(s.count({ includeResolved: true }), 0);
  });
  test("list sorting, filters and copies", () => {
    const s = createDiffCommentStore();
    s.add({ file: "z.js", line: 1, text: "z1" });
    s.add({ file: "a.js", line: 10, text: "a10" });
    s.add({ file: "a.js", line: 2, text: "a2-first" });
    s.add({ file: "a.js", line: 2, text: "a2-second" });
    const r = s.add({ file: "a.js", line: 5, text: "a5" });
    s.resolve(r.id);
    assert.deepEqual(s.list().map((c) => c.text), ["a2-first", "a2-second", "a10", "z1"]);
    assert.deepEqual(s.list({ includeResolved: true }).map((c) => c.text), ["a2-first", "a2-second", "a5", "a10", "z1"]);
    assert.deepEqual(s.list({ file: "z.js" }).map((c) => c.text), ["z1"]);
    assert.equal(s.count({ file: "a.js" }), 3);
    assert.equal(s.count({ file: "a.js", includeResolved: true }), 4);
    s.list()[0].text = "mutated";
    assert.equal(s.list()[0].text, "a2-first");
  });
});

describe("toPrompt", () => {
  test("empty when none or all resolved", () => {
    const s = createDiffCommentStore();
    assert.equal(s.toPrompt(), "");
    const c = s.add({ file: "f", line: 1, text: "t" });
    s.resolve(c.id);
    assert.equal(s.toPrompt(), "");
  });
  test("groups by sorted file, includes file:line (side), snippet and text; deterministic", () => {
    const s = createDiffCommentStore();
    s.add({ file: "src/b.js", line: 7, side: "old", text: "Why removed?" });
    s.add({ file: "src/a.js", line: 12, text: "Rename this", snippet: "let  tmp = 1;\n" });
    s.add({ file: "src/a.js", line: 3, text: "Line one\nLine two" });
    const done = s.add({ file: "src/c.js", line: 1, text: "resolved one" });
    s.resolve(done.id);
    const p = s.toPrompt();
    assert.equal(p, s.toPrompt());
    assert.ok(p.startsWith("Please address these inline diff review comments:\n"));
    assert.ok(p.indexOf("### src/a.js") < p.indexOf("### src/b.js"));
    assert.ok(p.indexOf("`src/a.js:3` (new)") < p.indexOf("`src/a.js:12` (new)"));
    assert.ok(p.includes("`src/b.js:7` (old)"));
    assert.ok(p.includes("Code: `let  tmp = 1;`"));
    assert.ok(p.includes("Comment: Rename this"));
    assert.ok(p.includes("Comment: Line one\n    Line two"));
    assert.ok(!p.includes("src/c.js") && !p.includes("resolved one"));
    assert.equal((p.match(/^### /gm) || []).length, 2);
    assert.ok(s.toPrompt({ intro: "Fix:" }).startsWith("Fix:\n"));
  });
});

describe("serialize / load", () => {
  test("round-trips and keeps ids, resolved, ordering", () => {
    const s = createDiffCommentStore();
    s.add({ file: "b", line: 1, text: "x", snippet: "y" });
    const c = s.add({ file: "a", line: 2, side: "old", text: "z" });
    s.resolve(c.id);
    const t = createDiffCommentStore();
    assert.equal(t.load(s.serialize()), true);
    assert.deepEqual(t.list({ includeResolved: true }), s.list({ includeResolved: true }));
    assert.equal(t.serialize(), s.serialize());
  });
  test("ignores corrupt / non-array input without throwing", () => {
    const s = createDiffCommentStore();
    s.add({ file: "f", line: 1, text: "keep" });
    for (const bad of ["{not json", "{}", "null", "42", '"str"', undefined, null, 7, {}]) {
      assert.doesNotThrow(() => s.load(bad));
      assert.equal(s.load(bad), false);
    }
    assert.equal(s.count(), 1);
    assert.equal(s.load(JSON.stringify([null, 5, { file: "", line: 1, text: "t" }, { file: "f", line: -1, text: "t" }, { file: "ok", line: 4, text: "good", id: "k1" }, { file: "ok", line: 5, text: "dup", id: "k1" }])), true);
    const l = s.list();
    assert.deepEqual(l.map((c) => c.text), ["good", "dup"]);
    assert.notEqual(l[0].id, l[1].id);
  });
  test("persists via storage and reloads", () => {
    const storage = memStorage();
    const s = createDiffCommentStore({ persistKey: "hmd.diffComments", storage });
    s.add({ file: "f", line: 1, text: "persist me" });
    assert.ok(storage._m.get("hmd.diffComments").includes("persist me"));
    const t = createDiffCommentStore({ persistKey: "hmd.diffComments", storage });
    assert.equal(t.list()[0].text, "persist me");
    const broken = memStorage(); broken.setItem("k", "{{{");
    assert.doesNotThrow(() => createDiffCommentStore({ persistKey: "k", storage: broken }));
    const throwing = { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); } };
    const u = createDiffCommentStore({ persistKey: "k", storage: throwing });
    assert.doesNotThrow(() => u.add({ file: "f", line: 1, text: "t" }));
  });
});

describe("HTML escaping", () => {
  const assertSafe = (html) => {
    assert.ok(!html.includes("<script"), html);
    assert.ok(!html.includes("<img"), html);
    assert.ok(!html.includes("<svg"), html);
    assert.ok(!hasHandlerAttr(html), html);
    assert.equal((html.match(/</g) || []).length, (html.match(/<\/?(div|span|code|button|textarea)[\s>]/g) || []).length, html);
  };
  test("row escapes file, text, snippet, id", () => {
    const html = diffCommentRowHtml({ id: 'x"><b>', file: HOSTILE_FILE, line: 4, side: "new", text: HOSTILE_TEXT, snippet: HOSTILE_SNIP, resolved: false });
    assertSafe(html);
    assert.ok(html.includes("&lt;img src=x onerror=1&gt;"));
    assert.ok(html.includes("&lt;svg onload=&quot;alert(1)&quot;&gt;"));
    assert.ok(html.includes('title="a&quot;&gt;&lt;script&gt;x&lt;/script&gt;"'));
    assert.ok(html.includes('data-dc-id="x&quot;&gt;&lt;b&gt;"'));
    assert.ok(html.includes('data-dc-act="resolve"') && html.includes('data-dc-act="delete"'));
    assert.ok(html.includes(">Resolve<"));
    assert.ok(diffCommentRowHtml({ id: "a", file: "f", line: 1, text: "t", resolved: true }).includes(">Reopen<"));
  });
  test("composer escapes file, line, side, snippet", () => {
    const html = diffCommentComposerHtml({ file: HOSTILE_FILE, line: '1"><script>', side: "new", snippet: HOSTILE_SNIP });
    assertSafe(html);
    assert.ok(html.includes('data-dc-file="a&quot;&gt;&lt;script&gt;x&lt;/script&gt;"'));
    assert.ok(html.includes('data-dc-line="1&quot;&gt;&lt;script&gt;"'));
    assert.ok(html.includes('data-dc-side="new"'));
    assert.ok(html.includes("<textarea") && html.includes('data-dc-act="save"') && html.includes('data-dc-act="cancel"'));
    assert.ok(diffCommentComposerHtml({ file: "f", line: 2, side: '"><x' }).includes('data-dc-side="new"'));
  });
  test("bar renders count + buttons, empty when 0, safe on hostile count", () => {
    assert.equal(diffCommentBarHtml(0), "");
    assert.equal(diffCommentBarHtml(-3), "");
    assert.equal(diffCommentBarHtml(HOSTILE_TEXT), "");
    const html = diffCommentBarHtml(3);
    assertSafe(html);
    assert.ok(html.includes("3 review comments"));
    assert.ok(diffCommentBarHtml(1).includes("1 review comment<"));
    assert.ok(html.includes(">Send to worker<") && html.includes(">Clear<"));
  });
  test("custom esc is used when supplied", () => {
    const html = diffCommentRowHtml({ id: "i", file: "f", line: 1, text: "t" }, { esc: (s) => `[${s}]` });
    assert.ok(html.includes("[t]"));
  });
  test("no inline event handlers in generated HTML or source", () => {
    const all = [
      diffCommentRowHtml({ id: "i", file: HOSTILE_FILE, line: 1, text: HOSTILE_TEXT, snippet: HOSTILE_SNIP }),
      diffCommentComposerHtml({ file: HOSTILE_FILE, line: 1, snippet: HOSTILE_SNIP }),
      diffCommentBarHtml(5),
    ].join("");
    assert.ok(!hasHandlerAttr(all));
    assert.ok(hasHandlerAttr('<img src=x onerror=1>') && hasHandlerAttr('<b title="x" onclick="y">')); // detector sanity
    assert.ok(!/\sonclick\s*=|\sonerror\s*=/i.test(SRC));
  });
});

// ---- minimal fake DOM for wiring ----
class El {
  constructor(attrs = {}, cls = "") { this.attrs = { ...attrs }; this.cls = cls; this.parent = null; this.children = []; this.value = ""; this.removed = false; }
  add(child) { child.parent = this; this.children.push(child); return child; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  matches(sel) {
    if (sel.startsWith(".")) return this.cls.split(" ").includes(sel.slice(1));
    const m = sel.match(/^\[([a-z-]+)\]$/); if (m) return m[1] in this.attrs;
    return this.cls === sel;
  }
  closest(sel) { let e = this; while (e) { if (e.matches(sel)) return e; e = e.parent; } return null; }
  contains(n) { let e = n; while (e) { if (e === this) return true; e = e.parent; } return false; }
  querySelector(sel) { for (const c of this.children) { if (c.matches(sel)) return c; const r = c.querySelector(sel); if (r) return r; } return null; }
  remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  focus() { this.focused = true; }
}
class Container extends El {
  constructor() { super(); this.handlers = []; }
  addEventListener(t, h) { if (t === "click") this.handlers.push(h); }
  removeEventListener(t, h) { this.handlers = this.handlers.filter((x) => x !== h); }
  click(target) { for (const h of this.handlers) h({ target }); }
}

describe("wireDiffComments", () => {
  test("save / cancel / resolve / delete / send / clear", () => {
    const store = createDiffCommentStore();
    const root = new Container();
    const changes = []; const sent = [];
    const unwire = wireDiffComments(root, store, { onChange: (c) => changes.push(c.type), onSend: (p) => sent.push(p) });

    const box = root.add(new El({ "data-dc-file": HOSTILE_FILE, "data-dc-line": "9", "data-dc-side": "old", "data-dc-snippet": "x()" }, "dc-composer"));
    const ta = box.add(new El({}, "textarea")); ta.cls = "textarea";
    const save = box.add(new El({ "data-dc-act": "save" }));
    root.click(save);
    assert.equal(store.count(), 0); assert.ok(ta.focused); // empty text ignored
    ta.value = HOSTILE_TEXT;
    root.click(save);
    assert.equal(store.count(), 1); assert.ok(box.removed);
    const c = store.list()[0];
    assert.deepEqual([c.file, c.line, c.side, c.text, c.snippet], [HOSTILE_FILE, 9, "old", HOSTILE_TEXT, "x()"]);

    const box2 = root.add(new El({ "data-dc-file": "f", "data-dc-line": "1" }, "dc-composer"));
    root.click(box2.add(new El({ "data-dc-act": "cancel" })));
    assert.ok(box2.removed);

    const row = root.add(new El({ "data-dc-id": c.id }, "dc-row"));
    root.click(row.add(new El({ "data-dc-act": "resolve", "data-dc-id": c.id })));
    assert.equal(store.count(), 0);
    root.click(row.add(new El({ "data-dc-act": "resolve" })));
    assert.equal(store.count(), 1);

    root.click(root.add(new El({ "data-dc-act": "send" })));
    assert.equal(sent.length, 1); assert.ok(sent[0].includes(`${HOSTILE_FILE}:9\` (old)`));

    store.add({ file: "g", line: 2, text: "t" });
    root.click(row.add(new El({ "data-dc-act": "delete", "data-dc-id": c.id })));
    assert.equal(store.count(), 1);
    root.click(root.add(new El({ "data-dc-act": "clear" })));
    assert.equal(store.count({ includeResolved: true }), 0);

    // Clicks outside the container are ignored; send with nothing does not call onSend.
    root.click(new El({ "data-dc-act": "clear" }));
    root.click(root.add(new El({ "data-dc-act": "send" })));
    assert.equal(sent.length, 1);
    assert.deepEqual(changes, ["add", "cancel", "resolve", "resolve", "delete", "clear"]);

    unwire();
    assert.equal(root.handlers.length, 0);
  });
  test("tolerates a missing container or store", () => {
    assert.equal(typeof wireDiffComments(null, null), "function");
    assert.doesNotThrow(() => wireDiffComments({}, createDiffCommentStore())());
  });
});

test("privacy: no local paths, drive letters or personal handles in module or test", () => {
  const me = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  for (const src of [SRC, me]) {
    assert.ok(!/[A-Za-z]:[\\/]{1,2}(Users|Hivemind)/.test(src));
    assert.ok(!/\/Users\/|\/home\//.test(src));
  }
});
