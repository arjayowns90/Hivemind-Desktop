// v1.3.17 regression & security suite:
// - Live Google Profile badge validation & persistence
// - Unified multi-browser import (Chrome, Edge, Opera GX, Firefox) via JSON + built-in node:sqlite
// - Seamless merge (no per-browser buckets) + duplicate conflict labeling
// - Local encrypted password vault (RFC-4180 CSV import, zero plaintext on disk, zero plaintext in listMeta, conflict tagging)
// - NSIS installer BrowserImportPage pure-ASCII & preset schema checks
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBrowserStore, normalizeGoogleProfile } from "../server/browser_store.mjs";
import { detectInstalledBrowsers, importFromBrowsers } from "../server/browser_import.mjs";
import { createPasswordVault, parsePasswordCsv } from "../server/password_vault.mjs";
import { parseInstallerPreset, applyInstallerPreset, StateStore } from "../server/state_store.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBrowserEnv(base) {
  const localAppData = path.join(base, "Local");
  const appData = path.join(base, "Roaming");

  // 1. Chrome (Default profile: Bookmarks JSON + History SQLite)
  const chromeDef = path.join(localAppData, "Google", "Chrome", "User Data", "Default");
  fs.mkdirSync(chromeDef, { recursive: true });
  fs.writeFileSync(path.join(chromeDef, "Bookmarks"), JSON.stringify({
    version: 1,
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Bookmarks bar",
        children: [
          { type: "url", name: "GitHub", url: "https://github.com/", date_added: "13350000000000000" },
          { type: "url", name: "YouTube", url: "https://www.youtube.com/", date_added: "13350000001000000" },
          {
            type: "folder",
            name: "Dev",
            children: [
              { type: "url", name: "Docs", url: "https://developer.mozilla.org/", date_added: "13350000002000000" },
            ],
          },
        ],
      },
    },
  }));
  const chromeHist = new DatabaseSync(path.join(chromeDef, "History"));
  chromeHist.exec("CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)");
  chromeHist.prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)")
    .run("https://github.com/", "GitHub", 12, 13380000000000000);
  chromeHist.prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)")
    .run("https://news.ycombinator.com/", "Hacker News", 5, 13379000000000000);
  chromeHist.close();

  // 2. Edge (exact duplicate GitHub + conflicting title for YouTube + conflicting URL for "Docs" in Dev)
  const edgeDef = path.join(localAppData, "Microsoft", "Edge", "User Data", "Default");
  fs.mkdirSync(edgeDef, { recursive: true });
  fs.writeFileSync(path.join(edgeDef, "Bookmarks"), JSON.stringify({
    version: 1,
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Favorites bar",
        children: [
          { type: "url", name: "GitHub", url: "https://github.com/", date_added: "13350000000000000" },
          { type: "url", name: "YouTube Gaming", url: "https://www.youtube.com/", date_added: "13350000003000000" },
          {
            type: "folder",
            name: "Dev",
            children: [
              { type: "url", name: "Docs", url: "https://nodejs.org/docs/", date_added: "13350000004000000" },
            ],
          },
        ],
      },
    },
  }));

  // 3. Firefox (places.sqlite with bookmarks + history)
  const ffProf = path.join(appData, "Mozilla", "Firefox", "Profiles", "abc123.default-release");
  fs.mkdirSync(ffProf, { recursive: true });
  const ffDb = new DatabaseSync(path.join(ffProf, "places.sqlite"));
  ffDb.exec(`
    CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
    CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, title TEXT, dateAdded INTEGER);
  `);
  ffDb.prepare("INSERT INTO moz_places (id, url, title, visit_count, last_visit_date) VALUES (?, ?, ?, ?, ?)")
    .run(1, "https://www.rust-lang.org/", "Rust Language", 4, 1735000000000000);
  ffDb.prepare("INSERT INTO moz_places (id, url, title, visit_count, last_visit_date) VALUES (?, ?, ?, ?, ?)")
    .run(2, "https://github.com/", "GitHub", 3, 1735100000000000);
  ffDb.prepare("INSERT INTO moz_bookmarks (id, type, fk, parent, title, dateAdded) VALUES (?, ?, ?, ?, ?, ?)")
    .run(10, 2, null, 0, "toolbar", 1735000000000000);
  ffDb.prepare("INSERT INTO moz_bookmarks (id, type, fk, parent, title, dateAdded) VALUES (?, ?, ?, ?, ?, ?)")
    .run(11, 1, 1, 10, "Rust Lang", 1735000000000000);
  ffDb.close();

  return { localAppData, appData };
}

