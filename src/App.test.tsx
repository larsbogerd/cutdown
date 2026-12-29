// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppSettings,
  ExportSettings,
  MediaInfo,
  PreviewSession,
  QueueItemStatus,
  QueueItemView,
  QueueStateEvent,
} from "./types/ipc";
import { createDefaultSettings, createMatchSourceSettings } from "./lib/format";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const updaterMocks = vi.hoisted(() => ({
  check: vi.fn(),
  relaunch: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (load) => {
  const actual = await load<typeof import("@tauri-apps/api/core")>();
  return { ...actual, invoke: updaterMocks.invoke };
});
vi.mock("@tauri-apps/plugin-updater", () => ({ check: updaterMocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: updaterMocks.relaunch }));

const backend = vi.hoisted(() => ({
  queueList: vi.fn(),
  queueAdd: vi.fn(),
  queueUpdate: vi.fn(),
  queueBulkAdd: vi.fn(),
  pickMultipleVideoFiles: vi.fn(),
  pickVideoFile: vi.fn(),
  suggestOutputPath: vi.fn(),
  queueStart: vi.fn(),
  queueRetry: vi.fn(),
  queueCancelItem: vi.fn(),
  queueDuplicate: vi.fn(),
  onQueueUpdated: vi.fn(),
  startExport: vi.fn(),
  setUnsavedEdits: vi.fn(),
  probeClip: vi.fn(),
  preparePreview: vi.fn(),
  releasePreview: vi.fn(),
  estimateExport: vi.fn(),
  saveCustomPreset: vi.fn(),
  clipThumbnail: vi.fn(),
  confirmAction: vi.fn(),
  openDownloadPage: vi.fn(),
  ffmpegStatus: { available: true, manualUpdate: null as "portable" | "linux_package" | null },
  appSettings: {} as Partial<AppSettings>,
}));

vi.mock("./lib/ipc", async (load) => {
  const actual = await load<typeof import("./lib/ipc")>();
  const { ffmpegStatus, appSettings: _, ...calls } = backend;
  return {
    ...actual,
    ...calls,
    getAppBootstrap: async () => {
      const boot = await actual.getAppBootstrap();
      return {
        ...boot,
        settings: { ...boot.settings, ...backend.appSettings },
        ffmpegStatus: { ...actual.unavailableFfmpeg(""), ...ffmpegStatus },
      };
    },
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
    id, source: "/clips/clip.mp4", destination: `/out/part${id}.mp4`, folder: "/clips", status,
    settings: { ...createDefaultSettings(), trimIn: 20, trimOut: 30 },
  },
  fileName: "clip.mp4", durationSeconds: 10, resolutionLabel: null,
  estimatedBytes: null, audioTrackCount: null, progress: null,
});
const withStatus = (id: number, status: QueueItemStatus) => {
  items = items.map((v) => (v.item.id === id ? { ...v, item: { ...v.item, status } } : v));
};
const failure = { kind: "other", summary: "Disk full", ffmpegCommand: "ffmpeg -i", ffmpegStderr: "" } as const;
let publish: (event: QueueStateEvent) => void;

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
const field = (label: string) =>
  document.querySelector<HTMLInputElement>(`[aria-label='${label}']`)!;
const type = (label: string, text: string) => {
  const input = field(label);
  act(() => input.focus());
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
};
const setEnd = async (time: string) => {
  const input = type("End time", time);
  act(() => input.blur());
  await settle();
};
const inDialog = async (text: string) => {
  const found = [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === text)!;
  act(() => found.click());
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
  backend.appSettings = {};
  backend.ffmpegStatus.available = true;
  backend.ffmpegStatus.manualUpdate = null;
  updaterMocks.invoke.mockResolvedValue(true);
  updaterMocks.check.mockResolvedValue(null);
  updaterMocks.relaunch.mockResolvedValue(undefined);
  backend.queueBulkAdd.mockImplementation(async () => state());
  backend.pickMultipleVideoFiles.mockResolvedValue(["/other/a.mp4", "/other/b.mp4"]);
  backend.suggestOutputPath.mockImplementation(
    async (source: string, folder: string | null) =>
      `${folder ?? "/clips"}/${source.split("/").at(-1)!.replace(/\.[^.]+$/, "_cutdown.mp4")}`
  );
  backend.queueList.mockImplementation(async () => state());
  backend.queueStart.mockResolvedValue(undefined);
  backend.onQueueUpdated.mockImplementation(async (handler: typeof publish) => {
    publish = handler;
    return () => {};
  });
  backend.setUnsavedEdits.mockResolvedValue(undefined);
  backend.probeClip.mockImplementation(async () => ({ ...media }));
  backend.preparePreview.mockRejectedValue("No preview");
  backend.releasePreview.mockResolvedValue(undefined);
  backend.estimateExport.mockRejectedValue("No estimate");
  backend.clipThumbnail.mockRejectedValue("No thumbnail");
  backend.confirmAction.mockResolvedValue(true);
  backend.openDownloadPage.mockResolvedValue(undefined);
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

describe("export speed", () => {
  const speed = () => host.querySelector<HTMLSelectElement>("[aria-label=Speed]")!;
  const setSpeed = async (value: string) => {
    act(() => {
      speed().value = value;
      speed().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key, ...init })));
    await settle();
  };

  it("marks a queue item as unsaved, and Undo restores it", async () => {
    await open(queued(1));
    expect(presetName()).toBe("Everyday sharing");
    await setSpeed("2");
    expect(unsavedRows()).toHaveLength(1);
    expect(presetName()).toBe("Custom settings");
    await press("z", { ctrlKey: true });
    expect(speed().value).toBe("1");
    expect(unsavedRows()).toHaveLength(0);
    expect(presetName()).toBe("Everyday sharing");
    await press("z", { ctrlKey: true, shiftKey: true });
    expect(speed().value).toBe("2");
    expect(unsavedRows()).toHaveLength(1);
    await click("Update in queue");
    expect(items[0].item.settings.speed).toBe(2);
    expect(unsavedRows()).toHaveLength(0);
  });

  it("shows the source range, exported length and speed in the queue", async () => {
    const view = queued(1);
    const settings = { ...view.item.settings, trimOut: null, speed: 2 };
    await open({ ...view, item: { ...view.item, settings }, durationSeconds: 20 });
    const row = button("Edit part1.mp4").textContent;
    // From 20 seconds to the end of a one-minute clip.
    expect(row).toContain("00:20:00 to 01:00:00");
    expect(row).toContain("00:20:00");
    expect(row).toContain("2×");
  });

  it("plays at that speed with Space, and at its own speed with L", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    backend.preparePreview.mockResolvedValue({
      sessionId: "a", strategy: "direct", ready: true, videoUrl: "http://preview/a",
      frameBaseUrl: "", filmstripUrl: "", audioTracks: [], durationSeconds: 60,
    });
    await open(queued(1));
    await setSpeed("0.5");
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    const video = host.querySelector("video")!;
    await press(" ");
    expect(play).toHaveBeenCalled();
    expect(video.playbackRate).toBe(0.5);
    await press("l");
    expect(video.playbackRate).toBe(1);
    await press("l");
    expect(video.playbackRate).toBe(2);
    await press("k");
    await press(" ");
    expect(video.playbackRate).toBe(0.5);
    play.mockRestore();
  });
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

const presetName = () => {
  const select = document.querySelector<HTMLSelectElement>("[aria-label='Preset']")!;
  return select.selectedOptions[0].textContent;
};

describe("export while the queue runs", () => {
  const setRunning = async (running: boolean) => {
    withStatus(2, running ? "running" : "cancelled");
    act(() => publish({ items, running }));
    await settle();
  };

  it("disables Export with a reason, also for the shortcut", async () => {
    await open(queued(1), queued(2));
    expect(button("Export").disabled).toBe(false);
    await setRunning(true);
    expect(button("Export").disabled).toBe(true);
    expect(button("Export").title).toBe("Wait for the queue to finish or stop it first.");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", ctrlKey: true })));
    await settle();
    expect(backend.startExport).not.toHaveBeenCalled();
    expect(host.querySelector("[aria-label='Dismiss']")).toBeNull();

    // Stop queue ends the run before its last item has stopped.
    act(() => publish({ items, running: false }));
    expect(button("Export").disabled).toBe(true);
    await setRunning(false);
    expect(button("Export").disabled).toBe(false);
    expect(button("Export").title).toBe("");
  });

  const failExport = async () => {
    backend.startExport.mockRejectedValueOnce(failure);
    await click("Export");
    expect(host.textContent).toContain("View error log");
  };

  it("clears an old export error when the queue finishes", async () => {
    await open(queued(1), queued(2));
    await failExport();
    await setRunning(true);
    expect(host.textContent).toContain("View error log");
    await setRunning(false);
    expect(host.textContent).not.toContain("View error log");
    expect(host.textContent).not.toContain("Disk full");
  });

  it.each(["Edit part2.mp4", "Close clip"])("clears an old export error on %s", async (action) => {
    await open(queued(1), queued(2));
    await failExport();
    await click(action);
    expect(host.textContent).not.toContain("View error log");
  });

  it("does not report the log of a queue item as an export error", async () => {
    await open(queued(1), queued(2, { failed: failure }));
    await click("Log");
    expect(dialog()!.textContent).toContain("part2.mp4");
    expect(host.textContent).not.toContain("View error log");
  });
});

describe("queue rows", () => {
  it("shows the saved file name in the row and its log", async () => {
    const result = {
      outputPath: "/out/part2_2.mp4", sizeBytes: 5_000_000, encoder: "libx264",
      attempts: 1, elapsedSeconds: 3, ffmpegCommand: "", ffmpegStderr: "",
    };
    await open(queued(1), queued(2, { completed: result }));
    const row = host.querySelectorAll("li")[1];
    expect(row.textContent).toContain("part2_2.mp4");
    expect(row.textContent).not.toContain("part2.mp4");
    await click("Log");
    expect(dialog()!.querySelector("p")!.textContent).toBe("part2_2.mp4");
  });

  it.each<[string, QueueItemStatus]>([
    ["failed", { failed: failure }],
    ["cancelled", "cancelled"],
  ])("retries a %s item in place", async (_, status) => {
    await open(queued(1), queued(2, status));
    backend.queueRetry.mockImplementationOnce(async (id: number) => {
      withStatus(id, "pending");
      return state();
    });
    expect(() => button("Retry part1.mp4")).toThrow();
    await click("Retry part2.mp4");
    expect(backend.queueRetry).toHaveBeenCalledExactlyOnceWith(2);
    expect(backend.queueUpdate).not.toHaveBeenCalled();
    expect(host.querySelectorAll("li")[1].textContent).toContain("Waiting");
    expect(() => button("Retry part2.mp4")).toThrow();
    button("Export 2 items");
  });

  it("cancels only the running item from its row", async () => {
    await open(queued(1), queued(2, "running"));
    backend.queueCancelItem.mockImplementationOnce(async () => state());
    expect(() => button("Cancel part1.mp4")).toThrow();
    await click("Cancel part2.mp4");
    expect(backend.queueCancelItem).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("shows audio choices and which settings Add files uses", async () => {
    await open(queued(1), { ...queued(2), audioTrackCount: 3 });
    const rows = host.querySelectorAll("li");
    expect(rows[0].textContent).not.toContain("track");
    expect(rows[1].textContent).toContain("1 of 3 tracks");
    expect(button("Add files").title).toBe('Add other clips with the preset "Everyday sharing"');
  });

  it("keeps the queue count readable on the pressed button", async () => {
    await open(queued(1));
    const count = () => button("Queue1").querySelector("span")!.className;
    expect(count()).toBe("text-ink");
    await click("Queue1");
    expect(count()).toBe("text-ink-2");
  });
});

describe("opening a queue item", () => {
  it("keeps Match source, also for a clip in another format", async () => {
    backend.probeClip.mockImplementation(async () => ({
      ...media, container: "mov", video: { ...media.video, codec: "hevc" },
    }));
    const settings = { ...createMatchSourceSettings(), trimIn: 5 };
    const view = queued(1);
    await open({ ...view, item: { ...view.item, settings } });
    expect(presetName()).toBe("Match source");
    expect(unsavedRows()).toHaveLength(0);
  });

  it("still shows custom settings when no preset fits", async () => {
    const view = queued(1);
    const settings: ExportSettings = { ...view.item.settings, fps: { custom: { num: 24, den: 1 } } };
    await open({ ...view, item: { ...view.item, settings } });
    expect(presetName()).toBe("Custom settings");
  });

  const at = (id: number, trimIn: number) => {
    const view = queued(id);
    return { ...view, item: { ...view.item, settings: { ...view.item.settings, trimIn } } };
  };
  const session = (id: string) =>
    ({
      sessionId: id, strategy: "direct", ready: true, videoUrl: `http://preview/${id}`,
      frameBaseUrl: "", filmstripUrl: "", audioTracks: [], durationSeconds: 60,
    }) as unknown as PreviewSession;
  const playhead = () => host.querySelector("[aria-label='Playhead position']")!.textContent;

  it("reuses the preview and playhead for the same source", async () => {
    backend.preparePreview.mockImplementation(async () => session("a"));
    await open(at(1, 20), at(2, 25));
    const video = host.querySelector("video");
    expect(video).not.toBeNull();
    const before = playhead();
    await click("Edit part2.mp4");
    expect(document.querySelector<HTMLInputElement>("[aria-label='Start time']")!.value).toContain("25");
    expect(playhead()).toBe(before);

    backend.queueDuplicate.mockImplementationOnce(async () => {
      items = [...items, at(3, 25)];
      return { state: state(), duplicatedItemId: 3 };
    });
    await click("Duplicate part2.mp4");
    expect(host.querySelector("[aria-current]")!.textContent).toContain("part3.mp4");
    expect(host.querySelector("video")).toBe(video);
    expect(backend.preparePreview).toHaveBeenCalledOnce();
  });

  it("lets a preview that is still being prepared finish", async () => {
    let finish!: (value: PreviewSession) => void;
    backend.preparePreview.mockImplementation(() => new Promise((done) => { finish = done; }));
    await open(at(1, 20), at(2, 25));
    await click("Edit part2.mp4");
    expect(backend.preparePreview).toHaveBeenCalledOnce();
    await act(async () => finish(session("a")));
    expect(host.querySelector("video")).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ["the file changed", () =>
      backend.probeClip.mockImplementation(async () => ({ ...media, sizeBytes: 1 }))],
    ["the preview failed", () => backend.preparePreview.mockResolvedValue(session("b"))],
  ])("loads the preview again when %s", async (reason, change) => {
    if (reason !== "the preview failed") {
      backend.preparePreview.mockImplementation(async () => session("a"));
    }
    await open(at(1, 20), at(2, 25));
    change();
    await click("Edit part2.mp4");
    expect(backend.preparePreview).toHaveBeenCalledTimes(2);
  });
});

describe("Export estimates", () => {
  const waitForEstimate = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  const result = {
    dimensions: { width: 1920, height: 1080 }, fps: { num: 60, den: 1 }, speed: 1,
    encoder: "libx264", durationSeconds: 10, estimatedBytes: 44_300_000,
    estimatedBytesMin: 5_000_000, estimatedBytesMax: 45_000_000,
    estimatedVideoBps: 35_440_000, viability: "green", notes: [], fixes: [],
  };
  const footer = () => host.querySelector("section[aria-label=Export]")!;

  it("keeps the previous size and encoder dimmed through the debounce and IPC request", async () => {
    backend.estimateExport.mockResolvedValue(result);
    const item = { ...queued(1), estimatedBytes: result.estimatedBytes };
    await open(item);
    await waitForEstimate();
    expect(host.querySelector("li")?.textContent).toContain("Waiting, ~44.3 MB");
    expect(footer().textContent).toContain("~44.3 MB");
    let finish!: (value: typeof result) => void;
    backend.estimateExport.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await setEnd("0:28");
    const checkPending = () => {
      expect(footer().textContent).not.toContain("Estimating");
      expect(footer().querySelector(".opacity-50")?.textContent).toBe("~44.3 MB");
      expect(host.querySelector("[title=libx264].opacity-50")?.textContent).toBe("CPU (x264)");
    };
    checkPending();
    await waitForEstimate();
    checkPending();
    await act(async () => finish({ ...result, encoder: "h264_videotoolbox", estimatedBytes: 35_440_000 }));
    expect(footer().textContent).toContain("~35.4 MB");
    expect(footer().querySelector(".opacity-50")).toBeNull();
    expect(host.textContent).toContain("Apple Media Engine");
    backend.estimateExport.mockRejectedValueOnce("Estimate failed.");
    await setEnd("0:26");
    await waitForEstimate();
    expect(footer().textContent).toContain("Estimate failed.");
    expect(footer().textContent).not.toContain("~35.4 MB");
    expect(host.textContent).not.toContain("Apple Media Engine");
  });

  it("applies a verified fix directly after choosing Fit under 10 MB", async () => {
    await open(queued(1));
    backend.estimateExport.mockResolvedValue({
      ...result, viability: "red", targetBytes: 10_000_000,
      fixes: [{
        changes: [{ codec: "hevc" }, { resolution: { width: 1280, height: 720 } }],
        resultingViability: "green", slower: false,
      }],
    });
    const presets = host.querySelector<HTMLSelectElement>("[aria-label=Preset]")!;
    act(() => {
      presets.value = "builtIn:Fit under 10 MB";
      presets.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitForEstimate();
    const fix = [...footer().querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Use HEVC at 720p"));
    expect(button("Export").disabled).toBe(true);
    backend.estimateExport.mockResolvedValue({
      ...result, dimensions: { width: 1280, height: 720 },
      estimatedBytes: 9_975_000, targetBytes: 10_000_000,
    });
    act(() => fix!.click());
    expect(fix!.disabled).toBe(true);
    expect(host.querySelector<HTMLSelectElement>("[aria-label=Codec]")?.value).toBe("hevc");
    expect(host.querySelector<HTMLSelectElement>("[aria-label=Resolution]")?.value).toBe("720");
    await waitForEstimate();
    expect(footer().textContent).toContain("~9.97 MB");
    expect(footer().textContent).not.toContain("Use HEVC at 720p");
  });
});

it("keeps a failed preset save in the form without a global banner", async () => {
  backend.saveCustomPreset.mockRejectedValueOnce("Presets are read-only.");
  await open(queued(1));
  await click("Save these settings as a preset");
  const name = host.querySelector<HTMLInputElement>("[aria-label='Preset name']")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "My preset");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Save");
  expect(name.isConnected).toBe(true);
  expect(name.value).toBe("My preset");
  expect(host.querySelector("form [role=alert]")?.textContent).toBe("Presets are read-only.");
  expect(host.textContent?.match(/Presets are read-only/g)).toHaveLength(1);
});

it("uses the source's frame rate and hours for the editor, split and queue", async () => {
  backend.probeClip.mockResolvedValue({ ...media, durationSeconds: 3600 });
  const row = queued(1);
  row.item.settings.trimIn = 20.55;
  row.item.settings.fps = { custom: { num: 24, den: 1 } };
  row.durationSeconds = 9.45;
  await open(row);
  expect(button("Edit part1.mp4").textContent).toContain("00:00:20:33 to 00:00:30:00");
  expect(button("Edit part1.mp4").textContent).toContain("00:00:09:27");
  expect(host.querySelector<HTMLInputElement>("[aria-label='Start time']")?.value).toBe("00:00:20:33");
  expect(host.querySelector<HTMLInputElement>("[aria-label='End time']")?.value).toBe("00:00:30:00");
  await click("Forward 1 second");
  expect(host.querySelector("[aria-label='Playhead position']")?.textContent).toBe("00:00:21:33");
  await click("Split");
  expect(dialog()!.textContent).toContain("Split at 00:00:21:33");
  expect(dialog()!.textContent).toContain("00:00:20:33 to 00:00:21:33");
  expect(dialog()!.textContent).toContain("00:00:08:27");
  expect(dialog()!.textContent).not.toContain("21.550");
});

describe("editing while another clip loads", () => {
  /** Opens part1 and starts opening part2, whose probe only ends with `finish`. */
  const openSlowly = async () => {
    const other = queued(2);
    other.item.source = "/clips/other.mp4";
    await open(queued(1), other);
    let finish!: () => Promise<void>;
    backend.probeClip.mockImplementationOnce(
      (path: string) => new Promise((done) => {
        finish = async () => {
          await act(async () => done({ ...media, path }));
          await settle();
        };
      })
    );
    await click("Edit part2.mp4");
    return () => finish();
  };
  const openRow = () => host.querySelector("li [aria-current]")?.textContent;

  it("just opens the clip when nothing changed", async () => {
    const finish = await openSlowly();
    expect(openRow()).toContain("part1.mp4");
    await finish();
    expect(dialog()).toBeNull();
    expect(openRow()).toContain("part2.mp4");
  });

  it("asks about the edit, and Cancel keeps it open", async () => {
    const finish = await openSlowly();
    await setEnd("0:28");
    await finish();
    expect(dialog()!.textContent).toContain("Keep changes to clip.mp4?");
    expect(openRow()).toContain("part1.mp4");
    await inDialog("Cancel");
    expect(dialog()).toBeNull();
    expect(openRow()).toContain("part1.mp4");
    expect(field("End time").value).toBe("00:28:00");
    expect(unsavedRows()).toHaveLength(1);
  });

  it.each([["Update in queue", 28], ["Discard", 30]])("goes on after %s", async (choice, trimOut) => {
    const finish = await openSlowly();
    await setEnd("0:28");
    await finish();
    await inDialog(choice);
    expect(openRow()).toContain("part2.mp4");
    expect(field("End time").value).toBe("00:30:00");
    expect(items.map((v) => v.item.settings.trimOut)).toEqual([trimOut, 30]);
    expect(unsavedRows()).toHaveLength(0);
  });

  it("counts a time that is still being typed and a new file name", async () => {
    let finish = await openSlowly();
    type("End time", "0:28");
    await finish();
    expect(dialog()).not.toBeNull();
    await inDialog("Discard");
    expect(field("End time").value).toBe("00:30:00");

    backend.probeClip.mockImplementationOnce(async () => {
      await new Promise((done) => setTimeout(done, 20));
      return { ...media };
    });
    await click("Edit part1.mp4");
    type("File name", "renamed");
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    expect(dialog()).not.toBeNull();
    expect(field("File name").value).toBe("renamed");
  });

  it("asks only once for edits that were already discarded", async () => {
    const other = queued(2);
    await open(queued(1), other);
    await setEnd("0:28");
    let done!: (value: MediaInfo) => void;
    backend.probeClip.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
    await click("Edit part2.mp4");
    await inDialog("Discard");
    await act(async () => done({ ...media }));
    await settle();
    expect(dialog()).toBeNull();
    expect(openRow()).toContain("part2.mp4");
  });

  it("drops the slow clip when another change is requested", async () => {
    const finish = await openSlowly();
    await setEnd("0:28");
    await click("Close clip");
    await finish();
    await inDialog("Discard");
    expect(openRow()).toBeUndefined();
    expect(host.textContent).toContain("Open a clip to export");
  });

  it("keeps the edits when the same item was loading again", async () => {
    await open(queued(1));
    let done!: (value: MediaInfo) => void;
    backend.probeClip.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
    await click("Edit part1.mp4");
    await setEnd("0:28");
    await act(async () => done({ ...media }));
    await settle();
    expect(dialog()).toBeNull();
    expect(field("End time").value).toBe("00:28:00");
    expect(unsavedRows()).toHaveLength(1);
  });
});

describe("an empty file name", () => {
  it("does not start the queue or lose the chosen folder", async () => {
    await open(queued(1), queued(2));
    type("File name", " ");
    expect(host.textContent).toContain("Enter a file name.");
    expect(button("Export").disabled).toBe(true);
    expect(button("Update in queue").disabled).toBe(true);

    await click("Export 2 items");
    expect(backend.queueUpdate).not.toHaveBeenCalled();
    expect(backend.queueStart).not.toHaveBeenCalled();
    expect(items[0].item.destination).toBe("/out/part1.mp4");
    expect(host.textContent).toContain("Enter a file name before updating the queue item.");
    await click("Add this clip");
    expect(backend.queueAdd).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Enter a file name before adding this clip to the queue.");

    type("File name", "better");
    await click("Export 2 items");
    expect(items[0].item.destination).toBe("/out/better.mp4");
    expect(backend.queueStart).toHaveBeenCalledOnce();
  });

  it("explains itself in the Keep changes dialog", async () => {
    await open(queued(1));
    type("File name", "");
    await click("Close clip");
    await inDialog("Update in queue");
    expect(dialog()!.querySelector("[role=alert]")!.textContent).toContain("Enter a file name");
    expect(backend.queueUpdate).not.toHaveBeenCalled();
  });
});

describe("the folder of added files", () => {
  it.each([
    ["the editor", { rememberLastOutputFolder: true, lastOutputFolder: "/b" }, "/out"],
    ["their source", { rememberLastOutputFolder: false, lastOutputFolder: "/b" }, null],
  ])("is that of %s", async (_, appSettings, folder) => {
    backend.appSettings = appSettings;
    await open(queued(1));
    await click("Add files");
    expect(backend.queueBulkAdd).toHaveBeenCalledExactlyOnceWith(
      ["/other/a.mp4", "/other/b.mp4"], expect.anything(), folder
    );
  });

  it("is the remembered one without a clip, and shows when the item opens", async () => {
    backend.appSettings = { rememberLastOutputFolder: true, lastOutputFolder: "/b" };
    const unnamed = queued(2);
    unnamed.item = { ...unnamed.item, destination: null, folder: "/kept" };
    unnamed.fileName = "unnamed.mp4";
    await open(queued(1), unnamed);
    await click("Edit unnamed.mp4");
    expect(backend.suggestOutputPath).toHaveBeenLastCalledWith("/clips/clip.mp4", "/kept", "mp4");
    expect(host.querySelector("[title='/kept']")).not.toBeNull();
    expect(unsavedRows()).toHaveLength(0);

    await click("Close clip");
    await click("Add files");
    expect(backend.queueBulkAdd.mock.lastCall![2]).toBe("/b");
  });
});

describe("typed trim times", () => {
  const key = (input: HTMLElement, name: string) =>
    act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));

  it.each([
    ["Start time", "00:20:00", "0:22", "00:22:00"],
    ["End time", "00:30:00", "0:28", "00:28:00"],
  ])("%s goes back on Escape and commits on Enter and blur", async (label, before, text, after) => {
    await open(queued(1));
    const input = type(label, text);
    key(input, "Escape");
    await settle();
    expect(document.activeElement).not.toBe(input);
    expect(input.value).toBe(before);
    expect(unsavedRows()).toHaveLength(0);

    // Escape only skips its own blur.
    type(label, text);
    act(() => input.blur());
    expect(input.value).toBe(after);
    expect(unsavedRows()).toHaveLength(1);

    type(label, before);
    key(input, "Enter");
    expect(document.activeElement).not.toBe(input);
    expect(input.value).toBe(before);
    expect(unsavedRows()).toHaveLength(0);
  });

  it("notices one frame at 240 fps, but not a visit to the field", async () => {
    backend.probeClip.mockResolvedValue({
      ...media, video: { ...media.video, rFrameRate: { num: 240, den: 1 } },
    });
    const view = queued(1);
    // Between two frames, so formatting it as a timecode loses a little.
    view.item.settings.trimIn = 20.002;
    await open(view);
    for (const label of ["Start time", "End time"]) {
      act(() => field(label).focus());
      act(() => field(label).blur());
    }
    expect(unsavedRows()).toHaveLength(0);
    await setEnd("0:29:239");
    expect(unsavedRows()).toHaveLength(1);
    await click("Export 1 item");
    expect(items[0].item.settings.trimOut).toBeCloseTo(30 - 1 / 240, 9);
  });
});

it("steps to the last frame when the duration is rounded down", async () => {
  backend.probeClip.mockResolvedValue({ ...media, durationSeconds: 0.533333 });
  const view = queued(1);
  view.item.settings = { ...view.item.settings, trimIn: 0.5, trimOut: null };
  await open(view);
  for (let i = 0; i < 3; i++) act(() => button("Next frame").click());
  expect(host.querySelector("[aria-label='Playhead position']")!.textContent).toBe("00:00:31");
});

describe("audio of presets and added files", () => {
  const withTracks = (count: number) => ({
    ...media,
    audioTracks: Array.from({ length: count }, (_, audioIndex) => ({
      audioIndex, displayLabel: `Track ${audioIndex + 1}`, bitrate: null,
    })),
  }) as unknown as MediaInfo;
  const tracks = () =>
    [...host.querySelectorAll<HTMLInputElement>("li label input[type=checkbox]")];
  const saved = () => backend.saveCustomPreset.mock.lastCall![0].settings.audio;
  const added = () => backend.queueBulkAdd.mock.lastCall![1].audio;
  const savePreset = async () => {
    await click("Save these settings as a preset");
    type("Preset name", "Mine");
    await click("Save");
    expect(presetName()).toBe("Mine");
  };
  const first = { tracks: expect.objectContaining({ trackMode: "first", audioIndices: [] }) };

  beforeEach(() => {
    backend.saveCustomPreset.mockResolvedValue(undefined);
  });

  it("keeps No audio after every track is deselected", async () => {
    backend.probeClip.mockResolvedValue(withTracks(2));
    await open(queued(1), queued(2));
    act(() => tracks()[0].click());
    expect(host.textContent).toContain("No audio");
    await click("Add files");
    expect(added()).toBe("mute");
    await savePreset();
    expect(saved()).toBe("mute");
    // The preset keeps the editor as it was.
    expect(tracks()).toHaveLength(2);

    await click("Update in queue");
    await click("Close clip");
    await click("Add files");
    expect(added()).toBe("mute");
  });

  it("keeps the default for a clip without audio", async () => {
    const view = queued(1);
    const { audio } = view.item.settings;
    if (audio === "mute") throw new Error();
    view.item.settings.audio = { tracks: { ...audio.tracks, trackMode: "explicit" } };
    await open(view);
    await click("Add files");
    expect(added()).toEqual(first);
    await savePreset();
    expect(saved()).toEqual(first);
  });

  it("uses all tracks of the next clip right after saving them as a preset", async () => {
    backend.pickVideoFile.mockResolvedValue("/clips/next.mp4");
    backend.probeClip.mockResolvedValue(withTracks(2));
    await open(queued(1));
    act(() => tracks()[1].click());
    expect(tracks().map((t) => t.checked)).toEqual([true, true]);
    await savePreset();
    expect(saved()).toEqual({
      tracks: expect.objectContaining({ trackMode: "all", audioIndices: [] }),
    });
    await click("Update in queue");

    backend.probeClip.mockResolvedValue(withTracks(3));
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", ctrlKey: true })));
    await settle();
    expect(presetName()).toBe("Mine");
    expect(tracks().map((t) => t.checked)).toEqual([true, true, true]);
    await click("Add this clip");
    expect(items.at(-1)!.item.settings.audio).toEqual(saved());
  });
});

describe("preview lifecycle on close and rapid reopen", () => {
  const session = (id: string) =>
    ({
      sessionId: id,
      strategy: "proxy",
      ready: false,
      videoUrl: `http://preview/${id}`,
      frameBaseUrl: "",
      filmstripUrl: "",
      audioTracks: [],
      durationSeconds: 60,
    }) as unknown as PreviewSession;

  it("releases the active preview on close and orders rapid reopen sequences", async () => {
    let finishFirst!: (value: PreviewSession) => void;
    backend.preparePreview
      .mockImplementationOnce(
        () =>
          new Promise<PreviewSession>((resolve) => {
            finishFirst = resolve;
          })
      )
      .mockResolvedValueOnce(session("second"));

    await open(queued(1), {
      ...queued(2),
      item: { ...queued(2).item, source: "/clips/other.mp4" },
    });
    expect(backend.preparePreview).toHaveBeenCalledTimes(1);
    const firstSeq = backend.preparePreview.mock.calls[0][2] as number;

    // Closing while preparation is still in flight notifies Rust with a higher seq.
    await click("Close clip");
    expect(backend.releasePreview).toHaveBeenCalledTimes(1);
    const [releasedId, releaseSeq] = backend.releasePreview.mock.calls[0];
    expect(releasedId).toBeNull();
    expect(releaseSeq).toBeGreaterThan(firstSeq);

    // Late resolution of the closed clip's preview is ignored.
    await act(async () => finishFirst(session("first")));
    expect(host.querySelector("video")).toBeNull();

    // Rapid reopen starts the next clip with a sequence strictly greater than releaseSeq.
    await click("Edit part2.mp4");
    expect(backend.preparePreview).toHaveBeenCalledTimes(2);
    const secondSeq = backend.preparePreview.mock.calls[1][2] as number;
    expect(secondSeq).toBeGreaterThan(releaseSeq);

    // Closing an already-resolved preview passes its sessionId to Rust.
    await click("Close clip");
    expect(backend.releasePreview).toHaveBeenLastCalledWith(
      "second",
      expect.any(Number)
    );
  });
});

describe("updater safety on Windows and Debian", () => {
  const originalUserAgent = navigator.userAgent;

  beforeEach(async () => {
    const { resetUpdaterForTests } = await import("./lib/updater");
    resetUpdaterForTests();
  });

  afterEach(async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: originalUserAgent,
      configurable: true,
    });
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    const { resetUpdaterForTests } = await import("./lib/updater");
    resetUpdaterForTests();
  });

  async function triggerAvailableUpdate() {
    const { checkForUpdates } = await import("./lib/updater");
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    try {
      await act(async () => {
        await checkForUpdates();
      });
    } finally {
      delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    }
    await settle();
  }

  it("prompts before Windows install when work is created mid-download and blocks edits during install handoff", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      configurable: true,
    });

    let finishDownload!: () => void;
    let finishInstall!: () => void;
    const fakeUpdate = {
      version: "0.3.3",
      date: "2026-12-28T12:00:00Z",
      body: "Bug fixes",
      close: vi.fn().mockResolvedValue(undefined),
      download: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDownload = resolve;
          })
      ),
      install: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishInstall = resolve;
          })
      ),
    };
    updaterMocks.check.mockResolvedValue(fakeUpdate);

    // Start with NO clip open and empty queue.
    items = [];
    await act(async () => root.render(<App />));
    await settle();
    await triggerAvailableUpdate();

    // Click Update to 0.3.3 while idle: starts downloading without prompting.
    await click("Update to 0.3.3");
    expect(fakeUpdate.download).toHaveBeenCalledOnce();
    expect(backend.confirmAction).not.toHaveBeenCalled();

    // Mid-download, the user queues an item!
    items = [queued(1)];
    act(() => publish({ items, running: false }));
    await settle();

    // User cancels the post-download confirmation prompt.
    backend.confirmAction.mockResolvedValueOnce(false);
    await act(async () => finishDownload());
    await settle();

    expect(backend.confirmAction).toHaveBeenCalledOnce();
    expect(fakeUpdate.install).not.toHaveBeenCalled();
    expect(fakeUpdate.close).not.toHaveBeenCalled();
    // The downloaded update stays ready to install without re-downloading.
    expect(button("Install 0.3.3")).toBeDefined();

    // Now the user confirms installing: enters installing handoff without re-downloading.
    backend.confirmAction.mockResolvedValueOnce(true);
    await click("Install 0.3.3");
    expect(fakeUpdate.download).toHaveBeenCalledOnce();
    expect(fakeUpdate.install).toHaveBeenCalledOnce();

    // During installer handoff, opening a queue item or starting queue exports is blocked.
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true })));
    await settle();
    backend.probeClip.mockClear();
    await click("Edit part1.mp4");
    expect(backend.probeClip).not.toHaveBeenCalled();
    expect(host.querySelector("[aria-label='Close clip']")).toBeNull();
    await click("Export 1 item");
    expect(backend.queueStart).not.toHaveBeenCalled();

    await act(async () => finishInstall());
    await settle();
    expect(fakeUpdate.close).toHaveBeenCalledOnce();
  });

  it("opens the download page instead of auto-installing on Linux .deb installs", async () => {
    backend.ffmpegStatus.manualUpdate = "linux_package";

    const fakeUpdate = {
      version: "0.3.3",
      date: "2026-12-28T12:00:00Z",
      body: "Bug fixes",
      close: vi.fn().mockResolvedValue(undefined),
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockResolvedValue(undefined),
    };
    updaterMocks.check.mockResolvedValue(fakeUpdate);

    items = [];
    await act(async () => root.render(<App />));
    await settle();
    await triggerAvailableUpdate();

    await click("Update to 0.3.3");
    expect(backend.openDownloadPage).toHaveBeenCalledOnce();
    expect(fakeUpdate.download).not.toHaveBeenCalled();
    expect(fakeUpdate.install).not.toHaveBeenCalled();
  });
});

