import { AlertCircle, CheckCircle2, Copy, Info, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/cn";
import { useUiStore } from "../../stores/useUiStore";

/**
 * Accessible toast notification stack (U-25 & U-30).
 * - Container uses `aria-live="polite"`.
 * - Error toasts NEVER auto-dismiss and provide a "Copy details" action.
 */
export function ToastContainer() {
  const toasts = useUiStore((s) => s.toasts);
  const dismissToast = useUiStore((s) => s.dismissToast);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-8 right-4 z-50 flex max-w-md flex-col gap-2"
    >
      {toasts.map((toast) => {
        const isError = toast.kind === "error";
        const isWarn = toast.kind === "warning";
        const isSuccess = toast.kind === "success";
        return (
          <div
            key={toast.id}
            role={isError ? "alert" : "status"}
            className={cn(
              "pointer-events-auto flex items-start gap-2.5 rounded-md border bg-background px-3 py-2.5 text-xs shadow-lg",
              isError && "border-danger/50 bg-background text-foreground",
              isWarn && "border-warning/50 bg-background text-foreground",
              isSuccess && "border-success/50 bg-background text-foreground",
              toast.kind === "info" && "border-border bg-background text-foreground",
            )}
          >
            {isError ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
            ) : isWarn ? (
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            ) : isSuccess ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            ) : (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            )}

            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-medium text-foreground">{toast.title}</div>
              {toast.detail && (
                <div className="max-h-24 overflow-auto break-words font-mono text-[11px] text-muted">
                  {toast.detail}
                </div>
              )}
              {isError && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      const full = toast.detail
                        ? `${toast.title}\n${toast.detail}`
                        : toast.title;
                      void navigator.clipboard.writeText(full);
                      setCopiedId(toast.id);
                      setTimeout(() => setCopiedId(null), 1500);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
                  >
                    <Copy className="h-3 w-3" />
                    {copiedId === toast.id ? "Copied" : "Copy details"}
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => dismissToast(toast.id)}
              className="shrink-0 rounded p-0.5 text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
