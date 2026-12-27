#!/usr/bin/env bun
/**
 * Prepares the FFmpeg archives that Cutdown downloads, and the manifest that pins them.
 *
 *   download --platform <id> --out <dir>   Get the pinned upstream build and check its SHA-256.
 *   pack     --platform <id> --dir <dir> --out <dir>
 *                                          Pack one platform as .tar.xz and record its hashes.
 *   manifest --dir <dir>                   Write src-tauri/ffmpeg-manifest.json from the packs.
 *   install  --dir <dir>                   Let Cutdown install the pack for this computer, from a
 *                                          local server and into a temporary folder.
 *   verify   [--allow-placeholder]         Check that the pinned files are really published.
 *
 * `scripts/ffmpeg-upstream.json` names the upstream builds. The workflow
 * `.github/workflows/ffmpeg-assets.yml` runs these steps and publishes the result.
 * An archive with an all-zero SHA-256 in the manifest is a placeholder: nobody has published it
 * yet and Cutdown refuses to download it. A release build must not contain placeholders.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "src-tauri", "ffmpeg-manifest.json");
const UPSTREAM = join(ROOT, "scripts", "ffmpeg-upstream.json");
const REPO = "larsbogerd/cutdown";
/** The oldest FFmpeg on the computer that Cutdown uses by itself. */
const MINIMUM_SYSTEM_VERSION = "6.1";
export const PLATFORMS = ["macos-aarch64", "windows-x86_64", "linux-x86_64"];
export const PLACEHOLDER = "0".repeat(64);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const digest = (data) => ({ size: data.length, sha256: sha256(data) });
const exe = (platform, name) => (platform.startsWith("windows-") ? `${name}.exe` : name);
const archiveName = (build, platform) => `cutdown-ffmpeg-${build}-${platform}.tar.xz`;
const sourcesMacosName = (build) => `ffmpeg-${build}-sources-macos.tar.xz`;
const sourcesWinLinuxNames = (build) => [
  `ffmpeg-${build}-sources-windows-linux.tar.xz`,
  `ffmpeg-${build}-sources-windows-linux-1.tar.xz`,
];
const releasePageUrl = (repo, build) =>
  `https://github.com/${repo}/releases/tag/ffmpeg-${build}`;
const releaseUrl = (repo, build) =>
  `https://github.com/${repo}/releases/download/ffmpeg-${build}/`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options });
  if (result.error) throw new Error(`Could not run ${command}. ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}.`);
}

function findFile(dir, name) {
  const found = readdirSync(dir, { recursive: true, withFileTypes: true }).find(
    (entry) => entry.isFile() && entry.name === name
  );
  return found && join(found.parentPath, found.name);
}

