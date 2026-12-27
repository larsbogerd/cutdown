import { describe, expect, it } from "vitest";
import type { MediaInfo } from "../types/ipc";
import {
  applyContainerChange,
  createDefaultSettings,
  createMatchSourceSettings,
  matchSourceFormat,
} from "./format";
import {
  beginTransaction,
  commitTransaction,
  createHistory,
  mapSettings,
  recordEdit,
  redo,
  syncClipHistory,
  undo,
  type EditSnapshot,
} from "./history";

const original: EditSnapshot = {
  settings: {
    ...createDefaultSettings(),
    trimIn: 2.125,
    trimOut: 19.875,
    crop: { x: 120, y: 30, width: 1440, height: 810 },
    resolution: { custom: { width: 960, height: 540 } },
  },
  cropAspect: "ratio16x9",
  customCropAspectRatio: null,
  aspectRatioLocked: true,
  baseResolution: { custom: { width: 1280, height: 720 } },
  activePreset: { name: "HD", builtIn: false },
};

const resetTrim: EditSnapshot = {
  ...original,
  settings: { ...original.settings, trimIn: 0, trimOut: null },
};

const resetCrop: EditSnapshot = {
  ...original,
  settings: { ...original.settings, crop: null, resolution: original.baseResolution },
  cropAspect: "free",
  activePreset: null,
};

const custom: EditSnapshot = {
  ...original,
  settings: {
    ...original.settings,
    crop: { x: 460, y: 40, width: 1000, height: 1000 },
    resolution: { custom: { width: 500, height: 500 } },
  },
  cropAspect: "free",
  customCropAspectRatio: 1,
  aspectRatioLocked: false,
  baseResolution: { custom: { width: 960, height: 540 } },
  activePreset: null,
};

describe("clip edit history", () => {
  it.each([
    ["Reset trim", resetTrim],
    ["Reset crop", resetCrop],
    ["custom resolution and aspect lock", custom],
  ] as const)("round trips %s with all linked values", (_, next) => {
    const edited = recordEdit(createHistory(original), next);
    const restored = undo(edited);
    expect(restored.present).toStrictEqual(original);
    expect(redo(restored).present).toStrictEqual(next);
  });

  it.each(["in", "out", "crop"])("groups ten %s handle moves", (handle) => {
    let history = beginTransaction(createHistory(original));
    let last = original;
    for (let i = 1; i <= 10; i++) {
      last = handle === "crop"
        ? {
            ...custom,
            settings: {
              ...custom.settings,
              crop: { x: 460, y: 40, width: 1000 - 4 * i, height: 1000 - 4 * i },
              resolution: { custom: { width: 500 - 2 * i, height: 500 - 2 * i } },
            },
          }
        : {
            ...original,
            settings: {
              ...original.settings,
              ...(handle === "in" ? { trimIn: i } : { trimOut: 20 - i }),
            },
          };
      history = recordEdit(history, last);
      expect(history.past).toHaveLength(0);
    }
    const committed = commitTransaction(history);
    expect(committed.past).toHaveLength(1);
    expect(undo(committed).present).toStrictEqual(original);
    expect(redo(undo(committed)).present).toStrictEqual(last);
  });

  it("undoes an automatic codec fallback and its preset change together", () => {
    const clip = {};
    const opened = syncClipHistory(null, clip, original, false);
    const changed = syncClipHistory(
      opened,
      clip,
      {
        ...original,
        settings: applyContainerChange(original.settings, "webm"),
        activePreset: null,
      },
      false
    )!;
    expect(changed.edits.present.settings).toMatchObject({
      container: "webm",
      codec: "vp9",
    });
    expect(changed.edits.past).toHaveLength(1);
    expect(undo(changed.edits).present).toStrictEqual(original);
  });

  it("preserves redo when a drag ends back at its starting point", () => {
    const history = undo(recordEdit(createHistory(original), resetTrim));
    const moved = recordEdit(beginTransaction(history), custom);
    const returned = recordEdit(moved, structuredClone(original));
    expect(commitTransaction(returned)).toStrictEqual(history);
    expect(commitTransaction(beginTransaction(history))).toStrictEqual(history);
  });

  it("discards redo after a new edit", () => {
    const history = undo(recordEdit(createHistory(original), resetTrim));
    const changed = recordEdit(history, custom);
    expect(redo(changed)).toBe(changed);
    expect(undo(changed).present).toStrictEqual(original);
  });

  it("starts clean on open, close and queue load, even for the same clip", () => {
    const clip = { path: "video.mp4" };
    const opened = syncClipHistory(null, clip, original, false);
    const edited = syncClipHistory(opened, clip, custom, false);
    const dragging = syncClipHistory(edited, clip, resetTrim, true);
    const committed = syncClipHistory(dragging, clip, resetTrim, false)!;
    const back = { clip, edits: undo(committed.edits) };
    expect(back.edits.past).toHaveLength(1);
    expect(back.edits.future).toHaveLength(1);

    const queue = syncClipHistory(back, { ...clip }, resetCrop, false);
    expect(queue?.edits).toStrictEqual(createHistory(resetCrop));
    const closed = syncClipHistory(dragging, null, resetTrim, false);
    expect(closed).toBeNull();
    expect(syncClipHistory(closed, clip, original, false)).toStrictEqual(opened);
  });

  it("retains the latest 100 edits", () => {
    let history = createHistory(original);
    for (let i = 1; i <= 105; i++) {
      history = recordEdit(history, {
        ...original,
        settings: { ...original.settings, trimIn: i / 10 },
      });
    }
    expect(history.past).toHaveLength(100);
    expect(history.past[0].settings.trimIn).toBe(0.5);
  });
});

