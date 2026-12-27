import { AlertTriangle, Database } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useUiStore } from "../../stores/useUiStore";
import { Badge, Button, Input, ModalDialog } from "../ui/primitives";

export function DangerConfirmDialog() {
  const dangerConfirm = useUiStore((s) => s.dangerConfirm);
  const closeDangerConfirm = useUiStore((s) => s.closeDangerConfirm);
  const markDontAskAgain = useUiStore((s) => s.markDontAskAgain);

  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const [typedObject, setTypedObject] = useState("");
  const [dontAskChecked, setDontAskChecked] = useState(false);

  useEffect(() => {
    if (dangerConfirm) {
      setTypedObject("");
      setDontAskChecked(false);
    }
  }, [dangerConfirm]);

  if (!dangerConfirm) return null;

  const isProd = dangerConfirm.environment === "prod";
  const requiredTarget = isProd ? dangerConfirm.requireTypeObject?.trim() || null : null;
  const canConfirm = !requiredTarget || typedObject.trim() === requiredTarget;
  // U-20: "Don't ask again" only allowed on non-Prod, non-ReadOnly, and saved ONLY on OK click
  const showDontAsk = Boolean(
    dangerConfirm.dontAskKey && !isProd && !dangerConfirm.readOnly,
  );

  const envBadgeVariant =
    dangerConfirm.environment === "prod"
      ? "prod"
      : dangerConfirm.environment === "staging"
        ? "staging"
        : "dev";

  const handleConfirm = () => {
    if (!canConfirm) return;
    if (showDontAsk && dontAskChecked && dangerConfirm.dontAskKey) {
      markDontAskAgain(dangerConfirm.dontAskKey);
    }
    const fn = dangerConfirm.onConfirm;
    closeDangerConfirm();
    fn();
  };

  const handleCancel = () => {
    const fn = dangerConfirm.onCancel;
    closeDangerConfirm();
    fn?.();
  };

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
      onOpenAutoFocus={(e) => {
        // U-20: Default focus MUST land on Cancel so accidental Enter never triggers destructive SQL
        e.preventDefault();
        cancelBtnRef.current?.focus();
      }}
      title={dangerConfirm.title}
      description={
        dangerConfirm.description ??
        "Review the destructive operation carefully before proceeding."
      }
      className="max-w-lg"
    >
      <div className="space-y-3">
        {/* Target Connection & Environment Banner (U-20) */}
        {(dangerConfirm.connectionName || dangerConfirm.databaseName) && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background/60 px-3 py-2 text-xs"
            style={
              dangerConfirm.connectionColor
                ? { borderLeft: `4px solid ${dangerConfirm.connectionColor}` }
                : undefined
            }
          >
            <div className="flex items-center gap-2 font-medium text-foreground">
              <Database className="h-3.5 w-3.5 text-muted" />
              <span>{dangerConfirm.connectionName ?? "Active connection"}</span>
              {dangerConfirm.databaseName && (
                <span className="text-[11px] text-muted">
                  / {dangerConfirm.databaseName}
                </span>
              )}
            </div>
            {dangerConfirm.environment && (
              <Badge variant={envBadgeVariant}>{dangerConfirm.environment}</Badge>
            )}
          </div>
        )}

        {/* Warnings list */}
        <div className="flex items-start gap-2.5 rounded border border-danger/40 bg-danger/10 p-3 text-xs text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1 space-y-2">
            {dangerConfirm.warnings.map((w, idx) => (
              <div key={idx}>
                <div className="font-semibold">
                  [{w.kind}] {w.line > 0 ? `Line ${w.line}: ` : ""}
                  {w.reason}
                </div>
                <code className="mt-0.5 block truncate rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {w.statementPreview}
                </code>
              </div>
            ))}
          </div>
        </div>

        {/* Prod type-to-confirm object name (U-03 + U-20) */}
        {requiredTarget && (
          <div className="space-y-1.5 rounded border border-danger/30 bg-background/60 p-3 text-xs">
            <label htmlFor="danger-confirm-object" className="block text-foreground">
              This is a <strong className="text-danger">Production</strong> connection. Type{" "}
              <code className="rounded bg-danger/10 px-1.5 py-0.5 font-mono font-semibold text-danger">
                {requiredTarget}
              </code>{" "}
              to confirm:
            </label>
            <Input
              id="danger-confirm-object"
              value={typedObject}
              onChange={(e) => setTypedObject(e.target.value)}
              placeholder={requiredTarget}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        )}

        {/* Scoped "Don't ask again" (only non-Prod, saved only upon Confirm click) */}
        {showDontAsk && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
            <input
              type="checkbox"
              checked={dontAskChecked}
              onChange={(e) => setDontAskChecked(e.target.checked)}
              className="rounded border-border accent-primary"
            />
            <span>Don&apos;t ask again for this connection</span>
          </label>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button ref={cancelBtnRef} variant="outline" onClick={handleCancel}>
            Cancel
          </Button>
          <Button variant="danger" disabled={!canConfirm} onClick={handleConfirm}>
            {dangerConfirm.confirmLabel ?? "Execute Anyway"}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
