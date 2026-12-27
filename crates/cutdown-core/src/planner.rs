//! Pure planning. Times are rounded to FFmpeg's microsecond time base once.
//! Rate decisions use integer ratios until the final division.
mod command;
use crate::{probe::HdrFormat, *};
pub(crate) use command::quality_args;
use std::{collections::HashSet, path::PathBuf};

#[derive(Debug, Clone)]
struct AudioOutput {
    indices: Vec<usize>,
    channels: u32,
    rate: u32,
    bps: u64,
}

#[derive(Debug, Clone)]
pub struct ExportPlan {
    pub estimate: ExportEstimate,
    pub container: ContainerFormat,
    pub crop: Option<CropRect>,
    pub passes: u8,
    pub preserve_hdr: bool,
    pub constant_bit_rate: bool,
    input: PathBuf,
    video_index: usize,
    needs_scale: bool,
    sdr_filter: Option<String>,
    full_range: bool,
    start_us: u64,
    duration_us: u64,
    codec: VideoCodec,
    rate_control: RateControl,
    profile: ProResProfile,
    hdr: Option<HdrFormat>,
    tone_map: ToneMapStrategy,
    device: Option<PathBuf>,
    audio: Vec<AudioOutput>,
    floor: u64,
    remaining: u64,
    /// Fit to size: more video bitrate than this no longer improves on the source.
    ceiling: Option<u64>,
    /// Quality: video bitrate that keeps the export from outgrowing the source.
    quality_cap: Option<u64>,
}
impl ExportPlan {
    pub fn is_hardware(&self) -> bool {
        self.estimate.encoder != self.codec.software_encoder()
    }
    pub fn input(&self) -> &std::path::Path {
        &self.input
    }
    pub fn codec(&self) -> VideoCodec {
        self.codec
    }
    pub(crate) fn backoff(&mut self, total: u64, video: u64) -> Result<()> {
        let t = self
            .estimate
            .target_bytes
            .ok_or_else(CutdownError::infeasible)?;
        let b = self
            .estimate
            .video_bps
            .ok_or_else(CutdownError::infeasible)?;
        let fixed = total
            .checked_sub(video)
            .ok_or_else(CutdownError::infeasible)?;
        if video == 0 || t == 0 || b == 0 || fixed >= t - 1 {
            return Err(CutdownError::infeasible());
        }
        let adjusted = (u128::from(b) * 98)
            .checked_mul(u128::from(t - 1 - fixed))
            .ok_or_else(CutdownError::infeasible)?
            / (100 * u128::from(video));
        let next = adjusted.min(u128::from(b - 1)) as u64;
        if next < self.floor {
            return Err(CutdownError::infeasible());
        }
        self.estimate.video_bps = Some(next);
        Ok(())
    }
    pub(crate) fn use_software(&mut self, caps: &HardwareCapabilities) -> Result<()> {
        let cpu = self.codec.software_encoder();
        if !caps.supports(cpu) {
            return Err(CutdownError::new(
                "This FFmpeg build lacks the required software encoder.",
            ));
        }
        self.estimate.encoder = cpu.into();
        self.device = None;
        self.constant_bit_rate = false;
        if self.estimate.target_bytes.is_some() {
            self.passes = match self.codec {
                VideoCodec::H264 | VideoCodec::Hevc | VideoCodec::Vp9 => 2,
                VideoCodec::Av1 | VideoCodec::ProRes => 1,
            };
            let b = self.fit_bitrate();
            if b < self.floor {
                return Err(CutdownError::infeasible());
            }
            self.estimate.video_bps = Some(b);
        }
        Ok(())
    }
    fn tight(&self) -> bool {
        let fps = self.estimate.fps;
        let d = self.estimate.dimensions;
        u128::from(self.remaining) * 8 * 1_000_000 * 50 * u128::from(fps.den)
            < u128::from(self.duration_us)
                * u128::from(d.width)
                * u128::from(d.height)
                * u128::from(fps.num)
    }
    fn retained_per_mille(&self) -> u128 {
        match self.estimate.encoder.as_str() {
            "hevc_videotoolbox" => 975,
            "libx264" | "libx265" if self.passes == 2 => 990,
            "libsvtav1" if self.tight() && self.duration_us >= 45_000_000 => 940,
            "libsvtav1" => 870,
            // Short clips ran up to 9% over their target.
            "libvpx-vp9" => 920,
            _ => 980,
        }
    }
    /// The size limit is a maximum, not a goal: stop where bitrate stops helping.
    fn fit_bitrate(&self) -> u64 {
        let budget = self.budget_bitrate();
        self.ceiling.map_or(budget, |ceiling| budget.min(ceiling))
    }
    fn budget_bitrate(&self) -> u64 {
        let rate = u128::from(self.remaining) * 8000 * self.retained_per_mille()
            / u128::from(self.duration_us);
        rate.min(u64::MAX.into()) as u64
    }
}

