use crate::{
    apply_page_structure, build_cell_inspector_payload, empty_query_result,
    fetch_page_with_row_ids, full_cell_sql, group_cached_tables, row_id_page_sql, take_single_cell,
    trim_page_sentinel, StructureCache,
};
use async_trait::async_trait;
use duckdb::{types::ValueRef, AccessMode, Config, Connection, InterruptHandle};
use plc_db_core::{
    CachedColumnMeta, CellInspectorPayload, CheckedStatement, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef,
    HiddenRowIdKind, PrimaryKeyDef, QueryResult, RowLocator, SchemaCache, SchemaInfo,
    TableCountResult, TableDataRequest, TableKind, TableRef, TableStructure, TableSummary,
    UniqueConstraintDef,
};
use plc_db_sql::{build_count_sql, build_select_page_sql_with_keyset, SqlDialect};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub struct DuckDbDriver;

pub struct DuckDbSession {
    conn: Arc<Mutex<Connection>>,
    /// Taken at connect, so cancel / count timeouts never lock the connection.
    interrupt: Arc<InterruptHandle>,
    read_only: bool,
    structure_cache: StructureCache,
}

/// Anything that is not a plain read may change table structure.
fn may_change_structure(sql: &str) -> bool {
    let head = sql.trim_start().get(..6).unwrap_or("").to_ascii_uppercase();
    !(head.starts_with("SELECT") || head.starts_with("WITH") || head.starts_with("FROM"))
}

fn strip_ident_quotes(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].replace("\"\"", "\"")
    } else {
        trimmed.to_string()
    }
}

/// Parses DuckDB's `FOREIGN KEY (c1, c2) REFERENCES [schema.]parent(r1, r2)` constraint text.
fn parse_duckdb_fk(
    table: &str,
    default_schema: &str,
    idx: i64,
    text: &str,
) -> Option<ForeignKeyDef> {
    let upper = text.to_ascii_uppercase();
    let ref_pos = upper.find("REFERENCES")?;
    let lhs = &text[..ref_pos];
    let rhs = text[ref_pos + "REFERENCES".len()..].trim();

    let l_open = lhs.find('(')?;
    let l_close = lhs.rfind(')')?;
    if l_close <= l_open {
        return None;
    }
    let columns: Vec<String> = lhs[l_open + 1..l_close]
        .split(',')
        .map(strip_ident_quotes)
        .filter(|s| !s.is_empty())
        .collect();
    if columns.is_empty() {
        return None;
    }

    let r_open = rhs.find('(')?;
    let r_close = rhs.find(')')?;
    if r_close <= r_open {
        return None;
    }
    let target_raw = rhs[..r_open].trim();
    let (ref_schema, ref_table) = match target_raw.rsplit_once('.') {
        Some((s, t)) => (Some(strip_ident_quotes(s)), strip_ident_quotes(t)),
        None => (
            Some(default_schema.to_string()),
            strip_ident_quotes(target_raw),
        ),
    };
    if ref_table.is_empty() {
        return None;
    }
    let ref_columns: Vec<String> = rhs[r_open + 1..r_close]
        .split(',')
        .map(strip_ident_quotes)
        .filter(|s| !s.is_empty())
        .collect();

    Some(ForeignKeyDef {
        name: format!("fk_{table}_{idx}"),
        columns,
        ref_schema,
        ref_table,
        ref_columns,
        on_update: None,
        on_delete: None,
    })
}

fn query_failed(e: duckdb::Error) -> DbError {
    if is_interrupted(&e) {
        return DbError::Cancelled;
    }
    DbError::QueryFailed {
        message: e.to_string(),
        line: None,
        col: None,
        detail: None,
    }
}

fn is_interrupted(e: &duckdb::Error) -> bool {
    e.to_string().to_ascii_lowercase().contains("interrupt")
}

impl DuckDbSession {
    async fn cached_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let schema_key = schema.unwrap_or("main");
        if let Some(hit) = self.structure_cache.get(schema_key, table) {
            return Ok(hit);
        }
        let structure = self.get_table_structure(schema, table).await?;
        self.structure_cache.put(schema_key, table, &structure);
        Ok(structure)
    }
}

