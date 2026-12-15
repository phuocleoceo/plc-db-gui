import { AlertCircle, Check, CheckCircle2, Copy, Info, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { useUiStore, type ToastItem } from "../../stores/useUiStore";

const AUTO_DISMISS_MS = 4500;

function ToastCard({
  toast,
  onDismiss,
}: {
  toast: ToastItem;
  onDismiss: (id: string) => void;
}) {
  const isError = toast.kind === "error";
  const isWarn = toast.kind === "warning";
  const isSuccess = toast.kind === "success";

  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const remainingRef = useRef<number>(AUTO_DISMISS_MS);
  const startedAtRef = useRef<number>(Date.now());

  // U-25: Error toasts NEVER auto-dismiss; other toasts auto-dismiss and pause while hovered
  useEffect(() => {
    if (isError || paused) return;
    startedAtRef.current = Date.now();
    const timer = setTimeout(() => {
      onDismiss(toast.id);
    }, Math.max(0, remainingRef.current));
    return () => {
      clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [isError, paused, toast.id, onDismiss]);

  const handleCopy = () => {
    const full = toast.detail ? `${toast.title}\n${toast.detail}` : toast.title;
    void navigator.clipboard?.writeText(full);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div
      role={isError ? "alert" : "status"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className={cn(
        "pointer-events-auto flex w-80 max-w-[calc(100vw-2rem)] items-start gap-2.5 rounded-lg border bg-surface/95 px-3 py-2.5 text-xs shadow-xl backdrop-blur-xs transition-all",
        isError && "border-danger/50 text-foreground",
        isWarn && "border-warning/50 text-foreground",
        isSuccess && "border-success/50 text-foreground",
        toast.kind === "info" && "border-border text-foreground",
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
        <div className="break-words font-medium text-foreground">{toast.title}</div>
        {toast.detail && (
          <div className="max-h-24 overflow-auto break-words font-mono text-[11px] text-muted">
            {toast.detail}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={handleCopy}
          title={isError ? "Copy error details" : "Copy message"}
          aria-label="Copy notification"
          className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={() => onDismiss(toast.id)}
          className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

/**
 * Accessible toast notification stack (U-25 & U-30).
 * - Container uses `aria-live="polite"`.
 * - Error toasts NEVER auto-dismiss; other toasts pause auto-dismiss while hovered.
 */
export function ToastContainer() {
  const toasts = useUiStore((s) => s.toasts);
  const dismissToast = useUiStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-9 right-4 z-50 flex flex-col gap-2"
    >
      {toasts.map((toast) => (
        <ToastCard key={toast.id} toast={toast} onDismiss={dismissToast} />
      ))}
    </div>
  );
}
