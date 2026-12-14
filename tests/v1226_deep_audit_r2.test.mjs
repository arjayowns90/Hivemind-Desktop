// v1.2.26 Round 2 deep trial-and-error audit: regression + stress tests for every Round 2 fix.
//  R2-1 Streamed secret scrubbing: a per-run sliding-tail scrubber, so a key split across two SSE text deltas never leaks
//  R2-2 Non-blocking tree kill: the built-in browser's taskkill no longer freezes the Node event loop (execFileSync)
//  R2-3 Modal dialogs: Escape / backdrop always SETTLE confirmBox / promptText, Tab is trapped, focus goes back
//  R2-4 Windows paths with apostrophes (O'Connor, Bob's Docs) stay ONE clickable link
//  R2-5 Plan panel 409: inline conflict notice with 1-click "Reload latest" / "Overwrite with mine", draft kept
//  R2-6 Stop with a pending choice / permission card: the queue says WHY it waits; Send now never silently no-ops
//  R2-A..D Subsystem audits (live sync + chat import, scheduler + checkpoints + worktrees, voice + suggest + updater,
//          model drag + sidebar tree + flex dock) live in tests/v1226_r2_parts/*.part.mjs and are imported at the end.
// Every test uses isolated temp { dataDir, swarmStatePath }; nothing touches %APPDATA% or ~/.gemini. Fully headless.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { StateStore } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { scrubWorkerText, createStreamScrubber } from "../server/keystore.mjs";
import { killTreeAsync } from "../server/browser_engine.mjs";
import { renderInline, extractLinks, classifyLink } from "../web/render_utils.js";
import { createPlanPanel } from "../web/plan_panel.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
// R2-A..D subsystem audits (each part file is self-contained: own imports, temp dirs and cleanup)
import "./v1226_r2_parts/live_sync_import.part.mjs";
import "./v1226_r2_parts/scheduler_git.part.mjs";
import "./v1226_r2_parts/voice_suggest_updater.part.mjs";
import "./v1226_r2_parts/ui_drag_dock.part.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = [];
after(() => { for (const d of cleanup) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const tmpDir = (prefix = "hmd-v1226r2-") => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
const makeStore = (dir = tmpDir()) => new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm_state.json") });

// deterministic PRNG so every stress run is reproducible
function rng(seed = 1226) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

function makeFakeRunners(handler = () => ({ ok: true, code: 0, text: "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]", steps: [] })) {
  let seq = 0; const calls = [];
  return {
    calls,
    startRun(opts) { calls.push(opts); const runId = `run_${++seq}`; return { runId, pid: 1000 + seq, promise: Promise.resolve().then(() => handler(opts)) }; },
    stopRun: async () => ({ ok: true }),
    scrubSecrets: (s) => s,
  };
}
const routerStateFor = (store) => async () => ({
  protocol: store.getProtocol(), activeCount: 0, order: ["claude", "fable"], telemetry: { providers: {} },
  providers: {
    fable: { id: "fable", label: "Queen", runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", capabilities: ["code", "review"], weeklyPct: 5, fiveHPct: 5, queenOnly: true },
    claude: { id: "claude", label: "Claude", runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", capabilities: ["code", "fix", "build", "test", "review"], weeklyPct: 10, fiveHPct: 10 },
  },
});
const makeOrch = (store, runners = makeFakeRunners(), extra = {}) => new Orchestrator({ store, getRouterState: routerStateFor(store), runners, emit: () => {}, launchStaggerMs: 0, ...extra });

// =================================================================================== R2-1 streamed secret scrubbing
describe("R2-1. streamed secret scrubbing: a key split across SSE text deltas never leaks", () => {
  const LITERAL = "Zq9xLm2Pw7Rt4Yv8Bn3Kc6Hd1Fg5Js0QaWe"; // a stored key with no well-known shape (only the literal list catches it)
  const scrub = (s) => scrubWorkerText(s, [LITERAL]);
  const SECRETS = [
    "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEf",
    "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456",
    LITERAL,
  ];
  const DOC = `Here is the config dump:\nANTHROPIC_API_KEY=${SECRETS[0]}\nopenai: ${SECRETS[1]} and github ${SECRETS[2]}\n`
    + `curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature123" https://api.example.com/v1?key=${SECRETS[3]}&x=1\n`
    + `stored key ${LITERAL} done. Ordinary prose with sk-short and id_12345 stays untouched.\n`;
  const fragmentsOf = (s, min = 10) => { const out = []; for (let i = 0; i + min <= s.length; i += 3) out.push(s.slice(i, i + min)); return out; };
  const assertNoLeak = (out, label) => {
    for (const k of [...SECRETS, "eyJhbGciOiJIUzI1NiJ9.payload.signature123"]) {
      assert.ok(!out.includes(k), `${label}: full secret leaked`);
      for (const f of fragmentsOf(k)) assert.ok(!out.includes(f), `${label}: secret fragment '${f}' leaked`);
    }
  };

  test("the OLD per-chunk scrubbing really leaked split keys (proves the scenario), the streaming scrubber does not", () => {
    const cut = DOC.indexOf(SECRETS[0]) + 20;
    const perChunk = scrub(DOC.slice(0, cut)) + scrub(DOC.slice(cut));
    assert.ok(perChunk.includes(SECRETS[0].slice(20, 40)), "per-chunk scrub leaks the 2nd half of a split key");
    const sc = createStreamScrubber(scrub);
    const streamed = sc.push(DOC.slice(0, cut)) + sc.push(DOC.slice(cut)) + sc.flush();
    assertNoLeak(streamed, "2-chunk");
    assert.equal(streamed, scrub(DOC), "streamed output == scrubbing the whole text at once");
  });

  test("stress: every 2-way split point + 300 random multi-chunk splits == whole-text scrub, never a fragment", () => {
    for (let i = 0; i <= DOC.length; i++) {
      const sc = createStreamScrubber(scrub);
      const out = sc.push(DOC.slice(0, i)) + sc.push(DOC.slice(i)) + sc.flush();
      assert.equal(out, scrub(DOC), `split at ${i}`);
    }
    const r = rng(7);
    for (let n = 0; n < 300; n++) {
      const sc = createStreamScrubber(scrub); let out = ""; let i = 0;
      while (i < DOC.length) { const len = 1 + Math.floor(r() * 12); out += sc.push(DOC.slice(i, i + len)); i += len; }
      out += sc.flush();
      assert.equal(out, scrub(DOC), `random split #${n}`);
      assertNoLeak(out, `random split #${n}`);
    }
  });

  test("streaming stays live: text is released as soon as it is safe, and a giant whitespace-free blob can't stall it", () => {
    const sc = createStreamScrubber(scrub);
    // whole words are released at once; only an unfinished trailing run (+ a "Bearer " before it) is held back
    assert.equal(sc.push("hello there, the build passed "), "hello there, the build passed ");
    assert.equal(sc.push("and tests are gre"), "and tests are ");
    assert.equal(sc.push("en. Auth: Bearer"), "green. Auth: ");
    assert.equal(sc.push(" eyJhbGciOiJIUzI1NiJ9.abcdefgh"), "");
    assert.equal(sc.push(" next"), "Bearer [redacted] ");
    assert.equal(sc.flush(), "next");
    const blob = "x".repeat(50_000);
    const out = sc.push(blob);
    assert.ok(out.length > 40_000, `held tail stays bounded (released ${out.length})`);
    assert.ok(sc.pending <= 8192, `pending ${sc.pending}`);
    assert.equal(out + sc.flush(), blob);
    const sc2 = createStreamScrubber(scrub); // a blob right after held words still releases the blob itself
    const out2 = sc2.push("a b c" + blob);
    assert.ok(sc2.pending <= 8192 && out2.length > 40_000, `pending ${sc2.pending}`);
    assert.equal(sc.push(""), ""); assert.equal(sc.push(null), ""); assert.equal(sc.flush(), "");
  });

  test("Orchestrator.runProvider: live worker_event text never carries a split key; tail flushed in order at stream end", async () => {
    const store = makeStore(); const events = [];
    const tid = store.addThread({ title: "scrub" }).id;
    const runners = {
      startRun(opts) {
        const promise = (async () => {
          const ev = (e) => opts.onEvent(e);
          await sleep(2); ev({ type: "text", text: "The key is sk-ant-api03-AbCdEfGh" });
          await sleep(2); ev({ type: "text", text: "IjKlMnOpQrStUvWxYz0123456789 and the stored one is Zq9xLm2Pw7Rt" });
          await sleep(2); ev({ type: "text", text: "4Yv8Bn3Kc6Hd1Fg5Js0QaWe (split across two deltas) ok" }); // literal split mid-token
          await sleep(2); ev({ type: "tool_use", name: "Bash", input: { command: `echo ${LITERAL}` } });
          await sleep(2); ev({ type: "text", text: "after the tool final words" });
          return { ok: true, code: 0, text: "done", steps: [] };
        })();
        return { runId: "run_x", pid: 4242, promise };
      },
      stopRun: async () => ({ ok: true }),
    };
    const orch = makeOrch(store, runners, { scrub, emit: (type, data) => { if (type === "worker_event") events.push(data.event); } });
    const res = await orch.runProvider({ provider: { id: "claude", runner: "claude" }, prompt: "p", cwd: tmpDir(), role: "worker", workerId: "w_scrub", threadId: tid, task: "t" });
    assert.equal(res.ok, true);
    const text = events.filter((e) => e.type === "text").map((e) => e.text).join("");
    assert.ok(!/AbCdEfGh|IjKlMnOp|Zq9xLm2Pw7Rt|4Yv8Bn3Kc6/.test(text), `no key fragment in live text: ${text}`);
    assert.match(text, /The key is \[redacted\] and the stored one is \[redacted\] \(split across two deltas\) ok/);
    assert.ok(text.endsWith(" final words"), `held tail flushed at stream end: ${JSON.stringify(text)}`);
    const tool = events.find((e) => e.type === "tool_use");
    assert.ok(tool && !JSON.stringify(tool).includes(LITERAL), "non-text events are still scrubbed whole");
    const iTool = events.indexOf(tool);
    const before = events.slice(0, iTool).filter((e) => e.type === "text").map((e) => e.text).join("");
    assert.ok(before.endsWith("two deltas) ok"), `pending text is flushed BEFORE a non-text event (order kept): ${before}`);
  });

  test("source: runProvider routes text deltas through createStreamScrubber and flushes after the run promise settles", () => {
    const o = read("server", "orchestrator.mjs");
    assert.match(o, /const textScrub = createStreamScrubber\(this\.scrub[,)]/); // R3 passes { secrets } too
    assert.match(o, /streamEnded = true; flushText\(\);/);
  });
});

// =================================================================================== R2-2 non-blocking kill
describe("R2-2. non-blocking tree kill: taskkill never freezes the Node event loop", () => {
  test("browser_engine has no synchronous child-process call left (the old execFileSync taskkill blocked up to 10 s)", () => {
    const src = read("server", "browser_engine.mjs").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /execFileSync|spawnSync|execSync/);
    assert.match(src, /await killTreeImpl\(p\.pid\)/);
    for (const f of ["runners.mjs", "subprocess.mjs", "terminal.mjs", "orchestrator.mjs"]) {
      assert.doesNotMatch(read("server", f).replace(/\/\/.*$/gm, ""), /execFileSync\(\s*["']taskkill|spawnSync\(\s*["']taskkill/, f);
    }
  });

  test("killTreeAsync keeps the event loop ticking while a slow taskkill runs (injected 400 ms exec)", async () => {
    let ticks = 0; const iv = setInterval(() => ticks++, 10);
    const seen = [];
    const t0 = Date.now();
    const r = await killTreeAsync(1234, { execImpl: (file, args, opts) => { seen.push({ file, args, opts }); return new Promise((res) => setTimeout(() => res({ ok: true, code: 0 }), 400)); } });
    clearInterval(iv);
    assert.equal(r.ok, true);
    assert.ok(Date.now() - t0 >= 380);
    assert.ok(ticks >= 5,`event loop kept running during the kill (${ticks} ticks)`);
    assert.deepEqual(seen[0].args, ["/PID", "1234", "/T", "/F"]); assert.equal(seen[0].file, "taskkill");
    assert.equal(seen[0].opts.windowsHide, true); assert.ok(seen[0].opts.timeout > 0, "bounded by a timeout");
    assert.deepEqual(await killTreeAsync(0), { ok: false, error: "no pid" });
  });

  test("real: killTreeAsync kills a hidden child process tree while timers keep firing", { skip: process.platform === "win32" ? false : "taskkill is Windows-only" }, async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    await new Promise((r) => child.once("spawn", r));
    const exited = new Promise((r) => child.once("exit", r));
    let ticks = 0; const iv = setInterval(() => ticks++, 5);
    const r = await killTreeAsync(child.pid);
    await Promise.race([exited, sleep(8000)]);
    clearInterval(iv);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(child.exitCode != null || child.signalCode != null, "child is gone");
    assert.ok(ticks > 0, "timers fired while taskkill ran");
  });
});

// =================================================================================== R2-3 modal dialogs (real headless Chrome)
const BROWSER = findBrowser();
describe("R2-3. modal dialogs: Escape / backdrop settle the promise, Tab trapped, focus restored (real headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo = null; let page = null;
  const key = async (k, { shift = false } = {}) => {
    const map = { Escape: ["Escape", 27], Tab: ["Tab", 9] };
    const [code, vk] = map[k];
    const base = { key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: shift ? 8 : 0 };
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };
  // a focusable opener button outside the dialog, focused before each dialog opens
  const OPENER = `(() => { let b = document.getElementById("r2Opener"); if (!b) { b = document.createElement("button"); b.id = "r2Opener"; b.textContent = "opener"; b.style.cssText = "position:fixed;left:4px;top:4px;z-index:1"; document.body.appendChild(b); } b.focus(); return document.activeElement === b; })()`;
  const open = (fn, arg) => page.evaluate(`(() => { window.__r2 = { done: false, v: undefined }; window.__hmd.${fn}(${JSON.stringify(arg)}).then((v) => { window.__r2 = { done: true, v }; }); return true; })()`);
  const result = () => page.evaluate("window.__r2");
  const backHidden = () => page.evaluate(`document.getElementById("modalBack").hidden`);
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { browserPath: BROWSER });
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(path.dirname(demo?.dataDir || "")); });

  test("Escape resolves confirmBox(false) / promptText(null) and gives focus back to the opener", async () => {
    assert.equal(await page.evaluate(OPENER), true);
    await open("confirmBox", { title: "Delete?", text: "x" });
    await page.waitFor(`!document.getElementById("modalBack").hidden`);
    await key("Escape");
    await page.waitFor("window.__r2.done", 3000);
    assert.deepEqual(await result(), { done: true, v: false });
    assert.equal(await backHidden(), true);
    assert.equal(await page.evaluate(`document.activeElement?.id`), "r2Opener", "focus restored to the trigger");
    await page.evaluate(OPENER);
    await open("promptText", { title: "Rename", label: "Name", value: "abc" });
    await page.waitFor(`!document.getElementById("modalBack").hidden`);
    await key("Escape");
    await page.waitFor("window.__r2.done", 3000);
    assert.equal((await result()).v, null);
    assert.equal(await page.evaluate(`document.activeElement?.id`), "r2Opener");
  });

  test("a backdrop click resolves confirmBox(false) (was: hidden but the await hung forever)", async () => {
    await page.evaluate(OPENER);
    await open("confirmBox", { title: "Reset?", text: "y" });
    await page.waitFor(`!document.getElementById("modalBack").hidden`);
    const pt = await page.evaluate(`(() => { const f = document.querySelector("#modalBack form").getBoundingClientRect(); return { x: Math.max(2, Math.round(f.left / 2)), y: Math.round(f.top + f.height / 2) }; })()`);
    assert.equal(await page.evaluate(`document.elementFromPoint(${pt.x}, ${pt.y})?.id`), "modalBack", "clicking the bare backdrop");
    await page.click(pt.x, pt.y);
    await page.waitFor("window.__r2.done", 3000);
    assert.deepEqual(await result(), { done: true, v: false });
    assert.equal(await backHidden(), true);
  });

  test("Tab / Shift+Tab stay inside the dialog (20 presses each); a 2nd dialog settles the 1st one", async () => {
    await page.evaluate(OPENER);
    await open("promptText", { title: "Rename", label: "Name", value: "abc" });
    await page.waitFor(`!document.getElementById("modalBack").hidden`);
    const inside = `document.getElementById("modalBack").contains(document.activeElement)`;
    const seen = new Set();
    for (let i = 0; i < 20; i++) { await key("Tab"); assert.equal(await page.evaluate(inside), true, `Tab #${i + 1} escaped the dialog`); seen.add(await page.evaluate(`document.activeElement.outerHTML.slice(0, 40)`)); }
    for (let i = 0; i < 20; i++) { await key("Tab", { shift: true }); assert.equal(await page.evaluate(inside), true, `Shift+Tab #${i + 1} escaped`); }
    assert.ok(seen.size >= 3, `cycles through the input + both buttons (${seen.size})`);
    // open another dialog on top: the first promise must settle (cancel), never hang
    assert.equal((await result()).done, false);
    await page.evaluate(`(() => { window.__r3 = { done: false }; window.__hmd.confirmBox({ title: "Second", text: "z" }).then((v) => { window.__r3 = { done: true, v }; }); return true; })()`);
    await page.waitFor("window.__r2.done", 3000);
    assert.equal((await result()).v, null, "1st dialog resolved as cancelled");
    await key("Escape");
    await page.waitFor("window.__r3.done", 3000);
    assert.equal(await page.evaluate("window.__r3.v"), false);
    assert.deepEqual(page.errors, [], "no page errors");
  });
});

// =================================================================================== R2-4 apostrophe paths
describe("R2-4. Windows paths with apostrophes stay one clickable link", () => {
  test("bare, double-quoted, code-span and <markdown> forms each yield exactly ONE link with the full path", () => {
    const cases = [
      [String.raw`see C:\Clients\O'Connor\file.png now`, String.raw`C:\Clients\O'Connor\file.png`, "image"],
      [String.raw`open "C:\Bob's Docs\notes.md" please`, String.raw`C:\Bob's Docs\notes.md`, "file"],
      ["`C:\\Bob's Docs\\notes.md`", String.raw`C:\Bob's Docs\notes.md`, "file"],
      [String.raw`[notes](<C:\Bob's Docs\notes.md>)`, String.raw`C:\Bob's Docs\notes.md`, "file"],
      [String.raw`C:\Clients\O'Connor\Bob's\a.ts and more`, String.raw`C:\Clients\O'Connor\Bob's\a.ts`, "file"],
    ];
    for (const [text, target, kind] of cases) assert.deepEqual(extractLinks(text), [{ kind, target }], text);
    assert.equal(classifyLink(String.raw`C:\Clients\O'Connor\file.png`).target, String.raw`C:\Clients\O'Connor\file.png`);
  });

  test("quotes around a path and a trailing possessive are NOT part of the link; prose quotes don't become paths", () => {
    assert.deepEqual(extractLinks(String.raw`'C:\a\b.txt' quoted`), [{ kind: "file", target: String.raw`C:\a\b.txt` }]);
    assert.deepEqual(extractLinks(String.raw`C:\x\y.txt's content`), [{ kind: "file", target: String.raw`C:\x\y.txt` }]);
    assert.deepEqual(extractLinks(String.raw`it's fine, don't worry`), []);
    assert.deepEqual(extractLinks(String.raw`"C:\temp, is full"`).length, 1);
    assert.equal(extractLinks(String.raw`"C:\temp, is full"`)[0].target, String.raw`C:\temp`);
  });

  test("markup in or around apostrophe paths can never inject HTML", () => {
    for (const s of [String.raw`"C:\Bob's Docs\<img src=x onerror=alert(1)>.md"`, String.raw`C:\O'Connor\x.png"><script>alert(1)</script>`, "`C:\\O'Connor\\\"onmouseover=alert(1) x.md`"]) {
      const html = renderInline(s);
      assert.doesNotMatch(html, /<(?:img|script)\b/i, s);
      assert.doesNotMatch(html, /"\s*onmouseover=/i, s);
      for (const m of html.matchAll(/data-href="([^"]*)"/g)) assert.doesNotMatch(m[1], /[<>"]/, "href attribute stays escaped");
    }
  });

  test("stress: 400 random folder names with apostrophes / spaces -> exactly one link equal to the full path", () => {
    const r = rng(99); const pick = (a) => a[Math.floor(r() * a.length)];
    const words = ["O'Connor", "Bob's", "d'Arcy", "Docs", "it's", "notes", "Q1 Plans", "L'Oréal", "x", "my files"];
    for (let n = 0; n < 400; n++) {
      const parts = Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(words));
      const file = `${pick(["a", "b's", "c'd"])}.${pick(["md", "png", "ts", "txt"])}`;
      const p = `${pick(["C", "D", "E"])}:\\${[...parts, file].join("\\")}`;
      const hasSpace = /\s/.test(p);
      const text = hasSpace ? `look at "${p}" now` : `look at ${p} now`;
      const links = extractLinks(text);
      assert.equal(links.length, 1, `${text} -> ${JSON.stringify(links)}`);
      assert.equal(links[0].target, p, text);
      assert.deepEqual(extractLinks("`" + p + "`").map((l) => l.target), [p], `code span ${p}`);
    }
  });
});

