import type {
  AudioSelection,
  ContainerFormat,
  CropAspectPreset,
  CropRect,
  Dimensions,
  ExportEstimate,
  ExportSettings,
  HardwareCapabilities,
  MediaInfo,
  PreviewSession,
  ProResProfile,
  QueueItemView,
  Rational,
  Resolution,
  ViabilityFix,
  VideoCodec,
} from "../types/ipc";

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

function pad3(n: number): string {
  return n.toString().padStart(3, "0");
}

function validFps(fps?: number): fps is number {
  return fps !== undefined && Number.isFinite(fps) && fps > 0;
}

/** Format non-drop-frame timecode with fps, or a millisecond clock without it. */
export function formatTimecode(sec: number, fps?: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const rate = validFps(fps) ? fps : 1000;
  const timebase = Math.max(1, Math.round(rate));
  const ticks = Math.round(safe * rate);
  const whole = Math.floor(ticks / timebase);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const remainder = ticks % timebase;
  const suffix = timebase > 100 ? pad3(remainder) : pad2(remainder);
  const prefix = hours > 0 ? `${pad2(hours)}:` : "";
  return `${prefix}${pad2(minutes)}:${pad2(whole % 60)}${validFps(fps) ? ":" : "."}${suffix}`;
}

/**
 * With fps, three integer fields always mean MM:SS:FF and four mean HH:MM:SS:FF.
 * HH:MM:SS.ddd is always clock time, as is HH:MM:SS without fps.
 * Also accepts MM:SS, MM:SS.ddd and raw seconds. Invalid input returns null.
 */
export function parseTimecode(input: string, fps?: number): number | null {
  const trimmed = input.trim().replace(",", ".");
  if (!trimmed) return null;

  if (validFps(fps) && /^\d+(?::\d+){2,3}$/.test(trimmed)) {
    const split = trimmed.lastIndexOf(":");
    const whole = parseTimecode(trimmed.slice(0, split));
    if (whole === null) return null;
    const frames = Number(trimmed.slice(split + 1));
    // Excess frames carry into the next second.
    const seconds = (whole * Math.max(1, Math.round(fps)) + frames) / fps;
    return Number.isFinite(seconds) ? seconds : null;
  }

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

/**
 * Two decimals, rounded down, so a 9.97 MB file under a 10 MB limit never reads
 * as "10.0 MB".
 */
export function formatSizeUnderLimit(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1_000_000 || bytes >= 1_000_000_000) {
    return formatBytes(bytes);
  }
  return `${(Math.floor(bytes / 10_000) / 100).toFixed(2)} MB`;
}

/** Remaining export time, rounded so it does not flicker between updates. */
export function formatTimeLeft(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (safe < 1) return "Almost done";
  if (safe < 60) return `${Math.round(safe)} s left`;
  return `${Math.round(safe / 60)} min left`;
}

/** Round Quality estimates up, promoting rounded values at unit boundaries. */
export function formatBytesMax(maxBytes: number): string {
  const safe = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 0;
  if (safe < 1_000) return `Up to ~${Math.ceil(safe)} B`;

  for (const [unit, scale] of [["KB", 1_000], ["MB", 1_000_000]] as const) {
    const whole = Math.ceil(safe / scale);
    if (whole >= 1_000) continue;
    const tenths = Math.ceil(safe / (scale / 10));
    const value = tenths < 100 ? (tenths / 10).toFixed(1) : whole;
    return `Up to ~${value} ${unit}`;
  }
  return `Up to ~${(Math.ceil(safe / 10_000_000) / 100).toFixed(2)} GB`;
}

/**
 * Format an honest min–max byte range for variable Quality-mode estimates
 * (e.g. "~45–95 MB", "~1.8–3.6 MB", "~800 KB–1.6 MB").
 */
