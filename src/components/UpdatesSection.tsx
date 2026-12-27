import { useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { formatBytes } from "../lib/format";
import {
  checkForUpdates,
  getAppVersion,
  useUpdaterState,
} from "../lib/updater";
import { Button, CheckField, Notice, ProgressBar } from "./controls";

interface UpdatesSectionProps {
  checkOnLaunch: boolean;
  onCheckOnLaunchChange: (next: boolean) => void;
  /** An export is running. Installing or restarting now would interrupt it. */
  busy: boolean;
  /** Changes each time the user asks to see this section. 0 means no request. */
  focusRequest: number;
  onInstallAndRestart: () => void;
  onRestart: () => void;
}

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
  onInstallAndRestart,
  onRestart,
}: UpdatesSectionProps) {
  const updater = useUpdaterState();
  const [version, setVersion] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);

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
      className="px-4 py-3 bg-panel space-y-2 outline-none!"
    >
      <div className="h-7 flex items-center gap-2">
        <h3 id="updates-heading" className="font-semibold">
          Updates
        </h3>
        <span className="flex-1 text-ink-2">
          {version && `You have version ${version}`}
        </span>
        <Button
          disabled={
            checking ||
            updater.status === "downloading" ||
            updater.status === "ready" ||
            updater.status === "restarting"
          }
          onClick={() => void checkForUpdates()}
        >
          {checking ? "Checking…" : "Check now"}
        </Button>
      </div>

      <CheckField
        label="Check for updates when Cutdown starts"
        hint="Asks GitHub for the latest version. When this is off, Cutdown only goes online if you check yourself."
        checked={checkOnLaunch}
        onChange={onCheckOnLaunchChange}
      />

      <div aria-live="polite" className="space-y-2 empty:m-0!">
        {updater.status === "up-to-date" && (
          <p className="flex items-center gap-2">
            <Check aria-hidden="true" className="w-4 h-4 text-ok shrink-0" />
            You have the latest version.
          </p>
        )}

        {updater.status === "error" && (
          <Notice tone="warn">{updater.message}</Notice>
        )}

        {updater.status === "available" && (
          <>
            <div className="flex items-center justify-between gap-2">
              <span>
                <span className="font-medium">
                  Cutdown {updater.version} is available
                </span>
                {releaseDate && (
                  <span className="block text-note text-ink-2">
                    Released {releaseDate}
                  </span>
                )}
              </span>
              <Button disabled={busy} onClick={onInstallAndRestart}>
                Update and restart
              </Button>
            </div>
            {updater.notes && (
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-ink-2">
                {updater.notes}
              </p>
            )}
          </>
        )}

        {updater.status === "ready" && (
          <div className="flex items-center justify-between gap-2">
            <span>Cutdown {updater.version} is installed.</span>
            <Button disabled={busy} onClick={onRestart}>
              Restart to update
            </Button>
          </div>
        )}

        {updater.status === "restarting" && (
          <p className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            Restarting to finish the update…
          </p>
        )}

        {busy &&
          (updater.status === "available" || updater.status === "ready") && (
            <p className="text-note text-ink-2">
              Finish or cancel the running export first.
            </p>
          )}
      </div>

      {updater.status === "downloading" && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span>
              {updater.percent === 100
                ? `Installing ${updater.version}…`
                : `Downloading ${updater.version}…`}
            </span>
            <span className="text-ink-2">
              {formatBytes(updater.downloadedBytes)}
              {updater.totalBytes !== null &&
                ` of ${formatBytes(updater.totalBytes)}`}
            </span>
          </div>
          <ProgressBar percent={updater.percent} label="Update download" />
        </div>
      )}
    </section>
  );
}
