use crate::{
    managed::Manifest,
    preview::PreviewManager,
    settings::{AppSettings, Discovery, FfmpegStatus, Store},
};
use cutdown_core::{
    CancellationToken, CutdownError, ExportEstimate, ExportProgress, FfmpegPaths,
    HardwareCapabilities, Result,
    presets::{self, Preset},
    probe_capabilities,
    queue::{BatchQueue, QueueItem},
};
use serde::Serialize;
use std::{collections::HashMap, path::Path, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBootstrap {
    ffmpeg_status: FfmpegStatus,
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
    ffmpeg: Discovery,
    /// The folder of a managed install that failed the last check.
    damaged: Option<String>,
    caps: watch::Sender<Option<HardwareCapabilities>>,
}

impl Configuration {
    fn new(settings: AppSettings, ffmpeg: Discovery) -> Self {
        Self {
            settings,
            ffmpeg,
            damaged: None,
            caps: watch::Sender::new(None),
        }
    }

    fn use_ffmpeg(&mut self, ffmpeg: Discovery) {
        self.ffmpeg = ffmpeg;
        self.caps = watch::Sender::new(None);
    }

    fn bootstrap(&self, store: &Store) -> Result<AppBootstrap> {
        let capabilities = self.caps.borrow().clone();
        Ok(AppBootstrap {
            ffmpeg_status: store.ffmpeg_status(&self.ffmpeg, self.damaged.as_deref()),
            capabilities_probing: self.ffmpeg.paths.is_ok() && capabilities.is_none(),
            capabilities,
            settings: self.settings.clone(),
            built_in_presets: presets::built_in_presets(),
            custom_presets: store.load_presets()?,
            config_warning: store.warning(),
        })
    }

    fn probe(&self, app: &AppHandle, store: &Store, force: bool) {
        let Ok(paths) = self.ffmpeg.paths.clone() else {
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
    progress: Option<ExportProgress>,
}

#[derive(Default)]
pub struct Jobs {
    pub single: Option<(String, CancellationToken)>,
    pub runner: Option<CancellationToken>,
    /// An FFmpeg download or install.
    pub installing: Option<CancellationToken>,
    pub queue: BatchQueue,
    pub estimates: HashMap<u64, ExportEstimate>,
    pub progress: Option<(u64, ExportProgress)>,
}

impl Jobs {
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
    pub preview: PreviewManager,
    pub jobs: Mutex<Jobs>,
    pub idle: tokio::sync::Notify,
}

impl AppState {
    pub fn new(app: &AppHandle) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let mut store = Store::new(app)?;
        let settings = store.load()?;
        let ffmpeg = store.start(&settings);
        let config = Configuration::new(settings, ffmpeg);
        Ok(Self {
            store,
            config: Mutex::new(config),
            probe_lock: Mutex::default(),
            estimate_lock: Default::default(),
            preview: tauri::async_runtime::block_on(PreviewManager::new(
                app.path().app_cache_dir()?.join("previews"),
            ))?,
            jobs: Mutex::default(),
            idle: Default::default(),
        })
    }

    pub fn probe(&self, app: &AppHandle) {
        self.config.lock().unwrap().probe(app, &self.store, false);
    }

    pub fn reprobe(&self, app: &AppHandle) -> Result<AppBootstrap> {
        let mut config = self.config.lock().unwrap();
        let ffmpeg = self.store.discover(&config.settings);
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
        // This reads hundreds of megabytes, so do it before locking the configuration.
        let damaged = self.store.find_damage();
        let mut config = self.config.lock().unwrap();
        config.damaged = damaged;
        let ffmpeg = self.store.discover(&config.settings);
        if ffmpeg.paths.as_ref().ok() == config.ffmpeg.paths.as_ref().ok() {
            config.ffmpeg = ffmpeg;
        } else {
            config.use_ffmpeg(ffmpeg);
            config.probe(app, &self.store, false);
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

    pub fn installation(&self) -> Result<Installation> {
        let config = self.config.lock().unwrap();
        Ok(Installation {
            paths: config.ffmpeg.paths.clone()?,
            caps: config.caps.subscribe(),
        })
    }

    pub fn bootstrap(&self) -> Result<AppBootstrap> {
        self.config.lock().unwrap().bootstrap(&self.store)
    }

    pub fn configure(&self, app: &AppHandle, settings: AppSettings) -> Result<AppBootstrap> {
        let mut config = self.config.lock().unwrap();
        self.store.save(&settings)?;
        if config.settings.custom_ffmpeg_path != settings.custom_ffmpeg_path
            || config.settings.custom_ffprobe_path != settings.custom_ffprobe_path
            || config.ffmpeg.paths.is_err()
        {
            let ffmpeg = self.store.discover(&settings);
            config.use_ffmpeg(ffmpeg);
            config.probe(app, &self.store, false);
        }
        config.settings = settings;
        config.bootstrap(&self.store)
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
            for token in [export, jobs.runner.as_ref(), jobs.installing.as_ref()]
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
                    "id": ids[1], "source": "next.mov", "destination": null,
                    "settings": cutdown_core::ExportSettings::default(), "status": "running"
                },
                "fileName": "next.mov", "durationSeconds": null, "resolutionLabel": null,
                "estimatedBytes": null, "progress": null
            })
        );
        jobs.runner.as_ref().unwrap().cancel();
        assert!(!jobs.snapshot().running);
        assert!(jobs.ensure_idle().is_err());
    }

    #[test]
    fn an_ffmpeg_install_blocks_exports_with_its_own_message() {
        let mut jobs = Jobs {
            installing: Some(CancellationToken::new()),
            ..Default::default()
        };
        let error = jobs.ensure_idle().unwrap_err();
        assert!(error.summary.starts_with("FFmpeg is being installed."));
        jobs.installing = None;
        assert!(jobs.ensure_idle().is_ok());
    }
}
