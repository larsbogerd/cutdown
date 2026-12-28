import type { FfmpegStatus } from "../types/ipc";
import {
  formatMegabytes,
  USE_AUTOMATIC_LABEL,
  type FfmpegInstallState,
} from "../lib/ffmpeg";
import { Button, Notice } from "./controls";
import { FfmpegProgress } from "./FfmpegProgress";

interface FfmpegSetupCardProps {
  ffmpegStatus: FfmpegStatus;
  install: FfmpegInstallState;
  /** Why FFmpeg cannot be installed right now, for example during an app update. */
  blocked: string | null;
  onInstall: () => void;
  onCancelInstall: () => void;
  onChooseExisting: () => void;
  onUseAutomatic: () => void;
}

/** Fills the empty monitor until there is an FFmpeg that works. */
export function FfmpegSetupCard({
  ffmpegStatus,
  install,
  blocked,
  onInstall,
  onCancelInstall,
  onChooseExisting,
  onUseAutomatic,
}: FfmpegSetupCardProps) {
  const customInvalid = ffmpegStatus.status === "custom_invalid";
  const size = ffmpegStatus.downloadSizeBytes;
  const installing = install.status === "installing";
  // A broken chosen FFmpeg is not solved by a download, so say nothing about one.
  const footer =
    blocked ??
    (customInvalid
      ? null
      : size === null
        ? "There is no FFmpeg download for this computer. Install FFmpeg 6.1 or later yourself."
        : "Downloads from Cutdown's GitHub page and is checked before it is installed.");

  return (
    <section
      aria-labelledby="ffmpeg-setup-heading"
      className="w-full max-w-md px-6 space-y-4 text-ui"
    >
      <div className="text-center">
        <h2
          id="ffmpeg-setup-heading"
          className="text-readout font-medium text-ink"
        >
          Set up FFmpeg
        </h2>
        {!customInvalid && (
          <p className="mt-1 text-ink-2">
            Cutdown uses FFmpeg to open and export video. You download it once,
            so Cutdown updates stay small.
          </p>
        )}
      </div>

      {customInvalid && (
        <Notice tone="warn">{ffmpegStatus.error}</Notice>
      )}
      {ffmpegStatus.status === "damaged" && !installing && (
        <Notice tone="warn">
          The FFmpeg files are damaged. Download them again.
        </Notice>
      )}
      {install.status === "error" && (
        <Notice tone="error">{install.message}</Notice>
      )}

      {installing ? (
        <div className="rounded-lg bg-panel px-4 py-3">
          <FfmpegProgress install={install} onCancel={onCancelInstall} />
        </div>
      ) : (
        <div className="flex flex-wrap justify-center gap-2">
          {customInvalid ? (
            <Button
              variant="confirm"
              disabled={blocked !== null}
              onClick={onUseAutomatic}
            >
              {USE_AUTOMATIC_LABEL}
            </Button>
          ) : (
            size !== null && (
              <Button
                variant="confirm"
                disabled={blocked !== null}
                onClick={onInstall}
              >
                {install.status === "error"
                  ? "Try again"
                  : `Download FFmpeg (${formatMegabytes(size)})`}
              </Button>
            )
          )}
          <Button onClick={onChooseExisting}>Choose existing FFmpeg…</Button>
        </div>
      )}

      {footer && <p className="text-center text-note text-ink-3">{footer}</p>}
    </section>
  );
}
