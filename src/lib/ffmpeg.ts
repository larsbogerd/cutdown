import { useSyncExternalStore } from "react";
import type { AppBootstrap, FfmpegInstallProgress, FfmpegStatus } from "../types/ipc";
import {
  ffmpegInstall,
  ffmpegInstallCancel,
  normalizeCutdownError,
  onFfmpegInstallProgress,
} from "./ipc";

export type FfmpegInstallState =
  | { status: "idle" }
  | {
      status: "installing";
      stage: "downloading" | "verifying" | "extracting" | "testing";
      downloadedBytes: number;
      totalBytes: number | null;
      cancelling: boolean;
    }
  | { status: "done"; message: string }
  | { status: "error"; message: string };

const IDLE: FfmpegInstallState = { status: "idle" };

let state: FfmpegInstallState = IDLE;
const listeners = new Set<() => void>();

function setState(next: FfmpegInstallState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getFfmpegInstallState(): FfmpegInstallState {
  return state;
}

export function useFfmpegInstallState(): FfmpegInstallState {
  return useSyncExternalStore(subscribe, getFfmpegInstallState);
}

function handleProgress({ stage, downloadedBytes, totalBytes }: FfmpegInstallProgress) {
  // The result of the command says how it ended, so only follow the steps before that.
  if (state.status !== "installing") return;
  if (stage === "done" || stage === "cancelled" || stage === "error") return;
  setState({ ...state, stage, downloadedBytes, totalBytes });
}

/** What to say after an install, from what there was before it. */
function installedMessage(before: FfmpegStatus | null): string {
  switch (before?.status) {
    case "update_available":
      return "FFmpeg updated.";
    case "up_to_date":
    case "damaged":
      return "FFmpeg reinstalled.";
    default:
      return "FFmpeg installed.";
  }
}

interface ActiveInstallAttempt {
  id: string;
  invoked: boolean;
  cancelled: boolean;
}

let nextAttemptSeq = 0;
let activeAttempt: ActiveInstallAttempt | null = null;

function createAttemptId(): string {
  nextAttemptSeq += 1;
  return `${Date.now()}-${nextAttemptSeq}`;
}

/**
 * Downloads and installs FFmpeg. Returns the new app state, or null when the user cancelled it or
 * when it failed. A failure stays in the state until the next attempt.
 */
export async function installFfmpeg(
  before: FfmpegStatus | null
): Promise<AppBootstrap | null> {
  if (state.status === "installing") return null;
  const attempt: ActiveInstallAttempt = {
    id: createAttemptId(),
    invoked: false,
    cancelled: false,
  };
  activeAttempt = attempt;
  setState({
    status: "installing",
    stage: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    cancelling: false,
  });
  let unlisten = () => {};
  try {
    unlisten = await onFfmpegInstallProgress(handleProgress);
    if (attempt.cancelled) {
      setState(IDLE);
      return null;
    }
    attempt.invoked = true;
    const bootstrap = await ffmpegInstall(attempt.id);
    setState({ status: "done", message: installedMessage(before) });
    return bootstrap;
  } catch (err) {
    const error = normalizeCutdownError(err);
    setState(
      error.kind === "cancelled" || attempt.cancelled
        ? IDLE
        : { status: "error", message: error.summary }
    );
    return null;
  } finally {
    if (activeAttempt === attempt) activeAttempt = null;
    unlisten();
  }
}

export async function cancelFfmpegInstall(): Promise<void> {
  if (state.status !== "installing" || !activeAttempt) return;
  const attempt = activeAttempt;
  attempt.cancelled = true;
  setState({ ...state, cancelling: true });
  if (attempt.invoked) {
    await ffmpegInstallCancel(attempt.id);
  }
}

/** Forgets how the last install ended, whether it worked or not. */
export function clearFfmpegInstallResult(): void {
  if (state.status === "error" || state.status === "done") setState(IDLE);
}

/** Forgets the confirmation of an install. A failure stays. */
export function clearFfmpegInstallDone(): void {
  if (state.status === "done") setState(IDLE);
}

/** Whole megabytes, for a button or a download that is under way. */
export function formatMegabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

export function describeInstall(
  install: Extract<FfmpegInstallState, { status: "installing" }>
): { text: string; percent: number | null } {
  if (install.cancelling) return { text: "Cancelling…", percent: null };
  switch (install.stage) {
    case "downloading": {
      const { downloadedBytes: done, totalBytes: total } = install;
      if (!total) return { text: "Downloading FFmpeg…", percent: null };
      return {
        text: `Downloading FFmpeg… ${Math.round(done / 1_000_000)} of ${formatMegabytes(total)}`,
        percent: (done / total) * 100,
      };
    }
    case "verifying":
      return { text: "Checking…", percent: 100 };
    case "extracting":
    case "testing":
      return { text: "Setting up…", percent: 100 };
  }
}

const SOURCE_LABELS: Record<FfmpegStatus["source"], string> = {
  custom: "Chosen by you",
  portable: "Included with this portable copy",
  managed: "Managed by Cutdown",
  bundled: "From an earlier version",
  system: "From your system",
  missing: "",
};

/** Forgets the chosen FFmpeg files. The same words everywhere that offers it. */
export const USE_AUTOMATIC_LABEL = "Use Cutdown's FFmpeg";

export interface FfmpegDescription {
  /** Version and source of the active FFmpeg. */
  title: string;
  message: string | null;
  tone: "ok" | "warn" | null;
  action:
    | { kind: "install"; label: string; sizeBytes: number }
    | { kind: "automatic"; label: string }
    | null;
}

/** What Settings says about FFmpeg, and the one thing the user can do about it. */
export function describeFfmpeg(status: FfmpegStatus): FfmpegDescription {
  const title = status.available
    ? `FFmpeg ${status.version ?? ""}`.trim() + ` · ${SOURCE_LABELS[status.source]}`
    : status.source === "custom"
      ? "The FFmpeg that you chose does not work"
      : "FFmpeg is not set up";
  const install = (label: string): FfmpegDescription["action"] =>
    status.downloadSizeBytes === null
      ? null
      : { kind: "install", label, sizeBytes: status.downloadSizeBytes };

  switch (status.status) {
    case "up_to_date":
      return { title, message: "Up to date", tone: "ok", action: install("Reinstall FFmpeg") };
    case "update_available":
      return {
        title,
        message:
          status.version === status.targetVersion
            ? `A newer build of FFmpeg ${status.targetVersion} is available`
            : `FFmpeg ${status.targetVersion} is available`,
        tone: null,
        action: install("Update FFmpeg"),
      };
    case "damaged":
      return {
        title,
        message: "FFmpeg files are damaged",
        tone: "warn",
        action: install("Reinstall FFmpeg"),
      };
    case "portable":
      return { title, message: null, tone: null, action: null };
    case "not_managed":
    case "custom_invalid":
    case "missing":
      return {
        title,
        message: null,
        tone: null,
        action:
          status.source === "custom"
            ? { kind: "automatic", label: USE_AUTOMATIC_LABEL }
            : install("Download FFmpeg"),
      };
  }
}
