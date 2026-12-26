use crate::{CutdownError, Result};
use serde::{Deserialize, Serialize};
use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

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
            std::path::absolute(path).ok()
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
            if s.contains([' ', '"', '\'', '\n', '\t']) {
                format!("{s:?}")
            } else {
                s.into_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}
