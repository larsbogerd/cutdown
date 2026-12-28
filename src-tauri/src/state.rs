use crate::{
    managed::Manifest,
    preview::PreviewManager,
    settings::{AppSettings, Discovery, FfmpegStatus, Store, WindowSize},
};
use cutdown_core::{
    CancellationToken, CutdownError, ExportEstimate, ExportProgress, FfmpegPaths,
    HardwareCapabilities, Result,
    presets::{self, Preset},
    probe_capabilities,
    queue::{BatchQueue, QueueItem},
};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Semaphore, watch};

pub const THUMBNAIL_CONCURRENCY: usize = 3;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBootstrap {
    /// `None` while Cutdown still looks for FFmpeg. The `ffmpeg-ready` event brings it later.
    ffmpeg_status: Option<FfmpegStatus>,
    capabilities: Option<HardwareCapabilities>,
    capabilities_probing: bool,
    settings: AppSettings,
    built_in_presets: Vec<Preset>,
    custom_presets: Vec<Preset>,
    config_warning: Option<String>,
}

// Each invocation keeps one matched pair of binaries and probe results, even
// when the user changes installations while the invocation is in flight.
#[derive(Clone)]
pub struct Installation {
    pub paths: FfmpegPaths,
    caps: watch::Receiver<Option<HardwareCapabilities>>,
}

impl Installation {
    pub async fn capabilities(&self) -> Result<HardwareCapabilities> {
        let mut rx = self.caps.clone();
        let value = rx
            .wait_for(Option::is_some)
            .await
            .map_err(|_| CutdownError::new("Could not check FFmpeg capabilities."))?;
        Ok(value.as_ref().unwrap().clone())
    }
}

struct Configuration {
    settings: AppSettings,
    /// `None` until the first search ends.
    ffmpeg: Option<Discovery>,
    /// Becomes true together with `ffmpeg`.
    searched: watch::Sender<bool>,
    /// The folder of a managed install that failed the last check.
    damaged: Option<String>,
    caps: watch::Sender<Option<HardwareCapabilities>>,
}

impl Configuration {
    fn new(settings: AppSettings) -> Self {
        Self {
            settings,
            ffmpeg: None,
            searched: watch::Sender::new(false),
            damaged: None,
            caps: watch::Sender::new(None),
        }
    }

    fn use_ffmpeg(&mut self, ffmpeg: Discovery) {
        self.ffmpeg = Some(ffmpeg);
        self.caps = watch::Sender::new(None);
        self.searched.send_replace(true);
    }

    fn paths(&self) -> Option<&FfmpegPaths> {
        self.ffmpeg.as_ref()?.paths.as_ref().ok()
    }

    fn ffmpeg_status(&self, store: &Store) -> Option<FfmpegStatus> {
        let ffmpeg = self.ffmpeg.as_ref()?;
        Some(store.ffmpeg_status(ffmpeg, self.damaged.as_deref()))
    }

    fn bootstrap(&self, store: &Store) -> Result<AppBootstrap> {
        let capabilities = self.caps.borrow().clone();
        Ok(AppBootstrap {
            ffmpeg_status: self.ffmpeg_status(store),
            capabilities_probing: capabilities.is_none()
                && (self.ffmpeg.is_none() || self.paths().is_some()),
            capabilities,
            settings: self.settings.clone(),
            built_in_presets: presets::built_in_presets(),
            custom_presets: store.load_presets()?,
            config_warning: store.warning(),
        })
    }

