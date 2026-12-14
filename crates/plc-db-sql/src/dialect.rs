use base64::Engine as _;
use plc_db_core::{DatabaseEngine, DbValue};

/// SQL dialect abstraction handling identifier quoting, literal formatting,
/// and pagination syntax across supported SQL engines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlDialect {
    Postgres,
    MySql,
    Sqlite,
    Mssql,
    DuckDb,
    ClickHouse,
}

impl From<DatabaseEngine> for SqlDialect {
    fn from(engine: DatabaseEngine) -> Self {
        match engine {
            DatabaseEngine::Postgres => Self::Postgres,
            DatabaseEngine::MySql => Self::MySql,
            DatabaseEngine::Sqlite => Self::Sqlite,
            DatabaseEngine::Mssql => Self::Mssql,
            DatabaseEngine::DuckDb => Self::DuckDb,
            DatabaseEngine::ClickHouse => Self::ClickHouse,
            DatabaseEngine::Redis | DatabaseEngine::MongoDb => Self::Postgres,
        }
    }
}

impl SqlDialect {
    /// Quotes an identifier safely for this dialect.
    pub fn quote_ident(self, ident: &str) -> String {
        match self {
            Self::MySql => format!("`{}`", ident.replace('`', "``")),
            Self::Mssql => format!("[{}]", ident.replace(']', "]]")),
            Self::Postgres | Self::Sqlite | Self::DuckDb | Self::ClickHouse => {
                format!("\"{}\"", ident.replace('"', "\"\""))
            }
        }
    }

    /// Quotes an optionally schema-qualified table name.
    pub fn quote_table(self, schema: Option<&str>, table: &str) -> String {
        match schema.filter(|s| !s.is_empty()) {
            Some(s) => format!("{}.{}", self.quote_ident(s), self.quote_ident(table)),
            None => self.quote_ident(table),
        }
    }

    /// Escapes a string literal safely for SQL.
    pub fn quote_string(self, s: &str) -> String {
        match self {
            Self::MySql => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''")),
            _ => format!("'{}'", s.replace('\'', "''")),
        }
    }

    /// Case-insensitive substring match operator for this dialect.
    pub fn ilike_op(self) -> &'static str {
        match self {
            Self::Postgres | Self::DuckDb | Self::ClickHouse => "ILIKE",
            Self::MySql | Self::Sqlite | Self::Mssql => "LIKE",
        }
    }

    /// Formats a `DbValue` into a dialect-appropriate SQL literal.
    pub fn format_literal(self, value: &DbValue) -> String {
        match value {
            DbValue::Null => "NULL".to_string(),
            DbValue::Bool(b) => match self {
                Self::Mssql | Self::Sqlite => if *b { "1" } else { "0" }.to_string(),
                _ => if *b { "TRUE" } else { "FALSE" }.to_string(),
            },
            DbValue::Int64(s) | DbValue::Decimal(s) => {
                // Validate numeric string to prevent injection
                if s.chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '-' | '+' | '.' | 'e' | 'E'))
                    && !s.is_empty()
                {
                    s.clone()
                } else {
                    self.quote_string(s)
                }
            }
            DbValue::Float64(f) => {
                if f.is_finite() {
                    f.to_string()
                } else {
                    "NULL".to_string()
                }
            }
            DbValue::Text(s)
            | DbValue::Date(s)
            | DbValue::Time(s)
            | DbValue::Timestamp(s)
            | DbValue::Uuid(s) => self.quote_string(s),
            DbValue::Json(s) => match self {
                Self::Postgres => format!("{}::jsonb", self.quote_string(s)),
                _ => self.quote_string(s),
            },
            DbValue::Bytes { base64, .. } => {
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(base64)
                    .unwrap_or_default();
                let encoded = hex::encode(raw);
                match self {
                    Self::Postgres => format!("E'\\\\x{encoded}'"),
                    Self::Sqlite | Self::MySql => format!("X'{encoded}'"),
                    Self::Mssql => format!("0x{encoded}"),
                    _ => format!("X'{encoded}'"),
                }
            }
            DbValue::Array(items) => {
                let inner: Vec<String> = items.iter().map(|v| self.format_literal(v)).collect();
                match self {
                    Self::Postgres | Self::DuckDb | Self::ClickHouse => {
                        format!("ARRAY[{}]", inner.join(", "))
                    }
                    _ => self.quote_string(&format!("[{}]", inner.join(", "))),
                }
            }
            DbValue::Truncated { preview, .. } => self.quote_string(preview),
        }
    }
}
