export const PRE_IN_DEADZONE_PX = 28;
const FALLBACK_TRACK_WIDTH_PX = 900;

interface PlaybackRange {
  trimIn: number;
  trimOut: number;
  duration: number;
}

export type PlaybackBoundaryMode = "trim" | "tail";

export function computePreInDeadzoneSeconds(
  duration: number,
  frameDuration: number,
  trackWidthPx: number
): number {
  const width = trackWidthPx > 0 ? trackWidthPx : FALLBACK_TRACK_WIDTH_PX;
  return Math.min(duration, Math.max(frameDuration, (PRE_IN_DEADZONE_PX / width) * duration));
}

// Sample only at a start, seek or trim edit. Normal playback can overshoot Out
// between animation frames and must still honour the original boundary.
export function resolvePlaybackBoundaryMode(
  currentTime: number,
  trimOut: number,
  frameDuration: number
): PlaybackBoundaryMode {
  // Allow a midpoint seek on the Out frame, but recognise the next frame as tail.
  const pastOutEpsilon = frameDuration * 0.6;
  return currentTime > trimOut + pastOutEpsilon ? "tail" : "trim";
}

export function resolvePlaybackStart({
  currentTime, trimIn, trimOut, duration, frameDuration, trackWidthPx,
}: PlaybackRange & {
  currentTime: number;
  frameDuration: number;
  trackWidthPx: number;
}): number {
  const endEpsilon = Math.max(frameDuration, 0.02);
  if (currentTime >= duration - endEpsilon) return trimIn;
  if (resolvePlaybackBoundaryMode(currentTime, trimOut, frameDuration) === "tail") {
    return currentTime;
  }
  if (currentTime >= trimOut - endEpsilon) return trimIn;
  const deadzone = computePreInDeadzoneSeconds(duration, frameDuration, trackWidthPx);
  return currentTime < trimIn && currentTime >= trimIn - deadzone ? trimIn : currentTime;
}

export function resolvePlaybackBoundary({
  mode, currentTime, ended, trimIn, trimOut, duration, loopTrimRange,
}: PlaybackRange & {
  mode: PlaybackBoundaryMode;
  currentTime: number;
  ended: boolean;
  loopTrimRange: boolean;
}): { action: "loop" | "pause"; time: number } | null {
  const bounded = mode === "trim" && trimOut > trimIn;
  const end = bounded ? trimOut : duration;
  // Keep the monitor's 4 ms lead at Out. Tail playback runs to the actual end.
  if (!ended && currentTime < end - (bounded ? 0.004 : 0)) return null;
  return bounded && loopTrimRange
    ? { action: "loop", time: trimIn }
    : { action: "pause", time: end };
}
