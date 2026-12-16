<div align="center">

# 🐝 Hivemind Desktop

**Run your own AI coding CLIs as one team: one read-only Queen Bee plans and reviews, your worker bees do the work.**

Local-first · 127.0.0.1 only · zero telemetry · zero npm dependencies · official, unmodified CLIs only

[Download](../../releases/latest) · [Tutorial](docs/TUTORIAL.md) · [FAQ](docs/FAQ.md) · [License](LICENSE)

![Hivemind Desktop main workspace: merged Projects & Threads sidebar, Queen Bee clickable choice cards, slim two-group Model Controls, Live Usage and Bees panel](docs/screenshots/01-main-workspace.png)

</div>

## ✨ Features

- **👑 Queen Bee orchestrator + clickable choice cards.** Normal chat goes to a read-only planner / reviewer that
  breaks work into tasks, dispatches workers, and reviews every result before anything is ticked off in your
  `planned.md`. Whenever Queen needs your pick between options, she renders **1-click single- or multi-select choice
  cards** (plus an optional *Other* box) right under her reply.
- **☑ Dockable `Plan` (`planned.md`) checklist panel.** View your active project's waves and checkboxes live in a
  dockable tab, tick or untick items in one click, add tasks to any wave, or switch to raw Markdown editing with atomic
  saves (`.bak` backup written first).
- **🐝 Multi-CLI worker bees.** Hivemind auto-detects Antigravity (`agy`), Claude Code, Codex, Qwen Code, GitHub
  Copilot CLI, Aider and OpenCode, plus local **Ollama** / **LM Studio** models, and routes each task to the right
  one.
- **⌨️ Slash shortcuts & Commands strip.** Click-to-insert pills for `/g /o /a /f /n /q /c /l`, effort flags
  `/low /med /high /extra`, and `[context: …]`.
- **📊 Live usage & pace line.** Weekly and 5-hour quota bars per provider, color-matched pace ticks, instant hover
  tooltips, and *Expanded* or *Minimal* views. Each provider runs in **BURN / NORMAL / SAVE** mode, with
  drag-to-reorder priority. Hover a bar or a model card to see its **Plan** (e.g. *Claude Max (20×)*, *ChatGPT Pro*),
  auto-detected for Claude and Codex, or set your own label in Settings.
- **🚦 Protocols.** *Full Tilt*, *Normal*, *Wind Down* and *End Now*. End Now kills every worker's whole process tree
  instantly. **⏱ Start / Stop Work timers** in the Protocol & Wave card start work (Full Tilt or Normal, plus the next
  open `planned.md` wave) and stop it (End Now or Wind Down) at a set time, once or daily. A timer missed while the PC
  slept fires as soon as it wakes, and Stop wins when both are due.
- **🧩 FlexLayout docking.** 5-zone drag & drop, splitters, icon-only collapse in narrow columns, an automatic
  horizontal strip mode on wide edges, a lockable layout, multi-monitor **↗ pop-outs**, layout profiles, and
  aspect-ratio auto-switching. Drag a divider to the window edge to dock a pane fully closed into an **edge tab**,
  press and hold to move a pane, open the **Visual Layout Editor** with `Alt+L`, and undo with `Ctrl+Z`.
- **🔎 Quick Search & keybinds.** `Ctrl+K` jumps to any thread, project, panel, setting or action. Every shortcut and
  mouse gesture can be re-recorded, Discord-style, in **Settings → Keybinds**.
- **🪟 Sparking system tray & Start with Windows.** `×` tucks Hivemind into the system tray while your bees keep
  working — the tray icon crackles with electric blue-white lightning sparks whenever the hive is active and calms back
  to honey-gold when idle — with optional tray notifications and an opt-in **Start with Windows** switch.
- **👋 Welcome & Quick Tour.** A one-time welcome card and a 6-step spotlight tour of the main window. Replay it from
  Settings or `Ctrl+K`.
- **🎨 Visual customizer.** A graphite default theme, divider color and thickness, pattern or custom-image
  backgrounds, panel glass, per-provider colors, and a **seasonal swapper** (Winter snow with a snow plow, Spring,
  Summer, Autumn).
- **🔌 Extensions.** Skills (`/<skill-name>`), rules, a masked MCP server manager, UI theme plugins, and
  backup-first **Cross-CLI Bridges**.
