# Design audit for issue #11

Audit date: 26 December 2026. No app code has been changed. This report needs approval before implementation starts.

## Summary

Cutdown's workflow is already better than Adobe Media Encoder's for its one job: trim a clip, crop it, and hit a size limit. The weak points are how it looks, what it hides, and one default that works against the app's purpose.

1. **The default preset makes files bigger.** A 198 MB source becomes about 415 MB at High. The app then suggests Balanced, which still gives 274 MB.
2. **Blue means too many things.** It marks the trim range, crop frame, playhead, selected chips, checkboxes, links, toggles, progress and Export. On blue footage, the crop frame and trim range are hard to pick out.
3. **Important information is out of view.** At the default window size, the audio tracks are below the fold. Only track 1 is exported, and the output summary doesn't say so.
4. **Split clips look identical in the queue.** Both rows show the same source filename and no output name or time range.

The proposed direction is neutral grey surfaces, no borders on controls, and one yellow accent that marks only what ends up in the file.

## How this was tested

- **Apps:** Adobe Media Encoder 2027, and Cutdown 0.1.1 built from `main` at `9b285a2`. The Cutdown build used Homebrew FFmpeg, not bundled binaries.
- **Clip:** a 2:40 gameplay recording, 1920×1080 at 60 fps, H.264, 9.9 Mbps, 197.7 MB, three stereo AAC tracks.
- **Task in both apps:** trim to about 12 seconds, crop to 9:16, limit to 10 MB, export.
- **Cutdown window sizes:** default (1360×860), the smallest it would go (about 1060×690), and filling a 2560×1440 display.
- **Original file:** never opened by either app. Both used a copy, and the original's checksum is unchanged.

| Result | Media Encoder | Cutdown |
| --- | --- | --- |
| Output frame | 1920×1080 with black side bars | 608×1080 |
| File size with a 10 MB limit | 10,042,721 bytes | 9,965,470 bytes |
| Size estimate with the limit on | Still showed 15 MB | 9.8 MB |
| Choosing between the three audio tracks | Not offered in the Audio tab | Pick, mix or solo each track |

Media Encoder's file is over 10 MB in decimal units but under 10 MiB. The crop boxes were not identical, so this table does not compare picture quality.

**Not tested:** HDR, variable frame rate, drag and drop, failed or cancelled exports, how solo sounds, Windows and Linux. Media Encoder's J/K/L keys gave unclear results, so they are left out.

## A. Visual identity and design system

### What reads as generic today

- **Blue-tinted near-black everywhere.** Panels are `#202023` and the background is `#18181A`, a contrast of only 1.09:1. Borders do all the separating, so almost every control has one. Media Encoder's panels measure as a neutral `#1D1D1D`.
- **Three different selected states.** Codec and rate mode use a grey raised tab. Container, quality, size and aspect use a solid blue chip. Crop and loop use a blue outline.
- **Monospace as decoration.** Timecodes, sizes, filenames, the container and "Source dimensions" are all monospace, next to the system font.
- **Nine text sizes between 9.5 and 14 px.** They are too close together to create hierarchy.
- **Low-contrast small text.** `#6C6C76` on a panel is 3.13:1, used at 10 to 11 px. White on the blue Export button is 3.33:1. Both miss the 4.5:1 guideline.
- **Tokens that nothing uses.** `src/index.css` defines colors, but the components contain about 870 hardcoded hex values and no token references.

### Direction: the marker

Film editors marked cuts on the print with a grease pencil. Cutdown does the same job, so it gets one marker color with one rule:

> Yellow marks what ends up in the file.

That covers the kept trim range, the In and Out handles, the crop frame, and Export. Nothing else is yellow. Selected controls, checkboxes, toggles and focus are neutral. Everything around the marker stays quiet.

Yellow also stands out on the sky, snow and shadow that blue disappeared into. Over yellow footage it would have the same problem, so the crop frame needs a 1 px dark line on both sides.

### Color tokens

Surfaces are pure neutral grey, so the interface doesn't tint how the footage looks.

