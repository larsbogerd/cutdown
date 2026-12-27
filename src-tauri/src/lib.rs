mod commands;
mod ffmpeg_install;
mod managed;
mod menu;
mod preview;
mod settings;
mod state;

use state::AppState;
use tauri::{Manager, RunEvent};

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            menu::install(app.handle())?;
            app.manage(AppState::new(app.handle())?);
            app.state::<AppState>().probe(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| menu::forward(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            menu::set_menu_state,
            commands::get_app_bootstrap,
            commands::reprobe_capabilities,
            commands::clear_preview_cache,
            commands::probe_clip,
            commands::clip_thumbnail,
            commands::prepare_preview,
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
            commands::queue_remove,
            commands::queue_reorder,
            commands::queue_clear_finished,
            commands::queue_start,
            commands::queue_stop,
        ])
        .build(tauri::generate_context!())
        .expect("could not initialize Cutdown")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<AppState>().shutdown();
            }
        });
}
