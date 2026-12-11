# Hivemind Desktop — Architecture & Roadmap

**Repo:** `Hivemind-Desktop/` (`https://github.com/your-org/Hivemind-Desktop`, Public)
**Stack:** Tauri 2 (Rust frameless desktop shell, Windows Edge WebView2) + local Node.js server (`127.0.0.1`) + web UI.
**ToS & license rule:** Hivemind launches only official, unmodified CLI binaries (`claude.exe`, `codex.exe`, `agy.exe`,
`qwen`, `copilot`, etc.) and local model servers (Ollama / LM Studio), each signed in with the user's own login. No
OAuth token extraction, no binary patching, and no GPL-licensed code is mixed into the MIT codebase.
**Privacy rule:** UI defaults, demo states, screenshots and repo docs never contain personal names, private project
names or personal paths. Demo data is always generic (`Alex`, `atlas-web`, `nova-api`, `core-engine`).

---

## 1. Visual Design & Layout

- **Frameless window.** A single `44px` matte-dark top bar with minimal window controls on the right; no classic
  Windows title bar.
- **Icon-first navigation.** Small icons expand to show their label on hover, with a short-delay tooltip.
- **Top bar tabs:** `Chat`, `Diffs`, `CLI Terminal`, `Board & Graph`, `Arcade`, plus quick icons for seasons, system
  metrics, sync, refresh, voice and settings.
- **Default three-column layout:**
  - **Left sidebar:** projects, per-project chat threads, a toggleable **Live System Metrics** widget
    (`CPU / GPU / VRAM / RAM`, 60-second graph, zero polling while hidden) and a compact Git indicator.
  - **Center:** the **Queen Bee** chat — normal messages go straight to the orchestrator, with collapsible worker
    cards, inline diffs, image attachments, slash-shortcut autocomplete and a push-to-talk voice strip.
  - **Right:** weekly and 5-hour usage charts with pace ticks, draggable model-control cards with priority colors
    (`BURN` / `NORMAL` / `SAVE`), the protocol strip (Start / Pause, Full Tilt / Normal / Wind Down / End Now), wave
    progress and the Bees panel.
- **Style presets.** Minimalist (default) and Command Center, plus additional presets, switchable in Settings.

---

## 2. Multi-CLI & Local Model Registry, Cost-Aware Routing

- **No relay model in the middle.** Plain Node.js code handles `planned.md` updates (checkbox ticks only after Queen
  sign-off), board updates and worker launches — zero tokens, zero drift.
- **Pluggable provider registry** that auto-discovers installed tools:
  - **Flagship / paid CLIs:** Claude Code (`claude.exe`), Antigravity (`agy.exe`, with official quotas via
    `agy usage --json`), OpenAI Codex (`codex.exe`), GitHub Copilot CLI.
  - **Budget / bulk CLIs:** Qwen Code, Aider, OpenCode (auto-detected on `PATH` or configured in Settings).
  - **Local models:** Ollama (`127.0.0.1:11434`), LM Studio (`127.0.0.1:1234`) and any OpenAI-compatible local server.
- **Cost-aware task routing.** Every provider carries a cost tier (`flagship` | `mid` | `budget` | `local`) and
  capabilities (`code`, `read_heavy`, `web_research`, `summarize`, `review`).
  - Bulk reading, log digests, codebase scans, research and drafting go to `local` / `budget` providers first.
  - Standard coding work follows the user's drag-ordered priority across enabled worker pools.
  - Architecture, hard diagnosis and final review go to the Queen Bee or the multi-model **Review Council**.
- **Code-enforced account safety (configurable in Settings):**
  - Strict `SAVE` lock — a `SAVE` provider is never auto-dispatched.
  - A reserved share of the Claude 5-hour window for the Queen.
  - `maxParallelWorkers` (default `6`, `1..12`), `claudeMaxConcurrent` (default `3`) and `claudeCooldownSec`
    (default `5s`, `0..120s`).
  - Optional **API Key Mode** for automated headless loops; otherwise `ANTHROPIC_API_KEY` is stripped from child
    environments to prevent accidental API billing.
  - **Loop bias:** in automated multi-step loops, consumer Claude seats are ranked after other eligible seats.
  - `localMaxConcurrent` (default `1`) so one local inference at a time protects VRAM / RAM.
  - **Zero telemetry.**
- **Hardware awareness & anti-lockup guards:**
  - CPU cores, RAM, GPU and VRAM are detected at startup; live readings feed every dispatch decision.
  - `minFreeRamGb` (default `6 GB`) queues new workers when free RAM is low.
  - `maxGpuPct` / `maxVramPct` (default `85%`) hold back GPU-heavy work while the GPU is busy.
  - `singleHeavyTask` (default on) allows only one heavy build at a time.
  - `END NOW` kills every worker process tree and cancels queued dispatches first, then saves.
  - Queued workers wake automatically when a quota window resets.
- **Sync toggle.** When on, usage settings and `planned.md` are shared with a compatible Antigravity setup; when off,
  Hivemind runs fully standalone from `%APPDATA%\HivemindDesktop`.

---

## 3. Voice

- **OpenAI Realtime voice (bring your own API key):** WebRTC inside WebView2 with a native mic-permission handler,
  push-to-talk and function tools (`send_to_queen`, `get_hive_status`, `set_protocol`, `switch_project`).
- **Free local fallback:** on-device speech recognition and text-to-speech readback, no account needed.

---

## 4. Milestones

1. **Core server** — provider auto-discovery and runners, usage telemetry, cost-tier router, Queen Bee orchestrator,
   deterministic `planned.md` updater, `END NOW` process-tree killer, sync toggle, loopback HTTP + WebSocket API, and
   a full `node --test` suite.
2. **UI** — minimalist layout, style presets, live diffs, PTY terminal and sidebar system metrics.
3. **Voice** — Realtime voice, local fallback, mic permissions and an encrypted key store.
4. **Packaging** — frameless Tauri `.exe` / NSIS installer, an animated beehive splash screen, and low-RAM plus
   full-window visual verification of every style.
5. **External panel** — the UI served on `127.0.0.1:<port>` so it can be embedded elsewhere without mixing licenses.

---

## 5. Customizable Layout (v1.1+)

- **Multi-level docking.** Resize any panel; drag any panel into another pane, split or tab group; nested splits and
  tab stacks persist per user. Drag a divider to the window edge to dock a pane into an edge tab, and press-and-hold a
  pane to move it. A padlock locks the layout against accidental drags.
- **Layout profiles with aspect-ratio switching.** Unlimited named profiles with JSON import/export; the app picks the
  last profile used for the current window shape (portrait, 16:9, 21:9, 32:9 or a narrow docked pane).
- **Pop-out windows.** Drag a panel onto another monitor as its own frameless window and re-dock it anytime.
- **Visual customizer.** Seasonal scenes (Winter with a snow plow, Spring, Summer, Autumn and animated critters),
  divider colors and thickness, background textures or images, glass transparency, blur and dimming, per-provider
  colors, font family and UI scale.
