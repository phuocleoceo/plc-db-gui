import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Bookmark,
  Calculator,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Download,
  ExternalLink,
  Link2,
  List,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  Wrench,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import {
  CellInspector,
  CellInspectorEdgeToggle,
  type InspectedCellTarget,
} from "../components/DataGrid/CellInspector";
import { ChangesetBar } from "../components/DataGrid/ChangesetBar";
import {
  RecordViewDrawer,
  type RecordViewRowContext,
} from "../components/DataGrid/RecordViewDrawer";
import { TransactionControls } from "../components/Transaction/TransactionControls";
import { DataGrid, type GridRowIdentity } from "../components/DataGrid/DataGrid";
import { FilterBar } from "../components/DataGrid/FilterBar";
import { VirtualKeyPicker } from "../components/DataGrid/VirtualKeyPicker";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Badge, Button, ModalDialog, Select } from "../components/ui/primitives";
import {
  api,
  type ChangesetPreview,
  type ColumnFilter,
  type ColumnSort,
  type DbValue,
  type ErrorPayload,
  type KeysetCursor,
  type QueryResult,
  type RowIdentityMode,
} from "../lib/bindings";
import { formatDbValue, formatRowCount, errorText } from "../lib/format";
import { useT } from "../lib/i18n";
import { useEventCallback } from "../lib/useEventCallback";
import { useAuditStore } from "../stores/useAuditStore";
import { computeRowIdentity } from "../components/DataGrid/rowIdentity";
import {
  useChangesetStore,
  type CellEdit,
  type RowRef,
} from "../stores/useChangesetStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { tablePrefsKey, useTableViewPrefsStore } from "../stores/useTableViewPrefsStore";
import { useTransactionStore } from "../stores/useTransactionStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";

const StructureTabInline = lazy(() =>
  import("./StructureTab").then((m) => ({ default: m.StructureTab })),
);

const EMPTY_COLUMNS: QueryResult["columns"] = [];
const EMPTY_ROWS: DbValue[][] = [];
const BACKGROUND_COUNT_TIMEOUT_MS = 3000;

function hasActiveFilters(filters: ColumnFilter[]): boolean {
  return filters.some((f) => f.expression.trim().length > 0);
}

/** Key columns usable for keyset paging: primary key or unique NOT NULL key only. */
function keysetColumnsOf(res: QueryResult | null): string[] {
  if (!res) return [];
  const mode = res.rowIdentityMode;
  return mode === "primaryKey" || mode === "uniqueKey" ? (res.rowIdentityColumns ?? []) : [];
}