/** Gets the programs, `LICENSE.txt` and `BUILD-INFO.txt` for one platform into `out`. */
export async function download({ platform, out, repo = REPO, upstream = readJson(UPSTREAM) }) {
  const entry = upstream.platforms[platform];
  if (!entry) throw new Error(`No upstream build for "${platform}".`);
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "cutdown-ffmpeg-"));
  try {
    for (const { url, sha256: expected } of entry.downloads) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url} returned ${response.status}.`);
      const data = Buffer.from(await response.arrayBuffer());
      const actual = sha256(data);
      if (actual !== expected) {
        throw new Error(`${url} has SHA-256 ${actual}, expected ${expected}.`);
      }
      const file = join(work, basename(new URL(url).pathname));
      writeFileSync(file, data);
      // bsdtar on macOS and Windows opens zip files too. GNU tar does not.
      if (file.endsWith(".zip") && process.platform === "linux") {
        run("unzip", ["-q", "-o", file, "-d", work]);
      } else {
        const tar =
          process.platform === "win32"
            ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
            : "tar";
        run(tar, ["-xf", file, "-C", work]);
      }
    }
    for (const name of [exe(platform, "ffmpeg"), exe(platform, "ffprobe")]) {
      const file = findFile(work, name);
      if (!file) throw new Error(`The upstream build for ${platform} has no ${name}.`);
      copyFileSync(file, join(out, name));
    }
    // The macOS build comes without a license file. Both are the unchanged GPLv3 text.
    copyFileSync(
      findFile(work, "LICENSE.txt") ?? join(ROOT, "scripts", "GPL-3.0.txt"),
      join(out, "LICENSE.txt")
    );
    const configuration = readConfiguration(readFileSync(join(out, exe(platform, "ffmpeg"))));
    writeFileSync(
      join(out, "BUILD-INFO.txt"),
      buildInfo({ platform, upstream, configuration, repo })
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The configure options that FFmpeg stores in each program. */
export function readConfiguration(program) {
  const at = program.indexOf("--enable-gpl");
  if (at < 0) throw new Error("This is not a GPL build of FFmpeg.");
  const start = program.lastIndexOf(0, at) + 1;
  const configuration = program.toString("utf8", start, program.indexOf(0, at));
  if (configuration.includes("--enable-nonfree")) {
    throw new Error("This FFmpeg is built with --enable-nonfree and must not be distributed.");
  }
  return configuration;
}

/** A tar file that only depends on its contents, so the same input gives the same archive. */
export function createTar(files) {
  const blocks = [];
  for (const { name, mode, data } of files) {
    const header = Buffer.alloc(512);
    const octal = (value, at, length) =>
      header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at, "latin1");
    header.write(name, 0, "latin1");
    octal(mode, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(data.length, 124, 12);
    octal(0, 136, 12);
    header.write("        0", 148, "latin1");
    header.write("ustar\x0000", 257, "latin1");
    octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

export function buildInfo({ platform, upstream, configuration, repo }) {
  const { build, version } = upstream;
  return [
    `FFmpeg ${version} for Cutdown, build ${build} (${platform})`,
    "",
    "These are the unchanged ffmpeg and ffprobe programs from:",
    ...upstream.platforms[platform].downloads.flatMap((d) => [`  ${d.url}`, `  SHA-256 ${d.sha256}`]),
    "",
    "License: GNU General Public License version 3, see LICENSE.txt.",
    "Complete source code:",
    `  ${releasePageUrl(repo, build)}`,
    "",
    "Configuration:",
    `  ${configuration}`,
    "",
  ].join("\n");
}

/** Packs one platform. Writes the archive and `<platform>.json`, which `manifest` collects. */
export function pack({ platform, dir, out, upstream = readJson(UPSTREAM) }) {
  if (!PLATFORMS.includes(platform)) throw new Error(`Unknown platform "${platform}".`);
  const programs = ["ffmpeg", "ffprobe"].map((name) => ({
    name: exe(platform, name),
    mode: 0o755,
    data: readFileSync(join(dir, exe(platform, name))),
  }));
  for (const { data } of programs) readConfiguration(data);
  const texts = ["LICENSE.txt", "BUILD-INFO.txt"].map((name) => ({
    name,
    mode: 0o644,
    data: readFileSync(join(dir, name)),
  }));
  const tar = createTar([...programs, ...texts]);

  mkdirSync(out, { recursive: true });
  const file = archiveName(upstream.build, platform);
  const tarPath = join(out, `${file}.tmp`);
  writeFileSync(tarPath, tar);
  try {
    // Both programs contain the same libraries. The dictionary has to span the first program to
    // find them again in the second. Cutdown needs the same amount of memory to unpack.
    run("xz", ["-z", "-f", "-T1", "--suffix=.done", "--lzma2=preset=9e,dict=192MiB", tarPath]);
    renameSync(`${tarPath}.done`, join(out, file));
  } finally {
    rmSync(tarPath, { force: true });
    rmSync(`${tarPath}.done`, { force: true });
  }
  const entry = {
    file,
    ...digest(readFileSync(join(out, file))),
    files: { ffmpeg: digest(programs[0].data), ffprobe: digest(programs[1].data) },
  };
  writeFileSync(join(out, `${platform}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  return entry;
}

export function buildManifest({ dir, repo = REPO, upstream = readJson(UPSTREAM) }) {
  const { build, version } = upstream;
  const platforms = Object.fromEntries(
    PLATFORMS.map((platform) => {
      const path = join(dir, `${platform}.json`);
      if (!existsSync(path)) throw new Error(`Missing ${path}. Pack ${platform} first.`);
      return [platform, readJson(path)];
    })
  );
  return {
    schema: 1,
    build,
    version,
    minimumSystemVersion: MINIMUM_SYSTEM_VERSION,
    baseUrl: releaseUrl(repo, build),
    platforms,
  };
}

