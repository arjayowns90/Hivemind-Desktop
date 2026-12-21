// v1.2.26 Round 4 deep audit: Tauri shell, NSIS installer, SSE reconnect, composer, XSS and state-recovery regressions.
//  R4-1  SSE reconnect: /api/state carries `queenBusy`; a re-hello re-syncs S.busy / S.thinking / the queue, so a stream
//        dropped mid-turn never leaves the Stop button / thinking dots stuck; no duplicated or lost messages
//  R4-2  Composer: text typed while a send is in flight (or a 2nd rapid Enter) is kept; per-thread drafts (text +
//        attachments) never follow the user into another thread
//  R4-3  StateStore: junk / id-less / duplicate records and non-object settings / messages are repaired on load (backup
//        first) instead of crashing the constructor (server would not start) or deleting two threads at once
//  R4-4  Tauri shell (Rust, cargo test covers the logic): strict local-origin permission check, navigation guard for main
//        / pop-outs, exec-hidden relay never boots the GUI, exit-during-boot reaps the backend, overflow-safe spark blend
//  R4-5  NSIS: uninstall-while-running retries the non-recursive RMDir of an EMPTY $INSTDIR (orphan backend cwd), no Exec
//  R4-6  XSS / link injection: hostile markdown, HTML, javascript: / data: URLs and odd Windows paths in every message
//        role, thread title and choice card render inert in real headless Chrome
//  R4-7  UI chaos in headless Chrome: modals / tour / settings / lightbox / annotate layout open-close cycles, sidebar
//        resize sweep, BURN / NORMAL / SAVE toggles and rapid thread switching -> zero page errors, no leaked overlays
// Every StateStore / server uses explicit temp dirs (os.tmpdir()); Chrome runs strictly --headless=new and is killed
// with its whole tree after each suite.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StateStore, repairStateShape } from "../server/state_store.mjs";
import { renderMarkdown, renderInline, classifyLink, choiceCardHtml, choicePanelHtml, attachmentsHtml } from "../web/render_utils.js";
import { findBrowser } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = [];
after(() => { for (const d of cleanup) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } } });
const tmpDir = (prefix = "hmd-v1226r4-") => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
const storeAt = (dir) => new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm_state.json") });
// importSchema / queenCleanV4 mark the file as already migrated: the one-time legacy import cleanups (which by design drop
// projects living in the temp folder) must not mix with the repair under test.
function writeState(dir, state) { fs.mkdirSync(path.join(dir, "data"), { recursive: true }); fs.writeFileSync(path.join(dir, "data", "state.json"), typeof state === "string" ? state : JSON.stringify({ importSchema: 99, queenCleanV4: { at: 1 }, ...state })); }
const BROWSER = findBrowser();

