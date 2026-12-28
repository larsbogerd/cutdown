import { useEffect, useRef, useState, type CSSProperties } from "react";
import { RotateCcw } from "lucide-react";
import {
  bitrateForKey,
  bitrateScale,
  FALLBACK_BASE_MBPS,
  formatVideoBitrate,
  mbpsToPosition,
  positionToMbps,
  SNAP_PX,
} from "../lib/bitrateScale";
import { IconButton, Row } from "./controls";
import { NumberField } from "./NumberField";

/** Pressing this close to the handle picks it up instead of moving it. */
const GRAB_PX = 8;
const MAX_TYPED_MBPS = 200;

const sameRate = (a: number, b: number) =>
  Math.round(a * 1000) === Math.round(b * 1000);

interface BitrateControlProps {
  /** Null while Quality or Fit to size sets the bitrate. */
  customMbps: number | null;
  /** What Quality or Fit to size uses: the middle of the slider. Null if unknown. */
  baselineMbps: number | null;
  onChange: (mbps: number) => void;
  /** Go back to Quality or Fit to size. */
  onReset: () => void;
  /** Everything between true and false is one edit. */
  onDragStateChange: (dragging: boolean) => void;
}

/** A number field joined to a slider that starts in the middle. */
export function BitrateControl({
  customMbps,
  baselineMbps,
  onChange,
  onReset,
  onDragStateChange,
}: BitrateControlProps) {
  const base = baselineMbps ?? FALLBACK_BASE_MBPS;
  const scale = bitrateScale(base);
  const custom = customMbps !== null;
  const value = customMbps ?? base;

  const [dragging, setDragging] = useState(false);
  /** Distance from the pointer to the handle, while the pointer moves it. */
  const grabRef = useRef<number | null>(null);
  // Several pointer moves can arrive before the next render.
  const currentRef = useRef(customMbps);
  currentRef.current = customMbps;

  useEffect(() => {
    if (!dragging) return;
    const events = ["pointerup", "pointercancel", "keyup", "blur"] as const;
    const stop = () => {
      grabRef.current = null;
      setDragging(false);
    };
    for (const event of events) window.addEventListener(event, stop);
    return () => {
      for (const event of events) window.removeEventListener(event, stop);
      onDragStateChange(false);
    };
  }, [dragging, onDragStateChange]);

  // Start before the first change arrives, so that the edit includes it.
  const startDrag = () => {
    onDragStateChange(true);
    setDragging(true);
  };

  const reset = () => {
    if (currentRef.current === null) return;
    currentRef.current = null;
    onReset();
  };
  const change = (mbps: number) => {
    if (currentRef.current !== null && sameRate(mbps, currentRef.current)) return;
    currentRef.current = mbps;
    onChange(mbps);
  };
  const slideTo = (mbps: number) => (sameRate(mbps, base) ? reset() : change(mbps));

  const pointTo = (track: HTMLElement, clientX: number) => {
    const { left, width } = track.getBoundingClientRect();
    if (width <= 0) return;
    const x = clientX - left - (grabRef.current ?? 0);
    if (Math.abs(x - width / 2) <= SNAP_PX) reset();
    else slideTo(positionToMbps((x / width) * 100, base));
  };

  return (
    <Row
      label="Bitrate"
      action={
        custom && (
          <IconButton label="Reset bitrate" className="-mr-1.5" onClick={reset}>
            <RotateCcw className="w-3.5 h-3.5" />
          </IconButton>
        )
      }
    >
      <div className="flex-1 min-w-0 flex">
        <NumberField
          min={Math.min(0.1, scale.min)}
          max={Math.max(MAX_TYPED_MBPS, scale.max)}
          step={scale.step}
          allowDecimal
          scrub={false}
          unit="Mbps"
          value={customMbps ?? baselineMbps ?? NaN}
          onCommit={(mbps) => {
            if (!Number.isFinite(mbps)) return;
            if (baselineMbps !== null && sameRate(mbps, baselineMbps)) reset();
            else change(mbps);
          }}
          aria-label="Video bitrate"
          className="w-22 shrink-0 focus-within:z-10"
          inputClassName="font-semibold rounded-r-none focus:rounded-r hover:not-focus:shadow-[inset_0_0_0_1px_#7a7a7a]"
        />
        <div
          role="slider"
          tabIndex={0}
          aria-label="Video bitrate slider"
          aria-valuemin={Math.min(scale.min, value)}
          aria-valuemax={Math.max(scale.max, value)}
          aria-valuenow={value}
          aria-valuetext={
            custom || baselineMbps !== null ? formatVideoBitrate(Math.round(value * 1000)) : "Not known yet"
          }
          data-custom={custom || undefined}
          data-dragging={dragging || undefined}
          style={{ "--p": `${mbpsToPosition(value, base)}%` } as CSSProperties}
          // Otherwise WebKit starts a text selection, and dragging over the number
          // field moves the focus there.
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            const track = e.currentTarget;
            // Leaving the number field saves what was typed. Do that first, so
            // that it doesn't replace what the slider is about to set.
            track.focus({ preventScroll: true });
            track.setPointerCapture(e.pointerId);
            const { left, width } = track.getBoundingClientRect();
            const offset =
              e.clientX - left - (mbpsToPosition(value, base) / 100) * width;
            const grabbed = Math.abs(offset) <= GRAB_PX;
            grabRef.current = grabbed ? offset : 0;
            startDrag();
            if (!grabbed) pointTo(track, e.clientX);
          }}
          onPointerMove={(e) => {
            if (grabRef.current !== null) pointTo(e.currentTarget, e.clientX);
          }}
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const next = bitrateForKey(
              e.key, e.shiftKey, currentRef.current ?? base, base
            );
            if (next === null) return;
            // The arrow keys would also step through the clip's frames.
            e.preventDefault();
            e.stopPropagation();
            startDrag();
            slideTo(next);
          }}
          className="group relative flex-1 min-w-0 h-7 rounded-r bg-control overflow-hidden cursor-ew-resize touch-none select-none"
        >
          <span className="absolute inset-y-0 left-0 w-(--p) bg-[#474747] group-data-custom:bg-[#6a6a6a]" />
          {custom && (
            <>
              <span
                data-baseline-mark
                className="absolute top-0 left-[calc(50%-3.5px)] w-[7px] h-1 bg-[#dcdcdc] [clip-path:polygon(0_0,100%_0,50%_100%)]"
              />
              <span
                data-baseline-mark
                className="absolute bottom-0 left-[calc(50%-3.5px)] w-[7px] h-1 bg-[#dcdcdc] [clip-path:polygon(50%_0,100%_100%,0_100%)]"
              />
            </>
          )}
          <span className="absolute inset-y-0 left-[clamp(0px,calc(var(--p)-1px),calc(100%-2px))] w-0.5 bg-ink-2 group-data-custom:bg-white group-hover:w-1 group-hover:-ml-px group-hover:rounded-[1px] group-hover:bg-white group-data-dragging:w-1 group-data-dragging:-ml-px group-data-dragging:rounded-[1px] group-data-dragging:bg-white" />
        </div>
      </div>
    </Row>
  );
}
