// @vitest-environment happy-dom
import { act, useLayoutEffect, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultSettings } from "../lib/format";
import { syncClipHistory, type ClipHistory } from "../lib/history";
import { estimatedMbps, INITIAL_RATE_MEMORY, rememberRate } from "../lib/rateMemory";
import type { ExportEstimate, ExportSettings, MediaInfo, Preset, RateControl } from "../types/ipc";
import { ExportInspector } from "./ExportInspector";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TRACK = { left: 100, width: 200 };
const CENTER = TRACK.left + TRACK.width / 2;
const BASE = 10.5;

const media = {
  path: "/clips/clip.mp4",
  durationSeconds: 73.7,
  container: "mp4",
  bitrate: 9_700_000,
  video: {
    codec: "h264", rFrameRate: { num: 60, den: 1 },
    displayWidth: 1920, displayHeight: 1080, cropWidth: 1920, cropHeight: 1080,
  },
  audioTracks: [],
} as unknown as MediaInfo;
const autoEstimate = {
  dimensions: { width: 1920, height: 1080 },
  fps: { num: 60, den: 1 },
  durationSeconds: 73.7,
  encoder: "h264_videotoolbox",
  videoBps: BASE * 1e6,
  audioBps: [],
  estimatedBytes: 98_500_000,
  viability: "green",
  fixes: [],
  notes: [],
} as unknown as ExportEstimate;
const preset = (name: string): Preset => ({ name, settings: createDefaultSettings() });

type InspectorProps = ComponentProps<typeof ExportInspector>;

const seen: { settings: ExportSettings; history: ClipHistory | null } = {
  settings: createDefaultSettings(),
  history: null,
};
let update: (next: ExportSettings) => void;

/** The parts of App that the rate controls depend on. */
function Harness({ rate, ...props }: { rate: RateControl } & Partial<InspectorProps>) {
  const [settings, setSettings] = useState<ExportSettings>(() => ({
    ...createDefaultSettings(),
    rateControl: rate,
  }));
  const [stored, setStored] = useState(INITIAL_RATE_MEMORY);
  const memory = rememberRate(stored, settings.rateControl);
  if (memory !== stored) setStored(memory);
  const [dragging, setDragging] = useState(false);
  update = setSettings;
  useLayoutEffect(() => {
    seen.settings = settings;
    seen.history = syncClipHistory(
      seen.history,
      media,
      {
        settings, cropAspect: "free", customCropAspectRatio: null,
        aspectRatioLocked: true, baseResolution: "matchSource", activePreset: null,
      },
      dragging
    );
  }, [settings, dragging]);
  const auto = props.autoEstimate ?? autoEstimate;
  const all = {
    media, settings, rateMemory: memory, estimate: null,
    autoEstimate: auto, baselineMbps: estimatedMbps(auto),
    capabilities: null, builtInPresets: [], customPresets: [], activePreset: null,
    outputFileStem: "clip", outputFolder: "", ffmpegAvailable: true,
    onSettingsChange: setSettings, onEditDrag: setDragging,
    ...props,
  } as unknown as InspectorProps;
  return <ExportInspector {...all} />;
}

let root: Root;
let host: HTMLElement;

const mount = (rate: RateControl, props: Partial<InspectorProps> = {}) =>
  act(() => root.render(<Harness rate={rate} {...props} />));
const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
  host.querySelector<T>(selector);
