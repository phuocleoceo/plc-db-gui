import * as ContextMenu from "@radix-ui/react-context-menu";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, ExternalLink, KeyRound, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ColumnMeta, ColumnSort, DbValue, RowInsert } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import {
  formatDbValue,
  parseEditedCellValue,
  rowToCsv,
  rowToJson,
  rowToSqlInsert,
} from "../../lib/format";
import { serializePk } from "../../stores/useChangesetStore";
import type { InspectedCellTarget } from "./CellInspector";

interface DataGridProps {
  tableName?: string;
  columns: ColumnMeta[];
  rows: DbValue[][];
  sorts?: ColumnSort[];
  editable?: boolean;
  primaryKeyColumns?: string[];
  /** Pending edits from Changeset store */
  updatesByPk?: Record<string, { changes: Record<string, DbValue> }>;
  deletesByPk?: Record<string, unknown>;
  insertedRows?: RowInsert[];
  onToggleSort?: (column: string, multi: boolean) => void;
  onEditCell?: (pk: Record<string, DbValue>, column: string, newValue: DbValue) => void;
  onEditInsertedCell?: (clientRowId: string, column: string, newValue: DbValue) => void;
  onToggleDeleteRow?: (pk: Record<string, DbValue>) => void;
  onRemoveInsertedRow?: (clientRowId: string) => void;
  onInspectCell?: (target: InspectedCellTarget) => void;
  onForeignKeyJump?: (refTable: string, refColumn: string, value: DbValue) => void;
}

interface GridRowModel {
  kind: "existing" | "inserted";
  index: number;
  clientRowId?: string;
  cells: DbValue[];
  pk?: Record<string, DbValue>;
  pkKey?: string;
}

