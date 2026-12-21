// v1.2.34 layout + settings: feathered chat reading column (box, masks, live settings, persisted), Settings › About (live version from
// package.json via GET /api/about), 40 % chat rest height + per-thread scroll memory, and the persistence audit of
// zoom / window bounds / resizable panel sizes.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHAT_REST_FRAC, CHAT_END_GAP_PX, CHAT_CUSHION_FRAC, CHAT_SCROLL_KEY, CHAT_SCROLL_MAX,
  chatRestMetrics, loadChatScrollMap, readThreadScroll, saveThreadScroll, captureChatAnchor, anchorScrollTop,
} from "../web/chat_rest.js";
import { DEFAULT_APPEARANCE, APPEARANCE_RANGES, normalizeAppearance, migrateAppearance } from "../server/appearance.mjs";
import { DEFAULT_APPEARANCE as WEB_APPEARANCE, applyAppearance, chatBackdropAlpha } from "../web/customizer.js";
import { aboutInfo } from "../server/about.mjs";
import { SETTINGS_SECTIONS, aboutHtml, fmtUptime } from "../web/settings_modal.js";
import { startServer } from "../server/index.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage, WIDE_CHAT_JS } from "../scripts/v1210_scrubber_proof.mjs";
import { backdropBox, BACKDROP_TAIL_PX, BACKDROP_BOTTOM_PAD_PX } from "../web/chat_backdrop.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const BROWSER = findBrowser();
const PKG = JSON.parse(read("package.json"));

