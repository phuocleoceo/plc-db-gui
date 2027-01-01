import { snippetCompletion, type Completion } from "@codemirror/autocomplete";
import type { DatabaseEngine } from "../../lib/bindings";
import type { SqlSnippet } from "../../stores/useUiStore";

export const BUILTIN_SQL_SNIPPETS: SqlSnippet[] = [
  {
    id: "builtin-sel",
    trigger: "sel",
    label: "SELECT ... LIMIT",
    description: "Select rows from a table with filter and limit",
    sql: "SELECT *\nFROM ${table_name}\nWHERE ${1 = 1}\nLIMIT ${100};",
  },
  {
    id: "builtin-cnt",
    trigger: "cnt",
    label: "SELECT COUNT(*) GROUP BY",
    description: "Group count aggregation ordered descending",
    sql: "SELECT ${column_name}, COUNT(*) AS cnt\nFROM ${table_name}\nGROUP BY ${column_name}\nORDER BY cnt DESC\nLIMIT 50;",
  },
  {
    id: "builtin-cte",
    trigger: "cte",
    label: "WITH CTE AS (...)",
    description: "Common Table Expression skeleton",
    sql: "WITH ${cte_name} AS (\n  SELECT *\n  FROM ${table_name}\n  WHERE ${1 = 1}\n)\nSELECT *\nFROM ${cte_name}\nLIMIT 100;",
  },
  {
    id: "builtin-join",
    trigger: "join",
    label: "SELECT ... INNER JOIN",
    description: "Join two tables with aliases",
    sql: "SELECT a.*, b.*\nFROM ${table_a} a\nINNER JOIN ${table_b} b ON b.${a_id} = a.${id}\nLIMIT 100;",
  },
  {
    id: "builtin-win",
    trigger: "win",
    label: "ROW_NUMBER() OVER (...)",
    description: "Window function deduplication / top-N per group",
    sql: "SELECT *\nFROM (\n  SELECT\n    t.*,\n    ROW_NUMBER() OVER (PARTITION BY ${group_col} ORDER BY ${order_col} DESC) AS rn\n  FROM ${table_name} t\n) ranked\nWHERE rn = 1;",
  },
  {
    id: "builtin-case",
    trigger: "case",
    label: "CASE WHEN ... END",
    description: "Conditional expression",
    sql: "CASE\n  WHEN ${condition} THEN ${'value_1'}\n  ELSE ${'default_value'}\nEND",
  },
  {
    id: "builtin-idx",
    trigger: "idx",
    label: "CREATE INDEX",
    description: "Create a standard index on table columns",
    sql: "CREATE INDEX ${idx_table_col} ON ${table_name} (${column_name});",
  },
  {
    id: "builtin-ct",
    trigger: "ct",
    label: "CREATE TABLE",
    description: "Create a new table with primary key and timestamp",
    sql: "CREATE TABLE ${table_name} (\n  id BIGINT PRIMARY KEY,\n  name VARCHAR(255) NOT NULL,\n  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP\n);",
  },
];

export function getUpsertSnippetForEngine(engine: DatabaseEngine): SqlSnippet {
  if (engine === "mySql") {
    return {
      id: "builtin-upsert",
      trigger: "upsert",
      label: "INSERT ... ON DUPLICATE KEY UPDATE",
      description: "MySQL upsert statement",
      sql: "INSERT INTO ${table_name} (${id}, ${col})\nVALUES (${1}, ${'val'})\nON DUPLICATE KEY UPDATE ${col} = VALUES(${col});",
    };
  }
  if (engine === "mssql" || engine === "oracle") {
    return {
      id: "builtin-upsert",
      trigger: "upsert",
      label: "MERGE INTO ...",
      description: "SQL Standard / MSSQL / Oracle MERGE upsert",
      sql: "MERGE INTO ${target_table} AS t\nUSING (SELECT ${1} AS id, ${'val'} AS col) AS s\nON t.id = s.id\nWHEN MATCHED THEN UPDATE SET t.col = s.col\nWHEN NOT MATCHED THEN INSERT (id, col) VALUES (s.id, s.col);",
    };
  }
  return {
    id: "builtin-upsert",
    trigger: "upsert",
    label: "INSERT ... ON CONFLICT DO UPDATE",
    description: "PostgreSQL / SQLite upsert statement",
    sql: "INSERT INTO ${table_name} (${id}, ${col})\nVALUES (${1}, ${'val'})\nON CONFLICT (${id})\nDO UPDATE SET ${col} = EXCLUDED.${col};",
  };
}

export function getAllSnippets(
  engine: DatabaseEngine,
  customSnippets: SqlSnippet[] = [],
): SqlSnippet[] {
  const builtin = [...BUILTIN_SQL_SNIPPETS, getUpsertSnippetForEngine(engine)];
  const matchingCustom = customSnippets.filter(
    (s) => !s.engine || s.engine === "all" || s.engine === engine,
  );
  return [...matchingCustom, ...builtin];
}

/** Strips CodeMirror snippet placeholders `${name}` when inserting via menu click. */
export function expandSnippetPlainText(sql: string): string {
  return sql.replace(/\$\{([^}]+)\}/g, "$1");
}

export function buildSnippetCompletions(
  engine: DatabaseEngine,
  customSnippets: SqlSnippet[] = [],
): Completion[] {
  return getAllSnippets(engine, customSnippets).map((s) =>
    snippetCompletion(s.sql, {
      label: s.trigger,
      type: "text",
      detail: `snippet · ${s.label}`,
      info: s.description,
      boost: 4,
    }),
  );
}
