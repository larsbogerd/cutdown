# Phase 0 encoder findings

**Apple M4, arm64, macOS 27.2.1, Homebrew FFmpeg and ffprobe 9.0.2, 26 December 2026.** Local process measurements. The 1,127,194,895-byte MKV exported to **49,230,982 bytes** with H.264 VideoToolbox and **49,184,721 bytes** with HEVC VideoToolbox under the 50,000,000-byte cap. Both passed full decode. The same source at 10 MB for 45 seconds exposed severe rate-control errors. Check the finished file on every attempt.

## Live capabilities

Each cell lists a separate spawn-to-exit measurement in ms from a monotonic clock. Five sequential launches per encoder, including first use, stdout and stderr captured. The input lasts 100 ms but only one frame is encoded. Add `-allow_sw 0` for the three VideoToolbox (VT) rows.

```text
ffmpeg -nostdin -hide_banner -loglevel error -f lavfi -i color=black:s=256x256:d=0.1 -frames:v 1 -an -c:v ENCODER [VT_FLAGS] -f null -
```

| Encoder | First | 2 | 3 | 4 | 5 | Median | Exit codes |
|---|---:|---:|---:|---:|---:|---:|---|
| h264_videotoolbox | 190.63 | 128.41 | 126.43 | 128.32 | 126.57 | 128.32 | 5 × 0 |
| hevc_videotoolbox | 141.79 | 134.14 | 133.56 | 135.79 | 131.36 | 134.14 | 5 × 0 |
| prores_videotoolbox | 141.60 | 133.37 | 136.97 | 131.93 | 133.28 | 133.37 | 5 × 0 |
| libx264 | 27.58 | 23.60 | 23.67 | 23.92 | 23.56 | 23.67 | 5 × 0 |
| libx265 | 39.71 | 37.20 | 35.03 | 45.20 | 68.51 | 39.71 | 5 × 0 |
| libsvtav1 | 69.79 | 50.19 | 46.75 | 42.51 | 44.24 | 46.75 | 5 × 0 |

A 50 ms deadline would reject every VT run. Probe off the UI thread with a bounded timeout (start with 3 s), cache by binary/build, device and driver, and invalidate after a device error. Probe the actual encoder, pixel format and rate mode needed. An 8-bit null test alone cannot establish Main10, quality control or muxer support. No AV1 VT encoder was listed here. Use SVT on this machine.

## Fit to Size

### Reproduction and interpretation

The fixture uses moving geometry plus temporal uniform noise for two seconds in every five. Video has 2,700 frames, a four-second GOP and a 45.000 s video duration. AAC extends the MKV to 45.021 s. The three 48 kHz stereo AAC streams have the indicated titles in order. This source is intentionally difficult. It does not characterize all games, graphics drivers or scene lengths.

```sh
ffmpeg -f lavfi -i "testsrc2=size=1920x1080:rate=60:duration=45,noise=alls=14:allf=t+u:all_seed=11:enable='lt(mod(t,5),2)'" \
  -f lavfi -i sine=f=440:r=48000:d=45 -f lavfi -i sine=f=880:r=48000:d=45 -f lavfi -i sine=f=660:r=48000:d=45 \
  -map 0:v -map 1:a -map 2:a -map 3:a -c:v libx264 -preset ultrafast -crf 9 -g 240 \
  -pix_fmt yuv420p -colorspace bt709 -color_trc bt709 -color_primaries bt709 -c:a aac -ac 2 -b:a 160k \
  -metadata:s:a:0 title=Game -metadata:s:a:1 title=Mic -metadata:s:a:2 title=Discord obs.mkv
```

Baseline runs intentionally spent the entire nominal budget, with zero margin and zero allowance for muxing. For target T bytes and D seconds, B = floor(8T/D − 128000) bit/s. The four combinations were 7,872,000 (10 s / 10 MB), 39,872,000 (10 s / 50 MB), 1,649,777 (45 s / 10 MB) and 8,760,888 (45 s / 50 MB). Each used the first D seconds, Track 1 and software decode. Templates below use placeholders for individual arguments. Spawn an argv array with a job-private working directory.

```text
ffmpeg -nostdin -hide_banner -loglevel warning -ss 0 -i obs.mkv -t D -map 0:v:0 -fps_mode cfr -r 60 VIDEO -b:v B -pix_fmt yuv420p -colorspace bt709 -color_trc bt709 -color_primaries bt709 PASS ENDING
pass 1 ending   -an -f null -
final ending    -map 0:a:0 -c:a aac -ac 2 -b:a 128000 -movflags +faststart -f mp4 OUT.cutdown.part
```

The experiments wrote .mp4 files with automatic muxer selection. Force `-f mp4` for .part. In production include the SDR or HDR graph below. The baseline intentionally records what happened with only the three color flags. The calibrated reruns and CBR tests added the explicit SDR graph.

| Row | VIDEO | PASS or extra options |
|---|---|---|
| AVC VT | `-c:v h264_videotoolbox -allow_sw 0` | single pass |
| HEVC VT | `-c:v hevc_videotoolbox -allow_sw 0 -tag:v hvc1` | single pass |
| VT cap | same codec | `-maxrate:v B -bufsize:v 2B` with 2B computed as an integer |
| VT CBR | same codec | `-constant_bit_rate 1` |
| x264 ×1 | `-c:v libx264 -preset veryfast` | single pass |
| x264 ×2 | same as x264 ×1 | `-pass P -passlogfile job` |
| x265 ×2 | `-c:v libx265 -preset superfast -tag:v hvc1` | `-x265-params pass=P:stats=job.stats` |
| SVT 8, SVT 10 | `-c:v libsvtav1 -preset 8` or `-preset 10` | single pass VBR |

For two passes run P = 1 then 2 with identical input, seek, duration, crop, scale, color, cadence and bitrate. Only map audio in pass 2. Use fresh stats per attempt and remove all side files including cutree/mbtree files. Use simple relative stats names to avoid the x265 colon separator in Windows paths. In Quality mode omit all bitrate, pass and VBV options.

### Raw measurements

Δ is 100 × (file bytes / target bytes − 1). Video Δ compares summed video packet bytes against B × D / 8. Positive file Δ and equality both fail. Seconds are actual wall time including startup, decode, mux and faststart, summed across passes, excluding ffprobe. Single observations with concurrent preview and validation workloads on the same host. Timing differences include contention and are unsuitable for ranking codecs.

