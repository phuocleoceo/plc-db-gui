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
    DbError, DbResult, DbValue, QueryResult, TableStructure, TableSummary,
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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
    }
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
