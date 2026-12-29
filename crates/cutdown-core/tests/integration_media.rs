use cutdown_core::{naming::output_path, probe::HdrFormat, *};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, path::Path, process::Command, sync::OnceLock};
use tempfile::tempdir;

fn paths() -> &'static FfmpegPaths {
    static PATHS: OnceLock<FfmpegPaths> = OnceLock::new();
    PATHS.get_or_init(|| FfmpegPaths::find_on_system((6, 1)).unwrap().paths)
}
fn caps() -> &'static HardwareCapabilities {
    static CAPS: OnceLock<HardwareCapabilities> = OnceLock::new();
    CAPS.get_or_init(|| probe_capabilities(paths(), None))
}
fn has_unexpected_stderr(stderr: &str) -> bool {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .any(|line| {
            !(line.starts_with("[opus @ ") && line.ends_with("] Error parsing Opus packet header."))
        })
}
fn checked(cmd: &mut Command) -> Vec<u8> {
    let out = cmd.output().unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success() && !has_unexpected_stderr(&stderr),
        "{cmd:?} (status: {})\n{stderr}",
        out.status
    );
    out.stdout
}
fn ffmpeg() -> Command {
    let mut cmd = ffmpeg::new_std_command(&paths().ffmpeg);
    cmd.args(["-nostdin", "-v", "error", "-xerror"]);
    cmd
}
fn obs(path: &Path, big: bool) {
    let input = if big {
        "testsrc2=size=1920x1080:rate=60:duration=45,noise=alls=14:allf=t+u:all_seed=11:enable='lt(mod(t,5),2)'"
    } else {
        "testsrc2=size=640x360:rate=60:duration=4"
    };
    let mut cmd = ffmpeg();
    cmd.args(["-f", "lavfi", "-i", input]);
    for hz in [440, 880, 660] {
        cmd.args([
            "-f",
            "lavfi",
            "-i",
            &format!("sine=f={hz}:r=48000:d={}", if big { 45 } else { 4 }),
        ]);
    }
    checked(
        cmd.args([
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
            "9",
            "-g",
            "240",
            "-pix_fmt",
            "yuv420p",
            "-colorspace",
            "bt709",
            "-color_trc",
            "bt709",
            "-color_primaries",
            "bt709",
            "-c:a",
            "aac",
            "-ac",
            "2",
            "-b:a",
            "160k",
            "-metadata:s:a:0",
            "title=Game",
            "-metadata:s:a:1",
            "title=Mic",
            "-metadata:s:a:2",
            "title=Discord",
        ])
        .arg(path),
    );
}
fn fit(target_mb: u64, max_quality: bool) -> ExportSettings {
    ExportSettings {
        rate_control: RateControl::FitToSize {
            target_mb: target_mb as f64,
            max_quality,
        },
        ..Default::default()
    }
}
async fn export(path: &Path, s: ExportSettings) -> ExportResult {
    let m = probe_media(paths(), path).unwrap();
    let plan = plan_export(&m, &s, caps()).unwrap();
    let dest = output_path(path, None, plan.container, &Default::default()).unwrap();
    let mut events = vec![];
    let result = run_export(
        paths(),
        &plan,
        &dest,
        caps(),
        &CancellationToken::new(),
        |p| events.push(p),
    )
    .await
    .unwrap();
    assert!(events.len() > 1);
    assert_eq!(events.last().unwrap().percent, 100.0);
    assert!(result.ffmpeg_command.contains("-progress pipe:1"));
    result
}
fn inspect(path: &Path) -> Value {
    let data = checked(
        ffmpeg::new_std_command(&paths().ffprobe)
            .args([
                "-v",
                "error",
                "-count_frames",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
            ])
            .arg(path),
    );
    serde_json::from_slice(&data).unwrap()
}
fn faststart(path: &Path) {
    let data = fs::read(path).unwrap();
    let mut offset = 0;
    let mut moov = false;
    while offset + 8 <= data.len() {
        let mut size = u32::from_be_bytes(data[offset..offset + 4].try_into().unwrap()) as usize;
        let kind = &data[offset + 4..offset + 8];
        if kind == b"mdat" {
            assert!(moov);
            return;
        }
        if kind == b"moov" {
            moov = true;
        }
        if size == 1 {
            size = u64::from_be_bytes(data[offset + 8..offset + 16].try_into().unwrap()) as usize;
        }
        assert!(size >= 8);
        offset += size;
    }
    panic!("No mdat");
}
fn verify_sdr(path: &Path, seconds: f64, fps: f64) {
    checked(
        ffmpeg()
            .arg("-i")
            .arg(path)
            .args(["-map", "0", "-f", "null", "-"]),
    );
    faststart(path);
    let doc = inspect(path);
    let v = &doc["streams"][0];
    assert_eq!(v["pix_fmt"], "yuv420p");
    for key in ["color_space", "color_transfer", "color_primaries"] {
        assert_eq!(v[key], "bt709");
    }
    assert_eq!(v["r_frame_rate"], v["avg_frame_rate"]);
    assert!(
        (v["nb_read_frames"]
            .as_str()
            .unwrap()
            .parse::<f64>()
            .unwrap()
            - seconds * fps)
            .abs()
            <= 1.0
    );
    for stream in [v, &doc["format"]] {
        assert!(
            (stream["duration"].as_str().unwrap().parse::<f64>().unwrap() - seconds).abs()
                <= 1.0 / fps + 1e-6
        );
    }
}

#[test]
fn live_capabilities() {
    let c = caps();
    eprintln!("{c:#?}");
    assert!(c.supports("libx264"));
    assert!(c.supports("libvpx-vp9") && c.supports("libopus"));
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        for encoder in ["h264_videotoolbox", "hevc_videotoolbox"] {
            assert!(c.supports(encoder));
        }
        assert!(c.supports("prores_videotoolbox") || c.supports("prores_ks"));
        assert!(c.encoders["hevc_videotoolbox"].main10);
        assert!(c.encoders["h264_videotoolbox"].quality);
        if c.version.starts_with("ffmpeg version 9") {
            assert_eq!(c.tone_map, ToneMapStrategy::PerceptualScale);
        }
    }
}

#[tokio::test]
#[ignore = "generates a real 1.1 GB OBS-style input and decodes the final MP4"]
async fn test_done_when_1gb_obs_clip_to_50mb() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("obs.mkv");
    obs(&path, true);
    let size = fs::metadata(&path).unwrap().len();
    eprintln!("OBS input {size} bytes");
    assert!(size >= 1_000_000_000);
    let result = export(
        &path,
        ExportSettings {
            trim_in: 1.5,
            trim_out: Some(43.5),
            ..fit(50, false)
        },
    )
    .await;
    eprintln!(
        "{} output {} bytes in {} attempt(s)",
        result.encoder, result.size_bytes, result.attempts
    );
    assert!(fs::metadata(&result.output_path).unwrap().len() < 50_000_000);
    verify_sdr(&result.output_path, 42.0, 60.0);
}

#[tokio::test]
async fn fit_both_paths_and_accurate_trim() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    for max_quality in [false, true] {
        let r = export(
            &path,
            ExportSettings {
                trim_in: 0.35,
                trim_out: Some(3.85),
                ..fit(10, max_quality)
            },
        )
        .await;
        assert!(fs::metadata(&r.output_path).unwrap().len() < 10_000_000);
        if max_quality {
            assert_eq!(r.encoder, "libx264");
            assert!(r.ffmpeg_command.contains("-pass:v 2 -passlogfile:v job"));
        } else if caps().supports("h264_videotoolbox") {
            assert_eq!(r.encoder, "h264_videotoolbox");
        }
        verify_sdr(&r.output_path, 3.5, 60.0);
    }
}
#[tokio::test]
async fn vfr_to_cfr() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("vfr.mp4");
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=480x270:rate=60:duration=5",
                "-f",
                "lavfi",
                "-i",
                "sine=f=1000:r=48000:d=5",
                "-vf",
                "select='lt(mod(t,2),1)+not(mod(n,2))'",
                "-fps_mode",
                "vfr",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-g",
                "210",
                "-c:a",
                "aac",
            ])
            .arg(&path),
    );
    assert!(probe_media(paths(), &path).unwrap().video.is_vfr);
    let r = export(
        &path,
        ExportSettings {
            trim_in: 0.35,
            trim_out: Some(3.85),
            ..Default::default()
        },
    )
    .await;
    verify_sdr(&r.output_path, 3.5, 60.0);
}
#[tokio::test]
async fn odd_crop_before_scale() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    let r = export(
        &path,
        ExportSettings {
            trim_out: Some(1.0),
            crop: Some(CropRect {
                x: 11,
                y: 7,
                width: 535,
                height: 303,
            }),
            resolution: Resolution::Custom(Dimensions {
                width: 321,
                height: 181,
            }),
            ..Default::default()
        },
    )
    .await;
    assert!(r.ffmpeg_command.contains("crop=534:302:10:6,scale=320:180"));
    let v = probe_media(paths(), &r.output_path).unwrap().video;
    assert_eq!((v.display_width, v.display_height), (320, 180));
}
/// A noisy clip that is already squeezed to about 1.5 Mbps, as shared clips are.
fn compressed(path: &Path) -> MediaInfo {
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=640x360:rate=60:duration=4,noise=alls=14:allf=t+u:all_seed=11",
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-b:v",
                "1500k",
                "-maxrate",
                "1500k",
                "-bufsize",
                "1500k",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(path),
    );
    probe_media(paths(), path).unwrap()
}

