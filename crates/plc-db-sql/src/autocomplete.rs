use plc_db_core::SchemaCache;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SqlCompletionItem {
    pub label: String,
    pub kind: String,
    pub detail: Option<String>,
    pub insert_text: Option<String>,
}

const SQL_KEYWORDS: &[&str] = &[
    "SELECT",
    "FROM",
    "WHERE",
    "JOIN",
    "LEFT JOIN",
    "INNER JOIN",
    "RIGHT JOIN",
    "ON",
    "GROUP BY",
    "ORDER BY",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "INSERT INTO",
    "VALUES",
    "UPDATE",
    "SET",
    "DELETE FROM",
    "CREATE TABLE",
    "ALTER TABLE",
    "DROP TABLE",
    "DISTINCT",
    "AS",
    "AND",
    "OR",
    "NOT",
    "IN",
    "IS NULL",
    "IS NOT NULL",
    "BETWEEN",
    "LIKE",
    "ILIKE",
    "CASE",
    "WHEN",
    "THEN",
    "ELSE",
    "END",
    "UNION ALL",
    "WITH",
    "EXPLAIN",
];

/// Context-aware SQL autocomplete helper that parses aliases in the query
/// and suggests tables, columns (including `alias.column`), and SQL keywords.
pub fn suggest_completions(
    sql: &str,
    cursor_offset: usize,
    schema: &SchemaCache,
) -> Vec<SqlCompletionItem> {
    let safe_offset = crate::splitter::floor_char_boundary(sql, cursor_offset);
    let prefix = &sql[..safe_offset];
    let aliases = extract_table_aliases(sql);
    let mut items = Vec::new();

    // Check if cursor follows `table_or_alias.`
    if let Some(qualifier) = trailing_dot_qualifier(prefix) {
        let resolved_table = aliases
            .get(&qualifier.to_lowercase())
            .map(String::as_str)
            .unwrap_or(qualifier);

        for table in &schema.tables {
            if table.name.eq_ignore_ascii_case(resolved_table)
                || table
                    .schema
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case(qualifier))
            {
                if table
                    .schema
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case(qualifier))
                {
                    items.push(SqlCompletionItem {
                        label: table.name.clone(),
                        kind: "table".into(),
                        detail: table.schema.clone(),
                        insert_text: None,
                    });
                } else {
                    for col in &table.columns {
                        items.push(SqlCompletionItem {
                            label: col.name.clone(),
                            kind: "column".into(),
                            detail: Some(col.data_type.clone()),
                            insert_text: None,
                        });
                    }
                }
            }
        }
        return items;
    }

    let prev_keyword = last_sql_keyword(prefix);
    let expect_table = matches!(
        prev_keyword.as_deref(),
        Some("FROM" | "JOIN" | "INTO" | "UPDATE")
    );

    for table in &schema.tables {
        items.push(SqlCompletionItem {
            label: table.name.clone(),
            kind: "table".into(),
            detail: table.schema.clone(),
            insert_text: None,
        });
        if !expect_table {
            for col in &table.columns {
                items.push(SqlCompletionItem {
                    label: col.name.clone(),
                    kind: "column".into(),
                    detail: Some(format!("{}.{} ({})", table.name, col.name, col.data_type)),
                    insert_text: None,
                });
            }
        }
    }

    for kw in SQL_KEYWORDS {
        items.push(SqlCompletionItem {
            label: (*kw).to_string(),
            kind: "keyword".into(),
            detail: None,
            insert_text: None,
        });
    }

    items
}

fn trailing_dot_qualifier(prefix: &str) -> Option<&str> {
    let trimmed = prefix.trim_end_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
    let before_dot = trimmed.strip_suffix('.')?;
    let start = before_dot
        .rfind(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .map(|i| i + 1)
        .unwrap_or(0);
    let qualifier = &before_dot[start..];
    if qualifier.is_empty() {
        None
    } else {
        Some(qualifier)
    }
}

fn last_sql_keyword(prefix: &str) -> Option<String> {
    let tokens: Vec<&str> = prefix
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '(' | ')' | ';'))
        .filter(|t| !t.is_empty())
        .collect();
    for tok in tokens.iter().rev() {
        let up = tok.to_uppercase();
        if matches!(
            up.as_str(),
            "SELECT" | "FROM" | "JOIN" | "WHERE" | "INTO" | "UPDATE" | "SET" | "ON"
        ) {
            return Some(up);
        }
    }
    None
}

fn extract_table_aliases(sql: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let tokens: Vec<&str> = sql
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '(' | ')' | ';'))
        .filter(|t| !t.is_empty())
        .collect();

    let mut i = 0;
    while i + 1 < tokens.len() {
        let kw = tokens[i].to_uppercase();
        if matches!(kw.as_str(), "FROM" | "JOIN" | "UPDATE") {
            let table_raw = tokens[i + 1].trim_matches(['"', '`', '[', ']']);
            let table_name = table_raw.rsplit('.').next().unwrap_or(table_raw);
            if i + 2 < tokens.len() {
                let next = tokens[i + 2];
                if next.eq_ignore_ascii_case("AS") && i + 3 < tokens.len() {
                    map.insert(tokens[i + 3].to_lowercase(), table_name.to_string());
                } else if !is_clause_keyword(next) {
                    map.insert(next.to_lowercase(), table_name.to_string());
                }
            }
        }
        i += 1;
    }

    map
}

fn is_clause_keyword(tok: &str) -> bool {
    matches!(
        tok.to_uppercase().as_str(),
        "WHERE"
            | "ON"
            | "JOIN"
            | "LEFT"
            | "RIGHT"
            | "INNER"
            | "OUTER"
            | "GROUP"
            | "ORDER"
            | "LIMIT"
            | "SET"
    )
}
