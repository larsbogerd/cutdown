use crate::ffmpeg::{new_std_command, succeeds, version_output};
use crate::{FfmpegPaths, QualityStop, Result, planner::quality_args};
use serde::{Deserialize, Serialize};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    thread,
    time::Duration,
};
const SOFTWARE_TIMEOUT: Duration = Duration::from_secs(12);
const HARDWARE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToneMapStrategy {
    PerceptualScale,
    Libplacebo,
    ZscaleTonemap,
    #[default]
    Unavailable,
}
impl ToneMapStrategy {
    pub fn filter(self) -> Option<String> {
        let conversion = match self {
            Self::PerceptualScale => {
                "scale=out_color_matrix=bt709:out_primaries=bt709:out_transfer=bt709:out_range=tv:intent=perceptual"
            }
            Self::Libplacebo => {
                "libplacebo=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:tonemapping=auto"
            }
            Self::ZscaleTonemap => {
                "zscale=t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv"
            }
            Self::Unavailable => return None,
        };
        Some(format!(
            "{conversion},format=yuv420p,sidedata=mode=delete:type=MASTERING_DISPLAY_METADATA,sidedata=mode=delete:type=CONTENT_LIGHT_LEVEL"
        ))
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderSupport {
    pub quality: bool,
    pub main10: bool,
    pub cbr: bool,
    pub device: Option<PathBuf>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareCapabilities {
    /// Only encoders that successfully produced a frame are present. Includes libopus.
    pub encoders: BTreeMap<String, EncoderSupport>,
    pub tone_map: ToneMapStrategy,
    pub version: String,
}
impl HardwareCapabilities {
    pub fn supports(&self, encoder: &str) -> bool {
        self.encoders.contains_key(encoder)
    }
    pub fn invalidate_encoder(&mut self, encoder: &str, cache_file: Option<&Path>) -> Result<()> {
        self.encoders.remove(encoder);
        if let Some(path) = cache_file
            && let Ok(data) = fs::read(path)
            && let Ok(mut cache) = serde_json::from_slice::<Cache>(&data)
        {
            cache.caps.encoders.remove(encoder);
            save(path, &cache)?;
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct Cache {
    path: PathBuf,
    modified: std::time::SystemTime,
    /// A release that checks other encoders must not reuse this result.
    probed: Vec<String>,
    caps: HardwareCapabilities,
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let dir = std::path::absolute(path)?
        .parent()
        .unwrap_or(Path::new("."))
        .to_path_buf();
    fs::create_dir_all(&dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(&mut temp, value)?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|e| e.error)?;
    Ok(())
}
fn save(path: &Path, cache: &Cache) -> Result<()> {
    write_json(path, cache)
}

fn version(binary: &Path) -> Option<String> {
    let text = version_output(binary, SOFTWARE_TIMEOUT).ok()??;
    text.lines().next().map(str::to_owned)
}

const SILENCE: &str = "anullsrc=r=48000:cl=stereo";
const PQ: &str = "nullsrc=s=256x256:r=24:d=0.1,format=yuv420p10le,geq=lum='64+659*X/255':cb=512:cr=512,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084";
struct Probes<'a> {
    binary: &'a Path,
    timed_out: AtomicBool,
}

impl Probes<'_> {
    fn probe(
        &self,
        timeout: Duration,
        device: Option<&Path>,
        input: &str,
        args: &[String],
    ) -> bool {
        let mut cmd = new_std_command(self.binary);
        cmd.args(["-nostdin", "-hide_banner", "-loglevel", "error"]);
        if let Some(path) = device {
            cmd.arg("-vaapi_device").arg(path);
        }
        let one_frame: &[&str] = if input == SILENCE {
            &["-frames:a", "1"]
        } else {
            &["-frames:v", "1", "-an"]
        };
        succeeds(
            cmd.args(["-f", "lavfi", "-i", input])
                .args(one_frame)
                .args(args)
                .args(["-f", "null", "-"])
                .stdout(Stdio::null()),
            timeout,
        )
        .unwrap_or_else(|e| {
            if e.kind() == std::io::ErrorKind::TimedOut {
                self.timed_out.store(true, Ordering::Relaxed);
            }
            false
        })
    }

    fn check_encoder(&self, name: &str, device: Option<&Path>) -> Option<EncoderSupport> {
        if name == "libopus" {
            let args = ["-c:a".into(), name.to_string()];
            return self
                .probe(SOFTWARE_TIMEOUT, None, SILENCE, &args)
                .then(EncoderSupport::default);
        }
        let software = !name.contains('_') || name == "prores_ks";
        let test = |ten_bit: bool, extra: &[String]| {
            let mut args = vec!["-c:v".into(), name.to_string()];
            if name.ends_with("_videotoolbox") {
                args.extend(["-allow_sw".into(), "0".into()]);
            }
            if name.starts_with("prores") {
                args.extend(["-profile:v".into(), "standard".into()]);
            } else {
                let pix = if ten_bit {
                    if name == "libvpx-vp9" {
                        "yuv420p10le"
                    } else {
                        "p010le"
                    }
                } else {
                    "nv12"
                };
                if device.is_some() {
                    args.extend(["-vf".into(), format!("format={pix},hwupload")]);
                } else if name.contains('_') || ten_bit {
                    args.extend(["-pix_fmt".into(), pix.into()]);
                }
                if ten_bit && name.starts_with("hevc") {
                    args.extend(["-profile:v".into(), "main10".into()]);
                } else if ten_bit && name == "libvpx-vp9" {
                    args.extend(["-profile:v".into(), "2".into()]);
                }
            }
            args.extend_from_slice(extra);
            self.probe(
                if software {
                    SOFTWARE_TIMEOUT
                } else {
                    HARDWARE_TIMEOUT
                },
                device,
                if ten_bit {
                    PQ
                } else {
                    "color=black:s=256x256:d=0.1"
                },
                &args,
            )
        };
        if !test(false, &[]) {
            return None;
        }

        let quality = software
            || name.starts_with("prores")
            || test(false, &quality_args(name, QualityStop::High));
        let main10 =
            (name.starts_with("hevc_") || name.starts_with("av1_") || name == "libvpx-vp9")
                && test(true, &[]);
        let cbr = name == "hevc_videotoolbox"
            && test(
                false,
                &[
                    "-b:v".into(),
                    "1000000".into(),
                    "-constant_bit_rate".into(),
                    "1".into(),
                ],
            );
        Some(EncoderSupport {
            quality,
            main10,
            cbr,
            device: device.map(Path::to_owned),
        })
    }
    fn tone_map(&self) -> ToneMapStrategy {
        [
            ToneMapStrategy::PerceptualScale,
            ToneMapStrategy::Libplacebo,
            ToneMapStrategy::ZscaleTonemap,
        ]
        .into_iter()
        .find(|s| {
            self.probe(
                SOFTWARE_TIMEOUT,
                None,
                PQ,
                &["-vf".into(), s.filter().unwrap()],
            )
        })
        .unwrap_or_default()
    }
}
fn render_nodes() -> Vec<PathBuf> {
    let mut devices: Vec<_> = fs::read_dir("/dev/dri")
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("renderD"))
        .map(|e| e.path())
        .collect();
    devices.sort();
    devices
}

/// Synchronous, bounded live checks. Pass a JSON file path for persistent caching.
pub fn probe_capabilities(paths: &FfmpegPaths, cache_file: Option<&Path>) -> HardwareCapabilities {
    // Separate callers (including concurrent test cases) share the same probe budget.
    static PROBE_LOCK: Mutex<()> = Mutex::new(());
    let _guard = PROBE_LOCK.lock().unwrap();
    let binary = &paths.ffmpeg;
    let version = version(binary).unwrap_or_default();
    let modified = fs::metadata(binary).and_then(|m| m.modified()).ok();
    let mut names = vec![
        "libx264",
        "libx265",
        "libsvtav1",
        "libvpx-vp9",
        "prores_ks",
        "libopus",
    ];
    let devices = if cfg!(target_os = "linux") {
        render_nodes()
    } else {
        vec![]
    };
    if cfg!(target_os = "macos") {
        names.extend([
            "h264_videotoolbox",
            "hevc_videotoolbox",
            "prores_videotoolbox",
        ]);
    } else {
        names.extend([
            "h264_nvenc",
            "hevc_nvenc",
            "av1_nvenc",
            "h264_amf",
            "hevc_amf",
            "av1_amf",
            "h264_qsv",
            "hevc_qsv",
            "av1_qsv",
        ]);
        if !devices.is_empty() {
            names.extend(["h264_vaapi", "hevc_vaapi", "av1_vaapi"]);
        }
    }
    let probed: Vec<String> = names.iter().map(|&name| name.into()).collect();
    if let Some(path) = cache_file
        && !version.is_empty()
        && let Ok(data) = fs::read(path)
        && let Ok(cache) = serde_json::from_slice::<Cache>(&data)
        && cache.path == *binary
        && Some(cache.modified) == modified
        && cache.caps.version == version
        && cache.probed == probed
    {
        return cache.caps;
    }
    let probes = Probes {
        binary,
        timed_out: AtomicBool::new(false),
    };
    // Share the same four slots with the tone mapper. Never hold the work lock during a probe.
    enum Task {
        Encoder(&'static str),
        ToneMap,
    }
    let pending = Mutex::new(names.into_iter().map(Task::Encoder).chain([Task::ToneMap]));
    let caps = Mutex::new(HardwareCapabilities {
        version,
        ..Default::default()
    });
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                loop {
                    let task = pending.lock().unwrap().next();
                    match task {
                        Some(Task::Encoder(name)) => {
                            let support = if name.ends_with("_vaapi") {
                                devices
                                    .iter()
                                    .find_map(|device| probes.check_encoder(name, Some(device)))
                            } else {
                                probes.check_encoder(name, None)
                            };
                            if let Some(support) = support {
                                caps.lock()
                                    .unwrap()
                                    .encoders
                                    .insert(name.to_owned(), support);
                            }
                        }
                        Some(Task::ToneMap) => {
                            let tone_map = probes.tone_map();
                            caps.lock().unwrap().tone_map = tone_map;
                        }
                        None => break,
                    }
                }
            });
        }
    });
    let caps = caps.into_inner().unwrap();
    if let (Some(file), Some(modified)) = (cache_file, modified)
        && !caps.version.is_empty()
        && !probes.timed_out.load(Ordering::Relaxed)
    {
        let _ = save(
            file,
            &Cache {
                path: binary.clone(),
                modified,
                probed,
                caps: caps.clone(),
            },
        );
    }
    caps
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    #[test]
    fn timed_out_hardware_does_not_cache_partial_results() {
        let dir = tempfile::tempdir().unwrap();
        let paths = FfmpegPaths::in_dir(dir.path());
        let file = dir.path().join("capabilities.json");
        fs::write(
            &paths.ffmpeg,
            br#"#!/bin/sh
case "$*" in
    -version) echo fake ;;
    *h264_videotoolbox*|*h264_nvenc*) exec sleep 10 ;;
    *libx265*) exit 0 ;;
    *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&paths.ffmpeg, fs::Permissions::from_mode(0o755)).unwrap();
        let caps = probe_capabilities(&paths, Some(&file));
        assert!(caps.supports("libx265"));
        assert!(!caps.version.is_empty());
        assert!(!file.exists());
    }
}
