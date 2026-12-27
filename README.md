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
- Queue multiple exports and keep the original files intact.

FFmpeg is included.

## Install

| System | File |
|---|---|
| Windows (x64) | `-setup.exe` or portable `.zip` |
| macOS (Apple Silicon) | `.dmg` |
| Linux (x64) | `.AppImage` or `.deb` |

<details>
<summary>Windows</summary>

1. Open the `-setup.exe` file.
2. If SmartScreen shows a warning, check that the installer came from the Cutdown release page.
3. If you trust the installer, select **More info**. Select **Run anyway**.
4. Follow the instructions in the installer.

For the portable version, extract the `.zip` file. Open Cutdown from the extracted folder.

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
4. New clips use **Match source**, which keeps the format and stays within the original's size. For a smaller file, pick another **Quality** or enter a limit in MB under **Fit to size**.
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
| `S` | Split at the playhead |
| `+` / `-` | Zoom in or out on the timeline |
| `Enter` / `Esc` | Apply or cancel the crop |
| `Alt` or `Ctrl` + drag | Scale the crop from its center |
| `Shift` + drag | Keep the shape of the crop, or move it in a straight line |
| `Ctrl` + `O` / `Ctrl` + `N` | Open or close a clip |
| `Ctrl` + `E` | Export |
| `Ctrl` + `Shift` + `O` | Queue the current clip or choose files if no clip is open |
| `Ctrl` + `B` | Show or hide the queue |
| `Ctrl` + `L` | Show or hide the FFmpeg log |
| `Ctrl` + `,` | Open Settings |

</details>

## License

Cutdown uses the [MIT License](./LICENSE). The bundled FFmpeg and ffprobe binaries use [GPLv3](./THIRD_PARTY_LICENSES.md).

<details>
<summary>For developers</summary>

### Build and test

1. Install [Rust](https://rustup.rs), [Bun](https://bun.sh) and the [Tauri dependencies](https://v2.tauri.app/start/prerequisites/).
2. Install [FFmpeg](https://ffmpeg.org/download.html).
3. Make sure that `ffmpeg` and `ffprobe` are on your `PATH`.
4. Run `bun install` in the repository root.

| Task | Command |
|---|---|
| Start Cutdown | `bun run tauri dev` |
| Build the desktop app | `bun run tauri build` |
| Test the interface | `bun run test` |
| Test the Rust workspace | `cargo test --workspace` |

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
3. Push the tag `v0.2.0`. GitHub Actions builds the installers.
4. Download the build artifacts and signatures into the `artifacts` folder.
5. Write the release notes in `notes.md`.
6. Create the update manifest with this command.

   ```sh
   bun scripts/generate-latest-json.mjs --version 0.2.0 --dir artifacts --notes-file notes.md --out latest.json
   ```

7. Attach the installers, `Cutdown.app.tar.gz` and `latest.json` to the GitHub release for the tag.
8. Publish the release as the latest stable release in a public repository.

</details>
