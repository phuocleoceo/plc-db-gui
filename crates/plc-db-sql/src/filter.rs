use crate::dialect::SqlDialect;
use plc_db_core::{ColumnFilter, DbError, DbResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use winnow::ascii::{multispace0, multispace1, Caseless};
use winnow::combinator::{alt, delimited, opt, preceded, separated};
use winnow::prelude::*;
use winnow::token::take_while;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FilterValidationResult {
    pub valid: bool,
    pub error: Option<String>,
    /// 0-based character offset where the syntax error starts (U-24).
    pub position: Option<u32>,
}

/// Validates a filter expression and returns a structured error with character offset
/// when an explicit operator/keyword syntax is malformed (U-24).
pub fn validate_filter_expression(input: &str) -> FilterValidationResult {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return FilterValidationResult {
            valid: true,
            error: None,
            position: None,
        };
    }

    if let Some((msg, pos)) = detect_syntax_error(trimmed) {
        return FilterValidationResult {
            valid: false,
            error: Some(msg),
            position: Some(pos as u32),
        };
    }

    match parse_filter_expression(trimmed) {
        Ok(_) => FilterValidationResult {
            valid: true,
            error: None,
            position: None,
        },
        Err(err) => FilterValidationResult {
            valid: false,
            error: Some(err.to_string()),
            position: Some(0),
        },
    }
}

fn has_unclosed_single_quote(val: &str) -> bool {
    let v = val.trim();
    v.starts_with('\'') && (v.len() < 2 || !v.ends_with('\''))
}

fn detect_syntax_error(trimmed: &str) -> Option<(String, usize)> {
    let upper = trimmed.to_uppercase();

    // Bare comparison operators without a value
    for op in [">=", "<=", "!=", "<>", "!~", "=", ">", "<", "~", "^"] {
        if let Some(rest) = trimmed.strip_prefix(op) {
            if rest.trim().is_empty() {
                return Some((
                    format!("Operator '{op}' requires a value after it"),
                    op.len(),
                ));
            }
            if has_unclosed_single_quote(rest) {
                let pos = trimmed.rfind('\'').unwrap_or(op.len());
                return Some(("Unclosed single quote (') in filter value".into(), pos));
            }
            return None;
        }
    }

    // Explicit IN / NOT IN syntax check
    if upper == "IN"
        || upper.starts_with("IN ")
        || upper.starts_with("IN(")
        || upper == "NOT IN"
        || upper.starts_with("NOT IN ")
        || upper.starts_with("NOT IN(")
    {
        let open_pos = trimmed.find('(');
        let Some(open) = open_pos else {
            return Some((
                "Expected '(' after IN, e.g. IN (1, 2, 3)".into(),
                trimmed.len(),
            ));
        };
        let Some(close) = trimmed.rfind(')') else {
            return Some(("Missing closing ')' for IN (...)".into(), trimmed.len()));
        };
        if close <= open + 1 || trimmed[open + 1..close].trim().is_empty() {
            return Some(("IN (...) list cannot be empty".into(), open + 1));
        }
        if !trimmed[close + 1..].trim().is_empty() {
            return Some(("Unexpected trailing characters after ')'".into(), close + 1));
        }
        let inner = &trimmed[open + 1..close];
        if inner.split(',').any(has_unclosed_single_quote) {
            let pos = trimmed.rfind('\'').unwrap_or(open + 1);
            return Some(("Unclosed single quote (') in filter value".into(), pos));
        }
        return None;
    }

    // Explicit BETWEEN syntax check
    if upper == "BETWEEN" || upper.starts_with("BETWEEN ") {
        let rest = trimmed["BETWEEN".len()..].trim();
        if rest.is_empty() {
            return Some((
                "Expected range after BETWEEN, e.g. BETWEEN 10 AND 20".into(),
                "BETWEEN".len(),
            ));
        }
        let rest_upper = rest.to_uppercase();
        let Some(and_idx) = rest_upper.find(" AND ") else {
            return Some((
                "BETWEEN requires 'AND <upper>', e.g. BETWEEN 10 AND 20".into(),
                trimmed.len(),
            ));
        };
        let lower = rest[..and_idx].trim();
        let upper_bound = rest[and_idx + " AND ".len()..].trim();
        if lower.is_empty() || upper_bound.is_empty() {
            return Some((
                "BETWEEN requires both lower and upper bounds".into(),
                trimmed.len(),
            ));
        }
        if has_unclosed_single_quote(lower) || has_unclosed_single_quote(upper_bound) {
            let pos = trimmed.rfind('\'').unwrap_or("BETWEEN".len());
            return Some(("Unclosed single quote (') in filter value".into(), pos));
        }
        return None;
    }

    if has_unclosed_single_quote(trimmed) {
        let pos = trimmed.rfind('\'').unwrap_or(0);
        return Some(("Unclosed single quote (') in filter value".into(), pos));
    }

    None
}

