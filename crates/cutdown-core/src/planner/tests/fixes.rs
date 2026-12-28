use super::*;
use FixChange::{Codec, Fps as Rate, MixAudio, Resolution as Size};
use ViabilityLevel::{Amber, Green, Red};
use VideoCodec::{Av1, H264, Hevc, Vp9};

const P1080: FixChange = size(1920, 1080);
const P720: FixChange = size(1280, 720);
const P480: FixChange = size(854, 480);
const FPS60: FixChange = Rate(Rational { num: 60, den: 1 });
const FPS30: FixChange = Rate(Rational { num: 30, den: 1 });

const fn size(width: u32, height: u32) -> FixChange {
    Size(Dimensions { width, height })
}
fn clip(width: u32, height: u32, fps: u32) -> MediaInfo {
    let mut m = media();
    m.audio_tracks.truncate(1);
    let v = &mut m.video;
    (v.crop_width, v.crop_height) = (width, height);
    (v.display_width, v.display_height) = (width, height);
    v.r_frame_rate = Rational { num: fps, den: 1 };
    v.avg_frame_rate = v.r_frame_rate;
    m
}
fn with_tracks(mut m: MediaInfo, tracks: usize) -> MediaInfo {
    m.audio_tracks = vec![m.audio_tracks[0].clone(); tracks];
    m
}
fn separate_tracks(s: ExportSettings) -> ExportSettings {
    ExportSettings {
        audio: AudioSelection::Tracks {
            audio_indices: vec![],
            track_mode: AudioTrackMode::All,
            mix_down: false,
            sample_rate: MatchOr::MatchSource,
            channels: MatchOr::MatchSource,
            bitrate_kbps: None,
        },
        ..s
    }
}
fn without_hevc() -> HardwareCapabilities {
    let mut c = caps();
    c.encoders.remove("hevc_videotoolbox");
    c.encoders.remove("libx265");
    c
}
fn without_hardware() -> HardwareCapabilities {
    let mut c = caps();
    c.encoders
        .retain(|name, _| !name.ends_with("_videotoolbox"));
    c
}

/// Applies every fix, plans the export again and checks each promise.
fn verify(
    name: &str,
    m: &MediaInfo,
    s: &ExportSettings,
    c: &HardwareCapabilities,
) -> ExportEstimate {
    let before = resolve(m, s, c).unwrap();
    let e = estimate_export(m, s, c).unwrap();
    assert_eq!(e.viability, before.estimate.viability, "{name}");
    assert!(e.fixes.len() <= 3, "{name}");
    let mut pictures = Vec::new();
    for fix in &e.fixes {
        let name = format!("{name}: {fix:?}");
        let mut fixed = s.clone();
        for change in &fix.changes {
            change.apply(&mut fixed);
        }
        let plan = plan_export(m, &fixed, c).expect(&name);
        assert_eq!(plan.estimate.viability, fix.resulting_viability, "{name}");
        assert_eq!(plan.container, before.container, "{name}");
        assert_eq!(plan.preserve_hdr, before.preserve_hdr, "{name}");
        assert!(c.supports(&plan.estimate.encoder), "{name}");
        assert_eq!(fixed.trim_out, s.trim_out, "{name}");
        assert_eq!(fixed.rate_control, s.rate_control, "{name}");
        assert_ne!(fixed.audio, AudioSelection::Mute, "{name}");

        let d = plan.estimate.dimensions;
        if e.viability == Amber {
            assert_eq!(fix.resulting_viability, Green, "{name}");
            assert!(!fix.changes.contains(&MixAudio), "{name}");
            if d != before.estimate.dimensions {
                assert!(d.width.min(d.height) >= 480, "{name}");
            }
        }
        // Two buttons never lead to the same picture.
        let picture = (d, plan.estimate.fps, fixed.audio);
        assert!(!pictures.contains(&picture), "{name}");
        pictures.push(picture);
    }
    // One level for the whole list, because one line of text introduces it.
    assert!(
        e.fixes
            .windows(2)
            .all(|pair| pair[0].resulting_viability == pair[1].resulting_viability),
        "{name}"
    );
    match e.viability {
        Green => assert!(e.fixes.is_empty(), "{name}"),
        Red if e.fixes.is_empty() => {
            let seconds = e.longest_fitting_seconds;
            let limit = e.smallest_limit_mb.expect(name);
            let unchanged = e.same_settings_limit_mb.expect(name);
            assert!(unchanged >= limit);
            let mut raised = s.clone();
            if let RateControl::FitToSize { target_mb, .. } = &mut raised.rate_control {
                *target_mb = unchanged as f64;
            }
            plan_export(m, &raised, c).expect(name);
            let fits = |seconds: Option<f64>, mb: Option<u64>| {
                let mut s = s.clone();
                if let Some(seconds) = seconds {
                    s.trim_out = Some(s.trim_in + seconds);
                }
                if let (Some(mb), RateControl::FitToSize { target_mb, .. }) =
                    (mb, &mut s.rate_control)
                {
                    *target_mb = mb as f64;
                }
                let e = estimate_export(m, &s, c).unwrap();
                e.viability != Red || !e.fixes.is_empty()
            };
            assert!(fits(None, Some(limit)), "{name}");
            assert!(!fits(None, Some(limit - 1)), "{name}");
            if let Some(seconds) = seconds {
                assert!(seconds < e.duration_seconds, "{name}");
                assert!(fits(Some(seconds), None), "{name}");
                assert!(!fits(Some(seconds + 1.0), None), "{name}");
            }
        }
        _ => {
            assert_eq!(e.longest_fitting_seconds, None, "{name}");
            assert_eq!(e.smallest_limit_mb, None, "{name}");
        }
    }
    e
}

