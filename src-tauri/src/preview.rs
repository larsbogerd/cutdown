mod cache;
mod quality;
use axum::{
    Router,
    body::{Body, Bytes},
    extract::{Path, Query, Request, State},
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use cache::{BUDGET, Launch};
use cutdown_core::ffmpeg::new_tokio_command;
use cutdown_core::{
    CancellationToken, CutdownError, ErrorKind, HardwareCapabilities, MediaInfo, Result,
};
pub use quality::QualitySample;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::{self, Cursor, Read, Seek, SeekFrom},
    ops::Range,
    path::{Path as FsPath, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    net::TcpListener,
    process::Command,
    sync::{Mutex as AsyncMutex, OnceCell},
};
use tokio_util::{
    io::ReaderStream,
    task::{TaskTracker, task_tracker::TaskTrackerToken},
};
use tower_http::{cors::CorsLayer, services::ServeFile};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum PreviewStrategy {
    Direct,
    Remux,
    Proxy,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewAudioTrackUrl {
    audio_index: usize,
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSession {
    session_id: String,
    source_path: PathBuf,
    strategy: PreviewStrategy,
    ready: bool,
    video_url: String,
    frame_base_url: String,
    filmstrip_url: String,
    audio_tracks: Vec<PreviewAudioTrackUrl>,
    crop_width: u32,
    crop_height: u32,
    source_width: u32,
    source_height: u32,
    preview_width: u32,
    preview_height: u32,
    duration_seconds: f64,
    status_message: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewReadyEvent {
    session_id: String,
    ready: bool,
    video_url: String,
    preview_width: u32,
    preview_height: u32,
    error: Option<String>,
}

pub fn needs_proxy(media: &MediaInfo) -> bool {
    strategy(media) == PreviewStrategy::Proxy
}

fn strategy(media: &MediaInfo) -> PreviewStrategy {
    let v = &media.video;
    let extension = media
        .path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let mp4 = media.format.split(',').any(|f| matches!(f, "mov" | "mp4"));
    let mac = cfg!(target_os = "macos");
    if mac && mp4 && extension == "mov" && v.codec == "prores" {
        return PreviewStrategy::Direct;
    }
    let h264 = v.codec == "h264"
        && !v.is_hdr
        && v.bit_depth == Some(8)
        && matches!(v.pixel_format.as_str(), "yuv420p" | "yuvj420p" | "nv12");
    let hevc = mac
        && v.codec == "hevc"
        && matches!(v.bit_depth, Some(8 | 10))
        && matches!(
            v.pixel_format.as_str(),
            "yuv420p" | "yuv420p10le" | "p010le" | "nv12"
        );
    if !h264 && !hevc {
        return PreviewStrategy::Proxy;
    }
    if mp4
        && matches!(extension.as_str(), "mov" | "mp4")
        && media
            .audio_tracks
            .iter()
            .all(|a| a.codec == "aac" || (mac && a.codec.starts_with("pcm_")))
    {
        PreviewStrategy::Direct
    } else {
        PreviewStrategy::Remux
    }
}

fn fit(width: u32, height: u32, max_width: u32, max_height: u32) -> (u32, u32) {
    let ratio = (max_width as f64 / width as f64)
        .min(max_height as f64 / height as f64)
        .min(1.0);
    let even = |n: u32| ((n as f64 * ratio / 2.0).round() as u32 * 2).max(2);
    (even(width), even(height))
}

// Longest common keyframe spacing: 250 frames at 60 fps, rounded up.
const KEYFRAME_SECONDS: f64 = 5.0;

// Most pixels to decode for one zoomed strip: 16 s of 4K60 or 64 s of 1080p60.
//
// Seconds per 16-tile strip on an M4 (10 cores), FFmpeg 9.0, software decode:
//
//   clip, keyframe spacing   window   16 exact seeks   one pass   keyframe seeks
//   1080p60 H.264, 4.2 s       2 s         1.90          0.29          0.53
//                             30 s         1.70          1.34          0.55
//   1080p60 H.264, 0.2 s       2 s         0.51          0.26          0.29
//                             30 s         0.49          2.47          0.28
//   4K60 H.264, 5 s            2 s         7.63          0.82          0.80
//                             10 s         7.27          1.93          0.78
//                             30 s         7.06          4.77          0.78
//   4K60 HEVC, 5 s             2 s        10.61          1.20          0.47
//                             30 s        10.49          7.68          0.46
//
// VideoToolbox was 2 to 6 times slower than software here, because every
// decoded frame is copied back, so strips never ask for hardware decoding.
const MAX_STRIP_PIXELS: f64 = 8e9;

/// Start and end in milliseconds, then the tile count.
type StripKey = (u64, u64, u32);

/// The zoomed strip the timeline wants now. Requests for the same strip share
/// the token; a request for another strip cancels it.
type ZoomedStrip = (StripKey, CancellationToken);

struct Session {
    id: String,
    dir: TempDir,
    _launch: Arc<Launch>,
    server: std::sync::Weak<Server>,
    media: MediaInfo,
    ffmpeg: PathBuf,
    video: PathBuf,
    conversion: String,
    frames: AsyncMutex<VecDeque<(u64, Bytes)>>,
    // Like `frames`, most recent first. Never locked while FFmpeg runs.
    filmstrips: Mutex<VecDeque<(StripKey, Bytes)>>,
    zoomed: Mutex<Option<ZoomedStrip>>,
    // Held while rendering, to dedupe requests and cap the number of decoders.
    // Separate, so zooming never waits for the full strip or the reverse.
    full_render: AsyncMutex<()>,
    zoomed_render: AsyncMutex<()>,
    audio: Vec<OnceCell<PathBuf>>,
    solo: Vec<OnceCell<Moov>>,
    evicted: CancellationToken,
    // Drop after the temp directory, even if an HTTP handler outlives eviction.
    _lifetime: TaskTrackerToken,
}

#[derive(Default)]
struct Sessions {
    recent: VecDeque<Arc<Session>>,
    current: CancellationToken,
    /// The session currently open in the editor, if any. Protected from cache clearing
    /// and budget eviction until released or replaced.
    active_session_id: Option<String>,
    /// Latest client preview sequence number observed from the frontend.
    client_seq: u64,
}

struct Server {
    token: String,
    hosts: [String; 2],
    sessions: Mutex<Sessions>,
}

pub struct PreviewManager {
    sample: Mutex<Option<(String, CancellationToken)>>,
    server: Arc<Server>,
    origin: String,
    shutdown: CancellationToken,
    live_sessions: TaskTracker,
    launch: Arc<Launch>,
}

impl PreviewManager {
    pub async fn new(cache_root: PathBuf) -> Result<Self> {
        Self::new_in(&cache_root).await
    }

    async fn new_in(cache_root: &FsPath) -> Result<Self> {
        let launch = Arc::new(Launch::new(cache_root)?);
        let mut origins = vec![
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ];
        if cfg!(debug_assertions) {
            origins.extend(["http://localhost:1420", "http://127.0.0.1:1420"]);
        }
        let cors = CorsLayer::new()
            .allow_origin(tower_http::cors::AllowOrigin::list(
                origins.into_iter().map(header::HeaderValue::from_static),
            ))
            .allow_methods([Method::GET, Method::HEAD])
            .allow_headers([header::RANGE])
            .expose_headers([
                header::CONTENT_RANGE,
                header::ACCEPT_RANGES,
                header::CONTENT_LENGTH,
            ]);

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let origin = format!("http://{addr}");
        let server = Arc::new(Server {
            token: Uuid::new_v4().simple().to_string(),
            hosts: [addr.to_string(), format!("localhost:{}", addr.port())],
            sessions: Mutex::default(),
        });
        let router = Router::new()
            .route("/session/{id}/{*resource}", get(serve))
            .layer(cors)
            .with_state(server.clone());
        let shutdown = CancellationToken::new();
        let stop = shutdown.clone();
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, router)
                .with_graceful_shutdown(stop.cancelled_owned())
                .await
            {
                eprintln!("Preview server stopped. {e}");
            }
        });
        Ok(Self {
            sample: Mutex::default(),
            server,
            origin,
            shutdown,
            live_sessions: TaskTracker::new(),
            launch,
        })
    }

    pub fn clear_cache(&self) -> u64 {
        self.cancel_sample(None);
        let mut sessions = self.server.sessions.lock().unwrap();
        let keep = usize::from(sessions.active_session_id.is_some());
        sessions.trim(0, keep)
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
        let mut sessions = self.server.sessions.lock().unwrap();
        sessions.current.cancel();
        sessions.active_session_id = None;
        for session in sessions.recent.drain(..) {
            session.evicted.cancel();
        }
        self.live_sessions.close();
    }

    pub async fn wait_for_cleanup(&self) {
        self.live_sessions.wait().await;
    }

    // Claim the slot before ffprobe so an older, slower probe can't replace the new clip.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn begin(&self) -> CancellationToken {
        self.begin_with_seq(None)
    }

    pub fn begin_with_seq(&self, seq: Option<u64>) -> CancellationToken {
        let mut sessions = self.server.sessions.lock().unwrap();
        if let Some(s) = seq {
            if s < sessions.client_seq {
                let stale = CancellationToken::new();
                stale.cancel();
                return stale;
            }
            sessions.client_seq = s;
        }
        sessions.current.cancel();
        sessions.active_session_id = None;
        sessions.current = self.shutdown.child_token();
        sessions.current.clone()
    }

    /// Cancels any in-flight preview preparation for the closed clip and clears
    /// active-session cache protection so `clear_cache` can free its files.
    pub fn release_preview(&self, session_id: Option<&str>, seq: Option<u64>) {
        let mut sessions = self.server.sessions.lock().unwrap();
        if let Some(s) = seq {
            if s < sessions.client_seq {
                return;
            }
            sessions.client_seq = s;
        }
        let matches_active = match session_id {
            Some(id) => {
                sessions.active_session_id.is_none()
                    || sessions.active_session_id.as_deref() == Some(id)
            }
            None => true,
        };
        if matches_active {
            sessions.current.cancel();
            sessions.active_session_id = None;
            drop(sessions);
            self.cancel_sample(None);
        }
    }

    pub async fn prepare_preview(
        &self,
        token: CancellationToken,
        ffmpeg: PathBuf,
        media: MediaInfo,
        caps: HardwareCapabilities,
        force_proxy: bool,
        notify: impl FnOnce(PreviewReadyEvent) + Send + 'static,
    ) -> Result<PreviewSession> {
        let lifetime = self.live_sessions.token();
        if token.is_cancelled() {
            return Err(CutdownError::cancelled());
        }
        let mut strategy = if force_proxy {
            PreviewStrategy::Proxy
        } else {
            strategy(&media)
        };
        // The public probe doesn't expose the sample entry tag. WKWebView
        // rejects hev1, so retag it via the same lossless remux as MKV.
        if strategy == PreviewStrategy::Direct
            && media.video.codec == "hevc"
            && !read_moov(&media.path, None)
                .await
                .is_ok_and(|m| is_hvc1(&m.bytes).unwrap_or(false))
        {
            strategy = PreviewStrategy::Remux;
        }
        if strategy == PreviewStrategy::Remux {
            let root = self.launch.dir.path().to_owned();
            let available = tokio::task::spawn_blocking(move || {
                cache::free_space_bytes(&root).unwrap_or_default()
            })
            .await
            .map_err(io::Error::other)?;
            if !cache::can_remux(media.size_bytes, available) {
                strategy = PreviewStrategy::Proxy;
            }
        }
        let conversion = if media.video.is_hdr {
            match caps.tone_map.filter() {
                Some(graph) => format!("{graph},"),
                None if strategy != PreviewStrategy::Proxy => String::new(),
                None => {
                    return Err(CutdownError::new(
                        "This FFmpeg build cannot tone-map HDR previews. Choose a compatible build in Settings.",
                    ));
                }
            }
        } else {
            String::new()
        };
        let dir = tempfile::Builder::new()
            .prefix("cutdown-preview-")
            .tempdir_in(self.launch.dir.path())?;
        let id = Uuid::new_v4().simple().to_string();
        let url = |name: &str| {
            format!(
                "{}/session/{id}/{name}?token={}",
                self.origin, self.server.token
            )
        };
        let (width, height) = (media.video.display_width, media.video.display_height);
        let (preview_width, preview_height) = if strategy == PreviewStrategy::Proxy {
            fit(width, height, 1280, 720)
        } else {
            (width, height)
        };
        let view = PreviewSession {
            session_id: id.clone(),
            source_path: media.path.clone(),
            strategy,
            ready: strategy != PreviewStrategy::Proxy,
            video_url: url("video"),
            frame_base_url: url("frame"),
            filmstrip_url: url("filmstrip"),
            audio_tracks: media
                .audio_tracks
                .iter()
                .map(|a| PreviewAudioTrackUrl {
                    audio_index: a.audio_index,
                    url: url(&format!("audio/{}", a.audio_index)),
                })
                .collect(),
            crop_width: media.video.crop_width,
            crop_height: media.video.crop_height,
            source_width: width,
            source_height: height,
            preview_width,
            preview_height,
            duration_seconds: media.duration_seconds,
            status_message: (strategy == PreviewStrategy::Proxy)
                .then(|| "Preparing playback preview…".into()),
        };
        let session = Arc::new(Session {
            video: if strategy == PreviewStrategy::Direct {
                media.path.clone()
            } else {
                dir.path().join("video.mp4")
            },
            audio: media.audio_tracks.iter().map(|_| OnceCell::new()).collect(),
            solo: media.audio_tracks.iter().map(|_| OnceCell::new()).collect(),
            _launch: self.launch.clone(),
            server: Arc::downgrade(&self.server),
            id,
            dir,
            media,
            ffmpeg,
            conversion,
            frames: AsyncMutex::default(),
            filmstrips: Mutex::default(),
            zoomed: Mutex::default(),
            full_render: AsyncMutex::default(),
            zoomed_render: AsyncMutex::default(),
            evicted: self.shutdown.child_token(),
            _lifetime: lifetime,
        });
        {
            let mut sessions = self.server.sessions.lock().unwrap();
            if token.is_cancelled() {
                return Err(CutdownError::cancelled());
            }
            sessions.active_session_id = Some(session.id.clone());
            sessions.recent.push_back(session.clone());
            sessions.trim(BUDGET, 3);
        }
        match strategy {
            PreviewStrategy::Direct => {}
            PreviewStrategy::Remux => {
                if let Err(err) = session.encode_video(&token, None, "copy", None).await {
                    let mut sessions = self.server.sessions.lock().unwrap();
                    if sessions.active_session_id.as_deref() == Some(session.id.as_str()) {
                        sessions.active_session_id = None;
                    }
                    sessions.recent.retain(|s| s.id != session.id);
                    session.evicted.cancel();
                    return Err(err);
                }
            }
            PreviewStrategy::Proxy => {
                let mut event = PreviewReadyEvent {
                    session_id: view.session_id.clone(),
                    ready: false,
                    video_url: view.video_url.clone(),
                    preview_width,
                    preview_height,
                    error: None,
                };
                tokio::spawn(async move {
                    let result = session
                        .proxy(&token, &caps, (preview_width, preview_height))
                        .await;
                    if !token.is_cancelled() {
                        event.ready = result.is_ok();
                        event.error = result.err().map(|e| e.summary);
                        notify(event);
                    }
                });
            }
        }
        Ok(view)
    }
}

