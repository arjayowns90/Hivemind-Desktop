// v2.0.0 Phase 2 (Pillar #4) - rich chat replies: Markdown table fixes, collapsible sections, preview cards.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderMarkdown } from "../web/render_utils.js";
import { wrapCollapsible, previewCardHtml, safeCardHref, wireRichChat } from "../web/rich_chat.js";

const cellsOf = (html, tag = "td") => [...html.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>(.*?)</${tag}>`, "g"))].map((m) => m[1]);
const tableCount = (html) => (html.match(/<table>/g) || []).length;

// ---------------------------------------------------------------- Markdown tables
test("standard table renders header + body", () => {
  const h = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |");
  assert.equal(tableCount(h), 1);
  assert.deepEqual(cellsOf(h, "th"), ["a", "b"]);
  assert.deepEqual(cellsOf(h), ["1", "2"]);
});

test("table without outer pipes", () => {
  const h = renderMarkdown("a | b\n--- | ---\n1 | 2");
  assert.deepEqual(cellsOf(h, "th"), ["a", "b"]);
  assert.deepEqual(cellsOf(h), ["1", "2"]);
});

test("alignment markers :---  :---:  ---:", () => {
  const h = renderMarkdown("| L | C | R | N |\n|:---|:---:|---:|---|\n| 1 | 2 | 3 | 4 |");
  assert.match(h, /<th class="al-left">L<\/th><th class="al-center">C<\/th><th class="al-right">R<\/th><th>N<\/th>/);
  assert.match(h, /<td class="al-left">1<\/td><td class="al-center">2<\/td><td class="al-right">3<\/td><td>4<\/td>/);
});

test("pipes inside inline code stay in one cell (single and double backticks)", () => {
  const one = renderMarkdown("| k | v |\n|---|---|\n| `a | b` | x |");
  assert.deepEqual(cellsOf(one), ["<code>a | b</code>", "x"]);
  const two = renderMarkdown("| k | v |\n|---|---|\n| ``a | b`` | x |");
  assert.deepEqual(cellsOf(two), ["<code>a | b</code>", "x"]);
});

test("an unpaired backtick no longer swallows the rest of the row", () => {
  const h = renderMarkdown("| k | v |\n|---|---|\n| it`s | x |");
  assert.deepEqual(cellsOf(h), ["it`s", "x"]);
});

test("escaped \\| is a literal pipe, also inside code", () => {
  assert.deepEqual(cellsOf(renderMarkdown("| k | v |\n|---|---|\n| a \\| b | x |")), ["a | b", "x"]);
  assert.deepEqual(cellsOf(renderMarkdown("| k | v |\n|---|---|\n| `a \\| b` | x |")), ["<code>a | b</code>", "x"]);
});

test("ragged rows are padded / trimmed to the header width", () => {
  const h = renderMarkdown("| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |");
  const rows = [...h.matchAll(/<tr>(.*?)<\/tr>/g)].slice(1).map((m) => cellsOf(m[1]));
  assert.deepEqual(rows, [["1", "", ""], ["1", "2", "3"]]);
});

test("header / delimiter column mismatch is not a table", () => {
  const h = renderMarkdown("a | b\n|---|\nx");
  assert.equal(tableCount(h), 0);
  assert.match(h, /^<p>/);
});

test("table right after a paragraph or bullet (no blank line), and paragraph after it", () => {
  const p = renderMarkdown("Intro text\n| a | b |\n|---|---|\n| 1 | 2 |\nAfter");
  assert.match(p, /^<p>Intro text<\/p><div class="md-table">.*<\/div><p>After<\/p>$/);
  const l = renderMarkdown("- item\n| a | b |\n|---|---|\n| 1 | 2 |");
  assert.match(l, /^<ul><li>item<\/li><\/ul><div class="md-table">/);
  const nested = renderMarkdown("- item\n  | a | b |\n  |---|---|\n  | 1 | 2 |");
  assert.equal(tableCount(nested), 1, "indented table is not swallowed into the list item");
});

