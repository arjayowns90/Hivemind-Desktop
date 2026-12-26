// v1.2.18 Wave 2: merged "Projects & Threads" sidebar + 1-click folder-to-project + slim "Imported chats" divider.
//  - store + API: POST /api/threads/:id/assign-project moves a native thread into the folder's project (created or
//    reused, case-insensitive), copies an imported CLI thread into a NEW native project thread (original untouched),
//    validates the path (400) and the thread (404)
//  - flex_tree: saved layouts naming the retired "projects" panel migrate cleanly into "threads" (no empty pane)
//  - sidebar model (web/sidebar_tree.js): every thread exactly once, project chats only inside their folder
//  - real headless Chrome: one unified list (Hivemind group -> project folders -> loose chats -> IMPORTED CHATS divider
//    -> CLI groups), chevron folds, the folder button moves / copies, the project "+" starts a chat in that project
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StateStore } from "../server/state_store.mjs";
import * as F from "../web/flex_tree.js";
import { PANEL_SLOTS } from "../web/keybinds.js";
import { buildSidebarModel, folderButtonTip, projFoldKey, FOLDER_SVG } from "../web/sidebar_tree.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmps = [];
const tmp = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v1218ms-${tag}-`)); tmps.push(d); return d; };
after(async () => { for (const d of tmps) await rmDirRetry(d); });
const newStore = () => new StateStore({ dataDir: tmp("data"), swarmStatePath: path.join(tmp("sw"), "swarm.json") });
const seedImported = (st, key = "demo:claude:one") => st.importThread({ title: "Imported plan", importedFrom: "claude", importedKey: key, resumeSessionId: "abc-123", messages: [
  { role: "user", text: "Plan the cache layer", at: 1_700_000_000_000 }, { role: "assistant", text: "Here is a plan.", at: 1_700_000_060_000 }] }).thread;

// ====================================================================================== store
describe("store.assignThreadToProject", () => {
  test("native loose thread + new folder -> creates the project, MOVES the thread (no copy), makes it active", () => {
    const st = newStore(); const dir = tmp("MyApp");
    const t = st.addThread({ title: "Loose idea" }); st.addMessage(t.id, { role: "user", text: "hello" });
    const before = st.state.threads.length;
    const r = st.assignThreadToProject(t.id, { path: dir });
    assert.equal(r.copied, false); assert.equal(r.createdProject, true);
    assert.equal(r.project.name, path.basename(dir)); assert.equal(r.project.path, path.resolve(dir));
    assert.equal(r.thread.id, t.id, "the same thread, moved"); assert.equal(st.getThread(t.id).projectId, r.project.id);
    assert.equal(st.state.threads.length, before, "no duplicate thread");
    assert.equal(st.state.activeProjectId, r.project.id);
    assert.equal(st.getMessages(t.id).length, 1, "history kept");
    const disk = JSON.parse(fs.readFileSync(path.join(st.dataDir, "state.json"), "utf8"));
    assert.equal(disk.threads.find((x) => x.id === t.id).projectId, r.project.id, "saved to state.json");
  });

  test("existing project folder (other letter case on Windows) is REUSED; a project thread moves to another folder", () => {
    const st = newStore(); const dirA = tmp("alpha"); const dirB = tmp("beta");
    const a = st.addProject({ name: "Alpha", path: dirA });
    const t = st.addThread({ title: "Loose" });
    const variant = process.platform === "win32" ? dirA.toUpperCase() : dirA;
    const r = st.assignThreadToProject(t.id, { path: variant });
    assert.equal(r.createdProject, false); assert.equal(r.project.id, a.id); assert.equal(st.state.projects.length, 1);
    assert.equal(st.getThread(t.id).projectId, a.id);
    const r2 = st.assignThreadToProject(t.id, { path: dirB });
    assert.equal(r2.createdProject, true); assert.equal(st.state.projects.length, 2);
    assert.equal(st.getThread(t.id).projectId, r2.project.id, "moved to the other project folder");
    assert.equal(st.state.threads.filter((x) => x.id === t.id).length, 1);
  });

  test("imported CLI thread -> COPIED into a new native project thread; the original stays untouched", () => {
    const st = newStore(); const dir = tmp("copyproj");
    const src = seedImported(st);
    const snap = JSON.stringify({ t: st.getThread(src.id), m: st.getMessages(src.id) });
    const r = st.assignThreadToProject(src.id, { path: dir });
    assert.equal(r.copied, true); assert.equal(r.createdProject, true);
    assert.notEqual(r.thread.id, src.id);
    const copy = st.getThread(r.thread.id);
    assert.equal(copy.projectId, r.project.id); assert.equal(copy.title, "Imported plan");
    for (const k of ["importedFrom", "importedKey", "importedPath", "resumeSessionId", "syncedTitle"]) assert.equal(copy[k], undefined, `${k} cleared`);
    assert.deepEqual(st.getMessages(copy.id).map((m) => [m.role, m.text]), st.getMessages(src.id).map((m) => [m.role, m.text]), "full history copied");
    assert.ok(st.getMessages(copy.id).every((m) => m.threadId === copy.id), "messages re-owned by the copy");
    assert.equal(JSON.stringify({ t: st.getThread(src.id), m: st.getMessages(src.id) }), snap, "original imported thread untouched");
    assert.equal(st.findThreadByImportedKey("demo:claude:one").id, src.id, "Live Folder Sync still finds the original");
    assert.equal(st.state.activeProjectId, r.project.id);
    const r2 = st.assignThreadToProject(src.id, { path: dir });
    assert.equal(r2.createdProject, false, "the second copy reuses the project"); assert.equal(r2.project.id, r.project.id);
  });

  test("validation: missing / blank / non-existent / file paths -> 400; unknown thread -> 404; nothing changes", () => {
    const st = newStore(); const t = st.addThread({ title: "x" });
    const file = path.join(tmp("f"), "a.txt"); fs.writeFileSync(file, "x");
    for (const p of [undefined, "", "   ", 42, path.join(os.tmpdir(), "hmd-v1218-does-not-exist-xyz"), file]) {
      assert.throws(() => st.assignThreadToProject(t.id, { path: p }), (e) => e.status === 400, String(p));
    }
    assert.throws(() => st.assignThreadToProject("thr_nope", { path: tmp("ok") }), (e) => e.status === 404);
    assert.equal(st.state.projects.length, 0); assert.equal(st.getThread(t.id).projectId, null);
  });
});

// ====================================================================================== API
describe("POST /api/threads/:id/assign-project", () => {
  let demo; let token;
  const post = (p, body) => fetch(`${demo.url}${p}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-hivemind-token": token } : {}) }, body: JSON.stringify(body) });
  before(async () => { demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } }); token = demo.app.accessToken; });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("native loose thread + new folder -> 200 { project, thread, copied: false, createdProject: true }", async () => {
    const store = demo.app.store; const t = store.addThread({ title: "API loose" }); const dir = tmp("apiproj");
    const n = store.state.threads.length;
    const res = await post(`/api/threads/${t.id}/assign-project`, { path: dir });
    assert.equal(res.status, 200); const j = await res.json();
    assert.equal(j.copied, false); assert.equal(j.createdProject, true); assert.equal(j.thread.id, t.id); assert.equal(j.thread.projectId, j.project.id);
    assert.equal(store.state.threads.length, n); assert.equal(store.state.activeProjectId, j.project.id);
  });
  test("existing project folder (case-insensitive) is reused", async () => {
    const store = demo.app.store; const t = store.addThread({ title: "API reuse" });
    const p = process.platform === "win32" ? demo.projectDir.toUpperCase() : demo.projectDir;
    const j = await (await post(`/api/threads/${t.id}/assign-project`, { path: p })).json();
    assert.equal(j.createdProject, false); assert.equal(j.project.id, demo.projectId); assert.equal(store.getThread(t.id).projectId, demo.projectId);
  });
  test("imported thread -> copied: true, a native copy in the project, original untouched", async () => {
    const store = demo.app.store; const src = store.state.threads.find((x) => x.importedFrom === "codex");
    const snap = JSON.stringify(store.getThread(src.id));
    const j = await (await post(`/api/threads/${src.id}/assign-project`, { path: demo.projectDir })).json();
    assert.equal(j.copied, true); assert.notEqual(j.thread.id, src.id); assert.equal(j.thread.importedFrom, undefined); assert.equal(j.thread.projectId, demo.projectId);
    assert.equal(JSON.stringify(store.getThread(src.id)), snap);
  });
  test("invalid path -> 400, unknown thread -> 404, bad JSON -> 400", async () => {
    const t = demo.app.store.addThread({ title: "API bad" });
    for (const body of [{}, { path: "" }, { path: path.join(os.tmpdir(), "hmd-v1218-nope-xyz") }]) {
      const res = await post(`/api/threads/${t.id}/assign-project`, body);
      assert.equal(res.status, 400, JSON.stringify(body)); assert.match((await res.json()).error, /path must be/);
    }
    assert.equal((await post("/api/threads/thr_missing/assign-project", { path: tmp("x") })).status, 404);
    const raw = await fetch(`${demo.url}/api/threads/${t.id}/assign-project`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": token }, body: "{nope" });
    assert.equal(raw.status, 400);
  });
});