#[tokio::test]
async fn default_quality_never_outgrows_a_compressed_source() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("compressed.mp4");
    let source = compressed(&path);
    for codec in [
        VideoCodec::H264,
        VideoCodec::Hevc,
        VideoCodec::Av1,
        VideoCodec::Vp9,
    ] {
        let settings = ExportSettings {
            codec,
            ..Default::default()
        };
        let estimate = estimate_export(&source, &settings, caps()).unwrap();
        let size = export(&path, settings).await.size_bytes;
        eprintln!("{codec:?}: {} -> {size} bytes", source.size_bytes);
        assert!(size <= source.size_bytes);
        let range = estimate.estimated_bytes_min.unwrap()..=estimate.estimated_bytes_max.unwrap();
        assert!(range.contains(&size), "{size} outside {range:?}");
    }
}

#[tokio::test]
async fn fit_stays_well_below_a_roomy_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("compressed.mp4");
    let source = compressed(&path);
    for max_quality in [false, true] {
        let settings = fit(50, max_quality);
        let estimate = estimate_export(&source, &settings, caps()).unwrap();
        let size = export(&path, settings).await.size_bytes;
        eprintln!("{} -> {size} bytes", source.size_bytes);
        assert!(size < source.size_bytes * 7 / 2);
        // The estimate shows the expected size, not the limit.
        assert!(size.abs_diff(estimate.estimated_bytes) < estimate.estimated_bytes / 5);
    }
}

fn tracks(mix_down: bool) -> AudioSelection {
    AudioSelection::Tracks {
        audio_indices: vec![0, 1],
        track_mode: AudioTrackMode::Explicit,
        mix_down,
        sample_rate: MatchOr::MatchSource,
        channels: MatchOr::MatchSource,
        bitrate_kbps: None,
    }
}
fn spectrum(path: &Path, index: usize) -> [f64; 3] {
    spectrum_of(path, index, 1.0)
}
/// Levels of the three test tones over some seconds of a track.
fn spectrum_of(path: &Path, index: usize, seconds: f64) -> [f64; 3] {
    let start = if seconds < 1.0 { "0.1" } else { "0.25" };
    let count = (seconds * 48000.0).round();
    let samples = checked(ffmpeg().arg("-i").arg(path).args([
        "-ss",
        start,
        "-t",
        &seconds.to_string(),
        "-map",
        &format!("0:a:{index}"),
        "-ar",
        "48000",
        "-ac",
        "1",
        "-f",
        "f32le",
        "-",
    ]));
    assert_eq!(samples.len(), count as usize * 4);
    [440.0, 880.0, 660.0].map(|freq| {
        let mut x = 0.0;
        let mut y = 0.0;
        for (i, s) in samples.as_chunks::<4>().0.iter().enumerate() {
            let sample = f32::from_le_bytes(*s) as f64;
            let (sin, cos) = (std::f64::consts::TAU * freq * i as f64 / 48000.0).sin_cos();
            x += sample * sin;
            y += sample * cos;
        }
        20.0 * (x.hypot(y) / count).log10()
    })
}
#[tokio::test]
async fn audio_routing_and_levels() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("audio.mkv");
    obs(&path, false);
    let m = probe_media(paths(), &path).unwrap();
    assert_eq!(
        m.audio_tracks
            .iter()
            .map(|t| t.title.as_deref().unwrap())
            .collect::<Vec<_>>(),
        ["Game", "Mic", "Discord"]
    );
    let mut game = 0.0;
    for (i, audio) in [
        AudioSelection::default(),
        tracks(true),
        tracks(false),
        AudioSelection::Mute,
    ]
    .into_iter()
    .enumerate()
    {
        let r = export(
            &path,
            ExportSettings {
                audio,
                trim_out: Some(1.5),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(
            probe_media(paths(), &r.output_path)
                .unwrap()
                .audio_tracks
                .len(),
            [1, 1, 2, 0][i]
        );
        if i == 3 {
            continue;
        }
        let [a, b, c] = spectrum(&r.output_path, 0);
        assert!(a > -40.0 && c < -65.0);
        if i == 0 {
            game = a;
        }
        if i == 1 {
            assert!(
                b > -40.0 && (a - game).abs() < 1.0,
                "Game {game} dB, mixed {a} dB"
            );
        } else {
            assert!(b < -65.0);
        }
        if i == 2 {
            let [a, b, c] = spectrum(&r.output_path, 1);
            assert!(a < -65.0 && b > -40.0 && c < -65.0);
        }
    }
}
/// Loudness of the left and right channel in dB, in steps of 10 ms.
fn levels(path: &Path) -> Vec<[f64; 2]> {
    let raw = checked(ffmpeg().arg("-i").arg(path).args([
        "-map", "0:a:0", "-ar", "48000", "-ac", "2", "-f", "f32le", "-",
    ]));
    let samples: Vec<f64> = raw
        .as_chunks::<4>()
        .0
        .iter()
        .map(|s| f64::from(f32::from_le_bytes(*s)))
        .collect();
    samples
        .as_chunks::<960>()
        .0
        .iter()
        .map(|step| {
            [0, 1].map(|channel| {
                let side = step.iter().skip(channel).step_by(2);
                let power = side.map(|s| s * s).sum::<f64>() / 480.0;
                10.0 * power.max(1e-12).log10()
            })
        })
        .collect()
}

#[tokio::test]
async fn mixing_keeps_a_delayed_track_in_place() {
    let dir = tempdir().unwrap();
    for extension in ["mkv", "mp4"] {
        let path = dir.path().join(format!("delayed.{extension}"));
        checked(
            ffmpeg()
                .args(["-f", "lavfi", "-i", "color=s=320x180:r=30:d=4"])
                .args(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=4"])
                .args(["-itsoffset", "2", "-f", "lavfi", "-i"])
                .arg("sine=f=1000:r=48000:d=1")
                .args(["-map", "0", "-map", "1", "-map", "2"])
                .args(["-c:v", "libx264", "-c:a", "aac"])
                .arg(&path),
        );
        let delay = probe_media(paths(), &path).unwrap().audio_tracks[1].start_offset_seconds;
        assert!((delay - 2.0).abs() < 0.03, "{extension}: {delay}");
        for (start, from, to) in [(0.0, 2.0, 3.0), (1.5, 0.5, 1.5), (2.5, 0.0, 0.5)] {
            let settings = ExportSettings {
                audio: tracks(true),
                trim_in: start,
                ..Default::default()
            };
            let result = export(&path, settings).await;
            let levels = levels(&result.output_path);
            let heard = |&[left, _]: &[f64; 2]| left > -40.0;
            let first = levels.iter().position(heard).unwrap() as f64 / 100.0;
            let last = levels.iter().rposition(heard).unwrap() as f64 / 100.0 + 0.01;
            let what = format!("{extension} from {start}: {first} to {last}");
            assert!(
                (first - from).abs() < 0.04 && (last - to).abs() < 0.04,
                "{what}"
            );
        }
    }
}

#[tokio::test]
async fn mixing_keeps_stereo_in_either_track_order() {
    let dir = tempdir().unwrap();
    let mut sides = vec![];
    for mono_first in [true, false] {
        let path = dir.path().join(format!("{mono_first}.mkv"));
        let order = if mono_first { ["1", "2"] } else { ["2", "1"] };
        checked(
            ffmpeg()
                .args(["-f", "lavfi", "-i", "color=s=320x180:r=30:d=2"])
                .args(["-f", "lavfi", "-i", "sine=f=440:r=44100:d=2,volume=0.1"])
                .args(["-f", "lavfi", "-i"])
                .arg("sine=f=1000:r=48000:d=2,pan=stereo|c0=c0|c1=0*c0")
                .args(["-map", "0", "-map", order[0], "-map", order[1]])
                .args(["-c:v", "libx264", "-c:a", "pcm_s16le"])
                .arg(&path),
        );
        let media = probe_media(paths(), &path).unwrap();
        let channels: Vec<_> = media.audio_tracks.iter().map(|t| t.channels).collect();
        assert_eq!(channels, if mono_first { [1, 2] } else { [2, 1] });
        let settings = ExportSettings {
            audio: tracks(true),
            ..Default::default()
        };
        let [left, right] = levels(&export(&path, settings).await.output_path)[100];
        // The quiet mono track is on both sides, the loud one only on the left.
        assert!(
            left - right > 15.0,
            "mono first: {mono_first}, {left} and {right} dB"
        );
        assert!(right > -60.0, "{right} dB");
        sides.push([left, right]);
    }
    for (a, b) in sides[0].iter().zip(sides[1]) {
        assert!((a - b).abs() < 0.5, "{sides:?}");
    }
}

#[tokio::test]
async fn codecs_and_containers() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    for codec in [VideoCodec::Hevc, VideoCodec::Av1, VideoCodec::ProRes] {
        let r = export(
            &path,
            ExportSettings {
                trim_out: Some(1.0),
                codec,
                hardware_acceleration: codec != VideoCodec::Av1,
                ..Default::default()
            },
        )
        .await;
        let doc = inspect(&r.output_path);
        let v = &doc["streams"][0];
        assert_eq!(v["codec_name"], codec.name());
        match codec {
            VideoCodec::Hevc => assert_eq!(v["codec_tag_string"], "hvc1"),
            VideoCodec::Av1 => assert_eq!(r.encoder, "libsvtav1"),
            VideoCodec::ProRes => {
                assert_eq!(r.output_path.extension().unwrap(), "mov");
                assert_eq!(v["codec_tag_string"], "apcn");
                faststart(&r.output_path);
            }
            _ => unreachable!(),
        }
    }
}
#[tokio::test]
async fn hdr_preserve_and_tonemap() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("hdr.mkv");
    checked(ffmpeg().args(["-f","lavfi","-i","nullsrc=s=640x360:r=24:d=1,format=yuv420p10le,geq=lum='64+659*X/639':cb=512:cr=512,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084",
        "-c:v","libx265","-preset","ultrafast","-pix_fmt","yuv420p10le","-colorspace","bt2020nc","-color_primaries","bt2020","-color_trc","smpte2084","-color_range","tv","-x265-params","log-level=error:lossless=1:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400"]).arg(&path));
    let source = probe_media(paths(), &path).unwrap();
    assert!(source.video.is_hdr);
    let sdr = export(&path, ExportSettings::default()).await;
    verify_sdr(&sdr.output_path, 1.0, 24.0);
    let side = checked(
        ffmpeg::new_std_command(&paths().ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_frames",
                "-of",
                "json",
            ])
            .arg(&sdr.output_path),
    );
    let side = String::from_utf8_lossy(&side).to_lowercase();
    assert!(!side.contains("mastering display") && !side.contains("content light"));
    for (codec, container) in [
        (VideoCodec::Hevc, ContainerFormat::Mp4),
        (VideoCodec::Av1, ContainerFormat::Webm),
    ] {
        let hdr = export(
            &path,
            ExportSettings {
                codec,
                container,
                hdr_handling: HdrHandling::PreserveHdr,
                ..Default::default()
            },
        )
        .await;
        let v = probe_media(paths(), &hdr.output_path).unwrap().video;
        assert_eq!(v.color_transfer.as_deref(), Some("smpte2084"));
        assert_eq!(v.color_space.as_deref(), Some("bt2020nc"));
        assert_eq!(v.bit_depth, Some(10));
    }
    let vp9 = export(
        &path,
        ExportSettings {
            codec: VideoCodec::Vp9,
            container: ContainerFormat::Webm,
            hdr_handling: HdrHandling::PreserveHdr,
            ..Default::default()
        },
    )
    .await;
    let v = probe_media(paths(), &vp9.output_path).unwrap().video;
    if caps().encoders.get("libvpx-vp9").is_some_and(|e| e.main10) {
        assert_eq!(v.color_transfer.as_deref(), Some("smpte2084"));
        assert_eq!(v.color_space.as_deref(), Some("bt2020nc"));
        assert_eq!(v.bit_depth, Some(10));
    } else {
        assert_eq!(v.color_space.as_deref(), Some("bt709"));
        assert_eq!(v.bit_depth, Some(8));
    }
}
/// Lowest, average and highest luma of the first frame.
fn luma(path: &Path) -> [f64; 3] {
    let stats = checked(ffmpeg().arg("-i").arg(path).args([
        "-vf",
        "signalstats,metadata=print:file=-",
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
    ]));
    let stats = String::from_utf8(stats).unwrap();
    ["YMIN=", "YAVG=", "YMAX="].map(|key| {
        let value = stats.split(&format!("signalstats.{key}")).nth(1).unwrap();
        value.lines().next().unwrap().parse().unwrap()
    })
}

