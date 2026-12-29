use super::*;
use std::{ffi::OsString, path::Path};

pub(crate) fn quality_args(name: &str, stop: QualityStop) -> Vec<String> {
    let i = stop as usize;
    // Match source comes last. It has the High level, or CRF 18 on the CPU.
    let qp = [30, 24, 19, 13, 19][i];
    let av1 = [160, 128, 96, 64, 96][i];
    let flags = match name {
        "libx264" => format!("-crf {}", [28, 23, 18, 12, 18][i]),
        "libx265" => format!("-crf {}", [32, 27, 22, 16, 18][i]),
        "libsvtav1" => format!("-crf {}", [42, 34, 26, 16, 26][i]),
        // The caller adds the bitrate that libvpx needs next to a CRF.
        "libvpx-vp9" => format!("-crf {}", [44, 36, 29, 18, 29][i]),
        "hevc_amf" => format!("-rc:v cqp -qp_i {qp} -qp_p {qp}"),
        "av1_vaapi" => format!("-rc_mode:v CQP -global_quality:v {av1}"),
        // Calibrated on Apple M4 with high-motion 1080p60 footage to land near the
        // libx264 stops. Bitrate climbs steeply above 65.
        _ if name.ends_with("_videotoolbox") => format!("-q:v {}", [35, 48, 58, 70, 58][i]),
        _ if name.ends_with("_nvenc") => {
            let cq = if name == "av1_nvenc" {
                [40, 32, 24, 16, 24][i]
            } else {
                qp
            };
            format!("-rc:v vbr -cq:v {cq} -b:v 0")
        }
        _ if name.ends_with("_amf") => {
            let q = if name == "av1_amf" { av1 } else { qp };
            format!("-rc:v cqp -qp_i {q} -qp_p {q} -qp_b {q}")
        }
        _ if name.ends_with("_qsv") => format!("-global_quality:v {qp}"),
        _ if name.ends_with("_vaapi") => format!("-rc_mode:v CQP -qp:v {qp}"),
        _ => return vec![],
    };
    flags.split_ascii_whitespace().map(str::to_owned).collect()
}

fn seconds(us: u64) -> String {
    format!("{}.{:06}", us / 1_000_000, us % 1_000_000)
}
fn add(args: &mut Vec<OsString>, items: &[&str]) {
    args.extend(items.iter().map(OsString::from));
}

/// `atempo` can't go below 0.5 and skips samples above 2, so larger changes take
/// several stages. Empty at normal speed.
pub(super) fn atempo_chain(speed: f64) -> Vec<String> {
    let mut stages = vec![];
    let mut left = speed;
    while left > 2.0 {
        stages.push(2.0);
        left /= 2.0;
    }
    while left < 0.5 {
        stages.push(0.5);
        left /= 0.5;
    }
    let left = (left * 1e6).round() / 1e6;
    if left != 1.0 {
        stages.push(left);
    }
    stages
        .iter()
        .map(|tempo| format!("atempo={tempo}"))
        .collect()
}

impl ExportPlan {
    /// Window an already budgeted export. Replanning the shorter trim would
    /// spend the entire size target on just two seconds of video. Also returns how far
    /// into the window `time` is, both counted in the source.
    pub fn quality_window(mut self, time: f64) -> Result<(Self, u64)> {
        let start = self.start_us;
        let end = start + self.source_us;
        let at = (time * 1e6).round() as u64;
        if !time.is_finite() || time < 0. || at < start || at > end {
            return Err(CutdownError::new(
                "Move the playhead inside the export range.",
            ));
        }
        // The sampler picks the last encoded source timestamp at or before
        // this offset. At Out, include the final frame even for variable FPS.
        let at = at.min(end - 1);
        let lead = if self.follows_bitrate() {
            1_750_000
        } else {
            1_000_000
        };
        // The sample lasts the same at any speed, so it covers more or less of the source.
        let of_source = |us: u64| (us as f64 * self.speed).round() as u64;
        let length = of_source(2_000_000);
        self.start_us = at
            .saturating_sub(of_source(lead))
            .min(end.saturating_sub(length))
            .max(start);
        self.source_us = (end - self.start_us).min(length);
        self.duration_us = at_speed(self.source_us, self.speed);
        self.audio.clear();
        let offset_us = at - self.start_us;
        Ok((self, offset_us))
    }

