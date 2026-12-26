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

### Key files: shell (`src-tauri/src/`)

| File | Job |
|---|---|
| `lib.rs` | Boot order, windows, tray, pickers, starting and stopping the server |
| `native_browser.rs` | Built-in Browser pages, docked inside the main window: tabs, downloads, ad blocking, agent steps (BRW-03) |
| `audio_branding.rs` | Our names and icon in the Windows Volume Mixer, driven by events (AUD-01, AUD-07) |
| `handoff.rs`, `boot_progress.rs` | Update hand-over from old to new version, honest splash progress |
| `centered_resize.rs` | Shift + drag: resizing the window around its centre |
| `page_dock_init.js`, `page_state_init.js`, `overlay_menu_init.js`, `fill_pane_init.js` | Small scripts that run inside Browser pages (BRW-12) |

### Key files: server (`server/`)

| Area | Files | Job |
|---|---|---|
| Entry | `index.mjs`, `v2_routes.mjs` | HTTP server, event stream and wiring of all services; every `/api/v2/…` route |
| Chat turn | `orchestrator.mjs`, `wave_planner.mjs`, `chat_protocol.mjs` | One turn from start to end: Queen Bee, worker bees, review |
| App changes from chat | `app_actions.mjs` | The list of settings Queen Bee can look up or suggest, and the cards that wait for your click (ACT-01 to ACT-05) |
| Choosing a model | `router.mjs`, `specialties.mjs`, `telemetry.mjs`, `cli_models.mjs` | Model Controls order, quota, SAVE locks, live model lists (WRK-13, MOD-01) |
| Running AI tools | `runners.mjs`, `subprocess.mjs`, `run_watch.mjs`, `cli_lock.mjs` | Hidden processes, output parsing, watchdogs (BG-02, WRK-24) |
| Files and Git | `git_worktrees.mjs`, `checkpoints.mjs`, `scoped_snapshots.mjs`, `git_ops.mjs` | A working copy per writing bee, undo, snapshots, commit and push (WRK-10, WRK-11) |
| Hive Studio | `studio.mjs`, `studio_store.mjs`, `studio_ownership.mjs`, `council.mjs` | Department jobs, their storage, who owns which file, the plan council |
| Long jobs | `hill_climb.mjs`, `cycle_engine.mjs`, `hill_verify.mjs` | Honey Climb and Ever-Buzz: rules, limits, measuring (HIL-01, PST-01) |
| Proof | `methods.mjs`, `method_architect.mjs`, `production_gate.mjs`, `proof_capture.mjs`, `visual_critic.mjs` | Production contract, gate, proof pictures, independent review |
| Media Studio | `media_routes.mjs`, `media_studio.mjs`, `media_store.mjs`, `media_prompt.mjs`, `media_ffmpeg.mjs`, `comfy_bridge.mjs`, `gpu_lease.mjs` | Storyboards, prompts, reel, ComfyUI on this PC, one owner of the GPU (MED-02, MED-06, MED-07) |
| Paid generations | `media_spend.mjs`, `mcp_oauth.mjs`, `mcp_http_client.mjs`, `provider_higgsfield.mjs`, `paid_mcp.mjs` | Higgsfield sign-in, one click per paid run, no paid tools for bees (MED-01, MED-03 to MED-05) |
| New and older projects | `project_wizard.mjs`, `methods_upgrade.mjs` | Guided Project Creator; adding a contract to an existing project |
| Storage | `state_store.mjs`, `db_store.mjs`, `backup_sync.mjs`, `storage_hygiene.mjs` | App state, SQLite, encrypted backups, clean-up |
| Chats from other tools | `chat_import.mjs`, `live_sync.mjs` | Reading their logs, never writing to them (V2M-07) |
| Skills and plugins | `extensions.mjs`, `cli_plugins.mjs`, `plugins.mjs` | Skills, rules and MCP servers; plugins of the CLIs; our own sandboxed plugins |
| Agent browsing | `agent_browser.mjs`, `browser_approvals.mjs`, `browser_store.mjs` | What a bee may do in the Browser, and the saved browser data |
| Voice | `voice.mjs`, `sherpa_host.mjs`, `edge_tts.mjs`, `voice_models.mjs` | Speech engines, their models and short-lived voice keys |
| Outside this PC | `updater.mjs`, `remote_gateway.mjs`, `peer_collab.mjs` | Update check, paired phone, shared project. The last two are off by default |
| Design rules | `design_rules.mjs` | Reads DESIGN_RULES.md and hands matching rules to coding bees (WRK-02) |