#[tokio::test]
async fn full_range_hdr_keeps_its_levels() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("full.mkv");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i"])
            .arg("nullsrc=s=640x360:r=24:d=0.5,format=yuv420p10le,geq=lum='16+990*X/639':cb=512:cr=512,setparams=range=pc:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084")
            .args(["-c:v", "libx265", "-preset", "ultrafast", "-color_range", "pc"])
            .args(["-colorspace", "bt2020nc", "-color_primaries", "bt2020"])
            .args(["-color_trc", "smpte2084", "-x265-params"])
            .arg("log-level=error:lossless=1")
            .arg(&path),
    );
    let source = probe_media(paths(), &path).unwrap().video;
    assert_eq!(source.color_range.as_deref(), Some("pc"));
    assert_eq!(source.hdr_format, Some(HdrFormat::Pq));
    let [low, average, high] = luma(&path);
    assert_eq!((low, high), (16.0, 1006.0));
    for (codec, container, hardware) in [
        (VideoCodec::Hevc, ContainerFormat::Mp4, false),
        (VideoCodec::Hevc, ContainerFormat::Mp4, true),
        (VideoCodec::Av1, ContainerFormat::Mkv, false),
        (VideoCodec::ProRes, ContainerFormat::Mov, false),
        (VideoCodec::ProRes, ContainerFormat::Mov, true),
    ] {
        let result = export(
            &path,
            ExportSettings {
                codec,
                container,
                hardware_acceleration: hardware,
                hdr_handling: HdrHandling::PreserveHdr,
                rate_control: RateControl::Quality(QualityStop::High),
                ..Default::default()
            },
        )
        .await;
        let v = probe_media(paths(), &result.output_path).unwrap().video;
        assert_eq!(v.color_range.as_deref(), Some("tv"), "{}", result.encoder);
        assert_eq!(v.color_transfer.as_deref(), Some("smpte2084"));
        assert_eq!(v.color_primaries.as_deref(), Some("bt2020"));
        assert_eq!(v.color_space.as_deref(), Some("bt2020nc"));
        assert_eq!(v.bit_depth, Some(10));
        // The same light levels on the limited scale, from 64 to 940.
        let output = luma(&result.output_path);
        for (value, full) in output.into_iter().zip([low, average, high]) {
            let expected = 64.0 + full * 876.0 / 1023.0;
            assert!(
                (value - expected).abs() < 5.0,
                "{}: {value} instead of {expected}",
                result.encoder
            );
        }
    }
}

#[tokio::test]
async fn paths_collisions_and_cancellation() {
    let dir = tempdir().unwrap();
    let name = if cfg!(windows) {
        "clip test #1 — café [OBS].mkv"
    } else {
        r#"clip "test" #1 — café [OBS].mkv"#
    };
    let path = dir.path().join(name);
    obs(&path, false);
    let sha = |p: &Path| Sha256::digest(fs::read(p).unwrap());
    let original = sha(&path);
    let first = export(&path, ExportSettings::default()).await.output_path;
    let first_hash = sha(&first);
    let second = export(&path, ExportSettings::default()).await.output_path;
    assert!(second.to_string_lossy().ends_with("_cutdown_2.mp4"));
    assert_eq!(sha(&path), original);
    assert_eq!(sha(&first), first_hash);
    let plan = plan_export(
        &probe_media(paths(), &path).unwrap(),
        &fit(10, true),
        caps(),
    )
    .unwrap();
    let token = CancellationToken::new();
    let result = run_export(paths(), &plan, &first, caps(), &token, |_| token.cancel()).await;
    assert_eq!(
        result.unwrap_err().summary,
        CutdownError::cancelled().summary
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[tokio::test]
async fn retry_overshoot_and_hardware_rejection() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    let media = probe_media(paths(), &path).unwrap();
    for failure in ["rejection", "overshoot"] {
        let mut plan = plan_export(&media, &fit(1, true), caps()).unwrap();
        if failure == "rejection" {
            // Simulate a driver disappearing after the capability probe.
            plan.estimate.encoder = "h264_unavailable".into();
            plan.passes = 1;
        } else {
            // Force an oversize real file, retaining the original cap for verification.
            plan.estimate.video_bps = Some(4_000_000);
        }
        let mut rejected = vec![];
        let result = runner::run_export_with_rejection(
            paths(),
            &plan,
            &dir.path().join(failure),
            caps(),
            &CancellationToken::new(),
            |_| {},
            |encoder| rejected.push(encoder.to_string()),
        )
        .await
        .unwrap();
        assert_eq!(result.encoder, "libx264");
        assert!(result.attempts > 1 && result.attempts <= 3);
        assert!(result.size_bytes < 1_000_000);
        if failure == "overshoot" {
            assert!(result.ffmpeg_command.contains("packet=size"));
        } else {
            assert!(result.ffmpeg_stderr.contains("h264_unavailable"));
            assert_eq!(rejected, ["h264_unavailable"]);
        }
        verify_sdr(&result.output_path, 4.0, 60.0);
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[tokio::test]
async fn software_hevc_two_pass_and_matroska() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    let r = export(
        &path,
        ExportSettings {
            codec: VideoCodec::Hevc,
            trim_out: Some(2.0),
            ..fit(1, true)
        },
    )
    .await;
    assert!(r.ffmpeg_command.contains("pass=2:stats=job.stats"));
    assert!(r.size_bytes < 1_000_000);
    let r = export(
        &path,
        ExportSettings {
            container: ContainerFormat::Mkv,
            trim_out: Some(2.0),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(r.output_path.extension().unwrap(), "mkv");
    checked(
        ffmpeg()
            .arg("-i")
            .arg(r.output_path)
            .args(["-map", "0", "-f", "null", "-"]),
    );
}

#[test]
fn capability_cache_round_trip_and_invalidation() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("caps.json");
    let mut c = probe_capabilities(paths(), Some(&file));
    assert!(c.supports("libx264"));
    assert!(file.is_file());
    c.invalidate_encoder("libx264", Some(&file)).unwrap();
    assert!(!probe_capabilities(paths(), Some(&file)).supports("libx264"));
    // A cache from a release that never checked for VP9 must be replaced.
    let mut old: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    old.as_object_mut().unwrap().remove("probed");
    fs::write(&file, old.to_string()).unwrap();
    assert!(probe_capabilities(paths(), Some(&file)).supports("libx264"));
}

#[tokio::test]
async fn obs_container_out_point_clamps_to_video_end() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("audio-tail.mkv");
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=320x180:r=60:d=1",
                "-f",
                "lavfi",
                "-i",
                "sine=r=48000:d=1.04",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ])
            .arg(&path),
    );
    let media = probe_media(paths(), &path).unwrap();
    let video_end = media.video.duration_seconds.unwrap();
    let tail = media.duration_seconds - video_end;
    assert!((0.03..0.08).contains(&tail), "audio tail {tail}");
    let result = export(
        &path,
        ExportSettings {
            trim_out: Some(media.duration_seconds),
            ..Default::default()
        },
    )
    .await;
    verify_sdr(&result.output_path, video_end, 60.0);
}

