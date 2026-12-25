use crate::dialect::SqlDialect;
use crate::splitter::split_sql_statements;
use plc_db_core::{DangerCheckResult, DangerWarning};

/// Inspects a SQL script for destructive or high-risk statements so the UI
/// can display a confirmation guard (especially on `Prod` environments).
///
/// Detects:
/// - `DROP TABLE` / `DROP DATABASE` / `DROP SCHEMA` / `DROP VIEW`
/// - `TRUNCATE`
/// - `DELETE FROM ...` without a `WHERE` clause
/// - `UPDATE ... SET ...` without a `WHERE` clause
/// - `ALTER TABLE ... DROP ...`
pub fn check_dangerous_sql(script: &str, dialect: SqlDialect) -> DangerCheckResult {
    let spans = split_sql_statements(script, dialect);
    let mut warnings = Vec::new();

    for span in spans {
        let normalized = normalize_sql_for_scan(&span.sql);
        let upper = normalized.to_uppercase();
        let preview: String = span.sql.chars().take(120).collect();

        if upper.starts_with("DROP ") {
            let target_object = extract_target_object(&normalized, "DROP");
            warnings.push(DangerWarning {
                kind: "DROP".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "DROP permanently removes database objects and their data.".into(),
                target_object,
            });
        } else if upper.starts_with("TRUNCATE ") {
            let target_object = extract_target_object(&normalized, "TRUNCATE");
            warnings.push(DangerWarning {
                kind: "TRUNCATE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "TRUNCATE removes all rows from the table.".into(),
                target_object,
            });
        } else if upper.starts_with("DELETE ") && !has_top_level_where(&upper) {
            let target_object = extract_target_object(&normalized, "DELETE");
            warnings.push(DangerWarning {
                kind: "DELETE_WITHOUT_WHERE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "DELETE statement has no WHERE clause and will delete every row.".into(),
                target_object,
            });
        } else if upper.starts_with("UPDATE ") && !has_top_level_where(&upper) {
            let target_object = extract_target_object(&normalized, "UPDATE");
            warnings.push(DangerWarning {
                kind: "UPDATE_WITHOUT_WHERE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "UPDATE statement has no WHERE clause and will modify every row.".into(),
                target_object,
            });
        } else if upper.starts_with("ALTER TABLE ") && upper.contains(" DROP ") {
            let target_object = extract_target_object(&normalized, "ALTER");
            warnings.push(DangerWarning {
                kind: "ALTER_DROP".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "ALTER TABLE ... DROP removes columns or constraints.".into(),
                target_object,
            });
        }
    }

    DangerCheckResult {
        is_dangerous: !warnings.is_empty(),
        warnings,
    }
}

/// Returns `true` if a SQL statement is strictly read-only after stripping leading
/// comments (`--` and `/* ... */`) and whitespace.
pub fn is_read_only_sql_statement(sql: &str) -> bool {
    let stripped = strip_leading_comments(sql);
    let upper = stripped.to_uppercase();
    let first_word = upper
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("");
    matches!(
        first_word,
        "SELECT"
            | "WITH"
            | "SHOW"
            | "EXPLAIN"
            | "PRAGMA"
            | "DESCRIBE"
            | "DESC"
            | "VALUES"
            | "TABLE"
    ) && !contains_write_keyword_in_cte(&upper)
}

/// Whether `sql` only reads data, so it may be executed a second time ("Load
/// more" re-runs it with a higher limit) or be interrupted at the row limit
/// without losing a write.
///
/// Stricter than [`is_read_only_sql_statement`]: it looks at every keyword
/// outside strings, quoted identifiers and comments, and so also rejects
/// `SELECT ... INTO`, `EXPLAIN ANALYZE DELETE ...` and data-modifying CTEs. When
/// in doubt it answers `false`. Side effects of called functions are not visible.
pub fn is_repeatable_read(sql: &str) -> bool {
    let Some(words) = sql_keywords(sql) else {
        return false;
    };
    let Some(first) = words.first() else {
        return false;
    };
    if !matches!(
        first.as_str(),
        "SELECT" | "WITH" | "VALUES" | "TABLE" | "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC"
    ) {
        return false;
    }
    !words.iter().enumerate().any(|(i, w)| match w.as_str() {
        // `FOR UPDATE` / `FOR NO KEY UPDATE` only lock rows.
        "UPDATE" => i == 0 || !matches!(words[i - 1].as_str(), "FOR" | "KEY"),
        "INTO" | "INSERT" | "DELETE" | "MERGE" | "EXEC" | "EXECUTE" | "CALL" | "CREATE"
        | "ALTER" | "DROP" | "TRUNCATE" => true,
        _ => false,
    })
}

