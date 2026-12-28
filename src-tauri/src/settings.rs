use crate::managed::{self, Install, Managed, Manifest};
use cutdown_core::{
    CheckedFfmpeg, CutdownError, FfmpegPaths, Result,
    ffmpeg::{FfmpegProgram, identify_program, same_binary},
    presets::Preset,
};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::{
    env,
    ffi::OsStr,
    fs, io,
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
    /// The window size of the last run. Only the backend changes this.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_size: Option<WindowSize>,
}

/// Inner size of the main window in logical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct WindowSize {
    pub width: f64,
    pub height: f64,
}

impl WindowSize {
    /// Fits the size on a screen. The minimum wins when the screen is smaller than that.
    pub fn clamped(self, min: Self, max: Self) -> Self {
        Self {
            width: self.width.min(max.width).max(min.width),
            height: self.height.min(max.height).max(min.height),
        }
    }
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
            window_size: None,
        }
    }
}

impl AppSettings {
    pub fn custom_ffmpeg(&self) -> [Option<PathBuf>; 2] {
        [&self.custom_ffmpeg_path, &self.custom_ffprobe_path].map(|path| {
            path.as_deref()
                .filter(|path| !path.trim().is_empty())
                .map(PathBuf::from)
        })
    }

    fn chosen_files(&self) -> Vec<PathBuf> {
        self.custom_ffmpeg().into_iter().flatten().collect()
    }
}

/// Where the active FFmpeg comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FfmpegSource {
    Custom,
    Portable,
    Managed,
    Bundled,
    System,
    Missing,
}

/// What the user can do about FFmpeg.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum FfmpegState {
    UpToDate,
    UpdateAvailable,
    Damaged,
    NotManaged,
    Missing,
    CustomInvalid,
    Portable,
}

/// Why automatic in-app updates are disabled for this copy of Cutdown.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ManualUpdateKind {
    Portable,
    LinuxPackage,
}

fn detect_linux_package(target_os: &str, appimage_env: Option<&OsStr>) -> bool {
    target_os == "linux" && !appimage_env.is_some_and(|v| !v.is_empty())
}