fn geometry(media: &MediaInfo, s: &ExportSettings) -> Result<(Option<CropRect>, Dimensions)> {
    let w = media.video.crop_width & !1;
    let h = media.video.crop_height & !1;
    if w < 2 || h < 2 {
        return Err(CutdownError::new("The source video is too small to crop."));
    }
    let crop = s.crop.map(|r| {
        let x = (r.x & !1).min(w - 2);
        let y = (r.y & !1).min(h - 2);
        CropRect {
            x,
            y,
            width: (r.width & !1).clamp(2, w - x),
            height: (r.height & !1).clamp(2, h - y),
        }
    });
    let (cw, ch) = crop.map_or((w, h), |r| (r.width, r.height));
    let video = &media.video;
    let width = f64::from(cw) * f64::from(video.display_width) / f64::from(video.crop_width);
    let height = f64::from(ch) * f64::from(video.display_height) / f64::from(video.crop_height);
    let (scale, bounds) = match s.resolution {
        Resolution::MatchSource => (
            1.0,
            Dimensions {
                width: 65536,
                height: 65536,
            },
        ),
        Resolution::Custom(bounds) => {
            if !(2..=65536).contains(&bounds.width) || !(2..=65536).contains(&bounds.height) {
                return Err(CutdownError::new("Choose a valid output resolution."));
            }
            (
                (f64::from(bounds.width) / width).min(f64::from(bounds.height) / height),
                bounds,
            )
        }
    };
    if width <= 0.0
        || height <= 0.0
        || width * scale > 65536.000001
        || height * scale > 65536.000001
    {
        return Err(CutdownError::new("Choose a valid output resolution."));
    }
    let even =
        |value: f64, bound: u32| ((value * scale / 2.0).round() as u32 * 2).clamp(2, bound & !1);
    let dim = Dimensions {
        width: even(width, bounds.width),
        height: even(height, bounds.height),
    };
    Ok((crop, dim))
}
fn audio_outputs(
    m: &MediaInfo,
    selection: &AudioSelection,
    duration_us: u64,
    target: Option<u64>,
    opus: bool,
) -> Result<Vec<AudioOutput>> {
    let AudioSelection::Tracks {
        audio_indices,
        track_mode,
        mix_down,
        sample_rate,
        channels,
        bitrate_kbps,
    } = selection
    else {
        return Ok(vec![]);
    };
    let audio_indices = match track_mode {
        AudioTrackMode::First => {
            if m.audio_tracks.is_empty() {
                vec![]
            } else {
                vec![0]
            }
        }
        AudioTrackMode::All => (0..m.audio_tracks.len()).collect(),
        AudioTrackMode::Explicit => audio_indices.clone(),
    };
    if audio_indices.is_empty() {
        return Ok(vec![]);
    }
    let mut seen = HashSet::new();
    if audio_indices
        .iter()
        .any(|&i| i >= m.audio_tracks.len() || !seen.insert(i))
    {
        return Err(CutdownError::new(
            "Choose each available audio track at most once.",
        ));
    }
    let mix = *mix_down && audio_indices.len() > 1;
    let groups = if mix {
        vec![audio_indices]
    } else {
        audio_indices.iter().map(|&i| vec![i]).collect()
    };
    let mut outputs = Vec::new();
    for indices in groups {
        let first = &m.audio_tracks[indices[0]];
        let rate = sample_rate.resolve(first.sample_rate);
        let channels = if mix {
            2
        } else {
            channels.resolve(first.channels)
        };
        if rate == 0 || channels == 0 || *bitrate_kbps == Some(0) {
            return Err(CutdownError::new(
                "Choose a positive audio rate, channel count and bitrate.",
            ));
        }
        let (rate, channels) = if opus {
            opus_format(rate, channels)
        } else {
            aac_format(rate, channels)
        };
        let usual = if opus {
            opus_bitrate(channels)
        } else {
            128_000
        };
        let mut bps = bitrate_kbps.map_or(usual, |kbps| u64::from(kbps) * 1000);
        if target.is_some() {
            bps = bps.min(usual);
            if let Some(known) = indices
                .iter()
                .filter_map(|&i| m.audio_tracks[i].bitrate)
                .max()
            {
                bps = bps.min(known);
            }
        }
        if opus {
            // libopus refuses rates outside these limits.
            bps = bps.clamp(6000, 256_000 * u64::from(channels));
        }
        outputs.push(AudioOutput {
            indices,
            rate,
            channels,
            bps,
        });
    }
    if let Some(t) = target {
        // Steps down to 3/4 and 1/2 of 128 kbps AAC, or 2/3 and 1/2 of 96 kbps stereo Opus.
        for step in 0..2 {
            if audio_bytes(&outputs, duration_us) * 4 <= u128::from(t) {
                break;
            }
            for a in &mut outputs {
                let ceiling = match (opus, step) {
                    (true, 0) => opus_bitrate(a.channels) * 2 / 3,
                    (true, _) => opus_bitrate(a.channels) / 2,
                    (false, 0) => 96000,
                    (false, _) => 64000,
                };
                a.bps = a.bps.min(ceiling);
            }
        }
    }
    Ok(outputs)
}
fn aac_format(rate: u32, channels: u32) -> (u32, u32) {
    let rate = [
        8000_u32, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000,
    ]
    .into_iter()
    .min_by_key(|r| r.abs_diff(rate))
    .unwrap();
    (rate, if channels > 6 { 2 } else { channels })
}
/// Opus has few sample rates. Rounding up keeps every frequency the source has.
fn opus_format(rate: u32, channels: u32) -> (u32, u32) {
    let rate = [8000_u32, 12000, 16000, 24000]
        .into_iter()
        .find(|&r| r >= rate)
        .unwrap_or(48000);
    // libopus rejects FFmpeg's default layouts for three and four channels.
    let channels = match channels {
        1 | 5 | 6 => channels,
        _ => 2,
    };
    (rate, channels)
}
/// Opus needs less than AAC's 128 kbps for the same quality.
fn opus_bitrate(channels: u32) -> u64 {
    match channels {
        1 => 64_000,
        2 => 96_000,
        n => 40_000 * u64::from(n),
    }
}
fn audio_bytes(audio: &[AudioOutput], us: u64) -> u128 {
    let sum: u128 = audio.iter().map(|a| u128::from(a.bps)).sum();
    (sum * u128::from(us)).div_ceil(8_000_000)
}

