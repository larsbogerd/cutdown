import { flushSync } from "react-dom";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueueTimecodes } from "./lib/queueTimecodes";
import { lastFrameIndex, maxTimelineZoom } from "./lib/timeline";
import { resolvePlaybackStart } from "./lib/playback";
import { playExportSound } from "./lib/exportSound";
import {
  mapSettings,
  revertCropEdits,
  stepClipHistory,
  syncClipHistory,
  type ClipHistory,
  type EditSnapshot,
  type PresetSelection,
} from "./lib/history";
import {
  automaticSettings,
  estimatedMbps,
  INITIAL_RATE_MEMORY,
  rememberRate,
} from "./lib/rateMemory";
import type {
  AppBootstrap,
  AppSettings,
  CropAspectPreset,
  CropRect,
  CutdownError,
  ExportEstimate,
  ExportProgress,
  ExportResult,
  ExportSettings,
  FfmpegStatus,
  HardwareCapabilities,
  ManualUpdateKind,
  MediaInfo,
  MenuAction,
  Preset,
  PreviewSession,
  QueueItem,
  QueueItemView,
  QueueStateEvent,
  Resolution,
  ViabilityFix,
} from "./types/ipc";
import {
  applyPreset,
  applyViabilityFix,
  buildOutputFileName,
  codecUnavailableReason,
  computeAspectMatchedCrop,
  computeCroppedOutputResolution,
  computeSplitPoint,
  createBatchTemplate,
  createMatchSourceSettings,
  cropToDisplayDimensions,
  customSize,
  deriveBaseResolutionFromCropped,
  fileNameFromPath,
  folderFromPath,
  getClipDuration,
  getCropBounds,
  getDisplayToCropScale,
  isAspectRatioMismatch,
  isOverSizeLimit,
  joinPath,
  matchSourceFormat,
  normalizeSavedFormat,
  rationalToNumber,
  snapEvenFloor,
  snapToFrameStart,
  stripKnownVideoExtension,
} from "./lib/format";
import {
  cancelExport,
  clearPreviewCache,
  confirmAction,
  deleteCustomPreset,
  estimateExport,
  ffmpegCheck,
  getAppBootstrap,
  isTauriEnvironment,
  normalizeCutdownError,
  onCapabilitiesReady,
  onFfmpegReady,
  onExportCompleted,
  onExportProgress,
  onMenuAction,
  setMenuState,
  setUnsavedEdits,
  onNativeFileDrop,
  onPreviewReady,
  onQueueUpdated,
  openDownloadPage,
  pickMultipleVideoFiles,
  pickOutputFolder,
  pickVideoFile,
  preparePreview,
  probeClip,
  queueAdd,
  queueBulkAdd,
  queueCancelItem,
  queueClearFinished,
  queueDuplicate,
  queueList,
  queueRemove,
  queueReorder,
  queueRetry,
  queueStart,
  queueStop,
  queueUpdate,
  releasePreview,
  reprobeCapabilities,
  revealInFolder,
  saveCustomPreset,
  startExport,
  suggestOutputPath,
  unavailableFfmpeg,
  updateAppSettings,
} from "./lib/ipc";
import {
  cancelFfmpegInstall,
  clearFfmpegInstallResult,
  getFfmpegInstallState,
  installFfmpeg,
  useFfmpegInstallState,
} from "./lib/ffmpeg";
import {
  checkForUpdates,
  downloadAndInstallUpdate,
  getUpdaterState,
  restartToUpdate,
  useUpdaterState,
} from "./lib/updater";
import { ShortcutsModal } from "./components/ShortcutsModal";
import {
  allowsMenuAction,
  findMatchingPreset,
  hasUnsavedClipEdits,
  hasUnsavedItemEdits,
  newClipSettings,
  opensShortcuts,
  sameJson,
} from "./lib/clipActions";
import { pressableControl, spacePressesControl } from "./lib/shortcuts";
import { Banner } from "./components/controls";
import { KeepChangesDialog } from "./components/KeepChangesDialog";
import { TopBar } from "./components/TopBar";
import { changePreviewVolume, loadPreviewAudio, savePreviewAudio, togglePreviewMute } from "./lib/previewAudio";
import { VideoMonitor } from "./components/VideoMonitor";
import { FfmpegSetupCard } from "./components/FfmpegSetupCard";
import { TrimTimeline } from "./components/TrimTimeline";
import { ExportInspector } from "./components/ExportInspector";
import { BatchQueuePanel } from "./components/BatchQueueDrawer";
import { SettingsModal } from "./components/SettingsModal";
import { SplitConfirmModal } from "./components/SplitConfirmModal";
import { LogDrawer, type LogContext } from "./components/LogDrawer";

const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "range",
  "button",
  "submit",
  "reset",
]);

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(target.type.toLowerCase());
  }
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

// Only text fields own an undo stack. A focused picker still edits the clip.
function hasTextUndo(target: EventTarget | null): target is HTMLElement {
  return isEditableElement(target) && !(target instanceof HTMLSelectElement);
}

// Exports, app updates and FFmpeg installs exclude each other. An app update restarts Cutdown,
// and an FFmpeg install changes the program that exports use.
const EXPORT_RUNNING = "Finish or cancel the running export first.";
const QUEUE_RUNNING = "Wait for the queue to finish or stop it first.";
const FFMPEG_INSTALLING = "Wait for the FFmpeg install to finish or cancel it first.";
const STARTING = "Wait until Cutdown has started.";
const APP_UPDATING = "Wait for the Cutdown update to finish first.";

function isAppUpdating(): boolean {
  const { status } = getUpdaterState();
  return status === "downloading" || status === "installing" || status === "restarting";
}

function isUpdateHandoff(): boolean {
  const { status } = getUpdaterState();
  return status === "installing" || status === "restarting";
}

/** Why an export cannot start right now. Reads the live state, so it is safe in old closures. */
function getExportBlocker(): string | null {
  if (isAppUpdating()) return APP_UPDATING;
  return getFfmpegInstallState().status === "installing" ? FFMPEG_INSTALLING : null;
}

