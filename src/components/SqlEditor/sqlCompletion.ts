import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { CachedTableMeta, DatabaseEngine, SchemaCache } from "../../lib/bindings";
import { quoteIdent } from "../../lib/format";
import { findStatementAtCursor } from "../../lib/sqlSplit";
import type { SqlSnippet } from "../../stores/useUiStore";
import { buildSnippetCompletions } from "./sqlSnippets";

export interface PrecomputedCompletions {
  version: number;
  tableCount: number;
  tableByUpper: Map<string, CachedTableMeta>;
  tableNamesUpper: Set<string>;
  /** Table completions for unqualified context (inserts `schema.table` when schema is present). */
  tableOptions: Completion[];
  /** Upper-cased `tableOptions[i].label`, precomputed once per schema load. */
  tableLabelsUpper: string[];
  /** Schema-name completions so typing a schema name suggests it before `.`. */
  schemaOptions: Completion[];
  /** Unqualified table options grouped by upper-cased schema name for `schema.` completion. */
  tableOptionsBySchemaUpper: Map<string, Completion[]>;
  /** Column options indexed by `SCHEMA.TABLE` (when schema present) and by `TABLE`. */
  columnOptionsByTableUpper: Map<string, Completion[]>;
  allTopOptions: Completion[];
}

const SQL_KEYWORDS: Completion[] = [
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "INNER JOIN",
  "FULL OUTER JOIN",
  "CROSS JOIN",
  "ON",
  "USING",
  "GROUP BY",
  "ORDER BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "FETCH FIRST",
  "INSERT INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE FROM",
  "CREATE TABLE",
  "ALTER TABLE",
  "DISTINCT",
  "UNION ALL",
  "INTERSECT",
  "EXCEPT",
  "WITH",
  "RECURSIVE",
  "EXISTS",
  "IN",
  "BETWEEN",
  "IS NULL",
  "IS NOT NULL",
  "CASE WHEN",
  "OVER (PARTITION BY ",
  "RETURNING",
].map((kw) => ({ label: kw, type: "keyword", boost: -1 }));

function dialectFunctions(engine: DatabaseEngine): Completion[] {
  const common = [
    "COUNT(*)",
    "SUM()",
    "AVG()",
    "MIN()",
    "MAX()",
    "COALESCE()",
    "NULLIF()",
    "CAST()",
    "LOWER()",
    "UPPER()",
    "TRIM()",
    "SUBSTRING()",
    "ROW_NUMBER() OVER ()",
    "RANK() OVER ()",
    "DENSE_RANK() OVER ()",
    "LAG() OVER ()",
    "LEAD() OVER ()",
  ];
  const extra: Record<string, string[]> = {
    postgres: [
      "DATE_TRUNC()",
      "NOW()",
      "CURRENT_TIMESTAMP",
      "STRING_AGG()",
      "ARRAY_AGG()",
      "JSONB_AGG()",
      "JSONB_BUILD_OBJECT()",
      "JSONB_EXTRACT_PATH_TEXT()",
      "GENERATE_SERIES()",
      "TO_CHAR()",
      "EXTRACT()",
    ],
    mySql: [
      "GROUP_CONCAT()",
      "IFNULL()",
      "JSON_EXTRACT()",
      "JSON_OBJECT()",
      "JSON_ARRAYAGG()",
      "DATE_FORMAT()",
      "NOW()",
      "CONCAT_WS()",
      "TIMESTAMPDIFF()",
    ],
    mssql: [
      "ISNULL()",
      "STRING_AGG()",
      "DATEADD()",
      "DATEDIFF()",
      "GETDATE()",
      "SYSDATETIME()",
      "FORMAT()",
      "JSON_VALUE()",
      "TOP",
    ],
    oracle: [
      "NVL()",
      "NVL2()",
      "DECODE()",
      "LISTAGG()",
      "SYSDATE",
      "SYSTIMESTAMP",
      "TO_DATE()",
      "TO_CHAR()",
      "TRUNC()",
      "REGEXP_LIKE()",
    ],
    sqlite: [
      "IFNULL()",
      "GROUP_CONCAT()",
      "JSON_EXTRACT()",
      "STRFTIME()",
      "DATETIME('now')",
      "TYPEOF()",
      "INSTR()",
    ],
  };
  return [...common, ...(extra[engine] ?? [])].map((fn) => ({
    label: fn,
    type: "function",
    detail: "function",
    boost: -0.5,
  }));
}

