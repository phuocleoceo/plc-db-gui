#[cfg(feature = "duckdb")]
pub mod duckdb;
#[cfg(feature = "mongodb")]
pub mod mongo;
#[cfg(feature = "mssql")]
pub mod mssql;
#[cfg(feature = "mysql")]
pub mod mysql;
#[cfg(feature = "oracle")]
pub mod oracle;
#[cfg(feature = "postgres")]
pub mod postgres;
#[cfg(feature = "redis")]
pub mod redis;
#[cfg(feature = "sqlite")]
pub mod sqlite;

pub(crate) mod tls;

use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, ColumnMeta, DatabaseEngine, DbDriver,
    DbError, DbResult, DbValue, QueryResult, RowIdentityMode, RowLocator, TableDataRequest,
    TableKind, TableStructure, TableSummary,
};
use plc_db_sql::SqlDialect;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// Runs `on_cancel` (tell the server to stop) once a statement's token fires.
///
/// Dropping the guard stops the task, so a statement that returns early with an
/// error never leaves one waiting forever for a cancel that will not come.
pub(crate) struct CancelWatcher {
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl CancelWatcher {
    pub(crate) fn spawn<F>(cancel: &CancellationToken, on_cancel: F) -> Self
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let token = cancel.clone();
        Self {
            cancel: cancel.clone(),
            task: tokio::spawn(async move {
                token.cancelled().await;
                on_cancel.await;
            }),
        }
    }

    /// Call when the statement is over, before the connection runs another one: a
    /// cancel request that is already on its way is waited for, so it cannot hit
    /// the next statement.
    pub(crate) async fn finish(mut self) {
        if self.cancel.is_cancelled() {
            let _ = tokio::time::timeout(CANCEL_REQUEST_TIMEOUT, &mut self.task).await;
        }
    }
}

impl Drop for CancelWatcher {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Longest wait for a cancel request that is being delivered.
const CANCEL_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// Percent-encodes a user name or password for the authority part of a URI.
#[cfg(feature = "mongodb")]
pub(crate) fn encode_uri_userinfo(raw: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// How long a cached table structure is trusted for grid annotations (PK / FK / nullability).
const STRUCTURE_CACHE_TTL: Duration = Duration::from_secs(60);

/// Short-lived per-table structure cache shared by the SQL drivers, so paging,
/// sorting and filtering a grid does not re-run catalog lookups on every page.
/// Drivers clear it whenever they run a statement that may change structure.
#[derive(Default)]
pub(crate) struct StructureCache {
    entries: Mutex<HashMap<(String, String), (Instant, TableStructure)>>,
}

impl StructureCache {
    pub(crate) fn get(&self, schema: &str, table: &str) -> Option<TableStructure> {
        let entries = self.entries.lock().ok()?;
        let (at, structure) = entries.get(&(schema.to_string(), table.to_string()))?;
        (at.elapsed() < STRUCTURE_CACHE_TTL).then(|| structure.clone())
    }

    pub(crate) fn put(&self, schema: &str, table: &str, structure: &TableStructure) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert(
                (schema.to_string(), table.to_string()),
                (Instant::now(), structure.clone()),
            );
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}

/// Copies PK / FK / nullability (and, when `declared_types` is set, the declared
/// column type) from a table structure onto result-set columns.
pub(crate) fn annotate_columns(
    columns: &mut [ColumnMeta],
    structure: &TableStructure,
    declared_types: bool,
) {
    for col_meta in columns {
        if let Some(def) = structure.columns.iter().find(|c| c.name == col_meta.name) {
            if declared_types {
                col_meta.data_type = def.data_type.clone();
            }
            col_meta.nullable = def.nullable;
            col_meta.is_primary_key = def.is_primary_key;
            col_meta.comment = def.comment.clone();
        }
        // Composite FKs are one entry per constraint: map the column to the
        // referenced column at the same position, not always the first one.
        if let Some((fk, pos)) = structure.foreign_keys.iter().find_map(|fk| {
            fk.columns
                .iter()
                .position(|c| c == &col_meta.name)
                .map(|pos| (fk, pos))
        }) {
            col_meta.fk_ref_table = Some(fk.ref_table.clone());
            col_meta.fk_ref_column = fk
                .ref_columns
                .get(pos)
                .or_else(|| fk.ref_columns.first())
                .cloned();
        }
    }
}

/// Grid pages are fetched with `LIMIT limit + 1`; the extra sentinel row only tells
/// whether another page exists. Read it as a normal row (stopping early via
/// `max_rows` would cancel / kill a query that has already finished), then trim here.
pub(crate) fn trim_page_sentinel(page: &mut QueryResult, limit: u32) {
    let limit = limit as usize;
    if page.rows.len() > limit {
        page.rows.truncate(limit);
        page.has_more = true;
    }
    if let Some(locators) = page.row_locators.as_mut() {
        locators.truncate(limit);
    }
}

/// Table-wide unique key usable as row identity (U2-05): a unique constraint or
/// unique index (drivers only report full-table, non-partial, non-expression,
/// non-prefix ones with their columns) whose columns all exist and are `NOT NULL`.
/// Several candidates: fewest columns, then by column names (stable).
pub(crate) fn pick_unique_not_null_key(structure: &TableStructure) -> Option<Vec<String>> {
    let not_null = |name: &String| {
        structure
            .columns
            .iter()
            .any(|c| &c.name == name && !c.nullable)
    };
    structure
        .unique_constraints
        .iter()
        .map(|u| &u.columns)
        .chain(
            structure
                .indexes
                .iter()
                .filter(|i| i.is_unique && !i.is_primary && !i.is_partial)
                .map(|i| &i.columns),
        )
        .filter(|cols| !cols.is_empty() && cols.iter().all(&not_null))
        .min_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)))
        .cloned()
}

