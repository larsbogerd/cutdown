import { useEffect, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import type {
  AppSettings,
  FfmpegStatus,
  HardwareCapabilities,
} from "../types/ipc";
import {
  formatBytes,
  friendlyEncoderLabel,
  isHardwareEncoder,
  shortEncoderLabel,
} from "../lib/format";
import { normalizeCutdownError, pickBinaryFile } from "../lib/ipc";
import {
  Button,
  CheckField,
  Dialog,
  Notice,
  Row,
  SectionTitle,
} from "./controls";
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
  const [playExportSound, setPlayExportSound] = useState(settings.playExportSound);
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
      setPlayExportSound(settings.playExportSound);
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
        playExportSound,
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
        setCacheMessage(`Freed ${formatBytes(freed)}.`);
      } else {
        setCacheMessage("There was nothing to clear.");
      }
    } catch (err) {
      setSaveError(normalizeCutdownError(err).summary);
    } finally {
      setClearingCache(false);
    }
  };

  const checking = capabilitiesProbing || reprobing;
  const hardware = [
    ...new Set(
      encoderEntries
        .filter(([name]) => isHardwareEncoder(name))
        .map(([name]) => shortEncoderLabel(name))
    ),
  ];

  return (
    <Dialog title="Settings" className="w-140" onClose={onClose}>
      <form
        id="settings-form"
        onSubmit={handleSubmit}
        className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-0.5"
      >
        <section className="px-4 py-3 bg-panel space-y-2.5">
          <SectionTitle>Exporting</SectionTitle>
          <CheckField
            label="Remember the last output folder"
            hint="When this is off, exports go next to the original clip."
            checked={rememberFolder}
            onChange={setRememberFolder}
          />
          <CheckField
            label="Play a sound when an export finishes"
            hint="Plays once after a successful export or batch, even when the preview is muted."
            checked={playExportSound}
            onChange={setPlayExportSound}
          />
          <CheckField
            label="Ask before splitting a clip"
            hint="Shows both parts before they go to the queue."
            checked={askBeforeSplit}
            onChange={setAskBeforeSplit}
          />
        </section>

        <UpdatesSection
          checkOnLaunch={checkUpdates}
          onCheckOnLaunchChange={setCheckUpdates}
          busy={exportRunning}
          focusRequest={updatesFocusRequest}
          onInstallAndRestart={onInstallUpdate}
          onRestart={onRestartToUpdate}
        />

        <section className="px-4 py-3 bg-panel space-y-2">
          <SectionTitle
            action={
              <Button
                disabled={checking}
                onClick={() => void handleReprobe()}
                title="Look for encoders again, for example after a driver update"
              >
                {checking ? "Checking…" : "Check again"}
              </Button>
            }
          >
            Hardware encoding
          </SectionTitle>
          <p>
            {checking
              ? "Testing which encoders work on this computer…"
              : hardware.length > 0
                ? `Exports can use ${hardware.join(" and ")}.`
                : encoderEntries.length > 0
                  ? "No hardware encoder found. Exports use the CPU."
                  : "No working encoder found. Check the FFmpeg paths below."}
          </p>
          {!checking && encoderEntries.length > 0 && (
            <details className="group">
              <summary className="w-fit rounded list-none flex items-center gap-2 text-ink-2 hover:text-ink cursor-pointer [&::-webkit-details-marker]:hidden">
                <ChevronRight className="w-4 h-4 group-open:rotate-90 transition-transform" />
                Encoder details
              </summary>
              <table className="mt-2 w-full text-left">
                <thead className="text-ink-2">
                  <tr>
                    <th className="py-1 font-normal">Encoder</th>
                    <th className="py-1 font-normal">Quality mode</th>
                    <th className="py-1 font-normal">Constant bitrate</th>
                    <th className="py-1 font-normal">10-bit</th>
                  </tr>
                </thead>
                <tbody>
                  {encoderEntries.map(([name, cap]) => (
                    <tr key={name}>
                      <td
                        className="py-1"
                        title={cap.device ? `${name}, ${cap.device}` : name}
                      >
                        {friendlyEncoderLabel(name)}
                      </td>
                      <Supported yes={cap.quality} />
                      <Supported yes={cap.cbr} />
                      <Supported yes={cap.main10} />
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-note text-ink-2 break-words select-text">
                {capabilities?.toneMap === "unavailable"
                  ? "HDR can't be converted to SDR with this FFmpeg. "
                  : "HDR can be converted to SDR. "}
                {capabilities?.version}
              </p>
            </details>
          )}
        </section>

        <section className="px-4 py-3 bg-panel space-y-2">
          <SectionTitle
            action={
              (ffmpegPath || ffprobePath) && (
                <Button
                  variant="quiet"
                  className="-mr-2.5"
                  onClick={() => {
                    setFfmpegPath("");
                    setFfprobePath("");
                  }}
                >
                  Use automatic
                </Button>
              )
            }
          >
            FFmpeg
          </SectionTitle>
          <p className="text-ink-2">
            Cutdown finds FFmpeg by itself. Choose files only to use another
            version.
          </p>
          <BinaryPath
            name="ffmpeg"
            value={ffmpegPath}
            detected={ffmpegStatus?.ffmpegPath ?? null}
            onChange={setFfmpegPath}
          />
          <BinaryPath
            name="ffprobe"
            value={ffprobePath}
            detected={ffmpegStatus?.ffprobePath ?? null}
            onChange={setFfprobePath}
          />
        </section>

        <section className="px-4 py-3 bg-panel space-y-2">
          <SectionTitle
            action={
              <Button
                disabled={clearingCache}
                onClick={() => void handleClearCache()}
              >
                {clearingCache ? "Clearing…" : "Clear"}
              </Button>
            }
          >
            Preview files
          </SectionTitle>
          <p className="text-ink-2" role="status">
            {cacheMessage ??
              "Temporary copies and timeline images. Cutdown makes them again when needed."}
          </p>
        </section>
      </form>

      <div className="shrink-0 px-4 py-3 bg-panel flex items-center justify-end gap-2">
        {saveError && (
          <Notice tone="error" className="flex-1 min-w-0">
            {saveError}
          </Notice>
        )}
        <Button onClick={onClose}>Cancel</Button>
        <Button
          type="submit"
          form="settings-form"
          variant="confirm"
          disabled={saving}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </Dialog>
  );
}

function Supported({ yes }: { yes: boolean }) {
  return (
    <td className="py-1">
      {yes ? (
        <Check aria-label="Yes" className="w-4 h-4" />
      ) : (
        <span className="text-ink-3">No</span>
      )}
    </td>
  );
}

function BinaryPath({
  name,
  value,
  detected,
  onChange,
}: {
  name: string;
  value: string;
  detected: string | null;
  onChange: (path: string) => void;
}) {
  return (
    <Row label={name}>
      <input
        type="text"
        aria-label={`Path to ${name}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={detected ?? "Not found"}
        title={value || detected || undefined}
        className="well flex-1 min-w-0 px-2"
      />
      <Button
        onClick={async () => {
          const picked = await pickBinaryFile(`Choose ${name}`);
          if (picked) onChange(picked);
        }}
      >
        Browse
      </Button>
    </Row>
  );
}
