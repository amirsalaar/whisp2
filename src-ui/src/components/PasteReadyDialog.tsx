import { Dialog } from "@base-ui/react/dialog";

export function PasteReadyDialog({
  text,
  onDismiss,
}: {
  text: string | null;
  onDismiss: () => void;
}) {
  return (
    <Dialog.Root
      open={text !== null}
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="paste-ready-backdrop" />
        <Dialog.Viewport className="paste-ready-overlay">
          <Dialog.Popup className="paste-ready-card">
            <div className="paste-ready-check" aria-hidden="true">
              ✓
            </div>
            <Dialog.Title>Copied to clipboard</Dialog.Title>
            <div className="paste-ready-preview" dir="auto">
              {text}
            </div>
            <Dialog.Description className="paste-ready-hint">
              Open your app, long-press the text field, tap <b>Paste</b>.
            </Dialog.Description>
            <Dialog.Close className="paste-ready-done">Done</Dialog.Close>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
