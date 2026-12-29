import { describe, expect, it } from "vitest";
import type { ExportSettings, MediaInfo } from "../types/ipc";
import {
  allowsMenuAction,
  findMatchingPreset,
  hasUnsavedClipEdits,
  hasUnsavedItemEdits,
  MATCH_SOURCE_PRESET,
  newClipSettings,
  opensShortcuts,
} from "./clipActions";
import {
  applyPreset, createDefaultSettings, createMatchSourceSettings, formatTimecode, parseTimecode,
} from "./format";
import { getAppBootstrap } from "./ipc";

describe("hasUnsavedClipEdits", () => {
  const clean = { trimIn: 0, trimOut: null, crop: null };
  const cropped = { ...clean, crop: { x: 0, y: 0, width: 640, height: 360 } };

  it("ignores implicit end times and rounding noise", () => {
    expect(hasUnsavedClipEdits(clean, clean, 10)).toBe(false);
    expect(hasUnsavedClipEdits({ ...clean, trimIn: 0.00005, trimOut: 9.99995 }, clean, 10)).toBe(false);
  });

  it("detects one frame at 240 fps, but not a timecode round trip", () => {
    const duration = 10;
    for (const fps of [240, 60, 30000 / 1001]) {
      const saved = { ...clean, trimIn: 480 / fps, trimOut: 960 / fps };
      const typed = (sec: number) => parseTimecode(formatTimecode(sec, fps, duration), fps)!;
      expect(hasUnsavedClipEdits(
        { ...clean, trimIn: typed(saved.trimIn), trimOut: typed(saved.trimOut) }, saved, duration
      )).toBe(false);
      expect(hasUnsavedClipEdits({ ...saved, trimIn: 481 / fps }, saved, duration)).toBe(true);
      expect(hasUnsavedClipEdits({ ...saved, trimOut: 959 / fps }, saved, duration)).toBe(true);
      expect(hasUnsavedClipEdits({ ...clean, trimOut: duration - 1 / fps }, clean, duration)).toBe(true);
    }
    expect(hasUnsavedClipEdits({ ...clean, trimOut: duration }, clean, duration)).toBe(false);
  });

  it("detects trims at either end and crop changes", () => {
    expect(hasUnsavedClipEdits({ ...clean, trimIn: 1 }, clean, 10)).toBe(true);
    expect(hasUnsavedClipEdits({ ...clean, trimOut: 9 }, clean, 10)).toBe(true);
    expect(hasUnsavedClipEdits(cropped, clean, 10)).toBe(true);
  });

  it("compares against the saved clip even when it already has edits", () => {
    const saved = { ...cropped, trimIn: 1 };
    expect(hasUnsavedClipEdits(structuredClone(saved), saved, 10)).toBe(false);
    expect(hasUnsavedClipEdits(cropped, saved, 10)).toBe(true);
    expect(hasUnsavedClipEdits({ ...saved, crop: null }, saved, 10)).toBe(true);
    expect(hasUnsavedClipEdits({ ...saved, crop: { ...saved.crop, x: 2 } }, saved, 10)).toBe(true);
  });
});

describe("hasUnsavedItemEdits", () => {
  const media = {
    container: "mov", bitrate: 9_000_000, audioTracks: [], video: { codec: "hevc" },
  } as unknown as MediaInfo;
  const stored: ExportSettings = { ...createDefaultSettings(), trimIn: 20, trimOut: 30 };
  const unsaved = (current: ExportSettings, item = stored) =>
    hasUnsavedItemEdits(current, item, media, null, 60);

  it("ignores an untouched item and the key order of the backend", () => {
    const reversed = Object.fromEntries(Object.entries(stored).reverse());
    expect(unsaved(structuredClone(stored))).toBe(false);
    expect(unsaved(reversed as unknown as ExportSettings)).toBe(false);
  });

  it("ignores the format that opening an item matched to its clip", () => {
    const item = createMatchSourceSettings();
    expect(unsaved({ ...item, container: "mov", codec: "hevc" }, item)).toBe(false);
  });

  it("detects trims and every other setting", () => {
    expect(unsaved({ ...stored, trimOut: 28 })).toBe(true);
    expect(unsaved({ ...stored, codec: "hevc" })).toBe(true);
    expect(unsaved({ ...stored, audio: "mute" })).toBe(true);
    expect(unsaved({ ...stored, rateControl: { targetBitrate: { videoKbps: 8000 } } })).toBe(true);
    expect(unsaved({ ...stored, resolution: { custom: { width: 1280, height: 720 } } })).toBe(true);
  });
});

describe("findMatchingPreset", () => {
  const media = {
    container: "mov", bitrate: 9_000_000, audioTracks: [],
    video: {
      codec: "hevc", displayWidth: 1920, displayHeight: 1080, cropWidth: 1920, cropHeight: 1080,
    },
  } as unknown as MediaInfo;
  const { audio } = createDefaultSettings();
  if (audio === "mute") throw new Error();
  const custom = {
    name: "Small", settings: {
      ...createDefaultSettings(),
      resolution: { custom: { width: 1280, height: 720 } },
      audio: { tracks: { ...audio.tracks, trackMode: "all" as const } },
    },
  };
  const edits = { trimIn: 3, trimOut: 9, crop: { x: 0, y: 0, width: 608, height: 1080 } };

  it("finds every preset again after trimming and cropping", async () => {
    const { builtInPresets } = await getAppBootstrap();
    for (const [preset, builtIn] of [
      ...builtInPresets.map((p) => [p, true] as const),
      [custom, false] as const,
    ]) {
      const item = applyPreset(
        { ...createDefaultSettings(), ...edits }, preset.settings, builtIn, media
      );
      expect(findMatchingPreset(item, builtInPresets, [custom], media, null)).toEqual({
        preset, builtIn,
      });
    }
  });

  it("finds nothing after a change that also deselects the preset", async () => {
    const { builtInPresets } = await getAppBootstrap();
    const find = (settings: ExportSettings) =>
      findMatchingPreset(settings, builtInPresets, [custom], media, null);
    expect(find({ ...createDefaultSettings(), speed: 2 })).toBeNull();
    expect(find({ ...createDefaultSettings(), audio: "mute" })).toBeNull();
    expect(find({ ...createDefaultSettings(), hardwareAcceleration: false })).toBeNull();
  });
});

