import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FfmpegInstallProgress, FfmpegStatus } from "../types/ipc";
import { describeFfmpeg, describeInstall, formatMegabytes } from "./ffmpeg";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

type Ffmpeg = typeof import("./ffmpeg");
let ffmpeg: Ffmpeg;
let emit: (progress: Partial<FfmpegInstallProgress>) => void;
let finish: { resolve: (value: unknown) => void; reject: (err: unknown) => void };

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  mocks.listen.mockImplementation(async (_name, handler) => {
    emit = (progress) =>
      handler({
        payload: { downloadedBytes: 0, totalBytes: 0, message: null, ...progress },
      });
    return mocks.unlisten;
  });
  mocks.invoke.mockImplementation((command: string) =>
    command === "ffmpeg_install"
      ? new Promise((resolve, reject) => {
          finish = { resolve, reject };
        })
      : Promise.resolve()
  );
  ffmpeg = await import("./ffmpeg");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Starts an install and waits until the backend works on it. */
async function start() {
  mocks.invoke.mockClear();
  const result = ffmpeg.installFfmpeg(null);
  await vi.waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("ffmpeg_install", {
      attemptId: expect.any(String),
    })
  );
  return { result };
}

describe("installFfmpeg", () => {
  it("does nothing until it is called", () => {
    expect(ffmpeg.getFfmpegInstallState()).toEqual({ status: "idle" });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("follows the progress and returns the new state", async () => {
    const { result } = await start();
    expect(ffmpeg.getFfmpegInstallState()).toMatchObject({
      status: "installing",
      stage: "downloading",
      totalBytes: null,
    });
    emit({ stage: "downloading", downloadedBytes: 12e6, totalBytes: 21e6 });
    expect(ffmpeg.getFfmpegInstallState()).toMatchObject({
      stage: "downloading",
      downloadedBytes: 12e6,
      totalBytes: 21e6,
    });
    emit({ stage: "testing", downloadedBytes: 21e6, totalBytes: 21e6 });
    expect(ffmpeg.getFfmpegInstallState()).toMatchObject({ stage: "testing" });
    // The command has not returned yet, so the install is not over.
    emit({ stage: "done" });
    expect(ffmpeg.getFfmpegInstallState().status).toBe("installing");

    finish.resolve({ ffmpegStatus: {} });
    expect(await result).toEqual({ ffmpegStatus: {} });
    const done = { status: "done", message: "FFmpeg installed." };
    expect(ffmpeg.getFfmpegInstallState()).toEqual(done);
    expect(mocks.unlisten).toHaveBeenCalledOnce();
    emit({ stage: "downloading" });
    expect(ffmpeg.getFfmpegInstallState()).toEqual(done);
    ffmpeg.clearFfmpegInstallDone();
    expect(ffmpeg.getFfmpegInstallState()).toEqual({ status: "idle" });
  });

  it("confirms what it did", async () => {
    for (const [status, message] of [
      ["up_to_date", "FFmpeg reinstalled."],
      ["damaged", "FFmpeg reinstalled."],
      ["update_available", "FFmpeg updated."],
      ["missing", "FFmpeg installed."],
    ] as const) {
      const result = ffmpeg.installFfmpeg({ status } as FfmpegStatus);
      await vi.waitFor(() =>
        expect(mocks.invoke).toHaveBeenCalledWith("ffmpeg_install", {
          attemptId: expect.any(String),
        })
      );
      finish.resolve({});
      await result;
      expect(ffmpeg.getFfmpegInstallState()).toEqual({ status: "done", message });
      ffmpeg.clearFfmpegInstallResult();
      mocks.invoke.mockClear();
    }
  });

  it("never starts two installs at the same time", async () => {
    const { result } = await start();
    expect(await ffmpeg.installFfmpeg(null)).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledOnce();
    finish.resolve({});
    await result;
  });

  it("returns to the start after a cancellation", async () => {
    await ffmpeg.cancelFfmpegInstall();
    expect(mocks.invoke).not.toHaveBeenCalled();

    const { result } = await start();
    const attemptId = mocks.invoke.mock.calls[0][1].attemptId;
    await ffmpeg.cancelFfmpegInstall();
    expect(mocks.invoke).toHaveBeenLastCalledWith("ffmpeg_install_cancel", {
      attemptId,
    });
    expect(ffmpeg.getFfmpegInstallState()).toMatchObject({ cancelling: true });
    finish.reject({ kind: "cancelled", summary: "Cancelled." });
    expect(await result).toBeNull();
    expect(ffmpeg.getFfmpegInstallState()).toEqual({ status: "idle" });
  });

  it("aborts before invoking ffmpeg_install when cancelled during listener registration", async () => {
    let resolveListen!: (unlisten: () => void) => void;
    mocks.listen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve;
        })
    );

    const pending = ffmpeg.installFfmpeg(null);
    expect(ffmpeg.getFfmpegInstallState()).toMatchObject({
      status: "installing",
      cancelling: false,
    });

    // User cancels immediately while the progress listener is still registering.
    await ffmpeg.cancelFfmpegInstall();
    expect(ffmpeg.getFfmpegInstallState()).toMatchObject({
      status: "installing",
      cancelling: true,
    });

    resolveListen(mocks.unlisten);
    expect(await pending).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("ffmpeg_install", expect.anything());
    expect(mocks.unlisten).toHaveBeenCalledOnce();
    expect(ffmpeg.getFfmpegInstallState()).toEqual({ status: "idle" });

    // A subsequent attempt starts cleanly.
    const next = await start();
    finish.resolve({ ffmpegStatus: {} });
    expect(await next.result).toEqual({ ffmpegStatus: {} });
  });

  it("keeps an error until the next attempt", async () => {
    const { result } = await start();
    finish.reject({ kind: "other", summary: "No connection." });
    expect(await result).toBeNull();
    expect(ffmpeg.getFfmpegInstallState()).toEqual({
      status: "error",
      message: "No connection.",
    });
    const again = await start();
    expect(ffmpeg.getFfmpegInstallState().status).toBe("installing");
    finish.reject({ kind: "other", summary: "No connection." });
    await again.result;
    // Closing Settings only forgets a confirmation, not a failure.
    ffmpeg.clearFfmpegInstallDone();
    expect(ffmpeg.getFfmpegInstallState().status).toBe("error");
    ffmpeg.clearFfmpegInstallResult();
    expect(ffmpeg.getFfmpegInstallState()).toEqual({ status: "idle" });
  });
});

