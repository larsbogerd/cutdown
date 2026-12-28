import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import type { FfmpegStatus } from "../types/ipc";
import {
  describeFfmpeg,
  formatMegabytes,
  type FfmpegInstallState,
} from "../lib/ffmpeg";
import { pickBinaryFile } from "../lib/ipc";
import { Button, Notice, Row, SectionTitle } from "./controls";
import { FfmpegProgress } from "./FfmpegProgress";

interface FfmpegSectionProps {
  status: FfmpegStatus | null;
  install: FfmpegInstallState;
  /** Why FFmpeg cannot be installed right now, for example during an export. */
  blocked: string | null;
  /** The paths in the form. They only count after the user saves the settings. */
  ffmpegPath: string;
  ffprobePath: string;
  /** Changes each time the user asks to choose an FFmpeg. 0 means no request. */
  focusRequest: number;
  onFfmpegPathChange: (path: string) => void;
  onFfprobePathChange: (path: string) => void;
  onInstall: () => void;
  onCancelInstall: () => void;
  onCheck: () => Promise<void>;
  onUseAutomatic: () => void;
}

export function FfmpegSection({
  status,
  install,
  blocked,
  ffmpegPath,
  ffprobePath,
  focusRequest,
  onFfmpegPathChange,
  onFfprobePathChange,
  onInstall,
  onCancelInstall,
  onCheck,
  onUseAutomatic,
}: FfmpegSectionProps) {
  const [checking, setChecking] = useState(false);
  const [showPaths, setShowPaths] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const installing = install.status === "installing";
  // The chosen files cannot change while something uses or replaces FFmpeg.
  const locked = blocked !== null || installing;
  const done = install.status === "done" ? install.message : null;
  const about = status && describeFfmpeg(status);
  const action = about?.action;
  const message = done ?? about?.message;
  const tone = done ? "ok" : about?.tone;

  useEffect(() => {
    if (focusRequest === 0) return;
    setShowPaths(true);
    sectionRef.current?.scrollIntoView({ block: "start" });
    sectionRef.current?.focus({ preventScroll: true });
  }, [focusRequest]);

  // Never hide paths that are in use.
  useEffect(() => {
    if (ffmpegPath || ffprobePath) setShowPaths(true);
  }, [ffmpegPath, ffprobePath]);

  const handleCheck = async () => {
    setChecking(true);
    try {
      await onCheck();
    } finally {
      setChecking(false);
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label="FFmpeg"
      className="px-4 py-3 bg-panel space-y-2 outline-none!"
    >
      <SectionTitle
        action={
          <Button
            disabled={checking || installing}
            onClick={() => void handleCheck()}
            title="Check the FFmpeg files on this computer. This does not go online."
          >
            {checking ? "Checking…" : "Check"}
          </Button>
        }
      >
        FFmpeg
      </SectionTitle>

      {about && (
        <div aria-live="polite" className="space-y-2">
          <div className="flex items-start gap-3">
            <div className="flex-1 min-w-0">
              <p>{about.title}</p>
              {status.ffmpegPath && (
                <p
                  className="truncate font-mono text-note text-ink-3 select-text"
                  title={status.ffmpegPath}
                >
                  {status.ffmpegPath}
                </p>
              )}
            </div>
            {action?.kind === "install" && !installing && (
              <Button
                disabled={blocked !== null || checking}
                onClick={onInstall}
                title={`Downloads ${formatMegabytes(action.sizeBytes)} from Cutdown's GitHub page`}
              >
                {action.label}
              </Button>
            )}
            {action?.kind === "automatic" && (
              <Button disabled={locked} onClick={onUseAutomatic}>
                {action.label}
              </Button>
            )}
          </div>
          {message &&
            !installing &&
            (tone === "warn" ? (
              <Notice tone="warn">{message}</Notice>
            ) : (
              <p className="flex items-center gap-2">
                {tone === "ok" && (
                  <Check
                    aria-hidden="true"
                    className="w-4 h-4 text-ok shrink-0"
                  />
                )}
                {message}
              </p>
            ))}
          {install.status === "error" && (
            <Notice tone="error">{install.message}</Notice>
          )}
        </div>
      )}
      {installing && (
        <FfmpegProgress install={install} onCancel={onCancelInstall} />
      )}
      {blocked && !installing && (
        <p className="text-note text-ink-2">{blocked}</p>
      )}

      <details
        className="group"
        open={showPaths}
        onToggle={(e) => setShowPaths(e.currentTarget.open)}
      >
        <summary className="w-fit rounded list-none flex items-center gap-2 text-ink-2 hover:text-ink cursor-pointer [&::-webkit-details-marker]:hidden">
          <ChevronRight className="w-4 h-4 group-open:rotate-90 transition-transform" />
          Use another FFmpeg
        </summary>
        <div className="mt-2 space-y-2">
          <BinaryPath
            name="ffmpeg"
            value={ffmpegPath}
            detected={status?.ffmpegPath ?? null}
            disabled={locked}
            onChange={onFfmpegPathChange}
          />
          <BinaryPath
            name="ffprobe"
            value={ffprobePath}
            detected={status?.ffprobePath ?? null}
            disabled={locked}
            onChange={onFfprobePathChange}
          />
        </div>
      </details>
    </section>
  );
}

function BinaryPath({
  name,
  value,
  detected,
  disabled,
  onChange,
}: {
  name: string;
  value: string;
  detected: string | null;
  disabled: boolean;
  onChange: (path: string) => void;
}) {
  return (
    <Row label={name}>
      <input
        type="text"
        aria-label={`Path to ${name}`}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={detected ?? "Not found"}
        title={value || detected || undefined}
        className="well flex-1 min-w-0 px-2 disabled:opacity-40"
      />
      <Button
        disabled={disabled}
        onClick={async () => {
          const picked = await pickBinaryFile(`Choose ${name}`);
          if (picked) onChange(picked);
        }}
      >
        Browse
      </Button>
    </Row>
  );
}
