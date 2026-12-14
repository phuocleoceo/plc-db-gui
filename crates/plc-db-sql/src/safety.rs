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
            warnings.push(DangerWarning {
                kind: "DROP".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "DROP permanently removes database objects and their data.".into(),
            });
        } else if upper.starts_with("TRUNCATE ") {
            warnings.push(DangerWarning {
                kind: "TRUNCATE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "TRUNCATE removes all rows from the table.".into(),
            });
        } else if upper.starts_with("DELETE ") && !has_top_level_where(&upper) {
            warnings.push(DangerWarning {
                kind: "DELETE_WITHOUT_WHERE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "DELETE statement has no WHERE clause and will delete every row.".into(),
            });
        } else if upper.starts_with("UPDATE ") && !has_top_level_where(&upper) {
            warnings.push(DangerWarning {
                kind: "UPDATE_WITHOUT_WHERE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "UPDATE statement has no WHERE clause and will modify every row.".into(),
            });
        } else if upper.starts_with("ALTER TABLE ") && upper.contains(" DROP ") {
            warnings.push(DangerWarning {
                kind: "ALTER_DROP".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "ALTER TABLE ... DROP removes columns or constraints.".into(),
            });
        }
    }

    DangerCheckResult {
        is_dangerous: !warnings.is_empty(),
        warnings,
    }
}

fn normalize_sql_for_scan(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut prev_ws = false;
    for line in sql.lines() {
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
            "DELETE FROM users; UPDATE orders SET status='x'; DROP TABLE logs;",
            SqlDialect::Postgres,
        );
        assert!(res.is_dangerous);
        assert_eq!(res.warnings.len(), 3);

        let safe = check_dangerous_sql(
            "DELETE FROM users WHERE id = 1; UPDATE orders SET status='x' WHERE id = 2;",
            SqlDialect::Postgres,
        );
        assert!(!safe.is_dangerous);
    }
}