export function formatBytesRange(minBytes: number, maxBytes: number): string {
  const lo = Math.max(0, Number.isFinite(minBytes) ? minBytes : 0);
  const hi = Math.max(lo, Number.isFinite(maxBytes) ? maxBytes : lo);

  if (hi < 1_000) {
    return `~${Math.round(lo)}–${Math.round(hi)} B`;
  }
  if (lo >= 1_000 && hi < 1_000_000) {
    const loKb = lo / 1_000;
    const hiKb = hi / 1_000;
    if (loKb < 10) {
      return `~${loKb.toFixed(1)}–${hiKb.toFixed(1)} KB`;
    }
    return `~${Math.round(loKb)}–${Math.round(hiKb)} KB`;
  }
  if (lo >= 1_000_000 && hi < 1_000_000_000) {
    const loMb = lo / 1_000_000;
    const hiMb = hi / 1_000_000;
    if (loMb < 10) {
      return `~${loMb.toFixed(1)}–${hiMb.toFixed(1)} MB`;
    }
    return `~${Math.round(loMb)}–${Math.round(hiMb)} MB`;
  }
  if (lo >= 1_000_000_000) {
    return `~${(lo / 1_000_000_000).toFixed(2)}–${(hi / 1_000_000_000).toFixed(2)} GB`;
  }
  return `~${formatBytes(lo)}–${formatBytes(hi)}`;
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

/** Short form for labels: "12 Mbps", "9.2 Mbps", "640 kbps". */
export function formatMbps(bps: number): string {
  return bps < 999_500 ? formatBitrate(bps) : `${Number((bps / 1e6).toFixed(1))} Mbps`;
}

/** The automatic video bitrate, for example "Auto (up to 9.2 Mbps)". */
export function describeAutoBitrate(estimate: ExportEstimate | null): string {
  if (estimate?.videoBps) return `Auto (${formatMbps(estimate.videoBps)})`;
  if (estimate?.maxVideoBps) return `Auto (up to ${formatMbps(estimate.maxVideoBps)})`;
  return "Auto";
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

/** Precise clip length for the timeline: "12.05 s", "2:39.68". */
export function formatClipLength(sec: number): string {
  const hundredths = Math.round(
    (Number.isFinite(sec) && sec > 0 ? sec : 0) * 100
  );
  if (hundredths < 6_000) return `${(hundredths / 100).toFixed(2)} s`;
  const whole = formatDurationCompactClock(Math.floor(hundredths / 100));
  return `${whole}.${pad2(hundredths % 100)}`;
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
  media: MediaInfo | null,
  baseResolution?: Resolution
): ExportSettings {
  return {
    ...settings,
    trimIn: 0,
    trimOut: null,
    crop: null,
    resolution: baseResolution ?? settings.resolution,
    audio: normalizeTemplateAudio(settings.audio, media),
  };
}

/**
 * Pixel-aspect-ratio factors mapping crop pixel space (`cropWidth x cropHeight`)
 * into display space (`displayWidth x displayHeight`). Square pixels yield `{ parX: 1, parY: 1 }`.
 */
export function getDisplayToCropScale(
  media: MediaInfo | null,
  preview?: PreviewSession | null
): { parX: number; parY: number } {
  const bounds = getCropBounds(media, preview);
  const displayW = media?.video.displayWidth ?? bounds.width;
  const displayH = media?.video.displayHeight ?? bounds.height;
  return {
    parX: bounds.width > 0 && displayW > 0 ? displayW / bounds.width : 1,
    parY: bounds.height > 0 && displayH > 0 ? displayH / bounds.height : 1,
  };
}

/**
 * Convert a crop rectangle (or full frame if null) from coded/crop pixel space
 * into SAR-corrected display dimensions.
 */
export function cropToDisplayDimensions(
  crop: CropRect | null,
  media: MediaInfo | null,
  preview?: PreviewSession | null
): Dimensions {
  const bounds = getCropBounds(media, preview);
  const { parX, parY } = getDisplayToCropScale(media, preview);
  if (!crop) {
    return {
      width: Math.max(2, snapEvenRound(media?.video.displayWidth ?? bounds.width)),
      height: Math.max(2, snapEvenRound(media?.video.displayHeight ?? bounds.height)),
    };
  }
  return {
    width: Math.max(2, snapEvenRound(crop.width * parX)),
    height: Math.max(2, snapEvenRound(crop.height * parY)),
  };
}

/**
 * Compute the cropped output resolution by applying the scale of the user's chosen
 * `baseResolution` relative to the uncropped display frame. Keeps `"matchSource"` untouched.
 */
export function computeCroppedOutputResolution(
  crop: CropRect,
  baseResolution: Resolution,
  media: MediaInfo | null,
  preview?: PreviewSession | null
): Resolution {
  if (baseResolution === "matchSource" || !media) {
    return baseResolution;
  }
  const fullDisplay = cropToDisplayDimensions(null, media, preview);
  const croppedDisplay = cropToDisplayDimensions(crop, media, preview);
  if (fullDisplay.width <= 0 || fullDisplay.height <= 0) {
    return {
      custom: {
        width: Math.max(16, snapEvenFloor(croppedDisplay.width)),
        height: Math.max(16, snapEvenFloor(croppedDisplay.height)),
      },
    };
  }
  const scale = Math.min(
    baseResolution.custom.width / fullDisplay.width,
    baseResolution.custom.height / fullDisplay.height
  );
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return {
    custom: {
      width: Math.max(16, snapEvenRound(croppedDisplay.width * safeScale)),
      height: Math.max(16, snapEvenRound(croppedDisplay.height * safeScale)),
    },
  };
}

/**
 * Invert `computeCroppedOutputResolution`: given a custom resolution that targets
 * a cropped frame, recover the equivalent uncropped full-frame base resolution so
 * resetting crop, applying fixes, editing queued items, or loading the next
 * clip never inherits cropped aspect/dimensions.
 */
export function deriveBaseResolutionFromCropped(
  resolution: Resolution,
  crop: CropRect | null,
  media: MediaInfo | null,
  preview?: PreviewSession | null
): Resolution {
  if (resolution === "matchSource" || !crop || !media) {
    return resolution;
  }
  const fullDisplay = cropToDisplayDimensions(null, media, preview);
  const croppedDisplay = cropToDisplayDimensions(crop, media, preview);
  if (croppedDisplay.width <= 0 || croppedDisplay.height <= 0) {
    return resolution;
  }
  const scale = Math.min(
    resolution.custom.width / croppedDisplay.width,
    resolution.custom.height / croppedDisplay.height
  );
  if (!Number.isFinite(scale) || scale <= 0) {
    return resolution;
  }
  return {
    custom: {
      width: Math.max(16, snapEvenRound(fullDisplay.width * scale)),
      height: Math.max(16, snapEvenRound(fullDisplay.height * scale)),
    },
  };
}

/**
 * Constrain a crop rectangle to an aspect ratio preset, snap all coordinates
 * and dimensions to even pixels (`& ~1`), and keep strictly within `[0, sourceW] x [0, sourceH]`.
 * Optional `parX`/`parY` convert display aspect ratios accurately for anamorphic clips.
 */
export function applyCropAspect(
  rect: CropRect,
  preset: CropAspectPreset,
  sourceW: number,
  sourceH: number,
  parX = 1,
  parY = 1
): CropRect {
  const maxW = Math.max(2, snapEvenFloor(sourceW));
  const maxH = Math.max(2, snapEvenFloor(sourceH));

  const clampedInW = Math.max(2, Math.min(maxW, rect.width));
  const clampedInH = Math.max(2, Math.min(maxH, rect.height));
  const cx = Math.max(0, Math.min(maxW, rect.x + clampedInW / 2));
  const cy = Math.max(0, Math.min(maxH, rect.y + clampedInH / 2));

  const safeParX = parX > 0 ? parX : 1;
  const safeParY = parY > 0 ? parY : 1;
  const displayRatio = aspectRatioValue(
    preset,
    maxW * safeParX,
    maxH * safeParY
  );
  const ratio =
    displayRatio === null ? null : displayRatio * (safeParY / safeParX);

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

/**
 * Check whether a target output W×H diverges from the active frame aspect ratio
 * by more than `tolerance` (default 2%).
 */
export function isAspectRatioMismatch(
  targetWidth: number,
  targetHeight: number,
  currentWidth: number,
  currentHeight: number,
  tolerance = 0.02
): boolean {
  if (
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    currentWidth <= 0 ||
    currentHeight <= 0
  ) {
    return false;
  }
  const targetRatio = targetWidth / targetHeight;
  const currentRatio = currentWidth / currentHeight;
  return Math.abs(targetRatio - currentRatio) / currentRatio > tolerance;
}

/**
 * Compute the largest centered, even-pixel crop rectangle inside `[0, sourceW] x [0, sourceH]`
 * matching the exact target display aspect ratio `targetWidth / targetHeight`.
 * Optional `parX`/`parY` convert display aspect ratio to crop pixel ratio for anamorphic clips.
 */
export function computeAspectMatchedCrop(
  targetWidth: number,
  targetHeight: number,
  sourceW: number,
  sourceH: number,
  parX = 1,
  parY = 1
): CropRect {
  const maxW = Math.max(2, snapEvenFloor(sourceW));
  const maxH = Math.max(2, snapEvenFloor(sourceH));
  if (targetWidth <= 0 || targetHeight <= 0) {
    return { x: 0, y: 0, width: maxW, height: maxH };
  }

  const safeParX = parX > 0 ? parX : 1;
  const safeParY = parY > 0 ? parY : 1;
  const ratio = (targetWidth / targetHeight) * (safeParY / safeParX);
  let width: number;
  let height: number;
  if (maxW / maxH > ratio) {
    height = maxH;
    width = Math.max(2, Math.min(maxW, snapEvenRound(height * ratio)));
  } else {
    width = maxW;
    height = Math.max(2, Math.min(maxH, snapEvenRound(width / ratio)));
  }

  if (width > maxW) width = maxW;
  if (height > maxH) height = maxH;

  const x = snapEvenFloor(Math.max(0, (maxW - width) / 2));
  const y = snapEvenFloor(Math.max(0, (maxH - height) / 2));

  return { x, y, width, height };
}

/**
 * Evaluate whether the playhead can cleanly split the active trim range into
 * two non-empty parts, snapping to exact frame start.
 */
export function computeSplitPoint(
  currentTime: number,
  trimIn: number,
  trimOut: number,
  fps: number
): {
  valid: boolean;
  splitTime: number;
  part1Duration: number;
  part2Duration: number;
} {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 60;
  const minGap = Math.max(1 / safeFps, 0.04);
  const splitTime = snapToFrameStart(currentTime, safeFps);
  const valid =
    Number.isFinite(currentTime) &&
    Number.isFinite(trimIn) &&
    Number.isFinite(trimOut) &&
    trimOut > trimIn + minGap * 2 &&
    currentTime > trimIn + minGap &&
    currentTime < trimOut - minGap &&
    splitTime > trimIn &&
    splitTime < trimOut;

  return {
    valid,
    splitTime,
    part1Duration: valid ? Math.max(0, splitTime - trimIn) : 0,
    part2Duration: valid ? Math.max(0, trimOut - splitTime) : 0,
  };
}

export const FILE_TYPES: readonly ContainerFormat[] = ["mp4", "webm", "mov", "mkv"];

export function fileTypeLabel(container: ContainerFormat): string {
  return container === "webm" ? "WebM" : container.toUpperCase();
}

/** Same order as ContainerFormat::codecs. The first available codec is the fallback. */
export const CONTAINER_CODECS: Record<ContainerFormat, readonly VideoCodec[]> = {
  mp4: ["h264", "hevc", "av1"],
  webm: ["vp9", "av1"],
  mov: ["h264", "hevc", "proRes"],
  mkv: ["h264", "hevc", "vp9", "av1"],
};

const SOFTWARE_ENCODERS: Record<VideoCodec, string> = {
  h264: "libx264",
  hevc: "libx265",
  av1: "libsvtav1",
  vp9: "libvpx-vp9",
  proRes: "prores_ks",
};

/** Mirror the planner's encoder checks. While probing, allow all valid pairs. */
export function codecUnavailableReason(
  settings: ExportSettings,
  capabilities: HardwareCapabilities | null,
  media: MediaInfo | null
): string | null {
  const { container, codec, audio, rateControl, hardwareAcceleration } = settings;
  if (!CONTAINER_CODECS[container].includes(codec)) return "unsupported";
  if (!capabilities) return null;
  const { encoders, toneMap } = capabilities;
  if (
    container === "webm" &&
    !encoders.libopus &&
    resolveSelectedAudioIndices(audio, media).length
  ) {
    return "Opus audio unavailable";
  }
  const hdr =
    media?.video.isHdr && codec !== "h264" && settings.hdrHandling !== "toneMapSdr";
  if (media?.video.isHdr && !hdr && toneMap === "unavailable") {
    return "SDR conversion unavailable";
  }
  if (encoders[SOFTWARE_ENCODERS[codec]]) return null;

  const proRes = codec === "proRes";
  const cpuOnly =
    !hardwareAcceleration ||
    (!proRes && "fitToSize" in rateControl && rateControl.fitToSize.maxQuality);
  const hardware = ["videotoolbox", "nvenc", "amf", "qsv", "vaapi"].some((family) => {
    const support = encoders[`${codec.toLowerCase()}_${family}`];
    if (!support) return false;
    if (proRes) return true;
    if (hdr && !support.main10) return false;
    if (!("quality" in rateControl) || support.quality) return true;
    // Match source sets a bitrate instead, if it knows the clip's own.
    return (
      rateControl.quality === "matchSource" &&
      (!media || sourceVideoBitrate(media) !== null)
    );
  });
  if (!hardware) return "unavailable";
  return cpuOnly ? "CPU encoder unavailable" : null;
}

export function containerUnavailableReason(
  settings: ExportSettings,
  container: ContainerFormat,
  capabilities: HardwareCapabilities | null,
  media: MediaInfo | null
): string | null {
  const reasons = CONTAINER_CODECS[container].map((codec) =>
    codecUnavailableReason({ ...settings, container, codec }, capabilities, media)
  );
  if (reasons.includes(null)) return null;
  return reasons.every((reason) => reason === reasons[0]) ? reasons[0] : "unavailable";
}

/** A codec edit can never change the file type. */
export function applyCodecChange(
  settings: ExportSettings,
  codec: VideoCodec,
  capabilities: HardwareCapabilities | null = null,
  media: MediaInfo | null = null
): ExportSettings {
  const next = { ...settings, codec, matchFormat: false };
  return codecUnavailableReason(next, capabilities, media) ? settings : next;
}

/** Keep rate control intact while ProRes temporarily ignores it. */
export function applyContainerChange(
  settings: ExportSettings,
  container: ContainerFormat,
  capabilities: HardwareCapabilities | null = null,
  media: MediaInfo | null = null
): ExportSettings {
  const available = (codec: VideoCodec) =>
    !codecUnavailableReason({ ...settings, container, codec }, capabilities, media);
  const codec = available(settings.codec)
    ? settings.codec
    : CONTAINER_CODECS[container].find(available);
  return codec ? { ...settings, container, codec, matchFormat: false } : settings;
}

export function codecSwitchNote(
  previous: ExportSettings,
  next: ExportSettings
): string | null {
  if (previous.codec === next.codec || previous.container === next.container) return null;
  const old = codecDisplayName(previous.codec);
  const reason = CONTAINER_CODECS[next.container].includes(previous.codec)
    ? `${old} is unavailable`
    : `${fileTypeLabel(next.container)} doesn't support ${old}`;
  return `Switched to ${codecDisplayName(next.codec)} — ${reason}.`;
}

/** Match VideoCodec::container for legacy presets and queue entries (e.g. MOV + AV1). */
export function normalizeSavedFormat(settings: ExportSettings): ExportSettings {
  const { codec, container } = settings;
  if (CONTAINER_CODECS[container].includes(codec)) return settings;
  const fallback = FILE_TYPES.find((type) => CONTAINER_CODECS[type].includes(codec))!;
  return { ...settings, container: fallback };
}

const SOURCE_CODECS: Record<string, VideoCodec> = {
  h264: "h264",
  hevc: "hevc",
  av1: "av1",
  vp9: "vp9",
  prores: "proRes",
};
const SOURCE_PROFILES: Record<string, ProResProfile> = {
  Proxy: "proxy",
  LT: "lt",
  Standard: "standard",
  HQ: "hq",
};
const CODEC_NOTE =
  "Cutdown can't export this clip's codec, so it uses MP4 with H.264 instead.";
const PRO_RES_4444_NOTE =
  "ProRes 4444 clips are exported as 422 HQ, without transparency.";

/** What the clip itself uses, where Cutdown can write the same. */
export function sourceFormat(media: MediaInfo | null): {
  container: ContainerFormat | null;
  codec: VideoCodec | null;
  proResProfile: ProResProfile | null;
} {
  const codec = SOURCE_CODECS[media?.video.codec ?? ""] ?? null;
  return {
    container: media?.container ?? null,
    codec,
    proResProfile:
      (codec === "proRes" && SOURCE_PROFILES[media?.video.profile ?? ""]) || null,
  };
}

/**
 * Fill in the format of this clip for settings that match their source. Mirrors
 * match_source_format in match_source.rs, and both are tested against formats.json.
 * Returns the same object when nothing changes.
 */
export function matchSourceFormat(
  settings: ExportSettings,
  media: MediaInfo | null,
  capabilities: HardwareCapabilities | null
): { settings: ExportSettings; note: string | null } {
  if (!settings.matchFormat) return { settings, note: null };
  let matched: ExportSettings = {
    ...settings,
    codec: "h264",
    container: "mp4",
    proResProfile: "standard",
  };
  let note = media && CODEC_NOTE;
  const source = sourceFormat(media);
  if (media && source.codec) {
    const own = normalizeSavedFormat({
      ...matched,
      codec: source.codec,
      container: source.container ?? "mp4",
    });
    if (!codecUnavailableReason(own, capabilities, media)) {
      matched = own;
      note = null;
    }
  }
  if (media && matched.codec === "proRes") {
    const is4444 = ["4444", "XQ"].includes(media.video.profile ?? "");
    if (is4444) note = PRO_RES_4444_NOTE;
    matched.proResProfile = is4444 ? "hq" : (source.proResProfile ?? "standard");
  }
  const same =
    matched.codec === settings.codec &&
    matched.container === settings.container &&
    matched.proResProfile === settings.proResProfile;
  return { settings: same ? settings : matched, note };
}

/** Same as SourceRate in planner.rs. Null when the bitrate is missing or implausible. */
export function sourceVideoBitrate(media: MediaInfo): number | null {
  const audio = media.audioTracks.reduce((sum, track) => sum + (track.bitrate ?? 0), 0);
  const video = (media.bitrate ?? 0) - audio;
  return video > 0 ? video : null;
}

/** Whether a Match source export of this range is sure to be no larger than the source. */
export function staysWithinSource(
  media: MediaInfo | null,
  estimate: ExportEstimate | null
): boolean {
  if (!media) return true;
  if (!media.bitrate || sourceVideoBitrate(media) === null) return false;
  if (!estimate) return true;
  const largest = estimate.estimatedBytesMax ?? estimate.estimatedBytes;
  return largest <= (media.bitrate * estimate.durationSeconds) / 8;
}

export function applyPreset(
  current: ExportSettings,
  preset: ExportSettings,
  builtIn: boolean,
  media: MediaInfo | null,
  capabilities: HardwareCapabilities | null = null,
  preview?: PreviewSession | null
): ExportSettings {
  const next: ExportSettings = {
    ...normalizeSavedFormat(preset),
    trimIn: current.trimIn,
    trimOut: current.trimOut,
    crop: current.crop,
    resolution: current.crop
      ? computeCroppedOutputResolution(current.crop, preset.resolution, media, preview)
      : preset.resolution,
    audio: builtIn ? current.audio : preset.audio,
    rateControl:
      builtIn && preset.codec === "proRes" && "fitToSize" in current.rateControl
        ? current.rateControl
        : preset.rateControl,
  };
  return matchSourceFormat(next, media, capabilities).settings;
}

/**
 * Apply every change of a Fit to size fix at once. The planner already checked
 * the codec against the current file type, so the file type stays as it is.
 */
export function applyViabilityFix(
  settings: ExportSettings,
  fix: ViabilityFix
): ExportSettings {
  const next = { ...settings };
  for (const change of fix.changes) {
    if (change === "mixAudio") {
      if (next.audio !== "mute") {
        next.audio = { tracks: { ...next.audio.tracks, mixDown: true } };
      }
    } else if ("codec" in change) {
      next.codec = change.codec;
      next.matchFormat = false;
    } else if ("resolution" in change) {
      next.resolution = { custom: change.resolution };
    } else {
      next.fps = { custom: change.fps };
    }
  }
  return next;
}

/** True when Fit to size cannot reach the limit, so exporting is blocked. */
export function isOverSizeLimit(
  settings: ExportSettings,
  estimate: ExportEstimate | null
): boolean {
  return (
    settings.codec !== "proRes" &&
    "fitToSize" in settings.rateControl &&
    estimate?.viability === "red"
  );
}

/** "1080p" or "4K" for common sizes, in any shape. Otherwise the exact size. */
export function formatResolution({ width, height }: Dimensions): string {
  const short = Math.min(width, height);
  if (short === 2160) return "4K";
  return [1440, 1080, 720, 480, 360].includes(short)
    ? `${short}p`
    : `${width}×${height}`;
}

/** Button text for a fix: what it changes, and what that costs. */
export function describeFix(
  fix: ViabilityFix,
  estimate: ExportEstimate
): { action: string; tradeOff: string } {
  let codec: VideoCodec | undefined;
  let resolution: Dimensions | undefined;
  let fps: Rational | undefined;
  let mix = false;
  for (const change of fix.changes) {
    if (change === "mixAudio") mix = true;
    else if ("codec" in change) codec = change.codec;
    else if ("resolution" in change) resolution = change.resolution;
    else fps = change.fps;
  }

  const picture = [
    resolution && formatResolution(resolution),
    fps && formatFps(fps),
  ]
    .filter(Boolean)
    .join(", ");
  let action: string;
  if (codec && picture) action = `Use ${codecDisplayName(codec)} at ${picture}`;
  else if (codec) action = `Switch to ${codecDisplayName(codec)}`;
  else if (picture) action = `Use ${picture}`;
  else action = "Mix audio into one track";

  // Going from 240 to 60 fps still looks smooth. 60 to 30 fps doesn't.
  const choppier = fps !== undefined && rationalToNumber(fps) < 45;
  const slower = fix.slower ? "Slower, " : "";
  let tradeOff: string;
  if (resolution && choppier) {
    tradeOff = `${slower}smaller, less smooth`;
  } else if (resolution) {
    const keepsFps = !slower && !fps && rationalToNumber(estimate.fps) > 45;
    tradeOff = `${slower}smaller frame${keepsFps ? `, keeps ${formatFps(estimate.fps)}` : ""}`;
  } else if (fps) {
    const motion = choppier ? "less smooth motion" : "still smooth";
    tradeOff = slower
      ? `${slower}${motion}`
      : `Keeps ${formatResolution(estimate.dimensions)}, ${motion}`;
  } else if (codec) {
    tradeOff = `${slower}plays on ${codec === "av1" ? "newer" : "most"} devices`;
  } else {
    tradeOff = `One track instead of ${estimate.audioBps.length}`;
  }
  if (mix && (codec || picture)) tradeOff += ", one audio track";
  return { action, tradeOff: tradeOff[0].toUpperCase() + tradeOff.slice(1) };
}

/** Text above the fixes for an export that is soft or doesn't fit. */
export function describeSizeWarning(
  estimate: ExportEstimate,
  targetMb: number
): { message: string; hint: string | null } {
  const { fixes, viability, dimensions, fps, durationSeconds } = estimate;
  if (viability !== "red") {
    return {
      message: `${targetMb} MB is tight for this clip. Fast scenes may look blurry.`,
      hint:
        fixes.length === 0
          ? null
          : `${["This", "Either of these", "Any of these"][Math.min(fixes.length, 3) - 1]} should fix it:`,
    };
  }

  if (fixes.length > 0) {
    const soft = fixes.some((fix) => fix.resultingViability !== "green");
    const these = fixes.length === 1 ? "This fits" : "These fit";
    return {
      message: `This clip won't fit in ${targetMb} MB at ${formatResolution(dimensions)}, ${formatFps(fps)}.`,
      hint: `${these}${soft ? ", but will look soft" : ""}:`,
    };
  }

  const audioMb =
    (estimate.audioBps.reduce((sum, bps) => sum + bps, 0) * durationSeconds) /
    8e6;
  let message = `This clip is too long for ${targetMb} MB.`;
  if (audioMb >= targetMb) {
    message = `The audio alone is too big for ${targetMb} MB.`;
  } else if (audioMb >= targetMb / 2) {
    message += " Audio takes up most of that.";
  }
  const limit = estimate.smallestLimitMb;
  const length = estimate.longestFittingSeconds;
  const options = [
    length && `keep ${formatDurationCompactClock(length)} or less`,
    limit && `raise the limit to ${limit} MB`,
  ].filter(Boolean);
  const hint = options.join(", or ");
  return {
    message,
    hint: hint ? `${hint[0].toUpperCase()}${hint.slice(1)}.` : null,
  };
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
  "libvpx-vp9": "CPU (VP9)",
  prores_ks: "CPU (ProRes)",
};

export function friendlyEncoderLabel(encoder: string): string {
  return ENCODER_LABELS[encoder] ?? encoder;
}

export function shortEncoderLabel(encoder: string): string {
  const full = friendlyEncoderLabel(encoder);
  if (isHardwareEncoder(encoder)) {
    return full.replace(/\s*\([^)]+\)$/, "");
  }
  return full;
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

export const KNOWN_VIDEO_EXTENSIONS = [
  "mkv",
  "mp4",
  "mov",
  "webm",
  "avi",
  "m4v",
  "ts",
  "m2ts",
  "flv",
  "wmv",
  "mxf",
] as const;

const KNOWN_VIDEO_EXT_RE = new RegExp(
  `\\.(${KNOWN_VIDEO_EXTENSIONS.join("|")})$`,
  "i"
);

export function stripKnownVideoExtension(fileName: string): string {
  return fileName.trim().replace(KNOWN_VIDEO_EXT_RE, "");
}

export function buildOutputFileName(
  stem: string,
  container: ContainerFormat
): string {
  const clean = stripKnownVideoExtension(stem).trim();
  if (!clean) return "";
  return `${clean}.${container}`;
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

/** Name of the HDR format, or null for SDR clips. */
export function hdrFormatLabel(media: MediaInfo): string | null {
  if (!media.video.isHdr) return null;
  if (media.video.hdrFormat === "pq") return "HDR10";
  return media.video.hdrFormat === "hlg" ? "HLG" : "HDR";
}

export function codecDisplayName(codec: VideoCodec): string {
  switch (codec) {
    case "h264":
      return "H.264";
    case "hevc":
      return "HEVC";
    case "av1":
      return "AV1";
    case "vp9":
      return "VP9";
    case "proRes":
      return "ProRes";
  }
}

/** What a queued export will produce, for example ["608×1080", "H.264", "Up to 10 MB"]. */
export function describeQueueItem(view: QueueItemView): string[] {
  const { settings } = view.item;
  const dimensions = view.resolutionLabel?.replace(/\s/g, "") ?? null;
  let rate: string;
  if (settings.codec === "proRes") {
    rate = { proxy: "Proxy", lt: "LT", standard: "422", hq: "422 HQ" }[
      settings.proResProfile
    ];
  } else if ("fitToSize" in settings.rateControl) {
    rate = `Up to ${settings.rateControl.fitToSize.targetMb} MB`;
  } else if ("targetBitrate" in settings.rateControl) {
    rate = formatBitrate(settings.rateControl.targetBitrate.videoKbps * 1000);
  } else {
    rate = {
      low: "Low quality",
      balanced: "Balanced quality",
      high: "High quality",
      nearLossless: "Near-lossless",
      matchSource: "Match source",
    }[settings.rateControl.quality];
  }
  return [dimensions, codecDisplayName(settings.codec), rate].filter(
    (part): part is string => part !== null
  );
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
    matchFormat: false,
    rateControl: { quality: "balanced" },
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

/** The built-in Match source preset, which new clips start with. */
export function createMatchSourceSettings(): ExportSettings {
  return {
    ...createDefaultSettings(),
    matchFormat: true,
    rateControl: { quality: "matchSource" },
  };
}

export function slideTrimRange(
  startIn: number,
  startOut: number,
  deltaSec: number,
  duration: number,
  fps: number
): { nextIn: number; nextOut: number | null } {
  const span = Math.max(0, startOut - startIn);
  const lastIn = Math.max(0, duration - span);
  const clampedIn = Math.min(lastIn, Math.max(0, startIn + deltaSec));
  const halfFrame = fps > 0 ? 0.5 / fps : 0;
  // Check before rounding down so a partial final frame can reach the end.
  if (clampedIn + span >= duration - halfFrame) {
    return { nextIn: snapToFrameStart(lastIn, fps), nextOut: null };
  }
  const nextIn = snapToFrameStart(clampedIn, fps);
  return { nextIn, nextOut: Math.min(duration, nextIn + span) };
}
