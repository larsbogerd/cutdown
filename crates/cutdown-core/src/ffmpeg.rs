use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env,
    ffi::OsStr,
    io::{self, Read, Seek},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
};
use wait_timeout::ChildExt;

const VERSION_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// Major and minor number of an FFmpeg release.
pub type Release = (u32, u32);

/// The version that a program reports with `-version`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FfmpegVersion {
    /// Short name for display, such as `9.1` or `N-129410-g7deb6639f9`.
    pub label: String,
    release: Release,
}

impl FfmpegVersion {
    pub fn parse(output: &str) -> Option<Self> {
        let (name, rest) = output.lines().next()?.split_once(" version ")?;
        if !matches!(name, "ffmpeg" | "ffprobe") {
            return None;
        }
        let full = rest.split_whitespace().next()?;
        // Builds from a release branch start with an "n", for example n9.1-7-gb19b76de55.
        let tag = full.strip_prefix('n').unwrap_or(full);
        let end = tag
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(tag.len());
        let label = tag[..end].trim_end_matches('.');
        let mut numbers = label.split('.').map(|n| n.parse::<u32>().ok());
        if let Some(Some(major)) = numbers.next()
            && major < 1000
        {
            let minor = numbers.next().flatten().unwrap_or(0);
            return Some(Self {
                label: label.into(),
                release: (major, minor),
            });
        }
        // Git builds have a commit count or a date instead of a release number. libavutil
        // gets a new major version with each major release: 58 is FFmpeg 6 and 61 is FFmpeg 9.
        let avutil: u32 = output
            .lines()
            .find_map(|line| line.trim().strip_prefix("libavutil"))?
            .split('.')
            .next()?
            .trim()
            .parse()
            .ok()?;
        Some(Self {
            label: full.into(),
            release: (avutil.checked_sub(52)?, 0),
        })
    }

    pub fn is_at_least(&self, minimum: Release) -> bool {
        self.release >= minimum
    }
}

#[derive(Clone)]
enum BinaryCheck {
    Working {
        /// The first line that the program prints.
        banner: String,
        version: Option<FfmpegVersion>,
    },
    TimedOut,
    Broken,
}

type VerifiedCache = HashMap<(PathBuf, Option<SystemTime>), BinaryCheck>;

fn verified_cache() -> &'static Mutex<VerifiedCache> {
    static CACHE: OnceLock<Mutex<VerifiedCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn new_std_command(program: &Path) -> std::process::Command {
    let cmd = std::process::Command::new(program);
    #[cfg(windows)]
    let cmd = {
        use std::os::windows::process::CommandExt;
        let mut cmd = cmd;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    };
    #[cfg(target_os = "linux")]
    let cmd = {
        let mut cmd = cmd;
        if let (Some(appdir), Some(list)) = (env::var_os("APPDIR"), env::var_os("LD_LIBRARY_PATH"))
        {
            match without_appdir(&list, Path::new(&appdir)) {
                Some(list) => cmd.env("LD_LIBRARY_PATH", list),
                None => cmd.env_remove("LD_LIBRARY_PATH"),
            };
        }
        cmd
    };
    cmd
}

/// The library folders that do not belong to the AppImage. An FFmpeg from outside the
/// AppImage must not load the libraries inside it.
#[cfg(any(target_os = "linux", test))]
fn without_appdir(list: &OsStr, appdir: &Path) -> Option<std::ffi::OsString> {
    let kept: Vec<_> = env::split_paths(list)
        .filter(|dir| !dir.as_os_str().is_empty() && !dir.starts_with(appdir))
        .collect();
    if kept.is_empty() {
        return None;
    }
    env::join_paths(kept).ok()
}

pub fn new_tokio_command(program: &Path) -> tokio::process::Command {
    new_std_command(program).into()
}

