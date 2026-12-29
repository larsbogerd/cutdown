import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleAlert,
  Copy,
  FolderOpen,
  Play,
  Square,
  X,
} from "lucide-react";
import type { CutdownError, ExportResult, QueueItemView } from "../types/ipc";
import {
  describeQueueAudio,
  describeQueueItem,
  effectiveSpeed,
  fileNameFromPath,
  formatEstimatedSize,
  formatSizeUnderLimit,
  formatTimecode,
  formatTimeLeft,
} from "../lib/format";
import { Button, FileName, IconButton, ProgressBar, SectionTitle } from "./controls";
import { QueueThumbnail } from "./QueueThumbnail";

export interface BatchQueuePanelProps {
  items: QueueItemView[];
  running: boolean;
  editingItemId: number | null;
  /** The item in the editor differs from what is in the queue. */
  editingItemUnsaved: boolean;
  hasActiveClip: boolean;
  /** Add files uses this preset. Null for custom settings. */
  activePresetName: string | null;
  isDragOverQueue: boolean;
  panelRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onStartQueue: () => void;
  onStopQueue: () => void;
  onAddCurrentClip: () => void;
  onAddMultipleFiles: () => void;
  onClearFinished: () => void;
  onSelectItem: (view: QueueItemView) => void;
  onReorderItem: (id: number, toIndex: number) => void;
  onDuplicateItem: (id: number) => void;
  onRetryItem: (id: number) => void;
  onCancelItem: (id: number) => void;
  onRemoveItem: (id: number) => void;
  onRevealOutput: (path: string) => void;
  onInspectLog: (info: {
    result?: ExportResult | null;
    error?: CutdownError | null;
    title: string;
  }) => void;
}

export function BatchQueuePanel({
  items,
  running,
  editingItemId,
  editingItemUnsaved,
  hasActiveClip,
  activePresetName,
  isDragOverQueue,
  panelRef,
  onClose,
  onStartQueue,
  onStopQueue,
  onAddCurrentClip,
  onAddMultipleFiles,
  onClearFinished,
  onSelectItem,
  onReorderItem,
  onDuplicateItem,
  onRetryItem,
  onCancelItem,
  onRemoveItem,
  onRevealOutput,
  onInspectLog,
}: BatchQueuePanelProps) {
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const pendingCount = items.filter((v) => v.item.status === "pending").length;
  const finishedCount = items.filter(
    (v) =>
      v.item.status === "cancelled" ||
      (typeof v.item.status === "object" &&
        ("completed" in v.item.status || "failed" in v.item.status))
  ).length;

  return (
    <aside
      ref={panelRef}
      aria-label="Queue"
      className="w-64 xl:w-76 shrink-0 mr-0.5 flex flex-col min-h-0 bg-panel"
    >
      <div className="shrink-0 px-3 pt-1.5 pb-3 space-y-2">
        <SectionTitle
          action={
            <span className="flex items-center gap-1 -mr-1.5">
              {finishedCount > 0 && (
                <Button variant="quiet" onClick={onClearFinished}>
                  Clear finished
                </Button>
              )}
              <IconButton label="Hide queue" onClick={onClose}>
                <X className="w-4 h-4" />
              </IconButton>
            </span>
          }
        >
          Queue
        </SectionTitle>

        <div className="flex gap-1.5">
          <Button
            className="flex-1"
            disabled={!hasActiveClip}
            onClick={onAddCurrentClip}
            title="Add the open clip with its current settings"
          >
            Add this clip
          </Button>
          <Button
            className="flex-1"
            onClick={onAddMultipleFiles}
            title={
              activePresetName
                ? `Add other clips with the preset "${activePresetName}"`
                : "Add other clips with the current settings"
            }
          >
            Add files
          </Button>
        </div>
      </div>

      <div
        ref={setScrollRoot}
        className={`flex-1 min-h-0 overflow-y-auto border-t-2 border-stage ${
          isDragOverQueue ? "bg-control" : ""
        }`}
      >
        {items.length === 0 ? (
          <div className="h-full px-6 flex flex-col items-center justify-center text-center">
            <p className="font-medium">
              {isDragOverQueue ? "Drop to add to the queue" : "Nothing queued"}
            </p>
          </div>
        ) : (
          <ul>
            {items.map((view, idx) => (
              <QueueRow
                key={view.item.id}
                view={view}
                scrollRoot={scrollRoot}
                selected={editingItemId === view.item.id}
                unsaved={editingItemUnsaved && editingItemId === view.item.id}
                onSelect={() => onSelectItem(view)}
                onMoveUp={
                  idx > 0 ? () => onReorderItem(view.item.id, idx - 1) : undefined
                }
                onMoveDown={
                  idx < items.length - 1
                    ? () => onReorderItem(view.item.id, idx + 1)
                    : undefined
                }
                onDuplicate={() => onDuplicateItem(view.item.id)}
                onRetry={() => onRetryItem(view.item.id)}
                onCancel={() => onCancelItem(view.item.id)}
                onRemove={() => onRemoveItem(view.item.id)}
                onRevealOutput={onRevealOutput}
                onInspectLog={onInspectLog}
              />
            ))}
          </ul>
        )}
      </div>

      {items.length > 0 && (
        <div className="shrink-0 p-3 border-t-2 border-stage">
          {running ? (
            <Button className="w-full h-9!" onClick={onStopQueue}>
              <Square className="w-3.5 h-3.5 fill-current" />
              Stop queue
            </Button>
          ) : (
            <Button
              className="w-full h-9!"
              disabled={pendingCount === 0}
              onClick={onStartQueue}
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              {pendingCount === 0
                ? "Nothing left to export"
                : `Export ${pendingCount} ${pendingCount === 1 ? "item" : "items"}`}
            </Button>
          )}
        </div>
      )}
    </aside>
  );
}

