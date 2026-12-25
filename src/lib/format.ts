import type { ColumnMeta, CopyFormat, DbValue } from "./bindings";

export function formatDbValue(val: DbValue | undefined): string {
  if (!val || val.type === "null") return "NULL";
  switch (val.type) {
    case "bool":
      return val.value ? "true" : "false";
    case "int64":
    case "decimal":
    case "text":
    case "date":
    case "time":
    case "timestamp":
    case "json":
    case "uuid":
      return val.value;
    case "float64":
      return String(val.value);
    case "bytes":
      return `<Binary ${formatBytes(val.value.byte_len)}>`;
    case "array":
      return `[${val.value.map(formatDbValue).join(", ")}]`;
    case "truncated":
      return `${val.value.preview}… (${formatBytes(val.value.total_bytes)})`;
  }
}

/**
 * Parses an inline edited cell string into a typed `DbValue`.
 *
 * U-27: Never silently turns magic strings like "(NULL)" or "NULL" into SQL NULL!
 * Setting a cell to NULL is always an explicit action (context menu / keyboard shortcut).
 * Empty string produces an empty string `""` (not NULL), unless the cell was originally NULL
 * and the user did not change anything.
 */
export function parseEditedCellValue(raw: string, original?: DbValue, dirty = true): DbValue {
  if (!dirty && original?.type === "null" && raw === "") {
    return { type: "null" };
  }
  switch (original?.type) {
    case "bool":
      return { type: "bool", value: raw.toLowerCase() === "true" || raw === "1" };
    case "int64":
      return { type: "int64", value: raw };
    case "float64": {
      const n = Number(raw);
      return Number.isNaN(n) ? { type: "text", value: raw } : { type: "float64", value: n };
    }
    case "decimal":
      return { type: "decimal", value: raw };
    case "json":
      return { type: "json", value: raw };
    // Keep temporal types so engines can emit typed literals (Oracle: TIMESTAMP '…')
    case "date":
    case "time":
    case "timestamp":
      return { type: original.type, value: raw };
    default:
      return { type: "text", value: raw };
  }
}

