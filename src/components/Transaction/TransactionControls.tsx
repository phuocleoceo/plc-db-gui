import { Check, CircleDot, LockOpen, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { isSqlTransactionSession, useTransactionStore } from "../../stores/useTransactionStore";

/**
 * Multi-engine SQL transaction controls: Auto-Commit / Manual TX toggle + Commit / Rollback.
 */
export function TransactionControls({
  sessionId,
  compact = false,
}: {
  sessionId: string | null | undefined;
  compact?: boolean;
}) {
  const session = useConnectionStore((s) => (sessionId ? s.activeSessions[sessionId] : undefined));
  const state = useTransactionStore((s) => (sessionId ? s.bySession[sessionId] : undefined));
  const refresh = useTransactionStore((s) => s.refresh);
  const begin = useTransactionStore((s) => s.begin);
  const commit = useTransactionStore((s) => s.commit);
  const rollback = useTransactionStore((s) => s.rollback);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (sessionId) void refresh(sessionId);
  }, [sessionId, refresh]);

  if (!sessionId || !session || !isSqlTransactionSession(sessionId)) return null;
  if (session.readOnly && !state?.pending) return null;

  const run = async (action: (id: string) => Promise<boolean>) => {
    setBusy(true);
    try {
      await action(sessionId);
    } finally {
      setBusy(false);
    }
  };

  const manual = Boolean(state?.manual);
  const pending = Boolean(state?.pending);

  if (!manual) {
    if (compact) return null;
    return (
      <button
        type="button"
        disabled={busy}
        onClick={() => void run(begin)}
        title="Start an explicit transaction (Auto-Commit OFF until Commit / Rollback)"
        className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted hover:bg-surface-muted hover:text-foreground disabled:opacity-40"
      >
        <LockOpen className="h-3 w-3" />
        Begin TX
      </button>
    );
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span
        title={
          pending
            ? `${state?.pendingStatements ?? 1} uncommitted statement(s) — visible only to this session until COMMIT`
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
            ? `TX Open`
            : `TX Open (${state?.pendingStatements ?? 1})`
          : "Manual TX"}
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