describe("menu and shortcut routing", () => {
  it("only starts an available queue outside dialogs", () => {
    expect(allowsMenuAction("start-queue-export", false, true)).toBe(true);
    expect(allowsMenuAction("start-queue-export", false, false)).toBe(false);
    expect(allowsMenuAction("start-queue-export", true, true)).toBe(false);
    expect(allowsMenuAction("open-clip", false, false)).toBe(true);
    expect(allowsMenuAction("close-clip", true, true)).toBe(false);
  });

  it("reserves ? for help outside text editors and dialogs", () => {
    const event = { key: "?", metaKey: false, ctrlKey: false, altKey: false };
    expect(opensShortcuts(event, false, false)).toBe(true);
    expect(opensShortcuts(event, true, false)).toBe(false);
    expect(opensShortcuts(event, false, true)).toBe(false);
    expect(opensShortcuts({ ...event, key: "/" }, false, false)).toBe(false);
    expect(opensShortcuts({ ...event, ctrlKey: true }, false, false)).toBe(false);
  });
});

describe("newClipSettings", () => {
  const clip = (container: MediaInfo["container"], codec: string) =>
    ({ container, bitrate: 9_000_000, audioTracks: [], video: { codec } }) as unknown as MediaInfo;
  const edited: ExportSettings = {
    ...createDefaultSettings(),
    trimIn: 3,
    trimOut: 9,
    crop: { x: 0, y: 0, width: 640, height: 640 },
    resolution: { custom: { width: 720, height: 720 } },
    rateControl: { fitToSize: { targetMb: 100, maxQuality: true } },
    hardwareAcceleration: false,
    audio: "mute",
  };
  const base = { custom: { width: 1280, height: 720 } };

  it("uses the first built-in preset by default", async () => {
    const { builtInPresets } = await getAppBootstrap();
    expect(builtInPresets[0]).toEqual({
      name: MATCH_SOURCE_PRESET.name,
      settings: createMatchSourceSettings(),
    });
  });

  it("resets a loose speed but keeps the one of a preset", () => {
    const fast = { ...edited, speed: 2 };
    const speed = (preset: Parameters<typeof newClipSettings>[2]) =>
      newClipSettings(fast, base, preset, null, clip("mp4", "h264"), null).settings.speed;
    expect(speed(null)).toBe(1);
    expect(speed({ name: "Timelapse", builtIn: false })).toBe(2);
  });

  it("drops loose edits and matches the new clip", () => {
    expect(newClipSettings(edited, base, null, null, clip("mov", "hevc"), null)).toEqual({
      settings: { ...createMatchSourceSettings(), container: "mov", codec: "hevc" },
      activePreset: MATCH_SOURCE_PRESET,
      baseResolution: "matchSource",
    });
  });

  it.each([
    { name: "Fit under 10 MB", builtIn: true },
    { name: "Discord", builtIn: false },
  ])("keeps the chosen preset $name without the last clip's edits", (preset) => {
    expect(newClipSettings(edited, base, preset, null, clip("mov", "hevc"), null)).toEqual({
      settings: { ...edited, trimIn: 0, trimOut: null, crop: null, resolution: base },
      activePreset: preset,
      baseResolution: base,
    });
  });

  it("matches every next clip again while Match source is chosen", () => {
    const open = (current: ExportSettings, media: MediaInfo) =>
      newClipSettings(current, "matchSource", MATCH_SOURCE_PRESET, null, media, null).settings;
    const webm = open(createMatchSourceSettings(), clip("webm", "vp9"));
    expect(webm).toMatchObject({ container: "webm", codec: "vp9" });
    expect(open(webm, clip("mp4", "h264"))).toEqual(createMatchSourceSettings());
  });

  it.each([
    ["some tracks", 3, [2], "first"],
    ["all tracks", 2, [0, 1], "all"],
    ["no tracks", 2, [], "mute"],
    ["nothing to pick from", 0, [], "first"],
  ] as const)("carries %s over without the indices", (_, count, audioIndices, expected) => {
    const { audio } = createDefaultSettings();
    if (audio === "mute") throw new Error();
    const tracks = {
      ...audio.tracks, trackMode: "explicit" as const, audioIndices: [...audioIndices],
    };
    const previous = {
      ...clip("mp4", "h264"),
      audioTracks: Array.from({ length: count }, (_, audioIndex) => ({ audioIndex })),
    } as unknown as MediaInfo;
    const next = newClipSettings(
      { ...edited, audio: { tracks } }, base, { name: "Mine", builtIn: false }, previous,
      clip("mp4", "h264"), null
    );
    expect(next.settings.audio).toEqual(
      expected === "mute" ? "mute" : { tracks: { ...audio.tracks, trackMode: expected } }
    );
  });
});
