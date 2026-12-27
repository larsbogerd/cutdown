import type {
  ExportEstimate,
  MediaInfo,
  QualityStop,
  RateControl,
} from "../types/ipc";
import { sourceVideoBitrate } from "./format";

type FitToSize = Extract<RateControl, { fitToSize: unknown }>["fitToSize"];

/** The last value of each rate mode in this session, so switching never loses one. */
export interface RateMemory {
  quality: QualityStop;
  fit: FitToSize;
  videoKbps: number | null;
  /** What a custom bitrate replaced, and what Auto goes back to. */
  auto: "quality" | "fitToSize";
}

export const INITIAL_RATE_MEMORY: RateMemory = {
  quality: "matchSource",
  fit: { targetMb: 50, maxQuality: false },
  videoKbps: null,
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
    next = { ...memory, videoKbps: rate.targetBitrate.videoKbps };
  }
  const same =
    next.quality === memory.quality &&
    next.fit.targetMb === memory.fit.targetMb &&
    next.fit.maxQuality === memory.fit.maxQuality &&
    next.videoKbps === memory.videoKbps &&
    next.auto === memory.auto;
  return same ? memory : next;
}

export function rememberedRate(
  memory: RateMemory,
  mode: "quality" | "fitToSize"
): RateControl {
  return mode === "quality" ? { quality: memory.quality } : { fitToSize: memory.fit };
}

/** The limit a custom bitrate replaced, if it did. */
export function replacedLimitMb(memory: RateMemory, rate: RateControl): number | null {
  return "targetBitrate" in rate && memory.auto === "fitToSize"
    ? memory.fit.targetMb
    : null;
}

/** Start a custom bitrate from what the export or the clip uses now. */
export function customBitrate(
  memory: RateMemory,
  estimate: ExportEstimate | null,
  media: MediaInfo | null
): RateControl {
  const bps =
    estimate?.videoBps || estimate?.maxVideoBps || (media && sourceVideoBitrate(media));
  const kbps = bps ? bps / 1000 : (memory.videoKbps ?? 8000);
  const step = kbps >= 1000 ? 100 : 10;
  const videoKbps = Math.max(200, Math.min(200_000, Math.round(kbps / step) * step));
  return { targetBitrate: { videoKbps } };
}