| Token | Value | Use |
| --- | --- | --- |
| `--stage` | `#141414` | Behind the video, timeline track, gaps between panels |
| `--panel` | `#262626` | Inspector, queue, transport |
| `--control` | `#383838` | Buttons, inputs, unselected segments |
| `--selected` | `#565656` | Selected segment, active toggle |
| `--text` | `#F0F0F0` | Primary text, 13.3:1 on a panel |
| `--text-2` | `#BDBDBD` | Labels, 8.1:1 on a panel |
| `--text-3` | `#9A9A9A` | Hints, 5.4:1 on a panel. Not for use on controls |
| `--marker` | `#F6C945` | Kept range, crop frame, Export |
| `--marker-ink` | `#1C1600` | Text on the marker, 11.5:1 |
| `--warn` | `#FF9B5E` | Warnings, always with an icon and text |
| `--error` | `#FF7A70` | Errors, always with an icon and text |
| `--ok` | `#7CCB92` | Finished exports only |

The "Looks sharp" box loses its green panel and becomes plain text. Color then only appears when something needs attention.

### Type

Keep the system font, so the app feels native on macOS and Windows. Replace the current stack with `system-ui`, and use `tabular-nums` for numbers instead of a monospace font. Monospace stays in the FFmpeg log only.

| Role | Size and weight |
| --- | --- |
| Playhead timecode | 20 px, medium |
| Estimated size | 20 px, medium |
| Section titles | 13 px, semibold |
| Controls and values | 13 px, regular |
| Hints and ruler labels | 11 px, regular |

### Surfaces and controls

- **Panels:** separated by 2 px gaps showing `--stage`, as in Media Encoder. No outlines around panels or cards.
- **Controls:** 28 px high, filled, no border. Export is 36 px.
- **Corners:** 4 px on controls, 8 px on dialogs, square on panels and the video.
- **Segments:** one component for codec, container, rate mode, quality and aspect. Selected is always `--selected` with `--text`.
- **Focus:** a 2 px `--text` ring with a 1 px gap.
- **Icons:** keep Lucide at 16 px. Remove icons that only repeat their label, such as the ones on Reset, Save preset and Match source.

### Layout

```
+--------------------------------------------------------------+
| Queue 2      clip name, 1920x1080, 60 fps, 2:40       Open   |
+------------------------------------------+-------------------+
|                                          | Preset            |
|                                          | Size              |
|                 video                    |  Quality/Fit/Rate |
|                                          | Audio             |
|                                          |  tracks 1 2 3     |
|                                          | Video             |
|                                          |  codec, container |
+------------------------------------------+  size, fps        |
| 00:31.763      |< < play > >| loop       +-------------------+
| In  Duration  Out     Crop  Split   zoom | 9.8 MB of 10 MB   |
+------------------------------------------+ 608x1080, 1 track |
| filmstrip, 72 px                         | name.mp4   Export |
+------------------------------------------+-------------------+
```

- **Source details** move to the top bar, where the second "Cutdown" label is now.
- **Output details** move next to Export, including which audio tracks are included.
- **The inspector order** follows the decisions people make: how big, which audio, then technical settings.
- **Resolution and frame rate** collapse to one line each while they match the source.
- **Crop options** move to a bar above the video, as in Media Encoder.

## B. UX and layout improvements

### P0: fix first

| Problem | Fix | Files |
| --- | --- | --- |
| Audio tracks are below the fold at the default size. Nothing near Export says that only track 1 is included. | Move Audio above Video. Add "1 of 3 audio tracks" to the output summary. | `ExportInspector.tsx` |
| Split parts show the same source name in the queue, with no time range. | Lead with the output name. Add the In and Out times and a thumbnail. | `BatchQueueDrawer.tsx` |
| When the limit can't be met, the footer still says "~2.0 MB < 2 MB limit". | Show "Can't fit in 2 MB" instead. | `ExportInspector.tsx` |
| Update item stays enabled when the limit can't be met, although Add to queue is blocked. | Apply the same check to both. | `ExportInspector.tsx`, `App.tsx` |

### P1: include in the redesign

| Problem | Fix | Files |
| --- | --- | --- |
| With the queue open at the default size, the timecode wraps onto its own row. | Merge the transport and trim rows, and give the timecode a fixed place. | `VideoMonitor.tsx`, `TrimTimeline.tsx` |
| Turning on Crop adds a row and shifts the video. | Reserve the space, or overlay the bar. | `VideoMonitor.tsx` |
| Bitrate mode is a lone number. 0.5 Mbps gives no warning. | Add a slider and the same quality feedback as Fit to size. | `ExportInspector.tsx`, `planner.rs` |
| Number fields only accept typing. | Add arrow-key steps, Shift for larger steps, and drag to change. | `NumberField.tsx` |
| "Hardware acceleration" stays ticked while the label beside it says CPU. | Explain it: "Using CPU for this size". | `ExportInspector.tsx` |
| A 9:16 crop offers "Drop to 638p". | Show the real dimensions, such as 360×638. | `format.ts` |
| A 9,965,470-byte file is reported as "10.0 MB" under a 10 MB limit. | Show two decimals near a limit: 9.97 MB. | `format.ts` |
| Queue badges say "Source" even when the clip is cropped. | Show the real output size. | `format.ts` |
| Export progress is a small box in the corner. Queue rows show only a percentage. | Put progress across the top of the footer. Add time remaining to queue rows. | `ExportInspector.tsx`, `BatchQueueDrawer.tsx` |
| The split dialog cuts off both names before the part number. | Shorten names in the middle, keeping `_part1` visible. | `SplitConfirmModal.tsx` |
| "Re-probe hardware" overflows its button in Settings. | Shorten it to "Check again" and prevent wrapping. | `SettingsModal.tsx` |

