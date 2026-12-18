//! v1.3.30 honest splash progress: one bar, fixed bands per real boot step, never resets or jumps backwards.
//!
//! Update found:  1/5 Launch -> 2/5 Checking for updates -> 3/5 Downloading (real %) -> 4/5 Installing -> 5/5 Opening.
//! Up to date / offline / check skipped / check error:
//!                1/4 Launch -> 2/4 Checking for updates -> 3/4 Starting app -> 4/4 Opening.
//! Steps 1-2 share the same bands on both paths (the result of the check is not known yet), so switching path after
//! the check never moves the bar backwards. "Starting app" covers the bands of Downloading + Installing (0.4 - 0.8).

use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BootStep {
    Launch,
    Checking,
    Downloading,
    Installing,
    StartingApp,
    Opening,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BootPath {
    /// The update check has not answered yet (shown as 5 steps: an update is still possible).
    Unknown,
    Update,
    /// Up to date, offline, check disabled or failed: 4 steps.
    NoUpdate,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StepView {
    /// 1-based step number shown on the splash ("2/5").
    pub step: u8,
    pub steps: u8,
    /// Whole-bar fraction 0.0 - 1.0.
    pub progress: f32,
}

/// Bar band [start, end] of one step (same on every path).
pub fn band(step: BootStep) -> (f32, f32) {
    match step {
        BootStep::Launch => (0.0, 0.2),
        BootStep::Checking => (0.2, 0.4),
        BootStep::Downloading => (0.4, 0.6),
        BootStep::Installing => (0.6, 0.8),
        BootStep::StartingApp => (0.4, 0.8),
        BootStep::Opening => (0.8, 1.0),
    }
}

/// Step number and step count for the splash label.
pub fn numbering(step: BootStep, path: BootPath) -> (u8, u8) {
    let steps = if path == BootPath::NoUpdate { 4 } else { 5 };
    let n = match step {
        BootStep::Launch => 1,
        BootStep::Checking => 2,
        BootStep::Downloading | BootStep::StartingApp => 3,
        BootStep::Installing => 4,
        BootStep::Opening => steps,
    };
    (n, steps)
}

/// `sub` = how far the step itself is (0.0 - 1.0, clamped; NaN counts as 0).
pub fn view(step: BootStep, path: BootPath, sub: f32) -> StepView {
    let (a, b) = band(step);
    let sub = if sub.is_nan() { 0.0 } else { sub.clamp(0.0, 1.0) };
    let (n, steps) = numbering(step, path);
    StepView { step: n, steps, progress: a + (b - a) * sub }
}

/// Download sub-progress inside step 3: 0 - 90 % of the band follows the real download, verifying fills to 95 %.
pub fn download_sub(pct: f32, verifying: bool) -> f32 {
    if verifying {
        return 0.95;
    }
    let pct = if pct.is_nan() { 0.0 } else { pct.clamp(0.0, 100.0) };
    0.9 * pct / 100.0
}

/// Sub-progress for a wait whose length is not known (server start, installer, new version booting): eases toward
/// 95 % of the band and never reaches its end, so only the real "done" event completes the step.
pub fn wait_sub(elapsed: Duration, typical: Duration) -> f32 {
    let tau = typical.as_secs_f32().max(0.001);
    0.95 * (1.0 - (-elapsed.as_secs_f32() / tau).exp())
}

/// Plain-English label of a step (status text adds the version / percentage).
pub fn label(step: BootStep) -> &'static str {
    match step {
        BootStep::Launch => "Launching Hivemind",
        BootStep::Checking => "Checking for updates",
        BootStep::Downloading => "Downloading update",
        BootStep::Installing => "Installing update",
        BootStep::StartingApp => "Starting app",
        BootStep::Opening => "Opening Hivemind",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-4
    }

    #[test]
    fn update_path_walks_five_equal_steps_in_order() {
        let order = [BootStep::Launch, BootStep::Checking, BootStep::Downloading, BootStep::Installing, BootStep::Opening];
        let mut last_end = 0.0;
        for (i, s) in order.iter().enumerate() {
            let v0 = view(*s, BootPath::Update, 0.0);
            let v1 = view(*s, BootPath::Update, 1.0);
            assert_eq!((v0.step, v0.steps), (i as u8 + 1, 5), "{s:?}");
            assert!(close(v0.progress, last_end), "{s:?} starts where the previous step ended");
            assert!(close(v1.progress - v0.progress, 0.2), "{s:?} is one fifth of the bar");
            last_end = v1.progress;
        }
        assert!(close(last_end, 1.0), "5/5 ends at a full bar");
    }

    #[test]
    fn up_to_date_path_is_four_steps_and_never_stalls_or_replays() {
        let order = [BootStep::Launch, BootStep::Checking, BootStep::StartingApp, BootStep::Opening];
        let mut last_end = 0.0;
        for (i, s) in order.iter().enumerate() {
            let v0 = view(*s, BootPath::NoUpdate, 0.0);
            assert_eq!((v0.step, v0.steps), (i as u8 + 1, 4), "{s:?}");
            assert!(close(v0.progress, last_end), "{s:?} continues the bar (no gap, no replay)");
            last_end = view(*s, BootPath::NoUpdate, 1.0).progress;
        }
        assert!(close(last_end, 1.0));
    }

    #[test]
    fn steps_one_and_two_match_on_every_path_so_the_check_result_never_moves_the_bar_back() {
        for s in [BootStep::Launch, BootStep::Checking] {
            for sub in [0.0, 0.5, 1.0] {
                let u = view(s, BootPath::Unknown, sub).progress;
                assert!(close(u, view(s, BootPath::Update, sub).progress));
                assert!(close(u, view(s, BootPath::NoUpdate, sub).progress));
            }
        }
        // a failed download falls back to "Starting app": its band starts exactly where Downloading starts
        assert!(close(band(BootStep::StartingApp).0, band(BootStep::Downloading).0));
    }

    #[test]
    fn download_progress_maps_smoothly_into_step_three() {
        let at = |pct: f32| view(BootStep::Downloading, BootPath::Update, download_sub(pct, false)).progress;
        assert!(close(at(0.0), 0.4));
        assert!(close(at(50.0), 0.49));
        assert!(close(at(100.0), 0.58));
        assert!(at(100.0) < view(BootStep::Downloading, BootPath::Update, download_sub(100.0, true)).progress, "verifying follows 100 %");
        assert!(view(BootStep::Downloading, BootPath::Update, download_sub(100.0, true)).progress < band(BootStep::Installing).0);
        let mut prev = -1.0;
        for p in 0..=100 {
            let v = at(p as f32);
            assert!(v > prev, "monotonic at {p} %");
            prev = v;
        }
        assert!(close(at(f32::NAN), 0.4) && close(at(-5.0), 0.4) && close(at(250.0), 0.58), "junk percentages are clamped");
    }

    #[test]
    fn waits_ease_but_never_complete_a_step() {
        let t = Duration::from_secs(2);
        assert!(close(wait_sub(Duration::ZERO, t), 0.0));
        let mid = wait_sub(Duration::from_secs(2), t);
        assert!(mid > 0.5 && mid < 0.7);
        assert!(wait_sub(Duration::from_secs(3600), t) <= 0.95);
        assert!(wait_sub(Duration::from_secs(1), Duration::ZERO) <= 0.95, "zero typical time never divides by zero");
        assert!(view(BootStep::Opening, BootPath::Update, wait_sub(Duration::from_secs(3600), t)).progress < 1.0);
    }

    #[test]
    fn labels_are_plain_and_distinct() {
        let all = [BootStep::Launch, BootStep::Checking, BootStep::Downloading, BootStep::Installing, BootStep::StartingApp, BootStep::Opening];
        let mut seen = std::collections::HashSet::new();
        for s in all {
            assert!(seen.insert(label(s)), "{s:?}");
        }
    }
}
