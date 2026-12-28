import { useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { isTauriEnvironment } from "./ipc";

export type UpdaterState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date" }
  | {
      status: "available";
      version: string;
      date: string | null;
      notes: string | null;
      update: Update;
    }
  | {
      status: "downloading";
      version: string;
      downloadedBytes: number;
      totalBytes: number | null;
      percent: number | null;
    }
  | { status: "downloaded"; version: string; update: Update }
  | { status: "installing"; version: string }
  | { status: "ready"; version: string }
  | { status: "restarting"; version: string }
  | { status: "error"; phase: "check" | "install" | "restart"; message: string };

const BROWSER_VERSION = "0.3.3";
const CHECK_TIMEOUT_MS = 20_000;
/** Progress step when the server does not report the download size. */
const UNSIZED_STEP_BYTES = 1_000_000;

export const UPDATER_MESSAGES = {
  browser: "Updates are only available in the desktop app.",
  unsigned: "Automatic updates are not enabled in this unsigned build.",
  unreachable:
    "Could not reach the update feed. Make sure you are online and a public release is available.",
  download:
    "The update could not be downloaded. Check your connection and try again.",
  unverified:
    "The downloaded update could not be verified, so it was not installed.",
  unsupported:
    "This update cannot be installed automatically on this copy of Cutdown. Download the latest installer instead.",
  permission:
    "Cutdown does not have permission to replace itself. Move it to a folder you can write to, such as Applications, and try again.",
  check: "Could not check for updates. Try again later.",
  install: "The update could not be installed. Try again later.",
  restart: "Cutdown could not restart. Quit and reopen it to finish updating.",
} as const;

export function friendlyUpdaterError(
  err: unknown,
  phase: "check" | "install"
): string {
  const raw = err instanceof Error ? err.message : String(err);
  const has = (pattern: RegExp) => pattern.test(raw);

  if (has(/minisign|signature|signed for version|base64/i)) {
    return UPDATER_MESSAGES.unverified;
  }
  if (has(/fallback platforms|`platforms` object|updater binary format|not found in the archive|unsupported (os|application)/i)) {
    return UPDATER_MESSAGES.unsupported;
  }
  if (has(/permission denied|access is denied|read-only|not permitted|authentication failed|same mount point/i)) {
    return UPDATER_MESSAGES.permission;
  }
  if (has(/valid release JSON|sending request|response body|failed with status|timed? ?out|connection|network|dns/i)) {
    return phase === "check"
      ? UPDATER_MESSAGES.unreachable
      : UPDATER_MESSAGES.download;
  }
  return UPDATER_MESSAGES[phase];
}

let state: UpdaterState = { status: "idle" };
const listeners = new Set<() => void>();

function setState(next: UpdaterState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUpdaterState(): UpdaterState {
  return state;
}

/** Resets updater state to idle. For unit tests only. */
export function resetUpdaterForTests(): void {
  activeCheck = null;
  activeCheckSilent = false;
  installPromptInFlight = false;
  setState({ status: "idle" });
}

export function useUpdaterState(): UpdaterState {
  return useSyncExternalStore(subscribe, getUpdaterState);
}

export async function getAppVersion(): Promise<string> {
  return isTauriEnvironment() ? getVersion() : BROWSER_VERSION;
}

let activeCheck: Promise<UpdaterState> | null = null;
let activeCheckSilent = false;

/**
 * Looks for a new release. A silent check never ends in `error`. This makes no network
 * request in the browser preview or in a build without an updater public key.
 */
export function checkForUpdates({ silent = false } = {}): Promise<UpdaterState> {
  if (activeCheck) {
    // A manual check that joins the launch check still has to report errors.
    activeCheckSilent &&= silent;
    return activeCheck;
  }
  if (
    state.status === "downloading" ||
    state.status === "downloaded" ||
    state.status === "installing" ||
    state.status === "ready" ||
    state.status === "restarting"
  ) {
    return Promise.resolve(state);
  }
  activeCheckSilent = silent;
  activeCheck = runCheck().finally(() => {
    activeCheck = null;
  });
  return activeCheck;
}

async function runCheck(): Promise<UpdaterState> {
  const previous = state.status === "available" ? state.update : null;
  setState({ status: "checking" });
  void previous?.close().catch(() => {});

  const fail = (message: string) =>
    setState(
      activeCheckSilent
        ? { status: "idle" }
        : { status: "error", phase: "check", message }
    );
  try {
    if (!isTauriEnvironment()) {
      fail(UPDATER_MESSAGES.browser);
    } else if (!(await invoke<boolean>("updater_configured"))) {
      fail(UPDATER_MESSAGES.unsigned);
    } else {
      const update = await check({ timeout: CHECK_TIMEOUT_MS });
      setState(
        update
          ? {
              status: "available",
              version: update.version,
              date: update.date ?? null,
              notes: update.body?.trim() || null,
              update,
            }
          : { status: "up-to-date" }
      );
    }
  } catch (err) {
    console.warn("Update check failed.", err);
    fail(friendlyUpdaterError(err, "check"));
  }
  return state;
}

export interface InstallUpdateOptions {
  /** Automatically relaunch Cutdown immediately after install finishes. */
  autoRelaunch?: boolean;
  /**
   * Checked immediately before `update.install()` runs (after any download finishes).
   * Return `false` to defer installing and stay in `downloaded` state without losing the download.
   */
  beforeInstall?: () => boolean | Promise<boolean>;
  /** Live guard checked right before relaunching (e.g. skip if an export started). */
  canRelaunch?: () => boolean;
}

export type DownloadUpdateOptions = InstallUpdateOptions;

let installPromptInFlight = false;

/**
 * Installs an update whose package is already downloaded.
 * On Windows, `update.install()` launches the NSIS installer and exits immediately.
 */
export async function installDownloadedUpdate(
  options?: InstallUpdateOptions
): Promise<void> {
  if (state.status !== "downloaded" || installPromptInFlight) return;
  const { update, version } = state;

  if (options?.beforeInstall) {
    installPromptInFlight = true;
    let proceed = false;
    try {
      proceed = await options.beforeInstall();
    } finally {
      installPromptInFlight = false;
    }
    if (!proceed || state.status !== "downloaded" || state.update !== update) {
      return;
    }
  }

  setState({ status: "installing", version });
  let installed = false;
  try {
    await update.install();
    installed = true;
    setState({ status: "ready", version });
  } catch (err) {
    console.warn("Update install failed.", err);
    setState({
      status: "error",
      phase: "install",
      message: friendlyUpdaterError(err, "install"),
    });
  } finally {
    void update.close().catch(() => {});
  }

  if (
    installed &&
    options?.autoRelaunch &&
    (options.canRelaunch ? options.canRelaunch() : true)
  ) {
    setState({ status: "restarting", version });
    await restartToUpdate();
  }
}

/**
 * Downloads the available update and then runs `installDownloadedUpdate`.
 * If the update is already downloaded, installs it without re-downloading.
 */
export async function downloadAndInstallUpdate(
  options?: DownloadUpdateOptions
): Promise<void> {
  if (state.status === "downloaded") {
    await installDownloadedUpdate(options);
    return;
  }
  if (state.status !== "available") return;
  const { update, version } = state;
  let downloadedBytes = 0;
  let totalBytes: number | null = null;
  let lastStep = 0;

  const report = () => {
    const percent = totalBytes
      ? Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100))
      : null;
    setState({ status: "downloading", version, downloadedBytes, totalBytes, percent });
  };
  report();

  try {
    await update.download((event) => {
      if (event.event === "Started") {
        totalBytes = event.data.contentLength ?? null;
        report();
      } else if (event.event === "Progress") {
        downloadedBytes += event.data.chunkLength;
        // Chunks are small, so only publish visible steps.
        const step = Math.floor(
          downloadedBytes / (totalBytes ? totalBytes / 100 : UNSIZED_STEP_BYTES)
        );
        if (step !== lastStep) {
          lastStep = step;
          report();
        }
      }
    });
  } catch (err) {
    console.warn("Update download failed.", err);
    setState({
      status: "error",
      phase: "install",
      message: friendlyUpdaterError(err, "install"),
    });
    void update.close().catch(() => {});
    return;
  }

  setState({ status: "downloaded", version, update });
  await installDownloadedUpdate(options);
}

export async function restartToUpdate(): Promise<void> {
  const version =
    state.status === "ready" || state.status === "restarting"
      ? state.version
      : null;
  if (version && state.status !== "restarting") {
    setState({ status: "restarting", version });
  }
  try {
    await relaunch();
  } catch (err) {
    console.warn("Restart failed.", err);
    setState({
      status: "error",
      phase: "restart",
      message: UPDATER_MESSAGES.restart,
    });
  }
}
