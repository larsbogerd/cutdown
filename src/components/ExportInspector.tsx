import { useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderOpen,
  Headphones,
  ListPlus,
  Loader2,
  RotateCcw,
  Terminal,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import type {
  ContainerFormat,
  CutdownError,
  ExportEstimate,
  ExportProgress,
  ExportResult,
  ExportSettings,
  HdrHandling,
  MediaInfo,
  Preset,
  ProResProfile,
  QualityStop,
  ViabilitySuggestion,
  VideoCodec,
} from "../types/ipc";
import {
  applyCodecChange,
  formatBitrate,
  formatBytes,
  formatDurationCompactClock,
  formatDurationShort,
  formatFps,
  friendlyEncoderLabel,
  isHardwareEncoder,
  resolveSelectedAudioIndices,
  snapEvenFloor,
  suggestionLabel,
} from "../lib/format";
import { NumberField } from "./NumberField";

interface ExportInspectorProps {
  media: MediaInfo | null;
  settings: ExportSettings;
  estimate: ExportEstimate | null;
  estimateError: string | null;
  estimating: boolean;
  capabilitiesProbing: boolean;
  ffmpegAvailable: boolean;
  builtInPresets: Preset[];
  customPresets: Preset[];
  activePresetName: string | null;
  outputFileName: string;
  outputFolder: string;
  soloAudioTrackIndex: number | null;
  exporting: boolean;
  exportProgress: ExportProgress | null;
  lastExportResult: ExportResult | null;
  lastExportError: CutdownError | null;
  editingQueueItemId: number | null;
  onSettingsChange: (next: ExportSettings) => void;
  onSelectPreset: (preset: Preset) => void;
  onSavePreset: (name: string) => void;
  onDeletePreset: (name: string) => void;
  onApplySuggestion: (suggestion: ViabilitySuggestion) => void;
  onToggleSoloAudio: (audioIndex: number) => void;
  onOutputFileNameChange: (name: string) => void;
  onBrowseOutputFolder: () => void;
  onStartExport: () => void;
  onCancelExport: () => void;
  onAddToQueue: () => void;
  onUpdateQueueItem: () => void;
  onRevealOutput: (path: string) => void;
  onOpenLog: () => void;
}

const RESOLUTION_PRESETS = [
  { label: "2160p", width: 3840, height: 2160 },
  { label: "1440p", width: 2560, height: 1440 },
  { label: "1080p", width: 1920, height: 1080 },
  { label: "720p", width: 1280, height: 720 },
  { label: "480p", width: 854, height: 480 },
];

const FPS_PRESETS = [
  { label: "120", num: 120, den: 1 },
  { label: "60", num: 60, den: 1 },
  { label: "30", num: 30, den: 1 },
  { label: "24", num: 24, den: 1 },
];

const QUALITY_STOPS: Array<{ id: QualityStop; label: string }> = [
  { id: "low", label: "Low" },
  { id: "balanced", label: "Balanced" },
  { id: "high", label: "High" },
  { id: "nearLossless", label: "Near-lossless" },
];

const PRORES_PROFILES: Array<{ id: ProResProfile; label: string }> = [
  { id: "proxy", label: "Proxy" },
  { id: "lt", label: "LT" },
  { id: "standard", label: "422" },
  { id: "hq", label: "422 HQ" },
];

const FIT_MB_CHIPS = [10, 25, 50, 100];

export function ExportInspector({
  media,
  settings,
  estimate,
  estimateError,
  estimating,
  capabilitiesProbing,
  ffmpegAvailable,
  builtInPresets,
  customPresets,
  activePresetName,
  outputFileName,
  outputFolder,
  soloAudioTrackIndex,
  exporting,
  exportProgress,
  lastExportResult,
  lastExportError,
  editingQueueItemId,
  onSettingsChange,
  onSelectPreset,
  onSavePreset,
  onDeletePreset,
  onApplySuggestion,
  onToggleSoloAudio,
  onOutputFileNameChange,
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
  const [showAdvancedAudio, setShowAdvancedAudio] = useState(false);

  const isCustomPresetActive = useMemo(
    () =>
      activePresetName !== null &&
      customPresets.some((p) => p.name === activePresetName),
    [activePresetName, customPresets]
  );

  const handleMatchAllSource = () => {
    const nextAudio =
      settings.audio === "mute"
        ? "mute"
        : {
            tracks: {
              ...settings.audio.tracks,
              sampleRate: "matchSource" as const,
              channels: "matchSource" as const,
            },
          };
    onSettingsChange({
      ...settings,
      resolution: "matchSource",
      fps: "matchSource",
      hdrHandling: "matchSource",
      audio: nextAudio,
    });
  };

  // Resolved dimensions display when Resolution is Match Source
  const matchedResolutionLabel = useMemo(() => {
    if (settings.crop) {
      return `${settings.crop.width} × ${settings.crop.height} (cropped)`;
    }
    if (media) {
      return `${media.video.displayWidth} × ${media.video.displayHeight}`;
    }
    return "Source dimensions";
  }, [media, settings.crop]);

  const matchedFpsLabel = media ? formatFps(media.video.rFrameRate) : "Source fps";

  const rateMode: "quality" | "fitToSize" | "targetBitrate" =
    "fitToSize" in settings.rateControl
      ? "fitToSize"
      : "targetBitrate" in settings.rateControl
        ? "targetBitrate"
        : "quality";

  const handleRateModeSwitch = (mode: "quality" | "fitToSize" | "targetBitrate") => {
    if (mode === rateMode) return;
    if (mode === "quality") {
      onSettingsChange({ ...settings, rateControl: { quality: "high" } });
    } else if (mode === "fitToSize") {
      onSettingsChange({
        ...settings,
        rateControl: { fitToSize: { targetMb: 50, maxQuality: false } },
      });
    } else {
      const defaultKbps = estimate?.videoBps
        ? Math.max(500, Math.round(estimate.videoBps / 1000))
        : 8000;
      onSettingsChange({
        ...settings,
        rateControl: { targetBitrate: { videoKbps: defaultKbps } },
      });
    }
  };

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

  const isRedBlocked =
    settings.codec !== "proRes" &&
    "fitToSize" in settings.rateControl &&
    estimate?.viability === "red";

  const canExport =
    Boolean(media) &&
    ffmpegAvailable &&
    !exporting &&
    !isRedBlocked &&
    outputFileName.trim().length > 0;

  const isHardware = estimate?.encoder
    ? isHardwareEncoder(estimate.encoder)
    : settings.hardwareAcceleration;

  const fitTargetMb =
    "fitToSize" in settings.rateControl
      ? settings.rateControl.fitToSize.targetMb
      : null;

  return (
    <aside className="w-[360px] shrink-0 bg-[#202023] border-l border-[#34343B] flex flex-col min-h-0">
      {/* Scrollable Inspector Sections */}
      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#34343B]">
        {/* 1. Presets Bar */}
        <div className="p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[#ECECEF]">Preset</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setPresetDraftName(activePresetName ? `${activePresetName} copy` : "");
                  setSavingPreset((v) => !v);
                }}
                className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-1 transition-colors cursor-pointer"
                title="Save current settings as a custom preset"
              >
                <BookmarkPlus className="w-3 h-3" />
                <span>Save preset</span>
              </button>
              {isCustomPresetActive && activePresetName && (
                <button
                  type="button"
                  onClick={() => onDeletePreset(activePresetName)}
                  className="h-6 w-6 rounded bg-[#2A2A2F] hover:bg-[#E5484D]/20 border border-[#34343B] hover:border-[#E5484D]/40 text-[#9C9CA6] hover:text-[#E5484D] flex items-center justify-center transition-colors cursor-pointer"
                  title={`Delete preset "${activePresetName}"`}
                  aria-label="Delete custom preset"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <select
            value={activePresetName ?? "__custom__"}
            onChange={(e) => {
              const name = e.target.value;
              const found =
                builtInPresets.find((p) => p.name === name) ??
                customPresets.find((p) => p.name === name);
              if (found) onSelectPreset(found);
            }}
            className="w-full h-7.5 px-2 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] text-[12px] cursor-pointer"
          >
            {activePresetName === null && (
              <option value="__custom__">Custom settings</option>
            )}
            <optgroup label="Built-in presets">
              {builtInPresets.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </optgroup>
            {customPresets.length > 0 && (
              <optgroup label="Custom presets">
                {customPresets.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>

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
              className="flex items-center gap-1.5 pt-1"
            >
              <input
                type="text"
                autoFocus
                placeholder="Preset name…"
                value={presetDraftName}
                onChange={(e) => setPresetDraftName(e.target.value)}
                className="flex-1 h-7 px-2 rounded bg-[#18181A] border border-[#2D8CFF] text-[#ECECEF] text-[12px]"
              />
              <button
                type="submit"
                className="h-7 px-2.5 rounded bg-[#2D8CFF] hover:bg-[#3E97FF] text-white text-[11.5px] font-medium cursor-pointer"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => setSavingPreset(false)}
                className="h-7 w-7 rounded bg-[#2A2A2F] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer"
                aria-label="Cancel"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </form>
          )}
        </div>

        {/* 2. Video Section */}
        <div className="p-3 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[#ECECEF]">Video</span>
            <button
              type="button"
              onClick={handleMatchAllSource}
              className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-1 transition-colors cursor-pointer"
              title="Reset resolution, frame rate, color, and audio specs to Match source"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Match source</span>
            </button>
          </div>

          {/* Codec segmented tabs */}
          <div className="space-y-1">
            <span className="text-[11px] text-[#9C9CA6]">Codec</span>
            <div className="grid grid-cols-4 gap-1 p-0.5 rounded bg-[#18181A] border border-[#34343B]">
              {(
                [
                  { id: "h264", label: "H.264" },
                  { id: "hevc", label: "HEVC" },
                  { id: "av1", label: "AV1" },
                  { id: "proRes", label: "ProRes" },
                ] as Array<{ id: VideoCodec; label: string }>
              ).map((c) => {
                const active = settings.codec === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() =>
                      onSettingsChange(applyCodecChange(settings, c.id))
                    }
                    className={`h-6.5 rounded text-[11.5px] font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-[#2A2A2F] text-[#ECECEF] shadow-sm border border-[#3E3E47]"
                        : "text-[#9C9CA6] hover:text-[#ECECEF]"
                    }`}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Container pills */}
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#9C9CA6]">Container</span>
            {settings.codec === "proRes" ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-[#6C6C76]">
                  Required for ProRes
                </span>
                <span className="px-2 py-0.5 rounded bg-[#2A2A2F] border border-[#34343B] text-[11px] font-mono text-[#ECECEF]">
                  MOV
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1">
                {(["mp4", "mkv"] as ContainerFormat[]).map((fmt) => {
                  const active = settings.container === fmt;
                  return (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() =>
                        onSettingsChange({ ...settings, container: fmt })
                      }
                      className={`h-6 px-2.5 rounded text-[11px] font-mono uppercase transition-colors cursor-pointer ${
                        active
                          ? "bg-[#2D8CFF] text-white font-medium"
                          : "bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] border border-[#34343B]"
                      }`}
                    >
                      {fmt}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Resolution + Match Source */}
          <div className="space-y-1.5 pt-0.5">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] text-[#ECECEF]">Resolution</span>
              <MatchSourceCheckbox
                checked={settings.resolution === "matchSource"}
                onChange={(checked) => {
                  if (checked) {
                    onSettingsChange({ ...settings, resolution: "matchSource" });
                  } else {
                    const w = settings.crop?.width ?? media?.video.displayWidth ?? 1920;
                    const h = settings.crop?.height ?? media?.video.displayHeight ?? 1080;
                    onSettingsChange({
                      ...settings,
                      resolution: {
                        custom: {
                          width: Math.max(2, snapEvenFloor(w)),
                          height: Math.max(2, snapEvenFloor(h)),
                        },
                      },
                    });
                  }
                }}
              />
            </div>

            {settings.resolution === "matchSource" ? (
              <div className="px-2 py-1 rounded bg-[#18181A] border border-[#34343B]/70 text-[11.5px] font-mono tabular-nums text-[#9C9CA6]">
                {matchedResolutionLabel}
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="grid grid-cols-5 gap-1">
                  {RESOLUTION_PRESETS.map((p) => {
                    const baseW = settings.crop?.width ?? media?.video.displayWidth ?? 1920;
                    const baseH = settings.crop?.height ?? media?.video.displayHeight ?? 1080;
                    const aspect = baseH > 0 ? baseW / baseH : 16 / 9;
                    const targetH = p.height;
                    const targetW = Math.max(2, snapEvenFloor(Math.round(targetH * aspect)));
                    const active =
                      settings.resolution !== "matchSource" &&
                      settings.resolution.custom.height === targetH &&
                      Math.abs(settings.resolution.custom.width - targetW) <= 2;
                    return (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() =>
                          onSettingsChange({
                            ...settings,
                            resolution: {
                              custom: { width: targetW, height: targetH },
                            },
                          })
                        }
                        title={`${targetW} × ${targetH}`}
                        className={`h-6 rounded text-[11px] font-mono tabular-nums transition-colors cursor-pointer ${
                          active
                            ? "bg-[#2D8CFF] text-white"
                            : "bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] border border-[#34343B]"
                        }`}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-1.5">
                  <NumberField
                    min={16}
                    value={settings.resolution.custom.width}
                    onCommit={(raw) => {
                      if (settings.resolution === "matchSource") return;
                      const val = Math.max(16, snapEvenFloor(raw));
                      onSettingsChange({
                        ...settings,
                        resolution: {
                          custom: { ...settings.resolution.custom, width: val },
                        },
                      });
                    }}
                    className="flex-1 h-7 px-2 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[12px]"
                    aria-label="Output width"
                  />
                  <span className="text-[#6C6C76] text-[11px]">×</span>
                  <NumberField
                    min={16}
                    value={settings.resolution.custom.height}
                    onCommit={(raw) => {
                      if (settings.resolution === "matchSource") return;
                      const val = Math.max(16, snapEvenFloor(raw));
                      onSettingsChange({
                        ...settings,
                        resolution: {
                          custom: { ...settings.resolution.custom, height: val },
                        },
                      });
                    }}
                    className="flex-1 h-7 px-2 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[12px]"
                    aria-label="Output height"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Frame Rate + Match Source */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] text-[#ECECEF]">Frame rate</span>
              <MatchSourceCheckbox
                checked={settings.fps === "matchSource"}
                onChange={(checked) => {
                  if (checked) {
                    onSettingsChange({ ...settings, fps: "matchSource" });
                  } else {
                    const srcFps = media?.video.rFrameRate ?? { num: 60, den: 1 };
                    onSettingsChange({
                      ...settings,
                      fps: { custom: srcFps },
                    });
                  }
                }}
              />
            </div>

            {settings.fps === "matchSource" ? (
              <div className="px-2 py-1 rounded bg-[#18181A] border border-[#34343B]/70 text-[11.5px] font-mono tabular-nums text-[#9C9CA6] flex items-center justify-between">
                <span>{matchedFpsLabel}</span>
                {media?.video.isVfr && (
                  <span className="font-sans text-[10.5px] text-[#E5A024]">
                    Normalized to CFR
                  </span>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-1">
                {FPS_PRESETS.map((f) => {
                  const active =
                    settings.fps !== "matchSource" &&
                    Math.round(settings.fps.custom.num / settings.fps.custom.den) ===
                      f.num;
                  return (
                    <button
                      key={f.label}
                      type="button"
                      onClick={() =>
                        onSettingsChange({
                          ...settings,
                          fps: { custom: { num: f.num, den: f.den } },
                        })
                      }
                      className={`h-6.5 rounded text-[11.5px] font-mono tabular-nums transition-colors cursor-pointer ${
                        active
                          ? "bg-[#2D8CFF] text-white"
                          : "bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] border border-[#34343B]"
                      }`}
                    >
                      {f.label} fps
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Color / HDR */}
          {media?.video.isHdr ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11.5px] text-[#ECECEF]">Color / HDR</span>
                <span className="text-[10.5px] text-[#7AB8FF]">HDR source</span>
              </div>
              <div className="grid grid-cols-3 gap-1 p-0.5 rounded bg-[#18181A] border border-[#34343B]">
                {(
                  [
                    { id: "matchSource", label: "Match source" },
                    { id: "toneMapSdr", label: "Tone-map SDR" },
                    { id: "preserveHdr", label: "Preserve HDR" },
                  ] as Array<{ id: HdrHandling; label: string }>
                ).map((opt) => {
                  const disabledOpt =
                    opt.id === "preserveHdr" && settings.codec === "h264";
                  const active = settings.hdrHandling === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={disabledOpt}
                      onClick={() =>
                        onSettingsChange({ ...settings, hdrHandling: opt.id })
                      }
                      className={`h-6.5 px-1 rounded text-[10.5px] font-medium transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                        active
                          ? "bg-[#2A2A2F] text-[#ECECEF] border border-[#3E3E47]"
                          : "text-[#9C9CA6] hover:text-[#ECECEF]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              {settings.codec === "h264" && (
                <p className="text-[11px] text-[#E5A024]">
                  8-bit H.264 cannot preserve HDR — tone-mapping to SDR BT.709 automatically.
                </p>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#9C9CA6]">Color</span>
              <span className="text-[#6C6C76]">SDR (Rec. 709)</span>
            </div>
          )}

          {/* Hardware Acceleration */}
          <div className="pt-1 border-t border-[#34343B]/60 space-y-1.5">
            <label className="flex items-center justify-between cursor-pointer">
              <span className="text-[11.5px] text-[#ECECEF]">
                Hardware acceleration
              </span>
              <input
                type="checkbox"
                checked={settings.hardwareAcceleration}
                onChange={(e) =>
                  onSettingsChange({
                    ...settings,
                    hardwareAcceleration: e.target.checked,
                  })
                }
                className="w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer"
              />
            </label>

            <div className="flex items-center justify-between gap-2 text-[11px]">
              {capabilitiesProbing ? (
                <span className="flex items-center gap-1.5 text-[#9C9CA6]">
                  <Loader2 className="w-3 h-3 animate-spin text-[#2D8CFF]" />
                  Probing hardware…
                </span>
              ) : estimate?.encoder ? (
                <>
                  <span
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium ${
                      isHardware
                        ? "bg-[#2D8CFF]/15 text-[#7AB8FF] border border-[#2D8CFF]/30"
                        : "bg-[#2A2A2F] text-[#9C9CA6] border border-[#34343B]"
                    }`}
                  >
                    {isHardware ? (
                      <Zap className="w-3 h-3" />
                    ) : (
                      <Cpu className="w-3 h-3" />
                    )}
                    {isHardware ? "Hardware accelerated" : "Software"}
                  </span>
                  <span className="text-[#9C9CA6] truncate">
                    {friendlyEncoderLabel(estimate.encoder)}
                  </span>
                </>
              ) : (
                <span className="text-[#6C6C76]">
                  {settings.hardwareAcceleration
                    ? "Hardware preferred when available"
                    : "Software encoding"}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 3. Rate Control (or ProRes Profile) */}
        <div className="p-3 space-y-3">
          {settings.codec === "proRes" ? (
            <>
              <span className="text-[12px] font-medium text-[#ECECEF] block">
                ProRes profile
              </span>
              <div className="grid grid-cols-4 gap-1 p-0.5 rounded bg-[#18181A] border border-[#34343B]">
                {PRORES_PROFILES.map((p) => {
                  const active = settings.proResProfile === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() =>
                        onSettingsChange({ ...settings, proResProfile: p.id })
                      }
                      className={`h-7 rounded text-[11.5px] font-medium transition-colors cursor-pointer ${
                        active
                          ? "bg-[#2A2A2F] text-[#ECECEF] border border-[#3E3E47]"
                          : "text-[#9C9CA6] hover:text-[#ECECEF]"
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-[#6C6C76]">
                ProRes uses intra-frame editing profiles instead of target bitrate or Fit to size.
              </p>
            </>
          ) : (
            <>
              <span className="text-[12px] font-medium text-[#ECECEF] block">
                Rate control
              </span>

              {/* 3-way mode tabs */}
              <div className="grid grid-cols-3 gap-1 p-0.5 rounded bg-[#18181A] border border-[#34343B]">
                {(
                  [
                    { id: "quality", label: "Quality" },
                    { id: "fitToSize", label: "Fit to size" },
                    { id: "targetBitrate", label: "Bitrate" },
                  ] as const
                ).map((tab) => {
                  const active = rateMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => handleRateModeSwitch(tab.id)}
                      className={`h-7 rounded text-[11.5px] font-medium transition-colors cursor-pointer ${
                        active
                          ? "bg-[#2A2A2F] text-[#ECECEF] border border-[#3E3E47]"
                          : "text-[#9C9CA6] hover:text-[#ECECEF]"
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Quality stops */}
              {"quality" in settings.rateControl && (
                <div className="grid grid-cols-4 gap-1">
                  {QUALITY_STOPS.map((stop) => {
                    const active =
                      "quality" in settings.rateControl &&
                      settings.rateControl.quality === stop.id;
                    return (
                      <button
                        key={stop.id}
                        type="button"
                        onClick={() =>
                          onSettingsChange({
                            ...settings,
                            rateControl: { quality: stop.id },
                          })
                        }
                        className={`h-7 px-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                          active
                            ? "bg-[#2D8CFF] text-white"
                            : "bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] border border-[#34343B]"
                        }`}
                      >
                        {stop.label}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Fit to size controls */}
              {"fitToSize" in settings.rateControl && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5">
                    <div className="grid grid-cols-4 gap-1 flex-1">
                      {FIT_MB_CHIPS.map((mb) => {
                        const active =
                          "fitToSize" in settings.rateControl &&
                          settings.rateControl.fitToSize.targetMb === mb;
                        return (
                          <button
                            key={mb}
                            type="button"
                            onClick={() =>
                              onSettingsChange({
                                ...settings,
                                rateControl: {
                                  fitToSize: {
                                    ...("fitToSize" in settings.rateControl
                                      ? settings.rateControl.fitToSize
                                      : { maxQuality: false }),
                                    targetMb: mb,
                                  },
                                },
                              })
                            }
                            className={`h-7 rounded text-[11px] font-mono tabular-nums transition-colors cursor-pointer ${
                              active
                                ? "bg-[#2D8CFF] text-white font-medium"
                                : "bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] border border-[#34343B]"
                            }`}
                          >
                            {mb} MB
                          </button>
                        );
                      })}
                    </div>

                    <div className="relative w-[78px] shrink-0">
                      <NumberField
                        min={0.1}
                        allowDecimal
                        value={settings.rateControl.fitToSize.targetMb}
                        onCommit={(val) => {
                          if (!("fitToSize" in settings.rateControl)) return;
                          onSettingsChange({
                            ...settings,
                            rateControl: {
                              fitToSize: {
                                ...settings.rateControl.fitToSize,
                                targetMb: Math.max(0.1, val),
                              },
                            },
                          });
                        }}
                        className="w-full h-7 pl-2 pr-7 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[12px]"
                        aria-label="Target size in megabytes"
                      />
                      <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-[#6C6C76] pointer-events-none">
                        MB
                      </span>
                    </div>
                  </div>

                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.rateControl.fitToSize.maxQuality}
                      onChange={(e) => {
                        if (!("fitToSize" in settings.rateControl)) return;
                        onSettingsChange({
                          ...settings,
                          rateControl: {
                            fitToSize: {
                              ...settings.rateControl.fitToSize,
                              maxQuality: e.target.checked,
                            },
                          },
                        });
                      }}
                      className="mt-0.5 w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer"
                    />
                    <div className="leading-tight">
                      <span className="text-[11.5px] text-[#ECECEF] block">
                        Max quality (slower)
                      </span>
                      <span className="text-[10.5px] text-[#6C6C76]">
                        2-pass CPU encode for sharper results at tight limits
                      </span>
                    </div>
                  </label>

                  {/* Live Green / Amber / Red Viability Banner */}
                  {media && estimate && (
                    <ViabilityBanner
                      estimate={estimate}
                      targetMb={settings.rateControl.fitToSize.targetMb}
                      onApplySuggestion={onApplySuggestion}
                    />
                  )}
                </div>
              )}

              {/* Target Bitrate control */}
              {"targetBitrate" in settings.rateControl && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] text-[#9C9CA6]">
                    Target video bitrate
                  </span>
                  <div className="relative w-28">
                    <NumberField
                      min={0.2}
                      max={200}
                      allowDecimal
                      value={settings.rateControl.targetBitrate.videoKbps / 1000}
                      formatValue={(v) => String(Number(v.toFixed(2)))}
                      onCommit={(mbps) => {
                        onSettingsChange({
                          ...settings,
                          rateControl: {
                            targetBitrate: {
                              videoKbps: Math.max(100, Math.round(mbps * 1000)),
                            },
                          },
                        });
                      }}
                      className="w-full h-7 pl-2 pr-11 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono tabular-nums text-[12px]"
                      aria-label="Target video bitrate in Mbps"
                    />
                    <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-[#6C6C76] pointer-events-none">
                      Mbps
                    </span>
                  </div>
                </div>
              )}

              {/* Planner notes */}
              {estimate && estimate.notes.length > 0 && (
                <ul className="space-y-1 pt-0.5">
                  {estimate.notes.map((note, idx) => (
                    <li
                      key={idx}
                      className="text-[11px] text-[#9C9CA6] leading-snug flex items-start gap-1.5"
                    >
                      <span className="text-[#6C6C76] mt-0.5">•</span>
                      <span>{note}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        {/* 4. Audio Section */}
        <div className="p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[#ECECEF]">Audio</span>
            <button
              type="button"
              onClick={toggleMute}
              className={`h-6 px-2 rounded text-[11px] font-medium flex items-center gap-1 border transition-colors cursor-pointer ${
                audioMuted
                  ? "bg-[#E5484D]/15 border-[#E5484D]/40 text-[#E5484D]"
                  : "bg-[#2A2A2F] border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF]"
              }`}
            >
              {audioMuted ? (
                <>
                  <VolumeX className="w-3 h-3" />
                  <span>Muted</span>
                </>
              ) : (
                <>
                  <Volume2 className="w-3 h-3" />
                  <span>Mute</span>
                </>
              )}
            </button>
          </div>

          {!media || media.audioTracks.length === 0 ? (
            <p className="text-[11.5px] text-[#6C6C76]">
              {media
                ? "No audio tracks in this clip."
                : "Open a clip to pick audio tracks."}
            </p>
          ) : (
            <>
              <div
                className={`space-y-1 ${audioMuted ? "opacity-45 pointer-events-none" : ""}`}
              >
                {media.audioTracks.map((track) => {
                  const checked = selectedTrackIndices.includes(track.audioIndex);
                  const isSolo = soloAudioTrackIndex === track.audioIndex;
                  return (
                    <div
                      key={track.audioIndex}
                      className={`px-2 py-1.5 rounded border flex items-center justify-between gap-2 transition-colors ${
                        checked
                          ? "bg-[#18181A] border-[#34343B]"
                          : "bg-[#18181A]/50 border-[#2B2B31]"
                      }`}
                    >
                      <label className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleTrackSelection(track.audioIndex)}
                          className="w-3.5 h-3.5 accent-[#2D8CFF] shrink-0 cursor-pointer"
                        />
                        <div className="min-w-0">
                          <div
                            className="text-[11.5px] text-[#ECECEF] truncate"
                            title={track.displayLabel}
                          >
                            {track.displayLabel}
                          </div>
                          <div className="text-[10.5px] font-mono tabular-nums text-[#6C6C76]">
                            {(track.sampleRate / 1000).toFixed(1).replace(/\.0$/, "")} kHz
                            {track.bitrate ? ` · ${formatBitrate(track.bitrate)}` : ""}
                          </div>
                        </div>
                      </label>

                      <button
                        type="button"
                        onClick={() => onToggleSoloAudio(track.audioIndex)}
                        className={`h-6 px-1.5 rounded text-[10.5px] font-medium flex items-center gap-1 border shrink-0 transition-colors cursor-pointer ${
                          isSolo
                            ? "bg-[#2D8CFF] border-[#2D8CFF] text-white"
                            : "bg-[#2A2A2F] border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF]"
                        }`}
                        title={
                          isSolo
                            ? "Stop solo audition"
                            : `Solo audition ${track.displayLabel}`
                        }
                      >
                        <Headphones className="w-3 h-3" />
                        <span>Solo</span>
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Mix vs Keep separate tracks when >1 track selected */}
              {!audioMuted &&
                audioTracksConfig &&
                selectedTrackIndices.length > 1 && (
                  <div className="grid grid-cols-2 gap-1 p-0.5 rounded bg-[#18181A] border border-[#34343B]">
                    <button
                      type="button"
                      onClick={() =>
                        onSettingsChange({
                          ...settings,
                          audio: {
                            tracks: { ...audioTracksConfig, mixDown: true },
                          },
                        })
                      }
                      className={`h-6.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                        audioTracksConfig.mixDown
                          ? "bg-[#2A2A2F] text-[#ECECEF] border border-[#3E3E47]"
                          : "text-[#9C9CA6] hover:text-[#ECECEF]"
                      }`}
                    >
                      Mix to stereo
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onSettingsChange({
                          ...settings,
                          audio: {
                            tracks: { ...audioTracksConfig, mixDown: false },
                          },
                        })
                      }
                      className={`h-6.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                        !audioTracksConfig.mixDown
                          ? "bg-[#2A2A2F] text-[#ECECEF] border border-[#3E3E47]"
                          : "text-[#9C9CA6] hover:text-[#ECECEF]"
                      }`}
                    >
                      Keep separate tracks
                    </button>
                  </div>
                )}

              {/* Collapsible advanced audio settings */}
              {!audioMuted && audioTracksConfig && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedAudio((v) => !v)}
                    className="flex items-center gap-1 text-[11px] text-[#9C9CA6] hover:text-[#ECECEF] cursor-pointer"
                  >
                    {showAdvancedAudio ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    )}
                    <span>Sample rate &amp; channels</span>
                  </button>

                  {showAdvancedAudio && (
                    <div className="mt-2 space-y-2 pl-2 border-l border-[#34343B]">
                      {/* Sample Rate */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] text-[#9C9CA6]">
                            Sample rate
                          </span>
                          <MatchSourceCheckbox
                            checked={audioTracksConfig.sampleRate === "matchSource"}
                            onChange={(checked) =>
                              onSettingsChange({
                                ...settings,
                                audio: {
                                  tracks: {
                                    ...audioTracksConfig,
                                    sampleRate: checked
                                      ? "matchSource"
                                      : { custom: 48000 },
                                  },
                                },
                              })
                            }
                          />
                        </div>
                        {audioTracksConfig.sampleRate !== "matchSource" && (
                          <div className="grid grid-cols-2 gap-1">
                            {[48000, 44100].map((sr) => {
                              const active =
                                audioTracksConfig.sampleRate !== "matchSource" &&
                                audioTracksConfig.sampleRate.custom === sr;
                              return (
                                <button
                                  key={sr}
                                  type="button"
                                  onClick={() =>
                                    onSettingsChange({
                                      ...settings,
                                      audio: {
                                        tracks: {
                                          ...audioTracksConfig,
                                          sampleRate: { custom: sr },
                                        },
                                      },
                                    })
                                  }
                                  className={`h-6 rounded text-[11px] font-mono cursor-pointer ${
                                    active
                                      ? "bg-[#2D8CFF] text-white"
                                      : "bg-[#2A2A2F] text-[#9C9CA6] border border-[#34343B]"
                                  }`}
                                >
                                  {(sr / 1000).toFixed(1).replace(/\.0$/, "")} kHz
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {/* Channels */}
                      <div
                        className="space-y-1"
                        title={
                          channelsLockedStereo
                            ? "Mixed tracks output stereo"
                            : undefined
                        }
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] text-[#9C9CA6]">
                            Channels
                          </span>
                          <MatchSourceCheckbox
                            checked={
                              !channelsLockedStereo &&
                              audioTracksConfig.channels === "matchSource"
                            }
                            disabled={channelsLockedStereo}
                            title={
                              channelsLockedStereo
                                ? "Mixed tracks output stereo"
                                : undefined
                            }
                            onChange={(checked) =>
                              onSettingsChange({
                                ...settings,
                                audio: {
                                  tracks: {
                                    ...audioTracksConfig,
                                    channels: checked
                                      ? "matchSource"
                                      : { custom: 2 },
                                  },
                                },
                              })
                            }
                          />
                        </div>
                        {channelsLockedStereo ? (
                          <div className="px-2 py-1 rounded bg-[#18181A] border border-[#34343B]/60 text-[11px] text-[#6C6C76]">
                            Stereo (mixed tracks output stereo)
                          </div>
                        ) : (
                          audioTracksConfig.channels !== "matchSource" && (
                            <div className="grid grid-cols-2 gap-1">
                              {[
                                { ch: 2, label: "Stereo" },
                                { ch: 1, label: "Mono" },
                              ].map((opt) => {
                                const active =
                                  audioTracksConfig.channels !== "matchSource" &&
                                  audioTracksConfig.channels.custom === opt.ch;
                                return (
                                  <button
                                    key={opt.ch}
                                    type="button"
                                    disabled={channelsLockedStereo}
                                    onClick={() =>
                                      onSettingsChange({
                                        ...settings,
                                        audio: {
                                          tracks: {
                                            ...audioTracksConfig,
                                            channels: { custom: opt.ch },
                                          },
                                        },
                                      })
                                    }
                                    className={`h-6 rounded text-[11px] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                      active
                                        ? "bg-[#2D8CFF] text-white"
                                        : "bg-[#2A2A2F] text-[#9C9CA6] border border-[#34343B]"
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                );
                              })}
                            </div>
                          )
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Sticky Output Footer */}
      <div className="shrink-0 border-t border-[#34343B] bg-[#1B1B1E] p-3 space-y-2.5">
        {/* Live Estimated Size */}
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[11.5px] text-[#9C9CA6]">Estimated size</span>
          <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
            {estimating && !estimate ? (
              <span className="text-[12px] text-[#6C6C76]">Calculating…</span>
            ) : estimate ? (
              <>
                <span className="text-[14px] font-semibold text-[#ECECEF]">
                  ~{formatBytes(estimate.estimatedBytes)}
                </span>
                {fitTargetMb !== null && settings.codec !== "proRes" && (
                  <span
                    className={`text-[11px] ${
                      estimate.viability === "green"
                        ? "text-[#2CC56E]"
                        : estimate.viability === "amber"
                          ? "text-[#E5A024]"
                          : "text-[#E5484D]"
                    }`}
                  >
                    &lt; {fitTargetMb} MB limit
                  </span>
                )}
              </>
            ) : (
              <span className="text-[12px] text-[#6C6C76]">—</span>
            )}
          </div>
        </div>

        {/* Live Estimate Error Banner */}
        {estimateError && (
          <div className="p-2 rounded bg-[#E5484D]/10 border border-[#E5484D]/40 flex items-start gap-2 text-[11px] text-[#ECECEF]">
            <AlertCircle className="w-3.5 h-3.5 text-[#E5484D] shrink-0 mt-0.5" />
            <span className="leading-snug">{estimateError}</span>
          </div>
        )}

        {/* Output Filename & Folder */}
        <div className="space-y-1.5">
          <input
            type="text"
            disabled={!media || exporting}
            value={outputFileName}
            onChange={(e) => onOutputFileNameChange(e.target.value)}
            placeholder="output_cutdown.mp4"
            className="w-full h-7 px-2 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono text-[11.5px] disabled:opacity-45"
            aria-label="Output filename"
          />
          <div className="flex items-center gap-1.5">
            <div
              className="flex-1 min-w-0 h-6.5 px-2 rounded bg-[#18181A]/80 border border-[#34343B]/70 flex items-center text-[11px] text-[#9C9CA6] truncate"
              title={outputFolder || "Same folder as source clip"}
            >
              <span className="truncate">
                {outputFolder || "Source clip folder"}
              </span>
            </div>
            <button
              type="button"
              disabled={!media || exporting}
              onClick={onBrowseOutputFolder}
              className="h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#ECECEF] shrink-0 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Browse
            </button>
          </div>
        </div>

        {/* Export Live Progress */}
        {exporting && (
          <div className="p-2.5 rounded bg-[#202023] border border-[#34343B] space-y-2">
            <div className="flex items-center justify-between text-[11.5px]">
              <div className="flex items-center gap-1.5">
                <span className="font-mono tabular-nums font-medium text-[#ECECEF]">
                  {Math.round(exportProgress?.percent ?? 0)}%
                </span>
                {exportProgress && exportProgress.passes > 1 && (
                  <span className="px-1.5 py-0.2 rounded bg-[#2D8CFF]/15 text-[#7AB8FF] text-[10px] font-mono">
                    Pass {exportProgress.pass}/{exportProgress.passes}
                  </span>
                )}
                {exportProgress && exportProgress.attempt > 1 && (
                  <span className="px-1.5 py-0.2 rounded bg-[#E5A024]/15 text-[#E5A024] text-[10px] font-mono">
                    Retry {exportProgress.attempt}/3
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 font-mono tabular-nums text-[11px] text-[#9C9CA6]">
                {exportProgress?.speed != null && (
                  <span>{exportProgress.speed.toFixed(1)}×</span>
                )}
                {exportProgress?.etaSeconds != null && (
                  <span>ETA {formatDurationShort(exportProgress.etaSeconds)}</span>
                )}
              </div>
            </div>
            <div className="h-1.5 rounded-full bg-[#18181A] overflow-hidden">
              <div
                className="h-full bg-[#2D8CFF] transition-[width] duration-150"
                style={{
                  width: `${Math.max(2, Math.min(100, exportProgress?.percent ?? 0))}%`,
                }}
              />
            </div>
            <button
              type="button"
              onClick={onCancelExport}
              className="w-full h-7 rounded bg-[#2A2A2F] hover:bg-[#E5484D]/20 border border-[#34343B] hover:border-[#E5484D]/40 text-[#ECECEF] hover:text-[#E5484D] text-[11.5px] font-medium transition-colors cursor-pointer"
            >
              Cancel export
            </button>
          </div>
        )}

        {/* Export Success Card */}
        {!exporting && lastExportResult && (
          <div className="p-2.5 rounded bg-[#2CC56E]/10 border border-[#2CC56E]/35 space-y-2">
            <div className="flex items-center gap-2 text-[12px] text-[#ECECEF]">
              <CheckCircle2 className="w-4 h-4 text-[#2CC56E] shrink-0" />
              <span className="font-medium">
                Saved{" "}
                <span className="font-mono tabular-nums">
                  {formatBytes(lastExportResult.sizeBytes)}
                </span>{" "}
                in{" "}
                <span className="font-mono tabular-nums">
                  {formatDurationShort(lastExportResult.elapsedSeconds)}
                </span>
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onRevealOutput(lastExportResult.outputPath)}
                className="flex-1 h-6.5 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <FolderOpen className="w-3 h-3 text-[#2CC56E]" />
                <span>Open folder</span>
              </button>
              <button
                type="button"
                onClick={onOpenLog}
                className="h-6.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#9C9CA6] hover:text-[#ECECEF] text-[11px] flex items-center gap-1 cursor-pointer"
              >
                <Terminal className="w-3 h-3" />
                <span>View log</span>
              </button>
            </div>
          </div>
        )}

        {/* Export Error Card */}
        {!exporting && lastExportError && (
          <div className="p-2.5 rounded bg-[#E5484D]/10 border border-[#E5484D]/40 space-y-2">
            <div className="flex items-start gap-2 text-[11.5px] text-[#ECECEF]">
              <AlertCircle className="w-4 h-4 text-[#E5484D] shrink-0 mt-0.5" />
              <span className="leading-snug">{lastExportError.summary}</span>
            </div>
            <button
              type="button"
              onClick={onOpenLog}
              className="w-full h-6.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Terminal className="w-3 h-3 text-[#E5484D]" />
              <span>View FFmpeg log</span>
            </button>
          </div>
        )}

        {/* Primary Action Row */}
        {!exporting && (
          <div className="flex items-center gap-2">
            {editingQueueItemId !== null ? (
              <button
                type="button"
                disabled={!media}
                onClick={onUpdateQueueItem}
                className="h-8.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#2D8CFF]/60 text-[#ECECEF] text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40"
                title="Save changes back to the selected queue item"
              >
                <Check className="w-3.5 h-3.5 text-[#2D8CFF]" />
                <span>Update item</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!media || isRedBlocked}
                onClick={onAddToQueue}
                className="h-8.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                title="Add current clip and settings to the batch queue"
              >
                <ListPlus className="w-3.5 h-3.5 text-[#9C9CA6]" />
                <span>Add to queue</span>
              </button>
            )}

            <button
              type="button"
              disabled={!canExport}
              onClick={onStartExport}
              className="flex-1 h-8.5 rounded bg-[#2D8CFF] hover:bg-[#3B95FF] active:bg-[#247BE3] text-white text-[12.5px] font-semibold transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            >
              Export
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

function MatchSourceCheckbox({
  checked,
  disabled = false,
  title,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      title={title}
      className={`inline-flex items-center gap-1.5 select-none ${
        disabled ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer disabled:cursor-not-allowed"
      />
      <span
        className={`text-[11px] ${checked ? "text-[#7AB8FF]" : "text-[#6C6C76]"}`}
      >
        Match source
      </span>
    </label>
  );
}

function ViabilityBanner({
  estimate,
  targetMb,
  onApplySuggestion,
}: {
  estimate: ExportEstimate;
  targetMb: number;
  onApplySuggestion: (s: ViabilitySuggestion) => void;
}) {
  if (estimate.viability === "green") {
    return (
      <div className="p-2 rounded bg-[#2CC56E]/10 border border-[#2CC56E]/35 flex items-center gap-2 text-[11.5px] text-[#ECECEF]">
        <CheckCircle2 className="w-3.5 h-3.5 text-[#2CC56E] shrink-0" />
        <span>
          Looks sharp
          {estimate.videoBps ? (
            <>
              {" "}
              at{" "}
              <span className="font-mono tabular-nums text-[#2CC56E]">
                ~{formatBitrate(estimate.videoBps)}
              </span>
            </>
          ) : null}
        </span>
      </div>
    );
  }

  const isRed = estimate.viability === "red";
  const maxDur = estimate.maxRecommendedSeconds
    ? formatDurationCompactClock(estimate.maxRecommendedSeconds)
    : null;

  return (
    <div
      className={`p-2.5 rounded border space-y-2 ${
        isRed
          ? "bg-[#E5484D]/10 border-[#E5484D]/45"
          : "bg-[#E5A024]/10 border-[#E5A024]/40"
      }`}
    >
      <div className="flex items-start gap-2 text-[11.5px] leading-snug">
        {isRed ? (
          <AlertCircle className="w-3.5 h-3.5 text-[#E5484D] shrink-0 mt-0.5" />
        ) : (
          <AlertTriangle className="w-3.5 h-3.5 text-[#E5A024] shrink-0 mt-0.5" />
        )}
        <div className="text-[#ECECEF]">
          {isRed ? (
            <>
              Clip is too long for a{" "}
              <span className="font-mono tabular-nums">{targetMb} MB</span> limit.
              {maxDur ? (
                <>
                  {" "}
                  Trim under{" "}
                  <span className="font-mono tabular-nums text-[#E5484D]">
                    ~{maxDur}
                  </span>
                  , raise the limit, or lower resolution/FPS.
                </>
              ) : (
                " Trim the clip, raise the limit, or lower resolution/FPS."
              )}
            </>
          ) : (
            <>
              Quality may look soft
              {estimate.videoBps ? (
                <>
                  {" "}
                  at{" "}
                  <span className="font-mono tabular-nums text-[#E5A024]">
                    ~{formatBitrate(estimate.videoBps)}
                  </span>
                </>
              ) : null}
              .
              {maxDur && (
                <>
                  {" "}
                  Keep under{" "}
                  <span className="font-mono tabular-nums">~{maxDur}</span> for
                  crisp detail.
                </>
              )}
            </>
          )}
        </div>
      </div>

      {estimate.suggestions.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {estimate.suggestions.map((s, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => onApplySuggestion(s)}
              className={`h-6 px-2 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                isRed
                  ? "bg-[#E5484D]/20 hover:bg-[#E5484D]/30 border border-[#E5484D]/40 text-[#ECECEF]"
                  : "bg-[#E5A024]/20 hover:bg-[#E5A024]/30 border border-[#E5A024]/40 text-[#ECECEF]"
              }`}
            >
              {suggestionLabel(s)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