/// Red video with a blue final second, next to a longer tone.
fn late_video(path: &Path, offset: &str) {
    let dir = tempdir().unwrap();
    let video = dir.path().join("video.mkv");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i"])
            .arg("color=red:s=320x180:r=30:d=3[a];color=blue:s=320x180:r=30:d=1[b];[a][b]concat")
            .args(["-c:v", "libx264", "-g", "15", "-pix_fmt", "yuv420p"])
            .arg(&video),
    );
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i", "sine=r=48000:d=5"])
            .args(["-itsoffset", offset, "-i"])
            .arg(&video)
            .args(["-map", "1:v", "-map", "0:a", "-c:v", "copy", "-c:a", "aac"])
            .arg(path),
    );
}
/// The average blue-difference value of every frame.
fn blueness(path: &Path) -> Vec<u8> {
    let raw = checked(ffmpeg().arg("-i").arg(path).args([
        "-map",
        "0:v:0",
        "-vf",
        "scale=2:2:flags=area,format=yuv420p",
        "-f",
        "rawvideo",
        "-",
    ]));
    raw.as_chunks::<6>()
        .0
        .iter()
        .map(|frame| frame[4])
        .collect()
}

#[tokio::test]
async fn late_video_keeps_its_last_second() {
    let dir = tempdir().unwrap();
    let mut jobs = tokio::task::JoinSet::new();
    for extension in ["mp4", "mkv", "ts"] {
        let path = dir.path().join(format!("late.{extension}"));
        late_video(&path, "1");
        let media = probe_media(paths(), &path).unwrap();
        let offset = media.video.start_offset_seconds;
        assert!((offset - 1.0).abs() < 0.03, "{extension}: {offset}");
        let end = media.clip_end();
        assert!((end - 5.0).abs() < 0.03, "{extension}: {end}");
        // Two passes read the video without the audio first.
        for (settings, muted, start) in [
            (ExportSettings::default(), false, 0.0),
            (ExportSettings::default(), true, 0.0),
            (fit(10, true), false, 0.0),
            (fit(10, true), true, 0.5),
        ] {
            let path = path.clone();
            let mut settings = ExportSettings {
                trim_in: start,
                hardware_acceleration: false,
                ..settings
            };
            if muted {
                settings.audio = AudioSelection::Mute;
            }
            jobs.spawn(async move {
                let result = export(&path, settings).await;
                verify_sdr(&result.output_path, end - start, 30.0);
                let frames = blueness(&result.output_path);
                let blue = frames.iter().rev().take_while(|&&u| u > 200).count();
                let red = frames.iter().take_while(|&&u| u < 120).count();
                let what = format!("{extension}, muted: {muted}, from {start}");
                assert!((29..=31).contains(&blue), "{what}: {blue} blue frames");
                assert_eq!(red + blue, frames.len(), "{what}");
            });
        }
    }
    while let Some(done) = jobs.join_next().await {
        done.unwrap();
    }
}

#[tokio::test]
async fn long_audio_tails_still_end_with_the_video() {
    let dir = tempdir().unwrap();
    for extension in ["mp4", "mkv"] {
        let path = dir.path().join(format!("tail.{extension}"));
        checked(
            ffmpeg()
                .args(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4"])
                .args(["-f", "lavfi", "-i", "sine=r=48000:d=6"])
                .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"])
                .arg(&path),
        );
        let media = probe_media(paths(), &path).unwrap();
        assert!((media.duration_seconds - 6.0).abs() < 0.05);
        assert!((media.clip_end() - 4.0).abs() < 0.03);
        let result = export(&path, ExportSettings::default()).await;
        verify_sdr(&result.output_path, 4.0, 30.0);
    }
}

#[tokio::test]
async fn bounding_box_preserves_vertical_and_ultrawide_aspect() {
    let dir = tempdir().unwrap();
    for (source, w, h) in [("1080x1920", 608, 1080), ("2560x1080", 1920, 810)] {
        let path = dir.path().join(format!("{source}.mp4"));
        checked(
            ffmpeg()
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color=s={source}:r=24:d=0.25"),
                    "-c:v",
                    "libx264",
                    "-preset",
                    "ultrafast",
                ])
                .arg(&path),
        );
        let result = export(
            &path,
            ExportSettings {
                resolution: Resolution::Custom(Dimensions {
                    width: 1920,
                    height: 1080,
                }),
                hardware_acceleration: false,
                ..Default::default()
            },
        )
        .await;
        let v = &inspect(&result.output_path)["streams"][0];
        assert_eq!(v["width"], w);
        assert_eq!(v["height"], h);
        assert_eq!(v["sample_aspect_ratio"], "1:1");
    }
}

#[tokio::test]
async fn same_first_template_handles_zero_one_and_three_tracks() {
    let dir = tempdir().unwrap();
    let template = ExportSettings::default();
    for count in [0, 1, 3] {
        let path = dir.path().join(format!("tracks-{count}.mkv"));
        let mut cmd = ffmpeg();
        cmd.args([
            "-f",
            "lavfi",
            "-i",
            "color=s=320x180:r=24:d=0.5",
            "-f",
            "lavfi",
            "-i",
            "sine=d=0.5",
            "-map",
            "0:v",
        ]);
        for _ in 0..count {
            cmd.args(["-map", "1:a"]);
        }
        checked(cmd.args(["-c:v", "libx264", "-c:a", "aac"]).arg(&path));
        assert_eq!(
            probe_media(paths(), &path).unwrap().audio_tracks.len(),
            count
        );
        let result = export(&path, template.clone()).await;
        assert_eq!(
            probe_media(paths(), &result.output_path)
                .unwrap()
                .audio_tracks
                .len(),
            count.min(1)
        );
    }
}

#[tokio::test]
async fn trimmed_past_audio_end_yields_silence() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("short-audio.mkv");
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=s=320x180:r=24:d=3",
                "-f",
                "lavfi",
                "-i",
                "sine=r=48000:d=0.25",
                "-c:v",
                "libx264",
                "-g",
                "12",
                "-c:a",
                "aac",
            ])
            .arg(&path),
    );
    let result = export(
        &path,
        ExportSettings {
            trim_in: 1.5,
            trim_out: Some(2.5),
            ..Default::default()
        },
    )
    .await;
    let audio = checked(
        ffmpeg()
            .arg("-i")
            .arg(&result.output_path)
            .args(["-map", "0:a:0", "-f", "s16le", "-"]),
    );
    assert!(audio.len() >= 95_000 && audio.iter().all(|&b| b == 0));
}

#[tokio::test]
async fn validation_failure_retries_without_invalidating_hardware() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=320x180:r=24:d=0.5",
                "-c:v",
                "libx264",
            ])
            .arg(&path),
    );
    let media = probe_media(paths(), &path).unwrap();
    let mut plan = plan_export(
        &media,
        &ExportSettings {
            hardware_acceleration: false,
            ..Default::default()
        },
        caps(),
    )
    .unwrap();
    // A non-default encoder that succeeds but writes the wrong codec simulates
    // a bad hardware result without depending on an installed GPU.
    plan.estimate.encoder = "mpeg4".into();
    let result = runner::run_export_with_rejection(
        paths(),
        &plan,
        &dir.path().join("Match 1.2 highlights"),
        caps(),
        &CancellationToken::new(),
        |_| {},
        |_| panic!("validation errors are not driver rejections"),
    )
    .await
    .unwrap();
    assert_eq!(result.encoder, "libx264");
    assert_eq!(result.attempts, 2);
    assert_eq!(
        result.output_path.file_name().unwrap(),
        "Match 1.2 highlights.mp4"
    );
}

#[tokio::test]
async fn anamorphic_crop_with_incomplete_sdr_tags() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("anamorphic.mkv");
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=720x480:r=24:d=0.5,setsar=4/3",
                "-c:v",
                "libx264",
                "-colorspace",
                "smpte170m",
            ])
            .arg(&path),
    );
    let result = export(
        &path,
        ExportSettings {
            crop: Some(CropRect {
                x: 180,
                y: 0,
                width: 360,
                height: 480,
            }),
            hardware_acceleration: false,
            ..Default::default()
        },
    )
    .await;
    assert!(result.ffmpeg_command.contains("colorspace=all=bt709"));
    let v = &inspect(&result.output_path)["streams"][0];
    assert_eq!(v["width"], 480);
    assert_eq!(v["height"], 480);
    assert_eq!(v["sample_aspect_ratio"], "1:1");
    assert_eq!(v["color_space"], "bt709");
}

