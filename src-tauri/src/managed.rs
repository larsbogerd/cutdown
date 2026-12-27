//! The FFmpeg that Cutdown installs itself: the pinned manifest and the folder on disk.
//!
//! Each install gets a new `<build>-<random>` folder. `current.json` names the one in use, so a
//! new version never overwrites a program that is running.
use cutdown_core::{CancellationToken, CutdownError, FfmpegPaths, Result, ffmpeg::Release};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    fs::{self, File, TryLockError},
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

const SCHEMA: u32 = 1;
const RANDOM_LENGTH: usize = 8;
const CURRENT: &str = "current.json";
pub const TEMP_PREFIX: &str = ".tmp-";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDigest {
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Programs {
    pub ffmpeg: FileDigest,
    pub ffprobe: FileDigest,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Archive {
    pub file: String,
    pub size: u64,
    pub sha256: String,
    pub files: Programs,
}

impl Archive {
    /// `scripts/pack-ffmpeg-assets.mjs` replaces the zeros when the archive gets published.
    pub fn is_placeholder(&self) -> bool {
        self.sha256.bytes().all(|b| b == b'0')
    }
}

/// The FFmpeg build that this version of Cutdown was tested with.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    schema: u32,
    pub build: String,
    pub version: String,
    minimum_system_version: String,
    pub base_url: String,
    platforms: BTreeMap<String, Archive>,
}

impl Manifest {
    pub fn load() -> Result<Self> {
        // Lets a development build install a local archive. Release builds ignore it.
        if cfg!(debug_assertions)
            && let Some(path) = env::var_os("CUTDOWN_FFMPEG_MANIFEST")
        {
            return Self::parse(&fs::read_to_string(path)?);
        }
        Self::parse(include_str!("../ffmpeg-manifest.json"))
    }

    pub fn parse(json: &str) -> Result<Self> {
        let manifest: Self = serde_json::from_str(json)?;
        match manifest.problem() {
            Some(problem) => Err(CutdownError::new(format!(
                "The FFmpeg manifest is not valid. {problem}"
            ))),
            None => Ok(manifest),
        }
    }

    fn problem(&self) -> Option<String> {
        if self.schema != SCHEMA {
            return Some(format!("Unknown schema {}.", self.schema));
        }
        if !is_build(&self.build) {
            return Some(format!("Bad build \"{}\".", self.build));
        }
        if parse_release(&self.minimum_system_version).is_none() {
            return Some("Bad minimumSystemVersion.".into());
        }
        let secure = self.base_url.starts_with("https://")
            || (cfg!(debug_assertions) && self.base_url.starts_with("http://127.0.0.1:"));
        if !secure || !self.base_url.ends_with('/') {
            return Some("baseUrl must be an https URL that ends with a slash.".into());
        }
        self.platforms.iter().find_map(|(name, archive)| {
            let digests = [
                (archive.size, &archive.sha256),
                (archive.files.ffmpeg.size, &archive.files.ffmpeg.sha256),
                (archive.files.ffprobe.size, &archive.files.ffprobe.sha256),
            ];
            let valid = is_file_name(&archive.file)
                && digests.iter().all(|(size, hash)| {
                    *size > 0
                        && hash.len() == 64
                        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                });
            (!valid).then(|| format!("Bad entry for {name}."))
        })
    }

    /// The archive for this computer, or `None` when there is no build for it.
    pub fn archive(&self) -> Option<&Archive> {
        self.platforms
            .get(&format!("{}-{}", env::consts::OS, env::consts::ARCH))
    }

    pub fn minimum_system_release(&self) -> Release {
        parse_release(&self.minimum_system_version).unwrap_or_default()
    }

    pub fn is_newer_than(&self, build: &str) -> bool {
        let numbers = |build: &str| -> Vec<u64> {
            build
                .split(|c: char| !c.is_ascii_digit())
                .filter_map(|n| n.parse().ok())
                .collect()
        };
        numbers(&self.build) > numbers(build)
    }
}

fn parse_release(version: &str) -> Option<Release> {
    let (major, minor) = version.split_once('.')?;
    Some((major.parse().ok()?, minor.parse().ok()?))
}

fn is_file_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    matches!(parts.next(), Some(Component::Normal(_)))
        && parts.next().is_none()
        && !name.contains(['/', '\\', ':'])
}

