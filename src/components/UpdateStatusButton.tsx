import { AlertCircle, Check, Download, Loader2, RotateCw } from "lucide-react";
import type { UpdaterState } from "../lib/updater";

const PROGRESS_RADIUS = 10;
const PROGRESS_CIRCUMFERENCE = 2 * Math.PI * PROGRESS_RADIUS;

interface UpdateStatusButtonProps {
  updater: UpdaterState;
  /** True while an export or batch queue is running (prevents killing an active encode). */
  busy: boolean;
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
    <span className="relative grid w-5 h-5 place-items-center shrink-0">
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
      <Download className="w-2.5 h-2.5" />
    </span>
  );
}

/**
 * Compact T3-Code-inspired TopBar update button.
 * Only renders when an update is available, downloading, ready to restart, or restarting.
 * One click downloads, installs, and relaunches onto the new version.
 */
export function UpdateStatusButton({
  updater,
  busy,
  onInstallAndRestart,
  onRestart,
  onOpenUpdates,
}: UpdateStatusButtonProps) {
  if (updater.status === "available") {
    const title = busy
      ? `Cutdown v${updater.version} is available — finish or cancel the active export before updating`
      : `Update to Cutdown v${updater.version} — click to download and restart`;

    return (
      <button
        type="button"
        disabled={busy}
        onClick={onInstallAndRestart}
        title={title}
        aria-label={title}
        className="h-7 px-2 rounded bg-[#2D8CFF]/15 hover:bg-[#2D8CFF]/25 border border-[#2D8CFF]/45 text-[#7AB8FF] hover:text-[#ECECEF] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
      >
        <span className="relative grid w-3.5 h-3.5 place-items-center shrink-0">
          <Download className="w-3.5 h-3.5" />
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-[#2D8CFF] ring-2 ring-[#202023]"
          />
        </span>
        <span className="hidden sm:inline font-mono tabular-nums text-[11px]">
          v{updater.version}
        </span>
      </button>
    );
  }

  if (updater.status === "downloading") {
    const pct = updater.percent;
    const label =
      pct === 100 ? "Installing…" : pct !== null ? `${pct}%` : "Updating…";
    const title =
      pct === 100
        ? `Installing Cutdown v${updater.version}…`
        : pct !== null
          ? `Downloading Cutdown v${updater.version} (${pct}%)…`
          : `Downloading Cutdown v${updater.version}…`;

    return (
      <button
        type="button"
        disabled
        title={title}
        aria-label={title}
        className="h-7 px-2 rounded bg-[#2D8CFF]/12 border border-[#2D8CFF]/35 text-[#7AB8FF] text-[11px] font-mono tabular-nums flex items-center gap-1.5 cursor-default"
      >
        <DownloadingRing percent={pct} />
        <span>{label}</span>
      </button>
    );
  }

  if (updater.status === "restarting") {
    return (
      <button
        type="button"
        disabled
        title={`Restarting to Cutdown v${updater.version}…`}
        aria-label={`Restarting to Cutdown v${updater.version}…`}
        className="h-7 px-2 rounded bg-[#2CC56E]/12 border border-[#2CC56E]/35 text-[#2CC56E] text-[11px] font-medium flex items-center gap-1.5 cursor-default"
      >
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        <span className="hidden sm:inline">Restarting…</span>
      </button>
    );
  }

  if (updater.status === "ready") {
    const title = busy
      ? `Cutdown v${updater.version} is installed — finish or cancel the active export to restart`
      : `Cutdown v${updater.version} is installed — click to restart`;

    return (
      <button
        type="button"
        disabled={busy}
        onClick={onRestart}
        title={title}
        aria-label={title}
        className="h-7 px-2 rounded bg-[#2CC56E]/15 hover:bg-[#2CC56E]/25 border border-[#2CC56E]/45 text-[#2CC56E] hover:text-[#ECECEF] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
      >
        <span className="relative grid w-3.5 h-3.5 place-items-center shrink-0">
          <RotateCw className="w-3.5 h-3.5" />
          <span className="absolute -right-1 -bottom-1 grid w-2.5 h-2.5 place-items-center rounded-full bg-[#2CC56E] text-[#18181A]">
            <Check className="w-2 h-2" strokeWidth={3} />
          </span>
        </span>
        <span className="hidden sm:inline">Restart</span>
      </button>
    );
  }

  if (updater.status === "error" && updater.phase !== "check") {
    return (
      <button
        type="button"
        onClick={onOpenUpdates}
        title={`${updater.message} Click to open Updates in Settings.`}
        aria-label={updater.message}
        className="h-7 px-2 rounded bg-[#E5A024]/15 hover:bg-[#E5A024]/25 border border-[#E5A024]/45 text-[#E5A024] hover:text-[#ECECEF] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
      >
        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">Update failed</span>
      </button>
    );
  }

  return null;
}
