import type { PreviewAudio } from "../lib/previewAudio";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  Repeat,
  Scissors,
  SkipBack,
  SkipForward,
  ZoomIn,
} from "lucide-react";
import {
  describeSpeed,
  effectiveSpeed,
  formatTimecode,
  parseTimecode,
  slideTrimRange,
  snapToFrameStart,
} from "../lib/format";
import { maxTimelineZoom, rulerTicks, zoomAtPosition } from "../lib/timeline";
import { createStripLoader, type LoadedStrip, type StripWindow } from "../lib/zoomStrip";
import { Button, IconButton } from "./controls";
import { PreviewVolume } from "./PreviewVolume";

interface TrimTimelineProps {
  previewAudio: PreviewAudio;
  onTogglePreviewMute: () => void;
  onPreviewVolumeChange: (level: number, dragStart?: number) => void;
  duration: number;
  frameDuration: number;
  currentTime: number;
  trimIn: number;
  trimOut: number;
  filmstripUrl: string | null;
  zoom: number;
  disabled: boolean;
  playing: boolean;
  canPlay: boolean;
  canSplit: boolean;
  speed?: number;
  shuttleRate: number;
  loopTrimRange: boolean;
  onTogglePlay: () => void;
  onStepFrame: (deltaFrames: number) => void;
  onJumpSeconds: (deltaSec: number) => void;
  onToggleLoop: () => void;
  onSetIn: () => void;
  onSetOut: () => void;
  onSplitAtPlayhead: () => void;
  onZoomChange: (nextZoom: number) => void;
  onTrackWidthChange?: (widthPx: number) => void;
  onSeek: (time: number) => void;
  onEditDrag: (active: boolean) => void;
  onTrimChange: (nextIn: number, nextOut: number | null) => void;
  onResetTrim: () => void;
}

/** Room beside the track for the handles, which sit outside the kept range. */
const TRACK_PADDING_PX = 16;
/** Narrower than this, the kept length no longer fits inside its bar. */
const MIN_LABEL_WIDTH_PX = 64;

/** Compact spacing and speed label leave room for hours at the default width. */
const ONE_ROW_MIN_PX = 984;
/** Narrower than this, two rows need shorter labels to keep the trim controls centred. */
const FULL_LABELS_MIN_PX = 700;

/** Wait for zooming or scrolling to settle before asking for sharper tiles. */
const STRIP_DEBOUNCE_MS = 160;

type DragTarget = "in" | "out" | "playhead";