/** Extracts CTE names and declared/selected column lists from `WITH cte(c1, c2) AS (...)` (P3-02). */
function extractCtesFromStatement(stmtSql: string): Map<string, string[]> {
  const ctes = new Map<string, string[]>();
  const cteRe = /\b(?:WITH(?:\s+RECURSIVE)?|,)\s*([\w$]+)\s*(?:\(([^)]+)\))?\s+AS\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = cteRe.exec(stmtSql)) !== null) {
    const cteName = m[1].toUpperCase();
    const explicitCols = m[2]
      ? m[2]
          .split(",")
          .map((c) => stripIdentQuotes(c.trim()))
          .filter(Boolean)
      : [];
    if (explicitCols.length > 0) {
      ctes.set(cteName, explicitCols);
      continue;
    }
    // Best-effort inspect leading SELECT list inside CTE body
    const bodyStart = m.index + m[0].length;
    const bodySlice = stmtSql.slice(bodyStart, bodyStart + 600);
    const selMatch = /^\s*SELECT\s+(?:DISTINCT\s+)?([\s\S]*?)\bFROM\b/i.exec(bodySlice);
    const inferred: string[] = [];
    if (selMatch) {
      for (const expr of selMatch[1].split(",")) {
        const trimmed = expr.trim();
        if (!trimmed || trimmed === "*" || trimmed.endsWith(".*")) continue;
        const asMatch = /\bAS\s+([\w$"`\[\]]+)\s*$/i.exec(trimmed);
        if (asMatch) {
          inferred.push(stripIdentQuotes(asMatch[1]));
        } else {
          const tail = /([\w$"`\[\]]+)\s*$/.exec(trimmed);
          if (tail) inferred.push(stripIdentQuotes(tail[1]));
        }
      }
    }
    ctes.set(cteName, inferred);
  }
  return ctes;
}

const NON_ALIAS_KEYWORDS = new Set([
  "WHERE",
  "SET",
  "ON",
  "USING",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "NATURAL",
  "JOIN",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "VALUES",
  "RETURNING",
]);

/**
 * Formats an identifier for SQL insertion: leaves standard unquoted names plain
 * for the target dialect and quotes names that contain special characters or
 * case that the engine would fold differently.
 */
export function formatSqlIdentifier(name: string, engine: DatabaseEngine): string {
  if (engine === "oracle") {
    return /^[A-Z][A-Z0-9_$#]*$/.test(name) ? name : quoteIdent(name, engine);
  }
  if (engine === "postgres") {
    return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : quoteIdent(name, engine);
  }
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) ? name : quoteIdent(name, engine);
}

export function formatQualifiedTable(
  schema: string | null | undefined,
  table: string,
  engine: DatabaseEngine,
): string {
  const tbl = formatSqlIdentifier(table, engine);
  if (!schema) return tbl;
  return `${formatSqlIdentifier(schema, engine)}.${tbl}`;
}

function stripIdentQuotes(raw: string): string {
  if (raw.length >= 2) {
    if (raw.startsWith('"') && raw.endsWith('"')) {
      return raw.slice(1, -1).replaceAll('""', '"');
    }
    if (raw.startsWith("`") && raw.endsWith("`")) {
      return raw.slice(1, -1).replaceAll("``", "`");
    }
    if (raw.startsWith("[") && raw.endsWith("]")) {
      return raw.slice(1, -1).replaceAll("]]", "]");
    }
  }
  return raw;
}

/**
 * U-10: Precomputes completion tables ONCE per `SchemaCache.version` so typing on a 10k-table
 * schema responds in < 30ms without scanning or allocating arrays on every keystroke.
 */
export function compileCompletionIndex(
  cache: SchemaCache | null,
  engine: DatabaseEngine = "postgres",
): PrecomputedCompletions | null {
  if (!cache) return null;
  const tableByUpper = new Map<string, CachedTableMeta>();
  const tableNamesUpper = new Set<string>();
  const tableOptions: Completion[] = [];
  const tableLabelsUpper: string[] = [];
  const tableOptionsBySchemaUpper = new Map<string, Completion[]>();
  const columnOptionsByTableUpper = new Map<string, Completion[]>();
  const seenSchemas = new Map<string, string>();

  for (const schemaName of cache.schemas) {
    if (schemaName) {
      seenSchemas.set(schemaName.toUpperCase(), schemaName);
    }
  }

  for (const t of cache.tables) {
    const upper = t.name.toUpperCase();
    const schemaUpper = t.schema ? t.schema.toUpperCase() : null;
    const qualifiedKey = schemaUpper ? `${schemaUpper}.${upper}` : null;

    tableNamesUpper.add(upper);
    if (!tableByUpper.has(upper)) {
      tableByUpper.set(upper, t);
    }
    if (qualifiedKey) {
      tableByUpper.set(qualifiedKey, t);
    }

    // Unqualified completion context: show table name with schema detail, insert `schema.table`
    const qualifiedOption: Completion = {
      label: t.name,
      type: "class",
      detail: t.schema ?? t.kind,
      apply: formatQualifiedTable(t.schema, t.name, engine),
      boost: 2,
    };
    tableOptions.push(qualifiedOption);
    tableLabelsUpper.push(upper);

    // Schema-qualified context (`SCHEMA.`): insert only the table name so we don't duplicate `SCHEMA.`
    if (t.schema && schemaUpper) {
      seenSchemas.set(schemaUpper, t.schema);
      const unqualifiedOption: Completion = {
        label: t.name,
        type: "class",
        detail: t.schema,
        apply: formatSqlIdentifier(t.name, engine),
        boost: 2,
      };
      const group = tableOptionsBySchemaUpper.get(schemaUpper);
      if (group) group.push(unqualifiedOption);
      else tableOptionsBySchemaUpper.set(schemaUpper, [unqualifiedOption]);
    }

    const colOptions: Completion[] = t.columns.map((c) => ({
      label: c.name,
      type: "property",
      detail: c.isPrimaryKey ? `PK · ${c.dataType}` : c.dataType,
      apply: formatSqlIdentifier(c.name, engine),
      boost: c.isPrimaryKey ? 3 : 1,
    }));
    if (qualifiedKey) {
      columnOptionsByTableUpper.set(qualifiedKey, colOptions);
    }
    if (!columnOptionsByTableUpper.has(upper)) {
      columnOptionsByTableUpper.set(upper, colOptions);
    }
  }

  const schemaOptions: Completion[] = [];
  for (const schemaName of seenSchemas.values()) {
    schemaOptions.push({
      label: schemaName,
      type: "namespace",
      detail: "schema",
      apply: formatSqlIdentifier(schemaName, engine),
      boost: 1,
    });
  }

  // Cap global unqualified column suggestions for giant schemas (table-qualified & referenced tables always show all)
  const fallbackColumns: Completion[] = [];
  if (cache.tables.length <= 200) {
    for (const t of cache.tables) {
      const tableLabel = t.schema ? `${t.schema}.${t.name}` : t.name;
      for (const c of t.columns) {
        fallbackColumns.push({
          label: c.name,
          type: "property",
          detail: `${tableLabel}.${c.name} (${c.dataType})`,
          apply: formatSqlIdentifier(c.name, engine),
        });
      }
    }
  }

  return {
    version: cache.version ?? 0,
    tableCount: cache.tables.length,
    tableByUpper,
    tableNamesUpper,
    tableOptions,
    tableLabelsUpper,
    schemaOptions,
    tableOptionsBySchemaUpper,
    columnOptionsByTableUpper,
    allTopOptions: [...tableOptions, ...schemaOptions, ...fallbackColumns, ...SQL_KEYWORDS],
  };
}

const IDENT_PART = String.raw`(?:"[^"]+"|` + "`[^`]+`" + String.raw`|\[[^\]]+\]|[\w$]+)`;
const TABLE_REF_RE = new RegExp(
  String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:(${IDENT_PART})\.)?(${IDENT_PART})(?:\s+(?:AS\s+)?([\w$]+))?`,
  "gi",
);
const COMMA_JOIN_RE = new RegExp(
  String.raw`\bFROM\s+[^;()]+?,\s*(?:(${IDENT_PART})\.)?(${IDENT_PART})(?:\s+(?:AS\s+)?([\w$]+))?`,
  "gi",
);

/**
 * Extracts table names & aliases ONLY from the current SQL statement (not the whole document, U-10).
 * Supports `FROM`, `JOIN`, comma-joins (`FROM a, b`), and `UPDATE`/`INTO`.
 * Preserves `SCHEMA.TABLE` targets when a schema prefix is present so duplicate table names
 * across schemas resolve to the right schema's columns.
 */
export function extractAliasesFromStatement(stmtSql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const re of [TABLE_REF_RE, COMMA_JOIN_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stmtSql)) !== null) {
      const schemaName = m[1] ? stripIdentQuotes(m[1]).toUpperCase() : null;
      const tableName = stripIdentQuotes(m[2]).toUpperCase();
      if (NON_ALIAS_KEYWORDS.has(tableName)) continue;
      const target = schemaName ? `${schemaName}.${tableName}` : tableName;
      const alias = m[3]?.toUpperCase();

      aliases.set(target, target);
      aliases.set(tableName, target);
      if (alias && !NON_ALIAS_KEYWORDS.has(alias)) {
        aliases.set(alias, target);
      }
    }
  }
  return aliases;
}

/** Autocomplete analyses at most this many characters on each side of the cursor. */
const COMPLETION_WINDOW = 8 * 1024;
/** Re-filter the same option list while the user keeps typing identifier characters. */
const COMPLETION_VALID_FOR = /^[\w$]*$/;
const MAX_PREFILTERED_TABLES = 120;

/**
 * Returns the SQL of the statement around `pos`, scanning only a bounded window of the
 * document (snapped to `;` boundaries) instead of splitting the entire script per keystroke.
 */
function statementAroundCursor(
  state: CompletionContext["state"],
  pos: number,
  engine: DatabaseEngine,
): string {
  const docLen = state.doc.length;
  let from = Math.max(0, pos - COMPLETION_WINDOW);
  let to = Math.min(docLen, pos + COMPLETION_WINDOW);
  let text = state.sliceDoc(from, to);
  if (from > 0) {
    // Start right after the first statement terminator so we don't begin mid-statement
    const cut = text.indexOf(";");
    if (cut >= 0 && from + cut < pos) {
      text = text.slice(cut + 1);
      from += cut + 1;
    }
  }
  if (to < docLen) {
    const cut = text.lastIndexOf(";");
    if (cut >= 0 && from + cut >= pos) {
      text = text.slice(0, cut + 1);
      to = from + cut + 1;
    }
  }
  const stmt = findStatementAtCursor(text, pos - from, engine);
  if (stmt) return stmt.sql;
  const rel = pos - from;
  return text.slice(Math.max(0, rel - 500), rel + 500);
}

function resolveColumnsForTarget(
  index: PrecomputedCompletions,
  targetUpper: string,
): Completion[] | undefined {
  const direct = index.columnOptionsByTableUpper.get(targetUpper);
  if (direct) return direct;
  const dot = targetUpper.lastIndexOf(".");
  if (dot >= 0) {
    return index.columnOptionsByTableUpper.get(targetUpper.slice(dot + 1));
  }
  return undefined;
}

export function buildSchemaCompletionSource(
  index: PrecomputedCompletions | null,
  engine: DatabaseEngine,
  customSnippets: SqlSnippet[] = [],
) {
  const snippetOptions: Completion[] = buildSnippetCompletions(engine, customSnippets);
  const fnOptions: Completion[] = dialectFunctions(engine);
  return (context: CompletionContext): CompletionResult | null => {
    const word = context.matchBefore(/[\w.$"`\[\]]*/);
    if (!word || (word.from === word.to && !context.explicit)) return null;
    if (!index) {
      return {
        from: word.from,
        options: [...snippetOptions, ...fnOptions, ...SQL_KEYWORDS],
        validFor: COMPLETION_VALID_FOR,
      };
    }

    // Scope analysis strictly to the current statement at cursor (U-10 / P3-02)
    const stmtSql = statementAroundCursor(context.state, context.pos, engine);
    const aliases = extractAliasesFromStatement(stmtSql);
    const ctes = extractCtesFromStatement(stmtSql);

    // Suggest JOIN ON predicates when cursor immediately follows `JOIN ... ON ` (P3-02)
    const beforeCursor = context.state.sliceDoc(Math.max(0, context.pos - 240), context.pos);
    const joinOnMatch = /\bJOIN\s+(?:[\w$"`\[\]]+\.)?([\w$"`\[\]]+)(?:\s+(?:AS\s+)?([\w$]+))?\s+ON\s+[\w$.]*$/i.exec(
      beforeCursor,
    );
    const joinSuggestions: Completion[] = [];
    if (joinOnMatch) {
      const rightTable = stripIdentQuotes(joinOnMatch[1]).toUpperCase();
      const rightAlias =
        joinOnMatch[2] && !NON_ALIAS_KEYWORDS.has(joinOnMatch[2].toUpperCase())
          ? joinOnMatch[2]
          : stripIdentQuotes(joinOnMatch[1]);
      const rightMeta = index.tableByUpper.get(rightTable);
      if (rightMeta) {
        const rightCols = new Set(rightMeta.columns.map((c) => c.name.toLowerCase()));
        const rightPk = rightMeta.columns.find((c) => c.isPrimaryKey)?.name ?? "id";
        for (const [aliasKey, targetUpper] of aliases.entries()) {
          if (targetUpper.endsWith(rightTable)) continue;
          const leftMeta = index.tableByUpper.get(targetUpper);
          if (!leftMeta) continue;
          const leftPrefix = aliasKey.includes(".") ? leftMeta.name : aliasKey.toLowerCase();
          const fkHint = `${rightMeta.name.toLowerCase().replace(/s$/, "")}_id`;
          for (const lc of leftMeta.columns) {
            const lcLow = lc.name.toLowerCase();
            if (lcLow === fkHint || (lcLow.endsWith("_id") && rightCols.has("id") && lcLow.startsWith(rightMeta.name.toLowerCase().slice(0, 3)))) {
              joinSuggestions.push({
                label: `${leftPrefix}.${lc.name} = ${rightAlias}.${rightPk}`,
                type: "property",
                detail: "JOIN condition",
                boost: 20,
              });
            } else if (lcLow === `${leftMeta.name.toLowerCase().replace(/s$/, "")}_id` && rightCols.has(lcLow)) {
              joinSuggestions.push({
                label: `${leftPrefix}.${lc.name} = ${rightAlias}.${lc.name}`,
                type: "property",
                detail: "JOIN condition",
                boost: 15,
              });
            }
          }
        }
      }
    }

    const text = word.text;
    const dotIdx = text.lastIndexOf(".");

    if (dotIdx >= 0) {
      const rawQualifier = text.slice(0, dotIdx);
      const qualifierUpper = rawQualifier
        .split(".")
        .map((part) => stripIdentQuotes(part).toUpperCase())
        .join(".");

      // 0. CTE columns (`cte_name.`)
      const cteTarget = aliases.get(qualifierUpper) ?? qualifierUpper;
      const cteCols = ctes.get(cteTarget);
      if (cteCols && cteCols.length > 0) {
        return {
          from: word.from + dotIdx + 1,
          options: cteCols.map((c) => ({
            label: c,
            type: "property",
            detail: `CTE · ${cteTarget.toLowerCase()}`,
            boost: 10,
          })),
          validFor: COMPLETION_VALID_FOR,
        };
      }

      // 1. Referenced table or alias in current statement (e.g. `e.` or `HR.EMPLOYEES.`)
      const aliasedTarget = aliases.get(qualifierUpper);
      if (aliasedTarget) {
        const cols = resolveColumnsForTarget(index, aliasedTarget);
        if (cols) {
          return {
            from: word.from + dotIdx + 1,
            options: cols,
            validFor: COMPLETION_VALID_FOR,
          };
        }
      }

      // 2. Schema-qualified table names: `HR.` -> unqualified tables in `HR`
      const schemaTables = index.tableOptionsBySchemaUpper.get(qualifierUpper);
      if (schemaTables && schemaTables.length > 0) {
        return {
          from: word.from + dotIdx + 1,
          options: schemaTables,
          validFor: COMPLETION_VALID_FOR,
        };
      }

      // 3. Direct table reference even before FROM is written (e.g. `HR.EMPLOYEES.` or `EMPLOYEES.`)
      const directCols = resolveColumnsForTarget(index, qualifierUpper);
      if (directCols) {
        return {
          from: word.from + dotIdx + 1,
          options: directCols,
          validFor: COMPLETION_VALID_FOR,
        };
      }
    }

    // Prioritize columns from tables & CTEs referenced in the current statement (boosted highest in SELECT/WHERE/ON/ORDER BY)
    const inColumnClause = /\b(?:SELECT|WHERE|AND|OR|ON|SET|GROUP\s+BY|ORDER\s+BY|HAVING)\b[^;]*$/i.test(
      beforeCursor,
    );
    const colBoost = inColumnClause ? 10 : 4;
    const referencedCols: Completion[] = [];
    const seenTables = new Set<string>();
    for (const [cteName, cteCols] of ctes.entries()) {
      referencedCols.push({
        label: cteName.toLowerCase(),
        type: "class",
        detail: "CTE",
        boost: 5,
      });
      for (const c of cteCols) {
        referencedCols.push({
          label: c,
          type: "property",
          detail: `CTE · ${cteName.toLowerCase()}`,
          boost: colBoost,
        });
      }
    }
    for (const tblUpper of aliases.values()) {
      if (seenTables.has(tblUpper)) continue;
      seenTables.add(tblUpper);
      const cols = resolveColumnsForTarget(index, tblUpper);
      if (cols) {
        for (const c of cols) {
          referencedCols.push({ ...c, boost: colBoost });
        }
      }
    }

    const prefixUpper = stripIdentQuotes(text).toUpperCase();
    // Pre-filter massive table lists (> 500 tables) to keep autocomplete < 30ms
    if (index.tableCount > 500 && prefixUpper.length > 0) {
      const matched: Completion[] = [];
      let truncated = false;
      const labels = index.tableLabelsUpper;
      for (let i = 0; i < labels.length; i += 1) {
        if (!labels[i].includes(prefixUpper)) continue;
        if (matched.length >= MAX_PREFILTERED_TABLES) {
          truncated = true;
          break;
        }
        matched.push(index.tableOptions[i]);
      }
      return {
        from: word.from,
        options: [
          ...joinSuggestions,
          ...snippetOptions,
          ...referencedCols,
          ...matched,
          ...index.schemaOptions,
          ...fnOptions,
          ...SQL_KEYWORDS,
        ],
        // A truncated list must be recomputed as the prefix grows; a complete one can be re-filtered.
        validFor: truncated ? undefined : COMPLETION_VALID_FOR,
      };
    }

    return {
      from: word.from,
      options: [
        ...joinSuggestions,
        ...snippetOptions,
        ...referencedCols,
        ...fnOptions,
        ...index.allTopOptions,
      ],
      validFor: COMPLETION_VALID_FOR,
    };
  };
}
