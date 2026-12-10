# Changelog

All notable changes to Hivemind Desktop. Dates are omitted on purpose; see the GitHub releases for build artifacts.

## v1.2.3

**Installer**
- New **Import Chats from Other CLIs** setup page after **Select Installed AI CLIs**. It detects the Claude Code,
  Codex CLI and Antigravity chat folders read-only (folder checks only, zero child processes). Each has a checkbox,
  an editable path and a **Browse...** button, and shows **Failed to locate your files** when a folder isn't found.
- Both setup pages now also show on interactive upgrades; silent (`/S`), passive (`/P`) and updater (`/UPDATE`)
  installs skip them.
- `installer_preset.json` gained an optional `chatImport` object, written as UTF-16LE with every path JSON-escaped,
  so any folder name round-trips safely.
- On first launch the picked folders are imported once in the background (newest 200 chats), deduplicated by session
  id. The folders are remembered in `settings.chatImportDirs` and scanned by every later **↓ Import**.

**Welcome & Quick Tour**
- A one-time **Welcome to Hivemind Desktop** card plus a 6-step spotlight tour of the real UI, with Back, Next /
  Finish, Skip Tour, a step counter and Esc. It is never shown in demo or screenshot runs.
- **Replay Quick Tour** is in Settings → Window, Tray & Startup and in Quick Search.

**Docking & layout (2cord)**
- Drag a divider to the window edge to dock a pane fully closed into an edge tab; double-click a divider to step a
  pane down or close it.
- Press-and-hold to move a pane, a full-window **Visual Layout Editor** (`Alt+L`), layout undo (`Ctrl+Z`), and mirror
  and emergency-reset actions.

**Shell & navigation**
- **Quick Search** (`Ctrl+K`) over threads, projects, panels, Settings pages and actions.
- Discord-style **Keybinds** page: record, add, disable or delete any shortcut or mouse gesture.
- **Close to system tray**, tray notifications, and an opt-in **Start with Windows** switch.
- **Export as Markdown** for any thread.
- The saved layout and theme are embedded in the first page load, so the window opens already arranged.

## v1.2.2

- Seamless in-place NSIS upgrades: a newer installer closes the running app and replaces it without an uninstall step,
  and never touches the data folder.
- Right-click context menus on threads, projects, messages, bees and panels.
- Clickable web and file links in chat, plus an image side preview.
- **Context Meter** with a usage breakdown, an auto-compact limit and **Compact now**.
- **Draft to `notes.md`** with a one-click hand-off to Queen Bee, and **Steer a Bee** (add to a queued bee, queue a
  follow-up, or interrupt and steer a running one).

## v1.2.1

- Slimline UI with inline voice inside the chat box.
- Four-section Bees panel: Queen Bee, Queued, Buzzing Now and Finished.
- Chat box **+** menu and per-conversation **Permissions** (Turbo, Request Review, Read-Only).
- **Scheduled Tasks** with templates, Run Now and run history.
- NSIS **Select Installed AI CLIs** page and a first-launch setup bar; new hexagon app icon.

## v1.2.0

- UI parity across the panels, plus a responsive dock with an automatic horizontal strip mode on wide edges.
- Plugins, skills, MCP servers and Cross-CLI Bridges.
- One-click chat import from Claude Code, Codex and Antigravity.
- Windows 10 zero-flash startup fix and public documentation.

## v1.1.0

- Standalone Tauri 2 desktop app with a splash screen and per-launch access token.
- FlexLayout docking, layout profiles and multi-monitor pop-outs.
- Visual customizer and the seasonal swapper.
- NSIS installer.
