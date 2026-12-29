import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Contrast, Loader2, X } from "lucide-react";
import { cancelQualitySample, normalizeCutdownError, previewQualitySample } from "../lib/ipc";
import type { ExportSettings, MediaInfo, QualitySample } from "../types/ipc";
import { Button, IconButton, Notice } from "./controls";

interface Request {
  id: string;
  key: string;
  media: MediaInfo;
  settings: ExportSettings;
  time: number;
}

export function QualityPreview({ media, settings, time, stage, cropping, busy }: {
  media: MediaInfo;
  settings: ExportSettings;
  time: number;
  stage: RefObject<HTMLDivElement | null>;
  cropping: boolean;
  busy: boolean;
}) {
  const [request, setRequest] = useState<Request | null>(null);
  const [images, setImages] = useState<QualitySample | null>(null);
  const [error, setError] = useState("");
  const [source, setSource] = useState(false);
  const key = request ? JSON.stringify([settings, time]) : "";
  const stale = request && request.key !== key;
  const visible = images && !stale && !busy && !cropping;

  useEffect(() => {
    if (!request || stale || busy || cropping || images || error) return;
    let active = true;
    const { id, media, settings, time } = request;
    void previewQualitySample(id, media, settings, time).then(
      result => { if (active) setImages(result); },
      reason => { if (active) setError(normalizeCutdownError(reason).summary); }
    );
    return () => {
      active = false;
      void cancelQualitySample(id).catch(() => {});
    };
  }, [request, stale, busy, cropping, images, error]);

  useEffect(() => {
    if (!visible) return;
    const down = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "q" || e.ctrlKey || e.metaKey || e.altKey ||
          (e.target instanceof HTMLElement && e.target.closest("input,textarea,select,[contenteditable]"))) return;
      setSource(true);
    };
    const up = (e: KeyboardEvent) => { if (e.key.toLowerCase() === "q") setSource(false); };
    const reset = () => setSource(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", reset);
      reset();
    };
  }, [visible]);

  function start() {
    setImages(null);
    setError("");
    setRequest({ id: crypto.randomUUID(), key: JSON.stringify([settings, time]), media, settings, time });
  }
  function dismiss() {
    setRequest(null);
    setImages(null);
    setError("");
  }
  if (cropping) return null;
  if (settings.codec === "gif") return (
    <Button disabled title="Preview quality isn't available for GIF">
      <Contrast className="w-4 h-4 text-marker" /> Preview quality
    </Button>
  );
  if (!request) return (
    <Button disabled={busy} onClick={start} title={busy ? "Pause playback and finish exports first" : "Compare a short encode with the source"}>
      <Contrast className="w-4 h-4 text-marker" /> Preview quality
    </Button>
  );
  return (
    <>
      {stale || error ? (
        <>
          {stale ? (
            <span role="status" className="truncate text-ui text-ink-2">Sample out of date</span>
          ) : (
            <Notice tone="error" className="min-w-0">
              <p className="truncate" title={error}>{error}</p>
            </Notice>
          )}
          <Button disabled={busy} onClick={start}>Refresh</Button>
        </>
      ) : visible && stage.current ? (
        <>
          <Button
            className="touch-none select-none"
            aria-pressed={source}
            aria-keyshortcuts="Q"
            onPointerDown={e => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setSource(true);
            }}
            onPointerUp={() => setSource(false)}
            onLostPointerCapture={() => setSource(false)}
          >
            Hold to compare · Q
          </Button>
          {createPortal(
            <div className="absolute inset-0 z-10 bg-stage pointer-events-none">
              <img src={images.sample} alt="Encoded sample" className="absolute inset-0 w-full h-full object-contain" />
              <img src={images.source} alt="Source" className={`absolute inset-0 w-full h-full object-contain ${source ? "" : "invisible"}`} />
              <span className="absolute left-3 top-3 bg-panel px-2 py-1 text-ui text-ink">
                <strong className="text-marker">{source ? "Source" : "Sample"}</strong>
                {images.estimate && " · Estimate"}
              </span>
            </div>, stage.current
          )}
        </>
      ) : (
        <span role="status" className="flex gap-2 items-center text-ui text-ink-2">
          {!busy && <Loader2 className="w-4 h-4 animate-spin" />}
          {busy ? "Preview paused" : "Encoding sample…"}
        </span>
      )}
      <IconButton className="order-last" label="Dismiss quality preview" onClick={dismiss}>
        <X className="w-4 h-4" />
      </IconButton>
    </>
  );
}