// =================================================================================== R2-5 plan panel 409
describe("R2-5. Plan panel 409: inline conflict notice, 1-click Reload latest / Overwrite, draft never lost", () => {
  function fakeRoot() {
    const handlers = {}; let html = "";
    const ta = { id: "planRawTa", value: "" };
    const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    const root = {
      get innerHTML() { return html; },
      set innerHTML(v) { html = v; const m = /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(v); ta.value = m ? unesc(m[1]) : ""; },
      addEventListener(t, fn) { handlers[t] = fn; },
      querySelector(sel) {
        if (sel === "#planRawTa") return /planRawTa/.test(html) ? ta : null;
        if (sel === "[data-plan-save]") return /data-plan-save/.test(html) ? { click: () => root.fire("click", target("data-plan-save")) } : null;
        return null;
      },
      fire: (type, t) => handlers[type]({ target: t, preventDefault() {} }),
      ta,
    };
    return root;
  }
  const target = (attr, dataset = {}) => ({ dataset, closest: (sel) => (sel.includes(attr) ? target(attr, dataset) : null) });
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const plan = (raw) => ({ exists: true, projectId: "A", projectName: "A", raw, waves: [], current: null });
  const conflictErr = () => Object.assign(new Error("planned.md changed on disk since you opened the editor"), { status: 409 });
  const flush = () => new Promise((r) => setImmediate(r));

  function setup() {
    const root = fakeRoot(); const calls = []; const toasts = [];
    let disk = "OPENED\n";
    const api = async (p, body) => {
      calls.push({ p, body });
      if (p.startsWith("/api/planned?")) return plan(disk);
      if (p === "/api/planned/save") {
        if (body.expectedRaw !== disk) throw conflictErr();
        disk = body.content; return plan(disk);
      }
      throw new Error(`unexpected ${p}`);
    };
    const panel = createPlanPanel(root, { api, getProjectId: () => "A", esc, toast: (m, o) => toasts.push({ m, ...o }) });
    panel.render(plan(disk));
    return { root, calls, toasts, panel, setDisk: (v) => { disk = v; }, getDisk: () => disk };
  }

  test("Save -> 409 shows the inline notice with Reload latest + Overwrite, and the user's text stays in the editor", async () => {
    const { root, toasts, setDisk, getDisk } = setup();
    await root.fire("click", target("data-plan-mode", { planMode: "raw" }));
    root.ta.value = "MY UNSAVED DRAFT\n";
    setDisk("BEE EDITED\n");
    await root.fire("click", target("data-plan-save"));
    assert.match(root.innerHTML, /data-plan-conflict/, "inline conflict notice");
    assert.match(root.innerHTML, /data-plan-reload[^>]*>Reload latest</);
    assert.match(root.innerHTML, /data-plan-overwrite/);
    assert.equal(root.ta.value, "MY UNSAVED DRAFT\n", "draft kept (was: re-rendered with the OPENED text)");
    assert.equal(getDisk(), "BEE EDITED\n", "nothing overwritten");
    assert.ok(!toasts.some((t) => t.error), "no error toast for the 409 - the inline notice explains it");
  });

  test("Reload latest: 1 click re-opens the editor on the bee's version and clears the notice; the next Save succeeds", async () => {
    const { root, setDisk, getDisk } = setup();
    await root.fire("click", target("data-plan-mode", { planMode: "raw" }));
    root.ta.value = "MINE\n"; setDisk("BEE EDITED\n");
    await root.fire("click", target("data-plan-save"));
    await root.fire("click", target("data-plan-reload"));
    assert.doesNotMatch(root.innerHTML, /data-plan-conflict/);
    assert.equal(root.ta.value, "BEE EDITED\n");
    root.ta.value = "BEE EDITED\nplus mine\n";
    await root.fire("click", target("data-plan-save"));
    assert.equal(getDisk(), "BEE EDITED\nplus mine\n");
  });

  test("Overwrite with mine: deliberately replaces the bee's version with the user's draft (re-based on the latest file)", async () => {
    const { root, calls, setDisk, getDisk } = setup();
    await root.fire("click", target("data-plan-mode", { planMode: "raw" }));
    root.ta.value = "MINE WINS\n"; setDisk("BEE EDITED\n");
    await root.fire("click", target("data-plan-save"));
    await root.fire("click", target("data-plan-overwrite"));
    await flush(); await flush();
    assert.equal(getDisk(), "MINE WINS\n");
    const saves = calls.filter((c) => c.p === "/api/planned/save");
    assert.equal(saves.at(-1).body.expectedRaw, "BEE EDITED\n", "re-based: still an optimistic-concurrency save, never blind");
    assert.doesNotMatch(root.innerHTML, /data-plan-conflict/);
  });

  test("Cancel or a project switch clears the notice; a non-409 error keeps the draft and only toasts", async () => {
    const { root, panel, setDisk } = setup();
    await root.fire("click", target("data-plan-mode", { planMode: "raw" }));
    root.ta.value = "X\n"; setDisk("Y\n");
    await root.fire("click", target("data-plan-save"));
    await root.fire("click", target("data-plan-cancel"));
    assert.doesNotMatch(root.innerHTML, /data-plan-conflict/);
    const r2 = fakeRoot(); const toasts = [];
    const p2 = createPlanPanel(r2, { api: async () => { throw Object.assign(new Error("disk full"), { status: 500 }); }, getProjectId: () => "A", esc, toast: (m, o) => toasts.push({ m, ...o }) });
    p2.render(plan("O\n"));
    await r2.fire("click", target("data-plan-mode", { planMode: "raw" }));
    r2.ta.value = "DRAFT 2\n";
    await r2.fire("click", target("data-plan-save"));
    assert.equal(r2.ta.value, "DRAFT 2\n"); assert.doesNotMatch(r2.innerHTML, /data-plan-conflict/);
    assert.ok(toasts.some((t) => t.error && /disk full/.test(t.m)));
    void panel;
  });
});

