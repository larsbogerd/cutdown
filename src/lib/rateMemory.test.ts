import { describe, expect, it } from "vitest";
import type { ExportEstimate, MediaInfo, RateControl } from "../types/ipc";
import {
  customBitrate,
  INITIAL_RATE_MEMORY,
  rememberedRate,
  rememberRate,
  replacedLimitMb,
} from "./rateMemory";

const fit = (targetMb: number, maxQuality = false): RateControl => ({
  fitToSize: { targetMb, maxQuality },
});
const bitrate = (videoKbps: number): RateControl => ({ targetBitrate: { videoKbps } });
const after = (...rates: RateControl[]) => rates.reduce(rememberRate, INITIAL_RATE_MEMORY);
const estimate = (values: Partial<ExportEstimate>) => values as ExportEstimate;
const media = (bitrate: number | null, audio: number | null = null) =>
  ({ bitrate, audioTracks: [{ bitrate: audio }] }) as MediaInfo;

describe("rate memory", () => {
  it("starts with Match source and a 50 MB limit", () => {
    expect(rememberedRate(INITIAL_RATE_MEMORY, "quality")).toEqual({ quality: "matchSource" });
    expect(rememberedRate(INITIAL_RATE_MEMORY, "fitToSize")).toEqual(fit(50));
  });

  it("restores the exact limit after a custom bitrate", () => {
    const memory = after(fit(100, true), bitrate(12_000));
    expect(rememberedRate(memory, "fitToSize")).toEqual(fit(100, true));
    expect(rememberedRate(memory, memory.auto)).toEqual(fit(100, true));
    expect(replacedLimitMb(memory, bitrate(12_000))).toBe(100);
  });

  it("restores the exact quality after Fit to size and a custom bitrate", () => {
    const memory = after({ quality: "high" }, fit(25), bitrate(5_000));
    expect(rememberedRate(memory, "quality")).toEqual({ quality: "high" });
    const direct = after(fit(25), { quality: "low" }, bitrate(5_000));
    expect(rememberedRate(direct, direct.auto)).toEqual({ quality: "low" });
    // This bitrate didn't replace the limit, but the limit is still one click away.
    expect(replacedLimitMb(direct, bitrate(5_000))).toBeNull();
    expect(rememberedRate(direct, "fitToSize")).toEqual(fit(25));
  });

  it("follows Undo and Redo like any other change", () => {
    const undone = after(fit(100), fit(250), bitrate(8_000), fit(250), fit(100));
    expect(rememberedRate(undone, "fitToSize")).toEqual(fit(100));
    const redone = rememberRate(rememberRate(undone, fit(250)), bitrate(8_000));
    expect(rememberedRate(redone, redone.auto)).toEqual(fit(250));
  });

  it("keeps the same object when nothing changes", () => {
    const memory = after(fit(100), bitrate(8_000));
    expect(rememberRate(memory, bitrate(8_000))).toBe(memory);
    const fitted = after(fit(100));
    expect(rememberRate(fitted, fit(100))).toBe(fitted);
    expect(rememberRate(INITIAL_RATE_MEMORY, { quality: "matchSource" })).toBe(
      INITIAL_RATE_MEMORY
    );
  });
});

describe("customBitrate", () => {
  const memory = after(bitrate(3_000));

  it("starts from the live estimate", () => {
    const source = media(48_000_000);
    expect(customBitrate(memory, estimate({ videoBps: 10_540_000 }), source)).toEqual(
      bitrate(10_500)
    );
    expect(
      customBitrate(memory, estimate({ videoBps: null, maxVideoBps: 9_215_000 }), source)
    ).toEqual(bitrate(9_200));
    expect(customBitrate(memory, estimate({ videoBps: 643_000 }), source)).toEqual(bitrate(640));
  });

  it("uses the clip's video bitrate until there is an estimate", () => {
    expect(customBitrate(memory, null, media(6_192_000, 192_000))).toEqual(bitrate(6_000));
    expect(customBitrate(memory, null, media(2_000_000_000))).toEqual(bitrate(200_000));
    expect(customBitrate(memory, null, media(120_000))).toEqual(bitrate(200));
  });

  it("only falls back to the last or default bitrate without real data", () => {
    expect(customBitrate(memory, null, media(null))).toEqual(bitrate(3_000));
    expect(customBitrate(INITIAL_RATE_MEMORY, null, null)).toEqual(bitrate(8_000));
  });
});