/// Safe AST produced by parsing an Excel-like column filter string.
///
/// Supported syntax:
/// - `NULL`, `NOT NULL`
/// - `=10`, `!=10`, `<>10`, `>100`, `>=100`, `<50`, `<=50`
/// - `~abc` (contains), `!~abc` (does not contain)
/// - `^prefix` (starts with), `suffix$` (ends with)
/// - `IN (1, 2, 3)` / `NOT IN (a, b)`
/// - `BETWEEN 10 AND 20`
/// - Plain text `foo` defaults to case-insensitive contains (`ILIKE '%foo%'`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterScalar {
    pub value: String,
    pub quoted: bool,
}

impl FilterScalar {
    pub fn unquoted(value: impl Into<String>) -> Self {
        Self {
            value: value.into(),
            quoted: false,
        }
    }

    pub fn quoted(value: impl Into<String>) -> Self {
        Self {
            value: value.into(),
            quoted: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterExpr {
    IsNull,
    IsNotNull,
    Eq(FilterScalar),
    Neq(FilterScalar),
    Gt(FilterScalar),
    Gte(FilterScalar),
    Lt(FilterScalar),
    Lte(FilterScalar),
    Contains(String),
    NotContains(String),
    StartsWith(String),
    EndsWith(String),
    In(Vec<FilterScalar>),
    NotIn(Vec<FilterScalar>),
    Between(FilterScalar, FilterScalar),
}

/// Parses an Excel-like filter expression into a `FilterExpr` AST using `winnow`.
pub fn parse_filter_expression(input: &str) -> DbResult<FilterExpr> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidFilter("Filter expression is empty".into()));
    }

    if let Some((msg, pos)) = detect_syntax_error(trimmed) {
        return Err(DbError::InvalidFilter(format!("{msg} (at char {pos})")));
    }

    let mut slice = trimmed;
    match parse_expr.parse_next(&mut slice) {
        Ok(expr) if slice.trim().is_empty() => Ok(expr),
        _ => {
            // Fallback: treat plain text as substring search
            if let Some(stripped) = trimmed.strip_suffix('$') {
                if !stripped.is_empty() {
                    return Ok(FilterExpr::EndsWith(stripped.to_string()));
                }
            }
            Ok(FilterExpr::Contains(trimmed.to_string()))
        }
    }
}

fn parse_expr(input: &mut &str) -> ModalResult<FilterExpr> {
    alt((
        parse_not_null,
        parse_null,
        parse_not_in,
        parse_in,
        parse_between,
        parse_not_contains,
        parse_contains,
        parse_starts_with,
        parse_comparison,
    ))
    .parse_next(input)
}

fn parse_null(input: &mut &str) -> ModalResult<FilterExpr> {
    (Caseless("NULL"), multispace0)
        .value(FilterExpr::IsNull)
        .parse_next(input)
}

fn parse_not_null(input: &mut &str) -> ModalResult<FilterExpr> {
    (Caseless("NOT"), multispace1, Caseless("NULL"), multispace0)
        .value(FilterExpr::IsNotNull)
        .parse_next(input)
}

fn parse_in(input: &mut &str) -> ModalResult<FilterExpr> {
    let items = preceded(
        (Caseless("IN"), multispace0),
        delimited(
            ('(', multispace0),
            separated(1.., parse_list_item, (multispace0, ',', multispace0)),
            (multispace0, ')'),
        ),
    )
    .parse_next(input)?;
    Ok(FilterExpr::In(items))
}

fn parse_not_in(input: &mut &str) -> ModalResult<FilterExpr> {
    let items = preceded(
        (Caseless("NOT"), multispace1, Caseless("IN"), multispace0),
        delimited(
            ('(', multispace0),
            separated(1.., parse_list_item, (multispace0, ',', multispace0)),
            (multispace0, ')'),
        ),
    )
    .parse_next(input)?;
    Ok(FilterExpr::NotIn(items))
}

