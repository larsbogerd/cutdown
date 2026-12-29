// @vitest-environment happy-dom
import { act, useLayoutEffect, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultSettings } from "../lib/format";
import { stepClipHistory, syncClipHistory, type ClipHistory } from "../lib/history";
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
  speed: 1,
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

describe("Saving and deleting presets", () => {
  const name = () => labelled<HTMLInputElement>("Preset name");
  const enterName = (value: string) => setValue(name(), value, "input");
  const openForm = (onSavePreset: InspectorProps["onSavePreset"]) => {
    mount({ quality: "balanced" }, {
      builtInPresets: [preset("Everyday sharing")],
      customPresets: [preset("Mine")],
      onSavePreset,
    });
    click(labelled("Save these settings as a preset"));
  };
  const submit = (text: string) => act(async () => { button(text).click(); });

  it("keeps the typed name and shows validation and save errors in the form", async () => {
    const save = vi.fn().mockRejectedValueOnce({ kind: "other", summary: "Disk full." })
      .mockResolvedValueOnce([]);
    openForm(save);
    enterName(" Everyday sharing ");
    await submit("Save");
    expect(save).not.toHaveBeenCalled();
    expect(name().value).toBe(" Everyday sharing ");
    expect(find("form [role=alert]")?.textContent).toContain("built in");
    enterName("  New name  ");
    expect(find("form [role=alert]")).toBeNull();
    await submit("Save");
    expect(name().value).toBe("  New name  ");
    expect(save).toHaveBeenLastCalledWith("New name");
    expect(find("form [role=alert]")?.textContent).toBe("Disk full.");
    await submit("Save");
    expect(find("form")).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("asks before replacing a custom preset and cancels confirmation on edits", async () => {
    const save = vi.fn();
    openForm(save);
    enterName(" Mine ");
    await submit("Save");
    expect(save).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Overwrite this preset?");
    click(labelled("Cancel"));
    expect(name().value).toBe(" Mine ");
    await submit("Save");
    enterName("Another");
    expect(button("Overwrite")).toBeUndefined();
    enterName("Mine");
    await submit("Save");
    await submit("Overwrite");
    expect(save).toHaveBeenCalledExactlyOnceWith("Mine");
    expect(find("form")).toBeNull();
  });

  it("confirms deletion by name and keeps a failed deletion retryable", async () => {
    const remove = vi.fn().mockRejectedValueOnce(new Error("File locked."));
    mount({ quality: "balanced" }, {
      customPresets: [preset("Mine")],
      activePreset: { name: "Mine", builtIn: false },
      onDeletePreset: remove,
    });
    const trash = () => click(find("[aria-label^=Delete]")!);
    trash();
    expect(host.textContent).toContain("Delete “Mine”?");
    click(labelled("Cancel"));
    expect(remove).not.toHaveBeenCalled();
    trash();
    await submit("Delete");
    expect(remove).toHaveBeenCalledExactlyOnceWith("Mine");
    expect(find("form [role=alert]")?.textContent).toBe("File locked.");
    await submit("Delete");
    expect(find("form")).toBeNull();
  });
});

describe("Speed", () => {
  const select = () => labelled<HTMLSelectElement>("Speed");
  const custom = () => find<HTMLInputElement>("[aria-label='Custom speed']");
  const pick = (value: string) => setValue(select(), value, "change");

  it("sits below Frame rate and offers the presets", () => {
    mount({ quality: "balanced" });
    const labels = [...host.querySelectorAll("select")].map((s) => s.getAttribute("aria-label"));
    expect(labels[labels.indexOf("Frame rate") + 1]).toBe("Speed");
    expect([...select().options].map((o) => o.textContent)).toEqual([
      "0.25×", "0.5×", "0.75×", "1× (normal)", "1.25×", "1.5×", "2×", "4×", "Custom",
    ]);
    expect(select().value).toBe("1");
    expect(custom()).toBeNull();
    pick("0.5");
    expect(seen.settings.speed).toBe(0.5);
    pick("1");
    expect(seen.settings.speed).toBe(1);
  });

  it("takes a custom speed between 0.25 and 8", () => {
    mount({ quality: "balanced" });
    pick("custom");
    expect(custom()!.value).toBe("1");
    expect(seen.settings.speed).toBe(1);
    for (const [typed, speed] of [["1,75", 1.75], ["0.1", 0.25], ["20", 8], ["2", 2]] as const) {
      type(custom()!, typed);
      expect(seen.settings.speed).toBe(speed);
      expect(custom()!.value).toBe(String(speed));
      expect(select().value).toBe("custom");
    }
    pick("4");
    expect(custom()).toBeNull();
  });

  it("follows Undo, Redo and presets away from a custom speed", () => {
    mount({ quality: "balanced" });
    pick("custom");
    type(custom()!, "3");
    const history = seen.history!;
    const undone = stepClipHistory(history, "undo")!;
    act(() => update(undone.present.settings));
    expect(select().value).toBe("1");
    expect(custom()).toBeNull();
    act(() => update(stepClipHistory(undone.history, "redo")!.present.settings));
    expect(custom()!.value).toBe("3");
  });

  it("is named in the export details unless it is normal", () => {
    const details = () => [...labelled("Export").querySelectorAll("span")].map((s) => s.textContent);
    mount({ quality: "balanced" });
    expect(details().some((text) => text?.endsWith("×"))).toBe(false);
    pick("2");
    const texts = details();
    const at = texts.indexOf("2×");
    expect(texts.slice(at - 2, at + 2)).toEqual(["1920×1080", "60 fps", "2×", "H.264"]);
  });
});

describe("Export readout", () => {
  it("reports the likely size and keeps the full range in the tooltip", () => {
    const estimate = {
      ...autoEstimate, estimatedBytes: 44_300_000,
      estimatedBytesMin: 6_000_000, estimatedBytesMax: 133_000_000,
    };
    mount({ quality: "balanced" }, { estimate });
    const footer = labelled("Export");
    expect(footer.textContent).toContain("~44.3 MB");
    expect(footer.textContent).not.toContain("Up to 133 MB");
    expect(footer.querySelector("[title*=range]")?.getAttribute("title")).toContain("133.0 MB");
  });

  it("distinguishes an unreachable request from a soft but usable bitrate", () => {
    const estimate = {
      ...autoEstimate, videoBps: 100_000, estimatedVideoBps: 622_080,
      viability: "amber" as const, estimatedBytes: 7_150_592,
    };
    mount(customRate(100), { estimate });
    expect(field().value).toBe("0.1");
    expect(slider().getAttribute("aria-valuetext")).toBe("0.1 Mbps");
    expect(host.textContent).toContain("Below the encoder");
    expect(host.textContent).toContain("0.623 Mbps");
    expect(host.textContent).not.toContain("May look soft");
    expect(labelled("Export").textContent).toContain("~7.2 MB");
    expect(button("Export").disabled).toBe(false);
    type(field(), "2");
    mount(customRate(2000), { estimate: { ...estimate, estimatedVideoBps: 2_000_000 } });
    expect(host.textContent).toContain("May look soft");
    expect(host.textContent).not.toContain("Below the encoder");
  });

  it("labels CPU exports with the selected encoder and the planner's reason", () => {
    mount({ quality: "matchSource" }, {
      estimate: { ...autoEstimate, encoder: "libx264", cpuReason: "Match source quality" },
    });
    expect(find('[title="Match source quality"]')?.textContent).toBe("CPU (x264)");
    expect(host.textContent).not.toContain("Using CPU for this size");
  });

  it("offers a verified fix directly from a blocked estimate without the slider baseline", () => {
    const fix = {
      changes: [{ resolution: { width: 1280, height: 720 } }],
      resultingViability: "amber", slower: false,
    } as const;
    const onApplyFix = vi.fn();
    const estimate: ExportEstimate = {
      ...autoEstimate, viability: "red", targetBytes: 10_000_000,
      fixes: [{ ...fix, changes: [...fix.changes] }],
    };
    mount({ fitToSize: { targetMb: 10, maxQuality: false } }, {
      estimate, autoEstimate: null, onApplyFix,
    });
    const footer = labelled("Export");
    expect(footer.textContent).toContain("won't fit in 10 MB");
    expect(footer.textContent).toContain("These fixes may look soft.");
    expect(footer.textContent).not.toContain("Fits, but");
    expect(button("Export").disabled).toBe(true);
    const apply = [...footer.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Use 720p"));
    click(apply!);
    expect(onApplyFix).toHaveBeenCalledExactlyOnceWith(fix);
  });

  it("uses the verified limit for the current settings when no picture fix fits", () => {
    const estimate: ExportEstimate = {
      ...autoEstimate, durationSeconds: 600, viability: "red", targetBytes: 10_000_000,
      smallestLimitMb: 14, sameSettingsLimitMb: 87, longestFittingSeconds: 446,
    };
    const rate = { fitToSize: { targetMb: 10, maxQuality: true } };
    mount(rate, { estimate });
    const action = "Use 87 MB with these settings";
    expect(labelled("Export").textContent).toContain("too long for 10 MB");
    mount(rate, { estimate, estimating: true, autoEstimate: null });
    expect(button(action).disabled).toBe(true);
    mount(rate, { estimate });
    click(button(action));
    expect(seen.settings.rateControl).toEqual({ fitToSize: { targetMb: 87, maxQuality: true } });
  });

  it("flags a large ProRes expansion and labels only enlarging options", () => {
    mount({ quality: "balanced" }, {
      settings: { ...createDefaultSettings(), codec: "proRes", container: "mov" },
      media: { ...media, sizeBytes: 137_000_000 },
      estimate: { ...autoEstimate, estimatedBytes: 3_360_000_000 },
    });
    expect(labelled("Export").textContent).toContain("~3.36 GB");
    expect(labelled("Export").textContent).toContain("25× the source size");
    const options = labelled<HTMLSelectElement>("Resolution").options;
    const enlarged = [...options].filter((o) => o.textContent?.includes("(enlarges)"));
    expect(enlarged.map((o) => o.value)).toEqual(["2160", "1440"]);
  });

  it("names WebM audio Opus", () => {
    const track = { audioIndex: 0, displayLabel: "Track 1 (Opus, stereo)", bitrate: null };
    mount({ quality: "balanced" }, {
      settings: { ...createDefaultSettings(), codec: "vp9", container: "webm" },
      media: { ...media, audioTracks: [track as MediaInfo["audioTracks"][number]] },
    });
    expect(labelled("Export").textContent).toContain("Opus");
    expect(host.textContent).not.toContain("OPUS");
  });

  it("omits a sub-second ETA at 37 percent", () => {
    const progress = { percent: 37, etaSeconds: 0.1 } as InspectorProps["exportProgress"];
    mount(fit100, { exporting: true, exportProgress: progress });
    expect(host.textContent).toContain("Exporting 37%");
    expect(host.textContent).not.toContain("Almost done");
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

it.each([
  [null, "Add to queue"],
  [1, "Update in queue"],
])("asks for a file name before exporting or queueing (item %s)", (editingQueueItemId, queue) => {
  const props = { editingQueueItemId, autoEstimate };
  mount(fit100, props);
  expect([button("Export").disabled, button(queue).disabled]).toEqual([false, false]);
  expect(labelled("File name").getAttribute("aria-invalid")).not.toBe("true");

  mount(fit100, { ...props, outputFileStem: "  ", fileNameMissing: true });
  expect([button("Export").disabled, button(queue).disabled]).toEqual([true, true]);
  const error = labelled("File name").getAttribute("aria-describedby")!;
  expect(document.getElementById(error)!.textContent).toBe("Enter a file name.");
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

describe("GIF", () => {
  const select = (label: string) => labelled<HTMLSelectElement>(label);
  const pick = (label: string, value: string) => setValue(select(label), value, "change");
  const options = (label: string) => [...select(label).options].map((o) => o.textContent);
  const footer = () => labelled("Export").textContent!;
  const track = { audioIndex: 0, displayLabel: "Track 1", bitrate: null };
  const clip = {
    ...media,
    video: { ...media.video, isHdr: true },
    audioTracks: [track as MediaInfo["audioTracks"][number]],
  };
  const gifEstimate = {
    ...autoEstimate, encoder: "gif", videoBps: null, estimatedVideoBps: 0, estimatedBytes: 0,
    dimensions: { width: 480, height: 270 }, fps: { num: 15, den: 1 }, targetBytes: 10_000_000,
  } as ExportEstimate;
  const mountGif = (props: Partial<InspectorProps> = {}, rate: RateControl = { quality: "matchSource" }) => {
    mount(rate, { media: clip, ...props });
    pick("File type", "gif");
  };

  it("switches to settings that suit a GIF, and back", () => {
    mountGif();
    expect(seen.settings).toMatchObject({
      container: "gif", codec: "gif", matchFormat: false, resolution: { maxWidth: 480 },
      fps: { custom: { num: 15, den: 1 } },
      rateControl: { fitToSize: { targetMb: 10, maxQuality: false } },
    });
    pick("File type", "mp4");
    expect(seen.settings).toEqual({
      ...createDefaultSettings(), rateControl: { quality: "matchSource" },
    });
    expect(select("Codec").value).toBe("h264");
  });

  it("only shows controls that do something", () => {
    mountGif();
    for (const label of ["Codec", "Video bitrate", "Color"]) {
      expect(find(`[aria-label="${label}"]`)).toBeNull();
    }
    expect(host.textContent).not.toContain("Hardware acceleration");
    expect(host.textContent).not.toContain("Best quality, slower export");
    expect(host.textContent).toContain("GIF has no audio");
    expect(host.textContent).not.toContain("Track 1");
    expect(button("Remove audio")).toBeUndefined();
    expect(options("Common sizes").slice(1)).toEqual(["5 MB", "8 MB", "10 MB", "15 MB", "20 MB"]);
    click(button("Quality"));
    expect(options("Quality")).toEqual(["Compact", "Balanced", "High"]);
    // Match source means nothing for a GIF.
    expect(seen.settings.rateControl).toEqual({ quality: "balanced" });
    pick("Speed", "2");
    expect(seen.settings.speed).toBe(2);
  });

  it("offers widths with the size they give this clip", () => {
    mountGif();
    expect(options("Resolution")).toEqual([
      "Match source (1920×1080)", "320 px, 320×180", "480 px, 480×270",
      "640 px, 640×360", "720 px, 720×406", "Custom",
    ]);
    expect(select("Resolution").value).toBe("480");
    pick("Resolution", "320");
    expect(seen.settings.resolution).toEqual({ maxWidth: 320 });
    expect(find("[aria-label='Output width']")).toBeNull();
    const commit = vi.fn();
    mount({ quality: "balanced" }, { media: clip, onCustomResolutionCommit: commit });
    pick("Resolution", "custom");
    expect(commit).toHaveBeenCalledWith(320, 180, false);
  });

  it("stops at 30 fps", () => {
    mountGif();
    expect(options("Frame rate")).toEqual([
      "10 fps", "12 fps", "15 fps", "20 fps", "25 fps", "30 fps", "Custom",
    ]);
    expect(select("Frame rate").value).toBe("15");
    pick("Frame rate", "custom");
    type(labelled<HTMLInputElement>("Custom frame rate"), "50");
    expect(seen.settings.fps).toEqual({ custom: { num: 30, den: 1 } });
  });

  it("never invents a size", () => {
    mountGif({ estimate: gifEstimate, autoEstimate: gifEstimate });
    expect(footer()).toContain("Up to 10 MBAuto-resizes if needed");
    expect(footer()).toContain("480×27015 fpsGIF");
    click(button("Quality"));
    expect(footer()).toContain("Size varies");
    expect(host.textContent).not.toMatch(/\b0 B|~/);
    // The last estimate is still for the GIF when the video's own one is being made.
    pick("File type", "mp4");
    expect(footer()).not.toMatch(/\b0 B|~/);
  });

  it("warns about a long GIF", () => {
    const note = "Long GIF (22 s). Tenor and GIPHY cap at 14–15 s.";
    const estimate = { ...gifEstimate, notes: [note] };
    mountGif({ estimate, autoEstimate: estimate });
    expect(host.textContent).toContain(note);
    expect(footer()).not.toContain(note);
  });

  it("says what changed to make the file fit", () => {
    const adjustmentNote = "Scaled to 384×216, 12 fps to fit 10 MB";
    const lastExportResult = {
      outputPath: "/clips/clip.gif", sizeBytes: 8_600_000, elapsedSeconds: 2, adjustmentNote,
    } as InspectorProps["lastExportResult"];
    mountGif({ lastExportResult });
    expect(find("[role=status]")!.textContent).toBe(`Saved 8.60 MB in 2.0s${adjustmentNote}`);
    mountGif({
      lastExportResult: { ...lastExportResult!, adjustmentNote: null },
    });
    expect(footer()).not.toContain("Scaled");
  });

  it("counts four attempts", () => {
    const exportProgress = { percent: 75, attempt: 2, pass: 1, passes: 2 } as InspectorProps["exportProgress"];
    mountGif({ exporting: true, exportProgress });
    expect(footer()).toContain("Attempt 2 of 4");
  });
});
