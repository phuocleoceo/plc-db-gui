use crate::error::{DbError, DbResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DatabaseEngine {
    Postgres,
    MySql,
    Sqlite,
    Mssql,
    Oracle,
    Redis,
    MongoDb,
    DuckDb,
    ClickHouse,
}

impl DatabaseEngine {
    pub fn default_port(self) -> Option<u16> {
        match self {
            Self::Postgres => Some(5432),
            Self::MySql => Some(3306),
            Self::Sqlite | Self::DuckDb => None,
            Self::Mssql => Some(1433),
            Self::Oracle => Some(1521),
            Self::Redis => Some(6379),
            Self::MongoDb => Some(27017),
            Self::ClickHouse => Some(8123),
        }
    }

    pub fn is_sql(self) -> bool {
        matches!(
            self,
            Self::Postgres
                | Self::MySql
                | Self::Sqlite
                | Self::Mssql
                | Self::Oracle
                | Self::DuckDb
                | Self::ClickHouse
        )
    }

    /// Engines whose sessions keep DML pending until an explicit COMMIT / ROLLBACK
    /// (unless the connection enables auto-commit).
    pub fn has_manual_transactions(self) -> bool {
        matches!(self, Self::Oracle)
    }

    pub fn is_file_based(self) -> bool {
        matches!(self, Self::Sqlite | Self::DuckDb)
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Postgres => "PostgreSQL",
            Self::MySql => "MySQL / MariaDB",
            Self::Sqlite => "SQLite",
            Self::Mssql => "SQL Server (MSSQL)",
            Self::Oracle => "Oracle",
            Self::Redis => "Redis",
            Self::MongoDb => "MongoDB",
            Self::DuckDb => "DuckDB",
            Self::ClickHouse => "ClickHouse",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub enum EnvironmentTag {
    #[default]
    Dev,
    Staging,
    Prod,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub enum SslMode {
    #[default]
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub struct SslConfig {
    pub mode: SslMode,
    pub ca_cert_path: Option<String>,
    pub client_cert_path: Option<String>,
    pub client_key_path: Option<String>,
    pub accept_invalid_certs: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub enum SshAuthMethod {
    #[default]
    Password,
    PrivateKey,
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelConfig {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: SshAuthMethod,
    pub private_key_path: Option<String>,
    /// Secret stored in OS Keychain; not persisted in local SQLite DB.
    #[serde(default)]
    pub password: Option<String>,
    /// Secret stored in OS Keychain; not persisted in local SQLite DB.
    #[serde(default)]
    pub passphrase: Option<String>,
    /// Optional SSH bastion jump host (`user@host[:port]` or `~/.ssh/config` Host alias).
    #[serde(default)]
    pub proxy_jump: Option<String>,
}

impl Default for SshTunnelConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            host: String::new(),
            port: 22,
            username: String::new(),
            auth_method: SshAuthMethod::Password,
            private_key_path: None,
            password: None,
            passphrase: None,
            proxy_jump: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFolder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub folder_id: Option<String>,
    pub engine: DatabaseEngine,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    /// Populated transiently when connecting or saving; never persisted plaintext in SQLite.
    #[serde(default)]
    pub password: Option<String>,
    /// Indicates whether a password is stored in the OS Keychain / vault.
    #[serde(default)]
    pub has_password: bool,
    pub database: Option<String>,
    /// Used for SQLite / DuckDB file path (or `:memory:`).
    pub file_path: Option<String>,
    /// Optional raw connection URI override (e.g. MongoDB SRV string).
    pub connection_uri: Option<String>,
    #[serde(default)]
    pub ssl: SslConfig,
    #[serde(default)]
    pub ssh_tunnel: Option<SshTunnelConfig>,
    #[serde(default)]
    pub environment: EnvironmentTag,
    /// Optional hex color accent (e.g. `#ef4444` for Prod).
    pub color: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    /// Redis logical DB index (0..15).
    pub redis_db: Option<i64>,
    /// Oracle: `database` holds a SID instead of a service name.
    #[serde(default)]
    pub oracle_use_sid: bool,
    /// Engines with manual transaction control (Oracle): commit after every
    /// statement instead of leaving work pending until an explicit COMMIT.
    #[serde(default)]
    pub auto_commit: bool,
    /// Schemas shown in the Object Tree and offered by autocomplete. `None` (or
    /// empty): every schema.
    #[serde(default)]
    pub visible_schemas: Option<Vec<String>>,
    /// Optional TCP connect timeout in seconds (defaults to engine default, e.g. 15s).
    #[serde(default)]
    pub connect_timeout_secs: Option<u32>,
    /// Optional default query timeout in seconds (0 / None = no limit).
    #[serde(default)]
    pub query_timeout_secs: Option<u32>,
    /// Optional TCP keepalive interval in seconds.
    #[serde(default)]
    pub keepalive_secs: Option<u32>,
    /// Runtime-only original remote host preserved for TLS SNI / VerifyFull when
    /// `host` is rewritten to `127.0.0.1` by an active SSH tunnel.
    #[serde(skip)]
    pub tls_server_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl ConnectionConfig {
    /// Returns a sanitized clone with all plaintext secrets stripped for UI / disk storage.
    pub fn sanitized(&self) -> Self {
        let mut copy = self.clone();
        copy.has_password =
            copy.has_password || copy.password.as_ref().is_some_and(|p| !p.is_empty());
        copy.password = None;
        if let Some(ssh) = copy.ssh_tunnel.as_mut() {
            ssh.password = None;
            ssh.passphrase = None;
        }
        copy
    }

    pub fn effective_host(&self) -> &str {
        self.host.as_deref().unwrap_or("127.0.0.1")
    }

    /// Hostname to use for TLS SNI / certificate verification (survives SSH tunnel host rewrite).
    pub fn effective_tls_host(&self) -> &str {
        self.tls_server_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| self.effective_host())
    }

    pub fn effective_port(&self) -> u16 {
        self.port
            .or_else(|| self.engine.default_port())
            .unwrap_or(0)
    }
}

/// Result returned when testing a connection.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub success: bool,
    pub server_version: Option<String>,
    pub latency_ms: u64,
    pub message: String,
}

/// Parsed connection details from a URI string (`postgres://`, `mysql://`, etc.).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ParsedConnectionUri {
    pub engine: DatabaseEngine,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub database: Option<String>,
    pub file_path: Option<String>,
    pub ssl_mode: SslMode,
    pub redis_db: Option<i64>,
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

/// Parses standard database connection strings into structured connection fields.
pub fn parse_connection_uri(raw: &str) -> DbResult<ParsedConnectionUri> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidConfig("Connection URI is empty".into()));
    }

    // Handle sqlite:///path/to/file.db or sqlite::memory:
    if let Some(rest) = trimmed
        .strip_prefix("sqlite://")
        .or_else(|| trimmed.strip_prefix("sqlite:"))
    {
        return Ok(ParsedConnectionUri {
            engine: DatabaseEngine::Sqlite,
            host: None,
            port: None,
            username: None,
            password: None,
            database: None,
            file_path: Some(rest.to_string()),
            ssl_mode: SslMode::Disable,
            redis_db: None,
        });
    }

    if let Some(rest) = trimmed
        .strip_prefix("duckdb://")
        .or_else(|| trimmed.strip_prefix("duckdb:"))
    {
        return Ok(ParsedConnectionUri {
            engine: DatabaseEngine::DuckDb,
            host: None,
            port: None,
            username: None,
            password: None,
            database: None,
            file_path: Some(rest.to_string()),
            ssl_mode: SslMode::Disable,
            redis_db: None,
        });
    }

    let url = Url::parse(trimmed)
        .map_err(|e| DbError::InvalidConfig(format!("Invalid connection URI: {e}")))?;

    let engine = match url.scheme().to_lowercase().as_str() {
        "postgres" | "postgresql" => DatabaseEngine::Postgres,
        "mysql" | "mariadb" => DatabaseEngine::MySql,
        "mssql" | "sqlserver" => DatabaseEngine::Mssql,
        "oracle" => DatabaseEngine::Oracle,
        "redis" | "rediss" => DatabaseEngine::Redis,
        "mongodb" | "mongodb+srv" => DatabaseEngine::MongoDb,
        "clickhouse" => DatabaseEngine::ClickHouse,
        other => {
            return Err(DbError::InvalidConfig(format!(
                "Unsupported URI scheme: {other}"
            )))
        }
    };

    let host = url.host_str().map(ToString::to_string);
    let port = url.port().or_else(|| engine.default_port());
    let username = if url.username().is_empty() {
        None
    } else {
        Some(percent_decode(url.username()))
    };
    let password = url.password().map(percent_decode);
    let path_db = url.path().trim_start_matches('/');
    let database = if path_db.is_empty() {
        None
    } else {
        Some(percent_decode(path_db))
    };

    let redis_db = if engine == DatabaseEngine::Redis {
        database.as_deref().and_then(|s| s.parse::<i64>().ok())
    } else {
        None
    };

    let mut ssl_mode = if url.scheme().eq_ignore_ascii_case("rediss")
        || url.scheme().eq_ignore_ascii_case("mongodb+srv")
    {
        SslMode::Require
    } else {
        SslMode::Disable
    };

    for (k, v) in url.query_pairs() {
        if k.eq_ignore_ascii_case("sslmode") || k.eq_ignore_ascii_case("ssl-mode") {
            ssl_mode = match v.to_lowercase().as_str() {
                "prefer" => SslMode::Prefer,
                "require" | "required" => SslMode::Require,
                "verify-ca" => SslMode::VerifyCa,
                "verify-full" | "verify_identity" => SslMode::VerifyFull,
                _ => SslMode::Disable,
            };
        } else if (k.eq_ignore_ascii_case("ssl") || k.eq_ignore_ascii_case("tls"))
            && (v == "true" || v == "1")
        {
            ssl_mode = SslMode::Require;
        }
    }

    Ok(ParsedConnectionUri {
        engine,
        host,
        port,
        username,
        password,
        database,
        file_path: None,
        ssl_mode,
        redis_db,
    })
}
