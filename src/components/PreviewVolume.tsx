import { useCallback, useEffect, useRef, useState } from "react";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import type { PreviewAudio } from "../lib/previewAudio";
import { IconButton } from "./controls";

/** Forgives a pointer that briefly slips off the pop-up. */
const CLOSE_DELAY_MS = 220;

/**
 * Speaker button that mutes, with a volume slider. The slider sits beside the
 * button when `inline`, otherwise it pops up on hover or keyboard focus.
 */
export function PreviewVolume({
  audio,
  inline,
  disabled,
  onToggleMute,
  onVolumeChange,
}: {
  audio: PreviewAudio;
  inline: boolean;
  disabled: boolean;
  onToggleMute: () => void;
  onVolumeChange: (level: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const hoveredRef = useRef(false);
  const draggingRef = useRef(false);
  const keyboardRef = useRef(false);

  const show = () => {
    window.clearTimeout(closeTimerRef.current);
    setOpen(true);
  };

  const closeSoon = useCallback(() => {
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      if (!hoveredRef.current && !draggingRef.current && !keyboardRef.current) {
        setOpen(false);
      }
    }, CLOSE_DELAY_MS);
  }, []);

  useEffect(() => () => window.clearTimeout(closeTimerRef.current), []);

  // A drag may end anywhere, and touch has no hover to leave.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      hoveredRef.current = false;
      closeSoon();
    };
    const onRelease = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      closeSoon();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", onRelease, true);
    window.addEventListener("blur", onRelease);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", onRelease, true);
      window.removeEventListener("blur", onRelease);
      draggingRef.current = false;
    };
  }, [open, closeSoon]);

  const volume = audio.muted ? 0 : audio.level;
  const Speaker = audio.muted ? VolumeX : volume <= 50 ? Volume1 : Volume2;
  const muteLabel = audio.muted ? "Unmute preview" : "Mute preview";

  const slider = (
    <input
      type="range"
      min={0}
      max={100}
      value={volume}
      aria-label="Preview volume"
      aria-valuetext={volume + "%"}
      title={volume + "%"}
      disabled={disabled}
      className={`slider ${inline ? "w-16" : "w-24"}`}
      onPointerDown={() => {
        draggingRef.current = true;
      }}
      onKeyDown={(e) => {
        if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
          e.stopPropagation();
        }
      }}
      onChange={(e) => onVolumeChange(e.currentTarget.valueAsNumber)}
    />
  );

  return (
    <div
      ref={rootRef}
      className="relative flex shrink-0 items-center"
      onPointerEnter={() => {
        hoveredRef.current = true;
        show();
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "touch") return;
        hoveredRef.current = false;
        closeSoon();
      }}
      onFocus={(e) => {
        // A mouse click also focuses, but must not pin the pop-up open.
        if (!e.target.matches(":focus-visible")) return;
        keyboardRef.current = true;
        show();
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        keyboardRef.current = false;
        closeSoon();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || inline || !open) return;
        e.stopPropagation();
        rootRef.current?.querySelector("button")?.focus();
        keyboardRef.current = false;
        setOpen(false);
      }}
    >
      <IconButton
        label={muteLabel}
        title={muteLabel + " (M)"}
        disabled={disabled}
        onClick={onToggleMute}
      >
        <Speaker className="w-4 h-4" />
      </IconButton>
      {inline
        ? slider
        : open &&
          !disabled && (
            // The padding bridges the gap, so the pointer never leaves on its way up.
            <div className="absolute bottom-full left-1/2 -translate-x-1/2 z-30 pb-1.5 transition-opacity duration-100 starting:opacity-0">
              <div className="h-9 pl-3 pr-2.5 flex items-center gap-2 rounded bg-control shadow-lg shadow-black/40">
                {slider}
                <span
                  aria-hidden="true"
                  className="w-9 text-right text-ui text-ink-2"
                >
                  {volume}%
                </span>
              </div>
            </div>
          )}
    </div>
  );
}