impl Drop for PreviewManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Session {
    fn command(&self) -> Command {
        let mut cmd = new_tokio_command(&self.ffmpeg);
        cmd.kill_on_drop(true)
            .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"]);
        cmd
    }

    async fn execute(&self, cmd: &mut Command, token: &CancellationToken) -> Result<Vec<u8>> {
        let output = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(CutdownError::cancelled()),
            output = cmd.output() => output?,
        };
        if !output.status.success() {
            return Err(CutdownError::from_ffmpeg(
                format!("{:?}", cmd.as_std()),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                false,
            ));
        }
        Ok(output.stdout)
    }

    async fn proxy(
        &self,
        token: &CancellationToken,
        caps: &HardwareCapabilities,
        size: (u32, u32),
    ) -> Result<()> {
        for name in [
            "h264_videotoolbox",
            "h264_nvenc",
            "h264_amf",
            "h264_qsv",
            "h264_vaapi",
        ] {
            if let Some(support) = caps.encoders.get(name) {
                let result = self
                    .encode_video(token, Some(size), name, support.device.as_deref())
                    .await;
                if result.is_ok() || token.is_cancelled() {
                    return result;
                }
                break;
            }
        }
        self.encode_video(token, Some(size), "libx264", None).await
    }

    async fn encode_video(
        &self,
        token: &CancellationToken,
        size: Option<(u32, u32)>,
        encoder: &str,
        device: Option<&FsPath>,
    ) -> Result<()> {
        let mut cmd = self.command();
        if let Some(path) = device {
            cmd.arg("-vaapi_device").arg(path);
        }
        cmd.arg("-i").arg(&self.media.path).args([
            "-map",
            &format!("0:{}", self.media.video.stream_index),
            "-map",
            "0:a?",
            "-c:v",
            encoder,
        ]);
        if let Some((w, h)) = size {
            let format = match encoder {
                "libx264" => {
                    cmd.args(["-preset", "ultrafast", "-crf", "24"]);
                    "yuv420p"
                }
                _ => {
                    cmd.args(["-b:v", "4M"]);
                    if encoder == "h264_videotoolbox" {
                        cmd.args(["-allow_sw", "0"]);
                    }
                    if device.is_some() {
                        "nv12,hwupload"
                    } else {
                        "nv12"
                    }
                }
            };
            cmd.args([
                "-g",
                "30",
                "-vf",
                &format!("{}scale={w}:{h},setsar=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,format={format}", self.conversion),
                "-colorspace",
                "bt709",
                "-color_primaries",
                "bt709",
                "-color_trc",
                "bt709",
            ]);
        } else if self.media.video.codec == "hevc" {
            cmd.args(["-tag:v", "hvc1"]);
        }
        for track in &self.media.audio_tracks {
            encode_audio(&mut cmd, track.audio_index, &track.codec);
        }
        // Never expose an incomplete moov atom, including during hardware fallback.
        let temp = self.temp_output(".mp4")?;
        cmd.args(["-movflags", "+faststart"]).arg(&temp);
        self.execute(&mut cmd, token).await?;
        self.commit(temp, &self.video)
    }

    fn temp_output(&self, suffix: &str) -> Result<tempfile::TempPath> {
        Ok(tempfile::Builder::new()
            .suffix(suffix)
            .tempfile_in(self.dir.path())?
            .into_temp_path())
    }

    fn commit(&self, temp: tempfile::TempPath, dest: &FsPath) -> Result<()> {
        let server = self.server.upgrade().ok_or_else(CutdownError::cancelled)?;
        let mut sessions = server.sessions.lock().unwrap();
        sessions.trim(BUDGET, 3);
        if self.evicted.is_cancelled() {
            return Err(CutdownError::cancelled());
        }
        if self.bytes() > BUDGET {
            return Err(CutdownError::new(
                "This preview exceeds the 10 GiB cache limit.",
            ));
        }
        temp.persist(dest).map_err(|e| e.error)?;
        Ok(())
    }

    async fn audio_file(&self, index: usize) -> Result<&PathBuf> {
        self.audio[index]
            .get_or_try_init(|| async {
                let mut cmd = self.command();
                cmd.arg("-i")
                    .arg(&self.media.path)
                    .args(["-vn", "-map", &format!("0:a:{index}")]);
                encode_audio(&mut cmd, 0, &self.media.audio_tracks[index].codec);
                let path = self.dir.path().join(format!("track-{index}.m4a"));
                let temp = self.temp_output(".m4a")?;
                cmd.args(["-movflags", "+faststart"]).arg(&temp);
                self.execute(&mut cmd, &self.evicted).await?;
                self.commit(temp, &path)?;
                Ok(path)
            })
            .await
    }

    async fn jpeg(&self, time: f64, filter: &str) -> Result<Bytes> {
        let mut cmd = self.command();
        cmd.args(["-ss", &format!("{time:.6}")]);
        cmd.arg("-i").arg(&self.media.path).args([
            "-map",
            &format!("0:{}", self.media.video.stream_index),
            "-frames:v",
            "1",
            "-vf",
            filter,
            "-q:v",
            "3",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ]);
        let jpeg = self.execute(&mut cmd, &self.evicted).await?;
        if jpeg.is_empty() {
            return Err(CutdownError::new("No frame was available at this time."));
        }
        Ok(jpeg.into())
    }

    async fn frame(&self, t: f64) -> Result<Bytes> {
        let video = &self.media.video;
        let fps = video.nominal_fps().as_f64().max(1.0);
        let t = t.min((self.duration() - 1.0 / fps).max(0.0));
        let key = (t * 1_000_000.0).round() as u64;
        let mut frames = self.frames.lock().await;
        let bytes = if let Some(pos) = frames.iter().position(|(k, _)| *k == key) {
            frames.remove(pos).unwrap().1
        } else {
            let (w, h) = fit(video.display_width, video.display_height, 1280, 1280);
            let graph = format!("{}scale={w}:{h},setsar=1", self.conversion);
            self.jpeg(t, &graph).await?
        };
        frames.push_front((key, bytes.clone()));
        frames.truncate(32);
        Ok(bytes)
    }

    fn tile_graph(&self) -> String {
        let (w, h) = fit(
            self.media.video.display_width,
            self.media.video.display_height,
            160,
            90,
        );
        format!("scale={w}:{h},setsar=1,pad=160:90:(ow-iw)/2:(oh-ih)/2")
    }

    /// Both formats use three bytes per pixel. Preserve HDR precision
    /// and pay the tone mapper startup cost only once, after tiling.
    fn tile_format(&self) -> &'static str {
        if self.conversion.is_empty() {
            "rgb24"
        } else {
            "yuv420p10le"
        }
    }

    /// The keyframe at or before `time`, or the exact frame if there is none.
    async fn tile(&self, time: f64, token: &CancellationToken) -> Result<Vec<u8>> {
        let graph = self.tile_graph();
        for fast in [true, false] {
            let mut cmd = self.command();
            if fast {
                // Keep the seek keyframe even when its timestamp precedes
                // the requested time. CFR output would drop it and decode on.
                cmd.args(["-noaccurate_seek", "-skip_frame", "nokey"]);
            }
            // Exact seeks can decode hundreds of frames, so let them use more cores.
            let threads = if fast { "1" } else { "4" };
            cmd.args(["-threads", threads, "-ss", &format!("{time:.6}"), "-i"])
                .arg(&self.media.path)
                .args([
                    "-map",
                    &format!("0:{}", self.media.video.stream_index),
                    "-frames:v",
                    "1",
                    "-filter_threads",
                    "1",
                    "-vf",
                    &graph,
                    "-threads",
                    "1",
                    "-fps_mode",
                    "passthrough",
                    "-pix_fmt",
                    self.tile_format(),
                    "-f",
                    "rawvideo",
                    "pipe:1",
                ]);
            match self.execute(&mut cmd, token).await {
                Ok(tile) if tile.len() == 160 * 90 * 3 => return Ok(tile),
                Err(e) if !fast || token.is_cancelled() => return Err(e),
                _ => {} // Some decoders return no frame near the end. Retry the other way.
            }
        }
        Err(CutdownError::new(
            "No frame was available for the filmstrip.",
        ))
    }

    fn duration(&self) -> f64 {
        self.media.clip_end()
    }

    /// Evenly spaced tiles from `[start, end)`, which must lie within the clip.
    async fn strip(&self, start: f64, end: f64, tiles: u32) -> Result<Bytes> {
        let ms = |t: f64| (t * 1000.0).round() as u64;
        let key = (ms(start), ms(end), tiles);
        let full = key.0 == 0 && key.1 == ms(self.duration());
        let (token, render) = if full {
            (self.evicted.clone(), &self.full_render)
        } else {
            (self.supersede(key), &self.zoomed_render)
        };
        if let Some(bytes) = self.cached_strip(key) {
            return Ok(bytes);
        }
        // If the client disconnects, hyper drops this future. That releases the
        // lock and kills FFmpeg, without cancelling an identical request.
        let _guard = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(CutdownError::cancelled()),
            guard = render.lock() => guard,
        };
        if let Some(bytes) = self.cached_strip(key) {
            return Ok(bytes);
        }
        let bytes = if full {
            self.seek_strip(start, end, tiles, &token).await?
        } else {
            self.zoomed_strip(start, end, tiles, &token).await?
        };
        let mut strips = self.filmstrips.lock().unwrap();
        strips.push_front((key, bytes.clone()));
        strips.truncate(16);
        Ok(bytes)
    }

    fn cached_strip(&self, key: StripKey) -> Option<Bytes> {
        let mut strips = self.filmstrips.lock().unwrap();
        let pos = strips.iter().position(|(k, _)| *k == key)?;
        let strip = strips.remove(pos)?;
        let bytes = strip.1.clone();
        strips.push_front(strip);
        Some(bytes)
    }

    /// Make `key` the wanted zoomed strip and stop rendering any other one.
    fn supersede(&self, key: StripKey) -> CancellationToken {
        let mut zoomed = self.zoomed.lock().unwrap();
        if let Some((current, token)) = &*zoomed {
            if *current == key {
                return token.clone();
            }
            token.cancel();
        }
        let token = self.evicted.child_token();
        *zoomed = Some((key, token.clone()));
        token
    }

    async fn zoomed_strip(
        &self,
        start: f64,
        end: f64,
        tiles: u32,
        token: &CancellationToken,
    ) -> Result<Bytes> {
        let video = &self.media.video;
        let span = end - start;
        let pixels = f64::from(video.display_width)
            * f64::from(video.display_height)
            * video.nominal_fps().as_f64().max(1.0)
            * span;
        // Seek when every tile has its own keyframe, or when decoding the whole
        // window takes too long. Otherwise neighbouring tiles share a keyframe,
        // so decode the window once to show the frame at each tile's time.
        if span / f64::from(tiles) < KEYFRAME_SECONDS
            && pixels <= MAX_STRIP_PIXELS
            && self.keyframes(start, span, token).await? < tiles as usize
        {
            match self.range_strip(start, span, tiles, token).await {
                Ok(strip) if !strip.is_empty() => return Ok(strip),
                Err(e) if token.is_cancelled() => return Err(e),
                _ => {} // No frame after `start`. Seeking can still find one before it.
            }
        }
        self.seek_strip(start, end, tiles, token).await
    }

    /// Count the keyframes in a window without decoding, in about 0.1 s.
    async fn keyframes(&self, start: f64, span: f64, token: &CancellationToken) -> Result<usize> {
        let mut cmd = self.command();
        cmd.args(["-discard", "nokey", "-ss", &format!("{start:.6}")])
            .args(["-t", &format!("{span:.6}"), "-i"])
            .arg(&self.media.path)
            .args(["-map", &format!("0:{}", self.media.video.stream_index)])
            .args(["-c", "copy", "-f", "framecrc", "pipe:1"]);
        match self.execute(&mut cmd, token).await {
            Ok(list) => Ok(list
                .split(|b| *b == b'\n')
                .filter(|line| !line.is_empty() && !line.starts_with(b"#"))
                .count()),
            Err(e) if token.is_cancelled() => Err(e),
            Err(_) => Ok(0),
        }
    }

    /// Decode the window once, from the keyframe before it. Empty if there is
    /// no frame at or after `start`.
    async fn range_strip(
        &self,
        start: f64,
        span: f64,
        tiles: u32,
        token: &CancellationToken,
    ) -> Result<Bytes> {
        let mut cmd = self.command();
        cmd.args(["-ss", &format!("{:.6}", start.min(self.last_frame())), "-i"])
            .arg(&self.media.path)
            .args(["-map", &format!("0:{}", self.media.video.stream_index)]);
        // Rounding up makes tile n the frame on screen at `start + n * step`,
        // and repeats it when tiles are closer together than frames. After the
        // last frame, tpad repeats it until the strip is full. FFmpeg stops at
        // the first complete strip, so the window needs no end time.
        let mut graph = format!(
            "fps=fps={:.9}:start_time=0:round=up,{},format={},tpad=stop=-1:stop_mode=clone,tile={tiles}x1",
            f64::from(tiles) / span,
            self.tile_graph(),
            self.tile_format(),
        );
        if !self.conversion.is_empty() {
            let [space, primaries, transfer, range] = self.hdr_colors();
            graph.push_str(&format!(
                ",setparams=range={range}:colorspace={space}:color_primaries={primaries}:color_trc={transfer},{}",
                self.conversion.trim_end_matches(',')
            ));
        }
        strip_output(&mut cmd, &graph);
        Ok(self.execute(&mut cmd, token).await?.into())
    }

    /// Color space, primaries, transfer and range, for the tone mapper.
    fn hdr_colors(&self) -> [&str; 4] {
        let v = &self.media.video;
        [
            v.color_space.as_deref().unwrap_or("bt2020nc"),
            v.color_primaries.as_deref().unwrap_or("bt2020"),
            v.color_transfer.as_deref().unwrap_or("smpte2084"),
            v.color_range.as_deref().unwrap_or("tv"),
        ]
    }

    fn last_frame(&self) -> f64 {
        (self.duration() - 1.0 / self.media.video.nominal_fps().as_f64().max(1.0)).max(0.0)
    }

    /// Seek to the keyframe before each tile, so the cost does not depend on
    /// the length of the window.
    async fn seek_strip(
        &self,
        start: f64,
        end: f64,
        tiles: u32,
        token: &CancellationToken,
    ) -> Result<Bytes> {
        let last_frame = self.last_frame();
        let step = (end - start) / f64::from(tiles);
        let mut raw = Vec::with_capacity(tiles as usize * 160 * 90 * 3);
        // Four decoders at a time, collected in timestamp order.
        for i in (0..tiles).step_by(4) {
            let grab = |n: u32| async move {
                if n >= tiles {
                    return Ok(Vec::new());
                }
                let time = (start + step * f64::from(n)).min(last_frame);
                self.tile(time, token).await
            };
            let (a, b, c, d) = tokio::try_join!(grab(i), grab(i + 1), grab(i + 2), grab(i + 3))?;
            for tile in [a, b, c, d] {
                raw.extend(tile);
            }
        }
        // Pipe raw frames to one JPEG encoder; no temporary files or double compression.
        let mut cmd = self.command();
        let mut graph = format!("tile={tiles}x1");
        if !self.conversion.is_empty() {
            let [space, primaries, transfer, range] = self.hdr_colors();
            cmd.args(["-colorspace", space, "-color_primaries", primaries])
                .args(["-color_trc", transfer, "-color_range", range]);
            graph.push(',');
            graph.push_str(self.conversion.trim_end_matches(','));
        }
        cmd.args(["-f", "rawvideo", "-pixel_format", self.tile_format()])
            .args(["-video_size", "160x90", "-i", "pipe:0"]);
        strip_output(&mut cmd, &graph);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn()?;
        let output = tokio::select! {
            _ = token.cancelled() => return Err(CutdownError::cancelled()),
            result = async {
                child.stdin.take().unwrap().write_all(&raw).await?;
                child.wait_with_output().await
            } => result?,
        };
        if !output.status.success() || output.stdout.is_empty() {
            return Err(CutdownError::from_ffmpeg(
                format!("{:?}", cmd.as_std()),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                false,
            ));
        }
        Ok(Bytes::from(output.stdout))
    }
}