export function TableDataTab({ tab, isDark = false }: { tab: WorkspaceTab; isDark?: boolean }) {
  const t = useT();
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === tab.connectionId),
  );
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const setTabDirty = useWorkspaceStore((s) => s.setTabDirty);
  const pinTab = useWorkspaceStore((s) => s.pinTab);

  const defaultPageSize = useUiStore((s) => s.defaultPageSize);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);

  const initTabChangeset = useChangesetStore((s) => s.initTab);
  const bucket = useChangesetStore((s) => s.byTab[tab.id]);
  const recordCellEdit = useChangesetStore((s) => s.recordCellEdit);
  const recordCellEdits = useChangesetStore((s) => s.recordCellEdits);
  const toggleDeleteRow = useChangesetStore((s) => s.toggleDeleteRow);
  const revertRow = useChangesetStore((s) => s.revertRow);
  const setExpectedRows = useChangesetStore((s) => s.setExpectedRows);
  const addInsertedRow = useChangesetStore((s) => s.addInsertedRow);
  const updateInsertedRowCell = useChangesetStore((s) => s.updateInsertedRowCell);
  const removeInsertedRow = useChangesetStore((s) => s.removeInsertedRow);
  const undoLast = useChangesetStore((s) => s.undoLast);
  const discardTab = useChangesetStore((s) => s.discardTab);
  const toTableChangeSet = useChangesetStore((s) => s.toTableChangeSet);

  const tableName = tab.table ?? "";
  const prefsKey = tablePrefsKey(tab.connectionId, tab.schema, tableName);
  const savedPrefs = useTableViewPrefsStore((s) => s.byTable[prefsKey]);
  const updateTablePrefs = useTableViewPrefsStore((s) => s.updatePrefs);
  const addFilterPreset = useTableViewPrefsStore((s) => s.addFilterPreset);
  const deleteFilterPreset = useTableViewPrefsStore((s) => s.deleteFilterPreset);

  const [viewMode, setViewMode] = useState<"data" | "structure">("data");
  const [pageSize, setPageSize] = useState(defaultPageSize || 100);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageJumpDraft, setPageJumpDraft] = useState("1");
  const [sorts, setSorts] = useState<ColumnSort[]>(() => savedPrefs?.defaultSorts ?? []);
  const [filters, setFilters] = useState<ColumnFilter[]>(tab.initialFilters ?? []);
  const [appliedFilters, setAppliedFilters] = useState<ColumnFilter[]>(tab.initialFilters ?? []);
  const [rawWhere, setRawWhere] = useState("");
  const [appliedRawWhere, setAppliedRawWhere] = useState("");
  const [hiddenCols, setHiddenCols] = useState<ReadonlySet<string>>(
    () => new Set(savedPrefs?.hiddenColumns ?? []),
  );
  const [pinnedCols, setPinnedCols] = useState<string[]>(() => savedPrefs?.pinnedColumns ?? []);
  const [colChooserSearch, setColChooserSearch] = useState("");
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const [fkPreview, setFkPreview] = useState<{
    refTable: string;
    refColumn: string;
    value: DbValue;
    loading: boolean;
    row: Record<string, DbValue> | null;
    error: string | null;
  } | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedCellTarget | null>(null);
  const [rightPanel, setRightPanel] = useState<"none" | "inspector" | "record">("none");
  const [recordRowIdx, setRecordRowIdx] = useState<number>(0);
  const [reverseFkChoices, setReverseFkChoices] = useState<
    {
      childSchema: string | null;
      childTable: string;
      fkName: string;
      filters: ColumnFilter[];
      summary: string;
    }[]
  >([]);
  const [reverseFkOpen, setReverseFkOpen] = useState(false);
  const [previewModal, setPreviewModal] = useState<ChangesetPreview | null>(null);
  const [committing, setCommitting] = useState(false);
  /** Row whose statement failed the affected-rows guard on the last save (highlighted). */
  const [errorRowKey, setErrorRowKey] = useState<string | null>(null);
  /** U2-09: columns the user picked as a virtual key for this tab (in memory). */
  const [virtualKey, setVirtualKey] = useState<string[]>([]);

  // U-07: Cached row count per filter set (never runs COUNT(*) on every page flip)
  const [rowCount, setRowCount] = useState<number | null>(null);
  const [rowCountEstimated, setRowCountEstimated] = useState<boolean>(true);
  const [countingExact, setCountingExact] = useState<boolean>(false);
  /** The first total of this table is still loading (the page itself is already shown). */
  const [countPending, setCountPending] = useState<boolean>(false);
  /** Background exact count for a filtered view timed out: total stays unknown, paging uses `hasMore`. */
  const [countTimedOut, setCountTimedOut] = useState<boolean>(false);
  const lastCountKeyRef = useRef<string>("");
  /** Execution id of the page being loaded: replies of an older request are ignored. */
  const pageExecRef = useRef<string | null>(null);
  /** Sequence guard so a stale count (old filter / unmounted tab) never overwrites the current one. */
  const countSeqRef = useRef(0);

  useEffect(
    () => () => {
      countSeqRef.current += 1;
      if (pageExecRef.current) void api.cancelExecution(pageExecRef.current).catch(() => false);
      pageExecRef.current = null;
    },
    [],
  );

  // U-11: Keyset cursor stack for O(log N) forward/backward paging when sorted by Primary Key
  const keysetCursorsRef = useRef<Map<number, KeysetCursor>>(new Map());
  const [usedKeyset, setUsedKeyset] = useState(false);

  const readOnly = session?.readOnly ?? connection?.readOnly ?? false;
  const engine = session?.engine ?? connection?.engine ?? "postgres";
  const environment = session?.environment ?? connection?.environment ?? "dev";
  const accentColor = session?.color ?? connection?.color ?? null;
  const connName = session?.connectionName ?? connection?.name ?? "Connection";

  // Row identity (UPGRADE-2): decided by the backend per page, or a user-picked virtual key.
  const serverMode: RowIdentityMode | null = result ? (result.rowIdentityMode ?? "readOnly") : null;
  const canUseVirtualKey = serverMode === "allColumns" || serverMode === "hiddenRowId";
  const activeVirtualKey = useMemo(() => {
    const names = new Set(result?.columns.map((c) => c.name) ?? []);
    return canUseVirtualKey ? virtualKey.filter((c) => names.has(c)) : [];
  }, [canUseVirtualKey, virtualKey, result?.columns]);
  const rowIdentity = useMemo<GridRowIdentity | undefined>(() => {
    if (!result || !serverMode) return undefined;
    if (activeVirtualKey.length > 0) {
      return { mode: "virtualKey", columns: activeVirtualKey, locators: null };
    }
    return {
      mode: serverMode,
      columns: result.rowIdentityColumns ?? [],
      locators: result.rowLocators ?? null,
    };
  }, [result, serverMode, activeVirtualKey]);
  const identityLocked = serverMode === "readOnly";

  useEffect(() => {
    if (!result || !rowIdentity) return;
    initTabChangeset(tab.id, tab.schema ?? null, tableName, {
      mode: rowIdentity.mode,
      columns: rowIdentity.columns,
      columnTypes: Object.fromEntries(result.columns.map((c) => [c.name, c.dataType])),
    });
  }, [result, rowIdentity, initTabChangeset, tab.id, tab.schema, tableName]);

  const pkCols = useMemo(() => keysetColumnsOf(result), [result]);
  const counts = {
    inserts: bucket?.inserts.length ?? 0,
    updates: Object.keys(bucket?.updatesByRow ?? {}).length,
    deletes: Object.keys(bucket?.deletesByRow ?? {}).length,
  };
  const totalPendingChanges = counts.inserts + counts.updates + counts.deletes;

  // U-21: Sync tab dirty dot whenever pending changeset changes
  useEffect(() => {
    setTabDirty(tab.id, totalPendingChanges > 0);
    if (totalPendingChanges > 0 && tab.isPreview) {
      pinTab(tab.id);
    }
  }, [tab.id, tab.isPreview, totalPendingChanges, setTabDirty, pinTab]);

  // Check if current sort order is keyset-eligible (sorted strictly by PK in uniform direction, U-11)
  const keysetEligible = useMemo(() => {
    if (pkCols.length === 0 || sorts.length !== pkCols.length) return false;
    const dir = sorts[0].direction;
    return sorts.every((s, idx) => s.column === pkCols[idx] && s.direction === dir);
  }, [pkCols, sorts]);

  const filterKey = useMemo(
    () => JSON.stringify([appliedFilters, appliedRawWhere.trim()]),
    [appliedFilters, appliedRawWhere],
  );

  useEffect(() => {
    setPageJumpDraft(String(pageIndex + 1));
  }, [pageIndex]);

  const fetchData = useCallback(
    async (forceRecount = false) => {
      if (!tableName) return;
      setLoading(true);
      setError(null);
      const execId = `table-${tab.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      // A newer page, sort or filter replaces the request still running.
      if (pageExecRef.current) void api.cancelExecution(pageExecRef.current).catch(() => false);
      pageExecRef.current = execId;
      const countKey = `${tab.sessionId}:${tab.schema ?? ""}:${tableName}:${filterKey}`;
      const needsCount = forceRecount || lastCountKeyRef.current !== countKey;

      const cursor = keysetEligible ? keysetCursorsRef.current.get(pageIndex) ?? null : null;
      setUsedKeyset(Boolean(cursor));

      try {
        const res = await api.queryTablePage(tab.sessionId, execId, {
          schema: tab.schema ?? null,
          table: tableName,
          limit: pageSize,
          offset: pageIndex * pageSize,
          sorts,
          filters: appliedFilters,
          rawWhere: appliedRawWhere.trim() || null,
          // The total is loaded after the page is shown (below). Even an estimate can be
          // slow: without table statistics it becomes a COUNT(*) of up to 3 s, for which
          // Oracle also has to log in on a separate connection first.
          includeTotalCount: false,
          countMode: "none",
          keysetCursor: cursor,
        });
        if (pageExecRef.current !== execId) return;
        setResult(res);
        setErrorRowKey(null);
        setInspected(null);

        // Keyset paging needs a non-null unique key: primary key or unique NOT NULL key.
        const detectedPkCols = keysetColumnsOf(res);

        if (needsCount) {
          // A refresh keeps showing the previous total until the new one arrives.
          if (lastCountKeyRef.current !== countKey) setRowCount(null);
          lastCountKeyRef.current = countKey;
          const seq = ++countSeqRef.current;
          // U-07: catalog estimate, or a bounded exact count for a filtered view
          // (estimates know nothing about filters). Never repeated on a page flip.
          const exact = hasActiveFilters(appliedFilters) || appliedRawWhere.trim().length > 0;
          setCountTimedOut(false);
          setCountingExact(exact);
          setCountPending(true);
          void api
            .countTableRows(
              tab.sessionId,
              tab.schema ?? null,
              tableName,
              appliedFilters,
              exact,
              BACKGROUND_COUNT_TIMEOUT_MS,
              appliedRawWhere.trim() || null,
            )
            .then((countRes) => {
              if (seq !== countSeqRef.current) return;
              const unknown = countRes.timedOut || countRes.count == null;
              setRowCount(unknown ? null : (countRes.count ?? null));
              setRowCountEstimated(countRes.estimated);
              setCountTimedOut(unknown);
            })
            .catch(() => {
              if (seq !== countSeqRef.current) return;
              setRowCount(null);
              setCountTimedOut(exact);
            })
            .finally(() => {
              if (seq !== countSeqRef.current) return;
              setCountingExact(false);
              setCountPending(false);
            });
        }

        // Save keyset cursor for the next page (pageIndex + 1) when sorted by PK (U-11)
        if (
          res.hasMore &&
          res.rows.length > 0 &&
          detectedPkCols.length > 0 &&
          sorts.length === detectedPkCols.length &&
          sorts.every((s, i) => s.column === detectedPkCols[i] && s.direction === sorts[0].direction)
        ) {
          const lastRow = res.rows[res.rows.length - 1];
          const pkVals = detectedPkCols.map((pkName) => {
            const ci = res.columns.findIndex((c) => c.name === pkName);
            return ci >= 0 ? lastRow[ci] : ({ type: "null" } as DbValue);
          });
          if (pkVals.every((v) => v.type !== "null")) {
            keysetCursorsRef.current.set(pageIndex + 1, {
              columns: detectedPkCols,
              values: pkVals,
              direction: sorts[0].direction,
            });
          }
        }

        setStatusMessage(
          `${tableName}: ${res.rows.length} rows (${res.elapsedMs}ms${cursor ? " · keyset" : ""})`,
        );
      } catch (err) {
        if (pageExecRef.current !== execId) return;
        const msg = errorText(err);
        if (
          /broken pipe|connection reset|connection closed|server closed|unexpected eof|lost connection|not connected|socket closed/i.test(
            msg,
          )
        ) {
          useConnectionStore.getState().markSessionStale(tab.sessionId, true);
        }
        setError(msg);
        pushToast({ kind: "error", title: `Failed to load ${tableName}`, detail: msg });
      } finally {
        if (pageExecRef.current === execId) {
          pageExecRef.current = null;
          setLoading(false);
        }
      }
    },
    [
      tab.id,
      tab.sessionId,
      tab.schema,
      tableName,
      filterKey,
      keysetEligible,
      pageIndex,
      pageSize,
      sorts,
      appliedFilters,
      appliedRawWhere,
      setStatusMessage,
      pushToast,
    ],
  );

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  // U-21: Guard navigation/filter/refresh when unsaved changeset edits exist
  const guardUnsavedChanges = (actionLabel: string, proceed: () => void) => {
    if (totalPendingChanges === 0) {
      proceed();
      return;
    }
    requestDangerConfirm({
      title: `Discard ${totalPendingChanges} unsaved change(s)?`,
      description: `You have pending changes on "${tableName}". ${actionLabel} will keep or discard them depending on your choice.`,
      connectionId: tab.connectionId,
      connectionName: connName,
      connectionColor: accentColor,
      environment,
      confirmLabel: "Discard & Continue",
      warnings: [
        {
          kind: "UNSAVED_CHANGES",
          line: 0,
          reason: `${counts.inserts} insert(s), ${counts.updates} update(s), ${counts.deletes} delete(s) have not been committed.`,
          statementPreview: `Table: ${tableName}`,
        },
      ],
      onConfirm: () => {
        discardTab(tab.id);
        proceed();
      },
    });
  };

  // U-07: On-demand bounded exact count running in background on meta_session
  const handleExactCount = async () => {
    // Also takes over from a background estimate that is still running.
    const seq = ++countSeqRef.current;
    setCountPending(false);
    setCountingExact(true);
    try {
      const res = await api.countTableRows(
        tab.sessionId,
        tab.schema ?? null,
        tableName,
        appliedFilters,
        true,
        3000,
        appliedRawWhere.trim() || null,
      );
      if (seq !== countSeqRef.current) return;
      if (res.timedOut) {
        setCountTimedOut(rowCount == null);
        pushToast({
          kind: "warning",
          title: `Exact count timed out (>3s) on ${tableName}`,
          detail: "Showing estimated catalog count instead to avoid full-table scan overhead.",
        });
      } else if (res.count != null) {
        setRowCount(res.count);
        setRowCountEstimated(res.estimated);
        setCountTimedOut(false);
        setStatusMessage(`Exact count for ${tableName}: ${res.count.toLocaleString()} rows (${res.elapsedMs}ms)`);
      }
    } catch (err) {
      if (seq === countSeqRef.current) {
        pushToast({ kind: "error", title: "Exact count failed", detail: errorText(err) });
      }
    } finally {
      if (seq === countSeqRef.current) setCountingExact(false);
    }
  };

  const handleToggleSort = useEventCallback((column: string, multi: boolean) => {
    guardUnsavedChanges("Changing sort order", () => {
      keysetCursorsRef.current.clear();
      setPageIndex(0);
      setSorts((prev) => {
        const existing = prev.find((s) => s.column === column);
        const others = multi ? prev.filter((s) => s.column !== column) : [];
        if (!existing) return [...others, { column, direction: "asc" }];
        if (existing.direction === "asc") return [...others, { column, direction: "desc" }];
        return others;
      });
    });
  });

  const handlePreviewChangeset = async () => {
    const cs = toTableChangeSet(tab.id);
    if (!cs) return;
    try {
      const preview = await api.previewChangeset(tab.sessionId, cs);
      setPreviewModal(preview);
    } catch (err) {
      setError(errorText(err));
    }
  };

  /**
   * A checked statement matched 0 or several rows and the whole batch was rolled
   * back (U2-08). Edits are kept and the row is highlighted; for several matches
   * the user may explicitly apply the change to all of them (expected = N).
   */
  const handleAffectedRowsMismatch = (err: Partial<ErrorPayload>) => {
    const info = err.affectedRows;
    if (!info) return false;
    setErrorRowKey(info.rowKey ?? null);
    setPreviewModal(null);
    const statementNo = info.statementIndex + 1;
    if (info.actual === 0) {
      const msg =
        "Row was modified or deleted by another session (0 rows affected). " +
        "All changes were rolled back. Refresh data and retry.";
      setError(`${msg} (statement #${statementNo})`);
      pushToast({ kind: "error", title: `Nothing saved to ${tableName}`, detail: msg });
      return true;
    }
    const msg = `Statement #${statementNo} matched ${info.actual} rows instead of ${info.expected}, so the transaction was rolled back for safety.`;
    setError(msg);
    const rowKey = info.rowKey;
    if (!rowKey) {
      pushToast({ kind: "error", title: `Nothing saved to ${tableName}`, detail: msg });
      return true;
    }
    requestDangerConfirm({
      title: `${info.actual} rows match one edited row`,
      description: `${msg} The rows are indistinguishable by the columns used to identify them. Keep editing (for example pick a Virtual Key), or apply this change to every matching row.`,
      connectionId: tab.connectionId,
      connectionName: connName,
      connectionColor: accentColor,
      environment,
      readOnly,
      confirmLabel: `Apply to all ${info.actual} matching rows`,
      requireTypeObject: tableName,
      warnings: [
        {
          kind: "AFFECTED_ROWS_MISMATCH",
          line: 0,
          reason: `Expected ${info.expected} row, matched ${info.actual}. If the number of matching rows changes before saving, the save is rolled back again.`,
          statementPreview: info.sqlPreview,
          targetObject: tableName,
        },
      ],
      onConfirm: () => {
        setExpectedRows(tab.id, rowKey, info.actual);
        void handleCommitChangeset();
      },
    });
    return true;
  };

  const handleCommitChangeset = async (confirmedProd = false) => {
    const cs = toTableChangeSet(tab.id);
    if (!cs) return;
    if (environment === "prod" && !confirmedProd) {
      requestDangerConfirm({
        title: `Commit changes to Production table "${tableName}"?`,
        environment,
        requireTypeObject: tableName,
        warnings: [
          {
            kind: "CHANGESET",
            line: 1,
            reason: `This will apply ${counts.inserts} insert(s), ${counts.updates} update(s), and ${counts.deletes} delete(s) to Production.`,
            statementPreview: `${counts.inserts} INSERT, ${counts.updates} UPDATE, ${counts.deletes} DELETE on ${tableName}`,
            targetObject: tableName,
          },
        ],
        onConfirm: () => {
          void handleCommitChangeset(true);
        },
      });
      return;
    }
    setCommitting(true);
    setError(null);
    try {
      const res = await api.commitChangeset(tab.sessionId, cs, confirmedProd);
      useAuditStore.getState().record({
        connectionName: connName,
        environment,
        action: "CHANGESET",
        summary: `Saved ${res.statementsExecuted} statement(s) on ${tableName} (${res.totalRowsAffected} row(s))`,
        sqlPreview: `${counts.inserts} insert(s), ${counts.updates} update(s), ${counts.deletes} delete(s) on ${tableName}`,
        status: "success",
      });
      discardTab(tab.id);
      setPreviewModal(null);
      // Oracle (manual commit): the changes are applied in the session but stay
      // uncommitted until Commit / Rollback in the toolbar or status bar.
      const txState = await useTransactionStore.getState().refresh(tab.sessionId);
      const awaitingCommit = Boolean(txState?.manual && txState.pending);
      setStatusMessage(
        `${awaitingCommit ? "Applied (pending COMMIT)" : "Saved"} ${res.statementsExecuted} statement(s), ${res.totalRowsAffected} row(s) affected (${res.elapsedMs}ms)`,
      );
      pushToast({
        kind: awaitingCommit ? "warning" : "success",
        title: awaitingCommit
          ? `Changes to ${tableName} applied — not committed yet`
          : `Saved changes to ${tableName}`,
        detail: awaitingCommit
          ? "Press Commit to make them permanent, or Rollback to undo."
          : `${res.statementsExecuted} statement(s), ${res.totalRowsAffected} row(s) affected`,
      });
      // Always reload: a physical row id (Postgres ctid) changes on UPDATE.
      await fetchData(true);
    } catch (err) {
      const payload = (typeof err === "object" && err ? err : {}) as Partial<ErrorPayload>;
      if (payload.code === "AFFECTED_ROWS_MISMATCH" && handleAffectedRowsMismatch(payload)) {
        return;
      }
      const msg = errorText(err);
      setError(msg);
      pushToast({ kind: "error", title: `Failed to save changes to ${tableName}`, detail: msg });
    } finally {
      setCommitting(false);
    }
  };

  // Persist table view preferences (hidden/pinned columns & sorts, P3-05)
  useEffect(() => {
    if (!tableName) return;
    updateTablePrefs(prefsKey, {
      hiddenColumns: Array.from(hiddenCols),
      pinnedColumns: pinnedCols,
      defaultSorts: sorts,
    });
  }, [prefsKey, tableName, hiddenCols, pinnedCols, sorts, updateTablePrefs]);

  const handleForeignKeyJump = useEventCallback(
    (refTable: string, refColumn: string, val: DbValue) => {
      // P3-05: Quick preview popover with one-click "Open in Tab"
      setFkPreview({
        refTable,
        refColumn,
        value: val,
        loading: true,
        row: null,
        error: null,
      });
      const execId = `fk-preview-${Date.now()}`;
      void api
        .queryTablePage(tab.sessionId, execId, {
          schema: tab.schema ?? null,
          table: refTable,
          limit: 1,
          offset: 0,
          sorts: [],
          filters: [{ column: refColumn, expression: `=${formatDbValue(val)}` }],
          rawWhere: null,
          includeTotalCount: false,
          countMode: "none",
        })
        .then((res) => {
          if (res.rows.length === 0) {
            setFkPreview((prev) =>
              prev ? { ...prev, loading: false, row: null, error: "No matching parent row found." } : null,
            );
            return;
          }
          const rec: Record<string, DbValue> = {};
          res.columns.forEach((c, idx) => {
            rec[c.name] = res.rows[0][idx] ?? { type: "null" };
          });
          setFkPreview((prev) => (prev ? { ...prev, loading: false, row: rec, error: null } : null));
        })
        .catch((err) => {
          setFkPreview((prev) =>
            prev ? { ...prev, loading: false, error: errorText(err) } : null,
          );
        });
    },
  );

  // Stable grid callbacks keep the memoized DataGrid from re-rendering on unrelated state changes
  const handleGridEditCell = useCallback(
    (row: RowRef, col: string, val: DbValue) => {
      recordCellEdit(tab.id, row, col, val);
      setInspected((prev) =>
        prev && prev.rowRef?.rowKey === row.rowKey && prev.columnName === col
          ? { ...prev, value: val }
          : prev,
      );
    },
    [recordCellEdit, tab.id],
  );
  const handleGridEditInsertedCell = useCallback(
    (rowId: string, col: string, val: DbValue) => {
      updateInsertedRowCell(tab.id, rowId, col, val);
      setInspected((prev) =>
        prev && prev.clientRowId === rowId && prev.columnName === col
          ? { ...prev, value: val }
          : prev,
      );
    },
    [updateInsertedRowCell, tab.id],
  );
  const handleGridEditCells = useCallback(
    (edits: CellEdit[]) => {
      recordCellEdits(tab.id, edits);
      setInspected((prev) => {
        const edit =
          prev &&
          edits.find(
            (e) =>
              e.column === prev.columnName &&
              (e.row
                ? e.row.rowKey === prev.rowRef?.rowKey
                : e.clientRowId === prev.clientRowId),
          );
        return edit ? { ...prev, value: edit.value } : prev;
      });
    },
    [recordCellEdits, tab.id],
  );
  const handleGridToggleDeleteRow = useCallback(
    (row: RowRef) => toggleDeleteRow(tab.id, row),
    [toggleDeleteRow, tab.id],
  );
  const handleGridRevertRow = useCallback(
    (row: RowRef) => {
      revertRow(tab.id, row);
      setInspected((prev) => (prev && prev.rowRef?.rowKey === row.rowKey ? null : prev));
    },
    [revertRow, tab.id],
  );
  const handleGridRemoveInsertedRow = useCallback(
    (rowId: string) => {
      removeInsertedRow(tab.id, rowId);
      setInspected((prev) => (prev && prev.clientRowId === rowId ? null : prev));
    },
    [removeInsertedRow, tab.id],
  );
  const handleOpenInspector = useCallback((target: InspectedCellTarget) => {
    setInspected(target);
    setRightPanel("inspector");
  }, []);
  const handleInspectCell = useCallback((target: InspectedCellTarget) => {
    setInspected(target);
    setRecordRowIdx(target.rowIndex);
  }, []);
  const handleOpenRecordView = useCallback((displayRowIndex: number) => {
    setRecordRowIdx(displayRowIndex);
    setRightPanel("record");
  }, []);
  const handleShowReferencingRows = useEventCallback(async (rowCells: DbValue[]) => {
    if (!result || !tableName) return;
    try {
      const refs = await api.listReferencingTables(tab.sessionId, tab.schema ?? null, tableName);
      if (refs.length === 0) {
        pushToast({
          kind: "info",
          title: `No referencing tables found for ${tableName}`,
          detail: "No foreign keys in other tables reference this table.",
        });
        return;
      }
      const choices: {
        childSchema: string | null;
        childTable: string;
        fkName: string;
        filters: ColumnFilter[];
        summary: string;
      }[] = [];

      for (const ref of refs) {
        try {
          const struct = await api.getTableStructure(tab.sessionId, ref.schema ?? null, ref.name);
          const matchingFks = struct.foreignKeys.filter(
            (fk) => fk.refTable.toLowerCase() === tableName.toLowerCase(),
          );
          for (const fk of matchingFks) {
            const fkFilters: ColumnFilter[] = [];
            fk.columns.forEach((childCol, i) => {
              const parentCol = fk.refColumns[i];
              if (!parentCol) return;
              const parentIdx = result.columns.findIndex(
                (c) => c.name.toLowerCase() === parentCol.toLowerCase(),
              );
              const val = parentIdx >= 0 ? rowCells[parentIdx] : undefined;
              if (val && val.type !== "null") {
                fkFilters.push({ column: childCol, expression: `=${formatDbValue(val)}` });
              }
            });
            if (fkFilters.length > 0) {
              choices.push({
                childSchema: ref.schema ?? null,
                childTable: ref.name,
                fkName: fk.name,
                filters: fkFilters,
                summary: `${ref.schema ? `${ref.schema}.` : ""}${ref.name} (${fk.columns.join(", ")} → ${fk.refColumns.join(", ")})`,
              });
            }
          }
        } catch {
          // Skip child tables whose metadata couldn't be read
        }
      }

      if (choices.length === 0) {
        pushToast({
          kind: "info",
          title: "No non-null referencing key values",
          detail: `Found ${refs.length} child table(s), but the referenced column values on this row are NULL.`,
        });
        return;
      }
      if (choices.length === 1) {
        const c = choices[0];
        openTableTab({
          sessionId: tab.sessionId,
          connectionId: tab.connectionId,
          schema: c.childSchema,
          table: c.childTable,
          initialFilters: c.filters,
          preview: false,
        });
        return;
      }
      setReverseFkChoices(choices);
      setReverseFkOpen(true);
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Reverse FK lookup failed",
        detail: errorText(err),
      });
    }
  });

  // Build RecordViewDrawer row context for the active row index
  const recordRowContext = useMemo<RecordViewRowContext | null>(() => {
    if (!result || rightPanel !== "record") return null;
    const inserted = bucket?.inserts ?? [];
    const totalDisplayRows = inserted.length + result.rows.length;
    if (totalDisplayRows === 0) return null;
    const clamped = Math.max(0, Math.min(recordRowIdx, totalDisplayRows - 1));
    if (clamped < inserted.length) {
      const ins = inserted[clamped];
      return {
        displayRowIndex: clamped,
        totalDisplayRows,
        isInserted: true,
        clientRowId: ins.clientRowId,
        cells: result.columns.map((c) => ins.values[c.name] ?? { type: "null" }),
        modifiedColumns: new Set(Object.keys(ins.values)),
      };
    }
    const existingIdx = clamped - inserted.length;
    const baseCells = result.rows[existingIdx];
    if (!baseCells) return null;

    // Recompute rowKey + RowRef using shared helper consistent with DataGrid (P0-06)
    const computed = computeRowIdentity({
      cells: baseCells,
      columns: result.columns,
      mode: rowIdentity?.mode,
      keyColumns: rowIdentity?.columns ?? [],
      rowLocators: rowIdentity?.locators,
      existingIdx,
    });
    const rowKey = computed?.rowKey;
    const rowRef = computed?.rowRef;

    const patch = rowKey ? bucket?.updatesByRow[rowKey]?.changes : undefined;
    const cells = result.columns.map((c, ci) => patch?.[c.name] ?? baseCells[ci] ?? { type: "null" });
    return {
      displayRowIndex: clamped,
      totalDisplayRows,
      isInserted: false,
      rowRef,
      cells,
      modifiedColumns: new Set(patch ? Object.keys(patch) : []),
    };
  }, [result, rightPanel, bucket, recordRowIdx, rowIdentity]);
  const handleGridUndo = useEventCallback(() => {
    // The pending value of the inspected cell, `undefined` when it has none.
    const pendingValue = (cell: InspectedCellTarget): DbValue | undefined => {
      const bucket = useChangesetStore.getState().byTab[tab.id];
      if (cell.rowRef) return bucket?.updatesByRow[cell.rowRef.rowKey]?.changes[cell.columnName];
      return bucket?.inserts.find((row) => row.clientRowId === cell.clientRowId)?.values[
        cell.columnName
      ];
    };
    const before = inspected && pendingValue(inspected);
    if (undoLast(tab.id)) {
      setStatusMessage("Undid last grid edit");
      if (!inspected) return;
      const after = pendingValue(inspected);
      const rowGone =
        !!inspected.clientRowId &&
        !useChangesetStore
          .getState()
          .byTab[tab.id]?.inserts.some((row) => row.clientRowId === inspected.clientRowId);
      // Never keep showing (and offering to apply) the value that was just undone.
      if (rowGone) setInspected(null);
      else if (after !== before) setInspected(after ? { ...inspected, value: after } : null);
    }
  });
  const handleGridSave = useEventCallback(() => {
    if (totalPendingChanges > 0) void handleCommitChangeset();
  });

  const handleQuickFilter = useEventCallback((column: string, expression: string) => {
    guardUnsavedChanges("Applying quick filter", () => {
      const next = [...filters.filter((f) => f.column !== column), { column, expression }];
      setFilters(next);
      setAppliedFilters(next);
      keysetCursorsRef.current.clear();
      setPageIndex(0);
    });
  });

  const handleDuplicateRow = useEventCallback((values: Record<string, DbValue>) => {
    addInsertedRow(tab.id, values);
    setStatusMessage(`Duplicated row into pending insert on ${tableName}`);
  });

  if (viewMode === "structure") {
    return (
      <div className="flex h-full flex-col bg-background">
        <div className="flex items-center justify-between border-b border-border bg-surface px-2.5 py-1.5 text-xs">
          <div className="flex items-center gap-1 rounded border border-border bg-background p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("data")}
              className="flex items-center gap-1 rounded px-2 py-0.5 font-medium text-muted hover:bg-surface-muted hover:text-foreground"
            >
              <Table2 className="h-3 w-3" /> Data
            </button>
            <button
              type="button"
              className="flex items-center gap-1 rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground"
            >
              <Wrench className="h-3 w-3" /> Structure
            </button>
          </div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              openStructureTab({
                sessionId: tab.sessionId,
                connectionId: tab.connectionId,
                schema: tab.schema ?? null,
                table: tableName,
              })
            }
          >
            Open in Separate Tab
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          <Suspense fallback={<div className="p-4 text-xs text-muted">Loading structure...</div>}>
            <StructureTabInline tab={tab} />
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-2.5 py-1.5 text-xs">
        <div className="flex items-center gap-1.5">
          {/* Quick inline Data / Structure switch */}
          <div className="flex items-center rounded border border-border bg-background p-0.5">
            <button
              type="button"
              className="flex items-center gap-1 rounded bg-primary px-1.5 py-0.5 text-[11px] font-medium text-primary-foreground"
            >
              <Table2 className="h-3 w-3" /> {t("table.data")}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("structure")}
              title="Switch to Structure view inside this tab"
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted hover:bg-surface-muted hover:text-foreground"
            >
              <Wrench className="h-3 w-3" /> {t("table.structure")}
            </button>
          </div>
          <Button
            variant="default"
            size="xs"
            onClick={() => guardUnsavedChanges("Refreshing table data", () => void fetchData(true))}
            disabled={loading}
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {t("table.refresh")}
          </Button>
          <TransactionControls sessionId={tab.sessionId} compact />
          {!readOnly && !identityLocked && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                const initial: Record<string, DbValue> = {};
                for (const col of result?.columns ?? []) {
                  initial[col.name] = { type: "null" };
                }
                addInsertedRow(tab.id, initial);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("table.addRow")}
            </Button>
          )}
          {result && result.columns.length > 0 && (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <Button
                  variant={hiddenCols.size > 0 || pinnedCols.length > 0 ? "outline" : "ghost"}
                  size="xs"
                  title="Show/hide or pin columns"
                >
                  <Columns3 className="h-3.5 w-3.5" />
                  Columns
                  {hiddenCols.size > 0 && (
                    <Badge variant="staging">
                      {result.columns.length - hiddenCols.size}/{result.columns.length}
                    </Badge>
                  )}
                </Button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  onCloseAutoFocus={(e) => e.preventDefault()}
                  className="z-50 w-64 rounded-md border border-border bg-surface p-2 text-xs shadow-xl"
                >
                  <div className="mb-1.5 flex items-center gap-1">
                    <input
                      value={colChooserSearch}
                      onChange={(e) => setColChooserSearch(e.target.value)}
                      onKeyDown={(e) => e.stopPropagation()}
                      placeholder="Filter columns..."
                      className="h-6 flex-1 rounded border border-border bg-input px-2 text-[11px] text-foreground focus:border-primary focus:outline-none"
                    />
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setHiddenCols(new Set());
                        setPinnedCols([]);
                      }}
                    >
                      Reset
                    </Button>
                  </div>
                  <div className="max-h-60 space-y-0.5 overflow-y-auto">
                    {result.columns
                      .filter((c) =>
                        !colChooserSearch.trim()
                          ? true
                          : c.name.toLowerCase().includes(colChooserSearch.trim().toLowerCase()),
                      )
                      .map((c) => {
                        const visible = !hiddenCols.has(c.name);
                        const pinned = pinnedCols.includes(c.name);
                        return (
                          <div
                            key={c.name}
                            className="flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-surface-muted"
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={visible}
                                onChange={(e) => {
                                  const next = new Set(hiddenCols);
                                  if (e.target.checked) next.delete(c.name);
                                  else next.add(c.name);
                                  setHiddenCols(next);
                                }}
                              />
                              <span className="truncate">{c.name}</span>
                            </label>
                            <button
                              type="button"
                              title={pinned ? "Unpin column" : "Pin column to left"}
                              onClick={() =>
                                setPinnedCols((prev) =>
                                  prev.includes(c.name)
                                    ? prev.filter((x) => x !== c.name)
                                    : [...prev, c.name],
                                )
                              }
                              className={`rounded p-0.5 ${
                                pinned
                                  ? "bg-primary/15 text-primary"
                                  : "text-muted hover:text-foreground"
                              }`}
                            >
                              <Pin className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                  </div>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}
          {!readOnly && canUseVirtualKey && result && (
            <VirtualKeyPicker
              columns={result.columns}
              value={activeVirtualKey}
              disabled={loading}
              onChange={(next) =>
                guardUnsavedChanges("Changing the virtual key", () => {
                  setVirtualKey(next);
                  setErrorRowKey(null);
                })
              }
            />
          )}
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              openImportExportModal({
                mode: "export",
                sessionId: tab.sessionId,
                schema: tab.schema ?? null,
                table: tableName,
              })
            }
          >
            <Download className="h-3.5 w-3.5" />
            Export
          </Button>
          {/* Saved Filter Presets (P3-05) */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button variant="ghost" size="xs" title="Save or apply filter presets for this table">
                <Bookmark className="h-3.5 w-3.5" />
                Presets
                {(savedPrefs?.filterPresets?.length ?? 0) > 0 && (
                  <Badge variant="default">{savedPrefs?.filterPresets?.length}</Badge>
                )}
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                onCloseAutoFocus={(e) => e.preventDefault()}
                className="z-50 w-64 rounded-md border border-border bg-surface p-2 text-xs shadow-xl"
              >
                <div className="mb-1.5 flex items-center gap-1">
                  <input
                    value={presetNameDraft}
                    onChange={(e) => setPresetNameDraft(e.target.value)}
                    onKeyDown={(e) => e.stopPropagation()}
                    placeholder="Save current filter as..."
                    className="h-6 flex-1 rounded border border-border bg-input px-2 text-[11px] text-foreground focus:border-primary focus:outline-none"
                  />
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={!presetNameDraft.trim()}
                    onClick={() => {
                      addFilterPreset(prefsKey, {
                        name: presetNameDraft.trim(),
                        filters,
                        rawWhere,
                      });
                      setPresetNameDraft("");
                      pushToast({ kind: "success", title: "Saved filter preset" });
                    }}
                  >
                    Save
                  </Button>
                </div>
                {(savedPrefs?.filterPresets ?? []).length === 0 ? (
                  <div className="py-2 text-center text-[11px] text-muted">
                    No saved filter presets yet.
                  </div>
                ) : (
                  <div className="max-h-48 space-y-0.5 overflow-y-auto">
                    {(savedPrefs?.filterPresets ?? []).map((p) => (
                      <div
                        key={p.id}
                        className="flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-surface-muted"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            guardUnsavedChanges("Applying filter preset", () => {
                              keysetCursorsRef.current.clear();
                              setPageIndex(0);
                              setFilters(p.filters);
                              setAppliedFilters(p.filters);
                              setRawWhere(p.rawWhere);
                              setAppliedRawWhere(p.rawWhere);
                            })
                          }
                          className="min-w-0 flex-1 truncate text-left font-medium text-foreground"
                        >
                          {p.name}
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteFilterPreset(prefsKey, p.id)}
                          className="rounded p-0.5 text-muted hover:text-danger"
                          title="Delete preset"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        {/* Pagination + Estimated / On-demand Exact Row Count (U-07 & U-11) */}
        <div className="flex items-center gap-2 text-muted">
          {usedKeyset && <Badge variant="dev">Keyset</Badge>}
          {rowCount == null && (countingExact || countPending) ? (
            <span
              className="text-[11px] text-muted"
              title="Counting rows in the background (3s limit)"
            >
              Counting…
            </span>
          ) : rowCount != null ? (
            <span
              className="tabular-nums text-[11px] text-foreground"
              title={
                rowCountEstimated
                  ? `Estimated ~${rowCount.toLocaleString()} rows from database catalog`
                  : `Exact count: ${rowCount.toLocaleString()} rows`
              }
            >
              {formatRowCount(rowCount, rowCountEstimated)}
            </span>
          ) : countTimedOut ? (
            <span
              className="text-[11px] text-muted"
              title="Exact count timed out (>3s); use Next while more rows exist"
            >
              Total unknown{result?.hasMore ? " · more rows" : ""}
            </span>
          ) : (
            <span className="text-[11px] text-muted">Count unknown</span>
          )}
          {(rowCountEstimated || rowCount == null) && (
            <Button
              variant="ghost"
              size="xs"
              disabled={countingExact}
              onClick={() => void handleExactCount()}
              title="Run bounded COUNT(*) (3s timeout)"
            >
              {countingExact ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Calculator className="h-3 w-3" />
              )}
              Count exact
            </Button>
          )}
          <Select
            aria-label="Rows per page"
            size="xs"
            className="w-24"
            value={String(pageSize)}
            onValueChange={(val) => {
              const nextSize = Number(val);
              guardUnsavedChanges("Changing page size", () => {
                keysetCursorsRef.current.clear();
                setPageSize(nextSize);
                setPageIndex(0);
              });
            }}
            options={[50, 100, 250, 500].map((n) => ({
              value: String(n),
              label: `${n} / page`,
            }))}
          />
          <Button
            variant="outline"
            size="xs"
            aria-label="Previous page"
            disabled={pageIndex === 0 || loading}
            onClick={() =>
              guardUnsavedChanges("Switching page", () =>
                setPageIndex((p) => Math.max(0, p - 1)),
              )
            }
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <span className="flex items-center gap-1 tabular-nums text-[11px] text-foreground">
            <span>Page</span>
            <input
              type="number"
              min={1}
              aria-label="Go to page number"
              value={pageJumpDraft}
              onChange={(e) => setPageJumpDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const target = Math.max(1, Math.floor(Number(pageJumpDraft) || 1));
                  guardUnsavedChanges("Jumping to page", () => {
                    keysetCursorsRef.current.clear();
                    setPageIndex(target - 1);
                  });
                }
              }}
              onBlur={() => setPageJumpDraft(String(pageIndex + 1))}
              className="h-5 w-11 rounded border border-border bg-input px-1 text-center text-[11px] text-foreground focus:border-primary focus:outline-none"
            />
          </span>
          <Button
            variant="outline"
            size="xs"
            aria-label="Next page"
            disabled={!result?.hasMore || loading}
            onClick={() =>
              guardUnsavedChanges("Switching page", () => setPageIndex((p) => p + 1))
            }
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
          <span className="h-4 w-px bg-border" />
          <Button
            variant={rightPanel === "record" ? "primary" : "ghost"}
            size="xs"
            onClick={() => setRightPanel((p) => (p === "record" ? "none" : "record"))}
            title="Toggle Transposed Record View (vertical row editor & FK lookup)"
            aria-pressed={rightPanel === "record"}
          >
            <List className="h-3.5 w-3.5" />
            {t("table.record")}
          </Button>
          <Button
            variant={rightPanel === "inspector" ? "primary" : "ghost"}
            size="xs"
            onClick={() => setRightPanel((p) => (p === "inspector" ? "none" : "inspector"))}
            title={rightPanel === "inspector" ? "Hide Cell Inspector" : "Show Cell Inspector"}
            aria-label={rightPanel === "inspector" ? "Hide Cell Inspector" : "Show Cell Inspector"}
            aria-pressed={rightPanel === "inspector"}
          >
            {rightPanel === "inspector" ? (
              <PanelRightClose className="h-3.5 w-3.5" />
            ) : (
              <PanelRightOpen className="h-3.5 w-3.5" />
            )}
            {t("table.inspector")}
          </Button>
        </div>
      </div>

      {/* Excel-like Column Filter Bar with inline validation & custom WHERE (U-24) */}
      {result && result.columns.length > 0 && (
        <FilterBar
          columns={result.columns}
          filters={filters}
          appliedFilters={appliedFilters}
          rawWhere={rawWhere}
          onRawWhereChange={setRawWhere}
          onChange={setFilters}
          onApply={(overrideFilters, overrideRawWhere) => {
            const nextFilters = overrideFilters ?? filters;
            const nextRawWhere = overrideRawWhere !== undefined ? overrideRawWhere : rawWhere;
            guardUnsavedChanges("Applying filters", () => {
              keysetCursorsRef.current.clear();
              setPageIndex(0);
              setAppliedFilters(nextFilters);
              setAppliedRawWhere(nextRawWhere);
            });
          }}
        />
      )}

      {error && (
        <div role="alert" className="border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-xs text-danger">
          {error}
        </div>
      )}

      {/* Main Grid + Collapsible Cell Inspector (collapsed by default) */}
      <div className="flex min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="min-w-0 flex-1">
          <Panel id="table-grid" order={1} minSize={40}>
            <DataGrid
              tableName={tableName}
              engine={engine}
              columns={result?.columns ?? EMPTY_COLUMNS}
              rows={result?.rows ?? EMPTY_ROWS}
              hiddenColumns={hiddenCols}
              pinnedColumns={pinnedCols}
              initialColumnWidths={savedPrefs?.columnWidths}
              onColumnWidthsChange={(columnWidths) =>
                updateTablePrefs(prefsKey, { columnWidths })
              }
              sorts={sorts}
              editable={!readOnly && !identityLocked}
              rowIdentity={rowIdentity}
              updatesByRow={bucket?.updatesByRow}
              deletesByRow={bucket?.deletesByRow}
              errorRowKey={errorRowKey}
              insertedRows={bucket?.inserts}
              onToggleSort={handleToggleSort}
              onEditCell={handleGridEditCell}
              onEditInsertedCell={handleGridEditInsertedCell}
              onEditCells={handleGridEditCells}
              onToggleDeleteRow={handleGridToggleDeleteRow}
              onRevertRow={handleGridRevertRow}
              onRemoveInsertedRow={handleGridRemoveInsertedRow}
              onUndo={handleGridUndo}
              onSave={handleGridSave}
              onInspectCell={handleInspectCell}
              onOpenInspector={handleOpenInspector}
              onOpenRecordView={handleOpenRecordView}
              onForeignKeyJump={handleForeignKeyJump}
              onShowReferencingRows={handleShowReferencingRows}
              onQuickFilter={handleQuickFilter}
              onDuplicateRow={handleDuplicateRow}
            />
          </Panel>

          {rightPanel !== "none" && (
            <>
              <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60 transition-colors" />
              <Panel id="table-inspector" order={2} defaultSize={30} minSize={20} maxSize={55}>
                {rightPanel === "record" ? (
                  <RecordViewDrawer
                    sessionId={tab.sessionId}
                    schema={tab.schema ?? null}
                    columns={result?.columns ?? EMPTY_COLUMNS}
                    row={recordRowContext}
                    editable={!readOnly && !identityLocked}
                    onNavigateRow={(delta) =>
                      setRecordRowIdx((idx) =>
                        Math.max(
                          0,
                          Math.min(
                            idx + delta,
                            (bucket?.inserts.length ?? 0) + (result?.rows.length ?? 0) - 1,
                          ),
                        ),
                      )
                    }
                    onEditField={(colName, newVal) => {
                      if (!recordRowContext) return;
                      if (recordRowContext.isInserted && recordRowContext.clientRowId) {
                        updateInsertedRowCell(tab.id, recordRowContext.clientRowId, colName, newVal);
                      } else if (recordRowContext.rowRef) {
                        recordCellEdit(tab.id, recordRowContext.rowRef, colName, newVal);
                      }
                    }}
                    onForeignKeyJump={handleForeignKeyJump}
                    onShowReferencingRows={handleShowReferencingRows}
                    onClose={() => setRightPanel("none")}
                  />
                ) : (
                  <CellInspector
                    sessionId={tab.sessionId}
                    schema={tab.schema ?? null}
                    table={tableName}
                    target={inspected}
                    isDark={isDark}
                    editable={
                      !readOnly &&
                      !identityLocked &&
                      Boolean(inspected?.rowRef || inspected?.clientRowId)
                    }
                    onSaveValue={(newVal) => {
                      if (!inspected) return;
                      if (inspected.rowRef) {
                        recordCellEdit(tab.id, inspected.rowRef, inspected.columnName, newVal);
                        setInspected({ ...inspected, value: newVal });
                      } else if (inspected.clientRowId) {
                        updateInsertedRowCell(tab.id, inspected.clientRowId, inspected.columnName, newVal);
                        setInspected({ ...inspected, value: newVal });
                      }
                    }}
                    onClose={() => setRightPanel("none")}
                  />
                )}
              </Panel>
            </>
          )}
        </PanelGroup>

        <CellInspectorEdgeToggle
          open={rightPanel !== "none"}
          hasTarget={Boolean(inspected)}
          columnName={inspected?.columnName}
          onToggle={() => setRightPanel("inspector")}
        />
      </div>

      {/* Changeset Bar (U-21) */}
      <ChangesetBar
        inserts={counts.inserts}
        updates={counts.updates}
        deletes={counts.deletes}
        identityMode={rowIdentity?.mode ?? null}
        identityColumns={rowIdentity?.columns ?? []}
        metadataWarning={result?.metadataWarning ?? null}
        readOnly={readOnly}
        committing={committing}
        onPreviewSql={handlePreviewChangeset}
        onCommit={handleCommitChangeset}
        onDiscard={() => {
          discardTab(tab.id);
          setErrorRowKey(null);
          setInspected(null);
        }}
      />

      {/* Preview Changeset SQL Modal (U-20: clearly labeled Save Changes) */}
      <SqlPreviewModal
        open={Boolean(previewModal)}
        onOpenChange={(open) => {
          if (!open) setPreviewModal(null);
        }}
        title={`Save Changes — ${tableName}`}
        confirmLabel="Save Changes (Transaction)"
        connectionName={connName}
        connectionColor={accentColor}
        environment={environment}
        sql={previewModal?.fullScript ?? ""}
        warnings={previewModal?.warnings ?? []}
        loading={committing}
        onConfirm={handleCommitChangeset}
      />
      {/* FK Quick Preview Modal (P3-05) */}
      {fkPreview && (
        <ModalDialog
          open={true}
          onOpenChange={(open) => {
            if (!open) setFkPreview(null);
          }}
          title={`Foreign Key Preview — ${fkPreview.refTable}`}
          description={`${fkPreview.refColumn} = ${formatDbValue(fkPreview.value)}`}
          className="max-w-lg"
        >
          <div className="space-y-3 text-xs">
            {fkPreview.loading ? (
              <div className="flex items-center gap-2 py-4 text-muted">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading referenced record...
              </div>
            ) : fkPreview.error ? (
              <div className="rounded border border-danger/30 bg-danger/10 p-2.5 text-danger">
                {fkPreview.error}
              </div>
            ) : fkPreview.row ? (
              <div className="max-h-72 overflow-auto rounded border border-border">
                <table className="w-full border-collapse text-[11px]">
                  <tbody>
                    {Object.entries(fkPreview.row).map(([colName, val]) => (
                      <tr key={colName} className="border-b border-border/60">
                        <td className="w-40 bg-surface px-2.5 py-1 font-semibold text-muted">
                          {colName}
                        </td>
                        <td className="px-2.5 py-1 text-foreground break-all">
                          {val.type === "null" ? (
                            <span className="italic text-muted">NULL</span>
                          ) : (
                            formatDbValue(val)
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            <div className="flex justify-end gap-2 border-t border-border pt-2">
              <Button variant="ghost" onClick={() => setFkPreview(null)}>
                Close
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const target = fkPreview;
                  setFkPreview(null);
                  openTableTab({
                    sessionId: tab.sessionId,
                    connectionId: tab.connectionId,
                    schema: tab.schema ?? null,
                    table: target.refTable,
                    initialFilters: [
                      { column: target.refColumn, expression: `=${formatDbValue(target.value)}` },
                    ],
                    preview: false,
                  });
                }}
              >
                <ExternalLink className="h-3.5 w-3.5" /> Open in Tab
              </Button>
            </div>
          </div>
        </ModalDialog>
      )}
      {/* Reverse FK Picker Modal */}
      <ModalDialog
        open={reverseFkOpen}
        onOpenChange={setReverseFkOpen}
        title={`Referencing Tables — ${tableName}`}
        description="Choose a child table relationship to open filtered rows referencing this record."
        className="max-w-lg"
      >
        <div className="space-y-1.5">
          {reverseFkChoices.map((choice) => (
            <button
              key={`${choice.childSchema ?? ""}.${choice.childTable}.${choice.fkName}`}
              type="button"
              onClick={() => {
                setReverseFkOpen(false);
                openTableTab({
                  sessionId: tab.sessionId,
                  connectionId: tab.connectionId,
                  schema: choice.childSchema,
                  table: choice.childTable,
                  initialFilters: choice.filters,
                  preview: false,
                });
              }}
              className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-left text-xs hover:border-primary/60 hover:bg-primary/5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Link2 className="h-3.5 w-3.5 shrink-0 text-primary" />
                <div className="min-w-0">
                  <div className="truncate font-semibold text-foreground">{choice.summary}</div>
                  <div className="truncate text-[10px] text-muted">
                    FK: {choice.fkName} · Filter:{" "}
                    {choice.filters.map((f) => `${f.column} ${f.expression}`).join(" AND ")}
                  </div>
                </div>
              </div>
              <Badge>Open</Badge>
            </button>
          ))}
        </div>
      </ModalDialog>
    </div>
  );
}
