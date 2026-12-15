import { Check, Copy, Database, Play } from "lucide-react";
import { useState } from "react";
import type { EnvironmentTag } from "../../lib/bindings";
import { Badge, Button, ModalDialog } from "../ui/primitives";

interface SqlPreviewModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  sql: string;
  warnings?: string[];
  confirmLabel?: string;
  variant?: "primary" | "danger";
  connectionName?: string;
  connectionColor?: string | null;
  environment?: EnvironmentTag;
  onConfirm?: () => Promise<void> | void;
  loading?: boolean;
}

export function SqlPreviewModal({
  open,
  onOpenChange,
  title,
  sql,
  warnings = [],
  confirmLabel = "Save Changes (Transaction)",
  variant = "primary",
  connectionName,
  connectionColor,
  environment,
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
      description="Review the generated SQL statements before applying."
    >
      {connectionName && (
        <div
          className="mb-3 flex items-center justify-between rounded border border-border bg-background/60 px-3 py-1.5 text-xs"
          style={connectionColor ? { borderLeft: `4px solid ${connectionColor}` } : undefined}
        >
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <Database className="h-3.5 w-3.5 text-muted" />
            {connectionName}
          </span>
          {environment && (
            <Badge
              variant={
                environment === "prod"
                  ? "prod"
                  : environment === "staging"
                    ? "staging"
                    : "dev"
              }
            >
              {environment}
            </Badge>
          )}
        </div>
      )}

      {warnings.length > 0 && (
        <div className="mb-3 rounded border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning">
          {warnings.map((w, idx) => (
            <div key={idx}>• {w}</div>
          ))}
        </div>
      )}

      <pre className="max-h-96 overflow-auto rounded border border-border bg-input p-3 font-mono text-xs leading-relaxed text-foreground">
        {sql || "-- No SQL statements generated"}
      </pre>

      <div className="mt-4 flex items-center justify-between">
        <Button variant="outline" onClick={handleCopy}>
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy SQL"}
        </Button>

        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {onConfirm && (
            <Button variant={variant} disabled={loading || !sql.trim()} onClick={onConfirm}>
              <Play className="h-3.5 w-3.5" />
              {loading ? "Executing..." : confirmLabel}
            </Button>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
