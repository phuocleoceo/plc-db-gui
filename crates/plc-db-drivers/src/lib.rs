#[cfg(feature = "duckdb")]
pub mod duckdb;
#[cfg(feature = "mongodb")]
pub mod mongo;
#[cfg(feature = "mssql")]
pub mod mssql;
#[cfg(feature = "mysql")]
pub mod mysql;
#[cfg(feature = "postgres")]
pub mod postgres;
#[cfg(feature = "redis")]
pub mod redis;
#[cfg(feature = "sqlite")]
pub mod sqlite;

pub(crate) mod tls;

use plc_db_core::{CellInspectorPayload, DatabaseEngine, DbDriver, DbError, DbResult, DbValue};
use std::collections::HashMap;
use std::sync::Arc;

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

fn format_hex_dump(bytes: &[u8]) -> String {
    let mut out = String::new();
    for (row_idx, chunk) in bytes.chunks(16).enumerate() {
        let offset = row_idx * 16;
        out.push_str(&format!("{offset:08x}  "));
        for i in 0..16 {
            if let Some(b) = chunk.get(i) {
                out.push_str(&format!("{b:02x} "));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            let ch = if (0x20..=0x7e).contains(&b) {
                b as char
            } else {
                '.'
            };
            out.push(ch);
        }
        out.push_str("|\n");
    }
    out
}