// 60 fps / one track MP4 is calibrated. Additional AAC sample tables and
// Matroska block headers are conservative estimates, not measured constants.
// WebM is measured at 24 to 240 fps with up to three Opus tracks, and includes
// the 1% that constrained Opus runs over its bitrate.
fn overhead_rate(fps: Rational, tracks: usize, container: ContainerFormat) -> u64 {
    let frames = u64::from(fps.num).div_ceil(u64::from(fps.den));
    let extra_frames = frames.saturating_sub(60);
    let extra_tracks = tracks.saturating_sub(1) as u64;
    if container == ContainerFormat::Webm {
        return 1100 + 7 * extra_frames + 500 * extra_tracks;
    }
    1600 + 20 * extra_frames
        + 600 * extra_tracks
        + if container == ContainerFormat::Mkv {
            800
        } else {
            0
        }
}
fn choose_encoder(
    s: &ExportSettings,
    caps: &HardwareCapabilities,
    hdr: bool,
    mode: RateControl,
) -> Result<String> {
    if s.hardware_acceleration
        && !matches!(
            mode,
            RateControl::FitToSize {
                max_quality: true,
                ..
            }
        )
    {
        for family in ["videotoolbox", "nvenc", "amf", "qsv", "vaapi"] {
            let name = format!("{}_{family}", s.codec.name());
            if let Some(info) = caps.encoders.get(&name)
                && (!hdr || s.codec == VideoCodec::ProRes || info.main10)
                && (s.codec == VideoCodec::ProRes
                    || !matches!(mode, RateControl::Quality(_))
                    || info.quality)
            {
                return Ok(name);
            }
        }
    }
    let cpu = s.codec.software_encoder();
    if caps.supports(cpu) {
        Ok(cpu.into())
    } else {
        Err(CutdownError::new(format!(
            "No working {} encoder is available. Try another codec or FFmpeg build.",
            s.codec.name()
        )))
    }
}

