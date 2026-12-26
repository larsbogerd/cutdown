# Phase 0: Preview architecture findings

Measured 2026-12-26 on an Apple M4 Mac mini (10 cores, 16 GB, macOS 27.2.1) with FFmpeg 9.0.2 from Homebrew.

## 1. Decision

Serve the preview from a **loopback HTTP server in Rust** and play it in a plain `<video>` element. Pick one of three tiers per clip:

| Tier | When | What the user waits for (measured) |
|---|---|---|
| **0 Direct** | Source is MP4/MOV and the WebView decodes it (includes **ProRes and HDR HEVC on macOS**) | Nothing to prepare |
| **1 Remux** | Codec is playable, container is not (OBS MKV) | 107 ms for 60 s; 0.96 s for a 1.1 GB, 14-minute clip |
| **2 Proxy** | WebView cannot decode the codec (for example ProRes in Chromium) | First frame in 0.30–0.65 s, streamed while encoding |

Four findings differ from the original brief:

1. **Do not use `frag_keyframe+empty_moov+default_base_moof`.** With B-frames, every seek landed 2 frames early (0/8 exact in both engines). Use `+faststart` for files and `delay_moov` instead of `empty_moov` for streams.
2. **Do not use one `<audio>` element per track for Solo.** In WKWebView they ran 295–512 ms behind the video. Use the `moov` patch in section 5: one file, native sync, no extra disk.
3. **Exact-frame snapshots are a fallback, not the main path.** Native `<video>` seeks were frame-exact and usually faster than starting FFmpeg.
4. **Do not use Tauri's asset protocol for media.** It truncates range responses, which breaks seeking (section 4).

### What was not tested

- **Windows/WebView2 and Linux/WebKitGTK were not run.** "Chromium" below means headless Chrome 159 on this Mac. It shares WebView2's engine, but not Windows' codecs or GPU drivers.
- The WKWebView results come from a small Swift host configured to allow autoplay, not from a Tauri build.
- VFR clips, Opus/FLAC/PCM tracks from OBS, and proxies with audio were not tested.
- The clips are synthetic. HDR10 mastering metadata was not present.

## 2. Method

| Fixture | Contents | Size |
|---|---|---|
| F1 | 60 s 1080p60 H.264 MKV, 250-frame GOP, B-frames, 3 AAC tracks (`Game` 440 Hz, `Mic` 880 Hz, `Discord` 660 Hz) | 78.9 MB |
| F2 | 20 s 1080p60 10-bit HEVC MKV, PQ / BT.2020 | 76.9 MB |
| F3 | 15 s 1080p30 ProRes 422 MOV, PCM audio | 294.0 MB |
| F4 | F1 as `clip "test" #1 — café [OBS].mkv` | 78.9 MB |
| 4K | 10 s 2160p60 H.264 MKV with a marker at known pixels | 62.3 MB |
| Big | F1 looped 14 times (14 min) | 1,104 MB |

