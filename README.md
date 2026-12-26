<div align="center">

# Hivemind Desktop

A Windows desktop app that runs the AI coding CLIs you already use as one coordinated team, from your own computer.

[Download](../../releases/latest) · [Tutorial](docs/TUTORIAL.md) · [FAQ](docs/FAQ.md) · [Changelog](CHANGELOG.md)

![Hivemind Desktop main window: projects and chats on the left, a Queen Bee conversation with an open question in the middle, and usage charts, protocol controls and running bees on the right](docs/screenshots/01-main-workspace.png)

</div>

## What it is

Hivemind Desktop brings command-line AI coding tools, such as Claude Code, Codex, Antigravity, Qwen Code and GitHub
Copilot CLI, and local models through Ollama or LM Studio, into one workspace. You describe the work in a chat. A
coordinating agent called Queen Bee plans it, gives each task to a worker agent (a "bee") on one of your installed
tools, and reviews the result before it is marked done. The app runs a local server on `127.0.0.1`, starts only the
official CLIs you have installed and signed in to, and tracks each provider's usage limits while it assigns work.

## Features

### Orchestration

- **Queen Bee and worker bees.** Queen Bee plans each request, sends the tasks to bees on your installed CLIs and
  reviews every result; a short slash command such as `/a` sends a task straight to one model.
- **Hivemind Studio (3-tier departments).** Turn on Hive Studio per project to split work across unlimited customizable
  departments (Game Dev, Desktop App, Web App, or Blank presets plus add-ons). Each department gets its own persistent
  Lead bee, owned folders, Pollen Queue, memory, and **Wax Seal** verification gate inside the golden beehive floor plan.
- **Guided Project Creator.** Go from an idea to a ready project in six steps: pick Game, Desktop App, Web App or
  Custom, click through design choices, approve concept art, compare & challenge real best-practice production methods
  (zero static templates), and launch with a server-enforced Wave 0 Proof Gate and mapped Studio departments.
- **Built-in 3-Seat Collaborative Review Council.** Run a 3-round read-only council (propose, critique, co-edited shared
  plan & weighted sign-off) with a live cost quote before launch and automatic exclusion of the active Queen seat.
- **Opt-in Honey Climb & Ever-Buzz.** Measured improvement loops and long-running background cycles that rest
  with 0 tokens between checks, stop cleanly on quota ceilings, and only arm on your explicit click.
- **Live bee status.** The Bees panel lists queued, running and finished bees, and each running bee shows one line
  about what it is doing now, such as "Reading session_verify.js".
- **Usage-aware routing.** Weekly and 5-hour usage bars track each provider against its pace, each model can be set to
  Burn, Normal or Save, and a task that needs a capability goes to a model that has it.
- **Protocols, timers and schedules.** Switch all work between Full Tilt, Normal, Wind Down and End Now, start and
  stop work on a timer, and run recurring tasks on a schedule.

### Workspace

- **Dockable layout.** Drag panels into any arrangement, collapse them into edge tabs, pop them out to other monitors,
  and save layout profiles.
- **Plan checklist.** View, tick and edit your project's `planned.md` task list in its own panel.
- **Built-in interactive Browser.** A tabbed browser panel that both you and the models can use, with page
  screenshots and annotations sent straight to chat.
- **Quick Search and keybinds.** `Ctrl+K` finds any chat, project, panel or setting, every shortcut can be changed,
  and the app can run from the system tray and Start with Windows.
- **Appearance.** Four UI styles, color themes, and background images or folder slideshows for the whole app or for
  each sidebar and the chat, with an optional slow pan and zoom.

### Your tools and history

- **Chat import and export.** Import Claude Code, Codex and Antigravity chats with one click, keep them in sync
  automatically, and Export as Markdown.
- **Extensions.** Skills, rule files, MCP servers with masked secrets, UI theme plugins, and Cross-CLI Bridges that
  share skills and rules between CLIs.
- **Chat tools.** File and image attachments, sketches and numbered comments on images, a context meter with
  auto-compact, and voice input.

## Screenshots — Complete Visual Tour

Click any image to view full size. Every major workspace view, stage tab, and settings page is shown below (100 % synthetic demo data).