fn manual_update_kind(is_portable: bool, linux_package: bool) -> Option<ManualUpdateKind> {
    if is_portable {
        Some(ManualUpdateKind::Portable)
    } else if linux_package {
        Some(ManualUpdateKind::LinuxPackage)
    } else {
        None
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegStatus {
    available: bool,
    source: FfmpegSource,
    status: FfmpegState,
    /// The active version, if it is known.
    version: Option<String>,
    managed_build: Option<String>,
    target_build: String,
    target_version: String,
    /// `None` when there is no download for this computer.
    download_size_bytes: Option<u64>,
    ffmpeg_path: Option<PathBuf>,
    ffprobe_path: Option<PathBuf>,
    error: Option<String>,
    is_portable: bool,
    manual_update: Option<ManualUpdateKind>,
}

/// The FFmpeg that Cutdown uses, and the managed install even when that is not the active one.
pub struct Discovery {
    pub source: FfmpegSource,
    pub paths: Result<FfmpegPaths>,
    version: Option<String>,
    pub managed: Option<Install>,
}

pub struct Store {
    settings: PathBuf,
    pub presets: PathBuf,
    pub capabilities: PathBuf,
    /// The FFmpeg folder of a portable copy, which has a `portable.txt` next to the program.
    portable: Option<PathBuf>,
    /// True on Linux when not running from an AppImage (for example, a `.deb` installation).
    linux_package: bool,
    pub managed: Managed,
    pub manifest: Manifest,
    /// Comes with a full installer, or stays behind when a slim version replaces an old one.
    bundled: PathBuf,
    /// Whether this was the only running copy of Cutdown when it started.
    alone: bool,
    warnings: Mutex<Vec<String>>,
}

impl Store {
    pub fn new(app: &AppHandle) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let config = app.path().app_config_dir()?;
        Ok(Self {
            warnings: Default::default(),
            portable: env::current_exe()
                .ok()
                .and_then(|exe| portable_binaries(exe.parent()?)),
            linux_package: detect_linux_package(
                env::consts::OS,
                env::var_os("APPIMAGE").as_deref(),
            ),
            managed: Managed::new(app.path().app_local_data_dir()?.join("ffmpeg")),
            manifest: Manifest::load()?,
            settings: config.join("settings.json"),
            presets: config.join("presets.json"),
            capabilities: app.path().app_cache_dir()?.join("capabilities.json"),
            bundled: app.path().resource_dir()?.join("binaries"),
            alone: false,
        })
    }

    /// Removes FFmpeg versions that nothing uses any more. Call this once, when Cutdown starts.
    pub fn sweep(&mut self, settings: &AppSettings) {
        self.alone = self.managed.sweep(&settings.chosen_files());
    }

    /// The Windows installer does not remove files that a new version no longer contains, so
    /// this removes an old bundled FFmpeg when the managed one works.
    pub fn remove_leftover(&self, found: &Discovery, settings: &AppSettings) {
        if cfg!(windows)
            && self.alone
            && found.source == FfmpegSource::Managed
            && self.portable.is_none()
        {
            managed::remove_leftover(&self.bundled, &settings.chosen_files());
        }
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

    pub fn discover(&self, settings: &AppSettings, damaged: Option<&str>) -> Discovery {
        let managed = self.managed.current();
        let managed_damaged = managed
            .as_ref()
            .is_some_and(|install| damaged == Some(install.folder.as_str()));
        let usable_managed = managed.as_ref().filter(|_| !managed_damaged);
        let custom = settings.custom_ffmpeg();
        let (source, found) = if custom.iter().any(Option::is_some) {
            // Never use something else when the chosen files are broken.
            (
                FfmpegSource::Custom,
                self.find_custom(custom, usable_managed),
            )
        } else {
            self.find_automatic(usable_managed)
                .map_or((FfmpegSource::Missing, None), |(source, found)| {
                    (source, Some(found))
                })
        };
        let version = match (source, usable_managed) {
            (FfmpegSource::Managed, Some(install)) => Some(install.version.clone()),
            _ => found
                .as_ref()
                .and_then(|found| Some(found.version.as_ref()?.label.clone())),
        };
        Discovery {
            source,
            paths: found.map(|found| found.paths).ok_or_else(|| {
                CutdownError::new(if source == FfmpegSource::Custom {
                    "The FFmpeg or ffprobe that you chose does not work. Choose other files or use Cutdown's FFmpeg."
                } else if managed_damaged {
                    "Cutdown's FFmpeg files are damaged. Reinstall FFmpeg, or choose an existing one in Settings."
                } else {
                    "Cutdown needs FFmpeg to open and export video. Download it, or choose an existing one in Settings."
                })
            }),
            version,
            managed,
        }
    }

    /// Says why the chosen files cannot be used. `found` is the result of `discover` for them.
    pub fn check_custom(&self, settings: &AppSettings, found: &Discovery) -> Result<()> {
        if found.source != FfmpegSource::Custom || found.paths.is_ok() {
            return Ok(());
        }
        let [ffmpeg, ffprobe] = settings.custom_ffmpeg();
        for (name, path) in [
            ("ffmpeg", ffmpeg.as_deref()),
            ("ffprobe", ffprobe.as_deref()),
        ] {
            if let Some(path) = path
                && !path.is_file()
            {
                return Err(CutdownError::new(format!(
                    "The {name} path does not point to a file."
                )));
            }
        }
        if let (Some(ffmpeg_path), Some(ffprobe_path)) = (ffmpeg.as_deref(), ffprobe.as_deref())
            && same_binary(ffmpeg_path, ffprobe_path)
        {
            return Err(CutdownError::new(
                "Choose separate files for ffmpeg and ffprobe. Both paths point to the same file.",
            ));
        }
        let ffmpeg_role = ffmpeg.as_deref().and_then(identify_program);
        let ffprobe_role = ffprobe.as_deref().and_then(identify_program);
        match (ffmpeg_role, ffprobe_role) {
            (Some(FfmpegProgram::Ffprobe), Some(FfmpegProgram::Ffmpeg)) => {
                return Err(CutdownError::new(
                    "The ffmpeg and ffprobe paths are swapped. Choose ffmpeg for the ffmpeg path and ffprobe for the ffprobe path.",
                ));
            }
            (Some(FfmpegProgram::Ffprobe), _) => {
                return Err(CutdownError::new(
                    "The ffmpeg path points to ffprobe. Choose the ffmpeg program instead.",
                ));
            }
            (_, Some(FfmpegProgram::Ffmpeg)) => {
                return Err(CutdownError::new(
                    "The ffprobe path points to ffmpeg. Choose the ffprobe program instead.",
                ));
            }
            _ => {}
        }
        Err(CutdownError::new(
            "That FFmpeg does not work. Choose other ffmpeg and ffprobe files.",
        ))
    }

    /// The places where Cutdown keeps an FFmpeg of its own, best first.
    fn own_folders(&self, managed: Option<&Install>) -> Vec<(FfmpegSource, PathBuf)> {
        let portable = self.portable.clone();
        let managed = managed.map(|install| self.managed.dir(install));
        [
            (FfmpegSource::Portable, portable),
            (FfmpegSource::Managed, managed),
            (FfmpegSource::Bundled, Some(self.bundled.clone())),
        ]
        .into_iter()
        .filter_map(|(source, dir)| Some((source, dir?)))
        .collect()
    }

    fn find_on_system(&self) -> Option<CheckedFfmpeg> {
        FfmpegPaths::find_on_system(self.manifest.minimum_system_release())
    }

    fn find_automatic(&self, managed: Option<&Install>) -> Option<(FfmpegSource, CheckedFfmpeg)> {
        self.own_folders(managed)
            .into_iter()
            .find_map(|(source, dir)| Some((source, FfmpegPaths::in_dir(&dir).check()?)))
            .or_else(|| Some((FfmpegSource::System, self.find_on_system()?)))
    }

    fn find_custom(
        &self,
        [ffmpeg, ffprobe]: [Option<PathBuf>; 2],
        managed: Option<&Install>,
    ) -> Option<CheckedFfmpeg> {
        let with_custom = |pair: FfmpegPaths| FfmpegPaths {
            ffmpeg: ffmpeg.clone().unwrap_or(pair.ffmpeg),
            ffprobe: ffprobe.clone().unwrap_or(pair.ffprobe),
        };
        if ffmpeg.is_some() && ffprobe.is_some() {
            return with_custom(FfmpegPaths::in_dir(Path::new(""))).check();
        }
        // One chosen file can use its companion from the same folder, or else from Cutdown.
        let beside = ffmpeg.as_deref().or(ffprobe.as_deref())?.parent();
        beside
            .map(Path::to_owned)
            .into_iter()
            .chain(self.own_folders(managed).into_iter().map(|(_, dir)| dir))
            .find_map(|dir| with_custom(FfmpegPaths::in_dir(&dir)).check())
            .or_else(|| with_custom(self.find_on_system()?.paths).check())
    }

    /// `damaged` is the folder of a managed install with changed files.
    pub fn ffmpeg_status(&self, found: &Discovery, damaged: Option<&str>) -> FfmpegStatus {
        let paths = found.paths.as_ref().ok();
        let managed = found.managed.as_ref();
        // An install that is not in use, although nothing goes before it, does not work.
        let broken = managed.is_some_and(|install| {
            found.source != FfmpegSource::Managed || damaged == Some(install.folder.as_str())
        });
        let status = match found.source {
            FfmpegSource::Portable => FfmpegState::Portable,
            FfmpegSource::Custom if paths.is_none() => FfmpegState::CustomInvalid,
            FfmpegSource::Custom => FfmpegState::NotManaged,
            _ if broken => FfmpegState::Damaged,
            FfmpegSource::Missing => FfmpegState::Missing,
            FfmpegSource::Bundled | FfmpegSource::System => FfmpegState::NotManaged,
            FfmpegSource::Managed
                if managed.is_some_and(|m| self.manifest.is_newer_than(&m.build)) =>
            {
                FfmpegState::UpdateAvailable
            }
            FfmpegSource::Managed => FfmpegState::UpToDate,
        };
        FfmpegStatus {
            available: paths.is_some(),
            source: found.source,
            status,
            version: found.version.clone(),
            managed_build: managed.map(|install| install.build.clone()),
            target_build: self.manifest.build.clone(),
            target_version: self.manifest.version.clone(),
            download_size_bytes: self.manifest.archive().map(|archive| archive.size),
            ffmpeg_path: paths.map(|p| p.ffmpeg.clone()),
            ffprobe_path: paths.map(|p| p.ffprobe.clone()),
            error: found.paths.as_ref().err().map(ToString::to_string),
            is_portable: self.portable.is_some(),
            manual_update: manual_update_kind(self.portable.is_some(), self.linux_package),
        }
    }

    /// The folder of the managed install, if its files changed since they were installed.
    pub fn find_damage(&self) -> Option<String> {
        self.managed
            .current()
            .filter(|install| !self.managed.is_intact(install, &self.manifest))
            .map(|install| install.folder)
    }
}

/// An installed copy can have an old `binaries` folder too, so only the marker file counts.
fn portable_binaries(program_dir: &Path) -> Option<PathBuf> {
    program_dir
        .join("portable.txt")
        .is_file()
        .then(|| program_dir.join("binaries"))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::managed::tests::manifest;
    use serde_json::json;

    pub fn store(root: &Path) -> Store {
        Store {
            warnings: Default::default(),
            settings: root.join("config/settings.json"),
            presets: root.join("config/presets.json"),
            capabilities: root.join("cache/capabilities.json"),
            portable: None,
            linux_package: false,
            managed: Managed::new(root.join("ffmpeg")),
            manifest: manifest(),
            bundled: root.join("bundled"),
            alone: false,
        }
    }

    #[test]
    fn settings_round_trip_and_binary_override() {
        let temp = tempfile::tempdir().unwrap();
        let store = store(temp.path());
        let fresh = store.load().unwrap();
        assert!(!fresh.remember_last_output_folder && fresh.check_updates_on_launch);
        assert!(fresh.play_export_sound);
        let pair = FfmpegPaths::find_on_system((6, 1)).unwrap().paths;
        let mut json = json!({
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
        assert_eq!(old.window_size, None);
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
        let status = |settings: &AppSettings| {
            let found = store.discover(settings, None);
            serde_json::to_value(store.ffmpeg_status(&found, None)).unwrap()
        };
        let chosen = status(&settings);
        assert_eq!(chosen["ffmpegPath"], json!(pair.ffmpeg));
        assert_eq!(chosen["source"], "custom");
        assert_eq!(chosen["status"], "not_managed");
        // One chosen file finds the other one by itself.
        settings.custom_ffprobe_path = Some(" ".into());
        assert_eq!(status(&settings)["ffprobePath"], json!(pair.ffprobe));
        settings.custom_ffprobe_path = Some("missing-ffprobe".into());
        let broken = status(&settings);
        assert_eq!(broken["available"], false);
        assert_eq!(broken["source"], "custom");
        assert_eq!(broken["status"], "custom_invalid");
    }

    #[test]
    fn corrupt_settings_and_presets_are_preserved_with_warning() {
        let temp = tempfile::tempdir().unwrap();
        let store = store(temp.path());
        let config = temp.path().join("config");
        fs::create_dir(&config).unwrap();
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
        assert_eq!(fs::read_dir(config).unwrap().count(), 3);
    }

    #[test]
    fn a_saved_window_size_fits_on_the_screen() {
        let size = |width, height| WindowSize { width, height };
        let (min, max) = (size(1024.0, 680.0), size(1440.0, 847.0));
        assert_eq!(size(1200.0, 800.0).clamped(min, max), size(1200.0, 800.0));
        assert_eq!(size(2560.0, 1400.0).clamped(min, max), max);
        assert_eq!(size(200.0, 100.0).clamped(min, max), min);
        let tiny = size(800.0, 600.0);
        assert_eq!(size(1200.0, 800.0).clamped(min, tiny), min);
    }

    #[test]
    fn only_a_marker_file_makes_a_copy_portable() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("binaries")).unwrap();
        assert_eq!(portable_binaries(temp.path()), None);
        fs::write(temp.path().join("portable.txt"), b"").unwrap();
        assert_eq!(
            portable_binaries(temp.path()),
            Some(temp.path().join("binaries"))
        );
    }

    #[test]
    fn detects_linux_deb_vs_appimage_manual_update_mode() {
        assert!(detect_linux_package("linux", None));
        assert!(detect_linux_package("linux", Some(OsStr::new(""))));
        assert!(!detect_linux_package(
            "linux",
            Some(OsStr::new("/tmp/Cutdown.AppImage"))
        ));
        assert!(!detect_linux_package("macos", None));
        assert!(!detect_linux_package("windows", None));

        assert_eq!(
            manual_update_kind(true, false),
            Some(ManualUpdateKind::Portable)
        );
        assert_eq!(
            manual_update_kind(false, true),
            Some(ManualUpdateKind::LinuxPackage)
        );
        assert_eq!(manual_update_kind(false, false), None);

        let temp = tempfile::tempdir().unwrap();
        let mut store = store(temp.path());
        store.linux_package = true;
        let found = store.discover(&AppSettings::default(), None);
        let status = serde_json::to_value(store.ffmpeg_status(&found, None)).unwrap();
        assert_eq!(status["isPortable"], false);
        assert_eq!(status["manualUpdate"], "linux_package");
    }

    #[cfg(unix)]
    mod discovery {
        use super::*;
        use crate::managed::tests::install;
        use serde_json::Value;
        use std::os::unix::fs::PermissionsExt;

        fn script(program: &str, version: &str) -> String {
            format!("#!/bin/sh\necho '{program} version {version} Copyright'\n")
        }

        fn write_pair(dir: &Path, version: &str) {
            fs::create_dir_all(dir).unwrap();
            let pair = FfmpegPaths::in_dir(dir);
            for (program, path) in [("ffmpeg", pair.ffmpeg), ("ffprobe", pair.ffprobe)] {
                fs::write(&path, script(program, version)).unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }

        fn managed_install(store: &Store, build: &str, version: &str) -> Install {
            let ffmpeg_script = script("ffmpeg", version);
            let ffprobe_script = script("ffprobe", version);
            let mut manifest = store.manifest.clone();
            manifest.build = build.into();
            manifest.version = version.into();
            let install = install(
                store.managed.root(),
                &manifest,
                [ffmpeg_script.as_bytes(), ffprobe_script.as_bytes()],
            );
            write_pair(&store.managed.dir(&install), version);
            install
        }

        fn status(store: &Store, settings: &AppSettings, damaged: Option<&str>) -> Value {
            let found = store.discover(settings, damaged);
            serde_json::to_value(store.ffmpeg_status(&found, damaged)).unwrap()
        }

        fn is(status: &Value, source: &str, state: &str, version: &str) -> bool {
            status["source"] == source && status["status"] == state && status["version"] == version
        }

        #[test]
        fn prefers_portable_then_managed_then_bundled() {
            let temp = tempfile::tempdir().unwrap();
            let mut store = store(temp.path());
            let settings = AppSettings::default();

            // The programs from Homebrew or the PATH are the last choice.
            let system = status(&store, &settings, None);
            assert_eq!(system["source"], "system");
            assert_eq!(system["status"], "not_managed");
            assert_eq!(system["managedBuild"], Value::Null);
            assert_eq!(system["downloadSizeBytes"], 1);

            write_pair(&store.bundled, "8.0");
            let found = status(&store, &settings, None);
            assert!(is(&found, "bundled", "not_managed", "8.0"));

            let old = managed_install(&store, "9.0-4", "9.0");
            let found = status(&store, &settings, None);
            assert!(is(&found, "managed", "update_available", "9.0"));
            assert_eq!(found["managedBuild"], "9.0-4");
            assert_eq!(found["targetBuild"], "9.1-1");
            assert_eq!(found["targetVersion"], "9.1");

            let current = managed_install(&store, "9.1-1", "9.1");
            let found = status(&store, &settings, Some(&old.folder));
            assert!(is(&found, "managed", "up_to_date", "9.1"));
            // When the current managed install is damaged, it must NOT be used even if it
            // still answers `-version`; discovery falls back to the independent bundled copy.
            let found = status(&store, &settings, Some(&current.folder));
            assert!(is(&found, "bundled", "damaged", "8.0"));
            assert_eq!(found["available"], true);
            assert_eq!(found["ffmpegPath"], json!(store.bundled.join("ffmpeg")));

            // A newer build than this version of Cutdown knows is fine.
            managed_install(&store, "9.2-1", "9.2");
            let found = status(&store, &settings, None);
            assert!(is(&found, "managed", "up_to_date", "9.2"));

            let portable = temp.path().join("portable");
            write_pair(&portable, "9.1");
            store.portable = Some(portable);
            let found = status(&store, &settings, None);
            assert!(is(&found, "portable", "portable", "9.1"));
            assert_eq!(found["isPortable"], true);
            assert_eq!(found["manualUpdate"], "portable");
        }

        #[test]
        fn a_broken_managed_install_falls_back_and_asks_for_a_reinstall() {
            let temp = tempfile::tempdir().unwrap();
            let store = store(temp.path());
            write_pair(&store.bundled, "8.0");
            let install = managed_install(&store, "9.1-1", "9.1");
            fs::remove_file(store.managed.dir(&install).join("ffprobe")).unwrap();
            let found = status(&store, &AppSettings::default(), None);
            assert!(is(&found, "bundled", "damaged", "8.0"));
            assert_eq!(store.find_damage(), Some(install.folder));
        }

        #[test]
        fn damaged_managed_install_that_still_runs_is_excluded_and_unavailable_without_fallback() {
            let temp = tempfile::tempdir().unwrap();
            let mut store = store(temp.path());
            // Prevent system PATH fallback so we exercise the unavailable path deterministically.
            store.manifest = Manifest::parse(
                &json!({
                    "schema": 1, "build": "9.1-1", "version": "9.1", "minimumSystemVersion": "999.0",
                    "baseUrl": "https://example.com/ffmpeg/",
                    "platforms": {
                        format!("{}-{}", env::consts::OS, env::consts::ARCH): {
                            "file": "ffmpeg.tar.xz", "size": 1, "sha256": "ab".repeat(32),
                            "files": {
                                "ffmpeg": { "size": 1, "sha256": "ab".repeat(32) },
                                "ffprobe": { "size": 1, "sha256": "ab".repeat(32) }
                            }
                        }
                    }
                })
                .to_string(),
            )
            .unwrap();
            let install = managed_install(&store, "9.1-1", "9.1");
            // Tamper with the binary in a way that still prints a valid `-version` banner.
            let tampered = format!("{}# tampered\n", script("ffmpeg", "9.1"));
            let ffmpeg_path = store.managed.dir(&install).join("ffmpeg");
            fs::write(&ffmpeg_path, tampered).unwrap();
            fs::set_permissions(&ffmpeg_path, fs::Permissions::from_mode(0o755)).unwrap();

            let damaged = store.find_damage();
            assert_eq!(damaged.as_deref(), Some(install.folder.as_str()));
            let found = store.discover(&AppSettings::default(), damaged.as_deref());
            assert_eq!(found.source, FfmpegSource::Missing);
            assert!(found.paths.is_err());
            let status =
                serde_json::to_value(store.ffmpeg_status(&found, damaged.as_deref())).unwrap();
            assert_eq!(status["available"], false);
            assert_eq!(status["status"], "damaged");
            assert_eq!(status["ffmpegPath"], Value::Null);
            assert!(status["error"].as_str().unwrap().contains("damaged"));
        }

        #[test]
        fn a_chosen_ffmpeg_never_falls_back() {
            let temp = tempfile::tempdir().unwrap();
            let store = store(temp.path());
            managed_install(&store, "9.1-1", "9.1");
            let chosen = temp.path().join("chosen");
            write_pair(&chosen, "7.0");
            let mut settings = AppSettings {
                custom_ffmpeg_path: Some(chosen.join("ffmpeg").to_string_lossy().into()),
                ..Default::default()
            };
            let found = status(&store, &settings, None);
            assert!(is(&found, "custom", "not_managed", "7.0"));
            assert_eq!(found["ffprobePath"], json!(chosen.join("ffprobe")));

            // Without a companion, the managed ffprobe helps out.
            fs::remove_file(chosen.join("ffprobe")).unwrap();
            let found = status(&store, &settings, None);
            assert!(is(&found, "custom", "not_managed", "7.0"));

            settings.custom_ffmpeg_path = Some(chosen.join("gone").to_string_lossy().into());
            let found = status(&store, &settings, None);
            assert_eq!(found["status"], "custom_invalid");
            assert_eq!(found["available"], false);
            assert!(found["error"].as_str().unwrap().contains("you chose"));
        }

        #[test]
        fn custom_ffmpeg_validation_rejects_duplicate_swapped_and_wrong_role_paths() {
            let temp = tempfile::tempdir().unwrap();
            let store = store(temp.path());
            let chosen = temp.path().join("chosen");
            write_pair(&chosen, "7.0");
            let ffmpeg = chosen.join("ffmpeg").to_string_lossy().into_owned();
            let ffprobe = chosen.join("ffprobe").to_string_lossy().into_owned();

            // Valid pair succeeds.
            let valid = AppSettings {
                custom_ffmpeg_path: Some(ffmpeg.clone()),
                custom_ffprobe_path: Some(ffprobe.clone()),
                ..Default::default()
            };
            let found = store.discover(&valid, None);
            assert!(found.paths.is_ok());
            assert!(store.check_custom(&valid, &found).is_ok());

            // Duplicate path (same ffmpeg binary for both) is rejected with an actionable error.
            let duplicate = AppSettings {
                custom_ffmpeg_path: Some(ffmpeg.clone()),
                custom_ffprobe_path: Some(ffmpeg.clone()),
                ..Default::default()
            };
            let found = store.discover(&duplicate, None);
            assert!(found.paths.is_err());
            let err = store.check_custom(&duplicate, &found).unwrap_err();
            assert!(err.summary.contains("same file"), "{}", err.summary);

            // Swapped pair is rejected with a swapped message.
            let swapped = AppSettings {
                custom_ffmpeg_path: Some(ffprobe.clone()),
                custom_ffprobe_path: Some(ffmpeg.clone()),
                ..Default::default()
            };
            let found = store.discover(&swapped, None);
            assert!(found.paths.is_err());
            let err = store.check_custom(&swapped, &found).unwrap_err();
            assert!(err.summary.contains("swapped"), "{}", err.summary);

            // Choosing ffmpeg in the ffprobe slot alone is rejected clearly.
            let wrong_ffprobe = AppSettings {
                custom_ffprobe_path: Some(ffmpeg),
                ..Default::default()
            };
            let found = store.discover(&wrong_ffprobe, None);
            assert!(found.paths.is_err());
            let err = store.check_custom(&wrong_ffprobe, &found).unwrap_err();
            assert!(
                err.summary.contains("ffprobe path points to ffmpeg"),
                "{}",
                err.summary
            );

            // Choosing ffprobe in the ffmpeg slot alone is rejected clearly.
            let wrong_ffmpeg = AppSettings {
                custom_ffmpeg_path: Some(ffprobe),
                ..Default::default()
            };
            let found = store.discover(&wrong_ffmpeg, None);
            assert!(found.paths.is_err());
            let err = store.check_custom(&wrong_ffmpeg, &found).unwrap_err();
            assert!(
                err.summary.contains("ffmpeg path points to ffprobe"),
                "{}",
                err.summary
            );
        }

        #[test]
        fn sweep_keeps_an_old_install_that_the_user_chose() {
            let temp = tempfile::tempdir().unwrap();
            let mut store = store(temp.path());
            let chosen = managed_install(&store, "9.0-1", "9.0");
            let unused = managed_install(&store, "9.0-2", "9.0");
            let current = managed_install(&store, "9.1-1", "9.1");
            let program = store.managed.dir(&chosen).join("ffmpeg");
            let settings = AppSettings {
                custom_ffmpeg_path: Some(program.to_string_lossy().into()),
                ..Default::default()
            };
            store.sweep(&settings);
            let found = store.discover(&settings, None);
            assert_eq!(found.source, FfmpegSource::Custom);
            assert_eq!(found.paths.unwrap().ffmpeg, program);
            assert!(store.managed.dir(&current).exists());
            assert!(!store.managed.dir(&unused).exists());
        }
    }
}
