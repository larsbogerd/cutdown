import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildInfo,
  buildManifest,
  createTar,
  download,
  pack,
  PLACEHOLDER,
  PLATFORMS,
  readConfiguration,
  verify,
} from "./pack-ffmpeg-assets.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const program = (name, options = "--enable-gpl --enable-version3") =>
  Buffer.from(`${name}\0--prefix=/x ${options}\0more`);
const upstream = {
  build: "9.1-1",
  version: "9.1",
  platforms: Object.fromEntries(
    PLATFORMS.map((platform) => [
      platform,
      { downloads: [{ url: `https://example.com/${platform}.zip`, sha256: "ab" }] },
    ])
  ),
};

let dir;
let server;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cutdown-assets-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  server?.close();
  server = undefined;
});

async function serve(files) {
  server = createServer((request, response) => {
    const body = files[request.url.slice(1)];
    response.writeHead(body ? 200 : 404, { "Content-Length": body?.length ?? 0 });
    response.end(request.method === "HEAD" ? undefined : body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${server.address().port}/`;
}

function stage(platform) {
  const input = join(dir, platform);
  const ext = platform.startsWith("windows-") ? ".exe" : "";
  mkdirSync(input);
  writeFileSync(join(input, `ffmpeg${ext}`), program("ffmpeg"));
  writeFileSync(join(input, `ffprobe${ext}`), program("ffprobe"));
  writeFileSync(join(input, "LICENSE.txt"), "GPLv3");
  writeFileSync(join(input, "BUILD-INFO.txt"), `Build for ${platform}`);
  return input;
}

describe("createTar", () => {
  it("writes files that tar can read, the same way every time", () => {
    const files = [
      { name: "ffmpeg", mode: 0o755, data: Buffer.alloc(700, "a") },
      { name: "LICENSE.txt", mode: 0o644, data: Buffer.from("GPLv3") },
    ];
    const tar = createTar(files);
    expect(createTar(files).equals(tar)).toBe(true);
    const file = join(dir, "test.tar");
    writeFileSync(file, tar);
    const list = spawnSync("tar", ["-tvf", file], { encoding: "utf8" });
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/^-rwxr-xr-x.* 700 .*ffmpeg$/m);
    expect(list.stdout).toMatch(/^-rw-r--r--.* 5 .*LICENSE\.txt$/m);
  });
});

describe("readConfiguration", () => {
  it("only accepts GPL builds without nonfree parts", () => {
    expect(readConfiguration(program("ffmpeg"))).toBe(
      "--prefix=/x --enable-gpl --enable-version3"
    );
    expect(() =>
      readConfiguration(program("ffmpeg", "--enable-gpl --enable-nonfree"))
    ).toThrow("must not be distributed");
    expect(() => readConfiguration(program("ffmpeg", "--enable-shared"))).toThrow(
      "not a GPL build"
    );
  });
});

describe("buildInfo", () => {
  it("names the build, its options and its source code", () => {
    const info = buildInfo({
      platform: "linux-x86_64",
      upstream,
      configuration: "--enable-gpl",
      repo: "me/fork",
    });
    expect(info).toContain("https://example.com/linux-x86_64.zip\n  SHA-256 ab\n");
    expect(info).toContain("--enable-gpl");
    expect(info).toContain(
      "https://github.com/me/fork/releases/tag/ffmpeg-9.1-1"
    );
  });
});

describe("pack and manifest", () => {
  const hasXz = spawnSync("xz", ["--version"]).status === 0;

  it("needs every platform", () => {
    expect(() => buildManifest({ dir, upstream })).toThrow("Pack macos-aarch64 first");
    expect(() => pack({ platform: "beos", dir, out: dir, upstream })).toThrow(
      "Unknown platform"
    );
  });

  it.runIf(hasXz)("records the exact sizes and hashes", () => {
    const out = join(dir, "out");
    for (const platform of PLATFORMS) {
      pack({ platform, dir: stage(platform), out, upstream });
    }
    const manifest = buildManifest({ dir: out, repo: "me/fork", upstream });
    expect(manifest).toMatchObject({
      schema: 1,
      build: "9.1-1",
      version: "9.1",
      minimumSystemVersion: "6.1",
      baseUrl: "https://github.com/me/fork/releases/download/ffmpeg-9.1-1/",
    });
    expect(Object.keys(manifest.platforms)).toEqual(PLATFORMS);
    for (const [platform, entry] of Object.entries(manifest.platforms)) {
      expect(entry.file).toBe(`cutdown-ffmpeg-9.1-1-${platform}.tar.xz`);
      const archive = readFileSync(join(out, entry.file));
      expect(entry).toMatchObject({ size: archive.length, sha256: sha256(archive) });
      expect(entry.files.ffprobe).toEqual({
        size: program("ffprobe").length,
        sha256: sha256(program("ffprobe")),
      });
      const info = ["-xOf", join(out, entry.file), "BUILD-INFO.txt"];
      expect(spawnSync("tar", info, { encoding: "utf8" }).stdout).toBe(`Build for ${platform}`);
    }
  });
});

describe("download", () => {
  it("rejects an upstream file that changed", async () => {
    const url = `${await serve({ "a.zip": Buffer.from("changed") })}a.zip`;
    const pinned = {
      platforms: { "linux-x86_64": { downloads: [{ url, sha256: sha256("original") }] } },
    };
    await expect(
      download({ platform: "linux-x86_64", out: join(dir, "out"), upstream: pinned })
    ).rejects.toThrow(`expected ${sha256("original")}`);
  });
});

describe("verify", () => {
  const manifest = (baseUrl, sha = "ab".repeat(32)) => ({
    build: "9.1-1",
    baseUrl,
    platforms: Object.fromEntries(
      PLATFORMS.map((platform) => [platform, { file: `${platform}.xz`, size: 3, sha256: sha }])
    ),
  });
  const published = {
    ...Object.fromEntries(
      PLATFORMS.map((platform) => [`${platform}.xz`, Buffer.from("abc")])
    ),
    "ffmpeg-9.1-1-sources-macos.tar.xz": Buffer.from("code"),
    "ffmpeg-9.1-1-sources-windows-linux.tar.xz": Buffer.from("code"),
  };

  it("checks that every file is published with the right size", async () => {
    const base = await serve(published);
    expect(await verify({ manifest: manifest(base) })).toEqual({ checked: 3 });
    const wrong = manifest(base);
    wrong.platforms["linux-x86_64"].size = 4;
    await expect(verify({ manifest: wrong })).rejects.toThrow("is 3 bytes");
    wrong.platforms["linux-x86_64"].file = "gone.xz";
    await expect(verify({ manifest: wrong })).rejects.toThrow("returned 404");
    delete wrong.platforms["linux-x86_64"];
    await expect(verify({ manifest: wrong })).rejects.toThrow("no linux-x86_64");
    const unsourced = { ...manifest(base), build: "9.1-2" };
    await expect(verify({ manifest: unsourced })).rejects.toThrow("source code at");
  });

  it("only lets placeholders through when asked", async () => {
    const unpublished = manifest("http://127.0.0.1:1/", PLACEHOLDER);
    await expect(verify({ manifest: unpublished })).rejects.toThrow("placeholders for");
    const result = await verify({ manifest: unpublished, allowPlaceholder: true });
    expect(result.warning).toContain("macos-aarch64");
  });
});
