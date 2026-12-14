import type { CellRange } from "../../lib/bindings";

export interface CellCoord {
  row: number;
  col: number;
}

/**
 * Range-based DataGrid selection model (U-06).
 *
 * Avoids DbGate's O(rows * cols) per-cell array allocation: selecting 100k x 50 cells
 * stores a single `{ r1: 0, c1: 0, r2: 99999, c2: 49 }` object in O(1) time and memory.
 */
export interface GridSelection {
  ranges: CellRange[];
  anchor: CellCoord | null;
  focus: CellCoord | null;
}

export const EMPTY_SELECTION: GridSelection = {
  ranges: [],
  anchor: null,
  focus: null,
};

export function normalizeRange(range: CellRange): CellRange {
  return {
    r1: Math.min(range.r1, range.r2),
    c1: Math.min(range.c1, range.c2),
    r2: Math.max(range.r1, range.r2),
    c2: Math.max(range.c1, range.c2),
  };
}

/** O(ranges.length) membership check — typically 1 comparison. */
export function isCellSelected(sel: GridSelection, row: number, col: number): boolean {
  for (let i = 0; i < sel.ranges.length; i += 1) {
    const r = sel.ranges[i];
    const rMin = r.r1 <= r.r2 ? r.r1 : r.r2;
    const rMax = r.r1 <= r.r2 ? r.r2 : r.r1;
    if (row < rMin || row > rMax) continue;
    const cMin = r.c1 <= r.c2 ? r.c1 : r.c2;
    const cMax = r.c1 <= r.c2 ? r.c2 : r.c1;
    if (col >= cMin && col <= cMax) return true;
  }
  return false;
}

export function selectSingleCell(row: number, col: number): GridSelection {
  const coord = { row, col };
  return {
    ranges: [{ r1: row, c1: col, r2: row, c2: col }],
    anchor: coord,
    focus: coord,
  };
}

export function addRangeSelection(prev: GridSelection, row: number, col: number): GridSelection {
  const coord = { row, col };
  return {
    ranges: [...prev.ranges, { r1: row, c1: col, r2: row, c2: col }],
    anchor: coord,
    focus: coord,
  };
}

export function extendSelectionTo(prev: GridSelection, row: number, col: number): GridSelection {
  if (!prev.anchor || prev.ranges.length === 0) {
    return selectSingleCell(row, col);
  }
  if (prev.focus && prev.focus.row === row && prev.focus.col === col) {
    return prev;
  }
  const nextRanges = prev.ranges.slice(0, -1);
  nextRanges.push({
    r1: prev.anchor.row,
    c1: prev.anchor.col,
    r2: row,
    c2: col,
  });
  return {
    ranges: nextRanges,
    anchor: prev.anchor,
    focus: { row, col },
  };
}

export function selectEntireRow(
  prev: GridSelection,
  row: number,
  colCount: number,
  additive: boolean,
): GridSelection {
  if (colCount <= 0) return EMPTY_SELECTION;
  const range: CellRange = { r1: row, c1: 0, r2: row, c2: colCount - 1 };
  return {
    ranges: additive ? [...prev.ranges, range] : [range],
    anchor: { row, col: 0 },
    focus: { row, col: colCount - 1 },
  };
}

export function selectEntireColumn(
  prev: GridSelection,
  col: number,
  rowCount: number,
  additive: boolean,
): GridSelection {
  if (rowCount <= 0) return EMPTY_SELECTION;
  const range: CellRange = { r1: 0, c1: col, r2: rowCount - 1, c2: col };
  return {
    ranges: additive ? [...prev.ranges, range] : [range],
    anchor: { row: 0, col },
    focus: { row: rowCount - 1, col },
  };
}

export function selectAllCells(rowCount: number, colCount: number): GridSelection {
  if (rowCount <= 0 || colCount <= 0) return EMPTY_SELECTION;
  return {
    ranges: [{ r1: 0, c1: 0, r2: rowCount - 1, c2: colCount - 1 }],
    anchor: { row: 0, col: 0 },
    focus: { row: rowCount - 1, col: colCount - 1 },
  };
}

export function countSelectedCells(sel: GridSelection): number {
  let total = 0;
  for (const raw of sel.ranges) {
    const r = normalizeRange(raw);
    total += (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1);
  }
  return total;
}

/**
 * Expands ranges into sorted unique row & column indices ONLY at copy time (U-06).
 */
export function collectSelectedIndices(
  sel: GridSelection,
  maxRows: number,
  maxCols: number,
): { rowIndices: number[]; colIndices: number[] } {
  const rowSet = new Set<number>();
  const colSet = new Set<number>();
  for (const raw of sel.ranges) {
    const r = normalizeRange(raw);
    const r1 = Math.max(0, r.r1);
    const r2 = Math.min(maxRows - 1, r.r2);
    const c1 = Math.max(0, r.c1);
    const c2 = Math.min(maxCols - 1, r.c2);
    for (let ri = r1; ri <= r2; ri += 1) rowSet.add(ri);
    for (let ci = c1; ci <= c2; ci += 1) colSet.add(ci);
  }
  return {
    rowIndices: Array.from(rowSet).sort((a, b) => a - b),
    colIndices: Array.from(colSet).sort((a, b) => a - b),
  };
}
