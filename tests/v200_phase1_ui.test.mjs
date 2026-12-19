// v2.0.0 Phase 1 (Pass 1D): Options › General › Backup & Sync panel — markup, API wiring, escaping, privacy.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { backupSyncCardHtml, wireBackupSyncCard, syncStatusHtml } from "../web/backup_sync_panel.js";
import { esc } from "../web/api.js";
import { OPTIONS_TREE, SETTINGS_SECTIONS, findOptionsLeaf } from "../web/settings_modal.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const HOSTILE = "<img src=x onerror=alert(1)>";

/** Minimal DOM stand-in: one element per `[data-bs-*]` attribute present in the rendered card markup. */
function fakeContainer(html = backupSyncCardHtml()) {
  const els = new Map();
  const attrs = new Set([...html.matchAll(/\s(data-bs-[a-z-]+)/g)].map((m) => m[1]));
  for (const a of attrs) {
    const checked = new RegExp(`${a}[^>]*\\schecked`).test(html);
    els.set(`[${a}]`, { value: "", checked, hidden: new RegExp(`${a}[^>]*\\shidden`).test(html), innerHTML: "", onclick: null, focus() {} });
  }
  return { innerHTML: html, els, querySelector: (sel) => els.get(sel) || null };
}

function fakeApi(responses) {
  const calls = [];
  const fn = async (p, body) => {
    calls.push({ path: p, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
    const r = responses[p];
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(body) : r;
  };
  fn.calls = calls;
  return fn;
}

const flush = () => new Promise((r) => setImmediate(r));

describe("v2.0.0 Phase 1 Backup & Sync Options panel", () => {
  test("backupSyncCardHtml renders export, restore, inspect, sync folder, vault checkboxes and password inputs", () => {
    const h = backupSyncCardHtml();
    for (const a of ["data-bs-export-path", "data-bs-export", "data-bs-restore-path", "data-bs-inspect", "data-bs-restore", "data-bs-restore-confirm", "data-bs-sync-dir", "data-bs-publish", "data-bs-check", "data-bs-browse", "data-bs-sync-status"]) {
      assert.ok(h.includes(a), `${a} present`);
    }
    assert.match(h, /type="password" data-bs-export-pw/);
    assert.match(h, /type="password" data-bs-restore-pw/);
    assert.match(h, /type="password" data-bs-sync-pw/);
    assert.match(h, /type="checkbox" data-bs-export-vault checked>/, "backup vault included by default");
    assert.match(h, /type="checkbox" data-bs-sync-vault>/, "sync vault excluded by default");
    assert.ok(h.includes("Include encrypted password vault") && h.includes("Include password vault"));
    assert.ok(h.includes("Encrypted Backup (.hmdbackup)") && h.includes("Folder Sync (Snapshots)"));
    assert.ok(h.includes("your live database never sits inside the synced folder"));
    assert.ok(h.includes('class="opt-card opt-card-pad"') && h.includes('class="set-sec"'), "Style 2 grouped card grammar");
    assert.doesNotMatch(h, /onsubmit=|onclick=|onerror=/, "no inline handlers (CSP-safe)");
  });

  test("Export posts the right payload and clears the password input afterward", async () => {
    const c = fakeContainer();
    const api = fakeApi({ "/api/backup/export": { ok: true, outPath: "out.hmdbackup", bytes: 2048, sha256: "ab".repeat(32), header: {} } });
    const toasts = [];
    wireBackupSyncCard(c, { api, toast: (t, o) => toasts.push([t, o]), esc });
    c.els.get("[data-bs-export-path]").value = "  out.hmdbackup ";
    c.els.get("[data-bs-export-pw]").value = "hunter22";
    await c.els.get("[data-bs-export]").onclick();
    assert.deepEqual(api.calls, [{ path: "/api/backup/export", body: { outPath: "out.hmdbackup", password: "hunter22", includeVault: true } }]);
    assert.equal(c.els.get("[data-bs-export-pw]").value, "", "password cleared after export");
    const msg = c.els.get("[data-bs-export-msg]");
    assert.equal(msg.hidden, false);
    assert.ok(!msg.innerHTML.includes("hunter22") && !toasts.some(([t]) => t.includes("hunter22")), "password never echoed");

    // Short password is rejected client-side without a request.
    c.els.get("[data-bs-export-pw]").value = "abc";
    await c.els.get("[data-bs-export]").onclick();
    assert.equal(api.calls.length, 1);
  });

  test("Restore requires an inline confirmation, then clears the password and asks for a restart", async () => {
    const c = fakeContainer();
    const api = fakeApi({ "/api/backup/restore": { ok: true, sourceType: "hmdbackup", restoredVaultCount: 3, header: {} } });
    wireBackupSyncCard(c, { api, toast: () => {}, esc });
    c.els.get("[data-bs-restore-path]").value = "in.hmdbackup";
    c.els.get("[data-bs-restore-pw]").value = "pw1234";
    c.els.get("[data-bs-restore]").onclick();
    assert.equal(api.calls.length, 0, "no restore before confirmation");
    assert.equal(c.els.get("[data-bs-restore-confirm]").hidden, false);
    await c.els.get("[data-bs-restore-yes]").onclick();
    assert.deepEqual(api.calls, [{ path: "/api/backup/restore", body: { filePath: "in.hmdbackup", password: "pw1234" } }]);
    assert.equal(c.els.get("[data-bs-restore-pw]").value, "");
    assert.match(c.els.get("[data-bs-restore-msg]").innerHTML, /Restart Hivemind Desktop after restoring/);
  });

  test("Inspect escapes hostile header values", async () => {
    const c = fakeContainer();
    const api = fakeApi({ "/api/backup/inspect": { valid: true, bytes: 10, sha256: "x", header: { deviceId: HOSTILE, [HOSTILE]: 1, nested: { a: 1 } } } });
    wireBackupSyncCard(c, { api, toast: () => {}, esc });
    c.els.get("[data-bs-restore-path]").value = "in.hmdbackup";
    await c.els.get("[data-bs-inspect]").onclick();
    const out = c.els.get("[data-bs-inspect-out]").innerHTML;
    assert.ok(out.includes("Valid backup"));
    assert.ok(!out.includes(HOSTILE) && out.includes("&lt;img src=x onerror=alert(1)&gt;"));
  });

  test("Check Sync Folder calls /api/sync/status and escapes hostile filenames and deviceIds", async () => {
    const c = fakeContainer();
    const api = fakeApi({ "/api/sync/status": { status: "remote_ahead", snapshots: [{ filename: HOSTILE, deviceId: HOSTILE, revision: 2 }], latestRemote: null, divergingDevices: [] } });
    wireBackupSyncCard(c, { api, toast: () => {}, esc });
    c.els.get("[data-bs-sync-dir]").value = "SyncFolder";
    await c.els.get("[data-bs-check]").onclick();
    assert.deepEqual(api.calls, [{ path: "/api/sync/status", body: { syncDir: "SyncFolder" } }]);
    const html = c.els.get("[data-bs-sync-status]").innerHTML;
    assert.ok(html.includes("data-bs-remote-ahead") && html.includes("Fill into Restore"));
    assert.ok(!html.includes(HOSTILE), "hostile string never appears unescaped");
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));

    // Fill into Restore copies the chosen snapshot path into the Restore input — it never restores on its own.
    const statusEl = c.els.get("[data-bs-sync-status]");
    statusEl.onclick({ target: { closest: () => ({ getAttribute: () => "0" }) } });
    assert.equal(c.els.get("[data-bs-restore-path]").value, `SyncFolder/${HOSTILE}`);
    assert.equal(api.calls.length, 1, "no restore request issued");
  });

  test("conflict status renders a banner that highlights diverging devices", async () => {
    const c = fakeContainer();
    const api = fakeApi({ "/api/sync/status": { status: "conflict", snapshots: [{ filename: "a.hmdbackup", deviceId: "dev-a", revision: 3 }, { filename: "b.hmdbackup", deviceId: "dev-b", revision: 4, filePath: "SyncFolder/b.hmdbackup" }], divergingDevices: ["dev-a", { deviceId: HOSTILE }] } });
    wireBackupSyncCard(c, { api, toast: () => {}, esc });
    c.els.get("[data-bs-sync-dir]").value = "SyncFolder";
    await c.els.get("[data-bs-check]").onclick();
    const html = c.els.get("[data-bs-sync-status]").innerHTML;
    assert.match(html, /data-bs-conflict role="alert"/);
    assert.ok(html.includes('<span class="bi-conflict">dev-a</span>'));
    assert.ok(html.includes("diverging"));
    assert.ok(!html.includes(HOSTILE));
    assert.equal((html.match(/data-bs-fill="/g) || []).length, 2, "every snapshot gets its own Fill into Restore button");
    c.els.get("[data-bs-sync-status]").onclick({ target: { closest: () => ({ getAttribute: () => "1" }) } });
    assert.equal(c.els.get("[data-bs-restore-path]").value, "SyncFolder/b.hmdbackup");
    assert.doesNotMatch(syncStatusHtml({ status: "up_to_date", snapshots: [] }), /data-bs-conflict/);
  });

  test("Publish posts syncDir/password/includeVault (vault off by default) and clears the password", async () => {
    const c = fakeContainer();
    const api = fakeApi({ "/api/sync/publish": { ok: true, filename: "hmd-sync-dev-r1-0.hmdbackup", deviceId: "dev", revision: 1, sha256: "x", pruned: 0 } });
    let picked = 0;
    wireBackupSyncCard(c, { api, toast: () => {}, esc, pickFolder: async () => { picked++; return "PickedFolder"; } });
    assert.equal(c.els.get("[data-bs-browse]").hidden, false, "Browse shown when pickFolder is provided");
    await c.els.get("[data-bs-browse]").onclick();
    assert.equal(picked, 1);
    c.els.get("[data-bs-sync-pw]").value = "snap-pass";
    await c.els.get("[data-bs-publish]").onclick();
    assert.deepEqual(api.calls, [{ path: "/api/sync/publish", body: { syncDir: "PickedFolder", password: "snap-pass", includeVault: false } }]);
    assert.equal(c.els.get("[data-bs-sync-pw]").value, "");
  });

  test("password is never persisted to web storage or logged", () => {
    const src = read("web", "backup_sync_panel.js");
    assert.doesNotMatch(src, /localStorage|sessionStorage/);
    assert.doesNotMatch(src, /console\.(log|info|debug|warn|error)/);
    assert.doesNotMatch(src, /backdrop-filter|will-change|overflow-x:\s*(auto|scroll)/);
  });

  test("settings_modal.js imports, mounts and lists Backup & Sync under Options › General", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /import \{ mountBackupSyncPanel \} from "\.\/backup_sync_panel\.js";/);
    assert.match(sm, /section === "backup_sync"\) \{[^\n]*\n\s*mountBackupSyncPanel\(c, \{ api, toast, esc, pickFolder \}\);/);
    const gen = OPTIONS_TREE.find((x) => x.id === "cat_general");
    const ids = gen.children.map((x) => x.id);
    assert.equal(ids.indexOf("backup_sync"), ids.indexOf("browser_import") + 1, "right next to Browser Import & Passwords");
    assert.deepEqual(findOptionsLeaf("backup_sync").path.map((x) => x.label), ["General"]);
    assert.ok(SETTINGS_SECTIONS.some(([id]) => id === "backup_sync"));
    assert.deepEqual([...SETTINGS_SECTIONS.at(-1)], ["appinfo", "About"], "About stays last");
  });
});
