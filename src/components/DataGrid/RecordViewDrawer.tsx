import {
  Ban,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  PanelRightClose,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type ColumnMeta, type DbValue } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { errorText, formatDbValue, parseEditedCellValue } from "../../lib/format";
import type { RowRef } from "../../stores/useChangesetStore";
import { Badge, Button, Input } from "../ui/primitives";

const NULL_VALUE: DbValue = { type: "null" };

/** Debounced/blur-committed text field so typing in RecordViewDrawer groups Undo entries (P0-06 / P1-07). */
function RecordTextFieldInput({
  value,
  isNull,
  original,
  dataType,
  nullable,
  onCommit,
}: {
  value: string;
  isNull: boolean;
  original: DbValue;
  dataType: string;
  nullable: boolean;
  onCommit: (next: DbValue) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [dirty, setDirty] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraft(value);
    setDirty(false);
  }, [value, isNull]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const flush = useCallback(
    (raw: string, isDirty: boolean) => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (!isDirty) return;
      if (raw === "" && isNull) return;
      setDirty(false);
      onCommit(parseEditedCellValue(raw, original, true, dataType, nullable));
    },
    [dataType, isNull, nullable, onCommit, original],
  );

  return (
    <input
      type="text"
      value={draft}
      placeholder={isNull ? "NULL" : ""}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        setDirty(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          flush(next, true);
        }, 400);
      }}
      onBlur={() => flush(draft, dirty)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          flush(draft, dirty);
        }
      }}
      className={cn(
        "h-7 w-full rounded border border-border bg-input px-2 text-xs text-foreground focus:border-primary focus:outline-none",
        isNull && !dirty && "italic placeholder:text-muted",
      )}
    />
  );
}

export interface RecordViewRowContext {
  displayRowIndex: number;
  totalDisplayRows: number;
  isInserted: boolean;
  clientRowId?: string;
  rowRef?: RowRef;
  /** Current effective values indexed by column index. */
  cells: DbValue[];
  /** Columns modified in the pending changeset for this row. */
  modifiedColumns: ReadonlySet<string>;
}

interface RecordViewDrawerProps {
  sessionId: string;
  schema: string | null;
  columns: ColumnMeta[];
  row: RecordViewRowContext | null;
  editable: boolean;
  onNavigateRow: (delta: -1 | 1) => void;
  onEditField: (column: string, newValue: DbValue) => void;
  onForeignKeyJump?: (refTable: string, refColumn: string, value: DbValue) => void;
  onShowReferencingRows?: (rowCells: DbValue[]) => void;
  onClose: () => void;
}

interface FkLookupState {
  columnName: string;
  refTable: string;
  refColumn: string;
  search: string;
  loading: boolean;
  error: string | null;
  columns: ColumnMeta[];
  rows: DbValue[][];
}

