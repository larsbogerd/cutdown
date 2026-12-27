import { useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { parseReleaseNotes, type ReleaseSpan } from "../lib/releaseNotes";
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
  /** Why installing or restarting has to wait, for example for a running export. */
  blocked: string | null;
  /** A portable copy cannot replace itself, so it links to the download page. */
  isPortable: boolean;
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

function renderSpans(spans: ReleaseSpan[]) {
  return spans.map((span, i) => {
    switch (span.type) {
      case "text":
        return span.text;
      case "bold":
        return <strong key={i} className="font-medium text-ink">{span.text}</strong>;
      case "code":
        return (
          <code key={i} className="font-mono text-[11px] bg-stage/80 px-1 py-0.5 rounded text-ink">
            {span.text}
          </code>
        );
    }
  });
}

function ReleaseNotes({ notes, version }: { notes: string; version: string }) {
  const blocks = parseReleaseNotes(notes, version);
  if (!blocks.length) return null;

  return (
    <div className="max-h-48 overflow-y-auto wrap-anywhere space-y-2 text-ink-2">
      {blocks.map((block, i) => {
        switch (block.type) {
          case "heading":
            return (
              <h4 key={i} className="text-ink font-medium">
                {renderSpans(block.spans)}
              </h4>
            );
          case "paragraph":
            return <p key={i}>{renderSpans(block.spans)}</p>;
          case "list":
            return (
              <ul key={i} className="list-disc pl-4 space-y-1">
                {block.items.map((item, j) => (
                  <li key={j}>{renderSpans(item)}</li>
                ))}
              </ul>
            );
        }
      })}
    </div>
  );
}

export function UpdatesSection({
  checkOnLaunch,
  onCheckOnLaunchChange,
  blocked,
  isPortable,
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
        hint="Asks GitHub for the latest version. When this is off, Cutdown only goes online if you check yourself. FFmpeg is only downloaded when you click Download or Update."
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
              {isPortable ? (
                <Button onClick={onInstallAndRestart}>Open download page</Button>
              ) : (
                <Button disabled={blocked !== null} onClick={onInstallAndRestart}>
                  Update and restart
                </Button>
              )}
            </div>
            {isPortable && (
              <p className="text-note text-ink-2">
                Download the new portable .zip and use it instead of this folder.
              </p>
            )}
            {updater.notes && (
              <ReleaseNotes notes={updater.notes} version={updater.version} />
            )}
          </>
        )}

        {updater.status === "ready" && (
          <div className="flex items-center justify-between gap-2">
            <span>Cutdown {updater.version} is installed.</span>
            <Button disabled={blocked !== null} onClick={onRestart}>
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

        {blocked &&
          ((updater.status === "available" && !isPortable) ||
            updater.status === "ready") && (
            <p className="text-note text-ink-2">{blocked}</p>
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