class MemStorage {
  constructor(init = {}) { this.m = new Map(Object.entries(init)); this.writes = 0; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.writes++; this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

// ------------------------------------------------------------------ 40 % rest height
describe("v1.2.34 chat rest height (40 % of the view at any pane height - v2.3 no 560 px cutoff)", () => {
  test("any view height: the pinned content end rests 40 % of the view above the composer", () => {
    for (const h of [120, 300, 480, 559, 560, 600, 900, 1200, 1600, 2100]) {
      const { cushion, restGap, tail } = chatRestMetrics(h);
      assert.equal(restGap, Math.round(h * CHAT_REST_FRAC));
      assert.equal(tail, cushion - restGap);
      // simulate the pin: list = content + cushion, scrollTop = scrollHeight - h - tail (pinToBottom with tail)
      const content = 5000;
      const scrollTop = content + cushion - h - tail;
      const endInView = content - scrollTop; // px from the view top to the content end
      assert.equal(h - endInView, restGap, `h=${h}: gap below the newest message`);
      assert.ok(Math.abs(endInView / h - (1 - CHAT_REST_FRAC)) < 0.01, `h=${h}: content end at 60 % from the top`);
      assert.ok(tail >= CHAT_END_GAP_PX, "the user can still scroll a little further into the cushion");
    }
  });
  test("no 460 px cap: very tall windows get a proportional cushion (the v1.2.29 clamp capped at 460 px)", () => {
    assert.equal(chatRestMetrics(1600).cushion, 1040);
    assert.ok(chatRestMetrics(900).tail >= 0.2 * 900, "v1.2.29 breathing room kept: >= 20 % of the view still scrolls below the rest pin");
    assert.ok(chatRestMetrics(2100).cushion > 460);
  });
  test("short views get the same 40 % rest gap (no 560 px cutoff) and the 220 px minimum cushion", () => {
    const m = chatRestMetrics(559);
    assert.equal(m.restGap, Math.round(559 * CHAT_REST_FRAC), "40 % even below the old 560 px cutoff");
    assert.equal(m.cushion, Math.round(559 * CHAT_CUSHION_FRAC), "65 % of the view");
    assert.equal(m.tail, m.cushion - m.restGap);
    assert.equal(chatRestMetrics(300).cushion, 220, "220 px minimum");
    assert.equal(chatRestMetrics(300).restGap, 120);
    assert.deepEqual(chatRestMetrics(-5), { cushion: 220, restGap: 16, tail: 204 }, "an unmeasured scroller keeps the 16 px end gap");
    assert.equal(read("web/chat_rest.js").includes("560"), false, "no 560 px minimum anywhere");
    assert.deepEqual(chatRestMetrics("nope"), chatRestMetrics(0));
  });
  test("CSS reads the measured cushion (fallback = the old clamp) and app.js sizes it from the scroller", () => {
    const css = read("web/styles.css");
    assert.match(css, /#chatList \{ padding-bottom: var\(--chat-cushion, clamp\(220px, 42vh, 460px\)\); \}/);
    const app = read("web/app.js");
    assert.match(app, /import \{ chatRestMetrics, readThreadScroll, saveThreadScroll, captureChatAnchor, anchorScrollTop \} from "\.\/chat_rest\.js"/);
    assert.match(app, /style\.setProperty\("--chat-cushion", `\$\{chatRestMetrics\(h\)\.cushion\}px`\)/);
    assert.match(app, /chatRestMetrics\(chatScroll\.clientHeight\)\.tail/);
    assert.match(app, /new ResizeObserver\(\(\) => \{ chatTailPx = null; syncChatCushion\(\); keepChatEnd\(\); \}\)\.observe\(chatScroll\)/);
  });
});

// ------------------------------------------------------------------ per-thread scroll memory
describe("v1.2.34 per-thread scroll memory", () => {
  test("save / read / forget round-trip in localStorage", () => {
    const s = new MemStorage();
    assert.equal(readThreadScroll("t1", s), null, "never scrolled -> null (opens at the rest position)");
    assert.equal(saveThreadScroll("t1", { mi: 4, off: 37.6 }, s), true);
    assert.deepEqual(readThreadScroll("t1", s), { mi: 4, off: 38 });
    saveThreadScroll("t2", { mi: 0, off: 0 }, s);
    assert.deepEqual(Object.keys(loadChatScrollMap(s)), ["t1", "t2"]);
    assert.equal(saveThreadScroll("t1", null, s), true, "left at the end -> forgotten");
    assert.equal(readThreadScroll("t1", s), null);
    assert.equal(saveThreadScroll("t9", null, s), false, "forgetting an unknown thread writes nothing");
    assert.equal(saveThreadScroll("", { mi: 1, off: 1 }, s), false);
    assert.ok(JSON.parse(s.getItem(CHAT_SCROLL_KEY)).t2);
  });
  test("bad JSON / bad entries are dropped; the map is capped (oldest first)", () => {
    assert.deepEqual(loadChatScrollMap(new MemStorage({ [CHAT_SCROLL_KEY]: "{oops" })), {});
    assert.deepEqual(loadChatScrollMap(new MemStorage({ [CHAT_SCROLL_KEY]: "[1,2]" })), {});
    const mixed = new MemStorage({ [CHAT_SCROLL_KEY]: JSON.stringify({ a: { mi: 2, off: 5 }, b: { mi: -1, off: 0 }, c: { mi: 1.5, off: 0 }, d: "x", e: { mi: 3, off: "NaN" } }) });
    assert.deepEqual(loadChatScrollMap(mixed), { a: { mi: 2, off: 5 } });
    const s = new MemStorage();
    for (let i = 0; i < CHAT_SCROLL_MAX + 5; i++) saveThreadScroll(`t${i}`, { mi: i, off: 0 }, s);
    const keys = Object.keys(loadChatScrollMap(s));
    assert.equal(keys.length, CHAT_SCROLL_MAX);
    assert.equal(keys[0], "t5"); assert.equal(keys.at(-1), `t${CHAT_SCROLL_MAX + 4}`);
    saveThreadScroll("t5", { mi: 9, off: 1 }, s); // re-saving refreshes it (moves to the newest end)
    assert.equal(Object.keys(loadChatScrollMap(s)).at(-1), "t5");
  });
  test("storage that throws never breaks the chat", () => {
    const bad = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    assert.equal(readThreadScroll("t", bad), null);
    assert.equal(saveThreadScroll("t", { mi: 1, off: 1 }, bad), false);
  });
  test("anchor = first message still visible at the top; restoring puts it back at the same offset", () => {
    const items = [{ mi: 0, top: -900, height: 300 }, { mi: 1, top: -600, height: 500 }, { mi: 2, top: -100, height: 400 }, { mi: 3, top: 300, height: 200 }];
    assert.deepEqual(captureChatAnchor(items), { mi: 2, off: 100 });
    assert.deepEqual(captureChatAnchor([{ mi: 7, top: 0, height: 10 }]), { mi: 7, off: 0 });
    assert.equal(captureChatAnchor([]), null);
    assert.equal(captureChatAnchor([{ mi: 1, top: -50, height: 50 }]), null, "fully scrolled past = no anchor");
    // after reopening, message 2 is rendered at viewport top +2400 with scrollTop 0 -> scroll to 2400 + 100
    assert.equal(anchorScrollTop(0, 2400, 100), 2500);
    assert.equal(anchorScrollTop(3000, -400, 100), 2700);
    assert.equal(anchorScrollTop(0, -50, 0), 0, "never negative");
  });
  test("app.js saves on scroll (debounced) + on thread switch + pagehide, and restores before the rest pin", () => {
    const app = read("web/app.js");
    assert.match(app, /queueChatScrollSave\(\);\n\}\);/, "the chat scroll listener queues a save");
    assert.match(app, /saveThreadScroll\(threadId, stickBottom \? null : chatAnchorNow\(\)\)/, "at the end = forget (rest position next time)");
    assert.match(app, /addEventListener\("pagehide", \(\) => saveChatScrollNow\(\)\)/);
    assert.match(app, /if \(switched\) \{ chatRestoring\?\.cancel\(\); if \(chatRendered\.threadId\) saveChatScrollNow\(chatRendered\.threadId\); pendingChatRestore = /);
    assert.match(app, /if \(pend\?\.entry && restoreChatScroll\(pend\.entry\)\) pendingChatRestore = null;\n  else \{ if \(pend && \(!pend\.entry \|\| msgs\.length\)\) pendingChatRestore = null; scrollChat\(force \|\| Boolean\(pend\)\); \}/);
    const iSwitch = app.indexOf("const switched = chatRendered.threadId !== S.threadId;");
    const iHtml = app.indexOf("if (!prev) list.innerHTML = html.join(\"\");");
    assert.ok(iSwitch > 0 && iSwitch < iHtml, "the outgoing spot is captured before the list is replaced");
  });
});

// ------------------------------------------------------------------ feathered chat reading column
describe("v1.2.34 chat reading backdrop: settings", () => {
  test("defaults: on, 55 % dark, 40 px soft edges, 0 % width (exact chat text width); web + server defaults stay identical", () => {
    assert.deepEqual([DEFAULT_APPEARANCE.chatBackdrop, DEFAULT_APPEARANCE.chatBackdropOpacity, DEFAULT_APPEARANCE.chatBackdropFeather, DEFAULT_APPEARANCE.chatBackdropWidth], [true, 55, 40, 0]);
    assert.deepEqual({ ...WEB_APPEARANCE, providerColors: {}, cliIcons: {} }, { ...DEFAULT_APPEARANCE, providerColors: {}, cliIcons: {} });
    assert.ok(!("chatShadow" in DEFAULT_APPEARANCE), "the old drop shadow is gone");
    assert.ok(!("chatBackdropPad" in DEFAULT_APPEARANCE), "the old Extra width slider is gone");
  });
  test("server validates + persists the toggle and the sliders (no silent clamping)", () => {
    const a = normalizeAppearance({ chatBackdrop: false, chatBackdropOpacity: 80, chatBackdropFeather: 60, chatBackdropWidth: 75 });
    assert.deepEqual([a.chatBackdrop, a.chatBackdropOpacity, a.chatBackdropFeather, a.chatBackdropWidth], [false, 80, 60, 75]);
    assert.throws(() => normalizeAppearance({ chatBackdrop: "yes" }), /chatBackdrop must be true or false/);
    for (const [k, [lo, hi]] of Object.entries(APPEARANCE_RANGES).filter(([x]) => x.startsWith("chatBackdrop"))) {
      assert.throws(() => normalizeAppearance({ [k]: hi + 1 }), new RegExp(`${k} must be an integer from ${lo} to ${hi}`));
      assert.throws(() => normalizeAppearance({ [k]: lo + 0.5 }), /integer/);
    }
    const m = migrateAppearance(a);
    assert.deepEqual([m.chatBackdrop, m.chatBackdropOpacity, m.chatBackdropFeather, m.chatBackdropWidth], [false, 80, 60, 75], "saved values survive a restart");
    const old = migrateAppearance({ dividerWidth: 2, chatShadow: false, chatShadowStrength: 60, chatBackdropPad: 20, chatBackdropOpacity: 900 });
    assert.equal(old.chatBackdrop, true); assert.equal(old.chatBackdropOpacity, 55, "a bad stored value falls back"); assert.equal(old.chatBackdropWidth, 0); assert.ok(!("chatShadow" in old)); assert.ok(!("chatBackdropPad" in old));
  });
  test("applyAppearance toggles body.chat-backdrop + --chat-scrim-a live", () => {
    const props = new Map(); const cls = new Set();
    const doc = {
      documentElement: { style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) } },
      body: { dataset: {}, classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) } },
      getElementById: () => null,
    };
    applyAppearance({}, doc);
    assert.ok(cls.has("chat-backdrop")); assert.equal(props.get("--chat-scrim-a"), "0.55");
    applyAppearance({ chatBackdropOpacity: 70 }, doc); assert.equal(props.get("--chat-scrim-a"), "0.7");
    applyAppearance({ chatBackdrop: false }, doc); assert.ok(!cls.has("chat-backdrop")); assert.ok(!props.has("--chat-scrim-a"));
    applyAppearance({ chatBackdropOpacity: 0 }, doc); assert.ok(!cls.has("chat-backdrop"), "0 % = off");
    assert.equal(chatBackdropAlpha(null), null);
  });
});

