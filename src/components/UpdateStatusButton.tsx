import { AlertTriangle, Download, Loader2, RotateCw } from "lucide-react";
import type { ManualUpdateKind } from "../types/ipc";
import type { UpdaterState } from "../lib/updater";
import { Button } from "./controls";

const PROGRESS_RADIUS = 10;
const PROGRESS_CIRCUMFERENCE = 2 * Math.PI * PROGRESS_RADIUS;

interface UpdateStatusButtonProps {
  updater: UpdaterState;
  /** Why an update has to wait, for example to keep a running export alive. */
  blocked: string | null;
  /** Set when this copy cannot replace itself (portable .zip or Linux .deb) and links to the download page. */
  manualUpdate: ManualUpdateKind | null;
  onInstallAndRestart: () => void;
  onRestart: () => void;
  onOpenUpdates: () => void;
}

function DownloadingRing({ percent }: { percent: number | null }) {
  const normalized =
    percent !== null && Number.isFinite(percent)
      ? Math.min(100, Math.max(0, percent))
      : 0;
  const dashOffset = PROGRESS_CIRCUMFERENCE * (1 - normalized / 100);

  return (
    <span className="relative grid w-4 h-4 place-items-center shrink-0">
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 w-full h-full -rotate-90"
        viewBox="0 0 24 24"
      >
        <circle
          cx="12"
          cy="12"
          r={PROGRESS_RADIUS}
          fill="none"
          className="stroke-current/25"
          strokeWidth="2"
        />
        <circle
          cx="12"
          cy="12"
          r={PROGRESS_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeDasharray={PROGRESS_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          strokeWidth="2"
          className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"
        />
      </svg>
    </span>
  );
}

/**
 * Update button in the top bar. Hidden unless there is something to do or to
 * wait for. One click downloads, installs and restarts.
 */
export function UpdateStatusButton({
  updater,
  blocked,
  manualUpdate,
  onInstallAndRestart,
  onRestart,
  onOpenUpdates,
}: UpdateStatusButtonProps) {
  const isManual = manualUpdate !== null;
  if (updater.status === "available") {
    return (
      <Button
        disabled={!isManual && blocked !== null}
        onClick={onInstallAndRestart}
        title={
          isManual
            ? `Open the download page for Cutdown ${updater.version}`
            : (blocked ?? `Download Cutdown ${updater.version} and restart`)
        }
      >
        <Download className="w-4 h-4" />
        Update to {updater.version}
      </Button>
    );
  }

  if (updater.status === "downloading") {
    return (
      <span
        className="px-2 flex items-center gap-1.5 text-ink-2 whitespace-nowrap"
        title={`Cutdown ${updater.version}`}
      >
        <DownloadingRing percent={updater.percent} />
        {updater.percent !== null ? `Updating ${updater.percent}%` : "Updating"}
      </span>
    );
  }

  if (updater.status === "downloaded") {
    return (
      <Button
        disabled={blocked !== null}
        onClick={onInstallAndRestart}
        title={blocked ?? `Install Cutdown ${updater.version} and restart`}
      >
        <Download className="w-4 h-4" />
        Install {updater.version}
      </Button>
    );
  }

  if (updater.status === "installing") {
    return (
      <span className="px-2 flex items-center gap-1.5 text-ink-2 whitespace-nowrap">
        <Loader2 className="w-4 h-4 animate-spin" />
        Installing update
      </span>
    );
  }

  if (updater.status === "restarting") {
    return (
      <span className="px-2 flex items-center gap-1.5 text-ink-2 whitespace-nowrap">
        <Loader2 className="w-4 h-4 animate-spin" />
        Restarting
      </span>
    );
  }

  if (updater.status === "ready") {
    return (
      <Button
        disabled={blocked !== null}
        onClick={onRestart}
        title={blocked ?? `Cutdown ${updater.version} is ready to use`}
      >
        <RotateCw className="w-4 h-4" />
        Restart to update
      </Button>
    );
  }

  if (updater.status === "error" && updater.phase !== "check") {
    return (
      <Button onClick={onOpenUpdates} title={updater.message}>
        <AlertTriangle className="w-4 h-4 text-warn" />
        Update failed
      </Button>
    );
  }

  return null;
}
