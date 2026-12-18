//! Shift+drag centered window resizing for the main Hivemind Desktop window.
//!
//! Runs purely inside the main window's existing Win32 message loop (`SetWindowSubclass`
//! handling `WM_ENTERSIZEMOVE`, `WM_SIZING`, and `WM_EXITSIZEMOVE`) — zero extra HWNDs,
//! zero overlays, zero competing GPU/DWM surfaces.

use tauri::WebviewWindow;

/// Screen-space rectangle in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub const fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self { left, top, right, bottom }
    }

    #[cfg(test)]
    pub const fn width(self) -> i32 {
        self.right - self.left
    }

    #[cfg(test)]
    pub const fn height(self) -> i32 {
        self.bottom - self.top
    }

    /// Twice the horizontal center (`left + right`) to avoid half-pixel rounding drift.
    pub const fn center_x2(self) -> i32 {
        self.left.saturating_add(self.right)
    }

    /// Twice the vertical center (`top + bottom`) to avoid half-pixel rounding drift.
    pub const fn center_y2(self) -> i32 {
        self.top.saturating_add(self.bottom)
    }
}

/// Which edge or corner is being dragged (`WMSZ_*` values from `WM_SIZING`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResizeEdge {
    Left,
    Right,
    Top,
    TopLeft,
    TopRight,
    Bottom,
    BottomLeft,
    BottomRight,
}

impl ResizeEdge {
    #[cfg(windows)]
    fn from_wmsz(wparam: usize) -> Option<Self> {
        use windows::Win32::UI::WindowsAndMessaging::{
            WMSZ_BOTTOM, WMSZ_BOTTOMLEFT, WMSZ_BOTTOMRIGHT, WMSZ_LEFT, WMSZ_RIGHT, WMSZ_TOP, WMSZ_TOPLEFT,
            WMSZ_TOPRIGHT,
        };
        match wparam as u32 {
            WMSZ_LEFT => Some(Self::Left),
            WMSZ_RIGHT => Some(Self::Right),
            WMSZ_TOP => Some(Self::Top),
            WMSZ_TOPLEFT => Some(Self::TopLeft),
            WMSZ_TOPRIGHT => Some(Self::TopRight),
            WMSZ_BOTTOM => Some(Self::Bottom),
            WMSZ_BOTTOMLEFT => Some(Self::BottomLeft),
            WMSZ_BOTTOMRIGHT => Some(Self::BottomRight),
            _ => None,
        }
    }

    /// Horizontal resize direction: `Some(true)` = left edge dragged, `Some(false)` = right edge dragged.
    const fn horiz_dragged_start(self) -> Option<bool> {
        match self {
            Self::Left | Self::TopLeft | Self::BottomLeft => Some(true),
            Self::Right | Self::TopRight | Self::BottomRight => Some(false),
            Self::Top | Self::Bottom => None,
        }
    }

    /// Vertical resize direction: `Some(true)` = top edge dragged, `Some(false)` = bottom edge dragged.
    const fn vert_dragged_start(self) -> Option<bool> {
        match self {
            Self::Top | Self::TopLeft | Self::TopRight => Some(true),
            Self::Bottom | Self::BottomLeft | Self::BottomRight => Some(false),
            Self::Left | Self::Right => None,
        }
    }
}

/// Stateful per-drag session tracking the anchored center for smooth mid-drag Shift toggles.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct CenteredResizeSession {
    last_rect: Option<Rect>,
    anchor_center2: Option<(i32, i32)>,
}

impl CenteredResizeSession {
    pub const fn new() -> Self {
        Self { last_rect: None, anchor_center2: None }
    }

    /// Called on `WM_ENTERSIZEMOVE` with the window's starting physical rectangle.
    pub fn begin(&mut self, initial_rect: Rect) {
        self.last_rect = Some(initial_rect);
        self.anchor_center2 = None;
    }

