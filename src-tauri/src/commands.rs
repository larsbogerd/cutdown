use crate::{
    preview::PreviewSession,
    settings::AppSettings,
    state::{AppBootstrap, AppState, Installation, Jobs, QueueStateEvent},
};
use cutdown_core::{
    CancellationToken, ContainerFormat, CropRect, CutdownError, ExportEstimate, ExportProgress,
    ExportResult, ExportSettings, MediaInfo, Result, estimate_export,
    ffmpeg::new_tokio_command,
    match_source_format,
    naming::{available_path, output_path},
    plan_export,
    presets::{self, Preset},
    probe_media,
    queue::{QueueItem, QueueItemStatus},
    runner::run_export_with_rejection,
};
use serde::Serialize;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

#[tauri::command]
pub fn get_app_bootstrap(state: State<'_, AppState>) -> Result<AppBootstrap> {
    state.bootstrap()
}

/// Whether this build can verify updates. The updater plugin only reads the public key after
/// a full download, so the frontend asks here before it makes any network request.
#[tauri::command]
pub fn updater_configured(app: AppHandle) -> bool {
    has_updater_pubkey(app.config().plugins.0.get("updater"))
}

fn has_updater_pubkey(updater: Option<&serde_json::Value>) -> bool {
    updater
        .and_then(|config| config.get("pubkey")?.as_str())
        .is_some_and(|key| !key.trim().is_empty())
}

#[tauri::command]
pub fn reprobe_capabilities(app: AppHandle, state: State<'_, AppState>) -> Result<AppBootstrap> {
    state.reprobe(&app)
}

#[tauri::command]
pub fn clear_preview_cache(state: State<'_, AppState>) -> u64 {
    state.preview.clear_cache()
}

async fn inspect(installation: &Installation, path: PathBuf) -> Result<MediaInfo> {
    let paths = installation.paths.clone();
    tokio::task::spawn_blocking(move || probe_media(&paths, &path))
        .await
        .map_err(|e| CutdownError::new(format!("Could not inspect the clip. {e}")))?
}

#[tauri::command]
pub async fn probe_clip(state: State<'_, AppState>, path: String) -> Result<MediaInfo> {
    inspect(&state.installation().await?, path.into()).await
}

async fn extract_thumbnail(
    permits: &tokio::sync::Semaphore,
    ffmpeg: &Path,
    source: &Path,
    at: f64,
    crop: Option<CropRect>,
) -> Result<Vec<u8>> {
    let _permit = permits
        .acquire()
        .await
        .map_err(|_| CutdownError::new("No thumbnail is available."))?;
    let mut filter = String::new();
    if let Some(c) = crop {
        filter = format!("crop={}:{}:{}:{},", c.width, c.height, c.x, c.y);
    }
    // Twice the size it is shown at, for high-density displays.
    filter += "scale=144:96:force_original_aspect_ratio=decrease,setsar=1";
    let mut cmd = new_tokio_command(ffmpeg);
    cmd.kill_on_drop(true)
        .args(["-nostdin", "-hide_banner", "-loglevel", "error"])
        .args(["-ss", &format!("{:.3}", at.max(0.0)), "-i"])
        .arg(source)
        .args(["-map", "0:V:0", "-frames:v", "1", "-vf", &filter])
        .args(["-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"]);
    let output = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| CutdownError::new("Creating the thumbnail took too long."))??;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(CutdownError::new("No thumbnail is available."));
    }
    Ok(output.stdout)
}

