use crate::{
    apply_page_structure, build_cell_inspector_payload, empty_query_result,
    fetch_page_with_row_ids, full_cell_sql, open_transaction_error, row_id_page_sql,
    take_single_cell, trim_page_sentinel, CancelWatcher,
};
use async_trait::async_trait;
use base64::Engine as _;
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, CheckedStatement, ColumnDef,
    ColumnMeta, ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo,
    DbDriver, DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef,
    HiddenRowIdKind, IndexDef, PrimaryKeyDef, QueryResult, RowBatch, RowBatcher, RowLocator,
    SchemaCache, SchemaInfo, TableCountResult, TableDataRequest, TableKind, TableRef,
    TableStructure, TableSummary, TransactionState, TriggerDef, UniqueConstraintDef,
};
use plc_db_sql::{
    build_count_sql, build_select_page_sql_with_keyset, sqlite_rowid_alias, SqlDialect,
};
use rusqlite::{
    types::{Value as SqlValue, ValueRef},
    Connection, InterruptHandle, OpenFlags,
};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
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

/// Whether a `CREATE TABLE` statement declares a `WITHOUT ROWID` table (no
/// rowid to locate rows by). A false positive only downgrades to `AllColumns`.
fn is_without_rowid_sql(create_sql: &str) -> bool {
    create_sql
        .to_ascii_uppercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .contains("WITHOUT ROWID")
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

fn sqlite_err(err: rusqlite::Error) -> DbError {
    match err {
        rusqlite::Error::SqliteFailure(e, _)
            if e.code == rusqlite::ErrorCode::OperationInterrupted =>
        {
            DbError::Cancelled
        }
        other => DbError::QueryFailed {
            message: other.to_string(),
            line: None,
            col: None,
            detail: None,
        },
    }
}

fn result_columns(stmt: &rusqlite::Statement<'_>) -> Vec<ColumnMeta> {
    stmt.columns()
        .map(|c| ColumnMeta {
            name: c.name().to_string(),
            data_type: c.decl_type().unwrap_or("TEXT").to_string(),
            nullable: true,
            is_primary_key: false,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        })
        .collect()
}

/// Runs `work` as a unit that applies completely or not at all. Inside a
/// transaction the user has open it is a savepoint, so that one stays theirs.
fn atomically<T>(conn: &Connection, work: impl FnOnce(&Connection) -> DbResult<T>) -> DbResult<T> {
    let (begin, commit, undo) = if conn.is_autocommit() {
        ("BEGIN", "COMMIT", "ROLLBACK")
    } else {
        (
            "SAVEPOINT plc_batch",
            "RELEASE plc_batch",
            "ROLLBACK TO plc_batch; RELEASE plc_batch",
        )
    };
    conn.execute_batch(begin).map_err(sqlite_err)?;
    let result = work(conn).and_then(|value| {
        conn.execute_batch(commit)
            .map(|()| value)
            .map_err(sqlite_err)
    });
    if result.is_err() {
        let _ = conn.execute_batch(undo);
    }
    result
}

/// A bound parameter storing the same value as the literal of
/// `SqlDialect::format_literal` would.
fn bind_value(value: &DbValue) -> SqlValue {
    match value {
        DbValue::Null => SqlValue::Null,
        DbValue::Bool(b) => SqlValue::Integer(i64::from(*b)),
        DbValue::Int64(s) | DbValue::Decimal(s) => s
            .parse::<i64>()
            .map(SqlValue::Integer)
            .or_else(|_| s.parse::<f64>().map(SqlValue::Real))
            .unwrap_or_else(|_| SqlValue::Text(s.clone())),
        DbValue::Float64(f) if f.is_finite() => SqlValue::Real(*f),
        DbValue::Float64(_) => SqlValue::Null,
        DbValue::Text(s)
        | DbValue::Date(s)
        | DbValue::Time(s)
        | DbValue::Timestamp(s)
        | DbValue::Json(s)
        | DbValue::Uuid(s) => SqlValue::Text(s.clone()),
        DbValue::Bytes { base64, .. } => base64::engine::general_purpose::STANDARD
            .decode(base64)
            .map(SqlValue::Blob)
            .unwrap_or_else(|_| SqlValue::Text(base64.clone())),
        DbValue::Array(items) => {
            let inner: Vec<String> = items
                .iter()
                .map(|v| SqlDialect::Sqlite.format_literal(v))
                .collect();
            SqlValue::Text(format!("[{}]", inner.join(", ")))
        }
        DbValue::Truncated { preview, .. } => SqlValue::Text(preview.clone()),
    }
}

impl SqliteSession {
    /// Runs `work` with the connection on a blocking thread. `cancel` interrupts it
    /// only while it is the one using the connection: `sqlite3_interrupt` stops
    /// whatever statement is running, which may belong to someone else as long as
    /// this call is still waiting for its turn.
    async fn with_conn<T, W>(&self, cancel: &CancellationToken, work: W) -> DbResult<T>
    where
        T: Send + 'static,
        W: FnOnce(&Connection) -> DbResult<T> + Send + 'static,
    {
        let running = Arc::new(Mutex::new(false));
        let watcher = CancelWatcher::spawn(cancel, {
            let running = Arc::clone(&running);
            let interrupt = Arc::clone(&self.interrupt);
            async move {
                // Repeated: an interrupt between two statements has no effect.
                loop {
                    if let Ok(running) = running.lock() {
                        if *running {
                            interrupt.interrupt();
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        });
        let conn = Arc::clone(&self.conn);
        let token = cancel.clone();
        let result = tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let set_running = |on: bool| {
                if let Ok(mut running) = running.lock() {
                    *running = on;
                }
            };
            if token.is_cancelled() {
                return Err(DbError::Cancelled);
            }
            set_running(true);
            let result = work(&guard);
            set_running(false);
            result
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?;
        drop(watcher);
        result
    }

    async fn run_batch_sql(&self, sql: &'static str) -> DbResult<()> {
        self.with_conn(&CancellationToken::new(), move |conn| {
            conn.execute_batch(sql).map_err(sqlite_err)
        })
        .await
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
    let mut stmt = conn.prepare(sql).map_err(sqlite_err)?;

    let col_count = stmt.column_count();
    if col_count == 0 {
        let affected = stmt.execute([]).map_err(sqlite_err)?;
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
            row_identity_mode: None,
            row_identity_columns: vec![],
            row_locators: None,
            metadata_warning: None,
        });
    }

    let columns = result_columns(&stmt);

    let max_rows = limits.max_rows.map(|m| m as usize);
    let grid = truncate_large && !limits.full_values;
    let mut rows_out = Vec::with_capacity(max_rows.unwrap_or(256).min(10_000));
    let mut has_more = false;
    let mut rows = stmt.query([]).map_err(sqlite_err)?;

    let mut stepped = 0usize;
    while let Some(row) = rows.next().map_err(sqlite_err)? {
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
        row_identity_mode: None,
        row_identity_columns: vec![],
        row_locators: None,
        metadata_warning: None,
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
        let conn = Arc::clone(&self.conn);
        let default_path = self.file_path.clone();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare("PRAGMA database_list")
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([], |r| {
                    let name: String = r.get(1)?;
                    let file: String = r.get(2)?;
                    Ok((name, file))
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let mut out = Vec::new();
            for row in rows {
                let (name, file) = row.map_err(|e| DbError::Internal(e.to_string()))?;
                let path_str = if file.is_empty() && name == "main" {
                    default_path.as_str()
                } else {
                    file.as_str()
                };
                let size_bytes = std::fs::metadata(path_str).ok().map(|m| m.len());
                out.push(DatabaseInfo {
                    is_default: name == "main",
                    name,
                    size_bytes,
                });
            }
            if out.is_empty() {
                out.push(DatabaseInfo {
                    name: "main".into(),
                    size_bytes: std::fs::metadata(&default_path).ok().map(|m| m.len()),
                    is_default: true,
                });
            }
            Ok(out)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        let dbs = self.list_databases().await?;
        Ok(dbs
            .into_iter()
            .map(|d| SchemaInfo {
                database: Some(d.name.clone()),
                name: d.name,
            })
            .collect())
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let conn = Arc::clone(&self.conn);
        let schema_name = schema.unwrap_or("main").to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let catalog = match schema_name.as_str() {
                "temp" => "sqlite_temp_master".to_string(),
                s => format!("\"{}\".sqlite_master", s.replace('"', "\"\"")),
            };
            let mut stmt = guard
                .prepare(&format!(
                    "SELECT name, type FROM {catalog} \
                     WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
                     ORDER BY type, name"
                ))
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
                        schema: Some(schema_name.clone()),
                        name,
                        kind,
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

            // Columns (use table_xinfo to include generated columns & schema prefix, P2-05)
            let schema_prefix = schema_name
                .as_deref()
                .map(|s| format!("\"{}\".", s.replace('"', "\"\"")))
                .unwrap_or_default();
            let mut cols = Vec::new();
            let mut pk_cols: Vec<(i32, String)> = Vec::new();
            {
                let mut stmt = guard
                    .prepare(&format!("PRAGMA {schema_prefix}table_xinfo(\"{escaped}\")"))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| {
                        let cid: u32 = r.get(0)?;
                        let name: String = r.get(1)?;
                        let data_type: String = r.get(2)?;
                        let notnull: i32 = r.get(3)?;
                        let dflt: Option<String> = r.get(4)?;
                        let pk: i32 = r.get(5)?;
                        let hidden: i32 = r.get(6)?;
                        Ok((cid, name, data_type, notnull == 0, dflt, pk, hidden))
                    })
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                for row in rows {
                    let (cid, name, data_type, nullable, default_value, pk, hidden) =
                        row.map_err(|e| DbError::Internal(e.to_string()))?;
                    // hidden == 1 is SQLite internal hidden column; 2/3 are virtual/stored generated
                    if hidden == 1 {
                        continue;
                    }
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

            // Foreign keys (group composite FKs by `id`, ordered by `seq`).
            struct FkPart {
                seq: i32,
                ref_table: String,
                from_col: String,
                to_col: String,
                on_update: Option<String>,
                on_delete: Option<String>,
            }
            let mut fk_groups: BTreeMap<i32, Vec<FkPart>> = BTreeMap::new();
            {
                let mut stmt = guard
                    .prepare(&format!("PRAGMA foreign_key_list(\"{escaped}\")"))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| {
                        let id: i32 = r.get(0)?;
                        let seq: i32 = r.get(1)?;
                        let ref_table: String = r.get(2)?;
                        let from_col: String = r.get(3)?;
                        let to_col: Option<String> = r.get(4)?;
                        let on_update: Option<String> = r.get(5)?;
                        let on_delete: Option<String> = r.get(6)?;
                        Ok((
                            id,
                            FkPart {
                                seq,
                                ref_table,
                                from_col,
                                to_col: to_col.unwrap_or_default(),
                                on_update: on_update
                                    .filter(|s| !s.eq_ignore_ascii_case("NO ACTION")),
                                on_delete: on_delete
                                    .filter(|s| !s.eq_ignore_ascii_case("NO ACTION")),
                            },
                        ))
                    })
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                for row in rows {
                    let (id, part) = row.map_err(|e| DbError::Internal(e.to_string()))?;
                    fk_groups.entry(id).or_default().push(part);
                }
            }
            let mut foreign_keys = Vec::with_capacity(fk_groups.len());
            for (id, mut parts) in fk_groups {
                parts.sort_by_key(|p| p.seq);
                let ref_table = parts[0].ref_table.clone();
                let on_update = parts[0].on_update.clone();
                let on_delete = parts[0].on_delete.clone();
                let columns = parts.iter().map(|p| p.from_col.clone()).collect();
                let ref_columns = parts.iter().map(|p| p.to_col.clone()).collect();
                foreign_keys.push(ForeignKeyDef {
                    name: format!("fk_{table_name}_{id}"),
                    columns,
                    ref_schema: Some("main".into()),
                    ref_table,
                    ref_columns,
                    on_update,
                    on_delete,
                });
            }

            // Indexes
            let mut indexes = Vec::new();
            {
                let mut stmt = guard
                    .prepare(&format!("PRAGMA index_list(\"{escaped}\")"))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let idx_rows: Vec<(String, bool, String, bool)> = stmt
                    .query_map([], |r| {
                        let name: String = r.get(1)?;
                        let unique: i32 = r.get(2)?;
                        let origin: String = r.get(3)?;
                        let partial: i32 = r.get(4)?;
                        Ok((name, unique != 0, origin, partial != 0))
                    })
                    .map_err(|e| DbError::Internal(e.to_string()))?
                    .collect::<Result<_, _>>()
                    .map_err(|e| DbError::Internal(e.to_string()))?;

                for (idx_name, is_unique, origin, partial) in idx_rows {
                    let idx_esc = idx_name.replace('"', "\"\"");
                    // `index_xinfo` also reports expression key parts (cid = -2,
                    // name NULL) that `index_info` + `filter_map(Result::ok)` used to
                    // drop silently, making `UNIQUE (a, lower(b))` look like `UNIQUE (a)`.
                    let mut col_stmt = guard
                        .prepare(&format!("PRAGMA index_xinfo(\"{idx_esc}\")"))
                        .map_err(|e| DbError::Internal(e.to_string()))?;
                    let key_parts: Vec<(i64, Option<String>)> = col_stmt
                        .query_map([], |r| {
                            let cid: i64 = r.get(1)?;
                            let name: Option<String> = r.get(2)?;
                            let key: i32 = r.get(5)?;
                            Ok((cid, name, key != 0))
                        })
                        .map_err(|e| DbError::Internal(e.to_string()))?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| DbError::Internal(e.to_string()))?
                        .into_iter()
                        .filter(|(_, _, key)| *key)
                        .map(|(cid, name, _)| (cid, name))
                        .collect();
                    let has_expression = key_parts
                        .iter()
                        .any(|(cid, name)| *cid == -2 || name.is_none());
                    indexes.push(IndexDef {
                        name: idx_name,
                        columns: key_parts.into_iter().filter_map(|(_, n)| n).collect(),
                        is_unique,
                        is_primary: origin == "pk",
                        index_type: Some("BTREE".into()),
                        is_partial: partial || has_expression,
                    });
                }
            }

            // Object type and `WITHOUT ROWID` (U2-01): the schema's own catalog,
            // then temp objects. An object found in neither is read-only.
            let catalogs: Vec<String> = match schema_name.as_deref() {
                Some(s) if s != "main" && s != "temp" => {
                    vec![format!("\"{}\".sqlite_master", s.replace('"', "\"\""))]
                }
                Some("temp") => vec!["sqlite_temp_master".into()],
                _ => vec!["sqlite_master".into(), "sqlite_temp_master".into()],
            };
            let found: Option<(String, Option<String>)> = catalogs.iter().find_map(|catalog| {
                guard
                    .query_row(
                        &format!(
                            "SELECT type, sql FROM {catalog} \
                             WHERE name = ?1 AND type IN ('table', 'view') LIMIT 1"
                        ),
                        [&table_name],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .ok()
            });
            let (kind, create_sql) = match found {
                Some((object_type, sql)) if object_type == "table" => (TableKind::Table, sql),
                _ => (TableKind::View, None),
            };
            // Detect INTEGER PRIMARY KEY AUTOINCREMENT from table DDL (P2-05)
            if create_sql
                .as_deref()
                .is_some_and(|s| s.to_ascii_uppercase().contains("AUTOINCREMENT"))
            {
                if let Some(pk_col) = cols.iter_mut().find(|c| c.is_primary_key) {
                    pk_col.is_auto_increment = true;
                }
            }
            let without_rowid = create_sql.as_deref().is_some_and(is_without_rowid_sql);
            let hidden_row_id = if kind == TableKind::Table && !without_rowid {
                sqlite_rowid_alias(cols.iter().map(|c: &ColumnDef| c.name.as_str())).map(|alias| {
                    HiddenRowIdKind::SqliteRowid {
                        alias: alias.to_string(),
                    }
                })
            } else {
                None
            };

            let unique_constraints: Vec<UniqueConstraintDef> = indexes
                .iter()
                .filter(|i| i.is_unique && !i.is_primary && !i.is_partial)
                .map(|i| UniqueConstraintDef {
                    name: i.name.clone(),
                    columns: i.columns.clone(),
                })
                .collect();

            let mut triggers = Vec::new();
            for catalog in &catalogs {
                if let Ok(mut t_stmt) = guard.prepare(&format!(
                    "SELECT name, sql FROM {catalog} WHERE type = 'trigger' AND tbl_name = ?1"
                )) {
                    if let Ok(rows) = t_stmt.query_map([&table_name], |r| {
                        Ok(TriggerDef {
                            name: r.get(0)?,
                            table_name: table_name.clone(),
                            timing: "TRIGGER".into(),
                            event: String::new(),
                            definition: r.get(1)?,
                        })
                    }) {
                        for row in rows.flatten() {
                            triggers.push(row);
                        }
                    }
                }
            }

            Ok(TableStructure {
                schema: schema_name,
                name: table_name,
                kind,
                columns: cols,
                primary_key,
                foreign_keys,
                indexes,
                unique_constraints,
                triggers,
                comment: None,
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
        _schema: Option<&str>,
        table: &str,
    ) -> DbResult<Vec<TableRef>> {
        let conn = Arc::clone(&self.conn);
        let target = table.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let table_names: Vec<String> = {
                let mut stmt = guard
                    .prepare(
                        "SELECT name FROM sqlite_master \
                         WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                    )
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| DbError::Internal(e.to_string()))?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| DbError::Internal(e.to_string()))?
            };

            let mut out = Vec::new();
            for candidate in table_names {
                let escaped = candidate.replace('"', "\"\"");
                let Ok(mut stmt) =
                    guard.prepare(&format!("PRAGMA foreign_key_list(\"{escaped}\")"))
                else {
                    continue;
                };
                let matches = stmt
                    .query_map([], |r| r.get::<_, String>(2))
                    .ok()
                    .into_iter()
                    .flatten()
                    .filter_map(Result::ok)
                    .any(|ref_tbl| ref_tbl.eq_ignore_ascii_case(&target));
                if matches {
                    out.push(TableRef {
                        schema: Some("main".into()),
                        name: candidate,
                    });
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
        let sql = sql.to_string();
        let token = cancel.clone();
        self.with_conn(&cancel, move |conn| {
            run_query_sync(conn, &sql, true, limits, &token)
        })
        .await
        .map(|r| vec![r])
    }

    async fn stream_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        batch_rows: usize,
        out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let sql = sql.to_string();
        self.with_conn(&cancel, move |conn| {
            let mut stmt = conn.prepare(&sql).map_err(sqlite_err)?;
            let width = stmt.column_count();
            if width == 0 {
                return Ok(());
            }
            let mut batcher = RowBatcher::new(result_columns(&stmt), batch_rows);
            let mut rows = stmt.query([]).map_err(sqlite_err)?;
            while let Some(row) = rows.next().map_err(sqlite_err)? {
                let vals = (0..width)
                    .map(|i| {
                        sqlite_val_to_db_value(row.get_ref(i).unwrap_or(ValueRef::Null), false)
                    })
                    .collect();
                if let Some(batch) = batcher.push(vals) {
                    if out.blocking_send(batch).is_err() {
                        return Ok(());
                    }
                }
            }
            if let Some(batch) = batcher.finish() {
                let _ = out.blocking_send(batch);
            }
            Ok(())
        })
        .await
    }

    fn transaction_state(&self) -> TransactionState {
        let active = self
            .conn
            .try_lock()
            .map(|c| !c.is_autocommit())
            .unwrap_or(false);
        TransactionState {
            manual: active,
            pending: active,
            pending_statements: u32::from(active),
        }
    }

    async fn begin_transaction(&self) -> DbResult<bool> {
        self.with_conn(&CancellationToken::new(), |conn| {
            if !conn.is_autocommit() {
                return Err(open_transaction_error());
            }
            conn.execute_batch("BEGIN").map_err(sqlite_err)?;
            Ok(true)
        })
        .await
    }

    async fn commit(&self) -> DbResult<()> {
        self.run_batch_sql("COMMIT").await
    }

    async fn rollback(&self) -> DbResult<()> {
        self.run_batch_sql("ROLLBACK").await
    }

    async fn set_auto_commit(&self, auto_commit: bool) -> DbResult<TransactionState> {
        let active = self.transaction_state().pending;
        if !auto_commit && !active {
            let _ = self.begin_transaction().await?;
        } else if auto_commit && active {
            self.commit().await?;
        }
        Ok(self.transaction_state())
    }

    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let stmts = statements.to_vec();
        self.with_conn(&cancel, move |conn| {
            atomically(conn, |conn| {
                let mut total = 0u64;
                for (idx, stmt) in stmts.iter().enumerate() {
                    let n = conn
                        .execute(&stmt.sql, [])
                        .map_err(|e| match sqlite_err(e) {
                            DbError::QueryFailed {
                                message, line, col, ..
                            } => DbError::QueryFailed {
                                message,
                                line,
                                col,
                                detail: Some(stmt.sql.clone()),
                            },
                            other => other,
                        })? as u64;
                    // `changes()` excludes rows changed by triggers.
                    if let Some(expected) = stmt.expected_rows.filter(|e| *e != n) {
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
                Ok(total)
            })
        })
        .await
    }

    async fn bulk_import_rows(
        &self,
        schema: Option<&str>,
        table: &str,
        columns: &[String],
        rows: &[Vec<DbValue>],
        use_transaction: bool,
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        if rows.is_empty() || columns.is_empty() {
            return Ok(0);
        }
        let dialect = SqlDialect::Sqlite;
        let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        // One statement parsed once and run per row: far cheaper than parsing the
        // values as SQL text.
        let sql = format!(
            "INSERT INTO {} ({}) VALUES ({})",
            dialect.quote_table(schema, table),
            cols.join(", "),
            vec!["?"; cols.len()].join(", ")
        );
        let rows = rows.to_vec();
        self.with_conn(&cancel, move |conn| {
            // Without a transaction each block of rows still commits together: a
            // commit per row would sync the disk for every single one.
            let block = if use_transaction { rows.len() } else { 500 };
            let mut total = 0u64;
            for chunk in rows.chunks(block) {
                total += atomically(conn, |conn| {
                    let mut stmt = conn.prepare_cached(&sql).map_err(sqlite_err)?;
                    let mut inserted = 0u64;
                    for row in chunk {
                        inserted += stmt
                            .execute(rusqlite::params_from_iter(row.iter().map(bind_value)))
                            .map_err(sqlite_err)? as u64;
                    }
                    Ok(inserted)
                })?;
            }
            Ok(total)
        })
        .await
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
        let limits = FetchLimits {
            max_rows: Some(fetch_limit),
            ..Default::default()
        };
        // Structure first (local PRAGMAs: cheap, no cache needed): a table without
        // a usable key is read with its rowid as an extra trailing column (U2-06).
        let structure = self
            .get_table_structure(request.schema.as_deref(), &request.table)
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
            )) => {
                if cancel.is_cancelled() {
                    Err(DbError::Cancelled)
                } else {
                    Ok(TableCountResult {
                        count: None,
                        estimated: false,
                        timed_out: true,
                        elapsed_ms: start.elapsed().as_millis() as u64,
                    })
                }
            }
            Err(e) => Err(DbError::Internal(e.to_string())),
        }
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        locator: &RowLocator,
    ) -> DbResult<CellInspectorPayload> {
        let sql = full_cell_sql(schema, table, column, locator, SqlDialect::Sqlite)?;
        let conn = Arc::clone(&self.conn);
        let col_name = column.to_string();
        let val = tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let res = run_query_sync(
                &guard,
                &sql,
                false,
                FetchLimits {
                    max_rows: Some(2),
                    ..Default::default()
                },
                &CancellationToken::new(),
            )?;
            take_single_cell(res.rows)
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

    // ---------------------------------------------------------------------
    // UPGRADE-2: editing tables without a primary key
    // ---------------------------------------------------------------------

    use plc_db_core::{RowDelete, RowIdentityMode, RowUpdate, TableChangeSet};
    use std::collections::BTreeMap;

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

    async fn page(s: &Arc<dyn DbSession>, table: &str) -> QueryResult {
        s.query_table_page(&page_request(table), None, None, CancellationToken::new())
            .await
            .expect("page")
    }

    async fn scalar(s: &Arc<dyn DbSession>, sql: &str) -> String {
        let res = s
            .execute_statement(sql, CancellationToken::new(), FetchLimits::default())
            .await
            .expect(sql);
        res[0].rows[0][0].to_display_string()
    }

    fn match_values(page: &QueryResult, row: usize) -> BTreeMap<String, DbValue> {
        page.columns
            .iter()
            .map(|c| c.name.clone())
            .zip(page.rows[row].iter().cloned())
            .collect()
    }

    fn base_changeset(page: &QueryResult, table: &str) -> TableChangeSet {
        TableChangeSet {
            schema: None,
            table: table.into(),
            primary_key_columns: page.row_identity_columns.clone(),
            identity_mode: page.row_identity_mode.expect("identity mode"),
            column_types: page
                .columns
                .iter()
                .map(|c| (c.name.clone(), c.data_type.clone()))
                .collect(),
            ..Default::default()
        }
    }

    fn update_row(page: &QueryResult, row: usize, col: &str, value: DbValue) -> RowUpdate {
        RowUpdate {
            primary_key: match_values(page, row),
            changes: BTreeMap::from([(col.to_string(), value)]),
            row_key: Some(format!("row:{row}")),
            row_locator: page.row_locators.as_ref().map(|l| l[row].clone()),
            expected_rows: None,
        }
    }

    fn delete_row(page: &QueryResult, row: usize) -> RowDelete {
        RowDelete {
            primary_key: match_values(page, row),
            row_key: Some(format!("row:{row}")),
            row_locator: page.row_locators.as_ref().map(|l| l[row].clone()),
            expected_rows: None,
        }
    }

    async fn commit(s: &Arc<dyn DbSession>, cs: &TableChangeSet) -> DbResult<u64> {
        let plan = plc_db_sql::build_changeset_plan(cs, SqlDialect::Sqlite)?;
        s.execute_checked_transaction(&plan.statements, CancellationToken::new())
            .await
    }

    #[tokio::test]
    async fn structure_reports_kind_rowid_alias_and_restricted_indexes() {
        let s = memory_session().await;
        exec(
            &s,
            "CREATE TABLE t (a INT NOT NULL, b TEXT NOT NULL, c TEXT)",
        )
        .await;
        exec(
            &s,
            "CREATE UNIQUE INDEX t_partial ON t (a) WHERE c IS NOT NULL",
        )
        .await;
        exec(&s, "CREATE UNIQUE INDEX t_expr ON t (a, lower(b))").await;
        exec(
            &s,
            "CREATE TABLE w (k TEXT PRIMARY KEY, v INT) WITHOUT ROWID",
        )
        .await;
        exec(&s, "CREATE TABLE r (rowid INT, _rowid_ INT, v TEXT)").await;
        exec(&s, "CREATE VIEW v AS SELECT a FROM t").await;

        let t = s.get_table_structure(None, "t").await.unwrap();
        assert_eq!(t.kind, TableKind::Table);
        assert_eq!(
            t.hidden_row_id,
            Some(HiddenRowIdKind::SqliteRowid {
                alias: "_rowid_".into()
            })
        );
        assert_eq!(t.indexes.len(), 2);
        assert!(t.indexes.iter().all(|i| i.is_unique && i.is_partial));
        assert_eq!(
            crate::resolve_row_identity(&t).0,
            RowIdentityMode::HiddenRowId
        );

        let w = s.get_table_structure(None, "w").await.unwrap();
        assert_eq!(w.hidden_row_id, None);

        let r = s.get_table_structure(None, "r").await.unwrap();
        assert_eq!(
            r.hidden_row_id,
            Some(HiddenRowIdKind::SqliteRowid {
                alias: "oid".into()
            })
        );

        let v = s.get_table_structure(None, "v").await.unwrap();
        assert_eq!(v.kind, TableKind::View);
        assert_eq!(crate::resolve_row_identity(&v).0, RowIdentityMode::ReadOnly);
        let vp = page(&s, "v").await;
        assert_eq!(vp.row_identity_mode, Some(RowIdentityMode::ReadOnly));
        assert!(vp.row_locators.is_none());
    }

    #[tokio::test]
    async fn unique_not_null_key_is_used_but_nullable_unique_is_not() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE u (email TEXT NOT NULL UNIQUE, n INT)").await;
        exec(&s, "CREATE TABLE un (email TEXT UNIQUE, n INT)").await;
        exec(&s, "INSERT INTO u VALUES ('a@x', 1), ('b@x', 2)").await;

        let p = page(&s, "u").await;
        assert_eq!(p.row_identity_mode, Some(RowIdentityMode::UniqueKey));
        assert_eq!(p.row_identity_columns, vec!["email".to_string()]);
        assert!(p.row_locators.is_none());
        let mut cs = base_changeset(&p, "u");
        let mut upd = update_row(&p, 0, "n", DbValue::int64(10));
        upd.primary_key = BTreeMap::from([("email".to_string(), DbValue::Text("a@x".into()))]);
        cs.updates.push(upd);
        assert_eq!(commit(&s, &cs).await.unwrap(), 1);
        assert_eq!(
            scalar(&s, "SELECT n FROM u WHERE email = 'a@x'").await,
            "10"
        );

        let pn = page(&s, "un").await;
        assert_eq!(pn.row_identity_mode, Some(RowIdentityMode::HiddenRowId));
    }

    #[tokio::test]
    async fn hidden_rowid_edits_exactly_one_of_two_identical_rows() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE d (a INT, b TEXT)").await;
        exec(&s, "INSERT INTO d VALUES (1, 'A'), (1, 'A')").await;

        let p = page(&s, "d").await;
        assert_eq!(p.row_identity_mode, Some(RowIdentityMode::HiddenRowId));
        // The rowid never shows up as a user column.
        assert_eq!(p.columns.len(), 2);
        assert!(p.rows.iter().all(|r| r.len() == 2));
        assert_eq!(p.row_locators.as_ref().map(Vec::len), Some(2));

        let mut cs = base_changeset(&p, "d");
        cs.updates
            .push(update_row(&p, 0, "b", DbValue::Text("B".into())));
        assert_eq!(commit(&s, &cs).await.unwrap(), 1);
        assert_eq!(
            scalar(&s, "SELECT COUNT(*) FROM d WHERE b = 'B'").await,
            "1"
        );
        assert_eq!(
            scalar(&s, "SELECT COUNT(*) FROM d WHERE b = 'A'").await,
            "1"
        );
    }

    #[tokio::test]
    async fn reused_rowid_never_edits_another_row() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE g (a INT, b TEXT)").await;
        exec(&s, "INSERT INTO g VALUES (1, 'x'), (2, 'y'), (3, 'z')").await;
        let p = page(&s, "g").await;
        let row = p
            .rows
            .iter()
            .position(|r| r[0] == DbValue::int64(2))
            .expect("row a=2");

        // Another session deletes the row and its rowid is handed to a new row
        // (what VACUUM renumbering does to tables without INTEGER PRIMARY KEY).
        let rowid = p.row_locators.as_ref().unwrap()[row].to_display_string();
        exec(&s, "DELETE FROM g WHERE a = 2").await;
        exec(
            &s,
            &format!("INSERT INTO g (rowid, a, b) VALUES ({rowid}, 9, 'q')"),
        )
        .await;

        let mut cs = base_changeset(&p, "g");
        cs.updates
            .push(update_row(&p, row, "b", DbValue::Text("changed".into())));
        match commit(&s, &cs).await {
            Err(DbError::AffectedRowsMismatch {
                expected, actual, ..
            }) => assert_eq!((expected, actual), (1, 0)),
            other => panic!("expected a mismatch, got {other:?}"),
        }
        assert_eq!(scalar(&s, "SELECT b FROM g WHERE a = 9").await, "q");
        assert_eq!(
            scalar(&s, "SELECT COUNT(*) FROM g WHERE b = 'changed'").await,
            "0"
        );
    }

    #[tokio::test]
    async fn all_columns_guard_rolls_back_duplicates_and_merges_deletes() {
        let s = memory_session().await;
        // Every rowid alias is shadowed by a real column -> AllColumns.
        exec(
            &s,
            "CREATE TABLE s (rowid INT, _rowid_ INT, oid INT, v TEXT, blob_col BLOB)",
        )
        .await;
        exec(
            &s,
            "INSERT INTO s VALUES (1, 1, 1, 'A', x'00'), (1, 1, 1, 'A', x'00'), \
             (2, 2, 2, NULL, x'01')",
        )
        .await;
        let p = page(&s, "s").await;
        assert_eq!(p.row_identity_mode, Some(RowIdentityMode::AllColumns));
        let dup_rows: Vec<usize> = (0..p.rows.len())
            .filter(|i| p.rows[*i][3] == DbValue::Text("A".into()))
            .collect();
        let null_row = (0..p.rows.len()).find(|i| p.rows[*i][3].is_null()).unwrap();

        // Updating one of two identical rows matches 2 rows -> rolled back.
        let mut cs = base_changeset(&p, "s");
        cs.updates
            .push(update_row(&p, dup_rows[0], "v", DbValue::Text("B".into())));
        cs.updates.push(update_row(
            &p,
            null_row,
            "v",
            DbValue::Text("was null".into()),
        ));
        match commit(&s, &cs).await {
            Err(DbError::AffectedRowsMismatch {
                expected,
                actual,
                row_key,
                ..
            }) => {
                assert_eq!((expected, actual), (1, 2));
                assert_eq!(row_key, Some(format!("row:{}", dup_rows[0])));
            }
            other => panic!("expected a mismatch, got {other:?}"),
        }
        assert_eq!(
            scalar(&s, "SELECT COUNT(*) FROM s WHERE v = 'A'").await,
            "2"
        );
        assert_eq!(
            scalar(&s, "SELECT COUNT(*) FROM s WHERE v IS NULL").await,
            "1"
        );

        // A unique row (with NULL) is updated fine.
        let mut cs = base_changeset(&p, "s");
        cs.updates.push(update_row(
            &p,
            null_row,
            "v",
            DbValue::Text("was null".into()),
        ));
        assert_eq!(commit(&s, &cs).await.unwrap(), 1);

        // Deleting both identical rows -> one DELETE expecting 2 rows.
        let mut cs = base_changeset(&p, "s");
        cs.deletes.push(delete_row(&p, dup_rows[0]));
        cs.deletes.push(delete_row(&p, dup_rows[1]));
        let plan = plc_db_sql::build_changeset_plan(&cs, SqlDialect::Sqlite).unwrap();
        assert_eq!(plan.statements.len(), 1);
        assert_eq!(plan.statements[0].expected_rows, Some(2));
        assert!(plan.warnings.iter().any(|w| w.contains("blob_col")));
        assert_eq!(commit(&s, &cs).await.unwrap(), 2);
        assert_eq!(scalar(&s, "SELECT COUNT(*) FROM s").await, "1");
    }

    #[tokio::test]
    async fn full_cell_requires_exactly_one_matching_row() {
        let s = memory_session().await;
        exec(&s, "CREATE TABLE f (a INT, b TEXT)").await;
        exec(&s, "INSERT INTO f VALUES (1, 'A'), (1, 'A')").await;
        let p = page(&s, "f").await;
        let locator = RowLocator {
            mode: RowIdentityMode::HiddenRowId,
            match_values: match_values(&p, 0),
            row_locator: p.row_locators.as_ref().map(|l| l[0].clone()),
            column_types: base_changeset(&p, "f").column_types,
        };
        let cell = s.fetch_full_cell(None, "f", "b", &locator).await.unwrap();
        assert_eq!(cell.value, DbValue::Text("A".into()));

        let ambiguous = RowLocator {
            mode: RowIdentityMode::AllColumns,
            row_locator: None,
            ..locator
        };
        assert!(s.fetch_full_cell(None, "f", "b", &ambiguous).await.is_err());
    }
}
