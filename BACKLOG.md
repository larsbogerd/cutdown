# Cutdown Backlog (Post-v0.1.0 Feedback)

Categorized backlog tracked as GitHub Issues in `larsbogerd/cutdown`.

## Completed for `v0.2`
- **#1** (`bug`, `priority: high`): Recalibrated VideoToolbox `-q:v` stops (`[35, 48, 58, 70]`) on real 1080p60 gaming footage, added honest Quality-mode size range (`~min–max MB` Variable), and added bloat advisory note.
- **#2** (`bug`): Locked `.mp4`/`.mkv`/`.mov` extension as a non-editable suffix pill on the output filename input (edit stem only; dotted stems preserved).
- **#3** (`ux`): Replaced custom Frame Rate & Resolution pill rows with Media-Encoder-style dropdowns + numeric inputs.
- **#4** (`ux`): Added Aspect Ratio Lock toggle (`Link2`/`Unlink2`) between W × H, auto-opened Crop Box locked to target aspect on mismatched custom W×H, and live-updated output resolution when dragging Crop.
- **#5** (`ux`): Removed top-bar clip metadata pill, moved Source/Output Summary into the Inspector workfield, and simplified Hardware Acceleration to a quiet single-line row.
- **#6** (`ux`): Moved Batch Queue from bottom drawer to a collapsible left-side popout panel that scales down only the preview monitor (keeping Trim Timeline full-width).
- **#7** (`ux`): Added native desktop `File`/`Edit`/`View`/`Window` menus (`Open Clip…`, `New / Close Clip`, `Add Clips to Queue…`, `Check for Updates…`) and top-bar `Close clip` button.
- **#8** (`ux`): Dynamic zoom-aware timeline filmstrip (`?start=&end=&tiles=16` with LRU cache and exact-frame zoom seeks), unclipped edge ruler labels, and Premiere-style zoom shortcuts (`Option/Alt + Scroll`, `Cmd/Ctrl + Scroll`, `+` / `-`).
- **#9** (`enhancement`): Quick Split clip at playhead (`S`) into Batch Queue with confirmation modal + `"Don't ask me again"` (preserving `J/K/L` shuttle).
- **#10** (`enhancement`): Added `.mxf` input support and tuned CI concurrency & Ubuntu-only `main` pushes vs 3-OS matrix on tags/`workflow_dispatch`.
- **#12** (`enhancement`): Added opt-in in-app updater via `tauri-plugin-updater` + `tauri-plugin-process` (`updater_configured` guard for unsigned builds, `Updates` section in Settings, `Check for Updates…` menu item, and `scripts/generate-latest-json.mjs`).
- **#13** (`enhancement`, `ux`): Upgraded updater UX to a T3-Code-style 1-click TopBar update button (dot-badged download icon, circular SVG progress ring, checkmark-badged restart icon, auto-relaunch on click with active-export protection) and defaulted `checkUpdatesOnLaunch` to `true` (toggleable off in Settings).

## Open (`design`)
- **#11**: Visual identity & typography overhaul — dedicated pass grounded in real Adobe Media Encoder UX study to remove AI-generic styling and elevate pro-tool craft.
