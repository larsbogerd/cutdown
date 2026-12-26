import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  FolderOpen,
  Layers,
  ListPlus,
  Play,
  Plus,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { CutdownError, ExportResult, QueueItemView } from "../types/ipc";
import {
  formatBytes,
  formatDurationCompactClock,
  summarizeSettingsBadge,
} from "../lib/format";

export interface BatchQueuePanelProps {
  items: QueueItemView[];
  running: boolean;
  editingItemId: number | null;
  hasActiveClip: boolean;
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
  hasActiveClip,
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
  onRemoveItem,
  onRevealOutput,
  onInspectLog,
}: BatchQueuePanelProps) {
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
      className={`w-[300px] shrink-0 h-full bg-[#202023] border-r flex flex-col min-h-0 transition-colors ${
        isDragOverQueue ? "border-[#2D8CFF]" : "border-[#34343B]"
      }`}
    >
      {/* Panel Header */}
      <div className="shrink-0 h-10 px-3 border-b border-[#34343B] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-3.5 h-3.5 text-[#9C9CA6] shrink-0" />
          <span className="text-[12.5px] font-semibold text-[#ECECEF] truncate">
            Batch queue
          </span>
          <span className="px-1.5 py-0.2 rounded bg-[#2A2A2F] border border-[#34343B] font-mono tabular-nums text-[10.5px] text-[#9C9CA6]">
            {items.length}
          </span>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="h-6 w-6 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center transition-colors cursor-pointer"
          title="Hide batch queue"
          aria-label="Hide batch queue"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Controls & Toolbar */}
      <div className="shrink-0 p-2.5 border-b border-[#34343B]/80 space-y-2 bg-[#1B1B1E]">
        <div className="flex items-center gap-1.5">
          {running ? (
            <button
              type="button"
              onClick={onStopQueue}
              className="flex-1 h-7 px-2.5 rounded bg-[#E5484D]/15 hover:bg-[#E5484D]/25 border border-[#E5484D]/40 text-[#E5484D] text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Stop queue</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={pendingCount === 0}
              onClick={onStartQueue}
              className="flex-1 h-7 px-2.5 rounded bg-[#2D8CFF] hover:bg-[#3A95FF] text-white text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>Run queue</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-[11px]">
          <button
            type="button"
            disabled={!hasActiveClip}
            onClick={onAddCurrentClip}
            className="flex-1 h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] flex items-center justify-center gap-1 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title="Add current clip and settings to queue"
          >
            <ListPlus className="w-3 h-3 text-[#9C9CA6] shrink-0" />
            <span className="truncate">Add current</span>
          </button>
          <button
            type="button"
            onClick={onAddMultipleFiles}
            className="h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] flex items-center justify-center gap-1 transition-colors cursor-pointer shrink-0"
            title="Pick video clips to add to queue"
          >
            <Plus className="w-3 h-3 text-[#9C9CA6]" />
            <span>Add clips…</span>
          </button>
        </div>

        {finishedCount > 0 && (
          <button
            type="button"
            onClick={onClearFinished}
            className="w-full h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#9C9CA6] hover:text-[#ECECEF] transition-colors cursor-pointer"
          >
            Clear finished ({finishedCount})
          </button>
        )}
      </div>

      {/* Scrollable Queue List */}
      <div
        className={`flex-1 min-h-0 overflow-y-auto transition-colors ${
          isDragOverQueue ? "bg-[#2D8CFF]/10" : "bg-[#18181A]"
        }`}
      >
        {items.length === 0 ? (
          <div className="h-full px-5 flex flex-col items-center justify-center text-center gap-1.5 text-[11.5px] text-[#6C6C76]">
            <p className="text-[#9C9CA6] font-medium">
              {isDragOverQueue ? "Release to queue clips" : "Queue is empty"}
            </p>
            <p className="leading-snug">
              Drop clips here, click “Add current”, or press S on the timeline to split into queue.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#2B2B31]">
            {items.map((view, idx) => {
              const { item } = view;
              const status = item.status;
              const isEditing = editingItemId === item.id;
              const isCompleted =
                typeof status === "object" && "completed" in status;
              const isFailed =
                typeof status === "object" && "failed" in status;
              const isRunning = status === "running";
              const isPending = status === "pending";

              return (
                <div
                  key={item.id}
                  onClick={() => onSelectItem(view)}
                  className={`px-2.5 py-2 space-y-1.5 text-[11.5px] transition-colors cursor-pointer ${
                    isEditing
                      ? "bg-[#2D8CFF]/12 border-l-2 border-l-[#2D8CFF]"
                      : "hover:bg-[#202023]"
                  }`}
                >
                  {/* Top row: filename + duration */}
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span
                      className="font-medium text-[#ECECEF] truncate"
                      title={item.destination || item.source}
                    >
                      {view.fileName}
                    </span>
                    {view.durationSeconds != null && (
                      <span className="font-mono tabular-nums text-[10.5px] text-[#6C6C76] shrink-0">
                        {formatDurationCompactClock(view.durationSeconds)}
                      </span>
                    )}
                  </div>

                  {/* Settings badge */}
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="px-1.5 py-0.5 rounded bg-[#202023] border border-[#34343B] text-[10.5px] text-[#9C9CA6] truncate">
                      {summarizeSettingsBadge(item.settings)}
                    </span>
                  </div>

                  {/* Progress / Status + Actions */}
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <div className="min-w-0 flex-1">
                      {isPending && (
                        <span className="text-[10.5px] text-[#9C9CA6] font-mono tabular-nums">
                          Pending
                          {view.estimatedBytes
                            ? ` · ~${formatBytes(view.estimatedBytes)}`
                            : ""}
                        </span>
                      )}

                      {isRunning && (
                        <div className="flex items-center gap-2">
                          <div className="flex-1 h-1.5 rounded-full bg-[#2A2A2F] overflow-hidden">
                            <div
                              className="h-full bg-[#2D8CFF] transition-[width] duration-150"
                              style={{
                                width: `${Math.max(4, Math.min(100, view.progress?.percent ?? 0))}%`,
                              }}
                            />
                          </div>
                          <span className="font-mono tabular-nums text-[10.5px] text-[#ECECEF] shrink-0">
                            {Math.round(view.progress?.percent ?? 0)}%
                          </span>
                        </div>
                      )}

                      {isCompleted && (
                        <span className="flex items-center gap-1 text-[10.5px] text-[#2CC56E] font-mono tabular-nums">
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          {formatBytes(status.completed.sizeBytes)}
                        </span>
                      )}

                      {isFailed && (
                        <span
                          className="flex items-center gap-1 text-[10.5px] text-[#E5484D] truncate"
                          title={status.failed.summary}
                        >
                          <AlertCircle className="w-3 h-3 shrink-0" />
                          <span className="truncate">Failed</span>
                        </span>
                      )}

                      {status === "cancelled" && (
                        <span className="text-[10.5px] text-[#6C6C76]">
                          Cancelled
                        </span>
                      )}
                    </div>

                    {/* Row actions */}
                    <div
                      className="flex items-center gap-0.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isCompleted && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              onRevealOutput(status.completed.outputPath)
                            }
                            className="h-6 px-1.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[10px] flex items-center gap-1 cursor-pointer"
                            title="Open folder"
                          >
                            <FolderOpen className="w-3 h-3 text-[#2CC56E]" />
                            <span>Folder</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              onInspectLog({
                                result: status.completed,
                                title: view.fileName,
                              })
                            }
                            className="h-6 w-6 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer"
                            title="View log"
                          >
                            <Terminal className="w-3 h-3" />
                          </button>
                        </>
                      )}

                      {isFailed && (
                        <button
                          type="button"
                          onClick={() =>
                            onInspectLog({
                              error: status.failed,
                              title: view.fileName,
                            })
                          }
                          className="h-6 px-1.5 rounded bg-[#E5484D]/15 hover:bg-[#E5484D]/25 border border-[#E5484D]/40 text-[#ECECEF] text-[10px] flex items-center gap-1 cursor-pointer"
                          title="View error log"
                        >
                          <Terminal className="w-3 h-3 text-[#E5484D]" />
                          <span>Log</span>
                        </button>
                      )}

                      {isPending && (
                        <>
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => onReorderItem(item.id, idx - 1)}
                            className="h-6 w-6 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer disabled:opacity-25 disabled:cursor-not-allowed"
                            title="Move up"
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === items.length - 1}
                            onClick={() => onReorderItem(item.id, idx + 1)}
                            className="h-6 w-6 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer disabled:opacity-25 disabled:cursor-not-allowed"
                            title="Move down"
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                        </>
                      )}

                      {!isRunning && (
                        <button
                          type="button"
                          onClick={() => onRemoveItem(item.id)}
                          className="h-6 w-6 rounded hover:bg-[#E5484D]/20 text-[#9C9CA6] hover:text-[#E5484D] flex items-center justify-center cursor-pointer"
                          title="Remove from queue"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Subtle footer hint */}
      <div className="shrink-0 px-2.5 py-1.5 border-t border-[#34343B]/70 bg-[#1B1B1E] text-[10.5px] text-[#6C6C76] truncate">
        {isDragOverQueue
          ? "Release to queue with current settings"
          : "Drop clips here · Click item to edit"}
      </div>
    </aside>
  );
}

export { BatchQueuePanel as BatchQueueDrawer };
