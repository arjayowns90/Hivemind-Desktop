// v1.3.10: live "currently doing…" line on running bee cards. Pure formatter + display contract (no browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { beeLiveLine, liveBaseName, commandKind, createBeeLiveStatus, BEE_LIVE_MAX } from "../web/bee_live_status.js";
import { beesHtml } from "../web/bees_panel.js";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const tool = (name, detail = "") => ({ type: "tool", name, detail });

const winDrive = (...p) => ["D:", ...p].join("\\");
const winSlashDrive = (...p) => ["D:", ...p].join("/");
const winProfile = (...p) => ["C:", "Users", "someone", ...p].join("\\");
const macProfile = (...p) => ["", "Users", "someone", ...p].join("/");
const linProfile = (...p) => ["", "home", "someone", ...p].join("/");

test("file reads -> 'Reading <basename>' across CLI tool shapes", () => {
  assert.equal(beeLiveLine(tool("Read", winSlashDrive("proj", "web", "bg_slideshow.js"))), "Reading bg_slideshow.js");
  assert.equal(beeLiveLine(tool("view_file", winProfile("proj", "web", "bg_slideshow.js"))), "Reading bg_slideshow.js");
  assert.equal(beeLiveLine(tool("read_file", linProfile("proj", "a.ts"))), "Reading a.ts");
  assert.equal(beeLiveLine(tool("view", "web/x.css")), "Reading x.css");
  assert.equal(beeLiveLine(tool("Read", "")), "Reading a file");
});

test("edit / write / patch -> 'Editing <basename>'", () => {
  assert.equal(beeLiveLine(tool("Edit", winDrive("p", "web", "styles.css"))), "Editing styles.css");
  assert.equal(beeLiveLine(tool("Write", "/tmp/a/styles.css")), "Editing styles.css");
  assert.equal(beeLiveLine(tool("MultiEdit", "web/styles.css")), "Editing styles.css");
  assert.equal(beeLiveLine(tool("apply_patch", "web/styles.css")), "Editing styles.css");
  assert.equal(beeLiveLine(tool("edit", "C:\\a\\styles.css, C:\\a\\app.js")), "Editing styles.css"); // codex file_change
  assert.equal(beeLiveLine(tool("replace_file_content", "web/app.js")), "Editing app.js");
  assert.equal(beeLiveLine(tool("write_to_file", "")), "Editing a file");
});

test("search / grep / glob -> 'Searching the code'; web -> 'Searching the web'", () => {
  for (const n of ["Grep", "Glob", "LS", "grep_search", "find_by_name", "list_dir", "search_files"]) assert.equal(beeLiveLine(tool(n, "secret_pattern")), "Searching the code", n);
  for (const n of ["WebSearch", "WebFetch", "search_web", "read_url_content", "google_web_search", "web_fetch"]) assert.equal(beeLiveLine(tool(n, "https://x.test/?q=1")), "Searching the web", n);
});

test("shell commands -> tests / build / generic, never the command text", () => {
  for (const c of ["node --test tests/a.test.mjs", "npm test", "npm run test", "cargo test --release", "pytest -q", "npx vitest run", "go test ./..."]) {
    assert.equal(beeLiveLine(tool("Bash", c)), "Running tests", c);
  }
  for (const c of ["npm run build", "cargo build --release", "npx tauri build", "tsc -p ."]) assert.equal(beeLiveLine(tool("shell", c)), "Building", c);
  const secret = "curl -H 'Authorization: Bearer sk-abc123' https://x";
  assert.equal(beeLiveLine(tool("run_command", secret)), "Running a command");
  assert.equal(beeLiveLine(tool("PowerShell", `Get-ChildItem ${winProfile()}`)), "Running a command");
  assert.equal(commandKind(undefined), "Running a command");
});

test("thinking / text -> 'Thinking…'; unknown or malformed -> 'Working…' (never throws, never undefined)", () => {
  assert.equal(beeLiveLine({ type: "thinking" }), "Thinking…");
  assert.equal(beeLiveLine({ type: "text", text: "hello" }), "Thinking…");
  assert.equal(beeLiveLine(tool("TodoWrite", "x")), "Thinking…");
  for (const bad of [undefined, null, 0, "x", [], {}, { type: "tool" }, { type: "tool", name: 5 }, { type: "usage" }, { type: "result" }, tool("mcp__weird__thing", "a")]) {
    const out = beeLiveLine(bad);
    assert.equal(typeof out, "string");
    assert.ok(out.length > 0);
  }
  assert.equal(beeLiveLine(null), "Working…");
  assert.equal(beeLiveLine(tool("mcp__weird__thing")), "Working…");
  const trap = { type: "tool", get name() { throw new Error("boom"); } };
  assert.equal(beeLiveLine(trap), "Working…");
});

