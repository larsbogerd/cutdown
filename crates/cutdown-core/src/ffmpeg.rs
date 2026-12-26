use crate::{CutdownError, Result};
use serde::{Deserialize, Serialize};
use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use wait_timeout::ChildExt;

pub fn new_std_command(program: &Path) -> std::process::Command {
    let cmd = std::process::Command::new(program);
    #[cfg(windows)]
    let cmd = {
        use std::os::windows::process::CommandExt;
        let mut cmd = cmd;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    };
    cmd
}

pub fn new_tokio_command(program: &Path) -> tokio::process::Command {
    new_std_command(program).into()
}

pub(crate) fn succeeds(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> std::io::Result<bool> {
    let mut child = cmd.stdin(Stdio::null()).stderr(Stdio::null()).spawn()?;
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegPaths {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

impl FfmpegPaths {
    /// An explicit override is a pair of executable paths. Fail visibly on a broken override.
    pub fn discover(custom: Option<&Self>, bundled_dir: Option<&Path>) -> Result<Self> {
        if let Some(paths) = custom {
            return paths.checked().ok_or_else(|| {
                CutdownError::new("Check the custom FFmpeg and ffprobe paths in Settings.")
            });
        }
        let mut dirs: Vec<_> = bundled_dir.into_iter().map(PathBuf::from).collect();
        if let Some(path) = env::var_os("PATH") {
            dirs.extend(env::split_paths(&path).filter(|p| p.is_absolute()));
        }
        if cfg!(target_os = "macos") {
            dirs.extend(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
        }
        dirs.iter()
            .find_map(|dir| Self::in_dir(dir).checked())
            .ok_or_else(|| {
                CutdownError::new(
                    "Could not find FFmpeg and ffprobe. Choose their paths in Settings.",
                )
            })
    }
    pub fn in_dir(dir: &Path) -> Self {
        let exe = |name: &str| dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
        Self {
            ffmpeg: exe("ffmpeg"),
            ffprobe: exe("ffprobe"),
        }
    }
    fn checked(&self) -> Option<Self> {
        fn executable(path: &Path) -> Option<PathBuf> {
            let metadata = path.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if metadata.permissions().mode() & 0o111 == 0 {
                    return None;
                }
            }
            let path = std::path::absolute(path).ok()?;
            succeeds(
                new_std_command(&path).arg("-version").stdout(Stdio::null()),
                Duration::from_secs(3),
            )
            .ok()?
            .then_some(path)
        }
        Some(Self {
            ffmpeg: executable(&self.ffmpeg)?,
            ffprobe: executable(&self.ffprobe)?,
        })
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
    fn rejects_broken_bundle_and_discovers_working_pair() {
        let d = tempfile::tempdir().unwrap();
        let broken = FfmpegPaths::in_dir(d.path());
        for path in [&broken.ffmpeg, &broken.ffprobe] {
            std::fs::write(path, b"not a program").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        assert!(broken.checked().is_none());
        assert_ne!(
            FfmpegPaths::discover(None, Some(d.path())).unwrap().ffmpeg,
            broken.ffmpeg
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
            .checked()
            .is_none()
        );
    }
}
