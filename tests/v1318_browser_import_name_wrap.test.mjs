// Regression guard: Options > Browser Import & Passwords browser cards must never clip the browser name
// ("Google Chrome" -> "Google Chr…") when the "Detected · N profiles" pill is long. Root cause was a
// non-wrapping flex row where the name (flex: 1; min-width: 0) was the only shrinkable item.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const rule = (css, sel) => {
  const m = new RegExp(`\\n${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(css);
  assert.ok(m, `${sel} rule present`);
  return m[1];
};

test("browser card row wraps so the profile pill drops to its own line instead of squeezing the name", () => {
  const css = read("web/styles.css");
  const row = rule(css, ".bi-brow");
  assert.match(row, /display: flex;/);
  assert.match(row, /flex-wrap: wrap;/, "card row must wrap");
  assert.doesNotMatch(row, /flex-wrap: nowrap/);
});

test("browser name never shrinks below its own text width", () => {
  const css = read("web/styles.css");
  const name = rule(css, ".bi-bname");
  assert.match(name, /flex: 1 0 auto;/, "name grows but never shrinks (flex-shrink 0, basis auto)");
  assert.doesNotMatch(name, /min-width: 0/, "min-width: 0 let the name collapse to an ellipsis");
  assert.match(name, /max-width: 100%;/, "only an over-long name wider than the whole card may ellipsize");
});

test("status pill stays right-aligned on either line and never wraps its own text", () => {
  const css = read("web/styles.css");
  const tag = rule(css, ".bi-tag");
  assert.match(tag, /margin-left: auto;/);
  assert.match(tag, /white-space: nowrap;/);
});

test("markup keeps name and pill as separate flex children of the card", () => {
  const js = read("web/browser_import_panel.js");
  assert.match(js, /<label class="bi-brow[^`]*<span class="bi-bname">\$\{esc\(b\.label\)\}<\/span>\s*\$\{meta\}/);
  assert.match(js, /Detected\$\{b\.profileCount > 1 \? ` · \$\{b\.profileCount\} profiles` : ""\}/);
});
