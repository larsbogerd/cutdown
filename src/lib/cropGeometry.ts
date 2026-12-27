import type { CropAspectPreset, CropRect } from "../types/ipc";
import { aspectRatioValue, snapEvenFloor, snapEvenRound } from "./format";

/**
 * Crop rectangles live in the clip's own pixels. All results have even
 * positions and sizes, because the encoders cannot use odd ones.
 */
export const MIN_CROP_PX = 16;

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export type CropHandle = "move" | ResizeHandle;

export interface Size {
  width: number;
  height: number;
}

export interface CropDrag {
  /** The crop at pointer-down. Every step starts from it, so errors never add up. */
  start: CropRect;
  handle: CropHandle;
  /** Total pointer movement since pointer-down, in clip pixels. */
  dx: number;
  dy: number;
  frame: Size;
  /** Width divided by height in clip pixels, or null for a free shape. */
  ratio: number | null;
  /** Scale both sides around the center of `start`. */
  symmetric: boolean;
  /** Shift: keep the current shape, or keep a move on one axis. */
  constrain: boolean;
}

/** One dimension of a drag. `side` is the edge that moves: -1 start, 1 end, 0 neither. */
interface Axis {
  pos: number;
  size: number;
  max: number;
  side: -1 | 0 | 1;
  symmetric: boolean;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** Largest even-sized area inside the clip. */
export function evenFrame(frame: Size): Size {
  return {
    width: Math.max(2, snapEvenFloor(frame.width)),
    height: Math.max(2, snapEvenFloor(frame.height)),
  };
}

/**
 * Shape to keep while cropping, in clip pixels. A typed output size wins over
 * the chosen shape. `parX`/`parY` convert from display pixels.
 */
export function cropPixelRatio(
  preset: CropAspectPreset,
  outputRatio: number | null,
  frame: Size,
  parX = 1,
  parY = 1
): number | null {
  const safeX = parX > 0 ? parX : 1;
  const safeY = parY > 0 ? parY : 1;
  const even = evenFrame(frame);
  const display =
    outputRatio !== null && Number.isFinite(outputRatio) && outputRatio > 0
      ? outputRatio
      : aspectRatioValue(preset, even.width * safeX, even.height * safeY);
  return display === null ? null : display * (safeY / safeX);
}

/** Room for this dimension without moving the edge or center that stays put. */
function available({ pos, size, max, side, symmetric }: Axis): number {
  if (symmetric) return size + 2 * Math.min(pos, max - pos - size);
  if (side === 1) return max - pos;
  if (side === -1) return pos + size;
  return max;
}

function place(axis: Axis, size: number): number {
  if (!axis.symmetric && axis.side === 1) return axis.pos;
  if (!axis.symmetric && axis.side === -1) return axis.pos + axis.size - size;
  const centered = snapEvenFloor(axis.pos + (axis.size - size) / 2);
  return clamp(centered, 0, axis.max - size);
}

function resizeFree(axis: Axis, delta: number): number {
  const { size, side, symmetric } = axis;
  if (side === 0) return size;
  const min = Math.min(MIN_CROP_PX, size);
  const max = available(axis);
  if (!symmetric) {
    return clamp(snapEvenRound(size + side * delta), min, snapEvenFloor(max));
  }
  // Two pixels on each side at a time keeps the center exactly in place.
  const steps = clamp(
    Math.round((side * delta) / 2),
    -Math.floor((size - min) / 4),
    Math.floor((max - size) / 4)
  );
  return size + steps * 4;
}

/**
 * Size with a fixed shape. The longer side is exact and the shorter one follows
 * within a pixel, so wide shapes survive down to the smallest crop.
 * `stepFrom` limits the longer side to steps of 4 px from that length.
 */
function lockedSize(
  wanted: Size,
  ratio: number,
  room: Size,
  stepFrom: Size | null
): Size {
  const wide = ratio >= 1;
  const proportion = wide ? ratio : 1 / ratio;
  const long = wide ? wanted.width : wanted.height;
  const longRoom = wide ? room.width : room.height;
  const shortRoom = snapEvenFloor(wide ? room.height : room.width);
  // The shorter side is rounded, so it may use up to 1 px more than its room.
  const max = Math.min(
    snapEvenFloor(longRoom),
    snapEvenFloor((shortRoom + 1) * proportion - 1e-6)
  );
  const min = Math.ceil((MIN_CROP_PX * proportion - 1e-6) / 2) * 2;

  let length: number;
  if (stepFrom) {
    const from = wide ? stepFrom.width : stepFrom.height;
    const steps = Math.max(Math.ceil((min - from) / 4), Math.round((long - from) / 4));
    length = from + 4 * Math.min(Math.floor((max - from) / 4), steps);
  } else {
    length = Math.min(max, Math.max(min, snapEvenRound(long)));
  }
  length = Math.max(2, length);
  const short = Math.max(2, snapEvenRound(length / proportion));
  return wide ? { width: length, height: short } : { width: short, height: length };
}

function moveCrop({ start, dx, dy, frame, constrain }: CropDrag): CropRect {
  const max = evenFrame(frame);
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const x = start.x + (constrain && !horizontal ? 0 : dx);
  const y = start.y + (constrain && horizontal ? 0 : dy);
  return {
    x: clamp(snapEvenRound(x), 0, Math.max(0, max.width - start.width)),
    y: clamp(snapEvenRound(y), 0, Math.max(0, max.height - start.height)),
    width: start.width,
    height: start.height,
  };
}

/** The crop after dragging a border, a corner or the whole frame. */
export function dragCrop(drag: CropDrag): CropRect {
  const { handle, dx, dy, symmetric, constrain } = drag;
  if (dx === 0 && dy === 0) return drag.start;
  const start: CropRect = {
    x: snapEvenFloor(drag.start.x),
    y: snapEvenFloor(drag.start.y),
    ...evenFrame(drag.start),
  };
  if (handle === "move") return moveCrop({ ...drag, start });

  const max = evenFrame(drag.frame);
  const horizontal: Axis = {
    pos: start.x,
    size: start.width,
    max: max.width,
    side: handle.includes("w") ? -1 : handle.includes("e") ? 1 : 0,
    symmetric,
  };
  const vertical: Axis = {
    pos: start.y,
    size: start.height,
    max: max.height,
    side: handle.includes("n") ? -1 : handle.includes("s") ? 1 : 0,
    symmetric,
  };
  const ratio = drag.ratio ?? (constrain ? start.width / start.height : null);

  let size: Size;
  if (ratio === null) {
    size = {
      width: resizeFree(horizontal, dx),
      height: resizeFree(vertical, dy),
    };
  } else {
    const reach = symmetric ? 2 : 1;
    const width = start.width + horizontal.side * dx * reach;
    const height = start.height + vertical.side * dy * reach;
    let wantedHeight: number;
    if (vertical.side === 0) wantedHeight = width / ratio;
    else if (horizontal.side === 0) wantedHeight = height;
    // A corner follows the pointer along the diagonal of the shape.
    else wantedHeight = (width * ratio + height) / (ratio * ratio + 1);
    size = lockedSize(
      { width: wantedHeight * ratio, height: wantedHeight },
      ratio,
      { width: available(horizontal), height: available(vertical) },
      symmetric ? start : null
    );
  }

  return {
    x: place(horizontal, size.width),
    y: place(vertical, size.height),
    width: size.width,
    height: size.height,
  };
}

/** Moves a crop back inside the clip without changing its size. */
function insideFrame(x: number, y: number, size: Size, max: Size): CropRect {
  return {
    x: clamp(snapEvenFloor(x), 0, max.width - size.width),
    y: clamp(snapEvenFloor(y), 0, max.height - size.height),
    width: size.width,
    height: size.height,
  };
}

/**
 * Gives a crop a new shape around its own center. The area stays the same where
 * it fits, so trying several shapes does not shrink the crop.
 */
export function reshapeCrop(crop: CropRect, ratio: number, frame: Size): CropRect {
  const max = evenFrame(frame);
  const fits =
    crop.width <= max.width &&
    crop.height <= max.height &&
    (ratio >= 1
      ? Math.abs(crop.height - crop.width / ratio) <= 1
      : Math.abs(crop.width - crop.height * ratio) <= 1);
  const height = Math.sqrt((crop.width * crop.height) / ratio);
  const size = fits
    ? crop
    : lockedSize({ width: height * ratio, height }, ratio, max, null);
  return insideFrame(
    crop.x + (crop.width - size.width) / 2,
    crop.y + (crop.height - size.height) / 2,
    size,
    max
  );
}

/**
 * Applies a typed X, Y, width or height. A position only moves the crop. A size
 * keeps the active shape and moves the crop only when it would leave the clip.
 */
export function setCropField(
  crop: CropRect,
  field: keyof CropRect,
  value: number,
  frame: Size,
  ratio: number | null
): CropRect {
  const max = evenFrame(frame);
  if (field === "x" || field === "y") {
    return insideFrame(
      field === "x" ? snapEvenRound(value) : crop.x,
      field === "y" ? snapEvenRound(value) : crop.y,
      crop,
      max
    );
  }
  let size: Size;
  if (ratio === null) {
    const limit = max[field];
    const next = clamp(snapEvenRound(value), Math.min(MIN_CROP_PX, limit), limit);
    size = { width: crop.width, height: crop.height, [field]: next };
  } else {
    const height = field === "height" ? value : value / ratio;
    size = lockedSize({ width: height * ratio, height }, ratio, max, null);
  }
  return insideFrame(crop.x, crop.y, size, max);
}

/** Borders of the crop that lie on the border of the clip. */
export function touchedEdges(crop: CropRect, frame: Size) {
  const max = evenFrame(frame);
  return {
    top: crop.y <= 0,
    right: crop.x + crop.width >= max.width,
    bottom: crop.y + crop.height >= max.height,
    left: crop.x <= 0,
  };
}

export interface PictureLayout {
  /** Visible picture area on the monitor. */
  view: Size;
  /** Full video frame relative to `view`. Larger than `view` when cropped. */
  layer: Size & { left: number; top: number };
}

/**
 * Fits the picture inside the monitor. With a crop, the full frame is scaled and
 * shifted so that exactly the cropped part fills the visible area.
 */
export function layoutPicture(
  room: Size,
  display: Size,
  frame: Size,
  crop: CropRect | null
): PictureLayout {
  const empty = {
    view: { width: 0, height: 0 },
    layer: { left: 0, top: 0, width: 0, height: 0 },
  };
  if (
    Math.min(room.width, room.height, display.width, display.height) <= 0 ||
    Math.min(frame.width, frame.height) <= 0
  ) {
    return empty;
  }
  const part = crop ?? { x: 0, y: 0, width: frame.width, height: frame.height };
  const shownWidth = part.width * (display.width / frame.width);
  const shownHeight = part.height * (display.height / frame.height);
  const scale = Math.min(room.width / shownWidth, room.height / shownHeight);
  const view = {
    width: Math.floor(shownWidth * scale + 1e-6),
    height: Math.floor(shownHeight * scale + 1e-6),
  };
  return {
    view,
    layer: {
      left: 0 - (part.x * view.width) / part.width,
      top: 0 - (part.y * view.height) / part.height,
      width: (frame.width * view.width) / part.width,
      height: (frame.height * view.height) / part.height,
    },
  };
}
