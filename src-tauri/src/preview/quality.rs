use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use cutdown_core::{ExportPlan, ToneMapStrategy};

#[derive(Serialize)]
pub struct QualitySample {
    source: String,
    sample: String,
    /// The full export may distribute its bits differently.
    estimate: bool,
}

impl PreviewManager {
    pub fn begin_sample(&self, id: String) -> CancellationToken {
        let token = self.shutdown.child_token();
        if let Some((_, old)) = self.sample.lock().unwrap().replace((id, token.clone())) {
            old.cancel();
        }
        token
    }

    pub fn cancel_sample(&self, id: Option<&str>) {
        let mut slot = self.sample.lock().unwrap();
        if slot
            .as_ref()
            .is_some_and(|(active, _)| id.is_none_or(|id| id == active))
            && let Some((_, token)) = slot.take()
        {
            token.cancel();
        }
    }

    pub async fn quality_sample(
        &self,
        ffmpeg: &FsPath,
        plan: ExportPlan,
        time: f64,
        tone_map: ToneMapStrategy,
    ) -> Result<QualitySample> {
        let _task = self.live_sessions.token();
        if plan.codec() == cutdown_core::VideoCodec::Gif {
            return Err(CutdownError::new(
                "Preview quality isn't available for GIF.",
            ));
        }
        let estimate = plan.follows_bitrate();
        let (plan, offset_us) = plan.quality_window(time)?;
        let display = if plan.preserve_hdr {
            format!(
                ",{}",
                tone_map.filter().ok_or_else(|| CutdownError::new(
                    "This FFmpeg build cannot display HDR samples."
                ))?
            )
        } else {
            String::new()
        };
        // Only the two display images leave the cache. Dropping this future
        // kills the active child and releases video and pass logs together.
        let dir = TempDir::new_in(self.launch.dir.path())?;
        let command = || {
            let mut cmd = new_tokio_command(ffmpeg);
            cmd.current_dir(dir.path())
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            cmd
        };
        let output = dir.path().join("sample");
        for pass in 1..=plan.passes {
            let mut cmd = command();
            if pass == plan.passes {
                // Output options must follow the input. Insert before the mux destination.
                let mut args = plan.ffmpeg_args(&output, pass)?;
                let dest = args.pop().unwrap();
                cmd.args(args)
                    .args([
                        "-stats_enc_pre",
                        "frames",
                        "-stats_enc_pre_fmt",
                        "{ptsi} {ti}",
                    ])
                    .arg(dest);
            } else {
                cmd.args(plan.ffmpeg_args(&output, pass)?);
            }
            if !cmd.status().await?.success() {
                return Err(CutdownError::new(
                    "Sample encoding failed. Check the encoder and FFmpeg version.",
                ));
            }
        }
        let frames = tokio::fs::read_to_string(dir.path().join("frames")).await?;
        // A CFR conversion may skip or repeat input frames. Use the last
        // encoded source timestamp at the playhead, or the first at trim-in. These
        // timestamps are from before any speed change.
        let (index, pts) = frames
            .lines()
            .enumerate()
            .filter_map(|(i, line)| {
                let (pts, seconds) = line.split_once(' ')?;
                Some((i, pts.parse::<i64>().ok()?, seconds.parse::<f64>().ok()?))
            })
            .take_while(|(i, _, t)| *i == 0 || *t * 1e6 <= offset_us as f64 + 5.)
            .last()
            .map(|(i, pts, _)| (i, pts))
            .ok_or_else(|| CutdownError::new("Could not match this sample to a source frame."))?;
        let mut source = command();
        source.args(plan.reference_args(pts, &display));
        let mut sample = command();
        sample
            .arg("-i")
            .arg(output)
            .args(["-vf", &format!(r"select=eq(n\,{index}){display}")]);
        let (source, sample) = tokio::try_join!(png(source), png(sample))?;
        Ok(QualitySample {
            source,
            sample,
            estimate,
        })
    }
}

