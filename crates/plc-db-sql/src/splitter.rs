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
    scan_statements(script, dialect, ";", true).spans
}

/// Splits a script that arrives in pieces, for files too large to hold in memory.
///
/// Statements are only returned once their delimiter has been seen, so one that
/// is split across chunks (a huge INSERT, a `$body$ ... $body$` function, a
/// multi-line string holding `;`) is never cut in half. Feed it whole lines.
pub struct SqlStreamSplitter {
    dialect: SqlDialect,
    delimiter: String,
    pending: String,
    /// Do not scan again before `pending` reaches this size. It doubles while a
    /// statement stays incomplete, which keeps the total work linear.
    next_scan: usize,
}

/// Smallest amount of pending text worth scanning.
const STREAM_SCAN_BYTES: usize = 64 * 1024;

impl SqlStreamSplitter {
    pub fn new(dialect: SqlDialect) -> Self {
        Self {
            dialect,
            delimiter: ";".into(),
            pending: String::new(),
            next_scan: STREAM_SCAN_BYTES,
        }
    }

    /// Adds one or more whole lines and returns the statements they completed.
    pub fn push(&mut self, lines: &str) -> Vec<String> {
        self.pending.push_str(lines);
        if self.pending.len() < self.next_scan {
            return Vec::new();
        }
        let scan = scan_statements(&self.pending, self.dialect, &self.delimiter, false);
        self.pending.drain(..scan.rest_start);
        self.delimiter = scan.delimiter;
        self.next_scan = (self.pending.len() * 2).max(STREAM_SCAN_BYTES);
        scan.spans.into_iter().map(|s| s.sql).collect()
    }

    /// The statements left at the end of the script.
    pub fn finish(self) -> Vec<String> {
        scan_statements(&self.pending, self.dialect, &self.delimiter, true)
            .spans
            .into_iter()
            .map(|s| s.sql)
            .collect()
    }
}

struct StatementScan {
    spans: Vec<SqlStatementSpan>,
    /// Where the text after the last delimiter starts.
    rest_start: usize,
    /// Delimiter in force at `rest_start` (MySQL `DELIMITER`).
    delimiter: String,
}