#[async_trait]
impl DbDriver for DuckDbDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::DuckDb
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let path = config
            .file_path
            .clone()
            .or_else(|| config.database.clone())
            .unwrap_or_else(|| ":memory:".to_string());
        let read_only = config.read_only;

        let conn = tokio::task::spawn_blocking(move || {
            if path == ":memory:" {
                Connection::open_in_memory()
            } else if read_only {
                // A read-only open also lets several processes share the file.
                Config::default()
                    .access_mode(AccessMode::ReadOnly)
                    .and_then(|cfg| Connection::open_with_flags(&path, cfg))
            } else {
                Connection::open(&path)
            }
            .map_err(|e| DbError::ConnectionFailed(format!("DuckDB open failed: {e}")))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;

        let interrupt = conn.interrupt_handle();
        Ok(Arc::new(DuckDbSession {
            conn: Arc::new(Mutex::new(conn)),
            interrupt,
            read_only,
            structure_cache: StructureCache::default(),
        }))
    }

    async fn test_connection(&self, config: &ConnectionConfig) -> DbResult<ConnectionTestResult> {
        let start = Instant::now();
        let session = self.connect(config).await?;
        let version = session.server_version().await?;
        Ok(ConnectionTestResult {
            success: true,
            server_version: Some(format!("DuckDB {version}")),
            latency_ms: start.elapsed().as_millis() as u64,
            message: "Successfully opened DuckDB database".into(),
        })
    }
}

/// `grid` builds previews for large text / blobs from the borrowed value without
/// copying (or base64-encoding) the whole payload.
fn duck_val_to_db_value(v: ValueRef<'_>, grid: bool) -> DbValue {
    match v {
        ValueRef::Null => DbValue::Null,
        ValueRef::Boolean(b) => DbValue::Bool(b),
        ValueRef::TinyInt(i) => DbValue::int64(i64::from(i)),
        ValueRef::SmallInt(i) => DbValue::int64(i64::from(i)),
        ValueRef::Int(i) => DbValue::int64(i64::from(i)),
        ValueRef::BigInt(i) => DbValue::int64(i),
        ValueRef::Float(f) => DbValue::Float64(f64::from(f)),
        ValueRef::Double(f) => DbValue::Float64(f),
        ValueRef::Text(bytes) if grid => DbValue::text_for_grid(&String::from_utf8_lossy(bytes)),
        ValueRef::Text(bytes) => DbValue::Text(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) if grid => DbValue::bytes_for_grid(bytes),
        ValueRef::Blob(bytes) => DbValue::bytes(bytes),
        other if grid => DbValue::Text(format!("{other:?}")).into_grid_preview(),
        other => DbValue::Text(format!("{other:?}")),
    }
}

