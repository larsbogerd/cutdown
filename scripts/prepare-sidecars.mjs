#!/usr/bin/env bun
/**
 * Prepares platform-appropriate `ffmpeg` and `ffprobe` binaries inside
 * `src-tauri/binaries/` for bundled offline release installers.
 *
 * Behavior:
 *  - If `CUTDOWN_FFMPEG_DIR` is set, copies `ffmpeg(.exe)` and `ffprobe(.exe)` from there.
 *  - Otherwise copies from system PATH (useful for local release builds and CI runners
 *    that install static FFmpeg builds) and verifies both binaries execute cleanly.
 */

import { copyFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const isWin = process.platform === "win32";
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
  const cmd = isWin ? "where" : "which";
  const out = execFileSync(cmd, [name], { encoding: "utf8" }).trim();
  const first = out.split(/\r?\n/)[0]?.trim();
  if (!first || !existsSync(first)) {
    throw new Error(`Could not locate ${name} on PATH. Set CUTDOWN_FFMPEG_DIR.`);
  }
  return first;
}

for (const bin of ["ffmpeg", "ffprobe"]) {
  const src = locateBinary(bin);
  const dst = join(outDir, `${bin}${ext}`);
  copyFileSync(src, dst);
  if (!isWin) {
    chmodSync(dst, 0o755);
  }
  const check = spawnSync(dst, ["-version"], { encoding: "utf8" });
  if (check.status !== 0) {
    throw new Error(`Bundled ${dst} failed -version check: ${check.stderr}`);
  }
  const firstLine = (check.stdout || "").split(/\r?\n/)[0] || "";
  console.log(`Prepared ${dst} (${firstLine})`);
}
