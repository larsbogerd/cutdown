//! Asks before quitting would stop an export or lose queued items or edits.
use crate::state::{AppState, Jobs};
use cutdown_core::queue::QueueItemStatus;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Default)]
pub struct QuitGuard {
    /// Only the window knows about edits, so it reports every change.
    unsaved_edits: AtomicBool,
    asking: AtomicBool,
}

#[tauri::command]
pub fn set_unsaved_edits(guard: State<'_, QuitGuard>, unsaved: bool) {
    guard.unsaved_edits.store(unsaved, Ordering::Relaxed);
}

/// What quitting now would lose, or `None` when nothing would be lost.
fn warning(jobs: &Jobs, unsaved_edits: bool) -> Option<String> {
    let exporting = jobs.single.is_some() || jobs.runner.is_some();
    let waiting = jobs
        .queue
        .items()
        .iter()
        .filter(|item| matches!(item.status, QueueItemStatus::Pending))
        .count();
    let mut lines = Vec::new();
    if exporting {
        lines.push("The running export will stop.".to_owned());
    }
    match waiting {
        0 => {}
        1 => lines.push("1 waiting queue item will be cleared.".to_owned()),
        n => lines.push(format!("{n} waiting queue items will be cleared.")),
    }
    if unsaved_edits {
        lines.push("Your unsaved edits will be lost.".to_owned());
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// Whether Cutdown can quit right now. If not, this asks first and quits after a yes.
/// The exit itself stops a running export, see `AppState::shutdown`.
pub fn may_quit(app: &AppHandle) -> bool {
    let guard = app.state::<QuitGuard>();
    let message = warning(
        &app.state::<AppState>().jobs.lock().unwrap(),
        guard.unsaved_edits.load(Ordering::Relaxed),
    );
    let Some(message) = message else {
        return true;
    };
    if guard.asking.swap(true, Ordering::Relaxed) {
        return false;
    }
    // The window is still handling its own close event here, so open the dialog after it.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut dialog = app
            .dialog()
            .message(message)
            .title("Quit Cutdown?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Quit".into(),
                "Cancel".into(),
            ));
        if let Some(window) = app.get_webview_window("main") {
            // On macOS the question is attached to the window, which can be in the Dock.
            let _ = window.unminimize();
            let _ = window.set_focus();
            dialog = dialog.parent(&window);
        }
        let handle = app.clone();
        dialog.show(move |quit| {
            handle
                .state::<QuitGuard>()
                .asking
                .store(false, Ordering::Relaxed);
            if quit {
                handle.exit(0);
            }
        });
    });
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use cutdown_core::CancellationToken;

    #[test]
    fn an_idle_app_quits_without_a_question() {
        let mut jobs = Jobs::default();
        assert_eq!(warning(&jobs, false), None);

        let id = jobs.queue.add("done.mp4".into(), Default::default());
        jobs.queue.start_next().unwrap();
        jobs.queue.cancel(id).unwrap();
        assert_eq!(warning(&jobs, false), None);
    }

    #[test]
    fn a_running_export_waiting_items_and_edits_each_ask() {
        let single = Jobs {
            single: Some(("job".into(), CancellationToken::new())),
            ..Default::default()
        };
        assert_eq!(
            warning(&single, false).unwrap(),
            "The running export will stop."
        );

        let mut waiting = Jobs::default();
        waiting.queue.add("a.mp4".into(), Default::default());
        assert_eq!(
            warning(&waiting, false).unwrap(),
            "1 waiting queue item will be cleared."
        );

        assert_eq!(
            warning(&Jobs::default(), true).unwrap(),
            "Your unsaved edits will be lost."
        );
    }

    #[test]
    fn a_running_queue_lists_everything_that_is_lost() {
        let mut jobs = Jobs {
            runner: Some(CancellationToken::new()),
            ..Default::default()
        };
        jobs.queue.bulk_add(
            ["a.mp4".into(), "b.mp4".into(), "c.mp4".into()],
            &Default::default(),
        );
        jobs.queue.start_next().unwrap();
        assert_eq!(
            warning(&jobs, true).unwrap(),
            "The running export will stop.\n\
             2 waiting queue items will be cleared.\n\
             Your unsaved edits will be lost."
        );
    }
}
