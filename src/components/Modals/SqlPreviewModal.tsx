import { Check, Copy, Play } from "lucide-react";
import { useState } from "react";
import { Button, ModalDialog } from "../ui/primitives";

interface SqlPreviewModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  sql: string;
  warnings?: string[];
  confirmLabel?: string;
  onConfirm?: () => Promise<void> | void;
  loading?: boolean;
}

export function SqlPreviewModal({
  open,
  onOpenChange,
  title,
  sql,
  warnings = [],
  confirmLabel = "Apply in Transaction",
  onConfirm,
  loading = false,
}: SqlPreviewModalProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(sql);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description="Review the generated SQL statements before executing."
    >
      {warnings.length > 0 && (
        <div className="mb-3 rounded border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning">
          {warnings.map((w, idx) => (
            <div key={idx}>• {w}</div>
          ))}
        </div>
      )}

      <pre className="max-h-96 overflow-auto rounded border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
        {sql || "-- No SQL statements generated"}
      </pre>

      <div className="mt-4 flex items-center justify-between">
        <Button variant="outline" onClick={handleCopy}>
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy SQL"}
        </Button>

        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {onConfirm && (
            <Button variant="primary" disabled={loading || !sql.trim()} onClick={onConfirm}>
              <Play className="h-3.5 w-3.5" />
              {loading ? "Executing..." : confirmLabel}
            </Button>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
