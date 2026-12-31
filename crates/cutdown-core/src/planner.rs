//! Pure planning. Times are rounded to FFmpeg's microsecond time base once.
//! Rate decisions use integer ratios until the final division.
mod command;
mod fixes;
mod gif;
use crate::{probe::HdrFormat, *};
pub(crate) use command::quality_args;
use std::{collections::HashSet, path::PathBuf};

#[derive(Debug, Clone)]
struct AudioOutput {
    indices: Vec<usize>,
    channels: u32,
    rate: u32,
    bps: u64,
    /// When the earliest of its tracks starts.
    start_us: u64,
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
    /// How much of the source is used. The exported length is this divided by `speed`.
    source_us: u64,
    /// Length of the exported file.
    duration_us: u64,
    speed: f64,
    /// The source's own frame rate, for `speed_filter`.
    source_fps: Rational,
    video_start_us: u64,
    /// FFmpeg counts time from the first stream it reads, not from the file's start.
    rebases_time: bool,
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
    /// Match source: the size this part of the source has itself.
    source_bytes: Option<u64>,
    /// Only used for GIF.
    palette: gif::Palette,
    /// The planned size, before a GIF had to shrink to fit.
    full_size: Dimensions,
}
impl ExportPlan {
    fn matches_source(&self) -> bool {
        self.rate_control == RateControl::Quality(QualityStop::MatchSource)
    }
    /// The encoder divides a bitrate over the clip instead of holding a quality
    /// level, so a short sample can only estimate how the full export will look.
    pub fn follows_bitrate(&self) -> bool {
        self.estimate.video_bps.is_some() || self.quality_cap_as_bitrate().is_some()
    }
    pub fn is_hardware(&self) -> bool {
        self.estimate.encoder != self.codec.software_encoder()
    }
    pub fn input(&self) -> &std::path::Path {
        &self.input
    }
    pub fn codec(&self) -> VideoCodec {
        self.codec
    }
    /// Hardware overshoots its bitrate on some clips. The CPU holds its limit.
    pub(crate) fn outgrew_source(&self, size: u64) -> bool {
        self.is_hardware() && self.source_bytes.is_some_and(|source| size > source)
    }
    pub(crate) fn backoff(&mut self, total: u64, video: u64) -> Result<()> {
        let t = self
            .estimate
            .target_bytes
            .or(self.source_bytes)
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
        if self.matches_source() {
            // The CPU can hold a quality level below the same limit.
            self.estimate.video_bps = None;
        }
        if self.estimate.target_bytes.is_some() {
            self.passes = match self.codec {
                VideoCodec::H264 | VideoCodec::Hevc | VideoCodec::Vp9 => 2,
                VideoCodec::Av1 | VideoCodec::ProRes | VideoCodec::Gif => 1,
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

fn micros(seconds: f64) -> u64 {
    (seconds * 1e6).round() as u64
}
/// How long part of the source lasts at another speed.
fn at_speed(us: u64, speed: f64) -> u64 {
    (us as f64 / speed).round() as u64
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
        Resolution::MaxWidth(max) => {
            if !(2..=65536).contains(&max) {
                return Err(CutdownError::new("Choose a valid output resolution."));
            }
            (
                (f64::from(max) / width).min(1.0),
                Dimensions {
                    width: max,
                    height: 65536,
                },
            )
        }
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
    match_source: bool,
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
        let known = indices
            .iter()
            .filter_map(|&i| m.audio_tracks[i].bitrate)
            .max();
        // All tracks in a mix together. None if any of them is unknown.
        let combined: Option<u64> = indices.iter().map(|&i| m.audio_tracks[i].bitrate).sum();
        let auto = if match_source {
            // More than the source has can't add quality. On tiny clips it adds a lot of size.
            let least = combined.map_or(usual, |bps| {
                bps.clamp(lowest_bitrate(channels).min(usual), usual)
            });
            if opus {
                least
            } else {
                // AAC allows no more than six bits per sample.
                known
                    .unwrap_or(least)
                    .clamp(least, 320_000)
                    .min(6 * u64::from(rate) * u64::from(channels))
            }
        } else {
            usual
        };
        let mut bps = bitrate_kbps.map_or(auto, |kbps| u64::from(kbps) * 1000);
        if target.is_some() {
            bps = bps.min(usual);
            if let Some(known) = known {
                bps = bps.min(known);
            }
        }
        if opus {
            // libopus refuses rates outside these limits.
            bps = bps.clamp(6000, 256_000 * u64::from(channels));
        }
        let start = |&i: &usize| micros(m.audio_tracks[i].start_offset_seconds);
        outputs.push(AudioOutput {
            start_us: indices.iter().map(start).min().unwrap_or_default(),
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
/// Match source follows the source's audio bitrate down to here.
fn lowest_bitrate(channels: u32) -> u64 {
    match channels {
        1 => 48_000,
        2 => 64_000,
        n => 32_000 * u64::from(n),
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
/// What Match source needs to know about the source to pick an encoder.
#[derive(Clone, Copy)]
struct SourceMatch {
    /// The source bitrate is known, so hardware doesn't need a quality mode.
    known: bool,
    /// That bitrate is high enough for a hardware encoder to look the same.
    roomy: bool,
}
fn choose_encoder(
    s: &ExportSettings,
    caps: &HardwareCapabilities,
    hdr: bool,
    mode: RateControl,
    source: SourceMatch,
) -> Result<(String, Option<&'static str>)> {
    let cpu = s.codec.software_encoder();
    if s.codec == VideoCodec::Gif {
        return Ok((cpu.into(), None));
    }
    let prores = s.codec == VideoCodec::ProRes;
    let (hardware, needs_quality) = match mode {
        RateControl::Quality(QualityStop::MatchSource) => {
            (source.roomy || !caps.supports(cpu), !source.known)
        }
        RateControl::Quality(_) => (true, !prores),
        RateControl::FitToSize { max_quality, .. } => (!max_quality, false),
        RateControl::TargetBitrate { .. } => (true, false),
    };
    if s.hardware_acceleration && hardware {
        for family in ["videotoolbox", "nvenc", "amf", "qsv", "vaapi"] {
            let name = format!("{}_{family}", s.codec.name());
            if let Some(info) = caps.encoders.get(&name)
                && (!hdr || prores || info.main10)
                && (!needs_quality || info.quality)
            {
                return Ok((name, None));
            }
        }
    }
    if caps.supports(cpu) {
        let reason = if !s.hardware_acceleration {
            "Hardware acceleration off"
        } else if hardware {
            "No compatible hardware encoder"
        } else if matches!(mode, RateControl::FitToSize { .. }) {
            "Best quality"
        } else {
            "Match source quality"
        };
        Ok((cpu.into(), Some(reason)))
    } else {
        Err(CutdownError::new(format!(
            "No working {} encoder is available. Try another codec or FFmpeg build.",
            s.codec.name()
        )))
    }
}
/// ProRes has no other rate control than its profile, and GIF has no bitrate.
fn rate_mode(s: &ExportSettings) -> RateControl {
    match (s.codec, s.rate_control) {
        (VideoCodec::ProRes, _) | (VideoCodec::Gif, RateControl::TargetBitrate { .. }) => {
            RateControl::default()
        }
        (_, rate) => rate,
    }
}
fn preserves_hdr(m: &MediaInfo, s: &ExportSettings, caps: &HardwareCapabilities) -> bool {
    if !m.video.is_hdr
        || s.hdr_handling == HdrHandling::ToneMapSdr
        || matches!(s.codec, VideoCodec::H264 | VideoCodec::Gif)
    {
        return false;
    }
    // Some static FFmpeg builds compile libvpx-vp9 without 10-bit support; avoid tagging 8-bit frames as HDR.
    if s.codec == VideoCodec::Vp9 && caps.encoders.get("libvpx-vp9").is_some_and(|e| !e.main10) {
        return false;
    }
    true
}
/// Whether this FFmpeg can write the chosen codec and container at all.
pub(crate) fn can_encode(m: &MediaInfo, s: &ExportSettings, caps: &HardwareCapabilities) -> bool {
    let hdr = preserves_hdr(m, s, caps);
    let has_audio = match &s.audio {
        AudioSelection::Mute => false,
        AudioSelection::Tracks {
            track_mode: AudioTrackMode::Explicit,
            audio_indices,
            ..
        } => !audio_indices.is_empty(),
        AudioSelection::Tracks { .. } => !m.audio_tracks.is_empty(),
    };
    let source = SourceMatch {
        known: SourceRate::new(m, 1.0).is_some(),
        roomy: true,
    };
    (!m.video.is_hdr || hdr || caps.tone_map != ToneMapStrategy::Unavailable)
        && (s.container != ContainerFormat::Webm || !has_audio || caps.supports("libopus"))
        && choose_encoder(s, caps, hdr, rate_mode(s), source).is_ok()
}

/// Estimates include blocked plans so the inspector can show actionable fixes.
pub fn estimate_export(
    media: &MediaInfo,
    s: &ExportSettings,
    caps: &HardwareCapabilities,
) -> Result<ExportEstimate> {
    let (s, note) = match_source_format(media, s, caps);
    let mut plan = resolve(media, &s, caps)?;
    plan.estimate.notes.extend(note.map(Into::into));
    Ok(fixes::advise(plan, media, &s, caps))
}
pub fn plan_export(
    media: &MediaInfo,
    s: &ExportSettings,
    caps: &HardwareCapabilities,
) -> Result<ExportPlan> {
    let (s, _) = match_source_format(media, s, caps);
    let plan = resolve(media, &s, caps)?;
    if plan.estimate.viability == ViabilityLevel::Red {
        return Err(CutdownError::infeasible());
    }
    Ok(plan)
}

fn resolve(m: &MediaInfo, s: &ExportSettings, caps: &HardwareCapabilities) -> Result<ExportPlan> {
    let (crop, dimensions) = geometry(m, s)?;
    let gif = s.codec == VideoCodec::Gif;
    let mut fps = s.fps.resolve(m.video.nominal_fps());
    if gif && fps.as_f64() > gif::MAX_FPS {
        fps = Rational {
            num: gif::MAX_FPS as u32,
            den: 1,
        };
    }
    if fps.as_f64() <= 0.0 || fps.as_f64() > 1000.0 {
        return Err(CutdownError::new("Choose a valid frame rate."));
    }
    let clip_end = m.clip_end();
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
    let speed = s.effective_speed();
    let start_us = micros(s.trim_in);
    let source_us = micros(end) - start_us;
    let duration_us = at_speed(source_us, speed);
    if duration_us == 0 {
        return Err(CutdownError::new("Select a longer clip."));
    }
    let duration = duration_us as f64 / 1e6;
    let mut notes = Vec::new();
    let prores = s.codec == VideoCodec::ProRes;
    let container = s.codec.container(s.container);
    let mode = rate_mode(s);
    let match_source = mode == RateControl::Quality(QualityStop::MatchSource);
    let preserve_hdr = preserves_hdr(m, s, caps);
    if m.video.is_hdr && !preserve_hdr {
        if caps.tone_map == ToneMapStrategy::Unavailable {
            return Err(CutdownError::new(
                "This FFmpeg cannot tone-map HDR. Preserve HDR with HEVC, AV1, VP9 or ProRes, or choose another FFmpeg build.",
            ));
        }
        if s.codec == VideoCodec::Vp9 && s.hdr_handling != HdrHandling::ToneMapSdr {
            notes.push(
                "This FFmpeg build's VP9 encoder is 8-bit only. HDR will be tone-mapped to SDR."
                    .into(),
            );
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
    let selection = if gif { &AudioSelection::Mute } else { &s.audio };
    let audio = audio_outputs(m, selection, duration_us, target, opus, match_source)?;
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
    let area = f64::from(dimensions.width) * f64::from(dimensions.height);
    let all_pixels = area * fps.as_f64();
    let pixels = area * without_repeats(fps.as_f64(), m.video.nominal_fps().as_f64(), speed);
    let moving = moving_pixels(m, dimensions, fps, speed);
    let source = SourceRate::new(m, speed);
    let source_cap = source
        .as_ref()
        .map(|source| source.quality_cap(pixels, fixed as f64 * 8.0 / duration));
    // Repeated frames are cheap on average, but some encoders spend enough
    // on them to exceed the source budget during slow motion.
    let budget_pixels = if speed < 1.0 { all_pixels } else { pixels };
    let may_outgrow = |stop, cap| quality_bpp(s.codec, stop) * budget_pixels * BUSY > cap;
    let source_match = SourceMatch {
        known: source.is_some(),
        roomy: duration >= MATCH_HARDWARE_SECONDS
            && source_cap.is_some_and(|cap| !may_outgrow(QualityStop::Balanced, cap)),
    };
    let (encoder, cpu_reason) = choose_encoder(s, caps, preserve_hdr, mode, source_match)?;
    let device = caps.encoders.get(&encoder).and_then(|e| e.device.clone());
    let bpp = target.map(|_| remaining as f64 * 8.0 / duration / moving);
    let estimate = ExportEstimate {
        dimensions,
        fps,
        speed,
        duration_seconds: duration,
        encoder,
        cpu_reason: cpu_reason.map(str::to_owned),
        video_bps: None,
        estimated_video_bps: 0,
        max_video_bps: None,
        audio_bps: audio.iter().map(|a| a.bps).collect(),
        overhead_bytes,
        estimated_bytes: 0,
        estimated_bytes_min: None,
        estimated_bytes_max: None,
        target_bytes: target,
        bits_per_pixel: bpp,
        viability: ViabilityLevel::Green,
        fixes: vec![],
        longest_fitting_seconds: None,
        smallest_limit_mb: None,
        same_settings_limit_mb: None,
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
        source_us,
        duration_us,
        speed,
        source_fps: m.video.nominal_fps(),
        video_start_us: micros(m.video.start_offset_seconds),
        // The demuxers with FFmpeg's AVFMT_TS_DISCONT flag.
        rebases_time: ["mpegts", "mpeg", "ogg"].contains(&m.format.as_str()),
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
        source_bytes: None,
        palette: gif::Palette::new(mode),
        full_size: dimensions,
    };
    if gif {
        gif::finish(&mut plan);
        return Ok(plan);
    }
    let mut custom_floor = 0;
    if target.is_some() {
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
                        if plan.is_hardware() {
                            plan.estimate.cpu_reason = Some("Tight size limit".into());
                        }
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
        plan.ceiling = source
            .as_ref()
            .map(|source| source.fit_ceiling(m, crop, dimensions, fps, s.codec));
        classify(&mut plan, moving);
        if let Some(ceiling) = plan.ceiling
            && ceiling < plan.floor
        {
            plan.floor = ceiling / 2;
        }
        plan.estimate.video_bps = Some(plan.fit_bitrate());
    } else if let RateControl::TargetBitrate { video_kbps } = mode {
        let bps = u64::from(video_kbps) * 1000;
        plan.estimate.video_bps = Some(bps);
        if s.codec == VideoCodec::Vp9 {
            // One pass missed the requested bitrate by up to 39%.
            plan.passes = 2;
        }
        // Keep the user's request for FFmpeg. Below the usable range, budget
        // for the same floor as Fit to size, even if the encoder overshoots.
        let (floor, sharp) = bitrate_bounds(s.codec, moving);
        custom_floor = floor.ceil() as u64;
        if (bps as f64) < sharp {
            plan.estimate.viability = ViabilityLevel::Amber;
        }
    }
    let video_bytes =
        |rate: f64| (u128::from(rate as u64) * u128::from(duration_us)).div_ceil(8_000_000);
    let total = |rate: f64| (fixed + video_bytes(rate)).min(u128::from(u64::MAX)) as u64;
    if let (true, Some(source), Some(cap)) = (match_source, &source, source_cap) {
        let limit = cap.min(moving * MATCH_MAX_BPP);
        // Unlike the other stops, always hold the CPU to the limit.
        plan.quality_cap = (s.codec != VideoCodec::Av1
            || may_outgrow(QualityStop::MatchSource, cap))
        .then_some((limit * duration / (duration + 1.0)) as u64);
        if s.codec == VideoCodec::Vp9 {
            plan.passes = 2;
        }
        if plan.is_hardware() {
            let ceiling = source.fit_ceiling(m, crop, dimensions, fps, s.codec) as f64;
            plan.estimate.video_bps = Some((limit * 0.95).min(ceiling) as u64);
            plan.source_bytes = Some(total(cap / CAP_MARGIN));
        }
    }
    if let (RateControl::Quality(stop), false, None) = (mode, prores, plan.estimate.video_bps) {
        let cap = source_cap;
        let range =
            |stop| quality_range(s.codec, stop, pixels, budget_pixels, source.as_ref(), cap);
        if let Some(cap) = cap.filter(|_| matches!(stop, QualityStop::Low | QualityStop::Balanced))
        {
            let may_outgrow = may_outgrow(stop, cap);
            // VideoToolbox can't limit its quality mode. On busy clips a plain bitrate there
            // scored lower than the CPU at the same size, and it wastes space on easy ones.
            let cpu = s.codec.software_encoder();
            if may_outgrow && plan.estimate.encoder.ends_with("_videotoolbox") && caps.supports(cpu)
            {
                plan.estimate.encoder = cpu.into();
                plan.estimate.cpu_reason = Some("Keep within the source size".into());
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
        // Use the typical rate for both readouts. Keep the range and the cap
        // separate: two codecs can share a ceiling but differ in likely size.
        let (min, typical, max) = range(stop);
        plan.estimate.estimated_video_bps = typical as u64;
        plan.estimate.estimated_bytes_min = Some(total(min));
        plan.estimate.estimated_bytes_max = Some(total(max));
        plan.estimate.max_video_bps = Some(max as u64);
        if let Some(source) = &source {
            let source_bytes = source.total_bps * duration / 8.0;
            // Upscales and higher frame rates need more data anyway.
            let grows = if is_capped(stop) {
                total(max) as f64 > source_bytes
            } else {
                typical > source.video_bps * 1.15
            };
            if pixels <= source.pixels * 1.05 && grows {
                let stops = [
                    QualityStop::MatchSource,
                    QualityStop::Balanced,
                    QualityStop::Low,
                ];
                // Every stop that promises to stay smaller, below the current one.
                let below = match stops.iter().position(|&other| other == stop) {
                    Some(current) => &stops[current + 1..],
                    None => &stops,
                };
                let smaller = below
                    .iter()
                    .copied()
                    .find(|&other| total(range(other).2) as f64 <= source_bytes);
                plan.estimate
                    .notes
                    .push(bloat_note(m, source_bytes, smaller));
            }
        }
    } else {
        // Bitrate modes know their rate. ProRes scales with the pixel rate, and
        // spends as much on a repeated frame as on a new one.
        plan.estimate.estimated_video_bps = plan.estimate.video_bps.map_or_else(
            || (all_pixels * [0.72, 1.63, 2.4, 3.54][s.pro_res_profile as usize]) as u64,
            |rate| rate.max(custom_floor),
        );
    }
    plan.estimate.estimated_bytes = total(plan.estimate.estimated_video_bps as f64);
    Ok(plan)
}

/// Variable frame rate clips report a nominal rate far above the real one.
fn average_fps(m: &MediaInfo) -> f64 {
    Some(m.video.avg_frame_rate.as_f64())
        .filter(|&fps| fps > 0.0)
        .unwrap_or(m.video.nominal_fps().as_f64())
}
/// Output pixels per second that need bitrate. Going above the source's real
/// frame rate only repeats frames, which cost almost nothing.
fn moving_pixels(m: &MediaInfo, d: Dimensions, fps: Rational, speed: f64) -> f64 {
    f64::from(d.width) * f64::from(d.height) * fps.as_f64().min(average_fps(m) * speed)
}
/// The output frame rate without the frames that slow motion repeats.
fn without_repeats(output: f64, source: f64, speed: f64) -> f64 {
    output.min(output.max(source) * speed)
}

/// What the probe says about the source's own bitrate. At another speed, the same
/// bytes and frames cover less or more time, so every rate here changes with it.
struct SourceRate {
    total_bps: f64,
    video_bps: f64,
    /// Displayed pixels per second at the nominal frame rate.
    pixels: f64,
    speed: f64,
}
impl SourceRate {
    /// None when the bitrate is missing, or no larger than the audio alone.
    fn new(m: &MediaInfo, speed: f64) -> Option<Self> {
        let total = m.bitrate?;
        let audio: u64 = m.audio_tracks.iter().filter_map(|a| a.bitrate).sum();
        let video = total.checked_sub(audio).filter(|&bps| bps > 0)?;
        let v = &m.video;
        Some(Self {
            total_bps: total as f64 * speed,
            video_bps: video as f64 * speed,
            pixels: f64::from(v.display_width)
                * f64::from(v.display_height)
                * v.nominal_fps().as_f64()
                * speed,
            speed,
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
        video * CAP_MARGIN * (pixels / self.pixels).max(1.0)
    }

    /// Empirically calibrated rate where VMAF levels off.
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
        let cadence = if fps == v.nominal_fps() {
            1.0
        } else {
            fps.as_f64() / average_fps(m)
        };
        // Both rates are relative to the source at its own speed.
        let cadence = without_repeats(cadence, 1.0, self.speed) / self.speed;
        let (mut multiple, enough_bpp) = if matches!(codec, VideoCodec::Av1 | VideoCodec::Vp9) {
            (2.0, 0.2)
        } else {
            (3.0, 0.3)
        };
        // AV1 sources hold more detail per bit.
        if v.codec == "av1" {
            multiple *= 1.5;
        }
        // Sped up, each frame differs more from the one before it.
        multiple *= self.speed.max(1.0);
        let matched = self.video_bps * kept * resize * cadence;
        let pixels = moving_pixels(m, output, fps, self.speed);
        (matched * multiple)
            .min(matched.max(pixels * enough_bpp))
            // Hardware rate control is unreliable below this rate.
            .max(pixels * 0.02) as u64
    }
}

/// These stops promise not to outgrow the source. The others only warn.
fn is_capped(stop: QualityStop) -> bool {
    matches!(
        stop,
        QualityStop::Low | QualityStop::Balanced | QualityStop::MatchSource
    )
}

/// The busiest calibration footage needed almost twice the typical rate.
const BUSY: f64 = 2.0;
/// Match source: enough for any clip. Sources made for editing can use far more.
const MATCH_MAX_BPP: f64 = 0.4;
/// Match source: VideoToolbox starts high and spent almost three times its bitrate on
/// shorter clips. They take the CPU a moment anyway.
const MATCH_HARDWARE_SECONDS: f64 = 4.0;
/// How far below the source a capped export stays.
const CAP_MARGIN: f64 = 0.97;

fn quality_bpp(codec: VideoCodec, stop: QualityStop) -> f64 {
    let efficiency = match codec {
        VideoCodec::Hevc => 0.75,
        VideoCodec::Vp9 => 0.6,
        VideoCodec::Av1 => 0.58,
        _ => 1.0,
    };
    // Match source uses a lower CRF than High for HEVC. Four steps are 1.6 times the size.
    let matched = if codec == VideoCodec::Hevc {
        0.23
    } else {
        0.145
    };
    [0.045, 0.095, 0.145, 0.27, matched][stop as usize] * efficiency
}

/// Rough lowest, typical and highest video bitrate for a quality export.
fn quality_range(
    codec: VideoCodec,
    stop: QualityStop,
    pixels: f64,
    budget_pixels: f64,
    source: Option<&SourceRate>,
    cap: Option<f64>,
) -> (f64, f64, f64) {
    let bpp = quality_bpp(codec, stop);
    let rate = pixels * bpp;
    let (Some(source), Some(cap)) = (source, cap) else {
        return (rate * 0.65, rate, rate * 1.45);
    };
    let (typical, max) = if stop == QualityStop::MatchSource {
        let ceiling = cap.min(pixels * MATCH_MAX_BPP);
        (rate.min(ceiling), ceiling)
    } else if is_capped(stop) {
        // For an easy source, scale the H.264 estimate down to its cap
        // before applying the codec's usual saving. Keep the actual cap.
        let reference = quality_bpp(VideoCodec::H264, stop);
        let typical = rate.min(cap * (bpp / reference));
        (typical, (budget_pixels * bpp * BUSY).min(cap))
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
fn bloat_note(m: &MediaInfo, source_bytes: f64, smaller: Option<QualityStop>) -> String {
    let stop = match smaller {
        Some(QualityStop::MatchSource) => "Match source, or ",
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
        m.bitrate.unwrap_or_default() as f64 / 1e6
    )
}

/// Lowest usable and lowest sharp video bitrate for a pixel rate.
/// Product heuristics, separate from the measured 0.020 bpp routing cutoff.
fn bitrate_bounds(codec: VideoCodec, pixels: f64) -> (f64, f64) {
    let (min_bpp, sharp_bpp, minimum) = match codec {
        VideoCodec::H264 => (0.008, 0.06, 180000.0_f64),
        // At 0.038 bpp, HEVC scored 85 VMAF on 1080p60 gameplay. H.264 at 0.06 scored 76.
        VideoCodec::Hevc => (0.005, 0.036, 120000.0),
        VideoCodec::Vp9 => (0.005, 0.04, 120000.0),
        _ => (0.004, 0.03, 96000.0),
    };
    (
        minimum.max(pixels * min_bpp),
        (pixels * sharp_bpp).max(minimum * 2.0),
    )
}

/// Needs the ceiling. A budget that reaches it already looks as good as the source.
fn classify(plan: &mut ExportPlan, pixels: f64) {
    let (floor, sharp) = bitrate_bounds(plan.codec, pixels);
    plan.floor = floor.ceil() as u64;
    let budget = plan.budget_bitrate();
    plan.estimate.viability =
        if budget as f64 >= sharp || plan.ceiling.is_some_and(|ceiling| budget >= ceiling) {
            ViabilityLevel::Green
        } else if budget < plan.floor {
            ViabilityLevel::Red
        } else {
            ViabilityLevel::Amber
        };
}

#[cfg(test)]
mod tests;