#[tokio::test]
async fn rgb_source_exports_to_sdr() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("rgb.mkv");
    checked(
        ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=320x180:r=24:d=0.5,format=rgb24",
                "-c:v",
                "libx264rgb",
                "-preset",
                "ultrafast",
                "-crf",
                "18",
            ])
            .arg(&path),
    );
    let media = probe_media(paths(), &path).unwrap();
    assert_eq!(media.video.color_space.as_deref(), Some("gbr"));
    for hw in [true, false] {
        let result = export(
            &path,
            ExportSettings {
                hardware_acceleration: hw,
                ..Default::default()
            },
        )
        .await;
        assert!(!result.ffmpeg_command.contains("colorspace=all=bt709"));
        let v = &inspect(&result.output_path)["streams"][0];
        assert_eq!(v["pix_fmt"], "yuv420p");
        assert_eq!(v["color_space"], "bt709");
        assert_eq!(v["color_primaries"], "bt709");
        assert_eq!(v["color_transfer"], "bt709");
    }
}

/// Decodes everything, then checks the streams, their timing and the frame count.
fn verify_webm(path: &Path, codec: &str, seconds: f64, fps: f64, tracks: usize) {
    assert_eq!(path.extension().unwrap(), "webm");
    checked(
        ffmpeg()
            .arg("-i")
            .arg(path)
            .args(["-map", "0", "-f", "null", "-"]),
    );
    // EBML header, with the WebM document type instead of plain Matroska.
    let header = &fs::read(path).unwrap()[..64];
    assert!(header.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]));
    assert!(header.windows(4).any(|w| w == b"webm"));
    let doc = inspect(path);
    let streams = doc["streams"].as_array().unwrap();
    assert_eq!(streams.len(), tracks + 1);
    let v = &streams[0];
    assert_eq!(v["codec_name"], codec);
    assert_eq!(v["pix_fmt"], "yuv420p");
    for key in ["color_space", "color_transfer", "color_primaries"] {
        assert_eq!(v[key], "bt709");
    }
    let frames: f64 = v["nb_read_frames"].as_str().unwrap().parse().unwrap();
    assert_eq!(frames, (seconds * fps).round());
    for audio in &streams[1..] {
        assert_eq!(audio["codec_name"], "opus");
        let rate = audio["sample_rate"].as_str().unwrap();
        assert!(
            matches!(rate, "8000" | "12000" | "16000" | "24000" | "48000"),
            "unexpected Opus sample_rate {rate}"
        );
    }
    let duration: f64 = doc["format"]["duration"].as_str().unwrap().parse().unwrap();
    assert!((duration - seconds).abs() <= 0.002, "{duration} s");
}

#[tokio::test]
async fn webm_quality_preset_and_av1() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    let preset = presets::built_in_presets()
        .into_iter()
        .find(|p| p.name == "Web playback")
        .unwrap();
    for (codec, encoder) in [
        (VideoCodec::Vp9, "libvpx-vp9"),
        (VideoCodec::Av1, "libsvtav1"),
    ] {
        let r = export(
            &path,
            ExportSettings {
                codec,
                trim_in: 0.35,
                trim_out: Some(2.35),
                hardware_acceleration: codec == VideoCodec::Vp9,
                ..preset.settings.clone()
            },
        )
        .await;
        assert_eq!(r.encoder, encoder);
        verify_webm(&r.output_path, codec.name(), 2.0, 60.0, 1);
        let [game, mic, _] = spectrum(&r.output_path, 0);
        assert!(game > -40.0 && mic < -65.0);
    }
}

#[tokio::test]
async fn webm_fit_to_size_stays_under_the_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    for (codec, target_mb) in [
        (VideoCodec::Vp9, 0.4),
        (VideoCodec::Vp9, 1.0),
        (VideoCodec::Av1, 0.4),
    ] {
        let r = export(
            &path,
            ExportSettings {
                codec,
                container: ContainerFormat::Webm,
                trim_in: 0.35,
                trim_out: Some(3.35),
                rate_control: RateControl::FitToSize {
                    target_mb,
                    max_quality: false,
                },
                ..Default::default()
            },
        )
        .await;
        let limit = target_mb * 1e6;
        let size = fs::metadata(&r.output_path).unwrap().len() as f64;
        eprintln!(
            "{} {size} of {limit} bytes in {} attempt(s)",
            r.encoder, r.attempts
        );
        assert!(size < limit);
        // A margin that is far too large would waste the limit.
        assert!(size > limit * 0.6, "{size} of {limit}");
        if codec == VideoCodec::Vp9 {
            assert!(r.ffmpeg_command.contains("-pass:v 2 -passlogfile:v job"));
        }
        verify_webm(&r.output_path, codec.name(), 3.0, 60.0, 1);
    }
}

#[tokio::test]
async fn webm_audio_routing_and_high_frame_rates() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    let mut game = 0.0;
    for (i, (audio, fps, tracks)) in [
        (AudioSelection::default(), 60, 1),
        (tracks(true), 60, 1),
        // One frame lasts 4 ms here, so any encoder delay would fail validation.
        (tracks(false), 240, 2),
        (AudioSelection::Mute, 24, 0),
    ]
    .into_iter()
    .enumerate()
    {
        let r = export(
            &path,
            ExportSettings {
                audio,
                fps: Fps::Custom(Rational { num: fps, den: 1 }),
                trim_out: Some(1.5),
                resolution: Resolution::Custom(Dimensions {
                    width: 320,
                    height: 180,
                }),
                codec: VideoCodec::Vp9,
                container: ContainerFormat::Webm,
                ..Default::default()
            },
        )
        .await;
        verify_webm(&r.output_path, "vp9", 1.5, f64::from(fps), tracks);
        if tracks == 0 {
            continue;
        }
        let [a, b, c] = spectrum(&r.output_path, 0);
        assert!(a > -40.0 && c < -65.0);
        match i {
            0 => game = a,
            // Mixing keeps the first track as loud as it was.
            1 => assert!(b > -40.0 && (a - game).abs() < 1.0),
            _ => {
                assert!(b < -65.0);
                let [a, b, c] = spectrum(&r.output_path, 1);
                assert!(a < -65.0 && b > -40.0 && c < -65.0);
            }
        }
    }
}

#[tokio::test]
async fn opus_accepts_unusual_rates_and_layouts() {
    let dir = tempdir().unwrap();
    for (layout, rate, channels) in [
        ("mono", 22050, 1),
        ("3.0", 44100, 2),
        ("quad", 32000, 2),
        ("5.1(side)", 44100, 6),
        ("7.1", 96000, 2),
    ] {
        let path = dir.path().join(format!("{layout}.mkv"));
        checked(
            ffmpeg()
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=s=320x180:r=24:d=0.5",
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("sine=r={rate}:d=0.5,aformat=channel_layouts={layout}"),
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "pcm_s16le",
                ])
                .arg(&path),
        );
        let r = export(
            &path,
            ExportSettings {
                codec: VideoCodec::Vp9,
                container: ContainerFormat::Webm,
                ..Default::default()
            },
        )
        .await;
        verify_webm(&r.output_path, "vp9", 0.5, 24.0, 1);
        let track = &probe_media(paths(), &r.output_path).unwrap().audio_tracks[0];
        assert_eq!(track.channels, channels, "{layout}");
    }
}

/// Gameplay-like motion with light noise, at a chosen bitrate.
fn busy(path: &Path, size: &str, seconds: f64, mbps: u32) -> MediaInfo {
    let rate = format!("{mbps}M");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i"])
            .arg(format!(
                "testsrc2=s={size}:r=60:d={seconds},noise=alls=20:allf=t+u:all_seed=5"
            ))
            .args(["-f", "lavfi", "-i"])
            .arg(format!("sine=f=440:r=48000:d={seconds}"))
            .args(["-c:v", "libx264", "-preset", "veryfast", "-b:v", &rate])
            .args(["-maxrate", &rate, "-bufsize", &rate])
            .args(["-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2"])
            .args(["-b:a", "192k"])
            .arg(path),
    );
    probe_media(paths(), path).unwrap()
}
fn match_source() -> ExportSettings {
    presets::built_in_presets().remove(0).settings
}

#[tokio::test]
async fn match_source_never_outgrows_a_compressed_source() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("compressed.mp4");
    let source = busy(&path, "640x360", 4.0, 1);
    let mut jobs = tokio::task::JoinSet::new();
    for codec in [
        VideoCodec::H264,
        VideoCodec::Hevc,
        VideoCodec::Av1,
        VideoCodec::Vp9,
    ] {
        let (path, source) = (path.clone(), source.clone());
        jobs.spawn(async move {
            let settings = ExportSettings {
                codec,
                match_format: false,
                ..match_source()
            };
            let estimate = estimate_export(&source, &settings, caps()).unwrap();
            let result = export(&path, settings).await;
            let size = result.size_bytes;
            eprintln!("{codec:?}: {} -> {size} bytes", source.size_bytes);
            assert_eq!(result.encoder, codec.software_encoder());
            assert!(size <= source.size_bytes);
            let range =
                estimate.estimated_bytes_min.unwrap()..=estimate.estimated_bytes_max.unwrap();
            assert!(range.contains(&size), "{size} outside {range:?}");
        });
    }
    while let Some(done) = jobs.join_next().await {
        done.unwrap();
    }
}

