use crate::dialect::SqlDialect;
use plc_db_core::{
    ChangesetPlan, ChangesetPreview, CheckedStatement, ColumnDef, ColumnSort, CreateTableSpec,
    DbError, DbResult, DbValue, HiddenRowIdKind, KeysetCursor, RowIdentityMode, RowLocator,
    SortDirection, TableAlterOp, TableAlterSpec, TableChangeSet, TableStructure,
};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Builds a paginated `SELECT` query with optional `WHERE`, keyset cursor (U-11),
/// and `ORDER BY` clauses.
pub fn build_select_page_sql(
    schema: Option<&str>,
    table: &str,
    where_clause: Option<&str>,
    sorts: &[ColumnSort],
    limit: u32,
    offset: u64,
    dialect: SqlDialect,
) -> String {
    build_select_page_sql_with_keyset(
        schema,
        table,
        where_clause,
        sorts,
        limit,
        offset,
        None,
        dialect,
    )
}

/// Builds a paginated `SELECT` query using keyset pagination (`WHERE (pk) > (:last) LIMIT n`)
/// when a `KeysetCursor` is provided, falling back to `OFFSET` otherwise (U-11).
#[allow(clippy::too_many_arguments)]
pub fn build_select_page_sql_with_keyset(
    schema: Option<&str>,
    table: &str,
    where_clause: Option<&str>,
    sorts: &[ColumnSort],
    limit: u32,
    offset: u64,
    keyset: Option<&KeysetCursor>,
    dialect: SqlDialect,
) -> String {
    let target = dialect.quote_table(schema, table);
    let mut sql = format!("SELECT * FROM {target}");

    let mut predicates: Vec<String> = Vec::new();
    if let Some(w) = where_clause.filter(|s| !s.trim().is_empty()) {
        predicates.push(format!("({w})"));
    }

    let use_keyset = keyset
        .filter(|k| !k.columns.is_empty() && k.columns.len() == k.values.len())
        .and_then(|k| build_keyset_predicate(k, dialect));
    if let Some(ks_pred) = &use_keyset {
        predicates.push(format!("({ks_pred})"));
    }

    if !predicates.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&predicates.join(" AND "));
    }

    let order_by = build_order_by_clause(sorts, dialect);
    if let Some(order) = &order_by {
        sql.push_str(" ORDER BY ");
        sql.push_str(order);
    }

    let effective_offset = if use_keyset.is_some() { 0 } else { offset };

    match dialect {
        SqlDialect::Mssql => {
            if order_by.is_none() {
                sql.push_str(" ORDER BY (SELECT NULL)");
            }
            sql.push_str(&format!(
                " OFFSET {effective_offset} ROWS FETCH NEXT {limit} ROWS ONLY"
            ));
        }
        // Oracle 12c+ row limiting clause (no ORDER BY required, unlike MSSQL).
        SqlDialect::Oracle => {
            if effective_offset == 0 {
                sql.push_str(&format!(" FETCH FIRST {limit} ROWS ONLY"));
            } else {
                sql.push_str(&format!(
                    " OFFSET {effective_offset} ROWS FETCH NEXT {limit} ROWS ONLY"
                ));
            }
        }
        _ => {
            if effective_offset == 0 {
                sql.push_str(&format!(" LIMIT {limit}"));
            } else {
                sql.push_str(&format!(" LIMIT {limit} OFFSET {effective_offset}"));
            }
        }
    }

    sql
}

/// Oracle grid page with bind variables (`:1`, `:2`, … in textual order) for the
/// row-limiting clause and for integer / text keyset values.
///
/// Every page of a table then shares ONE SQL text (per filter / sort), so Oracle
/// soft-parses it and the client statement cache reuses the open cursor, instead
/// of a hard parse + a new server cursor for every `OFFSET n` literal.
/// Returns the SQL and the bind values in placeholder order.
#[allow(clippy::too_many_arguments)]
pub fn build_oracle_select_page_sql_bound(
    schema: Option<&str>,
    table: &str,
    where_clause: Option<&str>,
    sorts: &[ColumnSort],
    limit: u32,
    offset: u64,
    keyset: Option<&KeysetCursor>,
) -> (String, Vec<DbValue>) {
    let dialect = SqlDialect::Oracle;
    let mut binds: Vec<DbValue> = Vec::new();
    let mut bind = |v: &DbValue| -> String {
        match v {
            DbValue::Int64(s) if s.parse::<i64>().is_ok() => {}
            DbValue::Text(_) | DbValue::Uuid(_) => {}
            // Dates / decimals / … keep the NLS-independent literal form.
            other => return dialect.format_literal(other),
        }
        binds.push(v.clone());
        format!(":{}", binds.len())
    };

    let mut sql = format!("SELECT * FROM {}", dialect.quote_table(schema, table));
    let mut predicates: Vec<String> = Vec::new();
    if let Some(w) = where_clause.filter(|s| !s.trim().is_empty()) {
        predicates.push(format!("({w})"));
    }

    let keyset = keyset.filter(|k| {
        !k.columns.is_empty()
            && k.columns.len() == k.values.len()
            && !k.values.iter().any(DbValue::is_null)
    });
    if let Some(cursor) = keyset {
        let op = match cursor.direction {
            SortDirection::Asc => ">",
            SortDirection::Desc => "<",
        };
        // Lexicographical expansion (no tuple comparison in Oracle).
        let mut branches = Vec::with_capacity(cursor.columns.len());
        for i in 0..cursor.columns.len() {
            let mut conj = Vec::with_capacity(i + 1);
            for j in 0..i {
                let col = dialect.quote_ident(&cursor.columns[j]);
                conj.push(format!("{col} = {}", bind(&cursor.values[j])));
            }
            let col = dialect.quote_ident(&cursor.columns[i]);
            conj.push(format!("{col} {op} {}", bind(&cursor.values[i])));
            branches.push(format!("({})", conj.join(" AND ")));
        }
        predicates.push(format!("({})", branches.join(" OR ")));
    }

    if !predicates.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&predicates.join(" AND "));
    }
    if let Some(order) = build_order_by_clause(sorts, dialect) {
        sql.push_str(" ORDER BY ");
        sql.push_str(&order);
    }
    let effective_offset = if keyset.is_some() { 0 } else { offset };
    binds.push(DbValue::uint64(effective_offset));
    binds.push(DbValue::uint64(u64::from(limit)));
    sql.push_str(&format!(
        " OFFSET :{} ROWS FETCH NEXT :{} ROWS ONLY",
        binds.len() - 1,
        binds.len()
    ));
    (sql, binds)
}

/// Rewrites a grid page query built by [`build_select_page_sql_with_keyset`] or
/// [`build_oracle_select_page_sql_bound`] so that it also returns the physical
/// row id as its LAST column (U2-06). The driver pops that column into
/// `QueryResult::row_locators`, so the user's columns are untouched.
/// Returns `None` if the SQL does not have the expected `SELECT * FROM <table>` head.
pub fn select_page_with_row_id(
    page_sql: &str,
    schema: Option<&str>,
    table: &str,
    kind: &HiddenRowIdKind,
) -> Option<String> {
    let dialect = match kind {
        HiddenRowIdKind::SqliteRowid { .. } => SqlDialect::Sqlite,
        HiddenRowIdKind::PgCtid => SqlDialect::Postgres,
        HiddenRowIdKind::OracleRowid => SqlDialect::Oracle,
        HiddenRowIdKind::DuckDbRowid => SqlDialect::DuckDb,
    };
    let target = dialect.quote_table(schema, table);
    let rest = page_sql.strip_prefix(&format!("SELECT * FROM {target}"))?;
    let head = match kind {
        // Only the three documented aliases are ever emitted.
        HiddenRowIdKind::SqliteRowid { alias } => {
            let alias = ["_rowid_", "rowid", "oid"]
                .into_iter()
                .find(|a| alias.eq_ignore_ascii_case(a))?;
            format!("SELECT *, {alias} FROM {target}")
        }
        HiddenRowIdKind::PgCtid => {
            format!("SELECT *, tableoid::oid::text || ':' || ctid::text FROM {target}")
        }
        // Oracle requires a table alias when `.*` is combined with another column.
        HiddenRowIdKind::OracleRowid => {
            format!("SELECT t.*, ROWIDTOCHAR(t.ROWID) FROM {target} t")
        }
        HiddenRowIdKind::DuckDbRowid => format!("SELECT *, rowid FROM {target}"),
    };
    Some(format!("{head}{rest}"))
}

fn build_keyset_predicate(cursor: &KeysetCursor, dialect: SqlDialect) -> Option<String> {
    if cursor.columns.is_empty() || cursor.columns.len() != cursor.values.len() {
        return None;
    }
    let op = match cursor.direction {
        SortDirection::Asc => ">",
        SortDirection::Desc => "<",
    };

    // Single-column fast path
    if cursor.columns.len() == 1 {
        let col = dialect.quote_ident(&cursor.columns[0]);
        let val = &cursor.values[0];
        if val.is_null() {
            return None;
        }
        return Some(format!("{col} {op} {}", dialect.format_literal(val)));
    }

    // Tuple comparison supported natively in Postgres, MySQL, SQLite, DuckDB
    // (MSSQL and Oracle need the lexicographical expansion below).
    if !matches!(dialect, SqlDialect::Mssql | SqlDialect::Oracle) {
        if cursor.values.iter().any(DbValue::is_null) {
            return None;
        }
        let cols: Vec<String> = cursor
            .columns
            .iter()
            .map(|c| dialect.quote_ident(c))
            .collect();
        let vals: Vec<String> = cursor
            .values
            .iter()
            .map(|v| dialect.format_literal(v))
            .collect();
        return Some(format!("({}) {op} ({})", cols.join(", "), vals.join(", ")));
    }

    // MSSQL / Oracle lexicographical expansion: (c1 > v1) OR (c1 = v1 AND c2 > v2) ...
    if cursor.values.iter().any(DbValue::is_null) {
        return None;
    }
    let mut branches = Vec::with_capacity(cursor.columns.len());
    for i in 0..cursor.columns.len() {
        let mut conj = Vec::with_capacity(i + 1);
        for j in 0..i {
            conj.push(format!(
                "{} = {}",
                dialect.quote_ident(&cursor.columns[j]),
                dialect.format_literal(&cursor.values[j])
            ));
        }
        conj.push(format!(
            "{} {op} {}",
            dialect.quote_ident(&cursor.columns[i]),
            dialect.format_literal(&cursor.values[i])
        ));
        branches.push(format!("({})", conj.join(" AND ")));
    }
    Some(branches.join(" OR "))
}

pub fn build_count_sql(
    schema: Option<&str>,
    table: &str,
    where_clause: Option<&str>,
    dialect: SqlDialect,
) -> String {
    let target = dialect.quote_table(schema, table);
    match where_clause.filter(|s| !s.trim().is_empty()) {
        Some(w) => format!("SELECT COUNT(*) FROM {target} WHERE {w}"),
        None => format!("SELECT COUNT(*) FROM {target}"),
    }
}

/// Builds a fast catalog-based estimated row count query (U-07).
/// Returns `None` for engines that do not maintain catalog row estimates.
pub fn build_estimated_count_sql(
    schema: Option<&str>,
    table: &str,
    dialect: SqlDialect,
) -> Option<String> {
    let tbl_lit = dialect.quote_string(table);
    match dialect {
        SqlDialect::Postgres => {
            let sch_lit = dialect.quote_string(schema.unwrap_or("public"));
            Some(format!(
                "SELECT CASE WHEN c.reltuples < 0 THEN -1::bigint ELSE c.reltuples::bigint END \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = {sch_lit} AND c.relname = {tbl_lit} LIMIT 1"
            ))
        }
        SqlDialect::MySql => {
            if let Some(s) = schema.filter(|s| !s.is_empty()) {
                let sch_lit = dialect.quote_string(s);
                Some(format!(
                    "SELECT COALESCE(TABLE_ROWS, -1) FROM information_schema.TABLES \
                     WHERE TABLE_SCHEMA = {sch_lit} AND TABLE_NAME = {tbl_lit} LIMIT 1"
                ))
            } else {
                Some(format!(
                    "SELECT COALESCE(TABLE_ROWS, -1) FROM information_schema.TABLES \
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = {tbl_lit} LIMIT 1"
                ))
            }
        }
        // `sys.partitions` only needs metadata visibility (`sys.dm_db_partition_stats`
        // requires VIEW DATABASE STATE and silently fell back to an exact COUNT).
        // QUOTENAME keeps names containing dots / brackets resolvable by OBJECT_ID.
        SqlDialect::Mssql => {
            let sch_lit = format!(
                "N{}",
                dialect.quote_string(schema.filter(|s| !s.is_empty()).unwrap_or("dbo"))
            );
            let tbl_lit = format!("N{tbl_lit}");
            Some(format!(
                "SELECT CAST(SUM(p.rows) AS BIGINT) FROM sys.partitions p \
                 WHERE p.object_id = OBJECT_ID(QUOTENAME({sch_lit}) + N'.' + QUOTENAME({tbl_lit})) \
                 AND p.index_id IN (0, 1)"
            ))
        }
        // Optimizer statistics (NULL until the table has been analyzed -> -1).
        SqlDialect::Oracle => {
            let owner = match schema.filter(|s| !s.is_empty()) {
                Some(s) => dialect.quote_string(s),
                None => "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')".into(),
            };
            Some(format!(
                "SELECT NVL(MAX(NUM_ROWS), -1) FROM ALL_TABLES \
                 WHERE OWNER = {owner} AND TABLE_NAME = {tbl_lit}"
            ))
        }
        _ => None,
    }
}

