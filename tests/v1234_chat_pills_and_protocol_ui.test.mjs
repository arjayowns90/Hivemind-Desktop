// v1.2.34 chat pills (new messages, sending status), zero surprise scrolling, browser Ctrl+Enter, lit protocol buttons
// and the hang-watchdog settings.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newestUnseen, firstLineSeen, jumpTopPx, NEW_PILL_TEXT } from "../web/chat_pills.js";
import { resolveAddressInput } from "../server/browser_engine.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("v1.2.34 unit: new-messages pill", () => {
  test("newest reply after what was seen; the user's own messages never count", () => {
    const m = [{ role: "user" }, { role: "queen" }, { role: "worker" }, { role: "user" }];
    assert.equal(newestUnseen(m, 1), 2); assert.equal(newestUnseen(m, 3), -1); assert.equal(newestUnseen(m, 4), -1); assert.equal(newestUnseen(null, 0), -1);
  });
  test("the first line lands at the 40 % rest height and counts as seen once inside the view", () => {
    assert.equal(jumpTopPx(1000), 600, "40 % of the view stays below it");
    assert.equal(firstLineSeen(970, 1000), true); assert.equal(firstLineSeen(990, 1000), false); assert.equal(firstLineSeen(-400, 1000), true, "scrolled past");
    assert.equal(NEW_PILL_TEXT, "▾ new messages ▾");
  });
  test("a background render never scrolls the chat", () => {
    const app = read("web/app.js");
    assert.match(app, /function scrollChat\(force = false\) \{\n  if \(!force\) \{ requestAnimationFrame\(\(\) => requestAnimationFrame\(updateNewPill\)\); return; \}/);
    assert.ok(!/force \|\| atBottom/.test(app), "split chat panes do not follow replies either");
  });
});

describe("v1.2.34 unit: browser address bar", () => {
  test("Ctrl+Enter is passed on and turns a bare word into www.<word>.com", () => {
    const p = read("web/browser_panel.js");
    assert.match(p, /go\(urlInput\.value, \{ ctrlEnter: Boolean\(e\.ctrlKey\) \}\)/);
    assert.match(p, /placeholder="Search Google or type a URL\.\.\."/);
    const r = resolveAddressInput("youtube", { ctrlEnter: true });
    assert.equal(typeof r === "string" ? r : r.url, "https://www.youtube.com/");
  });
});

