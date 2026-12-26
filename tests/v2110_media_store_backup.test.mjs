// v2.11.0 Media Studio: rows, files, big-clip import, routes and backups (MED-06). Offline, temp folders only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { startDemo } from "../scripts/demo_server.mjs";
import { BACKUP_DISPOSABLE, BACKUP_DISPOSABLE_STUDIO, BACKUP_MEDIA_RENDERS, createEncryptedBackup, restoreEncryptedBackup, safeMediaRelPath, stageEncryptedRestore } from "../server/backup_sync.mjs";
import { exportResultHtml } from "../web/backup_sync_panel.js";
import { DB_SCHEMA_VERSION } from "../server/db_store.mjs";
import { createMediaRoutes } from "../server/media_routes.mjs";
import { MEDIA_STORE_FILE, MEDIA_TABLES, STAGING_TTL_MS, createMediaStore, sniffMedia, stripImageMetadata } from "../server/media_store.mjs";
import { StateStore } from "../server/state_store.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom\0\0\x02\0isomiso2", "latin1"), Buffer.alloc(400, 7)]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2110-store-")); const closers = []; let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
after(async () => { for (const c of closers) { try { await c(); } catch { /* closed */ } } fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const throwsCode = (fn, code) => assert.throws(fn, (e) => (e.code === code || e.status === code ? true : assert.fail(`expected ${code}, got ${e.status} ${e.code} ${e.message}`)));

function open(storage) {
  const dataDir = tmp(`data-${storage}`); const store = new StateStore({ dataDir, storage, swarmStatePath: path.join(dataDir, "swarm.json") }); closers.push(() => store.close?.());
  const p = store.addProject({ name: "Demo", path: tmp("proj") }); const q = store.addProject({ name: "Other", path: tmp("proj") });
  return { dataDir, store, pid: p.id, other: q.id, lib: createMediaStore({ store, dataDir }) };
}

for (const storage of ["sqlite", "json"]) describe(`rows and files (${storage})`, () => {
  test("boards, shots and revisions", () => {
    const { lib, pid, other, dataDir } = open(storage); assert.equal(DB_SCHEMA_VERSION, 1);
    const b = lib.boards.create({ projectId: pid, title: "Act one" }); const s = lib.shots.createMany({ projectId: pid, boardId: b.id, list: [{ title: "A" }, { title: "B" }] });
    const s1 = lib.shots.update(s[0].id, { title: "A2" }, 1); assert.deepEqual([s1.title, s1.rev], ["A2", 2]);
    throwsCode(() => lib.shots.update(s[0].id, { title: "old window" }, 1), "stale"); assert.equal(lib.shots.get(s[0].id).title, "A2");
    assert.deepEqual(lib.shots.reorder({ projectId: pid, boardId: b.id, orderedIds: [s[1].id, s[0].id] }).map((x) => x.title), ["B", "A2"]);
    throwsCode(() => lib.shots.reorder({ projectId: pid, boardId: b.id, orderedIds: [s[1].id] }), "stale");
    throwsCode(() => lib.shots.create({ projectId: other, boardId: b.id }), 404); throwsCode(() => lib.boards.list("prj_nobody"), 404);
    lib.boards.remove(b.id); assert.equal(lib.shots.list(pid).length, 0);
    assert.equal(fs.existsSync(path.join(dataDir, MEDIA_STORE_FILE)), storage === "json");
  });
  test("a locked palette cannot drift; files of another project are dropped from a shot", async () => {
    const { lib, pid, other } = open(storage);
    const p = lib.bible.create({ projectId: pid, kind: "palette", entry: { name: "Dusk", colors: [{ hex: "#112233" }, { hex: "red" }] } }); assert.equal(p.colors.length, 1);
    const l = lib.bible.update(p.id, { locked: true }, p.rev); throwsCode(() => lib.bible.update(p.id, { colors: [] }, l.rev), "locked"); throwsCode(() => lib.bible.remove(p.id), "locked");
    lib.bible.update(p.id, { locked: false }, l.rev); assert.equal(lib.bible.remove(p.id), true);
    const mine = await lib.assets.importBytes({ projectId: pid, dataUrl: `data:image/png;base64,${PNG.toString("base64")}`, name: "a.png" });
    const theirs = await lib.assets.importBytes({ projectId: other, dataUrl: `data:image/png;base64,${PNG.toString("base64")}` });
    const b = lib.boards.create({ projectId: pid }); const s = lib.shots.create({ projectId: pid, boardId: b.id, shot: { startFrameId: mine.id, endFrameId: theirs.id, refIds: [mine.id, theirs.id] } });
    assert.deepEqual([s.startFrameId, s.endFrameId, s.refIds], [mine.id, null, [mine.id]]); throwsCode(() => lib.assets.outboundImage(theirs.id, pid), 404);
    throwsCode(() => lib.assets.remove(mine.id), "in_use"); const pic = () => lib.assets.importBytes({ projectId: pid, dataUrl: `data:image/png;base64,${PNG.toString("base64")}` });
    for (const [what, use] of [["an older take", (id, x) => ({ takeIds: [id, x], selectedTakeId: x })], ["the end frame", (id) => ({ endFrameId: id })], ["a motion guide", (id) => ({ sketch: { strokes: [], comments: [], frameId: null, guideId: id } })], ["a reference", (id) => ({ refIds: [id] })]]) { const a = await pic(); const other_ = await pic(); const sh = lib.shots.create({ projectId: pid, boardId: b.id }); lib.shots.update(sh.id, use(a.id, other_.id)); throwsCode(() => lib.assets.remove(a.id), "in_use"); assert.ok(lib.assets.path(a.id), what); lib.shots.remove(sh.id); assert.ok(lib.assets.remove(a.id), what); }
    const face = await pic(); const who = lib.bible.create({ projectId: pid, kind: "character", entry: { name: "Mara", refIds: [face.id] } }); throwsCode(() => lib.assets.remove(face.id), "in_use"); lib.bible.remove(who.id); assert.ok(lib.assets.remove(face.id));
    assert.ok(!("path" in mine) && !JSON.stringify(lib.assets.list(pid)).includes(root.slice(3)), "no path ever leaves");
  });
});

test("JSON rows move into SQLite once, and nothing is lost", () => {
  const { dataDir, store, pid, lib } = open("sqlite"); const at = Date.now();
  fs.writeFileSync(path.join(dataDir, MEDIA_STORE_FILE), JSON.stringify({ version: 1, media_boards: [{ id: "mbd_old", projectId: pid, parentId: null, kind: null, sort: 0, rev: 3, title: "Kept", createdAt: at, updatedAt: at }] }));
  assert.deepEqual(lib.boards.list(pid).map((b) => [b.title, b.rev]), [["Kept", 3]]); assert.ok(!fs.existsSync(path.join(dataDir, MEDIA_STORE_FILE))); assert.ok(fs.readdirSync(dataDir).some((f) => /^media_store\.json\.imported-\d+\.bak$/.test(f)));
  assert.equal(createMediaStore({ store, dataDir }).boards.list(pid).length, 1);
  for (const t of MEDIA_TABLES) assert.ok(store.db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(t), t);
});

describe("files", () => {
  test("a clip far above the JSON limit is copied by path, streamed and hashed; the original stays", async () => {
    const { lib, pid, dataDir } = open("json"); const src = path.join(tmp("pick"), "big clip.mp4"); const size = 48 * 1024 * 1024;
    fs.writeFileSync(src, MP4); fs.truncateSync(src, size);
    const a = await lib.assets.importPickedFile({ projectId: pid, path: src }); assert.deepEqual([a.bytes, a.type, a.group, a.name], [size, "video", "render", "big clip.mp4"]);
    assert.equal(path.dirname(lib.assets.path(a.id)), path.join(dataDir, "media-library", pid, "renders")); assert.ok(fs.existsSync(src)); assert.ok(!fs.existsSync(path.join(dataDir, "attachments"))); assert.deepEqual(fs.readdirSync(lib.stagingDir), []);
  });
  test("wrong types, network paths and a full drive are refused before anything is copied", async () => {
    const { lib, pid, dataDir, store } = open("json"); const d = tmp("pick"); const exe = path.join(d, "movie.mp4"); fs.writeFileSync(exe, Buffer.from("MZ\x90\0not a movie", "latin1"));
    const code = async (p) => { try { await p; return "ok"; } catch (e) { return e.status; } };
    assert.equal(await code(lib.assets.importPickedFile({ projectId: pid, path: exe })), 415); assert.equal(await code(lib.assets.importPickedFile({ projectId: pid, path: "\\\\server\\share\\a.mp4" })), 400);
    assert.equal(await code(lib.assets.importPickedFile({ projectId: pid, path: "movie.mp4" })), 400); assert.equal(await code(lib.assets.importPickedFile({ projectId: pid, path: d })), 400); assert.equal(await code(lib.assets.importPickedFile({ projectId: pid, path: path.join(d, "none.mp4") })), 404);
    fs.writeFileSync(exe, MP4); const full = createMediaStore({ store, dataDir, statfs: async () => ({ bavail: 10, bsize: 4096 }) }); assert.equal(await code(full.assets.importPickedFile({ projectId: pid, path: exe })), 507);
    assert.equal(lib.assets.list(pid).length, 0);
  });
  test("a library folder that is a link to another place is never read, written or emptied", async () => {
    const { lib, pid, dataDir } = open("json"); const url = `data:image/png;base64,${PNG.toString("base64")}`; const a = await lib.assets.importBytes({ projectId: pid, dataUrl: url }); const file = lib.assets.path(a.id); const refs = path.dirname(file); const away = path.join(tmp("away"), "refs"); fs.renameSync(refs, away); fs.symlinkSync(away, refs, "junction");
    throwsCode(() => lib.assets.path(a.id), "linked_folder"); throwsCode(() => lib.assets.remove(a.id), "linked_folder"); const before = fs.readdirSync(away); await assert.rejects(lib.assets.importBytes({ projectId: pid, dataUrl: url })); assert.deepEqual(fs.readdirSync(away), before);
    const b = await createEncryptedBackup({ dataDir, password: "correct horse battery", includeVault: false, outPath: path.join(tmp("bak"), "l.hmdbackup") }); assert.deepEqual([b.includedMediaFiles, b.skippedMediaFiles], [0, [{ name: `${pid}/refs`, reason: "link" }]]);
  });
  test("a file whose row cannot be saved is not left behind", async () => { const { lib, pid, store, dataDir } = open("json"); await lib.assets.importBytes({ projectId: pid, dataUrl: `data:image/png;base64,${PNG.toString("base64")}` }); const refs = path.join(dataDir, "media-library", pid, "refs"); const before = fs.readdirSync(refs); const f = path.join(dataDir, MEDIA_STORE_FILE); const row = fs.readFileSync(f); fs.rmSync(f); fs.mkdirSync(f); void store; await assert.rejects(lib.assets.importBytes({ projectId: pid, dataUrl: `data:image/png;base64,${PNG.toString("base64")}` })); assert.deepEqual(fs.readdirSync(refs), before); fs.rmdirSync(f); fs.writeFileSync(f, row); });
  test("temp files go after 24 hours, and only from the temp folder", () => {
    const { lib, dataDir } = open("json"); const old = path.join(lib.stagingDir, "tmp_old.part"); const fresh = lib.stagingPath("part"); fs.writeFileSync(fresh, "x"); fs.writeFileSync(old, "x"); fs.writeFileSync(path.join(lib.stagingDir, "mine.txt"), "x");
    const t = (Date.now() - STAGING_TTL_MS - 5000) / 1000; fs.utimesSync(old, t, t); fs.utimesSync(path.join(lib.stagingDir, "mine.txt"), t, t);
    assert.equal(lib.pruneStaging(), 1); assert.deepEqual([fs.existsSync(old), fs.existsSync(fresh), fs.existsSync(path.join(dataDir, "media-staging", "mine.txt"))], [false, true, true]);
  });
  test("camera data and comments never leave with a picture", () => {
    const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, "latin1"); data.copy(b, 8); return b; };
    const png = Buffer.concat([PNG.subarray(0, 33), chunk("tEXt", Buffer.from("Comment\0SECRET-PLACE")), chunk("eXIf", Buffer.from("SECRET-GPS")), PNG.subarray(33)]); const outP = stripImageMetadata(png); assert.deepEqual(outP, PNG);
    const seg = (m, s) => { const d = Buffer.from(s, "latin1"); const h = Buffer.from([0xff, m, 0, 0]); h.writeUInt16BE(d.length + 2, 2); return Buffer.concat([h, d]); };
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, "JFIF\0"), seg(0xe1, "Exif\0\0SECRET-GPS"), seg(0xfe, "SECRET"), seg(0xe2, "ICC_PROFILE\0"), Buffer.from([0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9])]); const outJ = stripImageMetadata(jpg).toString("latin1");
    assert.ok(!outJ.includes("SECRET") && outJ.includes("ICC_PROFILE") && outJ.includes("JFIF")); assert.throws(() => stripImageMetadata(jpg.subarray(0, 20))); assert.equal(sniffMedia(Buffer.from("<svg>")), null);
  });
});