/// Audio is most of a file like this, so raising its bitrate made exports a lot larger.
#[tokio::test]
async fn match_source_doesnt_inflate_tiny_clips() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tiny.mp4");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i", "color=gray:s=1280x720:r=30:d=10"])
            .args(["-f", "lavfi", "-i", "sine=r=48000:d=10"])
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .args(["-c:a", "aac", "-ac", "1", "-b:a", "48k"])
            .arg(&path),
    );
    let source = probe_media(paths(), &path).unwrap();
    let audio = source.audio_tracks[0].bitrate.unwrap();
    assert!((40_000..56_000).contains(&audio) && source.size_bytes < 100_000);
    for hardware_acceleration in [true, false] {
        let settings = ExportSettings {
            hardware_acceleration,
            ..match_source()
        };
        let estimate = estimate_export(&source, &settings, caps()).unwrap();
        assert_eq!(estimate.audio_bps, [audio.max(48_000)]);
        let result = export(&path, settings).await;
        eprintln!("{} -> {} bytes", source.size_bytes, result.size_bytes);
        assert_eq!(result.encoder, "libx264");
        // The encoders have a minimum size, so allow a few percent.
        assert!(result.size_bytes <= source.size_bytes * 103 / 100);
        verify_sdr(&result.output_path, 10.0, 30.0);
    }
}

#[tokio::test]
async fn match_source_stays_just_below_a_high_bitrate_source() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("high.mp4");
    let source = busy(&path, "1280x720", 6.0, 20);
    assert!(source.bitrate.unwrap() > 15_000_000);
    // Hardware encoders overshoot most on short clips.
    for (codec, start, end) in [
        (VideoCodec::H264, 0.0, None),
        (VideoCodec::Hevc, 0.0, None),
        (VideoCodec::H264, 1.0, Some(1.5)),
        (VideoCodec::Hevc, 1.0, Some(2.0)),
    ] {
        let settings = ExportSettings {
            codec,
            match_format: false,
            trim_in: start,
            trim_out: end,
            ..match_source()
        };
        let seconds = end.unwrap_or(6.0) - start;
        let share = (source.size_bytes as f64 * seconds / 6.0) as u64;
        let estimate = estimate_export(&source, &settings, caps()).unwrap();
        let result = export(&path, settings).await;
        let size = result.size_bytes;
        eprintln!(
            "{} {seconds} s, attempt {}: {share} -> {size}, estimated {}",
            result.encoder, result.attempts, estimate.estimated_bytes
        );
        assert!(size <= share);
        if let Some(rate) = estimate.video_bps {
            assert_ne!(estimate.encoder, codec.software_encoder());
            assert!(rate > 13_000_000);
            assert!(size.abs_diff(estimate.estimated_bytes) < estimate.estimated_bytes / 10);
        } else {
            assert_eq!(result.encoder, codec.software_encoder());
            assert!(size <= estimate.estimated_bytes_max.unwrap());
        }
        // Audio follows the 192 kbps source instead of dropping to 128 kbps.
        let audio = source.audio_tracks[0].bitrate.unwrap();
        assert_eq!(estimate.audio_bps, [audio.clamp(128_000, 320_000)]);
        verify_sdr(&result.output_path, seconds, 60.0);
    }
}

/// VideoToolbox spends extra bits at the start, which busy clips never make up for.
#[tokio::test]
async fn match_source_retries_an_export_that_outgrew_its_source() {
    if !caps().supports("hevc_videotoolbox") {
        return;
    }
    let dir = tempdir().unwrap();
    let path = dir.path().join("busy.mp4");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i"])
            .arg("testsrc2=s=1920x1080:r=60:d=4,noise=alls=20:allf=t+u:all_seed=5")
            .args(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "10"])
            .args(["-pix_fmt", "yuv420p"])
            .arg(&path),
    );
    let mut source = probe_media(paths(), &path).unwrap();
    // Claim a bitrate where the overshoot was 14%, more than the margin.
    source.bitrate = Some(21_500_000);
    let settings = ExportSettings {
        codec: VideoCodec::Hevc,
        match_format: false,
        ..match_source()
    };
    let plan = plan_export(&source, &settings, caps()).unwrap();
    assert_eq!(plan.estimate.encoder, "hevc_videotoolbox");
    let output = dir.path().join("out.mp4");
    let token = CancellationToken::new();
    let result = run_export(paths(), &plan, &output, caps(), &token, |_| {})
        .await
        .unwrap();
    eprintln!("{} after {} attempts", result.encoder, result.attempts);
    // Other Macs may stay below the limit the first time.
    let encoder = ["hevc_videotoolbox", "libx265"][result.attempts as usize - 1];
    assert_eq!(result.encoder, encoder);
    assert!(result.size_bytes <= 21_500_000 / 8 * 4);
}

#[tokio::test]
async fn match_source_plans_a_sane_rate_for_prores_to_h264() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("edit.mov");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i"])
            .arg("testsrc2=s=1280x720:r=30:d=1.5,noise=alls=40:allf=t+u:all_seed=5")
            .args(["-c:v", "prores_ks", "-profile:v", "hq"])
            .args(["-pix_fmt", "yuv422p10le"])
            .arg(&path),
    );
    let source = probe_media(paths(), &path).unwrap();
    assert!(source.bitrate.unwrap() > 60_000_000);
    let settings = ExportSettings {
        match_format: false,
        ..match_source()
    };
    let result = export(&path, settings).await;
    let bps = result.size_bytes as f64 * 8.0 / 1.5;
    eprintln!("{} at {bps} bps", result.encoder);
    // 0.4 bits per pixel, plus the overshoot of a very short clip.
    assert!(bps < 1280.0 * 720.0 * 30.0 * 0.4 * 1.1);
}

/// Sources of every supported kind, and a few that Cutdown can't write.
#[tokio::test]
async fn match_source_keeps_the_format_of_real_files() {
    use ContainerFormat::*;
    use VideoCodec::*;
    let dir = tempdir().unwrap();
    let mut jobs = tokio::task::JoinSet::new();
    for (file, codec, extra, expected) in [
        ("a.mp4", "libx264", "", (Mp4, H264, None)),
        ("b.m4v", "libx264", "-f mp4", (Mp4, H264, None)),
        ("c.mov", "libx264", "", (Mov, H264, None)),
        (
            "d.mov",
            "libx265",
            "-tag:v hvc1 -x265-params log-level=error",
            (Mov, Hevc, None),
        ),
        ("e.mkv", "libx264", "", (Mkv, H264, None)),
        ("f.mkv", "libvpx-vp9", "", (Mkv, Vp9, None)),
        ("g.webm", "libvpx-vp9", "", (Webm, Vp9, None)),
        (
            "h.mov",
            "prores_ks",
            "-profile:v proxy",
            (Mov, ProRes, Some(("Proxy", ProResProfile::Proxy))),
        ),
        (
            "i.mov",
            "prores_ks",
            "-profile:v lt",
            (Mov, ProRes, Some(("LT", ProResProfile::Lt))),
        ),
        (
            "j.mkv",
            "prores_ks",
            "-profile:v hq",
            (Mov, ProRes, Some(("HQ", ProResProfile::Hq))),
        ),
        (
            "k.mov",
            "prores_ks",
            "-profile:v 4444 -pix_fmt yuva444p10le",
            (Mov, ProRes, Some(("4444", ProResProfile::Hq))),
        ),
        // Named after nothing, so only the brand tells these apart.
        ("l", "libx264", "-f mov", (Mov, H264, None)),
        ("m", "libx264", "-f mp4", (Mp4, H264, None)),
        ("n.ts", "libx264", "", (Mp4, H264, None)),
        ("o.mp4", "libvpx-vp9", "", (Webm, Vp9, None)),
        ("p.ts", "mpeg2video", "", (Mp4, H264, None)),
        ("q.avi", "mjpeg", "-pix_fmt yuvj420p", (Mp4, H264, None)),
    ] {
        let path = dir.path().join(file);
        jobs.spawn(async move {
            let mut cmd = ffmpeg();
            cmd.args(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=0.5"]);
            if codec != "prores_ks" && codec != "mjpeg" {
                cmd.args(["-pix_fmt", "yuv420p"]);
            }
            cmd.args(["-c:v", codec])
                .args(extra.split_ascii_whitespace());
            checked(cmd.arg(&path));
            let media = probe_media(paths(), &path).unwrap();
            let settings = match_source();
            let (matched, note) = match_source_format(&media, &settings, caps());
            let (container, codec, profile) = expected;
            assert_eq!(
                (matched.container, matched.codec),
                (container, codec),
                "{file}"
            );
            if let Some((name, profile)) = profile {
                assert_eq!(media.video.profile.as_deref(), Some(name), "{file}");
                assert_eq!(matched.pro_res_profile, profile, "{file}");
            }
            assert_eq!(
                note.is_some(),
                matches!(file, "k.mov" | "p.ts" | "q.avi"),
                "{file}"
            );

            let result = export(&path, settings.clone()).await;
            let extension = result.output_path.extension().unwrap();
            assert_eq!(extension, container.extension(), "{file}");
            let output = probe_media(paths(), &result.output_path).unwrap();
            assert_eq!(output.container, Some(container), "{file}");
            assert_eq!(output.video.codec, codec.name(), "{file}");
            // A second round finds the same format again.
            let (again, note) = match_source_format(&output, &matched, caps());
            assert_eq!((again.as_ref(), note), (matched.as_ref(), None), "{file}");
        });
    }
    while let Some(done) = jobs.join_next().await {
        done.unwrap();
    }
}

fn seconds_of(stream: &Value) -> f64 {
    let text = stream["duration"].as_str();
    text.unwrap().parse().unwrap()
}

/// The middle of a clip at every kind of speed, with one track, two mixed tracks and
/// two separate ones.
#[tokio::test]
async fn speed_changes_the_length_but_not_the_pitch() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("speed.mkv");
    obs(&path, false);
    let mut jobs = tokio::task::JoinSet::new();
    for speed in [0.25, 0.4, 0.5, 1.75, 2.0, 4.0, 8.0] {
        for (audio, count) in [
            (AudioSelection::default(), 1),
            (tracks(true), 1),
            (tracks(false), 2),
        ] {
            let path = path.clone();
            let mixed = count == 1 && audio != AudioSelection::default();
            jobs.spawn(async move {
                let result = export(
                    &path,
                    ExportSettings {
                        trim_in: 1.0,
                        trim_out: Some(3.0),
                        speed,
                        audio,
                        hardware_acceleration: false,
                        ..Default::default()
                    },
                )
                .await;
                let seconds = 2.0 / speed;
                let what = format!("{speed}x, {count} tracks, mixed: {mixed}");
                verify_sdr(&result.output_path, seconds, 60.0);
                let doc = inspect(&result.output_path);
                let streams = doc["streams"].as_array().unwrap();
                assert_eq!(streams.len(), count + 1, "{what}");
                for audio in &streams[1..] {
                    let length = seconds_of(audio);
                    assert!((length - seconds).abs() < 0.03, "{what}: {length}");
                }
                // The end isn't padding: the tones reach it.
                let levels = levels(&result.output_path);
                let last = levels.iter().rposition(|l| l[0] > -40.0).unwrap();
                let end = (last + 1) as f64 / 100.0;
                assert!((end - seconds).abs() < 0.08, "{what}: silent after {end}");

                let part = if seconds > 1.3 { 1.0 } else { 0.1 };
                let [game, mic, discord] = spectrum_of(&result.output_path, 0, part);
                assert!(game > -40.0 && discord < game - 20.0, "{what}: {game}");
                assert_eq!(mic > -40.0, mixed, "{what}: {mic}");
                if count == 2 {
                    let [game, mic, _] = spectrum_of(&result.output_path, 1, part);
                    assert!(mic > -40.0 && game < mic - 20.0, "{what}: {mic}");
                }
            });
        }
    }
    while let Some(done) = jobs.join_next().await {
        done.unwrap();
    }
}

