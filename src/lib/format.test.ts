import { describe, expect, it } from "vitest";
import {
  applyCropAspect,
  applyViabilitySuggestion,
  createDefaultSettings,
  formatBitrate,
  formatBytes,
  formatFps,
  formatTimecode,
  friendlyEncoderLabel,
  parseTimecode,
} from "./format";
import type { MediaInfo } from "../types/ipc";

const mockMedia: MediaInfo = {
  path: "/clips/obs_match.mkv",
  durationSeconds: 300,
  sizeBytes: 1_250_000_000,
  format: "matroska,webm",
  bitrate: 33_000_000,
  video: {
    streamIndex: 0,
    codec: "h264",
    profile: "High",
    codedWidth: 1920,
    codedHeight: 1080,
    rotation: 0,
    displayWidth: 1920,
    displayHeight: 1080,
    rFrameRate: { num: 60, den: 1 },
    avgFrameRate: { num: 60, den: 1 },
    isVfr: false,
    pixelFormat: "yuv420p",
    bitDepth: 8,
    colorSpace: "bt709",
    colorPrimaries: "bt709",
    colorTransfer: "bt709",
    colorRange: "tv",
    isHdr: false,
    hdrFormat: null,
    durationSeconds: 300,
  },
  audioTracks: [],
};

describe("formatTimecode & parseTimecode", () => {
  it("formats sub-hour and multi-hour timestamps cleanly", () => {
    expect(formatTimecode(0)).toBe("00:00.000");
    expect(formatTimecode(8.35)).toBe("00:08.350");
    expect(formatTimecode(125.4)).toBe("02:05.400");
    expect(formatTimecode(3661.005)).toBe("01:01:01.005");
  });

  it("roundtrips formatted timecodes accurately", () => {
    const samples = [0, 0.033, 8.35, 65.125, 3723.456];
    for (const s of samples) {
      const formatted = formatTimecode(s);
      const parsed = parseTimecode(formatted);
      expect(parsed).not.toBeNull();
      expect(parsed!).toBeCloseTo(s, 3);
    }
  });

  it("parses raw seconds, MM:SS, MM:SS.mmm, and HH:MM:SS.mmm", () => {
    expect(parseTimecode("12.5")).toBe(12.5);
    expect(parseTimecode("01:30")).toBe(90);
    expect(parseTimecode("00:08.350")).toBeCloseTo(8.35, 3);
    expect(parseTimecode("01:02:03.500")).toBeCloseTo(3723.5, 3);
    expect(parseTimecode("invalid")).toBeNull();
    expect(parseTimecode("01:75")).toBeNull();
    expect(parseTimecode("")).toBeNull();
  });
});

describe("formatBytes, formatBitrate, formatFps, friendlyEncoderLabel", () => {
  it("uses decimal MB/GB matching Fit-to-Size", () => {
    expect(formatBytes(500)).toBe("500 B");
    expect(formatBytes(12_500)).toBe("12.5 KB");
    expect(formatBytes(49_200_000)).toBe("49.2 MB");
    expect(formatBytes(50_000_000)).toBe("50.0 MB");
    expect(formatBytes(1_250_000_000)).toBe("1.25 GB");
  });

  it("formats bitrates and rational frame rates", () => {
    expect(formatBitrate(128_000)).toBe("128 kbps");
    expect(formatBitrate(8_600_000)).toBe("8.6 Mbps");
    expect(formatFps({ num: 60, den: 1 })).toBe("60 fps");
    expect(formatFps({ num: 30000, den: 1001 })).toBe("29.97 fps");
  });

  it("maps encoder names to human labels", () => {
    expect(friendlyEncoderLabel("h264_videotoolbox")).toBe(
      "Apple Media Engine (H.264)"
    );
    expect(friendlyEncoderLabel("h264_nvenc")).toBe("NVIDIA NVENC (H.264)");
    expect(friendlyEncoderLabel("libx264")).toBe("CPU (x264)");
  });
});

describe("applyCropAspect", () => {
  it("snaps free crops to even pixels within source bounds", () => {
    const result = applyCropAspect(
      { x: 13, y: 7, width: 955, height: 539 },
      "free",
      1920,
      1080
    );
    expect(result.x % 2).toBe(0);
    expect(result.y % 2).toBe(0);
    expect(result.width % 2).toBe(0);
    expect(result.height % 2).toBe(0);
    expect(result.x + result.width).toBeLessThanOrEqual(1920);
    expect(result.y + result.height).toBeLessThanOrEqual(1080);
  });

  it("constrains 9:16 and 1:1 presets cleanly centered with even pixels", () => {
    const vertical = applyCropAspect(
      { x: 0, y: 0, width: 1920, height: 1080 },
      "ratio9x16",
      1920,
      1080
    );
    expect(vertical).toEqual({ x: 656, y: 0, width: 608, height: 1080 });

    const square = applyCropAspect(
      { x: 0, y: 0, width: 1920, height: 1080 },
      "ratio1x1",
      1920,
      1080
    );
    expect(square).toEqual({ x: 420, y: 0, width: 1080, height: 1080 });
  });

  it("keeps crops inside odd-dimension sources", () => {
    const res = applyCropAspect(
      { x: 5, y: 5, width: 1919, height: 1079 },
      "ratio16x9",
      1919,
      1079
    );
    expect(res.x % 2).toBe(0);
    expect(res.y % 2).toBe(0);
    expect(res.width % 2).toBe(0);
    expect(res.height % 2).toBe(0);
    expect(res.x + res.width).toBeLessThanOrEqual(1918);
    expect(res.y + res.height).toBeLessThanOrEqual(1078);
  });
});

describe("applyViabilitySuggestion", () => {
  it("only flips the affected Match Source field on dropResolution", () => {
    const base = createDefaultSettings();
    const updated = applyViabilitySuggestion(base, mockMedia, {
      dropResolution: { width: 1280, height: 720 },
    });
    expect(updated.resolution).toEqual({ custom: { width: 1280, height: 720 } });
    expect(updated.fps).toBe("matchSource");
    expect(updated.codec).toBe("h264");
  });

  it("applies dropFps, switchCodec, trimUnderSeconds, and raiseLimitMb", () => {
    const base = {
      ...createDefaultSettings(),
      trimIn: 10,
      trimOut: 250,
      rateControl: { fitToSize: { targetMb: 10, maxQuality: true } },
    };

    const fpsRes = applyViabilitySuggestion(base, mockMedia, {
      dropFps: { num: 30, den: 1 },
    });
    expect(fpsRes.fps).toEqual({ custom: { num: 30, den: 1 } });
    expect(fpsRes.resolution).toBe("matchSource");

    const codecRes = applyViabilitySuggestion(base, mockMedia, {
      switchCodec: "hevc",
    });
    expect(codecRes.codec).toBe("hevc");
    expect(codecRes.container).toBe("mp4");

    const trimRes = applyViabilitySuggestion(base, mockMedia, {
      trimUnderSeconds: 45,
    });
    expect(trimRes.trimIn).toBe(10);
    expect(trimRes.trimOut).toBe(55);

    const mbRes = applyViabilitySuggestion(base, mockMedia, {
      raiseLimitMb: 25,
    });
    expect(mbRes.rateControl).toEqual({
      fitToSize: { targetMb: 25, maxQuality: true },
    });
  });
});
