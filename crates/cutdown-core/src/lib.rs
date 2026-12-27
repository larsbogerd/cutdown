//! Cutdown's media inspection, export planning and execution API.
//! Blocking probes belong on a background thread. Planning performs no I/O.
pub mod capabilities;
pub mod error;
pub mod ffmpeg;
pub mod match_source;
pub mod model;
pub mod naming;
pub mod planner;
pub mod presets;
pub mod probe;
pub mod queue;
pub mod runner;

pub use capabilities::{HardwareCapabilities, ToneMapStrategy, probe_capabilities};
pub use error::{CutdownError, ErrorKind, Result};
pub use ffmpeg::{CheckedFfmpeg, FfmpegPaths, FfmpegVersion};
pub use match_source::match_source_format;
pub use model::*;
pub use planner::{ExportPlan, estimate_export, plan_export};
pub use probe::{MediaInfo, probe_media};
pub use runner::{CancellationToken, run_export};
