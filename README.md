# Hivemind Desktop

A local hub that runs your own AI coding CLIs and local models as a team: one read-only **Queen Bee** plans and reviews, and worker CLIs do the work. Everything runs on your machine, on `127.0.0.1`.

> Milestone 1: core server, discovery, live usage, routing, runners, orchestrator and tests. The full desktop UI arrives in Milestone 2.

## Requirements

- Node.js 22 or newer. No `npm install` needed: zero runtime dependencies.
- Any of the official CLIs you already use, signed in with your own account: `claude`, `codex`, `agy`, `qwen`, `copilot`, `gemini`, `aider`, `opencode`.
- Optional local models: Ollama (`127.0.0.1:11434`) or LM Studio / any OpenAI-compatible local server (`127.0.0.1:1234`).

## Run

```sh
npm start          # http://127.0.0.1:4789  (PORT=0 picks a free port)
npm test           # full automated suite (node --test)
npm run smoke      # live read-only check of discovery + usage, then shuts down
npm run check      # node --check on every server / test / script / web module
npm run demo       # UI preview with a generic demo seed (throwaway data folder)
npm run ui:verify -- <out-folder>   # headless Chrome/Edge: 4 screenshots + 0 console errors check
npm run ui:m4 -- <out-folder>       # splash + authenticated main window screenshots (1920x1080)
npm run desktop:build               # cargo build --release -> src-tauri/target/release/hivemind-desktop.exe
```

Open the printed URL in a browser, or run the desktop app (below). The UI has two styles, switchable live in
Settings: **Minimalist Gen 1** (default 3-column layout) and **Command Center Gen 2** (2-column bento layout with a
KPI strip, color themes and silk-wave tab transitions). Tabs: Chat, Diffs, CLI Terminal, Board & Graph, Arcade.

On Windows PowerShell, use `npm.cmd` if script execution policy blocks `npm`.

## Desktop app (Tauri 2, Windows)

`src-tauri/` builds `hivemind-desktop.exe`, a frameless shell around the same local server:

- A transparent, always-on-top animated splash (`web/splash.html`): alpha-cutout hive tower, tiny pixel-art bees
  flying in and out of the tower holes, faint golden trails, a very quiet hum (mute button bottom-right).
- At startup the shell generates a random 32-byte access token, starts `node server/index.mjs` hidden
  (`CREATE_NO_WINDOW`) on port 4789 (or a free fallback port) with `HIVEMIND_ACCESS_TOKEN` and `HIVEMIND_PARENT_PID`,
  waits for `GET /api/health`, then opens the frameless main window at `http://127.0.0.1:<port>/#token=<token>`.
  The UI moves the token to `sessionStorage` and strips `#token=` from the address immediately.
- With a token set, every `/api/*` call except `/api/health` needs `X-Hivemind-Token` (or `?token=` for SSE / images);
  anything else gets `401`. Plain `npm start` keeps auth off unless `HIVEMIND_ACCESS_TOKEN` is set.
- Microphone permission is granted to the local `127.0.0.1` origin only (WebView2 `PermissionRequested`).
- Closing the window kills the whole Node process tree (`taskkill /T /F`); if the shell is killed hard, the server
  notices its parent is gone and exits within ~2 s.
- Needs Node.js 22+ on `PATH` (or `HIVEMIND_NODE`). `HIVEMIND_SERVER_ENTRY` overrides the server location.
- Splash art + icons are regenerated with `python scripts/make_splash_assets.py <hero-on-black.jpg>`
  (border-connected flood-fill alpha matting; dark cables and the floor hole stay opaque).

## What it does

