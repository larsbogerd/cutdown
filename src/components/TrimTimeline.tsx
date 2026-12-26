import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RotateCcw, ZoomIn } from "lucide-react";
import {
  formatDurationCompactClock,
  formatTimecode,
  parseTimecode,
  snapToFrameStart,
} from "../lib/format";

interface TrimTimelineProps {
  duration: number;
  frameDuration: number;
  currentTime: number;
  trimIn: number;
  trimOut: number;
  filmstripUrl: string | null;
  zoom: number;
  disabled: boolean;
  onZoomChange: (nextZoom: number) => void;
  onSeek: (time: number) => void;
  onTrimChange: (nextIn: number, nextOut: number | null) => void;
  onResetTrim: () => void;
}

type DragTarget = "in" | "out" | "playhead";

interface ZoomedStripOverlay {
  start: number;
  end: number;
  url: string;
}

export function TrimTimeline({
  duration,
  frameDuration,
  currentTime,
  trimIn,
  trimOut,
  filmstripUrl,
  zoom,
  disabled,
  onZoomChange,
  onSeek,
  onTrimChange,
  onResetTrim,
}: TrimTimelineProps) {
  const [inDraft, setInDraft] = useState(formatTimecode(trimIn));
  const [outDraft, setOutDraft] = useState(formatTimecode(trimOut));
  const [editingField, setEditingField] = useState<"in" | "out" | null>(null);
  const [zoomedStrip, setZoomedStrip] = useState<ZoomedStripOverlay | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragTarget | null>(null);
  const stripTimerRef = useRef<number | null>(null);
  const pendingAnchorRef = useRef<{
    anchorTime: number;
    pointerOffsetPx: number;
  } | null>(null);

  // Sync formatted drafts whenever trim changes externally
  useEffect(() => {
    if (editingField !== "in") {
      setInDraft(formatTimecode(trimIn));
    }
  }, [trimIn, editingField]);

  useEffect(() => {
    if (editingField !== "out") {
      setOutDraft(formatTimecode(trimOut));
    }
  }, [trimOut, editingField]);

  const safeDuration = Math.max(duration, 0.001);
  const fps = frameDuration > 0 ? 1 / frameDuration : 60;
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

      const sep = filmstripUrl.includes("?") ? "&" : "?";
      const url = `${filmstripUrl}${sep}start=${viewStart.toFixed(3)}&end=${viewEnd.toFixed(3)}&tiles=16`;
      setZoomedStrip({ start: viewStart, end: viewEnd, url });
    }, 220);
  }, [zoom, filmstripUrl, duration]);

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
    }
    scheduleZoomedStripUpdate();
  }, [zoom, duration, scheduleZoomedStripUpdate]);

  // Refresh zoomed filmstrip on container resize or clip change
  useEffect(() => {
    scheduleZoomedStripUpdate();
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const observer = new ResizeObserver(() => {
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
      const exactNext = Math.max(1, Math.min(20, zoomRef.current * factor));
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
  }, [disabled, duration, timeFromClientX]);

  const applyDragAt = (clientX: number) => {
    const target = dragRef.current;
    if (!target || disabled || duration <= 0) return;
    const t = timeFromClientX(clientX);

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

  const startDrag = (
    e: React.PointerEvent<HTMLElement>,
    target: DragTarget
  ) => {
    if (disabled || duration <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = target;
    applyDragAt(e.clientX);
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
    dragRef.current = null;
  };

  const commitIn = () => {
    setEditingField(null);
    const parsed = parseTimecode(inDraft);
    if (parsed === null || duration <= 0) {
      setInDraft(formatTimecode(trimIn));
      return;
    }
    const clamped = Math.max(0, Math.min(trimOut - minGap, parsed));
    onTrimChange(clamped, trimOut >= duration - 1e-4 ? null : trimOut);
    onSeek(clamped);
    setInDraft(formatTimecode(clamped));
  };

  const commitOut = () => {
    setEditingField(null);
    const parsed = parseTimecode(outDraft);
    if (parsed === null || duration <= 0) {
      setOutDraft(formatTimecode(trimOut));
      return;
    }
    const clamped = Math.min(duration, Math.max(trimIn + minGap, parsed));
    onTrimChange(trimIn, clamped >= duration - 1e-4 ? null : clamped);
    onSeek(clamped);
    setOutDraft(formatTimecode(clamped));
  };

  // Compute crisp time ruler ticks
  const ticks = useMemo(() => {
    if (duration <= 0) return [];
    const targetTickCount = Math.max(6, Math.min(60, Math.round(10 * zoom)));
    const rawInterval = duration / targetTickCount;
    const niceSteps = [
      0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800,
    ];
    const step =
      niceSteps.find((s) => s >= rawInterval) ??
      Math.ceil(rawInterval / 600) * 600;
    const list: Array<{ time: number; leftPct: number; label: string }> = [];
    for (let t = 0; t <= duration + 0.0001; t += step) {
      const clampedT = Math.min(t, duration);
      list.push({
        time: clampedT,
        leftPct: (clampedT / duration) * 100,
        label:
          step < 1
            ? `${clampedT.toFixed(1)}s`
            : formatDurationCompactClock(clampedT),
      });
    }
    return list;
  }, [duration, zoom]);

  const trimDuration = Math.max(0, trimOut - trimIn);
  const isTrimmed = duration > 0 && (trimIn > 0.005 || trimOut < duration - 0.005);

  return (
    <section className="shrink-0 bg-[#202023] border-t border-[#34343B] flex flex-col">
      {/* Compact timecode + zoom header */}
      <div className="px-3 py-1.5 border-b border-[#34343B]/70 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5">
            <span className="text-[#9C9CA6]">In</span>
            <input
              type="text"
              disabled={disabled}
              value={inDraft}
              onFocus={() => setEditingField("in")}
              onChange={(e) => setInDraft(e.target.value)}
              onBlur={commitIn}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  setEditingField(null);
                  setInDraft(formatTimecode(trimIn));
                  e.currentTarget.blur();
                }
              }}
              className="w-[86px] h-6 px-1.5 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[11.5px] disabled:opacity-40"
            />
          </label>

          <div className="flex items-center gap-1.5">
            <span className="text-[#6C6C76]">Duration</span>
            <span className="font-mono tabular-nums text-[#ECECEF] px-1.5 py-0.5 rounded bg-[#18181A] border border-[#34343B]/70 text-[11.5px]">
              {formatTimecode(trimDuration)}
            </span>
          </div>

          <label className="flex items-center gap-1.5">
            <span className="text-[#9C9CA6]">Out</span>
            <input
              type="text"
              disabled={disabled}
              value={outDraft}
              onFocus={() => setEditingField("out")}
              onChange={(e) => setOutDraft(e.target.value)}
              onBlur={commitOut}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  setEditingField(null);
                  setOutDraft(formatTimecode(trimOut));
                  e.currentTarget.blur();
                }
              }}
              className="w-[86px] h-6 px-1.5 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[11.5px] disabled:opacity-40"
            />
          </label>
        </div>

        <div className="flex items-center gap-2.5">
          <div
            className="flex items-center gap-1.5"
            title="Timeline zoom (+ / -, or Alt/Option + Scroll)"
          >
            <ZoomIn className="w-3.5 h-3.5 text-[#6C6C76]" />
            <input
              type="range"
              min={1}
              max={20}
              step={0.5}
              disabled={disabled}
              value={zoom}
              onChange={(e) => onZoomChange(Number(e.target.value))}
              className="w-24 h-1.5 cursor-pointer disabled:opacity-40"
              aria-label="Timeline zoom"
            />
            <span className="w-9 text-right font-mono tabular-nums text-[11px] text-[#9C9CA6]">
              {zoom % 1 === 0 ? `${zoom}×` : `${zoom.toFixed(1)}×`}
            </span>
          </div>

          <button
            type="button"
            disabled={disabled || !isTrimmed}
            onClick={onResetTrim}
            className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-1 text-[11px] transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            title="Reset trim to full clip"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset trim</span>
          </button>
        </div>
      </div>

      {/* Scrollable zoomed timeline track */}
      <div
        ref={scrollRef}
        onScroll={scheduleZoomedStripUpdate}
        className="overflow-x-auto px-3 py-2.5 bg-[#18181A]"
      >
        <div
          ref={trackRef}
          className={`relative select-none ${disabled ? "opacity-40" : "cursor-pointer"}`}
          style={{ width: `${zoom * 100}%`, minWidth: "100%" }}
          onPointerDown={(e) => startDrag(e, "playhead")}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          {/* Ruler ticks */}
          <div className="relative h-5 mb-1 border-b border-[#34343B]/70">
            {ticks.map((tick) => {
              const labelAlign =
                tick.leftPct <= 2
                  ? "translate-x-0"
                  : tick.leftPct >= 98
                    ? "-translate-x-full"
                    : "-translate-x-1/2";
              return (
                <div
                  key={tick.time}
                  className="absolute top-0 bottom-0 flex flex-col justify-between pointer-events-none"
                  style={{ left: `${tick.leftPct}%` }}
                >
                  <span
                    className={`text-[9.5px] font-mono tabular-nums text-[#6C6C76] whitespace-nowrap leading-none ${labelAlign}`}
                  >
                    {tick.label}
                  </span>
                  <div className="w-px h-1.5 bg-[#34343B]" />
                </div>
              );
            })}
          </div>

          {/* Filmstrip lane + trim handles (outer wrapper allows unclipped handles at 0%/100%) */}
          <div className="relative h-12">
            <div className="absolute inset-0 rounded bg-[#202023] border border-[#34343B] overflow-hidden">
              {filmstripUrl ? (
                <div
                  className="absolute inset-0 opacity-85"
                  style={{
                    backgroundImage: `url("${filmstripUrl}")`,
                    backgroundRepeat: "no-repeat",
                    backgroundSize: "100% 100%",
                    backgroundPosition: "center",
                  }}
                />
              ) : (
                <div className="absolute inset-0 bg-[repeating-linear-gradient(90deg,#242429_0px,#242429_1px,transparent_1px,transparent_32px)]" />
              )}

              {/* Dynamic zoomed viewport filmstrip overlay */}
              {zoomedStrip && duration > 0 && (
                <div
                  className="absolute top-0 bottom-0 opacity-95 pointer-events-none"
                  style={{
                    left: `${(zoomedStrip.start / duration) * 100}%`,
                    width: `${((zoomedStrip.end - zoomedStrip.start) / duration) * 100}%`,
                    backgroundImage: `url("${zoomedStrip.url}")`,
                    backgroundRepeat: "no-repeat",
                    backgroundSize: "100% 100%",
                    backgroundPosition: "center",
                  }}
                />
              )}

              {/* Dimmed pre-In region */}
              <div
                className="absolute top-0 bottom-0 left-0 bg-[#0D0D0F]/75 pointer-events-none"
                style={{ width: `${pct(trimIn)}%` }}
              />

              {/* Dimmed post-Out region */}
              <div
                className="absolute top-0 bottom-0 right-0 bg-[#0D0D0F]/75 pointer-events-none"
                style={{ width: `${100 - pct(trimOut)}%` }}
              />

              {/* Active trimmed range top & bottom cobalt rails */}
              <div
                className="absolute top-0 bottom-0 border-y-2 border-[#2D8CFF] pointer-events-none"
                style={{
                  left: `${pct(trimIn)}%`,
                  width: `${Math.max(0, pct(trimOut) - pct(trimIn))}%`,
                }}
              />
            </div>

            {/* Draggable In Handle */}
            <div
              role="slider"
              aria-label="Trim in point"
              aria-valuemin={0}
              aria-valuemax={duration}
              aria-valuenow={trimIn}
              tabIndex={disabled ? -1 : 0}
              onPointerDown={(e) => startDrag(e, "in")}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              style={{ left: `${pct(trimIn)}%` }}
              className="absolute top-0 bottom-0 -translate-x-1/2 w-3.5 bg-[#2D8CFF] hover:bg-[#499BFF] rounded-l flex items-center justify-center cursor-ew-resize z-10 shadow"
              title={`In: ${formatTimecode(trimIn)}`}
            >
              <div className="w-0.5 h-5 bg-white/85 rounded-full" />
            </div>

            {/* Draggable Out Handle */}
            <div
              role="slider"
              aria-label="Trim out point"
              aria-valuemin={0}
              aria-valuemax={duration}
              aria-valuenow={trimOut}
              tabIndex={disabled ? -1 : 0}
              onPointerDown={(e) => startDrag(e, "out")}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              style={{ left: `${pct(trimOut)}%` }}
              className="absolute top-0 bottom-0 -translate-x-1/2 w-3.5 bg-[#2D8CFF] hover:bg-[#499BFF] rounded-r flex items-center justify-center cursor-ew-resize z-10 shadow"
              title={`Out: ${formatTimecode(trimOut)}`}
            >
              <div className="w-0.5 h-5 bg-white/85 rounded-full" />
            </div>
          </div>

          {/* Playhead shaft + cap anchored cleanly at the ruler bottom below tick labels */}
          {duration > 0 && (
            <div
              className="absolute top-[14px] bottom-0 z-20 pointer-events-none"
              style={{ left: `${pct(currentTime)}%` }}
            >
              <div className="w-2.5 h-2.5 -ml-[5px] bg-[#2D8CFF] border border-[#ECECEF] rotate-45 rounded-[1px]" />
              <div className="w-[1.5px] -ml-[0.75px] h-[calc(100%-8px)] bg-[#ECECEF] shadow-[0_0_4px_rgba(0,0,0,0.9)]" />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
