# Cutdown — Sharpened Product & Engineering Specification

> **Status:** Locked after 3 rounds of design grilling (Q1–Q18) and `$sharpen` deepening.  
> **Repo:** `cutdown` (Tauri v2 + Rust core + web UI; Windows, macOS, Linux; open-source / GPL-compatible).

---

## Part 1: `$sharpen` Analysis — Making the Task Deeper, Not Bigger

### 1. What a top desktop media-tool engineer would do that wasn't explicitly asked
1. **Live-probe hardware encoders with a real synthetic frame encode, never `ffmpeg -encoders`:** Checking `-encoders` only proves compile-time support, not that the user's GPU driver or silicon supports `h264_nvenc`, `hevc_nvenc`, `av1_nvenc`, `hevc_amf`, `h264_qsv`, `h264_vaapi`, or `h264_videotoolbox`. Probe every candidate once at startup with a ~50 ms synthetic `256×256` null encode and cache the verified capability matrix.
2. **Account for real container overhead, hybrid accurate seeking, and hardware rate-control overshoot:**
   - Naive `-ss` after `-i` decodes an entire 1 GB clip from `00:00` before reaching minute 12; naive `-ss` before `-i` can desync on VFR MKVs if timestamps aren't reset cleanly. Use verified input-seek + re-encode (or hybrid coarse+fine seek) and prove ±1 frame accuracy via `ffprobe`.
   - Real MP4 files have `moov` atom + packetization + audio overhead (~1.5–3%). Hardware encoders (VideoToolbox, NVENC, AMF) are single-pass and frequently overshoot tight bitrate caps by 5–20% on spiky gaming footage. Empirically calibrate safety margins and enforce a post-encode size-check + automatic backoff retry loop so **Fit to Size** strictly never exceeds `target_mb * 1,000,000` bytes.
3. **Solve notorious OBS/ShadowPlay traps proactively:**
   - **VFR → CFR normalization** so ShadowPlay variable-frame-rate trims maintain tight A/V sync.
   - **Color metadata preservation (`bt709`)** so SDR exports don't shift brightness/gamma in Chrome vs QuickTime.
   - **Adaptive HDR10/HLG → SDR tone-mapping** that probes available filters (`libplacebo`, `zscale+tonemap`, or `tonemap` + `colorspace` fallback) instead of hardcoding `zscale` (which is absent in many FFmpeg builds).
   - **Multi-track `amix` loudness preservation:** FFmpeg's `amix` defaults to `normalize=1`, which quietly halves your game audio volume when mixing with a mostly silent mic track! Use `amix=inputs=N:duration=longest:dropout_transition=0:normalize=0` (with a soft `alimiter` safeguard) so mixed game+mic audio stays punchy without clipping.
   - **Even-pixel crop rounding & crop-before-scale ordering** so odd drags never crash `yuv420p` encoders and 4K crops scaled to 1080p retain full detail.
4. **Prototype the non-browser preview pipeline empirically before building the UI:** Tauri's three OS WebViews (WKWebView, WebView2, WebKitGTK) disagree on HEVC/ProRes, none natively play `.mkv`, and `<video>` alone struggles to audition Track 2/3/4 solo in multi-track OBS clips. Prototype preview options on real MKV/HEVC/ProRes/multi-track fixtures first and pick the winner based on measured time-to-first-frame, scrub responsiveness, audio-track switching, and packaging simplicity.
5. **Process & filesystem bulletproofing:** Argument-array spawning only (zero shell quoting bugs on spaces, quotes, `#`, `%`, Unicode); structured `-progress pipe:1` streaming instead of brittle stderr regexes; process-tree termination on cancel/exit; atomic `.part` file writes with collision-safe reservation so cancelling or crashing never leaves corrupt files or overwrites anything.

### 2. The rawest material to start from
Start from **FFmpeg-generated torture-test media fixtures** and their **raw `ffprobe` JSON** + **live encoder telemetry**, not mocked metadata:
1. **`obs_1gb_multitrack.mkv`** (plus fast CI equivalent): High-motion 1080p60 H.264 MKV with 3 labeled audio tracks (`Game` @ 440 Hz, `Mic` @ 880 Hz, `Discord` @ 660 Hz — distinct sine frequencies so automated tests can prove exactly which track(s) were kept or mixed!).
2. **`shadowplay_vfr.mp4`**: Variable frame rate clip with visual flash-frame + audio beep markers to verify A/V sync and CFR normalization.
3. **`obs_hdr10_hevc.mkv`**: 10-bit HEVC HDR10 (`bt2020nc` / `smpte2084`) clip to verify HDR detection, SDR tone-mapping, and Preserve HDR mode.
4. **`prores_edit.mov`**: Apple ProRes 422 clip + odd-dimension / rotated clip + nasty filename fixture (`clip "test" #1 — café [OBS].mkv`).