test("v1.3.17 unified browser import detects Chrome, Edge, Firefox and merges seamlessly with conflict tags", () => {
  const base = mkTmp("hmd-v1316-imp-");
  try {
    const { localAppData, appData } = makeFakeBrowserEnv(base);
    const detected = detectInstalledBrowsers({ localAppData, appData });
    const foundIds = detected.filter((b) => b.detected).map((b) => b.id);
    assert.deepEqual(foundIds, ["chrome", "edge", "firefox"]);

    const store = createBrowserStore({ dataDir: path.join(base, "data") });
    const res = importFromBrowsers(store, { localAppData, appData, bookmarks: true, history: true });
    assert.equal(res.ok, true);
    assert.deepEqual(res.browsersImported, ["chrome", "edge", "firefox"]);

    // Seamless unified list: NO "Chrome" or "Edge" folder silos!
    const { bookmarks, folders } = store.getBookmarks();
    assert.deepEqual(folders, ["Dev"]);
    // GitHub exact duplicate skipped; YouTube different title kept + tagged; Docs different URL kept + tagged; Rust added
    assert.equal(res.bookmarksSkipped, 1);
    assert.equal(res.bookmarksConflicts, 2);
    assert.equal(bookmarks.length, 6);

    const ytConflict = bookmarks.find((b) => b.title === "YouTube Gaming");
    assert.equal(ytConflict?.conflict, "Duplicate · different title");
    assert.equal(ytConflict?.conflictSource, "Microsoft Edge");

    const docsConflict = bookmarks.find((b) => b.url === "https://nodejs.org/docs/");
    assert.equal(docsConflict?.conflict, "Duplicate · different URL");
    assert.equal(docsConflict?.conflictSource, "Microsoft Edge");

    // Re-running import is idempotent (0 new bookmarks added, 0 extra duplicates)
    const rerun = importFromBrowsers(store, { localAppData, appData, bookmarks: true, history: true });
    assert.equal(rerun.bookmarksAdded, 0);
    assert.equal(store.getBookmarks().bookmarks.length, 6);

    // History merged across Chrome + Firefox (github.com deduplicated by URL)
    const hist = store.getHistory({ limit: 50 });
    assert.equal(hist.total, 3);
    assert.ok(hist.items.some((h) => h.url === "https://www.rust-lang.org/"));
    assert.ok(hist.items.some((h) => h.url === "https://news.ycombinator.com/"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v1.3.17 local encrypted password vault imports CSV, never stores plaintext on disk, and flags conflicts", async () => {
  const dir = mkTmp("hmd-v1316-vault-");
  try {
    const vault = createPasswordVault({ dataDir: dir, useDpapi: false });
    const chromeCsv = [
      "name,url,username,password,note",
      'CodeHost,https://git.example.com/login,alice@example.com,"Super,Secret""Pass1",work',
      "YouTube,https://www.youtube.com,alice@example.com,YtPass99,",
    ].join("\r\n");

    const parsed = parsePasswordCsv(chromeCsv);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].password, 'Super,Secret"Pass1');

    const r1 = await vault.importCsv(chromeCsv, { sourceLabel: "chrome.csv" });
    assert.equal(r1.added, 2);
    assert.equal(r1.conflicts, 0);

    // Encrypted at rest: plaintext passwords MUST NEVER appear in the vault file on disk
    const rawDisk = fs.readFileSync(vault.vaultPath, "utf8");
    assert.ok(!rawDisk.includes("Super,Secret"), "vault file must never contain plaintext password");
    assert.ok(!rawDisk.includes("YtPass99"), "vault file must never contain plaintext password");

    // Second CSV (Bitwarden format) with 1 exact match + 1 conflicting password for same origin+username
    const bwCsv = [
      "name,login_uri,login_username,login_password,notes",
      "YouTube,https://www.youtube.com/signin,alice@example.com,YtPass99,",
      "CodeHost Alt,https://git.example.com/session,alice@example.com,DifferentPass42,personal",
    ].join("\n");
    const r2 = await vault.importCsv(bwCsv, { sourceLabel: "edge.csv" });
    assert.equal(r2.skipped, 1);
    assert.equal(r2.added, 1);
    assert.equal(r2.conflicts, 1);

    // listMeta MUST NEVER expose plaintext passwords
    const meta = await vault.listMeta();
    assert.equal(meta.total, 3);
    assert.equal(meta.conflicts, 1);
    for (const item of meta.items) {
      assert.equal("password" in item, false, "listMeta must never return plaintext passwords");
    }
    const conflictEntry = meta.items.find((i) => i.conflict);
    assert.equal(conflictEntry?.conflict, "Duplicate — different password");
    assert.equal(conflictEntry?.conflictSource, "edge.csv");

    // Reload from disk in a fresh vault instance & verify reveal + forOrigin
    const vault2 = createPasswordVault({ dataDir: dir, useDpapi: false });
    const gh = await vault2.forOrigin("https://git.example.com/settings/profile");
    assert.equal(gh.origin, "https://git.example.com");
    assert.equal(gh.items.length, 2);
    const rev = await vault2.reveal(conflictEntry.id);
    assert.equal(rev.password, "DifferentPass42");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3.17 Google profile badge validates avatar host and persists cleanly", () => {
  const dir = mkTmp("hmd-v1316-gp-");
  try {
    // Rejects untrusted avatar host
    const bad = normalizeGoogleProfile({ signedIn: true, name: "Test", email: "user@example.com", avatarUrl: "https://evil.example/a.png" });
    assert.equal(bad.avatarUrl, "");
    // Accepts official Google avatar host
    const good = normalizeGoogleProfile({ signedIn: true, name: "Test", email: "user@example.com", avatarUrl: "https://lh3.googleusercontent.com/a/avatar123=s64-c" });
    assert.equal(good.avatarUrl, "https://lh3.googleusercontent.com/a/avatar123=s64-c");

    const store = createBrowserStore({ dataDir: dir });
    store.setGoogleProfile(good);
    const store2 = createBrowserStore({ dataDir: dir });
    assert.equal(store2.getGoogleProfile().signedIn, true);
    assert.equal(store2.getGoogleProfile().email, "user@example.com");
    assert.equal(store2.getGoogleProfile().avatarUrl, good.avatarUrl);

    store2.setGoogleProfile({ signedIn: false });
    assert.equal(store2.getGoogleProfile().signedIn, false);
    assert.equal(store2.getGoogleProfile().avatarUrl, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3.17 installer preset supports browserImport and hooks.nsh stays pure ASCII", () => {
  const nsh = fs.readFileSync(path.join(ROOT, "src-tauri", "nsis", "hooks.nsh"), "utf8");
  assert.equal(/[^\x00-\x7F]/.test(nsh), false, "hooks.nsh must remain pure ASCII for makensis");
  assert.match(nsh, /Page custom BrowserImportPageCreate BrowserImportPageLeave/);
  assert.match(nsh, /"browserImport":\{"browsers":\[\$HmdBrJson\],"bookmarks":\$HmdBrBm,"history":\$HmdBrHist\}/);

  const parsed = parseInstallerPreset({
    selectedClis: ["claude"],
    localModels: false,
    applied: false,
    browserImport: { browsers: ["chrome", "opera_gx", "unknown_x"], bookmarks: true, history: false },
  });
  assert.deepEqual(parsed.browserImport, { browsers: ["chrome", "opera_gx"], bookmarks: true, history: false });

  const dir = mkTmp("hmd-v1316-preset-");
  try {
    const presetPath = path.join(dir, "installer_preset.json");
    fs.writeFileSync(presetPath, JSON.stringify({
      version: 1,
      applied: false,
      upgrade: true,
      selectedClis: ["claude"],
      localModels: false,
      browserImport: { browsers: ["chrome", "edge"], bookmarks: true, history: true },
    }));
    const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json") });
    const res = applyInstallerPreset(store, { presetPath });
    assert.equal(res.status, "applied");
    assert.deepEqual(res.browserImport, { browsers: ["chrome", "edge"], bookmarks: true, history: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