- Every fixture has a **12-bit frame counter burned into the picture** (Big repeats F1's). "Exact" means the counter was read back from the decoded frame and matched.
- Timings are medians, usually of 3–5 runs. Rows marked † are a single run.
- Another agent was encoding at the same time early on. Those samples were discarded and re-measured on a quieter machine. The effect was large: the F2 proxy took 13.4 s under contention and 2.9 s without it.
- Files were in the OS cache. A slow external drive will be limited by its read speed.

## 3. Benchmarks

### 3.1 Strategy A: remux

`ffmpeg -i IN -map 0:v:0 -map 0:a -c copy -movflags +faststart OUT.mp4`

| Operation | Median | Output |
|---|---:|---:|
| FFmpeg process start (floor) | 25 ms | |
| `ffprobe` full JSON, F1 / Big | 48 / 67 ms | |
| F1 → faststart, video + 1 track | 96 ms | 76.5 MB |
| **F1 → faststart, video + all 3 tracks** | **107 ms** | 78.9 MB |
| F1 → fragmented MP4 | 87 ms | 76.4 MB |
| F1 → faststart, audio re-encoded to AAC | 608 ms | 76.5 MB |
| F4 (awkward filename) → faststart | 85 ms | 75.2 MB |
| Extract one track to M4A, copy (any of the 3) | 63 ms | 1.2 MB |
| Extract one track to M4A, re-encode | 590 ms (`aac`), 505 ms (`aac_at`) | 1.2 MB |
| **Big → faststart, all tracks** | **963 ms** | 1,105 MB |
| Big → fragmented (`delay_moov`) | 710 ms | 1,104 MB |

Fragmenting saves very little here, so **use faststart**.

### 3.2 What each engine plays

Eight seeks per file, aimed at the middle of the frame.

| File | WKWebView | Chromium |
|---|---|---|
| F1 or F4 MKV, opened directly | Fails (`MediaError 4`) | Plays, 8/8 exact |
| F1 remuxed, faststart | 8/8 | 8/8 |
| F1 remuxed, `empty_moov` | **0/8, always −2 frames** | **0/8, always −2 frames** |
| F1 remuxed, `delay_moov` | 8/8 | Not tested |
| F1 remuxed, `empty_moov+negative_cts_offsets` | 8/8 | Not tested |
| F2 HEVC HDR, tagged `hvc1` | **8/8** | 8/8 |
| F2 HEVC HDR, tagged `hev1` | Fails | 8/8 |
| F3 ProRes MOV | **8/8** | **Fires `loadeddata` with a 0×0 picture** |
| 4K H.264, faststart | 8/8 | 8/8 |

- Always pass `-tag:v hvc1` when remuxing HEVC.
- Detect support by loading the clip and checking `videoWidth > 0`. Neither `loadeddata` nor the operating system is a reliable signal.

### 3.3 Seeking and scrubbing

| F1 faststart | WKWebView | Chromium |
|---|---:|---:|
| Step forward ×40 | 12 ms, 40/40 exact | 83 ms, 40/40 |
| Step back ×40 | 108 ms, 40/40 exact | 82 ms, 40/40 |
| Seek to `n/fps` | **26/40**, misses are −1 frame | **26/40** |
| Seek to `(n+0.5)/fps` | 40/40 | 40/40 |

Painted frames per second during a 2-second scrub across the clip:

| Clip | WebKit, naive | WebKit, latest-wins | Chromium, naive | Chromium, latest-wins |
|---|---:|---:|---:|---:|
| F1 1080p60, long GOP | 26 | 26 | 13 | **24** |
| 4K, direct | 22 | 22 | 5 | **10** |
| 4K, 720p proxy | 49 | 48 | 60 | 59 |
| F2 HDR, direct | 39 | 32 | 21 | **39** |
| F2 HDR, 720p proxy | 50 | 49 | 60 | 60 |

- **Latest-wins:** keep at most one seek in flight, and when it finishes seek only to the newest position. It roughly doubles Chromium's rate and costs WebKit little.
- A proxy with a 30-frame GOP scrubs at about 50–60 fps. A background scrub proxy for 4K clips is a good later improvement.
- **WebKit sometimes stalls a seek.** In one test, 3 of 420 seeks never displayed the target frame within 4 s. All three were on the 1 GB file or the file with `moov` at the end. Two earlier runs also timed out waiting for `seeked`, one of them on a 79 MB faststart file, so no file type is immune. A later 600 seeks had none. The cause is unknown, and the retry in section 4 is a precaution whose recovery path never ran.

### 3.4 Strategy B: 720p proxy

```
ffmpeg -hwaccel videotoolbox -hwaccel_output_format videotoolbox_vld -i IN -map 0:v:0
  -vf scale_vt=w=1280:h=720:color_matrix=bt709:color_primaries=bt709:color_transfer=bt709
  -c:v h264_videotoolbox -profile:v high -b:v 6M -g 30 ...
```

Video only, no audio.

| Pipeline | F2 HDR (20 s) | F3 ProRes (15 s) |
|---|---:|---:|
| **All-GPU: `scale_vt` → `h264_videotoolbox`** | **2.90 s**, 15.0 MB | **1.36 s**, 11.3 MB |
| CPU scale → `h264_videotoolbox` | 7.53 s † | 1.61 s † |
| CPU scale → `libx264 ultrafast` | 8.32 s †, 27.1 MB | 1.80 s, 8.1 MB |
| CPU float `tonemap=mobius` → `libx264` | 16.6 s †, 34.3 MB | |

The 4K H.264 clip (10 s) took 4.16 s and 6.7 MB on the all-GPU path.

**Streaming while encoding compared with waiting for the file:**

| | F2 HDR | F3 ProRes | F2 starting at 12 s |
|---|---:|---:|---:|
| Wait for the whole proxy | 2,900 ms | 1,360 ms | |
| First painted frame through MSE, WebKit | **378 ms** | 645 ms | 312 ms |
| First painted frame through MSE, Chromium | **302 ms** | 391 ms | 297 ms |
| `<video src>` pointed at the live pipe, WebKit | Fails | Fails | |
| `<video src>` pointed at the live pipe, Chromium | 410 ms, wrong duration | 406 ms, wrong duration | |

- **Streaming needs Media Source Extensions (MSE).** WebKit rejects a plain piped response.
- ProRes in WebKit missed the 500 ms goal. At 30 fps, `-g 30` makes each fragment 1 s long. Use `-g fps/2`; this fix is not yet measured. macOS does not need a ProRes proxy anyway.
- After streaming finished, seeks were 8/8 exact at about 15 ms.
- The CPU fallback took 914 ms to produce its first F2 fragment, and 261 ms for F3.

**Tone-mapping accuracy.** This build has no `zscale` or `libplacebo`. An SDR test card was converted to PQ and back, then compared with the original:

| Method | PSNR |
|---|---:|
| **`scale_vt`** | **30.8 dB** |
| `scale=…out_primaries=bt709:out_transfer=bt709` (default intent) | 24.7 dB |
| Linear + `tonemap=mobius` | 19.7 dB |
| `scale` with `intent=perceptual` | 16.5 dB |
| No conversion | 14.5 dB |

This covers SDR-range content only. It does not judge how bright HDR highlights look, so check the choice on real footage.

### 3.5 Strategy C: snapshots and filmstrip

`ffmpeg -ss T -i IN -map 0:v:0 -frames:v 1 -c:v mjpeg -q:v 3 -f image2pipe pipe:1`

| Full-resolution snapshot | Median | Max | Exact |
|---|---:|---:|---|
| F1 1080p H.264 | 152 ms | 193 ms | 10/10 |
| F1 with `-hwaccel videotoolbox` | 538 ms | 819 ms | 10/10 |
| F1 as PNG | 287 ms | 328 ms | 10/10 |
| F2 HDR, `scale_vt` | 252 ms | 348 ms | 10/10 |
| F2 HDR, CPU | 696 ms | 869 ms | 10/10 |
| F3 ProRes | 115 ms | 259 ms | 10/10 |
| 4K H.264 | 663 ms | 982 ms | 10/10 |

- For one frame, software decode beat hardware decode for H.264.
- `T = (n−0.5)/fps` and `T = n/fps` were both exact. `T = (n+0.5)/fps` was **always one frame late**. FFmpeg and `<video>` need opposite offsets.

| 16-tile filmstrip | F1 (60 s) | F2 (20 s) | F3 (15 s) |
|---|---:|---:|---:|
| 4 workers, exact frames | 1,737 ms | 2,461 ms | 833 ms |
| **4 workers, nearest keyframe** | **674 ms** | **481 ms** | **730 ms** |
| 1 process, 16 inputs, keyframes | 1,280 ms | 518 ms | 690 ms |
| 1 process, keyframe-only scan | 425 ms | | |
| Naive `fps=` filter, full decode | 1,872 ms † | | |

The scan reads the whole file, so its cost grows with clip length. Seeking does not. Some keyframe grabs on F2 returned no image, so retry an empty tile with an exact seek.

## 4. Architecture for `cutdown-core::preview`

### Transport: loopback HTTP, not a custom protocol

| | Custom protocol (`asset://`) | Loopback HTTP |
|---|---|---|
| macOS, long files | Tauri caps each range at 1,024,000 bytes ([#16910](https://github.com/tauri-apps/tauri/issues/16910), open). With the same cap in my own handler, a file with `moov` at the end got **2/8** seeks right and stuck on one frame. | Exact with and without that cap |
| Linux | Seeks jump to the end on WebKitGTK 2.54.5 ([#16915](https://github.com/tauri-apps/tauri/issues/16915), open). Basic playback was only fixed in Tauri 2.13.0 ([#3725](https://github.com/tauri-apps/tauri/issues/3725)). | Normal HTTP path; needs testing |
| MSE and WebAudio | Possible | Works with CORS headers |

A page on a custom scheme loaded `http://127.0.0.1` media in WKWebView, including inside an ad-hoc-signed `.app`, with no App Transport Security exception.

**Server rules**

1. Bind `127.0.0.1:0`. Use a random 128-bit token per launch in the URL: `/{token}/m/{media_id}`. Return 403 otherwise.
2. Expose opaque IDs, never paths. This also removes filename-escaping problems.
3. Reject unexpected `Host` headers, and allow only the app's origin in CORS. (The prototype used `*` and only tested the token.)
4. Support `a-b`, `a-` and `-n`. Return `206` with `Content-Range`, or `416` past the end. WebKit sends `0-1` first, then `0-(size-1)`.
5. **Never shorten a range.** WebKitGTK reportedly works out the file size from `Content-Length`. Stream in 256 KB chunks instead of loading the range into memory.
6. Treat a dropped connection as normal, because players abandon ranges when they seek. Kill the FFmpeg child when a live stream's client disconnects.
7. CSP (not tested): `media-src http://127.0.0.1:* blob:; connect-src http://127.0.0.1:* ipc: http://ipc.localhost`.

### Opening a clip

1. Run `ffprobe`. Show metadata and a snapshot poster (about 150 ms).
2. Choose a tier. Try the original (MP4/MOV) or a remux (everything else).
3. The frontend confirms `videoWidth > 0` and one painted frame. If either fails, request the proxy. Cache that verdict per codec, profile and bit depth.
4. Proxy: stream over MSE, and write the finished file at the same time. Switch to the file when it is complete.
5. If the user seeks past the encoded part, restart the proxy at that point (about 300 ms to a frame).
6. Build the filmstrip last, at low priority.

Plan for long proxies. At the measured rates, a 15-minute 1080p60 HDR clip needs roughly 130 s and 680 MB. Append to MSE in a sliding window and handle `QuotaExceededError`; only 15 MB was tested.

### Frame-accuracy rules

- The **frame index** is the shared unit between the UI, preview and export. Never pass around a floating-point `currentTime`.
- `<video>` target: `(n + 0.5) / fps`. For VFR, use the midpoint between the real timestamps of frames `n` and `n+1`.
- FFmpeg target: `-ss (n − 0.5) / fps`, clamped to 0.
- Confirm the displayed frame with `requestVideoFrameCallback` and its `mediaTime`. The `seeked` event alone is not proof.
- If no matching frame is painted within about 350 ms, seek again to a slightly different time inside the same frame. After three failures, show a snapshot.

## 5. Solo and Mix audio

### Options tested

| Option | WKWebView | Chromium | Verdict |
|---|---|---|---|
| Muted `<video>` + one `<audio>` per track | **295–512 ms behind**; a corrective seek made it 629–795 ms | 41–68 ms behind | Reject |
| `video.audioTracks[i].enabled` | API present | **API absent** | Reject |
| Decode whole tracks into WebAudio | 23 MB of RAM per track-minute | Same | Reject for long clips |
| **Server hides the other tracks in `moov`** | Correct track | Correct track | **Use this** |

Delays were read from `currentTime`, not recorded from the speakers.

### The `moov` patch

Remux once with **all** audio tracks. For `GET /{token}/m/{id}?a=1`, the server changes a few bytes as it streams:

1. In `moov`, find each `trak` whose `mdia/hdlr` type is `soun`.
2. For every audio track **not** selected, overwrite the box type `trak` with `free`.
3. For the selected track, set the `tkhd` flags to `00 00 03` (enabled).

The length never changes, so every sample offset stays valid. There is no second file and no FFmpeg run, and it also works on original MP4/MOV files because the source is only read.

**Step 3 is essential.** FFmpeg marks only the first audio track as enabled. Without this step, tracks 2 and 3 play silently in both engines.

Level of each tone, F1:

| Solo | 440 Hz (Game) | 880 Hz (Mic) | 660 Hz (Discord) |
|---|---:|---:|---:|
| Track 1 | **−35 dB** | −157 | −154 |
| Track 2 | −168 | **−35 dB** | −159 |
| Track 3 | −151 | −148 | **−35 dB** |

Chromium and the 1.1 GB file gave the same result.

| Switching tracks during playback | WKWebView | Chromium |
|---|---:|---:|
| F1, preload a second `<video>`, then swap | 182–200 ms | 98–148 ms |
| 1.1 GB file, same method | 372–417 ms | Not tested |

Use the second-element method: the old track keeps playing until the new one is ready, which should avoid a silent gap (not verified by ear). Start the new element at the current position plus the last measured swap time.

- **Mute:** set `video.muted`.
- **Mix preview:** render one extra AAC track with the export's own `amix` filter, then serve it the same way. Encoding one AAC track took about 0.6 s per minute of audio. Mixing itself was not measured.
- **Tracks MP4 cannot carry:** transcode only those to AAC.
- **Teardown:** `pause()`, `removeAttribute('src')`, `load()`, then remove the element.

## 6. Crop coordinate contract

**Crop is stored as integers in FFmpeg's crop space: source pixels after rotation, before pixel-aspect correction.**

Both engines report *display* size, which is not always crop space:

| Source | `videoWidth × videoHeight` | FFmpeg crop space |
|---|---|---|
| 1920×1080, rotated 90° | 1080×1920 | 1080×1920 |
| 1440×1080, pixel aspect 4:3 | **1920×1080** | **1440×1080** |
| 4K shown through a 720p proxy | **1280×720** | **3840×2160** |

So the backend sends `cropW`, `cropH`, `displayW` and `displayH`. The frontend must **never** derive source size from `videoWidth`.

```ts
// stage = CSS size of the preview area; the video uses object-fit: contain
const k  = Math.min(stageW / displayW, stageH / displayH);
const ox = (stageW - displayW * k) / 2, oy = (stageH - displayH * k) / 2;
const kx = displayW * k / cropW,        ky = displayH * k / cropH;   // differ when pixels aren't square

toSource = (x, y) => [clamp(Math.round((x - ox) / kx), 0, cropW), clamp(Math.round((y - oy) / ky), 0, cropH)];
toCss    = (X, Y) => [ox + X * kx, oy + Y * ky];
```

- Keep the integer source rectangle as the only state. Redraw from it on resize, and never convert CSS → source → CSS repeatedly.
- Snap to even `x`, `y`, `w` and `h` before showing the numbers, so the UI matches the export.
- Export order: `crop=w:h:x:y`, then scale. Leave FFmpeg's autorotation on.

**Checks**

- 2,880 round trips (square pixels, 5 source shapes, fractional stage sizes): worst error 0 px.
- A marker at x 1234–1334, y 1110–1210 in the 4K clip read back at exactly those values when played directly.
- Through the 720p proxy, the same edges were off by **up to 1.26 source px**. The mapping is still correct, but the pixels are blurrier. While paused on a proxy, show a full-resolution snapshot under the crop box.

## 7. Compared with embedded `libmpv`

No libmpv build was made. This section relies on project documentation.

| | WebView pipeline (this design) | Embedded `libmpv` |
|---|---|---|
| Formats | Needs remux or proxy tiers | Plays nearly everything directly |
| HTML crop overlay | Ordinary DOM layering | Needs a transparent WebView over a native video surface, built separately per OS |
| Windows | Untested here; codecs vary by machine | Best-supported target ([plugin docs](https://docs.rs/crate/tauri-plugin-libmpv/latest): "Fully tested") |
| macOS | Tested here | Same plugin: "Not tested". Transparency needs Tauri's private-API flag |
| Linux | Untested here | Same plugin: "Window embedding is not working" |
| Solo audio | `moov` patch, about 0.1–0.4 s | Built-in track switching |
| Packaging | FFmpeg sidecars already planned | Extra native libraries per OS. Homebrew's mpv has 77 dependencies in total |
| Licence | No change | GPL by default; LGPL needs `-Dgpl=false` and an LGPL FFmpeg ([details](https://github.com/mpv-player/mpv/blob/master/Copyright)). Fine for a GPL app |

**Recommendation: do not embed `libmpv`.** Its advantages are format coverage and track switching, and the tiers and `moov` patch already cover both. Its main weakness is layering HTML over video, which is what the crop box depends on. Reconsider only if WebKitGTK proves unreliable in the Phase 1 check.

## 8. Cache lifecycle

A remux is as large as its source, so a 1.1 GB clip uses another 1.1 GB.

1. **Location:** `app_cache_dir()/preview/{session}/`. Never the source folder or the export folder.
2. **Key:** hash of canonical path, size, modified time, tier and pipeline version.
3. **Tier 0 writes nothing.** Solo writes nothing. Snapshots stay in a small in-memory LRU.
4. **Writes:** use `{key}.part`, then rename. Delete the `.part` file on cancel or failure.
5. **Before a remux:** require free space of at least 1.2 × the source size plus 2 GB. Otherwise stream a proxy without saving it.
6. **Budget:** the smaller of 10 GB and 10% of free space, evicting least recently used. Never evict the open clip. One oversized clip may exceed the budget while it is open.
7. **On clip close:** stop its FFmpeg processes, then keep only the most recent 2 clips.
8. **On exit:** stop child processes and delete the session folder.
9. **On launch:** delete session folders whose lock file is not held. This cleans up after crashes.
10. Add **Clear preview cache** to Settings, with its current size.

The limits in rules 5–7 are proposed defaults, not measurements.

## 9. Before Phase 1 is locked

1. Run the section 3.2 and 3.3 checks on **real WebView2** (with and without the HEVC extension) and on **WebKitGTK**.
2. Test a VFR ShadowPlay clip, and OBS clips with Opus, FLAC or PCM tracks.
3. Test a proxy with audio, writing to MSE and to a file from one encode.
4. Test an MSE stream long enough to hit the buffer limit.
5. Choose the HDR tone-map on real footage.

**For the exporter:** in FFmpeg 9.0.2, `-color_primaries`, `-color_trc` and `-colorspace` were ignored when a filtergraph was used, and the files came out untagged. Adding `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv` at the end of the filter chain fixed it.
