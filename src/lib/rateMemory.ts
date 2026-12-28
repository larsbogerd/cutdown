import type {
  ExportEstimate,
  ExportSettings,
  QualityStop,
  RateControl,
} from "../types/ipc";

type FitToSize = Extract<RateControl, { fitToSize: unknown }>["fitToSize"];

/** The last Quality and Fit to size values in this session, so switching never loses one. */
export interface RateMemory {
  quality: QualityStop;
  fit: FitToSize;
  /** What a custom bitrate replaced, and what resetting it goes back to. */
  auto: "quality" | "fitToSize";
}

export const INITIAL_RATE_MEMORY: RateMemory = {
  quality: "matchSource",
  fit: { targetMb: 50, maxQuality: false },
  auto: "quality",
};

/** Call this for every change, including Undo. Returns the same object if nothing is new. */
export function rememberRate(memory: RateMemory, rate: RateControl): RateMemory {
  let next: RateMemory;
  if ("fitToSize" in rate) {
    next = { ...memory, fit: rate.fitToSize, auto: "fitToSize" };
  } else if ("quality" in rate) {
    next = { ...memory, quality: rate.quality, auto: "quality" };
  } else {
    return memory;
  }
  const same =
    next.quality === memory.quality &&
    next.fit.targetMb === memory.fit.targetMb &&
    next.fit.maxQuality === memory.fit.maxQuality &&
    next.auto === memory.auto;
  return same ? memory : next;
}

export function rememberedRate(
  memory: RateMemory,
  mode: "quality" | "fitToSize"
): RateControl {
  return mode === "quality" ? { quality: memory.quality } : { fitToSize: memory.fit };
}

/** These settings with the mode that a custom bitrate goes back to. */
export function automaticSettings(
  memory: RateMemory,
  settings: ExportSettings
): ExportSettings {
  return "targetBitrate" in settings.rateControl
    ? { ...settings, rateControl: rememberedRate(memory, memory.auto) }
    : settings;
}

/** The video bitrate of an estimate, rounded the way the Bitrate field shows it. */
export function estimatedMbps(estimate: ExportEstimate): number | null {
  const bps = estimate.estimatedVideoBps || estimate.videoBps || estimate.maxVideoBps;
  if (!bps) return null;
  const step = bps >= 1_000_000 ? 100_000 : 10_000;
  return (Math.max(1, Math.round(bps / step)) * step) / 1_000_000;
}
