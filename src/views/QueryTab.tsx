import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  AlertTriangle,
  BarChart3,
  Bookmark,
  Bot,
  Code2,
  Download,
  FileDown,
  FileUp,
  GitCompare,
  History,
  Layers,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  PinOff,
  Play,
  PlayCircle,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Square,
  Star,
  Table2,
  Trash2,
  Wand2,
} from "lucide-react";
import { type ComponentProps, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ExplainPlanTree } from "../components/Explain/ExplainPlanTree";
import {
  CellInspector,
  CellInspectorEdgeToggle,
  type InspectedCellTarget,
} from "../components/DataGrid/CellInspector";
import { DataGrid } from "../components/DataGrid/DataGrid";
import { QuickChartView } from "../components/DataGrid/QuickChartView";
import { AiAssistantDrawer } from "../components/SqlEditor/AiAssistantDrawer";
import {
  SqlEditor,
  type SqlEditorHandle,
  type SqlErrorDiagnostic,
} from "../components/SqlEditor/SqlEditor";
import { expandSnippetPlainText, getAllSnippets } from "../components/SqlEditor/sqlSnippets";
import { Badge, Button, Input, ModalDialog, Select } from "../components/ui/primitives";
import {
  api,
  type DangerWarning,
  type QueryExecutionEvent,
  type DbValue,
  type QueryExecutionMode,
  type QueryHistoryEntry,
  type QueryResult,
  type SavedScript,
} from "../lib/bindings";
import { formatShortcut } from "../lib/shortcuts";
import { findStatementAtCursor, utf16ToUtf8Offset } from "../lib/sqlSplit";
import { useAuditStore } from "../stores/useAuditStore";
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
import { errorText, formatDbValue, formatGridSelection } from "../lib/format";
import { useT } from "../lib/i18n";
import {
  buildSwitchContextSql,
  extractSqlParameters,
  substituteSqlParameters,
  type SqlParamType,
} from "../lib/sqlHelpers";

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

interface PinnedResultSet {
  id: string;
  label: string;
  pinnedAt: string;
  columns: QueryResult["columns"];
  rows: QueryResult["rows"];
}

const LEGACY_STARRED_HISTORY_KEY = "plc-db-gui:starred-history";

function isWriteOrDdlSql(sql: string): boolean {
  return /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|MERGE|REPLACE|GRANT|REVOKE)\b/i.test(
    sql,
  );
}

function looksLikeConnectionDrop(msg: string): boolean {
  return /broken pipe|connection reset|connection closed|server closed|unexpected eof|lost connection|not connected|socket closed|channel closed/i.test(
    msg,
  );
}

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

