use crate::{
    ffmpeg::command_log,
    naming::{available_path, publish_atomic_no_overwrite, stage_output},
    probe::parse_probe_json,
    *,
};
use std::{
    collections::{HashSet, VecDeque},
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
pub use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Log {
    commands: Vec<String>,
    stderr: StderrTail,
}
const LOG_LIMIT: usize = 256 * 1024;
const TRUNCATED: &str = "[… earlier FFmpeg output truncated …]\n";

#[derive(Default)]
struct StderrTail {
    bytes: VecDeque<u8>,
    truncated: bool,
}
impl StderrTail {
    fn append(&mut self, data: &[u8]) {
        let excess = (self.bytes.len() + data.len()).saturating_sub(LOG_LIMIT);
        self.truncated |= excess > 0;
        self.bytes.drain(..excess.min(self.bytes.len()));
        self.bytes
            .extend(&data[data.len().saturating_sub(LOG_LIMIT)..]);
    }
    fn text(&mut self) -> String {
        let s = String::from_utf8_lossy(self.bytes.make_contiguous());
        if self.truncated || s.len() > LOG_LIMIT {
            let start = s.ceil_char_boundary(s.len().saturating_sub(LOG_LIMIT - TRUNCATED.len()));
            format!("{TRUNCATED}{}", &s[start..])
        } else {
            s.into_owned()
        }
    }
}

fn output_extension(path: &Path, extension: &str) -> PathBuf {
    const VIDEO: &[&str] = &[
        "mp4", "mkv", "mov", "webm", "avi", "m4v", "ts", "m2ts", "flv", "wmv", "mxf", "gif",
    ];
    if path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| VIDEO.iter().any(|v| ext.eq_ignore_ascii_case(v)))
    {
        path.with_extension(extension)
    } else {
        path.with_added_extension(extension)
    }
}

/// Runs a filesystem call that may not return for a long time, such as one
/// waiting on a macOS folder prompt. After cancellation the call carries on by
/// itself and Tokio drops its result, which removes any staging directory in it.
async fn blocking_unless_cancelled<T: Send + 'static>(
    token: &CancellationToken,
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let task = tokio::task::spawn_blocking(work);
    tokio::select! {
        biased;
        _ = token.cancelled() => Err(CutdownError::cancelled()),
        done = task => done.map_err(|e| {
            CutdownError::new(format!("Could not prepare the output folder. {e}"))
        })?,
    }
}

struct Run<'a, F> {
    rejected: &'a mut (dyn FnMut(&str) + Send),
    paths: &'a FfmpegPaths,
    token: &'a CancellationToken,
    callback: F,
    start: Instant,
    log: Log,
    attempt: u8,
    /// The smallest GIF so far that was still over its limit.
    smallest: Option<u64>,
}
/// Supply an absolute or relative desired output filename. The plan selects its
/// extension. A concurrent writer winning the same name triggers re-numbering.
pub async fn run_export(
    paths: &FfmpegPaths,
    plan: &ExportPlan,
    destination: &Path,
    caps: &HardwareCapabilities,
    token: &CancellationToken,
    progress: impl FnMut(ExportProgress),
) -> Result<ExportResult> {
    run_export_with_rejection(paths, plan, destination, caps, token, progress, |_| {}).await
}

