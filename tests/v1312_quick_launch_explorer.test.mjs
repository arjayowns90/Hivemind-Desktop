// v1.3.16 Quick Launch right-click > "Open in File Explorer": menu visibility (file / folder / pattern / URL / empty bar),
// reveal resolution (newest match, folder fallback, file select, folder open, missing, web), safe argv and the click-only API.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { revealPlan } from "../server/quick_launch.mjs";
import { createQuickLaunch, canRevealInExplorer } from "../web/quick_launch.js";
import { startDemo } from "../scripts/demo_server.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const LABEL = "Open in File Explorer";

/** Smallest DOM the bar needs to build itself (no browser). */
function fakeDoc() {
  const el = () => ({ dataset: {}, style: {}, children: [], className: "", innerHTML: "", classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, appendChild(c) { this.children.push(c); c.parentElement = this; }, prepend() {}, remove() {}, addEventListener() {}, querySelector: () => null });
  const doc = { createElement: el, defaultView: { addEventListener() {}, removeEventListener() {} } };
  const dockWrap = { ...el(), ownerDocument: doc };
  return dockWrap;
}
async function loaded(items, calls) {
  const ql = createQuickLaunch({ dockWrap: fakeDoc(), chatPane: () => null, api: async (url, body) => { calls?.push({ url, body }); if (url === "/api/quick-launch") return { dock: "chat-bottom", items }; if (calls?.fail) throw new Error(calls.fail); return { ok: true }; },
    apiPatch: async () => ({}), apiDelete: async () => ({}), esc: (s) => String(s), toast: (t, o) => calls?.push({ toast: t, ...o }), modal: () => ({}), confirmBox: async () => true });
  await ql.load();
  return ql;
}
const labels = (m) => m.filter((x) => x && x !== "-").map((x) => x.label);

describe("v1.3.16 Quick Launch menu: Open in File Explorer visibility", () => {
  const items = [
    { id: "ql_file", label: "Notes", target: "C:\\Work\\notes.txt", kind: "file" },
    { id: "ql_dir", label: "Builds", target: "C:\\Work\\Builds", kind: "folder" },
    { id: "ql_pat", label: "Latest", target: "C:\\Work\\Builds", latestPattern: "App*_setup.exe", kind: "program" },
    { id: "ql_gone", label: "Gone", target: "C:\\Work\\Builds", latestPattern: "Nope*.zip", kind: "missing" },
    { id: "ql_web", label: "Site", target: "https://example.com/", kind: "url" },
    { id: "ql_http", label: "Plain", target: "HTTP://example.com/", kind: "file" },
  ];
  test("shown for local files, folders and latest-file shortcuts; hidden for web shortcuts and the empty bar", async () => {
    const ql = await loaded(items);
    for (const id of ["ql_file", "ql_dir", "ql_pat", "ql_gone"]) assert.ok(labels(ql.menu(id)).includes(LABEL), id);
    for (const id of ["ql_web", "ql_http"]) assert.ok(!labels(ql.menu(id)).includes(LABEL), id);
    assert.ok(!labels(ql.menu(null)).includes(LABEL), "empty-bar right-click");
    assert.ok(!labels((await loaded([])).menu(null)).includes(LABEL), "bar with no shortcuts");
  });
  test("sits right after Edit with the same 📂 icon the other Explorer menus use", async () => {
    const m = (await loaded(items)).menu("ql_file").filter((x) => x !== "-");
    const i = m.findIndex((x) => x.label === LABEL);
    assert.match(m[i - 1].label, /^Edit "/); assert.equal(m[i].icon, "📂"); assert.equal(typeof m[i].action, "function");
  });
  test("canRevealInExplorer guards bad rows", () => {
    for (const it of [null, {}, { target: "" }, { target: "  " }, { target: "https://x.y" }, { target: "C:\\a", kind: "url" }]) assert.equal(canRevealInExplorer(it), false, JSON.stringify(it));
    assert.equal(canRevealInExplorer({ target: "C:\\a b\\c.txt", kind: "file" }), true);
  });
  test("clicking it posts a user click to /reveal; a failure becomes an error toast", async () => {
    const calls = [];
    const ql = await loaded(items, calls);
    await ql.menu("ql_pat").find((x) => x.label === LABEL).action();
    assert.deepEqual(calls.at(-1), { url: "/api/quick-launch/ql_pat/reveal", body: { click: true } });
    calls.fail = "not found: C:\\Work\\Builds";
    await ql.menu("ql_dir").find((x) => x.label === LABEL).action();
    assert.deepEqual(calls.at(-1), { toast: "not found: C:\\Work\\Builds", error: true });
  });
});

describe("v1.3.16 revealPlan", () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd ql reveal "));
    fs.writeFileSync(path.join(dir, "App_1.0_setup.exe"), "a"); fs.utimesSync(path.join(dir, "App_1.0_setup.exe"), 1000, 1000);
    fs.writeFileSync(path.join(dir, "App_1.1_setup.exe"), "b"); fs.utimesSync(path.join(dir, "App_1.1_setup.exe"), 2000, 2000);
    fs.writeFileSync(path.join(dir, "it's & (odd) name.txt"), "c");
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const W = { platform: "win32" };
  test("latestPattern selects the newest matching file", () => {
    const p = revealPlan({ target: dir, latestPattern: "App*_setup.exe" }, W);
    assert.equal(p.kind, "file"); assert.equal(p.path, path.join(dir, "App_1.1_setup.exe"));
    assert.deepEqual(p.command, { file: "explorer.exe", args: [`/select,"${p.path}"`], verbatim: true });
  });
  test("latestPattern with no match yet opens the folder it searches", () => {
    const p = revealPlan({ target: dir, latestPattern: "Nothing*.zip" }, W);
    assert.equal(p.kind, "folder"); assert.deepEqual(p.command, { file: "explorer.exe", args: [`"${dir}"`], verbatim: true });
    const viaFile = revealPlan({ target: path.join(dir, "App_1.0_setup.exe"), latestPattern: "Nothing*.zip" }, W);
    assert.equal(viaFile.kind, "folder"); assert.equal(viaFile.path, dir);
  });
  test("a file is selected, a folder is opened; spaces and shell characters stay one quoted argv entry", () => {
    const f = path.join(dir, "it's & (odd) name.txt");
    assert.deepEqual(revealPlan({ target: f }, W).command.args, [`/select,"${f}"`]);
    assert.deepEqual(revealPlan({ target: dir }, W).command.args, [`"${dir}"`]);
    assert.deepEqual(revealPlan({ target: f }, { platform: "darwin" }).command, { file: "open", args: ["-R", f], verbatim: false });
  });
  test("missing targets are 404, web shortcuts 400, quotes in a path are refused", () => {
    assert.throws(() => revealPlan({ target: path.join(dir, "gone.txt") }, W), (e) => e.status === 404 && /gone\.txt/.test(e.message));
    assert.throws(() => revealPlan({ target: path.join(dir, "no such folder"), latestPattern: "*.zip" }, W), (e) => e.status === 404);
    assert.throws(() => revealPlan({ target: "https://example.com/" }, W), (e) => e.status === 400);
    assert.throws(() => revealPlan({ target: dir + '"x' }, { ...W, fsImpl: { statSync: () => ({ isDirectory: () => true }) } }), (e) => e.status === 400);
  });
});