const labelled = <T extends HTMLElement = HTMLElement>(label: string) => {
  const element = find<T>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Nothing is labelled ${label}`);
  return element;
};
const slider = () => labelled("Video bitrate slider");
const field = () => labelled<HTMLInputElement>("Video bitrate");
const resetButton = () => find("[aria-label='Reset bitrate']");
const button = (text: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const click = (element: HTMLElement) => act(() => element.click());
const pointer = (target: EventTarget, type: string, clientX = 0) =>
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX })
    );
  });
const press = (target: HTMLElement, key: string) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
const setValue = (element: HTMLInputElement | HTMLSelectElement, value: string, event: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(event, { bubbles: true }));
  });
const type = (input: HTMLInputElement, text: string) => {
  act(() => input.focus());
  setValue(input, text, "input");
  press(input, "Enter");
};
const customRate = (videoKbps: number): RateControl => ({ targetBitrate: { videoKbps } });
const fit100: RateControl = { fitToSize: { targetMb: 100, maxQuality: true } };

beforeEach(() => {
  seen.history = null;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    { ...TRACK, right: 300, top: 0, bottom: 28, height: 28, x: 100, y: 0 } as DOMRect
  );
  HTMLElement.prototype.setPointerCapture = vi.fn();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("Bitrate", () => {
  it.each<[string, RateControl]>([
    ["Quality", { quality: "high" }],
    ["Fit to size", fit100],
  ])("rests in the middle for %s", (_, rate) => {
    mount(rate);
    expect(field().value).toBe("10.5");
    expect(slider().style.getPropertyValue("--p")).toBe("50%");
    expect(slider().getAttribute("aria-valuetext")).toBe("10.5 Mbps");
    expect(find("[data-baseline-mark]")).toBeNull();
    expect(resetButton()).toBeNull();
    expect(host.textContent).not.toMatch(/Auto|Looks sharp/);
  });

  it("is hidden for ProRes", () => {
    mount({ quality: "high" });
    act(() => update({ ...seen.settings, codec: "proRes" }));
    expect(find("[aria-label='Video bitrate']")).toBeNull();
    expect(find("[aria-label='Video bitrate slider']")).toBeNull();
  });

  it("stays blank until the bitrate is known, and still takes a number", () => {
    mount({ quality: "high" }, { baselineMbps: null });
    expect(field().value).toBe("");
    type(field(), "8");
    expect(seen.settings.rateControl).toEqual(customRate(8_000));
  });

  it("keeps the exact number typed, also past the right edge", () => {
    mount(fit100);
    type(field(), "12.345");
    expect(seen.settings.rateControl).toEqual(customRate(12_345));
    expect(find("[data-baseline-mark]")).not.toBeNull();
    type(field(), "80");
    expect(seen.settings.rateControl).toEqual(customRate(80_000));
    expect(field().value).toBe("80");
    expect(slider().style.getPropertyValue("--p")).toBe("100%");
  });

  it("goes back when the starting number is typed", () => {
    mount(fit100);
    type(field(), "12");
    type(field(), "10.5");
    expect(seen.settings.rateControl).toEqual(fit100);
  });

  it("doesn't become custom when the number changes under an untouched cursor", () => {
    mount(fit100, { baselineMbps: 10.5 });
    act(() => field().focus());
    mount(fit100, { baselineMbps: 6 });
    expect(field().value).toBe("6");
    act(() => field().blur());
    expect(seen.settings.rateControl).toEqual(fit100);
  });

  it("drags as one Undo step and catches on the middle", () => {
    mount(fit100);
    pointer(slider(), "pointerdown", CENTER);
    expect(slider().setPointerCapture).toHaveBeenCalledWith(1);
    pointer(slider(), "pointermove", CENTER + 4);
    expect(seen.settings.rateControl).toEqual(fit100);
    pointer(slider(), "pointermove", CENTER + 20);
    expect(seen.settings.rateControl).toEqual(customRate(12_600));
    pointer(slider(), "pointermove", CENTER - 4);
    expect(seen.settings.rateControl).toEqual(fit100);
    // Over the number field, left of the slider.
    pointer(slider(), "pointermove", TRACK.left - 60);
    expect(seen.settings.rateControl).toEqual(customRate(500));
    pointer(slider(), "pointermove", CENTER + 50);
    expect(seen.history?.edits.past).toHaveLength(0);
    pointer(window, "pointerup");
    expect(seen.settings.rateControl).toEqual(customRate(15_800));
    expect(seen.history?.edits.past).toHaveLength(1);
    expect(seen.history?.edits.past[0].settings.rateControl).toEqual(fit100);

    pointer(slider(), "pointermove", CENTER);
    expect(seen.settings.rateControl).toEqual(customRate(15_800));
  });

  it("leaves no Undo step when a drag ends in the middle", () => {
    mount(fit100);
    pointer(slider(), "pointerdown", CENTER);
    pointer(slider(), "pointermove", CENTER + 40);
    pointer(slider(), "pointermove", CENTER);
    pointer(window, "pointerup");
    expect(seen.settings.rateControl).toEqual(fit100);
    expect(seen.history?.edits.past).toHaveLength(0);
  });

  it("uses the arrow keys without stepping through frames", () => {
    mount({ quality: "low" });
    const stepFrame = vi.fn();
    window.addEventListener("keydown", stepFrame);
    press(slider(), "ArrowRight");
    press(slider(), "ArrowRight");
    expect(seen.settings.rateControl).toEqual(customRate(10_700));
    act(() => void window.dispatchEvent(new KeyboardEvent("keyup")));
    expect(seen.history?.edits.past).toHaveLength(1);
    press(slider(), "ArrowLeft");
    press(slider(), "ArrowLeft");
    expect(seen.settings.rateControl).toEqual({ quality: "low" });
    expect(stepFrame).not.toHaveBeenCalled();
    press(slider(), " ");
    expect(stepFrame).toHaveBeenCalledOnce();
    window.removeEventListener("keydown", stepFrame);
  });

  it.each<[string, RateControl]>([
    ["the quality", { quality: "nearLossless" }],
    ["the limit and Best quality", fit100],
  ])("resets to %s", (_, rate) => {
    mount(rate);
    type(field(), "12");
    click(resetButton()!);
    expect(seen.settings.rateControl).toEqual(rate);
    expect(resetButton()).toBeNull();
  });
});

describe("Size and quality with a custom bitrate", () => {
  const fix = {
    changes: [{ codec: "hevc" }], resultingViability: "green",
  } as unknown as ExportEstimate["fixes"][number];
  const tight = {
    ...autoEstimate, viability: "amber", fixes: [fix], notes: ["A note."],
  } as ExportEstimate;

  it("keeps Fit to size and its advice in place", () => {
    mount(fit100, { autoEstimate: tight });
    const section = labelled("Maximum size").closest("section")!;
    const parts = () =>
      [...section.querySelectorAll("p, input, select, button, option")].map((e) => e.textContent);
    const before = parts();
    expect(section.textContent).toContain("100 MB is tight");

    pointer(slider(), "pointerdown", CENTER);
    pointer(slider(), "pointermove", CENTER + 40);
    expect(parts()).toEqual(before);
    expect(labelled("Maximum size").closest(".overridden")).not.toBeNull();
    expect(button("Fit to size").getAttribute("aria-pressed")).toBe("false");
    pointer(window, "pointerup");

    click(button("Fit to size"));
    expect(seen.settings.rateControl).toEqual(fit100);
    expect(find(".overridden")).toBeNull();
    expect(button("Fit to size").getAttribute("aria-pressed")).toBe("true");
  });

  it("returns to Fit to size with a new limit", () => {
    mount(fit100);
    type(field(), "12");
    type(labelled<HTMLInputElement>("Maximum size"), "80");
    expect(seen.settings.rateControl).toEqual({ fitToSize: { targetMb: 80, maxQuality: true } });
    type(field(), "12");
    setValue(labelled<HTMLSelectElement>("Common sizes"), "25", "change");
    expect(seen.settings.rateControl).toEqual({ fitToSize: { targetMb: 25, maxQuality: true } });
  });

  it("shows Custom under Quality until a level is picked", () => {
    mount({ quality: "matchSource" });
    const quality = () => labelled<HTMLSelectElement>("Quality");
    const lines = () => quality().closest("section")!.querySelectorAll("p").length;
    const before = lines();
    type(field(), "12");
    expect(quality().value).toBe("custom");
    expect(quality().selectedOptions[0].textContent).toBe("Custom");
    expect(lines()).toBe(before);
    setValue(quality(), "matchSource", "change");
    expect(seen.settings.rateControl).toEqual({ quality: "matchSource" });
    expect(quality().textContent).not.toContain("Custom");
  });
});

describe("Preset menu", () => {
  it("lists Match source above the groups", () => {
    const onSelectPreset = vi.fn();
    mount({ quality: "matchSource" }, {
      builtInPresets: [preset("Match source"), preset("Everyday sharing")],
      customPresets: [preset("Mine")],
      activePreset: { name: "Match source", builtIn: true },
      onSelectPreset,
    });
    const menu = labelled<HTMLSelectElement>("Preset");
    expect(
      [...menu.children].map((e) => e.getAttribute("label") ?? e.textContent)
    ).toEqual(["Match source", "Built in", "Saved"]);
    expect(menu.querySelector("optgroup[label='Built in']")!.textContent).toBe("Everyday sharing");
    expect(menu.selectedOptions[0].textContent).toBe("Match source");
    setValue(menu, "custom:Mine", "change");
    expect(onSelectPreset).toHaveBeenLastCalledWith(preset("Mine"), false);
  });
});

describe("Remove audio", () => {
  const clip = {
    ...media,
    audioTracks: [0, 1, 2].map((audioIndex) => ({
      audioIndex, streamIndex: audioIndex + 1, displayLabel: `Track ${audioIndex + 1}`,
      codec: "aac", channels: 2, sampleRate: 48000, bitrate: null,
      channelLayout: null, language: null, title: null,
    })),
  };
  const tracks = {
    trackMode: "explicit" as const, audioIndices: [0, 1, 2], mixDown: false,
    sampleRate: { custom: 44100 }, channels: { custom: 1 }, bitrateKbps: 192,
  };

  it.each([false, true])("restores tracks and format with mixDown=%s and clears Solo", (mixDown) => {
    const onToggleSoloAudio = vi.fn();
    mount(fit100, { media: clip, soloAudioTrackIndex: 1, onToggleSoloAudio });
    const audio = { tracks: { ...tracks, mixDown, audioIndices: mixDown ? [0, 2] : [0, 1, 2] } };
    act(() => update({ ...seen.settings, audio }));
    click(button("Remove audio"));
    expect(seen.settings.audio).toBe("mute");
    expect(onToggleSoloAudio).toHaveBeenCalledExactlyOnceWith(1);
    act(() => update({ ...seen.settings, trimIn: 4 }));
    click(button("Include audio"));
    expect(seen.settings.audio).toEqual(audio);
    expect(seen.settings.trimIn).toBe(4);
    expect(onToggleSoloAudio).toHaveBeenCalledTimes(1);
  });

  it("does not restore track indices into a newly loaded clip", () => {
    mount(fit100, { media: clip, soloAudioTrackIndex: null });
    act(() => update({ ...seen.settings, audio: { tracks } }));
    click(button("Remove audio"));
    mount(fit100, { media: { ...clip, audioTracks: clip.audioTracks.slice(0, 1) } });
    click(button("Include audio"));
    expect(seen.settings.audio).toEqual(createDefaultSettings().audio);
  });
});

it("keeps Cancel level with the buttons that replace it", () => {
  const progress = {
    percent: 40, elapsedSeconds: 1, etaSeconds: 5, speed: 2, pass: 1, passes: 1, attempt: 1,
  };
  mount(fit100, { exporting: true, exportProgress: progress });
  const footer = labelled("Export");
  expect(footer.textContent).toContain("5 s left");
  const buttons = [...footer.querySelectorAll("button")];
  expect(buttons.at(-1)!.textContent).toBe("Cancel");
  // Nothing may follow the row with Cancel, or it moves up towards Change.
  for (let el: Element = buttons.at(-1)!.parentElement!; el !== footer; el = el.parentElement!) {
    expect(el.nextElementSibling).toBeNull();
  }
});
