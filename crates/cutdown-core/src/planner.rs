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
    convert_sdr: bool,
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
            self.passes = if matches!(self.codec, VideoCodec::H264 | VideoCodec::Hevc) {
                2
            } else {
                1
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
            _ => 980,
        }
    }
    fn fit_bitrate(&self) -> u64 {
        let rate = u128::from(self.remaining) * 8000 * self.retained_per_mille()
            / u128::from(self.duration_us);
        rate.min(u64::MAX.into()) as u64
    }
}

fn geometry(media: &MediaInfo, s: &ExportSettings) -> Result<(Option<CropRect>, Dimensions)> {
    let w = media.video.display_width & !1;
    let h = media.video.display_height & !1;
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
    let dim = s.resolution.resolve(crop.map_or(
        Dimensions {
            width: w,
            height: h,
        },
        |r| Dimensions {
            width: r.width,
            height: r.height,
        },
    ));
    let dim = Dimensions {
        width: dim.width & !1,
        height: dim.height & !1,
    };
    if !(2..=65536).contains(&dim.width) || !(2..=65536).contains(&dim.height) {
        return Err(CutdownError::new("Choose a valid output resolution."));
    }
    Ok((crop, dim))
}
fn audio_outputs(
    m: &MediaInfo,
    selection: &AudioSelection,
    duration_us: u64,
    target: Option<u64>,
) -> Result<Vec<AudioOutput>> {
    let AudioSelection::Tracks {
        audio_indices,
        mix_down,
        sample_rate,
        channels,
        bitrate_kbps,
    } = selection
    else {
        return Ok(vec![]);
    };
    if audio_indices.is_empty() || m.audio_tracks.is_empty() {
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
        vec![audio_indices.clone()]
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
        let mut bps = u64::from(bitrate_kbps.unwrap_or(128)) * 1000;
        if target.is_some() {
            bps = bps.min(128000);
            if let Some(known) = indices
                .iter()
                .filter_map(|&i| m.audio_tracks[i].bitrate)
                .min()
            {
                bps = bps.min(known);
            }
        }
        if rate == 0 || channels == 0 || bps == 0 {
            return Err(CutdownError::new(
                "Choose a positive audio rate, channel count and bitrate.",
            ));
        }
        outputs.push(AudioOutput {
            indices,
            rate,
            channels,
            bps,
        });
    }
    if let Some(t) = target {
        for ceiling in [96000, 64000] {
            if audio_bytes(&outputs, duration_us) * 4 <= u128::from(t) {
                break;
            }
            for a in &mut outputs {
                a.bps = a.bps.min(ceiling);
            }
        }
    }
    Ok(outputs)
}
fn audio_bytes(audio: &[AudioOutput], us: u64) -> u128 {
    let sum: u128 = audio.iter().map(|a| u128::from(a.bps)).sum();
    (sum * u128::from(us)).div_ceil(8_000_000)
}

