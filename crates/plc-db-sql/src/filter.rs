use crate::dialect::SqlDialect;
use plc_db_core::{ColumnFilter, DbError, DbResult};
use winnow::ascii::{caseless, multispace0, multispace1};
use winnow::combinator::{alt, delimited, opt, preceded, separated};
use winnow::prelude::*;
use winnow::token::take_while;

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
pub enum FilterExpr {
    IsNull,
    IsNotNull,
    Eq(String),
    Neq(String),
    Gt(String),
    Gte(String),
    Lt(String),
    Lte(String),
    Contains(String),
    NotContains(String),
    StartsWith(String),
    EndsWith(String),
    In(Vec<String>),
    NotIn(Vec<String>),
    Between(String, String),
}

/// Parses an Excel-like filter expression into a `FilterExpr` AST using `winnow`.
pub fn parse_filter_expression(input: &str) -> DbResult<FilterExpr> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidFilter("Filter expression is empty".into()));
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

fn parse_expr(input: &mut &str) -> PResult<FilterExpr> {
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

fn parse_null(input: &mut &str) -> PResult<FilterExpr> {
    (caseless("NULL"), multispace0)
        .value(FilterExpr::IsNull)
        .parse_next(input)
}

fn parse_not_null(input: &mut &str) -> PResult<FilterExpr> {
    (caseless("NOT"), multispace1, caseless("NULL"), multispace0)
        .value(FilterExpr::IsNotNull)
        .parse_next(input)
}

fn parse_in(input: &mut &str) -> PResult<FilterExpr> {
    let items = preceded(
        (caseless("IN"), multispace0),
        delimited(
            ('(', multispace0),
            separated(1.., parse_list_item, (multispace0, ',', multispace0)),
            (multispace0, ')'),
        ),
    )
    .parse_next(input)?;
    Ok(FilterExpr::In(items))
}

fn parse_not_in(input: &mut &str) -> PResult<FilterExpr> {
    let items = preceded(
        (caseless("NOT"), multispace1, caseless("IN"), multispace0),
        delimited(
            ('(', multispace0),
            separated(1.., parse_list_item, (multispace0, ',', multispace0)),
            (multispace0, ')'),
        ),
    )
    .parse_next(input)?;
    Ok(FilterExpr::NotIn(items))
}

fn parse_between(input: &mut &str) -> PResult<FilterExpr> {
    let (_, _, low, _, _, _, high) = (
        caseless("BETWEEN"),
        multispace1,
        parse_token_value,
        multispace1,
        caseless("AND"),
        multispace1,
        parse_token_value,
    )
        .parse_next(input)?;
    Ok(FilterExpr::Between(low, high))
}

fn parse_contains(input: &mut &str) -> PResult<FilterExpr> {
    let (_, _, val) = ('~', multispace0, parse_rest_value).parse_next(input)?;
    Ok(FilterExpr::Contains(val))
}

fn parse_not_contains(input: &mut &str) -> PResult<FilterExpr> {
    let (_, _, val) = ("!~", multispace0, parse_rest_value).parse_next(input)?;
    Ok(FilterExpr::NotContains(val))
}

fn parse_starts_with(input: &mut &str) -> PResult<FilterExpr> {
    let (_, val) = ('^', parse_rest_value).parse_next(input)?;
    Ok(FilterExpr::StartsWith(val))
}

fn parse_comparison(input: &mut &str) -> PResult<FilterExpr> {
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

fn parse_list_item(input: &mut &str) -> PResult<String> {
    alt((
        delimited('\'', take_while(0.., |c| c != '\''), '\'').map(str::to_string),
        delimited('"', take_while(0.., |c| c != '"'), '"').map(str::to_string),
        take_while(1.., |c: char| c != ',' && c != ')').map(|s: &str| s.trim().to_string()),
    ))
    .parse_next(input)
}

fn parse_token_value(input: &mut &str) -> PResult<String> {
    alt((
        delimited('\'', take_while(0.., |c| c != '\''), '\'').map(str::to_string),
        take_while(1.., |c: char| !c.is_whitespace()).map(str::to_string),
    ))
    .parse_next(input)
}

fn parse_rest_value(input: &mut &str) -> PResult<String> {
    let quoted = opt(delimited('\'', take_while(0.., |c| c != '\''), '\'')).parse_next(input)?;
    if let Some(q) = quoted {
        return Ok(q.to_string());
    }
    let raw = take_while(1.., |_| true).parse_next(input)?;
    Ok(raw.trim().to_string())
}

fn format_scalar_value(val: &str, dialect: SqlDialect) -> String {
    if val.eq_ignore_ascii_case("true") || val.eq_ignore_ascii_case("false") {
        let is_true = val.eq_ignore_ascii_case("true");
        return match dialect {
            SqlDialect::Mssql | SqlDialect::Sqlite => if is_true { "1" } else { "0" }.into(),
            _ => if is_true { "TRUE" } else { "FALSE" }.into(),
        };
    }
    if val.parse::<i64>().is_ok() || val.parse::<f64>().is_ok() {
        return val.to_string();
    }
    dialect.quote_string(val)
}

fn escape_like_pattern(val: &str) -> String {
    val.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Compiles a `FilterExpr` AST into a safe SQL predicate for `column`.
pub fn compile_filter_expr(column: &str, expr: &FilterExpr, dialect: SqlDialect) -> String {
    let col = dialect.quote_ident(column);
    let like_col = match dialect {
        SqlDialect::Postgres => format!("CAST({col} AS TEXT)"),
        _ => col.clone(),
    };
    let like_op = dialect.ilike_op();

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
            dialect.quote_string(&format!("%{}%", escape_like_pattern(v)))
        ),
        FilterExpr::NotContains(v) => format!(
            "{like_col} NOT {like_op} {}",
            dialect.quote_string(&format!("%{}%", escape_like_pattern(v)))
        ),
        FilterExpr::StartsWith(v) => format!(
            "{like_col} {like_op} {}",
            dialect.quote_string(&format!("{}%", escape_like_pattern(v)))
        ),
        FilterExpr::EndsWith(v) => format!(
            "{like_col} {like_op} {}",
            dialect.quote_string(&format!("%{}", escape_like_pattern(v)))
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
        assert_eq!(parse_filter_expression("=42").unwrap(), FilterExpr::Eq("42".into()));
        assert_eq!(parse_filter_expression(">100").unwrap(), FilterExpr::Gt("100".into()));
        assert_eq!(parse_filter_expression("~alice").unwrap(), FilterExpr::Contains("alice".into()));
        assert_eq!(parse_filter_expression("NULL").unwrap(), FilterExpr::IsNull);
        assert_eq!(parse_filter_expression("NOT NULL").unwrap(), FilterExpr::IsNotNull);
        assert_eq!(
            parse_filter_expression("IN (1, 2, 'three')").unwrap(),
            FilterExpr::In(vec!["1".into(), "2".into(), "three".into()])
        );
        assert_eq!(
            parse_filter_expression("BETWEEN 10 AND 20").unwrap(),
            FilterExpr::Between("10".into(), "20".into())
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
