import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Crop,
  Film,
  Headphones,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  RotateCcw,
  Scissors,
  SkipBack,
  SkipForward,
  Upload,
  X,
} from "lucide-react";
import type {
  CropAspectPreset,
  CropRect,
  MediaInfo,
  PreviewSession,
} from "../types/ipc";
import {
  applyCropAspect,
  formatTimecode,
  getClipDuration,
  getCropBounds,
  getDisplayToCropScale,
  snapEvenFloor,
} from "../lib/format";
import { CropOverlay } from "./CropOverlay";
import { NumberField } from "./NumberField";

interface VideoMonitorProps {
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
  aspectRatioLocked?: boolean;
  lockedAspectRatio?: number | null;
  matchedOutputLabel?: string | null;
  soloAudioTrackIndex: number | null;
  canSplit: boolean;
  isDragOver: boolean;
  onOpenClip: () => void;
  onTimeUpdate: (t: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onTogglePlay: () => void;
  onStepFrame: (deltaFrames: number) => void;
  onJumpSeconds: (deltaSec: number) => void;
  onSetIn: () => void;
  onSetOut: () => void;
  onSplitAtPlayhead: () => void;
  onToggleLoop: () => void;
  onToggleCropMode: () => void;
  onCropChange: (
    crop: CropRect | null,
    options?: {
      clearMatchedAspect?: boolean;
      nextAspectPreset?: CropAspectPreset;
    }
  ) => void;
  onCropAspectChange: (preset: CropAspectPreset) => void;
  onClearSoloAudio: () => void;
  onRequestProxyFallback: () => void;
  onRetryPreview: () => void;
}

const ASPECT_OPTIONS: Array<{ id: CropAspectPreset; label: string }> = [
  { id: "free", label: "Free" },
  { id: "original", label: "Original" },
  { id: "ratio16x9", label: "16:9" },
  { id: "ratio9x16", label: "9:16" },
  { id: "ratio1x1", label: "1:1" },
  { id: "ratio4x3", label: "4:3" },
  { id: "ratio4x5", label: "4:5" },
];

export function VideoMonitor({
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
  aspectRatioLocked = false,
  lockedAspectRatio = null,
  matchedOutputLabel = null,
  soloAudioTrackIndex,
  canSplit,
  isDragOver,
  onOpenClip,
  onTimeUpdate,
  onPlayingChange,
  onTogglePlay,
  onStepFrame,
  onJumpSeconds,
  onSetIn,
  onSetOut,
  onSplitAtPlayhead,
  onToggleLoop,
  onToggleCropMode,
  onCropChange,
  onCropAspectChange,
  onClearSoloAudio,
  onRequestProxyFallback,
  onRetryPreview,
}: VideoMonitorProps) {
  const wellRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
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

  // Measure the recessed monitor well for exact letterboxed CropOverlay alignment
  useEffect(() => {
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
  }, []);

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

  // Exact fitted video rectangle inside the monitor well (with small 16px padding)
  const fittedRect = useMemo(() => {
    const pad = 16;
    const availW = Math.max(0, wellSize.width - pad * 2);
    const availH = Math.max(0, wellSize.height - pad * 2);
    if (availW <= 0 || availH <= 0 || displayWidth <= 0 || displayHeight <= 0) {
      return { width: 0, height: 0 };
    }
    const aspect = displayWidth / displayHeight;
    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    return { width: Math.floor(w), height: Math.floor(h) };
  }, [wellSize.width, wellSize.height, displayWidth, displayHeight]);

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

  // Phase 0 finding: aim <video> seeks at frame midpoint (n + 0.5) / fps (40/40 exact vs 26/40 for n/fps)
  // and coalesce rapid scrubs with a latest-wins queue.
  const applyVideoSeek = (targetTime: number) => {
    const vid = videoRef.current;
    if (!vid || !preview?.ready || !Number.isFinite(targetTime)) return;
    const maxTime = Math.max(0, duration - 0.001);
    const frameIndex = Math.max(0, Math.floor(targetTime * fps + 1e-4));
    const midFrame = Math.min(maxTime, (frameIndex + 0.5) / fps);
    if (Math.abs(vid.currentTime - midFrame) <= 0.002) return;
    if (seekingRef.current) {
      pendingSeekRef.current = midFrame;
      return;
    }
    issueVideoSeek(vid, midFrame, false);
  };

  // Sync external seeks into <video>
  useEffect(() => {
    applyVideoSeek(currentTime);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekVersion]);

  // Debounced full-res snapshot strictly when paused in Crop Mode on a 720p proxy (Phase 0 Sec. 6)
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

  // Sync play/pause & shuttle playbackRate
  useEffect(() => {
    const vid = videoRef.current;

    // Reverse shuttle is handled by rAF stepping in App; forward uses native playbackRate
    const forwardRate = shuttleRate > 0 ? shuttleRate : 1;

    if (vid && preview?.ready) {
      vid.muted = false;
      vid.playbackRate = Math.max(0.25, Math.min(8, forwardRate));
      if (playing && shuttleRate >= 0) {
        setSeekStalled(false);
        void vid.play().catch(() => {
          onPlayingChange(false);
        });
      } else {
        vid.pause();
      }
    }
  }, [playing, shuttleRate, preview?.ready, onPlayingChange]);

  // Tight rAF loop during forward playback for smooth playhead updates & frame-tight trim-Out looping
  useEffect(() => {
    if (!playing || shuttleRate < 0 || !preview?.ready) return;
    let rafId = 0;

    const tick = () => {
      const vid = videoRef.current;
      if (vid && !vid.paused) {
        const t = vid.currentTime;
        if (trimOut > trimIn && t >= trimOut - 0.004) {
          if (loopTrimRange) {
            vid.currentTime = trimIn;
            onTimeUpdate(trimIn);
          } else {
            vid.pause();
            vid.currentTime = trimOut;
            onPlayingChange(false);
            onTimeUpdate(trimOut);
            return;
          }
        } else {
          onTimeUpdate(t);
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    playing,
    shuttleRate,
    preview?.ready,
    trimIn,
    trimOut,
    loopTrimRange,
    onTimeUpdate,
    onPlayingChange,
  ]);

  const handleVideoTimeUpdate = () => {
    if (shuttleRate < 0) return;
    const vid = videoRef.current;
    if (!vid) return;
    const t = vid.currentTime;
    if (loopTrimRange && playing && trimOut > trimIn && t >= trimOut) {
      vid.currentTime = trimIn;
      onTimeUpdate(trimIn);
      return;
    }
    if (!loopTrimRange && playing && trimOut > trimIn && t >= trimOut) {
      vid.pause();
      onPlayingChange(false);
      onTimeUpdate(trimOut);
      return;
    }
    onTimeUpdate(t);
  };

  // Phase 0 finding: FFmpeg snapshots need (n - 0.5) / fps (opposite of <video>),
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

  const effectiveCrop: CropRect = crop ?? {
    x: 0,
    y: 0,
    width: Math.max(2, snapEvenFloor(cropWidth)),
    height: Math.max(2, snapEvenFloor(cropHeight)),
  };

  const { parX, parY } = getDisplayToCropScale(media, preview);
  const effectiveOverlayAspectRatio =
    customCropAspectRatio != null
      ? customCropAspectRatio
      : cropAspect === "free" && aspectRatioLocked && lockedAspectRatio
        ? lockedAspectRatio
        : null;

  const handleCropNumericChange = (field: keyof CropRect, parsed: number) => {
    if (!Number.isFinite(parsed)) return;
    const next: CropRect = { ...effectiveCrop, [field]: Math.max(0, parsed) };
    const constrained = applyCropAspect(
      next,
      "free",
      cropWidth,
      cropHeight,
      parX,
      parY
    );
    onCropChange(constrained, {
      clearMatchedAspect: true,
      nextAspectPreset: "free",
    });
  };

  const handleAspectSelect = (preset: CropAspectPreset) => {
    if (preset === "free") {
      onCropAspectChange("free");
      if (!crop) return;
      const next = applyCropAspect(
        crop,
        "free",
        cropWidth,
        cropHeight,
        parX,
        parY
      );
      onCropChange(next, {
        clearMatchedAspect: true,
        nextAspectPreset: "free",
      });
      return;
    }
    const fullFrame: CropRect = {
      x: 0,
      y: 0,
      width: cropWidth,
      height: cropHeight,
    };
    const next = applyCropAspect(
      fullFrame,
      preset,
      cropWidth,
      cropHeight,
      parX,
      parY
    );
    onCropChange(next, {
      clearMatchedAspect: true,
      nextAspectPreset: preset,
    });
  };

  return (
    <section className="flex-1 min-w-0 min-h-0 flex flex-col bg-[#18181A]">
      {/* Recessed Monitor Well */}
      <div
        ref={wellRef}
        className={`flex-1 min-h-0 relative flex items-center justify-center overflow-hidden transition-colors ${
          isDragOver ? "bg-[#2D8CFF]/8" : "bg-[#18181A]"
        }`}
      >
        {!media ? (
          <button
            type="button"
            onClick={onOpenClip}
            className={`group flex flex-col items-center justify-center gap-3 px-10 py-10 rounded-lg border border-dashed transition-colors cursor-pointer ${
              isDragOver
                ? "border-[#2D8CFF] bg-[#2D8CFF]/10"
                : "border-[#34343B] hover:border-[#4D4D58] bg-[#202023]/55"
            }`}
          >
            <div className="w-11 h-11 rounded-lg bg-[#2A2A2F] border border-[#34343B] flex items-center justify-center group-hover:border-[#2D8CFF]/60 transition-colors">
              <Upload className="w-5 h-5 text-[#9C9CA6] group-hover:text-[#ECECEF] transition-colors" />
            </div>
            <div className="text-center">
              <p className="text-[13.5px] font-medium text-[#ECECEF]">
                Drop a video clip here or click Open
              </p>
              <p className="mt-1 text-[12px] text-[#6C6C76]">
                MKV, MP4, MOV, MXF, WebM — hardware-accelerated trim, crop &amp; fit-to-size
              </p>
            </div>
          </button>
        ) : (
          <div
            className="relative bg-black shadow-2xl border border-[#2B2B31] overflow-hidden"
            style={{
              width: fittedRect.width > 0 ? `${fittedRect.width}px` : "100%",
              height: fittedRect.height > 0 ? `${fittedRect.height}px` : "100%",
            }}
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
                onTimeUpdate={handleVideoTimeUpdate}
                onEnded={() => {
                  if (loopTrimRange) {
                    if (videoRef.current) {
                      videoRef.current.currentTime = trimIn;
                      void videoRef.current.play().catch(() => {});
                    }
                    onTimeUpdate(trimIn);
                  } else {
                    onPlayingChange(false);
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

            {/* Loading placeholder only when no preview and no error */}
            {!preview && !previewError && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[#6C6C76]">
                <Film className="w-6 h-6 animate-pulse" />
                <span className="text-[12px]">Loading preview…</span>
              </div>
            )}

            {/* Preview error state with Retry button when preview failed to start */}
            {!preview && previewError && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
                <AlertCircle className="w-6 h-6 text-[#E5484D]" />
                <p className="text-[12.5px] text-[#ECECEF] max-w-md leading-snug">
                  {previewError}
                </p>
                <button
                  type="button"
                  onClick={onRetryPreview}
                  className="h-7 px-3 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry preview</span>
                </button>
              </div>
            )}

            {/* Interactive or preview Crop Overlay */}
            {(cropMode || crop !== null) && (
              <CropOverlay
                crop={effectiveCrop}
                sourceWidth={cropWidth}
                sourceHeight={cropHeight}
                displayWidth={fittedRect.width}
                displayHeight={fittedRect.height}
                parX={parX}
                parY={parY}
                aspectPreset={cropAspect}
                customAspectRatio={effectiveOverlayAspectRatio}
                interactive={cropMode}
                onChange={(next) => onCropChange(next)}
              />
            )}
          </div>
        )}

        {/* Drag-over frame ring when a clip is already loaded */}
        {media && isDragOver && (
          <div className="absolute inset-3 rounded-lg border-2 border-dashed border-[#2D8CFF] bg-[#2D8CFF]/10 pointer-events-none flex items-center justify-center">
            <span className="px-3 py-1.5 rounded bg-[#18181A]/90 border border-[#2D8CFF] text-[12.5px] font-medium text-[#ECECEF]">
              Drop to open clip
            </span>
          </div>
        )}

        {/* Floating status pills */}
        {media && preview && !preview.ready && !previewError && (
          <div className="absolute top-3 right-3 px-2.5 py-1 rounded bg-[#202023]/92 border border-[#34343B] flex items-center gap-2 text-[11.5px] text-[#9C9CA6] shadow-lg">
            <Loader2 className="w-3.5 h-3.5 text-[#2D8CFF] animate-spin" />
            <span>{preview.statusMessage || "Preparing smooth preview…"}</span>
          </div>
        )}

        {media && preview && previewError && (
          <div className="absolute top-3 right-3 px-2.5 py-1 rounded bg-[#E5484D]/15 border border-[#E5484D]/40 text-[11.5px] text-[#ECECEF] shadow-lg">
            Preview fallback active: {previewError}
          </div>
        )}

        {media && soloTrackLabel && (
          <div className="absolute top-3 left-3 px-2 py-1 rounded bg-[#202023]/92 border border-[#2D8CFF]/50 flex items-center gap-1.5 text-[11.5px] text-[#ECECEF] shadow-lg">
            <Headphones className="w-3.5 h-3.5 text-[#2D8CFF]" />
            <span>Solo: {soloTrackLabel}</span>
            <button
              type="button"
              onClick={onClearSoloAudio}
              className="ml-1 text-[#9C9CA6] hover:text-[#ECECEF] cursor-pointer"
              title="Stop solo audition"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>

      {/* Compact Crop Toolbar (shown when Crop Mode is toggled on) */}
      {media && cropMode && (
        <div className="shrink-0 px-3 py-1.5 bg-[#202023] border-t border-[#34343B] flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-1 flex-wrap">
            <span className="text-[#9C9CA6] mr-1">Aspect</span>
            {ASPECT_OPTIONS.map((opt) => {
              const active = !matchedOutputLabel && cropAspect === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleAspectSelect(opt.id)}
                  className={`h-6 px-2 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-[#2D8CFF] text-white"
                      : "bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] border border-[#34343B]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
            {matchedOutputLabel && (
              <span
                className="ml-1 h-6 px-2 rounded bg-[#2D8CFF]/15 border border-[#2D8CFF]/40 text-[#7AB8FF] text-[11px] font-medium inline-flex items-center font-mono tabular-nums"
                title="Crop box aspect ratio is locked to your custom output resolution"
              >
                Matched to output ({matchedOutputLabel})
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {(["x", "y", "width", "height"] as const).map((field) => {
              const label =
                field === "width" ? "W" : field === "height" ? "H" : field.toUpperCase();
              return (
                <label key={field} className="flex items-center gap-1">
                  <span className="text-[#6C6C76] font-mono text-[10.5px]">
                    {label}
                  </span>
                  <NumberField
                    min={field === "width" || field === "height" ? 2 : 0}
                    max={field === "x" || field === "width" ? cropWidth : cropHeight}
                    value={effectiveCrop[field]}
                    onCommit={(val) => handleCropNumericChange(field, val)}
                    aria-label={`Crop ${label}`}
                    className="w-14 h-6 px-1.5 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[11px]"
                  />
                </label>
              );
            })}

            <button
              type="button"
              onClick={() => {
                onCropChange(null, {
                  clearMatchedAspect: true,
                  nextAspectPreset: "free",
                });
              }}
              className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-1 transition-colors cursor-pointer"
              title="Reset crop to full frame"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset</span>
            </button>
          </div>
        </div>
      )}

      {/* Transport Bar (wraps cleanly at narrow monitor widths when Batch Queue is open) */}
      <div className="shrink-0 min-h-10 px-2.5 py-1.5 bg-[#202023] border-t border-[#34343B] flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        {/* Left: Crop toggle & Trim quick set */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={!media}
            onClick={onToggleCropMode}
            className={`h-7 px-2 rounded text-[11.5px] font-medium flex items-center gap-1.5 border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              cropMode
                ? "bg-[#2D8CFF]/20 border-[#2D8CFF] text-[#ECECEF]"
                : crop
                  ? "bg-[#2A2A2F] border-[#2D8CFF]/50 text-[#ECECEF]"
                  : "bg-[#2A2A2F] border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF]"
            }`}
            title="Toggle visual crop tool"
          >
            <Crop className="w-3.5 h-3.5" />
            <span>{crop ? `Crop (${crop.width}×${crop.height})` : "Crop"}</span>
          </button>

          <button
            type="button"
            disabled={!media}
            onClick={onSetIn}
            className="h-7 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title="Set trim In point (I)"
          >
            Set in <span className="ml-1 font-mono text-[10px] text-[#6C6C76]">I</span>
          </button>

          <button
            type="button"
            disabled={!media}
            onClick={onSetOut}
            className="h-7 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title="Set trim Out point (O)"
          >
            Set out <span className="ml-1 font-mono text-[10px] text-[#6C6C76]">O</span>
          </button>

          <button
            type="button"
            disabled={!media || !canSplit}
            onClick={onSplitAtPlayhead}
            className="h-7 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11.5px] font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title="Split clip at playhead into batch queue (S)"
          >
            <Scissors className="w-3 h-3 text-[#9C9CA6]" />
            <span>Split</span>
            <span className="ml-0.5 font-mono text-[10px] text-[#6C6C76]">S</span>
          </button>
        </div>

        {/* Center: Playback & frame-step transport */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!media}
            onClick={() => onJumpSeconds(-1)}
            className="h-7 px-1.5 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-0.5 text-[11px] font-mono tabular-nums cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            title="Jump back 1 second (Shift+Left)"
          >
            <SkipBack className="w-3.5 h-3.5" />
            <span>1s</span>
          </button>

          <button
            type="button"
            disabled={!media}
            onClick={() => onStepFrame(-1)}
            className="h-7 px-1.5 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center text-[11px] font-mono tabular-nums cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            title="Previous frame (, or Left Arrow)"
          >
            <ChevronLeft className="w-4 h-4" />
            <span>1f</span>
          </button>

          <button
            type="button"
            disabled={!media || !preview?.ready}
            onClick={onTogglePlay}
            className="h-7 w-9 rounded bg-[#2A2A2F] hover:bg-[#34343B] border border-[#34343B] text-[#ECECEF] flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title="Play / Pause (Space)"
            aria-label={playing ? "Pause" : "Play"}
          >
            {playing ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            )}
          </button>

          <button
            type="button"
            disabled={!media}
            onClick={() => onStepFrame(1)}
            className="h-7 px-1.5 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center text-[11px] font-mono tabular-nums cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            title="Next frame (. or Right Arrow)"
          >
            <span>1f</span>
            <ChevronRight className="w-4 h-4" />
          </button>

          <button
            type="button"
            disabled={!media}
            onClick={() => onJumpSeconds(1)}
            className="h-7 px-1.5 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-0.5 text-[11px] font-mono tabular-nums cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            title="Jump forward 1 second (Shift+Right)"
          >
            <span>1s</span>
            <SkipForward className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            disabled={!media}
            onClick={onToggleLoop}
            className={`ml-1 h-7 w-7 rounded flex items-center justify-center border transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              loopTrimRange
                ? "bg-[#2D8CFF]/20 border-[#2D8CFF] text-[#2D8CFF]"
                : "bg-transparent border-transparent text-[#9C9CA6] hover:bg-[#2A2A2F] hover:text-[#ECECEF]"
            }`}
            title="Loop trimmed range"
            aria-label="Loop trimmed range"
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Right: Shuttle speed & tabular playhead timecode */}
        <div className="flex items-center gap-2 shrink-0">
          {shuttleRate !== 0 && (
            <span className="px-1.5 py-0.5 rounded bg-[#2D8CFF]/15 border border-[#2D8CFF]/40 text-[#7AB8FF] font-mono tabular-nums text-[10.5px]">
              {shuttleRate > 0 ? `${shuttleRate}×` : `${shuttleRate}×`}
            </span>
          )}
          <div className="font-mono tabular-nums text-[12px]">
            <span className="text-[#ECECEF]">{formatTimecode(currentTime)}</span>
            <span className="text-[#6C6C76] mx-1">/</span>
            <span className="text-[#9C9CA6]">{formatTimecode(duration)}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
