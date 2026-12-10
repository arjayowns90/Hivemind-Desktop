# Hivemind Desktop — Architecture & Build Plan (Approved v2)

**Repo:** `Hivemind-Desktop/` (`https://github.com/your-org/Hivemind-Desktop`, Private)
**Stack:** Tauri 2 (Rust frameless desktop shell, Windows Edge WebView2) + Local Node.js Server (`127.0.0.1`) + Web UI (dock-host-ready)
**ToS & License Rule:** Spawns ONLY official, unmodified CLI binaries (`claude.exe`, `codex.exe`, `agy.exe`, `qwen`, `copilot`, `gemini`, etc.) + local model servers (Ollama / LM Studio) using each user's own native logins. Zero OAuth token extraction, zero binary patching, zero GPL-3.0 code mixing with any GPL dock host app.
**Privacy Rule:** Never put personal names, private project names, or personal paths into UI defaults, demo states, screenshots, or repo docs — always use generic demo data (`Alex`, `atlas-web`, `nova-api`, `core-engine`).

---

## 1. Visual Design & Layout (Approved Mock 1 v2 — Minimalist Gen 1 Default + Command Center Switch)
- **Frameless Sleek Modern Window (NO classic Windows titlebar):**
  - Single unified `44px` frameless matte-dark top bar (`#111317` / `#16181e`, `#262a33` hairlines) with subtle monochrome `—  □  ×` controls integrated on the far right.
  - **Minimalist Icon-First Navigation:** Quiet small icons that smoothly expand to reveal their text label on mouseover, plus a brief-delay floating dark tooltip explaining what each button does.
  - Top bar tabs (never buried): `Chat`, `Diffs`, `CLI Terminal`, `Board & Graph`, `Arcade` (plus right-side icons for `Snow`, `System Metrics`, `Sync Antigravity`, `Refresh`, `GPT Voice`, `Settings`).
- **3-Column Layout (Mock 1 v2):**
  - **Left Sidebar (~190px):** Quiet Projects list (`+ Add`), Chat Threads per project (`+ New`), collapsible **Live System Metrics** widget (toggleable on/off via top-bar gauge icon — `CPU % | GPU % | VRAM % | RAM %` clickable pills, big live readout + used/total like `14.7/31.9 GB`, and smooth 60-second live area graph; zero polling when hidden!), and bottom compact Git indicator (`branch · N`).
  - **Center Stage (~46%):** Direct **Queen Bee Chat** (`Fable 5.2 High`) — no cheap relay middleman! Normal messages go straight to Queen Bee by default; clean stream with embedded collapsible Worker Cards, inline code diffs, clickable screenshots, subtle `/` shortcut hints & autocomplete inside the composer (`/g` G-Opus, `/o` Opus, `/a` Astra, `/f` Fable, `/n` Neon, `/q` Qwen, `/c` Copilot, `/l` Local Ollama/LM Studio, `/d` Aider, `/oc` OpenCode + `/low /med /high /extra`), image attach, and a minimalist bottom **Push-to-Talk GPT Voice** strip (`Hold Space · GPT Voice`).
  - **Right Panel (~42%) — Classic Gen 1 Hivemind Dashboard:**
    - Stacked `LIVE WEEKLY (DAY 1–7)` and `LIVE 5-HOUR LIMIT (1H–5H)` horizontal bar charts with vertical colored pace ticks.
    - Draggable `#1..#N` Model Control cards with slim 7d/5h bars and the exact priority colors (`BURN` emerald `#10b981`, `NORMAL` sky blue `#3b82f6`, `SAVE` amber `#f59e0b`).
    - Quiet Protocol Strip: green `▶ Start` / amber `⏸ Pause` + slim `[⚡ Full Tilt]` `[Normal]` `[Wind Down]` `[End Now]` segmented buttons.
    - Slim Wave progress bar + clean `ACTIVE BEES` cards with thin colored left borders and icon stop buttons.