/// Row identity ladder (UPGRADE-2 §2): read-only object -> primary key ->
/// unique NOT NULL key -> physical row id -> all comparable columns.
pub(crate) fn resolve_row_identity(structure: &TableStructure) -> (RowIdentityMode, Vec<String>) {
    if structure.kind != TableKind::Table {
        return (RowIdentityMode::ReadOnly, vec![]);
    }
    let pk_cols: Vec<String> = match &structure.primary_key {
        Some(pk) if !pk.columns.is_empty() => pk.columns.clone(),
        _ => structure
            .columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.clone())
            .collect(),
    };
    if !pk_cols.is_empty() {
        return (RowIdentityMode::PrimaryKey, pk_cols);
    }
    if let Some(key) = pick_unique_not_null_key(structure) {
        return (RowIdentityMode::UniqueKey, key);
    }
    if structure.hidden_row_id.is_some() {
        return (RowIdentityMode::HiddenRowId, vec![]);
    }
    (RowIdentityMode::AllColumns, vec![])
}

/// The grid page SQL extended with the physical row id column, when the table
/// structure resolves to `HiddenRowId` (U2-06). `None`: run `page_sql` as is.
pub(crate) fn row_id_page_sql(
    page_sql: &str,
    request: &TableDataRequest,
    structure: Option<&TableStructure>,
) -> Option<String> {
    let structure = structure?;
    if resolve_row_identity(structure).0 != RowIdentityMode::HiddenRowId {
        return None;
    }
    plc_db_sql::select_page_with_row_id(
        page_sql,
        request.schema.as_deref(),
        &request.table,
        structure.hidden_row_id.as_ref()?,
    )
}

/// Whether a failed row-id page query should be retried without the row id
/// (engine / object does not support it), rather than reported (timeouts,
/// cancellation, lost connections are reported).
pub(crate) fn is_missing_row_id_error(err: &DbError) -> bool {
    let DbError::QueryFailed { message, .. } = err else {
        return false;
    };
    let msg = message.to_ascii_lowercase();
    [
        "no such column",
        "does not exist",
        "invalid identifier",
        "ora-00904",
        "ora-01445",
        "binder error",
        "not found",
        "rowid",
        "ctid",
        "tableoid",
    ]
    .iter()
    .any(|needle| msg.contains(needle))
}

