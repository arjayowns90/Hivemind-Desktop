# Hivemind Desktop: FAQ

- [Account safety & the consumer-plan ban reports](#account-safety--the-consumer-plan-ban-reports)
- [Why does Windows SmartScreen warn when I run Setup.exe?](#why-does-windows-smartscreen-warn-when-i-run-setupexe)
- [Why does it require Node.js 22+?](#why-does-it-require-nodejs-22)
- [Privacy & security architecture](#privacy--security-architecture)
- [Hardware anti-lockup guards](#hardware-anti-lockup-guards)
- [The installer says "Failed to locate your files". What now?](#the-installer-says-failed-to-locate-your-files-what-now)
- [Will importing chats create duplicates or change my CLI's files?](#will-importing-chats-create-duplicates-or-change-my-clis-files)
- [Where did the window go when I clicked ×?](#where-did-the-window-go-when-i-clicked-)
- [How do I see the Quick Tour again?](#how-do-i-see-the-quick-tour-again)
- [Can I change the keyboard shortcuts?](#can-i-change-the-keyboard-shortcuts)
- [Can I use my own splash sound?](#can-i-use-my-own-splash-sound)

---

## Account safety & the consumer-plan ban reports

### What happened?

Developers have widely discussed reports, including reports involving T3 Code and other third-party multi-agent
wrappers, of **automated restrictions or bans on consumer Claude Pro / Max accounts**. Those users had
been driving their subscription's OAuth login through third-party tools. The patterns most often cited in those
reports are:

- **rapid parallel bursts**: many sessions started on one consumer account at the same moment;
- **aggressive automated loops**: unattended agents re-running prompts around the clock;
- **modified or unofficial API clients**: tools that reuse or spoof a consumer login token outside the vendor's own
  client, or route it through a third-party relay.

We can't verify individual cases, and AI vendors don't publish their exact enforcement triggers. The safe reading
is that consumer subscriptions are meant for interactive use through the vendor's own apps and CLIs, and heavy
automation is a risk.

### How does Hivemind Desktop reduce that risk?

1. **Only official, unmodified vendor CLIs.** Hivemind starts the real `claude`, `codex`, `agy` (and so on) binaries
   that *you* installed and signed in to, as ordinary child processes. It does **not** spoof or extract OAuth tokens,
   patch binaries, implement its own client for a vendor's private API, or relay anything through a third-party
   cloud. Your requests go from the official CLI straight to its vendor.
2. **Built-in Account Safety Guards** (**Settings → Account Safety Guards**), enforced in code before every dispatch:

   | Guard | Default | Range |
   |---|---|---|
   | Claude CLI max concurrent runs | **3** | 1–10. Set **1** for the most conservative setting. |
   | Claude CLI cooldown between consecutive headless starts | **5 s** | 0–120 s |
   | Max parallel workers (all CLIs) | **6** | 1–12. *Full Tilt* never exceeds this. |
   | Prefer safe pools for loops | **On** | In automated loops, consumer `claude` is ranked after your other eligible models. |

   Workers also start **one at a time, at least 3 seconds apart**, never in a burst.
3. **Optional official API Key Mode.** If you'd rather pay as you go through the official Anthropic API than rely on
   consumer subscription limits, turn on **Anthropic API key mode** in **Settings → Account Safety Guards**. Your key
   is saved under **Settings → Voice → API Keys**, encrypted locally with Windows DPAPI. While the mode is **off**,
   Hivemind actively *removes* `ANTHROPIC_API_KEY` from the `claude` process environment, so you never get billed by
   surprise.
4. **Honest disclaimer.** Third-party subscription policies can change at any time, and Hivemind Desktop can't
   guarantee any account's standing. **You are responsible for following each AI vendor's Terms of Service.** If you
   automate heavily, choose conservative concurrency (1 Claude run, a longer cooldown) or switch to API-key billing.

---

## Why does Windows SmartScreen warn when I run Setup.exe?

Hivemind Desktop is an **unsigned indie build**. Code-signing certificates are expensive, and SmartScreen warns about
any unsigned installer that hasn't built up download reputation yet. It's a warning, not a malware detection.

**To stay safe:**

- Download only from the project's official **Releases** page.
- **Verify the checksum.** In PowerShell, run:

  ```powershell
  Get-FileHash .\Hivemind-Desktop-Setup.exe -Algorithm SHA256
  ```

  Compare the result with the SHA-256 published alongside the release.
- **Or build it yourself from source.** The whole app is readable source code:

  ```powershell
  node --version          # 22 or newer
  npm start               # runs the app in your browser at http://127.0.0.1:4789: no build needed
  npm test                # full automated test suite
  npm run desktop:build   # optional: builds the Windows shell (needs the Rust toolchain)
  ```

Once you trust the file, click **More info → Run anyway** in the SmartScreen dialog.

---

## Why does it require Node.js 22+?

Hivemind's local server has **zero npm dependencies**. It's built entirely on the Node.js standard library, so
there's no `node_modules` folder, no supply-chain surface and nothing to `npm install`. That only works on a modern
Node: it relies on the built-in `fetch` and `AbortSignal.timeout`, the stable built-in test runner (`node:test`), and
the built-in `WebSocket` client used by the verification scripts. Node 22 is an LTS release line, and it's the
version the app is tested on. The desktop shell checks for Node 22+ at launch and tells you if it's missing.

---

## Privacy & security architecture

- **Loopback only.** The server listens on `127.0.0.1`, never on your network.
- **DNS-rebinding protection.** Any request whose `Host` header isn't a loopback address is refused, so a malicious
  website can't trick your browser into talking to the local server.
- **Per-launch access token.** At each start, the desktop shell generates a fresh random 32-byte token. Every API call
  (except a bare health check) must present it, or it gets `401`. The token is held in memory only. It's **removed
  from the environment of every worker CLI and the built-in terminal**, so no child process can read it.
- **Encrypted secrets.** API keys live only in `secrets.bin` in the app-data folder, **encrypted with Windows DPAPI**
  under your user account. They're never written to settings files, never logged, and never sent back to the UI.
- **Masked MCP secrets.** MCP server environment values, headers, bearer tokens and secret-looking arguments are
  masked as `••••` before they leave the server. Cross-CLI Bridges never copy secrets.
- **Zero telemetry.** Hivemind sends no telemetry: there are no analytics or crash reporters, and the telemetry
  setting is hard-wired off. The app itself only talks to `127.0.0.1` and to the AI CLIs you installed (which talk to
  their own vendors as usual). The only exceptions are optional features you use on purpose:
  - **Smart Capability Routing** on a YouTube link fetches that video's public title, channel and captions from
    `www.youtube.com`.
  - **Voice mode** and the **OpenAI / Gemini Image API** options talk to OpenAI (`api.openai.com`) or Gemini
    (`generativelanguage.googleapis.com`), and only if you add an API key for them.
  - **Update Check** asks the public GitHub Releases API (`api.github.com`) whether a newer version exists.
- **Prompts via stdin.** Prompts reach CLIs through standard input wherever the CLI supports it, not through a shell
  command line.
- **Clean compiled binaries.** Release builds of the Rust shell are compiled with Rust's `--remap-path-prefix`, so the
  executable contains neutral placeholder paths instead of the build machine's user folder or source location. When
  building from source, you can do the same:

  ```powershell
  $env:RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=/build-user --remap-path-prefix=$PWD=/src"
  npm run desktop:build
  ```

---

## Hardware anti-lockup guards

Running several AI agents plus local models can freeze a PC. Hivemind checks your hardware **before every worker
start** (**Settings → Hardware & Anti-Lockup**):

| Guard | Default | What it does |
|---|---|---|
| Min free RAM | **6 GB** (2–32) | New workers wait in the queue while free RAM is below this. |
| Max GPU load | **85 %** (50–100) | Local-model and GPU-heavy tasks wait while the GPU is busier than this. |
| Max VRAM use | **85 %** (50–100) | Local models wait while video memory is fuller than this. |
| Single heavy task | **On** | Only one heavy build / test / engine / GPU task runs at a time. |

- **Staggered starts:** workers launch one by one, at least 3 seconds apart, each after a fresh free-RAM reading.
- **END NOW:** cancels the queue and kills every running worker's **entire process tree** (`taskkill /T /F` on
  Windows), including any compilers or sub-processes the CLI spawned. Closing the app does the same for the
  local server.

---

## The installer says "Failed to locate your files". What now?

The **Import Chats from Other CLIs** page looks for each tool's usual chat folder inside your user folder:
`.claude\projects` (Claude Code), `.codex\sessions` (Codex CLI) and `.gemini\antigravity\brain` (Antigravity).
If a tool keeps its history somewhere else, or isn't installed, you'll see **Failed to locate your files** next to its
**Browse...** button. Click **Browse...** and pick the folder; the box is ticked for you. If you don't use that tool,
just leave it unticked. Detection only checks whether folders exist: it never starts a program and never changes
anything.

## Will importing chats create duplicates or change my CLI's files?

No to both. Import is read-only: Hivemind only reads the CLI's session files and never writes to them. Each chat is
matched by its tool and session id, so running the installer again, or clicking **↓ Import** later, never creates a
second copy of a chat you already have. The installer's one-time import runs in the background after the window opens
and is capped at the newest 200 chats; everything else stays one click away in **↓ Import**.

Since v1.2.8, **Live Folder Sync** keeps those chats up to date: new chats and new replies in the CLI's folder show up
in Hivemind on their own. It is read-only too, so it never changes the CLI's files. If a CLI deletes a session file,
the chat stays in Hivemind.

## Where did the window go when I clicked ×?

It's in the Windows **system tray**, next to the clock. Your bees keep working. Click the tray icon to bring the window
back, or right-click it → **Exit** to quit for real. To make **×** quit instead, switch off **Close to system tray**
in **Settings → Window, Tray & Startup**. The same page has **Tray / desktop notifications** and
**Start with Windows**.

## How do I see the Quick Tour again?

Open **Settings → Window, Tray & Startup** and click **Replay Quick Tour**, or press **Ctrl+K** and type *tour*. It only
opens on its own on the very first launch.

## Can I change the keyboard shortcuts?

Yes, all of them. **Settings → Keybinds** lists every shortcut and mouse gesture. Pick an action, click
**Record Keybind** and press the new keys. You can add extra shortcuts, switch any of them off, or delete them, and
changes apply immediately. If a layout ever gets stuck, **Ctrl+Alt+Shift+L** is the emergency layout reset.

---

## Can I use my own splash sound?

Yes. The launch splash plays a soft, layered hive soundscape by default (a distant colony hum plus bees flying past). To use your own sound, drop an audio file named
**`bee_buzz.ogg`**, **`bee_buzz.mp3`** or **`bee_buzz.wav`** into the `web/assets/` folder (checked in that order).
In an installed copy, `web/assets/` is inside the app's install folder. The mute button in the splash's bottom-right
corner silences it, and your choice is remembered.