    /// Called on `WM_EXITSIZEMOVE` to clear drag state.
    pub fn end(&mut self) {
        self.last_rect = None;
        self.anchor_center2 = None;
    }

    /// Process a single `WM_SIZING` step.
    ///
    /// - When `shift_held` is `false`, clears any active center anchor, records `proposed` as the
    ///   latest window rect, and returns `None` so Windows performs normal edge resizing without jumping.
    /// - When `shift_held` is `true`, anchors the center from `last_rect` on the `false -> true`
    ///   transition (preventing mid-drag jumps), mirrors the dragged edge(s) around that center,
    ///   enforces `min_size`, and clamps cleanly inside `work_area`.
    pub fn apply(
        &mut self,
        proposed: Rect,
        edge: ResizeEdge,
        shift_held: bool,
        min_size: (i32, i32),
        work_area: Option<Rect>,
    ) -> Option<Rect> {
        if !shift_held {
            self.anchor_center2 = None;
            self.last_rect = Some(proposed);
            return None;
        }

        let (anchor_cx2, anchor_cy2) = *self.anchor_center2.get_or_insert_with(|| {
            let base = self.last_rect.unwrap_or(proposed);
            (base.center_x2(), base.center_y2())
        });

        let mut out = proposed;
        if let Some(dragged_start) = edge.horiz_dragged_start() {
            let (l, r) = mirror_axis(
                proposed.left,
                proposed.right,
                dragged_start,
                anchor_cx2,
                min_size.0,
                work_area.map(|w| (w.left, w.right)),
            );
            out.left = l;
            out.right = r;
        }
        if let Some(dragged_start) = edge.vert_dragged_start() {
            let (t, b) = mirror_axis(
                proposed.top,
                proposed.bottom,
                dragged_start,
                anchor_cy2,
                min_size.1,
                work_area.map(|w| (w.top, w.bottom)),
            );
            out.top = t;
            out.bottom = b;
        }

        self.last_rect = Some(out);
        Some(out)
    }
}

/// Pure 1D axis math: mirrors the dragged endpoint around `anchor_c2`, enforces `min_len`,
/// and clamps cleanly within `work_bounds` while preserving the anchored center whenever possible.
fn mirror_axis(
    proposed_start: i32,
    proposed_end: i32,
    dragged_start: bool,
    anchor_c2: i32,
    min_len: i32,
    work_bounds: Option<(i32, i32)>,
) -> (i32, i32) {
    let c2 = i64::from(anchor_c2);
    let min_l = i64::from(min_len.max(1));

    let (mut start, mut end) = if dragged_start {
        let s = i64::from(proposed_start);
        (s, c2 - s)
    } else {
        let e = i64::from(proposed_end);
        (c2 - e, e)
    };

    if end - start < min_l {
        start = (c2 - min_l).div_euclid(2);
        end = start + min_l;
    }

    if let Some((w_start, w_end)) = work_bounds {
        let ws = i64::from(w_start);
        let we = i64::from(w_end);
        let work_len = we - ws;
        if work_len > 0 {
            let eff_min = min_l.min(work_len);
            if start < ws || end > we {
                let max_sym_len = (c2 - 2 * ws).min(2 * we - c2);
                if max_sym_len >= eff_min {
                    let clamped_len = (end - start).clamp(eff_min, max_sym_len);
                    start = (c2 - clamped_len).div_euclid(2);
                    end = start + clamped_len;
                    if start < ws {
                        start = ws;
                        end = (start + clamped_len).min(we);
                    } else if end > we {
                        end = we;
                        start = (end - clamped_len).max(ws);
                    }
                } else {
                    let target_len = (end - start).clamp(eff_min, work_len);
                    if start < ws {
                        start = ws;
                        end = ws + target_len;
                    } else {
                        end = we;
                        start = we - target_len;
                    }
                }
            }
        }
    }

    (start as i32, end as i32)
}

#[cfg(windows)]
const CENTERED_RESIZE_SUBCLASS_ID: usize = 0x484D_4352; // "HMCR"