    fn input_args(&self, a: &mut Vec<OsString>, with_audio: bool) {
        if self.rebases_time {
            // Put back the time before the first stream that this command reads, or a late
            // video track without audio would move to the start and come out too short.
            let audio = self.audio.iter().filter(|_| with_audio);
            let first = audio
                .map(|o| o.start_us)
                .fold(self.video_start_us, u64::min);
            let lost = first.saturating_sub(self.start_us);
            if lost > 0 {
                add(a, &["-itsoffset", &seconds(lost)]);
            }
        }
        add(a, &["-ss", &seconds(self.start_us), "-i"]);
        a.push(self.input.as_os_str().into());
    }

    /// Repeat the encoder's input seek and spatial/color transforms at the
    /// actual input PTS reported by stats_enc_pre, before CFR drops/duplicates.
    pub fn reference_args(&self, pts: i64, display: &str) -> Vec<OsString> {
        let filters = self.video_filters(&mut vec![], false);
        let mut args = vec![];
        self.input_args(&mut args, false);
        let stream = if self.video_index == 0 {
            "0:v:0".to_string()
        } else {
            format!("0:{}", self.video_index)
        };
        add(
            &mut args,
            &[
                "-map",
                &stream,
                "-vf",
                &format!(r"select=eq(pts\,{pts}),{filters}{display}"),
            ],
        );
        args
    }

    /// One-based pass number. The runner supplies a private absolute destination.
    pub fn ffmpeg_args(&self, part: &Path, pass: u8) -> Result<Vec<OsString>> {
        if pass == 0 || pass > self.passes {
            return Err(CutdownError::new("Invalid export pass."));
        }
        let mut a = vec![];
        add(
            &mut a,
            &[
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "warning",
                "-nostats",
                "-progress",
                "pipe:1",
                "-n",
            ],
        );
        if self.codec == VideoCodec::Gif {
            self.gif_args(&mut a, part, pass);
            return Ok(a);
        }
        if let Some(device) = &self.device {
            a.push("-vaapi_device".into());
            a.push(device.into());
        }
        self.input_args(&mut a, pass == self.passes);
        let video = if self.video_index == 0 {
            "0:v:0".to_string()
        } else {
            format!("0:{}", self.video_index)
        };
        add(
            &mut a,
            &[
                "-t",
                &seconds(self.duration_us),
                "-map",
                &video,
                "-fps_mode",
                "cfr",
                "-r",
                &self.estimate.fps.to_string(),
            ],
        );
        self.video_args(&mut a, pass);
        if pass < self.passes {
            add(&mut a, &["-an", "-f", "null", "-"]);
            return Ok(a);
        }
        self.audio_args(&mut a);
        if matches!(self.container, ContainerFormat::Mp4 | ContainerFormat::Mov) {
            add(&mut a, &["-movflags", "+faststart"]);
        }
        let mux = if self.container == ContainerFormat::Mkv {
            "matroska"
        } else {
            self.container.extension()
        };
        add(&mut a, &["-f", mux]);
        a.push(part.as_os_str().into());
        Ok(a)
    }

    /// Fixed-quality hardware modes ignore a rate limit, and SVT-AV1 drops whole
    /// scenes to very low quality to obey one. These use a bitrate instead.
    pub(super) fn quality_cap_as_bitrate(&self) -> Option<u64> {
        let share = if self.is_hardware() {
            95
        } else if self.codec == VideoCodec::Av1 {
            87
        } else {
            return None;
        };
        self.quality_cap.map(|cap| cap * share / 100)
    }
    fn is_up_to_1080p60(&self) -> bool {
        let e = &self.estimate;
        let frame = u128::from(e.dimensions.width) * u128::from(e.dimensions.height);
        frame * u128::from(e.fps.num) <= 1920 * 1080 * 60 * u128::from(e.fps.den)
    }

