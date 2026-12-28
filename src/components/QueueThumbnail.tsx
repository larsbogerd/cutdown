import { useEffect, useRef, useState } from "react";
import type { CropRect } from "../types/ipc";
import { clipThumbnail } from "../lib/ipc";

const MAX_CACHED = 100;
export const MAX_CONCURRENT_THUMBNAILS = 3;

/** Resolved object URLs by clip, time and crop. Survives closing and reopening the queue. */
const resolvedCache = new Map<string, string>();

interface PendingJob {
  source: string;
  at: number;
  crop: CropRect | null;
  subscribers: Set<(url: string | null) => void>;
  started: boolean;
}

const activeJobs = new Map<string, PendingJob>();
const queuedKeys: string[] = [];
let inFlight = 0;

function cacheResolvedUrl(key: string, url: string) {
  if (resolvedCache.has(key)) {
    resolvedCache.delete(key);
  }
  resolvedCache.set(key, url);
  while (resolvedCache.size > MAX_CACHED) {
    const oldest = resolvedCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = resolvedCache.get(oldest);
    resolvedCache.delete(oldest);
    if (evicted) URL.revokeObjectURL(evicted);
  }
}

function pumpQueue() {
  while (inFlight < MAX_CONCURRENT_THUMBNAILS && queuedKeys.length > 0) {
    const key = queuedKeys.shift()!;
    const job = activeJobs.get(key);
    if (!job || job.started || job.subscribers.size === 0) {
      if (job && job.subscribers.size === 0) activeJobs.delete(key);
      continue;
    }
    job.started = true;
    inFlight += 1;
    void clipThumbnail(job.source, job.at, job.crop)
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        cacheResolvedUrl(key, url);
        for (const notify of job.subscribers) notify(url);
      })
      .catch(() => {
        for (const notify of job.subscribers) notify(null);
      })
      .finally(() => {
        activeJobs.delete(key);
        inFlight -= 1;
        pumpQueue();
      });
  }
}

function requestThumbnail(
  source: string,
  at: number,
  crop: CropRect | null,
  onResult: (url: string | null) => void
): () => void {
  const key = JSON.stringify([source, at, crop]);
  const cached = resolvedCache.get(key);
  if (cached) {
    resolvedCache.delete(key);
    resolvedCache.set(key, cached);
    onResult(cached);
    return () => {};
  }

  let job = activeJobs.get(key);
  if (!job) {
    job = {
      source,
      at,
      crop,
      subscribers: new Set(),
      started: false,
    };
    activeJobs.set(key, job);
    queuedKeys.push(key);
  }
  job.subscribers.add(onResult);
  pumpQueue();

  return () => {
    const current = activeJobs.get(key);
    if (!current) return;
    current.subscribers.delete(onResult);
    if (current.subscribers.size === 0 && !current.started) {
      activeJobs.delete(key);
      const idx = queuedKeys.indexOf(key);
      if (idx !== -1) queuedKeys.splice(idx, 1);
    }
  };
}

/** Clears cached URLs and pending thumbnail jobs. For unit tests only. */
export function resetThumbnailLoaderForTests() {
  for (const url of resolvedCache.values()) {
    URL.revokeObjectURL(url);
  }
  resolvedCache.clear();
  activeJobs.clear();
  queuedKeys.length = 0;
  inFlight = 0;
}

/** First frame of the queued export. Stays dark when the frame can't be read. */
export function QueueThumbnail({
  source,
  at,
  crop,
  scrollRoot,
}: {
  source: string;
  at: number;
  crop: CropRect | null;
  scrollRoot?: HTMLElement | null;
}) {
  const cropKey = crop && `${crop.x},${crop.y},${crop.width},${crop.height}`;
  const cacheKey = JSON.stringify([source, at, crop]);
  const [url, setUrl] = useState<string | null>(
    () => resolvedCache.get(cacheKey) ?? null
  );
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === "undefined"
  );
  const containerRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const cached = resolvedCache.get(cacheKey) ?? null;
    setUrl(cached);
    if (cached) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    // Wait until a provided scroll container ref has attached so we don't churn observers.
    if (scrollRoot === null) return;
    const el = containerRef.current;
    if (!el) return;
    setVisible(false);
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible(entries.some((entry) => entry.isIntersecting));
      },
      { root: scrollRoot ?? null, rootMargin: "150px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [cacheKey, scrollRoot]);

  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    const cancel = requestThumbnail(source, at, crop, (next) => {
      if (!disposed) setUrl(next);
    });
    return () => {
      disposed = true;
      cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, source, at, cropKey]);

  return (
    <span
      ref={containerRef}
      className="w-18 h-12 shrink-0 bg-stage flex items-center justify-center overflow-hidden"
    >
      {url && (
        <img src={url} alt="" draggable={false} className="max-w-full max-h-full" />
      )}
    </span>
  );
}
