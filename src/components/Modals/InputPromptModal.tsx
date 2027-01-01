import { useEffect, useState } from "react";
import { Button, Input, ModalDialog, Switch } from "../ui/primitives";

export interface InputPromptConfig {
  title: string;
  description?: string;
  label: string;
  placeholder?: string;
  initialValue?: string;
  confirmLabel?: string;
  checkboxLabel?: string;
  checkboxDefault?: boolean;
  onConfirm: (value: string, checked: boolean) => Promise<void> | void;
}

export function InputPromptModal({
  prompt,
  onClose,
}: {
  prompt: InputPromptConfig | null;
  onClose: () => void;
}) {
  const [value, setValue] = useState("");
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (prompt) {
      setValue(prompt.initialValue ?? "");
      setChecked(Boolean(prompt.checkboxDefault));
      setError(null);
      setSubmitting(false);
    }
  }, [prompt]);

  if (!prompt) return null;

  const submit = async () => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError("Value is required.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await prompt.onConfirm(trimmed, checked);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
      title={prompt.title}
      description={prompt.description}
      className="max-w-md"
    >
      <div className="space-y-3 text-xs">
        <label className="block space-y-1">
          <span className="font-medium text-muted">{prompt.label}</span>
          <Input
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={prompt.placeholder}
          />
        </label>

        {prompt.checkboxLabel && (
          <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
            <span className="text-foreground">{prompt.checkboxLabel}</span>
            <Switch checked={checked} onCheckedChange={setChecked} />
          </div>
        )}

        {error && (
          <div className="rounded border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-danger">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={submitting}>
            {submitting ? "Working..." : (prompt.confirmLabel ?? "Confirm")}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