/// Estimates include blocked plans so the inspector can show actionable fixes.
pub fn estimate_export(
    media: &MediaInfo,
    s: &ExportSettings,
    caps: &HardwareCapabilities,
) -> Result<ExportEstimate> {
    Ok(resolve(media, s, caps)?.estimate)
}
pub fn plan_export(
    media: &MediaInfo,
    s: &ExportSettings,
    caps: &HardwareCapabilities,
) -> Result<ExportPlan> {
    let plan = resolve(media, s, caps)?;
    if plan.estimate.viability == ViabilityLevel::Red {
        return Err(CutdownError::infeasible());
    }
    Ok(plan)
}

fn resolve(m: &MediaInfo, s: &ExportSettings, caps: &HardwareCapabilities) -> Result<ExportPlan> {
    let (crop, dimensions) = geometry(m, s)?;
    let fps = s.fps.resolve(m.video.nominal_fps());
    if fps.as_f64() <= 0.0 || fps.as_f64() > 1000.0 {
        return Err(CutdownError::new("Choose a valid frame rate."));
    }
    let clip_end = m
        .video
        .duration_seconds
        .unwrap_or(m.duration_seconds)
        .min(m.duration_seconds);
    let end = s.trim_out.unwrap_or(clip_end).min(clip_end);
    if s.trim_out
        .is_some_and(|out| !out.is_finite() || out > m.duration_seconds + 0.000001)
        || !end.is_finite()
        || !s.trim_in.is_finite()
        || s.trim_in < 0.0
        || end <= s.trim_in
        || end > i64::MAX as f64 / 1e6
    {
        return Err(CutdownError::new(
            "Choose an in point before the out point within this clip.",
        ));
    }
    let start_us = (s.trim_in * 1e6).round() as u64;
    let duration_us = (end * 1e6).round() as u64 - start_us;
    if duration_us == 0 {
        return Err(CutdownError::new("Select a longer clip."));
    }
    let duration = duration_us as f64 / 1e6;
    let mut notes = Vec::new();
    let prores = s.codec == VideoCodec::ProRes;
    let container = s.codec.container(s.container);
    let mode = if prores {
        RateControl::default()
    } else {
        s.rate_control
    };
    let preserve_hdr =
        m.video.is_hdr && s.hdr_handling != HdrHandling::ToneMapSdr && s.codec != VideoCodec::H264;
    if m.video.is_hdr && !preserve_hdr {
        if caps.tone_map == ToneMapStrategy::Unavailable {
            return Err(CutdownError::new(
                "This FFmpeg cannot tone-map HDR. Preserve HDR with HEVC, AV1, VP9 or ProRes, or choose another FFmpeg build.",
            ));
        }
        if s.codec == VideoCodec::H264 {
            notes.push("H.264 is 8-bit. HDR will be tone-mapped to SDR.".into());
        }
    }
    let target = match mode {
        RateControl::FitToSize { target_mb, .. } => {
            let bytes = (target_mb * 1_000_000.0).floor();
            if !target_mb.is_finite()
                || target_mb <= 0.0
                || bytes >= u64::MAX as f64
                || bytes < 100_000.0
            {
                return Err(CutdownError::infeasible());
            }
            Some(bytes as u64)
        }
        RateControl::TargetBitrate { video_kbps: 0 } => {
            return Err(CutdownError::new("Choose a positive video bitrate."));
        }
        _ => None,
    };
    let opus = container == ContainerFormat::Webm;
    let audio = audio_outputs(m, &s.audio, duration_us, target, opus)?;
    if opus && !audio.is_empty() && !caps.supports("libopus") {
        return Err(CutdownError::new(
            "This FFmpeg build can't create Opus audio, which WebM needs. Remove the audio, or choose MP4 or MKV.",
        ));
    }
    let overhead = overhead_rate(fps, audio.len(), container);
    let overhead_bytes =
        8192 + (u128::from(overhead) * u128::from(duration_us)).div_ceil(1_000_000) as u64;
    let fixed = audio_bytes(&audio, duration_us) + u128::from(overhead_bytes);
    let remaining = u128::from(target.unwrap_or(0)).saturating_sub(1 + fixed) as u64;
    let encoder = choose_encoder(s, caps, preserve_hdr, mode)?;
    let device = caps.encoders[&encoder].device.clone();
    let pixels = dimensions.width as f64 * dimensions.height as f64 * fps.as_f64();
    let bpp = target.map(|_| remaining as f64 * 8.0 / duration / pixels);
    let estimate = ExportEstimate {
        dimensions,
        fps,
        duration_seconds: duration,
        encoder,
        video_bps: None,
        audio_bps: audio.iter().map(|a| a.bps).collect(),
        overhead_bytes,
        estimated_bytes: 0,
        estimated_bytes_min: None,
        estimated_bytes_max: None,
        target_bytes: target,
        bits_per_pixel: bpp,
        viability: ViabilityLevel::Green,
        max_recommended_seconds: None,
        suggestions: vec![],
        notes,
    };
    let needs_scale = crop.map_or((m.video.crop_width, m.video.crop_height), |r| {
        (r.width, r.height)
    }) != (dimensions.width, dimensions.height);
    let tags = [
        ("ispace", &m.video.color_space),
        ("iprimaries", &m.video.color_primaries),
        ("itrc", &m.video.color_transfer),
    ];
    let known = |tag: &Option<String>| {
        !matches!(tag.as_deref(), None | Some("" | "unknown" | "unspecified"))
    };
    let is_rgb = m.video.color_space.as_deref() == Some("gbr")
        || m.video.pixel_format.starts_with("gbr")
        || m.video.pixel_format.starts_with("rgb")
        || m.video.pixel_format.starts_with("bgr");
    let convert_sdr = tags
        .iter()
        .any(|(_, tag)| known(tag) && tag.as_deref() != Some("bt709"));
    let sdr_filter = if is_rgb {
        // FFmpeg's `colorspace` filter rejects `gbr` RGB inputs; convert via `scale` instead.
        Some(String::from("scale=out_color_matrix=bt709:out_range=tv"))
    } else {
        convert_sdr.then(|| {
            let mut filter = String::from("colorspace=all=bt709:range=tv");
            for (key, tag) in tags {
                if !known(tag) {
                    filter.push_str(&format!(":{key}=bt709"));
                }
            }
            filter
        })
    };
    let source = SourceRate::new(m);
    let mut plan = ExportPlan {
        estimate,
        needs_scale,
        sdr_filter,
        full_range: m.video.color_range.as_deref() == Some("pc"),
        container,
        crop,
        passes: 1,
        preserve_hdr,
        constant_bit_rate: false,
        input: m.path.clone(),
        video_index: m.video.stream_index,
        start_us,
        duration_us,
        codec: s.codec,
        rate_control: mode,
        profile: s.pro_res_profile,
        hdr: m.video.hdr_format,
        tone_map: caps.tone_map,
        device,
        audio,
        floor: 0,
        remaining,
        ceiling: None,
        quality_cap: None,
    };
    if let Some(t) = target {
        let two_pass = matches!(
            mode,
            RateControl::FitToSize {
                max_quality: true,
                ..
            }
        ) && s.codec == VideoCodec::H264
            || matches!(plan.estimate.encoder.as_str(), "libx265" | "libvpx-vp9");
        if two_pass {
            plan.passes = 2;
        }
        if plan.tight() {
            match plan.estimate.encoder.as_str() {
                "hevc_videotoolbox" if caps.encoders["hevc_videotoolbox"].cbr => {
                    plan.constant_bit_rate = true
                }
                "h264_videotoolbox" | "hevc_videotoolbox" | "libx264" => {
                    if caps.supports(s.codec.software_encoder()) {
                        plan.estimate.encoder = s.codec.software_encoder().into();
                        plan.passes = 2;
                    } else {
                        plan.estimate
                            .notes
                            .push("A tight budget may require a software encoder.".into());
                    }
                }
                _ => {}
            }
        }
        if matches!(
            mode,
            RateControl::FitToSize {
                max_quality: true,
                ..
            }
        ) {
            match s.codec {
                VideoCodec::Av1 => plan
                    .estimate
                    .notes
                    .push("AV1 uses single-pass SVT preset 8.".into()),
                VideoCodec::Vp9 => plan
                    .estimate
                    .notes
                    .push("VP9 always uses its best quality here.".into()),
                _ => {}
            }
        }
        // Viability depends on the budget alone, so tight limits ignore the ceiling.
        classify(&mut plan, pixels, t, overhead);
        if let Some(source) = &source {
            let ceiling = source.fit_ceiling(m, crop, dimensions, fps, s.codec);
            plan.ceiling = Some(ceiling);
            if ceiling < plan.floor {
                plan.floor = ceiling / 2;
            }
            if ceiling < plan.budget_bitrate() {
                plan.estimate.notes.push(
                    "More bitrate wouldn't visibly improve on your source, so this stays below the limit."
                        .into(),
                );
            }
        }
        plan.estimate.video_bps = Some(plan.fit_bitrate());
    } else if let RateControl::TargetBitrate { video_kbps } = mode {
        let bps = u64::from(video_kbps) * 1000;
        plan.estimate.video_bps = Some(bps);
        if s.codec == VideoCodec::Vp9 {
            // One pass missed the requested bitrate by up to 39%.
            plan.passes = 2;
        }
        let (_, sharp) = bitrate_bounds(s.codec, pixels);
        if (bps as f64) < sharp {
            plan.estimate.viability = ViabilityLevel::Amber;
            plan.estimate.notes.push(format!(
                "About {:.1} Mbps or more looks sharp at this resolution and frame rate.",
                sharp / 1e6
            ));
        }
    }
    let video_bytes =
        |rate: f64| (u128::from(rate as u64) * u128::from(duration_us)).div_ceil(8_000_000);
    let total = |rate: f64| (fixed + video_bytes(rate)).min(u128::from(u64::MAX)) as u64;
    if let (RateControl::Quality(stop), false) = (mode, prores) {
        let cap = source
            .as_ref()
            .map(|source| source.quality_cap(pixels, fixed as f64 * 8.0 / duration));
        let range = |stop| quality_range(s.codec, stop, pixels, source.as_ref(), cap);
        if let Some(cap) = cap.filter(|_| is_capped(stop)) {
            let may_outgrow = quality_bpp(s.codec, stop) * pixels * BUSY > cap;
            // VideoToolbox can't limit its quality mode. On busy clips a plain bitrate there
            // scored lower than the CPU at the same size, and it wastes space on easy ones.
            let cpu = s.codec.software_encoder();
            if may_outgrow && plan.estimate.encoder.ends_with("_videotoolbox") && caps.supports(cpu)
            {
                plan.estimate.encoder = cpu.into();
                plan.device = None;
            }
            if may_outgrow {
                // The encoder may spend its one-second buffer on top of the capped rate.
                plan.quality_cap = Some((cap * duration / (duration + 1.0)) as u64);
                if s.codec == VideoCodec::Vp9 {
                    // One pass went over the cap by up to 37%. Two never did.
                    plan.passes = 2;
                }
            }
        }
        // Actual size depends on the footage, so show a range instead of one number.
        let (min, typical, max) = range(stop);
        plan.estimate.estimated_bytes = total(typical);
        plan.estimate.estimated_bytes_min = Some(total(min));
        plan.estimate.estimated_bytes_max = Some(total(max));
        if let Some(source) = &source {
            let source_bytes = source.total_bps * duration / 8.0;
            // Upscales and higher frame rates need more data anyway.
            let grows = if is_capped(stop) {
                total(max) as f64 > source_bytes
            } else {
                typical > source.video_bps * 1.15
            };
            if pixels <= source.pixels * 1.05 && grows {
                let smaller = [QualityStop::Balanced, QualityStop::Low]
                    .into_iter()
                    .filter(|&other| (other as usize) < stop as usize)
                    .find(|&other| total(range(other).2) as f64 <= source_bytes);
                plan.estimate
                    .notes
                    .push(bloat_note(source, source_bytes, smaller));
            }
        }
    } else {
        // Bitrate modes know their rate. ProRes scales with the pixel rate.
        let rate = plan.estimate.video_bps.map_or_else(
            || pixels * [0.72, 1.63, 2.4, 3.54][s.pro_res_profile as usize],
            |rate| rate as f64,
        );
        plan.estimate.estimated_bytes = total(rate);
    }
    Ok(plan)
}