### Key files: user interface (`web/`)

| Area | Files | Job |
|---|---|---|
| Entry | `app.js`, `api.js`, `state_refresh.js` | Start-up, shared state, chat rendering, live events; requests and HTML escaping |
| Layout | `flex_dock.js`, `flex_tree.js`, `auto_hide.js`, `dock_density.js` | Dockable panels: drawing, pure layout model, tucked edges, room for content |
| Chat | `render_utils.js`, `rich_chat.js`, `app_action_card.js`, `composer_memory.js`, `side_preview.js` | Text to HTML, folds and cards, app action cards, unsent drafts, the preview drawer |
| Browser | `browser_panel.js`, `browser_tabs.js`, `airspace.js`, `native_view.js` | The panel, the pure tab rules, and when the native page must step aside for our own UI |
| Studio | `studio_hive_view.js`, `studio_setup.js`, `studio_council_view.js`, `hill_card.js`, `pivot_card.js` | Hive map and rooms, setup dialog, council, job cards, proof card |
| Project creator | `project_wizard.js`, `method_step.js` | The dialog, and its step where a production method is approved |
| Settings | `settings_modal.js`, `v2_options_panel.js`, `extensions_panel.js`, `plugins_store.js` | The dialog and its pages |
| Voice and AI Head | `voice.js`, `voice_engines.js`, `voice_level.js`, `honeycomb_head.js` | Talking, listening, the 3D head that moves with the voice |
| Launch | `splash.js`, `reveal_gate.js`, `reveal.js` | Launch animation and its ready check |
| Styles | `styles.css` | One file for all looks, with a table of contents at the top |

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

## 4. Other data flows

| Flow | Path |
|---|---|
| A change reaches the screen | service → `state_store.mjs` saves the changed rows → live event → `app.js` → the panel redraws |
| A setting is saved | `settings_modal.js` draft → settings route → `state_store.mjs` checks it → event → the look is applied |
| You open a web page | `browser_panel.js` → native command → `native_browser.rs` checks the address → page. Page events come back with their tab |
| A bee uses the Browser | bee's tool → `agent_browser.mjs` checks token and approval → `app.js` → a background tab (BRW-04, BRW-07, BRW-08) |
| You talk to the Queen | `voice.js` → speech engine → text in the owning chat → reply → sentence by sentence to the speaker (CTX-01, AUD-09) |
| An old chat is imported | log of another CLI → `chat_import.mjs` → messages in one thread. `live_sync.mjs` adds only new turns |
| A new project is made | `project_wizard.js` → questions and pictures → method approved → `project_wizard.mjs` writes a new folder (DAT-11) |
| A Honey Climb runs | locked goal → your Arm click → attempt → the server measures → keep only a real gain (HIL-01, HIL-02) |
| A skill reaches a bee | folders of all CLIs → `extensions.mjs` → short list in the prompt, honest per CLI (PLG-03) |
| An update is installed | `updater.mjs` finds it → signature check → silent installer → `handoff.rs` → new version (STU-02) |

Three habits repeat everywhere:

- **The server decides, the UI shows.** Quota, approvals, gates and verdicts are computed in `server/`. A button only asks.
- **Late answers are dropped.** Whoever waits for an answer compares an id or a counter before using it (CTX-01, DAT-08).
- **Other tools stay untouched.** Their chat logs are only ever read. Copying a skill or a setting to another tool needs your click.

## 5. Start-up and reveal

1. The splash appears, the shell starts the server and checks for an update (STU-02).
2. The main window is created hidden and loads the UI from the local server.
3. Windows keeps the window invisible ("cloaked") while the page draws for real.
4. `reveal_gate.js` waits until every first panel has loaded or failed, with a hard deadline (STU-04).
5. The shell takes a picture of the finished window, plays the honeycomb animation with it, then shows the real window. If
   any step fails or reduced motion is on, the window simply appears.

On exit the shell asks the server to save, waits a limited time, and only then ends it (DAT-02).

