use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchOr<T> {
    #[default]
    MatchSource,
    Custom(T),
}
impl<T: Copy> MatchOr<T> {
    pub fn resolve(&self, source: T) -> T {
        match self {
            Self::MatchSource => source,
            Self::Custom(value) => *value,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dimensions {
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Resolution {
    #[default]
    MatchSource,
    Custom(Dimensions),
    /// The shape of the clip or its crop, at most this wide. Never enlarges.
    MaxWidth(u32),
}
pub type Fps = MatchOr<Rational>;

#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rational {
    pub num: u32,
    pub den: u32,
}
impl Rational {
    pub fn as_f64(self) -> f64 {
        if self.den == 0 {
            0.0
        } else {
            self.num as f64 / self.den as f64
        }
    }
}
impl std::fmt::Display for Rational {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.num, self.den)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VideoCodec {
    #[default]
    H264,
    Hevc,
    Av1,
    Vp9,
    ProRes,
    Gif,
}
impl VideoCodec {
    pub fn name(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
            Self::Av1 => "av1",
            Self::Vp9 => "vp9",
            Self::ProRes => "prores",
            Self::Gif => "gif",
        }
    }
    pub fn software_encoder(self) -> &'static str {
        match self {
            Self::H264 => "libx264",
            Self::Hevc => "libx265",
            Self::Av1 => "libsvtav1",
            Self::Vp9 => "libvpx-vp9",
            Self::ProRes => "prores_ks",
            Self::Gif => "gif",
        }
    }
    /// The requested container, or this codec's default if they can't be combined.
    pub fn container(self, requested: ContainerFormat) -> ContainerFormat {
        if requested.codecs().contains(&self) {
            return requested;
        }
        // Older presets and callers may still request an incompatible pair.
        match self {
            Self::ProRes => ContainerFormat::Mov,
            Self::Vp9 => ContainerFormat::Webm,
            Self::Gif => ContainerFormat::Gif,
            Self::H264 | Self::Hevc | Self::Av1 => ContainerFormat::Mp4,
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ContainerFormat {
    #[default]
    Mp4,
    Mkv,
    Mov,
    Webm,
    Gif,
}
impl ContainerFormat {
    /// Supported video codecs in picker order, preferred fallback first.
    pub fn codecs(self) -> &'static [VideoCodec] {
        use VideoCodec::{Av1, H264, Hevc, ProRes, Vp9};
        match self {
            Self::Mp4 => &[H264, Hevc, Av1],
            Self::Webm => &[Vp9, Av1],
            // FFmpeg's MOV muxer rejects AV1.
            Self::Mov => &[H264, Hevc, ProRes],
            Self::Mkv => &[H264, Hevc, Vp9, Av1],
            Self::Gif => &[VideoCodec::Gif],
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Mkv => "mkv",
            Self::Mov => "mov",
            Self::Webm => "webm",
            Self::Gif => "gif",
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProResProfile {
    Proxy,
    Lt,
    #[default]
    Standard,
    Hq,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QualityStop {
    Low,
    #[default]
    Balanced,
    High,
    NearLossless,
    /// As close to the source as possible without becoming larger than it.
    MatchSource,
}
#[derive(Clone, Debug, PartialEq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RateControl {
    Quality(QualityStop),
    FitToSize { target_mb: f64, max_quality: bool },
    TargetBitrate { video_kbps: u32 },
}
impl Default for RateControl {
    fn default() -> Self {
        Self::Quality(QualityStop::Balanced)
    }
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HdrHandling {
    #[default]
    MatchSource,
    ToneMapSdr,
    PreserveHdr,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CropAspectPreset {
    #[default]
    Free,
    Original,
    Ratio16x9,
    Ratio9x16,
    Ratio1x1,
    Ratio4x3,
    Ratio4x5,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioTrackMode {
    First,
    All,
    #[default]
    Explicit,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AudioSelection {
    Mute,
    Tracks {
        audio_indices: Vec<usize>,
        #[serde(default)]
        track_mode: AudioTrackMode,
        mix_down: bool,
        sample_rate: MatchOr<u32>,
        channels: MatchOr<u32>,
        bitrate_kbps: Option<u32>,
    },
}
impl Default for AudioSelection {
    fn default() -> Self {
        Self::Tracks {
            audio_indices: vec![],
            track_mode: AudioTrackMode::First,
            mix_down: true,
            sample_rate: MatchOr::MatchSource,
            channels: MatchOr::MatchSource,
            bitrate_kbps: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportSettings {
    pub trim_in: f64,
    pub trim_out: Option<f64>,
    pub crop: Option<CropRect>,
    pub resolution: Resolution,
    pub fps: Fps,
    /// Playback speed of the export. Read it through `effective_speed`.
    #[serde(default = "default_speed")]
    pub speed: f64,
    pub codec: VideoCodec,
    pub container: ContainerFormat,
    pub pro_res_profile: ProResProfile,
    /// Take the three fields above from each source file. They then only hold the
    /// result for the latest file. See `match_source_format`.
    pub match_format: bool,
    pub rate_control: RateControl,
    pub hdr_handling: HdrHandling,
    pub audio: AudioSelection,
    pub hardware_acceleration: bool,
}
impl Default for ExportSettings {
    fn default() -> Self {
        Self {
            trim_in: 0.0,
            trim_out: None,
            crop: None,
            resolution: Resolution::MatchSource,
            fps: Fps::MatchSource,
            speed: default_speed(),
            codec: VideoCodec::H264,
            container: ContainerFormat::Mp4,
            pro_res_profile: ProResProfile::Standard,
            match_format: false,
            rate_control: RateControl::default(),
            hdr_handling: HdrHandling::MatchSource,
            audio: AudioSelection::default(),
            hardware_acceleration: true,
        }
    }
}
impl ExportSettings {
    /// The speed to export at: exactly 1 for normal, invalid or unnoticeably
    /// different speeds, and within the supported range otherwise.
    pub fn effective_speed(&self) -> f64 {
        let speed = self.speed;
        if !speed.is_finite() || speed <= 0.0 || (speed - 1.0).abs() <= 1e-4 {
            return 1.0;
        }
        speed.clamp(0.25, 8.0)
    }
}
fn default_speed() -> f64 {
    1.0
}

#[derive(Clone, Debug, PartialEq, Eq, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ViabilityLevel {
    Green,
    Amber,
    Red,
}
/// One setting a fix changes. Applying it leaves every other setting alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FixChange {
    Codec(VideoCodec),
    Resolution(Dimensions),
    Fps(Rational),
    /// Mix the separate audio tracks into one.
    MixAudio,
}
impl FixChange {
    pub fn apply(self, settings: &mut ExportSettings) {
        match self {
            Self::Codec(codec) => {
                settings.codec = codec;
                settings.match_format = false;
            }
            Self::Resolution(size) => settings.resolution = Resolution::Custom(size),
            Self::Fps(fps) => settings.fps = Fps::Custom(fps),
            Self::MixAudio => {
                if let AudioSelection::Tracks { mix_down, .. } = &mut settings.audio {
                    *mix_down = true;
                }
            }
        }
    }
}
/// A fix the planner has already tried. Its changes belong together.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViabilityFix {
    pub changes: Vec<FixChange>,
    pub resulting_viability: ViabilityLevel,
    /// Moves the export to a slower encoder.
    pub slower: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEstimate {
    pub dimensions: Dimensions,
    pub fps: Rational,
    /// The speed this estimate was made for.
    pub speed: f64,
    /// Length of the exported file, so after the speed change.
    pub duration_seconds: f64,
    pub encoder: String,
    pub cpu_reason: Option<String>,
    /// None for GIF as well, which has no bitrate to set.
    pub video_bps: Option<u64>,
    /// Expected video rate behind estimated_bytes. May exceed a very low request.
    pub estimated_video_bps: u64,
    /// Highest likely video bitrate. Only set when quality drives the export.
    pub max_video_bps: Option<u64>,
    pub audio_bps: Vec<u64>,
    pub overhead_bytes: u64,
    /// Zero for GIF. Its size depends too much on the footage to predict.
    pub estimated_bytes: u64,
    /// Likely size range. Only set when quality, not bitrate, drives the export.
    pub estimated_bytes_min: Option<u64>,
    pub estimated_bytes_max: Option<u64>,
    pub target_bytes: Option<u64>,
    pub bits_per_pixel: Option<f64>,
    pub viability: ViabilityLevel,
    /// Best first. Empty for exports that look sharp.
    pub fixes: Vec<ViabilityFix>,
    /// Only set when no fix makes the export fit: the longest trim that would,
    /// in whole seconds of the source, and the smallest limit. Both count on a fix as well.
    pub longest_fitting_seconds: Option<f64>,
    pub smallest_limit_mb: Option<u64>,
    /// A verified higher limit that needs no other settings changes.
    pub same_settings_limit_mb: Option<u64>,
    pub notes: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub percent: f64,
    pub elapsed_seconds: f64,
    pub eta_seconds: Option<f64>,
    pub speed: Option<f64>,
    pub pass: u8,
    pub passes: u8,
    pub attempt: u8,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub output_path: PathBuf,
    pub size_bytes: u64,
    pub encoder: String,
    pub attempts: u8,
    /// What Fit to size changed to make a GIF fit.
    #[serde(default)]
    pub adjustment_note: Option<String>,
    pub elapsed_seconds: f64,
    pub ffmpeg_command: String,
    pub ffmpeg_stderr: String,
}