export function RecordViewDrawer({
  sessionId,
  schema,
  columns,
  row,
  editable,
  onNavigateRow,
  onEditField,
  onForeignKeyJump,
  onShowReferencingRows,
  onClose,
}: RecordViewDrawerProps) {
  const [colSearch, setColSearch] = useState("");
  const [fkLookup, setFkLookup] = useState<FkLookupState | null>(null);

  // Close FK lookup when navigating to another row
  useEffect(() => {
    setFkLookup(null);
  }, [row?.displayRowIndex, row?.clientRowId, row?.rowRef?.rowKey]);

  const loadFkOptions = useCallback(
    async (colName: string, refTable: string, refColumn: string, search: string) => {
      setFkLookup((prev) => ({
        columnName: colName,
        refTable,
        refColumn,
        search,
        loading: true,
        error: null,
        columns: prev?.refTable === refTable ? prev.columns : [],
        rows: prev?.refTable === refTable ? prev.rows : [],
      }));
      try {
        const execId = `fk-lookup-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const filters = search.trim()
          ? [{ column: refColumn, expression: `~${search.trim()}` }]
          : [];
        const res = await api.queryTablePage(sessionId, execId, {
          schema,
          table: refTable,
          limit: 30,
          offset: 0,
          sorts: [{ column: refColumn, direction: "asc" }],
          filters,
          rawWhere: null,
          includeTotalCount: false,
          countMode: "none",
          keysetCursor: null,
        });
        setFkLookup((prev) =>
          prev && prev.columnName === colName
            ? { ...prev, loading: false, error: null, columns: res.columns, rows: res.rows }
            : prev,
        );
      } catch (err) {
        setFkLookup((prev) =>
          prev && prev.columnName === colName
            ? { ...prev, loading: false, error: errorText(err) }
            : prev,
        );
      }
    },
    [sessionId, schema],
  );

  const visibleColumns = useMemo(() => {
    const q = colSearch.trim().toLowerCase();
    return columns
      .map((col, idx) => ({ col, idx }))
      .filter(({ col }) => (!q ? true : col.name.toLowerCase().includes(q) || col.dataType.toLowerCase().includes(q)));
  }, [columns, colSearch]);

  if (!row) {
    return (
      <div className="flex h-full flex-col border-l border-border bg-background">
        <div className="flex items-center justify-between border-b border-border bg-surface px-3 py-2">
          <div className="text-xs font-semibold text-foreground">Record View</div>
          <button
            type="button"
            onClick={onClose}
            title="Hide Record View"
            aria-label="Hide Record View"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
          >
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted">
          Click any row in the grid to view and edit all columns vertically.
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col border-l border-border bg-background">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">Record View</span>
          <Badge variant={row.isInserted ? "dev" : "default"}>
            {row.isInserted
              ? "New Row"
              : `Row ${row.displayRowIndex + 1} / ${row.totalDisplayRows}`}
          </Badge>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            disabled={row.displayRowIndex <= 0}
            onClick={() => onNavigateRow(-1)}
            title="Previous row"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={row.displayRowIndex >= row.totalDisplayRows - 1}
            onClick={() => onNavigateRow(1)}
            title="Next row"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
          {onShowReferencingRows && !row.isInserted && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => onShowReferencingRows(row.cells)}
              title="Find child rows referencing this record (Reverse FK)"
            >
              <Link2 className="h-3.5 w-3.5 text-primary" />
            </Button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="Hide Record View"
            aria-label="Hide Record View"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
          >
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Column filter */}
      <div className="border-b border-border px-2.5 py-1.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" />
          <Input
            value={colSearch}
            onChange={(e) => setColSearch(e.target.value)}
            placeholder={`Filter ${columns.length} columns...`}
            className="h-6 pl-6 pr-6 text-[11px]"
          />
          {colSearch && (
            <button
              type="button"
              onClick={() => setColSearch("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Transposed field list */}
      <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/60">
        {visibleColumns.map(({ col, idx }) => {
          const val = row.cells[idx] ?? NULL_VALUE;
          const isNull = val.type === "null";
          const isModified = row.modifiedColumns.has(col.name);
          const lowerType = col.dataType.toLowerCase();
          const isBool =
            val.type === "bool" ||
            lowerType === "bool" ||
            lowerType === "boolean" ||
            lowerType === "bit" ||
            lowerType === "tinyint(1)";
          const isBytes = val.type === "bytes";
          const isTruncated = val.type === "truncated";
          const canEditField = editable && !isBytes && !isTruncated && (Boolean(row.rowRef) || row.isInserted);
          const strVal = isNull ? "" : formatDbValue(val);
          const lookupOpen = fkLookup?.columnName === col.name;

          return (
            <div
              key={col.name}
              className={cn(
                "px-3 py-2 text-xs",
                isModified && "bg-amber-500/10",
              )}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {col.isPrimaryKey && (
                    <span title="Primary Key">
                      <KeyRound className="h-3 w-3 shrink-0 text-amber-500" />
                    </span>
                  )}
                  <span className="truncate font-semibold text-foreground" title={col.name}>
                    {col.name}
                  </span>
                  <span className="truncate text-[10px] text-muted">{col.dataType}</span>
                  {col.fkRefTable && col.fkRefColumn && (
                    <Badge variant="default" className="text-[9px]">
                      FK → {col.fkRefTable}
                    </Badge>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {col.fkRefTable && col.fkRefColumn && canEditField && (
                    <Button
                      variant={lookupOpen ? "primary" : "ghost"}
                      size="xs"
                      className="h-5 px-1.5 text-[10px]"
                      onClick={() => {
                        if (lookupOpen) {
                          setFkLookup(null);
                        } else {
                          void loadFkOptions(col.name, col.fkRefTable!, col.fkRefColumn!, "");
                        }
                      }}
                      title={`Lookup valid values from ${col.fkRefTable}.${col.fkRefColumn}`}
                    >
                      <Search className="h-2.5 w-2.5" />
                      Lookup
                    </Button>
                  )}
                  {col.fkRefTable && col.fkRefColumn && !isNull && onForeignKeyJump && (
                    <button
                      type="button"
                      onClick={() => onForeignKeyJump(col.fkRefTable!, col.fkRefColumn!, val)}
                      title={`Jump to ${col.fkRefTable}.${col.fkRefColumn}`}
                      className="rounded p-0.5 text-primary hover:bg-primary/15"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                  {canEditField && !isNull && (
                    <button
                      type="button"
                      onClick={() => onEditField(col.name, NULL_VALUE)}
                      title="Set NULL"
                      className="rounded p-0.5 text-muted hover:bg-surface-muted hover:text-foreground"
                    >
                      <Ban className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Field input */}
              {isBool && canEditField ? (
                <select
                  value={isNull ? "" : strVal.toLowerCase() === "true" || strVal === "1" ? "true" : "false"}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (!next) onEditField(col.name, NULL_VALUE);
                    else onEditField(col.name, { type: "bool", value: next === "true" });
                  }}
                  className="h-7 w-full rounded border border-border bg-input px-2 text-xs text-foreground focus:border-primary focus:outline-none"
                >
                  {col.nullable && <option value="">NULL</option>}
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : canEditField ? (
                <RecordTextFieldInput
                  value={strVal}
                  isNull={isNull}
                  original={val}
                  dataType={col.dataType}
                  nullable={col.nullable}
                  onCommit={(nextVal) => onEditField(col.name, nextVal)}
                />
              ) : (
                <div className="rounded border border-border/60 bg-surface/60 px-2 py-1 text-[11px] text-foreground break-all">
                  {isNull ? <span className="italic text-muted">NULL</span> : strVal}
                </div>
              )}

              {/* Inline FK Lookup Picker */}
              {lookupOpen && fkLookup && (
                <div className="mt-1.5 rounded-md border border-primary/40 bg-surface p-2 shadow-sm">
                  <div className="mb-1.5 flex items-center gap-1">
                    <input
                      value={fkLookup.search}
                      onChange={(e) => {
                        const q = e.target.value;
                        setFkLookup((prev) => (prev ? { ...prev, search: q } : null));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          void loadFkOptions(
                            col.name,
                            fkLookup.refTable,
                            fkLookup.refColumn,
                            fkLookup.search,
                          );
                        }
                      }}
                      placeholder={`Filter ${fkLookup.refTable}.${fkLookup.refColumn}...`}
                      className="h-6 flex-1 rounded border border-border bg-input px-2 text-[11px] text-foreground focus:border-primary focus:outline-none"
                    />
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        void loadFkOptions(
                          col.name,
                          fkLookup.refTable,
                          fkLookup.refColumn,
                          fkLookup.search,
                        )
                      }
                    >
                      Go
                    </Button>
                    <button
                      type="button"
                      onClick={() => setFkLookup(null)}
                      className="rounded p-1 text-muted hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>

                  {fkLookup.loading ? (
                    <div className="flex items-center gap-1.5 py-2 text-[11px] text-muted">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Loading {fkLookup.refTable}...
                    </div>
                  ) : fkLookup.error ? (
                    <div className="py-1 text-[11px] text-danger">{fkLookup.error}</div>
                  ) : fkLookup.rows.length === 0 ? (
                    <div className="py-1 text-[11px] text-muted">No matching parent rows.</div>
                  ) : (
                    <div className="max-h-40 divide-y divide-border/50 overflow-y-auto rounded border border-border bg-background">
                      {fkLookup.rows.map((r, rIdx) => {
                        const refIdx = Math.max(
                          0,
                          fkLookup.columns.findIndex((c) => c.name === fkLookup.refColumn),
                        );
                        const refVal = r[refIdx] ?? NULL_VALUE;
                        // Pick up to 2 secondary preview columns (e.g. name, title, email)
                        const previewParts = fkLookup.columns
                          .map((c, ci) => ({ c, ci }))
                          .filter(({ ci }) => ci !== refIdx)
                          .slice(0, 2)
                          .map(({ c, ci }) => `${c.name}: ${formatDbValue(r[ci] ?? NULL_VALUE)}`);
                        return (
                          <button
                            key={rIdx}
                            type="button"
                            onClick={() => {
                              onEditField(col.name, refVal);
                              setFkLookup(null);
                            }}
                            className="flex w-full items-center justify-between gap-2 px-2 py-1 text-left text-[11px] hover:bg-primary/10"
                          >
                            <span className="font-semibold text-primary">
                              {formatDbValue(refVal)}
                            </span>
                            {previewParts.length > 0 && (
                              <span className="truncate text-[10px] text-muted">
                                {previewParts.join(" · ")}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