describe("backup", () => {
  test("references travel, renders stay and are counted, missing and oversized files are named", async () => {
    const { lib, pid, dataDir } = open("json"); const url = `data:image/png;base64,${PNG.toString("base64")}`;
    const ref = await lib.assets.importBytes({ projectId: pid, dataUrl: url }); const clip = path.join(tmp("pick"), "c.mp4"); fs.writeFileSync(clip, MP4); const render = await lib.assets.importPickedFile({ projectId: pid, path: clip });
    const password = "correct horse battery"; const out = tmp("bak"); const mk = (o) => createEncryptedBackup({ dataDir, password, includeVault: false, outPath: path.join(out, `b${++seq}.hmdbackup`), ...o });
    const r = await mk({}); assert.deepEqual([r.includedMediaFiles, r.includedMediaBytes, r.excludedRenders.count, r.excludedRenders.bytes, r.excludedRenders.folder], [1, PNG.length, 1, MP4.length, path.join(dataDir, "media-library")]);
    const small = await mk({ maxMediaBytes: 10 }); assert.deepEqual([small.includedMediaFiles, small.skippedMediaFiles.map((x) => x.reason)], [0, ["exceeds_backup_cap"]]);
    const target = tmp("restored"); const back = await restoreEncryptedBackup({ filePath: r.outPath, password, dataDir: target, targetStorage: "json" }); assert.equal(back.restoredMediaFiles, 1);
    const s2 = new StateStore({ dataDir: target, storage: "json", swarmStatePath: path.join(target, "swarm.json") }); closers.push(() => s2.close?.()); const lib2 = createMediaStore({ store: s2, dataDir: target }); const list = Object.fromEntries(lib2.assets.list(pid).map((a) => [a.id, a.missing]));
    assert.deepEqual(list, { [ref.id]: false, [render.id]: true }); throwsCode(() => lib2.assets.path(render.id), "missing_file"); assert.equal(lib2.assets.summary(pid).missing, 1); assert.deepEqual(fs.readFileSync(lib2.assets.path(ref.id)), PNG);
  });
  test("a restore names what it leaves out: a damaged picture, and a folder that is a link", async () => {
    const { lib, pid, dataDir } = open("json"); const url = `data:image/png;base64,${PNG.toString("base64")}`; await lib.assets.importBytes({ projectId: pid, dataUrl: url }); const refs = path.join(dataDir, "media-library", pid, "refs"); fs.writeFileSync(path.join(refs, "odd name.png"), PNG);
    const password = "correct horse battery"; const r = await createEncryptedBackup({ dataDir, password, includeVault: false, outPath: path.join(tmp("bak"), "x.hmdbackup") }); assert.deepEqual(r.skippedMediaFiles, [{ name: `${pid}/refs/odd name.png`, reason: "unsafe_name" }]);
    const target = tmp("staged"); const staged = await stageEncryptedRestore({ filePath: r.outPath, password, dataDir: target }); assert.deepEqual(staged.skippedMediaFiles.map((x) => x.reason), ["unsafe_name"], "said before the restart");
    const linked = tmp("linked"); const away = tmp("away"); fs.mkdirSync(path.join(linked, "media-library", pid), { recursive: true }); fs.symlinkSync(away, path.join(linked, "media-library", pid, "refs"), "junction"); const back = await restoreEncryptedBackup({ filePath: r.outPath, password, dataDir: linked, targetStorage: "json" }); assert.equal(back.restoredMediaFiles, 0); assert.ok(back.extraErrors.some((e) => /link to another place/.test(e.error))); assert.deepEqual(fs.readdirSync(away), []);
    const page = exportResultHtml(r); assert.match(page, /odd name\.png \(unusual name\)/);
  });
  test("a prepared backup can never write outside the refs folder; the two pinned lists are untouched", () => {
    for (const bad of ["../x/refs/a.png", "p/renders/a.mp4", "p/refs/../a.png", "p/refs/a", "/p/refs/a.png", "C:/p/refs/a.png", "p/refs/con.png/x"]) assert.equal(safeMediaRelPath(bad), null, bad);
    assert.equal(safeMediaRelPath("prj_1/refs/mas_1.png"), "prj_1/refs/mas_1.png"); assert.ok(BACKUP_MEDIA_RENDERS.includes("media-library/*/renders"));
    assert.ok(![...BACKUP_DISPOSABLE, ...BACKUP_DISPOSABLE_STUDIO].some((x) => x.startsWith("media")), "finished renders are not disposable");
  });
});

