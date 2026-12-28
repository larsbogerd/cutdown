use super::*;
use QualityStop::MatchSource;
use VideoCodec::*;

fn clip(bitrate: Option<u64>) -> MediaInfo {
    let mut m = media();
    m.audio_tracks.truncate(1);
    m.bitrate = bitrate;
    m
}
fn plan(m: &MediaInfo, s: &ExportSettings, c: &HardwareCapabilities) -> ExportPlan {
    plan_export(m, s, c).unwrap()
}
fn without(names: &[&str]) -> HardwareCapabilities {
    let mut c = caps();
    c.encoders.retain(|name, _| !names.contains(&name.as_str()));
    c
}
fn bytes_of(m: &MediaInfo) -> u64 {
    m.bitrate.unwrap() * 10 / 8
}

#[test]
fn compressed_sources_use_a_limited_crf_on_the_cpu() {
    let m = clip(Some(9_500_000));
    for (codec, encoder, crf) in [
        (H264, "libx264", "-preset medium -crf 18"),
        (Hevc, "libx265", "-preset superfast"),
        (Vp9, "libvpx-vp9", "-crf 29 -b:v"),
        (Av1, "libsvtav1", "-preset 8 -b:v"),
    ] {
        let p = plan(&m, &quality(codec, MatchSource), &caps());
        let e = &p.estimate;
        assert_eq!(e.encoder, encoder);
        let flags = args(&p, p.passes);
        assert!(flags.contains(crf), "{flags}");
        assert_eq!(p.passes, if codec == Vp9 { 2 } else { 1 });
        // 97% of the video, and never more than the whole source.
        let limit = e.max_video_bps.unwrap();
        assert!((9_000_000..=9_215_000).contains(&limit), "{limit}");
        assert!(e.estimated_bytes_max.unwrap() <= bytes_of(&m));
        assert_eq!(e.video_bps, None);
        assert!(e.notes.is_empty());
    }
    let flags = args(&plan(&m, &quality(Hevc, MatchSource), &caps()), 1);
    assert!(flags.contains("-crf 18 -maxrate:v 8"), "{flags}");
}

#[test]
fn high_bitrate_sources_use_hardware_just_below_the_source() {
    let m = clip(Some(48_500_000));
    for (codec, encoder) in [(H264, "h264_videotoolbox"), (Hevc, "hevc_videotoolbox")] {
        let p = plan(&m, &quality(codec, MatchSource), &caps());
        let e = &p.estimate;
        assert_eq!(e.encoder, encoder);
        let rate = e.video_bps.unwrap();
        assert!((44_000_000..45_000_000).contains(&rate), "{rate}");
        assert!(args(&p, 1).contains(&format!("-b:v {rate} ")));
        assert!(!args(&p, 1).contains("-q:v"));
        // A known rate gives one size, not a range.
        assert_eq!(
            (
                e.estimated_bytes_min,
                e.estimated_bytes_max,
                e.max_video_bps
            ),
            (None, None, None)
        );
        assert!(e.estimated_bytes <= bytes_of(&m));
        // An overshoot past the source itself is encoded again.
        assert!(!p.outgrew_source(bytes_of(&m) * 99 / 100));
        assert!(p.outgrew_source(bytes_of(&m) * 101 / 100));

        // Without hardware, and after a failure, the CPU holds the same limit.
        let mut fallback = p.clone();
        fallback.use_software(&caps()).unwrap();
        let mut s = quality(codec, MatchSource);
        s.hardware_acceleration = false;
        let cpu = plan(&m, &s, &caps());
        for p in [fallback, cpu] {
            assert_eq!(p.estimate.encoder, codec.software_encoder());
            assert!(args(&p, 1).contains("-crf 18 -maxrate:v 4"));
            assert!(!p.outgrew_source(u64::MAX));
            // On high-bitrate sources, CPU MatchSource is allowed up to the source cap (or 0.4 bpp).
            if let Some(max_bps) = p.estimate.max_video_bps {
                assert!(max_bps > 45_000_000, "{max_bps}");
            }
        }
        // Hardware can't hold a bitrate on very short clips.
        for (trim_out, encoder) in [(3.9, codec.software_encoder()), (4.0, encoder)] {
            let mut s = quality(codec, MatchSource);
            s.trim_out = Some(trim_out);
            assert_eq!(plan(&m, &s, &caps()).estimate.encoder, encoder);
        }
    }
}