### New in v2.11 — Media Studio
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/42-media-storyboard-v211.png" alt="Media Studio storyboard with six illustrated shots, their length, format and status, and a box to ask Queen Bee for draft shots"><br><sub><b>Storyboard (v2.11):</b> Plan a film shot by shot. Queen Bee can draft shots in a normal chat message, and you choose what is imported.</sub></td>
    <td width="50%"><img src="docs/screenshots/43-media-shot-v211.png" alt="One shot with its finished prompt and the ways to send it on top, the start frame with a motion sketch and a take below on the left, and the camera, lens, light and mood controls on the right"><br><sub><b>Shot page (v2.11):</b> The prompt and every way to send it stand on top. Draw arrows, boxes and notes on a frame. The marks become words in the prompt, and your picture stays as it is.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/44-media-bible-v211.png" alt="Bible page with two characters and two color palettes, one of each locked"><br><sub><b>Bible (v2.11):</b> Describe a character or a palette once, lock it, and use it in every shot.</sub></td>
    <td width="50%"><img src="docs/screenshots/45-media-reel-v211.png" alt="Reel page with trimmed clips, draft voice lines, export settings and two finished clips"><br><sub><b>Reel (v2.11):</b> Trim and join clips, add music and a draft voice, and export with the FFmpeg on your PC. The graphics card is not used.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/46-media-connections-v211.png" alt="Connections page with cards for Higgsfield credits, ComfyUI on this PC, FFmpeg and bee protection"><br><sub><b>Connections (v2.11):</b> A tool gets its buttons only after its check passed. A paid Higgsfield run always needs your own click, and Claude bees do not get its tools.</sub></td>
    <td width="50%" valign="top"><sub><b>Three ways to make a picture or clip:</b><br><br><b>By hand:</b> Open Kling or Higgsfield in the built-in Browser with the prompt copied and the frames ready in a folder, then import the result.<br><br><b>On your PC:</b> Send a shot to your own ComfyUI. Only one GPU job runs at a time. Video workflows are experimental.<br><br><b>With credits:</b> Sign in to Higgsfield and confirm one run at a time. A run without a clear answer is never sent again.<br><br>Finished clips stay on your PC and are not part of a Hivemind backup. Reference pictures are.</sub></td>
  </tr>
</table>

### New in v2.10 — Self-Aware Queen & 1-Click Chat Control
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/41-app-action-card-v210.png" alt="Chat with Queen Bee showing an action card that raises the Wave 0 proof budget with Dismiss and Apply buttons, and above it a finished spellcheck change with an Undo button"><br><sub><b>Ask in chat, confirm with 1 click (v2.10):</b> Queen Bee suggests the change, the card shows the old and new value, and nothing changes until you click <b>Apply</b>. Most changes have <b>Undo</b>.</sub></td>
    <td width="50%" valign="top"><sub><b>Self-Aware Queen:</b> Queen Bee can look up the app's current settings and answer questions about them. Keys show only as set or not set.<br><br><b>Raise a proof limit in place:</b> Used launches, gates and approvals stay as they are.<br><br><b>Live quota for every subscription:</b> Limits refresh for all signed-in plans, plan upgrades are picked up, and Codex Pro works with its weekly-only limit.</sub></td>
  </tr>
</table>

### New in v2.9 — Smart Production Methods, Built-In Exceptions & Wave 0 Proof Gates
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/39-method-step-v29.png" alt="Guided Project Creator on Step 4 Method showing two compared production methods (Recommended vs Challenged Risk), Wave 0 Proof Gate summary, built-in exceptions, and Approve and Lock Method"><br><sub><b>Discover &amp; challenge methods first (v2.9):</b> Step 4 compares at least two distinct method families with real asset math, challenges whether tests could false-pass, and locks approval to your concept art.</sub></td>
    <td width="50%"><img src="docs/screenshots/40-proof-gate-pivot-v29.png" alt="Wave 0 Proof Gate and Pivot Card in Chat showing Wax Seal Passed beside Proof Seal Method Pivot, three captured game proof frames, active exceptions, Merge Systems Code Only, and Switch Method buttons"><br><sub><b>Prove the hardest case before scaling (v2.9):</b> Independent visual critic + real captures gate scaling. Keep good systems code via separate Merge while switching methods with one click.</sub></td>
  </tr>
</table>