| Encoder | s | MB | File bytes | Δ % | Video Δ % | Wall s |
|---|---:|---:|---:|---:|---:|---:|
| AVC VT | 10 | 10 | 10,078,259 | +0.783 | +0.663 | 2.8895 |
| AVC VT | 10 | 50 | 49,839,411 | -0.321 | -0.348 | 2.9398 |
| AVC VT | 45 | 10 | 16,254,197 | +62.542 | +66.825 | 12.0396 |
| AVC VT | 45 | 50 | 50,261,344 | +0.523 | +0.423 | 12.0432 |
| AVC VT cap | 10 | 10 | 7,073,618 | -29.264 | -29.872 | 2.9097 |
| AVC VT cap | 10 | 50 | 35,115,582 | -29.769 | -29.890 | 2.8996 |
| AVC VT cap | 45 | 10 | 14,244,349 | +42.443 | +45.167 | 27.5017 |
| AVC VT cap | 45 | 50 | 35,282,194 | -29.436 | -29.973 | 12.1573 |
| AVC VT CBR | 10 | 10 | 10,054,832 | +0.548 | +0.425 | 4.1030 |
| AVC VT CBR | 45 | 10 | 13,869,964 | +38.700 | +41.132 | 16.9842 |
| HEVC VT | 10 | 10 | 10,141,171 | +1.412 | +1.302 | 3.0250 |
| HEVC VT | 10 | 50 | 50,129,154 | +0.258 | +0.233 | 3.0339 |
| HEVC VT | 45 | 10 | 19,690,087 | +96.901 | +103.848 | 13.0790 |
| HEVC VT | 45 | 50 | 50,481,403 | +0.963 | +0.869 | 12.7949 |
| HEVC VT cap | 10 | 10 | 7,073,707 | -29.263 | -29.872 | 2.9963 |
| HEVC VT cap | 10 | 50 | 35,097,534 | -29.805 | -29.927 | 3.1629 |
| HEVC VT cap | 45 | 10 | 7,274,941 | -27.251 | -29.936 | 17.7904 |
| HEVC VT cap | 45 | 50 | 35,288,054 | -29.424 | -29.961 | 29.6961 |
| HEVC VT CBR | 10 | 10 | 10,097,273 | +0.973 | +0.856 | 5.6502 |
| HEVC VT CBR | 45 | 10 | 10,078,049 | +0.780 | +0.270 | 19.4535 |
| x264 ×1 | 10 | 10 | 10,005,203 | +0.052 | -0.125 | 4.3355 |
| x264 ×1 | 10 | 50 | 50,450,372 | +0.901 | +0.869 | 5.6132 |
| x264 ×1 | 45 | 10 | 10,216,113 | +2.161 | +1.547 | 8.2617 |
| x264 ×1 | 45 | 50 | 50,070,305 | +0.141 | -0.005 | 8.7081 |
| x264 ×2 | 10 | 10 | 9,910,417 | -0.896 | -1.087 | 4.4025 |
| x264 ×2 | 10 | 50 | 47,632,472 | -4.735 | -4.785 | 6.1717 |
| x264 ×2 | 45 | 10 | 10,039,557 | +0.396 | -0.352 | 20.8728 |
| x264 ×2 | 45 | 50 | 50,058,869 | +0.118 | -0.027 | 34.4992 |
| x265 ×2 | 10 | 10 | 9,726,996 | -2.730 | -2.985 | 31.0471 |
| x265 ×2 | 10 | 50 | 48,541,129 | -2.918 | -2.969 | 36.9230 |
| x265 ×2 | 45 | 10 | 9,972,624 | -0.274 | -1.144 | 71.1918 |
| x265 ×2 | 45 | 50 | 49,285,492 | -1.429 | -1.610 | 76.7975 |
| SVT 8 | 10 | 10 | 11,225,001 | +12.250 | +12.313 | 10.7359 |
| SVT 8 | 10 | 50 | 54,908,453 | +9.817 | +9.822 | 8.4515 |
| SVT 8 | 45 | 10 | 10,496,785 | +4.968 | +4.764 | 27.0808 |
| SVT 8 | 45 | 50 | 55,812,266 | +11.625 | +11.683 | 48.2982 |
| SVT 10 | 10 | 10 | 11,435,480 | +14.355 | +14.452 | 4.0112 |
| SVT 10 | 10 | 50 | 54,639,939 | +9.280 | +9.283 | 4.9960 |
| SVT 10 | 45 | 10 | 10,474,863 | +4.749 | +4.527 | 18.5333 |
| SVT 10 | 45 | 50 | 52,713,367 | +5.427 | +5.395 | 21.1561 |

### What controls the file size