test("privacy: basename only for / and \\ paths, no profile folder, no sentence leaks; length capped", () => {
  assert.equal(liveBaseName(winProfile("AppData", "file.txt")), "file.txt");
  assert.equal(liveBaseName(macProfile("dir", "file.txt")), "file.txt");
  assert.equal(liveBaseName(`"${winSlashDrive("x", "y.js:12")}"`), "y.js");
  assert.equal(liveBaseName("Read the whole config file"), "");
  for (const p of [winProfile("proj", "a.js"), linProfile("proj", "a.js")]) {
    const out = beeLiveLine(tool("Read", p));
    assert.ok(!out.includes("someone") && !/[\\/]/.test(out), out);
  }
  const long = `${"a".repeat(120)}.js`;
  assert.equal(liveBaseName(`/x/${long}`), ""); // absurd names are dropped
  const out = beeLiveLine(tool("Edit", `/x/${"b".repeat(70)}.css`));
  assert.ok(out.length <= BEE_LIVE_MAX && out.endsWith("…"), out);
});

test("display contract: running card reserves one line; finished card has no live line", () => {
  const now = Date.now();
  const html = beesHtml([{ id: "w1", providerId: "claude", status: "working", task: "x", startedAt: now }, { id: "w2", providerId: "claude", status: "done", task: "y", startedAt: now, endedAt: now }], { now });
  assert.match(html, /<div class="bz-live" data-bz-live="w1"[^>]*>Working…<\/div>/);
  assert.ok(!html.includes('data-bz-live="w2"'), "finished card has no live line");
  const css = read("web/styles.css");
  const rule = css.match(/\n\.bz-live \{([^}]*)\}/)?.[1] || "";
  for (const decl of [/height: 15px/, /min-height: 15px/, /line-height: 15px/, /white-space: nowrap/, /overflow: hidden/, /text-overflow: ellipsis/]) assert.match(rule, decl);
  assert.ok(!/will-change|backdrop-filter|transform|transition/.test(rule), "no compositor churn");
  assert.match(css, /\.bz-card:not\(\.working\) \.bz-live \{ display: none; \}/);
});

test("display contract: textContent-only writes, unchanged text skipped, bursts coalesced, finished bees cleared", () => {
  const src = read("web/bee_live_status.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""); // code only, not comments
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), "never innerHTML");
  assert.match(src, /textContent/);
  const el = { dataset: { bzLive: "w1" }, _t: "Working…", writes: 0, get textContent() { return this._t; }, set textContent(v) { this._t = v; this.writes++; } };
  const root = { querySelectorAll: () => [el] };
  const frames = [];
  const live = createBeeLiveStatus({ root, raf: (fn) => frames.push(fn) });
  live.push({ workerId: "w1", role: "worker", event: tool("Read", "/a/one.js") });
  live.push({ workerId: "w1", role: "worker", event: tool("Read", "/a/two.js") });
  live.push({ workerId: "w1", role: "worker", event: tool("Edit", "/a/three.js") });
  assert.equal(frames.length, 1, "one frame scheduled for a burst");
  frames.shift()();
  assert.equal(el.textContent, "Editing three.js");
  assert.equal(el.writes, 1, "one DOM write for the burst");
  live.push({ workerId: "w1", role: "worker", event: tool("Edit", "/b/three.js") }); // same line
  assert.equal(frames.length, 0, "unchanged text schedules nothing");
  live.push({ workerId: "w1", role: "worker", event: { type: "usage" } }); // unknown keeps the last real action
  assert.equal(live.get("w1"), "Editing three.js");
  live.push({ workerId: "q", role: "queen", event: tool("Read", "/a/q.js") });
  assert.equal(live.get("q"), "Working…", "Queen events are ignored");
  live.apply(["w1"]); // re-render keeps the latest action
  assert.equal(el.textContent, "Editing three.js");
  live.apply([]); // bee finished -> its line is forgotten, no stale text later
  assert.equal(live.get("w1"), "Working…");
  const app = read("web/app.js");
  assert.match(app, /beeLive\(\)\.push\(d\)/);
  assert.match(app, /beeLive\(\)\.apply\(beeSections\(S\.st\?\.workers \|\| \[\]\)\.buzzing\.map/);
});
