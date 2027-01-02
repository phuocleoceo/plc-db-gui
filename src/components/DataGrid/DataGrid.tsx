import * as ContextMenu from "@radix-ui/react-context-menu";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowUp,
  Ban,
  ChevronDown,
  ChevronUp,
  Copy,
  CopyPlus,
  ExternalLink,
  Filter,
  KeyRound,
  Link2,
  List,
  MessageSquareText,
  PanelRight,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type ColumnMeta,
  type ColumnSort,
  type CopyFormat,
  type DatabaseEngine,
  type DbValue,
  type RowIdentityMode,
  type RowInsert,
  type RowLocator,
} from "../../lib/bindings";
import { cn } from "../../lib/cn";
import {
  BOOL_NULL_SENTINEL,
  formatDbValue,
  formatGridSelection,
  parseEditedCellValue,
  errorText,
} from "../../lib/format";
import { isModKey } from "../../lib/shortcuts";
import { serializePk, type CellEdit, type RowRef } from "../../stores/useChangesetStore";
import { useUiStore } from "../../stores/useUiStore";
import type { InspectedCellTarget } from "./CellInspector";
import { buildColumnPrefixLayout, computeAutoColumnWidths } from "./columnSizing";
import {
  addRangeSelection,
  collectSelectedIndices,
  countSelectedCells,
  EMPTY_SELECTION,
  extendSelectionTo,
  isCellSelected,
  selectAllCells,
  selectEntireColumn,
  selectEntireRow,
  selectSingleCell,
  type GridSelection,
} from "./selection";
import { useResultPages } from "./useResultPages";

const ROW_NUM_COL_WIDTH = 48;
// Module-level constants keep memoized cells/props referentially stable (U-08).
const NULL_VALUE: DbValue = { type: "null" };
const EMPTY_SORTS: ColumnSort[] = [];
const EMPTY_UPDATES: Record<string, { changes: Record<string, DbValue> }> = {};
const EMPTY_DELETES: Record<string, unknown> = {};
const EMPTY_INSERTS: RowInsert[] = [];
const COPY_FORMAT_OPTIONS: { value: CopyFormat; label: string }[] = [
  { value: "tsv", label: "TSV (Spreadsheet)" },
  { value: "csv", label: "CSV" },
  { value: "json", label: "JSON" },
  { value: "markdown", label: "Markdown Table" },
  { value: "sqlInsert", label: "SQL INSERT" },
  { value: "sqlUpdate", label: "SQL UPDATE" },
];

interface DataGridProps {
  tableName?: string;
  /** Decides quoting and literals of "Copy as SQL". */
  engine: DatabaseEngine;
  columns: ColumnMeta[];
  rows: DbValue[][];
  /** Optional Rust `ResultStore` handle for windowed virtual scrolling over huge query results (U-02). */
  resultId?: string | null;
  /** Total rows buffered in `ResultStore` (defaults to `rows.length`). */
  totalRowCount?: number;
  sorts?: ColumnSort[];
  editable?: boolean;
  /** How existing rows are identified (table pages only; query results stay read-only). */
  rowIdentity?: GridRowIdentity;
  /** Pending edits keyed by `RowRef.rowKey`. */
  updatesByRow?: Record<string, { changes: Record<string, DbValue> }>;
  deletesByRow?: Record<string, unknown>;
  /** Row whose statement failed the affected-rows guard (highlighted). */
  errorRowKey?: string | null;
  insertedRows?: RowInsert[];
  onToggleSort?: (column: string, multi: boolean) => void;
  onEditCell?: (row: RowRef, column: string, newValue: DbValue) => void;
  onEditInsertedCell?: (clientRowId: string, column: string, newValue: DbValue) => void;
  /** Several cells changed at once (Set NULL on a selection): one undo step. */
  onEditCells?: (edits: CellEdit[]) => void;
  onToggleDeleteRow?: (row: RowRef) => void;
  onRevertRow?: (row: RowRef) => void;
  onRemoveInsertedRow?: (clientRowId: string) => void;
  onUndo?: () => void;
  onSave?: () => void;
  onInspectCell?: (target: InspectedCellTarget) => void;
  /** Called when the user explicitly asks to inspect a cell (e.g. context menu "Inspect Cell"). */
  onOpenInspector?: (target: InspectedCellTarget) => void;
  onForeignKeyJump?: (refTable: string, refColumn: string, value: DbValue) => void;
  /** Optional column names hidden from display (kept internally for PK row identity). */
  hiddenColumns?: ReadonlySet<string>;
  /** Optional column names pinned to the left edge in display order. */
  pinnedColumns?: string[];
  /** Optional persisted column widths keyed by column name. */
  initialColumnWidths?: Record<string, number>;
  /** Called when the user resizes a column so widths can be persisted. */
  onColumnWidthsChange?: (widthsByName: Record<string, number>) => void;
  /** Quick filter from a cell context menu (e.g. `=value`, `!=value`, `NULL`). */
  onQuickFilter?: (column: string, expression: string) => void;
  /** Duplicate an existing row into a new inserted row draft. */
  onDuplicateRow?: (values: Record<string, DbValue>) => void;
  /** Open Record View for the clicked row. */
  onOpenRecordView?: (displayRowIndex: number) => void;
  /** Show child rows referencing this row via reverse foreign keys. */
  onShowReferencingRows?: (rowCells: DbValue[]) => void;
}

/** Row identity of a table page (UPGRADE-2): mode, key columns and physical row ids. */
export interface GridRowIdentity {
  mode: RowIdentityMode;
  /** Key columns for `primaryKey` / `uniqueKey` / `virtualKey`. */
  columns: string[];
  /** Physical row ids parallel to `rows` (`hiddenRowId`). */
  locators?: DbValue[] | null;
}

const KEY_MODES: ReadonlySet<RowIdentityMode> = new Set<RowIdentityMode>([
  "primaryKey",
  "uniqueKey",
  "virtualKey",
]);

interface GridCellProps {
  rowIdx: number;
  colIdx: number;
  width: number;
  left: number;
  stickyLeft?: number | null;
  isLastPinned?: boolean;
  value: DbValue | undefined;
  dataType: string;
  isSelected: boolean;
  isFocused: boolean;
  isModified: boolean;
  isFindMatch: boolean;
  isEditing: boolean;
  editDraft: string;
  fkRefTable?: string | null;
  fkRefColumn?: string | null;
  nullable?: boolean;
  /** Edit handlers are only passed to the cell being edited. */
  onDraftChange?: (next: string) => void;
  onCommitEdit?: (moveDir?: 1 | -1) => void;
  onCancelEdit?: () => void;
  onForeignKeyJump?: (refTable: string, refColumn: string, value: DbValue) => void;
}