| Module | Job |
|---|---|
| `server/discovery.mjs` | Finds installed CLIs (known install folders, then PATH, user overrides first) and probes local model servers with an 800 ms timeout. |
| `server/telemetry.mjs` | Reads live quotas from `agy usage --json`, Claude CLI and Codex CLI rate-limit files; computes the weekly pace line (0.5952 %/h) and 5-hour use. |
| `server/router.mjs` | Picks a model per task: cheap tasks go to local/budget models first, code goes to the first eligible worker in your priority order. Enforces BURN / NORMAL / SAVE, the 15 % Claude 5-hour Queen reserve and the protocols. |
| `server/runners.mjs` | Streams output from each official CLI or local model, keeps the full untruncated reply, and kills whole process trees on Stop / END NOW. |
| `server/state_store.mjs` | Projects, threads, messages, workers and settings. Optional sync of the protocol with an Antigravity Hivemind state file. Safe `planned.md` updates. Atomic writes retry a locked target (EPERM / EBUSY / EACCES, 15 × 40 ms). |
| `server/orchestrator.mjs` | Queen Bee plans (read-only), code dispatches workers, Queen reviews every result. |
| `server/index.mjs` | Local REST + Server-Sent Events API. |

### Priority modes

- **BURN** — use freely, ignores the weekly pace line (stops at 98 %).
- **NORMAL** — used while at or under its pace line; over-pace NORMAL is used only when nothing else is left.
- **SAVE** — never picked automatically. A slash shortcut uses it for that one task only.

### Protocols

- `full_tilt` — workers run in parallel, at most `maxParallelWorkers` (default 3) at once; extra items queue.
- `normal` — one worker at a time.
- `wind_down` — finish active work, start nothing new (manual tasks still allowed).
- `end_now` — cancel queued dispatches and kill all active worker process trees **first**, then save the protocol (a locked state file or busy sync file can never block the kill). Nothing new starts. The Queen Bee can still answer read-only questions; any dispatch plan she writes is ignored.

### Chat and slash shortcuts

A normal chat message (no slash) goes to the **Queen Bee**, who plans read-only and dispatches workers. A leading slash sends the task straight to one worker (SAVE is overridden for that one task), followed by the mandatory Queen review.

| Command | Target |
|---|---|
| `/g` | Google Claude Opus (agy) |
| `/o` | Claude CLI Opus |
| `/f` | Claude CLI Fable worker |
| `/a` | Codex CLI Astra |
| `/n` | Gemini Neon (agy) |
| `/q` (`/qwen`) | Qwen Code CLI |
| `/c` (`/copilot`) | GitHub Copilot CLI |
| `/l` (`/local`, `/ollama`) | Best local model server (Ollama / LM Studio / custom) |
| `/d` (`/aider`) | Aider CLI |
| `/oc` (`/opencode`) | OpenCode CLI |
| `/low` `/med` `/high` `/extra` | Effort for this task (combine: `/o /high fix the parser`) |

There is no `/h` (use `/high`). Commands are case-insensitive and only match whole tokens.

### Safety settings (`settings.safety`, via `GET/POST /api/safety`)

| Key | Default | Meaning |
|---|---|---|
| `maxParallelWorkers` | `3` (1..10) | Most workers active at once, in any protocol. |
| `localMaxConcurrent` | `1` (1..4) | Most local-model inferences at once (protects VRAM / RAM); extra local runs queue and can be stopped while waiting. |
| `claudeMaxConcurrent` | `1` | Most consumer-login `claude.exe` processes at once. |
| `claudeCooldownSec` | `15` | Gap between headless `claude -p` starts. |
| `claudeApiKeyMode` | `false` | Opt in to API-key billing for Claude. While off, `ANTHROPIC_API_KEY` is removed from the `claude.exe` child environment. |
| `preferSafePoolsForLoops` | `true` | In genuine automated loops (items flagged `"loop": true` or rework passes), consumer `claude.exe` is ranked after the other eligible seats. Every other seat keeps your exact drag order. |
| `telemetryEnabled` | `false` | Always false: no external telemetry. |

`settings.localModel` (via `POST /api/settings`) pins the local model by name. Empty (`""`, the default) auto-picks the smallest chat model the server reports. `GET /api/providers` lists every local server's models and the selected one under `localModels`.

