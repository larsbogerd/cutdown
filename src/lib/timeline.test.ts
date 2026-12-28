import { describe, expect, it } from "vitest";
import { maxTimelineZoom, rulerTicks, zoomAtPosition } from "./timeline";

describe("timeline zoom", () => {
  it.each([24, 30000 / 1001, 60, 120])("makes individual frames reachable at %s fps", (fps) => {
    const duration = 65 * 60;
    const max = maxTimelineZoom(duration, 1 / fps);
    expect(630 * max / (duration * fps)).toBeGreaterThanOrEqual(6);
    expect(zoomAtPosition(0, max)).toBe(1);
    expect(zoomAtPosition(50, max)).toBeCloseTo(Math.sqrt(max), 2);
    expect(zoomAtPosition(100, max)).toBe(max);
  });

  it("preserves short clip zoom and scales with frame count", () => {
    expect(maxTimelineZoom(5, 1 / 60)).toBe(20);
    expect(maxTimelineZoom(3900, 1 / 60)).toBe(2 * maxTimelineZoom(3900, 1 / 30));
    expect(maxTimelineZoom(3900, 0)).toBe(maxTimelineZoom(3900, 1 / 60));
  });
});

describe("timeline ruler", () => {
  it("uses the same frame timecode at every zoom", () => {
    expect(rulerTicks(1, 1, 360, 0, 60).map(t => t.label)).toEqual([
      "00:00:00", "00:00:15", "00:00:30", "00:00:45", "00:01:00",
    ]);
    expect(rulerTicks(1, 1, 800, 0, 30)[3].label).toBe("00:00:09");
    expect(rulerTicks(3600, 1, 800, 0, 60)[0].label).toBe("00:00:00:00");
  });

  it.each([1, 20, 125.25, maxTimelineZoom(3900, 1 / 60)])(
    "keeps several labels in view throughout a 65 minute clip at %s×", (zoom) => {
      const width = 630;
      for (const fraction of [0, 0.321, 0.99, 1]) {
        const left = width * (zoom - 1) * fraction;
        const ticks = rulerTicks(3900, zoom, width, left, 60);
        expect(ticks.length).toBeLessThan(16);
        const visible = ticks.filter(t => t.left >= left && t.left <= left + width);
        expect(visible.length).toBeGreaterThanOrEqual(3);
        expect(visible[1].left - visible[0].left).toBeGreaterThanOrEqual(79.99);
        expect(new Set(visible.map(t => t.label)).size).toBe(visible.length);
      }
    }
  );

  it("does not draw a ruler before layout or without media", () => {
    expect(rulerTicks(0, 1, 630, 0, 60)).toEqual([]);
    expect(rulerTicks(3900, 1, 0, 0, 60)).toEqual([]);
  });
});
