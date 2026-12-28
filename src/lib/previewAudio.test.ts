import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changePreviewVolume,
  loadPreviewAudio,
  savePreviewAudio,
  togglePreviewMute,
} from "./previewAudio";

describe("preview audio", () => {
  afterEach(() => vi.unstubAllGlobals());

  const audible = { level: 37, muted: false };

  it("remembers the last audible level for both ways to mute", () => {
    const muted = togglePreviewMute(audible);
    expect(muted).toEqual({ level: 37, muted: true });
    expect(changePreviewVolume(audible, 0)).toEqual(muted);
    expect(togglePreviewMute(muted)).toEqual(audible);
    expect(changePreviewVolume(muted, 12)).toEqual({ level: 12, muted: false });
  });

  it("restores the volume from before a drag through near-silence", () => {
    const muted = [25, 10, 2, 1, 0].reduce(
      (audio, level) => changePreviewVolume(audio, level, audible.level),
      audible
    );
    expect(togglePreviewMute(muted)).toEqual(audible);
    expect(togglePreviewMute(changePreviewVolume(audible, 0, 0))).toEqual({
      level: 100, muted: false,
    });
  });

  it("restores the previous level after restarting at zero", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key),
      setItem: (key: string, value: string) => data.set(key, value),
    });
    savePreviewAudio(changePreviewVolume(audible, 0));
    expect(togglePreviewMute(loadPreviewAudio())).toEqual(audible);
  });

  it.each(["{", '{"level":101,"muted":true}', '{"level":0,"muted":true}'])(
    "ignores invalid preferences %s",
    (raw) => {
      vi.stubGlobal("localStorage", { getItem: () => raw });
      expect(loadPreviewAudio()).toEqual({ level: 100, muted: false });
    }
  );

  it("works without storage", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(() => savePreviewAudio(audible)).not.toThrow();
    expect(loadPreviewAudio()).toEqual({ level: 100, muted: false });
  });
});