- **Settings → Style Switcher:**
  - Defaults to **Minimalist Gen 1 Style (Mock 1 v2)**.
  - One-click switch to **Command Center Style (Gen 2)** — retaining 100% of the latest merged upstream `Hivemind` Gen 2 UI (`origin/main` through PR #8): Review Council Step 3, clickable per-seat scorecards, 2-column Windows-Snap Settings, themes + Silk-Wave transitions, Honeycomb Graph, 3D Queen Holo-Card, and all WebGL2 Arcade games (Flappy Bee, Hive Pinball, Brick Breaker, Swarm Invaders, Honey Slice, Diorama, Wave).

---

## 2. Multi-CLI + Local Model Registry & Dynamic Cost-Aware Queen Routing
- **Zero Cheap Relay Middleman:** Regular Node.js code handles `planned.md` writes, checkbox ticks (strictly after Queen sign-off), board updates, and worker launching (`$0`, `0` tokens, zero drift).
- **Pluggable CLI & Local Provider Registry (Auto-Discovers Everything Installed):**
  - **Flagship / Paid CLIs:**
    - `claude.exe` (`%LOCALAPPDATA%\Claude-Data` + PATH): Queen Bee (`claude-fable-5-2` High), `claude-opus-5-5`, `claude-sonnet-5-5`.
    - `agy.exe` (`%LOCALAPPDATA%\agy\bin\agy.exe` + PATH): `claude-opus-5-5`, `claude-sonnet-5-5`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen` + official live quotas via `agy usage --json`.
    - `codex.exe` (`%LOCALAPPDATA%\OpenAI\Codex\bin` + PATH): `gpt-6.2-astra`, `gpt-6.2-sol`.
    - `copilot` (`copilot.exe` / VS Code shim + PATH): GitHub Copilot CLI if authenticated.
  - **Budget / Free / Bulk CLIs:**
    - `qwen` (`qwen` / `qwen.cmd` / custom path in Settings): Qwen Code CLI (huge free/cheap quota for bulk reading, file scanning, web research, log summarization, boilerplate!).
    - `gemini` CLI / `aider` / `opencode` (auto-detected if present on PATH or configured in Settings).
  - **Local Models (Zero Cost, 100% Private):**
    - Auto-probes **Ollama** (`http://127.0.0.1:11434/api/tags`), **LM Studio** (`http://127.0.0.1:1234/v1/models`), and custom OpenAI-compatible local servers configured in Settings!
- **Dynamic Cost-Aware Task Routing (Queen Bee Chooses Tier Per Task):**
  - Every provider is tagged with a **Cost Tier** (`flagship` | `mid` | `budget` | `local`) and **Capabilities** (`code`, `read_heavy`, `web_research`, `summarize`, `review`).
  - **Smart Delegation Policy (injected into Queen Bee + editable in Settings):**
    - **Bulk text reading, huge log digests, codebase scanning, web research, doc/markdown drafting, simple formatting** → Queen Bee delegates to available **`local`** (Ollama/LM Studio) or **`budget`** (`qwen`, cheap/free CLIs) models FIRST to save flagship weekly limits!
    - **Standard coding, UI, bugfixes, refactors, builds** → routed in the user's left-to-right drag priority (`BURN` / under-pace `NORMAL`) across enabled worker pools.
    - **Complex architecture, tough diagnosis, final sign-off review** → **Queen Bee (`Fable 5.2 High`)** or multi-model **Review Council**.
  - **Hard Code-Enforced Rules & Account Safety Guards (Configurable in Settings):**
    - Strict `SAVE` lock (never auto-dispatches a `SAVE` provider).
    - 15% Claude 5h Queen Reserve.
    - **Data-Backed Concurrency & Account Safety Defaults (Settings sliders/toggles):**
      - `maxParallelWorkers` (default `6`, `1..12`): `full_tilt` runs in parallel up to this cap without starving system RAM.
      - `claudeMaxConcurrent` (default `3`, `1..10` on consumer Pro/Max login) + `claudeCooldownSec` (default `5s`, `0..120s`; `0s` in API-key mode).
      - Optional **Anthropic API Key Mode** for automated headless loops (bypasses consumer-plan automation risk completely).
      - **Loop Bias (`preferSafePoolsForLoops`):** in genuine automated multi-step / rework loops, consumer `claude.exe` is ranked after the other eligible non-SAVE seats; every other seat keeps the user's exact drag order.
      - `localMaxConcurrent` (default `1`, `1..4`) + `localModel` (`""` = auto-pick the smallest chat model): one local inference at a time protects VRAM / RAM.
      - Without API-key mode, `ANTHROPIC_API_KEY` is stripped from the `claude.exe` child environment (no accidental API billing).
      - **Zero Telemetry:** never reads `~/.claude.json` for tracking and sends zero analytics anywhere.
    - **Hardware Spec Awareness & Anti-Lockup Guards (Settings-configurable):**
      - Auto-detects CPU cores, Total RAM, GPU model, and Total VRAM once at startup, and injects live `CPU / RAM / GPU / VRAM` readings directly into Queen Bee's context before every dispatch decision.
      - `minFreeRamGb` (default `6 GB`): automatically queues new worker starts if free RAM drops below the safety floor.
      - `maxGpuPct` / `maxVramPct` (default `85%`): holds back local GPU models and GPU-heavy tasks whenever GPU/VRAM is already heavily loaded (e.g. gaming, video playback, 3D rendering).
      - `singleHeavyTask` (default ON): enforces max 1 heavy build/engine task at a time in code so overlapping heavy jobs cannot lock up the machine.
    - `END NOW` kills all active worker OS process trees (`taskkill /T /F`) and cancels queued dispatches FIRST, then saves (a locked state / sync file can never block it). The Queen may still answer read-only questions; nothing is dispatched.
    - Automatic quota-reset timer wakes queued workers when a window resets.
- **`↻ Sync Antigravity` Toggle:**
  - ON: shares `~/.gemini/config/cli_swarm_state.json`, usage settings, and `planned.md` seamlessly with Antigravity Hivemind.
  - OFF: runs 100% standalone using `%APPDATA%\HivemindDesktop`.

---

## 3. Voice Agent (Both Modes Built In)
- **OpenAI Realtime GPT Voice (BYO API Key):** WebRTC inside Tauri WebView2 with native Rust mic permission handler, Push-to-Talk (`Hold Space`) + auto-mute timeout, wired directly via function tools (`send_to_queen`, `get_hive_status`, `set_protocol`, `switch_project`).
- **Free Local Voice Fallback (Zero Extra Cost):** Push-to-talk local speech-to-text + natural TTS readback wired directly to Queen Bee.

---

## 4. Build Milestones (Sequential under `NORMAL`, Queen Bee Sign-Off Between Milestones)
1. **Milestone 1 — Core Server, Multi-CLI & Local Registry, Dynamic Router, `agy usage --json` & Tests:**
   - Scaffold the `Hivemind-Desktop` repo (`package.json`, `server/`, `tests/`, `.gitignore`, `README.md`).
   - Build auto-discovery & unified runners for `claude.exe`, `agy.exe`, `codex.exe`, `qwen`, `copilot`, plus local OpenAI-compatible servers (Ollama / LM Studio).
   - Build live telemetry aggregator (`agy usage --json` + local Claude/Codex rate-limit files + local server health), dynamic cost-tier router (`local`/`budget`/`mid`/`flagship`), Queen Bee orchestrator + deterministic `planned.md` updater, real `END NOW` OS process-tree killer, Antigravity Sync toggle, and local HTTP + WebSocket API (`127.0.0.1`).
   - Full automated unit + integration smoke test suite (`node --test`).
2. **Milestone 2 — Minimalist Mock 1 v2 UI + Latest Upstream Gen 2 (PR #8) Port + Style Switch + Live Diffs, Raw CLI Terminal (PTY) & Toggleable Sidebar Performance Metrics (`CPU / GPU / VRAM / RAM` 60s sparkline).**
3. **Milestone 3 — Voice Agent (OpenAI Realtime GPT Voice + Free Local Fallback + Tauri Mic Permissions + Secure Key Store).**
4. **Milestone 4 — Tauri 2 Frameless Windows `.exe` Packaging, Transparent Animated Beehive Splash Screen, Low-RAM & Full-Window Visual Verification (Both Styles):**
   - Native Tauri transparent frameless loading splash window (`transparent: true`, `decorations: false`) showcasing a high-res HDR single upright stacked hexagonal beeswax/honey-gold tower hive with glowing horizontal seams, scattered side holes, copious dripping honey pooling on tiles and dripping down through the central floor hole, braided nylon multi-color + black + white S-coil cable bundle with multiple zip-ties, clean uncracked white square ceramic tiles with an uneven outer silhouette along all edges (only the central cable hole is cracked), gold `Hivemind` (lowercase `m`) + white `Desktop` on the front tiles, and live 60fps tiny true-scale voxel bees streaming on/off all screen edges into/out of the hive holes with **subtle, delicate golden trails** + a very quiet mutable buzzing hum.
5. **Milestone 5 (Follow-Up After Desktop Sign-Off) — External Dock-Host Panel (`127.0.0.1:<port>`, Zero GPL Mixing).**

---

## 5. Planned v1.1 — Full Modular FlexLayout Customizability
- **Full Multi-Level Docking & Drag-Drop Layout Engine:**
  - Resize any panel freely; drag any element (Projects, Threads, System Metrics, Queen Bee Chat, Live Diffs, CLI Terminal, Weekly/5h Usage Charts, Model Controls, Protocol Bar, Active Bees, Board/Graph, Arcade) out of its pane and drop/dock it into any other pane, split, or tab group (e.g., drag System Metrics onto the right side).
  - Multi-level nested splits and tabbed pane stacks persisted per user.
  - **1-Click "Lock Layout" Padlock** in the top bar to prevent accidental panel drags while clicking fast.
- **Custom Layout Profiles + Automatic Aspect-Ratio Switching:**
  - Save unlimited custom layout profiles (e.g., Coding, Monitoring, Compact Dock, Wide Arcade) with 1-click switching and JSON import/export for sharing.
  - **Automatic Window Size & Aspect-Ratio Detection:** automatically detects the current window's aspect ratio / size bucket (`9:16` portrait, `16:9` standard, `21:9` ultrawide, `32:9` super-ultrawide, plus narrow docked panes) and switches seamlessly to the user's last saved custom layout profile for that aspect ratio!
- **Pop-Out Multi-Monitor Windows:**
  - Drag any panel (Live Diffs, CLI Terminal, System Metrics, Board/Graph, Arcade, Chat) out of the main window onto another monitor as its own frameless floating window, and re-dock it anytime.
- **Full Visual & Surface Customizer:**
  - **Full Seasonal Weather & Critters Swapper** (exact parity with the live HiveMind v1.0 `snow.js` + `critters.js` cycle: Winter/Snow + snow plow, Spring, Summer, Autumn + all animated critters — NOT a snowflakes-only button).
  - Customizable divider line colors and thickness.
  - Custom background textures, subtle patterns, or user-chosen background images.
  - **Panel Glass Transparency, Blur & Background Dimming sliders** so custom backgrounds stay effortless to read over.
  - **Per-Provider Custom Bar Colors, Font Family & UI Scale/Density sliders.**
  - Full control over panel visibility, order, and styling across both Minimalist Gen 1 and Command Center Gen 2 modes.

