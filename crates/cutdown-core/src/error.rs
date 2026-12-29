use serde::{Deserialize, Serialize};
use thiserror::Error;

pub type Result<T> = std::result::Result<T, CutdownError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    #[default]
    Other,
    Cancelled,
    Infeasible,
    DiskFull,
    CorruptInput,
    HardwareRejected,
}

#[derive(Debug, Clone, Serialize, Deserialize, Error)]
#[serde(rename_all = "camelCase")]
#[error("{summary}")]
pub struct CutdownError {
    #[serde(default)]
    pub kind: ErrorKind,
    pub summary: String,
    pub ffmpeg_command: Option<String>,
    pub ffmpeg_stderr: Option<String>,
}

impl CutdownError {
    pub fn new(summary: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::Other,
            summary: summary.into(),
            ffmpeg_command: None,
            ffmpeg_stderr: None,
        }
    }

    fn classified(mut self, kind: ErrorKind) -> Self {
        self.kind = kind;
        self
    }

    pub fn cancelled() -> Self {
        Self::new("Export cancelled.").classified(ErrorKind::Cancelled)
    }
    pub fn infeasible() -> Self {
        Self::new(
            "This size limit is too small. Shorten the clip, lower the resolution or raise the limit.",
        ).classified(ErrorKind::Infeasible)
    }

    pub fn gif_too_large(smallest_bytes: u64, limit_bytes: u64) -> Self {
        let mb = |bytes: u64| bytes as f64 / 1e6;
        Self::new(format!(
            "The smallest GIF was {:.1} MB, over the {} MB limit. Shorten the clip, raise the speed or allow a larger file.",
            // Rounded up, or it could read as the limit itself.
            (mb(smallest_bytes) * 10.0).ceil() / 10.0,
            mb(limit_bytes)
        ))
        .classified(ErrorKind::Infeasible)
    }

    pub fn with_log(mut self, command: String, stderr: String) -> Self {
        self.ffmpeg_command = Some(command);
        self.ffmpeg_stderr = Some(stderr);
        self
    }

    pub fn from_ffmpeg(command: String, stderr: String, hardware: bool) -> Self {
        let detail = stderr.to_ascii_lowercase();
        let mut kind = ErrorKind::Other;
        let message = if detail.contains("no space left")
            || detail.contains("disk full")
            || detail.contains("not enough space")
        {
            kind = ErrorKind::DiskFull;
            "The disk is full. Free up space or choose another folder."
        } else if [
            "invalid data",
            "moov atom not found",
            "corrupt",
            "error while decoding",
        ]
        .iter()
        .any(|s| detail.contains(s))
        {
            kind = ErrorKind::CorruptInput;
            "This file appears damaged or incomplete. Try another copy."
        } else if detail.contains("permission denied") {
            "Access denied. Check file and folder permissions."
        } else if detail.contains("no such file") {
            "A file or folder is missing. Check the source and output paths."
        } else if hardware
            || ["videotoolbox", "nvenc", "_amf", "_qsv", "vaapi"]
                .iter()
                .any(|s| detail.contains(s))
        {
            kind = ErrorKind::HardwareRejected;
            "The graphics hardware rejected these settings. Try software encoding."
        } else {
            "FFmpeg could not process this clip. Check the log for details."
        };
        Self::new(message)
            .classified(kind)
            .with_log(command, stderr)
    }
}
impl From<std::io::Error> for CutdownError {
    fn from(e: std::io::Error) -> Self {
        if e.kind() == std::io::ErrorKind::StorageFull {
            Self::new("The disk is full. Free up space or choose another folder.")
                .classified(ErrorKind::DiskFull)
        } else {
            Self::new(format!("Could not access a file or program. {e}"))
        }
    }
}
impl From<serde_json::Error> for CutdownError {
    fn from(e: serde_json::Error) -> Self {
        Self::new(format!("Could not read or write JSON data. {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnoses_common_failures_and_retains_logs() {
        for (stderr, expected) in [
            ("No space left on device", ErrorKind::DiskFull),
            (
                "Invalid data found when processing input",
                ErrorKind::CorruptInput,
            ),
            ("Error initializing h264_nvenc", ErrorKind::HardwareRejected),
        ] {
            let err = CutdownError::from_ffmpeg("ffmpeg".into(), stderr.into(), false);
            assert_eq!(err.kind, expected);
            assert_eq!(err.ffmpeg_stderr.as_deref(), Some(stderr));
            assert_eq!(err.ffmpeg_command.as_deref(), Some("ffmpeg"));
        }
    }
}
