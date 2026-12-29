use crate::{capabilities::write_json, *};
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    pub name: String,
    pub settings: ExportSettings,
}

pub fn built_in_presets() -> Vec<Preset> {
    use VideoCodec::*;
    [
        (
            "Match source",
            ExportSettings {
                match_format: true,
                rate_control: RateControl::Quality(QualityStop::MatchSource),
                ..Default::default()
            },
        ),
        ("Everyday sharing", ExportSettings::default()),
        (
            "Smaller MP4",
            ExportSettings {
                codec: Hevc,
                ..Default::default()
            },
        ),
        (
            "Fit under 10 MB",
            ExportSettings {
                rate_control: RateControl::FitToSize {
                    target_mb: 10.0,
                    max_quality: false,
                },
                ..Default::default()
            },
        ),
        (
            "Web playback",
            ExportSettings {
                codec: Vp9,
                container: ContainerFormat::Webm,
                ..Default::default()
            },
        ),
        (
            "Video editing",
            ExportSettings {
                codec: ProRes,
                container: ContainerFormat::Mov,
                ..Default::default()
            },
        ),
        (
            "Reaction GIF",
            ExportSettings {
                codec: Gif,
                container: ContainerFormat::Gif,
                resolution: Resolution::MaxWidth(480),
                fps: Fps::Custom(Rational { num: 15, den: 1 }),
                rate_control: RateControl::FitToSize {
                    target_mb: 10.0,
                    max_quality: false,
                },
                audio: AudioSelection::Mute,
                ..Default::default()
            },
        ),
    ]
    .into_iter()
    .map(|(name, settings)| Preset {
        name: name.into(),
        settings,
    })
    .collect()
}

/// Store custom presets in one JSON array. Names never become filesystem paths.
pub fn load_presets(file: &Path) -> Result<Vec<Preset>> {
    match fs::read(file) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.into()),
    }
}
pub fn save_preset(file: &Path, mut preset: Preset) -> Result<()> {
    preset.name = preset.name.trim().to_owned();
    let mut list = load_presets(file)?;
    // A user could have saved this name before it became a built-in.
    let existing = list.iter_mut().find(|p| p.name == preset.name);
    if preset.name.is_empty()
        || (existing.is_none() && built_in_presets().iter().any(|p| p.name == preset.name))
    {
        return Err(CutdownError::new(
            "Choose a preset name that isn't already built in.",
        ));
    }
    if let Some(old) = existing {
        *old = preset;
    } else {
        list.push(preset);
    }
    write_json(file, &list)
}
pub fn delete_preset(file: &Path, name: &str) -> Result<bool> {
    let mut list = load_presets(file)?;
    let len = list.len();
    list.retain(|p| p.name != name);
    if list.len() == len {
        return Ok(false);
    }
    write_json(file, &list)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn builtins() {
        let presets = built_in_presets();
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/formats.json")).unwrap();
        let expected: Vec<Preset> = serde_json::from_value(fixture["presets"].clone()).unwrap();
        assert_eq!(presets, expected);
        let defaults: ExportSettings = serde_json::from_value(fixture["defaults"].clone()).unwrap();
        assert_eq!(presets[0].name, "Match source");
        assert_eq!(presets[1].settings, defaults);
        for preset in presets {
            let s = preset.settings;
            assert_eq!(s.codec.container(s.container), s.container);
        }
    }

    #[test]
    fn legacy_custom_presets_load_without_rewriting_them() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("presets.json");
        let data = r#"[{"name":"Smaller MP4","settings":{"codec":"av1","container":"mov"}}]"#;
        fs::write(&file, data).unwrap();
        let loaded = load_presets(&file).unwrap();
        assert_eq!(loaded[0].name, "Smaller MP4");
        let s = &loaded[0].settings;
        assert_eq!(s.codec, VideoCodec::Av1);
        assert!(!s.match_format);
        assert_eq!(s.speed, 1.0);
        assert_eq!(s.codec.container(s.container), ContainerFormat::Mp4);
        assert_eq!(fs::read_to_string(&file).unwrap(), data);
        let mut edited = loaded[0].clone();
        edited.settings.container = ContainerFormat::Mp4;
        save_preset(&file, edited.clone()).unwrap();
        assert_eq!(load_presets(&file).unwrap(), [edited.clone()]);
        assert!(delete_preset(&file, &edited.name).unwrap());
        assert!(save_preset(&file, edited).is_err());
    }
    #[test]
    fn json_roundtrip_edit_delete() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("custom.json");
        let mut p = Preset {
            name: "My 10 MB".into(),
            settings: ExportSettings {
                rate_control: RateControl::FitToSize {
                    target_mb: 10.0,
                    max_quality: true,
                },
                ..Default::default()
            },
        };
        save_preset(&file, p.clone()).unwrap();
        let data = fs::read_to_string(&file).unwrap();
        assert!(
            data.contains("matchSource")
                && data.contains("targetMb")
                && data.contains("maxQuality")
        );
        assert_eq!(load_presets(&file).unwrap(), [p.clone()]);
        p.settings.speed = 1.75;
        p.settings.fps = Fps::Custom(Rational {
            num: 60000,
            den: 1001,
        });
        save_preset(&file, p.clone()).unwrap();
        assert_eq!(load_presets(&file).unwrap(), [p]);
        assert!(delete_preset(&file, "My 10 MB").unwrap());
        assert!(!delete_preset(&file, "My 10 MB").unwrap());
    }
    #[test]
    fn corrupt_store_is_never_replaced() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("presets.json");
        fs::write(&file, b"{bad").unwrap();
        assert!(
            save_preset(
                &file,
                Preset {
                    name: "New".into(),
                    settings: Default::default()
                }
            )
            .is_err()
        );
        assert_eq!(fs::read(file).unwrap(), b"{bad");
    }
}