pub fn build_order_by_clause(sorts: &[ColumnSort], dialect: SqlDialect) -> Option<String> {
    if sorts.is_empty() {
        return None;
    }
    let parts: Vec<String> = sorts
        .iter()
        .map(|s| {
            let dir = match s.direction {
                SortDirection::Asc => "ASC",
                SortDirection::Desc => "DESC",
            };
            format!("{} {dir}", dialect.quote_ident(&s.column))
        })
        .collect();
    Some(parts.join(", "))
}

/// Builds a single `INSERT INTO ... VALUES (...)` statement.
pub fn build_insert_sql(
    schema: Option<&str>,
    table: &str,
    columns: &[String],
    values: &[DbValue],
    dialect: SqlDialect,
) -> String {
    let target = dialect.quote_table(schema, table);
    let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
    let vals: Vec<String> = values.iter().map(|v| dialect.format_literal(v)).collect();
    format!(
        "INSERT INTO {target} ({}) VALUES ({})",
        cols.join(", "),
        vals.join(", ")
    )
}

/// Generates dialect-accurate SQL statements (`INSERT`, `UPDATE`, `DELETE`)
/// for a `TableChangeSet` (string form of [`build_changeset_plan`]).
pub fn build_changeset_preview(
    changeset: &TableChangeSet,
    dialect: SqlDialect,
) -> DbResult<ChangesetPreview> {
    let plan = build_changeset_plan(changeset, dialect)?;
    let statements: Vec<String> = plan.statements.into_iter().map(|s| s.sql).collect();
    let full_script = statements
        .iter()
        .map(|s| format!("{s};"))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(ChangesetPreview {
        statements,
        full_script,
        warnings: plan.warnings,
    })
}

/// Number of `AllColumns` statements above which the preview warns that each
/// statement scans the table.
const FULL_SCAN_WARNING_STATEMENTS: usize = 50;

/// Builds the checked statements of a changeset (U2-03 / U2-04): every `UPDATE` /
/// `DELETE` carries `expected_rows` (default 1) so the driver rolls the whole
/// batch back when a statement matches 0 or several rows. The `WHERE` clause
/// follows the changeset's [`RowIdentityMode`].
pub fn build_changeset_plan(
    changeset: &TableChangeSet,
    dialect: SqlDialect,
) -> DbResult<ChangesetPlan> {
    if changeset.is_empty() {
        return Ok(ChangesetPlan::default());
    }

    let mode = changeset.identity_mode;
    let has_row_edits = !changeset.updates.is_empty() || !changeset.deletes.is_empty();
    if has_row_edits {
        match mode {
            RowIdentityMode::ReadOnly => {
                return Err(DbError::InvalidChangeset(
                    "Views and read-only objects cannot be edited inline.".into(),
                ));
            }
            RowIdentityMode::PrimaryKey
            | RowIdentityMode::UniqueKey
            | RowIdentityMode::VirtualKey
                if changeset.primary_key_columns.is_empty() =>
            {
                return Err(DbError::InvalidChangeset(format!(
                    "Table '{}' has no key columns; inline UPDATE/DELETE is blocked for safety.",
                    changeset.table
                )));
            }
            _ => {}
        }
    }

    let mut warnings = Vec::new();
    let mut skipped_columns: BTreeSet<String> = BTreeSet::new();
    let mut statements: Vec<CheckedStatement> = Vec::new();
    // Rows whose statements are textually identical (exact duplicates edited the
    // same way) become ONE statement expecting N rows: sql -> (index, count, explicit).
    let mut merged: HashMap<String, (usize, u64, Option<u64>)> = HashMap::new();
    let target = dialect.quote_table(changeset.schema.as_deref(), &changeset.table);
    let ctx = RowWhereContext {
        mode,
        column_types: &changeset.column_types,
        dialect,
    };

    let mut push_checked = |sql: String,
                            row_key: &Option<String>,
                            explicit: Option<u64>,
                            statements: &mut Vec<CheckedStatement>| {
        if let Some((idx, count, max_explicit)) = merged.get_mut(&sql) {
            *count += 1;
            *max_explicit = (*max_explicit).max(explicit);
            let expected = (*count).max(max_explicit.unwrap_or(0));
            statements[*idx].expected_rows = Some(expected);
            return;
        }
        merged.insert(sql.clone(), (statements.len(), 1, explicit));
        statements.push(CheckedStatement {
            sql,
            expected_rows: Some(explicit.unwrap_or(1).max(1)),
            row_key: row_key.clone(),
        });
    };

    // 1. Deletes
    for del in &changeset.deletes {
        let row_where = build_row_where(&ctx, &del.primary_key, del.row_locator.as_ref())?;
        skipped_columns.extend(row_where.skipped);
        push_checked(
            format!("DELETE FROM {target} WHERE {}", row_where.sql),
            &del.row_key,
            del.expected_rows,
            &mut statements,
        );
    }

    // 2. Updates
    for upd in &changeset.updates {
        if upd.changes.is_empty() {
            continue;
        }
        if let Some((col, _)) = upd
            .changes
            .iter()
            .find(|(_, val)| matches!(val, DbValue::Truncated { .. }))
        {
            return Err(DbError::InvalidChangeset(format!(
                "Cannot update column '{col}' with a truncated preview value; fetch the full cell first."
            )));
        }
        let row_where = build_row_where(&ctx, &upd.primary_key, upd.row_locator.as_ref())?;
        skipped_columns.extend(row_where.skipped);
        let sets: Vec<String> = upd
            .changes
            .iter()
            .map(|(col, val)| {
                format!(
                    "{} = {}",
                    dialect.quote_ident(col),
                    dialect.format_literal(val)
                )
            })
            .collect();
        push_checked(
            format!(
                "UPDATE {target} SET {} WHERE {}",
                sets.join(", "),
                row_where.sql
            ),
            &upd.row_key,
            upd.expected_rows,
            &mut statements,
        );
    }

    let row_statements = statements.len();

    // 3. Inserts (unchecked)
    for ins in &changeset.inserts {
        if ins.values.is_empty() {
            warnings.push(format!(
                "Skipping empty inserted row '{}'",
                ins.client_row_id
            ));
            continue;
        }
        if let Some((col, _)) = ins
            .values
            .iter()
            .find(|(_, val)| matches!(val, DbValue::Truncated { .. }))
        {
            return Err(DbError::InvalidChangeset(format!(
                "Cannot insert column '{col}' with a truncated preview value."
            )));
        }
        let cols: Vec<String> = ins.values.keys().cloned().collect();
        let vals: Vec<DbValue> = ins.values.values().cloned().collect();
        statements.push(CheckedStatement::unchecked(build_insert_sql(
            changeset.schema.as_deref(),
            &changeset.table,
            &cols,
            &vals,
            dialect,
        )));
    }

    if row_statements > 0 {
        match mode {
            RowIdentityMode::UniqueKey => warnings.push(format!(
                "No Primary Key: rows are identified by the unique key ({}).",
                changeset.primary_key_columns.join(", ")
            )),
            RowIdentityMode::VirtualKey => warnings.push(format!(
                "Rows are identified by the virtual key ({}); each statement must match \
                 exactly 1 row or the transaction is rolled back.",
                changeset.primary_key_columns.join(", ")
            )),
            RowIdentityMode::HiddenRowId => warnings.push(
                "No Primary Key: rows are identified by the system row ID plus their original \
                 values."
                    .into(),
            ),
            RowIdentityMode::AllColumns => {
                warnings.push(
                    "No Primary Key: each statement matches the row's original values and is \
                     rolled back unless exactly the expected number of rows match."
                        .into(),
                );
                if row_statements > FULL_SCAN_WARNING_STATEMENTS {
                    warnings.push(format!(
                        "{row_statements} statements identify rows by value; each may scan the \
                         whole table."
                    ));
                }
            }
            RowIdentityMode::PrimaryKey | RowIdentityMode::ReadOnly => {}
        }
        for stmt in statements.iter().take(row_statements) {
            if let Some(n) = stmt.expected_rows.filter(|n| *n > 1) {
                warnings.push(format!(
                    "One statement is expected to affect {n} identical rows: {}",
                    truncate_for_warning(&stmt.sql)
                ));
            }
        }
    }
    if !skipped_columns.is_empty() {
        warnings.push(format!(
            "Skipped {} non-comparable/truncated column(s) from WHERE: {}",
            skipped_columns.len(),
            skipped_columns.into_iter().collect::<Vec<_>>().join(", ")
        ));
    }

    Ok(ChangesetPlan {
        statements,
        warnings,
    })
}

/// `WHERE` predicate (without the keyword) locating the one row a Cell
/// Inspector read targets, following the same rules as changeset statements.
pub fn build_row_locator_where(locator: &RowLocator, dialect: SqlDialect) -> DbResult<String> {
    if locator.mode == RowIdentityMode::ReadOnly && locator.match_values.is_empty() {
        return Err(DbError::InvalidChangeset(
            "This row cannot be located: the object is read-only and has no key.".into(),
        ));
    }
    // A read-only object may still be read by its values (it cannot be written).
    let mode = match locator.mode {
        RowIdentityMode::ReadOnly => RowIdentityMode::AllColumns,
        other => other,
    };
    let ctx = RowWhereContext {
        mode,
        column_types: &locator.column_types,
        dialect,
    };
    build_row_where(&ctx, &locator.match_values, locator.row_locator.as_ref()).map(|w| w.sql)
}

fn truncate_for_warning(sql: &str) -> String {
    const MAX: usize = 160;
    if sql.chars().count() <= MAX {
        sql.to_string()
    } else {
        let mut s: String = sql.chars().take(MAX).collect();
        s.push('…');
        s
    }
}

struct RowWhereContext<'a> {
    mode: RowIdentityMode,
    column_types: &'a BTreeMap<String, String>,
    dialect: SqlDialect,
}

struct RowWhere {
    sql: String,
    /// Columns left out of the predicate because they cannot be compared safely.
    skipped: Vec<String>,
}

fn build_row_where(
    ctx: &RowWhereContext<'_>,
    match_values: &BTreeMap<String, DbValue>,
    row_locator: Option<&DbValue>,
) -> DbResult<RowWhere> {
    match ctx.mode {
        RowIdentityMode::ReadOnly => Err(DbError::InvalidChangeset(
            "Views and read-only objects cannot be edited inline.".into(),
        )),
        RowIdentityMode::PrimaryKey | RowIdentityMode::UniqueKey | RowIdentityMode::VirtualKey => {
            if let Some((col, _)) = match_values
                .iter()
                .find(|(_, v)| matches!(v, DbValue::Truncated { .. }))
            {
                return Err(DbError::InvalidChangeset(format!(
                    "Key column '{col}' holds a truncated value and cannot identify the row."
                )));
            }
            Ok(RowWhere {
                sql: build_pk_where(match_values, ctx.dialect)?,
                skipped: vec![],
            })
        }
        RowIdentityMode::HiddenRowId => {
            let locator = row_locator.ok_or_else(|| {
                DbError::InvalidChangeset("Missing system row ID for row identification".into())
            })?;
            let rowid_pred = hidden_rowid_predicate(locator, ctx.column_types, ctx.dialect)?;
            let (preds, skipped) = comparable_predicates(match_values, ctx);
            // Row ids are reused (SQLite hands out max+1 again, Postgres reuses
            // ctid slots after pruning): the original values are what turns a
            // reused id into "0 rows" instead of a hit on another row.
            if preds.is_empty() {
                return Err(DbError::InvalidChangeset(
                    "No comparable columns available to safely identify this row \
                     (the system row ID alone is not enough); pick a Virtual Key."
                        .into(),
                ));
            }
            let mut parts = Vec::with_capacity(preds.len() + 1);
            parts.push(rowid_pred);
            parts.extend(preds);
            Ok(RowWhere {
                sql: parts.join(" AND "),
                skipped,
            })
        }
        RowIdentityMode::AllColumns => {
            let (preds, skipped) = comparable_predicates(match_values, ctx);
            if preds.is_empty() {
                return Err(DbError::InvalidChangeset(
                    "No comparable columns available to safely identify this row".into(),
                ));
            }
            Ok(RowWhere {
                sql: preds.join(" AND "),
                skipped,
            })
        }
    }
}

