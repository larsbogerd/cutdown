import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { CropRect } from "../types/ipc";
import {
  dragCrop,
  touchedEdges,
  type CropHandle,
  type ResizeHandle,
} from "../lib/cropGeometry";

interface CropOverlayProps {
  crop: CropRect;
  sourceWidth: number;
  sourceHeight: number;
  displayWidth: number;
  displayHeight: number;
  /** Shape to keep, in clip pixels. Null lets both sides change freely. */
  ratio: number | null;
  onDrag: (active: boolean, revert?: boolean) => void;
  onChange: (next: CropRect) => void;
}

interface DragState {
  pointerId: number;
  handle: CropHandle;
  startX: number;
  startY: number;
  x: number;
  y: number;
  start: CropRect;
  ratio: number | null;
}

type Modifiers = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey"
>;

/** Grab area of a border and a corner. Each lies across the border line. */
const EDGE_PX = 12;
const CORNER_PX = 20;

const IS_MAC =
  typeof navigator !== "undefined" &&
  /mac/i.test(navigator.platform || navigator.userAgent);

const CURSORS: Record<CropHandle, string> = {
  move: "move",
  nw: "nwse-resize",
  n: "ns-resize",
  ne: "nesw-resize",
  e: "ew-resize",
  se: "nwse-resize",
  s: "ns-resize",
  sw: "nesw-resize",
  w: "ew-resize",
};

// Corners come last, so that they lie on top of the borders.
const HANDLES: ResizeHandle[] = ["n", "e", "s", "w", "nw", "ne", "se", "sw"];

const TABS: Record<ResizeHandle, string> = {
  nw: "-top-1 -left-1 w-3 h-3",
  n: "-top-0.5 left-1/2 -translate-x-1/2 w-5 h-2",
  ne: "-top-1 -right-1 w-3 h-3",
  e: "top-1/2 -translate-y-1/2 -right-0.5 w-2 h-5",
  se: "-bottom-1 -right-1 w-3 h-3",
  s: "-bottom-0.5 left-1/2 -translate-x-1/2 w-5 h-2",
  sw: "-bottom-1 -left-1 w-3 h-3",
  w: "top-1/2 -translate-y-1/2 -left-0.5 w-2 h-5",
};

const isSymmetric = (e: Modifiers) =>
  e.altKey || (IS_MAC ? e.metaKey : e.ctrlKey);

