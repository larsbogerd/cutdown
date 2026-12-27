import { useEffect, useMemo, useState } from "react";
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
  cropToDisplayDimensions,
  describeAutoBitrate,
  describeFix,
  describeSizeWarning,
  FILE_TYPES,
  fileNameFromPath,
  fileTypeLabel,
  formatBitrate,
  formatBytes,
  formatBytesMax,
  formatBytesRange,
  formatDurationShort,
  formatFps,
  formatMbps,
  formatSizeUnderLimit,
  formatTimeLeft,
  isHardwareEncoder,
  isOverSizeLimit,
  matchSourceFormat,
  rationalToNumber,
  resolveSelectedAudioIndices,
  shortEncoderLabel,
  snapEvenFloor,
  snapEvenRound,
  sourceFormat,
  staysWithinSource,
} from "../lib/format";
import {
  customBitrate,
  rememberedRate,
  replacedLimitMb,
  type RateMemory,
} from "../lib/rateMemory";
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
  estimate: ExportEstimate | null;
  estimateError: string | null;
  estimating: boolean;
  capabilities: HardwareCapabilities | null;
  formatNote: string | null;
  capabilitiesProbing: boolean;
  ffmpegAvailable: boolean;
  builtInPresets: Preset[];
  customPresets: Preset[];
  activePreset: PresetSelection | null;
  outputFileStem: string;
  outputFolder: string;
  aspectRatioLocked: boolean;
  soloAudioTrackIndex: number | null;
  exporting: boolean;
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
  onSavePreset: (name: string) => void;
  onDeletePreset: (name: string) => void;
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

