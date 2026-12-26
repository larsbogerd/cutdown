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