// ====================================================================================== flex_tree migration
describe("flex_tree: the retired 'projects' panel migrates into 'threads'", () => {
  test("panel lists, titles, rails, keybind slots and every built-in profile no longer name 'projects'", () => {
    assert.ok(!F.PANEL_IDS.includes("projects") && F.PANEL_IDS.includes("threads"));
    assert.equal(F.PANEL_TITLES.threads, "Projects & Threads"); assert.equal(F.PANEL_TITLES.projects, undefined);
    assert.ok(!F.RAIL_PANELS.includes("projects")); assert.ok(!PANEL_SLOTS.includes("projects")); assert.equal(PANEL_SLOTS.length, 6);
    assert.deepEqual(F.LEGACY_PANEL_ALIASES, { projects: "threads" });
    for (const n of F.BUILTIN_PROFILE_NAMES) { const t = F.builtinTree(n); assert.ok(!F.listPanels(t).includes("projects"), n); assert.deepEqual(F.validateTree(t), t, n); }
    assert.deepEqual(F.listPanels(F.builtinTree("Minimalist Gen 1").children[0]), ["threads", "metrics"]);
  });

  test("old 3-row sidebar (projects | threads | metrics) -> threads | metrics; sizes sum to 100; no empty pane", () => {
    const old = { type: "row", sizes: [14, 86], children: [
      { type: "col", sizes: [30, 42, 28], children: [{ type: "tabs", panels: ["projects"], active: "projects" }, { type: "tabs", panels: ["threads"] }, { type: "tabs", panels: ["metrics"] }] },
      { type: "tabs", panels: ["chat"] }] };
    const v = F.validateTree(old);
    assert.deepEqual(F.listPanels(v), ["threads", "metrics", "chat"]);
    assert.equal(v.children[0].children.length, 2, "the old Projects pane is gone, not left empty");
    assert.equal(Math.round(v.children[0].sizes.reduce((a, b) => a + b, 0)), 100);
    const walk = (n) => (n.type === "tabs" ? assert.ok(n.panels.length > 0) : n.children.forEach(walk)); walk(v);
    assert.deepEqual(F.normalizeTree(old), v, "lenient normalize agrees with strict validation");
    assert.deepEqual(old.children[0].children[0].panels, ["projects"], "the input is never mutated");
  });

  test("a layout with ONLY 'projects' keeps that pane (renamed); stacked / active tabs remap; closed + rail flags survive", () => {
    const only = { type: "row", sizes: [20, 80], children: [{ type: "tabs", panels: ["projects"], closed: true, back: 20, rail: "icon64" }, { type: "tabs", panels: ["chat"] }] };
    const v = F.validateTree(only);
    assert.deepEqual(v.children[0], { type: "tabs", active: "threads", panels: ["threads"], closed: true, back: 20, rail: "icon64" });
    const stacked = { type: "tabs", panels: ["metrics", "projects", "threads"], active: "projects" };
    assert.deepEqual(F.validateTree(stacked), { type: "tabs", active: "threads", panels: ["metrics", "threads"] }, "the merged tab stays the visible one");
    const stacked2 = { type: "tabs", panels: ["metrics", "projects"], active: "projects" };
    assert.deepEqual(F.validateTree(stacked2), { type: "tabs", active: "threads", panels: ["metrics", "threads"] });
  });

  test("stored + server-validated layouts load with the old panel and options (minSizes) remapped", () => {
    const stored = { version: 2, active: "Mine", profiles: { Mine: { type: "row", sizes: [30, 70], children: [{ type: "col", sizes: [50, 50], children: [{ type: "tabs", panels: ["projects"] }, { type: "tabs", panels: ["threads"] }] }, { type: "tabs", panels: ["chat"] }] } },
      profileOpts: { Mine: { minSizes: { projects: { w: 180 }, chat: { w: 300 } } } } };
    const m = F.migrateLayout(stored);
    assert.equal(m.active, "Mine"); assert.deepEqual(F.listPanels(m.profiles.Mine), ["threads", "chat", "browser", "plan", "sketch", "media"]); // v1.2.22 + v1.2.24 + v1.2.34 + v2.11.0: v2 layout gains Browser + Plan + Sketchpad + Media tabs
    assert.deepEqual(m.profileOpts.Mine.minSizes, { threads: { w: 180 }, chat: { w: 300 } });
    const n = F.normalizeLayout(stored);
    assert.deepEqual(F.listPanels(n.profiles.Mine), ["threads", "chat"]);
    assert.deepEqual(F.normalizeProfileOpts({ minSizes: { projects: { w: 100 }, threads: { w: 200 } } }).minSizes, { threads: { w: 200 } }, "an explicit threads entry wins");
  });
});

