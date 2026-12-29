import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm as confirmDialog, open } from "@tauri-apps/plugin-dialog";
import type {
  AppBootstrap,
  AppSettings,
  CropRect,
  ContainerFormat,
  CutdownError,
  ExportEstimate,
  ExportProgressEvent,
  ExportResult,
  ExportSettings,
  FfmpegInstallProgress,
  FfmpegStatus,
  HardwareCapabilities,
  MediaInfo,
  MenuAction,
  Preset,
  QualitySample,
  PreviewReadyEvent,
  PreviewSession,
  QueueDuplicateResult,
  QueueItemView,
  QueueStateEvent,
} from "../types/ipc";
import { createDefaultSettings, createMatchSourceSettings } from "./format";

export function isTauriEnvironment(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function normalizeCutdownError(err: unknown): CutdownError {
  if (err && typeof err === "object") {
    const maybe = err as Partial<CutdownError>;
    if (typeof maybe.summary === "string" && typeof maybe.kind === "string") {
      return {
        kind: maybe.kind,
        summary: maybe.summary,
        ffmpegCommand: maybe.ffmpegCommand ?? null,
        ffmpegStderr: maybe.ffmpegStderr ?? null,
      };
    }
    if (err instanceof Error) {
      return {
        kind: "other",
        summary: err.message,
        ffmpegCommand: null,
        ffmpegStderr: null,
      };
    }
  }
  if (typeof err === "string") {
    try {
      const parsed = JSON.parse(err) as Partial<CutdownError>;
      if (parsed && typeof parsed.summary === "string") {
        return {
          kind: parsed.kind ?? "other",
          summary: parsed.summary,
          ffmpegCommand: parsed.ffmpegCommand ?? null,
          ffmpegStderr: parsed.ffmpegStderr ?? null,
        };
      }
    } catch {
      // plain string error
    }
    return {
      kind: "other",
      summary: err,
      ffmpegCommand: null,
      ffmpegStderr: null,
    };
  }
  return {
    kind: "other",
    summary: "An unexpected error occurred.",
    ffmpegCommand: null,
    ffmpegStderr: null,
  };
}

/** The status to show when the backend cannot tell anything about FFmpeg. */
export function unavailableFfmpeg(error: string): FfmpegStatus {
  return {
    available: false,
    source: "missing",
    status: "missing",
    version: null,
    managedBuild: null,
    targetBuild: "",
    targetVersion: "",
    downloadSizeBytes: null,
    ffmpegPath: null,
    ffprobePath: null,
    error,
    isPortable: false,
    manualUpdate: null,
  };
}

const FALLBACK_BOOTSTRAP: AppBootstrap = {
  ffmpegStatus: unavailableFfmpeg(
    "Running in browser preview mode (Tauri desktop runtime unavailable)."
  ),
  capabilities: null,
  capabilitiesProbing: false,
  settings: {
    customFfmpegPath: null,
    customFfprobePath: null,
    rememberLastOutputFolder: false,
    lastOutputFolder: null,
    skipSplitConfirmation: false,
    playExportSound: true,
    checkUpdatesOnLaunch: true,
  },
  builtInPresets: [
    { name: "Match source", settings: createMatchSourceSettings() },
    { name: "Everyday sharing", settings: createDefaultSettings() },
    {
      name: "Smaller MP4",
      settings: { ...createDefaultSettings(), codec: "hevc" },
    },
    {
      name: "Fit under 10 MB",
      settings: {
        ...createDefaultSettings(),
        rateControl: { fitToSize: { targetMb: 10, maxQuality: false } },
      },
    },
    {
      name: "Web playback",
      settings: { ...createDefaultSettings(), codec: "vp9", container: "webm" },
    },
    {
      name: "Video editing",
      settings: { ...createDefaultSettings(), codec: "proRes", container: "mov" },
    },
    {
      name: "Reaction GIF",
      settings: {
        ...createDefaultSettings(),
        codec: "gif",
        container: "gif",
        resolution: { maxWidth: 480 },
        fps: { custom: { num: 15, den: 1 } },
        rateControl: { fitToSize: { targetMb: 10, maxQuality: false } },
        audio: "mute",
      },
    },
  ],
  customPresets: [],
};

function normalizeQueueState(raw: unknown): QueueStateEvent {
  if (Array.isArray(raw)) {
    return {
      items: raw as QueueItemView[],
      running: (raw as QueueItemView[]).some((v) => v.item.status === "running"),
    };
  }
  if (raw && typeof raw === "object" && "items" in raw) {
    const obj = raw as QueueStateEvent;
    return {
      items: Array.isArray(obj.items) ? obj.items : [],
      running: Boolean(obj.running),
    };
  }
  return { items: [], running: false };
}

export async function getAppBootstrap(): Promise<AppBootstrap> {
  if (!isTauriEnvironment()) {
    return FALLBACK_BOOTSTRAP;
  }
  return invoke<AppBootstrap>("get_app_bootstrap");
}

export async function probeClip(path: string): Promise<MediaInfo> {
  if (!isTauriEnvironment()) {
    throw normalizeCutdownError("Video probing requires the Cutdown desktop app.");
  }
  return invoke<MediaInfo>("probe_clip", { path });
}

/** One small JPEG frame of a clip, cropped like the export. */
export async function clipThumbnail(
  source: string,
  at: number,
  crop: CropRect | null
): Promise<Blob> {
  if (!isTauriEnvironment()) {
    throw normalizeCutdownError("Thumbnails require the Cutdown desktop app.");
  }
  const jpeg = await invoke<ArrayBuffer>("clip_thumbnail", { source, at, crop });
  return new Blob([jpeg], { type: "image/jpeg" });
}

export async function preparePreview(
  path: string,
  forceProxy?: boolean,
  requestSeq?: number
): Promise<PreviewSession> {
  if (!isTauriEnvironment()) {
    throw normalizeCutdownError("Preview generation requires the Cutdown desktop app.");
  }
  return invoke<PreviewSession>("prepare_preview", {
    path,
    forceProxy: Boolean(forceProxy),
    ...(requestSeq !== undefined ? { requestSeq } : {}),
  });
}

export async function releasePreview(
  sessionId?: string | null,
  requestSeq?: number
): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("release_preview", {
    sessionId: sessionId ?? null,
    ...(requestSeq !== undefined ? { requestSeq } : {}),
  });
}

