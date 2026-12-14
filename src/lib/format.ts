import type { ColumnMeta, DbValue } from "./bindings";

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

export function parseEditedCellValue(raw: string, original?: DbValue): DbValue {
  if (raw === "" && original?.type === "null") {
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
    default:
      return { type: "text", value: raw };
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function rowToCsv(row: DbValue[]): string {
  return row
    .map((cell) => {
      const str = cell.type === "null" ? "" : formatDbValue(cell);
      if (str.includes(",") || str.includes('"') || str.includes("\n")) {
        return `"${str.replaceAll('"', '""')}"`;
      }
      return str;
    })
    .join(",");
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

export function rowToSqlInsert(table: string, columns: ColumnMeta[], row: DbValue[]): string {
  const cols = columns.map((c) => `"${c.name}"`).join(", ");
  const vals = row
    .map((cell) => {
      if (!cell || cell.type === "null") return "NULL";
      if (cell.type === "bool") return cell.value ? "TRUE" : "FALSE";
      if (cell.type === "int64" || cell.type === "decimal" || cell.type === "float64") {
        return String(cell.value);
      }
      return `'${formatDbValue(cell).replaceAll("'", "''")}'`;
    })
    .join(", ");
  return `INSERT INTO "${table}" (${cols}) VALUES (${vals});`;
}