#[test]
fn ten_mb_preset_offers_verified_fixes_for_ninety_seconds_at_1080p60() {
    let mut m = clip(1920, 1080, 60);
    m.duration_seconds = 90.0;
    m.bitrate = Some(12_180_000);
    let preset = presets::built_in_presets()
        .into_iter()
        .find(|p| p.name == "Fit under 10 MB")
        .unwrap();
    for c in [caps(), without_hardware(), without_hevc()] {
        let e = verify(&preset.name, &m, &preset.settings, &c);
        assert_eq!(e.viability, Red);
        assert!(!e.fixes.is_empty());
    }
}

#[test]
fn every_fix_keeps_its_promise() {
    let hd = || clip(1920, 1080, 60);
    let uhd = || clip(3840, 2160, 60);
    let mut vfr = clip(1920, 1080, 240);
    vfr.video.avg_frame_rate = Rational { num: 48, den: 1 };
    let mut low = hd();
    low.bitrate = Some(1_100_000);
    let hevc = |change| vec![Codec(Hevc), change];
    #[rustfmt::skip]
    let scenarios = [
        ("1080p60 at 100 MB", hd(), settings(160.0, 100, H264), caps(), Amber,
            vec![vec![Codec(Hevc)], vec![P720], vec![FPS30]]),
        ("already HEVC at 25 MB", hd(), settings(45.0, 25, Hevc), caps(), Amber,
            vec![vec![P720], vec![FPS30], vec![Codec(Av1)]]),
        ("MOV cannot use AV1", hd(), ExportSettings {
            container: ContainerFormat::Mov, ..settings(45.0, 25, Hevc)
        }, caps(), Amber, vec![vec![P720], vec![FPS30]]),
        ("4K60 at 50 MB", uhd(), settings(30.0, 50, H264), caps(), Amber,
            vec![vec![P1080], hevc(FPS30)]),
        ("longer 4K60 at 50 MB", uhd(), settings(60.0, 50, H264), caps(), Amber,
            vec![hevc(P1080), vec![P720], vec![P1080, FPS30]]),
        ("1440p60 at 50 MB", clip(2560, 1440, 60), settings(60.0, 50, H264), caps(), Amber,
            vec![hevc(P1080), vec![P720], hevc(FPS30)]),
        ("120 fps at 100 MB", clip(1920, 1080, 120), settings(100.0, 100, H264), caps(), Amber,
            vec![vec![FPS60], vec![P720]]),
        ("240/48 fps", vfr.clone(), settings(60.0, 50, H264), caps(), Green, vec![]),
        ("longer 240/48 fps", vfr, settings(100.0, 50, H264), caps(), Amber,
            vec![vec![Codec(Hevc)], vec![P720], vec![FPS30]]),
        ("low-bitrate source", low.clone(), settings(100.0, 50, H264), caps(), Green, vec![]),
        ("low-bitrate source, tight", low, settings(160.0, 10, H264), caps(), Red,
            vec![vec![Codec(Av1), P480, FPS30]]),
        ("5 min at 10 MB", hd(), settings(300.0, 10, H264), caps(), Red,
            vec![hevc(P480), vec![Codec(Hevc), P720, FPS30], vec![Codec(Hevc), P480, FPS30]]),
        ("10 min at 10 MB", hd(), settings(600.0, 10, H264), caps(), Red, vec![]),
        ("3 tracks at 10 MB", with_tracks(hd(), 3), separate_tracks(settings(300.0, 10, H264)), caps(), Red,
            vec![vec![Codec(Hevc), P480, MixAudio], vec![Codec(Hevc), P720, FPS30, MixAudio],
                vec![Codec(Hevc), P480, FPS30, MixAudio]]),
        ("no HEVC encoder", hd(), settings(160.0, 100, H264), without_hevc(), Amber,
            vec![vec![P720], vec![FPS30], vec![Codec(Av1)]]),
    ];
    for (name, m, s, c, level, expected) in scenarios {
        let e = verify(name, &m, &s, &c);
        assert_eq!(e.viability, level, "{name}");
        let changes: Vec<_> = e.fixes.into_iter().map(|fix| fix.changes).collect();
        assert_eq!(changes, expected, "{name}");
    }
}

