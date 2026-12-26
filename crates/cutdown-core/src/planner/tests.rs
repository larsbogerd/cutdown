use super::*;
use crate::{capabilities::EncoderSupport, probe::parse_probe_json};
use std::path::Path;
fn media() -> MediaInfo {
    parse_probe_json(
        Path::new("/clip #1.mkv"),
        br#"{"format":{"duration":"1200"},"streams":[
        {"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"60/1"},
        {"codec_type":"audio","index":1,"sample_rate":"48000","channels":2},
        {"codec_type":"audio","index":3,"sample_rate":"44100","channels":1,"bit_rate":"48000"}
    ]}"#,
    )
    .unwrap()
}
fn caps() -> HardwareCapabilities {
    let mut c = HardwareCapabilities {
        tone_map: ToneMapStrategy::PerceptualScale,
        ..Default::default()
    };
    for name in [
        "h264_videotoolbox",
        "hevc_videotoolbox",
        "prores_videotoolbox",
        "libx264",
        "libx265",
        "libsvtav1",
        "prores_ks",
    ] {
        c.encoders.insert(
            name.into(),
            EncoderSupport {
                quality: true,
                main10: true,
                cbr: true,
                device: None,
            },
        );
    }
    c
}
fn settings(seconds: f64, mb: u64, codec: VideoCodec) -> ExportSettings {
    ExportSettings {
        trim_out: Some(seconds),
        codec,
        rate_control: RateControl::FitToSize {
            target_mb: mb,
            max_quality: false,
        },
        ..Default::default()
    }
}
fn args(plan: &ExportPlan, pass: u8) -> String {
    plan.ffmpeg_args(Path::new("out.cutdown.part"), pass)
        .unwrap()
        .iter()
        .map(|a| a.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ")
}
#[test]
fn calibrated_phase_zero_rows() {
    use VideoCodec::*;
    for (codec, seconds, mb, b, encoder) in [
        (H264, 10.0, 10, 7_695_592, "h264_videotoolbox"),
        (Hevc, 10.0, 10, 7_656_329, "hevc_videotoolbox"),
        (H264, 45.0, 50, 8_571_699, "h264_videotoolbox"),
        (Hevc, 45.0, 50, 8_527_966, "hevc_videotoolbox"),
        (H264, 45.0, 10, 1_619_166, "libx264"),
        (Hevc, 45.0, 10, 1_594_633, "hevc_videotoolbox"),
        (Av1, 10.0, 10, 6_831_801, "libsvtav1"),
        (Av1, 45.0, 10, 1_537_389, "libsvtav1"),
    ] {
        let p = plan_export(&media(), &settings(seconds, mb, codec), &caps()).unwrap();
        assert_eq!(p.estimate.encoder, encoder);
        assert_eq!(p.estimate.video_bps, Some(b));
        assert_eq!(p.estimate.audio_bps, [128000]);
        let flags = args(&p, p.passes);
        assert!(!flags.contains("maxrate") && !flags.contains("-crf") && !flags.contains("-q:v"));
        assert_eq!(
            flags.contains("-constant_bit_rate 1"),
            codec == Hevc && mb == 10 && seconds == 45.0
        );
    }
}
#[test]
fn exact_audio_thresholds_and_mute() {
    for (seconds, rate) in [(156.25, 128000), (156.250001, 96000), (210.0, 64000)] {
        let e =
            estimate_export(&media(), &settings(seconds, 10, VideoCodec::H264), &caps()).unwrap();
        assert_eq!(e.audio_bps, [rate]);
    }
    let mut s = settings(10.0, 10, VideoCodec::H264);
    s.audio = AudioSelection::Tracks {
        audio_indices: vec![0, 1],
        mix_down: false,
        sample_rate: MatchOr::MatchSource,
        channels: MatchOr::MatchSource,
        bitrate_kbps: None,
    };
    let p = plan_export(&media(), &s, &caps()).unwrap();
    assert_eq!(p.estimate.audio_bps, [128000, 48000]);
    assert!(args(&p, 1).contains("-map 0:a:0 -map 0:a:1"));
    assert!(args(&p, 1).contains("-ac:a:1 1 -ar:a:1 44100 -b:a:1 48000"));
    s.audio = AudioSelection::Mute;
    let muted = plan_export(&media(), &s, &caps()).unwrap();
    assert!(muted.estimate.audio_bps.is_empty());
    assert!(args(&muted, 1).contains("-an"));
    assert!(muted.estimate.overhead_bytes < p.estimate.overhead_bytes);
}
#[test]
fn blocked_and_advisory_estimates() {
    for (seconds, level) in [
        (10.0, ViabilityLevel::Green),
        (45.0, ViabilityLevel::Amber),
        (900.0, ViabilityLevel::Red),
    ] {
        let s = settings(seconds, 10, VideoCodec::H264);
        let e = estimate_export(&media(), &s, &caps()).unwrap();
        assert_eq!(e.viability, level);
        assert_eq!(
            plan_export(&media(), &s, &caps()).is_err(),
            level == ViabilityLevel::Red
        );
        if level != ViabilityLevel::Green {
            assert_eq!(e.suggestions.len(), 6);
            assert!(e.max_recommended_seconds.unwrap() < seconds);
        }
    }
    for mb in [0, u64::MAX] {
        assert!(plan_export(&media(), &settings(10.0, mb, VideoCodec::H264), &caps()).is_err());
    }
}
#[test]
fn backoff_and_fresh_cpu_budget() {
    let mut p = plan_export(&media(), &settings(10.0, 10, VideoCodec::H264), &caps()).unwrap();
    assert!(p.backoff(10_100_000, 0).is_err());
    assert!(p.backoff(10_100_000, 100001).is_err());
    p.backoff(10_100_000, 9_900_000).unwrap();
    assert_eq!(
        p.estimate.video_bps,
        Some(7_695_592 * 98 * 9_799_999 / 990_000_000)
    );
    p.use_software(&caps()).unwrap();
    assert_eq!(p.passes, 2);
    assert_eq!(p.estimate.video_bps, Some(9_815_807 * 8 * 99 / 1000));
    assert!(args(&p,1).ends_with("-passlogfile job -pix_fmt yuv420p -vf setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,format=yuv420p -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -an -f null -"));
    assert!(args(&p, 2).contains("-pass 2 -passlogfile job"));
}
#[test]
fn hevc_no_cbr_switches_to_cpu() {
    let mut c = caps();
    c.encoders.get_mut("hevc_videotoolbox").unwrap().cbr = false;
    let p = plan_export(&media(), &settings(45.0, 10, VideoCodec::Hevc), &c).unwrap();
    assert_eq!(p.estimate.encoder, "libx265");
    assert_eq!(p.passes, 2);
    assert!(args(&p, 1).contains("-x265-params pass=1:stats=job.stats"));
    assert!(args(&p, 2).contains("-x265-params pass=2:stats=job.stats"));
}
#[test]
fn matched_crop_and_nominal_fps() {
    let mut m = media();
    m.video.r_frame_rate = Rational {
        num: 60000,
        den: 1001,
    };
    let s = ExportSettings {
        crop: Some(CropRect {
            x: 13,
            y: 43,
            width: 5001,
            height: 511,
        }),
        ..Default::default()
    };
    let p = plan_export(&m, &s, &caps()).unwrap();
    assert_eq!(
        p.estimate.dimensions,
        Dimensions {
            width: 1908,
            height: 510
        }
    );
    let a = args(&p, 1);
    assert!(a.contains("crop=1908:510:12:42"));
    assert!(!a.contains("scale="));
    assert!(a.contains("-r 60000/1001"));
}
#[test]
fn prores_bypasses_size_and_hdr_is_never_relabelled() {
    let mut m = media();
    m.video.is_hdr = true;
    m.video.hdr_format = Some(HdrFormat::Hlg);
    let s = settings(45.0, 1, VideoCodec::ProRes);
    let p = plan_export(&m, &s, &caps()).unwrap();
    assert_eq!(p.container, ContainerFormat::Mov);
    assert!(p.estimate.target_bytes.is_none());
    assert!(args(&p, 1).contains("-profile:v standard"));
    assert!(args(&p, 1).contains("arib-std-b67"));
    let p = plan_export(&m, &Default::default(), &caps()).unwrap();
    assert!(!p.estimate.notes.is_empty());
    assert!(args(&p, 1).contains("intent=perceptual"));
    let mut c = caps();
    c.tone_map = ToneMapStrategy::Unavailable;
    assert!(plan_export(&m, &Default::default(), &c).is_err());
}
#[test]
fn quality_controls_and_bitrate_are_separate() {
    for (name, expected) in [
        ("h264_videotoolbox", "-q:v 75"),
        ("libx264", "-crf 18"),
        ("libx265", "-crf 22"),
        ("libsvtav1", "-crf 26"),
        ("hevc_nvenc", "-rc:v vbr -cq:v 19 -b:v 0"),
        ("av1_nvenc", "-rc:v vbr -cq:v 24 -b:v 0"),
        ("hevc_amf", "-rc:v cqp -qp_i 19 -qp_p 19"),
        ("av1_amf", "-rc:v cqp -qp_i 96 -qp_p 96 -qp_b 96"),
        ("h264_qsv", "-global_quality:v 19"),
        ("av1_vaapi", "-rc_mode:v CQP -global_quality:v 96"),
        ("hevc_vaapi", "-rc_mode:v CQP -qp:v 19"),
    ] {
        assert_eq!(quality_args(name, QualityStop::High).join(" "), expected);
    }
    let p = plan_export(
        &media(),
        &ExportSettings {
            container: ContainerFormat::Mkv,
            rate_control: RateControl::TargetBitrate { video_kbps: 5678 },
            ..Default::default()
        },
        &caps(),
    )
    .unwrap();
    assert!(args(&p, 1).contains("-b:v 5678000"));
    assert!(args(&p, 1).contains("-f matroska"));
    assert!(!args(&p, 1).contains("faststart"));
}
