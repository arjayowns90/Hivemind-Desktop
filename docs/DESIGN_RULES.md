# Hivemind Desktop — Design & GPU Safety Rules Bible

This document is the **non-negotiable engineering law** for Hivemind Desktop. Read it BEFORE changing any window, WebView2, Win32, layout, CSS, or Browser code.

---

## 0. The Core Law: One Unified GPU Compositor — Zero Competing Surfaces

**Read this principle FIRST — before looking at any specific API list.**

Every monitor-wide glitch band, flicker, and black screen on Windows 10 + DirectComposition / Multi-Plane Overlay (MPO) comes from the **same underlying conflict**:

> **Asking Windows and the GPU to draw, stack, clip, shadow, focus-switch, or promote two or more competing surfaces/layers on top of a live hardware-accelerated WebView2.**

Leaving previously fixed code untouched does **NOT** protect you if a *new* feature introduces a new competing surface through a different API.

**Mandatory Pre-Build Gate — before adding ANY new window, popup, menu, overlay, tooltip, animation, gesture, or browser hook, ask:**
1. *Does this draw inside the single unified host compositor, or does it ask Windows to stack a separate HWND, shadow, clipped region, or overlay plane over a live GPU WebView2?*
2. *Does this bounce focus/activation or rapidly churn compositor layers while a live GPU WebView2 is painting?*
3. *Does every WebView2 surface stay on one identical GPU/compositor configuration?*

If a new design creates **any** competing surface or layer — **STOP immediately.** Unify it into the single safe pipeline instead, or tell the user the platform limit up front. Never work around a UI problem by stacking a new OS surface over a live GPU browser.

---

## 1. Known Violations of the Core Law (Examples — NEVER Repeat)

The following concrete patterns are known triggers of the competing-surface conflict above and are strictly banned (enforced automatically by `tests/v131_gpu_design_rules.test.mjs`):

1. **NEVER create separate Win32 popup / overlay HWNDs over WebView2** (`WS_POPUP`, `CS_DROPSHADOW`, `WS_EX_TOOLWINDOW` menus, `SetForegroundWindow` focus bounces).
   - Stacking a separate shadowed/owned HWND on top of a live DirectComposition WebView2 forces Windows 10 DWM to juggle competing surfaces and triggers monitor-wide corruption.
   - All menus and popovers stay inside the unified host DOM with `airspace.js` coordination.
2. **NEVER call `SetWindowRgn` on any GPU-accelerated WebView2 host or child window.**
3. **NEVER override `WM_NCACTIVATE` (e.g. `LPARAM(-1)`) or `WM_NCPAINT` on frameless WebView2 windows.**
4. **EVERY WebView2 window MUST share identical `additionalBrowserArgs` (`webview_args()`).**
   - Applies to `splash`, `main`, `reveal`, `popout-*`, `browser-tab-*`, and `browser-popup-*` so Chromium never splits GPU state (`0x8007139F`). Keep clean default GPU flags (`--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`), adding `--disable-gpu-compositing` ONLY when the user explicitly toggles Hardware Acceleration off in Settings.
5. **NEVER disable hardware acceleration by default.**
   - `hardwareAcceleration` MUST default to `true` (optional toggle in Settings only). Never mask a compositing bug by forcing software rendering.
6. **NEVER set `transparent: true` on permanent GPU WebView2 windows** (`main`, `popout-*`, browser tabs). Only the short-lived `reveal` transition window may be transparent and must close immediately after handoff.
7. **ALWAYS keep `WS_CLIPSIBLINGS | WS_CLIPCHILDREN` enforced on `WRY_WEBVIEW` HWNDs and keep `WebResourceRequested` filters narrowed strictly to loopback `hmd_port`** (never global `*`).
8. **NEVER dispatch synthetic Chromium pinch gestures (`Input.synthesizePinchGesture`) from mouse wheel events inside WebView2.**
   - Use deterministic `Emulation.setPageScaleFactor` for in-page scale or pure in-app CSS `transform` (`web/lens_zoom.js`).
9. **NEVER churn GPU compositor layers on pointer hover** (no toggling `will-change`, `backdrop-filter`, or rapidly creating/destroying stacked composited layers across top-bar icons or dividers).

---

## 2. Permanent UI, Layout & Interaction Standards

1. **Per-aspect-ratio layouts ALWAYS follow the user — NEVER force hardcoded presets.**
   - Stretching to `32:9`, `21:9`, `9:16`, or `Narrow` MUST start identical to the user's own `16:9` layout (nothing moved, hidden, or scrambled).
   - The first layout edit made inside another aspect ratio automatically forks and saves that aspect ratio's own profile independently, leaving `16:9` and all other aspect ratios untouched.
   - Switching back and forth restores each aspect ratio's exact user-customized arrangement.
2. **No redundant tab header on solo stage panes.**
   - Single-panel stage panes (`browser`, `chat`, `diffs`, `terminal`, `plan`, `board`, `arcade`, `scheduled`, `sketch`) MUST hide `.dock-head` (`data-stage="solo"`).
3. **Keep playing video smooth during layout chrome motion.**
   - Auto-hide side/bottom bars and divider drags MUST resize in-flow (`transition: none` when Browser is visible) without hiding WebView2 or freezing video.
4. **Tooltips never cover the hovered control.**
   - Always place tooltips cleanly above or below the hovered button/row, never overlapping it.
5. **Browser bar geometry, docking & dividers.**
   - Horizontal Browser bar rows stay fixed at `36px` tall; inner Browser dividers stay muted until hovered; main window dividers keep their accent color.
   - Dragging empty space on Tabs/Address inside the Browser docks that strip to Top / Left / Right / Bottom (or 2-row stacked); dragging clearly outside the Browser onto another pane moves the whole Browser pane.
   - Double-clicking any divider (main window OR Browser bar) docks its panel/bar shut into a sleek edge chevron tab. Multiple items docked on the same edge collapse into ONE stacked chevron tab (one stripe per item) and restore in strict LIFO order.
6. **Toast & notification pills stay compact.**
   - Over-page toasts (`.toast.over-page`) MUST clear inline `bottom` styles so `top` and `bottom` can never combine into a stretched vertical box.

---

## 3. Mandatory Pre-Ship Checklist

Before shipping ANY change to `src-tauri/` or UI chrome:
1. Answer the Section 0 Pre-Build Gate honestly — confirm zero new competing OS/GPU surfaces were added.
2. Run `node --test tests/v131_gpu_design_rules.test.mjs` — MUST pass with 0 violations.
3. Run `cargo test` in `src-tauri/` — MUST pass with 0 warnings.
4. Run `node scripts/check.mjs` and `node scripts/tdz_audit.mjs`.
5. Never commit personal usernames, local user paths, or private repository names into this public repo.
