import { Activity, HardDrive, Loader2, Lock, RefreshCw, Shield, Skull } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DataGrid } from "../components/DataGrid/DataGrid";
import { Button, Switch } from "../components/ui/primitives";
import { api, type QueryResult } from "../lib/bindings";
import { errorText, formatDbValue } from "../lib/format";
import { getServerMonitorQueries } from "../lib/sqlHelpers";
import { useAuditStore } from "../stores/useAuditStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

type MonitorSection = "sessions" | "locks" | "sizes" | "users";

function getLocksQuery(engine: string): string | null {
  switch (engine) {
    case "postgres":
      return `SELECT
  blocked.pid AS blocked_pid,
  blocked.usename AS blocked_user,
  pg_blocking_pids(blocked.pid) AS blocking_pids,
  blocked.state,
  EXTRACT(EPOCH FROM (now() - blocked.query_start))::int AS wait_secs,
  LEFT(blocked.query, 200) AS blocked_query
FROM pg_stat_activity blocked
WHERE cardinality(pg_blocking_pids(blocked.pid)) > 0
ORDER BY wait_secs DESC`;
    case "mySql":
      return `SELECT
  r.trx_id AS waiting_trx,
  r.trx_mysql_thread_id AS waiting_pid,
  LEFT(r.trx_query, 200) AS waiting_query,
  b.trx_id AS blocking_trx,
  b.trx_mysql_thread_id AS blocking_pid,
  LEFT(b.trx_query, 200) AS blocking_query
FROM performance_schema.data_lock_waits w
JOIN information_schema.innodb_trx b ON b.trx_id = w.BLOCKING_ENGINE_TRANSACTION_ID
JOIN information_schema.innodb_trx r ON r.trx_id = w.REQUESTING_ENGINE_TRANSACTION_ID`;
    case "mssql":
      return `SELECT
  wt.session_id AS blocked_pid,
  wt.blocking_session_id AS blocking_pid,
  wt.wait_type,
  wt.wait_duration_ms,
  LEFT(st.text, 200) AS blocked_query
FROM sys.dm_os_waiting_tasks wt
LEFT JOIN sys.dm_exec_requests er ON wt.session_id = er.session_id
OUTER APPLY sys.dm_exec_sql_text(er.sql_handle) st
WHERE wt.blocking_session_id IS NOT NULL
ORDER BY wt.wait_duration_ms DESC`;
    case "oracle":
      return `SELECT
  s.SID AS blocked_pid,
  s.SERIAL#,
  s.USERNAME,
  s.BLOCKING_SESSION AS blocking_pid,
  s.EVENT,
  s.SECONDS_IN_WAIT AS wait_secs
FROM V$SESSION s
WHERE s.BLOCKING_SESSION IS NOT NULL
ORDER BY s.SECONDS_IN_WAIT DESC`;
    default:
      return null;
  }
}

