use super::*;

fn gif(rate_control: RateControl) -> ExportSettings {
    ExportSettings {
        trim_out: Some(4.0),
        codec: VideoCodec::Gif,
        container: ContainerFormat::Gif,
        resolution: Resolution::MaxWidth(480),
        fps: Fps::Custom(Rational { num: 15, den: 1 }),
        rate_control,
        ..Default::default()
    }
}
fn fit(target_mb: f64) -> RateControl {
    RateControl::FitToSize {
        target_mb,
        max_quality: false,
    }
}
fn sized(width: u32, height: u32) -> MediaInfo {
    let mut m = media();
    let v = &mut m.video;
    (v.crop_width, v.crop_height) = (width, height);
    (v.display_width, v.display_height) = (width, height);
    m
}

#[test]
fn two_passes_share_their_filters_and_drop_the_audio() {
    let plan = plan_export(&media(), &gif(fit(10.0)), &caps()).unwrap();
    assert_eq!((plan.passes, plan.container), (2, ContainerFormat::Gif));
    assert_eq!(plan.estimate.encoder, "gif");
    assert!(!plan.is_hardware() && plan.estimate.audio_bps.is_empty());
    let (palette, encode) = (args(&plan, 1), args(&plan, 2));
    let shared = "[0:0]tpad=stop_mode=clone:stop=5,fps=15/1:start_time=0,trim=end_frame=60,scale=480:270:flags=lanczos,setsar=1,";
    for pass in [&palette, &encode] {
        assert!(pass.contains(shared), "{pass}");
        assert!(!pass.contains("-b:v") && !pass.contains("-pix_fmt"));
    }
    assert!(palette.contains("palettegen=max_colors=256:stats_mode=diff"));
    assert!(palette.ends_with("-frames:v 1 -update 1 -f image2 palette.png"));
    assert!(
        encode.contains("-i palette.png -filter_complex")
            && encode
                .contains("[v][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle[gif]")
    );
    assert!(encode.ends_with("-an -c:v gif -loop 0 -f gif out.cutdown.part"));
}

#[test]
fn quality_sets_the_palette_and_every_other_mode_falls_back() {
    use QualityStop::*;
    for (rate, colors, dither) in [
        (RateControl::Quality(Low), 128, "bayer:bayer_scale=4"),
        (RateControl::Quality(Balanced), 256, "bayer:bayer_scale=3"),
        (RateControl::Quality(High), 256, "sierra2_4a"),
        (RateControl::Quality(NearLossless), 256, "sierra2_4a"),
        (RateControl::Quality(MatchSource), 256, "sierra2_4a"),
        (
            RateControl::TargetBitrate { video_kbps: 1 },
            256,
            "bayer:bayer_scale=3",
        ),
    ] {
        let plan = plan_export(&media(), &gif(rate), &caps()).unwrap();
        assert!(args(&plan, 1).contains(&format!("max_colors={colors}:")));
        assert!(args(&plan, 2).contains(&format!("dither={dither}:")));
        assert_eq!(plan.estimate.target_bytes, None);
    }
}

#[test]
fn the_width_is_a_maximum_for_any_clip_and_crop() {
    let size = |m: &MediaInfo, crop| {
        let settings = ExportSettings {
            crop,
            ..gif(fit(10.0))
        };
        let d = estimate_export(m, &settings, &caps()).unwrap().dimensions;
        (d.width, d.height)
    };
    assert_eq!(size(&media(), None), (480, 270));
    assert_eq!(size(&sized(1080, 1920), None), (480, 854));
    assert_eq!(size(&sized(320, 240), None), (320, 240));
    let crop = |width, height| {
        Some(CropRect {
            x: 0,
            y: 0,
            width,
            height,
        })
    };
    assert_eq!(size(&media(), crop(1080, 1080)), (480, 480));
    assert_eq!(size(&media(), crop(200, 100)), (200, 100));
}

#[test]
fn frame_rates_stop_at_thirty_and_speed_shortens_the_clip() {
    let mut settings = gif(fit(10.0));
    settings.fps = Fps::MatchSource;
    settings.speed = 2.0;
    let plan = plan_export(&media(), &settings, &caps()).unwrap();
    assert_eq!(plan.estimate.fps, Rational { num: 30, den: 1 });
    assert_eq!(plan.estimate.duration_seconds, 2.0);
    let filters = args(&plan, 2);
    assert!(
        filters.contains("setpts=PTS/2+833,fps=30/1:start_time=0,trim=end_frame=60,"),
        "{filters}"
    );
}