/// Predicates `"col" = <original value>` / `"col" IS NULL` for every column whose
/// type and value round-trip safely through a SQL literal (allowlist).
fn comparable_predicates(
    match_values: &BTreeMap<String, DbValue>,
    ctx: &RowWhereContext<'_>,
) -> (Vec<String>, Vec<String>) {
    let mut preds = Vec::with_capacity(match_values.len());
    let mut skipped = Vec::new();
    for (col, val) in match_values {
        let col_type = ctx.column_types.get(col).map(String::as_str);
        if !is_comparable_for_where(col_type, val, ctx.dialect) {
            skipped.push(col.clone());
            continue;
        }
        let quoted = ctx.dialect.quote_ident(col);
        if val.is_null() {
            preds.push(format!("{quoted} IS NULL"));
        } else {
            preds.push(format!("{quoted} = {}", ctx.dialect.format_literal(val)));
        }
    }
    (preds, skipped)
}

/// Largest binary value still used in a value-based `WHERE`.
const MAX_COMPARABLE_BYTES: u64 = 1024;

/// Whether a column may appear in a `WHERE` built from its original value:
/// the declared type must be on the dialect's allowlist AND the value must be
/// complete and exactly representable as a literal. Unknown types are excluded.
/// `NULL` only needs a known column (`IS NULL` works for every type).
pub fn is_comparable_for_where(
    col_type: Option<&str>,
    value: &DbValue,
    dialect: SqlDialect,
) -> bool {
    let Some(col_type) = col_type else {
        return false;
    };
    match value {
        DbValue::Null => return true,
        DbValue::Truncated { .. } | DbValue::Float64(_) | DbValue::Array(_) => return false,
        DbValue::Bytes { byte_len, .. } if *byte_len > MAX_COMPARABLE_BYTES => return false,
        _ => {}
    }
    type_is_comparable(col_type, dialect)
}

