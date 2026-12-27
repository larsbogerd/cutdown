import type {
  ExportSettings,
  HardwareCapabilities,
  MediaInfo,
  MenuAction,
  Resolution,
} from "../types/ipc";
import type { PresetSelection } from "./history";
import { createMatchSourceSettings, matchSourceFormat } from "./format";

export const MATCH_SOURCE_PRESET: PresetSelection = { name: "Match source", builtIn: true };

/** Settings without anything that belongs to one clip. */
export function withoutClipEdits(
  settings: ExportSettings,
  baseResolution: Resolution
): ExportSettings {
  const { audio } = settings;
  return {
    ...settings,
    trimIn: 0,
    trimOut: null,
    crop: null,
    resolution: baseResolution,
    audio:
      audio === "mute"
        ? "mute"
        : {
            tracks: {
              ...audio.tracks,
              trackMode: audio.tracks.trackMode === "all" ? "all" : "first",
              audioIndices: [],
            },
          },
  };
}

/**
 * What a newly opened clip starts with. A chosen preset stays. Loose edits were
 * meant for the previous clip, so they make way for Match source.
 */
export function newClipSettings(
  current: ExportSettings,
  baseResolution: Resolution,
  activePreset: PresetSelection | null,
  media: MediaInfo,
  capabilities: HardwareCapabilities | null
): { settings: ExportSettings; activePreset: PresetSelection; baseResolution: Resolution } {
  const settings = activePreset
    ? withoutClipEdits(current, baseResolution)
    : createMatchSourceSettings();
  return {
    settings: matchSourceFormat(settings, media, capabilities).settings,
    activePreset: activePreset ?? MATCH_SOURCE_PRESET,
    baseResolution: settings.resolution,
  };
}

type ClipEdits = Pick<ExportSettings, "trimIn" | "trimOut" | "crop">;

export function hasUnsavedClipEdits(current: ClipEdits, saved: ClipEdits, duration: number) {
  const a = current.crop;
  const b = saved.crop;
  return Math.abs(current.trimIn - saved.trimIn) > 0.005 ||
    Math.abs((current.trimOut ?? duration) - (saved.trimOut ?? duration)) > 0.005 ||
    a?.x !== b?.x || a?.y !== b?.y || a?.width !== b?.width || a?.height !== b?.height;
}

export function opensShortcuts(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">,
  editable: boolean, modalOpen: boolean) {
  return event.key === "?" && !event.metaKey && !event.ctrlKey && !event.altKey && !editable && !modalOpen;
}

export function allowsMenuAction(action: MenuAction, modalOpen: boolean, canStartQueue: boolean) {
  return !modalOpen && (action !== "start-queue-export" || canStartQueue);
}