#[test]
fn estimates_make_no_promises_about_the_size() {
    let mut settings = gif(fit(0.5));
    for (seconds, speed, long) in [
        (15.0, 1.0, None),
        (15.2, 1.0, Some("(16 s)")),
        (22.0, 1.0, Some("(22 s)")),
        (22.0, 2.0, None),
        (900.0, 1.0, Some("(900 s)")),
    ] {
        settings.trim_out = Some(seconds);
        settings.speed = speed;
        let e = estimate_export(&media(), &settings, &caps()).unwrap();
        assert_eq!(e.viability, ViabilityLevel::Green);
        assert!(e.fixes.is_empty());
        assert_eq!((e.video_bps, e.estimated_bytes), (None, 0));
        assert_eq!((e.estimated_bytes_max, e.max_video_bps), (None, None));
        assert_eq!(e.target_bytes, Some(500_000));
        assert_eq!(e.notes.len(), usize::from(long.is_some()));
        if let Some(long) = long {
            assert!(e.notes[0].contains(long), "{}", e.notes[0]);
        }
    }
}

#[test]
fn hdr_is_always_converted() {
    let mut m = media();
    m.video.is_hdr = true;
    m.video.hdr_format = Some(HdrFormat::Pq);
    let mut settings = gif(fit(10.0));
    settings.hdr_handling = HdrHandling::PreserveHdr;
    let plan = plan_export(&m, &settings, &caps()).unwrap();
    assert!(!plan.preserve_hdr);
    for pass in [1, 2] {
        assert!(args(&plan, pass).contains("out_transfer=bt709"));
    }
    let blind = HardwareCapabilities {
        tone_map: ToneMapStrategy::Unavailable,
        ..caps()
    };
    assert!(plan_export(&m, &settings, &blind).is_err());
    // Its encoder is part of every build, so nothing else can rule GIF out.
    assert!(plan_export(&media(), &settings, &HardwareCapabilities::default()).is_ok());
}

fn state(plan: &ExportPlan) -> (u32, u32, u32, u32) {
    let e = &plan.estimate;
    let d = e.dimensions;
    (d.width, d.height, e.fps.num, plan.palette.colors)
}

#[test]
fn a_gif_just_over_its_limit_loses_colors_first() {
    let original = plan_export(&media(), &gif(fit(10.0)), &caps()).unwrap();
    let mut plan = original.clone();
    assert_eq!(plan.gif_adjustment(&original), None);
    assert!(plan.shrink_gif(14_000_000, false));
    assert_eq!(state(&plan), (480, 270, 15, 128));
    assert!(args(&plan, 2).contains("dither=bayer:bayer_scale=5"));
    assert_eq!(
        plan.gif_adjustment(&original).unwrap(),
        "Reduced to 128 colors to fit 10 MB"
    );
    assert!(plan.shrink_gif(11_000_000, false));
    assert_eq!(state(&plan), (422, 238, 15, 128));
    assert_eq!(
        plan.gif_adjustment(&original).unwrap(),
        "Scaled to 422×238 to fit 10 MB"
    );
    assert!(plan.shrink_gif(10_100_000, true));
    let (width, _, fps, colors) = state(&plan);
    assert!((240..422).contains(&width));
    assert_eq!((fps, colors), (12, 64));
}

#[test]
fn a_gif_far_over_its_limit_reaches_the_smallest_size_and_stops() {
    let original = plan_export(&media(), &gif(fit(0.5)), &caps()).unwrap();
    let mut plan = original.clone();
    assert!(plan.shrink_gif(1_500_000, false));
    assert_eq!(state(&plan).2, 12);
    assert!(plan.shrink_gif(50_000_000, false));
    assert_eq!(state(&plan), (240, 136, 8, 128));
    assert!(plan.shrink_gif(10_000_000, true));
    assert_eq!(state(&plan), (240, 136, 8, 64));
    assert_eq!(
        plan.gif_adjustment(&original).unwrap(),
        "Scaled to 240×136, 8 fps, 64 colors to fit 0.5 MB"
    );
    assert!(!plan.shrink_gif(10_000_000, true));

    // Small clips and low frame rates are never raised.
    let mut settings = gif(fit(0.5));
    settings.fps = Fps::Custom(Rational { num: 5, den: 1 });
    let mut plan = plan_export(&sized(200, 100), &settings, &caps()).unwrap();
    assert!(plan.shrink_gif(50_000_000, false));
    assert_eq!(state(&plan), (200, 100, 5, 128));
}
