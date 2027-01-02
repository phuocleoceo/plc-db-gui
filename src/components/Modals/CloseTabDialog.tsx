import { Save } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { errorText } from "../../lib/format";
import { isModKey } from "../../lib/shortcuts";
import { useUiStore } from "../../stores/useUiStore";
import { Button, ModalDialog } from "../ui/primitives";

/**
 * Unsaved tab close confirmation dialog (U-22).
 * - Offers Save / Discard / Cancel.
 * - Focus defaults to Save.
 * - Explicitly ignores repeated Mod+W keypresses (fixing DbGate's CloseTabModal bug).
 */
export function CloseTabDialog() {
  const prompt = useUiStore((s) => s.closeTabPrompt);
  const closePrompt = useUiStore((s) => s.closeCloseTabPrompt);
  const saveBtnRef = useRef<HTMLButtonElement>(null);
  const discardBtnRef = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!prompt) return;
    const swallowModW = (e: KeyboardEvent) => {
      if (isModKey(e) && e.key.toLowerCase() === "w") {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", swallowModW, true);
    return () => window.removeEventListener("keydown", swallowModW, true);
  }, [prompt]);

  if (!prompt) return null;

  const handleSave = async () => {
    if (!prompt.onSave) return;
    setSaving(true);
    try {
      await prompt.onSave();
      closePrompt();
    } catch (err) {
      useUiStore.getState().pushToast({
        kind: "error",
        title: `Failed to save "${prompt.title}"`,
        detail: errorText(err),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) closePrompt();
      }}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        if (prompt.onSave) {
          saveBtnRef.current?.focus();
        } else {
          discardBtnRef.current?.focus();
        }
      }}
      title={`Close "${prompt.title}"?`}
      description={prompt.reason}
      className="max-w-md"
    >
      <div className="flex items-center justify-end gap-2 pt-2">
        <Button variant="ghost" onClick={closePrompt} disabled={saving}>
          Cancel
        </Button>
        <Button
          ref={discardBtnRef}
          variant="danger"
          disabled={saving}
          onClick={() => {
            const fn = prompt.onDiscard;
            closePrompt();
            fn();
          }}
        >
          Discard Changes
        </Button>
        {prompt.onSave && (
          <Button ref={saveBtnRef} variant="primary" disabled={saving} onClick={handleSave}>
            <Save className="h-3.5 w-3.5" />
            {saving ? "Saving..." : "Save & Close"}
          </Button>
        )}
      </div>
    </ModalDialog>
  );
}
