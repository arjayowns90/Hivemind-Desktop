// v2.3 Release B — Wave B2: popovers never freeze Browser video (mirror / clamp / in-flow / relocate), a real scoped
// ad & tracker blocker (network + cosmetic + CDP overflow + WebKit export), universal Fill-Pane theater, and a lens
// zoom that drives the native page zoom over the Browser and stays pane-scoped elsewhere.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADBLOCK_MAX_SCOPED_PATTERNS, BUILTIN_COSMETIC_SELECTORS, BUILTIN_TRACKER_DOMAINS, createAdblockEngine, cosmeticCss,
  isSafeCosmeticSelector, parseFilterList, toCdpBlockedUrls, toScopedWebView2Patterns, toWebKitContentRuleList,
} from "../server/adblock_rules.mjs";
import { availableRoomAbove, MIN_ROOM_PX, ROOM_POPOVERS } from "../web/popover_room.js";
import { IN_TOPBAR_CLASS, noticesInTopbar, TOP_NOTICE_SELECTORS } from "../web/top_notices.js";
import { createLensZoom } from "../web/lens_zoom.js";
import { CLAMPED_POPOVERS, IN_FLOW_POPOVERS, RELOCATED_NOTICES } from "../web/airspace.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("ad & tracker blocker engine", () => {
  test("filter lists parse network domains and safe cosmetic rules, skipping junk", () => {
    const r = parseFilterList([
      "! comment", "# hosts comment", "||ads.example.com^", "0.0.0.0 track.example.net", "plain.example.org",
      "##.ad-banner", "##div[id^=\"sponsor\"]", "##body", "##script", "##a{color:red}", "localhost", "*", "@@||ok.example.com^",
    ].join("\n"));
    assert.ok(r.domains.includes("ads.example.com"));
    assert.ok(r.domains.includes("track.example.net"));
    assert.ok(r.domains.includes("plain.example.org"));
    assert.ok(!r.domains.includes("localhost"));
    assert.ok(!r.domains.includes("*"));
    assert.ok(r.cosmetic.includes(".ad-banner"));
    assert.ok(r.cosmetic.includes("div[id^=\"sponsor\"]"));
    assert.ok(!r.cosmetic.some((s) => /^(body|script)$|[{}]/.test(s)), `unsafe selector kept: ${r.cosmetic}`);
    assert.ok(r.skipped >= 3);
  });

  test("cosmetic selectors are strictly validated", () => {
    for (const ok of ["ins.adsbygoogle", "[id^=\"div-gpt-ad\"]", ".OUTBRAIN", "div.sponsored > a"]) assert.ok(isSafeCosmeticSelector(ok), ok);
    for (const bad of ["", "*", "html", "body", "div", "script", "a:not(.keep)", ".ok, body", "a{x}", "</style>", "x".repeat(400), "div:has(", "@import url(x)"]) {
      assert.ok(!isSafeCosmeticSelector(bad), `must reject ${bad.slice(0, 20)}`);
    }
    for (const s of BUILTIN_COSMETIC_SELECTORS) assert.ok(isSafeCosmeticSelector(s), s);
    const css = cosmeticCss([".a", "body", ".b"]);
    assert.equal(css, ".a { display: none !important; }\n.b { display: none !important; }");
  });

  test("scoped WebView2 patterns are capped, https-only and never global / loopback", () => {
    const many = [...Array.from({ length: 400 }, (_, i) => `ads${i}.example.com`), "localhost", "127.0.0.1"];
    const pats = toScopedWebView2Patterns(many);
    assert.equal(ADBLOCK_MAX_SCOPED_PATTERNS, 250);
    assert.ok(pats.length <= ADBLOCK_MAX_SCOPED_PATTERNS && pats.length > 0);
    assert.ok(pats.every((p) => /^https:\/\/(\*\.)?ads\d+\.example\.com\/\*$/.test(p)), pats.find((p) => !p.startsWith("https://")));
    assert.ok(!pats.includes("*"));
    const cdp = toCdpBlockedUrls(["ads.example.com", "localhost", "*"]);
    assert.deepEqual(cdp, ["*://ads.example.com/*", "*://*.ads.example.com/*"]);
  });

  test("WebKit export adds chunked css-display-none rules only when selectors are given", () => {
    const plain = toWebKitContentRuleList(["ads.example.com"]);
    assert.ok(plain.every((r) => r.action.type === "block"));
    const sels = Array.from({ length: 45 }, (_, i) => `.ad-slot-${i}`);
    const withCss = toWebKitContentRuleList(["ads.example.com"], { allowlist: ["news.example.org"], cosmeticSelectors: sels });
    const cssRules = withCss.filter((r) => r.action.type === "css-display-none");
    assert.equal(cssRules.length, 2);
    assert.ok(cssRules[0].action.selector.includes(".ad-slot-0"));
    assert.deepEqual(cssRules[0].trigger["unless-domain"], ["*news.example.org"]);
  });

  test("custom rules, cosmetic toggle, native config and live counter", () => {
    const eng = createAdblockEngine({ customRules: "||custom-ads.example.com^\n##.my-ad" });
    const before = eng.stats();
    assert.deepEqual(Object.keys(before).sort(), ["allowlistCount", "blockedCount", "enabled", "ruleCount"]);
    assert.equal(eng.shouldBlock("https://x.custom-ads.example.com/a.js", { pageUrl: "https://news.example.org/" }).block, true);
    const d = eng.details();
    assert.equal(d.customDomainCount, 1);
    assert.equal(d.customCosmeticCount, 1);
    assert.ok(eng.cosmeticSelectors().includes(".my-ad"));
    const cfg = eng.nativeConfig();
    assert.equal(cfg.enabled, true);
    assert.ok(cfg.domains.includes("custom-ads.example.com"));
    assert.ok(Array.isArray(cfg.largeListUrls));
    assert.equal(cfg.webkitRules, undefined);
    assert.ok(Array.isArray(eng.nativeConfig({ webkit: true }).webkitRules));
    eng.setCosmeticEnabled(false);
    assert.deepEqual(eng.cosmeticSelectors(), []);
    const counted = eng.stats().blockedCount;
    assert.equal(eng.addBlocked(5), counted + 5);
    assert.equal(eng.addBlocked(-3), counted + 5, "never negative");
    assert.equal(eng.addBlocked("nope"), counted + 5);
    const copy = createAdblockEngine();
    assert.ok(copy.load(JSON.stringify(eng.toJSON())));
    assert.equal(copy.customRules, eng.customRules);
    assert.equal(copy.details().cosmeticEnabled, false);
    assert.ok(BUILTIN_TRACKER_DOMAINS.length > 0);
  });

  test("domains past the scoped cap ride the CDP overflow list", () => {
    const domains = Array.from({ length: 200 }, (_, i) => `t${i}.example.com`);
    const eng = createAdblockEngine({ domains });
    const cfg = eng.nativeConfig();
    const scopedDomains = toScopedWebView2Patterns(cfg.domains).length / 2;
    assert.equal(cfg.largeListUrls.length, (cfg.domains.length - scopedDomains) * 2);
    assert.ok(cfg.largeListUrls.length > 0);
  });
});

