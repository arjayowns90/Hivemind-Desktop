# Hivemind Desktop — Architecture Map

A short map for a developer who opens this repo for the first time. It says **what lives where**, **how the main flows
run** and **which checks protect them**. The binding rules are in [DESIGN_RULES.md](DESIGN_RULES.md); this page only points
at them by rule ID.

## 1. The big picture

Hivemind Desktop is a local app that lets several AI command-line tools work together on your projects. It has three tiers:

```text
┌──────────────────────────────┐  starts, watches, stops   ┌──────────────────────────────┐
│ 1. Desktop shell             │ ────────────────────────► │ 2. Local server              │
│    Rust + Tauri              │                           │    Node.js, no npm packages  │
│    src-tauri/                │                           │    server/                   │
│    windows, tray, updates,   │                           │    chat, routing, Studio,    │
│    built-in Browser pages    │                           │    storage, AI processes     │
└──────────────┬───────────────┘                           └──────────────▲───────────────┘
               │ hosts                                       HTTP (JSON)  │  live events (SSE)
               ▼                                                          ▼
┌─────────────────────────────────────────────────────────────────────────────────────────┐
│ 3. User interface: plain JavaScript modules in one WebView2 page. No framework, no build │
│    web/                                                                                  │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Shell → server:** the shell picks a free port, creates a random access token, starts the server hidden (STU-01) and
  waits until it answers.
- **UI → server:** normal JSON requests under `/api/…` through `web/api.js`. The server listens on this PC only and checks
  the token.
- **Server → UI:** one event stream, `/api/events`. The UI redraws from those events and re-syncs after a reconnect.
- **UI → shell:** a small set of native commands (window buttons, folder picker, Browser tabs).

The server never needs the shell: `npm start` runs it alone, and the tests start it the same way.

## 2. Folder map

| Folder | What is inside |
|---|---|
| `src-tauri/` | Desktop shell in Rust, window configuration and the Windows installer (`nsis/`) |
| `server/` | Local server: one file per topic, built-in Node modules only |
| `web/` | User interface, styles, splash and reveal pages, `games/` for the Arcade |
| `docs/` | This map, the design rules, tutorial, FAQ and older specs (`V2_*.md`) |
| `scripts/` | Checks, test runner, screenshots and the release tool |
| `tests/` | Test suites, and `tests/guards/` for the design-rule guards |
| `models.json` | The shipped model catalog |

### Key files: shell

| File | Job |
|---|---|
| `src-tauri/src/lib.rs` | Boot order, windows, tray, starting and stopping the server |
| `src-tauri/src/native_browser.rs` | Built-in Browser tabs, docked inside the main window (BRW-03) |
| `src-tauri/src/handoff.rs`, `boot_progress.rs` | Update hand-over from old to new version, honest splash progress |

### Key files: server

| File | Job |
|---|---|
| `index.mjs` | HTTP server, event stream, and the place where all services are created and joined |
| `v2_routes.mjs` | Every `/api/v2/…` route (Studio, workflows, plugins, backup and more) |
| `orchestrator.mjs` | One chat turn from start to end: Queen Bee, worker bees, review |
| `router.mjs` | Which AI seat gets a task: Model Controls order, quota, SAVE locks (WRK-13) |
| `runners.mjs`, `subprocess.mjs`, `run_watch.mjs` | Starting AI tools hidden, reading their output, watchdogs (BG-02, WRK-24) |
| `git_worktrees.mjs` | A separate working copy per writing bee, merge and safe removal (WRK-10, WRK-11) |
| `studio.mjs`, `studio_store.mjs`, `studio_services.mjs` | Hive Studio jobs, their storage and their wiring |
| `methods.mjs`, `production_gate.mjs`, `proof_capture.mjs`, `visual_critic.mjs` | Production contract, gate, proof pictures, independent review |
| `state_store.mjs`, `db_store.mjs`, `backup_sync.mjs` | App state, SQLite storage, encrypted backups |
| `design_rules.mjs` | Reads DESIGN_RULES.md and hands matching rules to coding bees (WRK-02) |

### Key files: user interface

| File | Job |
|---|---|
| `app.js` | Start-up, shared state, chat rendering, `modal()`, live events |
| `api.js` | Requests, token, HTML escaping |
| `flex_dock.js` / `flex_tree.js` | Dockable panels: drawing / pure layout model |
| `browser_panel.js`, `airspace.js`, `native_view.js` | Browser panel, and when the native page must step aside for our own UI |
| `studio_hive_view.js`, `studio_setup.js`, `hill_card.js`, `pivot_card.js` | Studio tab, setup dialog, job cards, proof card |
| `reveal_gate.js`, `reveal.js`, `splash.js` | Launch animation and its ready check |

**House style:** most UI modules split into pure functions that return HTML text (easy to test in Node) and one
`create…()` controller that holds state, draws and listens. `studio_setup.js` is a good example to read first.

## 3. Core flow: from a chat message to merged work

```text
Chat message
   │  POST /api/threads/<id>/message
   ▼
Queen Bee (reads only, plans the work)
   │
   ├── normal project ──► worker bees, each writer in its own worktree ──► Queen review ──► answer
   │
   └── Hive Studio on ──► department Leads ──► their workers ──► job branch
                                                                   │
                         you merge or keep ◄── Queen review ◄── proof seal ◄── Wax Seal
