import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildManifest, main } from "./generate-latest-json.mjs";

let dir;

function addFile(path, content = "") {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function addSigned(path, signature) {
  addFile(path, "binary");
  addFile(`${path}.sig`, `${signature}\n`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cutdown-latest-json-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("generate-latest-json", () => {
  it("builds the manifest from nested CI artifacts", () => {
    addSigned("cutdown-macos-latest/macos/Cutdown.app.tar.gz", "mac-sig");
    addSigned("cutdown-windows-latest/nsis/Cutdown_0.2.0_x64-setup.exe", "win-sig");
    addSigned("cutdown-ubuntu-latest/appimage/Cutdown_0.2.0_amd64.AppImage", "linux-sig");
    addFile("cutdown-macos-latest/dmg/Cutdown_0.2.0_aarch64.dmg");
    addFile("cutdown-ubuntu-latest/deb/Cutdown_0.2.0_amd64.deb");
    addFile("cutdown-windows-latest/portable/Cutdown_0.2.0_x64_portable.zip");

    const base = "https://github.com/larsbogerd/cutdown/releases/download/v0.2.0";
    expect(
      buildManifest({
        version: "v0.2.0",
        notes: "Faster exports",
        dir,
        pubDate: new Date("2026-12-26T12:00:00Z"),
      })
    ).toEqual({
      version: "0.2.0",
      notes: "Faster exports",
      pub_date: "2026-12-26T12:00:00.000Z",
      platforms: {
        "darwin-aarch64": { signature: "mac-sig", url: `${base}/Cutdown.app.tar.gz` },
        "windows-x86_64": {
          signature: "win-sig",
          url: `${base}/Cutdown_0.2.0_x64-setup.exe`,
        },
        "linux-x86_64": {
          signature: "linux-sig",
          url: `${base}/Cutdown_0.2.0_amd64.AppImage`,
        },
        "linux-x86_64-appimage": {
          signature: "linux-sig",
          url: `${base}/Cutdown_0.2.0_amd64.AppImage`,
        },
      },
    });
  });

  it("uses a custom tag and repo", () => {
    addSigned("Cutdown.app.tar.gz", "sig");
    const manifest = buildManifest({
      version: "0.2.0",
      tag: "nightly/1",
      repo: "someone/fork",
      dir,
    });
    expect(manifest.platforms["darwin-aarch64"].url).toBe(
      "https://github.com/someone/fork/releases/download/nightly%2F1/Cutdown.app.tar.gz"
    );
  });

  it("rejects unsigned, ambiguous, missing and invalid input", () => {
    expect(() => buildManifest({ version: "0.2.0", dir })).toThrow("No updater artifacts");
    expect(() => buildManifest({ version: "next", dir })).toThrow("semantic version");
    addFile("Cutdown.app.tar.gz", "binary");
    expect(() => buildManifest({ version: "0.2.0", dir })).toThrow("Missing signature");
    addFile("Cutdown.app.tar.gz.sig", " \n");
    expect(() => buildManifest({ version: "0.2.0", dir })).toThrow("Empty signature");
    addSigned("old/Cutdown.app.tar.gz", "sig");
    expect(() => buildManifest({ version: "0.2.0", dir })).toThrow("more than one");
  });

  it("writes the file and warns about missing platforms", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    addSigned("Cutdown.app.tar.gz", "sig");
    addFile("notes.md", "## New\n- Updater\n");
    const out = join(dir, "latest.json");
    main(["--version", "0.2.0", "--dir", dir, "--notes-file", join(dir, "notes.md"), "--out", out]);

    const manifest = JSON.parse(readFileSync(out, "utf8"));
    expect(manifest.notes).toBe("## New\n- Updater");
    expect(Object.keys(manifest.platforms)).toEqual(["darwin-aarch64"]);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
