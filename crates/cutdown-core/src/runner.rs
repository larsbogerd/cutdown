use crate::{
    ffmpeg::command_log,
    naming::{available_path, private_part, publish_atomic_no_overwrite},
    probe::parse_probe_json,
    *,
};
use std::{
    collections::HashSet,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Instant,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::Command,
};
pub use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Log {
    commands: Vec<String>,
    stderr: String,
}
struct Run<'a, F> {
    paths: &'a FfmpegPaths,
    token: &'a CancellationToken,
    callback: F,
    start: Instant,
    log: Log,
    attempt: u8,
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
    let mut run = Run {
        paths,
        token,
        callback: progress,
        start: Instant::now(),
        log: Log::default(),
        attempt: 1,
    };
    let mut plan = plan.clone();
    let outcome = run.execute(&mut plan, destination, caps).await;
    let command = run.log.commands.join("\n");
    let stderr = run.log.stderr;
    match outcome {
        Err(e) => Err(e.with_log(command, stderr)),
        Ok((output_path, size_bytes)) => Ok(ExportResult {
            output_path,
            size_bytes,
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
        let desired = std::path::absolute(destination)?.with_extension(plan.container.extension());
        let reserved = HashSet::from([std::path::absolute(plan.input())?]);
        for attempt in 1..=3 {
            self.attempt = attempt;
            self.check()?;
            let mut output = available_path(&desired, &reserved)?;
            let (dir, part) = private_part(&output)?;
            let mut failed = None;
            for pass in 1..=plan.passes {
                self.check()?;
                if let Err(error) = self.encode(plan, &part, pass).await {
                    failed = Some(error);
                    break;
                }
            }
            self.check()?;
            if let Some(error) = failed {
                if plan.is_hardware()
                    && attempt < 3
                    && caps.supports(plan.codec().software_encoder())
                    && error.kind == ErrorKind::HardwareRejected
                {
                    plan.use_software(caps)?;
                    continue;
                }
                return Err(error);
            }
            let size = fs::metadata(&part)?.len();
            if let Some(t) = plan.estimate.target_bytes
                && size >= t
            {
                if attempt == 3 {
                    return Err(CutdownError::infeasible());
                }
                let video = self.video_bytes(&part).await?;
                if video == 0 || video > size || size - video >= t - 1 {
                    return Err(CutdownError::infeasible());
                }
                let gross = u128::from(size) * 10 > u128::from(t) * 11;
                if (gross || attempt >= 2)
                    && (plan.is_hardware()
                        || plan.estimate.encoder == "libx264" && plan.passes == 1)
                    && caps.supports(plan.codec().software_encoder())
                {
                    plan.use_software(caps)?;
                } else {
                    plan.backoff(size, video)?;
                }
                continue;
            }
            self.validate(plan, &part).await?;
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
    async fn encode(&mut self, plan: &ExportPlan, part: &Path, pass: u8) -> Result<()> {
        let args = plan.ffmpeg_args(part, pass)?;
        let command = command_log(&self.paths.ffmpeg, &args);
        self.log.commands.push(command.clone());
        let mut child = Command::new(&self.paths.ffmpeg)
            .args(args)
            .current_dir(part.parent().unwrap())
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut reader = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut stderr = child.stderr.take().unwrap();
        let mut bytes = Vec::new();
        let drain = async { stderr.read_to_end(&mut bytes).await };
        let token = self.token;
        let watch = async {
            let mut progress = ProgressParser::default();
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
        let text = String::from_utf8_lossy(&bytes);
        self.log.stderr.push_str(&text);
        read?;
        if !status?.success() {
            return Err(CutdownError::from_ffmpeg(
                command,
                text.into_owned(),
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
        let mut cmd = Command::new(&self.paths.ffprobe);
        cmd.args(args).kill_on_drop(true).stdin(Stdio::null());
        let result = tokio::select! {
            _=self.token.cancelled()=>return Err(CutdownError::cancelled()),
            output=cmd.output()=>output?,
        };
        let text = String::from_utf8_lossy(&result.stderr);
        self.log.stderr.push_str(&text);
        if !result.status.success() || !text.trim().is_empty() {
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
        let valid_time =
            |seconds: f64| (seconds - e.duration_seconds).abs() <= 1.0 / fps + 0.000001;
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

#[derive(Default)]
struct ProgressParser {
    time: f64,
    speed: Option<f64>,
}

impl ProgressParser {
    fn parse(
        &mut self,
        line: &str,
        plan: &ExportPlan,
        pass: u8,
        attempt: u8,
        start: Instant,
    ) -> Option<ExportProgress> {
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
            "progress" => {
                let duration = plan.estimate.duration_seconds;
                let fraction = (self.time / duration).clamp(0.0, 1.0);
                let percent = (fraction + f64::from(pass - 1)) * 100.0 / f64::from(plan.passes);
                let left = duration * (1.0 - fraction + f64::from(plan.passes - pass));
                // Reserve 100% for successful, validated publication.
                return Some(ExportProgress {
                    percent: percent.min(99.9),
                    elapsed_seconds: start.elapsed().as_secs_f64(),
                    eta_seconds: self.speed.map(|s| left / s),
                    speed: self.speed,
                    pass,
                    passes: plan.passes,
                    attempt,
                });
            }
            _ => {}
        }
        None
    }
}