### New in v2.8 — The Right Model for Each Department
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/37-studio-specialty.png" alt="Hive Studio Setup with the UI and HUD department open, showing its Specialty set to UI and UX, the automatic Claude Lead on Opus 5.6 and a suggested Codex Lead with its own quota"><br><sub><b>Department specialties (v2.8):</b> Each department tries the models that suit its work first. Models on SAVE or out of quota are skipped, and a Lead you pick always wins.</sub></td>
    <td width="50%"><img src="docs/screenshots/38-model-matching.png" alt="Options page Routing and Queen Speed with two switches: Specialty first, fall back to quota order, and Match the Claude model to the difficulty"><br><sub><b>Match models to the work (v2.8):</b> Sonnet 5.5 for light reading, Opus 5.5 for routine work, Opus 5.6 for hard work and every retry. Both switches can be turned off.</sub></td>
  </tr>
</table>

### New in v2.7 — Guided Project Creator
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/35-guided-creator-concept-art.png" alt="Guided Project Creator on the concept art step for a synthetic game, showing three generated pictures with Approve, Reroll, Tweak and Upload Image buttons"><br><sub><b>Approve the look first (v2.7):</b> Three concept pictures per project, made by Gemini or uploaded by you, with <b>Yeah</b>, <b>Reroll</b> and <b>Tweak</b>.</sub></td>
    <td width="50%"><img src="docs/screenshots/36-guided-creator-launch.png" alt="Guided Project Creator summary showing the new project folder, a three-wave plan, approved pictures and eight Studio departments with their folders"><br><sub><b>Ready to launch (v2.7):</b> Folder, design bible, wave plan, first local commit and mapped Studio departments. No AI starts until you ask.</sub></td>
  </tr>
</table>

### New in v2.6 — Hivemind Studio, 3-Seat Review Council, Honey Climb & Wax Seal
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/31-studio-hive-view.png" alt="Hivemind Studio cutaway beehive floor plan showing Queen's Chamber, eight equal-sized departments with active rooms glowing in place, Wax Seal check status, and live Studio bees"><br><sub><b>Hivemind Studio — Hive View (v2.6):</b> Cutaway beehive floor plan with Queen's Chamber, active department rooms glowing in place, and <b>Wax Seal</b> verification.</sub></td>
    <td width="50%"><img src="docs/screenshots/32-studio-department-room.png" alt="Inside a Hivemind Studio department room showing the Lead bee, buzzing worker bee, Pollen Queue checklist, and Selected Worker / Dept Lead & Memory inspector"><br><sub><b>Department Room &amp; Pollen Queue (v2.6):</b> Enter any room to inspect its Lead bee, buzzing workers, structured task queue, and department memory.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/33-studio-setup.png" alt="Hive Studio Setup modal showing Game Dev, Web App, Desktop App and Blank presets, workspace isolation mode, opt-in Honey Climb and Ever-Buzz switches, and editable department owned folders"><br><sub><b>Studio Setup (v2.6):</b> Presets, unlimited customizable departments, owned-folder routing, and opt-in <b>Honey Climb</b> &amp; <b>Ever-Buzz</b> switches.</sub></td>
    <td width="50%"><img src="docs/screenshots/34-studio-council.png" alt="Built-in 3-Seat Collaborative Review Council tab showing Round 1 Propose, Round 2 Critique, Round 3 Vote, unanimous 3-0 headcount, 183/183 weighted score, and co-edited plan sections"><br><sub><b>3-Seat Review Council (v2.6):</b> 3-round read-only collaborative council with live cost quotes, raw headcount + weighted tally, and shared-plan sign-off.</sub></td>
  </tr>
</table>

### New in v2.5.0 — Unified Plugins & Skills Store and CLI & Model Updates
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/13-plugins-skills-store.png" alt="Unified Plugins & Skills Store merging Claude Code, Antigravity, Codex and Hivemind plugins, skills, connectors, themes and bridges into one searchable storefront"><br><sub><b>Plugins &amp; Skills Store (v2.5.0):</b> Browse &amp; Installed tabs, Claude / Antigravity / Codex filters, reviewed shelves, and one-click skill sharing.</sub></td>
    <td width="50%"><img src="docs/screenshots/14-cli-model-updates.png" alt="CLI & Model Updates screen showing installed Claude Code, Codex and Antigravity CLIs, live lock states, Opus 5.6 model catalog and automatic update switches"><br><sub><b>CLI &amp; Model Updates (v2.5.0):</b> Official CLI updates, live model discovery (Opus 5.6), and independent auto-refresh toggles.</sub></td>
  </tr>