/// What the probe says about the source's own bitrate.
struct SourceRate {
    total_bps: f64,
    video_bps: f64,
    /// Displayed pixels per second at the nominal frame rate.
    pixels: f64,
}
impl SourceRate {
    /// None when the bitrate is missing, or no larger than the audio alone.
    fn new(m: &MediaInfo) -> Option<Self> {
        let total = m.bitrate?;
        let audio: u64 = m.audio_tracks.iter().filter_map(|a| a.bitrate).sum();
        let video = total.checked_sub(audio).filter(|&bps| bps > 0)?;
        let v = &m.video;
        Some(Self {
            total_bps: total as f64,
            video_bps: video as f64,
            pixels: f64::from(v.display_width)
                * f64::from(v.display_height)
                * v.nominal_fps().as_f64(),
        })
    }

    /// Video bitrate that keeps the whole file, including new audio, within the
    /// source. Only a higher resolution or frame rate raises it.
    fn quality_cap(&self, pixels: f64, other_bps: f64) -> f64 {
        // Audio can outweigh a tiny video stream. Never starve the video for it.
        let video = self
            .video_bps
            .min(self.total_bps - other_bps)
            .max(self.video_bps / 2.0);
        video * 0.97 * (pixels / self.pixels).max(1.0)
    }

    /// Measured in docs/PHASE0_ENCODER_FINDINGS.md: the rate where VMAF levels off.
    fn fit_ceiling(
        &self,
        m: &MediaInfo,
        crop: Option<CropRect>,
        output: Dimensions,
        fps: Rational,
        codec: VideoCodec,
    ) -> u64 {
        let v = &m.video;
        let area = |w: u32, h: u32| f64::from(w) * f64::from(h);
        let kept = crop.map_or(1.0, |r| {
            area(r.width, r.height) / area(v.crop_width, v.crop_height)
        });
        let output_area = area(output.width, output.height);
        let resize = output_area / (area(v.display_width, v.display_height) * kept);
        // Downscaled footage has more detail per pixel.
        let resize = if resize < 1.0 {
            resize.powf(0.75)
        } else {
            resize
        };
        // Variable frame rate clips report a nominal rate far above the real one.
        // Matching it only repeats frames, which cost almost nothing.
        let nominal = v.nominal_fps();
        let average = Some(v.avg_frame_rate.as_f64())
            .filter(|&fps| fps > 0.0)
            .unwrap_or(nominal.as_f64());
        let cadence = if fps == nominal {
            1.0
        } else {
            fps.as_f64() / average
        };
        let (mut multiple, enough_bpp) = if matches!(codec, VideoCodec::Av1 | VideoCodec::Vp9) {
            (2.0, 0.2)
        } else {
            (3.0, 0.3)
        };
        // AV1 sources hold more detail per bit.
        if v.codec == "av1" {
            multiple *= 1.5;
        }
        let matched = self.video_bps * kept * resize * cadence;
        let pixels = output_area * fps.as_f64().min(average);
        (matched * multiple)
            .min(matched.max(pixels * enough_bpp))
            // Hardware rate control is unreliable below this rate.
            .max(pixels * 0.02) as u64
    }
}