describe("v1.2.34 chat reading backdrop: box", () => {
  const base = { first: { top: 20 }, last: { bottom: 500 }, textL: 200, textR: 900, width: 1100, feather: 40, widthPct: 0 };
  test("0% centers fade evenly on text edges, 50% halfway, 100% full pane; raising feather keeps midpoint pinned", () => {
    const b0 = backdropBox(base);
    assert.deepEqual([b0.left, b0.width, b0.fadeL, b0.fadeR], [180, 740, 40, 40]);
    assert.equal(b0.left + b0.fadeL / 2, base.textL, "left 50% fade midpoint pinned to textL");
    assert.equal(b0.left + b0.width - b0.fadeR / 2, base.textR, "right 50% fade midpoint pinned to textR");
    assert.equal(b0.top, 0); assert.equal(b0.fadeT, 20);
    assert.equal(b0.top + b0.height, 500 + BACKDROP_TAIL_PX);
    const b80 = backdropBox({ ...base, feather: 80 });
    assert.deepEqual([b80.left, b80.width, b80.fadeL, b80.fadeR], [160, 780, 80, 80]);
    assert.equal(b80.left + b80.fadeL / 2, base.textL, "80px feather stays centered on textL (no widening)");
    const b50 = backdropBox({ ...base, widthPct: 50 });
    assert.deepEqual([b50.left, b50.width, b50.fadeL, b50.fadeR], [80, 940, 40, 40]);
    const b100 = backdropBox({ ...base, widthPct: 100 });
    assert.deepEqual([b100.left, b100.width, b100.fadeL, b100.fadeR], [0, 1100, 0, 0]);
  });
  test("a narrow pane shrinks the fade; the box never leaves the scroller", () => {
    const b = backdropBox({ ...base, textL: 16, textR: 644, width: 660 });
    assert.ok(b.left >= 0 && b.left + b.width <= 660 && b.fadeL === 32 && b.fadeL < 40, JSON.stringify(b));
    assert.deepEqual(backdropBox({ ...base, textL: 0, textR: 660, width: 660 }).fadeL, 0);
  });
  test("no messages = no column", () => {
    assert.equal(backdropBox({}), null); assert.equal(backdropBox({ ...base, last: { bottom: 10 } }), null);
  });
});

