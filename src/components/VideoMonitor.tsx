import type { PreviewAudio } from "../lib/previewAudio";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  resolvePlaybackBoundary,
  resolvePlaybackBoundaryMode,
  type PlaybackBoundaryMode,
} from "../lib/playback";
import { AlertTriangle, Crop, Headphones, Loader2, X } from "lucide-react";
import type {
  CropAspectPreset,
  CropRect,
  MediaInfo,
  ExportSettings,
  PreviewSession,
} from "../types/ipc";
import {
  cropToDisplayDimensions,
  effectiveSpeed,
  getClipDuration,
  getCropBounds,
  getDisplayToCropScale,
  snapToFrameStart,
} from "../lib/format";
import {
  cropPixelRatio,
  evenFrame,
  layoutPicture,
  MIN_CROP_PX,
  reshapeCrop,
  setCropField,
} from "../lib/cropGeometry";
import { QualityPreview } from "./QualityPreview";
import { CropOverlay } from "./CropOverlay";
import { NumberField } from "./NumberField";
import { Button, IconButton, Notice, Select } from "./controls";

interface VideoMonitorProps {
  previewCacheVersion: number;
  settings: ExportSettings;
  exportRunning: boolean;
  previewAudio: PreviewAudio;
  media: MediaInfo | null;
  preview: PreviewSession | null;
  previewError: string | null;
  currentTime: number;
  seekVersion: number;
  playing: boolean;
  shuttleRate: number;
  trimIn: number;
  trimOut: number;
  loopTrimRange: boolean;
  crop: CropRect | null;
  cropMode: boolean;
  cropAspect: CropAspectPreset;
  customCropAspectRatio?: number | null;
  matchedOutputLabel?: string | null;
  soloAudioTrackIndex: number | null;
  isDragOver: boolean;
  /** Shown instead of the drop area while FFmpeg is missing. */
  setup: ReactNode;
  onOpenClip: () => void;
  onTimeUpdate: (t: number) => void;
  onStop: () => void;
  onToggleCropMode: () => void;
  onApplyCrop: () => void;
  onCancelCrop: () => void;
  onCropDrag: (active: boolean, revert?: boolean) => void;
  onCropChange: (
    crop: CropRect | null,
    options?: {
      clearMatchedAspect?: boolean;
      nextAspectPreset?: CropAspectPreset;
    }
  ) => void;
  onClearSoloAudio: () => void;
  onRequestProxyFallback: () => void;
  onRetryPreview: () => void;
}

const CROP_FIELDS = [
  { field: "x", label: "X", name: "Crop left edge" },
  { field: "y", label: "Y", name: "Crop top edge" },
  { field: "width", label: "W", name: "Crop width" },
  { field: "height", label: "H", name: "Crop height" },
] as const;

const ASPECT_OPTIONS: Array<{ id: CropAspectPreset; label: string }> = [
  { id: "free", label: "Free" },
  { id: "original", label: "Source" },
  { id: "ratio16x9", label: "16:9" },
  { id: "ratio9x16", label: "9:16" },
  { id: "ratio1x1", label: "1:1" },
  { id: "ratio4x3", label: "4:3" },
  { id: "ratio4x5", label: "4:5" },
];

/** Space around the picture, which also keeps the crop handles inside the monitor. */
const MONITOR_PADDING_PX = 16;