// =================================================================================== R2-6 Stop with pending cards
describe("R2-6. Stop / END NOW with a pending choice or permission card: the queue always says why it waits", () => {
  const setup = () => {
    const store = makeStore(); const events = []; const runners = makeFakeRunners();
    const orch = makeOrch(store, runners, { emit: (type, data) => events.push({ type, data }) });
    const tid = store.addThread({ title: "t" }).id;
    return { store, orch, tid, events, runners };
  };
  const lastQueue = (events, tid) => events.filter((e) => e.type === "queue" && e.data.threadId === tid).at(-1)?.data;

  test("Stop with a pending choice card: pausedBy 'choice', Stop note names the card; Send now still dispatches (was a silent no-op)", async () => {
    const { store, orch, tid, events } = setup();
    orch.offerQuestions(tid, [{ question: "Which DB?", multiSelect: false, options: ["Postgres", "SQLite"] }]);
    orch.beginTurn(tid);
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "q1" }), orch.newQueueItem({ text: "q2" })]);
    const r = await orch.stopThread(tid);
    orch.endTurn?.([...(orch.turns.get(tid) || [])][0]);
    assert.equal(r.held, true); assert.equal(r.pausedBy, "choice");
    const note = store.getMessages(tid).filter((m) => m.meta?.stoppedByUser).at(-1);
    assert.match(note.text, /answer or dismiss Queen Bee's question/);
    assert.equal(lastQueue(events, tid).pausedBy, "choice", "queue SSE carries the reason");
    const first = orch.listQueue(tid)[0];
    const s = await orch.sendQueuedNow(tid, first.id);
    assert.equal(s.dispatched, true, "explicit Send now overrides the card pause");
    assert.deepEqual(orch.listQueue(tid).map((q) => q.text), ["q2"]);
    assert.equal(orch.queuePausedBy(tid), "choice", "the rest still waits for the card");
  });

  test("permission card: pausedBy 'permission'; deny releases the drain; a plan pause still blocks Send now and says 'plan'", async () => {
    const { store, orch, tid } = setup();
    orch.offerPermissions(tid, [{ kind: "web_search", reason: "need web" }], null);
    orch.markBusy(tid, 1);
    orch.submitMessage(tid, { text: "after the card" });
    orch.markBusy(tid, -1);
    assert.equal(orch.queuePausedBy(tid), "permission");
    const perm = store.getMessages(tid).find((m) => m.meta?.permission);
    await orch.respondPermission(tid, perm.id, "deny");
    assert.equal(orch.listQueue(tid).length, 0, "queue drained once the card was resolved");
    // plan approval pending: Send now must NOT bypass it, and the reason says so
    const t2 = store.addThread({ title: "plan" }).id;
    orch.pause(t2, { items: [] });
    orch.messageQueues.set(t2, [orch.newQueueItem({ text: "waits for plan" })]);
    assert.equal(orch.queuePausedBy(t2), "plan");
    const s = await orch.sendQueuedNow(t2, orch.listQueue(t2)[0].id);
    assert.equal(s.dispatched, false); assert.equal(s.waitingOn, "plan");
  });

  test("dismissing the card after a Stop leaves the queue HELD and labelled 'stopped' (never silently stranded or replayed)", async () => {
    const { orch, tid, events } = setup();
    const card = orch.offerQuestions(tid, [{ question: "Go?", multiSelect: false, options: ["Yes", "No"] }]);
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "q1" })]);
    await orch.stopThread(tid);
    assert.equal(orch.queuePausedBy(tid), "choice");
    await orch.respondQuestions(tid, card.id, { dismiss: true });
    assert.equal(orch.listQueue(tid).length, 1, "held by Stop: not replayed by the dismiss");
    assert.equal(orch.queuePausedBy(tid), "stopped");
    assert.equal(lastQueue(events, tid).pausedBy, "stopped");
    const r = orch.submitMessage(tid, { text: "new message" });
    assert.equal(r.queued, true);
    assert.equal(orch.listQueue(tid).length, 1, "a new message releases the hold and the queue drains in order");
    assert.equal(orch.listQueue(tid)[0].text, "new message");
  });

  test("END NOW: every thread's queue event carries pausedBy (card threads 'choice', others 'stopped')", () => {
    const { store, orch, tid, events } = setup();
    const other = store.addThread({ title: "other" }).id;
    orch.offerQuestions(tid, [{ question: "Q?", multiSelect: false, options: ["A", "B"] }]);
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "a" })]);
    orch.messageQueues.set(other, [orch.newQueueItem({ text: "b" })]);
    orch.stopAllTurns("test");
    assert.equal(lastQueue(events, tid).pausedBy, "choice");
    assert.equal(lastQueue(events, other).pausedBy, "stopped");
    assert.equal(lastQueue(events, other).held, true);
  });

  test("stress: 60 random card / stop / send-now / dismiss sequences never strand a queue without a reason", async () => {
    const r = rng(60);
    for (let n = 0; n < 60; n++) {
      const { store, orch, tid } = setup();
      let card = null;
      for (let step = 0; step < 8; step++) {
        const op = Math.floor(r() * 6);
        try {
          if (op === 0 && !card) card = orch.offerQuestions(tid, [{ question: "Q?", multiSelect: false, options: ["A", "B"] }]);
          else if (op === 1) { orch.markBusy(tid, 1); orch.submitMessage(tid, { text: `m${n}.${step}` }); orch.markBusy(tid, -1); orch.drainQueue(tid); /* = a turn's finally */ }
          else if (op === 2) await orch.stopThread(tid);
          else if (op === 3 && orch.listQueue(tid).length) await orch.sendQueuedNow(tid, orch.listQueue(tid)[0].id);
          else if (op === 4 && card) { await orch.respondQuestions(tid, card.id, { dismiss: true }); card = null; }
          else if (op === 5) orch.drainQueue(tid);
        } catch (e) { if (e.status !== 409) throw e; }
        // invariant: a non-empty, non-draining queue ALWAYS has a reason the composer can show
        if (orch.listQueue(tid).length && !orch.isThreadBusy(tid)) {
          const why = orch.queuePausedBy(tid);
          assert.ok(why, `queue of ${orch.listQueue(tid).length} stranded without a reason (seq ${n}, step ${step})`);
        }
      }
      void store;
    }
  });

  test("UI: Stop / Send now toasts and the queue banner use the server's pausedBy (no misleading 'send a new message')", () => {
    const app = read("web", "app.js");
    assert.match(app, /toast\(r\?\.held \? `Stopped — \$\{queueWaitText\(r\.pausedBy\)\}`/);
    assert.match(app, /r\.waitingOn === "plan" \? "Sending your queued message as soon as the plan is resolved" : `Not sent yet — \$\{queueWaitText\(r\.waitingOn\)\}`/);
    assert.match(app, /if \(d\.pausedBy\) S\.pausedBy\.set\(d\.threadId, d\.pausedBy\)/);
    assert.match(read("server", "index.mjs"), /pausedBy: orchestrator\.queuePausedBy\?\.\(mm\[1\]\) \?\? null/);
  });
});

// =================================================================================== hygiene
describe("R2 hygiene", () => {
  test("no personal paths or usernames leaked into the Round 2 files", () => {
    const files = ["server/keystore.mjs", "server/orchestrator.mjs", "server/browser_engine.mjs", "server/index.mjs", "web/app.js", "web/render_utils.js", "web/plan_panel.js", "web/styles.css", "tests/v1226_deep_audit_r2.test.mjs"];
    const user = os.userInfo().username;
    for (const f of files) {
      const src = read(...f.split("/"));
      assert.doesNotMatch(src, /[A-Za-z]:[\\/]+Users[\\/]+(?!%|<|\$|Public\b|Default\b)[A-Za-z0-9]/i, `${f}: Windows user-profile path`);
      assert.doesNotMatch(src, /\b[D-Z]:[\\/]+[A-Za-z0-9]/, `${f}: absolute path on a private drive`);
      if (user && user.length >= 3 && !["user", "admin", "runner"].includes(user.toLowerCase())) assert.ok(!new RegExp(`\\b${user}\\b`, "i").test(src), `${f}: contains the OS username`);
    }
  });
});