/// Every source frame is one step brighter, which tells which ones were exported.
#[tokio::test]
async fn speed_picks_frames_at_an_even_pace_up_to_the_end() {
    let dir = tempdir().unwrap();
    // Matroska rounds timestamps to milliseconds and AVI to whole frames.
    for (extension, rate, count) in [("mkv", 60, 120), ("avi", 60, 120), ("mkv", 10, 20)] {
        let path = dir.path().join(format!("count{rate}.{extension}"));
        checked(
            ffmpeg()
                .args(["-f", "lavfi", "-i"])
                .arg(format!("color=black:s=64x64:r={rate}:d=2"))
                .args(["-vf", "format=yuv420p,geq=lum=16+N:cb=128:cr=128"])
                .args(["-c:v", "ffv1"])
                .arg(&path),
        );
        for (speed, fps, start) in [
            (2.0, 60, 0.0),
            (2.0, 60, 0.5),
            (4.0, 30, 0.0),
            (1.5, 60, 0.0),
            (0.5, 60, 0.0),
            (0.5, 30, 1.0),
            (0.25, 60, 1.5),
        ] {
            let settings = ExportSettings {
                speed,
                trim_in: start,
                fps: Fps::Custom(Rational { num: fps, den: 1 }),
                codec: VideoCodec::ProRes,
                container: ContainerFormat::Mov,
                pro_res_profile: ProResProfile::Hq,
                hardware_acceleration: false,
                ..Default::default()
            };
            let result = export(&path, settings).await;
            let raw = checked(ffmpeg().arg("-i").arg(&result.output_path).args([
                "-vf",
                "scale=1:1:flags=area,format=gray16le",
                "-f",
                "rawvideo",
                "-",
            ]));
            // Undo the expansion from limited to full range.
            let frames: Vec<f64> = raw
                .as_chunks::<2>()
                .0
                .iter()
                .map(|v| f64::from(u16::from_le_bytes(*v)) / 65535.0 * 219.0)
                .collect();
            let what = format!("{extension} {rate} fps from {start} at {speed}x, {fps} fps");
            let expected = (2.0 - start) / speed * f64::from(fps);
            assert_eq!(frames.len(), expected as usize, "{what}");
            let step = speed * f64::from(rate) / f64::from(fps);
            for (i, shown) in frames.iter().enumerate() {
                let exact = (start * f64::from(rate) + i as f64 * step).min(f64::from(count - 1));
                assert!(
                    (shown - exact).abs() <= 1.0_f64.max(step * 0.5) + 0.3,
                    "{what}: frame {i} shows {shown:.2} instead of {exact}"
                );
            }
            if step >= 2.0 {
                for pair in frames.windows(2) {
                    let moved = pair[1] - pair[0];
                    assert!((moved - step).abs() < 0.5, "{what}: moved {moved:.2}");
                }
            }
        }
    }
}

#[tokio::test]
async fn speed_keeps_late_sound_and_video_in_place() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("delayed.mkv");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i", "color=s=320x180:r=30:d=4"])
            .args(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=4"])
            .args(["-itsoffset", "2", "-f", "lavfi", "-i"])
            .arg("sine=f=1000:r=48000:d=1")
            .args(["-map", "0", "-map", "1", "-map", "2"])
            .args(["-c:v", "libx264", "-c:a", "aac"])
            .arg(&path),
    );
    let AudioSelection::Tracks {
        sample_rate,
        channels,
        ..
    } = tracks(false)
    else {
        unreachable!()
    };
    let alone = AudioSelection::Tracks {
        audio_indices: vec![1],
        track_mode: AudioTrackMode::Explicit,
        mix_down: false,
        sample_rate,
        channels,
        bitrate_kbps: None,
    };
    for audio in [tracks(true), alone] {
        for speed in [0.25, 0.5, 2.0, 4.0] {
            let settings = ExportSettings {
                speed,
                trim_in: 1.0,
                audio: audio.clone(),
                ..Default::default()
            };
            let result = export(&path, settings).await;
            let levels = levels(&result.output_path);
            let heard = |&[left, _]: &[f64; 2]| left > -40.0;
            let first = levels.iter().position(heard).unwrap() as f64 / 100.0;
            let last = levels.iter().rposition(heard).unwrap() as f64 / 100.0 + 0.01;
            let (from, to) = (1.0 / speed, 2.0 / speed);
            // The source is only this exact, and slowing down stretches that too.
            let tolerance = 0.03 / speed + 0.03;
            assert!(
                (first - from).abs() < tolerance && (last - to).abs() < tolerance,
                "{speed}x: {first} to {last} instead of {from} to {to}"
            );
        }
    }

    for extension in ["mp4", "ts"] {
        let path = dir.path().join(format!("late.{extension}"));
        late_video(&path, "1");
        let end = probe_media(paths(), &path).unwrap().clip_end();
        for speed in [0.5, 2.0] {
            // One pass reads the video alone, the other one also reads the audio.
            let settings = ExportSettings {
                speed,
                hardware_acceleration: false,
                ..fit(10, true)
            };
            let result = export(&path, settings).await;
            verify_sdr(&result.output_path, end / speed, 30.0);
            let frames = blueness(&result.output_path);
            let blue = frames.iter().rev().take_while(|&&u| u > 200).count() as f64;
            let what = format!("{extension} at {speed}x: {blue} blue frames");
            assert!((blue - 30.0 / speed).abs() <= 1.5, "{what}");
        }
    }
}

#[tokio::test]
async fn speed_keeps_to_size_limits_and_the_source_size() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("busy.mp4");
    let source = busy(&path, "640x360", 4.0, 3);
    for speed in [0.25, 0.5, 2.0, 8.0] {
        for max_quality in [false, true] {
            let mut settings = fit(1, max_quality);
            settings.speed = speed;
            let result = export(&path, settings).await;
            assert!(result.size_bytes < 1_000_000, "{speed}x");
            verify_sdr(&result.output_path, 4.0 / speed, 60.0);
        }
        for settings in [ExportSettings::default(), match_source()] {
            let settings = ExportSettings { speed, ..settings };
            let estimate = estimate_export(&source, &settings, caps()).unwrap();
            let size = export(&path, settings).await.size_bytes;
            eprintln!(
                "{speed}x: {} -> {size} bytes, expected {}, {:?} to {:?}",
                source.size_bytes,
                estimate.estimated_bytes,
                estimate.estimated_bytes_min,
                estimate.estimated_bytes_max
            );
            assert!(size <= source.size_bytes);
            if let Some(max) = estimate.estimated_bytes_max {
                assert!((estimate.estimated_bytes_min.unwrap()..=max).contains(&size));
            }
        }
    }
}