</table>

### Workspace, Orchestration & Stage Tabs
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/11-first-time-setup.png" alt="First-Time Setup welcome screen: detected AI tools on the right, and a Smart Default card on the left that picks Fable 5.2 as Queen Bee with Claude Code, Codex and Google Claude as workers"><br><sub><b>First-Time Setup:</b> Auto-detected AI CLIs and one-click Smart Default routing.</sub></td>
    <td width="50%"><img src="docs/screenshots/10-bees-live-status.png" alt="Bees panel with four running bees, each showing a one-line status such as Reading session_verify.js, Editing badge.html or Running tests"><br><sub><b>Live Bees Panel:</b> Queued, buzzing and finished worker bees with live single-line status.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/08-plan-and-browser.png" alt="Plan checklist for planned.md next to the built-in Browser panel"><br><sub><b>Plan &amp; Built-In Browser:</b> Live <code>planned.md</code> checklist side by side with the native signed-in Browser.</sub></td>
    <td width="50%"><img src="docs/screenshots/15-diffs-panel.png" alt="Diffs tab showing repository git diffs and review view inside the main workspace"><br><sub><b>Diffs &amp; Code Review:</b> Inspect live repository changes without leaving the app.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/16-terminal-panel.png" alt="Integrated Terminal tab inside the Hivemind Desktop workspace"><br><sub><b>Integrated Terminal:</b> Run project commands directly inside a dockable workspace tab.</sub></td>
    <td width="50%"><img src="docs/screenshots/17-board-graph.png" alt="Studio Graph tab visualizing Queen Bee and active worker coordination in a hex graph alongside the live worker table"><br><sub><b>Studio Graph:</b> Visual hex overview of Queen Bee and active worker tasks.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/18-scheduled-tasks.png" alt="Scheduled tasks tab showing recurring automated runs and starter templates"><br><sub><b>Scheduled Tasks:</b> Recurring automated jobs and ready-to-use starter templates.</sub></td>
    <td width="50%"><img src="docs/screenshots/19-sketchpad-annotate.png" alt="Sketchpad and image annotation canvas tab inside Hivemind Desktop"><br><sub><b>Sketchpad &amp; Annotations:</b> Draw mockups or annotate screenshots straight into chat.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/20-arcade-games.png" alt="Built-in Arcade tab with Flappy Bee and mini-games to play while bees work"><br><sub><b>Built-In Arcade:</b> Quick break games right inside the workspace while long waves run.</sub></td>
    <td width="50%"><img src="docs/screenshots/05-chat-import-modal.png" alt="Import chats window listing Claude Code, Codex and Antigravity chats"><br><sub><b>Chat Import:</b> One-click import and sync from Claude Code, Codex and Antigravity.</sub></td>
  </tr>
</table>

### Layouts, Appearance & Customization
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/02-minimal-usage-narrow.png" alt="Minimal Live Usage mode with hover pace tooltip and compact narrow right sidebar"><br><sub><b>Minimal Usage &amp; Narrow Rail:</b> Compact usage bars with instant pace hover tooltips.</sub></td>
    <td width="50%"><img src="docs/screenshots/03-horizontal-dock-custom.png" alt="Custom layout with System Metrics and Live Usage as strips along the top and Protocol and Wave along the bottom"><br><sub><b>Custom Edge Docking:</b> Drag any panel into horizontal strips, splits, or pop-out windows.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/07-zone-backgrounds.png" alt="Workspace with a different background image behind the left sidebar, the chat and the right sidebar"><br><sub><b>Per-Zone Backgrounds:</b> Independent images or slideshows behind left, chat, and right zones.</sub></td>
    <td width="50%"><img src="docs/screenshots/06-visual-customizer.png" alt="Appearance settings with the four UI styles, color themes, seasonal effects and panel glass options"><br><sub><b>Visual Customizer:</b> Four UI styles, accent themes, seasonal effects, and glass controls.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/09-background-settings.png" alt="Options showing the Global background page with the Image animation menu and the Pan speed slider, next to the Left Side Panel, Right Side Panel and Main Chat background pages"><br><sub><b>Background Controls:</b> Image animation, pan speed, dimness, and zone selectors.</sub></td>
    <td width="50%"><img src="docs/screenshots/28-ai-head-settings.png" alt="AI Head settings for the optional 3D/2D honeycomb AI head chat backdrop"><br><sub><b>Honeycomb AI Head:</b> Optional reactive 3D/2D AI head backdrop behind the chat.</sub></td>
  </tr>