fn parse_between(input: &mut &str) -> ModalResult<FilterExpr> {
    let (_, _, low, _, _, _, high) = (
        Caseless("BETWEEN"),
        multispace1,
        parse_token_value,
        multispace1,
        Caseless("AND"),
        multispace1,
        parse_token_value,
    )
        .parse_next(input)?;
    Ok(FilterExpr::Between(low, high))
}

fn parse_contains(input: &mut &str) -> ModalResult<FilterExpr> {
    let (_, _, val) = ('~', multispace0, parse_rest_value).parse_next(input)?;
    Ok(FilterExpr::Contains(val.value))
}

fn parse_not_contains(input: &mut &str) -> ModalResult<FilterExpr> {
    let (_, _, val) = ("!~", multispace0, parse_rest_value).parse_next(input)?;
    Ok(FilterExpr::NotContains(val.value))
}

fn parse_starts_with(input: &mut &str) -> ModalResult<FilterExpr> {
    let (_, val) = ('^', parse_rest_value).parse_next(input)?;
    Ok(FilterExpr::StartsWith(val.value))
}

fn parse_comparison(input: &mut &str) -> ModalResult<FilterExpr> {
    let op = alt((">=", "<=", "!=", "<>", "=", ">", "<")).parse_next(input)?;
    let _ = multispace0.parse_next(input)?;
    let val = parse_rest_value.parse_next(input)?;
    let expr = match op {
        "=" => FilterExpr::Eq(val),
        "!=" | "<>" => FilterExpr::Neq(val),
        ">" => FilterExpr::Gt(val),
        ">=" => FilterExpr::Gte(val),
        "<" => FilterExpr::Lt(val),
        "<=" => FilterExpr::Lte(val),
        _ => unreachable!(),
    };
    Ok(expr)
}

fn parse_list_item(input: &mut &str) -> ModalResult<FilterScalar> {
    alt((
        delimited('\'', take_while(0.., |c| c != '\''), '\'')
            .map(|s: &str| FilterScalar::quoted(s)),
        delimited('"', take_while(0.., |c| c != '"'), '"').map(|s: &str| FilterScalar::quoted(s)),
        take_while(1.., |c: char| c != ',' && c != ')')
            .map(|s: &str| FilterScalar::unquoted(s.trim())),
    ))
    .parse_next(input)
}

fn parse_token_value(input: &mut &str) -> ModalResult<FilterScalar> {
    alt((
        delimited('\'', take_while(0.., |c| c != '\''), '\'')
            .map(|s: &str| FilterScalar::quoted(s)),
        take_while(1.., |c: char| !c.is_whitespace()).map(FilterScalar::unquoted),
    ))
    .parse_next(input)
}

fn parse_rest_value(input: &mut &str) -> ModalResult<FilterScalar> {
    let quoted = opt(delimited('\'', take_while(0.., |c| c != '\''), '\'')).parse_next(input)?;
    if let Some(q) = quoted {
        return Ok(FilterScalar::quoted(q));
    }
    let raw = take_while(1.., |_| true).parse_next(input)?;
    Ok(FilterScalar::unquoted(raw.trim()))
}

fn format_scalar_value(scalar: &FilterScalar, dialect: SqlDialect) -> String {
    if scalar.quoted {
        return dialect.quote_string(&scalar.value);
    }
    let val = scalar.value.as_str();
    if val.eq_ignore_ascii_case("true") || val.eq_ignore_ascii_case("false") {
        let is_true = val.eq_ignore_ascii_case("true");
        return dialect.bool_literal(is_true).into();
    }
    if val.parse::<i64>().is_ok() || val.parse::<f64>().is_ok_and(f64::is_finite) {
        return val.to_string();
    }
    dialect.quote_string(val)
}

pub fn escape_like_pattern_for_dialect(val: &str, dialect: SqlDialect) -> String {
    let escaped = val
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    if dialect == SqlDialect::Mssql {
        escaped.replace('[', "\\[")
    } else {
        escaped
    }
}

/// Builds a safe, dialect-quoted `LIKE` / `ILIKE` substring pattern literal
/// (`'%escaped%'` plus any required `ESCAPE '\'` clause).
pub fn build_like_pattern(dialect: SqlDialect, needle: &str) -> String {
    let escaped = escape_like_pattern_for_dialect(needle, dialect);
    let wrapped = format!("%{escaped}%");
    let quoted = if dialect == SqlDialect::Mssql {
        format!("N{}", dialect.quote_string(&wrapped))
    } else {
        dialect.quote_string(&wrapped)
    };
    format!("{quoted}{}", dialect.like_escape_clause())
}

