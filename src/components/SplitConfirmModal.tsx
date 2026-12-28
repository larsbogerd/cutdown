import { useState } from "react";
import type { ContainerFormat } from "../types/ipc";
import { formatTimecode } from "../lib/format";
import { Button, CheckField, Dialog, FileName } from "./controls";

interface SplitConfirmModalProps {
  open: boolean;
  splitTime: number;
  fps: number;
  duration: number;
  trimIn: number;
  trimOut: number;
  outputStem: string;
  container: ContainerFormat;
  onCancel: () => void;
  onConfirm: (dontAskAgain: boolean) => void;
}

export function SplitConfirmModal({ open, ...props }: SplitConfirmModalProps) {
  return open ? <SplitDialog {...props} /> : null;
}

function SplitDialog({
  splitTime,
  fps,
  duration,
  trimIn,
  trimOut,
  outputStem,
  container,
  onCancel,
  onConfirm,
}: Omit<SplitConfirmModalProps, "open">) {
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const timecode = (seconds: number) => formatTimecode(seconds, fps, duration);
  const stem = outputStem.trim() || "clip";
  const parts = [
    { name: `${stem}_part1.${container}`, from: trimIn, to: splitTime },
    { name: `${stem}_part2.${container}`, from: splitTime, to: trimOut },
  ];

  return (
    <Dialog
      title={`Split at ${timecode(splitTime)}`}
      className="w-105"
      onClose={onCancel}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm(dontAskAgain);
        }}
        className="flex flex-col gap-0.5"
      >
        <div className="px-4 py-3 bg-panel space-y-3">
          <p>Both parts are added to the queue with the current settings.</p>
          <ul className="space-y-2">
            {parts.map((part) => (
              <li key={part.name}>
                <FileName name={part.name} className="font-medium" />
                <span className="flex gap-3 text-ink-2">
                  <span>
                    {timecode(part.from)} to {timecode(part.to)}
                  </span>
                  <span>
                    {timecode(part.to - part.from)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="px-4 py-3 bg-panel flex items-center gap-2">
          <div className="flex-1">
            <CheckField
              label="Don't ask again"
              checked={dontAskAgain}
              onChange={setDontAskAgain}
            />
          </div>
          <Button onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="confirm" data-initial-focus>
            Split
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
