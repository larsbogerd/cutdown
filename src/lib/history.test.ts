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
  revertCropEdits,
  stepClipHistory,
  syncClipHistory,
  undo,
  type ClipHistory,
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
    const back = { clip, edits: undo(committed.edits), crop: null };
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

describe("crop session", () => {
  const clip = { path: "video.mp4" };
  const cropTo = (width: number, from: EditSnapshot = original): EditSnapshot => ({
    ...from,
    settings: {
      ...from.settings,
      crop: { x: 0, y: 0, width, height: 400 },
      resolution: { custom: { width: width / 2, height: 200 } },
    },
    cropAspect: "free",
    activePreset: null,
  });
  const trimTo = (trimIn: number, from: EditSnapshot): EditSnapshot => ({
    ...from,
    settings: { ...from.settings, trimIn },
  });

  /** A clip with one edit that can be undone and one that can be redone. */
  const start = (): ClipHistory => {
    let edits = createHistory(trimTo(1, original));
    edits = recordEdit(edits, original);
    edits = undo(recordEdit(edits, resetTrim));
    return { clip, edits, crop: null };
  };
  const edit = (
    history: ClipHistory,
    snapshot: EditSnapshot,
    before: EditSnapshot | null = original,
    dragging = false
  ) => syncClipHistory(history, clip, snapshot, dragging, before)!;

  it("adds one undo step when several crop edits are applied", () => {
    const before = start();
    let history = edit(before, original);
    for (const width of [900, 800, 700]) {
      history = edit(history, cropTo(width), original, true);
      history = edit(history, cropTo(width));
    }
    expect(history.edits).toStrictEqual(before.edits);
    expect(history.crop?.steps.past).toHaveLength(3);

    const applied = edit(history, cropTo(700), null);
    expect(applied.crop).toBeNull();
    expect(applied.edits.past).toHaveLength(before.edits.past.length + 1);
    expect(applied.edits.future).toHaveLength(0);
    expect(stepClipHistory(applied, "undo")?.present).toStrictEqual(original);
  });

  it("adds no undo step and keeps redo when cancelled", () => {
    const before = start();
    const live = cropTo(700);
    const history = edit(edit(before, original), live);
    const cancelled = edit(history, revertCropEdits(live, original), null);
    expect(cancelled).toStrictEqual(before);
    expect(stepClipHistory(cancelled, "redo")?.present).toStrictEqual(resetTrim);
  });

  it("keeps redo when the session is applied without a change", () => {
    const before = start();
    expect(edit(edit(before, original), original, null)).toStrictEqual(before);
  });

  it("undoes and redoes crop edits inside the session only", () => {
    const before = start();
    let history = edit(edit(before, original), cropTo(900));
    history = edit(history, cropTo(800));

    const first = stepClipHistory(history, "undo")!;
    expect(first.present).toStrictEqual(cropTo(900));
    // React renders the restored edit, which must not count as a new one.
    expect(edit(first.history, first.present)).toStrictEqual(first.history);
    const second = stepClipHistory(first.history, "undo")!;
    expect(second.present).toStrictEqual(original);
    expect(second.history.edits).toStrictEqual(before.edits);
    // Earlier edits stay out of reach while cropping.
    expect(stepClipHistory(second.history, "undo")).toBeNull();
    expect(stepClipHistory(second.history, "redo")?.present).toStrictEqual(cropTo(900));
  });

  it("ignores undo and redo during a drag", () => {
    const history = edit(edit(start(), original), cropTo(900));
    const dragging = edit(history, cropTo(800), original, true);
    expect(stepClipHistory(dragging, "undo")).toBeNull();
  });

  it("undoes a trim made while cropping without adding extra steps", () => {
    const before = start();
    const cropped = cropTo(900);
    const trimmed = trimTo(5, cropped);
    let history = edit(edit(edit(before, original), cropped), trimmed);
    expect(history.edits.past).toHaveLength(before.edits.past.length + 1);

    const undone = stepClipHistory(history, "undo")!;
    expect(undone.present).toStrictEqual(cropped);
    expect(undone.history.edits.present).toStrictEqual(original);
    expect(undone.history.edits.past).toStrictEqual(before.edits.past);
    expect(edit(undone.history, undone.present)).toStrictEqual(undone.history);

    const redone = stepClipHistory(undone.history, "redo")!;
    expect(redone.history).toStrictEqual(history);

    // Cancelling keeps the trim as its own step.
    history = edit(history, revertCropEdits(trimmed, original), null);
    expect(history.edits.present).toStrictEqual(trimTo(5, original));
    expect(history.edits.past).toHaveLength(before.edits.past.length + 1);
  });

  it("starts at the checkpoint when a typed size opens the session", () => {
    // The first snapshot of the session already has the new crop and size.
    const history = edit(start(), custom);
    expect(stepClipHistory(history, "undo")?.present).toStrictEqual(original);
    expect(revertCropEdits(custom, original)).toStrictEqual(original);
    const applied = edit(history, custom, null);
    expect(applied.edits.present).toStrictEqual(custom);
  });

  it("cancels crop, size, shape, link and preset but keeps other edits", () => {
    const live = trimTo(7, custom);
    expect(revertCropEdits(live, original)).toStrictEqual(trimTo(7, original));

    const recoded: EditSnapshot = {
      ...custom,
      settings: { ...custom.settings, codec: "hevc" },
    };
    const reverted = revertCropEdits(recoded, original);
    expect(reverted.settings).toStrictEqual({ ...original.settings, codec: "hevc" });
    // "HD" would no longer describe these settings.
    expect(reverted.activePreset).toBeNull();
  });

  it("drops the session with its clip", () => {
    const history = edit(edit(start(), original), cropTo(900));
    const next = syncClipHistory(history, { ...clip }, resetCrop, false, null);
    expect(next).toStrictEqual({
      clip,
      edits: createHistory(resetCrop),
      crop: null,
    });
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
    history = syncClipHistory(history, clip, rate(9200), false, null);
    expect(history!.edits.past).toEqual([rate(8000)]);
    expect(undo(history!.edits).present).toEqual(rate(8000));
  });
});