</table>

### Routing, Tools, Safety, Storage & Companion Settings
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/29-routing-models.png" alt="Smart Capability Routing and Coordinator settings page"><br><sub><b>Smart Routing &amp; Coordinator:</b> Capability routing, remembered picks, model matching, and coordinator speed settings.</sub></td>
    <td width="50%"><img src="docs/screenshots/27-rules-editor.png" alt="Global and project Rules editor with one-click import from Claude, Codex and Antigravity"><br><sub><b>User &amp; Project Rules:</b> Edit global rules and import existing rules from your other CLIs.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/26-workflows.png" alt="Saved Workflows settings page for reusable multi-step prompts"><br><sub><b>Saved Workflows:</b> Reusable prompt workflows and templates.</sub></td>
    <td width="50%"><img src="docs/screenshots/04-extensions-bridges.png" alt="Classic Extensions overview with skills, rules, masked MCP servers, themes and Cross-CLI Bridges"><br><sub><b>Skills, MCP &amp; Cross-CLI Bridges:</b> Share skills, rules and non-secret MCP servers across CLIs.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/21-storage-cleanup.png" alt="Storage & Cleanup settings showing disk breakdown, backup rotation, 30-day attachment quarantine and custom voice models folder"><br><sub><b>Storage &amp; Cleanup:</b> Bounded backup rotation, 30-day self-healing attachment quarantine, and custom voice models folder.</sub></td>
    <td width="50%"><img src="docs/screenshots/22-safety-permissions.png" alt="Safety & Permissions settings showing Agent Browser permissions, concurrency caps and hardware guards"><br><sub><b>Safety &amp; Browser Permissions:</b> Revocable per-site Agent Browser approvals, concurrency caps, and hardware guards.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/12-browser-import-passwords.png" alt="Options showing Browser Import and Passwords: Chrome, Edge and Firefox detected for import, and a local password vault with masked logins and a duplicate tag"><br><sub><b>Browser Import &amp; Password Vault:</b> Import Chrome/Edge/Firefox profiles and manage encrypted local logins.</sub></td>
    <td width="50%"><img src="docs/screenshots/23-voice-audio.png" alt="Voice & Read Aloud settings for dictation and speech playback engines"><br><sub><b>Voice &amp; Read Aloud:</b> Dictation and streaming voice playback (Edge Online, Piper, Kokoro, Whisper, Windows).</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/24-backup-sync-peers.png" alt="Backup, Sync & Peers settings for encrypted backups, sync folders and LAN peer collaboration"><br><sub><b>Backup, Sync &amp; LAN Peers:</b> Encrypted <code>.hmdbackup</code> archives, folder sync, and opt-in LAN collaboration.</sub></td>
    <td width="50%"><img src="docs/screenshots/25-remote-companion.png" alt="Remote Companion settings for pairing a phone over local Wi-Fi to approve actions"><br><sub><b>Remote Companion:</b> Pair a phone over local Wi-Fi to monitor waves and approve cards.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/30-keybinds-shortcuts.png" alt="Keybinds and shortcuts settings page"><br><sub><b>Keybinds &amp; Shortcuts:</b> Customize every keyboard shortcut and mouse gesture.</sub></td>
    <td width="50%"><img src="docs/screenshots/01-main-workspace.png" alt="Full Hivemind Desktop main workspace showing chats, Queen Bee, live usage, model controls and bees"><br><sub><b>Main Workspace:</b> Everything coordinated in one single GPU-safe desktop window.</sub></td>
  </tr>
</table>

<sub>All screenshots use 100 % synthetic demo data and pass an automated DOM privacy scan. Regenerate with <code>npm run docs:screenshots</code> and <code>node scripts/v250_gallery_screenshots.mjs</code>.</sub>

## Install

**Windows 10 or 11 (x64)**