describe("descriptions", () => {
  it("names each step of an install", () => {
    const step = (stage: "downloading" | "verifying" | "extracting" | "testing") =>
      describeInstall({
        status: "installing",
        stage,
        downloadedBytes: 12.2e6,
        totalBytes: 21.4e6,
        cancelling: false,
      });
    expect(step("downloading").text).toBe("Downloading FFmpeg… 12 of 21 MB");
    expect(step("downloading").percent).toBeCloseTo(57, 0);
    expect(step("verifying").text).toBe("Checking…");
    expect(step("extracting").text).toBe("Setting up…");
    expect(step("testing").text).toBe("Setting up…");
    expect(formatMegabytes(21_358_560)).toBe("21 MB");
    expect(formatMegabytes(100)).toBe("1 MB");
  });

  const base: FfmpegStatus = {
    available: true,
    source: "managed",
    status: "up_to_date",
    version: "9.1",
    managedBuild: "9.1-1",
    targetBuild: "9.1-1",
    targetVersion: "9.1",
    downloadSizeBytes: 21e6,
    ffmpegPath: "/x/ffmpeg",
    ffprobePath: "/x/ffprobe",
    error: null,
    isPortable: false,
  };
  const describeIt = (change: Partial<FfmpegStatus>) => {
    const { title, message, action } = describeFfmpeg({ ...base, ...change });
    return [title, message, action?.label ?? null];
  };

  it("offers one action that fits the status", () => {
    expect(describeIt({})).toEqual([
      "FFmpeg 9.1 · Managed by Cutdown",
      "Up to date",
      "Reinstall FFmpeg",
    ]);
    expect(describeIt({ status: "update_available", version: "9.0" })).toEqual([
      "FFmpeg 9.0 · Managed by Cutdown",
      "FFmpeg 9.1 is available",
      "Update FFmpeg",
    ]);
    expect(describeIt({ status: "update_available" })[1]).toBe(
      "A newer build of FFmpeg 9.1 is available"
    );
    expect(describeIt({ status: "damaged" })).toEqual([
      "FFmpeg 9.1 · Managed by Cutdown",
      "FFmpeg files are damaged",
      "Reinstall FFmpeg",
    ]);
    expect(
      describeIt({ source: "system", status: "not_managed", version: "8.0.1" })
    ).toEqual(["FFmpeg 8.0.1 · From your system", null, "Download FFmpeg"]);
    expect(
      describeIt({ source: "bundled", status: "not_managed", version: null })
    ).toEqual(["FFmpeg · From an earlier version", null, "Download FFmpeg"]);
    expect(describeIt({ source: "custom", status: "not_managed" })).toEqual([
      "FFmpeg 9.1 · Chosen by you",
      null,
      "Use Cutdown's FFmpeg",
    ]);
    expect(describeIt({ source: "portable", status: "portable" })).toEqual([
      "FFmpeg 9.1 · Included with this portable copy",
      null,
      null,
    ]);
  });

  it("explains a missing FFmpeg", () => {
    const missing = { available: false, version: null, ffmpegPath: null } as const;
    expect(describeIt({ ...missing, source: "missing", status: "missing" })).toEqual([
      "FFmpeg is not set up",
      null,
      "Download FFmpeg",
    ]);
    expect(
      describeIt({ ...missing, source: "custom", status: "custom_invalid" })
    ).toEqual(["The FFmpeg that you chose does not work", null, "Use Cutdown's FFmpeg"]);
    // No build for this computer, so there is nothing to download.
    expect(
      describeIt({
        ...missing,
        source: "missing",
        status: "missing",
        downloadSizeBytes: null,
      })[2]
    ).toBeNull();
  });
});