describe("Reaction GIF", () => {
  const select = async (label: string, value: string) => {
    const element = host.querySelector<HTMLSelectElement>(`[aria-label='${label}']`)!;
    act(() => {
      element.value = value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  const gif = {
    container: "gif", codec: "gif", resolution: { maxWidth: 480 },
    fps: { custom: { num: 15, den: 1 } },
    rateControl: { fitToSize: { targetMb: 10, maxQuality: false } },
  };

  it("applies to the open clip and to files added to the queue", async () => {
    await open(queued(1));
    await select("Preset", "builtIn:Reaction GIF");
    expect(presetName()).toBe("Reaction GIF");
    expect(host.textContent).toContain(".gif");
    await click("Update in queue");
    expect(items[0].item.settings).toMatchObject({ ...gif, trimIn: 20, trimOut: 30 });
    await click("Add files");
    expect(backend.queueBulkAdd).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ ...gif, trimIn: 0, trimOut: null }), null
    );
  });

  it("comes back with its preset from the queue", async () => {
    const view = queued(1);
    const settings = { ...view.item.settings, ...gif } as ExportSettings;
    await open({ ...view, item: { ...view.item, settings } });
    expect(presetName()).toBe("Reaction GIF");
    expect(unsavedRows()).toHaveLength(0);
  });
});

describe("timeline exported duration with speed", () => {
  it("shows the exported duration and speed on the kept range bar when speed changes", async () => {
    await open(queued(1));
    const bar = () => host.querySelector("[aria-label='Move the kept range']")!;
    expect(bar().textContent).toBe("00:10:00");

    const speedSelect = host.querySelector<HTMLSelectElement>("[aria-label='Speed']")!;
    act(() => {
      speedSelect.value = "2";
      speedSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(bar().textContent).toBe("00:05:00 (2×)");

    act(() => {
      speedSelect.value = "0.5";
      speedSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(bar().textContent).toBe("00:20:00 (0.5×)");
  });
});
