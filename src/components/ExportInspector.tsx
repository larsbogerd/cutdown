import { useMemo, useRef, useState } from "react";
import { BookmarkPlus, Check, ChevronRight, Headphones, Link2, Trash2, Unlink2, X } from "lucide-react";
import type {
  ContainerFormat,
  CutdownError,
  ExportEstimate,
  ExportProgress,
  ExportResult,
  ExportSettings,
  HardwareCapabilities,
  HdrHandling,
  MediaInfo,
  Preset,
  ProResProfile,
  QualityStop,
  Rational,
  ViabilityFix,
  VideoCodec,
} from "../types/ipc";
import type { PresetSelection } from "../lib/history";
import {
  applyCodecChange,
  applyContainerChange,
  buildOutputFileName,
  codecDisplayName,
  codecUnavailableReason,
  CONTAINER_CODECS,
  containerUnavailableReason,
  createDefaultSettings,
  cropToDisplayDimensions,
  customSize,
  describeFix,
  describeSizeWarning,
  describeSpeed,
  effectiveSpeed,
  FILE_TYPES,
  fileNameFromPath,
  fileTypeLabel,
  formatBitrate,
  formatBytes,
  formatEstimatedSize,
  formatBytesRange,
  formatDurationShort,
  formatFps,
  formatSizeUnderLimit,
  formatTimeLeft,
  GIF_MAX_FPS,
  isGifQuality,
  isHardwareEncoder,
  isOverSizeLimit,
  largeExportWarning,
  matchSourceFormat,
  MAX_SPEED,
  maxWidthOf,
  MIN_SPEED,
  rationalToNumber,
  resolveSelectedAudioIndices,
  shortEncoderLabel,
  shownQuality,
  sizeWithinWidth,
  snapEvenFloor,
  snapEvenRound,
  sourceFormat,
} from "../lib/format";
import { customBitrateWarning } from "../lib/bitrateScale";
import { normalizeCutdownError } from "../lib/ipc";
import { MATCH_SOURCE_PRESET } from "../lib/clipActions";
import { rememberedRate, type RateMemory } from "../lib/rateMemory";
import { BitrateControl } from "./BitrateControl";
import {
  Button,
  CheckField,
  Checkbox,
  IconButton,
  Notice,
  Row,
  SectionTitle,
  Segments,
  Select,
} from "./controls";
import { NumberField } from "./NumberField";

interface ExportInspectorProps {
  media: MediaInfo | null;
  settings: ExportSettings;
  rateMemory: RateMemory;
  /** Last successful estimate for this clip. Display only while estimating. */
  estimate: ExportEstimate | null;
  /**
   * The same export set by Quality or Fit to size. Differs from `estimate` for a
   * custom bitrate. Null until it is known for exactly these settings.
   */
  autoEstimate: ExportEstimate | null;
  /** The bitrate of the last automatic estimate, kept while a new one is made. */
  baselineMbps: number | null;
  estimateError: string | null;
  estimating: boolean;
  capabilities: HardwareCapabilities | null;
  capabilitiesProbing: boolean;
  ffmpegAvailable: boolean;
  builtInPresets: Preset[];
  customPresets: Preset[];
  activePreset: PresetSelection | null;
  outputFileStem: string;
  outputFolder: string;
  /** The name was cleared. False while a new clip has no name yet. */
  fileNameMissing: boolean;
  aspectRatioLocked: boolean;
  soloAudioTrackIndex: number | null;
  exporting: boolean;
  /** Why an export cannot start right now. */
  exportBlocked: string | null;
  exportProgress: ExportProgress | null;
  lastExportResult: ExportResult | null;
  lastExportError: CutdownError | null;
  editingQueueItemId: number | null;
  onSettingsChange: (next: ExportSettings) => void;
  /** Everything between true and false becomes one Undo step. */
  onEditDrag: (active: boolean) => void;
  onCustomResolutionCommit: (
    width: number,
    height: number,
    checkCropMismatch: boolean
  ) => void;
  onToggleAspectRatioLock: () => void;
  onSelectPreset: (preset: Preset, builtIn: boolean) => void;
  onSavePreset: (name: string) => Promise<void>;
  onDeletePreset: (name: string) => Promise<void>;
  onApplyFix: (fix: ViabilityFix) => void;
  onToggleSoloAudio: (audioIndex: number) => void;
  onOutputFileStemChange: (stem: string) => void;
  onBrowseOutputFolder: () => void;
  onStartExport: () => void;
  onCancelExport: () => void;
  onAddToQueue: () => void;
  onUpdateQueueItem: () => void;
  onRevealOutput: (path: string) => void;
  onOpenLog: () => void;
}

const RESOLUTION_PRESETS = [
  { id: "2160", label: "4K", height: 2160 },
  { id: "1440", label: "1440p", height: 1440 },
  { id: "1080", label: "1080p", height: 1080 },
  { id: "720", label: "720p", height: 720 },
  { id: "480", label: "480p", height: 480 },
] as const;

const FPS_PRESETS: Array<{ id: string; label: string; rational: Rational }> = [
  { id: "120", label: "120 fps", rational: { num: 120, den: 1 } },
  { id: "60", label: "60 fps", rational: { num: 60, den: 1 } },
  { id: "59.94", label: "59.94 fps", rational: { num: 60000, den: 1001 } },
  { id: "50", label: "50 fps", rational: { num: 50, den: 1 } },
  { id: "30", label: "30 fps", rational: { num: 30, den: 1 } },
  { id: "29.97", label: "29.97 fps", rational: { num: 30000, den: 1001 } },
  { id: "25", label: "25 fps", rational: { num: 25, den: 1 } },
  { id: "24", label: "24 fps", rational: { num: 24, den: 1 } },
  { id: "23.976", label: "23.976 fps", rational: { num: 24000, den: 1001 } },
];

const GIF_WIDTHS = [320, 480, 640, 720];
const GIF_FPS_PRESETS: typeof FPS_PRESETS = [10, 12, 15, 20, 25, 30].map((fps) => ({
  id: String(fps),
  label: `${fps} fps`,
  rational: { num: fps, den: 1 },
}));

const SPEED_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4];

const QUALITY_STOPS: Array<{ id: QualityStop; label: string }> = [
  { id: "matchSource", label: "Match source" },
  { id: "low", label: "Low" },
  { id: "balanced", label: "Balanced" },
  { id: "high", label: "High" },
  { id: "nearLossless", label: "Near-lossless" },
];

