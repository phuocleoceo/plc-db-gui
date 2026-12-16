use crate::dialect::SqlDialect;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SqlStatementSpan {
    pub sql: String,
    pub start_offset: u32,
    pub end_offset: u32,
    pub start_line: u32,
    pub start_col: u32,
}

/// Splits a multi-statement SQL script into individual statement spans.
///
/// Correctly handles:
/// - Single-quoted strings (`'...'` with `''` or `\'` escapes)
/// - Double-quoted identifiers (`"..."`), backtick identifiers (`` `...` ``), bracket identifiers (`[...]`)
/// - Line comments (`-- ...`) and MySQL `# ...` comments
/// - Block comments (`/* ... */`, including nested block comments for PostgreSQL)
/// - PostgreSQL dollar-quoted strings (`$$ ... $$` and `$tag$ ... $tag$`)
/// - MySQL `DELIMITER` directives (`DELIMITER //`)
/// - Oracle PL/SQL blocks (`BEGIN`, `DECLARE`, `CREATE [OR REPLACE] PROCEDURE|FUNCTION|
///   PACKAGE|TRIGGER|TYPE …`) whose inner `;` do not end the statement; like SQL*Plus,
///   a line holding only `/` ends a block (or any Oracle statement)
pub fn split_sql_statements(script: &str, dialect: SqlDialect) -> Vec<SqlStatementSpan> {
    let bytes = script.as_bytes();
    let len = bytes.len();
    let mut results = Vec::new();
    let mut delimiter = ";".to_string();

    let mut i = 0usize;
    let mut stmt_start = 0usize;
    let mut line = 1u32;
    let mut col = 1u32;
    let mut stmt_start_line = 1u32;
    let mut stmt_start_col = 1u32;
    let mut has_non_ws = false;
    // Oracle: inside a PL/SQL block, `;` is part of the code (block ends at a `/` line)
    let mut in_plsql_block = false;

    while i < len {
        // Oracle SQL*Plus terminator: a line containing only `/`
        if dialect == SqlDialect::Oracle && (i == 0 || bytes[i - 1] == b'\n') {
            let line_end = bytes[i..]
                .iter()
                .position(|&c| c == b'\n')
                .map_or(len, |p| i + p);
            if script[i..line_end].trim() == "/" {
                let trimmed = script[stmt_start..i].trim();
                if has_non_ws && !trimmed.is_empty() {
                    results.push(SqlStatementSpan {
                        sql: trimmed.to_string(),
                        start_offset: stmt_start as u32,
                        end_offset: i as u32,
                        start_line: stmt_start_line,
                        start_col: stmt_start_col,
                    });
                }
                i = (line_end + 1).min(len);
                line += 1;
                col = 1;
                stmt_start = i;
                stmt_start_line = line;
                stmt_start_col = col;
                has_non_ws = false;
                in_plsql_block = false;
                continue;
            }
        }

        // Handle MySQL DELIMITER directive at line start
        if dialect == SqlDialect::MySql && !has_non_ws {
            if let Some(rest) = script[i..]
                .strip_prefix("DELIMITER ")
                .or_else(|| script[i..].strip_prefix("delimiter "))
            {
                let line_end = rest.find('\n').unwrap_or(rest.len());
                let new_delim = rest[..line_end].trim();
                if !new_delim.is_empty() {
                    delimiter = new_delim.to_string();
                }
                i += "DELIMITER ".len() + line_end;
                if i < len && bytes[i] == b'\n' {
                    i += 1;
                    line += 1;
                    col = 1;
                }
                stmt_start = i;
                stmt_start_line = line;
                stmt_start_col = col;
                continue;
            }
        }

        // Check if current position matches the active delimiter
        // Byte-level compare: `i` advances byte by byte, so slicing `script[i..]`
        // could land inside a multi-byte UTF-8 character and panic.
        if !in_plsql_block && bytes[i..].starts_with(delimiter.as_bytes()) {
            let raw = &script[stmt_start..i];
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                results.push(SqlStatementSpan {
                    sql: trimmed.to_string(),
                    start_offset: stmt_start as u32,
                    end_offset: i as u32,
                    start_line: stmt_start_line,
                    start_col: stmt_start_col,
                });
            }
            for ch in delimiter.chars() {
                if ch == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
            }
            i += delimiter.len();
            stmt_start = i;
            stmt_start_line = line;
            stmt_start_col = col;
            has_non_ws = false;
            continue;
        }

        let b = bytes[i];

        // Track start of actual non-whitespace content
        if !has_non_ws && !b.is_ascii_whitespace() {
            stmt_start = i;
            stmt_start_line = line;
            stmt_start_col = col;
            has_non_ws = true;
            if dialect == SqlDialect::Oracle {
                in_plsql_block = is_oracle_plsql_start(&bytes[i..]);
            }
        }

        // Line comment: `--`
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            col += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
                col += 1;
            }
            continue;
        }

        // MySQL `#` line comment
        if dialect == SqlDialect::MySql && b == b'#' {
            i += 1;
            col += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
                col += 1;
            }
            continue;
        }

        // Block comment: `/* ... */` (supports nesting in Postgres)
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            i += 2;
            col += 2;
            while i < len && depth > 0 {
                if dialect == SqlDialect::Postgres
                    && bytes[i] == b'/'
                    && i + 1 < len
                    && bytes[i + 1] == b'*'
                {
                    depth += 1;
                    i += 2;
                    col += 2;
                } else if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                    col += 2;
                } else {
                    if bytes[i] == b'\n' {
                        line += 1;
                        col = 1;
                    } else {
                        col += 1;
                    }
                    i += 1;
                }
            }
            continue;
        }

        // Single-quoted string
        if b == b'\'' {
            i += 1;
            col += 1;
            while i < len {
                if dialect == SqlDialect::MySql && bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    col += 2;
                    continue;
                }
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                        col += 2;
                        continue;
                    }
                    i += 1;
                    col += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            continue;
        }

        // Double-quoted identifier / string
        if b == b'"' {
            i += 1;
            col += 1;
            while i < len {
                if bytes[i] == b'"' {
                    if i + 1 < len && bytes[i + 1] == b'"' {
                        i += 2;
                        col += 2;
                        continue;
                    }
                    i += 1;
                    col += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            continue;
        }

        // Backtick identifier (MySQL / SQLite / ClickHouse)
        if b == b'`' {
            i += 1;
            col += 1;
            while i < len {
                if bytes[i] == b'`' {
                    i += 1;
                    col += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            continue;
        }

        // MSSQL bracketed identifier `[...]`
        if dialect == SqlDialect::Mssql && b == b'[' {
            i += 1;
            col += 1;
            while i < len {
                if bytes[i] == b']' {
                    i += 1;
                    col += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            continue;
        }

        // PostgreSQL dollar-quoted string `$tag$ ... $tag$`
        if dialect == SqlDialect::Postgres && b == b'$' {
            if let Some(tag) = parse_dollar_tag(&script[i..]) {
                let tag_len = tag.len();
                i += tag_len;
                col += tag_len as u32;
                while i < len {
                    if script[i..].starts_with(tag) {
                        i += tag_len;
                        col += tag_len as u32;
                        break;
                    }
                    if bytes[i] == b'\n' {
                        line += 1;
                        col = 1;
                    } else {
                        col += 1;
                    }
                    i += 1;
                }
                continue;
            }
        }

        // Normal byte advance
        if b == b'\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
        i += 1;
    }

    // Trailing statement without final delimiter
    if stmt_start < len {
        let trimmed = script[stmt_start..len].trim();
        if !trimmed.is_empty() && !is_comment_only(trimmed) {
            results.push(SqlStatementSpan {
                sql: trimmed.to_string(),
                start_offset: stmt_start as u32,
                end_offset: len as u32,
                start_line: stmt_start_line,
                start_col: stmt_start_col,
            });
        }
    }

    results
}

/// Whether an Oracle statement is a PL/SQL block / stored-code definition, whose
/// trailing `;` (after `END`) belongs to the code and must be sent to the server.
pub fn is_oracle_plsql_block(sql: &str) -> bool {
    is_oracle_plsql_start(sql.trim_start().as_bytes())
}

/// Whether an Oracle statement starting here is a PL/SQL block (its `;` are code).
fn is_oracle_plsql_start(input: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&input[..input.len().min(160)]).to_ascii_uppercase();
    let mut words = head
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty());
    match words.next() {
        Some("BEGIN" | "DECLARE") => true,
        Some("CREATE") => {
            let mut next = words.next();
            if next == Some("OR") {
                words.next(); // REPLACE
                next = words.next();
            }
            if matches!(next, Some("EDITIONABLE" | "NONEDITIONABLE" | "EDITIONING")) {
                next = words.next();
            }
            matches!(
                next,
                Some(
                    "PROCEDURE" | "FUNCTION" | "PACKAGE" | "TRIGGER" | "TYPE" | "LIBRARY" | "JAVA"
                )
            )
        }
        _ => false,
    }
}

fn parse_dollar_tag(input: &str) -> Option<&str> {
    let bytes = input.as_bytes();
    if bytes.first().copied() != Some(b'$') {
        return None;
    }
    for (idx, &b) in bytes.iter().enumerate().skip(1) {
        if b == b'$' {
            return Some(&input[..=idx]);
        }
        if !(b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
    }
    None
}

fn is_comment_only(s: &str) -> bool {
    let mut lines = s.lines().map(str::trim).filter(|l| !l.is_empty());
    lines.all(|l| l.starts_with("--") || (l.starts_with("/*") && l.ends_with("*/")))
}

/// Finds the SQL statement enclosing the given byte offset (for "Run at Cursor").
///
/// Never silently falls back to another unrelated statement when the cursor sits
/// in empty space outside any statement (U-04).
pub fn statement_at_cursor(
    script: &str,
    cursor_offset: u32,
    dialect: SqlDialect,
) -> Option<SqlStatementSpan> {
    let spans = split_sql_statements(script, dialect);
    if spans.is_empty() {
        return None;
    }

    // Direct match where cursor is inside or immediately after the statement / semicolon
    if let Some(span) = spans
        .iter()
        .find(|s| cursor_offset >= s.start_offset && cursor_offset <= s.end_offset + 1)
    {
        return Some(span.clone());
    }

    // Allow cursor on trailing whitespace of the same line immediately after a statement
    let bytes = script.as_bytes();
    let offset = (cursor_offset as usize).min(bytes.len());
    if let Some(span) = spans
        .iter()
        .rev()
        .find(|s| (s.end_offset as usize) <= offset)
    {
        let gap = &script[span.end_offset as usize..offset];
        if gap.chars().all(|c| c == ' ' || c == '\t' || c == ';') {
            return Some(span.clone());
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_postgres_dollar_quotes_and_comments() {
        let sql = r#"
            -- header comment
            CREATE FUNCTION demo() RETURNS text AS $$
            BEGIN
                RETURN 'a;b;c';
            END;
            $$ LANGUAGE plpgsql;

            SELECT 1; /* multi; line */ SELECT 2
        "#;
        let spans = split_sql_statements(sql, SqlDialect::Postgres);
        assert_eq!(spans.len(), 3);
        assert!(spans[0].sql.contains("CREATE FUNCTION"));
        assert_eq!(spans[1].sql, "SELECT 1");
        assert!(spans[2].sql.ends_with("SELECT 2"));
    }

    #[test]
    fn splits_mysql_custom_delimiter() {
        let sql =
            "DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; END //\nDELIMITER ;\nSELECT 2;";
        let spans = split_sql_statements(sql, SqlDialect::MySql);
        assert_eq!(spans.len(), 2);
        assert!(spans[0].sql.contains("CREATE PROCEDURE"));
        assert_eq!(spans[1].sql, "SELECT 2");
    }

    #[test]
    fn locates_statement_at_cursor() {
        let sql = "SELECT 1;\nSELECT 2;\nSELECT 3;";
        let span = statement_at_cursor(sql, 12, SqlDialect::Sqlite).unwrap();
        assert_eq!(span.sql, "SELECT 2");
    }
}

#[cfg(test)]
mod oracle_and_utf8_tests {
    use super::*;

    fn sqls(script: &str, dialect: SqlDialect) -> Vec<String> {
        split_sql_statements(script, dialect)
            .into_iter()
            .map(|s| s.sql)
            .collect()
    }

    #[test]
    fn non_ascii_text_outside_strings_does_not_panic() {
        assert_eq!(
            sqls(
                "SELECT 1 AS tên; SELECT 2 -- ghi chú\n;",
                SqlDialect::Postgres
            ),
            vec!["SELECT 1 AS tên", "SELECT 2 -- ghi chú"]
        );
    }

    #[test]
    fn oracle_plsql_block_keeps_inner_semicolons_until_slash() {
        let script = "UPDATE t SET a = 1;\n\
                      BEGIN\n  UPDATE t SET b = 2;\n  COMMIT;\nEND;\n/\n\
                      CREATE OR REPLACE PROCEDURE p IS\nBEGIN\n  NULL;\nEND;\n/\n\
                      SELECT * FROM dual";
        assert_eq!(
            sqls(script, SqlDialect::Oracle),
            vec![
                "UPDATE t SET a = 1",
                "BEGIN\n  UPDATE t SET b = 2;\n  COMMIT;\nEND;",
                "CREATE OR REPLACE PROCEDURE p IS\nBEGIN\n  NULL;\nEND;",
                "SELECT * FROM dual",
            ]
        );
    }

    #[test]
    fn oracle_slash_line_also_ends_plain_statements() {
        assert_eq!(
            sqls(
                "SELECT 1 FROM dual\n/\nSELECT 2 FROM dual",
                SqlDialect::Oracle
            ),
            vec!["SELECT 1 FROM dual", "SELECT 2 FROM dual"]
        );
    }

    #[test]
    fn division_operator_is_not_a_terminator() {
        assert_eq!(
            sqls("SELECT 4\n/ 2 FROM dual;", SqlDialect::Oracle),
            vec!["SELECT 4\n/ 2 FROM dual"]
        );
    }
}
