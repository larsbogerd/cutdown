import { useEffect, useRef, useState } from "react";
import type { CropAspectPreset, CropRect } from "../types/ipc";
import {
  aspectRatioValue,
  snapEvenFloor,
  snapEvenRound,
} from "../lib/format";

type HandleId = "move" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

interface CropOverlayProps {
  crop: CropRect;
  sourceWidth: number;
  sourceHeight: number;
  displayWidth: number;
  displayHeight: number;
  parX?: number;
  parY?: number;
  aspectPreset: CropAspectPreset;
  customAspectRatio?: number | null;
  interactive: boolean;
  onEditDrag: (active: boolean) => void;
  onChange: (next: CropRect) => void;
}

interface DragState {
  handle: HandleId;
  startClientX: number;
  startClientY: number;
  startCrop: CropRect;
  /** Frozen aspect ratio in crop pixel space at pointer-down to prevent rounding drift. */
  startRatio: number | null;
}

const MIN_CROP_PX = 16;

export function CropOverlay({
  crop,
  sourceWidth,
  sourceHeight,
  displayWidth,
  displayHeight,
  parX = 1,
  parY = 1,
  aspectPreset,
  customAspectRatio = null,
  interactive,
  onEditDrag,
  onChange,
}: CropOverlayProps) {
  const dragRef = useRef<DragState | null>(null);
  useEffect(() => () => {
    if (dragRef.current) onEditDrag(false);
  }, [onEditDrag]);
  const [dragging, setDragging] = useState(false);

  if (displayWidth <= 0 || displayHeight <= 0 || sourceWidth <= 0 || sourceHeight <= 0) {
    return null;
  }

  const maxW = Math.max(2, snapEvenFloor(sourceWidth));
  const maxH = Math.max(2, snapEvenFloor(sourceHeight));
  const scaleX = displayWidth / sourceWidth;
  const scaleY = displayHeight / sourceHeight;

  const boxLeft = crop.x * scaleX;
  const boxTop = crop.y * scaleY;
  const boxW = crop.width * scaleX;
  const boxH = crop.height * scaleY;

  const safeParX = parX > 0 ? parX : 1;
  const safeParY = parY > 0 ? parY : 1;
  const displayTargetRatio =
    customAspectRatio != null && Number.isFinite(customAspectRatio) && customAspectRatio > 0
      ? customAspectRatio
      : aspectRatioValue(aspectPreset, maxW * safeParX, maxH * safeParY);
  const ratio =
    displayTargetRatio === null
      ? null
      : displayTargetRatio * (safeParY / safeParX);

  const handlePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    handle: HandleId
  ) => {
    if (!interactive) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      handle,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCrop: { ...crop },
      startRatio: ratio,
    };
    onEditDrag(true);
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || !interactive) return;

    const dxSrc = (e.clientX - state.startClientX) / scaleX;
    const dySrc = (e.clientY - state.startClientY) / scaleY;
    const s = state.startCrop;
    const h = state.handle;
    const activeRatio = state.startRatio;

    if (h === "move") {
      const nextX = snapEvenRound(Math.max(0, Math.min(maxW - s.width, s.x + dxSrc)));
      const nextY = snapEvenRound(Math.max(0, Math.min(maxH - s.height, s.y + dySrc)));
      onChange({
        x: Math.min(maxW - s.width, Math.max(0, nextX)),
        y: Math.min(maxH - s.height, Math.max(0, nextY)),
        width: s.width,
        height: s.height,
      });
      return;
    }

    let left = s.x;
    let right = s.x + s.width;
    let top = s.y;
    let bottom = s.y + s.height;

    const moveLeft = h.includes("w");
    const moveRight = h.includes("e");
    const moveTop = h.includes("n");
    const moveBottom = h.includes("s");

    if (moveLeft) left = Math.max(0, Math.min(right - MIN_CROP_PX, s.x + dxSrc));
    if (moveRight) right = Math.min(maxW, Math.max(left + MIN_CROP_PX, s.x + s.width + dxSrc));
    if (moveTop) top = Math.max(0, Math.min(bottom - MIN_CROP_PX, s.y + dySrc));
    if (moveBottom) bottom = Math.min(maxH, Math.max(top + MIN_CROP_PX, s.y + s.height + dySrc));

    if (activeRatio !== null) {
      let w = right - left;
      let ht = bottom - top;

      if ((moveLeft || moveRight) && !(moveTop || moveBottom)) {
        // Horizontal edge drag — adjust height symmetrically around center
        ht = w / activeRatio;
        const cy = s.y + s.height / 2;
        if (ht > maxH) {
          ht = maxH;
          w = ht * activeRatio;
        }
        top = Math.max(0, Math.min(maxH - ht, cy - ht / 2));
        bottom = top + ht;
        if (moveLeft) left = right - w;
        else right = left + w;
      } else if ((moveTop || moveBottom) && !(moveLeft || moveRight)) {
        // Vertical edge drag — adjust width symmetrically around center
        w = ht * activeRatio;
        const cx = s.x + s.width / 2;
        if (w > maxW) {
          w = maxW;
          ht = w / activeRatio;
        }
        left = Math.max(0, Math.min(maxW - w, cx - w / 2));
        right = left + w;
        if (moveTop) top = bottom - ht;
        else bottom = top + ht;
      } else {
        // Corner drag — fit within dragged box
        if (w / ht > activeRatio) {
          w = ht * activeRatio;
        } else {
          ht = w / activeRatio;
        }
        if (moveLeft) left = right - w;
        else right = left + w;
        if (moveTop) top = bottom - ht;
        else bottom = top + ht;
      }
    }

    // Clamp & snap to even pixels
    let x = snapEvenRound(Math.max(0, left));
    let y = snapEvenRound(Math.max(0, top));
    let width = snapEvenRound(Math.max(MIN_CROP_PX, right - x));
    let height = snapEvenRound(Math.max(MIN_CROP_PX, bottom - y));

    if (x + width > maxW) {
      width = snapEvenFloor(maxW - x);
      if (activeRatio !== null) {
        height = Math.max(MIN_CROP_PX, snapEvenFloor(width / activeRatio));
      }
    }
    if (y + height > maxH) {
      height = snapEvenFloor(maxH - y);
      if (activeRatio !== null) {
        width = Math.max(MIN_CROP_PX, snapEvenFloor(height * activeRatio));
      }
    }

    width = Math.max(2, Math.min(maxW - x, width));
    height = Math.max(2, Math.min(maxH - y, height));

    onChange({ x, y, width, height });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      dragRef.current = null;
      onEditDrag(false);
      setDragging(false);
    }
  };

  const handles: Array<{
    id: HandleId;
    className: string;
    cursor: string;
  }> = [
    { id: "nw", className: "-top-1.5 -left-1.5 w-3 h-3", cursor: "nwse-resize" },
    { id: "n", className: "-top-1 left-1/2 -translate-x-1/2 w-5 h-2", cursor: "ns-resize" },
    { id: "ne", className: "-top-1.5 -right-1.5 w-3 h-3", cursor: "nesw-resize" },
    { id: "e", className: "top-1/2 -translate-y-1/2 -right-1 w-2 h-5", cursor: "ew-resize" },
    { id: "se", className: "-bottom-1.5 -right-1.5 w-3 h-3", cursor: "nwse-resize" },
    { id: "s", className: "-bottom-1 left-1/2 -translate-x-1/2 w-5 h-2", cursor: "ns-resize" },
    { id: "sw", className: "-bottom-1.5 -left-1.5 w-3 h-3", cursor: "nesw-resize" },
    { id: "w", className: "top-1/2 -translate-y-1/2 -left-1 w-2 h-5", cursor: "ew-resize" },
  ];

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none select-none">
      <div
        className={`absolute ${interactive ? "pointer-events-auto cursor-move" : "pointer-events-none"}`}
        style={{
          left: `${boxLeft}px`,
          top: `${boxTop}px`,
          width: `${boxW}px`,
          height: `${boxH}px`,
          boxShadow:
            "inset 0 0 0 1px rgb(0 0 0 / 0.6), 0 0 0 9999px rgb(20 20 20 / 0.7)",
          // Dark lines on both sides keep the frame visible on yellow footage.
          outline: "1px solid rgb(0 0 0 / 0.6)",
          border: `${interactive ? 2 : 1}px solid var(--color-marker)`,
        }}
        onPointerDown={(e) => handlePointerDown(e, "move")}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={handlePointerUp}
      >
        {/* Rule-of-thirds guides while dragging */}
        {dragging && (
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-1/3 left-0 right-0 h-px bg-white/30" />
            <div className="absolute top-2/3 left-0 right-0 h-px bg-white/30" />
            <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/30" />
            <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/30" />
          </div>
        )}

        {/* Dimensions tag */}
        <div className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-stage/85 text-note text-ink pointer-events-none">
          {crop.width}×{crop.height}
        </div>

        {/* 8 resize handles */}
        {interactive &&
          handles.map((hdl) => (
            <div
              key={hdl.id}
              className={`absolute bg-marker outline outline-black/60 rounded-[2px] ${hdl.className}`}
              style={{ cursor: hdl.cursor }}
              onPointerDown={(e) => handlePointerDown(e, hdl.id)}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onLostPointerCapture={handlePointerUp}
            />
          ))}
      </div>
    </div>
  );
}