export function VideoMonitor({
  previewCacheVersion,
  settings,
  exportRunning,
  previewAudio,
  media,
  preview,
  previewError,
  currentTime,
  seekVersion,
  playing,
  shuttleRate,
  trimIn,
  trimOut,
  loopTrimRange,
  crop,
  cropMode,
  cropAspect,
  customCropAspectRatio = null,
  matchedOutputLabel = null,
  soloAudioTrackIndex,
  isDragOver,
  setup,
  onOpenClip,
  onTimeUpdate,
  onStop,
  onToggleCropMode,
  onApplyCrop,
  onCancelCrop,
  onCropDrag,
  onCropChange,
  onClearSoloAudio,
  onRequestProxyFallback,
  onRetryPreview,
}: VideoMonitorProps) {
  const wellRef = useRef<HTMLDivElement | null>(null);
  const pictureRef = useRef<HTMLDivElement | null>(null);
  const shapeInput = useRef<"pointer" | "keyboard" | "picked">("keyboard");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const boundaryMode = useRef<PlaybackBoundaryMode>("trim");
  const seekingRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const seekWatchdogRef = useRef<number | null>(null);
  const seekRetryCountRef = useRef(0);
  const lastSeekTargetRef = useRef<number>(0);
  const fallbackRequestedForSessionRef = useRef<string | null>(null);
  const resumeAfterSoloSwapRef = useRef<{ time: number; shouldPlay: boolean } | null>(null);
  const [wellSize, setWellSize] = useState({ width: 0, height: 0 });
  const [videoReadyToPaint, setVideoReadyToPaint] = useState(false);
  const [videoDecodeFailed, setVideoDecodeFailed] = useState(false);
  const [seekStalled, setSeekStalled] = useState(false);
  const [debouncedCropSnapTime, setDebouncedCropSnapTime] = useState<number | null>(null);

  const clearSeekWatchdog = () => {
    if (seekWatchdogRef.current !== null) {
      window.clearTimeout(seekWatchdogRef.current);
      seekWatchdogRef.current = null;
    }
  };

  // Clear watchdog on unmount
  useEffect(() => clearSeekWatchdog, []);

  // Reset proxy fallback tracking when switching clips
  useEffect(() => {
    fallbackRequestedForSessionRef.current = null;
  }, [media?.path]);

  // The crop toolbar can add a row. Measure before painting the handles.
  useLayoutEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setWellSize({ width: rect.width, height: rect.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [cropMode]);

  // Reset paint/decode/seek flags when preview source URL changes
  useEffect(() => {
    clearSeekWatchdog();
    setVideoReadyToPaint(false);
    setVideoDecodeFailed(false);
    setSeekStalled(false);
    seekingRef.current = false;
    pendingSeekRef.current = null;
    seekRetryCountRef.current = 0;
  }, [preview?.videoUrl, preview?.ready]);

  const fps = useMemo(() => {
    if (!media) return 60;
    const { num, den } = media.video.rFrameRate;
    const r = den > 0 ? num / den : 60;
    return r > 0 && Number.isFinite(r) ? r : 60;
  }, [media]);

  const duration = getClipDuration(media, preview);

  // Unified zero-drift moov-patched solo URL (?a=N) for ALL ready preview strategies
  // (Direct, Remux, and Proxy).
  const useMoovPatchedSolo =
    soloAudioTrackIndex !== null && preview !== null && preview.ready;

  const activeVideoUrl = useMemo(() => {
    if (!preview?.videoUrl) return "";
    if (!useMoovPatchedSolo || soloAudioTrackIndex === null) {
      return preview.videoUrl;
    }
    const sep = preview.videoUrl.includes("?") ? "&" : "?";
    return `${preview.videoUrl}${sep}a=${soloAudioTrackIndex}`;
  }, [preview?.videoUrl, useMoovPatchedSolo, soloAudioTrackIndex]);

  // Preserve playback position & state across moov-patched solo track switches
  const prevActiveVideoUrlRef = useRef(activeVideoUrl);
  useEffect(() => {
    if (prevActiveVideoUrlRef.current !== activeVideoUrl) {
      const wasSameSession =
        prevActiveVideoUrlRef.current.split("?")[0] === activeVideoUrl.split("?")[0];
      prevActiveVideoUrlRef.current = activeVideoUrl;
      if (wasSameSession && videoRef.current) {
        resumeAfterSoloSwapRef.current = {
          time: videoRef.current.currentTime || currentTime,
          shouldPlay: playing && shuttleRate >= 0,
        };
      } else {
        resumeAfterSoloSwapRef.current = null;
      }
    }
  }, [activeVideoUrl, currentTime, playing, shuttleRate]);

  // SAR-corrected display dimensions for the monitor stage
  const displayWidth = media?.video.displayWidth ?? preview?.sourceWidth ?? 1920;
  const displayHeight = media?.video.displayHeight ?? preview?.sourceHeight ?? 1080;

  // Post-rotation, pre-SAR pixel dimensions for crop coordinates & bounds
  const { width: cropWidth, height: cropHeight } = getCropBounds(media, preview);

  // Crop mode shows the full frame. Otherwise only the cropped part is visible,
  // by moving and scaling the same <video>, so that playback goes on.
  const shownCrop = cropMode ? null : crop;
  const picture = useMemo(
    () =>
      layoutPicture(
        {
          width: wellSize.width - MONITOR_PADDING_PX * 2,
          height: wellSize.height - MONITOR_PADDING_PX * 2,
        },
        { width: displayWidth, height: displayHeight },
        { width: cropWidth, height: cropHeight },
        shownCrop
      ),
    [
      wellSize.width,
      wellSize.height,
      displayWidth,
      displayHeight,
      cropWidth,
      cropHeight,
      shownCrop,
    ]
  );
  const pictureReady = picture.view.width > 0 && picture.view.height > 0;

  const soloTrackLabel = useMemo(() => {
    if (soloAudioTrackIndex === null || !media) return null;
    const track = media.audioTracks.find(
      (t) => t.audioIndex === soloAudioTrackIndex
    );
    return track?.displayLabel ?? `Track ${soloAudioTrackIndex + 1}`;
  }, [soloAudioTrackIndex, media]);

  const triggerProxyFallbackOnce = () => {
    if (
      preview &&
      preview.strategy !== "proxy" &&
      fallbackRequestedForSessionRef.current !== preview.sessionId
    ) {
      fallbackRequestedForSessionRef.current = preview.sessionId;
      onRequestProxyFallback();
    }
  };

  const issueVideoSeek = (
    vid: HTMLVideoElement,
    target: number,
    isRetry = false
  ) => {
    clearSeekWatchdog();
    seekingRef.current = true;
    lastSeekTargetRef.current = target;
    if (!isRetry) {
      seekRetryCountRef.current = 0;
    }
    try {
      vid.currentTime = target;
    } catch {
      seekingRef.current = false;
      return;
    }

    seekWatchdogRef.current = window.setTimeout(() => {
      seekWatchdogRef.current = null;
      if (!seekingRef.current) return;
      seekingRef.current = false;
      const currentVid = videoRef.current;
      if (seekRetryCountRef.current === 0 && currentVid) {
        seekRetryCountRef.current = 1;
        const pending = pendingSeekRef.current;
        pendingSeekRef.current = null;
        const baseTarget = pending ?? lastSeekTargetRef.current;
        const maxTime = Math.max(0, duration - 0.001);
        const nudged = Math.min(maxTime, baseTarget + 0.001);
        issueVideoSeek(currentVid, nudged, true);
      } else {
        pendingSeekRef.current = null;
        setSeekStalled(true);
      }
    }, 350);
  };

  // Aim <video> seeks at frame midpoint (n + 0.5) / fps so frames land accurately,
  // and coalesce rapid scrubs with a latest-wins queue.
  const applyVideoSeek = (targetTime: number) => {
    const vid = videoRef.current;
    if (!vid || !preview?.ready || !Number.isFinite(targetTime)) return;
    const maxTime = Math.max(0, duration - 0.001);
    const frameIndex = Math.max(0, Math.floor(targetTime * fps + 1e-4));
    const midFrame = Math.min(maxTime, (frameIndex + 0.5) / fps);
    if (seekingRef.current) {
      pendingSeekRef.current = midFrame;
      return;
    }
    if (Math.abs(vid.currentTime - midFrame) <= 0.002) return;
    issueVideoSeek(vid, midFrame, false);
  };

  // Classify the requested position before seeking to the frame midpoint.
  // Normal time updates and forward speed changes keep the same boundary.
  const playingForward = playing && shuttleRate >= 0;
  useLayoutEffect(() => {
    boundaryMode.current = resolvePlaybackBoundaryMode(currentTime, trimOut, 1 / fps);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playingForward, seekVersion, trimIn, trimOut, fps]);

  // Sync external seeks into <video>
  useLayoutEffect(() => {
    applyVideoSeek(currentTime);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekVersion]);

  // Debounced full-res snapshot strictly when paused in Crop Mode on a 720p proxy
  useEffect(() => {
    if (playing || !cropMode || preview?.strategy !== "proxy") {
      setDebouncedCropSnapTime(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedCropSnapTime(currentTime);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [playing, cropMode, preview?.strategy, currentTime]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.muted = previewAudio.muted;
    vid.volume = previewAudio.muted ? 0 : previewAudio.level / 100;
  }, [previewAudio, activeVideoUrl, preview?.ready, media?.path]);

  // Normal playback runs at the export speed. J and L set their own.
  const forwardRate = shuttleRate > 0 ? shuttleRate : effectiveSpeed(settings.speed);

  // Apart from play and pause, so that a new speed can't resume a loading clip
  // or move the playhead. Loading another source resets the rate.
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !preview?.ready) return;
    vid.preservesPitch = true;
    vid.defaultPlaybackRate = forwardRate;
    vid.playbackRate = forwardRate;
  }, [forwardRate, activeVideoUrl, preview?.ready]);

  // Sync play/pause
  useEffect(() => {
    const vid = videoRef.current;

    // Reverse shuttle is handled by rAF stepping in App.
    if (vid && preview?.ready) {
      if (playing && shuttleRate >= 0) {
        setSeekStalled(false);
        void vid.play().catch(onStop);
      } else {
        const wasPlaying = !vid.paused;
        vid.pause();
        if (wasPlaying) onTimeUpdate(snapToFrameStart(vid.currentTime, fps));
      }
    }
  }, [playing, shuttleRate, preview?.ready, fps, onStop, onTimeUpdate]);

  // The animation clock and native media events share one boundary decision.
  const syncPlaybackTime = useCallback((vid: HTMLVideoElement) => {
    if (shuttleRate < 0 || pendingSeekRef.current !== null) return;
    const t = vid.currentTime;
    if (!playing) {
      // Paused seeks aim at frame midpoints. Keep exact stops at Out and clip end.
      if (vid.ended || t >= duration) onTimeUpdate(duration);
      else onTimeUpdate(t === trimOut ? t : snapToFrameStart(t, fps));
      return;
    }

    const boundary = resolvePlaybackBoundary({
      mode: boundaryMode.current, currentTime: t, ended: vid.ended,
      trimIn, trimOut, duration, loopTrimRange,
    });
    if (!boundary) {
      onTimeUpdate(t);
      return;
    }

    if (boundary.action === "loop") {
      vid.currentTime = boundary.time;
      if (vid.paused) void vid.play().catch(onStop);
    } else {
      vid.pause();
      if (t !== boundary.time && (!vid.ended || boundary.time < duration)) {
        vid.currentTime = boundary.time;
      }
      onStop();
    }
    onTimeUpdate(boundary.time);
  }, [shuttleRate, playing, duration, fps, trimIn, trimOut, loopTrimRange, onStop, onTimeUpdate]);

  useLayoutEffect(() => {
    if (!playingForward || !preview?.ready) return;
    const tick = () => {
      const vid = videoRef.current;
      if (vid && !vid.paused) syncPlaybackTime(vid);
      rafId = requestAnimationFrame(tick);
    };
    let rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playingForward, preview?.ready, syncPlaybackTime]);

  // FFmpeg snapshots need (n - 0.5) / fps (opposite of <video>),
  // and snapshots are ONLY shown while proxy builds, if WebView decode/seek fails,
  // or debounced while paused in Crop Mode on a 720p proxy (never spamming during scrubs!).
  const showFrameImg =
    Boolean(preview?.frameBaseUrl) &&
    (!preview?.ready ||
      !videoReadyToPaint ||
      videoDecodeFailed ||
      seekStalled ||
      debouncedCropSnapTime !== null);

  const frameSnapshotUrl = useMemo(() => {
    if (!showFrameImg || !preview?.frameBaseUrl) return null;
    const rawTime = debouncedCropSnapTime ?? currentTime;
    const frameIndex = Math.max(0, Math.floor(rawTime * fps + 1e-4));
    const ffmpegTime = Math.max(0, (frameIndex - 0.5) / fps);
    const sep = preview.frameBaseUrl.includes("?") ? "&" : "?";
    return `${preview.frameBaseUrl}${sep}t=${ffmpegTime.toFixed(3)}`;
  }, [showFrameImg, preview?.frameBaseUrl, debouncedCropSnapTime, currentTime, fps]);

  const frame = { width: cropWidth, height: cropHeight };
  const maxCrop = evenFrame(frame);
  const effectiveCrop: CropRect = crop ?? { x: 0, y: 0, ...maxCrop };

  const { parX, parY } = getDisplayToCropScale(media, preview);
  const cropRatio = cropPixelRatio(
    cropAspect,
    customCropAspectRatio,
    frame,
    parX,
    parY
  );
  const croppedSize = crop ? cropToDisplayDimensions(crop, media, preview) : null;

  const outputShapeLabel = matchedOutputLabel ? `Output ${matchedOutputLabel}` : null;
  const shapeLabel =
    outputShapeLabel ??
    ASPECT_OPTIONS.find((opt) => opt.id === cropAspect)?.label ??
    "";

  const focusCropFrame = () =>
    wellRef.current
      ?.querySelector<HTMLElement>("[data-crop-frame]")
      ?.focus({ preventScroll: true });

  const handleAspectSelect = (preset: CropAspectPreset) => {
    const ratio = cropPixelRatio(preset, null, frame, parX, parY);
    onCropChange(
      ratio === null ? crop : reshapeCrop(effectiveCrop, ratio, frame),
      {
        clearMatchedAspect: customCropAspectRatio !== null,
        nextAspectPreset: preset,
      }
    );
  };

  return (
    <section className="flex-1 min-w-0 min-h-0 flex flex-col">
      <div className="@container shrink-0 px-3 py-1.5 bg-panel">
        <div className={`flex items-center gap-2 ${cropMode ? "flex-wrap" : ""}`}>
          <Button
            disabled={!media}
            onClick={onToggleCropMode}
            aria-pressed={cropMode}
            className={cropMode ? "bg-selected!" : ""}
            title={
              cropMode
                ? "Cancel cropping"
                : crop
                  ? "Change the crop"
                  : "Crop the video"
            }
          >
            <Crop className={`w-4 h-4 ${crop ? "text-marker" : "text-ink-2"}`} />
            {croppedSize && !cropMode ? (
              <>
                <span className="@max-[520px]:hidden">Cropped to {croppedSize.width}×{croppedSize.height}</span>
                <span className="@min-[520px]:hidden">Crop</span>
              </>
            ) : "Crop"}
          </Button>

          {media && cropMode && (
            <>
              <Select
                aria-label="Crop shape"
                className="shrink-0"
                fit={shapeLabel}
                value={outputShapeLabel ? "output" : cropAspect}
                onPointerDown={() => {
                  shapeInput.current = "pointer";
                }}
                onKeyDown={(e) => {
                  // Keep arrow navigation in the native picker. After a selection,
                  // handle crop shortcuts here since App skips focused selects.
                  if (shapeInput.current !== "picked") {
                    shapeInput.current = "keyboard";
                    return;
                  }
                  if (e.key !== "Enter" && e.key !== "Escape") return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.repeat) return;
                  if (e.key === "Enter") onApplyCrop();
                  else onCancelCrop();
                }}
                onFocus={() => {
                  if (shapeInput.current === "picked") shapeInput.current = "keyboard";
                }}
                onChange={(e) => {
                  if (e.target.value !== "output") {
                    handleAspectSelect(e.target.value as CropAspectPreset);
                  }
                  if (shapeInput.current === "pointer") focusCropFrame();
                  else shapeInput.current = "picked";
                }}
              >
                {outputShapeLabel && (
                  <option value="output">{outputShapeLabel}</option>
                )}
                {ASPECT_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </Select>

              <div className="flex items-center gap-2 @max-[820px]:order-last @max-[820px]:basis-full">
                {CROP_FIELDS.map(({ field, label, name }) => {
                  const position = field === "x" || field === "y";
                  const side = field === "x" || field === "width" ? "width" : "height";
                  return (
                    <label key={field} className="flex items-center gap-1.5">
                      <span className="text-ui text-ink-2">{label}</span>
                      <NumberField
                        min={position ? 0 : Math.min(MIN_CROP_PX, maxCrop[side])}
                        max={
                          position
                            ? Math.max(0, maxCrop[side] - effectiveCrop[side])
                            : maxCrop[side]
                        }
                        step={2}
                        value={effectiveCrop[field]}
                        onCommit={(val) =>
                          onCropChange(
                            setCropField(effectiveCrop, field, val, frame, cropRatio)
                          )
                        }
                        aria-label={name}
                        className="w-15 @max-[460px]:w-12"
                        inputClassName="@max-[460px]:px-1"
                      />
                    </label>
                  );
                })}

                <Button
                  variant="quiet"
                  disabled={!crop}
                  onClick={() => {
                    onCropChange(null, {
                      clearMatchedAspect: true,
                      nextAspectPreset: "free",
                    });
                    focusCropFrame();
                  }}
                  title="Use the full frame again"
                >
                  Reset
                </Button>
              </div>
            </>
          )}

          {media && (
            <QualityPreview
              key={JSON.stringify([media.path, previewCacheVersion])}
              media={media}
              settings={settings}
              time={currentTime}
              stage={pictureRef}
              cropping={cropMode}
              busy={playing || exportRunning}
            />
          )}
          <div className="flex-1" />

          {media && soloTrackLabel && !cropMode && (
            <span className="min-w-0 flex items-center gap-1 text-ui text-ink">
              <Headphones className="w-4 h-4 text-ink-2 shrink-0" />
              <span className="truncate">Only playing {soloTrackLabel}</span>
              <IconButton label="Play all audio again" onClick={onClearSoloAudio}>
                <X className="w-4 h-4" />
              </IconButton>
            </span>
          )}

          {media && !cropMode && preview && !preview.ready && !previewError && (
            <span className="min-w-0 flex items-center gap-1.5 text-ui text-ink-2">
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              <span className="truncate">
                {preview.statusMessage || "Preparing smooth playback…"}
              </span>
            </span>
          )}

          {media && !cropMode && preview && previewError && (
            <span
              className="min-w-0 flex items-center gap-1.5 text-ui text-ink"
              title={previewError}
            >
              <AlertTriangle className="w-4 h-4 text-warn shrink-0" />
              <span className="truncate">Showing still frames only</span>
            </span>
          )}

          {media && cropMode && (
            <div className="shrink-0 flex items-center gap-1.5">
              <Button variant="quiet" onClick={onCancelCrop} title="Cancel (Esc)">
                Cancel
              </Button>
              <Button variant="confirm" onClick={onApplyCrop} title="Apply crop (Enter)">
                Apply crop
              </Button>
            </div>
          )}
        </div>
      </div>

      <div
        ref={wellRef}
        className="flex-1 min-h-0 relative flex items-center justify-center overflow-hidden bg-stage"
      >
        {!media && setup ? (
          setup
        ) : !media ? (
          <div className="flex flex-col items-center gap-4 px-6 text-center">
            <div>
              <p className="text-readout font-medium text-ink">
                {isDragOver ? "Drop to open the clip" : "Drop a video here"}
              </p>
              <p className="mt-1 text-ui text-ink-2">
                Trim it, crop it and export it at the size you need.
              </p>
            </div>
            <Button onClick={onOpenClip}>Open clip</Button>
            <p className="text-ui text-ink-3">MP4, MOV, MKV, WebM, GIF and MXF</p>
          </div>
        ) : (
          <div
            ref={pictureRef}
            className={`relative bg-black ${cropMode ? "" : "overflow-hidden"}`}
            style={pictureReady ? picture.view : { width: "100%", height: "100%" }}
          >
            {/* The full video frame. While a crop is applied, it is larger than its parent. */}
            <div
              className="absolute"
              style={pictureReady ? picture.layer : { inset: 0 }}
            >
              {/* Video player (plays smoothly once proxy/remux/direct is ready) */}
              {preview?.ready && activeVideoUrl && (
                <video
                  ref={videoRef}
                  src={activeVideoUrl}
                  playsInline
                  preload="auto"
                  onLoadedData={() => {
                    const vid = videoRef.current;
                    if (!vid) return;
                    if (vid.videoWidth === 0 || vid.videoHeight === 0) {
                      setVideoDecodeFailed(true);
                      triggerProxyFallbackOnce();
                      return;
                    }
                    setVideoDecodeFailed(false);
                    setVideoReadyToPaint(true);
                    const pendingSwap = resumeAfterSoloSwapRef.current;
                    resumeAfterSoloSwapRef.current = null;
                    const target = pendingSwap ? pendingSwap.time : currentTime;
                    if (Math.abs(vid.currentTime - target) > 0.01) {
                      try {
                        vid.currentTime = target;
                      } catch {
                        // ignore
                      }
                    }
                    if (pendingSwap?.shouldPlay) {
                      void vid.play().catch(() => {});
                    }
                  }}
                  onError={() => {
                    setVideoDecodeFailed(true);
                    triggerProxyFallbackOnce();
                  }}
                  onSeeked={() => {
                    clearSeekWatchdog();
                    seekingRef.current = false;
                    seekRetryCountRef.current = 0;
                    setSeekStalled(false);
                    const pending = pendingSeekRef.current;
                    if (pending !== null && videoRef.current) {
                      pendingSeekRef.current = null;
                      if (Math.abs(videoRef.current.currentTime - pending) > 0.002) {
                        issueVideoSeek(videoRef.current, pending, false);
                      }
                    }
                  }}
                  onTimeUpdate={(event) => syncPlaybackTime(event.currentTarget)}
                  onEnded={(event) => {
                    if (playingForward && event.currentTarget.ended) {
                      syncPlaybackTime(event.currentTarget);
                    }
                  }}
                  className="w-full h-full object-contain block"
                />
              )}

              {/* Exact-frame snapshot layer when proxy is still generating or decode/seek stalled */}
              {showFrameImg && frameSnapshotUrl && (
                <img
                  src={frameSnapshotUrl}
                  alt="Video frame preview"
                  draggable={false}
                  className="absolute inset-0 w-full h-full object-contain pointer-events-none select-none"
                />
              )}

            </div>

            {/* Loading placeholder only when no preview and no error */}
            {!preview && !previewError && (
              <div className="absolute inset-0 flex items-center justify-center gap-2 text-ui text-ink-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                Loading preview…
              </div>
            )}

            {!preview && previewError && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6">
                <Notice tone="error" className="max-w-md">
                  {previewError}
                </Notice>
                <Button onClick={onRetryPreview}>Try again</Button>
              </div>
            )}

            {cropMode && (
              <CropOverlay
                crop={effectiveCrop}
                sourceWidth={cropWidth}
                sourceHeight={cropHeight}
                displayWidth={picture.view.width}
                displayHeight={picture.view.height}
                ratio={cropRatio}
                onDrag={onCropDrag}
                onChange={onCropChange}
              />
            )}
          </div>
        )}

        {media && isDragOver && (
          <div className="absolute inset-0 bg-stage/80 pointer-events-none flex items-center justify-center text-readout font-medium text-ink">
            Drop to open the clip
          </div>
        )}
      </div>
    </section>
  );
}
