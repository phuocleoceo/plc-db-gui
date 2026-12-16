import { Check, CircleDot, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { useTransactionStore } from "../../stores/useTransactionStore";

/**
 * Commit / Rollback controls for manual-commit sessions (Oracle). Renders nothing
 * for auto-commit engines or connections with auto-commit enabled.
 */
export function TransactionControls({
  sessionId,
  compact = false,
}: {
  sessionId: string | null | undefined;
  compact?: boolean;
}) {
  const state = useTransactionStore((s) => (sessionId ? s.bySession[sessionId] : undefined));
  const refresh = useTransactionStore((s) => s.refresh);
  const commit = useTransactionStore((s) => s.commit);
  const rollback = useTransactionStore((s) => s.rollback);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (sessionId) void refresh(sessionId);
  }, [sessionId, refresh]);

  if (!sessionId || !state?.manual) return null;

  const run = async (action: (id: string) => Promise<boolean>) => {
    setBusy(true);
    try {
      await action(sessionId);
    } finally {
      setBusy(false);
    }
  };

  const pending = state.pending;
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span
        title={
          pending
            ? `${state.pendingStatements} uncommitted statement(s) — visible only to this session until COMMIT`
            : "Manual commit: changes stay pending until Commit"
        }
        className={cn(
          "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
          pending
            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
            : "bg-surface-muted text-muted",
        )}
      >
        <CircleDot className={cn("h-3 w-3", pending && "animate-pulse")} />
        {pending
          ? compact
            ? `Pending (${state.pendingStatements})`
            : `Transaction pending (${state.pendingStatements})`
          : "Manual commit"}
      </span>
      <button
        type="button"
        disabled={busy || !pending}
        onClick={() => void run(commit)}
        title="COMMIT"
        className="inline-flex items-center gap-1 rounded border border-emerald-500/40 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 hover:bg-emerald-500/10 disabled:opacity-40 dark:text-emerald-300"
      >
        <Check className="h-3 w-3" /> Commit
      </button>
      <button
        type="button"
        disabled={busy || !pending}
        onClick={() => void run(rollback)}
        title="ROLLBACK"
        className="inline-flex items-center gap-1 rounded border border-red-500/40 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 hover:bg-red-500/10 disabled:opacity-40 dark:text-red-300"
      >
        <Undo2 className="h-3 w-3" /> Rollback
      </button>
    </span>
  );
}