    fn video_args(&self, a: &mut Vec<OsString>, pass: u8) {
        let e = self.estimate.encoder.as_str();
        let vt = e.ends_with("_videotoolbox");
        let prores = self.codec == VideoCodec::ProRes;
        add(a, &["-c:v", e]);
        if vt {
            add(a, &["-allow_sw", "0"]);
        }
        if let Some(preset) = match e {
            "libx264" if self.matches_source() && self.is_up_to_1080p60() => Some("medium"),
            "libx264" => Some("veryfast"),
            "libx265" => Some("superfast"),
            "libsvtav1" => Some("8"),
            _ => None,
        } {
            add(a, &["-preset", preset]);
        }
        if e == "libvpx-vp9" {
            // At some bitrates speed 4 undershoots and looks worse than at a lower one.
            let speed = if self.estimate.video_bps.is_some() {
                "2"
            } else {
                "4"
            };
            add(
                a,
                &["-deadline", "good", "-cpu-used", speed, "-row-mt", "1"],
            );
        }
        if self.codec == VideoCodec::Hevc && self.container != ContainerFormat::Mkv {
            add(a, &["-tag:v", "hvc1"]);
        }
        if prores {
            add(
                a,
                &[
                    "-profile:v",
                    ["proxy", "lt", "standard", "hq"][self.profile as usize],
                ],
            );
        } else if let Some(b) = self.estimate.video_bps {
            add(a, &["-b:v", &b.to_string()]);
            if self.constant_bit_rate {
                add(a, &["-constant_bit_rate", "1"]);
            }
        } else if let Some(rate) = self.quality_cap_as_bitrate() {
            add(a, &["-b:v", &rate.to_string()]);
        } else if let RateControl::Quality(stop) = self.rate_control {
            a.extend(quality_args(e, stop).into_iter().map(OsString::from));
            if e == "libvpx-vp9" {
                // Next to a CRF this is a limit. Zero means none.
                add(a, &["-b:v", &self.quality_cap.unwrap_or(0).to_string()]);
            } else if let Some(cap) = self.quality_cap {
                let rate = cap.to_string();
                add(a, &["-maxrate:v", &rate, "-bufsize:v", &rate]);
            }
        }
        if self.passes == 2 {
            if e == "libx265" {
                add(
                    a,
                    &["-x265-params", &format!("pass={pass}:stats=job.stats")],
                );
            } else {
                add(a, &["-pass:v", &pass.to_string(), "-passlogfile:v", "job"]);
            }
        }
        self.video_filters(a, true);
    }

    /// Moves the frames to their new times and picks one for every output frame.
    /// FFmpeg's own pacing after the filters would repeat the first few frames of a
    /// faster clip, and lose the end of a slower one.
    fn speed_filter(&self) -> Option<String> {
        let mut filter = self.retime_filter()?;
        filter.push_str(&format!(",fps={}", self.estimate.fps));
        if self.speed < 1.0 {
            // Older FFmpeg versions don't extend the last frame along with the others.
            filter.push_str(&format!(
                ",tpad=stop_mode=clone:stop_duration={:.0}us",
                self.shown_frame_us()
            ));
        }
        Some(filter)
    }
    /// The time that one source frame stays on screen.
    fn shown_frame_us(&self) -> f64 {
        1e6 / self.source_fps.as_f64() / self.speed
    }
    fn retime_filter(&self) -> Option<String> {
        if self.speed == 1.0 {
            return None;
        }
        let speed = self.speed;
        // Some files count time in whole frames or milliseconds, which is too coarse here.
        let mut filter = format!("settb=1/1000000,setpts=PTS/{speed}");
        if speed > 1.0 {
            // At 2x and 4x, frames land exactly halfway between two output frames, and
            // rounded timestamps would tip them either way. That makes motion uneven.
            filter.push_str(&format!("+{:.0}", self.shown_frame_us() * 0.1));
        }
        Some(filter)
    }

