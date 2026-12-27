# Quality preview prototype

Tested the local 2026-12-26 15-40-38 10.mp4 recording (1080p60 AVC).
The complete test export was a 12 s trim from 34 to 46 s, video only,
libx264 veryfast. Mean absolute luma change at 160×90 and 10 fps over
two-second windows identified 38–40 s as relatively easy (12.36) and
40–42 s as difficult (30.24). Compared source frames 2340 and 2460
(39 and 41 s) to frames 300 and 420 of each full export. No scaling
or frame-rate conversion in the encodes. Fit used a fixed 3 Mbps video
budget from the full interval, with independent pass logs for each run.

Each cell gives easy / difficult. Scores are single-frame libvmaf against
the original decoded YUV420 frame. Times are wall seconds for encoding
both passes where applicable, excluding extraction, IPC and scoring.

| Mode | Full VMAF | Centered 2 s VMAF | Seconds | 1.75 s lead VMAF | Seconds |
|---|---|---|---|---|---|
| Quality CRF 23 | 88.26 / 81.68 | 88.25 / 81.69 | .69 / .84 | 87.67 / 81.52 | .62 / .81 |
| Fit one pass | 59.87 / 34.43 | 66.46 / 24.18 | .55 / .65 | 63.54 / 29.53 | .59 / .62 |
| Fit two passes | 53.92 / 30.62 | 62.63 / 22.00 | .85 / 1.05 | 59.52 / 29.21 | .87 / .98 |

Direct sample-vs-full VMAF for centered frame 60 was 90.62 / 84.89,
66.51 / 35.40 and 61.65 / 33.67 respectively. For offset frame 105 it
was 90.14 / 84.96, 63.98 / 41.71 and 59.71 / 41.51. Similar quality
scores can hide very different individual compression artifacts.

## Decision before implementation

Use a centered sample for Quality. For bitrate targets put 1.75 seconds
before the playhead when the trim permits. Centering exaggerated damage
on the difficult two-pass frame by 8.62 points. More lead reduced the
gap to 1.41, though the easy frame remained optimistic by 5.60. A 4 s
window spanning both scenes scored 53.37 / 29.14 in two passes but took
1.74 s to encode. Keep the 2 s interaction and label bitrate previews
as estimates since the full clip redistributes bits. Never promise exact
artifact placement or final size. This is one recording and software
encoder, with no speed or accuracy guarantee for other hardware or scenes.

## Implementation check

With a 960×540 crop at (32,16) and a 39.25 s seek, FFmpeg reported
input PTS 26880 (1.75 s) for encoded frame 105. Selecting that PTS and
independently seeking the source to 41 s produced byte-identical cropped
YUV frames (MD5 555cd091661789e28dbdff46864742ad). The comparison
requires an FFmpeg build supporting -stats_enc_pre. When output FPS
drops a frame, use the preceding retained source frame for both images.
