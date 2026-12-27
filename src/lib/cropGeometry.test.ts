import { describe, expect, it } from "vitest";
import type { CropRect } from "../types/ipc";
import {
  cropPixelRatio,
  dragCrop,
  layoutPicture,
  MIN_CROP_PX,
  reshapeCrop,
  setCropField,
  touchedEdges,
  type CropDrag,
  type CropHandle,
  type ResizeHandle,
} from "./cropGeometry";

const FRAME = { width: 1920, height: 1080 };
const START: CropRect = { x: 600, y: 300, width: 640, height: 360 };
const HANDLES: ResizeHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const RATIOS = [16 / 9, 9 / 16, 1, 4 / 3, 4 / 5, 2560 / 480, 480 / 2560];

function drag(handle: CropHandle, dx: number, dy: number, rest: Partial<CropDrag> = {}) {
  return dragCrop({
    start: START,
    handle,
    dx,
    dy,
    frame: FRAME,
    ratio: null,
    symmetric: false,
    constrain: false,
    ...rest,
  });
}

/** Pointer movement that makes the crop larger by `px` at this handle. */
const outward = (handle: ResizeHandle, px: number): [number, number] => [
  handle.includes("e") ? px : handle.includes("w") ? -px : 0,
  handle.includes("s") ? px : handle.includes("n") ? -px : 0,
];

const right = (crop: CropRect) => crop.x + crop.width;
const bottom = (crop: CropRect) => crop.y + crop.height;
const center = (crop: CropRect) => [
  crop.x + crop.width / 2,
  crop.y + crop.height / 2,
];

