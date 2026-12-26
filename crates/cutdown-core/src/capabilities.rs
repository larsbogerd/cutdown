use crate::{FfmpegPaths, QualityStop, Result, planner::quality_args};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Seek},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;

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
    /// Only encoders that successfully produced a frame are present.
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

fn succeeds(cmd: &mut Command) -> bool {
    let Ok(mut child) = cmd.stdin(Stdio::null()).stderr(Stdio::null()).spawn() else {
        return false;
    };
    match child.wait_timeout(Duration::from_secs(3)) {
        Ok(Some(status)) => status.success(),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            false
        }
    }
}
fn version(binary: &Path) -> Option<String> {
    let mut file = tempfile::tempfile().ok()?;
    if !succeeds(
        Command::new(binary)
            .arg("-version")
            .stdout(file.try_clone().ok()?),
    ) {
        return None;
    }
    file.rewind().ok()?;
    let mut text = String::new();
    file.read_to_string(&mut text).ok()?;
    text.lines().next().map(str::to_owned)
}

const PQ: &str = "nullsrc=s=256x256:r=24:d=0.1,format=yuv420p10le,geq=lum='64+659*X/255':cb=512:cr=512,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084";
fn probe(binary: &Path, device: Option<&Path>, input: &str, args: &[String]) -> bool {
    let mut cmd = Command::new(binary);
    cmd.args(["-nostdin", "-hide_banner", "-loglevel", "error"]);
    if let Some(path) = device {
        cmd.arg("-vaapi_device").arg(path);
    }
    succeeds(
        cmd.args(["-f", "lavfi", "-i", input, "-frames:v", "1", "-an"])
            .args(args)
            .args(["-f", "null", "-"])
            .stdout(Stdio::null()),
    )
}

fn check_encoder(binary: &Path, name: &str, device: Option<&Path>) -> Option<EncoderSupport> {
    let test = |ten_bit: bool, extra: &[String]| {
        let mut args = vec!["-c:v".into(), name.to_string()];
        if name.ends_with("_videotoolbox") {
            args.extend(["-allow_sw".into(), "0".into()]);
        }
        if name.starts_with("prores") {
            args.extend(["-profile:v".into(), "standard".into()]);
        } else {
            let pix = if ten_bit { "p010le" } else { "nv12" };
            if device.is_some() {
                args.extend(["-vf".into(), format!("format={pix},hwupload")]);
            } else if name.contains('_') || ten_bit {
                args.extend(["-pix_fmt".into(), pix.into()]);
            }
            if ten_bit && name.starts_with("hevc") {
                args.extend(["-profile:v".into(), "main10".into()]);
            }
        }
        args.extend_from_slice(extra);
        probe(
            binary,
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
    let software = !name.contains('_') || name == "prores_ks";
    let quality = software
        || name.starts_with("prores")
        || test(false, &quality_args(name, QualityStop::High));
    let main10 = (name.starts_with("hevc_") || name.starts_with("av1_")) && test(true, &[]);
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
    let binary = &paths.ffmpeg;
    let version = version(binary).unwrap_or_default();
    let modified = fs::metadata(binary).and_then(|m| m.modified()).ok();
    if let Some(path) = cache_file
        && !version.is_empty()
        && let Ok(data) = fs::read(path)
        && let Ok(cache) = serde_json::from_slice::<Cache>(&data)
        && cache.path == *binary
        && Some(cache.modified) == modified
        && cache.caps.version == version
    {
        return cache.caps;
    }
    let mut names = vec!["libx264", "libx265", "libsvtav1", "prores_ks"];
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
    let caps = thread::scope(|scope| {
        let tone = scope.spawn(|| {
            [
                ToneMapStrategy::PerceptualScale,
                ToneMapStrategy::Libplacebo,
                ToneMapStrategy::ZscaleTonemap,
            ]
            .into_iter()
            .find(|s| probe(binary, None, PQ, &["-vf".into(), s.filter().unwrap()]))
            .unwrap_or_default()
        });
        let checks: Vec<_> = names
            .into_iter()
            .map(|name| {
                let devices = &devices;
                scope.spawn(move || {
                    let support = if name.ends_with("_vaapi") {
                        devices
                            .iter()
                            .find_map(|device| check_encoder(binary, name, Some(device)))
                    } else {
                        check_encoder(binary, name, None)
                    };
                    support.map(|s| (name.to_string(), s))
                })
            })
            .collect();
        let encoders = checks
            .into_iter()
            .filter_map(|t| t.join().ok().flatten())
            .collect();
        HardwareCapabilities {
            encoders,
            tone_map: tone.join().unwrap_or_default(),
            version,
        }
    });
    if let (Some(file), Some(modified)) = (cache_file, modified)
        && !caps.version.is_empty()
    {
        let _ = save(
            file,
            &Cache {
                path: binary.clone(),
                modified,
                caps: caps.clone(),
            },
        );
    }
    caps
}