    /// The first pass picks the colors, and the second one draws the frames with them.
    /// A palette in a file keeps long clips out of memory.
    fn gif_args(&self, a: &mut Vec<OsString>, part: &Path, pass: u8) {
        const PALETTE: &str = "palette.png";
        self.input_args(a, false);
        let fps = self.estimate.fps;
        let frames = (self.duration_us as f64 / 1e6 * fps.as_f64())
            .round()
            .max(1.0);
        // A trim shorter than one GIF frame still needs something to show at its end.
        let spare = (self.speed / fps.as_f64() * self.source_fps.as_f64()).ceil() + 1.0;
        let mut filters = vec![format!("tpad=stop_mode=clone:stop={spare}")];
        filters.extend(self.retime_filter());
        filters.push(format!("fps={fps}:start_time=0,trim=end_frame={frames}"));
        filters.extend(self.frame_filters());
        filters.push(
            "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,\
             scale=in_color_matrix=bt709:in_range=tv:flags=lanczos+accurate_rnd+full_chroma_int,\
             format=bgra,setparams=color_trc=iec61966-2-1"
                .into(),
        );
        let filters = filters.join(",");
        let video = self.video_index;
        let gif::Palette { colors, dither } = self.palette;
        if pass < self.passes {
            // FFmpeg reports no progress before the palette is ready, so print the time
            // of each frame instead.
            let graph = format!(
                "[0:{video}]{filters},metadata=add:key=cutdown:value=1,\
                 metadata=print:key=cutdown:file=-:direct=1,\
                 palettegen=max_colors={colors}:stats_mode=diff[palette]"
            );
            add(a, &["-filter_complex", &graph, "-map", "[palette]"]);
            add(
                a,
                &["-frames:v", "1", "-update", "1", "-f", "image2", PALETTE],
            );
            return;
        }
        let graph = format!(
            "[0:{video}]{filters}[v];[v][1:v]paletteuse=dither={dither}:diff_mode=rectangle[gif]"
        );
        add(a, &["-i", PALETTE, "-filter_complex", &graph]);
        add(
            a,
            &[
                "-map", "[gif]", "-an", "-c:v", "gif", "-loop", "0", "-f", "gif",
            ],
        );
        a.push(part.as_os_str().into());
    }

    /// Everything that changes the picture itself: crop, size and color.
    fn frame_filters(&self) -> Vec<String> {
        let mut filters = Vec::new();
        if let Some(r) = self.crop {
            filters.push(format!("crop={}:{}:{}:{}", r.width, r.height, r.x, r.y));
        }
        let d = self.estimate.dimensions;
        if self.needs_scale {
            filters.push(format!("scale={}:{}:flags=lanczos", d.width, d.height));
        }
        filters.push("setsar=1".into());
        if self.hdr.is_some() && !self.preserve_hdr {
            filters.push(self.tone_map.filter().expect("verified by planner"));
        } else if let Some(filter) = self.sdr_filter.as_ref().filter(|_| !self.preserve_hdr) {
            filters.push(filter.clone());
        } else if self.full_range {
            // HDR as well: HDR10 and HLG video is normally limited, and ProRes has no
            // way to signal anything else.
            filters.push("scale=in_range=pc:out_range=tv".into());
        }
        filters
    }

