import { Dialog } from "./controls";

export function ShortcutsModal({ onClose }: { onClose: () => void }) {
  const mac = /mac/i.test(navigator.platform);
  const mod = mac ? "⌘" : "Ctrl+";
  const groups = {
    Playback: [
      ["Play / pause", "Space"],
      ["Shuttle backward / pause / forward", "J / K / L"],
      ["Step 1 frame", "← / → or , / ."],
      ["Jump 1 second", "Shift+← / →"],
      ["Mute preview audio", "M"],
      ["Hold to compare (Preview quality)", "Q"],
    ],
    "Trim & Crop": [
      ["Set in / set out", "I / O"],
      ["Split at playhead to queue", "S"],
      ["Zoom timeline", `+ / − or ${mac ? "⌘" : "Alt+"}Scroll`],
      ["Slide trimmed range", "Hold yellow bar"],
      ["Crop", "C"],
      ["Apply / cancel crop", "Enter / Esc"],
      ["Scale crop from center", mac ? "⌥ or ⌘+drag" : "Alt or Ctrl+drag"],
      ["Keep shape / straight move", "Shift+drag"],
    ],
    "Editing & App": [
      ["Undo / redo", `${mod}Z / ${mod}Shift+Z`],
      ["Add new clip", mod + "O"],
      ["Add clip to queue", mod + "Shift+O"],
      ["Close clip", mod + "N"],
      ["Export", mod + "E"],
      ["Toggle queue", mod + "B"],
      ["Toggle FFmpeg log", mod + "L"],
      ["Settings", mod + ","],
      ["Keyboard shortcuts", "?"],
    ],
  };

  return (
    <Dialog title="Keyboard shortcuts" className="w-125" onClose={onClose}>
      <div className="overflow-y-auto bg-panel px-5 py-3 space-y-4">
        {Object.entries(groups).map(([title, rows]) => (
          <section key={title}>
            <h3 className="text-ink-2 font-semibold mb-1">{title}</h3>
            <dl>
              {rows.map(([action, keys]) => (
                <div key={action} className="flex items-center justify-between gap-3 py-1">
                  <dt>{action}</dt>
                  <dd className="shrink-0">
                    {keys.split(/( or | \/ )/).map((key, i) =>
                      key.startsWith(" ") ? <span key={i} className="text-ink-2">{key}</span> :
                        <kbd key={i} className="rounded border border-[#383838] bg-[#262626] px-1.5 py-0.5 text-xs">{key}</kbd>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
