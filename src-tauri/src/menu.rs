use tauri::{
    AppHandle, Emitter, Wry,
    menu::{AboutMetadata, MenuBuilder, MenuItem, MenuItemBuilder, SubmenuBuilder},
};

/// Item IDs forwarded to the frontend. Keep in sync with `MenuAction` in `src/types/ipc.ts`.
const ACTIONS: [&str; 11] = [
    "undo",
    "redo",
    "open-clip",
    "close-clip",
    "add-to-queue",
    "export",
    "open-settings",
    "toggle-queue",
    "toggle-crop",
    "toggle-log",
    "check-updates",
];

pub fn forward(app: &AppHandle, id: &str) {
    if ACTIONS.contains(&id)
        && let Err(e) = app.emit("menu-action", id)
    {
        eprintln!("Could not forward the {id} menu action. {e}");
    }
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, text: &str, key: Option<&str>| -> tauri::Result<MenuItem<Wry>> {
        let builder = MenuItemBuilder::with_id(id, text);
        match key {
            Some(key) => builder.accelerator(key),
            None => builder,
        }
        .build(app)
    };
    // macOS keeps Settings and updates in the app menu. Other platforms list them under
    // File and Help.
    let mac = cfg!(target_os = "macos");
    let settings = item("open-settings", "Settings…", Some("CmdOrCtrl+,"))?;
    let updates = item("check-updates", "Check for Updates…", None)?;

    let mut file = SubmenuBuilder::new(app, "File")
        .item(&item("open-clip", "Open Clip…", Some("CmdOrCtrl+O"))?)
        .item(&item(
            "close-clip",
            "New / Close Clip",
            Some("CmdOrCtrl+N"),
        )?)
        .item(&item(
            "add-to-queue",
            "Add Clips to Queue…",
            Some("CmdOrCtrl+Shift+O"),
        )?)
        .separator()
        .item(&item("export", "Export", Some("CmdOrCtrl+E"))?);
    if !mac {
        file = file.separator().item(&settings);
    }
    let file = file.separator().close_window().build()?;

    // Predefined Undo/Redo target the responder on macOS and simulate keystrokes
    // on Windows. Route clicks through the frontend so it can choose the focused
    // editor or the clip. Only Cocoa needs accelerators for WKWebView text edits.
    // Elsewhere the webview handles shortcuts directly, avoiding double dispatch.
    let edit = SubmenuBuilder::new(app, "Edit")
        .item(&item("undo", "Undo", mac.then_some("CmdOrCtrl+Z"))?)
        .item(&item("redo", "Redo", mac.then_some("CmdOrCtrl+Shift+Z"))?)
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item(
            "toggle-queue",
            "Toggle Batch Queue",
            Some("CmdOrCtrl+B"),
        )?)
        .item(&item("toggle-crop", "Toggle Crop", None)?)
        .item(&item("toggle-log", "FFmpeg Log", Some("CmdOrCtrl+L"))?)
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .close_window()
        .build()?;

    let mut menu = MenuBuilder::new(app);
    if mac {
        let about = AboutMetadata {
            name: Some("Cutdown".into()),
            version: Some(app.package_info().version.to_string()),
            ..Default::default()
        };
        let cutdown = SubmenuBuilder::new(app, "Cutdown")
            .about_with_text("About Cutdown", Some(about))
            .item(&updates)
            .separator()
            .item(&settings)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        menu = menu.item(&cutdown);
    }
    menu = menu.items(&[&file, &edit, &view, &window]);
    if !mac {
        menu = menu.item(&SubmenuBuilder::new(app, "Help").item(&updates).build()?);
    }
    app.set_menu(menu.build()?)?;
    Ok(())
}
