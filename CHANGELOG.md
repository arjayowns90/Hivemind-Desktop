# Changelog

All notable changes to Hivemind Desktop. Older entries carry no dates; see the GitHub releases for build artifacts.

## [2.11.0] - 2026-12-26

**Media Studio: plan a film, make its shots, join them**
- **New Media panel (`web/media_studio.js`):** Storyboard, Shot, Bible, Reel and Connections in one place. Each project keeps its own film. Queen Bee can draft shots in a normal chat message, and you choose what is imported.
- **Prompts from director controls:** Shot size, angle, camera move, lens, light, mood and speed become one prompt for Kling, Higgsfield or ComfyUI. You can draw arrows, boxes and notes on a frame, and your picture stays as it is.
- **By hand in the Browser:** **Open Kling** and **Open in Higgsfield Web** copy the prompt and put the frames of that shot in a folder. You paste and start it there yourself.
- **ComfyUI on this PC (`server/comfy_bridge.mjs`):** Hivemind talks to a ComfyUI you started yourself, on this PC only. One GPU job runs at a time, and **End Now** stops it at every step. Video workflows are experimental, and custom nodes ask first.
- **Higgsfield credits (`server/media_spend.mjs`, `server/mcp_oauth.mjs`):** Sign in on Higgsfield's own page. Every run shows its price, or says that the cost is unknown, and needs your click. A click pays for one result, once. When no clear answer comes back, the run is marked as unclear and is never sent again by itself.
- **Bees cannot spend your credits (`server/paid_mcp.mjs`):** Claude bees never get the paid Higgsfield tools, and Hivemind never copies them to another tool. Other tools are searched, and you are warned when one of them has such a server. A bee that may use a command line could still start a signed-in program by itself.
- **Reels with your own FFmpeg (`server/media_ffmpeg.mjs`):** Trim and join clips, add music and a draft voice, and resize. It runs on the processor, so the graphics card stays free. A voice that runs on your PC is chosen first. The Edge voice sends the spoken line to Microsoft, and the panel says so.
- **Backups:** Reference pictures and frames are part of the encrypted backup. Finished renders are not, because they are too large. The backup says how many there are and where to copy them from, and it names every reference it had to leave out.

**Good to know**
- **Going back to an older version:** Versions before 2.11.0 do not know the Media panel. They skip saved layouts that include it, so your layout can look reset there.
- **Not tested with real accounts yet:** The Higgsfield sign-in, a paid run and a real ComfyUI render were only tested with stand-ins.

## v2.10.3

**Studio Card Auto-Hide, Tooltips & Question Boxes: Root-Cause Fixes**
- **Studio cards hide for the whole turn (`web/app.js`, `web/hill_card.js`):** The finished, paused and Wave 0 cards now follow one shared busy state. Late or out-of-order updates, a reconnect, **Stop** or **Regenerate** can no longer leave a card hidden, bring it back too early or make it flicker between two queued messages. The restore picker opens only on the job it belongs to.
- **Tooltips always stay on screen (`web/app.js`, `web/styles.css`, `web/usage_chart.js`):** Long labels wrap inside the box, very long ones are cut at the window edge, and Live Usage tooltips stay inside their panel even when it is short.
- **Answers go out in order (`server/orchestrator.mjs`):** Answering one question box sends that answer to Queen Bee even while other boxes are still open. Answers keep the order you gave them, also after an update restart.
- **No repeated questions (`server/orchestrator.mjs`):** Queen Bee is told which questions are still open. The same question is not shown twice, also when your answer is still waiting in the queue. Options that differ only in meaningful punctuation still count as different.
- **Changed answers stick (`web/app.js`, `web/render_utils.js`):** After **Change answer**, an older update can no longer bring back your first choice. A second click unfolds the box with your text kept, and a waiting question tells you its place in line.

## v2.10.2

**Queued Question Boxes & Active Typing Protection**
- **FIFO question queue (`web/render_utils.js`, `web/app.js`):** Pending Queen Bee question boxes now queue cleanly in arrival order (oldest first) instead of a newly arriving question replacing the box you are currently answering. Once you submit or dismiss the active question box, the next queued question slides in immediately.
- **In-place queue badge & zero-blur typing lock (`web/app.js`, `web/styles.css`):** When another question arrives while you are typing in the **Other** answer box, the active question DOM stays intact (preserving cursor focus and every keystroke) and quietly shows a `+N queued` badge in the card header and collapsed bar.

## v2.10.1

**Studio Job Finished Card Auto-Hide & Tooltip Path Overflow Fix**
- **Hides while work is actively running (`web/hill_card.js`, `web/app.js`):** The **Studio job finished** card (with *Run Council Audit*, *Run Wax Seal*, *Keep branch*, and *Merge*) and **Studio job paused** card now automatically disappear as soon as you reply and Queen Bee or worker bees resume building on the thread, and reappear cleanly once work finishes and is waiting for your approval, merge, or feedback.
- **Immediate busy-state chat redraws:** `queen_busy` and `queue` live events now redraw the open chat whenever the thread's busy state flips, so both the **Studio job finished** card and **Wave 0 Proof Gate** card hide and return without delay.
- **Tooltips expand & wrap cleanly on long paths (`web/styles.css`):** Fixed `.tooltip` so long file paths and URLs on Quick Launch pills and chat file links expand cleanly up to `440px` (viewport-clamped) and wrap inside the dark rounded box instead of spilling past the right edge.

## v2.10.0

**Self-Aware Queen, 1-Click Chat Control of Settings & Proof Budgets, and All-Subscriptions Live Quota & Plan-Upgrade Refresh**
- **Self-Aware Queen Bee (`server/app_actions.mjs`, `ACT-01..05`):** Queen Bee now carries a compact, auto-generated map of Hivemind Desktop's own settings, routing controls, toggles, and caps (with zero extra bytes on unrelated warm turns, `CTX-03` meter parity, and secrets shown strictly as `set` / `not set`).
- **1-click chat action cards (`web/app_action_card.js`, `POST /api/app-actions/respond`):** Ask Queen Bee to change supported settings (appearance, routing, `SAVE` on/off, protocol, safety, Studio toggles, worktrees, or Wave 0 proof budgets) and she renders a server-authored `before → after` confirm card directly in chat. Nothing changes until you click **Apply** (desktop-only, memory-bound single-use claims, stale-value `409` protection, 30-minute/restart expiry, conflict-safe **Undo**). Risky or machine-only controls (API keys, sign-ins, CLI paths, local endpoints, backup restore, deletes, updates, hardware acceleration, voice folder, contract approval, Arm, Ever-Buzz) open their real panel instead. Direct-model pinned threads show an **Ask Queen Bee** chip on matching requests without changing your thread pin.
- **In-place Wave 0 proof budget raise (`server/production_gate.mjs`, `web/pivot_card.js`):** Raise a pillar's Wave 0 proof limits right from chat up to `PROOF_LIMITS` (24 launches / 24 art files) without creating a new contract revision — keeping used counts, passing gates, and approvals intact and displaying `(raised by you)` clearly in chat and Studio.
- **All-Subscriptions Live Quota & Plan-Upgrade Refresh (`TEL-01`, `PST-01`):**
  - Unified duration-based Codex window classification (`classifyCodexWindows`) across OAuth, session rollouts, and overrides so single-window 7-day ChatGPT Pro / Pro Lite plans land cleanly in weekly instead of 5h without resurrecting stale cached bars.
  - Per-window live authority floors (`weeklyLiveAt` / `fiveHLiveAt`) let fresh live readings (`codex-oauth`, `claude-oauth`, `agy`) drop bars immediately after any plan upgrade across all 5 subscription seats while keeping stale-file protection intact.
  - Approved `PST-01` updates allow weekly-only Codex Pro autonomous runs (under the existing 10% weekly cap, zero fake 0% 5h) and count same-reset live dips as `0` spend (never refunding).
  - Automatic polling and **Refresh Quotas** now refresh live plan tier labels (`ChatGPT Pro Lite` added, active Claude credentials file matched, single `agy` spawn on Refresh) and show a quiet sign-in expiry hint without ever writing CLI credentials.

## v2.9.3

**Pivot Card Auto-Hide Fix & Codebase Hygiene Pass 2 (Human Readability + Developer Notes)**
- **Wave 0 Proof Gate card stays out of the way (`web/pivot_card.js`, `web/app.js`):** The Proof Gate card now auto-hides whenever Queen Bee or the active thread is busy thinking/working, stops showing the misleading **Switch Method & Re-Prove** button on `UNVERIFIED` or `MISSING_ASSET` states (reserving it strictly for genuine `METHOD_FAILURE_PIVOT` / `IMPLEMENTATION_FIX` failures), and includes a dismiss `×` button that keeps the card hidden until the gate state actually changes.
- **Full-codebase readability & developer notations (`server/`, `web/`, `src-tauri/`, `docs/ARCHITECTURE.md`):** Unwrapped packed multi-statement lines across 25 core web and server modules (AST- and token-proven identical code with zero behavior changes), added structured file headers, section banners, and invariant notes across JS, CSS (TOC + 65 banners without unwrapping rules), and Rust (`lib.rs`, `native_browser.rs`, `audio_branding.rs`), and published the 272-line `docs/ARCHITECTURE.md` developer map.

## v2.9.2

**Codebase Hygiene Pass 1 — Surgical Dirty-Code Cleanup**
- **Shared leaf helpers (`web/shared_utils.js`, `server/shared_utils.mjs`):** Consolidated 33 byte-identical duplicate helper copies (`esc`, `arr`, and `isObj`) into two side-effect-free leaf modules while keeping lookalike helpers with differing signatures untouched.
- **Dead-code removal:** Removed 12 proven 0-reference unused local bindings and unused imports across `server/`, `web/`, and `scripts/` with zero changes to behavior, APIs, schemas, `tests/`, `tests/guards/`, or `src-tauri/`.

## v2.9.1

**Production Method Obligations, Fullscreen-Safe Godot Capture & Isolated Worktree Contract Sync**
- **Runtime-only art obligations + 1-click contract repair (`MTH-05`):** Existing-project audits now only require real runtime images actually used by game code or scenes inside the engine folder — scratch, reference, comparison, and `art_source/` files are never locked as required final obligations. Already-broken contracts get a clean user-approved Repair revision in **Audit & Upgrade Production Methods** without losing custom rules.
- **Hidden Godot capture blocks known fullscreen paths & title-screen filming (`MTH-06`, `WRK-23`):** Godot proof captures now pass `--windowed --single-window` and a server-set `HIVEMIND_CAPTURE=1` flag on both import and capture, scan `.gd`/`.cs` scripts and `project.godot` (`window/size/mode`) before launching to block known fullscreen/window-move calls (`fullscreen_risk` with exact file:line + 1-line guard), and resolve a dedicated proof/gameplay scene instead of filming a boot or title menu (`proof_scene_needed`).
- **Uncommitted `docs/production/*` visible in every isolated worktree (`MTH-02`):** Isolated worktrees now receive a verified seed commit of the approved production contract files (refreshed on resume and mid-job switches) while diffs hide untouched seeds and merges strip the seed back to merge-base — so departments see the contract immediately without dirtying, overwriting, or committing your main checkout's files, and worker tampering still fails `MTH-02`.

## v2.9.0

**Best-Practice Production Methods, Built-In Exceptions, Anti-Placeholder Gates & Wave 0 Proof-Pivot Engine**
- **One smart method engine for every project type (`MTH-01..MTH-08`):** Replaces static hardcoded `WAVES`/`SLICE` templates with a domain-agnostic Method Architect (`server/method_architect.mjs`) across Game, Desktop App, Web App, and Custom projects. It derives what must be proven from your brief and concept pictures, compares at least two genuinely different method families with real asset math, challenges whether tests could false-pass, and locks your approval to your inputs and concept art. Offline mode stays honest: it marks methods undecided and starts with a blocking Wave 0 discovery task instead of guessing a plan.
- **6-step Guided Project Creator (`DAT-11`):** Adds Step 4 (**Method & Blueprint**) between Concept and Build (`Type → Design → Concept → Method → Build → Launch`), with **"Not sure — recommend for me"** selected by default on every decision, cancelable investigations, and 7-day resumable drafts.
- **Art & Assets department + task-only cooldowns:** Adds dedicated `visual_art` ownership (`assets/` and `art/` folders), engine-aware shared paths, strict Lead `taskType` allow-listing with `produces: "<obligationId>"`, and task-only `blocked_asset` pauses so an image cooldown no longer parks unrelated engineering tasks.
- **Server-enforced rules with mandatory `exceptions[]` (`MTH-01`, `MTH-02`):** Authoritative contracts, gates, attempts, and exception grants live in additive SQLite tables (`docs/production/methods.json` is a hash-checked export; external edits pause the gate until re-approved). Every built-in rule and generated ban requires explicit, scoped, expiring exceptions with verdict ceilings — worker inline comments (`// METHOD_OK`) are never honored.
- **Anti-placeholder detectors & deliverable obligations (`MTH-05`):** Curated linear-cost detectors catch primitive substitutes (like `draw_rect` props or `"FOOD"` stand-ins) before integration while honoring registered HUD/vector exceptions; ambiguous hits become gate-blocking debt without burning repair attempts; zero hits never proves missing art exists.
- **Quiet real-render proof capture & independent critic (`MTH-06`, `MTH-07`, `WRK-23`):** Empirically verified Rung 1 quiet Vulkan Godot capture (`--write-movie` PNG sequence, zero visible window, zero focus steal, sharing the `WRK-25` heavy-task slot), built-in Browser desktop web capture (`BRW-03`), deterministic non-visual persistence/output checks, and an independent per-observable critic with 6 deterministic verdicts (`UNVERIFIED`, `MISSING_ASSET`, `METHOD_FAILURE_PIVOT`, `IMPLEMENTATION_FIX`, `POLISH`, `PASS`) and zero fake percentage scores.
- **Wave 0 Proof Gate & 1-click Pivot Card (`MTH-04`, `MTH-08`):** Every automated dispatch path (Studio, Start Work, `/batch`, scheduled tasks, workflows, Honey Climb, Ever-Buzz) checks `admit()` before scaling. **Merge** (`Merge Systems Code Only`) is cleanly separated from **Gate Unlock** and proof ticks so working combat/menu code is never stranded during a method switch, with a clear **Continue Without Proof** escape hatch (`accepted_unproven`) when needed.
- **1-click Read-Only Audit & Upgrade for existing projects:** Open **Audit & Upgrade Methods** inside Hive Studio Setup to run a strictly read-only audit first (0 files touched), review inherited `baseline.json` debt and preserved systems, and create a non-destructive checkpoint backup before upgrading.

## v2.8.4

**Pictures on Your Own GPU, Nano Banana's Cooldown in Sight & Images That Open Full-Window Again**
- **Local image generator (`WRK-25`):** Hivemind can now paint pictures with stable-diffusion.cpp on your own graphics card, without an account or a usage limit. Choose its folder in Options › AI Models & Routing › Local Image Generator, where you also set the default size and steps. If Hivemind finds an install on one of your drives, it shows you where, and uses it once you press Save. It paints one picture at a time and never next to a local AI model or another heavy job. Stop, END NOW and closing Hivemind end a picture at once.
- **It steps in when Nano Banana rests:** While Gemini's image tool is cooling down, picture requests in a chat, in the Guided Creator and in Hive Studio go to your GPU. A paid image API never takes over by itself: chats and the Guided Creator ask you first, and an image model you pick yourself is always tried.
- **Bees can paint too (`WRK-26`):** Every bee that may change files gets a small command for making or editing pictures, with up to four reference images. A bee that waits for its picture is no longer mistaken for one that hangs.
- **Image tools in the Model Controls title bar (`HST-12`):** Two small pills show whether Nano Banana is ready or how long it still cools down, and whether your GPU is free, busy or not set up. Nano Banana's limit is separate from Gemini's text quota, so Gemini keeps working on text. The cooldown ends by itself as soon as Nano Banana makes a picture again. If Hivemind got it wrong, press × to clear the cooldown, or mark one by hand in the options.
- **Images open full-window again (`SET-07`):** A click on a picture link in a chat opens the full-window viewer. Before, it opened the Side Panel. If your setting was Side Panel, this update changes it to Full-window viewer once; choose Side Panel again in Options › Chat Links and it stays. A missing picture now closes the viewer and tells you, instead of leaving an empty window.

## v2.8.3

**Hung Scripts Can No Longer Hold a Bee Forever**
- **Time limit for every bee (`WRK-24`):** A bee is stopped after 30 minutes (60 for heavy work), and Queen Bee, a Lead or a council seat after 15. Before, a script with an endless loop could keep a bee busy without end. Time the PC sleeps or a bee waits in a queue does not count, and Direct chats have no limit.
- **Waiting on a hung command is noticed sooner:** A bee that only keeps checking the same command, with nothing new to see, is stopped after 12 minutes by default. Before, each check counted as activity.
- **One retry that knows what went wrong:** The same model tries once more. It is told which command hung, where the first attempt's work is and to look for the endless loop. A hung script never moves the work to another model.
- **Scripts that end by themselves:** Bees are told to cap every loop in engine and test scripts, and to use `--quit-after` in Godot.
- **Leads:** A department Lead that stalls halfway now fails with a clear reason. Before, half an answer could be read as its plan.
- **Settings:** Both time limits are in Options, Account Safety Guards, Hang Watchdog. 0 turns one off.

## v2.8.2

**No More Pop-Up Windows While You Work**
- **Engines and tools run headless (`WRK-23`):** Queen Bee, department Leads, directly chatted models and all bees are now told to run Godot, Unreal, Unity, Blender, browsers and test runners without a visible window during imports, builds and tests. Before, a Studio bee could start Godot and its window opened over your work.
- **Windows only when you ask or approve:** Headless is always the normal rule. If a test genuinely needs your eyes or a hands-on playtest that headless can't verify, Hivemind asks first (*"Is it okay to launch a headed window for this next test?"* + what to check) and only opens a visible window once you say yes.
- **Godot checks in Honey Climb and Ever-Buzz:** A check command may now run Godot with its headless switch. Before, it was refused as a hidden browser.

## v2.8.1

**Previews From Unmerged Worktrees & One-Click Installs for Missing Tools**
- **Links into a worktree open in the Side Panel:** Images, Markdown, code, media and HTML charts that a bee or Studio department made in a worktree that is not merged yet now open with a click. Before, you got "Could not load this image". Previews are read-only. Git internals, `.env` files, keys and credential files stay blocked, and so does everything else in Hivemind's data folder, also through links inside a worktree.
- **Missing tool? One click:** When a job needs a tool that is not on your PC, such as Godot, Blender, FFmpeg or Python, Queen Bee now asks whether to install the recommended version. Nothing is downloaded or installed until you choose it.

## v2.8.0

**The Right Model for Each Job: Department Specialties, Fable Bees, Difficulty-Matched Claude Models & Gemini Leads**
- **Department specialties (`HST-11`):** Every Hive Studio department has a **Specialty** in Studio Setup: Engineering, QA & Performance, Audio, Animation & VFX, Visual Art, UI & UX, Story & Game Design, Research & Docs, or no preference. Its Lead and its bees try the models that suit that work first. Models on SAVE, at a limit, resting or signed out are skipped, and then your left-to-right model order decides as before. Presets come with a specialty, and existing departments get one from their name until you choose. A Lead you picked yourself always wins.
- **Fable 5.2 as a bee and as a Lead:** Queen Bee or a Lead can send a Fable bee for story writing, game design, dense documents or a deep cross-check. Bees never land on Fable by themselves, so routine work does not use it up. Fable leads Story & Game Design departments, or any department where you pick it. SAVE, limits and rest periods still block it, and the reason is shown. Bees on Fable stop at 85% of the Claude 5-hour window, so Queen Bee keeps her reserve. Queen Bee herself stays on the model you set.
- **Claude model matched to the difficulty (`MOD-05`):** Bees and automatic Leads on a Claude card use Sonnet 5.5 for light reading and simple docs, Opus 5.5 for routine work and Opus 5.6 for hard work and every retry. Opus 5.6 is only used when your Claude Code version supports it. Pinned models, pinned Leads, your Scout choice and slash commands are never changed.
- **Gemini and Google Claude can lead departments:** Read-only `agy` runs now use its plan mode, which blocks file changes while the model can read the project. Hivemind checks that your `agy` has this mode. Older versions, and any where the check fails, run as before and are not picked as Lead by themselves.
- **Two switches in Options › AI Models & Routing:** **Specialty first, fall back to quota order** and **Match the Claude model to the difficulty**. Both are on by default.
- **See why a model was chosen:** Hover over a bee's model, or open it in the Hive View, to read the model and the reason.
- **Fixes:** A model that a CLI rejected while running is now really left out until the restart. `node scripts/readme_gallery.mjs --check --tag vX.Y.Z` now checks the README; before, it did nothing and reported success. An unknown specialty is refused with a clear message, and Studio Setup no longer shows the old Lead preview after you change the specialty.

## v2.7.2

**Hive Studio: Real Parallel Departments, Quota Failover & Launch Limits That Fit the Job**
- **All departments at once:** In Full Tilt, every independent department plans and works at the same time. Before, only three did. How many bees really run is up to **Max parallel workers** and the hardware guards. Normal still runs one at a time.
- **Parallel tasks inside a department (`HST-09`):** With Isolated Worktrees in Full Tilt, independent tasks run side by side, each in its own worktree. A Lead can say that a task `needs` another one and which `files` it changes; those run in order. When two results conflict, the later task is redone on top of the merged work, so nothing is lost. Checkpointed projects keep one writer at a time.
- **Out of quota means the next model, at once (`HST-10`):** When a worker or Lead is turned away with `RESOURCE_EXHAUSTED` or another quota error, its work moves to your next model that is not on SAVE. The empty model rests until its reset time, no attempt is used up and the refused start is not counted. The job pauses only when no model is left, and says so.
- **Launch limit that grows with the job:** 16 AI launches per department, at least 24 and at most 240 per job, instead of 24 for every job. Studio Setup and the Studio tab show the real limit. A paused job from v2.7.1 gets the new limit on Resume. Honey Climb and Ever-Buzz are unchanged.
- **Time limit that grows with the job:** 30 minutes per department, at least 2 hours and at most 12 hours, instead of 2 hours for every job. Before, a healthy job with many departments was stopped after 2 hours and could not be resumed. Paused jobs get the new limit on Resume.
- **QUEUED shows what is waiting:** The Bees panel lists waiting Studio tasks and departments with icon and title. Click one to open its department.
- **Fixes:** "Stop after this cycle" and pausing no longer start bees that were still waiting for a slot. Stop also ends a waiting Lead. Audit tasks read the job's branch instead of your checkout. A long wait for a slot no longer uses up the time a bee may wait for free memory. A resumed job keeps the launch counts of finished departments. A crashed department shows as failed, a stopped job leaves no open tasks, and empty worktrees of failed tasks are removed.
- **Order and hand-over fixes:** What a task or department `needs` always comes first, even when both change the same file. A failed department skips everything that depends on it, and one with nothing to change no longer counts as failed. In Checkpointed projects, a bee that stops partway no longer hides its edits from the folder check or from the next bee. A bee that only writes about rate limits no longer pauses a model, reset times in milliseconds, seconds or `Retry-After` are read correctly, and Codex's own usage-limit message is recognized. Stray files from a read-only bee no longer cost a writer an attempt.

## v2.7.1

**Studio Setup Finds the Folders of a Brand-New Project, plus Small Reliability Fixes**
- **Folder scan for projects without code yet (`server/studio_ownership.mjs`):** **`Suggest folders from my project`** in Hive Studio Setup said "0 folders found · 0% of your source files covered" when a project had folders but no code files (only `.gitkeep` and `.md` files, or empty folders). It now suggests up to 12 of the real feature folders, such as `game/scripts/combat`, `game/tests` and `tools`, starting with one for each department, and says **`12 scaffold folders found (no code files yet)`**. Projects with code are scanned exactly as before.
- **More game folder names find their department (`server/studio_folder_hints.mjs`):** `bosses` goes to AI & NPCs, `scenes`, `shaders`, `audio_source`, `art_source` and `environments` to World Systems, `save` to Items & Progression and `settings` to UI & HUD. An add-on you picked, such as Audio Systems or Rendering & Shaders, still comes first.
- **Escape over Settings asks first (`MNU-10`):** With the Guided Project Creator or Studio Setup opened on top of Settings, Escape closed it and dropped what you had typed. It now asks before discarding anything.
- **Clean-up after a crash (`DAT-10`):** Working folders that the Guided Project Creator left in the attachments folder after a crash are removed by storage clean-up once they are 24 hours old.
- **Follow-up questions:** An unreadable AI answer full of `[` characters can no longer stall the app for a moment.
- **README release gate (`WRK-20`):** A release now needs a README section for its own version series with a real screenshot inside it. A version number mentioned somewhere else no longer counts.