// 60 fps / one track MP4 is calibrated. Additional AAC sample tables and
// Matroska block headers are conservative estimates, not measured constants.
fn overhead_rate(fps: Rational, tracks: usize, container: ContainerFormat) -> u64 {
    let frames = u64::from(fps.num).div_ceil(u64::from(fps.den));
    1600 + 20 * frames.saturating_sub(60)
        + 600 * (tracks.saturating_sub(1) as u64)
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
    let end = s.trim_out.unwrap_or_else(|| {
        m.video
            .duration_seconds
            .unwrap_or(m.duration_seconds)
            .min(m.duration_seconds)
    });
    if !end.is_finite()
        || !s.trim_in.is_finite()
        || s.trim_in < 0.0
        || end > m.duration_seconds + 0.000001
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
    let container = if prores {
        ContainerFormat::Mov
    } else {
        s.container
    };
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
                "This FFmpeg cannot tone-map HDR. Preserve HDR with HEVC, AV1 or ProRes, or choose another FFmpeg build.",
            ));
        }
        if s.codec == VideoCodec::H264 {
            notes.push("H.264 is 8-bit. HDR will be tone-mapped to SDR.".into());
        }
    }
    let target = match mode {
        RateControl::FitToSize { target_mb, .. } => Some(
            target_mb
                .checked_mul(1_000_000)
                .ok_or_else(CutdownError::infeasible)?,
        ),
        RateControl::TargetBitrate { video_kbps: 0 } => {
            return Err(CutdownError::new("Choose a positive video bitrate."));
        }
        _ => None,
    };
    let audio = audio_outputs(m, &s.audio, duration_us, target)?;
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
        target_bytes: target,
        bits_per_pixel: bpp,
        viability: ViabilityLevel::Green,
        max_recommended_seconds: None,
        suggestions: vec![],
        notes,
    };
    let needs_scale = crop.map_or((m.video.display_width, m.video.display_height), |r| {
        (r.width, r.height)
    }) != (dimensions.width, dimensions.height);
    let convert_sdr = [
        &m.video.color_space,
        &m.video.color_primaries,
        &m.video.color_transfer,
    ]
    .iter()
    .all(|v| v.is_some())
        && [
            &m.video.color_space,
            &m.video.color_primaries,
            &m.video.color_transfer,
        ]
        .iter()
        .any(|v| !matches!(v.as_deref(), Some("bt709" | "unknown")));
    let mut plan = ExportPlan {
        estimate,
        needs_scale,
        convert_sdr,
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
    };
    if let Some(t) = target {
        let two_pass = matches!(
            mode,
            RateControl::FitToSize {
                max_quality: true,
                ..
            }
        ) && s.codec == VideoCodec::H264
            || plan.estimate.encoder == "libx265";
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
        ) && s.codec == VideoCodec::Av1
        {
            plan.estimate
                .notes
                .push("AV1 uses single-pass SVT preset 8.".into());
        }
        plan.estimate.video_bps = Some(plan.fit_bitrate());
        classify(&mut plan, pixels, t, overhead);
    } else if let RateControl::TargetBitrate { video_kbps } = mode {
        plan.estimate.video_bps = Some(u64::from(video_kbps) * 1000);
    }
    // Quality has no fixed rate. Provide a rough estimate scaled by pixel throughput.
    let video_rate = plan.estimate.video_bps.unwrap_or_else(|| {
        let factor = if prores {
            [0.72, 1.63, 2.4, 3.54][s.pro_res_profile as usize]
        } else if let RateControl::Quality(q) = mode {
            [0.04, 0.08, 0.14, 0.4][q as usize]
        } else {
            0.0
        };
        (pixels * factor) as u64
    });
    plan.estimate.estimated_bytes = (fixed
        + (u128::from(video_rate) * u128::from(duration_us)).div_ceil(8_000_000))
    .min(u128::from(u64::MAX)) as u64;
    Ok(plan)
}

fn classify(plan: &mut ExportPlan, pixels: f64, t: u64, overhead: u64) {
    // Product heuristics, separate from the measured 0.020 bpp routing cutoff.
    let (min_bpp, sharp_bpp, minimum) = match plan.codec {
        VideoCodec::H264 => (0.008, 0.06, 180000.0_f64),
        VideoCodec::Hevc => (0.005, 0.04, 120000.0),
        _ => (0.004, 0.03, 96000.0),
    };
    plan.floor = minimum.max(pixels * min_bpp).ceil() as u64;
    let sharp = (pixels * sharp_bpp).max(minimum * 2.0);
    let rate = sharp * 1000.0 / plan.retained_per_mille() as f64
        + overhead as f64 * 8.0
        + plan.estimate.audio_bps.iter().sum::<u64>() as f64;
    let e = &mut plan.estimate;
    let max_seconds = t.saturating_sub(8193) as f64 * 8.0 / rate;
    e.max_recommended_seconds = Some(max_seconds);
    let b = e.video_bps.unwrap_or_default();
    if b < plan.floor {
        e.viability = ViabilityLevel::Red;
    } else if (b as f64) < sharp {
        e.viability = ViabilityLevel::Amber;
    } else {
        return;
    }
    let d = e.dimensions;
    if d.height > 360 {
        let h = if d.height > 720 { 720 } else { 360 };
        let w = ((d.width * h / d.height) & !1).max(2);
        e.suggestions
            .push(ViabilitySuggestion::DropResolution(Dimensions {
                width: w,
                height: h,
            }));
    }
    if e.fps.as_f64() > 30.0 {
        e.suggestions
            .push(ViabilitySuggestion::DropFps(Rational { num: 30, den: 1 }));
    }
    for codec in [VideoCodec::Hevc, VideoCodec::Av1] {
        if plan.codec == VideoCodec::H264
            || plan.codec == VideoCodec::Hevc && codec == VideoCodec::Av1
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