/// Runs a grid page query through `run`: with the trailing row-id column when
/// `rowid_sql` is set, falling back to the plain `page_sql` when the engine or
/// object rejects the row id (U2-06). Returns the page — row ids already moved
/// into `row_locators` — and whether it carries them.
pub(crate) async fn fetch_page_with_row_ids<F, Fut>(
    page_sql: &str,
    rowid_sql: Option<String>,
    table: &str,
    run: F,
) -> DbResult<(QueryResult, bool)>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = DbResult<QueryResult>>,
{
    if let Some(rowid_sql) = rowid_sql {
        match run(rowid_sql).await {
            Ok(mut page) => {
                split_row_locators(&mut page);
                return Ok((page, true));
            }
            Err(err) if is_missing_row_id_error(&err) => {
                tracing::warn!(
                    table = %table,
                    error = %err,
                    "Row id unavailable; falling back to matching rows by value"
                );
            }
            Err(err) => return Err(err),
        }
    }
    Ok((run(page_sql.to_string()).await?, false))
}

/// Moves the trailing row-id column added by [`row_id_page_sql`] out of
/// `columns` / `rows` into `row_locators`.
pub(crate) fn split_row_locators(page: &mut QueryResult) {
    if page.columns.pop().is_none() {
        return;
    }
    let locators = page
        .rows
        .iter_mut()
        .map(|row| row.pop().unwrap_or(DbValue::Null))
        .collect();
    page.row_locators = Some(locators);
}

/// Annotates a table page from its structure and sets its row identity; when
/// the structure could not be read, the page is still returned but marked
/// read-only with the reason instead of looking like "no primary key" (U2-10).
/// `has_row_ids`: the page carries `row_locators` (a `HiddenRowId` table read
/// without them falls back to `AllColumns`).
pub(crate) fn apply_page_structure(
    page: &mut QueryResult,
    structure: &DbResult<TableStructure>,
    declared_types: bool,
    has_row_ids: bool,
    table: &str,
) {
    match structure {
        Ok(structure) => {
            annotate_columns(&mut page.columns, structure, declared_types);
            let (mut mode, columns) = resolve_row_identity(structure);
            if mode == RowIdentityMode::HiddenRowId && !has_row_ids {
                mode = RowIdentityMode::AllColumns;
            }
            if mode != RowIdentityMode::HiddenRowId {
                page.row_locators = None;
            }
            page.row_identity_mode = Some(mode);
            page.row_identity_columns = columns;
        }
        Err(err) => {
            tracing::warn!(
                table = %table,
                error = %err,
                "Failed to load table structure for grid annotations"
            );
            page.metadata_warning = Some(format!("Could not read table constraints: {err}"));
            page.row_identity_mode = Some(RowIdentityMode::ReadOnly);
            page.row_identity_columns = vec![];
            page.row_locators = None;
        }
    }
}

/// Builds schema-cache entries from a table list plus ONE bulk column query
/// (`(schema, table, column)` rows), instead of one structure lookup per table.
pub(crate) fn group_cached_tables(
    tables: Vec<TableSummary>,
    columns: Vec<(String, String, CachedColumnMeta)>,
) -> Vec<CachedTableMeta> {
    let mut by_table: HashMap<(String, String), Vec<CachedColumnMeta>> = HashMap::new();
    for (schema, table, col) in columns {
        by_table.entry((schema, table)).or_default().push(col);
    }
    tables
        .into_iter()
        .map(|t| {
            let key = (t.schema.clone().unwrap_or_default(), t.name.clone());
            CachedTableMeta {
                columns: by_table.remove(&key).unwrap_or_default(),
                schema: t.schema,
                name: t.name,
                kind: t.kind,
            }
        })
        .collect()
}