describe("popovers never freeze the Browser", () => {
  test("composer popovers are clamped to the room above the composer", () => {
    assert.deepEqual([...ROOM_POPOVERS], ["#composerMenu", "#slashPop", "#contextPop"]);
    assert.equal(availableRoomAbove(600, 100), 492);
    assert.equal(availableRoomAbove(600, 100, { zoom: 2 }), 242);
    assert.equal(availableRoomAbove(120, 100), MIN_ROOM_PX);
    assert.equal(availableRoomAbove(NaN, 0), MIN_ROOM_PX);
  });

  test("update / lens notices dock into the top bar while the Browser is visible", () => {
    assert.deepEqual([...TOP_NOTICE_SELECTORS], [".upd-card", ".lens-pill"]);
    assert.equal(IN_TOPBAR_CLASS, "in-topbar");
    assert.equal(noticesInTopbar({ dataset: { browserVisible: "1" } }), true);
    assert.equal(noticesInTopbar({ dataset: {} }), false);
    assert.equal(noticesInTopbar(null), false);
    assert.ok(read("web/index.html").includes('id="tbNotices"'));
  });

  test("airspace only watches modals and un-mirrored menus", () => {
    const air = read("web/airspace.js");
    const menu = /const MENU = "([^"]+)"/.exec(air)?.[1] || "";
    for (const sel of [...IN_FLOW_POPOVERS, ...CLAMPED_POPOVERS, ...RELOCATED_NOTICES]) assert.ok(!menu.includes(sel), `${sel} must not freeze`);
    assert.ok(IN_FLOW_POPOVERS.includes(".br-find") && IN_FLOW_POPOVERS.includes(".br-drawer") && IN_FLOW_POPOVERS.includes(".br-omnibox"));
    assert.ok(/\.menu:not\(\[data-overlay-mirror='1'\]\)/.test(menu));
    assert.ok(/4/.test(air) && /modal/.test(air) && /drag/.test(air) && /autohide/.test(air));
  });

  test("the top-menu dodge is gone and top menus mirror through the overlay", () => {
    const app = read("web/app.js");
    assert.ok(!/dodgeTopMenuFromBrowser|liveBrowserAvoidRect/.test(app));
    assert.ok(!/clampAvoidRect/.test(read("web/context_menu.js")));
    assert.ok(/function mirrorTopMenu\(m, items\)/.test(app));
    assert.ok((app.match(/(?<!function )mirrorTopMenu\(m,/g) || []).length >= 2);
  });

  test("find bar, omnibox and drawer sit in-flow in the Browser markup", () => {
    const bp = read("web/browser_panel.js");
    const center = bp.indexOf('class="br-center"');
    const stage = bp.indexOf('class="br-stage"');
    for (const cls of ["br-omnibox", "br-find"]) {
      const at = bp.indexOf(`class="${cls}`);
      assert.ok(at > center && at < stage, `${cls} must be inside .br-center before the stage`);
    }
    const css = read("web/styles.css");
    assert.ok(/\.br-find \{ position: relative;[^}]*transition: none/.test(css));
    assert.ok(/\.br-drawer \{ position: relative;[^}]*transition: none/.test(css));
  });
});