/// Lower-cased type name without `(…)` arguments and MySQL sign modifiers:
/// `"VARCHAR(255)"` -> `"varchar"`, `"int(11) unsigned"` -> `"int"`,
/// `"timestamp(3) without time zone"` -> `"timestamp without time zone"`.
fn base_type_name(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    let mut stripped = String::with_capacity(lower.len());
    let mut depth = 0u32;
    for c in lower.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => stripped.push(c),
            _ => {}
        }
    }
    stripped
        .split_whitespace()
        .filter(|w| !matches!(*w, "unsigned" | "signed" | "zerofill"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Allowlist of declared types whose values round-trip exactly through
/// `format_literal` and compare with `=` (UPGRADE-2 U2-04). Temporal types
/// (except `date`), floating point, LOB, JSON (except Postgres `jsonb`), XML,
/// spatial and array types are deliberately left out.
fn type_is_comparable(raw_type: &str, dialect: SqlDialect) -> bool {
    let base = base_type_name(raw_type);
    let base = base.as_str();
    match dialect {
        SqlDialect::Postgres => matches!(
            base,
            "smallint"
                | "integer"
                | "int"
                | "bigint"
                | "int2"
                | "int4"
                | "int8"
                | "smallserial"
                | "serial"
                | "bigserial"
                | "numeric"
                | "decimal"
                | "boolean"
                | "bool"
                | "character varying"
                | "varchar"
                | "character"
                | "char"
                | "bpchar"
                | "text"
                | "citext"
                | "name"
                | "uuid"
                | "date"
                | "jsonb"
                | "bytea"
        ),
        SqlDialect::MySql => matches!(
            base,
            "tinyint"
                | "smallint"
                | "mediumint"
                | "int"
                | "integer"
                | "bigint"
                | "decimal"
                | "numeric"
                | "bool"
                | "boolean"
                | "char"
                | "varchar"
                | "enum"
                | "date"
                | "year"
                | "binary"
                | "varbinary"
        ),
        SqlDialect::Mssql => matches!(
            base,
            "tinyint"
                | "smallint"
                | "int"
                | "bigint"
                | "decimal"
                | "numeric"
                | "bit"
                | "char"
                | "varchar"
                | "nchar"
                | "nvarchar"
                | "uniqueidentifier"
                | "date"
                | "binary"
                | "varbinary"
        ),
        SqlDialect::Oracle => matches!(
            base,
            "number"
                | "integer"
                | "int"
                | "smallint"
                | "decimal"
                | "numeric"
                | "char"
                | "nchar"
                | "varchar"
                | "varchar2"
                | "nvarchar2"
                | "raw"
        ),
        SqlDialect::DuckDb => matches!(
            base,
            "tinyint"
                | "smallint"
                | "integer"
                | "int"
                | "bigint"
                | "hugeint"
                | "utinyint"
                | "usmallint"
                | "uinteger"
                | "ubigint"
                | "uhugeint"
                | "int1"
                | "int2"
                | "int4"
                | "int8"
                | "long"
                | "short"
                | "decimal"
                | "numeric"
                | "boolean"
                | "bool"
                | "varchar"
                | "char"
                | "bpchar"
                | "text"
                | "string"
                | "uuid"
                | "date"
        ),
        SqlDialect::Sqlite => sqlite_type_is_comparable(base),
        SqlDialect::ClickHouse => false,
    }
}

/// SQLite declared types are free-form: use the column affinity rules
/// (<https://www.sqlite.org/datatype3.html#determination_of_column_affinity>).
/// INTEGER, TEXT, NUMERIC affinity and columns without a declared type (no
/// conversion at all) compare exactly — floating values are already excluded
/// per value; REAL and declared BLOB columns do not.
fn sqlite_type_is_comparable(base: &str) -> bool {
    if base.is_empty() {
        return true;
    }
    if base.contains("int") {
        return true;
    }
    if base.contains("char") || base.contains("clob") || base.contains("text") {
        return true;
    }
    if base.contains("blob") {
        return false;
    }
    if base.contains("real") || base.contains("floa") || base.contains("doub") {
        return false;
    }
    true
}

/// First SQLite rowid alias not shadowed by a real column (case-insensitive),
/// or `None` if `_rowid_`, `rowid` and `oid` are all real column names.
pub fn sqlite_rowid_alias<'a, I>(column_names: I) -> Option<&'static str>
where
    I: IntoIterator<Item = &'a str>,
{
    let names: Vec<String> = column_names
        .into_iter()
        .map(str::to_ascii_lowercase)
        .collect();
    ["_rowid_", "rowid", "oid"]
        .into_iter()
        .find(|alias| !names.iter().any(|n| n == alias))
}

/// Predicate locating a row by its physical id. The expression is derived from
/// the dialect (never taken from the client) and the locator value is validated
/// before it becomes a literal.
fn hidden_rowid_predicate(
    locator: &DbValue,
    column_types: &BTreeMap<String, String>,
    dialect: SqlDialect,
) -> DbResult<String> {
    let invalid = || DbError::InvalidChangeset("Invalid system row ID for this table".into());
    match dialect {
        SqlDialect::Sqlite | SqlDialect::DuckDb => {
            let DbValue::Int64(raw) = locator else {
                return Err(invalid());
            };
            let id: i64 = raw.parse().map_err(|_| invalid())?;
            let alias = if dialect == SqlDialect::Sqlite {
                sqlite_rowid_alias(column_types.keys().map(String::as_str)).ok_or_else(|| {
                    DbError::InvalidChangeset(
                        "Every SQLite rowid alias is shadowed by a real column".into(),
                    )
                })?
            } else {
                if column_types.keys().any(|c| c.eq_ignore_ascii_case("rowid")) {
                    return Err(DbError::InvalidChangeset(
                        "DuckDB rowid is shadowed by a real column".into(),
                    ));
                }
                "rowid"
            };
            Ok(format!("{alias} = {id}"))
        }
        SqlDialect::Postgres => {
            let DbValue::Text(raw) = locator else {
                return Err(invalid());
            };
            let (oid, block, offset) = parse_pg_row_locator(raw).ok_or_else(invalid)?;
            Ok(format!(
                "tableoid = {oid} AND ctid = '({block},{offset})'::tid"
            ))
        }
        SqlDialect::Oracle => {
            let DbValue::Text(raw) = locator else {
                return Err(invalid());
            };
            if !is_valid_oracle_rowid(raw) {
                return Err(invalid());
            }
            Ok(format!("ROWID = CHARTOROWID('{raw}')"))
        }
        SqlDialect::MySql | SqlDialect::Mssql | SqlDialect::ClickHouse => {
            Err(DbError::InvalidChangeset(
                "This engine has no system row ID; rows are identified by their values.".into(),
            ))
        }
    }
}

/// Parses the Postgres grid locator `"<tableoid>:(<block>,<offset>)"`.
fn parse_pg_row_locator(raw: &str) -> Option<(u32, u32, u16)> {
    let (oid, tid) = raw.split_once(':')?;
    let inner = tid.strip_prefix('(')?.strip_suffix(')')?;
    let (block, offset) = inner.split_once(',')?;
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !all_digits(oid) || !all_digits(block) || !all_digits(offset) {
        return None;
    }
    Some((oid.parse().ok()?, block.parse().ok()?, offset.parse().ok()?))
}

/// Oracle extended ROWID: 18 base-64 characters (`[A-Za-z0-9+/]`).
fn is_valid_oracle_rowid(raw: &str) -> bool {
    raw.len() == 18
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn build_pk_where(pk: &BTreeMap<String, DbValue>, dialect: SqlDialect) -> DbResult<String> {
    if pk.is_empty() {
        return Err(DbError::InvalidChangeset(
            "Missing primary key values for row identification".into(),
        ));
    }
    let predicates: Vec<String> = pk
        .iter()
        .map(|(col, val)| {
            let quoted = dialect.quote_ident(col);
            if val.is_null() {
                format!("{quoted} IS NULL")
            } else {
                format!("{quoted} = {}", dialect.format_literal(val))
            }
        })
        .collect();
    Ok(predicates.join(" AND "))
}

/// Generates `CREATE TABLE` (and associated `CREATE INDEX`) DDL statements.
pub fn build_create_table_sql(spec: &CreateTableSpec, dialect: SqlDialect) -> Vec<String> {
    let target = dialect.quote_table(spec.schema.as_deref(), &spec.name);
    let mut parts: Vec<String> = spec
        .columns
        .iter()
        .map(|c| format_column_def(c, dialect))
        .collect();

    let pk_cols: Vec<String> = spec
        .columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| dialect.quote_ident(&c.name))
        .collect();
    if !pk_cols.is_empty() {
        parts.push(format!("PRIMARY KEY ({})", pk_cols.join(", ")));
    }

    for fk in &spec.foreign_keys {
        let cols: Vec<String> = fk.columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let ref_cols: Vec<String> = fk
            .ref_columns
            .iter()
            .map(|c| dialect.quote_ident(c))
            .collect();
        let ref_target = dialect.quote_table(fk.ref_schema.as_deref(), &fk.ref_table);
        let mut fk_sql = format!(
            "CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {ref_target} ({})",
            dialect.quote_ident(&fk.name),
            cols.join(", "),
            ref_cols.join(", ")
        );
        if let Some(on_del) = fk.on_delete.as_deref().and_then(sanitize_fk_action) {
            fk_sql.push_str(&format!(" ON DELETE {on_del}"));
        }
        if let Some(on_upd) = fk.on_update.as_deref().and_then(sanitize_fk_action) {
            fk_sql.push_str(&format!(" ON UPDATE {on_upd}"));
        }
        parts.push(fk_sql);
    }

    let mut create_sql = format!("CREATE TABLE {target} (\n  {}\n)", parts.join(",\n  "));
    if let Some(comment) = spec.comment.as_deref().filter(|c| !c.is_empty()) {
        match dialect {
            SqlDialect::MySql => {
                create_sql.push_str(&format!(" COMMENT = {}", dialect.quote_string(comment)));
            }
            SqlDialect::ClickHouse => {
                create_sql.push_str(&format!(" COMMENT {}", dialect.quote_string(comment)));
            }
            _ => {}
        }
    }
    let mut statements = vec![create_sql];

    for idx in &spec.indexes {
        if idx.is_primary {
            continue;
        }
        let unique = if idx.is_unique { "UNIQUE " } else { "" };
        let cols: Vec<String> = idx.columns.iter().map(|c| dialect.quote_ident(c)).collect();
        statements.push(format!(
            "CREATE {unique}INDEX {} ON {target} ({})",
            dialect.quote_ident(&idx.name),
            cols.join(", ")
        ));
    }

    if !matches!(
        dialect,
        SqlDialect::MySql | SqlDialect::ClickHouse | SqlDialect::Sqlite
    ) {
        if let Some(comment) = spec.comment.as_deref().filter(|c| !c.is_empty()) {
            statements.push(build_table_comment_sql(
                spec.schema.as_deref(),
                &spec.name,
                Some(comment),
                true,
                dialect,
            ));
        }
        for col in &spec.columns {
            if let Some(comment) = col.comment.as_deref().filter(|c| !c.is_empty()) {
                statements.push(build_column_comment_sql(
                    spec.schema.as_deref(),
                    &spec.name,
                    &col.name,
                    Some(comment),
                    None,
                    true,
                    dialect,
                ));
            }
        }
    }

    statements
}

/// Generates `ALTER TABLE` preview statements from schema editor operations.
pub fn build_alter_table_sql(spec: &TableAlterSpec, dialect: SqlDialect) -> Vec<String> {
    let target = dialect.quote_table(spec.schema.as_deref(), &spec.table);
    let mut statements = Vec::new();

    for op in &spec.operations {
        match op {
            TableAlterOp::RenameTable { new_name } => match dialect {
                SqlDialect::Mssql => {
                    let qualified_old = match spec.schema.as_deref().filter(|s| !s.is_empty()) {
                        Some(sch) => format!("{sch}.{}", spec.table),
                        None => spec.table.clone(),
                    };
                    statements.push(format!(
                        "EXEC sp_rename {}, {}",
                        dialect.quote_string(&qualified_old),
                        dialect.quote_string(new_name)
                    ));
                }
                _ => {
                    statements.push(format!(
                        "ALTER TABLE {target} RENAME TO {}",
                        dialect.quote_ident(new_name)
                    ));
                }
            },
            TableAlterOp::AddColumn { column } => {
                let kw = if matches!(dialect, SqlDialect::Mssql | SqlDialect::Oracle) {
                    "ADD"
                } else {
                    "ADD COLUMN"
                };
                statements.push(format!(
                    "ALTER TABLE {target} {kw} {}",
                    format_column_def(column, dialect)
                ));
                if !matches!(dialect, SqlDialect::MySql | SqlDialect::ClickHouse) {
                    if let Some(comment) = column.comment.as_deref().filter(|c| !c.is_empty()) {
                        statements.push(build_column_comment_sql(
                            spec.schema.as_deref(),
                            &spec.table,
                            &column.name,
                            Some(comment),
                            Some(column),
                            true,
                            dialect,
                        ));
                    }
                }
            }
            TableAlterOp::DropColumn { name } => {
                statements.push(format!(
                    "ALTER TABLE {target} DROP COLUMN {}",
                    dialect.quote_ident(name)
                ));
            }
            TableAlterOp::RenameColumn { old_name, new_name } => match dialect {
                SqlDialect::Mssql => {
                    let qualified_col = match spec.schema.as_deref().filter(|s| !s.is_empty()) {
                        Some(sch) => format!("{sch}.{}.{old_name}", spec.table),
                        None => format!("{}.{old_name}", spec.table),
                    };
                    statements.push(format!(
                        "EXEC sp_rename {}, {}, 'COLUMN'",
                        dialect.quote_string(&qualified_col),
                        dialect.quote_string(new_name)
                    ));
                }
                _ => {
                    statements.push(format!(
                        "ALTER TABLE {target} RENAME COLUMN {} TO {}",
                        dialect.quote_ident(old_name),
                        dialect.quote_ident(new_name)
                    ));
                }
            },
            TableAlterOp::AlterColumn { column } => match dialect {
                SqlDialect::Postgres => {
                    let col = dialect.quote_ident(&column.name);
                    let safe_type = sanitize_ddl_fragment(&column.data_type);
                    statements.push(format!(
                        "ALTER TABLE {target} ALTER COLUMN {col} TYPE {safe_type}"
                    ));
                    let null_action = if column.nullable {
                        "DROP NOT NULL"
                    } else {
                        "SET NOT NULL"
                    };
                    statements.push(format!(
                        "ALTER TABLE {target} ALTER COLUMN {col} {null_action}"
                    ));
                    if let Some(def) = column
                        .default_value
                        .as_deref()
                        .map(sanitize_ddl_fragment)
                        .filter(|d| !d.is_empty())
                    {
                        statements.push(format!(
                            "ALTER TABLE {target} ALTER COLUMN {col} SET DEFAULT {def}"
                        ));
                    } else {
                        statements.push(format!(
                            "ALTER TABLE {target} ALTER COLUMN {col} DROP DEFAULT"
                        ));
                    }
                    if column.comment.is_some() {
                        statements.push(build_column_comment_sql(
                            spec.schema.as_deref(),
                            &spec.table,
                            &column.name,
                            column.comment.as_deref(),
                            Some(column),
                            false,
                            dialect,
                        ));
                    }
                }
                SqlDialect::MySql => {
                    statements.push(format!(
                        "ALTER TABLE {target} MODIFY COLUMN {}",
                        format_column_def(column, dialect)
                    ));
                }
                SqlDialect::Mssql => {
                    let null_kw = if column.nullable { "NULL" } else { "NOT NULL" };
                    let safe_type = sanitize_ddl_fragment(&column.data_type);
                    statements.push(format!(
                        "ALTER TABLE {target} ALTER COLUMN {} {safe_type} {null_kw}",
                        dialect.quote_ident(&column.name),
                    ));
                    if let Some(def) = column
                        .default_value
                        .as_deref()
                        .map(sanitize_ddl_fragment)
                        .filter(|d| !d.is_empty())
                    {
                        let sch_str = mssql_nstr(
                            spec.schema
                                .as_deref()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("dbo"),
                        );
                        let tbl_str = mssql_nstr(&spec.table);
                        let col_str = mssql_nstr(&column.name);
                        let col_ident = dialect.quote_ident(&column.name);
                        statements.push(format!(
                            "DECLARE @df SYSNAME; \
                             SELECT @df = dc.name FROM sys.default_constraints dc \
                             JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id \
                             WHERE dc.parent_object_id = OBJECT_ID({sch_str} + N'.' + {tbl_str}) AND c.name = {col_str}; \
                             IF @df IS NOT NULL EXEC(N'ALTER TABLE {target} DROP CONSTRAINT [' + REPLACE(@df, ']', ']]') + N']'); \
                             ALTER TABLE {target} ADD DEFAULT ({def}) FOR {col_ident}"
                        ));
                    }
                    if column.comment.is_some() {
                        statements.push(build_column_comment_sql(
                            spec.schema.as_deref(),
                            &spec.table,
                            &column.name,
                            column.comment.as_deref(),
                            Some(column),
                            false,
                            dialect,
                        ));
                    }
                }
                SqlDialect::Oracle => {
                    statements.push(format!(
                        "ALTER TABLE {target} MODIFY ({})",
                        format_column_def(column, dialect)
                    ));
                    if column.comment.is_some() {
                        statements.push(build_column_comment_sql(
                            spec.schema.as_deref(),
                            &spec.table,
                            &column.name,
                            column.comment.as_deref(),
                            Some(column),
                            false,
                            dialect,
                        ));
                    }
                }
                _ => {
                    statements.push(format!(
                        "-- SQLite requires table recreation to modify column '{}'; review before applying",
                        column.name
                    ));
                }
            },
            TableAlterOp::SetColumnComment {
                name,
                comment,
                column,
            } => {
                statements.push(build_column_comment_sql(
                    spec.schema.as_deref(),
                    &spec.table,
                    name,
                    comment.as_deref(),
                    column.as_ref(),
                    false,
                    dialect,
                ));
            }
            TableAlterOp::SetTableComment { comment } => {
                statements.push(build_table_comment_sql(
                    spec.schema.as_deref(),
                    &spec.table,
                    comment.as_deref(),
                    false,
                    dialect,
                ));
            }
            TableAlterOp::AddIndex { index } => {
                let unique = if index.is_unique { "UNIQUE " } else { "" };
                let cols: Vec<String> = index
                    .columns
                    .iter()
                    .map(|c| dialect.quote_ident(c))
                    .collect();
                statements.push(format!(
                    "CREATE {unique}INDEX {} ON {target} ({})",
                    dialect.quote_ident(&index.name),
                    cols.join(", ")
                ));
            }
            TableAlterOp::DropIndex { name } => match dialect {
                SqlDialect::MySql | SqlDialect::Mssql => {
                    statements.push(format!(
                        "DROP INDEX {} ON {target}",
                        dialect.quote_ident(name)
                    ));
                }
                SqlDialect::Postgres | SqlDialect::Oracle | SqlDialect::DuckDb => {
                    statements.push(format!(
                        "DROP INDEX {}",
                        dialect.quote_table(spec.schema.as_deref(), name)
                    ));
                }
                _ => {
                    statements.push(format!("DROP INDEX {}", dialect.quote_ident(name)));
                }
            },
            TableAlterOp::AddForeignKey { fk } => {
                let cols: Vec<String> = fk.columns.iter().map(|c| dialect.quote_ident(c)).collect();
                let ref_cols: Vec<String> = fk
                    .ref_columns
                    .iter()
                    .map(|c| dialect.quote_ident(c))
                    .collect();
                let ref_target = dialect.quote_table(fk.ref_schema.as_deref(), &fk.ref_table);
                let mut fk_sql = format!(
                    "ALTER TABLE {target} ADD CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {ref_target} ({})",
                    dialect.quote_ident(&fk.name),
                    cols.join(", "),
                    ref_cols.join(", ")
                );
                if let Some(on_del) = fk.on_delete.as_deref().and_then(sanitize_fk_action) {
                    fk_sql.push_str(&format!(" ON DELETE {on_del}"));
                }
                if let Some(on_upd) = fk.on_update.as_deref().and_then(sanitize_fk_action) {
                    fk_sql.push_str(&format!(" ON UPDATE {on_upd}"));
                }
                statements.push(fk_sql);
            }
            TableAlterOp::DropForeignKey { name } => match dialect {
                SqlDialect::MySql => {
                    statements.push(format!(
                        "ALTER TABLE {target} DROP FOREIGN KEY {}",
                        dialect.quote_ident(name)
                    ));
                }
                _ => {
                    statements.push(format!(
                        "ALTER TABLE {target} DROP CONSTRAINT {}",
                        dialect.quote_ident(name)
                    ));
                }
            },
            TableAlterOp::SetPrimaryKey { name, columns } => {
                if columns.is_empty() {
                    continue;
                }
                if dialect == SqlDialect::Sqlite {
                    statements.push(format!(
                        "-- SQLite requires table recreation to change PRIMARY KEY on '{}'; review before applying",
                        spec.table
                    ));
                    continue;
                }
                let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
                match dialect {
                    SqlDialect::MySql => {
                        statements.push(format!(
                            "ALTER TABLE {target} ADD PRIMARY KEY ({})",
                            cols.join(", ")
                        ));
                    }
                    _ => {
                        let pk_name = name
                            .as_deref()
                            .filter(|n| !n.trim().is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("{}_pkey", spec.table));
                        statements.push(format!(
                            "ALTER TABLE {target} ADD CONSTRAINT {} PRIMARY KEY ({})",
                            dialect.quote_ident(&pk_name),
                            cols.join(", ")
                        ));
                    }
                }
            }
            TableAlterOp::DropPrimaryKey { name } => match dialect {
                SqlDialect::MySql => {
                    statements.push(format!("ALTER TABLE {target} DROP PRIMARY KEY"));
                }
                SqlDialect::Sqlite => {
                    statements.push(format!(
                        "-- SQLite requires table recreation to drop PRIMARY KEY on '{}'; review before applying",
                        spec.table
                    ));
                }
                _ => {
                    let pk_name = name
                        .as_deref()
                        .filter(|n| !n.trim().is_empty())
                        .map(ToString::to_string)
                        .unwrap_or_else(|| format!("{}_pkey", spec.table));
                    statements.push(format!(
                        "ALTER TABLE {target} DROP CONSTRAINT {}",
                        dialect.quote_ident(&pk_name)
                    ));
                }
            },
            TableAlterOp::AddUniqueConstraint { constraint } => {
                let cols: Vec<String> = constraint
                    .columns
                    .iter()
                    .map(|c| dialect.quote_ident(c))
                    .collect();
                if dialect == SqlDialect::Sqlite {
                    statements.push(format!(
                        "CREATE UNIQUE INDEX {} ON {target} ({})",
                        dialect.quote_ident(&constraint.name),
                        cols.join(", ")
                    ));
                } else {
                    statements.push(format!(
                        "ALTER TABLE {target} ADD CONSTRAINT {} UNIQUE ({})",
                        dialect.quote_ident(&constraint.name),
                        cols.join(", ")
                    ));
                }
            }
            TableAlterOp::DropUniqueConstraint { name } => match dialect {
                SqlDialect::MySql => {
                    statements.push(format!(
                        "ALTER TABLE {target} DROP INDEX {}",
                        dialect.quote_ident(name)
                    ));
                }
                SqlDialect::Sqlite => {
                    statements.push(format!("DROP INDEX {}", dialect.quote_ident(name)));
                }
                _ => {
                    statements.push(format!(
                        "ALTER TABLE {target} DROP CONSTRAINT {}",
                        dialect.quote_ident(name)
                    ));
                }
            },
        }
    }

    statements
}

fn mssql_nstr(s: &str) -> String {
    format!("N{}", SqlDialect::Mssql.quote_string(s))
}

/// Generates a dialect-accurate DDL statement to set or clear a table comment.
/// When `is_new` is `true` (e.g. immediately after `CREATE TABLE`), SQL Server
/// uses `sp_addextendedproperty` directly instead of an `IF EXISTS` upsert.
pub fn build_table_comment_sql(
    schema: Option<&str>,
    table: &str,
    comment: Option<&str>,
    is_new: bool,
    dialect: SqlDialect,
) -> String {
    let clean = comment.filter(|c| !c.is_empty());
    let target = dialect.quote_table(schema, table);
    match dialect {
        SqlDialect::Postgres | SqlDialect::DuckDb => match clean {
            Some(c) => format!("COMMENT ON TABLE {target} IS {}", dialect.quote_string(c)),
            None => format!("COMMENT ON TABLE {target} IS NULL"),
        },
        SqlDialect::Oracle => {
            // Oracle rejects `IS NULL` on COMMENT ON with ORA-01780; `''` clears it.
            format!(
                "COMMENT ON TABLE {target} IS {}",
                dialect.quote_string(clean.unwrap_or(""))
            )
        }
        SqlDialect::MySql => format!(
            "ALTER TABLE {target} COMMENT = {}",
            dialect.quote_string(clean.unwrap_or(""))
        ),
        SqlDialect::ClickHouse => format!(
            "ALTER TABLE {target} MODIFY COMMENT {}",
            dialect.quote_string(clean.unwrap_or(""))
        ),
        SqlDialect::Mssql => {
            let sch = mssql_nstr(schema.filter(|s| !s.is_empty()).unwrap_or("dbo"));
            let tbl = mssql_nstr(table);
            match clean {
                Some(c) => {
                    let val = mssql_nstr(c);
                    if is_new {
                        format!(
                            "EXEC sp_addextendedproperty @name = N'MS_Description', @value = {val}, \
                             @level0type = N'SCHEMA', @level0name = {sch}, \
                             @level1type = N'TABLE', @level1name = {tbl}"
                        )
                    } else {
                        format!(
                            "IF EXISTS (SELECT 1 FROM fn_listextendedproperty(\
                             N'MS_Description', N'SCHEMA', {sch}, N'TABLE', {tbl}, NULL, NULL)) \
                             EXEC sp_updateextendedproperty @name = N'MS_Description', @value = {val}, \
                             @level0type = N'SCHEMA', @level0name = {sch}, \
                             @level1type = N'TABLE', @level1name = {tbl} \
                             ELSE \
                             EXEC sp_addextendedproperty @name = N'MS_Description', @value = {val}, \
                             @level0type = N'SCHEMA', @level0name = {sch}, \
                             @level1type = N'TABLE', @level1name = {tbl}"
                        )
                    }
                }
                None => format!(
                    "IF EXISTS (SELECT 1 FROM fn_listextendedproperty(\
                     N'MS_Description', N'SCHEMA', {sch}, N'TABLE', {tbl}, NULL, NULL)) \
                     EXEC sp_dropextendedproperty @name = N'MS_Description', \
                     @level0type = N'SCHEMA', @level0name = {sch}, \
                     @level1type = N'TABLE', @level1name = {tbl}"
                ),
            }
        }
        SqlDialect::Sqlite => {
            format!("-- SQLite does not natively support table comments (skipped for '{table}')")
        }
    }
}

/// Generates a dialect-accurate DDL statement to set or clear a column comment.
/// `column_def` is required for MySQL (`ALTER TABLE ... MODIFY COLUMN ... COMMENT '...'`).
/// When `is_new` is `true` (e.g. `CREATE TABLE` or `ADD COLUMN`), SQL Server uses
/// `sp_addextendedproperty` directly instead of an `IF EXISTS` upsert.
pub fn build_column_comment_sql(
    schema: Option<&str>,
    table: &str,
    column: &str,
    comment: Option<&str>,
    column_def: Option<&ColumnDef>,
    is_new: bool,
    dialect: SqlDialect,
) -> String {
    let clean = comment.filter(|c| !c.is_empty());
    let target = dialect.quote_table(schema, table);
    let col_ident = dialect.quote_ident(column);
    match dialect {
        SqlDialect::Postgres | SqlDialect::DuckDb => match clean {
            Some(c) => format!(
                "COMMENT ON COLUMN {target}.{col_ident} IS {}",
                dialect.quote_string(c)
            ),
            None => format!("COMMENT ON COLUMN {target}.{col_ident} IS NULL"),
        },
        SqlDialect::Oracle => {
            // Oracle rejects `IS NULL` on COMMENT ON with ORA-01780; `''` clears it.
            format!(
                "COMMENT ON COLUMN {target}.{col_ident} IS {}",
                dialect.quote_string(clean.unwrap_or(""))
            )
        }
        SqlDialect::MySql => match column_def {
            Some(def) => {
                let mut updated = def.clone();
                updated.name = column.to_string();
                updated.comment = None;
                let base = format_column_def(&updated, dialect);
                format!(
                    "ALTER TABLE {target} MODIFY COLUMN {base} COMMENT {}",
                    dialect.quote_string(clean.unwrap_or(""))
                )
            }
            None => format!(
                "-- MySQL requires the full column definition (ALTER TABLE {target} MODIFY COLUMN ...) \
                 to update comment on {col_ident}"
            ),
        },
        SqlDialect::ClickHouse => format!(
            "ALTER TABLE {target} COMMENT COLUMN {col_ident} {}",
            dialect.quote_string(clean.unwrap_or(""))
        ),
        SqlDialect::Mssql => {
            let sch = mssql_nstr(schema.filter(|s| !s.is_empty()).unwrap_or("dbo"));
            let tbl = mssql_nstr(table);
            let col = mssql_nstr(column);
            match clean {
                Some(c) => {
                    let val = mssql_nstr(c);
                    if is_new {
                        format!(
                            "EXEC sp_addextendedproperty @name = N'MS_Description', @value = {val}, \
                             @level0type = N'SCHEMA', @level0name = {sch}, \
                             @level1type = N'TABLE', @level1name = {tbl}, \
                             @level2type = N'COLUMN', @level2name = {col}"
                        )
                    } else {
                        format!(
                            "IF EXISTS (SELECT 1 FROM fn_listextendedproperty(\
                             N'MS_Description', N'SCHEMA', {sch}, N'TABLE', {tbl}, N'COLUMN', {col})) \
                             EXEC sp_updateextendedproperty @name = N'MS_Description', @value = {val}, \
                             @level0type = N'SCHEMA', @level0name = {sch}, \
                             @level1type = N'TABLE', @level1name = {tbl}, \
                             @level2type = N'COLUMN', @level2name = {col} \
                             ELSE \
                             EXEC sp_addextendedproperty @name = N'MS_Description', @value = {val}, \
                             @level0type = N'SCHEMA', @level0name = {sch}, \
                             @level1type = N'TABLE', @level1name = {tbl}, \
                             @level2type = N'COLUMN', @level2name = {col}"
                        )
                    }
                }
                None => format!(
                    "IF EXISTS (SELECT 1 FROM fn_listextendedproperty(\
                     N'MS_Description', N'SCHEMA', {sch}, N'TABLE', {tbl}, N'COLUMN', {col})) \
                     EXEC sp_dropextendedproperty @name = N'MS_Description', \
                     @level0type = N'SCHEMA', @level0name = {sch}, \
                     @level1type = N'TABLE', @level1name = {tbl}, \
                     @level2type = N'COLUMN', @level2name = {col}"
                ),
            }
        }
        SqlDialect::Sqlite => {
            format!("-- SQLite does not natively support column comments (skipped for '{column}')")
        }
    }
}

fn format_mysql_default(data_type: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return SqlDialect::MySql.quote_string(trimmed);
    }
    let upper = trimmed.to_ascii_uppercase();
    if trimmed.starts_with('\'')
        || trimmed.starts_with('(')
        || upper == "NULL"
        || upper.starts_with("CURRENT_TIMESTAMP")
        || upper.starts_with("NOW(")
        || upper.starts_with("UUID(")
        || trimmed.starts_with("b'")
        || trimmed.starts_with("B'")
        || trimmed.starts_with("0x")
        || trimmed.starts_with("0X")
    {
        return trimmed.to_string();
    }
    let base = base_type_name(data_type);
    let is_numeric_type = matches!(
        base.as_str(),
        "tinyint"
            | "smallint"
            | "mediumint"
            | "int"
            | "integer"
            | "bigint"
            | "decimal"
            | "numeric"
            | "float"
            | "double"
            | "real"
            | "bit"
            | "bool"
            | "boolean"
            | "year"
    );
    let looks_numeric = trimmed
        .chars()
        .all(|c| c.is_ascii_digit() || matches!(c, '-' | '+' | '.' | 'e' | 'E'));
    if is_numeric_type && looks_numeric {
        return trimmed.to_string();
    }
    SqlDialect::MySql.quote_string(trimmed)
}

fn sanitize_fk_action(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "CASCADE" => Some("CASCADE"),
        "SET NULL" => Some("SET NULL"),
        "SET DEFAULT" => Some("SET DEFAULT"),
        "RESTRICT" => Some("RESTRICT"),
        "NO ACTION" => Some("NO ACTION"),
        _ => None,
    }
}

