export type MatchOr<T> = "matchSource" | { custom: T };

export interface Dimensions {
  width: number;
  height: number;
}

/** A maximum width keeps the shape of the clip or its crop, and never enlarges. */
export type Resolution = MatchOr<Dimensions> | { maxWidth: number };

export interface Rational {
  num: number;
  den: number;
}

export type Fps = MatchOr<Rational>;

export type VideoCodec = "h264" | "hevc" | "av1" | "vp9" | "proRes" | "gif";
export type ContainerFormat = "mp4" | "mkv" | "mov" | "webm" | "gif";
export type ProResProfile = "proxy" | "lt" | "standard" | "hq";
export type QualityStop = "low" | "balanced" | "high" | "nearLossless" | "matchSource";

export type RateControl =
  | { quality: QualityStop }
  | { fitToSize: { targetMb: number; maxQuality: boolean } }
  | { targetBitrate: { videoKbps: number } };

export type HdrHandling = "matchSource" | "toneMapSdr" | "preserveHdr";

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CropAspectPreset =
  | "free"
  | "original"
  | "ratio16x9"
  | "ratio9x16"
  | "ratio1x1"
  | "ratio4x3"
  | "ratio4x5";

export type AudioTrackMode = "first" | "all" | "explicit";

export type AudioSelection =
  | "mute"
  | {
      tracks: {
        audioIndices: number[];
        trackMode?: AudioTrackMode;
        mixDown: boolean;
        sampleRate: MatchOr<number>;
        channels: MatchOr<number>;
        bitrateKbps: number | null;
      };
    };

export interface ExportSettings {
  trimIn: number;
  trimOut: number | null;
  crop: CropRect | null;
  resolution: Resolution;
  fps: Fps;
  /** Playback speed of the export, from 0.25 to 8. 1 is normal. */
  speed: number;
  codec: VideoCodec;
  container: ContainerFormat;
  proResProfile: ProResProfile;
  /** Take the container, codec and ProRes profile from each source file. */
  matchFormat: boolean;
  rateControl: RateControl;
  hdrHandling: HdrHandling;
  audio: AudioSelection;
  hardwareAcceleration: boolean;
}

export type ViabilityLevel = "green" | "amber" | "red";

/** One setting a fix changes. */
export type FixChange =
  | { codec: VideoCodec }
  | { resolution: Dimensions }
  | { fps: Rational }
  | "mixAudio";

/** A fix the planner has already tried. Its changes belong together. */
export interface ViabilityFix {
  changes: FixChange[];
  resultingViability: ViabilityLevel;
  /** Moves the export to a slower encoder. */
  slower: boolean;
}

export interface ExportEstimate {
  dimensions: Dimensions;
  fps: Rational;
  /** The speed this estimate was made for. */
  speed: number;
  /** Length of the exported file, so after the speed change. */
  durationSeconds: number;
  encoder: string;
  cpuReason?: string | null;
  videoBps: number | null;
  /** Video rate used to estimate size, including the floor on custom rates. */
  estimatedVideoBps: number;
  /** Highest likely rate, when a quality level sets the size instead of a bitrate. */
  maxVideoBps?: number | null;
  audioBps: number[];
  overheadBytes: number;
  /** Zero for GIF, whose size can't be predicted. */
  estimatedBytes: number;
  estimatedBytesMin?: number | null;
  estimatedBytesMax?: number | null;
  targetBytes: number | null;
  bitsPerPixel: number | null;
  viability: ViabilityLevel;
  /** Best first. Empty for exports that look sharp. */
  fixes: ViabilityFix[];
  /** These two are only set when no fix makes the export fit. */
  longestFittingSeconds: number | null;
  smallestLimitMb: number | null;
  /** A verified higher limit without any changes to the picture or sound. */
  sameSettingsLimitMb?: number | null;
  notes: string[];
}

export interface ExportProgress {
  percent: number;
  elapsedSeconds: number;
  etaSeconds: number | null;
  speed: number | null;
  pass: number;
  passes: number;
  attempt: number;
}

export interface ExportResult {
  outputPath: string;
  sizeBytes: number;
  encoder: string;
  attempts: number;
  /** What Fit to size changed to make a GIF fit. */
  adjustmentNote?: string | null;
  elapsedSeconds: number;
  ffmpegCommand: string;
  ffmpegStderr: string;
}

export type ErrorKind =
  | "other"
  | "cancelled"
  | "infeasible"
  | "diskFull"
  | "corruptInput"
  | "hardwareRejected";

export interface CutdownError {
  kind: ErrorKind;
  summary: string;
  ffmpegCommand: string | null;
  ffmpegStderr: string | null;
}

export type HdrFormat = "pq" | "hlg";

export interface VideoStream {
  streamIndex: number;
  codec: string;
  profile: string | null;
  codedWidth: number;
  codedHeight: number;
  rotation: number;
  cropWidth: number;
  cropHeight: number;
  displayWidth: number;
  displayHeight: number;
  rFrameRate: Rational;
  avgFrameRate: Rational;
  isVfr: boolean;
  pixelFormat: string;
  bitDepth: number | null;
  colorSpace: string | null;
  colorPrimaries: string | null;
  colorTransfer: string | null;
  colorRange: string | null;
  isHdr: boolean;
  hdrFormat: HdrFormat | null;
  durationSeconds: number | null;
  /** How long after the start of the file the first frame appears. */
  startOffsetSeconds?: number;
}