describe("settings that follow from the clip", () => {
  const media = {
    container: "mov", bitrate: 9e6, audioTracks: [], video: { codec: "hevc" },
  } as unknown as MediaInfo;
  // The encoder check found no HEVC after the clip had opened as HEVC.
  const capabilities = {
    encoders: { libx264: { quality: true, main10: false, cbr: false, device: null } },
    toneMap: "unavailable" as const,
    version: "8.0",
  };
  const rematch = (settings: EditSnapshot["settings"]) =>
    matchSourceFormat(settings, media, capabilities).settings;
  const opened: EditSnapshot = {
    ...original,
    settings: matchSourceFormat(createMatchSourceSettings(), media, null).settings,
  };
  const at = (trimIn: number): EditSnapshot => ({
    ...opened,
    settings: { ...opened.settings, trimIn },
  });

  it("updates every step without adding one", () => {
    const edited = undo(recordEdit(recordEdit(createHistory(opened), at(1)), at(2)));
    const mapped = mapSettings(edited, rematch);
    expect([mapped.past.length, mapped.future.length]).toEqual([1, 1]);
    for (const { settings } of [...mapped.past, mapped.present, ...mapped.future]) {
      expect(settings).toMatchObject({ codec: "h264", container: "mp4", matchFormat: true });
    }
    expect(mapped.present.settings.trimIn).toBe(1);
    // Showing the new settings afterwards isn't an edit either.
    expect(recordEdit(mapped, { ...at(1), settings: rematch(at(1).settings) })).toBe(mapped);
  });

  it("leaves other settings alone, also during a drag", () => {
    const dragging = beginTransaction(createHistory(original));
    const mapped = mapSettings(dragging, rematch);
    expect(mapped).toEqual(dragging);
    expect(mapped.present).toBe(original);
  });

  it("turns a whole bitrate drag into one Undo step", () => {
    const rate = (videoKbps: number): EditSnapshot => ({
      ...original,
      settings: { ...original.settings, rateControl: { targetBitrate: { videoKbps } } },
    });
    const clip = {};
    let history = syncClipHistory(null, clip, rate(8000), false);
    history = syncClipHistory(history, clip, rate(8000), true);
    for (const kbps of [8400, 8800, 9200]) {
      history = syncClipHistory(history, clip, rate(kbps), true);
    }
    history = syncClipHistory(history, clip, rate(9200), false);
    expect(history!.edits.past).toEqual([rate(8000)]);
    expect(undo(history!.edits).present).toEqual(rate(8000));
  });
});
