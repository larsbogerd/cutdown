<div align="center">

<img src="./docs/icon.png" alt="Cutdown icon" width="88" height="88">

<h1>Cutdown</h1>

Trim, crop, and compress video clips locally.

**[Download](https://github.com/larsbogerd/cutdown/releases/latest)**

<img src="./docs/screenshot.png" alt="Cutdown with a trimmed clip on the timeline and a 25 MB size limit">

</div>

- Trim to the frame or split a clip at the playhead.
- Preview and mix multi-track audio.
- Set a file size limit in MB or choose a quality level.
- Make reaction GIFs that stay under a size limit.
- Queue multiple exports and keep the original files intact.

## Install

| System | File |
|---|---|
| Windows (x64) | `-setup.exe` or portable `.zip` |
| macOS (Apple Silicon) | `.dmg` |
| Linux (x64) | `.AppImage` or `.deb` |

Cutdown needs FFmpeg to open and export video. When you start Cutdown for the first time, select **Download FFmpeg**. You download it once, so updates to Cutdown stay small.

| System | FFmpeg download |
|---|---|
| Windows | 52 MB |
| macOS | 21 MB |
| Linux | 56 MB |

Cutdown never downloads FFmpeg without asking. You can skip the download in these cases:

- You use the portable `.zip` for Windows, which contains FFmpeg.
- Your computer already has FFmpeg 6.1 or later on its `PATH`.

To update, repair or replace FFmpeg, open **Settings** and go to **FFmpeg**.

<details>
<summary>Windows</summary>

1. Open the `-setup.exe` file.
2. If SmartScreen shows a warning, check that the installer came from the Cutdown release page.
3. If you trust the installer, select **More info**. Select **Run anyway**.
4. Follow the instructions in the installer.

For the portable version, extract the `.zip` file. Open Cutdown from the extracted folder. Keep all files together. For each update, download the new `.zip` file.

If you uninstall Cutdown, select **Delete the application data** to remove the downloaded FFmpeg too.

</details>

<details>
<summary>macOS</summary>

Cutdown requires Apple Silicon (M1 or later).

1. Open the `.dmg` file.
2. Drag **Cutdown** to **Applications**.
3. Open **Cutdown** from **Applications**.

Cutdown lacks Apple notarization. If macOS blocks Cutdown, check that the file came from the Cutdown release page.
Only if you trust the file, run this command in Terminal. Then open Cutdown again.

```sh
xattr -dr com.apple.quarantine /Applications/Cutdown.app
```

</details>

<details>
<summary>Linux</summary>

Cutdown requires glibc 2.39 or later. Open a terminal in the download folder.

For the AppImage, run these commands.

```sh
chmod +x Cutdown_*_amd64.AppImage
./Cutdown_*_amd64.AppImage
```

For Debian or Ubuntu, install the package with this command.

```sh
sudo apt install ./Cutdown_*_amd64.deb
```

The `.deb` package requires manual updates. For each update, download the new package. Install it with the same command.

</details>

## Quick start

1. Drop a video onto the window.
2. Press `I` at the start of the section you want. Press `O` at the end.
3. To change the frame, select **Crop**. Drag the borders, then select **Apply crop**.
4. New clips use **Match source**, which keeps the format and targets the original's size. For a smaller file, pick another **Quality** or enter a limit in MB under **Fit to size**.
5. Select **Export** or **Add to queue**.

<details>
<summary>Keyboard shortcuts</summary>

On macOS, use `Cmd` instead of `Ctrl` and `Option` instead of `Alt`.

| Shortcut | Action |
|---|---|
| `Space` | Play or pause |
| `I` / `O` | Set the start or end |
| `←` / `→` or `,` / `.` | Move one frame backward or forward |
| `Shift` + `←` / `→` | Move one second backward or forward |
| `J` / `K` / `L` | Play backward, pause or play forward |
| `M` | Mute or unmute preview audio |
| `Q` | Hold to compare source in Preview quality |
| `S` | Split at the playhead |
| `+` / `-` | Zoom in or out on the timeline |
| `C` | Crop |
| `Enter` / `Esc` | Apply or cancel the crop |
| `Alt` or `Ctrl` + drag | Scale the crop from its center |
| `Shift` + drag | Keep the shape of the crop, or move it in a straight line |
| `Ctrl` + `Z` / `Ctrl` + `Shift` + `Z` | Undo or redo |
| `Ctrl` + `O` / `Ctrl` + `N` | Open or close a clip |
| `Ctrl` + `E` | Export |
| `Ctrl` + `Shift` + `O` | Queue the current clip or choose files if no clip is open |
| `Ctrl` + `B` | Show or hide the queue |
| `Ctrl` + `L` | Show or hide the FFmpeg log |
| `Ctrl` + `,` | Open Settings |
| `?` | Keyboard shortcuts |

</details>

## License

Cutdown uses the [MIT License](./LICENSE). The FFmpeg and ffprobe programs that Cutdown downloads use [GPLv3](./THIRD_PARTY_LICENSES.md).

<details>
<summary>For developers</summary>

### Build and test

1. Install [Rust](https://rustup.rs), [Bun](https://bun.sh) and the [Tauri dependencies](https://v2.tauri.app/start/prerequisites/).
2. Install [FFmpeg](https://ffmpeg.org/download.html) 6.1 or later.
3. Make sure that `ffmpeg` and `ffprobe` are on your `PATH`.
4. Run `bun install` in the repository root.

| Task | Command |
|---|---|
| Start Cutdown | `bun run tauri dev` |
| Build the desktop app | `bun run tauri build` |
| Test the interface | `bun run test` |
| Test the Rust workspace | `cargo test --workspace` |

### Update FFmpeg

`src-tauri/ffmpeg-manifest.json` pins the FFmpeg that Cutdown downloads. It is part of the app, so users get a new FFmpeg with a new version of Cutdown.

1. Change the builds, hashes and source commits in `scripts/ffmpeg-upstream.json`. Give `build` a new value, for example `9.1-2`.
2. Push the change. Run the **FFmpeg assets** workflow in GitHub Actions.
3. The workflow tests the builds. It publishes them with their source code as the prerelease `ffmpeg-9.1-2`.
4. Download the `ffmpeg-manifest` artifact. Commit it as `src-tauri/ffmpeg-manifest.json`.

An archive with only zeros as its `sha256` is not published yet. Cutdown can't download it, and the build of a release tag stops.

Never change or delete a published `ffmpeg-*` release. Installed copies of Cutdown still download from it.

To test an archive before you publish it, use the commands in `scripts/pack-ffmpeg-assets.mjs`. A development build also reads another manifest if you set `CUTDOWN_FFMPEG_MANIFEST` to its path.

### Build an installer that contains FFmpeg

This example is for macOS. The other platforms are `windows-x86_64` and `linux-x86_64`.

```sh
bun scripts/pack-ffmpeg-assets.mjs download --platform macos-aarch64 --out /tmp/ffmpeg
CUTDOWN_FFMPEG_DIR=/tmp/ffmpeg bun scripts/prepare-sidecars.mjs
bun run tauri build --config src-tauri/tauri.bundle.conf.json
```

### Sign updates for a fork

Keep the existing key for Cutdown releases. Installed copies reject updates if you change the signing key.

For a new fork, complete these steps once.

1. Run `bun run tauri signer generate -w ~/.tauri/cutdown.key`.
2. Save a backup of the private key outside the repository.
3. Set `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` to the public key.
4. Add `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` as GitHub Actions secrets.

### Publish a release

This example uses version `0.2.0`.

1. Set the version in `package.json`, `src-tauri/tauri.conf.json` and both crate manifests (`Cargo.toml`).
2. Update `BROWSER_VERSION` in `src/lib/updater.ts` and the corresponding test.
3. Make sure that `src-tauri/ffmpeg-manifest.json` has no placeholders. See [Update FFmpeg](#update-ffmpeg).
4. Push the tag `v0.2.0`. GitHub Actions builds the installers.
5. Download the build artifacts and signatures into the `artifacts` folder.
6. Write the release notes in `notes.md`.
7. Create the update manifest with this command.

   ```sh
   bun scripts/generate-latest-json.mjs --version 0.2.0 --dir artifacts --notes-file notes.md --out latest.json
   ```

8. Attach the installers, `Cutdown.app.tar.gz` and `latest.json` to the GitHub release for the tag.
9. Publish the release as the latest stable release in a public repository.

</details>
