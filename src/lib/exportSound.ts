import glintSoft from "../assets/glint-soft.mp3";

export async function playExportSound(enabled: boolean): Promise<void> {
  if (!enabled) return;
  try {
    await new Audio(glintSoft).play();
  } catch {
    // Audio may be unavailable. The export itself already succeeded.
  }
}
