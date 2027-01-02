import type { ColumnMeta, DbValue } from "../../lib/bindings";
import { formatDbValue } from "../../lib/format";

const MIN_COL_WIDTH = 80;
const MAX_COL_WIDTH = 420;
const DEFAULT_COL_WIDTH = 150;
const SAMPLE_ROWS = 20;

let sharedCtx: CanvasRenderingContext2D | null = null;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (sharedCtx) return sharedCtx;
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  sharedCtx = canvas.getContext("2d");
  return sharedCtx;
}

function measureTextWidth(text: string, font: string): number {
  const ctx = getMeasureContext();
  if (!ctx) return text.length * 7.5;
  ctx.font = font;
  return ctx.measureText(text).width;
}

/**
 * Estimates optimal column widths using `canvas.measureText` on the header and first 20 rows
 * (modeled after DbGate's good column sizing pattern, U-08).
 */
export function computeAutoColumnWidths(columns: ColumnMeta[], rows: DbValue[][]): number[] {
  const uiFontFamily =
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, "Helvetica Neue", Arial, sans-serif';
  const headerFont = `600 11px ${uiFontFamily}`;
  const cellFont = `11px ${uiFontFamily}`;
  const sampleCount = Math.min(rows.length, SAMPLE_ROWS);

  return columns.map((col, colIdx) => {
    let maxW = measureTextWidth(col.name, headerFont) + (col.isPrimaryKey ? 38 : 26);
    for (let r = 0; r < sampleCount; r += 1) {
      const cell = rows[r]?.[colIdx];
      if (!cell || cell.type === "null") continue;
      const text = formatDbValue(cell);
      const clipped = text.length > 64 ? text.slice(0, 64) : text;
      const w = measureTextWidth(clipped, cellFont) + 22;
      if (w > maxW) maxW = w;
    }
    if (!Number.isFinite(maxW) || maxW <= 0) return DEFAULT_COL_WIDTH;
    return Math.round(Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, maxW)));
  });
}

/**
 * Prefix-sum offsets for O(log N) horizontal column virtualization lookup
 * (inspired by DbGate's `SeriesSizes.ts`, U-08).
 */
export interface ColumnPrefixLayout {
  widths: number[];
  offsets: number[];
  totalWidth: number;
}

export function buildColumnPrefixLayout(widths: number[]): ColumnPrefixLayout {
  const offsets = new Array<number>(widths.length);
  let acc = 0;
  for (let i = 0; i < widths.length; i += 1) {
    offsets[i] = acc;
    acc += widths[i];
  }
  return { widths, offsets, totalWidth: acc };
}