export async function estimateExport(
  media: MediaInfo,
  settings: ExportSettings
): Promise<ExportEstimate> {
  if (!isTauriEnvironment()) {
    throw normalizeCutdownError("Estimation requires the Cutdown desktop app.");
  }
  return invoke<ExportEstimate>("estimate_export_cmd", { media, settings });
}

export async function suggestOutputPath(
  source: string,
  folder: string | null,
  container: ContainerFormat
): Promise<string> {
  if (!isTauriEnvironment()) {
    return source.replace(/\.[^.]+$/, `_cutdown.${container}`);
  }
  return invoke<string>("suggest_output_path", { source, folder, container });
}

export async function startExport(
  media: MediaInfo,
  settings: ExportSettings,
  destination: string,
  jobId?: string
): Promise<ExportResult> {
  if (!isTauriEnvironment()) {
    throw normalizeCutdownError("Exporting requires the Cutdown desktop app.");
  }
  return invoke<ExportResult>("start_export", {
    media,
    settings,
    destination,
    ...(jobId ? { jobId } : {}),
  });
}

export async function cancelExport(jobId?: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("cancel_export", jobId ? { jobId } : {});
}

export async function saveCustomPreset(preset: Preset): Promise<Preset[] | void> {
  if (!isTauriEnvironment()) return;
  return invoke<Preset[] | void>("save_custom_preset", { preset });
}

export async function deleteCustomPreset(name: string): Promise<Preset[] | void> {
  if (!isTauriEnvironment()) return;
  return invoke<Preset[] | void>("delete_custom_preset", { name });
}

export async function updateAppSettings(
  settings: AppSettings
): Promise<AppBootstrap | AppSettings | void> {
  if (!isTauriEnvironment()) return;
  return invoke<AppBootstrap | AppSettings | void>("update_app_settings", {
    settings,
  });
}

