import type { ConnectionConfig, DatabaseEngine, TableStructure } from "./bindings";

/** Common SQL data types suggested per engine in Create Table & Structure Editor. */
export const DATA_TYPES_BY_ENGINE: Record<DatabaseEngine, string[]> = {
  postgres: [
    "BIGINT",
    "BIGSERIAL",
    "INTEGER",
    "SERIAL",
    "SMALLINT",
    "NUMERIC(12,2)",
    "DOUBLE PRECISION",
    "BOOLEAN",
    "VARCHAR(255)",
    "TEXT",
    "CHAR(36)",
    "UUID",
    "DATE",
    "TIME",
    "TIMESTAMP",
    "TIMESTAMPTZ",
    "JSONB",
    "JSON",
    "BYTEA",
  ],
  mySql: [
    "BIGINT",
    "INT",
    "SMALLINT",
    "TINYINT(1)",
    "DECIMAL(12,2)",
    "DOUBLE",
    "BOOLEAN",
    "VARCHAR(255)",
    "CHAR(36)",
    "TEXT",
    "MEDIUMTEXT",
    "DATE",
    "TIME",
    "DATETIME",
    "TIMESTAMP",
    "JSON",
    "BLOB",
  ],
  sqlite: ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC", "BOOLEAN", "DATETIME"],
  mssql: [
    "BIGINT",
    "INT",
    "SMALLINT",
    "TINYINT",
    "BIT",
    "DECIMAL(12,2)",
    "FLOAT",
    "NVARCHAR(255)",
    "NVARCHAR(MAX)",
    "VARCHAR(255)",
    "UNIQUEIDENTIFIER",
    "DATE",
    "TIME",
    "DATETIME2",
    "DATETIMEOFFSET",
    "VARBINARY(MAX)",
  ],
  oracle: [
    "NUMBER",
    "NUMBER(10)",
    "NUMBER(18,2)",
    "INTEGER",
    "VARCHAR2(255)",
    "NVARCHAR2(255)",
    "CHAR(1)",
    "CLOB",
    "BLOB",
    "DATE",
    "TIMESTAMP",
    "TIMESTAMP WITH TIME ZONE",
    "RAW(16)",
  ],
  duckDb: [
    "BIGINT",
    "INTEGER",
    "DOUBLE",
    "DECIMAL(12,2)",
    "BOOLEAN",
    "VARCHAR",
    "UUID",
    "DATE",
    "TIMESTAMP",
    "JSON",
    "BLOB",
  ],
  clickHouse: [
    "Int64",
    "Int32",
    "UInt64",
    "Float64",
    "Decimal(12,2)",
    "Bool",
    "String",
    "UUID",
    "Date",
    "DateTime",
  ],
  redis: ["STRING"],
  mongoDb: ["bson"],
};

export function quoteIdent(engine: DatabaseEngine, name: string): string {
  if (engine === "mySql") return `\`${name.replace(/`/g, "``")}\``;
  if (engine === "mssql") return `[${name.replace(/\]/g, "]]")}]`;
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteTable(
  engine: DatabaseEngine,
  schema: string | null | undefined,
  table: string,
): string {
  return schema ? `${quoteIdent(engine, schema)}.${quoteIdent(engine, table)}` : quoteIdent(engine, table);
}