/** Quality sets the colors of a GIF, and there are only three useful steps. */
const GIF_QUALITY_STOPS: typeof QUALITY_STOPS = [
  { id: "low", label: "Compact" },
  { id: "balanced", label: "Balanced" },
  { id: "high", label: "High" },
];

// A saved preset may have the same name as a later built-in.
function presetKey(name: string, builtIn: boolean) {
  return `${builtIn ? "builtIn" : "custom"}:${name}`;
}

const PRORES_PROFILES: Array<{ id: ProResProfile; label: string }> = [
  { id: "proxy", label: "Proxy" },
  { id: "lt", label: "LT" },
  { id: "standard", label: "422" },
  { id: "hq", label: "422 HQ" },
];

/** Limits people run into most often. Any other size can be typed. */
const COMMON_SIZES_MB = [10, 25, 50, 100, 500];
const GIF_SIZES_MB = [5, 8, 10, 15, 20];

const HDR_OPTIONS: Array<{ id: HdrHandling; label: string }> = [
  { id: "matchSource", label: "Match source" },
  { id: "preserveHdr", label: "Keep HDR" },
  { id: "toneMapSdr", label: "Convert to SDR" },
];

const RATE_MODES = [
  { id: "quality", label: "Quality" },
  { id: "fitToSize", label: "Fit to size" },
] as const;

