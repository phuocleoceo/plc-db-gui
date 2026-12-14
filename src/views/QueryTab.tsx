import {
  Bookmark,
  Download,
  History,
  Play,
  Save,
  Sparkles,
  Square,
  Terminal,
  Wand2,
} from "lucide-react";
import { useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { DataGrid } from "../components/DataGrid/DataGrid";
import { SqlEditor, type SqlEditorHandle } from "../components/SqlEditor/SqlEditor";
import { Badge, Button, Input } from "../components/ui/primitives";
import {
  api,
  type DangerWarning,
  type QueryExecutionEvent,
  type QueryExecutionMode,
  type QueryHistoryEntry,
  type QueryResult,
  type SavedScript,
} from "../lib/bindings";
import { formatShortcut } from "../lib/shortcuts";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";

interface LogMessage {
  kind: "info" | "error" | "success";
  text: string;
  line?: number | null;
  col?: number | null;
  elapsedMs?: number;
}

export function QueryTab({ tab, isDark }: { tab: WorkspaceTab; isDark: boolean }) {
  const editorRef = useRef<SqlEditorHandle>(null);
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const schemaCache = useSchemaStore((s) => s.bySession[tab.sessionId]?.cache ?? null);
  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);

  const [runningExecId, setRunningExecId] = useState<string | null>(null);
  const [resultSets, setResultSets] = useState<QueryResult[]>([]);
  const [messages, setMessages] = useState<LogMessage[]>([]);
  const [activeOutputTab, setActiveOutputTab] = useState<string>("messages");
  const [explainPlan, setExplainPlan] = useState<string | null>(null);

  const [sideDrawer, setSideDrawer] = useState<"none" | "history" | "scripts">("none");
  const [historyItems, setHistoryItems] = useState<QueryHistoryEntry[]>([]);
  const [savedScripts, setSavedScripts] = useState<SavedScript[]>([]);
  const [scriptName, setScriptName] = useState(tab.title);

  const sql = tab.sql ?? "";

  const execute = async (mode: QueryExecutionMode, confirmDangerous = false) => {
    const sel = editorRef.current?.getSelectionOrAll() ?? {
      text: sql,
      hasSelection: false,
      cursorOffset: 0,
    };
    const effectiveMode = mode === "all" && sel.hasSelection ? "selection" : mode;
    const effectiveSql = effectiveMode === "selection" ? sel.text : sql;

    if (!effectiveSql.trim()) return;

    const execId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setRunningExecId(execId);
    setResultSets([]);
    setExplainPlan(null);
    setMessages([{ kind: "info", text: `Running query (${effectiveMode})...` }]);

    const handleEvent = (evt: QueryExecutionEvent) => {
      switch (evt.event) {
        case "statementStarted":
          setMessages((prev) => [
            ...prev,
            {
              kind: "info",
              text: `[Line ${evt.data.start_line}] ${evt.data.sql_preview}`,
              line: evt.data.start_line,
            },
          ]);
          break;
        case "resultSetReady":
          setResultSets((prev) => {
            const next = [...prev, evt.data.result];
            if (next.length === 1) setActiveOutputTab("result-0");
            return next;
          });
          setMessages((prev) => [
            ...prev,
            {
              kind: "success",
              text: `Result set ready: ${evt.data.result.rows.length} rows (${evt.data.result.elapsedMs}ms)`,
              elapsedMs: evt.data.result.elapsedMs,
            },
          ]);
          break;
        case "message":
          setMessages((prev) => [
            ...prev,
            {
              kind: "success",
              text: `${evt.data.text} (${evt.data.elapsed_ms}ms)`,
              elapsedMs: evt.data.elapsed_ms,
            },
          ]);
          break;
        case "statementError":
          setActiveOutputTab("messages");
          setMessages((prev) => [
            ...prev,
            {
              kind: "error",
              text: evt.data.message,
              line: evt.data.line,
              col: evt.data.col,
            },
          ]);
          break;
        case "finished":
          setStatusMessage(
            evt.data.cancelled
              ? "Query cancelled"
              : `Executed ${evt.data.statements_executed} statement(s) in ${evt.data.total_elapsed_ms}ms`,
          );
          break;
      }
    };

    try {
      await api.executeScript(
        {
          sessionId: tab.sessionId,
          executionId: execId,
          sql: effectiveSql,
          mode: effectiveMode,
          cursorOffset: sel.cursorOffset,
          maxRowsPerResult: 5000,
          confirmDangerous,
        },
        handleEvent,
      );
    } catch (err) {
      const payload = err as { code?: string; message?: string; detail?: string };
      if (payload?.code === "DANGEROUS_PROD_QUERY") {
        let warnings: DangerWarning[] = [];
        try {
          warnings = JSON.parse(payload.detail ?? "[]");
        } catch {
          warnings = [];
        }
        requestDangerConfirm({
          title: "Confirm Production Query Execution",
          warnings,
          onConfirm: () => void execute(mode, true),
        });
      } else {
        setActiveOutputTab("messages");
        setMessages((prev) => [
          ...prev,
          { kind: "error", text: payload?.message ?? String(err) },
        ]);
      }
    } finally {
      setRunningExecId(null);
    }
  };

  const handleCancel = async () => {
    if (!runningExecId) return;
    await api.cancelExecution(runningExecId);
  };

  const handleFormat = async () => {
    const formatted = await api.formatSqlText(sql);
    updateTabSql(tab.id, formatted);
  };

  const handleExplain = async () => {
    const sel = editorRef.current?.getSelectionOrAll();
    const targetSql = sel?.hasSelection ? sel.text : sql;
    if (!targetSql.trim()) return;
    const execId = `explain-${Date.now()}`;
    setRunningExecId(execId);
    try {
      const res = await api.explainQuery(tab.sessionId, execId, targetSql);
      setExplainPlan(res.plan);
      setActiveOutputTab("explain");
      setStatusMessage(`EXPLAIN completed in ${res.elapsedMs}ms`);
    } catch (err) {
      setActiveOutputTab("messages");
      setMessages((prev) => [...prev, { kind: "error", text: String(err) }]);
    } finally {
      setRunningExecId(null);
    }
  };

  const handleSaveScript = async () => {
    const now = new Date().toISOString();
    await api.saveScript({
      id: tab.savedScriptId ?? "",
      name: scriptName.trim() || tab.title,
      folder: null,
      connectionId: tab.connectionId,
      sql,
      createdAt: now,
      updatedAt: now,
    });
    setStatusMessage(`Saved script "${scriptName}"`);
  };

  const toggleDrawer = async (kind: "history" | "scripts") => {
    if (sideDrawer === kind) {
      setSideDrawer("none");
      return;
    }
    setSideDrawer(kind);
    if (kind === "history") {
      setHistoryItems(await api.listQueryHistory(null, tab.connectionId, 100).catch(() => []));
    } else {
      setSavedScripts(await api.listSavedScripts().catch(() => []));
    }
  };

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Query Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-2.5 py-1.5 text-xs">
        <div className="flex items-center gap-1.5">
          {!runningExecId ? (
            <>
              <Button
                variant="primary"
                size="xs"
                onClick={() => void execute("all")}
                title={`Run All / Selection (${formatShortcut("Enter")})`}
              >
                <Play className="h-3.5 w-3.5" />
                Run
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void execute("atCursor")}
                title={`Run Statement at Cursor (Shift+${formatShortcut("Enter")})`}
              >
                <Terminal className="h-3.5 w-3.5" />
                At Cursor
              </Button>
            </>
          ) : (
            <Button variant="danger" size="xs" onClick={handleCancel}>
              <Square className="h-3.5 w-3.5" />
              Cancel Query
            </Button>
          )}

          <Button variant="ghost" size="xs" onClick={handleExplain} disabled={Boolean(runningExecId)}>
            <Sparkles className="h-3.5 w-3.5" />
            Explain
          </Button>
          <Button variant="ghost" size="xs" onClick={handleFormat}>
            <Wand2 className="h-3.5 w-3.5" />
            Format
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              openImportExportModal({
                mode: "export",
                sessionId: tab.sessionId,
                customSql: sql,
              })
            }
          >
            <Download className="h-3.5 w-3.5" />
            Export Query
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <Input
            value={scriptName}
            onChange={(e) => setScriptName(e.target.value)}
            className="h-6 w-32 text-[11px]"
            placeholder="Script name"
          />
          <Button variant="outline" size="xs" onClick={handleSaveScript}>
            <Save className="h-3.5 w-3.5" />
            Save
          </Button>
          <Button
            variant={sideDrawer === "history" ? "primary" : "ghost"}
            size="xs"
            onClick={() => void toggleDrawer("history")}
          >
            <History className="h-3.5 w-3.5" />
            History
          </Button>
          <Button
            variant={sideDrawer === "scripts" ? "primary" : "ghost"}
            size="xs"
            onClick={() => void toggleDrawer("scripts")}
          >
            <Bookmark className="h-3.5 w-3.5" />
            Scripts
          </Button>
        </div>
      </div>

      {/* Main Split: Editor + Results (+ optional History/Scripts drawer) */}
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal">
          <Panel minSize={50}>
            <PanelGroup direction="vertical">
              <Panel defaultSize={45} minSize={20}>
                <SqlEditor
                  editorRef={editorRef}
                  value={sql}
                  onChange={(next) => updateTabSql(tab.id, next)}
                  engine={session?.engine ?? "postgres"}
                  schemaCache={schemaCache}
                  isDark={isDark}
                  onRunAll={() => void execute("all")}
                  onRunAtCursor={() => void execute("atCursor")}
                  onSave={() => void handleSaveScript()}
                />
              </Panel>

              <PanelResizeHandle className="h-1 bg-border hover:bg-primary/60 transition-colors" />

              <Panel defaultSize={55} minSize={20}>
                <div className="flex h-full flex-col bg-background">
                  {/* Result Tabs */}
                  <div className="flex items-center gap-1 border-b border-border bg-surface px-2 py-1 text-xs">
                    {resultSets.map((rs, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setActiveOutputTab(`result-${idx}`)}
                        className={`rounded px-2.5 py-1 font-medium ${
                          activeOutputTab === `result-${idx}`
                            ? "bg-primary text-primary-foreground"
                            : "text-muted hover:bg-surface-muted"
                        }`}
                      >
                        Result {idx + 1} ({rs.rows.length})
                      </button>
                    ))}

                    {explainPlan !== null && (
                      <button
                        type="button"
                        onClick={() => setActiveOutputTab("explain")}
                        className={`rounded px-2.5 py-1 font-medium ${
                          activeOutputTab === "explain"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted hover:bg-surface-muted"
                        }`}
                      >
                        Explain Plan
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setActiveOutputTab("messages")}
                      className={`rounded px-2.5 py-1 font-medium ${
                        activeOutputTab === "messages"
                          ? "bg-primary text-primary-foreground"
                          : "text-muted hover:bg-surface-muted"
                      }`}
                    >
                      Messages ({messages.length})
                    </button>
                  </div>

                  {/* Output Content */}
                  <div className="min-h-0 flex-1 overflow-auto">
                    {activeOutputTab === "messages" ? (
                      <div className="space-y-1 p-2.5 font-mono text-xs">
                        {messages.length === 0 ? (
                          <div className="text-muted">Run a query to see output messages.</div>
                        ) : (
                          messages.map((m, idx) => (
                            <div
                              key={idx}
                              onClick={() => {
                                if (m.line) editorRef.current?.goToLine(m.line, m.col ?? 1);
                              }}
                              className={`rounded px-2 py-1 ${
                                m.line ? "cursor-pointer hover:bg-surface-muted" : ""
                              } ${
                                m.kind === "error"
                                  ? "bg-danger/10 text-danger"
                                  : m.kind === "success"
                                    ? "text-success"
                                    : "text-muted"
                              }`}
                            >
                              {m.line != null && (
                                <span className="mr-2 font-semibold underline">
                                  [{m.line}:{m.col ?? 1}]
                                </span>
                              )}
                              {m.text}
                            </div>
                          ))
                        )}
                      </div>
                    ) : activeOutputTab === "explain" ? (
                      <pre className="p-3 font-mono text-xs text-foreground whitespace-pre-wrap">
                        {explainPlan}
                      </pre>
                    ) : (
                      (() => {
                        const idx = Number(activeOutputTab.replace("result-", ""));
                        const rs = resultSets[idx];
                        return rs ? <DataGrid columns={rs.columns} rows={rs.rows} /> : null;
                      })()
                    )}
                  </div>
                </div>
              </Panel>
            </PanelGroup>
          </Panel>

          {sideDrawer !== "none" && (
            <>
              <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60" />
              <Panel defaultSize={28} minSize={20} maxSize={45}>
                <div className="flex h-full flex-col border-l border-border bg-surface text-xs">
                  <div className="border-b border-border px-3 py-2 font-semibold">
                    {sideDrawer === "history" ? "Query History" : "Saved Scripts"}
                  </div>
                  <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
                    {sideDrawer === "history"
                      ? historyItems.map((item) => (
                          <div
                            key={item.id}
                            onClick={() => updateTabSql(tab.id, item.sql)}
                            className="cursor-pointer rounded border border-border bg-background p-2 hover:border-primary"
                          >
                            <div className="flex items-center justify-between text-[10px] text-muted">
                              <Badge variant={item.success ? "success" : "danger"}>
                                {item.durationMs}ms
                              </Badge>
                              <span>{new Date(item.executedAt).toLocaleTimeString()}</span>
                            </div>
                            <pre className="mt-1 line-clamp-3 font-mono text-[11px] text-foreground">
                              {item.sql}
                            </pre>
                          </div>
                        ))
                      : savedScripts.map((s) => (
                          <div
                            key={s.id}
                            onClick={() => {
                              updateTabSql(tab.id, s.sql);
                              setScriptName(s.name);
                            }}
                            className="cursor-pointer rounded border border-border bg-background p-2 hover:border-primary"
                          >
                            <div className="font-medium text-foreground">{s.name}</div>
                            <pre className="mt-1 line-clamp-2 font-mono text-[11px] text-muted">
                              {s.sql}
                            </pre>
                          </div>
                        ))}
                  </div>
                </div>
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
    </div>
  );
}
