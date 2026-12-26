import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type {
  AppSettings,
  FfmpegStatus,
  HardwareCapabilities,
} from "../types/ipc";
import {
  formatBytes,
  friendlyEncoderLabel,
  isHardwareEncoder,
} from "../lib/format";
import { normalizeCutdownError, pickBinaryFile } from "../lib/ipc";
import { UpdatesSection } from "./UpdatesSection";

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  ffmpegStatus: FfmpegStatus | null;
  capabilities: HardwareCapabilities | null;
  capabilitiesProbing: boolean;
  exportRunning: boolean;
  updatesFocusRequest: number;
  onClose: () => void;
  onSave: (next: AppSettings) => Promise<void>;
  onReprobeCapabilities: () => Promise<void>;
  onClearPreviewCache: () => Promise<number | void>;
  onInstallUpdate: () => void;
  onRestartToUpdate: () => void;
}

export function SettingsModal({
  open,
  settings,
  ffmpegStatus,
  capabilities,
  capabilitiesProbing,
  exportRunning,
  updatesFocusRequest,
  onClose,
  onSave,
  onReprobeCapabilities,
  onClearPreviewCache,
  onInstallUpdate,
  onRestartToUpdate,
}: SettingsModalProps) {
  const [ffmpegPath, setFfmpegPath] = useState(settings.customFfmpegPath ?? "");
  const [ffprobePath, setFfprobePath] = useState(
    settings.customFfprobePath ?? ""
  );
  const [rememberFolder, setRememberFolder] = useState(
    settings.rememberLastOutputFolder
  );
  const [askBeforeSplit, setAskBeforeSplit] = useState(
    !settings.skipSplitConfirmation
  );
  const [checkUpdates, setCheckUpdates] = useState(
    settings.checkUpdatesOnLaunch
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reprobing, setReprobing] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setFfmpegPath(settings.customFfmpegPath ?? "");
      setFfprobePath(settings.customFfprobePath ?? "");
      setRememberFolder(settings.rememberLastOutputFolder);
      setAskBeforeSplit(!settings.skipSplitConfirmation);
      setCheckUpdates(settings.checkUpdatesOnLaunch);
      setSaveError(null);
      setCacheMessage(null);
    }
  }, [open, settings]);

  if (!open) return null;

  const encoderEntries = capabilities
    ? Object.entries(capabilities.encoders).sort(([a], [b]) => {
        const hwDiff = Number(isHardwareEncoder(b)) - Number(isHardwareEncoder(a));
        return hwDiff !== 0 ? hwDiff : a.localeCompare(b);
      })
    : [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        customFfmpegPath: ffmpegPath.trim() || null,
        customFfprobePath: ffprobePath.trim() || null,
        rememberLastOutputFolder: rememberFolder,
        lastOutputFolder: rememberFolder ? settings.lastOutputFolder : null,
        skipSplitConfirmation: !askBeforeSplit,
        checkUpdatesOnLaunch: checkUpdates,
      });
      onClose();
    } catch (err) {
      setSaveError(normalizeCutdownError(err).summary);
    } finally {
      setSaving(false);
    }
  };

  const handleReprobe = async () => {
    setReprobing(true);
    setSaveError(null);
    try {
      await onReprobeCapabilities();
    } catch (err) {
      setSaveError(normalizeCutdownError(err).summary);
    } finally {
      setReprobing(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    setSaveError(null);
    setCacheMessage(null);
    try {
      const freed = await onClearPreviewCache();
      if (typeof freed === "number" && freed > 0) {
        setCacheMessage(`Cleared ${formatBytes(freed)} from preview cache.`);
      } else {
        setCacheMessage("Preview cache cleared.");
      }
    } catch (err) {
      setSaveError(normalizeCutdownError(err).summary);
    } finally {
      setClearingCache(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-[#202023] border border-[#34343B] rounded-lg shadow-2xl flex flex-col max-h-[85vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#34343B] flex items-center justify-between">
          <h2 className="text-[14px] font-semibold text-[#ECECEF]">Settings</h2>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded hover:bg-[#2A2A2F] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center justify-center cursor-pointer"
            aria-label="Close settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <form
          id="settings-form"
          onSubmit={handleSubmit}
          className="flex-1 min-h-0 overflow-y-auto p-4 space-y-5"
        >
          {/* Inline error banner */}
          {saveError && (
            <div className="p-2.5 rounded bg-[#E5484D]/12 border border-[#E5484D]/40 flex items-start gap-2 text-[12px] text-[#ECECEF]">
              <AlertCircle className="w-4 h-4 text-[#E5484D] shrink-0 mt-0.5" />
              <span className="leading-snug">{saveError}</span>
            </div>
          )}

          {/* Output Preferences */}
          <div className="space-y-2">
            <h3 className="text-[12px] font-medium text-[#ECECEF]">Output</h3>
            <label className="flex items-start gap-2.5 p-2.5 rounded bg-[#18181A] border border-[#34343B] cursor-pointer">
              <input
                type="checkbox"
                checked={rememberFolder}
                onChange={(e) => setRememberFolder(e.target.checked)}
                className="mt-0.5 w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer"
              />
              <div>
                <div className="text-[12px] text-[#ECECEF]">
                  Remember last output folder
                </div>
                <div className="text-[11px] text-[#6C6C76]">
                  When off, exports default to the same folder as the source clip.
                </div>
              </div>
            </label>

            <label className="flex items-start gap-2.5 p-2.5 rounded bg-[#18181A] border border-[#34343B] cursor-pointer">
              <input
                type="checkbox"
                checked={askBeforeSplit}
                onChange={(e) => setAskBeforeSplit(e.target.checked)}
                className="mt-0.5 w-3.5 h-3.5 accent-[#2D8CFF] cursor-pointer"
              />
              <div>
                <div className="text-[12px] text-[#ECECEF]">
                  Ask before splitting clip into queue
                </div>
                <div className="text-[11px] text-[#6C6C76]">
                  Show a confirmation dialog when pressing S or clicking Split at the playhead.
                </div>
              </div>
            </label>
          </div>

          {/* FFmpeg / FFprobe Overrides */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-[12px] font-medium text-[#ECECEF]">
                FFmpeg &amp; FFprobe binaries
              </h3>
              <button
                type="button"
                onClick={() => {
                  setFfmpegPath("");
                  setFfprobePath("");
                }}
                className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#9C9CA6] hover:text-[#ECECEF] flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset to auto</span>
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] text-[#9C9CA6] block">
                Custom ffmpeg path (leave blank for bundled / PATH)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={ffmpegPath}
                  onChange={(e) => setFfmpegPath(e.target.value)}
                  placeholder={ffmpegStatus?.ffmpegPath ?? "Auto-detected"}
                  className="flex-1 h-7.5 px-2.5 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono text-[11.5px]"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const picked = await pickBinaryFile("Select ffmpeg binary");
                    if (picked) setFfmpegPath(picked);
                  }}
                  className="h-7.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11.5px] flex items-center gap-1 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#9C9CA6]" />
                  <span>Browse</span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] text-[#9C9CA6] block">
                Custom ffprobe path (leave blank for bundled / PATH)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={ffprobePath}
                  onChange={(e) => setFfprobePath(e.target.value)}
                  placeholder={ffmpegStatus?.ffprobePath ?? "Auto-detected"}
                  className="flex-1 h-7.5 px-2.5 rounded bg-[#18181A] border border-[#34343B] text-[#ECECEF] font-mono text-[11.5px]"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const picked = await pickBinaryFile("Select ffprobe binary");
                    if (picked) setFfprobePath(picked);
                  }}
                  className="h-7.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[11.5px] flex items-center gap-1 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#9C9CA6]" />
                  <span>Browse</span>
                </button>
              </div>
            </div>
          </div>

          {/* Hardware Capabilities Matrix */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[12px] font-medium text-[#ECECEF] flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-[#9C9CA6]" />
                <span>Verified hardware &amp; encoder capabilities</span>
              </h3>
              <div className="flex items-center gap-2">
                {capabilities && (
                  <span className="text-[11px] font-mono text-[#6C6C76]">
                    HDR tone-map: {capabilities.toneMap}
                  </span>
                )}
                <button
                  type="button"
                  disabled={capabilitiesProbing || reprobing}
                  onClick={() => void handleReprobe()}
                  className="h-6 px-2 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#ECECEF] flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${
                      capabilitiesProbing || reprobing ? "animate-spin" : ""
                    }`}
                  />
                  <span>Re-probe hardware</span>
                </button>
              </div>
            </div>

            {capabilitiesProbing ? (
              <div className="p-4 rounded bg-[#18181A] border border-[#34343B] flex items-center justify-center gap-2 text-[12px] text-[#9C9CA6]">
                <Loader2 className="w-4 h-4 animate-spin text-[#2D8CFF]" />
                <span>Probing GPU and software encoders…</span>
              </div>
            ) : encoderEntries.length > 0 ? (
              <div className="rounded bg-[#18181A] border border-[#34343B] overflow-hidden">
                <table className="w-full text-left text-[11.5px] border-collapse">
                  <thead>
                    <tr className="border-b border-[#34343B] bg-[#202023]/60 text-[#9C9CA6]">
                      <th className="py-1.5 px-2.5 font-medium">Encoder</th>
                      <th className="py-1.5 px-2 font-medium text-center">
                        Quality
                      </th>
                      <th className="py-1.5 px-2 font-medium text-center">
                        10-bit
                      </th>
                      <th className="py-1.5 px-2 font-medium text-center">
                        CBR
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#2B2B31]">
                    {encoderEntries.map(([name, cap]) => (
                      <tr key={name}>
                        <td className="py-1.5 px-2.5">
                          <div className="text-[#ECECEF]">
                            {friendlyEncoderLabel(name)}
                          </div>
                          <div className="font-mono text-[10px] text-[#6C6C76]">
                            {name}
                            {cap.device ? ` · ${cap.device}` : ""}
                          </div>
                        </td>
                        <td className="py-1.5 px-2 text-center">
                          {cap.quality ? (
                            <Check className="w-3.5 h-3.5 text-[#2CC56E] inline" />
                          ) : (
                            <span className="text-[#6C6C76]">—</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2 text-center">
                          {cap.main10 ? (
                            <Check className="w-3.5 h-3.5 text-[#2CC56E] inline" />
                          ) : (
                            <span className="text-[#6C6C76]">—</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2 text-center">
                          {cap.cbr ? (
                            <Check className="w-3.5 h-3.5 text-[#2CC56E] inline" />
                          ) : (
                            <span className="text-[#6C6C76]">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {capabilities?.version && (
                  <div className="px-2.5 py-1.5 border-t border-[#34343B] text-[10.5px] font-mono text-[#6C6C76] truncate">
                    {capabilities.version}
                  </div>
                )}
              </div>
            ) : (
              <div className="p-3 rounded bg-[#18181A] border border-[#34343B] text-[11.5px] text-[#6C6C76]">
                No verified encoders reported yet.
              </div>
            )}
          </div>

          {/* Preview Cache Maintenance */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[12px] font-medium text-[#ECECEF] flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-[#9C9CA6]" />
                <span>Preview cache</span>
              </h3>
              <button
                type="button"
                disabled={clearingCache}
                onClick={() => void handleClearCache()}
                className="h-6.5 px-2.5 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[11px] text-[#ECECEF] flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Trash2 className="w-3 h-3 text-[#9C9CA6]" />
                <span>{clearingCache ? "Clearing…" : "Clear preview cache"}</span>
              </button>
            </div>
            <p className="text-[11px] text-[#6C6C76]">
              Remove temporary proxy videos and filmstrips cached on disk.
            </p>
            {cacheMessage && (
              <div className="text-[11.5px] text-[#2CC56E] flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 shrink-0" />
                <span>{cacheMessage}</span>
              </div>
            )}
          </div>

          <UpdatesSection
            checkOnLaunch={checkUpdates}
            onCheckOnLaunchChange={setCheckUpdates}
            busy={exportRunning}
            focusRequest={updatesFocusRequest}
            onInstallAndRestart={onInstallUpdate}
            onRestart={onRestartToUpdate}
          />
        </form>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-[#34343B] bg-[#1B1B1E] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-7.5 px-3 rounded bg-[#2A2A2F] hover:bg-[#33333A] border border-[#34343B] text-[#ECECEF] text-[12px] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="settings-form"
            disabled={saving}
            className="h-7.5 px-3.5 rounded bg-[#2D8CFF] hover:bg-[#3B95FF] text-white text-[12px] font-medium cursor-pointer disabled:opacity-45"
          >
            {saving ? "Saving…" : "Save settings"}
          </button>
        </div>
      </div>
    </div>
  );
}
