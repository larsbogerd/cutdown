import type { ExportEstimate } from "../types/ipc";

/** Keep the same unit and precision as the editable video bitrate. */
export function formatVideoBitrate(kbps: number): string {
  return `${kbps / 1000} Mbps`;
}

/** The planner estimates at its codec and pixel-rate floor below the usable range. */
export function customBitrateWarning(kbps: number, estimate: ExportEstimate): string | null {
  if (estimate.estimatedVideoBps > kbps * 1000) {
    const floor = formatVideoBitrate(Math.ceil(estimate.estimatedVideoBps / 1000));
    return `Below the encoder’s reliable range. Size estimated at ${floor}.`;
  }
  return estimate.viability === "amber" ? "May look soft." : null;
}

/** How close to the middle, in pixels, a drag catches on the automatic bitrate. */
export const SNAP_PX = 4.5;

/** The middle of the slider while there is no estimate, such as before a clip is open. */
export const FALLBACK_BASE_MBPS = 8;

export interface BitrateScale {
  min: number;
  max: number;
  step: number;
}

/** The slider runs from about nothing, through `base` in the middle, to twice `base`. */
export function bitrateScale(base: number): BitrateScale {
  return {
    min: Math.max(Math.min(0.1, base / 2), Math.min(0.5, base * 0.1)),
    max: base * 2,
    step: base >= 50 ? 1 : base >= 2 ? 0.1 : 0.01,
  };
}

/** Position in percent. Anything past the right edge stays at the edge. */
export function mbpsToPosition(mbps: number, base: number): number {
  const { min } = bitrateScale(base);
  const position =
    mbps < base ? ((mbps - min) / (base - min)) * 50 : (mbps / base) * 50;
  return Math.max(0, Math.min(100, position));
}

export function positionToMbps(position: number, base: number): number {
  const p = Math.max(0, Math.min(100, position));
  const { min } = bitrateScale(base);
  return roundToStep(
    p < 50 ? min + ((base - min) * p) / 50 : (base * p) / 50,
    base
  );
}

function roundToStep(mbps: number, base: number): number {
  const { min, max, step } = bitrateScale(base);
  const rounded = Math.round(mbps / step) * step;
  return Number(Math.max(min, Math.min(max, rounded)).toFixed(3));
}

/** The bitrate after a key press on the slider. Null for keys it doesn't use. */
export function bitrateForKey(
  key: string,
  shift: boolean,
  mbps: number,
  base: number
): number | null {
  const { min, max, step } = bitrateScale(base);
  const move = (steps: number) => {
    const next = roundToStep(mbps + steps * step, base);
    // From a typed value past the right edge, "more" must not mean less.
    if (steps > 0 && next < mbps) return mbps;
    // Large steps stop at the middle instead of jumping over it.
    return (mbps - base) * (next - base) < 0 ? base : next;
  };
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      return move(shift ? 10 : 1);
    case "ArrowLeft":
    case "ArrowDown":
      return move(shift ? -10 : -1);
    case "PageUp":
      return move(10);
    case "PageDown":
      return move(-10);
    case "Home":
      return Number(min.toFixed(3));
    case "End":
      return Math.max(mbps, max);
    default:
      return null;
  }
}
