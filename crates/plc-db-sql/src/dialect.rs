use base64::Engine as _;
use plc_db_core::{DatabaseEngine, DbValue, SqlCopyStyle};

/// SQL dialect abstraction handling identifier quoting, literal formatting,
/// and pagination syntax across supported SQL engines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlDialect {
    Postgres,
    MySql,
    Sqlite,
    Mssql,
    Oracle,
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
            DatabaseEngine::Oracle => Self::Oracle,
            DatabaseEngine::DuckDb => Self::DuckDb,
            DatabaseEngine::ClickHouse => Self::ClickHouse,
            DatabaseEngine::Redis | DatabaseEngine::MongoDb => Self::Postgres,
        }
    }
}

/// Quoting used by "Copy as SQL" for results of `engine`.
pub fn sql_copy_style(engine: DatabaseEngine) -> SqlCopyStyle {
    SqlCopyStyle {
        quote_ident: |engine, name| SqlDialect::from(engine).quote_ident(name),
        literal: |engine, value| SqlDialect::from(engine).format_literal(value),
        engine,
    }
}

impl SqlDialect {
    /// Quotes an identifier safely for this dialect.
    pub fn quote_ident(self, ident: &str) -> String {
        match self {
            Self::MySql => format!("`{}`", ident.replace('`', "``")),
            Self::Mssql => format!("[{}]", ident.replace(']', "]]")),
            Self::Postgres | Self::Sqlite | Self::Oracle | Self::DuckDb | Self::ClickHouse => {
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
            Self::MySql | Self::Sqlite | Self::Mssql | Self::Oracle => "LIKE",
        }
    }

    /// Whether `ilike_op` is NOT case-insensitive by itself, so the column and
    /// pattern must be folded with `UPPER()` (Oracle compares case-sensitively).
    pub fn needs_upper_for_ilike(self) -> bool {
        matches!(self, Self::Oracle)
    }

    /// Clause appended after a LIKE pattern escaped with backslashes. Oracle has
    /// no default LIKE escape character, so it must be declared explicitly.
    pub fn like_escape_clause(self) -> &'static str {
        match self {
            Self::Oracle => " ESCAPE '\\'",
            _ => "",
        }
    }

    /// Literal for a boolean (Oracle < 23c and MSSQL / SQLite have no boolean literal).
    pub fn bool_literal(self, value: bool) -> &'static str {
        match (self, value) {
            (Self::Mssql | Self::Sqlite | Self::Oracle, true) => "1",
            (Self::Mssql | Self::Sqlite | Self::Oracle, false) => "0",
            (_, true) => "TRUE",
            (_, false) => "FALSE",
        }
    }

    /// Formats a `DbValue` into a dialect-appropriate SQL literal.
    pub fn format_literal(self, value: &DbValue) -> String {
        match value {
            DbValue::Null => "NULL".to_string(),
            DbValue::Bool(b) => self.bool_literal(*b).to_string(),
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
            // Oracle parses quoted dates with session NLS formats; ANSI literals are
            // format-independent. Fall back to a plain string if the value does not
            // look like an ISO date / timestamp.
            DbValue::Date(s) if self == Self::Oracle => {
                oracle_datetime_literal(s, false).unwrap_or_else(|| self.quote_string(s))
            }
            DbValue::Timestamp(s) if self == Self::Oracle => {
                oracle_datetime_literal(s, true).unwrap_or_else(|| self.quote_string(s))
            }
            // SQL Server: N'…' keeps characters outside the database code page
            // (e.g. Vietnamese on a Latin1 collation) instead of turning them into '?'.
            DbValue::Text(s)
            | DbValue::Date(s)
            | DbValue::Time(s)
            | DbValue::Timestamp(s)
            | DbValue::Uuid(s)
                if self == Self::Mssql =>
            {
                format!("N{}", self.quote_string(s))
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
                    Self::Oracle => format!("HEXTORAW('{encoded}')"),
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

/// Builds an Oracle ANSI `DATE '…'` / `TIMESTAMP '…'` literal from an ISO-8601
/// string (`2024-05-01`, `2024-05-01T10:20:30.123`, `2024-05-01 10:20:30+07:00`).
fn oracle_datetime_literal(raw: &str, timestamp: bool) -> Option<String> {
    let s = raw.trim().replacen('T', " ", 1);
    let s = s
        .strip_suffix('Z')
        .map_or(s.clone(), |v| format!("{v} +00:00"));
    let bytes = s.as_bytes();
    let looks_iso = bytes.len() >= 10
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && s.chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '-' | ':' | '.' | ' ' | '+'));
    if !looks_iso {
        return None;
    }
    if !timestamp && s.len() == 10 {
        return Some(format!("DATE '{s}'"));
    }
    // A DATE column also accepts a TIMESTAMP literal (implicit conversion).
    let body = if s.len() == 10 {
        format!("{s} 00:00:00")
    } else {
        s
    };
    // `TIMESTAMP '… +07:00'` is a valid TIMESTAMP WITH TIME ZONE literal too.
    Some(format!("TIMESTAMP '{body}'"))
}
