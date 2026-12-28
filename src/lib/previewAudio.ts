export interface PreviewAudio {
  // Keep the last audible percentage even when the slider reaches zero.
  level: number;
  muted: boolean;
}

const storageKey = "cutdown.previewAudio";

export function loadPreviewAudio(): PreviewAudio {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (Number.isInteger(saved?.level) && saved.level > 0 && saved.level <= 100 &&
        typeof saved.muted === "boolean") {
      return { level: saved.level, muted: saved.muted };
    }
  } catch {
    // Storage may be unavailable or contain invalid JSON.
  }
  return { level: 100, muted: false };
}

export function savePreviewAudio(audio: PreviewAudio) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(audio));
  } catch {
    // Keep using the in-memory preference.
  }
}

export function togglePreviewMute(audio: PreviewAudio): PreviewAudio {
  return { ...audio, muted: !audio.muted };
}

export function changePreviewVolume(
  audio: PreviewAudio,
  level: number,
  dragStart = audio.level
): PreviewAudio {
  // A single drag to zero can pass through 1% on the way down.
  return level === 0 ? { level: dragStart || 100, muted: true } : { level, muted: false };
}