/// Low and Balanced promise not to outgrow the source. The higher stops only warn.
fn is_capped(stop: QualityStop) -> bool {
    matches!(stop, QualityStop::Low | QualityStop::Balanced)
}

/// The busiest calibration footage needed almost twice the typical rate.
const BUSY: f64 = 2.0;

fn quality_bpp(codec: VideoCodec, stop: QualityStop) -> f64 {
    let efficiency = match codec {
        VideoCodec::Hevc => 0.75,
        VideoCodec::Vp9 => 0.6,
        VideoCodec::Av1 => 0.58,
        _ => 1.0,
    };
    [0.045, 0.095, 0.145, 0.27][stop as usize] * efficiency
}

/// Rough lowest, typical and highest video bitrate for a quality export.
fn quality_range(
    codec: VideoCodec,
    stop: QualityStop,
    pixels: f64,
    source: Option<&SourceRate>,
    cap: Option<f64>,
) -> (f64, f64, f64) {
    let bpp = quality_bpp(codec, stop);
    let rate = pixels * bpp;
    let (Some(source), Some(cap)) = (source, cap) else {
        return (rate * 0.65, rate, rate * 1.45);
    };
    let (typical, max) = if is_capped(stop) {
        (rate.min(cap), (rate * BUSY).min(cap))
    } else {
        // Even near-lossless exports stay within a few times the source.
        let multiple = if stop == QualityStop::High { 2.5 } else { 4.5 };
        let growth = (pixels / source.pixels).max(1.0);
        let typical = rate.min(source.video_bps * multiple * growth);
        (typical, typical * 1.45)
    };
    // A source far below the usual rate is probably easy to compress, such as a
    // screen recording, so the export can end up much smaller too.
    let density = source.video_bps / source.pixels / bpp;
    (typical * (density * 0.18).clamp(0.06, 0.65), typical, max)
}