describe("v1.2.34 real headless Chrome: chat pills, protocol buttons, watchdog settings", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; let tid; let st;
  const say = (text, role = "queen") => st.addMessage(tid, { role, text });
  const long = (n, t = "A line of text in the reply.") => Array.from({ length: n }, () => t).join("\n\n");
  const view = () => page.evaluate(`(() => { const s = document.getElementById("chatScroll"); const p = document.getElementById("newMsgPill"); const last = [...document.querySelectorAll("#chatList > [data-mi]")].pop(); return { top: Math.round(s.scrollTop), h: s.clientHeight, pill: !p.hidden, text: p.textContent, rel: last.getBoundingClientRect().top - s.getBoundingClientRect().top }; })()`);
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } }); st = demo.app.store;
    tid = st.addThread({ projectId: demo.projectId, title: "Pills" }).id;
    for (let i = 0; i < 8; i++) { say(`Question ${i}`, "user"); say(`Answer ${i}\n\n${long(8)}`); }
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
    await page.openThread(tid); await sleep(700);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("a reply that lands in view: follows smoothly when parked at bottom, no pill (v1.3.29 smart auto-scroll)", async () => {
    const a = await view(); assert.equal(a.pill, false);
    say(`Short\n\n${long(12)}`); await sleep(500);
    const b = await view(); assert.ok(b.top >= a.top, "smart auto-scroll follows when parked at bottom"); assert.equal(b.pill, false, "no pill when already at bottom");
  });
  test("replies below the view (when scrolled up): the view stays put and the pill shows above the chat box", async () => {
    await page.evaluate(`document.getElementById("chatScroll").scrollTop = 200`); await sleep(200);
    const a = await view();
    say(`Below\n\n${long(40)}`, "worker"); say(`Newest reply\n\n${long(40)}`); await sleep(600);
    const b = await view(); assert.equal(b.top, a.top, "zero surprise scrolling"); assert.equal(b.pill, true); assert.equal(b.text, "▾ new messages ▾");
    const g = await page.evaluate(`(() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { t: b.top, b: b.bottom }; }; return { pill: r("newMsgPill"), box: r("composerBox"), wrap: r("composerWrap") }; })()`);
    assert.ok(g.pill.b <= g.wrap.t + 1 && g.pill.b < g.box.t, JSON.stringify(g));
  });
  test("a click puts the first line of the newest message at the 40 % rest height and hides the pill", async () => {
    const c = await page.evaluate(`(() => { const r = document.getElementById("newMsgPill").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await page.click(...c); await sleep(500);
    const b = await view(); assert.equal(b.pill, false); assert.ok(Math.abs(b.rel - b.h * 0.6) <= 3, JSON.stringify(b));
  });
  test("scrolling down to the new message hides the pill too", async () => {
    await page.evaluate(`document.getElementById("chatScroll").scrollTop = 200`); await sleep(200);
    say(`Another\n\n${long(20)}`); await sleep(500); assert.equal((await view()).pill, true);
    await page.evaluate(`(() => { const s = document.getElementById("chatScroll"); s.scrollTop = s.scrollHeight; return true; })()`); await sleep(400);
    assert.equal((await view()).pill, false);
  });
  test("opening another thread shows no pill; coming back keeps the exact spot", async () => {
    await page.evaluate(`document.getElementById("chatScroll").scrollTop = 900`); await sleep(400); const a = await view();
    await page.evaluate(`document.querySelector('#threadList li[data-id="${demo.threadId}"]').click()`); await sleep(400);
    assert.equal(await page.evaluate(`document.getElementById("newMsgPill").hidden`), true);
    await page.evaluate(`document.querySelector('#threadList li[data-id="${tid}"]').click()`); await sleep(600);
    const b = await view(); assert.ok(Math.abs(b.top - a.top) <= 3, `${b.top} vs ${a.top}`);
  });
  test("'Sending message…' sits above the chat box while the send is in flight and then goes away", async () => {
    await page.evaluate(`(() => { const f = window.fetch; window.__f = f; window.fetch = async (u, o) => { if (/\\/message$/.test(String(u))) await new Promise((r) => { window.__go = r; }); return f(u, o); }; const c = document.getElementById("composer"); c.value = "hello"; c.dispatchEvent(new Event("input")); document.getElementById("btnSend").click(); return true; })()`);
    await page.waitFor(`!document.getElementById("chatStatusPill").hidden`, 3000);
    const g = await page.evaluate(`(() => { const p = document.getElementById("chatStatusPill"); const t = document.getElementById("composer").getBoundingClientRect(); const r = p.getBoundingClientRect(); return { text: p.textContent, b: r.bottom, t: t.top }; })()`);
    assert.equal(g.text, "Sending message…"); assert.ok(g.b < g.t, JSON.stringify(g));
    await page.evaluate(`window.fetch = window.__f; window.__go(); true`);
    await page.waitFor(`document.getElementById("chatStatusPill").hidden`, 6000);
    await page.evaluate(`window.__hmd.chatPills.status("Queen Bee is busy — message queued (#1)"); true`);
    const q = await page.evaluate(`(() => [document.getElementById("chatStatusPill").getBoundingClientRect().bottom, document.getElementById("composer").getBoundingClientRect().top])()`);
    assert.ok(q[0] < q[1]);
  });
  test("each protocol lights up in its own colour; the other three stay recessed", async () => {
    const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
    const seen = {};
    for (const p of ["full_tilt", "normal", "wind_down", "end_now"]) {
      st.setProtocol(p); await page.waitFor(`document.querySelector('#protoSeg button[data-p="${p}"]').classList.contains("on")`, 4000); await sleep(250);
      const r = await page.evaluate(`[...document.querySelectorAll("#protoSeg button")].map((b) => { const c = getComputedStyle(b); return { p: b.dataset.p, on: b.classList.contains("on"), bg: c.backgroundColor, shadow: c.boxShadow, w: c.fontWeight, border: c.borderTopColor }; })`);
      const on = r.filter((x) => x.on); assert.equal(on.length, 1); seen[p] = rgb(on[0].bg);
      assert.equal(on[0].w, "700"); assert.notEqual(on[0].shadow, "none", "outer glow"); assert.notEqual(on[0].border, on[0].bg);
      for (const x of r.filter((y) => !y.on)) { assert.match(x.bg, /rgba\(0, 0, 0, 0\)/); assert.equal(x.shadow, "none"); }
    }
    const [a, n, w, e] = ["full_tilt", "normal", "wind_down", "end_now"].map((k) => seen[k]);
    assert.ok(a[0] > 200 && a[1] > 150 && a[2] < 60, `amber ${a}`); assert.ok(n[2] > 200 && n[0] < 80, `blue ${n}`);
    assert.ok(w[0] > 200 && w[1] > 70 && w[1] < 150, `orange ${w}`); assert.ok(e[0] > 180 && e[1] < 60, `red ${e}`);
    st.setProtocol("normal");
  });
  test("Worker / Queen Hang Watchdog: shown in Account Safety Guards, saved, 0 = off, bad values refused", async () => {
    await page.evaluate(`document.getElementById("btnSettings").click(); true`);
    await page.waitFor(`!!document.querySelector('#modalBack [data-safety="workerStallSec"]')`, 4000);
    assert.equal(await page.evaluate(`document.querySelector('[data-safety="queenStallSec"]').value`), "240");
    const save = (w, q) => page.evaluate(`(() => { for (const [k, v] of [["workerStallSec", ${w}], ["queenStallSec", ${q}]]) { const i = document.querySelector('[data-safety="' + k + '"]'); i.value = v; i.dispatchEvent(new Event("input")); } document.querySelector("#modalBack [data-save]").click(); return true; })()`);
    await save(30, 300); await sleep(500); assert.equal(st.state.settings.safety.workerStallSec, 360, "30 s is refused");
    await save(0, 300); await sleep(600);
    assert.equal(st.state.settings.safety.workerStallSec, 0); assert.equal(st.state.settings.safety.queenStallSec, 300);
  });
  test("no page errors", () => assert.deepEqual(page.errors, []));
});