// =================================================================================== R4-3 StateStore repair
describe("R4-3. StateStore: damaged state.json is repaired (backup first), never crashes, never drops valid records", () => {
  test("junk array entries no longer crash the constructor (the server would not start at all)", () => {
    const dir = tmpDir(); const proj = tmpDir("hmd-v1226r4-proj-");
    writeState(dir, {
      projects: [null, 5, "x", { name: "no id" }, { id: "p1", name: "app", path: proj }],
      threads: [null, "x", 7, [], { id: "t1", projectId: "p1", title: "Keep me" }],
      workers: [null, { status: "done" }, { id: "w1", status: "done" }],
      messages: { t1: [null, 3, "s", { id: "m1", role: "user", text: "hello" }] },
    });
    const s = storeAt(dir);
    assert.deepEqual(s.state.projects.map((p) => p.id), ["p1"]);
    assert.deepEqual(s.state.threads.map((t) => t.title), ["Keep me"]);
    assert.deepEqual(s.state.workers.map((w) => w.id), ["w1"]);
    assert.deepEqual(s.getMessages("t1").map((m) => m.text), ["hello"]);
    assert.ok(s.recovery.repaired >= 10, `repaired count ${s.recovery.repaired}`);
    assert.ok(fs.existsSync(path.join(dir, "data", "state.json.repair.bak")), "original kept as state.json.repair.bak");
    assert.match(fs.readFileSync(path.join(dir, "data", "state.json.repair.bak"), "utf8"), /"no id"/);
    // the store is fully usable afterwards and the repaired file round-trips cleanly
    s.addMessage("t1", { role: "user", text: "second" });
    s.addThread({ projectId: "p1", title: "New" });
    JSON.stringify(s.snapshot());
    const again = storeAt(dir);
    assert.equal(again.recovery.repaired, 0, "clean after one repair");
    assert.deepEqual(again.getMessages("t1").map((m) => m.text), ["hello", "second"]);
  });

  test("duplicate ids keep the first record; deleting a thread no longer removes its duplicate twin too", () => {
    const dir = tmpDir(); const proj = tmpDir("hmd-v1226r4-proj-");
    writeState(dir, {
      projects: [{ id: "p1", name: "first", path: proj }, { id: "p1", name: "second", path: proj }],
      threads: [{ id: "t1", projectId: "p1", title: "A" }, { id: "t1", projectId: "p1", title: "B" }, { id: "t2", projectId: "p1", title: "C" }],
      workers: [{ id: "w1", status: "done", name: "one" }, { id: "w1", status: "working", name: "two" }],
    });
    const s = storeAt(dir);
    assert.deepEqual(s.state.projects.map((p) => p.name), ["first"]);
    assert.deepEqual(s.state.threads.map((t) => t.title), ["A", "C"]);
    assert.equal(s.state.workers.length, 1);
    s.deleteThread("t1");
    assert.deepEqual(s.state.threads.map((t) => t.title), ["C"]);
  });

  test("non-object settings / messages shapes and stray order entries are reset, not spread in character by character", () => {
    for (const settings of ["abc", [1, 2], 42, true]) {
      const dir = tmpDir();
      writeState(dir, { settings, messages: [1, 2], order: ["claude", null, 3, "codex"] });
      const s = storeAt(dir);
      assert.equal("0" in s.state.settings, false, `settings ${JSON.stringify(settings)} spread as keys`);
      assert.equal(typeof s.state.settings.style, "string");
      assert.ok(!Array.isArray(s.state.messages) && typeof s.state.messages === "object");
      assert.ok(s.state.order.every((x) => typeof x === "string"));
    }
    const dir = tmpDir();
    writeState(dir, { threads: [{ id: "t1", title: "T" }], messages: { t1: null, t2: { a: 1 }, t3: "x" } });
    const s = storeAt(dir);
    assert.deepEqual(s.getMessages("t1"), []);
    s.addMessage("t1", { role: "user", text: "works" });
    assert.equal(s.getMessages("t1").length, 1);
  });

  test("a clean state is untouched: no repair count, no backup, no rewrite", () => {
    const dir = tmpDir(); const proj = tmpDir("hmd-v1226r4-proj-");
    const seed = storeAt(dir);
    const p = seed.addProject({ name: "clean", path: proj });
    const t = seed.addThread({ projectId: p.id, title: "T" });
    seed.addMessage(t.id, { role: "user", text: "x" });
    const before = fs.statSync(path.join(dir, "data", "state.json")).mtimeMs;
    const s = storeAt(dir);
    assert.equal(s.recovery.repaired, 0);
    assert.equal(fs.existsSync(path.join(dir, "data", "state.json.repair.bak")), false);
    assert.equal(fs.statSync(path.join(dir, "data", "state.json")).mtimeMs, before);
  });

  test("truncated / corrupt / BOM / empty files: corrupt backup + fresh state; valid BOM file loads", () => {
    const full = JSON.stringify({ threads: [{ id: "t1", title: "T" }] });
    for (const bad of [full.slice(0, full.length - 7), "", "null", "[]", "\u0000\u0000", "{\"threads\":"]) {
      const dir = tmpDir(); writeState(dir, bad);
      const s = storeAt(dir);
      assert.ok(["corrupt"].includes(s.recovery.status), `${JSON.stringify(bad)} -> ${s.recovery.status}`);
      assert.ok(Array.isArray(s.state.threads));
      assert.ok(fs.readdirSync(path.join(dir, "data")).some((f) => f.endsWith(".corrupt.bak")));
    }
    const dir = tmpDir(); writeState(dir, "\uFEFF" + full);
    assert.equal(storeAt(dir).state.threads[0].title, "T");
  });

  test("huge thread (20 000 messages) loads, repairs and snapshots without blowing up", () => {
    const dir = tmpDir();
    const msgs = Array.from({ length: 20000 }, (_, i) => (i % 997 === 0 ? null : { id: `m${i}`, role: i % 2 ? "queen" : "user", text: `message ${i} `.repeat(4) }));
    writeState(dir, { threads: [{ id: "big", title: "Big" }], messages: { big: msgs } });
    const t0 = Date.now();
    const s = storeAt(dir);
    assert.equal(s.getMessages("big").length, 20000 - Math.ceil(20000 / 997));
    JSON.stringify(s.snapshot());
    assert.ok(Date.now() - t0 < 15000, `took ${Date.now() - t0} ms`);
  });

  test("repairStateShape is a pure, idempotent helper", () => {
    const st = { projects: [{ id: "a" }, { id: "a" }, null], threads: [], workers: [], messages: { x: [null] }, order: ["a"] };
    assert.equal(repairStateShape(st), 3);
    assert.equal(repairStateShape(st), 0);
    assert.deepEqual(st.projects, [{ id: "a" }]);
  });
});

