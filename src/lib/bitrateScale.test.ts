import { describe, expect, it } from "vitest";
import { bitrateForKey, bitrateScale, mbpsToPosition, positionToMbps } from "./bitrateScale";

describe("bitrate slider scale", () => {
  it.each([0.02, 0.64, 3, 10.5, 48.5, 300])("puts %s Mbps in the middle", (base) => {
    expect(mbpsToPosition(base, base)).toBe(50);
    expect(mbpsToPosition(base * 2, base)).toBe(100);
    expect(mbpsToPosition(bitrateScale(base).min, base)).toBeCloseTo(0);
    expect(positionToMbps(100, base)).toBeCloseTo(base * 2);
    expect(bitrateScale(base).min).toBeGreaterThan(0);
    expect(bitrateScale(base).min).toBeLessThan(base);
  });

  it("starts at 0.5 Mbps, or lower for a low baseline", () => {
    expect(positionToMbps(0, 10.5)).toBe(0.5);
    expect(positionToMbps(0, 3)).toBe(0.3);
  });

  it("stops the handle at the right edge for higher bitrates", () => {
    expect(mbpsToPosition(80, 10.5)).toBe(100);
  });

  it("gives readable numbers", () => {
    expect(positionToMbps(57, 10.5)).toBe(12);
    expect(positionToMbps(61, 48.5)).toBe(59.2);
    expect(positionToMbps(61, 100)).toBe(122);
  });
});

describe("bitrate slider keys", () => {
  it("moves by one step, or ten with Shift", () => {
    expect(bitrateForKey("ArrowRight", false, 10.5, 10.5)).toBe(10.6);
    expect(bitrateForKey("ArrowLeft", false, 10.5, 10.5)).toBe(10.4);
    expect(bitrateForKey("ArrowRight", true, 10.5, 10.5)).toBe(11.5);
    expect(bitrateForKey("Home", false, 10.5, 10.5)).toBe(0.5);
    expect(bitrateForKey("End", false, 10.5, 10.5)).toBe(21);
    expect(bitrateForKey(" ", false, 10.5, 10.5)).toBeNull();
  });

  it("stops at the middle instead of jumping over it", () => {
    expect(bitrateForKey("ArrowLeft", true, 11, 10.5)).toBe(10.5);
    expect(bitrateForKey("ArrowRight", true, 10, 10.5)).toBe(10.5);
  });

  it("never lowers a typed bitrate past the edge when asked for more", () => {
    expect(bitrateForKey("ArrowRight", false, 80, 10.5)).toBe(80);
    expect(bitrateForKey("End", false, 80, 10.5)).toBe(80);
    expect(bitrateForKey("ArrowLeft", false, 80, 10.5)).toBe(21);
  });
});
