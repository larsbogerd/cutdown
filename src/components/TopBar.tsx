import { CircleAlert, Keyboard, Layers, Loader2, Settings, X } from "lucide-react";
import type { FfmpegStatus, MediaInfo } from "../types/ipc";
import type { UpdaterState } from "../lib/updater";
import {
  describeInstall,
  type FfmpegInstallState,
  USE_AUTOMATIC_LABEL,
} from "../lib/ffmpeg";
import {
  fileNameFromPath,
  formatBytes,
  formatDurationCompactClock,
  formatFps,
  getClipDuration,
  hdrFormatLabel,
} from "../lib/format";
import { Banner, Button, IconButton } from "./controls";
import { UpdateStatusButton } from "./UpdateStatusButton";

interface TopBarProps {
  media: MediaInfo | null;
  ffmpegStatus: FfmpegStatus | null;
  ffmpegInstall: FfmpegInstallState;
  /** Why FFmpeg cannot be installed right now. */
  ffmpegBlocked: string | null;
  hasLogError: boolean;
  exporting: boolean;
  queueExpanded: boolean;
  queueCount: number;
  queueRunning: boolean;
  updater: UpdaterState;
  /** Why an update cannot be installed right now. */
  updateBlocked: string | null;
  onToggleQueue: () => void;
  onCloseClip: () => void;
  onOpenShortcuts: () => void;
  onOpenLog: () => void;
  onOpenSettings: () => void;
  onOpenUpdates: () => void;
  onOpenFfmpegSettings: () => void;
  onInstallFfmpeg: () => void;
  onCancelFfmpegInstall: () => void;
  onUseAutomaticFfmpeg: () => void;
  onInstallUpdate: () => void;
  onRestartToUpdate: () => void;
}

export function TopBar({
  media,
  ffmpegStatus,
  ffmpegInstall,
  ffmpegBlocked,
  hasLogError,
  exporting,
  queueExpanded,
  queueCount,
  queueRunning,
  updater,
  updateBlocked,
  onToggleQueue,
  onCloseClip,
  onOpenShortcuts,
  onOpenLog,
  onOpenSettings,
  onOpenUpdates,
  onOpenFfmpegSettings,
  onInstallFfmpeg,
  onCancelFfmpegInstall,
  onUseAutomaticFfmpeg,
  onInstallUpdate,
  onRestartToUpdate,
}: TopBarProps) {
  const isMac =
    typeof navigator !== "undefined" &&
    navigator.platform.toUpperCase().includes("MAC");
  const mod = isMac ? "⌘" : "Ctrl+";

  return (
    <>
      <header className="shrink-0 mb-0.5 h-11 px-3 bg-panel flex items-center gap-3">
        <Button
          onClick={onToggleQueue}
          aria-pressed={queueExpanded}
          className={queueExpanded ? "bg-selected!" : ""}
          title={`Show or hide the queue (${mod}B)`}
        >
          {queueRunning ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Layers className="w-4 h-4 text-ink-2" />
          )}
          Queue
          {queueCount > 0 && (
            <span className={queueExpanded ? "text-ink" : "text-ink-2"}>
              {queueCount}
            </span>
          )}
        </Button>

        {media ? (
          <SourceDetails media={media} />
        ) : (
          <span className="flex-1 min-w-0" />
        )}

        <div className="flex items-center gap-1.5 shrink-0">
          {hasLogError && (
            <Button onClick={onOpenLog} title={`View the FFmpeg log (${mod}L)`}>
              <CircleAlert className="w-4 h-4 text-error" />
              View error log
            </Button>
          )}

          <UpdateStatusButton
            updater={updater}
            blocked={updateBlocked}
            manualUpdate={
              ffmpegStatus?.manualUpdate ??
              (ffmpegStatus?.isPortable ? "portable" : null)
            }
            onInstallAndRestart={onInstallUpdate}
            onRestart={onRestartToUpdate}
            onOpenUpdates={onOpenUpdates}
          />

          <IconButton
            label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={onOpenShortcuts}
          >
            <Keyboard className="w-4 h-4" />
          </IconButton>
          <IconButton
            label="Settings"
            title={`Settings (${mod},)`}
            onClick={onOpenSettings}
          >
            <Settings className="w-4 h-4" />
          </IconButton>

          {media && (
            <IconButton
              label="Close clip"
              title={`Close clip (${mod}N)`}
              disabled={exporting}
              onClick={onCloseClip}
            >
              <X className="w-4 h-4" />
            </IconButton>
          )}
        </div>
      </header>

      {/* Without a clip, the monitor shows the setup card for a missing FFmpeg. */}
      {ffmpegStatus &&
        (media || ffmpegStatus.available) &&
        (ffmpegInstall.status === "installing" ? (
          <Banner
            tone={null}
            action={
              <Button
                disabled={ffmpegInstall.cancelling}
                onClick={onCancelFfmpegInstall}
              >
                Cancel
              </Button>
            }
          >
            {describeInstall(ffmpegInstall).text}
          </Banner>
        ) : (
          !ffmpegStatus.available && (
            <Banner
              tone={ffmpegInstall.status === "error" ? "error" : "warn"}
              action={
                <>
                  {ffmpegStatus.status === "custom_invalid" ? (
                    <Button
                      disabled={ffmpegBlocked !== null}
                      title={ffmpegBlocked ?? undefined}
                      onClick={onUseAutomaticFfmpeg}
                    >
                      {USE_AUTOMATIC_LABEL}
                    </Button>
                  ) : (
                    ffmpegStatus.downloadSizeBytes !== null && (
                      <Button
                        disabled={ffmpegBlocked !== null}
                        title={ffmpegBlocked ?? undefined}
                        onClick={onInstallFfmpeg}
                      >
                        Download FFmpeg
                      </Button>
                    )
                  )}
                  <Button onClick={onOpenFfmpegSettings}>Open settings</Button>
                </>
              }
            >
              {ffmpegInstall.status === "error"
                ? ffmpegInstall.message
                : (ffmpegStatus.error ??
                  "FFmpeg was not found. Choose where it is in Settings.")}
            </Banner>
          )
        ))}
    </>
  );
}

function SourceDetails({ media }: { media: MediaInfo }) {
  const { video, audioTracks } = media;
  const hdr = hdrFormatLabel(media);
  const details = [
    `${video.displayWidth}×${video.displayHeight}`,
    formatFps(video.rFrameRate),
    formatDurationCompactClock(getClipDuration(media)),
    formatBytes(media.sizeBytes),
    hdr,
    audioTracks.length === 0
      ? "No audio"
      : audioTracks.length === 1
        ? "1 audio track"
        : `${audioTracks.length} audio tracks`,
  ].filter(Boolean);

  return (
    <div className="flex-1 min-w-0 flex items-baseline gap-4 overflow-hidden">
      <span
        className="min-w-24 shrink truncate text-ui font-medium text-ink"
        title={media.path}
      >
        {fileNameFromPath(media.path)}
      </span>
      <span
        className="shrink-[2] min-w-0 flex gap-3 overflow-hidden whitespace-nowrap text-ui text-ink-2"
        title={
          video.isVfr
            ? "This clip has a variable frame rate. Exports use a constant one."
            : undefined
        }
      >
        {details.map((detail) => (
          <span key={detail}>{detail}</span>
        ))}
        {video.isVfr && <span>Variable frame rate</span>}
      </span>
    </div>
  );
}