#[cfg(windows)]
struct SubclassState {
    min_width_logical: f64,
    min_height_logical: f64,
    session: CenteredResizeSession,
}

#[cfg(windows)]
fn monitor_work_area(hwnd: windows::Win32::Foundation::HWND) -> Option<Rect> {
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    // SAFETY: `MONITORINFO` is initialized with `cbSize` set to its exact byte size before `GetMonitorInfoW`.
    unsafe {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if hmon.0.is_null() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let r = info.rcWork;
            Some(Rect::new(r.left, r.top, r.right, r.bottom))
        } else {
            None
        }
    }
}

#[cfg(windows)]
fn physical_min_size(hwnd: windows::Win32::Foundation::HWND, min_w_logical: f64, min_h_logical: f64) -> (i32, i32) {
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    // SAFETY: plain DPI query on a valid window handle; returns 0 on failure.
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    let scale = if dpi > 0 { f64::from(dpi) / 96.0 } else { 1.0 };
    let min_w = (min_w_logical * scale).round().max(1.0) as i32;
    let min_h = (min_h_logical * scale).round().max(1.0) as i32;
    (min_w, min_h)
}

#[cfg(windows)]
unsafe extern "system" fn centered_resize_subclass_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    subclass_id: usize,
    ref_data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::Foundation::{LRESULT, RECT};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_SHIFT};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_NCDESTROY, WM_SIZING,
    };

    if ref_data != 0 {
        let state_ptr = ref_data as *mut SubclassState;
        match msg {
            WM_ENTERSIZEMOVE => {
                let mut r = RECT::default();
                if GetWindowRect(hwnd, &mut r).is_ok() {
                    (*state_ptr).session.begin(Rect::new(r.left, r.top, r.right, r.bottom));
                }
            }
            WM_EXITSIZEMOVE => {
                (*state_ptr).session.end();
            }
            WM_SIZING => {
                if lparam.0 != 0 {
                    if let Some(edge) = ResizeEdge::from_wmsz(wparam.0) {
                        let rect_ptr = lparam.0 as *mut RECT;
                        let r = *rect_ptr;
                        let proposed = Rect::new(r.left, r.top, r.right, r.bottom);
                        let shift_held = GetKeyState(i32::from(VK_SHIFT.0)) < 0;
                        let state = &mut *state_ptr;
                        let min_size = physical_min_size(hwnd, state.min_width_logical, state.min_height_logical);
                        let work_area = if shift_held { monitor_work_area(hwnd) } else { None };
                        if let Some(adjusted) = state.session.apply(proposed, edge, shift_held, min_size, work_area) {
                            (*rect_ptr).left = adjusted.left;
                            (*rect_ptr).top = adjusted.top;
                            (*rect_ptr).right = adjusted.right;
                            (*rect_ptr).bottom = adjusted.bottom;
                            return LRESULT(1);
                        }
                    }
                }
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(centered_resize_subclass_proc), subclass_id);
                drop(Box::from_raw(state_ptr));
            }
            _ => {}
        }
    }

    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Install the Shift+drag centered resize subclass on the main window.
#[cfg(windows)]
pub fn install_centered_resize(win: &WebviewWindow, min_width_logical: f64, min_height_logical: f64) {
    let w = win.clone();
    let _ = win.run_on_main_thread(move || {
        use windows::Win32::UI::Shell::SetWindowSubclass;
        if let Ok(hwnd) = w.hwnd() {
            let state = Box::new(SubclassState {
                min_width_logical,
                min_height_logical,
                session: CenteredResizeSession::new(),
            });
            let ptr = Box::into_raw(state);
            // SAFETY: called on the UI thread that owns `hwnd`; `ptr` is freed on `WM_NCDESTROY`
            // (or immediately below if `SetWindowSubclass` fails).
            unsafe {
                if !SetWindowSubclass(
                    hwnd,
                    Some(centered_resize_subclass_proc),
                    CENTERED_RESIZE_SUBCLASS_ID,
                    ptr as usize,
                )
                .as_bool()
                {
                    drop(Box::from_raw(ptr));
                }
            }
        }
    });
}