### 3. Specific methods and tools
- **Workspace architecture:** Pure Rust core crate (`crates/cutdown-core`) decoupled from Tauri (`src-tauri`) and the React/TypeScript/Tailwind web workbench (`src/`).
  - `cutdown-core` modules: `ffmpeg` (binary discovery: bundled sidecar -> Settings override -> system PATH), `probe` (`ffprobe` JSON parser & HDR/VFR/track metadata), `capabilities` (live 1-frame hardware encoder + filter prober), `planner` (Match-Source resolver, Fit-to-Size bitrate & Green/Amber/Red bpp viability engine, even-pixel crop-before-scale geometry, FFmpeg argv compiler), `runner` (`-progress pipe:1` parser, process cancellation, atomic `.part` rename, overshoot retry loop), `preview` (selected preview server/remux/proxy engine), `presets` (built-in + custom JSON store with per-field `MatchSource`), `queue` (sequential batch runner with per-job snapshots).
- **Phase 0 empirical prototype harness:** Automated Rust benchmark (`crates/cutdown-core/examples/phase0_bench.rs` / integration probe) measuring:
  1. Preview pipeline options (instant local HTTP range-served remux to fMP4 with on-demand audio-track remux vs fast preview proxy vs frame-scrubbing hybrid) on MKV, HEVC 10-bit HDR, ProRes, and 3-track OBS audio.
  2. Fit-to-Size accuracy & speed across `h264_videotoolbox`, `hevc_videotoolbox`, `libx264` (1-pass & 2-pass), `libx265`, and `libsvtav1` on high-motion synthetic clips at 10 MB & 50 MB caps to calibrate safety margins and retry backoff.
  3. HDR→SDR tone-mapping filter chain probe across the installed FFmpeg build.
- **Verification tools:** `ffprobe`, `ffmpeg -v error -i <out> -f null -` full decode verification, `ffmpeg` audio bandpass RMS checks (`astats`/`ebur128`), `cargo test` (unit + real FFmpeg integration tests), `cargo clippy`, `tsc --noEmit`, `vitest`, and GitHub Actions CI across `macos-latest`, `windows-latest`, and `ubuntu-latest`.

### 4. Objective external proof that the result is right
An independent verification suite passes with zero manual judgement:
1. **"Done when" proof:** A real **≥1 GB** OBS-style MKV clip trimmed and exported with **Fit to Size = 50 MB** yields a file strictly `< 50,000,000` bytes (`fs::metadata().len()`), decodes cleanly (`ffmpeg -v error -f null -` exit 0, 0 stderr lines), has duration within `±1 frame` of `out - in`, and passes MP4 compatibility checks (`faststart` moov-before-mdat, `yuv420p`, `bt709`).
2. **Crop proof:** Dragged/specified odd crop dimensions + scaling produce exact even output dimensions (`ffprobe` `width`/`height`) with crop applied before scale.
3. **Audio proof:** Distinct-frequency multi-track test clip proves via spectral/bandpass RMS measurement that: default Track 1 keeps only 440 Hz; selecting Track 1 + Track 2 (Mix) contains both 440 Hz & 880 Hz without halving Track 1 level; "Keep separate tracks" emits 2 distinct audio streams; Mute emits 0 audio streams.
4. **Codec & container proof:** HEVC MP4 contains `codec_tag_string == "hvc1"`; ProRes outputs `.mov` with valid ProRes profile; VFR input exports as CFR (`r_frame_rate == avg_frame_rate`); HDR input exports with SDR `bt709` tags when tone-mapped and preserves PQ/BT.2020 when "Preserve HDR" is enabled.
5. **Non-overwrite & path-safety proof:** Original file SHA-256 unchanged; existing `_cutdown.mp4` SHA-256 unchanged while re-export writes `_cutdown_2.mp4`; cancelled export leaves zero `.part` or partial `.mp4` files; filenames with spaces, quotes, `#`, `%`, and Unicode succeed cleanly.
6. **Cross-platform CI proof:** Clean builds and green `cutdown-core` real-FFmpeg tests on macOS, Windows, and Linux.

---

## Part 2: Rewritten Sharpened Specification (Canonical Contract)

