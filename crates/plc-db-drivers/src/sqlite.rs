use crate::build_cell_inspector_payload;
use async_trait::async_trait;
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef, IndexDef,
    PrimaryKeyDef, QueryResult, SchemaCache, SchemaInfo, TableCountResult, TableDataRequest,
    TableKind, TableStructure, TableSummary, TriggerDef,
};
use plc_db_sql::{build_count_sql, build_select_page_sql_with_keyset, SqlDialect};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub struct SqliteDriver;

pub struct SqliteSession {
    conn: Arc<Mutex<Connection>>,
    file_path: String,
    read_only: bool,
}

#[async_trait]
impl DbDriver for SqliteDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Sqlite
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let path = config
            .file_path
            .clone()
            .or_else(|| config.database.clone())
            .unwrap_or_else(|| ":memory:".to_string());
        let read_only = config.read_only;

        let conn = tokio::task::spawn_blocking({
            let path = path.clone();
            move || open_sqlite_connection(&path, read_only)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;

        Ok(Arc::new(SqliteSession {
            conn: Arc::new(Mutex::new(conn)),
            file_path: path,
            read_only,
        }))
    }

    async fn test_connection(&self, config: &ConnectionConfig) -> DbResult<ConnectionTestResult> {
        let start = Instant::now();
        let session = self.connect(config).await?;
        let version = session.server_version().await?;
        Ok(ConnectionTestResult {
            success: true,
            server_version: Some(format!("SQLite {version}")),
            latency_ms: start.elapsed().as_millis() as u64,
            message: "Successfully opened SQLite database".into(),
        })
    }
}

fn open_sqlite_connection(path: &str, read_only: bool) -> DbResult<Connection> {
    if path == ":memory:" {
        return Connection::open_in_memory().map_err(|e| DbError::ConnectionFailed(e.to_string()));
    }
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_URI
    };
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|e| DbError::ConnectionFailed(format!("SQLite open failed: {e}")))?;
    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    Ok(conn)
}

fn sqlite_val_to_db_value(v: ValueRef<'_>) -> DbValue {
    match v {
        ValueRef::Null => DbValue::Null,
        ValueRef::Integer(i) => DbValue::int64(i),
        ValueRef::Real(f) => DbValue::Float64(f),
        ValueRef::Text(bytes) => DbValue::Text(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => DbValue::bytes(bytes),
    }
}

fn run_query_sync(
    conn: &Connection,
    sql: &str,
    truncate_large: bool,
    limits: FetchLimits,
    cancel: &CancellationToken,
) -> DbResult<QueryResult> {
    let start = Instant::now();
    let mut stmt = conn.prepare(sql).map_err(|e| DbError::QueryFailed {
        message: e.to_string(),
        line: None,
        col: None,
        detail: None,
    })?;

    let col_count = stmt.column_count();
    if col_count == 0 {
        let affected = stmt.execute([]).map_err(|e| DbError::QueryFailed {
            message: e.to_string(),
            line: None,
            col: None,
            detail: None,
        })?;
        return Ok(QueryResult {
            columns: vec![],
            rows: vec![],
            rows_affected: Some(affected as u64),
            total_rows: None,
            total_rows_estimated: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            has_more: false,
            message: Some(format!("{affected} row(s) affected")),
            result_id: None,
        });
    }

    let columns: Vec<ColumnMeta> = (0..col_count)
        .map(|i| ColumnMeta {
            name: stmt.column_name(i).unwrap_or("column").to_string(),
            data_type: stmt
                .columns()
                .get(i)
                .and_then(|c| c.decl_type())
                .unwrap_or("TEXT")
                .to_string(),
            nullable: true,
            is_primary_key: false,
            fk_ref_table: None,
            fk_ref_column: None,
        })
        .collect();

    let max_rows = limits.max_rows.map(|m| m as usize);
    let mut rows_out = Vec::with_capacity(max_rows.unwrap_or(256).min(10_000));
    let mut has_more = false;
    let mut rows = stmt.query([]).map_err(|e| DbError::QueryFailed {
        message: e.to_string(),
        line: None,
        col: None,
        detail: None,
    })?;

    let mut stepped = 0usize;
    while let Some(row) = rows.next().map_err(|e| {
        if matches!(
            e,
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error {
                    code: rusqlite::ErrorCode::OperationInterrupted,
                    ..
                },
                _
            )
        ) {
            DbError::Cancelled
        } else {
            DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            }
        }
    })? {
        stepped += 1;
        if stepped.is_multiple_of(256) && cancel.is_cancelled() {
            return Err(DbError::Cancelled);
        }
        if let Some(limit) = max_rows {
            if rows_out.len() >= limit {
                has_more = true;
                break;
            }
        }
        let mut vals = Vec::with_capacity(col_count);
        for idx in 0..col_count {
            let v = sqlite_val_to_db_value(row.get_ref(idx).unwrap_or(ValueRef::Null));
            vals.push(if truncate_large {
                v.into_grid_preview()
            } else {
                v
            });
        }
        rows_out.push(vals);
    }

    Ok(QueryResult {
        columns,
        rows: rows_out,
        rows_affected: None,
        total_rows: None,
        total_rows_estimated: false,
        elapsed_ms: start.elapsed().as_millis() as u64,
        has_more,
        message: None,
        result_id: None,
    })
}