describe("Fill-Pane theater and ad-block wiring", () => {
  test("new native commands are registered everywhere", () => {
    const build = read("src-tauri/build.rs");
    const lib = read("src-tauri/src/lib.rs");
    const caps = read("src-tauri/capabilities/default.json");
    for (const cmd of ["browser_native_adblock_stats", "browser_native_toggle_theater", "browser_native_lens_zoom"]) {
      assert.ok(build.includes(`"${cmd}"`), `build.rs ${cmd}`);
      assert.ok(lib.includes(cmd), `lib.rs ${cmd}`);
      assert.ok(caps.includes(`allow-${cmd.replace(/_/g, "-")}`), `capabilities ${cmd}`);
    }
  });

  test("the Fill-Pane script is embedded, top-frame only and reversible", () => {
    const nb = read("src-tauri/src/native_browser.rs");
    assert.ok(nb.includes('include_str!("fill_pane_init.js")'));
    const js = read("src-tauri/src/fill_pane_init.js");
    assert.ok(js.includes("__hmdToggleFillPane"));
    assert.ok(/window\.top !== window|window !== window\.top|self !== top/.test(js));
    assert.ok(/Escape/.test(js) && /pagehide/.test(js) && /yt-navigate-start/.test(js));
    assert.ok(!/synthesizePinchGesture/.test(js));
  });

  test("More menu offers Fill-Pane Video and per-site ad allow / block", () => {
    const bp = read("web/browser_panel.js");
    assert.ok((bp.match(/Fill-Pane Video/g) || []).length >= 2, "overlay + DOM More menus");
    assert.ok(/ads on this site/.test(bp));
    assert.ok(/browser_native_toggle_theater/.test(bp));
    assert.ok(/\/api\/v2\/adblock\/config/.test(bp) && /browser_native_configure/.test(bp));
  });

  test("Options card: live toggle, counter, custom rules, import, cosmetic and an honest coverage note", () => {
    const op = read("web/v2_options_panel.js");
    for (const hook of ["data-v2o-adblock-cosmetic", "data-v2o-adblock-live", "data-v2o-adblock-rules", "data-v2o-adblock-save", "data-v2o-adblock-import"]) {
      assert.ok(op.includes(hook), hook);
    }
    assert.ok(/browser_native_adblock_stats/.test(op));
    assert.ok(!/data-v2o-adblock-toggle[^>]*\bdisabled\b/.test(op), "the toggle is live");
    assert.ok(/export function adblockCoverageHtml/.test(op));
  });
});

