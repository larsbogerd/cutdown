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
  onVolumeChange: (level: number) => void;
}) {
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
        onKeyDown={(e) => {
          if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
            e.stopPropagation();
          }
        }}
        onChange={(e) => onVolumeChange(e.currentTarget.valueAsNumber)}
      />
    </div>
  );
}