## v2.7.0

**Guided Project Creator, plus Permission, Project Linking & Thinking Indicator Fixes**
- **Guided Project Creator (`server/project_wizard.mjs`, `web/project_wizard.js`):** Turn an idea into a ready project in five steps. Open it from the sparkle button above the chat list or **`Guided Creator`** in the Studio tab, pick **Game**, **Desktop App**, **Web App** or **Custom**, click through the design choices, and optionally let an AI ask 3 to 4 follow-up questions.
- **Concept art you approve:** Each project type has three picture slots with **Generate**, **Yeah**, **Reroll**, **Tweak** and **Upload Image**. Pictures come from your Gemini sign-in through Antigravity, or from a Gemini / OpenAI image key when that is set up; the dialog names every service that may be used, in order, and closing it cancels a running picture. A Gemini seat on SAVE is used only after you say yes. You can continue with any number of pictures, including none.
- **A project that is ready to start:** The creator makes the folders, saves approved pictures in `docs/references/`, writes `docs/DESIGN_BIBLE.md`, `docs/VISUAL_TARGETS.md`, a three-wave `planned.md`, `README.md` and `.gitignore`, makes a first local git commit (never pushed), turns on Hive Studio and gives every department its folders. It then stops on a summary; no AI starts until you ask.
- **Folder and image safety (`DAT-11`):** New projects are refused in drive roots, system, AppData and credential folders, Hivemind's own data folder, any folder that already has files and any folder that already is a project. Only real images from Hivemind's own attachments can be copied into a project.
- **Allow no longer sends your request twice (`WRK-21`):** Approving a permission card on a turn whose bees or Studio job already started used to put the same prompt in the queue again. Allow now only grants access there. The same goes for a **Request Review** plan once you approve it, whether you click Allow before or after Approve; a rejected plan keeps its retry. A request that was blocked before anything started is still sent again after you allow it. "Allow once" for web search on a running turn covers your next message, and a Start Work run that waited on the card continues.
- **Link a standalone chat to a project (`CTX-04`):** The top-bar project menu now says **`Link this chat to a project`** for a chat outside every project. Picking a project moves that chat in place and keeps it open. **`+ Add project…`** (and the sidebar button) offers **`Link current chat to this project`**, ticked by default. Project chats and imported chats still just switch projects and are never moved.
- **`Queen Bee is thinking` ends when she is done (`WRK-22`):** The indicator now clears as soon as bees take over or a Studio review ends, and comes back only for a new Queen run, showing "reviewing worker results" for the whole review. Google Claude and Gemini bees running a long tool no longer look idle. **Regenerate** works again (it called a missing function).
- **Polish (`MNU-11`, `BRW-12`):** Sidebar panels scroll instead of clipping when even the tightest density does not fit, and the page-bar watcher looks at no more than 200 elements per burst of attribute changes.
- **README gallery & release gate (`WRK-20`):** Refreshed the five Studio screenshots in the GitHub README, and releases are now blocked when the gallery is missing the current feature series or a referenced screenshot.

## v2.6.1

**Studio Setup, Usage Ledger, YouTube Fullscreen & Browser Page Speed Fixes**
- **Studio Setup, `+ Add Dept` & room filter clicks (`MNU-10`):** Fixed `#view-board[data-studio-sub]` swallowing clicks inside the Studio bar so **`Studio Setup`**, **`+ Add Dept`**, and **`All / Active / Idle`** always respond. Enforced single ownership of the shared `#modalBack` backdrop across Settings, Chat Import, and Studio Setup (fixing stale sessions after replacing a dialog and preventing closed Chat Import dialogs from swallowing `Escape`).
- **Usage `Ledger` panel visibility & scrolling (`MNU-11`):** Fixed opening **Ledger** inside `LIVE USAGE` collapsing the box to its single-line `ultrathin` header strip. Opening Ledger now always shows its `7d / 30d / All` range pills and group tabs (with clear loading, empty, or error text), replaces the usage bars while open so it scrolls smoothly inside short or narrow sidebar panes, and restores the bars and auto-density cleanly on close.
- **Monitor fullscreen video reliability (`BRW-11`, `MNU-02`):** Fixed YouTube and HTML5 videos being kicked back out of fullscreen during window resize reflows. The shell now notifies the UI before resizing, keeps fullscreen painted across transient non-modal hides, blocks layout-profile auto-switches while a video fills the monitor, recognizes `.modal-overlay` dialogs so real dialogs still exit fullscreen cleanly, and blocks background agent tabs from taking over the monitor.
- **Faster browser pages & YouTube comments (`BRW-06`, `BRW-12`, `GPU-12`):** Removed global `style` observation and whole-document YouTube subtree mutation scanning from `page_dock_init.js` (targeted YouTube bar elements + `yt-*` events; comment/feed/player filtering + scan backoff on other sites), throttled `page_state_init.js` mutation and resize restore checks to 250 ms, pre-seeded the clean Chromium User-Agent read-only at startup to eliminate first-tab reloads, and cached the WebView2 page address & environment in the ad-block handler while returning an empty `204` for blocked ad requests (keeping hard `403` for loopback server isolation).

## v2.6.0

**Hivemind Studio, Built-in 3-Seat Review Council, Honey Climb, Ever-Buzz & Wax Seal**
- **Unified `Studio` Tab & 3-Tier Hivemind Studio (`HST-01..08`):** Replaces `Board & Graph` (preserving saved layouts) with `Hive View | Kanban | Graph | Council`. Toggle **`Hive Studio`** per project in the Protocol bar (`#bees` stays byte-identical when Studio is OFF). Tier 1 Queen delegates to persistent Tier 2 Department Leads (read-only managers on hidden threads) who coordinate Tier 3 workers (strict depth-3 cap).
- **Unlimited 0-to-30+ Customizable Departments (`server/studio_presets.mjs`, `web/studio_setup.js`):** Flat equal-sized floor-plan room grid inside the golden cutaway beehive shell (`Queen's Chamber` at top, **`Wax Seal`** at bottom, active rooms glowing in place, `All | Active | Idle` filters + search + zoom/pan). Includes `Game Dev (8)`, `Desktop App (4)`, `Web App (4)`, and `Blank (0)` editable JSON presets, 1-click System Add-Ons, deterministic Repo Auto-Suggest, searchable icon picker, owned-folder prefix routing, and Archive/Split/Merge/Delete.
- **Department Micro View & `Pollen Queue`:** Click any room to enter its hexagonal bee room with Lead & worker bees, crash-proof structured sub-task claims (`Pollen Queue`), spend meter (`N/24`), and slide-in `Selected Worker | Dept Lead & Memory` inspector.
- **Built-in 3-Seat Collaborative Review Council (`server/council.mjs`, `web/studio_council_view.js`):** 3-round read-only council with shared-plan co-editing, live cost quote before launch, automatic exclusion of the active Queen model (defaulting to Fable 5.2 + Astra 6.3 + Gemini 4 Neon High), one-time legacy default migration with user-edit preservation, and commit-SHA `targetHash` outdated detection.
- **Opt-in `Honey Climb` & `Ever-Buzz` (`server/cycle_engine.mjs`, `server/hill_climb.mjs`, `server/hill_verify.mjs`):** Both OFF by default with user-only arming (`HIL-01`), server-measured median/MAD verification, combined Performance + Reference Image dual-gate support, blind swapped visual critic, retained first-render visual approval picture (`<dataDir>/honey-climb-captures/`), 0-token resting between cycles, monotonic quota tracking using genuine per-window telemetry timestamps (`PST-01`), clean `WIND DOWN` / `END NOW` parking, and paused-climb Resume / Stop recovery cards.
- **`Wax Seal` & Checkpointed Workspace Safety (`server/scoped_snapshots.mjs`, `server/git_worktrees.mjs`):** Pre-merge verification gate returns honest amber **`unverified`** (requiring explicit Merge confirmation) when zero project checks run in a fresh worktree; fail-closed unknown-ancestry worktree protection; Isolated mid-job containment guard; and Checkpointed Unreal-safe scoped snapshots with per-file hash-checked Restore, ordinary-bee **"Review changed files"** action, outside-department change warnings, startup orphan reconciliation (`DAT-03`), and automatic 14-day closed-snapshot pruning.

## v2.5.4