// ---- lens zoom on a tiny fake DOM ----
function fakeEl(rect = { left: 0, top: 0, width: 800, height: 600 }, parent = null) {
  const cls = new Set();
  const props = new Map();
  return {
    parentElement: parent, isConnected: true,
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) },
    style: {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: (k) => props.delete(k),
      set transform(v) { props.set("transform", v); }, get transform() { return props.get("transform") || ""; },
      set transformOrigin(v) { props.set("transform-origin", v); },
    },
    getBoundingClientRect: () => rect,
    addEventListener() {},
    setAttribute() {},
    dataset: {},
    _props: props,
  };
}
function fakeWorld() {
  const listeners = {};
  const win = { innerWidth: 1600, innerHeight: 900, addEventListener: (t, fn) => ((listeners[t] ||= []).push(fn)), removeEventListener() {} };
  const body = { ...fakeEl(), appendChild() {} };
  const doc = { defaultView: win, body, createElement: () => fakeEl(), addEventListener() {}, visibilityState: "visible" };
  const root = { ...fakeEl(), ownerDocument: doc };
  const fire = (t, e) => { for (const fn of listeners[t] || []) fn(e); };
  const wheel = (x, y, deltaY = -100) => {
    const e = { altKey: true, deltaY, clientX: x, clientY: y, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    fire("wheel", e);
    return e;
  };
  return { root, fire, wheel };
}

describe("lens zoom routes to the native page over the Browser and stays pane-scoped elsewhere", () => {
  test("a wheel over the Browser is handled natively: nothing is transformed", () => {
    const { root, fire, wheel } = fakeWorld();
    const routed = [];
    const changes = [];
    const lens = createLensZoom(root, {
      routeWheel: (dy, x) => { routed.push(dy); return x >= 800; },
      onChange: (s, el) => changes.push([s, el]),
    });
    fire("keydown", { code: "AltLeft", repeat: false });
    const e = wheel(1000, 300);
    assert.ok(e.prevented);
    assert.deepEqual(routed, [-100]);
    assert.equal(lens.scale, 1);
    assert.equal(changes.length, 0, "no lens change, so no lens freeze reason");
    assert.equal(root._props.get("transform"), undefined);
  });

  test("a wheel over another pane zooms only that pane body, clipped by its parent", () => {
    const { root, fire, wheel } = fakeWorld();
    const paneParent = fakeEl({ left: 0, top: 40, width: 800, height: 860 });
    const paneBody = fakeEl({ left: 0, top: 40, width: 800, height: 860 }, paneParent);
    const lens = createLensZoom(root, { routeWheel: () => false, resolveTarget: (x) => (x < 800 ? paneBody : null) });
    fire("keydown", { code: "AltLeft", repeat: false });
    wheel(400, 300);
    assert.ok(lens.scale > 1);
    assert.equal(lens.target, paneBody);
    assert.match(paneBody._props.get("transform"), /scale\(/);
    assert.equal(root._props.get("transform"), undefined, "the app root is never transformed for a pane zoom");
    assert.ok(paneParent.classList.contains("lens-clip"));
    lens.reset();
    assert.equal(paneBody._props.get("transform"), undefined);
    assert.ok(!paneParent.classList.contains("lens-clip"));
  });
});