#[async_trait]
impl DbSession for SqliteSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Sqlite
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
                .query_row("SELECT sqlite_version()", [], |r| r.get::<_, String>(0))
                .map_err(|e| DbError::Internal(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        let size_bytes = std::fs::metadata(&self.file_path).ok().map(|m| m.len());
        Ok(vec![DatabaseInfo {
            name: "main".into(),
            size_bytes,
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
        _schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT name, type FROM sqlite_master \
                     WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
                     ORDER BY type, name",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([], |r| {
                    let name: String = r.get(0)?;
                    let kind_str: String = r.get(1)?;
                    let kind = if kind_str == "view" {
                        TableKind::View
                    } else {
                        TableKind::Table
                    };
                    Ok(TableSummary {
                        schema: Some("main".into()),
                        name,
                        kind,
                        row_count_estimate: None,
                        comment: None,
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

    async fn list_triggers(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<TriggerDef>> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'")
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(TriggerDef {
                        name: r.get(0)?,
                        table_name: r.get(1)?,
                        timing: "TRIGGER".into(),
                        event: String::new(),
                        definition: r.get(2)?,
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
        let conn = Arc::clone(&self.conn);
        let table_name = table.to_string();
        let schema_name = schema
            .map(ToString::to_string)
            .or_else(|| Some("main".into()));

        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let escaped = table_name.replace('"', "\"\"");

            // Columns
            let mut cols = Vec::new();
            let mut pk_cols: Vec<(i32, String)> = Vec::new();
            {
                let mut stmt = guard
                    .prepare(&format!("PRAGMA table_info(\"{escaped}\")"))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| {
                        let cid: u32 = r.get(0)?;
                        let name: String = r.get(1)?;
                        let data_type: String = r.get(2)?;
                        let notnull: i32 = r.get(3)?;
                        let dflt: Option<String> = r.get(4)?;
                        let pk: i32 = r.get(5)?;
                        Ok((cid, name, data_type, notnull == 0, dflt, pk))
                    })
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                for row in rows {
                    let (cid, name, data_type, nullable, default_value, pk) =
                        row.map_err(|e| DbError::Internal(e.to_string()))?;
                    if pk > 0 {
                        pk_cols.push((pk, name.clone()));
                    }
                    cols.push(ColumnDef {
                        name,
                        data_type,
                        nullable,
                        default_value,
                        is_primary_key: pk > 0,
                        is_auto_increment: false,
                        comment: None,
                        ordinal_position: cid + 1,
                    });
                }
            }
            pk_cols.sort_by_key(|(ord, _)| *ord);
            let primary_key = if pk_cols.is_empty() {
                None
            } else {
                Some(PrimaryKeyDef {
                    name: Some("PRIMARY".into()),
                    columns: pk_cols.into_iter().map(|(_, n)| n).collect(),
                })
            };

            // Foreign keys
            let mut foreign_keys = Vec::new();
            {
                let mut stmt = guard
                    .prepare(&format!("PRAGMA foreign_key_list(\"{escaped}\")"))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| {
                        let id: i32 = r.get(0)?;
                        let ref_table: String = r.get(2)?;
                        let from_col: String = r.get(3)?;
                        let to_col: String = r.get(4)?;
                        let on_update: Option<String> = r.get(5)?;
                        let on_delete: Option<String> = r.get(6)?;
                        Ok((id, ref_table, from_col, to_col, on_update, on_delete))
                    })
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                for row in rows {
                    let (id, ref_table, from_col, to_col, on_update, on_delete) =
                        row.map_err(|e| DbError::Internal(e.to_string()))?;
                    foreign_keys.push(ForeignKeyDef {
                        name: format!("fk_{table_name}_{id}"),
                        columns: vec![from_col],
                        ref_schema: Some("main".into()),
                        ref_table,
                        ref_columns: vec![to_col],
                        on_update,
                        on_delete,
                    });
                }
            }

            // Indexes
            let mut indexes = Vec::new();
            {
                let mut stmt = guard
                    .prepare(&format!("PRAGMA index_list(\"{escaped}\")"))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let idx_rows: Vec<(String, bool, String)> = stmt
                    .query_map([], |r| {
                        let name: String = r.get(1)?;
                        let unique: i32 = r.get(2)?;
                        let origin: String = r.get(3)?;
                        Ok((name, unique != 0, origin))
                    })
                    .map_err(|e| DbError::Internal(e.to_string()))?
                    .filter_map(Result::ok)
                    .collect();

                for (idx_name, is_unique, origin) in idx_rows {
                    let idx_esc = idx_name.replace('"', "\"\"");
                    let mut col_stmt = guard
                        .prepare(&format!("PRAGMA index_info(\"{idx_esc}\")"))
                        .map_err(|e| DbError::Internal(e.to_string()))?;
                    let idx_cols: Vec<String> = col_stmt
                        .query_map([], |r| r.get::<_, String>(2))
                        .map_err(|e| DbError::Internal(e.to_string()))?
                        .filter_map(Result::ok)
                        .collect();
                    indexes.push(IndexDef {
                        name: idx_name,
                        columns: idx_cols,
                        is_unique,
                        is_primary: origin == "pk",
                        index_type: Some("BTREE".into()),
                    });
                }
            }

            Ok(TableStructure {
                schema: schema_name,
                name: table_name,
                kind: TableKind::Table,
                columns: cols,
                primary_key,
                foreign_keys,
                indexes,
                unique_constraints: vec![],
                triggers: vec![],
                comment: None,
            })
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn get_ddl(
        &self,
        _object_type: &str,
        _schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let conn = Arc::clone(&self.conn);
        let obj_name = name.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let sql: Option<String> = guard
                .query_row(
                    "SELECT sql FROM sqlite_master WHERE name = ?1 LIMIT 1",
                    [obj_name],
                    |r| r.get(0),
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            Ok(sql.unwrap_or_else(|| "-- DDL unavailable".into()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn build_schema_cache(&self, _database: Option<&str>) -> DbResult<SchemaCache> {
        let tables = self.list_tables(None, None).await?;
        let mut cached = Vec::with_capacity(tables.len());
        for t in tables {
            if let Ok(structure) = self.get_table_structure(t.schema.as_deref(), &t.name).await {
                cached.push(CachedTableMeta {
                    schema: t.schema,
                    name: t.name,
                    kind: t.kind,
                    columns: structure
                        .columns
                        .into_iter()
                        .map(|c| CachedColumnMeta {
                            name: c.name,
                            data_type: c.data_type,
                            is_primary_key: c.is_primary_key,
                        })
                        .collect(),
                });
            }
        }
        let table_hashes = self
            .schema_fingerprints(None)
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        Ok(SchemaCache {
            database: Some("main".into()),
            schemas: vec!["main".into()],
            tables: cached,
            version: 1,
            partial: false,
            error: None,
            table_hashes,
        })
    }

    async fn schema_fingerprints(
        &self,
        _database: Option<&str>,
    ) -> DbResult<Option<HashMap<String, String>>> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare("SELECT name, COALESCE(sql, '') FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'")
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let mut map = HashMap::new();
            for r in rows.flatten() {
                map.insert(format!("main.{}", r.0), r.1);
            }
            Ok(Some(map))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        let conn = Arc::clone(&self.conn);
        let sql_owned = sql.to_string();

        // Wire `sqlite3_interrupt` to the CancellationToken
        let interrupt_handle = {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            guard.get_interrupt_handle()
        };
        let cancel_clone = cancel.clone();
        let cancel_watcher = tokio::spawn(async move {
            cancel_clone.cancelled().await;
            interrupt_handle.interrupt();
        });

        let result = tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            run_query_sync(&guard, &sql_owned, true, limits, &cancel)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?;

        cancel_watcher.abort();
        result.map(|r| vec![r])
    }

    async fn execute_transaction(
        &self,
        statements: &[String],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let conn = Arc::clone(&self.conn);
        let stmts = statements.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let tx = guard.transaction().map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
            let mut total = 0u64;
            for sql in &stmts {
                let n = tx.execute(sql, []).map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: Some(sql.clone()),
                })?;
                total += n as u64;
            }
            tx.commit().map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
            Ok(total)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn bulk_import_rows(
        &self,
        schema: Option<&str>,
        table: &str,
        columns: &[String],
        rows: &[Vec<DbValue>],
        use_transaction: bool,
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        if rows.is_empty() || columns.is_empty() {
            return Ok(0);
        }
        let dialect = SqlDialect::Sqlite;
        let target = dialect.quote_table(schema, table);
        let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let prefix = format!("INSERT INTO {target} ({}) VALUES ", cols.join(", "));
        let mut statements = Vec::new();
        for chunk in rows.chunks(500) {
            let tuples: Vec<String> = chunk
                .iter()
                .map(|r| {
                    let vals: Vec<String> = r.iter().map(|v| dialect.format_literal(v)).collect();
                    format!("({})", vals.join(", "))
                })
                .collect();
            statements.push(format!("{prefix}{}", tuples.join(", ")));
        }
        if use_transaction {
            self.execute_transaction(&statements, CancellationToken::new())
                .await
        } else {
            let conn = Arc::clone(&self.conn);
            tokio::task::spawn_blocking(move || {
                let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
                let mut total = 0u64;
                for sql in &statements {
                    let n = guard.execute(sql, []).map_err(|e| DbError::QueryFailed {
                        message: e.to_string(),
                        line: None,
                        col: None,
                        detail: None,
                    })?;
                    total += n as u64;
                }
                Ok(total)
            })
            .await
            .map_err(|e| DbError::Internal(e.to_string()))?
        }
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
            SqlDialect::Sqlite,
        );
        let mut results = self
            .execute_statement(
                &sql,
                cancel.clone(),
                FetchLimits {
                    max_rows: Some(request.limit),
                },
            )
            .await?;
        let mut page = results.pop().unwrap_or(QueryResult {
            columns: vec![],
            rows: vec![],
            rows_affected: None,
            total_rows: None,
            total_rows_estimated: false,
            elapsed_ms: 0,
            has_more: false,
            message: None,
            result_id: None,
        });

        // Enrich column metadata with PK and FK info
        if let Ok(structure) = self
            .get_table_structure(request.schema.as_deref(), &request.table)
            .await
        {
            for col_meta in &mut page.columns {
                if let Some(def) = structure.columns.iter().find(|c| c.name == col_meta.name) {
                    col_meta.data_type = def.data_type.clone();
                    col_meta.nullable = def.nullable;
                    col_meta.is_primary_key = def.is_primary_key;
                }
                if let Some(fk) = structure
                    .foreign_keys
                    .iter()
                    .find(|fk| fk.columns.iter().any(|c| c == &col_meta.name))
                {
                    col_meta.fk_ref_table = Some(fk.ref_table.clone());
                    col_meta.fk_ref_column = fk.ref_columns.first().cloned();
                }
            }
        }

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
        _exact: bool,
        timeout_ms: u64,
        cancel: CancellationToken,
    ) -> DbResult<TableCountResult> {
        let start = Instant::now();
        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::Sqlite);
        let conn = Arc::clone(&self.conn);
        let interrupt_handle = {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            guard.get_interrupt_handle()
        };
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        let timer = tokio::spawn({
            let cancel = cancel.clone();
            async move {
                tokio::select! {
                    _ = cancel.cancelled() => interrupt_handle.interrupt(),
                    _ = tokio::time::sleep(Duration::from_millis(timeout_clamped)) => interrupt_handle.interrupt(),
                }
            }
        });

        let res = tokio::task::spawn_blocking(move || -> DbResult<Result<i64, rusqlite::Error>> {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            Ok(guard.query_row(&count_sql, [], |r| r.get::<_, i64>(0)))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;
        timer.abort();

        match res {
            Ok(total) => Ok(TableCountResult {
                count: Some(total.max(0) as u64),
                estimated: false,
                timed_out: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error {
                    code: rusqlite::ErrorCode::OperationInterrupted,
                    ..
                },
                _,
            )) => Ok(TableCountResult {
                count: None,
                estimated: false,
                timed_out: true,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Err(e) => Err(DbError::Internal(e.to_string())),
        }
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        primary_key: &BTreeMap<String, DbValue>,
    ) -> DbResult<CellInspectorPayload> {
        let dialect = SqlDialect::Sqlite;
        let target = dialect.quote_table(schema, table);
        let col = dialect.quote_ident(column);
        let where_parts: Vec<String> = primary_key
            .iter()
            .map(|(k, v)| format!("{} = {}", dialect.quote_ident(k), dialect.format_literal(v)))
            .collect();
        let sql = format!(
            "SELECT {col} FROM {target} WHERE {} LIMIT 1",
            where_parts.join(" AND ")
        );
        let conn = Arc::clone(&self.conn);
        let col_name = column.to_string();
        let val = tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let res = run_query_sync(
                &guard,
                &sql,
                false,
                FetchLimits { max_rows: Some(1) },
                &CancellationToken::new(),
            )?;
            Ok::<DbValue, DbError>(
                res.rows
                    .into_iter()
                    .next()
                    .and_then(|mut r| r.pop())
                    .unwrap_or(DbValue::Null),
            )
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;

        Ok(build_cell_inspector_payload(&col_name, val))
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let res = self
            .execute_statement(
                &format!("EXPLAIN QUERY PLAN {sql}"),
                cancel,
                FetchLimits::default(),
            )
            .await?;
        let mut lines = Vec::new();
        if let Some(first) = res.first() {
            for row in &first.rows {
                let line: Vec<String> = row.iter().map(DbValue::to_display_string).collect();
                lines.push(line.join(" | "));
            }
        }
        Ok(ExplainResult {
            format: "text".into(),
            plan: lines.join("\n"),
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }
}