export function ServerMonitorTab({
  tab,
  isActive = true,
}: {
  tab: WorkspaceTab;
  isActive?: boolean;
}) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);

  const engine = session?.engine ?? "postgres";
  const readOnly = session?.readOnly ?? false;
  const queries = getServerMonitorQueries(engine);

  const [section, setSection] = useState<MonitorSection>(
    queries.sessions ? "sessions" : "sizes",
  );
  const [result, setResult] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [selectedPid, setSelectedPid] = useState<string | null>(null);
  const lastResultIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const releaseLastResult = useCallback(() => {
    const prev = lastResultIdRef.current;
    if (prev) {
      lastResultIdRef.current = null;
      void api.releaseResult(prev).catch(() => undefined);
    }
  }, []);

  useEffect(() => () => releaseLastResult(), [releaseLastResult]);

  const runMonitorQuery = useCallback(async () => {
    if (inFlightRef.current) return;
    const sql =
      section === "sessions"
        ? queries.sessions
        : section === "locks"
          ? getLocksQuery(engine)
          : section === "sizes"
            ? queries.sizes
            : queries.users;
    if (!sql) {
      releaseLastResult();
      setResult(null);
      setError(`This diagnostic view is not available for ${engine.toUpperCase()}.`);
      return;
    }

    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    let captured: QueryResult | null = null;
    let errMsg: string | null = null;

    try {
      await api.executeScript(
        {
          sessionId: tab.sessionId,
          executionId: `monitor-${Date.now()}`,
          sql,
          mode: "all",
          maxRowsPerResult: 500,
          confirmDangerous: false,
        },
        (evt) => {
          if (evt.event === "resultSetReady") {
            captured = evt.data.result;
          } else if (evt.event === "statementError") {
            errMsg = evt.data.message;
          }
        },
      );
      releaseLastResult();
      const cap = captured as QueryResult | null;
      if (cap?.resultId) {
        lastResultIdRef.current = cap.resultId;
      }
      if (errMsg) setError(errMsg);
      else setResult(cap);
    } catch (err) {
      setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [section, queries.sessions, queries.sizes, queries.users, engine, tab.sessionId, releaseLastResult]);

  useEffect(() => {
    setSelectedPid(null);
    void runMonitorQuery();
  }, [runMonitorQuery]);

  useEffect(() => {
    if (!autoRefresh || !isActive) return;
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void runMonitorQuery();
    }, 5000);
    return () => clearInterval(id);
  }, [autoRefresh, isActive, runMonitorQuery]);

  const handleKillSession = () => {
    if (!selectedPid) return;
    const killSql = queries.killHint(selectedPid);
    if (!killSql) return;
    const targetPid = selectedPid;
    requestDangerConfirm({
      title: `Terminate session ${targetPid}?`,
      description: "This immediately cancels the query and disconnects the target backend session.",
      connectionId: tab.connectionId,
      connectionName: session?.connectionName,
      connectionColor: session?.color,
      environment: session?.environment,
      readOnly,
      confirmLabel: "Terminate Session",
      warnings: [
        {
          kind: "KILL_SESSION",
          line: 0,
          reason: "Terminating a session rolls back any active transaction in that session.",
          statementPreview: killSql,
        },
      ],
      onConfirm: () => {
        void (async () => {
          let stmtErr: string | null = null;
          try {
            await api.executeScript(
              {
                sessionId: tab.sessionId,
                executionId: `kill-${Date.now()}`,
                sql: killSql,
                mode: "all",
                confirmDangerous: true,
              },
              (evt) => {
                if (evt.event === "statementError") {
                  stmtErr = evt.data.message;
                } else if (evt.event === "resultSetReady" && evt.data.result.resultId) {
                  void api.releaseResult(evt.data.result.resultId).catch(() => undefined);
                }
              },
            );
            if (stmtErr) throw new Error(stmtErr);
            useAuditStore.getState().record({
              connectionName: session?.connectionName ?? "Connection",
              environment: session?.environment ?? "dev",
              action: "KILL",
              summary: `Terminated backend session ${targetPid}`,
              sqlPreview: killSql,
              status: "success",
            });
            pushToast({ kind: "success", title: `Terminated session ${targetPid}` });
            void runMonitorQuery();
          } catch (err) {
            pushToast({ kind: "error", title: "Terminate failed", detail: errorText(err) });
          }
        })();
      },
    });
  };

  return (
    <div className="flex h-full flex-col bg-background text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2">
        <div className="flex items-center gap-1.5">
          {(
            [
              ["sessions", "Active Sessions", Activity],
              ["locks", "Locks & Blocking", Lock],
              ["sizes", "Table & Storage Sizes", HardDrive],
              ["users", "Users & Roles", Shield],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSection(id)}
              className={`flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
                section === id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {section === "sessions" && !readOnly && selectedPid && queries.killHint(selectedPid) && (
            <Button variant="danger" size="xs" onClick={handleKillSession}>
              <Skull className="h-3.5 w-3.5" /> Kill Session ({selectedPid})
            </Button>
          )}
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} />
            <span>Auto-refresh (5s)</span>
          </div>
          <Button variant="outline" size="xs" disabled={loading} onClick={() => void runMonitorQuery()}>
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div className="m-3 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1">
        {result ? (
          <DataGrid
            tableName={`monitor_${section}`}
            engine={engine}
            columns={result.columns}
            rows={result.rows}
            onInspectCell={(target) => {
              if (section !== "sessions") return;
              const row = result.rows[target.rowIndex];
              if (!row) return;
              if (engine === "oracle" && row.length >= 2) {
                setSelectedPid(`${formatDbValue(row[0])},${formatDbValue(row[1])}`);
              } else if (row[0]) {
                setSelectedPid(formatDbValue(row[0]));
              }
            }}
          />
        ) : !loading && !error ? (
          <div className="flex h-full items-center justify-center text-muted">
            No monitoring data returned.
          </div>
        ) : null}
      </div>
    </div>
  );
}