describe("routes", () => {
  const raw = (port, method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => { const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (res) => { const c = []; res.on("data", (x) => c.push(x)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); }); r.on("error", reject); r.end(body ? JSON.stringify(body) : undefined); });
  test("window token only, ranges work, deletes ask, bees and address tokens cannot change anything", async () => {
    const token = "t".repeat(43); const demo = await startDemo({ serverOptions: { accessToken: token } }); closers.push(() => demo.close()); const port = Number(new URL(demo.url).port); const H = { "x-hivemind-token": token };
    const pid = demo.app.store.state.projects[0].id; const call = async (m, p, body, headers = H) => { const r = await raw(port, m, `/api/v2/media/${p}`, { body, headers }); return { ...r, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() }; };
    const o = await call("GET", `overview?projectId=${pid}`); assert.equal(o.status, 200, String(o.body)); assert.deepEqual(o.json.boards, []);
    const clip = path.join(tmp("pick"), "c.mp4"); fs.writeFileSync(clip, MP4); const a = await call("POST", "assets/import", { projectId: pid, path: clip }); assert.equal(a.status, 200, String(a.body)); const id = a.json.asset.id;
    const part = await raw(port, "GET", `/api/v2/media/assets/${id}/file?token=${token}`, { headers: { range: "bytes=4-7" } }); assert.deepEqual([part.status, part.body.toString(), part.headers["x-content-type-options"]], [206, "ftyp", "nosniff"]);
    assert.equal((await call("POST", `boards?token=${token}`, { projectId: pid }, {})).status, 403, "a token in the address can only read"); assert.equal((await call("POST", "boards", { projectId: pid }, {})).status, 401);
    for (const h of ["x-hivemind-local-image-token", "x-hivemind-browser-token"]) for (const m of ["GET", "POST"]) assert.equal((await call(m, `overview?projectId=${pid}`, m === "POST" ? {} : undefined, { ...H, [h]: "x".repeat(43) })).status, 401, h);
    assert.equal((await raw(port, "GET", "/remote/api/v2/media/overview", { headers: H })).status, 404);
    assert.equal((await call("DELETE", `assets/${id}`)).status, 400); assert.equal((await call("DELETE", `assets/${id}?confirm=true`)).status, 200); assert.equal((await call("GET", `assets/${id}/file`)).status, 404);
    assert.equal((await call("GET", "assets/..%2f..%2fstate.json/file")).status, 404); assert.equal((await call("POST", "nope", {})).status, 404);
    const c = await call("GET", "connections"); assert.equal(c.status, 200, String(c.body)); assert.ok(!/access_?token|refresh/i.test(String(c.body))); assert.deepEqual([c.json.higgsfield.connected, c.json.higgsfield.enabled, c.json.higgsfield.desktopOnly], [false, true, false]);
    const heard = []; const stream = http.get({ host: "127.0.0.1", port, path: `/api/events?token=${token}` }, (res) => res.on("data", (d) => heard.push(String(d)))); stream.on("error", () => {}); closers.push(() => stream.destroy()); const board = (await call("POST", "boards", { projectId: pid })).json.board; for (let i = 0; i < 100 && !heard.join("").includes("media_update"); i++) await new Promise((r) => setTimeout(r, 20)); heard.length = 0; assert.equal((await call("DELETE", `boards/${board.id}?confirm=true`)).status, 200); for (let i = 0; i < 100 && !heard.join("").includes("media_update"); i++) await new Promise((r) => setTimeout(r, 20)); assert.match(heard.join(""), /media_update/, "a delete tells the other windows");
  });
  test("without the desktop sign-on nothing can sign in or spend, whoever built the routes", async () => {
    const asked = []; const media = { higgsfieldEnabled: true, signIn: () => asked.push("sign-in"), submit: () => asked.push("submit"), offer: () => asked.push("offer") }; const req = (p) => ({ method: "POST", headers: { "x-hivemind-token": "t" }, url: p });
    for (const o of [{}, { authOn: undefined }, { authOn: false }, { authOn: null }, { authOn: 1 }]) { const h = createMediaRoutes({ media: () => media, readBody: async () => ({}), send() {}, sendFileStream() {}, ...o }); for (const p of ["sign-in", "refresh", "offer", "submit", "sign-out"]) await assert.rejects(h(req(p), { on() {} }, new URL(`http://x/api/v2/media/higgsfield/${p}`)), (e) => e.status === 403 && e.code === "desktop_auth" && /Hivemind Desktop app/.test(e.message), JSON.stringify(o)); }
    const off = createMediaRoutes({ media: () => ({ ...media, higgsfieldEnabled: false }), readBody: async () => ({}), send() {}, sendFileStream() {}, authOn: true }); await assert.rejects(off(req("offer"), { on() {} }, new URL("http://x/api/v2/media/higgsfield/offer")), (e) => e.status === 403 && e.code === "switched_off"); assert.deepEqual(asked, []);
  });
});
