import { Button, Dialog } from "./controls";

/** Asks what to do with unsaved edits before another action replaces them. */
export function KeepChangesDialog({
  clipName,
  updatesItem,
  saving,
  error,
  onCancel,
  onDiscard,
  onSave,
}: {
  clipName: string;
  /** The clip is an open queue item, so saving updates it instead of adding a copy. */
  updatesItem: boolean;
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  return (
    <Dialog
      title={<span className="block truncate">Keep changes to {clipName}?</span>}
      className="w-110"
      onClose={() => {
        if (!saving) onCancel();
      }}
    >
      <div className="bg-panel p-4 space-y-3">
        <p>
          {updatesItem
            ? "This queue item has unsaved changes."
            : "Your edits haven't been exported or queued yet."}
        </p>
        {error && <p role="alert" className="text-error">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="quiet" className="mr-auto" disabled={saving} onClick={onDiscard}>
            Discard
          </Button>
          <Button disabled={saving} onClick={onCancel}>Cancel</Button>
          <Button variant="confirm" data-initial-focus disabled={saving} onClick={onSave}>
            {updatesItem ? "Update in queue" : "Add to queue"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