export async function reprobeCapabilities(): Promise<
  AppBootstrap | HardwareCapabilities | void
> {
  if (!isTauriEnvironment()) return;
  return invoke<AppBootstrap | HardwareCapabilities | void>(
    "reprobe_capabilities"
  );
}

/** Downloads and installs the pinned FFmpeg. Only call this after a click. */
export async function ffmpegInstall(attemptId?: string): Promise<AppBootstrap> {
  if (!isTauriEnvironment()) {
    throw normalizeCutdownError("Installing FFmpeg requires the Cutdown desktop app.");
  }
  return invoke<AppBootstrap>(
    "ffmpeg_install",
    attemptId ? { attemptId } : undefined
  );
}

export async function ffmpegInstallCancel(attemptId?: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke(
    "ffmpeg_install_cancel",
    attemptId ? { attemptId } : undefined
  );
}

/** Reads the installed files again. Makes no network request. */
export async function ffmpegCheck(): Promise<AppBootstrap> {
  if (!isTauriEnvironment()) return FALLBACK_BOOTSTRAP;
  return invoke<AppBootstrap>("ffmpeg_check");
}

export async function onFfmpegInstallProgress(
  handler: (progress: FfmpegInstallProgress) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<FfmpegInstallProgress>("ffmpeg-install-progress", (event) => {
    handler(event.payload);
  });
}

/** Opens the page with the latest release in the browser. */
export async function openDownloadPage(): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("open_download_page");
}

export async function confirmAction(
  message: string,
  options?: { title?: string; okLabel?: string; cancelLabel?: string }
): Promise<boolean> {
  if (!isTauriEnvironment()) {
    return window.confirm(message);
  }
  return confirmDialog(message, {
    title: options?.title ?? "Cutdown",
    kind: "warning",
    okLabel: options?.okLabel,
    cancelLabel: options?.cancelLabel,
  });
}

export async function clearPreviewCache(): Promise<number | void> {
  if (!isTauriEnvironment()) return;
  return invoke<number | void>("clear_preview_cache");
}

export async function revealInFolder(path: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("reveal_in_folder", { path });
}

export async function queueList(): Promise<QueueStateEvent> {
  if (!isTauriEnvironment()) return { items: [], running: false };
  const raw = await invoke<unknown>("queue_list");
  return normalizeQueueState(raw);
}

export async function queueAdd(
  source: string,
  settings: ExportSettings,
  destination: string | null
): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<unknown>("queue_add", {
    source,
    settings,
    destination,
  });
  return raw ? normalizeQueueState(raw) : null;
}

export async function queueBulkAdd(
  sources: string[],
  settings: ExportSettings,
  folder: string | null
): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<unknown>("queue_bulk_add", { sources, settings, folder });
  return raw ? normalizeQueueState(raw) : null;
}

export async function queueUpdate(
  id: number,
  settings: ExportSettings,
  destination: string | null
): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<unknown>("queue_update", {
    id,
    settings,
    destination,
  });
  return raw ? normalizeQueueState(raw) : null;
}

export async function queueDuplicate(
  id: number
): Promise<QueueDuplicateResult | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<QueueDuplicateResult>("queue_duplicate", { id });
  return {
    state: normalizeQueueState(raw.state),
    duplicatedItemId: raw.duplicatedItemId,
  };
}

/** Puts a failed or cancelled item back in line. */
export async function queueRetry(id: number): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  return normalizeQueueState(await invoke<unknown>("queue_retry", { id }));
}

/** Cancels one running item. The queue goes on with the next. */
export async function queueCancelItem(id: number): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  return normalizeQueueState(await invoke<unknown>("queue_cancel_item", { id }));
}

export async function queueRemove(id: number): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<unknown>("queue_remove", { id });
  return raw ? normalizeQueueState(raw) : null;
}

export async function queueReorder(
  id: number,
  to: number
): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<unknown>("queue_reorder", { id, to });
  return raw ? normalizeQueueState(raw) : null;
}