// =================================================================================== R4-1 / R4-2 source guards
describe("R4-1 / R4-2. app.js wiring (static guards for the live tests below)", () => {
  const app = read("web", "app.js");
  test("re-hello after a reconnect re-syncs busy / thinking / queue from /api/state.queenBusy", () => {
    assert.match(app, /let hellos = 0;/);
    assert.match(app, /const reconnect = hellos\+\+ > 0; const applied = await refreshState\(\); if \(reconnect && applied\) resyncAfterReconnect\(\);/);
    assert.match(app, /function resyncAfterReconnect\(\) \{[\s\S]*?S\.st\?\.queenBusy[\s\S]*?clearThinking\(tid\)[\s\S]*?loadQueue\(S\.threadId\)/);
    assert.match(read("server", "index.mjs"), /queenBusy: orchestrator\.busyThreadIds\?\.\(\) \|\| \[\]/);
  });
  test("sends keep text typed meanwhile; thread switches park the draft", () => {
    assert.match(app, /const sentDraft = composer\.value;/);
    assert.match(app, /function composerAfterSend\(sentDraft\)/);
    // v2.4.2 (CTX-01): the send also pins its own thread; the typed-meanwhile text (sentDraft) is still handed over
    assert.match(app, /await afterSent\(sent, sentAtt, \{ sentDraft, threadId: sendThreadId, keepComposer: composerOwner\(\) !== sendThreadId \}\);/);
    assert.match(app, /function switchDraft\(toTid\)[\s\S]*?S\.drafts\.set\(from/);
    assert.match(app, /function openThread\(id\) \{[\s\S]{0,200}switchDraft\(id\);/);
  });
  test("v1.2.26 polish: switchDraft never deletes a parked draft; deleting the open thread clears + forgets its draft", () => {
    const sw = /function switchDraft\(toTid\) \{[\s\S]*?\n\}/.exec(app)[0];
    assert.doesNotMatch(sw, /else S\.drafts\.delete\(from\)/, "an empty box no longer wipes the thread's parked draft");
    const del = /async function deleteThread\(t\) \{[\s\S]*?\n\}/.exec(app)[0];
    assert.match(del, /if \(S\.threadId === t\.id\) \{\s*composer\.value = ""; S\.attachments = \[\];[\s\S]*?S\.threadId = null;/);
    assert.match(del, /\n    S\.drafts\.delete\(t\.id\);/, "always, even when a different thread is open");
    const rs = /function renderSidebar\(\) \{[\s\S]*?\n\}/.exec(app)[0];
    assert.match(rs, /const nextId = \(latestThreadOf\(st\.activeProjectId\) \|\| \[\.\.\.live\]\.sort\(byPinThenRecent\)\[0\]\)\?\.id \|\| null;\s*switchDraft\(nextId\); S\.threadId = nextId; if \(nextId\) loadQueue\(nextId\);/);
    assert.doesNotMatch(rs, /S\.threadId = \(latestThreadOf/, "no direct assignment that bypasses the per-thread drafts");
  });
  test("v1.2.26 polish (pure): switchDraft semantics with an in-flight send and a deleted open thread", () => {
    const src = /function switchDraft\(toTid\) \{[\s\S]*?\n\}/.exec(app)[0];
    const composer = { value: "", dispatchEvent() {} };
    const S = { threadId: "A", sending: false, attachments: [], drafts: new Map() };
    const sw = new Function("S", "composer", "renderAttachments", "autosizeComposer", "Event", "composerMemory", "loadComposerHeight", `${src}\nreturn switchDraft;`)(S, composer, () => {}, () => {}, class { constructor(t) { this.type = t; } }, { save() {} }, () => {}); // v1.2.34: drafts are also saved to storage
    // park a draft in A, go to B
    composer.value = "parked in A"; sw("B"); S.threadId = "B";
    assert.equal(composer.value, ""); assert.equal(S.drafts.get("A").text, "parked in A");
    // a send is in flight in B: the switch to A is skipped, so A's draft stays parked (not restored)
    composer.value = "sending from B"; S.sending = true; sw("A"); S.threadId = "A";
    assert.equal(composer.value, "sending from B");
    S.sending = false; composer.value = ""; // the send finished; the sent text left the box
    // leaving A with an empty box used to delete A's parked draft (P2 #3)
    sw("B"); S.threadId = "B";
    assert.equal(S.drafts.get("A")?.text, "parked in A", "parked draft survives");
    sw("A"); S.threadId = "A";
    assert.equal(composer.value, "parked in A");
    // deleting the open thread: the composer is cleared first, then the fallback goes through switchDraft (P2 #4)
    S.drafts.set("C", { text: "parked in C", attachments: [] });
    composer.value = ""; S.threadId = null; S.drafts.delete("A");
    sw("C"); S.threadId = "C";
    assert.equal(composer.value, "parked in C", "the fallback thread's own draft comes back");
    assert.equal(S.drafts.has("A"), false); assert.equal(S.drafts.has(""), false, "an empty New-chat box is not parked");
  });
});

// =================================================================================== R4-4 / R4-5 shell + installer
describe("R4-4. Tauri shell hardening (source guards; logic covered by `cargo test` in src-tauri)", () => {
  const lib = read("src-tauri", "src", "lib.rs");
  const main = read("src-tauri", "src", "main.rs");
  test("permission grant + navigation guard use the strict is_app_url (our 127.0.0.1 port only)", () => {
    assert.doesNotMatch(lib, /uri\.starts_with\(/);
    assert.match(lib, /fn is_app_url\(url: &tauri::Url, port: u16\) -> bool/);
    assert.match(lib, /url\.username\(\)\.is_empty\(\)/);
    assert.equal((lib.match(/\.on_navigation\(move \|u\| is_app_url\(u, port\)\)/g) || []).length, 2, "main + pop-out windows");
  });
  test("exit during boot reaps the backend; RunEvent::Exit sets the flag first", () => {
    assert.match(lib, /exiting: AtomicBool/);
    assert.match(lib, /RunEvent::Exit = event \{\s*handle\.state::<Shell>\(\)\.exiting\.store\(true/);
    // the boot gates now take `app: &AppHandle` (kill_backend(app)) and return None / Gate::Exited instead of a bare return
    assert.ok((lib.match(/if shell\.exiting\.load\(Ordering::SeqCst\) \{\s*kill_backend\(&?app\);\s*return(?: None| Gate::Exited)?;/g) || []).length >= 2);
  });
  test("exec-hidden relay with no target exits 2 instead of launching the GUI; Rust unit tests exist", () => {
    assert.match(main, /fn parse_exec_hidden\(args: &\[std::ffi::OsString\]\)/);
    assert.match(main, /return Some\(2\);/);
    assert.match(main, /#\[cfg\(test\)\]\s*mod tests/);
    assert.match(lib, /#\[cfg\(test\)\]\s*mod tests/);
    for (const t of ["app_url_accepts_only_our_local_server", "bounds_fit_on_primary_and_negative_coordinate_monitors", "spark_blend_never_writes_out_of_bounds", "mutex_name_is_stable_and_data_dir_scoped"]) assert.ok(lib.includes(`fn ${t}()`), t);
  });
  test("capability still scopes the shell commands to the app windows only", () => {
    const cap = JSON.parse(read("src-tauri", "capabilities", "default.json"));
    assert.equal(cap.windows, undefined, "v1.2.34: a window label would also cover the native Browser page inside main");
    assert.deepEqual(cap.webviews.sort(), ["main", "popout-*", "reveal", "splash"]);
    assert.ok(cap.remote.urls.every((u) => u.startsWith("http://127.0.0.1:")));
  });
});

describe("R4-5. NSIS: uninstall while running never leaves an empty install folder behind", () => {
  const nsh = read("src-tauri", "nsis", "hooks.nsh");
  const body = /!macro NSIS_HOOK_POSTUNINSTALL([\s\S]*?)\n!macroend/.exec(nsh)?.[1] || "";
  test("post-uninstall hook retries only a NON-recursive RMDir of an empty $INSTDIR, bounded, registers restored", () => {
    assert.ok(body, "NSIS_HOOK_POSTUNINSTALL defined");
    assert.match(body, /RMDir "\$INSTDIR"/);
    assert.doesNotMatch(body, /RMDir \/r|\/REBOOTOK|Delete /i);
    assert.match(body, /FindFirst \$R1 \$R2 "\$INSTDIR\\\*\.\*"/);
    assert.match(body, /\$\{If\} \$R3 = 0\s*\$\{Break\}/, "a non-empty folder is never waited on");
    assert.match(body, /\$\{If\} \$R0 > 20/);
    assert.match(body, /Sleep 250/);
    const pushes = (body.match(/Push \$R\d/g) || []).length; const pops = (body.match(/Pop \$R\d/g) || []).length;
    assert.equal(pushes, 4); assert.equal(pops, 4);
  });
  test("still zero child processes / Exec and zero personal paths in the installer sources", () => {
    const nsi = read("src-tauri", "nsis", "installer.nsi");
    assert.doesNotMatch(nsh, /\b(ExecWait|ExecShell|ExecShellWait|nsExec|ExecDos|Exec)\b/);
    for (const src of [nsh, nsi]) assert.doesNotMatch(src, /C:\\Users\\(?!Public)[A-Za-z]|[DS]:\\(?!\*)[A-Za-z]/);
  });
});

// =================================================================================== R4-6 XSS (pure renderers)
const XSS = [
  "<img src=x onerror=\"window.__xssHit=(window.__xssHit||0)+1\">",
  "<svg onload=\"window.__xssHit=1\"><circle/></svg>",
  "<script>window.__xssHit=1</script>",
  "<iframe src=\"javascript:window.__xssHit=1\"></iframe>",
  "[click me](javascript:window.__xssHit=1)",
  "[data](data:text/html,<script>window.__xssHit=1</script>)",
  "[vb](vbscript:msgbox)",
  "[spaced](  javascript:window.__xssHit=1  )",
  "[ent](jav&#x61;script:window.__xssHit=1)",
  "<a href=\"javascript:window.__xssHit=1\">a</a>",
  "\"><img src=x onerror=window.__xssHit=1>",
  "`<img src=x onerror=window.__xssHit=1>`",
  "```html\n<img src=x onerror=window.__xssHit=1>\n```",
  "**<b onmouseover=window.__xssHit=1>bold</b>**",
  "C:\\Projects\\my app (copy)\\\"quoted\" file.png",
  "\"C:\\Projects\\O'Brien's \\\"x\\\" <img src=x onerror=window.__xssHit=1>.md\"",
  "file:///C:/Projects/my-app/%3Cimg%20src=x%20onerror=window.__xssHit=1%3E.png",
  "https://example.com/\"onmouseover=\"window.__xssHit=1",
  "[x](<javascript:window.__xssHit=1>)",
  "<details open ontoggle=window.__xssHit=1>",
];
// attribute VALUES are escaped data: blank them so only real attribute names are scanned
const unquoted = (html) => html.replace(/"[^"]*"/g, '""');
describe("R4-6. hostile markdown renders inert (pure renderers)", () => {
  const tagRe = /<\s*(script|iframe|svg|img|details|object|embed|style|link|meta)\b/i;
  test("renderMarkdown / renderInline never emit live tags, handlers or dangerous URLs", () => {
    for (const p of XSS) {
      for (const html of [renderMarkdown(p), renderInline(p)]) {
        assert.doesNotMatch(html, tagRe, `live tag from ${p}\n${html}`);
        // text is escaped (&lt;), so a raw "<" always starts a REAL tag: only attributes inside real tags count
        assert.doesNotMatch(unquoted(html), /<[^>]*\son[a-z]+\s*=/i, `handler attribute from ${p}\n${html}`);
        assert.doesNotMatch(html, /<[^>]*\s(?:href|src)\s*=\s*["']?\s*(?:javascript|data|vbscript):/i, `dangerous url from ${p}`);
      }
    }
  });
  test("classifyLink refuses script-capable schemes and network paths", () => {
    for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "JAVASCRIPT:x", "data:text/html,x", "vbscript:x", "\\\\host\\share\\a.png", "//host/a.png", "C:\\a\\b\u0000.png", "ms-settings:display"]) assert.equal(classifyLink(bad), null, bad);
    assert.equal(classifyLink("https://example.com/a?b=1").kind, "web");
  });
  test("choice cards / attachments escape hostile questions, options and names", () => {
    const stripSpriteSvg = (s) => s.replace(/<svg(?: class="choice-[a-z-]+")? aria-hidden="true"><use href="#i-[a-z-]+"\/><\/svg>/g, "");
    const hostileMsg = { id: "m\"><img onerror=1>", meta: { questions: { id: "q", status: "pending", items: [{ question: "<script>x</script>", options: ["<img src=x onerror=1>", "(recommended) \"><svg onload=1>"] }] } } };
    const statusHtml = stripSpriteSvg(choiceCardHtml(hostileMsg));
    assert.doesNotMatch(statusHtml, tagRe); assert.doesNotMatch(unquoted(statusHtml), /<[^>]*\son[a-z]+\s*=/i);
    const panelHtml = stripSpriteSvg(choicePanelHtml(hostileMsg, { step: 0, answers: [{ selected: [], other: "\"><script>alert(1)</script>" }] }));
    assert.doesNotMatch(panelHtml, tagRe); assert.doesNotMatch(unquoted(panelHtml), /<[^>]*\son[a-z]+\s*=/i);
    const att = attachmentsHtml([{ name: "<img src=x onerror=1>", path: "C:\\Projects\\a\".png" }, { url: "javascript:alert(1)", name: "x" }]);
    assert.doesNotMatch(att, /<img[^>]*\sonerror/i);
  });
});

// =================================================================================== live headless Chrome
const SKIP = BROWSER ? false : "no Chrome / Edge on this machine";
async function bootPage(width = 1440, height = 900) {
  const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
  let page;
  try { page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width, height, browserPath: BROWSER }); }
  catch (e) { await demo.close(); throw e; }
  return { demo, page };
}
const isVisible = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !!el && !el.hidden && getComputedStyle(el).display !== "none"; })()`;
const keyEvent = async (page, key, { modifiers = 0, code = key, vk = 0, text } = {}) => {
  await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, modifiers });
  if (text) await page.S("Input.dispatchKeyEvent", { type: "char", key, code, text, unmodifiedText: text, modifiers });
  await page.S("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
};
const pressEnter = (page, modifiers = 0) => keyEvent(page, "Enter", { vk: 13, text: "\r", modifiers });
const focusComposer = (page) => page.evaluate(`(() => { const c = document.querySelector("#composer"); c.focus(); c.setSelectionRange(c.value.length, c.value.length); return document.activeElement === c; })()`);
const composerValue = (page) => page.evaluate(`document.querySelector("#composer").value`);
const setComposer = (page, v) => page.evaluate(`(() => { const c = document.querySelector("#composer"); c.value = ${JSON.stringify(v)}; c.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

describe("R4-1. live: SSE drop mid-turn re-syncs busy / thinking / messages (headless Chrome)", { skip: SKIP }, () => {
  let demo; let page; let tid;
  before(async () => {
    ({ demo, page } = await bootPage());
    const { store } = demo.app;
    const t = store.addThread({ projectId: demo.projectId, title: "SSE chaos" });
    tid = t.id;
    store.addMessage(tid, { role: "user", text: "first message SSE-MARK-1" });
    await page.openThread(tid);
  });
  after(async () => { await page?.close(); await demo?.close(); });

  test("/api/state exposes queenBusy", async () => {
    demo.app.orchestrator.markBusy(tid, 1);
    const st = await (await fetch(`${demo.url}/api/state`, { headers: { "x-hivemind-token": demo.app.accessToken } })).json();
    assert.ok(Array.isArray(st.queenBusy) && st.queenBusy.includes(tid));
    demo.app.orchestrator.markBusy(tid, -1);
  });

  test("busy + thinking lost during a drop are cleared after the reconnect; Stop button never sticks", async () => {
    const { orchestrator, server, store } = demo.app;
    orchestrator.markBusy(tid, 1);
    orchestrator.emit("orchestrator", { threadId: tid, phase: "queen" });
    await page.waitFor(isVisible("#btnStop"), 8000);
    // the network blip: every keep-alive / SSE socket dies, then the turn ends while the browser is disconnected
    server.closeAllConnections();
    orchestrator.markBusy(tid, -1);
    orchestrator.emit("orchestrator", { threadId: tid, phase: "done", ok: true });
    store.addMessage(tid, { role: "queen", text: "reply sent during the gap SSE-MARK-2" });
    await page.waitFor(`!${isVisible("#btnStop")}`, 15000);
    await page.waitFor(`document.querySelector("#chatList").textContent.includes("SSE-MARK-2")`, 8000);
    const counts = await page.evaluate(`(() => { const t = document.querySelector("#chatList").textContent; return [t.split("SSE-MARK-1").length - 1, t.split("SSE-MARK-2").length - 1]; })()`);
    assert.deepEqual(counts, [1, 1], "each message exactly once after the reconnect");
  });

  test("a turn that STARTED during the gap shows as busy after the reconnect; a choice card renders once", async () => {
    const { orchestrator, server, store } = demo.app;
    server.closeAllConnections();
    orchestrator.markBusy(tid, 1);
    store.addMessage(tid, { role: "system", text: "", meta: { questions: { id: "q1", status: "pending", items: [{ question: "Pick one CHOICE-MARK", options: ["A", "B"] }] } } });
    await page.waitFor(isVisible("#btnStop"), 15000);
    await page.waitFor(`document.querySelectorAll("#chatList [data-choice-status]").length === 1 && !document.getElementById("choiceDock").hidden && document.querySelectorAll("#choiceDock [data-choice-card]").length === 1`, 8000);
    server.closeAllConnections(); // a second blip with the card open
    await sleep(500);
    orchestrator.markBusy(tid, -1);
    await page.waitFor(`!${isVisible("#btnStop")}`, 15000);
    assert.equal(await page.evaluate(`document.querySelectorAll("#chatList [data-choice-status]").length`), 1, "stream status row not double-rendered");
    assert.equal(await page.evaluate(`document.querySelectorAll("#choiceDock [data-choice-card]").length`), 1, "docked panel not double-rendered");
    assert.deepEqual(page.errors, []);
  });
});

describe("R4-2. live: composer never loses text; drafts stay with their thread (headless Chrome)", { skip: SKIP }, () => {
  let demo; let page; let tA; let tB;
  before(async () => {
    ({ demo, page } = await bootPage());
    const { store } = demo.app;
    tA = store.addThread({ projectId: demo.projectId, title: "Draft A" }).id;
    tB = store.addThread({ projectId: demo.projectId, title: "Draft B" }).id;
    store.addMessage(tA, { role: "user", text: "seed A" }); store.addMessage(tB, { role: "user", text: "seed B" });
    await page.openThread(tA);
    // a slow message POST (busy server / big attachment): every /message request takes 900 ms
    await page.evaluate(`(() => { const of = window.fetch.bind(window); window.fetch = (u, o) => String(u).includes("/message") ? new Promise((r) => setTimeout(r, 900)).then(() => of(u, o)) : of(u, o); return true; })()`);
  });
  after(async () => { await page?.close(); await demo?.close(); });

  test("text typed after Enter (and a 2nd Enter while in flight) is kept, the sent prefix goes", async () => {
    await setComposer(page, "first message INFLIGHT-1");
    await focusComposer(page);
    await pressEnter(page);
    await sleep(80);
    await page.S("Input.insertText", { text: "second thought INFLIGHT-2" });
    await pressEnter(page); // ignored by the S.sending guard while the first send is in flight
    await page.S("Input.insertText", { text: " more" });
    await page.waitFor(`(document.querySelector("#chatList").textContent || "").includes("INFLIGHT-1")`, 15000);
    await sleep(400);
    assert.equal(await composerValue(page), "second thought INFLIGHT-2 more");
    const sent = demo.app.store.getMessages(tA).filter((m) => m.role === "user").map((m) => m.text);
    assert.ok(sent.includes("first message INFLIGHT-1"));
    assert.ok(!sent.some((t) => t.includes("INFLIGHT-2")), "the in-flight Enter never sent the second text");
  });

  test("switching threads parks the draft and restores it; nothing leaks into the other thread", async () => {
    await setComposer(page, "draft for A only DRAFT-A");
    await page.evaluate(`document.querySelector('#threadList li[data-id="${tB}"]').click()`);
    await page.waitFor(`localStorage.getItem("hmd_thread") === ${JSON.stringify(tB)}`, 8000);
    assert.equal(await composerValue(page), "", "thread B starts with its own (empty) draft");
    await setComposer(page, "draft for B DRAFT-B");
    await page.evaluate(`document.querySelector('#threadList li[data-id="${tA}"]').click()`);
    await page.waitFor(`localStorage.getItem("hmd_thread") === ${JSON.stringify(tA)}`, 8000);
    assert.equal(await composerValue(page), "draft for A only DRAFT-A");
    await page.evaluate(`document.querySelector('#threadList li[data-id="${tB}"]').click()`);
    await page.waitFor(`localStorage.getItem("hmd_thread") === ${JSON.stringify(tB)}`, 8000);
    assert.equal(await composerValue(page), "draft for B DRAFT-B");
    assert.deepEqual(page.errors, []);
  });

  test("rapid thread switching with keys + giant paste: zero page errors, text intact", async () => {
    const giant = "x".repeat(200_000);
    await setComposer(page, "");
    await focusComposer(page);
    await page.S("Input.insertText", { text: giant });
    for (let i = 0; i < 12; i++) {
      const id = i % 2 ? tA : tB;
      await page.evaluate(`document.querySelector('#threadList li[data-id="${id}"]').click()`);
      await keyEvent(page, "Escape", { vk: 27 });
      await keyEvent(page, "Tab", { vk: 9 });
    }
    await page.evaluate(`document.querySelector('#threadList li[data-id="${tB}"]').click()`);
    await page.waitFor(`localStorage.getItem("hmd_thread") === ${JSON.stringify(tB)}`, 8000);
    const v = await composerValue(page);
    assert.ok(v.includes(giant), "the giant paste survived 12 switches");
    assert.deepEqual(page.errors, []);
  });
});

describe("v1.2.26 polish. live: parked drafts survive a mid-send switch; deleting the open thread never leaks its draft (headless Chrome)", { skip: SKIP }, () => {
  let demo; let page; let tA; let tB; let tD; let tE;
  const clickThread = async (id) => {
    await page.evaluate(`document.querySelector('#threadList li[data-id="${id}"]').click()`);
    await page.waitFor(`localStorage.getItem("hmd_thread") === ${JSON.stringify(id)}`, 8000);
  };
  const openId = () => page.evaluate(`document.querySelector("#threadList li.on[data-id]")?.dataset.id || null`);
  before(async () => {
    ({ demo, page } = await bootPage());
    const { store } = demo.app;
    tA = store.addThread({ projectId: demo.projectId, title: "Polish A" }).id;
    tB = store.addThread({ projectId: demo.projectId, title: "Polish B" }).id;
    tD = store.addThread({ projectId: demo.projectId, title: "Polish doomed D" }).id;
    tE = store.addThread({ projectId: demo.projectId, title: "Polish doomed E" }).id;
    for (const t of [tA, tB, tD, tE]) store.addMessage(t, { role: "user", text: `seed ${t}` });
    await page.openThread(tA);
    await page.evaluate(`(() => { const of = window.fetch.bind(window); window.fetch = (u, o) => String(u).includes("/message") ? new Promise((r) => setTimeout(r, 900)).then(() => of(u, o)) : of(u, o); return true; })()`);
  });
  after(async () => { await page?.close(); await demo?.close(); });

  test("P2 #3: a switch skipped during a send no longer lets an empty box delete the thread's parked draft", async () => {
    await setComposer(page, "parked in A PARK-A");
    await clickThread(tB);
    assert.equal(await composerValue(page), "");
    await setComposer(page, "sent from B SEND-B");
    await focusComposer(page);
    await pressEnter(page); // 900 ms in flight
    await sleep(60);
    await clickThread(tA); // S.sending: switchDraft is deferred, A's draft stays parked
    // v2.4.5: when the send finishes, the sent text leaves the box and the deferred switch hands A its OWN draft back
    // (v2.4.2's keepComposer used to leave B's sent text in A's box, and leaving A then parked it over A's draft)
    await page.waitFor(`document.querySelector("#composer").value === "parked in A PARK-A"`, 15000);
    await clickThread(tB);
    assert.equal(await composerValue(page), "", "the sent text never comes back as B's draft");
    await clickThread(tA);
    assert.equal(await composerValue(page), "parked in A PARK-A");
    assert.ok(demo.app.store.getMessages(tB).some((m) => m.role === "user" && m.text === "sent from B SEND-B"), "the send went to B");
    assert.deepEqual(page.errors, []);
  });

  test("P2 #4: deleting the open thread discards its text, restores the fallback thread's own draft, no wrong-chat send", async () => {
    const parked = new Map([[tA, "parked in A PARK-A"]]);
    await setComposer(page, ""); // A's draft is now in the box; park a fresh one in B instead
    parked.delete(tA);
    await clickThread(tB); await setComposer(page, "parked in B PARK-B"); parked.set(tB, "parked in B PARK-B");
    await clickThread(tA); await setComposer(page, "parked in A again PARK-A2"); parked.set(tA, "parked in A again PARK-A2");
    await clickThread(tD); await setComposer(page, "typed in the doomed thread DOOMED-D");
    // the real UI path: right-click the row -> Delete -> confirm
    await page.evaluate(`(() => { const li = document.querySelector('#threadList li[data-id="${tD}"]'); const r = li.getBoundingClientRect(); li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 5, button: 2 })); return true; })()`);
    await page.waitFor(`[...document.querySelectorAll(".ctx-menu .ctx-item.danger")].some((b) => b.textContent.includes("Delete"))`, 8000);
    await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item.danger")].find((b) => b.textContent.includes("Delete")).click()`);
    await page.waitFor(`!!document.querySelector(".modal [data-ok]")`, 8000);
    await page.evaluate(`document.querySelector(".modal [data-ok]").click()`);
    await page.waitFor(`!document.querySelector('#threadList li[data-id="${tD}"]') && !!document.querySelector("#threadList li.on[data-id]")`, 10000);
    assert.equal(demo.app.store.getThread?.(tD) ?? null, null, "deleted on the server");
    const fb = await openId();
    assert.notEqual(fb, tD);
    await sleep(200);
    const v = await composerValue(page);
    assert.ok(!v.includes("DOOMED-D"), "the deleted thread's text did not land in the fallback thread");
    assert.equal(v, parked.get(fb) ?? "", "the fallback thread shows its OWN parked draft");
    parked.delete(fb);
    // every other parked draft is still there
    for (const [id, text] of parked) { await clickThread(id); assert.equal(await composerValue(page), text, `draft of ${id}`); }
    assert.deepEqual(page.errors, []);
  });

  test("P2 #4 (b): the open thread deleted elsewhere: the fallback goes through switchDraft, text never moves threads", async () => {
    await clickThread(tE); await setComposer(page, "typed in E ORPHAN-E");
    demo.app.store.deleteThread(tE);
    await page.waitFor(`!document.querySelector('#threadList li[data-id="${tE}"]') && !!document.querySelector("#threadList li.on[data-id]")`, 15000);
    await sleep(200);
    assert.ok(!(await composerValue(page)).includes("ORPHAN-E"), "the dead thread's text is not carried into the fallback thread");
    assert.deepEqual(page.errors, []);
  });
});

describe("R4-6. live: hostile content in every role renders inert (headless Chrome)", { skip: SKIP }, () => {
  let demo; let page; let tid;
  before(async () => {
    ({ demo, page } = await bootPage());
    const { store } = demo.app;
    const t = store.addThread({ projectId: demo.projectId, title: "<img src=x onerror=\"window.__xssHit=1\"> title" });
    tid = t.id;
    for (const [i, p] of XSS.entries()) {
      const role = ["user", "queen", "worker", "system"][i % 4];
      store.addMessage(tid, { role, text: `${p} XSS-${i}`, meta: role === "worker" ? { workerId: "worker-auth-sync", providerId: "claude", ok: true } : {} });
    }
    store.addMessage(tid, { role: "system", text: "", meta: { questions: { id: "qx", status: "pending", items: [{ question: "<img src=x onerror=window.__xssHit=1>", options: ["<svg onload=window.__xssHit=1>", "(recommended) \"><script>window.__xssHit=1</script>"] }] } } });
    store.importThread({ projectId: demo.projectId, title: "<svg onload=window.__xssHit=1>", importedFrom: "codex", importedKey: "r4:xss", messages: XSS.map((p, i) => ({ role: i % 2 ? "assistant" : "user", text: p, at: Date.now() - 1000 * i })) });
    await page.openThread(tid);
  });
  after(async () => { await page?.close(); await demo?.close(); });

  const SCAN = `(() => {
    const bad = [];
    for (const el of document.querySelectorAll("#chatList *, #threadList *, #dock *")) {
      for (const a of el.attributes) {
        if (/^on/i.test(a.name)) bad.push(el.tagName + " " + a.name);
        if (/^(href|src|action|formaction|xlink:href)$/i.test(a.name) && /^\\s*(javascript|vbscript|data:text)/i.test(a.value)) bad.push(el.tagName + " " + a.name + "=" + a.value.slice(0, 40));
      }
      if (/^(SCRIPT|IFRAME|OBJECT|EMBED)$/.test(el.tagName) && !el.classList.contains("viz-frame")) bad.push("tag " + el.tagName);
    }
    return { hit: window.__xssHit || 0, bad };
  })()`;
  test("no handler fires and no dangerous element / attribute exists in the native thread", async () => {
    await page.waitFor(`document.querySelector("#chatList").textContent.includes("XSS-${XSS.length - 1}")`, 10000);
    // hover + click every link / card button so on* handlers or javascript: hrefs would have fired
    await page.evaluate(`(() => { for (const el of document.querySelectorAll("#chatList a, #chatList b, #chatList details")) { el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); } return true; })()`);
    await sleep(800);
    const r = await page.evaluate(SCAN);
    assert.equal(r.hit, 0); assert.deepEqual(r.bad, []);
    assert.equal(await page.evaluate(`location.pathname + (location.protocol)`), "/http:", "never navigated away");
  });
  test("imported thread with hostile messages + title is inert too; zero page errors", async () => {
    const imp = demo.app.store.findThreadByImportedKey("r4:xss");
    await page.openThread(imp.id);
    await sleep(600);
    const r = await page.evaluate(SCAN);
    assert.equal(r.hit, 0); assert.deepEqual(r.bad, []);
    assert.deepEqual(page.errors, []);
  });
});

describe("R4-7. live: UI chaos — modals, tour, settings, lightbox, annotate layout, sidebar sweep, protocol toggles", { skip: SKIP }, () => {
  let demo; let page;
  before(async () => { ({ demo, page } = await bootPage()); await page.openThread(demo.threadId); });
  after(async () => { await page?.close(); await demo?.close(); });

  const OVERLAYS = `(() => ({
    modal: !document.querySelector("#modalBack")?.hidden,
    lightbox: !document.querySelector("#lightbox")?.hidden,
    tour: [...document.querySelectorAll(".qt-back, .quick-tour, .tour-back")].some((e) => !e.hidden && getComputedStyle(e).display !== "none"),
    ctx: [...document.querySelectorAll(".ctx-menu, .context-menu")].some((e) => !e.hidden && getComputedStyle(e).display !== "none"),
  }))()`;
  test("open / close cycles (settings, tour, confirm, layout menu) x5 leave no overlay and no page error", async () => {
    for (let i = 0; i < 5; i++) {
      await page.evaluate(`document.querySelector("#btnSettings").click()`);
      await page.waitFor(isVisible("#modalBack"), 5000);
      await keyEvent(page, "Escape", { vk: 27 });
      await page.waitFor(`document.querySelector("#modalBack").hidden`, 5000);
      await page.evaluate(`window.__hmd.quickTour(0); true`);
      await sleep(150);
      await keyEvent(page, "Escape", { vk: 27 });
      await sleep(150);
      const p = page.evaluate(`window.__hmd.confirmBox({ title: "t", body: "b" })`);
      await sleep(120);
      await keyEvent(page, "Escape", { vk: 27 });
      await p;
      await page.evaluate(`document.querySelector("#btnLayout").click(); document.body.click(); true`);
    }
    await sleep(300);
    const o = await page.evaluate(OVERLAYS);
    assert.deepEqual(o, { modal: false, lightbox: false, tour: false, ctx: false });
    assert.deepEqual(page.errors, []);
  });

  test("BURN / NORMAL / SAVE + protocol toggles and rapid project / thread switching: no page errors, state persists", async () => {
    const tok = demo.app.accessToken;
    const post = (p, body) => fetch(demo.url + p, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": tok }, body: JSON.stringify(body) });
    for (const prio of ["burn", "save", "normal", "burn"]) await post("/api/priority", { id: "claude", prio });
    const threads = demo.app.store.state.threads.filter((t) => t.projectId === demo.projectId).map((t) => t.id);
    for (let i = 0; i < 10; i++) {
      const id = threads[i % threads.length];
      await page.evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(id)}); document.querySelector('#threadList li[data-id="${id}"]')?.click(); true`);
      await sleep(40);
    }
    await sleep(800);
    assert.equal(demo.app.store.state.priorities.claude, "burn");
    assert.deepEqual(page.errors, []);
  });

  test("sidebar width sweep (wide -> narrow -> 56 px rail) never overflows horizontally; annotate layout restores exactly", async () => {
    const before = await page.evaluate(`window.__hmd.dock.rootSizes ? JSON.stringify(window.__hmd.dock.rootSizes()) : null`);
    const overflow = `(() => { const sb = document.querySelector("#threadList")?.closest(".dock-pane"); if (!sb) return null; const out = []; const r = sb.getBoundingClientRect(); for (const el of sb.querySelectorAll(".th-title, .proj-name, .pill, .chip, button")) { const b = el.getBoundingClientRect(); if (b.width && (b.right > r.right + 1 || b.left < r.left - 1) && getComputedStyle(el).visibility !== "hidden" && el.offsetParent) out.push(el.className + ":" + Math.round(b.right - r.right)); } return { w: Math.round(r.width), sw: sb.scrollWidth, cw: sb.clientWidth, out: out.slice(0, 5) }; })()`;
    const panels = await page.evaluate(`window.__hmd.dock.rootPanels ? window.__hmd.dock.rootPanels() : null`);
    assert.ok(Array.isArray(panels), "dock exposes rootPanels()");
    const idx = panels.findIndex((p) => p?.includes("threads"));
    assert.ok(idx >= 0, `threads panel is a root column (${JSON.stringify(panels)})`);
    let measured = 0;
    for (const w of [520, 360, 260, 180, 120, 72, 56]) {
      await page.evaluate(`(() => { const sizes = window.__hmd.dock.rootPanels().map(() => null); sizes[${idx}] = ${w}; window.__hmd.dock.setTemporaryRootSizes(sizes); return true; })()`);
      await sleep(120);
      const o = await page.evaluate(overflow);
      assert.ok(o, "threads pane found");
      measured++;
      assert.ok(o.w <= Math.max(w, 52) + 2, `sidebar took the temporary width ${w} (got ${o.w})`);
      assert.ok(o.sw <= o.cw + 1, `sidebar ${w}px scrolls horizontally (${o.sw} > ${o.cw})`);
    }
    assert.equal(measured, 7);
    await page.evaluate(`window.__hmd.dock.restoreTemporarySizes(); true`);
    await sleep(150);
    const after = await page.evaluate(`window.__hmd.dock.rootSizes ? JSON.stringify(window.__hmd.dock.rootSizes()) : null`);
    assert.equal(after, before, "temporary sizes restored exactly");
    assert.deepEqual(page.errors, []);
  });

  test("model renders + resize mid-render + popout-free panel toggles: no leaked overlays, no errors", async () => {
    for (let i = 0; i < 8; i++) { await page.evaluate(`window.__hmd.renderModels()`); await page.viewport(1440 - i * 40, 900); }
    await page.viewport(1440, 900);
    for (const id of ["plan", "browser", "bees", "plan", "browser"]) {
      await page.evaluate(`(() => { const d = window.__hmd.dock; try { if (d.isVisible?.(${JSON.stringify(id)})) d.dockPanel?.(${JSON.stringify(id)}); else d.showPanel?.(${JSON.stringify(id)}); } catch (e) { return String(e); } return true; })()`);
      await sleep(80);
    }
    await sleep(300);
    const o = await page.evaluate(OVERLAYS);
    assert.equal(o.modal, false); assert.equal(o.lightbox, false);
    assert.deepEqual(page.errors, []);
  });
});