/// Largest generated INSERT statement: below the smallest `max_allowed_packet`
/// default still in use (1 MiB on old MySQL / MariaDB servers).
const MAX_INSERT_BYTES: usize = 900 * 1024;

/// Builds `<prefix>(…), (…)` statements of at most `max_rows` rows and about
/// [`MAX_INSERT_BYTES`]. A single larger row still gets its own statement.
pub(crate) fn build_insert_batches(
    prefix: &str,
    rows: &[Vec<DbValue>],
    max_rows: usize,
    dialect: SqlDialect,
) -> Vec<String> {
    let mut statements = Vec::new();
    let mut sql = String::new();
    let mut in_batch = 0usize;
    for row in rows {
        let vals: Vec<String> = row.iter().map(|v| dialect.format_literal(v)).collect();
        let tuple = format!("({})", vals.join(", "));
        if in_batch > 0 && (in_batch >= max_rows || sql.len() + tuple.len() + 2 > MAX_INSERT_BYTES)
        {
            statements.push(std::mem::take(&mut sql));
            in_batch = 0;
        }
        sql.push_str(if in_batch == 0 { prefix } else { ", " });
        sql.push_str(&tuple);
        in_batch += 1;
    }
    if in_batch > 0 {
        statements.push(sql);
    }
    statements
}

/// An all-or-nothing job cannot start inside a transaction the user has open.
pub(crate) fn open_transaction_error() -> DbError {
    DbError::QueryFailed {
        message: "This connection has an open transaction. Commit it or roll it back first.".into(),
        line: None,
        col: None,
        detail: None,
    }
}

pub(crate) fn empty_query_result() -> QueryResult {
    QueryResult {
        columns: vec![],
        rows: vec![],
        rows_affected: None,
        total_rows: None,
        total_rows_estimated: false,
        elapsed_ms: 0,
        has_more: false,
        message: None,
        result_id: None,
        row_identity_mode: None,
        row_identity_columns: vec![],
        row_locators: None,
        metadata_warning: None,
    }
}

/// `SELECT <column>` for the Cell Inspector, reading at most 2 rows located by
/// the same rules as changeset statements (U2-08).
pub(crate) fn full_cell_sql(
    schema: Option<&str>,
    table: &str,
    column: &str,
    locator: &RowLocator,
    dialect: SqlDialect,
) -> DbResult<String> {
    let where_sql = plc_db_sql::build_row_locator_where(locator, dialect)?;
    let target = dialect.quote_table(schema, table);
    let col = dialect.quote_ident(column);
    Ok(match dialect {
        SqlDialect::Mssql => format!("SELECT TOP (2) {col} FROM {target} WHERE {where_sql}"),
        SqlDialect::Oracle => {
            format!("SELECT {col} FROM {target} WHERE {where_sql} FETCH FIRST 2 ROWS ONLY")
        }
        _ => format!("SELECT {col} FROM {target} WHERE {where_sql} LIMIT 2"),
    })
}

/// The single cell value of a [`full_cell_sql`] result; an error unless exactly
/// one row matched, so the inspector never shows another row's value.
pub(crate) fn take_single_cell(rows: Vec<Vec<DbValue>>) -> DbResult<DbValue> {
    let mut rows = rows.into_iter();
    let message = match (rows.next(), rows.next()) {
        (Some(mut row), None) => return Ok(row.pop().unwrap_or(DbValue::Null)),
        (None, _) => {
            "The row no longer exists or was modified by another session. Refresh the data."
        }
        (Some(_), Some(_)) => {
            "Several rows match this row's values, so the full value cannot be read safely."
        }
    };
    Err(DbError::QueryFailed {
        message: message.into(),
        line: None,
        col: None,
        detail: None,
    })
}

/// Registry of all statically compiled database engine drivers.
pub struct DriverRegistry {
    drivers: HashMap<DatabaseEngine, Arc<dyn DbDriver>>,
}

