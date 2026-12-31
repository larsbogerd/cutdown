mod commands;
mod ffmpeg_install;
mod managed;
mod menu;
mod preview;
mod quit;
mod settings;
mod state;

use settings::WindowSize;
use state::AppState;
use tauri::{LogicalSize, Manager, PhysicalSize, RunEvent, WebviewWindow, Window, WindowEvent};

/// Gives the window the size of the last run, as far as it fits on this screen.
fn restore_window_size(window: &WebviewWindow, size: WindowSize) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(());
    };
    let scale = monitor.scale_factor();
    let work = monitor.work_area().size.to_logical::<f64>(scale);
    // The title bar and borders need room too.
    let (outer, inner) = (window.outer_size()?, window.inner_size()?);
    let frame = PhysicalSize::new(
        outer.width.saturating_sub(inner.width),
        outer.height.saturating_sub(inner.height),
    )
    .to_logical::<f64>(scale);
    let config = window.config().app.windows.first();
    let size = size.clamped(
        WindowSize {
            width: config.and_then(|c| c.min_width).unwrap_or_default(),
            height: config.and_then(|c| c.min_height).unwrap_or_default(),
        },
        WindowSize {
            width: work.width - frame.width,
            height: work.height - frame.height,
        },
    );
    window.set_size(LogicalSize::new(size.width, size.height))?;
    window.center()
}

/// Keeps the size of a normal window. A maximized or full screen size is not one to restore.
fn track_window_size(window: &Window) -> tauri::Result<()> {
    if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
        return Ok(());
    }
    let size = window
        .inner_size()?
        .to_logical::<f64>(window.scale_factor()?);
    if size.width > 0.0
        && size.height > 0.0
        && let Some(state) = window.try_state::<AppState>()
    {
        state.track_window_size(WindowSize {
            width: size.width,
            height: size.height,
        });
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(quit::QuitGuard::default())
        .setup(|app| {
            menu::install(app.handle())?;
            app.manage(AppState::new(app.handle())?);
            if let Some(window) = app.get_webview_window("main")
                && let Some(size) = app.state::<AppState>().window_size()
                && let Err(e) = restore_window_size(&window, size)
            {
                eprintln!("Could not restore the window size. {e}");
            }
            AppState::find_ffmpeg(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Resized(_))
                && window.label() == "main"
                && let Err(e) = track_window_size(window)
            {
                eprintln!("Could not read the window size. {e}");
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            menu::QUIT => {
                if quit::may_quit(app) {
                    app.exit(0);
                }
            }
            id => menu::forward(app, id),
        })
        .invoke_handler(tauri::generate_handler![
            menu::set_menu_state,
            quit::set_unsaved_edits,
            commands::get_app_bootstrap,
            commands::reprobe_capabilities,
            commands::clear_preview_cache,
            commands::probe_clip,
            commands::clip_thumbnail,
            commands::prepare_preview,
            commands::release_preview,
            commands::preview_quality_sample,
            commands::cancel_quality_sample,
            commands::estimate_export_cmd,
            commands::suggest_output_path,
            commands::start_export,
            commands::cancel_export,
            commands::save_custom_preset,
            commands::delete_custom_preset,
            commands::update_app_settings,
            commands::updater_configured,
            commands::relaunch_app,
            commands::reveal_in_folder,
            commands::open_download_page,
            ffmpeg_install::ffmpeg_install,
            ffmpeg_install::ffmpeg_install_cancel,
            ffmpeg_install::ffmpeg_check,
            commands::queue_list,
            commands::queue_add,
            commands::queue_bulk_add,
            commands::queue_update,
            commands::queue_duplicate,
            commands::queue_retry,
            commands::queue_cancel_item,
            commands::queue_remove,
            commands::queue_reorder,
            commands::queue_clear_finished,
            commands::queue_start,
            commands::queue_stop,
        ])
        .build(tauri::generate_context!())
        .expect("could not initialize Cutdown")
        .run(|app, event| match event {
            // The close button, Alt+F4 and File > Close Window. Without a window, Cutdown exits.
            RunEvent::WindowEvent {
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } => {
                if !quit::may_quit(app) {
                    api.prevent_close();
                }
            }
            RunEvent::Exit => {
                let state = app.state::<AppState>();
                state.save_window_size();
                state.shutdown();
            }
            _ => {}
        });
}