async fn png(mut command: Command) -> Result<String> {
    let output = command
        .args([
            "-frames:v",
            "1",
            "-an",
            "-c:v",
            "png",
            "-f",
            "image2pipe",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .output()
        .await?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(CutdownError::new("Could not decode the comparison frame."));
    }
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(output.stdout)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use cutdown_core::{
        CropRect, ExportSettings, FfmpegPaths, Fps, RateControl, Rational,
        capabilities::EncoderSupport, plan_export, probe_media,
    };

    #[tokio::test]
    async fn cancellation_is_scoped_and_clear_stops_the_current_sample() {
        let root = TempDir::new().unwrap();
        let manager = PreviewManager::new_in(root.path()).await.unwrap();
        let old = manager.begin_sample("old".into());
        let current = manager.begin_sample("current".into());
        assert!(old.is_cancelled());
        manager.cancel_sample(Some("old"));
        assert!(!current.is_cancelled());
        manager.clear_cache();
        assert!(current.is_cancelled());
    }

    /// Frames are matched by their time in the source, not in the sample.
    #[tokio::test]
    async fn samples_at_another_speed_compare_the_same_frame() {
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let root = TempDir::new().unwrap();
        let manager = PreviewManager::new_in(root.path()).await.unwrap();
        let input = root.path().join("input.mkv");
        // Every frame is one step brighter than the one before it.
        assert!(
            new_tokio_command(&paths.ffmpeg)
                .args(["-loglevel", "error", "-f", "lavfi", "-i"])
                .arg("color=black:s=64x64:r=30:d=6")
                .args(["-vf", "format=yuv420p,geq=lum=16+N:cb=128:cr=128"])
                .args(["-c:v", "ffv1"])
                .arg(&input)
                .status()
                .await
                .unwrap()
                .success()
        );
        let media = probe_media(&paths, &input).unwrap();
        let mut caps = HardwareCapabilities::default();
        caps.encoders.insert("libx264".into(), Default::default());
        for speed in [0.25, 0.5, 2., 8.] {
            for time in [1., 3., 5.] {
                let settings = ExportSettings {
                    speed,
                    trim_in: 1.,
                    trim_out: Some(5.),
                    rate_control: RateControl::Quality(cutdown_core::QualityStop::NearLossless),
                    ..Default::default()
                };
                let plan = plan_export(&media, &settings, &caps).unwrap();
                let images = manager
                    .quality_sample(&paths.ffmpeg, plan, time, caps.tone_map)
                    .await
                    .unwrap();
                let mut shown = vec![];
                for (name, url) in [("source", images.source), ("sample", images.sample)] {
                    let file = root.path().join(format!("{name}.png"));
                    let png = STANDARD.decode(url.split_once(',').unwrap().1).unwrap();
                    std::fs::write(&file, png).unwrap();
                    let gray = new_tokio_command(&paths.ffmpeg)
                        .args(["-loglevel", "error", "-i"])
                        .arg(&file)
                        .args(["-vf", "scale=1:1:flags=area,format=gray"])
                        .args(["-f", "rawvideo", "-"])
                        .output()
                        .await
                        .unwrap();
                    // Back from full to limited range, where a step is one frame.
                    shown.push(f64::from(gray.stdout[0]) / 255. * 219.);
                }
                let what = format!("{speed}x at {time}: {shown:?}");
                assert!((shown[0] - shown[1]).abs() < 1.5, "{what}");
                // One output frame covers up to eight source frames.
                assert!((shown[0] - time * 30.).abs() < 2. + speed, "{what}");
            }
        }
    }

    #[tokio::test]
    async fn cropped_two_pass_sample_returns_matching_dimensions_and_cleans_up() {
        let paths = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let root = TempDir::new().unwrap();
        let manager = PreviewManager::new_in(root.path()).await.unwrap();
        let input = root.path().join("input.mkv");
        assert!(
            new_tokio_command(&paths.ffmpeg)
                .args([
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc2=size=480x320:rate=30:duration=5",
                    "-c:v",
                    "ffv1"
                ])
                .arg(&input)
                .status()
                .await
                .unwrap()
                .success()
        );
        let media = probe_media(&paths, &input).unwrap();
        let mut caps = HardwareCapabilities::default();
        caps.encoders.insert(
            "libx264".into(),
            EncoderSupport {
                quality: true,
                main10: false,
                cbr: false,
                device: None,
            },
        );
        let settings = ExportSettings {
            hardware_acceleration: false,
            crop: Some(CropRect {
                x: 32,
                y: 16,
                width: 320,
                height: 240,
            }),
            fps: Fps::Custom(Rational { num: 15, den: 1 }),
            rate_control: RateControl::FitToSize {
                target_mb: 1.,
                max_quality: true,
            },
            ..Default::default()
        };
        let plan = plan_export(&media, &settings, &caps).unwrap();
        assert_eq!(plan.passes, 2);
        let images = manager
            .quality_sample(&paths.ffmpeg, plan, 3., caps.tone_map)
            .await
            .unwrap();
        assert!(images.estimate);
        for url in [images.source, images.sample] {
            let bytes = STANDARD.decode(url.split_once(',').unwrap().1).unwrap();
            assert_eq!(&bytes[16..24], &[0, 0, 1, 64, 0, 0, 0, 240]);
        }
        assert_eq!(manager.launch.dir.path().read_dir().unwrap().count(), 1);
    }
}