/// Report driver rejection even when software fallback subsequently succeeds.
pub async fn run_export_with_rejection(
    paths: &FfmpegPaths,
    plan: &ExportPlan,
    destination: &Path,
    caps: &HardwareCapabilities,
    token: &CancellationToken,
    progress: impl FnMut(ExportProgress),
    mut rejected: impl FnMut(&str) + Send,
) -> Result<ExportResult> {
    let mut run = Run {
        rejected: &mut rejected,
        paths,
        token,
        callback: progress,
        start: Instant::now(),
        log: Log::default(),
        attempt: 1,
        smallest: None,
    };
    let original = plan;
    let mut plan = plan.clone();
    let outcome = run.execute(&mut plan, destination, caps).await;
    let command = run.log.commands.join("\n");
    let stderr = run.log.stderr.text();
    match outcome {
        Err(e) => Err(e.with_log(command, stderr)),
        Ok((output_path, size_bytes)) => Ok(ExportResult {
            output_path,
            size_bytes,
            adjustment_note: plan.gif_adjustment(original),
            encoder: plan.estimate.encoder,
            attempts: run.attempt,
            elapsed_seconds: run.start.elapsed().as_secs_f64(),
            ffmpeg_command: command,
            ffmpeg_stderr: stderr,
        }),
    }
}
impl<F: FnMut(ExportProgress)> Run<'_, F> {
    fn check(&self) -> Result<()> {
        if self.token.is_cancelled() {
            Err(CutdownError::cancelled())
        } else {
            Ok(())
        }
    }
    async fn execute(
        &mut self,
        plan: &mut ExportPlan,
        destination: &Path,
        caps: &HardwareCapabilities,
    ) -> Result<(PathBuf, u64)> {
        self.check()?;
        let desired = output_extension(
            &std::path::absolute(destination)?,
            plan.container.extension(),
        );
        let reserved = HashSet::from([std::path::absolute(plan.input())?]);
        for attempt in 1..=plan.max_attempts() {
            self.attempt = attempt;
            self.check()?;
            // Fails before the encode if the folder can't take the result.
            let (mut output, dir, part) = {
                let (desired, reserved) = (desired.clone(), reserved.clone());
                blocking_unless_cancelled(self.token, move || stage_output(&desired, &reserved))
                    .await?
            };
            let size = match self.attempt(plan, &part, caps).await {
                Ok(Some(size)) => size,
                Ok(None) => continue,
                Err(error) => {
                    if plan.is_hardware() && error.kind == ErrorKind::HardwareRejected {
                        (self.rejected)(&plan.estimate.encoder);
                    }
                    if plan.is_hardware()
                        && attempt < 3
                        && caps.supports(plan.codec().software_encoder())
                        && !matches!(error.kind, ErrorKind::DiskFull | ErrorKind::Cancelled)
                    {
                        plan.use_software(caps)?;
                        continue;
                    }
                    return Err(error);
                }
            };
            loop {
                self.check()?;
                match publish_atomic_no_overwrite(&part, &output) {
                    Ok(()) => break,
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                        output = available_path(&desired, &reserved)?
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            drop(dir);
            (self.callback)(ExportProgress {
                percent: 100.0,
                elapsed_seconds: self.start.elapsed().as_secs_f64(),
                eta_seconds: Some(0.0),
                speed: None,
                pass: plan.passes,
                passes: plan.passes,
                attempt,
            });
            return Ok((output, size));
        }
        Err(CutdownError::infeasible())
    }
    // None means the output is too large and the next attempt has been replanned.
    async fn attempt(
        &mut self,
        plan: &mut ExportPlan,
        part: &Path,
        caps: &HardwareCapabilities,
    ) -> Result<Option<u64>> {
        for pass in 1..=plan.passes {
            self.check()?;
            self.encode(plan, part, pass).await?;
        }
        self.check()?;
        let size = fs::metadata(part)?.len();
        if plan.codec() == VideoCodec::Gif {
            return self.check_gif(plan, part, size).await;
        }
        if let Some(t) = plan.estimate.target_bytes
            && size >= t
        {
            if self.attempt == 3 {
                return Err(CutdownError::infeasible());
            }
            let video = self.video_bytes(part).await?;
            if video == 0 || video > size || size - video >= t - 1 {
                return Err(CutdownError::infeasible());
            }
            let gross = u128::from(size) * 10 > u128::from(t) * 11;
            if (gross || self.attempt >= 2)
                && (plan.is_hardware() || plan.estimate.encoder == "libx264" && plan.passes == 1)
                && caps.supports(plan.codec().software_encoder())
            {
                plan.use_software(caps)?;
            } else {
                plan.backoff(size, video)?;
            }
            return Ok(None);
        }
        if plan.outgrew_source(size) && self.attempt < 3 {
            if caps.supports(plan.codec().software_encoder()) {
                plan.use_software(caps)?;
            } else {
                plan.backoff(size, self.video_bytes(part).await?)?;
            }
            return Ok(None);
        }
        self.validate(plan, part).await?;
        Ok(Some(size))
    }

    async fn check_gif(
        &mut self,
        plan: &mut ExportPlan,
        part: &Path,
        size: u64,
    ) -> Result<Option<u64>> {
        if let Some(target) = plan.estimate.target_bytes
            && size > target
        {
            let smallest = self.smallest.map_or(size, |other| other.min(size));
            self.smallest = Some(smallest);
            let left = plan.max_attempts() - self.attempt;
            if left == 0 || !plan.shrink_gif(size, left == 1) {
                return Err(CutdownError::gif_too_large(smallest, target));
            }
            return Ok(None);
        }
        self.validate(plan, part).await?;
        Ok(Some(size))
    }

    async fn encode(&mut self, plan: &ExportPlan, part: &Path, pass: u8) -> Result<()> {
        let args = plan.ffmpeg_args(part, pass)?;
        let command = command_log(&self.paths.ffmpeg, &args);
        self.log.commands.push(command.clone());
        let mut child = ffmpeg::new_tokio_command(&self.paths.ffmpeg)
            .args(args)
            .current_dir(part.parent().unwrap())
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut reader = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut stderr = child.stderr.take().unwrap();
        let mut tail = StderrTail::default();
        let drain = async {
            let mut buf = [0; 8192];
            loop {
                let n = stderr.read(&mut buf).await?;
                if n == 0 {
                    return Ok::<_, io::Error>(());
                }
                self.log.stderr.append(&buf[..n]);
                tail.append(&buf[..n]);
            }
        };
        let token = self.token;
        let watch = async {
            let mut progress = ProgressParser::new();
            let mut eof = false;
            loop {
                tokio::select! {
                    biased;
                    _=token.cancelled()=>{child.kill().await?;return Err(CutdownError::cancelled());}
                    line=reader.next_line(),if !eof=>{
                        let Some(line)=line? else{eof=true;continue;};
                        if let Some(event) = progress.parse(&line, plan, pass, self.attempt, self.start) {
                            (self.callback)(event);
                        }
                    }
                    status=child.wait(),if eof=>return Ok(status?),
                }
            }
        };
        let (status, read) = tokio::join!(watch, drain);
        read?;
        if !status?.success() {
            return Err(CutdownError::from_ffmpeg(
                command,
                tail.text(),
                plan.is_hardware(),
            ));
        }
        Ok(())
    }

    async fn probe(&mut self, part: &Path, options: &[&str]) -> Result<Vec<u8>> {
        let mut args: Vec<OsString> = ["-v", "error"]
            .iter()
            .chain(options)
            .map(OsString::from)
            .collect();
        args.push(part.into());
        let command = command_log(&self.paths.ffprobe, &args);
        self.log.commands.push(command.clone());
        let mut cmd = ffmpeg::new_tokio_command(&self.paths.ffprobe);
        cmd.args(args).kill_on_drop(true).stdin(Stdio::null());
        let result = tokio::select! {
            _=self.token.cancelled()=>return Err(CutdownError::cancelled()),
            output=cmd.output()=>output?,
        };
        let text = String::from_utf8_lossy(&result.stderr);
        self.log.stderr.append(&result.stderr);
        if !result.status.success() || has_unexpected_probe_stderr(&text) {
            return Err(CutdownError::from_ffmpeg(command, text.into_owned(), false));
        }
        Ok(result.stdout)
    }
    async fn video_bytes(&mut self, part: &Path) -> Result<u64> {
        let bytes = self
            .probe(
                part,
                &[
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "packet=size",
                    "-of",
                    "default=nw=1:nk=1",
                ],
            )
            .await?;
        String::from_utf8_lossy(&bytes)
            .lines()
            .try_fold(0_u64, |sum, line| {
                line.trim()
                    .parse::<u64>()
                    .ok()
                    .and_then(|n| sum.checked_add(n))
                    .ok_or_else(CutdownError::infeasible)
            })
    }
    async fn validate(&mut self, plan: &ExportPlan, part: &Path) -> Result<()> {
        let bytes = self
            .probe(
                part,
                &[
                    "-show_streams",
                    "-show_format",
                    "-count_packets",
                    "-of",
                    "json",
                ],
            )
            .await?;
        let info = parse_probe_json(part, &bytes)?;
        let raw: serde_json::Value = serde_json::from_slice(&bytes)?;
        let packets = raw["streams"]
            .as_array()
            .and_then(|streams| {
                streams
                    .iter()
                    .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1)
            })
            .and_then(|s| s["nb_read_packets"].as_str())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or_default();
        let e = &plan.estimate;
        let fps = e.fps.as_f64();
        // GIF frames last a whole number of centiseconds.
        let rounding = if plan.codec() == VideoCodec::Gif {
            0.01
        } else {
            0.000001
        };
        let valid_time =
            |seconds: f64| (seconds - e.duration_seconds).abs() <= 1.0 / fps + rounding;
        let v = &info.video;
        if v.codec != plan.codec().name()
            || v.display_width != e.dimensions.width
            || v.display_height != e.dimensions.height
            || info.audio_tracks.len() != e.audio_bps.len()
            || packets == 0
            || !valid_time(packets as f64 / fps)
            || !valid_time(info.duration_seconds)
            || !v.duration_seconds.is_none_or(valid_time)
        {
            return Err(CutdownError::new(format!(
                "The encoded streams or duration do not match the requested clip ({packets} video packets, {:.6} seconds). No file was published.",
                info.duration_seconds
            )));
        }
        Ok(())
    }
}