/// Strips SQL statement terminators (`;`) and comment openers outside single-quoted
/// strings from user-edited DDL fragments (`data_type`, `default_value`) so a single
/// column field can never inject a stacked statement.
fn sanitize_ddl_fragment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut in_quote = false;
    while let Some(ch) = chars.next() {
        if ch == '\'' {
            out.push(ch);
            if in_quote && chars.peek() == Some(&'\'') {
                out.push(chars.next().unwrap());
            } else {
                in_quote = !in_quote;
            }
        } else if !in_quote
            && (ch == ';'
                || (ch == '-' && chars.peek() == Some(&'-'))
                || (ch == '/' && chars.peek() == Some(&'*')))
        {
            break;
        } else {
            out.push(ch);
        }
    }
    out.trim().to_string()
}

fn format_column_def(col: &ColumnDef, dialect: SqlDialect) -> String {
    let safe_type = sanitize_ddl_fragment(&col.data_type);
    let safe_default = col
        .default_value
        .as_deref()
        .map(sanitize_ddl_fragment)
        .filter(|d| !d.is_empty());
    let mut parts = vec![dialect.quote_ident(&col.name), safe_type];
    if dialect == SqlDialect::Oracle {
        // Oracle grammar: <type> [DEFAULT expr | GENERATED … AS IDENTITY] [NOT NULL]
        if col.is_auto_increment {
            parts.push("GENERATED BY DEFAULT AS IDENTITY".into());
        } else if let Some(def) = safe_default.as_deref() {
            parts.push(format!("DEFAULT {def}"));
        }
        parts.push(if col.nullable { "NULL" } else { "NOT NULL" }.into());
        return parts.join(" ");
    }
    if !col.nullable {
        parts.push("NOT NULL".into());
    }
    if col.is_auto_increment {
        match dialect {
            SqlDialect::MySql => parts.push("AUTO_INCREMENT".into()),
            SqlDialect::Mssql => parts.push("IDENTITY(1,1)".into()),
            _ => {}
        }
    }
    if let Some(def) = safe_default.as_deref() {
        if dialect == SqlDialect::MySql {
            parts.push(format!(
                "DEFAULT {}",
                format_mysql_default(&col.data_type, def)
            ));
        } else {
            parts.push(format!("DEFAULT {def}"));
        }
    }
    if matches!(dialect, SqlDialect::MySql | SqlDialect::ClickHouse) {
        if let Some(comment) = col.comment.as_deref().filter(|c| !c.is_empty()) {
            parts.push(format!("COMMENT {}", dialect.quote_string(comment)));
        }
    }
    parts.join(" ")
}

pub fn build_truncate_sql(schema: Option<&str>, table: &str, dialect: SqlDialect) -> String {
    let target = dialect.quote_table(schema, table);
    match dialect {
        SqlDialect::Sqlite => format!("DELETE FROM {target}"),
        _ => format!("TRUNCATE TABLE {target}"),
    }
}

/// Statement that empties a table as part of a transaction. MySQL and Oracle commit
/// implicitly on TRUNCATE, so it could not be undone when a later step fails.
pub fn build_transactional_truncate_sql(
    schema: Option<&str>,
    table: &str,
    dialect: SqlDialect,
) -> String {
    match dialect {
        SqlDialect::MySql | SqlDialect::Oracle => {
            format!("DELETE FROM {}", dialect.quote_table(schema, table))
        }
        _ => build_truncate_sql(schema, table, dialect),
    }
}

pub fn build_drop_table_sql(schema: Option<&str>, table: &str, dialect: SqlDialect) -> String {
    let target = dialect.quote_table(schema, table);
    format!("DROP TABLE {target}")
}

pub fn build_drop_view_sql(
    schema: Option<&str>,
    view: &str,
    materialized: bool,
    dialect: SqlDialect,
) -> String {
    let target = dialect.quote_table(schema, view);
    if materialized && matches!(dialect, SqlDialect::Postgres | SqlDialect::Oracle) {
        format!("DROP MATERIALIZED VIEW {target}")
    } else {
        format!("DROP VIEW {target}")
    }
}