- **📜 User Rules + permission cards.** One global `rules.md` (import yours from Antigravity, Claude Code or Codex in
  one click) that Queen Bee and every bee follow, and inline **Allow once / Always / Deny** cards whenever a Hivemind
  switch (web search, END NOW / WIND DOWN, an outside folder, Read-Only) blocks what you asked for.
- **↓ 1-click chat import** from Claude Code, Codex and Antigravity (grouped by CLI in collapsible Threads
  sections), **⤓ Export as Markdown** for any thread, and **🎙 voice mode** (GPT Realtime Voice with a free
  local-voice fallback).
- **💬 Slimline chat box.** A `+` menu (files, folder context, @-mention, skills, sketchpad, web / deep research), a Model / Effort
  pill, and a per-conversation **🛡 Permissions** pill: *Turbo*, *Request Review* or *Read-Only*.
- **🗓 Scheduled tasks.** One-shot, interval, daily, weekly or cron automations with six starter templates, Run Now,
  run history and 1-click **Open Thread**. Runs go through Queen Bee and obey protocols, SAVE seats and every safety
  guard. Missed runs are staggered and never duplicate a plan still waiting for review.
- **🧮 Context meter & auto-compact.** A live `%` pill in the chat box with a breakdown popover (messages, tools, MCP,
  system prompt, skills), an *Auto-compact at* limit (Auto / 1M / 500K / 400K / 300K) and **Compact now**.
- **📝 Draft to `notes.md`.** Let a cheap worker structure quick notes into `<project>/notes.md` with zero Queen
  tokens, then **👑 Hand off notes.md to Queen** in one click.
- **🐝 Steer a bee.** Add instructions to a queued bee, queue a follow-up for a running one, or **interrupt & steer**
  it right from the chat box.
- **🖱 Right-click menus, smart links & image viewer.** Context menus on threads, projects, messages, bees and panels;
  clickable web / file links; chat images open in a full-window viewer, and any image or thread can open in a
  resizable side panel.
- **✎ Sketch & comment on images.** Hit **Annotate** in the image viewer (or right-click an image) to draw with pen,
  arrow and box tools and drop numbered comment pins. The sketch is queued as one chip and sent as a flattened PNG
  plus your numbered notes.
- **🌐 Built-in interactive Browser.** A **Browser** tab streams a real Chrome / Edge page you can click, scroll and
  type into, with Back / Forward / Reload, an address bar, **📷 To Chat** (screenshot into the composer) and
  **✏ Annotate** (sketch on any live page). Ask any model to "open localhost:3000" or "browse https://…" and it gets
  the page's text, links, console errors and a screenshot. It runs hidden with its own isolated profile (your
  personal logins stay untouched), only starts when you open a page, and can never reach Hivemind's own API port.
- **⚡ Smart Capability Routing.** Messages that need a tool only some models have (YouTube links, local video /
  audio, PDFs, image generation, interactive charts, code review, live web research) go to a model that has it.
  Features only one CLI has route automatically; when several installed models fit, an inline picker asks once, with
  **Remember my choice**. Models on **SAVE** are never used without asking.
- **🗂 Projects & Threads in one panel.** Projects are expandable folders inside the Hivemind group, with every thread
  listed once, imported CLI chats below a slim divider, and a 1-click folder icon on each row to file a thread into a
  project.
- **↕ Drag to reorder models.** Lift a model card and drop it anywhere in **Model Controls**, with a live
  drop-position bar.
- **📦 Guided installer.** Two optional setup pages: **Select Installed AI CLIs** and **Import Chats from Other
  CLIs**. Each auto-detects what's installed on this computer, read-only, and has a **Browse...** button for folders it can't find.
  The picked chats are imported once on first launch, never twice, and then stay live-synced.
- **🔄 Live Folder Sync.** Imported Claude Code, Codex and Antigravity chats stay up to date on their own. New chats
  and new replies show up automatically, without clicking Import. Hivemind only reads the CLI's files and never changes
  them. Your pins, renamed titles, projects and replies you added in Hivemind are kept. Turn it on or off, and pick
  the folders it watches, in **Settings → Window, Tray & Startup** or the **↓ Import** window.
- **⬆ One-click updates.** With the update check on, an **Update to vX.Y.Z** button downloads the new release,
  installs it silently and reopens the app (Windows). Running a newer installer yourself still upgrades in place.
  Neither touches your data.
- **🛡 Account Safety & anti-lockup guards.** Claude concurrency cap and cooldown, a parallel-worker cap,
  RAM / GPU / VRAM thresholds, staggered worker starts, and optional official API-key billing.

