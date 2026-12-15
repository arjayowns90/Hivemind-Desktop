// v1.2.34 regression tests: chat scroll stability across seasonal flair toggles, ticking relative timestamps,
// settings refreshes, and long threads with content-visibility: auto.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chatPartSig, footTimeHtml, pinToBottom } from "../web/render_utils.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();

describe("v1.2.34 chat scroll stability (unit)", () => {
  test("chatPartSig ignores ticking relative footer timestamps ('1m ago' -> '2m ago') so unchanged DOM nodes stay intact", () => {
    const at = Date.now() - 60_000;
    const foot1 = footTimeHtml(at, { now: at + 65_000 });
    const foot2 = footTimeHtml(at, { now: at + 185_000 });
    assert.ok(foot1.includes("1m ago") && foot2.includes("3m ago"));
    assert.ok(foot1.includes(`data-at="${at}"`), "footTimeHtml stamps data-at for in-place timestamp refresh");
    const part1 = `<div class="msg queen" data-mi="0"><div class="msg-body"><p>Hello</p></div><div class="msg-foot">${foot1}</div></div>`;
    const part2 = `<div class="msg queen" data-mi="0"><div class="msg-body"><p>Hello</p></div><div class="msg-foot">${foot2}</div></div>`;
    assert.equal(chatPartSig(part1), chatPartSig(part2), "relative timestamp tick must never change chatPartSig");
  });

  test("pinToBottom settles through multi-frame content-visibility growth and lands on the exact tail rest target", () => {
    const q = [];
    const el = {
      scrollHeight: 4000, clientHeight: 900, scrollTop: 0, isConnected: true,
      addEventListener() {}, removeEventListener() {},
    };
    pinToBottom(el, { frames: 24, tail: 225, raf: (fn) => q.push(fn) });
    // Simulate content-visibility expanding messages over 10 animation frames after the initial pin
    for (let i = 0; i < 10; i++) {
      el.scrollHeight += 200;
      const fn = q.shift();
      if (fn) fn();
    }
    while (q.length) q.shift()();
    const expected = el.scrollHeight - el.clientHeight - 225;
    assert.equal(el.scrollTop, expected, "pinToBottom settles at exact 40 % rest target even after 10 frames of growth");
  });
});

describe("v1.2.34 chat scroll stability (real headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 90_000 }, () => {
  test("cycling all seasonal flair modes never moves chat from 40 % default rest OR a user-chosen scroll position", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-scroll-stab-"));
    const demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: ["atlas-web"] }, serverOptions: { requireAuth: true } });
    const tid = demo.app.store.state.threads[0].id;
    const msgs = demo.app.store.state.messages[tid];
    for (let i = 0; i < 40; i++) {
      msgs.push({
        id: `m_stab_${i}`, threadId: tid, role: i % 2 ? "queen" : "user",
        text: `Message #${i}\n\n` + Array.from({ length: 6 }, (_, k) => `- Bullet ${k + 1} with realistic wrapped lines for scroll stability testing.`).join("\n"),
        at: Date.now() - (40 - i) * 60_000,
      });
    }
    let page;
    try {
      page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900, browserPath: BROWSER });
      await page.waitFor(`document.querySelectorAll("#chatList [data-mi]").length >= 40`, 15_000);
      await new Promise((r) => setTimeout(r, 900));

      const readPos = () => page.evaluate(`(() => {
        const sc = document.getElementById("chatScroll");
        const list = document.getElementById("chatList");
        const last = [...list.querySelectorAll("[data-mi]")].pop();
        return {
          mode: window.__hmd.seasons.mode,
          top: Math.round(sc.scrollTop),
          ch: sc.clientHeight,
          gap: last ? Math.round(sc.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom) : null,
        };
      })()`);

      // 1. Default rest lands with the newest message ~40 % above the composer (not pushed down to the bottom)
      const init = await readPos();
      const targetGap = Math.round(init.ch * 0.4);
      assert.ok(Math.abs(init.gap - targetGap) <= 24, `default rest gap ${init.gap}px should be near 40 % (${targetGap}px)`);

      // 2. Cycling all 5 season states (off -> winter -> spring -> summer -> autumn -> off) moves scrollTop by 0 px
      for (let i = 0; i < 5; i++) {
        await page.evaluate(`document.getElementById("btnSeason").click(); true`);
        await new Promise((r) => setTimeout(r, 650));
        const cur = await readPos();
        assert.ok(Math.abs(cur.top - init.top) <= 2, `season cycle #${i + 1} (${cur.mode}) moved default rest from ${init.top} to ${cur.top}`);
      }

      // 3. Scrolling the newest message higher into the cushion & cycling all 5 season states moves scrollTop by 0 px
      await page.evaluate(`(() => { const sc = document.getElementById("chatScroll"); sc.scrollTop = sc.scrollHeight - sc.clientHeight; })()`);
      await new Promise((r) => setTimeout(r, 450));
      const high = await readPos();
      assert.ok(high.gap > targetGap + 40, "scrolled newest message higher into cushion room");
      for (let i = 0; i < 5; i++) {
        await page.evaluate(`document.getElementById("btnSeason").click(); true`);
        await new Promise((r) => setTimeout(r, 650));
        const cur = await readPos();
        assert.ok(Math.abs(cur.top - high.top) <= 2, `season cycle #${i + 1} (${cur.mode}) moved custom cushion scroll from ${high.top} to ${cur.top}`);
      }

      // 4. Dedicated Dictate button (#btnDictate) sits in the former Fix Grammar slot and dictates directly into #composer without opening Voice Bar or auto-sending
      const slotInfo = await page.evaluate(`(() => {
        const d = document.getElementById("btnDictate");
        const v = document.getElementById("btnChatVoice");
        const g = document.getElementById("btnFixGrammar");
        return {
          hasDictate: Boolean(d),
          hasOldGrammarBtn: Boolean(g),
          beforeVoice: Boolean(d && v && d.nextElementSibling === v),
        };
      })()`);
      assert.deepEqual(slotInfo, { hasDictate: true, hasOldGrammarBtn: false, beforeVoice: true }, "#btnDictate sits directly before #btnChatVoice and #btnFixGrammar is removed from chat box");
    } finally {
      try { await page?.close?.(); } catch {}
      try { await demo?.close?.(); } catch {}
      try { rmDirRetry(tmpRoot); } catch {}
    }
  });
});
