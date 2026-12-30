import {
  Calculator,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import {
  CellInspector,
  CellInspectorEdgeToggle,
  type InspectedCellTarget,
} from "../components/DataGrid/CellInspector";
import { ChangesetBar } from "../components/DataGrid/ChangesetBar";
import { TransactionControls } from "../components/Transaction/TransactionControls";
import { DataGrid, type GridRowIdentity } from "../components/DataGrid/DataGrid";
import { FilterBar } from "../components/DataGrid/FilterBar";
import { VirtualKeyPicker } from "../components/DataGrid/VirtualKeyPicker";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Badge, Button, Select } from "../components/ui/primitives";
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
import { useEventCallback } from "../lib/useEventCallback";
import { useChangesetStore, type CellEdit, type RowRef } from "../stores/useChangesetStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useTransactionStore } from "../stores/useTransactionStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";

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
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === tab.connectionId),
  );
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const setTabDirty = useWorkspaceStore((s) => s.setTabDirty);
  const pinTab = useWorkspaceStore((s) => s.pinTab);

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

  const [pageSize, setPageSize] = useState(100);
  const [pageIndex, setPageIndex] = useState(0);
  const [sorts, setSorts] = useState<ColumnSort[]>([]);
  const [filters, setFilters] = useState<ColumnFilter[]>(tab.initialFilters ?? []);
  const [appliedFilters, setAppliedFilters] = useState<ColumnFilter[]>(tab.initialFilters ?? []);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedCellTarget | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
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

  const tableName = tab.table ?? "";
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

  const filterKey = useMemo(() => JSON.stringify(appliedFilters), [appliedFilters]);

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
          const exact = hasActiveFilters(appliedFilters);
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

  const handleCommitChangeset = async () => {
    const cs = toTableChangeSet(tab.id);
    if (!cs) return;
    setCommitting(true);
    setError(null);
    try {
      const res = await api.commitChangeset(tab.sessionId, cs);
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

  const handleForeignKeyJump = useEventCallback(
    (refTable: string, refColumn: string, val: DbValue) => {
      openTableTab({
        sessionId: tab.sessionId,
        connectionId: tab.connectionId,
        schema: tab.schema ?? null,
        table: refTable,
        initialFilters: [{ column: refColumn, expression: `=${formatDbValue(val)}` }],
        preview: false,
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
    setInspectorOpen(true);
  }, []);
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

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-2.5 py-1.5 text-xs">
        <div className="flex items-center gap-1.5">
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
            Refresh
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
              Add Row
            </Button>
          )}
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
            <Wrench className="h-3.5 w-3.5" />
            Structure
          </Button>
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
          <span className="tabular-nums text-[11px] text-foreground">Page {pageIndex + 1}</span>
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
      </div>

      {/* Excel-like Column Filter Bar with inline validation (U-24) */}
      {result && result.columns.length > 0 && (
        <FilterBar
          columns={result.columns}
          filters={filters}
          appliedFilters={appliedFilters}
          onChange={setFilters}
          onApply={(overrideFilters) => {
            const nextFilters = overrideFilters ?? filters;
            guardUnsavedChanges("Applying filters", () => {
              keysetCursorsRef.current.clear();
              setPageIndex(0);
              setAppliedFilters(nextFilters);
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
              onInspectCell={setInspected}
              onOpenInspector={handleOpenInspector}
              onForeignKeyJump={handleForeignKeyJump}
            />
          </Panel>

          {inspectorOpen && (
            <>
              <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60 transition-colors" />
              <Panel id="table-inspector" order={2} defaultSize={30} minSize={20} maxSize={55}>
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
                  onClose={() => setInspectorOpen(false)}
                />
              </Panel>
            </>
          )}
        </PanelGroup>

        <CellInspectorEdgeToggle
          open={inspectorOpen}
          hasTarget={Boolean(inspected)}
          columnName={inspected?.columnName}
          onToggle={() => setInspectorOpen(true)}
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
    </div>
  );
}
