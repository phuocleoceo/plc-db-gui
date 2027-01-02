import type { ColumnMeta, CopyFormat, DatabaseEngine, DbValue } from "./bindings";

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

/** Sentinel used by boolean `<select>` editors to explicitly select SQL NULL (P0-06). */
export const BOOL_NULL_SENTINEL = "__NULL__";

function inferDbValueFromColumnType(raw: string, columnDataType?: string): DbValue {
  const dt = (columnDataType ?? "").trim().toLowerCase();
  if (!dt) return { type: "text", value: raw };
  if (dt === "bool" || dt === "boolean" || dt === "bit" || dt === "tinyint(1)") {
    const b = parseBoolText(raw);
    return b === null ? { type: "text", value: raw } : { type: "bool", value: b };
  }
  if (
    dt.includes("bigint") ||
    dt.includes("smallint") ||
    dt.includes("tinyint") ||
    dt.includes("mediumint") ||
    dt.includes("serial") ||
    dt === "int" ||
    dt === "integer" ||
    dt === "int2" ||
    dt === "int4" ||
    dt === "int8" ||
    dt.startsWith("int(")
  ) {
    return /^-?\d+$/.test(raw.trim()) ? { type: "int64", value: raw.trim() } : { type: "text", value: raw };
  }
  if (dt.includes("float") || dt.includes("double") || dt.includes("real") || dt === "binary_double") {
    const n = Number(raw);
    return raw.trim() !== "" && Number.isFinite(n)
      ? { type: "float64", value: n }
      : { type: "text", value: raw };
  }
  if (dt.includes("numeric") || dt.includes("decimal") || dt.includes("money") || dt === "number") {
    return { type: "decimal", value: raw.trim() };
  }
  if (dt.includes("json")) {
    return { type: "json", value: raw };
  }
  if (dt.includes("uuid") || dt === "uniqueidentifier") {
    return { type: "uuid", value: raw };
  }
  if (dt.includes("timestamp") || dt.includes("datetime")) {
    return { type: "timestamp", value: raw };
  }
  if (dt === "date") {
    return { type: "date", value: raw };
  }
  if (dt === "time" || dt.startsWith("time ") || dt.startsWith("time(")) {
    return { type: "time", value: raw };
  }
  return { type: "text", value: raw };
}

/**
 * Parses an inline edited cell string into a typed `DbValue`.
 *
 * U-27 / P0-06: Never silently turns magic strings like "(NULL)" or "NULL" into SQL NULL!
 * Setting a cell to NULL is always an explicit action (context menu, keyboard shortcut, or
 * selecting the `BOOL_NULL_SENTINEL` option in a nullable boolean dropdown).
 * When editing a cell whose original value is NULL, infers the typed `DbValue` from `columnDataType`.
 */