pub fn build_create_schema_sql(schema: &str, dialect: SqlDialect) -> String {
    let ident = dialect.quote_ident(schema);
    match dialect {
        SqlDialect::MySql => format!("CREATE DATABASE {ident}"),
        SqlDialect::Oracle => format!(
            "CREATE USER {ident} IDENTIFIED BY \"REPLACE_WITH_STRONG_PASSWORD\" PASSWORD EXPIRE"
        ),
        _ => format!("CREATE SCHEMA {ident}"),
    }
}

pub fn build_drop_schema_sql(schema: &str, dialect: SqlDialect) -> String {
    let ident = dialect.quote_ident(schema);
    match dialect {
        SqlDialect::MySql => format!("DROP DATABASE {ident}"),
        SqlDialect::Oracle => format!("DROP USER {ident} CASCADE"),
        SqlDialect::Postgres => format!("DROP SCHEMA {ident} CASCADE"),
        _ => format!("DROP SCHEMA {ident}"),
    }
}

pub fn build_create_database_sql(database: &str, dialect: SqlDialect) -> String {
    let ident = dialect.quote_ident(database);
    format!("CREATE DATABASE {ident}")
}

pub fn build_drop_database_sql(database: &str, dialect: SqlDialect) -> String {
    let ident = dialect.quote_ident(database);
    format!("DROP DATABASE {ident}")
}

pub fn build_duplicate_table_sql(
    schema: Option<&str>,
    source_table: &str,
    target_table: &str,
    include_data: bool,
    dialect: SqlDialect,
) -> String {
    let src = dialect.quote_table(schema, source_table);
    let dst = dialect.quote_table(schema, target_table);
    match dialect {
        SqlDialect::Mssql => {
            if include_data {
                format!("SELECT * INTO {dst} FROM {src}")
            } else {
                format!("SELECT * INTO {dst} FROM {src} WHERE 1 = 0")
            }
        }
        _ => {
            if include_data {
                format!("CREATE TABLE {dst} AS SELECT * FROM {src}")
            } else {
                format!("CREATE TABLE {dst} AS SELECT * FROM {src} WHERE 1 = 0")
            }
        }
    }
}

/// Generates a full SQLite table-recreation migration sequence when `ops` include
/// operations SQLite cannot execute in-place (`AlterColumn`, `SetPrimaryKey`, `DropPrimaryKey`).
pub fn build_sqlite_recreate_table_sql(
    current: &TableStructure,
    ops: &[TableAlterOp],
) -> Vec<String> {
    let dialect = SqlDialect::Sqlite;
    let schema = current.schema.as_deref();
    let old_table_name = current.name.clone();
    let mut final_table_name = old_table_name.clone();

    // Track (original_col_name_if_existing, current_column_def)
    let mut cols: Vec<(Option<String>, ColumnDef)> = current
        .columns
        .iter()
        .cloned()
        .map(|c| (Some(c.name.clone()), c))
        .collect();
    let mut indexes = current.indexes.clone();
    let mut foreign_keys = current.foreign_keys.clone();

    for op in ops {
        match op {
            TableAlterOp::RenameTable { new_name } => {
                final_table_name = new_name.clone();
            }
            TableAlterOp::AddColumn { column } => {
                cols.push((None, column.clone()));
            }
            TableAlterOp::DropColumn { name } => {
                cols.retain(|(_, c)| c.name != *name);
            }
            TableAlterOp::RenameColumn { old_name, new_name } => {
                for (_, c) in &mut cols {
                    if c.name == *old_name {
                        c.name = new_name.clone();
                    }
                }
                for idx in &mut indexes {
                    for col in &mut idx.columns {
                        if col == old_name {
                            *col = new_name.clone();
                        }
                    }
                }
            }
            TableAlterOp::AlterColumn { column } => {
                for (_, c) in &mut cols {
                    if c.name == column.name {
                        let keep_pk = c.is_primary_key;
                        *c = column.clone();
                        c.is_primary_key = keep_pk;
                    }
                }
            }
            TableAlterOp::DropPrimaryKey { .. } => {
                for (_, c) in &mut cols {
                    c.is_primary_key = false;
                }
            }
            TableAlterOp::SetPrimaryKey { columns, .. } => {
                for (_, c) in &mut cols {
                    c.is_primary_key = columns.iter().any(|pk| pk == &c.name);
                    if c.is_primary_key {
                        c.nullable = false;
                    }
                }
            }
            TableAlterOp::AddIndex { index } => {
                indexes.push(index.clone());
            }
            TableAlterOp::DropIndex { name } => {
                indexes.retain(|i| i.name != *name);
            }
            TableAlterOp::AddForeignKey { fk } => {
                foreign_keys.push(fk.clone());
            }
            TableAlterOp::DropForeignKey { name } => {
                foreign_keys.retain(|f| f.name != *name);
            }
            TableAlterOp::AddUniqueConstraint { constraint } => {
                indexes.push(plc_db_core::IndexDef {
                    name: constraint.name.clone(),
                    columns: constraint.columns.clone(),
                    is_unique: true,
                    is_primary: false,
                    index_type: None,
                    is_partial: false,
                });
            }
            TableAlterOp::DropUniqueConstraint { name } => {
                indexes.retain(|i| i.name != *name);
            }
            TableAlterOp::SetColumnComment { .. } | TableAlterOp::SetTableComment { .. } => {}
        }
    }

    let tmp_name = format!("__plc_tmp_{old_table_name}");
    let tmp_spec = CreateTableSpec {
        schema: current.schema.clone(),
        name: tmp_name.clone(),
        columns: cols.iter().map(|(_, c)| c.clone()).collect(),
        foreign_keys,
        indexes: vec![],
        comment: None,
    };

    let mut stmts = vec!["PRAGMA foreign_keys = OFF".to_string()];
    stmts.extend(build_create_table_sql(&tmp_spec, dialect));

    let copy_pairs: Vec<(String, String)> = cols
        .iter()
        .filter_map(|(orig, c)| orig.as_ref().map(|o| (o.clone(), c.name.clone())))
        .collect();
    let old_target = dialect.quote_table(schema, &old_table_name);
    let tmp_target = dialect.quote_table(schema, &tmp_name);

    if !copy_pairs.is_empty() {
        let dst_cols: Vec<String> = copy_pairs
            .iter()
            .map(|(_, dst)| dialect.quote_ident(dst))
            .collect();
        let src_cols: Vec<String> = copy_pairs
            .iter()
            .map(|(src, _)| dialect.quote_ident(src))
            .collect();
        stmts.push(format!(
            "INSERT INTO {tmp_target} ({}) SELECT {} FROM {old_target}",
            dst_cols.join(", "),
            src_cols.join(", ")
        ));
    }

    stmts.push(format!("DROP TABLE {old_target}"));
    stmts.push(format!(
        "ALTER TABLE {tmp_target} RENAME TO {}",
        dialect.quote_ident(&final_table_name)
    ));

    let final_target = dialect.quote_table(schema, &final_table_name);
    let col_names: BTreeSet<&str> = cols.iter().map(|(_, c)| c.name.as_str()).collect();
    for idx in &indexes {
        if idx.is_primary || idx.name.starts_with("sqlite_autoindex_") {
            continue;
        }
        if idx.columns.is_empty() || !idx.columns.iter().all(|c| col_names.contains(c.as_str())) {
            continue;
        }
        let unique = if idx.is_unique { "UNIQUE " } else { "" };
        let idx_cols: Vec<String> = idx.columns.iter().map(|c| dialect.quote_ident(c)).collect();
        stmts.push(format!(
            "CREATE {unique}INDEX {} ON {final_target} ({})",
            dialect.quote_ident(&idx.name),
            idx_cols.join(", ")
        ));
    }

    // Re-create triggers that were attached to the original SQLite table (P2-05).
    for trig in &current.triggers {
        if let Some(def) = trig
            .definition
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
        {
            let rewritten = if final_table_name != old_table_name {
                def.replace(&old_table_name, &final_table_name)
            } else {
                def.to_string()
            };
            stmts.push(rewritten);
        }
    }

    stmts.push("PRAGMA foreign_key_check".to_string());
    stmts.push("PRAGMA foreign_keys = ON".to_string());
    stmts
}

#[cfg(test)]
mod oracle_tests {
    use super::*;
    use crate::filter::build_where_clause;
    use plc_db_core::ColumnFilter;

    #[test]
    fn oracle_paging_uses_row_limiting_clause() {
        let first = build_select_page_sql(Some("HR"), "EMP", None, &[], 101, 0, SqlDialect::Oracle);
        assert_eq!(
            first,
            "SELECT * FROM \"HR\".\"EMP\" FETCH FIRST 101 ROWS ONLY"
        );
        let later = build_select_page_sql(None, "EMP", None, &[], 101, 200, SqlDialect::Oracle);
        assert_eq!(
            later,
            "SELECT * FROM \"EMP\" OFFSET 200 ROWS FETCH NEXT 101 ROWS ONLY"
        );
    }

    #[test]
    fn oracle_keyset_avoids_tuple_comparison() {
        let cursor = KeysetCursor {
            columns: vec!["A".into(), "B".into()],
            values: vec![DbValue::int64(1), DbValue::int64(2)],
            direction: SortDirection::Asc,
        };
        let pred = build_keyset_predicate(&cursor, SqlDialect::Oracle).unwrap();
        assert_eq!(pred, "(\"A\" > 1) OR (\"A\" = 1 AND \"B\" > 2)");
    }

    #[test]
    fn oracle_bound_page_sql_is_stable_across_pages() {
        let (p1, b1) =
            build_oracle_select_page_sql_bound(Some("HR"), "EMP", None, &[], 101, 0, None);
        let (p2, b2) =
            build_oracle_select_page_sql_bound(Some("HR"), "EMP", None, &[], 101, 300, None);
        assert_eq!(p1, p2);
        assert_eq!(
            p1,
            "SELECT * FROM \"HR\".\"EMP\" OFFSET :1 ROWS FETCH NEXT :2 ROWS ONLY"
        );
        assert_eq!(b1, vec![DbValue::uint64(0), DbValue::uint64(101)]);
        assert_eq!(b2, vec![DbValue::uint64(300), DbValue::uint64(101)]);
    }

    #[test]
    fn oracle_bound_keyset_binds_simple_values_in_order() {
        let cursor = KeysetCursor {
            columns: vec!["A".into(), "B".into()],
            values: vec![DbValue::int64(1), DbValue::Date("2024-01-02".into())],
            direction: SortDirection::Desc,
        };
        let (sql, binds) = build_oracle_select_page_sql_bound(
            None,
            "T",
            Some("\"X\" = 1"),
            &[],
            51,
            500,
            Some(&cursor),
        );
        assert_eq!(
            sql,
            "SELECT * FROM \"T\" WHERE (\"X\" = 1) AND ((\"A\" < :1) OR (\"A\" = :2 AND \"B\" < DATE '2024-01-02')) \
             OFFSET :3 ROWS FETCH NEXT :4 ROWS ONLY"
        );
        assert_eq!(
            binds,
            vec![
                DbValue::int64(1),
                DbValue::int64(1),
                DbValue::uint64(0),
                DbValue::uint64(51)
            ]
        );
    }

    #[test]
    fn mssql_estimate_uses_sys_partitions_with_quotename() {
        let sql = build_estimated_count_sql(Some("sales"), "o'rders", SqlDialect::Mssql).unwrap();
        assert!(sql.contains("FROM sys.partitions p"));
        assert!(sql.contains("OBJECT_ID(QUOTENAME(N'sales') + N'.' + QUOTENAME(N'o''rders'))"));
    }

    #[test]
    fn oracle_contains_filter_is_case_insensitive_with_escape() {
        let filters = vec![ColumnFilter {
            column: "NAME".into(),
            expression: "o'reilly_x".into(),
        }];
        let sql = build_where_clause(&filters, SqlDialect::Oracle)
            .unwrap()
            .unwrap();
        assert_eq!(sql, "UPPER(\"NAME\") LIKE '%O''REILLY\\_X%' ESCAPE '\\'");
    }

    #[test]
    fn oracle_literals_are_nls_independent() {
        let d = SqlDialect::Oracle;
        assert_eq!(
            d.format_literal(&DbValue::Date("2024-05-01".into())),
            "DATE '2024-05-01'"
        );
        assert_eq!(
            d.format_literal(&DbValue::Timestamp("2024-05-01T10:20:30.5".into())),
            "TIMESTAMP '2024-05-01 10:20:30.5'"
        );
        assert_eq!(d.format_literal(&DbValue::Bool(true)), "1");
        assert_eq!(
            d.format_literal(&DbValue::Timestamp("not a date".into())),
            "'not a date'"
        );
    }

