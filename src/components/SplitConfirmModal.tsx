import { useEffect, useState } from "react";
import { Scissors, X } from "lucide-react";
import type { ContainerFormat } from "../types/ipc";
import { formatDurationShort, formatTimecode } from "../lib/format";

interface SplitConfirmModalProps {
  open: boolean;
  splitTime: number;
  trimIn: number;
  trimOut: number;
  outputStem: string;
  container: ContainerFormat;
  onCancel: () => void;
  onConfirm: (dontAskAgain: boolean) => void;
}

export function SplitConfirmModal({
  open,
  splitTime,
  trimIn,
  trimOut,
  outputStem,
  container,
  onCancel,
  onConfirm,
}: SplitConfirmModalProps) {
  const [dontAskAgain, setDontAskAgain] = useState(false);

  useEffect(() => {
    if (open) {
      setDontAskAgain(false);
    }
  }, [open]);

  if (!open) return null;

  const part1Duration = Math.max(0, splitTime - trimIn);
  const part2Duration = Math.max(0, trimOut - splitTime);
  const safeStem = outputStem.trim() || "clip";

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onConfirm(dontAskAgain);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
      onClick={onCancel}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md bg-[#202023] border border-[#34343B] rounded-lg shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#34343B] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Scissors className="w-4 h-4 text-[#2D8CFF]" />
            <h2 className="text-[13.5px] font-semibold text-[#ECECEF]">
              Split clip into batch queue
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="w-7 h-7 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer"
            aria-label="Cancel split"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 space-y-3.5 text-[12px]">
          <div className="flex items-center justify-between px-2.5 py-1.5 rounded bg-[#18181A] border border-[#34343B]">
            <span className="text-[#9C9CA6]">Split point</span>
            <span className="font-mono tabular-nums font-medium text-[#2D8CFF]">
              {formatTimecode(splitTime)}
            </span>
          </div>

          <div className="space-y-2">
            <div className="p-2.5 rounded bg-[#18181A] border border-[#34343B] space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[#ECECEF]">Part 1</span>
                <span className="font-mono tabular-nums text-[11px] text-[#9C9CA6]">
                  {formatDurationShort(part1Duration)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6C6C76]">
                <span>
                  {formatTimecode(trimIn)} → {formatTimecode(splitTime)}
                </span>
                <span className="truncate text-[#9C9CA6]" title={`${safeStem}_part1.${container}`}>
                  {safeStem}_part1.{container}
                </span>
              </div>
            </div>

            <div className="p-2.5 rounded bg-[#18181A] border border-[#34343B] space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[#ECECEF]">Part 2</span>
                <span className="font-mono tabular-nums text-[11px] text-[#9C9CA6]">
                  {formatDurationShort(part2Duration)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6C6C76]">
                <span>
                  {formatTimecode(splitTime)} → {formatTimecode(trimOut)}
                </span>
                <span className="truncate text-[#9C9CA6]" title={`${safeStem}_part2.${container}`}>
                  {safeStem}_part2.{container}
                </span>
              </div>
            </div>
          </div>

          <label className="flex items-center gap-2 pt-0.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={dontAskAgain}
              onChange={(e) => setDontAskAgain(e.target.checked)}
              className="w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer"
            />
            <span className="text-[11.5px] text-[#9C9CA6]">
              Don&apos;t ask me again
            </span>
          </label>
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-[#34343B] bg-[#1B1B1E] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-7.5 px-3 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[12px] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            autoFocus
            className="h-7.5 px-3.5 rounded bg-[#2D8CFF] hover:bg-[#3B95FF] text-white text-[12px] font-medium cursor-pointer"
          >
            Split &amp; Queue
          </button>
        </div>
      </form>
    </div>
  );
}
