import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import type {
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
  MediaInfo,
  Preset,
  PreviewSession,
  QueueItemView,
  ViabilitySuggestion,
} from "./types/ipc";
import {
  applyViabilitySuggestion,
  createBatchTemplate,
  createDefaultSettings,
  fileNameFromPath,
  folderFromPath,
  getClipDuration,
  getCropBounds,
  joinPath,
  rationalToNumber,
  replaceFileExtension,
  snapToFrameStart,
  stripKnownVideoExtension,
} from "./lib/format";
import {
  cancelExport,
  clearPreviewCache,
  deleteCustomPreset,
  estimateExport,
  getAppBootstrap,
  normalizeCutdownError,
  onCapabilitiesReady,
  onExportProgress,
  onNativeFileDrop,
  onPreviewReady,
  onQueueUpdated,
  pickMultipleVideoFiles,
  pickOutputFolder,
  pickVideoFile,
  preparePreview,
  probeClip,
  queueAdd,
  queueBulkAdd,
  queueClearFinished,
  queueList,
  queueRemove,
  queueReorder,
  queueStart,
  queueStop,
  queueUpdate,
  reprobeCapabilities,
  revealInFolder,
  saveCustomPreset,
  startExport,
  suggestOutputPath,
  updateAppSettings,
} from "./lib/ipc";
import { TopBar } from "./components/TopBar";
import { VideoMonitor } from "./components/VideoMonitor";
import { TrimTimeline } from "./components/TrimTimeline";
import { ExportInspector } from "./components/ExportInspector";
import { BatchQueueDrawer } from "./components/BatchQueueDrawer";
import { SettingsModal } from "./components/SettingsModal";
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
  });
  const [builtInPresets, setBuiltInPresets] = useState<Preset[]>([]);
  const [customPresets, setCustomPresets] = useState<Preset[]>([]);
  const [activePresetName, setActivePresetName] = useState<string | null>(null);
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
  const [cropMode, setCropMode] = useState(false);
  const [cropAspect, setCropAspect] = useState<CropAspectPreset>("free");
  const [soloAudioTrackIndex, setSoloAudioTrackIndex] = useState<number | null>(
    null
  );

  // Export settings, estimate & output path
  const [settings, setSettings] = useState<ExportSettings>(
    createDefaultSettings
  );
  const [estimate, setEstimate] = useState<ExportEstimate | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [outputFolder, setOutputFolder] = useState("");
  const [outputFileName, setOutputFileName] = useState("");

  // Active single-clip export state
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
  const activeJobIdRef = useRef<string | null>(null);

  // Batch queue state
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [queueItems, setQueueItems] = useState<QueueItemView[]>([]);
  const [queueRunning, setQueueRunning] = useState(false);
  const [editingQueueItemId, setEditingQueueItemId] = useState<number | null>(
    null
  );

  // Modals, drawers & drag-and-drop
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [logContext, setLogContext] = useState<LogContext | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<
    "none" | "monitor" | "queue"
  >("none");

  const queueDrawerRef = useRef<HTMLElement | null>(null);
  const previewSessionRef = useRef<string | null>(null);
  const estimateSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const proxyFallbackAttemptedRef = useRef(false);
  const capsUpdatedByEventRef = useRef(false);

  const clipDuration = getClipDuration(media, preview);
  const trimIn = settings.trimIn;
  const trimOut = settings.trimOut ?? clipDuration;

  const frameDuration = useMemo(() => {
    const fps = media ? rationalToNumber(media.video.rFrameRate) : 60;
    return fps > 0 ? 1 / fps : 1 / 60;
  }, [media]);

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

  // Subscribe to backend events BEFORE calling getAppBootstrap so capabilities-ready
  // can never be missed or overwritten by an older bootstrap snapshot (M16, L10).
  useEffect(() => {
    let disposed = false;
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
      await register(
        onCapabilitiesReady((caps) => {
          capsUpdatedByEventRef.current = true;
          setCapabilities(caps);
          setCapabilitiesProbing(false);
        })
      );
      if (disposed) return;

      await Promise.all([
        register(
          onPreviewReady((ev) => {
            if (
              previewSessionRef.current &&
              ev.sessionId !== previewSessionRef.current
            ) {
              return;
            }
            if (ev.error) {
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
      ]);
      if (disposed) return;

      try {
        const boot = await getAppBootstrap();
        if (disposed) return;
        setFfmpegStatus(boot.ffmpegStatus);
        if (!capsUpdatedByEventRef.current) {
          setCapabilities(boot.capabilities);
          setCapabilitiesProbing(boot.capabilitiesProbing);
        } else if (boot.capabilities) {
          setCapabilities((prev) => prev ?? boot.capabilities);
        }
        setAppSettings(boot.settings);
        setBuiltInPresets(boot.builtInPresets);
        setCustomPresets(boot.customPresets);
        setConfigWarning(boot.configWarning ?? null);
        if (boot.builtInPresets.length > 0) {
          setActivePresetName(boot.builtInPresets[0].name);
          setSettings(boot.builtInPresets[0].settings);
        }
      } catch (err) {
        if (disposed) return;
        const norm = normalizeCutdownError(err);
        setFfmpegStatus({
          available: false,
          ffmpegPath: null,
          ffprobePath: null,
          error: norm.summary,
        });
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

  // Clear editingQueueItemId if the item is removed or cleared from the queue (M5)
  useEffect(() => {
    if (
      editingQueueItemId !== null &&
      !queueItems.some((v) => v.item.id === editingQueueItemId)
    ) {
      setEditingQueueItemId(null);
    }
  }, [queueItems, editingQueueItemId]);

  // Load a clip into the workbench
  const loadClip = useCallback(
    async (
      path: string,
      overrideSettings?: ExportSettings,
      queueItemId: number | null = null,
      overrideDestination?: string | null
    ) => {
      const seq = ++loadSeqRef.current;
      previewSessionRef.current = null;
      proxyFallbackAttemptedRef.current = false;

      setClipLoadError(null);
      setPlaying(false);
      setShuttleRate(0);
      setSoloAudioTrackIndex(null);
      setCropMode(false);
      setCropAspect("free");
      setLastExportResult(null);
      setLastExportError(null);
      setEstimate(null);
      setEstimateError(null);
      setPreview(null);
      setPreviewError(null);

      try {
        const probed = await probeClip(path);
        if (seq !== loadSeqRef.current) return;

        setMedia(probed);
        setEditingQueueItemId(queueItemId);

        const nextSettings: ExportSettings = overrideSettings
          ? {
              ...overrideSettings,
            }
          : {
              ...settings,
              trimIn: 0,
              trimOut: null,
              crop: null,
              audio:
                settings.audio === "mute"
                  ? "mute"
                  : {
                      tracks: {
                        ...settings.audio.tracks,
                        trackMode:
                          settings.audio.tracks.trackMode === "all"
                            ? "all"
                            : "first",
                        audioIndices: [],
                      },
                    },
            };

        setSettings(nextSettings);
        setCurrentTime(nextSettings.trimIn);
        setSeekVersion((v) => v + 1);

        // Suggest output path
        if (overrideDestination) {
          setOutputFolder(folderFromPath(overrideDestination));
          setOutputFileName(fileNameFromPath(overrideDestination));
        } else {
          const preferredFolder =
            appSettings.rememberLastOutputFolder && appSettings.lastOutputFolder
              ? appSettings.lastOutputFolder
              : null;
          try {
            const suggested = await suggestOutputPath(
              path,
              preferredFolder,
              nextSettings.container
            );
            if (seq !== loadSeqRef.current) return;
            setOutputFolder(folderFromPath(suggested));
            setOutputFileName(fileNameFromPath(suggested));
          } catch {
            if (seq !== loadSeqRef.current) return;
            setOutputFolder(preferredFolder || folderFromPath(path));
            const base = stripKnownVideoExtension(fileNameFromPath(path));
            setOutputFileName(`${base}_cutdown.${nextSettings.container}`);
          }
        }

        // Start preview preparation
        try {
          const session = await preparePreview(path);
          if (seq !== loadSeqRef.current) return;
          previewSessionRef.current = session.sessionId;
          setPreview(session);
        } catch (err) {
          if (seq !== loadSeqRef.current) return;
          setPreviewError(normalizeCutdownError(err).summary);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        const norm = normalizeCutdownError(err);
        setClipLoadError(norm.summary);
      }
    },
    [appSettings, settings]
  );

  // Automatic proxy fallback when WebView fails to decode a non-proxy stream (H11)
  const handleRequestProxyFallback = useCallback(async () => {
    if (!media || proxyFallbackAttemptedRef.current) return;
    proxyFallbackAttemptedRef.current = true;
    const seq = loadSeqRef.current;
    setPreviewError(null);
    try {
      const session = await preparePreview(media.path, true);
      if (seq !== loadSeqRef.current) return;
      previewSessionRef.current = session.sessionId;
      setPreview(session);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setPreviewError(normalizeCutdownError(err).summary);
    }
  }, [media]);

  // Retry preview generation when initial preparePreview failed (M18)
  const handleRetryPreview = useCallback(async () => {
    if (!media) return;
    const seq = loadSeqRef.current;
    proxyFallbackAttemptedRef.current = false;
    setPreview(null);
    setPreviewError(null);
    try {
      const session = await preparePreview(media.path, false);
      if (seq !== loadSeqRef.current) return;
      previewSessionRef.current = session.sessionId;
      setPreview(session);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setPreviewError(normalizeCutdownError(err).summary);
    }
  }, [media]);

  // Keep output filename extension synced when container changes
  const prevContainerRef = useRef(settings.container);
  useEffect(() => {
    if (prevContainerRef.current !== settings.container) {
      prevContainerRef.current = settings.container;
      setOutputFileName((prev) =>
        prev ? replaceFileExtension(prev, settings.container) : prev
      );
    }
  }, [settings.container]);

  // Debounced live estimate_export_cmd (80ms)
  useEffect(() => {
    if (!media || !ffmpegStatus?.available) {
      setEstimate(null);
      setEstimateError(null);
      setEstimating(false);
      return;
    }

    const seq = ++estimateSeqRef.current;
    setEstimating(true);
    const timer = window.setTimeout(() => {
      void estimateExport(media, settings)
        .then((est) => {
          if (estimateSeqRef.current === seq) {
            setEstimate(est);
            setEstimateError(null);
            setEstimating(false);
          }
        })
        .catch((err) => {
          if (estimateSeqRef.current === seq) {
            setEstimate(null);
            setEstimateError(normalizeCutdownError(err).summary);
            setEstimating(false);
          }
        });
    }, 80);

    return () => window.clearTimeout(timer);
  }, [media, settings, ffmpegStatus?.available, capabilities]);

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
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const mediaRef = useRef(media);
  mediaRef.current = media;
  const queueExpandedRef = useRef(queueExpanded);
  queueExpandedRef.current = queueExpanded;
  const loadClipRef = useRef(loadClip);
  loadClipRef.current = loadClip;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const isWindows =
      typeof navigator !== "undefined" &&
      navigator.userAgent.includes("Windows");

    const isPointInQueue = (pos?: { x: number; y: number }): boolean => {
      if (!queueExpandedRef.current || !pos || !queueDrawerRef.current) {
        return false;
      }
      const rect = queueDrawerRef.current.getBoundingClientRect();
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

          if (overQueue) {
            const batchTemplate = createBatchTemplate(
              settingsRef.current,
              mediaRef.current
            );
            void queueBulkAdd(paths, batchTemplate)
              .then((res) => {
                if (res) {
                  setQueueItems(res.items);
                  setQueueRunning(res.running);
                }
              })
              .catch((err) => setAppError(normalizeCutdownError(err).summary));
          } else if (paths.length > 1) {
            const batchTemplate = createBatchTemplate(
              settingsRef.current,
              mediaRef.current
            );
            setQueueExpanded(true);
            void queueBulkAdd(paths, batchTemplate)
              .then((res) => {
                if (res) {
                  setQueueItems(res.items);
                  setQueueRunning(res.running);
                }
              })
              .catch((err) => setAppError(normalizeCutdownError(err).summary));
            void loadClipRef.current(paths[0]);
          } else {
            void loadClipRef.current(paths[0]);
          }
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
  const handleOpenClip = useCallback(async () => {
    const picked = await pickVideoFile();
    if (picked) {
      await loadClip(picked);
    }
  }, [loadClip]);

  const handleSettingsChange = useCallback((next: ExportSettings) => {
    setSettings(next);
    setActivePresetName(null);
  }, []);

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
  }, [
    media,
    frameDuration,
    clipDuration,
    settings.trimIn,
    currentTime,
    handleTrimChange,
  ]);

  const handleTogglePlay = useCallback(() => {
    if (!media || !preview?.ready) return;
    setShuttleRate(0);
    setPlaying((wasPlaying) => {
      if (
        !wasPlaying &&
        trimOut > trimIn &&
        (currentTime < trimIn || currentTime >= trimOut - 0.02)
      ) {
        seekTo(trimIn);
      }
      return !wasPlaying;
    });
  }, [media, preview?.ready, trimIn, trimOut, currentTime, seekTo]);

  const handleStepFrame = useCallback(
    (deltaFrames: number) => {
      if (!media) return;
      setPlaying(false);
      setShuttleRate(0);
      const fps = frameDuration > 0 ? 1 / frameDuration : 60;
      const currentFrame = Math.floor(currentTime * fps + 1e-4);
      const maxFrame = Math.max(0, Math.floor(clipDuration * fps) - 1);
      const nextFrame = Math.max(0, Math.min(maxFrame, currentFrame + deltaFrames));
      seekTo(nextFrame / fps);
    },
    [media, currentTime, clipDuration, frameDuration, seekTo]
  );

  const handleJumpSeconds = useCallback(
    (deltaSec: number) => {
      if (!media) return;
      seekTo(currentTime + deltaSec);
    },
    [media, currentTime, seekTo]
  );

  const handleStartExport = useCallback(async () => {
    if (!media || exporting || !outputFileName.trim()) return;
    if (
      settings.codec !== "proRes" &&
      "fitToSize" in settings.rateControl &&
      estimate?.viability === "red"
    ) {
      return;
    }

    const destination = joinPath(
      outputFolder || folderFromPath(media.path),
      outputFileName.trim()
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
      setLastExportResult(result);
      setLogContext({
        title: fileNameFromPath(media.path),
        result,
        error: null,
      });

      if (appSettings.rememberLastOutputFolder) {
        const usedFolder = folderFromPath(result.outputPath);
        if (usedFolder && usedFolder !== appSettings.lastOutputFolder) {
          const nextApp = { ...appSettings, lastOutputFolder: usedFolder };
          setAppSettings(nextApp);
          void updateAppSettings(nextApp);
        }
      }
    } catch (err) {
      const norm = normalizeCutdownError(err);
      if (norm.kind !== "cancelled") {
        setLastExportError(norm);
        setLogContext({
          title: fileNameFromPath(media.path),
          result: null,
          error: norm,
        });
      }
    } finally {
      setExporting(false);
      setExportProgress(null);
      activeJobIdRef.current = null;
    }
  }, [
    media,
    exporting,
    outputFileName,
    outputFolder,
    settings,
    estimate?.viability,
    appSettings,
  ]);

  const handleStartExportRef = useRef(handleStartExport);
  handleStartExportRef.current = handleStartExport;

  const handleCancelExport = useCallback(async () => {
    await cancelExport(activeJobIdRef.current ?? undefined);
  }, []);

  // Global NLE keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;

      if (e.key === "Escape") {
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (logOpen) {
          setLogOpen(false);
          return;
        }
      }

      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        if (settingsOpen) return;
        void handleOpenClip();
        return;
      }

      if (mod && e.key.toLowerCase() === "e") {
        e.preventDefault();
        if (settingsOpen) return;
        const active = document.activeElement;
        if (active instanceof HTMLElement) {
          active.blur();
        }
        window.setTimeout(() => {
          void handleStartExportRef.current();
        }, 0);
        return;
      }

      if (isEditableElement(e.target) || settingsOpen) {
        return;
      }

      if (!media) return;

      switch (e.key) {
        case " ":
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
          setPlaying(false);
          setShuttleRate(0);
          break;
        case "l":
        case "L":
          e.preventDefault();
          if (preview?.ready) {
            setShuttleRate((prev) =>
              prev <= 0 ? 1 : prev === 1 ? 2 : prev === 2 ? 4 : 4
            );
            setPlaying(true);
          }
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
    media,
    preview?.ready,
    settingsOpen,
    logOpen,
    handleOpenClip,
    handleTogglePlay,
    handleSetIn,
    handleSetOut,
    handleStepFrame,
    handleJumpSeconds,
  ]);

  const handleSelectPreset = (preset: Preset) => {
    setActivePresetName(preset.name);
    setSettings((prev) => ({
      ...preset.settings,
      trimIn: prev.trimIn,
      trimOut: prev.trimOut,
      crop: prev.crop,
      audio: preset.settings.audio,
    }));
  };

  const handleSavePreset = async (name: string) => {
    const cleanPreset: Preset = {
      name,
      settings: createBatchTemplate(settings, media),
    };
    try {
      const updated = await saveCustomPreset(cleanPreset);
      if (Array.isArray(updated)) {
        setCustomPresets(updated);
      } else {
        setCustomPresets((prev) => [
          ...prev.filter((p) => p.name !== name),
          cleanPreset,
        ]);
      }
      setActivePresetName(name);
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleDeletePreset = async (name: string) => {
    try {
      const updated = await deleteCustomPreset(name);
      if (Array.isArray(updated)) {
        setCustomPresets(updated);
      } else {
        setCustomPresets((prev) => prev.filter((p) => p.name !== name));
      }
      if (activePresetName === name) {
        setActivePresetName(null);
      }
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleApplySuggestion = (suggestion: ViabilitySuggestion) => {
    if (!media) return;
    setSettings((prev) => applyViabilitySuggestion(prev, media, suggestion));
    setActivePresetName(null);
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

  const handleSaveAppSettings = async (next: AppSettings) => {
    const res = await updateAppSettings(next);
    setAppSettings(next);
    if (res && typeof res === "object" && "ffmpegStatus" in res) {
      setFfmpegStatus(res.ffmpegStatus);
      setCapabilities(res.capabilities);
      setCapabilitiesProbing(res.capabilitiesProbing);
      setConfigWarning(res.configWarning ?? null);
    } else {
      try {
        const refreshed = await getAppBootstrap();
        setFfmpegStatus(refreshed.ffmpegStatus);
        setCapabilities(refreshed.capabilities);
        setCapabilitiesProbing(refreshed.capabilitiesProbing);
        setConfigWarning(refreshed.configWarning ?? null);
      } catch {
        // ignore
      }
    }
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
    return clearPreviewCache();
  };

  const handleAddCurrentToQueue = async () => {
    if (!media) return;
    const dest = outputFileName.trim()
      ? joinPath(outputFolder || folderFromPath(media.path), outputFileName.trim())
      : null;
    try {
      const res = await queueAdd(media.path, settings, dest);
      if (res) {
        setQueueItems(res.items);
        setQueueRunning(res.running);
      }
      setQueueExpanded(true);
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleUpdateQueueItem = async () => {
    if (!media || editingQueueItemId === null) return;
    const dest = outputFileName.trim()
      ? joinPath(outputFolder || folderFromPath(media.path), outputFileName.trim())
      : null;
    try {
      const res = await queueUpdate(editingQueueItemId, settings, dest);
      if (res) {
        setQueueItems(res.items);
        setQueueRunning(res.running);
      }
      setEditingQueueItemId(null);
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleAddMultipleFilesToQueue = async () => {
    const files = await pickMultipleVideoFiles();
    if (files.length === 0) return;
    const template = createBatchTemplate(settings, media);
    try {
      const res = await queueBulkAdd(files, template);
      if (res) {
        setQueueItems(res.items);
        setQueueRunning(res.running);
      }
      setQueueExpanded(true);
    } catch (err) {
      setAppError(normalizeCutdownError(err).summary);
    }
  };

  const handleToggleCropMode = () => {
    setCropMode((prev) => !prev);
  };

  const handleCropChange = (nextCrop: CropRect | null) => {
    const { width: cropW, height: cropH } = getCropBounds(media, preview);
    if (
      nextCrop &&
      media &&
      nextCrop.x === 0 &&
      nextCrop.y === 0 &&
      nextCrop.width >= (cropW & ~1) &&
      nextCrop.height >= (cropH & ~1)
    ) {
      setSettings((prev) => ({ ...prev, crop: null }));
      return;
    }
    setSettings((prev) => ({ ...prev, crop: nextCrop }));
  };

  const hasLogError = Boolean(lastExportError || logContext?.error);

  return (
    <div
      className="h-screen w-screen overflow-hidden flex flex-col bg-[#18181A] text-[#ECECEF]"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <TopBar
        media={media}
        ffmpegStatus={ffmpegStatus}
        hasLogError={hasLogError}
        onOpenClip={() => void handleOpenClip()}
        onOpenLog={() => setLogOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {configWarning && (
        <div className="shrink-0 px-3 py-1.5 bg-[#E5A024]/12 border-b border-[#E5A024]/35 flex items-center justify-between gap-2 text-[12px] text-[#ECECEF]">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 text-[#E5A024] shrink-0" />
            <span className="truncate">{configWarning}</span>
          </div>
          <button
            type="button"
            onClick={() => setConfigWarning(null)}
            className="shrink-0 text-[#9C9CA6] hover:text-[#ECECEF] text-[11px] cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {clipLoadError && (
        <div className="shrink-0 px-3 py-1.5 bg-[#E5484D]/12 border-b border-[#E5484D]/35 flex items-center justify-between text-[12px] text-[#ECECEF]">
          <span>Could not open clip: {clipLoadError}</span>
          <button
            type="button"
            onClick={() => setClipLoadError(null)}
            className="text-[#9C9CA6] hover:text-[#ECECEF] text-[11px] cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {appError && (
        <div className="shrink-0 px-3 py-1.5 bg-[#E5484D]/12 border-b border-[#E5484D]/35 flex items-center justify-between text-[12px] text-[#ECECEF]">
          <span>{appError}</span>
          <button
            type="button"
            onClick={() => setAppError(null)}
            className="text-[#9C9CA6] hover:text-[#ECECEF] text-[11px] cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Split-Pane Workbench */}
      <main className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left/Center: Monitor + Timeline */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <VideoMonitor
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
            soloAudioTrackIndex={soloAudioTrackIndex}
            isDragOver={dragOverTarget === "monitor"}
            onOpenClip={() => void handleOpenClip()}
            onTimeUpdate={setCurrentTime}
            onPlayingChange={setPlaying}
            onTogglePlay={handleTogglePlay}
            onStepFrame={handleStepFrame}
            onJumpSeconds={handleJumpSeconds}
            onSetIn={handleSetIn}
            onSetOut={handleSetOut}
            onToggleLoop={() => setLoopTrimRange((v) => !v)}
            onToggleCropMode={handleToggleCropMode}
            onCropChange={handleCropChange}
            onCropAspectChange={setCropAspect}
            onClearSoloAudio={() => setSoloAudioTrackIndex(null)}
            onRequestProxyFallback={() => void handleRequestProxyFallback()}
            onRetryPreview={() => void handleRetryPreview()}
          />

          <TrimTimeline
            duration={clipDuration}
            frameDuration={frameDuration}
            currentTime={currentTime}
            trimIn={trimIn}
            trimOut={trimOut}
            filmstripUrl={preview?.filmstripUrl ?? null}
            disabled={!media}
            onSeek={(t) => {
              setPlaying(false);
              setShuttleRate(0);
              seekTo(t);
            }}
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
          estimate={estimate}
          estimateError={estimateError}
          estimating={estimating}
          capabilitiesProbing={capabilitiesProbing}
          ffmpegAvailable={ffmpegStatus?.available ?? true}
          builtInPresets={builtInPresets}
          customPresets={customPresets}
          activePresetName={activePresetName}
          outputFileName={outputFileName}
          outputFolder={outputFolder}
          soloAudioTrackIndex={soloAudioTrackIndex}
          exporting={exporting}
          exportProgress={exportProgress}
          lastExportResult={lastExportResult}
          lastExportError={lastExportError}
          editingQueueItemId={editingQueueItemId}
          onSettingsChange={handleSettingsChange}
          onSelectPreset={handleSelectPreset}
          onSavePreset={(name) => void handleSavePreset(name)}
          onDeletePreset={(name) => void handleDeletePreset(name)}
          onApplySuggestion={handleApplySuggestion}
          onToggleSoloAudio={(idx) =>
            setSoloAudioTrackIndex((prev) => (prev === idx ? null : idx))
          }
          onOutputFileNameChange={setOutputFileName}
          onBrowseOutputFolder={() => void handleBrowseOutputFolder()}
          onStartExport={() => void handleStartExport()}
          onCancelExport={() => void handleCancelExport()}
          onAddToQueue={() => void handleAddCurrentToQueue()}
          onUpdateQueueItem={() => void handleUpdateQueueItem()}
          onRevealOutput={(p) => void revealInFolder(p)}
          onOpenLog={() => setLogOpen(true)}
        />
      </main>

      {/* Bottom Collapsible Batch Queue Drawer */}
      <BatchQueueDrawer
        expanded={queueExpanded}
        items={queueItems}
        running={queueRunning}
        editingItemId={editingQueueItemId}
        hasActiveClip={Boolean(media)}
        isDragOverQueue={dragOverTarget === "queue"}
        drawerRef={queueDrawerRef}
        onToggleExpand={() => setQueueExpanded((v) => !v)}
        onStartQueue={() =>
          void queueStart().catch((err) =>
            setAppError(normalizeCutdownError(err).summary)
          )
        }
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
            .catch((err) => setAppError(normalizeCutdownError(err).summary))
        }
        onSelectItem={(view) => {
          void loadClip(
            view.item.source,
            view.item.settings,
            view.item.id,
            view.item.destination
          );
        }}
        onReorderItem={(id, to) =>
          void queueReorder(id, to)
            .then((res) => {
              if (res) {
                setQueueItems(res.items);
                setQueueRunning(res.running);
              }
            })
            .catch((err) => setAppError(normalizeCutdownError(err).summary))
        }
        onRemoveItem={(id) => {
          if (editingQueueItemId === id) setEditingQueueItemId(null);
          void queueRemove(id)
            .then((res) => {
              if (res) {
                setQueueItems(res.items);
                setQueueRunning(res.running);
              }
            })
            .catch((err) => setAppError(normalizeCutdownError(err).summary));
        }}
        onRevealOutput={(p) => void revealInFolder(p)}
        onInspectLog={(info) => {
          setLogContext(info);
          setLogOpen(true);
        }}
      />

      {/* Modals & Drawers */}
      <SettingsModal
        open={settingsOpen}
        settings={appSettings}
        ffmpegStatus={ffmpegStatus}
        capabilities={capabilities}
        capabilitiesProbing={capabilitiesProbing}
        onClose={() => setSettingsOpen(false)}
        onSave={handleSaveAppSettings}
        onReprobeCapabilities={handleReprobeCapabilities}
        onClearPreviewCache={handleClearPreviewCache}
      />

      <LogDrawer
        open={logOpen}
        log={logContext}
        onClose={() => setLogOpen(false)}
      />
    </div>
  );
}