* **VT average bitrate is useful at ordinary rates.** Both VT implementations ran close to B at 7.872, 8.761 and 39.872 Mb/s. At 1.650 Mb/s their video payloads exceeded budget by 66.825% and 103.848%. A global 5–20% allowance would still fail.
* **Do not set maxrate equal to B by default.** At 10 s / 10 MB, maxrate alone, maxrate + 0.5B buffer and maxrate + 2B buffer all gave exactly 7,073,618 bytes for AVC. Buffer alone restored 10,078,259. For HEVC the same comparison gave 5,520,508 video bit/s with maxrate and 7,974,480 without. The HEVC isolation runs omitted hvc1, so this comparison uses packet bitrate. This agrees with [FFmpeg's VT data-rate-limit path](https://ffmpeg.org/doxygen/trunk/videotoolboxenc_8c_source.html). At 45 s / 10 MB even capped AVC averaged 2,394,928 bit/s against 1,649,777 requested. CBR still missed that file cap by 38.700%.
* **Budget by stream.** Summing ffprobe packet sizes yielded 160,189 AAC bytes for 10 s and 720,257 for 45 s, versus 160,000 and 720,000 nominal. Subtracting all AAC and video packets from the files left 12,780–20,512 and 52,620–78,551 bytes of MP4 overhead respectively. For 45 s / 10 MB, x264 two-pass undershot its video target yet ran 39,557 bytes over the file cap.
* **Use SVT preset 8 for shipping tests.** SVT-AV1 4.2.0 warned that non-realtime presets ≥10 target automation and can introduce artifacts. Its bitrate mode logged VBR. No SVT two-pass claim is made here. Keep Max quality tied to verified two-pass implementations.

### Planner constants and retry policy

These are starting values for this build and fixture. Interpolation between test points, the 0.020 bpp routing threshold and the retry count are engineering choices. Retest after changing presets, builds, hardware or content mix. Keep the product's separate viability checks.

```text
T = target_mb × 1_000_000                      # checked decimal conversion
D = out_seconds − in_seconds                   # positive, frame-aligned here
A = ceil(D × sum(output_audio_bit_rates) / 8)
H = 8192 + ceil(1600 × D)                      # tested 60 fps MP4, one stereo AAC
R = T − 1 − A − H
base_bps = 8 × R / D
bpp = base_bps / (output_width × output_height × output_fps)
B = floor(base_bps × (1 − margin))
```

Use checked wide integer/rational math and round down once at the end. Reserve up to 128,000 bit/s per output stereo stream or a lower known source rate. For a mix count one output, for mute count zero. Step down to 96,000 then 64,000 only while audio exceeds 25% of gross budget, never increasing a lower source rate. Reject nonpositive R or a bitrate below the viability floor. H covers the observed sample tables and AAC excess here. Scale it for higher frame counts, extra tracks and known metadata, and recalibrate for MKV. Treat H as an estimate.

| Mode | Margin on remaining video | Routing |
|---|---:|---|
| AVC VT | 2% | Use B alone. Below 0.020 bpp prefer x264 ×2 to avoid VT's observed floor |
| HEVC VT | 2.5% | Use B alone. Below 0.020 bpp use live-tested CBR, otherwise x265 ×2 |
| x264 ×1 | 2% | Fast CPU option |
| x264 ×2 | 1% | Max quality or tight AVC budget |
| x265 ×2 | 1% | Max quality or tight HEVC fallback |
| SVT 8 | 13% | 6% below 0.020 bpp on longer clips (45 s or more) |
| SVT 10 | 14% | Benchmark only |

**Strict publication rule.** Encode to a private, collision-safe part file. After successful close and mux finalization read actual length S. Only publish if S < T, duration and stream checks pass, and the destination is still free. Never rely on `-fs`, progress estimates, a fixed margin or truncation. For S ≥ T, measure V as the sum of video packet bytes. F = S − V includes actual audio and mux overhead. If V ≤ 0 or T − 1 ≤ F, stop with actionable guidance.

```text
B_next = min(B − 1, floor(B × 98 × (T − 1 − F) / (100 × V)))
```

Apply this formula to a repeat on the same encoder. For gross hardware misses (e.g. S > 1.10T) or a second miss, switch to same-codec CPU two-pass where supported, recomputing from R with its own margin. Carrying the VT rate error over to x264 would waste quality. For SVT keep the measured-ratio retry. Limit the job to three attempts total, check the floor before each, and fail closed on exhaustion. Remove partial outputs and pass files on failure or cancellation. A strict size guarantee concerns files actually delivered. Some requests cannot be fulfilled at the selected settings.

### Measured reruns

Margin runs used the policy above. Backoff rows applied the formula directly to the respective unguarded 10 s / 10 MB VT output. All reruns included the explicit SDR graph. The 45 s / 10 MB x264 ×2 result also verifies the alternative to the severe H.264 hardware miss.

| Encoder | s | MB | Decision | B bit/s | File bytes | Δ % | Wall s |
|---|---:|---:|---|---:|---:|---:|---:|
| AVC VT | 10 | 10 | Margin | 7,695,592 | 9,878,547 | -1.215 | 7.0618 |
| HEVC VT | 10 | 10 | Margin | 7,656,329 | 9,891,570 | -1.084 | 4.4954 |
| AVC VT | 45 | 50 | Margin | 8,571,699 | 49,230,982 | -1.538 | 29.4965 |
| HEVC VT | 45 | 50 | Margin | 8,527,966 | 49,184,721 | -1.631 | 19.3824 |
| x264 ×2 | 45 | 10 | Margin | 1,619,166 | 9,891,961 | -1.080 | 38.0168 |
| HEVC VT CBR | 45 | 10 | Margin | 1,594,633 | 9,765,958 | -2.340 | 14.6534 |
| SVT 8 | 10 | 10 | Margin | 6,831,801 | 9,796,629 | -2.034 | 4.4536 |
| SVT 8 | 45 | 10 | Margin | 1,537,389 | 9,796,384 | -2.036 | 17.0556 |
| AVC VT | 10 | 10 | Backoff | 7,653,608 | 9,819,657 | -1.803 | 6.2098 |
| HEVC VT | 10 | 10 | Backoff | 7,605,303 | 9,829,486 | -1.705 | 6.4179 |

## Color and HDR

### Verified SDR filter and metadata

On this binary the fixture and baseline VT MP4 had `bt709/unknown/unknown` (matrix/primaries/transfer) despite all three output flags. Use an explicit filter. For **known** limited-range BT.709 whose metadata is incomplete, the following worked on every local encoder. For known different colorimetry convert first. Never relabel PQ or HLG as SDR.

```text
-vf setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,format=yuv420p
-pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709 -movflags +faststart
```

### PQ to SDR

A neutral 640×360, 24 fps, 1 s ramp lets us check the pixel response as well as the tags. The first decoded HEVC frame had 1,000 nit mastering maximum, MaxCLL 1,000 and MaxFALL 400. ffprobe reported Main 10, yuv420p10le, limited range, bt2020nc/bt2020/smpte2084. Generate the input with the following filter and x265 settings.

```sh
ffmpeg -f lavfi -i "nullsrc=s=640x360:r=24:d=1,format=yuv420p10le,geq=lum='64+659*X/639':cb=512:cr=512,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084" \
  -c:v libx265 -preset ultrafast -pix_fmt yuv420p10le -colorspace bt2020nc -color_primaries bt2020 -color_trc smpte2084 -color_range tv \
  -x265-params 'log-level=error:lossless=1:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400' pq.mkv
```

Each candidate ran against this file with the same format, side-data removal, libx264 encode and output flags as the successful command below. Samples are decoded 8-bit Y at y = 150, x = 432, 500, 550, 600, 638. Input 10-bit Y there was 509, 579, 631, 682, 721. Exit codes are local process codes.

| Candidate | Exit | Observation or Y samples |
|---|---:|---|
| `libplacebo` | 8 | Filter missing |
| `zscale=t=linear:npl=100` then float, Hable and zscale | 8 | zscale missing |
| `colorspace=all=bt709` | 234 | Unsupported transfer 16 (PQ) |
| `format=gbrpf32le,tonemap=hable,colorspace=all=bt709` | 234 | Linear-light warning then same transfer error |
| `scale=out_color_matrix=bt709` | 0 | 125, 143, 156, 169, 178. Primaries and transfer still BT.2020/PQ |
| Full scale conversion below without intent | 0 | 178, 235, 236, 236, 236. BT.709 tags, clipped highlights |
| `scale=out_transfer=linear,format=gbrpf32le,tonemap=tonemap=hable:desat=0:peak=10` then full scale without intent | 0 | 122, 151, 151, 151, 151. BT.709 tags, highlights already flattened |
| Same linear/Hable path then `scale=out_color_matrix=bt709,format=yuv444p12le,colorspace=all=bt709:itrc=linear:iprimaries=bt2020:ispace=bt709` | 0 | 103, 136, 137, 137, 137 |
| **Full scale with perceptual intent** | **0** | **138, 167, 190, 214, 234**. Distinct highlight steps and correct tags |

**Use this graph on this build.** FFmpeg 9 exposes perceptual tone mapping directly in scale. Keep the entire argument between quotes as one argv element, without shell quote characters.

```sh
ffmpeg -i pq.mkv -vf 'scale=out_color_matrix=bt709:out_primaries=bt709:out_transfer=bt709:out_range=tv:intent=perceptual,format=yuv420p,sidedata=mode=delete:type=MASTERING_DISPLAY_METADATA,sidedata=mode=delete:type=CONTENT_LIGHT_LEVEL' \
  -c:v libx264 -crf 12 -color_range tv -pix_fmt yuv420p -colorspace bt709 -color_trc bt709 -color_primaries bt709 -movflags +faststart sdr.mp4
```

The PQ result was 19,237 bytes. A second 10-bit HEVC ramp with Y = 64 + 876 × X / 639 and transfer `arib-std-b67` (HLG) yielded 20,221 bytes. Both decoded cleanly with 24 frames, 1.000000 s, avc1, yuv420p, and all three ffprobe color fields equal to bt709. The PQ conversion's first frame had no mastering or content-light side data. A neutral ramp leaves subjective color accuracy and saturated gamut mapping untested. Probe this exact graph using tagged input. On other builds test available libplacebo or zscale + tonemap paths independently. If none pass, offer a compatible binary or HDR-preserving export instead of silently changing tags.

For Preserve HDR, `-c:v hevc_videotoolbox -allow_sw 0 -profile:v main10 -pix_fmt p010le -tag:v hvc1 -colorspace bt2020nc -color_primaries bt2020 -color_trc smpte2084 -q:v 75 -movflags +faststart` on pq.mkv produced 3,776 bytes, 24 frames, hvc1, decoded yuv420p10le, bt2020nc/bt2020/smpte2084 and both HDR metadata blocks on frame one.

## Seeking and sync

Both sources were 1920×1080. The VFR MP4 started from an 18 s, 60 fps testsrc2, GOP 210, with `select='lt(mod(t,2),1)+not(mod(n,2))'` and `-fps_mode vfr`. It alternates 60 and 30 fps. ffprobe counted 810 video packets (541 × 0.016667 s and 269 × 0.033333 s), r_frame_rate 60/1, avg_frame_rate 48600/1079. A 128×128 black corner turned white for 50 ms at odd whole seconds, in sync with 1 kHz beeps at 48 kHz. The MKV was the full three-track fixture.

Trim [8.350, 15.850) with normal accurate seeking enabled. Use one of these prefixes and the same output arguments in both cases. SDR_GRAPH is the explicit setparams graph above.

```text
ffmpeg -ss 8.35 -i INPUT -t 7.5
ffmpeg -ss 5.35 -i INPUT -ss 3 -t 7.5
-map 0:v:0 -map 0:a:0 -fps_mode cfr -r 60 -c:v libx264 -preset ultrafast -crf 18 -vf SDR_GRAPH -pix_fmt yuv420p -colorspace bt709 -color_trc bt709 -color_primaries bt709 -c:a aac -b:a 128k -movflags +faststart OUT.mp4
```

| Input | Seek | Wall s | Format / video / audio s | nb_read_frames | r_frame_rate / avg_frame_rate |
|---|---|---:|---|---:|---|
| MKV | Input | 1.3944 | 7.500000 each | 450 | 60/1, 60/1 |
| MKV | Hybrid | 1.8292 | 7.500000 each | 450 | 60/1, 60/1 |
| VFR MP4 | Input | 0.9289 | 7.500000 each | 450 | 60/1, 60/1 |
| VFR MP4 | Hybrid | 0.6815 | 7.500000 each | 450 | 60/1, 60/1 |

Both stream start times were zero in every case. The first and last MKV output frames matched zero-based source frames **501 and 950** by minimum mean absolute error against ±3 neighbors at 160×90 grayscale. Errors were 0.0135 and 0.2864 luma levels. The four VFR flashes started at 0.650000, 2.650000, 4.650000 and 6.650000 s in both outputs. The first decoded audio sample above 0.1 magnitude followed each by 0.042 ms, the same offset measured in the input. No accumulated drift was observed.

Default to input seek and re-encode. Keep hybrid as a fallback for problematic timelines, with coarse = max(0, in − 3) and fine = in − coarse. Preserve the source nominal rational rate when matching (e.g. 60000/1001). Avoid independent audio and video timestamp resets that remove intentional offsets. Validate duration within one frame and count decoded frames. This single aligned cut does not cover discontinuous timestamps or every VFR pattern.

## Audio selection and peak handling

First 5 s of the MKV, video copied for this test, 48 kHz stereo AAC at 128,000 bit/s per output. Measured each decoded stream using `-af ebur128=peak=true,astats=reset=0 -f f32le -`. Left-channel RMS at each tone is the sine/cosine projection over [1,4) s, normalized by √2 / sample count. Peaks and counts use the full decode. Over counts include both channels with absolute sample value ≥ 1.

| Output | Audio streams | LUFS I | dBTP | 440 Hz dBFS | 880 Hz dBFS | 660 Hz dBFS | Over |
|---|---:|---:|---:|---:|---:|---:|---:|
| Game only | 1 | −21.8 | −20.6 | −24.112 | −137.467 | −131.158 | 0 |
| Default amix | 1 | −24.6 | −21.8 | −30.129 | −30.128 | −142.368 | 0 |
| Requested 0.95 limiter | 1 | −18.1 | −15.3 | −23.664 | −23.658 | −127.170 | 0 |
| 0.95, level off, latency compensated | 1 | −18.5 | −15.9 | −24.105 | −24.107 | −131.568 | 0 |
| Separate, first | 2 | −21.8 | −20.6 | −24.112 | −137.467 | −131.158 | 0 |
| Separate, second | 2 | −21.3 | −20.5 | −142.693 | −24.109 | −136.964 | 0 |
| Mute | 0 | — | — | — | — | — | — |

The default graph lost **6.017 dB** at 440 Hz. The exact requested graph used `amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95`. Its default auto-level raised Game by 0.448 dB. Disabling auto-level and compensating the lookahead delay left a 0.007 dB change.

A deliberate overload with `volume=12` on each input before mixing demonstrated why the quiet test alone is insufficient. With level off and latency compensation, a 0.95 ceiling yielded +0.8 dBTP and 31 decoded samples at or over full scale after AAC. **0.80** yielded −1.4 dBTP, zero such samples, and identical normal-tone metrics to the compensated 0.95 run. Use 0.80 as a starting ceiling for AAC. A sample limiter cannot guarantee a decoded true-peak ceiling on arbitrary inputs. Check encoded audio if strict clipping prevention is required.

```text
Game      -map 0:v:0 -map 0:a:0
Mix       -filter_complex [0:a:0][0:a:1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.80:level=0:latency=1[a] -map 0:v:0 -map [a]
Separate  -map 0:v:0 -map 0:a:0 -map 0:a:1
Mute      -map 0:v:0 -an
AAC       -c:a aac -ac 2 -b:a 128000
```

Use the audio-relative index after `0:a:`. An absolute ffprobe stream index instead uses `0:INDEX`. Apply stereo conversion for Mix, respect resolved source channels elsewhere, and sum bitrates for all retained streams.

## Quality stops and container checks

### Executed locally

Each cell is **Q → actual MP4 bytes**. Re-encoded [1.5,2.5) from the fixture, 60 frames at 640×360 with `-an -vf scale=640:360,SDR_GRAPH`, the SDR output flags and faststart. For each row use `-c:v ENCODER` and replace Q with the chosen number. All 20 outputs had yuv420p, three BT.709 fields, moov before mdat and strictly increasing file size across the four stops. This verifies working controls and their direction. The stop positions are suggested starting values, without claims of perceptual equivalence or mathematically lossless output.

| Encoder | Flags | Low | Balanced | High | Near-Lossless |
|---|---|---:|---:|---:|---:|
| h264_videotoolbox | `-allow_sw 0 -q:v Q` | 35 → 54,297 | 55 → 125,179 | 75 → 375,522 | 95 → 2,465,029 |
| hevc_videotoolbox | `-allow_sw 0 -q:v Q -tag:v hvc1` | 35 → 36,722 | 55 → 77,848 | 75 → 333,041 | 95 → 2,173,201 |
| libx264 | `-preset veryfast -crf Q` | 28 → 33,821 | 23 → 50,685 | 18 → 109,016 | 12 → 389,432 |
| libx265 | `-preset superfast -crf Q -tag:v hvc1` | 32 → 22,374 | 27 → 33,496 | 22 → 71,989 | 16 → 194,772 |
| libsvtav1 | `-preset 8 -crf Q` | 42 → 33,032 | 34 → 61,149 | 26 → 161,504 | 16 → 339,803 |

VT goes up with quality. CPU CRF goes down. Probe VT quality separately on other Macs. [FFmpeg's VT implementation](https://ffmpeg.org/doxygen/trunk/videotoolboxenc_8c_source.html) gates constant quality on hardware support. ProRes bypasses these stops. For the one-tenth-second black MOV probe, `-c:v prores_videotoolbox -allow_sw 0 -profile:v PROFILE` produced `proxy → apco`, `lt → apcs`, `standard → apcn`, `hq → apch`. All decoded as yuv422p10le.

### Other platforms

All 12 direct null probes for H.264, HEVC and AV1 across NVENC, AMF, QSV and VAAPI exited 8 with “Unknown encoder” on this binary. The following **source-checked candidate flags** require a local probe on each target platform. Q values are proposed in Low / Balanced / High / Near-Lossless order and remain uncalibrated. Inspect the shipped binary's `-h encoder=NAME`, then live-encode with the chosen flags and pixel path. Drivers can reject individual modes. Use the same-codec CPU path on failure.

| Encoder names | Quality arguments | Q candidates | Reference |
|---|---|---|---|
| h264_nvenc, hevc_nvenc | `-rc:v vbr -cq:v Q -b:v 0` | 30 / 24 / 19 / 13 | [H.264](https://ffmpeg.org/doxygen/trunk/nvenc__h264_8c_source.html), [HEVC](https://ffmpeg.org/doxygen/trunk/nvenc__hevc_8c_source.html) |
| av1_nvenc | `-rc:v vbr -cq:v Q -b:v 0` | 40 / 32 / 24 / 16 | [AV1](https://ffmpeg.org/doxygen/trunk/nvenc__av1_8c_source.html) |
| h264_amf | `-rc:v cqp -qp_i Q -qp_p Q -qp_b Q` | 30 / 24 / 19 / 13 | [H.264](https://ffmpeg.org/doxygen/trunk/amfenc__h264_8c_source.html) |
| hevc_amf | `-rc:v cqp -qp_i Q -qp_p Q` | 30 / 24 / 19 / 13 | [HEVC](https://ffmpeg.org/doxygen/trunk/amfenc__hevc_8c_source.html) |
| av1_amf | `-rc:v cqp -qp_i Q -qp_p Q -qp_b Q` | 160 / 128 / 96 / 64 | [AV1 Q indices](https://ffmpeg.org/doxygen/trunk/amfenc__av1_8c_source.html) |
| h264_qsv, hevc_qsv, av1_qsv | `-global_quality:v Q` for ICQ where supported, omit qscale and lookahead | 30 / 24 / 19 / 13 | [QSV rate control](https://ffmpeg.org/ffmpeg-codecs.html#QSV-Encoders), [mode selection](https://ffmpeg.org/doxygen/trunk/qsvenc_8c_source.html) |
| h264_vaapi, hevc_vaapi | `-rc_mode:v CQP -qp:v Q` | 30 / 24 / 19 / 13 | [H.264](https://ffmpeg.org/doxygen/trunk/vaapi__encode__h264_8c_source.html), [HEVC](https://ffmpeg.org/doxygen/trunk/vaapi__encode__h265_8c_source.html) |
| av1_vaapi | `-rc_mode:v CQP -global_quality:v Q` | 160 / 128 / 96 / 64 | [VAAPI options](https://ffmpeg.org/ffmpeg-codecs.html#VAAPI-encoders), [AV1 Q indices](https://ffmpeg.org/doxygen/trunk/vaapi__encode__av1_8c_source.html) |

For 8-bit VAAPI software inputs, initialize the selected render node before input with `-vaapi_device DEVICE` and finish the graph with `format=nv12,hwupload`. Keep CPU filters before upload. For QSV, AMF and NVENC, probe a supported software input such as NV12 and the actual device selected. Never carry CRF, CQ or CQP flags into Fit to Size.

### Acceptance checks

Parse top-level MP4 boxes by size and fourcc, including extended sizes. The calibrated 45 s H.264 and HEVC runs gave the following byte offsets and ffprobe results. Full decode ran with `ffmpeg -nostdin -v error -xerror -i OUT -map 0 -f null -`.

| Output | moov | mdat | Video | Decoded frames | Video / file s | Decode exit / stderr bytes |
|---|---:|---:|---|---:|---|---|
| H.264 VT | 32 | 52,631 | avc1, yuv420p, BT.709 ×3 | 2,700 | 45.000000 / 45.013167 | 0 / 0 |
| HEVC VT | 28 | 52,713 | hvc1, yuv420p, BT.709 ×3 | 2,700 | 45.000000 / 45.013167 | 0 / 0 |

The 13.167 ms AAC tail is within one 60 fps frame. Check video and container duration independently. In integration tests run the following probes, sum packet sizes by stream and compare filesystem length to the strict decimal cap.

```text
ffprobe -v error -count_frames -show_entries stream=index,codec_name,codec_tag_string,pix_fmt,color_space,color_transfer,color_primaries,r_frame_rate,avg_frame_rate,start_time,duration,nb_read_frames:format=duration,size -of json OUT
ffprobe -v error -show_entries packet=stream_index,size,pts_time -of csv=p=0 OUT
```

## Source-aware size limits (issues 16 and 17)

**Apple M4, macOS 27.2, Homebrew FFmpeg 9.0.2 with libvmaf, 27 December 2026.** Two decisions follow from these measurements:

* **Quality:** Balanced is the default. Low and Balanced are capped at the source bitrate (option A). High and Near-lossless aren't, and warn instead.
* **Fit to size:** video bitrate stops at 3× the source's bits per pixel for H.264 and HEVC, or 2× for AV1. The multiple shrinks to 1× as the source approaches 0.3 bits per pixel (0.2 for AV1).

### Clips and method

All clips are real recordings. The two AV1 and HEVC sources used in one check were transcoded from G48.

| Clip | Content | Video | Video Mbps | Segment |
|---|---|---|---:|---|
| G48 | Gameplay, high-bitrate original | 1920×1080, 60 fps | 48.50 | 20–28 s |
| G10 | Gameplay, already compressed | 1920×1080, 60 fps | 9.50 | 22–30 s |
| G10b | Same file, faster motion | 1920×1080, 60 fps | 9.50 | 98–106 s |
| S10 | Screen recording with zooms | 2420×1440, 60 fps | 9.73 | 5–13 s |
| S13 | Screen recording | 3896×2160, 60 fps | 12.92 | 9–17 s |
| U07 | Screen recording, very low bitrate | 1920×1080, 60 fps | 0.68 | 225–233 s |
| V30 | Screen recording, variable frame rate | 1504×2050, 240 nominal and 48 average fps | 30.63 | 5–13 s |

Encoder flags match the planner. VMAF uses the default `vmaf_v0.6.1` model on every second frame (every fifth for whole files), with the source as the reference, after the same crop, scale and frame rate. Because the reference is itself compressed, VMAF here measures what the export loses, not absolute quality. "Worst" is the 1st percentile. "× source" divides the output video bitrate by the average video bitrate of the whole source file, which is all the planner knows. A busy segment can therefore exceed 1× even at a matching bitrate.

### Quality stops

Each cell is **× source / VMAF**, without any cap.

| Encoder | Clip | Low | Balanced | High | Near-lossless |
|---|---|---:|---:|---:|---:|
| h264_videotoolbox | G48 | 0.17 / 81.7 | 0.33 / 96.4 | 0.49 / 99.0 | 0.89 / 100.0 |
| h264_videotoolbox | G10 | 0.78 / 81.2 | 1.52 / 95.4 | 2.29 / 98.9 | 4.25 / 99.9 |
| h264_videotoolbox | G10b | 1.30 / 88.8 | 2.33 / 99.8 | 3.43 / 100.0 | 6.29 / 100.0 |
| h264_videotoolbox | S10 | 0.27 / 77.5 | 0.48 / 89.2 | 0.68 / 93.1 | 1.15 / 96.2 |
| h264_videotoolbox | S13 | 0.21 / 78.6 | 0.35 / 88.8 | 0.48 / 92.4 | 0.80 / 95.5 |
| h264_videotoolbox | U07 | 1.03 / 86.3 | 1.61 / 93.2 | 2.06 / 94.6 | 3.23 / 96.5 |
| libx264 | G48 | 0.20 / 84.5 | 0.34 / 96.5 | 0.58 / 99.6 | 1.10 / 100.0 |
| libx264 | G10 | 0.79 / 83.0 | 1.36 / 95.5 | 2.22 / 99.5 | 4.16 / 100.0 |
| libx264 | S10 | 0.15 / 83.2 | 0.27 / 91.1 | 0.56 / 95.0 | 1.23 / 97.1 |
| libx264 | U07 | 0.18 / 92.8 | 0.28 / 94.5 | 0.44 / 96.1 | 0.77 / 97.0 |

**Option B, choosing the default stop from the source bitrate, can't meet the goal.** G10 would need Low, yet Low still reaches 1.30× on G10b and 1.03× on U07. S10 has nearly the same bitrate as G10 and needs no reduction at all. The source bitrate alone doesn't predict the right stop.

**Option A, a cap, holds for every clip.** These are the ways to apply it at about the source bitrate. Cells are **× source / VMAF / worst**.

| Method | G10 | G10b | U07 | S10 |
|---|---:|---:|---:|---:|
| H.264 VT, `-q:v 48 -maxrate` 1.35× | 0.90 / 79.6 / 58.9 | 0.90 / 67.5 / 52.6 | 0.90 / 80.0 / 67.6 | 0.79 / 92.5 / 81.1 |
| H.264 VT, `-b:v` 0.95× | 0.97 / 81.9 / 63.6 | 0.98 / 72.6 / 65.0 | 1.25 / 87.5 / 76.7 | 0.93 / 93.9 / 85.0 |
| **x264, `-crf 23 -maxrate` 0.95×** | 0.94 / 87.5 / 68.4 | 0.99 / 76.4 / 51.7 | 0.22 / 93.3 / 87.4 | 0.26 / 90.8 / 81.3 |
| HEVC VT, `-q:v 48 -maxrate` 1.35× | 0.90 / 88.8 / 71.2 | 0.90 / 83.3 / 63.2 | 0.91 / 80.4 / 61.7 | 0.73 / 93.4 / 75.5 |
| HEVC VT, `-b:v` 0.95× | 0.99 / 81.3 / 64.7 | 1.06 / 73.0 / 59.5 | 1.58 / 91.1 / 89.4 | 0.97 / 95.4 / 85.6 |
| **x265, `-crf 27 -maxrate` 0.95×** | 0.79 / 93.1 / 80.7 | 0.98 / 90.1 / 68.0 | 0.26 / 95.0 / 93.2 | — |

* VideoToolbox accepts `-maxrate` next to `-q:v`, but it isn't a capped quality mode. At 1× it only used 0.67× on G10, and on S10 it raised the bitrate above plain `-q:v 48`.
* A limited CRF on the CPU keeps the average VMAF higher on busy clips and still shrinks easy ones. The planner therefore moves Low and Balanced from VideoToolbox to the CPU when the source bitrate is below twice the stop's typical rate. Above that, VideoToolbox stays in use.
* Encoding 15 s took libx264 3.7 s on G10 and 2.7 s on S10, against 4.0 s and 6.4 s for VideoToolbox. **libx265 is slower:** 20.5 s and 12.9 s, against 4.2 s and 6.8 s.
* SVT-AV1 handles a limited CRF badly. On 16 s of G10 from 90 s it scored 84.0 with a worst frame of 42.2, against 91.6 and 72.5 for `-b:v` at 87% of the cap. AV1 uses the bitrate, which gives up some savings on easy clips.
* NVENC, AMF, QSV and VAAPI use `-b:v` at 95% of the cap and stay on the GPU. This is **not measured**.

```text
other = audio bit/s + container overhead bit/s
cap   = 0.97 × min(source video, source total − other) × max(1, output pixel rate / source pixel rate)
rate  = cap × D / (D + 1)          # leaves room for the one-second buffer
```

The video share never drops below half the source video bitrate, so audio can't starve a tiny video stream. That is the one case where Low or Balanced can still outgrow the source, and the export then warns.

### Whole exports with the default settings

These ran through the planner and runner. Audio and container overhead are included. "Source" is the source bitrate over the exported duration.

| Clip | Codec | Encoder | Source MB | Estimate MB | Output MB | Output / source | VMAF | VMAF loss | Worst |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| G48, 51.6 s | H.264 | h264_videotoolbox | 313.5 | 50.4–153.3 | 83.7 | 0.27 | 95.1 | 4.9 | 88.1 |
| G10, 159.7 s | H.264 | libx264 | 197.7 | 29.5–187.1 | 176.0 | 0.89 | 86.5 | 13.5 | 58.2 |
| S10, 33.6 s | H.264 | libx264 | 40.9 | 3.6–39.7 | 7.1 | 0.17 | 91.0 | 9.0 | 84.2 |
| S13, 49.4 s | H.264 | libx264 | 79.8 | 4.7–77.4 | 8.3 | 0.10 | 92.8 | 7.2 | 90.2 |
| U07, 180–300 s | H.264 | libx264 | 19.1 | 2.7–12.3 | 4.2 | 0.22 | 94.7 | 5.3 | 90.9 |
| V30, 5–13 s | H.264 | libx264 | 30.6 | 2.4–29.7 | 2.5 | 0.08 | — | — | — |
| G10, 0–40 s | HEVC | libx265 | 49.5 | 9.3–46.9 | 31.7 | 0.64 | 90.1 | 9.9 | 78.9 |
| G10, 90–115 s | AV1 | libsvtav1 | 31.0 | 5.8–29.3 | 25.1 | 0.81 | 90.4 | 9.6 | 73.8 |

* No default export is larger than its source, and every output falls inside its estimate. Before this change G10 grew to 274.3 MB at Balanced and 415.2 MB at High.
* **G10 pays for its size with visible loss** in the busiest scenes. Another lossy generation at the same bitrate can't avoid that. An explicit High still gives 414.0 MB at 98.6 VMAF, with a warning that suggests Balanced (at most 187.1 MB) or Fit to size below 197 MB.
* V30 has no VMAF score. Repeated frames in the 240 fps output don't line up reliably with the variable-rate source.
* The estimate is wide at the bottom because screen recordings used 8–34% of the cap, and gameplay up to 94%. The probe can't tell them apart.

### Fit to size ceiling

Each cell is **VMAF / worst** at a multiple of the source's bits per pixel. "Crop" is the centered 608 px wide column at full height. x264 ran two passes, the others one.

| Encoder | Clip | 1× | 1.5× | 2× | 3× |
|---|---|---:|---:|---:|---:|
| h264_videotoolbox | G48 full | 100.0 / 100.0 | 100.0 / 100.0 | 100.0 / 100.0 | 100.0 / 100.0 |
| h264_videotoolbox | G48 crop | 100.0 / 99.1 | 100.0 / 99.9 | 100.0 / 100.0 | 100.0 / 100.0 |
| h264_videotoolbox | G10 full | 83.2 / 63.6 | 91.8 / 77.0 | 96.4 / 85.7 | 99.5 / 95.1 |
| h264_videotoolbox | G10 crop | 85.5 / 73.2 | 93.2 / 82.1 | 97.1 / 89.1 | 99.4 / 93.6 |
| h264_videotoolbox | G10b full | 74.4 / 65.9 | — | 95.4 / 78.3 | 99.6 / 93.0 |
| h264_videotoolbox | G10b crop | 70.6 / 57.0 | — | 91.3 / 69.9 | 98.7 / 84.7 |
| h264_videotoolbox | S10 full | 94.2 / 85.4 | — | 96.6 / 94.1 | 97.3 / 95.2 |
| h264_videotoolbox | S10 crop | 92.4 / 76.3 | — | 95.6 / 89.4 | 96.6 / 93.6 |
| libx264 | G10 full | 88.6 / 81.9 | 96.0 / 89.5 | 98.6 / 93.3 | 99.8 / 96.1 |
| libx264 | G10 crop | 91.2 / 84.1 | 96.9 / 91.5 | 98.9 / 94.7 | 99.8 / 97.1 |
| libx264 | G10b full | 75.4 / 65.7 | 91.5 / 82.8 | 98.9 / 91.6 | 100.0 / 100.0 |
| libx264 | G10b crop | 67.8 / 50.0 | 84.8 / 69.8 | 94.4 / 82.4 | 99.7 / 94.9 |
| hevc_videotoolbox | G10 full | 82.5 / 64.0 | 91.8 / 72.4 | 96.7 / 82.6 | 99.9 / 97.0 |
| hevc_videotoolbox | G10 crop | 85.8 / 68.5 | 94.2 / 82.5 | 97.8 / 89.9 | 99.8 / 96.5 |
| hevc_videotoolbox | G10b full | 73.2 / 59.7 | 87.5 / 66.0 | 95.9 / 81.0 | 99.9 / 96.4 |
| hevc_videotoolbox | G10b crop | 72.7 / 55.0 | 82.6 / 62.0 | 92.1 / 72.2 | 99.3 / 90.2 |
| libsvtav1 | G10 full | 95.9 / 84.0 | 98.5 / 90.7 | 99.5 / 93.0 | 99.9 / 95.8 |
| libsvtav1 | G10 crop | 97.7 / 89.9 | 99.0 / 92.8 | 99.5 / 95.2 | 99.8 / 97.0 |
| libsvtav1 | G10b full | 94.4 / 85.1 | 99.4 / 94.4 | 100.0 / 99.4 | 100.0 / 100.0 |
| libsvtav1 | G10b crop | 89.2 / 74.0 | 96.1 / 86.6 | 99.2 / 92.5 | 100.0 / 100.0 |

* **3× for H.264 and HEVC.** Going from 2× to 3× still adds up to 7.4 points. Going from 3× to 4× with H.264 VT added at most 1.1 (G10b crop) and 0.5 elsewhere. HEVC VT needs the same multiple as H.264 VT.
* **2× for AV1.** Going to 3× adds at most 0.8.
* **1× is enough for G48**, at 0.39 bits per pixel. A flat 3× would plan 146 Mbps for it. The compressed clips level off at 0.23–0.31 bits per pixel, so the ceiling only goes above the source rate up to 0.3 (0.2 for AV1).
* **Frame rate scales linearly.** At 30 fps and half the 3× bitrate, G10 and G10b scored 99.3 and 98.8.
* **Downscaling doesn't.** At 1280×720 a linear share scored 96.6 and 95.8. Raising the size ratio to the power 0.75 gave 98.5 and 98.3, so the planner uses that. Cropping stays linear.
* **AV1 sources get 1.5× more.** H.264 VT at 3× scored 97.5 for a 6.4 Mbps AV1 copy of G48, and 99.9 at 4.5×. An HEVC copy at 8.5 Mbps already reached 99.4 at 3×, so HEVC sources keep the normal multiple.
* **At least 0.02 bits per pixel**, because VideoToolbox misses its target below that. This is 3.7× for U07, which scored 95.9.

```text
matched = source video bit/s × cropped area share × resize ratio^0.75 (or ^1 when upscaling) × frame rate ratio
ceiling = max(0.02 × P, min(M × matched, max(matched, E × P)))   # P = output pixels/s, M = 3 or 2, E = 0.3 or 0.2
video   = min(budget, ceiling)
```

The two cases from issue 17, exported from the same G10 file as a 608×1080 crop with H.264 VT. The ceiling is 9.04 Mbps in each case. The old rate was encoded separately at the bitrate the budget allowed.

| Clip | Limit | Size before | Size now | VMAF before | VMAF now | Difference |
|---|---:|---:|---:|---:|---:|---:|
| 12 s | 50 MB | about 49 MB | 14.0 MB | 99.98 | 98.92 | −1.06 |
| 5.7 s | 10 MB | 9.94 MB | 6.7 MB | 99.88 | 99.16 | −0.72 |
| 6.35 s | 10 MB | 9.99 MB | 7.5 MB | 99.83 | 98.71 | −1.12 |

Sizes before come from the issue. The estimates now read 13.8, 6.6 and 7.3 MB. When the budget is below the ceiling, the plan is identical to before: same encoder, bitrate, viability and retries. A missing source bitrate, or one no larger than the audio alone, disables both the ceiling and the quality cap.

## VP9 and WebM (issue 22)

**Apple M4, macOS 27.2, Homebrew FFmpeg 9.0.2 with libvpx 1.17.0, 27 December 2026.** These clips are public 1080p samples (Big Buck Bunny, Jellyfish, Sintel) and a synthetic 720p60 noise clip, cut to 2–10 s. They are shorter and less varied than the recordings above, so treat the values as starting points.

### Quality stops

Each cell is **video kbps / VMAF** over 3 s. Compare within a clip only: the Jellyfish frames don't line up exactly with the reference, which lowers all of its scores.

| Encoder | CRF | Big Buck Bunny | Jellyfish | Sintel |
|---|---:|---:|---:|---:|
| libx264 veryfast | 23 | 4,210 / 85.1 | 5,297 / 55.3 | 3,287 / 99.7 |
| libx264 veryfast | 18 | 10,444 / 90.9 | 9,993 / 59.0 | 6,059 / 99.8 |
| libvpx-vp9 | 42 | 1,934 / 83.3 | 2,321 / 54.9 | 1,085 / 98.9 |
| libvpx-vp9 | 38 | 2,813 / 86.4 | 3,053 / 57.0 | 1,394 / 99.8 |
| libvpx-vp9 | 33 | 4,617 / 89.4 | 4,247 / 58.9 | 1,895 / 99.9 |
| libvpx-vp9 | 28 | 7,463 / 91.5 | 5,804 / 60.1 | 2,567 / 99.9 |

* **44 / 36 / 29 / 18** for Low / Balanced / High / Near-lossless, interpolated from these rows. Balanced scores at or above x264 at CRF 23.
* **Estimates use 0.6× the H.264 rate.** Whole 6 s Balanced exports of the first two clips came out at 2.56 and 2.61 MB. Sintel, at 1.02 MB, falls below its range.

### Rate control

* **One pass is not usable with a bitrate.** Over 5 s it produced 0.73–1.39× the requested rate. A CRF with a one-pass limit still reached 1.37×. VP9 therefore uses two passes for Fit to size, Target bitrate and a capped Low or Balanced.
* **Two passes** produced 0.92–1.09× at speed 4. Fit to size keeps an **8% margin**, and the retry covers the rest. A two-pass CRF limit stayed at 0.77–0.94× of the cap.
* **Speed 2 for bitrates, 4 for Quality.** At 9.65 Mbps, speed 4 undershot to 7.27 Mbps and scored 37.6 dB PSNR, below its own result at 6.4 Mbps (38.3 dB). Speed 2 gave 9.45 Mbps and 38.7 dB for about 1.3–1.7× the time.
* **The Fit to size ceiling matches AV1**, at 2× the source and 0.2 bits per pixel. At 2× VP9 scored 92.5, 99.6 and 97.9 VMAF, against 92.4, 98.9 and 96.9 for SVT-AV1.

Through the planner and runner, 6 s at 1080p in WebM. The time is for three exports running at once.

| Clip | Limit MB | Output MB | Attempts | Seconds |
|---|---:|---:|---:|---:|
| Big Buck Bunny | 2 / 6 | 1.80 / 5.44 | 1 / 1 | 24 / 34 |
| Jellyfish | 2 / 6 | 1.83 / 5.53 | 1 / 1 | 31 / 36 |
| Sintel | 2 / 6 | 1.79 / 5.45 | 1 / 1 | 20 / 25 |

### Opus and the WebM container

* **`-vbr constrained` is required.** Plain VBR used 0.66–1.55× the requested bitrate depending on the sound. Constrained stayed within 1.5% over 10 s or more, and 4.4% over 1 s.
* **Encoder delay is 312 samples (6.5 ms)**, and WebM counts it in the file duration. Trimming it from the tail keeps the duration within 1 ms at 240 fps.
* **libopus rejects FFmpeg's default 3 and 4 channel layouts.** Those become stereo. 5.0 and 5.1 work.
* **Overhead** at 24 / 60 / 120 / 240 fps with one track: 594 / 822 / 1,183 / 1,892 bytes per second. Three tracks at 60 fps: 1,566. The planner reserves 1,100, plus 7 per frame above 60 fps and 500 per extra track.

VP9 on QSV and VAAPI isn't probed or used, because it could not be measured here. NVENC, AMF and VideoToolbox have no VP9 encoder.

## Match source (issue 65)

Measured on an Apple M4 with FFmpeg 9.0.2. **Match source** promises a file no larger than this part of the clip.

### Compressed sources use the CPU

VideoToolbox can't limit its quality mode, so a clip where Balanced already needs the CPU also uses it here. The CPU gets a CRF and a one-second limit at 97% of the source. This is an 8 s, 1080p60 clip at 9.2 Mbps:

| Encoder | Size / source | VMAF | Seconds |
|---|---:|---:|---:|
| libx264 veryfast, CRF 23 | 0.88 | 58.1 | 1.7 |
| libx264 veryfast, CRF 18 | 0.90 | 59.3 | 1.7 |
| **libx264 medium, CRF 18** | 0.89 | 74.1 | 3.5 |
| libx265 superfast, CRF 27 / 22 / 18 | 0.89 | 62.2–62.5 | 3.7 |

* **x264 uses `medium` up to 1080p60**, and `veryfast` above that to stay quick.
* **AV1 has no limit when the source has room**, because its expected rate is far lower. VP9 always takes two passes.

### High-bitrate sources use hardware

Hardware gets a plain bitrate at 95% of the limit. The limit is also at most **0.4 bits per pixel**, so ProRes sources don't turn into 1.7 Gbps H.264.

VideoToolbox starts far above its bitrate and needs a few seconds to make up for it. These are the lowest and highest overshoots at 5, 10, 20 and 40 Mbps on a noisy 60 fps test pattern, the worst case found:

| Encoder | 0.5 s | 1 s | 2 s | 4 s |
|---|---:|---:|---:|---:|
| H.264, 720p | 47–71% | 18–38% | 7–16% | 3–5% |
| H.264, 1080p | 61–92% | 23–45% | 7–17% | 4–5% |
| HEVC, 720p | 56–118% | 19–59% | 5–27% | 2–10% |
| HEVC, 1080p | 152–178% | 62–87% | 17–40% | 4–14% |

* **Clips under 4 s use the CPU.** They take a moment anyway.
* **A hardware export that still outgrows the source is encoded again** on the CPU, which holds the limit.
* **The quality preview** encodes 1.75 s before the shown frame instead of 1 s when a bitrate drives the export, and is marked as an estimate.