/// Only names a stop when its whole estimate stays below the source.
fn bloat_note(source: &SourceRate, source_bytes: f64, smaller: Option<QualityStop>) -> String {
    let stop = match smaller {
        Some(QualityStop::Balanced) => "Balanced, or ",
        Some(_) => "Low, or ",
        None => "",
    };
    // Round down so the suggested limit is never above the source.
    let megabytes = source_bytes / 1e6;
    let limit = if megabytes >= 10.0 {
        megabytes.floor()
    } else {
        (megabytes * 10.0).floor().max(1.0) / 10.0
    };
    format!(
        "This quality level may produce a larger file than your {:.1} Mbps source. Try {stop}Fit to size below {limit} MB to shrink it.",
        source.total_bps / 1e6
    )
}

/// Lowest usable and lowest sharp video bitrate for a pixel rate.
/// Product heuristics, separate from the measured 0.020 bpp routing cutoff.
fn bitrate_bounds(codec: VideoCodec, pixels: f64) -> (f64, f64) {
    let (min_bpp, sharp_bpp, minimum) = match codec {
        VideoCodec::H264 => (0.008, 0.06, 180000.0_f64),
        VideoCodec::Hevc | VideoCodec::Vp9 => (0.005, 0.04, 120000.0),
        _ => (0.004, 0.03, 96000.0),
    };
    (
        minimum.max(pixels * min_bpp),
        (pixels * sharp_bpp).max(minimum * 2.0),
    )
}

