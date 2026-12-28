import { formatTimecode } from "./format";

/**
 * The index of the last frame of a clip. Durations are often rounded to a millisecond
 * or a microsecond, in both directions, which is always less than half a frame.
 */
export function lastFrameIndex(duration: number, fps: number): number {
  return Math.max(0, Math.round(duration * fps) - 1);
}

// Keep at most 100 frames in view at full zoom, even on a narrow timeline.
export function maxTimelineZoom(duration: number, frameDuration: number): number {
  const frames = duration / (frameDuration > 0 ? frameDuration : 1 / 60);
  return Math.max(20, Math.ceil(frames / 100));
}

// Equal slider distances multiply the scale, so the first few zoom levels
// remain reachable on a long clip.
export function zoomAtPosition(position: number, maxZoom: number): number {
  return Number((maxZoom ** (position / 100)).toFixed(2));
}

const MIN_TICK_PX = 80;
const STEPS_MS = [
  1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500,
  1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000, 1800000,
];

export function rulerTicks(duration: number, zoom: number, viewportWidth: number, leftPx: number, fps: number) {
  if (duration <= 0 || viewportWidth <= 0) return [];
  const trackWidth = viewportWidth * zoom;
  const msPerPx = duration * 1000 / trackWidth;
  const minStep = Math.max(MIN_TICK_PX * msPerPx, 1000 / fps);
  const step = STEPS_MS.find((s) => s >= minStep) ?? Math.ceil(minStep / 1800000) * 1800000;

  // One extra tick on each side keeps labels visible while scrolling. Integer
  // milliseconds keep quarter seconds exact, even hours into the clip.
  const first = Math.max(0, Math.floor(leftPx * msPerPx / step) - 1);
  const last = Math.ceil((leftPx + viewportWidth) * msPerPx / step) + 1;
  const ticks = [];
  for (let i = first; i <= last && i * step <= duration * 1000; i++) {
    const time = i * step / 1000;
    const left = time / duration * trackWidth;
    ticks.push({
      time,
      left,
      alignEnd: trackWidth - left < MIN_TICK_PX / 2,
      label: formatTimecode(time, fps, duration),
    });
  }
  return ticks;
}