#[cfg(not(windows))]
pub fn install_centered_resize(_win: &WebviewWindow, _min_width_logical: f64, _min_height_logical: f64) {}

#[cfg(test)]
mod tests {
    use super::*;

    const WORK: Rect = Rect::new(0, 0, 2560, 1400);
    const MIN: (i32, i32) = (1080, 680);

    #[test]
    fn right_edge_drag_mirrors_left_around_center() {
        let mut s = CenteredResizeSession::new();
        let start = Rect::new(560, 250, 2000, 1150); // 1440x900, center=(1280, 700)
        s.begin(start);

        let r1 = s.apply(Rect::new(560, 250, 2100, 1150), ResizeEdge::Right, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r1, Rect::new(460, 250, 2100, 1150));
        assert_eq!(r1.center_x2(), start.center_x2());

        // Subsequent drag tick after Windows updates live left edge
        let r2 = s.apply(Rect::new(460, 250, 1900, 1150), ResizeEdge::Right, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r2, Rect::new(660, 250, 1900, 1150));
        assert_eq!(r2.center_x2(), start.center_x2());
        assert_eq!((r2.top, r2.bottom), (start.top, start.bottom));
    }

    #[test]
    fn left_edge_drag_mirrors_right_around_center() {
        let mut s = CenteredResizeSession::new();
        let start = Rect::new(560, 250, 2000, 1150);
        s.begin(start);

        let r1 = s.apply(Rect::new(460, 250, 2000, 1150), ResizeEdge::Left, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r1, Rect::new(460, 250, 2100, 1150));
        assert_eq!(r1.center_x2(), start.center_x2());

        let r2 = s.apply(Rect::new(660, 250, 2100, 1150), ResizeEdge::Left, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r2, Rect::new(660, 250, 1900, 1150));
        assert_eq!(r2.center_x2(), start.center_x2());
    }

    #[test]
    fn top_and_bottom_edge_drags_mirror_vertically_without_touching_x() {
        let mut s = CenteredResizeSession::new();
        let start = Rect::new(560, 250, 2000, 1150); // center_y = 700
        s.begin(start);

        let r_top = s.apply(Rect::new(560, 200, 2000, 1150), ResizeEdge::Top, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r_top, Rect::new(560, 200, 2000, 1200));
        assert_eq!(r_top.center_y2(), start.center_y2());
        assert_eq!((r_top.left, r_top.right), (start.left, start.right));

        s.begin(start);
        let r_bot = s.apply(Rect::new(560, 250, 2000, 1230), ResizeEdge::Bottom, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r_bot, Rect::new(560, 170, 2000, 1230));
        assert_eq!(r_bot.center_y2(), start.center_y2());
        assert_eq!((r_bot.left, r_bot.right), (start.left, start.right));
    }

    #[test]
    fn corner_drags_mirror_both_axes_around_center() {
        let start = Rect::new(560, 250, 2000, 1150); // center=(1280, 700)
        for (edge, proposed, expected) in [
            (ResizeEdge::TopLeft, Rect::new(500, 200, 2000, 1150), Rect::new(500, 200, 2060, 1200)),
            (ResizeEdge::TopRight, Rect::new(560, 200, 2060, 1150), Rect::new(500, 200, 2060, 1200)),
            (ResizeEdge::BottomLeft, Rect::new(500, 250, 2000, 1200), Rect::new(500, 200, 2060, 1200)),
            (ResizeEdge::BottomRight, Rect::new(560, 250, 2060, 1200), Rect::new(500, 200, 2060, 1200)),
        ] {
            let mut s = CenteredResizeSession::new();
            s.begin(start);
            let out = s.apply(proposed, edge, true, MIN, Some(WORK)).unwrap();
            assert_eq!(out, expected, "corner {edge:?}");
            assert_eq!(out.center_x2(), start.center_x2());
            assert_eq!(out.center_y2(), start.center_y2());
        }
    }