/// Builds a safe case-insensitive substring predicate for global search across columns.
pub fn build_search_like_predicate(dialect: SqlDialect, quoted_col: &str, needle: &str) -> String {
    match dialect {
        SqlDialect::Postgres => {
            let pat = build_like_pattern(dialect, needle);
            format!("CAST({quoted_col} AS TEXT) ILIKE {pat}")
        }
        SqlDialect::MySql => {
            let lower_needle = needle.to_lowercase();
            let pat = build_like_pattern(dialect, &lower_needle);
            format!("LOWER(CAST({quoted_col} AS CHAR)) LIKE {pat}")
        }
        SqlDialect::Mssql => {
            let lower_needle = needle.to_lowercase();
            let pat = build_like_pattern(dialect, &lower_needle);
            format!("LOWER(CAST({quoted_col} AS NVARCHAR(MAX))) LIKE {pat}")
        }
        SqlDialect::Oracle => {
            let upper_needle = needle.to_uppercase();
            let pat = build_like_pattern(dialect, &upper_needle);
            format!("UPPER(TO_CHAR({quoted_col})) LIKE {pat}")
        }
        SqlDialect::Sqlite | SqlDialect::DuckDb | SqlDialect::ClickHouse => {
            let lower_needle = needle.to_lowercase();
            let pat = build_like_pattern(dialect, &lower_needle);
            format!("LOWER(CAST({quoted_col} AS TEXT)) LIKE {pat}")
        }
    }
}

/// Compiles a `FilterExpr` AST into a safe SQL predicate for `column`.
pub fn compile_filter_expr(column: &str, expr: &FilterExpr, dialect: SqlDialect) -> String {
    let col = dialect.quote_ident(column);
    let like_col = match dialect {
        SqlDialect::Postgres => format!("CAST({col} AS TEXT)"),
        _ if dialect.needs_upper_for_ilike() => format!("UPPER({col})"),
        _ => col.clone(),
    };
    let like_op = dialect.ilike_op();
    // Case-insensitive pattern literal (+ ESCAPE clause where the engine needs one).
    let like_pat = |pattern: String| {
        let pattern = if dialect.needs_upper_for_ilike() {
            pattern.to_uppercase()
        } else {
            pattern
        };
        format!(
            "{}{}",
            dialect.quote_string(&pattern),
            dialect.like_escape_clause()
        )
    };

    match expr {
        FilterExpr::IsNull => format!("{col} IS NULL"),
        FilterExpr::IsNotNull => format!("{col} IS NOT NULL"),
        FilterExpr::Eq(v) => format!("{col} = {}", format_scalar_value(v, dialect)),
        FilterExpr::Neq(v) => format!("{col} <> {}", format_scalar_value(v, dialect)),
        FilterExpr::Gt(v) => format!("{col} > {}", format_scalar_value(v, dialect)),
        FilterExpr::Gte(v) => format!("{col} >= {}", format_scalar_value(v, dialect)),
        FilterExpr::Lt(v) => format!("{col} < {}", format_scalar_value(v, dialect)),
        FilterExpr::Lte(v) => format!("{col} <= {}", format_scalar_value(v, dialect)),
        FilterExpr::Contains(v) => format!(
            "{like_col} {like_op} {}",
            like_pat(format!("%{}%", escape_like_pattern_for_dialect(v, dialect)))
        ),
        FilterExpr::NotContains(v) => format!(
            "{like_col} NOT {like_op} {}",
            like_pat(format!("%{}%", escape_like_pattern_for_dialect(v, dialect)))
        ),
        FilterExpr::StartsWith(v) => format!(
            "{like_col} {like_op} {}",
            like_pat(format!("{}%", escape_like_pattern_for_dialect(v, dialect)))
        ),
        FilterExpr::EndsWith(v) => format!(
            "{like_col} {like_op} {}",
            like_pat(format!("%{}", escape_like_pattern_for_dialect(v, dialect)))
        ),
        FilterExpr::In(vals) => {
            let formatted: Vec<String> = vals
                .iter()
                .map(|v| format_scalar_value(v, dialect))
                .collect();
            format!("{col} IN ({})", formatted.join(", "))
        }
        FilterExpr::NotIn(vals) => {
            let formatted: Vec<String> = vals
                .iter()
                .map(|v| format_scalar_value(v, dialect))
                .collect();
            format!("{col} NOT IN ({})", formatted.join(", "))
        }
        FilterExpr::Between(a, b) => format!(
            "{col} BETWEEN {} AND {}",
            format_scalar_value(a, dialect),
            format_scalar_value(b, dialect)
        ),
    }
}

