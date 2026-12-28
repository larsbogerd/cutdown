// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportSettings, MediaInfo, QueueItemStatus, QueueItemView } from "./types/ipc";
import { createDefaultSettings } from "./lib/format";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const backend = vi.hoisted(() => ({
  queueList: vi.fn(),
  queueAdd: vi.fn(),
  queueUpdate: vi.fn(),
  queueStart: vi.fn(),
  setUnsavedEdits: vi.fn(),
  probeClip: vi.fn(),
  preparePreview: vi.fn(),
  estimateExport: vi.fn(),
  clipThumbnail: vi.fn(),
  ffmpegStatus: { available: true },
}));

vi.mock("./lib/ipc", async (load) => {
  const actual = await load<typeof import("./lib/ipc")>();
  const { ffmpegStatus, ...calls } = backend;
  return {
    ...actual,
    ...calls,
    getAppBootstrap: async () => ({
      ...(await actual.getAppBootstrap()),
      ffmpegStatus: { ...actual.unavailableFfmpeg(""), ...ffmpegStatus },
    }),
  };
});

const { default: App } = await import("./App");

const media = {
  path: "/clips/clip.mp4", durationSeconds: 60, container: "mp4", bitrate: 9_000_000,
  video: {
    codec: "h264", rFrameRate: { num: 60, den: 1 },
    displayWidth: 1920, displayHeight: 1080, cropWidth: 1920, cropHeight: 1080,
  },
  audioTracks: [],
} as unknown as MediaInfo;

let items: QueueItemView[];
const state = () => ({ items: [...items], running: false });
const queued = (id: number, status: QueueItemStatus = "pending"): QueueItemView => ({
  item: {
    id, source: "/clips/clip.mp4", destination: `/out/part${id}.mp4`, status,
    settings: { ...createDefaultSettings(), trimIn: 20, trimOut: 30 },
  },
  fileName: "clip.mp4", durationSeconds: 10, resolutionLabel: null,
  estimatedBytes: null, progress: null,
});

let root: Root;
let host: HTMLElement;
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 5)); });
const button = (text: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === text || b.title === text || b.getAttribute("aria-label") === text
  );
  if (!found) throw new Error(`No button ${text}`);
  return found;
};
const click = async (text: string) => {
  act(() => button(text).click());
  await settle();
};
const setEnd = async (time: string) => {
  const input = document.querySelector<HTMLInputElement>("[aria-label='End time']")!;
  act(() => input.focus());
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, time);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => input.blur());
  await settle();
};
const dialog = () => document.querySelector("dialog");
const unsavedRows = () =>
  [...host.querySelectorAll("li")].filter((row) => row.textContent!.includes("Unsaved changes"));

async function open(...views: QueueItemView[]) {
  items = views;
  await act(async () => root.render(<App />));
  await settle();
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true })));
  await click("Edit part1.mp4");
}

beforeEach(() => {
  vi.clearAllMocks();
  backend.queueList.mockImplementation(async () => state());
  backend.queueStart.mockResolvedValue(undefined);
  backend.setUnsavedEdits.mockResolvedValue(undefined);
  backend.probeClip.mockImplementation(async () => ({ ...media }));
  backend.preparePreview.mockRejectedValue("No preview");
  backend.estimateExport.mockRejectedValue("No estimate");
  backend.clipThumbnail.mockRejectedValue("No thumbnail");
  backend.queueUpdate.mockImplementation(
    async (id: number, settings: ExportSettings, destination: string | null) => {
      items = items.map((v) =>
        v.item.id === id
          ? { ...v, item: { ...v.item, settings, destination, status: "pending" } }
          : v
      );
      return state();
    }
  );
  backend.queueAdd.mockImplementation(
    async (_source: string, settings: ExportSettings, destination: string | null) => {
      const view = queued(items.length + 1);
      items = [...items, { ...view, item: { ...view.item, settings, destination } }];
      return state();
    }
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("unsaved edits of a queue item", () => {
  it("marks only the edited row and tells the quit guard", async () => {
    await open(queued(1), queued(2));
    expect(unsavedRows()).toHaveLength(0);
    expect(backend.setUnsavedEdits).not.toHaveBeenCalledWith(true);

    await setEnd("0:28");
    expect(unsavedRows()).toHaveLength(1);
    expect(unsavedRows()[0].textContent).toContain("part1");
    expect(backend.setUnsavedEdits).toHaveBeenLastCalledWith(true);
  });

  it("saves them before the queue starts", async () => {
    await open(queued(1), queued(2));
    await setEnd("0:28");
    await click("Export 2 items");
    expect(backend.queueUpdate).toHaveBeenCalledExactlyOnceWith(
      1, expect.objectContaining({ trimIn: 20, trimOut: 28 }), "/out/part1.mp4"
    );
    expect(backend.queueUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      backend.queueStart.mock.invocationCallOrder[0]
    );
    expect(unsavedRows()).toHaveLength(0);
    expect(backend.setUnsavedEdits).toHaveBeenLastCalledWith(false);
  });

  it("does not start the queue when saving fails", async () => {
    await open(queued(1));
    await setEnd("0:28");
    backend.queueUpdate.mockRejectedValueOnce("Update failed.");
    await click("Export 1 item");
    expect(backend.queueStart).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Update failed.");
  });

  it("starts without saving when nothing changed or the item already finished", async () => {
    await open(queued(1, "cancelled"), queued(2));
    await setEnd("0:28");
    await click("Export 1 item");
    expect(backend.queueUpdate).not.toHaveBeenCalled();
    expect(backend.queueStart).toHaveBeenCalledOnce();
  });

  it("updates the item from the dialog instead of adding a copy", async () => {
    await open(queued(1));
    await setEnd("0:28");
    await click("Close clip");
    expect(dialog()!.textContent).toContain("Update in queue");
    expect(dialog()!.textContent).not.toContain("Add to queue");
    expect(dialog()!.querySelectorAll("[data-initial-focus]")).toHaveLength(1);
    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>("[data-initial-focus]")!.click();
    });
    await settle();
    expect(backend.queueAdd).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(items[0].item.settings.trimOut).toBe(28);
    expect(dialog()).toBeNull();
  });

  it("adds a copy from the dialog while the item is exporting", async () => {
    await open(queued(1, "running"));
    await setEnd("0:28");
    await click("Close clip");
    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>("[data-initial-focus]")!.click();
    });
    await settle();
    expect(backend.queueUpdate).not.toHaveBeenCalled();
    expect(items).toHaveLength(2);
  });
});

it("detaches the open item when its edits are added as a new item", async () => {
  await open(queued(1));
  await setEnd("0:28");
  await click("Add this clip");
  expect(items.map((v) => v.item.settings.trimOut)).toEqual([30, 28]);
  expect(unsavedRows()).toHaveLength(0);
  await click("Export 2 items");
  expect(backend.queueUpdate).not.toHaveBeenCalled();
});

describe("shortcuts", () => {
  const space = (target: HTMLElement) => {
    const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    act(() => void target.dispatchEvent(event));
    return event.defaultPrevented;
  };

  it("lets Space press a button reached with Tab, but not one that was clicked", async () => {
    await open(queued(1));
    const target = button("Close clip");
    expect(space(target)).toBe(false);
    act(() => void target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(space(target)).toBe(true);
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" })));
    expect(space(target)).toBe(false);
    expect(space(document.body)).toBe(true);
  });
});
