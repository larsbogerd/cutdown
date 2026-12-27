use cutdown_core::{FfmpegPaths, Result, presets::Preset};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub custom_ffmpeg_path: Option<String>,
    pub custom_ffprobe_path: Option<String>,
    pub remember_last_output_folder: bool,
    pub last_output_folder: Option<String>,
    #[serde(default)]
    pub skip_split_confirmation: bool,
    #[serde(default = "default_true")]
    pub play_export_sound: bool,
    /// Enabled by default (can be turned off in Settings for strict offline use).
    /// Unsigned builds never make network requests regardless of this setting.
    #[serde(default = "default_true")]
    pub check_updates_on_launch: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            custom_ffmpeg_path: None,
            custom_ffprobe_path: None,
            remember_last_output_folder: false,
            last_output_folder: None,
            skip_split_confirmation: false,
            play_export_sound: true,
            check_updates_on_launch: true,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegStatus {
    available: bool,
    ffmpeg_path: Option<PathBuf>,
    ffprobe_path: Option<PathBuf>,
    error: Option<String>,
}

impl From<&Result<FfmpegPaths>> for FfmpegStatus {
    fn from(result: &Result<FfmpegPaths>) -> Self {
        let paths = result.as_ref().ok();
        Self {
            available: paths.is_some(),
            ffmpeg_path: paths.map(|p| p.ffmpeg.clone()),
            ffprobe_path: paths.map(|p| p.ffprobe.clone()),
            error: result.as_ref().err().map(ToString::to_string),
        }
    }
}

pub struct Store {
    settings: PathBuf,
    pub presets: PathBuf,
    pub capabilities: PathBuf,
    binaries: PathBuf,
    warnings: Mutex<Vec<String>>,
}

impl Store {
    pub fn new(app: &AppHandle) -> tauri::Result<Self> {
        let config = app.path().app_config_dir()?;
        Ok(Self {
            warnings: Default::default(),
            settings: config.join("settings.json"),
            presets: config.join("presets.json"),
            capabilities: app.path().app_cache_dir()?.join("capabilities.json"),
            binaries: app.path().resource_dir()?.join("binaries"),
        })
    }

    fn read_config<T: serde::de::DeserializeOwned + Default>(&self, path: &Path) -> Result<T> {
        let data = match fs::read(path) {
            Ok(data) => data,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
            Err(e) => return Err(e.into()),
        };
        match serde_json::from_slice(&data) {
            Ok(value) => Ok(value),
            Err(_) => {
                let mut backup = path.with_added_extension("bad");
                if fs::symlink_metadata(&backup).is_ok() {
                    backup = path.with_added_extension(format!("{}.bad", uuid::Uuid::new_v4()));
                }
                let message = match fs::rename(path, &backup) {
                    Ok(()) => format!(
                        "Could not read {}. Saved the original as {} and loaded defaults.",
                        path.display(),
                        backup.display()
                    ),
                    Err(e) => format!(
                        "Could not read {} or move it to a backup. Loaded defaults. {e}",
                        path.display()
                    ),
                };
                let mut warnings = self.warnings.lock().unwrap();
                if !warnings.contains(&message) {
                    warnings.push(message);
                }
                Ok(T::default())
            }
        }
    }

    pub fn warning(&self) -> Option<String> {
        let warnings = self.warnings.lock().unwrap();
        (!warnings.is_empty()).then(|| warnings.join(" "))
    }
    pub fn load(&self) -> Result<AppSettings> {
        self.read_config(&self.settings)
    }
    pub fn load_presets(&self) -> Result<Vec<Preset>> {
        self.read_config(&self.presets)
    }

