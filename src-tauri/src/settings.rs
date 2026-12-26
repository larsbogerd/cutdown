use cutdown_core::{FfmpegPaths, Result};
use serde::{Deserialize, Serialize};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub custom_ffmpeg_path: Option<String>,
    pub custom_ffprobe_path: Option<String>,
    pub remember_last_output_folder: bool,
    pub last_output_folder: Option<String>,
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
}

impl Store {
    pub fn new(app: &AppHandle) -> tauri::Result<Self> {
        let config = app.path().app_config_dir()?;
        Ok(Self {
            settings: config.join("settings.json"),
            presets: config.join("presets.json"),
            capabilities: app.path().app_cache_dir()?.join("capabilities.json"),
            binaries: app.path().resource_dir()?.join("binaries"),
        })
    }

    pub fn load(&self) -> Result<AppSettings> {
        match fs::read(&self.settings) {
            Ok(data) => Ok(serde_json::from_slice(&data)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(AppSettings::default()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn save(&self, settings: &AppSettings) -> Result<()> {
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
        resolve(FfmpegPaths::discover(None, None)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_binary_override() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store {
            settings: temp.path().join("config/settings.json"),
            presets: temp.path().join("config/presets.json"),
            capabilities: temp.path().join("cache/capabilities.json"),
            binaries: temp.path().join("binaries"),
        };
        assert!(!store.load().unwrap().remember_last_output_folder);
        let exe = env::current_exe().unwrap();
        let json = serde_json::json!({
            "customFfmpegPath": exe, "customFfprobePath": exe,
            "rememberLastOutputFolder": true, "lastOutputFolder": "folder #1"
        });
        store
            .save(&serde_json::from_value(json.clone()).unwrap())
            .unwrap();
        let mut settings = store.load().unwrap();
        assert_eq!(serde_json::to_value(&settings).unwrap(), json);
        assert_eq!(store.discover(&settings).unwrap().ffmpeg, exe);
        settings.custom_ffprobe_path = Some("missing-ffprobe".into());
        assert!(store.discover(&settings).is_err());
    }
}
