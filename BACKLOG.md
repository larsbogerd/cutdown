# Cutdown Backlog (Post-v0.1.0 Feedback)

Categorized backlog tracked as GitHub Issues in `larsbogerd/cutdown`.

## Bugs (`bug`)
- **#1** (`priority: high`): Quality-mode VideoToolbox bloats bitrate (313.5 MB / 48.5 Mbps from 197.7 MB / 9.9 Mbps clip) & size estimate is wildly off (`~113.2 MB`) — recalibrate `-q:v` on real 1080p60 gaming footage and make Quality-mode estimates honest.
- **#2**: Output filename input lets users delete `.mp4`/`.mkv`/`.mov` — lock extension as a non-editable suffix pill (edit stem only).

## UX & Layout (`ux`)
- **#3**: Replace custom Frame Rate & Resolution pill rows with Media-Encoder-style dropdowns + numeric inputs.
- **#4**: Couple custom Resolution, Aspect Ratio Lock toggle (chain/lock between W × H), and visual Crop Box (auto-open Crop locked to target aspect on mismatched W×H; live-update output resolution when dragging Crop).
- **#5**: Remove top-bar clip metadata pill (move Source/Output Summary into inspector workfield) and tone down Hardware Acceleration prominence.
- **#6**: Move Batch Queue from bottom drawer to a collapsible left-side popout panel that scales down only the preview monitor (keeping Trim Timeline full-width).
- **#7**: Add native desktop `File` menu (`Open Clip…`, `New / Close Clip`, `Add Clips to Queue…`) and UI close/clear-clip action to start from scratch.
- **#8**: Dynamic zoom-aware timeline filmstrip (regenerate crisp tiles for zoomed viewport instead of stretching 16 frames), fix edge ruler labels, and add Premiere-style zoom shortcuts (`Option/Alt + Scroll`, `Cmd/Ctrl + Scroll`, `+` / `-`).

## Features & Polish (`enhancement`)
- **#9**: Quick Split clip at playhead into Batch Queue with confirmation modal + `"Don't ask me again"` (settle shortcut: `Cmd/Ctrl+K` or `S` vs bare `K`).
- **#10**: Add `.mxf` to file picker filter, split CI `push` vs `workflow_dispatch` concurrency groups, and track Windows hands-on QA notes.

## Design Overhaul (`design`)
- **#11**: Visual identity & typography overhaul — dedicated pass grounded in real Adobe Media Encoder UX study to remove AI-generic styling and elevate pro-tool craft.