export function QueryTab({
  tab,
  isDark,
  isActive = true,
}: {
  tab: WorkspaceTab;
  isDark: boolean;
  isActive?: boolean;
}) {
  const t = useT();
  const editorRef = useRef<SqlEditorHandle>(null);
  const activeResultIdsRef = useRef<string[]>([]);

  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === tab.connectionId),
  );
  const schemaMeta = useSchemaStore((s) => s.bySession[tab.sessionId]);
  const schemaCache = schemaMeta?.cache ?? null;
  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const markTabSaved = useWorkspaceStore((s) => s.markTabSaved);

  const editorFontSize = useUiStore((s) => s.editorFontSize);
  const defaultRowLimit = useUiStore((s) => s.defaultRowLimit);
  const promptSqlParameters = useUiStore((s) => s.promptSqlParameters);
  const queryTimeoutSeconds = useUiStore((s) => s.queryTimeoutSeconds);
  const customSnippets = useUiStore((s) => s.customSnippets);
  const aiEnabled = useUiStore((s) => s.aiConfig.enabled);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const shouldSkipDangerConfirm = useUiStore((s) => s.shouldSkipDangerConfirm);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

  const [runningExecId, setRunningExecId] = useState<string | null>(null);
  const [rowLimit, setRowLimit] = useState<number>(defaultRowLimit || DEFAULT_ROW_LIMIT);
  const [resultSets, setResultSets] = useState<ResultSetView[]>([]);
  const [loadingMoreIdx, setLoadingMoreIdx] = useState<number | null>(null);
  const [messageLog, setMessageLog] = useState<MessageLog>(EMPTY_LOG);
  const pendingMessagesRef = useRef<LogMessage[]>([]);
  const flushRafRef = useRef<number | null>(null);
  const [sqlErrors, setSqlErrors] = useState<SqlErrorDiagnostic[]>([]);
  const [activeOutputTab, setActiveOutputTab] = useState<string>("messages");
  const [explainPlan, setExplainPlan] = useState<string | null>(null);
  const [openTxWarning, setOpenTxWarning] = useState<boolean>(false);
  const [activeContext, setActiveContext] = useState<string>("");
  const [inspectedCell, setInspectedCell] = useState<InspectedCellTarget | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);
  const [resultViewMode, setResultViewMode] = useState<"grid" | "chart" | "diff">("grid");
  const [pinnedResults, setPinnedResults] = useState<PinnedResultSet[]>([]);
  const [diffPinnedId, setDiffPinnedId] = useState<string>("");
  const [watchSeconds, setWatchSeconds] = useState<number>(0);

  // Remember last used parameter values & types per tab (P3-03)
  const paramPresetRef = useRef<{
    values: Record<string, string>;
    types: Record<string, SqlParamType>;
  }>({ values: {}, types: {} });

  // Parameterized query prompt state
  const [paramPrompt, setParamPrompt] = useState<{
    params: string[];
    values: Record<string, string>;
    types: Record<string, SqlParamType>;
    mode: QueryExecutionMode;
    effectiveSql: string;
    sqlToCheck: string;
    cursorUtf8Offset: number;
  } | null>(null);

  const [sideDrawer, setSideDrawer] = useState<"none" | "history" | "scripts" | "ai">("none");
  const [historyItems, setHistoryItems] = useState<QueryHistoryEntry[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [historyFilter, setHistoryFilter] = useState<"all" | "starred" | "success" | "error">("all");
  const [starredHistory, setStarredHistory] = useState<Set<string>>(() => new Set());
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE);
  const [historyScopeAll, setHistoryScopeAll] = useState(false);
  const [savedScripts, setSavedScripts] = useState<SavedScript[]>([]);
  const [scriptSearch, setScriptSearch] = useState("");
  const [scriptName, setScriptName] = useState(tab.title);
  const [scriptFolder, setScriptFolder] = useState("");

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

  // Reload history & SQLite-persisted starred IDs when drawer opens (U-31)
  useEffect(() => {
    if (sideDrawer !== "history") return;
    void (async () => {
      try {
        if (typeof window !== "undefined") {
          const legacyRaw = window.localStorage.getItem(LEGACY_STARRED_HISTORY_KEY);
          if (legacyRaw) {
            try {
              const ids = JSON.parse(legacyRaw) as unknown;
              if (Array.isArray(ids)) {
                for (const id of ids) {
                  if (typeof id === "string") {
                    await api.toggleStarredHistory(id, true).catch(() => undefined);
                  }
                }
              }
            } catch {
              // ignore
            }
            window.localStorage.removeItem(LEGACY_STARRED_HISTORY_KEY);
          }
        }
        const starred = await api.listStarredHistory();
        setStarredHistory(new Set(starred));
      } catch {
        // ignore
      }
    })();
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
      let timedOut = false;
      const timeoutHandle =
        queryTimeoutSeconds > 0
          ? setTimeout(() => {
              timedOut = true;
              void api.cancelExecution(execId).catch(() => false);
            }, queryTimeoutSeconds * 1000)
          : null;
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
        if (timedOut) {
          pushToast({
            kind: "warning",
            title: `Query timed out after ${queryTimeoutSeconds}s`,
            detail: "You can adjust or disable the query timeout guard in Settings.",
          });
        }
        if (wasCancelled && opensTransaction(effectiveSql)) {
          setOpenTxWarning(true);
        }
        if (!wasCancelled && isWriteOrDdlSql(effectiveSql)) {
          useAuditStore.getState().record({
            connectionName: connName,
            environment,
            action: "DML",
            summary: `Executed write/DDL SQL on ${dbName ?? connName}`,
            sqlPreview: effectiveSql.slice(0, 600),
            status: "success",
          });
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
          if (looksLikeConnectionDrop(msg)) {
            useConnectionStore.getState().markSessionStale(tab.sessionId, true);
          }
          setActiveOutputTab("messages");
          pushMessage({ kind: "error", text: msg });
          pushToast({
            kind: "error",
            title: "Query execution failed",
            detail: msg,
          });
        }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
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
      queryTimeoutSeconds,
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
      skipParamCheck = false,
    ) => {
      if (
        !skipParamCheck &&
        promptSqlParameters &&
        engine !== "redis" &&
        engine !== "mongoDb"
      ) {
        const params = extractSqlParameters(sqlToCheck);
        if (params.length > 0) {
          const initialValues: Record<string, string> = {};
          const initialTypes: Record<string, SqlParamType> = {};
          for (const p of params) {
            initialValues[p] = paramPresetRef.current.values[p] ?? "";
            initialTypes[p] = paramPresetRef.current.types[p] ?? "auto";
          }
          setParamPrompt({
            params,
            values: initialValues,
            types: initialTypes,
            mode,
            effectiveSql,
            sqlToCheck,
            cursorUtf8Offset,
          });
          return;
        }
      }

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
      promptSqlParameters,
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

  const handleExplain = async (analyze = false, confirmedProd = false) => {
    const info = editorRef.current?.getSelectionInfo();
    const sql = info?.fullText ?? getTabSql(tab.id);
    const targetSql = info?.hasSelection
      ? info.selectedText
      : findStatementAtCursor(sql, info?.cursorOffset ?? 0, engine)?.sql ?? sql;
    if (!targetSql.trim()) return;

    if (analyze) {
      if (environment === "prod" && !confirmedProd) {
        requestDangerConfirm({
          title: `Run EXPLAIN ANALYZE on Production (${connName})?`,
          description:
            "EXPLAIN ANALYZE actually executes the statement on the server to measure real timing and row counts.",
          connectionId: tab.connectionId,
          connectionName: connName,
          connectionColor: accentColor,
          databaseName: dbName,
          environment,
          readOnly,
          confirmLabel: "Run EXPLAIN ANALYZE",
          warnings: [
            {
              kind: "EXPLAIN_ANALYZE",
              line: 0,
              reason:
                "EXPLAIN ANALYZE executes the query on the server (wrapped in ROLLBACK on PostgreSQL).",
              statementPreview: targetSql.slice(0, 300),
              targetObject: null,
            },
          ],
          onConfirm: () => void handleExplain(true, true),
        });
        return;
      }
      const cleanStmt = targetSql.trim().replace(/;+\s*$/, "");
      let analyzeSql: string;
      if (engine === "postgres") {
        // Wrap in BEGIN ... ROLLBACK so DML in EXPLAIN ANALYZE never persists
        analyzeSql = `BEGIN;\nEXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${cleanStmt};\nROLLBACK;`;
      } else if (engine === "mySql") {
        analyzeSql = `EXPLAIN ANALYZE ${cleanStmt};`;
      } else {
        await handleExplain(false);
        return;
      }
      const execId = `explain-analyze-${Date.now()}`;
      setRunningExecId(execId);
      try {
        let collected = "";
        await api.executeScript(
          {
            sessionId: tab.sessionId,
            executionId: execId,
            sql: analyzeSql,
            mode: "all",
            cursorOffset: 0,
            maxRowsPerResult: 500,
            confirmDangerous: confirmedProd,
          },
          (evt) => {
            if (evt.event === "resultSetReady") {
              const lines = evt.data.result.rows
                .map((row) => row.map((c) => formatDbValue(c)).join("\t"))
                .join("\n");
              if (lines) collected = lines;
              if (evt.data.result.resultId) {
                void api.releaseResult(evt.data.result.resultId).catch(() => undefined);
              }
            }
          },
        );
        if (collected) {
          setExplainPlan(collected);
          setActiveOutputTab("explain");
          setStatusMessage("EXPLAIN ANALYZE completed");
        }
      } catch (err) {
        setActiveOutputTab("messages");
        pushMessage({ kind: "error", text: errorText(err) });
        pushToast({ kind: "error", title: "EXPLAIN ANALYZE failed", detail: errorText(err) });
      } finally {
        setRunningExecId(null);
      }
      return;
    }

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
    const resolvedName = scriptName.trim() || tab.title;
    try {
      const saved = await api.saveScript({
        id: tab.savedScriptId ?? "",
        name: resolvedName,
        folder: scriptFolder.trim() || null,
        connectionId: tab.connectionId,
        sql: getTabSql(tab.id),
        createdAt: now,
        updatedAt: now,
      });
      useWorkspaceStore.getState().updateTabMeta(tab.id, {
        savedScriptId: saved.id,
        title: saved.name,
      });
      markTabSaved(tab.id);
      setStatusMessage(`Saved script "${saved.name}"`);
      pushToast({ kind: "success", title: `Saved script "${saved.name}"` });
      if (sideDrawer === "scripts") {
        setSavedScripts(await api.listSavedScripts().catch(() => []));
      }
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Failed to save script",
        detail: errorText(err),
      });
    }
  };

  const handleOpenSqlFile = async () => {
    const chosen = await api.pickOpenFile("SQL Scripts", ["sql", "txt"]);
    if (!chosen) return;
    try {
      const content = await api.readTextFile(chosen);
      updateTabSql(tab.id, content);
      const base = chosen.split(/[\\/]/).pop() ?? tab.title;
      setScriptName(base);
      setStatusMessage(`Opened ${base}`);
    } catch (err) {
      pushToast({ kind: "error", title: "Could not open SQL file", detail: errorText(err) });
    }
  };

  const handleSaveSqlToDisk = async () => {
    const defaultFile = `${(scriptName.trim() || tab.title).replace(/[^a-zA-Z0-9._-]+/g, "_")}.sql`;
    const chosen = await api.pickSaveFile(
      defaultFile.endsWith(".sql.sql") ? defaultFile.slice(0, -4) : defaultFile,
      "SQL Script",
      ["sql"],
    );
    if (!chosen) return;
    try {
      await api.writeExportFile(chosen, getTabSql(tab.id), false);
      markTabSaved(tab.id);
      setStatusMessage(`Saved SQL to ${chosen}`);
      pushToast({ kind: "success", title: "Saved SQL file", detail: chosen });
    } catch (err) {
      pushToast({ kind: "error", title: "Failed to save SQL file", detail: errorText(err) });
    }
  };

  const contextOptions = useMemo(() => {
    if (engine === "mssql") {
      return (schemaMeta?.databases ?? []).map((d) => ({ value: d.name, label: d.name }));
    }
    if (engine === "postgres" || engine === "mySql" || engine === "oracle" || engine === "duckDb") {
      return (schemaMeta?.schemas ?? []).map((s) => ({ value: s.name, label: s.name }));
    }
    return [];
  }, [engine, schemaMeta]);

  const handleSwitchContext = async (target: string) => {
    const kind = engine === "mssql" ? "database" : "schema";
    const sql = buildSwitchContextSql(engine, target, kind);
    if (!sql) return;
    setActiveContext(target);
    await runDirect("all", sql, 0, true);
    setStatusMessage(`Active ${kind} switched to ${target}`);
  };

  const loadAllRowsFromResultStore = async (rs: ResultSetView, idx: number, maxRows = 50_000) => {
    if (!rs.resultId) return rs.rows;
    const total = Math.min(rs.totalRows ?? rs.rows.length, maxRows);
    if (rs.rows.length >= total) return rs.rows;
    const all: DbValue[][] = [...rs.rows];
    const batchSize = 2000;
    let offset = all.length;
    while (offset < total) {
      const chunk = await api.getResultRows(rs.resultId, offset, Math.min(batchSize, total - offset));
      if (chunk.rows.length === 0) break;
      all.push(...chunk.rows);
      offset += chunk.rows.length;
    }
    setResultSets((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, rows: all } : item)),
    );
    return all;
  };

  const handleExportResultSetDirect = async (rs: ResultSetView, idx: number, fmt: "csv" | "json" | "sqlInsert") => {
    const ext = fmt === "sqlInsert" ? "sql" : fmt;
    const chosen = await api.pickSaveFile(
      `query_result_${idx + 1}.${ext}`,
      ext.toUpperCase(),
      [ext],
    );
    if (!chosen) return;
    try {
      let content: string;
      let exportedCount = rs.rows.length;
      if (rs.resultId && (rs.totalRows ?? rs.rows.length) > rs.rows.length && rs.columns.length > 0) {
        const total = rs.totalRows ?? rs.rows.length;
        const copyFmt = fmt === "sqlInsert" ? "sqlInsert" : fmt;
        content = await api.copyResultRange(
          rs.resultId,
          [
            {
              r1: 0,
              c1: 0,
              r2: total - 1,
              c2: rs.columns.length - 1,
            },
          ],
          copyFmt,
          `result_${idx + 1}`,
        );
        exportedCount = total;
      } else {
        const colIndices = rs.columns.map((_, i) => i);
        content = formatGridSelection(
          `result_${idx + 1}`,
          rs.columns,
          rs.rows,
          colIndices,
          fmt,
          engine,
        );
      }
      await api.writeExportFile(chosen, content, false);
      pushToast({
        kind: "success",
        title: `Exported Result ${idx + 1} (${exportedCount.toLocaleString()} rows)`,
        detail: chosen,
      });
    } catch (err) {
      pushToast({ kind: "error", title: "Export failed", detail: errorText(err) });
    }
  };

  const filteredSavedScripts = useMemo(() => {
    const needle = scriptSearch.trim().toLowerCase();
    if (!needle) return savedScripts;
    return savedScripts.filter(
      (s) =>
        s.name.toLowerCase().includes(needle) ||
        (s.folder ?? "").toLowerCase().includes(needle) ||
        s.sql.toLowerCase().includes(needle),
    );
  }, [savedScripts, scriptSearch]);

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

  const filteredHistoryItems = useMemo(() => {
    return historyItems.filter((item) => {
      if (historyFilter === "starred") return starredHistory.has(item.id);
      if (historyFilter === "success") return item.success;
      if (historyFilter === "error") return !item.success;
      return true;
    });
  }, [historyItems, historyFilter, starredHistory]);

  const toggleStarHistory = (id: string) => {
    const willStar = !starredHistory.has(id);
    setStarredHistory((prev) => {
      const next = new Set(prev);
      if (willStar) next.add(id);
      else next.delete(id);
      return next;
    });
    void api.toggleStarredHistory(id, willStar).catch(() => undefined);
  };

  const snippetsForEngine = useMemo(
    () => getAllSnippets(engine, customSnippets),
    [engine, customSnippets],
  );

  // Live Watch Mode (auto-refresh current query at fixed interval while idle)
  const watchRunRef = useRef<() => void>(() => {});
  watchRunRef.current = () => {
    if (!runningExecId) {
      void handleRunCurrent();
    }
  };
  useEffect(() => {
    if (watchSeconds <= 0 || !isActive) return;
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      watchRunRef.current();
    }, watchSeconds * 1000);
    return () => clearInterval(id);
  }, [watchSeconds, isActive]);

  const handlePinResultSet = (rs: ResultSetView, idx: number) => {
    const id = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const snapshot: PinnedResultSet = {
      id,
      label: `Pinned #${pinnedResults.length + 1} (Result ${idx + 1})`,
      pinnedAt: new Date().toLocaleTimeString(),
      columns: rs.columns,
      rows: rs.rows.slice(0, 2000),
    };
    setPinnedResults((prev) => [...prev, snapshot]);
    if (!diffPinnedId) setDiffPinnedId(id);
    pushToast({
      kind: "success",
      title: `Pinned Result ${idx + 1}`,
      detail: `${snapshot.rows.length.toLocaleString()} rows saved for comparison.`,
    });
  };

  const toggleDrawer = async (kind: "history" | "scripts" | "ai") => {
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
                {t("query.runCurrent")}
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void handleRunAll()}
                title={`Run Entire Script (Shift+${formatShortcut("Enter")})`}
              >
                <PlayCircle className="h-3.5 w-3.5" />
                {t("query.runAll")}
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

          {contextOptions.length > 0 && (
            <div className="flex items-center gap-1" title="Switch active schema/database">
              <Layers className="h-3.5 w-3.5 text-muted" />
              <Select
                aria-label="Active schema or database"
                size="xs"
                className="w-32"
                value={activeContext || contextOptions[0]?.value || ""}
                disabled={Boolean(runningExecId)}
                onValueChange={(val) => void handleSwitchContext(val)}
                options={contextOptions}
              />
            </div>
          )}

          <Button variant="ghost" size="xs" onClick={() => void handleExplain(false)} disabled={Boolean(runningExecId)}>
            <Sparkles className="h-3.5 w-3.5" />
            {t("query.explain")}
          </Button>
          {(engine === "postgres" || engine === "mySql") && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void handleExplain(true)}
              disabled={Boolean(runningExecId)}
              title="Run EXPLAIN ANALYZE (executes query for actual timing & row counts)"
            >
              Analyze
            </Button>
          )}
          <Button variant="ghost" size="xs" onClick={handleFormat}>
            <Wand2 className="h-3.5 w-3.5" />
            {t("query.format")}
          </Button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button variant="ghost" size="xs" title="Insert SQL snippet">
                <Code2 className="h-3.5 w-3.5" />
                {t("query.snippets")}
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="z-50 max-h-80 w-72 overflow-y-auto rounded-md border border-border bg-surface p-1 text-xs shadow-xl">
                {snippetsForEngine.map((sn) => (
                  <DropdownMenu.Item
                    key={sn.id}
                    onSelect={() => {
                      editorRef.current?.insertText(expandSnippetPlainText(sn.sql));
                    }}
                    className="flex cursor-pointer flex-col gap-0.5 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">{sn.label}</span>
                      <code className="rounded bg-surface-muted px-1 text-[10px] text-primary">
                        {sn.trigger}
                      </code>
                    </div>
                    {sn.description && (
                      <span className="truncate text-[10px] text-muted">{sn.description}</span>
                    )}
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
          <Button variant="ghost" size="xs" onClick={() => void handleOpenSqlFile()} title="Open .sql file from disk">
            <FileUp className="h-3.5 w-3.5" />
            Open
          </Button>
          <Button variant="ghost" size="xs" onClick={() => void handleSaveSqlToDisk()} title="Save .sql file to disk">
            <FileDown className="h-3.5 w-3.5" />
            Save As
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
          <div className="flex items-center gap-1" title="Auto-refresh Watch Mode">
            <RefreshCw
              className={`h-3 w-3 ${watchSeconds > 0 ? "animate-spin text-primary" : "text-muted"}`}
            />
            <Select
              aria-label="Watch mode auto-refresh interval"
              size="xs"
              className="w-24"
              value={String(watchSeconds)}
              onValueChange={(v) => setWatchSeconds(Number(v))}
              options={[
                { value: "0", label: "Watch: Off" },
                { value: "2", label: "Every 2s" },
                { value: "5", label: "Every 5s" },
                { value: "10", label: "Every 10s" },
                { value: "30", label: "Every 30s" },
              ]}
            />
          </div>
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
            {t("query.save")}
          </Button>
          <Button
            variant={sideDrawer === "ai" ? "primary" : "ghost"}
            size="xs"
            onClick={() => void toggleDrawer("ai")}
            title={aiEnabled ? "AI SQL Assistant" : "AI SQL Assistant (Off — configure in Settings)"}
          >
            <Bot className="h-3.5 w-3.5" />
            AI
          </Button>
          <Button
            variant={sideDrawer === "history" ? "primary" : "ghost"}
            size="xs"
            onClick={() => void toggleDrawer("history")}
          >
            <History className="h-3.5 w-3.5" />
            {t("query.history")}
          </Button>
          <Button
            variant={sideDrawer === "scripts" ? "primary" : "ghost"}
            size="xs"
            onClick={() => void toggleDrawer("scripts")}
          >
            <Bookmark className="h-3.5 w-3.5" />
            {t("query.scripts")}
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
                  fontSize={editorFontSize}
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

                      {pinnedResults.map((pin) => (
                        <span
                          key={pin.id}
                          className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                            activeOutputTab === `pinned-${pin.id}`
                              ? "bg-amber-500 text-white"
                              : "bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setActiveOutputTab(`pinned-${pin.id}`);
                              setInspectedCell(null);
                            }}
                            className="inline-flex items-center gap-1"
                          >
                            <Pin className="h-3 w-3" />
                            {pin.label} ({pin.rows.length})
                          </button>
                          <button
                            type="button"
                            title="Unpin result"
                            onClick={() => {
                              setPinnedResults((prev) => prev.filter((p) => p.id !== pin.id));
                              if (activeOutputTab === `pinned-${pin.id}`) {
                                setActiveOutputTab(resultSets.length > 0 ? "result-0" : "messages");
                              }
                            }}
                            className="ml-0.5 rounded p-0.5 opacity-80 hover:opacity-100"
                          >
                            <PinOff className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      ))}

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
                            <div className="flex items-center rounded border border-border bg-background p-0.5">
                              <button
                                type="button"
                                onClick={() => setResultViewMode("grid")}
                                className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  resultViewMode === "grid"
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted hover:text-foreground"
                                }`}
                              >
                                <Table2 className="h-3 w-3" /> Grid
                              </button>
                              <button
                                type="button"
                                onClick={() => setResultViewMode("chart")}
                                className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  resultViewMode === "chart"
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted hover:text-foreground"
                                }`}
                              >
                                <BarChart3 className="h-3 w-3" /> Chart
                              </button>
                              {pinnedResults.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!diffPinnedId && pinnedResults[0]) {
                                      setDiffPinnedId(pinnedResults[0].id);
                                    }
                                    setResultViewMode("diff");
                                  }}
                                  className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    resultViewMode === "diff"
                                      ? "bg-primary text-primary-foreground"
                                      : "text-muted hover:text-foreground"
                                  }`}
                                >
                                  <GitCompare className="h-3 w-3" /> Diff
                                </button>
                              )}
                            </div>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => handlePinResultSet(rs, idx)}
                              title="Pin this result set so it stays visible when you re-run"
                            >
                              <Pin className="h-3.5 w-3.5" />
                              Pin
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => void handleExportResultSetDirect(rs, idx, "csv")}
                              title="Export this result set directly as CSV (without re-running query)"
                            >
                              <Download className="h-3.5 w-3.5" />
                              CSV
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => void handleExportResultSetDirect(rs, idx, "json")}
                              title="Export this result set directly as JSON (without re-running query)"
                            >
                              JSON
                            </Button>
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
                      <ExplainPlanTree planText={explainPlan ?? ""} />
                    ) : activeOutputTab.startsWith("pinned-") ? (
                      (() => {
                        const pinId = activeOutputTab.replace("pinned-", "");
                        const pin = pinnedResults.find((p) => p.id === pinId);
                        if (!pin) return null;
                        return (
                          <div className="flex h-full flex-col">
                            <div className="flex items-center justify-between border-b border-border bg-amber-500/5 px-3 py-1 text-[11px] text-muted">
                              <span>
                                Pinned snapshot at {pin.pinnedAt} · {pin.rows.length.toLocaleString()} rows
                              </span>
                            </div>
                            <div className="min-h-0 flex-1">
                              <DataGrid
                                engine={engine}
                                columns={pin.columns}
                                rows={pin.rows}
                                onInspectCell={setInspectedCell}
                                onOpenInspector={handleOpenInspector}
                              />
                            </div>
                          </div>
                        );
                      })()
                    ) : (
                      (() => {
                        const idx = Number(activeOutputTab.replace("result-", ""));
                        const rs = resultSets[idx];
                        if (!rs) return null;
                        if (resultViewMode === "chart") {
                          const totalStored = rs.totalRows ?? rs.rows.length;
                          const isPartial = totalStored > rs.rows.length && Boolean(rs.resultId);
                          return (
                            <div className="flex h-full flex-col">
                              {isPartial && (
                                <div className="flex items-center justify-between border-b border-border bg-amber-500/10 px-3 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                                  <span>
                                    Showing first {rs.rows.length.toLocaleString()} of{" "}
                                    {totalStored.toLocaleString()} rows
                                  </span>
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    onClick={() => void loadAllRowsFromResultStore(rs, idx, 50_000)}
                                  >
                                    Load all rows (up to 50,000)
                                  </Button>
                                </div>
                              )}
                              <div className="min-h-0 flex-1">
                                <QuickChartView
                                  columns={rs.columns}
                                  rows={rs.rows}
                                  title={`${scriptName || "query"}_result_${idx + 1}`}
                                />
                              </div>
                            </div>
                          );
                        }
                        if (resultViewMode === "diff" && pinnedResults.length > 0) {
                          const targetPin =
                            pinnedResults.find((p) => p.id === diffPinnedId) ?? pinnedResults[0];
                          return (
                            <ResultDiffView
                              resultIndex={idx}
                              columns={rs.columns}
                              currentRows={rs.rows}
                              targetPin={targetPin}
                              pinnedResults={pinnedResults}
                              onSelectPin={setDiffPinnedId}
                            />
                          );
                        }
                        return (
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
                        );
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
                {sideDrawer === "ai" ? (
                  <AiAssistantDrawer
                    engine={engine}
                    schemaCache={schemaCache}
                    getCurrentSql={() => getTabSql(tab.id)}
                    explainPlan={explainPlan}
                    lastError={sqlErrors[0]?.message ?? null}
                    onInsertSql={(sql) => editorRef.current?.insertText(sql)}
                    onReplaceSql={(sql) => updateTabSql(tab.id, sql)}
                    onClose={() => setSideDrawer("none")}
                  />
                ) : (
                <div className="flex h-full flex-col border-l border-border bg-surface text-xs">
                  <div className="flex items-center justify-between border-b border-border px-3 py-2 font-semibold">
                    <span>
                      {sideDrawer === "history"
                        ? `Query History (${filteredHistoryItems.length})`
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

                  {sideDrawer === "scripts" && (
                    <div className="space-y-1.5 border-b border-border p-2">
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
                        <Input
                          value={scriptSearch}
                          onChange={(e) => setScriptSearch(e.target.value)}
                          placeholder="Search scripts or folders..."
                          aria-label="Search saved scripts"
                          className="h-6 pl-7 text-[11px]"
                        />
                      </div>
                      <Input
                        value={scriptFolder}
                        onChange={(e) => setScriptFolder(e.target.value)}
                        placeholder="Folder for saved script (optional)..."
                        aria-label="Script folder"
                        className="h-6 text-[11px]"
                      />
                    </div>
                  )}

                  {sideDrawer === "history" && (
                    <div className="space-y-1.5 border-b border-border p-2">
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
                      <div className="flex gap-1">
                        {(["all", "starred", "success", "error"] as const).map((f) => (
                          <button
                            key={f}
                            type="button"
                            onClick={() => setHistoryFilter(f)}
                            className={`rounded px-1.5 py-0.5 text-[10px] capitalize ${
                              historyFilter === f
                                ? "bg-primary text-primary-foreground"
                                : "border border-border text-muted hover:text-foreground"
                            }`}
                          >
                            {f}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
                    {sideDrawer === "history"
                      ? filteredHistoryItems.slice(0, historyLimit).map((item) => {
                          const isStarred = starredHistory.has(item.id);
                          return (
                            <div
                              key={item.id}
                              className="rounded border border-border bg-background p-2 hover:border-primary/60"
                            >
                              <div className="flex items-center justify-between gap-1 text-[10px] text-muted">
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => toggleStarHistory(item.id)}
                                    title={isStarred ? "Unstar query" : "Star favorite query"}
                                    className={`rounded p-0.5 ${
                                      isStarred ? "text-amber-500" : "text-muted hover:text-foreground"
                                    }`}
                                  >
                                    <Star
                                      className="h-3 w-3"
                                      fill={isStarred ? "currentColor" : "none"}
                                    />
                                  </button>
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
                              <button
                                type="button"
                                onClick={() => updateTabSql(tab.id, item.sql)}
                                className="mt-1 block w-full text-left"
                                title="Click to replace editor SQL"
                              >
                                <pre className="line-clamp-3 text-[11px] text-foreground">
                                  {item.sql}
                                </pre>
                              </button>
                              {item.errorMessage && (
                                <div className="mt-1 truncate text-[10px] text-danger">
                                  {item.errorMessage}
                                </div>
                              )}
                              <div className="mt-1.5 flex justify-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => editorRef.current?.appendText(item.sql)}
                                  className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted hover:bg-surface-muted hover:text-foreground"
                                >
                                  <Plus className="h-2.5 w-2.5" /> Append
                                </button>
                                <button
                                  type="button"
                                  onClick={() => updateTabSql(tab.id, item.sql)}
                                  className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted hover:bg-surface-muted hover:text-foreground"
                                >
                                  Load
                                </button>
                              </div>
                            </div>
                          );
                        })
                      : filteredSavedScripts.map((s) => (
                          <div key={s.id} className="relative">
                            <button
                              type="button"
                              onClick={() => {
                                updateTabSql(tab.id, s.sql);
                                setScriptName(s.name);
                                setScriptFolder(s.folder ?? "");
                              }}
                              className="block w-full cursor-pointer rounded border border-border bg-background p-2 pr-7 text-left hover:border-primary focus-visible:ring-2 focus-visible:ring-primary/50"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium text-foreground">
                                  {s.name}
                                </span>
                                {s.folder && (
                                  <Badge variant="default" className="text-[9px]">
                                    {s.folder}
                                  </Badge>
                                )}
                              </div>
                              <pre className="mt-1 line-clamp-2 text-[11px] text-muted">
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
                    {sideDrawer === "history" && filteredHistoryItems.length > historyLimit && (
                      <button
                        type="button"
                        onClick={() => setHistoryLimit((n) => n + HISTORY_PAGE)}
                        className="block w-full rounded border border-dashed border-border p-1.5 text-center text-[11px] text-muted hover:bg-surface-muted hover:text-foreground"
                      >
                        Show {Math.min(HISTORY_PAGE, filteredHistoryItems.length - historyLimit)} more (
                        {(filteredHistoryItems.length - historyLimit).toLocaleString()} hidden)
                      </button>
                    )}
                  </div>
                </div>
                )}
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>

      {/* Parameterized Query Prompt Modal (P3-03) */}
      {paramPrompt && (
        <ModalDialog
          open={true}
          onOpenChange={(open) => {
            if (!open) setParamPrompt(null);
          }}
          title="Bind Query Parameters"
          description="Enter values and types for detected SQL parameters before executing."
          className="max-w-lg"
        >
          <form
            className="space-y-2.5 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              const p = paramPrompt;
              // Persist preset values & types for this tab
              paramPresetRef.current = {
                values: { ...paramPresetRef.current.values, ...p.values },
                types: { ...paramPresetRef.current.types, ...p.types },
              };
              const boundEffective = substituteSqlParameters(
                p.effectiveSql,
                p.values,
                undefined,
                p.types,
              );
              const boundCheck = substituteSqlParameters(
                p.sqlToCheck,
                p.values,
                undefined,
                p.types,
              );
              setParamPrompt(null);
              void checkSafetyAndExecute(
                p.mode === "atCursor" ? "all" : p.mode,
                p.mode === "atCursor" ? boundCheck : boundEffective,
                boundCheck,
                0,
                true,
              );
            }}
          >
            {paramPrompt.params.map((param, idx) => (
              <div key={param} className="flex items-center gap-2">
                <code className="w-24 shrink-0 truncate font-semibold text-primary" title={param}>
                  {param}
                </code>
                <Input
                  autoFocus={idx === 0}
                  disabled={paramPrompt.types[param] === "null"}
                  value={paramPrompt.values[param] ?? ""}
                  onChange={(e) =>
                    setParamPrompt((prev) =>
                      prev
                        ? { ...prev, values: { ...prev.values, [param]: e.target.value } }
                        : null,
                    )
                  }
                  placeholder={
                    paramPrompt.types[param] === "null"
                      ? "NULL"
                      : "Enter value (leading-zero stays string in Auto)..."
                  }
                  className="flex-1"
                />
                <Select
                  size="xs"
                  aria-label={`Type for ${param}`}
                  className="w-24 shrink-0"
                  value={paramPrompt.types[param] ?? "auto"}
                  onValueChange={(v) =>
                    setParamPrompt((prev) =>
                      prev
                        ? {
                            ...prev,
                            types: { ...prev.types, [param]: v as SqlParamType },
                          }
                        : null,
                    )
                  }
                  options={[
                    { value: "auto", label: "Auto" },
                    { value: "string", label: "String" },
                    { value: "number", label: "Number" },
                    { value: "null", label: "NULL" },
                    { value: "raw", label: "Raw SQL" },
                  ]}
                />
              </div>
            ))}
            <div className="flex justify-end gap-2 border-t border-border pt-2">
              <Button type="button" variant="ghost" onClick={() => setParamPrompt(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  const p = paramPrompt;
                  setParamPrompt(null);
                  void checkSafetyAndExecute(
                    p.mode,
                    p.effectiveSql,
                    p.sqlToCheck,
                    p.cursorUtf8Offset,
                    true,
                  );
                }}
              >
                Run As-Is
              </Button>
              <Button type="submit" variant="primary">
                <Play className="h-3.5 w-3.5" /> Run With Values
              </Button>
            </div>
          </form>
        </ModalDialog>
      )}
    </div>
  );
}

interface DiffEntry {
  kind: "added" | "removed" | "same";
  row: DbValue[];
}

function ResultDiffView({
  resultIndex,
  columns,
  currentRows,
  targetPin,
  pinnedResults,
  onSelectPin,
}: {
  resultIndex: number;
  columns: QueryResult["columns"];
  currentRows: DbValue[][];
  targetPin: PinnedResultSet;
  pinnedResults: PinnedResultSet[];
  onSelectPin: (id: string) => void;
}) {
  const [onlyChanged, setOnlyChanged] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  const { entries, addedCount, removedCount, sameCount } = useMemo(() => {
    const serializeRow = (r: DbValue[]) =>
      r.map((c) => (c.type === "null" ? "⟨NULL⟩" : formatDbValue(c))).join("\u001f");
    const pinMap = new Map<string, number>();
    for (const r of targetPin.rows) {
      const k = serializeRow(r);
      pinMap.set(k, (pinMap.get(k) ?? 0) + 1);
    }
    const curMap = new Map<string, number>();
    for (const r of currentRows) {
      const k = serializeRow(r);
      curMap.set(k, (curMap.get(k) ?? 0) + 1);
    }
    const added: DiffEntry[] = [];
    const removed: DiffEntry[] = [];
    const same: DiffEntry[] = [];
    for (const r of currentRows) {
      const k = serializeRow(r);
      const left = pinMap.get(k) ?? 0;
      if (left > 0) {
        pinMap.set(k, left - 1);
        same.push({ kind: "same", row: r });
      } else {
        added.push({ kind: "added", row: r });
      }
    }
    for (const r of targetPin.rows) {
      const k = serializeRow(r);
      const left = curMap.get(k) ?? 0;
      if (left > 0) {
        curMap.set(k, left - 1);
      } else {
        removed.push({ kind: "removed", row: r });
      }
    }
    return {
      entries: onlyChanged ? [...added, ...removed] : [...added, ...removed, ...same],
      addedCount: added.length,
      removedCount: removed.length,
      sameCount: same.length,
    };
  }, [currentRows, targetPin, onlyChanged]);

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 26,
    overscan: 20,
  });

  return (
    <div className="flex h-full flex-col text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface/60 px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="text-muted">Comparing Result {resultIndex + 1} vs</span>
          <Select
            size="xs"
            className="w-48"
            value={targetPin.id}
            onValueChange={onSelectPin}
            options={pinnedResults.map((p) => ({
              value: p.id,
              label: `${p.label} (${p.pinnedAt})`,
            }))}
          />
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted">
            <input
              type="checkbox"
              checked={onlyChanged}
              onChange={(e) => setOnlyChanged(e.target.checked)}
            />
            Only changed rows
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="success">+{addedCount} Added</Badge>
          <Badge variant="danger">-{removedCount} Removed</Badge>
          <Badge variant="default">{sameCount} Same</Badge>
        </div>
      </div>

      {entries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-muted">
          Both result sets are identical ({sameCount} rows).
        </div>
      ) : (
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
          <div className="sticky top-0 z-10 flex border-b border-border bg-surface text-[11px] font-medium text-muted">
            <div className="w-12 shrink-0 px-2 py-1">Diff</div>
            {columns.map((c, ci) => (
              <div key={`${ci}:${c.name}`} className="w-40 shrink-0 truncate px-2 py-1">
                {c.name}
              </div>
            ))}
          </div>
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
            {virtualizer.getVirtualItems().map((vRow) => {
              const entry = entries[vRow.index];
              const bgClass =
                entry.kind === "added"
                  ? "bg-emerald-500/10"
                  : entry.kind === "removed"
                    ? "bg-red-500/10"
                    : "";
              const markClass =
                entry.kind === "added"
                  ? "text-emerald-600"
                  : entry.kind === "removed"
                    ? "text-danger"
                    : "text-muted";
              return (
                <div
                  key={vRow.key}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: `${vRow.size}px`,
                    transform: `translateY(${vRow.start}px)`,
                  }}
                  className={`flex items-center border-b border-border/50 text-[11px] ${bgClass}`}
                >
                  <div className={`w-12 shrink-0 px-2 font-bold ${markClass}`}>
                    {entry.kind === "added" ? "+" : entry.kind === "removed" ? "-" : "="}
                  </div>
                  {entry.row.map((cell, ci) => (
                    <div key={ci} className="w-40 shrink-0 truncate px-2">
                      {cell.type === "null" ? "NULL" : formatDbValue(cell)}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
