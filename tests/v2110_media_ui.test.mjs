// v2.11.0 Media Studio in a real headless Chrome (MED-08): fetched on the first open only, one import for quick opens, recovery
// after a failed one, typing and quick edits survive live updates, another project's late answers are dropped, players stop when
// the panel is hidden, a v8 layout gains the panel without losing its own shape, and nothing spills sideways in a small window.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { drawMediaArt, mediaDemoOptions, seedMediaDemo } from "../scripts/media_demo.mjs";
import { defaultLayout, migrateLayout, LAYOUT_VERSION, listPanels, splitNode, tabsNode } from "../web/flex_tree.js";

const chrome = findBrowser(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const J = JSON.stringify;

test("v8 -> v9: a saved profile gains Media once in its stage and keeps its own panels, order and sizes", () => {
  const tree = splitNode("row", [tabsNode(["threads"]), tabsNode(["plan", "chat", "sketch"], "plan"), tabsNode(["browser"])], [20, 50, 30]); const old = { ...defaultLayout(), version: 8, active: "Mine", profiles: { Mine: tree } };
  const next = migrateLayout(JSON.parse(J(old))); assert.equal(LAYOUT_VERSION, 9); assert.equal(next.version, 9); assert.equal(next.active, "Mine"); const ids = listPanels(next.profiles.Mine);
  assert.equal(ids.filter((x) => x === "media").length, 1); assert.deepEqual(ids.filter((x) => x !== "media"), listPanels(tree)); assert.deepEqual(next.profiles.Mine.sizes, tree.sizes); assert.deepEqual(migrateLayout(JSON.parse(J(next))), next, "a second load changes nothing");
});

describe("in the window", { skip: chrome ? false : "no Chrome / Edge", timeout: 150_000 }, () => {
  let demo; let page; let seeded; let pid; const P = "/api/v2/media/";
  const call = async (method, p, body) => { const r = await fetch(demo.url + p, { method, headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, ...(body ? { body: J(body) } : {}) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${J(j)}`); return j; };
  const ev = (x) => page.evaluate(x); const click = (sel) => ev(`(() => { const b = document.querySelector(${J(sel)}); if (!b) throw new Error("no " + ${J(sel)}); b.click(); return true; })()`); const see = (x, ms = 8000) => page.waitFor(x, ms);
  const view = async (v) => { await click(`[data-med-view="${v}"]`); await sleep(120); }; const fetched = () => ev(`performance.getEntriesByType("resource").filter((r) => /media_studio\\.js/.test(r.name)).length`);
  const text = () => ev(`document.querySelector("#view-media").innerText`); const shots = async () => (await call("GET", `${P}overview?projectId=${pid}`)).shots;
  before(async () => {
    demo = await startDemo({ serverOptions: { requireAuth: true, mediaOptions: mediaDemoOptions() } }); pid = demo.projectId;
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`); await page.openThread(demo.threadId);
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("nothing is fetched at start; a failed first load says so and one click repairs it", async () => {
    assert.equal(await fetched(), 0); await page.S("Network.enable"); await page.S("Network.setBlockedURLs", { urls: ["*media_studio.js*"] });
    await click('#tabs .tab[data-tab="media"]'); await see(`/could not be loaded/.test(document.querySelector("#view-media").innerText)`); await page.S("Network.setBlockedURLs", { urls: [] });
    await click("#view-media button"); await see(`document.querySelectorAll("[data-med-view]").length === 5`); assert.deepEqual(await ev(`[...document.querySelectorAll("[data-med-view]")].map((b) => b.textContent)`), ["Storyboard", "Shot", "Bible", "Reel", "Connections"]);
  });

  test("quick opens share one import, and the first open can come from a saved layout", async () => {
    await page.openThread(demo.threadId); await ev(`(() => { for (const t of ["media", "chat", "media", "plan", "media"]) document.querySelector('#tabs .tab[data-tab="' + t + '"]').click(); return true; })()`);
    await see(`!!document.querySelector("[data-med-view]")`); assert.equal(await fetched(), 1); assert.equal(await ev(`document.querySelectorAll(".med-bar").length`), 1); await sleep(600); // the layout is saved with Media on top
    await page.openThread(demo.threadId); await see(`!!document.querySelector("#view-media [data-med-view]")`); assert.equal(await fetched(), 1); assert.match(await text(), /No storyboard yet/); assert.deepEqual(page.errors, []);
  });

  test("a filled project: cards, compiled prompt, and only tools that passed their check", async () => {
    seeded = await seedMediaDemo({ call, projectId: pid, art: await drawMediaArt(page.evaluate), tmpDir: demo.dataDir }); await see(`document.querySelectorAll(".med-card").length === 6`); // came in live
    await click(`[data-med="open-shot"][data-id="${seeded.shots[0].id}"]`); await see(`/slow push in/.test(document.querySelector(".med-prompt")?.textContent || "")`); const t = await text();
    assert.match(t, /Run in ComfyUI/); assert.match(t, /Open Kling/); assert.match(t, /Open in Higgsfield Web/); assert.ok(!/Check price|Spend credits/.test(t), "not signed in: no paid button at all");
    await call("POST", `${P}comfy/address`, { url: "http://127.0.0.1:8199" }); await see(`!/Run in ComfyUI/.test(document.querySelector("#view-media").innerText)`); assert.match(await text(), /appear here once they are set up/);
  });

  test("two quick edits both arrive; a live update never eats what is being typed", async () => {
    const id = seeded.shots[0].id; const set = (k, v) => `{ const e = document.querySelector('[data-med-shot="${k}"]'); e.value = ${J(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); }`;
    await ev(`(() => { ${set("title", "Harbor, late")} ${set("setting", "Quiet bay")} ${set("mood", "epic")} return true; })()`); for (let i = 0; i < 40; i++) { if ((await shots()).find((s) => s.id === id).mood === "epic") break; await sleep(50); }
    const s = (await shots()).find((x) => x.id === id); assert.deepEqual([s.title, s.setting, s.mood], ["Harbor, late", "Quiet bay", "epic"]);
    await ev(`(() => { const e = document.querySelector('[data-med-shot="action"]'); e.focus(); e.value = "half a sente"; return true; })()`); await call("POST", `${P}boards`, { projectId: pid, title: "Second film" }); await sleep(900);
    assert.equal(await ev(`document.activeElement.value`), "half a sente"); await ev(`(() => { document.activeElement.value = "The boat turns."; document.activeElement.dispatchEvent(new Event("change", { bubbles: true })); document.activeElement.blur(); return true; })()`); await see(`/The boat turns/.test(document.querySelector(".med-prompt").textContent)`);
  });

  test("a slow reload that started before a save never brings the older shot back", async () => {
    const id = seeded.shots[0].id; await ev(`(() => { const f = window.fetch; window.__slow = 0; window.fetch = async (u, o) => { const r = await f(u, o); if (/media.overview/.test(String(u)) && !window.__slow++) await new Promise((k) => setTimeout(k, 900)); return r; }; return true; })()`);
    await call("POST", `${P}boards`, { projectId: pid, title: "Slow" }); await see(`window.__slow > 0`); const set = (v) => ev(`(() => { const e = document.querySelector('[data-med-shot="title"]'); e.value = ${J(v)}; e.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await sleep(100); await set("First"); await sleep(1100); await set("Second"); for (let i = 0; i < 40; i++) { if ((await shots()).find((s) => s.id === id).title === "Second") break; await sleep(50); } assert.equal((await shots()).find((s) => s.id === id).title, "Second"); await see(`document.querySelector('[data-med-shot="title"]').value === "Second"`);
  });

  test("a motion sketch is drawn on the frame; the picture itself stays, a guide is added", async () => {
    const id = seeded.shots[2].id; await view("board"); await click(`[data-med="open-shot"][data-id="${id}"]`); await see(`!!document.querySelector('[data-med="sketch"]')`); await click('[data-med="sketch"]'); await see(`document.querySelector(".med-frame")?.naturalWidth === 1280 && document.querySelector(".med-stage .sp-draw")?.clientWidth > 100`);
    const r = await ev(`(() => { const c = document.querySelector(".med-stage .sp-draw"); c.scrollIntoView({ block: "center" }); const b = c.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })()`); const at = (x, y) => [r[0] + r[2] * x, r[1] + r[3] * y];
    await page.mouse("mousePressed", ...at(.2, .5)); for (const x of [.4, .6, .8]) await page.mouse("mouseMoved", ...at(x, .5)); await page.mouse("mouseReleased", ...at(.8, .5), { buttons: 0 }); await click('[data-med="sketch-save"]'); await see(`/1 motion mark in the prompt/.test(document.querySelector("#view-media").innerText)`);
    const s = (await shots()).find((x) => x.id === id); assert.equal(s.startFrameId, seeded.shots[2].startFrameId); assert.equal(s.sketch.strokes[0].tool, "arrow"); assert.ok(s.sketch.guideId && s.sketch.guideId !== s.startFrameId); await see(`/left.*right/s.test(document.querySelector(".med-prompt").textContent)`);
  });

  test("hiding the panel stops its player", async () => {
    await view("reel"); await see(`document.querySelector(".med-render video")?.readyState >= 1`); await ev(`(() => { const v = document.querySelector(".med-render video"); v.muted = true; v.loop = true; window.__v = v; return v.play().then(() => true); })()`); assert.equal(await ev(`window.__v.paused`), false);
    await click('#tabs .tab[data-tab="chat"]'); await see(`window.__v.paused`); await click('#tabs .tab[data-tab="media"]');
  });

  test("the Queen's draft shots are offered as they arrive and imported on a click only", async () => {
    await view("board"); await see(`document.querySelectorAll(".med-card").length === 6`); const list = [{ title: "Gulls", action: "Gulls circle the tower." }, { title: "Rope", action: "A rope snaps.", shotSize: "close-up" }];
    demo.app.store.addMessage(demo.threadId, { role: "queen", text: `Two ideas:\n\n\`\`\`json\n${J({ shots: list })}\n\`\`\`\n` }); await see(`/Import 2 draft shots/.test(document.querySelector("[data-med-drafts]")?.textContent || "")`);
    assert.equal((await shots()).filter((s) => s.title === "Gulls").length, 0, "nothing by itself"); await click('[data-med="import-drafts"]'); await see(`document.querySelectorAll(".med-card").length === 8`); for (const s of (await shots()).filter((x) => list.some((l) => l.title === x.title))) await call("DELETE", `${P}shots/${s.id}?confirm=true`); await see(`document.querySelectorAll(".med-card").length === 6`);
  });

  test("the price step: nothing is sent before the second click, an edit takes the offer away, and two fast clicks send once", async () => {
    await page.openThread(demo.threadId); await see(`!!document.querySelector(".med-card")`); const id = seeded.shots[4].id; // no start frame
    await ev(`(() => { const f = window.fetch; window.__paid = { offer: 0, submit: [] }; const json = (v) => Promise.resolve(new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } })); window.fetch = async (u, o) => { const p = String(u);
      if (p.endsWith("media/connections")) { const c = await (await f(u, o)).json(); return json({ ...c, higgsfield: { connected: true, signingIn: false, account: "demo", error: "", checked: true, balance: 40, image: null, video: { models: ["demo-video"] }, references: false } }); }
      if (p.endsWith("higgsfield/offer")) { window.__paid.offer++; return json({ approval: "one-time", expiresAt: Date.now() + 120000, price: { kind: "unknown", credits: null, label: "Spend credits (cost unknown)", notice: "Uses credits via MCP. The cost is not known before the run." }, durationSec: 3, aspect: "16:9", model: "demo-video", references: 0 }); }
      if (p.endsWith("higgsfield/submit")) { window.__paid.submit.push(JSON.parse(o.body)); await new Promise((r) => setTimeout(r, 250)); return json({ run: { id: "r1", status: "submitted" } }); } return f(u, o); }; return true; })()`);
    await call("POST", `${P}boards`, { projectId: pid, title: "Wake" }); await sleep(700); await click(`[data-med="open-shot"][data-id="${id}"]`); await see(`!!document.querySelector('[data-med="offer"]')`); await click('[data-med="offer"]'); await see(`!!document.querySelector('[data-med="spend"]')`);
    const t = await ev(`document.querySelector(".med-offer").innerText`); assert.match(t, /Uses credits via MCP/); assert.match(t, /Spend credits \(cost unknown\)/); assert.match(t, /Open in Higgsfield Web/); assert.ok(!/free|unlimited/i.test(t)); assert.equal(await ev(`window.__paid.submit.length`), 0);
    await ev(`(() => { const e = document.querySelector('[data-med-shot="subject"]'); e.value = "Mara"; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); assert.equal(await ev(`!!document.querySelector('[data-med="spend"]')`), false, "typing ends the offer"); await ev(`(() => { document.querySelector('[data-med-shot="subject"]').dispatchEvent(new Event("change", { bubbles: true })); return true; })()`); await sleep(500);
    await see(`!!document.querySelector('[data-med="offer"]:not([disabled])')`); await click('[data-med="offer"]'); await see(`!!document.querySelector('[data-med="spend"]')`); await ev(`(() => { const b = document.querySelector('[data-med="spend"]'); b.click(); b.click(); return true; })()`); await sleep(700);
    assert.deepEqual(await ev(`window.__paid.submit.map((x) => [x.approval, x.shotId, x.kind, x.model])`), [["one-time", id, "video", "demo-video"]]); await page.openThread(demo.threadId); await see(`!!document.querySelector(".med-card")`);
  });

  /** The page answers these paths itself: `rules` is the body of an async function (p, o, real) that returns a Response or nothing. */
  const mock = (rules) => ev(`(() => { const f = window.fetch; const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } }); const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const rule = async (p, o, real) => { ${rules} }; window.fetch = async (u, o) => (await rule(String(u), o || {}, () => f(u, o))) || f(u, o); return true; })()`);
  const fresh = async (rules = "") => { await page.openThread(demo.threadId); await click('#tabs .tab[data-tab="media"]'); await see("!!document.querySelector('[data-med-view]')"); await view("board"); await see(`!!document.querySelector(".med-card")`); if (rules) await mock(rules); }; const openShot = async (id) => { await view("board"); await click(`[data-med="open-shot"][data-id="${id}"]`); await see(`!!document.querySelector('[data-med="handoff"]') && !!document.querySelector(".med-prompt")`); }; const set = (k, v) => ev(`(() => { const e = document.querySelector('[data-med-shot="${k}"]'); e.value = ${J(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  const VOICES = `if (p.endsWith("media/connections")) { const c = await (await real()).json(); return json({ ...c, voices: window.__voices || c.voices }); }`;

  test("1440 x 900: the prompt and every way to send it are visible without scrolling", async () => {
    await page.viewport(1440, 900); await fresh(`if (p.endsWith("media/connections")) { const c = await (await real()).json(); return json({ ...c, comfy: { ...c.comfy, checked: { ok: true, device: { name: "Demo GPU", vramGb: 16 }, starter: true, checkpoints: ["demo.safetensors"] } }, higgsfield: { enabled: true, connected: true, signingIn: false, account: "demo", error: "", checked: true, balance: 40, image: null, video: { models: ["demo-video"] }, references: true } }); }`);
    await call("POST", `${P}boards`, { projectId: pid, title: "Look" }); await sleep(600); for (const i of [0, 4]) { await openShot(seeded.shots[i].id); await see(`!!document.querySelector('[data-med="offer"]')`);
      const r = await ev(`(() => { const b = document.querySelector(".med-body"); const f = b.getBoundingClientRect(); return { top: b.scrollTop, out: [".med-prompt", '[data-med="copy-prompt"]', '[data-med="handoff"][data-id="kling"]', '[data-med="handoff"][data-id="higgsfield"]', '[data-med="comfy-run"]', '[data-med="offer"]'].filter((q) => { const e = document.querySelector(q); const x = e?.getBoundingClientRect(); return !x || !x.width || x.top < f.top || x.bottom > f.bottom || x.right > f.right; }) }; })()`); assert.deepEqual(r, { top: 0, out: [] }, `shot ${i + 1}`); }
  });

  test("a button is off while its job runs and always comes back, also after an error; the others keep working", async () => {
    await fresh(`if (p.endsWith("media/handoff")) { await wait(400); return json({ error: "made-up trouble" }, 500); }`); await openShot(seeded.shots[1].id); const off = (id) => ev(`document.querySelector('[data-med="handoff"][data-id="${id}"]').disabled`);
    await click('[data-med="handoff"][data-id="kling"]'); await sleep(60); assert.deepEqual([await off("kling"), await off("higgsfield"), await ev(`document.querySelector('[data-med="next-shot"]').disabled`)], [true, false, false]); await see(`!document.querySelector('[data-med="handoff"][data-id="kling"]').disabled`); assert.match(await ev("document.body.innerText"), /made-up trouble/);
    await click('[data-med="handoff"][data-id="kling"]'); await click('[data-med="next-shot"]'); await see(`/Shot 3 of/.test(document.querySelector(".med-title").textContent)`); await see(`!document.querySelector('[data-med="handoff"][data-id="kling"]').disabled`);
  });

  test("a handoff waits for the last edit, and an edit that got lost on the way is sent again first", async () => {
    const id = seeded.shots[1].id; await fresh(`if (o.method === "PATCH" && p.includes("media/shots/")) { window.__p = (window.__p || 0) + 1; if (window.__p === 1) throw new TypeError("Failed to fetch"); await wait(300); } if (p.endsWith("media/handoff")) { const r = await real(); const j = await r.clone().json(); window.__sent = j.prompt; return json({ ...j, url: "about:blank" }); }`); await openShot(id);
    await set("action", "Elias counts the steps aloud."); await sleep(150); assert.equal(await ev(`document.querySelector('[data-med-shot="action"]').value`), "Elias counts the steps aloud.", "a lost edit stays on the screen"); await click('[data-med="handoff"][data-id="kling"]'); await see("!!window.__sent"); await sleep(400); assert.match(await ev("window.__sent"), /counts the steps aloud/); assert.equal((await shots()).find((s) => s.id === id).action, "Elias counts the steps aloud.");
  });

  test("a voice of this PC is chosen first; the online one only by hand, and it says where the text goes", async () => {
    await fresh(`${VOICES} if (p.endsWith("media/voice")) { window.__v = JSON.parse(o.body).engine; return json({ error: "made-up" }, 500); }`); await ev(`(window.__voices = [{ id: "piper", label: "Piper", offline: true }, { id: "edge", label: "Edge (online)", offline: false }], true)`); await call("POST", `${P}boards`, { projectId: pid, title: "Voices" }); await sleep(600); await view("reel");
    const now = () => ev(`[document.querySelector('[data-med-ui="engine"]').value, document.querySelector('[data-med="voice"]').disabled, /to Microsoft/.test(document.querySelector("#view-media").innerText)]`); assert.deepEqual(await now(), ["piper", false, false]); await click('[data-med="voice"]'); await see(`window.__v === "piper"`);
    await ev(`(window.__voices = [{ id: "edge", label: "Edge (online)", offline: false }], true)`); await call("POST", `${P}boards`, { projectId: pid, title: "Voices 2" }); await see(`document.querySelector('[data-med-ui="engine"]').value === ""`); assert.deepEqual(await now(), ["", true, true]); await ev(`(() => { const e = document.querySelector('[data-med-ui="engine"]'); e.value = "edge"; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`); assert.deepEqual(await now(), ["edge", false, true]);
  });

  test("the Higgsfield card: gone when switched off, and explained without the desktop sign-on", async () => {
    await fresh(`if (p.endsWith("media/connections")) { const c = await (await real()).json(); return json({ ...c, higgsfield: { ...c.higgsfield, ...window.__h } }); }`); const look = async (h) => { await ev(`(window.__h = ${J(h)}, true)`); await call("POST", `${P}boards`, { projectId: pid, title: "Card" }); await sleep(700); await view("connections"); return text(); };
    assert.match(await look({}), /Higgsfield credits[\s\S]*Sign in/); const d = await look({ desktopOnly: true }); assert.match(d, /desktop app only/i); assert.equal(await ev(`!!document.querySelector('[data-med="sign-in"]')`), false); assert.doesNotMatch(await look({ enabled: false }), /Higgsfield credits/); await openShot(seeded.shots[0].id); assert.match(await text(), /Open in Higgsfield Web/);
  });

  test("another chat of the same project: the drafts of the old one are gone; another project: its idea text and late edits stay apart", async () => {
    await fresh(`if (o.method === "PATCH" && p.includes("media/shots/")) await wait(350);`); await see(`/Import 2 draft shots/.test(document.querySelector("[data-med-drafts]")?.textContent || "")`); const pick = async (id) => { await see(`!!document.querySelector('[data-thread="${id}"], [data-id="${id}"]')`); await click(`[data-thread="${id}"], [data-id="${id}"]`); };
    const same = demo.app.store.addThread({ projectId: pid, title: "Same film, other chat" }); await pick(same.id); await see(`!document.querySelector("[data-med-drafts]").textContent`); await sleep(300); assert.equal(await ev(`document.querySelector("[data-med-drafts]").textContent`), "");
    await ev(`(() => { const e = document.querySelector('[data-med-ui="idea"]'); e.value = "a fox"; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); const id = seeded.shots[3].id; await openShot(id); await set("subject", "Two edits"); await set("setting", "both arrive"); // both are still on their way
    const other = demo.app.store.state.projects.find((p) => p.id !== pid); const t = demo.app.store.addThread({ projectId: other.id, title: "Late edits" }); await pick(t.id); await see(`window.__hmd.mediaStudio().state().projectId === ${J(other.id)}`); await view("board"); const old = async () => (await shots()).find((s) => s.id === id); for (let i = 0; i < 60 && (await old()).setting !== "both arrive"; i++) await sleep(50); assert.deepEqual([(await old()).subject, (await old()).setting], ["Two edits", "both arrive"]);
    assert.ok(!/a fox/.test(await ev(`document.querySelector('[data-med-ui="idea"]')?.value || ""`))); await pick(demo.threadId); await see(`document.querySelectorAll(".med-card").length === 6`); assert.equal(await ev(`document.querySelector('[data-med-ui="idea"]').value`), "a fox"); assert.deepEqual(page.errors, []);
  });

  test("another project: old rows are gone at once and a late answer for the old one is dropped", async () => {
    const other = demo.app.store.state.projects.find((p) => p.id !== pid); const t = demo.app.store.addThread({ projectId: other.id, title: "Other film" }); await view("board"); await see(`document.querySelectorAll(".med-card").length === 6`);
    await ev(`(() => { const f = window.fetch; window.__late = 0; window.fetch = (u, o) => (/media\\/overview\\?projectId=${pid}/.test(String(u)) ? f(u, o).then((r) => new Promise((ok) => setTimeout(() => { window.__late++; ok(r); }, 1200))) : f(u, o)); return true; })()`);
    await call("POST", `${P}boards`, { projectId: pid, title: "Third film" }); await sleep(450); // its slow reload is on the way
    await see(`!!document.querySelector('[data-thread="${t.id}"], [data-id="${t.id}"]')`); await click(`[data-thread="${t.id}"], [data-id="${t.id}"]`); await see(`window.__hmd.mediaStudio().state().projectId === ${J(other.id)}`); assert.equal(await ev(`document.querySelectorAll(".med-card").length`), 0);
    await see(`window.__late > 0`); await sleep(200); assert.equal(await ev(`document.querySelectorAll(".med-card").length`), 0); assert.match(await text(), /No storyboard yet/);
  });

  test("a small window: every page fits its width, the top bar too, and nothing threw", async () => {
    await page.openThread(demo.threadId); await see(`!!document.querySelector(".med-card")`);
    for (const [w, h] of [[1000, 700], [760, 640]]) {
      await page.viewport(w, h); await sleep(400); assert.equal(await ev(`document.querySelectorAll("#tabs .tab").length`), 10); const bar = await ev(`(() => { const t = document.querySelector("#tabs").getBoundingClientRect(); return [document.documentElement.scrollWidth, innerWidth]; })()`); assert.ok(bar[0] <= bar[1], `window ${w}: ${bar}`);
      for (const v of ["board", "shot", "bible", "reel", "connections"]) { await view(v); const o = await ev(`(() => { const b = document.querySelector(".med-body"); const r = b.getBoundingClientRect(); return { w: [b.scrollWidth, b.clientWidth], out: [...b.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > r.right + 1 && !e.closest(".med-stage, .med-card-in")).map((e) => e.className || e.tagName).slice(0, 4) }; })()`); assert.ok(o.w[0] <= o.w[1] && !o.out.length, `${v} at ${w}: ${J(o)}`); }
    }
    assert.deepEqual(page.errors, []); if (process.env.MEDIA_UI_SHOT) { fs.mkdirSync(process.env.MEDIA_UI_SHOT, { recursive: true }); await page.screenshot(path.join(process.env.MEDIA_UI_SHOT, "narrow.png")); }
  });
});
