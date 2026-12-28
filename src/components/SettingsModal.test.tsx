// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USE_AUTOMATIC_LABEL } from "../lib/ffmpeg";
import type { AppSettings, FfmpegStatus } from "../types/ipc";
import { FfmpegSetupCard } from "./FfmpegSetupCard";
import { SettingsModal } from "./SettingsModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settings: AppSettings = {
  customFfmpegPath: "/x/ffmpeg",
  customFfprobePath: null,
  rememberLastOutputFolder: false,
  lastOutputFolder: null,
  skipSplitConfirmation: false,
  playExportSound: true,
  checkUpdatesOnLaunch: true,
};
const status: FfmpegStatus = {
  available: true,
  source: "custom",
  status: "not_managed",
  version: "9.1",
  managedBuild: null,
  targetBuild: "9.1-1",
  targetVersion: "9.1",
  downloadSizeBytes: 21e6,
  ffmpegPath: "/x/ffmpeg",
  ffprobePath: "/x/ffprobe",
  error: null,
  isPortable: false,
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(change: Partial<ComponentProps<typeof SettingsModal>> = {}) {
  const onSave = vi.fn(async (_change: Partial<AppSettings>) => {});
  const onClose = vi.fn();
  const props: ComponentProps<typeof SettingsModal> = {
    open: true,
    settings,
    ffmpegStatus: status,
    capabilities: null,
    capabilitiesProbing: false,
    ffmpegInstall: { status: "idle" },
    ffmpegBlocked: null,
    updateBlocked: null,
    updatesFocusRequest: 0,
    ffmpegFocusRequest: 0,
    onClose,
    onSave,
    onInstallFfmpeg: vi.fn(),
    onCancelFfmpegInstall: vi.fn(),
    onCheckFfmpeg: async () => {},
    onUseAutomaticFfmpeg: async () => {},
    onReprobeCapabilities: async () => {},
    onClearPreviewCache: async () => {},
    onInstallUpdate: vi.fn(),
    onRestartToUpdate: vi.fn(),
    ...change,
  };
  act(() => root.render(<SettingsModal {...props} />));
  return { onSave: props.onSave, onClose };
}

const button = (name: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === name);
const pathInput = () =>
  host.querySelector<HTMLInputElement>('input[aria-label="Path to ffmpeg"]')!;

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("SettingsModal", () => {
  it("saves a checkbox at once and only shows Save for new paths", () => {
    const { onSave } = show();
    expect(button("Done")).toBeDefined();
    expect(button("Save")).toBeUndefined();

    const sound = [...host.querySelectorAll("label")].find((l) =>
      l.textContent?.startsWith("Play a sound")
    )!;
    act(() => sound.querySelector("input")!.click());
    expect(button("Done")).toBeDefined();
    expect(onSave).toHaveBeenCalledWith({ playExportSound: false });
  });

  it("keeps the dialog open with the reason when a path is rejected", async () => {
    const onSave = vi.fn(async () => {
      throw { kind: "other", summary: "The ffmpeg path does not point to a file." };
    });
    const { onClose } = show({ onSave });
    type(pathInput(), "/nope");
    expect(button("Done")).toBeUndefined();
    await act(async () => button("Save")!.click());
    expect(onSave).toHaveBeenCalledWith({
      customFfmpegPath: "/nope",
      customFfprobePath: null,
    });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(
      "The ffmpeg path does not point to a file."
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("locks the FFmpeg paths while FFmpeg is in use and says why", () => {
    show({ ffmpegBlocked: "Finish or cancel the running export first." });
    expect(pathInput().disabled).toBe(true);
    expect(button("Browse")!.disabled).toBe(true);
    expect(button(USE_AUTOMATIC_LABEL)!.disabled).toBe(true);
    expect(host.textContent).toContain("Finish or cancel the running export first.");
  });
});

describe("FfmpegSetupCard", () => {
  it("says nothing about a download when only the chosen FFmpeg is broken", () => {
    act(() =>
      root.render(
        <FfmpegSetupCard
          ffmpegStatus={{
            ...status,
            available: false,
            status: "custom_invalid",
            error: "That does not work.",
          }}
          install={{ status: "idle" }}
          blocked={null}
          onInstall={vi.fn()}
          onCancelInstall={vi.fn()}
          onChooseExisting={vi.fn()}
          onUseAutomatic={vi.fn()}
        />
      )
    );
    expect(host.textContent).toContain("That does not work.");
    expect(host.textContent).not.toMatch(/download/i);
    expect(button(USE_AUTOMATIC_LABEL)).toBeDefined();
  });
});
