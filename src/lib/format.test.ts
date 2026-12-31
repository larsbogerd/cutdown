import { describe, expect, it } from "vitest";
import formats from "../../crates/cutdown-core/tests/fixtures/formats.json";
import {
  applyCodecChange,
  applyContainerChange,
  applyPreset,
  applyViabilityFix,
  buildOutputFileName,
  codecDisplayName,
  codecUnavailableReason,
  CONTAINER_CODECS,
  containerUnavailableReason,
  FILE_TYPES,
  computeAspectMatchedCrop,
  computeCroppedOutputResolution,
  computeSplitPoint,
  createBatchTemplate,
  createDefaultSettings,
  createMatchSourceSettings,
  cropToDisplayDimensions,
  customSize,
  deriveBaseResolutionFromCropped,
  describeFix,
  describeQueueAudio,
  describeQueueItem,
  describeSizeWarning,
  folderFromPath,
  formatBitrate,
  formatBytes,
  formatEstimatedSize,
  formatBytesRange,
  formatFps,
  formatSizeUnderLimit,
  formatTimeLeft,
  formatTimecode,
  friendlyEncoderLabel,
  getClipDuration,
  getCropBounds,
  getDisplayToCropScale,
  isAspectRatioMismatch,
  isOverSizeLimit,
  joinPath,
  KNOWN_VIDEO_EXTENSIONS,
  effectiveSpeed,
  largeExportWarning,
  matchSourceFormat,
  normalizeTemplateAudio,
  parseTimecode,
  replaceFileExtension,
  resolveSelectedAudioIndices,
  shortEncoderLabel,
  slideTrimRange,
  snapToFrameStart,
  sourceFormat,
  sourceVideoBitrate,
  sizeWithinWidth,
  stripKnownVideoExtension,
  videoEncoderEntries,
} from "./format";
import { findMatchingPreset } from "./clipActions";
import { getAppBootstrap } from "./ipc";
import type {
  ContainerFormat,
  ExportEstimate,
  ExportSettings,
  FixChange,
  HardwareCapabilities,
  MediaInfo,
  QueueItemView,
  ViabilityFix,
  VideoCodec,
} from "../types/ipc";