export function TrimTimeline({
  duration,
  frameDuration,
  currentTime,
  trimIn,
  trimOut,
  filmstripUrl,
  zoom,
  disabled,
  playing,
  canPlay,
  previewAudio,
  onTogglePreviewMute,
  onPreviewVolumeChange,
  canSplit,
  speed = 1,
  shuttleRate,
  loopTrimRange,
  onTogglePlay,
  onStepFrame,
  onJumpSeconds,
  onToggleLoop,
  onSetIn,
  onSetOut,
  onSplitAtPlayhead,
  onZoomChange,
  onTrackWidthChange,
  onSeek,
  onEditDrag,
  onTrimChange,
  onResetTrim,
}: TrimTimelineProps) {
  const fps = frameDuration > 0 ? 1 / frameDuration : 60;
  const timelineTimecode = useCallback(
    (time: number) => disabled || duration <= 0 ? "00:00:00" : formatTimecode(time, fps, duration),
    [disabled, duration, fps]
  );
  const [inDraft, setInDraft] = useState(timelineTimecode(trimIn));
  const [outDraft, setOutDraft] = useState(timelineTimecode(trimOut));
  const [editingField, setEditingField] = useState<"in" | "out" | null>(null);
  const skipNextBlurRef = useRef(false);
  const [zoomedStrip, setZoomedStrip] = useState<LoadedStrip | null>(null);
  const [loadingStrip, setLoadingStrip] = useState<StripWindow | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const maxZoom = maxTimelineZoom(duration, frameDuration);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [isSliding, setIsSliding] = useState(false);
  const slideRef = useRef<{
    pointerId: number;
    downX: number;
    downY: number;
    clientX: number;
    moved: boolean;
    startIn: number;
    startOut: number;
    startPlayhead: number;
    anchorTime: number | null;
    timer: number;
  } | null>(null);
  const finishSlide = useCallback(() => {
    const slide = slideRef.current;
    if (!slide) return;
    slideRef.current = null;
    window.clearTimeout(slide.timer);
    if (slide.anchorTime !== null) {
      onEditDrag(false);
      setIsSliding(false);
    }
  }, [onEditDrag]);

  useLayoutEffect(() => finishSlide, [finishSlide, disabled, duration]);

  const dragRef = useRef<{ target: DragTarget; offsetPx: number } | null>(null);
  useEffect(() => () => {
    if (dragRef.current) onEditDrag(false);
  }, [onEditDrag]);
  const stripTimerRef = useRef<number | null>(null);
  const [stripLoader] = useState(() =>
    createStripLoader({ onLoading: setLoadingStrip, onLoaded: setZoomedStrip })
  );

  // Runs once a strip is replaced, removed or unmounted, so never while it shows.
  const zoomedStripUrl = zoomedStrip?.url;
  useEffect(() => {
    if (zoomedStripUrl) return () => URL.revokeObjectURL(zoomedStripUrl);
  }, [zoomedStripUrl]);

  // Another clip's tiles must not stay on the track, nor keep rendering.
  useLayoutEffect(() => () => {
    stripLoader.cancel();
    setZoomedStrip(null);
  }, [filmstripUrl, stripLoader]);
  const pendingAnchorRef = useRef<{
    anchorTime: number;
    pointerOffsetPx: number;
  } | null>(null);

  // Sync formatted drafts whenever trim changes externally
  useEffect(() => {
    if (editingField !== "in") {
      setInDraft(timelineTimecode(trimIn));
    }
  }, [trimIn, editingField, timelineTimecode]);

  useEffect(() => {
    if (editingField !== "out") {
      setOutDraft(timelineTimecode(trimOut));
    }
  }, [trimOut, editingField, timelineTimecode]);

  const safeDuration = Math.max(duration, 0.001);
  const minGap = Math.max(frameDuration, 0.04);

  const pct = (sec: number) =>
    Math.max(0, Math.min(100, (sec / safeDuration) * 100));

  const timeFromClientX = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el || duration <= 0) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * duration;
    },
    [duration]
  );

  // Schedule debounced zoomed filmstrip refresh for visible viewport window
  const scheduleZoomedStripUpdate = useCallback(() => {
    if (stripTimerRef.current !== null) {
      window.clearTimeout(stripTimerRef.current);
      stripTimerRef.current = null;
    }
    // The view moved, so whatever is still rendering is already stale.
    stripLoader.cancel();

    if (zoom <= 1.05 || !filmstripUrl || duration <= 0) {
      setZoomedStrip(null);
      return;
    }

    stripTimerRef.current = window.setTimeout(() => {
      stripTimerRef.current = null;
      const scrollEl = scrollRef.current;
      const trackEl = trackRef.current;
      if (!scrollEl || !trackEl) return;

      const scrollRect = scrollEl.getBoundingClientRect();
      const trackRect = trackEl.getBoundingClientRect();
      if (trackRect.width <= 0) return;

      const visLeftPx = Math.max(0, scrollRect.left - trackRect.left);
      const visRightPx = Math.min(trackRect.width, scrollRect.right - trackRect.left);
      const viewStart = Math.max(
        0,
        Math.min(duration, (visLeftPx / trackRect.width) * duration)
      );
      const viewEnd = Math.max(
        viewStart,
        Math.min(duration, (visRightPx / trackRect.width) * duration)
      );

      if (viewEnd - viewStart <= 0.02) {
        return;
      }

      void stripLoader.load(filmstripUrl, { start: viewStart, end: viewEnd });
    }, STRIP_DEBOUNCE_MS);
  }, [zoom, filmstripUrl, duration, stripLoader]);

  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const prevZoomRef = useRef(zoom);

  // Keep pointer time (wheel zoom) or playhead (keyboard/slider zoom) anchored across zoom changes
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    const zoomChanged = prevZoomRef.current !== zoom;
    prevZoomRef.current = zoom;

    if (scrollEl && trackEl && duration > 0) {
      if (anchor) {
        pendingAnchorRef.current = null;
        const trackWidth = trackEl.offsetWidth;
        const trackOffsetLeft = trackEl.offsetLeft;
        const desiredScrollLeft =
          trackOffsetLeft +
          (anchor.anchorTime / duration) * trackWidth -
          anchor.pointerOffsetPx;
        scrollEl.scrollLeft = Math.max(0, desiredScrollLeft);
      } else if (zoomChanged) {
        const trackWidth = trackEl.offsetWidth;
        const trackOffsetLeft = trackEl.offsetLeft;
        const playheadX =
          trackOffsetLeft + (currentTimeRef.current / duration) * trackWidth;
        const desiredScrollLeft = playheadX - scrollEl.clientWidth / 2;
        scrollEl.scrollLeft = Math.max(0, desiredScrollLeft);
      }
      setScrollLeft(scrollEl.scrollLeft);
    }
    scheduleZoomedStripUpdate();
  }, [zoom, duration, scheduleZoomedStripUpdate]);

  // Know the width before the first paint, so the controls do not jump.
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    if (scrollEl) setViewportWidth(scrollEl.clientWidth - TRACK_PADDING_PX * 2);
  }, []);

  useLayoutEffect(() => {
    onTrackWidthChange?.(viewportWidth * zoom);
  }, [viewportWidth, zoom, onTrackWidthChange]);

  // Refresh zoomed filmstrip on container resize or clip change
  useEffect(() => {
    scheduleZoomedStripUpdate();
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const observer = new ResizeObserver(() => {
      setViewportWidth(scrollEl.clientWidth - TRACK_PADDING_PX * 2);
      scheduleZoomedStripUpdate();
    });
    observer.observe(scrollEl);
    return () => {
      observer.disconnect();
      if (stripTimerRef.current !== null) {
        window.clearTimeout(stripTimerRef.current);
        stripTimerRef.current = null;
      }
    };
  }, [scheduleZoomedStripUpdate]);

  // Premiere-style wheel zoom (Option/Alt + Scroll or Cmd/Ctrl + Scroll)
  // Keep unrounded zoom in a ref so 1px trackpad deltas accumulate smoothly from 1×.
  const zoomRef = useRef(zoom);
  if (Math.abs(zoomRef.current - zoom) > 0.015) {
    zoomRef.current = zoom;
  }
  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;

  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    const handleWheel = (e: WheelEvent) => {
      if (disabled || duration <= 0) return;
      if (!(e.altKey || e.metaKey || e.ctrlKey)) return;
      if (e.deltaY === 0) return;

      e.preventDefault();
      const scrollRect = scrollEl.getBoundingClientRect();
      const pointerOffsetPx = e.clientX - scrollRect.left;
      const anchorTime = timeFromClientX(e.clientX);

      const deltaPx =
        e.deltaMode === 1
          ? e.deltaY * 16
          : e.deltaMode === 2
            ? e.deltaY * 100
            : e.deltaY;
      const clampedDelta = Math.max(-160, Math.min(160, deltaPx));
      const factor = Math.exp(-clampedDelta * 0.0045);
      const exactNext = Math.max(1, Math.min(maxZoom, zoomRef.current * factor));
      const snappedExact = exactNext < 1.005 && clampedDelta > 0 ? 1 : exactNext;
      zoomRef.current = snappedExact;

      const published = Number(snappedExact.toFixed(2));
      const nextZoom = published < 1.01 && clampedDelta > 0 ? 1 : published;

      pendingAnchorRef.current = { anchorTime, pointerOffsetPx };
      onZoomChangeRef.current(nextZoom);
    };

    scrollEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      scrollEl.removeEventListener("wheel", handleWheel);
    };
  }, [disabled, duration, maxZoom, timeFromClientX]);

  const applyDragAt = (clientX: number) => {
    const drag = dragRef.current;
    if (!drag || disabled || duration <= 0) return;
    const { target, offsetPx } = drag;
    const t = timeFromClientX(clientX + offsetPx);

    if (target === "playhead") {
      onSeek(t);
      return;
    }

    if (target === "in") {
      const snapped = snapToFrameStart(t, fps);
      const maxIn = snapToFrameStart(Math.max(0, trimOut - minGap), fps);
      const clampedIn = Math.max(0, Math.min(maxIn, snapped));
      onTrimChange(clampedIn, trimOut >= duration - 1e-4 ? null : trimOut);
      onSeek(clampedIn);
      return;
    }

    if (target === "out") {
      if (t >= duration - frameDuration * 0.5) {
        onTrimChange(trimIn, null);
        onSeek(duration);
        return;
      }
      const snapped = snapToFrameStart(t, fps);
      const minOut = Math.min(
        duration,
        Math.ceil((trimIn + minGap) * fps - 1e-4) / fps
      );
      const clampedOut = Math.min(duration, Math.max(minOut, snapped));
      onTrimChange(trimIn, clampedOut >= duration - 1e-4 ? null : clampedOut);
      onSeek(clampedOut);
    }
  };

  const isTrimmed = duration > 0 && (trimIn > 0.005 || trimOut < duration - 0.005);
  const canSlide = isTrimmed && !disabled;
  const startSlide = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSlide || dragRef.current || slideRef.current || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const { pointerId, clientX, clientY } = e;
    e.currentTarget.setPointerCapture(pointerId);
    slideRef.current = {
      pointerId,
      downX: clientX,
      downY: clientY,
      clientX,
      moved: false,
      startIn: trimIn,
      startOut: trimOut,
      startPlayhead: currentTime,
      anchorTime: null,
      timer: window.setTimeout(() => {
        const slide = slideRef.current;
        if (!slide) return;
        slide.anchorTime = timeFromClientX(slide.clientX);
        onEditDrag(true);
        setIsSliding(true);
      }, 110),
    };
  };

  const moveSlide = (e: React.PointerEvent<HTMLDivElement>) => {
    const slide = slideRef.current;
    if (!slide || slide.pointerId !== e.pointerId) return;
    slide.clientX = e.clientX;
    if (slide.anchorTime === null) {
      slide.moved ||= Math.hypot(e.clientX - slide.downX, e.clientY - slide.downY) > 5;
      return;
    }
    const delta = timeFromClientX(e.clientX) - slide.anchorTime;
    const { nextIn, nextOut } = slideTrimRange(slide.startIn, slide.startOut, delta, duration, fps);
    onTrimChange(nextIn, nextOut);
    const shifted = slide.startPlayhead + (nextIn - slide.startIn);
    onSeek(Math.max(nextIn, Math.min(nextOut ?? duration, shifted)));
  };

  const endSlide = (e: React.PointerEvent<HTMLDivElement>) => {
    const slide = slideRef.current;
    if (!slide || slide.pointerId !== e.pointerId) return;
    finishSlide();
    if (
      e.type === "pointerup" && slide.anchorTime === null && !slide.moved &&
      Math.hypot(e.clientX - slide.downX, e.clientY - slide.downY) <= 5
    ) {
      onSeek(timeFromClientX(e.clientX));
    }
  };

  const startDrag = (
    e: React.PointerEvent<HTMLElement>,
    target: DragTarget
  ) => {
    if (disabled || duration <= 0 || slideRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (target === "playhead") {
      dragRef.current = { target, offsetPx: 0 };
      applyDragAt(e.clientX);
    } else {
      // The grip sits outside the trim boundary. Grabbing its centre must
      // not move the boundary by several frames before the first drag.
      const grip = e.currentTarget.getBoundingClientRect();
      const edge = target === "in" ? grip.right : grip.left;
      dragRef.current = { target, offsetPx: edge - e.clientX };
      onEditDrag(true);
      onSeek(target === "in" ? trimIn : trimOut);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragRef.current) return;
    applyDragAt(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragRef.current) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (dragRef.current.target !== "playhead") onEditDrag(false);
    dragRef.current = null;
  };

  const nudge = (which: "in" | "out", frames: number) => {
    const target = (which === "in" ? trimIn : trimOut) + frames / fps;
    if (which === "in") {
      const nextIn = Math.max(0, Math.min(trimOut - minGap, target));
      const snapped = snapToFrameStart(nextIn, fps);
      onTrimChange(snapped, trimOut >= duration - 1e-4 ? null : trimOut);
      onSeek(snapped);
    } else {
      const nextOut = Math.min(duration, Math.max(trimIn + minGap, target));
      const snapped =
        nextOut >= duration - 1e-4 ? duration : snapToFrameStart(nextOut, fps);
      onTrimChange(trimIn, snapped >= duration - 1e-4 ? null : snapped);
      onSeek(snapped);
    }
  };

  // An untouched timecode keeps the exact time, which can lie between two frames.
  const parseDraft = (draft: string, committed: number) =>
    draft === timelineTimecode(committed) ? committed : parseTimecode(draft, fps);

  const commitIn = () => {
    setEditingField(null);
    const parsed = parseDraft(inDraft, trimIn);
    if (parsed === null || duration <= 0) {
      setInDraft(timelineTimecode(trimIn));
      return;
    }
    const clamped = Math.max(0, Math.min(trimOut - minGap, parsed));
    onTrimChange(clamped, trimOut >= duration - 1e-4 ? null : trimOut);
    onSeek(clamped);
    setInDraft(timelineTimecode(clamped));
  };

  const commitOut = () => {
    setEditingField(null);
    const parsed = parseDraft(outDraft, trimOut);
    if (parsed === null || duration <= 0) {
      setOutDraft(timelineTimecode(trimOut));
      return;
    }
    const clamped = Math.min(duration, Math.max(trimIn + minGap, parsed));
    onTrimChange(trimIn, clamped >= duration - 1e-4 ? null : clamped);
    onSeek(clamped);
    setOutDraft(timelineTimecode(clamped));
  };

  const ticks = useMemo(
    () => rulerTicks(duration, zoom, viewportWidth, scrollLeft, fps),
    [duration, zoom, viewportWidth, scrollLeft, fps]
  );

  const trimDuration = Math.max(0, trimOut - trimIn);
  const speedFactor = effectiveSpeed(speed);
  const speedLabel = describeSpeed(speedFactor);
  const exportedDuration = trimDuration / speedFactor;
  const rangeLabel = speedLabel
    ? `${timelineTimecode(exportedDuration)} (${speedLabel})`
    : timelineTimecode(trimDuration);

  // The timeline spans both the monitor and the queue.
  const isLongClip = duration >= 3600;
  const timelineWidth = viewportWidth + TRACK_PADDING_PX * 2;
  const oneRow = timelineWidth >= ONE_ROW_MIN_PX;
  const shortLabels = oneRow || isLongClip || timelineWidth < FULL_LABELS_MIN_PX;
  // Equal outer columns keep the middle one on the centre line of the timeline.
  const centredRow =
    "grid grid-cols-[minmax(max-content,1fr)_auto_minmax(max-content,1fr)] items-center gap-x-2";

  const keptWidthPx =
    ((pct(trimOut) - pct(trimIn)) / 100) * viewportWidth * zoom;
  const minLabelWidth =
    (isLongClip || exportedDuration >= 3600 ? 92 : MIN_LABEL_WIDTH_PX) +
    (speedLabel ? 44 : 0);
  const labelFits = keptWidthPx >= minLabelWidth;
  // Beside a narrow range, put the length on whichever side has more room.
  const labelOnLeft = pct(trimOut) > 80;

  const timeField = (
    field: "in" | "out",
    draft: string,
    setDraft: (next: string) => void,
    committed: number,
    commit: () => void
  ) => (
    <input
      type="text"
      disabled={disabled}
      value={draft}
      aria-label={field === "in" ? "Start time" : "End time"}
      onFocus={() => setEditingField(field)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (skipNextBlurRef.current) {
          skipNextBlurRef.current = false;
          return;
        }
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          skipNextBlurRef.current = true;
          setEditingField(null);
          setDraft(timelineTimecode(committed));
          e.currentTarget.blur();
        }
      }}
      className={`well shrink-0 rounded-l-none ${isLongClip ? "w-28 px-1.5" : "w-24 px-2"}`}
    />
  );

  const handle = (which: "in" | "out") => {
    const time = which === "in" ? trimIn : trimOut;
    return (
      <div
        role="slider"
        aria-label={which === "in" ? "Start of kept part" : "End of kept part"}
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={time}
        aria-valuetext={timelineTimecode(time)}
        tabIndex={disabled ? -1 : 0}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          e.stopPropagation();
          const frames = (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 10 : 1);
          nudge(which, frames);
        }}
        onPointerDown={(e) => startDrag(e, which)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={handlePointerUp}
        style={{ left: `${pct(time)}%` }}
        className={`absolute inset-y-0 w-3 bg-marker hover:bg-marker-hover flex items-center justify-center cursor-ew-resize z-30 ${
          which === "in" ? "-translate-x-full rounded-l" : "rounded-r"
        }`}
        title={which === "in" ? "Drag to set the start" : "Drag to set the end"}
      >
        <div className="w-0.5 h-5 bg-marker-ink/70 rounded-full" />
      </div>
    );
  };

  return (
    <section className="shrink-0 mt-0.5 bg-panel">
      {/* One row: playback left, trimming right. Two rows: both centred, sliders right. */}
      <div
        className={`px-3 py-2 ${
          oneRow ? "flex items-center justify-between" : "grid gap-y-2"
        }`}
      >
        <div className={oneRow ? "flex items-center gap-2" : centredRow}>
          <span
            className={`${isLongClip ? "min-w-32" : "min-w-24"} text-readout font-medium ${
              disabled ? "text-ink-3" : "text-ink"
            }`}
            aria-label="Playhead position"
          >
            {timelineTimecode(currentTime)}
          </span>

          {/* When centred, the padding offsets Repeat so that Play is in the middle. */}
          <div
            className={`flex items-center gap-0.5 ${oneRow ? "" : "pl-7.5"}`}
          >
            <IconButton
              label="Back 1 second"
              title="Back 1 second (Shift+Left)"
              disabled={disabled}
              onClick={() => onJumpSeconds(-1)}
            >
              <SkipBack className="w-4 h-4" />
            </IconButton>
            <IconButton
              label="Previous frame"
              title="Previous frame (Left)"
              disabled={disabled}
              onClick={() => onStepFrame(-1)}
            >
              <ChevronLeft className="w-4 h-4" />
            </IconButton>
            <IconButton
              label={playing ? "Pause" : "Play"}
              title={playing ? "Pause (Space)" : "Play (Space)"}
              variant="default"
              className="w-10! mx-0.5"
              disabled={disabled || !canPlay}
              onClick={onTogglePlay}
            >
              {playing ? (
                <Pause className="w-4 h-4 fill-current" />
              ) : (
                <Play className="w-4 h-4 fill-current" />
              )}
            </IconButton>
            <IconButton
              label="Next frame"
              title="Next frame (Right)"
              disabled={disabled}
              onClick={() => onStepFrame(1)}
            >
              <ChevronRight className="w-4 h-4" />
            </IconButton>
            <IconButton
              label="Forward 1 second"
              title="Forward 1 second (Shift+Right)"
              disabled={disabled}
              onClick={() => onJumpSeconds(1)}
            >
              <SkipForward className="w-4 h-4" />
            </IconButton>
            <IconButton
              label="Repeat the kept part"
              pressed={loopTrimRange}
              disabled={disabled}
              onClick={onToggleLoop}
            >
              <Repeat className="w-4 h-4" />
            </IconButton>
          </div>

          <div
            className={`flex items-center gap-1 ${
              oneRow ? "-ml-1" : "flex-row-reverse"
            }`}
          >
            <PreviewVolume
              audio={previewAudio}
              disabled={disabled}
              onToggleMute={onTogglePreviewMute}
              onVolumeChange={onPreviewVolumeChange}
            />
            {shuttleRate !== 0 && (
              <span className="text-note text-ink-2 whitespace-nowrap">
                {shuttleRate}×{!oneRow && " speed"}
              </span>
            )}
          </div>
        </div>

        <div className={oneRow ? "flex items-center gap-2" : centredRow}>
          <div
            className={`col-start-2 flex items-center gap-1.5 ${
              oneRow ? "[&_button]:px-1.5" : ""
            }`}
          >
            <div className="flex">
              <Button
                disabled={disabled}
                aria-label="Set in"
                onClick={onSetIn}
                className="rounded-r-none"
                title="Start at the playhead (I)"
              >
                {shortLabels ? "In" : "Set in"}
              </Button>
              {timeField("in", inDraft, setInDraft, trimIn, commitIn)}
            </div>
            <div className="flex">
              <Button
                disabled={disabled}
                aria-label="Set out"
                onClick={onSetOut}
                className="rounded-r-none"
                title="End at the playhead (O)"
              >
                {shortLabels ? "Out" : "Set out"}
              </Button>
              {timeField("out", outDraft, setOutDraft, trimOut, commitOut)}
            </div>
            <Button
              variant="quiet"
              disabled={disabled || !isTrimmed}
              onClick={onResetTrim}
              title="Keep the whole clip"
            >
              Reset
            </Button>
            <Button
              disabled={disabled || !canSplit}
              onClick={onSplitAtPlayhead}
              title="Split at the playhead and queue both parts (S)"
            >
              <Scissors className="w-4 h-4 text-ink-2" />
              Split
            </Button>
          </div>
          <label
            className="flex items-center gap-1.5 justify-self-end"
            title="Timeline zoom (+ and −)"
          >
            <ZoomIn aria-hidden="true" className="w-4 h-4 text-ink-2" />
            <input
              type="range"
              min={0}
              max={100}
              disabled={disabled}
              value={Math.log(zoom) / Math.log(maxZoom) * 100}
              onChange={(e) => onZoomChange(zoomAtPosition(e.target.valueAsNumber, maxZoom))}
              onKeyDown={(e) => {
                if (e.key.startsWith("Arrow")) e.stopPropagation();
              }}
              className="slider w-16"
              aria-label="Timeline zoom"
              aria-valuetext={`${zoom}×`}
            />
          </label>
        </div>
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => {
          setScrollLeft(e.currentTarget.scrollLeft);
          scheduleZoomedStripUpdate();
        }}
        className="relative overflow-x-auto pt-1 pb-3 bg-stage"
        style={{ paddingInline: TRACK_PADDING_PX }}
      >
        <div
          ref={trackRef}
          className={`relative select-none ${disabled ? "opacity-40" : "cursor-pointer"}`}
          style={{ width: `${zoom * 100}%`, minWidth: "100%" }}
          onPointerDown={(e) => startDrag(e, "playhead")}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={handlePointerUp}
        >
          {/* Ruler */}
          <div className="relative h-6">
            {ticks.map((tick) => (
              <div
                key={tick.time}
                className="absolute bottom-0 h-1 w-px bg-ink-3 pointer-events-none"
                style={{ left: tick.left }}
              >
                <span
                  className={`absolute bottom-1 text-note text-ink-3 whitespace-nowrap ${
                    tick.time === 0
                      ? "left-0"
                      : tick.alignEnd
                        ? "right-0"
                        : "left-0 -translate-x-1/2"
                  }`}
                >
                  {tick.label}
                </span>
              </div>
            ))}
          </div>

          <div className="relative">
            {/* The bar shows which part is kept and how long it is. */}
            <div className="relative h-4.5">
              {duration > 0 && (
                <div
                  onPointerDown={startSlide}
                  onPointerMove={moveSlide}
                  onPointerUp={endSlide}
                  onPointerCancel={endSlide}
                  onLostPointerCapture={endSlide}
                  title={canSlide ? "Hold and drag to move the kept range" : undefined}
                  role={canSlide ? "group" : undefined}
                  aria-label={canSlide ? "Move the kept range" : undefined}
                  className={`absolute inset-y-0 flex items-center justify-center ${
                    isSliding ? "bg-marker-hover cursor-grabbing" : "bg-marker"
                  } ${canSlide ? "touch-none" : ""} ${canSlide && !isSliding ? "cursor-grab" : ""}`}
                  style={{
                    left: `${pct(trimIn)}%`,
                    width: `${Math.max(0, pct(trimOut) - pct(trimIn))}%`,
                  }}
                >
                  <span
                    className={
                      labelFits
                        ? "text-note font-semibold text-marker-ink whitespace-nowrap"
                        : `absolute pointer-events-none text-note font-semibold text-ink whitespace-nowrap ${
                            labelOnLeft ? "right-full mr-4.5" : "left-full ml-4.5"
                          }`
                    }
                  >
                    {rangeLabel}
                  </span>
                </div>
              )}
            </div>

            <div
              className="relative h-18 bg-panel overflow-hidden"
              aria-busy={loadingStrip !== null}
            >
              {filmstripUrl && (
                <div
                  className="absolute inset-0"
                  style={{
                    backgroundImage: `url("${filmstripUrl}")`,
                    backgroundRepeat: "no-repeat",
                    backgroundSize: "100% 100%",
                  }}
                />
              )}

              {/* Sharper tiles for the visible part while zoomed in */}
              {zoomedStrip && duration > 0 && (
                <div
                  className="absolute inset-y-0 pointer-events-none"
                  style={{
                    left: `${(zoomedStrip.start / duration) * 100}%`,
                    width: `${((zoomedStrip.end - zoomedStrip.start) / duration) * 100}%`,
                    backgroundImage: `url("${zoomedStrip.url}")`,
                    backgroundRepeat: "no-repeat",
                    backgroundSize: "100% 100%",
                  }}
                />
              )}

              {loadingStrip && duration > 0 && (
                <div
                  className="strip-loading absolute inset-y-0 overflow-hidden pointer-events-none"
                  style={{
                    left: `${(loadingStrip.start / duration) * 100}%`,
                    width: `${((loadingStrip.end - loadingStrip.start) / duration) * 100}%`,
                  }}
                />
              )}

              <div
                className="absolute inset-y-0 left-0 bg-stage/80 pointer-events-none"
                style={{ width: `${pct(trimIn)}%` }}
              />
              <div
                className="absolute inset-y-0 right-0 bg-stage/80 pointer-events-none"
                style={{ width: `${100 - pct(trimOut)}%` }}
              />
              <div
                className="absolute bottom-0 h-0.5 bg-marker pointer-events-none"
                style={{
                  left: `${pct(trimIn)}%`,
                  width: `${Math.max(0, pct(trimOut) - pct(trimIn))}%`,
                }}
              />
            </div>

            {duration > 0 && (
              <>
                {handle("in")}
                {handle("out")}
              </>
            )}
          </div>

          {/* Playhead: white with a dark edge, readable on footage and on yellow */}
          {duration > 0 && (
            <div
              className="absolute top-4 bottom-0 z-20 -translate-x-1/2 flex flex-col items-center pointer-events-none"
              style={{ left: `${pct(currentTime)}%` }}
            >
              <div
                onPointerDown={(e) => startDrag(e, "playhead")}
                className="pointer-events-auto touch-none cursor-ew-resize w-2.5 h-2 shrink-0 bg-ink [clip-path:polygon(0_0,100%_0,50%_100%)]"
              />
              <div className="flex-1 w-0.5 -mt-0.5 bg-ink outline outline-black/60" />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
