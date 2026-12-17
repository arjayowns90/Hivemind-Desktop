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

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/11-first-time-setup.png" alt="First-Time Setup welcome screen: detected AI tools on the right, and a Smart Default card on the left that picks Fable 5.2 as Queen Bee with Claude Code, Codex and Google Claude as workers"><br><sub>First-time setup: found AI tools and a one-click Smart Default.</sub></td>
    <td width="50%"><img src="docs/screenshots/12-browser-import-passwords.png" alt="Options showing Browser Import and Passwords: Chrome, Edge and Firefox detected for import, and a local password vault with masked logins and a duplicate tag"><br><sub>Browser import and the encrypted local password vault.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/10-bees-live-status.png" alt="Bees panel with four running bees, each showing a one-line status such as Reading session_verify.js, Editing badge.html or Running tests"><br><sub>Running bees, each with a live status line.</sub></td>
    <td width="50%"><img src="docs/screenshots/07-zone-backgrounds.png" alt="Workspace with a different background image behind the left sidebar, the chat and the right sidebar"><br><sub>A separate background for each sidebar and the chat.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/08-plan-and-browser.png" alt="Plan checklist for planned.md next to the built-in Browser panel"><br><sub>Plan checklist next to the built-in Browser.</sub></td>
    <td width="50%"><img src="docs/screenshots/03-horizontal-dock-custom.png" alt="Custom layout with System Metrics and Live Usage as strips along the top and Protocol and Wave along the bottom"><br><sub>A custom layout with panels docked along the edges.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/09-background-settings.png" alt="Options showing the Global background page with the Image animation menu and the Pan speed slider, next to the Left Side Panel, Right Side Panel and Main Chat background pages"><br><sub>Background settings: image animation, pan speed and zones.</sub></td>
    <td width="50%"><img src="docs/screenshots/06-visual-customizer.png" alt="Appearance settings with the four UI styles, color themes, seasonal effects and panel glass options"><br><sub>UI styles, color themes and panel options.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/04-extensions-bridges.png" alt="Extensions settings with skills, rule files, MCP servers with masked secrets, a theme plugin and Cross-CLI Bridges"><br><sub>Skills, rules, MCP servers, plugins and bridges.</sub></td>
    <td width="50%"><img src="docs/screenshots/05-chat-import-modal.png" alt="Import chats window listing Claude Code, Codex and Antigravity chats"><br><sub>Importing chats from other CLIs.</sub></td>
  </tr>
</table>

<sub>All screenshots use synthetic demo data and are generated with <code>npm run docs:screenshots</code>.</sub>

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
- [Changelog](CHANGELOG.md): what changed in each release, v1.1.0 through v1.3.12.
- [Third-party licenses](THIRD_PARTY_LICENSES.md): Tauri and Rust crates, WebView2, and the vendor CLI notice.

## License

Hivemind Desktop is released under the [MIT License](LICENSE). © 2026 Hivemind Desktop Contributors. It does not bundle
or redistribute any vendor's AI CLI.

Built with **Claude**, **Gemini**, and **OpenAI Codex**.
