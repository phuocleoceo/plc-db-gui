import {
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Plus,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import {
  CellInspector,
  type InspectedCellTarget,
} from "../components/DataGrid/CellInspector";
import { ChangesetBar } from "../components/DataGrid/ChangesetBar";
import { DataGrid } from "../components/DataGrid/DataGrid";
import { FilterBar } from "../components/DataGrid/FilterBar";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Button } from "../components/ui/primitives";
import {
  api,
  type ChangesetPreview,
  type ColumnFilter,
  type ColumnSort,
  type DbValue,
  type QueryResult,
} from "../lib/bindings";
import { formatDbValue } from "../lib/format";
import { useChangesetStore } from "../stores/useChangesetStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";

export function TableDataTab({ tab }: { tab: WorkspaceTab }) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);

  const initTabChangeset = useChangesetStore((s) => s.initTab);
  const bucket = useChangesetStore((s) => s.byTab[tab.id]);
  const recordCellEdit = useChangesetStore((s) => s.recordCellEdit);
  const toggleDeleteRow = useChangesetStore((s) => s.toggleDeleteRow);
  const addInsertedRow = useChangesetStore((s) => s.addInsertedRow);
  const updateInsertedRowCell = useChangesetStore((s) => s.updateInsertedRowCell);
  const removeInsertedRow = useChangesetStore((s) => s.removeInsertedRow);
  const discardTab = useChangesetStore((s) => s.discardTab);
  const toTableChangeSet = useChangesetStore((s) => s.toTableChangeSet);

  const [pageSize, setPageSize] = useState(100);
  const [pageIndex, setPageIndex] = useState(0);
  const [sorts, setSorts] = useState<ColumnSort[]>([]);
  const [filters, setFilters] = useState<ColumnFilter[]>(tab.initialFilters ?? []);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<InspectedCellTarget | null>(null);
  const [previewModal, setPreviewModal] = useState<ChangesetPreview | null>(null);
  const [committing, setCommitting] = useState(false);

  const tableName = tab.table ?? "";
  const readOnly = session?.readOnly ?? false;

  const fetchData = useCallback(async () => {
    if (!tableName) return;
    setLoading(true);
    setError(null);
    const execId = `table-${tab.id}-${Date.now()}`;
    try {
      const res = await api.queryTablePage(tab.sessionId, execId, {
        schema: tab.schema ?? null,
        table: tableName,
        limit: pageSize,
        offset: pageIndex * pageSize,
        sorts,
        filters,
        includeTotalCount: true,
      });
      setResult(res);
      const pkCols = res.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
      initTabChangeset(tab.id, tab.schema ?? null, tableName, pkCols);
      setStatusMessage(
        `${tableName}: ${res.rows.length} rows (${res.elapsedMs}ms)`,
      );
    } catch (err) {
      setError(typeof err === "object" && err && "message" in err ? String(err.message) : String(err));
    } finally {
      setLoading(false);
    }
  }, [tab.id, tab.sessionId, tab.schema, tableName, pageSize, pageIndex, sorts, filters, initTabChangeset, setStatusMessage]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  const handleToggleSort = (column: string, multi: boolean) => {
    setPageIndex(0);
    setSorts((prev) => {
      const existing = prev.find((s) => s.column === column);
      const others = multi ? prev.filter((s) => s.column !== column) : [];
      if (!existing) return [...others, { column, direction: "asc" }];
      if (existing.direction === "asc") return [...others, { column, direction: "desc" }];
      return others;
    });
  };

  const handlePreviewChangeset = async () => {
    const cs = toTableChangeSet(tab.id);
    if (!cs) return;
    try {
      const preview = await api.previewChangeset(tab.sessionId, cs);
      setPreviewModal(preview);
    } catch (err) {
      setError(String(err));
    }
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
      setStatusMessage(
        `Committed ${res.statementsExecuted} statement(s), ${res.totalRowsAffected} row(s) affected (${res.elapsedMs}ms)`,
      );
      await fetchData();
    } catch (err) {
      setError(typeof err === "object" && err && "message" in err ? String(err.message) : String(err));
    } finally {
      setCommitting(false);
    }
  };

  const handleForeignKeyJump = (refTable: string, refColumn: string, val: DbValue) => {
    openTableTab({
      sessionId: tab.sessionId,
      connectionId: tab.connectionId,
      schema: tab.schema ?? null,
      table: refTable,
      initialFilters: [{ column: refColumn, expression: `=${formatDbValue(val)}` }],
    });
  };

  const pkCols = bucket?.primaryKeyColumns ?? [];
  const counts = {
    inserts: bucket?.inserts.length ?? 0,
    updates: Object.keys(bucket?.updatesByPk ?? {}).length,
    deletes: Object.keys(bucket?.deletesByPk ?? {}).length,
  };

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Toolbar */}
      <div className="flex items-center justify-between border-b border-border bg-surface px-2.5 py-1.5 text-xs">
        <div className="flex items-center gap-1.5">
          <Button variant="default" size="xs" onClick={() => void fetchData()} disabled={loading}>
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Refresh
          </Button>
          {!readOnly && (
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

        {/* Pagination */}
        <div className="flex items-center gap-2 text-muted">
          <span>
            {result?.totalRows != null ? `${result.totalRows.toLocaleString()} rows` : ""}
          </span>
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPageIndex(0);
            }}
            className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
          >
            {[50, 100, 250, 500].map((n) => (
              <option key={n} value={n}>
                {n} / page
              </option>
            ))}
          </select>
          <Button
            variant="outline"
            size="xs"
            disabled={pageIndex === 0 || loading}
            onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <span className="font-mono text-[11px] text-foreground">Page {pageIndex + 1}</span>
          <Button
            variant="outline"
            size="xs"
            disabled={!result?.hasMore || loading}
            onClick={() => setPageIndex((p) => p + 1)}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Excel-like Column Filter Bar */}
      {result && result.columns.length > 0 && (
        <FilterBar
          columns={result.columns}
          filters={filters}
          onChange={setFilters}
          onApply={() => {
            setPageIndex(0);
            void fetchData();
          }}
        />
      )}

      {error && (
        <div className="border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-xs text-danger">
          {error}
        </div>
      )}

      {/* Main Grid + Optional Cell Inspector */}
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal">
          <Panel minSize={40}>
            <DataGrid
              tableName={tableName}
              columns={result?.columns ?? []}
              rows={result?.rows ?? []}
              sorts={sorts}
              editable={!readOnly}
              primaryKeyColumns={pkCols}
              updatesByPk={bucket?.updatesByPk}
              deletesByPk={bucket?.deletesByPk}
              insertedRows={bucket?.inserts}
              onToggleSort={handleToggleSort}
              onEditCell={(pk, col, val) => recordCellEdit(tab.id, pk, col, val)}
              onEditInsertedCell={(rowId, col, val) =>
                updateInsertedRowCell(tab.id, rowId, col, val)
              }
              onToggleDeleteRow={(pk) => toggleDeleteRow(tab.id, pk)}
              onRemoveInsertedRow={(rowId) => removeInsertedRow(tab.id, rowId)}
              onInspectCell={setInspected}
              onForeignKeyJump={handleForeignKeyJump}
            />
          </Panel>

          {inspected && (
            <>
              <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60 transition-colors" />
              <Panel defaultSize={28} minSize={20} maxSize={50}>
                <CellInspector
                  sessionId={tab.sessionId}
                  schema={tab.schema ?? null}
                  table={tableName}
                  target={inspected}
                  editable={!readOnly && Boolean(inspected.primaryKey)}
                  onSaveValue={(newVal) => {
                    if (inspected.primaryKey) {
                      recordCellEdit(tab.id, inspected.primaryKey, inspected.columnName, newVal);
                      setInspected({ ...inspected, value: newVal });
                    }
                  }}
                  onClose={() => setInspected(null)}
                />
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>

      {/* Changeset Bar */}
      <ChangesetBar
        inserts={counts.inserts}
        updates={counts.updates}
        deletes={counts.deletes}
        hasPrimaryKey={pkCols.length > 0}
        readOnly={readOnly}
        committing={committing}
        onPreviewSql={handlePreviewChangeset}
        onCommit={handleCommitChangeset}
        onDiscard={() => discardTab(tab.id)}
      />

      {/* Preview Changeset SQL Modal */}
      <SqlPreviewModal
        open={Boolean(previewModal)}
        onOpenChange={(open) => {
          if (!open) setPreviewModal(null);
        }}
        title={`Changeset SQL Preview — ${tableName}`}
        sql={previewModal?.fullScript ?? ""}
        warnings={previewModal?.warnings ?? []}
        loading={committing}
        onConfirm={handleCommitChangeset}
      />
    </div>
  );
}
