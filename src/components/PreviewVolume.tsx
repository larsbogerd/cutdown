import { useRef } from "react";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import type { PreviewAudio } from "../lib/previewAudio";
import { IconButton } from "./controls";

export function PreviewVolume({
  audio,
  disabled,
  onToggleMute,
  onVolumeChange,
}: {
  audio: PreviewAudio;
  disabled: boolean;
  onToggleMute: () => void;
  onVolumeChange: (level: number, dragStart?: number) => void;
}) {
  const dragStart = useRef<number | undefined>(undefined);
  const volume = audio.muted ? 0 : audio.level;
  const Speaker = audio.muted ? VolumeX : volume <= 50 ? Volume1 : Volume2;
  const muteLabel = audio.muted ? "Unmute preview" : "Mute preview";

  return (
    <div className="flex shrink-0 items-center">
      <IconButton
        label={muteLabel}
        title={muteLabel + " (M)"}
        disabled={disabled}
        onClick={onToggleMute}
      >
        <Speaker className="w-4 h-4" />
      </IconButton>
      <input
        type="range"
        min={0}
        max={100}
        value={volume}
        aria-label="Preview volume"
        aria-valuetext={volume + "%"}
        title={volume + "%"}
        disabled={disabled}
        className="slider w-16"
        onPointerDown={() => { dragStart.current = audio.level; }}
        onPointerUp={() => { dragStart.current = undefined; }}
        onPointerCancel={() => { dragStart.current = undefined; }}
        onKeyDown={(e) => {
          dragStart.current = undefined;
          if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
            e.stopPropagation();
          }
        }}
        onChange={(e) => onVolumeChange(e.currentTarget.valueAsNumber, dragStart.current)}
      />
    </div>
  );
}