/** Builds a SQL template (SELECT / INSERT / UPDATE / DELETE) for a table. */
export function buildSqlTemplate(
  kind: "select" | "insert" | "update" | "delete",
  engine: DatabaseEngine,
  schema: string | null | undefined,
  table: string,
  structure?: TableStructure | null,
): string {
  const target = quoteTable(engine, schema, table);
  const cols = structure?.columns ?? [];
  const pkCols = cols.filter((c) => c.isPrimaryKey);
  const whereCol = pkCols[0]?.name ?? cols[0]?.name ?? "id";

  if (kind === "select") {
    const colList = cols.length > 0 ? cols.map((c) => quoteIdent(engine, c.name)).join(",\n  ") : "*";
    const limitClause =
      engine === "mssql"
        ? "\nORDER BY 1\nOFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY;"
        : engine === "oracle"
          ? "\nFETCH FIRST 100 ROWS ONLY;"
          : "\nLIMIT 100;";
    return `SELECT\n  ${colList}\nFROM ${target}${limitClause}`;
  }

  if (kind === "insert") {
    const editable = cols.filter((c) => !c.isAutoIncrement);
    const list = editable.length > 0 ? editable : cols;
    const colNames = list.length > 0 ? list.map((c) => quoteIdent(engine, c.name)).join(", ") : "col1, col2";
    const placeholders = list.length > 0 ? list.map((c) => `:${c.name}`).join(", ") : ":val1, :val2";
    return `INSERT INTO ${target} (${colNames})\nVALUES (${placeholders});`;
  }

  if (kind === "update") {
    const nonPk = cols.filter((c) => !c.isPrimaryKey);
    const setList =
      nonPk.length > 0
        ? nonPk.map((c) => `  ${quoteIdent(engine, c.name)} = :${c.name}`).join(",\n")
        : "  col1 = :val1";
    return `UPDATE ${target}\nSET\n${setList}\nWHERE ${quoteIdent(engine, whereCol)} = :${whereCol};`;
  }

  return `DELETE FROM ${target}\nWHERE ${quoteIdent(engine, whereCol)} = :${whereCol};`;
}

/** Generates a SQL statement to switch the active schema/database in a QueryTab session. */
export function buildSwitchContextSql(
  engine: DatabaseEngine,
  target: string,
  kind: "database" | "schema",
): string | null {
  const ident = quoteIdent(engine, target);
  if (engine === "postgres") {
    if (kind === "schema") return `SET search_path TO ${ident};`;
    return null;
  }
  if (engine === "mySql") {
    return `USE ${ident};`;
  }
  if (engine === "mssql") {
    if (kind === "database") return `USE ${ident};`;
    return null;
  }
  if (engine === "oracle") {
    return `ALTER SESSION SET CURRENT_SCHEMA = ${ident};`;
  }
  if (engine === "duckDb") {
    return `USE ${ident};`;
  }
  return null;
}

/** Builds a shareable connection URI (without password) for Copy Connection URI. */
export function buildConnectionUri(conn: ConnectionConfig): string {
  if (conn.connectionUri) return conn.connectionUri;
  if (conn.engine === "sqlite" || conn.engine === "duckDb") {
    return `${conn.engine === "sqlite" ? "sqlite" : "duckdb"}://${conn.filePath ?? ":memory:"}`;
  }
  const schemeMap: Record<DatabaseEngine, string> = {
    postgres: "postgresql",
    mySql: "mysql",
    sqlite: "sqlite",
    mssql: "mssql",
    oracle: "oracle",
    redis: "redis",
    mongoDb: "mongodb",
    duckDb: "duckdb",
    clickHouse: "clickhouse",
  };
  const scheme = schemeMap[conn.engine] ?? conn.engine;
  const user = conn.username ? `${encodeURIComponent(conn.username)}@` : "";
  const host = conn.host || "127.0.0.1";
  const port = conn.port ? `:${conn.port}` : "";
  const path =
    conn.engine === "redis"
      ? `/${conn.redisDb ?? 0}`
      : conn.database
        ? `/${encodeURIComponent(conn.database)}`
        : "";
  return `${scheme}://${user}${host}${port}${path}`;
}

export type SqlParamType = "auto" | "string" | "number" | "null" | "raw";

function matchDollarQuoteTag(sql: string, pos: number): string | null {
  if (sql[pos] !== "$") return null;
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(pos));
  return m ? m[0] : null;
}

/**
 * Extracts unique SQL parameter placeholders (`:name`, `@name`, `$1`) outside
 * single/double-quoted strings (including MySQL `\'`), dollar-quoted strings (`$$...$$`),
 * line comments (`--`), and block comments (`/* ... *\/`).
 * Ignores PostgreSQL type casts like `::text` or `::jsonb`.
 */