    fn video_filters(&self, a: &mut Vec<OsString>, encode: bool) -> String {
        let prores = self.codec == VideoCodec::ProRes;
        let vt = self.estimate.encoder.ends_with("_videotoolbox");
        let mut filters = Vec::new();
        if encode {
            filters.extend(self.speed_filter());
        }
        filters.extend(self.frame_filters());
        let (space, primaries, trc) = if self.preserve_hdr {
            (
                "bt2020nc",
                "bt2020",
                if self.hdr == Some(HdrFormat::Hlg) {
                    "arib-std-b67"
                } else {
                    "smpte2084"
                },
            )
        } else {
            ("bt709", "bt709", "bt709")
        };
        let pix = if prores {
            "yuv422p10le"
        } else if self.preserve_hdr {
            if self.codec == VideoCodec::Hevc {
                add(a, &["-profile:v", "main10"]);
            } else if self.codec == VideoCodec::Vp9 {
                add(a, &["-profile:v", "2"]);
            }
            if self.is_hardware() {
                "p010le"
            } else {
                "yuv420p10le"
            }
        } else {
            "yuv420p"
        };
        filters.push(format!("setparams=range=tv:colorspace={space}:color_primaries={primaries}:color_trc={trc},format={pix}"));
        if encode && self.device.is_some() {
            filters.push(
                if self.preserve_hdr {
                    "format=p010le,hwupload"
                } else {
                    "format=nv12,hwupload"
                }
                .into(),
            );
        } else {
            let output = if self.is_hardware() && !vt && !self.preserve_hdr {
                "nv12"
            } else {
                pix
            };
            add(a, &["-pix_fmt", output]);
        }
        let graph = filters.join(",");
        add(
            a,
            &[
                "-vf",
                &graph,
                "-color_range",
                "tv",
                "-colorspace",
                space,
                "-color_primaries",
                primaries,
                "-color_trc",
                trc,
            ],
        );
        graph
    }
    // Matroska and WebM include the encoder's delay in the stream end timestamp:
    // 1024 samples for AAC, and 312 at 48 kHz for Opus. Trim the tail
    // only, keeping intentional start offsets intact.
    fn audio_end(&self, rate: u32) -> String {
        let delay = match self.container {
            ContainerFormat::Mkv => 1_024_000_000_u64.div_ceil(u64::from(rate)),
            ContainerFormat::Webm => 6_500,
            ContainerFormat::Mp4 | ContainerFormat::Mov | ContainerFormat::Gif => 0,
        };
        seconds(self.duration_us.saturating_sub(delay))
    }
    /// Lines a track up with the start, then changes its speed but not its pitch, and
    /// makes it exactly as long as the video.
    fn audio_filter(&self, rate: u32) -> String {
        let mut filters = vec!["aresample=async=1:first_pts=0".to_string()];
        filters.extend(atempo_chain(self.speed));
        filters.push(format!("apad,atrim=duration={}", self.audio_end(rate)));
        filters.join(",")
    }
    fn audio_args(&self, a: &mut Vec<OsString>) {
        if self.audio.is_empty() {
            add(a, &["-an"]);
            return;
        }
        for output in &self.audio {
            if output.indices.len() == 1 {
                add(a, &["-map", &format!("0:a:{}", output.indices[0])]);
            } else {
                // amix takes the layout of its first input and ignores when each one starts,
                // so make every track stereo like the mix and fill the silence before it first.
                let mut graph = String::new();
                let mut inputs = String::new();
                for i in &output.indices {
                    graph.push_str(&format!(
                        "[0:a:{i}]aresample=async=1:first_pts=0,aformat=channel_layouts=stereo[a{i}];"
                    ));
                    inputs.push_str(&format!("[a{i}]"));
                }
                let graph = format!(
                    "{graph}{inputs}amix=inputs={}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.80:level=0:latency=1[a]",
                    output.indices.len()
                );
                // The latency-compensated limiter can flush a partial audio block past -t.
                let graph = format!("{graph};[a]{}[trimmed]", self.audio_filter(output.rate));
                add(a, &["-filter_complex", &graph, "-map", "[trimmed]"]);
            }
        }
        if self.container == ContainerFormat::Webm {
            // Plain VBR ran up to 55% over its bitrate, which would break size limits.
            add(a, &["-c:a", "libopus", "-vbr:a", "constrained"]);
        } else {
            add(a, &["-c:a", "aac"]);
        }
        for (i, o) in self.audio.iter().enumerate() {
            let suffix = if self.audio.len() == 1 {
                String::new()
            } else {
                format!(":a:{i}")
            };
            if o.indices.len() == 1 {
                add(a, &[&format!("-filter:a:{i}"), &self.audio_filter(o.rate)]);
            }
            let bitrate = if suffix.is_empty() {
                "-b:a".into()
            } else {
                format!("-b{suffix}")
            };
            add(
                a,
                &[
                    &format!("-ac{suffix}"),
                    &o.channels.to_string(),
                    &format!("-ar{suffix}"),
                    &o.rate.to_string(),
                    &bitrate,
                    &o.bps.to_string(),
                ],
            );
        }
    }
}