test("a following heading / list / quote / fence ends the table", () => {
  for (const tail of ["# Head | x", "- item | y", "> quote | z", "1. step | w"]) {
    const h = renderMarkdown(`| a | b |\n|---|---|\n| 1 | 2 |\n${tail}`);
    assert.equal(cellsOf(h).length, 2, tail);
  }
  const f = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |\n```\nx | y\n```");
  assert.match(f, /<\/table><\/div><div class="code-block">/);
});

test("XSS inside cells is escaped; javascript: links are not linked", () => {
  const h = renderMarkdown("| <b>a</b> | b |\n|---|---|\n| <script>alert(1)</script> | [x](javascript:alert(1)) |\n| <img src=x onerror=alert(1)> | `<i>` |");
  assert.doesNotMatch(h, /<script|<img|<b>a|<i>|href="javascript|data-href="javascript/i);
  assert.match(h, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(h, /<th>&lt;b&gt;a&lt;\/b&gt;<\/th>/);
});

// ---------------------------------------------------------------- wrapCollapsible
test("wrapCollapsible: unchanged at / under threshold", () => {
  assert.equal(wrapCollapsible("<p>x</p>", { title: "T", lineCount: 24 }), "<p>x</p>");
  assert.equal(wrapCollapsible("<p>x</p>", { title: "T", lineCount: 3, threshold: 5 }), "<p>x</p>");
});

test("wrapCollapsible: wraps long sections in native <details>", () => {
  const h = wrapCollapsible("<p>x</p>", { title: "Build log", lineCount: 40, kind: "code" });
  assert.match(h, /^<details class="rc-fold" data-rc-kind="code"><summary class="rc-fold-sum">/);
  assert.match(h, /Build log/);
  assert.match(h, /\(40 lines\)/);
  assert.match(h, /<p>x<\/p><\/div><\/details>$/);
  assert.doesNotMatch(h, / open[ >]/);
});

test("wrapCollapsible: defaultOpen + escaped title + unknown kind falls back", () => {
  const h = wrapCollapsible("y", { title: "<img src=x onerror=alert(1)>", lineCount: 99, defaultOpen: true, kind: '"><script>' });
  assert.match(h, /^<details class="rc-fold" data-rc-kind="section" open>/);
  assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(h, /<img|<script/);
});

// ---------------------------------------------------------------- previewCardHtml
test("previewCardHtml renders all 4 kinds", () => {
  for (const kind of ["file", "link", "diff", "image"]) {
    const h = previewCardHtml({ kind, title: `${kind} card`, subtitle: "sub", meta: "12 KB", badge: "new" });
    assert.match(h, new RegExp(`data-rc-card="${kind}"`));
    assert.match(h, new RegExp(`${kind} card`));
    assert.match(h, /rc-card-sub">sub</);
    assert.match(h, /rc-card-meta">12 KB</);
    assert.match(h, /rc-card-badge">new</);
  }
  assert.match(previewCardHtml({ kind: "bogus", title: "x" }), /data-rc-card="file"/);
});

test("previewCardHtml escapes every text field and has no inline handlers", () => {
  const x = '<img src=x onerror="alert(1)">';
  const h = previewCardHtml({ kind: "link", title: x, subtitle: x, meta: x, badge: x, href: 'https://example.com/?q="><script>' });
  assert.doesNotMatch(h, /<img|<script|\son\w+="/i);
  assert.match(h, /href="https:\/\/example\.com\/\?q=&quot;&gt;&lt;script&gt;"/);
});

test("previewCardHtml: external http(s) links open safely; local targets stay in-app", () => {
  const ext = previewCardHtml({ kind: "link", title: "Docs", href: "https://example.com/docs" });
  assert.match(ext, /^<a class="rc-card"[^>]* href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">/);
  const frag = previewCardHtml({ kind: "diff", title: "d", href: "#diff-1" });
  assert.match(frag, /href="#diff-1">/);
  assert.doesNotMatch(frag, /target=/);
});

test("previewCardHtml blocks javascript:, data:, vbscript:, file:// and UNC hrefs", () => {
  const bad = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " java\tscript:alert(1)", "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)", "file:///etc/passwd", "file://server/share/x", "\\\\server\\share\\x", "//server/share", "/\\server",
    "ftp://example.com", "mailto:a@example.com", "about:blank", "https://", "relative/word"];
  for (const href of bad) {
    assert.equal(safeCardHref(href), null, href);
    const h = previewCardHtml({ kind: "file", title: "t", href });
    assert.doesNotMatch(h, /href=/, href);
    assert.match(h, /^<div class="rc-card"[^>]* role="button" tabindex="0">/, href);
  }
  assert.deepEqual(safeCardHref("http://example.com"), { href: "http://example.com", external: true });
  assert.deepEqual(safeCardHref("/api/attachments/a.png"), { href: "/api/attachments/a.png", external: false });
});

// ---------------------------------------------------------------- wireRichChat
test("wireRichChat delegates toggle + card clicks and disposes cleanly", () => {
  const ls = new Map();
  const container = {
    addEventListener: (t, f, c) => ls.set(`${t}${c ? ":cap" : ""}`, f),
    removeEventListener: (t, f, c) => { if (ls.get(`${t}${c ? ":cap" : ""}`) === f) ls.delete(`${t}${c ? ":cap" : ""}`); },
    contains: () => true,
  };
  const toggles = []; const opens = [];
  const off = wireRichChat(container, { onToggle: (e) => toggles.push(e), onOpenCard: (e) => opens.push(e) });
  assert.ok(ls.has("toggle:cap"), "toggle does not bubble: capture phase");
  const details = { open: true, matches: (s) => s === "details.rc-fold", getAttribute: () => "table" };
  ls.get("toggle:cap")({ target: details });
  ls.get("toggle:cap")({ target: { matches: () => false } });
  assert.deepEqual(toggles.map((t) => [t.open, t.kind]), [[true, "table"]]);
  const card = { tagName: "DIV", getAttribute: (a) => (a === "data-rc-card" ? "diff" : null) };
  ls.get("click")({ target: { closest: () => card } });
  ls.get("click")({ target: { closest: () => null } });
  let prevented = false;
  ls.get("keydown")({ key: "Enter", target: { closest: () => card }, preventDefault: () => { prevented = true; } });
  assert.equal(opens.length, 2);
  assert.equal(opens[0].kind, "diff");
  assert.ok(prevented);
  off();
  assert.equal(ls.size, 0);
  assert.equal(typeof wireRichChat(null), "function");
});

// ---------------------------------------------------------------- GPU / privacy guards
test("no GPU-churn CSS, no inline handlers, no ResizeObserver / third-party imports in rich chat code", () => {
  const src = readFileSync(new URL("../web/rich_chat.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /backdrop-filter|will-change|overflow-x\s*:\s*(auto|scroll)|ResizeObserver|setInterval/);
  assert.doesNotMatch(src, /\son(click|error|load|mouseover)\s*=/i);
  assert.doesNotMatch(src, /^import\s/m);
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const tableCss = css.split("\n").filter((l) => /\.md-table|\.rc-fold|\.rc-card/.test(l)).join("\n");
  assert.doesNotMatch(tableCss, /backdrop-filter|will-change|overflow-x\s*:\s*(auto|scroll)/);
});

test("no personal paths or drive letters in the new files", () => {
  for (const f of ["../web/rich_chat.js", "./v200_phase2_rich_chat.test.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    const bad = new RegExp(["\\b[A-Z]:[\\\\/]", ["U", "sers"].join(""), ["App", "Data"].join("")].join("|"), "i");
    assert.doesNotMatch(src, bad, f);
  }
});
