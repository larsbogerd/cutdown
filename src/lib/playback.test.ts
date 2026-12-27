import { describe, expect, it } from "vitest";
import {
  computePreInDeadzoneSeconds,
  resolvePlaybackBoundary,
  resolvePlaybackBoundaryMode,
  resolvePlaybackStart,
} from "./playback";

const range = { trimIn: 10, trimOut: 40, duration: 60 };
const frameDuration = 1 / 25;
const clip = { ...range, frameDuration, trackWidthPx: 900 };

describe("resolvePlaybackStart", () => {
  it.each([
    [0, 0],
    [10, 10],
    [25, 25],
    [39.95, 39.95],
    [39.96, 10],
    [40, 10],
    [40.02, 10],
    [40.025, 40.025],
    [55, 55],
    [59.96, 10],
    [60, 10],
  ])("plays from %s seconds at %s", (currentTime, expected) => {
    expect(resolvePlaybackStart({ ...clip, currentTime })).toBe(expected);
  });

  it("treats a midpoint seek on the Out frame as parked", () => {
    const currentTime = range.trimOut + frameDuration / 2;
    expect(resolvePlaybackBoundaryMode(currentTime, range.trimOut, frameDuration)).toBe("trim");
    expect(resolvePlaybackStart({ ...clip, currentTime })).toBe(range.trimIn);
  });

  it("recognises the very next frame past Out even at 60 fps", () => {
    const currentTime = range.trimOut + 1 / 60;
    expect(resolvePlaybackStart({ ...clip, currentTime, frameDuration: 1 / 60 })).toBe(currentTime);
  });

  it("restarts near clip end even with Out less than a frame from the end", () => {
    const almostFull = { ...clip, trimOut: 59.985, frameDuration: 1 / 60 };
    expect(resolvePlaybackStart({ ...almostFull, currentTime: 50 })).toBe(50);
    expect(resolvePlaybackStart({ ...almostFull, currentTime: 59.999 })).toBe(range.trimIn);
  });

  it("restarts an untrimmed clip only at its end", () => {
    const full = { ...clip, trimIn: 0, trimOut: clip.duration };
    expect(resolvePlaybackStart({ ...full, currentTime: 42 })).toBe(42);
    expect(resolvePlaybackStart({ ...full, currentTime: 60 })).toBe(0);
  });

  it.each([1, 10])("snaps only within 28 pixels before In at %s× zoom", (zoom) => {
    const trackWidthPx = clip.trackWidthPx * zoom;
    const timeAt = (px: number) => range.trimIn - (px / trackWidthPx) * range.duration;
    const start = (px: number) =>
      resolvePlaybackStart({ ...clip, currentTime: timeAt(px), trackWidthPx });
    expect(start(15)).toBe(10);
    expect(start(28)).toBe(10);
    expect(start(29)).toBe(timeAt(29));
  });

  it("uses a fallback width, keeps a one-frame minimum and caps it at the clip length", () => {
    expect(computePreInDeadzoneSeconds(90, frameDuration, 0)).toBeCloseTo(2.8);
    expect(computePreInDeadzoneSeconds(1, frameDuration, 9000)).toBe(frameDuration);
    expect(computePreInDeadzoneSeconds(0.01, frameDuration, 900)).toBe(0.01);
  });
});

describe("playback boundaries", () => {
  it("switches modes on seeks and trim edits, including a seek back to before In", () => {
    expect(resolvePlaybackBoundaryMode(15, 40, frameDuration)).toBe("trim");
    expect(resolvePlaybackBoundaryMode(45, 40, frameDuration)).toBe("tail");
    expect(resolvePlaybackBoundaryMode(45, 50, frameDuration)).toBe("trim");
    expect(resolvePlaybackBoundaryMode(40, 40, frameDuration)).toBe("trim");
    expect(resolvePlaybackBoundaryMode(5, 40, frameDuration)).toBe("trim");
  });

  it.each([true, false])("honours Out after a pre-In start even on overshoot (loop %s)", (loopTrimRange) => {
    const mode = resolvePlaybackBoundaryMode(3, range.trimOut, frameDuration);
    const playback = { ...range, mode, loopTrimRange, ended: false };
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 5 })).toBeNull();
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 30 })).toBeNull();
    const expected = loopTrimRange ? { action: "loop", time: 10 } : { action: "pause", time: 40 };
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 40.1 })).toEqual(expected);
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 60, ended: true })).toEqual(expected);
  });

  it.each([true, false])("ignores Out in the tail and pauses at duration (loop %s)", (loopTrimRange) => {
    const mode = resolvePlaybackBoundaryMode(41, range.trimOut, frameDuration);
    const playback = { ...range, mode, loopTrimRange, ended: false };
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 45 })).toBeNull();
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 59.999 })).toBeNull();
    const expected = { action: "pause", time: 60 };
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 60 })).toEqual(expected);
    expect(resolvePlaybackBoundary({ ...playback, currentTime: 59.99, ended: true })).toEqual(expected);
  });

  it("loops an untrimmed clip on native end", () => {
    expect(resolvePlaybackBoundary({
      mode: "trim", trimIn: 0, trimOut: 60, duration: 60,
      currentTime: 60, ended: true, loopTrimRange: true,
    })).toEqual({ action: "loop", time: 0 });
  });
});