1. Install [Node.js 22 or newer](https://nodejs.org) and at least one AI CLI, signed in with your own account. A local
   Ollama or LM Studio server also works.
2. Download `Hivemind-Desktop-Setup.exe` from the [latest release](../../releases/latest) and run it. The installer is
   not code-signed, so Windows SmartScreen may warn you. The
   [FAQ](docs/FAQ.md#why-does-windows-smartscreen-warn-when-i-run-setupexe) explains how to verify the file.
3. On the setup pages, select your CLIs and, under Import Chats from Other CLIs, the chat folders to bring in. Start
   Hivemind Desktop, take the one-minute Quick Tour, add a project folder and send your first message.

**From source (any OS with Node.js 22+)**

```sh
git clone <this repository>
cd Hivemind-Desktop
npm start    # serves http://127.0.0.1:4789 (no npm install: there are no dependencies)
```

<details>
<summary>Developer commands</summary>

```sh
npm test                  # full test suite (node --test)
npm run check             # syntax check of every server, test, script and web module
npm run demo              # UI preview with synthetic data in a throwaway folder
npm run docs:screenshots  # regenerate docs/screenshots/*.png from synthetic data (headless Chrome or Edge)
npm run smoke             # read-only live check of CLI discovery and usage readings
npm run desktop:build     # build the Windows shell (cargo build --release)
```

On Windows PowerShell, use `npm.cmd` if the script execution policy blocks `npm`. App data is stored in
`%APPDATA%\HivemindDesktop` (macOS: `~/Library/Application Support/HivemindDesktop`, Linux:
`~/.config/HivemindDesktop`). Set `HIVEMIND_DESKTOP_DATA_DIR` to use another folder.

</details>

## Chat commands

Messages go to Queen Bee. A leading slash sends the task straight to one model, and Queen Bee still reviews the result.

| Command | Model | Command | Model |
|---|---|---|---|
| `/o` | Claude Code: Opus | `/n` | Antigravity: Gemini Neon |
| `/f` | Claude Code: Fable | `/q` | Qwen Code |
| `/a` | Codex: Astra | `/c` | GitHub Copilot CLI |
| `/g` | Antigravity: Google Claude Opus | `/d`, `/oc` | Aider, OpenCode |
| `/l` | Best local model | | |

Add `/low`, `/med`, `/high` or `/extra` to set the effort, `[context: path]` to point the model at files, or
`/<skill-name>` to load a skill. Example: `/a /high Add rate limiting to /v1/login [context: src/middleware/]`

## Privacy and account safety

- **Official CLIs only.** Hivemind starts the unmodified vendor CLIs you installed and signed in to. It does not spoof
  tokens, patch binaries or send traffic through third-party relays.
- **Account safety guards.** A Claude concurrency cap and cooldown, a parallel-worker limit, staggered starts, and an
  optional official API-key mode.
- **Local only.** The server listens on `127.0.0.1`, refuses requests whose `Host` header is not a loopback address,
  and requires an access token that changes on every launch. Worker and terminal processes never receive that token.
- **Encrypted secrets.** API keys are encrypted with Windows DPAPI, and MCP secrets are shown as `••••`.
- **No telemetry.** There are no analytics or crash reports. Besides your CLIs, the app only contacts Anthropic's and
  OpenAI's usage endpoints for live usage readings (with your existing sign-in), GitHub Releases for update checks (on
  by default, with a switch to turn them off), and the services behind features you choose to use, such as voice,
  image generation with your own API key, YouTube captions and the built-in Browser.
- **Hardware guards.** Heavy jobs wait when free RAM, CPU, GPU or VRAM use passes the limits you set, so the PC stays
  responsive.

The [FAQ](docs/FAQ.md#account-safety--the-consumer-plan-ban-reports) covers account safety in detail, including the
reported consumer-plan bans around third-party wrappers. You are responsible for following each AI vendor's terms of
service.

## Documentation

- [Tutorial](docs/TUTORIAL.md): a full walkthrough of setup and every feature.
- [FAQ](docs/FAQ.md): account safety, SmartScreen, privacy and security, hardware guards and chat import.
- [Changelog](CHANGELOG.md): what changed in each release.
- [Third-party licenses](THIRD_PARTY_LICENSES.md): Tauri and Rust crates, WebView2, and the vendor CLI notice.

## License

Hivemind Desktop is released under the [MIT License](LICENSE). © 2026 Hivemind Desktop Contributors. It does not bundle
or redistribute any vendor's AI CLI.

Built with **Claude**, **Gemini**, and **OpenAI Codex**.