fn classify(plan: &mut ExportPlan, pixels: f64, t: u64, overhead: u64) {
    let (floor, sharp) = bitrate_bounds(plan.codec, pixels);
    plan.floor = floor.ceil() as u64;
    let rate = sharp * 1000.0 / plan.retained_per_mille() as f64
        + overhead as f64 * 8.0
        + plan.estimate.audio_bps.iter().sum::<u64>() as f64;
    let b = plan.budget_bitrate();
    let e = &mut plan.estimate;
    let max_seconds = t.saturating_sub(8193) as f64 * 8.0 / rate;
    e.max_recommended_seconds = Some(max_seconds);
    if b < plan.floor {
        e.viability = ViabilityLevel::Red;
    } else if (b as f64) < sharp {
        e.viability = ViabilityLevel::Amber;
    } else {
        return;
    }
    let d = e.dimensions;
    let short = d.width.min(d.height);
    if short > 360 {
        let limit = if short > 720 { 720 } else { 360 };
        let scale = |n: u32| ((n * limit / short) & !1).max(2);
        e.suggestions
            .push(ViabilitySuggestion::DropResolution(Dimensions {
                width: scale(d.width),
                height: scale(d.height),
            }));
    }
    if e.fps.as_f64() > 30.0 {
        // Above 30 fps doubling the denominator always fits in u32.
        let (mut a, mut b) = (e.fps.num, e.fps.den * 2);
        while b != 0 {
            (a, b) = (b, a % b);
        }
        e.suggestions.push(ViabilitySuggestion::DropFps(Rational {
            num: e.fps.num / a,
            den: e.fps.den * 2 / a,
        }));
    }
    for codec in [VideoCodec::Hevc, VideoCodec::Av1] {
        if plan.codec == VideoCodec::H264
            || matches!(plan.codec, VideoCodec::Hevc | VideoCodec::Vp9) && codec == VideoCodec::Av1
        {
            e.suggestions.push(ViabilitySuggestion::SwitchCodec(codec));
        }
    }
    if max_seconds > 0.0 {
        e.suggestions
            .push(ViabilitySuggestion::TrimUnderSeconds(max_seconds));
    }
    let limit = ((8193.0 + rate * e.duration_seconds / 8.0) / 1e6).ceil() as u64;
    e.suggestions.push(ViabilitySuggestion::RaiseLimitMb(
        limit.max(t / 1_000_000 + 1),
    ));
}

#[cfg(test)]
mod tests;
