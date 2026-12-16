import type { DatabaseEngine } from "./bindings";

export interface StatementRange {
  sql: string;
  /** Inclusive start character offset (UTF-16, matches CodeMirror `pos`). */
  from: number;
  /** Exclusive end character offset (UTF-16, matches CodeMirror `pos`). */
  to: number;
  startLine: number;
}

const ORACLE_PLSQL_START =
  /^(BEGIN|DECLARE)\b|^CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+|EDITIONING\s+)?(PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE|LIBRARY|JAVA)\b/i;

/** Oracle PL/SQL blocks keep their inner `;` (mirrors `plc-db-sql` splitter). */
function isOraclePlsqlStart(rest: string): boolean {
  return ORACLE_PLSQL_START.test(rest.slice(0, 160));
}

function isCommentOnly(text: string): boolean {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;
  return lines.every((l) => l.startsWith("--") || (l.startsWith("/*") && l.endsWith("*/")));
}

/**
 * Lightweight, dialect-aware SQL statement splitter mirroring `plc-db-sql`'s splitter.
 * Used for 0ms statement flash highlighting (U-04) and current-statement autocomplete scoping (U-10).
 */
export function splitSqlRanges(script: string, engine: DatabaseEngine): StatementRange[] {
  const len = script.length;
  const results: StatementRange[] = [];
  const isPostgres = engine === "postgres";
  const isMySql = engine === "mySql";
  const isMssql = engine === "mssql";
  const isOracle = engine === "oracle";
  let inPlsqlBlock = false;

  let i = 0;
  let stmtStart = 0;
  let line = 1;
  let stmtStartLine = 1;
  let hasNonWs = false;

  const pushSlice = (rawStart: number, rawEnd: number, sLine: number) => {
    const raw = script.slice(rawStart, rawEnd);
    const trimmed = raw.trim();
    if (!trimmed || isCommentOnly(trimmed)) return;
    const leadWs = raw.length - raw.trimStart().length;
    const trailWs = raw.length - raw.trimEnd().length;
    results.push({
      sql: trimmed,
      from: rawStart + leadWs,
      to: rawEnd - trailWs,
      startLine: sLine,
    });
  };

  while (i < len) {
    const ch = script[i];

    // Oracle SQL*Plus terminator: a line holding only `/`
    if (isOracle && (i === 0 || script[i - 1] === "\n")) {
      const nl = script.indexOf("\n", i);
      const lineEnd = nl === -1 ? len : nl;
      if (script.slice(i, lineEnd).trim() === "/") {
        if (hasNonWs) pushSlice(stmtStart, i, stmtStartLine);
        i = Math.min(lineEnd + 1, len);
        line += 1;
        stmtStart = i;
        stmtStartLine = line;
        hasNonWs = false;
        inPlsqlBlock = false;
        continue;
      }
    }

    if (ch === ";" && !inPlsqlBlock) {
      pushSlice(stmtStart, i, stmtStartLine);
      i += 1;
      stmtStart = i;
      stmtStartLine = line;
      hasNonWs = false;
      continue;
    }

    if (!hasNonWs && !/\s/.test(ch)) {
      stmtStart = i;
      stmtStartLine = line;
      hasNonWs = true;
      if (isOracle) inPlsqlBlock = isOraclePlsqlStart(script.slice(i));
    }

    // Line comment `--`
    if (ch === "-" && script[i + 1] === "-") {
      i += 2;
      while (i < len && script[i] !== "\n") i += 1;
      continue;
    }

    // MySQL `#` comment
    if (isMySql && ch === "#") {
      i += 1;
      while (i < len && script[i] !== "\n") i += 1;
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && script[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (isPostgres && script[i] === "/" && script[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (script[i] === "*" && script[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (script[i] === "\n") line += 1;
          i += 1;
        }
      }
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (isMySql && script[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (script[i] === "'") {
          if (script[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (script[i] === "\n") line += 1;
        i += 1;
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (script[i] === '"') {
          if (script[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (script[i] === "\n") line += 1;
        i += 1;
      }
      continue;
    }

    // Backtick identifier
    if (ch === "`") {
      i += 1;
      while (i < len && script[i] !== "`") {
        if (script[i] === "\n") line += 1;
        i += 1;
      }
      if (i < len) i += 1;
      continue;
    }

    // MSSQL bracketed identifier
    if (isMssql && ch === "[") {
      i += 1;
      while (i < len && script[i] !== "]") {
        if (script[i] === "\n") line += 1;
        i += 1;
      }
      if (i < len) i += 1;
      continue;
    }

    // Postgres dollar-quoted string
    if (isPostgres && ch === "$") {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(script.slice(i));
      if (m) {
        const tag = m[0];
        i += tag.length;
        const closeIdx = script.indexOf(tag, i);
        if (closeIdx >= 0) {
          for (let k = i; k < closeIdx; k += 1) {
            if (script[k] === "\n") line += 1;
          }
          i = closeIdx + tag.length;
        } else {
          i = len;
        }
        continue;
      }
    }

    if (ch === "\n") line += 1;
    i += 1;
  }

  if (stmtStart < len) {
    pushSlice(stmtStart, len, stmtStartLine);
  }

  return results;
}

/**
 * Finds the SQL statement enclosing `cursorOffset` without silently falling back
 * to another unrelated statement or the whole script (U-04).
 */
export function findStatementAtCursor(
  script: string,
  cursorOffset: number,
  engine: DatabaseEngine,
): StatementRange | null {
  const ranges = splitSqlRanges(script, engine);
  if (ranges.length === 0) return null;

  // Exact match inside statement or right after its trailing semicolon
  const direct = ranges.find((r) => cursorOffset >= r.from && cursorOffset <= r.to + 1);
  if (direct) return direct;

  // Allow trailing horizontal whitespace right after a statement on the same line
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const r = ranges[i];
    if (r.to <= cursorOffset) {
      const gap = script.slice(r.to, cursorOffset);
      if (/^[ \t;]*$/.test(gap)) return r;
      break;
    }
  }

  return null;
}

/**
 * Computes UTF-8 byte offset from a JS UTF-16 string offset so Rust `cursor_offset`
 * matches accurately even with multi-byte Unicode/emoji in the SQL editor.
 */
export function utf16ToUtf8Offset(text: string, utf16Offset: number): number {
  const slice = text.slice(0, Math.max(0, Math.min(utf16Offset, text.length)));
  return new TextEncoder().encode(slice).length;
}
