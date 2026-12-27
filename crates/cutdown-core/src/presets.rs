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
        ("Match Source — H.264", ExportSettings::default()),
        (
            "Match Source — Compact HEVC",
            ExportSettings {
                codec: Hevc,
                rate_control: RateControl::Quality(QualityStop::Balanced),
                ..Default::default()
            },
        ),
        (
            "Web 1080p H.264",
            ExportSettings {
                resolution: Resolution::Custom(Dimensions {
                    width: 1920,
                    height: 1080,
                }),
                ..Default::default()
            },
        ),
        (
            "Compact AV1",
            ExportSettings {
                codec: Av1,
                rate_control: RateControl::Quality(QualityStop::Balanced),
                ..Default::default()
            },
        ),
        (
            "Web — Compact WebM",
            ExportSettings {
                codec: Vp9,
                container: ContainerFormat::Webm,
                rate_control: RateControl::Quality(QualityStop::Balanced),
                ..Default::default()
            },
        ),
        (
            "ProRes 422",
            ExportSettings {
                codec: ProRes,
                container: ContainerFormat::Mov,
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
    if preset.name.is_empty() || built_in_presets().iter().any(|p| p.name == preset.name) {
        return Err(CutdownError::new(
            "Choose a preset name that isn't already built in.",
        ));
    }
    let mut list = load_presets(file)?;
    if let Some(old) = list.iter_mut().find(|p| p.name == preset.name) {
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
        assert_eq!(presets.len(), 6);
        assert_eq!(presets[0].name, "Match Source — H.264");
        assert_eq!(presets[0].settings, ExportSettings::default());
        assert_eq!(
            presets[0].settings.rate_control,
            RateControl::Quality(QualityStop::Balanced)
        );
        assert_eq!(presets[4].name, "Web — Compact WebM");
        assert_eq!(
            presets[4].settings,
            ExportSettings {
                codec: VideoCodec::Vp9,
                container: ContainerFormat::Webm,
                resolution: Resolution::MatchSource,
                fps: Fps::MatchSource,
                rate_control: RateControl::Quality(QualityStop::Balanced),
                hardware_acceleration: true,
                ..Default::default()
            }
        );
        assert_eq!(presets[5].settings.container, ContainerFormat::Mov);
        assert_eq!(presets[5].name, "ProRes 422");
        // No preset may ask for a combination that the planner would change.
        assert!(
            presets
                .iter()
                .all(|p| p.settings.codec.container(p.settings.container) == p.settings.container)
        );
        assert!(presets.iter().all(|p|matches!(&p.settings.audio,AudioSelection::Tracks{track_mode:AudioTrackMode::First,audio_indices,..} if audio_indices.is_empty())));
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
