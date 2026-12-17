# Hivemind Desktop: Tutorial

This tour covers installation, your first project, and every major feature: chatting with Queen Bee, slash shortcuts,
usage tracking, docking, the visual customizer, extensions, chat import, scheduled tasks, right-click menus, the
Context meter, Draft-to-`notes.md`, steering a running bee, and Quick Search, keybinds and the system tray.

> All screenshots in this guide use synthetic demo data: the `acme-web-app` sample project, fake usage readings and
> made-up chats. They were captured with `node scripts/v12_docs_screenshots.mjs`.

![Main workspace](screenshots/01-main-workspace.png)

---

## 1. Requirements & Installation

**You need:**

- **Windows 10 or 11, 64-bit (x64).**
- **Node.js 22 or newer** from [nodejs.org](https://nodejs.org) (LTS is fine). Hivemind's local server runs on Node.
  Check it with `node --version` in a terminal.
- **At least one AI tool you already use**, installed and signed in with your own account. Any of: Antigravity (`agy`),
  Claude Code (`claude`), Codex CLI (`codex`), Qwen Code (`qwen`), GitHub Copilot CLI (`copilot`), Aider (`aider`),
  OpenCode (`opencode`). You can also use a local model server instead (Ollama or LM Studio).
- **Microsoft Edge WebView2 Runtime**, which is already part of current Windows 10 and Windows 11.

**Install:**

1. Download `Hivemind-Desktop-Setup.exe` from the project's **Releases** page.
2. Double-click it and follow the installer.
3. Start **Hivemind Desktop** from the Start menu.

**Pick your AI CLIs during setup.** Just before the last installer screen, a **Select Installed AI CLIs** page lists
every supported CLI (plus local models via Ollama / LM Studio). The ones it finds on this computer are already ticked and
marked *(detected)*. Tick or untick as you like. On first launch Hivemind puts your selected CLIs first and keeps the
ones you left unticked on **Save**, so they're never picked automatically. You can change this any time. The choice
is applied once, so later launches keep your own edits. This page stores only the CLI names, never user names.

**Import chats from other CLIs.** The next installer page, **Import Chats from Other CLIs**, looks (read-only) for the
chat history folders of **Claude Code** (`.claude\projects` in your user folder), **Codex CLI** (`.codex\sessions`)
and **Antigravity** (`.gemini\antigravity\brain`). Each one has a checkbox, the folder path in an editable box, and a
**Browse...** button:

- Folders that were found are ticked and filled in already.
- A folder that wasn't found shows **Failed to locate your files** next to **Browse...**. Click **Browse...**, pick the
  folder yourself, and the box is ticked for you.

On first launch Hivemind imports the ticked folders once, in the background, without ever writing to them. Chats are
matched by their session id, so nothing is imported twice, and your chosen folders are remembered for every later
**↓ Import**. The only paths the installer saves are the folders shown on this page.

A slim **Installer setup** bar at the top of the chat then shows each selected CLI. It's a green **✓ Ready** when the
CLI is ready to use. It's an amber **Sign in** button when the CLI still needs you to log in: click it to open the CLI
Terminal tab, ready to run that CLI's sign-in command (for example `agy login` or `codex login`). If a CLI wasn't
found, its button says **Not found** and opens **Settings → CLI Paths & Local Models** instead. Click **×** to hide the
bar for good.

> **Windows SmartScreen warning?** The installer is an unsigned indie build, so Windows may say *"Windows protected
> your PC"*. Click **More info → Run anyway** only if you downloaded it from the official Releases page. You can also
> check its SHA-256 checksum or build it from source yourself. See the [FAQ](FAQ.md#why-does-windows-smartscreen-warn-when-i-run-setupexe).

**Updating is in place.** Run a newer `Hivemind-Desktop-Setup.exe` over an existing install and it upgrades in place,
with no "uninstall first" prompt. It closes a running Hivemind, replaces the program files and keeps your data folder
(`%APPDATA%\HivemindDesktop`: projects, threads, layouts, keys) untouched. Interactive upgrades show the CLI and
chat-import pages again so you can review them; silent (`/S`), passive (`/P`) and automatic (`/UPDATE`) updates
skip them. Uninstalling never deletes your data folder either.

**Prefer running from source?** Clone the repository, then run `npm start` and open the printed `http://127.0.0.1:4789`
address in your browser. There's no `npm install` step, because there are zero dependencies.

---

## 2. First Launch & Adding a Project

When Hivemind starts, an animated hive splash appears while the local server boots: a glowing honey hive on a tile
floor, with electric flashes inside it, dripping honey, pixel bees and a quiet hive hum (the button in its bottom-right
corner mutes it). When the app is ready, the main window opens behind the splash with a quick honeycomb reveal, and the
splash fades away about a second and a half later.

**First-Time Setup.** On a fresh install, a full-window **Welcome to Hivemind Desktop** setup screen opens first. The
left side lists three steps (**AI Tools**, **Queen & Workers**, **Preferences**) and a **Quick Start: Smart Default** card.
Smart Default is picked from the AI Model Rankings for the tools found on your PC: it shows your Queen Bee, worker order,
scout and image model, and parks missing tools on SAVE. Click **Use Smart Default** to accept it in one click, walk the
three steps to choose your own Queen, worker order, theme and protocol, or click **Skip**. Run it again any time from
**Options → General → Window & Startup → Window & Tray → Run First-Time Setup**.

![First-Time Setup](screenshots/11-first-time-setup.png)

**Welcome & Quick Tour.** After setup, a **Welcome to Hivemind Desktop** card appears. Click
**Start Quick Tour** for a 6-step walkthrough: each step dims the window and lights up the real panel it describes
(Projects & Threads, the Chat & Commands strip, Live Usage & Model Controls, Protocol & Wave + Bees, Docking & the
Layout Editor, and Quick Search, Keybinds & the System Tray). Use **Back**, **Next** / **Finish** or the arrow keys;
**Skip Tour** or **Esc** closes it. It only opens on its own once. Replay it any time from
**Settings → Window, Tray & Startup → Replay Quick Tour**, or press **Ctrl+K** and type *Replay Quick Tour*.

**Auto-detection.** On launch, Hivemind looks for the official AI CLIs in their usual install folders and on your
`PATH`. It also checks for local model servers on your own machine: **Ollama** on `127.0.0.1:11434` and **LM Studio**
(or any OpenAI-compatible server) on `127.0.0.1:1234`. Everything it finds appears under **Model Controls**; tools it
can't find are listed as *not installed*. If a CLI lives somewhere unusual, set its path in
**Settings → CLI Paths & Local Models**.

**Add a project:**

1. In the **Projects & Threads** panel (top-left), click the **New project** folder button in the top row, next to
   **+ New chat** and **↓ Import**.
2. Give it a name and paste the folder path of your code project.
3. Click the project to make it active. The top bar shows it, and the git indicator shows its branch and number of
   changed files.

Projects appear as expandable folders inside the **Hivemind** group, each holding its own threads (conversations).
Click **+ New chat** (pinned at the top of the panel) to start one, or the **+** on a project folder to start one inside
that project. To file an existing thread, click the folder icon on its row: native threads move into the project you
pick, and imported CLI threads are copied into it. Chats imported from other CLIs are listed below a slim
**IMPORTED CHATS** divider.

---

## 3. Talking to Queen Bee & Slash Shortcuts

**Normal chat goes to Queen Bee.** Type a message without a leading slash, and **Queen Bee** reads it. Queen Bee is a
planner and reviewer that **never edits your files itself** (it's read-only). It answers questions, breaks work into
tasks, and dispatches **worker bees** (the CLIs) to do the actual coding. She uses the lowest effort that does the job
(medium unless she gives a reason for more). When a worker finishes, Queen Bee reviews the
result before anything is marked done.

**Slash shortcuts send a task straight to one worker.** The **Commands** strip docked above the chat has a clickable
pill for each shortcut. Click a pill to put the shortcut at the start of your message, and click it again to remove it.

| Shortcut | Worker |
|---|---|
| `/g` | Google Claude (Opus, via Antigravity) |
| `/o` | Claude Code: Opus |
| `/a` | Codex CLI: Astra |
| `/f` | Claude Code: Fable |
| `/n` | Gemini Neon (via Antigravity) |
| `/q` | Qwen Code |
| `/c` | GitHub Copilot CLI |
| `/l` | Best local model (Ollama / LM Studio) |

**Effort flags** go after the worker shortcut: `/low`, `/med`, `/high`, `/extra`.

**Context.** The `[context: …]` pill inserts a bracket for pointing the worker at specific files or folders. The
cursor lands inside it, ready for you to type.

Example:

```
/a /high Add a sliding-window rate limit to /v1/login [context: src/middleware/]
```

**The chat box toolbar.** Three slim controls sit inside the chat box:

- **`+` menu:** add files or photos, add folder context, @-mention a project file, insert slash commands & skills,
  reach Plugins & MCP, sketch on the built-in sketchpad, or toggle 🌐 web search / 🔬 deep research for the next
  message. With either one on, Queen Bee (and read-only Claude bees) can search the web and open pages for that
  message; without it she only reads your project files.
- **Model / Effort pill:** shows who will answer (Queen Bee or a pinned worker) and at what effort; click it to change
  either for this conversation.
- **🛡 Permissions pill (e.g. `🛡 Turbo ▾`):** sets this conversation's mode: **Turbo** runs dispatches automatically,
  **Request Review** pauses each plan for your Approve / Reject, and **Read-Only** never edits or dispatches workers.
  Choose **Use settings default** to inherit the global default from Settings → Safety.

The worker's live output appears in the chat as it runs. Follow it in the **Bees** panel (Queen Bee · Queued · Buzzing Now · Finished), and stop it anytime with the
■ button. One click is enough: the bee shows *Stopping…*, its whole process tree is ended and checked, and a stopped bee
is never started again (no follow-up, no rework). If something really can't be stopped you get an error message. Each
bee has a short name, either one Queen Bee picks (e.g. *Login fix*) or one made from its task (e.g. *Fix bee 2*).
If you stop every bee of a turn, Queen Bee skips her review and the chat says so.

**Stop, Send now and Alt+Enter.** While a chat is busy (Queen Bee thinking, a Direct reply running, or its bees queued
or buzzing), a red **Stop** button sits next to Send. It stops that chat's Queen Bee / Direct reply and all of its bees,
and skips the review. Other chats keep running. Messages you sent while it was busy stay **held** as chips above the
chat box until you click **Send now** on one or send a new message; then they go out one at a time, in order.

- **Enter** sends. While the chat is busy, the message waits in the queue.
- **Alt+Enter** sends right away. If Queen Bee (or the Direct model) is writing a reply, that reply is stopped and your
  message goes now. If only bees are working, they keep working and Queen Bee starts on your message at once; their
  review follows when she is free (only one Queen Bee run per chat at a time). **Send now** on a queued chip does the same.
  With an empty chat box, **Alt+Enter** sends the oldest queued message now (like its chip's **Send now**).
- **Shift+Enter** adds a new line.

**Images.** Click any image in the chat, an image attachment, or a thumbnail in the chat box to see it full-window. Click
it or press **Esc** to close. **Right-click → Open in Side Panel** still opens it beside the chat.

---

## 4. Usage Tracker, Pace Line & Protocols

**Live Usage** shows how much of each subscription's **weekly** and **5-hour** limits you've used. The readings come
straight from each official CLI.

- **Expanded** view: full stacked bars per provider, with a Day 1–7 (or 1h–5h) grid.
- **Minimal** view: one compact weekly track and one 5-hour track with a marker per provider. Toggle it with the
  **Minimal / Expand** button.
- **Pace line.** The colored tick on each bar is the *pace*: how much you'd have used by now if you spread your limit
  evenly over the week. Left of the tick means you're under pace; right of it means you're burning faster than
  average.
- **Instant hover tooltips.** Hover any bar, marker or pace tick to see the exact numbers, for example
  *"Google Claude · 7d 52% (+14 vs 38% pace) · resets in 4d 8h"*.

![Minimal usage with tooltip, narrow sidebar](screenshots/02-minimal-usage-narrow.png)

**Priority (Model Controls).** Each model card has a mode:

- **BURN**: use it freely (useful for quota that resets soon).
- **NORMAL**: use it while it's at or under its pace line.
- **SAVE**: never picked automatically. A slash shortcut can still use it for one task.

**Drag the cards left or right** to set the order Hivemind tries models in.

**Protocols (Protocol & Wave)** control how much work runs at once:

| Button | What happens |
|---|---|
| **Full Tilt** | Workers run in parallel, up to your *max parallel workers* limit. |
| **Normal** | One worker at a time. |
| **Wind Down** | Active work finishes; nothing new starts. |
| **End Now** | Cancels the queue and immediately stops every running worker, including its whole process tree. |

The **Start / Pause** button reads **Pause** only while work is running (it switches to Wind Down). It reads **Start**
when work is paused (click to resume) or when nothing is running. With nothing running and an open wave in `planned.md`,
it sends Queen Bee "Start the next open wave in planned.md: <wave>" (your unsent draft stays in the chat box). With
no open wave, it doesn't change anything; it reminds you to message Queen Bee to start work. It never sets Wind Down.

The **Wave** box shows progress through your project's plan (`planned.md`), for example *"Wave 4 — Auth & Sync · 4/6 done"*.

---

## 5. FlexLayout Docking, Horizontal Edges & Multi-Monitor Pop-Outs

Every panel (Chat, Live Usage, Model Controls, Bees, Projects & Threads, System Metrics, Commands, and more) can be
moved.

- **Drag & drop with 5 zones.** Drag a panel's tab onto another panel. Drop it on the **left, right, top or bottom**
  edge to split, or in the **center** to stack it as a tab. A preview shows where it will land.
- **Splitters.** Drag the lines between panels to resize them.
- **Edge tabs (edge docking).** Drag a divider all the way to the window edge and the pane docks fully closed into
  a slim **edge tab**. Click the tab to bring the pane back. Double-clicking a divider steps a pane down, then closes it.
- **Hold-click to move.** Press and hold still on a pane for half a second (a ring grows under the pointer), then drag
  the pane anywhere. Moving early, scrolling or pressing **Esc** cancels.
- **Visual Layout Editor.** **Alt+L** opens a full-window editor for arranging panes. **Ctrl+Z** undoes the last
  layout change.
- **Narrow icon-only collapse.** When a column gets narrow (under about 360 px), button labels fold away to icons, so
  nothing is clipped. Hover an icon to see its name.
- **Wide-edge horizontal mode.** Dock a panel wide and short along the top or bottom edge, and it automatically
  switches to a horizontal strip layout. Projects & Threads becomes a row of chips, System Metrics becomes four gauges, and Protocol &
  Wave becomes a single row.
- **Lock Layout.** Click the 🔒 padlock in the top bar to hide drag handles and freeze splitters.
- **Pop-outs.** Click **↗** on any panel to open it in its own window, for example to put Live Usage on a second
  monitor. Close the window (or click *"Click to re-dock"*) to bring it back.
- **Layout Profiles.** The layout menu in the top bar switches between the built-in profiles: *Minimalist Gen 1*,
  *Command Center Gen 2*, *Coding Focus*, *Monitoring* and *Compact Dock*. You can also save your own profiles and
  import / export them as JSON.
- **Aspect-ratio auto-switching.** Hivemind remembers which profile you use for each window shape (portrait, narrow,
  16:9, 21:9 ultrawide, 32:9 super-ultrawide). Move the window to another monitor and the matching profile loads
  automatically.

![Custom layout with horizontal edge strips](screenshots/03-horizontal-dock-custom.png)

---

## 6. Visual Customizer & Seasonal Modes

Open **Settings** (⚙ in the top bar, or `Ctrl + ,`), then go to **Appearance & Customizer**.

![Appearance & Customizer](screenshots/06-visual-customizer.png)

- **Default look:** a calm, Antigravity-style **graphite** palette. Each AI provider has its own color: purple Google
  Claude (G-Opus), green Codex (Astra), orange Claude (Opus), red Fable, blue Gemini.
- **Dividers:** choose the splitter line color and thickness (1–4 px).
- **Background Surface:** solid color, a subtle pattern (Hex Grid, Dot Matrix, Carbon Weave, Topographic), or your
  own background image (PNG / JPEG / WebP / GIF up to 8 MB, stored only on your computer).
- **Panel Glass:** panel opacity, backdrop blur and background dimming, so panels can float over a pattern or image
  and stay readable.
- **Provider Bar Colors:** pick any color for each provider. *Reset Defaults* restores the originals.
- **Typography & Density:** font family, compact / balanced / cozy spacing, and UI scale (85–120 %).

**Seasonal swapper.** The season button in the top bar cycles
**Off → Winter → Spring → Summer → Autumn → Off**:

- **Winter:** falling snow that slowly piles up, a little snow plow that clears it, and winter critters.
- **Spring:** blossom petals and dandelion fluff. **Summer:** warm sunbeams, pollen motes and fireflies.
  **Autumn:** falling leaves that pile into a leaf bank you can kick. Each season has its own critters.
- **Off:** no animation at all (zero CPU).

---

## 7. Plugins, Skills, MCP & Cross-CLI Bridges

Open **Settings → Extensions** (or the puzzle-piece icon in the top bar).

![Extensions & Cross-CLI Bridges](screenshots/04-extensions-bridges.png)

- **Skills & Rules.** Hivemind auto-discovers `SKILL.md` skills from Claude Code, Antigravity and your project, plus
  rule files (`CLAUDE.md`, `AGENTS.md`). Click a pill to turn it on or off. Queen Bee and every worker get a short
  summary of the enabled ones.
- **Use a skill from chat.** Type `/<skill-name>`, for example `/code-review check the new limiter`, to load that
  skill's full instructions for the task.
- **MCP Servers.** Hivemind lists the MCP servers configured in Antigravity, Claude Code and Codex, and you can add your
  own. **Secret values are always masked** as `••••` and never sent to the UI. Use the toggle to enable or disable a
  server.
- **UI Plugins & Themes.** Install a plugin folder (it contains a `hivemind-plugin.json` manifest and can include a
  stylesheet, layout preset and skills) from a local folder or a public GitHub repository. Toggle or uninstall it
  anytime.
- **Cross-CLI Bridges.** Share your enabled skills, project rules (`AGENTS.md` ⇄ `CLAUDE.md`) and *non-secret* MCP
  definitions with your other CLIs. Click **Preview** first to see a dry run of exactly what would be created,
  updated or skipped. **Apply Bridge** never overwrites existing files, never copies secrets, and writes a `.bak`
  backup of every config file before editing it.
- **User Rules.** **Settings > User Rules** edits Hivemind's own global rules file (`rules.md` in Hivemind's data
  folder). **Import from Antigravity / Claude / Codex** copies your global `GEMINI.md`, `CLAUDE.md` and `AGENTS.md` into
  it once (those files are only read; repeated paragraphs are skipped). Queen Bee gets the text of every enabled rule
  file at the start of a session and again only when it changes; bees and Direct chats get a shorter copy.
- **Permission cards.** If one of Hivemind's own switches blocks what you asked for (web search off, END NOW or WIND
  DOWN, a folder outside the project, a Read-Only chat), a card appears in the chat. **Allow once** or **Always allow**
  opens only that switch and retries your request; **Deny** leaves everything as it was.

---

## 8. 1-Click CLI Chat Import & Voice Mode

**Import past chats.** In the **Projects & Threads** panel, click **↓ Import**. Hivemind lists your recent sessions from
**Claude Code**, **Codex** and **Antigravity**, read straight from those tools' local history files. Nothing is ever
written back to them. Search or filter by tool, then click **Import** on any chat to turn it into a Hivemind thread
and keep working on it with Queen Bee. Chats you've already imported show **Imported ✓** and open the existing thread.

![Import chats](screenshots/05-chat-import-modal.png)

**CLI-grouped threads.** Imported chats are grouped in the **Projects & Threads** panel, below the **IMPORTED CHATS**
divider, under a collapsible header per tool (**GPT / Codex**, **Claude Code**, **Antigravity**) with a count. Click a
header to fold or unfold that group; your own Hivemind threads and project folders stay at the top.

**Custom chat folders.** If you picked a different folder on the installer's **Import Chats from Other CLIs** page,
**↓ Import** scans that folder as well as the tool's usual one.

**Export as Markdown.** Right-click a thread and choose **Export as Markdown** to save the whole
conversation as a `.md` file.

**Catch Antigravity up.** Continued an Antigravity chat inside Hivemind? Right-click the thread and choose **Copy
Catch-Up for Antigravity**. Hivemind saves the turns that happened in Hivemind (messages, attached images, file changes
and tool steps, but not the history Antigravity already has) to a catch-up file in the `handoff` folder of its own data
folder, and copies a one-line prompt. Paste it into Antigravity and it reads the file. The file also updates by itself
after every new Hivemind reply on an imported Antigravity chat, and `handoff/latest.json` lists the newest catch-up
files. Hivemind never writes into Antigravity's own folders.

**Voice mode.** Talk to Queen Bee instead of typing:

- **GPT Realtime Voice:** add your own OpenAI API key under **Settings → Voice** (it's stored encrypted on this computer),
  then click the **mic button inside the chat box** (or hold **Space** while the chat box is empty) — the chat box flips into
  a compact voice bar with a live audio wave, status and timer; click **×** to go back to typing. Hands-free mode
  auto-mutes after a silence.
- **Free Local Voice:** with no key, or if the realtime connection fails, Hivemind falls back to your browser's
  built-in speech recognition and reads Queen Bee's replies aloud. No account or key is needed.

---

## 9. Scheduled Tasks

Open the **Scheduled** tab (calendar icon) in the top tab bar. Like Diffs or Terminal, you can drag it out into its
own pane.

- **Start from a template.** With nothing selected, the panel shows six starter cards (Daily Repo Digest, Dependency &
  Security Check, Nightly Test Sweep, PR & Branch Cleanup, Docs & README Drift, Quota Reset Resume). Click one, or
  **+ New task**, to open the editor.
- **Pick a schedule.** **Once** (a date and time), **Interval** (every 5–10080 minutes), **Daily** (a time),
  **Weekly** (a day and time) or **Cron** (standard 5-field `min hour day month weekday`, e.g. `0 9 * * 1-5`).
- **Choose who runs it.** Leave the target on **Queen Bee** or pin a worker (`/g`, `/o`, `/a`, …), pick a project and
  a permission mode (**Inherit**, **Read-Only**, **Request Review**, **Turbo**).
- **Manage it.** Select a task to **Pause / Enable**, **Run Now**, **Edit** or **Delete** it, and see its **Recent
  runs**. **Open Thread** jumps to the chat thread each run wrote to.

- **SAVE stays SAVE.** A task pinned to a worker (e.g. `/n`) is skipped (*skipped · provider on SAVE*) while that
  provider is set to **SAVE**. Tick **Allow SAVE override** in the editor only for a task that really should use it.

Tasks run only while Hivemind is open. Each run is sent through Queen Bee exactly like a typed message, so protocols,
SAVE seats, Account Safety and the hardware guards all still apply. Under **Wind Down** or **End Now**, due tasks are
skipped (logged as *skipped · protocol paused*) and recurring ones move on to their next time. A **Once** task disables
itself after it has run. If a **Request Review** run's plan is still waiting for your Approve / Reject, the next run is
skipped (*pending approval unresolved*) instead of stacking a duplicate message. Tasks that came due while Hivemind
was closed start one by one, 10 seconds apart, instead of all at once.

---

## 10. Right-Click Menus, Links & Side Preview

- **Right-click anything.** Threads (open, split, pin, rename, fork, move, archive, delete), projects (pin, open in
  Explorer, copy path, remove from the list; files are never touched), chat messages and code blocks (copy, quote,
  fork from here), bees (inspect, steer, stop / cancel, copy) and panel headers (pop out, lock, close, reset layout).
- **Clickable links.** Web links open in your browser. File and folder paths in chat open in Explorer or their
  default app. Executables and scripts are never launched from chat.
- **Side image preview.** Click an image path to open it in a resizable panel on the right of the chat (zoom, fit,
  Explorer, default app). Images and image attachments open full-window on click; right-click one and pick **Open in
  Side Panel** to see it here. **Split into side pane** shows a second thread there too.

## 11. Context Meter & Auto-Compact

The small **`18%`** pill in the chat box shows how much of this thread's context window is used. It turns amber at 75 %
and red at 90 %. Click it for the **Context** popover:

- **`% used`** and **`used / limit`** (e.g. `42.5K / 400K`), with a color-coded bar split into **Messages**, **System
  tools**, **MCP tools**, **System prompt** and **Skills**.
- **Auto-compact at:** **Auto** (model-aware: 1M for Gemini 4, 400K for Claude, Fable, Codex and default), **1M**, **500K**, **400K** or **300K**. Any limit below the current
  usage is marked *Would compact now*.
- **Compact now** condenses older turns into one short summary and keeps the latest four messages word for word.

When a thread reaches its limit, Hivemind compacts it automatically right before Queen Bee reads it and shows a small
notice. Token counts are a fast estimate (characters ÷ 4), not a billing figure.

## 12. Draft to `notes.md` & Steering a Bee

**Draft to `notes.md` (zero Queen tokens).** Pick a cheap or fast worker in the Model pill (Local, Qwen, G-Opus, Opus,
Astra, …) and turn on **📝 Draft to notes.md**. Each message is answered and tidied up by that worker, then Hivemind
appends it to `<project>/notes.md` as a timestamped entry. Queen Bee isn't called. When notes are waiting, a
**👑 Hand off notes.md to Queen** pill appears above the chat box. One click switches back to Queen Bee and sends
*Review notes.md and propose the next wave for planned.md* with `notes.md` attached. The handed-off entries are then
ticked.

**Steer a Bee.** While a bee is **Queued** or **Buzzing Now**, the Model pill lists it under **🐝 Steer a Bee** (or
right-click the bee → **Steer / Follow-up**). Your next message goes to that bee instead of the chat:

- **Queued bee (`⏳ name`):** your text is added to its brief before it starts.
- **Buzzing bee (`🐝 name`):** choose **Queue follow-up** (runs right after its current step, in the same session) or
  **Interrupt & steer** (stops its current process tree and relaunches it at once with your note).

Click **×** on the steering chip to go back to normal chat.

---

## 13. Quick Search, Keybinds, System Tray & Start with Windows

**Quick Search (Ctrl+K).** Press **Ctrl+K** anywhere to open one search box over every thread (imported chats too),
project, panel, Settings page and action. Type a few letters, use **↑ / ↓** and **Enter** to jump, **Esc** to close.

**Keybinds.** **Settings → Keybinds** lists every shortcut and mouse gesture, Discord-style: pick an action, click
**Record Keybind**, press the keys, done. You can add several shortcuts for one action, switch any of them off, or
delete them. Some defaults:

| Shortcut | Action |
|---|---|
| **Ctrl+K** | Quick Search |
| **Alt+L** | Visual Layout Editor |
| **Ctrl+Z** | Undo layout change |
| **Ctrl+Tab** / **Ctrl+Shift+Tab** | Cycle tabs |
| **Ctrl+Alt+1…9** | Show / hide a panel |
| **Ctrl+=** / **Ctrl+-** / **Ctrl+0** | Per-pane zoom |
| **Ctrl+,** | Settings |
| **Ctrl+Alt+Shift+L** | Emergency layout reset |

**Close to the system tray.** By default the window's **×** tucks Hivemind into the Windows system tray, next to the
clock, and your bees keep working. Click the tray icon to bring it back; right-click it → **Exit** to quit. Turn this
off, along with tray notifications, in **Settings → Window, Tray & Startup**.

**Start with Windows.** The same Settings page has a **Start with Windows** switch (off by default). It adds a
per-user startup entry, which the uninstaller removes again.

## 14. Browser Import & Password Vault

Open **Options → General → Browser Import & Passwords**.

- **Import bookmarks and history.** Hivemind lists Chrome, Edge, Opera GX, Opera, Brave, Vivaldi and Firefox and marks
  the ones it finds on your PC. Tick the browsers you want, choose **Bookmarks** and/or **Browsing History**, then click
  **Import Selected**. Exact duplicates merge; near-duplicates are kept and tagged.
- **Local password vault.** Import a password export (.csv) from your browser or password manager, or click
  **+ Add Login**. Passwords are encrypted on this PC with Windows DPAPI and stay hidden until you click **Reveal**.
  Two logins for the same site and username with different passwords get a **Duplicate** tag. Delete the exported
  .csv file afterwards; Hivemind keeps only the encrypted copy.

![Browser Import & Passwords](screenshots/12-browser-import-passwords.png)

---

**Next:** read the [FAQ](FAQ.md) for account safety, privacy and troubleshooting, or go back to the [README](../README.md).