export function parseEditedCellValue(
  raw: string,
  original?: DbValue | null,
  dirty = true,
  columnDataType?: string,
  nullable = true,
): DbValue {
  if (raw === BOOL_NULL_SENTINEL && nullable) {
    return { type: "null" };
  }
  if (!dirty && original?.type === "null" && raw === "") {
    return { type: "null" };
  }
  if (!original || original.type === "null") {
    return inferDbValueFromColumnType(raw, columnDataType);
  }
  switch (original.type) {
    case "bool": {
      if (nullable && raw === "") return { type: "null" };
      return { type: "bool", value: raw.toLowerCase() === "true" || raw === "1" };
    }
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
    case "uuid":
      return { type: "uuid", value: raw };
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

/** Mirrors `SqlDialect::quote_ident` in Rust. */
export function quoteIdent(name: string, engine: DatabaseEngine): string {
  if (engine === "mySql") return `\`${name.replaceAll("`", "``")}\``;
  if (engine === "mssql") return `[${name.replaceAll("]", "]]")}]`;
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteString(text: string, engine: DatabaseEngine): string {
  const escaped = engine === "mySql" ? text.replaceAll("\\", "\\\\") : text;
  return `'${escaped.replaceAll("'", "''")}'`;
}

function oracleDatetime(raw: string, timestamp: boolean): string | null {
  const s = raw.trim().replace("T", " ").replace(/Z$/, " +00:00");
  if (!/^\d{4}-\d\d-\d\d[\d\-:. +]*$/.test(s)) return null;
  if (s.length === 10) return timestamp ? `TIMESTAMP '${s} 00:00:00'` : `DATE '${s}'`;
  return `TIMESTAMP '${s}'`;
}

function bytesLiteral(base64: string, engine: DatabaseEngine): string {
  const hex = Array.from(atob(base64), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  if (engine === "postgres") return `E'\\\\x${hex}'`;
  if (engine === "mssql") return `0x${hex}`;
  if (engine === "oracle") return `HEXTORAW('${hex}')`;
  return `X'${hex}'`;
}

/** Mirrors `SqlDialect::format_literal` in Rust, which formats large copies. */
export function sqlLiteral(cell: DbValue | undefined, engine: DatabaseEngine): string {
  if (!cell || cell.type === "null") return "NULL";
  switch (cell.type) {
    case "bool":
      if (engine === "mssql" || engine === "sqlite" || engine === "oracle") {
        return cell.value ? "1" : "0";
      }
      return cell.value ? "TRUE" : "FALSE";
    case "int64":
    case "decimal":
      return /^[\d+\-.eE]+$/.test(cell.value) ? cell.value : quoteString(cell.value, engine);
    case "float64":
      return Number.isFinite(cell.value) ? String(cell.value) : "NULL";
    case "json":
      return quoteString(cell.value, engine) + (engine === "postgres" ? "::jsonb" : "");
    case "bytes":
      return bytesLiteral(cell.value.base64, engine);
    case "array": {
      const items = cell.value.map((v) => sqlLiteral(v, engine)).join(", ");
      return engine === "postgres" || engine === "duckDb" || engine === "clickHouse"
        ? `ARRAY[${items}]`
        : quoteString(`[${items}]`, engine);
    }
    case "truncated":
      return quoteString(cell.value.preview, engine);
    default: {
      if (engine === "oracle" && (cell.type === "date" || cell.type === "timestamp")) {
        const literal = oracleDatetime(cell.value, cell.type === "timestamp");
        if (literal) return literal;
      }
      return (engine === "mssql" ? "N" : "") + quoteString(cell.value, engine);
    }
  }
}

function rowToSqlInsert(
  table: string,
  columns: ColumnMeta[],
  row: DbValue[],
  engine: DatabaseEngine,
): string {
  const cols = columns.map((c) => quoteIdent(c.name, engine)).join(", ");
  const vals = row.map((cell) => sqlLiteral(cell, engine)).join(", ");
  return `INSERT INTO ${quoteIdent(table, engine)} (${cols}) VALUES (${vals});`;
}

function rowToSqlUpdate(
  table: string,
  columns: ColumnMeta[],
  row: DbValue[],
  colIndices: number[],
  engine: DatabaseEngine,
): string {
  const all = columns.map((_, i) => i);
  const pkCols = all.filter((i) => columns[i].isPrimaryKey);
  // Without a key, match every column: one column alone could match other rows.
  const whereCols = pkCols.length > 0 ? pkCols : all;
  const name = (i: number) => quoteIdent(columns[i].name, engine);

  const sets = colIndices.map((i) => `${name(i)} = ${sqlLiteral(row[i], engine)}`).join(", ");
  const wheres = whereCols
    .map((i) => {
      const cell = row[i];
      if (!cell || cell.type === "null") return `${name(i)} IS NULL`;
      return `${name(i)} = ${sqlLiteral(cell, engine)}`;
    })
    .join(" AND ");
  return `UPDATE ${quoteIdent(table, engine)} SET ${sets} WHERE ${wheres};`;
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
  engine: DatabaseEngine,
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
            engine,
          ),
        )
        .join("\n");
    case "sqlUpdate":
      return rows
        .map((row) => rowToSqlUpdate(tableName, columns, row, colIndices, engine))
        .join("\n");
  }
}

/** Message of a failed command (`ErrorPayload`) or any other thrown value. */
export function errorText(err: unknown): string {
  return typeof err === "object" && err && "message" in err ? String(err.message) : String(err);
}
