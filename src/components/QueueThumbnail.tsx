import { useEffect, useState } from "react";
import type { CropRect } from "../types/ipc";
import { clipThumbnail } from "../lib/ipc";

const MAX_CACHED = 100;
/** Object URLs by clip, time and crop. Survives closing and reopening the queue. */
const cache = new Map<string, Promise<string>>();

function loadThumbnail(source: string, at: number, crop: CropRect | null) {
  const key = JSON.stringify([source, at, crop]);
  let url = cache.get(key);
  if (!url) {
    url = clipThumbnail(source, at, crop).then((blob) =>
      URL.createObjectURL(blob)
    );
    cache.set(key, url);
    url.catch(() => cache.delete(key));
    const oldest = cache.keys().next().value;
    if (cache.size > MAX_CACHED && oldest !== undefined) {
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      void evicted?.then(URL.revokeObjectURL, () => {});
    }
  }
  return url;
}

/** First frame of the queued export. Stays dark when the frame can't be read. */
export function QueueThumbnail({
  source,
  at,
  crop,
}: {
  source: string;
  at: number;
  crop: CropRect | null;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const cropKey = crop && `${crop.x},${crop.y},${crop.width},${crop.height}`;

  useEffect(() => {
    let disposed = false;
    setUrl(null);
    loadThumbnail(source, at, crop).then(
      (next) => {
        if (!disposed) setUrl(next);
      },
      () => {}
    );
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, at, cropKey]);

  return (
    <span className="w-18 h-12 shrink-0 bg-stage flex items-center justify-center overflow-hidden">
      {url && (
        <img src={url} alt="" draggable={false} className="max-w-full max-h-full" />
      )}
    </span>
  );
}
