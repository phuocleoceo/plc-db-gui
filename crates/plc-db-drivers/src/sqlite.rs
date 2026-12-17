use crate::{
    annotate_columns, build_cell_inspector_payload, empty_query_result, trim_page_sentinel,
};
use async_trait::async_trait;
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef, IndexDef,
    PrimaryKeyDef, QueryResult, SchemaCache, SchemaInfo, TableCountResult, TableDataRequest,
    TableKind, TableStructure, TableSummary, TriggerDef,
};
use plc_db_sql::{build_count_sql, build_select_page_sql_with_keyset, SqlDialect};
use rusqlite::{types::ValueRef, Connection, InterruptHandle, OpenFlags};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub struct SqliteDriver;

pub struct SqliteSession {
    conn: Arc<Mutex<Connection>>,
    /// Taken once at connect: fetching it per query meant locking the std Mutex on
    /// a tokio worker, which blocked that worker for as long as a running query.
    interrupt: Arc<InterruptHandle>,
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

        let interrupt = Arc::new(conn.get_interrupt_handle());
        Ok(Arc::new(SqliteSession {
            conn: Arc::new(Mutex::new(conn)),
            interrupt,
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
        let conn =
            Connection::open_in_memory().map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        tune_connection(&conn);
        return Ok(conn);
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
    tune_connection(&conn);
    Ok(conn)
}

/// Per-connection performance settings (all valid on read-only connections too):
/// 256 MiB memory-mapped reads, 64 MiB page cache, in-memory temp b-trees for
/// sorts / DISTINCT, and a 5 s busy wait instead of an immediate SQLITE_BUSY.
fn tune_connection(conn: &Connection) {
    let _ = conn.execute_batch(
        "PRAGMA mmap_size = 268435456; PRAGMA cache_size = -65536; PRAGMA temp_store = MEMORY;",
    );
    let _ = conn.busy_timeout(Duration::from_secs(5));
}

/// `grid` builds previews for large text / blobs straight from the borrowed
/// value, without copying (or base64-encoding) the whole payload first.
/// Below this estimate an exact `COUNT(*)` is cheap enough to just run.
const SMALL_TABLE_EXACT_COUNT: i64 = 200_000;

/// Row count from `ANALYZE` statistics (`sqlite_stat1.stat` starts with the row count).
fn sqlite_stat1_rows(conn: &Connection, table: &str) -> Option<i64> {
    let stat: String = conn
        .query_row(
            "SELECT stat FROM sqlite_stat1 WHERE tbl = ?1 ORDER BY idx IS NOT NULL LIMIT 1",
            [table],
            |r| r.get(0),
        )
        .ok()?;
    stat.split_whitespace().next()?.parse().ok()
}

fn sqlite_val_to_db_value(v: ValueRef<'_>, grid: bool) -> DbValue {
    match v {
        ValueRef::Null => DbValue::Null,
        ValueRef::Integer(i) => DbValue::int64(i),
        ValueRef::Real(f) => DbValue::Float64(f),
        ValueRef::Text(bytes) if grid => DbValue::text_for_grid(&String::from_utf8_lossy(bytes)),
        ValueRef::Text(bytes) => DbValue::Text(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) if grid => DbValue::bytes_for_grid(bytes),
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
    let grid = truncate_large && !limits.full_values;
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
            vals.push(sqlite_val_to_db_value(
                row.get_ref(idx).unwrap_or(ValueRef::Null),
                grid,
            ));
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
        // One query for every table / view and its columns (table-valued
        // pragma_table_info), instead of 1 + 3..N PRAGMAs per table, each through
        // its own spawn_blocking + lock round.
        let conn = Arc::clone(&self.conn);
        let rows = tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT m.name, m.type, p.name, p.type, p.pk \
                     FROM sqlite_master m LEFT JOIN pragma_table_info(m.name) p \
                     WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%' \
                     ORDER BY m.type, m.name, p.cid",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                    ))
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| DbError::Internal(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?;

        let mut cached: Vec<CachedTableMeta> = Vec::new();
        let rows = match rows {
            Ok(rows) => rows,
            // A view over a dropped table makes pragma_table_info (and so the whole
            // bulk query) fail: fall back to per-table lookups that skip it.
            Err(_) => {
                for t in self.list_tables(None, None).await? {
                    if let Ok(st) = self.get_table_structure(t.schema.as_deref(), &t.name).await {
                        cached.push(CachedTableMeta {
                            schema: t.schema,
                            name: t.name,
                            kind: t.kind,
                            columns: st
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
                Vec::new()
            }
        };
        for (table, kind, col, data_type, pk) in rows {
            if cached.last().is_none_or(|t| t.name != table) {
                cached.push(CachedTableMeta {
                    schema: Some("main".into()),
                    name: table,
                    kind: if kind == "view" {
                        TableKind::View
                    } else {
                        TableKind::Table
                    },
                    columns: Vec::new(),
                });
            }
            if let (Some(name), Some(entry)) = (col, cached.last_mut()) {
                entry.columns.push(CachedColumnMeta {
                    name,
                    data_type: data_type.unwrap_or_default(),
                    is_primary_key: pk.unwrap_or(0) > 0,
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
        let interrupt_handle = Arc::clone(&self.interrupt);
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
                    max_rows: Some(fetch_limit),
                    ..Default::default()
                },
            )
            .await?;
        let mut page = results.pop().unwrap_or_else(empty_query_result);
        trim_page_sentinel(&mut page, request.limit);

        // Enrich column metadata with PK and FK info (local PRAGMAs: cheap, no cache needed)
        if let Ok(structure) = self
            .get_table_structure(request.schema.as_deref(), &request.table)
            .await
        {
            annotate_columns(&mut page.columns, &structure, true);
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
        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::Sqlite);
        let estimate = (!exact).then(|| {
            let dialect = SqlDialect::Sqlite;
            (
                format!(
                    "SELECT MAX(rowid) FROM {}",
                    dialect.quote_table(schema, table)
                ),
                table.to_string(),
            )
        });
        let conn = Arc::clone(&self.conn);
        let interrupt_handle = Arc::clone(&self.interrupt);
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        // The timer starts only once the blocking task holds the connection: started
        // earlier it could fire while the *user's* query still owns the connection
        // and interrupt that one instead of the COUNT.
        let (locked_tx, locked_rx) = tokio::sync::oneshot::channel::<()>();
        let timer = tokio::spawn({
            let cancel = cancel.clone();
            async move {
                if locked_rx.await.is_err() {
                    return;
                }
                tokio::select! {
                    _ = cancel.cancelled() => interrupt_handle.interrupt(),
                    _ = tokio::time::sleep(Duration::from_millis(timeout_clamped)) => interrupt_handle.interrupt(),
                }
            }
        });

        let res = tokio::task::spawn_blocking(
            move || -> DbResult<Result<(i64, bool), rusqlite::Error>> {
                let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
                if let Some((max_rowid_sql, table)) = estimate {
                    // O(log n): the rowid b-tree's last key. Exact for tables that
                    // never had deletes; fine as an estimate otherwise. Fails for
                    // views / WITHOUT ROWID tables -> sqlite_stat1 -> exact count.
                    let est = guard
                        .query_row(&max_rowid_sql, [], |r| r.get::<_, Option<i64>>(0))
                        .ok()
                        .map(|v| v.unwrap_or(0))
                        .or_else(|| sqlite_stat1_rows(&guard, &table));
                    if let Some(est) = est {
                        // Small tables: an exact COUNT costs microseconds.
                        if est > SMALL_TABLE_EXACT_COUNT {
                            return Ok(Ok((est, true)));
                        }
                    }
                }
                let _ = locked_tx.send(());
                Ok(guard
                    .query_row(&count_sql, [], |r| r.get::<_, i64>(0))
                    .map(|n| (n, false)))
            },
        )
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;
        timer.abort();

        match res {
            Ok((total, estimated)) => Ok(TableCountResult {
                count: Some(total.max(0) as u64),
                estimated,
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
                FetchLimits {
                    max_rows: Some(1),
                    ..Default::default()
                },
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

#[cfg(test)]
mod tests {
    use super::*;

    async fn memory_session() -> Arc<dyn DbSession> {
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "t",
            "name": "t",
            "engine": "sqlite",
            "filePath": ":memory:",
            "createdAt": "",
            "updatedAt": ""
        }))
        .expect("config");
        SqliteDriver.connect(&config).await.expect("connect")
    }

    async fn exec(session: &Arc<dyn DbSession>, sql: &str) {
        session
            .execute_statement(sql, CancellationToken::new(), FetchLimits::default())
            .await
            .expect(sql);
    }

    #[tokio::test]
    async fn schema_cache_is_built_in_one_query_with_pk_flags() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)").await;
        exec(
            &s,
            "CREATE TABLE b (k1 TEXT, k2 INT, v BLOB, PRIMARY KEY (k1, k2))",
        )
        .await;
        exec(&s, "CREATE VIEW v AS SELECT name FROM a").await;
        let cache = s.build_schema_cache(None).await.expect("cache");
        let names: Vec<_> = cache.tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["a", "b", "v"]);
        let b = &cache.tables[1];
        let cols: Vec<_> = b
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c.is_primary_key))
            .collect();
        assert_eq!(cols, [("k1", true), ("k2", true), ("v", false)]);
        assert_eq!(cache.tables[2].kind, TableKind::View);
        assert_eq!(cache.tables[2].columns.len(), 1);
    }

    #[tokio::test]
    async fn counts_estimate_exact_and_filtered() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE t (id INTEGER PRIMARY KEY, x INT)").await;
        exec(
            &s,
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50) \
             INSERT INTO t (x) SELECT i FROM n",
        )
        .await;
        let tok = CancellationToken::new;
        // Small table: the estimate path still answers exactly.
        let est = s
            .count_table_rows(None, "t", None, false, 3_000, tok())
            .await
            .expect("estimate");
        assert_eq!((est.count, est.estimated), (Some(50), false));
        // Estimated + filter: no full COUNT on the shared connection.
        let filtered = s
            .count_table_rows(None, "t", Some("x > 10"), false, 3_000, tok())
            .await
            .expect("filtered");
        assert_eq!(filtered.count, None);
        let exact = s
            .count_table_rows(None, "t", Some("x > 10"), true, 3_000, tok())
            .await
            .expect("exact");
        assert_eq!((exact.count, exact.estimated), (Some(40), false));
    }

    #[tokio::test]
    async fn big_table_estimate_uses_max_rowid() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE t (id INTEGER PRIMARY KEY)").await;
        exec(
            &s,
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250000) \
             INSERT INTO t (id) SELECT i FROM n",
        )
        .await;
        let est = s
            .count_table_rows(None, "t", None, false, 3_000, CancellationToken::new())
            .await
            .expect("estimate");
        assert_eq!((est.count, est.estimated), (Some(250_000), true));
    }

    #[tokio::test]
    async fn large_values_become_previews_unless_full_values() {
        let s = memory_session().await;
        let big = "x".repeat(plc_db_core::LARGE_CELL_PREVIEW_BYTES + 10);
        let sql = format!("SELECT '{big}'");
        let grid = s
            .execute_statement(&sql, CancellationToken::new(), FetchLimits::default())
            .await
            .expect("grid");
        assert!(matches!(grid[0].rows[0][0], DbValue::Truncated { .. }));
        let full = s
            .execute_statement(
                &sql,
                CancellationToken::new(),
                FetchLimits {
                    full_values: true,
                    ..Default::default()
                },
            )
            .await
            .expect("full");
        assert_eq!(full[0].rows[0][0], DbValue::Text(big));
    }
}