export default function App() {
  // Bootstrap & app-wide state
  const [ffmpegStatus, setFfmpegStatus] = useState<FfmpegStatus | null>(null);
  const [capabilities, setCapabilities] = useState<HardwareCapabilities | null>(
    null
  );
  const [capabilitiesProbing, setCapabilitiesProbing] = useState(false);
  const [appSettings, setAppSettings] = useState<AppSettings>({
    customFfmpegPath: null,
    customFfprobePath: null,
    rememberLastOutputFolder: false,
    lastOutputFolder: null,
    skipSplitConfirmation: false,
    playExportSound: true,
    checkUpdatesOnLaunch: true,
  });
  const [builtInPresets, setBuiltInPresets] = useState<Preset[]>([]);
  const [customPresets, setCustomPresets] = useState<Preset[]>([]);
  const [activePreset, setActivePreset] = useState<PresetSelection | null>(null);
  const [configWarning, setConfigWarning] = useState<string | null>(null);

  // Active clip & preview state
  const [media, setMedia] = useState<MediaInfo | null>(null);
  const [preview, setPreview] = useState<PreviewSession | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [clipLoadError, setClipLoadError] = useState<string | null>(null);
  const [appError, setAppError] = useState<string | null>(null);

  // Transport & crop state
  const [currentTime, setCurrentTime] = useState(0);
  const [seekVersion, setSeekVersion] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [shuttleRate, setShuttleRate] = useState(0);
  const [loopTrimRange, setLoopTrimRange] = useState(true);
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [trackWidthPx, setTrackWidthPx] = useState(0);
  // The edit to go back to when cropping is cancelled. Null while Crop mode is closed.
  const [cropBefore, setCropBefore] = useState<EditSnapshot | null>(null);
  const cropMode = cropBefore !== null;
  const [cropAspect, setCropAspect] = useState<CropAspectPreset>("free");
  const [customCropAspectRatio, setCustomCropAspectRatio] = useState<
    number | null
  >(null);
  const [aspectRatioLocked, setAspectRatioLocked] = useState(true);
  const [previewAudio, setPreviewAudio] = useState(loadPreviewAudio);
  useEffect(() => savePreviewAudio(previewAudio), [previewAudio]);

  const [soloAudioTrackIndex, setSoloAudioTrackIndex] = useState<number | null>(
    null
  );

  // Export settings, estimate & output path
  const [settings, setSettings] = useState<ExportSettings>(
    createMatchSourceSettings
  );
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const activePresetRef = useRef(activePreset);
  activePresetRef.current = activePreset;
  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const presetsRef = useRef({ builtIn: builtInPresets, custom: customPresets });
  presetsRef.current = { builtIn: builtInPresets, custom: customPresets };
  const mediaRef = useRef(media);
  mediaRef.current = media;
  // Derived while rendering, so that it also follows Undo, presets and queue items.
  const [storedRates, setStoredRates] = useState(INITIAL_RATE_MEMORY);
  const rateMemory = rememberRate(storedRates, settings.rateControl);
  if (rateMemory !== storedRates) setStoredRates(rateMemory);
  // Tracks the user's chosen uncropped base resolution so clip-specific crops
  // never overwrite presets, subsequent clips, or batch templates.
  const baseResolutionRef = useRef<Resolution>("matchSource");
  const historyRef = useRef<ClipHistory | null>(null);
  const liveEditRef = useRef<EditSnapshot | null>(null);
  const cropDragStartRef = useRef<EditSnapshot | null>(null);
  const [editDragging, setEditDragging] = useState(false);

  // Capture a single snapshot after React batches all parts of an edit.
  useLayoutEffect(() => {
    const snapshot: EditSnapshot = {
      settings,
      cropAspect,
      customCropAspectRatio,
      aspectRatioLocked,
      baseResolution: baseResolutionRef.current,
      activePreset,
    };
    liveEditRef.current = snapshot;
    historyRef.current = syncClipHistory(
      historyRef.current, media, snapshot, editDragging, cropBefore
    );
  }, [
    media,
    settings,
    cropAspect,
    customCropAspectRatio,
    aspectRatioLocked,
    activePreset,
    editDragging,
    cropBefore,
  ]);

  // The encoder check may finish after the clip has opened. That can change which
  // format matches the clip, but it isn't an edit to undo.
  useLayoutEffect(() => {
    const match = (value: ExportSettings) =>
      matchSourceFormat(value, media, capabilities).settings;
    if (historyRef.current) {
      const { clip, edits, crop } = historyRef.current;
      historyRef.current = {
        clip,
        edits: mapSettings(edits, match),
        crop: crop
          ? {
              before: { ...crop.before, settings: match(crop.before.settings) },
              steps: mapSettings(crop.steps, match),
            }
          : null,
      };
    }
    setSettings(match);
  }, [media, capabilities]);

  const applyEdit = useCallback((edit: EditSnapshot) => {
    baseResolutionRef.current = edit.baseResolution;
    setSettings(edit.settings);
    setCropAspect(edit.cropAspect);
    setCustomCropAspectRatio(edit.customCropAspectRatio);
    setAspectRatioLocked(edit.aspectRatioLocked);
    setActivePreset(edit.activePreset);
  }, []);

  const restoreEdit = useCallback((action: "undo" | "redo") => {
    const history = historyRef.current;
    if (!history) return;
    const next = stepClipHistory(history, action);
    if (!next) return;
    historyRef.current = next.history;
    applyEdit(next.present);
  }, [applyEdit]);

  // An open session keeps its first checkpoint, whatever opens Crop mode again.
  const openCropSession = useCallback(() => {
    const live = liveEditRef.current;
    setCropBefore((before) => before ?? live);
  }, []);

  // The crop is already in the settings, so applying it only drops the checkpoint.
  const applyCropSession = useCallback(() => setCropBefore(null), []);

  const cropBeforeRef = useRef(cropBefore);
  cropBeforeRef.current = cropBefore;
  const cancelCropSession = useCallback(() => {
    const before = cropBeforeRef.current;
    if (!before || !liveEditRef.current) return;
    applyEdit(revertCropEdits(liveEditRef.current, before));
    setCropBefore(null);
  }, [applyEdit]);

  const handleCropDrag = useCallback(
    (active: boolean, revert = false) => {
      const start = cropDragStartRef.current;
      if (revert && start && liveEditRef.current) {
        applyEdit(revertCropEdits(liveEditRef.current, start));
      }
      cropDragStartRef.current = active ? liveEditRef.current : null;
      setEditDragging(active);
    },
    [applyEdit]
  );

  const splitInFlightRef = useRef(false);
  const lastShortcutDispatchRef = useRef<{ action: MenuAction; at: number } | null>(
    null
  );
  const [lastEstimate, setEstimate] = useState<ExportEstimate | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  // What the export would be without a custom bitrate. It outlives edits, so that
  // the Bitrate field doesn't go blank between two estimates.
  const [lastAuto, setLastAuto] = useState<{
    media: MediaInfo;
    capabilities: HardwareCapabilities | null;
    key: string;
    estimate: ExportEstimate;
  } | null>(null);
  const autoSettings = automaticSettings(rateMemory, settings);
  const autoKey = JSON.stringify(autoSettings);
  const autoEstimate =
    lastAuto?.media === media &&
    lastAuto?.capabilities === capabilities &&
    lastAuto?.key === autoKey
      ? lastAuto.estimate
      : null;
  const baselineMbps =
    lastAuto && lastAuto.media === media ? estimatedMbps(lastAuto.estimate) : null;
  const [estimating, setEstimating] = useState(false);
  // Only the readout can reuse a previous result. Advice must match the edit.
  const estimate = estimating ? null : lastEstimate;
  const [outputFolder, setOutputFolder] = useState("");
  const [outputFileStem, setOutputFileStem] = useState("");
  // Where the clip would go when it was opened. Null until that is known.
  const [openedOutput, setOpenedOutput] = useState<{ folder: string; stem: string } | null>(
    null
  );

  // Active single-clip export state
  const [previewCacheVersion, setPreviewCacheVersion] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(
    null
  );
  const [lastExportResult, setLastExportResult] = useState<ExportResult | null>(
    null
  );
  const [lastExportError, setLastExportError] = useState<CutdownError | null>(
    null
  );
  // The log drawer can show a queue item instead, so keep the log of this export.
  const exportLogRef = useRef<LogContext | null>(null);
  const activeJobIdRef = useRef<string | null>(null);

  // Batch queue state
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [queueItems, setQueueItems] = useState<QueueItemView[]>([]);
  const timedQueueItems = useQueueTimecodes(queueItems, media, queueExpanded);
  const [queueRunning, setQueueRunning] = useState(false);
  const [editingQueueItemId, setEditingQueueItemId] = useState<number | null>(
    null
  );

  // Modals, drawers & drag-and-drop
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 0 opens Settings at the top. Any other value scrolls to the Updates section.
  const [updatesFocusRequest, setUpdatesFocusRequest] = useState(0);
  // The same for the FFmpeg section, which then also shows the path fields.
  const [ffmpegFocusRequest, setFfmpegFocusRequest] = useState(0);
  const updater = useUpdaterState();
  const ffmpegInstall = useFfmpegInstallState();
  // After Stop queue, the last item still takes a moment to end.
  const queueBusy =
    queueRunning || queueItems.some(({ item }) => item.status === "running");
  const exportRunning = exporting || queueBusy;
  const updateBlocked = exportRunning
    ? EXPORT_RUNNING
    : ffmpegInstall.status === "installing"
      ? FFMPEG_INSTALLING
      : // Only the status says whether this is a portable copy, which must not run the installer.
        ffmpegStatus
        ? null
        : STARTING;
  const ffmpegBlocked = exportRunning
    ? EXPORT_RUNNING
    : updater.status === "downloading" ||
        updater.status === "installing" ||
        updater.status === "restarting"
      ? APP_UPDATING
      : null;
  const exportRunningRef = useRef(false);
  exportRunningRef.current = exportRunning;
  const updateBlockedRef = useRef<string | null>(null);
  updateBlockedRef.current = updateBlocked;
  const hasUnsavedWorkRef = useRef(false);
  hasUnsavedWorkRef.current =
    Boolean(media) ||
    queueItems.some(
      (q) => q.item.status === "pending" || q.item.status === "running"
    );
  const [splitModalOpen, setSplitModalOpen] = useState(false);
  const [pendingSplitTime, setPendingSplitTime] = useState(0);
  const [logOpen, setLogOpen] = useState(false);
  const [logContext, setLogContext] = useState<LogContext | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<
    "none" | "monitor" | "queue"
  >("none");

  const queuePanelRef = useRef<HTMLElement | null>(null);
  const previewSessionRef = useRef<string | null>(null);
  // The file whose preview is shown or being prepared. Null after an error.
  const previewPathRef = useRef<string | null>(null);
  const previewSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const proxyFallbackAttemptedRef = useRef(false);
  const capsUpdatedByEventRef = useRef(false);
  const menuActionHandlerRef = useRef<(action: MenuAction) => void>(() => {});

  const clipDuration = getClipDuration(media, preview);
  const trimIn = settings.trimIn;
  const trimOut = settings.trimOut ?? clipDuration;

  const frameDuration = useMemo(() => {
    const fps = media ? rationalToNumber(media.video.rFrameRate) : 60;
    return fps > 0 ? 1 / fps : 1 / 60;
  }, [media]);

  const splitInfo = useMemo(() => {
    const fps = frameDuration > 0 ? 1 / frameDuration : 60;
    return computeSplitPoint(currentTime, trimIn, trimOut, fps);
  }, [currentTime, trimIn, trimOut, frameDuration]);

  const seekTo = useCallback(
    (time: number) => {
      const clamped = Math.max(
        0,
        Math.min(clipDuration > 0 ? clipDuration : time, time)
      );
      setCurrentTime(clamped);
      setSeekVersion((v) => v + 1);
    },
    [clipDuration]
  );

  const handleExportCompleted = useEffectEvent(() => {
    void playExportSound(appSettings.playExportSound);
  });

  // Subscribe to backend events BEFORE calling getAppBootstrap so ffmpeg-ready and
  // capabilities-ready can never be missed or overwritten by an older bootstrap
  // snapshot (M16, L10).
  useEffect(() => {
    let disposed = false;
    let foundFfmpeg: FfmpegStatus | null = null;
    const unlisteners: Array<() => void> = [];

    const register = async (promise: Promise<() => void>) => {
      const unlisten = await promise;
      if (disposed) {
        unlisten();
      } else {
        unlisteners.push(unlisten);
      }
    };

    void (async () => {
      await Promise.all([
        register(
          onFfmpegReady((status) => {
            foundFfmpeg = status;
            setFfmpegStatus(status);
            if (!status.available) setCapabilitiesProbing(false);
          })
        ),
        register(
          onCapabilitiesReady((caps) => {
            capsUpdatedByEventRef.current = true;
            setCapabilities(caps);
            setCapabilitiesProbing(false);
          })
        ),
      ]);
      if (disposed) return;

      await Promise.all([
        register(onExportCompleted(handleExportCompleted)),
        register(
          onPreviewReady((ev) => {
            if (
              previewSessionRef.current &&
              ev.sessionId !== previewSessionRef.current
            ) {
              return;
            }
            if (ev.error) {
              previewPathRef.current = null;
              setPreviewError(ev.error);
            }
            setPreview((prev) => {
              if (!prev || prev.sessionId !== ev.sessionId) return prev;
              return {
                ...prev,
                ready: ev.ready,
                videoUrl: ev.videoUrl || prev.videoUrl,
                previewWidth: ev.previewWidth || prev.previewWidth,
                previewHeight: ev.previewHeight || prev.previewHeight,
                statusMessage: ev.ready ? null : prev.statusMessage,
              };
            });
          })
        ),
        register(
          onExportProgress((ev) => {
            if (ev.queueItemId !== null) {
              setQueueItems((prev) =>
                prev.map((v) =>
                  v.item.id === ev.queueItemId
                    ? { ...v, progress: ev.progress }
                    : v
                )
              );
              return;
            }
            if (!activeJobIdRef.current || ev.jobId === activeJobIdRef.current) {
              setExportProgress(ev.progress);
            }
          })
        ),
        register(
          onQueueUpdated((ev) => {
            setQueueItems(ev.items);
            setQueueRunning(ev.running);
          })
        ),
        register(
          onMenuAction((action) => {
            menuActionHandlerRef.current(action);
          })
        ),
      ]);
      if (disposed) return;

      try {
        const boot = await getAppBootstrap();
        if (disposed) return;
        const status = boot.ffmpegStatus ?? foundFfmpeg;
        setFfmpegStatus(status);
        if (!capsUpdatedByEventRef.current) {
          setCapabilities(boot.capabilities);
          setCapabilitiesProbing(
            boot.capabilitiesProbing && status?.available !== false
          );
        } else if (boot.capabilities) {
          setCapabilities((prev) => prev ?? boot.capabilities);
        }
        setAppSettings(boot.settings);
        setBuiltInPresets(boot.builtInPresets);
        setCustomPresets(boot.customPresets);
        setConfigWarning(boot.configWarning ?? null);
        if (boot.builtInPresets.length > 0) {
          setActivePreset({ name: boot.builtInPresets[0].name, builtIn: true });
          setSettings(boot.builtInPresets[0].settings);
          baseResolutionRef.current = boot.builtInPresets[0].settings.resolution;
        }
        if (boot.settings.checkUpdatesOnLaunch) {
          void checkForUpdates({ silent: true });
        }
      } catch (err) {
        if (disposed) return;
        const norm = normalizeCutdownError(err);
        setFfmpegStatus(unavailableFfmpeg(norm.summary));
      }

      try {
        const q = await queueList();
        if (disposed) return;
        setQueueItems(q.items);
        setQueueRunning(q.running);
      } catch {
        // ignore if unavailable in browser preview
      }
    })();

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, []);

  // An error from before the queue ran is old news once it finishes.
  const queueWasBusyRef = useRef(false);
  useEffect(() => {
    if (queueWasBusyRef.current && !queueBusy) setLastExportError(null);
    queueWasBusyRef.current = queueBusy;
  }, [queueBusy]);

  // Clear editingQueueItemId if the item is removed or cleared from the queue (M5)
  useEffect(() => {
    if (
      editingQueueItemId !== null &&
      !queueItems.some((v) => v.item.id === editingQueueItemId)
    ) {
      setEditingQueueItemId(null);
    }
  }, [queueItems, editingQueueItemId]);

  const savedEdits = useRef(settings);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingChange, setPendingChange] = useState<(() => void) | null>(null);
  const [savingClip, setSavingClip] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const modalOpen = settingsOpen || splitModalOpen || shortcutsOpen || !!pendingChange || logOpen;
  const hasClip = !!media && !exporting;
  const idle = !updateBlocked && !ffmpegBlocked && !!ffmpegStatus?.available;
  const formatError = codecUnavailableReason(settings, capabilities, media);
  const canExport = hasClip && idle && !formatError &&
    !!buildOutputFileName(outputFileStem, settings.container) &&
    !isOverSizeLimit(settings, estimate);
  const canStartQueue = idle && queueItems.some(({ item }) => item.status === "pending");

  useEffect(() => {
    void setMenuState(hasClip, canExport, canStartQueue).catch((err) =>
      setAppError(normalizeCutdownError(err).summary)
    );
  }, [hasClip, canExport, canStartQueue]);

  const openItem = queueItems.find(({ item }) => item.id === editingQueueItemId)?.item ?? null;
  const itemUnsaved =
    !!media &&
    !!openItem &&
    (hasUnsavedItemEdits(settings, openItem.settings, media, capabilities, clipDuration) ||
      (openedOutput !== null &&
        (outputFolder !== openedOutput.folder ||
          stripKnownVideoExtension(outputFileStem).trim() !== openedOutput.stem.trim())));
  const canUpdateItem = openItem !== null && openItem.status !== "running";
  const hasUnsavedEdits = openItem
    ? itemUnsaved
    : !!media && hasUnsavedClipEdits(settings, savedEdits.current, clipDuration);

  useEffect(() => {
    void setUnsavedEdits(hasUnsavedEdits).catch((err) =>
      setAppError(normalizeCutdownError(err).summary)
    );
  }, [hasUnsavedEdits]);

  const editorRef = useRef<{
    unsaved: boolean;
    itemId: number | null;
    settings: ExportSettings;
    outputFolder: string;
    outputFileStem: string;
  }>(null!);
  editorRef.current = {
    unsaved: hasUnsavedEdits,
    itemId: editingQueueItemId,
    settings,
    outputFolder,
    outputFileStem,
  };
  // What the editor held when the user last agreed to replace it. A clip can take a
  // while to load, and edits made in the meantime are not part of that.
  const replaceableEditsRef = useRef<object | null>(null);
  const keepChangesCountRef = useRef(0);

  const requestChange = useCallback((proceed: () => void) => {
    if (modalOpen || isUpdateHandoff()) return;
    const { unsaved: _, itemId: __, ...edits } = editorRef.current;
    replaceableEditsRef.current = edits;
    if (hasUnsavedEdits) {
      // This request replaces a clip that is still loading, also when it is cancelled.
      keepChangesCountRef.current += 1;
      setSaveError(null);
      setPendingChange(() => proceed);
    } else {
      proceed();
    }
  }, [modalOpen, hasUnsavedEdits]);

  const dropPreview = useCallback(() => {
    const prevSessionId = previewSessionRef.current;
    const prevPath = previewPathRef.current;
    const seq = ++previewSeqRef.current;
    previewSessionRef.current = null;
    previewPathRef.current = null;
    proxyFallbackAttemptedRef.current = false;
    setPreview(null);
    setPreviewError(null);
    if (prevSessionId !== null || prevPath !== null) {
      void releasePreview(prevSessionId, seq).catch(() => {});
    }
  }, []);

  const loadPreview = useCallback(async (path: string, forceProxy = false) => {
    const seq = ++previewSeqRef.current;
    previewPathRef.current = path;
    try {
      const session = await preparePreview(path, forceProxy, seq);
      if (seq !== previewSeqRef.current) return;
      previewSessionRef.current = session.sessionId;
      setPreview(session);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      previewPathRef.current = null;
      setPreviewError(normalizeCutdownError(err).summary);
    }
  }, []);

  // Load a clip into the workbench, or a queue item to edit
  const loadClip = useCallback(
    async (path: string, item: QueueItem | null = null) => {
      if (isUpdateHandoff()) return;
      const seq = ++loadSeqRef.current;
      const keepChangesCount = keepChangesCountRef.current;
      const replaced = () =>
        seq !== loadSeqRef.current || keepChangesCount !== keepChangesCountRef.current;

      setClipLoadError(null);
      setPlaying(false);
      setShuttleRate(0);

      let probed: MediaInfo;
      try {
        probed = await probeClip(path);
      } catch (err) {
        if (!replaced()) setClipLoadError(normalizeCutdownError(err).summary);
        return;
      }
      if (replaced()) return;

      // Until here the open clip stays as it is, in case the new one fails. It could
      // also be edited, so finish a value that is still being typed and ask again.
      const typing = document.activeElement;
      if (hasTextUndo(typing) && !typing.closest("dialog")) flushSync(() => typing.blur());
      const { unsaved, itemId, ...edits } = editorRef.current;
      if (unsaved && !sameJson(edits, replaceableEditsRef.current)) {
        // Loading the same item again would only drop the edits that it is open for.
        if (item && item.id === itemId) return;
        setSaveError(null);
        setPendingChange(() => () => void showClip());
        return;
      }
      await showClip();

      async function showClip() {
        // Another queue item of the same, unchanged file keeps the preview and playhead.
        const keepPreview =
          item !== null &&
          previewPathRef.current === path &&
          sameJson(mediaRef.current, probed);

        cancelCropSession();
        if (!keepPreview) {
          dropPreview();
          setTimelineZoom(1);
          setSoloAudioTrackIndex(null);
        }
        setSplitModalOpen(false);
        setLastExportResult(null);
        setLastExportError(null);
        setEstimate(null);
        setEstimateError(null);
        setEditDragging(false);
        setCropAspect("free");
        setCustomCropAspectRatio(null);
        setMedia(probed);
        setEditingQueueItemId(item?.id ?? null);
        setOpenedOutput(null);

        let nextSettings: ExportSettings;
        if (item) {
          nextSettings = matchSourceFormat(
            normalizeSavedFormat(item.settings),
            probed,
            capabilitiesRef.current
          ).settings;
          const match = findMatchingPreset(
            nextSettings,
            presetsRef.current.builtIn,
            presetsRef.current.custom,
            probed,
            capabilitiesRef.current
          );
          setActivePreset(match && { name: match.preset.name, builtIn: match.builtIn });
          baseResolutionRef.current = match
            ? match.preset.settings.resolution
            : deriveBaseResolutionFromCropped(
                item.settings.resolution,
                item.settings.crop,
                probed
              );
        } else {
          const next = newClipSettings(
            settingsRef.current,
            baseResolutionRef.current,
            activePresetRef.current,
            mediaRef.current,
            probed,
            capabilitiesRef.current
          );
          setActivePreset(next.activePreset);
          baseResolutionRef.current = next.baseResolution;
          nextSettings = next.settings;
        }

        savedEdits.current = nextSettings;
        setSettings(nextSettings);
        if (!keepPreview) {
          setCurrentTime(nextSettings.trimIn);
          setSeekVersion((v) => v + 1);
        }

        const showOutput = (folder: string, stem: string) => {
          setOutputFolder(folder);
          setOutputFileStem(stem);
          setOpenedOutput({ folder, stem });
        };

        // Suggest output path (store stem only; extension is locked to container)
        if (item?.destination) {
          showOutput(
            folderFromPath(item.destination),
            stripKnownVideoExtension(fileNameFromPath(item.destination))
          );
        } else {
          const preferredFolder =
            item?.folder ||
            (appSettings.rememberLastOutputFolder && appSettings.lastOutputFolder) ||
            null;
          try {
            const suggested = await suggestOutputPath(
              path,
              preferredFolder,
              nextSettings.container
            );
            if (seq !== loadSeqRef.current) return;
            showOutput(
              folderFromPath(suggested),
              stripKnownVideoExtension(fileNameFromPath(suggested))
            );
          } catch {
            if (seq !== loadSeqRef.current) return;
            const base = stripKnownVideoExtension(fileNameFromPath(path));
            showOutput(preferredFolder || folderFromPath(path), `${base}_cutdown`);
          }
        }

        if (!keepPreview) await loadPreview(path);
      }
    },
    [appSettings, cancelCropSession, dropPreview, loadPreview]
  );

  // Automatic proxy fallback when WebView fails to decode a non-proxy stream
  const handleRequestProxyFallback = useCallback(async () => {
    if (!media || proxyFallbackAttemptedRef.current) return;
    proxyFallbackAttemptedRef.current = true;
    setPreviewError(null);
    await loadPreview(media.path, true);
  }, [media, loadPreview]);

  // Retry preview generation when initial preparePreview failed (M18)
  const handleRetryPreview = useCallback(async () => {
    if (!media) return;
    dropPreview();
    await loadPreview(media.path);
  }, [media, dropPreview, loadPreview]);

  // Close current clip & reset workbench to clean dropzone state
  const closeClip = useCallback(() => {
    if (exporting) return;
    loadSeqRef.current += 1;

    cancelCropSession();
    setEditDragging(false);
    setMedia(null);
    dropPreview();
    setClipLoadError(null);
    setEstimate(null);
    setEstimateError(null);
    setEstimating(false);
    setPlaying(false);
    setShuttleRate(0);
    setCurrentTime(0);
    setTimelineZoom(1);
    setCropAspect("free");
    setCustomCropAspectRatio(null);
    setSoloAudioTrackIndex(null);
    setEditingQueueItemId(null);
    setLastExportResult(null);
    setLastExportError(null);
    setOutputFileStem("");
    setOutputFolder("");
    setSplitModalOpen(false);
    const closed = mediaRef.current;
    setSettings((prev) => createBatchTemplate(prev, closed, baseResolutionRef.current));
  }, [exporting, cancelCropSession, dropPreview]);

  const handleCloseClip = useCallback(() => {
    if (hasClip) requestChange(closeClip);
  }, [hasClip, requestChange, closeClip]);

  // Invalidate advice before the next paint, including during the debounce.
  useLayoutEffect(() => {
    setEstimateError(null);
    if (!media || !ffmpegStatus?.available) {
      setEstimate(null);
      setEstimating(false);
      return;
    }

    let cancelled = false;
    setEstimating(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await estimateExport(media, settings);
        if (cancelled) return;
        setEstimate(result);
        if (autoSettings === settings) {
          setLastAuto({ media, capabilities, key: autoKey, estimate: result });
        }
      } catch (err) {
        if (cancelled) return;
        setEstimate(null);
        setEstimateError(normalizeCutdownError(err).summary);
        if (autoSettings === settings) setLastAuto(null);
      } finally {
        if (!cancelled) setEstimating(false);
      }
    }, 80);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [media, settings, ffmpegStatus?.available, capabilities]);

  // A custom bitrate needs the automatic one too, for the middle of its slider.
  // Changing only the bitrate doesn't affect it.
  const needsAutoEstimate =
    autoSettings !== settings && settings.codec !== "proRes" && !autoEstimate;
  useEffect(() => {
    if (!needsAutoEstimate || !media || !ffmpegStatus?.available) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const result = await estimateExport(media, autoSettings).catch(() => null);
      if (cancelled) return;
      setLastAuto(
        result && { media, capabilities, key: autoKey, estimate: result }
      );
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [needsAutoEstimate, media, autoKey, ffmpegStatus?.available, capabilities]);

  // Reverse shuttle timer (when shuttleRate < 0)
  useEffect(() => {
    if (!playing || shuttleRate >= 0 || !media || !preview?.ready) return;
    let lastTs = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      const dt = (now - lastTs) / 1000;
      lastTs = now;
      setCurrentTime((prev) => {
        const next = prev + dt * shuttleRate;
        if (next <= 0) {
          setPlaying(false);
          setShuttleRate(0);
          return 0;
        }
        return next;
      });
      setSeekVersion((v) => v + 1);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, shuttleRate, media, preview?.ready]);

  // Native OS drag-and-drop routing
  const queueExpandedRef = useRef(queueExpanded);
  queueExpandedRef.current = queueExpanded;
  const requestLoad = (...args: Parameters<typeof loadClip>) =>
    requestChange(() => void loadClip(...args));
  // With remembered folders on, added files go where the editor says. Later exports can
  // change the remembered folder, but not the folder of items that are already queued.
  const batchFolder = () => {
    if (!appSettings.rememberLastOutputFolder || !appSettings.lastOutputFolder) return null;
    return (media && outputFolder) || appSettings.lastOutputFolder;
  };
  const dropRef = useRef<(paths: string[], overQueue: boolean) => void>(() => {});
  dropRef.current = (paths, overQueue) => {
    if (isUpdateHandoff()) return;
    const addFiles = () => {
      const template = createBatchTemplate(settings, media, baseResolutionRef.current);
      void queueBulkAdd(paths, template, batchFolder())
        .then((res) => {
          if (res) {
            setQueueItems(res.items);
            setQueueRunning(res.running);
          }
        })
        .catch((err) => setAppError(normalizeCutdownError(err).summary));
    };
    if (overQueue) {
      addFiles();
      return;
    }
    requestChange(() => {
      if (paths.length > 1) {
        setQueueExpanded(true);
        addFiles();
      }
      void loadClip(paths[0]);
    });
  };

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const isWindows =
      typeof navigator !== "undefined" &&
      navigator.userAgent.includes("Windows");

    const isPointInQueue = (pos?: { x: number; y: number }): boolean => {
      if (!queueExpandedRef.current || !pos || !queuePanelRef.current) {
        return false;
      }
      const rect = queuePanelRef.current.getBoundingClientRect();
      const dpr = isWindows ? window.devicePixelRatio || 1 : 1;
      const x = pos.x / dpr;
      const y = pos.y / dpr;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };

    void (async () => {
      const fn = await onNativeFileDrop((ev) => {
        if (ev.type === "enter" || ev.type === "over") {
          setDragOverTarget(isPointInQueue(ev.position) ? "queue" : "monitor");
          return;
        }
        if (ev.type === "leave") {
          setDragOverTarget("none");
          return;
        }
        if (ev.type === "drop") {
          const overQueue = isPointInQueue(ev.position);
          setDragOverTarget("none");
          const paths = ev.paths ?? [];
          if (paths.length === 0) return;

          dropRef.current(paths, overQueue);
        }
      });
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Handlers
  const handleOpenClip = useCallback(() => {
    requestChange(async () => {
      const picked = await pickVideoFile();
      if (picked) await loadClip(picked);
    });
  }, [requestChange, loadClip]);

  const handleSettingsChange = useCallback((edited: ExportSettings) => {
    if (isUpdateHandoff()) return;
    const previous = settingsRef.current;
    // Turning off hardware acceleration, for example, can rule out the clip's codec.
    const next = matchSourceFormat(
      edited, mediaRef.current, capabilitiesRef.current
    ).settings;
    if (next.resolution !== previous.resolution) {
      baseResolutionRef.current = deriveBaseResolutionFromCropped(
        next.resolution, next.crop, mediaRef.current
      );
    }
    if (!customSize(next.resolution)) {
      setCustomCropAspectRatio(null);
    }
    setSettings(next);
    setActivePreset(null);
  }, []);

  const handleCustomResolutionCommit = useCallback(
    (width: number, height: number, checkCropMismatch: boolean) => {
      const evenW = Math.max(16, snapEvenFloor(width));
      const evenH = Math.max(16, snapEvenFloor(height));
      setActivePreset(null);

      const updateBaseForResolution = () => {
        baseResolutionRef.current = deriveBaseResolutionFromCropped(
          { custom: { width: evenW, height: evenH } },
          settings.crop,
          media,
          preview
        );
      };

      if (!checkCropMismatch || !media) {
        updateBaseForResolution();
        setCustomCropAspectRatio(null);
        setSettings((prev) => ({
          ...prev,
          resolution: { custom: { width: evenW, height: evenH } },
        }));
        return;
      }

      const cropBounds = getCropBounds(media, preview);
      const { parX, parY } = getDisplayToCropScale(media, preview);
      const curDisplay = cropToDisplayDimensions(settings.crop, media, preview);

      if (
        isAspectRatioMismatch(
          evenW,
          evenH,
          curDisplay.width,
          curDisplay.height,
          0.02
        )
      ) {
        const matchedCrop = computeAspectMatchedCrop(
          evenW,
          evenH,
          cropBounds.width,
          cropBounds.height,
          parX,
          parY
        );
        const isFullFrame =
          matchedCrop.x === 0 &&
          matchedCrop.y === 0 &&
          matchedCrop.width >= (cropBounds.width & ~1) &&
          matchedCrop.height >= (cropBounds.height & ~1);

        if (isFullFrame) {
          baseResolutionRef.current = {
            custom: { width: evenW, height: evenH },
          };
          setCustomCropAspectRatio(null);
          setSettings((prev) => ({
            ...prev,
            crop: null,
            resolution: { custom: { width: evenW, height: evenH } },
          }));
        } else {
          // Keep baseResolutionRef unchanged so Reset/1:1/later clips never inherit
          // a mismatched aspect-locked target box.
          // Cancel goes back to the size and crop from before the typed value.
          openCropSession();
          setCropAspect("free");
          setCustomCropAspectRatio(evenW / evenH);
          setSettings((prev) => ({
            ...prev,
            crop: matchedCrop,
            resolution: { custom: { width: evenW, height: evenH } },
          }));
        }
        return;
      }

      updateBaseForResolution();
      setSettings((prev) => ({
        ...prev,
        resolution: { custom: { width: evenW, height: evenH } },
      }));
    },
    [media, preview, settings.crop, openCropSession]
  );

  const handleTrimChange = useCallback(
    (nextIn: number, nextOut: number | null) => {
      const normalizedOut =
        nextOut === null || (clipDuration > 0 && nextOut >= clipDuration - 1e-4)
          ? null
          : nextOut;
      setSettings((prev) => ({
        ...prev,
        trimIn: nextIn,
        trimOut: normalizedOut,
      }));
    },
    [clipDuration]
  );

  const handleSetIn = useCallback(() => {
    if (!media) return;
    const fps = frameDuration > 0 ? 1 / frameDuration : 60;
    const minGap = Math.max(frameDuration, 0.04);
    const curOut = settings.trimOut ?? clipDuration;
    const snapped = snapToFrameStart(currentTime, fps);
    const maxIn = snapToFrameStart(Math.max(0, curOut - minGap), fps);
    const clampedIn = Math.max(0, Math.min(maxIn, snapped));
    handleTrimChange(clampedIn, settings.trimOut);
  }, [
    media,
    frameDuration,
    settings.trimOut,
    clipDuration,
    currentTime,
    handleTrimChange,
  ]);

  const handleSetOut = useCallback(() => {
    if (!media) return;
    const fps = frameDuration > 0 ? 1 / frameDuration : 60;
    const minGap = Math.max(frameDuration, 0.04);
    const snapped = snapToFrameStart(currentTime, fps);
    const minOut = Math.min(
      clipDuration,
      Math.ceil((settings.trimIn + minGap) * fps - 1e-4) / fps
    );
    const clampedOut = Math.min(clipDuration, Math.max(minOut, snapped));
    handleTrimChange(
      settings.trimIn,
      clampedOut >= clipDuration - 1e-4 ? null : clampedOut
    );
    // Set Out rounds down. Stay on that boundary even late in the frame.
    if (currentTime > clampedOut) seekTo(clampedOut);
  }, [
    media,
    frameDuration,
    clipDuration,
    settings.trimIn,
    currentTime,
    handleTrimChange,
    seekTo,
  ]);

  const stopPlayback = useCallback(() => {
    setPlaying(false);
    setShuttleRate(0);
  }, []);

  const playForward = useCallback((rate: number) => {
    if (!media || !preview?.ready) return;
    // Increasing shuttle speed during playback should leave the playhead alone.
    if (!playing || shuttleRate < 0) {
      const start = resolvePlaybackStart({
        currentTime, trimIn, trimOut, duration: clipDuration, frameDuration, trackWidthPx,
      });
      if (start !== currentTime) seekTo(start);
    }
    setShuttleRate(rate);
    setPlaying(true);
  }, [
    media, preview?.ready, playing, shuttleRate, currentTime, trimIn, trimOut,
    clipDuration, frameDuration, trackWidthPx, seekTo,
  ]);

  const handleTogglePlay = useCallback(() => {
    if (playing) stopPlayback();
    else playForward(0);
  }, [playing, stopPlayback, playForward]);

  const handleStepFrame = useCallback(
    (deltaFrames: number) => {
      if (!media) return;
      stopPlayback();
      const fps = frameDuration > 0 ? 1 / frameDuration : 60;
      const currentFrame = Math.floor(currentTime * fps + 1e-4);
      const maxFrame = lastFrameIndex(clipDuration, fps);
      const nextFrame = Math.max(0, Math.min(maxFrame, currentFrame + deltaFrames));
      seekTo(nextFrame / fps);
    },
    [media, currentTime, clipDuration, frameDuration, seekTo, stopPlayback]
  );

  const handleJumpSeconds = useCallback(
    (deltaSec: number) => {
      if (!media) return;
      seekTo(currentTime + deltaSec);
    },
    [media, currentTime, seekTo]
  );

  const handleStartExport = useCallback(async () => {
    const fullFileName = buildOutputFileName(outputFileStem, settings.container);
    // The button and the menu item are disabled and say why. This is for the shortcut.
    if (!media || exportRunningRef.current || !fullFileName || formatError) return;
    const blocker = getExportBlocker();
    if (blocker) {
      setAppError(blocker);
      return;
    }
    if (isOverSizeLimit(settings, estimate)) return;
    applyCropSession();

    const destination = joinPath(
      outputFolder || folderFromPath(media.path),
      fullFileName
    );
    const jobId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `job-${Date.now()}`;

    activeJobIdRef.current = jobId;
    setExporting(true);
    setExportProgress({
      percent: 0,
      elapsedSeconds: 0,
      etaSeconds: null,
      speed: null,
      pass: 1,
      passes: 1,
      attempt: 1,
    });
    setLastExportResult(null);
    setLastExportError(null);

    try {
      const result = await startExport(media, settings, destination, jobId);
      if (mediaRef.current === media) savedEdits.current = settings;
      setLastExportResult(result);
      exportLogRef.current = {
        title: fileNameFromPath(media.path),
        result,
        error: null,
      };
      setLogContext(exportLogRef.current);

      // The backend already saved the folder. Preserve settings changed during export.
      const usedFolder = folderFromPath(result.outputPath);
      setAppSettings((current) =>
        current.rememberLastOutputFolder && usedFolder && usedFolder !== current.lastOutputFolder
          ? { ...current, lastOutputFolder: usedFolder }
          : current
      );
    } catch (err) {
      const norm = normalizeCutdownError(err);
      if (norm.kind !== "cancelled") {
        setLastExportError(norm);
        exportLogRef.current = {
          title: fileNameFromPath(media.path),
          result: null,
          error: norm,
        };
        setLogContext(exportLogRef.current);
      }
    } finally {
      setExporting(false);
      setExportProgress(null);
      activeJobIdRef.current = null;
    }
  }, [
    media,
    formatError,
    outputFileStem,
    outputFolder,
    settings,
    estimate,
    applyCropSession,
  ]);

  const handleStartExportRef = useRef(handleStartExport);
  handleStartExportRef.current = handleStartExport;

  const handleCancelExport = useCallback(async () => {
    await cancelExport(activeJobIdRef.current ?? undefined);
  }, []);

  const executeSplit = useCallback(
    async (splitTime: number, dontAskAgain: boolean) => {
      if (!media || splitInFlightRef.current) return;
      splitInFlightRef.current = true;
      applyCropSession();
      const folder = outputFolder || folderFromPath(media.path);
      const baseStem =
        stripKnownVideoExtension(outputFileStem).trim() ||
        stripKnownVideoExtension(fileNameFromPath(media.path));
      const ext = settings.container;
      const dest1 = joinPath(folder, `${baseStem}_part1.${ext}`);
      const dest2 = joinPath(folder, `${baseStem}_part2.${ext}`);

      const settingsPart1: ExportSettings = {
        ...settings,
        trimIn,
        trimOut: splitTime,
      };
      const settingsPart2: ExportSettings = {
        ...settings,
        trimIn: splitTime,
        trimOut: settings.trimOut,
      };

      setSplitModalOpen(false);
      try {
        await queueAdd(media.path, settingsPart1, dest1);
        const res = await queueAdd(media.path, settingsPart2, dest2);
        if (mediaRef.current === media) savedEdits.current = settings;
        if (res) {
          setQueueItems(res.items);
          setQueueRunning(res.running);
        }
        setQueueExpanded(true);

        if (dontAskAgain && !appSettings.skipSplitConfirmation) {
          const nextApp: AppSettings = {
            ...appSettings,
            skipSplitConfirmation: true,
          };
          setAppSettings(nextApp);
          void updateAppSettings(nextApp);
        }
      } catch (err) {
        setAppError(normalizeCutdownError(err).summary);
      } finally {
        splitInFlightRef.current = false;
      }
    },
    [
      media,
      outputFolder,
      outputFileStem,
      settings,
      trimIn,
      appSettings,
      applyCropSession,
    ]
  );

  const handleRequestSplit = useCallback(() => {
    if (!media || !splitInfo.valid) return;
    if (appSettings.skipSplitConfirmation) {
      void executeSplit(splitInfo.splitTime, false);
      return;
    }
    setPendingSplitTime(splitInfo.splitTime);
    setSplitModalOpen(true);
  }, [media, splitInfo, appSettings.skipSplitConfirmation, executeSplit]);

  const clickedControlRef = useRef<Element | null>(null);
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      clickedControlRef.current = pressableControl(e.target);
    };
    const onTab = (e: KeyboardEvent) => {
      if (e.key === "Tab") clickedControlRef.current = null;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onTab, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onTab, true);
    };
  }, []);

  // Global NLE keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;

      if (opensShortcuts(e, isEditableElement(e.target), modalOpen)) {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (shortcutsOpen || pendingChange) return;

      if (e.key === "Escape") {
        if (splitModalOpen) {
          setSplitModalOpen(false);
          return;
        }
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (logOpen) {
          setLogOpen(false);
          return;
        }
      }

      // On macOS inside Tauri, Cocoa NSMenu owns Cmd+O/Shift+O/N/B/L/E/, natively.
      // On Windows/Linux, WebView2/WebKitGTK may keep focus instead of forwarding
      // accelerators, so allow JS shortcuts deduplicated against menu-action events.
      const isMac =
        typeof navigator !== "undefined" &&
        /mac/i.test(navigator.platform || navigator.userAgent);
      const key = e.key.toLowerCase();
      const ctrlY = !isMac && e.ctrlKey && !e.shiftKey && key === "y";
      if (logOpen && !(mod && key === "l")) return;
      if (mod && !e.altKey && (key === "z" || ctrlY)) {
        if (hasTextUndo(e.target) || settingsOpen || splitModalOpen) return;
        // Cocoa dispatches these through the Edit menu, including key repeats.
        if (isMac && isTauriEnvironment()) return;
        e.preventDefault();
        restoreEdit(key === "y" || e.shiftKey ? "redo" : "undo");
        return;
      }
      const claimShortcut = (action: MenuAction): boolean => {
        const now = Date.now();
        const prev = lastShortcutDispatchRef.current;
        if (prev && prev.action === action && now - prev.at < 250) {
          return false;
        }
        lastShortcutDispatchRef.current = { action, at: now };
        return true;
      };

      if (!(isTauriEnvironment() && isMac)) {
        if (mod && !e.shiftKey && e.key.toLowerCase() === "o") {
          e.preventDefault();
          if (settingsOpen || splitModalOpen || !claimShortcut("open-clip")) return;
          void handleOpenClip();
          return;
        }

        if (mod && e.shiftKey && e.key.toLowerCase() === "o") {
          e.preventDefault();
          if (settingsOpen || splitModalOpen || !claimShortcut("add-to-queue")) return;
          const active = document.activeElement;
          if (active instanceof HTMLElement) active.blur();
          window.setTimeout(() => {
            if (mediaRef.current) {
              void handleAddCurrentToQueueRef.current();
            } else {
              void handleAddMultipleFilesToQueueRef.current();
            }
          }, 0);
          return;
        }

        if (mod && !e.shiftKey && e.key.toLowerCase() === "n") {
          e.preventDefault();
          if (settingsOpen || splitModalOpen || !claimShortcut("close-clip")) return;
          handleCloseClip();
          return;
        }

        if (mod && !e.shiftKey && e.key.toLowerCase() === "b") {
          e.preventDefault();
          if (settingsOpen || splitModalOpen || !claimShortcut("toggle-queue")) return;
          setQueueExpanded((v) => !v);
          return;
        }

        if (mod && !e.shiftKey && e.key.toLowerCase() === "l") {
          e.preventDefault();
          if (settingsOpen || splitModalOpen || !claimShortcut("toggle-log")) return;
          setLogOpen((v) => !v);
          return;
        }

        if (mod && !e.shiftKey && e.key.toLowerCase() === "e") {
          e.preventDefault();
          if (settingsOpen || splitModalOpen || !claimShortcut("export")) return;
          const active = document.activeElement;
          if (active instanceof HTMLElement) {
            active.blur();
          }
          window.setTimeout(() => {
            void handleStartExportRef.current();
          }, 0);
          return;
        }
      }

      if (isEditableElement(e.target) || settingsOpen || splitModalOpen) {
        return;
      }

      if (!media || mod || e.altKey) return;

      switch (e.key) {
        case "Enter":
          // Enter still presses a focused button.
          if (
            !cropMode ||
            editDragging ||
            logOpen ||
            e.repeat ||
            (e.target instanceof HTMLElement && e.target.closest("button, a, summary"))
          ) {
            return;
          }
          e.preventDefault();
          applyCropSession();
          break;
        case "Escape":
          if (!cropMode || editDragging) return;
          e.preventDefault();
          cancelCropSession();
          break;
        case "m":
        case "M":
          if (e.shiftKey || e.repeat || logOpen) return;
          e.preventDefault();
          setPreviewAudio(togglePreviewMute);
          break;
        case "c":
        case "C":
          if (e.shiftKey || e.repeat || editDragging) return;
          e.preventDefault();
          toggleCropModeRef.current();
          break;
        case " ":
          if (spacePressesControl(e.target, clickedControlRef.current)) return;
          e.preventDefault();
          handleTogglePlay();
          break;
        case "i":
        case "I":
          e.preventDefault();
          handleSetIn();
          break;
        case "o":
        case "O":
          e.preventDefault();
          handleSetOut();
          break;
        case "s":
        case "S":
          e.preventDefault();
          if (e.repeat) break;
          handleRequestSplit();
          break;
        case "=":
        case "+":
          e.preventDefault();
          setTimelineZoom((z) =>
            Math.min(maxTimelineZoom(clipDuration, frameDuration), Number((z * 1.25).toFixed(2)))
          );
          break;
        case "-":
          e.preventDefault();
          setTimelineZoom((z) => {
            const next = Number((z * 0.8).toFixed(2));
            return next < 1.05 ? 1 : next;
          });
          break;
        case ",":
          e.preventDefault();
          handleStepFrame(-1);
          break;
        case ".":
          e.preventDefault();
          handleStepFrame(1);
          break;
        case "ArrowLeft":
          e.preventDefault();
          if (e.shiftKey) handleJumpSeconds(-1);
          else handleStepFrame(-1);
          break;
        case "ArrowRight":
          e.preventDefault();
          if (e.shiftKey) handleJumpSeconds(1);
          else handleStepFrame(1);
          break;
        case "k":
        case "K":
          e.preventDefault();
          stopPlayback();
          break;
        case "l":
        case "L":
          e.preventDefault();
          playForward(shuttleRate <= 0 ? 1 : Math.min(shuttleRate * 2, 4));
          break;
        case "j":
        case "J":
          e.preventDefault();
          if (preview?.ready) {
            setShuttleRate((prev) =>
              prev >= 0 ? -1 : prev === -1 ? -2 : prev === -2 ? -4 : -4
            );
            setPlaying(true);
          }
          break;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    restoreEdit,
    clipDuration,
    frameDuration,
    media,
    preview?.ready,
    settingsOpen,
    splitModalOpen,
    modalOpen,
    shortcutsOpen,
    pendingChange,
    logOpen,
    cropMode,
    editDragging,
    applyCropSession,
    cancelCropSession,
    handleOpenClip,
    handleCloseClip,
    handleTogglePlay,
    playForward,
    stopPlayback,
    shuttleRate,
    handleSetIn,
    handleSetOut,
    handleRequestSplit,
    handleStepFrame,
    handleJumpSeconds,
  ]);

  const handleSelectPreset = (preset: Preset, builtIn: boolean) => {
    baseResolutionRef.current = preset.settings.resolution;
    setCustomCropAspectRatio(null);
    setActivePreset({ name: preset.name, builtIn });
    setSettings((prev) => applyPreset(prev, preset.settings, builtIn, media, capabilities, preview));
  };

  const handleSavePreset = async (name: string) => {
    const cleanPreset: Preset = {
      name,
      settings: createBatchTemplate(settings, media, baseResolutionRef.current),
    };
    const updated = await saveCustomPreset(cleanPreset);
    setCustomPresets((prev) => updated ?? [
      ...prev.filter((p) => p.name !== name),
      cleanPreset,
    ]);
    if (settingsRef.current === settings) setActivePreset({ name, builtIn: false });
  };

  const handleDeletePreset = async (name: string) => {
    const updated = await deleteCustomPreset(name);
    setCustomPresets((prev) => updated ?? prev.filter((p) => p.name !== name));
    setActivePreset((prev) => prev?.name === name && !prev.builtIn ? null : prev);
  };

  const handleApplyFix = (fix: ViabilityFix) => {
    if (!media || settings !== settingsRef.current) return;
    if (!("fitToSize" in settings.rateControl) || !(estimate ?? autoEstimate)?.fixes.includes(fix)) return;
    const prev = settings;
    // One update for all changes, so one Undo step takes them all back.
    const next = matchSourceFormat(
      applyViabilityFix(prev, fix), media, capabilities
    ).settings;
    if (next.resolution !== prev.resolution) {
      baseResolutionRef.current = deriveBaseResolutionFromCropped(
        next.resolution,
        prev.crop,
        media,
        preview
      );
    }
    setSettings(next);
    setActivePreset(null);
  };

  const handleBrowseOutputFolder = async () => {
    const picked = await pickOutputFolder(
      outputFolder || (media ? folderFromPath(media.path) : undefined)
    );
    if (picked) {
      setOutputFolder(picked);
      if (appSettings.rememberLastOutputFolder) {
        const next = { ...appSettings, lastOutputFolder: picked };
        setAppSettings(next);
        void updateAppSettings(next);
      }
    }
  };

  const applyBootstrap = (boot: AppBootstrap) => {
    // Without a status, the first search still runs and ffmpeg-ready brings the result.
    if (boot.ffmpegStatus) setFfmpegStatus(boot.ffmpegStatus);
    // The new encoder list can arrive as an event before the command returns.
    if (
      boot.capabilities ||
      (boot.ffmpegStatus && !capsUpdatedByEventRef.current)
    ) {
      setCapabilities(boot.capabilities);
      setCapabilitiesProbing(boot.capabilitiesProbing);
    }
    setConfigWarning(boot.configWarning ?? null);
  };

  const appSettingsRef = useRef(appSettings);
  appSettingsRef.current = appSettings;
  const settingsSaveRef = useRef<Promise<unknown>>(Promise.resolve());

  const saveAppSettings = async (change: Partial<AppSettings>) => {
    const next = { ...appSettingsRef.current, ...change };
    capsUpdatedByEventRef.current = false;
    const res = await updateAppSettings(next);
    appSettingsRef.current = next;
    setAppSettings(next);
    if (res && typeof res === "object" && "ffmpegStatus" in res) {
      applyBootstrap(res);
    } else {
      try {
        applyBootstrap(await getAppBootstrap());
      } catch {
        // ignore
      }
    }
  };

  /** One save at a time, so that each one builds on the result of the one before. */
  const handleSaveAppSettings = (change: Partial<AppSettings>) => {
    const save = settingsSaveRef.current.then(() => saveAppSettings(change));
    settingsSaveRef.current = save.catch(() => {});
    return save;
  };

  const handleInstallFfmpeg = async () => {
    if (exportRunningRef.current || isAppUpdating()) return;
    capsUpdatedByEventRef.current = false;
    const boot = await installFfmpeg(ffmpegStatus);
    if (boot) applyBootstrap(boot);
  };

  const handleCheckFfmpeg = async () => {
    clearFfmpegInstallResult();
    capsUpdatedByEventRef.current = false;
    applyBootstrap(await ffmpegCheck());
  };

  /** Forgets the chosen FFmpeg files, so that Cutdown finds FFmpeg by itself again. */
  const handleUseAutomaticFfmpeg = async () => {
    clearFfmpegInstallResult();
    await handleSaveAppSettings({
      customFfmpegPath: null,
      customFfprobePath: null,
    });
  };

  const handleReprobeCapabilities = async () => {
    setCapabilitiesProbing(true);
    try {
      const res = await reprobeCapabilities();
      if (res && typeof res === "object" && "ffmpegStatus" in res) {
        setFfmpegStatus(res.ffmpegStatus);
        setCapabilities(res.capabilities);
        setCapabilitiesProbing(res.capabilitiesProbing);
      } else if (res && typeof res === "object" && "encoders" in res) {
        capsUpdatedByEventRef.current = true;
        setCapabilities(res);
        setCapabilitiesProbing(false);
      }
    } catch (err) {
      setCapabilitiesProbing(false);
      throw err;
    }
  };

  const handleClearPreviewCache = async () => {
    setPreviewCacheVersion(version => version + 1);
    return clearPreviewCache();
  };

  const failSave = (message: string) => {
    if (pendingChange) setSaveError(message);
    else setAppError(message);
    return false;
  };

  /** What to fix before the open clip can go into the queue. The same as for Export. */
  const getQueueBlocker = () => {
    if (formatError) return "Choose an available file type and codec";
    if (isOverSizeLimit(settings, estimate)) return "Adjust the export size";
    return buildOutputFileName(outputFileStem, settings.container) ? null : "Enter a file name";
  };

  const handleAddCurrentToQueue = async () => {
    if (isUpdateHandoff() || !media) return false;
    const blocker = getQueueBlocker();
    if (blocker) return failSave(`${blocker} before adding this clip to the queue.`);
    applyCropSession();
    const dest = joinPath(
      outputFolder || folderFromPath(media.path),
      buildOutputFileName(outputFileStem, settings.container)
    );
    try {
      const res = await queueAdd(media.path, settings, dest);
      if (!res) throw new Error("Could not add the clip to the queue.");
      if (mediaRef.current === media) {
        savedEdits.current = settings;
        // The edits now belong to the new item. The open one keeps its old settings.
        if (itemUnsaved) setEditingQueueItemId(null);
      }
      setQueueItems(res.items);
      setQueueRunning(res.running);
      setQueueExpanded(true);
      return true;
    } catch (err) {
      return failSave(normalizeCutdownError(err).summary);
    }
  };

  const handleUpdateQueueItem = async (): Promise<boolean> => {
    if (isUpdateHandoff()) return false;
    if (!media || editingQueueItemId === null) return false;
    const blocker = getQueueBlocker();
    if (blocker) return failSave(`${blocker} before updating the queue item.`);
    applyCropSession();
    const dest = joinPath(
      outputFolder || folderFromPath(media.path),
      buildOutputFileName(outputFileStem, settings.container)
    );
    try {
      const res = await queueUpdate(editingQueueItemId, settings, dest);
      if (!res) throw new Error("Could not update the queue item.");
      // Another item can have opened in the meantime.
      if (mediaRef.current === media) {
        savedEdits.current = settings;
        setEditingQueueItemId(null);
      }
      setQueueItems(res.items);
      setQueueRunning(res.running);
      return true;
    } catch (err) {
      return failSave(normalizeCutdownError(err).summary);
    }
  };

  const applyQueueChange = async (change: Promise<QueueStateEvent | null>) => {
    try {
      const res = await change;
      if (!res) return;
      setQueueItems(res.items);
      setQueueRunning(res.running);
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  // The copy opens in the editor, so that its settings can be changed at once.
  const handleDuplicateQueueItem = async (id: number) => {
    try {
      const res = await queueDuplicate(id);
      if (!res) return;
      setQueueItems(res.state.items);
      setQueueRunning(res.state.running);
      const copy = res.state.items.find(
        (v) => v.item.id === res.duplicatedItemId
      );
      if (copy) {
        requestLoad(copy.item.source, copy.item);
      }
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleAddMultipleFilesToQueue = async () => {
    if (isUpdateHandoff()) return;
    const files = await pickMultipleVideoFiles();
    if (files.length === 0) return;
    const template = createBatchTemplate(
      settings,
      media,
      baseResolutionRef.current
    );
    try {
      const res = await queueBulkAdd(files, template, batchFolder());
      if (res) {
        setQueueItems(res.items);
        setQueueRunning(res.running);
      }
      setQueueExpanded(true);
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleAddCurrentToQueueRef = useRef(handleAddCurrentToQueue);
  handleAddCurrentToQueueRef.current = handleAddCurrentToQueue;
  const handleAddMultipleFilesToQueueRef = useRef(handleAddMultipleFilesToQueue);
  handleAddMultipleFilesToQueueRef.current = handleAddMultipleFilesToQueue;

  const handleStartQueue = async () => {
    const blocker = getExportBlocker();
    if (blocker) {
      setAppError(blocker);
      return;
    }
    // Export what the editor shows, not the version from before the edits. A
    // finished item is not part of this run, so its edits stay unsaved.
    if (itemUnsaved && openItem?.status === "pending" && !(await handleUpdateQueueItem())) {
      return;
    }
    try {
      await queueStart();
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };
  const handleStartQueueRef = useRef(handleStartQueue);
  handleStartQueueRef.current = handleStartQueue;

  const openSettings = () => {
    setUpdatesFocusRequest(0);
    setFfmpegFocusRequest(0);
    setSettingsOpen(true);
  };

  const openUpdates = () => {
    setUpdatesFocusRequest((n) => n + 1);
    setFfmpegFocusRequest(0);
    setSettingsOpen(true);
  };

  const openFfmpegSettings = () => {
    setUpdatesFocusRequest(0);
    setFfmpegFocusRequest((n) => n + 1);
    setSettingsOpen(true);
  };

  const manualUpdate: ManualUpdateKind | null =
    ffmpegStatus?.manualUpdate ?? (ffmpegStatus?.isPortable ? "portable" : null);

  const handleInstallAndRestartUpdate = useCallback(() => {
    if (manualUpdate !== null) {
      // Portable copies and Linux packages (such as .deb) cannot replace themselves in place.
      void openDownloadPage().catch((err) =>
        setAppError(normalizeCutdownError(err).summary)
      );
      return;
    }
    if (updateBlockedRef.current) return;
    void (async () => {
      const isWindows =
        typeof navigator !== "undefined" &&
        navigator.userAgent.includes("Windows");
      await downloadAndInstallUpdate({
        autoRelaunch: true,
        beforeInstall: async () => {
          if (updateBlockedRef.current) return false;
          // On Windows, `update.install()` launches the NSIS installer and exits immediately,
          // so recheck unsaved work right after download finishes and confirm before handoff.
          if (isWindows && hasUnsavedWorkRef.current) {
            const current = getUpdaterState();
            const ver =
              current.status === "downloaded" || current.status === "available"
                ? ` v${current.version}`
                : "";
            const ok = await confirmAction(
              `Install Cutdown${ver} now? The installer will close Cutdown and clear your open clip and pending batch queue.`,
              { title: "Install update?", okLabel: "Install", cancelLabel: "Cancel" }
            );
            if (!ok || updateBlockedRef.current) return false;
          }
          return !updateBlockedRef.current;
        },
        // On macOS/Linux, if a clip is open or items are queued, park safely in "ready"
        // so the user can click Restart when they are ready instead of losing work.
        canRelaunch: () =>
          !updateBlockedRef.current && !hasUnsavedWorkRef.current,
      });
    })();
  }, [manualUpdate]);

  const handleRestartToUpdate = useCallback(() => {
    if (updateBlockedRef.current) return;
    void (async () => {
      if (hasUnsavedWorkRef.current) {
        const ok = await confirmAction(
          "Restart Cutdown to finish updating? Your open clip and pending batch queue will be cleared.",
          { title: "Restart Cutdown?", okLabel: "Restart", cancelLabel: "Cancel" }
        );
        if (!ok || updateBlockedRef.current) return;
      }
      await restartToUpdate();
    })();
  }, []);

  // Wire native desktop menu bar actions to latest React handlers
  menuActionHandlerRef.current = (action: MenuAction) => {
    if (action === "undo" || action === "redo") {
      if (hasTextUndo(document.activeElement)) {
        // Use the webview's own text undo stack, including inside modals.
        document.execCommand(action);
      } else if (!modalOpen) {
        restoreEdit(action);
      }
      return;
    }
    const now = Date.now();
    const prev = lastShortcutDispatchRef.current;
    if (prev && prev.action === action && now - prev.at < 250) {
      return;
    }
    lastShortcutDispatchRef.current = { action, at: now };

    const closingLog = logOpen && action === "toggle-log";
    if (!allowsMenuAction(action, modalOpen && !closingLog, canStartQueue)) return;

    switch (action) {
      case "start-queue-export": {
        // Finish a typed value first, so that it is exported too.
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        window.setTimeout(() => {
          void handleStartQueueRef.current();
        }, 0);
        break;
      }
      case "open-clip":
        void handleOpenClip();
        break;
      case "close-clip":
        handleCloseClip();
        break;
      case "add-to-queue": {
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        window.setTimeout(() => {
          if (mediaRef.current) {
            void handleAddCurrentToQueueRef.current();
          } else {
            void handleAddMultipleFilesToQueueRef.current();
          }
        }, 0);
        break;
      }
      case "export": {
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        window.setTimeout(() => {
          void handleStartExportRef.current();
        }, 0);
        break;
      }
      case "open-settings":
        openSettings();
        break;
      case "check-updates":
        openUpdates();
        void checkForUpdates();
        break;
      case "toggle-queue":
        setQueueExpanded((v) => !v);
        break;
      case "toggle-crop": {
        // Finish a typed value first. The crop frame can then take the focus.
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        window.setTimeout(() => {
          if (mediaRef.current) toggleCropModeRef.current();
        }, 0);
        break;
      }
      case "toggle-log":
        setLogOpen((v) => !v);
        break;
    }
  };

  const handleToggleCropMode = () => {
    if (cropMode) cancelCropSession();
    else openCropSession();
  };
  const toggleCropModeRef = useRef(handleToggleCropMode);
  toggleCropModeRef.current = handleToggleCropMode;

  const handleCropChange = (
    nextCrop: CropRect | null,
    options?: {
      clearMatchedAspect?: boolean;
      nextAspectPreset?: CropAspectPreset;
    }
  ) => {
    const { width: cropW, height: cropH } = getCropBounds(media, preview);
    const maxW = Math.max(2, snapEvenFloor(cropW));
    const maxH = Math.max(2, snapEvenFloor(cropH));

    const normalizedCrop =
      nextCrop &&
      media &&
      nextCrop.x === 0 &&
      nextCrop.y === 0 &&
      nextCrop.width >= maxW &&
      nextCrop.height >= maxH
        ? null
        : nextCrop;

    if (options?.nextAspectPreset !== undefined) {
      setCropAspect(options.nextAspectPreset);
    }

    const clearingMatched =
      options?.clearMatchedAspect || normalizedCrop === null;
    if (clearingMatched) {
      setCustomCropAspectRatio(null);
    }
    const isMatchedOutput = !clearingMatched && customCropAspectRatio !== null;

    const curSettings = settingsRef.current;
    const prevW = curSettings.crop?.width ?? maxW;
    const prevH = curSettings.crop?.height ?? maxH;
    const sizeChanged =
      normalizedCrop !== null &&
      (prevW !== normalizedCrop.width || prevH !== normalizedCrop.height);
    const willChangeResolution =
      normalizedCrop === null
        ? !sameJson(curSettings.resolution, baseResolutionRef.current)
        : !isMatchedOutput &&
          (sizeChanged || Boolean(options?.clearMatchedAspect)) &&
          (customSize(baseResolutionRef.current) !== null ||
            customSize(curSettings.resolution) !== null);

    if (willChangeResolution) {
      setActivePreset(null);
    }

    setSettings((prev) => {
      if (normalizedCrop === null) {
        return { ...prev, crop: null, resolution: baseResolutionRef.current };
      }

      if (isMatchedOutput) {
        return { ...prev, crop: normalizedCrop };
      }

      const pW = prev.crop?.width ?? maxW;
      const pH = prev.crop?.height ?? maxH;
      const nextW = normalizedCrop.width;
      const nextH = normalizedCrop.height;

      // Pure pan (same crop W×H) never alters the output resolution.
      if (pW === nextW && pH === nextH && !options?.clearMatchedAspect) {
        return { ...prev, crop: normalizedCrop };
      }

      if (!customSize(baseResolutionRef.current)) {
        return { ...prev, crop: normalizedCrop, resolution: baseResolutionRef.current };
      }

      const nextResolution = computeCroppedOutputResolution(
        normalizedCrop,
        baseResolutionRef.current,
        media,
        preview
      );
      return {
        ...prev,
        crop: normalizedCrop,
        resolution: nextResolution,
      };
    });
  };

  const matchedOutput = customSize(settings.resolution);
  const matchedOutputLabel =
    customCropAspectRatio !== null && matchedOutput
      ? `${matchedOutput.width}×${matchedOutput.height}`
      : null;

  const openExportLog = () => {
    setLogContext(exportLogRef.current);
    setLogOpen(true);
  };

  const switchToAutomaticFfmpeg = () =>
    void handleUseAutomaticFfmpeg().catch((err) =>
      setAppError(normalizeCutdownError(err).summary)
    );

  return (
    <div
      className="h-screen w-screen overflow-hidden flex flex-col bg-stage text-ink"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <TopBar
        media={media}
        ffmpegStatus={ffmpegStatus}
        ffmpegInstall={ffmpegInstall}
        ffmpegBlocked={ffmpegBlocked}
        hasLogError={lastExportError !== null}
        exporting={exporting}
        queueExpanded={queueExpanded}
        queueCount={queueItems.length}
        queueRunning={queueRunning}
        updater={updater}
        updateBlocked={updateBlocked}
        onToggleQueue={() => setQueueExpanded((v) => !v)}
        onCloseClip={handleCloseClip}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onOpenLog={openExportLog}
        onOpenSettings={openSettings}
        onOpenUpdates={openUpdates}
        onOpenFfmpegSettings={openFfmpegSettings}
        onInstallFfmpeg={() => void handleInstallFfmpeg()}
        onCancelFfmpegInstall={() => void cancelFfmpegInstall()}
        onUseAutomaticFfmpeg={switchToAutomaticFfmpeg}
        onInstallUpdate={handleInstallAndRestartUpdate}
        onRestartToUpdate={handleRestartToUpdate}
      />

      {configWarning && (
        <Banner tone="warn" onDismiss={() => setConfigWarning(null)}>
          {configWarning}
        </Banner>
      )}

      {clipLoadError && (
        <Banner tone="error" onDismiss={() => setClipLoadError(null)}>
          Could not open the clip. {clipLoadError}
        </Banner>
      )}

      {appError && (
        <Banner tone="error" onDismiss={() => setAppError(null)}>
          {appError}
        </Banner>
      )}

      {/* Main Split-Pane Workbench */}
      <main className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left + Center Workspace: upper (Batch Queue + Monitor) & lower full-width Timeline */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <div className="relative flex-1 min-h-0 flex overflow-hidden">
            {queueExpanded && (
              <BatchQueuePanel
                items={timedQueueItems}
                running={queueRunning}
                editingItemId={editingQueueItemId}
                editingItemUnsaved={itemUnsaved}
                hasActiveClip={Boolean(media)}
                activePresetName={activePreset?.name ?? null}
                isDragOverQueue={dragOverTarget === "queue"}
                panelRef={queuePanelRef}
                onClose={() => setQueueExpanded(false)}
                onStartQueue={() => void handleStartQueue()}
                onStopQueue={() =>
                  void queueStop().catch((err) =>
                    setAppError(normalizeCutdownError(err).summary)
                  )
                }
                onAddCurrentClip={() => void handleAddCurrentToQueue()}
                onAddMultipleFiles={() => void handleAddMultipleFilesToQueue()}
                onClearFinished={() =>
                  void queueClearFinished()
                    .then((res) => {
                      if (res) {
                        setQueueItems(res.items);
                        setQueueRunning(res.running);
                        if (
                          editingQueueItemId !== null &&
                          !res.items.some((v) => v.item.id === editingQueueItemId)
                        ) {
                          setEditingQueueItemId(null);
                        }
                      }
                    })
                    .catch((err) =>
                      setAppError(normalizeCutdownError(err).summary)
                    )
                }
                onSelectItem={(view) => {
                  // Loading it again would drop the edits that it is open for.
                  if (itemUnsaved && view.item.id === editingQueueItemId) return;
                  requestLoad(view.item.source, view.item);
                }}
                onReorderItem={(id, to) =>
                  void queueReorder(id, to)
                    .then((res) => {
                      if (res) {
                        setQueueItems(res.items);
                        setQueueRunning(res.running);
                      }
                    })
                    .catch((err) =>
                      setAppError(normalizeCutdownError(err).summary)
                    )
                }
                onDuplicateItem={(id) => void handleDuplicateQueueItem(id)}
                onRetryItem={(id) => void applyQueueChange(queueRetry(id))}
                onCancelItem={(id) => void applyQueueChange(queueCancelItem(id))}
                onRemoveItem={(id) => {
                  if (editingQueueItemId === id) setEditingQueueItemId(null);
                  void queueRemove(id)
                    .then((res) => {
                      if (res) {
                        setQueueItems(res.items);
                        setQueueRunning(res.running);
                      }
                    })
                    .catch((err) =>
                      setAppError(normalizeCutdownError(err).summary)
                    );
                }}
                onRevealOutput={(p) => void revealInFolder(p)}
                onInspectLog={(info) => {
                  setLogContext(info);
                  setLogOpen(true);
                }}
              />
            )}

            <VideoMonitor
              previewCacheVersion={previewCacheVersion}
              settings={settings}
              exportRunning={exportRunning}
              previewAudio={previewAudio}
              media={media}
              preview={preview}
              previewError={previewError}
              currentTime={currentTime}
              seekVersion={seekVersion}
              playing={playing}
              shuttleRate={shuttleRate}
              trimIn={trimIn}
              trimOut={trimOut}
              loopTrimRange={loopTrimRange}
              crop={settings.crop}
              cropMode={cropMode}
              cropAspect={cropAspect}
              customCropAspectRatio={customCropAspectRatio}
              matchedOutputLabel={matchedOutputLabel}
              soloAudioTrackIndex={soloAudioTrackIndex}
              isDragOver={dragOverTarget === "monitor"}
              setup={
                ffmpegStatus &&
                !ffmpegStatus.available && (
                  <FfmpegSetupCard
                    ffmpegStatus={ffmpegStatus}
                    install={ffmpegInstall}
                    blocked={ffmpegBlocked}
                    onInstall={() => void handleInstallFfmpeg()}
                    onCancelInstall={() => void cancelFfmpegInstall()}
                    onChooseExisting={openFfmpegSettings}
                    onUseAutomatic={switchToAutomaticFfmpeg}
                  />
                )
              }
              onOpenClip={() => void handleOpenClip()}
              onTimeUpdate={setCurrentTime}
              onStop={stopPlayback}
              onToggleCropMode={handleToggleCropMode}
              onApplyCrop={applyCropSession}
              onCancelCrop={cancelCropSession}
              onCropDrag={handleCropDrag}
              onCropChange={handleCropChange}
              onClearSoloAudio={() => setSoloAudioTrackIndex(null)}
              onRequestProxyFallback={() => void handleRequestProxyFallback()}
              onRetryPreview={() => void handleRetryPreview()}
            />
          </div>

          <TrimTimeline
            previewAudio={previewAudio}
            onTogglePreviewMute={() => setPreviewAudio(togglePreviewMute)}
            onPreviewVolumeChange={(level, dragStart) =>
              setPreviewAudio((audio) => changePreviewVolume(audio, level, dragStart))
            }
            duration={clipDuration}
            frameDuration={frameDuration}
            currentTime={currentTime}
            trimIn={trimIn}
            trimOut={trimOut}
            filmstripUrl={preview?.filmstripUrl ?? null}
            zoom={timelineZoom}
            disabled={!media}
            playing={playing}
            canPlay={Boolean(preview?.ready)}
            canSplit={splitInfo.valid}
            speed={settings.speed}
            shuttleRate={shuttleRate}
            loopTrimRange={loopTrimRange}
            onTogglePlay={handleTogglePlay}
            onStepFrame={handleStepFrame}
            onJumpSeconds={handleJumpSeconds}
            onToggleLoop={() => setLoopTrimRange((v) => !v)}
            onSetIn={handleSetIn}
            onSetOut={handleSetOut}
            onSplitAtPlayhead={handleRequestSplit}
            onZoomChange={setTimelineZoom}
            onTrackWidthChange={setTrackWidthPx}
            onSeek={(t) => {
              if (shuttleRate < 0) stopPlayback();
              seekTo(t);
            }}
            onEditDrag={setEditDragging}
            onTrimChange={handleTrimChange}
            onResetTrim={() => {
              if (!media) return;
              handleTrimChange(0, null);
            }}
          />
        </div>

        {/* Right: Media-Encoder Export Inspector */}
        <ExportInspector
          media={media}
          settings={settings}
          rateMemory={rateMemory}
          estimate={lastEstimate}
          autoEstimate={autoEstimate}
          baselineMbps={baselineMbps}
          estimateError={estimateError}
          estimating={estimating}
          capabilities={capabilities}
          capabilitiesProbing={capabilitiesProbing}
          ffmpegAvailable={ffmpegStatus?.available ?? true}
          builtInPresets={builtInPresets}
          customPresets={customPresets}
          activePreset={activePreset}
          outputFileStem={outputFileStem}
          outputFolder={outputFolder}
          fileNameMissing={
            !!media &&
            openedOutput !== null &&
            !buildOutputFileName(outputFileStem, settings.container)
          }
          aspectRatioLocked={aspectRatioLocked}
          soloAudioTrackIndex={soloAudioTrackIndex}
          exporting={exporting}
          exportBlocked={queueBusy ? QUEUE_RUNNING : null}
          exportProgress={exportProgress}
          lastExportResult={lastExportResult}
          lastExportError={lastExportError}
          editingQueueItemId={editingQueueItemId}
          onSettingsChange={handleSettingsChange}
          onEditDrag={setEditDragging}
          onCustomResolutionCommit={handleCustomResolutionCommit}
          onToggleAspectRatioLock={() => setAspectRatioLocked((v) => !v)}
          onSelectPreset={handleSelectPreset}
          onSavePreset={handleSavePreset}
          onDeletePreset={handleDeletePreset}
          onApplyFix={handleApplyFix}
          onToggleSoloAudio={(idx) =>
            setSoloAudioTrackIndex((prev) => (prev === idx ? null : idx))
          }
          onOutputFileStemChange={setOutputFileStem}
          onBrowseOutputFolder={() => void handleBrowseOutputFolder()}
          onStartExport={() => void handleStartExport()}
          onCancelExport={() => void handleCancelExport()}
          onAddToQueue={() => void handleAddCurrentToQueue()}
          onUpdateQueueItem={() => void handleUpdateQueueItem()}
          onRevealOutput={(p) => void revealInFolder(p)}
          onOpenLog={openExportLog}
        />
      </main>

      {/* Modals & Drawers */}
      {shortcutsOpen && <ShortcutsModal onClose={() => setShortcutsOpen(false)} />}
      {pendingChange && media && (
        <KeepChangesDialog
          clipName={fileNameFromPath(media.path)}
          updatesItem={canUpdateItem}
          saving={savingClip}
          error={saveError}
          onCancel={() => setPendingChange(null)}
          onDiscard={() => {
            setPendingChange(null);
            pendingChange();
          }}
          onSave={async () => {
            setSavingClip(true);
            const saved = await (canUpdateItem
              ? handleUpdateQueueItem()
              : handleAddCurrentToQueue());
            setSavingClip(false);
            if (saved) {
              setPendingChange(null);
              pendingChange();
            }
          }}
        />
      )}
      <SplitConfirmModal
        open={splitModalOpen}
        splitTime={pendingSplitTime}
        fps={1 / frameDuration}
        duration={clipDuration}
        trimIn={trimIn}
        trimOut={trimOut}
        outputStem={
          stripKnownVideoExtension(outputFileStem).trim() ||
          (media ? stripKnownVideoExtension(fileNameFromPath(media.path)) : "clip")
        }
        container={settings.container}
        onCancel={() => setSplitModalOpen(false)}
        onConfirm={(dontAskAgain) => void executeSplit(pendingSplitTime, dontAskAgain)}
      />

      <SettingsModal
        open={settingsOpen}
        settings={appSettings}
        ffmpegStatus={ffmpegStatus}
        capabilities={capabilities}
        capabilitiesProbing={capabilitiesProbing}
        ffmpegInstall={ffmpegInstall}
        ffmpegBlocked={ffmpegBlocked}
        updateBlocked={updateBlocked}
        updatesFocusRequest={updatesFocusRequest}
        ffmpegFocusRequest={ffmpegFocusRequest}
        onClose={() => setSettingsOpen(false)}
        onSave={handleSaveAppSettings}
        onInstallFfmpeg={() => void handleInstallFfmpeg()}
        onCancelFfmpegInstall={() => void cancelFfmpegInstall()}
        onCheckFfmpeg={handleCheckFfmpeg}
        onUseAutomaticFfmpeg={handleUseAutomaticFfmpeg}
        onReprobeCapabilities={handleReprobeCapabilities}
        onClearPreviewCache={handleClearPreviewCache}
        onInstallUpdate={handleInstallAndRestartUpdate}
        onRestartToUpdate={handleRestartToUpdate}
      />

      <LogDrawer
        open={logOpen}
        log={logContext}
        onClose={() => setLogOpen(false)}
      />
    </div>
  );
}