function QueueRow({
  view,
  scrollRoot,
  selected,
  unsaved,
  onSelect,
  onMoveUp,
  onMoveDown,
  onDuplicate,
  onRetry,
  onCancel,
  onRemove,
  onRevealOutput,
  onInspectLog,
}: {
  view: QueueItemView;
  scrollRoot: HTMLElement | null;
  selected: boolean;
  unsaved: boolean;
  onSelect: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onDuplicate: () => void;
  onRetry: () => void;
  onCancel: () => void;
  onRemove: () => void;
  onRevealOutput: BatchQueuePanelProps["onRevealOutput"];
  onInspectLog: BatchQueuePanelProps["onInspectLog"];
}) {
  const { item, durationSeconds, progress } = view;
  const { settings, status } = item;
  const completed =
    typeof status === "object" && "completed" in status ? status.completed : null;
  // The saved name can differ from the planned one, if that was already taken.
  const output = completed?.outputPath ?? item.destination;
  const name = output ? fileNameFromPath(output) : view.fileName;
  const audio = describeQueueAudio(view);
  const failed =
    typeof status === "object" && "failed" in status ? status.failed : null;
  const percent = Math.round(progress?.percent ?? 0);
  const fitsLimit = settings.codec !== "proRes" && "fitToSize" in settings.rateControl;

  const isWholeClip = settings.trimIn === 0 && settings.trimOut === null;
  const end =
    settings.trimOut ??
    (durationSeconds !== null
      ? settings.trimIn + durationSeconds * effectiveSpeed(settings.speed)
      : null);
  const timing = view.sourceTiming;
  const timecode = (seconds: number) =>
    timing && formatTimecode(seconds, timing.fps, timing.duration);
  const range = isWholeClip
    ? "Whole clip"
    : timing
      ? `${timecode(settings.trimIn)} to ${end === null ? "the end" : timecode(end)}`
      : "Trimmed clip";

  return (
    <li
      className={`group relative border-b-2 border-stage ${
        selected ? "bg-control" : "hover:bg-control/50"
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected || undefined}
        title={`Edit ${name}`}
        className="w-full px-3 pt-2.5 pb-1 flex gap-2.5 text-left cursor-pointer -outline-offset-2!"
      >
        <QueueThumbnail
          source={item.source}
          at={settings.trimIn}
          crop={settings.crop}
          scrollRoot={scrollRoot}
        />
        <span className="min-w-0 flex-1">
          <FileName name={name} className="font-medium" />
          <span className="flex gap-2 text-note text-ink-2">
            <span>{range}</span>
            {durationSeconds !== null && (
              <span>{timecode(durationSeconds)}</span>
            )}
          </span>
          <span className="flex gap-2 text-note text-ink-2 whitespace-nowrap overflow-hidden">
            {describeQueueItem(view).map((part) => (
              <span key={part}>{part}</span>
            ))}
          </span>
          {audio.length > 0 && (
            <span className="flex gap-2 text-note text-ink-2">
              {audio.map((part) => (
                <span key={part}>{part}</span>
              ))}
            </span>
          )}
          {unsaved && (
            <span className="flex items-center gap-1.5 text-note">
              <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-ink" />
              Unsaved changes
            </span>
          )}
        </span>
      </button>

      <div className="min-h-7 px-3 pb-1.5 flex flex-wrap items-center justify-end gap-1.5">
        <div className={`min-w-0 ${failed ? "basis-full" : "flex-1"}`}>
          {status === "pending" && (
            <span className="text-ink-2">
              {view.estimatedBytes ? `Waiting, ${formatEstimatedSize(view.estimatedBytes, fitsLimit)}` : "Waiting"}
            </span>
          )}
          {status === "cancelled" && <span className="text-ink-2">Cancelled</span>}
          {status === "running" && (
            <div className="space-y-1.5 pb-1">
              <div className="flex flex-wrap justify-between gap-x-2">
                <span className="font-medium">Exporting {percent}%</span>
                {progress?.etaSeconds != null && (
                  <span className="text-ink-2">
                    {formatTimeLeft(progress.etaSeconds, progress.percent)}
                  </span>
                )}
              </div>
              <ProgressBar percent={percent} label={`Exporting ${name}`} />
            </div>
          )}
          {completed && (
            <span className="flex items-center gap-1.5 whitespace-nowrap">
              <Check aria-hidden="true" className="w-4 h-4 text-ok shrink-0" />
              Saved {formatSizeUnderLimit(completed.sizeBytes)}
            </span>
          )}
          {completed?.adjustmentNote && (
            <span className="block text-note text-ink-2">{completed.adjustmentNote}</span>
          )}
          {failed && (
            <span className="flex items-start gap-1.5" title={failed.summary}>
              <CircleAlert
                aria-hidden="true"
                className="w-4 h-4 mt-px text-error shrink-0"
              />
              <span className="line-clamp-2">{failed.summary}</span>
            </span>
          )}
        </div>

        {completed && (
          <IconButton
            label={`Open the folder of ${name}`}
            title="Open folder"
            onClick={() => onRevealOutput(completed.outputPath)}
          >
            <FolderOpen className="w-4 h-4" />
          </IconButton>
        )}
        {(failed || status === "cancelled") && (
          <Button variant="quiet" aria-label={`Retry ${name}`} onClick={onRetry}>
            Retry
          </Button>
        )}
        {status === "running" && (
          <Button variant="quiet" aria-label={`Cancel ${name}`} onClick={onCancel}>
            Cancel
          </Button>
        )}
        {(completed || failed) && (
          <Button
            variant="quiet"
            onClick={() =>
              onInspectLog({ result: completed, error: failed, title: name })
            }
          >
            Log
          </Button>
        )}
        {status === "pending" && (
          <span className="flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
            <IconButton label={`Move ${name} up`} disabled={!onMoveUp} onClick={onMoveUp}>
              <ArrowUp className="w-4 h-4" />
            </IconButton>
            <IconButton
              label={`Move ${name} down`}
              disabled={!onMoveDown}
              onClick={onMoveDown}
            >
              <ArrowDown className="w-4 h-4" />
            </IconButton>
          </span>
        )}
        <IconButton
          label={`Duplicate ${name}`}
          title="Duplicate"
          onClick={onDuplicate}
        >
          <Copy className="w-4 h-4" />
        </IconButton>
        {status !== "running" && (
          <IconButton
            label={`Remove ${name} from the queue`}
            title="Remove from the queue"
            variant="danger"
            onClick={onRemove}
          >
            <X className="w-4 h-4" />
          </IconButton>
        )}
      </div>
    </li>
  );
}