Usage numbers older than 2 minutes are refreshed automatically before any routing decision, so the 85 % / 98 % caps are checked against fresh data.

### Queen Bee output format

```
REPLY_TO_USER:
<markdown>

DISPATCH_PLAN:
[{"task": "...", "taskType": "read_heavy|code|fix|...", "provider": "optional", "effort": "medium"}]

PLANNED_OPS:
{"queenSignedOff": true, "ops": [{"op": "tick", "match": "unique item text"}]}
```

`planned.md` checkboxes are ticked by code only when `queenSignedOff` is exactly `true`. A `.bak` copy is written first, writes are atomic, and untouched lines stay byte-for-byte the same.

## API (127.0.0.1 only)

| Method | Path |
|---|---|
| GET | `/api/health`, `/api/state`, `/api/providers[?refresh=1]`, `/api/safety`, `/api/events` (SSE), `/api/threads/:id/messages`, `/api/git/status`, `/api/git/diff`, `/api/metrics`, `/api/terminal/status`, `/api/planned`, `/api/attachments/:file` |
| POST | `/api/telemetry/refresh`, `/api/protocol`, `/api/priority`, `/api/settings`, `/api/safety`, `/api/sync-antigravity`, `/api/projects`, `/api/projects/active`, `/api/threads`, `/api/threads/:id/message`, `/api/workers/:id/stop`, `/api/metrics/toggle`, `/api/terminal/start`, `/api/terminal/input`, `/api/terminal/stop` |

- **System metrics** (`metrics` SSE): CPU / GPU / VRAM / RAM sampled every 2 s into a 60-sample history, only while
  switched on (`POST /api/metrics/toggle { enabled }`). Off = no timer and no GPU helper process. GPU / VRAM on Windows
  come from the built-in GPU performance counters via one hidden, read-only PowerShell helper (null elsewhere).
- **CLI terminal** (`terminal` SSE): one interactive session at a time; kinds `powershell`, `claude`, `codex`, `agy`,
  `qwen` only (no arbitrary commands). Uses pipes, not a pseudo-console: full-screen TUIs that require a real TTY may
  fall back to their line / print mode.
- **Crash safety**: a corrupt `state.json` is copied to `state.json.<timestamp>.corrupt.bak` before starting fresh;
  writes fsync the temp file before the atomic rename; workers left `working` by a previous run become `stopped`.
- **Own rate limits**: `rate_limit_event`s from Desktop's own `claude.exe` runs are stored in the data folder
  (`claude_rate_limits.json` / `fable_rate_limits.json`) and merged with any shared readings (fresher wins).
- **Sync END NOW**: with Sync Antigravity on, the shared state file is checked every 3 s; if Antigravity sets
  `end_now`, Desktop cancels queued dispatches and kills its own active workers.

`/api/safety` returns `{ safety, claude, local, workerSlots }` (current limits, claude.exe gate, local-model gate, worker slots) and accepts a partial safety patch; bad values are rejected with 400. Stopping a worker that already finished returns `{ ok: true, alreadyFinished: true, status }` and keeps its status.

POST bodies must be JSON (`content-type: application/json`). Requests with a non-loopback `Host` header are refused.

## Data

- Standalone (default): `%APPDATA%\HivemindDesktop\state.json` (macOS: `~/Library/Application Support/HivemindDesktop`, Linux: `~/.config/HivemindDesktop`). Override with `HIVEMIND_DESKTOP_DATA_DIR`.
- Sync Antigravity ON: the protocol is read from and written to `~/.gemini/config/cli_swarm_state.json` (override with `CLI_SWARM_STATE`), merged with atomic rename writes. Other keys in that file are never changed.

## Rules this app follows

- Runs only official, unmodified CLI binaries with your own logins, or local HTTP model servers.
- Never reads, copies or sends login tokens. Never patches binaries.
- Prompts go to CLIs through stdin where the CLI supports it, never through a shell command line.
