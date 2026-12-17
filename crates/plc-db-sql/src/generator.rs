use crate::dialect::SqlDialect;
use plc_db_core::{
    ChangesetPreview, ColumnDef, ColumnSort, CreateTableSpec, DbError, DbResult, DbValue,
    KeysetCursor, SortDirection, TableAlterOp, TableAlterSpec, TableChangeSet,
};
use std::collections::BTreeMap;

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
/// for a `TableChangeSet`, verifying primary key integrity before applying.
pub fn build_changeset_preview(
    changeset: &TableChangeSet,
    dialect: SqlDialect,
) -> DbResult<ChangesetPreview> {
    if changeset.is_empty() {
        return Ok(ChangesetPreview {
            statements: vec![],
            full_script: String::new(),
            warnings: vec![],
        });
    }

    let mut warnings = Vec::new();
    let mut statements = Vec::new();
    let target = dialect.quote_table(changeset.schema.as_deref(), &changeset.table);

    if changeset.primary_key_columns.is_empty()
        && (!changeset.updates.is_empty() || !changeset.deletes.is_empty())
    {
        return Err(DbError::InvalidChangeset(format!(
            "Table '{}' has no Primary Key; inline UPDATE/DELETE is blocked for safety.",
            changeset.table
        )));
    }

    // 1. Deletes
    for del in &changeset.deletes {
        let where_pk = build_pk_where(&del.primary_key, dialect)?;
        statements.push(format!("DELETE FROM {target} WHERE {where_pk}"));
    }

    // 2. Updates
    for upd in &changeset.updates {
        if upd.changes.is_empty() {
            continue;
        }
        let where_pk = build_pk_where(&upd.primary_key, dialect)?;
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
        statements.push(format!(
            "UPDATE {target} SET {} WHERE {where_pk}",
            sets.join(", ")
        ));
    }

    // 3. Inserts
    for ins in &changeset.inserts {
        if ins.values.is_empty() {
            warnings.push(format!(
                "Skipping empty inserted row '{}'",
                ins.client_row_id
            ));
            continue;
        }
        let cols: Vec<String> = ins.values.keys().cloned().collect();
        let vals: Vec<DbValue> = ins.values.values().cloned().collect();
        statements.push(build_insert_sql(
            changeset.schema.as_deref(),
            &changeset.table,
            &cols,
            &vals,
            dialect,
        ));
    }

    let full_script = statements
        .iter()
        .map(|s| format!("{s};"))
        .collect::<Vec<_>>()
        .join("\n");

    Ok(ChangesetPreview {
        statements,
        full_script,
        warnings,
    })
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
        if let Some(on_del) = &fk.on_delete {
            fk_sql.push_str(&format!(" ON DELETE {on_del}"));
        }
        if let Some(on_upd) = &fk.on_update {
            fk_sql.push_str(&format!(" ON UPDATE {on_upd}"));
        }
        parts.push(fk_sql);
    }

    let mut statements = vec![format!(
        "CREATE TABLE {target} (\n  {}\n)",
        parts.join(",\n  ")
    )];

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
                    statements.push(format!(
                        "EXEC sp_rename {}, {}",
                        dialect.quote_string(&spec.table),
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
            }
            TableAlterOp::DropColumn { name } => {
                statements.push(format!(
                    "ALTER TABLE {target} DROP COLUMN {}",
                    dialect.quote_ident(name)
                ));
            }
            TableAlterOp::RenameColumn { old_name, new_name } => match dialect {
                SqlDialect::Mssql => {
                    statements.push(format!(
                        "EXEC sp_rename {}, {}, 'COLUMN'",
                        dialect.quote_string(&format!("{}.{old_name}", spec.table)),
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
                    statements.push(format!(
                        "ALTER TABLE {target} ALTER COLUMN {col} TYPE {}",
                        column.data_type
                    ));
                    let null_action = if column.nullable {
                        "DROP NOT NULL"
                    } else {
                        "SET NOT NULL"
                    };
                    statements.push(format!(
                        "ALTER TABLE {target} ALTER COLUMN {col} {null_action}"
                    ));
                    if let Some(def) = &column.default_value {
                        statements.push(format!(
                            "ALTER TABLE {target} ALTER COLUMN {col} SET DEFAULT {def}"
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
                    statements.push(format!(
                        "ALTER TABLE {target} ALTER COLUMN {} {} {null_kw}",
                        dialect.quote_ident(&column.name),
                        column.data_type
                    ));
                }
                SqlDialect::Oracle => {
                    statements.push(format!(
                        "ALTER TABLE {target} MODIFY ({})",
                        format_column_def(column, dialect)
                    ));
                }
                _ => {
                    statements.push(format!(
                        "-- SQLite requires table recreation to modify column '{}'; review before applying",
                        column.name
                    ));
                }
            },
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
                statements.push(format!(
                    "ALTER TABLE {target} ADD CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {ref_target} ({})",
                    dialect.quote_ident(&fk.name),
                    cols.join(", "),
                    ref_cols.join(", ")
                ));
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
        }
    }

    statements
}

fn format_column_def(col: &ColumnDef, dialect: SqlDialect) -> String {
    let mut parts = vec![dialect.quote_ident(&col.name), col.data_type.clone()];
    if dialect == SqlDialect::Oracle {
        // Oracle grammar: <type> [DEFAULT expr | GENERATED … AS IDENTITY] [NOT NULL]
        if col.is_auto_increment {
            parts.push("GENERATED BY DEFAULT AS IDENTITY".into());
        } else if let Some(def) = col.default_value.as_deref().filter(|d| !d.is_empty()) {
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
    if let Some(def) = col.default_value.as_deref().filter(|d| !d.is_empty()) {
        parts.push(format!("DEFAULT {def}"));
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

pub fn build_drop_table_sql(schema: Option<&str>, table: &str, dialect: SqlDialect) -> String {
    let target = dialect.quote_table(schema, table);
    format!("DROP TABLE {target}")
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
