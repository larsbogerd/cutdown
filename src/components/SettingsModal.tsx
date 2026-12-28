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
  videoEncoderEntries,
} from "../lib/format";
import {
  clearFfmpegInstallDone,
  type FfmpegInstallState,
} from "../lib/ffmpeg";
import { normalizeCutdownError } from "../lib/ipc";
import {
  Button,
  CheckField,
  Dialog,
  Notice,
  SectionTitle,
} from "./controls";
import { FfmpegSection } from "./FfmpegSection";
import { UpdatesSection } from "./UpdatesSection";

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  ffmpegStatus: FfmpegStatus | null;
  capabilities: HardwareCapabilities | null;
  capabilitiesProbing: boolean;
  ffmpegInstall: FfmpegInstallState;
  /** Why FFmpeg cannot be installed right now. */
  ffmpegBlocked: string | null;
  /** Why an app update cannot be installed right now. */
  updateBlocked: string | null;
  updatesFocusRequest: number;
  ffmpegFocusRequest: number;
  onClose: () => void;
  /** Saves these settings and keeps the others. */
  onSave: (change: Partial<AppSettings>) => Promise<void>;
  onInstallFfmpeg: () => void;
  onCancelFfmpegInstall: () => void;
  onCheckFfmpeg: () => Promise<void>;
  onUseAutomaticFfmpeg: () => Promise<void>;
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
  ffmpegInstall,
  ffmpegBlocked,
  updateBlocked,
  updatesFocusRequest,
  ffmpegFocusRequest,
  onClose,
  onSave,
  onInstallFfmpeg,
  onCancelFfmpegInstall,
  onCheckFfmpeg,
  onUseAutomaticFfmpeg,
  onReprobeCapabilities,
  onClearPreviewCache,
  onInstallUpdate,
  onRestartToUpdate,
}: SettingsModalProps) {
  const [ffmpegPath, setFfmpegPath] = useState(settings.customFfmpegPath ?? "");
  const [ffprobePath, setFfprobePath] = useState(
    settings.customFfprobePath ?? ""
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reprobing, setReprobing] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFfmpegPath(settings.customFfmpegPath ?? "");
    setFfprobePath(settings.customFfprobePath ?? "");
    setSaveError(null);
    setCacheMessage(null);
    // The confirmation of an install is only news until the dialog closes.
    return clearFfmpegInstallDone;
    // Only when the dialog opens. Settings can change while it is open, for example by a
    // finished export, and that must not undo what the user has not saved yet.
  }, [open]);

  if (!open) return null;

  const encoderEntries = capabilities
    ? videoEncoderEntries(capabilities.encoders)
    : [];

  // Only the chosen FFmpeg files wait for Save. Everything else applies at once.
  const unsaved =
    ffmpegPath.trim() !== (settings.customFfmpegPath?.trim() ?? "") ||
    ffprobePath.trim() !== (settings.customFfprobePath?.trim() ?? "");
  const pathsLocked =
    ffmpegBlocked !== null || ffmpegInstall.status === "installing";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!unsaved || pathsLocked || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        customFfmpegPath: ffmpegPath.trim() || null,
        customFfprobePath: ffprobePath.trim() || null,
      });
      onClose();
    } catch (err) {
      setSaveError(normalizeCutdownError(err).summary);
    } finally {
      setSaving(false);
    }
  };

  /** Runs an action that does not wait for Save. */
  const attempt = async (action: () => Promise<void>) => {
    setSaveError(null);
    try {
      await action();
    } catch (err) {
      setSaveError(normalizeCutdownError(err).summary);
    }
  };

  const handleReprobe = async () => {
    setReprobing(true);
    await attempt(onReprobeCapabilities);
    setReprobing(false);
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
            checked={settings.rememberLastOutputFolder}
            onChange={(checked) =>
              void attempt(() =>
                onSave({
                  rememberLastOutputFolder: checked,
                  ...(!checked && { lastOutputFolder: null }),
                })
              )
            }
          />
          <CheckField
            label="Play a sound when an export finishes"
            checked={settings.playExportSound}
            onChange={(checked) =>
              void attempt(() => onSave({ playExportSound: checked }))
            }
          />
          <CheckField
            label="Ask before splitting a clip"
            hint="Shows both parts before they go to the queue."
            checked={!settings.skipSplitConfirmation}
            onChange={(checked) =>
              void attempt(() => onSave({ skipSplitConfirmation: !checked }))
            }
          />
        </section>

        <UpdatesSection
          checkOnLaunch={settings.checkUpdatesOnLaunch}
          onCheckOnLaunchChange={(checked) =>
            void attempt(() => onSave({ checkUpdatesOnLaunch: checked }))
          }
          blocked={updateBlocked}
          manualUpdate={
            ffmpegStatus?.manualUpdate ??
            (ffmpegStatus?.isPortable ? "portable" : null)
          }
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
                  : "No working encoder found. Check FFmpeg below."}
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

        <FfmpegSection
          status={ffmpegStatus}
          install={ffmpegInstall}
          blocked={ffmpegBlocked}
          ffmpegPath={ffmpegPath}
          ffprobePath={ffprobePath}
          focusRequest={ffmpegFocusRequest}
          onFfmpegPathChange={setFfmpegPath}
          onFfprobePathChange={setFfprobePath}
          onInstall={onInstallFfmpeg}
          onCancelInstall={onCancelFfmpegInstall}
          onCheck={() => attempt(onCheckFfmpeg)}
          onUseAutomatic={() =>
            void attempt(async () => {
              await onUseAutomaticFfmpeg();
              setFfmpegPath("");
              setFfprobePath("");
            })
          }
        />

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
        {unsaved ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              form="settings-form"
              variant="confirm"
              disabled={saving || pathsLocked}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </>
        ) : (
          <Button variant="confirm" onClick={onClose}>
            Done
          </Button>
        )}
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
