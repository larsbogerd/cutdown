import type {
  ExportSettings,
  HardwareCapabilities,
  MediaInfo,
  MenuAction,
  Preset,
  Resolution,
} from "../types/ipc";
import type { PresetSelection } from "./history";
import {
  applyPreset,
  createBatchTemplate,
  createMatchSourceSettings,
  matchSourceFormat,
  normalizeSavedFormat,
} from "./format";

export const MATCH_SOURCE_PRESET: PresetSelection = { name: "Match source", builtIn: true };

/**
 * What a newly opened clip starts with. A chosen preset stays. Loose edits were
 * meant for the previous clip, so they make way for Match source. The picked tracks
 * only have a meaning for the previous clip: all of its tracks, none, or the first.
 */
export function newClipSettings(
  current: ExportSettings,
  baseResolution: Resolution,
  activePreset: PresetSelection | null,
  previousMedia: MediaInfo | null,
  media: MediaInfo,
  capabilities: HardwareCapabilities | null
): { settings: ExportSettings; activePreset: PresetSelection; baseResolution: Resolution } {
  const settings = activePreset
    ? createBatchTemplate(current, previousMedia, baseResolution)
    : createMatchSourceSettings();
  return {
    settings: matchSourceFormat(settings, media, capabilities).settings,
    activePreset: activePreset ?? MATCH_SOURCE_PRESET,
    baseResolution: settings.resolution,
  };
}

type ClipEdits = Pick<ExportSettings, "trimIn" | "trimOut" | "crop">;

// Hides rounding noise, like the check for the end of the clip in the editor, but
// stays well below one frame. At 240 fps, a frame takes 4.2 ms.
const TRIM_TOLERANCE = 1e-4;

export function hasUnsavedClipEdits(current: ClipEdits, saved: ClipEdits, duration: number) {
  const a = current.crop;
  const b = saved.crop;
  return Math.abs(current.trimIn - saved.trimIn) > TRIM_TOLERANCE ||
    Math.abs((current.trimOut ?? duration) - (saved.trimOut ?? duration)) > TRIM_TOLERANCE ||
    a?.x !== b?.x || a?.y !== b?.y || a?.width !== b?.width || a?.height !== b?.height;
}

/** Compares plain JSON values. The backend can return keys in another order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => key in right && sameJson(left[key], right[key]))
  );
}

/**
 * The preset that gives exactly these settings for this clip, so that a queue item
 * opens with the preset it was made with. Trim and crop don't count.
 */
export function findMatchingPreset(
  settings: ExportSettings,
  builtInPresets: Preset[],
  customPresets: Preset[],
  media: MediaInfo,
  capabilities: HardwareCapabilities | null
): { preset: Preset; builtIn: boolean } | null {
  const matches = (preset: Preset, builtIn: boolean) =>
    // A GIF has no audio, whatever the selection says.
    (settings.codec === "gif" || sameJson(settings.audio, preset.settings.audio)) &&
    sameJson(
      settings,
      applyPreset(settings, preset.settings, builtIn, media, capabilities)
    );
  for (const [presets, builtIn] of [
    [builtInPresets, true],
    [customPresets, false],
  ] as const) {
    const preset = presets.find((candidate) => matches(candidate, builtIn));
    if (preset) return { preset, builtIn };
  }
  return null;
}

/** Whether the editor differs from the settings of the queue item that is open in it. */
export function hasUnsavedItemEdits(
  current: ExportSettings,
  stored: ExportSettings,
  media: MediaInfo,
  capabilities: HardwareCapabilities | null,
  duration: number
): boolean {
  // Opening an item can already change its format to one that fits the clip.
  const opened = matchSourceFormat(normalizeSavedFormat(stored), media, capabilities).settings;
  const rest = (settings: ExportSettings) =>
    ({ ...settings, trimIn: 0, trimOut: null, crop: null });
  return (
    hasUnsavedClipEdits(current, opened, duration) || !sameJson(rest(current), rest(opened))
  );
}

export function opensShortcuts(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">,
  editable: boolean, modalOpen: boolean) {
  return event.key === "?" && !event.metaKey && !event.ctrlKey && !event.altKey && !editable && !modalOpen;
}

export function allowsMenuAction(action: MenuAction, modalOpen: boolean, canStartQueue: boolean) {
  return !modalOpen && (action !== "start-queue-export" || canStartQueue);
}
