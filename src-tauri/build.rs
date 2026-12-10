fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "splash_status",
                "win_minimize",
                "win_toggle_maximize",
                "win_close",
                "win_open_popout",
                "app_quit",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