describe("v1.3.16 API: POST /api/quick-launch/:id/reveal", () => {
  let demo; const opened = []; let call;
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true, openLocal: async (c) => { opened.push(c); return { ok: true }; } } });
    call = async (method, p = "", body) => {
      const r = await fetch(`${demo.url}/api/quick-launch${p}`, { method, headers: { "x-hivemind-token": demo.app.accessToken, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, data: await r.json() };
    };
  });
  after(async () => { await demo?.close(); await rmDirRetry(demo?.dataDir); });
  test("click-only; selects the newest match, falls back to the folder, refuses web and missing targets", async () => {
    const id = (await call("POST", "", { label: "Build", target: demo.projectDir, latestPattern: "Build*.zip" })).data.item.id;
    assert.equal((await call("POST", `/${id}/reveal`, {})).status, 428); assert.equal(opened.length, 0);
    const folder = await call("POST", `/${id}/reveal`, { click: true });
    assert.equal(folder.status, 200); assert.equal(opened.at(-1).file, "explorer.exe"); assert.ok(!opened.at(-1).args[0].startsWith("/select"), "no match yet: open the folder");
    const zip = path.join(demo.projectDir, "Build 2.zip"); fs.writeFileSync(zip, "z");
    assert.equal((await call("POST", `/${id}/reveal`, { click: true })).status, 200); assert.deepEqual(opened.at(-1).args, [`/select,"${zip}"`]);
    const web = (await call("POST", "", { target: "https://example.com/" })).data.item.id;
    const n = opened.length;
    assert.equal((await call("POST", `/${web}/reveal`, { click: true })).status, 400);
    fs.rmSync(zip);
    const gone = (await call("POST", "", { target: zip })).data.item.id;
    const r = await call("POST", `/${gone}/reveal`, { click: true }); assert.equal(r.status, 404); assert.match(r.data.error, /not found/);
    assert.equal((await call("POST", "/ql_nope/reveal", { click: true })).status, 404);
    assert.equal(opened.length, n, "nothing opened for refused shortcuts");
  });
});