function expectValid(crop: CropRect, frame = FRAME) {
  for (const value of [crop.x, crop.y, crop.width, crop.height]) {
    expect(value % 2).toBe(0);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(Math.min(crop.width, crop.height)).toBeGreaterThanOrEqual(MIN_CROP_PX);
  expect(right(crop)).toBeLessThanOrEqual(frame.width);
  expect(bottom(crop)).toBeLessThanOrEqual(frame.height);
}

function expectRatio(crop: CropRect, ratio: number) {
  const off =
    ratio >= 1
      ? crop.height - crop.width / ratio
      : crop.width - crop.height * ratio;
  expect(Math.abs(off)).toBeLessThanOrEqual(1 + 1e-6);
}

/** Pointer distances from far inward to far outside the clip, also uneven ones. */
const DISTANCES = [-3000, -333.3, -101, -17.5, -3, -1, 1, 2.4, 19, 77.7, 250, 3000];

describe("dragging without a fixed shape", () => {
  it.each(HANDLES)("moves only the borders of %s", (handle) => {
    const next = drag(handle, 41, -23);
    expectValid(next);
    if (!handle.includes("w")) expect(next.x).toBe(START.x);
    if (!handle.includes("e")) expect(right(next)).toBe(right(START));
    if (!handle.includes("n")) expect(next.y).toBe(START.y);
    if (!handle.includes("s")) expect(bottom(next)).toBe(bottom(START));
  });

  it("keeps the dragged border under the pointer", () => {
    expect(right(drag("e", 100, 50))).toBe(right(START) + 100);
    expect(drag("w", -100, 50).x).toBe(START.x - 100);
    expect(drag("n", 7, -60).y).toBe(START.y - 60);
    expect(bottom(drag("s", 7, 60))).toBe(bottom(START) + 60);
  });

  it.each(HANDLES)("stays even and inside the clip at %s", (handle) => {
    for (const px of DISTANCES) {
      for (const symmetric of [false, true]) {
        expectValid(drag(handle, ...outward(handle, px), { symmetric }));
      }
    }
  });

  it("returns the crop unchanged without a pointer movement", () => {
    for (const handle of [...HANDLES, "move"] as const) {
      expect(drag(handle, 0, 0, { symmetric: true, ratio: 1 })).toBe(START);
    }
  });

  it("repairs odd values from older queue items", () => {
    const start = { x: 101, y: 51, width: 641, height: 361 };
    expectValid(drag("e", 5, 0, { start }));
    expectValid(drag("move", 5, 0, { start }));
  });

  it("handles clips with an odd size", () => {
    const frame = { width: 1919, height: 1079 };
    const next = drag("se", 5000, 5000, { frame });
    expect(right(next)).toBe(1918);
    expect(bottom(next)).toBe(1078);
  });
});

describe("scaling from the center", () => {
  it.each(HANDLES)("keeps the exact center at %s", (handle) => {
    for (const px of DISTANCES) {
      const next = drag(handle, ...outward(handle, px), { symmetric: true });
      expect(center(next)).toEqual(center(START));
      expect(Math.abs(next.width - START.width) % 4).toBe(0);
      expect(Math.abs(next.height - START.height) % 4).toBe(0);
    }
  });

  it("changes both sides by the pointer movement", () => {
    expect(drag("e", 100, 999, { symmetric: true })).toEqual({
      x: START.x - 100,
      y: START.y,
      width: START.width + 200,
      height: START.height,
    });
    expect(drag("nw", 40, 20, { symmetric: true })).toEqual({
      x: START.x + 40,
      y: START.y + 20,
      width: START.width - 80,
      height: START.height - 40,
    });
  });

  it("stops one axis at the clip border while the other keeps scaling", () => {
    // 100 px of room on the left, 400 above.
    const start = { x: 100, y: 400, width: 400, height: 200 };
    const next = drag("se", 300, 200, { start, symmetric: true });
    expect(next).toEqual({ x: 0, y: 200, width: 600, height: 600 });
    const further = drag("se", 900, 250, { start, symmetric: true });
    expect(further).toEqual({ x: 0, y: 150, width: 600, height: 700 });
  });

  it("does not move a crop that already touches the border", () => {
    const start = { x: 0, y: 300, width: 640, height: 360 };
    expect(drag("e", 200, 0, { start, symmetric: true })).toEqual(start);
    expect(drag("e", 200, 0, { start }).width).toBe(840);
  });

  it("switches cleanly when the key is pressed or released during a drag", () => {
    const [dx, dy] = [80, 44];
    const normal = drag("se", dx, dy);
    const scaled = drag("se", dx, dy, { symmetric: true });
    expect(right(scaled)).toBe(right(normal));
    expect(bottom(scaled)).toBe(bottom(normal));
    expect([normal.x, normal.y]).toEqual([START.x, START.y]);
    expect(center(scaled)).toEqual(center(START));
    // Nothing is left of the scaling after the key goes up.
    expect(drag("se", dx, dy)).toEqual(normal);
  });
});

describe("dragging with a fixed shape", () => {
  const starts = (ratio: number): CropRect[] => [
    reshapeCrop(START, ratio, FRAME),
    reshapeCrop({ x: 40, y: 700, width: 500, height: 300 }, ratio, FRAME),
    reshapeCrop({ x: 0, y: 0, ...FRAME }, ratio, FRAME),
  ];

  it.each(RATIOS)("keeps %f at every handle, size and border", (ratio) => {
    for (const start of starts(ratio)) {
      for (const handle of HANDLES) {
        for (const px of DISTANCES) {
          for (const symmetric of [false, true]) {
            const next = drag(handle, ...outward(handle, px), {
              start,
              ratio,
              symmetric,
            });
            expectValid(next);
            expectRatio(next, ratio);
          }
        }
      }
    }
  });

  it.each(RATIOS)("scales %f around the center without drift", (ratio) => {
    for (const start of starts(ratio)) {
      const [cx, cy] = center(start);
      for (const handle of HANDLES) {
        for (const px of DISTANCES) {
          const next = drag(handle, ...outward(handle, px), {
            start,
            ratio,
            symmetric: true,
          });
          const [x, y] = center(next);
          // The longer side is exact. The other center is within one pixel.
          expect(Math.abs(x - cx)).toBeLessThanOrEqual(ratio >= 1 ? 0 : 1);
          expect(Math.abs(y - cy)).toBeLessThanOrEqual(ratio >= 1 ? 1 : 0);
        }
      }
    }
  });

  it("stops both axes when one reaches the border", () => {
    const start = { x: 100, y: 300, width: 640, height: 360 };
    const options = { start, ratio: 16 / 9, symmetric: true };
    const atBorder = drag("e", 100, 0, options);
    expect(atBorder.x).toBe(0);
    expect(atBorder.width).toBe(840);
    expect(drag("e", 700, 0, options)).toEqual(atBorder);
    expect(drag("se", 700, 700, options)).toEqual(atBorder);
  });

  it("keeps a wide shape down to the smallest crop", () => {
    const ratio = 2560 / 480;
    const start = reshapeCrop({ x: 0, y: 0, ...FRAME }, ratio, FRAME);
    expect(start).toEqual({ x: 0, y: 360, width: 1920, height: 360 });
    for (const handle of HANDLES) {
      const next = drag(handle, ...outward(handle, -5000), { start, ratio });
      expect(next).toMatchObject({ width: 86, height: MIN_CROP_PX });
    }
  });

  it("holds the opposite corner in place", () => {
    const next = drag("nw", -90, -50, { ratio: 16 / 9 });
    expect([right(next), bottom(next)]).toEqual([right(START), bottom(START)]);
    expect(next.width).toBeGreaterThan(START.width);
  });

  it("grows back to the full frame", () => {
    const frame = { width: 1366, height: 768 };
    const start = { x: 0, y: 0, width: 640, height: 360 };
    const ratio = cropPixelRatio("original", null, frame)!;
    expect(drag("se", 3000, 3000, { start, frame, ratio })).toEqual({
      x: 0,
      y: 0,
      ...frame,
    });
  });

  it("gives the same result whatever path the pointer took", () => {
    // Every step starts from the pointer-down crop, so nothing accumulates.
    const options = { ratio: 4 / 3, symmetric: true };
    const direct = drag("se", 37, 21, options);
    for (let i = 0; i < 50; i++) drag("se", i * 3.3, -i * 2.1, options);
    expect(drag("se", 37, 21, options)).toEqual(direct);
  });
});

describe("Shift", () => {
  it("keeps the current shape of a free crop while resizing", () => {
    const start = { x: 200, y: 200, width: 700, height: 300 };
    for (const handle of HANDLES) {
      const next = drag(handle, ...outward(handle, 60), { start, constrain: true });
      expectRatio(next, 700 / 300);
      expect(next.width).toBeGreaterThan(start.width);
    }
  });

  it("keeps a move on the axis with the most movement", () => {
    expect(drag("move", 50, 20, { constrain: true })).toEqual({ ...START, x: 650 });
    expect(drag("move", 20, -50, { constrain: true })).toEqual({ ...START, y: 250 });
    expect(drag("move", 50, 20)).toEqual({ ...START, x: 650, y: 320 });
  });

  it("keeps a moved crop inside the clip at its full size", () => {
    expect(drag("move", -5000, 5000)).toEqual({ ...START, x: 0, y: 720 });
  });
});

describe("choosing a shape", () => {
  const full = { x: 0, y: 0, ...FRAME };

  it("uses the largest centered area from the full frame", () => {
    expect(reshapeCrop(full, 9 / 16, FRAME)).toEqual({ x: 656, y: 0, width: 608, height: 1080 });
    expect(reshapeCrop(full, 1, FRAME)).toEqual({ x: 420, y: 0, width: 1080, height: 1080 });
    expect(reshapeCrop(full, 16 / 9, FRAME)).toEqual(full);
  });

  it("converts display shapes for clips without square pixels", () => {
    const frame = { width: 720, height: 576 };
    const ratio = cropPixelRatio("ratio1x1", null, frame, 1048 / 720, 1)!;
    expect(reshapeCrop({ x: 0, y: 0, ...frame }, ratio, frame)).toEqual({
      x: 162, y: 0, width: 396, height: 576,
    });
    // "Source" is always the clip's own shape.
    expect(cropPixelRatio("original", null, frame, 1048 / 720, 1)).toBeCloseTo(720 / 576);
  });

  it("lets a typed output size win over the chosen shape", () => {
    expect(cropPixelRatio("free", null, FRAME)).toBeNull();
    expect(cropPixelRatio("free", 2560 / 480, FRAME)).toBeCloseTo(2560 / 480);
  });

  it.each(RATIOS)("keeps the current center for %f", (ratio) => {
    const crop = { x: 700, y: 400, width: 400, height: 200 };
    const next = reshapeCrop(crop, ratio, FRAME);
    expectValid(next);
    expectRatio(next, ratio);
    expect(Math.abs(center(next)[0] - center(crop)[0])).toBeLessThanOrEqual(1);
    expect(Math.abs(center(next)[1] - center(crop)[1])).toBeLessThanOrEqual(1);
    expect(reshapeCrop(next, ratio, FRAME)).toEqual(next);
  });

  it("moves a crop near the border only as far as needed", () => {
    const next = reshapeCrop({ x: 1500, y: 0, width: 400, height: 1080 }, 16 / 9, FRAME);
    expectValid(next);
    expect(right(next)).toBe(1920);
    expect(next.width).toBeGreaterThan(400);
  });

  it("does not shrink while trying several shapes", () => {
    let crop = START;
    for (let i = 0; i < 10; i++) {
      for (const ratio of [1, 4 / 5, 16 / 9]) crop = reshapeCrop(crop, ratio, FRAME);
    }
    expect(crop.width).toBeGreaterThan(START.width * 0.97);
  });
});

describe("typed values", () => {
  it("moves without changing the size", () => {
    for (const ratio of [null, 16 / 9]) {
      expect(setCropField(START, "x", 101, FRAME, ratio)).toEqual({ ...START, x: 102 });
      expect(setCropField(START, "x", 1900, FRAME, ratio)).toEqual({ ...START, x: 1280 });
      expect(setCropField(START, "y", 9999, FRAME, ratio)).toEqual({ ...START, y: 720 });
    }
  });

  it("changes one side of a free crop", () => {
    expect(setCropField(START, "width", 300, FRAME, null)).toEqual({ ...START, width: 300 });
    expect(setCropField(START, "height", 1, FRAME, null).height).toBe(MIN_CROP_PX);
  });

  it("keeps the shape and moves only when there is no room", () => {
    const next = setCropField(START, "width", 1280, FRAME, 16 / 9);
    expect(next).toEqual({ x: 600, y: 300, width: 1280, height: 720 });
    const large = setCropField(START, "height", 1080, FRAME, 16 / 9);
    expect(large).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });
});

describe("monitor layout", () => {
  const room = { width: 1000, height: 1000 };

  it("fits the full frame", () => {
    expect(layoutPicture(room, FRAME, FRAME, null)).toEqual({
      view: { width: 1000, height: 562 },
      layer: { left: 0, top: 0, width: 1000, height: 562 },
    });
  });

  it("fills the visible area with exactly the cropped part", () => {
    const crop = { x: 480, y: 270, width: 960, height: 540 };
    const { view, layer } = layoutPicture(room, FRAME, FRAME, crop);
    expect(view).toEqual({ width: 1000, height: 562 });
    expect(layer).toEqual({ left: -500, top: -281, width: 2000, height: 1124 });
  });

  it("uses display pixels for clips without square pixels", () => {
    const frame = { width: 720, height: 576 };
    const crop = { x: 162, y: 0, width: 396, height: 576 };
    const { view } = layoutPicture(room, { width: 1048, height: 576 }, frame, crop);
    expect(view.width / view.height).toBeCloseTo(1, 2);
  });

  it("is empty until the monitor has a size", () => {
    expect(layoutPicture({ width: -32, height: -32 }, FRAME, FRAME, null).view).toEqual({
      width: 0, height: 0,
    });
  });
});

it("reports borders that lie on the clip border", () => {
  expect(touchedEdges({ x: 0, y: 10, width: 1920, height: 1070 }, FRAME)).toEqual({
    top: false, right: true, bottom: true, left: true,
  });
});