struct ProgressParser {
    time: f64,
    speed: Option<f64>,
    began: Instant,
    /// When the last frame time from a palette pass was reported.
    reported: Instant,
}

impl ProgressParser {
    fn new() -> Self {
        let began = Instant::now();
        Self {
            time: 0.0,
            speed: None,
            began,
            reported: began,
        }
    }

    fn parse(
        &mut self,
        line: &str,
        plan: &ExportPlan,
        pass: u8,
        attempt: u8,
        start: Instant,
    ) -> Option<ExportProgress> {
        if plan.codec() == VideoCodec::Gif && pass < plan.passes {
            // Only the frame times count here. See `gif_args`.
            self.time = line.split_once("pts_time:")?.1.trim().parse().ok()?;
            if self.reported.elapsed() < Duration::from_millis(250) {
                return None;
            }
            self.reported = Instant::now();
            self.speed = Some(self.time / self.began.elapsed().as_secs_f64()).filter(|n| *n > 0.0);
            return Some(self.event(plan, pass, attempt, start));
        }
        let (key, value) = line.split_once('=')?;
        match key {
            "out_time_us" => self.time = value.parse::<u64>().unwrap_or_default() as f64 / 1e6,
            "speed" => {
                self.speed = value
                    .trim()
                    .trim_end_matches('x')
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite() && *n > 0.0)
            }
            "progress" => return Some(self.event(plan, pass, attempt, start)),
            _ => {}
        }
        None
    }

    fn event(&self, plan: &ExportPlan, pass: u8, attempt: u8, start: Instant) -> ExportProgress {
        let duration = plan.estimate.duration_seconds;
        let fraction = (self.time / duration).clamp(0.0, 1.0);
        let mut percent = (fraction + f64::from(pass - 1)) * 100.0 / f64::from(plan.passes);
        if plan.codec() == VideoCodec::Gif && plan.estimate.target_bytes.is_some() {
            // Another attempt is normal here. Leave room for it, so that the bar never
            // moves back: each one gets 70% of what the ones before it left.
            let left = 0.3_f64.powi(i32::from(attempt) - 1);
            percent = 100.0 * (1.0 - left) + percent * left * 0.7;
        }
        let left = duration * (1.0 - fraction + f64::from(plan.passes - pass));
        // Reserve 100% for successful, validated publication.
        ExportProgress {
            percent: percent.min(99.9),
            elapsed_seconds: start.elapsed().as_secs_f64(),
            eta_seconds: self.speed.map(|s| left / s),
            speed: self.speed,
            pass,
            passes: plan.passes,
            attempt,
        }
    }
}