/// Write one JPEG to stdout.
fn strip_output(cmd: &mut Command, graph: &str) {
    cmd.args(["-vf", graph, "-frames:v", "1", "-q:v", "3"])
        .args(["-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"]);
}

fn encode_audio(cmd: &mut Command, index: usize, codec: &str) {
    cmd.arg(format!("-c:a:{index}"));
    if codec == "aac" {
        cmd.arg("copy");
    } else {
        cmd.args([
            "aac",
            &format!("-b:a:{index}"),
            "128k",
            &format!("-ar:a:{index}"),
            "48000",
            &format!("-ac:a:{index}"),
            "2",
        ]);
    }
}

struct Moov {
    offset: u64,
    // Bytes clones and slices share the same allocation across HTTP requests.
    bytes: Bytes,
}

fn invalid_mp4() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid MP4 preview metadata")
}

struct BoxHeader {
    kind: [u8; 4],
    size: u64,
    header_len: usize,
}

fn box_header(mut reader: impl Read, remaining: u64) -> io::Result<BoxHeader> {
    let mut word = [0; 4];
    let mut kind = [0; 4];
    reader.read_exact(&mut word)?;
    reader.read_exact(&mut kind)?;
    let (size, header_len) = match u32::from_be_bytes(word) {
        0 => (remaining, 8),
        1 => {
            let mut extended = [0; 8];
            reader.read_exact(&mut extended)?;
            (u64::from_be_bytes(extended), 16)
        }
        n => (u64::from(n), 8),
    };
    if size < header_len as u64 || size > remaining {
        return Err(invalid_mp4());
    }
    Ok(BoxHeader {
        kind,
        size,
        header_len,
    })
}

