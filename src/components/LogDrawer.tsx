import { useState } from "react";
import { Check, Copy } from "lucide-react";
import type { CutdownError, ExportResult } from "../types/ipc";
import {
  formatDurationShort,
  formatSizeUnderLimit,
  friendlyEncoderLabel,
} from "../lib/format";
import { Button, Dialog, Notice, SectionTitle } from "./controls";

export interface LogContext {
  title: string;
  result?: ExportResult | null;
  error?: CutdownError | null;
}

interface LogDrawerProps {
  open: boolean;
  log: LogContext | null;
  onClose: () => void;
}

export function LogDrawer({ open, log, onClose }: LogDrawerProps) {
  if (!open) return null;

  const error = log?.error ?? null;
  const result = log?.result ?? null;
  const command = error?.ffmpegCommand ?? result?.ffmpegCommand ?? null;
  const output = error?.ffmpegStderr ?? result?.ffmpegStderr ?? null;

  return (
    <Dialog
      side
      title={<span className="block truncate">Export log</span>}
      className="w-140 max-w-[92vw]"
      onClose={onClose}
    >
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-0.5">
        {!error && !result ? (
          <p className="flex-1 px-4 py-3 bg-panel text-ink-2">
            Export a clip to see the FFmpeg command and its output here.
          </p>
        ) : (
          <>
            <section className="px-4 py-3 bg-panel space-y-2">
              {log?.title && <p className="font-medium break-words">{log.title}</p>}
              {error && <Notice tone="error">{error.summary}</Notice>}
              {result && (
                <>
                  <p className="flex items-center gap-2">
                    <Check aria-hidden="true" className="w-4 h-4 text-ok shrink-0" />
                    Saved {formatSizeUnderLimit(result.sizeBytes)} in{" "}
                    {formatDurationShort(result.elapsedSeconds)}
                  </p>
                  {result.adjustmentNote && <p>{result.adjustmentNote}</p>}
                  <p className="text-ink-2">
                    {friendlyEncoderLabel(result.encoder)}
                    {result.attempts > 1 && `, ${result.attempts} attempts`}
                  </p>
                  <p className="text-ink-2 break-all select-text">
                    {result.outputPath}
                  </p>
                </>
              )}
            </section>
            {command && <LogText title="FFmpeg command" text={command} />}
            {output && <LogText title="FFmpeg output" text={output} grow />}
          </>
        )}
      </div>
    </Dialog>
  );
}

function LogText({
  title,
  text,
  grow = false,
}: {
  title: string;
  text: string;
  grow?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // The clipboard is unavailable. The text can still be selected.
    }
  };

  return (
    <section className={`px-4 py-3 bg-panel space-y-2 ${grow ? "flex-1" : ""}`}>
      <SectionTitle
        action={
          <Button onClick={() => void copy()} aria-live="polite">
            {copied ? (
              <Check className="w-4 h-4 text-ok" />
            ) : (
              <Copy className="w-4 h-4" />
            )}
            {copied ? "Copied" : "Copy"}
          </Button>
        }
      >
        {title}
      </SectionTitle>
      <pre className="p-2.5 rounded bg-stage font-mono text-note text-ink-2 whitespace-pre-wrap break-all select-text">
        {text}
      </pre>
    </section>
  );
}