/// `at_end`: the script ends here, so a last statement without delimiter counts.
fn scan_statements(
    script: &str,
    dialect: SqlDialect,
    delimiter: &str,
    at_end: bool,
) -> StatementScan {
    let bytes = script.as_bytes();
    let len = bytes.len();
    let mut results = Vec::new();
    let mut delimiter = delimiter.to_string();
    let mut rest_start = 0usize;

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
                rest_start = i;
                stmt_start_line = line;
                stmt_start_col = col;
                has_non_ws = false;
                in_plsql_block = false;
                continue;
            }
        }

        // Handle MSSQL `GO [count]` batch separator on its own line (P2-08)
        if dialect == SqlDialect::Mssql && col == 1 && !in_plsql_block {
            if let Some(line_end) = match_mssql_go_line(&bytes[i..]) {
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
                i = (i + line_end + 1).min(len);
                line += 1;
                col = 1;
                stmt_start = i;
                rest_start = i;
                stmt_start_line = line;
                stmt_start_col = col;
                has_non_ws = false;
                continue;
            }
        }

        // Handle MySQL DELIMITER directive at line start (case-insensitive, spaces or tabs)
        if dialect == SqlDialect::MySql && !has_non_ws && bytes[i].is_ascii() {
            if let Some((prefix_len, rest)) = strip_mysql_delimiter_directive(&script[i..]) {
                let line_end = rest.find('\n').unwrap_or(rest.len());
                let new_delim = rest[..line_end].trim();
                if !new_delim.is_empty() {
                    delimiter = new_delim.to_string();
                }
                i += prefix_len + line_end;
                if i < len && bytes[i] == b'\n' {
                    i += 1;
                    line += 1;
                    col = 1;
                }
                stmt_start = i;
                rest_start = i;
                stmt_start_line = line;
                stmt_start_col = col;
                continue;
            }
        }

        // Check if current position matches the active delimiter
        // Byte-level compare: `i` advances byte by byte, so slicing `script[i..]`
        // could land inside a multi-byte UTF-8 character and panic.
        if !in_plsql_block && bytes[i..].starts_with(delimiter.as_bytes()) {
            // For SQLite triggers (`CREATE [TEMP] TRIGGER ... BEGIN ...; END;`),
            // keep scanning until the matching `END;` closes the trigger body (P2-08).
            if dialect == SqlDialect::Sqlite
                && delimiter == ";"
                && is_incomplete_sqlite_trigger(&script[stmt_start..i])
            {
                i += 1;
                col += 1;
                continue;
            }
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
            rest_start = i;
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

        // Oracle alternative quoting: `q'[...]'`, `q'(...)'`, `q'{...}'`, `q'<...>'`, `q'!...!'` (P2-08)
        if dialect == SqlDialect::Oracle && matches!(b, b'q' | b'Q' | b'n' | b'N') {
            if let Some(advance) = scan_oracle_q_quote(&bytes[i..]) {
                for &ch in &bytes[i..i + advance] {
                    if ch == b'\n' {
                        line += 1;
                        col = 1;
                    } else {
                        col += 1;
                    }
                }
                i += advance;
                continue;
            }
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

        // Backtick identifier (MySQL / SQLite / ClickHouse), supporting doubled `` escape (P2-08)
        if b == b'`' {
            i += 1;
            col += 1;
            while i < len {
                if bytes[i] == b'`' {
                    if i + 1 < len && bytes[i + 1] == b'`' {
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

        // MSSQL bracketed identifier `[...]`, supporting doubled `]]` escape (P2-08)
        if dialect == SqlDialect::Mssql && b == b'[' {
            i += 1;
            col += 1;
            while i < len {
                if bytes[i] == b']' {
                    if i + 1 < len && bytes[i + 1] == b']' {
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

        // PostgreSQL dollar-quoted string `$tag$ ... $tag$`
        if dialect == SqlDialect::Postgres && b == b'$' {
            if let Some(tag) = parse_dollar_tag(&script[i..]) {
                let tag_len = tag.len();
                i += tag_len;
                col += tag_len as u32;
                while i < len {
                    if bytes[i..].starts_with(tag.as_bytes()) {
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
    if at_end && stmt_start < len {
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

    StatementScan {
        spans: results,
        rest_start,
        delimiter,
    }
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

/// Safe UTF-8 floor boundary helper (avoids panic when slicing at arbitrary byte offsets, P2-08).
pub(crate) fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn strip_mysql_delimiter_directive(s: &str) -> Option<(usize, &str)> {
    let bytes = s.as_bytes();
    if bytes.len() < 10 || !bytes[..9].eq_ignore_ascii_case(b"DELIMITER") {
        return None;
    }
    if !matches!(bytes[9], b' ' | b'\t') {
        return None;
    }
    let mut pos = 9;
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    Some((pos, &s[pos..]))
}

/// Matches a standalone MSSQL `GO [count] [-- comment]` batch separator line.
/// Returns the byte offset of the line's `\n` (or `slice.len()` at EOF).
fn match_mssql_go_line(slice: &[u8]) -> Option<usize> {
    let line_end = slice
        .iter()
        .position(|&b| b == b'\n')
        .unwrap_or(slice.len());
    let line_bytes = &slice[..line_end];
    let trimmed = std::str::from_utf8(line_bytes).ok()?.trim();
    if trimmed.len() < 2 {
        return None;
    }
    if !trimmed.as_bytes()[..2].eq_ignore_ascii_case(b"GO") {
        return None;
    }
    let rest = &trimmed[2..];
    if rest.is_empty() {
        return Some(line_end);
    }
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let after_ws = rest.trim_start();
    if after_ws.is_empty() || after_ws.starts_with("--") {
        return Some(line_end);
    }
    // Optional repeat count: `GO 5` or `GO 5 -- comment`
    let first_tok = after_ws.split_whitespace().next().unwrap_or("");
    if first_tok.bytes().all(|b| b.is_ascii_digit()) {
        let tail = after_ws[first_tok.len()..].trim_start();
        if tail.is_empty() || tail.starts_with("--") {
            return Some(line_end);
        }
    }
    None
}

/// Scans an Oracle `q'[...]'` / `nq'(...)'` alternative-quoted string starting at `slice[0]`.
fn scan_oracle_q_quote(slice: &[u8]) -> Option<usize> {
    let mut pos = 0;
    if matches!(slice.first(), Some(b'n' | b'N')) {
        pos += 1;
    }
    if !matches!(slice.get(pos), Some(b'q' | b'Q')) {
        return None;
    }
    pos += 1;
    if slice.get(pos) != Some(&b'\'') {
        return None;
    }
    pos += 1;
    let open = *slice.get(pos)?;
    if open.is_ascii_whitespace() {
        return None;
    }
    let close = match open {
        b'[' => b']',
        b'(' => b')',
        b'{' => b'}',
        b'<' => b'>',
        other => other,
    };
    pos += 1;
    while pos + 1 < slice.len() {
        if slice[pos] == close && slice[pos + 1] == b'\'' {
            return Some(pos + 2);
        }
        pos += 1;
    }
    Some(slice.len())
}

/// Returns `true` when `fragment` is inside a SQLite `CREATE [TEMP] TRIGGER ... BEGIN ...`
/// whose `BEGIN` block has not yet been closed by a matching `END`.
fn is_incomplete_sqlite_trigger(fragment: &str) -> bool {
    let upper = fragment.to_ascii_uppercase();
    let words: Vec<&str> = upper
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .collect();
    if words.first().copied() != Some("CREATE") {
        return false;
    }
    let is_trigger = match words.get(1).copied() {
        Some("TRIGGER") => true,
        Some("TEMP" | "TEMPORARY") => words.get(2).copied() == Some("TRIGGER"),
        _ => false,
    };
    if !is_trigger {
        return false;
    }
    // Count BEGIN/CASE openers vs END closers
    let mut depth: i32 = 0;
    let mut saw_begin = false;
    for w in &words {
        if *w == "BEGIN" {
            saw_begin = true;
            depth += 1;
        } else if *w == "CASE" {
            depth += 1;
        } else if *w == "END" {
            depth -= 1;
        }
    }
    saw_begin && depth > 0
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
    let offset = floor_char_boundary(script, cursor_offset as usize);
    if let Some(span) = spans
        .iter()
        .rev()
        .find(|s| (s.end_offset as usize) <= offset)
    {
        let start = floor_char_boundary(script, span.end_offset as usize);
        let gap = &script[start..offset];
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

    /// Feeds `script` line by line, scanning after every line.
    fn stream(script: &str, dialect: SqlDialect) -> Vec<String> {
        let mut splitter = SqlStreamSplitter::new(dialect);
        let mut out = Vec::new();
        for line in script.split_inclusive('\n') {
            splitter.next_scan = 0;
            out.extend(splitter.push(line));
        }
        out.extend(splitter.finish());
        out
    }

    #[test]
    fn streaming_gives_the_same_statements_as_splitting_the_whole_script() {
        let cases = [
            (
                SqlDialect::Postgres,
                "SELECT 1;\nCREATE FUNCTION f() RETURNS text AS $body$\nBEGIN\n  \
                 PERFORM 'điểm $$';\nEND;\n$body$ LANGUAGE plpgsql;\n\
                 INSERT INTO t VALUES ('line one;\nline two;\n');\nSELECT 2",
            ),
            (
                SqlDialect::MySql,
                "DELIMITER //\nCREATE PROCEDURE p() BEGIN\nSELECT 1;\nEND //\n\
                 DELIMITER ;\nSELECT 'it\\'s;\n';\nSELECT 3;\n",
            ),
            (
                SqlDialect::Oracle,
                "BEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual;\n",
            ),
        ];
        for (dialect, script) in cases {
            let whole: Vec<String> = split_sql_statements(script, dialect)
                .into_iter()
                .map(|s| s.sql)
                .collect();
            assert!(whole.len() >= 2, "{whole:?}");
            assert_eq!(stream(script, dialect), whole);
        }
    }

    #[test]
    fn streaming_keeps_a_statement_larger_than_the_scan_window_whole() {
        let mut script = String::from("INSERT INTO t VALUES\n");
        for i in 0..20_000 {
            script.push_str(&format!("({i}, 'some text;'),\n"));
        }
        script.push_str("(20000, 'end');\nSELECT 1;\n");
        assert!(script.len() > 4 * STREAM_SCAN_BYTES);
        let mut splitter = SqlStreamSplitter::new(SqlDialect::Postgres);
        let mut out = Vec::new();
        for line in script.split_inclusive('\n') {
            out.extend(splitter.push(line));
        }
        out.extend(splitter.finish());
        assert_eq!(out.len(), 2);
        assert!(out[0].ends_with("(20000, 'end')"));
        assert_eq!(out[1], "SELECT 1");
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
