# Hivemind Desktop v2.0 — Phase 1 Architecture Spec

Status: Pass 1A (storage engine + migration) implemented behind an opt-in flag. Pass 1B (backup / folder sync) and
Pass 1C (OS adapter seams) are specified here as contracts only.

Code: `server/db_store.mjs` (engine), `server/db_worker.mjs` (worker thread), `server/db_migrate.mjs` (migration),
`server/state_store.mjs` (`storage: "json" | "sqlite"`). Guard tests: `tests/v200_phase1_sqlite.test.mjs`.

Runtime: Node's built-in `node:sqlite` (`DatabaseSync`, `backup()`), `node:worker_threads`, `node:crypto`. Zero
third-party runtime dependencies.

---

## 1. SQLite schema (v1) — `hivemind.db`

| Table | Purpose | Key / indexes |
|---|---|---|
| `meta` | `schema_version`, `device_id` (`dev_<12 hex>`, random, created once), `revision` (bumped on every full write), `created_at`, `updated_at` | `key` PK |
| `kv` | Every top-level state key that is not table-backed: `settings`, `order`, `priorities`, `protocol`, `protocolUpdatedAt`, `quotaPaused`, `activeProjectId`, `setupPreset`, flags, and **any unknown top-level field**, stored verbatim as JSON. Also keeps the original top-level key order (`seq`) and marks table-backed keys (`in_table = 1`). | `key` PK |
| `projects` | One row per `projects[i]`: `seq`, `id`, full JSON `payload` | `seq` PK, `id` index |
| `threads` | One row per `threads[i]`: `seq`, `id`, `project_id`, `updated_at`, `payload` | `seq` PK, `id`, `updated_at` indexes |
| `message_lists` | One row per key of `messages` (keeps key order and empty lists) | `thread_id` PK |
| `messages` | One row per `messages[threadId][i]`: `thread_id`, `seq`, `id`, `role`, `at`, `text`, full JSON `payload` | `UNIQUE (thread_id, seq)`, `id` index |
| `messages_fts` | FTS5 external-content index over `messages.text` (`unicode61 remove_diacritics 2`), kept in sync by insert / update / delete triggers. Created only when the SQLite build has FTS5. | rowid = `messages.rowid` |
| `workers` | One row per `workers[i]`: `seq`, `id`, `thread_id`, `status`, `updated_at`, `payload` | `seq` PK, `id`, `updated_at` indexes |
| `usage_events` | `id, at, project_id, thread_id, worker_id, provider, model, account_id, task_type, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_ms` | `id` PK, `at`, `(project_id, at)` indexes |
| `sync_revisions` | `device_id, revision, sha256, applied_at, filename` — snapshots already applied from the sync folder | `(device_id, revision)` PK |

Lossless rule: every record keeps its **complete JSON payload**; the extracted columns are indexes only. A top-level
value whose shape does not fit its table (e.g. a hand-damaged `projects: "x"`) is stored verbatim in `kv` instead, so
even corrupt shapes round-trip exactly.

Writes: `writeFullState` runs in one `BEGIN IMMEDIATE … COMMIT` (rollback on error). Messages are upserted by
`(thread_id, seq)` with `WHERE payload IS NOT excluded.payload`, so unchanged rows are not rewritten or re-indexed;
shortened lists and removed threads are trimmed.

Versioning: opening a file whose `schema_version` is newer than the build throws (no silent downgrade within v2.x).

## 2. Migration and downgrade safety

`migrateStateJsonToSqlite(dataDir)`:

1. `hivemind.db` + `v2_migrated.marker` exist → `PRAGMA quick_check` → `already_migrated`.
2. `hivemind.db` exists, marker missing (crash right after the rename) → `quick_check`, copy `state.json` to
   `state.json.pre-v2-backup.bak` if missing, write the marker → `already_migrated`.
3. No `state.json` → create a fresh `hivemind.db` and the marker → `fresh`.
4. Otherwise:
   1. Parse `state.json`. Corrupt JSON or a non-object throws; nothing is written.
   2. Delete leftover `hivemind.db.tmp` / `-wal` / `-shm` / `-journal`.
   3. Write into `hivemind.db.tmp`, read it back, `quick_check`, `wal_checkpoint(TRUNCATE)` (single file), close.
   4. Compare `canonicalJson(original)` with `canonicalJson(roundTrip)` (sorted keys, array order kept) plus their
      SHA-256. Any difference deletes the temp DB and throws; `state.json` and the marker are untouched.
   5. Copy `state.json` → `state.json.pre-v2-backup.bak` (never overwritten; `state.json` is never deleted).
   6. Atomic rename `hivemind.db.tmp` → `hivemind.db` (retry on `EBUSY` / `EPERM` / `EACCES`).
   7. Atomically write `v2_migrated.marker` (`2.0.0\n`) → `migrated` with the SHA-256.

Every step is idempotent, so a crash at any point is resumed by the next start.

Downgrade guard: v1.3.35+ refuses to start when `v2_migrated.marker` exists (it would otherwise load the stale
`state.json` and drop post-migration chats). `StateStore` keeps `storage: "json"` as the default during v1.3.x; the
`"sqlite"` mode (option or `HIVEMIND_STORAGE=sqlite`) migrates on startup, loads with `readFullState`, saves with
`writeFullState` (failed saves stay dirty and are retried, same contract as JSON), records usage events from
`addMessage`, and `close()` checkpoints and closes the DB. The default flips to `"sqlite"` at `v2.0.0-beta.1`.