## 🖼 Gallery

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/08-plan-and-browser.png" alt="Dockable Plan (planned.md) checklist panel alongside the built-in interactive Browser"><br><sub><b>Dockable Plan &amp; Built-in Browser</b>: tick or edit <code>planned.md</code> waves live right next to the isolated Chrome / Edge browser panel.</sub></td>
    <td width="50%"><img src="docs/screenshots/02-minimal-usage-narrow.png" alt="Minimal usage view with hover tooltip and icon-only narrow sidebar"><br><sub><b>Minimal usage + instant tooltips</b>: slim two-group model cards and narrow icon-only collapse with zero clipping.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/03-horizontal-dock-custom.png" alt="Custom layout with horizontal edge-docked strips"><br><sub><b>Custom docking</b>: wide edge panels switch to horizontal strips, shown over a hex-grid surface.</sub></td>
    <td width="50%"><img src="docs/screenshots/04-extensions-bridges.png" alt="Extensions: skills, rules, masked MCP servers, plugins and Cross-CLI Bridges"><br><sub><b>Extensions</b>: skills, rules, masked MCP servers, theme plugins and a Cross-CLI Bridge dry run.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/05-chat-import-modal.png" alt="Import chats from Claude Code, Codex and Antigravity"><br><sub><b>↓ Import</b>: bring Claude Code, Codex and Antigravity chats in with one click.</sub></td>
    <td width="50%"><img src="docs/screenshots/06-visual-customizer.png" alt="Appearance settings with the Minimalist, Command Center, Codex and Claude Code style presets"><br><sub><b>Styles &amp; customizer</b>: Minimalist, Command Center, Codex and Claude Code presets, plus themes, seasons, dividers and glass.</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/07-splash-screen.png" alt="Animated launch splash: glowing honey hive with blue-white electric lightning, dripping honey and pixel bees" width="70%"><br><sub><b>Launch splash</b>: a glowing hive with blue-white electric lightning arcs, dripping honey, a golden floor reflection and pixel bees, opening into the app with a honeycomb reveal.</sub></td>
  </tr>
</table>

<sub>Every screenshot uses <b>100 % synthetic demo data</b> (the <code>acme-web-app</code> sample project, fake usage and made-up chats), captured by <code>npm run docs:screenshots</code>.</sub>

## 🚀 Quick Start

**Option A: installer (Windows 10/11 x64)**

