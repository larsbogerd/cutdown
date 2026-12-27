import { afterEach, describe, expect, it, vi } from "vitest";
import glintSoft from "../assets/glint-soft.wav";
import { playExportSound } from "./exportSound";

describe("export completion sound", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("plays Glint Soft once per enabled completion and skips muted exports", async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const Audio = vi.fn(class {
      play = play;
    });
    vi.stubGlobal("Audio", Audio);

    await playExportSound(true);
    expect(Audio).toHaveBeenCalledWith(glintSoft);
    expect(play).toHaveBeenCalledTimes(1);
    await playExportSound(false);
    expect(Audio).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(1);
    await playExportSound(true);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("tolerates unavailable audio output", async () => {
    vi.stubGlobal("Audio", class {
      play() {
        return Promise.reject(new Error("Playback unavailable"));
      }
    });
    await expect(playExportSound(true)).resolves.toBeUndefined();
  });
});