// ====================================================================================== sidebar model
describe("sidebar model (web/sidebar_tree.js)", () => {
  const projects = [{ id: "p1", name: "One" }, { id: "p2", name: "Two", pinned: true }, { id: "p3", name: "Three" }];
  const threads = [
    { id: "a", projectId: "p1", updatedAt: 5 }, { id: "b", projectId: "p1", updatedAt: 9 }, { id: "c", projectId: "p2", updatedAt: 3, pinned: true },
    { id: "d", projectId: null, updatedAt: 7 }, { id: "e", projectId: "p_gone", updatedAt: 8 },
    { id: "f", projectId: "p1", importedFrom: "claude", updatedAt: 99 }, { id: "g", importedFrom: "codex", updatedAt: 1 },
    { id: "h", projectId: "p1", archived: true, updatedAt: 50 }];
  test("project folders (pinned first) hold ONLY their native chats; loose + orphaned below; imports in CLI groups", () => {
    const m = buildSidebarModel({ projects, threads });
    assert.deepEqual(m.folders.map((f) => [f.project.id, f.threads.map((t) => t.id)]), [["p2", ["c"]], ["p1", ["b", "a"]], ["p3", []]]);
    assert.deepEqual(m.loose.map((t) => t.id), ["e", "d"]);
    assert.deepEqual([...m.groups].map(([o, l]) => [o, l.map((t) => t.id)]), [["claude", ["f"]], ["codex", ["g"]]]);
    assert.equal(m.nativeCount, 5); assert.deepEqual(m.archived.map((t) => t.id), ["h"]);
    const seen = [...m.folders.flatMap((f) => f.threads), ...m.loose, ...[...m.groups.values()].flat(), ...m.archived].map((t) => t.id);
    assert.deepEqual([...seen].sort(), threads.map((t) => t.id).sort(), "every thread exactly once"); assert.equal(new Set(seen).size, seen.length);
  });
  test("tooltips, fold key, icon", () => {
    assert.equal(folderButtonTip({}), "Turn into project (pick folder)");
    assert.equal(folderButtonTip({ projectId: "p1" }), "Move to another project folder");
    assert.equal(folderButtonTip({ importedFrom: "claude" }), "Copy into a Hivemind project (pick folder)");
    assert.equal(projFoldKey("p1"), "hmd_fold_proj_p1");
    assert.match(FOLDER_SVG, /^<svg class="fold-ico"[^>]*aria-hidden="true"/); assert.doesNotMatch(FOLDER_SVG, /href|<script|\son\w+=/);
  });
  test("static wiring: one panel, top row, menus, no drag from buttons, no private strings", () => {
    const html = read("web", "index.html"); const app = read("web", "app.js");
    assert.ok(!html.includes('data-panel="projects"') && !html.includes('id="projList"'));
    const panel = html.slice(html.indexOf('data-panel="threads"'), html.indexOf('data-panel="metrics"'));
    for (const id of ["addThread", "addProject", "importThreads", "threadList"]) assert.ok(panel.includes(`id="${id}"`), id);
    assert.ok(!panel.includes('id="gitInd"'), "v1.3.0: the git branch lives in the Diffs header, not in this footer");
    assert.match(panel, /id="addProject" data-tip="New project" aria-label="New project"/);
    assert.ok(!app.includes("#projList"));
    assert.ok(app.includes('.register("#threadList li.proj-group[data-proj-id]", (el) => { const p = S.st?.projects?.find((x) => x.id === el.dataset.projId); return p ? projectMenu(p, menuCtx) : null; })'));
    assert.ok(app.includes('thrPress = li && !e.target.closest("button") && e.button === 0'));
    assert.ok(app.includes("`/api/threads/${encodeURIComponent(id)}/assign-project`"));
    assert.match(app, /if \(fb\) \{ e\.stopPropagation\(\); e\.preventDefault\(\); assignThreadToFolder/);
    assert.match(read("package.json"), /tests\/v1218_merged_sidebar\.test\.mjs/);
    for (const f of ["web/sidebar_tree.js", "tests/v1218_merged_sidebar.test.mjs"]) assert.doesNotMatch(read(f), /[A-Z]:\\\\Users\\\\|\/home\/[a-z]|\/Users\/[a-z]|@gmail\.com/, f);
  });
});

// ====================================================================================== real headless Chrome
const BROWSER = findBrowser();
describe("v1.2.18 real headless Chrome: merged Projects & Threads sidebar", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let ids;
  const rowsJs = `[...document.querySelectorAll("#threadList > li")].map((li) => li.classList.contains("proj-group") ? "P:" + li.dataset.projId : li.classList.contains("sidebar-divider") ? "DIV" : li.classList.contains("thread-group") ? "G:" + li.querySelector("[data-origin]").dataset.origin : li.dataset.id ? (li.classList.contains("proj-thread") ? "T>" : "T:") + li.dataset.id : "?")`;
  const rows = () => page.evaluate(rowsJs);
  const centerOf = (sel) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const clickSel = async (sel) => { await page.evaluate(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: "center" }); true`); await sleep(60); const c = await centerOf(sel); await page.click(c.x, c.y); };
  const state = () => page.evaluate(`fetch("/api/state", { headers: { "x-hivemind-token": sessionStorage.getItem("hmd_access_token") || "" } }).then((r) => r.json())`);
  const submitFolder = async (dir) => {
    await page.waitFor(`!!document.querySelector("#modalBack:not([hidden]) form input[name=v]")`);
    await page.evaluate(`(() => { const f = document.querySelector("#modalBack form"); f.v.value = ${JSON.stringify(dir)}; f.requestSubmit(); return true; })()`);
  };

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "beta-lib"] }, serverOptions: { requireAuth: true } });
    const store = demo.app.store;
    const beta = store.state.projects.find((p) => p.name === "beta-lib");
    const loose = store.addThread({ title: "Loose idea" });
    const betaT = store.addThread({ projectId: beta.id, title: "Beta notes" });
    const acme = store.state.threads.filter((t) => t.projectId === demo.projectId && !t.importedFrom).map((t) => t.id);
    ids = { acmeP: demo.projectId, betaP: beta.id, loose: loose.id, betaT: betaT.id, acme, codex: store.state.threads.find((t) => t.importedFrom === "codex").id, claude: store.state.threads.find((t) => t.importedFrom === "claude").id };
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.waitFor(`document.querySelectorAll("#threadList li.proj-group").length === 2`);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("one unified list: Hivemind -> project folders with their chats -> loose chats -> IMPORTED CHATS -> CLI groups", async () => {
    assert.equal(await page.evaluate(`document.querySelectorAll('[data-panel="projects"], #projList').length`), 0, "no separate Projects panel");
    assert.equal(await page.evaluate(`document.querySelector('.dock-tab[data-panel="threads"] .t')?.textContent`), "Projects & Threads");
    assert.equal(await page.evaluate(`!!document.querySelector('.dpanel[data-panel="threads"] #threadTop #addProject') && !document.querySelector('.dpanel[data-panel="threads"] #gitInd') && !!document.querySelector('#view-diffs .pane-head #gitInd')`), true);
    const r = await rows();
    assert.equal(r[0], "G:hivemind");
    const iA = r.indexOf(`P:${ids.acmeP}`); const iB = r.indexOf(`P:${ids.betaP}`);
    assert.ok(iA > 0 && iB > iA, JSON.stringify(r));
    assert.deepEqual(r.slice(iA + 1, iA + 1 + ids.acme.length).sort(), ids.acme.map((x) => `T>${x}`).sort(), "acme's chats nested right under it");
    assert.equal(r[iB + 1], `T>${ids.betaT}`, "beta's chat shown although acme is the active project");
    const iL = r.indexOf(`T:${ids.loose}`); const iD = r.indexOf("DIV");
    assert.ok(iL > iB && iD > iL, "loose chat after the folders, before the divider");
    assert.deepEqual(r.slice(iD + 1).filter((x) => x.startsWith("G:")).sort(), ["G:claude", "G:codex"]);
    const tids = r.filter((x) => x.startsWith("T")).map((x) => x.slice(2));
    assert.equal(new Set(tids).size, tids.length, "zero duplicate rows");
    assert.match(await page.evaluate(`document.querySelector("#threadList li.sidebar-divider").textContent`), /imported chats/i);
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector("#threadList li.sidebar-divider")).textTransform`), "uppercase");
    assert.equal(await page.evaluate(`document.querySelectorAll("#threadList li[data-id] > button.thr-folder-btn[data-assign-folder][aria-label='Assign to project folder']").length === document.querySelectorAll("#threadList li[data-id]").length`), true, "a folder button on every row");
    assert.equal(await page.evaluate(`document.querySelector('#threadList li[data-id="${ids.codex}"] .thr-folder-btn').dataset.tip`), "Copy into a Hivemind project (pick folder)");
    assert.equal(await page.evaluate(`document.querySelector('#threadList li.proj-group[data-proj-id="${ids.acmeP}"]').classList.contains("on")`), true);
    assert.deepEqual(page.errors, []);
  });

  test("the project chevron folds / unfolds its nested chats (persisted per project)", async () => {
    await clickSel(`#threadList li.proj-group[data-proj-id="${ids.acmeP}"] .pg-chev`);
    await page.waitFor(`!document.querySelector('#threadList li.proj-thread[data-id="${ids.acme[0]}"]')`);
    assert.equal(await page.evaluate(`localStorage.getItem("hmd_fold_proj_${ids.acmeP}")`), "1");
    assert.equal(await page.evaluate(`document.querySelector('#threadList li.proj-group[data-proj-id="${ids.acmeP}"]').getAttribute("aria-expanded")`), "false");
    assert.ok((await rows()).includes(`T>${ids.betaT}`), "other folders unaffected");
    await clickSel(`#threadList li.proj-group[data-proj-id="${ids.acmeP}"] .pg-chev`);
    await page.waitFor(`!!document.querySelector('#threadList li.proj-thread[data-id="${ids.acme[0]}"]')`);
    assert.equal(await page.evaluate(`localStorage.getItem("hmd_fold_proj_${ids.acmeP}")`), "0");
  });

  test("clicking a chat inside another project opens it AND makes that project active", async () => {
    await clickSel(`#threadList li[data-id="${ids.betaT}"] .li-t`);
    await page.waitFor(`document.querySelector('#threadList li.proj-group.on')?.dataset.projId === ${JSON.stringify(ids.betaP)}`);
    assert.equal(await page.evaluate(`document.querySelector('#threadList li[data-id="${ids.betaT}"]').classList.contains("on")`), true);
    assert.equal((await state()).activeProjectId, ids.betaP);
  });

  test("right-clicking a project row opens the Project menu", async () => {
    const c = await centerOf(`#threadList li.proj-group[data-proj-id="${ids.acmeP}"] .li-t`);
    await page.evaluate(`document.querySelector('#threadList li.proj-group[data-proj-id="${ids.acmeP}"] .li-t').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${c.x}, clientY: ${c.y}, button: 2 })); true`);
    await page.waitFor(`!!document.querySelector(".ctx-menu")`);
    const labels = await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-label")].map((x) => x.textContent)`);
    for (const l of ["Pin project", "Open in File Explorer", "Project settings", "Remove project"]) assert.ok(labels.includes(l), l);
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.waitFor(`!document.querySelector(".ctx-menu")`);
  });

  test("folder button on a LOOSE native chat moves it into a new project folder (no duplicate, no thread open / drag)", async () => {
    const dir = tmp("SidebarProj");
    const before = (await state()).threads.length;
    await clickSel(`#threadList li[data-id="${ids.loose}"] .thr-folder-btn`);
    assert.equal(await page.evaluate(`document.querySelector('#threadList li[data-id="${ids.loose}"]').classList.contains("on")`), false, "the folder click did not open the chat");
    await submitFolder(dir);
    const st0 = await page.waitFor(`document.querySelector('#threadList li.proj-thread[data-id="${ids.loose}"]')?.classList.contains("on")`);
    assert.ok(st0);
    const st = await state();
    const proj = st.projects.find((p) => p.name === path.basename(dir));
    assert.ok(proj, "project created from the folder name");
    assert.equal(st.activeProjectId, proj.id); assert.equal(st.threads.length, before, "moved, not copied");
    const r = await rows();
    assert.equal(r.filter((x) => x.endsWith(ids.loose)).length, 1, "listed once");
    assert.equal(r[r.indexOf(`T>${ids.loose}`) - 1], `P:${proj.id}`, "directly inside its new folder");
    assert.match(await page.evaluate(`document.querySelector("#toast").textContent`), /Moved into new project/);
    assert.deepEqual(await page.evaluate(`window.__hmd.dock.visiblePanels().filter((p) => p.startsWith("chat:"))`), [], "no chat pane was dragged out");
  });

  test("folder button on an IMPORTED chat copies it into a Hivemind project; the original stays under Imported chats", async () => {
    const before = (await state()).threads.length;
    await clickSel(`#threadList li[data-id="${ids.codex}"] .thr-folder-btn`);
    await submitFolder(demo.projectDir);
    await page.waitFor(`document.querySelector('#threadList li.proj-thread.on')?.previousElementSibling?.dataset.projId === ${JSON.stringify(ids.acmeP)}`);
    const st = await state();
    assert.equal(st.threads.length, before + 1, "one new native thread");
    const copy = st.threads.find((t) => t.copiedFrom === ids.codex);
    assert.ok(copy && !copy.importedFrom && copy.projectId === ids.acmeP);
    assert.equal(st.activeProjectId, ids.acmeP, "existing project reused + activated");
    const r = await rows();
    const iD = r.indexOf("DIV");
    assert.ok(r.indexOf(`T:${ids.codex}`) > iD, "original still under Imported chats");
    const iA = r.indexOf(`P:${ids.acmeP}`);
    assert.ok(r.indexOf(`T>${copy.id}`) > iA && r.indexOf(`T>${copy.id}`) < iD, "copy inside the acme folder");
    assert.match(await page.evaluate(`document.querySelector("#toast").textContent`), /^Copied into project acme-web-app$/);
  });

  test("the '+' on a project row starts a new chat inside that project", async () => {
    const before = (await state()).threads.filter((t) => t.projectId === ids.betaP).length;
    await page.evaluate(`document.querySelector('#threadList li.proj-group[data-proj-id="${ids.betaP}"]').scrollIntoView({ block: "center" }); true`);
    const c = await centerOf(`#threadList li.proj-group[data-proj-id="${ids.betaP}"]`);
    await page.hoverAt(c.x, c.y); await sleep(200);
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#threadList li.proj-group[data-proj-id="${ids.betaP}"] .pg-add')).opacity`), "1", "+ shows on hover");
    await clickSel(`#threadList li.proj-group[data-proj-id="${ids.betaP}"] .pg-add`);
    await page.waitFor(`(() => { const on = document.querySelector('#threadList li.proj-thread.on'); return !!on && on.previousElementSibling?.dataset.projId === ${JSON.stringify(ids.betaP)}; })()`);
    const st = await state();
    assert.equal(st.threads.filter((t) => t.projectId === ids.betaP).length, before + 1);
    assert.equal(st.activeProjectId, ids.betaP);
    assert.deepEqual(page.errors, [], "no page errors through the whole flow");
  });
});
