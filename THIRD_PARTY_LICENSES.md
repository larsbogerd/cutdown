# Third-Party Licenses

Cutdown's own source code (Rust crates, Tauri shell, and React/TypeScript UI) is licensed under the **MIT License** (see [LICENSE](./LICENSE)).

## Bundled FFmpeg & FFprobe Binaries

Prebuilt desktop installers for Cutdown bundle static `ffmpeg` and `ffprobe` executables compiled with GPL components (including `libx264`, `libx265`, and `libsvtav1`). Those bundled binaries are distributed under the **GNU General Public License v3.0 (GPLv3)**:

- **FFmpeg source code:** https://ffmpeg.org/download.html
- **Windows & Linux static GPL builds:** https://github.com/BtbN/FFmpeg-Builds
- **macOS arm64 static builds:** https://ffmpeg.martin-riedl.de/

Users may also configure Cutdown to use any custom `ffmpeg`/`ffprobe` binary in **Settings**.
