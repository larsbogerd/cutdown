// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItemView } from "../types/ipc";
import { createDefaultSettings } from "../lib/format";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ipcMocks = vi.hoisted(() => ({
  clipThumbnail: vi.fn(),
}));

vi.mock("../lib/ipc", async (load) => {
  const actual = await load<typeof import("../lib/ipc")>();
  return {
    ...actual,
    clipThumbnail: ipcMocks.clipThumbnail,
  };
});

const { BatchQueuePanel } = await import("./BatchQueueDrawer");
const { MAX_CONCURRENT_THUMBNAILS, resetThumbnailLoaderForTests } = await import(
  "./QueueThumbnail"
);

function makeItems(count: number): QueueItemView[] {
  return Array.from({ length: count }, (_, idx) => ({
    item: {
      id: idx + 1,
      source: `/clips/clip-${idx + 1}.mp4`,
      destination: `/out/clip-${idx + 1}.mp4`,
      folder: null,
      status: "pending",
      settings: { ...createDefaultSettings(), trimIn: idx },
    },
    fileName: `clip-${idx + 1}.mp4`,
    durationSeconds: 10,
    resolutionLabel: "1920 × 1080",
    estimatedBytes: 1_000_000,
    audioTrackCount: 1,
    progress: null,
  }));
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  resetThumbnailLoaderForTests();
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:thumb");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetThumbnailLoaderForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderQueue(items: QueueItemView[]) {
  act(() =>
    root.render(
      <BatchQueuePanel
        items={items}
        running={false}
        editingItemId={null}
        editingItemUnsaved={false}
        hasActiveClip={false}
        activePresetName={null}
        isDragOverQueue={false}
        panelRef={{ current: null }}
        onClose={vi.fn()}
        onStartQueue={vi.fn()}
        onStopQueue={vi.fn()}
        onAddCurrentClip={vi.fn()}
        onAddMultipleFiles={vi.fn()}
        onClearFinished={vi.fn()}
        onSelectItem={vi.fn()}
        onReorderItem={vi.fn()}
        onDuplicateItem={vi.fn()}
        onRetryItem={vi.fn()}
        onCancelItem={vi.fn()}
        onRemoveItem={vi.fn()}
        onRevealOutput={vi.fn()}
        onInspectLog={vi.fn()}
      />
    )
  );
}

describe("QueueThumbnail concurrency & lazy loading", () => {
  it("bounds peak concurrent thumbnail IPC calls on a 120-row queue and drops unmounted work", async () => {
    // Exercise the fallback path when IntersectionObserver is unavailable.
    vi.stubGlobal("IntersectionObserver", undefined);

    let active = 0;
    let peak = 0;
    const pending: Array<() => void> = [];
    ipcMocks.clipThumbnail.mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          pending.push(() => {
            active -= 1;
            resolve(new Blob(["jpeg"], { type: "image/jpeg" }));
          });
        })
    );

    renderQueue(makeItems(120));

    // Only MAX_CONCURRENT_THUMBNAILS requests should be in flight at once.
    expect(ipcMocks.clipThumbnail).toHaveBeenCalledTimes(MAX_CONCURRENT_THUMBNAILS);
    expect(peak).toBe(MAX_CONCURRENT_THUMBNAILS);

    // Finish the first batch and verify the next batch starts without exceeding the cap.
    const firstBatch = pending.splice(0, MAX_CONCURRENT_THUMBNAILS);
    await act(async () => {
      for (const finish of firstBatch) finish();
    });
    expect(peak).toBe(MAX_CONCURRENT_THUMBNAILS);
    expect(ipcMocks.clipThumbnail).toHaveBeenCalledTimes(MAX_CONCURRENT_THUMBNAILS * 2);

    // Collapsing/unmounting the queue drops all remaining queued rows before IPC runs.
    act(() => root.unmount());
    const remainingInFlight = pending.splice(0);
    await act(async () => {
      for (const finish of remainingInFlight) finish();
    });
    expect(ipcMocks.clipThumbnail).toHaveBeenCalledTimes(MAX_CONCURRENT_THUMBNAILS * 2);
  });

  it("lazily loads only intersecting rows when IntersectionObserver is available", async () => {
    const observers: Array<{
      el: Element;
      callback: IntersectionObserverCallback;
    }> = [];

    class FakeIntersectionObserver {
      callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(el: Element) {
        observers.push({ el, callback: this.callback });
      }
      unobserve() {}
      disconnect() {}
    }

    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);

    let active = 0;
    let peak = 0;
    const pending: Array<() => void> = [];
    ipcMocks.clipThumbnail.mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          pending.push(() => {
            active -= 1;
            resolve(new Blob(["jpeg"], { type: "image/jpeg" }));
          });
        })
    );

    renderQueue(makeItems(60));
    expect(observers).toHaveLength(60);
    // No rows are intersecting yet, so zero thumbnail IPC calls are made.
    expect(ipcMocks.clipThumbnail).not.toHaveBeenCalled();

    // Mark the first 6 rows visible: only 3 run concurrently; rows 4..6 wait in queue.
    const emit = (index: number, isIntersecting: boolean) => {
      const obs = observers[index];
      act(() =>
        obs.callback(
          [{ isIntersecting, target: obs.el } as IntersectionObserverEntry],
          {} as IntersectionObserver
        )
      );
    };
    for (let i = 0; i < 6; i += 1) emit(i, true);
    expect(ipcMocks.clipThumbnail).toHaveBeenCalledTimes(MAX_CONCURRENT_THUMBNAILS);
    expect(peak).toBe(MAX_CONCURRENT_THUMBNAILS);

    // Rows 4..6 scroll out of view before their turn -> dropped before IPC is invoked.
    for (let i = 3; i < 6; i += 1) emit(i, false);
    const activeResolvers = pending.splice(0);
    await act(async () => {
      for (const finish of activeResolvers) finish();
    });
    expect(ipcMocks.clipThumbnail).toHaveBeenCalledTimes(MAX_CONCURRENT_THUMBNAILS);
  });
});
