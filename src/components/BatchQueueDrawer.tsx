import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Layers,
  ListPlus,
  Play,
  Plus,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import type { CutdownError, ExportResult, QueueItemView } from "../types/ipc";
import {
  formatBytes,
  formatDurationCompactClock,
  summarizeSettingsBadge,
} from "../lib/format";

interface BatchQueueDrawerProps {
  expanded: boolean;
  items: QueueItemView[];
  running: boolean;
  editingItemId: number | null;
  hasActiveClip: boolean;
  isDragOverQueue: boolean;
  drawerRef: React.RefObject<HTMLElement | null>;
  onToggleExpand: () => void;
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

export function BatchQueueDrawer({
  expanded,
  items,
  running,
  editingItemId,
  hasActiveClip,
  isDragOverQueue,
  drawerRef,
  onToggleExpand,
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
}: BatchQueueDrawerProps) {
  const activeJob = items.find((v) => v.item.status === "running");
  const pendingCount = items.filter((v) => v.item.status === "pending").length;
  const finishedCount = items.filter(
    (v) =>
      v.item.status === "cancelled" ||
      (typeof v.item.status === "object" &&
        ("completed" in v.item.status || "failed" in v.item.status))
  ).length;

  return (
    <section
      ref={drawerRef}
      className={`shrink-0 bg-[#202023] border-t transition-colors ${
        isDragOverQueue ? "border-[#2D8CFF]" : "border-[#34343B]"
      }`}
    >
      {/* Collapsed / Header bar */}
      <div className="h-9 px-3 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onToggleExpand}
          className="flex items-center gap-2 text-[12px] font-medium text-[#ECECEF] hover:text-white cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[#9C9CA6]" />
          ) : (
            <ChevronUp className="w-3.5 h-3.5 text-[#9C9CA6]" />
          )}
          <Layers className="w-3.5 h-3.5 text-[#9C9CA6]" />
          <span>Batch queue</span>
          <span className="px-1.5 py-0.2 rounded bg-[#2A2A2F] border border-[#34343B] font-mono tabular-nums text-[11px] text-[#9C9CA6]">
            {items.length}
          </span>
        </button>

        {/* Active job mini progress in collapsed bar */}
        <div className="flex-1 min-w-0 flex items-center justify-center">
          {activeJob && (
            <div className="flex items-center gap-2.5 max-w-md w-full text-[11.5px]">
              <span className="text-[#9C9CA6] truncate max-w-[180px]">
                {activeJob.fileName}
              </span>
              <div className="flex-1 h-1.5 rounded-full bg-[#18181A] overflow-hidden">
                <div
                  className="h-full bg-[#2D8CFF] transition-[width] duration-150"
                  style={{
                    width: `${Math.max(3, Math.min(100, activeJob.progress?.percent ?? 0))}%`,
                  }}
                />
              </div>
              <span className="font-mono tabular-nums text-[#ECECEF] shrink-0">
                {Math.round(activeJob.progress?.percent ?? 0)}%
              </span>
            </div>
          )}
        </div>