/// FFmpeg 8.0.x logs a benign `[opus @ 0x...] Error parsing Opus packet header.`
/// warning during `ffprobe -count_packets` on valid WebM/Opus files (upstream
/// ticket #11433, fixed in commit `618fc15e`). Ignore only that exact line when
/// `ffprobe` itself exits 0; all other stderr output still fails validation.
fn is_benign_opus_probe_line(line: &str) -> bool {
    line.starts_with("[opus @ ") && line.ends_with("] Error parsing Opus packet header.")
}

fn has_unexpected_probe_stderr(stderr: &str) -> bool {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .any(|line| !is_benign_opus_probe_line(line))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_stderr_ignores_only_benign_ffmpeg8_opus_header_noise() {
        assert!(!has_unexpected_probe_stderr(""));
        assert!(!has_unexpected_probe_stderr(
            "[opus @ 0x564dad5bc8c0] Error parsing Opus packet header.\n"
        ));
        assert!(has_unexpected_probe_stderr(
            "[opus @ 0x564dad5bc8c0] Error parsing Opus packet header.\n[matroska @ 0x1] Invalid data found\n"
        ));
        assert!(has_unexpected_probe_stderr(
            "[h264 @ 0x1] corrupted macroblock\n"
        ));
    }
    #[test]
    fn only_replaces_video_extensions() {
        for (name, expected) in [
            ("Match 1.2 highlights", "Match 1.2 highlights.mp4"),
            ("test.MKV", "test.mp4"),
            ("test", "test.mp4"),
            ("a.b.M2TS", "a.b.mp4"),
            ("XDCAM.MXF", "XDCAM.mp4"),
        ] {
            assert_eq!(
                output_extension(Path::new(name), "mp4"),
                Path::new(expected)
            );
        }
    }

    #[test]
    fn stderr_preserves_bounded_unicode_tail_across_attempts() {
        let mut tail = StderrTail::default();
        tail.append(b"initial");
        assert_eq!(tail.text(), "initial");
        tail.append("é".repeat(LOG_LIMIT).as_bytes());
        tail.append(b"final");
        let text = tail.text();
        assert!(text.starts_with(TRUNCATED) && text.ends_with("final"));
        assert!(text.len() <= LOG_LIMIT && !text.contains("initial"));
    }

    async fn export_to(destination: &Path) -> CutdownError {
        let media = parse_probe_json(
            Path::new("/clip.mkv"),
            br#"{"format":{"duration":"10"},"streams":[
            {"codec_type":"video","width":1280,"height":720,"r_frame_rate":"30/1"}]}"#,
        )
        .unwrap();
        let mut caps = HardwareCapabilities::default();
        caps.encoders.insert("libx264".into(), Default::default());
        let plan = plan_export(&media, &ExportSettings::default(), &caps).unwrap();
        // Starting either program would fail with a different error.
        let paths = FfmpegPaths {
            ffmpeg: "/missing/ffmpeg".into(),
            ffprobe: "/missing/ffprobe".into(),
        };
        let error = run_export(
            &paths,
            &plan,
            destination,
            &caps,
            &CancellationToken::new(),
            |_| panic!("the encode started"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.ffmpeg_command.as_deref(), Some(""));
        error
    }

    #[tokio::test]
    async fn non_directory_destination_fails_before_ffmpeg() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("not-a-folder");
        fs::write(&file, b"keep").unwrap();
        for folder in [file.clone(), dir.path().join("missing")] {
            let error = export_to(&folder.join("out.mp4")).await;
            assert!(error.summary.contains("doesn't exist"), "{error}");
        }
        assert_eq!(fs::read(file).unwrap(), b"keep");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_only_destination_fails_before_ffmpeg() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let set_mode =
            |mode| fs::set_permissions(dir.path(), fs::Permissions::from_mode(mode)).unwrap();
        set_mode(0o555);
        // Root ignores the mode, which leaves nothing to test.
        if fs::write(dir.path().join("root"), b"").is_err() {
            let error = export_to(&dir.path().join("out.mp4")).await;
            assert!(error.summary.contains("isn't allowed to save"), "{error}");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        }
        set_mode(0o755);
    }

    #[tokio::test]
    async fn cancelling_a_blocked_preflight_returns_at_once_and_cleans_up_later() {
        let dir = tempfile::tempdir().unwrap();
        let desired = dir.path().join("out.mp4");
        let token = CancellationToken::new();
        let (entered, blocked) = tokio::sync::oneshot::channel();
        let (release, prompt) = std::sync::mpsc::channel();
        let (staged, created) = tokio::sync::oneshot::channel();
        let preflight = blocking_unless_cancelled(&token, move || {
            entered.send(()).unwrap();
            prompt.recv().unwrap();
            let result = stage_output(&desired, &HashSet::new());
            staged.send(result.is_ok()).unwrap();
            result
        });
        let cancel = async {
            blocked.await.unwrap();
            token.cancel();
        };
        let (result, ()) = tokio::join!(preflight, cancel);
        assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);

        // The user answers the prompt after cancelling.
        release.send(()).unwrap();
        assert!(created.await.unwrap());
        let deadline = Instant::now() + Duration::from_secs(5);
        while fs::read_dir(dir.path()).unwrap().count() != 0 {
            assert!(Instant::now() < deadline, "staging directory left behind");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}
