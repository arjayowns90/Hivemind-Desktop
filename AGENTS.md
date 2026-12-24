# Hivemind Desktop — Agent Rules

**MANDATORY:** Before editing any Rust (`src-tauri/`), WebView2, Win32, layout, Browser, or CSS file in this repository, read `docs/DESIGN_RULES.md` in full.

## Core GPU Safety Principle (Applies to ALL New Code)

**One unified GPU compositor pipeline — zero competing OS surfaces.**

Before adding ANY new window, popup, menu, overlay, tooltip, animation, gesture, or browser hook, ask:
1. *Does this draw inside the single unified host surface, or does it ask Windows to draw/clip/shadow/focus-switch a separate surface or overlay plane over a live GPU WebView2?*
2. *Do all WebView2 surfaces stay on one identical GPU configuration (`webview_args()` across every window and tab)?*

Leaving old fixed code untouched does **not** protect you if a *new* feature introduces a competing surface via a different API. If a new design introduces any competing OS/GPU surface, **STOP immediately** and unify it instead.

Known banned examples (enforced by `node scripts/run_guards.mjs` and `tests/v131_gpu_design_rules.test.mjs`): `WS_POPUP`, `CS_DROPSHADOW`, `SetWindowRgn`, `WM_NCACTIVATE`, `WM_NCPAINT`, `Input.synthesizePinchGesture`, mismatched `additionalBrowserArgs`, `transparent: true` on permanent GPU windows, global `*` `WebResourceRequested` filters, default-off `hardwareAcceleration`, and hover `backdrop-filter`/`will-change` layer churn.

## Automated Guard

Run `node scripts/run_guards.mjs` (the unified <2 s cross-language guard suite in `tests/guards/`, one check per rule in `docs/DESIGN_RULES.md`), `node --test tests/v131_gpu_design_rules.test.mjs` and `cargo test` (in `src-tauri/`) after every change.

When a fix covers a reusable mechanism, add or extend its rule in `docs/DESIGN_RULES.md` (`## Mechanism:` / `### <RULE-ID>:` / `Applies-To:` / `Guard:` / `Rule:`) and the matching check in `tests/guards/`; for one-off fixes write `NO_NEW_GUARD_REASON: <why>` in your final report. At most 5 rules may be `MANUAL`.

## Installer Output Rule

Every Windows installer build must be moved (not copied) to `dist\Hivemind Desktop Setup.exe`, overwriting the previous one. Then delete the temporary `src-tauri\target\release\bundle\nsis\*.exe` file, so no extra installer copies remain in other folders.

## GitHub Release Publishing Rule

- **NEVER run raw `gh release create` directly** (retrying it after a transient GitHub HTTP 500 leaves duplicate empty draft releases pinned above the latest release).
- **ALWAYS publish via `node scripts/publish_release.mjs --tag v<ver> --notes-file <path>`** — it runs design-rule guards, verifies `README.md` screenshots (`readmeGalleryPreflight()`), prunes empty/duplicate drafts, creates or reuses a single release, retries asset uploads with `--clobber` against that same release, cleans up on failure, and verifies `0` drafts, `0` duplicate tags, and both canonical assets before exiting `0`.
- **GitHub README & Screenshots (mandatory on every feature release `vX.Y.0`):** Before publishing any minor/major release (or any release that changes major UI screens), update `scripts/v250_gallery_screenshots.mjs` with 100% synthetic demo data, regenerate `docs/screenshots/*.png`, inspect every captured screenshot visually, and update `README.md` with a **`New in vX.Y`** showcase section. `publish_release.mjs` and `gates:release-readme-gallery` automatically block publishing if `README.md` is missing the current `vX.Y` gallery section or references a missing screenshot file.
- Run `node scripts/publish_release.mjs --audit-only` anytime to verify live releases are clean without changing anything.

## UI Mockups & Cleanup Rule

All UI and design concept mockups must use Gemini (with Nano Banana image generation when available) via `taskType: "image_gen"` first so layouts can be compared visually before spending coding tokens on HTML/CSS screens. Never silently fall back to hand-coding full HTML mockups on a coding model without asking first. Keep `mockups/` gitignored, and once Rob locks in a UI choice and the feature ships, proactively ask whether to delete old temporary mockup previews.

## Version Numbering Rule

Always pick and suggest the right semantic version bump before releasing:
- **Patch (`+0.0.1`):** bug fixes, polish, hardening, and tests only.
- **Minor (`+0.1.0`, reset patch to `0`):** real new user-facing feature.
- **Major (`+1.0.0`):** breaking change, new platform (Mac/Linux/Chromebook), or full redesign.
Never renumber already-signed releases.

## Automatic Hivemind Desktop Handoff Rule

After ANY code change, commit, push, or release in this repo, immediately update `%APPDATA%\HivemindDesktop\hivemind_desktop_context.md` with the latest version, commit hash, release status, and new guards without waiting to be asked. Also check whether `hivemind-desktop.exe` is running: if it is closed, append a compact handoff to the `Hivemind Desktop` thread (`thr_0476ac0e55`) in `%APPDATA%\HivemindDesktop\state.json` (backing up first and clearing `cliSessions`/`queenCtxHash`); if it is running, never write `state.json` or `hivemind.db` and tell Rob in one line that the chat handoff waits until he closes it.