// Seek over mdat (which may exceed 4 GiB) even for a trailing moov.
// Bound allocations independently of the size declared by an untrusted file.
async fn read_moov(path: &FsPath, selected: Option<usize>) -> io::Result<Moov> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut file = std::fs::File::open(path)?;
        let len = file.metadata()?.len();
        let mut offset = 0;
        while offset < len {
            file.seek(SeekFrom::Start(offset))?;
            let atom = box_header(&mut file, len - offset)?;
            if &atom.kind == b"moov" {
                if atom.size > 128 * 1024 * 1024 {
                    return Err(invalid_mp4());
                }
                let mut bytes = vec![0; atom.size as usize];
                file.seek(SeekFrom::Start(offset))?;
                file.read_exact(&mut bytes)?;
                if let Some(index) = selected {
                    patch_moov_for_audio_track(&mut bytes, index)?;
                }
                return Ok(Moov {
                    offset,
                    bytes: bytes.into(),
                });
            }
            offset += atom.size;
        }
        Err(invalid_mp4())
    })
    .await?
}

// All ranges below are absolute offsets into the metadata buffer, excluding
// the box header. Validate each child against its parent before descending.
fn next_box(bytes: &[u8], rest: &mut Range<usize>) -> io::Result<([u8; 4], Range<usize>)> {
    let atom = box_header(&bytes[rest.clone()], rest.len() as u64)?;
    let payload = rest.start + atom.header_len;
    rest.start += atom.size as usize;
    Ok((atom.kind, payload..rest.start))
}

fn child(bytes: &[u8], mut rest: Range<usize>, name: &[u8; 4]) -> io::Result<Range<usize>> {
    while !rest.is_empty() {
        let (kind, body) = next_box(bytes, &mut rest)?;
        if &kind == name {
            return Ok(body);
        }
    }
    Err(invalid_mp4())
}

fn media_handler(bytes: &[u8], mdia: Range<usize>) -> io::Result<&[u8]> {
    let handler = child(bytes, mdia, b"hdlr")?;
    bytes[handler].get(8..12).ok_or_else(invalid_mp4)
}

fn is_hvc1(bytes: &[u8]) -> io::Result<bool> {
    let mut rest = child(bytes, 0..bytes.len(), b"moov")?;
    while !rest.is_empty() {
        let (kind, trak) = next_box(bytes, &mut rest)?;
        if &kind != b"trak" {
            continue;
        }
        let mdia = child(bytes, trak, b"mdia")?;
        if media_handler(bytes, mdia.clone())? == b"vide" {
            let minf = child(bytes, mdia, b"minf")?;
            let stbl = child(bytes, minf, b"stbl")?;
            let stsd = child(bytes, stbl, b"stsd")?;
            // FullBox version/flags, entry count, first sample entry size, tag.
            return Ok(bytes[stsd].get(12..16) == Some(b"hvc1"));
        }
    }
    Ok(false)
}

fn patch_moov_for_audio_track(bytes: &mut [u8], selected_audio_index: usize) -> io::Result<()> {
    let mut rest = child(bytes, 0..bytes.len(), b"moov")?;
    let mut audio_index = 0;
    while !rest.is_empty() {
        let start = rest.start;
        let (kind, trak) = next_box(bytes, &mut rest)?;
        if &kind != b"trak" {
            continue;
        }
        let mdia = child(bytes, trak.clone(), b"mdia")?;
        if media_handler(bytes, mdia)? != b"soun" {
            continue;
        }
        if audio_index == selected_audio_index {
            let tkhd = child(bytes, trak, b"tkhd")?;
            // Preserve the version byte, enable this track and include it in the movie.
            bytes[tkhd]
                .get_mut(1..4)
                .ok_or_else(invalid_mp4)?
                .copy_from_slice(&[0, 0, 3]);
        } else {
            // Keep every sample offset valid, including extended-size boxes.
            bytes[start + 4..start + 8].copy_from_slice(b"free");
        }
        audio_index += 1;
    }
    if selected_audio_index >= audio_index {
        return Err(invalid_mp4());
    }
    Ok(())
}

#[derive(Deserialize)]
struct Params {
    token: Option<String>,
    t: Option<String>,
    a: Option<usize>,
    start: Option<f64>,
    end: Option<f64>,
    tiles: Option<u32>,
}

impl Params {
    /// Validated filmstrip start, end and tile count.
    fn strip(&self, duration: f64) -> Option<(f64, f64, u32)> {
        let start = self.start.unwrap_or(0.0);
        let end = self.end.unwrap_or(duration);
        let tiles = self.tiles.unwrap_or(16);
        if !start.is_finite() || !end.is_finite() || start < 0.0 || tiles == 0 {
            return None;
        }
        let end = end.min(duration);
        (end > start).then_some((start, end, tiles.clamp(4, 24)))
    }
}

async fn serve(
    State(server): State<Arc<Server>>,
    Path((id, resource)): Path<(String, String)>,
    Query(query): Query<Params>,
    request: Request,
) -> Response {
    let mut hosts = request.headers().get_all(header::HOST).iter();
    if !hosts
        .next()
        .is_some_and(|host| server.hosts.iter().any(|allowed| host == allowed.as_str()))
        || hosts.next().is_some()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if query.token.as_deref() != Some(&server.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let session = server
        .sessions
        .lock()
        .unwrap()
        .recent
        .iter()
        .find(|s| s.id == id)
        .cloned();
    let Some(session) = session else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let result = match resource.as_str() {
        "video" => {
            let patch = if let Some(index) = query.a {
                let Some(slot) = session.solo.get(index) else {
                    return StatusCode::NOT_FOUND.into_response();
                };
                match slot
                    .get_or_try_init(|| read_moov(&session.video, Some(index)))
                    .await
                {
                    Ok(moov) => Some(moov),
                    Err(_) => return StatusCode::UNPROCESSABLE_ENTITY.into_response(),
                }
            } else {
                None
            };
            let mov = session
                .video
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("mov"));
            return file(
                &session.video,
                if mov { "video/quicktime" } else { "video/mp4" },
                request,
                patch,
            )
            .await;
        }
        "frame" => {
            let Some(t) = query
                .t
                .as_deref()
                .unwrap_or("0")
                .parse::<f64>()
                .ok()
                .filter(|t| t.is_finite() && *t >= 0.0)
            else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            session.frame(t).await
        }
        "filmstrip" => {
            let Some((start, end, tiles)) = query.strip(session.duration()) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            session.strip(start, end, tiles).await
        }
        _ => {
            let Some(index) = resource
                .strip_prefix("audio/")
                .and_then(|s| s.parse::<usize>().ok())
                .filter(|&i| i < session.audio.len())
            else {
                return StatusCode::NOT_FOUND.into_response();
            };
            match session.audio_file(index).await {
                Ok(path) => return file(path, "audio/mp4", request, None).await,
                Err(error) => Err(error),
            }
        }
    };
    match result {
        Ok(jpeg) => ([(header::CONTENT_TYPE, "image/jpeg")], jpeg).into_response(),
        // Superseded by a newer strip, or the clip was closed.
        Err(e) if e.kind == ErrorKind::Cancelled => StatusCode::CONFLICT.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.summary).into_response(),
    }
}

const CHUNK: usize = 256 * 1024;

// Keep ServeFile's exact range, HEAD and conditional request semantics. Only
// replace bodies that intersect the patched metadata, never their headers.
async fn file(
    path: &FsPath,
    mime: &'static str,
    request: Request,
    patch: Option<&Moov>,
) -> Response {
    let head = request.method() == Method::HEAD;
    let Ok(response) = ServeFile::new(path)
        .with_buf_chunk_size(CHUNK)
        .try_call(request)
        .await
    else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut response = response.into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, mime.parse().unwrap());
    if let Some(moov) = patch
        && !head
        && response.status().is_success()
        && patch_response(path, moov, &mut response).await.is_err()
    {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    response
}

