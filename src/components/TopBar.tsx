import {
  AlertTriangle,
  FolderOpen,
  Layers,
  Loader2,
  Settings,
  Terminal,
  X,
} from "lucide-react";
import type { FfmpegStatus, MediaInfo } from "../types/ipc";
import type { UpdaterState } from "../lib/updater";
import { UpdateStatusButton } from "./UpdateStatusButton";

interface TopBarProps {
  media: MediaInfo | null;
  ffmpegStatus: FfmpegStatus | null;
  hasLogError: boolean;
  exporting: boolean;
  queueExpanded: boolean;
  queueCount: number;
  queueRunning: boolean;
  updater: UpdaterState;
  onToggleQueue: () => void;
  onCloseClip: () => void;
  onOpenClip: () => void;
  onOpenLog: () => void;
  onOpenSettings: () => void;
  onOpenUpdates: () => void;
  onInstallUpdate: () => void;
  onRestartToUpdate: () => void;
}

export function TopBar({
  media,
  ffmpegStatus,
  hasLogError,
  exporting,
  queueExpanded,
  queueCount,
  queueRunning,
  updater,
  onToggleQueue,
  onCloseClip,
  onOpenClip,
  onOpenLog,
  onOpenSettings,
  onOpenUpdates,
  onInstallUpdate,
  onRestartToUpdate,
}: TopBarProps) {
  const isMac =
    typeof navigator !== "undefined" &&
    navigator.platform.toUpperCase().includes("MAC");

  return (
    <header className="shrink-0 flex flex-col border-b border-[#34343B] bg-[#202023]">
      <div className="h-11 px-3 flex items-center justify-between gap-3">
        {/* Left: Studio mark + title + Batch Queue toggle */}
        <div className="flex items-center gap-2.5 shrink-0">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded bg-[#2D8CFF]/15 border border-[#2D8CFF]/40 flex items-center justify-center">
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <rect
                  x="1.5"
                  y="2.5"
                  width="13"
                  height="11"
                  rx="1.5"
                  stroke="#2D8CFF"
                  strokeWidth="1.4"
                />
                <path
                  d="M5 2.5V13.5M11 2.5V13.5"
                  stroke="#2D8CFF"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
                <rect x="6.5" y="5.5" width="3" height="5" rx="0.5" fill="#2D8CFF" />
              </svg>
            </div>
            <span className="font-semibold text-[13.5px] tracking-[-0.01em] text-[#ECECEF]">
              Cutdown
            </span>
          </div>

          <span className="h-4 w-px bg-[#34343B]" aria-hidden="true" />

          <button
            type="button"
            onClick={onToggleQueue}
            className={`h-7 px-2.5 rounded border text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
              queueExpanded
                ? "bg-[#2D8CFF]/18 border-[#2D8CFF]/60 text-[#ECECEF]"
                : "bg-[#2A2A2F] hover:bg-[#33333A] border-[#34343B] text-[#ECECEF]"
            }`}
            title={`Toggle batch queue (${isMac ? "⌘B" : "Ctrl+B"})`}
          >
            {queueRunning ? (
              <Loader2 className="w-3.5 h-3.5 text-[#2D8CFF] animate-spin" />
            ) : (
              <Layers className="w-3.5 h-3.5 text-[#9C9CA6]" />
            )}
            <span>Queue</span>
            {queueCount > 0 && (
              <span
                className={`px-1.5 py-0.2 rounded font-mono tabular-nums text-[10.5px] ${
                  queueRunning
                    ? "bg-[#2D8CFF] text-white"
                    : "bg-[#18181A] border border-[#34343B] text-[#9C9CA6]"
                }`}
              >
                {queueCount}
              </span>
            )}
          </button>
        </div>

        {/* Center: intentionally clean */}
        <div className="flex-1 min-w-0" />

        {/* Right: Primary studio actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          {media && (
            <button
              type="button"
              disabled={exporting}
              onClick={onCloseClip}
              className="h-7 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] text-[12px] font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              title={`Close clip (${isMac ? "⌘N" : "Ctrl+N"})`}
            >
              <X className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Close clip</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenClip}
            className="h-7 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
            title={`Open video clip (${isMac ? "⌘O" : "Ctrl+O"})`}
          >
            <FolderOpen className="w-3.5 h-3.5 text-[#9C9CA6]" />
            <span>Open clip</span>
            <kbd className="hidden sm:inline ml-0.5 text-[10px] font-mono text-[#6C6C76]">
              {isMac ? "⌘O" : "Ctrl+O"}
            </kbd>
          </button>

          <button
            type="button"
            onClick={onOpenLog}
            className="relative h-7 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
            title={`View FFmpeg command and log (${isMac ? "⌘L" : "Ctrl+L"})`}
          >
            <Terminal className="w-3.5 h-3.5 text-[#9C9CA6]" />
            <span className="hidden sm:inline">FFmpeg log</span>
            {hasLogError && (
              <span
                className="w-2 h-2 rounded-full bg-[#E5484D]"
                aria-label="Latest export had an error"
              />
            )}
          </button>

          <UpdateStatusButton
            updater={updater}
            busy={exporting || queueRunning}
            onInstallAndRestart={onInstallUpdate}
            onRestart={onRestartToUpdate}
            onOpenUpdates={onOpenUpdates}
          />

          <button
            type="button"
            onClick={onOpenSettings}
            className="h-7 w-7 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center transition-colors cursor-pointer"
            title="Settings"
            aria-label="Settings"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Missing FFmpeg warning bar */}
      {ffmpegStatus && !ffmpegStatus.available && (
        <div className="px-3 py-1.5 bg-[#E5A024]/10 border-t border-[#E5A024]/25 flex items-center justify-between gap-2 text-[12px]">
          <div className="flex items-center gap-2 text-[#E5A024] min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              {ffmpegStatus.error ??
                "FFmpeg was not found. Configure a custom FFmpeg/FFprobe path in Settings."}
            </span>
          </div>
          <UpdateStatusButton
            updater={updater}
            busy={exporting || queueRunning}
            onInstallAndRestart={onInstallUpdate}
            onRestart={onRestartToUpdate}
            onOpenUpdates={onOpenUpdates}
          />

          <button
            type="button"
            onClick={onOpenSettings}
            className="shrink-0 px-2 py-0.5 rounded bg-[#E5A024]/20 hover:bg-[#E5A024]/30 text-[#ECECEF] text-[11.5px] font-medium transition-colors cursor-pointer"
          >
            Open settings
          </button>
        </div>
      )}
    </header>
  );
}
