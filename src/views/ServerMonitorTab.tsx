import { Activity, HardDrive, Loader2, RefreshCw, Shield, Skull } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DataGrid } from "../components/DataGrid/DataGrid";
import { Button, Switch } from "../components/ui/primitives";
import { api, type QueryResult } from "../lib/bindings";
import { errorText, formatDbValue } from "../lib/format";
import { getServerMonitorQueries } from "../lib/sqlHelpers";
import { useAuditStore } from "../stores/useAuditStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

type MonitorSection = "sessions" | "sizes" | "users";

export function ServerMonitorTab({ tab }: { tab: WorkspaceTab }) {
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

  const runMonitorQuery = useCallback(async () => {
    const sql =
      section === "sessions"
        ? queries.sessions
        : section === "sizes"
          ? queries.sizes
          : queries.users;
    if (!sql) {
      setResult(null);
      setError(`This diagnostic view is not available for ${engine.toUpperCase()}.`);
      return;
    }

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
      if (errMsg) setError(errMsg);
      else setResult(captured);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [section, queries.sessions, queries.sizes, queries.users, engine, tab.sessionId]);

  useEffect(() => {
    setSelectedPid(null);
    void runMonitorQuery();
  }, [runMonitorQuery]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      void runMonitorQuery();
    }, 5000);
    return () => clearInterval(id);
  }, [autoRefresh, runMonitorQuery]);

  const handleKillSession = () => {
    if (!selectedPid) return;
    const killSql = queries.killHint(selectedPid);
    if (!killSql) return;
    requestDangerConfirm({
      title: `Terminate session ${selectedPid}?`,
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
        void api
          .executeScript(
            {
              sessionId: tab.sessionId,
              executionId: `kill-${Date.now()}`,
              sql: killSql,
              mode: "all",
              confirmDangerous: true,
            },
            () => {},
          )
          .then(() => {
            useAuditStore.getState().record({
              connectionName: session?.connectionName ?? "Connection",
              environment: session?.environment ?? "dev",
              action: "KILL",
              summary: `Terminated backend session ${selectedPid}`,
              sqlPreview: killSql,
              status: "success",
            });
            pushToast({ kind: "success", title: `Terminated session ${selectedPid}` });
            void runMonitorQuery();
          })
          .catch((err) =>
            pushToast({ kind: "error", title: "Terminate failed", detail: errorText(err) }),
          );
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