describe("v1.2.34 chat reading backdrop: real headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; let tid; let st;
  const FRAMES = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))))`;
  const geo = async () => { await page.evaluate(FRAMES); return page.evaluate(`(() => { const s = document.getElementById("chatScroll"); const c = document.getElementById("chatScrim"); const l = document.getElementById("chatList"); const cs = getComputedStyle(c); const ls = getComputedStyle(l); const kids = [...l.children].filter((x) => !x.classList.contains("empty")); const z = kids[kids.length - 1]; const R = (e) => e.getBoundingClientRect(); return {
    shown: cs.display !== "none", z: cs.zIndex, mask: cs.maskImage, comp: cs.maskComposite, bg: cs.backgroundColor, border: cs.borderTopWidth, shadow: cs.boxShadow, listShadow: ls.boxShadow,
    left: R(c).left, right: R(c).right, top: R(c).top, bottom: R(c).bottom, lastBottom: z ? R(z).bottom : null, textL: R(l).left + parseFloat(ls.paddingLeft), textR: R(l).right - parseFloat(ls.paddingRight),
    listBottom: R(l).bottom, cushion: parseFloat(ls.paddingBottom), view: s.clientHeight, over: s.scrollWidth - s.clientWidth, inList: l.contains(c), fades: ["--fl", "--fr", "--ft", "--fb"].map((k) => parseFloat(c.style.getPropertyValue(k))) }; })()`); };
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } }); st = demo.app.store;
    tid = st.addThread({ projectId: demo.projectId, title: "Backdrop" }).id;
    st.addMessage(tid, { role: "user", text: "Short question" }); st.addMessage(tid, { role: "queen", text: "Short answer.\n\n- one\n- two" });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
    await page.openThread(tid); await page.evaluate(WIDE_CHAT_JS); await new Promise((r) => setTimeout(r, 500));
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("soft fade on all four edges: two intersecting gradient masks, no border, no box shadow, behind the text", async () => {
    const g = await geo();
    assert.equal(g.shown, true); assert.equal(g.z, "-1"); assert.equal(g.inList, false, "never counted as a chat part");
    assert.equal((g.mask.match(/linear-gradient/g) || []).length, 2, "horizontal + vertical"); assert.match(g.mask, /to right/); assert.match(g.comp, /intersect/);
    assert.equal(g.border, "0px"); assert.equal(g.shadow, "none"); assert.equal(g.listShadow, "none");
    assert.match(g.bg, /0\.55\)/);
    for (const f of g.fades) assert.ok(f >= 18, `fade ${g.fades}`);
    assert.ok(g.fades[0] === 40 && g.fades[1] === 40, "full 40 px side fades in a wide pane");
  });
  test("0% centers the soft fade evenly on both chat text edges, no horizontal overflow", async () => {
    const g = await geo();
    for (const d of [g.textL - g.left, g.right - g.textR]) assert.ok(Math.abs(d - 20) <= 2, `0% spreads half of 40 px fade (20 px) outward, got ${d}`);
    assert.equal(g.over, 0);
  });
  test("stops inline with the newest message: never in the empty scroll room below it", async () => {
    const g = await geo();
    assert.ok(g.bottom - g.lastBottom >= 0 && g.bottom - g.lastBottom <= BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX + 1, JSON.stringify(g));
    assert.ok(g.cushion > g.view * 0.4, "there is a tall empty room below"); assert.ok(g.listBottom - g.bottom > g.view * 0.4, "and the column stays out of it");
  });
  test("follows a new reply, a reply that grows in place, and deleted messages", async () => {
    const a = await geo();
    st.addMessage(tid, { role: "queen", text: Array.from({ length: 12 }, (_, i) => `Paragraph ${i}`).join("\n\n") });
    await page.waitFor(`document.querySelectorAll("#chatList > .msg").length === 3`); const b = await geo();
    assert.ok(b.bottom - b.top > a.bottom - a.top + 200); assert.ok(b.bottom - b.lastBottom <= BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX + 1 && b.bottom >= b.lastBottom);
    await page.evaluate(`(() => { const d = document.createElement("div"); d.id = "grow"; d.style.height = "180px"; document.querySelector("#chatList > .msg:last-child .msg-body").appendChild(d); return true; })()`);
    const c = await geo(); assert.ok(c.bottom - c.top >= b.bottom - b.top + 178, "grew with the message"); assert.ok(c.bottom - c.lastBottom <= BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX + 1);
    await page.evaluate(`document.getElementById("grow").remove(); true`);
    const d = await geo(); assert.ok(Math.abs((d.bottom - d.top) - (b.bottom - b.top)) <= 2, "and shrinks again");
  });
  test("Settings › Appearance: toggle + three sliders apply live and are saved", async () => {
    await page.evaluate(`document.getElementById("btnSettings").click(); true`);
    await page.waitFor(`!!document.querySelector("[data-chat-backdrop-sec] [data-apbackdrop]")`);
    const slide = (k, v) => page.evaluate(`(() => { const i = document.querySelector('[data-chat-backdrop-sec] [data-ap="${k}"]'); i.value = ${v}; i.dispatchEvent(new Event("input")); return document.querySelector('[data-apv="${k}"]').textContent; })()`);
    assert.equal(await page.evaluate(`!!document.querySelector('[data-chat-backdrop-sec] [data-ap="chatBackdropPad"]')`), false, "Extra width slider removed");
    assert.equal(await slide("chatBackdropOpacity", 80), "80%"); assert.equal(await slide("chatBackdropFeather", 60), "60px"); assert.equal(await slide("chatBackdropWidth", 100), "100%");
    const g = await geo();
    assert.match(g.bg, /0\.8\)/);
    assert.equal(g.fades[0], 0, "100% width touches pane edge with 0 side fade");
    const paneW = await page.evaluate(`document.getElementById("chatScroll").clientWidth`);
    assert.ok(Math.abs((g.right - g.left) - paneW) <= 2, `100% width fills full chat pane (${g.right - g.left} vs ${paneW})`);
    await page.evaluate(`(() => { const i = document.querySelector("[data-apbackdrop]"); i.checked = false; i.dispatchEvent(new Event("change")); return true; })()`);
    assert.equal((await geo()).shown, false);
    assert.equal(await page.evaluate(`[...document.querySelectorAll('[data-ap^="chatBackdrop"]')].every((r) => r.disabled)`), true);
    for (let i = 0; i < 40 && st.state.settings.appearance.chatBackdrop !== false; i++) await new Promise((r) => setTimeout(r, 100));
    const s = st.state.settings.appearance; assert.deepEqual([s.chatBackdrop, s.chatBackdropOpacity, s.chatBackdropFeather, s.chatBackdropWidth], [false, 80, 60, 100]);
    await page.evaluate(`(() => { const i = document.querySelector("[data-apbackdrop]"); i.checked = true; i.dispatchEvent(new Event("change")); return true; })()`);
    for (let i = 0; i < 40 && st.state.settings.appearance.chatBackdrop !== true; i++) await new Promise((r) => setTimeout(r, 100));
    await page.openThread(tid); const back = await geo();
    assert.equal(back.shown, true); assert.match(back.bg, /0\.8\)/, "remembered after a reload");
  });
  test("an empty chat has no column; no page errors", async () => {
    const empty = st.addThread({ projectId: demo.projectId, title: "Nothing yet" }).id;
    await page.waitFor(`!!document.querySelector('#threadList li[data-id="${empty}"]')`);
    await page.evaluate(`document.querySelector('#threadList li[data-id="${empty}"]').click(); true`);
    await page.waitFor(`!!document.querySelector("#chatList > .empty")`);
    assert.equal((await geo()).shown, false);
    assert.deepEqual(page.errors, []);
  });
});

// ------------------------------------------------------------------ Settings › About
describe("v1.2.34 Settings › About", () => {
  test("About is the very last Settings section", () => {
    assert.deepEqual([...SETTINGS_SECTIONS.at(-1)], ["appinfo", "About"]);
    assert.equal(SETTINGS_SECTIONS.filter(([id]) => id === "appinfo").length, 1);
  });
  test("aboutInfo reads the live package.json (no hardcoded version) and leaks no paths", () => {
    const info = aboutInfo({ pkg: PKG, proc: process, osMod: os, storage: "standalone", shell: "desktop" });
    assert.equal(info.version, PKG.version);
    assert.equal(info.description, PKG.description);
    assert.equal(info.license, PKG.license);
    assert.equal(info.name, "Hivemind Desktop");
    assert.equal(info.runtime.node, process.versions.node);
    assert.equal(info.runtime.platform, process.platform);
    assert.equal(info.runtime.shell, "desktop");
    assert.ok(info.runtime.cpus >= 1);
    const json = JSON.stringify(info);
    for (const leak of [os.homedir(), os.hostname(), os.userInfo().username, ROOT]) assert.ok(!json.includes(leak), `no ${leak.length}-char local identifier`);
    const fake = aboutInfo({ pkg: { version: "9.9.9", license: { type: "Apache-2.0" } }, proc: { versions: {}, uptime: () => { throw new Error("x"); } } });
    assert.equal(fake.version, "9.9.9"); assert.equal(fake.license, "Apache-2.0"); assert.equal(fake.runtime.uptimeSec, 0); assert.equal(fake.runtime.shell, "browser");
  });
  test("aboutHtml shows version, description, license, runtime; escapes everything", () => {
    const html = aboutHtml(aboutInfo({ pkg: PKG, proc: process, osMod: os }));
    assert.ok(html.includes(`data-about-version>v${PKG.version}<`));
    assert.ok(html.includes("<dt>License</dt><dd>MIT</dd>"));
    assert.ok(html.includes(`<dt>Node.js</dt><dd>v${process.versions.node}</dd>`));
    assert.ok(html.includes("Local multi-CLI AI worker hub"));
    assert.match(aboutHtml(null), /Loading app info/);
    assert.match(aboutHtml({ error: "<b>x</b>" }), /&lt;b&gt;x&lt;\/b&gt;/);
    assert.ok(!aboutHtml({ version: "<img src=x>", runtime: {} }).includes("<img"));
    assert.deepEqual([fmtUptime(40), fmtUptime(720), fmtUptime(3 * 3600 + 5 * 60), fmtUptime(2 * 86400 + 3600)], ["40s", "12m", "3h 05m", "2d 1h"]);
  });
  test("Settings fetches GET /api/about when the About section renders (never a hardcoded version)", () => {
    const src = read("web/settings_modal.js");
    assert.match(src, /\} else if \(section === "appinfo"\) \{ \/\/ v1\.2\.34 About \(last section\)\n\s+c\.innerHTML = aboutHtml\(null\);\n\s+api\("\/api\/about"\)/);
    assert.doesNotMatch(src.slice(src.indexOf("export function aboutHtml"), src.indexOf("export function createSettings")), /1\.2\.3\d/, "no version literal in the About UI");
  });
  test("GET /api/about over HTTP: token-protected, returns the package.json version", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1234-"));
    const app = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), homeDir: dataDir,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 4, totalRamGb: 8, platform: "test", detectedAt: 1 }), freemem: () => 4e9, totalmem: () => 8e9, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      claudeUsageFetch: async () => { throw new Error("offline"); }, startScheduler: false,
      requireAuth: true, accessToken: "v1234-test-token",
    });
    try {
      const base = `http://127.0.0.1:${app.port}`;
      assert.equal((await fetch(`${base}/api/about`)).status, 401, "needs the access token like every other /api route");
      const r = await fetch(`${base}/api/about`, { headers: { "x-hivemind-token": "v1234-test-token" } });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.version, PKG.version);
      assert.equal(j.license, "MIT");
      assert.equal(j.runtime.node, process.versions.node);
      assert.ok(!JSON.stringify(j).includes(dataDir), "no data folder path");
    } finally {
      await app.close();
      await rmDirRetry(dataDir);
    }
  });
});