### Product Identity & Core Decisions (Locked Q1–Q18)
- **App Name:** Cutdown
- **Target Platforms (Q1):** Windows, macOS, and Linux from day one (Windows & macOS first-class; CI builds & tests on all three).
- **Distribution & FFmpeg (Q2):** Open-source / GPL-compatible. Bundle `ffmpeg` and `ffprobe` sidecars in release installers for 100% offline zero-setup use, with a Settings override for a custom FFmpeg/FFprobe path and automatic fallback to system PATH during local dev.
- **Tech Stack (Q3):** Tauri v2 (Rust backend + `cutdown-core` library + React/TypeScript/Tailwind frontend). **Prototype preview architecture in Phase 0** against real MKV/HEVC/ProRes/multi-track clips and lock the empirically best option before building the full timeline UI.
- **UX Model (Q4, Q12):** Dark studio Media-Encoder-inspired **single-clip workbench first** (Preview canvas with live crop box on left/center; zoomable trim timeline + typed timestamps underneath; Export Settings inspector with live estimated size & viability banner on right; collapsible **Batch Queue** panel on the left, over the video in small windows). **Yellow marks what ends up in the file** (kept trim range, crop frame, Export and its progress); everything else is neutral, and dropdowns are preferred over button rows. Standard NLE shortcuts: `Space` (play/pause), `I`/`O` (in/out), `←`/`→` or `,`/`.` (frame step), `Shift+←/→` (1s jump), `J`/`K`/`L` (shuttle), `Cmd/Ctrl+E` (export).
- **Encoding Model (Q5, Q8):** Strictly re-encode in v1 (guaranteed frame-accurate cuts, consistent crop/Fit-to-Size). **Hardware Acceleration ON by default** everywhere when verified by startup live-probe (Apple VideoToolbox on macOS, NVENC/AMF/QSV on Windows, VAAPI/NVENC on Linux), with automatic silent CPU fallback on unsupported codecs (e.g. AV1 on M4 → `libsvtav1`) or driver edge cases. Expose a single plain-English **"Best quality, slower export"** toggle (2-pass CPU) inside Fit-to-Size for maximum sharpness at tiny sizes.
- **Media Encoder "Match Source" (Q18):** Every inheritable parameter has **"Match Source"** as the first and default choice in its dropdown:
  - **Resolution** (matches *cropped* dimensions when cropped, else source dimensions)
  - **Frame Rate (FPS)** (matches nominal source FPS)
  - **Audio Sample Rate & Channels**
  - **Color / HDR** (auto-switches to SDR tone-mapping with a clear note when 8-bit H.264 cannot preserve HDR)
  - Top-level **"Match Source"** reset button; **Presets and Batch Queue items store `Match Source` per field** so presets adapt dynamically to any source resolution/fps/crop.
- **Presets & Rate Control (Q16, Q17):**
  - **Codec-focused Presets** (built-in + user-saved JSON): *Match Source — H.264*, *Match Source — Compact HEVC*, *Web 1080p H.264*, *Compact AV1*, *Web — Compact WebM*, *ProRes 422*, plus user-created custom presets.
  - **3 Rate-Control Modes:**
    1. **Quality:** Non-technical stops/slider (*Low / Balanced / High / Near-Lossless*). *Balanced* is the default. *Low* and *Balanced* stay within the source's size unless the resolution or frame rate is raised. *High* and *Near-Lossless* may exceed it, with a warning.
    2. **Fit to Size:** Custom MB input + menu of common sizes (`10 / 25 / 50 / 100 / 500 MB`). Enforces strict **decimal MB** (`target_mb * 1,000,000` bytes). Reserves 128 kbps AAC stereo (or source bitrate if lower), automatically stepping down to 96k/64k only if audio exceeds 25% of total budget. Includes calibrated safety margin + automatic post-encode size-check backoff retry so output is guaranteed `< target_bytes`. The limit is a maximum, not a goal: bitrate stops at a measured multiple of the source's bits per pixel.
    3. **Target Bitrate:** Explicit `Mbps` control, with a warning when the bitrate may look soft.
  - **Live Green / Amber / Red Viability Feedback in Fit-to-Size** (recalculates live as trim handles move):
    - **Green:** Comfortable bits-per-pixel for codec/resolution/fps.
    - **Amber:** Warns clip will look soft/blocky, reports max recommended trimmed duration for sharp quality, and offers **one-click non-blocking fix buttons** (*Use 1280×720*, *Use 30 fps*, *Switch to HEVC/AV1*).
    - **Red:** Below minimum watchable video bitrate floor (e.g. untrimmed 15-min clip at 10 MB) — blocks export with actionable guidance (*Trim under ~X:XX, raise limit, or lower resolution/FPS*).
