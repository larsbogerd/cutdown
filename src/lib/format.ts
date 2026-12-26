import type {
  AudioSelection,
  ContainerFormat,
  CropAspectPreset,
  CropRect,
  ExportSettings,
  MediaInfo,
  PreviewSession,
  Rational,
  ViabilitySuggestion,
  VideoCodec,
} from "../types/ipc";

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

function pad3(n: number): string {
  return n.toString().padStart(3, "0");
}

/**
 * Format seconds as HH:MM:SS.mmm (or MM:SS.mmm when under 1 hour).
 */
export function formatTimecode(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const totalMs = Math.round(safe * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1_000);
  const ms = totalMs % 1_000;

  if (hours > 0) {
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(ms)}`;
  }
  return `${pad2(minutes)}:${pad2(seconds)}.${pad3(ms)}`;
}

/**
 * Parse HH:MM:SS.mmm, MM:SS.mmm, MM:SS, or raw seconds (e.g. "12.5") into seconds.
 * Returns null if invalid.
 */
export function parseTimecode(input: string): number | null {
  const trimmed = input.trim().replace(",", ".");
  if (!trimmed) return null;

  // Raw seconds: "12", "12.5", "0.250"
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }

  const parts = trimmed.split(":");
  if (parts.length !== 2 && parts.length !== 3) {
    return null;
  }

  if (parts.length === 2) {
    const [minStr, secStr] = parts;
    if (!/^\d+$/.test(minStr) || !/^\d+(?:\.\d+)?$/.test(secStr)) {
      return null;
    }
    const mins = Number(minStr);
    const secs = Number(secStr);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs >= 60) {
      return null;
    }
    return mins * 60 + secs;
  }

  const [hrStr, minStr, secStr] = parts;
  if (
    !/^\d+$/.test(hrStr) ||
    !/^\d+$/.test(minStr) ||
    !/^\d+(?:\.\d+)?$/.test(secStr)
  ) {
    return null;
  }
  const hrs = Number(hrStr);
  const mins = Number(minStr);
  const secs = Number(secStr);
  if (
    !Number.isFinite(hrs) ||
    !Number.isFinite(mins) ||
    !Number.isFinite(secs) ||
    mins >= 60 ||
    secs >= 60
  ) {
    return null;
  }
  return hrs * 3600 + mins * 60 + secs;
}

/**
 * Decimal byte formatting (1 MB = 1,000,000 bytes) matching Fit-to-Size caps.
 */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1_000) {
    return `${Math.round(safe)} B`;
  }
  if (safe < 1_000_000) {
    return `${(safe / 1_000).toFixed(1)} KB`;
  }
  if (safe < 1_000_000_000) {
    return `${(safe / 1_000_000).toFixed(1)} MB`;
  }
  return `${(safe / 1_000_000_000).toFixed(2)} GB`;
}

export function formatBitrate(bps: number): string {
  const safe = Number.isFinite(bps) && bps > 0 ? bps : 0;
  if (safe < 1_000) {
    return `${Math.round(safe)} bps`;
  }
  if (safe < 1_000_000) {
    return `${Math.round(safe / 1_000)} kbps`;
  }
  return `${(safe / 1_000_000).toFixed(1)} Mbps`;
}

export function rationalToNumber(r: Rational): number {
  if (!r || !Number.isFinite(r.num) || !Number.isFinite(r.den) || r.den <= 0) {
    return 0;
  }
  return r.num / r.den;
}

export function formatFps(rational: Rational): string {
  const val = rationalToNumber(rational);
  if (val <= 0) return "0 fps";
  const rounded = Math.round(val);
  if (Math.abs(val - rounded) < 0.02) {
    return `${rounded} fps`;
  }
  return `${val.toFixed(2).replace(/\.?0+$/, "")} fps`;
}

export function formatDurationShort(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  if (safe < 60) {
    return `${safe.toFixed(1)}s`;
  }
  const totalSec = Math.round(safe);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${pad2(minutes)}m ${pad2(seconds)}s`;
  }
  return `${minutes}m ${pad2(seconds)}s`;
}

