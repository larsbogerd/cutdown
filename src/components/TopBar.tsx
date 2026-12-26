import {
  FileVideo,
  FolderOpen,
  Settings,
  Terminal,
  AlertTriangle,
} from "lucide-react";
import type { FfmpegStatus, MediaInfo } from "../types/ipc";
import {
  fileNameFromPath,
  formatBitrate,
  formatBytes,
  formatFps,
} from "../lib/format";

interface TopBarProps {
  media: MediaInfo | null;
  ffmpegStatus: FfmpegStatus | null;
  hasLogError: boolean;
  onOpenClip: () => void;
  onOpenLog: () => void;
  onOpenSettings: () => void;
}

export function TopBar({
  media,
  ffmpegStatus,
  hasLogError,
  onOpenClip,
  onOpenLog,
  onOpenSettings,
}: TopBarProps) {
  const isMac =
    typeof navigator !== "undefined" &&
    navigator.platform.toUpperCase().includes("MAC");

  const hdrLabel = media?.video.isHdr
    ? media.video.hdrFormat === "pq"
      ? "HDR10"
      : media.video.hdrFormat === "hlg"
        ? "HLG"
        : "HDR"
    : null;

  const audioCount = media?.audioTracks.length ?? 0;

  return (
    <header className="shrink-0 flex flex-col border-b border-[#34343B] bg-[#202023]">
      <div className="h-11 px-3 flex items-center justify-between gap-3">
        {/* Left: Studio mark + title */}
        <div className="flex items-center gap-2.5 shrink-0">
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

        {/* Center: Loaded clip metadata strip */}
        <div className="flex-1 min-w-0 flex items-center justify-center">
          {media ? (
            <div className="flex items-center gap-2 min-w-0 max-w-full px-2.5 py-1 rounded bg-[#18181A] border border-[#34343B] text-[12px]">
              <FileVideo className="w-3.5 h-3.5 text-[#9C9CA6] shrink-0" />
              <span
                className="font-medium text-[#ECECEF] truncate max-w-[240px]"
                title={media.path}
              >
                {fileNameFromPath(media.path)}
              </span>

              <span className="text-[#34343B] select-none">|</span>

              <span className="font-mono tabular-nums text-[#9C9CA6] shrink-0">
                {media.video.displayWidth}×{media.video.displayHeight}
              </span>

              <span className="text-[#34343B] select-none">·</span>

              <span className="font-mono tabular-nums text-[#9C9CA6] shrink-0 flex items-center gap-1">
                {formatFps(media.video.rFrameRate)}
                {media.video.isVfr && (
                  <span
                    className="px-1 py-0.2 rounded text-[10px] font-sans font-medium bg-[#E5A024]/15 text-[#E5A024] border border-[#E5A024]/30"
                    title="Variable frame rate source — normalized to constant frame rate on export"
                  >
                    VFR
                  </span>
                )}
              </span>

              <span className="text-[#34343B] select-none hidden md:inline">·</span>

              <span className="text-[#9C9CA6] uppercase font-mono text-[11px] shrink-0 hidden md:inline">
                {media.video.codec}
              </span>

              {hdrLabel && (
                <span className="px-1.5 py-0.2 rounded text-[10px] font-medium bg-[#2D8CFF]/15 text-[#7AB8FF] border border-[#2D8CFF]/35 shrink-0">
                  {hdrLabel}
                </span>
              )}

              {media.bitrate != null && media.bitrate > 0 && (
                <>
                  <span className="text-[#34343B] select-none hidden lg:inline">·</span>
                  <span className="font-mono tabular-nums text-[#9C9CA6] shrink-0 hidden lg:inline">
                    {formatBitrate(media.bitrate)}
                  </span>
                </>
              )}

              <span className="text-[#34343B] select-none hidden sm:inline">·</span>

              <span className="font-mono tabular-nums text-[#9C9CA6] shrink-0 hidden sm:inline">
                {formatBytes(media.sizeBytes)}
              </span>

              <span className="text-[#34343B] select-none hidden xl:inline">·</span>

              <span className="text-[#9C9CA6] shrink-0 hidden xl:inline">
                {audioCount === 0
                  ? "No audio"
                  : audioCount === 1
                    ? "1 audio track"
                    : `${audioCount} audio tracks`}
              </span>
            </div>
          ) : (
            <span className="text-[12px] text-[#6C6C76]">
              No clip loaded
            </span>
          )}
        </div>

        {/* Right: Primary studio actions */}
        <div className="flex items-center gap-1.5 shrink-0">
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
            title="View FFmpeg command and log"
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