export function extractSqlParameters(sql: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment
    if (ch === "-" && next === "-") {
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    // Single-quoted string (supports both '' and MySQL \')
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          i += 2;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Double-quoted identifier
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Postgres dollar-quoted string (`$$...$$` or `$tag$...$tag$`, P3-03)
    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        i = closeIdx >= 0 ? closeIdx + tag.length : len;
        continue;
      }
    }
    // Postgres type cast `::type`
    if (ch === ":" && next === ":") {
      i += 2;
      continue;
    }

    const prev = i > 0 ? sql[i - 1] : " ";
    const boundaryBefore = !/[A-Za-z0-9_$]/.test(prev);
    if (boundaryBefore && (ch === ":" || ch === "@" || ch === "$")) {
      const rest = sql.slice(i);
      const m =
        ch === "$"
          ? /^\$(\d+)\b/.exec(rest)
          : ch === ":"
            ? /^:([A-Za-z_][A-Za-z0-9_]*)\b/.exec(rest)
            : /^@([A-Za-z_][A-Za-z0-9_]*)\b/.exec(rest);
      if (m) {
        const token = m[0];
        if (!seen.has(token)) {
          seen.add(token);
          found.push(token);
        }
        i += token.length;
        continue;
      }
    }
    i += 1;
  }

  return found;
}

/**
 * Replaces parameter placeholders with safely formatted SQL literals outside
 * quotes, dollar-quotes, and comments (P3-03).
 * Preserves leading-zero strings like `"00123"` as quoted strings in `auto` mode.
 */