const GridCell = React.memo(function GridCell({
  rowIdx,
  colIdx,
  width,
  left,
  stickyLeft = null,
  isLastPinned = false,
  value,
  dataType,
  nullable = true,
  isSelected,
  isFocused,
  isModified,
  isFindMatch,
  isEditing,
  editDraft,
  fkRefTable,
  fkRefColumn,
  onDraftChange,
  onCommitEdit,
  onCancelEdit,
  onForeignKeyJump,
}: GridCellProps) {
  const isNull = !value || value.type === "null";
  const isEmptyString = !isNull && value.type === "text" && value.value === "";
  const lowerType = dataType.toLowerCase();
  const isBoolCol =
    value?.type === "bool" ||
    lowerType === "bool" ||
    lowerType === "boolean" ||
    lowerType === "bit" ||
    lowerType === "tinyint(1)";
  const isDateCol = value?.type === "date" || lowerType === "date";
  const isSticky = stickyLeft !== null;

  return (
    <div
      role="gridcell"
      aria-colindex={colIdx + 2}
      aria-selected={isSelected}
      data-row={rowIdx}
      data-col={colIdx}
      style={
        isSticky
          ? {
              position: "sticky",
              left: stickyLeft,
              width,
              height: "100%",
              zIndex: 8,
              flexShrink: 0,
            }
          : {
              position: "absolute",
              top: 0,
              left,
              width,
              height: "100%",
            }
      }
      className={cn(
        "border-r border-border/60",
        isSticky && "bg-background",
        isLastPinned && "shadow-[2px_0_6px_-2px_rgba(0,0,0,0.22)]",
        isFindMatch && "bg-yellow-400/25",
        isModified && "bg-amber-500/20",
        isSelected && "bg-primary/15",
        isFocused && "ring-2 ring-inset ring-primary",
      )}
    >
      {isEditing ? (
        isBoolCol ? (
          <select
            autoFocus
            value={
              editDraft === BOOL_NULL_SENTINEL || editDraft === ""
                ? BOOL_NULL_SENTINEL
                : editDraft.toLowerCase() === "true" || editDraft === "1"
                  ? "true"
                  : editDraft.toLowerCase() === "false" || editDraft === "0"
                    ? "false"
                    : BOOL_NULL_SENTINEL
            }
            onChange={(e) => onDraftChange?.(e.target.value)}
            onBlur={() => onCommitEdit?.()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                onCommitEdit?.();
              } else if (e.key === "Tab") {
                e.preventDefault();
                onCommitEdit?.(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onCancelEdit?.();
              }
            }}
            className="h-full w-full bg-background px-1 text-xs text-foreground outline-2 outline-primary"
          >
            {nullable && <option value={BOOL_NULL_SENTINEL}>NULL</option>}
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        ) : (
          <input
            autoFocus
            type={isDateCol && (/^\d{4}-\d{2}-\d{2}$/.test(editDraft) || editDraft === "") ? "date" : "text"}
            value={editDraft}
            onChange={(e) => onDraftChange?.(e.target.value)}
            onBlur={() => onCommitEdit?.()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                onCommitEdit?.();
              } else if (e.key === "Tab") {
                e.preventDefault();
                onCommitEdit?.(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onCancelEdit?.();
              }
            }}
            className="h-full w-full bg-background px-1.5 tabular-nums text-xs text-foreground outline-2 outline-primary"
          />
        )
      ) : (
        <div
          className={cn(
            "flex h-full w-full items-center justify-between gap-1 truncate px-2 tabular-nums text-xs select-none",
            isNull && "italic text-slate-600 dark:text-slate-400",
          )}
        >
          {isNull ? (
            <span className="rounded bg-surface-muted px-1 text-[10px] font-medium tracking-wide text-slate-600 dark:text-slate-300">
              NULL
            </span>
          ) : isEmptyString ? (
            <span className="italic text-[11px] text-slate-500 dark:text-slate-400" title="Empty string ('')">
              &quot;&quot;
            </span>
          ) : (
            <span className="truncate">{formatDbValue(value)}</span>
          )}
          {fkRefTable && fkRefColumn && !isNull && value && onForeignKeyJump && (
            <button
              type="button"
              aria-label={`Jump to ${fkRefTable}.${fkRefColumn}`}
              onClick={(e) => {
                e.stopPropagation();
                onForeignKeyJump(fkRefTable, fkRefColumn, value);
              }}
              title={`Jump to ${fkRefTable}.${fkRefColumn}`}
              className="shrink-0 rounded p-0.5 text-primary opacity-75 hover:bg-primary/15 hover:opacity-100 focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** Memoized so parent re-renders (e.g. typing in the SQL editor) don't re-render the grid. */
export const DataGrid = React.memo(function DataGrid({
  tableName = "result",
  engine,
  columns,
  rows,
  resultId,
  totalRowCount,
  sorts = EMPTY_SORTS,
  editable = false,
  rowIdentity,
  updatesByRow = EMPTY_UPDATES,
  deletesByRow = EMPTY_DELETES,
  errorRowKey = null,
  insertedRows = EMPTY_INSERTS,
  onToggleSort,
  onEditCell,
  onEditInsertedCell,
  onEditCells,
  onToggleDeleteRow,
  onRevertRow,
  onRemoveInsertedRow,
  onUndo,
  onSave,
  onInspectCell,
  onOpenInspector,
  onForeignKeyJump,
  hiddenColumns,
  pinnedColumns,
  initialColumnWidths,
  onColumnWidthsChange,
  onQuickFilter,
  onDuplicateRow,
  onOpenRecordView,
  onShowReferencingRows,
}: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const density = useUiStore((s) => s.density);
  const defaultCopyFormat = useUiStore((s) => s.defaultCopyFormat);
  const setDefaultCopyFormat = useUiStore((s) => s.setDefaultCopyFormat);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

  const rowHeight = density === "comfortable" ? 34 : 26;
  const headerHeight = density === "comfortable" ? 36 : 30;

  const existingRowCount = resultId ? Math.max(rows.length, totalRowCount ?? rows.length) : rows.length;
  const totalDisplayRows = insertedRows.length + existingRowCount;

  // U-02: LRU windowed row cache over Rust ResultStore
  const { getRow, ensureRangeLoaded, loadError, retry } = useResultPages(
    resultId,
    rows,
    existingRowCount,
    columns.length,
  );

  const [selection, setSelection] = useState<GridSelection>(EMPTY_SELECTION);
  const [editingCell, setEditingCell] = useState<{
    row: number;
    col: number;
    draft: string;
    dirty: boolean;
  } | null>(null);
  // Latest editing state for stable edit callbacks (keeps GridCell memo effective).
  const editingCellRef = useRef(editingCell);
  editingCellRef.current = editingCell;
  const [contextRowIdx, setContextRowIdx] = useState<number>(0);
  const [contextCell, setContextCell] = useState<{ row: number; col: number } | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIdx, setFindIdx] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  // Map display column index -> underlying `columns` index so hidden PK columns
  // remain available for row identity, inline edits, and changesets.
  const visibleColIndices = useMemo(() => {
    const pinned = pinnedColumns ?? [];
    const hidden = hiddenColumns;
    if ((!hidden || hidden.size === 0) && pinned.length === 0) {
      return columns.map((_, idx) => idx);
    }
    const ordered: number[] = [];
    for (const name of pinned) {
      const idx = columns.findIndex((c) => c.name === name);
      if (idx >= 0 && !hidden?.has(columns[idx].name)) ordered.push(idx);
    }
    columns.forEach((c, idx) => {
      if (!hidden?.has(c.name) && !pinned.includes(c.name)) {
        ordered.push(idx);
      }
    });
    return ordered.length > 0 ? ordered : columns.map((_, idx) => idx);
  }, [columns, hiddenColumns, pinnedColumns]);

  const visibleColumns = useMemo(
    () => visibleColIndices.map((idx) => columns[idx]),
    [visibleColIndices, columns],
  );
  const visibleColCount = visibleColIndices.length;

  // U-08: Auto-measured column widths via canvas.measureText on first 20 rows, plus user overrides
  const columnKey = useMemo(() => visibleColumns.map((c) => c.name).join("\0"), [visibleColumns]);
  const baseWidths = useMemo(
    () => {
      const sampled = rows.slice(0, 20).map((r) => visibleColIndices.map((ci) => r[ci]));
      return computeAutoColumnWidths(visibleColumns, sampled);
    },
    // Recompute auto widths only when visible column set changes (or initial rows arrive)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columnKey, rows.length > 0],
  );
  const [widthOverrides, setWidthOverrides] = useState<Record<number, number>>({});
  useEffect(() => {
    if (!initialColumnWidths) {
      setWidthOverrides({});
      return;
    }
    const next: Record<number, number> = {};
    visibleColumns.forEach((c, idx) => {
      const saved = initialColumnWidths[c.name];
      if (typeof saved === "number" && saved >= 64 && saved <= 800) {
        next[idx] = saved;
      }
    });
    setWidthOverrides(next);
  }, [columnKey, initialColumnWidths, visibleColumns]);

  // Reset stale selection / inline edit when dataset or columns change (P3-05)
  useEffect(() => {
    setSelection(EMPTY_SELECTION);
    editingCellRef.current = null;
    setEditingCell(null);
  }, [resultId, columnKey]);

  const effectiveWidths = useMemo(
    () => baseWidths.map((w, idx) => widthOverrides[idx] ?? w),
    [baseWidths, widthOverrides],
  );
  const colLayout = useMemo(() => buildColumnPrefixLayout(effectiveWidths), [effectiveWidths]);

  // Count how many leading visible columns are pinned so they render sticky left (P3-05)
  const pinnedCount = useMemo(() => {
    if (!pinnedColumns || pinnedColumns.length === 0) return 0;
    const pinnedSet = new Set(pinnedColumns);
    let count = 0;
    for (let i = 0; i < visibleColumns.length; i += 1) {
      if (pinnedSet.has(visibleColumns[i].name)) count += 1;
      else break;
    }
    return count;
  }, [pinnedColumns, visibleColumns]);

  const pinnedLeftOffsets = useMemo(() => {
    const offsets: number[] = [];
    let acc = ROW_NUM_COL_WIDTH;
    for (let i = 0; i < pinnedCount; i += 1) {
      offsets.push(acc);
      acc += effectiveWidths[i] ?? 150;
    }
    return offsets;
  }, [pinnedCount, effectiveWidths]);
  const pinnedTotalWidth = useMemo(
    () => effectiveWidths.slice(0, pinnedCount).reduce((sum, w) => sum + w, 0),
    [effectiveWidths, pinnedCount],
  );

  const identityMode: RowIdentityMode | null = rowIdentity?.mode ?? null;
  const identityColumns = rowIdentity?.columns;
  const rowLocators = rowIdentity?.locators ?? null;
  const keyIndices = useMemo(() => {
    if (!identityMode || !KEY_MODES.has(identityMode) || !identityColumns) return null;
    const found = identityColumns.map((name) => ({
      name,
      idx: columns.findIndex((c) => c.name === name),
    }));
    // Every key column must be present in the result, or rows cannot be located.
    return found.length > 0 && found.every((x) => x.idx >= 0) ? found : null;
  }, [identityMode, identityColumns, columns]);
  const columnTypes = useMemo(
    () => Object.fromEntries(columns.map((c) => [c.name, c.dataType])),
    [columns],
  );

  // U-08: key cache per row array so `serializePk` (JSON.stringify) runs once per row, not per render
  const pkKeyCache = useMemo(
    () => ({ keyIndices, keys: new WeakMap<DbValue[], string>() }),
    [keyIndices],
  );

  /** UI row key (U2-07): never shared by two identical rows of a table without a key. */
  const rowKeyOf = useCallback(
    (existingIdx: number, cells: DbValue[]): string | undefined => {
      switch (identityMode) {
        case "primaryKey":
        case "uniqueKey": {
          if (!keyIndices) return undefined;
          let key = pkKeyCache.keys.get(cells);
          if (key === undefined) {
            const pk: Record<string, DbValue> = {};
            for (const item of keyIndices) pk[item.name] = cells[item.idx] ?? NULL_VALUE;
            key = serializePk(pk);
            pkKeyCache.keys.set(cells, key);
          }
          return key;
        }
        case "hiddenRowId": {
          const locator = rowLocators?.[existingIdx];
          if (!locator || locator.type === "null") return undefined;
          return `rid:${"value" in locator ? String(locator.value) : ""}`;
        }
        case "virtualKey":
          return keyIndices ? `row:${existingIdx}` : undefined;
        case "allColumns":
          return `row:${existingIdx}`;
        default:
          return undefined;
      }
    },
    [identityMode, keyIndices, pkKeyCache, rowLocators],
  );

  /** Values identifying the row in WHERE: key columns, or every complete original value. */
  const matchValuesOf = useCallback(
    (cells: DbValue[]): Record<string, DbValue> => {
      const values: Record<string, DbValue> = {};
      if (keyIndices) {
        for (const item of keyIndices) values[item.name] = cells[item.idx] ?? NULL_VALUE;
        return values;
      }
      columns.forEach((col, idx) => {
        const val = cells[idx] ?? NULL_VALUE;
        // Truncated previews never match the stored value; Rust filters the rest by type.
        if (val.type !== "truncated") values[col.name] = val;
      });
      return values;
    },
    [keyIndices, columns],
  );

  // Extract row cells + PK on demand for visible rows only (zero upfront O(N) model allocation!)
  const resolveRow = useCallback(
    (displayRowIdx: number) => {
      if (displayRowIdx < insertedRows.length) {
        const ins = insertedRows[displayRowIdx];
        return {
          kind: "inserted" as const,
          displayIdx: displayRowIdx,
          existingIdx: -1,
          clientRowId: ins.clientRowId,
          cells: columns.map((c) => ins.values[c.name] ?? NULL_VALUE),
          rowKey: undefined as string | undefined,
          loading: false,
        };
      }
      const existingIdx = displayRowIdx - insertedRows.length;
      const cells = getRow(existingIdx);
      if (!cells) {
        return {
          kind: "existing" as const,
          displayIdx: displayRowIdx,
          existingIdx,
          clientRowId: undefined,
          cells: undefined,
          rowKey: undefined,
          loading: true,
        };
      }
      return {
        kind: "existing" as const,
        displayIdx: displayRowIdx,
        existingIdx,
        clientRowId: undefined,
        cells,
        rowKey: rowKeyOf(existingIdx, cells),
        loading: false,
      };
    },
    [insertedRows, columns, getRow, rowKeyOf],
  );

  /** The changeset view of an existing row; `undefined` when it cannot be edited. */
  const rowRefOf = useCallback(
    (model: ReturnType<typeof resolveRow>): RowRef | undefined => {
      if (model.kind !== "existing" || !model.cells || !model.rowKey) return undefined;
      return {
        rowKey: model.rowKey,
        matchValues: matchValuesOf(model.cells),
        rowLocator: identityMode === "hiddenRowId" ? rowLocators?.[model.existingIdx] : null,
      };
    },
    [matchValuesOf, identityMode, rowLocators],
  );

  /**
   * How the Cell Inspector reads a full (truncated) value. Read-only objects are
   * located by their values too: the backend still requires exactly one match.
   */
  const inspectorLocatorOf = useCallback(
    (model: ReturnType<typeof resolveRow>): RowLocator | undefined => {
      if (!identityMode || model.kind !== "existing" || !model.cells) return undefined;
      const ref = rowRefOf(model);
      if (ref) {
        return {
          mode: identityMode,
          matchValues: ref.matchValues,
          rowLocator: ref.rowLocator ?? null,
          columnTypes,
        };
      }
      if (identityMode !== "readOnly") return undefined;
      return { mode: "readOnly", matchValues: matchValuesOf(model.cells), columnTypes };
    },
    [identityMode, rowRefOf, matchValuesOf, columnTypes],
  );

  const rowVirtualizer = useVirtualizer({
    count: totalDisplayRows,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 16,
  });

  // U-08: Horizontal column virtualization (especially vital for 30-200+ column tables)
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: visibleColCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (idx) => effectiveWidths[idx] ?? 150,
    overscan: 6,
  });

  useEffect(() => {
    colVirtualizer.measure();
  }, [effectiveWidths, colVirtualizer]);

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, rowVirtualizer]);

  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualCols = colVirtualizer.getVirtualItems();

  // Prefetch visible ResultStore pages when scrolling (U-02)
  useEffect(() => {
    if (!resultId || virtualRows.length === 0) return;
    const firstExisting = Math.max(0, virtualRows[0].index - insertedRows.length);
    const lastExisting = Math.max(0, virtualRows[virtualRows.length - 1].index - insertedRows.length);
    ensureRangeLoaded(firstExisting, lastExisting);
  }, [resultId, virtualRows, insertedRows.length, existingRowCount, ensureRangeLoaded]);

  // Stop drag selection on window mouseup
  useEffect(() => {
    const onUp = () => {
      draggingRef.current = false;
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  // Column resize: coalesce mousemove into at most one width update per animation frame
  const resizeRafRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (resizeRafRef.current !== null) cancelAnimationFrame(resizeRafRef.current);
    },
    [],
  );

  const startResizeColumn = (colIdx: number, startX: number) => {
    const initialW = effectiveWidths[colIdx] ?? 150;
    let pendingW: number | null = null;
    const applyPending = () => {
      resizeRafRef.current = null;
      if (pendingW === null) return;
      const w = pendingW;
      pendingW = null;
      setWidthOverrides((prev) => (prev[colIdx] === w ? prev : { ...prev, [colIdx]: w }));
    };
    const onMove = (ev: MouseEvent) => {
      pendingW = Math.max(64, Math.min(800, initialW + (ev.clientX - startX)));
      if (resizeRafRef.current === null) {
        resizeRafRef.current = requestAnimationFrame(applyPending);
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (resizeRafRef.current !== null) cancelAnimationFrame(resizeRafRef.current);
      const finalWidth = pendingW;
      applyPending();
      if (onColumnWidthsChange && finalWidth !== null) {
        const colName = visibleColumns[colIdx]?.name;
        if (colName) {
          const map: Record<string, number> = { ...(initialColumnWidths ?? {}) };
          map[colName] = finalWidth;
          onColumnWidthsChange(map);
        }
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const getDisplayCellValue = useCallback(
    (displayRowIdx: number, displayColIdx: number): DbValue | undefined => {
      const realColIdx = visibleColIndices[displayColIdx];
      if (realColIdx === undefined) return undefined;
      const model = resolveRow(displayRowIdx);
      if (!model.cells) return undefined;
      const baseVal = model.cells[realColIdx] ?? NULL_VALUE;
      if (model.kind === "existing" && model.rowKey) {
        const colName = columns[realColIdx]?.name;
        const patch = colName ? updatesByRow[model.rowKey]?.changes[colName] : undefined;
        if (patch !== undefined) return patch;
      }
      return baseVal;
    },
    [visibleColIndices, resolveRow, columns, updatesByRow],
  );

  const commitCellValue = useCallback(
    (displayRowIdx: number, displayColIdx: number, nextVal: DbValue) => {
      const realColIdx = visibleColIndices[displayColIdx];
      if (realColIdx === undefined) return;
      const model = resolveRow(displayRowIdx);
      const col = columns[realColIdx];
      if (!col) return;
      if (model.kind === "inserted" && model.clientRowId) {
        onEditInsertedCell?.(model.clientRowId, col.name, nextVal);
        return;
      }
      const ref = rowRefOf(model);
      if (ref) onEditCell?.(ref, col.name, nextVal);
    },
    [visibleColIndices, resolveRow, rowRefOf, columns, onEditInsertedCell, onEditCell],
  );

  // Latest value helpers for the stable edit callbacks below
  const editHelpersRef = useRef({ getDisplayCellValue, commitCellValue, visibleColumns });
  editHelpersRef.current = { getDisplayCellValue, commitCellValue, visibleColumns };

  const commitInlineEdit = useCallback(
    (moveDir?: 1 | -1) => {
      const current = editingCellRef.current;
      if (!current) return;
      // Guard against a second commit (Enter/Tab followed by blur) before re-render
      editingCellRef.current = null;
      const { row, col, draft, dirty } = current;
      const currentVal = editHelpersRef.current.getDisplayCellValue(row, col);
      const colMeta = editHelpersRef.current.visibleColumns[col];
      setEditingCell(null);
      if (dirty) {
        const parsed = parseEditedCellValue(
          draft,
          currentVal,
          dirty,
          colMeta?.dataType,
          colMeta?.nullable ?? true,
        );
        editHelpersRef.current.commitCellValue(row, col, parsed);
      }
      if (moveDir) {
        const nextCol = Math.max(
          0,
          Math.min(editHelpersRef.current.visibleColumns.length - 1, col + moveDir),
        );
        if (nextCol !== col) {
          setSelection(selectSingleCell(row, nextCol));
          colVirtualizer.scrollToIndex(nextCol, { align: "auto" });
          requestAnimationFrame(() => scrollRef.current?.focus());
        }
      }
    },
    [colVirtualizer],
  );

  const changeInlineDraft = useCallback((draft: string) => {
    setEditingCell((prev) => (prev ? { ...prev, draft, dirty: true } : null));
  }, []);

  const cancelInlineEdit = useCallback(() => {
    editingCellRef.current = null;
    setEditingCell(null);
  }, []);

  const beginEditCell = useCallback(
    (rowIdx: number, colIdx: number, initialChar?: string) => {
      if (!editable) return;
      const model = resolveRow(rowIdx);
      if (model.loading) return;
      if (model.kind === "existing" && !model.rowKey) return;
      const val = getDisplayCellValue(rowIdx, colIdx);
      setEditingCell({
        row: rowIdx,
        col: colIdx,
        draft:
          initialChar !== undefined
            ? initialChar
            : !val || val.type === "null"
              ? ""
              : formatDbValue(val),
        dirty: initialChar !== undefined,
      });
    },
    [editable, resolveRow, getDisplayCellValue],
  );

  const setSelectedCellsToNull = useCallback(() => {
    if (!editable || selection.ranges.length === 0) return;
    const { rowIndices, colIndices } = collectSelectedIndices(
      selection,
      totalDisplayRows,
      visibleColCount,
    );
    const edits: CellEdit[] = [];
    for (const r of rowIndices) {
      const model = resolveRow(r);
      const row = rowRefOf(model);
      for (const c of colIndices) {
        const col = visibleColumns[c];
        if (!col) continue;
        const column = col.name;
        if (model.kind === "inserted" && model.clientRowId) {
          edits.push({ clientRowId: model.clientRowId, column, value: NULL_VALUE });
        } else if (row) {
          edits.push({ row, column, value: NULL_VALUE });
        }
      }
    }
    onEditCells?.(edits);
  }, [editable, selection, totalDisplayRows, visibleColCount, visibleColumns, resolveRow, rowRefOf, onEditCells]);

  // U-06 & U-43: Copy selection — delegates massive ranges to Rust `copy_result_range`!
  const copySelection = useCallback(
    async (format: CopyFormat, remember = false) => {
      if (remember) {
        setDefaultCopyFormat(format);
      }
      if (selection.ranges.length === 0) return;

      const selectedCells = countSelectedCells(selection);
      const hasCustomColumns =
        (hiddenColumns && hiddenColumns.size > 0) || Boolean(pinnedColumns?.length);
      try {
        let text = "";
        if (
          resultId &&
          !hasCustomColumns &&
          insertedRows.length === 0 &&
          (selectedCells > 1000 || totalDisplayRows > 500)
        ) {
          // Offload large copy directly to Rust ResultStore (U-06: 100k rows < 1s without UI jank)
          text = await api.copyResultRange(resultId, selection.ranges, format, tableName);
        } else {
          const { rowIndices, colIndices } = collectSelectedIndices(
            selection,
            totalDisplayRows,
            visibleColCount,
          );
          if (rowIndices.length === 1 && colIndices.length === 1 && format === defaultCopyFormat) {
            const val = getDisplayCellValue(rowIndices[0], colIndices[0]);
            text = !val || val.type === "null" ? "NULL" : formatDbValue(val);
          } else {
            const selectedRows: DbValue[][] = rowIndices.map((ri) =>
              visibleColumns.map((_, ci): DbValue => getDisplayCellValue(ri, ci) ?? NULL_VALUE),
            );
            text = formatGridSelection(
              tableName,
              visibleColumns,
              selectedRows,
              colIndices,
              format,
              engine,
            );
          }
        }
        await navigator.clipboard.writeText(text);
        setStatusMessage(`Copied ${selectedCells.toLocaleString()} cell(s) as ${format.toUpperCase()}`);
      } catch (err) {
        pushToast({
          kind: "error",
          title: "Copy failed",
          detail: errorText(err),
        });
      }
    },
    [
      selection,
      hiddenColumns,
      pinnedColumns,
      resultId,
      insertedRows.length,
      totalDisplayRows,
      tableName,
      engine,
      visibleColCount,
      visibleColumns,
      defaultCopyFormat,
      getDisplayCellValue,
      setDefaultCopyFormat,
      setStatusMessage,
      pushToast,
    ],
  );

  // Event delegation helpers (U-08: avoids creating per-cell closures)
  const extractCellCoords = (target: EventTarget | null): { row: number; col: number } | null => {
    const el = (target as HTMLElement | null)?.closest<HTMLElement>("[data-row][data-col]");
    if (!el) return null;
    const row = Number(el.dataset.row);
    const col = Number(el.dataset.col);
    if (Number.isNaN(row) || Number.isNaN(col)) return null;
    return { row, col };
  };

  const buildInspectedTarget = useCallback(
    (rowIdx: number, displayColIdx: number): InspectedCellTarget | null => {
      const model = resolveRow(rowIdx);
      const col = visibleColumns[displayColIdx];
      const val = getDisplayCellValue(rowIdx, displayColIdx);
      if (!col || !val) return null;
      return {
        columnName: col.name,
        value: val,
        rowIndex: rowIdx,
        rowRef: rowRefOf(model),
        clientRowId: model.kind === "inserted" ? model.clientRowId : undefined,
        locator: inspectorLocatorOf(model),
      };
    },
    [resolveRow, rowRefOf, inspectorLocatorOf, visibleColumns, getDisplayCellValue],
  );

  const inspectCellAt = useCallback(
    (rowIdx: number, colIdx: number) => {
      if (!onInspectCell) return;
      const target = buildInspectedTarget(rowIdx, colIdx);
      if (target) onInspectCell(target);
    },
    [onInspectCell, buildInspectedTarget],
  );

  const handleContainerMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("input, button")) return;
    const coords = extractCellCoords(e.target);
    if (!coords) return;

    if (e.shiftKey) {
      setSelection((prev) => extendSelectionTo(prev, coords.row, coords.col));
    } else if (isModKey(e)) {
      setSelection((prev) => addRangeSelection(prev, coords.row, coords.col));
    } else {
      setSelection(selectSingleCell(coords.row, coords.col));
      draggingRef.current = true;
    }
    inspectCellAt(coords.row, coords.col);
  };

  const handleContainerMouseOver = (e: React.MouseEvent) => {
    if (!draggingRef.current) return;
    const coords = extractCellCoords(e.target);
    if (!coords) return;
    // U-06: Only updates state when hovered cell actually changes
    setSelection((prev) => extendSelectionTo(prev, coords.row, coords.col));
  };

  const handleContainerDoubleClick = (e: React.MouseEvent) => {
    const coords = extractCellCoords(e.target);
    if (!coords) return;
    beginEditCell(coords.row, coords.col);
  };

  const handleContainerContextMenu = (e: React.MouseEvent) => {
    const coords = extractCellCoords(e.target);
    if (coords) {
      setContextRowIdx(coords.row);
      setContextCell(coords);
      if (!isCellSelected(selection, coords.row, coords.col)) {
        setSelection(selectSingleCell(coords.row, coords.col));
      }
      inspectCellAt(coords.row, coords.col);
    }
  };

  // U-06 & U-26: Complete keyboard navigation, range selection, editing, copy/paste, undo
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (editingCell) return;
    const mod = isModKey(e);
    const keyLower = e.key.toLowerCase();

    if (mod && keyLower === "a") {
      e.preventDefault();
      setSelection(selectAllCells(totalDisplayRows, visibleColCount));
      return;
    }
    if (mod && keyLower === "c") {
      e.preventDefault();
      void copySelection(defaultCopyFormat);
      return;
    }
    if (mod && keyLower === "f") {
      e.preventDefault();
      setFindOpen(true);
      requestAnimationFrame(() => findInputRef.current?.focus());
      return;
    }
    if (mod && keyLower === "v" && editable && selection.focus) {
      e.preventDefault();
      const { row: startRow, col: startCol } = selection.focus;
      void navigator.clipboard.readText().then((clip) => {
        if (!clip) return;
        const lines = clip.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
        const isMulti = lines.length > 1 || lines[0].includes("\t");
        if (!isMulti) {
          const cur = getDisplayCellValue(startRow, startCol);
          commitCellValue(startRow, startCol, parseEditedCellValue(clip, cur, true));
          return;
        }
        const edits: CellEdit[] = [];
        lines.forEach((line, rOff) => {
          const r = startRow + rOff;
          if (r >= totalDisplayRows) return;
          const model = resolveRow(r);
          const ref = rowRefOf(model);
          const parts = line.split("\t");
          parts.forEach((rawCell, cOff) => {
            const c = startCol + cOff;
            if (c >= visibleColCount) return;
            const cur = getDisplayCellValue(r, c);
            const val = parseEditedCellValue(rawCell, cur, true);
            const column = visibleColumns[c].name;
            if (model.kind === "inserted" && model.clientRowId) {
              edits.push({ clientRowId: model.clientRowId, column, value: val });
            } else if (ref) {
              edits.push({ row: ref, column, value: val });
            }
          });
        });
        if (edits.length > 0) {
          onEditCells?.(edits);
          setStatusMessage(`Pasted ${edits.length} cell(s)`);
        }
      }).catch((err) => {
        pushToast({
          kind: "error",
          title: "Clipboard paste failed",
          detail: errorText(err),
        });
      });
      return;
    }
    if (mod && keyLower === "z" && editable && onUndo) {
      e.preventDefault();
      onUndo();
      return;
    }
    if (mod && keyLower === "s" && editable && onSave) {
      e.preventDefault();
      onSave();
      return;
    }
    // Explicit Set NULL shortcut: Mod+Shift+N or Delete/Backspace on editable cell (U-26 & U-27)
    if (
      editable &&
      selection.focus &&
      ((mod && e.shiftKey && keyLower === "n") || e.key === "Delete" || e.key === "Backspace")
    ) {
      e.preventDefault();
      setSelectedCellsToNull();
      return;
    }

    const focus = selection.focus ?? { row: 0, col: 0 };
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      beginEditCell(focus.row, focus.col);
      return;
    }

    // Printable keypress on focused editable cell starts inline edit immediately (P3-05)
    if (
      editable &&
      selection.focus &&
      !mod &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      e.key.length === 1
    ) {
      e.preventDefault();
      beginEditCell(focus.row, focus.col, e.key);
      return;
    }

    let nextRow = focus.row;
    let nextCol = focus.col;
    let moved = false;

    if (mod && e.key === "End") {
      nextRow = Math.max(0, totalDisplayRows - 1);
      nextCol = Math.max(0, visibleColCount - 1);
      moved = true;
    } else if (mod && e.key === "Home") {
      nextRow = 0;
      nextCol = 0;
      moved = true;
    } else if (e.key === "ArrowDown") {
      nextRow = Math.min(totalDisplayRows - 1, focus.row + 1);
      moved = true;
    } else if (e.key === "ArrowUp") {
      nextRow = Math.max(0, focus.row - 1);
      moved = true;
    } else if (e.key === "ArrowRight" || (e.key === "Tab" && !e.shiftKey)) {
      nextCol = Math.min(visibleColCount - 1, focus.col + 1);
      moved = true;
    } else if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) {
      nextCol = Math.max(0, focus.col - 1);
      moved = true;
    } else if (e.key === "PageDown") {
      nextRow = Math.min(totalDisplayRows - 1, focus.row + 20);
      moved = true;
    } else if (e.key === "PageUp") {
      nextRow = Math.max(0, focus.row - 20);
      moved = true;
    }

    if (moved && totalDisplayRows > 0 && visibleColCount > 0) {
      e.preventDefault();
      if (e.shiftKey && e.key !== "Tab") {
        setSelection((prev) => extendSelectionTo(prev, nextRow, nextCol));
      } else {
        setSelection(selectSingleCell(nextRow, nextCol));
      }
      rowVirtualizer.scrollToIndex(nextRow, { align: "auto" });
      colVirtualizer.scrollToIndex(nextCol, { align: "auto" });
      inspectCellAt(nextRow, nextCol);
    }
  };

  const findMatches = useMemo(() => {
    const needle = findQuery.trim().toLowerCase();
    if (!findOpen || !needle) return [] as { row: number; col: number }[];
    const matches: { row: number; col: number }[] = [];
    const scanLimit = Math.min(totalDisplayRows, 2000);
    for (let r = 0; r < scanLimit && matches.length < 500; r += 1) {
      for (let c = 0; c < visibleColCount; c += 1) {
        const val = getDisplayCellValue(r, c);
        if (!val || val.type === "null") continue;
        if (formatDbValue(val).toLowerCase().includes(needle)) {
          matches.push({ row: r, col: c });
        }
      }
    }
    return matches;
  }, [findOpen, findQuery, totalDisplayRows, visibleColCount, getDisplayCellValue]);

  const findMatchSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of findMatches) set.add(`${m.row}:${m.col}`);
    return set;
  }, [findMatches]);

  const jumpToFindMatch = (nextIndex: number) => {
    if (findMatches.length === 0) return;
    const wrapped = (nextIndex + findMatches.length) % findMatches.length;
    setFindIdx(wrapped);
    const match = findMatches[wrapped];
    setSelection(selectSingleCell(match.row, match.col));
    rowVirtualizer.scrollToIndex(match.row, { align: "center" });
    colVirtualizer.scrollToIndex(match.col, { align: "center" });
    inspectCellAt(match.row, match.col);
  };

  // Selection summary stats when > 1 cell is selected (deduplicated across overlapping ranges, P3-05)
  const selectionStats = useMemo(() => {
    const rawTotal = countSelectedCells(selection);
    if (rawTotal <= 1) return null;
    if (rawTotal > 5000) return { total: rawTotal, numericCount: 0, sum: 0, min: 0, max: 0 };
    const seen = new Set<string>();
    let numericCount = 0;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const raw of selection.ranges) {
      const r1 = Math.max(0, Math.min(raw.r1, raw.r2));
      const r2 = Math.min(totalDisplayRows - 1, Math.max(raw.r1, raw.r2));
      const c1 = Math.max(0, Math.min(raw.c1, raw.c2));
      const c2 = Math.min(visibleColCount - 1, Math.max(raw.c1, raw.c2));
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c <= c2; c += 1) {
          const key = `${r}:${c}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const v = getDisplayCellValue(r, c);
          if (!v) continue;
          let num: number | null = null;
          if (v.type === "float64") num = v.value;
          else if (v.type === "int64" || v.type === "decimal") {
            const parsed = Number(v.value);
            if (Number.isFinite(parsed)) num = parsed;
          }
          if (num !== null) {
            numericCount += 1;
            sum += num;
            if (num < min) min = num;
            if (num > max) max = num;
          }
        }
      }
    }
    if (seen.size <= 1) return null;
    return { total: seen.size, numericCount, sum, min, max };
  }, [selection, totalDisplayRows, visibleColCount, getDisplayCellValue]);

  const contextCellVal = contextCell
    ? getDisplayCellValue(contextCell.row, contextCell.col)
    : undefined;
  const contextColName = contextCell ? visibleColumns[contextCell.col]?.name : undefined;

  if (columns.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted">
        No columns to display.
      </div>
    );
  }

  const contextModel = resolveRow(contextRowIdx);
  const contextRowRef = rowRefOf(contextModel);
  const contextRowDeleted = Boolean(contextRowRef && deletesByRow[contextRowRef.rowKey]);
  const contextRowModified = Boolean(
    contextRowRef && (updatesByRow[contextRowRef.rowKey] || deletesByRow[contextRowRef.rowKey]),
  );

  const totalWidth = ROW_NUM_COL_WIDTH + colLayout.totalWidth;

  return (
    <div className="relative flex h-full w-full flex-col">
      {findOpen && (
        <div className="flex items-center gap-1.5 border-b border-border bg-surface px-2.5 py-1 text-xs">
          <Search className="h-3.5 w-3.5 text-muted" />
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                jumpToFindMatch(e.shiftKey ? findIdx - 1 : findIdx + 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setFindOpen(false);
              }
            }}
            placeholder="Find in grid..."
            aria-label="Find in grid"
            className="h-6 w-52 rounded border border-border bg-input px-2 text-xs text-foreground focus:border-primary focus:outline-none"
          />
          <span className="tabular-nums text-[11px] text-muted">
            {findMatches.length > 0 ? `${Math.min(findIdx + 1, findMatches.length)} / ${findMatches.length}` : findQuery.trim() ? "0 matches" : ""}
          </span>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => jumpToFindMatch(findIdx - 1)}
            aria-label="Previous match"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground disabled:opacity-40"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => jumpToFindMatch(findIdx + 1)}
            aria-label="Next match"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground disabled:opacity-40"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
            aria-label="Close find bar"
            className="ml-auto rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div
          ref={scrollRef}
          role="grid"
          aria-rowcount={totalDisplayRows + 1}
          aria-colcount={visibleColCount + 1}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onMouseDown={handleContainerMouseDown}
          onMouseOver={handleContainerMouseOver}
          onDoubleClick={handleContainerDoubleClick}
          onContextMenu={handleContainerContextMenu}
          className="relative min-h-0 flex-1 w-full overflow-auto bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50"
        >
          <div style={{ width: totalWidth, minWidth: "100%" }}>
            {/* Sticky Header with Virtualized Columns */}
            <div
              role="row"
              aria-rowindex={1}
              style={{ height: headerHeight, width: totalWidth }}
              className="sticky top-0 z-20 flex border-b border-border bg-surface text-xs"
            >
              {/* Top-left Select All corner */}
              <button
                type="button"
                aria-label="Select all cells"
                title="Select all (Cmd/Ctrl+A)"
                onClick={() => setSelection(selectAllCells(totalDisplayRows, visibleColCount))}
                style={{ width: ROW_NUM_COL_WIDTH, height: headerHeight }}
                className="sticky left-0 z-30 flex shrink-0 items-center justify-center border-r border-border bg-surface text-[10px] font-semibold text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                #
              </button>

              {/* Sticky Pinned Column Headers (P3-05) */}
              {Array.from({ length: pinnedCount }, (_, colIdx) => {
                const col = visibleColumns[colIdx];
                const sortEntry = sorts.find((s) => s.column === col.name);
                const width = effectiveWidths[colIdx];
                const isLastPinned = colIdx === pinnedCount - 1;
                return (
                  <div
                    key={`pin-hdr-${colIdx}:${col.name}`}
                    role="columnheader"
                    aria-colindex={colIdx + 2}
                    style={{
                      position: "sticky",
                      left: pinnedLeftOffsets[colIdx],
                      width,
                      height: headerHeight,
                      zIndex: 25,
                      flexShrink: 0,
                    }}
                    className={cn(
                      "flex items-center border-r border-border bg-surface px-2 text-foreground",
                      isLastPinned && "shadow-[2px_0_6px_-2px_rgba(0,0,0,0.22)]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        if (e.altKey) {
                          setSelection((prev) =>
                            selectEntireColumn(prev, colIdx, totalDisplayRows, isModKey(e)),
                          );
                        } else if (onToggleSort) {
                          onToggleSort(col.name, e.shiftKey);
                        } else {
                          setSelection((prev) =>
                            selectEntireColumn(prev, colIdx, totalDisplayRows, isModKey(e)),
                          );
                        }
                      }}
                      className="flex w-full items-center justify-between gap-1 text-left focus-visible:ring-2 focus-visible:ring-primary/50 rounded"
                      title={`${col.name} (${col.dataType}) [Pinned]`}
                    >
                      <span className="flex items-center gap-1 truncate font-semibold">
                        {col.isPrimaryKey && (
                          <KeyRound className="h-3 w-3 shrink-0 text-amber-500" />
                        )}
                        <span className="truncate">{col.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-0.5 text-[10px] text-muted">
                        {sortEntry?.direction === "asc" && (
                          <ArrowUp className="h-3 w-3 text-primary" />
                        )}
                        {sortEntry?.direction === "desc" && (
                          <ArrowDown className="h-3 w-3 text-primary" />
                        )}
                      </span>
                    </button>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        startResizeColumn(colIdx, e.clientX);
                      }}
                      className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-primary/60"
                    />
                  </div>
                );
              })}

              <div className="relative h-full flex-1">
                {virtualCols.map((vCol) => {
                  if (vCol.index < pinnedCount) return null;
                  const col = visibleColumns[vCol.index];
                  const sortEntry = sorts.find((s) => s.column === col.name);
                  const left = colLayout.offsets[vCol.index] - pinnedTotalWidth;
                  const width = effectiveWidths[vCol.index];

                  return (
                    <div
                      key={`${vCol.index}:${col.name}`}
                      role="columnheader"
                      aria-colindex={vCol.index + 2}
                      style={{
                        position: "absolute",
                        top: 0,
                        left,
                        width,
                        height: headerHeight,
                      }}
                      className="flex items-center border-r border-border bg-surface px-2 text-foreground"
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          if (e.altKey) {
                            setSelection((prev) =>
                              selectEntireColumn(prev, vCol.index, totalDisplayRows, isModKey(e)),
                            );
                          } else if (onToggleSort) {
                            onToggleSort(col.name, e.shiftKey);
                          } else {
                            setSelection((prev) =>
                              selectEntireColumn(prev, vCol.index, totalDisplayRows, isModKey(e)),
                            );
                          }
                        }}
                        className="flex w-full items-center justify-between gap-1 text-left focus-visible:ring-2 focus-visible:ring-primary/50 rounded"
                        title={
                          col.comment
                            ? `${col.name} (${col.dataType})\n${col.comment}\nClick to sort, Alt+click to select column`
                            : `${col.name} (${col.dataType}) — click to sort, Alt+click to select column`
                        }
                      >
                        <span className="flex items-center gap-1 truncate font-semibold">
                          {col.isPrimaryKey && (
                            <KeyRound className="h-3 w-3 shrink-0 text-amber-500" />
                          )}
                          <span className="truncate">{col.name}</span>
                          {col.comment && (
                            <MessageSquareText
                              className="h-3 w-3 shrink-0 text-primary/70"
                              aria-label="Has column comment"
                            />
                          )}
                        </span>
                        <span className="flex shrink-0 items-center gap-0.5 text-[10px] text-muted">
                          {sortEntry?.direction === "asc" && (
                            <ArrowUp className="h-3 w-3 text-primary" />
                          )}
                          {sortEntry?.direction === "desc" && (
                            <ArrowDown className="h-3 w-3 text-primary" />
                          )}
                        </span>
                      </button>
                      <div
                        role="separator"
                        aria-orientation="vertical"
                        onMouseDown={(e) => {
                          e.stopPropagation();
                          startResizeColumn(vCol.index, e.clientX);
                        }}
                        className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-primary/60"
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Virtualized Rows x Virtualized Columns */}
            <div
              style={{
                height: rowVirtualizer.getTotalSize(),
                width: totalWidth,
                position: "relative",
              }}
            >
              {virtualRows.map((vRow) => {
                const model = resolveRow(vRow.index);
                const isDeleted = Boolean(
                  model.kind === "existing" && model.rowKey && deletesByRow[model.rowKey],
                );
                const isInserted = model.kind === "inserted";
                const isErrorRow = Boolean(errorRowKey && model.rowKey === errorRowKey);

                return (
                  <div
                    key={vRow.key}
                    role="row"
                    aria-rowindex={vRow.index + 2}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: totalWidth,
                      height: vRow.size,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className={cn(
                      "flex border-b border-border/60 hover:bg-surface-muted/50",
                      isInserted && "bg-emerald-500/10",
                      isDeleted && "bg-red-500/15 line-through opacity-75",
                      isErrorRow && "outline outline-2 -outline-offset-2 outline-danger",
                    )}
                    title={
                      isErrorRow
                        ? "This row's statement did not match exactly one row; the save was rolled back"
                        : undefined
                    }
                  >
                    {/* Sticky Row Number Gutter */}
                    <button
                      type="button"
                      aria-label={`Select row ${vRow.index + 1}`}
                      onClick={(e) =>
                        setSelection((prev) =>
                          selectEntireRow(prev, vRow.index, visibleColCount, isModKey(e)),
                        )
                      }
                      style={{ width: ROW_NUM_COL_WIDTH }}
                      className="sticky left-0 z-10 flex h-full shrink-0 items-center justify-center border-r border-border bg-surface/90 tabular-nums text-[10px] text-muted hover:bg-surface-muted hover:text-foreground"
                    >
                      {isInserted ? "+" : model.existingIdx + 1}
                    </button>

                    {/* Sticky Pinned Cells (P3-05) */}
                    {!model.loading &&
                      Array.from({ length: pinnedCount }, (_, displayColIdx) => {
                        const realColIdx = visibleColIndices[displayColIdx];
                        const col = columns[realColIdx];
                        const baseVal = model.cells?.[realColIdx] ?? NULL_VALUE;
                        const patch =
                          model.kind === "existing" && model.rowKey
                            ? updatesByRow[model.rowKey]?.changes[col.name]
                            : undefined;
                        const displayVal = patch ?? baseVal;
                        const isSelected = isCellSelected(selection, vRow.index, displayColIdx);
                        const isFocused =
                          selection.focus?.row === vRow.index &&
                          selection.focus?.col === displayColIdx;
                        const isEditing =
                          editingCell?.row === vRow.index && editingCell?.col === displayColIdx;

                        return (
                          <GridCell
                            key={`pin-${displayColIdx}:${col.name}`}
                            rowIdx={vRow.index}
                            colIdx={displayColIdx}
                            width={effectiveWidths[displayColIdx]}
                            left={0}
                            stickyLeft={pinnedLeftOffsets[displayColIdx]}
                            isLastPinned={displayColIdx === pinnedCount - 1}
                            value={displayVal}
                            dataType={col.dataType}
                            nullable={col.nullable}
                            isSelected={isSelected}
                            isFocused={isFocused}
                            isModified={patch !== undefined}
                            isFindMatch={findMatchSet.has(`${vRow.index}:${displayColIdx}`)}
                            isEditing={isEditing}
                            editDraft={isEditing ? editingCell.draft : ""}
                            fkRefTable={col.fkRefTable}
                            fkRefColumn={col.fkRefColumn}
                            onDraftChange={isEditing ? changeInlineDraft : undefined}
                            onCommitEdit={isEditing ? commitInlineEdit : undefined}
                            onCancelEdit={isEditing ? cancelInlineEdit : undefined}
                            onForeignKeyJump={onForeignKeyJump}
                          />
                        );
                      })}

                    {/* Virtualized Cells */}
                    <div className="relative h-full flex-1">
                      {model.loading ? (
                        <div className="flex h-full items-center px-3 text-[11px] text-muted">
                          Loading rows...
                        </div>
                      ) : (
                        virtualCols.map((vCol) => {
                          if (vCol.index < pinnedCount) return null;
                          const displayColIdx = vCol.index;
                          const realColIdx = visibleColIndices[displayColIdx];
                          const col = columns[realColIdx];
                          const baseVal = model.cells?.[realColIdx] ?? NULL_VALUE;
                          const patch =
                            model.kind === "existing" && model.rowKey
                              ? updatesByRow[model.rowKey]?.changes[col.name]
                              : undefined;
                          const displayVal = patch ?? baseVal;
                          const isSelected = isCellSelected(selection, vRow.index, displayColIdx);
                          const isFocused =
                            selection.focus?.row === vRow.index &&
                            selection.focus?.col === displayColIdx;
                          const isEditing =
                            editingCell?.row === vRow.index && editingCell?.col === displayColIdx;

                          return (
                            <GridCell
                              key={`${vCol.index}:${col.name}`}
                              rowIdx={vRow.index}
                              colIdx={displayColIdx}
                              width={effectiveWidths[displayColIdx]}
                              left={colLayout.offsets[displayColIdx] - pinnedTotalWidth}
                              value={displayVal}
                              dataType={col.dataType}
                              nullable={col.nullable}
                              isSelected={isSelected}
                              isFocused={isFocused}
                              isModified={patch !== undefined}
                              isFindMatch={findMatchSet.has(`${vRow.index}:${displayColIdx}`)}
                              isEditing={isEditing}
                              editDraft={isEditing ? editingCell.draft : ""}
                              fkRefTable={col.fkRefTable}
                              fkRefColumn={col.fkRefColumn}
                              onDraftChange={isEditing ? changeInlineDraft : undefined}
                              onCommitEdit={isEditing ? commitInlineEdit : undefined}
                              onCancelEdit={isEditing ? cancelInlineEdit : undefined}
                              onForeignKeyJump={onForeignKeyJump}
                            />
                          );
                        })
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          {loadError && (
            <div
              role="alert"
              className="sticky bottom-0 left-0 z-20 flex w-fit max-w-full items-center gap-2 rounded-tr border border-danger/40 bg-surface px-3 py-1.5 text-xs text-danger"
            >
              <span className="truncate">Some rows could not be loaded: {loadError}</span>
              <button type="button" onClick={retry} className="font-medium underline">
                Retry
              </button>
            </div>
          )}
        </div>
      </ContextMenu.Trigger>

      <ContextMenu.Portal>
        <ContextMenu.Content className="z-50 min-w-52 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
          {onOpenInspector && contextCell && (
            <>
              <ContextMenu.Item
                onSelect={() => {
                  const target = buildInspectedTarget(contextCell.row, contextCell.col);
                  if (target) onOpenInspector(target);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
              >
                <PanelRight className="h-3.5 w-3.5 text-muted" />
                Inspect Cell
              </ContextMenu.Item>
              {onOpenRecordView && (
                <ContextMenu.Item
                  onSelect={() => onOpenRecordView(contextCell.row)}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                >
                  <List className="h-3.5 w-3.5 text-primary" />
                  Open Record View
                </ContextMenu.Item>
              )}
              {onShowReferencingRows && contextModel.kind === "existing" && contextModel.cells && (
                <ContextMenu.Item
                  onSelect={() => onShowReferencingRows(contextModel.cells!)}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                >
                  <Link2 className="h-3.5 w-3.5 text-primary" />
                  Show Referencing Rows...
                </ContextMenu.Item>
              )}
              <ContextMenu.Separator className="my-1 h-px bg-border" />
            </>
          )}

          <ContextMenu.Item
            onSelect={() => void copySelection(defaultCopyFormat)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
          >
            <Copy className="h-3.5 w-3.5 text-muted" />
            Copy Selection ({defaultCopyFormat.toUpperCase()})
          </ContextMenu.Item>

          <ContextMenu.Sub>
            <ContextMenu.SubTrigger className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none">
              <span>Copy As...</span>
              <span className="text-[10px] text-muted">▸</span>
            </ContextMenu.SubTrigger>
            <ContextMenu.Portal>
              <ContextMenu.SubContent className="z-50 min-w-44 rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                {COPY_FORMAT_OPTIONS.map((opt) => (
                  <ContextMenu.Item
                    key={opt.value}
                    onSelect={() => void copySelection(opt.value, true)}
                    className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                  >
                    <span>{opt.label}</span>
                    {defaultCopyFormat === opt.value && (
                      <span className="text-[10px] font-semibold text-primary">default</span>
                    )}
                  </ContextMenu.Item>
                ))}
              </ContextMenu.SubContent>
            </ContextMenu.Portal>
          </ContextMenu.Sub>

          {onQuickFilter && contextColName && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              <ContextMenu.Sub>
                <ContextMenu.SubTrigger className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none">
                  <span className="flex items-center gap-2">
                    <Filter className="h-3.5 w-3.5 text-primary" />
                    Quick Filter ({contextColName})
                  </span>
                  <span className="text-[10px] text-muted">▸</span>
                </ContextMenu.SubTrigger>
                <ContextMenu.Portal>
                  <ContextMenu.SubContent className="z-50 min-w-44 rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                    {!contextCellVal || contextCellVal.type === "null" ? (
                      <>
                        <ContextMenu.Item
                          onSelect={() => onQuickFilter(contextColName, "NULL")}
                          className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                        >
                          IS NULL
                        </ContextMenu.Item>
                        <ContextMenu.Item
                          onSelect={() => onQuickFilter(contextColName, "NOT NULL")}
                          className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                        >
                          IS NOT NULL
                        </ContextMenu.Item>
                      </>
                    ) : (
                      <>
                        <ContextMenu.Item
                          onSelect={() =>
                            onQuickFilter(contextColName, `=${formatDbValue(contextCellVal)}`)
                          }
                          className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                        >
                          Equals (= {formatDbValue(contextCellVal).slice(0, 24)})
                        </ContextMenu.Item>
                        <ContextMenu.Item
                          onSelect={() =>
                            onQuickFilter(contextColName, `!=${formatDbValue(contextCellVal)}`)
                          }
                          className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                        >
                          Not Equals (!= {formatDbValue(contextCellVal).slice(0, 24)})
                        </ContextMenu.Item>
                        <ContextMenu.Item
                          onSelect={() =>
                            onQuickFilter(contextColName, `~${formatDbValue(contextCellVal)}`)
                          }
                          className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                        >
                          Contains (~)
                        </ContextMenu.Item>
                      </>
                    )}
                  </ContextMenu.SubContent>
                </ContextMenu.Portal>
              </ContextMenu.Sub>
            </>
          )}

          {editable && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              {onDuplicateRow && contextModel.cells && (
                <ContextMenu.Item
                  onSelect={() => {
                    const rowObj: Record<string, DbValue> = {};
                    columns.forEach((col, ci) => {
                      const base = contextModel.cells?.[ci] ?? NULL_VALUE;
                      const patch =
                        contextModel.kind === "existing" && contextModel.rowKey
                          ? updatesByRow[contextModel.rowKey]?.changes[col.name]
                          : undefined;
                      rowObj[col.name] = patch ?? base;
                    });
                    onDuplicateRow(rowObj);
                  }}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                >
                  <CopyPlus className="h-3.5 w-3.5 text-primary" />
                  Duplicate Row
                </ContextMenu.Item>
              )}
              <ContextMenu.Item
                onSelect={setSelectedCellsToNull}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
              >
                <Ban className="h-3.5 w-3.5 text-muted" />
                Set Selected to NULL
              </ContextMenu.Item>
              {contextRowModified && contextRowRef && onRevertRow && (
                <ContextMenu.Item
                  onSelect={() => onRevertRow(contextRowRef)}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-muted" />
                  Revert Row Changes
                </ContextMenu.Item>
              )}
              <ContextMenu.Item
                onSelect={() => {
                  if (contextModel.kind === "inserted" && contextModel.clientRowId) {
                    onRemoveInsertedRow?.(contextModel.clientRowId);
                  } else if (contextRowRef) {
                    onToggleDeleteRow?.(contextRowRef);
                  }
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10 focus:outline-none"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {contextRowDeleted ? "Undo Delete Row" : "Mark Row for Deletion"}
              </ContextMenu.Item>
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>

      {selectionStats && (
        <div className="flex items-center gap-3 border-t border-border bg-surface px-3 py-1 text-[11px] tabular-nums text-muted">
          <span>
            Selected: <strong className="text-foreground">{selectionStats.total.toLocaleString()}</strong> cells
          </span>
          {selectionStats.numericCount > 0 && (
            <>
              <span>
                Sum:{" "}
                <strong className="text-foreground">
                  {Number(selectionStats.sum.toFixed(4)).toLocaleString()}
                </strong>
              </span>
              <span>
                Avg:{" "}
                <strong className="text-foreground">
                  {Number((selectionStats.sum / selectionStats.numericCount).toFixed(4)).toLocaleString()}
                </strong>
              </span>
              <span>
                Min: <strong className="text-foreground">{selectionStats.min.toLocaleString()}</strong>
              </span>
              <span>
                Max: <strong className="text-foreground">{selectionStats.max.toLocaleString()}</strong>
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
});
