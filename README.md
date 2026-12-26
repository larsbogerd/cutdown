# Cutdown

**Trim, crop and compress video clips on your own computer.** Cutdown is a free desktop app for macOS, Windows and Linux. It is made for OBS and ShadowPlay recordings that you want to share quickly. FFmpeg is included, so there is nothing else to set up.

**[Download the latest version](https://github.com/larsbogerd/cutdown/releases/latest)**

## What you get

- **Files that fit the limit.** Set a maximum size in MB. Cutdown measures the finished file and encodes it again if it is too large. If the clip cannot fit, Cutdown tells you and does not save an oversized file.
- **A warning before you export.** As you trim, Cutdown shows if the result will look sharp or soft. If the limit is tight, it suggests changes that you can apply with one click.
- **Exact cuts and a visual crop.** Trim to the frame. Drag the crop box, or choose a shape such as 16:9, 9:16 or 1:1.
- **Many clips from one recording.** Split a clip at the playhead to send both parts to the queue. The queue exports its items one by one.
- **Control of each OBS audio track.** Use **Solo** to hear one track. Then mix the tracks you want, keep them separate, or remove the audio.
- **Match source for each setting.** Resolution, frame rate, color and audio format follow the original clip until you change them. You can save your settings as a preset.
- **Fast exports.** Cutdown uses your graphics hardware by default when it can. If not, it uses the CPU.
- **Safe originals.** Cutdown does not change your clip or replace an existing file. Each export is a new file.
- **Updates with one click.** Cutdown checks the signature of each update before it installs the update.

Cutdown opens MP4, MOV, MKV, WebM, MXF and other common video files. It exports H.264, HEVC, AV1 and ProRes.

## Download and install

Get the file for your computer from the **[latest release](https://github.com/larsbogerd/cutdown/releases/latest)**.

| System | File |
|---|---|
| Windows (64-bit Intel or AMD) | `Cutdown_<version>_x64-setup.exe` |
| macOS (Apple Silicon) | `Cutdown_<version>_aarch64.dmg` |
| Linux (64-bit Intel or AMD) | `Cutdown_<version>_amd64.AppImage` or `Cutdown_<version>_amd64.deb` |

### Windows

1. Download the `-setup.exe` file.
2. Open the file.
3. If Windows SmartScreen shows a warning, select **More info**. Then select **Run anyway**.
4. Follow the instructions in the installer.

> [!NOTE]
> The SmartScreen warning can appear because the installer does not have a code-signing certificate yet.

### macOS

Cutdown needs a Mac with Apple Silicon (M1 or later). There is no version for Intel Macs.

1. Download the `.dmg` file.
2. Open the file.
3. Drag **Cutdown** to the **Applications** folder.
4. Open **Cutdown** from the **Applications** folder.

> [!NOTE]
> Apple has not notarized Cutdown yet. macOS can block the app, or tell you that the app is damaged. If this occurs, make sure that you downloaded Cutdown from the release page above. Then run this command in Terminal and open Cutdown again:
>
> ```sh
> xattr -dr com.apple.quarantine /Applications/Cutdown.app
> ```
>
> This command removes the macOS download check for Cutdown only.

### Linux

Cutdown needs glibc 2.39 or later, for example Ubuntu 24.04.

**AppImage**

1. Download the `.AppImage` file.
2. Open a terminal in the download folder.
3. Make the file executable:

   ```sh
   chmod +x Cutdown_*_amd64.AppImage
   ```

4. Start Cutdown:

   ```sh
   ./Cutdown_*_amd64.AppImage
   ```

**Debian and Ubuntu package**

1. Download the `.deb` file.
2. Open a terminal in the download folder.
3. Install the package:

   ```sh
   sudo apt install ./Cutdown_*_amd64.deb
   ```

The `.deb` version cannot update itself. To update it, download and install the new `.deb` file.

## Quick start

1. **Open a clip.** Drop a video on the window, or select **Open clip**.
2. **Trim and crop.** Move the playhead and press `I` to set the start. Press `O` to set the end. Select **Crop** to change the frame.
3. **Choose the size or the quality.** Select **Fit to size** and type a maximum size in MB. If you do not have a size limit, select **Quality**.
4. **Export.** Select **Export** to save the clip now. Select **Add to queue** to export it later with other clips.

Cutdown saves the new file in the same folder as the original clip. To use a different folder, select **Change** before you export.

## Keyboard shortcuts

On macOS, use `Cmd` where the table shows `Ctrl`.

| Shortcut | Action |
|---|---|
| `Space` | Play or pause |
| `I` / `O` | Set the start / end of the clip |
| `←` / `→` or `,` / `.` | Go back / forward one frame |
| `Shift` + `←` / `→` | Go back / forward one second |
| `J` / `K` / `L` | Play backward / stop / play forward. Press `J` or `L` again to go faster. |
| `S` | Split the clip at the playhead and add both parts to the queue |
| `+` / `-` | Zoom the timeline in / out |
| `Ctrl` + `O` | Open a clip |
| `Ctrl` + `N` | Close the clip |
| `Ctrl` + `E` | Export |
| `Ctrl` + `Shift` + `O` | Add the open clip to the queue. If no clip is open, choose files to add. |
| `Ctrl` + `B` | Show or hide the queue |
| `Ctrl` + `L` | Show or hide the FFmpeg log |
| `Ctrl` + `,` | Open Settings |

## Privacy and network use

- Your media stays on your computer. Cutdown does not upload it.
- Cutdown has no accounts and no telemetry.
- When Cutdown starts, it asks GitHub Releases if there is a new version. It downloads an update only when you select the update button.

To stop the automatic check:

1. Open **Settings**.
2. Clear **Check for updates when Cutdown starts**.
3. Select **Save**.

Cutdown then makes no internet connections unless you check for updates yourself.

## License

The Cutdown source code has the [MIT License](./LICENSE). The installers also contain static builds of FFmpeg and ffprobe, which have the GNU General Public License v3.0. See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for the details and source links.

## For developers

<details>
<summary>Build, test and release Cutdown</summary>

Cutdown uses Tauri v2, a Rust core and a React interface. See [SPEC.md](./SPEC.md) for the product and engineering specification.

### Run the app

1. Install [Rust](https://rustup.rs), [Bun](https://bun.sh) and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/).
2. Install [FFmpeg](https://ffmpeg.org/download.html). Make sure that `ffmpeg` and `ffprobe` are on your `PATH`.
3. Install the packages and start the app:

   ```sh
   bun install
   bun run tauri dev
   ```

### Run the tests

The Rust tests use the FFmpeg on your `PATH`.

```sh
bun run test
cargo test --workspace
```

### Release a signed update

This repository already has a public key. Do these steps only if you publish your own fork. If you replace the key, installed copies reject the new updates.

1. Create a key pair:

   ```sh
   bun run tauri signer generate -w ~/.tauri/cutdown.key
   ```

2. Make a backup of the private key. Do not add it to the repository. Installed copies accept only updates that have a signature from this key.
3. Put the public key in `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.
4. Add `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` as GitHub Actions secrets.

For each release, do these steps. The example uses version 0.2.0.

1. Set the new version in `package.json`, `src-tauri/tauri.conf.json` and the two crate `Cargo.toml` files. Also set `BROWSER_VERSION` in `src/lib/updater.ts` and the version in its test.
2. Push the tag `v0.2.0`. GitHub Actions builds the installers.
3. Download all the build artifacts into one folder with the name `artifacts`.
4. Write the release notes in `notes.md`.
5. Create the update manifest with [`generate-latest-json.mjs`](./scripts/generate-latest-json.mjs):

   ```sh
   bun scripts/generate-latest-json.mjs --version 0.2.0 --dir artifacts --notes-file notes.md --out latest.json
   ```

6. Publish a GitHub release for the tag. Add the installers, `Cutdown.app.tar.gz` and `latest.json`.

The updater reads `latest.json` from the latest release. The repository must be public. The release must not be a draft or a pre-release.

</details>