**Customizable Deep Queen Bee Picker, Opus 5.6 Default & Native-CLI Queen Fallback (`WRK-19`)**
- **Deep Queen Bee picker in Settings › Routing:** Added a full **Deep Queen Bee** model, effort, and reset picker (`settings.taskModels.queen`) right alongside Fast Coordinator and Scout so every Queen role is customizable. Defaults to **Claude Opus 5.6 High** when Claude Code is installed (picking **Fable 5.2** automatically routes onto Fable's dedicated weekly bucket).
- **Native-CLI-first Queen & Coordinator fallback (`WRK-19`):** Fixed both `pickForTask("queen")` fallback and `pickCoordinator()` spillover so a capped or SAVE seat never silently drops onto tool-less headless Antigravity (`gclaude` / `gemini`) ahead of native tool-capable CLIs (`claude.exe` Opus 5.6 High → `fable` → `codex.exe` Astra High). Headless Antigravity stays available as a warned last resort for Google-only setups, while dispatched `review`/`plan` and worker drag-order routing remain untouched.
- **Context-sensitive Smart Defaults refreshed (`setup_defaults.mjs`):** Updated the Queen/worker rankings chart from stale `Opus 5.5` to **Opus 5.6**, ranked native Claude Code ahead of tool-less Google Claude for Queen, and wired first-launch setup to populate `taskModels.queen` matching the user's installed CLIs.

## v2.5.3

**Built-in signed-in Browser hardening & reliability (4-seat, 3-round Mini-Council)**
- **Live-origin verification on every agent step (`BRW-08`):** Every non-navigate, non-wait step now checks the tab's live `location.origin` natively before acting or reading content. If a click or redirect moved to a new site, mutating clicks/typing fail closed (`409`, asking the bee to re-snapshot) and snapshots prompt for approval on the new site before returning any text or screenshot.
- **Read-only token & liveness containment (`BRW-04`, `BRW-08`):** Read-only runs never receive a browser token (`HIVEMIND_BROWSER_*`); revoking a bee's token, disconnecting the CLI request, or closing the server immediately expires waiting approval cards so a late click never fires an orphaned action.
- **OAuth consent, 2FA/OTP & agent popup protection (`BRW-04`, `BRW-09`):** One-time-code / 2FA fields, sign-in pages, and OAuth consent phrases (`Authorize`, `Grant access`, `Allow access`, `Continue as`) are now always once-only (`Allow once` / `Deny`) even with "Allow always (all sites)" enabled. Background agent tabs can no longer open desktop popup windows or orphan user tabs.
- **Honest private-page & CLI signals (`BRW-10`):** Resumed Queen Bee sessions always receive a compact `BROWSER_REMINDER`, and one shared `browserCliHint()` gives writable shell-capable bees both PowerShell (`& $env:...`) and Bash invocation forms across worker, steered, and Direct runs. Snapshot blocks now report HTTP 401/403/404 and sign-in forms honestly ("may be private or signed out"), honor `--no-screenshot`, drop unmeasured `"Console errors: none"`, mark truncated text accurately, and frame CLI snapshot output with an untrusted-content notice.
- **Tighter browse-intent matching & test-fixture hygiene (`WRK-18`):** Fixed `detectBrowseIntent()` same-line matching (avoiding false triggers on `open source`, `read-only`, `check failed`, or across blank lines while catching polite phrasings and Markdown links), scrubbed a non-placeholder test URL in `tests/v252_voice_isolation_echo.test.mjs`, and added a permanent guard (`workers:fixture-repo-owners`) keeping test fixtures on placeholder repo owners.

## v2.5.2

**Voice chat isolation & speaker-echo protection**
- **Voice stays in the open chat.** Voice messages always go to the chat you have open; with no chat open, a new one is created first. The old shared "Voice" thread is no longer used. Switching chats starts a fresh GPT Voice session. Voice into an imported (read-only) or busy chat is declined with a spoken reason.
- **Standalone chats are isolated.** A chat with no project gets no project header, no other-chat index and its own private working folder; bees never run in Hivemind's own folder.
- **Half-duplex echo guard.** While Hivemind speaks, and for 550 ms after, hands-free and Dictate capture is paused; Push-to-Talk still interrupts at once. This covers Hivemind's own speech only, not audio from other apps. Auto-mute no longer fires while Queen Bee is thinking or speaking.
- **Built-in signed-in Browser discovery & URL-first inspect.** Posting a URL before the verb (e.g. `https://github.com/... inspect this`) now triggers the built-in signed-in Browser auto-browse, and Queen Bee plus shell-capable bees are now explicitly told how to use `HIVEMIND_BROWSER_CLI` so they can inspect signed-in/private pages instead of claiming Hivemind has no browser.
- **Volume Mixer label.** The Browser audio session is now named "Hivemind Browser" in the classic Volume Mixer and other mixers that honour session names. Xbox Game Bar still lists these sessions as `msedgewebview2`; this release does not change that.

## v2.5.1

**Opus 5.6 Stability & Hardening Release (15 Surgical Fixes + 11 Astra Pre-Ship Sweep Catches)**
- **Storage, Backups & Database Safety (`DAT-03`, `DAT-05`, `DAT-09`, `DAT-10`):**
  - **Automatic corrupt-DB recovery (`server/db_migrate.mjs`, `server/state_store.mjs`):** Confirmed SQLite corruption (`SQLITE_CORRUPT` / `SQLITE_NOTADB` / `integrity_check` failure — never `SQLITE_BUSY`, schema-newer, or disk-full) automatically quarantines `hivemind.db` + `-wal`/`-shm`/`-journal` sidecars and restores from the validated `last-good` backup, persisting a recovery notice that locks attachment GC and backup rotation until acknowledged.
  - **SQLite-native hygiene snapshots & archive cleanup (`server/storage_hygiene.mjs`, `server/state_store.mjs`):** Cleanup safety backups now snapshot `hivemind.db` via SQLite `.backup()` (not stale `state.json`), and `deleteThread()` deletes matching `compacted_archives` rows in the same SQLite transaction so orphaned attachments release cleanly.
  - **Safer backup defaults & shell settings mirror (`server/backup_sync.mjs`, `server/state_store.mjs`):** Encrypted backup exports now require `>= 12`-character passwords (existing 4-char archives still decrypt/restore), omit saved browser logins unless explicitly opted in (`includeVault: true`), and mirror non-secret shell settings (`minimizeToTray`, `closeToTray`, `startWithWindows`) atomically to `shell-settings.json` with Windows `EPERM`/`EBUSY` rename retry.
- **Media Streaming, Offline Voice & Seamless Updater (`AUD-09`, `SET-06`):**
  - **Safe file streaming (`server/index.mjs`):** Replaced all 6 bare `createReadStream().pipe(res)` sites with one shared `sendFileStream()` helper handling pre-open 404/500 JSON responses, `Range`/`206`/`416`, client aborts, truncated-stream detection, and handle cleanup without uncaught stream errors.
  - **Immediate offline voice `Stop` (`server/voice.mjs`):** Aborting Kokoro/Piper TTS now rejects immediately, drops any late clip, cancels queued sentences behind it, and keeps `sherpaBusy()` accurate until the active worker finishes.
  - **Verified seamless-update rollback (`src-tauri/src/handoff.rs`, `src-tauri/src/lib.rs`):** Installer exit code `0` now also requires a verified replacement binary before handoff; partial/failed replacements are quarantined and logged before restoring the original executable.
- **CLI Safety, MCP Config & Browser Polish (`V2M-04`, `BG-05`, `BRW-07`):**
  - **Strict install-channel detection (`server/cli_watcher.mjs`):** Only confirmed global npm installs run `npm install -g`; `pnpm`, `bun`, `yarn`, `volta`, `winget`, `scoop`, project-local `.bin`, and unknown paths refuse npm cleanly with exact manual update hints.
  - **Two-way CLI exclusion & background checks (`server/cli_lock.mjs`, `server/terminal.mjs`, `server/cli_watcher.mjs`, `server/cli_plugins.mjs`):** Terminal sessions, sign-ins, plugin probes, and bees now share two-way exclusion with CLI updates; timed-out installers kill their full process tree before releasing the lock; opted-in auto-update runs a startup check when overdue (`> 6 h`) and preserves per-CLI errors until cleared.
  - **Atomic, strict MCP config writes (`server/extensions.mjs`):** `readJsonStrict()` uses fatal UTF-8 decoding and refuses corrupt or malformed `mcpServers` files (backing up without overwriting), serializes concurrent edits, and retries Windows atomic renames.
  - **Built-in Browser hardening (`src-tauri/src/native_browser.rs`, `src-tauri/src/overlay_menu_init.js`, `web/browser_data.js`):** Bound `close_native_tab` to the native tab list, tightened `native_browser_clear_data` reporting (default `nativeCleared = false`), and hardened overlay menu initialization.

## v2.5.0

**CLI & Model Auto-Updates (Opus 5.6) & Unified CLI Plugins & Skills Store**
- **Settings › CLI & Model Updates (`MOD-01`..`MOD-03`, `V2M-04`, `BG-05`):**
  - Added a consolidated **CLI & Model Updates** screen showing installed CLIs (`Claude Code`, `Codex`, `Antigravity`, `Cursor`, `Grok`, etc.), install channel (`Native` / `npm`), live version, busy/lock state, 1-click **Update Now** using official hidden self-updates (`claude update`, `agy update`, `codex update`, plus resolved `npm.cmd` fallback), and version re-verification.
  - Added live model discovery (`server/cli_models.mjs`) and hot catalog refresh (`server/model_updater.mjs`, online auto-refresh **ON by default** with Settings toggle, zero app restart required) + `models.json` schema CI validation (`tests/models_json_schema.test.mjs`) adding **Claude Opus 5.6** (`claude-opus-5-6`) while keeping `claude-opus-5-5` selectable and 100% backwards-compatible with v2.4.x.
  - Strictly family-preserving, capability-gated auto-promotion (`resolveSeatModel`): Claude Opus seats automatically upgrade to **Opus 5.6** when `claude.exe` supports it, while Google Claude (`agy`) stays on **Opus 5.5** until `agy models` lists 5.6 (exact dispatch-effort validation). Pinned seats are never overwritten and offer a 1-click **Upgrade** synced cleanly with Settings drafts; warm sessions preserve their starting model and Queen tier; rejected models suppress per seat for the session with a non-destructive **"Retry with <fallback>"** button.
- **Unified CLI Plugins & Skills Store (`PLG-01`..`PLG-03`, `server/cli_plugins.mjs`, `web/plugins_store.js`):**
  - Built a merged **Codex + Antigravity + Claude** storefront inside **Settings › Extensions & Plugins** styled to match Hivemind Desktop (zero new windows, zero hover blur/compositor churn, hard 48-card page-replace DOM cap, 2-column shelves).
  - Features **Browse** and **Installed** tabs, debounced server-side search, type & provider filters, **"Your plugins"** top strip (separating Claude's internal `@builtin` plugins into a toggle-only subsection), Anthropic Official / Partner Reviewed / category shelves, opt-in `"Show unreviewed"` toggle, in-flow Details view with verbatim `shownCommand` / `--accept-command <sha256>` approval (never `-y`), and 1-click **Share skill to other CLIs**.
  - Added `~/.codex/skills` + `<project>/.agents/skills` discovery with symlink/junction containment checks, fixed Codex bridge self-copy and `findSkillForSlash()` priority bugs, added per-CLI `extensionsSummary()` filtering before the 40-skill cap, computed honest `computeReach()` badges, and hardened read-only Claude runs with `--settings '{"disableAllHooks":true}'` (never `--bare`).
  - Preserved 100% of existing features: HMD UI Themes, Custom MCP (`••••` masking), Rules, Cross-CLI Bridge, and Local v2 Sandboxed Plugins.
- **Shared Per-CLI Safety Lock (`server/cli_lock.mjs`):** Unified `SEAT_TO_CLI` (fixing `gclaude -> agy` lock mapping), normalized `workers ∪ listRuns()` separately, fail-fast `409 CLI_BUSY` for mutations, visible wait + cancellation & live permission revalidation before queued bee spawns, and patched all 27 Astra 6.3 High read-only diff-sweep catches.

## v2.4.5

**Wave A Cleanliness, Performance & Green Test-Suite Baseline**
- **Chat draft & thread-switch isolation (`CTX-01`):** Fixed a race where switching chats (including New Chat, project `+`, import, delayed capability picker, split-pane forks, or sending from an empty New chat) while a send was in flight could leak or overwrite another thread's draft or post into the wrong chat (`S.draftOwner`, `enterThreadDraft()`, `settleDraftSwitch()`, `restoreCapPickDraft()`, `clearCapPickParked()`).
- **Live Sync metadata comparison (`server/state_store.mjs`):** Replaced fragile length-only comparison in `mergeSyncedMessages()` with full text plus a key-order-stable, `__proto__`-safe, cycle-safe `stableStringify()` so same-length status/cost edits always sync cleanly without key-order churn.
- **Fast, safe Backup snapshot listing (`server/backup_sync.mjs`, `DAT-03`):** Added a bounded nanosecond-stat (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`) LRU digest cache with 30 s revalidation TTL and symlink/reparse-point canonical containment checks (`snapshotEscapes()`) — cutting repeat snapshot listings from ~400 ms / 500 MiB read down to ~2 ms / 0 MiB read while restores continue full archive verification.
- **Linear chat rendering & parallel syntax checks:** Replaced quadratic preceding-user lookup in `renderChat()` with a single forward pass (`web/chat_turns.js`), and parallelized `scripts/check.mjs` across a bounded worker pool (~25 s → ~5 s).
- **Green 3-tier test baseline & CI (`WRK-09`):** Added `scripts/test_tiers.mjs` (`test:fast`, `test:integration`, serial `test:browser`, and shell-free `test:all`), wired Windows CI to run the full fast tier, normalized CRLF reads across guards/tests, and updated outdated legacy test assertions (all 12 Astra 6.3 High read-only diff-sweep catches patched and verified).

## v2.4.4

**Agent Browser Approval Scopes (`Allow once` / `Allow this site` / `Allow always`) & Unified Chat-Bar Permissions Menu**
- **Granular Browser approval cards (`BRW-04`):** New-site prompts now offer **Allow once**, **Allow this site**, **Allow always (all sites)**, and **Deny**; download prompts offer **Allow once**, **Allow downloads on this site**, **Allow downloads always**, and **Deny**.
- **Strict safety line on passwords & payments:** Password/credential typing and checkout/payment/purchase clicks ALWAYS require explicit per-action **`Allow once`** approval — never bypassed by `Allow always` switches and never persisted, with kind-bound native preflight approval (`approvedSensitiveKind`) so a download approval can never bleed into a checkout or password action.
- **Unified chat-bar `Turbo` menu + Settings › Safety:** Clicking the shield button on the chat bar now controls both **Folder & Terminal** (`Turbo` / `Request Review` / `Read-Only`) and **Browser (Sites & Downloads)** (`Allow all sites`, `Allow all downloads`, and `Reset saved browser approvals`) in one place, backed by persisted, revocable per-site management in Settings › Safety (with Astra 6.3 High diff sweep fixes applied).

## v2.4.3

**Built-in AppData Self-Cleaning, Custom Offline Voice Models Folder & Voice Clipping / Speed Fixes**
- **AppData Self-Cleaning & Settings › Storage (`DAT-09`, `DAT-10`, `DAT-03`):**
  - Added single-flight, tray-aware storage hygiene (`server/storage_hygiene.mjs` + **Settings › Storage & Cleanup**, GPU-00 DOM-only) sharing one lock with Backup/Restore so cleanup never overlaps export, restore, shutdown, or active bees.
  - **Safe bounded backup rotation:** Hard deny-list first (never touches live `hivemind.db`, `-wal`/`-shm`, `last-good.bak`, `pre-v2-backup`, corrupt/repair evidence, staged restores, or `.hmdbackup` exports), 3 anchored grammars across two independent pools (DB & JSON state), keeping everything under 14 days plus at least **3 validated newest copies per pool**, plus a writer-side cap so backups never pile up again. First historical purge uses explicit **Preview → Clean**, with automatic weekly rotation after that.
  - **Fail-closed, self-healing attachment GC:** Gated on clean boot provenance and raw strict parsing of `compacted_archives.payload` + live threads/workers/JSON history, with a 7-day age floor, >50% orphan-ratio tripwire, 30-day recoverable quarantine (`hygiene-trash/attachments/`), automatic restore + auto-GC latch-off if a quarantined file is ever requested, backup reconciliation before export, and a confirmed **Empty quarantine now** button (automatic attachment GC defaults off in `v2.4.3`).
  - **Manual-only legacy `browser-profile/` retirement:** Exact-name match only (never touches `browser-profile-native/`), shown as an explicit confirmed row in Settings › Storage, plus safe cleanup of stale app-owned temp/update leftovers.
- **Machine-Local Custom Offline Voice Models Folder (`SET-06`):**
  - Added a per-machine voice models folder picker (`machine_local.json`, excluded from portable backups/restores) in Settings › Storage & Voice so large offline voice/dictation models can live on another drive instead of the system drive's `%APPDATA%` folder.
  - Validates paths strictly (rejecting UNC, drive roots, `%WINDIR%`, `dataDir`, install dir, and junctions), returns `409` while downloads/inference are active, stops Sherpa cleanly before switching, verifies runtime files independently of markers, offers **Move existing models (verified)** or **Switch only**, and blocks downloads with an actionable notice if the external drive is missing (never silently downloading gigabytes to C:).
- **Voice & Read Aloud Clipping and Responsiveness Fixes (`AUD-09`, `AUD-10`, `AUD-06`):**
  - Fixed Edge Online silently accepting truncated half-sentence audio when the socket closes before `Path:turn.end`; added ordered `Blob`/binary frame handling, 6 s idle / 12 s attempt timeouts, a single server-owned retry on a fresh socket (22 s total cap), and client-disconnect cancellation via `res.on("close")` gated by `!res.writableFinished`.
  - Fixed slow start & auto-read stalls by splitting a long first sentence (>100 chars) at a natural clause boundary (`35–100` chars), starting `outLevel.prepare()` in parallel with sentence 1 synthesis, caching no-gesture `prepare()` verdicts (eliminating the hidden 400 ms per-sentence stall on Auto-Read), and falling back per single failed sentence (only switching the rest of the reply after 2 consecutive failures).
  - Fixed silent routed `<audio>` mid-sentence drop-outs by awaiting any in-flight `suspend()` in `voice_level.js` and building the `AnalyserNode` before capturing the element (falling back cleanly to direct audible output if routing fails).
  - Fixed Windows Built-in `speechSynthesis` dropping sentence #1 on cancel races (`createWindowsSpeaker`), capped Windows chunks at `<= 160` chars, made `interrupted`/`canceled` generation-aware, and added a non-replaying progress watchdog.

## v2.4.2

**Real-Scale Speed, Data Preservation, Per-Bee Browser Isolation, Audio Recovery & v2 Module Hardening**
- **Complete Backups & Append-Only Compaction Archives (`DAT-01`, `DAT-03`, `DAT-05`):**
  - Removed the silent 25 MB attachment cliff in Backup/Restore (async gzip + streamed attachment bundling with explicit `skippedAttachments` reporting in API & UI) and added `rules.md`, `mcp_servers.json`, `adblock.json`, `cli_watcher_state.json`, `plugins.json`, and `plugins-v2/` plugin files to backups.
  - Moved compacted thread archives into an append-only SQLite `compacted_archives` table so compacting a thread 3+ times never drops its original transcript.
  - Wired per-CLI byte budgets into the Context meter so byte-capped runners warn accurately before trimming history, and raised the Rules budget to 32 KB (12 KB for workers) with project rules prioritized first.
- **Real-Scale Persistence & Sync Speed (`DAT-06`, `DAT-07`, `DAT-08`):**
  - Replaced full-database rewrites on every message and 150 ms bee-stream tick with O(1) incremental per-row SQLite writes (dropping `addMessage()` from ~152 ms to ~0.28 ms and streaming bee updates to ~0.11 ms on 5,000+ message databases), while keeping `flush()` atomic on shutdown.
  - Added compact `/api/state?compact=1` payloads (~23× smaller on large profiles, loading inactive threads and archived bee logs on demand) plus a monotonic sequence guard in `refreshState()` so slower responses never overwrite newer UI state.
  - Switched `browser_data.json` to compact debounced JSON, coalesced rapid page-load history saves, persisted downloads only on start and terminal state, and throttled Rust download progress events to 250 ms.
- **Per-Bee Browser Isolation, Thread Pinning, Start Work & Audio Recovery (`BRW-07`, `AUD-08`, `WRK-12`, `CTX-01`):**
  - Isolated parallel bees onto dedicated per-bee agent browser tabs (`agent-bee-<hash>`) and per-thread chat browser tabs (`agent-chat-<hash>`) with a per-tab async action lock, aligned 35 s server timeout (above the 25.9 s native step budget), and automatic background tab cleanup when a bee exits (preserving any tab you opened with Watch Agent or pinned).
  - Pinned the Capability Picker to the original thread ID before awaiting user choice so switching chats mid-pick can never send into the wrong thread.
  - Fixed Start Work armed during an unrelated busy turn so it no longer burns pass #1 or halts on the unrelated turn's exit, and reconciled denied permission cards so plans never stall in `"waiting"`.
  - Fixed Windows Volume Mixer anchor recovery on same-device disconnects (audio service restart, sample-rate change, exclusive-mode game release) with bounded backoff, and made `web/voice_level.js` schedule idle `AudioContext` suspend on `reset()`.
- **v2 Module Hardening (`V2M-01`–`V2M-07`, `RMT-03`):**
  - **Peer Sync:** Unified 2 MiB transfer ceiling, strict failure preservation (never wipes last known-good notes on truncated/corrupt payloads), serialized `start()`/`stop()` preventing leaked listeners, and cleanup of superseded peer IDs on re-pair.
  - **Plugins v2:** Transactional upgrades with automatic backup rollback on swap/registry error, upfront staging validation (<= 512 KiB classic script/HTML), and generation-guarded `plugin_sandbox.js` open/close preventing leaked `message` listeners.
  - **CLI Auto-Update:** Preserves last good capability flags when `--help` times out, holds per-CLI lock through verification & save, and separates `installExitOk` from `versionVerified`.
  - **Remote Companion:** Surfaces `onApprove`/`onDeny` callback failures instead of reporting success, prunes expired/excess approval tickets, and reuses verified auth + coalesced `lastSeenAt` saves on polls.
  - **Account Pool:** Keeps `null`/blank quota as unknown (`null`) instead of `0%`, unifies the 30-minute freshness window, blocks older machine snapshots from overwriting newer ones, and clears in-memory usage on account removal.
  - **Chat Import:** Unified deterministic candidate selection across listing and loading, single-line JSONL support, OpenCode sibling message/part mtime cache invalidation, bounded async/streaming reads for the 4 newer importers + 32 MiB aggregate image cap, and honest save-error reporting in `autoImportChats`.

## v2.4.1

**"Watch Agent" Pill, No Browser-Download Popups, Permanent Branded Dual Volume Mixer Sliders & Official `agy` Stream-JSON + Warm Queen Continuity**
- **"Watch Agent" pill above the chat bar (`BRW-05`):** Whenever an agent drives a background `agent-...` Browser tab, a compact **Watch Agent** button appears above the chat composer (never stealing focus automatically); clicking it opens/surfaces the Browser pane and switches straight to that live tab so you can watch in real time.
- **No browser-download nags (`BRW-06`):** Strips the `Edg/` token from the built-in Browser's User-Agent string (producing standard clean Chromium UA for all tabs and popups) and adds a targeted CSS backstop hiding Google's *"Choose Chrome"* promo callout.
- **Fixed Windows Volume Mixer Edge icon & permanent dual sliders (`AUD-07`):** Writes a real `<dataDir>\hivemind-mixer.ico` file for `SetIconPath`, registers an event-driven `IAudioSessionEvents` watch on branded sessions to immediately re-brand if `msedgewebview2` overwrites icon/name after creation, and holds two zero-CPU silent WASAPI anchor sessions so both **Hivemind Desktop** and **HmD - Browser** sliders remain visible in Volume Mixer permanently (even when no audio is playing) and automatically rejoin on default audio device changes.
- **Proper `agy.exe` transport & warm Queen session continuity (`WRK-17`):** Switched `agy.exe` from `--input-format text` (which had a ~64 KB stdin cutoff) to official `--input-format stream-json` (raising the cap from 48 KB to 256 KB), added `agy` to `CLI_SESSION_RUNNERS` so Fast Coordinator saves and resumes its own `--conversation` sessions, kept threads with a warm resumed Deep Queen session continuous instead of cold-switching mid-chat, and made `buildQueenContext()` trim static index/skill boilerplate before ever dropping recent chat turns.

## v2.4.0

**Full Real v2 Wiring, Real Audio AI Head Lip-Sync, Minimal Usage Zoom, 7-CLI Chat Import & Updated Welcome Tour**
- **Saved Workflows & Schedules (`WRK-14`):** Full Create / Edit / Run Now / Schedule / Delete UI in Options wired to `POST /api/v2/workflows/:id/run` (`workflow_runs.json`) and directly into the existing `scheduler.mjs` engine (zero duplicate daemon; scheduled workflows appear with a Workflow badge in the Scheduled panel).
- **Worktree Preview UI & `/batch` Preview Card (`WRK-15`, `WRK-16`):** Added live Preview / Stop / Open buttons per worktree in the Diffs panel (allowlisted dev/start/preview/serve scripts) and `/batch` slash autocomplete with an interactive Batch Preview confirmation card before dispatch.
- **Remote Companion full wiring + opt-in Web Push (`RMT-01`, `RMT-02`):** Replaced stubbed diffs with real git-stat diff summaries, wired desktop permission cards to SHA-256-bound single-use approval tickets synced across desktop and paired phones (`onApprove`, `onDeny`, `onAnswer`, `onStop`), fixed card copy to match the security spec, and added opt-in Web Push configuration with local P-256 VAPID keys while keeping plain LAN mode 100% offline polling.
- **CLI Auto-Update (`BG-05`):** Persisted opt-in toggle (default off), gated `updateCli()` executor via `execHiddenAsync` (`npm install -g <pkg>@latest` only when not pinned and no bee is active on that CLI), 6-hour unref'd check timer, capability diff re-probe, and Check Now / Update Now / Pin / Unpin UI.
- **Multi-Account / Multi-Machine Pooling, Opt-In Peer Collaboration & Local Plugins v2 (`RMT-03`):** Wired `accountPool.envForAccount()` into runners, `combineMachineQuotas()` into state/UI with snapshot export/import + Add/Remove Account UI; wired real opt-in Peer Sync listener (off by default, 127.0.0.1 or explicit LAN, single-use rate-limited 5-min invite codes, SHA-256 token auth, 3 allowlisted routes capped at 64 KB) + Invite/Join/Share/Revoke UI; moved Local Plugins v2 cleanly to `<dataDir>/plugins-v2` (zero collision with Extensions) with active sandboxed iframe host (`web/plugin_sandbox.js`) and Install/Enable/Disable/Uninstall UI; and wired real discovery/stdin runner adapters for **Cursor CLI** and **Grok Build** (`SET-05`, `WRK-01`).
- **AI Head real audio lip-sync & states (`AUD-06`), Minimal Usage zoom, 7-CLI Chat Import & Polish:** Replaced the hardcoded `0.78` lip-sync loop with real live audio output tapping (`web/voice_level.js` `AnalyserNode` for GPT Voice, OpenAI, Edge, Kokoro, Piper + word-boundary timing pulses for Windows built-in voice), wired reachable `waiting` and `reading` / tool-call glow states, added wheel zoom + drag-pan + reset to Minimal Usage tracks, surfaced real desktop video-picker errors cleanly, split Voice, Safety, and Profile Settings into nested sub-pages, added read-only Chat Import for **Qwen Code**, **GitHub Copilot CLI**, **Aider**, and **OpenCode** (covering all 7 CLIs), and updated the Welcome Tour to 12 accurate steps.

## v2.3.0

**One Unified Signed-In Browser, Interactive Agent Browsing, Video-Safe Popovers, Real Ad Blocker & Universal Fill-Pane Theater**
- **One unified Google-signed-in Browser (`BRW-02`, `BRW-03`):** Deleted the separate hidden unlogged-in headless Chrome engine and *"Show pages as a live picture instead"* fallback. AI agent browsing now opens directly inside your real persistent WebView2 Hivemind Browser profile via native CDP `browser_native_snapshot` (returning page text, links, interactive refs, and best-effort screenshots) with zero hidden fallback.
- **Interactive Agent Browser actions (`BRW-04`):** Added native CDP `browser_native_agent_action` (`click`, `type`, `press_key`, `scroll`, `wait`, `navigate`, `snapshot`) plus a zero-dep CLI bridge (`server/agent_browser_cli.mjs`) secured by short-lived per-bee `HIVEMIND_BROWSER_TOKEN` credentials (never exposing `HIVEMIND_ACCESS_TOKEN`), with per-origin approval gates and mandatory approval before downloads, password fields, or purchases.
- **Popovers stop freezing playing Browser videos (`MNU-02`, `MNU-07`):** Moved `.br-find`, `.br-drawer`, `.br-omnibox`, `.upd-card`, `.ts-card`, and `.lens-pill` in-flow (zero browsing-history leak into web pages), height-clamped `.composer-menu` and `.slash-pop` cleanly inside Chat, mirrored flat dropdown menus (`.menu`, `.br-pop`, `.br-more-pop`, `[role='listbox']`) via the existing Shadow DOM overlay mirror, and deleted `dodgeTopMenuFromBrowser` and dead `clampAvoidRect`.
- **Real Ad & Tracker Blocker (`GPU-07`, `GPU-12`):** Wired real domain-level blocking on Windows WebView2 via capped scoped `WebResourceRequested` filters (never global `*`), CDP `Network.setBlockedURLs` overflow for large user filter lists (up to 5,000 rules), safe cosmetic element-hiding CSS rules (blocking overly broad selectors like `##body`/`##*`), macOS/Linux WebKit content rule exporters, live blocked counter, and one-click per-site allowlist in the Browser More menu.
- **Universal Fill-Pane Theater & smooth Lens Zoom:** Added one-click in-page **Fill-Pane Video** (`browser_native_toggle_theater` / `fill_pane_init.js`) for dominant `<video>` players on any site beyond YouTube, and made Left Alt+Wheel lens zoom over the Browser drive native optical `Emulation.setPageScaleFactor` without freezing playing videos.

## v2.2.2

**Whole-Plan Start Work, Strict Model Controls Routing Order, New Chat Isolation, Real Model Sync Head & Cleanup**
- **Whole-plan Start Work (`WRK-12`):** Unified the Start button and Start Work timer onto one server-side persisted plan-run controller that advances wave → next wave across `planned.md` automatically, while stopping cleanly on errors, pending approval/question/permission cards, Wind Down/End Now, 2 consecutive zero-progress passes, or 3 passes on one wave (and loading safely as `paused_on_restart` on app reboot).
- **Strict Model Controls routing order (`WRK-13`):** Removed weekly pace-line demotion and cheap-task price-tier overrides in `server/router.mjs` so eligible non-`SAVE` seats are picked strictly in your Model Controls list order (keeping concurrency-full spill when Claude's parallel slots are full).
- **Full New Chat isolation (`CTX-02`):** Fresh New Chats no longer inherit the previous project's `notes.md` handoff bar, Terminal working directory (server `/api/terminal/start` now opens your home folder instead of falling back to `activeProjectId`), permissions, direct model, or file links.
- **Chat links, per-file-type click settings & UI polish (`MNU-08`, `MNU-09`):** Added **Settings › Window › Chat Links** with per-file-type click defaults (plus Side Panel media playback via `/api/file/media`), unified the Chat Background right-click menu, removed remaining Bees/overflow scrollbars, and removed the visible dotted drag grips while keeping empty-space drag working across every strip.
- **Real "Model Sync" AI Head color & unified provider metadata (`SET-05`):** Wired the `"Model Sync"` AI Head preset to dynamically tint to the active model/bee's live color from one canonical server provider table.
- **Privacy hygiene, Qwen sign-in & live v2 wiring (`DAT-04`, `SET-04`):** Replaced the leftover `09:58` Stop Work default with neutral `17:00` (with migration and automated guard `DAT-04`), kept `X` closing to system tray by default (`SET-04`), detected Qwen `"No auth type is selected"` sign-in failures, wired `/api/v2/claims` & `/api/v2/notes` to live orchestrator data, fixed the updater toast page name (`Profile & Updates`), removed the `560 px` chat-rest cutoff, indexed nested Options pages in Quick Search, and removed dead duplicate tab-group/internal leftovers without removing any user-facing features.

## v2.2.1

**Reliability, Data Safety, Browser Privacy & True 1-to-1 OpenAI Read Aloud**
- **Data safety & clean shutdown (`DAT-01`, `DAT-02`, `DAT-03`):** Compaction now archives the full pre-compaction transcript safely (accessible via `GET /api/threads/:id/compacted-archive`, capped at 2 snapshots) instead of deleting it; quitting the app on Windows now sends a bounded authenticated flush (`POST /api/shutdown`) before stopping the backend; and encrypted backups now include `browser_data.json`, `scheduled_tasks.json`, `workflows.json`, `workflow_runs.json`, and managed `attachments/` (while remaining 100% compatible with older v1 backups).
- **Worktree & parallel write safety (`WRK-10`, `WRK-11`):** Worker teardown and retry resets never auto-delete non-empty or uninspectable worktrees unless explicitly discarded, failed worktree creation no longer silently falls back to editing the main repo directly, and writable Direct runs serialize per project.
- **Browser Import, Password Vault & Private Tab hardening (`BRW-01`, `BRW-02`):** Fixed all 9 broken double-wrapped `api("/api/browser-data/...", { method: "POST", body: ... })` calls across Browser Import, Password Vault, and Google Profile Badge persistence; password autofill now re-verifies active tab ID and origin after async unlock; and private tabs now fail closed instead of falling back to shared persistent navigation.
- **True 1-to-1 OpenAI TTS + dedicated Read Aloud Voice setting:** When GPT Voice / OpenAI TTS is chosen and an OpenAI API key is saved, Read Aloud now calls OpenAI's real TTS API (`POST /v1/audio/speech`, `gpt-4o-mini-tts`) instead of quietly falling back to Edge Online (falling back to Edge only when no OpenAI key is saved), and **Settings › Voice & Dictation** now has its own **Read Aloud Voice** dropdown. Muted videos/tabs also never pause audible tabs.
- **Stability, isolation & onboarding fixes (`CTX-01`, `CTX-02`, `AUD-05`):** Deleting a busy thread now returns `409`; JSON `null`/primitive CLI stream lines no longer crash the parser; partial checkpoint undos stay retryable; `notes.md` handoff only marks done after send succeeds; typed `END NOW` asks inline confirmation when workers are active; `planned.md` drafts and diff comments stay scoped per project; thread-switch protection guards async attachment waits; manual `SAVE`/quota overrides display a clear toast warning; late mic permission resolves release tracks cleanly; and re-running onboarding preserves existing `SAVE` priorities and lets new installs pick a default permission mode.
- **10 new automated design-rule guards (49/49 total across 8 mechanisms):** Enforced in `docs/DESIGN_RULES.md` and `tests/guards/` (`audio`, `workers`, `data_safety`, `browser_privacy`).

## v2.2.0

**Read Aloud, One-Audio-Source Auto-Pause & Real Collapsible "Worked for Xs ›" Turn Drawers**
- **Read Aloud on every reply:** Added a dedicated Read Aloud speaker button on every Queen, Direct, and imported reply (plus right-click **Read aloud** / **Stop reading aloud**) that speaks cleanly using your chosen Voice Engine without opening the mic bar, strips markdown/code syntax into natural speech, animates the AI Head while speaking, and includes an optional **Auto-read replies aloud** toggle in **Settings › Voice & Dictation**.
- **One-audio-source auto-pause (with Settings toggle):** Playing audio in a new Browser tab automatically pauses any other playing Browser tab and auto-resumes the previous tab when the new one pauses, ends, mutes, navigates away, or closes (LIFO stack). Read Aloud and Voice replies also auto-pause playing Browser tabs and resume them once speech ends. Never touches media you paused manually; toggleable in **Settings › Voice & Dictation**.
- **Real collapsible "Worked for Xs ›" turn drawers:** Wired real thinking/reasoning blocks (Claude Code, Codex, Antigravity), real tool calls, real error events, real dispatched/reviewed bee steps, and real per-worker durations (`durationMs` + `steps`) into native Queen, Direct, and Worker replies so every turn shows its real expandable `Worked for Xs ›` activity drawer with zero fabrication.

## v2.1.7

**Living Design Rules & Automated Guard Gates, Context Meter / Auto-Compact Fix, Live Bee Stall Visibility & Dictation Fix**
- **Living design rules & automated guard suite (`docs/DESIGN_RULES.md`, `scripts/run_guards.mjs`):** Consolidated permanent architecture, GPU/DWM, UI, audio, updater, worker, and gate invariants into a single living document backed by fast automated cross-language guards (< 0.5 s). Wired into local checks (`scripts/check.mjs`), npm test/build hooks, Tauri's `beforeBuildCommand`, GitHub CI, and `scripts/publish_release.mjs`, plus per-task rule injection and fix-guard checks for workers.
- **Fixed false 100%+ Context spikes & premature Auto-Compaction:** Throwaway Hive worker runs no longer contaminate the chat's own Context meter (while Direct-model replies stay accurately measured), multi-step Codex cumulative tool sums no longer masquerade as a single-call window (preserved cleanly through SQLite storage and retry aggregation), and pre-compaction turns are ignored after compaction so the meter never stays stuck over limit.
- **Live bee activity & stall visibility:** Workers now track elapsed time, last output timestamp, and a privacy-safe live activity summary in both the Bees panel and Queen Bee's live context, flagging any bee with no output for 2+ minutes as stalled so Queen Bee and the UI can spot hung tasks immediately.
- **Dictation send-clear & thread-switch fix:** Pressing Send while dictating now stops voice capture first so late recognition text can never refill the cleared chat box (and aborts cleanly if you switch threads while dictation is finishing).
- **Thread-switch diffs visibility & Settings centering:** Fixed a `ReferenceError` on thread switch that could stall unread badge clearing, and kept the Settings dialog cleanly centered.

## v2.1.6

**Windows 10 Volume Mixer Branding & Separate App / Browser Sliders**
- **Hivemind icon in the Volume Mixer:** Hivemind Desktop's audio sessions now show the Hivemind icon instead of the generic Edge / `msedgewebview2` icon in the Windows 10 Volume Mixer (and EarTrumpet).
- **Separate Hivemind Desktop and HmD - Browser sliders:** App audio (main UI, popouts, voice replies) now sits on its own **Hivemind Desktop** slider, and audio from built-in Browser tabs sits on its own **HmD - Browser** slider, so you can set each volume on its own. Each Browser tab reports its WebView2 browser process, and every audio session is classified by the WebView2 environment that owns it. Fixed grouping IDs keep re-created audio processes on the same slider.

## v2.1.5

**Standalone / New Chat Project Isolation & Project Right-Click New Chat**
- **Blank out Plan, Git/Diffs & Files on standalone chats:** Clicking **+ New chat** (or any standalone / unassigned chat with no project folder) now shows **No project** in the top-left pill and cleanly clears the top-bar Plan and Git/Diffs badges, Plan view, Diffs view, and Project Files tab instead of displaying the previously viewed project's data.
- **Right-click project folder → New chat in project:** Added **New chat in project** directly to the project folder right-click menu in Projects & Threads so starting a chat inside a project is one right-click away while **+ New chat** always starts a clean standalone chat.

## v2.1.4

**Automatic Full-Context Upgrade for Existing Chats & Dynamic Update Pause-and-Resume**
- **Automatic legacy-chat context migration:** On first launch (for both SQLite `hivemind.db` and legacy `state.json`, as well as any older restored backup), Hivemind Desktop now automatically backs up your database and resets stale pre-full-context CLI session pointers (`cliSessions`, `queenCtxHash`, and non-archive `resumeSessionId`) on existing chats without losing a single message, pin, checkpoint, or untouched imported archive. Every upgraded chat now packs its full thread history into the full Context budget on its next reply instead of staying stuck resuming an old truncated 12-message session.
- **Hardened imported-thread session fallback:** Imported threads that already have Hivemind replies no longer fall back to their old pre-Hivemind native `resumeSessionId` when CLI sessions are cleared.
- **Dynamic Update pause-and-auto-resume:** Clicking **Update** while bees are actively working now pauses new steps and shows an in-app waiting card (*"Active bees still working — will update once the next step completes"*) with a live worker count, **Restart now** (stops active bees, saves protocol/tasks/queued follow-ups, installs immediately, and auto-resumes on reopen), and **Cancel** (resumes held work cleanly). With 0 working bees, updates still install immediately.

## v2.1.3

**3D AI Head Flicker-Free Sidebar & Window Resizing**
- **Eliminated 3D head flicker during resize:** Updated the WebGL2 honeycomb head renderer (`web/honeycomb_head.js`) to redraw synchronously in the exact same turn right after resizing `canvas.width` / `canvas.height` (and skip no-op resizes), so dragging sidebar dividers or resizing the Hivemind Desktop window never flashes blank frames between layout and paint.

## v2.1.2

**3D AI Head Volumetric God Rays & Real Optical Bloom**
- **Volumetric god rays (crepuscular light shafts):** Upgraded the 3D AI Head to a 4-pass WebGL2 volumetric lighting pipeline with a dedicated internal emission buffer and 56-sample jittered radial ray-marching, so light genuinely pours from inside her head through the honeycomb cracks, eyes, mouth, and scattered perimeter as dramatic light beams fanning out into the chat backdrop.
- **Wide optical bloom & filmic color rolloff:** Added a separable 13-tap Gaussian optical bloom pass with soft filmic highlight rolloff and premultiplied-alpha edge blending so gold stays molten gold and cyan stays luminous ice-cyan with zero flat washout and zero hard canvas edge.

## v2.1.1

**Reliable Worker Exit/Stall Recovery, 3D AI Head Fluid Water-Wave Motion, Flat Cloth-Veil Back Drape & Subtle Eyelid Blinking**
- **Fixed false worker stalls on leftover background handles:** Workers now finish cleanly ~1.5 s after the CLI process exits (or ~4 s after emitting their final structured `result` event), instead of waiting up to 360 s on an inherited stdout/stderr pipe held open by a background child and falsely marking finished work as `"stalled"`.
- **Separate failure classification (`quota` vs `stall` vs `spawn_error` vs `error`):** The orchestrator no longer lumps stalls into the same bucket as rate-limit/quota errors — it knows whether a bee actually hit a usage limit or stalled.
- **Retry once on the same provider before switching models:** When a worker stalls or hits a spawn error on your #1 provider (e.g. Claude Opus), Hivemind Desktop now retries once on that same provider first (if still eligible and non-`SAVE`, with a brief progress nudge) instead of immediately discarding your #1 model and jumping to #2. Real quota/429 errors still fail over straight to #2 without ever touching `SAVE` models.
- **Continuous fluid water-waves:** Replaced the barely-visible slow shimmer on the 3D honeycomb head with layered multi-directional travelling waves that continuously ripple across the face and floating back pieces, gently tilting individual facets so light shimmers smoothly like water.
- **Thin cloth-veil back drape (zero plane tilt):** Rigid head-turn rotation now applies strictly to the front half of her head. The scattered back veil stays completely flat and calm in 3D space (zero yaw/pitch plane tilting), while pieces right beside her cheek and jaw feel a smooth time-delayed elastic tug and soft fabric creases that fade to zero toward the outer edges.
- **Subtle eyelid blinking & winking:** Replaced heavy eye-socket collapse on blink/wink with a whisper-soft eyelid nudge (28% / 34%) paired with a clean top-down glowing eyelid curtain across each eye slit.

## v2.1.0

**Solid 3D Honeycomb AI Head Volume, Steady Face-On 3D View, Real 2D Breathing & Expression Animations, 1:1 2D/3D Size Match & Properly Categorized Settings**
- **Solid 3D AI Head Volume (no hollow shell):** Watertight 3D interior lattice fill now packs the entire head interior with over 268,000 matching interlocking honeycomb polyhedra behind the sculpted outer surface, with internal core glow shading so breathing cracks and Frosted/Clear Glass reveal a true solid 3D matrix all the way through.
- **Removed unwanted mouse-cursor rotation in 3D:** The 3D head now stays rock-steady straight face-on and never turns to chase the mouse cursor across chat (keeping only her gentle idle glances and smooth lip-sync).
- **Fixed 2D AI Head animations & breathing:** Fixed a state-sync bug that overwrote active 2D expression frames (`blink`, `wink`, `smile`, `lipbite`, `look_left`, `look_right`, and lip-sync frames) back to a static image on every state poll, added real slow deep breathing in idle/thinking/working states controlled by the Breathing checkbox (with steady brightness during speech for zero flicker), and wired the Glow intensity slider to 2D mode.
- **Matched 2D & 3D AI Head size 1:1 in Chat:** Removed the tiny `490px` cap and tight crop mask on the 2D head and matched its responsive container sizing directly to the 3D camera framing across all chat pane widths and heights.
- **Properly reorganized all Settings categories:** Removed the junk-drawer dump from **General → Backup & Sync** and moved every feature into its real Options home — **Appearance → AI Head** (with unused controls cleanly hidden for Off/2D modes), **General → Browser & Ad Blocker**, **General → Backup, Sync & Peers**, **General → Remote Companion**, **General → Profile & Updates**, **General → Window & Startup → Chat Import Folders**, **AI Models & Routing → CLI Paths & Accounts**, **AI Models & Routing → Saved Workflows**, and **AI Models & Routing → Extensions & Plugins** — with plain-English descriptions throughout.

## v2.0.0

**SQLite Local Database, Interactive 2D/3D Animated Honeycomb AI Head, Encrypted Backup & Sync, Everyday UX Upgrades, Multi-Agent Workflows, Local Plugins, Remote Companion & Cross-Platform Foundation**
- **Local SQLite Database (default storage):** Replaces the single `state.json` file with a local WAL + FTS5 SQLite database (`hivemind.db`) with automatic verified one-time migration (saving `state.json.pre-v2-backup.bak`), instant full-text search, worker-thread online backups, and safe downgrade protection.
- **Interactive Animated AI Head (2D & Full 3D WebGL2):** Optional chat-backdrop AI head formed from 74,000 ultra-fine cantitruncated cubic honeycomb shapes emerging from a borderless scattered halo — available in both **Lightweight 2D** and **Full 3D (Interactive WebGL2)** modes, with smooth live lip-sync (voice mode + incoming replies), natural idle expressions (blinking, winking, smiling, lip-biting, looking around), glowing eye & inner-mouth cracks, slow deep breathing waves, 4 independent color pickers, and 5 live 3D **Shape Material** finishes (**Brushed Metal**, **Glossy**, **Matte**, **Frosted Glass**, **Clear Glass**).
- **Encrypted Backup & Folder Sync:** One-click password-encrypted `.hmdbackup` export, inspect, and staged restart-safe restore for chats, settings, learned spelling words, bookmarks, and password vault, plus immutable folder sync.
- **Everyday UX Upgrades:** Fixed Markdown tables, collapsible long code/text blocks & preview cards, Built-in Browser tab groups & scoped ad/tracker blocking, inline diff comments, collapsible Live Usage Ledger, saved multi-step workflows, and safe auto-port worktree previews.
- **Multi-Agent, CLIs & Local Plugins:** Optional read-only worker handoff notes & unified file claims, `/batch <instruction> :: a, b, c` fan-out planner, Kanban board view with branch-confirmed worktree merges, opt-in CLI/model update watcher, pooled multi-account usage readouts, experimental extra CLI adapters, and commit-pinned sandboxed local plugins.
- **Remote Companion, Peer Sync & Cross-Platform Foundation:** Opt-in local/LAN Remote Companion web UI (OFF by default, 6-digit pairing PIN, approve-only command tickets, zero access to `/api/*` or raw shell), project-scoped peer board sync, and macOS/Linux build & shell portability foundation.

## v1.3.12

**Options Nested Tree (Layout A1), Tab-Free Right Sidebar Modules (Concept 2), Chat Worker Controls, Capability-First Routing & Browser Upgrades**
- **Redesigned (Options — Layout A1):** Settings now open in a clean, minimalist nested Category → Subcategory tree rail with live search, breadcrumbs, and Linear-style flat rows so only one focused group is visible at a time (e.g. **Backgrounds › Global / Left Side Panel / Right Side Panel / Main Chat**), with zero lost controls.
- **Redesigned (Right Sidebar — Concept 2):** Right-sidebar panels (**Live Usage**, **Protocol & Wave**, **Model Controls**, **Bees**, **System Metrics**) are now self-contained, tab-free docked modules with their titles inside contained top header strips and dead-space drag — never hiding behind tiny Unreal-style tabs, auto-migrating any previously tabbed right-sidebar panels while leaving the Left Sidebar completely untouched.
- **Added (Chat Worker Controls):** Chat (Queen Bee / Fast Coordinator) now sees live active/queued bees and undo checkpoints and can stop a specific running or queued bee, steer a running bee mid-flight, cancel queued follow-up messages, swap a bee's model, or trigger instant Checkpoint Undo via `WORKER_ACTIONS`.
- **Improved (Broad Capability-First Routing):** Specialized worker tasks (`image_gen`, `media_analysis`, `pdf_analysis`, `data_viz`, `web_research`) route strictly to capable seats respecting `BURN / NORMAL` pace lines and `SAVE` locks — UI mockups and wireframes route to image generation instead of hand-coding HTML on Opus.
- **Added (Built-in Browser & Quick Launch):** Rebuilt Browser Home Page (clock, search/URL bar, Speed Dial, Local Dev strip, Recent Sites), live YouTube playback time & page scroll memory across restarts, and **Open in File Explorer** on Quick Launch right-click menus.
- **Fixed:** Restored mouse-cursor sidebar hover on **Chat** while keeping thin edge-strip reveal on non-Chat tabs (Sketchpad, Arcade, Browser, Plan, Diffs, Schedule, Board & Graph); extended chat reading backdrop down over live worker rows and *"Queen is thinking"*; added high-opacity shaded backing behind queued follow-up pills; and removed character limits on the chat input bar and question-card custom answers.

## v1.3.11

**Sketchpad Cursor Alignment Fix**
- **Fixed:** Sketchpad strokes, shapes and comment pins now land exactly under the cursor in both the docked Sketchpad panel and the pop-up Sketchpad window, even when the canvas is letterboxed (for example after collapsing sidebars), zoomed with the UI scale, or resized. Every tool now uses one shared pointer-to-canvas mapping that accounts for the canvas border, padding and fit.

## v1.3.10

**Background Panning, Chat Shading Fix, Faster Dispatch, Live Bee Status & Automatic Skill Guards**
- **Added:** Smooth background panning & zoom animation options in Settings (10 animation styles + pan speed slider), with slow **Pan & Zoom** enabled by default for Left and Right Sidebar zone backgrounds and zero GPU/compositor churn.
- **Added:** Live single-line **"currently doing…"** status on active Bees cards in the Right Sidebar (e.g. *Reading `bg_slideshow.js`*, *Editing `styles.css`*, *Running tests*) with basename-only privacy and zero layout jump.
- **Improved:** Fast Coordinator now skips pre-reading code files on straightforward coding/UI requests so files are only read once by the worker bee; and whenever you flag a mistake, regression, side effect, or quick workaround, Hivemind Desktop automatically escalates to Deep Queen and enforces **Proper-Fix & Guard Mode** (root-cause fix + sibling checks + permanent automated regression/guard test).
- **Fixed:** Chat reading backdrop shading now waits for real text messages (ignoring thinking/bee/status rows) and ends cleanly at the last line of real text instead of stretching below it.

## v1.3.9

**Faster Workers & Coordinator, Zone Backgrounds & Inline Question Answers**
- **Improved:** Dramatically faster routine coding, UI tweaks, and releases: routine build/push/ship confirmations now stay on Fast Coordinator instead of waiting 2+ minutes on Deep Queen; small/medium changes (1–8 files) dispatch one coding worker directly without an extra scout round-trip; and coding/release workers now batch parallel reads/edits, run targeted tests only, skip unrequested headless-browser screenshot scripts, never sleep-poll their own commands, and never re-run already-passed suites during ship/push.
- **Changed:** Backgrounds now apply to whole zones — Global, Left Sidebar, Right Sidebar and Main Chat (per-project and per-chat overrides stay on Main Chat) — instead of single panels. An existing per-panel background (for example Bees) moves up to its whole sidebar automatically, and auto-hidden sidebars keep their background when they slide out.
- **Fixed:** Answering a question card no longer shows your answer twice — only the compact inline answer pill with **Change answer** appears, in main chat and split chat panes.

## v1.3.8

**Gemini 4 Neon & Attached Screenshots**
- **Fixed:** Gemini 4 Neon / Antigravity CLI runs (including Fast Coordinator) no longer fail with `tool permission denied: ReadFile` when you attach screenshots or images to a message — Hivemind Desktop now passes the read-only `attachments` subfolder via `--add-dir` automatically whenever a message or thread includes attachments (while keeping the rest of app data private).

## v1.3.7

**Quick Launch Auto-Hide**
- **Fixed:** Auto-hidden Quick Launch bar now pushes the chatbox (and workspace) up cleanly when revealed instead of sliding over the top of the chatbox.

## v1.3.6

**Settings Navigation**
- **Fixed:** Clicking **About** (or any lower section) in the Settings sidebar now lands directly on that section on the first click instead of stopping mid-way when lazy sections expand above it, and keeps the clicked section highlighted.

## v1.3.5

**Auto-Hide Sidebar Sizing & Live Update Push**
- **Fixed:** Auto-hidden sidebars now preserve their exact size when auto-hide is enabled, never get clobbered to an 8px/1px sliver when other dividers are dragged, and restore straight back to their exact pre-auto-hide width when you disable auto-hide.
- **New:** Automatic update checks now run every 5 minutes using zero-quota conditional GitHub ETag requests (`304 Not Modified`), check when returning to the window, and push live `update_status` events to all open windows so the top-bar **Update** button pops up automatically with zero manual checking.

## v1.3.4

**Built-in Browser Ctrl+Middle-Click & Top-Bar Tab Switching**
- **Fixed:** `Ctrl+Middle-click` now docks/closes the Built-in Browser pane directly over any live webpage (YouTube, GitHub, etc.) without having to close the page back to the homepage first, while keeping plain Middle-click working normally on links and tabs.
- **Fixed:** After closing/docking a split Browser (or any other top-bar stage panel), clicking its top-bar button now returns it cleanly to the main center stage instead of re-opening the old split — only dragging the top-bar button down docks it into a split pane.

## v1.3.3

**Automatic Updates Out of the Box**
- **Fixed:** Automatic update checks are now ON by default and point directly to the official Hivemind Desktop release repository out of the box (fixing `"Check failed: no published release yet"`).
- **Changed:** Replaced the opt-in toggle and manual GitHub repository text box in Settings → Profile, Data & Sync with a single **"Disable automatic updates"** opt-out switch, plus a **"Check now"** button that works on demand even when automatic checks are disabled.

## v1.3.2

**Live Usage Bar Accuracy & Pace Markers**
- **Fixed:** Claude & Fable rate-limit timestamps now normalize mixed Unix seconds and milliseconds cleanly, unexpired weekly/5h windows always beat expired files from previous weeks, and active windows enforce monotonic high-water memory so bars never drop backward or report more remaining quota than you actually have.
- **New:** Live read-only Codex / ChatGPT Plus usage check (zero token burn via `~/.codex/auth.json` and the same read-only endpoint the Codex app uses), replacing stale local session/override files immediately on new reset cycles.
- **Fixed:** Unstarted `0%` usage windows without an active reset countdown (such as Google Claude before your first prompt of the cycle) now park their pace marker cleanly at `0%` until the window activates.

## v1.3.1

**Built-in Browser, Live Video & Floating Menus**
- **Fixed:** Hardware-accelerated Windows 10 GPU compositing stability across frameless windows and embedded WebView2 surfaces (eliminating screen-band artifacts and black screens while keeping full hardware acceleration on by default, plus an optional toggle in Settings).
- **New:** Pixel-aligned dual-surface right-click menus and Browser `•••` dropdown always open right at your mouse cursor, cross seamlessly over a live Built-in Browser (including across the browser scrollbar edge with zero page shift) with zero video freeze, zero extra OS windows, and single-use cryptographic nonces.
- **Fixed:** Auto-hide side/bottom bars and divider drags now resize cleanly in-flow with zero video freeze while the Built-in Browser is visible.
- **Fixed:** Startup splash screen mute button is now clickable while keeping the rest of the full-monitor splash click-through, immediately fading out the hive buzzing and saving mute state across launches.
- **New:** Classic 2-row stacked drag-docking for the Browser bar (Tabs on Row 1, Address + controls on Row 2 below), fixed `36px` horizontal bar row height, muted inner Browser bar dividers until hover, drag-Tabs-to-Left/Right/Bottom sidebar from empty bar space, and double-click Browser dividers to dock shut into edge arrow tabs.
- **New:** Custom color picker for Browser Tab Groups and support for pinned tabs inside Tab Groups.
- **Fixed:** App-wide camera-lens zoom (`Ctrl+Shift+Scroll`) now anchors directly to the cursor location without jumping, and the zoom notify pill renders as a sleek compact pill instead of stretching vertically.

**Layouts & Chat Reading Backdrop**
- **Fixed:** Per-aspect-ratio layouts (16:9, 21:9, 32:9, 9:16, Narrow) now mirror your own base layout instead of switching to unsolicited built-in presets, and automatically fork and remember your own edits independently for each aspect ratio (migrating legacy unedited presets automatically).
- **Changed:** Chat Reading Backdrop replaces `Extra width` with a `0–100% Width` slider (`0%` = chat text width, `100%` = full pane width) and centers `Edge softness` evenly on the text edge so raising softness never widens the backdrop.
- **Fixed:** Redundant stage tab headers stay hidden on solo panes, and tooltips sit cleanly above/below hovered controls instead of covering them.

## v1.3.0

**Security & Verification**
- **New:** Ed25519 signature verification and mandatory SHA-256 verification for one-click updates, plus strict `script-src 'self'` CSP, auth + `Origin`/`Sec-Fetch-Site` enforcement on local API routes, hardened file-read containment (`realpathSync` + sensitive-folder blocking), and shell/command-injection guards across git, voice, and updater flows.

**Hive Orchestration & Reliability**
- **New:** atomic state persistence with crash recovery, stricter Queen/worker dispatch & retry guarantees, clean cancellation/hang recovery, bounded event/history retention, and end-to-end hive reliability safeguards.

**Built-in Browser: full Chrome parity, stability & security**
- **New:** **Universal Webpage Top-Bar & Sidebar Drag-to-Dock (Edge-Dock Style)** — drag the subtle gold grip line along any webpage's top bar, left sidebar, or right sidebar toward the edge (past 50% or double-click) to smoothly dock it shut and reclaim full edge-to-edge screen space (including YouTube masthead, mini-guide/persistent guide, and watch-page recommendations, automatically growing Theater Mode taller). A sleek centered edge pull-tab clicks or drags back open, persists per website, stays hidden in fullscreen/print inside a closed Shadow DOM, and can be toggled or restored in one click from `•••` or Browser Settings.
- **Fixed:** Browser bar and top-bar tooltips now render as crisp 1-line slimline pills cleanly clear of both the toolbar buttons and the live WebView2 stage (zero stale-position frame and zero whole-window flicker), `.br-stage`/`.br-canvas` use dark theme background (`var(--bg, #0d0f13)`) instead of flashing white/transparent, and WebView2 still-image handoff waits a real painted frame before clearing.
- **Fixed:** Auto-hidden HMD Top Bar and Browser Bar now reserve a slim `6px` in-flow rail with a visible center gold handle clear of Windows 11's `HTTOP` resize edge and WebView2 bounds (plus tolerant top-edge hold + instant click & right-click), so HMD's top bar always opens reliably on the Browser tab.
- **New:** **Unified Single-Row 50/50 Dockable Browser Bar** — Tabs (left 50%) and Address/Controls (right 50%) share one sleek `36px` row split by a draggable gold divider (`18%`–`82%`, double-click resets 50/50) with a draggable edge-to-stage border splitter that resizes or collapses past its minimum floor.
- **New:** **4-Edge Dockable Tabs & Address Strips** — drag either strip's dotted handle (or pick Top / Left / Right / Bottom in `•••` or right-click) to dock Tabs and Address independently to any edge, including vertical tab lists and compact vertical address rails with zero horizontal scrollbars.
- **New:** **Clean Toolbar + `•••` Overflow Menu** — always-shown controls trimmed to Back/Forward/Reload, Address box (Enter submits), Zoom (`− 100% +`), Annotate, `•••` (with a live badge dot for active/confirm downloads), and Stop; all secondary tools (`To Chat`, `Bookmark`, `Bookmarks Bar`, `Home`, `History`, `Downloads`, `Find`, `Private Tab`, `PiP`, `DevTools`, `Print`, `Save Page`, `View Source`, `Open in Desktop Browser`, `Layout`, `Settings`) live cleanly inside `•••` with full WebView2 airspace protection.
- **New:** **Independent Auto-Hide for HMD Top Bar & Browser Bar** — toggle each independently in Settings › Layout, right-click menus, or `•••`; HMD Top Bar greets instantly on Chat/non-Browser views and enforces the `0.2s` top-edge hold on Browser, Browser Bar hides edge-to-edge on any docked edge with `0.2s` reveal, and both stack cleanly without overlap or flicker when auto-hidden on top together.
- **Changed:** Default Built-in Browser homepage and new-tab URL is now **`https://www.google.com`** (customizable in Browser Settings).
- **New:** bookmarks bar & bookmark star, browsing history & download shelf, in-page find (`Ctrl+F`), per-site zoom & permission controls, reader/hardened navigation guards, and crash/recovery polish alongside multi-tab Chrome parity.

**Sidebar Polish, UI Fixes & Tier 2 Power-User Features**
- **Fixed:** Turn-history dots (`#turnScrubber`) now have a pointer safe-zone (plus scrubbing/tooltip guard) so reaching for the bubbles never pops open a closed Auto-Hide sidebar under your cursor, while still gliding smoothly inward whenever the sidebar opens from above or below (with zero shift when pinned).
- **Fixed:** Sidebar widget panes (`Live Usage`, `Model Controls`, `Protocol & Wave`, `System Metrics`) never show scrollbars; `CPU / GPU / VRAM / RAM` pills stay on a single crisp row across valid widths, and `Minimalist Gen 1` uses snug default sidebar proportions.
- **Fixed:** `Projects & Threads` pill shapes stay consistent across normal sidebar widths and only switch to compact icon-rail styling when shrunk narrow.
- **Fixed:** Sketchpad Light/Dark toggle preserves 100% of strokes (vector layer with bounded undo history), and composer `+ › Sketch` opens the dockable Sketchpad tab.
- **Fixed:** Unsaved-edits prompts guard switching Plan Markdown → Checklist and closing dirty Settings; native `confirm()` dialogs replaced with in-app confirmations; light-theme contrast fixed on toasts, menus, dock overlays, and Honeycomb graph; Honeycomb pointer/wheel math now respects UI scale; Settings lazy-loads section data and cleans up voice listeners; Voice push-to-talk stays blocked over modals and non-Chat panes; chat markdown rendering is memoized and notification tracking is bounded.
- **New:** **Project File Explorer + In-App Code Viewer** (`Chats | Files` toggle in Projects & Threads) with tree browsing, filename filter, line numbers, lightweight syntax highlighting, Copy Path, and one-click **Attach `@file` to Chat** (strictly confined to the active project).
- **New:** **Per-file Git Stage / Unstage / Revert** buttons directly in Diffs (with confirmation before discarding changes and strict path validation).
- **New:** **Chat In-Thread `Ctrl+F` Search** (scoped to the Chat pane so Browser `Ctrl+F` is untouched) with safe match highlighting and navigation, plus **Regenerate reply** in message footers and the message right-click menu.
- **New:** **Voice Mic Selector + Test Mic** live level meter in Settings › Voice (with automatic fallback if a saved mic is unplugged) and **resumable voice model downloads** using HTTP `Range` requests with full hash verification.

**Built-in Browser: tabs, pinned tabs, tab groups**
- **New:** a tab strip above the address bar. Every tab is a real page that keeps its video, forms and scroll position
  while you work in another one, and all tabs share the same sign-ins. Up to 24 tabs.
- **New:** links that ask for a new tab open in one, right beside the page they came from. Sign-in pop-ups still open
  as their own small window.
- **New:** pin a tab to keep it as a small icon on the left. Pinned tabs have no `×` and are never closed by **Close
  other tabs**, **Close tabs to the right**, a middle-click or **Ctrl+W**.
- **New:** colour-coded tab groups in 8 colours. Click a group's label to fold or unfold its tabs; right-click it to
  rename it, change its colour, add a tab, ungroup or close it.
- **New:** drag tabs to reorder them, also into and out of groups. Right-click a tab to duplicate, mute, pin, group or
  close it, or to reopen the tab you closed last.
- **New:** tabs show the site's icon, a loading ring, and a speaker while they play sound (click it to mute).
- **New:** your tabs, pins and groups come back after a restart. A restored tab loads only when you click it.
- **New:** Chrome's shortcuts work in the panel and inside pages: **Ctrl+T**, **Ctrl+W**, **Ctrl+Shift+T**, **Ctrl+L**,
  **Ctrl+R** / **F5**, **Alt+Left** / **Alt+Right**, **Ctrl+1** to **Ctrl+9**, **Ctrl+PageUp** / **Ctrl+PageDown** and
  **F12**. Any of these you use in Settings › Keybinds stays with Hivemind.
- **New:** **Automatic Full-Height Theater** on YouTube (lifts the 169 px bottom reserve so Theater Mode fills 100% of
  the browser pane height without shrinking on zoom), **real monitor Fullscreen** for embedded videos (cleanly restores
  window size and resize borders on `Esc` or tab switch), and **App-Wide Camera-Lens Zoom (`Ctrl + Shift + Scroll`**,
  `Ctrl + Shift + 0` to reset) across both Hivemind Desktop and the Built-in Browser.
- **Changed:** the startup splash screen now closes naturally as soon as Hivemind finishes loading (no artificial hold).

**Panels**
- **Changed:** the git branch and change count (`main · 18`) moved from the bottom of Projects & Threads into the Diffs
  panel header. Click it to refresh. The red count on the Diffs tab in the top bar is unchanged.
- **New:** a **Sketchpad** tab in the top bar: draw with pen, highlighter or eraser on a light or dark board and attach
  the result to your next chat message.
- **Changed:** System Metrics can't be dragged shorter than its card, so it never cuts off a row or shows a scrollbar.

**Everything stays where you left it**
- **New:** the app remembers its full state between restarts and reloads: window size, position and maximized state;
  the open project, chat and tab; every panel's size, docking, collapsed and pop-out layout; UI scale and per-panel
  zoom; each chat's scroll spot, composer height and unsent draft (with its attachments); open project and import
  groups; the finished-bees list and its filter; the usage view; the browser's last page; Quick Launch; Auto-hide.
- **Fixed:** this memory no longer disappears when the app has to start on a different local port. It is also kept in
  `ui_memory.json` in the app's data folder.
- **New:** a chat opened for the first time rests with its newest message 40% of the way up the view. After that it
  reopens at the exact spot you left.

**Chat**
- **Changed:** the chat never scrolls by itself when a reply arrives. A `new messages` pill appears just above the
  chat box instead; click it to jump to the first line of the newest message. It goes away once you scroll there.
- **New:** "Sending message" and queued notes show in a small pill above the chat box and never cover what you type.
- **New:** a soft dark reading column behind the chat text keeps it easy to read over bright wallpapers. It fades out on
  every edge and ends with the newest message. Switch, darkness, edge softness and width are in Settings › Appearance.
- **New:** work with 3 or more steps shows a live checklist card in the chat. Each step flips from waiting to running to
  done (or failed) as the bees start and finish, and the card stays in the chat history. Short replies never get one.

**One-click updates (Windows)**
- **New:** when a newer release is out, an **Update to vX.Y.Z** button appears in the top bar and in Settings › About.
  One click downloads it with a progress bar you can cancel, installs it without any setup window and opens Hivemind
  again on the new version.
- **New:** Settings › About has a **Check for updates** button.
- **Safety:** nothing is downloaded or installed without your click. Only the setup file of your configured GitHub
  repository is accepted, and its size, file type and checksum (when GitHub lists one) are checked before it runs. If
  bees are still working, you are asked first. If anything fails, the current version stays as it is.

**Quick Launch bar**
- **New:** a bar of one-click shortcuts to your apps, files, folders and web pages, under the whole chat pane by
  default. Drag it or right-click it to move it to any of 8 positions. `+` adds a shortcut.
- **New:** a shortcut can have a "latest file" pattern, so it always opens the newest matching file.
- **New:** Queen can suggest a shortcut for something she built. It is tagged **added by Queen** and is easy to remove;
  one you removed is not added again.
- **Safety:** only your own click ever launches a shortcut. Queen and the bees can't launch anything, and a program
  Queen added asks you to confirm the first time.

**Auto-hide**
- **New:** right-click the left sidebar, any edge-docked panel or the Quick Launch bar and pick **Auto-hide**. It
  shrinks to a thin strip at the edge and slides out over the workspace when you hover, without moving anything. It
  stays open while you type, drag or have a menu open in it.
- **New:** while the Browser is in front, a hidden panel slides out only after you hold the pointer at the very edge for
  a moment, so reaching for a page's own buttons never opens it by accident.

**Live Usage**
- **New:** zoom the charts with the mouse wheel (up to 14x Weekly, 10x 5-Hour) and drag to pan. Double-click or press
  the small `1×` button to zoom back out. Day and hour marks get finer as you zoom.
- **New:** the last known bars are saved, so they show at once after a restart and stay up when a provider's usage
  check fails.
- **Fixed:** a Codex account no longer sticks at 100% when the reading has no reset time.
- **Fixed:** after a weekly reset passes, the bar drops to 0% and the reset time moves on to the next week.

**Voice & dictation**
- **New:** separate Voice Engine and Dictation Engine switchers in Settings › Voice: GPT Voice, the Windows voice,
  Edge Online voices, and offline engines with one-click Download / Remove.
- **New:** spoken replies start with the first finished sentence instead of waiting for the whole reply.
- **New:** an engine that is missing or fails falls back to the Windows voice or Windows dictation and says so.
- **New:** the chat box microphone uses the chosen Dictation Engine, with live text on engines that support it.

**Reliability**
- **New:** a hang watchdog stops a Queen or worker run that has gone completely silent, frees its slot and tells you
  why. Set both times in Settings › Account Safety Guards (0 = off).
- **Fixed:** Antigravity (`agy`) runs with a denied tool no longer come back as an empty reply. The Deep Queen answers
  instead, or you get one plain notice.
- **Fixed:** switching between Normal, Full Tilt, Wind Down and End Now works from any state, whether you type it, pick
  a choice card or allow a permission card. Queen's own text never switches a running protocol.
- **Changed:** the active protocol button is lit in its own colour (gold, blue, orange or red) and the others are
  muted, so the current mode is easy to see.

**Built-in Browser: real pages (desktop app)**
- **New:** the Browser panel now holds a real page instead of a live picture of one. Video plays smoothly with sound,
  text is sharp, and drop-down lists, the clipboard, drag and drop, file downloads and full screen work as usual.
- **New:** sites open like in any browser, including the Google sign-in page. Sign-ins are kept in the panel's own
  profile between restarts, apart from your everyday browser.
- **New:** zoom buttons and a developer tools button (also **F12**). **To Chat** and **Annotate** use the page you see.
- **New:** sign-in pop-ups open as their own small window.
- **Changed:** while a menu, dialog or drag is in front of the page, a still picture of it stands in. The page itself
  keeps its place, video and forms.
- **Safety:** pages can't use any of the app's own functions and can't open Hivemind's local server. Only `http` and
  `https` addresses open. AI models don't see this page; they browse in their own hidden browser.
- **Note:** the live picture is still used in pop-out windows, in a plain browser tab, and if the real page can't
  start. You can also switch back to it on the panel's start page.

**Browser panel & Settings**
- **New:** the address bar works like Chrome's: type a site or a search. **Ctrl+Enter** adds `www.` and `.com`, and a
  site that does not open is retried with `www.` and then searched.
- **Fixed:** closing the browser panel or the app no longer leaves a hidden browser running.
- **New:** Settings › About shows the version, license and runtime details.

## v1.2.33

**No more `spawn ENAMETOOLONG` with Gemini 4 Neon / Google Claude**
- **Fixed:** picking **Gemini 4 Neon** or **Google Claude** (Antigravity `agy`) as the Fast Coordinator, Queen Bee,
  Scout or a worker could fail at once with "Queen Bee unavailable: spawn ENAMETOOLONG": the whole prompt (system
  prompt, rules, history and context) went on the command line and passed Windows' 32,767-character limit. agy now
  gets the prompt over stdin (`--input-format text`), so its command line stays a few hundred characters at any
  prompt size.
- **Fixed:** agy's `--model` and `--effort` flags always agree now. agy rejects a pair like
  `gemini-4-neon-medium --effort low`; the effort flag now repeats the model's own suffix (Max becomes Extra, and
  Claude / Gemini Carbon top out at High).
- **Fixed:** GitHub Copilot, Aider and OpenCode get a long prompt in a private temp file (deleted when the run ends)
  instead of on the command line. Claude Code, Codex and Qwen already read the prompt from stdin.
- **Fixed:** read-only runs (Queen Bee, Fast Coordinator, Scout) are now read-only on every CLI: Copilot denies
  shell and write tools, Aider runs with `--dry-run`, and OpenCode uses its read-only `plan` agent. Haiku 4.5 never
  gets an `--effort` flag, and Codex o-series minis top out at High effort.
- **New:** a test checks every model in the Fast Coordinator and Scout pickers, across every provider and effort
  choice: it saves and reloads cleanly, runs on the right CLI, sends valid model / effort flags, keeps the command
  line under 4,000 characters with a 50,000-character prompt, and stays read-only.

**Composer & panels**
- **Fixed:** the ghost autocomplete **Tab** badge stays on the top suggestion line at any chat box height.
- **Changed:** the model priority button now steps **Burn → Normal → Save → Normal → Burn** instead of jumping
  straight from Save back to Burn.
- **Fixed:** the Live Usage charts no longer vanish or overlap their day labels when the panel is made narrow. Day
  labels switch to `1`–`7` when `Day 1`–`Day 7` would touch.
- **Fixed:** the first click-and-drag on a panel divider sometimes did nothing. It now grabs on the first press for
  every divider kind.

## v1.2.32

**Faster Queen Bee: Fast Coordinator vs Deep Queen**
- **New:** routine turns (quick questions, short replies, status checks, protocol switches, simple dispatches and
  reviews of clean results) now go to a **Fast Coordinator**, which defaults to Sonnet 5.5 Medium, so they answer in
  seconds. **Deep Queen** (Fable 5.2 High) still handles `/queen` (or `/deep`) messages, multi-step architecture and
  design, tough root-cause debugging, worker failure recovery and release / wave sign-off. Every reply footer shows
  which one answered.
- **New:** **Settings › Smart Capability Routing › Queen Speed** turns the Fast Coordinator on or off (off = Deep Queen
  for every turn) and picks its model and effort, next to the Scout / Big Reads picker.

**Smart small-task batching & one consolidated batch review**
- **Changed:** Queen Bee now bundles 2–4 small related tweaks (tiny UI, CSS, copy or test changes in the same area)
  into one combined worker bee instead of starting a separate bee for each. Large independent workstreams still run in
  parallel under **Full Tilt**.
- **Changed:** a bee that finishes cleanly no longer waits for its own review. Queen Bee reviews the whole batch once,
  after its last bee finishes. A bee that fails, errors or hits a hard block wakes an immediate Deep Queen review, so
  problems are never delayed.

**GPU-only GPU / VRAM anti-lockup limits (gaming never stalls coding bees)**
- **Fixed:** **Max GPU load** and **Max VRAM use** now hold back only real GPU-heavy jobs: items marked `"gpu": true`
  plus Unreal Engine / UE5 cooks, Blender, Ollama / LM Studio and other local LLMs, CUDA / ROCm / PyTorch training,
  ComfyUI / Stable Diffusion and NVENC / AMF encodes, along with local models. Plain coding, JS / TS / Node tests,
  Rust / Cargo and Tauri builds keep running while a game uses 95% of your VRAM.
- **New:** a **Max CPU load** guard (default 95%, 100 = off) holds back heavy build / test bees when the CPU is
  saturated. **Settings › Hardware & Anti-Lockup** now shows all four limits (free RAM, CPU, GPU, VRAM), with a note
  that GPU / VRAM limits apply only to GPU-heavy jobs.

**Slim docked Queen Bee question panel & instant send while bees run**
- **Changed:** active Queen Bee choice cards now dock in a slim panel directly above the chat box instead of taking up
  the chat stream. It shows one question at a time with pager arrows, thin numbered options, an optional *Other* box,
  and **Skip**, **Continue / Submit**, collapse and close controls.
- **Fixed:** answering a Queen Bee question card while worker bees are busy now sends right away without queueing,
  stopping any running bee or touching your unsent chat draft, with a single user message per submit.

**Tighter two-row chat box, hover-expanding pills & closed worker bubbles**
- **Changed:** dragging the chat box resize handle down reaches a tight two-row height (one text line right above the
  controls row, with no dead strip) before snapping to a single line, and remembers your chosen height across reloads.
- **Changed:** the Model, Permissions and Context pills in the chat box show just their icons at rest (with the Context
  ring filled) and smoothly expand on hover, keyboard focus or when their menu is open without shifting the chat box.
- **Changed:** newly started worker bubbles (and *Worked for …* summary rows) now start collapsed by default while
  their timer keeps ticking; opening a bubble stays open through live updates and completion.

**25 MB chat image attachments with automatic shrink**
- **New:** paste or attach images up to **25 MB**. Large images are shrunk automatically off the main thread to stay
  under 3 MB while keeping their aspect ratio, with a note and tooltip showing the original and new sizes. Smaller
  images pass through unchanged, animated GIFs over 3 MB and files over 25 MB are refused cleanly, and errors leave your
  chat draft intact.

**Narrow side panels & compact usage day labels**
- **Fixed:** **Model Controls** switches to a clean vertical list when its side panel is narrow (around 130–160 px)
  with vertical drag-to-reorder intact, **Protocol & Wave** buttons wrap cleanly inside their rounded bubble at every
  width, and narrow panels never add horizontal scrollbars.
- **Fixed:** the **Live Usage** weekly chart automatically switches to number-only day labels (`1`–`7`) when its panel
  is too narrow for `Day 1`–`Day 7` without overlap, while keeping `1h`–`5h` untouched.

**Offline spelling & lone-Alt window menu fixes**
- **Fixed:** right-clicking a misspelled word now reliably shows spelling suggestions on the first click even when the
  cursor is elsewhere, UI scale or pane zoom is changed, or the chat box is scrolled. Live auto-correct uses a tighter
  confidence rule across common typos with zero false fixes on valid names and uncommon words.
- **Fixed:** pressing and releasing a lone **Alt** key no longer wakes the white Windows window menu or steals focus
  from the chat box, while **Alt+Space**, **Alt+Enter**, **Alt+L**, **Alt+F4** and **AltGr** keep working normally.

**Seasonal pile along the chat box rooftop**
- **New:** Winter snow, Autumn leaves and Spring petals now build into a clearly visible drift (up to 17 px tall) along
  the top outside edge of the chat box. The snow is bright with a crisp crest highlight and a soft cool rim, and the
  leaf and petal clusters are richer, so the pile stands out on dark backgrounds without ever covering your text. It
  hands off cleanly to the top of the docked question panel when that is open, and respects **Off** and reduced-motion
  preferences.

## v1.2.31

**Gemini (`agy` 1.5.30) bee reports**
- **Fixed:** `agy` 1.5 and later wrap every `--output-format stream-json` line in an `{"event": ...}` envelope, so
  every Gemini bee used to finish "done" with an empty report. Both the new and the old flat shapes are parsed now,
  so the bee's full reply, steps and session id come through.

**Natural, proactive Queen Bee + chat-triggered protocol switching**
- **Changed:** Queen Bee now replies like a warm, direct teammate, in plain everyday English bullets with no robotic
  fragments, filler or hollow apologies. She answers your question first (Question Gate), includes the delivery
  details that apply (GitHub URL, installer path, `.png`/`.jpg` proof links, exact test tally, `UNVERIFIED — needs
  <step>`), and ends finished work with a concrete next-step question or choice cards.
- **New:** when **End Now** or **Wind Down** is on and you tell Queen Bee in chat to start ("start working", "go ahead
  and run those", "kick it off", "switch to normal", "go full tilt"), Hivemind switches the protocol for you, posts
  *"Switched protocol to Normal per your message"* and runs the work straight away. "Full tilt" picks Full Tilt;
  otherwise your last running protocol (or Normal) is used. Answering "Yes" on a start/run choice card or approving a
  pending plan does the same.
- **Safety:** autonomous work never lifts a stop protocol on its own: scheduled tasks, quota auto-resume, work timers,
  permission retries and Queen auto-rework still respect End Now / Wind Down strictly. Questions ("should we start?"),
  negations ("don't start yet"), deferrals ("start it tomorrow") and conditionals ("run them if the tests pass") never
  switch anything.

**Isolated chat vs global background layers**
- **Fixed:** a chat or project background now fully covers its chat pane. The global background no longer bleeds
  through it, and dimming, panel opacity and blur apply over the chat background only, while the sidebar keeps the
  global background.

**Full-width multi-line chat box**
- **Fixed:** multi-line text now spans the full width of the chat box, with the scrollbar at the right edge and the
  controls on their own bottom row. The dead band beside the text is gone, and a single empty line keeps the controls
  inline.

**Offline spelling: right-click suggestions + live auto-correct with undo**
- **New:** right-click a misspelled word in the chat box, the Edit & Resend box or a split-pane mini composer to get
  suggestions, **Add to dictionary** (kept across restarts) or **Ignore** (this session). Only the clicked word changes,
  and Ctrl+Z undoes it.
- **New:** conservative live auto-correct fixes only clear typos of common words as you type. A single Ctrl+Z or
  Backspace, or the **Undo** hint, restores your word, and it is never re-corrected in that session. Pasted text is never
  touched. Turn it off in **Settings › Window**. The bundled US/UK/CA/AU word list is permissively licensed (see
  `docs/SPELL_NOTICE.md`).

**Fix Grammar button with undo**
- **New:** a **Fix grammar** button (or **Alt+Shift+G**) cleans up the chat box text, or just the selection, in one
  shot. It never runs while you type and never sends anything to the chat. One Ctrl+Z or **Undo** restores the exact
  original, and a reply that arrives after you edited the text is discarded. Existing installs get the shortcut once,
  unless it is already taken.

**Choice cards: Change answer / Back**
- **New:** the latest answered Queen Bee choice card has a **Change answer** button. It reopens the card with your
  previous picks marked, and sends the new answer as a normal message (queued if Queen Bee is busy). **Cancel** or
  Escape goes back without sending. Older cards, imported chats and read-only chats stay locked.

## v1.2.30

**Unlimited finished bee history**
- **Fixed:** finished bees are no longer silently deleted. Every worker save used to cut the list down to the newest
  200 records, so older bees vanished from the Bees panel and the Inspector. The whole history is now kept. A sanity
  ceiling of 25,000 records only ever drops the oldest *finished* bees, never a queued or working one.
- **Fixed:** worker timestamps saved as ISO strings (hand-merged or imported history) are converted to epoch
  milliseconds when the state file loads. Numeric timestamps are left exactly as they are, and a missing `endedAt`
  is filled from `finishedAt`.

**Fast, paginated Bees panel**
- **Changed:** Queued and Buzzing Now bees are always shown in full at the top. Finished bees show the newest **50**
  cards, sorted by when each bee finished (numbers and ISO strings alike). A **Show 50 more (X remaining)** button
  and a **Show all** link load the rest, so a history of 600 to 2,000+ bees stays fast.
- **New:** the Finished header keeps the true total, and a row of per-status totals (**Done (N)**, **Failed (N)**,
  **Stopped (N)**) counts the whole history, not just the visible cards.
- **New:** once the history is longer than one page, a **Filter finished bees** box searches every finished bee by
  name, task, summary, model, wave or id. Escape clears it.

**Queen Bee quota protection: auto-delegate bulky reads & scouting**
- **New:** a **Scout / Big Reads & Audits** task-routing slot. A bee dispatched with `role: "scout"` (or task type
  `scout`, `read` or `audit`) always runs **read-only** on the Scout model: **Sonnet 5.5 · Medium** (Claude Code) by
  default. If that seat is on **SAVE**, signed out or at its cap, the cheapest available non-SAVE fast worker takes
  the job (local, then budget, then the worker pool). SAVE is never bypassed, and Queen Bee's own Fable seat is never
  used as a scout.
- **New:** **Settings › Smart Capability Routing › Task Routing** has an **Auto-delegate bulky reads & scouting**
  toggle (on by default), with the **Scout / Big Reads model** picker (any model in the catalog), an Effort picker
  and a Reset button right next to it. Every change saves immediately.
- **Changed:** while the toggle is on, Queen Bee's instructions tell her never to spend Fable quota on large file
  scans, chat or history mining, repo-wide audits, heavy grepping or bulk copy / summarize jobs. She sends a cheap
  read-only scout bee first, then decides, plans and reviews from its short brief. Resumed sessions get a one-line
  reminder. With the toggle off she only gets a short note that scouts are available.
- Both settings are saved in the app's state file (`autoDelegateReads`, `taskModels.scout`). Invalid values are
  rejected when saving and reset to the defaults when loading, and older state files pick up the defaults.

**All Hives: a multi-project honeycomb graph**
- **New:** a **This Project | All Hives** toggle in the **Board & Graph** honeycomb header. **This Project** is the
  same single-project graph as before.
- **All Hives** draws every project as its own honeycomb cluster, laid out in a balanced grid. Each cluster shows a
  Queen hex, the project name, the current `planned.md` wave with its progress (or the working / idle count), and up
  to 12 active or recent worker hexes tinted by provider.
- Hives with working bees glow and pulse with golden sparks. Idle hives are dimmed. A hive waiting on you (a plan
  approval, a choice card or a permission card) gets a dashed alert ring.
- Click a hive (its Queen hex, its name or a worker hex) to switch to that project. The graph stays in All Hives and
  keeps its zoom. Use the mouse wheel to zoom and drag to pan. **Fit** or a double-click fits every hive back on
  screen. The layout works for 1 project or many, and the mode is remembered.

**Sidebar pill cards**
- **Changed:** each sidebar group (**Hivemind**, **Antigravity**, **Claude Code**, **GPT / Codex**) is now one rounded
  card. Folded, it is a clean full-width pill. Unfolded, the same card grows downward and the group's project folders
  and chats sit inside it, inset from the edges, with a subtle divider under the header. The header is always wider
  than the chats it holds.
- Opening a group slides its rows in (no motion with reduced-motion on). Click-to-toggle, keyboard Enter / Space, the
  active-chat highlight, project folder rows, dragging a chat into its own pane and the right-click menus all work as
  before. The narrow icon rail keeps its own look.

**Right dock: no inner scrollbars, automatic ultra-thin mode**
- **New:** **Live Usage**, **Model Controls**, **Protocol & Wave** and **Bees** pick their own density from the room
  their pane has: **normal**, then **compact**, then **ultra-thin**. Each panel uses the roomiest form that fits, so
  none of them shows an inner scrollbar or a half-clipped row at any height.
  - **Live Usage:** both bar charts (slimmer bars at compact height). Ultra-thin keeps only the header strip with the
    live % pills and the Minimal toggle.
  - **Model Controls:** the model cards. Compact turns them into one-line priority chips (`#1 G-Opus 52% NORMAL`)
    that wrap. Ultra-thin is a single strip of chips, with the priority shown as a coloured dot. Chips still drag
    left / right to reorder, the pill or dot still cycles BURN / NORMAL / SAVE on click, and the tooltips stay.
  - **Protocol & Wave:** toolbar plus wave card. Compact puts the wave on one line. Ultra-thin is a single toolbar
    row with an inline wave progress badge.
  - **Bees:** the panel itself never scrolls; only the Finished archive scrolls, inside itself, with its header
    pinned. Compact folds the Queen card to one line and drops the empty-state boxes. Ultra-thin is one summary strip
    (`Queen Standby · 0 Queued · 0 Buzzing · 569 Done`).
- **Fixed:** no more 1-pixel scrollbar just before a panel shrinks. **Live Usage**, **Model Controls** and **Protocol
  & Wave** can no longer paint a scrollbar at any height. Each one now switches to its next, thinner form about a pixel
  *before* its content would overflow, not after. It only goes back to the roomier form once there is clearly room
  again, so it never flickers while you hold a divider at the edge. A pixel-by-pixel test (4 px steps, from normal
  down to the smallest strip and back up) checks this at every step. The Bees **Finished** archive keeps its own
  scroll, but its scrollbar only appears while the pointer is over it.
- **New:** dragging a right-dock divider stops at each panel's ultra-thin strip (Live Usage 42 px, Model Controls
  54 px, Protocol & Wave 50 px, Bees 50 px, title bar included), so a panel can no longer be squeezed into a clipped
  sliver. Dragging well past the strip still docks the pane to an edge tab, as before.
- **Changed:** the default *Minimalist Gen 1* right column is rebalanced (35 / 18 / 17 / 30). At 1440 × 900, Live
  Usage and Protocol & Wave show in full, Model Controls shows its chips and Bees is compact, with zero inner
  scrollbars. Saved layouts keep their own sizes.

**Imported chats: muted top-bar project picker + a centered chat title**
- **Fixed:** opening an imported chat that is not in any project folder used to leave the top-bar project picker
  naming an unrelated project. It now shows a muted **— Imported** state (and a short note in its menu). Picking a
  project from the menu switches normally, and an imported chat that *is* assigned to a project folder shows that
  project as usual.
- **New:** a slim (30 px) centered header at the top of the chat shows the open chat's title (truncated, full title
  on hover) and a subtle tag: **Antigravity**, **Claude Code** or **Codex** for imported chats, or the project name
  for native chats. It updates at once when you switch chats, rename one or start a new chat.
- **New:** replying to an imported Antigravity / Claude Code / Codex chat now forks it automatically. Its full
  history is copied into a brand-new native Hivemind chat, your message (or slash command) is sent there, and the view
  switches to it. The imported chat itself gets nothing and keeps live-syncing as a clean read-only mirror. No project
  is created; the fork keeps the import's project (or none). While an imported chat is open, the chat box reads
  *Reply to fork into a new Hivemind chat…*. Assigning an imported chat to a project folder works as before.
- **New:** **Edit & Resend** on a message in an imported chat also forks. The history is copied into a new native
  chat, the edit is applied and resent there, and the view switches to it. The imported chat is never changed. An
  invalid edit (empty text, or a message that isn't yours) is refused before any copy is made.

**Custom backgrounds: global, per panel, and local folder slideshows**
- **New:** **Settings › Appearance & Customizer › Global Background & Folder Slideshow**: None, Pattern, Image or
  **Folder slideshow** for the whole app. Pick a local image folder (native folder picker in the desktop app), a hang
  time (**15s, 30s, 1m, 5m, 15m, 30m, 1h** or a custom number of seconds), a transition (**Crossfade**, **Ken Burns
  zoom**, **Slide**, **Blur dissolve**, **Instant**), the transition speed, **Shuffle / In order**, and **Prev /
  Pause / Next**. The slideshow stops all its timers while the window is hidden or minimised.
- **New:** **Per-Panel Backgrounds**: give any dock panel (Chat, sidebar, Live Usage, Model Controls, Protocol &
  Wave, Bees, Plan, Board & Graph, Diffs, CLI Terminal and more) its own image or folder slideshow, set it to None, or
  reset it to the global background with one click. Panels without an override follow the global background.
- **New: Chat → Project → Global.** The Chat pane now picks its background in this order: **this chat**, then
  **this project** (shared by every chat in that project, e.g. your game's `ConceptArt` folder), then the **Chat**
  panel override, then the **global** background. Side and dock panels keep their own per-panel backgrounds.
- **New:** folder slideshows **include subfolders** by default, so a project pointed at `ConceptArt/` cycles the
  images in every subfolder too. This goes at most 5 folders deep and up to 2,000 images. Turn it off with the
  **Include subfolders** checkbox in the slideshow settings.
- **New:** right-click the Chat pane › **Background**: *This chat: Set image… / Set slideshow folder…*, *Clear this
  chat background* (when set), *This project (name): Set image… / Set slideshow folder…* and *Clear project
  background* (whenever the chat belongs to a project), *Global: Set image / slideshow…* and *Background &
  slideshow settings…*.
- **New:** **Settings › Appearance & Customizer › Project Backgrounds**, right under Per-Panel Backgrounds, lists
  every project with **Image… | Folder… | None | Reset**.
- **New:** right-click any other panel header or empty panel space › **Background**: *Set panel image…*, *Set panel
  slideshow folder…*, *Background & slideshow settings…* (opens Settings on that panel), *Reset panel to global
  background* (when the panel has an override) and *Set global background image / slideshow…*. Text fields, selected
  text and links keep their own menus.
- **Security:** slideshow images are served only from folders you picked (global, panel, project or chat). A file
  must sit inside that folder, at most 5 subfolders deep, with plain folder and file names (no `../`, no `\`, no
  drive letters) and a `.png`, `.jpg`, `.jpeg`, `.webp` or `.avif` extension. Its real location on disk must still be
  inside the picked folder. The subfolder scan never follows symlinks or junctions, and a file reached through one is
  refused. Panel, project and chat images are uploaded with the same size and file-signature checks as the global
  image.
- Saved in the app's settings as `bgMode`, `bgSlideshow` (incl. `includeSubfolders`), `panelBackgrounds`,
  `projectBackgrounds` and `threadBackgrounds`. Bad values are rejected when saving and fall back to the defaults
  when loading.

**Live usage fixes**
- **Fixed:** the top-bar **Refresh** button could stay stuck gold when a usage probe stalled or failed. Clicks while
  a refresh is running are now ignored, every probe is bounded to 12 seconds on the server, the request is cancelled
  after 12 seconds in the app, and the button always returns to normal.
- **Fixed:** after a weekly limit reset, the provider's bar (most often the red **Fable** bar) disappeared from the
  **Live Weekly** chart until the next CLI turn. An expired weekly reading now shows as a plain **0 %** bar (no badge
  or pill over the track; only the hover tooltip mentions the reset) until a fresh reading arrives, and the Weekly and 5-Hour charts always list the same providers in the same
  order (**G-Opus, Opus, Fable, Astra, Neon**).
- **New:** Claude and Fable usage is read live from Claude Code's own usage endpoint (the same read-only call the
  Claude Code app makes, no tokens spent), so the percentages match the Claude Code app even before your first CLI
  turn after a reset. It times out after 5 seconds, and if the endpoint fails, is offline or changes shape, the app
  falls back to the rate-limit files as before. The sign-in token is read only for that request and is never logged,
  stored or shown.
- **Fixed:** live Claude / Fable usage could report "no credentials". Claude Code's sign-in is now found wherever it
  keeps it: `CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.config/claude`, any Claude desktop profile under
  `%LOCALAPPDATA%\Claude-Data`, and the macOS Keychain. An expired sign-in now shows as "credentials expired" (Claude
  Code renews it on its next run; Hivemind never renews or rewrites it). Fable's weekly limit is also read from the
  endpoint's newer per-model limits list, so the red Fable bar shows its live value.
- **New:** when `agy usage` can't report the Google seats (**G-Opus**, **Neon**), any window it is missing is filled
  in from `hivemind_browser_usage.json`, if that file exists. A live `agy` reading always wins.

## v1.2.29

**Start Work & Stop Work timers**
- **New:** a compact **timer** icon button at the end of the Protocol & Wave card's **Start / Full Tilt … End Now** row
  (no extra row, zero added height while closed). Click it to open the timer panel: **Start work at** (HH:MM, Once or
  Daily, Full Tilt or Normal), **Stop work at** (HH:MM, Once or Daily, End Now or Wind Down) and **+30m / +1h / +2h**
  quick stops, under a header with the armed times and a live countdown that ticks every second while a timer is
  armed (and does not run at all while none is). Click the timer icon again, press **Escape**, click **×** or click anywhere
  outside to fold it back to the icon. While closed, a tiny glowing dot on it shows a timer is armed (amber = start
  next, red = stop next) and its tooltip lists the times.
- **Start:** switches the protocol, resumes the messages END NOW had held, and sends the next open `planned.md` wave
  to Queen Bee in the thread you were in, exactly like clicking **Start**.
- **Stop · End Now:** the same path as the End Now button: every Queen turn is stopped, every worker process tree is
  killed, active bees are marked stopped and queued messages are held. Nothing new starts until you resume.
- **Stop · Wind Down:** active bees finish, nothing new starts.
- **Reliable:** timers are saved in the app's state file and survive restarts. A 1-second wall-clock check runs next
  to the exact timer, so a timer missed while the PC slept or the clock jumped fires right after wake (or right at
  startup). When Start and Stop are both due at the same moment, **Stop always wins**. Daily timers re-arm for the
  next day and never fire twice in the same minute.
- **API:** `GET / POST /api/work-timers`, `DELETE /api/work-timers/start|stop|all` (access token and JSON content
  type required; bad times, unknown modes and prototype keys are rejected).

**Chat: scroll the newest message up to the middle**
- **Changed:** the chat now has Antigravity-style breathing room under the last message, so you can scroll the
  newest message up to the middle of the window instead of it always sitting just above the message box.
  Auto-scroll still keeps new replies in view right above the message box, and never pulls you back up if you
  scrolled down into the extra room.

**Plan / subscription tier in the hover tooltips**
- **New:** hovering a Weekly or 5-hour quota bar (Expanded and Minimal views) or a Model Controls card now shows a
  **Plan:** row, e.g. `Plan: Claude Max (20×)`, `Plan: ChatGPT Pro`, `Local (Free)` or `API Key (Pay-as-you-go)`.
- **Auto-detected:** Claude / Fable read only the plan fields (`subscriptionType`, `rateLimitTier`) from the Claude
  CLI sign-in file; tokens are never read into any payload, log or cache. Codex reads only `plan_type` from the end of
  its newest session logs (large logs stay fast). Google, Copilot and Qwen show an honest default.
- **Your own labels:** Settings › CLI Paths & Local Models › **Plan labels** lets you name any seat's plan (e.g.
  `Google AI Ultra`, `Copilot Pro`, up to 40 characters). Empty = auto; the placeholder shows the detected value.

**Chat: attached images sit side by side**
- **Changed:** several images attached to one message now line up along a row (2–3 per row, right-aligned above
  your message) and wrap onto the next row once the row reaches the width of the chat, instead of stacking one per
  line. Each preview is capped at 280 × 220 so a single image stays the same crisp size; click-to-open full size,
  Annotate and keyboard focus work as before, with no sideways scrolling.

## v1.2.28

**One-click "Update Models"**
- **New button:** a small **Models** pill in the Model Controls header (and **Update Models** in Settings › CLI
  Paths & Local Models) pulls new models into the model pickers and seat defaults without an app update or restart.
- **Sources:** the built-in list (always the offline baseline), Codex CLI's own local model list (read-only), your
  Ollama / LM Studio servers, the `/models` list of an API key saved in Hivemind (Anthropic / OpenAI, optional), and a
  public `models.json` model catalog in the GitHub repository set in Settings › Profile, Data & Sync.
- **Safety:** the catalog is size-capped, fetched only from `raw.githubusercontent.com` with redirects refused, and
  rejected whole on any invalid entry. Model ids can never look like a CLI flag. API keys only go into the request
  header and never into errors, logs or the saved cache. Nothing is fetched at startup or on a timer.
- **Offline:** the last fetched models are kept in `models_catalog_cache.json` in the data folder and keep working
  after a restart. The toast says when the GitHub catalog was offline.
- **Default model pins:** Settings › CLI Paths & Local Models › Models has a Default model per installed CLI.
  "Auto — latest flagship" follows new flagships. A pinned seat, and any thread pinned to a model, never changes on
  an update.
- **Aider / OpenCode:** a picked model is now passed with `--model` (Aider) or `-m provider/model` (OpenCode).

**Slim Antigravity-style expandable chat bubbles**
- **Worker runs:** bee cards in chat are now a single quiet line (icon · name · model · time · usage ›) with no
  border, box or pill. A thin chevron turns when the line is opened, and the output shows under a hairline left
  indent. A working bee shows a small pulsing dot next to its timer.
- **"Worked for 34s ›":** activity lines use the same thin chevron. When opened, the steps list is indented under a
  hairline instead of a bordered box, in every style and theme.

## v1.2.27

**GPT-6.3 Astra is the new Codex default**
- **Codex CLI:** the Codex seat now runs OpenAI's GPT-6.3 Astra (`gpt-6.3-astra`) by default and is labelled
  "Codex CLI · Astra 6.3". GPT-6.2 Astra, GPT-6.2 Sol, GPT-5.4 and o4-mini stay selectable in the Codex model picker.
- **GitHub Copilot:** GPT-6.3 Astra is added to the Copilot model picker.
- **Smart Capability Routing:** video / audio files can now go to Codex (native audio and video understanding in
  GPT-6.3 Astra) as well as Gemini. When both are on, the inline card lets you pick.
- **Upgrades:** the Codex default is not saved in your settings, so existing installs switch to GPT-6.3 Astra
  automatically. Threads you pinned to GPT-6.2 Astra (or any other model) keep that model.

## v1.2.26

**Four-round deep audit & hardening (64+ bugs fixed)**
- **Security:** project folders, extra folders and Plan paths can no longer point at credential, system, root or
  Hivemind data folders (8.3 names, alternate data streams, loopback UNC / admin shares and device paths are refused).
  API keys split across two streamed text chunks are now scrubbed. Hostile markdown, HTML and `javascript:` / `data:`
  links render inert in every message role, thread title and choice card.
- **Tauri shell:** the main window and pop-outs only navigate to the app's own `127.0.0.1` port. Microphone and
  notification permissions are granted to that exact origin only. Exiting during boot now stops the backend, and
  `--exec-hidden` with no target exits instead of opening the app. New Rust unit tests (`cargo test`) cover this logic.
- **SSE reconnect sync:** after a dropped event stream, busy / thinking / queue state re-syncs from `/api/state`, so the
  Stop button and thinking dots never stick and no message is shown twice or lost.
- **Per-thread composer drafts:** half-typed text and attached images stay with the thread they were typed in, and text
  typed while a send is in flight is kept. Deleting the open thread discards its draft instead of moving it into the
  next thread.
- **Corrupt state auto-repair:** a damaged `state.json` (junk, id-less or duplicate records, bad shapes) is repaired on
  load. The original is backed up to `state.json.repair.bak` first, and valid records are never dropped.
- **Reliability:** non-blocking browser process kill, Plan panel save conflicts with one-click reload / overwrite,
  Escape and backdrop clicks always close dialogs, END NOW holds the queue, and fixes to Live Sync, Scheduler,
  Checkpoint Undo, the updater and FlexDock layout repair. Uninstalling while the app is running no longer leaves an
  empty install folder.

## v1.2.25

**`StateStore` constructor isolation guard & test hygiene**
- `StateStore` now validates that its constructor argument is an options object (`{ dataDir, swarmStatePath, ... }`)
  and throws a `TypeError` on non-object arguments so developer tests can never accidentally fall back to writing into
  the user's live `%APPDATA%\HivemindDesktop\state.json`.
- Fixed `tests/v1224_parity_audit.test.mjs` to pass explicit isolated temp `dataDir` and `swarmStatePath` options on
  every test case and added a regression test asserting that passing a raw string path throws immediately.
- Cleared the `unused_must_use` Rust compiler warning on the busy-minimize tray notification call (`src-tauri/src/lib.rs`).

## v1.2.24

**Queen Bee clickable choice cards (`USER_QUESTIONS`)**
- Queen Bee can now emit an optional `USER_QUESTIONS:` block (1–4 questions, 2–6 options each, single- or multi-select)
  on any planning, read-only, or review turn.
- Renders as an interactive inline choice card right under Queen's reply: single-question single-select options reply
  in **1 click** (with a highlighted `Recommended` badge and an inline *Other* box), while multi-select or
  multi-question cards toggle selections cleanly and submit via **Send choices** (`POST /api/questions/respond`).
- Pending choice cards pause queued follow-up messages (and defer above-worker questions to the bottom of the turn) so
  the chat waits for your answer instead of blowing past it, with a slim `Waiting for your choice` jump bar above the
  composer. Answering dispatches your pick first; **Dismiss** resumes any paused queue.
- Resolved cards collapse to a compact one-line summary (your answer or `Dismissed`).
- Tightened default Queen Bee reply brevity further to **2–4 tiny one-sentence bullets (~25–70 words total)** across
  initial, resumed, and review turns.

**Dockable `Plan` (`planned.md`) checklist panel**
- Added a new dockable **Plan** stage tab (`web/plan_panel.js`, `LAYOUT_VERSION = 4` — existing saved v1–v3 layouts
  receive the `Plan` tab once automatically without disturbing custom splits).
- Displays the active project's waves with collapsible cards, active/done pills, a live open-task badge on the tab,
  1-click checkbox ticking (`POST /api/planned/toggle`), quick inline task adding (`POST /api/planned/add`), and a
  **Markdown** editor view (`POST /api/planned/save`, atomic write with `.bak` backup first). Live-updates whenever
  Queen Bee ticks or appends items in `planned.md`.

**Kernel Job Object process reaping, `END NOW` hard stop, & tray exit clarity**
- Enabled Windows `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`--reap-tree`) for every Queen Bee and worker bee run
  (`server/runners.mjs`), so clicking **Stop**, **END NOW**, or exiting Hivemind Desktop immediately terminates 100 %
  of descendant processes — including detached subshells, bash test loops, and child GUI apps that used to escape
  `taskkill /T`. Interactive CLI Terminal and sign-in sessions still leave user-opened browsers untouched.
- Fixed an `END NOW` race where an active Queen turn could keep dispatching right after killing workers: `endNow()` now
  marks every in-flight turn stopped, holds thread queues, and clears queued/quota-paused work before killing child
  trees.
- Closing the window while bees are running now shows a one-time tray notice that bees keep working in the background,
  and the tray menu now includes **Stop All Bees & Exit** alongside **Exit Hivemind Desktop**.

**Full-parity autonomous hive controls & polish**
- **`FULL TILT` auto-rework loop:** under `FULL TILT`, if Queen Bee's review finds failures or remaining wave items and
  outputs a follow-up `DISPATCH_PLAN` (with no pending user questions or permission cards), Hivemind now automatically
  dispatches the rework wave (up to 4 rounds) instead of stopping after round 1; `NORMAL` protocol keeps
  review plans suggested-only.
- **Quota-reset auto-resume:** when a `FULL TILT` or `NORMAL` turn pauses because all eligible models hit their cap,
  Hivemind now automatically resumes it right after the provider's quota reset timer wakes up (honoring `WIND DOWN` /
  `END NOW` and `SAVE` locks).
- **Permission cards pause the queue:** pending folder/command permission cards now pause queued chat messages just like
  choice cards, showing a `Waiting for your approval` jump bar above the composer and resuming automatically once
  answered.
- **Auto-loaded skills:** Queen Bee's context now includes each enabled skill's exact `SKILL.md` path so she reads
  relevant skills automatically before planning and copies key checklists into worker briefs.
- **Multi-folder projects (`extraFolders`):** projects can now attach companion folders (e.g. a separate notes/plan
  folder or second repo) in **Project settings** (`POST /api/projects/:id/update` / `PATCH /api/projects/:id`), granting
  Queen Bee and workers automatic access without per-chat permission prompts and discovering `planned.md` across them.
- **Instant background patterns & images:** picking any surface pattern or uploading a custom background image while
  panel opacity is solid (≥98 %) now automatically adjusts panel opacity to 84 % so the background shows immediately
  in one click (restoring 100 % when switching back to Solid).

**Sparking system tray icon while the hive is active**
- Whenever Queen Bee or any worker bee is running, the Windows system tray icon crackles with rapid electric
  blue-white lightning sparks (matching the launch splash screen) and updates its tooltip with live hive activity; when
  idle, it returns immediately to the honey-gold hex icon with 0 % CPU usage.

**Refreshed GitHub README showcase**
- Regenerated all synthetic full-window README screenshots (`01`–`08`, zero personal traces) showcasing the merged
  `Projects & Threads` sidebar, slim two-group `Model Controls`, Queen Bee clickable choice cards, dockable `Plan`
  checklist, built-in `Browser`, and electric blue-white lightning splash screen.

## v1.2.23

**Interactive native terminal for CLI sign-in (`POST /api/setup/signin`)**
- Clicking **Sign in** in the `Sign in needed` bar, Installer setup bar, or Model Controls footer now opens a real
  native interactive terminal window (real TTY) instead of the piped built-in CLI Terminal tab, fixing TUI-only
  sign-in flows such as **Qwen Code** (which refuses non-TTY piped mode) and **OpenCode**.
- Fixed the sign-in commands for **Claude Code** (`claude auth login`) and **GitHub Copilot** (`copilot login`),
  alongside **Codex** (`codex login`), **Antigravity** (`agy login`), **Qwen Code** (`qwen`), and **OpenCode**
  (`opencode auth login`).
- On Windows, npm `.cmd` shims resolve directly to `node <script>` and run via a static environment-variable wrapper
  (zero shell interpolation, bypasses PowerShell `.ps1` script-execution blocks), and closing the sign-in window
  automatically re-checks sign-in status so the model card unlocks with zero extra clicks.

**Crisp, concise Queen Bee replies by default**
- Added a concrete default brevity budget to Queen Bee's fresh and resumed turn contracts (`server/orchestrator.mjs`):
  3–6 short bullets (~40–120 words total), one crisp line per bullet, leading with the outcome and next step, with no
  multi-heading status essays unless the user explicitly asks for full detail.
- User rules (`rules.md`) and explicit requests for deeper detail continue to override the default whenever needed.

## v1.2.22

**Sign-in prompts for installed CLIs that are not signed in**
- An installed CLI that is not signed in (Claude Code, Codex, Antigravity, Qwen Code, GitHub Copilot) no longer shows
  up as a model card. Routing, Smart Capability Routing and the Code Review pickers skip it until you sign in.
- A **Sign in needed** bar appears above the chat with one chip per waiting CLI. **Sign in · `<cmd>`** opens the CLI
  Terminal ready to sign in, **×** hides the reminder for that CLI, and **Recheck** checks every CLI again right away.
  The bar shows up even if you dismissed the first-launch installer bar. When no CLI is waiting, the installer bar
  works as before.
- The Model Controls footer gets a clickable amber **Sign in: <CLI>** button. It opens the sign-in terminal and turns
  that CLI's reminder back on if you hid it.
- When a run fails with a sign-in error (for example "not logged in" or "401 Unauthorized"), Hivemind marks that CLI as
  waiting on sign-in and the bar appears straight away. Closing a CLI Terminal session checks again, so signing in from
  the built-in terminal brings the model card back with no extra clicks. **Recheck** (`POST /api/setup/recheck`) does
  the same on demand.
- These checks only test whether something is present: a non-empty sign-in environment variable, a CLI's own login
  file, or a live usage reading. Hivemind never reads, parses, logs or returns credential or token contents.
- Hidden reminders are saved in `settings.mutedSignInClis`.

**Built-in interactive Browser (Browser tab)**
- A new dockable **Browser** stage tab (saved layouts get it once, next to the Terminal) streams a real hidden
  Chrome / Edge / Brave page over the DevTools protocol: click, drag, scroll, type and paste straight into the page,
  with Back / Forward / Reload, an address bar, quick-launch chips, **To Chat** (PNG screenshot into the composer),
  **Annotate** (screenshot opened in the Side Panel sketch & comment studio), an **open in your own browser** button and
  **Stop**. Right-click a web link in chat → **Open in Built-in Browser**.
- Every model can browse: a message like "open http://localhost:3000 in the browser", "browse https://example.com" or
  "preview localhost:5173" opens the page first, then Queen Bee or the Direct model gets its title, visible text,
  links, console errors and a screenshot (YouTube links still route to the `youtube` capability).
- Safe by default: zero new dependencies, Chrome starts only on the first navigate (0 CPU / RAM before that), runs
  headless and hidden with its own profile in `<data>/browser-profile`, streams frames only while the Browser tab is
  visible, and is killed when Hivemind closes. Only `http:` / `https:` URLs open, and Hivemind's own API port is
  blocked on every loopback address — before navigation and inside the browser (redirects, `fetch()`, popups).
- New token-protected endpoints: `GET /api/browser/status`, `GET /api/browser/stream` (SSE), and
  `POST /api/browser/{navigate,nav,viewport,input,screenshot,snapshot,close}`.

## v1.2.21

**Aider and OpenCode stay hidden until they have an API key**
- Aider and OpenCode are bring-your-own-key tools. When one is installed but has no key, it no longer shows up as a
  model card in **Budget, BYOK & Local**, and Smart Capability Routing, Code Review pickers and auto-routing skip it.
- A key counts as set up when Hivemind's own key store has an OpenAI or Anthropic key, when a standard LLM key
  environment variable is set (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY` and others), or when the
  tool's own config or auth file exists (`~/.aider.conf.yml`, `~/.local/share/opencode/auth.json` and similar). These
  checks only test whether something is present. Hivemind never reads, logs or returns a key's value.
- Once a key is found, the card appears on its own. Saving or clearing a key in Settings refreshes the cards right away.
- The note under the cards now separates the two cases, for example "+2 not installed · 2 need API key", and its
  tooltip lists the names.

**Refreshed Welcome & Quick Tour**
- Updated the Welcome card and all 6 interactive spotlight steps (`web/quick_tour.js`) to cover per-task routing
  (Queen Bee planning/reviews, Local/Budget for light tasks, drag order + BURN/NORMAL/SAVE pace rules for coding,
  Smart Capability Routing & model pickers), two-group Model Controls with hidden unconfigured BYOK tools, the slim
  icon rail sidebar, full-window image click + `Annotate` sketch/comment pins, `Tab`-to-accept ghost prompt
  suggestions, and the chat turn scrubber.

## v1.2.20

**Slimline model controls in two groups**
- LIVE READS now splits the model cards into **Quota models** (Google Claude, Claude Opus, Codex Astra, Google Gemini,
  Queen Fable and anything that reports 7d / 5h usage) and **Budget, BYOK & Local** (Copilot, Qwen Code, Aider,
  OpenCode, Ollama, LM Studio and custom local servers), each under a thin divider.
- Quota cards are about half as tall: the name and the BURN / NORMAL / SAVE pill share the top row, with slim 7d and
  5h bars below. Budget, BYOK & Local cards are a single slim row with no empty 7d / 5h lines. The tier moved into the
  card tooltip, and long names end in an ellipsis instead of wrapping.
- The `#n` badge is still each model's real priority rank. Dragging a card reorders it within its own group only, so
  a card never jumps between groups. Everything else about the v1.2.18 pointer drag is unchanged.
- "+N not installed" is now a one-line muted note under the cards.

## v1.2.19

**Only the open chat is highlighted in the sidebar**
- A project folder now turns gold only when the open chat belongs to it, or when you just clicked the project and no
  chat is open yet. Viewing an imported chat (Antigravity, Claude Code, GPT / Codex) or a loose Hivemind chat
  highlights only that chat row. The top-bar project pill still shows the active workspace folder.

**Model-aware Auto context limit and Claude Code's presets**
- The Auto-compact presets now match Claude Code: **Auto**, **1M**, **500K**, **400K** and **300K**. 200K is gone. A
  saved 200K threshold loads as 300K, so older settings never break.
- **Auto** now follows the model the chat talks to: 1M for Gemini 4 and 400K for Claude, Fable, Antigravity Claude,
  Codex and default chats. The Context popover shows the resolved value, for example `Auto (400K)` or `Auto (1M)`.
- The context percentage never goes above 100 %. A chat that mixes imported history with new Hivemind turns estimates
  only the recent messages Hivemind actually sends, not the whole archive.

**Calm "Synced" pill for untouched imported chats**
- An imported chat that nobody has answered in Hivemind yet shows a muted **Synced** pill instead of a red `101%`
  ring. The tooltip names the CLI, for example "Synced archive from Claude Code — context starts fresh if you reply or copy into a project".
  Clicking it explains that the chat is a synced archive and still lets you change the Auto-compact threshold.

**Tab-to-accept next prompt suggestions (zero extra AI calls)**
- Queen Bee and Direct model replies can end with a hidden line that suggests your likely next prompt. No extra AI
  call or quota is used: the suggestion rides on the reply you already asked for.
- The suggestion appears as a faint ghost line with a `Tab` badge in the empty chat box. Press `Tab` to fill it in,
  then `Enter` to send it or edit it first. `Esc` dismisses it, and typing or pasting hides it.
- The hidden tag never shows in the chat, not even half-typed while a reply streams. Suggestions are checked (one
  short line, at most 120 characters, no HTML) and cleared as soon as you send a new message. Untouched imported
  chats never get one.
- Turn it off in **Settings → Smart Capability Routing → Tab-to-accept next prompt suggestions**.

## v1.2.18

**Drag model cards to reorder them**
- Model cards in **Model Controls** now move with a pointer drag. The card lifts into a floating copy that follows the
  pointer, and a bright drop-position bar shows exactly where it will land, across rows and in the gaps between cards.
- Dragging is smooth and synced to the screen's frame rate. Live redraws pause while you drag, so the cards never jump
  under the pointer. Hover tooltips are hidden while a card is lifted.
- `Esc`, a right-click, or leaving the window cancels the drag and puts the card back. A right-click cancel no longer
  opens a context menu on top of the card.

**One merged Projects & Threads panel**
- The separate **Projects** panel and the **Threads** list are now one **Projects & Threads** panel. Saved layouts
  that still contain the old Projects pane are migrated automatically.
- Projects are expandable folders inside the **Hivemind** group. Each native thread shows up exactly once: inside its
  project's folder, or loose under the folders if it has no project.
- A slim **IMPORTED CHATS** divider separates your Hivemind chats from the chats imported from other CLIs.
- Every thread row has a folder icon. One click moves a native thread into a project, or copies an imported CLI
  thread into one.
- The **New project** button sits in the panel's top row, next to **+ New chat** and **↓ Import**.
- The `Ctrl+Alt+1` to `Ctrl+Alt+6` panel shortcuts shifted by one slot, because the Projects slot is gone:
  `1` Projects & Threads, `2` Bees, `3` Live Usage, `4` Model Controls, `5` System Metrics, `6` Protocol & Wave.

**Sketch and comment on images in the Side Panel**
- The full-window image viewer has a small **Annotate** pill next to `×`. Right-clicking a chat image also offers
  **Annotate / Sketch in side panel**.
- Draw on the image with Pen, Arrow and Box tools in 4 ink colors, and drop numbered comment pins with a note on each.
  Undo and Clear are one click away.
- Each annotated image becomes a single queued chip in the chat box. On **Send**, Hivemind flattens the sketch into one
  PNG and adds the numbered comments as text, so the model sees both.

**Smart Capability Routing**
- Some messages need a tool only certain models have. Hivemind now notices these and routes them to a model that has
  the tool, across all 11 seats (Fable, Claude Code, Google Claude and Gemini via Antigravity, Codex, GitHub Copilot,
  Qwen Code, Aider, OpenCode, Ollama and LM Studio) plus your custom local servers.
- Features only one CLI has route automatically, with no question asked. Local video and audio files and YouTube links
  go to Gemini through Antigravity (`agy`).
- When 2 or more installed models fit the job, an inline picker card above the chat box asks which one to use. This
  covers Image Generation, Web / Deep Research, PDF Analysis, Interactive Charts and Code Review. Tick **Remember my
  choice** to skip the question next time, pick **Just use normal chat**, or press `Esc` to cancel and keep your text.
- A model set to **SAVE** is never used without asking you first.
- Slash commands and a pinned model always win over routing. Routed messages show a small `Routed to …` pill.
- A new **Settings → Smart Capability Routing** section has the on/off switch and lists your remembered choices,
  each with a reset button.
- Network use: routing a YouTube link makes Hivemind fetch the video's public title, channel and captions from
  `www.youtube.com` (and nothing else). The optional OpenAI and Gemini Image API options contact `api.openai.com` or
  `generativelanguage.googleapis.com` only if you configure an API key for them.

**High-voltage Tesla lightning inside the splash hive**
- The electric flashes are now unmistakably electric blue: a deep royal-blue and indigo-violet ionized corona, vivid
  electric-blue plasma and a blinding white-hot core, replacing the old pale cyan. They used
  to look white because they were screen-blended over the golden hive, and blue screened over gold adds up to pure
  white. Arcs, hole flares, sparks and seam crackles now draw on their own layer with normal blending. The burst wash,
  the aura behind the hive and the floor streaks switched to the same royal-blue palette.
- Each burst sparks 3 to 5 random holes. Bold jagged lightning arcs with 2 to 4 side-branches jump from each sparking
  hole to neighboring holes, chaining and branching, snapping hole to hole in fast 10 to 32 ms hops. About a third of
  the bursts that reach a lower hole also snap a branching arc down onto the cable bundle under the hive.
- Sparks are crisp white-hot pinpoints with royal-blue tails that curve slightly downward as they fly.
- It now feels like real crackling lightning, not a blue lamp fading on and off. Every strike is a hard strobe: it snaps
  to full brightness on the very first frame, holds 25 to 45 ms, dips hard to 5 to 18 %, then a restrike slams back to
  85 to 100 %, sometimes a third quick snap, and finally drops to dark in 45 to 80 ms. A whole strike is over in under
  300 ms. The bolts reshape every 16 to 22 ms with sharper kinks and micro-branches, sparks spit out faster and die in
  110 to 220 ms, and the blue core wash and aura snap on and off in the same frame with no fade.
- Strikes come in rapid-fire flurries of 2 or 3 within about half a second, then a short 0.5 to 1.1 s honey-gold
  breath before the next flurry, so there is never a steady metronome beat.
- Every burst flashes the whole inner hive: all 9 seams between the layers crackle along their real stepped `\___/` hex
  grooves (outer corners high, front face low, measured on the hive artwork). Instead of one smooth glowing bar, each
  seam breaks into uneven plasma pockets and tiny arcs that jump to new spots every frame. Seams right beside the
  sparking holes flash at full power and the others cascade from 80 % to 40 %. A soft blue aura pulses
  behind the hive, and crisp blue streaks flash on the glossy floor tiles.
- Whiter, hotter electricity: the bolts now carry a fat 2.4 px white-hot plasma core (1.4 px on branches) framed tightly
  by crisp electric blue, the sparking holes burn white at the center, and the sparks are brighter white pinpoints.
- On every strike the electric blue-white briefly overpowers the honey-gold across the WHOLE hive: the golden glow
  behind and over the hive ducks to 12 %, and all 9 seams (outer-left, front and outer-right faces) plus all 26 holes
  flood with bright blue-white light, with white-hot crackle still jittering along the seams. The aura around the
  tower and the glossy floor below light up blue-white too. The instant the strike ends, it all snaps back to gold.
- Between bursts the breathing glow, dripping honey and floor reflection stay warm honey-gold.

**Full-window image viewer**
- Clicking any image in chat now opens it in a full-window image viewer that fills the Hivemind window over a dimmed,
  softly blurred backdrop: image links like `[shot.png](file:///...)`, uploaded and pasted thumbnails, and imported
  image previews. Image links used to open in the Side Preview, squeezing the chat.
- The image scales to fill the window. Close it with the small semi-translucent `×` in the top-right corner, `Esc`, or a
  click on the dimmed backdrop.
- Right-click on a chat image still offers Open in File Explorer, Open in Default app, Copy path and Open in Side Panel.
  Other local file links keep opening as before.
- `.bmp` and `.svg` image links now open in the viewer too. SVGs are shown with scripts blocked.

**Streamlined installer**
- Installing over an existing Hivemind Desktop (older, same or newer version) no longer shows the redundant "Already
  Installed" maintenance page. It goes straight to an in-place update that keeps your routing priorities and never
  touches your data folder. You can still uninstall any time from Windows Settings > Apps.
- The installer moves on by itself once the progress bar completes, so there is no extra `Next >` click before the
  CLI selector, Chat Import and Finish pages.

**Fixes**
- The thread sidebar no longer redraws itself on every background update. Since v1.2.17 the group header badges got a
  new internal id on every render, so an unchanged thread list never looked unchanged.
- **Edit & Resend** clears the `Routed to …` pill, so a resent message answered by Queen Bee or the thread's own
  model no longer shows a stale route.
- Pressing `Enter` twice while a message is still being checked or a YouTube link is being looked up no longer sends
  it twice.
- Files attached while the model picker card is open stay in the chat box instead of being silently dropped.
  Switching to another thread or project closes an open picker card.
- YouTube lookups now read at most 64 KB of video details, 2 MB of the watch page and 512 KB of captions. Triple
  backticks inside a transcript are broken up, so caption text can't escape its quoted block in the prompt.

## v1.2.17

**Collapsible Hivemind thread group**
- Your own Hivemind chats now sit in a collapsible `Hivemind (N)` group at the top of the Threads list, with a
  honey-gold hexagon badge, just like the Antigravity, Claude Code and GPT / Codex import groups.
- The group is expanded by default and remembers whether you collapsed it. It only appears when the current view has
  at least one Hivemind chat. Pins, selection, right-click menus and the docked strip work as before.

**Full-monitor, click-through splash**
- The transparent splash now covers the whole primary monitor at its real resolution, so bees fly in from the true
  screen edges and the golden glow never touches a window border. The hive itself stays at its crisp native size,
  centered, with the loading bar below it.
- Bees speed up on wide and ultrawide screens (2560 x 1440, 5120 x 1440) so every trip stays lively.
- Clicks pass straight through the splash to the desktop while Hivemind Desktop starts. If startup fails, the splash
  becomes clickable again so the Quit button works.

## v1.2.16

**Splash glow without hard edges**
- The transparent splash window is now 1240 x 860 (it was 960 x 620), so the golden glow has ~135 px of clear space
  above the hive and ~350 px at the sides. The top of the halo is no longer sliced off by the window edge.
- Removed the faint horizontal line just above the top of the hive. Two glow layers were cut off by their own boxes.
  Every splash glow now fades to fully transparent well inside its own box, and the glow is wider and softer.
- On a monitor too small for the larger splash, the window shrinks to fit the work area and the glow tightens with it.

**Hivemind Desktop always shows in the Windows 10 taskbar and Alt+Tab**
- The main window is shown hidden at first so it can be revealed smoothly, and Windows 10 sometimes missed it.
  The taskbar icon then wasn't lit up and Alt+Tab didn't list it. After the reveal, the main window now re-announces
  itself (still covered, so nothing flickers) and registers with the taskbar directly.
- The same registration also runs after the splash closes, when restoring from the tray, and when a second launch
  brings back the window that is already running.

## v1.2.15

**Live Folder Sync no longer copies Queen Bee's own sessions into your chats**
- Queen Bee, her bees and Direct chats run Claude Code / Codex, which save their own session logs in the same folders
  Live Folder Sync watches. Those logs were imported back as "Claude Code" chats, so every Queen reply showed up twice:
  once normally and once as a huge raw prompt (the 15 to 99 KB "Queen Bee context") plus a raw `REPLY_TO_USER:` /
  `DISPATCH_PLAN:` block.
- Hivemind's own sessions are now recognised and skipped: by their first prompt, by their raw protocol replies, and by
  the session ids Hivemind keeps on its threads and bees. They are hidden in the Import list too.
- When Queen Bee continues an imported Claude Code or Codex chat, only the real turns are synced back, never her raw
  prompt or raw reply.
- A one-time cleanup removes the copies that already leaked in. `state.json` is backed up first
  (`state.json.queen-clean-v4.bak`). Only imported messages are ever removed: your own messages, chats that merely
  quote `REPLY_TO_USER:`, Queen Bee's real replies, projects and settings are never touched. A leaked prompt is removed
  together with its partial or stopped reply, so Live Folder Sync never gets stuck on that chat.

**Context no longer jumps from 40 % to 90 % in one turn**
- When Queen Bee continues her session, she now gets a short update (protocol, live usage, active bees) instead of the
  full ~15 KB briefing again. Your rules and skills are only re-sent when they changed.
- Bee results sent to her for review are trimmed to a short digest per bee (the start and the end of its output, about
  12 KB for the whole batch at most, headings included) instead of 70 to 99 KB of raw logs. The full output stays on
  each bee. A fresh Queen session never pastes raw bee output either: bee lines in its recent history are clipped.
- After the bees finish, Queen Bee writes exactly one short sign-off. A follow-up plan in that sign-off is never started
  on its own, so she can't loop.
- Her replies are now asked to be short, direct and easy to scan.

**Your own rules, for Queen Bee and every bee**
- New **Settings > User Rules**: edit Hivemind's own global rules file (`rules.md` in Hivemind's data folder), or click
  **Import from Antigravity / Claude / Codex** to copy in your global `GEMINI.md`, `CLAUDE.md` and `AGENTS.md` (read only,
  repeated paragraphs are skipped).
- Queen Bee now gets the actual text of your enabled rules (Hivemind rules first, then Antigravity, Claude Code, Codex
  and the project's `AGENTS.md` / `CLAUDE.md`, up to about 10 KB). Bees and Direct chats get a shorter copy. Before, she
  only saw the file names. Repeated `---` dividers and code fences inside a rules file are kept.

**Permission cards instead of silent failures**
- When something you asked for is blocked by one of Hivemind's own switches, a card now appears in the chat with
  **Allow once**, **Always allow** (or **Enable & continue**) and **Deny**:
  - web search is off but your request needs the web,
  - END NOW or WIND DOWN kept the planned bees from starting,
  - you named a folder outside the project,
  - the chat is Read-Only but Queen Bee planned work.
- Allowing opens only that switch (web search, protocol back to Normal, read-only access to that one folder, or Request
  Review mode, where you still approve every plan) and retries your request. Nothing else is ever unlocked.
- A folder card can never open a drive root, a network share, your home folder, Windows / Program Files / ProgramData,
  AppData, `.ssh` / `.aws` / `.gnupg` / `.kube`, or Hivemind's own data folder.

**Chat controls**
- Stop on a bee and the Stop button in the chat box stop it with one click, and a stopped bee never starts again.
- **Send now** and **Alt+Enter** send right away (also in split-out chat panes; AltGr typing never does); queued
  messages still go out in order.
- Bees have short names like "Login fix" or "Fix bee 2" instead of long ids.
- Pasted images open full-window. New bees default to medium effort. Start / Pause shows the right word. Split-out chat
  panes show the live thinking indicator.

**Fixes**
- Claude usage now reads every window Claude reports (weekly and 5-hour) instead of only one.
- Hivemind always shows in the Windows 10 taskbar and Alt+Tab after the start-up animation, from the tray, and when you
  launch it a second time.
- Scheduled tasks that were missed while the app was closed now always start the full gap apart, even on a busy PC.

## v1.2.14

**Web search and Deep research now really reach the web**
- Queen Bee can search the web and open web pages herself when you send a message with **Web search** or
  **Deep research** switched on in the `+` menu. Before, those two switches only added a sentence to the prompt:
  Queen Bee had no web tools at all, so she could never look anything up, whatever you asked.
- The same goes for read-only bees she sends out for that message, and for a Direct model chat with a Claude model in
  Read-Only or Request Review mode. Bees that are allowed to edit files could already use the web and are unchanged.
- Web access is per message, on purpose. Queen Bee can read your project files, so she only gets the web when you
  switch it on for that message. A message sent without either switch works exactly as before.
- This applies to Claude Code models (Queen Bee is one). Codex and Antigravity bees are unchanged.

## v1.2.13

**Snappy divider dragging again, even in huge chats**
- Dragging any divider line (between panes, the Side Preview edge, or the line above the chat box) is smooth again,
  even with a 500-message chat, an open Side Preview and live System Metrics. In a heavy workspace the Side Preview edge
  went from about 0.1 to about 70 frames per second, the pane dividers from about 11 to about 70, and the slowest frame
  of a drag fell from up to 9 seconds to under 40 ms.
- Each divider now reads its sizes once when you press it, and updates at most once per screen refresh. Fast gaming
  mice that report hundreds of moves per second no longer cause extra work. Releasing the mouse always applies the
  exact final position.
- Chat messages that are scrolled out of view are skipped when the layout is worked out, so resizing or scrolling only
  works on the few messages you can see. Clicking a Turn Scrubber mark still lands exactly on that turn, and opening a
  chat still scrolls all the way to the newest message.
- While you drag, background updates (new messages, usage, metrics, Bees) wait and then show up all at once when you let
  go. Panels whose content didn't change are no longer rebuilt on every update. Charts and visualizations inside the
  chat can no longer grab the mouse halfway through a drag.
- Clicking a Turn Scrubber mark far away in a long chat now lands on that turn quickly and exactly. A long jump goes
  straight to just before the turn and glides the last stretch, instead of crawling for several seconds and sometimes
  stopping thousands of pixels short.

**Replies appear right away, and you can see Queen Bee working**
- A reply now shows up the moment it's ready. Before, "thinking…" disappeared first and the reply only appeared after
  the app had re-downloaded the whole workspace. That download also waited for a fresh usage check from the
  Antigravity CLI, which takes about 3 seconds, so there was a gap with nothing on screen after almost every reply.
  The usage check now runs in the background and never holds up the chat.
- "Queen Bee is thinking" is now a live indicator: three pulsing dots, a timer that counts up, and a line showing what
  she's doing right now, for example "Reading …/web/app.js" or "Searching refreshSoon". It stays on screen until the
  reply is actually visible. Direct model chats get the same indicator.
- Long chats redraw faster: a message's formatting is worked out once and reused, instead of on every update.

**Fix: the context meter no longer jumps to ~90% after a turn where Queen Bee used tools**
- When Queen Bee reads or searches files, one reply is made of several model calls, and the CLI reports the tokens of
  all of them added together. The context meter treated that total as the size of the conversation, so a chat at about
  45K tokens could suddenly read as 380K (95%), which could also start auto-compact far too early. The meter now uses
  the size of the last call, which is the real conversation size. The usage pill under a reply still shows the turn's
  full totals. A reply stored by an older version keeps its old number until the next Queen Bee reply in that chat.

## v1.2.12

**Whisper-quiet startup sound**
- The splash screen's hive hum is now about 75% quieter again, down to a barely-there background whisper. A custom
  buzz clip (see the FAQ) is lowered by a similar amount.
- Fixed the audio gain staging: the volume fader now sits after the sound's compressor, so the compressor's automatic
  make-up gain can no longer push the startup sound louder than intended.

## v1.2.11

**Quieter startup sound**
- The splash screen's hive sound now plays about 70% quieter, so it stays a soft, gentle background hum. Close bee
  flybys were trimmed a little too, so they blend into the hum instead of jumping out above it. The layered colony
  hum, left/right panning, Doppler pitch sweep and smooth fade-in/fade-out are unchanged. A custom buzz clip
  (see the FAQ) is lowered by the same amount.

**Shows as "Hivemind Desktop" in the Windows Volume Mixer**
- Sound from the app (splash, voice, read-aloud) used to appear in the Windows Volume Mixer and EarTrumpet as
  "msedgewebview2" with the generic WebView2 icon. It now shows as "Hivemind Desktop" with the honey-gold hexagon
  icon. Only Hivemind Desktop's own audio is renamed; other apps that use WebView2 are never touched.

## v1.2.10

**New: Chat Turn Scrubber (a quick way to jump through chat history)**
- A slim vertical rail now sits in the empty left margin of the chat. Each of your prompts, together with its reply,
  counts as one turn. Turns near where you're reading show as dots, and older turns fold into small ticks with a `^` at
  the top that jumps to the first turn. That keeps even a 500-turn chat to at most 28 marks. The turn you're reading
  glows, and the latest turn is always the bottom dot.
- Hover over a mark, or drag along the rail, to see a preview card: your prompt, a 3-line summary of the reply,
  "N of Total" and the time. Click a mark to scroll smoothly to that turn, which briefly lights up.
- The rail hides itself when the chat is too narrow, when Side Preview takes up the margin, or when a chat has fewer
  than 2 turns, so it never covers your messages. Clicking or dragging on it never moves the panel, and it works with
  all 4 styles in both dark and light themes.

**Fix: dragging a divider line no longer moves the panel or leaves a stuck resize cursor**
- **Divider lines only resize now.** Dragging the edge of the Side Preview panel inside Chat could pick up the whole
  Chat pane instead and show the docking overlay (for example "Chat → Dock Right of Chat"). The divider is an empty
  strip with no text, so it was treated like empty panel space, which you can drag to move a panel. Every divider
  (the Side Preview edge, the line above the chat box and the lines between panes) is now explicitly excluded from
  panel moves, press-and-hold moves and Alt+drag. As an extra safeguard, anything that shows a resize cursor can
  never start a panel move.
- **The resize cursor no longer gets stuck.** After a divider drag was taken over, or the window lost focus
  mid-drag, the double-arrow resize cursor could stay on screen until the app was restarted. Every divider now ends
  its drag the same way, whether you release the mouse, the drag is cancelled, the window loses focus or you
  press Esc, and the normal cursor always comes back. Starting or ending a panel move also clears any leftover
  resize cursor.
- **Guarded by new tests.** New tests drag each kind of divider in a real headless browser. They check that the
  panel resizes, that the docking overlay never appears and that the cursor is restored on release, focus loss
  and Esc.

## v1.2.9

**Hotfix: the window no longer stays blank on startup**
- **Fixed a startup crash.** In v1.2.8 the main window could open with only the title bar and nothing below it. The
  user interface stopped loading with `ReferenceError: Cannot access 'IN_SHELL' before initialization`: the new
  Live Folder Sync **Browse…** button checked whether it runs inside the desktop app before that setting existed.
  The desktop-app settings are now set up first, before anything else on the page runs.
- **Guarded by new checks.** A static check now scans every web UI file for code that reads a setting before it's
  defined, and a new test starts the full app in a real headless browser (exactly as the desktop app loads it) and
  fails on any error, a cover left over the page or a missing panel.

**New startup: your window assembles itself as a honeycomb jigsaw**
- **Your real window, piece by piece.** While the splash is up, Hivemind draws your actual window (sidebar, chats,
  usage bars, theme) without showing it yet and takes an exact copy of it. That copy is cut into hexagonal
  honeycomb pieces. Each piece flies in over your desktop from its own direction, distance and angle, at its own
  time and speed, and snaps into its exact spot with a short golden glint. Your desktop shows through the gaps
  until the last piece lands.
- **No jump at the end.** Once the jigsaw is complete, the real window appears underneath it at exactly the same
  position and size, and the jigsaw disappears. The copy is kept in memory only and is never saved to disk.
- **Normal window behaviour is untouched.** The jigsaw runs in a separate, temporary transparent window. The main
  window stays a normal window, so Aero Snap, the window shadow, resizing and Mica keep working as before.
- **Never stuck.** If you've turned on reduced motion in Windows, or the copy can't be taken, the window simply
  appears straight away. The old dark cover over the page (the v1.2.7 honeycomb reveal) is gone, so nothing can
  block or blank the window any more.
- **Softer splash sound.** The bee hum on the splash screen now plays at about a third of its previous volume,
  with a gentler top end: still a dense, warm hive hum with bees flying past, just lighter.

## v1.2.8

**Live Folder Sync: imported chats stay up to date on their own**
- **New chats and replies appear automatically.** Once you've brought chats in from Claude Code, Codex or
  Antigravity, Hivemind keeps watching those folders. A chat you start or continue in the CLI shows up in the
  sidebar within seconds, and the open chat updates in place without flickering. Charts already on screen don't
  reload.
- **Read-only, as before.** Hivemind only looks at and reads the CLI's session files. It never writes, renames, locks
  or deletes anything in `~/.claude`, `~/.codex` or `~/.gemini`, and it starts no programs to do this.
- **Quick and light.** Hivemind remembers each file's size and last-changed time in `live_sync_index.json` in its
  own data folder. A file is read again only after it actually changes. Checks happen 1.5 seconds after startup,
  every 15 seconds in the background, as soon as Windows reports a change in a watched folder, and when you open an
  imported chat.
- **Your changes are kept.** Pins, projects, checkpoints and chats you renamed in Hivemind are never overwritten.
  Replies you added in Hivemind are kept too:
  - Claude Code and Codex: a reply that also reaches the CLI's log isn't shown twice.
  - Antigravity: new turns are added and your Hivemind replies stay where they are.
- **Safe while a reply is running.** A chat that Hivemind is replying in right now is left alone until the reply
  finishes, then synced.
- **Nothing is lost.** If a CLI deletes a session file, the chat stays in Hivemind. If you delete an imported chat
  in Hivemind, sync won't bring it back. The first time a folder is watched, only chats you already imported are
  updated; older chats you never imported stay one click away in **↓ Import**.
- **Controls.** A **Live Folder Sync** section in **Settings → Window, Tray & Startup** and in the **↓ Import**
  window. It has an on/off switch, a switch for each CLI, the watched folder (with **Edit** and, in the desktop app,
  **Browse…**), whether the folder was found, the last sync time and **Sync now**. It's on by default for every CLI
  you've imported chats from.

**Antigravity Catch-Up Handoff**
- **Copy Catch-Up for Antigravity.** Right-click a thread and choose **Copy Catch-Up for Antigravity**. Hivemind saves
  a short catch-up file in the `handoff` folder of its own data folder and copies a one-line prompt ("Catch up on what we
  worked on in Hivemind Desktop by reading: …"). Paste the prompt into Antigravity.
  - For an imported chat, the file lists only the turns that happened in Hivemind, not the history Antigravity already
    has. Each turn shows the time, who wrote it (you, Queen Bee or the model), the message, attached images, file
    changes (+added / -removed) and short tool steps. It keeps the 120 newest turns and stays around 120 KB or less.
  - It updates by itself after every new Hivemind turn on an imported Antigravity chat. `handoff/latest.json` lists the
    30 newest catch-up files, so Antigravity can find the latest one when you just say "catch up from Hivemind".
  - Hivemind never writes into Antigravity's own folders. File names only use letters, digits, `-` and `_`.

**Installer**
- **Import Chats page fits at every scale.** The note at the bottom of the "Import Chats from Other CLIs" page was
  cut in half when it wrapped onto a second line. The three folder rows are now more compact, and the note has room
  for two full lines above the bottom edge. The text now explains that ticked folders stay live-synced.

## v1.2.7

**Imported Codex and Claude Code chats now look like they do in those apps**
- **Codex charts show up in the chat.** When Codex made a chart or other visualization, it now appears inline, in a
  dark frame under the reply, instead of as raw `visualize{...}` text. The frame sizes itself to the chart. Its header
  has **Open in browser** and **Explorer** buttons, and a short note replaces the frame if the file was deleted.
  - Codex loads its chart code from the internet. Hivemind never lets these files go online, so it draws Codex's
    chart data (leaderboards, bar charts and tables) itself, offline.
  - Inline charts run sandboxed and offline inside Hivemind. Hivemind only shows `.html` files of 512 KB or less
    from Codex's visualizations folder, Antigravity's brain folder or one of your project folders (never a whole
    drive or your entire home folder). Links that point outside those folders are refused. Inside Hivemind a chart
    can't reach the network, navigate away or touch the rest of the app. Choosing **Open in browser** opens the local
    file in your default browser, where the browser's own rules apply.
- **Pasted screenshots are real images.** Images you pasted into Claude Code or Codex are copied into Hivemind's
  `attachments` folder and shown as large rounded previews above your message, instead of a "Pasted image" label.
  Click one to open it in the side preview. Right-click it to show it in Explorer or copy it. Each picture is saved
  once, however many times you import it. Only real PNG, JPEG, GIF and WebP files of 10 MB or less are kept.
- **"Created 3 files" cards.** A reply that created or edited files ends with a card like Claude Code's. It lists
  each file with the lines added (+41) and removed. A **View changes** row at the bottom shows the totals. Click a
  file name to show it in Explorer.
- **Claude Code replies without the progress chatter.** Short updates Claude wrote before running a tool ("Checking
  the map fix…", "The installer build is running…") now sit in the collapsible **Worked for …** list. Only the real
  answer appears as the reply.
- **One-time refresh after the update.** The first start of v1.2.7 saves a backup of your chats as
  `state.json.import-v3.bak`. It then re-reads imported Claude Code and Codex chats in the background, so they get
  the new display. Chats you continued in Hivemind or pinned are left as they are. So are your projects, your own
  threads, priorities, keybinds and layout.

**Smoother threads and panels**
- **`+ New chat` is always in reach.** A pinned **+ New chat** button and a compact **↓** import button sit at the top
  of **THREADS**, above the scrolling list, so they stay visible however many threads you have. The list also keeps
  its scroll position when it refreshes.
- **New chats name themselves.** A thread still called "New chat" takes its name from your first message.
- **Slimmer panel headers.** Panel headers are borderless and slim (22 px; 20 px compact, 24 px cozy), with a small
  inline **pop-out** button.
- **Move panels by grabbing them.** Click and drag the empty space of a panel or its top label (or `Alt`+drag
  anywhere) to move or dock it right away. Text, buttons, code, diffs, logs and charts are never grabbed, so selecting
  text still works.
- Inline charts no longer flash or reload when the app refreshes in the background, and they never slowly grow taller.

**Two new styles: Codex and Claude Code**
- **Settings › Appearance › Style** now has 4 styles. **Minimalist** (the default) and **Command Center** are
  unchanged. The new ones are:
  - **Codex / GPT:** dark charcoal panels, blue rounded bubbles for your messages, a round blue send button, a
    centered chat column and a rounded chat box.
  - **Claude Code:** warm dark panels, a terracotta accent, softer rounded bubbles with big image previews and a
    rounded chat box.
- Both are only a new look. Every panel, docking, keybinds, the customizer and all Hive features work the same. The
  style changes instantly, without a flash, and stays after a restart. If you picked a color theme other than the
  default, it still applies. With the **Light** theme both styles switch to clean light surfaces with dark, readable
  text, keeping Codex's blue bubbles and Claude's terracotta accent.

**New launch splash and honeycomb window reveal**
- **New splash art.** The launch splash shows a new glowing honey hive, built from stepped hexagonal layers, standing on
  a white tile floor. The background is fully transparent, with no colored fringe around the edges.
- **The splash is alive.** A warm golden glow breathes around the hive. Electric flashes crackle inside it and shine
  out through its holes, and the glossy tile floor reflects the glow and brightens with every flash. Honey drops form
  at the hive's spouts, run down into the pools on the floor with small ripples, and keep dripping below the floor.
  Pixel bees dart in and out of the holes from every edge of the window.
- **A hive you can hear.** The single buzz is replaced by a soft hive soundscape: a distant colony hum plus bees
  flying past at different distances, moving between your left and right speakers. Each one rises in pitch as it
  approaches and drops as it passes, like a real fly-by. It fades in and out smoothly, and the mute button still
  silences it. A custom `bee_buzz` sound file still replaces it (see the FAQ).
- **Honeycomb reveal.** When Hivemind is ready, the main window opens behind the splash, and honeycomb cells sweep
  outward from the center, each with a brief golden rim, to uncover your workspace (about 0.7 s). The splash stays
  about 1.6 s longer, then fades out and the main window takes focus. The reveal is skipped if Windows is set to
  reduce animations.
- **Fixed squashed chips in Settings.** The Color Theme, Seasonal Weather and Background Surface options in
  **Settings › Appearance** show as full, readable chips again.
- **Updated screenshots.** All the README screenshots were retaken for v1.2.7, and a splash screenshot was added.
  They show the slimmer panel headers, the pinned **+ New chat** button, an imported Codex chat with its chart,
  pasted screenshot and "Created 3 files" card, and the Codex and Claude Code styles. All of them use made-up demo
  data.

## v1.2.6

**Direct per-thread CLI + model selection**
- The **model** button under the composer is now a grouped, scrollable **CLI → Models** picker. The top option is
  **Queen Bee (Hive Mode)**. Below it, every installed CLI has its own section with its color badge and models:
  - **Claude Code:** Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 4.5
  - **Codex CLI:** GPT-6.2 Astra, GPT-6.2 Sol, GPT-5.4, o4-mini
  - **Antigravity:** Claude Opus 5.5, Claude Sonnet 5.5, Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen
  - **GitHub Copilot:** its default model plus Claude Sonnet 5.5, Claude Opus 5.5, GPT-6.2 Sol, GPT-6.2 Astra and
    GPT-5.3 Codex
  - **Qwen Code:** its default model, Qwen3 Coder Plus and Qwen3 Coder Flash
  - **Aider / OpenCode:** their default model
  - **Local models:** every model that Ollama, LM Studio or a custom local server reports right now
- Picking a model pins it to that thread. The button keeps showing it (for example **Sonnet 5.5 · Med**) on every
  turn, and it doesn't switch back to Queen Bee after you send. Picking **Queen Bee** unpins it. New threads and
  imported chats start in Queen Bee mode, and you can switch any thread at any time.
- The **Low / Med / High / Extra** row sets the pinned model's effort. Effort levels that a model doesn't support are
  greyed out.
- A pinned model answers directly, without Queen Bee, so no Queen Bee tokens are used. It runs even when that seat is
  set to SAVE, because you picked it yourself.
- Direct chats keep the Hive safety rules:
  - **Visible and stoppable:** each reply appears under **Buzzing Now** with a **Direct** tag, the model name and a
    Stop button.
  - **Safety limits:** **End Now**, the worker-slot limit and the hardware guards apply.
  - **Permissions:** in Read-Only mode, direct Claude runs get no MCP servers at all. In Request Review mode, direct
    models answer read-only.
  - **Undo:** per-turn checkpoints with **Undo changes** work for direct replies.
  - **Message queue:** a message sent while a reply is running waits in the thread's queue.
  - **Usage:** real token and cost usage is recorded, along with **Worked for …**.
- **Session continuity:** each direct CLI resumes its own native session for the thread (`--resume`). A Claude
  session is never resumed by Codex or by Queen Bee, or the other way round. When you switch back to Queen Bee, she
  starts a fresh session that includes the recent thread history, so she sees what the direct model said.
- One-shot slash commands (`/o`, `/a`, `/g`, `/n`, `/q`, `/c`, `/l`, `/f`) still apply only to the message they're
  typed in and don't change the pinned model. **Draft to notes.md** uses the pinned model when no slash command is
  typed.
- New `PATCH /api/threads/:id` endpoint. `/api/state` now includes `modelCatalog`. Model IDs are checked against the
  live catalog and a strict allow-list, and a model ID can never start with `-`.
- **Aider and OpenCode** have no read-only switch, so they don't run in Read-Only or Request Review mode, or for
  Deep Research and Draft to notes.md. The bee is marked blocked and the reply asks you to switch the thread to Turbo
  or pick another model.
- **Scheduled tasks** on a pinned thread always go through Queen Bee and the SAVE lock. They never run the pinned
  model unattended.
- **Hand off notes.md to Queen** always reaches Queen Bee, even on a pinned thread.
- **Draft to notes.md** with a model that has no effort control (such as Haiku 4.5) passes no effort flag.
- **Voice:** a Voice thread pinned to a model returns that model's reply.
- Custom local endpoints whose ID can't be pinned are left out of the picker.
- The live reply card shows the model's name instead of an internal worker ID.

## v1.2.5

**Queen Bee sees your other threads**
- Queen Bee's context now includes a short, read-only list of your 25 newest threads (native chats and chats imported
  from Claude Code, Codex and Antigravity). Each entry has the title, source CLI, message count, last-updated date and
  thread ID. Only titles and metadata are included, never message text, so the prompt stays small.
- Queen Bee is told that she has read-only access to the active project folder, and that you can attach any earlier
  thread with **@** or the **+** menu. She can also ask which thread you mean.
- A thread that isn't in a project now uses the active project's folder, so Queen Bee always runs in a real project path.

**Cleaner panels and menus**
- The BEES panel always labels the Queen card **Queen Bee**, never an internal ID.
- Turning **System Metrics** off removes the Metrics panel from the layout, and the panels next to it fill the space.
  Turning it on again puts the panel back where it was and restarts live sampling.
- The white browser menu (Back / Refresh / Save as / Print) no longer appears anywhere in the app. Text boxes and
  selected text get a dark **Cut / Copy / Paste / Select All** menu. Right-clicking anywhere inside a panel opens the
  same panel menu as its tab. Right-clicking a thread, message, link or bee card opens that item's menu, which now
  includes a **Panel ›** submenu. Right-clicking the top bar opens Layout Editor, Lock Layout, Quick Search, Settings
  and Exit.
- Right-clicking a divider line opens: **Expand / Shrink <pane>** (10 % at a time), **Split Evenly (50 / 50)**,
  **Dock <pane> Closed** for the pane on either side, **Swap Neighbours**, **Lock Layout**, **Visual Layout Editor**
  and **Reset Layout**.

**Centered chat layout**
- The chat and the chat box now share one centered column (up to 820 px wide) with space on both sides. In narrow
  panes the column uses the full width.
- Your messages appear on the right in rounded bubbles. Attached images appear as small square thumbnails above the
  bubble; click one to preview it, or right-click for Explorer, Default app and Copy path.
- Replies appear on the left without a border. A collapsible **Worked for …** line sits above the reply, and a small
  footer below it shows Copy, who answered, and the time.

**Projects and threads**
- Clicking a project in **PROJECTS** (including the one already active) selects it and switches the chat to that
  project's most recent thread. If the project has no threads yet, the chat stays empty and ready for a new one.
  Clicking a project no longer docks, closes or hides any panel, and **Toggle project panes** has been removed.

**Real CLI session continuity**
- Hivemind now saves the real session ID that Claude Code (`session_id`) and Codex (`thread_id`) report for each
  thread. The next Queen Bee turn in that thread resumes it (`--resume <id>` / `codex exec resume <id>`) instead of
  pasting the last 20 messages into a brand-new process. Imported Claude Code and Codex chats resume their original
  session.
- If a session can't be resumed (for example, its file was deleted), the turn is retried once as a fresh session with
  the 20-message handoff, and the new session ID replaces the old one.
- An imported chat that isn't in a project runs in the folder it was recorded in, as long as that folder still exists.

**One Queen Bee turn per thread**
- Sending a message while Queen Bee is still working on that thread no longer starts a second Queen Bee in parallel.
  The message waits in a queue, shown as a small chip above the chat box, and is sent automatically when the current
  turn finishes. Each chip has **Send now**, which stops Queen Bee's current reply and sends this message next, and
  **×** to cancel it.

**Chat power-user pack**
- **Ctrl+V** with an image on the clipboard attaches it right away. You can also drag and drop image or text files
  onto the Chat pane; a dashed border shows where to drop. Both use the same attachment checks as the **+** button.
- **Edit & Resend**: hover over one of your messages and click the pencil button, or right-click it. Edit the text, then click
  **Save & Resend**. Everything after that message is removed, the thread's saved CLI sessions are cleared, and Queen
  Bee answers again from that point.
- **Ctrl+K** now also searches inside message text. Matches show the thread title and a snippet with the match
  highlighted. Choosing one opens the thread and scrolls to that message.
- Replies from Claude Code and Codex now show their real token and cost usage in the footer, for example
  `1.4k in · 620 out · $0.012`. When real usage is available, the Context meter uses it instead of an estimate.

**Parallel bees work in separate git worktrees**
- When two or more bees that can edit files run in parallel on a git project, each one gets its own git worktree on
  a branch named `hmd/<bee>`. The worktrees are stored in the Hivemind data folder, not in your repo, so bees can't
  overwrite each other's files. You can turn this off with **Settings › Account Safety Guards › Isolated git worktrees
  for parallel bees** (it is on by default). Read-only bees and folders that aren't git repos are not affected.
- The Bees and Diffs panels show a worktree badge with **Diff**, **Merge** and **Discard** buttons. Merge asks you
  first. It is refused if your working tree has uncommitted changes, and if the merge would conflict it lists the
  conflicting files and changes nothing. Discard removes the worktree and deletes only its `hmd/*` branch.

**See and undo what changed in a turn**
- Before bees edit files in a git project, Hivemind saves a snapshot of the project. The snapshot uses a temporary
  index, so your HEAD, index, `git status` and stash list are never changed.
- Replies from turns that changed files show **View turn diff** and **Undo changes**. Undo asks you first, saves the
  current state, then restores only the files that turn changed and deletes files it created. Other files are left
  alone. You can undo an Undo the same way.
- The Diffs panel has three views: **Uncommitted** (now including the contents of untracked files), **This Turn** and
  **Branch vs Main**.

**Commit, Push and Open PR from the Diffs panel**
- A new toolbar has **Commit** (message box, **Draft message**, **Stage all**), **Push** (`git push -u origin
  <branch>`, never `--force`) and **Open PR**. Open PR uses `gh pr create` if the GitHub CLI is installed and signed
  in. Otherwise it opens the GitHub compare page in your browser.
- Nothing is committed, pushed or opened unless you click the button and confirm. Commands are passed as argument
  lists (no shell), and every git / gh process runs hidden, so no console window appears on Windows 10.

**Fixes**
- Claude bees no longer start with `--strict-mcp-config` and no config file, which used to disable every MCP server
  you had enabled. Claude bees now load your own Claude Code MCP servers. Enabled Hivemind-managed servers are added
  with `--mcp-config`, and Claude Code servers you switched off in Extensions are blocked.
- Read-only Claude runs (Queen Bee, Read-Only mode and END NOW) load no MCP servers at all
  (`--strict-mcp-config` with an empty config), so a read-only run can never call a write-capable MCP tool. Writable
  bees still get your enabled servers.
- **Undo changes** never deletes or restores a file through a folder link (symlink or junction) that points outside
  the project. Such files are skipped and counted in the Undo message.
- The **Copy reply** button under Queen Bee's replies now works in the main chat. Chat panes copy from their own thread.
- Native Queen Bee replies now show **Worked for …** and their tool steps, like imported chats.
- **Merge** and **Discard** are hidden for bees that are still working, and the server refuses them (409) until the
  bee finishes.
- **Open PR** without the GitHub CLI trims long descriptions so the compare link always opens (URL capped at 4000
  characters). Explicit commit paths are matched literally, never as patterns.
- Review Council scorecards on Board & Graph now show the score, verdict and notes from Queen Bee's review instead of
  staying "pending". Queen Bee scores each worker. If she doesn't, the worker gets a verdict based on her review.
- New optional update check, off by default (**Settings › Profile, Data & Sync › Updates**). Enter the GitHub
  repository you install releases from. Hivemind then checks its latest release at most every 6 hours, with a short
  timeout. If a newer version exists, an **Update available (vX.Y.Z)** pill in the top bar opens the release page in
  your browser. Nothing is downloaded or installed automatically.

## v1.2.4

**Zero console flash on Windows 10, now for grandchildren too**
- Antigravity's `agy.exe` starts a detached `agy.exe --bg-updater`, and that updater started its own
  `agy.exe --version` without `CREATE_NO_WINDOW`. On Windows 10 this flashed a black console window.
- Every background child now gets `AGY_CLI_DISABLE_AUTO_UPDATE=true`, agy's official switch (agy only accepts `true`;
  `1` is ignored), so the background updater never starts from Hivemind Desktop. agy still updates itself when you run
  it yourself. A value you set yourself wins.
- The hidden relay (`hivemind-desktop.exe --exec-hidden`) now puts itself and the whole CLI process tree into a
  Windows Job Object with kill-on-close. When a command finishes, or the relay is stopped, no leftover background
  process can outlive it, hold its output open or open a window later.

**Add project**
- The Name box shows a **New Project** placeholder and is never pre-filled.
- In the desktop app, clicking the empty **Folder path** box or the new **Browse…** button opens the native Windows
  folder picker, attached to the app window. Picking a folder fills in the path, and fills in the Name with the
  folder's name if Name is still empty. You can still type or paste a path.

**Chat icons**
- Imported chats, Threads sidebar CLI groups and bee cards show original badges in each CLI's color: Antigravity,
  Claude, Codex / GPT, Qwen, Copilot and local models. No official logo files are included.
- **Settings → Appearance → Custom Chat Icons**: use your own PNG, JPEG, WebP or SVG (up to 128 KB) per CLI, with a
  Reset button for each. Icons are checked on both sides (type, size, file signature) and are only ever shown as
  images, so an SVG can't run script.

**Removed**
- The standalone **Gemini CLI** seat (`gemini_cli`) is gone from discovery, routing, the installer's CLI page and
  Settings. Google Gemini / Neon through Antigravity (`agy`) is unchanged. Saved settings from older versions are
  cleaned on load, so no stale "Gemini CLI · Not found" pill appears.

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

**Docking & layout**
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