    #[test]
    fn oracle_column_def_orders_default_before_not_null() {
        let spec = TableAlterSpec {
            schema: None,
            table: "T".into(),
            operations: vec![TableAlterOp::AddColumn {
                column: ColumnDef {
                    name: "QTY".into(),
                    data_type: "NUMBER(10)".into(),
                    nullable: false,
                    default_value: Some("0".into()),
                    is_primary_key: false,
                    is_auto_increment: false,
                    comment: None,
                    ordinal_position: 1,
                },
            }],
        };
        assert_eq!(
            build_alter_table_sql(&spec, SqlDialect::Oracle),
            vec!["ALTER TABLE \"T\" ADD \"QTY\" NUMBER(10) DEFAULT 0 NOT NULL"]
        );
    }
}

#[cfg(test)]
mod changeset_tests {
    use super::*;
    use plc_db_core::{RowDelete, RowInsert, RowUpdate, TruncatedKind};

    fn values(pairs: &[(&str, DbValue)]) -> BTreeMap<String, DbValue> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), v.clone()))
            .collect()
    }

    fn types(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    fn update(match_values: BTreeMap<String, DbValue>, col: &str, new: DbValue) -> RowUpdate {
        RowUpdate {
            primary_key: match_values,
            changes: values(&[(col, new)]),
            row_key: Some("row:0".into()),
            row_locator: None,
            expected_rows: None,
        }
    }

    fn delete(match_values: BTreeMap<String, DbValue>) -> RowDelete {
        RowDelete {
            primary_key: match_values,
            row_key: None,
            row_locator: None,
            expected_rows: None,
        }
    }

    fn changeset(mode: RowIdentityMode, key_cols: &[&str]) -> TableChangeSet {
        TableChangeSet {
            schema: None,
            table: "t".into(),
            primary_key_columns: key_cols.iter().map(|c| (*c).to_string()).collect(),
            identity_mode: mode,
            ..Default::default()
        }
    }

    #[test]
    fn old_payload_without_new_fields_still_deserializes() {
        let json = r#"{"schema":null,"table":"t","primaryKeyColumns":["id"],
            "updates":[{"primaryKey":{"id":{"type":"int64","value":"1"}},
                        "changes":{"name":{"type":"text","value":"x"}}}]}"#;
        let cs: TableChangeSet = serde_json::from_str(json).unwrap();
        assert_eq!(cs.identity_mode, RowIdentityMode::PrimaryKey);
        assert!(cs.column_types.is_empty());
        assert_eq!(cs.updates[0].expected_rows, None);
    }

    #[test]
    fn primary_key_update_and_delete_expect_one_row() {
        let mut cs = changeset(RowIdentityMode::PrimaryKey, &["id"]);
        cs.updates.push(update(
            values(&[("id", DbValue::int64(1))]),
            "name",
            DbValue::Text("a".into()),
        ));
        cs.deletes
            .push(delete(values(&[("id", DbValue::int64(2))])));
        cs.inserts.push(RowInsert {
            client_row_id: "n1".into(),
            values: values(&[("id", DbValue::int64(3))]),
        });
        let plan = build_changeset_plan(&cs, SqlDialect::Postgres).unwrap();
        assert_eq!(plan.statements.len(), 3);
        assert_eq!(plan.statements[0].sql, "DELETE FROM \"t\" WHERE \"id\" = 2");
        assert_eq!(plan.statements[0].expected_rows, Some(1));
        assert_eq!(
            plan.statements[1].sql,
            "UPDATE \"t\" SET \"name\" = 'a' WHERE \"id\" = 1"
        );
        assert_eq!(plan.statements[1].expected_rows, Some(1));
        assert_eq!(plan.statements[1].row_key.as_deref(), Some("row:0"));
        assert_eq!(plan.statements[2].expected_rows, None);
    }

    #[test]
    fn key_modes_without_key_columns_are_blocked() {
        let mut cs = changeset(RowIdentityMode::PrimaryKey, &[]);
        cs.deletes.push(delete(values(&[("a", DbValue::int64(1))])));
        assert!(build_changeset_plan(&cs, SqlDialect::Sqlite).is_err());
    }

    #[test]
    fn unique_key_mode_uses_key_columns_and_warns() {
        let mut cs = changeset(RowIdentityMode::UniqueKey, &["email"]);
        cs.deletes
            .push(delete(values(&[("email", DbValue::Text("a@b.c".into()))])));
        let plan = build_changeset_plan(&cs, SqlDialect::MySql).unwrap();
        assert_eq!(
            plan.statements[0].sql,
            "DELETE FROM `t` WHERE `email` = 'a@b.c'"
        );
        assert!(plan
            .warnings
            .iter()
            .any(|w| w.contains("unique key (email)")));
    }

    #[test]
    fn read_only_mode_blocks_row_edits_but_not_inserts() {
        let mut cs = changeset(RowIdentityMode::ReadOnly, &[]);
        cs.inserts.push(RowInsert {
            client_row_id: "n1".into(),
            values: values(&[("a", DbValue::int64(1))]),
        });
        assert!(build_changeset_plan(&cs, SqlDialect::Postgres).is_ok());
        cs.deletes.push(delete(values(&[("a", DbValue::int64(1))])));
        let err = build_changeset_plan(&cs, SqlDialect::Postgres).unwrap_err();
        assert!(err.to_string().contains("read-only"));
    }

    #[test]
    fn all_columns_filters_non_comparable_values() {
        let mut cs = changeset(RowIdentityMode::AllColumns, &[]);
        cs.column_types = types(&[
            ("id", "integer"),
            ("name", "character varying(50)"),
            ("note", "text"),
            ("doc", "json"),
            ("docb", "jsonb"),
            ("score", "real"),
            ("big", "text"),
            ("born", "date"),
        ]);
        cs.updates.push(update(
            values(&[
                ("id", DbValue::int64(-5)),
                ("name", DbValue::Text("O'Brien".into())),
                ("note", DbValue::Null),
                ("doc", DbValue::Json("{}".into())),
                ("docb", DbValue::Json("{\"a\":1}".into())),
                ("score", DbValue::Float64(1.5)),
                (
                    "big",
                    DbValue::Truncated {
                        kind: TruncatedKind::Text,
                        preview: "abc".into(),
                        total_bytes: 100_000,
                    },
                ),
                ("born", DbValue::Date("2024-01-02".into())),
                ("unknown", DbValue::int64(1)),
            ]),
            "name",
            DbValue::Text("x".into()),
        ));
        let plan = build_changeset_plan(&cs, SqlDialect::Postgres).unwrap();
        assert_eq!(
            plan.statements[0].sql,
            "UPDATE \"t\" SET \"name\" = 'x' WHERE \"born\" = '2024-01-02' AND \
             \"docb\" = '{\"a\":1}'::jsonb AND \"id\" = -5 AND \"name\" = 'O''Brien' AND \
             \"note\" IS NULL"
        );
        assert_eq!(plan.statements[0].expected_rows, Some(1));
        let skipped =
            "Skipped 4 non-comparable/truncated column(s) from WHERE: big, doc, score, unknown";
        assert!(plan.warnings.iter().any(|w| w == skipped));
    }

    #[test]
    fn all_columns_without_comparable_column_is_blocked() {
        let mut cs = changeset(RowIdentityMode::AllColumns, &[]);
        cs.column_types = types(&[("payload", "BLOB")]);
        cs.deletes
            .push(delete(values(&[("payload", DbValue::bytes(&[1, 2, 3]))])));
        let err = build_changeset_plan(&cs, SqlDialect::Sqlite).unwrap_err();
        assert!(err.to_string().contains("No comparable columns"));
    }

    #[test]
    fn identical_deletes_merge_into_one_statement_expecting_n_rows() {
        let mut cs = changeset(RowIdentityMode::AllColumns, &[]);
        cs.column_types = types(&[("a", "INTEGER"), ("b", "TEXT")]);
        let row = values(&[("a", DbValue::int64(1)), ("b", DbValue::Text("A".into()))]);
        cs.deletes.push(delete(row.clone()));
        cs.deletes.push(delete(row));
        let plan = build_changeset_plan(&cs, SqlDialect::Sqlite).unwrap();
        assert_eq!(plan.statements.len(), 1);
        assert_eq!(
            plan.statements[0].sql,
            "DELETE FROM \"t\" WHERE \"a\" = 1 AND \"b\" = 'A'"
        );
        assert_eq!(plan.statements[0].expected_rows, Some(2));
    }

    #[test]
    fn explicit_expected_rows_is_kept() {
        let mut cs = changeset(RowIdentityMode::AllColumns, &[]);
        cs.column_types = types(&[("a", "INTEGER")]);
        let mut del = delete(values(&[("a", DbValue::int64(1))]));
        del.expected_rows = Some(3);
        cs.deletes.push(del);
        let plan = build_changeset_plan(&cs, SqlDialect::Sqlite).unwrap();
        assert_eq!(plan.statements[0].expected_rows, Some(3));
    }

    #[test]
    fn hidden_row_id_per_dialect_adds_original_values() {
        let cases = [
            (
                SqlDialect::Sqlite,
                DbValue::int64(7),
                "DELETE FROM \"t\" WHERE _rowid_ = 7 AND \"a\" = 1",
            ),
            (
                SqlDialect::DuckDb,
                DbValue::int64(7),
                "DELETE FROM \"t\" WHERE rowid = 7 AND \"a\" = 1",
            ),
            (
                SqlDialect::Postgres,
                DbValue::Text("16384:(0,12)".into()),
                "DELETE FROM \"t\" WHERE tableoid = 16384 AND ctid = '(0,12)'::tid AND \"a\" = 1",
            ),
            (
                SqlDialect::Oracle,
                DbValue::Text("AAAR3sAAEAAAACXAAA".into()),
                "DELETE FROM \"t\" WHERE ROWID = CHARTOROWID('AAAR3sAAEAAAACXAAA') AND \"a\" = 1",
            ),
        ];
        for (dialect, locator, expected) in cases {
            let mut cs = changeset(RowIdentityMode::HiddenRowId, &[]);
            cs.column_types = types(&[("a", "INTEGER")]);
            let mut del = delete(values(&[("a", DbValue::int64(1))]));
            del.row_locator = Some(locator);
            cs.deletes.push(del);
            let plan = build_changeset_plan(&cs, dialect).unwrap();
            assert_eq!(plan.statements[0].sql, expected, "{dialect:?}");
            assert_eq!(plan.statements[0].expected_rows, Some(1));
        }
    }

    #[test]
    fn sqlite_rowid_alias_skips_shadowed_names() {
        assert_eq!(sqlite_rowid_alias(["a", "b"]), Some("_rowid_"));
        assert_eq!(sqlite_rowid_alias(["_ROWID_", "b"]), Some("rowid"));
        assert_eq!(sqlite_rowid_alias(["_rowid_", "RowId"]), Some("oid"));
        assert_eq!(sqlite_rowid_alias(["_rowid_", "rowid", "oid"]), None);
    }

    #[test]
    fn malformed_row_locators_are_rejected() {
        let bad = [
            (SqlDialect::Sqlite, DbValue::Text("1 OR 1=1".into())),
            (SqlDialect::Sqlite, DbValue::Int64("1 OR 1=1".into())),
            (
                SqlDialect::Postgres,
                DbValue::Text("1:(0,1)' OR '1'='1".into()),
            ),
            (SqlDialect::Postgres, DbValue::Text("(0,1)".into())),
            (SqlDialect::Postgres, DbValue::int64(1)),
            (
                SqlDialect::Oracle,
                DbValue::Text("AAAR3s') OR ('1'='1".into()),
            ),
            (SqlDialect::Oracle, DbValue::Text("AAAR3sAAEAAAACX".into())),
            (SqlDialect::MySql, DbValue::int64(1)),
        ];
        for (dialect, locator) in bad {
            let mut cs = changeset(RowIdentityMode::HiddenRowId, &[]);
            cs.column_types = types(&[("a", "INTEGER")]);
            let mut del = delete(values(&[("a", DbValue::int64(1))]));
            del.row_locator = Some(locator.clone());
            cs.deletes.push(del);
            assert!(
                build_changeset_plan(&cs, dialect).is_err(),
                "{dialect:?} accepted {locator:?}"
            );
        }
    }

    #[test]
    fn hidden_row_id_alone_is_never_enough() {
        // Row ids are reused (SQLite max+1, Postgres ctid slots): without at least
        // one original value the statement could hit another row.
        let mut cs = changeset(RowIdentityMode::HiddenRowId, &[]);
        cs.column_types = types(&[("score", "double precision")]);
        let mut del = delete(values(&[("score", DbValue::Float64(1.5))]));
        del.row_locator = Some(DbValue::Text("16384:(0,1)".into()));
        cs.deletes.push(del);
        let err = build_changeset_plan(&cs, SqlDialect::Postgres).unwrap_err();
        assert!(err.to_string().contains("No comparable columns"));
    }

    #[test]
    fn mssql_text_literals_are_unicode() {
        let mut cs = changeset(RowIdentityMode::AllColumns, &[]);
        cs.column_types = types(&[("name", "nvarchar")]);
        cs.updates.push(update(
            values(&[("name", DbValue::Text("Nguyễn".into()))]),
            "name",
            DbValue::Text("Trần".into()),
        ));
        let plan = build_changeset_plan(&cs, SqlDialect::Mssql).unwrap();
        assert_eq!(
            plan.statements[0].sql,
            "UPDATE [t] SET [name] = N'Trần' WHERE [name] = N'Nguyễn'"
        );
    }

    #[test]
    fn hidden_row_id_without_locator_is_rejected() {
        let mut cs = changeset(RowIdentityMode::HiddenRowId, &[]);
        cs.column_types = types(&[("a", "INTEGER")]);
        cs.deletes.push(delete(values(&[("a", DbValue::int64(1))])));
        assert!(build_changeset_plan(&cs, SqlDialect::Sqlite).is_err());
    }

    #[test]
    fn comparability_allowlist_per_dialect() {
        let text = DbValue::Text("x".into());
        assert!(is_comparable_for_where(
            Some("varchar(10)"),
            &text,
            SqlDialect::MySql
        ));
        assert!(!is_comparable_for_where(
            Some("text"),
            &text,
            SqlDialect::MySql
        ));
        assert!(!is_comparable_for_where(
            Some("json"),
            &text,
            SqlDialect::MySql
        ));
        assert!(is_comparable_for_where(
            Some("int(11) unsigned"),
            &DbValue::int64(1),
            SqlDialect::MySql
        ));
        assert!(!is_comparable_for_where(
            Some("ntext"),
            &text,
            SqlDialect::Mssql
        ));
        assert!(!is_comparable_for_where(
            Some("datetime"),
            &text,
            SqlDialect::Mssql
        ));
        assert!(is_comparable_for_where(
            Some("NVARCHAR2(20)"),
            &text,
            SqlDialect::Oracle
        ));
        assert!(!is_comparable_for_where(
            Some("CLOB"),
            &text,
            SqlDialect::Oracle
        ));
        assert!(!is_comparable_for_where(
            Some("json"),
            &text,
            SqlDialect::Postgres
        ));
        assert!(!is_comparable_for_where(
            Some("double precision"),
            &text,
            SqlDialect::Postgres
        ));
        // No declared type: values compare exactly (floats are excluded per value).
        assert!(is_comparable_for_where(Some(""), &text, SqlDialect::Sqlite));
        assert!(!is_comparable_for_where(
            Some(""),
            &DbValue::Float64(1.5),
            SqlDialect::Sqlite
        ));
        assert!(is_comparable_for_where(
            Some("DATETIME"),
            &text,
            SqlDialect::Sqlite
        ));
        assert!(!is_comparable_for_where(
            Some("REAL"),
            &text,
            SqlDialect::Sqlite
        ));
        assert!(!is_comparable_for_where(None, &text, SqlDialect::Sqlite));
        // NULL only needs a known column.
        assert!(is_comparable_for_where(
            Some("BLOB"),
            &DbValue::Null,
            SqlDialect::Sqlite
        ));
        // Large binary values are excluded even on an allowed type.
        assert!(!is_comparable_for_where(
            Some("bytea"),
            &DbValue::bytes(&[0u8; 2048]),
            SqlDialect::Postgres
        ));
    }

    #[test]
    fn row_locator_where_matches_changeset_rules() {
        let locator = RowLocator {
            mode: RowIdentityMode::HiddenRowId,
            match_values: values(&[("a", DbValue::int64(1)), ("f", DbValue::Float64(0.5))]),
            row_locator: Some(DbValue::int64(3)),
            column_types: types(&[("a", "INTEGER"), ("f", "REAL")]),
        };
        assert_eq!(
            build_row_locator_where(&locator, SqlDialect::Sqlite).unwrap(),
            "_rowid_ = 3 AND \"a\" = 1"
        );
    }

    #[test]
    fn page_sql_gets_row_id_as_last_column() {
        let sql =
            build_select_page_sql(None, "t", Some("\"a\" = 1"), &[], 51, 0, SqlDialect::Sqlite);
        assert_eq!(
            select_page_with_row_id(
                &sql,
                None,
                "t",
                &HiddenRowIdKind::SqliteRowid {
                    alias: "rowid".into()
                }
            )
            .unwrap(),
            "SELECT *, rowid FROM \"t\" WHERE (\"a\" = 1) LIMIT 51"
        );
        let pg = build_select_page_sql(Some("s"), "t", None, &[], 51, 0, SqlDialect::Postgres);
        assert_eq!(
            select_page_with_row_id(&pg, Some("s"), "t", &HiddenRowIdKind::PgCtid).unwrap(),
            "SELECT *, tableoid::oid::text || ':' || ctid::text FROM \"s\".\"t\" LIMIT 51"
        );
        let (ora, _) =
            build_oracle_select_page_sql_bound(Some("HR"), "EMP", None, &[], 51, 0, None);
        assert_eq!(
            select_page_with_row_id(&ora, Some("HR"), "EMP", &HiddenRowIdKind::OracleRowid)
                .unwrap(),
            "SELECT t.*, ROWIDTOCHAR(t.ROWID) FROM \"HR\".\"EMP\" t OFFSET :1 ROWS FETCH NEXT :2 ROWS ONLY"
        );
        let bad_alias = HiddenRowIdKind::SqliteRowid {
            alias: "1; DROP TABLE t".into(),
        };
        assert!(select_page_with_row_id(&sql, None, "t", &bad_alias).is_none());
    }
}

