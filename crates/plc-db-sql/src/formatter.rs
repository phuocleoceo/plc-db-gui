use sqlformat::{FormatOptions, Indent, QueryParams};

/// Formats SQL using `sqlformat` with clean IDE-style indentation and uppercase keywords.
pub fn format_sql(sql: &str) -> String {
    let options = FormatOptions {
        indent: Indent::Spaces(2),
        uppercase: Some(true),
        lines_between_queries: 2,
        ..Default::default()
    };
    sqlformat::format(sql, &QueryParams::None, &options)
}