pub(crate) fn succeeds(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> std::io::Result<bool> {
    cmd.stdin(Stdio::null()).stderr(Stdio::null());
    // On Linux, another thread forking while a freshly written binary is being closed
    // can briefly trigger ETXTBSY (ExecutableFileBusy). Retry briefly before failing.
    let mut attempts = 0;
    let mut child = loop {
        match cmd.spawn() {
            Ok(child) => break child,
            Err(e) if e.kind() == io::ErrorKind::ExecutableFileBusy && attempts < 10 => {
                attempts += 1;
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(e),
        }
    };
    match child.wait_timeout(timeout) {
        Ok(Some(status)) => Ok(status.success()),
        result => {
            let _ = child.kill();
            let _ = child.wait();
            result?;
            Err(std::io::ErrorKind::TimedOut.into())
        }
    }
}

/// What `-version` prints, or `None` when the program fails.
fn version_output(binary: &Path, timeout: Duration) -> io::Result<Option<String>> {
    let mut file = tempfile::tempfile()?;
    let mut cmd = new_std_command(binary);
    if !succeeds(cmd.arg("-version").stdout(file.try_clone()?), timeout)? {
        return Ok(None);
    }
    file.rewind()?;
    let mut text = Vec::new();
    file.read_to_end(&mut text)?;
    Ok(Some(String::from_utf8_lossy(&text).into_owned()))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegPaths {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

/// A pair of programs that starts.
#[derive(Clone, Debug)]
pub struct CheckedFfmpeg {
    pub paths: FfmpegPaths,
    /// `None` when the program was too slow to answer or reports no known version.
    pub version: Option<FfmpegVersion>,
}

/// Which FFmpeg CLI program a binary identifies itself as via `-version`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FfmpegProgram {
    Ffmpeg,
    Ffprobe,
}

fn program_from_banner(banner: &str) -> Option<FfmpegProgram> {
    let (name, _) = banner.split_once(" version ")?;
    match name {
        "ffmpeg" => Some(FfmpegProgram::Ffmpeg),
        "ffprobe" => Some(FfmpegProgram::Ffprobe),
        _ => None,
    }
}

/// Returns whether two paths point to the same underlying file.
pub fn same_binary(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn matches_expected_program(state: &BinaryCheck, expected: FfmpegProgram) -> bool {
    match state {
        BinaryCheck::Working { banner, .. } => program_from_banner(banner) == Some(expected),
        BinaryCheck::TimedOut => true,
        BinaryCheck::Broken => false,
    }
}

impl FfmpegPaths {
    /// Runs both programs. Returns `None` when one of them is missing, broken, points to the
    /// wrong FFmpeg tool, or both paths refer to the same file. A program that is slow to answer
    /// passes, because an antivirus scan can delay the first start.
    pub fn check(&self) -> Option<CheckedFfmpeg> {
        let (ffmpeg, ffmpeg_state) = check_binary(&self.ffmpeg)?;
        let (ffprobe, ffprobe_state) = check_binary(&self.ffprobe)?;
        if same_binary(&ffmpeg, &ffprobe) {
            return None;
        }
        if !matches_expected_program(&ffmpeg_state, FfmpegProgram::Ffmpeg)
            || !matches_expected_program(&ffprobe_state, FfmpegProgram::Ffprobe)
        {
            return None;
        }
        Some(CheckedFfmpeg {
            paths: Self { ffmpeg, ffprobe },
            version: match ffmpeg_state {
                BinaryCheck::Working { version, .. } => version,
                _ => None,
            },
        })
    }

    /// The first pair on `PATH`, or from Homebrew on macOS, that is known to be new enough.
    pub fn find_on_system(minimum: Release) -> Option<CheckedFfmpeg> {
        let mut dirs: Vec<PathBuf> = env::var_os("PATH")
            .map(|path| env::split_paths(&path).collect())
            .unwrap_or_default();
        if cfg!(target_os = "macos") {
            dirs.extend(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
        }
        Self::find_in(dirs, minimum)
    }

    fn find_in(dirs: impl IntoIterator<Item = PathBuf>, minimum: Release) -> Option<CheckedFfmpeg> {
        dirs.into_iter()
            .filter(|dir| dir.is_absolute())
            .filter_map(|dir| Self::in_dir(&dir).check())
            .find(|found| {
                found
                    .version
                    .as_ref()
                    .is_some_and(|version| version.is_at_least(minimum))
            })
    }

    pub fn in_dir(dir: &Path) -> Self {
        let exe = |name: &str| dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
        Self {
            ffmpeg: exe("ffmpeg"),
            ffprobe: exe("ffprobe"),
        }
    }
}

/// The absolute path and state of a program that is not broken.
fn check_binary(path: &Path) -> Option<(PathBuf, BinaryCheck)> {
    let metadata = path.metadata().ok().filter(|m| m.is_file())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    let path = std::path::absolute(path).ok()?;
    let key = (path.clone(), metadata.modified().ok());
    let cached = verified_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&key).cloned());
    let state = cached.unwrap_or_else(|| {
        let state = match version_output(&path, VERSION_CHECK_TIMEOUT) {
            Ok(Some(output)) => BinaryCheck::Working {
                banner: output.lines().next().unwrap_or_default().into(),
                version: FfmpegVersion::parse(&output),
            },
            Ok(None) => BinaryCheck::Broken,
            // Try these again next time. A slow antivirus scan ends at some point.
            Err(e) if e.kind() == io::ErrorKind::TimedOut => return BinaryCheck::TimedOut,
            Err(_) => return BinaryCheck::Broken,
        };
        if let Ok(mut cache) = verified_cache().lock() {
            cache.insert(key, state.clone());
        }
        state
    });
    (!matches!(state, BinaryCheck::Broken)).then_some((path, state))
}

/// Identifies whether a binary reports itself as `ffmpeg` or `ffprobe` via `-version`.
pub fn identify_program(path: &Path) -> Option<FfmpegProgram> {
    match check_binary(path)?.1 {
        BinaryCheck::Working { banner, .. } => program_from_banner(&banner),
        _ => None,
    }
}

/// The first line of `-version`. Only starts the program when no earlier check did.
pub(crate) fn version_banner(path: &Path) -> Option<String> {
    match check_binary(path)?.1 {
        BinaryCheck::Working { banner, .. } => Some(banner),
        _ => None,
    }
}

// For the log drawer only. All execution uses the original argument array.
pub(crate) fn command_log(program: &Path, args: &[impl AsRef<OsStr>]) -> String {
    std::iter::once(program.as_os_str())
        .chain(args.iter().map(AsRef::as_ref))
        .map(|s| {
            let s = s.to_string_lossy();
            if s.is_empty()
                || !s
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_./:=+-".contains(&c))
            {
                format!("'{}'", s.replace('\'', "'\\''"))
            } else {
                s.into_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn logs_quote_shell_metacharacters() {
        assert_eq!(
            command_log(
                Path::new("ffmpeg"),
                &["-map", "[a];$x", "a'b", "#", "x_1./:=+-", ""]
            ),
            r#"ffmpeg -map '[a];$x' 'a'\''b' '#' x_1./:=+- ''"#
        );
    }

    #[test]
    fn reads_release_and_git_versions() {
        let version = |text: &str| FfmpegVersion::parse(text);
        for (text, label, release) in [
            ("ffmpeg version 9.1 Copyright (c) 2000-2026", "9.1", (9, 1)),
            ("ffprobe version 6.1.1-3ubuntu5 Copyright", "6.1.1", (6, 1)),
            ("ffmpeg version 7 Copyright", "7", (7, 0)),
            ("ffmpeg version 10.2 Copyright", "10.2", (10, 2)),
            (
                "ffmpeg version 9.1-https://www.martin-riedl.de Copyright",
                "9.1",
                (9, 1),
            ),
            (
                "ffmpeg version n9.1-7-gb19b76de55-20261130 Copyright",
                "9.1",
                (9, 1),
            ),
            (
                "ffmpeg version N-129410-g7deb6639f9 Copyright\nbuilt with gcc\nlibavutil      61. 19.100 / 61. 19.100",
                "N-129410-g7deb6639f9",
                (9, 0),
            ),
            (
                "ffmpeg version 2024-10-07-git-e1d1ba4cbc Copyright\nlibavutil      59. 41.100 / 59. 41.100",
                "2024-10-07-git-e1d1ba4cbc",
                (7, 0),
            ),
        ] {
            let parsed = version(text).unwrap();
            assert_eq!((parsed.label.as_str(), parsed.release), (label, release));
        }
        for text in [
            "",
            "fake",
            "ffmpeg version",
            "ffmpeg version N-1-g2 Copyright",
        ] {
            assert_eq!(version(text), None);
        }
        let old = version("ffmpeg version 6.0.1 Copyright").unwrap();
        assert!(!old.is_at_least((6, 1)) && old.is_at_least((6, 0)));
        assert!(version("ffmpeg version 10.0").unwrap().is_at_least((9, 1)));
    }

    #[test]
    fn appimage_libraries_stay_out_of_other_programs() {
        let list = |paths: &[&str]| env::join_paths(paths).unwrap();
        let appdir = Path::new("/tmp/.mount_Cutdown");
        assert_eq!(
            without_appdir(
                &list(&[
                    "/tmp/.mount_Cutdown/usr/lib",
                    "/opt/cuda/lib",
                    "",
                    "/tmp/.mount_Cutdown"
                ]),
                appdir
            ),
            Some(list(&["/opt/cuda/lib"]))
        );
        assert_eq!(
            without_appdir(&list(&["/tmp/.mount_Cutdown/usr/lib", ""]), appdir),
            None
        );
    }

    #[cfg(unix)]
    fn write_program(path: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn rejects_a_broken_pair_and_finds_a_working_one() {
        let d = tempfile::tempdir().unwrap();
        let broken = FfmpegPaths::in_dir(d.path());
        assert!(broken.check().is_none());
        for path in [&broken.ffmpeg, &broken.ffprobe] {
            #[cfg(unix)]
            write_program(path, "not a program");
            #[cfg(not(unix))]
            std::fs::write(path, b"not a program").unwrap();
        }
        assert!(broken.check().is_none());
        let found = FfmpegPaths::find_on_system((6, 1)).unwrap();
        assert!(found.version.unwrap().is_at_least((6, 1)));
        assert_eq!(found.paths.check().unwrap().paths, found.paths);
    }

    #[cfg(unix)]
    #[test]
    fn skips_system_versions_that_are_too_old_or_unknown() {
        let d = tempfile::tempdir().unwrap();
        let dirs: Vec<_> = [
            ("old", "6.0 Copyright"),
            ("unknown", "custom-build Copyright"),
            ("new", "6.1.1 Copyright"),
        ]
        .into_iter()
        .map(|(name, version)| {
            let dir = d.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            let pair = FfmpegPaths::in_dir(&dir);
            write_program(
                &pair.ffmpeg,
                &format!("#!/bin/sh\necho 'ffmpeg version {version}'\n"),
            );
            write_program(
                &pair.ffprobe,
                &format!("#!/bin/sh\necho 'ffprobe version {version}'\n"),
            );
            assert!(pair.check().is_some());
            dir
        })
        .collect();
        let new = FfmpegPaths::in_dir(&dirs[2]);
        assert_eq!(
            FfmpegPaths::find_in(dirs.clone(), (6, 1)).unwrap().paths,
            new
        );
        assert!(FfmpegPaths::find_in(dirs[..2].to_vec(), (6, 1)).is_none());
        assert!(FfmpegPaths::find_in(["relative".into()], (0, 0)).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn validates_program_roles_and_rejects_duplicate_or_swapped_pairs() {
        let d = tempfile::tempdir().unwrap();
        let ffmpeg = d.path().join("ffmpeg");
        let ffmpeg_copy = d.path().join("ffmpeg-copy");
        let ffprobe = d.path().join("ffprobe");
        let other = d.path().join("other");
        write_program(&ffmpeg, "#!/bin/sh\necho 'ffmpeg version 9.1 Copyright'\n");
        write_program(
            &ffmpeg_copy,
            "#!/bin/sh\necho 'ffmpeg version 9.1 Copyright'\n",
        );
        write_program(
            &ffprobe,
            "#!/bin/sh\necho 'ffprobe version 9.1 Copyright'\n",
        );
        write_program(&other, "#!/bin/sh\necho 'something else'\n");

        assert_eq!(identify_program(&ffmpeg), Some(FfmpegProgram::Ffmpeg));
        assert_eq!(identify_program(&ffprobe), Some(FfmpegProgram::Ffprobe));
        assert_eq!(identify_program(&other), None);

        // Valid pair passes.
        let valid = FfmpegPaths {
            ffmpeg: ffmpeg.clone(),
            ffprobe: ffprobe.clone(),
        };
        assert_eq!(valid.check().unwrap().version.unwrap().label, "9.1");

        // Duplicate path (same file) is rejected.
        let duplicate = FfmpegPaths {
            ffmpeg: ffmpeg.clone(),
            ffprobe: ffmpeg.clone(),
        };
        assert!(duplicate.check().is_none());

        // Symlink to the same file is also rejected.
        let alias = d.path().join("ffprobe-link");
        std::os::unix::fs::symlink(&ffmpeg, &alias).unwrap();
        assert!(
            FfmpegPaths {
                ffmpeg: ffmpeg.clone(),
                ffprobe: alias,
            }
            .check()
            .is_none()
        );

        // Two distinct ffmpeg binaries cannot fill the ffprobe slot.
        assert!(
            FfmpegPaths {
                ffmpeg: ffmpeg.clone(),
                ffprobe: ffmpeg_copy,
            }
            .check()
            .is_none()
        );

        // Swapped pair is rejected.
        let swapped = FfmpegPaths {
            ffmpeg: ffprobe.clone(),
            ffprobe: ffmpeg.clone(),
        };
        assert!(swapped.check().is_none());

        // Arbitrary working executable that is neither ffmpeg nor ffprobe is rejected.
        assert!(
            FfmpegPaths {
                ffmpeg,
                ffprobe: other,
            }
            .check()
            .is_none()
        );
    }

    #[cfg(unix)]
    #[test]
    fn nonzero_version_is_unavailable() {
        let path = PathBuf::from("/usr/bin/false");
        assert!(
            FfmpegPaths {
                ffmpeg: path.clone(),
                ffprobe: path
            }
            .check()
            .is_none()
        );
    }
}
