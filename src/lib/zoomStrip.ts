export interface StripWindow {
  start: number;
  end: number;
}

export interface LoadedStrip extends StripWindow {
  /** Object URL. Whoever receives the strip must revoke it. */
  url: string;
}

interface StripLoaderEvents {
  /** The window being fetched, or null once nothing is loading. */
  onLoading: (window: StripWindow | null) => void;
  onLoaded: (strip: LoadedStrip) => void;
}

/** Decode ahead of time, so the new strip paints in one go. */
async function decodeImage(url: string): Promise<void> {
  const image = new Image();
  image.src = url;
  await image.decode();
}

export function stripRequestUrl(filmstripUrl: string, { start, end }: StripWindow): string {
  const sep = filmstripUrl.includes("?") ? "&" : "?";
  return `${filmstripUrl}${sep}start=${start.toFixed(3)}&end=${end.toFixed(3)}&tiles=16`;
}

/**
 * Loads one zoomed strip at a time. Aborting closes the connection, which
 * makes the preview server stop the FFmpeg process behind it.
 */
export function createStripLoader(
  { onLoading, onLoaded }: StripLoaderEvents,
  decode: (url: string) => Promise<void> = decodeImage
) {
  let controller: AbortController | null = null;

  const cancel = () => {
    if (!controller) return;
    controller.abort();
    controller = null;
    onLoading(null);
  };

  const load = async (filmstripUrl: string, window: StripWindow): Promise<void> => {
    cancel();
    const request = new AbortController();
    const { signal } = request;
    controller = request;
    onLoading(window);

    let url: string | null = null;
    try {
      const response = await fetch(stripRequestUrl(filmstripUrl, window), { signal });
      if (!response.ok) throw new Error(`Filmstrip request failed (${response.status})`);
      const blob = await response.blob();
      signal.throwIfAborted();
      url = URL.createObjectURL(blob);
      await decode(url);
      signal.throwIfAborted();
      onLoaded({ ...window, url });
      url = null;
    } catch (error) {
      // Aborts are routine. After a real failure the full strip stays visible.
      if (!signal.aborted) console.warn("Could not load the zoomed filmstrip.", error);
    } finally {
      if (url) URL.revokeObjectURL(url);
      if (controller === request) {
        controller = null;
        onLoading(null);
      }
    }
  };

  return { load, cancel };
}