export function DataGrid({
  tableName = "result",
  columns,
  rows,
  sorts = [],
  editable = false,
  primaryKeyColumns = [],
  updatesByPk = {},
  deletesByPk = {},
  insertedRows = [],
  onToggleSort,
  onEditCell,
  onEditInsertedCell,
  onToggleDeleteRow,
  onRemoveInsertedRow,
  onInspectCell,
  onForeignKeyJump,
}: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selectedCell, setSelectedCell] = useState<{ row: number; col: number } | null>(null);
  const [editingCell, setEditingCell] = useState<{
    row: number;
    col: number;
    draft: string;
  } | null>(null);

  const pkIndices = useMemo(
    () =>
      primaryKeyColumns
        .map((pkName) => ({ name: pkName, idx: columns.findIndex((c) => c.name === pkName) }))
        .filter((x) => x.idx >= 0),
    [primaryKeyColumns, columns],
  );

  const data: GridRowModel[] = useMemo(() => {
    const insertedModels: GridRowModel[] = insertedRows.map((ins, i) => ({
      kind: "inserted",
      index: i,
      clientRowId: ins.clientRowId,
      cells: columns.map((col) => ins.values[col.name] ?? { type: "null" }),
    }));

    const existingModels: GridRowModel[] = rows.map((r, i) => {
      let pk: Record<string, DbValue> | undefined;
      let pkKey: string | undefined;
      if (pkIndices.length > 0) {
        pk = {};
        for (const item of pkIndices) {
          pk[item.name] = r[item.idx] ?? { type: "null" };
        }
        pkKey = serializePk(pk);
      }
      return { kind: "existing", index: i, cells: r, pk, pkKey };
    });

    return [...insertedModels, ...existingModels];
  }, [insertedRows, rows, columns, pkIndices]);

  const tableColumns = useMemo<ColumnDef<GridRowModel>[]>(
    () =>
      columns.map((col, colIdx) => ({
        id: col.name,
        header: () => {
          const sortEntry = sorts.find((s) => s.column === col.name);
          return (
            <button
              type="button"
              onClick={(e) => onToggleSort?.(col.name, e.shiftKey)}
              className="flex w-full items-center justify-between gap-1 text-left"
              title={`${col.name} (${col.dataType})`}
            >
              <span className="flex items-center gap-1 truncate font-semibold">
                {col.isPrimaryKey && <KeyRound className="h-3 w-3 shrink-0 text-amber-500" />}
                <span className="truncate">{col.name}</span>
              </span>
              <span className="flex shrink-0 items-center gap-0.5 text-[10px] text-muted">
                {sortEntry?.direction === "asc" && <ArrowUp className="h-3 w-3 text-primary" />}
                {sortEntry?.direction === "desc" && <ArrowDown className="h-3 w-3 text-primary" />}
              </span>
            </button>
          );
        },
        size: 160,
        minSize: 70,
        maxSize: 600,
        cell: ({ row }) => {
          const model = row.original;
          const baseVal = model.cells[colIdx] ?? { type: "null" };
          const pendingPatch =
            model.kind === "existing" && model.pkKey
              ? updatesByPk[model.pkKey]?.changes[col.name]
              : undefined;
          const displayVal = pendingPatch ?? baseVal;
          const isModified = pendingPatch !== undefined;
          const isSelected = selectedCell?.row === row.index && selectedCell?.col === colIdx;
          const isEditing = editingCell?.row === row.index && editingCell?.col === colIdx;

          if (isEditing) {
            return (
              <input
                autoFocus
                value={editingCell.draft}
                onChange={(e) =>
                  setEditingCell({ ...editingCell, draft: e.target.value })
                }
                onBlur={() => commitInlineEdit(model, col, colIdx, displayVal, editingCell.draft)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitInlineEdit(model, col, colIdx, displayVal, editingCell.draft);
                  } else if (e.key === "Escape") {
                    setEditingCell(null);
                  }
                }}
                className="h-full w-full bg-background px-1.5 font-mono text-xs text-foreground outline-2 outline-primary"
              />
            );
          }

          return (
            <div
              onClick={() => {
                setSelectedCell({ row: row.index, col: colIdx });
                onInspectCell?.({
                  columnName: col.name,
                  value: displayVal,
                  rowIndex: row.index,
                  primaryKey: model.pk,
                });
              }}
              onDoubleClick={() => {
                if (!editable) return;
                if (model.kind === "existing" && !model.pk) return;
                setEditingCell({
                  row: row.index,
                  col: colIdx,
                  draft: displayVal.type === "null" ? "" : formatDbValue(displayVal),
                });
              }}
              className={cn(
                "flex h-full w-full items-center justify-between gap-1 truncate px-2 font-mono text-xs select-none",
                displayVal.type === "null" && "italic text-muted",
                isModified && "bg-amber-500/20 text-foreground",
                isSelected && "ring-1 ring-inset ring-primary bg-primary/10",
              )}
            >
              <span className="truncate">{formatDbValue(displayVal)}</span>
              {col.fkRefTable && col.fkRefColumn && displayVal.type !== "null" && onForeignKeyJump && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onForeignKeyJump(col.fkRefTable!, col.fkRefColumn!, displayVal);
                  }}
                  title={`Jump to ${col.fkRefTable}.${col.fkRefColumn}`}
                  className="shrink-0 rounded p-0.5 text-primary opacity-70 hover:bg-primary/15 hover:opacity-100"
                >
                  <ExternalLink className="h-3 w-3" />
                </button>
              )}
            </div>
          );
        },
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, sorts, updatesByPk, selectedCell, editingCell, editable],
  );

  const commitInlineEdit = (
    model: GridRowModel,
    col: ColumnMeta,
    _colIdx: number,
    originalVal: DbValue,
    draft: string,
  ) => {
    setEditingCell(null);
    const parsed = parseEditedCellValue(draft, originalVal);
    if (model.kind === "inserted" && model.clientRowId) {
      onEditInsertedCell?.(model.clientRowId, col.name, parsed);
    } else if (model.kind === "existing" && model.pk) {
      onEditCell?.(model.pk, col.name, parsed);
    }
  };

  const table = useReactTable({
    data,
    columns: tableColumns,
    columnResizeMode: "onChange",
    getCoreRowModel: getCoreRowModel(),
  });

  const tableRows = table.getRowModel().rows;
  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 28,
    overscan: 20,
  });

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!selectedCell || editingCell) return;
    const { row, col } = selectedCell;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedCell({ row: Math.min(tableRows.length - 1, row + 1), col });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedCell({ row: Math.max(0, row - 1), col });
    } else if (e.key === "ArrowRight" || e.key === "Tab") {
      e.preventDefault();
      setSelectedCell({ row, col: Math.min(columns.length - 1, col + 1) });
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSelectedCell({ row, col: Math.max(0, col - 1) });
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
      const model = tableRows[row]?.original;
      if (model) {
        const val = model.cells[col];
        void navigator.clipboard.writeText(formatDbValue(val));
      }
    }
  };

  if (columns.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted">
        No columns to display.
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="relative h-full w-full overflow-auto bg-background focus:outline-none"
    >
      <div style={{ width: table.getTotalSize() + 44 }} className="min-w-full">
        {/* Sticky Header */}
        <div className="sticky top-0 z-10 flex border-b border-border bg-surface text-xs">
          <div className="flex w-11 shrink-0 items-center justify-center border-r border-border text-[10px] font-semibold text-muted">
            #
          </div>
          {table.getHeaderGroups().map((hg) =>
            hg.headers.map((header) => (
              <div
                key={header.id}
                style={{ width: header.getSize() }}
                className="relative flex h-8 shrink-0 items-center border-r border-border px-2 text-foreground"
              >
                {flexRender(header.column.columnDef.header, header.getContext())}
                <div
                  onMouseDown={header.getResizeHandler()}
                  onTouchStart={header.getResizeHandler()}
                  className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-primary/60"
                />
              </div>
            )),
          )}
        </div>

        {/* Virtualized Rows */}
        <div
          style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: "relative" }}
        >
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const row = tableRows[vRow.index];
            const model = row.original;
            const isDeleted = Boolean(
              model.kind === "existing" && model.pkKey && deletesByPk[model.pkKey],
            );
            const isInserted = model.kind === "inserted";

            return (
              <ContextMenu.Root key={row.id}>
                <ContextMenu.Trigger asChild>
                  <div
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className={cn(
                      "flex border-b border-border/60 hover:bg-surface-muted/60",
                      isInserted && "bg-emerald-500/10",
                      isDeleted && "bg-red-500/15 line-through opacity-75",
                    )}
                  >
                    <div className="flex w-11 shrink-0 items-center justify-center border-r border-border bg-surface/60 font-mono text-[10px] text-muted">
                      {isInserted ? "+" : model.index + 1}
                    </div>
                    {row.getVisibleCells().map((cell) => (
                      <div
                        key={cell.id}
                        style={{ width: cell.column.getSize() }}
                        className="h-full shrink-0 border-r border-border/60"
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </div>
                    ))}
                  </div>
                </ContextMenu.Trigger>

                <ContextMenu.Portal>
                  <ContextMenu.Content className="z-50 min-w-44 rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                    <ContextMenu.Item
                      onSelect={() => {
                        const colIdx = selectedCell?.col ?? 0;
                        void navigator.clipboard.writeText(formatDbValue(model.cells[colIdx]));
                      }}
                      className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                    >
                      Copy Cell Value
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      onSelect={() => void navigator.clipboard.writeText(rowToCsv(model.cells))}
                      className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                    >
                      Copy Row as CSV
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      onSelect={() =>
                        void navigator.clipboard.writeText(rowToJson(columns, model.cells))
                      }
                      className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                    >
                      Copy Row as JSON
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      onSelect={() =>
                        void navigator.clipboard.writeText(
                          rowToSqlInsert(tableName, columns, model.cells),
                        )
                      }
                      className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none"
                    >
                      Copy Row as SQL INSERT
                    </ContextMenu.Item>
                    {editable && (
                      <>
                        <ContextMenu.Separator className="my-1 h-px bg-border" />
                        <ContextMenu.Item
                          onSelect={() => {
                            if (model.kind === "inserted" && model.clientRowId) {
                              onRemoveInsertedRow?.(model.clientRowId);
                            } else if (model.pk) {
                              onToggleDeleteRow?.(model.pk);
                            }
                          }}
                          className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 text-danger hover:bg-danger/10 focus:outline-none"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {isDeleted ? "Undo Delete Row" : "Mark Row for Deletion"}
                        </ContextMenu.Item>
                      </>
                    )}
                  </ContextMenu.Content>
                </ContextMenu.Portal>
              </ContextMenu.Root>
            );
          })}
        </div>
      </div>
    </div>
  );
}
