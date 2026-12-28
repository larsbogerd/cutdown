#!/usr/bin/env node
/**
 * Builds the `latest.json` manifest that Tauri's updater reads from a GitHub release.
 *
 *   node scripts/generate-latest-json.mjs --version 0.2.0 --dir artifacts --out latest.json
 *
 * Options:
 *   --version     App version, with or without a leading "v" (required)
 *   --dir         Folder with the built updater artifacts, searched recursively (required)
 *   --tag         Release tag (default: "v" + version)
 *   --repo        GitHub owner/name (default: larsbogerd/cutdown)
 *   --notes       Release notes text
 *   --notes-file  File to read the release notes from
 *   --out         Output file (default: latest.json)
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_REPO = "larsbogerd/cutdown";

const PLATFORMS = [
  { keys: ["darwin-aarch64"], suffix: ".app.tar.gz", label: "darwin-aarch64" },
  { keys: ["windows-x86_64"], suffix: "-setup.exe", label: "windows-x86_64" },
  // Publish both the explicit AppImage target and the generic linux-x86_64 key
  // so existing v0.3.x AppImage auto-updaters keep working and .deb installs
  // still detect available releases (and route to manual download in the app).
  {
    keys: ["linux-x86_64", "linux-x86_64-appimage"],
    suffix: ".AppImage",
    label: "linux-x86_64",
  },
];

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name.endsWith(".app") ? [] : listFiles(path);
    return entry.isFile() ? [path] : [];
  });
}

function readSignature(artifact) {
  let signature;
  try {
    signature = readFileSync(`${artifact}.sig`, "utf8").trim();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    throw new Error(`Missing signature ${artifact}.sig. Was this build signed?`);
  }
  if (!signature) throw new Error(`Empty signature ${artifact}.sig.`);
  return signature;
}

/** Returns the manifest object. Platforms without an artifact are left out. */
export function buildManifest({
  version,
  dir,
  tag,
  repo = DEFAULT_REPO,
  notes = "",
  pubDate = new Date(),
}) {
  const semver = version?.replace(/^v/, "") ?? "";
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(semver)) {
    throw new Error(`--version must be a semantic version such as 0.2.0, got "${version ?? ""}".`);
  }
  if (!dir) throw new Error("--dir is required.");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error(`--repo must look like owner/name, got "${repo}".`);
  }

  const files = listFiles(dir);
  const releaseTag = encodeURIComponent(tag || `v${semver}`);
  const platforms = {};
  for (const { keys, suffix, label } of PLATFORMS) {
    const matches = files.filter((file) => file.endsWith(suffix));
    if (matches.length === 0) continue;
    if (matches.length > 1) {
      throw new Error(`Found more than one ${label} artifact:\n  ${matches.join("\n  ")}`);
    }
    const name = encodeURIComponent(basename(matches[0]));
    const entry = {
      signature: readSignature(matches[0]),
      url: `https://github.com/${repo}/releases/download/${releaseTag}/${name}`,
    };
    for (const key of keys) {
      platforms[key] = { ...entry };
    }
  }
  if (Object.keys(platforms).length === 0) {
    throw new Error(`No updater artifacts found in ${dir}.`);
  }
  return { version: semver, notes, pub_date: pubDate.toISOString(), platforms };
}

export function main(argv) {
  const string = { type: "string" };
  const { values } = parseArgs({
    args: argv,
    options: {
      version: string,
      tag: string,
      repo: string,
      notes: string,
      "notes-file": string,
      dir: string,
      out: { type: "string", default: "latest.json" },
    },
  });
  const { "notes-file": notesFile, out, ...options } = values;
  if (notesFile !== undefined) {
    if (options.notes !== undefined) throw new Error("Use either --notes or --notes-file.");
    options.notes = readFileSync(notesFile, "utf8").trim();
  }
  const manifest = buildManifest(options);
  for (const { keys, label } of PLATFORMS) {
    if (!manifest.platforms[keys[0]]) {
      console.warn(`Warning: no ${label} artifact found. Those users will not get this update.`);
    }
  }
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${out} for ${Object.keys(manifest.platforms).join(", ")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