const QUALITY_STOPS: Array<{ id: QualityStop; label: string }> = [
  { id: "matchSource", label: "Match source" },
  { id: "low", label: "Low" },
  { id: "balanced", label: "Balanced" },
  { id: "high", label: "High" },
  { id: "nearLossless", label: "Near-lossless" },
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

const HDR_OPTIONS: Array<{ id: HdrHandling; label: string }> = [
  { id: "matchSource", label: "Match source" },
  { id: "preserveHdr", label: "Keep HDR" },
  { id: "toneMapSdr", label: "Convert to SDR" },
];

const RATE_MODES = [
  { id: "quality", label: "Quality" },
  { id: "fitToSize", label: "Fit to size" },
] as const;

const SLIDER_KEYS = [
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
];

// The slider is logarithmic: 1 to 2 Mbps matters as much as 20 to 40.
const MIN_MBPS = 0.5;
const MAX_MBPS = 100;
const mbpsToSlider = (mbps: number) =>
  (Math.log(Math.max(MIN_MBPS, Math.min(MAX_MBPS, mbps)) / MIN_MBPS) /
    Math.log(MAX_MBPS / MIN_MBPS)) *
  100;
const sliderToMbps = (position: number) => {
  const mbps = MIN_MBPS * (MAX_MBPS / MIN_MBPS) ** (position / 100);
  return Number(mbps.toPrecision(2));
};

export function ExportInspector({
  media,
  settings,
  rateMemory,
  estimate,
  estimateError,
  estimating,
  capabilities,
  formatNote,
  capabilitiesProbing,
  ffmpegAvailable,
  builtInPresets,
  customPresets,
  activePreset,
  outputFileStem,
  outputFolder,
  aspectRatioLocked,
  soloAudioTrackIndex,
  exporting,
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
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetDraftName, setPresetDraftName] = useState("");
  const [customFpsSelected, setCustomFpsSelected] = useState(false);
  const [customSizeSelected, setCustomSizeSelected] = useState(false);
  const [bitrateDragging, setBitrateDragging] = useState(false);

  useEffect(() => {
    if (!bitrateDragging) return;
    const events = ["pointerup", "pointercancel", "keyup", "blur"] as const;
    const stop = () => setBitrateDragging(false);
    for (const event of events) window.addEventListener(event, stop);
    return () => {
      for (const event of events) window.removeEventListener(event, stop);
      onEditDrag(false);
    };
  }, [bitrateDragging, onEditDrag]);
  // Start before the first change arrives, so that the drag includes it.
  const startBitrateDrag = () => {
    onEditDrag(true);
    setBitrateDragging(true);
  };

  const presetGroups = [
    { label: "Built in", builtIn: true, presets: builtInPresets },
    { label: "Yours", builtIn: false, presets: customPresets },
  ];
  const activePresetName = activePreset?.name;
  const unavailable = (candidate: ExportSettings) =>
    codecUnavailableReason(candidate, capabilities, media);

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

  const toggleMute = () => {
    if (audioMuted) {
      onSettingsChange({
        ...settings,
        audio: {
          tracks: {
            audioIndices: [],
            trackMode: "first",
            mixDown: true,
            sampleRate: "matchSource",
            channels: "matchSource",
            bitrateKbps: null,
          },
        },
      });
    } else {
      onSettingsChange({ ...settings, audio: "mute" });
    }
  };

  const channelsLockedStereo = Boolean(
    audioTracksConfig?.mixDown && selectedTrackIndices.length > 1
  );

  // WebM audio is Opus, which has no 44.1 kHz.
  const isWebm = settings.container === "webm";

  const isRedBlocked = isOverSizeLimit(settings, estimate);
  const formatUnavailable = !!unavailable(settings);

  const canExport =
    Boolean(media) &&
    ffmpegAvailable &&
    !exporting &&
    !isRedBlocked &&
    !formatUnavailable &&
    Boolean(buildOutputFileName(outputFileStem, settings.container));

  const fitTargetMb =
    "fitToSize" in settings.rateControl
      ? settings.rateControl.fitToSize.targetMb
      : null;

  // ProRes ignores every rate control.
  const customKbps =
    settings.codec !== "proRes" && "targetBitrate" in settings.rateControl
      ? settings.rateControl.targetBitrate.videoKbps
      : null;
  const replacedMb = replacedLimitMb(rateMemory, settings.rateControl);
  const notes = (estimate?.notes ?? [])
    .filter((note) => note !== matched.note)
    .map((note) => (
      <p key={note} className="text-note text-ink-2">
        {note}
      </p>
    ));

  const estimateTitle =
    estimate?.estimatedBytesMin != null && estimate.estimatedBytesMax != null
      ? `Typical ~${formatBytes(estimate.estimatedBytes)} (range ${formatBytesRange(
          estimate.estimatedBytesMin,
          estimate.estimatedBytesMax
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
    if (settings.resolution === "matchSource") return "custom";
    const { width, height } = settings.resolution.custom;
    for (const p of RESOLUTION_PRESETS) {
      const expectedW = Math.max(16, snapEvenRound(p.height * activeAspectRatio));
      if (height === p.height && Math.abs(width - expectedW) <= 2) {
        return p.id;
      }
    }
    return "custom";
  }, [settings.resolution, activeAspectRatio]);

  // Determine which FPS preset matches current custom fps
  const matchedFpsPresetId = useMemo(() => {
    if (settings.fps === "matchSource") return null;
    const val = rationalToNumber(settings.fps.custom);
    for (const f of FPS_PRESETS) {
      if (Math.abs(val - rationalToNumber(f.rational)) < 0.005) {
        return f.id;
      }
    }
    return null;
  }, [settings.fps]);

  const activeFpsSelectValue =
    customFpsSelected || matchedFpsPresetId === null
      ? "custom"
      : matchedFpsPresetId;

  const audioCount = media?.audioTracks.length ?? 0;
  const outputSize = estimate?.dimensions ?? activeSourceDisplay;
  const outputDetails = media
    ? [
        `${outputSize.width}×${outputSize.height}`,
        formatFps(estimate?.fps ?? media.video.rFrameRate),
        codecDisplayName(settings.codec),
        audioCount > 0 &&
          (audioMuted || selectedTrackIndices.length === 0
            ? "No audio"
            : audioCount === 1
              ? "With audio"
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

  const updateFit = (patch: { targetMb?: number; maxQuality?: boolean }) => {
    if (!("fitToSize" in settings.rateControl)) return;
    setRate({ fitToSize: { ...settings.rateControl.fitToSize, ...patch } });
  };

  const updateBitrate = (mbps: number) =>
    setRate({ targetBitrate: { videoKbps: Math.max(100, Math.round(mbps * 1000)) } });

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
    const preset = RESOLUTION_PRESETS.find((p) => p.id === id);
    if (preset) {
      onCustomResolutionCommit(widthForHeight(preset.height), preset.height, false);
    } else if (settings.resolution === "matchSource") {
      onCustomResolutionCommit(
        Math.max(16, snapEvenFloor(activeSourceW)),
        Math.max(16, snapEvenFloor(activeSourceH)),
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
          fps: { custom: media?.video.rFrameRate ?? { num: 60, den: 1 } },
        });
      }
      return;
    }
    const preset = FPS_PRESETS.find((f) => f.id === id);
    if (!preset) return;
    setCustomFpsSelected(false);
    onSettingsChange({ ...settings, fps: { custom: preset.rational } });
  };

  // Hardware encoders overshoot tight limits and can't cap their quality mode, so
  // the planner may pick the CPU. VP9 always uses it, whatever the size.
  const hardwareUnused =
    settings.hardwareAcceleration &&
    settings.codec !== "vp9" &&
    estimate !== null &&
    !isHardwareEncoder(estimate.encoder);

  return (
    <aside className="w-[360px] shrink-0 ml-0.5 flex flex-col gap-0.5 min-h-0">
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-0.5">
        <section className="px-4 py-2.5 bg-panel space-y-2">
          <Row label="Preset">
            <Select
              aria-label="Preset"
              className="flex-1"
              value={
                activePreset ? presetKey(activePreset.name, activePreset.builtIn) : ""
              }
              onChange={(e) => {
                for (const { presets, builtIn } of presetGroups) {
                  const found = presets.find(
                    (p) => presetKey(p.name, builtIn) === e.target.value
                  );
                  if (found) return onSelectPreset(found, builtIn);
                }
              }}
            >
              {!activePreset && <option value="">Custom settings</option>}
              {presetGroups.map(({ label, builtIn, presets }) => presets.length > 0 && (
                <optgroup key={label} label={label}>
                  {presets.map((p) => {
                    // Keep saved presets editable even if the encoder is gone.
                    const candidate = { ...p.settings, audio: settings.audio };
                    const reason = builtIn
                      ? unavailable(
                          matchSourceFormat(candidate, media, capabilities).settings
                        )
                      : null;
                    return (
                      <option
                        key={p.name}
                        value={presetKey(p.name, builtIn)}
                        disabled={!!reason}
                      >
                        {p.name}{reason && ` (${reason})`}
                      </option>
                    );
                  })}
                </optgroup>
              ))}
            </Select>
            {!activePreset?.builtIn && activePresetName && (
              <IconButton
                label={`Delete preset "${activePresetName}"`}
                variant="danger"
                onClick={() => onDeletePreset(activePresetName)}
              >
                <Trash2 className="w-4 h-4" />
              </IconButton>
            )}
            <IconButton
              label="Save these settings as a preset"
              pressed={savingPreset}
              onClick={() => {
                setPresetDraftName(
                  activePresetName ? `${activePresetName} copy` : ""
                );
                setSavingPreset((v) => !v);
              }}
            >
              <BookmarkPlus className="w-4 h-4" />
            </IconButton>
          </Row>

          {savingPreset && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = presetDraftName.trim();
                if (!trimmed) return;
                onSavePreset(trimmed);
                setSavingPreset(false);
                setPresetDraftName("");
              }}
              className="flex items-center gap-1.5"
            >
              <input
                type="text"
                autoFocus
                aria-label="Preset name"
                placeholder="Preset name"
                value={presetDraftName}
                onChange={(e) => setPresetDraftName(e.target.value)}
                className="well flex-1 min-w-0 px-2"
              />
              <Button type="submit" disabled={!presetDraftName.trim()}>
                Save
              </Button>
              <IconButton label="Cancel" onClick={() => setSavingPreset(false)}>
                <X className="w-4 h-4" />
              </IconButton>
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
              <p className="text-note text-ink-2">
                {fitTargetMb !== null
                  ? `ProRes ignores the ${fitTargetMb} MB limit. Choose another codec to restore it.`
                  : "The profile sets the size."}
              </p>
            </>
          ) : (
            <>
              <Segments
                label="How to set the file size"
                value={fitTargetMb === null ? "quality" : "fitToSize"}
                options={RATE_MODES}
                onChange={(mode) => {
                  // A custom bitrate already shows as Quality.
                  if (mode === "fitToSize" ? fitTargetMb === null : fitTargetMb !== null) {
                    setRate(rememberedRate(rateMemory, mode));
                  }
                }}
              />

              {fitTargetMb === null && (
                <>
                  <Row label="Quality">
                    <Select
                      aria-label="Quality"
                      className="flex-1"
                      value={
                        "quality" in settings.rateControl
                          ? settings.rateControl.quality
                          : "custom"
                      }
                      onChange={(e) =>
                        setRate({ quality: e.target.value as QualityStop })
                      }
                    >
                      {customKbps !== null && (
                        <option value="custom">
                          Custom ({formatMbps(customKbps * 1000)})
                        </option>
                      )}
                      {QUALITY_STOPS.map((stop) => (
                        <option key={stop.id} value={stop.id}>
                          {stop.label}
                        </option>
                      ))}
                    </Select>
                  </Row>
                  {"quality" in settings.rateControl &&
                    settings.rateControl.quality === "matchSource" &&
                    staysWithinSource(media, estimate) && (
                      <p className="text-note text-ink-2">
                        Stays within the original&apos;s size.
                      </p>
                    )}
                </>
              )}

              {"fitToSize" in settings.rateControl && (
                <>
                  <Row label="Maximum size">
                    <NumberField
                      min={0.1}
                      allowDecimal
                      unit="MB"
                      value={settings.rateControl.fitToSize.targetMb}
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
                      {COMMON_SIZES_MB.map((mb) => (
                        <option key={mb} value={mb}>
                          {mb} MB
                        </option>
                      ))}
                    </Select>
                  </Row>

                  <CheckField
                    label="Best quality, slower export"
                    hint="Uses the CPU. Helps at tight limits."
                    checked={settings.rateControl.fitToSize.maxQuality}
                    onChange={(maxQuality) => updateFit({ maxQuality })}
                  />

                  {media && estimate && !estimating && (
                    <SizeAdvice
                      estimate={estimate}
                      targetMb={settings.rateControl.fitToSize.targetMb}
                      onApplyFix={onApplyFix}
                    />
                  )}
                </>
              )}
            </>
          )}

          {customKbps === null && notes}
        </section>

        <section className="px-4 py-2.5 bg-panel space-y-2">
          <SectionTitle>Video</SectionTitle>

          <Row label="File type">
            <Select
              aria-label="File type"
              className="flex-1"
              value={formatPending ? "matchSource" : settings.container}
              onChange={(e) => {
                const container = e.target.value as ContainerFormat;
                onSettingsChange(
                  applyContainerChange(settings, container, capabilities, media)
                );
              }}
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
          {(matched.note ?? formatNote) && (
            <p role="status" className="text-note text-ink-2">
              {matched.note ?? formatNote}
            </p>
          )}

          <Row label="Resolution">
            <Select
              aria-label="Resolution"
              className="flex-1"
              value={
                settings.resolution === "matchSource"
                  ? "matchSource"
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
              {RESOLUTION_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}, {widthForHeight(p.height)}×{p.height}
                </option>
              ))}
              <option value="custom">Custom</option>
            </Select>
          </Row>

          {settings.resolution !== "matchSource" && (
            <Row label="">
              <NumberField
                min={16}
                step={2}
                value={settings.resolution.custom.width}
                onCommit={(raw) => {
                  if (settings.resolution === "matchSource") return;
                  const width = Math.max(16, snapEvenRound(raw));
                  if (aspectRatioLocked) {
                    onCustomResolutionCommit(width, heightForWidth(width), false);
                  } else {
                    onCustomResolutionCommit(
                      width,
                      settings.resolution.custom.height,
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
                value={settings.resolution.custom.height}
                onCommit={(raw) => {
                  if (settings.resolution === "matchSource") return;
                  const height = Math.max(16, snapEvenRound(raw));
                  if (aspectRatioLocked) {
                    onCustomResolutionCommit(widthForHeight(height), height, false);
                  } else {
                    onCustomResolutionCommit(
                      settings.resolution.custom.width,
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
              <option value="matchSource">
                Match source
                {media ? ` (${formatFps(media.video.rFrameRate)})` : ""}
              </option>
              {FPS_PRESETS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
              <option value="custom">Custom</option>
            </Select>
            {settings.fps !== "matchSource" && activeFpsSelectValue === "custom" && (
              <NumberField
                min={1}
                max={240}
                allowDecimal
                unit="fps"
                value={rationalToNumber(settings.fps.custom) || 30}
                formatValue={(v) => String(Number(v.toFixed(3)))}
                onCommit={(fpsVal) => {
                  const clamped = Math.max(1, Math.min(240, fpsVal));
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

          {media?.video.isVfr && settings.fps === "matchSource" && (
            <p className="text-note text-ink-2">
              This clip&apos;s frame rate varies. The export uses a steady one.
            </p>
          )}

          {settings.codec !== "proRes" && (
            <Row label="Bitrate">
              <Select
                aria-label="Bitrate"
                className="flex-1"
                value={customKbps === null ? "auto" : "custom"}
                onChange={(e) =>
                  setRate(
                    e.target.value === "auto"
                      ? rememberedRate(rateMemory, rateMemory.auto)
                      : customBitrate(rateMemory, estimate, media)
                  )
                }
              >
                <option value="auto">
                  {customKbps === null ? describeAutoBitrate(estimate) : "Auto"}
                </option>
                <option value="custom">Custom</option>
              </Select>
              {customKbps !== null && (
                <NumberField
                  min={0.2}
                  max={200}
                  step={0.5}
                  allowDecimal
                  unit="Mbps"
                  value={customKbps / 1000}
                  formatValue={(v) => String(Number(v.toFixed(2)))}
                  onCommit={updateBitrate}
                  className="w-24 shrink-0"
                  aria-label="Video bitrate"
                />
              )}
            </Row>
          )}

          {customKbps !== null && (
            <>
              <Row label="">
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  aria-label="Video bitrate slider"
                  aria-valuetext={`${customKbps / 1000} Mbps`}
                  value={mbpsToSlider(customKbps / 1000)}
                  onPointerDown={startBitrateDrag}
                  onKeyDown={(e) => {
                    if (!SLIDER_KEYS.includes(e.key)) return;
                    // The arrow keys would also step through the clip's frames.
                    e.stopPropagation();
                    startBitrateDrag();
                  }}
                  onChange={(e) =>
                    updateBitrate(sliderToMbps(Number(e.target.value)))
                  }
                  className="slider flex-1 min-w-0"
                />
              </Row>
              {replacedMb !== null && (
                <p className="text-note text-ink-2">
                  Replaces the {replacedMb} MB limit.
                </p>
              )}
              {media && estimate?.viability === "amber" && (
                <Notice tone="warn">This may look soft.</Notice>
              )}
              {notes}
            </>
          )}

          {media?.video.isHdr && (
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

          <div className="min-h-7 flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 whitespace-nowrap cursor-pointer">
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
              className="min-w-0 truncate text-ink-2"
              title={estimate?.encoder ?? undefined}
            >
              {capabilitiesProbing
                ? "Checking…"
                : hardwareUnused
                  ? "Using CPU for this size"
                  : estimate
                    ? shortEncoderLabel(estimate.encoder)
                    : null}
            </span>
          </div>
        </section>

        <section className="flex-1 px-4 py-2.5 bg-panel space-y-2">
          <SectionTitle
            action={
              audioCount > 0 && (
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

          {!media || audioCount === 0 ? (
            <p className="text-ink-2">
              {media
                ? "This clip has no audio."
                : "Open a clip to choose its audio tracks."}
            </p>
          ) : audioMuted ? (
            <p className="text-ink-2">The export will have no audio.</p>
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
          <div
            className="flex items-baseline gap-2 min-h-6"
            title={estimateTitle}
          >
            {isRedBlocked ? (
              <Notice tone="error" className="font-medium">
                Can&apos;t fit in {fitTargetMb} MB
              </Notice>
            ) : estimate ? (
              <>
                <span className="text-readout font-medium">
                  {estimate.estimatedBytesMax != null
                    ? formatBytesMax(estimate.estimatedBytesMax)
                    : fitTargetMb !== null && settings.codec !== "proRes"
                      ? `~${formatSizeUnderLimit(estimate.estimatedBytes)}`
                      : `~${formatBytes(estimate.estimatedBytes)}`}
                </span>
                <span className="text-ink-2">
                  {estimate.estimatedBytesMax != null
                    ? "usually smaller"
                    : fitTargetMb !== null && settings.codec !== "proRes"
                      ? `of ${fitTargetMb} MB`
                      : "estimated"}
                </span>
              </>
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
                title={outputFileStem}
              />
              <span className="absolute right-2 top-1.5 leading-4 text-ink-3 pointer-events-none">
                .{settings.container}
              </span>
            </div>
          </Row>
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
          <ExportingBar progress={exportProgress} onCancel={onCancelExport} />
        ) : (
          <div className="flex items-center gap-2">
            {editingQueueItemId !== null ? (
              <Button
                className="h-9!"
                disabled={!media || isRedBlocked || formatUnavailable}
                onClick={onUpdateQueueItem}
                title="Save these settings to the selected queue item"
              >
                Update in queue
              </Button>
            ) : (
              <Button
                className="h-9!"
                disabled={!media || isRedBlocked || formatUnavailable}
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
  onCancel,
}: {
  progress: ExportProgress | null;
  onCancel: () => void;
}) {
  const percent = Math.max(0, Math.min(100, progress?.percent ?? 0));
  const label = `Exporting ${Math.round(percent)}%`;
  const details = [
    progress?.etaSeconds != null && formatTimeLeft(progress.etaSeconds),
    progress?.speed != null && `${progress.speed.toFixed(1)}× speed`,
    progress && progress.passes > 1 && `Pass ${progress.pass} of ${progress.passes}`,
    progress && progress.attempt > 1 && `Attempt ${progress.attempt} of 3`,
  ].filter((detail): detail is string => Boolean(detail));

  return (
    <div className="space-y-1.5">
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
      <div className="min-h-4.5 flex gap-3 text-ink-2">
        {details.map((detail) => (
          <span key={detail}>{detail}</span>
        ))}
      </div>
    </div>
  );
}

function SizeAdvice({
  estimate,
  targetMb,
  onApplyFix,
}: {
  estimate: ExportEstimate;
  targetMb: number;
  onApplyFix: (fix: ViabilityFix) => void;
}) {
  if (estimate.viability === "green") {
    return (
      <p className="text-ink-2">
        Looks sharp
        {estimate.videoBps ? ` at about ${formatBitrate(estimate.videoBps)}` : ""}.
      </p>
    );
  }

  const { message, hint } = describeSizeWarning(estimate, targetMb);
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
