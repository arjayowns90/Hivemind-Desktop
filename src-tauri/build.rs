fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "splash_status",
                "main_painted",
                "reveal_frame_data",
                "reveal_done",
                "win_minimize",
                "win_toggle_maximize",
                "win_close",
                "win_open_popout",
                "app_quit",
                "win_quit",
                "win_set_close_to_tray",
                "win_set_start_with_windows",
                "win_get_start_with_windows",
                "win_set_window_effect",
                "win_notify",
                "win_pick_folder",
                "win_set_tray_busy",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