```

### Normal chat

1. `app.js` sends the message. `Orchestrator.handleMessage()` owns the turn from here.
2. The **Queen Bee** plans with read-only access and names tasks.
3. `router.mjs` picks a seat for each task. Code decides about quota and order, never a model.
4. **Worker bees** run as hidden processes. Writers get their own worktree; if that fails, the run is refused instead of
   writing into your project (WRK-11).
5. The Queen reviews the results and answers.

A **Direct** chat skips the Queen and talks to one model.

### Hive Studio

Studio is off by default, and an off Studio changes nothing at all (HST-01). When it is on:

1. The Queen hands briefs to **departments**. Each has a Lead with its own memory and its own folders (HST-02, HST-04).
2. The Lead plans tasks, workers do them, the Lead reviews.
3. The workspace decides how files are written:
   - **Isolated:** each worker uses a worktree, collected on one job branch. Your checkout changes only when you merge.
   - **Checkpointed:** for huge projects. One writer at a time in the real folder, with a file snapshot first (HST-07).
4. **Wax Seal:** the project's own checks run. If none could run, the answer is "unverified", never "passed".
5. The Queen reviews the job. Then **you** choose Merge or Keep; nothing merges by itself.

### Wave 0 and the proof gate

A project with a **production contract** must prove its hard parts before work may scale up:

| Step | Where | Rules |
|---|---|---|
| Choose a method for each hard part ("pillar"), you approve it | `method_architect.mjs`, `methods.mjs` | MTH-01, MTH-03 |
| Ask before every automated start: is the gate open? | `production_gate.mjs` → `admit()` | MTH-04 |
| Take a real picture, off-screen, by the server itself | `proof_capture.mjs`, `godot_capture.mjs` | MTH-06, WRK-23 |
| Check that the picture is new, real and from this exact work | `proof_capture.mjs` | MTH-06 |
| Let another AI maker look at it | `visual_critic.mjs` | MTH-07 |
| Compute the verdict in code, without scores | `production_gate.mjs` | MTH-07 |
| You approve the proof, which opens the gate | `pivot_card.js` | MTH-08 |

The two seals answer different questions. The **Wax Seal** says "it builds". The **proof seal** says "the hard part really
works". Merging working code never opens the gate (MTH-08). A project without a contract skips all of this.

## 4. Start-up and reveal

1. The splash appears, the shell starts the server and checks for an update (STU-02).
2. The main window is created hidden and loads the UI from the local server.
3. Windows keeps the window invisible ("cloaked") while the page draws for real.
4. `reveal_gate.js` waits until every first panel has loaded or failed, with a hard deadline (STU-04).
5. The shell takes a picture of the finished window, plays the honeycomb animation with it, then shows the real window. If
   any step fails or reduced motion is on, the window simply appears.

On exit the shell asks the server to save, waits a limited time, and only then ends it (DAT-02).

## 5. Graphics safety: read this before any UI work

The app has one drawing pipeline. Flicker and black screens came from asking Windows to stack a second surface over a live
page. So:

| You want to… | Do this | Rules |
|---|---|---|
| Add a menu, tooltip or popover | Build it as normal page elements | GPU-00, GPU-01, MNU-01 |
| Open a dialog | Use `modal()`; the shared backdrop has one owner at a time | MNU-02, MNU-10 |
| Create a window or web page surface | Give it the same browser arguments as all others | GPU-04, GPU-05 |
| Add a hover effect | Change colors or borders, not layers | GPU-09 |
| Show UI above the Browser page | Let `airspace.js` see it | MNU-02, MNU-07 |

GPU-00 is a checklist to answer **before** writing code. If the answer is "a second surface", stop and redesign.

## 6. Where data lives

Everything is stored on this PC under `%APPDATA%\HivemindDesktop`. The main database is `hivemind.db` (SQLite); proof
pictures, attachments and Browser data have their own files and folders there. A new persistent store must be registered for
backup (DAT-03). A normal save writes only what changed (DAT-06).

## 7. Checks and tests

| Command | What it proves | When |
|---|---|---|
| `node scripts/run_guards.mjs` | Every guarded design rule still holds. Under 2 seconds | After every change |
| `node scripts/check.mjs` | Guards, plus the syntax of every JavaScript file | Before a commit |
| `npm run test:fast` | Guards, static checks and pure unit tests | While working |
| `npm run test:all` | All tiers: fast, integration, then headless browser one by one | Before a release |
| `cargo test` (in `src-tauri/`) | The desktop shell | After Rust changes |

Three things to know:

- **Guards read source text.** A guard may look for one exact line, so a harmless reformat can fail it. Read the message: it
  names the file and the reason. Comments count for some guards too, so name a rule ID instead of quoting forbidden code.
- **Guards are tested as well.** `tests/guards_mutation.test.mjs` breaks the code on purpose and expects each guard to notice.
- **New test files must be registered** in `package.json` (`scripts.test`), or the test runner refuses to start.

Fixing a bug that could return? Add or extend a rule in DESIGN_RULES.md and its check in `tests/guards/` (WRK-04, WRK-05).

## 8. Where do I start?

| Task | Open first |
|---|---|
| Change how a chat turn runs | `server/orchestrator.mjs` → `handleMessage()` |
| Change which model gets a task | `server/router.mjs`, `server/specialties.mjs` |
| Add an API route | `server/v2_routes.mjs` |
| Change how proof pictures work | `server/proof_capture.mjs`, then MTH-06 |
| Change windows, tray or start-up | `src-tauri/src/lib.rs`, then the GPU and STU rules |
| Add a panel | `web/flex_tree.js` (panel list), then `web/app.js` |