export function ExportInspector({
  media,
  settings,
  rateMemory,
  estimate: displayed,
  autoEstimate,
  baselineMbps,
  estimateError,
  estimating,
  capabilities,
  capabilitiesProbing,
  ffmpegAvailable,
  builtInPresets,
  customPresets,
  activePreset,
  outputFileStem,
  outputFolder,
  fileNameMissing,
  aspectRatioLocked,
  soloAudioTrackIndex,
  exporting,
  exportBlocked,
  exportProgress,
  lastExportResult,
  lastExportError,
  editingQueueItemId,
  onSettingsChange,
  onEditDrag,
  onCustomResolutionCommit,
  onToggleAspectRatioLock,
  onSelectPreset,
  onSavePreset,
  onDeletePreset,
  onApplyFix,
  onToggleSoloAudio,
  onOutputFileStemChange,
  onBrowseOutputFolder,
  onStartExport,
  onCancelExport,
  onAddToQueue,
  onUpdateQueueItem,
  onRevealOutput,
  onOpenLog,
}: ExportInspectorProps) {
  const estimate = estimating ? null : displayed;
  const [presetAction, setPresetAction] = useState<"save" | "overwrite" | "delete" | null>(null);
  const [presetDraftName, setPresetDraftName] = useState("");
  const [presetError, setPresetError] = useState<string | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const [customFpsSelected, setCustomFpsSelected] = useState(false);
  /** The speed that Custom was picked for. Undo or a preset moves away from it. */
  const [customSpeedValue, setCustomSpeedValue] = useState<number | null>(null);
  const [customSizeSelected, setCustomSizeSelected] = useState(false);

  // Match source stands on its own above the groups.
  const matchSourcePreset = builtInPresets.find(
    (p) => p.name === MATCH_SOURCE_PRESET.name
  );
  const presetGroups = [
    {
      label: "Built in",
      builtIn: true,
      presets: builtInPresets.filter((p) => p !== matchSourcePreset),
    },
    { label: "Saved", builtIn: false, presets: customPresets },
  ];
  const activePresetName = activePreset?.name;

  const editPreset = (action: "save" | "delete" | null, name = "") => {
    setPresetAction(action);
    setPresetDraftName(name);
    setPresetError(null);
  };
  const submitPreset = async () => {
    const name = presetDraftName.trim();
    if (!name || presetBusy) return;
    if (presetAction === "save") {
      // A legacy custom preset may share a name with a newer built-in.
      if (customPresets.some((p) => p.name === name)) {
        setPresetAction("overwrite");
        return;
      }
      if (builtInPresets.some((p) => p.name === name)) {
        setPresetError("That name is built in. Choose another.");
        return;
      }
    }
    setPresetBusy(true);
    setPresetError(null);
    try {
      if (presetAction === "delete") await onDeletePreset(name);
      else await onSavePreset(name);
      editPreset(null);
    } catch (error) {
      setPresetError(normalizeCutdownError(error).summary);
    } finally {
      setPresetBusy(false);
    }
  };
  const unavailable = (candidate: ExportSettings) =>
    codecUnavailableReason(candidate, capabilities, media);

  const presetOption = (preset: Preset, builtIn: boolean) => {
    // Keep saved presets editable even if the encoder is gone.
    const candidate = { ...preset.settings, audio: settings.audio };
    const reason = builtIn
      ? unavailable(matchSourceFormat(candidate, media, capabilities).settings)
      : null;
    return (
      <option
        key={preset.name}
        value={presetKey(preset.name, builtIn)}
        disabled={!!reason}
      >
        {preset.name}{reason && ` (${reason})`}
      </option>
    );
  };

  const source = sourceFormat(media);
  const matched = matchSourceFormat(settings, media, capabilities);
  // Before a clip is open there is no format yet, and every queued file gets its own.
  const formatPending = !media && settings.matchFormat;
  const setRate = (rateControl: ExportSettings["rateControl"]) =>
    onSettingsChange({ ...settings, rateControl });

  const audioMuted = settings.audio === "mute";
  const audioTracksConfig = settings.audio === "mute" ? null : settings.audio.tracks;
  const selectedTrackIndices = useMemo(
    () => resolveSelectedAudioIndices(settings.audio, media),
    [settings.audio, media]
  );

  const toggleTrackSelection = (audioIndex: number) => {
    if (!audioTracksConfig) {
      onSettingsChange({
        ...settings,
        audio: {
          tracks: {
            audioIndices: [audioIndex],
            trackMode: "explicit",
            mixDown: true,
            sampleRate: "matchSource",
            channels: "matchSource",
            bitrateKbps: null,
          },
        },
      });
      return;
    }
    const exists = selectedTrackIndices.includes(audioIndex);
    const nextIndices = exists
      ? selectedTrackIndices.filter((i) => i !== audioIndex)
      : [...selectedTrackIndices, audioIndex].sort((a, b) => a - b);

    onSettingsChange({
      ...settings,
      audio: {
        tracks: {
          ...audioTracksConfig,
          trackMode: "explicit",
          audioIndices: nextIndices,
        },
      },
    });
  };

  // Each load gets a new MediaInfo, even when two queue items share a path.
  const beforeMute = useRef<{ media: MediaInfo | null; audio: ExportSettings["audio"] } | null>(null);
  const toggleMute = () => {
    if (audioMuted) {
      const saved = beforeMute.current;
      const audio = saved?.media === media ? saved.audio : createDefaultSettings().audio;
      onSettingsChange({ ...settings, audio });
    } else {
      beforeMute.current = { media, audio: settings.audio };
      if (soloAudioTrackIndex !== null) onToggleSoloAudio(soloAudioTrackIndex);
      onSettingsChange({ ...settings, audio: "mute" });
    }
  };

  const channelsLockedStereo = Boolean(
    audioTracksConfig?.mixDown && selectedTrackIndices.length > 1
  );

  const isGif = settings.codec === "gif";
  /** What to go back to when the file type changes from GIF to a video again. */
  const beforeGif = useRef<{ media: MediaInfo | null; settings: ExportSettings } | null>(null);
  const changeFileType = (container: ContainerFormat) => {
    if (container === "gif" && !isGif) beforeGif.current = { media, settings };
    const before = beforeGif.current?.media === media ? beforeGif.current.settings : null;
    onSettingsChange(
      applyContainerChange(settings, container, capabilities, media, before)
    );
  };

  // WebM audio is Opus, which has no 44.1 kHz.
  const isWebm = settings.container === "webm";

  const isRedBlocked = isOverSizeLimit(settings, estimate ?? autoEstimate);
  // While a new estimate is made, the last one can still be for the other kind of file.
  const sized = displayed && (displayed.encoder === "gif") === isGif ? displayed : null;
  const growthWarning = media && !isGif && displayed && displayed.viability !== "red"
    ? largeExportWarning(media, displayed)
    : null;
  const formatUnavailable = !!unavailable(settings);

  const canQueue =
    Boolean(media) &&
    !isRedBlocked &&
    !formatUnavailable &&
    Boolean(buildOutputFileName(outputFileStem, settings.container));
  const canExport = canQueue && ffmpegAvailable && !exporting && !exportBlocked;

  const fitTargetMb =
    "fitToSize" in settings.rateControl
      ? settings.rateControl.fitToSize.targetMb
      : null;

  // ProRes ignores every rate control, and GIF has no bitrate.
  const customKbps =
    settings.codec !== "proRes" && !isGif && "targetBitrate" in settings.rateControl
      ? settings.rateControl.targetBitrate.videoKbps
      : null;
  // A custom bitrate leaves the mode it replaced in place, so that nothing above
  // the slider moves during a drag and the way back stays in view.
  const fitShown =
    fitTargetMb !== null ||
    (customKbps !== null && rateMemory.auto === "fitToSize");
  const fitOverridden = fitShown && customKbps !== null;
  const fit = rateMemory.fit;
  const fitAdvice = fitOverridden ? autoEstimate : estimate ?? autoEstimate;
  // A stale warning can stay visible, but its fixes must never be actionable.
  const staleBlock = estimating && displayed?.viability === "red" ? displayed : null;
  const blocked = isGif ? null : isRedBlocked ? fitAdvice : staleBlock;
  const higherLimit = blocked?.sameSettingsLimitMb;
  const bitrateWarning = customKbps !== null && media && estimate
    ? customBitrateWarning(customKbps, estimate)
    : null;

  const visibleNotes = (from: ExportEstimate | null) =>
    (from?.notes ?? []).filter((note) => note !== matched.note);
  const sizeNotes = visibleNotes(
    customKbps === null ? (autoEstimate ?? estimate) : autoEstimate
  );
  const customNotes =
    customKbps === null
      ? []
      : visibleNotes(estimate).filter(
          (note) => !(fitShown && sizeNotes.includes(note))
        );

  const estimateTitle =
    displayed?.estimatedBytesMin != null && displayed.estimatedBytesMax != null
      ? `Typical ~${formatBytes(displayed.estimatedBytes)} (range ${formatBytesRange(
          displayed.estimatedBytesMin,
          displayed.estimatedBytesMax
        )}), depending on the footage`
      : undefined;

  const activeSourceDisplay = media
    ? cropToDisplayDimensions(settings.crop, media)
    : { width: 1920, height: 1080 };
  const activeSourceW = activeSourceDisplay.width;
  const activeSourceH = activeSourceDisplay.height;
  const activeAspectRatio =
    activeSourceH > 0 ? activeSourceW / activeSourceH : 16 / 9;

  // Determine which Resolution preset matches current custom resolution
  const activeResolutionPresetId = useMemo(() => {
    const size = customSize(settings.resolution);
    if (!size || isGif) return "custom";
    const { width, height } = size;
    for (const p of RESOLUTION_PRESETS) {
      const expectedW = Math.max(16, snapEvenRound(p.height * activeAspectRatio));
      if (height === p.height && Math.abs(width - expectedW) <= 2) {
        return p.id;
      }
    }
    return "custom";
  }, [settings.resolution, activeAspectRatio, isGif]);
  const exactSize = customSize(settings.resolution);
  const maxWidth = maxWidthOf(settings.resolution);
  const widths = isGif ? GIF_WIDTHS : [];
  // A saved preset can use another width.
  const widthOptions = maxWidth === null || widths.includes(maxWidth)
    ? widths
    : [...widths, maxWidth].sort((a, b) => a - b);

  // Determine which FPS preset matches current custom fps
  const fpsPresets = isGif ? GIF_FPS_PRESETS : FPS_PRESETS;
  const maxFps = isGif ? GIF_MAX_FPS : 240;
  const matchedFpsPresetId = useMemo(() => {
    if (settings.fps === "matchSource") return null;
    const val = rationalToNumber(settings.fps.custom);
    for (const f of fpsPresets) {
      if (Math.abs(val - rationalToNumber(f.rational)) < 0.005) {
        return f.id;
      }
    }
    return null;
  }, [settings.fps, fpsPresets]);

  const activeFpsSelectValue =
    customFpsSelected || matchedFpsPresetId === null
      ? "custom"
      : matchedFpsPresetId;

  const speed = effectiveSpeed(settings.speed);
  const customSpeed = customSpeedValue === speed || !SPEED_PRESETS.includes(speed);

  const audioCount = media?.audioTracks.length ?? 0;
  const outputSize =
    sized?.dimensions ??
    exactSize ??
    (maxWidth === null ? activeSourceDisplay : sizeWithinWidth(activeSourceDisplay, maxWidth));
  const outputDetails = media
    ? [
        `${outputSize.width}×${outputSize.height}`,
        formatFps(
          sized?.fps ??
            (settings.fps === "matchSource" ? media.video.rFrameRate : settings.fps.custom)
        ),
        describeSpeed(settings.speed),
        codecDisplayName(settings.codec),
        !isGif && audioCount > 0 &&
          (audioMuted || selectedTrackIndices.length === 0
            ? "No audio"
            : audioCount === 1
              ? isWebm
                ? "Opus"
                : "AAC"
              : `${selectedTrackIndices.length} of ${audioCount} audio tracks`),
      ].filter((detail): detail is string => Boolean(detail))
    : [];

  const updateAudio = (
    patch: Partial<Exclude<ExportSettings["audio"], "mute">["tracks"]>
  ) => {
    if (!audioTracksConfig) return;
    onSettingsChange({
      ...settings,
      audio: { tracks: { ...audioTracksConfig, ...patch } },
    });
  };

  const updateFit = (patch: { targetMb?: number; maxQuality?: boolean }) =>
    setRate({ fitToSize: { ...fit, ...patch } });

  const heightForWidth = (w: number) =>
    Math.max(16, snapEvenRound(w / activeAspectRatio));
  const widthForHeight = (h: number) =>
    Math.max(16, snapEvenRound(h * activeAspectRatio));

  const handleResolutionSelect = (id: string) => {
    setCustomSizeSelected(id === "custom");
    if (id === "matchSource") {
      onSettingsChange({ ...settings, resolution: "matchSource" });
      return;
    }
    const width = widthOptions.find((w) => String(w) === id);
    if (width) {
      onSettingsChange({ ...settings, resolution: { maxWidth: width } });
      return;
    }
    const preset = isGif ? undefined : RESOLUTION_PRESETS.find((p) => p.id === id);
    if (preset) {
      onCustomResolutionCommit(widthForHeight(preset.height), preset.height, false);
    } else if (!exactSize) {
      onCustomResolutionCommit(
        Math.max(16, snapEvenFloor(outputSize.width)),
        Math.max(16, snapEvenFloor(outputSize.height)),
        false
      );
    }
  };

  const handleFpsSelect = (id: string) => {
    if (id === "matchSource") {
      setCustomFpsSelected(false);
      onSettingsChange({ ...settings, fps: "matchSource" });
      return;
    }
    if (id === "custom") {
      setCustomFpsSelected(true);
      if (settings.fps === "matchSource") {
        onSettingsChange({
          ...settings,
          fps: {
            custom:
              media && rationalToNumber(media.video.rFrameRate) <= maxFps
                ? media.video.rFrameRate
                : { num: Math.min(60, maxFps), den: 1 },
          },
        });
      }
      return;
    }
    const preset = fpsPresets.find((f) => f.id === id);
    if (!preset) return;
    setCustomFpsSelected(false);
    onSettingsChange({ ...settings, fps: { custom: preset.rational } });
  };

  const sourceFps =
    media && rationalToNumber(media.video.rFrameRate) > maxFps
      ? { num: maxFps, den: 1 }
      : (media?.video.rFrameRate ?? { num: 0, den: 1 });

  const hardwareUnused =
    settings.hardwareAcceleration &&
    settings.codec !== "vp9" &&
    displayed !== null &&
    !isHardwareEncoder(displayed.encoder);

  return (
    <aside className="w-[360px] shrink-0 ml-0.5 flex flex-col gap-0.5 min-h-0">
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-0.5">
        <section className="px-4 py-2.5 bg-panel space-y-2">
          <Row label="Preset">
            <Select
              aria-label="Preset"
              disabled={presetBusy}
              className="flex-1"
              value={
                activePreset ? presetKey(activePreset.name, activePreset.builtIn) : ""
              }
              onChange={(e) => {
                for (const builtIn of [true, false]) {
                  const found = (builtIn ? builtInPresets : customPresets).find(
                    (p) => presetKey(p.name, builtIn) === e.target.value
                  );
                  if (found) {
                    editPreset(null);
                    return onSelectPreset(found, builtIn);
                  }
                }
              }}
            >
              {!activePreset && <option value="">Custom settings</option>}
              {matchSourcePreset && presetOption(matchSourcePreset, true)}
              {presetGroups.map(({ label, builtIn, presets }) => presets.length > 0 && (
                <optgroup key={label} label={label}>
                  {presets.map((p) => presetOption(p, builtIn))}
                </optgroup>
              ))}
            </Select>
            {!activePreset?.builtIn && activePresetName && (
              <IconButton
                label={`Delete preset "${activePresetName}"`}
                variant="danger"
                disabled={presetBusy}
                onClick={() => editPreset("delete", activePresetName)}
              >
                <Trash2 className="w-4 h-4" />
              </IconButton>
            )}
            <IconButton
              label="Save these settings as a preset"
              pressed={presetAction === "save" || presetAction === "overwrite"}
              disabled={presetBusy}
              onClick={() => {
                if (presetAction === "save" || presetAction === "overwrite") editPreset(null);
                else editPreset("save", activePresetName ? `${activePresetName} copy` : "");
              }}
            >
              <BookmarkPlus className="w-4 h-4" />
            </IconButton>
          </Row>

          {presetAction && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitPreset();
              }}
              className="space-y-1.5"
            >
              {presetAction === "overwrite" && <p>Overwrite this preset?</p>}
              <div className="flex items-center gap-1.5">
                {presetAction === "delete" ? (
                  <span className="flex-1 break-all">Delete “{presetDraftName}”?</span>
                ) : (
                  <input
                    type="text"
                    autoFocus
                    aria-label="Preset name"
                    aria-invalid={!!presetError}
                    aria-describedby={presetError ? "preset-error" : undefined}
                    placeholder="Preset name"
                    value={presetDraftName}
                    disabled={presetBusy}
                    onChange={(e) => editPreset("save", e.target.value)}
                    className="well flex-1 min-w-0 px-2"
                  />
                )}
                <Button
                  type="submit"
                  variant={presetAction === "delete" ? "danger" : "default"}
                  disabled={presetBusy || !presetDraftName.trim()}
                >
                  {presetAction === "delete" ? "Delete" : presetAction === "overwrite" ? "Overwrite" : "Save"}
                </Button>
                <IconButton
                  label="Cancel"
                  disabled={presetBusy}
                  onClick={() => presetAction === "overwrite"
                    ? editPreset("save", presetDraftName)
                    : editPreset(null)}
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>
              {presetError && (
                <Notice tone="error"><span id="preset-error">{presetError}</span></Notice>
              )}
            </form>
          )}
        </section>

        <section className="px-4 py-2.5 bg-panel space-y-2">
          <SectionTitle>Size and quality</SectionTitle>

          {settings.codec === "proRes" ? (
            <>
              <Row label="Profile">
                <Select
                  aria-label="ProRes profile"
                  className="flex-1"
                  value={settings.proResProfile}
                  onChange={(e) =>
                    onSettingsChange({
                      ...settings,
                      proResProfile: e.target.value as ProResProfile,
                      matchFormat: false,
                    })
                  }
                >
                  {PRORES_PROFILES.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}{p.id === source.proResProfile && " (source)"}
                    </option>
                  ))}
                </Select>
              </Row>
              {fitTargetMb !== null && (
                <p className="text-note text-ink-2">Size limit paused.</p>
              )}
            </>
          ) : (
            <>
              <Segments
                label="How to set the file size"
                value={fitShown ? "fitToSize" : "quality"}
                overridden={fitOverridden}
                options={RATE_MODES}
                onChange={(mode) => {
                  // From Quality, a custom bitrate already shows as Quality.
                  if (fitOverridden || (mode === "fitToSize") !== fitShown) {
                    const rate = rememberedRate(rateMemory, mode);
                    const fits = !isGif || !("quality" in rate) || isGifQuality(rate.quality);
                    setRate(fits ? rate : { quality: "balanced" });
                  }
                }}
              />

              {!fitShown && (
                <>
                  <Row label="Quality">
                    <Select
                      aria-label="Quality"
                      className="flex-1"
                      value={
                        customKbps === null
                          ? shownQuality(settings.codec, rateMemory.quality)
                          : "custom"
                      }
                      onChange={(e) =>
                        setRate({ quality: e.target.value as QualityStop })
                      }
                    >
                      {customKbps !== null && <option value="custom">Custom</option>}
                      {(isGif ? GIF_QUALITY_STOPS : QUALITY_STOPS).map((stop) => (
                        <option key={stop.id} value={stop.id}>
                          {stop.label}
                        </option>
                      ))}
                    </Select>
                  </Row>
                </>
              )}

              {fitShown && (
                <div className={`space-y-2 ${fitOverridden ? "overridden" : ""}`}>
                  <Row label="Maximum size">
                    <NumberField
                      min={0.1}
                      allowDecimal
                      unit="MB"
                      value={fit.targetMb}
                      onCommit={(targetMb) => updateFit({ targetMb })}
                      aria-label="Maximum size"
                      className="w-22 shrink-0"
                    />
                    <Select
                      aria-label="Common sizes"
                      className="flex-1"
                      value=""
                      onChange={(e) =>
                        updateFit({ targetMb: Number(e.target.value) })
                      }
                    >
                      <option value="" hidden>
                        Common sizes
                      </option>
                      {(isGif ? GIF_SIZES_MB : COMMON_SIZES_MB).map((mb) => (
                        <option key={mb} value={mb}>
                          {mb} MB
                        </option>
                      ))}
                    </Select>
                  </Row>

                  {!isGif && (
                    <CheckField
                      label="Best quality, slower export"
                      checked={fit.maxQuality}
                      onChange={(maxQuality) => updateFit({ maxQuality })}
                    />
                  )}

                  {media && fitAdvice?.viability === "amber" && (
                    <SizeAdvice
                      media={media}
                      estimate={fitAdvice}
                      targetMb={fit.targetMb}
                      disabled={fitOverridden}
                      onApplyFix={onApplyFix}
                    />
                  )}
                </div>
              )}
            </>
          )}

          {sizeNotes.length > 0 && (
            <div
              className={`space-y-2 ${
                fitOverridden ? "overridden" : customKbps === null ? "" : "invisible"
              }`}
            >
              {isGif ? (
                sizeNotes.map((note) => <Notice key={note} tone="warn">{note}</Notice>)
              ) : (
                <Notes notes={sizeNotes} />
              )}
            </div>
          )}
        </section>

        <section className="px-4 py-2.5 bg-panel space-y-2">
          <SectionTitle>Video</SectionTitle>

          <Row label="File type">
            <Select
              aria-label="File type"
              className="flex-1"
              value={formatPending ? "matchSource" : settings.container}
              onChange={(e) => changeFileType(e.target.value as ContainerFormat)}
            >
              {formatPending && <option value="matchSource">Match source</option>}
              {FILE_TYPES.map((container) => {
                const reason = containerUnavailableReason(
                  settings, container, capabilities, media
                );
                return (
                  <option key={container} value={container} disabled={!!reason}>
                    {fileTypeLabel(container)}
                    {container === source.container && " (source)"}
                    {reason && ` (${reason})`}
                  </option>
                );
              })}
            </Select>
          </Row>
          {!isGif && (
            <Row label="Codec">
              <Select
                aria-label="Codec"
                className="flex-1"
                value={formatPending ? "matchSource" : settings.codec}
                onChange={(e) => {
                  const codec = e.target.value as VideoCodec;
                  onSettingsChange(applyCodecChange(settings, codec, capabilities, media));
                }}
              >
                {formatPending && <option value="matchSource">Match source</option>}
                {CONTAINER_CODECS[settings.container].map((codec) => {
                  const reason = unavailable({ ...settings, codec });
                  return (
                    <option key={codec} value={codec} disabled={!!reason}>
                      {codecDisplayName(codec)}
                      {codec === source.codec && " (source)"}
                      {reason && ` (${reason})`}
                    </option>
                  );
                })}
              </Select>
            </Row>
          )}
          {matched.note && (
            <p role="status" className="text-note text-ink-2">
              {matched.note}
            </p>
          )}

          <Row label="Resolution">
            <Select
              aria-label="Resolution"
              className="flex-1"
              value={
                !exactSize
                  ? String(maxWidth ?? "matchSource")
                  : customSizeSelected
                    ? "custom"
                    : activeResolutionPresetId
              }
              onChange={(e) => handleResolutionSelect(e.target.value)}
            >
              <option value="matchSource">
                {!media
                  ? "Match source"
                  : `${settings.crop ? "Match crop" : "Match source"} (${activeSourceW}×${activeSourceH})`}
              </option>
              {widthOptions.map((width) => {
                const size = media && sizeWithinWidth(activeSourceDisplay, width);
                return (
                  <option key={width} value={width}>
                    {width} px{size && `, ${size.width}×${size.height}`}
                  </option>
                );
              })}
              {!isGif && RESOLUTION_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}, {widthForHeight(p.height)}×{p.height}
                  {media && p.height > activeSourceH && " (enlarges)"}
                </option>
              ))}
              <option value="custom">Custom</option>
            </Select>
          </Row>

          {exactSize && (
            <Row label="">
              <NumberField
                min={16}
                step={2}
                value={exactSize.width}
                onCommit={(raw) => {
                  const width = Math.max(16, snapEvenRound(raw));
                  if (aspectRatioLocked) {
                    onCustomResolutionCommit(width, heightForWidth(width), false);
                  } else {
                    onCustomResolutionCommit(
                      width,
                      exactSize.height,
                      true
                    );
                  }
                }}
                className="flex-1 min-w-0"
                aria-label="Output width"
              />
              <IconButton
                label="Keep the shape when changing one side"
                pressed={aspectRatioLocked}
                onClick={onToggleAspectRatioLock}
              >
                {aspectRatioLocked ? (
                  <Link2 className="w-4 h-4" />
                ) : (
                  <Unlink2 className="w-4 h-4" />
                )}
              </IconButton>
              <NumberField
                min={16}
                step={2}
                value={exactSize.height}
                onCommit={(raw) => {
                  const height = Math.max(16, snapEvenRound(raw));
                  if (aspectRatioLocked) {
                    onCustomResolutionCommit(widthForHeight(height), height, false);
                  } else {
                    onCustomResolutionCommit(
                      exactSize.width,
                      height,
                      true
                    );
                  }
                }}
                className="flex-1 min-w-0"
                aria-label="Output height"
              />
            </Row>
          )}

          <Row label="Frame rate">
            <Select
              aria-label="Frame rate"
              className="flex-1"
              value={
                settings.fps === "matchSource" ? "matchSource" : activeFpsSelectValue
              }
              onChange={(e) => handleFpsSelect(e.target.value)}
            >
              {(!isGif || settings.fps === "matchSource") && (
                <option value="matchSource">
                  Match source
                  {media ? ` (${formatFps(sourceFps)})` : ""}
                </option>
              )}
              {fpsPresets.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
              <option value="custom">Custom</option>
            </Select>
            {settings.fps !== "matchSource" && activeFpsSelectValue === "custom" && (
              <NumberField
                min={1}
                max={maxFps}
                allowDecimal
                unit="fps"
                value={rationalToNumber(settings.fps.custom) || 30}
                formatValue={(v) => String(Number(v.toFixed(3)))}
                onCommit={(fpsVal) => {
                  const clamped = Math.max(1, Math.min(maxFps, fpsVal));
                  const isInt = Math.abs(clamped - Math.round(clamped)) < 1e-4;
                  const rational: Rational = isInt
                    ? { num: Math.round(clamped), den: 1 }
                    : { num: Math.round(clamped * 1000), den: 1000 };
                  onSettingsChange({ ...settings, fps: { custom: rational } });
                }}
                aria-label="Custom frame rate"
                className="w-24 shrink-0"
              />
            )}
          </Row>

          <Row label="Speed">
            <Select
              aria-label="Speed"
              className="flex-1"
              value={customSpeed ? "custom" : speed}
              onChange={(e) => {
                if (e.target.value === "custom") {
                  setCustomSpeedValue(speed);
                  return;
                }
                setCustomSpeedValue(null);
                onSettingsChange({ ...settings, speed: Number(e.target.value) });
              }}
            >
              {SPEED_PRESETS.map((preset) => (
                <option key={preset} value={preset}>
                  {preset === 1 ? "1× (normal)" : `${preset}×`}
                </option>
              ))}
              <option value="custom">Custom</option>
            </Select>
            {customSpeed && (
              <NumberField
                min={MIN_SPEED}
                max={MAX_SPEED}
                step={0.05}
                allowDecimal
                unit="×"
                value={speed}
                formatValue={(v) => String(Number(v.toFixed(3)))}
                onCommit={(next) => {
                  setCustomSpeedValue(next);
                  onSettingsChange({ ...settings, speed: next });
                }}
                aria-label="Custom speed"
                className="w-24 shrink-0"
              />
            )}
          </Row>

          {settings.codec !== "proRes" && !isGif && (
            <BitrateControl
              customMbps={customKbps === null ? null : customKbps / 1000}
              baselineMbps={baselineMbps}
              onChange={(mbps) =>
                setRate({
                  targetBitrate: { videoKbps: Math.max(1, Math.round(mbps * 1000)) },
                })
              }
              onReset={() => setRate(rememberedRate(rateMemory, rateMemory.auto))}
              onDragStateChange={onEditDrag}
            />
          )}
          {bitrateWarning && <Notice tone="warn">{bitrateWarning}</Notice>}
          <Notes notes={customNotes} />

          {media?.video.isHdr && !isGif && (
            <Row label="Color">
              {settings.codec === "h264" ? (
                <span className="text-ink-2">Convert HDR to SDR for H.264</span>
              ) : (
                <Select
                  aria-label="Color"
                  className="flex-1"
                  value={settings.hdrHandling}
                  onChange={(e) =>
                    onSettingsChange({
                      ...settings,
                      hdrHandling: e.target.value as HdrHandling,
                    })
                  }
                >
                  {HDR_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              )}
            </Row>
          )}

          {!isGif && (
            <div className="min-h-7 flex items-center justify-between gap-2">
              <label
                className={`flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                  settings.codec === "vp9" || hardwareUnused ? "opacity-50" : ""
                }`}
              >
                <Checkbox
                  checked={settings.hardwareAcceleration}
                  onChange={(e) =>
                    onSettingsChange({
                      ...settings,
                      hardwareAcceleration: e.target.checked,
                    })
                  }
                />
                Hardware acceleration
              </label>
              <span
                className={`min-w-0 truncate text-ink-2 ${estimating ? "opacity-50" : ""}`}
                title={displayed?.cpuReason ?? displayed?.encoder}
              >
                {displayed ? shortEncoderLabel(displayed.encoder) : capabilitiesProbing ? "Checking…" : null}
              </span>
            </div>
          )}
        </section>

        <section className="flex-1 px-4 py-2.5 bg-panel space-y-2">
          <SectionTitle
            action={
              audioCount > 0 && !isGif && (
                <Button
                  variant="quiet"
                  className="-mr-2.5"
                  aria-pressed={audioMuted}
                  onClick={toggleMute}
                >
                  {audioMuted ? "Include audio" : "Remove audio"}
                </Button>
              )
            }
          >
            Audio
          </SectionTitle>

          {isGif ? (
            <p className="text-ink-2">GIF has no audio</p>
          ) : !media || audioCount === 0 ? (
            <p className="text-ink-2">
              {media ? "No audio tracks" : "Open a clip"}
            </p>
          ) : audioMuted ? (
            <p className="text-ink-2">Audio muted</p>
          ) : (
            <>
              <ul className="space-y-1">
                {media.audioTracks.map((track) => {
                  const isSolo = soloAudioTrackIndex === track.audioIndex;
                  return (
                    <li
                      key={track.audioIndex}
                      className="flex items-center justify-between gap-2"
                    >
                      <label className="min-w-0 flex-1 flex items-center gap-2 cursor-pointer">
                        <Checkbox
                          checked={selectedTrackIndices.includes(track.audioIndex)}
                          onChange={() => toggleTrackSelection(track.audioIndex)}
                        />
                        <span className="truncate" title={track.displayLabel}>
                          {track.displayLabel}
                        </span>
                      </label>
                      {track.bitrate !== null && (
                        <span className="text-ink-2">
                          {formatBitrate(track.bitrate)}
                        </span>
                      )}
                      <Button
                        variant="quiet"
                        aria-pressed={isSolo}
                        aria-label={`Solo ${track.displayLabel}`}
                        className={isSolo ? "bg-selected! text-ink!" : ""}
                        onClick={() => onToggleSoloAudio(track.audioIndex)}
                        title={
                          isSolo
                            ? "Play all audio again"
                            : "Hear only this track. Does not change the export."
                        }
                      >
                        <Headphones className="w-4 h-4" />
                        Solo
                      </Button>
                    </li>
                  );
                })}
              </ul>

              {audioTracksConfig && selectedTrackIndices.length > 1 && (
                <Row label="Tracks">
                  <Select
                    aria-label="Audio track layout"
                    className="flex-1"
                    value={audioTracksConfig.mixDown ? "mix" : "separate"}
                    onChange={(e) =>
                      updateAudio({ mixDown: e.target.value === "mix" })
                    }
                  >
                    <option value="mix">Mix into one stereo track</option>
                    <option value="separate">Keep separate</option>
                  </Select>
                </Row>
              )}

              {audioTracksConfig && (
                <details className="group">
                  <summary className="w-fit rounded list-none flex items-center gap-2 text-ink-2 hover:text-ink cursor-pointer [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="w-4 h-4 group-open:rotate-90 transition-transform" />
                    Audio format
                  </summary>
                  <div className="pt-2 space-y-2">
                    <Row label="Sample rate">
                      <Select
                        aria-label="Sample rate"
                        className="flex-1"
                        value={
                          audioTracksConfig.sampleRate === "matchSource"
                            ? "matchSource"
                            : isWebm
                              ? 48000
                              : audioTracksConfig.sampleRate.custom
                        }
                        onChange={(e) =>
                          updateAudio({
                            sampleRate:
                              e.target.value === "matchSource"
                                ? "matchSource"
                                : { custom: Number(e.target.value) },
                          })
                        }
                      >
                        <option value="matchSource">Match source</option>
                        <option value={48000}>48 kHz</option>
                        {!isWebm && <option value={44100}>44.1 kHz</option>}
                      </Select>
                    </Row>
                    <Row label="Channels">
                      <Select
                        aria-label="Channels"
                        className="flex-1"
                        disabled={channelsLockedStereo}
                        title={
                          channelsLockedStereo
                            ? "Mixed tracks are always stereo"
                            : undefined
                        }
                        value={
                          channelsLockedStereo
                            ? 2
                            : audioTracksConfig.channels === "matchSource"
                              ? "matchSource"
                              : audioTracksConfig.channels.custom
                        }
                        onChange={(e) =>
                          updateAudio({
                            channels:
                              e.target.value === "matchSource"
                                ? "matchSource"
                                : { custom: Number(e.target.value) },
                          })
                        }
                      >
                        <option value="matchSource">Match source</option>
                        <option value={2}>Stereo</option>
                        <option value={1}>Mono</option>
                      </Select>
                    </Row>
                  </div>
                </details>
              )}
            </>
          )}
        </section>
      </div>

      <section
        aria-label="Export"
        className="shrink-0 px-4 py-3 bg-panel space-y-2.5"
      >
        <div>
          {blocked ? (
            <div className={estimating ? "opacity-50" : ""}>
              <SizeAdvice
                media={media}
                estimate={blocked}
                targetMb={blocked.targetBytes != null ? blocked.targetBytes / 1e6 : fit.targetMb}
                disabled={estimating}
                onApplyFix={onApplyFix}
              />
              {higherLimit != null && (
                <Button
                  className="mt-2 w-full"
                  disabled={estimating}
                  onClick={() => updateFit({ targetMb: higherLimit })}
                >
                  Use {higherLimit} MB with these settings
                </Button>
              )}
            </div>
          ) : (
            <div className="flex items-baseline gap-2 min-h-6" title={estimateTitle}>
              {isGif && media ? (
                <>
                  <span className="text-readout font-medium">
                    {fitTargetMb === null ? "Size varies" : `Up to ${fitTargetMb} MB`}
                  </span>
                  {fitTargetMb !== null && (
                    <span className="text-ink-2">Auto-resizes if needed</span>
                  )}
                </>
              ) : sized ? (
                <span className={`text-readout font-medium ${estimating ? "opacity-50" : ""}`}>
                  {formatEstimatedSize(sized.estimatedBytes, sized.targetBytes != null)}
                </span>
              ) : (
                <span className="text-ink-2">
                  {estimating
                    ? "Estimating the size…"
                    : media
                      ? "No size estimate"
                      : "Open a clip to export"}
                </span>
              )}
            </div>
          )}
          {growthWarning && (
            <Notice tone="warn" className={estimating ? "opacity-50" : ""}>{growthWarning}</Notice>
          )}
          {outputDetails.length > 0 && (
            <div className="flex flex-wrap gap-x-3 text-ink-2">
              {outputDetails.map((detail) => (
                <span key={detail}>{detail}</span>
              ))}
            </div>
          )}
        </div>

        {estimateError && <Notice tone="error">{estimateError}</Notice>}

        <div className="space-y-1.5">
          <Row label="File name">
            <div className="relative flex-1 min-w-0">
              <input
                type="text"
                disabled={!media || exporting}
                value={outputFileStem}
                onChange={(e) => onOutputFileStemChange(e.target.value)}
                className="well w-full pl-2 pr-12"
                aria-label="File name"
                aria-invalid={fileNameMissing}
                aria-describedby={fileNameMissing ? "file-name-error" : undefined}
                title={outputFileStem}
              />
              <span className="absolute right-2 top-1.5 leading-4 text-ink-3 pointer-events-none">
                .{settings.container}
              </span>
            </div>
          </Row>
          {fileNameMissing && (
            <Notice tone="error"><span id="file-name-error">Enter a file name.</span></Notice>
          )}
          <Row label="Folder">
            <span
              className="flex-1 min-w-0 truncate"
              title={outputFolder || undefined}
            >
              {outputFolder
                ? fileNameFromPath(outputFolder.replace(/[/\\]+$/, "")) ||
                  outputFolder
                : "Same as the clip"}
            </span>
            <Button
              disabled={!media || exporting}
              onClick={onBrowseOutputFolder}
              title="Choose another folder"
            >
              Change
            </Button>
          </Row>
        </div>

        {!exporting && lastExportResult && (
          <div className="flex items-center gap-2">
            <Check aria-hidden="true" className="w-4 h-4 text-ok shrink-0" />
            <span className="flex-1 min-w-0" role="status">
              Saved {formatSizeUnderLimit(lastExportResult.sizeBytes)} in{" "}
              {formatDurationShort(lastExportResult.elapsedSeconds)}
              {lastExportResult.adjustmentNote && (
                <span className="block text-note text-ink-2">
                  {lastExportResult.adjustmentNote}
                </span>
              )}
            </span>
            <Button variant="quiet" onClick={onOpenLog}>
              Log
            </Button>
            <Button onClick={() => onRevealOutput(lastExportResult.outputPath)}>
              Open folder
            </Button>
          </div>
        )}

        {!exporting && lastExportError && (
          <div className="flex items-start gap-2">
            <Notice tone="error" className="flex-1 min-w-0 pt-1">
              {lastExportError.summary}
            </Notice>
            <Button onClick={onOpenLog}>View log</Button>
          </div>
        )}

        {exporting ? (
          <ExportingBar
            progress={exportProgress}
            maxAttempts={isGif ? 4 : 3}
            onCancel={onCancelExport}
          />
        ) : (
          <div className="flex items-center gap-2">
            {editingQueueItemId !== null ? (
              <Button
                className="h-9!"
                disabled={!canQueue}
                onClick={onUpdateQueueItem}
                title="Save these settings to the selected queue item"
              >
                Update in queue
              </Button>
            ) : (
              <Button
                className="h-9!"
                disabled={!canQueue}
                onClick={onAddToQueue}
                title="Export this later, together with other clips"
              >
                Add to queue
              </Button>
            )}
            <Button
              variant="primary"
              className="flex-1 h-9!"
              disabled={!canExport}
              title={exportBlocked ?? undefined}
              onClick={onStartExport}
            >
              Export
            </Button>
          </div>
        )}
      </section>
    </aside>
  );
}