## 3. Threading and performance

- Pragmas: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`.
- `node:sqlite` is synchronous. Small transactional writes stay on the main thread (same cost profile as today's
  atomic JSON write, without the full-file rewrite). Heavy reads — FTS5 search, usage summaries, online backup,
  checkpoints — go through `createDbWorkerClient(dbPath)` → `server/db_worker.mjs` (`ping`, `search`, `backup`,
  `usageSummary`, `checkpoint`, `close`), so the HTTP / SSE streaming loop never blocks on them.
- The worker is spawned lazily, `unref`'d while idle, and `close()` closes its connections and terminates it.
- Checkpoint policy: SQLite auto-checkpoint during use, `PASSIVE` on `StateStore.close()`, `TRUNCATE` before a
  database file is renamed or exported.
- Search: user text is reduced to word tokens, each emitted as a quoted prefix term (`"word"*`, implicit AND), so FTS
  operators (`*`, `NEAR`, `"`, `:`, `NOT`/`OR`/`AND`, parentheses) are matched as plain text and can never cause a
  syntax error. Without FTS5 the fallback is a parameterized, escaped `LIKE`.

## 4. Backup and folder sync contract (Pass 1B)

- One subsystem. Source data always comes from SQLite's online backup API (`node:sqlite` `backup()`), never a raw copy
  of a live WAL database.
- `.hmdbackup` layout: magic `HMDBK1`, then a length-prefixed canonical-JSON header
  (`{ format: 1, kdf: "scrypt", N: 16384, r: 8, p: 1, salt, iv, deviceId, revision, createdAt, includesVault: true | false }`),
  then the ciphertext and 16-byte GCM tag.
- Key derivation: `scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 })` with a 32-byte random salt per file.
- Cipher: AES-256-GCM, 12-byte random IV per file, AAD = the canonical JSON header bytes (header tampering fails
  decryption).
- Vault: OS-bound secrets (DPAPI / keychain) are decrypted and re-wrapped under the backup key so they restore on
  another machine; an **"exclude vault"** option omits them entirely.
- Folder sync (OneDrive / Google Drive / Dropbox folder chosen by the user): publishes immutable snapshots named
  `hmd-sync-<deviceId>-r<rev>-<ts>.hmdbackup`; a file is never rewritten after publishing. The live `hivemind.db`
  (and its WAL) is never placed inside a synced folder.
- Applied snapshots are recorded in `sync_revisions` (`device_id`, `revision`, `sha256`, `applied_at`, `filename`).
- Conflict rule: a remote snapshot is a fast-forward only if it was based on the latest revision this device has
  applied from that device and the local DB has no unpublished writes since; otherwise it is a conflict and the user
  chooses keep-local / take-remote / keep-both (the losing side is kept as a separate restorable backup — nothing is
  ever silently overwritten). Retention keeps the newest N snapshots per device.

## 5. OS adapter seams (Pass 1C)

`server/platform.mjs` exposes one interface with Windows / macOS / Linux implementations:

- `vault`: `protect(bytes)` / `unprotect(bytes)` (DPAPI on Windows, Keychain on macOS, libsecret on Linux) plus an
  explicit "unavailable" result instead of storing plaintext.
- `pickFile` / `pickFolder`: native dialogs through the Tauri shell, never a browser-side path guess.
- `spawnHidden(cmd, args, opts)`: no console window on Windows, process-group kill on POSIX, one tree-kill helper.
- `paths`: data-dir resolution, case-folding rules, `realpath` + symlink / junction guards, UNC and reserved-name
  rejection on Windows, POSIX permission checks.

3-OS GitHub Actions CI (compile + targeted tests on Windows, macOS, Linux) starts in Phase 1.

## 6. Quick feasibility notes

**Ad-block (pre-Phase-2 spike)**
- WebView2 cannot use a global `*` `WebResourceRequested` filter (banned by the GPU guard); candidates are narrowly
  scoped per-resource-type filters on the browser tab only, or a local filtering proxy / CDP `Fetch` interception.
- WKWebView (macOS) and WebKitGTK (Linux) use compiled content rule lists — a separate engine and list format each.
- The spike must prove zero GPU-guard regressions and acceptable page-load cost on all three engines before Phase 2.

**Extra CLIs (spike before Phase 3)**
- OpenCode: confirm a headless / non-interactive mode, parseable (preferably JSON) output, an honest quota readout,
  and a measured stdin prompt byte cap.
- Cursor CLI: same four checks; confirm auth works without an interactive editor session.
- Grok Build: same four checks; confirm output is stable enough to parse and limits are reported truthfully.

**3D head molds (Phase 5, sourcing starts now)**
- Phase 5 needs two redistribution-licensed 3D head molds: one human head and one freaky Queen Bee head.
- They are invisible volumes filled with the uniform cantitruncated cubic honeycomb (truncated cuboctahedra,
  truncated octahedra, cubes) at strictly uniform scale.
- "Royalty-free" is not enough: the licence must allow redistribution inside the app; blink / jaw morph targets are
  a plus.