        {/* Right: Run / Stop controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {running ? (
            <button
              type="button"
              onClick={onStopQueue}
              className="h-6.5 px-2.5 rounded bg-[#E5484D]/15 hover:bg-[#E5484D]/25 border border-[#E5484D]/40 text-[#E5484D] text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={pendingCount === 0}
              onClick={onStartQueue}
              className="h-6.5 px-2.5 rounded bg-[#2D8CFF] hover:bg-[#3A95FF] text-white text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>Run queue</span>
            </button>
          )}
        </div>
      </div>

      {/* Expanded Drawer Body */}
      {expanded && (
        <div
          className={`h-52 border-t border-[#34343B]/80 flex flex-col ${
            isDragOverQueue ? "bg-[#2D8CFF]/8" : "bg-[#18181A]"
          }`}
        >
          {/* Drawer Toolbar */}
          <div className="shrink-0 px-3 py-1.5 bg-[#202023]/70 border-b border-[#34343B]/70 flex items-center justify-between gap-2 text-[11.5px]">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!hasActiveClip}
                onClick={onAddCurrentClip}
                className="h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ListPlus className="w-3 h-3 text-[#9C9CA6]" />
                <span>Add current clip</span>
              </button>
              <button
                type="button"
                onClick={onAddMultipleFiles}
                className="h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Plus className="w-3 h-3 text-[#9C9CA6]" />
                <span>Add clips…</span>
              </button>
              {finishedCount > 0 && (
                <button
                  type="button"
                  onClick={onClearFinished}
                  className="h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] transition-colors cursor-pointer"
                >
                  Clear finished ({finishedCount})
                </button>
              )}
            </div>

            <span className="text-[11px] text-[#6C6C76] hidden md:inline">
              {isDragOverQueue
                ? "Release to add clips with current preset"
                : "Drop multiple clips here to queue with current settings · Click a row to edit"}
            </span>
          </div>

          {/* Queue Table */}
          <div className="flex-1 min-h-0 overflow-y-auto">
            {items.length === 0 ? (
              <div className="h-full flex items-center justify-center text-[12px] text-[#6C6C76]">
                Queue is empty. Drop clips here or click “Add current clip”.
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
                      className={`px-3 py-1.5 flex items-center gap-3 text-[12px] transition-colors cursor-pointer ${
                        isEditing
                          ? "bg-[#2D8CFF]/12 border-l-2 border-l-[#2D8CFF]"
                          : "hover:bg-[#202023]"
                      }`}
                    >
                      {/* Filename & duration */}
                      <div className="min-w-0 flex-1 flex items-center gap-2">
                        <span
                          className="font-medium text-[#ECECEF] truncate"
                          title={item.source}
                        >
                          {view.fileName}
                        </span>
                        {view.durationSeconds != null && (
                          <span className="font-mono tabular-nums text-[11px] text-[#6C6C76] shrink-0">
                            {formatDurationCompactClock(view.durationSeconds)}
                          </span>
                        )}
                      </div>

                      {/* Settings Badge */}
                      <span className="px-2 py-0.5 rounded bg-[#202023] border border-[#34343B] text-[11px] text-[#9C9CA6] shrink-0 hidden sm:inline">
                        {summarizeSettingsBadge(item.settings)}
                      </span>

                      {/* Status / Progress */}
                      <div className="w-40 shrink-0 flex items-center justify-end gap-2">
                        {isPending && (
                          <span className="text-[11px] text-[#9C9CA6]">
                            Pending
                            {view.estimatedBytes
                              ? ` · ~${formatBytes(view.estimatedBytes)}`
                              : ""}
                          </span>
                        )}

                        {isRunning && (
                          <div className="flex items-center gap-2 w-full">
                            <div className="flex-1 h-1.5 rounded-full bg-[#2A2A2F] overflow-hidden">
                              <div
                                className="h-full bg-[#2D8CFF] transition-[width] duration-150"
                                style={{
                                  width: `${Math.max(4, Math.min(100, view.progress?.percent ?? 0))}%`,
                                }}
                              />
                            </div>
                            <span className="font-mono tabular-nums text-[11px] text-[#ECECEF]">
                              {Math.round(view.progress?.percent ?? 0)}%
                            </span>
                          </div>
                        )}

                        {isCompleted && (
                          <span className="flex items-center gap-1 text-[11px] text-[#2CC56E] font-mono tabular-nums">
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            {formatBytes(status.completed.sizeBytes)}
                          </span>
                        )}

                        {isFailed && (
                          <span
                            className="flex items-center gap-1 text-[11px] text-[#E5484D] truncate"
                            title={status.failed.summary}
                          >
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">Failed</span>
                          </span>
                        )}

                        {status === "cancelled" && (
                          <span className="text-[11px] text-[#6C6C76]">
                            Cancelled
                          </span>
                        )}
                      </div>

                      {/* Row actions */}
                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isCompleted && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                onRevealOutput(status.completed.outputPath)
                              }
                              className="h-6 px-1.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[10.5px] flex items-center gap-1 cursor-pointer"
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
                            className="h-6 px-1.5 rounded bg-[#E5484D]/15 hover:bg-[#E5484D]/25 border border-[#E5484D]/40 text-[#ECECEF] text-[10.5px] flex items-center gap-1 cursor-pointer"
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
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