/// Upper-cased bare words of `sql`, skipping comments, string literals
/// (including PostgreSQL `$tag$...$tag$`) and quoted identifiers.
///
/// `None` when the end of a literal cannot be told without knowing the dialect
/// (backslash before a quote, Oracle `q'[...]'`) or a literal is unterminated.
pub fn sql_keywords(sql: &str) -> Option<Vec<String>> {
    let mut words: Vec<String> = Vec::new();
    let mut rest = sql;
    while let Some(ch) = rest.chars().next() {
        if rest.starts_with("--") {
            rest = rest.find('\n').map_or("", |i| &rest[i + 1..]);
        } else if let Some(body) = rest.strip_prefix("/*") {
            rest = &body[body.find("*/")? + 2..];
        } else if matches!(ch, '\'' | '"' | '`') {
            let body = &rest[1..];
            // A doubled quote simply reads as two adjacent literals.
            let end = body.find(ch)?;
            if body[..end].ends_with('\\') {
                return None;
            }
            rest = &body[end + 1..];
        } else if ch == '[' {
            // `[identifier]` (T-SQL), or an array literal / subscript to look into.
            let body = &rest[1..];
            rest = match body.find([']', '\'', '"', '[']) {
                Some(i) if body[i..].starts_with(']') => &body[i + 1..],
                _ => body,
            };
        } else if let Some(tag_len) = dollar_tag_len(rest) {
            let (tag, body) = rest.split_at(tag_len);
            rest = &body[body.find(tag)? + tag_len..];
        } else if ch.is_alphanumeric() || ch == '_' {
            let end = rest
                .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '$' | '#')))
                .unwrap_or(rest.len());
            let word = rest[..end].to_uppercase();
            rest = &rest[end..];
            if matches!(word.as_str(), "Q" | "NQ") && rest.starts_with('\'') {
                return None;
            }
            words.push(word);
        } else {
            rest = &rest[ch.len_utf8()..];
        }
    }
    Some(words)
}

/// Length of the `$tag$` / `$$` opener at the start of `s`, if there is one.
fn dollar_tag_len(s: &str) -> Option<usize> {
    let body = s.strip_prefix('$')?;
    let end = body.find('$')?;
    let tag = &body[..end];
    let valid = !tag.starts_with(|c: char| c.is_ascii_digit())
        && tag.chars().all(|c| c.is_alphanumeric() || c == '_');
    valid.then_some(end + 2)
}

fn contains_write_keyword_in_cte(upper: &str) -> bool {
    if !upper.starts_with("WITH") {
        return false;
    }
    // Block data-modifying CTEs like `WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x`
    for kw in [
        " INSERT ",
        " UPDATE ",
        " DELETE ",
        " MERGE ",
        " DROP ",
        " TRUNCATE ",
        " ALTER ",
    ] {
        if upper.contains(kw) || upper.contains(&format!("({}", kw.trim_start())) {
            return true;
        }
    }
    false
}

fn strip_leading_comments(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix("--") {
            s = match rest.find('\n') {
                Some(idx) => &rest[idx + 1..],
                None => "",
            };
            continue;
        }
        if let Some(rest) = s.strip_prefix("/*") {
            s = match rest.find("*/") {
                Some(idx) => &rest[idx + 2..],
                None => "",
            };
            continue;
        }
        return s;
    }
}

fn extract_target_object(normalized: &str, verb: &str) -> Option<String> {
    let tokens: Vec<&str> = normalized.split_whitespace().collect();
    let mut idx = 1usize; // skip verb
    let skip_words: &[&str] = match verb {
        "DROP" => &[
            "TABLE",
            "VIEW",
            "MATERIALIZED",
            "DATABASE",
            "SCHEMA",
            "INDEX",
            "TRIGGER",
            "FUNCTION",
            "PROCEDURE",
            "IF",
            "EXISTS",
            "CONCURRENTLY",
            "TEMPORARY",
            "TEMP",
        ],
        "TRUNCATE" => &["TABLE", "ONLY"],
        "DELETE" => &["FROM", "ONLY"],
        "UPDATE" => &["ONLY"],
        "ALTER" => &["TABLE", "IF", "EXISTS", "ONLY"],
        _ => &[],
    };
    while idx < tokens.len() {
        let up = tokens[idx].to_uppercase();
        if skip_words.contains(&up.as_str()) {
            idx += 1;
            continue;
        }
        let cleaned = tokens[idx]
            .trim_end_matches([';', '(', ','])
            .replace(['"', '`', '[', ']'], "");
        if !cleaned.is_empty() {
            return Some(cleaned);
        }
        break;
    }
    None
}

