// v1.3.22 Settings › Appearance › Backgrounds › Left Side Panel / Right Side Panel / Main Chat layout guard.
// Bug: each zone wrapper reused `.pbg-row` (the 3-column grid made for one-line Project rows), so the
// "Panel Background" kicker, its card and the "Motion" block sat side by side. The squeezed card spilled the
// Follow Global / Solid / Custom Image / Slideshow buttons into Motion and clipped "Change Image".
// Fast static + string-render checks only (no browser, no network, no real app state).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBackgrounds } from "../web/bg_slideshow.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const css = read("web", "styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
const fakeDoc = { addEventListener() {}, body: { dataset: {} }, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}) };
const rulesFor = (sel) => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => m[1].split(",").some((s) => s.trim() === sel)).map((m) => m[2]);

const SETTINGS = [
  {},
  { zoneBackgrounds: { left_sidebar: { mode: "image", imageVersion: 1 }, right_sidebar: { mode: "slideshow", folder: "C:\\Pics" }, main_chat: { mode: "none" } } },
];

test("every zone sub-page wrapper (Left, Right, Main Chat) is a stacked .opt-zone-wrap, never a .pbg-row grid", () => {
  for (const s of SETTINGS) {
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => s, doc: fakeDoc });
    const html = bg.settingsHtml();
    const wrappers = [...html.matchAll(/<div class="([^"]*)" data-zbg-row="(\w+)">/g)];
    assert.deepEqual(wrappers.map((m) => m[2]), ["left_sidebar", "right_sidebar", "main_chat"]);
    for (const [, cls, id] of wrappers) {
      const list = cls.split(/\s+/);
      assert.ok(list.includes("opt-zone-wrap"), `${id} wrapper has .opt-zone-wrap`);
      assert.ok(!list.includes("pbg-row"), `${id} wrapper must not reuse the 3-column .pbg-row grid`);
    }
  }
});

test("zone wrapper CSS stacks top-to-bottom (base + Options modal) and no rule turns it into a grid / row", () => {
  for (const sel of [".opt-zone-wrap", ".modal.options-a1 .opt-zone-wrap"]) {
    const body = rulesFor(sel).join(";");
    assert.match(body, /display:\s*flex/, `${sel} is flex`);
    assert.match(body, /flex-direction:\s*column/, `${sel} stacks vertically`);
    assert.match(body, /min-width:\s*0/, `${sel} can shrink without overflow`);
  }
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!/opt-zone-wrap/.test(m[1])) continue;
    assert.ok(!/display:\s*(grid|inline)/.test(m[2]) && !/flex-direction:\s*row/.test(m[2]) && !/grid-template-columns/.test(m[2]), `no side-by-side layout on ${m[1].trim()}`);
  }
  assert.match(rulesFor(".modal.options-a1 .opt-zone-card").join(";"), /min-width:\s*0/, "zone card can shrink to its column");
});

test("image banner never clips Change Image: actions keep their size, long names ellipsize", () => {
  const acts = rulesFor(".modal.options-a1 .opt-img-banner .opt-img-acts").join(";");
  const meta = rulesFor(".modal.options-a1 .opt-img-banner .opt-img-meta").join(";");
  assert.match(acts, /flex:\s*none/, "action buttons never shrink");
  assert.match(meta, /min-width:\s*0/); assert.match(meta, /text-overflow:\s*ellipsis/); assert.match(meta, /white-space:\s*nowrap/);
});

test("inline folder prompt anchors to the zone wrapper (not the removed .pbg-row class)", () => {
  const js = read("web", "bg_slideshow.js");
  assert.match(js, /askInline\(b\.closest\("\.opt-zone-wrap"\)\);\s*await setZoneFolder/);
});

test("GPU guard: no hover will-change / backdrop-filter on the zone settings rules", () => {
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!/opt-zone|opt-img-banner/.test(m[1])) continue;
    assert.ok(!/will-change|backdrop-filter/.test(m[2]), `no compositor churn on ${m[1].trim()}`);
  }
});