const mockMedia: MediaInfo = {
  path: "/clips/obs_match.mkv",
  durationSeconds: 300,
  sizeBytes: 1_250_000_000,
  format: "matroska,webm",
  container: "mkv",
  bitrate: 33_000_000,
  video: {
    streamIndex: 0,
    codec: "h264",
    profile: "High",
    codedWidth: 1920,
    codedHeight: 1080,
    rotation: 0,
    cropWidth: 1920,
    cropHeight: 1080,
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

describe("timeline frame timecodes", () => {
  it.each([24, 23.976, 30, 29.97, 60, 59.94, 120, 240])(
    "advances exactly one frame per step at %s fps",
    (fps) => {
      const base = Math.round(fps);
      for (let frame = 0; frame <= 300; frame++) {
        const time = frame / fps;
        const code = formatTimecode(time, fps);
        const [minutes, seconds, frames] = code.split(":").map(Number);
        expect(frames).toBeLessThan(base);
        expect((minutes * 60 + seconds) * base + frames).toBe(frame);
        expect(parseTimecode(code, fps)).toBe(time);
      }
    }
  );

  it("reserves hours throughout the source, even for a short selection", () => {
    expect(formatTimecode(0, 60, 3600)).toBe("00:00:00:00");
    expect(formatTimecode(26.55, 60, 3599)).toBe("00:26:33");
    expect(formatTimecode(26.55, 60, 3600)).toBe("00:00:26:33");
    expect(formatTimecode(3595 + 29 / 30, 30, 3700)).toBe("00:59:55:29");
    expect(formatTimecode(3600, 30, 3700)).toBe("01:00:00:00");
    const fps = 60000 / 1001;
    const time = 1700 / fps;
    const code = formatTimecode(time, fps, 3600);
    expect(code).toBe("00:00:28:20");
    expect(parseTimecode(code, fps)).toBe(time);
  });

  it("pads the frame field according to the nominal rate", () => {
    expect(formatTimecode(7.25, 60)).toBe("00:07:15");
    expect(formatTimecode(0.01, 100)).toBe("00:00:01");
    expect(formatTimecode(1 / 101, 101)).toBe("00:00:001");
    expect(formatTimecode(7 + 62 / 240, 240)).toBe("00:07:062");
    expect(formatTimecode(239 / 240, 240)).toBe("00:00:239");
    expect(formatTimecode(0.99, 30)).toBe("00:01:00");
  });

  it("rolls over at a nominal hour even at fractional rates", () => {
    const hour = 3600 * 30;
    expect(formatTimecode((hour - 1) / 29.97, 29.97)).toBe("59:59:29");
    expect(formatTimecode(hour / 29.97, 29.97)).toBe("01:00:00:00");
    expect(parseTimecode("01:00:00:00", 29.97)).toBe(hour / 29.97);
    expect(parseTimecode("1:02:07:15", 60)).toBe(3727.25);
  });

  it("interprets three integer fields as MM:SS:FF only with fps", () => {
    expect(parseTimecode("01:02:03", 30)).toBe(62.1);
    expect(parseTimecode("01:02:03")).toBe(3723);
    expect(parseTimecode("01:02:03.5", 30)).toBe(3723.5);
    expect(parseTimecode("01:23.5", 29.97)).toBe(83.5);
    expect(parseTimecode("01:23", 29.97)).toBe(83);
    expect(parseTimecode("12.5", 30)).toBe(12.5);
  });

  it("carries excess frames and rejects malformed fields", () => {
    expect(parseTimecode("00:59:31", 30)).toBe(1801 / 30);
    for (const input of ["00:00:-1", "00:00:NaN", "00:60:00", "1:60:00:00"]) {
      expect(parseTimecode(input, 30)).toBeNull();
    }
  });
});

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

const fixOf = (
  changes: FixChange[],
  rest: Partial<ViabilityFix> = {}
): ViabilityFix => ({
  changes,
  resultingViability: "green",
  slower: false,
  ...rest,
});
const to720p: FixChange = { resolution: { width: 1280, height: 720 } };
const to30fps: FixChange = { fps: { num: 30, den: 1 } };

describe("applyViabilityFix", () => {
  it("changes only the settings the fix names", () => {
    const base = createDefaultSettings();
    expect(applyViabilityFix(base, fixOf([to720p]))).toEqual({
      ...base,
      resolution: { custom: { width: 1280, height: 720 } },
    });
    expect(applyViabilityFix(base, fixOf([to30fps]))).toEqual({
      ...base,
      fps: { custom: { num: 30, den: 1 } },
    });
  });

  it("applies every change of a combined fix and keeps the rest", () => {
    const tracks = {
      audioIndices: [0, 2],
      trackMode: "explicit" as const,
      mixDown: false,
      sampleRate: "matchSource" as const,
      channels: "matchSource" as const,
      bitrateKbps: null,
    };
    const base: ExportSettings = {
      ...createDefaultSettings(),
      trimIn: 10,
      trimOut: 250,
      // The planner checked HEVC in this file type, so it must not change.
      container: "mov",
      rateControl: { fitToSize: { targetMb: 10, maxQuality: true } },
      audio: { tracks },
    };
    const before = structuredClone(base);
    expect(
      applyViabilityFix(
        base,
        fixOf([{ codec: "hevc" }, to720p, to30fps, "mixAudio"])
      )
    ).toEqual({
      ...base,
      codec: "hevc",
      resolution: { custom: { width: 1280, height: 720 } },
      fps: { custom: { num: 30, den: 1 } },
      audio: { tracks: { ...tracks, mixDown: true } },
    });
    // Undo restores the old object, so it has to stay as it was.
    expect(base).toEqual(before);
  });
});

describe("Fit to size warnings", () => {
  const estimateOf = (rest: Partial<ExportEstimate>) =>
    ({
      viability: "amber",
      dimensions: { width: 1920, height: 1080 },
      fps: { num: 60, den: 1 },
      speed: 1,
      durationSeconds: 160,
      audioBps: [128_000],
      fixes: [],
      longestFittingSeconds: null,
      smallestLimitMb: null,
      ...rest,
    }) as ExportEstimate;

  it.each<[FixChange[], Partial<ViabilityFix>, string, string]>([
    [[{ codec: "hevc" }], { slower: true }, "Switch to HEVC", "Slower, plays on most devices"],
    [[{ codec: "hevc" }], {}, "Switch to HEVC", "Plays on most devices"],
    [[{ codec: "av1" }], { slower: true }, "Switch to AV1", "Slower, plays on newer devices"],
    [[to720p], {}, "Use 720p", "Smaller frame, keeps 60 fps"],
    [[to30fps], {}, "Use 30 fps", "Keeps 1080p, less smooth motion"],
    [[{ codec: "hevc" }, to720p], { slower: true }, "Use HEVC at 720p", "Slower, smaller frame"],
    [[{ codec: "hevc" }, to720p, to30fps], {}, "Use HEVC at 720p, 30 fps", "Smaller, less smooth"],
    [["mixAudio"], {}, "Mix audio into one track", "One track instead of 3"],
    [[to720p, "mixAudio"], {}, "Use 720p", "Smaller frame, keeps 60 fps, one audio track"],
  ])("describes %j", (changes, rest, action, tradeOff) => {
    const estimate = estimateOf({ audioBps: [64_000, 64_000, 64_000] });
    expect(describeFix(fixOf(changes, rest), estimate)).toEqual({
      action,
      tradeOff,
    });
  });

  it("names sizes in any shape", () => {
    const action = (width: number, height: number) =>
      describeFix(fixOf([{ resolution: { width, height } }]), estimateOf({})).action;
    expect(action(720, 1280)).toBe("Use 720p");
    expect(action(3840, 2160)).toBe("Use 4K");
    expect(action(608, 1080)).toBe("Use 608×1080");
  });

  it("calls a drop from 240 to 60 fps smooth", () => {
    const estimate = estimateOf({ fps: { num: 240, den: 1 } });
    const to60fps: FixChange = { fps: { num: 60, den: 1 } };
    expect(describeFix(fixOf([to60fps]), estimate).tradeOff).toBe(
      "Keeps 1080p, still smooth"
    );
    expect(describeFix(fixOf([to720p, to60fps]), estimate).tradeOff).toBe(
      "Smaller frame"
    );
  });

  it("warns concisely for a tight limit without a lead-in line", () => {
    const hint = (count: number) =>
      describeSizeWarning(
        estimateOf({ fixes: Array(count).fill(fixOf([to720p])) }),
        100
      );
    expect(hint(3)).toEqual({
      message: "100 MB is tight for this clip. Fast scenes may look blurry.",
      hint: null,
    });
    expect(hint(1).hint).toBeNull();
    expect(hint(0).hint).toBeNull();
  });

  it("says when fixes for a blocked export will look soft", () => {
    const red = (...fixes: ViabilityFix[]) =>
      describeSizeWarning(estimateOf({ viability: "red", fixes }), 10);
    const soft = fixOf([to720p], { resultingViability: "amber" });
    expect(red(soft, soft)).toEqual({
      message: "This clip won't fit in 10 MB at 1080p, 60 fps.",
      hint: "These fixes may look soft.",
    });
    expect(red(soft).hint).toBe("These fixes may look soft.");
    expect(red(fixOf([to720p])).hint).toBeNull();
    expect(red(fixOf([to720p]), fixOf([to30fps])).hint).toBeNull();
  });

  it("explains a dead end in plain text", () => {
    const deadEnd = (rest: Partial<ExportEstimate>) =>
      describeSizeWarning(
        estimateOf({
          viability: "red",
          durationSeconds: 600,
          audioBps: [64_000],
          longestFittingSeconds: 447,
          smallestLimitMb: 14,
          ...rest,
        }),
        10
      );
    expect(deadEnd({})).toEqual({
      message: "This clip is too long for 10 MB.",
      hint: "With other changes, trim to 07:27:00 or use 14 MB.",
    });
    expect(deadEnd({ longestFittingSeconds: null }).hint).toBe(
      "With other changes, use 14 MB."
    );
    expect(deadEnd({ durationSeconds: 900 }).message).toBe(
      "This clip is too long for 10 MB. Audio takes up most of that."
    );
    expect(deadEnd({ durationSeconds: 1500 }).message).toBe(
      "The audio alone is too big for 10 MB."
    );
  });
});

describe("C1: getClipDuration with OBS audio tails", () => {
  it("caps duration at video stream duration when container audio outlasts video", () => {
    const obsClip: MediaInfo = {
      ...mockMedia,
      durationSeconds: 60.085,
      video: { ...mockMedia.video, durationSeconds: 60.0 },
    };
    expect(getClipDuration(obsClip)).toBe(60.0);
  });

  it("counts a late video start, up to the end of the file", () => {
    const late = (startOffsetSeconds: number, durationSeconds = 5): MediaInfo => ({
      ...mockMedia,
      durationSeconds,
      video: { ...mockMedia.video, durationSeconds: 4, startOffsetSeconds },
    });
    expect(getClipDuration(late(1))).toBe(5);
    expect(getClipDuration(late(0.5))).toBe(4.5);
    expect(getClipDuration(late(1, 4.8))).toBe(4.8);
    expect(getClipDuration(late(-0.5))).toBe(4);
  });

  it("falls back to container duration when video duration is null", () => {
    const noVidDur: MediaInfo = {
      ...mockMedia,
      durationSeconds: 42.5,
      video: { ...mockMedia.video, durationSeconds: null },
    };
    expect(getClipDuration(noVidDur)).toBe(42.5);
    expect(getClipDuration(null, { durationSeconds: 12.3 })).toBe(12.3);
    expect(getClipDuration(null, null)).toBe(0);
  });
});

describe("H1: snapToFrameStart", () => {
  it("snaps mid-frame <video> timestamps back to exact frame start n / fps", () => {
    expect(snapToFrameStart((10 + 0.5) / 60, 60)).toBeCloseTo(10 / 60, 9);
    expect(snapToFrameStart(10 / 60 - 1e-7, 60)).toBeCloseTo(10 / 60, 9);
    expect(snapToFrameStart(0, 60)).toBe(0);
    expect(snapToFrameStart(-1, 60)).toBe(0);

    const fps2997 = 30000 / 1001;
    expect(snapToFrameStart((25 + 0.5) / fps2997, fps2997)).toBeCloseTo(
      25 / fps2997,
      9
    );
  });
});

describe("H3: audio trackMode defaults, selection & batch templates", () => {
  const multiTrackMedia: MediaInfo = {
    ...mockMedia,
    audioTracks: [
      {
        streamIndex: 1,
        audioIndex: 0,
        codec: "aac",
        channels: 2,
        channelLayout: "stereo",
        sampleRate: 48000,
        bitrate: 192000,
        language: null,
        title: "Game",
        displayLabel: "Track 1 — Game",
      },
      {
        streamIndex: 2,
        audioIndex: 1,
        codec: "aac",
        channels: 2,
        channelLayout: "stereo",
        sampleRate: 48000,
        bitrate: 192000,
        language: null,
        title: "Mic",
        displayLabel: "Track 2 — Mic",
      },
    ],
  };

  it("uses trackMode 'first' and empty audioIndices in default settings", () => {
    const def = createDefaultSettings();
    expect(def.audio).not.toBe("mute");
    if (def.audio !== "mute") {
      expect(def.audio.tracks.trackMode).toBe("first");
      expect(def.audio.tracks.audioIndices).toEqual([]);
    }
  });

  it("resolves visual selection for first, all, explicit, and mute", () => {
    const def = createDefaultSettings();
    expect(resolveSelectedAudioIndices(def.audio, multiTrackMedia)).toEqual([0]);
    expect(resolveSelectedAudioIndices(def.audio, mockMedia)).toEqual([]);
    expect(
      resolveSelectedAudioIndices(
        {
          tracks: {
            audioIndices: [],
            trackMode: "all",
            mixDown: true,
            sampleRate: "matchSource",
            channels: "matchSource",
            bitrateKbps: null,
          },
        },
        multiTrackMedia
      )
    ).toEqual([0, 1]);
    expect(
      resolveSelectedAudioIndices(
        {
          tracks: {
            audioIndices: [1],
            trackMode: "explicit",
            mixDown: true,
            sampleRate: "matchSource",
            channels: "matchSource",
            bitrateKbps: null,
          },
        },
        multiTrackMedia
      )
    ).toEqual([1]);
    expect(resolveSelectedAudioIndices("mute", multiTrackMedia)).toEqual([]);
  });

  it("normalizes batch/preset templates so queued clips never inherit clip-specific indices", () => {
    const singleTrackPicked = {
      ...createDefaultSettings(),
      trimIn: 5,
      trimOut: 15,
      crop: { x: 0, y: 0, width: 100, height: 100 },
      audio: {
        tracks: {
          audioIndices: [1],
          trackMode: "explicit" as const,
          mixDown: true,
          sampleRate: "matchSource" as const,
          channels: "matchSource" as const,
          bitrateKbps: null,
        },
      },
    };
    const tpl1 = createBatchTemplate(singleTrackPicked, multiTrackMedia);
    expect(tpl1.trimIn).toBe(0);
    expect(tpl1.trimOut).toBeNull();
    expect(tpl1.crop).toBeNull();
    expect(tpl1.audio).toEqual({
      tracks: {
        audioIndices: [],
        trackMode: "first",
        mixDown: true,
        sampleRate: "matchSource",
        channels: "matchSource",
        bitrateKbps: null,
      },
    });

    // When all tracks on a multi-track clip are selected, promote template to trackMode "all"
    const allTracksPicked = {
      ...singleTrackPicked,
      audio: {
        tracks: {
          ...singleTrackPicked.audio.tracks,
          audioIndices: [0, 1],
        },
      },
    };
    const tplAll = createBatchTemplate(allTracksPicked, multiTrackMedia);
    expect(tplAll.audio).toEqual({
      tracks: {
        audioIndices: [],
        trackMode: "all",
        mixDown: true,
        sampleRate: "matchSource",
        channels: "matchSource",
        bitrateKbps: null,
      },
    });

    // Silent open clip still produces trackMode "first" so queued clips keep audio
    const tplSilent = normalizeTemplateAudio(
      {
        tracks: {
          audioIndices: [],
          trackMode: "explicit",
          mixDown: true,
          sampleRate: "matchSource",
          channels: "matchSource",
          bitrateKbps: null,
        },
      },
      mockMedia
    );
    expect(tplSilent).toEqual({
      tracks: {
        audioIndices: [],
        trackMode: "first",
        mixDown: true,
        sampleRate: "matchSource",
        channels: "matchSource",
        bitrateKbps: null,
      },
    });

    // Muted stays muted, and so does a clip with every track deselected
    expect(normalizeTemplateAudio("mute", multiTrackMedia)).toBe("mute");
    const noneSelected = {
      tracks: { ...singleTrackPicked.audio.tracks, audioIndices: [] },
    };
    expect(normalizeTemplateAudio(noneSelected, multiTrackMedia)).toBe("mute");
    const oneTrack = { ...multiTrackMedia, audioTracks: multiTrackMedia.audioTracks.slice(0, 1) };
    expect(normalizeTemplateAudio(noneSelected, oneTrack)).toBe("mute");
  });
});

describe("M3 + M4: folderFromPath, joinPath, and replaceFileExtension", () => {
  it("preserves Windows and POSIX drive/root trailing slashes", () => {
    expect(folderFromPath("D:\\out.mp4")).toBe("D:\\");
    expect(folderFromPath("D:/out.mp4")).toBe("D:/");
    expect(folderFromPath("/x.mp4")).toBe("/");
    expect(folderFromPath("D:\\clips\\out.mp4")).toBe("D:\\clips");
    expect(folderFromPath("/Users/lars/out.mp4")).toBe("/Users/lars");
    expect(folderFromPath("out.mp4")).toBe("");
  });

  it("joins paths without doubling slashes on roots or trailing separators", () => {
    expect(joinPath("D:\\", "out.mp4")).toBe("D:\\out.mp4");
    expect(joinPath("/", "x.mp4")).toBe("/x.mp4");
    expect(joinPath("D:\\clips\\", "out.mp4")).toBe("D:\\clips\\out.mp4");
    expect(joinPath("D:\\clips", "out.mp4")).toBe("D:\\clips\\out.mp4");
    expect(joinPath("/Users/lars/", "out.mp4")).toBe("/Users/lars/out.mp4");
    expect(joinPath("", "out.mp4")).toBe("out.mp4");
  });

  it("only replaces known video extensions and preserves dots in filenames", () => {
    expect(replaceFileExtension("Match 1.2 highlights", "mp4")).toBe(
      "Match 1.2 highlights.mp4"
    );
    expect(replaceFileExtension("Match 1.2 highlights.mkv", "mp4")).toBe(
      "Match 1.2 highlights.mp4"
    );
    expect(replaceFileExtension("clip.MOV", "mkv")).toBe("clip.mkv");
    expect(replaceFileExtension("v2.5.final", "mov")).toBe("v2.5.final.mov");
    expect(replaceFileExtension("", "mp4")).toBe("output.mp4");
  });
});

describe("M6 + L1: anamorphic crop bounds & non-shrinking aspect switching", () => {
  it("uses cropWidth/cropHeight for anamorphic sources distinct from displayWidth", () => {
    const anamorphic: MediaInfo = {
      ...mockMedia,
      video: {
        ...mockMedia.video,
        codedWidth: 1440,
        codedHeight: 1080,
        cropWidth: 1440,
        cropHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
      },
    };
    expect(getCropBounds(anamorphic)).toEqual({ width: 1440, height: 1080 });
  });
});

describe("export presets", () => {
  it("matches the Rust presets and every default setting in order", async () => {
    const { builtInPresets } = await getAppBootstrap();
    expect(createDefaultSettings()).toEqual(formats.defaults);
    expect(builtInPresets).toEqual(
      formats.presets.map(({ name, settings }) => ({
        name,
        settings: { ...formats.defaults, ...settings },
      }))
    );
  });

  it("preserves clip edits, explicit track selection and mute for all built-ins", async () => {
    const { builtInPresets } = await getAppBootstrap();
    const settings: ExportSettings = {
      ...createDefaultSettings(),
      trimIn: 4,
      trimOut: 16,
      crop: { x: 10, y: 30, width: 720, height: 720 },
      audio: {
        tracks: {
          trackMode: "explicit",
          audioIndices: [1, 2],
          channels: "matchSource",
          sampleRate: "matchSource",
          bitrateKbps: null,
          mixDown: false,
        },
      },
    };
    for (const preset of builtInPresets) {
      for (const audio of [settings.audio, "mute"] as const) {
        expect(
          applyPreset({ ...settings, audio }, preset.settings, true, mockMedia)
        ).toEqual({
          ...matchSourceFormat(preset.settings, mockMedia, null).settings,
          trimIn: settings.trimIn,
          trimOut: settings.trimOut,
          crop: settings.crop,
          audio,
        });
      }
    }
  });

  it("keeps a legacy custom preset's own audio and normalizes MOV with AV1", () => {
    const saved: ExportSettings = {
      ...createDefaultSettings(),
      codec: "av1",
      container: "mov",
      audio: "mute",
    };
    expect(applyPreset(createDefaultSettings(), saved, false, mockMedia)).toEqual({
      ...saved,
      container: "mp4",
    });
    expect(saved.container).toBe("mov");
  });
});

describe("Issues #1, #2, #4, #5, #9, #10 regressions", () => {
  it("formats honest Quality-mode byte ranges cleanly (Issue #1)", () => {
    expect(formatBytesRange(45_000_000, 95_000_000)).toBe("~45–95 MB");
    expect(formatBytesRange(1_800_000, 3_600_000)).toBe("~1.8–3.6 MB");
    expect(formatBytesRange(450_000, 900_000)).toBe("~450–900 KB");
    expect(formatBytesRange(800_000, 1_600_000)).toBe("~800.0 KB–1.6 MB");
    expect(formatBytesRange(1_150_000_000, 2_300_000_000)).toBe("~1.15–2.30 GB");
  });

  it("strips known video extensions (including .mxf) while keeping dotted stems intact (Issues #2 & #10)", () => {
    expect(KNOWN_VIDEO_EXTENSIONS).toContain("mxf");
    expect(stripKnownVideoExtension("Match 1.2 highlights")).toBe(
      "Match 1.2 highlights"
    );
    expect(stripKnownVideoExtension("Match 1.2 highlights.mp4")).toBe(
      "Match 1.2 highlights"
    );
    expect(stripKnownVideoExtension("capture.mkv")).toBe("capture");
    expect(stripKnownVideoExtension("master.MOV")).toBe("master");
    expect(stripKnownVideoExtension("camera_a001.mxf")).toBe("camera_a001");
    expect(stripKnownVideoExtension("camera_a001.MXF")).toBe("camera_a001");

    expect(buildOutputFileName("Match 1.2 highlights", "mp4")).toBe(
      "Match 1.2 highlights.mp4"
    );
    expect(buildOutputFileName("clip.mp4", "mkv")).toBe("clip.mkv");
    expect(buildOutputFileName("   ", "mp4")).toBe("");
  });

  it("computes centered aspect-ratio-matched crop for mismatched custom WxH (Issue #4)", () => {
    // 2560 x 480 (aspect 5.3333) on 1920 x 1080 (aspect 1.7778)
    expect(isAspectRatioMismatch(2560, 480, 1920, 1080)).toBe(true);
    expect(isAspectRatioMismatch(1280, 720, 1920, 1080)).toBe(false);

    const wideCrop = computeAspectMatchedCrop(2560, 480, 1920, 1080);
    expect(wideCrop).toEqual({ x: 0, y: 360, width: 1920, height: 360 });
    expect(wideCrop.width / wideCrop.height).toBeCloseTo(2560 / 480, 4);
    expect(wideCrop.x % 2).toBe(0);
    expect(wideCrop.y % 2).toBe(0);
    expect(wideCrop.width % 2).toBe(0);
    expect(wideCrop.height % 2).toBe(0);

    // 1080 x 1920 (9:16 portrait) on 1920 x 1080
    const tallCrop = computeAspectMatchedCrop(1080, 1920, 1920, 1080);
    expect(tallCrop).toEqual({ x: 656, y: 0, width: 608, height: 1080 });
    expect(tallCrop.x + tallCrop.width).toBeLessThanOrEqual(1920);
    expect(tallCrop.y + tallCrop.height).toBeLessThanOrEqual(1080);
  });

  it("shortens hardware encoder names for quiet inspector row (Issue #5)", () => {
    expect(shortEncoderLabel("h264_videotoolbox")).toBe("Apple Media Engine");
    expect(shortEncoderLabel("hevc_nvenc")).toBe("NVIDIA NVENC");
    expect(shortEncoderLabel("libx264")).toBe("CPU (x264)");
  });

  it("validates split point bounds and frame snapping cleanly (Issue #9)", () => {
    // Inside trim range: valid and frame-snapped
    const mid = computeSplitPoint((300 + 0.5) / 60, 0, 10, 60);
    expect(mid.valid).toBe(true);
    expect(mid.splitTime).toBeCloseTo(5.0, 9);
    expect(mid.part1Duration).toBeCloseTo(5.0, 9);
    expect(mid.part2Duration).toBeCloseTo(5.0, 9);

    // At or too close to trimIn or trimOut: invalid
    expect(computeSplitPoint(0, 0, 10, 60).valid).toBe(false);
    expect(computeSplitPoint(0.02, 0, 10, 60).valid).toBe(false);
    expect(computeSplitPoint(9.98, 0, 10, 60).valid).toBe(false);
    expect(computeSplitPoint(10, 0, 10, 60).valid).toBe(false);

    // Outside active trim bounds: invalid
    expect(computeSplitPoint(2, 3, 8, 60).valid).toBe(false);
    expect(computeSplitPoint(9, 3, 8, 60).valid).toBe(false);

    // Trim range too short to split: invalid
    expect(computeSplitPoint(5.02, 5.0, 5.05, 60).valid).toBe(false);
  });

  it("scales cropped output resolution from base resolution and restores base in batch templates (Review P1 #2)", () => {
    const clip4k: MediaInfo = {
      ...mockMedia,
      video: {
        ...mockMedia.video,
        codedWidth: 3840,
        codedHeight: 2160,
        cropWidth: 3840,
        cropHeight: 2160,
        displayWidth: 3840,
        displayHeight: 2160,
      },
    };
    const base1080p = { custom: { width: 1920, height: 1080 } };
    const crop9x16 = { x: 1312, y: 0, width: 1216, height: 2160 };

    // 4K -> Web 1080p (0.5x scale) + 9:16 crop => 608x1080 (NOT 1216x2160)
    expect(computeCroppedOutputResolution(crop9x16, base1080p, clip4k)).toEqual({
      custom: { width: 608, height: 1080 },
    });
    expect(computeCroppedOutputResolution(crop9x16, "matchSource", clip4k)).toBe(
      "matchSource"
    );

    // Batch template restores baseResolution instead of leaking cropped 608x1080
    const croppedSettings = {
      ...createDefaultSettings(),
      crop: crop9x16,
      resolution: { custom: { width: 608, height: 1080 } },
    };
    const template = createBatchTemplate(croppedSettings, clip4k, base1080p);
    expect(template.crop).toBeNull();
    expect(template.resolution).toEqual(base1080p);

    // Inverting a cropped queue item (608x1080 on 4K 9:16 crop) recovers exact 1920x1080 base
    expect(
      deriveBaseResolutionFromCropped(
        { custom: { width: 608, height: 1080 } },
        crop9x16,
        clip4k
      )
    ).toEqual({ custom: { width: 1920, height: 1080 } });

    // Inverting a resolution fix (360x638 on 4K 9:16 crop) recovers a 16:9 full-frame base
    const droppedBase = deriveBaseResolutionFromCropped(
      { custom: { width: 360, height: 638 } },
      crop9x16,
      clip4k
    );
    const dropped = customSize(droppedBase)!;
    expect(dropped.width / dropped.height).toBeCloseTo(16 / 9, 2);
    expect(dropped.height).toBeGreaterThanOrEqual(638);
  });

  it("handles anamorphic SAR display space vs crop pixel space accurately (Review P2 #3)", () => {
    const anamorphic: MediaInfo = {
      ...mockMedia,
      video: {
        ...mockMedia.video,
        codedWidth: 720,
        codedHeight: 576,
        cropWidth: 720,
        cropHeight: 576,
        displayWidth: 1048,
        displayHeight: 576,
      },
    };
    const { parX, parY } = getDisplayToCropScale(anamorphic);
    expect(parX).toBeCloseTo(1048 / 720, 6);
    expect(parY).toBe(1);

    // Entering full display dims (1048x576) must NOT trigger a crop mismatch
    const fullDisplay = cropToDisplayDimensions(null, anamorphic);
    expect(fullDisplay).toEqual({ width: 1048, height: 576 });
    expect(
      isAspectRatioMismatch(1048, 576, fullDisplay.width, fullDisplay.height)
    ).toBe(false);

    // Targeting 1:1 display (576x576) crops coded 720x576 to 396x576 so SAR output is 576x576
    const squareCrop = computeAspectMatchedCrop(576, 576, 720, 576, parX, parY);
    expect(squareCrop).toEqual({ x: 162, y: 0, width: 396, height: 576 });
    expect(cropToDisplayDimensions(squareCrop, anamorphic)).toEqual({
      width: 576,
      height: 576,
    });
  });
});

describe("labels in the export panel and queue", () => {
  it("never rounds a size up to its limit", () => {
    expect(formatSizeUnderLimit(9_979_999)).toBe("9.97 MB");
    expect(formatSizeUnderLimit(9_999_999)).toBe("9.99 MB");
    expect(formatSizeUnderLimit(500_000)).toBe(formatBytes(500_000));
  });

  it("shows the typical size with the same precision in both views", () => {
    expect(formatEstimatedSize(44_310_000, false)).toBe("~44.3 MB");
    expect(formatEstimatedSize(9_979_999, true)).toBe("~9.97 MB");
    expect(formatEstimatedSize(3_360_000_000, false)).toBe("~3.36 GB");
  });

  it("shows video rates in Mbps at the precision the user entered", () => {
    for (const [videoKbps, expected] of [[100, "0.1 Mbps"], [12345, "12.345 Mbps"]] as const) {
      const view = { item: { settings: {
        ...createDefaultSettings(), rateControl: { targetBitrate: { videoKbps } },
      } } } as QueueItemView;
      expect(describeQueueItem(view)).toContain(expected);
    }
  });

  it("shows a queued speed only when it isn't normal", () => {
    const parts = (speed: number) => describeQueueItem({
      item: { settings: { ...createDefaultSettings(), speed } }, resolutionLabel: "1920 × 1080",
    } as QueueItemView);
    expect(parts(1)).toEqual(["1920×1080", "H.264", "Balanced quality"]);
    expect(parts(2)).toEqual(["1920×1080", "2×", "H.264", "Balanced quality"]);
    expect(parts(1 / 3)[1]).toBe("0.333×");
  });

  it("limits speeds like the planner does", () => {
    for (const [speed, expected] of [
      [NaN, 1], [Infinity, 1], [0, 1], [-2, 1], [1.00001, 1], [0.1, 0.25], [20, 8], [1.75, 1.75],
    ]) {
      expect(effectiveSpeed(speed)).toBe(expected);
    }
  });

  it("warns about large increases relative to the selected length", () => {
    const warning = (estimatedBytes: number, durationSeconds = 300, speed = 1) =>
      largeExportWarning(mockMedia, { estimatedBytes, durationSeconds, speed } as ExportEstimate);
    expect(warning(1_250_000_000)).toBeNull();
    expect(warning(600_000_000, 20)).toBe("About 7× the source size.");
    expect(warning(3_360_000_000)).toBe("About 3× the source size.");
    // Both exports use 20 seconds of the source.
    expect(warning(600_000_000, 10, 2)).toBe("About 7× the source size.");
    expect(warning(600_000_000, 80, 0.25)).toBe("About 7× the source size.");
    expect(largeExportWarning(
      { ...mockMedia, sizeBytes: 0, bitrate: null },
      { estimatedBytes: 2_000_000_000, durationSeconds: 100, speed: 1 } as ExportEstimate
    )).toContain("Large export");
  });

  it("only calls a sub-second ETA almost done near completion", () => {
    expect(formatTimeLeft(0.4, 37)).toBe("");
    expect(formatTimeLeft(0, 89.99)).toBe("");
    expect(formatTimeLeft(0.4, 90)).toBe("Almost done");
    expect(formatTimeLeft(NaN, 99)).toBe("");
    expect(formatTimeLeft(12.4, 37)).toBe("12 s left");
    expect(formatTimeLeft(150, 37)).toBe("3 min left");
  });

  it("blocks only a size limit that can't be reached", () => {
    const red = { viability: "red" } as ExportEstimate;
    const settings = createDefaultSettings();
    const fit = {
      ...settings,
      rateControl: { fitToSize: { targetMb: 2, maxQuality: false } },
    };
    expect(isOverSizeLimit(fit, red)).toBe(true);
    expect(isOverSizeLimit(fit, null)).toBe(false);
    expect(isOverSizeLimit({ ...fit, codec: "proRes" }, red)).toBe(false);
    expect(isOverSizeLimit(settings, red)).toBe(false);
  });

  it("describes what a queue item will produce", () => {
    const view = {
      resolutionLabel: "608 × 1080",
      item: {
        settings: {
          ...createDefaultSettings(),
          rateControl: { fitToSize: { targetMb: 10, maxQuality: false } },
        },
      },
    } as QueueItemView;
    expect(describeQueueItem(view)).toEqual([
      "608×1080",
      "H.264",
      "Up to 10 MB",
    ]);
  });

  it("points out audio that is muted, combined or left out", () => {
    const audio = createDefaultSettings().audio;
    if (audio === "mute") throw new Error();
    const describe = (
      change: Partial<typeof audio.tracks> | "mute", audioTrackCount: number | null
    ) =>
      describeQueueAudio({
        audioTrackCount,
        item: {
          settings: {
            ...createDefaultSettings(),
            audio: change === "mute" ? "mute" : { tracks: { ...audio.tracks, ...change } },
          },
        },
      } as QueueItemView);
    const pick = (...audioIndices: number[]) => ({ trackMode: "explicit" as const, audioIndices });

    expect(describe({}, null)).toEqual([]);
    expect(describe({}, 1)).toEqual([]);
    expect(describe({}, 3)).toEqual(["1 of 3 tracks"]);
    expect(describe("mute", null)).toEqual(["No audio"]);
    expect(describe("mute", 0)).toEqual([]);
    expect(describe(pick(), 2)).toEqual(["No audio"]);
    expect(describe({ trackMode: "all" }, 1)).toEqual([]);
    expect(describe({ trackMode: "all" }, 2)).toEqual(["Mixed"]);
    expect(describe({ trackMode: "all", mixDown: false }, 3)).toEqual(["3 separate tracks"]);
    expect(describe({ trackMode: "all", mixDown: false }, null)).toEqual(["Separate tracks"]);
    expect(describe(pick(0, 2), 3)).toEqual(["2 of 3 tracks", "Mixed"]);
    expect(describe({ ...pick(0, 2), mixDown: false }, 3)).toEqual(["2 of 3 tracks", "Separate"]);
  });
});

describe("slideTrimRange", () => {
  it.each<[number, number, number | null]>([
    [1.039, 3, 6],
    [-0.51, 1.48, 4.48],
    [-9, 0, 3],
    [4.97, 6.96, 9.96],
    [4.99, 7, null],
    [12, 7, null],
  ])("slides by %s seconds at 25 fps", (delta, nextIn, nextOut) => {
    expect(slideTrimRange(2, 5, delta, 10, 25)).toEqual({ nextIn, nextOut });
  });

  it("preserves the frame count at fractional frame rates", () => {
    const fps = 30000 / 1001;
    for (let frame = -30; frame <= 90; frame++) {
      const { nextIn, nextOut } = slideTrimRange(30 / fps, 103 / fps, frame / fps, 10, fps);
      expect(nextIn * fps).toBeCloseTo(30 + frame, 10);
      expect((nextOut! - nextIn) * fps).toBeCloseTo(73, 10);
    }
  });

  it("uses the clip end even for a partial final frame", () => {
    expect(slideTrimRange(1, 4, 20, 10.03, 25)).toEqual({ nextIn: 7, nextOut: null });
  });

  it("handles empty, full and zero-length ranges", () => {
    expect(slideTrimRange(0, 0, 1, 0, 24)).toEqual({ nextIn: 0, nextOut: null });
    expect(slideTrimRange(0, 10, -5, 10, 24)).toEqual({ nextIn: 0, nextOut: null });
    expect(slideTrimRange(2, 2, 1, 10, 24)).toEqual({ nextIn: 3, nextOut: 3 });
  });
});

const capabilities = (...names: string[]): HardwareCapabilities => ({
  encoders: Object.fromEntries(
    names.map((name) => [name, { main10: true, quality: true, cbr: false, device: null }])
  ),
  toneMap: "perceptualScale",
  version: "test",
});

describe("file type and codec", () => {
  const using = (codec: VideoCodec, container: ContainerFormat): ExportSettings => ({
    ...createDefaultSettings(),
    codec,
    container,
  });
  const formatOf = ({ codec, container }: ExportSettings) => [codec, container];

  it("matches Rust in order and never changes the file type on a codec edit", () => {
    expect(FILE_TYPES).toEqual(Object.keys(formats.codecs));
    expect(CONTAINER_CODECS).toEqual(formats.codecs);
    for (const container of FILE_TYPES) {
      const allowed = CONTAINER_CODECS[container];
      const base = using(allowed[0], container);
      for (const codec of ["h264", "hevc", "av1", "vp9", "proRes", "gif"] as const) {
        const next = applyCodecChange(base, codec);
        expect(next.container).toBe(container);
        expect(next.codec).toBe(allowed.includes(codec) ? codec : base.codec);
      }
    }
  });

  it("switches the codec only when the new file type can't hold it", () => {
    for (const [from, container, expected] of [
      [using("h264", "mp4"), "webm", "vp9"],
      [using("hevc", "mkv"), "webm", "vp9"],
      [using("av1", "mp4"), "webm", "av1"],
      [using("vp9", "webm"), "mkv", "vp9"],
      [using("vp9", "webm"), "mp4", "h264"],
      [using("av1", "webm"), "mp4", "av1"],
      [using("av1", "webm"), "mov", "h264"],
      [using("hevc", "mp4"), "mov", "hevc"],
      [using("proRes", "mov"), "mkv", "h264"],
    ] as Array<[ExportSettings, ContainerFormat, VideoCodec]>) {
      expect(formatOf(applyContainerChange(from, container))).toEqual([
        expected,
        container,
      ]);
    }
  });

  it("suspends Fit to size for ProRes and restores the exact limit on leaving MOV", async () => {
    const settings: ExportSettings = {
      ...createDefaultSettings(),
      trimIn: 3,
      rateControl: { fitToSize: { targetMb: 12.5, maxQuality: true } },
      audio: "mute",
    };
    const mov = applyContainerChange(settings, "mov");
    const proRes = applyCodecChange(mov, "proRes");
    expect(proRes).toEqual({ ...settings, codec: "proRes", container: "mov" });
    expect(applyContainerChange(proRes, "mp4")).toEqual(settings);
    expect(applyCodecChange(proRes, "hevc")).toEqual({ ...mov, codec: "hevc" });
    const editing = (await getAppBootstrap()).builtInPresets[5];
    expect(applyPreset(settings, editing.settings, true, mockMedia)).toEqual(proRes);
  });

  it("skips unavailable codecs and supports hardware-only and software-only options", () => {
    const caps = capabilities("hevc_videotoolbox", "libsvtav1", "prores_ks");
    const base = using("vp9", "webm");
    expect(applyContainerChange(base, "mp4", caps)).toEqual(using("hevc", "mp4"));
    expect(applyContainerChange(base, "mp4", null)).toEqual(createDefaultSettings());
    expect(applyContainerChange(base, "mov", capabilities())).toBe(base);
    const mov = using("hevc", "mov");
    expect(codecUnavailableReason(createDefaultSettings(), caps, null)).toBe(
      "unavailable"
    );
    expect(applyCodecChange(mov, "h264", caps)).toBe(mov);
    expect(applyCodecChange(mov, "proRes", caps)).toEqual(using("proRes", "mov"));
    expect(applyContainerChange(mov, "webm", caps)).toEqual(using("av1", "webm"));
    const cpu = { ...mov, hardwareAcceleration: false };
    const next = applyContainerChange(cpu, "mp4", caps);
    expect(next.codec).toBe("av1");
  });

  it("requires Opus for WebM only when the clip includes selected audio", () => {
    const caps = capabilities("libvpx-vp9", "libsvtav1");
    const media = { ...mockMedia, audioTracks: [{ audioIndex: 0 }] } as MediaInfo;
    const base = createDefaultSettings();
    expect(containerUnavailableReason(base, "webm", caps, media)).toBe(
      "Opus audio unavailable"
    );
    expect(containerUnavailableReason(base, "webm", caps, mockMedia)).toBeNull();
    expect(applyContainerChange(base, "webm", caps, media)).toBe(base);
    for (const codec of CONTAINER_CODECS.webm) {
      const webm = using(codec, "webm");
      expect(codecUnavailableReason(webm, caps, media)).toBe("Opus audio unavailable");
      expect(codecUnavailableReason(webm, caps, mockMedia)).toBeNull();
      expect(codecUnavailableReason({ ...webm, audio: "mute" }, caps, media)).toBeNull();
      expect(
        codecUnavailableReason(
          webm,
          capabilities(...Object.keys(caps.encoders), "libopus"),
          media
        )
      ).toBeNull();
    }
  });

  it("locks the file name to .webm", () => {
    const { container } = applyContainerChange(createDefaultSettings(), "webm");
    expect(buildOutputFileName("Match 1.2 highlights", container)).toBe(
      "Match 1.2 highlights.webm"
    );
    expect(buildOutputFileName("clip.mp4", container)).toBe("clip.webm");
    expect(buildOutputFileName("clip.WEBM", container)).toBe("clip.webm");
    expect(replaceFileExtension("clip.webm", "mp4")).toBe("clip.mp4");
  });

  it("names VP9 and its encoder", () => {
    expect(codecDisplayName("vp9")).toBe("VP9");
    expect(friendlyEncoderLabel("libvpx-vp9")).toBe("CPU (VP9)");
  });
});

describe("matching the source format", () => {
  const matching = createMatchSourceSettings();
  const clip = (
    container: ContainerFormat | null,
    codec: string,
    profile: string | null = null
  ): MediaInfo => ({
    ...mockMedia,
    container,
    video: { ...mockMedia.video, codec, profile },
    audioTracks: [{ audioIndex: 0, bitrate: null }] as MediaInfo["audioTracks"],
  });
  const caps = (missing: string[] = []): HardwareCapabilities => ({
    encoders: Object.fromEntries(
      formats.encoders
        .filter((name) => !missing.includes(name))
        .map((name) => [name, { quality: false, main10: false, cbr: false, device: null }])
    ),
    toneMap: "unavailable",
    version: "8.0",
  });

  it.each(formats.matching)("follows the table shared with Rust: $source", (row) => {
    const { container, codec, profile } = row.source;
    const media = clip(container as ContainerFormat | null, codec, profile);
    expect(matchSourceFormat(matching, media, caps(row.missing))).toEqual({
      settings: {
        ...matching,
        container: row.container,
        codec: row.codec,
        proResProfile: row.proResProfile ?? "standard",
      },
      note: row.note,
    });
  });

  it("only touches settings that match the source", () => {
    const media = clip("mov", "hevc");
    const fixed = createDefaultSettings();
    expect(matchSourceFormat(fixed, media, caps()).settings).toBe(fixed);
    const { settings } = matchSourceFormat(matching, media, caps());
    expect(settings).toMatchObject({ matchFormat: true, container: "mov", codec: "hevc" });
    expect(matchSourceFormat(settings, media, caps()).settings).toBe(settings);
  });

  it("goes back to MP4 with H.264 without a clip", () => {
    const { settings } = matchSourceFormat(matching, clip("mov", "prores", "HQ"), null);
    expect(settings.codec).toBe("proRes");
    expect(matchSourceFormat(settings, null, null)).toEqual({ settings: matching, note: null });
  });

  it("falls back when a setting rules out the clip's codec", () => {
    const media = clip("mov", "hevc");
    const hardwareOnly = caps(["libx265"]);
    hardwareOnly.encoders.hevc_videotoolbox = {
      quality: false, main10: true, cbr: true, device: null,
    };
    expect(matchSourceFormat(matching, media, hardwareOnly).settings.codec).toBe("hevc");
    // Without the clip's bitrate, Match source needs a quality mode.
    const unknown = { ...media, bitrate: null };
    expect(matchSourceFormat(matching, unknown, hardwareOnly).settings.codec).toBe("h264");
    const cpu = { ...matching, hardwareAcceleration: false };
    expect(matchSourceFormat(cpu, media, hardwareOnly).settings.codec).toBe("h264");
  });

  it("stops matching when the user picks a file type or codec, or a fix does", () => {
    const { settings } = matchSourceFormat(matching, clip("mov", "h264"), null);
    expect(applyCodecChange(settings, "hevc").matchFormat).toBe(false);
    expect(applyContainerChange(settings, "mkv").matchFormat).toBe(false);
    const fix = (change: FixChange): ViabilityFix => ({
      changes: [change], resultingViability: "green", slower: false,
    });
    expect(applyViabilityFix(settings, fix({ codec: "hevc" })).matchFormat).toBe(false);
    expect(
      applyViabilityFix(settings, fix({ fps: { num: 30, den: 1 } })).matchFormat
    ).toBe(true);
  });

  it("resolves presets for the open clip", () => {
    const media = clip("webm", "vp9");
    const next = applyPreset(createDefaultSettings(), matching, true, media, caps());
    expect(next).toEqual({ ...matching, container: "webm", codec: "vp9" });
    // Bulk templates keep the choice, and every file then gets its own format.
    expect(createBatchTemplate(next, media).matchFormat).toBe(true);
  });

  it("marks only values the clip really has as its own", () => {
    expect(sourceFormat(null)).toEqual({ container: null, codec: null, proResProfile: null });
    expect(sourceFormat(clip("mov", "prores", "LT"))).toEqual({
      container: "mov", codec: "proRes", proResProfile: "lt",
    });
    expect(sourceFormat(clip("mov", "prores", "4444")).proResProfile).toBeNull();
    expect(sourceFormat(clip("mov", "h264", "High")).proResProfile).toBeNull();
    expect(sourceFormat(clip(null, "mpeg2video"))).toEqual({
      container: null, codec: null, proResProfile: null,
    });
  });
});

describe("Match source size", () => {
  const media: MediaInfo = {
    ...mockMedia,
    bitrate: 10_000_000,
    audioTracks: [{ audioIndex: 0, bitrate: 200_000 }] as MediaInfo["audioTracks"],
  };

  it("reads the clip's video bitrate without its audio", () => {
    expect(sourceVideoBitrate(media)).toBe(9_800_000);
    expect(sourceVideoBitrate({ ...media, bitrate: null })).toBeNull();
    expect(sourceVideoBitrate({ ...media, bitrate: 150_000 })).toBeNull();
  });
});

describe("videoEncoderEntries", () => {
  it("leaves out the audio encoder and lists hardware first", () => {
    const support = { quality: true, main10: false, cbr: true, device: null };
    const encoders = { libopus: support, libx264: support, h264_videotoolbox: support };
    expect(videoEncoderEntries(encoders).map(([name]) => name)).toEqual([
      "h264_videotoolbox",
      "libx264",
    ]);
    // The availability checks still see it.
    expect(encoders.libopus).toBeDefined();
  });
});

describe("GIF", () => {
  const video = createDefaultSettings();
  const custom = (width: number, height: number) => ({ custom: { width, height } });
  const fps = (num: number, den = 1) => ({ custom: { num, den } });
  const fit = (targetMb: number, maxQuality = false) => ({ fitToSize: { targetMb, maxQuality } });
  const toGif = (changes: Partial<ExportSettings> = {}) =>
    applyContainerChange({ ...video, ...changes }, "gif");

  it("gets defaults for a reaction GIF where the settings don't suit one", () => {
    expect(toGif({ matchFormat: true, rateControl: { quality: "matchSource" } })).toEqual({
      ...video,
      container: "gif", codec: "gif", matchFormat: false,
      resolution: { maxWidth: 480 }, fps: fps(15), rateControl: fit(10),
    });
    for (const [before, after] of [
      [{ resolution: custom(1280, 720) }, { resolution: { maxWidth: 480 } }],
      [{ resolution: custom(320, 180) }, { resolution: custom(320, 180) }],
      [{ fps: fps(60) }, { fps: fps(15) }],
      [{ fps: fps(24000, 1001) }, { fps: fps(24000, 1001) }],
      [{ rateControl: { targetBitrate: { videoKbps: 800 } } }, { rateControl: fit(10) }],
      [{ rateControl: { quality: "nearLossless" } }, { rateControl: fit(10) }],
      [{ rateControl: { quality: "high" } }, { rateControl: { quality: "high" } }],
      [{ rateControl: fit(25, true) }, { rateControl: fit(25, true) }],
    ] as Array<[Partial<ExportSettings>, Partial<ExportSettings>]>) {
      expect(toGif(before)).toMatchObject(after);
    }
  });

  it("goes back to a valid video, and to the settings from before when known", () => {
    for (const [container, codec] of [
      ["mp4", "h264"], ["mov", "h264"], ["mkv", "h264"], ["webm", "vp9"],
    ] as const) {
      expect(applyContainerChange(toGif(), container)).toMatchObject({
        container, codec, resolution: "matchSource", fps: "matchSource",
      });
    }
    const before: ExportSettings = {
      ...video, codec: "hevc", resolution: custom(1280, 720), fps: fps(60),
      rateControl: { targetBitrate: { videoKbps: 800 } },
    };
    const gif = applyContainerChange(before, "gif");
    expect(applyContainerChange(gif, "mp4", null, null, before)).toEqual(before);
    // Choices made for the GIF itself stay.
    const edited = { ...gif, speed: 2, fps: fps(25), rateControl: { quality: "low" as const } };
    expect(applyContainerChange(edited, "mkv", null, null, before)).toMatchObject({
      codec: "hevc", speed: 2, fps: fps(25), rateControl: { quality: "low" },
    });
    // An exact size from before belongs to the crop from before.
    const cropped = { ...gif, crop: { x: 0, y: 0, width: 500, height: 500 } };
    expect(applyContainerChange(cropped, "mp4", null, null, before).resolution).toBe("matchSource");
  });

  it("is always available, unless HDR can't be converted", () => {
    const caps: HardwareCapabilities = { encoders: {}, toneMap: "unavailable", version: "9" };
    expect(containerUnavailableReason(video, "gif", caps, mockMedia)).toBeNull();
    const hdr = { ...mockMedia, video: { ...mockMedia.video, isHdr: true } };
    const keep = { ...video, hdrHandling: "preserveHdr" as const };
    expect(containerUnavailableReason(keep, "gif", caps, hdr)).toBe("SDR conversion unavailable");
  });

  it("limits the width without enlarging, also for a crop", async () => {
    expect(sizeWithinWidth({ width: 1920, height: 1080 }, 480)).toEqual({ width: 480, height: 270 });
    expect(sizeWithinWidth({ width: 320, height: 240 }, 480)).toEqual({ width: 320, height: 240 });
    const crop = { x: 0, y: 0, width: 600, height: 600 };
    const resolution = { maxWidth: 480 };
    expect(computeCroppedOutputResolution(crop, resolution, mockMedia)).toBe(resolution);
    expect(deriveBaseResolutionFromCropped(resolution, crop, mockMedia)).toBe(resolution);
    const preset = (await getAppBootstrap()).builtInPresets.at(-1)!;
    expect(preset.name).toBe("Reaction GIF");
    const settings = applyPreset({ ...video, crop }, preset.settings, true, mockMedia);
    expect(settings).toMatchObject({ codec: "gif", crop, resolution });
    expect(createBatchTemplate(settings, mockMedia, preset.settings.resolution)).toMatchObject({
      codec: "gif", crop: null, resolution,
    });
    // Its own audio choice is kept for later, but doesn't make it another preset.
    const { builtInPresets } = await getAppBootstrap();
    expect(findMatchingPreset(settings, builtInPresets, [], mockMedia, null)?.preset).toEqual(preset);
  });

  it("describes a queued GIF without audio or a bitrate", () => {
    const view = (rateControl: ExportSettings["rateControl"]) => ({
      item: { settings: { ...toGif(), speed: 2, rateControl } },
      resolutionLabel: "480 × 270", audioTrackCount: 3,
    }) as unknown as QueueItemView;
    expect(describeQueueItem(view(fit(10)))).toEqual(["480×270", "2×", "GIF", "Up to 10 MB"]);
    expect(describeQueueItem(view({ quality: "low" })).at(-1)).toBe("Compact");
    expect(describeQueueItem(view({ quality: "matchSource" })).at(-1)).toBe("High quality");
    expect(describeQueueItem(view({ targetBitrate: { videoKbps: 5000 } })).at(-1)).toBe(
      "Balanced quality"
    );
    expect(describeQueueAudio(view(fit(10)))).toEqual([]);
    expect(buildOutputFileName("cat.gif", "gif")).toBe("cat.gif");
  });
});