/** The Export button turns into its own progress bar and fills up. */
function ExportingBar({
  progress,
  maxAttempts,
  onCancel,
}: {
  progress: ExportProgress | null;
  maxAttempts: number;
  onCancel: () => void;
}) {
  const percent = Math.max(0, Math.min(100, progress?.percent ?? 0));
  const label = `Exporting ${Math.round(percent)}%`;
  const details = [
    progress?.etaSeconds != null && formatTimeLeft(progress.etaSeconds, percent),
    progress?.speed != null && `${progress.speed.toFixed(1)}× speed`,
    progress && progress.passes > 1 && `Pass ${progress.pass} of ${progress.passes}`,
    progress && progress.attempt > 1 && `Attempt ${progress.attempt} of ${maxAttempts}`,
  ].filter((detail): detail is string => Boolean(detail));

  // The details go above the bar, so that Cancel is level with the buttons that
  // replace it. Below it, Change would end up under the pointer.
  return (
    <div className="space-y-1.5">
      <div className="min-h-4.5 flex gap-3 text-ink-2">
        {details.map((detail) => (
          <span key={detail}>{detail}</span>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <div
          role="progressbar"
          aria-label="Export"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          className="relative flex-1 h-9 rounded bg-control overflow-hidden font-semibold"
        >
          <span className="absolute inset-0 flex items-center justify-center text-ink">
            {label}
          </span>
          <span
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center bg-marker text-marker-ink transition-[clip-path] duration-150"
            style={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
          >
            {label}
          </span>
        </div>
        <Button className="h-9!" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Notes({ notes }: { notes: string[] }) {
  return notes.map((note) => (
    <p key={note} className="text-note text-ink-2">
      {note}
    </p>
  ));
}

function SizeAdvice({
  media,
  estimate,
  targetMb,
  disabled,
  onApplyFix,
}: {
  media: MediaInfo | null;
  estimate: ExportEstimate;
  targetMb: number;
  disabled: boolean;
  onApplyFix: (fix: ViabilityFix) => void;
}) {
  const { message, hint } = describeSizeWarning(estimate, targetMb, media);
  return (
    <div className="space-y-2">
      <Notice tone={estimate.viability === "red" ? "error" : "warn"}>
        <p>{message}</p>
        {hint && <p>{hint}</p>}
      </Notice>
      {estimate.fixes.length > 0 && (
        <div className="space-y-1">
          {estimate.fixes.map((fix) => {
            const { action, tradeOff } = describeFix(fix, estimate);
            return (
              <Button
                key={action}
                className="w-full h-auto! min-h-7 py-1 justify-between! gap-3!"
                disabled={disabled}
                onClick={() => onApplyFix(fix)}
              >
                <span>{action}</span>
                <span className="min-w-0 whitespace-normal text-right text-note text-ink-2">
                  {tradeOff}
                </span>
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