fn reaction_gif() -> ExportSettings {
    let presets = presets::built_in_presets();
    let preset = presets.into_iter().find(|p| p.name == "Reaction GIF");
    preset.unwrap().settings
}
fn gif_fit(target_mb: f64) -> ExportSettings {
    ExportSettings {
        rate_control: RateControl::FitToSize {
            target_mb,
            max_quality: false,
        },
        ..reaction_gif()
    }
}
fn verify_gif(path: &Path, size: (u32, u32), seconds: f64, fps: f64) {
    assert_eq!(path.extension().unwrap(), "gif");
    checked(ffmpeg().arg("-i").arg(path).args(["-f", "null", "-"]));
    let data = fs::read(path).unwrap();
    assert!(data.starts_with(b"GIF89a"));
    // The loop count follows the extension's name. Zero repeats forever.
    let name = b"NETSCAPE2.0\x03\x01\x00\x00";
    assert!(data.windows(name.len()).any(|w| w == name));

    let doc = inspect(path);
    let streams = doc["streams"].as_array().unwrap();
    assert_eq!(streams.len(), 1, "a GIF has no audio");
    let frames: f64 = streams[0]["nb_read_frames"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((frames - seconds * fps).abs() <= 1.0, "{frames} frames");

    let media = probe_media(paths(), path).unwrap();
    assert_eq!(media.container, Some(ContainerFormat::Gif));
    assert_eq!(media.video.codec, "gif");
    let v = &media.video;
    assert_eq!((v.display_width, v.display_height), size);
    assert!((media.duration_seconds - seconds).abs() <= 1.0 / fps + 0.01);
    assert!((v.nominal_fps().as_f64() - fps).abs() < 0.01);
}

#[tokio::test]
async fn gif_uses_two_passes_and_loops_forever() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    for (stop, dither) in [
        (QualityStop::Low, "bayer:bayer_scale=4"),
        (QualityStop::Balanced, "bayer:bayer_scale=3"),
        (QualityStop::High, "sierra2_4a"),
    ] {
        let settings = ExportSettings {
            trim_in: 0.52,
            trim_out: Some(2.5),
            rate_control: RateControl::Quality(stop),
            // The sound of the clip is left out on its own.
            audio: tracks(false),
            ..reaction_gif()
        };
        let result = export(&path, settings).await;
        verify_gif(&result.output_path, (480, 270), 1.98, 15.0);
        assert_eq!(result.encoder, "gif");
        assert_eq!((result.attempts, result.adjustment_note), (1, None));
        assert!(result.ffmpeg_command.contains("palettegen"));
        assert!(result.ffmpeg_command.contains(&format!("dither={dither}")));
        assert!(result.ffmpeg_stderr.is_empty(), "{}", result.ffmpeg_stderr);
    }
    // One source frame, at the very end of the file.
    let last = ExportSettings {
        trim_in: 239.0 / 60.0,
        ..reaction_gif()
    };
    let result = export(&path, last).await;
    assert_eq!(
        inspect(&result.output_path)["streams"][0]["nb_read_frames"],
        "1"
    );
}

#[tokio::test]
async fn gif_keeps_small_clips_and_odd_rates_as_they_are() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("small.mp4");
    busy(&path, "320x240", 2.0, 2);
    let result = export(&path, reaction_gif()).await;
    verify_gif(&result.output_path, (320, 240), 2.0, 15.0);
    for (num, den) in [(12, 1), (25, 1), (30, 1), (24000, 1001)] {
        let settings = ExportSettings {
            fps: Fps::Custom(Rational { num, den }),
            ..reaction_gif()
        };
        let result = export(&path, settings).await;
        let fps = f64::from(num) / f64::from(den);
        verify_gif(&result.output_path, (320, 240), 2.0, fps);
    }
}

#[tokio::test]
async fn gif_keeps_its_colors_and_converts_hdr() {
    let dir = tempdir().unwrap();
    let sdr = dir.path().join("sdr.mp4");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i", "color=0x3080c0:s=320x180:r=30:d=1"])
            .args(["-vf", "scale=out_color_matrix=bt709:out_range=tv"])
            .args(["-pix_fmt", "yuv420p", "-c:v", "libx264"])
            .args(["-colorspace", "bt709", "-color_primaries", "bt709"])
            .args(["-color_trc", "bt709", "-color_range", "tv"])
            .arg(&sdr),
    );
    let first_pixel = |path: &Path| {
        let raw = checked(ffmpeg().arg("-i").arg(path).args([
            "-frames:v",
            "1",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ]));
        [raw[0], raw[1], raw[2]]
    };
    let result = export(&sdr, reaction_gif()).await;
    let shown = first_pixel(&result.output_path);
    for (shown, expected) in shown.into_iter().zip([0x30_u8, 0x80, 0xc0]) {
        assert!(shown.abs_diff(expected) <= 4, "{shown} is not {expected}");
    }

    let hdr = dir.path().join("hdr.mkv");
    checked(ffmpeg().args(["-f","lavfi","-i","nullsrc=s=640x360:r=24:d=1,format=yuv420p10le,geq=lum='64+659*X/639':cb=512:cr=512,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084",
        "-c:v","libx265","-preset","ultrafast","-x265-params","log-level=error","-pix_fmt","yuv420p10le","-colorspace","bt2020nc","-color_primaries","bt2020","-color_trc","smpte2084","-color_range","tv"]).arg(&hdr));
    assert!(probe_media(paths(), &hdr).unwrap().video.is_hdr);
    let result = export(&hdr, reaction_gif()).await;
    verify_gif(&result.output_path, (480, 270), 1.0, 15.0);
    assert!(
        !probe_media(paths(), &result.output_path)
            .unwrap()
            .video
            .is_hdr
    );
    // The same tone mapping as for any other SDR export of this clip.
    let video = export(&hdr, ExportSettings::default()).await;
    let (gif, video) = (luma(&result.output_path), luma(&video.output_path));
    for (gif, video) in gif.into_iter().zip(video) {
        assert!((gif - video).abs() < 5.0, "{gif} instead of {video}");
    }
}

#[tokio::test]
async fn gif_shrinks_until_it_fits_and_says_how() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("busy.mkv");
    checked(
        ffmpeg()
            .args(["-f", "lavfi", "-i"])
            .arg("testsrc2=s=640x360:r=30:d=3,noise=alls=12:allf=t+u:all_seed=3")
            .args(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "12"])
            .args(["-pix_fmt", "yuv420p"])
            .arg(&path),
    );
    let media = probe_media(paths(), &path).unwrap();
    for target in [3.0, 1.0, 0.5] {
        let plan = plan_export(&media, &gif_fit(target), caps()).unwrap();
        let mut events: Vec<ExportProgress> = vec![];
        let result = run_export(
            paths(),
            &plan,
            &dir.path().join(format!("{target}")),
            caps(),
            &CancellationToken::new(),
            |event| events.push(event),
        )
        .await
        .unwrap();
        let note = result.adjustment_note.as_deref().unwrap();
        eprintln!(
            "{target} MB: {} bytes in {} attempts. {note}",
            result.size_bytes, result.attempts
        );
        assert!((2..=4).contains(&result.attempts));
        assert!(result.size_bytes as f64 <= target * 1e6);
        assert!(result.size_bytes as f64 > target * 0.3e6, "wasted space");
        assert!(note.ends_with(&format!(" to fit {target} MB")));
        let output = probe_media(paths(), &result.output_path).unwrap();
        assert!(output.video.display_width >= 240);
        let v = &output.video;
        verify_gif(
            &result.output_path,
            (v.display_width, v.display_height),
            3.0,
            v.nominal_fps().as_f64(),
        );
        if v.display_width < 480 {
            let size = format!("Scaled to {}×{}", v.display_width, v.display_height);
            assert!(note.starts_with(&size), "{note}");
        }
        assert!(events.windows(2).all(|w| w[0].percent <= w[1].percent));
        assert_eq!(events.last().unwrap().percent, 100.0);
    }

    let before = fs::read_dir(dir.path()).unwrap().count();
    let plan = plan_export(&media, &gif_fit(0.1), caps()).unwrap();
    let token = CancellationToken::new();
    let run = |token| {
        let destination = dir.path().join("never");
        let plan = &plan;
        async move {
            run_export(paths(), plan, &destination, caps(), token, |event| {
                // Between two attempts, when the first one turned out too large.
                if event.attempt == 2 {
                    token.cancel();
                }
            })
            .await
            .unwrap_err()
        }
    };
    assert_eq!(run(&token).await.kind, ErrorKind::Cancelled);
    let error = run_export(
        paths(),
        &plan,
        &dir.path().join("never"),
        caps(),
        &CancellationToken::new(),
        |_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Infeasible);
    assert!(error.summary.starts_with("The smallest GIF was "));
    assert!(error.summary.contains("over the 0.1 MB limit"), "{error}");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), before);
}

#[tokio::test]
async fn gif_plays_at_another_speed() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    for (speed, crop, size) in [
        (2.0, None, (480, 270)),
        (
            0.5,
            Some(CropRect {
                x: 10,
                y: 10,
                width: 200,
                height: 300,
            }),
            (200, 300),
        ),
    ] {
        let settings = ExportSettings {
            trim_in: 1.0,
            trim_out: Some(3.0),
            speed,
            crop,
            ..reaction_gif()
        };
        let result = export(&path, settings).await;
        verify_gif(&result.output_path, size, 2.0 / speed, 15.0);
    }
}

#[tokio::test]
async fn an_exported_gif_opens_and_exports_again() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("input.mkv");
    obs(&path, false);
    let first = export(&path, reaction_gif()).await.output_path;
    let media = probe_media(paths(), &first).unwrap();
    assert!(media.audio_tracks.is_empty() && !media.video.is_hdr);
    let settings = ExportSettings {
        trim_in: 1.0,
        trim_out: Some(3.0),
        ..match_source()
    };
    let (matched, note) = match_source_format(&media, &settings, caps());
    assert_eq!(
        (matched.container, matched.codec, note),
        (ContainerFormat::Gif, VideoCodec::Gif, None)
    );
    let again = export(&first, settings.clone()).await;
    verify_gif(&again.output_path, (480, 270), 2.0, 15.0);
    let video = ExportSettings {
        match_format: false,
        ..settings
    };
    let result = export(&first, video).await;
    verify_sdr(&result.output_path, 2.0, 15.0);
}