## 6. Graphics safety: read this before any UI work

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

## 7. Where data lives

Everything is stored on this PC under `%APPDATA%\HivemindDesktop`. The main database is `hivemind.db` (SQLite); proof
pictures, attachments and Browser data have their own files and folders there. A new persistent store must be registered for
backup (DAT-03). A normal save writes only what changed (DAT-06).

## 8. Rule IDs: which family protects what

Every binding rule in [DESIGN_RULES.md](DESIGN_RULES.md) has an ID. Code and commits name the ID instead of repeating the rule.

| Family | Protects | Mostly lives in |
|---|---|---|
| `GPU` | One drawing surface, same browser arguments, no layer tricks | `src-tauri/`, `web/styles.css` |
| `MNU` | Menus, dialogs, docking, hidden scrollbars | `web/` |
| `BRW` | Browser tabs, private tabs, agent browsing | `native_browser.rs`, `browser_panel.js`, `agent_browser.mjs` |
| `AUD` | Volume Mixer names, one sound at a time, voice output | `audio_branding.rs`, `voice.js`, `audio_focus.js` |
| `STU`, `SET` | Start-up, installers, defaults of settings | `lib.rs`, `state_store.mjs` |
| `BG` | No console window ever pops up | `subprocess.mjs`, `lib.rs` |
| `MOD`, `PLG` | Model lists, plugins and skills | `cli_models.mjs`, `cli_plugins.mjs`, `extensions.mjs` |
| `WRK` | Bees: prompts, worktrees, routing, watchdogs | `orchestrator.mjs`, `runners.mjs`, `router.mjs` |
| `HST` | Hive Studio jobs and departments | `studio.mjs` |
| `MTH` | Production contract, proof and gate | `methods.mjs`, `production_gate.mjs` |
| `ACT` | Queen Bee suggests an app change, only your click applies it | `app_actions.mjs`, `app_action_card.js` |
| `MED` | Media Studio: paid clicks, one GPU owner, sealed sign-in, files | `media_studio.mjs`, `gpu_lease.mjs`, `media_spend.mjs`, `media_studio.js` |
| `HIL`, `PST` | Honey Climb and Ever-Buzz | `hill_climb.mjs`, `cycle_engine.mjs` |
| `DAT`, `CTX` | Saved data, backups, privacy; words stay with their own chat | `state_store.mjs`, `app.js` |
| `RMT`, `V2M` | Paired phone, shared projects, safe upgrades | `remote_gateway.mjs`, `v2_routes.mjs` |

## 9. How to read a source file

The large files share one layout, so you can find your place quickly:

1. **Header:** what the file *owns*, what it does *not* own and who does, its data flow, its partners and its rule IDs.
2. **Banners:** a comment line with four equals signs on both sides starts each section. Search for them to get an outline.
3. **Short notes** where the order of two lines matters or a check looks odd. They say *why*, not what.

A few long lines are left on purpose: a test or guard looks for that exact text. Change such a line only together with its test.

## 10. Checks and tests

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

## 11. Where do I start?

| Task | Open first |
|---|---|
| Change how a chat turn runs | `server/orchestrator.mjs` |
| Change which model gets a task | `server/router.mjs`, `server/specialties.mjs` |
| Add an API route | `server/v2_routes.mjs` |
| Add a setting | `server/state_store.mjs` (default and check), then `web/settings_modal.js` |
| Change how proof pictures work | `server/proof_capture.mjs`, then MTH-06 |
| Change what a bee may do in the Browser | `server/agent_browser.mjs`, then BRW-04 and BRW-08 |
| Support chats of another CLI | `server/chat_import.mjs` |
| Change windows, tray or start-up | `src-tauri/src/lib.rs`, then the GPU and STU rules |
| Add a panel | `web/flex_tree.js` (panel list), then `web/app.js` |
| Change a look | `web/styles.css`: find the section in its table of contents, then GPU-09 and MNU-08 |

**Your first hour:** run `npm start` and open the address it prints, read sections 1 to 4 of this page, then follow one chat
message from `web/app.js` to `server/orchestrator.mjs` with the banners as your guide. Before your first edit, read
[DESIGN_RULES.md](DESIGN_RULES.md) for the area you touch and run the guards once, so you know what a clean result looks like.