/** Installs the pack for this computer with the code in Cutdown itself. Needs Rust. */
async function install({ dir }) {
  const manifest = buildManifest({ dir });
  const files = Object.values(manifest.platforms).map(({ file }) => file);
  const server = createServer((request, response) => {
    const file = files.find((name) => request.url === `/${name}`);
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, { "Content-Length": statSync(join(dir, file)).size });
    createReadStream(join(dir, file)).pipe(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const work = mkdtempSync(join(tmpdir(), "cutdown-ffmpeg-"));
  try {
    const path = join(work, "manifest.json");
    const baseUrl = `http://127.0.0.1:${server.address().port}/`;
    writeFileSync(path, JSON.stringify({ ...manifest, baseUrl }));
    const test = ["--ignored", "--exact", "--nocapture"];
    const name = "ffmpeg_install::tests::installs_the_packed_archive";
    const cargo = spawn("cargo", ["test", "-p", "cutdown", "--lib", "--", ...test, name], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, CUTDOWN_FFMPEG_MANIFEST: path },
    });
    const [code] = await once(cargo, "exit");
    if (code !== 0) throw new Error("Cutdown could not install the packed FFmpeg.");
  } finally {
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Checks that every archive in the manifest is published with the pinned size, and that the
 * source code is there too.
 */
export async function verify({ manifest = readJson(MANIFEST), allowPlaceholder = false } = {}) {
  const pinned = Object.entries(manifest.platforms);
  for (const platform of PLATFORMS) {
    if (!manifest.platforms[platform]) throw new Error(`The manifest has no ${platform} entry.`);
  }
  const placeholders = pinned.filter(([, entry]) => entry.sha256 === PLACEHOLDER);
  if (placeholders.length > 0) {
    const names = placeholders.map(([platform]) => platform).join(", ");
    const message = `The FFmpeg manifest still has placeholders for ${names}. Run the "FFmpeg assets" workflow and commit its manifest.`;
    if (!allowPlaceholder) throw new Error(message);
    return { checked: 0, warning: message };
  }
  for (const [platform, entry] of pinned) {
    const url = new URL(entry.file, manifest.baseUrl);
    const response = await fetch(url, { method: "HEAD" });
    if (!response.ok) throw new Error(`${platform}: ${url} returned ${response.status}.`);
    const size = Number(response.headers.get("content-length"));
    if (size !== entry.size) {
      throw new Error(`${platform}: ${url} is ${size} bytes, but the manifest says ${entry.size}.`);
    }
  }
  const macSources = new URL(sourcesMacosName(manifest.build), manifest.baseUrl);
  const macResp = await fetch(macSources, { method: "HEAD" });
  if (!macResp.ok) throw new Error(`The macOS source code at ${macSources} returned ${macResp.status}.`);
  const winLinuxCandidates = sourcesWinLinuxNames(manifest.build).map(
    (name) => new URL(name, manifest.baseUrl)
  );
  let winLinuxOk = false;
  for (const url of winLinuxCandidates) {
    const resp = await fetch(url, { method: "HEAD" });
    if (resp.ok) {
      winLinuxOk = true;
      break;
    }
  }
  if (!winLinuxOk) {
    throw new Error(
      `The Windows/Linux source code at ${winLinuxCandidates[0]} (or -1) is not published.`
    );
  }
  return { checked: pinned.length };
}

export async function main(argv) {
  const string = { type: "string" };
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      platform: string,
      dir: string,
      out: string,
      repo: string,
      "allow-placeholder": { type: "boolean" },
    },
  });
  const need = (...names) => {
    for (const name of names) {
      if (!values[name]) throw new Error(`--${name} is required.`);
    }
    return values;
  };
  switch (positionals[0]) {
    case "download": {
      const { platform, out, repo } = need("platform", "out");
      await download({ platform, out, repo });
      console.log(`Downloaded the pinned FFmpeg for ${platform} to ${out}`);
      break;
    }
    case "pack": {
      const { platform, dir, out } = need("platform", "dir", "out");
      const entry = pack({ platform, dir, out });
      console.log(`Packed ${entry.file} (${(entry.size / 1e6).toFixed(1)} MB)`);
      break;
    }
    case "manifest": {
      const { dir, out = MANIFEST, repo } = need("dir");
      writeFileSync(out, `${JSON.stringify(buildManifest({ dir, repo }), null, 2)}\n`);
      console.log(`Wrote ${out}`);
      break;
    }
    case "install": {
      await install(need("dir"));
      break;
    }
    case "verify": {
      const result = await verify({ allowPlaceholder: values["allow-placeholder"] });
      if (result.warning) console.warn(`::warning::${result.warning}`);
      else console.log(`All ${result.checked} pinned FFmpeg archives and the sources are published.`);
      break;
    }
    default:
      throw new Error("Use one of: download, pack, manifest, install, verify.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
