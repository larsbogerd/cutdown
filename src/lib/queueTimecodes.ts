import { useEffect, useMemo, useState } from "react";
import type { MediaInfo, QueueItemView } from "../types/ipc";
import { getClipDuration, rationalToNumber } from "./format";
import { probeClip } from "./ipc";

function sourceTiming(media: MediaInfo) {
  return {
    fps: rationalToNumber(media.video.rFrameRate) || 60,
    duration: getClipDuration(media),
  };
}

/**
 * Queue snapshots only carry the trimmed length. Reuse the editor's source
 * timing for splits, duplicates and edits, even after another clip opens.
 * Bulk adds can bypass the editor. Look those up one at a time when visible.
 */
export function useQueueTimecodes(
  items: QueueItemView[],
  media: MediaInfo | null,
  visible: boolean
) {
  type Timing = ReturnType<typeof sourceTiming>;
  const [timings, setTimings] = useState(() => new Map<string, Timing | null>());
  const sources = useMemo(() => new Set(items.map(({ item }) => item.source)), [items]);

  useEffect(() => {
    setTimings((prev) => {
      const current = media && sources.has(media.path) ? sourceTiming(media) : null;
      const saved = media && prev.get(media.path);
      const changed = current && (current.fps !== saved?.fps || current.duration !== saved?.duration);
      if (!changed && [...prev.keys()].every((path) => sources.has(path))) return prev;
      const next = new Map([...prev].filter(([path]) => sources.has(path)));
      if (media && current) next.set(media.path, current);
      return next;
    });
  }, [media, sources]);

  const missing = useMemo(() => visible && items.find(({ item, durationSeconds }) =>
    durationSeconds !== null && item.source !== media?.path && !timings.has(item.source)
  )?.item.source, [visible, items, media, timings]);
  useEffect(() => {
    if (!missing) return;
    let cancelled = false;
    void probeClip(missing).then(sourceTiming, () => null).then((timing) => {
      if (!cancelled) setTimings((prev) => new Map(prev).set(missing, timing));
    });
    return () => { cancelled = true; };
  }, [missing]);

  return useMemo(() => items.map((view) => ({
    ...view,
    sourceTiming: timings.get(view.item.source) ?? undefined,
  })), [items, timings]);
}