    #[test]
    fn mid_drag_shift_toggle_never_jumps() {
        let mut s = CenteredResizeSession::new();
        let start = Rect::new(400, 200, 1800, 1100);
        s.begin(start);

        // 1. Drag right edge normally (Shift off) to 2000 -> window is [400, 2000], center_x = 1200
        assert_eq!(s.apply(Rect::new(400, 200, 2000, 1100), ResizeEdge::Right, false, MIN, Some(WORK)), None);

        // 2. Press Shift mid-drag and move right edge +10px to 2010:
        //    MUST anchor at center_x = 1200 (not initial 1100!), so left moves smoothly 400 -> 390.
        let r_on = s.apply(Rect::new(400, 200, 2010, 1100), ResizeEdge::Right, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r_on, Rect::new(390, 200, 2010, 1100));

        // 3. Continue with Shift held to 2050 -> [350, 2050]
        let r_hold = s.apply(Rect::new(390, 200, 2050, 1100), ResizeEdge::Right, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r_hold, Rect::new(350, 200, 2050, 1100));

        // 4. Release Shift mid-drag and move right edge to 2090 -> left stays at 350, returns None
        assert_eq!(s.apply(Rect::new(350, 200, 2090, 1100), ResizeEdge::Right, false, MIN, Some(WORK)), None);

        // 5. Re-engage Shift at 2100 -> new anchor center_x = (350 + 2090)/2 = 1220, so left moves 350 -> 340
        let r_re = s.apply(Rect::new(350, 200, 2100, 1100), ResizeEdge::Right, true, MIN, Some(WORK)).unwrap();
        assert_eq!(r_re, Rect::new(340, 200, 2100, 1100));
    }

    #[test]
    fn minimum_size_clamps_symmetrically_without_collapsing() {
        let mut s = CenteredResizeSession::new();
        let start = Rect::new(560, 250, 2000, 1150); // center=(1280, 700)
        s.begin(start);

        // Shrink far past min size on bottom-right corner
        let out = s
            .apply(Rect::new(560, 250, 1300, 720), ResizeEdge::BottomRight, true, MIN, Some(WORK))
            .unwrap();
        assert_eq!(out.width(), MIN.0);
        assert_eq!(out.height(), MIN.1);
        assert_eq!(out.center_x2(), start.center_x2());
        assert_eq!(out.center_y2(), start.center_y2());
        assert_eq!(out, Rect::new(740, 360, 1820, 1040));
    }

    #[test]
    fn work_area_clamps_symmetrically_and_keeps_window_on_screen() {
        // Off-center window near left edge: [100, 1300] (center_x = 700, max symmetric width inside [0, 2560] is 1400)
        let mut s = CenteredResizeSession::new();
        let start = Rect::new(100, 100, 1300, 900);
        s.begin(start);

        let out = s.apply(Rect::new(100, 100, 1600, 900), ResizeEdge::Right, true, MIN, Some(WORK)).unwrap();
        assert_eq!(out, Rect::new(0, 100, 1400, 900));
        assert_eq!(out.center_x2(), start.center_x2());
        assert!(out.left >= WORK.left && out.right <= WORK.right);

        // Window already partially off-screen on a negative-coordinate left monitor
        let neg_work = Rect::new(-1920, 0, 0, 1040);
        let mut s2 = CenteredResizeSession::new();
        s2.begin(Rect::new(-1970, 100, -870, 800));
        let out2 = s2.apply(Rect::new(-1970, 100, -820, 800), ResizeEdge::Right, true, MIN, Some(neg_work)).unwrap();
        assert!(out2.left >= neg_work.left && out2.right <= neg_work.right);
        assert!(out2.width() >= MIN.0);
    }
}
