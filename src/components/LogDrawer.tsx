import { useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Terminal,
  X,
} from "lucide-react";
import type { CutdownError, ExportResult } from "../types/ipc";
import {
  formatBytes,
  formatDurationShort,
  friendlyEncoderLabel,
} from "../lib/format";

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
  const [copiedField, setCopiedField] = useState<"cmd" | "stderr" | null>(null);

  if (!open) return null;

  const command =
    log?.error?.ffmpegCommand ?? log?.result?.ffmpegCommand ?? null;
  const stderr =
    log?.error?.ffmpegStderr ?? log?.result?.ffmpegStderr ?? null;

  const copyText = async (field: "cmd" | "stderr", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/55 flex justify-end" onClick={onClose}>
      <aside
        className="w-[540px] max-w-[92vw] h-full bg-[#202023] border-l border-[#34343B] shadow-2xl flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#34343B] flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-4 h-4 text-[#9C9CA6] shrink-0" />
            <h2 className="text-[13.5px] font-semibold text-[#ECECEF] truncate">
              FFmpeg log{log?.title ? ` — ${log.title}` : ""}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer"
            aria-label="Close log drawer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {!log || (!log.error && !log.result) ? (
            <div className="p-6 rounded bg-[#18181A] border border-[#34343B] text-center text-[12px] text-[#6C6C76]">
              No export has been run yet. Run an export to inspect the exact FFmpeg command and output log.
            </div>
          ) : (
            <>
              {/* Error diagnosis */}
              {log.error && (
                <div className="p-3 rounded bg-[#E5484D]/10 border border-[#E5484D]/40 space-y-1">
                  <div className="flex items-center gap-2 text-[12.5px] font-medium text-[#E5484D]">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Export failed ({log.error.kind})</span>
                  </div>
                  <p className="text-[12px] text-[#ECECEF] leading-relaxed">
                    {log.error.summary}
                  </p>
                </div>
              )}

              {/* Success summary */}
              {log.result && (
                <div className="p-3 rounded bg-[#2CC56E]/10 border border-[#2CC56E]/35 space-y-1.5 text-[12px]">
                  <div className="flex items-center gap-2 font-medium text-[#2CC56E]">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>Export completed</span>
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11.5px]">
                    <div className="text-[#9C9CA6]">
                      Size:{" "}
                      <span className="font-mono tabular-nums text-[#ECECEF]">
                        {formatBytes(log.result.sizeBytes)}
                      </span>
                    </div>
                    <div className="text-[#9C9CA6]">
                      Time:{" "}
                      <span className="font-mono tabular-nums text-[#ECECEF]">
                        {formatDurationShort(log.result.elapsedSeconds)}
                      </span>
                    </div>
                    <div className="text-[#9C9CA6]">
                      Encoder:{" "}
                      <span className="text-[#ECECEF]">
                        {friendlyEncoderLabel(log.result.encoder)}
                      </span>
                    </div>
                    <div className="text-[#9C9CA6]">
                      Attempts:{" "}
                      <span className="font-mono tabular-nums text-[#ECECEF]">
                        {log.result.attempts}
                      </span>
                    </div>
                  </div>
                  <div className="text-[11px] font-mono text-[#9C9CA6] break-all pt-1 border-t border-[#2CC56E]/20">
                    {log.result.outputPath}
                  </div>
                </div>
              )}

              {/* Exact FFmpeg Command */}
              {command && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-medium text-[#ECECEF]">
                      FFmpeg command
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText("cmd", command)}
                      className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#ECECEF] flex items-center gap-1 cursor-pointer"
                    >
                      {copiedField === "cmd" ? (
                        <>
                          <Check className="w-3 h-3 text-[#2CC56E]" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3 text-[#9C9CA6]" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="p-2.5 rounded bg-[#18181A] border border-[#34343B] font-mono text-[11px] text-[#ECECEF] whitespace-pre-wrap break-all select-text leading-relaxed">
                    {command}
                  </pre>
                </div>
              )}

              {/* Raw FFmpeg stderr */}
              {stderr && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-medium text-[#ECECEF]">
                      FFmpeg output (stderr)
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText("stderr", stderr)}
                      className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#ECECEF] flex items-center gap-1 cursor-pointer"
                    >
                      {copiedField === "stderr" ? (
                        <>
                          <Check className="w-3 h-3 text-[#2CC56E]" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3 text-[#9C9CA6]" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="p-2.5 rounded bg-[#18181A] border border-[#34343B] font-mono text-[10.5px] text-[#9C9CA6] whitespace-pre-wrap break-all select-text max-h-[420px] overflow-y-auto leading-relaxed">
                    {stderr}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