1. Install **[Node.js 22+](https://nodejs.org)** and at least one AI CLI you already use, signed in with your own
   account. A local Ollama / LM Studio server works too.
2. Download **`Hivemind-Desktop-Setup.exe`** from the [latest release](../../releases/latest) and run it. The
   installer is unsigned, so SmartScreen may warn: [why, and how to verify it](docs/FAQ.md#why-does-windows-smartscreen-warn-when-i-run-setupexe).
3. Tick your CLIs and the chat folders to import on the two setup pages, launch **Hivemind Desktop**, take the
   1-minute Quick Tour, add a project folder, and say hi to Queen Bee. Next stop: the [Tutorial](docs/TUTORIAL.md).

**Option B: from source (any OS with Node.js 22+)**

```sh
git clone <this repository>
cd Hivemind-Desktop
npm start                 # http://127.0.0.1:4789  (no npm install: zero dependencies)
```

<details>
<summary>More developer commands</summary>

```sh
npm test                  # full automated test suite (node --test)
npm run check             # node --check on every server / test / script / web module
npm run demo              # UI preview with a synthetic demo seed (throwaway data folder)
npm run docs:screenshots  # regenerate docs/screenshots/*.png against synthetic data (headless Chrome / Edge)
npm run smoke             # live read-only check of discovery + usage, then shuts down
npm run desktop:build     # cargo build --release -> src-tauri/target/release/hivemind-desktop.exe
```

On Windows PowerShell, use `npm.cmd` if the script execution policy blocks `npm`.

| Module | Job |
|---|---|
| `server/discovery.mjs` | Finds installed CLIs and probes local model servers (800 ms timeout). |
| `server/telemetry.mjs` | Reads live quotas from each official CLI; computes the weekly pace line and 5-hour use. |
| `server/router.mjs` | Picks a model per task: BURN / NORMAL / SAVE, your priority order, protocols and safety caps. |
| `server/runners.mjs` | Streams output from each official CLI or local model; kills whole process trees on Stop / END NOW. |
| `server/plan_detect.mjs` | Detects each seat's plan (Claude / Codex sign-in files, plan fields only) for the hover tooltips. |
| `server/work_timers.mjs` | Start Work / Stop Work timers: wall-clock targets, the 1 s heartbeat engine, stop-wins tie-break. |
| `server/orchestrator.mjs` | Queen Bee plans (read-only), code dispatches workers, Queen reviews every result. |
| `server/extensions.mjs` | Skills, rules, masked MCP servers, UI plugins and Cross-CLI Bridges. |
| `server/chat_import.mjs` | Read-only scanners for Claude Code, Codex and Antigravity session history. |
| `server/state_store.mjs` | Projects, threads, workers and settings with atomic, crash-safe writes. |
| `server/index.mjs` | Local REST + Server-Sent Events API on `127.0.0.1`. |
| `src-tauri/` | The frameless Tauri 2 Windows shell: splash, per-launch access token, process-tree cleanup. |

App data lives in `%APPDATA%\HivemindDesktop` (macOS: `~/Library/Application Support/HivemindDesktop`, Linux:
`~/.config/HivemindDesktop`). Override it with `HIVEMIND_DESKTOP_DATA_DIR`.

</details>

## ⌨️ Slash Commands

A message **without** a slash goes to **Queen Bee**. A leading slash sends the task straight to one worker, and Queen
Bee still reviews the result.

| Command | Worker | | Command | Effect |
|---|---|---|---|---|
| `/g` | Google Claude: Opus (Antigravity) | | `/low` | Low effort |
| `/o` | Claude Code: Opus | | `/med` | Medium effort |
| `/a` | Codex CLI: Astra | | `/high` | High effort |
| `/f` | Claude Code: Fable | | `/extra` | Extra-high effort |
| `/n` | Gemini Neon (Antigravity) | | `[context: …]` | Point the worker at files / folders |
| `/q` | Qwen Code | | `/<skill-name>` | Load an enabled skill's instructions |
| `/c` | GitHub Copilot CLI | | | |
| `/l` | Best local model (Ollama / LM Studio) | | | |

Example: `/a /high Add a sliding-window rate limit to /v1/login [context: src/middleware/]`

## 🛡 Account Safety & Privacy

- **Official CLIs only.** Hivemind launches the real, unmodified vendor binaries you installed and signed in to. It
  does no token spoofing, no patched binaries and no third-party relays.
- **Account Safety Guards.** A Claude concurrency cap (default 3, down to 1), a cooldown between runs (default 5 s,
  up to 120 s), a max-parallel-worker cap, staggered starts, and an optional **official API Key Mode** (with the key
  encrypted locally by DPAPI).
- **Private by design.** It listens on `127.0.0.1` only, refuses non-loopback `Host` headers (DNS-rebinding guard),
  requires a per-launch 32-byte access token (stripped from every worker / terminal environment), stores secrets
  encrypted with DPAPI, masks MCP secrets as `••••`, and sends **zero telemetry**. It only goes online for optional features you use:
  a YouTube link you route (public captions from `www.youtube.com`), voice or image API keys you add (OpenAI / Gemini),
  the opt-in update check (GitHub Releases) and pages you (or a model you ask) open in the built-in Browser.

Read the full story, including the consumer-plan ban reports around third-party wrappers, in the
**[FAQ → Account Safety](docs/FAQ.md#account-safety--the-consumer-plan-ban-reports)**.
You remain responsible for following each AI vendor's Terms of Service.

## 📚 Documentation

| | |
|---|---|
| [Tutorial](docs/TUTORIAL.md) | Install & setup pages, Quick Tour, chat & shortcuts, usage & protocols, docking & edge tabs, customizer, extensions, import & export, voice, Quick Search, keybinds & tray |
| [FAQ](docs/FAQ.md) | Account safety, SmartScreen, Node.js 22+, privacy & security, anti-lockup guards, chat import, tray & startup, custom splash sound |
| [CHANGELOG](CHANGELOG.md) | What changed in each release, v1.1.0 through v1.3.10 |
| [LICENSE](LICENSE) | MIT |
| [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) | Tauri / Rust crates, WebView2, and the vendor CLI notice |

## License

Hivemind Desktop is released under the [MIT License](LICENSE). © 2026 Hivemind Desktop Contributors.
It does not bundle or redistribute any vendor's AI CLI. See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

Built with **Claude**, **Gemini**, and **OpenAI Codex**.
