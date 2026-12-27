import type { ExportSettings, MenuAction } from "../types/ipc";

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