fn normalize_sql_for_scan(sql: &str) -> String {
    let stripped = strip_leading_comments(sql);
    let mut out = String::with_capacity(stripped.len());
    let mut prev_ws = false;
    for line in stripped.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("--") {
            continue;
        }
        for ch in trimmed.chars() {
            if ch.is_whitespace() {
                if !prev_ws {
                    out.push(' ');
                    prev_ws = true;
                }
            } else {
                out.push(ch);
                prev_ws = false;
            }
        }
        if !prev_ws {
            out.push(' ');
            prev_ws = true;
        }
    }
    out.trim().to_string()
}

fn has_top_level_where(upper_sql: &str) -> bool {
    upper_sql.contains(" WHERE ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_dangerous_operations() {
        let res = check_dangerous_sql(
            "DELETE FROM users; UPDATE orders SET status='x'; DROP TABLE IF EXISTS public.logs;",
            SqlDialect::Postgres,
        );
        assert!(res.is_dangerous);
        assert_eq!(res.warnings.len(), 3);
        assert_eq!(res.warnings[0].target_object.as_deref(), Some("users"));
        assert_eq!(
            res.warnings[2].target_object.as_deref(),
            Some("public.logs")
        );

        let safe = check_dangerous_sql(
            "DELETE FROM users WHERE id = 1; UPDATE orders SET status='x' WHERE id = 2;",
            SqlDialect::Postgres,
        );
        assert!(!safe.is_dangerous);
    }

    #[test]
    fn read_only_check_strips_comments_and_blocks_modifying_ctes() {
        assert!(is_read_only_sql_statement(
            "-- comment\nSELECT * FROM users"
        ));
        assert!(is_read_only_sql_statement(
            "/* block */ WITH a AS (SELECT 1) SELECT * FROM a"
        ));
        assert!(!is_read_only_sql_statement(
            "-- comment\nDELETE FROM users WHERE id = 1"
        ));
        assert!(!is_read_only_sql_statement(
            "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d"
        ));
    }

    #[test]
    fn repeatable_read_rejects_anything_that_may_write() {
        for sql in [
            "SELECT * FROM t",
            "-- INSERT\n(SELECT 1) UNION (SELECT 2)",
            "WITH a AS (SELECT 1) SELECT * FROM a",
            "SELECT 'DROP TABLE t', \"update\", [delete], `insert` FROM t",
            "SELECT 'it''s an UPDATE' /* DELETE */ FROM t -- INTO",
            "SELECT $q$ DELETE $q$, updated_at, deleted FROM t",
            "SELECT * FROM t FOR UPDATE",
            "SELECT * FROM t FOR NO KEY UPDATE",
            "SHOW TABLES",
        ] {
            assert!(is_repeatable_read(sql), "{sql}");
        }
        for sql in [
            "",
            "INSERT INTO t SELECT * FROM s RETURNING id",
            "UPDATE t SET a = 1 RETURNING *",
            "DELETE FROM t OUTPUT deleted.*",
            "SELECT * INTO backup FROM t",
            "WITH d AS (\n  DELETE\n  FROM t RETURNING *) SELECT * FROM d",
            "WITH d AS (SELECT 1) UPDATE t SET a = 1 RETURNING *",
            "EXPLAIN ANALYZE DELETE FROM t",
            "SELECT 1; DROP TABLE t",
            "EXEC sp_who2",
            "CALL refresh_all()",
            "PRAGMA journal_mode = WAL",
            "SELECT ARRAY['a]', 'b'] INTO t2 FROM t",
            // Where these literals end depends on the dialect: assume the worst.
            r"SELECT 'a\'' INTO t2 FROM t",
            "SELECT q'[it's]' INTO t2 FROM t",
            "SELECT 'unterminated",
        ] {
            assert!(!is_repeatable_read(sql), "{sql}");
        }
    }
}