#[cfg(test)]
mod comment_ddl_tests {
    use super::*;

    fn col(name: &str, data_type: &str, comment: Option<&str>) -> ColumnDef {
        ColumnDef {
            name: name.into(),
            data_type: data_type.into(),
            nullable: false,
            default_value: None,
            is_primary_key: false,
            is_auto_increment: false,
            comment: comment.map(ToString::to_string),
            ordinal_position: 1,
        }
    }

    #[test]
    fn postgres_create_and_alter_comments() {
        let spec = CreateTableSpec {
            schema: Some("public".into()),
            name: "users".into(),
            columns: vec![col("email", "text", Some("User's login email"))],
            foreign_keys: vec![],
            indexes: vec![],
            comment: Some("App users".into()),
        };
        let stmts = build_create_table_sql(&spec, SqlDialect::Postgres);
        assert_eq!(stmts.len(), 3);
        assert_eq!(
            stmts[1],
            "COMMENT ON TABLE \"public\".\"users\" IS 'App users'"
        );
        assert_eq!(
            stmts[2],
            "COMMENT ON COLUMN \"public\".\"users\".\"email\" IS 'User''s login email'"
        );

        let alter = TableAlterSpec {
            schema: Some("public".into()),
            table: "users".into(),
            operations: vec![
                TableAlterOp::AddColumn {
                    column: col("bio", "text", Some("Short bio")),
                },
                TableAlterOp::SetColumnComment {
                    name: "email".into(),
                    comment: None,
                    column: None,
                },
                TableAlterOp::SetTableComment {
                    comment: Some("Updated table note".into()),
                },
            ],
        };
        let alter_stmts = build_alter_table_sql(&alter, SqlDialect::Postgres);
        assert_eq!(
            alter_stmts,
            vec![
                "ALTER TABLE \"public\".\"users\" ADD COLUMN \"bio\" text NOT NULL",
                "COMMENT ON COLUMN \"public\".\"users\".\"bio\" IS 'Short bio'",
                "COMMENT ON COLUMN \"public\".\"users\".\"email\" IS NULL",
                "COMMENT ON TABLE \"public\".\"users\" IS 'Updated table note'",
            ]
        );
    }

    #[test]
    fn oracle_clears_comments_with_empty_string_not_null() {
        let alter = TableAlterSpec {
            schema: Some("HR".into()),
            table: "EMP".into(),
            operations: vec![
                TableAlterOp::AddColumn {
                    column: col("NOTE", "VARCHAR2(200)", Some("Ghi chú nhân viên")),
                },
                TableAlterOp::SetColumnComment {
                    name: "NOTE".into(),
                    comment: None,
                    column: None,
                },
                TableAlterOp::SetTableComment { comment: None },
            ],
        };
        assert_eq!(
            build_alter_table_sql(&alter, SqlDialect::Oracle),
            vec![
                "ALTER TABLE \"HR\".\"EMP\" ADD \"NOTE\" VARCHAR2(200) NOT NULL",
                "COMMENT ON COLUMN \"HR\".\"EMP\".\"NOTE\" IS 'Ghi chú nhân viên'",
                "COMMENT ON COLUMN \"HR\".\"EMP\".\"NOTE\" IS ''",
                "COMMENT ON TABLE \"HR\".\"EMP\" IS ''",
            ]
        );
    }

    #[test]
    fn mysql_inlines_column_and_table_comments() {
        let mut status_col = col("status", "varchar(20)", Some("Order status"));
        status_col.default_value = Some("pending".into());
        let spec = CreateTableSpec {
            schema: Some("shop".into()),
            name: "orders".into(),
            columns: vec![status_col.clone()],
            foreign_keys: vec![],
            indexes: vec![],
            comment: Some("Customer orders".into()),
        };
        let stmts = build_create_table_sql(&spec, SqlDialect::MySql);
        assert_eq!(stmts.len(), 1);
        let col_sql = "`status` varchar(20) NOT NULL DEFAULT 'pending' COMMENT 'Order status'";
        assert!(stmts[0].contains(col_sql));
        assert!(stmts[0].ends_with("COMMENT = 'Customer orders'"));

        let alter = TableAlterSpec {
            schema: Some("shop".into()),
            table: "orders".into(),
            operations: vec![
                TableAlterOp::SetColumnComment {
                    name: "status".into(),
                    comment: Some("Trạng thái đơn".into()),
                    column: Some(status_col.clone()),
                },
                TableAlterOp::SetColumnComment {
                    name: "status".into(),
                    comment: None,
                    column: Some(status_col),
                },
                TableAlterOp::SetTableComment {
                    comment: Some("Bảng đơn hàng".into()),
                },
            ],
        };
        assert_eq!(
            build_alter_table_sql(&alter, SqlDialect::MySql),
            vec![
                "ALTER TABLE `shop`.`orders` MODIFY COLUMN `status` varchar(20) NOT NULL DEFAULT 'pending' COMMENT 'Trạng thái đơn'",
                "ALTER TABLE `shop`.`orders` MODIFY COLUMN `status` varchar(20) NOT NULL DEFAULT 'pending' COMMENT ''",
                "ALTER TABLE `shop`.`orders` COMMENT = 'Bảng đơn hàng'",
            ]
        );
    }

    #[test]
    fn mssql_uses_extended_properties_with_unicode_literals() {
        let alter = TableAlterSpec {
            schema: None,
            table: "users".into(),
            operations: vec![
                TableAlterOp::AddColumn {
                    column: col("full_name", "nvarchar(100)", Some("Họ tên")),
                },
                TableAlterOp::SetColumnComment {
                    name: "full_name".into(),
                    comment: Some("Tên đầy đủ".into()),
                    column: None,
                },
                TableAlterOp::SetColumnComment {
                    name: "full_name".into(),
                    comment: None,
                    column: None,
                },
            ],
        };
        let stmts = build_alter_table_sql(&alter, SqlDialect::Mssql);
        assert_eq!(stmts.len(), 4);
        assert_eq!(
            stmts[0],
            "ALTER TABLE [users] ADD [full_name] nvarchar(100) NOT NULL"
        );
        let prefix = "EXEC sp_addextendedproperty @name = N'MS_Description', @value = N'Họ tên'";
        assert!(stmts[1].starts_with(prefix));
        assert!(stmts[1].contains("@level0name = N'dbo'"));
        assert!(stmts[2].contains("sp_updateextendedproperty"));
        assert!(stmts[2].contains("sp_addextendedproperty"));
        assert!(stmts[2].contains("@value = N'Tên đầy đủ'"));
        assert!(stmts[3].contains("sp_dropextendedproperty"));
    }

    #[test]
    fn duckdb_clickhouse_and_sqlite_comments() {
        let set_col = TableAlterOp::SetColumnComment {
            name: "amount".into(),
            comment: Some("Total in VND".into()),
            column: None,
        };
        let duck = build_alter_table_sql(
            &TableAlterSpec {
                schema: Some("main".into()),
                table: "sales".into(),
                operations: vec![set_col.clone()],
            },
            SqlDialect::DuckDb,
        );
        assert_eq!(
            duck,
            vec!["COMMENT ON COLUMN \"main\".\"sales\".\"amount\" IS 'Total in VND'"]
        );

        let ch = build_alter_table_sql(
            &TableAlterSpec {
                schema: None,
                table: "events".into(),
                operations: vec![set_col.clone()],
            },
            SqlDialect::ClickHouse,
        );
        assert_eq!(
            ch,
            vec!["ALTER TABLE \"events\" COMMENT COLUMN \"amount\" 'Total in VND'"]
        );

        let sqlite = build_alter_table_sql(
            &TableAlterSpec {
                schema: None,
                table: "items".into(),
                operations: vec![set_col],
            },
            SqlDialect::Sqlite,
        );
        assert!(sqlite[0].starts_with("-- SQLite does not natively support column comments"));
    }
}
