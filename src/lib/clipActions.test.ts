import { describe, expect, it } from "vitest";
import { allowsMenuAction, hasUnsavedClipEdits, opensShortcuts } from "./clipActions";

describe("hasUnsavedClipEdits", () => {
  const clean = { trimIn: 0, trimOut: null, crop: null };
  const cropped = { ...clean, crop: { x: 0, y: 0, width: 640, height: 360 } };

  it("ignores implicit end times and rounding noise", () => {
    expect(hasUnsavedClipEdits(clean, clean, 10)).toBe(false);
    expect(hasUnsavedClipEdits({ ...clean, trimIn: 0.004, trimOut: 9.996 }, clean, 10)).toBe(false);
  });

  it("detects trims at either end and crop changes", () => {
    expect(hasUnsavedClipEdits({ ...clean, trimIn: 1 }, clean, 10)).toBe(true);
    expect(hasUnsavedClipEdits({ ...clean, trimOut: 9 }, clean, 10)).toBe(true);
    expect(hasUnsavedClipEdits(cropped, clean, 10)).toBe(true);
  });

  it("compares against the saved clip even when it already has edits", () => {
    const saved = { ...cropped, trimIn: 1 };
    expect(hasUnsavedClipEdits(structuredClone(saved), saved, 10)).toBe(false);
    expect(hasUnsavedClipEdits(cropped, saved, 10)).toBe(true);
    expect(hasUnsavedClipEdits({ ...saved, crop: null }, saved, 10)).toBe(true);
    expect(hasUnsavedClipEdits({ ...saved, crop: { ...saved.crop, x: 2 } }, saved, 10)).toBe(true);
  });
});

describe("menu and shortcut routing", () => {
  it("only starts an available queue outside dialogs", () => {
    expect(allowsMenuAction("start-queue-export", false, true)).toBe(true);
    expect(allowsMenuAction("start-queue-export", false, false)).toBe(false);
    expect(allowsMenuAction("start-queue-export", true, true)).toBe(false);
    expect(allowsMenuAction("open-clip", false, false)).toBe(true);
    expect(allowsMenuAction("close-clip", true, true)).toBe(false);
  });

  it("reserves ? for help outside text editors and dialogs", () => {
    const event = { key: "?", metaKey: false, ctrlKey: false, altKey: false };
    expect(opensShortcuts(event, false, false)).toBe(true);
    expect(opensShortcuts(event, true, false)).toBe(false);
    expect(opensShortcuts(event, false, true)).toBe(false);
    expect(opensShortcuts({ ...event, key: "/" }, false, false)).toBe(false);
    expect(opensShortcuts({ ...event, ctrlKey: true }, false, false)).toBe(false);
  });
});
