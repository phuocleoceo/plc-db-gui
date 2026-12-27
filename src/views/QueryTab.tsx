import {
  AlertTriangle,
  Bookmark,
  Download,
  History,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Play,
  PlayCircle,
  Save,
  Search,
  Sparkles,
  Square,
  Trash2,
  Wand2,
} from "lucide-react";
import { type ComponentProps, memo, useCallback, useEffect, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import {
  CellInspector,
  CellInspectorEdgeToggle,
  type InspectedCellTarget,
} from "../components/DataGrid/CellInspector";
import { DataGrid } from "../components/DataGrid/DataGrid";
import {
  SqlEditor,
  type SqlEditorHandle,
  type SqlErrorDiagnostic,
} from "../components/SqlEditor/SqlEditor";
import { Badge, Button, Input, Select } from "../components/ui/primitives";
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
import { findStatementAtCursor, utf16ToUtf8Offset } from "../lib/sqlSplit";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { useTransactionStore } from "../stores/useTransactionStore";
import { TransactionControls } from "../components/Transaction/TransactionControls";
import { useEventCallback } from "../lib/useEventCallback";
import {
  getTabSql,
  selectTabSql,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores/useWorkspaceStore";
import { errorText } from "../lib/format";

interface LogMessage {
  kind: "info" | "error" | "success";
  text: string;
  line?: number | null;
  col?: number | null;
  elapsedMs?: number;
}

/** Keep at most this many log lines; older ones are summarised as "N earlier messages hidden". */
const MAX_LOG_MESSAGES = 2000;
/** History drawer renders this many items at a time (the backend returns up to 1000). */
const HISTORY_PAGE = 200;
/** Default max rows fetched per result set in QueryTab (matches backend INITIAL_INLINE_WINDOW). */
const DEFAULT_ROW_LIMIT = 500;
const ROW_LIMIT_OPTIONS = [200, 500, 1000, 2000, 5000, 10000] as const;

/** A result set plus whether "Load more" may re-run its statement. */
type ResultSetView = QueryResult & { canLoadMore: boolean };

interface MessageLog {
  items: LogMessage[];
  /** Messages dropped from the front of `items` because of `MAX_LOG_MESSAGES`. */
  dropped: number;
}

const EMPTY_LOG: MessageLog = { items: [], dropped: 0 };

function appendToLog(prev: MessageLog, batch: LogMessage[]): MessageLog {
  if (batch.length === 0) return prev;
  const items = prev.items.concat(batch);
  if (items.length <= MAX_LOG_MESSAGES) return { items, dropped: prev.dropped };
  const overflow = items.length - MAX_LOG_MESSAGES;
  return { items: items.slice(overflow), dropped: prev.dropped + overflow };
}

/**
 * Running-query timer with its own 100ms tick so the whole QueryTab doesn't re-render.
 * Keyed by execution id: it starts counting when mounted.
 */
function ElapsedLabel() {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, []);
  return <>{(Math.max(0, now - startedAt) / 1000).toFixed(1)}s</>;
}

const MessageRow = memo(function MessageRow({
  message: m,
  onGoToLine,
}: {
  message: LogMessage;
  onGoToLine: (line: number, col: number) => void;
}) {
  return (
    <button
      type="button"
      disabled={!m.line}
      onClick={() => {
        if (m.line) onGoToLine(m.line, m.col ?? 1);
      }}
      className={`block w-full rounded px-2 py-1 text-left ${
        m.line ? "cursor-pointer hover:bg-surface-muted" : "cursor-default"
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
    </button>
  );
});

type SqlEditorProps = ComponentProps<typeof SqlEditor>;

/**
 * Subscribes to this tab's SQL text so only the editor (not the whole QueryTab,
 * result grid included) re-renders on each keystroke.
 */
function TabSqlEditor({ tabId, ...props }: Omit<SqlEditorProps, "value"> & { tabId: string }) {
  const value = useWorkspaceStore((s) => selectTabSql(s, tabId));
  return <SqlEditor value={value} {...props} />;
}

function opensTransaction(sql: string): boolean {
  const upper = sql.toUpperCase();
  const hasBegin = /\b(BEGIN|START\s+TRANSACTION)\b/.test(upper);
  const hasEnd = /\b(COMMIT|ROLLBACK)\b/.test(upper);
  return hasBegin && !hasEnd;
}

export function QueryTab({ tab, isDark }: { tab: WorkspaceTab; isDark: boolean }) {
  const editorRef = useRef<SqlEditorHandle>(null);
  const activeResultIdsRef = useRef<string[]>([]);

  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === tab.connectionId),
  );
  const schemaCache = useSchemaStore((s) => s.bySession[tab.sessionId]?.cache ?? null);
  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const markTabSaved = useWorkspaceStore((s) => s.markTabSaved);

  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const shouldSkipDangerConfirm = useUiStore((s) => s.shouldSkipDangerConfirm);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

  const [runningExecId, setRunningExecId] = useState<string | null>(null);
  const [rowLimit, setRowLimit] = useState<number>(DEFAULT_ROW_LIMIT);
  const [resultSets, setResultSets] = useState<ResultSetView[]>([]);
  const [loadingMoreIdx, setLoadingMoreIdx] = useState<number | null>(null);
  const [messageLog, setMessageLog] = useState<MessageLog>(EMPTY_LOG);
  const pendingMessagesRef = useRef<LogMessage[]>([]);
  const flushRafRef = useRef<number | null>(null);
  const [sqlErrors, setSqlErrors] = useState<SqlErrorDiagnostic[]>([]);
  const [activeOutputTab, setActiveOutputTab] = useState<string>("messages");
  const [explainPlan, setExplainPlan] = useState<string | null>(null);
  const [openTxWarning, setOpenTxWarning] = useState<boolean>(false);
  const [inspectedCell, setInspectedCell] = useState<InspectedCellTarget | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);

  const [sideDrawer, setSideDrawer] = useState<"none" | "history" | "scripts">("none");
  const [historyItems, setHistoryItems] = useState<QueryHistoryEntry[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE);
  const [historyScopeAll, setHistoryScopeAll] = useState(false);
  const [savedScripts, setSavedScripts] = useState<SavedScript[]>([]);
  const [scriptName, setScriptName] = useState(tab.title);

  const engine = session?.engine ?? connection?.engine ?? "postgres";
  const environment = session?.environment ?? connection?.environment ?? "dev";
  const accentColor = session?.color ?? connection?.color ?? null;
  const readOnly = session?.readOnly ?? connection?.readOnly ?? false;
  const connName = session?.connectionName ?? connection?.name ?? "Connection";
  const dbName = session?.database ?? connection?.database ?? null;

  // Release Rust ResultStore buffers whenever this tab unmounts (U-02)
  const releaseAllResults = useCallback(() => {
    const ids = activeResultIdsRef.current;
    activeResultIdsRef.current = [];
    for (const id of ids) {
      void api.releaseResult(id).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    return () => {
      releaseAllResults();
    };
  }, [releaseAllResults]);

  // Live elapsed timer while query is running (U-23) lives in <ElapsedLabel>

  // Execution events are buffered and flushed once per animation frame, so a big
  // script produces one render per frame instead of one render (and O(n) copy) per event.
  const flushMessages = useCallback(() => {
    flushRafRef.current = null;
    const batch = pendingMessagesRef.current;
    if (batch.length === 0) return;
    pendingMessagesRef.current = [];
    setMessageLog((prev) => appendToLog(prev, batch));
  }, []);

  const pushMessage = useCallback(
    (message: LogMessage) => {
      pendingMessagesRef.current.push(message);
      if (flushRafRef.current === null) {
        flushRafRef.current = requestAnimationFrame(flushMessages);
      }
    },
    [flushMessages],
  );

  const resetMessages = useCallback((initial: LogMessage[]) => {
    if (flushRafRef.current !== null) cancelAnimationFrame(flushRafRef.current);
    flushRafRef.current = null;
    pendingMessagesRef.current = [];
    setMessageLog(appendToLog(EMPTY_LOG, initial));
  }, []);

  useEffect(
    () => () => {
      if (flushRafRef.current !== null) cancelAnimationFrame(flushRafRef.current);
    },
    [],
  );

  useEffect(() => {
    setHistoryLimit(HISTORY_PAGE);
  }, [historyItems]);

  // Reload history when drawer search or scope changes (U-31)
  useEffect(() => {
    if (sideDrawer !== "history") return;
    const t = setTimeout(() => {
      void api
        .listQueryHistory(
          historySearch.trim() || null,
          historyScopeAll ? null : tab.connectionId,
          1000,
        )
        .then(setHistoryItems)
        .catch(() => setHistoryItems([]));
    }, 140);
    return () => clearTimeout(t);
  }, [sideDrawer, historySearch, historyScopeAll, tab.connectionId]);

  const runDirect = useCallback(
    async (
      mode: QueryExecutionMode,
      effectiveSql: string,
      cursorUtf8Offset: number,
      confirmDangerous: boolean,
    ) => {
      releaseAllResults();
      const execId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setRunningExecId(execId);
      setResultSets([]);
      setInspectedCell(null);
      setExplainPlan(null);
      setSqlErrors([]);
      setOpenTxWarning(false);
      resetMessages([{ kind: "info", text: `Running query (${mode})...` }]);

      let wasCancelled = false;
      const handleEvent = (evt: QueryExecutionEvent) => {
        switch (evt.event) {
          case "statementStarted":
            pushMessage({
              kind: "info",
              text: `[Line ${evt.data.start_line}] ${evt.data.sql_preview}`,
              line: evt.data.start_line,
            });
            break;
          case "resultSetReady":
            if (evt.data.result.resultId) {
              activeResultIdsRef.current.push(evt.data.result.resultId);
            }
            setResultSets((prev) => {
              const next = [...prev, { ...evt.data.result, canLoadMore: evt.data.can_load_more }];
              if (next.length === 1) setActiveOutputTab("result-0");
              return next;
            });
            pushMessage({
              kind: "success",
              text: `Result set ready: ${(
                evt.data.result.totalRows ?? evt.data.result.rows.length
              ).toLocaleString()} rows${evt.data.result.hasMore ? "+" : ""} (${evt.data.result.elapsedMs}ms)`,
              elapsedMs: evt.data.result.elapsedMs,
            });
            break;
          case "message":
            pushMessage({
              kind: "success",
              text: `${evt.data.text} (${evt.data.elapsed_ms}ms)`,
              elapsedMs: evt.data.elapsed_ms,
            });
            break;
          case "statementError":
            setActiveOutputTab("messages");
            pushMessage({
              kind: "error",
              text: evt.data.message,
              line: evt.data.line,
              col: evt.data.col,
            });
            if (evt.data.line) {
              setSqlErrors((prev) => [
                ...prev,
                {
                  line: evt.data.line!,
                  col: evt.data.col,
                  message: evt.data.message,
                },
              ]);
            }
            if (!evt.data.message.toLowerCase().includes("cancelled")) {
              pushToast({
                kind: "error",
                title: `Query error${evt.data.line ? ` at line ${evt.data.line}` : ""}`,
                detail: evt.data.message,
              });
            }
            break;
          case "finished":
            wasCancelled = evt.data.cancelled;
            // Oracle: DML leaves a pending transaction (COMMIT / ROLLBACK in toolbar)
            void useTransactionStore.getState().refresh(tab.sessionId);
            setStatusMessage(
              evt.data.cancelled
                ? "Query cancelled — session remains active"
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
            mode,
            cursorOffset: cursorUtf8Offset,
            maxRowsPerResult: rowLimit,
            confirmDangerous,
          },
          handleEvent,
        );
        if (wasCancelled && opensTransaction(effectiveSql)) {
          setOpenTxWarning(true);
        }
      } catch (err) {
        const payload = err as { code?: string; message?: string; detail?: string };
        if (payload?.code === "DANGEROUS_PROD_QUERY") {
          let warnings: DangerWarning[] = [];
          try {
            warnings = JSON.parse(payload.detail ?? "[]");
          } catch {
            warnings = [];
          }
          const dropOrTrunc = warnings.find(
            (w) => w.kind === "DROP" || w.kind === "TRUNCATE",
          );
          requestDangerConfirm({
            title: `Run ${warnings.length} dangerous statement(s) on ${connName}?`,
            connectionId: tab.connectionId,
            connectionName: connName,
            connectionColor: accentColor,
            databaseName: dbName,
            environment,
            readOnly,
            warnings,
            requireTypeObject:
              environment === "prod" && dropOrTrunc
                ? dropOrTrunc.targetObject ?? "CONFIRM"
                : null,
            onConfirm: () =>
              void runDirect(mode, effectiveSql, cursorUtf8Offset, true),
          });
        } else {
          const msg = payload?.message ?? errorText(err);
          setActiveOutputTab("messages");
          pushMessage({ kind: "error", text: msg });
          pushToast({
            kind: "error",
            title: "Query execution failed",
            detail: msg,
          });
        }
      } finally {
        setRunningExecId(null);
      }
    },
    [
      releaseAllResults,
      resetMessages,
      pushMessage,
      tab.sessionId,
      tab.connectionId,
      connName,
      accentColor,
      dbName,
      environment,
      readOnly,
      rowLimit,
      requestDangerConfirm,
      setStatusMessage,
      pushToast,
    ],
  );

  // U-03 + U-20: Environment-aware SQL safety guard wired before execution
  const checkSafetyAndExecute = useCallback(
    async (
      mode: QueryExecutionMode,
      effectiveSql: string,
      sqlToCheck: string,
      cursorUtf8Offset: number,
    ) => {
      if (readOnly) {
        // Still allow SELECT/EXPLAIN; Rust enforces Read-Only strictly on writes
      }
      if (engine !== "redis" && engine !== "mongoDb") {
        try {
          const check = await api.checkSqlSafety(tab.sessionId, sqlToCheck);
          if (check.isDangerous && check.warnings.length > 0) {
            const relevantWarnings =
              environment === "dev"
                ? check.warnings.filter(
                    (w) =>
                      w.kind === "DELETE_WITHOUT_WHERE" ||
                      w.kind === "UPDATE_WITHOUT_WHERE",
                  )
                : check.warnings;

            if (relevantWarnings.length > 0) {
              const kindsKey = Array.from(
                new Set(relevantWarnings.map((w) => w.kind)),
              )
                .sort()
                .join(",");
              const dontAskKey = `${tab.connectionId}:${kindsKey}`;

              if (!shouldSkipDangerConfirm(dontAskKey, environment, readOnly)) {
                const dropOrTrunc = relevantWarnings.find(
                  (w) => w.kind === "DROP" || w.kind === "TRUNCATE",
                );
                const firstTarget = relevantWarnings[0]?.targetObject;
                const actionTitle =
                  relevantWarnings.length === 1 && dropOrTrunc && firstTarget
                    ? `${dropOrTrunc.kind === "DROP" ? "Drop" : "Truncate"} "${firstTarget}" on ${connName}?`
                    : `Run ${relevantWarnings.length} dangerous statement${relevantWarnings.length > 1 ? "s" : ""} on ${connName}?`;

                requestDangerConfirm({
                  title: actionTitle,
                  connectionId: tab.connectionId,
                  connectionName: connName,
                  connectionColor: accentColor,
                  databaseName: dbName,
                  environment,
                  readOnly,
                  warnings: relevantWarnings,
                  requireTypeObject:
                    environment === "prod" && dropOrTrunc
                      ? dropOrTrunc.targetObject ?? "CONFIRM"
                      : null,
                  dontAskKey,
                  confirmLabel:
                    environment === "prod" ? "Execute on Production" : "Execute Statement",
                  onConfirm: () =>
                    void runDirect(mode, effectiveSql, cursorUtf8Offset, true),
                });
                return;
              }
            }
          }
        } catch {
          // If safety pre-check fails (e.g. non-SQL engine), Rust server-side guard still enforces safety
        }
      }

      await runDirect(mode, effectiveSql, cursorUtf8Offset, false);
    },
    [
      engine,
      tab.sessionId,
      tab.connectionId,
      environment,
      readOnly,
      connName,
      accentColor,
      dbName,
      shouldSkipDangerConfirm,
      requestDangerConfirm,
      runDirect,
    ],
  );

  // U-04: Mod-Enter -> Run selection if present, else statement at cursor (NEVER silently runs full script!)
  const handleRunCurrent = useCallback(async () => {
    const info = editorRef.current?.getSelectionInfo() ?? {
      fullText: getTabSql(tab.id),
      selectedText: "",
      hasSelection: false,
      selectionFrom: 0,
      selectionTo: 0,
      cursorOffset: 0,
    };

    if (info.hasSelection && info.selectedText.trim()) {
      editorRef.current?.flashRange(info.selectionFrom, info.selectionTo);
      await checkSafetyAndExecute("selection", info.selectedText, info.selectedText, 0);
      return;
    }

    if (engine === "redis" || engine === "mongoDb") {
      if (!info.fullText.trim()) return;
      editorRef.current?.flashRange(0, info.fullText.length);
      await checkSafetyAndExecute("all", info.fullText, info.fullText, 0);
      return;
    }

    const stmt = findStatementAtCursor(info.fullText, info.cursorOffset, engine);
    if (!stmt) {
      // U-04: Never silently run the entire script when cursor is not on a statement
      const hint = `No statement at cursor. Place cursor inside a SQL statement or press Shift+${formatShortcut("Enter")} to run all.`;
      setStatusMessage(hint);
      pushToast({ kind: "info", title: "No SQL statement at cursor", detail: hint });
      return;
    }

    editorRef.current?.flashRange(stmt.from, stmt.to);
    const utf8Offset = utf16ToUtf8Offset(info.fullText, info.cursorOffset);
    await checkSafetyAndExecute("atCursor", info.fullText, stmt.sql, utf8Offset);
  }, [tab.id, engine, checkSafetyAndExecute, setStatusMessage, pushToast]);

  // U-04: Shift-Mod-Enter -> Run entire script
  const handleRunAll = useCallback(async () => {
    const fullText = editorRef.current?.getSelectionInfo().fullText ?? getTabSql(tab.id);
    if (!fullText.trim()) return;
    editorRef.current?.flashRange(0, fullText.length);
    await checkSafetyAndExecute("all", fullText, fullText, 0);
  }, [tab.id, checkSafetyAndExecute]);

  const handleCancel = useCallback(async () => {
    if (!runningExecId) return;
    await api.cancelExecution(runningExecId);
  }, [runningExecId]);

  const handleLoadMore = async (idx: number) => {
    const rs = resultSets[idx];
    if (!rs?.resultId || loadingMoreIdx !== null) return;
    setLoadingMoreIdx(idx);
    try {
      const page = await api.fetchMoreResultRows(rs.resultId, rowLimit);
      setResultSets((prev) =>
        prev.map((item, i) =>
          i === idx
            ? {
                ...item,
                totalRows: page.totalLoaded,
                hasMore: page.hasMore,
              }
            : item,
        ),
      );
      setStatusMessage(`Loaded ${page.totalLoaded.toLocaleString()} rows in Result ${idx + 1}`);
    } catch (err) {
      pushToast({ kind: "error", title: "Failed to load more rows", detail: errorText(err) });
    } finally {
      setLoadingMoreIdx(null);
    }
  };

  const handleFormat = async () => {
    const formatted = await api.formatSqlText(getTabSql(tab.id));
    updateTabSql(tab.id, formatted);
  };

  const handleExplain = async () => {
    const info = editorRef.current?.getSelectionInfo();
    const sql = info?.fullText ?? getTabSql(tab.id);
    const targetSql = info?.hasSelection
      ? info.selectedText
      : findStatementAtCursor(sql, info?.cursorOffset ?? 0, engine)?.sql ?? sql;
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
      pushMessage({ kind: "error", text: errorText(err) });
      pushToast({ kind: "error", title: "EXPLAIN failed", detail: errorText(err) });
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
      sql: getTabSql(tab.id),
      createdAt: now,
      updatedAt: now,
    });
    markTabSaved(tab.id);
    setStatusMessage(`Saved script "${scriptName}"`);
    pushToast({ kind: "success", title: `Saved script "${scriptName}"` });
  };

  // Stable editor callbacks so the memoized SqlEditor only re-renders for its own props
  const handleEditorChange = useCallback(
    (next: string) => updateTabSql(tab.id, next),
    [updateTabSql, tab.id],
  );
  const handleEditorRunCurrent = useEventCallback(() => void handleRunCurrent());
  const handleEditorRunAll = useEventCallback(() => void handleRunAll());
  const handleEditorCancel = useEventCallback(() => void handleCancel());
  const handleEditorSave = useEventCallback(() => void handleSaveScript());
  const handleGoToLine = useCallback((line: number, col: number) => {
    editorRef.current?.goToLine(line, col);
  }, []);
  const handleOpenInspector = useCallback((target: InspectedCellTarget) => {
    setInspectedCell(target);
    setInspectorOpen(true);
  }, []);

  const messages = messageLog.items;
  const totalMessages = messageLog.items.length + messageLog.dropped;

  const handleClearHistory = () =>
    requestDangerConfirm({
      title: "Clear query history",
      description: "This removes the history of all connections. It cannot be undone.",
      warnings: [
        {
          kind: "CLEAR_HISTORY",
          line: 0,
          reason: "Every saved history entry will be deleted.",
          statementPreview: "All connections",
          targetObject: null,
        },
      ],
      confirmLabel: "Clear History",
      onConfirm: () => {
        void api
          .clearQueryHistory()
          .then(() => setHistoryItems([]))
          .catch((err) =>
            pushToast({ kind: "error", title: "Could not clear history", detail: errorText(err) }),
          );
      },
    });

  const handleDeleteScript = (script: SavedScript) =>
    requestDangerConfirm({
      title: `Delete script "${script.name}"`,
      description: "The saved script is deleted. It cannot be undone.",
      warnings: [
        {
          kind: "DELETE_SCRIPT",
          line: 0,
          reason: "This saved script will be deleted.",
          statementPreview: script.sql.slice(0, 200),
          targetObject: null,
        },
      ],
      confirmLabel: "Delete Script",
      onConfirm: () => {
        void api
          .deleteSavedScript(script.id)
          .then(() => setSavedScripts((prev) => prev.filter((s) => s.id !== script.id)))
          .catch((err) =>
            pushToast({ kind: "error", title: "Could not delete script", detail: errorText(err) }),
          );
      },
    });

  const toggleDrawer = async (kind: "history" | "scripts") => {
    if (sideDrawer === kind) {
      setSideDrawer("none");
      return;
    }
    setSideDrawer(kind);
    if (kind === "scripts") {
      setSavedScripts(await api.listSavedScripts().catch(() => []));
    }
  };

  return (
    <div
      className="flex h-full flex-col bg-background"
      onKeyDown={(e) => {
        if (e.key === "Escape" && runningExecId) {
          e.preventDefault();
          void handleCancel();
        }
      }}
    >
      {/* Query Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-2.5 py-1.5 text-xs">
        <div className="flex items-center gap-1.5">
          {!runningExecId ? (
            <>
              <Button
                variant="primary"
                size="xs"
                onClick={() => void handleRunCurrent()}
                title={`Run Selection or Statement at Cursor (${formatShortcut("Enter")})`}
              >
                <Play className="h-3.5 w-3.5" />
                Run Current
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void handleRunAll()}
                title={`Run Entire Script (Shift+${formatShortcut("Enter")})`}
              >
                <PlayCircle className="h-3.5 w-3.5" />
                Run All
              </Button>
            </>
          ) : (
            <Button
              variant="danger"
              size="xs"
              onClick={() => void handleCancel()}
              title="Cancel running query (Esc)"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <Square className="h-3 w-3" />
              Cancel (<ElapsedLabel key={runningExecId} />)
            </Button>
          )}
          <TransactionControls sessionId={tab.sessionId} />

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
                customSql: getTabSql(tab.id),
              })
            }
          >
            <Download className="h-3.5 w-3.5" />
            Export
          </Button>
          <Select
            aria-label="Row limit"
            size="xs"
            className="w-28"
            value={String(rowLimit)}
            disabled={Boolean(runningExecId)}
            onValueChange={(val) => setRowLimit(Number(val))}
            options={ROW_LIMIT_OPTIONS.map((n) => ({
              value: String(n),
              label: `Limit: ${n.toLocaleString()}`,
            }))}
          />
        </div>

        <div className="flex items-center gap-1.5">
          <Input
            value={scriptName}
            onChange={(e) => setScriptName(e.target.value)}
            aria-label="Script name"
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

      {/* U-23: Open transaction warning banner after cancel */}
      {openTxWarning && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-foreground"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 text-warning" />
            Transaction may still be open on this session — Commit or Rollback?
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setOpenTxWarning(false);
                void runDirect("all", "COMMIT;", 0, true);
              }}
            >
              COMMIT
            </Button>
            <Button
              variant="danger"
              size="xs"
              onClick={() => {
                setOpenTxWarning(false);
                void runDirect("all", "ROLLBACK;", 0, true);
              }}
            >
              ROLLBACK
            </Button>
          </div>
        </div>
      )}

      {/* Main Split: Editor + Results (+ optional History/Scripts drawer) */}
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal">
          <Panel minSize={50}>
            <PanelGroup direction="vertical">
              <Panel defaultSize={45} minSize={20}>
                <TabSqlEditor
                  tabId={tab.id}
                  editorRef={editorRef}
                  onChange={handleEditorChange}
                  engine={engine}
                  schemaCache={schemaCache}
                  isDark={isDark}
                  accentColor={accentColor}
                  errors={sqlErrors}
                  onRunCurrent={handleEditorRunCurrent}
                  onRunAll={handleEditorRunAll}
                  onCancel={runningExecId ? handleEditorCancel : undefined}
                  onSave={handleEditorSave}
                />
              </Panel>

              <PanelResizeHandle className="h-1 bg-border hover:bg-primary/60 transition-colors" />

              <Panel defaultSize={55} minSize={20}>
                <div className="flex h-full flex-col bg-background">
                  {/* Result Tabs */}
                  <div
                    role="tablist"
                    aria-label="Query results"
                    className="flex items-center justify-between gap-1 border-b border-border bg-surface px-2 py-1 text-xs"
                  >
                    <div className="flex items-center gap-1 overflow-x-auto">
                      {resultSets.map((rs, idx) => {
                        const rowTotal = rs.totalRows ?? rs.rows.length;
                        return (
                          <button
                            key={idx}
                            role="tab"
                            aria-selected={activeOutputTab === `result-${idx}`}
                            type="button"
                            onClick={() => {
                              setActiveOutputTab(`result-${idx}`);
                              setInspectedCell(null);
                            }}
                            className={`rounded px-2.5 py-1 font-medium focus-visible:ring-2 focus-visible:ring-primary/50 ${
                              activeOutputTab === `result-${idx}`
                                ? "bg-primary text-primary-foreground"
                                : "text-muted hover:bg-surface-muted"
                            }`}
                          >
                            Result {idx + 1} ({rowTotal.toLocaleString()}
                            {rs.hasMore ? "+" : ""})
                          </button>
                        );
                      })}

                      {explainPlan !== null && (
                        <button
                          role="tab"
                          aria-selected={activeOutputTab === "explain"}
                          type="button"
                          onClick={() => setActiveOutputTab("explain")}
                          className={`rounded px-2.5 py-1 font-medium focus-visible:ring-2 focus-visible:ring-primary/50 ${
                            activeOutputTab === "explain"
                              ? "bg-primary text-primary-foreground"
                              : "text-muted hover:bg-surface-muted"
                          }`}
                        >
                          Explain Plan
                        </button>
                      )}

                      <button
                        role="tab"
                        aria-selected={activeOutputTab === "messages"}
                        type="button"
                        onClick={() => setActiveOutputTab("messages")}
                        className={`rounded px-2.5 py-1 font-medium focus-visible:ring-2 focus-visible:ring-primary/50 ${
                          activeOutputTab === "messages"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted hover:bg-surface-muted"
                        }`}
                      >
                        Messages ({totalMessages})
                      </button>
                    </div>

                    {/* U-02: Load more rows + Cell Inspector toggle when viewing a result grid */}
                    {activeOutputTab.startsWith("result-") &&
                      (() => {
                        const idx = Number(activeOutputTab.replace("result-", ""));
                        const rs = resultSets[idx];
                        if (!rs) return null;
                        return (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {rs.hasMore && rs.canLoadMore && (
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={loadingMoreIdx === idx}
                                onClick={() => void handleLoadMore(idx)}
                              >
                                {loadingMoreIdx === idx && (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                )}
                                Load +{rowLimit.toLocaleString()} more
                              </Button>
                            )}
                            {rs.hasMore && !rs.canLoadMore && (
                              <span
                                className="text-[11px] text-muted"
                                title="Loading more would run this statement again, and it may modify data. Raise the row limit before running it instead."
                              >
                                First {(rs.totalRows ?? rs.rows.length).toLocaleString()} rows only
                              </span>
                            )}
                            <Button
                              variant={inspectorOpen ? "primary" : "ghost"}
                              size="xs"
                              onClick={() => setInspectorOpen((o) => !o)}
                              title={inspectorOpen ? "Hide Cell Inspector" : "Show Cell Inspector"}
                              aria-label={inspectorOpen ? "Hide Cell Inspector" : "Show Cell Inspector"}
                              aria-pressed={inspectorOpen}
                            >
                              {inspectorOpen ? (
                                <PanelRightClose className="h-3.5 w-3.5" />
                              ) : (
                                <PanelRightOpen className="h-3.5 w-3.5" />
                              )}
                              Inspector
                            </Button>
                          </div>
                        );
                      })()}
                  </div>

                  {/* Output Content */}
                  <div className="min-h-0 flex-1 overflow-auto">
                    {activeOutputTab === "messages" ? (
                      <div className="space-y-1 p-2.5 text-xs">
                        {messages.length === 0 ? (
                          <div className="text-muted">
                            Press {formatShortcut("Enter")} to run statement at cursor, or Shift+
                            {formatShortcut("Enter")} to run all.
                          </div>
                        ) : (
                          <>
                            {messageLog.dropped > 0 && (
                              <div className="px-2 py-1 text-[11px] italic text-muted">
                                {messageLog.dropped.toLocaleString()} earlier message
                                {messageLog.dropped === 1 ? "" : "s"} hidden
                              </div>
                            )}
                            {messages.map((m, idx) => (
                              <MessageRow
                                key={messageLog.dropped + idx}
                                message={m}
                                onGoToLine={handleGoToLine}
                              />
                            ))}
                          </>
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
                        return rs ? (
                          <div className="flex h-full min-h-0">
                            <PanelGroup direction="horizontal" className="min-w-0 flex-1">
                              <Panel id="query-result-grid" order={1} minSize={40}>
                                <DataGrid
                                  engine={engine}
                                  columns={rs.columns}
                                  rows={rs.rows}
                                  resultId={rs.resultId}
                                  totalRowCount={rs.totalRows ?? rs.rows.length}
                                  onInspectCell={setInspectedCell}
                                  onOpenInspector={handleOpenInspector}
                                />
                              </Panel>
                              {inspectorOpen && (
                                <>
                                  <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60 transition-colors" />
                                  <Panel
                                    id="query-result-inspector"
                                    order={2}
                                    defaultSize={30}
                                    minSize={20}
                                    maxSize={55}
                                  >
                                    <CellInspector
                                      target={inspectedCell}
                                      isDark={isDark}
                                      editable={false}
                                      onClose={() => setInspectorOpen(false)}
                                    />
                                  </Panel>
                                </>
                              )}
                            </PanelGroup>
                            <CellInspectorEdgeToggle
                              open={inspectorOpen}
                              hasTarget={Boolean(inspectedCell)}
                              columnName={inspectedCell?.columnName}
                              onToggle={() => setInspectorOpen(true)}
                            />
                          </div>
                        ) : null;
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
                  <div className="flex items-center justify-between border-b border-border px-3 py-2 font-semibold">
                    <span>
                      {sideDrawer === "history"
                        ? `Query History (${historyItems.length})`
                        : `Saved Scripts (${savedScripts.length})`}
                    </span>
                    {sideDrawer === "history" && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setHistoryScopeAll((v) => !v)}
                          className="rounded border border-border px-1.5 py-0.5 text-[10px] font-normal text-muted hover:bg-surface-muted hover:text-foreground"
                        >
                          {historyScopeAll ? "All connections" : "This connection"}
                        </button>
                        <button
                          type="button"
                          onClick={handleClearHistory}
                          title="Clear history of all connections"
                          aria-label="Clear history of all connections"
                          className="rounded border border-border p-0.5 text-muted hover:bg-surface-muted hover:text-danger"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  {sideDrawer === "history" && (
                    <div className="border-b border-border p-2">
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
                        <Input
                          value={historySearch}
                          onChange={(e) => setHistorySearch(e.target.value)}
                          placeholder="Search history..."
                          aria-label="Search query history"
                          className="h-6 pl-7 text-[11px]"
                        />
                      </div>
                    </div>
                  )}

                  <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
                    {sideDrawer === "history"
                      ? historyItems.slice(0, historyLimit).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => updateTabSql(tab.id, item.sql)}
                            className="block w-full cursor-pointer rounded border border-border bg-background p-2 text-left hover:border-primary focus-visible:ring-2 focus-visible:ring-primary/50"
                          >
                            <div className="flex items-center justify-between gap-1 text-[10px] text-muted">
                              <div className="flex items-center gap-1">
                                <Badge variant={item.success ? "success" : "danger"}>
                                  {item.durationMs}ms
                                </Badge>
                                {item.rowsAffected != null && (
                                  <span>{item.rowsAffected.toLocaleString()} rows</span>
                                )}
                                {item.database && (
                                  <span className="truncate">{item.database}</span>
                                )}
                              </div>
                              <span>{new Date(item.executedAt).toLocaleTimeString()}</span>
                            </div>
                            <pre className="mt-1 line-clamp-3 font-mono text-[11px] text-foreground">
                              {item.sql}
                            </pre>
                            {item.errorMessage && (
                              <div className="mt-1 truncate text-[10px] text-danger">
                                {item.errorMessage}
                              </div>
                            )}
                          </button>
                        ))
                      : savedScripts.map((s) => (
                          <div key={s.id} className="relative">
                            <button
                              type="button"
                              onClick={() => {
                                updateTabSql(tab.id, s.sql);
                                setScriptName(s.name);
                              }}
                              className="block w-full cursor-pointer rounded border border-border bg-background p-2 pr-7 text-left hover:border-primary focus-visible:ring-2 focus-visible:ring-primary/50"
                            >
                              <div className="font-medium text-foreground">{s.name}</div>
                              <pre className="mt-1 line-clamp-2 font-mono text-[11px] text-muted">
                                {s.sql}
                              </pre>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteScript(s)}
                              title="Delete script"
                              aria-label={`Delete script ${s.name}`}
                              className="absolute right-1.5 top-1.5 rounded p-0.5 text-muted hover:text-danger"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        ))}
                    {sideDrawer === "history" && historyItems.length > historyLimit && (
                      <button
                        type="button"
                        onClick={() => setHistoryLimit((n) => n + HISTORY_PAGE)}
                        className="block w-full rounded border border-dashed border-border p-1.5 text-center text-[11px] text-muted hover:bg-surface-muted hover:text-foreground"
                      >
                        Show {Math.min(HISTORY_PAGE, historyItems.length - historyLimit)} more (
                        {(historyItems.length - historyLimit).toLocaleString()} hidden)
                      </button>
                    )}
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
