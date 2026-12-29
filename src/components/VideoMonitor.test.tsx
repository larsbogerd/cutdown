// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDefaultSettings } from "../lib/format";
import type { PreviewSession } from "../types/ipc";
import { previewQualitySample } from "../lib/ipc";
import { VideoMonitor } from "./VideoMonitor";

vi.mock("../lib/ipc", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/ipc")>(),
  previewQualitySample: vi.fn(),
  cancelQualitySample: vi.fn().mockResolvedValue(undefined),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

function mount(cropMode: boolean) {
  const props = {
    media: {
      path: "clip.mp4", durationSeconds: 30, audioTracks: [],
      video: {
        rFrameRate: { num: 30, den: 1 }, displayWidth: 1920, displayHeight: 1080,
        cropWidth: 1920, cropHeight: 1080,
      },
    },
    settings: { ...createDefaultSettings(), trimOut: 10 },
    currentTime: 10, trimIn: 0, trimOut: 10, cropMode, crop: null, cropAspect: "free",
    soloAudioTrackIndex: null, onCropChange: vi.fn(), onApplyCrop: vi.fn(), onCancelCrop: vi.fn(),
  } as unknown as ComponentProps<typeof VideoMonitor>;
  act(() => root.render(<VideoMonitor {...props} />));
  return props;
}

it("previews at the export speed, apart from J and L", () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue(undefined);
  const base = mount(false);
  const [onStop, onTimeUpdate] = [vi.fn(), vi.fn()];
  const show = (speed: number, shuttleRate: number, playing = true, videoUrl = "http://preview/a") => {
    act(() => root.render(
      <VideoMonitor
        {...base}
        settings={{ ...base.settings, speed }}
        preview={{ sessionId: "a", strategy: "direct", ready: true, videoUrl, frameBaseUrl: "" } as
          unknown as PreviewSession}
        previewAudio={{ level: 100, muted: false }}
        playing={playing}
        shuttleRate={shuttleRate}
        onStop={onStop}
        onTimeUpdate={onTimeUpdate}
      />
    ));
    return host.querySelector("video")!;
  };
  expect(show(2, 0).playbackRate).toBe(2);
  expect(show(2, 0).preservesPitch).toBe(true);
  expect(show(0.5, 0).playbackRate).toBe(0.5);
  expect(show(20, 0).playbackRate).toBe(8);
  expect(show(NaN, 0).playbackRate).toBe(1);
  // L starts at normal speed, whatever the export does.
  expect(show(2, 1).playbackRate).toBe(1);
  expect(show(2, 4).playbackRate).toBe(4);
  expect(show(2, 0).playbackRate).toBe(2);
  // Loading another source resets the rate to the default one.
  expect(show(2, 0, true, "http://preview/a?a=1").defaultPlaybackRate).toBe(2);
  // Changing the speed doesn't touch play or pause.
  show(2, 0, false);
  pause.mockClear();
  show(4, 0, false);
  expect(pause).not.toHaveBeenCalled();
});

it.each(["Enter", "Escape"])("handles %s after keyboard selection without stealing arrow keys", (key) => {
  const props = mount(true);
  const picker = host.querySelector("select")!;
  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => { picker.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  picker.focus();
  expect(press("ArrowDown")).toBe(false);
  act(() => {
    picker.value = "ratio1x1";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(props.onCropChange).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(picker);
  expect(press("ArrowUp")).toBe(false);
  expect(press(key)).toBe(true);
  expect(props.onApplyCrop).toHaveBeenCalledTimes(key === "Enter" ? 1 : 0);
  expect(props.onCancelCrop).toHaveBeenCalledTimes(key === "Escape" ? 1 : 0);
});

it("shows sample errors as alerts and refreshes inside the picture", async () => {
  const props = mount(false);
  vi.mocked(previewQualitySample)
    .mockRejectedValueOnce(new Error("Sample failed"))
    .mockResolvedValueOnce({ source: "source.png", sample: "sample.png", estimate: false });
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
    await act(async () => button.click());
  };
  await click("Preview quality");
  expect(previewQualitySample).toHaveBeenCalledWith(expect.any(String), props.media, props.settings, 10);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Sample failed");
  const dismiss = host.querySelector('[aria-label="Dismiss quality preview"]');
  await click("Refresh");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[aria-label="Dismiss quality preview"]')).toBe(dismiss);
  const picture = host.querySelector(".bg-black")!;
  expect(picture.querySelector('[alt="Encoded sample"]')).toBeTruthy();
});

it("can't sample the quality of a GIF", () => {
  const props = mount(false);
  const settings = { ...props.settings, codec: "gif" as const, container: "gif" as const };
  act(() => root.render(<VideoMonitor {...props} settings={settings} />));
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Preview quality"))!;
  expect(button.disabled).toBe(true);
  expect(button.title).toBe("Preview quality isn't available for GIF");
  act(() => button.click());
  expect(previewQualitySample).not.toHaveBeenCalled();
});
