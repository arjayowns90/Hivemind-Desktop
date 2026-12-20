// v2.1.7 guard: Settings stays a normal CENTERED dialog. An earlier v2.1.7 attempt moved the Settings card off-center into
// the free space beside a live Browser page (data-beside-page) so the video would not freeze; that was reverted.
// Why Settings cannot reuse the right-click menu path: right-click menus over the live page are a flat, serialized list
// of { label, icon, hint, flags } re-drawn by src-tauri/src/overlay_menu_init.js inside the third-party page's own
// WebView2 (closed Shadow DOM, nonce-gated). It has no form fields and no app modules; typing a Settings API key into a
// third-party page's DOM would let that page's window-level key listeners read it. So while Settings is open over a live
// Browser page, airspace still reports "modal" and the page shows its still picture (documented platform limit).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as airspace from "../web/airspace.js";
import { scanAirspace } from "../web/airspace.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const R = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

function fakeShell(stageRect) {
  const el = (rect, extra = {}) => ({ hidden: false, children: [], getBoundingClientRect: () => rect, checkVisibility: () => true, contains(x) { return x === this || this.children.includes(x); }, closest: () => null, matches: () => false, ...extra });
  const back = el(R(0, 0, 1920, 1080), { id: "modalBack" });
  const doc = {
    body: { matches: () => false, dataset: {} },
    querySelectorAll: (sel) => (sel.split(",").map((s) => s.trim()).includes("#modalBack") ? [back] : []),
    elementFromPoint: () => back,
  };
  return el(stageRect, { ownerDocument: doc });
}

describe("v2.1.7 Settings stays centered (off-center 'beside the Browser' move reverted)", () => {
  test("no beside-page placement code is left in Settings, airspace, app wiring or CSS", () => {
    for (const f of ["web/settings_modal.js", "web/airspace.js", "web/app.js", "web/styles.css"]) {
      const s = read(f);
      assert.doesNotMatch(s, /data-beside-page|BESIDE_ATTR|besidePageBox|placeBesidePage/, f);
    }
    assert.equal(airspace.besidePageBox, undefined);
    assert.doesNotMatch(read("web/app.js"), /const settings = createSettings\(\{[\s\S]{0,200}liveStage:/);
  });

  test("Settings backdrop is the plain centered overlay and the card has no inline position", () => {
    assert.match(read("web/styles.css"), /\.modal-back \{ position: fixed; inset: 0;[^}]*display: grid; place-items: center; \}/);
    const s = read("web/settings_modal.js");
    assert.doesNotMatch(s, /card\.style|position: "fixed"/);
  });

  test("an open Settings backdrop counts as a modal over the live page (never drawn under the native page)", () => {
    assert.match(read("web/airspace.js"), /const MODAL = "#modalBack, /);
    assert.ok(scanAirspace(fakeShell(R(960, 40, 960, 1040))).has("modal"));
  });

  test("the right-click page mirror stays a flat item list: no form fields are ever injected into a web page", () => {
    const js = read("src-tauri/src/overlay_menu_init.js");
    assert.doesNotMatch(js, /['"](input|textarea|select|form|iframe)['"]/);
    assert.match(read("web/context_menu.js"), /export function serializeLevelItems\(items\)/);
  });
});
