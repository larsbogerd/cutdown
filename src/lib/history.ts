import type { CropAspectPreset, ExportSettings, Resolution } from "../types/ipc";

export interface PresetSelection {
  name: string;
  builtIn: boolean;
}

export interface EditSnapshot {
  settings: ExportSettings;
  cropAspect: CropAspectPreset;
  customCropAspectRatio: number | null;
  aspectRatioLocked: boolean;
  baseResolution: Resolution;
  activePreset: PresetSelection | null;
}

export interface EditHistory {
  past: readonly EditSnapshot[];
  present: EditSnapshot;
  future: readonly EditSnapshot[];
  transaction: EditSnapshot | null;
}

const LIMIT = 100;

export function createHistory(present: EditSnapshot): EditHistory {
  return { past: [], present, future: [], transaction: null };
}

export function beginTransaction(history: EditHistory): EditHistory {
  if (history.transaction) return history;
  return { ...history, transaction: history.present };
}

export function recordEdit(history: EditHistory, present: EditSnapshot): EditHistory {
  if (history.transaction) return { ...history, present };
  // Snapshots contain only immutable, JSON-compatible IPC values. A drag can
  // return to its starting coordinates with entirely new crop objects.
  if (JSON.stringify(history.present) === JSON.stringify(present)) return history;
  return {
    ...createHistory(present),
    past: [...history.past, history.present].slice(-LIMIT),
  };
}

export function commitTransaction(history: EditHistory): EditHistory {
  if (!history.transaction) return history;
  return recordEdit(
    { ...history, present: history.transaction, transaction: null },
    history.present
  );
}

export function undo(history: EditHistory): EditHistory {
  const present = history.past.at(-1);
  if (!present || history.transaction) return history;
  return {
    ...history,
    present,
    past: history.past.slice(0, -1),
    future: [...history.future, history.present],
  };
}

export function redo(history: EditHistory): EditHistory {
  const present = history.future.at(-1);
  if (!present || history.transaction) return history;
  return {
    ...history,
    present,
    past: [...history.past, history.present],
    future: history.future.slice(0, -1),
  };
}

/**
 * Rewrite the settings in every snapshot without adding an edit, for values that
 * follow from the clip and only became known after it was opened.
 */
export function mapSettings(
  history: EditHistory,
  change: (settings: ExportSettings) => ExportSettings
): EditHistory {
  const map = (snapshot: EditSnapshot) => {
    const settings = change(snapshot.settings);
    return settings === snapshot.settings ? snapshot : { ...snapshot, settings };
  };
  return {
    past: history.past.map(map),
    present: map(history.present),
    future: history.future.map(map),
    transaction: history.transaction && map(history.transaction),
  };
}

/**
 * An open Crop mode. `before` is what Cancel goes back to. `steps` are the edits
 * since then, which Undo and Redo walk through while Crop mode is open.
 */
export interface CropSession {
  before: EditSnapshot;
  steps: EditHistory;
}

// Export settings that a crop never changes. Trimming keeps the preset active.
function presetFields(settings: ExportSettings): string {
  return JSON.stringify({
    ...settings,
    trimIn: 0,
    trimOut: null,
    crop: null,
    resolution: "matchSource",
  });
}

/** Puts back everything that Crop mode changes and keeps all other edits. */
export function revertCropEdits(
  current: EditSnapshot,
  before: EditSnapshot
): EditSnapshot {
  // The old preset no longer applies if, for example, the codec changed since.
  const samePreset =
    presetFields(current.settings) === presetFields(before.settings);
  return {
    ...current,
    settings: {
      ...current.settings,
      crop: before.settings.crop,
      resolution: before.settings.resolution,
    },
    cropAspect: before.cropAspect,
    customCropAspectRatio: before.customCropAspectRatio,
    aspectRatioLocked: before.aspectRatioLocked,
    baseResolution: before.baseResolution,
    activePreset: samePreset ? before.activePreset : null,
  };
}

// A probe returns a fresh object for each open or queue load, even for the
// same path. Closing the clip drops both stacks and any unfinished drag.
export interface ClipHistory {
  clip: object;
  edits: EditHistory;
  crop: CropSession | null;
}

function advance(
  history: EditHistory,
  snapshot: EditSnapshot,
  dragging: boolean
): EditHistory {
  return dragging
    ? recordEdit(beginTransaction(history), snapshot)
    : commitTransaction(recordEdit(history, snapshot));
}

/**
 * While Crop mode is open (`cropBefore` is set), the main history sees the crop
 * as it was before. Applying the crop then adds one step and cancelling none.
 */
export function syncClipHistory(
  current: ClipHistory | null,
  clip: object | null,
  snapshot: EditSnapshot,
  dragging: boolean,
  cropBefore: EditSnapshot | null = null
): ClipHistory | null {
  if (!clip) return null;
  if (current?.clip !== clip) {
    return { clip, edits: createHistory(snapshot), crop: null };
  }
  if (!cropBefore) {
    return { clip, edits: advance(current.edits, snapshot, dragging), crop: null };
  }
  const steps =
    current.crop?.before === cropBefore
      ? current.crop.steps
      : createHistory(cropBefore);
  return {
    clip,
    edits: advance(current.edits, revertCropEdits(snapshot, cropBefore), dragging),
    crop: { before: cropBefore, steps: advance(steps, snapshot, dragging) },
  };
}

/** Undo or redo one edit. In Crop mode, this stays within the open session. */
export function stepClipHistory(
  history: ClipHistory,
  action: "undo" | "redo"
): { history: ClipHistory; present: EditSnapshot } | null {
  const step = action === "undo" ? undo : redo;
  if (!history.crop) {
    const edits = step(history.edits);
    if (edits === history.edits) return null;
    return { history: { ...history, edits }, present: edits.present };
  }
  const { before } = history.crop;
  const steps = step(history.crop.steps);
  if (steps === history.crop.steps) return null;
  // Trimming in Crop mode is in both histories, so both take the step.
  const outside = JSON.stringify(revertCropEdits(steps.present, before));
  const edits =
    outside === JSON.stringify(history.edits.present)
      ? history.edits
      : step(history.edits);
  return {
    history: { ...history, edits, crop: { before, steps } },
    present: steps.present,
  };
}