    pub fn save(&self, settings: &AppSettings) -> Result<()> {
        // Refuse to overwrite an unreadable original if moving it aside failed.
        match fs::read(&self.settings) {
            Ok(data) => {
                serde_json::from_slice::<AppSettings>(&data)?;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let dir = self.settings.parent().unwrap();
        fs::create_dir_all(dir)?;
        let file = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer_pretty(&file, settings)?;
        file.as_file().sync_all()?;
        file.persist(&self.settings).map_err(|e| e.error)?;
        Ok(())
    }

    pub fn discover(&self, settings: &AppSettings) -> Result<FfmpegPaths> {
        let custom = |value: &Option<String>| {
            value
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        };
        let ffmpeg = custom(&settings.custom_ffmpeg_path);
        let ffprobe = custom(&settings.custom_ffprobe_path);
        if let (Some(ffmpeg), Some(ffprobe)) = (&ffmpeg, &ffprobe) {
            return FfmpegPaths::discover(
                Some(&FfmpegPaths {
                    ffmpeg: ffmpeg.clone(),
                    ffprobe: ffprobe.clone(),
                }),
                None,
            );
        }
        let resolve = |mut pair: FfmpegPaths| {
            if let Some(path) = &ffmpeg {
                pair.ffmpeg.clone_from(path);
            }
            if let Some(path) = &ffprobe {
                pair.ffprobe.clone_from(path);
            }
            FfmpegPaths::discover(Some(&pair), None)
        };
        // A single override can use its companion from the same installation.
        let executable = env::current_exe().ok();
        for dir in [
            ffmpeg.as_deref().and_then(Path::parent),
            ffprobe.as_deref().and_then(Path::parent),
            Some(&self.binaries),
            executable.as_deref().and_then(Path::parent),
        ]
        .into_iter()
        .flatten()
        {
            if let Ok(paths) = resolve(FfmpegPaths::in_dir(dir)) {
                return Ok(paths);
            }
        }
        let paths = FfmpegPaths::discover(None, None)?;
        if ffmpeg.is_none() && ffprobe.is_none() {
            Ok(paths)
        } else {
            resolve(paths)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_binary_override() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store {
            warnings: Default::default(),
            settings: temp.path().join("config/settings.json"),
            presets: temp.path().join("config/presets.json"),
            capabilities: temp.path().join("cache/capabilities.json"),
            binaries: temp.path().join("binaries"),
        };
        let fresh = store.load().unwrap();
        assert!(!fresh.remember_last_output_folder && fresh.check_updates_on_launch);
        assert!(fresh.play_export_sound);
        let pair = FfmpegPaths::discover(None, None).unwrap();
        let mut json = serde_json::json!({
            "customFfmpegPath": pair.ffmpeg, "customFfprobePath": pair.ffprobe,
            "rememberLastOutputFolder": true, "lastOutputFolder": "folder #1"
        });
        // Settings saved before v0.2 lack the later fields.
        fs::create_dir_all(store.settings.parent().unwrap()).unwrap();
        fs::write(&store.settings, json.to_string()).unwrap();
        let old = store.load().unwrap();
        assert!(old.remember_last_output_folder && !old.skip_split_confirmation);
        assert!(old.check_updates_on_launch);
        assert!(old.play_export_sound);
        assert!(store.warning().is_none());
        json["skipSplitConfirmation"] = true.into();
        json["checkUpdatesOnLaunch"] = false.into();
        json["playExportSound"] = false.into();
        store
            .save(&serde_json::from_value(json.clone()).unwrap())
            .unwrap();
        let mut settings = store.load().unwrap();
        assert!(!settings.check_updates_on_launch);
        assert!(!settings.play_export_sound);
        assert_eq!(serde_json::to_value(&settings).unwrap(), json);
        settings.play_export_sound = true;
        store.save(&settings).unwrap();
        assert!(store.load().unwrap().play_export_sound);
        assert_eq!(store.discover(&settings).unwrap().ffmpeg, pair.ffmpeg);
        settings.custom_ffprobe_path = Some("missing-ffprobe".into());
        assert!(store.discover(&settings).is_err());
    }

    #[test]
    fn corrupt_settings_and_presets_are_preserved_with_warning() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store {
            settings: temp.path().join("settings.json"),
            presets: temp.path().join("presets.json"),
            capabilities: temp.path().join("capabilities.json"),
            binaries: temp.path().join("binaries"),
            warnings: Default::default(),
        };
        assert!(store.warning().is_none());
        for path in [&store.settings, &store.presets] {
            fs::write(path, b"{bad").unwrap();
        }
        assert!(!store.load().unwrap().remember_last_output_folder);
        assert!(store.load_presets().unwrap().is_empty());
        for path in [&store.settings, &store.presets] {
            assert_eq!(fs::read(path.with_added_extension("bad")).unwrap(), b"{bad");
            assert!(!path.exists());
            assert!(store.warning().unwrap().contains(&*path.to_string_lossy()));
        }
        fs::write(&store.settings, b"broken again").unwrap();
        store.load().unwrap();
        assert_eq!(
            fs::read(store.settings.with_added_extension("bad")).unwrap(),
            b"{bad"
        );
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 3);
    }
}
