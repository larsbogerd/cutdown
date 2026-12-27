import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { DownloadEvent } from "@tauri-apps/plugin-updater";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  check: vi.fn(),
  relaunch: vi.fn(),
  getVersion: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));

type Updater = typeof import("./updater");
let updater: Updater;

function fakeUpdate(events: DownloadEvent[] = [], error?: string) {
  return {
    version: "0.2.0",
    date: "2026-12-26T12:00:00Z",
    body: "Faster exports\n",
    close: vi.fn().mockResolvedValue(undefined),
    downloadAndInstall: vi.fn(async (onEvent: (e: DownloadEvent) => void) => {
      events.forEach(onEvent);
      if (error) throw error;
    }),
  };
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  mocks.invoke.mockResolvedValue(true);
  updater = await import("./updater");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("checkForUpdates", () => {
  it("does nothing until it is called", () => {
    expect(updater.getUpdaterState()).toEqual({ status: "idle" });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("falls back in the browser preview", async () => {
    vi.stubGlobal("window", {});
    expect(await updater.getAppVersion()).toBe("0.3.0");
    expect(await updater.checkForUpdates()).toEqual({
      status: "error",
      phase: "check",
      message: updater.UPDATER_MESSAGES.browser,
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("makes no request in an unsigned build", async () => {
    mocks.invoke.mockResolvedValue(false);
    expect(await updater.checkForUpdates()).toEqual({
      status: "error",
      phase: "check",
      message: updater.UPDATER_MESSAGES.unsigned,
    });
    expect(mocks.invoke).toHaveBeenCalledWith("updater_configured");
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("reports up-to-date and available releases", async () => {
    mocks.check.mockResolvedValueOnce(null);
    expect((await updater.checkForUpdates()).status).toBe("up-to-date");

    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    expect(await updater.checkForUpdates()).toEqual({
      status: "available",
      version: "0.2.0",
      date: "2026-12-26T12:00:00Z",
      notes: "Faster exports",
      update,
    });
    await updater.checkForUpdates();
    expect(update.close).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when a silent check fails", async () => {
    mocks.check.mockRejectedValue("error sending request for url (https://x)");
    expect(await updater.checkForUpdates({ silent: true })).toEqual({ status: "idle" });
  });

  it("reports the error when a manual check joins a silent one", async () => {
    mocks.check.mockRejectedValue("error sending request for url (https://x)");
    const launch = updater.checkForUpdates({ silent: true });
    const manual = updater.checkForUpdates();
    await launch;
    expect(await manual).toEqual({
      status: "error",
      phase: "check",
      message: updater.UPDATER_MESSAGES.unreachable,
    });
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });
});

describe("downloadAndInstallUpdate", () => {
  it("publishes progress per percent and ends ready to restart", async () => {
    const chunk: DownloadEvent = { event: "Progress", data: { chunkLength: 1 } };
    mocks.check.mockResolvedValue(
      fakeUpdate([
        { event: "Started", data: { contentLength: 1000 } },
        ...Array<DownloadEvent>(1000).fill(chunk),
        { event: "Finished" },
      ])
    );
    await updater.checkForUpdates();

    const seen: ReturnType<Updater["getUpdaterState"]>[] = [];
    // React subscribes through the hook, so watch the state from inside the download.
    const current = updater.getUpdaterState();
    if (current.status !== "available") throw new Error("expected an update");
    const run = current.update.downloadAndInstall.bind(current.update);
    current.update.downloadAndInstall = (onEvent) =>
      run((event) => {
        onEvent?.(event);
        if (seen.at(-1) !== updater.getUpdaterState()) seen.push(updater.getUpdaterState());
      });
    await updater.downloadAndInstallUpdate();

    expect(seen).toHaveLength(101);
    expect(seen.at(-1)).toEqual({
      status: "downloading",
      version: "0.2.0",
      downloadedBytes: 1000,
      totalBytes: 1000,
      percent: 100,
    });
    expect(updater.getUpdaterState()).toEqual({ status: "ready", version: "0.2.0" });

    // A later check must not discard the installed update.
    expect((await updater.checkForUpdates()).status).toBe("ready");
    await updater.restartToUpdate();
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
  });

  it("explains a rejected signature and releases the update", async () => {
    const update = fakeUpdate([], "The signature verification failed");
    mocks.check.mockResolvedValue(update);
    await updater.checkForUpdates();
    await updater.downloadAndInstallUpdate();
    expect(updater.getUpdaterState()).toEqual({
      status: "error",
      phase: "install",
      message: updater.UPDATER_MESSAGES.unverified,
    });
    expect(update.close).toHaveBeenCalledTimes(1);
  });

  it("auto-relaunches in one click when autoRelaunch is enabled and idle", async () => {
    const update = fakeUpdate([{ event: "Finished" }]);
    mocks.check.mockResolvedValue(update);
    await updater.checkForUpdates();

    await updater.downloadAndInstallUpdate({
      autoRelaunch: true,
      canRelaunch: () => true,
    });
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
    expect(updater.getUpdaterState()).toEqual({
      status: "restarting",
      version: "0.2.0",
    });
    // Subsequent checks must not clobber restarting state.
    expect((await updater.checkForUpdates()).status).toBe("restarting");
  });

  it("stops safely in ready state when an export starts mid-download", async () => {
    let exportActive = false;
    const update = fakeUpdate([]);
    update.downloadAndInstall = vi.fn(async () => {
      exportActive = true;
    });
    mocks.check.mockResolvedValue(update);
    await updater.checkForUpdates();

    await updater.downloadAndInstallUpdate({
      autoRelaunch: true,
      canRelaunch: () => !exportActive,
    });
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(updater.getUpdaterState()).toEqual({
      status: "ready",
      version: "0.2.0",
    });
  });

  it("maps relaunch failures to phase 'restart'", async () => {
    const update = fakeUpdate([{ event: "Finished" }]);
    mocks.check.mockResolvedValue(update);
    mocks.relaunch.mockRejectedValueOnce(new Error("spawn failed"));
    await updater.checkForUpdates();

    await updater.downloadAndInstallUpdate({ autoRelaunch: true });
    expect(updater.getUpdaterState()).toEqual({
      status: "error",
      phase: "restart",
      message: updater.UPDATER_MESSAGES.restart,
    });
  });
});

describe("friendlyUpdaterError", () => {
  // Messages copied from tauri-plugin-updater 2.14.1.
  it.each([
    ["Could not fetch a valid release JSON from the remote", "check", "unreachable"],
    ["error sending request for url (https://x)", "check", "unreachable"],
    ["error decoding response body for url (https://x)", "check", "unreachable"],
    ["`Download request failed with status: 404 Not Found`", "install", "download"],
    ["Invalid encoding in minisign data", "install", "unverified"],
    ["None of the fallback platforms `[\"linux-x86_64\"]` were found in the response `platforms` object", "check", "unsupported"],
    ["invalid updater binary format", "install", "unsupported"],
    ["Permission denied (os error 13)", "install", "permission"],
    ["something else", "check", "check"],
    ["something else", "install", "install"],
  ] as const)("maps %s (%s)", (raw, phase, key) => {
    expect(updater.friendlyUpdaterError(raw, phase)).toBe(updater.UPDATER_MESSAGES[key]);
    expect(updater.friendlyUpdaterError(new Error(raw), phase)).toBe(
      updater.UPDATER_MESSAGES[key]
    );
  });
});
