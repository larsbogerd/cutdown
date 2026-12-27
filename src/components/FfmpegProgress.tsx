import { describeInstall, type FfmpegInstallState } from "../lib/ffmpeg";
import { Button, ProgressBar } from "./controls";

/** Progress of an FFmpeg install, with a way out. */
export function FfmpegProgress({
  install,
  onCancel,
}: {
  install: Extract<FfmpegInstallState, { status: "installing" }>;
  onCancel: () => void;
}) {
  const { text, percent } = describeInstall(install);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span>{text}</span>
        <Button disabled={install.cancelling} onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <ProgressBar percent={percent} label="FFmpeg download" />
    </div>
  );
}