// ------------------------------------------------------------------ persistence audit: zoom, window, panel sizes
describe("v1.2.34 persisted UI state (zoom, window bounds, panel sizes) between sessions", () => {
  test("per-pane zoom is saved to and restored from localStorage; UI scale is a persisted appearance setting", () => {
    const app = read("web/app.js");
    assert.match(app, /const ZOOM_KEY = "hmd_pane_zoom";/);
    assert.match(app, /let paneZoom = \(\(\) => \{ try \{ const o = JSON\.parse\(localStorage\.getItem\(ZOOM_KEY\)/);
    assert.match(app, /localStorage\.setItem\(ZOOM_KEY, JSON\.stringify\(paneZoom\)\)/);
    assert.match(app, /for \(const id of Object\.keys\(paneZoom\)\) applyZoom\(id\);/, "re-applied on load");
    assert.deepEqual(APPEARANCE_RANGES.scale, [85, 120]);
    assert.equal(migrateAppearance({ scale: 110 }).scale, 110);
  });
  test("Tauri shell records + restores window size, position and maximized state (window_state.json)", () => {
    const rs = read("src-tauri/src/lib.rs");
    assert.match(rs, /const WINDOW_STATE_FILE: &str = "window_state\.json";/);
    assert.match(rs, /tauri::WindowEvent::Moved\(_\) \| tauri::WindowEvent::Resized\(_\) => record_window_state\(window\)/);
    assert.match(rs, /tauri::WindowEvent::Destroyed => save_window_states\(window\.app_handle\(\)\)/);
    assert.match(rs, /restore_window_state\(&app, &main, /);
    assert.match(rs, /if st\.maximized \{\n\s+let _ = win\.maximize\(\);/);
  });
  test("resizable panels keep their sizes: dock splitters (layout profile), side preview width, composer height", () => {
    assert.match(read("web/flex_dock.js"), /commit\(layout, \{ render \}\),\s+\/\/ persist a changed layout \(render: false for live splitter resizes\)/);
    const sp = read("web/side_preview.js");
    assert.match(sp, /const savedW = Number\(storage\?\.getItem\?\.\("hmd_sp_w"\)\) \|\| 0;/);
    assert.match(sp, /storage\?\.setItem\?\.\("hmd_sp_w", String\(w\)\)/);
    const app = read("web/app.js");
    assert.match(app, /let composerManual = \(\(\) => \{ const v = Number\(localStorage\.getItem\("hmd_composer_h"\)\)/);
    assert.match(app, /localStorage\.setItem\("hmd_composer_h", String\(composerManual\)\)/);
  });
  test("the new test file is registered in npm test", () => {
    assert.ok(PKG.scripts.test.includes("tests/v1234_layout_settings.test.mjs"));
  });
});
