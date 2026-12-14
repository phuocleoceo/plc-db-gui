import { AlertTriangle } from "lucide-react";
import { useUiStore } from "../../stores/useUiStore";
import { Button, ModalDialog } from "../ui/primitives";

export function DangerConfirmDialog() {
  const dangerConfirm = useUiStore((s) => s.dangerConfirm);
  const closeDangerConfirm = useUiStore((s) => s.closeDangerConfirm);

  if (!dangerConfirm) return null;

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) closeDangerConfirm();
      }}
      title={dangerConfirm.title}
      description="Production safety guard detected potentially destructive SQL."
      className="max-w-lg"
    >
      <div className="space-y-3">
        <div className="flex items-start gap-2.5 rounded border border-danger/40 bg-danger/10 p-3 text-xs text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1.5">
            {dangerConfirm.warnings.map((w, idx) => (
              <div key={idx}>
                <div className="font-semibold">
                  [{w.kind}] Line {w.line}: {w.reason}
                </div>
                <code className="block truncate font-mono text-[11px] opacity-85">
                  {w.statementPreview}
                </code>
              </div>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={closeDangerConfirm}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              const fn = dangerConfirm.onConfirm;
              closeDangerConfirm();
              fn();
            }}
          >
            Execute Anyway
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
