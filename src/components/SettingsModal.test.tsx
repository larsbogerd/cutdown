// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USE_AUTOMATIC_LABEL } from "../lib/ffmpeg";
import type { UpdaterState } from "../lib/updater";
import type { AppSettings, FfmpegStatus } from "../types/ipc";
import { FfmpegSetupCard } from "./FfmpegSetupCard";
import { SettingsModal } from "./SettingsModal";
import { UpdatesSection } from "./UpdatesSection";

const updaterMock = vi.hoisted(() => ({
  state: { status: "idle" } as UpdaterState,
}));

vi.mock("../lib/updater", async (load) => {
  const actual = await load<typeof import("../lib/updater")>();
  return {
    ...actual,
    useUpdaterState: () => updaterMock.state,
  };
});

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
  updaterMock.state = { status: "idle" };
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

describe("UpdatesSection", () => {
  const available = {
    status: "available",
    version: "0.3.3",
    date: "2026-12-28T12:00:00Z",
    notes: null,
    update: {} as never,
  } as UpdaterState;

  it("routes Linux .deb installs to manual download and keeps AppImage auto-update enabled", () => {
    updaterMock.state = available;
    const onInstall = vi.fn();
    act(() =>
      root.render(
        <UpdatesSection
          checkOnLaunch={true}
          onCheckOnLaunchChange={vi.fn()}
          blocked="Finish or cancel the running export first."
          manualUpdate="linux_package"
          focusRequest={0}
          onInstallAndRestart={onInstall}
          onRestart={vi.fn()}
        />
      )
    );
    expect(button("Open download page")!.disabled).toBe(false);
    expect(button("Update and restart")).toBeUndefined();
    expect(host.textContent).toContain(".deb package");
    expect(host.textContent).not.toContain("portable .zip");
    act(() => button("Open download page")!.click());
    expect(onInstall).toHaveBeenCalledOnce();

    // AppImage (manualUpdate: null) offers auto-update and respects the export blocker.
    act(() =>
      root.render(
        <UpdatesSection
          checkOnLaunch={true}
          onCheckOnLaunchChange={vi.fn()}
          blocked="Finish or cancel the running export first."
          manualUpdate={null}
          focusRequest={0}
          onInstallAndRestart={onInstall}
          onRestart={vi.fn()}
        />
      )
    );
    expect(button("Update and restart")!.disabled).toBe(true);
    expect(button("Open download page")).toBeUndefined();
  });

  it("shows Install and restart for a deferred downloaded update", () => {
    updaterMock.state = {
      status: "downloaded",
      version: "0.3.3",
      update: {} as never,
    };
    const onInstall = vi.fn();
    act(() =>
      root.render(
        <UpdatesSection
          checkOnLaunch={true}
          onCheckOnLaunchChange={vi.fn()}
          blocked={null}
          manualUpdate={null}
          focusRequest={0}
          onInstallAndRestart={onInstall}
          onRestart={vi.fn()}
        />
      )
    );
    expect(host.textContent).toContain("Cutdown 0.3.3 is ready to install.");
    act(() => button("Install and restart")!.click());
    expect(onInstall).toHaveBeenCalledOnce();
  });
});