### P2: polish

| Problem | Fix | Files |
| --- | --- | --- |
| After pausing, the playhead time isn't on a frame: it read 35.875, while Split used 35.867. | Snap the displayed time to the frame on pause and seek. | `App.tsx` |
| The filmstrip is 48 px high at every window size. | Use 72 px, and more on tall windows. | `TrimTimeline.tsx` |
| FFmpeg log has the same weight as Open clip in the top bar. | Keep it in the View menu, and show it in the bar only after an error. | `TopBar.tsx` |
| The encoder table takes up most of Settings. | Collapse it under "Encoder details". | `SettingsModal.tsx` |
| At the smallest size with the queue open, the video is only about 370 px wide. | Let the queue overlay the video below 1200 px. | `App.tsx`, `BatchQueueDrawer.tsx` |

## C. Feature and workflow gaps

### Include in #11

- Drag and arrow-key editing for number fields.
- Output names, time ranges and thumbnails in the queue.
- Time remaining for queued exports.
- Quality feedback in Bitrate mode.

### Spin off into new issues

1. **Default preset inflates files (bug, do this first).** The numbers in the summary come from encoding the full clip with Cutdown's own VideoToolbox quality values, 58 for High and 48 for Balanced, run directly in FFmpeg. Cap Quality mode near the source bitrate, or change the default. The hint in `planner.rs` should only suggest a level that is actually smaller.
2. **Fit to size fills the limit instead of treating it as a maximum.** The 12-second crop at 50 MB was planned at 32.4 Mbps and 49 MB, from a 9.9 Mbps source. Splitting a clip at 10 MB gave two files of about 10 MB each. Stop adding bitrate once it can't improve on the source. This needs calibration, like the Phase 0 work.
3. **Undo for trim, crop and Reset trim.** The Edit menu's Undo only affects text fields, so one click on Reset trim loses both points.
4. **Before and after view.** Media Encoder's Compare tab shows source and output side by side. For Cutdown, a short encoded sample at the chosen size would be more useful.
5. **Several outputs from one clip.** Media Encoder can add more outputs to one source. A "Duplicate" action in the queue would cover most of that.

## D. Keep, and non-goals

### Keep

- Crop sets the output size. Media Encoder kept 1920×1080 and added black bars.
- The strict size limit, the live estimate, and the one-click fixes when a clip won't fit.
- Playback that loops inside the trimmed range.
- The filmstrip, ruler and timeline zoom. Media Encoder's export timeline has only a plain bar.
- Picking, mixing and soloing audio tracks.
- Split to queue with one key.
- One window. Media Encoder needs a separate dialog to trim or crop.
- "Match source" for each setting, and saving next to the source without overwriting.

### Non-goals

- Multiple tracks, transitions, effects, titles or color grading.
- Watch folders, a media browser or dockable panels.
- Field order, pixel aspect, HDR metadata and VR settings in the main view.
- A light theme. `SPEC.md` defines a dark studio interface.

## Suggested order of work

1. Fix the default preset in its own issue.
2. On `feat/issue-11-design`, replace the hardcoded colors with tokens, without changing how the app looks.
3. Apply the new palette, type scale and shared segment component.
4. Rearrange the inspector, transport and crop bar, including the P0 fixes.
5. Update the queue, number fields and dialogs.
6. Check all three window sizes again, then test on Windows.

## Decisions needed

1. **Accent:** switch from blue to the yellow marker, or keep blue and only reduce where it is used? Recommended: yellow.
2. **Default preset:** fix it before the redesign, in a separate issue? Recommended: yes.
3. **Fit to size:** should the limit be a maximum rather than a target to fill? Recommended: yes, as a separate issue.