- **Containers & Compatibility (Q10, Q11):**
  - Default **MP4** (`-movflags +faststart`, `-tag:v hvc1` for HEVC, 8-bit `yuv420p` + explicit `bt709` for H.264). Optional **MKV**.
  - **WebM** holds **VP9** or **AV1** with **Opus** audio (48 kHz, 96 kbps stereo, 64 kbps mono). VP9 goes in WebM or MKV, never MP4 or MOV. Picking an incompatible codec or file type switches the other one. VP9 always uses the CPU, with two passes whenever a bitrate or size limit applies.
  - **ProRes** automatically switches container to **MOV** and replaces Rate Control with ProRes profiles (*Proxy / LT / 422 / 422 HQ*).
  - Auto **VFR → CFR** normalization; auto **HDR → SDR** tone-mapping (with *Preserve HDR* option for HEVC/AV1/VP9/ProRes); even-pixel crop snapping (`width & !1`, `height & !1`); **crop before scale**.
- **Crop & Multi-Track Audio (Q6, Q14):**
  - Visual draggable crop box over preview, aspect-ratio presets (*Free, Original, 16:9, 9:16, 1:1, 4:3, 4:5*), numeric `X/Y/W/H`, Reset.
  - Audio track list showing track index, OBS/stream title metadata, codec, channels; **Track 1 selected by default**; selecting multiple tracks defaults to **Mix into 1 stereo track** (using `amix` with `normalize=0` + limiter), with explicit **"Keep separate tracks"** toggle, **No Audio (Mute)** option, and **Solo/Audition preview** button per track.
- **Output Safety & Errors (Q13, Rules):**
  - Default folder = source clip folder (with picker + "remember last folder" setting). Default name = `<stem>_cutdown.<ext>` (editable).
  - Never overwrite original or any existing file: auto-increment (`_cutdown_2`, `_cutdown_3`, ...). Write to `<target>.cutdown.part` and atomically rename on completion; delete `.part` on cancel/failure.
  - Plain-English error explanations + expandable raw FFmpeg command & stderr log with one-click Copy.
  - 100% local, zero telemetry, safe handling of spaces, quotes, `#`, `%`, and Unicode in paths.
- **Batch Queue (Q15):**
  - Collapsible drawer; sequential execution (1 job at a time); each item stores its own snapshot of trim/crop/audio/settings (with `Match Source` preserved); dropping multiple files onto the queue applies current preset to all; clicking an item loads it into the workbench for tweaking; **Duplicate** copies any item directly below itself as a pending job with a free output name and opens the copy in the workbench; failed jobs report readable error + log without halting remaining queue items.

---

## Part 3: Phased Delivery Plan

- **Phase 0 — Empirical Prototype & Calibration:** Generate torture-test fixtures; run encoder/filter/Fit-to-Size calibration benchmarks on real hardware; prototype preview strategies (instant fMP4 remux server vs proxy vs frame-extract hybrid) and commit the empirically verified design recommendation to `docs/PHASE0_FINDINGS.md`.
- **Phase 1 — Core Main Flow (Hits "Done When"):** Scaffold Tauri v2 + `cutdown-core` + dark Media-Encoder workbench; implement Open/Inspect, Preview + frame-accurate Trim (handles, shortcuts, typed timestamps), Rate Control (Quality / Fit-to-Size with Green-Amber-Red + one-click fixes / Bitrate), Match Source (Resolution/FPS/Color), Codec/Container/Hardware-first Export with estimated size, progress/ETA, cancel, open folder, safe naming, FFmpeg log drawer. Verify with full `ffprobe` integration suite including 1 GB OBS clip → `< 50 MB`.
- **Phase 2 — Crop, Multi-Track Audio & Custom Presets:** Visual drag crop overlay + aspect presets + numeric controls; multi-track audio picker + Mix/Keep-separate/Mute + live per-track Solo auditioning; custom JSON preset save/edit/delete with `Match Source` support; HDR tone-map / Preserve HDR controls.
- **Phase 3 — Batch Queue & Cross-Platform Packaging:** Collapsible Media-Encoder batch queue drawer (sequential runner, bulk drop, per-item editing, failure isolation); GitHub Actions CI for macOS, Windows, and Linux builds + real-FFmpeg test execution + sidecar bundling scripts.