/// One small JPEG frame for a queue row, cropped like the export.
#[tauri::command]
pub async fn clip_thumbnail(
    state: State<'_, AppState>,
    source: PathBuf,
    at: f64,
    crop: Option<CropRect>,
) -> Result<tauri::ipc::Response> {
    let ffmpeg = state.installation().await?.paths.ffmpeg;
    let bytes = extract_thumbnail(&state.thumbnail_permits, &ffmpeg, &source, at, crop).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn release_preview(
    state: State<'_, AppState>,
    session_id: Option<String>,
    request_seq: Option<u64>,
) {
    state
        .preview
        .release_preview(session_id.as_deref(), request_seq);
}

#[tauri::command]
pub async fn prepare_preview(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    force_proxy: Option<bool>,
    request_seq: Option<u64>,
) -> Result<PreviewSession> {
    let token = state.preview.begin_with_seq(request_seq);
    let installation = state.installation().await?;
    let media = inspect(&installation, path.into()).await?;
    let force_proxy = force_proxy.unwrap_or(false);
    let caps = if force_proxy || media.video.is_hdr || crate::preview::needs_proxy(&media) {
        installation.capabilities().await?
    } else {
        Default::default()
    };
    state
        .preview
        .prepare_preview(
            token,
            installation.paths.ffmpeg,
            media,
            caps,
            force_proxy,
            move |event| {
                let _ = app.emit("preview-ready", event);
            },
        )
        .await
}

#[tauri::command]
pub async fn estimate_export_cmd(
    state: State<'_, AppState>,
    media: MediaInfo,
    settings: ExportSettings,
) -> Result<ExportEstimate> {
    let caps = state.installation().await?.capabilities().await?;
    estimate_export(&media, &settings, &caps)
}

fn reserved_destinations(jobs: &Jobs) -> HashSet<PathBuf> {
    jobs.queue
        .items()
        .iter()
        .filter(|item| {
            matches!(
                item.status,
                QueueItemStatus::Pending | QueueItemStatus::Running
            )
        })
        .filter_map(|item| item.destination.clone())
        .collect()
}

/// A free name for the copy of a job, based on the name of the original. Unlike
/// `reserved_destinations`, this also skips the names of finished jobs.
fn duplicate_destination(jobs: &Jobs, id: u64) -> Result<PathBuf> {
    let items = jobs.queue.items();
    let original = items
        .iter()
        .find(|item| item.id == id)
        .ok_or_else(|| CutdownError::new("This job has been removed."))?;
    let saved = |item: &QueueItem| match &item.status {
        QueueItemStatus::Completed(result) => Some(result.output_path.clone()),
        _ => None,
    };
    let mut reserved: HashSet<PathBuf> = items
        .iter()
        .flat_map(|item| [item.destination.clone(), saved(item)])
        .flatten()
        .collect();
    // A job without a destination picks its default name when it starts.
    for item in items.iter().filter(|item| {
        item.destination.is_none()
            && matches!(
                item.status,
                QueueItemStatus::Pending | QueueItemStatus::Running
            )
    }) {
        if let Ok(path) = output_path(
            &item.source,
            item.folder.as_deref(),
            item.settings.container,
            &reserved,
        ) {
            reserved.insert(path);
        }
    }
    match original.destination.clone().or_else(|| saved(original)) {
        Some(path) => available_path(&path, &reserved),
        None => output_path(
            &original.source,
            original.folder.as_deref(),
            original.settings.container,
            &reserved,
        ),
    }
}

#[tauri::command]
pub fn suggest_output_path(
    state: State<'_, AppState>,
    source: String,
    folder: Option<String>,
    container: ContainerFormat,
) -> Result<String> {
    let folder = folder.or_else(|| state.output_folder());
    let reserved = reserved_destinations(&state.jobs.lock().unwrap());
    let path = output_path(
        Path::new(&source),
        folder.as_deref().map(Path::new),
        container,
        &reserved,
    )?;
    Ok(path.to_string_lossy().into_owned())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportProgressEvent {
    job_id: String,
    queue_item_id: Option<u64>,
    progress: ExportProgress,
}

/// The file of a job that has no name yet. This takes the folder of the job and not the
/// remembered one, which an earlier job of the same run can have changed.
pub(crate) fn default_destination(
    jobs: &Jobs,
    source: &Path,
    folder: Option<&Path>,
    container: ContainerFormat,
) -> Result<PathBuf> {
    output_path(source, folder, container, &reserved_destinations(jobs))
}

struct Job {
    id: String,
    queue_item_id: Option<u64>,
    token: CancellationToken,
    destination: Option<PathBuf>,
    folder: Option<PathBuf>,
}

impl Job {
    async fn run(
        self,
        app: &AppHandle,
        installation: Installation,
        media: MediaInfo,
        settings: ExportSettings,
    ) -> Result<ExportResult> {
        let state = app.state::<AppState>();
        let caps = tokio::select! {
            _ = self.token.cancelled() => return Err(CutdownError::cancelled()),
            caps = installation.capabilities() => caps?,
        };
        let plan = plan_export(&media, &settings, &caps)?;
        if let Some(id) = self.queue_item_id {
            let mut jobs = state.jobs.lock().unwrap();
            let (matched, _) = match_source_format(&media, &settings, &caps);
            jobs.queue.set_matched_format(id, &matched);
            jobs.estimates.insert(id, plan.estimate.clone());
            jobs.audio_tracks.insert(id, media.audio_tracks.len());
            jobs.publish(app);
        }
        let destination = match &self.destination {
            Some(path) => path.clone(),
            None => default_destination(
                &state.jobs.lock().unwrap(),
                &media.path,
                self.folder.as_deref(),
                plan.container,
            )?,
        };
        let result = run_export_with_rejection(
            &installation.paths,
            &plan,
            &destination,
            &caps,
            &self.token,
            |progress| {
                if let Some(id) = self.queue_item_id {
                    state.jobs.lock().unwrap().progress = Some((id, progress.clone()));
                }
                let _ = app.emit(
                    "export-progress",
                    ExportProgressEvent {
                        job_id: self.id.clone(),
                        queue_item_id: self.queue_item_id,
                        progress,
                    },
                );
            },
            |encoder| state.invalidate_encoder(&installation, encoder),
        )
        .await?;
        if self.destination.is_some() {
            state.remember_folder(&result.output_path);
        }
        Ok(result)
    }
}

#[tauri::command]
pub async fn start_export(
    app: AppHandle,
    state: State<'_, AppState>,
    media: MediaInfo,
    settings: ExportSettings,
    destination: String,
    job_id: Option<String>,
) -> Result<ExportResult> {
    let installation = state.installation().await?;
    let job = Job {
        id: job_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
        queue_item_id: None,
        token: CancellationToken::new(),
        destination: Some(destination.into()),
        folder: None,
    };
    {
        let mut jobs = state.jobs.lock().unwrap();
        jobs.ensure_idle()?;
        state.preview.cancel_sample(None);
        jobs.single = Some((job.id.clone(), job.token.clone()));
    }
    let outcome = job.run(&app, installation, media, settings).await;
    state.jobs.lock().unwrap().single = None;
    state.idle.notify_one();
    if outcome.is_ok() {
        let _ = app.emit("export-completed", ());
    }
    outcome
}

#[tauri::command]
pub fn cancel_export(state: State<'_, AppState>, job_id: Option<String>) -> Result<()> {
    let jobs = state.jobs.lock().unwrap();
    if let Some((id, token)) = &jobs.single
        && job_id.as_ref().is_none_or(|target| target == id)
    {
        token.cancel();
    }
    Ok(())
}

#[tauri::command]
pub fn save_custom_preset(state: State<'_, AppState>, preset: Preset) -> Result<Vec<Preset>> {
    state.change_presets(|path| presets::save_preset(path, preset))
}

#[tauri::command]
pub fn delete_custom_preset(state: State<'_, AppState>, name: String) -> Result<Vec<Preset>> {
    state.change_presets(|path| presets::delete_preset(path, &name).map(|_| ()))
}

#[tauri::command]
pub fn update_app_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppBootstrap> {
    state.configure(&app, settings)
}

/// Returns the enclosing `.app` bundle root when `exe` is `<name>.app/Contents/MacOS/<bin>`.
#[cfg(any(target_os = "macos", test))]
fn macos_bundle_root(exe: &Path) -> Option<PathBuf> {
    let macos = exe
        .parent()
        .filter(|p| p.file_name() == Some(std::ffi::OsStr::new("MacOS")))?;
    let contents = macos
        .parent()
        .filter(|p| p.file_name() == Some(std::ffi::OsStr::new("Contents")))?;
    let bundle = contents.parent()?;
    (bundle.extension() == Some(std::ffi::OsStr::new("app"))).then(|| bundle.to_path_buf())
}

/// Relaunches Cutdown, bringing it to the foreground on macOS (unlike `tauri::AppHandle::restart`,
/// which passes `-g` to `/usr/bin/open`).
#[tauri::command]
pub fn relaunch_app(app: AppHandle) -> Result<()> {
    #[cfg(target_os = "macos")]
    if let Some(bundle) = std::env::current_exe()
        .ok()
        .and_then(|exe| macos_bundle_root(&exe))
    {
        std::process::Command::new("/usr/bin/open")
            .arg("-n")
            .arg(&bundle)
            .spawn()?;
        app.exit(0);
        return Ok(());
    }
    app.restart();
}

#[tauri::command]
pub async fn reveal_in_folder(path: String) -> Result<()> {
    let path = std::path::absolute(path)?;
    if !path.try_exists()? {
        return Err(CutdownError::new("This file no longer exists."));
    }
    #[cfg(target_os = "macos")]
    let status = tokio::process::Command::new("open")
        .arg("-R")
        .arg(&path)
        .status()
        .await?;
    #[cfg(target_os = "windows")]
    let status = tokio::process::Command::new("explorer.exe")
        .arg("/select,")
        .arg(&path)
        .status()
        .await?;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let status = tokio::process::Command::new("xdg-open")
        .arg(path.parent().unwrap_or(&path))
        .status()
        .await?;
    if !status.success() && !cfg!(target_os = "windows") {
        return Err(CutdownError::new("Could not open the containing folder."));
    }
    Ok(())
}

/// Opens the page with the latest release. A portable copy cannot replace itself, because the
/// updater would install a second, normal copy of Cutdown.
#[tauri::command]
pub async fn open_download_page() -> Result<()> {
    const PAGE: &str = "https://github.com/larsbogerd/cutdown/releases/latest";
    #[cfg(target_os = "macos")]
    let mut command = tokio::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = tokio::process::Command::new("rundll32.exe");
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = tokio::process::Command::new("xdg-open");
    if !command.arg(PAGE).status().await?.success() {
        return Err(CutdownError::new(format!(
            "Could not open your browser. Go to {PAGE}"
        )));
    }
    Ok(())
}

#[tauri::command]
pub fn queue_list(state: State<'_, AppState>) -> Result<QueueStateEvent> {
    Ok(state.jobs.lock().unwrap().snapshot())
}

fn modify(
    app: &AppHandle,
    change: impl FnOnce(&mut Jobs) -> Result<()>,
) -> Result<QueueStateEvent> {
    let state = app.state::<AppState>();
    let mut jobs = state.jobs.lock().unwrap();
    change(&mut jobs)?;
    Ok(jobs.publish(app))
}

#[tauri::command]
pub fn queue_add(
    app: AppHandle,
    source: String,
    settings: ExportSettings,
    destination: Option<String>,
) -> Result<QueueStateEvent> {
    let folder = app.state::<AppState>().output_folder();
    estimate_pending(&app, |jobs| {
        add_item(
            jobs,
            source.into(),
            settings,
            destination.map(PathBuf::from),
            folder.map(PathBuf::from),
        )
        .map(|id| vec![id])
    })
}

pub(crate) fn add_item(
    jobs: &mut Jobs,
    source: PathBuf,
    settings: ExportSettings,
    mut destination: Option<PathBuf>,
    folder: Option<PathBuf>,
) -> Result<u64> {
    // Two clicks on Add can reuse the same suggestion before the UI refreshes.
    if let Some(path) = &mut destination {
        let reserved = reserved_destinations(jobs);
        if reserved.contains(path) {
            *path = available_path(path, &reserved)?;
        }
    }
    let folder = folder.or_else(|| source.parent().map(Path::to_owned));
    let id = jobs.queue.add(source, settings.clone());
    jobs.queue.set_folder(id, folder)?;
    if destination.is_some() {
        jobs.queue.update(id, settings, destination)?;
    }
    Ok(id)
}

fn duplicate_item(jobs: &mut Jobs, id: u64) -> Result<u64> {
    let destination = duplicate_destination(jobs, id)?;
    jobs.queue.duplicate(id, destination)
}

fn retry_item(jobs: &mut Jobs, id: u64) -> Result<()> {
    let mut destination = jobs
        .queue
        .items()
        .iter()
        .find(|item| item.id == id)
        .and_then(|item| item.destination.clone());
    // Another job can have claimed the name since this one ended.
    if let Some(path) = &mut destination {
        let reserved = reserved_destinations(jobs);
        if reserved.contains(path) {
            *path = available_path(path, &reserved)?;
        }
    }
    jobs.queue.retry(id, destination)
}

/// Cancels one running export. The runner then goes on with the next item.
fn cancel_item(jobs: &mut Jobs, id: u64) -> Result<()> {
    if let Some((_, token)) = jobs.running_item.take_if(|(running, _)| *running == id) {
        token.cancel();
    }
    // Otherwise it already ended or is being cancelled.
    Ok(())
}

fn pending(jobs: &Jobs, id: u64) -> Option<&QueueItem> {
    jobs.queue
        .items()
        .iter()
        .find(|item| item.id == id && matches!(item.status, QueueItemStatus::Pending))
}

fn apply_estimate(
    jobs: &mut Jobs,
    id: u64,
    settings: &ExportSettings,
    matched: &ExportSettings,
    estimate: ExportEstimate,
) -> bool {
    if pending(jobs, id).is_none_or(|row| &row.settings != settings) {
        return false;
    }
    jobs.queue.set_matched_format(id, matched);
    jobs.estimates.insert(id, estimate);
    true
}

/// Returns whether this changed the row. The item can be gone after the probe.
fn set_audio_tracks(jobs: &mut Jobs, id: u64, count: usize) -> bool {
    jobs.queue.items().iter().any(|item| item.id == id)
        && jobs.audio_tracks.insert(id, count) != Some(count)
}

fn estimate_pending(
    app: &AppHandle,
    change: impl FnOnce(&mut Jobs) -> Result<Vec<u64>>,
) -> Result<QueueStateEvent> {
    let state = app.state::<AppState>();
    let (ids, event) = {
        let mut jobs = state.jobs.lock().unwrap();
        (change(&mut jobs)?, jobs.publish(app))
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        for id in ids {
            // Serialize background ffprobe calls even across repeated single adds.
            let _guard = state.estimate_lock.lock().await;
            let Some(item) = pending(&state.jobs.lock().unwrap(), id).cloned() else {
                continue;
            };
            let Ok(installation) = state.installation().await else {
                break;
            };
            let Ok(media) = inspect(&installation, item.source).await else {
                continue;
            };
            {
                // Shown even when this file has no estimate.
                let mut jobs = state.jobs.lock().unwrap();
                if set_audio_tracks(&mut jobs, id, media.audio_tracks.len()) {
                    jobs.publish(&app);
                }
            }
            let Ok(caps) = installation.capabilities().await else {
                continue;
            };
            let Ok(estimate) = estimate_export(&media, &item.settings, &caps) else {
                continue;
            };
            let (matched, _) = match_source_format(&media, &item.settings, &caps);
            let mut jobs = state.jobs.lock().unwrap();
            if apply_estimate(&mut jobs, id, &item.settings, &matched, estimate) {
                jobs.publish(&app);
            }
        }
    });
    Ok(event)
}

#[tauri::command]
pub fn queue_bulk_add(
    app: AppHandle,
    sources: Vec<String>,
    settings: ExportSettings,
    folder: Option<String>,
) -> Result<QueueStateEvent> {
    let folder = folder.or_else(|| app.state::<AppState>().output_folder());
    estimate_pending(&app, |jobs| {
        sources
            .into_iter()
            .map(|source| {
                let folder = folder.clone().map(PathBuf::from);
                add_item(jobs, source.into(), settings.clone(), None, folder)
            })
            .collect()
    })
}

#[tauri::command]
pub fn queue_update(
    app: AppHandle,
    id: u64,
    settings: ExportSettings,
    destination: Option<String>,
) -> Result<QueueStateEvent> {
    estimate_pending(&app, |jobs| {
        jobs.queue
            .update(id, settings, destination.map(PathBuf::from))?;
        jobs.estimates.remove(&id);
        Ok(vec![id])
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicatedItem {
    state: QueueStateEvent,
    duplicated_item_id: u64,
}

#[tauri::command]
pub fn queue_duplicate(app: AppHandle, id: u64) -> Result<DuplicatedItem> {
    let mut duplicated_item_id = 0;
    let state = estimate_pending(&app, |jobs| {
        duplicated_item_id = duplicate_item(jobs, id)?;
        Ok(vec![duplicated_item_id])
    })?;
    Ok(DuplicatedItem {
        state,
        duplicated_item_id,
    })
}

#[tauri::command]
pub fn queue_retry(app: AppHandle, id: u64) -> Result<QueueStateEvent> {
    estimate_pending(&app, |jobs| {
        retry_item(jobs, id)?;
        Ok(vec![id])
    })
}

#[tauri::command]
pub fn queue_cancel_item(app: AppHandle, id: u64) -> Result<QueueStateEvent> {
    modify(&app, |jobs| cancel_item(jobs, id))
}

#[tauri::command]
pub fn queue_remove(app: AppHandle, id: u64) -> Result<QueueStateEvent> {
    modify(&app, |jobs| {
        jobs.queue.remove(id)?;
        jobs.estimates.remove(&id);
        jobs.audio_tracks.remove(&id);
        Ok(())
    })
}

#[tauri::command]
pub fn queue_reorder(app: AppHandle, id: u64, to: usize) -> Result<QueueStateEvent> {
    modify(&app, |jobs| jobs.queue.reorder(id, to))
}

#[tauri::command]
pub fn queue_clear_finished(app: AppHandle) -> Result<QueueStateEvent> {
    modify(&app, |jobs| {
        let finished: Vec<_> = jobs
            .queue
            .items()
            .iter()
            .filter(|item| {
                !matches!(
                    item.status,
                    QueueItemStatus::Pending | QueueItemStatus::Running
                )
            })
            .map(|item| item.id)
            .collect();
        for id in finished {
            jobs.queue.remove(id)?;
            jobs.estimates.remove(&id);
            jobs.audio_tracks.remove(&id);
        }
        Ok(())
    })
}

async fn run_item(
    app: &AppHandle,
    item: QueueItem,
    token: &CancellationToken,
) -> Result<ExportResult> {
    let state = app.state::<AppState>();
    let (installation, media) = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(CutdownError::cancelled()),
        found = async {
            let installation = state.installation().await?;
            let media = inspect(&installation, item.source).await?;
            Result::Ok((installation, media))
        } => found?,
    };
    Job {
        id: Uuid::new_v4().to_string(),
        queue_item_id: Some(item.id),
        token: token.clone(),
        destination: item.destination,
        folder: item.folder,
    }
    .run(app, installation, media, item.settings)
    .await
}

// Finished rows can be removed during a run or retained from earlier runs.
// Only the items actually processed by this runner count toward completion.
#[derive(Default)]
struct QueueRun {
    had_success: bool,
    had_error: bool,
}

impl QueueRun {
    fn record(&mut self, success: bool) {
        if success {
            self.had_success = true;
        } else {
            self.had_error = true;
        }
    }

    fn succeeded(&self, token: &CancellationToken) -> bool {
        self.had_success && !self.had_error && !token.is_cancelled()
    }
}

fn finish_item(jobs: &mut Jobs, run: &mut QueueRun, id: u64, outcome: Result<ExportResult>) {
    jobs.progress = None;
    // `cancel_item` takes this. After Stop queue it is still here.
    let stopped_with_queue = jobs.running_item.take().is_some();
    let cancelled = outcome
        .as_ref()
        .is_err_and(|e| e.kind == cutdown_core::ErrorKind::Cancelled);
    // Cancelling one item is a choice, not a failure of the run.
    if !cancelled {
        run.record(outcome.is_ok());
    }
    // BatchQueue disallows editing or removing a claimed item.
    if cancelled && stopped_with_queue {
        jobs.queue.requeue(id)
    } else {
        jobs.queue.finish(id, outcome)
    }
    .expect("queue runner owns the claimed item");
}

async fn run_queue(app: AppHandle, token: CancellationToken) {
    let state = app.state::<AppState>();
    let mut run = QueueRun::default();
    loop {
        let item_token = token.child_token();
        let item = {
            let mut jobs = state.jobs.lock().unwrap();
            let next = if token.is_cancelled() {
                None
            } else {
                jobs.queue.start_next()
            };
            let Some(item) = next else {
                jobs.runner = None;
                jobs.publish(&app);
                state.idle.notify_one();
                break;
            };
            jobs.running_item = Some((item.id, item_token.clone()));
            jobs.publish(&app);
            item
        };
        let id = item.id;
        let outcome = run_item(&app, item, &item_token).await;
        let mut jobs = state.jobs.lock().unwrap();
        finish_item(&mut jobs, &mut run, id, outcome);
        jobs.publish(&app);
    }
    if run.succeeded(&token) {
        let _ = app.emit("export-completed", ());
    }
}

#[tauri::command]
pub fn queue_start(app: AppHandle) -> Result<QueueStateEvent> {
    let token = CancellationToken::new();
    let event = modify(&app, |jobs| {
        jobs.ensure_idle()?;
        app.state::<AppState>().preview.cancel_sample(None);
        jobs.runner = Some(token.clone());
        Ok(())
    })?;
    tauri::async_runtime::spawn(run_queue(app, token));
    Ok(event)
}

#[tauri::command]
pub fn queue_stop(app: AppHandle) -> Result<QueueStateEvent> {
    modify(&app, |jobs| {
        if let Some(token) = &jobs.runner {
            token.cancel();
        }
        Ok(())
    })
}

#[tauri::command]
pub fn cancel_quality_sample(state: State<'_, AppState>, request_id: String) {
    state.preview.cancel_sample(Some(&request_id));
}

#[tauri::command]
pub async fn preview_quality_sample(
    state: State<'_, AppState>,
    request_id: String,
    media: MediaInfo,
    settings: ExportSettings,
    current_time: f64,
) -> Result<crate::preview::QualitySample> {
    let installation = state.installation().await?;
    let token = {
        let jobs = state.jobs.lock().unwrap();
        jobs.ensure_idle()?;
        state.preview.begin_sample(request_id)
    };
    tokio::select! {
        biased;
        _ = token.cancelled() => Err(CutdownError::cancelled()),
        result = async {
            let caps = installation.capabilities().await?;
            let plan = plan_export(&media,&settings,&caps)?;
            state.preview.quality_sample(&installation.paths.ffmpeg,plan,current_time,caps.tone_map).await
        } => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_nonempty_successful_queue_run_signals_completion() {
        let token = CancellationToken::new();
        let mut run = QueueRun::default();
        assert!(!run.succeeded(&token));
        run.record(true);
        run.record(true);
        assert!(run.succeeded(&token));
        run.record(false);
        run.record(true);
        assert!(!run.succeeded(&token));

        let mut next = QueueRun::default();
        next.record(true);
        assert!(next.succeeded(&token));
        token.cancel();
        assert!(!next.succeeded(&token));
    }

    #[test]
    fn retry_keeps_the_name_unless_another_job_took_it() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("game_cutdown.mp4");
        let mut jobs = Jobs::default();
        let add = |jobs: &mut Jobs| {
            let source = dir.path().join("game.mkv");
            add_item(jobs, source, Default::default(), Some(first.clone()), None).unwrap()
        };
        let id = add(&mut jobs);
        let fail = |jobs: &mut Jobs| {
            assert_eq!(jobs.queue.start_next().unwrap().id, id);
            let error = CutdownError::new("Disk full");
            jobs.queue.finish(id, Err(error)).unwrap();
        };
        assert!(retry_item(&mut jobs, id).is_err());
        fail(&mut jobs);
        retry_item(&mut jobs, id).unwrap();
        assert_eq!(pending(&jobs, id).unwrap().destination, Some(first.clone()));

        fail(&mut jobs);
        add(&mut jobs);
        retry_item(&mut jobs, id).unwrap();
        assert_eq!(
            pending(&jobs, id).unwrap().destination,
            Some(dir.path().join("game_cutdown_2.mp4"))
        );
    }

    #[test]
    fn cancelling_one_item_leaves_the_queue_running() {
        let runner = CancellationToken::new();
        let mut jobs = Jobs {
            runner: Some(runner.clone()),
            ..Default::default()
        };
        let ids = jobs.queue.bulk_add(
            ["a".into(), "b".into(), "c".into()],
            &ExportSettings::default(),
        );
        let start = |jobs: &mut Jobs| {
            let id = jobs.queue.start_next().unwrap().id;
            let token = runner.child_token();
            jobs.running_item = Some((id, token.clone()));
            token
        };
        let mut run = QueueRun::default();

        let token = start(&mut jobs);
        // A row that no longer runs can't cancel the current export.
        cancel_item(&mut jobs, ids[1]).unwrap();
        assert!(!token.is_cancelled());
        cancel_item(&mut jobs, ids[0]).unwrap();
        cancel_item(&mut jobs, ids[0]).unwrap();
        assert!(token.is_cancelled() && !runner.is_cancelled());
        finish_item(&mut jobs, &mut run, ids[0], Err(CutdownError::cancelled()));
        assert!(matches!(
            jobs.queue.items()[0].status,
            QueueItemStatus::Cancelled
        ));

        // The next export is not affected, and stopping the queue keeps it pending.
        let token = start(&mut jobs);
        assert!(!token.is_cancelled());
        runner.cancel();
        assert!(token.is_cancelled());
        finish_item(&mut jobs, &mut run, ids[1], Err(CutdownError::cancelled()));
        assert_eq!(jobs.queue.next_pending().unwrap().id, ids[1]);
        assert!(!run.had_error);
    }

    #[test]
    fn rows_know_how_many_audio_tracks_the_source_has() {
        let mut jobs = Jobs::default();
        let id = jobs.queue.add("a.mkv".into(), Default::default());
        let count = |jobs: &Jobs| {
            serde_json::to_value(jobs.snapshot()).unwrap()["items"][0]["audioTrackCount"].clone()
        };
        assert!(count(&jobs).is_null());
        assert!(set_audio_tracks(&mut jobs, id, 3));
        assert!(!set_audio_tracks(&mut jobs, id, 3));
        assert_eq!(count(&jobs), 3);
        jobs.queue.remove(id).unwrap();
        assert!(!set_audio_tracks(&mut jobs, id, 2));
    }

    #[test]
    fn pending_estimates_skip_stale_running_and_removed_items() {
        let mut jobs = Jobs::default();
        let settings = ExportSettings::default();
        let source = Path::new("clip.mkv");
        let id = add_item(&mut jobs, source.to_owned(), settings.clone(), None, None).unwrap();
        let media=cutdown_core::probe::parse_probe_json(source,br#"{"streams":[{"codec_type":"video","width":320,"height":180,"duration":"2","r_frame_rate":"24/1"}]}"#).unwrap();
        let mut caps = cutdown_core::HardwareCapabilities::default();
        caps.encoders.insert("libx264".into(), Default::default());
        let estimate = estimate_export(&media, &settings, &caps).unwrap();
        let apply =
            |jobs: &mut Jobs| apply_estimate(jobs, id, &settings, &settings, estimate.clone());
        assert!(apply(&mut jobs));
        let snapshot = serde_json::to_value(jobs.snapshot()).unwrap();
        let row = &snapshot["items"][0];
        assert_eq!(row["durationSeconds"], 2.0);
        assert_eq!(row["resolutionLabel"], "320 × 180");
        assert_eq!(row["estimatedBytes"], estimate.estimated_bytes);
        // The row shows the length of the export, and a changed speed needs a new estimate.
        let fast = ExportSettings {
            speed: 2.0,
            ..settings.clone()
        };
        jobs.queue.update(id, fast.clone(), None).unwrap();
        assert!(!apply(&mut jobs));
        let faster = estimate_export(&media, &fast, &caps).unwrap();
        assert!(apply_estimate(&mut jobs, id, &fast, &fast, faster));
        let snapshot = serde_json::to_value(jobs.snapshot()).unwrap();
        assert_eq!(snapshot["items"][0]["durationSeconds"], 1.0);
        assert_eq!(snapshot["items"][0]["item"]["settings"]["speed"], 2.0);
        jobs.queue
            .update(
                id,
                ExportSettings {
                    trim_in: 0.5,
                    ..settings.clone()
                },
                None,
            )
            .unwrap();
        assert!(!apply(&mut jobs));
        jobs.queue.update(id, settings.clone(), None).unwrap();
        jobs.queue.start_next().unwrap();
        assert!(!apply(&mut jobs));
        jobs.queue.cancel(id).unwrap();
        jobs.queue.remove(id).unwrap();
        assert!(!apply(&mut jobs));
    }

    #[test]
    fn bulk_jobs_show_the_format_of_their_own_file() {
        let mut caps = cutdown_core::HardwareCapabilities::default();
        for name in ["libx264", "libx265", "libvpx-vp9", "libopus"] {
            caps.encoders.insert(name.into(), Default::default());
        }
        let template = presets::built_in_presets().remove(0).settings;
        let files = [
            ("a.mp4", "mov,mp4", "h264"),
            ("b.mov", "mov,mp4", "hevc"),
            ("c.webm", "matroska,webm", "vp9"),
            ("d.ts", "mpegts", "mpeg2video"),
        ];
        let mut jobs = Jobs::default();
        let ids = jobs
            .queue
            .bulk_add(files.map(|(name, ..)| PathBuf::from(name)), &template);
        for (id, (name, format, codec)) in ids.into_iter().zip(files) {
            let json = format!(
                r#"{{"format":{{"format_name":"{format}"}},"streams":[{{"codec_type":"video","codec_name":"{codec}","width":320,"height":180,"duration":"2","r_frame_rate":"24/1"}}]}}"#
            );
            let media =
                cutdown_core::probe::parse_probe_json(Path::new(name), json.as_bytes()).unwrap();
            let estimate = estimate_export(&media, &template, &caps).unwrap();
            let (matched, _) = match_source_format(&media, &template, &caps);
            assert!(apply_estimate(&mut jobs, id, &template, &matched, estimate));
            // The export plans the same format as the queue shows.
            let row = pending(&jobs, id).unwrap();
            let plan = plan_export(&media, &row.settings, &caps).unwrap();
            assert_eq!(plan.container, row.settings.container);
            assert_eq!(plan.codec(), row.settings.codec);
        }
        let shown: Vec<_> = jobs
            .queue
            .items()
            .iter()
            .map(|item| {
                (
                    item.settings.container.extension(),
                    item.settings.codec.name(),
                )
            })
            .collect();
        assert_eq!(
            shown,
            [
                ("mp4", "h264"),
                ("mov", "hevc"),
                ("webm", "vp9"),
                ("mp4", "h264")
            ]
        );
    }

    #[test]
    fn only_active_queue_items_reserve_explicit_destinations() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("game.mkv");
        let first = dir.path().join("game_cutdown.mp4");
        let second = dir.path().join("game_cutdown_2.mp4");
        let mut jobs = Jobs::default();
        let suggest = |jobs: &Jobs| {
            output_path(
                &source,
                None,
                ContainerFormat::Mp4,
                &reserved_destinations(jobs),
            )
            .unwrap()
        };
        assert_eq!(suggest(&jobs), first);
        add_item(
            &mut jobs,
            source.clone(),
            Default::default(),
            Some(first.clone()),
            None,
        )
        .unwrap();
        assert_eq!(suggest(&jobs), second);
        let running = jobs.queue.start_next().unwrap();
        add_item(
            &mut jobs,
            source.clone(),
            Default::default(),
            Some(first.clone()),
            None,
        )
        .unwrap();
        assert_eq!(jobs.queue.items()[1].destination.as_ref(), Some(&second));
        jobs.queue.add(source.clone(), Default::default());
        assert_eq!(suggest(&jobs), dir.path().join("game_cutdown_3.mp4"));
        jobs.queue.cancel(running.id).unwrap();
        assert_eq!(suggest(&jobs), first);
    }

    #[test]
    fn duplicate_destinations_skip_queued_names_and_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("game.mkv");
        let name = |n: &str| dir.path().join(n);
        std::fs::write(name("game_cutdown_2.mp4"), b"old").unwrap();
        let mut jobs = Jobs::default();
        let original = add_item(
            &mut jobs,
            source.clone(),
            Default::default(),
            Some(name("game_cutdown.mp4")),
            None,
        )
        .unwrap();
        let copy = |jobs: &mut Jobs, id| {
            let new_id = duplicate_item(jobs, id).unwrap();
            jobs.queue
                .items()
                .iter()
                .find(|item| item.id == new_id)
                .and_then(|item| item.destination.clone())
                .unwrap()
        };
        assert_eq!(copy(&mut jobs, original), name("game_cutdown_3.mp4"));
        assert_eq!(copy(&mut jobs, original), name("game_cutdown_4.mp4"));

        // A finished job keeps its name, even after its file is gone.
        jobs.queue.start_next().unwrap();
        jobs.queue.cancel(original).unwrap();
        assert_eq!(copy(&mut jobs, original), name("game_cutdown_5.mp4"));
        assert!(duplicate_item(&mut jobs, 99).is_err());
    }

    #[test]
    fn duplicates_of_unnamed_jobs_stay_in_their_own_folder() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("game.mkv");
        let folder = dir.path().join("chosen");
        std::fs::create_dir(&folder).unwrap();
        let mut jobs = Jobs::default();
        let mut add =
            |folder| add_item(&mut jobs, source.clone(), Default::default(), None, folder).unwrap();
        let chosen = add(Some(folder.clone()));
        let beside_source = add(None);
        for (id, expected) in [(chosen, folder.as_path()), (beside_source, dir.path())] {
            let copy = duplicate_item(&mut jobs, id).unwrap();
            // The original takes the first name when it starts.
            assert_eq!(
                pending(&jobs, copy).unwrap().destination,
                Some(expected.join("game_cutdown_2.mp4"))
            );
        }
    }

    #[test]
    fn duplicating_a_running_job_leaves_the_export_alone() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("game.mkv");
        let mut jobs = Jobs::default();
        // Without a destination, the running export uses the default name.
        let original = add_item(&mut jobs, source.clone(), Default::default(), None, None).unwrap();
        jobs.runner = Some(CancellationToken::new());
        let running = jobs.queue.start_next().unwrap();

        let copy = duplicate_item(&mut jobs, original).unwrap();

        let items = jobs.queue.items();
        assert_eq!(items[0].id, running.id);
        assert!(matches!(items[0].status, QueueItemStatus::Running));
        assert_eq!(items[0].destination, None);
        assert_eq!(items[0].settings, running.settings);
        assert_eq!(items[1].id, copy);
        assert!(matches!(items[1].status, QueueItemStatus::Pending));
        assert_eq!(
            items[1].destination,
            Some(dir.path().join("game_cutdown_2.mp4"))
        );
        assert!(!jobs.runner.as_ref().unwrap().is_cancelled());
        assert!(jobs.queue.next_pending().is_none());
        jobs.queue.cancel(running.id).unwrap();
        assert_eq!(jobs.queue.next_pending().unwrap().id, copy);
    }

    #[test]
    fn updater_config_loads_and_empty_pubkey_disables_updates() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &config["plugins"]["updater"];
        // The plugin aborts app startup when it cannot deserialize this section.
        let parsed: tauri_plugin_updater::Config = serde_json::from_value(updater.clone()).unwrap();
        assert_eq!(parsed.endpoints.len(), 1);
        assert_eq!(
            has_updater_pubkey(Some(updater)),
            !parsed.pubkey.trim().is_empty()
        );

        assert!(!has_updater_pubkey(None));
        assert!(!has_updater_pubkey(Some(&serde_json::json!({}))));
        assert!(!has_updater_pubkey(Some(
            &serde_json::json!({ "pubkey": " " })
        )));
        assert!(has_updater_pubkey(Some(
            &serde_json::json!({ "pubkey": "key" })
        )));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn thumbnail_extraction_bounds_concurrent_ffmpeg_processes() {
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let active_dir = dir.path().join("active");
        let log = dir.path().join("events.log");
        std::fs::create_dir(&active_dir).unwrap();
        let fake_ffmpeg = dir.path().join("fake-ffmpeg");
        let script = format!(
            "#!/bin/sh\n\
             marker=\"{}/$$\"\n\
             : > \"$marker\"\n\
             count=$(ls -1 \"{}\" | wc -l | tr -d ' ')\n\
             echo \"$count\" >> \"{}\"\n\
             sleep 0.06\n\
             rm -f \"$marker\"\n\
             printf 'JPEG'\n",
            active_dir.display(),
            active_dir.display(),
            log.display()
        );
        let status = std::process::Command::new("/bin/sh")
            .args(["-c", "printf %s \"$1\" > \"$2\" && chmod +x \"$2\"", "sh"])
            .arg(script)
            .arg(&fake_ffmpeg)
            .status()
            .unwrap();
        assert!(status.success());

        let permits = Arc::new(tokio::sync::Semaphore::new(
            crate::state::THUMBNAIL_CONCURRENCY,
        ));
        let source = dir.path().join("clip.mp4");
        let mut handles = Vec::new();
        for i in 0..12 {
            let permits = permits.clone();
            let ffmpeg = fake_ffmpeg.clone();
            let source = source.clone();
            handles.push(tokio::spawn(async move {
                extract_thumbnail(&permits, &ffmpeg, &source, i as f64, None)
                    .await
                    .unwrap()
            }));
        }
        for handle in handles {
            assert_eq!(handle.await.unwrap(), b"JPEG");
        }
        let observed: Vec<usize> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .filter_map(|line| line.trim().parse().ok())
            .collect();
        assert_eq!(observed.len(), 12);
        let peak = observed.into_iter().max().unwrap_or(0);
        assert!(
            peak <= crate::state::THUMBNAIL_CONCURRENCY,
            "peak concurrency {peak} exceeded {}",
            crate::state::THUMBNAIL_CONCURRENCY
        );
    }

    #[test]
    fn macos_bundle_root_finds_enclosing_app_bundle() {
        assert_eq!(
            macos_bundle_root(Path::new(
                "/Applications/Cutdown.app/Contents/MacOS/cutdown"
            )),
            Some(PathBuf::from("/Applications/Cutdown.app"))
        );
        assert_eq!(
            macos_bundle_root(Path::new(
                "/Users/lars/Desktop/Cutdown.app/Contents/MacOS/cutdown"
            )),
            Some(PathBuf::from("/Users/lars/Desktop/Cutdown.app"))
        );
        assert_eq!(
            macos_bundle_root(Path::new("/Users/lars/git/cutdown/target/debug/cutdown")),
            None
        );
        assert_eq!(
            macos_bundle_root(Path::new("/Applications/Cutdown/Contents/MacOS/cutdown")),
            None
        );
    }
}