fn is_build(build: &str) -> bool {
    build.starts_with(|c: char| c.is_ascii_alphanumeric())
        && build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

fn is_install_folder(name: &str) -> bool {
    name.rsplit_once('-').is_some_and(|(build, random)| {
        is_build(build)
            && random.len() == RANDOM_LENGTH
            && random.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

/// What `current.json` says. The hashes stay with the install, because the manifest of a later
/// version of Cutdown only knows its own build.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Install {
    schema: u32,
    pub build: String,
    pub version: String,
    pub folder: String,
    files: Programs,
}

impl Install {
    pub fn new(manifest: &Manifest, archive: &Archive, folder: String) -> Self {
        Self {
            schema: SCHEMA,
            build: manifest.build.clone(),
            version: manifest.version.clone(),
            folder,
            files: archive.files.clone(),
        }
    }
}

pub struct Managed {
    root: PathBuf,
    /// Shared by all running copies of Cutdown. Holding it keeps the installs on disk.
    in_use: Option<File>,
}

impl Managed {
    pub fn new(root: PathBuf) -> Self {
        Self { root, in_use: None }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn dir(&self, install: &Install) -> PathBuf {
        self.root.join(&install.folder)
    }

    fn read_current(&self) -> io::Result<Option<Install>> {
        let data = match fs::read(self.root.join(CURRENT)) {
            Ok(data) => data,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let install: Install = serde_json::from_slice(&data)?;
        if install.schema != SCHEMA || !is_install_folder(&install.folder) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Some(install))
    }

    pub fn current(&self) -> Option<Install> {
        self.read_current().ok().flatten()
    }

    /// A new folder for one install. It disappears again unless the caller keeps it.
    pub fn new_folder(root: &Path, build: &str) -> io::Result<tempfile::TempDir> {
        tempfile::Builder::new()
            .prefix(&format!("{build}-"))
            .rand_bytes(RANDOM_LENGTH)
            .tempdir_in(root)
    }

    /// Switches to another install in one step.
    pub fn set_current(root: &Path, install: &Install) -> io::Result<()> {
        let file = tempfile::Builder::new()
            .prefix(TEMP_PREFIX)
            .tempfile_in(root)?;
        serde_json::to_writer_pretty(&file, install)?;
        file.as_file().sync_all()?;
        file.persist(root.join(CURRENT)).map_err(|e| e.error)?;
        Ok(())
    }

    /// Whether the programs on disk still have the hashes they were installed with.
    pub fn is_intact(&self, install: &Install, manifest: &Manifest) -> bool {
        let pinned = manifest
            .archive()
            .filter(|_| manifest.build == install.build)
            .map(|archive| &archive.files);
        let files = pinned.unwrap_or(&install.files);
        programs_match(&self.dir(install), files, &CancellationToken::new()).unwrap_or(false)
    }

    /// Removes old and unfinished installs. Call this once, when Cutdown starts. Returns whether
    /// this is the only running copy of Cutdown. If it is not, another copy can still use an old
    /// install or be busy with a new one, so everything stays.
    pub fn sweep(&mut self, keep: &[PathBuf]) -> bool {
        let locked = fs::create_dir_all(&self.root).and_then(|()| {
            File::options()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(self.root.join(".in-use"))
        });
        let Ok(lock) = locked else {
            return false;
        };
        let alone = match lock.try_lock() {
            Ok(()) => {
                if let Err(e) = self.remove_unused(keep) {
                    eprintln!("Could not remove old FFmpeg versions. {e}");
                }
                lock.unlock().is_ok()
            }
            Err(TryLockError::WouldBlock) => false,
            Err(TryLockError::Error(_)) => return false,
        };
        if lock.lock_shared().is_ok() {
            self.in_use = Some(lock);
        }
        alone
    }

    fn remove_unused(&self, keep: &[PathBuf]) -> io::Result<()> {
        // Keeps everything when current.json exists but cannot be read.
        let current = self.read_current()?;
        for entry in fs::read_dir(&self.root)?.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let path = entry.path();
            // file_type does not follow links, so a link is neither a file nor a folder here.
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_file() && name.starts_with(TEMP_PREFIX) {
                let _ = fs::remove_file(path);
            } else if kind.is_dir()
                && is_install_folder(&name)
                && current.as_ref().is_none_or(|c| c.folder != name)
                && !keep.iter().any(|used| used.starts_with(&path))
            {
                let _ = fs::remove_dir_all(path);
            }
        }
        Ok(())
    }
}

/// Removes the FFmpeg that an older installer left next to Cutdown. Only touches the two programs.
pub fn remove_leftover(dir: &Path, keep: &[PathBuf]) {
    if keep.iter().any(|used| used.starts_with(dir)) {
        return;
    }
    let pair = FfmpegPaths::in_dir(dir);
    for path in [pair.ffmpeg, pair.ffprobe] {
        let _ = fs::remove_file(path);
    }
    // Fails when there is something else in the folder, which is fine.
    let _ = fs::remove_dir(dir);
}

pub fn programs_match(
    dir: &Path,
    expected: &Programs,
    token: &CancellationToken,
) -> io::Result<bool> {
    let pair = FfmpegPaths::in_dir(dir);
    Ok(file_matches(&pair.ffmpeg, &expected.ffmpeg, token)?
        && file_matches(&pair.ffprobe, &expected.ffprobe, token)?)
}

fn file_matches(path: &Path, expected: &FileDigest, token: &CancellationToken) -> io::Result<bool> {
    let mut file = File::open(path)?;
    if file.metadata()?.len() != expected.size {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        if token.is_cancelled() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        match file.read(&mut buffer)? {
            0 => return Ok(format!("{:x}", hash.finalize()) == expected.sha256),
            n => hash.update(&buffer[..n]),
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::{Value, json};

    pub fn digest(data: &[u8]) -> FileDigest {
        FileDigest {
            size: data.len() as u64,
            sha256: format!("{:x}", Sha256::digest(data)),
        }
    }

    fn manifest_json() -> Value {
        let file = json!({ "size": 1, "sha256": "ab".repeat(32) });
        json!({
            "schema": 1, "build": "9.1-1", "version": "9.1", "minimumSystemVersion": "6.1",
            "baseUrl": "https://example.com/ffmpeg/",
            "platforms": {
                format!("{}-{}", env::consts::OS, env::consts::ARCH): {
                    "file": "ffmpeg.tar.xz", "size": 1, "sha256": "ab".repeat(32),
                    "files": { "ffmpeg": file, "ffprobe": file }
                }
            }
        })
    }

    pub fn manifest() -> Manifest {
        Manifest::parse(&manifest_json().to_string()).unwrap()
    }

    /// Writes an install with these program contents and makes it the current one.
    pub fn install(root: &Path, manifest: &Manifest, contents: [&[u8]; 2]) -> Install {
        fs::create_dir_all(root).unwrap();
        let folder = Managed::new_folder(root, &manifest.build).unwrap().keep();
        let pair = FfmpegPaths::in_dir(&folder);
        fs::write(pair.ffmpeg, contents[0]).unwrap();
        fs::write(pair.ffprobe, contents[1]).unwrap();
        let mut install = Install::new(
            manifest,
            manifest.archive().unwrap(),
            folder.file_name().unwrap().to_str().unwrap().into(),
        );
        install.files = Programs {
            ffmpeg: digest(contents[0]),
            ffprobe: digest(contents[1]),
        };
        Managed::set_current(root, &install).unwrap();
        install
    }

    #[test]
    fn the_shipped_manifest_covers_every_platform() {
        let manifest = Manifest::parse(include_str!("../ffmpeg-manifest.json")).unwrap();
        assert_eq!(
            manifest.platforms.keys().collect::<Vec<_>>(),
            ["linux-x86_64", "macos-aarch64", "windows-x86_64"]
        );
        assert_eq!(manifest.minimum_system_release(), (6, 1));
        assert!(manifest.build.starts_with(&manifest.version));
        assert_eq!(
            manifest.base_url,
            format!(
                "https://github.com/larsbogerd/cutdown/releases/download/ffmpeg-{}/",
                manifest.build
            )
        );
        for (platform, archive) in &manifest.platforms {
            assert!(archive.file.ends_with(&format!("-{platform}.tar.xz")));
            assert!(archive.size < archive.files.ffmpeg.size);
        }
    }

    #[test]
    fn rejects_manifests_that_could_misdirect_a_download() {
        assert!(!manifest().archive().unwrap().is_placeholder());
        let platform = format!("{}-{}", env::consts::OS, env::consts::ARCH);
        let change = |path: &str, value: Value| {
            let mut json = manifest_json();
            *json
                .pointer_mut(&path.replace("ARCHIVE", &format!("platforms/{platform}")))
                .unwrap() = value;
            Manifest::parse(&json.to_string())
        };
        for (path, value) in [
            ("/schema", json!(2)),
            ("/build", json!("../9.1")),
            ("/build", json!("")),
            ("/minimumSystemVersion", json!("new")),
            ("/baseUrl", json!("http://example.com/ffmpeg/")),
            ("/baseUrl", json!("https://example.com/ffmpeg")),
            ("/ARCHIVE/file", json!("../ffmpeg.tar.xz")),
            ("/ARCHIVE/file", json!("https://example.com/x")),
            ("/ARCHIVE/size", json!(0)),
            ("/ARCHIVE/sha256", json!("ab")),
            ("/ARCHIVE/files/ffprobe/sha256", json!("AB".repeat(32))),
        ] {
            assert!(change(path, value).is_err(), "{path}");
        }
        let placeholder = change("/ARCHIVE/sha256", json!("0".repeat(64))).unwrap();
        assert!(placeholder.archive().unwrap().is_placeholder());
    }

    #[test]
    fn compares_builds_by_number() {
        let mut manifest = manifest();
        manifest.build = "9.10-2".into();
        for older in ["9.1-1", "9.9-4", "9.10-1", "8.1-12"] {
            assert!(manifest.is_newer_than(older), "{older}");
        }
        for same_or_newer in ["9.10-2", "9.10-10", "10.0-1"] {
            assert!(!manifest.is_newer_than(same_or_newer), "{same_or_newer}");
        }
    }

    #[test]
    fn finds_changed_and_missing_programs() {
        let dir = tempfile::tempdir().unwrap();
        let managed = Managed::new(dir.path().join("ffmpeg"));
        assert!(managed.current().is_none());
        // Another build than the manifest, so the hashes in current.json count.
        let mut manifest = manifest();
        manifest.build = "9.0-3".into();
        let install = install(managed.root(), &manifest, [b"one", b"two"]);
        manifest.build = "9.1-1".into();
        assert_eq!(managed.current().as_ref(), Some(&install));
        assert!(managed.is_intact(&install, &manifest));

        let pair = FfmpegPaths::in_dir(&managed.dir(&install));
        fs::write(&pair.ffprobe, b"tw0").unwrap();
        assert!(!managed.is_intact(&install, &manifest));
        fs::write(&pair.ffprobe, b"two").unwrap();
        assert!(managed.is_intact(&install, &manifest));
        fs::remove_file(&pair.ffmpeg).unwrap();
        assert!(!managed.is_intact(&install, &manifest));

        // The manifest has the last word about its own build.
        fs::write(&pair.ffmpeg, b"one").unwrap();
        manifest.build = "9.0-3".into();
        assert!(!managed.is_intact(&install, &manifest));
    }

    #[test]
    fn ignores_a_current_file_that_points_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        let managed = Managed::new(dir.path().to_owned());
        let mut install = install(dir.path(), &manifest(), [b"one", b"two"]);
        for folder in ["../9.1-1-abcdefgh", "/9.1-1-abcdefgh", "..", ""] {
            install.folder = folder.into();
            Managed::set_current(dir.path(), &install).unwrap();
            assert!(managed.current().is_none(), "{folder}");
        }
    }

    #[test]
    fn sweep_removes_unused_installs_when_no_other_copy_runs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ffmpeg");
        let manifest = manifest();
        let old = install(&root, &manifest, [b"old", b"old"]);
        let chosen = install(&root, &manifest, [b"chosen", b"chosen"]);
        let current = install(&root, &manifest, [b"new", b"new"]);
        let temp = root.join(".tmp-123");
        let unrelated = root.join("notes");
        fs::write(&temp, b"part").unwrap();
        fs::create_dir(&unrelated).unwrap();

        // Another copy of Cutdown runs, so an old install can still be in use.
        let mut first = Managed::new(root.clone());
        let mut second = Managed::new(root.clone());
        let keep = [root.join(&chosen.folder).join("ffmpeg")];
        let other = File::create(root.join(".in-use")).unwrap();
        other.lock_shared().unwrap();
        assert!(!first.sweep(&keep));
        assert!(first.dir(&old).exists() && temp.exists());

        drop(other);
        drop(first);
        let mut first = Managed::new(root.clone());
        assert!(first.sweep(&keep));
        assert!(!first.dir(&old).exists() && !temp.exists());
        assert!(first.dir(&current).exists() && first.dir(&chosen).exists());
        assert!(unrelated.exists());
        assert!(!second.sweep(&[]));
        assert!(first.dir(&chosen).exists());
    }

    #[test]
    fn sweep_keeps_everything_when_the_current_install_is_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let mut managed = Managed::new(dir.path().to_owned());
        let install = install(dir.path(), &manifest(), [b"one", b"two"]);
        fs::write(dir.path().join(CURRENT), b"{bad").unwrap();
        assert!(managed.sweep(&[]));
        assert!(managed.dir(&install).exists() && managed.current().is_none());
    }

    #[test]
    fn leftover_cleanup_spares_chosen_and_unknown_files() {
        let dir = tempfile::tempdir().unwrap();
        let binaries = dir.path().join("binaries");
        let pair = FfmpegPaths::in_dir(&binaries);
        let create = || {
            fs::create_dir_all(&binaries).unwrap();
            fs::write(&pair.ffmpeg, b"x").unwrap();
            fs::write(&pair.ffprobe, b"x").unwrap();
        };
        create();
        remove_leftover(&binaries, std::slice::from_ref(&pair.ffprobe));
        assert!(pair.ffmpeg.exists() && pair.ffprobe.exists());
        remove_leftover(&binaries, &[]);
        assert!(!binaries.exists());

        create();
        let other = binaries.join("notes.txt");
        fs::write(&other, b"mine").unwrap();
        remove_leftover(&binaries, &[]);
        assert!(!pair.ffmpeg.exists() && other.exists());
    }
}