    fn probe(&self, app: &AppHandle, store: &Store, force: bool) {
        let Some(paths) = self.paths().cloned() else {
            return;
        };
        let tx = self.caps.clone();
        let cache = store.capabilities.clone();
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<AppState>();
            let _guard = state.probe_lock.lock().unwrap();
            let current = state.config.lock().unwrap().caps.same_channel(&tx);
            if current
                && force
                && let Err(e) = std::fs::remove_file(&cache)
                && e.kind() != std::io::ErrorKind::NotFound
            {
                eprintln!("Could not clear the encoder cache. {e}");
            }
            let cache_file = (current && !(force && cache.exists())).then_some(cache.as_path());
            let caps = probe_capabilities(&paths, cache_file);
            tx.send_replace(Some(caps.clone()));
            let config = state.config.lock().unwrap();
            if config.caps.same_channel(&tx) {
                let _ = app.emit("capabilities-ready", caps);
            }
        });
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueStateEvent {
    items: Vec<QueueItemView>,
    running: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueItemView {
    item: QueueItem,
    file_name: String,
    duration_seconds: Option<f64>,
    resolution_label: Option<String>,
    estimated_bytes: Option<u64>,
    /// How many audio tracks the source has. `None` until the file is probed.
    audio_track_count: Option<usize>,
    progress: Option<ExportProgress>,
}

#[derive(Default)]
pub struct Jobs {
    pub single: Option<(String, CancellationToken)>,
    pub runner: Option<CancellationToken>,
    /// An FFmpeg download or install, optionally tagged with a client attempt ID.
    pub installing: Option<(Option<String>, CancellationToken)>,
    /// Client attempt IDs cancelled before `ffmpeg_install` registered its token.
    pub cancelled_install_attempts: HashSet<String>,
    pub queue: BatchQueue,
    /// The item the runner exports now. Taken when the user cancels only that item.
    pub running_item: Option<(u64, CancellationToken)>,
    pub estimates: HashMap<u64, ExportEstimate>,
    pub audio_tracks: HashMap<u64, usize>,
    pub progress: Option<(u64, ExportProgress)>,
}

impl Jobs {
    /// Registers an FFmpeg install attempt, returning `None` if this attempt ID was already
    /// cancelled before `ffmpeg_install` reached the backend.
    pub fn begin_install(
        &mut self,
        attempt_id: Option<String>,
    ) -> Result<Option<CancellationToken>> {
        self.ensure_idle()?;
        if let Some(id) = &attempt_id
            && self.cancelled_install_attempts.remove(id)
        {
            return Ok(None);
        }
        let token = CancellationToken::new();
        self.installing = Some((attempt_id, token.clone()));
        Ok(Some(token))
    }

    /// Cancels an active FFmpeg install, or remembers an early cancellation for `attempt_id` so a
    /// racing `ffmpeg_install` aborts before starting.
    pub fn cancel_install(&mut self, attempt_id: Option<String>) {
        if let Some((active_id, token)) = &self.installing
            && (attempt_id.is_none() || *active_id == attempt_id)
        {
            token.cancel();
            return;
        }
        if let Some(id) = attempt_id {
            if self.cancelled_install_attempts.len() >= 64 {
                self.cancelled_install_attempts.clear();
            }
            self.cancelled_install_attempts.insert(id);
        }
    }
    pub fn ensure_idle(&self) -> Result<()> {
        if self.single.is_some() || self.runner.is_some() {
            return Err(CutdownError::new(
                "An export is already running. Wait for it to finish or cancel it first.",
            ));
        }
        if self.installing.is_some() {
            return Err(CutdownError::new(
                "FFmpeg is being installed. Wait for it to finish or cancel it first.",
            ));
        }
        Ok(())
    }

    pub fn snapshot(&self) -> QueueStateEvent {
        let items = self
            .queue
            .items()
            .iter()
            .map(|item| {
                let estimate = self.estimates.get(&item.id);
                QueueItemView {
                    item: item.clone(),
                    file_name: item
                        .source
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    duration_seconds: estimate.map(|e| e.duration_seconds),
                    resolution_label: estimate
                        .map(|e| format!("{} × {}", e.dimensions.width, e.dimensions.height)),
                    estimated_bytes: estimate.map(|e| e.estimated_bytes),
                    audio_track_count: self.audio_tracks.get(&item.id).copied(),
                    progress: self
                        .progress
                        .as_ref()
                        .filter(|(id, _)| *id == item.id)
                        .map(|(_, p)| p.clone()),
                }
            })
            .collect();
        QueueStateEvent {
            items,
            running: self.runner.as_ref().is_some_and(|t| !t.is_cancelled()),
        }
    }

    pub fn publish(&self, app: &AppHandle) -> QueueStateEvent {
        let event = self.snapshot();
        let _ = app.emit("queue-updated", &event);
        event
    }
}

pub struct AppState {
    store: Store,
    config: Mutex<Configuration>,
    probe_lock: Mutex<()>,
    pub estimate_lock: tokio::sync::Mutex<()>,
    pub thumbnail_permits: Arc<Semaphore>,
    pub preview: PreviewManager,
    pub jobs: Mutex<Jobs>,
    pub idle: tokio::sync::Notify,
    /// The latest size of the window. It has its own lock, because `config` can be locked for
    /// seconds and a resize must not wait for that.
    window_size: Mutex<Option<WindowSize>>,
}

impl AppState {
    pub fn new(app: &AppHandle) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let mut store = Store::new(app)?;
        let settings = store.load()?;
        store.sweep(&settings);
        Ok(Self {
            store,
            config: Mutex::new(Configuration::new(settings)),
            probe_lock: Mutex::default(),
            estimate_lock: Default::default(),
            thumbnail_permits: Arc::new(Semaphore::new(THUMBNAIL_CONCURRENCY)),
            preview: tauri::async_runtime::block_on(PreviewManager::new(
                app.path().app_cache_dir()?.join("previews"),
            ))?,
            jobs: Mutex::default(),
            idle: Default::default(),
            window_size: Mutex::default(),
        })
    }

    /// Looks for FFmpeg in the background. This starts FFmpeg and ffprobe, which can take
    /// seconds on Windows, and the window cannot load its page while the main thread waits.
    pub fn find_ffmpeg(app: &AppHandle) {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<Self>();
            let (settings, damaged) = {
                let config = state.config.lock().unwrap();
                (config.settings.clone(), config.damaged.clone())
            };
            let ffmpeg = state.store.discover(&settings, damaged.as_deref());
            let mut config = state.config.lock().unwrap();
            // The user can choose or install another FFmpeg during the search.
            if config.ffmpeg.is_some() {
                return;
            }
            state.store.remove_leftover(&ffmpeg, &config.settings);
            config.use_ffmpeg(ffmpeg);
            let _ = app.emit("ffmpeg-ready", config.ffmpeg_status(&state.store));
            config.probe(&app, &state.store, false);
        });
    }

    pub fn reprobe(&self, app: &AppHandle) -> Result<AppBootstrap> {
        let mut config = self.config.lock().unwrap();
        let ffmpeg = self
            .store
            .discover(&config.settings, config.damaged.as_deref());
        if ffmpeg.managed.as_ref().map(|m| m.folder.as_str()) != config.damaged.as_deref() {
            config.damaged = None;
        }
        config.use_ffmpeg(ffmpeg);
        config.probe(app, &self.store, true);
        config.bootstrap(&self.store)
    }

    pub fn manifest(&self) -> &Manifest {
        &self.store.manifest
    }

    pub fn managed_root(&self) -> &Path {
        self.store.managed.root()
    }

    /// Compares the managed files with their hashes and looks for FFmpeg again.
    pub fn check_ffmpeg(&self, app: &AppHandle) -> Result<AppBootstrap> {
        self.check_ffmpeg_with(|config| config.probe(app, &self.store, false))
    }

    fn check_ffmpeg_with(&self, probe: impl FnOnce(&Configuration)) -> Result<AppBootstrap> {
        // This reads hundreds of megabytes, so do it before locking the configuration.
        let damaged = self.store.find_damage();
        let mut config = self.config.lock().unwrap();
        config.damaged = damaged;
        let ffmpeg = self
            .store
            .discover(&config.settings, config.damaged.as_deref());
        if config.ffmpeg.is_some() && ffmpeg.paths.as_ref().ok() == config.paths() {
            config.ffmpeg = Some(ffmpeg);
        } else {
            config.use_ffmpeg(ffmpeg);
            probe(&config);
        }
        config.bootstrap(&self.store)
    }

    pub fn invalidate_encoder(&self, installation: &Installation, encoder: &str) {
        let config = self.config.lock().unwrap();
        if !config.caps.subscribe().same_channel(&installation.caps) {
            return;
        }
        config.caps.send_modify(|current| {
            if let Some(caps) = current
                && let Err(e) = caps.invalidate_encoder(encoder, Some(&self.store.capabilities))
            {
                eprintln!("Could not update the encoder cache. {e}");
            }
        });
    }

    /// Waits for the first search, so a clip that opens right after the start still works.
    pub async fn installation(&self) -> Result<Installation> {
        let mut searched = self.config.lock().unwrap().searched.subscribe();
        let _ = searched.wait_for(|searched| *searched).await;
        let config = self.config.lock().unwrap();
        let ffmpeg = config
            .ffmpeg
            .as_ref()
            .ok_or_else(|| CutdownError::new("Could not look for FFmpeg."))?;
        Ok(Installation {
            paths: ffmpeg.paths.clone()?,
            caps: config.caps.subscribe(),
        })
    }

    pub fn bootstrap(&self) -> Result<AppBootstrap> {
        self.config.lock().unwrap().bootstrap(&self.store)
    }

    pub fn configure(&self, app: &AppHandle, settings: AppSettings) -> Result<AppBootstrap> {
        self.configure_with(settings, |config| config.probe(app, &self.store, false))
    }

    fn configure_with(
        &self,
        mut settings: AppSettings,
        probe: impl FnOnce(&Configuration),
    ) -> Result<AppBootstrap> {
        let mut config = self.config.lock().unwrap();
        // The frontend can hold an old value.
        settings.window_size = config.settings.window_size;
        let changed = config.settings.custom_ffmpeg() != settings.custom_ffmpeg();
        // Stays locked, so no export or install can start before the new FFmpeg is in place.
        let jobs = changed.then(|| self.jobs.lock().unwrap());
        if let Some(jobs) = &jobs {
            jobs.ensure_idle()?;
        }
        let broken = config.ffmpeg.as_ref().is_some_and(|f| f.paths.is_err());
        let found =
            (changed || broken).then(|| self.store.discover(&settings, config.damaged.as_deref()));
        // Only new paths can block a save, so that other settings still save when the old ones
        // stopped working.
        if changed && let Some(found) = &found {
            self.store.check_custom(&settings, found)?;
        }
        self.store.save(&settings)?;
        config.settings = settings;
        if let Some(found) = found {
            config.use_ffmpeg(found);
            probe(&config);
        }
        config.bootstrap(&self.store)
    }

    pub fn window_size(&self) -> Option<WindowSize> {
        self.config.lock().unwrap().settings.window_size
    }

    pub fn track_window_size(&self, size: WindowSize) {
        *self.window_size.lock().unwrap() = Some(size);
    }

    /// Writes the latest window size. Reads the file first, so that this does not undo what
    /// another running copy of Cutdown saved.
    pub fn save_window_size(&self) {
        let Some(size) = *self.window_size.lock().unwrap() else {
            return;
        };
        let mut config = self.config.lock().unwrap();
        config.settings.window_size = Some(size);
        let saved = self.store.load().and_then(|mut settings| {
            if settings.window_size == Some(size) {
                return Ok(());
            }
            settings.window_size = Some(size);
            self.store.save(&settings)
        });
        if let Err(e) = saved {
            eprintln!("Could not remember the window size. {e}");
        }
    }

    pub fn remember_folder(&self, output: &Path) {
        let mut config = self.config.lock().unwrap();
        if config.settings.remember_last_output_folder
            && let Some(parent) = output.parent()
        {
            config.settings.last_output_folder = Some(parent.to_string_lossy().into_owned());
            if let Err(e) = self.store.save(&config.settings) {
                eprintln!("Could not remember the last output folder. {e}");
            }
        }
    }

    pub fn output_folder(&self) -> Option<String> {
        let config = self.config.lock().unwrap();
        config
            .settings
            .last_output_folder
            .clone()
            .filter(|_| config.settings.remember_last_output_folder)
    }

    pub fn change_presets(&self, change: impl FnOnce(&Path) -> Result<()>) -> Result<Vec<Preset>> {
        let _guard = self.config.lock().unwrap();
        change(&self.store.presets)?;
        presets::load_presets(&self.store.presets)
    }

    pub fn shutdown(&self) {
        self.preview.shutdown();
        {
            let jobs = self.jobs.lock().unwrap();
            let export = jobs.single.as_ref().map(|(_, token)| token);
            let installing = jobs.installing.as_ref().map(|(_, token)| token);
            for token in [export, jobs.runner.as_ref(), installing]
                .into_iter()
                .flatten()
            {
                token.cancel();
            }
        }
        // Give the core runner time to reap FFmpeg and drop its private part directory, and an
        // FFmpeg install time to remove its unfinished files.
        tauri::async_runtime::block_on(async {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                self.preview.wait_for_cleanup().await;
                loop {
                    let notified = self.idle.notified();
                    if self.jobs.lock().unwrap().ensure_idle().is_ok() {
                        return;
                    }
                    notified.await;
                }
            })
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn queue_snapshot_preserves_failure_details_and_the_next_job() {
        let mut jobs = Jobs::default();
        let ids = jobs
            .queue
            .bulk_add(["bad.mkv".into(), "next.mov".into()], &Default::default());
        jobs.runner = Some(CancellationToken::new());
        assert!(jobs.ensure_idle().is_err());
        assert_eq!(jobs.queue.start_next().unwrap().id, ids[0]);
        let error =
            CutdownError::new("Invalid input").with_log("ffprobe".into(), "bad data".into());
        jobs.queue.finish(ids[0], Err(error)).unwrap();
        assert_eq!(jobs.queue.start_next().unwrap().id, ids[1]);
        let event = serde_json::to_value(jobs.snapshot()).unwrap();
        assert_eq!(event["running"], true);
        assert_eq!(
            event["items"][0]["item"]["status"],
            json!({
                "failed": {"kind": "other", "summary": "Invalid input", "ffmpegCommand": "ffprobe", "ffmpegStderr": "bad data"}
            })
        );
        assert_eq!(
            event["items"][1],
            json!({
                "item": {
                    "id": ids[1], "source": "next.mov", "destination": null, "folder": null,
                    "settings": cutdown_core::ExportSettings::default(), "status": "running"
                },
                "fileName": "next.mov", "durationSeconds": null, "resolutionLabel": null,
                "estimatedBytes": null, "audioTrackCount": null, "progress": null
            })
        );
        jobs.runner.as_ref().unwrap().cancel();
        assert!(!jobs.snapshot().running);
        assert!(jobs.ensure_idle().is_err());
    }

    async fn app_state(root: &Path, settings: AppSettings) -> AppState {
        AppState {
            store: crate::settings::tests::store(root),
            config: Mutex::new(Configuration::new(settings)),
            probe_lock: Mutex::default(),
            estimate_lock: Default::default(),
            thumbnail_permits: Arc::new(Semaphore::new(THUMBNAIL_CONCURRENCY)),
            preview: PreviewManager::new(root.join("previews")).await.unwrap(),
            jobs: Mutex::default(),
            idle: Default::default(),
            window_size: Mutex::default(),
        }
    }

    fn chosen(path: &Path) -> AppSettings {
        AppSettings {
            custom_ffmpeg_path: Some(path.to_string_lossy().into_owned()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn saving_a_broken_custom_ffmpeg_fails_and_changes_nothing() {
        let temp = tempfile::tempdir().unwrap();
        let state = app_state(temp.path(), AppSettings::default()).await;
        let save = |settings| state.configure_with(settings, |_| panic!("probed"));

        let error = save(chosen(&temp.path().join("gone"))).err().unwrap();
        assert_eq!(error.summary, "The ffmpeg path does not point to a file.");
        let mut settings = AppSettings {
            custom_ffprobe_path: Some(temp.path().join("gone").to_string_lossy().into()),
            ..Default::default()
        };
        let error = save(settings.clone()).err().unwrap();
        assert_eq!(error.summary, "The ffprobe path does not point to a file.");
        // A file that is not a program.
        let text = temp.path().join("notes.txt");
        std::fs::write(&text, b"notes").unwrap();
        settings.custom_ffprobe_path = Some(text.to_string_lossy().into());
        let error = save(settings).err().unwrap();
        assert!(error.summary.starts_with("That FFmpeg does not work."));

        assert_eq!(
            state.config.lock().unwrap().settings.custom_ffmpeg(),
            [None, None]
        );
        assert!(state.store.load().unwrap().custom_ffprobe_path.is_none());
        assert!(!temp.path().join("config/settings.json").exists());
    }

    #[tokio::test]
    async fn ffmpeg_paths_cannot_change_during_an_export_or_install() {
        let temp = tempfile::tempdir().unwrap();
        let old = chosen(&temp.path().join("old"));
        let state = app_state(temp.path(), old.clone()).await;
        let busy: [fn(&mut Jobs); 3] = [
            |jobs| jobs.single = Some(("job".into(), CancellationToken::new())),
            |jobs| jobs.runner = Some(CancellationToken::new()),
            |jobs| jobs.installing = Some((None, CancellationToken::new())),
        ];
        for start in busy {
            *state.jobs.lock().unwrap() = Jobs::default();
            start(&mut state.jobs.lock().unwrap());
            for next in [chosen(&temp.path().join("new")), AppSettings::default()] {
                let error = state.configure_with(next, |_| {}).err().unwrap();
                assert!(error.summary.contains("Wait for it to finish"));
            }
            assert_eq!(
                state.config.lock().unwrap().settings.custom_ffmpeg(),
                old.custom_ffmpeg()
            );

            // Other settings still save.
            let next = AppSettings {
                play_export_sound: false,
                ..old.clone()
            };
            state.configure_with(next, |_| {}).unwrap();
            assert!(!state.store.load().unwrap().play_export_sound);
        }
        *state.jobs.lock().unwrap() = Jobs::default();
        state
            .configure_with(AppSettings::default(), |_| {})
            .unwrap();
        assert_eq!(state.store.load().unwrap().custom_ffmpeg(), [None, None]);
    }

    #[tokio::test]
    async fn the_window_size_persists_and_the_frontend_cannot_undo_it() {
        let temp = tempfile::tempdir().unwrap();
        let state = app_state(temp.path(), AppSettings::default()).await;
        state.save_window_size();
        assert!(!temp.path().join("config/settings.json").exists());

        // Another running copy saved a setting in the meantime.
        let other = AppSettings {
            play_export_sound: false,
            ..Default::default()
        };
        state.store.save(&other).unwrap();
        let size = WindowSize {
            width: 1200.0,
            height: 750.0,
        };
        state.track_window_size(size);
        state.save_window_size();
        let saved = state.store.load().unwrap();
        assert_eq!(saved.window_size, Some(size));
        assert!(!saved.play_export_sound);
        assert_eq!(state.window_size(), Some(size));

        state
            .configure_with(AppSettings::default(), |_| {})
            .unwrap();
        assert_eq!(state.store.load().unwrap().window_size, Some(size));
    }

    #[tokio::test]
    async fn a_finished_job_does_not_move_later_jobs_to_its_folder() {
        use crate::commands::{add_item, default_destination};
        let temp = tempfile::tempdir().unwrap();
        let [clips, a, b] = ["clips", "a", "b"].map(|name| temp.path().join(name));
        let remember = AppSettings {
            remember_last_output_folder: true,
            last_output_folder: Some(b.to_string_lossy().into()),
            ..Default::default()
        };
        let forget = AppSettings {
            remember_last_output_folder: false,
            ..remember.clone()
        };
        // What an unnamed job uses, before and after the named job finishes.
        for (settings, before, after) in [(remember, &b, &a), (forget, &clips, &clips)] {
            let state = app_state(temp.path(), settings).await;
            let mut jobs = Jobs::default();
            let mut add = |name: &str, destination| {
                let folder = state.output_folder().map(Into::into);
                add_item(
                    &mut jobs,
                    clips.join(name),
                    Default::default(),
                    destination,
                    folder,
                )
                .unwrap()
            };
            add("one.mkv", Some(a.join("one.mp4")));
            add("two.mkv", None);

            let first = jobs.queue.start_next().unwrap();
            state.remember_folder(first.destination.as_ref().unwrap());
            let error = CutdownError::new("Already checked");
            jobs.queue.finish(first.id, Err(error)).unwrap();
            let folder = state.output_folder().map(Into::into);
            let source = clips.join("three.mkv");
            add_item(&mut jobs, source, Default::default(), None, folder).unwrap();

            for (name, folder) in [("two_cutdown.mp4", before), ("three_cutdown.mp4", after)] {
                let item = jobs.queue.start_next().unwrap();
                let output = default_destination(
                    &jobs,
                    &item.source,
                    item.folder.as_deref(),
                    item.settings.container,
                );
                assert_eq!(output.unwrap(), folder.join(name));
                jobs.queue.cancel(item.id).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn the_window_does_not_wait_for_the_first_ffmpeg_search_but_clips_do() {
        let temp = tempfile::tempdir().unwrap();
        let settings: AppSettings = serde_json::from_value(json!({
            "customFfmpegPath": temp.path().join("gone"),
            "customFfprobePath": temp.path().join("gone too"),
        }))
        .unwrap();
        let state = app_state(temp.path(), settings.clone()).await;
        let boot = || serde_json::to_value(state.bootstrap().unwrap()).unwrap();
        assert_eq!(boot()["ffmpegStatus"], json!(null));
        assert_eq!(boot()["capabilitiesProbing"], true);

        let mut clip = std::pin::pin!(state.installation());
        let early = tokio::time::timeout(std::time::Duration::from_millis(50), &mut clip).await;
        assert!(early.is_err());
        let found = state.store.discover(&settings, None);
        state.config.lock().unwrap().use_ffmpeg(found);
        let error = clip.await.err().unwrap();
        assert!(error.summary.contains("you chose"));
        assert_eq!(boot()["ffmpegStatus"]["status"], "custom_invalid");
        assert_eq!(boot()["capabilitiesProbing"], false);
    }

    #[test]
    fn an_ffmpeg_install_blocks_exports_with_its_own_message() {
        let mut jobs = Jobs {
            installing: Some((None, CancellationToken::new())),
            ..Default::default()
        };
        let error = jobs.ensure_idle().unwrap_err();
        assert!(error.summary.starts_with("FFmpeg is being installed."));
        jobs.installing = None;
        assert!(jobs.ensure_idle().is_ok());
    }

    #[test]
    fn early_install_cancellation_aborts_startup_for_matching_attempt() {
        let mut jobs = Jobs::default();
        jobs.cancel_install(Some("attempt-1".into()));
        // A racing install with the cancelled attempt ID aborts immediately before starting.
        assert!(
            jobs.begin_install(Some("attempt-1".into()))
                .unwrap()
                .is_none()
        );
        assert!(jobs.installing.is_none());

        // A later attempt starts normally and can be cancelled once running.
        let token = jobs
            .begin_install(Some("attempt-2".into()))
            .unwrap()
            .expect("second attempt should start");
        assert!(!token.is_cancelled());
        jobs.cancel_install(Some("attempt-1".into()));
        assert!(!token.is_cancelled());
        jobs.cancel_install(Some("attempt-2".into()));
        assert!(token.is_cancelled());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn check_ffmpeg_excludes_damaged_managed_binaries_from_active_installation() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let mut store = crate::settings::tests::store(temp.path());
        store.manifest = Manifest::parse(
            &json!({
                "schema": 1, "build": "9.1-1", "version": "9.1", "minimumSystemVersion": "999.0",
                "baseUrl": "https://example.com/ffmpeg/",
                "platforms": {
                    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH): {
                        "file": "ffmpeg.tar.xz", "size": 1, "sha256": "ab".repeat(32),
                        "files": {
                            "ffmpeg": { "size": 1, "sha256": "ab".repeat(32) },
                            "ffprobe": { "size": 1, "sha256": "ab".repeat(32) }
                        }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let ffmpeg_script = "#!/bin/sh\necho 'ffmpeg version 9.1 Copyright'\n";
        let ffprobe_script = "#!/bin/sh\necho 'ffprobe version 9.1 Copyright'\n";
        let install = crate::managed::tests::install(
            store.managed.root(),
            &store.manifest,
            [ffmpeg_script.as_bytes(), ffprobe_script.as_bytes()],
        );
        let dir = store.managed.dir(&install);
        for (name, body) in [("ffmpeg", ffmpeg_script), ("ffprobe", ffprobe_script)] {
            let p = dir.join(name);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let state = AppState {
            store,
            config: Mutex::new(Configuration::new(AppSettings::default())),
            probe_lock: Mutex::default(),
            estimate_lock: Default::default(),
            thumbnail_permits: Arc::new(Semaphore::new(THUMBNAIL_CONCURRENCY)),
            preview: PreviewManager::new(temp.path().join("previews"))
                .await
                .unwrap(),
            jobs: Mutex::default(),
            idle: Default::default(),
            window_size: Mutex::default(),
        };

        // Initially intact -> managed installation becomes active.
        let initial = state.store.discover(&AppSettings::default(), None);
        state.config.lock().unwrap().use_ffmpeg(initial);
        let active = state.installation().await.unwrap();
        assert_eq!(active.paths.ffmpeg, dir.join("ffmpeg"));

        // Tamper with managed ffmpeg so its hash fails even though `-version` still succeeds.
        std::fs::write(dir.join("ffmpeg"), format!("{ffmpeg_script}# tampered\n")).unwrap();
        std::fs::set_permissions(dir.join("ffmpeg"), std::fs::Permissions::from_mode(0o755))
            .unwrap();

        let boot = serde_json::to_value(state.check_ffmpeg_with(|_| {}).unwrap()).unwrap();
        assert_eq!(boot["ffmpegStatus"]["status"], "damaged");
        assert_eq!(boot["ffmpegStatus"]["available"], false);
        assert_eq!(boot["ffmpegStatus"]["ffmpegPath"], json!(null));
        // Active installation must refuse to return the damaged managed paths.
        assert!(state.installation().await.is_err());
    }
}
