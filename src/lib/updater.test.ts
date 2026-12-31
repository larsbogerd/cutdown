import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { DownloadEvent } from "@tauri-apps/plugin-updater";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  check: vi.fn(),
  getVersion: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));

type Updater = typeof import("./updater");
let updater: Updater;

function fakeUpdate(
  events: DownloadEvent[] = [],
  error?: string,
  installError?: string
) {
  return {
    version: "0.2.0",
    date: "2026-12-26T12:00:00Z",
    body: "Faster exports\n",
    close: vi.fn().mockResolvedValue(undefined),
    download: vi.fn(async (onEvent?: (e: DownloadEvent) => void) => {
      events.forEach((e) => onEvent?.(e));
      if (error) throw error;
    }),
    install: vi.fn(async () => {
      if (installError) throw installError;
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
    expect(await updater.getAppVersion()).toBe("0.3.4");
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
    const run = current.update.download.bind(current.update);
    current.update.download = (onEvent) =>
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
    expect(current.update.install).toHaveBeenCalledTimes(1);
    expect(updater.getUpdaterState()).toEqual({ status: "ready", version: "0.2.0" });

    // A later check must not discard the installed update.
    expect((await updater.checkForUpdates()).status).toBe("ready");
    await updater.restartToUpdate();
    expect(mocks.invoke).toHaveBeenCalledWith("relaunch_app");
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
    expect(update.install).not.toHaveBeenCalled();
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
    expect(update.download).toHaveBeenCalledTimes(1);
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("relaunch_app");
    expect(updater.getUpdaterState()).toEqual({
      status: "restarting",
      version: "0.2.0",
    });
    // Subsequent checks must not clobber restarting state.
    expect((await updater.checkForUpdates()).status).toBe("restarting");
  });

  it("defers install in downloaded state when beforeInstall declines, then installs without re-downloading", async () => {
    let resolveDownload!: () => void;
    let resolveInstall!: () => void;
    let workCreatedMidDownload = false;

    const update = fakeUpdate();
    update.download = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDownload = resolve;
        })
    );
    update.install = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInstall = resolve;
        })
    );
    mocks.check.mockResolvedValue(update);
    await updater.checkForUpdates();

    const firstAttempt = updater.downloadAndInstallUpdate({
      autoRelaunch: true,
      beforeInstall: () => !workCreatedMidDownload,
      canRelaunch: () => true,
    });
    expect(updater.getUpdaterState().status).toBe("downloading");

    // Work is opened/queued while the download is still in flight.
    workCreatedMidDownload = true;
    resolveDownload();
    await firstAttempt;

    expect(update.install).not.toHaveBeenCalled();
    expect(update.close).not.toHaveBeenCalled();
    expect(updater.getUpdaterState()).toEqual({
      status: "downloaded",
      version: "0.2.0",
      update,
    });
    // Checking again must not discard the downloaded update.
    expect((await updater.checkForUpdates()).status).toBe("downloaded");

    // Later the user confirms installing: skips download, enters installing state, then finishes.
    const secondAttempt = updater.downloadAndInstallUpdate({
      autoRelaunch: true,
      beforeInstall: () => true,
      canRelaunch: () => true,
    });
    await vi.waitFor(() =>
      expect(updater.getUpdaterState()).toEqual({
        status: "installing",
        version: "0.2.0",
      })
    );
    expect(update.download).toHaveBeenCalledTimes(1);
    expect(update.install).toHaveBeenCalledTimes(1);
    expect((await updater.checkForUpdates()).status).toBe("installing");

    resolveInstall();
    await secondAttempt;
    expect(update.close).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("relaunch_app");
    expect(updater.getUpdaterState()).toEqual({
      status: "restarting",
      version: "0.2.0",
    });
  });

  it("stops safely in ready state when an export starts mid-download", async () => {
    let exportActive = false;
    const update = fakeUpdate([]);
    update.download = vi.fn(async () => {
      exportActive = true;
    });
    mocks.check.mockResolvedValue(update);
    await updater.checkForUpdates();

    await updater.downloadAndInstallUpdate({
      autoRelaunch: true,
      canRelaunch: () => !exportActive,
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("relaunch_app");
    expect(updater.getUpdaterState()).toEqual({
      status: "ready",
      version: "0.2.0",
    });
  });

  it("maps relaunch failures to phase 'restart'", async () => {
    const update = fakeUpdate([{ event: "Finished" }]);
    mocks.check.mockResolvedValue(update);
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "relaunch_app") throw new Error("spawn failed");
      return true;
    });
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