impl Default for DriverRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl DriverRegistry {
    pub fn new() -> Self {
        let mut drivers: HashMap<DatabaseEngine, Arc<dyn DbDriver>> = HashMap::new();

        #[cfg(feature = "sqlite")]
        drivers.insert(DatabaseEngine::Sqlite, Arc::new(sqlite::SqliteDriver));

        #[cfg(feature = "postgres")]
        drivers.insert(DatabaseEngine::Postgres, Arc::new(postgres::PostgresDriver));

        #[cfg(feature = "mysql")]
        drivers.insert(DatabaseEngine::MySql, Arc::new(mysql::MySqlDriver));

        #[cfg(feature = "mssql")]
        drivers.insert(DatabaseEngine::Mssql, Arc::new(mssql::MssqlDriver));

        #[cfg(feature = "oracle")]
        drivers.insert(DatabaseEngine::Oracle, Arc::new(oracle::OracleDriver));

        #[cfg(feature = "redis")]
        drivers.insert(DatabaseEngine::Redis, Arc::new(redis::RedisDriver));

        #[cfg(feature = "mongodb")]
        drivers.insert(DatabaseEngine::MongoDb, Arc::new(mongo::MongoDriver));

        #[cfg(feature = "duckdb")]
        drivers.insert(DatabaseEngine::DuckDb, Arc::new(duckdb::DuckDbDriver));

        Self { drivers }
    }

    pub fn get(&self, engine: DatabaseEngine) -> DbResult<Arc<dyn DbDriver>> {
        self.drivers
            .get(&engine)
            .cloned()
            .ok_or_else(|| DbError::Unsupported {
                engine: engine.display_name().into(),
                operation: "driver not enabled in this build".into(),
            })
    }

    pub fn supported_engines(&self) -> Vec<DatabaseEngine> {
        self.drivers.keys().copied().collect()
    }
}

/// Helper to build a rich `CellInspectorPayload` from a full `DbValue`.
pub(crate) fn build_cell_inspector_payload(
    column_name: &str,
    value: DbValue,
) -> CellInspectorPayload {
    use base64::Engine as _;

    let (byte_len, hex_dump, pretty_json) = match &value {
        DbValue::Bytes { base64, byte_len } => {
            let dump = base64::engine::general_purpose::STANDARD
                .decode(base64)
                .ok()
                .map(|bytes| format_hex_dump(&bytes));
            (*byte_len, dump, None)
        }
        DbValue::Json(raw) | DbValue::Text(raw) => {
            let pretty = serde_json::from_str::<serde_json::Value>(raw)
                .ok()
                .and_then(|v| serde_json::to_string_pretty(&v).ok());
            (raw.len() as u64, None, pretty)
        }
        other => (other.to_display_string().len() as u64, None, None),
    };

    CellInspectorPayload {
        column_name: column_name.to_string(),
        value,
        byte_len,
        hex_dump,
        pretty_json,
    }
}

/// The Cell Inspector hex view shows at most this many bytes (the whole value
/// stays available as base64): a 50 MB BLOB used to become a ~230 MB string.
const HEX_DUMP_MAX_BYTES: usize = 64 * 1024;

fn format_hex_dump(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let shown = &bytes[..bytes.len().min(HEX_DUMP_MAX_BYTES)];
    // 78 chars per 16-byte line.
    let mut out = String::with_capacity(shown.len().div_ceil(16) * 78 + 64);
    for (row_idx, chunk) in shown.chunks(16).enumerate() {
        let offset = row_idx * 16;
        let _ = write!(out, "{offset:08x}  ");
        for i in 0..16 {
            if let Some(b) = chunk.get(i) {
                let _ = write!(out, "{b:02x} ");
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            out.push(if (0x20..=0x7e).contains(&b) {
                b as char
            } else {
                '.'
            });
        }
        out.push_str("|\n");
    }
    if bytes.len() > shown.len() {
        let _ = writeln!(
            out,
            "… {} more bytes not shown ({} total)",
            bytes.len() - shown.len(),
            bytes.len()
        );
    }
    out
}