#[test]
fn fixes_hold_for_any_clip_and_limit() {
    let mut hdr = clip(3840, 2160, 60);
    hdr.video.is_hdr = true;
    hdr.video.hdr_format = Some(HdrFormat::Pq);
    let mut vfr = clip(1920, 1080, 1000);
    vfr.video.avg_frame_rate = Rational { num: 90, den: 1 };
    let mut low = clip(1920, 1080, 60);
    low.bitrate = Some(700_000);
    let clips = [
        clip(3840, 2160, 60),
        clip(1080, 1920, 60),
        clip(3440, 1440, 144),
        clip(1920, 1080, 30),
        clip(1280, 720, 60),
        clip(854, 480, 30),
        clip(640, 360, 30),
        with_tracks(clip(1920, 1080, 60), 4),
        hdr,
        vfr,
        low,
    ];
    let mut seen = [0; 3];
    for m in &clips {
        for c in [caps(), without_hevc(), without_hardware()] {
            for codec in [H264, Hevc, Av1, Vp9] {
                for container in [ContainerFormat::Mkv, ContainerFormat::Webm] {
                    for seconds in [20.5, 160.0, 700.0] {
                        for mb in [1, 10, 100] {
                            let s = separate_tracks(ExportSettings {
                                container,
                                ..settings(seconds, mb, codec)
                            });
                            if resolve(m, &s, &c).is_err() {
                                continue;
                            }
                            let name = format!(
                                "{}x{} {codec:?} {container:?} {seconds} s, {mb} MB",
                                m.video.display_width, m.video.display_height
                            );
                            seen[verify(&name, m, &s, &c).viability as usize] += 1;
                        }
                    }
                }
            }
        }
    }
    assert!(seen.iter().all(|&count| count > 100), "{seen:?}");
}