#[test]
fn hardware_only_builds_still_match_the_source() {
    let c = without(&["libx264"]);
    let mut weak = c.clone();
    weak.encoders.get_mut("h264_videotoolbox").unwrap().quality = false;
    let s = quality(H264, MatchSource);
    for c in [&c, &weak] {
        let p = plan(&clip(Some(9_500_000)), &s, c);
        assert_eq!(p.estimate.encoder, "h264_videotoolbox");
        assert!((8_000_000..9_000_000).contains(&p.estimate.video_bps.unwrap()));
        // There is no CPU encoder to fall back to, so an overshoot lowers the bitrate.
        let mut lower = p.clone();
        lower.backoff(13_000_000, 12_500_000).unwrap();
        assert!(lower.estimate.video_bps < p.estimate.video_bps);
    }
    // Without a source bitrate, only a quality mode is left.
    assert!(args(&plan(&clip(None), &s, &c), 1).contains("-q:v 58"));
    assert!(plan_export(&clip(None), &s, &weak).is_err());
}

#[test]
fn unknown_source_bitrate_uses_an_unlimited_crf() {
    for codec in [H264, Hevc, Vp9, Av1] {
        let p = plan(&clip(None), &quality(codec, MatchSource), &caps());
        assert_eq!(p.estimate.encoder, codec.software_encoder());
        assert_eq!((p.passes, p.quality_cap), (1, None));
        let flags = args(&p, 1);
        assert!(flags.contains("-crf") && !flags.contains("maxrate"));
        assert!(p.estimate.estimated_bytes_max.is_some());
    }
}

#[test]
fn editing_formats_and_crops_dont_plan_absurd_bitrates() {
    let bpp = |p: &ExportPlan| {
        let e = &p.estimate;
        let d = e.dimensions;
        let pixels = f64::from(d.width) * f64::from(d.height) * e.fps.as_f64();
        e.video_bps.unwrap() as f64 / pixels
    };
    // 4K60 ProRes 422 HQ to H.264 and HEVC.
    let mut m = clip(Some(1_760_000_000));
    (m.video.crop_width, m.video.crop_height) = (3840, 2160);
    (m.video.display_width, m.video.display_height) = (3840, 2160);
    for codec in [H264, Hevc] {
        let s = quality(codec, MatchSource);
        let p = plan(&m, &s, &caps());
        assert!((0.36..0.4).contains(&bpp(&p)), "{}", bpp(&p));
        let s = ExportSettings {
            hardware_acceleration: false,
            ..s
        };
        let limit = plan(&m, &s, &caps()).quality_cap.unwrap();
        assert!(limit < 200_000_000);
    }
    // A crop keeps its share of the source.
    let m = clip(Some(48_500_000));
    let s = ExportSettings {
        crop: Some(CropRect {
            x: 656,
            y: 0,
            width: 608,
            height: 1080,
        }),
        ..quality(H264, MatchSource)
    };
    let rate = plan(&m, &s, &caps()).estimate.video_bps.unwrap();
    assert!((14_000_000..15_400_000).contains(&rate), "{rate}");
}

#[test]
fn x264_uses_a_faster_preset_above_1080p60() {
    let mut m = clip(Some(9_500_000));
    let mut s = quality(H264, MatchSource);
    let preset = |m: &MediaInfo, s: &ExportSettings| {
        let flags = args(&plan(m, s, &caps()), 1);
        let after = flags.split("-preset ").nth(1).unwrap();
        after.split(' ').next().unwrap().to_owned()
    };
    assert_eq!(preset(&m, &s), "medium");
    m.video.r_frame_rate = Rational {
        num: 60000,
        den: 1001,
    };
    assert_eq!(preset(&m, &s), "medium");
    m.video.r_frame_rate = Rational { num: 120, den: 1 };
    assert_eq!(preset(&m, &s), "veryfast");
    // The other stops keep their speed.
    m.video.r_frame_rate = Rational { num: 60, den: 1 };
    s.rate_control = RateControl::Quality(QualityStop::Balanced);
    assert_eq!(preset(&m, &s), "veryfast");
}

#[test]
fn audio_follows_the_source_up_to_320_kbps() {
    let mut m = clip(Some(48_500_000));
    let audio = |m: &MediaInfo, s: &ExportSettings| plan(m, s, &caps()).estimate.audio_bps.clone();
    let s = quality(H264, MatchSource);
    for (source, expected) in [
        (None, 128_000),
        (Some(32_000), 64_000),
        (Some(64_000), 64_000),
        (Some(96_500), 96_500),
        (Some(192_000), 192_000),
        (Some(1_536_000), 320_000),
    ] {
        m.audio_tracks[0].bitrate = source;
        assert_eq!(audio(&m, &s), [expected]);
        assert_eq!(audio(&m, &quality(H264, QualityStop::High)), [128_000]);
    }
    // AAC can't hold 320 kbps in one channel.
    m.audio_tracks[0].channels = 1;
    assert_eq!(audio(&m, &s), [288_000]);
    for (channels, source, aac, opus) in [
        (1, 48_247, 48_247, 48_247),
        (1, 24_000, 48_000, 48_000),
        (2, 80_000, 80_000, 80_000),
        (6, 64_000, 128_000, 192_000),
    ] {
        m.audio_tracks[0].channels = channels;
        m.audio_tracks[0].bitrate = Some(source);
        assert_eq!(audio(&m, &s), [aac]);
        let webm = ExportSettings {
            container: ContainerFormat::Webm,
            ..quality(Vp9, MatchSource)
        };
        assert_eq!(audio(&m, &webm), [opus]);
    }
    m.audio_tracks[0].channels = 2;
    m.audio_tracks[0].bitrate = Some(1_536_000);
    let webm = ExportSettings {
        container: ContainerFormat::Webm,
        ..quality(Vp9, MatchSource)
    };
    assert_eq!(audio(&m, &webm), [96_000]);
    // An explicit bitrate wins.
    let mut fixed = s;
    if let AudioSelection::Tracks { bitrate_kbps, .. } = &mut fixed.audio {
        *bitrate_kbps = Some(96);
    }
    assert_eq!(audio(&m, &fixed), [96_000]);
}