/// Compiles all column filters into a single SQL `WHERE` predicate (without the `WHERE` keyword).
pub fn build_where_clause(
    filters: &[ColumnFilter],
    dialect: SqlDialect,
) -> DbResult<Option<String>> {
    let mut clauses = Vec::new();
    for filter in filters {
        let trimmed = filter.expression.trim();
        if trimmed.is_empty() {
            continue;
        }
        let expr = parse_filter_expression(trimmed)?;
        clauses.push(compile_filter_expr(&filter.column, &expr, dialect));
    }

    if clauses.is_empty() {
        Ok(None)
    } else {
        Ok(Some(clauses.join(" AND ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_excel_like_filters() {
        assert_eq!(
            parse_filter_expression("=42").unwrap(),
            FilterExpr::Eq(FilterScalar::unquoted("42"))
        );
        assert_eq!(
            parse_filter_expression("='42'").unwrap(),
            FilterExpr::Eq(FilterScalar::quoted("42"))
        );
        assert_eq!(
            parse_filter_expression(">100").unwrap(),
            FilterExpr::Gt(FilterScalar::unquoted("100"))
        );
        assert_eq!(
            parse_filter_expression("~alice").unwrap(),
            FilterExpr::Contains("alice".into())
        );
        assert_eq!(parse_filter_expression("NULL").unwrap(), FilterExpr::IsNull);
        assert_eq!(
            parse_filter_expression("NOT NULL").unwrap(),
            FilterExpr::IsNotNull
        );
        assert_eq!(
            parse_filter_expression("IN (1, 2, 'three')").unwrap(),
            FilterExpr::In(vec![
                FilterScalar::unquoted("1"),
                FilterScalar::unquoted("2"),
                FilterScalar::quoted("three"),
            ])
        );
        assert_eq!(
            parse_filter_expression("BETWEEN 10 AND 20").unwrap(),
            FilterExpr::Between(FilterScalar::unquoted("10"), FilterScalar::unquoted("20"))
        );
    }

    #[test]
    fn search_like_predicate_blocks_mysql_backslash_sqli_and_escapes_wildcards() {
        let pred = build_search_like_predicate(SqlDialect::MySql, "`name`", r"\' OR 1=1 --");
        // LIKE escaping doubles `\` -> `\\`, and MySQL string quoting doubles each `\` again -> `\\\\`.
        assert!(pred.contains(r"'%\\\\'' or 1=1 --%'"), "got: {pred}");

        let wild = build_search_like_predicate(SqlDialect::Sqlite, "\"code\"", "100%_test");
        assert_eq!(
            wild,
            r#"LOWER(CAST("code" AS TEXT)) LIKE '%100\%\_test%' ESCAPE '\'"#
        );

        let mssql = build_search_like_predicate(SqlDialect::Mssql, "[name]", "a[b]%");
        assert_eq!(
            mssql,
            r#"LOWER(CAST([name] AS NVARCHAR(MAX))) LIKE N'%a\[b]\%%' ESCAPE '\'"#
        );
    }

    #[test]
    fn quotes_non_finite_floats_and_preserves_quoted_scalars() {
        let filters = vec![
            ColumnFilter {
                column: "label".into(),
                expression: "=NaN".into(),
            },
            ColumnFilter {
                column: "code".into(),
                expression: "='42'".into(),
            },
            ColumnFilter {
                column: "flag".into(),
                expression: "='true'".into(),
            },
        ];
        let sql = build_where_clause(&filters, SqlDialect::Postgres)
            .unwrap()
            .unwrap();
        assert_eq!(
            sql,
            "\"label\" = 'NaN' AND \"code\" = '42' AND \"flag\" = 'true'"
        );
    }

    #[test]
    fn compiles_safe_where_clause() {
        let filters = vec![
            ColumnFilter {
                column: "age".into(),
                expression: ">=18".into(),
            },
            ColumnFilter {
                column: "email".into(),
                expression: "~O'Reilly".into(),
            },
        ];
        let sql = build_where_clause(&filters, SqlDialect::Postgres)
            .unwrap()
            .unwrap();
        assert_eq!(
            sql,
            "\"age\" >= 18 AND CAST(\"email\" AS TEXT) ILIKE '%O''Reilly%'"
        );
    }
}