/** Reads the usual true / false spellings; `null` when `raw` is neither. */
export function parseBoolText(raw: string): boolean | null {
  const text = raw.trim().toLowerCase();
  if (["true", "t", "yes", "y", "on", "1"].includes(text)) return true;
  if (["false", "f", "no", "n", "off", "0"].includes(text)) return false;
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Formats row counts compactly, e.g. `~1.2M rows` when estimated (U-07). */
export function formatRowCount(count: number | null | undefined, estimated = false): string {
  if (count == null) return "";
  const prefix = estimated ? "~" : "";
  if (estimated && count >= 1_000_000) {
    return `${prefix}${(count / 1_000_000).toFixed(1)}M rows`;
  }
  if (estimated && count >= 10_000) {
    return `${prefix}${(count / 1_000).toFixed(1)}K rows`;
  }
  return `${prefix}${count.toLocaleString()} rows`;
}

function escapeDelimited(str: string, sep: string): string {
  if (str.includes(sep) || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function rowToCsv(row: DbValue[]): string {
  return row
    .map((cell) => escapeDelimited(cell.type === "null" ? "" : formatDbValue(cell), ","))
    .join(",");
}

export function rowToTsv(row: DbValue[]): string {
  return row
    .map((cell) => escapeDelimited(cell.type === "null" ? "" : formatDbValue(cell), "\t"))
    .join("\t");
}

export function rowToJson(columns: ColumnMeta[], row: DbValue[]): string {
  const obj: Record<string, unknown> = {};
  columns.forEach((col, i) => {
    const val = row[i];
    if (!val || val.type === "null") {
      obj[col.name] = null;
    } else if (val.type === "bool" || val.type === "float64") {
      obj[col.name] = val.value;
    } else {
      obj[col.name] = formatDbValue(val);
    }
  });
  return JSON.stringify(obj, null, 2);
}

function sqlLiteral(cell: DbValue | undefined): string {
  if (!cell || cell.type === "null") return "NULL";
  if (cell.type === "bool") return cell.value ? "TRUE" : "FALSE";
  if (cell.type === "int64" || cell.type === "decimal" || cell.type === "float64") {
    return String(cell.value);
  }
  return `'${formatDbValue(cell).replaceAll("'", "''")}'`;
}

export function rowToSqlInsert(table: string, columns: ColumnMeta[], row: DbValue[]): string {
  const cols = columns.map((c) => `"${c.name}"`).join(", ");
  const vals = row.map((cell) => sqlLiteral(cell)).join(", ");
  return `INSERT INTO "${table}" (${cols}) VALUES (${vals});`;
}

export function rowToSqlUpdate(
  table: string,
  columns: ColumnMeta[],
  row: DbValue[],
  selectedColIndices?: number[],
): string {
  const colIdx = selectedColIndices ?? columns.map((_, i) => i);
  const pkCols = columns
    .map((c, i) => (c.isPrimaryKey ? i : -1))
    .filter((i) => i >= 0);
  const whereCols = pkCols.length > 0 ? pkCols : [0];

  const sets = colIdx.map((i) => `"${columns[i].name}" = ${sqlLiteral(row[i])}`).join(", ");
  const wheres = whereCols
    .map((i) => {
      const cell = row[i];
      if (!cell || cell.type === "null") return `"${columns[i].name}" IS NULL`;
      return `"${columns[i].name}" = ${sqlLiteral(cell)}`;
    })
    .join(" AND ");
  return `UPDATE "${table}" SET ${sets} WHERE ${wheres};`;
}

/**
 * Formats a client-side selection of rows & column indices in any supported CopyFormat (U-43).
 */
export function formatGridSelection(
  tableName: string,
  columns: ColumnMeta[],
  rows: DbValue[][],
  colIndices: number[],
  format: CopyFormat,
): string {
  if (rows.length === 0 || colIndices.length === 0) return "";
  const selectedCols = colIndices.map((i) => columns[i]);

  switch (format) {
    case "csv":
    case "tsv": {
      const sep = format === "csv" ? "," : "\t";
      const lines: string[] = [];
      if (rows.length > 1 || colIndices.length > 1) {
        lines.push(selectedCols.map((c) => escapeDelimited(c.name, sep)).join(sep));
      }
      for (const row of rows) {
        lines.push(
          colIndices
            .map((ci) => {
              const cell = row[ci];
              const str = !cell || cell.type === "null" ? "" : formatDbValue(cell);
              return escapeDelimited(str, sep);
            })
            .join(sep),
        );
      }
      return lines.join("\n");
    }
    case "json": {
      const objs = rows.map((row) => {
        const obj: Record<string, unknown> = {};
        for (const ci of colIndices) {
          const col = columns[ci];
          const val = row[ci];
          if (!val || val.type === "null") obj[col.name] = null;
          else if (val.type === "bool" || val.type === "float64") obj[col.name] = val.value;
          else obj[col.name] = formatDbValue(val);
        }
        return obj;
      });
      return JSON.stringify(objs.length === 1 ? objs[0] : objs, null, 2);
    }
    case "markdown": {
      const header = `| ${selectedCols.map((c) => c.name).join(" | ")} |`;
      const divider = `| ${selectedCols.map(() => "---").join(" | ")} |`;
      const body = rows.map(
        (row) =>
          `| ${colIndices
            .map((ci) => {
              const cell = row[ci];
              return !cell || cell.type === "null"
                ? "NULL"
                : formatDbValue(cell).replaceAll("|", "\\|").replaceAll("\n", " ");
            })
            .join(" | ")} |`,
      );
      return [header, divider, ...body].join("\n");
    }
    case "sqlInsert":
      return rows
        .map((row) =>
          rowToSqlInsert(
            tableName,
            selectedCols,
            colIndices.map((ci) => row[ci] ?? { type: "null" }),
          ),
        )
        .join("\n");
    case "sqlUpdate":
      return rows
        .map((row) => rowToSqlUpdate(tableName, columns, row, colIndices))
        .join("\n");
  }
}

/** Message of a failed command (`ErrorPayload`) or any other thrown value. */
export function errorText(err: unknown): string {
  return typeof err === "object" && err && "message" in err ? String(err.message) : String(err);
}