#[test]
fn fixes_never_change_the_file_type_or_hdr() {
    let has = |m: &MediaInfo, s: &ExportSettings, codec| {
        let e = verify("file type", m, s, &caps());
        assert_eq!(e.viability, Amber);
        e.fixes.iter().any(|f| f.changes.contains(&Codec(codec)))
    };
    let m = clip(1920, 1080, 60);
    let vp9 = |container| ExportSettings {
        container,
        ..settings(45.0, 25, Vp9)
    };
    assert!(!has(&m, &vp9(ContainerFormat::Webm), Hevc));
    assert!(has(&m, &vp9(ContainerFormat::Webm), Av1));
    // H.264 tone-maps this clip. HEVC and AV1 would keep it in HDR.
    let mut hdr = m.clone();
    hdr.video.is_hdr = true;
    hdr.video.hdr_format = Some(HdrFormat::Pq);
    let mut s = settings(160.0, 100, H264);
    assert!(!has(&hdr, &s, Hevc) && !has(&hdr, &s, Av1));
    s.hdr_handling = HdrHandling::ToneMapSdr;
    assert!(has(&hdr, &s, Hevc));
}

#[test]
fn fixes_keep_the_shape_and_ntsc_cadence() {
    let mut m = clip(1080, 1920, 60);
    m.video.r_frame_rate = Rational {
        num: 60000,
        den: 1001,
    };
    m.video.avg_frame_rate = m.video.r_frame_rate;
    let s = settings(160.0, 100, H264);
    let e = verify("portrait", &m, &s, &caps());
    let changes: Vec<_> = e.fixes.iter().flat_map(|f| &f.changes).collect();
    let ntsc = Rate(Rational {
        num: 30000,
        den: 1001,
    });
    assert_eq!(changes, [&Codec(Hevc), &size(720, 1280), &ntsc]);

    // A 9:16 crop of a 4K clip steps down from its own size.
    let cropped = ExportSettings {
        crop: Some(CropRect {
            x: 1312,
            y: 0,
            width: 1216,
            height: 2160,
        }),
        ..settings(45.0, 50, H264)
    };
    let e = verify("crop", &clip(3840, 2160, 60), &cropped, &caps());
    assert_eq!(e.fixes[1].changes, [size(1080, 1918)]);
}

#[test]
fn slower_marks_a_move_to_the_cpu() {
    let slower = |c: &HardwareCapabilities, max_quality| {
        let s = ExportSettings {
            rate_control: fit(100.0, max_quality),
            ..settings(160.0, 100, H264)
        };
        let e = estimate_export(&clip(1920, 1080, 60), &s, c).unwrap();
        e.fixes.iter().map(|f| f.slower).collect::<Vec<_>>()
    };
    assert_eq!(slower(&caps(), false), [false, false, false]);
    // HEVC on the CPU is slower than H.264 there too.
    assert_eq!(slower(&caps(), true), [true, false, false]);
    assert_eq!(slower(&without_hardware(), false), [true, false, false]);
    // Without HEVC the last fix is AV1.
    assert_eq!(slower(&without_hevc(), false), [false, false, true]);
}

#[test]
fn blocked_exports_name_what_would_fit() {
    let e = estimate_export(&clip(1920, 1080, 60), &settings(600.0, 10, H264), &caps()).unwrap();
    assert_eq!(e.longest_fitting_seconds, Some(446.0));
    // The limit that fits, not the 500 MB or more that would look sharp.
    assert_eq!(e.smallest_limit_mb, Some(14));
}

#[test]
fn fixes_match_the_types_in_ipc_ts() {
    let fix = ViabilityFix {
        changes: vec![Codec(Hevc), P720, FPS30, MixAudio],
        resulting_viability: Amber,
        slower: true,
    };
    assert_eq!(
        serde_json::to_value(fix).unwrap(),
        serde_json::json!({
            "changes": [
                { "codec": "hevc" },
                { "resolution": { "width": 1280, "height": 720 } },
                { "fps": { "num": 30, "den": 1 } },
                "mixAudio",
            ],
            "resultingViability": "amber",
            "slower": true,
        })
    );
}