export function substituteSqlParameters(
  sql: string,
  values: Record<string, string>,
  rawMode?: Record<string, boolean>,
  paramTypes?: Record<string, SqlParamType>,
): string {
  let out = "";
  let i = 0;
  const len = sql.length;

  const formatVal = (token: string): string => {
    const raw = values[token] ?? "";
    const explicitType = paramTypes?.[token] ?? (rawMode?.[token] ? "raw" : "auto");
    if (explicitType === "raw") return raw;
    if (explicitType === "null") return "NULL";
    if (explicitType === "string") return `'${raw.replace(/'/g, "''")}'`;
    if (explicitType === "number") {
      const t = raw.trim();
      return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(t) ? t : `'${raw.replace(/'/g, "''")}'`;
    }
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.toUpperCase() === "NULL") return "NULL";
    if (/^(TRUE|FALSE)$/i.test(trimmed)) return trimmed.toUpperCase();
    // Preserve leading-zero numeric codes (e.g. "00123") as strings!
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return trimmed;
    return `'${raw.replace(/'/g, "''")}'`;
  };

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      const start = i;
      while (i < len && sql[i] !== "\n") i += 1;
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') i += 2;
        else if (sql[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const end = closeIdx >= 0 ? closeIdx + tag.length : len;
        out += sql.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === ":" && next === ":") {
      out += "::";
      i += 2;
      continue;
    }

    const prev = i > 0 ? sql[i - 1] : " ";
    const boundaryBefore = !/[A-Za-z0-9_$]/.test(prev);
    if (boundaryBefore && (ch === ":" || ch === "@" || ch === "$")) {
      const rest = sql.slice(i);
      const m =
        ch === "$"
          ? /^\$(\d+)\b/.exec(rest)
          : ch === ":"
            ? /^:([A-Za-z_][A-Za-z0-9_]*)\b/.exec(rest)
            : /^@([A-Za-z_][A-Za-z0-9_]*)\b/.exec(rest);
      if (m && m[0] in values) {
        out += formatVal(m[0]);
        i += m[0].length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export interface ExplainPlanNode {
  depth: number;
  label: string;
  cost?: string;
  rows?: string;
  actualTime?: string;
  isWarning: boolean;
  details: string[];
}

/** Parses text EXPLAIN output (Postgres / SQLite / MySQL / Oracle) into structured visual nodes. */
export function parseExplainPlan(plan: string): ExplainPlanNode[] {
  const lines = plan.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const nodes: ExplainPlanNode[] = [];

  for (const raw of lines) {
    const leadingSpaces = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    const isArrow = trimmed.startsWith("->");
    const clean = isArrow ? trimmed.slice(2).trim() : trimmed;

    // Attach detail lines (Filter:, Index Cond:, Buffers:, etc.) to the previous node
    if (
      nodes.length > 0 &&
      !isArrow &&
      /^(Filter|Index Cond|Hash Cond|Join Filter|Sort Key|Output|Buffers|Planning Time|Execution Time|Recheck Cond|One-Time Filter|SubPlan|Merge Cond):/i.test(
        clean,
      )
    ) {
      nodes[nodes.length - 1].details.push(clean);
      continue;
    }

    const costMatch = /\(cost=([0-9.]+\.\.[0-9.]+)/.exec(clean);
    const rowsMatch = /\brows=(\d+)/.exec(clean);
    const timeMatch = /actual time=([0-9.]+\.\.[0-9.]+)/.exec(clean);
    const isWarning = /\b(Seq Scan|FULL TABLE SCAN|TABLE ACCESS FULL|SCAN TABLE|ALL\b)/i.test(
      clean,
    );
    const label = clean.replace(/\s*\(cost=[^)]*\)/g, "").replace(/\s*\(actual [^)]*\)/g, "").trim();

    nodes.push({
      depth: Math.min(8, Math.floor(leadingSpaces / 2)),
      label: label || clean,
      cost: costMatch?.[1],
      rows: rowsMatch?.[1],
      actualTime: timeMatch?.[1],
      isWarning,
      details: [],
    });
  }

  return nodes;
}

/** Infers SQL column data types from sample import rows when creating a new table. */
export function inferColumnTypesFromSamples(
  columns: string[],
  sampleRows: string[][],
  engine: DatabaseEngine,
): string[] {
  return columns.map((_, colIdx) => {
    const nonEmpty = sampleRows
      .map((r) => (r[colIdx] ?? "").trim())
      .filter((v) => v.length > 0 && v.toUpperCase() !== "NULL");

    if (nonEmpty.length === 0) {
      return engine === "oracle" ? "VARCHAR2(255)" : engine === "sqlite" ? "TEXT" : "VARCHAR(255)";
    }

    const allBool = nonEmpty.every((v) => /^(true|false)$/i.test(v));
    if (allBool) {
      return engine === "mssql" ? "BIT" : engine === "oracle" ? "NUMBER(1)" : "BOOLEAN";
    }

    const allInt = nonEmpty.every((v) => /^-?\d+$/.test(v));
    if (allInt) {
      const fits32 = nonEmpty.every((v) => {
        const n = Number(v);
        return Number.isSafeInteger(n) && n >= -2147483648 && n <= 2147483647;
      });
      if (engine === "sqlite") return "INTEGER";
      if (engine === "oracle") return fits32 ? "NUMBER(10)" : "NUMBER(19)";
      return fits32 ? "INTEGER" : "BIGINT";
    }

    const allNum = nonEmpty.every((v) => /^-?\d+(\.\d+)?$/.test(v));
    if (allNum) {
      if (engine === "sqlite") return "REAL";
      if (engine === "oracle") return "NUMBER(18,4)";
      return "NUMERIC(18,4)";
    }

    const allDate = nonEmpty.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(v));
    if (allDate) return "DATE";

    const allTimestamp = nonEmpty.every((v) =>
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/.test(v),
    );
    if (allTimestamp) {
      return engine === "mssql" ? "DATETIME2" : engine === "mySql" ? "DATETIME" : "TIMESTAMP";
    }

    const maxLen = Math.max(...nonEmpty.map((v) => v.length));
    if (engine === "sqlite") return "TEXT";
    if (engine === "oracle") return maxLen > 255 ? "CLOB" : "VARCHAR2(255)";
    if (engine === "mssql") return maxLen > 255 ? "NVARCHAR(MAX)" : "NVARCHAR(255)";
    return maxLen > 255 ? "TEXT" : "VARCHAR(255)";
  });
}

/** Diagnostic SQL queries for Server Monitor (Sessions, Table Sizes, Users/Roles). */
export function getServerMonitorQueries(engine: DatabaseEngine): {
  sessions: string | null;
  sizes: string | null;
  users: string | null;
  killHint: (pid: string) => string | null;
} {
  switch (engine) {
    case "postgres":
      return {
        sessions:
          "SELECT pid, usename AS username, datname AS database, client_addr, state, wait_event_type, now() - query_start AS duration, LEFT(query, 200) AS query FROM pg_stat_activity ORDER BY query_start DESC NULLS LAST LIMIT 100",
        sizes:
          "SELECT n.nspname AS schema_name, c.relname AS table_name, pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size, pg_size_pretty(pg_relation_size(c.oid)) AS table_size, pg_size_pretty(pg_indexes_size(c.oid)) AS index_size, c.reltuples::bigint AS est_rows FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','m') AND n.nspname NOT IN ('pg_catalog','information_schema') ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 100",
        users:
          "SELECT rolname AS role_name, rolsuper AS superuser, rolcreaterole AS create_role, rolcreatedb AS create_db, rolcanlogin AS can_login, rolconnlimit AS conn_limit, rolvaliduntil AS valid_until FROM pg_roles ORDER BY rolname",
        killHint: (pid) => (/^\d+$/.test(pid) ? `SELECT pg_terminate_backend(${pid});` : null),
      };
    case "mySql":
      return {
        sessions: "SHOW FULL PROCESSLIST",
        sizes:
          "SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name, ENGINE AS engine, TABLE_ROWS AS est_rows, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS total_mb, ROUND(DATA_LENGTH / 1024 / 1024, 2) AS data_mb, ROUND(INDEX_LENGTH / 1024 / 1024, 2) AS index_mb, TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY (DATA_LENGTH + INDEX_LENGTH) DESC LIMIT 100",
        users:
          "SELECT User AS username, Host AS host, account_locked, password_expired FROM mysql.user ORDER BY User, Host",
        killHint: (pid) => (/^\d+$/.test(pid) ? `KILL ${pid};` : null),
      };
    case "mssql":
      return {
        sessions:
          "SELECT TOP 100 s.session_id AS pid, s.login_name AS username, DB_NAME(s.database_id) AS database_name, s.status, r.wait_type, r.total_elapsed_time AS elapsed_ms, SUBSTRING(t.text, 1, 200) AS query FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON s.session_id = r.session_id OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE s.is_user_process = 1 ORDER BY r.total_elapsed_time DESC",
        sizes:
          "SELECT TOP 100 s.name AS schema_name, t.name AS table_name, p.rows AS row_count, CAST(ROUND((SUM(a.total_pages) * 8) / 1024.0, 2) AS NUMERIC(18,2)) AS total_mb, CAST(ROUND((SUM(a.used_pages) * 8) / 1024.0, 2) AS NUMERIC(18,2)) AS used_mb FROM sys.tables t JOIN sys.schemas s ON t.schema_id = s.schema_id JOIN sys.indexes i ON t.object_id = i.object_id JOIN sys.partitions p ON i.object_id = p.object_id AND i.index_id = p.index_id JOIN sys.allocation_units a ON p.partition_id = a.container_id GROUP BY s.name, t.name, p.rows ORDER BY SUM(a.total_pages) DESC",
        users:
          "SELECT name, type_desc, is_disabled, create_date FROM sys.server_principals WHERE type IN ('S','U','G') ORDER BY name",
        killHint: (pid) => (/^\d+$/.test(pid) ? `KILL ${pid};` : null),
      };
    case "oracle":
      return {
        sessions:
          "SELECT SID, SERIAL#, USERNAME, STATUS, MACHINE, PROGRAM, SQL_ID FROM V$SESSION WHERE TYPE = 'USER' FETCH FIRST 100 ROWS ONLY",
        sizes:
          "SELECT OWNER AS schema_name, SEGMENT_NAME AS table_name, SEGMENT_TYPE, ROUND(BYTES / 1024 / 1024, 2) AS size_mb FROM ALL_SEGMENTS WHERE SEGMENT_TYPE IN ('TABLE','INDEX') ORDER BY BYTES DESC FETCH FIRST 100 ROWS ONLY",
        users:
          "SELECT USERNAME, ACCOUNT_STATUS, DEFAULT_TABLESPACE, CREATED FROM ALL_USERS ORDER BY USERNAME FETCH FIRST 200 ROWS ONLY",
        killHint: (pid) => {
          const parts = pid.split(",");
          return parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])
            ? `ALTER SYSTEM KILL SESSION '${parts[0]},${parts[1]}' IMMEDIATE;`
            : null;
        },
      };
    case "sqlite":
      return {
        sessions: null,
        sizes:
          "SELECT type, name, tbl_name, rootpage FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        users: null,
        killHint: () => null,
      };
    default:
      return { sessions: null, sizes: null, users: null, killHint: () => null };
  }
}
