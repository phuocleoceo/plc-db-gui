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
    if !matches!(dialect, SqlDialect::Mssql) {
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

    // MSSQL lexicographical expansion: (c1 > v1) OR (c1 = v1 AND c2 > v2) ...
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
        SqlDialect::Mssql => {
            let full = match schema.filter(|s| !s.is_empty()) {
                Some(s) => format!("{s}.{table}"),
                None => format!("dbo.{table}"),
            };
            let full_lit = dialect.quote_string(&full);
            Some(format!(
                "SELECT CAST(SUM(row_count) AS BIGINT) FROM sys.dm_db_partition_stats \
                 WHERE object_id = OBJECT_ID({full_lit}) AND index_id IN (0, 1)"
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
                let kw = if dialect == SqlDialect::Mssql {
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
