#!/usr/bin/env bun
/**
 * Prepares portable, self-contained `ffmpeg` and `ffprobe` binaries inside
 * `src-tauri/binaries/`, for an installer that contains FFmpeg. Normal installers leave it out:
 * only a build with `--config src-tauri/tauri.bundle.conf.json` uses this folder.
 * `pack-ffmpeg-assets.mjs download` gets suitable binaries. The workflow for the FFmpeg assets
 * uses this script to check that the binaries are portable.
 *
 * Behavior:
 *  - Reads `ffmpeg(.exe)` and `ffprobe(.exe)` from `CUTDOWN_FFMPEG_DIR` (preferred)
 *    or falls back to PATH when `CUTDOWN_ALLOW_PATH=1` is set explicitly.
 *  - Verifies both execute `-version` cleanly.
 *  - Verifies portability: fails loudly if `otool -L` (macOS) or `ldd` (Linux) shows
 *    non-system dynamic library links (e.g. `/opt/homebrew`, `/usr/local`), preventing
 *    broken releases that only work on the build machine.
 */

import { copyFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
const ext = isWin ? ".exe" : "";
const outDir = resolve(process.cwd(), "src-tauri", "binaries");
mkdirSync(outDir, { recursive: true });

function locateBinary(name) {
  const customDir = process.env.CUTDOWN_FFMPEG_DIR;
  if (customDir) {
    const candidate = join(customDir, `${name}${ext}`);
    if (existsSync(candidate)) return candidate;
    throw new Error(`CUTDOWN_FFMPEG_DIR set, but missing ${candidate}`);
  }
  if (process.env.CUTDOWN_ALLOW_PATH !== "1") {
    throw new Error(
      `CUTDOWN_FFMPEG_DIR is not set. Point CUTDOWN_FFMPEG_DIR to portable static ffmpeg/ffprobe binaries (or set CUTDOWN_ALLOW_PATH=1 for local dev testing).`
    );
  }
  const cmd = isWin ? "where" : "which";
  const out = execFileSync(cmd, [name], { encoding: "utf8" }).trim();
  const first = out.split(/\r?\n/)[0]?.trim();
  if (!first || !existsSync(first)) {
    throw new Error(`Could not locate ${name} on PATH.`);
  }
  return first;
}

function assertPortable(binPath) {
  if (isMac) {
    const res = spawnSync("otool", ["-L", binPath], { encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`otool -L failed on ${binPath}: ${res.stderr}`);
    }
    const bad = res.stdout
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim().split(" ")[0])
      .filter(Boolean)
      .filter(
        (lib) =>
          !lib.startsWith("/System/Library/") &&
          !lib.startsWith("/usr/lib/") &&
          !lib.startsWith("@rpath/") &&
          !lib.startsWith("@executable_path/")
      );
    if (bad.length > 0) {
      throw new Error(
        `Refusing to bundle non-portable macOS binary ${binPath}; linked to non-system libraries:\n  ${bad.join("\n  ")}`
      );
    }
  } else if (isLinux) {
    const res = spawnSync("ldd", [binPath], { encoding: "utf8" });
    const out = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (/not a dynamic executable|statically linked/i.test(out)) {
      return;
    }
    const allowed = new Set([
      "linux-vdso.so.1",
      "ld-linux-x86-64.so.2",
      "ld-linux-aarch64.so.1",
      "libc.so.6",
      "libm.so.6",
      "libmvec.so.1",
      "libdl.so.2",
      "libpthread.so.0",
      "libresolv.so.2",
      "librt.so.1",
      "libgcc_s.so.1",
      "libstdc++.so.6",
      "libz.so.1",
      "libva.so.2",
      "libva-drm.so.2",
      "libdrm.so.2",
      "libvdpau.so.1",
    ]);
    const bad = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.includes("=>"))
      .map((l) => l.split("=>")[0].trim())
      .filter((lib) => lib && !allowed.has(lib));
    if (bad.length > 0) {
      throw new Error(
        `Refusing to bundle non-portable Linux binary ${binPath}; linked to non-standard libraries:\n  ${bad.join("\n  ")}`
      );
    }
  }
}

for (const bin of ["ffmpeg", "ffprobe"]) {
  const src = locateBinary(bin);
  const dst = join(outDir, `${bin}${ext}`);
  copyFileSync(src, dst);
  if (!isWin) {
    chmodSync(dst, 0o755);
  }
  assertPortable(dst);
  const check = spawnSync(dst, ["-version"], { encoding: "utf8" });
  if (check.status !== 0) {
    throw new Error(`Bundled ${dst} failed -version check: ${check.stderr}`);
  }
  const firstLine = (check.stdout || "").split(/\r?\n/)[0] || "";
  console.log(`Prepared portable ${dst} (${firstLine})`);
}
