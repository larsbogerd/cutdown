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

// A probe returns a fresh object for each open or queue load, even for the
// same path. Closing the clip drops both stacks and any unfinished drag.
export interface ClipHistory {
  clip: object;
  edits: EditHistory;
}

export function syncClipHistory(
  current: ClipHistory | null,
  clip: object | null,
  snapshot: EditSnapshot,
  dragging: boolean
): ClipHistory | null {
  if (!clip) return null;
  if (current?.clip !== clip) return { clip, edits: createHistory(snapshot) };
  const edits = dragging
    ? recordEdit(beginTransaction(current.edits), snapshot)
    : commitTransaction(recordEdit(current.edits, snapshot));
  return { clip, edits };
}
