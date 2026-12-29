//! Picks the file type and codec that match a source file. `matchSourceFormat` in
//! `src/lib/format.ts` mirrors this. Both are tested against `formats.json`.
use crate::{planner::can_encode, *};
use std::borrow::Cow;

pub const CODEC_NOTE: &str =
    "Cutdown can't export this clip's codec, so it uses MP4 with H.264 instead.";
pub const PRO_RES_4444_NOTE: &str =
    "ProRes 4444 clips are exported as 422 HQ, without transparency.";

/// Fills in the container, codec and ProRes profile for this file, with a note when
/// they differ in a way the user should know about. Settings that don't match the
/// source format come back as they are.
pub fn match_source_format<'a>(
    media: &MediaInfo,
    settings: &'a ExportSettings,
    caps: &HardwareCapabilities,
) -> (Cow<'a, ExportSettings>, Option<&'static str>) {
    if !settings.match_format {
        return (Cow::Borrowed(settings), None);
    }
    let codec = match media.video.codec.as_str() {
        "h264" => Some(VideoCodec::H264),
        "hevc" => Some(VideoCodec::Hevc),
        "av1" => Some(VideoCodec::Av1),
        "vp9" => Some(VideoCodec::Vp9),
        "prores" => Some(VideoCodec::ProRes),
        "gif" => Some(VideoCodec::Gif),
        _ => None,
    };
    let mut matched = ExportSettings {
        codec: VideoCodec::H264,
        container: ContainerFormat::Mp4,
        pro_res_profile: ProResProfile::Standard,
        ..settings.clone()
    };
    let mut note = Some(CODEC_NOTE);
    if let Some(codec) = codec {
        let own = ExportSettings {
            codec,
            container: codec.container(media.container.unwrap_or_default()),
            ..matched.clone()
        };
        if can_encode(media, &own, caps) {
            matched = own;
            note = None;
        }
    }
    if matched.codec == VideoCodec::ProRes {
        matched.pro_res_profile = match media.video.profile.as_deref() {
            Some("Proxy") => ProResProfile::Proxy,
            Some("LT") => ProResProfile::Lt,
            Some("HQ") => ProResProfile::Hq,
            Some("4444" | "XQ") => {
                note = Some(PRO_RES_4444_NOTE);
                ProResProfile::Hq
            }
            _ => ProResProfile::Standard,
        };
    }
    (Cow::Owned(matched), note)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::probe::parse_probe_json;
    use std::path::Path;

    #[test]
    fn formats_match_the_shared_table() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/formats.json")).unwrap();
        for case in fixture["matching"].as_array().unwrap() {
            let mut media = parse_probe_json(
                Path::new("clip"),
                br#"{"streams":[{"codec_type":"video","width":64,"height":64,"duration":"1","r_frame_rate":"30/1"},
                    {"codec_type":"audio","channels":2,"sample_rate":"48000"}]}"#,
            )
            .unwrap();
            let source = &case["source"];
            media.container = serde_json::from_value(source["container"].clone()).unwrap();
            media.video.codec = source["codec"].as_str().unwrap().into();
            media.video.profile = source["profile"].as_str().map(Into::into);
            let mut caps = HardwareCapabilities::default();
            for name in fixture["encoders"].as_array().unwrap() {
                caps.encoders
                    .insert(name.as_str().unwrap().into(), Default::default());
            }
            for missing in case["missing"].as_array().into_iter().flatten() {
                caps.encoders.remove(missing.as_str().unwrap());
            }
            let settings = ExportSettings {
                match_format: true,
                trim_in: 0.25,
                ..Default::default()
            };
            let (matched, note) = match_source_format(&media, &settings, &caps);
            let expected = ExportSettings {
                container: serde_json::from_value(case["container"].clone()).unwrap(),
                codec: serde_json::from_value(case["codec"].clone()).unwrap(),
                pro_res_profile: serde_json::from_value(case["proResProfile"].clone())
                    .unwrap_or_default(),
                ..settings.clone()
            };
            assert_eq!(*matched, expected, "{case}");
            assert_eq!(note, case["note"].as_str(), "{case}");
            // The result is always a pair the planner accepts as it is.
            assert_eq!(
                matched.codec.container(matched.container),
                matched.container
            );
            let own = ExportSettings {
                match_format: false,
                ..settings
            };
            let (kept, note) = match_source_format(&media, &own, &caps);
            assert_eq!((kept.as_ref(), note), (&own, None));
        }
    }
}
