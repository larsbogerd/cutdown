import { describe, expect, it } from "vitest";
import type { ExportEstimate, RateControl } from "../types/ipc";
import { createDefaultSettings } from "./format";
import {
  automaticSettings,
  estimatedMbps,
  INITIAL_RATE_MEMORY,
  rememberedRate,
  rememberRate,
} from "./rateMemory";

const fit = (targetMb: number, maxQuality = false): RateControl => ({
  fitToSize: { targetMb, maxQuality },
});
const bitrate = (videoKbps: number): RateControl => ({ targetBitrate: { videoKbps } });
const after = (...rates: RateControl[]) => rates.reduce(rememberRate, INITIAL_RATE_MEMORY);
const estimate = (values: Partial<ExportEstimate>) => values as ExportEstimate;

describe("rate memory", () => {
  it("starts with Match source and a 50 MB limit", () => {
    expect(rememberedRate(INITIAL_RATE_MEMORY, "quality")).toEqual({ quality: "matchSource" });
    expect(rememberedRate(INITIAL_RATE_MEMORY, "fitToSize")).toEqual(fit(50));
  });

  it("restores the exact limit after a custom bitrate", () => {
    const memory = after(fit(100, true), bitrate(12_000));
    expect(rememberedRate(memory, "fitToSize")).toEqual(fit(100, true));
    expect(rememberedRate(memory, memory.auto)).toEqual(fit(100, true));
  });

  it("restores the exact quality after Fit to size and a custom bitrate", () => {
    const memory = after({ quality: "high" }, fit(25), bitrate(5_000));
    expect(rememberedRate(memory, "quality")).toEqual({ quality: "high" });
    const direct = after(fit(25), { quality: "low" }, bitrate(5_000));
    expect(rememberedRate(direct, direct.auto)).toEqual({ quality: "low" });
    // The limit is still one click away.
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

describe("the automatic bitrate behind a custom one", () => {
  it("keeps every other setting and swaps only the rate", () => {
    const settings = { ...createDefaultSettings(), rateControl: bitrate(12_000) };
    const memory = after(fit(100, true), bitrate(12_000));
    expect(automaticSettings(memory, settings)).toEqual({
      ...settings,
      rateControl: fit(100, true),
    });
    const automatic = { ...settings, rateControl: fit(100) };
    expect(automaticSettings(after(fit(100)), automatic)).toBe(automatic);
  });

  it("centres the Quality slider on the typical rate, not its ceiling", () => {
    expect(estimatedMbps(estimate({
      videoBps: null, estimatedVideoBps: 8_864_640, maxVideoBps: 11_681_000,
    }))).toBe(8.9);
  });

  it("rounds the estimate to a readable number", () => {
    expect(estimatedMbps(estimate({ videoBps: 10_540_000 }))).toBe(10.5);
    expect(estimatedMbps(estimate({ videoBps: null, maxVideoBps: 9_215_000 }))).toBe(9.2);
    expect(estimatedMbps(estimate({ videoBps: 643_000 }))).toBe(0.64);
    expect(estimatedMbps(estimate({ videoBps: 2_000 }))).toBe(0.01);
    expect(estimatedMbps(estimate({ videoBps: null }))).toBeNull();
  });
});