#[test]
fn mixed_audio_only_drops_below_the_usual_rate_when_every_track_is_known() {
    let mut m = clip(Some(48_500_000));
    let track = m.audio_tracks[0].clone();
    m.audio_tracks.push(track);
    let mut s = quality(H264, MatchSource);
    if let AudioSelection::Tracks { track_mode, .. } = &mut s.audio {
        *track_mode = AudioTrackMode::All;
    }
    for (first, second, expected) in [
        (Some(48_000), Some(50_000), 98_000),
        (Some(96_000), Some(96_000), 128_000),
        (Some(192_000), Some(48_000), 192_000),
        (Some(48_000), None, 128_000),
    ] {
        m.audio_tracks[0].bitrate = first;
        m.audio_tracks[1].bitrate = second;
        assert_eq!(plan(&m, &s, &caps()).estimate.audio_bps, [expected]);
    }
}

#[test]
fn only_bitrate_driven_samples_need_a_longer_lead_and_are_estimates() {
    let mut nvenc = without(&["h264_videotoolbox"]);
    let support = caps().encoders["h264_videotoolbox"].clone();
    nvenc.encoders.insert("h264_nvenc".into(), support);
    let bitrate = ExportSettings {
        rate_control: RateControl::TargetBitrate { video_kbps: 8000 },
        ..quality(H264, MatchSource)
    };
    let (low, high) = (clip(Some(9_500_000)), clip(Some(48_500_000)));
    for (m, s, c, estimated) in [
        (&high, quality(H264, MatchSource), caps(), true),
        (&low, quality(H264, MatchSource), caps(), false),
        (&high, quality(H264, QualityStop::Balanced), caps(), false),
        (&low, quality(H264, QualityStop::Balanced), nvenc, true),
        (&low, bitrate, caps(), true),
        (&high, quality(ProRes, MatchSource), caps(), false),
    ] {
        let p = plan(m, &s, &c);
        assert_eq!(p.follows_bitrate(), estimated, "{s:?}");
        let lead = if estimated { 1_750_000 } else { 1_000_000 };
        assert_eq!(p.quality_window(5.0).unwrap().1, lead);
    }
}

#[test]
fn matched_formats_resolve_for_every_file() {
    let s = ExportSettings {
        match_format: true,
        ..quality(H264, MatchSource)
    };
    let mut m = clip(Some(48_500_000));
    m.video.codec = "hevc".into();
    m.container = Some(ContainerFormat::Mov);
    let p = plan(&m, &s, &caps());
    assert_eq!((p.codec, p.container), (Hevc, ContainerFormat::Mov));
    m.video.codec = "vp9".into();
    m.container = Some(ContainerFormat::Webm);
    let p = plan(&m, &s, &caps());
    assert_eq!((p.codec, p.container), (Vp9, ContainerFormat::Webm));
    m.video.codec = "mpeg2video".into();
    m.container = None;
    let e = estimate_export(&m, &s, &caps()).unwrap();
    assert_eq!(e.notes, [crate::match_source::CODEC_NOTE]);

    // Fixes are planned for the matched codec, and one that changes it wins.
    m.video.codec = "h264".into();
    m.container = Some(ContainerFormat::Mp4);
    let s = ExportSettings {
        match_format: true,
        ..settings(45.0, 10, Hevc)
    };
    let e = estimate_export(&m, &s, &caps()).unwrap();
    let codec = |fix: &&ViabilityFix| fix.changes.contains(&FixChange::Codec(Hevc));
    let fix = e.fixes.iter().find(codec).unwrap();
    let mut fixed = s.clone();
    for change in &fix.changes {
        change.apply(&mut fixed);
    }
    assert!(!fixed.match_format);
    let p = plan(&m, &fixed, &caps());
    assert_eq!(p.codec, Hevc);
    assert_eq!(p.estimate.viability, fix.resulting_viability);
    let mut resized = s;
    FixChange::Fps(Rational { num: 30, den: 1 }).apply(&mut resized);
    assert!(resized.match_format);
}
