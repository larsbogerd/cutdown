import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { formatBytes } from "../lib/format";
import {
  checkForUpdates,
  downloadAndInstallUpdate,
  getAppVersion,
  restartToUpdate,
  useUpdaterState,
} from "../lib/updater";

interface UpdatesSectionProps {
  checkOnLaunch: boolean;
  onCheckOnLaunchChange: (next: boolean) => void;
  /** An export is running. Installing or restarting now would interrupt it. */
  busy: boolean;
  /** Changes each time the user asks to see this section. 0 means no request. */
  focusRequest: number;
}

const PRIMARY_BUTTON =
  "h-7 px-3 rounded bg-[#2D8CFF] hover:bg-[#3B95FF] text-white text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed";

function formatReleaseDate(date: string | null): string | null {
  const parsed = date ? new Date(date) : null;
  return parsed && !Number.isNaN(parsed.getTime())
    ? parsed.toLocaleDateString(undefined, { dateStyle: "medium" })
    : null;
}

export function UpdatesSection({
  checkOnLaunch,
  onCheckOnLaunchChange,
  busy,
  focusRequest,
}: UpdatesSectionProps) {
  const updater = useUpdaterState();
  const [version, setVersion] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    let disposed = false;
    getAppVersion()
      .then((v) => {
        if (!disposed) setVersion(v);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (focusRequest === 0) return;
    sectionRef.current?.scrollIntoView({ block: "start" });
    sectionRef.current?.focus({ preventScroll: true });
  }, [focusRequest]);

  const checking = updater.status === "checking";
  const releaseDate =
    updater.status === "available" ? formatReleaseDate(updater.date) : null;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-labelledby="updates-heading"
      className="space-y-2 scroll-mt-4 outline-none!"
    >
      <div className="flex items-center justify-between gap-2">
        <h3
          id="updates-heading"
          className="text-[12px] font-medium text-[#ECECEF] flex items-center gap-1.5"
        >
          <Download className="w-3.5 h-3.5 text-[#9C9CA6]" />
          <span>Updates</span>
          {version && (
            <span className="font-mono text-[11px] text-[#9C9CA6]">v{version}</span>
          )}
        </h3>
        <button
          type="button"
          disabled={
            checking ||
            updater.status === "downloading" ||
            updater.status === "ready" ||
            updater.status === "restarting"
          }
          onClick={() => void checkForUpdates()}
          className="h-6.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#ECECEF] flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <RefreshCw className={`w-3 h-3 ${checking ? "animate-spin" : ""}`} />
          <span>{checking ? "Checking…" : "Check for updates"}</span>
        </button>
      </div>

      <label className="flex items-start gap-2.5 p-2.5 rounded bg-[#18181A] border border-[#34343B] cursor-pointer">
        <input
          type="checkbox"
          checked={checkOnLaunch}
          onChange={(e) => onCheckOnLaunchChange(e.target.checked)}
          className="mt-0.5 w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer"
        />
        <div>
          <div className="text-[12px] text-[#ECECEF]">Check for updates on launch</div>
          <div className="text-[11px] text-[#6C6C76]">
            Checks GitHub for new releases when Cutdown starts and shows an update
            button in the top bar when one is available. Turn off for zero network traffic.
          </div>
        </div>
      </label>

      <div aria-live="polite">
        {updater.status === "up-to-date" && (
          <div className="text-[11.5px] text-[#2CC56E] flex items-center gap-1.5">
            <Check className="w-3.5 h-3.5 shrink-0" />
            <span>You have the latest version.</span>
          </div>
        )}

        {updater.status === "error" && (
          <div className="text-[11.5px] text-[#ECECEF] flex items-start gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 text-[#E5A024] shrink-0 mt-px" />
            <span>{updater.message}</span>
          </div>
        )}

        {updater.status === "available" && (
          <div className="p-2.5 rounded bg-[#18181A] border border-[#2D8CFF]/45 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[12px] text-[#ECECEF]">
                Cutdown v{updater.version} is available
                {releaseDate && (
                  <span className="text-[11px] text-[#6C6C76]"> · {releaseDate}</span>
                )}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void downloadAndInstallUpdate({
                    autoRelaunch: true,
                    canRelaunch: () => !busyRef.current,
                  })
                }
                className={PRIMARY_BUTTON}
              >
                <Download className="w-3 h-3" />
                <span>Update &amp; restart</span>
              </button>
            </div>
            {updater.notes && (
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-[11.5px] text-[#9C9CA6]">
                {updater.notes}
              </p>
            )}
          </div>
        )}

        {updater.status === "ready" && (
          <div className="p-2.5 rounded bg-[#18181A] border border-[#2CC56E]/45 flex items-center justify-between gap-2">
            <span className="text-[12px] text-[#ECECEF]">
              Cutdown v{updater.version} is installed.
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => void restartToUpdate()}
              className={PRIMARY_BUTTON}
            >
              <RotateCcw className="w-3 h-3" />
              <span>Restart to update</span>
            </button>
          </div>
        )}

        {updater.status === "restarting" && (
          <div className="p-2.5 rounded bg-[#18181A] border border-[#2CC56E]/45 flex items-center gap-2 text-[12px] text-[#ECECEF]">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2CC56E]" />
            <span>Restarting to finish updating to v{updater.version}…</span>
          </div>
        )}

        {busy && (updater.status === "available" || updater.status === "ready") && (
          <p className="mt-1.5 text-[11px] text-[#6C6C76]">
            Finish or cancel the running export first.
          </p>
        )}
      </div>

      {updater.status === "downloading" && (
        <div className="p-2.5 rounded bg-[#18181A] border border-[#34343B] space-y-1.5">
          <div className="flex items-center justify-between text-[11.5px] text-[#ECECEF]">
            <span className="flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2D8CFF]" />
              {updater.percent === 100
                ? `Installing v${updater.version}…`
                : `Downloading v${updater.version}…`}
            </span>
            <span className="font-mono text-[11px] text-[#9C9CA6]">
              {formatBytes(updater.downloadedBytes)}
              {updater.totalBytes !== null && ` / ${formatBytes(updater.totalBytes)}`}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Update download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={updater.percent ?? undefined}
            className="h-1 rounded-full bg-[#2A2A2F] overflow-hidden"
          >
            <div
              className="h-full bg-[#2D8CFF]"
              style={{ width: `${updater.percent ?? 0}%` }}
            />
          </div>
        </div>
      )}
    </section>
  );
}
