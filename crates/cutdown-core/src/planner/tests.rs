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
        "libvpx-vp9",
        "prores_ks",
        "libopus",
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
            target_mb: mb as f64,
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
        (Vp9, 10.0, 10, 7_257_553, "libvpx-vp9"),
    ] {
        let p = plan_export(&media(), &settings(seconds, mb, codec), &caps()).unwrap();
        assert_eq!(p.estimate.encoder, encoder);
        assert_eq!(p.estimate.video_bps, Some(b));
        let audio = if codec == Vp9 { 96_000 } else { 128_000 };
        assert_eq!(p.estimate.audio_bps, [audio]);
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
        track_mode: AudioTrackMode::Explicit,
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
            // Fifteen minutes in 10 MB leaves no room for any video.
            let blocked = level == ViabilityLevel::Red;
            assert_eq!(e.fixes.is_empty(), blocked);
            assert_eq!(e.longest_fitting_seconds.is_some(), blocked);
            assert_eq!(e.smallest_limit_mb.is_some(), blocked);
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
    assert!(args(&p,1).ends_with("-passlogfile:v job -pix_fmt yuv420p -vf setsar=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,format=yuv420p -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -an -f null -"));
    assert!(args(&p, 2).contains("-pass:v 2 -passlogfile:v job"));
}
#[test]
fn late_video_extends_the_clip_and_keeps_its_place_in_transport_streams() {
    let mut m = media();
    m.duration_seconds = 5.0;
    m.video.duration_seconds = Some(4.0);
    m.video.start_offset_seconds = 1.0;
    let mut s = ExportSettings::default();
    let p = plan_export(&m, &s, &caps()).unwrap();
    assert_eq!(p.estimate.duration_seconds, 5.0);
    assert!(!args(&p, 1).contains("-itsoffset"));

    m.format = "mpegts".into();
    let command = |s: &ExportSettings, pass| args(&plan_export(&m, s, &caps()).unwrap(), pass);
    // The audio starts first, so FFmpeg already counts from there.
    assert!(!command(&s, 1).contains("-itsoffset"));
    s.rate_control = fit(10.0, true);
    assert!(command(&s, 1).contains("-itsoffset 1.000000 -ss 0.000000 -i"));
    assert!(!command(&s, 2).contains("-itsoffset"));
    s.audio = AudioSelection::Mute;
    s.trim_in = 0.25;
    for pass in [1, 2] {
        assert!(command(&s, pass).contains("-itsoffset 0.750000 -ss 0.250000 -i"));
    }
    s.trim_in = 1.0;
    assert!(!command(&s, 2).contains("-itsoffset"));
}
#[test]
fn full_range_hdr_is_converted_before_it_is_tagged() {
    let mut m = media();
    m.video.is_hdr = true;
    m.video.hdr_format = Some(HdrFormat::Pq);
    let s = ExportSettings {
        codec: VideoCodec::Hevc,
        hdr_handling: HdrHandling::PreserveHdr,
        ..Default::default()
    };
    let convert = "scale=in_range=pc:out_range=tv,setparams=range=tv:colorspace=bt2020nc";
    for (range, converted) in [(Some("pc"), true), (Some("tv"), false), (None, false)] {
        m.video.color_range = range.map(Into::into);
        let p = plan_export(&m, &s, &caps()).unwrap();
        assert_eq!(args(&p, 1).contains(convert), converted);
    }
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
fn cpu_reason_follows_the_encoder_decision() {
    let reason = |s: ExportSettings| estimate_export(&media(), &s, &caps()).unwrap().cpu_reason;
    let tight = settings(45.0, 10, VideoCodec::H264);
    assert_eq!(reason(tight.clone()).as_deref(), Some("Tight size limit"));
    let best = ExportSettings {
        rate_control: fit(10.0, true),
        ..tight
    };
    assert_eq!(reason(best.clone()).as_deref(), Some("Best quality"));
    let cpu = ExportSettings {
        hardware_acceleration: false,
        ..best
    };
    assert_eq!(reason(cpu).as_deref(), Some("Hardware acceleration off"));
    assert_eq!(
        reason(quality(VideoCodec::Hevc, QualityStop::MatchSource)).as_deref(),
        Some("Match source quality")
    );
    assert_eq!(
        reason(quality(VideoCodec::Av1, QualityStop::Balanced)).as_deref(),
        Some("No compatible hardware encoder")
    );
    assert!(reason(quality(VideoCodec::Hevc, QualityStop::Balanced)).is_none());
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
    assert!(args(&p, 1).contains("intent=perceptual"));
    let mut c = caps();
    c.tone_map = ToneMapStrategy::Unavailable;
    assert!(plan_export(&m, &Default::default(), &c).is_err());
}
const STOPS: [QualityStop; 4] = [
    QualityStop::Low,
    QualityStop::Balanced,
    QualityStop::High,
    QualityStop::NearLossless,
];
fn quality(codec: VideoCodec, stop: QualityStop) -> ExportSettings {
    ExportSettings {
        codec,
        rate_control: RateControl::Quality(stop),
        ..settings(10.0, 10, codec)
    }
}
#[test]
fn quality_estimates_are_ranges_scaled_by_codec() {
    let pixels = 1920.0 * 1080.0 * 60.0;
    for (codec, efficiency) in [
        (VideoCodec::H264, 1.0),
        (VideoCodec::Hevc, 0.75),
        (VideoCodec::Vp9, 0.6),
        (VideoCodec::Av1, 0.58),
    ] {
        for (stop, bpp) in STOPS.into_iter().zip([0.045, 0.095, 0.145, 0.27]) {
            let e = estimate_export(&media(), &quality(codec, stop), &caps()).unwrap();
            assert_eq!(e.video_bps, None);
            let video = pixels * bpp * efficiency * 10.0 / 8.0;
            let fixed = (e.overhead_bytes + e.audio_bps[0] * 10 / 8) as f64;
            for (actual, scale) in [
                (e.estimated_bytes, 1.0),
                (e.estimated_bytes_min.unwrap(), 0.65),
                (e.estimated_bytes_max.unwrap(), 1.45),
            ] {
                assert!((actual as f64 - (fixed + video * scale)).abs() < 4.0);
            }
        }
    }
}
#[test]
fn sharing_presets_have_distinct_estimates_even_with_a_shared_ceiling() {
    let presets = presets::built_in_presets();
    for bitrate in [12_180_000, 6_000_000] {
        let mut m = media();
        m.duration_seconds = 90.0;
        m.bitrate = Some(bitrate);
        let estimate = |name| {
            let preset = presets.iter().find(|p| p.name == name).unwrap();
            estimate_export(&m, &preset.settings, &caps()).unwrap()
        };
        let sharing = estimate("Everyday sharing");
        let smaller = estimate("Smaller MP4");
        assert_eq!(sharing.estimated_bytes_max, smaller.estimated_bytes_max);
        assert!(smaller.estimated_bytes < sharing.estimated_bytes);
        assert!(smaller.estimated_video_bps < sharing.estimated_video_bps);
        assert!(smaller.estimated_bytes >= smaller.estimated_bytes_min.unwrap());
        assert!(sharing.estimated_bytes_max.unwrap() <= bitrate * 90 / 8);
    }
}

#[test]
fn fixed_rate_estimates_have_no_range() {
    let bitrate = ExportSettings {
        rate_control: RateControl::TargetBitrate { video_kbps: 90_000 },
        ..settings(10.0, 10, VideoCodec::H264)
    };
    let mut m = media();
    m.bitrate = Some(4_000_000);
    for s in [
        settings(10.0, 10, VideoCodec::H264),
        bitrate,
        quality(VideoCodec::ProRes, QualityStop::High),
    ] {
        let e = estimate_export(&m, &s, &caps()).unwrap();
        assert!(e.estimated_bytes > 0);
        assert_eq!((e.estimated_bytes_min, e.estimated_bytes_max), (None, None));
        assert!(e.notes.is_empty());
    }
}
#[test]
fn quality_warns_when_it_would_outgrow_the_source() {
    let notes = |m: &MediaInfo, s: &ExportSettings| estimate_export(m, s, &caps()).unwrap().notes;
    let high = quality(VideoCodec::H264, QualityStop::High); // about 18 Mbps
    let mut m = media();
    assert_eq!(m.bitrate, None);
    assert!(notes(&m, &high).is_empty());
    m.bitrate = Some(9_900_000);
    assert_eq!(
        notes(&m, &high),
        [
            "This quality level may produce a larger file than your 9.9 Mbps source. Try Match source, or Fit to size below 12 MB to shrink it."
        ]
    );
    // Downscaling lowers the output rate below the source rate.
    let mut s = high.clone();
    s.resolution = Resolution::Custom(Dimensions {
        width: 1280,
        height: 720,
    });
    assert!(notes(&m, &s).is_empty());
    // A larger file is expected when upscaling.
    s.resolution = Resolution::Custom(Dimensions {
        width: 3840,
        height: 2160,
    });
    assert!(notes(&m, &s).is_empty());
    m.bitrate = Some(40_000_000);
    assert!(notes(&m, &high).is_empty());
    // Source audio doesn't count towards the video budget.
    m.bitrate = Some(17_000_000);
    assert!(notes(&m, &high).is_empty());
    m.audio_tracks[0].bitrate = Some(4_000_000);
    assert_eq!(notes(&m, &high).len(), 1);
}
#[test]
fn low_and_balanced_never_outgrow_the_source() {
    use VideoCodec::*;
    assert_eq!(
        ExportSettings::default().rate_control,
        RateControl::Quality(QualityStop::Balanced)
    );
    let mut m = media();
    for bitrate in [500_000, 1_270_000, 9_900_000, 20_000_000, 60_000_000] {
        m.bitrate = Some(bitrate);
        for codec in [H264, Hevc, Av1, Vp9] {
            for stop in [QualityStop::Low, QualityStop::Balanced] {
                let e = estimate_export(&m, &quality(codec, stop), &caps()).unwrap();
                let (min, max) = (
                    e.estimated_bytes_min.unwrap(),
                    e.estimated_bytes_max.unwrap(),
                );
                assert!(min < e.estimated_bytes && e.estimated_bytes <= max);
                assert!(max <= bitrate * 10 / 8, "{codec:?} {stop:?} {bitrate}");
                assert!(e.notes.is_empty());
            }
        }
    }
    // Raising the resolution or frame rate raises the cap with it.
    m.bitrate = Some(9_900_000);
    let cap = |s: &ExportSettings| plan_export(&m, s, &caps()).unwrap().quality_cap.unwrap();
    let mut s = quality(H264, QualityStop::Balanced);
    let matched = cap(&s);
    s.resolution = Resolution::Custom(Dimensions {
        width: 1280,
        height: 720,
    });
    assert_eq!(cap(&s), matched);
    s.resolution = Resolution::Custom(Dimensions {
        width: 3840,
        height: 2160,
    });
    assert!(cap(&s).abs_diff(matched * 4) < 8);
}
#[test]
fn slow_motion_counts_repeated_frames_when_deciding_to_cap_bitrate() {
    let mut m = media();
    m.bitrate = Some(30_000_000);
    let mut s = quality(VideoCodec::H264, QualityStop::Balanced);
    s.hardware_acceleration = false;
    assert!(plan_export(&m, &s, &caps()).unwrap().quality_cap.is_none());
    s.speed = 0.25;
    assert!(plan_export(&m, &s, &caps()).unwrap().quality_cap.is_some());
}

#[test]
fn quality_ranges_contain_the_measured_exports() {
    // Whole exports of real recordings used to calibrate quality ranges.
    for (width, height, fps, bitrate, seconds, stop, megabytes) in [
        (
            1920,
            1080,
            60,
            48_640_689,
            51.567,
            QualityStop::Balanced,
            83.7,
        ),
        (
            1920,
            1080,
            60,
            9_904_340,
            159.683,
            QualityStop::Balanced,
            176.0,
        ),
        (1920, 1080, 60, 9_904_340, 159.683, QualityStop::High, 414.0),
        (
            2420,
            1440,
            60,
            9_736_297,
            33.617,
            QualityStop::Balanced,
            7.1,
        ),
        (2420, 1440, 60, 9_736_297, 33.617, QualityStop::High, 22.5),
        (
            3896,
            2160,
            60,
            12_926_130,
            49.367,
            QualityStop::Balanced,
            8.3,
        ),
        (1504, 2050, 240, 30_639_032, 8.0, QualityStop::Balanced, 2.5),
    ] {
        let json = format!(
            r#"{{"format":{{"duration":"{seconds}","bit_rate":"{bitrate}"}},"streams":[
            {{"codec_type":"video","width":{width},"height":{height},"r_frame_rate":"{fps}/1"}}]}}"#
        );
        let m = parse_probe_json(Path::new("clip.mp4"), json.as_bytes()).unwrap();
        let s = ExportSettings {
            rate_control: RateControl::Quality(stop),
            ..Default::default()
        };
        let e = estimate_export(&m, &s, &caps()).unwrap();
        let range = e.estimated_bytes_min.unwrap()..=e.estimated_bytes_max.unwrap();
        let bytes = (megabytes * 1e6) as u64;
        assert!(range.contains(&bytes), "{bytes} outside {range:?}");
    }
}
#[test]
fn quality_cap_picks_an_encoder_that_can_hold_it() {
    use VideoCodec::*;
    let plan = |m: &MediaInfo, codec, stop, c: &HardwareCapabilities| {
        let p = plan_export(m, &quality(codec, stop), c).unwrap();
        (p.estimate.encoder.clone(), args(&p, 1))
    };
    let mut m = media();
    m.bitrate = Some(9_900_000);
    for (codec, encoder, crf) in [(H264, "libx264", "-crf 23"), (Hevc, "libx265", "-crf 27")] {
        let (name, flags) = plan(&m, codec, QualityStop::Balanced, &caps());
        assert_eq!(name, encoder);
        // 9.9 Mbps, less 3% and room for a one-second buffer.
        let rate = (9_900_000.0 - 128_000.0 - 19_353.0) * 0.97 * 10.0 / 11.0;
        let rate = rate as u64;
        let limit = flags.split("-maxrate:v ").nth(1).unwrap();
        let limit: u64 = limit.split(' ').next().unwrap().parse().unwrap();
        assert!(limit.abs_diff(rate) < 2_000, "{limit} {rate}");
        assert!(flags.contains(&format!("{crf} -maxrate:v {limit} -bufsize:v {limit}")));
        assert!(!flags.contains("-b:v"));
    }
    // SVT-AV1 looks far better with a bitrate than with a limited CRF.
    let (name, flags) = plan(&m, Av1, QualityStop::Balanced, &caps());
    assert_eq!(name, "libsvtav1");
    assert!(flags.contains("-b:v 7") && !flags.contains("-crf") && !flags.contains("maxrate"));
    // An explicit High stays on the hardware encoder, without a limit.
    let (name, flags) = plan(&m, H264, QualityStop::High, &caps());
    assert_eq!(name, "h264_videotoolbox");
    assert!(flags.contains("-q:v 58") && !flags.contains("maxrate"));
    // Other hardware falls back to a bitrate instead of moving to a slower CPU.
    let mut c = caps();
    let support = c.encoders.remove("h264_videotoolbox").unwrap();
    c.encoders.insert("h264_nvenc".into(), support);
    let (name, flags) = plan(&m, H264, QualityStop::Balanced, &c);
    assert_eq!(name, "h264_nvenc");
    assert!(flags.contains("-b:v 8") && !flags.contains("-cq"));
    // With plenty of source bitrate, or none reported, quality mode is unchanged.
    for bitrate in [Some(48_500_000), None] {
        m.bitrate = bitrate;
        let (name, flags) = plan(&m, H264, QualityStop::Balanced, &caps());
        assert_eq!(name, "h264_videotoolbox");
        assert!(flags.contains("-q:v 48") && !flags.contains("maxrate"));
    }
}
#[test]
fn bloat_warning_only_suggests_what_fits_the_source() {
    let mut m = media();
    // 64 kbps of audio in a 100 kbps source: new 128 kbps audio alone is larger.
    m.bitrate = Some(100_000);
    m.audio_tracks.truncate(1);
    m.audio_tracks[0].bitrate = Some(64_000);
    for stop in STOPS.into_iter().chain([QualityStop::MatchSource]) {
        let e = estimate_export(&m, &quality(VideoCodec::H264, stop), &caps()).unwrap();
        assert_eq!(e.notes.len(), 1);
        for other in ["Match source", "Balanced", "Low"] {
            assert!(!e.notes[0].contains(other));
        }
        assert!(e.notes[0].contains("Try Fit to size below 0.1 MB"));
    }
}
#[test]
fn fit_stops_where_bitrate_stops_helping() {
    let mut m = media();
    m.audio_tracks.truncate(1);
    m.bitrate = Some(9_500_000);
    let crop = Some(CropRect {
        x: 656,
        y: 0,
        width: 608,
        height: 1080,
    });
    // The two cases from issue 17. Both used to fill the limit.
    for (seconds, mb, limit_mb) in [(12.0, 50, 14.0), (5.7, 10, 6.8), (6.35, 10, 7.5)] {
        let s = ExportSettings {
            crop,
            ..settings(seconds, mb, VideoCodec::H264)
        };
        let p = plan_export(&m, &s, &caps()).unwrap();
        // Three times the source, for the 608 of 1920 columns that remain.
        assert_eq!(p.estimate.video_bps, Some(9_025_000));
        assert!((p.estimate.estimated_bytes as f64) < limit_mb * 1e6);
        assert_eq!(p.estimate.viability, ViabilityLevel::Green);
        // The CPU fallback keeps the ceiling too.
        let mut cpu = p.clone();
        cpu.use_software(&caps()).unwrap();
        assert_eq!(cpu.estimate.video_bps, Some(9_025_000));
    }
    let bps = |m: &MediaInfo, s: &ExportSettings| {
        plan_export(m, s, &caps())
            .unwrap()
            .estimate
            .video_bps
            .unwrap()
    };
    let roomy = |codec| settings(10.0, 500, codec);
    assert_eq!(bps(&m, &roomy(VideoCodec::H264)), 28_500_000);
    assert_eq!(bps(&m, &roomy(VideoCodec::Hevc)), 28_500_000);
    assert_eq!(bps(&m, &roomy(VideoCodec::Av1)), 19_000_000);
    assert_eq!(bps(&m, &roomy(VideoCodec::Vp9)), 19_000_000);
    let mut s = roomy(VideoCodec::H264);
    s.fps = Fps::Custom(Rational { num: 30, den: 1 });
    assert_eq!(bps(&m, &s), 14_250_000);
    s.fps = Fps::MatchSource;
    s.resolution = Resolution::Custom(Dimensions {
        width: 1280,
        height: 720,
    });
    // Resizing keeps more than its 44% share of the pixels.
    assert!((15_000_000..16_000_000).contains(&bps(&m, &s)));
    // A high-bitrate original needs no multiple at all.
    m.bitrate = Some(48_500_000);
    assert_eq!(bps(&m, &roomy(VideoCodec::H264)), 48_500_000);
}
#[test]
fn fit_ceiling_leaves_tight_limits_and_unknown_sources_alone() {
    use VideoCodec::*;
    let plain = media();
    let mut known = media();
    known.bitrate = Some(9_500_000);
    let mut contradictory = media();
    contradictory.bitrate = Some(4_000_000);
    contradictory.audio_tracks[0].bitrate = Some(4_000_000);
    for codec in [H264, Hevc, Av1, Vp9] {
        for (seconds, mb) in [(10.0, 10), (45.0, 10), (45.0, 50), (900.0, 10)] {
            let s = settings(seconds, mb, codec);
            let before = estimate_export(&plain, &s, &caps()).unwrap();
            let after = estimate_export(&known, &s, &caps()).unwrap();
            assert_eq!(before.video_bps, after.video_bps);
            assert_eq!(before.viability, after.viability);
            assert_eq!(before.encoder, after.encoder);
            assert_eq!(before.fixes, after.fixes);
            assert_eq!(before.notes, after.notes);
        }
        let s = settings(10.0, 500, codec);
        let budget = estimate_export(&plain, &s, &caps()).unwrap();
        let fallback = estimate_export(&contradictory, &s, &caps()).unwrap();
        assert!(budget.video_bps.unwrap() > 300_000_000);
        assert_eq!(budget.video_bps, fallback.video_bps);
        assert_eq!(budget.estimated_bytes, fallback.estimated_bytes);
    }
    // A tiny source must not push a roomy limit into the blocked range.
    known.bitrate = Some(100_000);
    let mut p = plan_export(&known, &settings(10.0, 50, H264), &caps()).unwrap();
    assert_eq!(p.estimate.viability, ViabilityLevel::Green);
    assert_eq!(p.estimate.video_bps, Some(2_488_320)); // 0.02 bits per pixel
    p.use_software(&caps()).unwrap();
}
#[test]
fn fit_ceiling_uses_the_real_rate_of_variable_frame_rate_sources() {
    let mut m = media();
    m.audio_tracks.truncate(1);
    m.bitrate = Some(10_000_000);
    m.video.r_frame_rate = Rational { num: 240, den: 1 };
    m.video.avg_frame_rate = Rational { num: 50, den: 1 };
    let mut s = settings(10.0, 500, VideoCodec::H264);
    let bps = |s: &ExportSettings| {
        plan_export(&m, s, &caps())
            .unwrap()
            .estimate
            .video_bps
            .unwrap()
    };
    assert_eq!(bps(&s), 30_000_000);
    s.fps = Fps::Custom(Rational { num: 25, den: 1 });
    assert_eq!(bps(&s), 15_000_000);
}
#[test]
fn quality_controls_and_bitrate_are_separate() {
    for (name, expected) in [
        ("h264_videotoolbox", "-q:v 58"),
        ("hevc_videotoolbox", "-q:v 58"),
        ("libx264", "-crf 18"),
        ("libx265", "-crf 22"),
        ("libsvtav1", "-crf 26"),
        ("libvpx-vp9", "-crf 29"),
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
    for name in ["h264_videotoolbox", "hevc_videotoolbox"] {
        for (stop, q) in STOPS.into_iter().zip([35, 48, 58, 70]) {
            assert_eq!(quality_args(name, stop), ["-q:v", &q.to_string()]);
        }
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

#[test]
fn first_all_and_legacy_explicit_audio_resolve_per_clip() {
    let template = ExportSettings::default();
    let mut m = media();
    let track = m.audio_tracks[0].clone();
    for count in [0, 1, 3] {
        m.audio_tracks.resize(count, track.clone());
        let plan = plan_export(&m, &template, &caps()).unwrap();
        assert_eq!(plan.audio.len(), count.min(1));
        if count > 0 {
            assert_eq!(plan.audio[0].indices, [0]);
        }
    }
    let mut s = template;
    s.audio=serde_json::from_str(r#"{"tracks":{"audioIndices":[2],"mixDown":false,"sampleRate":"matchSource","channels":"matchSource","bitrateKbps":null}}"#).unwrap();
    assert_eq!(plan_export(&m, &s, &caps()).unwrap().audio[0].indices, [2]);
    if let AudioSelection::Tracks { track_mode, .. } = &mut s.audio {
        assert_eq!(*track_mode, AudioTrackMode::Explicit);
        *track_mode = AudioTrackMode::All;
    }
    assert_eq!(plan_export(&m, &s, &caps()).unwrap().audio.len(), 3);
}

#[test]
fn aac_normalizes_rate_channels_and_keeps_stronger_mix_bitrate() {
    let mut m = media();
    m.audio_tracks[0].channels = 8;
    m.audio_tracks[0].bitrate = Some(192000);
    let mut s = settings(10.0, 10, VideoCodec::H264);
    for (input, expected) in [(96000, 48000), (45000, 44100), (32000, 32000)] {
        m.audio_tracks[0].sample_rate = input;
        let p = plan_export(&m, &s, &caps()).unwrap();
        assert_eq!((p.audio[0].rate, p.audio[0].channels), (expected, 2));
    }
    if let AudioSelection::Tracks { track_mode, .. } = &mut s.audio {
        *track_mode = AudioTrackMode::All;
    }
    let p = plan_export(&m, &s, &caps()).unwrap();
    assert_eq!(p.audio[0].indices, [0, 1]);
    assert_eq!(p.estimate.audio_bps, [128000]);
}

#[test]
fn decimal_limits_and_trim_validation() {
    let mut m = media();
    m.video.duration_seconds = Some(1.0);
    let mut s = settings(1.0, 1, VideoCodec::H264);
    for target_mb in [
        0.0,
        -0.5,
        0.099999,
        f64::INFINITY,
        f64::NAN,
        0.1,
        1.23456789,
    ] {
        s.rate_control = RateControl::FitToSize {
            target_mb,
            max_quality: false,
        };
        let estimate = estimate_export(&m, &s, &caps());
        if target_mb == 0.1 || target_mb == 1.23456789 {
            assert_eq!(
                estimate.unwrap().target_bytes,
                Some(if target_mb == 0.1 { 100000 } else { 1234567 })
            );
        } else {
            assert!(estimate.is_err());
        }
    }
    for end in [f64::NAN, f64::INFINITY, m.duration_seconds + 0.000002] {
        s.trim_out = Some(end);
        assert!(plan_export(&m, &s, &caps()).is_err());
    }
}

#[test]
fn rotated_anamorphic_crop_uses_source_coordinates() {
    let m=parse_probe_json(Path::new("clip"),br#"{"streams":[{"codec_type":"video","width":720,"height":480,"sample_aspect_ratio":"4:3","duration":"2","r_frame_rate":"24/1","side_data_list":[{"rotation":90}]}]}"#).unwrap();
    assert_eq!((m.video.crop_width, m.video.crop_height), (480, 720));
    assert_eq!((m.video.display_width, m.video.display_height), (480, 960));
    let s = ExportSettings {
        crop: Some(CropRect {
            x: 0,
            y: 0,
            width: 480,
            height: 360,
        }),
        ..Default::default()
    };
    let p = plan_export(&m, &s, &caps()).unwrap();
    assert_eq!(
        p.estimate.dimensions,
        Dimensions {
            width: 480,
            height: 480
        }
    );
    assert!(args(&p, 1).contains("crop=480:360:0:0,scale=480:480:flags=lanczos,setsar=1"));
}

#[test]
fn partial_sdr_metadata_only_defaults_unknown_tags() {
    let mut m = media();
    m.video.color_primaries = Some("unknown".into());
    m.video.color_transfer = Some("smpte170m".into());
    let p = plan_export(&m, &Default::default(), &caps()).unwrap();
    assert!(args(&p, 1).contains("colorspace=all=bt709:range=tv:ispace=bt709:iprimaries=bt709,"));
}

#[test]
fn custom_estimates_budget_for_the_floor_without_changing_the_request() {
    use VideoCodec::*;
    for (codec, width, height, fps, floor) in [
        (Hevc, 1920, 1080, 60, 622_080),
        (Hevc, 1920, 1080, 30, 311_040),
        (Hevc, 1280, 720, 60, 276_480),
        (H264, 1920, 1080, 60, 995_328),
        (Av1, 640, 360, 24, 96_000),
        (Vp9, 640, 360, 24, 120_000),
    ] {
        for video_kbps in [50, 100, 1_000] {
            let s = ExportSettings {
                trim_out: Some(90.0),
                codec,
                resolution: Resolution::Custom(Dimensions { width, height }),
                fps: Fps::Custom(Rational { num: fps, den: 1 }),
                rate_control: RateControl::TargetBitrate { video_kbps },
                ..Default::default()
            };
            let p = plan_export(&media(), &s, &caps()).unwrap();
            let e = &p.estimate;
            let requested = u64::from(video_kbps) * 1000;
            assert_eq!(e.video_bps, Some(requested));
            assert_eq!(e.estimated_video_bps, requested.max(floor));
            assert_eq!(
                e.estimated_bytes,
                (requested.max(floor) + e.audio_bps[0]) * 90 / 8 + e.overhead_bytes
            );
            if requested < floor {
                assert_eq!(e.viability, ViabilityLevel::Amber);
                assert!(e.fixes.is_empty());
                assert!(e.estimated_video_bps > requested);
            }
        }
    }
}

#[test]
fn low_target_bitrate_warns_without_blocking() {
    for (video_kbps, level) in [
        (300, ViabilityLevel::Amber),
        (50_000, ViabilityLevel::Green),
    ] {
        let plan = plan_export(
            &media(),
            &ExportSettings {
                rate_control: RateControl::TargetBitrate { video_kbps },
                ..Default::default()
            },
            &caps(),
        )
        .unwrap();
        assert_eq!(plan.estimate.viability, level);
    }
}

#[test]
fn preview_keeps_full_budget_and_obeys_trim_edges() {
    let mut s = settings(12., 5, VideoCodec::H264);
    s.trim_in = 2.;
    s.hardware_acceleration = false;
    let plan = plan_export(&media(), &s, &caps()).unwrap();
    let (window, offset_us) = plan.clone().quality_window(6.).unwrap();
    assert_eq!(window.estimate.video_bps, plan.estimate.video_bps);
    assert_eq!(
        (window.start_us, window.duration_us, offset_us),
        (4_250_000, 2_000_000, 1_750_000)
    );
    assert_eq!(plan.clone().quality_window(2.).unwrap().1, 0);
    assert_eq!(
        plan.clone().quality_window(11.9).unwrap().0.start_us,
        10_000_000
    );
    assert!(plan.clone().quality_window(1.999999).is_err());
    assert!(plan.clone().quality_window(12.000001).is_err());
    assert!(plan.quality_window(f64::NAN).is_err());
}

#[test]
fn quality_window_on_out_samples_the_last_included_frame() {
    for (start, end) in [(2., 12.), (11.75, 12.), (0., 1200.)] {
        let settings = ExportSettings {
            trim_in: start,
            trim_out: (end < 1200.).then_some(end),
            ..Default::default()
        };
        let plan = plan_export(&media(), &settings, &caps()).unwrap();
        let (window, offset_us) = plan.quality_window(end).unwrap();
        assert_eq!(window.start_us + window.duration_us, (end * 1e6) as u64);
        assert_eq!(offset_us, window.duration_us - 1);
    }
}

#[test]
fn atempo_stages_stay_between_half_and_double() {
    for (speed, expected) in [
        (0.25, "atempo=0.5,atempo=0.5"),
        (0.4, "atempo=0.5,atempo=0.8"),
        (0.5, "atempo=0.5"),
        (0.75, "atempo=0.75"),
        (1.0, ""),
        (1.75, "atempo=1.75"),
        (2.0, "atempo=2"),
        (3.0, "atempo=2,atempo=1.5"),
        (4.0, "atempo=2,atempo=2"),
        (8.0, "atempo=2,atempo=2,atempo=2"),
    ] {
        assert_eq!(command::atempo_chain(speed).join(","), expected);
    }
    for step in 25..=800 {
        let speed = f64::from(step) / 100.0;
        let stages: Vec<f64> = command::atempo_chain(speed)
            .iter()
            .map(|stage| stage.strip_prefix("atempo=").unwrap().parse().unwrap())
            .collect();
        assert!(stages.iter().all(|stage| (0.5..=2.0).contains(stage)));
        assert!((stages.iter().product::<f64>() - speed).abs() < 1e-5);
    }
}

#[test]
fn invalid_speeds_are_sanitized() {
    for (speed, expected) in [
        (f64::NAN, 1.0),
        (f64::INFINITY, 1.0),
        (0.0, 1.0),
        (-2.0, 1.0),
        (1.00001, 1.0),
        (0.1, 0.25),
        (20.0, 8.0),
        (1.75, 1.75),
    ] {
        let s = ExportSettings {
            speed,
            trim_out: Some(10.0),
            ..Default::default()
        };
        let e = estimate_export(&media(), &s, &caps()).unwrap();
        assert_eq!(e.speed, expected);
        assert!((e.duration_seconds - 10.0 / expected).abs() < 1e-6);
    }
}

#[test]
fn speed_changes_the_output_length_and_both_filter_graphs() {
    let plan = |speed, mix_down| {
        let s = ExportSettings {
            trim_in: 1.0,
            trim_out: Some(3.0),
            speed,
            audio: AudioSelection::Tracks {
                audio_indices: vec![0, 1],
                track_mode: AudioTrackMode::Explicit,
                mix_down,
                sample_rate: MatchOr::MatchSource,
                channels: MatchOr::MatchSource,
                bitrate_kbps: None,
            },
            ..Default::default()
        };
        args(&plan_export(&media(), &s, &caps()).unwrap(), 1)
    };
    let normal = plan(1.0, false);
    assert!(normal.contains("-ss 1.000000 -i /clip #1.mkv -t 2.000000 "));
    assert!(!normal.contains("setpts") && !normal.contains("atempo"));

    for mix_down in [false, true] {
        let fast = plan(2.0, mix_down);
        assert!(fast.contains("-ss 1.000000 -i /clip #1.mkv -t 1.000000 "));
        assert!(fast.contains("-vf settb=1/1000000,setpts=PTS/2+833,fps=60/1,setsar=1"));
        let audio = "aresample=async=1:first_pts=0,atempo=2,apad,atrim=duration=1.000000";
        assert_eq!(fast.matches(audio).count(), if mix_down { 1 } else { 2 });

        let slow = plan(0.25, mix_down);
        assert!(slow.contains("-ss 1.000000 -i /clip #1.mkv -t 8.000000 "));
        assert!(
            slow.contains("setpts=PTS/0.25,fps=60/1,tpad=stop_mode=clone:stop_duration=66667us,")
        );
        assert!(slow.contains("atempo=0.5,atempo=0.5,apad,atrim=duration=8.000000"));
    }
}

#[test]
fn size_limits_follow_the_exported_length() {
    let budget = |speed, codec| {
        let s = ExportSettings {
            speed,
            ..settings(45.0, 50, codec)
        };
        let e = estimate_export(&media(), &s, &caps()).unwrap();
        (e.video_bps.unwrap() as f64, e)
    };
    for codec in [VideoCodec::H264, VideoCodec::Hevc, VideoCodec::Vp9] {
        let (normal, e) = budget(1.0, codec);
        assert_eq!(e.duration_seconds, 45.0);
        for speed in [0.5, 2.0, 4.0] {
            let (bps, e) = budget(speed, codec);
            assert_eq!(e.duration_seconds, 45.0 / speed);
            let ratio = bps / normal / speed;
            assert!((0.97..1.05).contains(&ratio), "{codec:?} {speed}: {ratio}");
            assert!(e.estimated_bytes < 50_000_000);
        }
    }
    // A clip that is too long at normal speed can fit when it is sped up.
    let long = settings(360.0, 10, VideoCodec::H264);
    let blocked = estimate_export(&media(), &long, &caps()).unwrap();
    assert_eq!(blocked.viability, ViabilityLevel::Red);
    let fast = ExportSettings { speed: 8.0, ..long };
    let fast = estimate_export(&media(), &fast, &caps()).unwrap();
    assert_ne!(fast.viability, ViabilityLevel::Red);
}

#[test]
fn longest_fitting_trim_counts_source_seconds() {
    let trim = |speed| {
        let s = ExportSettings {
            speed,
            ..settings(1200.0, 10, VideoCodec::H264)
        };
        let e = estimate_export(&media(), &s, &caps()).unwrap();
        assert_eq!(e.viability, ViabilityLevel::Red, "{speed}");
        e.longest_fitting_seconds.unwrap()
    };
    assert!((trim(0.5) - trim(1.0) / 2.0).abs() <= 1.0);
}

#[test]
fn estimates_scale_with_the_exported_length() {
    let bytes = |rate_control, codec, speed| {
        let s = ExportSettings {
            speed,
            codec,
            rate_control,
            trim_out: Some(60.0),
            ..Default::default()
        };
        let e = estimate_export(&media(), &s, &caps()).unwrap();
        e.estimated_bytes as f64
    };
    let custom = RateControl::TargetBitrate { video_kbps: 8000 };
    let quality = RateControl::Quality(QualityStop::High);
    for (rate_control, codec, speed, expected) in [
        (custom, VideoCodec::H264, 2.0, 0.5),
        (custom, VideoCodec::H264, 0.5, 2.0),
        (quality, VideoCodec::H264, 2.0, 0.5),
        // Repeated frames are nearly free, except in ProRes.
        (quality, VideoCodec::H264, 0.5, 1.0),
        (quality, VideoCodec::ProRes, 2.0, 0.5),
        (quality, VideoCodec::ProRes, 0.5, 2.0),
    ] {
        let ratio = bytes(rate_control, codec, speed) / bytes(rate_control, codec, 1.0);
        let what = format!("{codec:?} {speed}: {ratio}");
        assert!((ratio / expected - 1.0).abs() < 0.03, "{what}");
    }
}

#[test]
fn capped_quality_keeps_to_the_bytes_of_its_part_of_the_source() {
    let mut m = media();
    m.audio_tracks.clear();
    m.bitrate = Some(3_000_000);
    let part = 3_000_000.0 * 60.0 / 8.0;
    for stop in [
        QualityStop::Low,
        QualityStop::Balanced,
        QualityStop::MatchSource,
    ] {
        for speed in [0.25, 0.5, 1.0, 2.0, 8.0] {
            let s = ExportSettings {
                speed,
                trim_out: Some(60.0),
                rate_control: RateControl::Quality(stop),
                hardware_acceleration: false,
                ..Default::default()
            };
            let e = estimate_export(&m, &s, &caps()).unwrap();
            let max = e.estimated_bytes_max.unwrap() as f64;
            assert!(max <= part, "{stop:?} at {speed}: {max} of {part}");
        }
    }
}

#[test]
fn preview_window_covers_two_output_seconds_at_any_speed() {
    for (speed, start, source, offset) in [
        (2.0, 2_500_000, 4_000_000, 3_500_000),
        (0.5, 5_125_000, 1_000_000, 875_000),
    ] {
        let s = ExportSettings {
            speed,
            trim_in: 2.0,
            hardware_acceleration: false,
            ..settings(12.0, 5, VideoCodec::H264)
        };
        let plan = plan_export(&media(), &s, &caps()).unwrap();
        let (window, offset_us) = plan.clone().quality_window(6.0).unwrap();
        assert_eq!(window.estimate.video_bps, plan.estimate.video_bps);
        assert_eq!(
            (
                window.start_us,
                window.source_us,
                window.duration_us,
                offset_us
            ),
            (start, source, 2_000_000, offset)
        );
        let (last, offset_us) = plan.quality_window(12.0).unwrap();
        assert_eq!(last.start_us + last.source_us, 12_000_000);
        assert_eq!(offset_us, last.source_us - 1);
    }
}

fn webm(codec: VideoCodec, rate_control: RateControl) -> ExportSettings {
    ExportSettings {
        codec,
        container: ContainerFormat::Webm,
        rate_control,
        trim_out: Some(10.0),
        ..Default::default()
    }
}
fn fit(target_mb: f64, max_quality: bool) -> RateControl {
    RateControl::FitToSize {
        target_mb,
        max_quality,
    }
}

#[test]
fn container_codecs_match_the_picker_in_order() {
    use ContainerFormat::*;
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/fixtures/formats.json")).unwrap();
    for container in [Mp4, Webm, Mov, Mkv] {
        assert_eq!(
            serde_json::to_value(container.codecs()).unwrap(),
            fixture["codecs"][container.extension()]
        );
    }
}

#[test]
fn incompatible_containers_fall_back_to_the_codec_default() {
    use ContainerFormat::*;
    use VideoCodec::*;
    for (codec, expected) in [
        // Requested: MP4, MKV, MOV, WebM
        (H264, [Mp4, Mkv, Mov, Mp4]),
        (Hevc, [Mp4, Mkv, Mov, Mp4]),
        (Av1, [Mp4, Mkv, Mp4, Webm]),
        (Vp9, [Webm, Mkv, Webm, Webm]),
        (ProRes, [Mov, Mov, Mov, Mov]),
    ] {
        for (container, expected) in [Mp4, Mkv, Mov, Webm].into_iter().zip(expected) {
            let s = ExportSettings {
                codec,
                container,
                ..Default::default()
            };
            let plan = plan_export(&media(), &s, &caps()).unwrap();
            assert_eq!(plan.container, expected, "{codec:?} in {container:?}");
            let flags = args(&plan, plan.passes);
            assert_eq!(flags.contains("-f webm"), expected == Webm);
            assert_eq!(flags.contains("-c:a libopus"), expected == Webm);
            assert_eq!(flags.contains("-c:a aac"), expected != Webm);
            assert_eq!(flags.contains("faststart"), matches!(expected, Mp4 | Mov));
        }
    }
    let json = serde_json::to_string(&webm(Vp9, Default::default())).unwrap();
    assert!(json.contains(r#""codec":"vp9","container":"webm""#));
}

#[test]
fn vp9_rate_control_flags() {
    use VideoCodec::Vp9;
    let mut m = media();
    let plan = |m: &MediaInfo, rate| plan_export(m, &webm(Vp9, rate), &caps()).unwrap();
    let base = "-c:v libvpx-vp9 -deadline good -cpu-used";
    // An unlimited CRF needs an explicit zero bitrate.
    for (stop, crf) in STOPS.into_iter().zip([44, 36, 29, 18]) {
        let p = plan(&m, RateControl::Quality(stop));
        assert_eq!(p.passes, 1);
        assert!(args(&p, 1).contains(&format!("{base} 4 -row-mt 1 -crf {crf} -b:v 0 -pix_fmt")));
    }
    // A compressed source limits Low and Balanced, which takes two passes.
    m.bitrate = Some(5_000_000);
    for (stop, crf) in [(QualityStop::Low, 44), (QualityStop::Balanced, 36)] {
        let p = plan(&m, RateControl::Quality(stop));
        let cap = p.quality_cap.unwrap();
        assert!(cap < 4_500_000);
        for pass in [1, 2] {
            let limited = format!(
                "4 -row-mt 1 -crf {crf} -b:v {cap} -pass:v {pass} -passlogfile:v job -pix_fmt"
            );
            assert!(args(&p, pass).contains(&limited));
        }
        assert!(!args(&p, 2).contains("maxrate"));
    }
    let p = plan(&m, RateControl::Quality(QualityStop::High));
    assert_eq!((p.passes, p.quality_cap), (1, None));
    m.bitrate = None;
    for rate in [
        fit(10.0, false),
        fit(10.0, true),
        RateControl::TargetBitrate { video_kbps: 5000 },
    ] {
        let p = plan(&m, rate);
        assert_eq!(p.passes, 2);
        assert!(!p.is_hardware());
        let bps = p.estimate.video_bps.unwrap();
        let flags = args(&p, 2);
        assert!(flags.contains(&format!("{base} 2 -row-mt 1 -b:v {bps} -pass:v 2")));
        assert!(!flags.contains("-crf"));
        assert!(args(&p, 1).ends_with("-an -f null -"));
    }
}

#[test]
fn vp9_tight_limits_warn_and_block() {
    let estimate = |seconds| {
        let s = ExportSettings {
            trim_out: Some(seconds),
            ..webm(VideoCodec::Vp9, fit(10.0, false))
        };
        estimate_export(&media(), &s, &caps()).unwrap()
    };
    assert_eq!(estimate(45.0).viability, ViabilityLevel::Amber);
    assert_eq!(estimate(900.0).viability, ViabilityLevel::Red);
}

#[test]
fn webm_keeps_hdr_in_ten_bits() {
    let mut m = media();
    m.video.is_hdr = true;
    m.video.hdr_format = Some(HdrFormat::Pq);
    let p = plan_export(&m, &webm(VideoCodec::Vp9, Default::default()), &caps()).unwrap();
    assert!(p.preserve_hdr);
    let flags = args(&p, 1);
    assert!(flags.contains("-pix_fmt yuv420p10le") && flags.contains("smpte2084"));
}

#[test]
fn opus_normalizes_rate_channels_and_bitrate() {
    let mut m = media();
    m.audio_tracks.truncate(1);
    let mut s = webm(VideoCodec::Vp9, Default::default());
    for (input, expected) in [
        (8000, 8000),
        (11025, 12000),
        (22050, 24000),
        (32000, 48000),
        (44100, 48000),
        (96000, 48000),
    ] {
        m.audio_tracks[0].sample_rate = input;
        let p = plan_export(&m, &s, &caps()).unwrap();
        assert_eq!(p.audio[0].rate, expected);
        assert!(args(&p, 1).contains(&format!("-ar {expected} ")));
    }
    for (input, channels, bps) in [
        (1, 1, 64_000),
        (2, 2, 96_000),
        (3, 2, 96_000),
        (4, 2, 96_000),
        (6, 6, 240_000),
        (8, 2, 96_000),
    ] {
        m.audio_tracks[0].channels = input;
        let p = plan_export(&m, &s, &caps()).unwrap();
        assert_eq!((p.audio[0].channels, p.audio[0].bps), (channels, bps));
    }
    m.audio_tracks[0].channels = 1;
    for (kbps, bps) in [(1, 6_000), (160, 160_000), (900, 256_000)] {
        if let AudioSelection::Tracks { bitrate_kbps, .. } = &mut s.audio {
            *bitrate_kbps = Some(kbps);
        }
        assert_eq!(
            plan_export(&m, &s, &caps()).unwrap().audio[0].bps,
            bps,
            "{kbps} kbps"
        );
    }
    if let AudioSelection::Tracks { bitrate_kbps, .. } = &mut s.audio {
        *bitrate_kbps = Some(0);
    }
    assert!(plan_export(&m, &s, &caps()).is_err());
}

#[test]
fn opus_routing_mute_and_size_steps() {
    let mut m = media();
    m.audio_tracks[0].bitrate = Some(160_000);
    let mut s = webm(VideoCodec::Av1, fit(10.0, false));
    let select = |mix_down| AudioSelection::Tracks {
        audio_indices: vec![0, 1],
        track_mode: AudioTrackMode::Explicit,
        mix_down,
        sample_rate: MatchOr::MatchSource,
        channels: MatchOr::MatchSource,
        bitrate_kbps: None,
    };
    s.audio = select(true);
    let p = plan_export(&m, &s, &caps()).unwrap();
    assert_eq!(p.estimate.audio_bps, [96_000]);
    let flags = args(&p, 1);
    assert!(flags.contains("normalize=0,alimiter=limit=0.80") && flags.contains("-map [trimmed]"));
    // The encoder delay comes off the tail so the streams end together.
    assert!(flags.contains("atrim=duration=9.993500"));
    assert!(flags.contains("-c:a libopus -vbr:a constrained -ac 2 -ar 48000 -b:a 96000"));
    s.audio = select(false);
    let p = plan_export(&m, &s, &caps()).unwrap();
    // The second track is a 48 kbps source. Never raise it.
    assert_eq!(p.estimate.audio_bps, [96_000, 48_000]);
    let flags = args(&p, 1);
    assert!(flags.contains("-ac:a:1 1 -ar:a:1 48000 -b:a:1 48000"));
    // Less audio bitrate once it would take over a quarter of the limit.
    s.audio = AudioSelection::default();
    for (seconds, bps) in [(200.0, 96_000), (250.0, 64_000), (400.0, 48_000)] {
        s.trim_out = Some(seconds);
        let e = estimate_export(&m, &s, &caps()).unwrap();
        assert_eq!(e.audio_bps, [bps], "{seconds} s");
    }
    s.trim_out = Some(10.0);
    // Without libopus only a silent WebM works.
    let mut c = caps();
    c.encoders.remove("libopus");
    let error = plan_export(&m, &s, &c).unwrap_err();
    assert!(error.summary.contains("Opus"));
    s.audio = AudioSelection::Mute;
    let flags = args(&plan_export(&m, &s, &c).unwrap(), 1);
    assert!(flags.contains("-an") && !flags.contains("opus"));
}

mod fixes;
mod gif;
mod match_source;
