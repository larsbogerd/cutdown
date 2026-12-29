use crate::{ContainerFormat, CutdownError, FfmpegPaths, Rational, Result, ffmpeg::command_log};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    str::FromStr,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HdrFormat {
    Pq,
    Hlg,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStream {
    pub stream_index: usize,
    pub codec: String,
    pub profile: Option<String>,
    pub coded_width: u32,
    pub coded_height: u32,
    pub rotation: i32,
    pub crop_width: u32,
    pub crop_height: u32,
    pub display_width: u32,
    pub display_height: u32,
    pub r_frame_rate: Rational,
    pub avg_frame_rate: Rational,
    pub is_vfr: bool,
    pub pixel_format: String,
    pub bit_depth: Option<u32>,
    pub color_space: Option<String>,
    pub color_primaries: Option<String>,
    pub color_transfer: Option<String>,
    pub color_range: Option<String>,
    pub is_hdr: bool,
    pub hdr_format: Option<HdrFormat>,
    pub duration_seconds: Option<f64>,
    /// How long after the start of the file the first frame appears.
    #[serde(default)]
    pub start_offset_seconds: f64,
}
impl VideoStream {
    pub fn nominal_fps(&self) -> Rational {
        if self.r_frame_rate.as_f64() > 0.0 {
            self.r_frame_rate
        } else {
            self.avg_frame_rate
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrack {
    pub stream_index: usize,
    pub audio_index: usize,
    pub codec: String,
    pub channels: u32,
    pub channel_layout: Option<String>,
    pub sample_rate: u32,
    pub bitrate: Option<u64>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub display_label: String,
    /// How long after the start of the file this track's sound begins.
    #[serde(default)]
    pub start_offset_seconds: f64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: PathBuf,
    pub duration_seconds: f64,
    pub size_bytes: u64,
    pub format: String,
    /// None for file types Cutdown can't write, such as MPEG-TS.
    pub container: Option<ContainerFormat>,
    pub bitrate: Option<u64>,
    pub video: VideoStream,
    pub audio_tracks: Vec<AudioTrack>,
}
impl MediaInfo {
    /// Where the last frame ends, counted from the start of the file. Video can start
    /// after the audio, and audio can outlast it. `getClipDuration` in
    /// `src/lib/format.ts` mirrors this.
    pub fn clip_end(&self) -> f64 {
        let video = &self.video;
        video
            .duration_seconds
            .map_or(self.duration_seconds, |length| {
                (video.start_offset_seconds.max(0.0) + length).min(self.duration_seconds)
            })
    }
}

pub fn probe_media(paths: &FfmpegPaths, path: &Path) -> Result<MediaInfo> {
    let path = std::path::absolute(path)?;
    let mut cmd = crate::ffmpeg::new_std_command(&paths.ffprobe);
    cmd.args([
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ])
    .arg(&path);
    let output = cmd.output()?;
    let log = command_log(&paths.ffprobe, &cmd.get_args().collect::<Vec<_>>());
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        return Err(CutdownError::from_ffmpeg(log, stderr, false));
    }
    let mut info = parse_probe_json(&path, &output.stdout).map_err(|e| e.with_log(log, stderr))?;
    if info.size_bytes == 0 {
        info.size_bytes = path.metadata()?.len();
    }
    Ok(info)
}

fn field<T: FromStr>(v: &Value, key: &str) -> Option<T> {
    let value = v.get(key)?;
    if value.is_number() {
        value.to_string().parse().ok()
    } else {
        value.as_str()?.parse().ok()
    }
}
fn rate(v: &Value) -> Rational {
    let Some((n, d)) = v.as_str().and_then(|s| s.split_once(['/', ':'])) else {
        return Rational::default();
    };
    Rational {
        num: n.parse().unwrap_or_default(),
        den: d.parse().unwrap_or_default(),
    }
}
fn depth(fmt: &str) -> Option<u32> {
    if fmt.is_empty() {
        return None;
    }
    let base = fmt
        .strip_suffix("le")
        .or_else(|| fmt.strip_suffix("be"))
        .unwrap_or(fmt);
    // NV12 and NV16 name their packing, not the number of bits per component.
    match base {
        "nv12" | "nv16" | "nv21" | "nv24" | "nv42" => return Some(8),
        "rgb48" | "bgr48" | "rgba64" | "bgra64" => return Some(16),
        "x2rgb10" | "x2bgr10" => return Some(10),
        _ => {}
    }
    for bits in [9, 10, 12, 14, 16, 32] {
        if base.ends_with(&bits.to_string()) {
            return Some(bits);
        }
    }
    Some(8)
}
fn duration(v: &Value) -> Option<f64> {
    field::<f64>(v, "duration").filter(|d| d.is_finite() && *d > 0.0)
}

// Matroska often stores stream end times only in DURATION tags.
fn stream_duration(v: &Value) -> Option<f64> {
    duration(v).or_else(|| {
        let mut fields = v["tags"]["DURATION"].as_str()?.split(':');
        let mut next = || fields.next()?.parse::<f64>().ok();
        let end = next()? * 3600.0 + next()? * 60.0 + next()?;
        let length = end - field::<f64>(v, "start_time").unwrap_or_default();
        (length.is_finite() && length > 0.0).then_some(length)
    })
}
/// Time between the start of the file and the start of this stream. MPEG-TS files
/// usually start above zero themselves.
fn start_offset(stream: &Value, format: &Value) -> f64 {
    let start = |v| field::<f64>(v, "start_time").filter(|t| t.is_finite());
    start(stream).map_or(0.0, |t| (t - start(format).unwrap_or_default()).max(0.0))
}
/// FFmpeg gives MP4 and MOV one format name, and MKV and WebM another. Within such a
/// family the file extension decides. The brand comes second, because FFmpeg copies
/// a MOV brand into other files.
fn container(path: &Path, format: &Value) -> Option<ContainerFormat> {
    let name = format["format_name"].as_str()?;
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let family = |part: &str| name.split(',').any(|f| f == part);
    if family("matroska") {
        Some(match extension.as_str() {
            "webm" => ContainerFormat::Webm,
            _ => ContainerFormat::Mkv,
        })
    } else if family("mp4") {
        let brand = format["tags"]["major_brand"].as_str().unwrap_or_default();
        Some(match extension.as_str() {
            "mp4" | "m4v" => ContainerFormat::Mp4,
            "mov" | "qt" => ContainerFormat::Mov,
            _ if brand.trim_end() == "qt" => ContainerFormat::Mov,
            _ => ContainerFormat::Mp4,
        })
    } else if family("gif") {
        Some(ContainerFormat::Gif)
    } else {
        None
    }
}

/// FFmpeg's name for the ProRes profile, from the codec tag if it reports none.
fn pro_res_profile(v: &Value) -> Option<String> {
    let name = match v["codec_tag_string"].as_str()? {
        "apco" => "Proxy",
        "apcs" => "LT",
        "apcn" => "Standard",
        "apch" => "HQ",
        "ap4h" => "4444",
        "ap4x" => "XQ",
        _ => return None,
    };
    Some(name.into())
}

pub fn parse_probe_json(path: &Path, json: &[u8]) -> Result<MediaInfo> {
    let root: Value = serde_json::from_slice(json)?;
    let format = &root["format"];
    let streams = root["streams"]
        .as_array()
        .ok_or_else(|| CutdownError::new("This file has no readable streams."))?;
    let (index, v) = streams
        .iter()
        .enumerate()
        .find(|(_, s)| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1)
        .ok_or_else(|| CutdownError::new("No video track was found in this file."))?;
    let rotation = v["side_data_list"]
        .as_array()
        .and_then(|list| list.iter().find_map(|s| field(s, "rotation")))
        .or_else(|| field(&v["tags"], "rotate"))
        .unwrap_or(0i32);
    let w = field(v, "width")
        .or_else(|| field(v, "coded_width"))
        .unwrap_or(0);
    let h = field(v, "height")
        .or_else(|| field(v, "coded_height"))
        .unwrap_or(0);
    if w == 0 || h == 0 {
        return Err(CutdownError::new("The video dimensions are missing."));
    }
    let sar = rate(&v["sample_aspect_ratio"]).as_f64();
    let square_width = if sar > 0.0 {
        (f64::from(w) * sar).round().max(1.0) as u32
    } else {
        w
    };
    let rotate = |width| {
        if rotation.rem_euclid(180) == 90 {
            (h, width)
        } else {
            (width, h)
        }
    };
    let (crop_width, crop_height) = rotate(w);
    let (display_width, display_height) = rotate(square_width);
    let avg = rate(&v["avg_frame_rate"]);
    let codec: String = field(v, "codec_name").unwrap_or_default();
    let mut r = rate(&v["r_frame_rate"]);
    // GIF counts time in 1/100 s. Without an even pace, FFmpeg reports that as the rate.
    if codec == "gif" && avg.as_f64() > 0.0 && r.as_f64() >= 100.0 {
        r = avg;
    }
    let color_transfer: Option<String> = field(v, "color_transfer");
    let hdr_format = match color_transfer.as_deref() {
        Some("smpte2084") => Some(HdrFormat::Pq),
        Some("arib-std-b67") => Some(HdrFormat::Hlg),
        _ => None,
    };
    let pixel_format: String = field(v, "pix_fmt").unwrap_or_default();
    let video = VideoStream {
        stream_index: field(v, "index").unwrap_or(index),
        codec,
        profile: field(v, "profile")
            .filter(|name: &String| name != "unknown")
            .or_else(|| pro_res_profile(v)),
        coded_width: field(v, "coded_width").filter(|&x| x > 0).unwrap_or(w),
        coded_height: field(v, "coded_height").filter(|&x| x > 0).unwrap_or(h),
        rotation,
        crop_width,
        crop_height,
        display_width,
        display_height,
        r_frame_rate: r,
        avg_frame_rate: avg,
        is_vfr: avg.as_f64() > 0.0
            && r.as_f64() > 0.0
            && (r.as_f64() - avg.as_f64()).abs() > r.as_f64() * 0.001,
        bit_depth: field(v, "bits_per_raw_sample")
            .filter(|&n| n > 0)
            .or_else(|| depth(&pixel_format)),
        pixel_format,
        color_space: field(v, "color_space"),
        color_primaries: field(v, "color_primaries"),
        color_transfer,
        color_range: field(v, "color_range"),
        is_hdr: hdr_format.is_some(),
        hdr_format,
        duration_seconds: stream_duration(v),
        start_offset_seconds: start_offset(v, format),
    };
    let mut audio_tracks = Vec::new();
    for (i, s) in streams
        .iter()
        .enumerate()
        .filter(|(_, s)| s["codec_type"] == "audio")
    {
        let audio_index = audio_tracks.len();
        let title: Option<String> =
            field(&s["tags"], "title").or_else(|| field(&s["tags"], "TITLE"));
        let codec: String = field(s, "codec_name").unwrap_or_else(|| "unknown".into());
        let channels = field(s, "channels").unwrap_or_default();
        let name = title.as_ref().map(|t| format!(": {t}")).unwrap_or_default();
        let layout = match channels {
            1 => "mono".into(),
            2 => "stereo".into(),
            n => format!("{n} channels"),
        };
        let label = if codec.eq_ignore_ascii_case("opus") {
            "Opus".to_owned()
        } else {
            codec.to_uppercase()
        };
        let display_label = format!("Track {}{name} ({label}, {layout})", audio_index + 1);
        audio_tracks.push(AudioTrack {
            stream_index: field(s, "index").unwrap_or(i),
            audio_index,
            title,
            codec,
            channels,
            display_label,
            channel_layout: field(s, "channel_layout"),
            sample_rate: field(s, "sample_rate").unwrap_or_default(),
            bitrate: field(s, "bit_rate")
                .or_else(|| field(&s["tags"], "BPS"))
                .filter(|&b| b > 0),
            language: field(&s["tags"], "language"),
            start_offset_seconds: start_offset(s, format),
        });
    }
    let duration_seconds = duration(format)
        .or(video.duration_seconds)
        .ok_or_else(|| CutdownError::new("Could not determine the clip length."))?;
    let size_bytes = field(format, "size").unwrap_or_default();
    Ok(MediaInfo {
        path: path.to_path_buf(),
        duration_seconds,
        size_bytes,
        format: field(format, "format_name").unwrap_or_default(),
        container: container(path, format),
        bitrate: field(format, "bit_rate").or_else(|| {
            (size_bytes > 0).then_some((size_bytes as f64 * 8.0 / duration_seconds) as u64)
        }),
        video,
        audio_tracks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bit_depth_distinguishes_packing_from_precision() {
        for (fmt, bits) in [
            ("nv12", 8),
            ("p010le", 10),
            ("yuv422p12le", 12),
            ("rgb48be", 16),
            ("yuv420p", 8),
        ] {
            assert_eq!(depth(fmt), Some(bits));
        }
    }
    #[test]
    fn the_container_comes_from_the_family_then_the_extension_then_the_brand() {
        use ContainerFormat::*;
        let (mov, mkv) = ("mov,mp4,m4a,3gp,3g2,mj2", "matroska,webm");
        for (file, name, brand, expected) in [
            ("a.mp4", mov, "isom", Some(Mp4)),
            ("a.M4V", mov, "M4V ", Some(Mp4)),
            ("a.mov", mov, "qt  ", Some(Mov)),
            // Some cameras write an MP4 brand into a .MOV file, and the other way around.
            ("a.MOV", mov, "mp42", Some(Mov)),
            ("a.mp4", mov, "qt  ", Some(Mp4)),
            ("a", mov, "qt  ", Some(Mov)),
            ("a", mov, "isom", Some(Mp4)),
            ("a.bin", mov, "", Some(Mp4)),
            ("a.mkv", mkv, "", Some(Mkv)),
            ("a.webm", mkv, "", Some(Webm)),
            // Remuxing a MOV file keeps its brand.
            ("a.mkv", mkv, "qt  ", Some(Mkv)),
            // The name is wrong here, so it can't decide.
            ("a.mp4", mkv, "", Some(Mkv)),
            ("a.mkv", mov, "qt  ", Some(Mov)),
            ("a.ts", "mpegts", "", None),
            ("a.flv", "flv", "", None),
            ("a.gif", "gif", "", Some(Gif)),
            ("a.mp4", "avi", "", None),
        ] {
            let format = serde_json::json!({"format_name": name, "tags": {"major_brand": brand}});
            assert_eq!(
                container(Path::new(file), &format),
                expected,
                "{file} {name}"
            );
        }
        assert_eq!(container(Path::new("a.mp4"), &Value::Null), None);
    }
    #[test]
    fn pro_res_profile_falls_back_to_the_codec_tag() {
        for (fields, expected) in [
            (r#""profile":"LT","codec_tag_string":"apch""#, Some("LT")),
            (
                r#""profile":"unknown","codec_tag_string":"apch""#,
                Some("HQ"),
            ),
            (r#""codec_tag_string":"ap4h""#, Some("4444")),
            (r#""codec_tag_string":"[0][0][0][0]""#, None),
        ] {
            let json = format!(
                r#"{{"streams":[{{"codec_type":"video","codec_name":"prores","width":4,"height":4,"duration":"1",{fields}}}]}}"#
            );
            let m = parse_probe_json(Path::new("v.mov"), json.as_bytes()).unwrap();
            assert_eq!(m.video.profile.as_deref(), expected);
        }
    }
    #[test]
    fn stream_offsets_are_relative_to_the_file_and_bound_the_clip() {
        let probe = |format: &str, video: &str| {
            let json = format!(
                r#"{{"format":{{{format}}},"streams":[
                    {{"codec_type":"video","width":4,"height":4,{video}}},
                    {{"codec_type":"audio","start_time":"1.4"}}]}}"#
            );
            parse_probe_json(Path::new("v"), json.as_bytes()).unwrap()
        };
        for (format, video, offset, end) in [
            // Late video, in MP4 and with Matroska's end times.
            (
                r#""duration":"5""#,
                r#""start_time":"1","duration":"4""#,
                1.0,
                5.0,
            ),
            (
                r#""start_time":"0","duration":"5.021""#,
                r#""start_time":"1","tags":{"DURATION":"00:00:05.000"}"#,
                1.0,
                5.0,
            ),
            // Audio that outlasts the video.
            (
                r#""duration":"6""#,
                r#""start_time":"0","duration":"4""#,
                0.0,
                4.0,
            ),
            // MPEG-TS doesn't start at zero.
            (
                r#""start_time":"1.4","duration":"5""#,
                r#""start_time":"2.4","duration":"3""#,
                1.0,
                4.0,
            ),
            // Never past the end of the file, or before its start.
            (
                r#""duration":"4.5""#,
                r#""start_time":"1","duration":"4""#,
                1.0,
                4.5,
            ),
            (
                r#""duration":"5""#,
                r#""start_time":"-0.5","duration":"4""#,
                0.0,
                4.0,
            ),
            (r#""duration":"5""#, r#""start_time":"N/A""#, 0.0, 5.0),
        ] {
            let media = probe(format, video);
            assert!(
                (media.video.start_offset_seconds - offset).abs() < 1e-9,
                "{video}"
            );
            assert!((media.clip_end() - end).abs() < 1e-9, "{video}");
        }
        let media = probe(r#""start_time":"0.4","duration":"5""#, r#""duration":"4""#);
        assert!((media.audio_tracks[0].start_offset_seconds - 1.0).abs() < 1e-9);

        // Clips probed by older versions have no offsets.
        let mut json = serde_json::to_value(&media).unwrap();
        json["video"]
            .as_object_mut()
            .unwrap()
            .remove("startOffsetSeconds")
            .unwrap();
        json["audioTracks"][0]
            .as_object_mut()
            .unwrap()
            .remove("startOffsetSeconds")
            .unwrap();
        let old: MediaInfo = serde_json::from_value(json).unwrap();
        assert_eq!((old.video.start_offset_seconds, old.clip_end()), (0.0, 4.0));
    }
    #[test]
    fn audio_labels_keep_opus_casing_and_codec_ids() {
        let m = parse_probe_json(
            Path::new("clip.webm"),
            br#"{"streams":[
                {"codec_type":"video","width":4,"height":4,"duration":"1"},
                {"codec_type":"audio","codec_name":"opus","channels":2},
                {"codec_type":"audio","codec_name":"aac","channels":1}
            ]}"#,
        )
        .unwrap();
        assert_eq!(m.audio_tracks[0].codec, "opus");
        assert_eq!(m.audio_tracks[0].display_label, "Track 1 (Opus, stereo)");
        assert_eq!(m.audio_tracks[1].display_label, "Track 2 (AAC, mono)");
    }
    #[test]
    fn rotated_hdr_with_interleaved_streams() {
        let m=parse_probe_json(Path::new("movie"),br#"{"format":{"size":"500","duration":"2"},"streams":[
            {"codec_type":"video","disposition":{"attached_pic":1}},{"codec_type":"audio","index":1,"tags":{"title":"Game","language":"eng"},"channels":2,"sample_rate":"48000","bit_rate":"96000"},
            {"codec_type":"video","index":2,"width":1920,"height":1080,"coded_height":1088,"side_data_list":[{"rotation":-90}],"color_transfer":"smpte2084","pix_fmt":"yuv420p10le","r_frame_rate":"60/1","avg_frame_rate":"45000/1001"},
            {"codec_type":"subtitle"},{"codec_type":"audio","index":4} ]}"#).unwrap();
        assert_eq!(m.bitrate, Some(2000));
        assert_eq!(m.video.bit_depth, Some(10));
        assert_eq!(m.video.hdr_format, Some(HdrFormat::Pq));
        assert!(m.video.is_vfr);
        assert_eq!(
            (
                m.video.display_width,
                m.video.display_height,
                m.video.coded_height
            ),
            (1080, 1920, 1088)
        );
        assert!(
            m.audio_tracks[0]
                .display_label
                .starts_with("Track 1: Game (")
        );
        assert_eq!(
            (
                m.audio_tracks[1].stream_index,
                m.audio_tracks[1].audio_index
            ),
            (4, 1)
        );
    }
    #[test]
    fn tolerates_small_cadence_error_and_missing_fields() {
        let m=parse_probe_json(Path::new("v"),br#"{"streams":[{"codec_type":"video","width":4,"height":4,"duration":"2.2","r_frame_rate":"60000/1001","avg_frame_rate":"5994/100","color_transfer":"arib-std-b67"}]}"#).unwrap();
        assert_eq!(m.video.hdr_format, Some(HdrFormat::Hlg));
        assert!(!m.video.is_vfr);
        assert!(parse_probe_json(Path::new("v"), br#"{"streams":[]}"#).is_err());
    }
}