export async function queueClearFinished(): Promise<QueueStateEvent | null> {
  if (!isTauriEnvironment()) return null;
  const raw = await invoke<unknown>("queue_clear_finished");
  return raw ? normalizeQueueState(raw) : null;
}

export async function queueStart(): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("queue_start");
}

export async function queueStop(): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("queue_stop");
}

// Event listeners

export async function onFfmpegReady(
  handler: (status: FfmpegStatus) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<FfmpegStatus>("ffmpeg-ready", (event) => {
    handler(event.payload);
  });
}

export async function onCapabilitiesReady(
  handler: (caps: HardwareCapabilities) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<HardwareCapabilities>("capabilities-ready", (event) => {
    handler(event.payload);
  });
}

export async function onPreviewReady(
  handler: (ev: PreviewReadyEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<PreviewReadyEvent>("preview-ready", (event) => {
    handler(event.payload);
  });
}

export async function onExportCompleted(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen("export-completed", handler);
}

export async function onExportProgress(
  handler: (ev: ExportProgressEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<ExportProgressEvent>("export-progress", (event) => {
    handler(event.payload);
  });
}

export async function onQueueUpdated(
  handler: (ev: QueueStateEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<unknown>("queue-updated", (event) => {
    handler(normalizeQueueState(event.payload));
  });
}

export async function onMenuAction(
  handler: (action: MenuAction) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<MenuAction>("menu-action", (event) => {
    handler(event.payload);
  });
}

// File & folder pickers

const VIDEO_EXTENSIONS = [
  "mkv",
  "mp4",
  "mov",
  "webm",
  "avi",
  "m4v",
  "ts",
  "m2ts",
  "flv",
  "wmv",
  "mxf",
  "gif",
];

export async function pickVideoFile(): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  const selected = await open({
    multiple: false,
    title: "Open video clip",
    filters: [{ name: "Video files", extensions: VIDEO_EXTENSIONS }],
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickMultipleVideoFiles(): Promise<string[]> {
  if (!isTauriEnvironment()) return [];
  const selected = await open({
    multiple: true,
    title: "Add video clips to queue",
    filters: [{ name: "Video files", extensions: VIDEO_EXTENSIONS }],
  });
  if (Array.isArray(selected)) return selected;
  if (typeof selected === "string") return [selected];
  return [];
}

export async function pickOutputFolder(
  defaultPath?: string
): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Choose output folder",
    defaultPath: defaultPath || undefined,
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickBinaryFile(title: string): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  const selected = await open({
    directory: false,
    multiple: false,
    title,
  });
  return typeof selected === "string" ? selected : null;
}

// Native OS drag-and-drop

export interface DragDropPayload {
  type: "enter" | "over" | "drop" | "leave";
  paths?: string[];
  position?: { x: number; y: number };
}

export async function onNativeFileDrop(
  handler: (payload: DragDropPayload) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  try {
    const webview = getCurrentWebview();
    return await webview.onDragDropEvent((event) => {
      const p = event.payload;
      if (p.type === "enter") {
        handler({ type: "enter", paths: p.paths, position: p.position });
      } else if (p.type === "over") {
        handler({ type: "over", position: p.position });
      } else if (p.type === "drop") {
        handler({ type: "drop", paths: p.paths, position: p.position });
      } else {
        handler({ type: "leave" });
      }
    });
  } catch {
    return () => {};
  }
}

export function previewQualitySample(
  requestId: string,
  media: MediaInfo,
  settings: ExportSettings,
  currentTime: number
) {
  return invoke<QualitySample>("preview_quality_sample", {
    requestId, media, settings, currentTime,
  });
}

export function cancelQualitySample(requestId: string) {
  return invoke<void>("cancel_quality_sample", { requestId });
}

/** Lets the app ask before quitting while the open clip has unsaved edits. */
export async function setUnsavedEdits(unsaved: boolean) {
  if (!isTauriEnvironment()) return;
  await invoke("set_unsaved_edits", { unsaved });
}

export async function setMenuState(hasClip: boolean, canExport: boolean, canStartQueue: boolean) {
  if (!isTauriEnvironment()) return;
  await invoke("set_menu_state", { hasClip, canExport, canStartQueue });
}