#[async_trait]
impl DbSession for DuckDbSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::DuckDb
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            guard
                .query_row("SELECT 1", [], |_| Ok(()))
                .map_err(|e| DbError::ConnectionFailed(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn server_version(&self) -> DbResult<String> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            guard
                .query_row("SELECT version()", [], |r| r.get::<_, String>(0))
                .map_err(|e| DbError::Internal(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        Ok(vec![DatabaseInfo {
            name: "main".into(),
            size_bytes: None,
            is_default: true,
        }])
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        Ok(vec![SchemaInfo {
            name: "main".into(),
            database: Some("main".into()),
        }])
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let target_schema = schema.unwrap_or("main").to_string();
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT table_schema, table_name, table_type \
                     FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([target_schema], |r| {
                    let s: String = r.get(0)?;
                    let n: String = r.get(1)?;
                    let t: String = r.get(2)?;
                    Ok(TableSummary {
                        schema: Some(s),
                        name: n,
                        kind: if t.contains("VIEW") {
                            TableKind::View
                        } else {
                            TableKind::Table
                        },
                        row_count_estimate: None,
                        comment: None,
                        is_partitioned: false,
                        partition_parent: None,
                    })
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| DbError::Internal(e.to_string()))?);
            }
            Ok(out)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let target_schema = schema.unwrap_or("main").to_string();
        let table_name = table.to_string();
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT column_name, data_type, is_nullable, column_default, ordinal_position \
                     FROM information_schema.columns \
                     WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([&target_schema, &table_name], |r| {
                    Ok(ColumnDef {
                        name: r.get(0)?,
                        data_type: r.get(1)?,
                        nullable: r.get::<_, String>(2)? == "YES",
                        default_value: r.get(3)?,
                        is_primary_key: false,
                        is_auto_increment: false,
                        comment: None,
                        ordinal_position: r.get::<_, i32>(4)? as u32,
                    })
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let mut cols = Vec::new();
            for row in rows {
                cols.push(row.map_err(|e| DbError::Internal(e.to_string()))?);
            }
            // PK columns (duckdb_constraints keeps them as a list, in key order).
            let pk_cols: Vec<String> = guard
                .prepare(
                    "SELECT unnest(constraint_column_names) FROM duckdb_constraints() \
                     WHERE constraint_type = 'PRIMARY KEY' AND schema_name = ? AND table_name = ?",
                )
                .and_then(|mut stmt| {
                    stmt.query_map([&target_schema, &table_name], |r| r.get::<_, String>(0))?
                        .collect()
                })
                .unwrap_or_default();
            for col in &mut cols {
                col.is_primary_key = pk_cols.contains(&col.name);
            }
            // Column comments from `duckdb_columns()` (best-effort across DuckDB versions).
            let col_comments: HashMap<String, String> = guard
                .prepare(
                    "SELECT column_name, comment FROM duckdb_columns() \
                     WHERE schema_name = ? AND table_name = ? AND comment IS NOT NULL",
                )
                .and_then(|mut stmt| {
                    stmt.query_map([&target_schema, &table_name], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect()
                })
                .unwrap_or_default();
            for col in &mut cols {
                if let Some(c) = col_comments.get(&col.name).filter(|c| !c.is_empty()) {
                    col.comment = Some(c.clone());
                }
            }
            let table_comment: Option<String> = guard
                .query_row(
                    "SELECT comment FROM duckdb_tables() \
                     WHERE schema_name = ? AND table_name = ? AND comment IS NOT NULL",
                    [&target_schema, &table_name],
                    |r| r.get::<_, String>(0),
                )
                .ok()
                .filter(|c| !c.is_empty());
            // Foreign keys from `duckdb_constraints()` (`constraint_text` form).
            let fk_texts: Vec<(i64, String)> = guard
                .prepare(
                    "SELECT constraint_index, constraint_text FROM duckdb_constraints() \
                     WHERE constraint_type = 'FOREIGN KEY' AND schema_name = ? AND table_name = ?",
                )
                .and_then(|mut stmt| {
                    stmt.query_map([&target_schema, &table_name], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect()
                })
                .unwrap_or_default();
            let foreign_keys: Vec<ForeignKeyDef> = fk_texts
                .into_iter()
                .filter_map(|(idx, text)| parse_duckdb_fk(&table_name, &target_schema, idx, &text))
                .collect();
            let primary_key = (!pk_cols.is_empty()).then(|| PrimaryKeyDef {
                name: Some(format!("{table_name}_pkey")),
                columns: pk_cols,
            });
            // UNIQUE constraints (U2-05): one row per key column with its position.
            let mut unique_rows: Vec<(i64, String, i64)> = guard
                .prepare(
                    "SELECT constraint_index, unnest(constraint_column_names), \
                            unnest(range(1, len(constraint_column_names) + 1)) \
                     FROM duckdb_constraints() \
                     WHERE constraint_type = 'UNIQUE' AND schema_name = ? AND table_name = ?",
                )
                .and_then(|mut stmt| {
                    stmt.query_map([&target_schema, &table_name], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })?
                    .collect()
                })
                .unwrap_or_default();
            unique_rows.sort_by_key(|(idx, _, pos)| (*idx, *pos));
            let mut unique_constraints: Vec<UniqueConstraintDef> = Vec::new();
            let mut current: Option<i64> = None;
            for (idx, col, _) in unique_rows {
                if current != Some(idx) {
                    current = Some(idx);
                    unique_constraints.push(UniqueConstraintDef {
                        name: format!("{table_name}_unique_{idx}"),
                        columns: vec![],
                    });
                }
                if let Some(unique) = unique_constraints.last_mut() {
                    unique.columns.push(col);
                }
            }
            // Views are read-only; tables expose the `rowid` pseudo-column unless
            // a real column of that name shadows it (U2-01).
            let table_type: String = guard
                .query_row(
                    "SELECT table_type FROM information_schema.tables \
                     WHERE table_schema = ? AND table_name = ?",
                    [&target_schema, &table_name],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| "VIEW".into());
            // Views — and objects the lookup did not find — are read-only.
            let kind = if table_type == "BASE TABLE" || table_type == "LOCAL TEMPORARY" {
                TableKind::Table
            } else {
                TableKind::View
            };
            let rowid_shadowed = cols.iter().any(|c| c.name.eq_ignore_ascii_case("rowid"));
            let hidden_row_id = (kind == TableKind::Table && !rowid_shadowed)
                .then_some(HiddenRowIdKind::DuckDbRowid);
            Ok(TableStructure {
                schema: Some(target_schema),
                name: table_name,
                kind,
                columns: cols,
                primary_key,
                foreign_keys,
                indexes: vec![],
                unique_constraints,
                triggers: vec![],
                comment: table_comment,
                hidden_row_id,
                partition_strategy: None,
                partitions: vec![],
                partition_parent: None,
            })
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn list_referencing_tables(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<Vec<TableRef>> {
        let target_schema = schema.unwrap_or("main").to_string();
        let target_table = table.to_string();
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let rows: Vec<(String, String, i64, String)> = guard
                .prepare(
                    "SELECT schema_name, table_name, constraint_index, constraint_text \
                     FROM duckdb_constraints() \
                     WHERE constraint_type = 'FOREIGN KEY' \
                     ORDER BY schema_name, table_name",
                )
                .and_then(|mut stmt| {
                    stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    })?
                    .collect()
                })
                .unwrap_or_default();
            let mut out: Vec<TableRef> = Vec::new();
            for (src_schema, src_table, idx, text) in rows {
                let Some(fk) = parse_duckdb_fk(&src_table, &src_schema, idx, &text) else {
                    continue;
                };
                let ref_schema_matches = fk
                    .ref_schema
                    .as_deref()
                    .is_none_or(|s| s.eq_ignore_ascii_case(&target_schema));
                if ref_schema_matches && fk.ref_table.eq_ignore_ascii_case(&target_table) {
                    let candidate = TableRef {
                        schema: Some(src_schema),
                        name: src_table,
                    };
                    if !out.contains(&candidate) {
                        out.push(candidate);
                    }
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn get_ddl(
        &self,
        _object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let structure = self.get_table_structure(schema, name).await?;
        let spec = plc_db_core::CreateTableSpec {
            schema: structure.schema,
            name: structure.name,
            columns: structure.columns,
            foreign_keys: vec![],
            indexes: vec![],
            comment: structure.comment,
        };
        Ok(plc_db_sql::build_create_table_sql(&spec, SqlDialect::DuckDb).join(";\n") + ";")
    }

    async fn build_schema_cache(&self, _database: Option<&str>) -> DbResult<SchemaCache> {
        // Tables + ONE bulk column query (with PK flags) instead of a structure
        // lookup (spawn_blocking + lock + query) per table.
        let tables = self.list_tables(None, Some("main")).await?;
        let conn = Arc::clone(&self.conn);
        let columns = tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT c.table_schema, c.table_name, c.column_name, c.data_type, \
                            CASE WHEN pk.column_name IS NULL THEN 0 ELSE 1 END \
                     FROM information_schema.columns c \
                     LEFT JOIN ( \
                         SELECT DISTINCT database_name, schema_name, table_name, \
                                unnest(constraint_column_names) AS column_name \
                         FROM duckdb_constraints() WHERE constraint_type = 'PRIMARY KEY' \
                     ) pk ON pk.database_name = c.table_catalog AND pk.schema_name = c.table_schema \
                         AND pk.table_name = c.table_name AND pk.column_name = c.column_name \
                     WHERE c.table_schema = 'main' \
                     ORDER BY c.table_name, c.ordinal_position",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        CachedColumnMeta {
                            name: r.get(2)?,
                            data_type: r.get(3)?,
                            is_primary_key: r.get::<_, i32>(4)? == 1,
                        },
                    ))
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| DbError::Internal(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;
        Ok(SchemaCache {
            database: Some("main".into()),
            schemas: vec!["main".into()],
            tables: group_cached_tables(tables, columns),
            version: 1,
            partial: false,
            error: None,
            table_hashes: std::collections::HashMap::new(),
        })
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        if may_change_structure(sql) {
            self.structure_cache.clear();
        }
        let conn = Arc::clone(&self.conn);
        let sql_owned = sql.to_string();
        let max_rows = limits.max_rows.map(|m| m as usize);
        let grid = !limits.full_values;

        // Cancel -> duckdb_interrupt (stops a long scan / aggregation mid-way).
        let interrupt = Arc::clone(&self.interrupt);
        let cancel_watch = cancel.clone();
        let watcher = tokio::spawn(async move {
            cancel_watch.cancelled().await;
            interrupt.interrupt();
        });

        let res = tokio::task::spawn_blocking(move || {
            let start = Instant::now();
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            if cancel.is_cancelled() {
                return Err(DbError::Cancelled);
            }
            let mut stmt = guard.prepare(&sql_owned).map_err(query_failed)?;
            // Streaming execution: chunks are produced as rows are read, so a
            // `SELECT *` on a huge table stops after `max_rows + 1` rows instead of
            // materialising the whole result first (`query()` did).
            drop(stmt.stream_arrow([]).map_err(query_failed)?);
            let mut rows = stmt.raw_query();
            let col_count = rows.as_ref().map(|s| s.column_count()).unwrap_or(0);
            let columns: Vec<ColumnMeta> = (0..col_count)
                .map(|i| ColumnMeta {
                    name: rows
                        .as_ref()
                        .and_then(|s| s.column_name(i).ok())
                        .cloned()
                        .unwrap_or_else(|| format!("col_{i}")),
                    data_type: "ANY".into(),
                    nullable: true,
                    is_primary_key: false,
                    fk_ref_table: None,
                    fk_ref_column: None,
                    comment: None,
                })
                .collect();
            let mut out_rows = Vec::with_capacity(max_rows.unwrap_or(256).min(10_000));
            let mut has_more = false;
            let mut stepped = 0usize;
            while let Some(row) = rows.next().map_err(query_failed)? {
                stepped += 1;
                if stepped.is_multiple_of(256) && cancel.is_cancelled() {
                    return Err(DbError::Cancelled);
                }
                if let Some(limit) = max_rows {
                    if out_rows.len() >= limit {
                        has_more = true;
                        break;
                    }
                }
                let vals = (0..col_count)
                    .map(|i| duck_val_to_db_value(row.get_ref(i).unwrap_or(ValueRef::Null), grid))
                    .collect();
                out_rows.push(vals);
            }
            Ok(vec![QueryResult {
                columns,
                rows: out_rows,
                rows_affected: None,
                total_rows: None,
                total_rows_estimated: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
                has_more,
                message: None,
                result_id: None,
                row_identity_mode: None,
                row_identity_columns: vec![],
                row_locators: None,
                metadata_warning: None,
            }])
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()));
        watcher.abort();
        res?
    }

    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.structure_cache.clear();
        let conn = Arc::clone(&self.conn);
        let stmts = statements.to_vec();
        // One blocking task + one lock for the whole batch (other requests can no
        // longer interleave between BEGIN and COMMIT); real affected-row counts.
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let tx = guard.transaction().map_err(query_failed)?;
            let mut total = 0u64;
            for (idx, stmt) in stmts.iter().enumerate() {
                let n = tx
                    .execute(&stmt.sql, [])
                    .map_err(|e| DbError::QueryFailed {
                        message: e.to_string(),
                        line: None,
                        col: None,
                        detail: Some(stmt.sql.clone()),
                    })? as u64;
                if let Some(expected) = stmt.expected_rows.filter(|e| *e != n) {
                    let _ = tx.rollback();
                    return Err(DbError::affected_rows_mismatch(
                        idx,
                        stmt.row_key.clone(),
                        expected,
                        n,
                        &stmt.sql,
                    ));
                }
                total += n;
            }
            tx.commit().map_err(query_failed)?;
            Ok(total)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        where_clause: Option<&str>,
        _order_by_clause: Option<&str>,
        cancel: CancellationToken,
    ) -> DbResult<QueryResult> {
        let fetch_limit = request.limit.saturating_add(1);
        let sql = build_select_page_sql_with_keyset(
            request.schema.as_deref(),
            &request.table,
            where_clause,
            &request.sorts,
            fetch_limit,
            request.offset,
            request.keyset_cursor.as_ref(),
            SqlDialect::DuckDb,
        );
        let limits = FetchLimits {
            max_rows: Some(fetch_limit),
            ..Default::default()
        };
        // Structure first (cached: not re-read on every page): it decides whether
        // the page also reads `rowid` (U2-06).
        let structure = self
            .cached_table_structure(request.schema.as_deref(), &request.table)
            .await;
        let rowid_sql = row_id_page_sql(&sql, request, structure.as_ref().ok());
        let (mut page, has_row_ids) =
            fetch_page_with_row_ids(&sql, rowid_sql, &request.table, |query| {
                let cancel = cancel.clone();
                async move {
                    let mut results = self.execute_statement(&query, cancel, limits).await?;
                    Ok::<_, DbError>(results.pop().unwrap_or_else(empty_query_result))
                }
            })
            .await?;
        trim_page_sentinel(&mut page, request.limit);
        apply_page_structure(&mut page, &structure, true, has_row_ids, &request.table);

        let effective_mode = match request.count_mode {
            CountMode::None if request.include_total_count => CountMode::Estimated,
            other => other,
        };
        if effective_mode != CountMode::None {
            if let Ok(cnt) = self
                .count_table_rows(
                    request.schema.as_deref(),
                    &request.table,
                    where_clause,
                    effective_mode == CountMode::Exact,
                    3_000,
                    cancel,
                )
                .await
            {
                page.total_rows = cnt.count;
                page.total_rows_estimated = cnt.estimated;
            }
        }
        Ok(page)
    }

    async fn count_table_rows(
        &self,
        schema: Option<&str>,
        table: &str,
        where_clause: Option<&str>,
        exact: bool,
        timeout_ms: u64,
        cancel: CancellationToken,
    ) -> DbResult<TableCountResult> {
        let start = Instant::now();
        let has_filter = where_clause.is_some_and(|w| !w.trim().is_empty());
        if !exact && has_filter {
            return Ok(TableCountResult {
                count: None,
                estimated: true,
                timed_out: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
            });
        }
        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::DuckDb);
        let estimate_key =
            (!exact).then(|| (schema.unwrap_or("main").to_string(), table.to_string()));
        let conn = Arc::clone(&self.conn);
        let interrupt = Arc::clone(&self.interrupt);
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        // The timer starts once the blocking task holds the connection, so it can
        // only ever interrupt the COUNT, never a user query still running.
        let (locked_tx, locked_rx) = tokio::sync::oneshot::channel::<()>();
        let timer = tokio::spawn({
            let cancel = cancel.clone();
            async move {
                if locked_rx.await.is_err() {
                    return;
                }
                tokio::select! {
                    _ = cancel.cancelled() => interrupt.interrupt(),
                    _ = tokio::time::sleep(Duration::from_millis(timeout_clamped)) => interrupt.interrupt(),
                }
            }
        });

        let res =
            tokio::task::spawn_blocking(move || -> DbResult<Result<(i64, bool), duckdb::Error>> {
                let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
                if let Some((schema, table)) = estimate_key {
                    // Catalog estimate: no scan (exact for most tables in practice).
                    let est = guard
                        .query_row(
                            "SELECT estimated_size FROM duckdb_tables() \
                             WHERE schema_name = ? AND table_name = ? LIMIT 1",
                            [&schema, &table],
                            |r| r.get::<_, Option<i64>>(0),
                        )
                        .ok()
                        .flatten();
                    if let Some(n) = est {
                        return Ok(Ok((n, true)));
                    }
                }
                let _ = locked_tx.send(());
                Ok(guard
                    .query_row(&count_sql, [], |r| r.get::<_, i64>(0))
                    .map(|n| (n, false)))
            })
            .await
            .map_err(|e| DbError::Internal(e.to_string()))??;
        timer.abort();

        match res {
            Ok((n, estimated)) => Ok(TableCountResult {
                count: Some(n.max(0) as u64),
                estimated,
                timed_out: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Err(e) if is_interrupted(&e) => Ok(TableCountResult {
                count: None,
                estimated: false,
                timed_out: true,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Err(e) => Err(query_failed(e)),
        }
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        locator: &RowLocator,
    ) -> DbResult<CellInspectorPayload> {
        let sql = full_cell_sql(schema, table, column, locator, SqlDialect::DuckDb)?;
        let mut results = self
            .execute_statement(
                &sql,
                CancellationToken::new(),
                FetchLimits {
                    max_rows: Some(2),
                    full_values: true,
                },
            )
            .await?;
        let rows = results.pop().map(|r| r.rows).unwrap_or_default();
        let val = take_single_cell(rows)?;
        Ok(build_cell_inspector_payload(column, val))
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let res = self
            .execute_statement(&format!("EXPLAIN {sql}"), cancel, FetchLimits::default())
            .await?;
        let plan = res
            .first()
            .map(|r| {
                r.rows
                    .iter()
                    .map(|row| {
                        row.iter()
                            .map(DbValue::to_display_string)
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        Ok(ExplainResult {
            format: "text".into(),
            plan,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn memory_session() -> Arc<dyn DbSession> {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "t",
            "name": "t",
            "engine": "duckDb",
            "filePath": ":memory:",
            "createdAt": "",
            "updatedAt": ""
        }))
        .expect("config");
        DuckDbDriver.connect(&config).await.expect("connect")
    }

    async fn exec(session: &Arc<dyn DbSession>, sql: &str) -> Vec<QueryResult> {
        session
            .execute_statement(sql, CancellationToken::new(), FetchLimits::default())
            .await
            .expect(sql)
    }

    #[tokio::test]
    async fn streaming_stops_at_max_rows() {
        let s = memory_session().await;
        let res = s
            .execute_statement(
                "SELECT range AS i FROM range(100000000)",
                CancellationToken::new(),
                FetchLimits {
                    max_rows: Some(101),
                    ..Default::default()
                },
            )
            .await
            .expect("query");
        assert_eq!(res[0].rows.len(), 101);
        assert!(res[0].has_more);
        assert_eq!(res[0].columns[0].name, "i");
    }

    #[tokio::test]
    async fn cancel_interrupts_running_query() {
        let s = memory_session().await;
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            c2.cancel();
        });
        let started = Instant::now();
        let res = s
            .execute_statement(
                "SELECT count(*) FROM range(10000000000) a",
                cancel,
                FetchLimits::default(),
            )
            .await;
        assert!(res.is_err());
        assert!(started.elapsed() < Duration::from_secs(10));
        // The connection is still usable afterwards.
        exec(&s, "SELECT 1").await;
    }

    #[tokio::test]
    async fn schema_cache_counts_and_transaction() {
        let s = memory_session().await;
        exec(
            &s,
            "CREATE TABLE t (a INT, b VARCHAR, c INT, PRIMARY KEY (a, b))",
        )
        .await;
        exec(&s, "CREATE TABLE u (x INT)").await;
        let affected = s
            .execute_transaction(
                &[
                    "INSERT INTO t VALUES (1, 'x', 1), (2, 'y', 2), (3, 'z', 3)".into(),
                    "UPDATE t SET c = 0 WHERE a < 3".into(),
                ],
                CancellationToken::new(),
            )
            .await
            .expect("tx");
        assert_eq!(affected, 5);

        let cache = s.build_schema_cache(None).await.expect("cache");
        let t = cache.tables.iter().find(|t| t.name == "t").expect("t");
        let pk: Vec<_> = t
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c.is_primary_key))
            .collect();
        assert_eq!(pk, [("a", true), ("b", true), ("c", false)]);

        let st = s.get_table_structure(None, "t").await.expect("structure");
        assert_eq!(
            st.primary_key.map(|p| p.columns),
            Some(vec!["a".to_string(), "b".to_string()])
        );

        let tok = CancellationToken::new;
        let est = s
            .count_table_rows(None, "t", None, false, 3_000, tok())
            .await
            .expect("estimate");
        assert_eq!(est.count, Some(3));
        let filtered = s
            .count_table_rows(None, "t", Some("c = 0"), false, 3_000, tok())
            .await
            .expect("filtered");
        assert_eq!(filtered.count, None);
        let exact = s
            .count_table_rows(None, "t", Some("c = 0"), true, 3_000, tok())
            .await
            .expect("exact");
        assert_eq!((exact.count, exact.estimated), (Some(2), false));
    }

    #[tokio::test]
    async fn failed_transaction_rolls_back() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE t (a INT PRIMARY KEY)").await;
        let err = s
            .execute_transaction(
                &[
                    "INSERT INTO t VALUES (1)".into(),
                    "INSERT INTO t VALUES (1)".into(),
                ],
                CancellationToken::new(),
            )
            .await;
        assert!(err.is_err());
        let res = exec(&s, "SELECT count(*) FROM t").await;
        assert_eq!(res[0].rows[0][0], DbValue::int64(0));
    }

    fn page_request(table: &str) -> TableDataRequest {
        TableDataRequest {
            schema: None,
            table: table.into(),
            limit: 100,
            offset: 0,
            sorts: vec![],
            filters: vec![],
            raw_where: None,
            include_total_count: false,
            count_mode: CountMode::None,
            keyset_cursor: None,
        }
    }

    #[tokio::test]
    async fn rowid_and_unique_key_identify_rows_without_primary_key() {
        use plc_db_core::{RowIdentityMode, RowUpdate, TableChangeSet};
        use std::collections::BTreeMap;

        let s = memory_session().await;
        exec(&s, "CREATE TABLE d (a INT, b VARCHAR)").await;
        exec(&s, "INSERT INTO d VALUES (1, 'A'), (1, 'A')").await;
        exec(&s, "CREATE TABLE u (email VARCHAR NOT NULL UNIQUE, n INT)").await;
        exec(&s, "CREATE VIEW v AS SELECT a FROM d").await;

        let p = s
            .query_table_page(&page_request("d"), None, None, CancellationToken::new())
            .await
            .expect("page");
        assert_eq!(p.row_identity_mode, Some(RowIdentityMode::HiddenRowId));
        assert_eq!(p.columns.len(), 2);
        let locators = p.row_locators.clone().expect("row ids");
        assert_eq!(locators.len(), 2);

        let changeset = TableChangeSet {
            schema: None,
            table: "d".into(),
            primary_key_columns: vec![],
            identity_mode: RowIdentityMode::HiddenRowId,
            column_types: p
                .columns
                .iter()
                .map(|c| (c.name.clone(), c.data_type.clone()))
                .collect(),
            updates: vec![RowUpdate {
                primary_key: p
                    .columns
                    .iter()
                    .map(|c| c.name.clone())
                    .zip(p.rows[0].iter().cloned())
                    .collect(),
                changes: BTreeMap::from([("b".to_string(), DbValue::Text("B".into()))]),
                row_key: None,
                row_locator: Some(locators[0].clone()),
                expected_rows: None,
            }],
            ..Default::default()
        };
        let plan = plc_db_sql::build_changeset_plan(&changeset, SqlDialect::DuckDb).unwrap();
        let n = s
            .execute_checked_transaction(&plan.statements, CancellationToken::new())
            .await
            .expect("update");
        assert_eq!(n, 1);
        let res = exec(&s, "SELECT count(*) FROM d WHERE b = 'B'").await;
        assert_eq!(res[0].rows[0][0], DbValue::int64(1));

        let pu = s
            .query_table_page(&page_request("u"), None, None, CancellationToken::new())
            .await
            .expect("page");
        assert_eq!(pu.row_identity_mode, Some(RowIdentityMode::UniqueKey));
        assert_eq!(pu.row_identity_columns, vec!["email".to_string()]);

        let pv = s
            .query_table_page(&page_request("v"), None, None, CancellationToken::new())
            .await
            .expect("page");
        assert_eq!(pv.row_identity_mode, Some(RowIdentityMode::ReadOnly));
    }
}