export interface AudioTrack {
  streamIndex: number;
  audioIndex: number;
  codec: string;
  channels: number;
  channelLayout: string | null;
  sampleRate: number;
  bitrate: number | null;
  language: string | null;
  title: string | null;
  displayLabel: string;
  /** How long after the start of the file this track's sound begins. */
  startOffsetSeconds?: number;
}

export interface MediaInfo {
  path: string;
  durationSeconds: number;
  sizeBytes: number;
  format: string;
  /** Null for file types Cutdown can't write, such as TS and AVI. */
  container: ContainerFormat | null;
  bitrate: number | null;
  video: VideoStream;
  audioTracks: AudioTrack[];
}

export type ToneMapStrategy =
  | "perceptualScale"
  | "libplacebo"
  | "zscaleTonemap"
  | "unavailable";

export interface EncoderSupport {
  quality: boolean;
  main10: boolean;
  cbr: boolean;
  device: string | null;
}

export interface HardwareCapabilities {
  encoders: Record<string, EncoderSupport>;
  toneMap: ToneMapStrategy;
  version: string;
}

export interface Preset {
  name: string;
  settings: ExportSettings;
}

export type FfmpegSource =
  | "custom"
  | "portable"
  | "managed"
  | "bundled"
  | "system"
  | "missing";

export type FfmpegState =
  | "up_to_date"
  | "update_available"
  | "damaged"
  | "not_managed"
  | "missing"
  | "custom_invalid"
  | "portable";

export type ManualUpdateKind = "portable" | "linux_package";

export interface FfmpegStatus {
  available: boolean;
  /** Where the active FFmpeg comes from. */
  source: FfmpegSource;
  status: FfmpegState;
  version: string | null;
  managedBuild: string | null;
  /** The build that this version of Cutdown was tested with. */
  targetBuild: string;
  targetVersion: string;
  /** Null when there is no download for this computer. */
  downloadSizeBytes: number | null;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  error: string | null;
  /** A portable copy cannot install app updates over itself. */
  isPortable: boolean;
  /** Set when this copy requires downloading updates manually instead of auto-installing. */
  manualUpdate?: ManualUpdateKind | null;
}

export interface FfmpegInstallProgress {
  stage:
    | "downloading"
    | "verifying"
    | "extracting"
    | "testing"
    | "done"
    | "cancelled"
    | "error";
  downloadedBytes: number;
  totalBytes: number;
  message: string | null;
}

export interface AppSettings {
  customFfmpegPath: string | null;
  customFfprobePath: string | null;
  rememberLastOutputFolder: boolean;
  lastOutputFolder: string | null;
  skipSplitConfirmation: boolean;
  playExportSound: boolean;
  checkUpdatesOnLaunch: boolean;
}

export type MenuAction =
  | "undo"
  | "redo"
  | "open-clip"
  | "close-clip"
  | "add-to-queue"
  | "start-queue-export"
  | "export"
  | "open-settings"
  | "toggle-queue"
  | "toggle-crop"
  | "toggle-log"
  | "check-updates";

export interface AppBootstrap {
  /** Null while Cutdown still looks for FFmpeg. The `ffmpeg-ready` event brings it later. */
  ffmpegStatus: FfmpegStatus | null;
  capabilities: HardwareCapabilities | null;
  capabilitiesProbing: boolean;
  settings: AppSettings;
  builtInPresets: Preset[];
  customPresets: Preset[];
  configWarning?: string | null;
}

export type PreviewStrategy = "direct" | "remux" | "proxy";

export interface PreviewAudioTrackUrl {
  audioIndex: number;
  url: string;
}

export interface PreviewSession {
  sessionId: string;
  sourcePath: string;
  strategy: PreviewStrategy;
  ready: boolean;
  videoUrl: string;
  frameBaseUrl: string;
  filmstripUrl: string;
  audioTracks: PreviewAudioTrackUrl[];
  cropWidth: number;
  cropHeight: number;
  sourceWidth: number;
  sourceHeight: number;
  previewWidth: number;
  previewHeight: number;
  durationSeconds: number;
  statusMessage: string | null;
}

export interface PreviewReadyEvent {
  sessionId: string;
  ready: boolean;
  videoUrl: string;
  previewWidth: number;
  previewHeight: number;
  error: string | null;
}

export type QueueItemStatus =
  | "pending"
  | "running"
  | { completed: ExportResult }
  | { failed: CutdownError }
  | "cancelled";

export interface QueueItem {
  id: number;
  source: string;
  destination: string | null;
  /** Where an item without a destination saves its file. */
  folder: string | null;
  settings: ExportSettings;
  status: QueueItemStatus;
}

export interface QueueItemView {
  /** Added by the editor for source-frame timecodes. */
  sourceTiming?: { fps: number; duration: number };
  item: QueueItem;
  fileName: string;
  durationSeconds: number | null;
  resolutionLabel: string | null;
  estimatedBytes: number | null;
  /** How many audio tracks the source has. Null until the file is probed. */
  audioTrackCount: number | null;
  progress: ExportProgress | null;
}

export interface ExportProgressEvent {
  jobId: string;
  queueItemId: number | null;
  progress: ExportProgress;
}

export interface QueueStateEvent {
  items: QueueItemView[];
  running: boolean;
}

export interface QueueDuplicateResult {
  state: QueueStateEvent;
  duplicatedItemId: number;
}

export interface QualitySample {
  source: string;
  sample: string;
  /** The full export may distribute its bits differently. */
  estimate: boolean;
}