async fn patch_response(path: &FsPath, moov: &Moov, response: &mut Response) -> io::Result<()> {
    let headers = response.headers();
    let start = if response.status() == StatusCode::PARTIAL_CONTENT {
        headers
            .get(header::CONTENT_RANGE)
            .and_then(|v| {
                v.to_str()
                    .ok()?
                    .strip_prefix("bytes ")?
                    .split_once('-')?
                    .0
                    .parse::<u64>()
                    .ok()
            })
            .ok_or_else(invalid_mp4)?
    } else {
        0
    };
    let len = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .ok_or_else(invalid_mp4)?;
    let end = start + len;
    let left = start.max(moov.offset);
    let right = end.min(moov.offset + moov.bytes.len() as u64);
    if left >= right {
        return Ok(());
    }

    let slice = moov
        .bytes
        .slice((left - moov.offset) as usize..(right - moov.offset) as usize);
    let mut reader: Box<dyn tokio::io::AsyncRead + Send + Unpin> = Box::new(Cursor::new(slice));
    if start < left {
        let mut prefix = tokio::fs::File::open(path).await?;
        prefix.seek(SeekFrom::Start(start)).await?;
        reader = Box::new(prefix.take(left - start).chain(reader));
    }
    if right < end {
        let mut suffix = tokio::fs::File::open(path).await?;
        suffix.seek(SeekFrom::Start(right)).await?;
        reader = Box::new(reader.chain(suffix.take(end - right)));
    }
    *response.body_mut() = Body::from_stream(ReaderStream::with_capacity(reader, CHUNK));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cutdown_core::{FfmpegPaths, probe_media};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
        sync::oneshot,
    };

    async fn get_url(url: &str, range: Option<&str>, status: u16) -> (String, Vec<u8>) {
        request_url(url, range, status, "GET", None).await
    }

    async fn request_url(
        url: &str,
        range: Option<&str>,
        status: u16,
        method: &str,
        host: Option<&str>,
    ) -> (String, Vec<u8>) {
        let (headers, body) =
            request_origin(url, range, status, method, host, "tauri://localhost").await;
        assert!(headers.contains("access-control-allow-origin: tauri://localhost"));
        (headers, body)
    }
    async fn request_origin(
        url: &str,
        range: Option<&str>,
        status: u16,
        method: &str,
        host: Option<&str>,
        origin: &str,
    ) -> (String, Vec<u8>) {
        let (addr, path) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once('/')
            .unwrap();
        assert!(addr.starts_with("127.0.0.1:"));
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let range = range
            .map(|r| format!("Range: bytes={r}\r\n"))
            .unwrap_or_default();
        let host = host.unwrap_or(addr);
        stream.write_all(format!(
            "{method} /{path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n{range}Connection: close\r\n\r\n"
        ).as_bytes()).await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let end = response.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let headers = String::from_utf8_lossy(&response[..end]).to_lowercase();
        assert!(
            headers.starts_with(&format!("http/1.1 {status} ")),
            "{headers}"
        );
        (headers, response[end + 4..].to_vec())
    }

    async fn fixture(dir: &TempDir, name: &str, codec: &str) -> (PathBuf, MediaInfo) {
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let input = dir.path().join(name);
        let output = new_tokio_command(&paths.ffmpeg)
            .args([
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=24:duration=1",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1",
                "-c:v",
                codec,
                "-c:a",
                "aac",
            ])
            .arg(&input)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let media = probe_media(&paths, &input).unwrap();
        (paths.ffmpeg, media)
    }

    async fn assert_solo(paths: &FfmpegPaths, file: &FsPath, data: &[u8], hz: usize) {
        std::fs::write(file, data).unwrap();
        let probe = new_tokio_command(&paths.ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "a",
                "-show_entries",
                "stream=codec_name:stream_disposition=default",
                "-of",
                "json",
            ])
            .arg(file)
            .output()
            .await
            .unwrap();
        assert!(probe.status.success());
        let info: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
        let streams = info["streams"].as_array().unwrap();
        assert_eq!(streams.len(), 1);
        assert_eq!(streams[0]["codec_name"], "aac");
        assert_eq!(streams[0]["disposition"]["default"], 1);

        // Count positive zero crossings in the middle half-second, avoiding AAC priming.
        let audio = new_tokio_command(&paths.ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(file)
            .args([
                "-map",
                "0:a:0",
                "-af",
                "aresample=8000,atrim=start_sample=1600:end_sample=5600",
                "-ac",
                "1",
                "-f",
                "s16le",
                "pipe:1",
            ])
            .output()
            .await
            .unwrap();
        assert!(audio.status.success());
        let samples: Vec<_> = audio
            .stdout
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(i16::from_le_bytes)
            .collect();
        assert_eq!(samples.len(), 4000);
        let measured = samples.windows(2).filter(|p| p[0] <= 0 && p[1] > 0).count() * 2;
        assert!(
            measured.abs_diff(hz) <= 4,
            "expected {hz} Hz, got {measured} Hz"
        );
    }

    #[tokio::test]
    async fn obs_solo_full_and_reassembled_ranges() {
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("obs.mkv");
        let status = new_tokio_command(&paths.ffmpeg)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=640x360:rate=30:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=660:duration=2",
                "-map",
                "0:v",
                "-map",
                "1:a",
                "-map",
                "2:a",
                "-map",
                "3:a",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-crf",
                "15",
                "-c:a",
                "aac",
            ])
            .arg(&source)
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let open = |path: &FsPath| {
            server.prepare_preview(
                server.begin(),
                paths.ffmpeg.clone(),
                probe_media(&paths, path).unwrap(),
                Default::default(),
                false,
                |_| unreachable!(),
            )
        };
        let view = open(&source).await.unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Remux);
        let session = server.server.sessions.lock().unwrap().recent[0].clone();
        let original = std::fs::read(&session.video).unwrap();
        let moov = child(&original, 0..original.len(), b"moov").unwrap();
        let mdat = child(&original, 0..original.len(), b"mdat").unwrap();
        assert!(moov.end <= mdat.start && mdat.len() > CHUNK);
        let output = dir.path().join("solo.mp4");
        for (index, hz) in [440, 880, 660].into_iter().enumerate() {
            let url = format!("{}&a={index}", view.video_url);
            let (headers, full) = get_url(&url, None, 200).await;
            assert!(headers.contains(&format!("content-length: {}", original.len())));
            assert_eq!(full.len(), original.len());
            assert_eq!(full[..moov.start], original[..moov.start]);
            assert_eq!(full[moov.end..], original[moov.end..]);
            assert_solo(&paths, &output, &full, hz).await;

            let mut assembled = Vec::new();
            for end in [
                moov.start + 16,
                moov.start + moov.len() / 2,
                moov.end - 16,
                mdat.start + 20,
                mdat.start + CHUNK,
                full.len(),
            ] {
                let start = assembled.len();
                let range = format!("{start}-{}", end - 1);
                let (h, part) = get_url(&url, Some(&range), 206).await;
                assert!(h.contains(&format!("content-range: bytes {range}/{}", full.len())));
                assert_eq!(part, full[start..end]);
                assembled.extend(part);
            }
            assert_solo(&paths, &output, &assembled, hz).await;
            let (head, empty) = request_url(&url, Some("4-20"), 206, "HEAD", None).await;
            assert!(empty.is_empty() && head.contains("content-length: 17"));
            let (head, empty) = request_url(&url, None, 200, "HEAD", None).await;
            assert!(empty.is_empty() && head.contains(&format!("content-length: {}", full.len())));
            assert_eq!(get_url(&url, Some("1-"), 206).await.1, full[1..]);
            let suffix = full.len() - moov.start;
            assert_eq!(
                get_url(&url, Some(&format!("-{suffix}")), 206).await.1,
                full[moov.start..]
            );
            get_url(&url, Some(&format!("{}-", full.len())), 416).await;
        }
        get_url(&format!("{}&a=3", view.video_url), None, 404).await;
        assert_eq!(get_url(&view.video_url, None, 200).await.1, original);
        assert_eq!(std::fs::read(&session.video).unwrap(), original);
        assert_eq!(std::fs::read_dir(session.dir.path()).unwrap().count(), 1);

        // Original QuickTime files can have their moov after the samples.
        let mov = dir.path().join("direct.mov");
        assert!(
            new_tokio_command(&paths.ffmpeg)
                .args(["-v", "error", "-i"])
                .arg(&session.video)
                .args(["-map", "0", "-c", "copy"])
                .arg(&mov)
                .status()
                .await
                .unwrap()
                .success()
        );
        let direct = open(&mov).await.unwrap();
        assert_eq!(direct.strategy, PreviewStrategy::Direct);
        let before = std::fs::read(&mov).unwrap();
        let moov = child(&before, 0..before.len(), b"moov").unwrap();
        assert!(moov.start > CHUNK);
        let url = format!("{}&a=2", direct.video_url);
        let (_, full) = get_url(&url, None, 200).await;
        assert_solo(&paths, &output, &full, 660).await;
        assert_eq!(
            get_url(&url, Some(&format!("{}-", moov.start - 32)), 206)
                .await
                .1,
            full[moov.start - 32..]
        );
        assert_eq!(std::fs::read(&mov).unwrap(), before);
    }

    #[tokio::test]
    async fn extended_boxes_and_invalid_sizes() {
        fn extended(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            [
                &1_u32.to_be_bytes()[..],
                kind,
                &(16 + data.len() as u64).to_be_bytes(),
                data,
            ]
            .concat()
        }
        let tkhd = extended(b"tkhd", &[1, 0, 0, 0]);
        let mdia = extended(b"mdia", &extended(b"hdlr", b"12345678soun"));
        let trak = extended(b"trak", &[tkhd, mdia].concat());
        let moov = extended(b"moov", &[&trak[..], &trak].concat());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("extended.mp4");
        let prefix = extended(b"mdat", b"12345678");
        std::fs::write(&path, [&prefix[..], &moov].concat()).unwrap();
        let patched = read_moov(&path, Some(1)).await.unwrap();
        assert_eq!(patched.offset, prefix.len() as u64);
        assert_eq!(patched.bytes.len(), moov.len());
        assert_eq!(&patched.bytes[20..24], b"free");
        let flags = 16 + trak.len() + 16 + 16;
        assert_eq!(&patched.bytes[flags..flags + 4], &[1, 0, 0, 3]);
        for size in [4, 15, u64::MAX] {
            let mut bad = moov.clone();
            bad[24..32].copy_from_slice(&size.to_be_bytes());
            assert!(patch_moov_for_audio_track(&mut bad, 0).is_err());
        }
        for end in 0..moov.len() {
            assert!(patch_moov_for_audio_track(&mut moov[..end].to_vec(), 0).is_err());
        }
    }

    #[tokio::test]
    async fn mixed_audio_remux_preserves_aac_and_converts_pcm() {
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("mixed.mkv");
        assert!(
            new_tokio_command(&paths.ffmpeg)
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc2=s=160x90:d=1,setsar=3/2",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=1",
                    "-map",
                    "0:v",
                    "-map",
                    "1:a",
                    "-map",
                    "1:a",
                    "-c:v",
                    "libx264",
                    "-c:a:0",
                    "aac",
                    "-c:a:1",
                    "pcm_s16le"
                ])
                .arg(&source)
                .status()
                .await
                .unwrap()
                .success()
        );
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let mut media = probe_media(&paths, &source).unwrap();
        let view = server
            .prepare_preview(
                server.begin(),
                paths.ffmpeg.clone(),
                media.clone(),
                Default::default(),
                false,
                |_| unreachable!(),
            )
            .await
            .unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Remux);
        let remux = server.server.sessions.lock().unwrap().recent[0]
            .video
            .clone();
        let tracks = probe_media(&paths, &remux).unwrap().audio_tracks;
        assert_eq!(tracks.len(), 2);
        assert!(tracks.iter().all(|track| track.codec == "aac"));
        assert_eq!((tracks[0].channels, tracks[1].channels), (1, 2));

        let (tx, rx) = oneshot::channel();
        let proxy = server
            .prepare_preview(
                server.begin(),
                paths.ffmpeg.clone(),
                media.clone(),
                Default::default(),
                true,
                move |event| {
                    tx.send(event).ok();
                },
            )
            .await
            .unwrap();
        assert_eq!(proxy.strategy, PreviewStrategy::Proxy);
        assert!(rx.await.unwrap().ready);
        let proxy_path = server
            .server
            .sessions
            .lock()
            .unwrap()
            .recent
            .back()
            .unwrap()
            .video
            .clone();
        let info = probe_media(&paths, &proxy_path).unwrap();
        assert_eq!((proxy.crop_width, proxy.crop_height), (160, 90));
        assert_eq!((proxy.source_width, proxy.source_height), (240, 90));
        assert_eq!((info.video.crop_width, info.video.crop_height), (240, 90));
        assert_eq!(
            (info.video.display_width, info.video.display_height),
            (240, 90)
        );
        assert_eq!(info.audio_tracks.len(), 2);
        assert!(info.audio_tracks.iter().all(|t| t.codec == "aac"));
        let (_, body) = get_url(&format!("{}&a=1", proxy.video_url), None, 200).await;
        let solo = dir.path().join("proxy-solo.mp4");
        std::fs::write(&solo, body).unwrap();
        let solo = probe_media(&paths, &solo).unwrap();
        assert_eq!(solo.audio_tracks.len(), 1);
        assert_eq!(solo.audio_tracks[0].channels, 2);
        let size = remux.metadata().unwrap().len();
        assert_eq!(server.clear_cache(), size);
        assert!(!remux.exists() && proxy_path.exists() && source.exists());
        assert_eq!(server.clear_cache(), 0);

        media.path.set_extension("MOV");
        media.format = "mov,mp4".into();
        media.video.codec = "prores".into();
        media.video.bit_depth = Some(10);
        assert_eq!(
            strategy(&media),
            if cfg!(target_os = "macos") {
                PreviewStrategy::Direct
            } else {
                PreviewStrategy::Proxy
            }
        );
        media.video.codec = "hevc".into();
        for depth in [8, 10] {
            media.video.bit_depth = Some(depth);
            assert_eq!(
                strategy(&media),
                if cfg!(target_os = "macos") {
                    PreviewStrategy::Direct
                } else {
                    PreviewStrategy::Proxy
                }
            );
        }
        media.video.pixel_format = "yuv444p10le".into();
        assert_eq!(strategy(&media), PreviewStrategy::Proxy);
    }

    #[tokio::test]
    async fn direct_ranges_auth_and_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, media) = fixture(&dir, "direct.mp4", "libx264").await;
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let open = || {
            server.prepare_preview(
                server.begin(),
                exe.clone(),
                media.clone(),
                Default::default(),
                false,
                |_| unreachable!(),
            )
        };
        let view = open().await.unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Direct);
        let data = std::fs::read(&media.path).unwrap();
        let url = &view.video_url;
        for origin in [
            "https://evil.example",
            "https://tauri.localhost",
            "http://tauri.localhost",
            "http://127.0.0.1:1420",
            "http://localhost:1420",
        ] {
            let (headers, _) = request_origin(url, None, 200, "HEAD", None, origin).await;
            let allowed = origin.ends_with("tauri.localhost")
                || (cfg!(debug_assertions) && origin.ends_with(":1420"));
            assert_eq!(headers.contains("access-control-allow-origin:"), allowed);
        }
        let bare = url.split_once('?').unwrap().0;
        request_url(url, None, 403, "GET", Some("evil.example")).await;
        request_url(url, None, 403, "GET", Some("127.0.0.1:0")).await;
        request_url(url, None, 200, "GET", Some(&server.server.hosts[1])).await;
        get_url(bare, None, 401).await;
        get_url(&format!("{bare}?token=no"), None, 401).await;
        let (h, b) = get_url(url, Some("5-19"), 206).await;
        assert!(h.contains("accept-ranges: bytes"));
        assert!(h.contains(&format!("content-range: bytes 5-19/{}", data.len())));
        assert!(h.contains("content-length: 15"));
        assert!(h.contains("content-type: video/mp4"));
        assert_eq!(b, data[5..20]);
        assert_eq!(
            get_url(url, Some("-6"), 206).await.1,
            data[data.len() - 6..]
        );
        assert_eq!(get_url(url, Some("11-"), 206).await.1, data[11..]);
        let (h, _) = get_url(url, Some("999999999-"), 416).await;
        assert!(h.contains(&format!("content-range: bytes */{}", data.len())));
        for _ in 0..3 {
            open().await.unwrap();
        }
        get_url(url, None, 404).await;
        let mut sessions = server.server.sessions.lock().unwrap();
        assert_eq!(sessions.recent.len(), 3);
        for session in &sessions.recent {
            std::fs::write(session.dir.path().join("cached"), [0; 100]).unwrap();
        }
        let oldest = sessions.recent.front().unwrap().dir.path().to_owned();
        assert_eq!(sessions.trim(200, 3), 100);
        assert_eq!(sessions.recent.len(), 2);
        assert!(!oldest.exists());
        assert!(media.path.exists());
    }

    #[tokio::test]
    async fn real_mkv_remux_jpegs_and_solo_audio() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, media) = fixture(&dir, "OBS #1 — café.mkv", "libx264").await;
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let view = server
            .prepare_preview(
                server.begin(),
                exe,
                media,
                Default::default(),
                false,
                |_| unreachable!(),
            )
            .await
            .unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Remux);
        assert!(view.ready);
        let (_, video) = get_url(&view.video_url, Some("0-31"), 206).await;
        assert_eq!(&video[4..8], b"ftyp");
        let (h, audio) = get_url(&view.audio_tracks[0].url, Some("0-31"), 206).await;
        assert!(h.contains("content-type: audio/mp4") && h.contains("content-length: 32"));
        assert_eq!(&audio[4..8], b"ftyp");
        for url in [
            &format!("{}&t=0.25", view.frame_base_url),
            &view.filmstrip_url,
        ] {
            let (h, bytes) = get_url(url, None, 200).await;
            assert!(h.contains("content-type: image/jpeg"));
            assert!(bytes.starts_with(&[0xff, 0xd8]) && bytes.ends_with(&[0xff, 0xd9]));
            assert_eq!(bytes, get_url(url, None, 200).await.1);
        }
        get_url(&format!("{}&t=NaN", view.frame_base_url), None, 400).await;
        get_url(
            &format!("{}&t={}", view.frame_base_url, view.duration_seconds),
            None,
            200,
        )
        .await;
        let temp = server.server.sessions.lock().unwrap().recent[0]
            .dir
            .path()
            .to_owned();
        server.shutdown();
        server.wait_for_cleanup().await;
        assert!(!temp.exists());
    }

    #[tokio::test]
    async fn zoomed_filmstrips_are_distinct_cached_and_validated() {
        let dir = tempfile::tempdir().unwrap();
        // One second of video holds a single keyframe.
        let (exe, media) = fixture(&dir, "zoom.mp4", "libx264").await;
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let view = server
            .prepare_preview(
                server.begin(),
                exe.clone(),
                media,
                Default::default(),
                false,
                |_| unreachable!(),
            )
            .await
            .unwrap();
        let session = server.server.sessions.lock().unwrap().recent[0].clone();
        let strip = |query: &str, status| {
            let url = format!("{}{query}", view.filmstrip_url);
            async move { get_url(&url, None, status).await }
        };
        let (headers, zoomed) = strip("&start=0.2&end=0.8&tiles=8", 200).await;
        assert!(headers.contains("content-type: image/jpeg"));
        let gray = strip_gray(&exe, &dir, &zoomed, 8).await;
        // Every tile must show its own frame, not the shared keyframe.
        for n in 1..8 {
            let (a, b) = (tile_gray(&gray, n - 1), tile_gray(&gray, n));
            let changed = a.iter().zip(&b).filter(|(a, b)| a.abs_diff(**b) > 40);
            assert!(changed.count() > 50, "tiles {} and {n} match", n - 1);
        }
        // Tile n must show the frame at start + n * step, give or take one.
        let frames = new_tokio_command(&exe)
            .args(["-v", "error", "-i"])
            .arg(&session.media.path)
            .args(["-vf", "scale=160:90", "-pix_fmt", "gray"])
            .args(["-f", "rawvideo", "pipe:1"])
            .output()
            .await
            .unwrap()
            .stdout;
        for n in 0..8 {
            let tile = tile_gray(&gray, n);
            let difference = |frame: &[u8]| -> u64 {
                let pairs = tile.iter().zip(frame);
                pairs.map(|(a, b)| u64::from(a.abs_diff(*b))).sum()
            };
            let shown = frames
                .chunks(160 * 90)
                .enumerate()
                .min_by_key(|(_, frame)| difference(frame))
                .unwrap()
                .0;
            let expected = ((0.2 + 0.075 * n as f64) * 24.0) as usize;
            assert!(
                shown.abs_diff(expected) <= 1,
                "tile {n}: {shown}, {expected}"
            );
        }

        // Identical requests share one render.
        let query = "&start=0.2&end=0.8&tiles=8";
        session.filmstrips.lock().unwrap().clear();
        let (a, b) = tokio::join!(strip(query, 200), strip(query, 200));
        assert_eq!((&a.1, &b.1), (&zoomed, &zoomed));
        assert_eq!(session.filmstrips.lock().unwrap().len(), 1);
        let (_, full) = strip("", 200).await;
        assert_ne!(full, zoomed);
        // An end past the clip is clamped and shares the full strip's entry.
        assert_eq!(strip("&start=0&end=99&tiles=16", 200).await.1, full);
        assert_eq!(session.filmstrips.lock().unwrap().len(), 2);
        // Tile counts are clamped, and the last frame is still reachable.
        let (_, tail) = strip("&start=0.99&tiles=1", 200).await;
        strip_gray(&exe, &dir, &tail, 4).await;
        assert_eq!(session.filmstrips.lock().unwrap()[0].0.2, 4);
        // Past the last frame, tiles repeat it instead of failing.
        let (_, tail) = strip("&start=0.9&end=1&tiles=16", 200).await;
        let gray = strip_gray(&exe, &dir, &tail, 16).await;
        assert!(tile_gray(&gray, 15).iter().any(|p| *p > 40));
        strip("&tiles=99", 200).await;
        assert_eq!(session.filmstrips.lock().unwrap()[0].0.2, 24);

        for query in [
            "&start=0.8&end=0.2",
            "&start=0.5&end=0.5",
            "&start=-1",
            "&start=99",
            "&start=NaN",
            "&end=inf",
            "&tiles=0",
        ] {
            strip(query, 400).await;
        }
        // The oldest strips are dropped once the cache is full.
        {
            let mut strips = session.filmstrips.lock().unwrap();
            for n in 0..16 - strips.len() as u64 {
                strips.push_front(((n, n, 0), Bytes::new()));
            }
            assert_eq!(strips.back().unwrap().0, (200, 800, 8));
        }
        strip("&start=0.1&tiles=4", 200).await;
        let strips = session.filmstrips.lock().unwrap();
        assert_eq!(strips.len(), 16);
        assert!(strips.iter().all(|(key, _)| *key != (200, 800, 8)));
    }

    /// Decode a strip to gray and check its size.
    async fn strip_gray(exe: &FsPath, dir: &TempDir, jpeg: &[u8], tiles: usize) -> Vec<u8> {
        let jpg = dir.path().join("strip-gray.jpg");
        std::fs::write(&jpg, jpeg).unwrap();
        let output = new_tokio_command(exe)
            .args(["-v", "error", "-i"])
            .arg(&jpg)
            .args([
                "-vf", "showinfo", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
            ])
            .args(["-loglevel", "info"])
            .output()
            .await
            .unwrap();
        let info = String::from_utf8_lossy(&output.stderr);
        assert!(info.contains(&format!("s:{}x90", tiles * 160)), "{info}");
        assert_eq!(output.stdout.len(), tiles * 160 * 90);
        output.stdout
    }

    fn tile_gray(strip: &[u8], n: usize) -> Vec<u8> {
        strip
            .chunks(strip.len() / 90)
            .flat_map(|row| &row[n * 160..(n + 1) * 160])
            .copied()
            .collect()
    }

    #[tokio::test]
    async fn zoomed_filmstrips_keep_the_display_shape() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, media) = fixture(&dir, "square.mp4", "libx264").await;
        let input = dir.path().join("tall.mp4");
        let status = new_tokio_command(&exe)
            .args(["-v", "error", "-i"])
            .arg(&media.path)
            .args(["-vf", "setsar=1/2", "-c:v", "libx264"])
            .arg(&input)
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let media = probe_media(&paths, &input).unwrap();
        let (width, _) = fit(
            media.video.display_width,
            media.video.display_height,
            160,
            90,
        );
        assert_eq!(width, 80);
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let view = server
            .prepare_preview(
                server.begin(),
                exe.clone(),
                media,
                Default::default(),
                false,
                |_| unreachable!(),
            )
            .await
            .unwrap();
        let url = format!("{}&start=0.2&end=0.8&tiles=4", view.filmstrip_url);
        let (_, strip) = get_url(&url, None, 200).await;
        let gray = strip_gray(&exe, &dir, &strip, 4).await;
        for n in 0..4 {
            for row in tile_gray(&gray, n).chunks(160) {
                // Skip the edge, where JPEG blocks mix both sides.
                assert!(row[..32].iter().chain(&row[128..]).all(|p| *p < 24));
            }
            assert!(tile_gray(&gray, n).iter().any(|p| *p > 100));
        }
    }

    // A stand-in for FFmpeg that never finishes, so every render is in flight.
    #[cfg(unix)]
    #[tokio::test]
    async fn stale_zoomed_filmstrips_stop_ffmpeg_and_are_not_cached() {
        use std::time::Duration;

        async fn eventually(what: &str, check: impl Fn() -> bool) {
            for _ in 0..200 {
                if check() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("timed out: {what}");
        }
        let dir = tempfile::tempdir().unwrap();
        let (_, media) = fixture(&dir, "stale.mp4", "libx264").await;
        let exe = dir.path().join("ffmpeg");
        let log = dir.path().join("pids");
        // Written by a child process: a concurrent test could otherwise inherit
        // the open file, and Linux refuses to run a file open for writing.
        let script = format!(
            "#!/bin/sh\ncase \"$*\" in *framecrc*) exit;; esac\necho $$ >> '{}'\nexec sleep 60\n",
            log.display()
        );
        let status = std::process::Command::new("/bin/sh")
            .args(["-c", "printf %s \"$1\" > \"$2\" && chmod +x \"$2\"", "sh"])
            .arg(script)
            .arg(&exe)
            .status()
            .unwrap();
        assert!(status.success());
        let pids = || -> Vec<String> {
            let log = std::fs::read_to_string(&log).unwrap_or_default();
            log.lines().map(str::to_owned).collect()
        };
        let alive = |pid: &str| {
            std::process::Command::new("/bin/kill")
                .args(["-0", pid])
                .stderr(Stdio::null())
                .status()
                .unwrap()
                .success()
        };
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let view = server
            .prepare_preview(
                server.begin(),
                exe,
                media,
                Default::default(),
                false,
                |_| unreachable!(),
            )
            .await
            .unwrap();
        let session = server.server.sessions.lock().unwrap().recent[0].clone();
        let request = |query: &str, status| {
            let url = format!("{}{query}", view.filmstrip_url);
            tokio::spawn(async move { get_url(&url, None, status).await })
        };

        let full = request("", 200);
        eventually("full strip starts", || pids().len() == 4).await;
        let old = request("&start=0.1&end=0.5", 409);
        eventually("old strip starts", || pids().len() == 5).await;
        let new = request("&start=0.2&end=0.6", 200);
        old.await.unwrap();
        eventually("new strip starts", || pids().len() == 6).await;
        eventually("old strip is killed", || !alive(&pids()[4])).await;
        assert!(alive(&pids()[5]));

        // Closing the connection is enough to stop the render.
        new.abort();
        assert!(new.await.unwrap_err().is_cancelled());
        eventually("abandoned strip is killed", || !alive(&pids()[5])).await;
        eventually("render lock is free", || {
            session.zoomed_render.try_lock().is_ok()
        })
        .await;
        assert!(session.filmstrips.lock().unwrap().is_empty());

        // Zooming never touched the full strip.
        assert!(pids()[..4].iter().all(|pid| alive(pid)));
        full.abort();
        eventually("full strip is killed", || !pids().iter().any(|p| alive(p))).await;
    }

    #[tokio::test]
    async fn replacing_a_proxy_cancels_the_old_task_without_a_stale_event() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, media) = fixture(&dir, "old.mkv", "mpeg4").await;
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let (tx, rx) = oneshot::channel();
        let old = server.begin();
        server
            .prepare_preview(
                old.clone(),
                exe,
                media,
                Default::default(),
                false,
                move |event| {
                    tx.send(event).ok();
                },
            )
            .await
            .unwrap();
        let new = server.begin();
        assert!(old.is_cancelled() && !new.is_cancelled());
        assert!(rx.await.is_err());
        server.shutdown();
        server.wait_for_cleanup().await;
    }

    #[tokio::test]
    async fn hdr_proxy_and_thumbnails_use_the_probed_tone_map() {
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("hdr.mkv");
        let status = new_tokio_command(&paths.ffmpeg)
            .args([
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=24:duration=1,format=yuv420p10le,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084",
                "-c:v",
                "libx265",
                "-preset",
                "ultrafast",
                "-x265-params",
                "log-level=error",
                "-colorspace",
                "bt2020nc",
                "-color_primaries",
                "bt2020",
                "-color_trc",
                "smpte2084",
            ])
            .arg(&input)
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let mut media = probe_media(&paths, &input).unwrap();
        assert!(media.video.is_hdr);
        let caps = cutdown_core::probe_capabilities(&paths, None);
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        if cfg!(target_os = "macos") {
            let remux = server
                .prepare_preview(
                    server.begin(),
                    paths.ffmpeg.clone(),
                    media.clone(),
                    Default::default(),
                    false,
                    |_| unreachable!(),
                )
                .await
                .unwrap();
            assert_eq!(remux.strategy, PreviewStrategy::Remux);
            let video = server.server.sessions.lock().unwrap().recent[0]
                .video
                .clone();
            assert!(is_hvc1(&read_moov(&video, None).await.unwrap().bytes).unwrap());
            let native = probe_media(&paths, &video).unwrap();
            assert!(native.video.is_hdr);
            let direct = server
                .prepare_preview(
                    server.begin(),
                    paths.ffmpeg.clone(),
                    native,
                    Default::default(),
                    false,
                    |_| unreachable!(),
                )
                .await
                .unwrap();
            assert_eq!(direct.strategy, PreviewStrategy::Direct);
            let hev1 = dir.path().join("hev1.mov");
            assert!(
                new_tokio_command(&paths.ffmpeg)
                    .args(["-v", "error", "-i"])
                    .arg(&video)
                    .args(["-c", "copy", "-tag:v", "hev1"])
                    .arg(&hev1)
                    .status()
                    .await
                    .unwrap()
                    .success()
            );
            let retagged = server
                .prepare_preview(
                    server.begin(),
                    paths.ffmpeg.clone(),
                    probe_media(&paths, &hev1).unwrap(),
                    Default::default(),
                    false,
                    |_| unreachable!(),
                )
                .await
                .unwrap();
            assert_eq!(retagged.strategy, PreviewStrategy::Remux);
            // Exercise the HDR fallback on this machine as well.
            media.video.bit_depth = Some(12);
        }
        let (tx, rx) = oneshot::channel();
        let view = server
            .prepare_preview(
                server.begin(),
                paths.ffmpeg.clone(),
                media,
                caps,
                false,
                move |event| {
                    tx.send(event).ok();
                },
            )
            .await
            .unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Proxy);
        get_url(&view.frame_base_url, None, 200).await;
        let (_, strip) = get_url(&view.filmstrip_url, None, 200).await;
        let jpg = dir.path().join("strip.jpg");
        std::fs::write(&jpg, strip).unwrap();
        let size = new_tokio_command(&paths.ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
            ])
            .arg(jpg)
            .output()
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&size.stdout).trim(), "2560,90");
        // A zoomed strip is tone-mapped in the same pass, to the same brightness.
        let session = server
            .server
            .sessions
            .lock()
            .unwrap()
            .recent
            .back()
            .cloned();
        let session = session.unwrap();
        let token = CancellationToken::new();
        let zoomed = session.range_strip(0.2, 0.6, 8, &token).await.unwrap();
        let sought = session.seek_strip(0.2, 0.8, 8, &token).await.unwrap();
        let mut means = Vec::new();
        for strip in [&zoomed, &sought] {
            let gray = strip_gray(&paths.ffmpeg, &dir, strip, 8).await;
            means.push(gray.iter().map(|p| f64::from(*p)).sum::<f64>() / gray.len() as f64);
        }
        assert!((means[0] - means[1]).abs() < 4.0, "{means:?}");
        assert!(rx.await.unwrap().ready);
        let video = server
            .server
            .sessions
            .lock()
            .unwrap()
            .recent
            .back()
            .unwrap()
            .video
            .clone();
        let stream = probe_media(&paths, &video).unwrap().video;
        assert_eq!(stream.codec, "h264");
        assert_eq!(stream.bit_depth, Some(8));
        assert!(!stream.is_hdr);
        assert_eq!(stream.color_transfer.as_deref(), Some("bt709"));
    }

    #[tokio::test]
    async fn proxy_falls_back_and_signals_ready() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, media) = fixture(&dir, "proxy.mkv", "mpeg4").await;
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let (tx, rx) = oneshot::channel();
        let mut caps = HardwareCapabilities::default();
        caps.encoders
            .insert("h264_vaapi".into(), Default::default()); // no upload device
        let view = server
            .prepare_preview(server.begin(), exe, media, caps, false, move |event| {
                tx.send(event).ok();
            })
            .await
            .unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Proxy);
        assert!(!view.ready);
        let event = rx.await.unwrap();
        assert!(event.ready, "{:?}", event.error);
        assert_eq!(event.session_id, view.session_id);
        assert_eq!(event.video_url, view.video_url);
        let (h, audio) = get_url(&view.audio_tracks[0].url, Some("0-31"), 206).await;
        assert!(h.contains("content-type: audio/mp4"));
        assert_eq!(&audio[4..8], b"ftyp");
        let (_, video) = get_url(&view.video_url, Some("0-31"), 206).await;
        assert_eq!(&video[4..8], b"ftyp");
        assert_eq!(fit(4096, 2160, 1280, 720), (1280, 676));
    }

    #[tokio::test]
    async fn an_opened_gif_gets_a_proxy_and_frames() {
        let dir = tempfile::tempdir().unwrap();
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let input = dir.path().join("reaction.gif");
        let made = new_tokio_command(&paths.ffmpeg)
            .args(["-nostdin", "-v", "error", "-f", "lavfi", "-i"])
            .arg("testsrc2=size=320x180:rate=15:duration=1")
            .arg(&input)
            .status()
            .await
            .unwrap();
        assert!(made.success());
        let media = probe_media(&paths, &input).unwrap();
        let mut caps = HardwareCapabilities::default();
        caps.encoders.insert("libx264".into(), Default::default());
        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let (tx, rx) = oneshot::channel();
        let view = server
            .prepare_preview(
                server.begin(),
                paths.ffmpeg.clone(),
                media,
                caps,
                false,
                move |event| {
                    tx.send(event).ok();
                },
            )
            .await
            .unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Proxy);
        assert!(view.audio_tracks.is_empty());
        let event = rx.await.unwrap();
        assert!(event.ready, "{:?}", event.error);
        let (_, video) = get_url(&view.video_url, Some("0-31"), 206).await;
        assert_eq!(&video[4..8], b"ftyp");
        let session = server
            .server
            .sessions
            .lock()
            .unwrap()
            .recent
            .back()
            .unwrap()
            .clone();
        for time in [0.0, 0.5, 1.0] {
            assert!(
                session
                    .frame(time)
                    .await
                    .unwrap()
                    .starts_with(&[0xff, 0xd8])
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn releasing_a_preview_cancels_in_flight_proxy_and_frees_cache_when_empty() {
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let (_, media) = fixture(&dir, "closing.mkv", "mpeg4").await;
        let exe = dir.path().join("slow-ffmpeg");
        let log = dir.path().join("proxy-pids");
        let script = format!("#!/bin/sh\necho $$ >> '{}'\nexec sleep 60\n", log.display());
        let status = std::process::Command::new("/bin/sh")
            .args(["-c", "printf %s \"$1\" > \"$2\" && chmod +x \"$2\"", "sh"])
            .arg(script)
            .arg(&exe)
            .status()
            .unwrap();
        assert!(status.success());

        let server = PreviewManager::new_in(dir.path()).await.unwrap();
        let (tx, rx) = oneshot::channel();
        let token = server.begin_with_seq(Some(1));
        let view = server
            .prepare_preview(
                token.clone(),
                exe,
                media,
                Default::default(),
                false,
                move |ev| {
                    tx.send(ev).ok();
                },
            )
            .await
            .unwrap();
        assert_eq!(view.strategy, PreviewStrategy::Proxy);

        // Wait until the background proxy FFmpeg process has actually spawned.
        let mut pid = String::new();
        for _ in 0..200 {
            if let Ok(text) = std::fs::read_to_string(&log)
                && let Some(line) = text.lines().next()
                && !line.is_empty()
            {
                pid = line.to_owned();
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!pid.is_empty(), "proxy ffmpeg never started");

        // Write a cached artifact into the session dir to verify cache protection & clearing.
        let session_dir = server.server.sessions.lock().unwrap().recent[0]
            .dir
            .path()
            .to_owned();
        std::fs::write(session_dir.join("cached.bin"), [7u8; 256]).unwrap();
        // While open, clear_cache protects the active session.
        assert_eq!(server.clear_cache(), 0);
        assert!(session_dir.exists());

        // Closing the clip releases the preview: cancels proxy FFmpeg and drops protection.
        server.release_preview(Some(&view.session_id), Some(2));
        assert!(token.is_cancelled());
        assert!(rx.await.is_err());

        // Wait for the killed proxy process to exit and drop its Arc<Session>.
        let alive = |p: &str| {
            std::process::Command::new("/bin/kill")
                .args(["-0", p])
                .stderr(Stdio::null())
                .status()
                .unwrap()
                .success()
        };
        for _ in 0..200 {
            if !alive(&pid) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!alive(&pid), "proxy ffmpeg should have been killed");

        // Clearing preview cache with the editor empty now frees the closed session's files.
        let mut freed = 0;
        for _ in 0..40 {
            freed = server.clear_cache();
            if !session_dir.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!session_dir.exists());
        assert!(freed >= 256);
    }

    #[tokio::test]
    async fn stale_release_from_closed_clip_does_not_cancel_rapid_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, media) = fixture(&dir, "reopen.mkv", "mpeg4").await;
        let server = PreviewManager::new_in(dir.path()).await.unwrap();

        // Clip 1 starts at seq 1.
        let first_token = server.begin_with_seq(Some(1));
        let first = server
            .prepare_preview(
                first_token.clone(),
                exe.clone(),
                media.clone(),
                Default::default(),
                false,
                |_| {},
            )
            .await
            .unwrap();

        // Rapid reopen: Clip 2 starts at seq 3 BEFORE Clip 1's close release (seq 2) arrives.
        let (tx, rx) = oneshot::channel();
        let second_token = server.begin_with_seq(Some(3));
        let second = server
            .prepare_preview(
                second_token.clone(),
                exe,
                media,
                Default::default(),
                false,
                move |ev| {
                    tx.send(ev).ok();
                },
            )
            .await
            .unwrap();
        assert!(first_token.is_cancelled());

        // Late release for Clip 1 must be ignored and must not cancel or unprotect Clip 2.
        server.release_preview(Some(&first.session_id), Some(2));
        assert!(!second_token.is_cancelled());
        let ready = rx.await.unwrap();
        assert!(ready.ready);
        assert_eq!(ready.session_id, second.session_id);

        // Clip 2 remains protected from clear_cache, while Clip 1 is cleared.
        server.clear_cache();
        let remaining: Vec<_> = server
            .server
            .sessions
            .lock()
            .unwrap()
            .recent
            .iter()
            .map(|s| s.id.clone())
            .collect();
        assert_eq!(remaining, vec![second.session_id]);
    }
}
