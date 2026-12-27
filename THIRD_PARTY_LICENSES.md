# Third-Party Licenses

Cutdown's own source code (Rust crates, Tauri shell, and React/TypeScript UI) is licensed under the **MIT License** (see [LICENSE](./LICENSE)).

## FFmpeg & FFprobe

Cutdown runs `ffmpeg` and `ffprobe` as separate programs. The installers do not contain them. Cutdown downloads them from the `ffmpeg-*` releases of this repository when the user asks for it. The portable `.zip` for Windows contains the same programs.

These are unchanged builds from other projects:

- **Windows & Linux:** https://github.com/BtbN/FFmpeg-Builds
- **macOS:** https://ffmpeg.martin-riedl.de/

They contain GPL components (including `libx264` and `libx265`) and other libraries (including `libsvtav1`, `libvpx`, and `libopus`). They are distributed under the **GNU General Public License v3.0 (GPLv3)**. A copy of the license comes with the programs as `LICENSE.txt`, and is also in [scripts/GPL-3.0.txt](./scripts/GPL-3.0.txt). `BUILD-INFO.txt` names the exact build and its options.

### Source code

Each `ffmpeg-<build>` release has the `ffmpeg-<build>-sources-*.tar.xz` archives next to the programs. They contain the complete source code of FFmpeg and of the libraries in these builds, with the scripts that build them. All `ffmpeg-*` releases are on the [releases page](https://github.com/larsbogerd/cutdown/releases).

Users can also choose another `ffmpeg` and `ffprobe` in **Settings**, or use the ones that are already on their computer. Those come with their own license.