export function CropOverlay({
  crop,
  sourceWidth,
  sourceHeight,
  displayWidth,
  displayHeight,
  ratio,
  onDrag,
  onChange,
}: CropOverlayProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [active, setActive] = useState<{
    handle: CropHandle;
    symmetric: boolean;
  } | null>(null);

  const scaleX = sourceWidth > 0 ? displayWidth / sourceWidth : 0;
  const scaleY = sourceHeight > 0 ? displayHeight / sourceHeight : 0;

  const latest = useRef({ crop, ratio, onChange });
  useLayoutEffect(() => {
    latest.current = { crop, ratio, onChange };
  });

  useEffect(
    () => () => {
      if (dragRef.current) onDrag(false);
    },
    [onDrag]
  );

  // Enter must apply the crop instead of pressing the Crop button again. Wait a
  // frame, because typing an output size also opens Crop mode. Tab must then
  // still reach the next control in the export panel.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const frame = frameRef.current;
      const focused = document.activeElement;
      if (
        focused === null ||
        focused === document.body ||
        frame?.closest("section")?.contains(focused)
      ) {
        frame?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(id);
  }, []);

  const update = (modifiers: Modifiers) => {
    const drag = dragRef.current;
    if (!drag || scaleX <= 0 || scaleY <= 0) return;
    const symmetric = drag.handle !== "move" && isSymmetric(modifiers);
    setActive((prev) =>
      prev?.symmetric === symmetric ? prev : { handle: drag.handle, symmetric }
    );
    const next = dragCrop({
      start: drag.start,
      handle: drag.handle,
      dx: (drag.x - drag.startX) / scaleX,
      dy: (drag.y - drag.startY) / scaleY,
      frame: { width: sourceWidth, height: sourceHeight },
      ratio: drag.ratio,
      symmetric,
      constrain: modifiers.shiftKey,
    });
    const now = latest.current.crop;
    if (
      next.x !== now.x ||
      next.y !== now.y ||
      next.width !== now.width ||
      next.height !== now.height
    ) {
      latest.current.onChange(next);
    }
  };

  const endDrag = (revert = false) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setActive(null);
    if (frameRef.current?.hasPointerCapture(drag.pointerId)) {
      frameRef.current.releasePointerCapture(drag.pointerId);
    }
    onDrag(false, revert);
  };

  // Modifier keys also work while the pointer stays still.
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    keyHandlerRef.current = (e) => {
      if (e.key === "Escape" && e.type === "keydown") {
        e.preventDefault();
        // Only this drag is cancelled, not the whole crop.
        e.stopImmediatePropagation();
        endDrag(true);
      } else if (["Alt", "Control", "Meta", "Shift"].includes(e.key)) {
        // Alt would open the window menu on Windows and Linux.
        if (e.key === "Alt") e.preventDefault();
        update(e);
      }
    };
  });
  const dragging = active !== null;
  useEffect(() => {
    if (!dragging) return;
    let altDown = false;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Alt") altDown = e.type === "keydown";
      keyHandlerRef.current(e);
    };
    const onPointer = (e: PointerEvent) => {
      altDown = e.altKey;
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    window.addEventListener("pointermove", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("pointermove", onPointer, true);
      if (!altDown) return;
      // The menu opens when Alt goes up, which can be after the drag.
      window.addEventListener(
        "keyup",
        (e) => {
          if (e.key === "Alt") e.preventDefault();
        },
        { capture: true, once: true }
      );
    };
  }, [dragging]);

  if (scaleX <= 0 || scaleY <= 0) return null;

  const handlePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    handle: CropHandle
  ) => {
    e.stopPropagation();
    const frame = frameRef.current;
    // Ctrl+click is a right click on macOS.
    if (!frame || dragRef.current || e.button !== 0 || (IS_MAC && e.ctrlKey)) {
      return;
    }
    e.preventDefault();
    // Leaving a number field commits its value, and the drag starts from that.
    flushSync(() => frame.focus({ preventScroll: true }));
    frame.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      handle,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      start: latest.current.crop,
      ratio: latest.current.ratio,
    };
    onDrag(true);
    setActive({ handle, symmetric: handle !== "move" && isSymmetric(e) });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    update(e);
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) endDrag();
  };

  const box = {
    left: crop.x * scaleX,
    top: crop.y * scaleY,
    width: crop.width * scaleX,
    height: crop.height * scaleY,
  };

  // On a small crop, the grab areas move outward to leave room for moving it.
  const hitArea = (id: ResizeHandle): React.CSSProperties => {
    const corner = id.length === 2;
    const thickness = corner ? CORNER_PX : EDGE_PX;
    const outX = Math.min(thickness / 2, box.width / 4) - thickness;
    const outY = Math.min(thickness / 2, box.height / 4) - thickness;
    const style: React.CSSProperties = { cursor: CURSORS[id] };
    if (id.includes("n")) style.top = outY;
    if (id.includes("s")) style.bottom = outY;
    if (id.includes("w")) style.left = outX;
    if (id.includes("e")) style.right = outX;
    if (corner || id === "n" || id === "s") style.height = thickness;
    else style.top = style.bottom = 0;
    if (corner || id === "e" || id === "w") style.width = thickness;
    else style.left = style.right = 0;
    return style;
  };

  const touched = active
    ? touchedEdges(crop, { width: sourceWidth, height: sourceHeight })
    : null;

  return (
    <div className="absolute inset-0 pointer-events-none select-none">
      {/* Only the dimming is clipped, so handles stay usable at the clip's border. */}
      <div className="absolute inset-0 overflow-hidden">
        <div
          className="absolute"
          style={{ ...box, boxShadow: "0 0 0 9999px rgb(20 20 20 / 0.7)" }}
        />
      </div>

      <div
        ref={frameRef}
        tabIndex={-1}
        role="group"
        aria-label="Crop frame"
        data-crop-frame
        className="absolute pointer-events-auto touch-none"
        style={{
          ...box,
          cursor: CURSORS[active?.handle ?? "move"],
          boxShadow: "inset 0 0 0 1px rgb(0 0 0 / 0.6)",
          // Dark lines on both sides keep the frame visible on yellow footage.
          outline: "1px solid rgb(0 0 0 / 0.6)",
          outlineOffset: 0,
          border: "2px solid var(--color-marker)",
        }}
        onPointerDown={(e) => handlePointerDown(e, "move")}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onLostPointerCapture={handlePointerEnd}
      >
        {/* Rule-of-thirds guides while dragging */}
        {active && (
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-1/3 left-0 right-0 h-px bg-white/30" />
            <div className="absolute top-2/3 left-0 right-0 h-px bg-white/30" />
            <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/30" />
            <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/30" />
          </div>
        )}

        {/* The point that stays in place while both sides scale */}
        {active?.symmetric && (
          <div className="absolute left-1/2 top-1/2 pointer-events-none">
            <div className="absolute -left-2 -top-px w-4 h-0.5 bg-ink outline outline-black/60" />
            <div className="absolute -left-px -top-2 w-0.5 h-4 bg-ink outline outline-black/60" />
            <div className="absolute -left-2 -top-px w-4 h-0.5 bg-ink" />
          </div>
        )}

        {/* A border turns white where the clip ends */}
        {touched && (
          <div className="absolute -inset-0.5 pointer-events-none">
            {touched.top && <div className="absolute inset-x-0 top-0 h-0.5 bg-ink" />}
            {touched.bottom && <div className="absolute inset-x-0 bottom-0 h-0.5 bg-ink" />}
            {touched.left && <div className="absolute inset-y-0 left-0 w-0.5 bg-ink" />}
            {touched.right && <div className="absolute inset-y-0 right-0 w-0.5 bg-ink" />}
          </div>
        )}

        {/* Dimensions tag */}
        <div className="absolute top-2.5 left-2.5 px-1.5 py-0.5 rounded bg-stage/85 text-note text-ink pointer-events-none">
          {crop.width}×{crop.height}
        </div>

        {/* The whole border can be dragged. The yellow tabs only show where. */}
        <div className="absolute -inset-0.5">
          {HANDLES.map((id) => (
            <div
              key={id}
              data-crop-handle={id}
              className="absolute"
              style={hitArea(id)}
              onPointerDown={(e) => handlePointerDown(e, id)}
            />
          ))}
          {HANDLES.map((id) => (
            <div
              key={id}
              className={`absolute pointer-events-none bg-marker outline outline-black/60 rounded-[2px] ${TABS[id]}`}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