export function formatDurationCompactClock(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const totalSec = Math.floor(safe);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${minutes}:${pad2(seconds)}`;
}

export function aspectRatioValue(
  preset: CropAspectPreset,
  sourceW: number,
  sourceH: number
): number | null {
  switch (preset) {
    case "free":
      return null;
    case "original":
      return sourceH > 0 ? sourceW / sourceH : 16 / 9;
    case "ratio16x9":
      return 16 / 9;
    case "ratio9x16":
      return 9 / 16;
    case "ratio1x1":
      return 1;
    case "ratio4x3":
      return 4 / 3;
    case "ratio4x5":
      return 4 / 5;
  }
}

export function snapEvenFloor(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n) & ~1;
}

export function snapEvenRound(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n / 2) * 2;
}

/**
 * Snap a timestamp in seconds to the exact start of its video frame (`n / fps`),
 * preventing off-by-one-frame exports when `<video>` reports mid-frame times.
 */
export function snapToFrameStart(t: number, fps: number): number {
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (!Number.isFinite(fps) || fps <= 0) return t;
  return Math.floor(t * fps + 1e-4) / fps;
}

/**
 * Effective clip duration bounded by the video stream duration so clips whose
 * audio tail outlasts video (e.g. OBS recordings) never overshoot video end.
 */
export function getClipDuration(
  media: MediaInfo | null,
  preview?: Pick<PreviewSession, "durationSeconds"> | null
): number {
  if (media) {
    const vidDur = media.video.durationSeconds;
    return Math.min(media.durationSeconds, vidDur ?? media.durationSeconds);
  }
  return preview?.durationSeconds ?? 0;
}

/**
 * Crop coordinate bounds in post-rotation, pre-SAR pixel space.
 */
export function getCropBounds(
  media: MediaInfo | null,
  preview?: Pick<
    PreviewSession,
    "cropWidth" | "cropHeight" | "sourceWidth" | "sourceHeight"
  > | null
): { width: number; height: number } {
  const width =
    media?.video.cropWidth ||
    media?.video.displayWidth ||
    preview?.cropWidth ||
    preview?.sourceWidth ||
    1920;
  const height =
    media?.video.cropHeight ||
    media?.video.displayHeight ||
    preview?.cropHeight ||
    preview?.sourceHeight ||
    1080;
  return { width, height };
}

/**
 * Resolve which audio track indices are visually selected for the currently open clip.
 */
export function resolveSelectedAudioIndices(
  audio: AudioSelection,
  media: MediaInfo | null
): number[] {
  if (audio === "mute") return [];
  const { trackMode, audioIndices } = audio.tracks;
  if (trackMode === "first") {
    return media && media.audioTracks.length > 0
      ? [media.audioTracks[0].audioIndex]
      : [];
  }
  if (trackMode === "all") {
    return media ? media.audioTracks.map((t) => t.audioIndex) : [];
  }
  return audioIndices;
}

/**
 * Normalize audio selection for reusable templates (bulk queue & custom presets)
 * so clip-specific track indices never break files with different track counts.
 */
export function normalizeTemplateAudio(
  audio: AudioSelection,
  media: MediaInfo | null
): AudioSelection {
  if (audio === "mute") return "mute";
  if (audio.tracks.trackMode === "all") {
    return {
      tracks: {
        ...audio.tracks,
        trackMode: "all",
        audioIndices: [],
      },
    };
  }

  if (media && media.audioTracks.length > 1) {
    const selected = resolveSelectedAudioIndices(audio, media);
    const allSelected = media.audioTracks.every((t) =>
      selected.includes(t.audioIndex)
    );
    if (allSelected) {
      return {
        tracks: {
          ...audio.tracks,
          trackMode: "all",
          audioIndices: [],
        },
      };
    }
  }

  return {
    tracks: {
      ...audio.tracks,
      trackMode: "first",
      audioIndices: [],
    },
  };
}

export function createBatchTemplate(
  settings: ExportSettings,
  media: MediaInfo | null
): ExportSettings {
  return {
    ...settings,
    trimIn: 0,
    trimOut: null,
    crop: null,
    audio: normalizeTemplateAudio(settings.audio, media),
  };
}

/**
 * Constrain a crop rectangle to an aspect ratio preset, snap all coordinates
 * and dimensions to even pixels (`& ~1`), and keep strictly within `[0, sourceW] x [0, sourceH]`.
 */
export function applyCropAspect(
  rect: CropRect,
  preset: CropAspectPreset,
  sourceW: number,
  sourceH: number
): CropRect {
  const maxW = Math.max(2, snapEvenFloor(sourceW));
  const maxH = Math.max(2, snapEvenFloor(sourceH));

  const clampedInW = Math.max(2, Math.min(maxW, rect.width));
  const clampedInH = Math.max(2, Math.min(maxH, rect.height));
  const cx = Math.max(0, Math.min(maxW, rect.x + clampedInW / 2));
  const cy = Math.max(0, Math.min(maxH, rect.y + clampedInH / 2));

  const ratio = aspectRatioValue(preset, maxW, maxH);

  if (ratio === null) {
    let x = snapEvenFloor(Math.max(0, Math.min(maxW - 2, rect.x)));
    let y = snapEvenFloor(Math.max(0, Math.min(maxH - 2, rect.y)));
    let width = Math.max(2, snapEvenFloor(Math.min(maxW - x, rect.width)));
    let height = Math.max(2, snapEvenFloor(Math.min(maxH - y, rect.height)));
    if (x + width > maxW) {
      width = Math.max(2, snapEvenFloor(maxW - x));
    }
    if (y + height > maxH) {
      height = Math.max(2, snapEvenFloor(maxH - y));
    }
    if (x + width > maxW) x = Math.max(0, maxW - width);
    if (y + height > maxH) y = Math.max(0, maxH - height);
    return { x, y, width, height };
  }

  // Fit inside current rect bounds while maintaining aspect ratio
  let targetW = clampedInW;
  let targetH = clampedInH;
  if (targetW / targetH > ratio) {
    targetW = targetH * ratio;
  } else {
    targetH = targetW / ratio;
  }

  let width = Math.max(2, Math.min(maxW, snapEvenRound(targetW)));
  let height = Math.max(2, Math.min(maxH, snapEvenRound(targetH)));

  // Re-ensure within max bounds even after rounding
  if (width > maxW) {
    width = maxW;
    height = Math.max(2, Math.min(maxH, snapEvenFloor(width / ratio)));
  }
  if (height > maxH) {
    height = maxH;
    width = Math.max(2, Math.min(maxW, snapEvenFloor(height * ratio)));
  }

  let x = snapEvenRound(cx - width / 2);
  let y = snapEvenRound(cy - height / 2);

  x = Math.max(0, Math.min(maxW - width, x));
  y = Math.max(0, Math.min(maxH - height, y));
  x = snapEvenFloor(x);
  y = snapEvenFloor(y);

  return { x, y, width, height };
}

export function applyCodecChange(
  settings: ExportSettings,
  codec: VideoCodec
): ExportSettings {
  let container: ContainerFormat = settings.container;
  if (codec === "proRes") {
    container = "mov";
  } else if (container === "mov") {
    container = "mp4";
  }
  return {
    ...settings,
    codec,
    container,
  };
}

/**
 * Apply a one-click Fit-to-Size viability suggestion cleanly without clobbering
 * unrelated Match-Source fields.
 */
export function applyViabilitySuggestion(
  settings: ExportSettings,
  media: MediaInfo,
  suggestion: ViabilitySuggestion
): ExportSettings {
  if ("dropResolution" in suggestion) {
    return {
      ...settings,
      resolution: { custom: suggestion.dropResolution },
    };
  }

  if ("dropFps" in suggestion) {
    return {
      ...settings,
      fps: { custom: suggestion.dropFps },
    };
  }

  if ("switchCodec" in suggestion) {
    return applyCodecChange(settings, suggestion.switchCodec);
  }

  if ("trimUnderSeconds" in suggestion) {
    const clipDur = getClipDuration(media);
    const safeTrimIn = Math.max(0, Math.min(clipDur, settings.trimIn));
    const maxAllowed = Math.max(0.5, suggestion.trimUnderSeconds);
    const nextOut = Math.min(clipDur, safeTrimIn + maxAllowed);
    return {
      ...settings,
      trimIn: safeTrimIn,
      trimOut: nextOut,
    };
  }

  if ("raiseLimitMb" in suggestion) {
    const prevMaxQuality =
      "fitToSize" in settings.rateControl
        ? settings.rateControl.fitToSize.maxQuality
        : false;
    return {
      ...settings,
      rateControl: {
        fitToSize: {
          targetMb: suggestion.raiseLimitMb,
          maxQuality: prevMaxQuality,
        },
      },
    };
  }

  return settings;
}

export function suggestionLabel(suggestion: ViabilitySuggestion): string {
  if ("dropResolution" in suggestion) {
    return `Drop to ${suggestion.dropResolution.height}p`;
  }
  if ("dropFps" in suggestion) {
    return `Drop to ${formatFps(suggestion.dropFps)}`;
  }
  if ("switchCodec" in suggestion) {
    const labelMap: Record<VideoCodec, string> = {
      h264: "H.264",
      hevc: "HEVC",
      av1: "AV1",
      proRes: "ProRes",
    };
    return `Switch to ${labelMap[suggestion.switchCodec]}`;
  }
  if ("trimUnderSeconds" in suggestion) {
    return `Trim to ${formatDurationCompactClock(suggestion.trimUnderSeconds)}`;
  }
  if ("raiseLimitMb" in suggestion) {
    return `Raise to ${suggestion.raiseLimitMb} MB`;
  }
  return "Apply fix";
}

const ENCODER_LABELS: Record<string, string> = {
  h264_videotoolbox: "Apple Media Engine (H.264)",
  hevc_videotoolbox: "Apple Media Engine (HEVC)",
  prores_videotoolbox: "Apple Media Engine (ProRes)",
  h264_nvenc: "NVIDIA NVENC (H.264)",
  hevc_nvenc: "NVIDIA NVENC (HEVC)",
  av1_nvenc: "NVIDIA NVENC (AV1)",
  h264_amf: "AMD AMF (H.264)",
  hevc_amf: "AMD AMF (HEVC)",
  av1_amf: "AMD AMF (AV1)",
  h264_qsv: "Intel Quick Sync (H.264)",
  hevc_qsv: "Intel Quick Sync (HEVC)",
  av1_qsv: "Intel Quick Sync (AV1)",
  h264_vaapi: "VA-API GPU (H.264)",
  hevc_vaapi: "VA-API GPU (HEVC)",
  av1_vaapi: "VA-API GPU (AV1)",
  libx264: "CPU (x264)",
  libx265: "CPU (x265)",
  libsvtav1: "CPU (SVT-AV1)",
  "libaom-av1": "CPU (libaom AV1)",
  prores_ks: "CPU (ProRes)",
};

export function friendlyEncoderLabel(encoder: string): string {
  return ENCODER_LABELS[encoder] ?? encoder;
}

export function isHardwareEncoder(encoder: string): boolean {
  return (
    encoder.includes("videotoolbox") ||
    encoder.includes("nvenc") ||
    encoder.includes("amf") ||
    encoder.includes("qsv") ||
    encoder.includes("vaapi")
  );
}

export function fileNameFromPath(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

export function folderFromPath(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return filePath[0];
  if (idx === 2 && /^[A-Za-z]:$/.test(filePath.slice(0, 2))) {
    return filePath.slice(0, 3);
  }
  return filePath.slice(0, idx);
}

export function joinPath(folder: string, fileName: string): string {
  if (!folder) return fileName;
  const cleanFile = fileName.replace(/^[/\\]+/, "");
  if (!cleanFile) return folder;
  if (folder === "/" || folder === "\\") {
    return `${folder}${cleanFile}`;
  }
  if (/^[A-Za-z]:[/\\]+$/.test(folder)) {
    return `${folder.slice(0, 2)}${folder[2]}${cleanFile}`;
  }
  const sep = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
  const cleanFolder = folder.replace(/[/\\]+$/, "");
  return `${cleanFolder}${sep}${cleanFile}`;
}

const KNOWN_VIDEO_EXT_RE = /\.(mp4|mkv|mov|webm|avi|m4v|ts|m2ts|flv|wmv)$/i;

export function stripKnownVideoExtension(fileName: string): string {
  return fileName.trim().replace(KNOWN_VIDEO_EXT_RE, "");
}

export function replaceFileExtension(
  fileName: string,
  container: ContainerFormat
): string {
  const trimmed = fileName.trim();
  if (!trimmed) return `output.${container}`;
  if (KNOWN_VIDEO_EXT_RE.test(trimmed)) {
    return trimmed.replace(KNOWN_VIDEO_EXT_RE, `.${container}`);
  }
  return `${trimmed}.${container}`;
}

export function codecDisplayName(codec: VideoCodec): string {
  switch (codec) {
    case "h264":
      return "H.264";
    case "hevc":
      return "HEVC";
    case "av1":
      return "AV1";
    case "proRes":
      return "ProRes";
  }
}

export function summarizeSettingsBadge(settings: ExportSettings): string {
  const codec = codecDisplayName(settings.codec);
  const res =
    settings.resolution === "matchSource"
      ? "Source"
      : `${settings.resolution.custom.height}p`;
  if (settings.codec === "proRes") {
    const map = {
      proxy: "Proxy",
      lt: "LT",
      standard: "422",
      hq: "422 HQ",
    } as const;
    return `ProRes ${map[settings.proResProfile]} · ${res}`;
  }
  if ("fitToSize" in settings.rateControl) {
    return `${codec} · ${res} · ${settings.rateControl.fitToSize.targetMb} MB`;
  }
  if ("targetBitrate" in settings.rateControl) {
    return `${codec} · ${res} · ${(settings.rateControl.targetBitrate.videoKbps / 1000).toFixed(1)} Mbps`;
  }
  const qMap = {
    low: "Low",
    balanced: "Balanced",
    high: "High",
    nearLossless: "Near-lossless",
  } as const;
  return `${codec} · ${res} · ${qMap[settings.rateControl.quality]}`;
}

export function createDefaultSettings(): ExportSettings {
  return {
    trimIn: 0,
    trimOut: null,
    crop: null,
    resolution: "matchSource",
    fps: "matchSource",
    codec: "h264",
    container: "mp4",
    proResProfile: "standard",
    rateControl: { quality: "high" },
    hdrHandling: "matchSource",
    audio: {
      tracks: {
        audioIndices: [],
        trackMode: "first",
        mixDown: true,
        sampleRate: "matchSource",
        channels: "matchSource",
        bitrateKbps: null,
      },
    },
    hardwareAcceleration: true,
  };
}
