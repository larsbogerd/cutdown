use tauri::{
    AppHandle, Emitter, Manager, Wry,
    menu::{AboutMetadata, MenuBuilder, MenuItem, MenuItemBuilder, SubmenuBuilder},
};

/// Item IDs forwarded to the frontend. Keep in sync with `MenuAction` in `src/types/ipc.ts`.
const ACTIONS: [&str; 12] = [
    "undo",
    "redo",
    "open-clip",
    "close-clip",
    "add-to-queue",
    "start-queue-export",
    "export",
    "open-settings",
    "toggle-queue",
    "toggle-crop",
    "toggle-log",
    "check-updates",
];

/// Handled in Rust, so it also works while the page is busy.
pub const QUIT: &str = "quit";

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

    let state = FileMenu {
        close: item("close-clip", "Close Clip", Some("CmdOrCtrl+N"))?,
        export: item("export", "Export…", Some("CmdOrCtrl+E"))?,
        start_queue: item("start-queue-export", "Start Queue Export", None)?,
    };
    state.update(false, false, false)?;
    let mut file = SubmenuBuilder::new(app, "File")
        .item(&item("open-clip", "Add New Clip…", Some("CmdOrCtrl+O"))?)
        .item(&item(
            "add-to-queue",
            "Add New Clip to Queue…",
            Some("CmdOrCtrl+Shift+O"),
        )?)
        .item(&state.close)
        .separator()
        .item(&state.export)
        .item(&state.start_queue);
    app.manage(state);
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
            // The predefined item ends the process at once, without any event to stop it.
            .item(&item(QUIT, "Quit Cutdown", Some("CmdOrCtrl+Q"))?)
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

pub struct FileMenu {
    close: MenuItem<Wry>,
    export: MenuItem<Wry>,
    start_queue: MenuItem<Wry>,
}

impl FileMenu {
    fn update(&self, has_clip: bool, can_export: bool, can_start_queue: bool) -> tauri::Result<()> {
        self.close.set_enabled(has_clip)?;
        self.export.set_enabled(can_export)?;
        self.start_queue.set_enabled(can_start_queue)
    }
}

#[tauri::command]
pub fn set_menu_state(
    menu: tauri::State<'_, FileMenu>,
    has_clip: bool,
    can_export: bool,
    can_start_queue: bool,
) -> Result<(), String> {
    menu.update(has_clip, can_export, can_start_queue)
        .map_err(|e| e.to_string())
}
