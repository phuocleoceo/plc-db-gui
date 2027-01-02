use crate::{
    apply_page_structure, build_cell_inspector_payload, empty_query_result,
    fetch_page_with_row_ids, full_cell_sql, open_transaction_error, row_id_page_sql,
    take_single_cell, tls::build_rustls_config, trim_page_sentinel, CancelWatcher, StructureCache,
};
use async_trait::async_trait;
use base64::Engine as _;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures::{pin_mut, SinkExt, TryStreamExt};
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, CheckedStatement, ColumnDef,
    ColumnMeta, ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo,
    DbDriver, DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef,
    HiddenRowIdKind, IndexDef, PartitionInfo, PartitionParentInfo, PrimaryKeyDef, QueryResult,
    RoutineDef, RowBatch, RowBatcher, RowLocator, SchemaCache, SchemaInfo, SequenceDef, SslMode,
    TableCountResult, TableDataRequest, TableKind, TableRef, TableStructure, TableSummary,
    TransactionState, TriggerDef, TruncatedKind, TypeDef, UniqueConstraintDef,
};
use plc_db_sql::{
    build_count_sql, build_estimated_count_sql, build_select_page_sql_with_keyset,
    is_repeatable_read, sql_keywords, SqlDialect,
};
use postgres_types::{FromSql, Kind, ToSql, Type as PgType};
use std::collections::{BTreeMap, HashMap};
use std::error::Error as StdError;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex, MutexGuard};
use tokio_postgres::error::{ErrorPosition, SqlState};
use tokio_postgres::{CancelToken, Client, NoTls, Row, SimpleQueryMessage};
use tokio_postgres_rustls::MakeRustlsConnect;
use tokio_util::sync::CancellationToken;
use tracing::warn;
use uuid::Uuid;

pub struct PostgresDriver;

pub struct PostgresSession {
    client: Arc<Client>,
    cancel_token: CancelToken,
    /// TLS config built once at connect time and reused for cancel requests
    /// (rebuilding it reloads the OS root-cert store on every cancel).
    tls_config: Option<rustls::ClientConfig>,
    read_only: bool,
    structure_cache: StructureCache,
    /// The user opened a transaction block (`BEGIN`) and has not ended it.
    in_transaction: AtomicBool,
    /// Makes cursor names unique (see `declare_capped_cursor`).
    cursor_seq: AtomicU64,
    /// Held by whatever runs statements for the user. The client pipelines
    /// concurrent calls on one connection: without it a query could slip into the
    /// transaction of a grid save, and cancelling a statement that is still waiting
    /// would stop the one that is running.
    turn: Mutex<()>,
}

/// Transaction around a batch of changes (see [`PostgresSession::begin_scope`]).
#[derive(Clone, Copy, PartialEq, Eq)]
enum TxScope {
    /// Our own `BEGIN ... COMMIT`.
    Own,
    /// A savepoint inside the transaction the user has open, which stays theirs to
    /// commit or roll back.
    Savepoint,
}

/// What a successful or failed `sql` does to the transaction block:
/// `Some(true)` opens (or keeps) one, `Some(false)` ends it, `None` no change.
fn transaction_effect(sql: &str) -> Option<bool> {
    let words = sql_keywords(sql)?;
    let word = |i: usize| words.get(i).map(String::as_str);
    match word(0)? {
        "BEGIN" => Some(true),
        "START" if word(1) == Some("TRANSACTION") => Some(true),
        "PREPARE" if word(1) == Some("TRANSACTION") => Some(false),
        // `COMMIT PREPARED` / `ROLLBACK TO` leave the current block alone.
        "COMMIT" | "ROLLBACK" if words.iter().any(|w| w == "PREPARED" || w == "TO") => None,
        "COMMIT" | "END" | "ROLLBACK" | "ABORT" => {
            let chain = words.iter().any(|w| w == "CHAIN") && !words.iter().any(|w| w == "NO");
            Some(chain)
        }
        _ => None,
    }
}

/// Whether `sql` can be the query of a `DECLARE ... CURSOR`.
fn can_use_cursor(sql: &str) -> bool {
    is_repeatable_read(sql)
        && sql_keywords(sql).is_some_and(|words| {
            matches!(
                words.first().map(String::as_str),
                Some("SELECT" | "WITH" | "VALUES" | "TABLE")
            )
        })
}

#[async_trait]
impl DbDriver for PostgresDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Postgres
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let mut pg_cfg = tokio_postgres::Config::new();
        let host = config.effective_host().trim();
        pg_cfg.host(if host.is_empty() { "127.0.0.1" } else { host });
        pg_cfg.port(config.effective_port());
        pg_cfg.connect_timeout(Duration::from_secs(u64::from(
            config.connect_timeout_secs.unwrap_or(15).clamp(2, 120),
        )));
        pg_cfg.keepalives(true);
        pg_cfg.keepalives_idle(Duration::from_secs(u64::from(
            config.keepalive_secs.unwrap_or(30).clamp(5, 600),
        )));
        if let Some(user) = config
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            pg_cfg.user(user);
        }
        if let Some(pwd) = config.password.as_deref().filter(|s| !s.is_empty()) {
            pg_cfg.password(pwd);
        }
        if let Some(db) = config
            .database
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            pg_cfg.dbname(db);
        }

        let pg_ssl_mode = match config.ssl.mode {
            SslMode::Disable => tokio_postgres::config::SslMode::Disable,
            SslMode::Prefer => tokio_postgres::config::SslMode::Prefer,
            SslMode::Require | SslMode::VerifyCa | SslMode::VerifyFull => {
                tokio_postgres::config::SslMode::Require
            }
        };
        pg_cfg.ssl_mode(pg_ssl_mode);

        let use_tls = !matches!(config.ssl.mode, SslMode::Disable);
        let tls_config = if use_tls {
            Some(build_rustls_config(&config.ssl)?)
        } else {
            None
        };
        let client = if let Some(tls_cfg) = tls_config.clone() {
            let tls = MakeRustlsConnect::new(tls_cfg);
            let (client, connection) = pg_cfg.connect(tls).await.map_err(|e| {
                let detail = format_pg_error(&e);
                DbError::ConnectionFailed(format!("PostgreSQL TLS connect: {detail}"))
            })?;
            tokio::spawn(async move {
                if let Err(err) = connection.await {
                    warn!("PostgreSQL connection terminated: {err}");
                }
            });
            client
        } else {
            let (client, connection) = pg_cfg.connect(NoTls).await.map_err(|e| {
                let detail = format_pg_error(&e);
                DbError::ConnectionFailed(format!("PostgreSQL connect: {detail}"))
            })?;
            tokio::spawn(async move {
                if let Err(err) = connection.await {
                    warn!("PostgreSQL connection terminated: {err}");
                }
            });
            client
        };

        if config.read_only {
            // Second line of defence behind the statement check: also stops writes
            // hidden in functions. Some proxies reject it, so it is best effort.
            if let Err(err) = client
                .batch_execute("SET default_transaction_read_only = on")
                .await
            {
                warn!("Could not make the PostgreSQL session read-only: {err}");
            }
        }

        let cancel_token = client.cancel_token();
        Ok(Arc::new(PostgresSession {
            client: Arc::new(client),
            cancel_token,
            tls_config,
            read_only: config.read_only,
            structure_cache: StructureCache::default(),
            in_transaction: AtomicBool::new(false),
            cursor_seq: AtomicU64::new(0),
            turn: Mutex::new(()),
        }))
    }

    async fn test_connection(&self, config: &ConnectionConfig) -> DbResult<ConnectionTestResult> {
        let start = Instant::now();
        let session = self.connect(config).await?;
        let version = session.server_version().await?;
        Ok(ConnectionTestResult {
            success: true,
            server_version: Some(version),
            latency_ms: start.elapsed().as_millis() as u64,
            message: "Successfully connected to PostgreSQL".into(),
        })
    }
}

fn format_pg_error(err: &tokio_postgres::Error) -> String {
    if let Some(db_err) = err.as_db_error() {
        return match db_err.detail() {
            Some(detail) if !detail.is_empty() => format!("{} ({detail})", db_err.message()),
            _ => db_err.message().to_string(),
        };
    }
    let mut parts = vec![err.to_string()];
    let mut current = err.source();
    while let Some(src) = current {
        let text = src.to_string();
        if !text.is_empty() && parts.last().map(String::as_str) != Some(text.as_str()) {
            parts.push(text);
        }
        current = src.source();
    }
    parts.join(": ")
}

fn pg_error_to_db_error(err: tokio_postgres::Error) -> DbError {
    pg_error_to_db_error_with_sql(err, None)
}

fn pg_error_to_db_error_with_sql(err: tokio_postgres::Error, sql: Option<&str>) -> DbError {
    if let Some(db_err) = err.as_db_error() {
        if db_err.code().code() == "57014" {
            return DbError::Cancelled;
        }
        let (line, col) = match (db_err.position(), sql) {
            (Some(ErrorPosition::Original(pos)), Some(src)) if *pos > 0 => {
                char_pos_to_line_col(src, (*pos - 1) as usize)
            }
            _ => (None, None),
        };
        return DbError::QueryFailed {
            message: db_err.message().to_string(),
            line,
            col,
            detail: db_err.detail().map(ToString::to_string),
        };
    }
    DbError::QueryFailed {
        message: err.to_string(),
        line: None,
        col: None,
        detail: None,
    }
}

fn char_pos_to_line_col(src: &str, char_index: usize) -> (Option<u32>, Option<u32>) {
    let mut line = 1u32;
    let mut col = 1u32;
    for (idx, ch) in src.chars().enumerate() {
        if idx >= char_index {
            break;
        }
        if ch == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    (Some(line), Some(col))
}

/// Borrowed wire bytes of a column. Accepts every type, so a column the typed
/// decoders below don't know never silently turns into NULL — and text / bytea
/// / json payloads are read without an intermediate owned copy.
struct RawValue<'a>(&'a [u8]);

impl<'a> FromSql<'a> for RawValue<'a> {
    fn from_sql(_: &PgType, raw: &'a [u8]) -> Result<Self, Box<dyn StdError + Sync + Send>> {
        Ok(Self(raw))
    }

    fn accepts(_: &PgType) -> bool {
        true
    }
}

/// Decodes one column of a binary-format row. `grid` builds lightweight
/// previews for large text / json / bytea cells; `false` keeps full values
/// (cell inspector, export).
fn decode_pg_value(row: &Row, idx: usize, grid: bool) -> DbValue {
    let ty = row.columns()[idx].type_();
    match row.try_get::<_, Option<RawValue<'_>>>(idx) {
        Ok(Some(RawValue(raw))) => decode_pg_raw(ty, raw, grid),
        _ => DbValue::Null,
    }
}

fn from_sql_opt<'a, T: FromSql<'a>>(ty: &PgType, raw: &'a [u8]) -> Option<T> {
    T::from_sql(ty, raw).ok()
}

fn be_i32(raw: &[u8]) -> Option<i32> {
    Some(i32::from_be_bytes(raw.get(..4)?.try_into().ok()?))
}

fn be_i64(raw: &[u8]) -> Option<i64> {
    Some(i64::from_be_bytes(raw.get(..8)?.try_into().ok()?))
}

fn text_value(s: &str, grid: bool) -> DbValue {
    if grid {
        DbValue::text_for_grid(s)
    } else {
        DbValue::Text(s.to_owned())
    }
}

fn json_value(s: &str, grid: bool) -> DbValue {
    if !grid {
        return DbValue::Json(s.to_owned());
    }
    match DbValue::text_for_grid(s) {
        DbValue::Text(t) => DbValue::Json(t),
        DbValue::Truncated {
            preview,
            total_bytes,
            ..
        } => DbValue::Truncated {
            kind: TruncatedKind::Json,
            preview,
            total_bytes,
        },
        other => other,
    }
}

/// jsonb / jsonpath / ltree binary format: a 1-byte version (1) + text.
fn versioned_text(raw: &[u8]) -> Option<&str> {
    match raw.split_first() {
        Some((1, rest)) => std::str::from_utf8(rest).ok(),
        _ => None,
    }
}

fn decode_pg_raw(ty: &PgType, raw: &[u8], grid: bool) -> DbValue {
    let utf8 = || std::str::from_utf8(raw).ok();
    let decoded = match *ty {
        PgType::BOOL => from_sql_opt::<bool>(ty, raw).map(DbValue::Bool),
        PgType::INT2 => from_sql_opt::<i16>(ty, raw).map(|v| DbValue::int64(v.into())),
        PgType::INT4 => from_sql_opt::<i32>(ty, raw).map(|v| DbValue::int64(v.into())),
        PgType::INT8 => from_sql_opt::<i64>(ty, raw).map(DbValue::int64),
        PgType::OID
        | PgType::XID
        | PgType::CID
        | PgType::REGPROC
        | PgType::REGCLASS
        | PgType::REGTYPE
        | PgType::REGNAMESPACE
        | PgType::REGROLE => be_i32(raw).map(|v| DbValue::uint64(u64::from(v as u32))),
        PgType::FLOAT4 => from_sql_opt::<f32>(ty, raw).map(|v| DbValue::Float64(f64::from(v))),
        PgType::FLOAT8 => from_sql_opt::<f64>(ty, raw).map(DbValue::Float64),
        PgType::NUMERIC => decode_pg_numeric(raw).map(DbValue::Decimal),
        PgType::MONEY => be_i64(raw).map(|cents| DbValue::Text(format_pg_money(cents))),
        PgType::UUID => from_sql_opt::<Uuid>(ty, raw).map(|u| DbValue::Uuid(u.to_string())),
        PgType::JSON => utf8().map(|s| json_value(s, grid)),
        PgType::JSONB => versioned_text(raw).map(|s| json_value(s, grid)),
        PgType::JSONPATH => versioned_text(raw).map(|s| text_value(s, grid)),
        PgType::BYTEA => Some(if grid {
            DbValue::bytes_for_grid(raw)
        } else {
            DbValue::bytes(raw)
        }),
        PgType::DATE => match be_i32(raw) {
            Some(i32::MAX) => Some(DbValue::Date("infinity".into())),
            Some(i32::MIN) => Some(DbValue::Date("-infinity".into())),
            _ => from_sql_opt::<NaiveDate>(ty, raw).map(|d| DbValue::Date(d.to_string())),
        },
        PgType::TIME => from_sql_opt::<NaiveTime>(ty, raw).map(|t| DbValue::Time(t.to_string())),
        PgType::TIMETZ => decode_pg_timetz(raw).map(DbValue::Time),
        PgType::TIMESTAMP => match be_i64(raw) {
            Some(i64::MAX) => Some(DbValue::Timestamp("infinity".into())),
            Some(i64::MIN) => Some(DbValue::Timestamp("-infinity".into())),
            _ => from_sql_opt::<NaiveDateTime>(ty, raw)
                .map(|t| DbValue::Timestamp(t.format("%Y-%m-%d %H:%M:%S%.f").to_string())),
        },
        PgType::TIMESTAMPTZ => match be_i64(raw) {
            Some(i64::MAX) => Some(DbValue::Timestamp("infinity".into())),
            Some(i64::MIN) => Some(DbValue::Timestamp("-infinity".into())),
            _ => from_sql_opt::<DateTime<Utc>>(ty, raw).map(|t| DbValue::Timestamp(t.to_rfc3339())),
        },
        PgType::INTERVAL => decode_pg_interval(raw).map(DbValue::Text),
        PgType::INET | PgType::CIDR => decode_pg_inet(raw).map(DbValue::Text),
        PgType::MACADDR | PgType::MACADDR8 if raw.len() == 6 || raw.len() == 8 => {
            let parts: Vec<String> = raw.iter().map(|b| format!("{b:02x}")).collect();
            Some(DbValue::Text(parts.join(":")))
        }
        // "char" (single byte internal type)
        PgType::CHAR => raw
            .first()
            .map(|b| DbValue::Text(char::from(*b).to_string()))
            .or(Some(DbValue::Text(String::new()))),
        PgType::BIT | PgType::VARBIT => decode_pg_bits(raw).map(DbValue::Text),
        PgType::POINT if raw.len() == 16 => {
            let x = f64::from_be_bytes(raw[..8].try_into().unwrap_or_default());
            let y = f64::from_be_bytes(raw[8..].try_into().unwrap_or_default());
            Some(DbValue::Text(format!("({x},{y})")))
        }
        PgType::TEXT
        | PgType::VARCHAR
        | PgType::BPCHAR
        | PgType::NAME
        | PgType::XML
        | PgType::UNKNOWN => utf8().map(|s| text_value(s, grid)),
        _ => match ty.kind() {
            // Enum labels are sent as plain text in binary format too.
            Kind::Enum(_) => utf8().map(|s| text_value(s, grid)),
            Kind::Domain(base) => Some(decode_pg_raw(base, raw, grid)),
            Kind::Array(elem) => decode_pg_array(elem, raw).map(|s| text_value(&s, grid)),
            Kind::Composite(fields) => {
                decode_pg_composite(fields, raw).map(|s| text_value(&s, grid))
            }
            _ => None,
        },
    };
    decoded.unwrap_or_else(|| unknown_pg_value(ty, raw, grid))
}

/// Last resort for types without a decoder (ranges, hstore, tsvector, PostGIS,
/// …): text-like payloads (citext, ltree, most extension types) are shown as
/// text; anything binary becomes a readable placeholder instead of NULL.
fn unknown_pg_value(ty: &PgType, raw: &[u8], grid: bool) -> DbValue {
    if matches!(ty.name(), "ltree" | "lquery" | "ltxtquery") {
        if let Some(s) = versioned_text(raw) {
            return text_value(s, grid);
        }
    }
    if let Ok(s) = std::str::from_utf8(raw) {
        if !s
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
        {
            return text_value(s, grid);
        }
    }
    const SHOWN: usize = 32;
    let ellipsis = if raw.len() > SHOWN { "…" } else { "" };
    DbValue::Text(format!(
        "<{} {} bytes: 0x{}{ellipsis}>",
        ty.name(),
        raw.len(),
        hex::encode(&raw[..raw.len().min(SHOWN)])
    ))
}

/// NUMERIC binary format: ndigits, weight, sign, dscale (all 16-bit) followed
/// by `ndigits` base-10000 digits; value = Σ digit[i] · 10000^(weight − i).
fn decode_pg_numeric(raw: &[u8]) -> Option<String> {
    use std::fmt::Write as _;
    let header =
        |i: usize| -> Option<u16> { Some(u16::from_be_bytes(raw.get(i..i + 2)?.try_into().ok()?)) };
    let ndigits = usize::from(header(0)?);
    let weight = i32::from(header(2)? as i16);
    let sign = header(4)?;
    let dscale = usize::from(header(6)?);
    match sign {
        0x0000 | 0x4000 => {}
        0xC000 => return Some("NaN".into()),
        0xD000 => return Some("Infinity".into()),
        0xF000 => return Some("-Infinity".into()),
        _ => return None,
    }
    if ndigits > i16::MAX as usize || dscale > 0x3FFF {
        return None;
    }
    let body = raw.get(8..8 + ndigits * 2)?;
    let digits: Vec<u16> = body
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_be_bytes(*c))
        .collect();
    if digits.iter().any(|d| *d >= 10_000) {
        return None;
    }
    let digit_at = |i: i32| -> u16 {
        usize::try_from(i)
            .ok()
            .and_then(|i| digits.get(i).copied())
            .unwrap_or(0)
    };

    let int_groups = usize::try_from(weight + 1).unwrap_or(0);
    let mut out = String::with_capacity(int_groups * 4 + dscale + 3);
    if sign == 0x4000 {
        out.push('-');
    }
    if weight < 0 {
        out.push('0');
    } else {
        for i in 0..=weight {
            let d = digit_at(i);
            if i == 0 {
                let _ = write!(out, "{d}");
            } else {
                let _ = write!(out, "{d:04}");
            }
        }
    }
    if dscale > 0 {
        out.push('.');
        let start = out.len();
        let mut i = weight + 1;
        while out.len() - start < dscale {
            let _ = write!(out, "{:04}", digit_at(i));
            i += 1;
        }
        out.truncate(start + dscale);
    }
    Some(out)
}

/// MONEY is an int64 count of the smallest currency unit; the scale depends on
/// `lc_monetary`, which is two decimals for virtually every locale.
fn format_pg_money(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let abs = cents.unsigned_abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

/// `HH:MM:SS[.ffffff]` from a non-negative microsecond count (hours may exceed 24).
fn format_pg_clock(micros: u64) -> String {
    let secs = micros / 1_000_000;
    let frac = micros % 1_000_000;
    let mut out = format!(
        "{:02}:{:02}:{:02}",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60
    );
    if frac != 0 {
        let f = format!("{frac:06}");
        out.push('.');
        out.push_str(f.trim_end_matches('0'));
    }
    out
}

/// INTERVAL binary: i64 microseconds, i32 days, i32 months. Rendered in
/// PostgreSQL's default `postgres` IntervalStyle.
fn decode_pg_interval(raw: &[u8]) -> Option<String> {
    if raw.len() != 16 {
        return None;
    }
    let micros = be_i64(raw)?;
    let days = be_i32(&raw[8..])?;
    let months = be_i32(&raw[12..])?;
    let mut parts: Vec<String> = Vec::new();
    let mut seen_negative = false;
    for (n, unit) in [(months / 12, "year"), (months % 12, "mon"), (days, "day")] {
        if n == 0 {
            continue;
        }
        let plus = if seen_negative && n > 0 { "+" } else { "" };
        let plural = if n == 1 { "" } else { "s" };
        parts.push(format!("{plus}{n} {unit}{plural}"));
        seen_negative |= n < 0;
    }
    if micros != 0 || parts.is_empty() {
        let sign = if micros < 0 {
            "-"
        } else if seen_negative {
            "+"
        } else {
            ""
        };
        parts.push(format!("{sign}{}", format_pg_clock(micros.unsigned_abs())));
    }
    Some(parts.join(" "))
}

/// TIMETZ binary: i64 microseconds since midnight + i32 zone offset in seconds
/// *west* of UTC.
fn decode_pg_timetz(raw: &[u8]) -> Option<String> {
    if raw.len() != 12 {
        return None;
    }
    let micros = u64::try_from(be_i64(raw)?).ok()?;
    let east = -i64::from(be_i32(&raw[8..])?);
    let sign = if east < 0 { '-' } else { '+' };
    let abs = east.unsigned_abs();
    let mut zone = format!("{sign}{:02}", abs / 3600);
    if abs % 3600 != 0 {
        zone.push_str(&format!(":{:02}", (abs / 60) % 60));
        if abs % 60 != 0 {
            zone.push_str(&format!(":{:02}", abs % 60));
        }
    }
    Some(format!("{}{zone}", format_pg_clock(micros)))
}

/// INET / CIDR binary: family (2 = v4, 3 = v6), bits, is_cidr, nbytes, address.
fn decode_pg_inet(raw: &[u8]) -> Option<String> {
    let (&[family, bits, is_cidr, nb], addr) = raw.split_first_chunk::<4>()?;
    if addr.len() != usize::from(nb) {
        return None;
    }
    let (ip, max_bits): (std::net::IpAddr, u8) = match family {
        2 => (<[u8; 4]>::try_from(addr).ok()?.into(), 32),
        3 => (<[u8; 16]>::try_from(addr).ok()?.into(), 128),
        _ => return None,
    };
    Some(if is_cidr != 0 || bits != max_bits {
        format!("{ip}/{bits}")
    } else {
        ip.to_string()
    })
}

/// BIT / VARBIT binary: i32 bit length + packed bits (MSB first).
fn decode_pg_bits(raw: &[u8]) -> Option<String> {
    let len = usize::try_from(be_i32(raw)?).ok()?;
    let bytes = &raw[4..];
    if bytes.len() < len.div_ceil(8) {
        return None;
    }
    Some(
        (0..len)
            .map(|i| {
                if bytes[i / 8] & (0x80 >> (i % 8)) != 0 {
                    '1'
                } else {
                    '0'
                }
            })
            .collect(),
    )
}

/// Cursor over the length-prefixed binary layouts of arrays and records.
struct PgWire<'a>(&'a [u8]);

impl<'a> PgWire<'a> {
    fn i32(&mut self) -> Option<i32> {
        let v = be_i32(self.0)?;
        self.0 = &self.0[4..];
        Some(v)
    }

    /// `Some(None)` = SQL NULL element.
    fn field(&mut self) -> Option<Option<&'a [u8]>> {
        let len = self.i32()?;
        if len < 0 {
            return Some(None);
        }
        let len = len as usize;
        let data = self.0.get(..len)?;
        self.0 = &self.0[len..];
        Some(Some(data))
    }
}

/// Text form of a nested element, as PostgreSQL would print it inside an
/// array / record literal (bytea uses the `\x` hex form).
fn pg_element_text(ty: &PgType, raw: &[u8]) -> String {
    let base = match ty.kind() {
        Kind::Domain(base) => base,
        _ => ty,
    };
    if *base == PgType::BYTEA {
        return format!("\\x{}", hex::encode(raw));
    }
    match decode_pg_raw(ty, raw, false) {
        DbValue::Bool(b) => if b { "t" } else { "f" }.to_string(),
        other => other.to_display_string(),
    }
}

fn push_quoted(out: &mut String, s: &str, specials: &[char], double_escape: bool) {
    let needs_quotes = s.is_empty()
        || s.chars()
            .any(|c| c.is_ascii_whitespace() || c == '"' || c == '\\' || specials.contains(&c));
    if !needs_quotes {
        out.push_str(s);
        return;
    }
    out.push('"');
    for c in s.chars() {
        if c == '"' || c == '\\' {
            out.push(if double_escape { c } else { '\\' });
        }
        out.push(c);
    }
    out.push('"');
}

/// Array binary: ndim, has_null flag, element oid, (len, lower bound) per
/// dimension, then length-prefixed elements. Rendered as a PostgreSQL array
/// literal (`{1,2,NULL}`) so the cell can be edited and written back as text.
fn decode_pg_array(elem: &PgType, raw: &[u8]) -> Option<String> {
    let mut wire = PgWire(raw);
    let ndim = usize::try_from(wire.i32()?).ok()?;
    let _has_nulls = wire.i32()?;
    let _elem_oid = wire.i32()?;
    if ndim == 0 {
        return Some("{}".into());
    }
    if ndim > 6 {
        return None;
    }
    let mut dims = Vec::with_capacity(ndim);
    for _ in 0..ndim {
        let len = usize::try_from(wire.i32()?).ok()?;
        let lower = wire.i32()?;
        dims.push((len, lower));
    }
    let mut out = String::new();
    if dims.iter().any(|&(_, lower)| lower != 1) {
        for &(len, lower) in &dims {
            out.push_str(&format!("[{lower}:{}]", i64::from(lower) + len as i64 - 1));
        }
        out.push('=');
    }
    write_pg_array_level(&mut wire, elem, &dims, &mut out)?;
    Some(out)
}

fn write_pg_array_level(
    wire: &mut PgWire<'_>,
    elem: &PgType,
    dims: &[(usize, i32)],
    out: &mut String,
) -> Option<()> {
    let (&(len, _), inner) = dims.split_first()?;
    out.push('{');
    for i in 0..len {
        if i > 0 {
            out.push(',');
        }
        if inner.is_empty() {
            match wire.field()? {
                None => out.push_str("NULL"),
                Some(bytes) => {
                    let text = pg_element_text(elem, bytes);
                    if text.eq_ignore_ascii_case("NULL") {
                        out.push('"');
                        out.push_str(&text);
                        out.push('"');
                    } else {
                        push_quoted(out, &text, &['{', '}', ','], false);
                    }
                }
            }
        } else {
            write_pg_array_level(wire, elem, inner, out)?;
        }
    }
    out.push('}');
    Some(())
}

/// Composite (row type) binary: field count, then (oid, length, bytes) per
/// field. Rendered as a record literal: `(1,"a b",)`.
fn decode_pg_composite(fields: &[postgres_types::Field], raw: &[u8]) -> Option<String> {
    let mut wire = PgWire(raw);
    let count = usize::try_from(wire.i32()?).ok()?;
    let mut out = String::from("(");
    for i in 0..count {
        if i > 0 {
            out.push(',');
        }
        let _oid = wire.i32()?;
        if let Some(bytes) = wire.field()? {
            let text = match fields.get(i) {
                Some(field) => pg_element_text(field.type_(), bytes),
                None => String::from_utf8_lossy(bytes).into_owned(),
            };
            push_quoted(&mut out, &text, &['(', ')', ','], true);
        }
    }
    out.push(')');
    Some(out)
}

/// Catalog query text constants (bound with `$1` = schema, `$2` = table as `name`).
const PG_PK_SQL: &str = "SELECT a.attname, ic.relname \
     FROM pg_catalog.pg_index i \
     JOIN pg_catalog.pg_class c ON c.oid = i.indrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid \
     CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum \
     WHERE i.indisprimary AND n.nspname = $1 AND c.relname = $2 \
     ORDER BY k.ord";

const PG_COLUMNS_SQL: &str = "SELECT a.attname::text, \
            pg_catalog.format_type(a.atttypid, a.atttypmod), \
            CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END, \
            pg_catalog.pg_get_expr(ad.adbin, ad.adrelid), \
            a.attnum::int4, \
            pg_catalog.col_description(c.oid, a.attnum), \
            a.attidentity::text \
     FROM pg_catalog.pg_attribute a \
     JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
     ORDER BY a.attnum";

const PG_UNIQUE_SQL: &str = "SELECT con.conname::text, \
            ARRAY(SELECT a.attname::text \
                  FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) \
                  JOIN pg_catalog.pg_attribute a \
                    ON a.attrelid = con.conrelid AND a.attnum = k.attnum \
                  ORDER BY k.ord) AS cols \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE con.contype = 'u' AND n.nspname = $1 AND c.relname = $2 \
     ORDER BY con.conname";

const PG_TABLE_TRIGGERS_SQL: &str = "SELECT t.tgname::text, \
            pg_catalog.pg_get_triggerdef(t.oid, true) \
     FROM pg_catalog.pg_trigger t \
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE NOT t.tgisinternal AND n.nspname = $1 AND c.relname = $2 \
     ORDER BY t.tgname";

const PG_PARTITIONS_SQL: &str = "SELECT cn.nspname::text, child.relname::text, \
            pg_catalog.pg_get_expr(child.relpartbound, child.oid), \
            CASE WHEN child.reltuples >= 0 THEN child.reltuples::bigint END \
     FROM pg_catalog.pg_inherits i \
     JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
     JOIN pg_catalog.pg_namespace pn ON pn.oid = parent.relnamespace \
     JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid \
     JOIN pg_catalog.pg_namespace cn ON cn.oid = child.relnamespace \
     WHERE pn.nspname = $1 AND parent.relname = $2 AND child.relispartition \
     ORDER BY child.relname";

const PG_PARTITION_PARENT_SQL: &str = "SELECT pn.nspname::text, parent.relname::text, \
            pg_catalog.pg_get_partkeydef(parent.oid), \
            pg_catalog.pg_get_expr(child.relpartbound, child.oid) \
     FROM pg_catalog.pg_inherits i \
     JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid \
     JOIN pg_catalog.pg_namespace cn ON cn.oid = child.relnamespace \
     JOIN pg_catalog.pg_class parent ON parent.oid = i.inhparent \
     JOIN pg_catalog.pg_namespace pn ON pn.oid = parent.relnamespace \
     WHERE cn.nspname = $1 AND child.relname = $2 AND child.relispartition \
     LIMIT 1";

/// One row per FK column pair, straight from `pg_constraint` (the
/// information_schema version joins `constraint_column_usage`, which is slow on
/// big catalogs and yields n² rows for composite keys).
const PG_FK_SQL: &str = "SELECT con.conname, a.attname, rn.nspname, rc.relname, ra.attname, \
            con.confupdtype::text, con.confdeltype::text \
     FROM pg_catalog.pg_constraint con \
     CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, refnum, ord) \
     JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum \
     JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid \
     JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace \
     JOIN pg_catalog.pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.refnum \
     WHERE con.contype = 'f' \
       AND con.conrelid = (SELECT c.oid FROM pg_catalog.pg_class c \
                           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                           WHERE n.nspname = $1 AND c.relname = $2) \
     ORDER BY con.conname, k.ord";

/// Indexes with their key columns in `indkey` order (U2-05). `restricted` marks
/// indexes that cannot serve as a row identity: partial (`indpred`), expression
/// key parts (`indkey` 0), invalid, or deferrable (`NOT indimmediate`).
const PG_INDEXES_SQL: &str = "SELECT ic.relname, i.indisunique, i.indisprimary, \
            (i.indpred IS NOT NULL OR NOT i.indisvalid OR NOT i.indimmediate \
             OR 0 = ANY (i.indkey::int2[])) AS restricted, \
            ARRAY(SELECT a.attname::text \
                  FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) \
                  JOIN pg_catalog.pg_attribute a \
                    ON a.attrelid = i.indrelid AND a.attnum = k.attnum \
                  ORDER BY k.ord) AS cols, \
            am.amname::text \
     FROM pg_catalog.pg_index i \
     JOIN pg_catalog.pg_class c ON c.oid = i.indrelid \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid \
     JOIN pg_catalog.pg_am am ON am.oid = ic.relam \
     WHERE n.nspname = $1 AND c.relname = $2 \
     ORDER BY ic.relname";

/// Relation kind (`r`, `p`, `v`, `m`, `f`, …), table comment, and partition key def (if partitioned).
const PG_RELKIND_SQL: &str =
    "SELECT c.relkind::text, pg_catalog.obj_description(c.oid, 'pg_class'), \
            CASE WHEN c.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) END \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2";

/// Distinct tables declaring a foreign key referencing `(schema, table)`.
const PG_REFERENCING_SQL: &str = "SELECT DISTINCT fn.nspname::text, fc.relname::text \
     FROM pg_catalog.pg_constraint con \
     JOIN pg_catalog.pg_class fc ON fc.oid = con.conrelid \
     JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace \
     WHERE con.contype = 'f' \
       AND con.confrelid = (SELECT c.oid FROM pg_catalog.pg_class c \
                            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                            WHERE n.nspname = $1 AND c.relname = $2) \
     ORDER BY 1, 2";

fn pg_fk_action(code: &str) -> Option<String> {
    match code {
        "r" => Some("RESTRICT".into()),
        "c" => Some("CASCADE".into()),
        "n" => Some("SET NULL".into()),
        "d" => Some("SET DEFAULT".into()),
        // 'a' = NO ACTION (the default) — omitted to keep generated DDL clean.
        _ => None,
    }
}

fn pg_relkind_to_table_kind(relkind: &str) -> TableKind {
    match relkind {
        "v" => TableKind::View,
        "m" => TableKind::MaterializedView,
        _ => TableKind::Table,
    }
}

/// `AND` condition limiting a catalog query to the visible schemas (`$1`); empty
/// when every schema is wanted. Goes with [`schema_params`].
fn schema_filter(visible: &[String]) -> &'static str {
    if visible.is_empty() {
        ""
    } else {
        "AND n.nspname = ANY($1)"
    }
}

/// `params` when [`schema_filter`] refers to them (an unused one is an error).
fn schema_params<'a, T>(visible: &[String], params: &'a [T]) -> &'a [T] {
    if visible.is_empty() {
        &[]
    } else {
        params
    }
}

impl PostgresSession {
    /// Catalog query in ONE round trip: `query_typed` sends Parse/Bind/Execute
    /// in a single batch, whereas `query(&str, …)` prepares first (2 RTT).
    /// Concurrent calls are pipelined over the shared connection.
    async fn catalog(
        &self,
        sql: &str,
        params: &[(&(dyn ToSql + Sync), PgType)],
    ) -> DbResult<Vec<Row>> {
        self.client
            .query_typed(sql, params)
            .await
            .map_err(pg_error_to_db_error)
    }

    /// Opens a cursor over `sql` in the user's transaction and returns its name
    /// with a statement fetching `rows` rows.
    ///
    /// Inside a transaction block a SELECT must not be cancelled at the row limit:
    /// the cancel is an error, and any error dooms the transaction, so the user's
    /// earlier changes would be rolled back by their COMMIT. A cursor reads only
    /// the rows needed. `Ok(None)`: the server says there is no transaction block.
    async fn declare_capped_cursor(
        &self,
        sql: &str,
        rows: usize,
    ) -> Result<Option<(String, tokio_postgres::Statement)>, tokio_postgres::Error> {
        let seq = self.cursor_seq.fetch_add(1, Ordering::Relaxed);
        let name = format!("plc_db_cap_{seq}");
        let query = sql.trim().trim_end_matches(';');
        let declare = format!("DECLARE {name} NO SCROLL CURSOR FOR {query}");
        if let Err(err) = self.client.batch_execute(&declare).await {
            if err.code() == Some(&SqlState::NO_ACTIVE_SQL_TRANSACTION) {
                self.in_transaction.store(false, Ordering::Relaxed);
                return Ok(None);
            }
            return Err(err);
        }
        let fetch = format!("FETCH FORWARD {rows} FROM {name}");
        let stmt = self.client.prepare(&fetch).await?;
        Ok(Some((name, stmt)))
    }

    async fn send_cancel(&self) {
        cancel_with(&self.cancel_token, self.tls_config.clone()).await;
    }

    /// Waits until no other user statement is running, or `cancel` fires.
    async fn take_turn(&self, cancel: &CancellationToken) -> DbResult<MutexGuard<'_, ()>> {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(DbError::Cancelled),
            turn = self.turn.lock() => Ok(turn),
        }
    }

    fn watch_cancel(&self, cancel: &CancellationToken) -> CancelWatcher {
        let token = self.cancel_token.clone();
        let tls = self.tls_config.clone();
        CancelWatcher::spawn(cancel, async move { cancel_with(&token, tls).await })
    }

    /// Starts a unit of work that can be undone as a whole. Inside a transaction
    /// the user opened this is a savepoint: `BEGIN` would only raise a warning
    /// there, and our `COMMIT` / `ROLLBACK` would end *their* transaction.
    async fn begin_scope(&self) -> DbResult<TxScope> {
        if self.in_transaction.load(Ordering::Relaxed) {
            match self.client.batch_execute("SAVEPOINT plc_batch").await {
                Ok(()) => return Ok(TxScope::Savepoint),
                Err(err) if err.code() == Some(&SqlState::NO_ACTIVE_SQL_TRANSACTION) => {
                    self.in_transaction.store(false, Ordering::Relaxed);
                }
                Err(err) => return Err(pg_error_to_db_error(err)),
            }
        }
        self.client
            .batch_execute("BEGIN")
            .await
            .map_err(pg_error_to_db_error)?;
        Ok(TxScope::Own)
    }

    async fn commit_scope(&self, scope: TxScope) -> DbResult<()> {
        let sql = match scope {
            TxScope::Own => "COMMIT",
            TxScope::Savepoint => "RELEASE SAVEPOINT plc_batch",
        };
        self.client
            .batch_execute(sql)
            .await
            .map_err(pg_error_to_db_error)
    }

    async fn rollback_scope(&self, scope: TxScope) {
        let sql = match scope {
            TxScope::Own => "ROLLBACK",
            TxScope::Savepoint => "ROLLBACK TO SAVEPOINT plc_batch; RELEASE SAVEPOINT plc_batch",
        };
        let _ = self.client.batch_execute(sql).await;
    }

    /// Ends `scope` according to the outcome of the work done in it.
    async fn end_scope<T>(&self, scope: TxScope, outcome: DbResult<T>) -> DbResult<T> {
        match outcome {
            Ok(value) => self.commit_scope(scope).await.map(|()| value),
            Err(err) => {
                self.rollback_scope(scope).await;
                Err(err)
            }
        }
    }

    /// Table structure for grid annotations, served from a short TTL cache.
    async fn cached_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let schema_key = schema.unwrap_or("public");
        if let Some(hit) = self.structure_cache.get(schema_key, table) {
            return Ok(hit);
        }
        let structure = self.get_table_structure(schema, table).await?;
        self.structure_cache.put(schema_key, table, &structure);
        Ok(structure)
    }

    fn invalidate_structure_cache(&self) {
        self.structure_cache.clear();
    }

    /// Runs one statement for [`DbSession::execute_statement`], which holds the turn
    /// and watches for cancellation.
    async fn run_statement(&self, sql: &str, limits: FetchLimits) -> DbResult<QueryResult> {
        let start = Instant::now();
        let stmt = self
            .client
            .prepare(sql)
            .await
            .map_err(|e| pg_error_to_db_error_with_sql(e, Some(sql)))?;
        if stmt.columns().is_empty() {
            // DDL (ALTER / DROP / CREATE ...) may change table structure.
            self.invalidate_structure_cache();
            let affected = self
                .client
                .execute(&stmt, &[])
                .await
                .map_err(|e| pg_error_to_db_error_with_sql(e, Some(sql)))?;
            Ok(QueryResult {
                columns: vec![],
                rows: vec![],
                rows_affected: Some(affected),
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
            })
        } else {
            let columns = pg_column_metas(&stmt);

            // U-01: Stream rows via `query_raw` and stop immediately at `max_rows + 1`
            let max_rows = limits.max_rows.map(|m| m as usize);
            // Export paths ask for complete values; the grid gets previews.
            let grid = !limits.full_values;
            let mut rows: Vec<Vec<DbValue>> =
                Vec::with_capacity(max_rows.unwrap_or(256).min(10_000));
            let mut has_more = false;
            // Interrupting at the limit is an error to the server: it would
            // undo a write, or doom the user's open transaction.
            let in_transaction = self.in_transaction.load(Ordering::Relaxed);
            let cursor = match max_rows {
                Some(limit) if in_transaction && can_use_cursor(sql) => self
                    .declare_capped_cursor(sql, limit + 1)
                    .await
                    .map_err(|e| pg_error_to_db_error_with_sql(e, Some(sql)))?,
                _ => None,
            };
            let run_stmt = cursor.as_ref().map_or(&stmt, |(_, fetch)| fetch);
            let may_cancel =
                !self.in_transaction.load(Ordering::Relaxed) && is_repeatable_read(sql);

            {
                let empty_params: [&(dyn tokio_postgres::types::ToSql + Sync); 0] = [];
                let stream = self
                    .client
                    .query_raw(run_stmt, empty_params)
                    .await
                    .map_err(|e| pg_error_to_db_error_with_sql(e, Some(sql)))?;
                pin_mut!(stream);

                while let Some(pg_row) = stream
                    .try_next()
                    .await
                    .map_err(|e| pg_error_to_db_error_with_sql(e, Some(sql)))?
                {
                    if let Some(limit) = max_rows {
                        if rows.len() >= limit {
                            has_more = true;
                            if may_cancel {
                                break;
                            }
                            // Let the statement finish; drop its rows.
                            continue;
                        }
                    }
                    let decoded: Vec<DbValue> = (0..columns.len())
                        .map(|idx| decode_pg_value(&pg_row, idx, grid))
                        .collect();
                    rows.push(decoded);
                }
            }

            // Stream is dropped above before potentially cancelling remaining server output
            if let Some((name, _)) = &cursor {
                self.client
                    .batch_execute(&format!("CLOSE {name}"))
                    .await
                    .map_err(|e| pg_error_to_db_error_with_sql(e, Some(sql)))?;
            } else if has_more && may_cancel {
                // Signal server to stop producing unread tuples so connection drains fast
                self.send_cancel().await;
            }

            Ok(QueryResult {
                columns,
                rows,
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
    }

    /// Sends the rows of a query to `out` as the server produces them.
    async fn stream_rows(
        &self,
        sql: &str,
        batch_rows: usize,
        out: &mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let fail = |e| pg_error_to_db_error_with_sql(e, Some(sql));
        let stmt = self.client.prepare(sql).await.map_err(fail)?;
        if stmt.columns().is_empty() {
            return Ok(());
        }
        let columns = pg_column_metas(&stmt);
        let width = columns.len();
        let mut batcher = RowBatcher::new(columns, batch_rows);
        // See `run_statement`: only a plain read outside a transaction may be cut short.
        let may_cancel = !self.in_transaction.load(Ordering::Relaxed) && is_repeatable_read(sql);
        let mut receiver_gone = false;
        {
            let no_params: [&(dyn ToSql + Sync); 0] = [];
            let stream = self
                .client
                .query_raw(&stmt, no_params)
                .await
                .map_err(fail)?;
            pin_mut!(stream);
            while let Some(row) = stream.try_next().await.map_err(fail)? {
                if receiver_gone {
                    continue;
                }
                let decoded = (0..width)
                    .map(|idx| decode_pg_value(&row, idx, false))
                    .collect();
                if let Some(batch) = batcher.push(decoded) {
                    receiver_gone = out.send(batch).await.is_err();
                    if receiver_gone && may_cancel {
                        break;
                    }
                }
            }
        }
        if receiver_gone {
            if may_cancel {
                self.send_cancel().await;
            }
        } else if let Some(batch) = batcher.finish() {
            let _ = out.send(batch).await;
        }
        Ok(())
    }
}

fn pg_column_metas(stmt: &tokio_postgres::Statement) -> Vec<ColumnMeta> {
    stmt.columns()
        .iter()
        .map(|c| ColumnMeta {
            name: c.name().to_string(),
            data_type: c.type_().name().to_string(),
            nullable: true,
            is_primary_key: false,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        })
        .collect()
}

async fn cancel_with(token: &CancelToken, tls: Option<rustls::ClientConfig>) {
    let _ = match tls {
        Some(cfg) => token.cancel_query(MakeRustlsConnect::new(cfg)).await,
        None => token.cancel_query(NoTls).await,
    };
}

#[async_trait]
impl DbSession for PostgresSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Postgres
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        self.client
            .simple_query("SELECT 1")
            .await
            .map(|_| ())
            .map_err(pg_error_to_db_error)
    }

    async fn server_version(&self) -> DbResult<String> {
        let row = self
            .client
            .query_typed_one("SELECT version()", &[])
            .await
            .map_err(pg_error_to_db_error)?;
        Ok(row.get(0))
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        // No pg_database_size(): it walks every database directory on disk, which
        // takes seconds on big servers, and nothing shows the size.
        let rows = self
            .catalog(
                "SELECT datname, datname = current_database() \
                 FROM pg_catalog.pg_database WHERE NOT datistemplate ORDER BY datname",
                &[],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| DatabaseInfo {
                name: r.get(0),
                size_bytes: None,
                is_default: r.get(1),
            })
            .collect())
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        let rows = self
            .catalog(
                "SELECT schema_name::text FROM information_schema.schemata \
                 WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' \
                 ORDER BY schema_name",
                &[],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| SchemaInfo {
                name: r.get(0),
                database: None,
            })
            .collect())
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let target_schema = schema.unwrap_or("public");
        // pg_class instead of information_schema.tables: no per-row privilege
        // checks, includes materialized views, and gives a free row estimate.
        let rows = self
            .catalog(
                "SELECT n.nspname, c.relname, c.relkind::text, \
                        CASE WHEN c.relkind IN ('r', 'p', 'm') AND c.reltuples >= 0 \
                             THEN c.reltuples::bigint END, \
                        obj_description(c.oid, 'pg_class'), \
                        (SELECT CASE WHEN pn.nspname = n.nspname THEN p.relname \
                                     ELSE pn.nspname || '.' || p.relname END \
                         FROM pg_catalog.pg_inherits i \
                         JOIN pg_catalog.pg_class p ON p.oid = i.inhparent \
                         JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace \
                         WHERE i.inhrelid = c.oid AND c.relispartition LIMIT 1) \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'f', 'v', 'm') \
                 ORDER BY CASE c.relkind WHEN 'f' THEN 1 WHEN 'v' THEN 2 WHEN 'm' THEN 3 ELSE 0 END, \
                          c.relname",
                &[(&target_schema, PgType::NAME)],
            )
            .await?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let relkind: String = r.get(2);
                let partition_parent: Option<String> = r.get(5);
                TableSummary {
                    schema: Some(r.get(0)),
                    name: r.get(1),
                    kind: pg_relkind_to_table_kind(&relkind),
                    row_count_estimate: r.get::<_, Option<i64>>(3).map(|v| v.max(0) as u64),
                    comment: r.get::<_, Option<String>>(4).filter(|c| !c.is_empty()),
                    is_partitioned: relkind == "p",
                    partition_parent,
                }
            })
            .collect())
    }

    async fn list_triggers(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TriggerDef>> {
        let target_schema = schema.unwrap_or("public");
        let rows = self
            .catalog(
                "SELECT trigger_name::text, event_object_table::text, action_timing::text, \
                        event_manipulation::text, action_statement::text \
                 FROM information_schema.triggers WHERE trigger_schema = $1 ORDER BY trigger_name",
                &[(&target_schema, PgType::TEXT)],
            )
            .await?;

        Ok(rows
            .into_iter()
            .map(|r| TriggerDef {
                name: r.get(0),
                table_name: r.get(1),
                timing: r.get(2),
                event: r.get(3),
                definition: r.get(4),
            })
            .collect())
    }

    async fn list_routines(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<RoutineDef>> {
        let target_schema = schema.unwrap_or("public");
        let rows = self
            .catalog(
                "SELECT routine_schema::text, routine_name::text, routine_type::text, data_type::text \
                 FROM information_schema.routines WHERE routine_schema = $1 ORDER BY routine_name",
                &[(&target_schema, PgType::TEXT)],
            )
            .await?;

        Ok(rows
            .into_iter()
            .map(|r| RoutineDef {
                schema: Some(r.get(0)),
                name: r.get(1),
                kind: r.get(2),
                return_type: r.get(3),
            })
            .collect())
    }

    async fn list_sequences(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<SequenceDef>> {
        let target_schema = schema.unwrap_or("public");
        let pg_seq_rows = self
            .catalog(
                "SELECT schemaname::text, sequencename::text, data_type::text, \
                        start_value::text, increment_by::text, last_value::text, cycle \
                 FROM pg_catalog.pg_sequences \
                 WHERE schemaname = $1 \
                 ORDER BY sequencename",
                &[(&target_schema, PgType::TEXT)],
            )
            .await;
        if let Ok(rows) = pg_seq_rows {
            return Ok(rows
                .into_iter()
                .map(|r| SequenceDef {
                    schema: Some(r.get(0)),
                    name: r.get(1),
                    data_type: r.get(2),
                    start_value: r.get(3),
                    increment_by: r.get(4),
                    last_value: r.get(5),
                    is_cycle: r.get(6),
                })
                .collect());
        }
        let rows = self
            .catalog(
                "SELECT sequence_schema::text, sequence_name::text, data_type::text, \
                        start_value::text, increment::text, cycle_option::text \
                 FROM information_schema.sequences \
                 WHERE sequence_schema = $1 \
                 ORDER BY sequence_name",
                &[(&target_schema, PgType::TEXT)],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| {
                let cycle_str: Option<String> = r.get(5);
                SequenceDef {
                    schema: Some(r.get(0)),
                    name: r.get(1),
                    data_type: r.get(2),
                    start_value: r.get(3),
                    increment_by: r.get(4),
                    last_value: None,
                    is_cycle: cycle_str.map(|s| s.eq_ignore_ascii_case("YES")),
                }
            })
            .collect())
    }

    async fn list_types(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TypeDef>> {
        let target_schema = schema.unwrap_or("public");
        let rows = self
            .catalog(
                "SELECT n.nspname::text, t.typname::text, \
                        CASE t.typtype \
                            WHEN 'e' THEN 'ENUM' \
                            WHEN 'd' THEN 'DOMAIN' \
                            WHEN 'c' THEN 'COMPOSITE' \
                            WHEN 'r' THEN 'RANGE' \
                            ELSE 'TYPE' \
                        END, \
                        CASE t.typtype \
                            WHEN 'e' THEN ( \
                                SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) \
                                FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid \
                            ) \
                            WHEN 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) \
                            ELSE NULL \
                        END \
                 FROM pg_catalog.pg_type t \
                 JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
                 LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid \
                 WHERE n.nspname = $1 \
                   AND t.typtype IN ('e', 'd', 'c', 'r') \
                   AND (t.typtype <> 'c' OR c.relkind = 'c') \
                 ORDER BY t.typname",
                &[(&target_schema, PgType::TEXT)],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| TypeDef {
                schema: Some(r.get(0)),
                name: r.get(1),
                kind: r.get(2),
                definition: r.get(3),
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let target_schema = schema.unwrap_or("public");
        let name_params: [(&(dyn ToSql + Sync), PgType); 2] =
            [(&target_schema, PgType::NAME), (&table, PgType::NAME)];

        // Pipeline independent catalog lookups on the connection.
        let (
            pk_rows,
            col_rows,
            fk_rows,
            idx_rows,
            kind_rows,
            uq_rows,
            trig_rows,
            part_rows,
            parent_rows,
        ) = tokio::try_join!(
            self.catalog(PG_PK_SQL, &name_params),
            self.catalog(PG_COLUMNS_SQL, &name_params),
            self.catalog(PG_FK_SQL, &name_params),
            self.catalog(PG_INDEXES_SQL, &name_params),
            self.catalog(PG_RELKIND_SQL, &name_params),
            self.catalog(PG_UNIQUE_SQL, &name_params),
            self.catalog(PG_TABLE_TRIGGERS_SQL, &name_params),
            self.catalog(PG_PARTITIONS_SQL, &name_params),
            self.catalog(PG_PARTITION_PARENT_SQL, &name_params),
        )?;
        // Not found (e.g. a view outside `public` opened without a schema):
        // treated as a view, i.e. read-only, never as an editable table.
        let relkind: String = kind_rows
            .first()
            .map(|r| r.get(0))
            .unwrap_or_else(|| "v".into());
        let table_comment: Option<String> = kind_rows
            .first()
            .and_then(|r| r.get::<_, Option<String>>(1))
            .filter(|c| !c.is_empty());
        let partition_strategy: Option<String> = kind_rows
            .first()
            .and_then(|r| r.get::<_, Option<String>>(2))
            .filter(|s| !s.is_empty());

        let mut pk_name: Option<String> = None;
        let pk_cols: Vec<String> = pk_rows
            .into_iter()
            .map(|r| {
                if pk_name.is_none() {
                    pk_name = r.get(1);
                }
                r.get(0)
            })
            .collect();

        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(|r| {
                let name: String = r.get(0);
                let data_type: String = r.get(1);
                let is_nullable: String = r.get(2);
                let default_value: Option<String> = r.get(3);
                let ord: i32 = r.get(4);
                let comment: Option<String> =
                    r.get::<_, Option<String>>(5).filter(|c| !c.is_empty());
                let identity: String = r.get::<_, Option<String>>(6).unwrap_or_default();
                let is_auto = matches!(identity.as_str(), "a" | "d")
                    || default_value
                        .as_deref()
                        .is_some_and(|d| d.starts_with("nextval("));
                ColumnDef {
                    is_primary_key: pk_cols.contains(&name),
                    name,
                    data_type,
                    nullable: is_nullable == "YES",
                    default_value,
                    is_auto_increment: is_auto,
                    comment,
                    ordinal_position: ord as u32,
                }
            })
            .collect();

        // Rows arrive ordered by constraint name then key position: fold the
        // column pairs of each constraint into one definition.
        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        for r in fk_rows {
            let name: String = r.get(0);
            let column: String = r.get(1);
            let ref_column: String = r.get(4);
            match foreign_keys.last_mut() {
                Some(fk) if fk.name == name => {
                    fk.columns.push(column);
                    fk.ref_columns.push(ref_column);
                }
                _ => {
                    let on_update: String = r.get(5);
                    let on_delete: String = r.get(6);
                    foreign_keys.push(ForeignKeyDef {
                        name,
                        columns: vec![column],
                        ref_schema: Some(r.get(2)),
                        ref_table: r.get(3),
                        ref_columns: vec![ref_column],
                        on_update: pg_fk_action(&on_update),
                        on_delete: pg_fk_action(&on_delete),
                    });
                }
            }
        }

        let indexes: Vec<IndexDef> = idx_rows
            .into_iter()
            .map(|r| {
                let am: String = r.get(5);
                IndexDef {
                    name: r.get(0),
                    is_unique: r.get(1),
                    is_primary: r.get(2),
                    is_partial: r.get(3),
                    columns: r.get(4),
                    index_type: Some(am.to_ascii_uppercase()),
                }
            })
            .collect();

        let primary_key = if pk_cols.is_empty() {
            None
        } else {
            Some(PrimaryKeyDef {
                name: Some(pk_name.unwrap_or_else(|| format!("{table}_pkey"))),
                columns: pk_cols,
            })
        };

        // `ctid` is only unique within one heap: `tableoid` disambiguates
        // partitions / inheritance children. Foreign tables have no usable ctid.
        let hidden_row_id =
            matches!(relkind.as_str(), "r" | "p").then_some(HiddenRowIdKind::PgCtid);

        let unique_constraints: Vec<UniqueConstraintDef> = uq_rows
            .into_iter()
            .map(|r| UniqueConstraintDef {
                name: r.get(0),
                columns: r.get(1),
            })
            .collect();

        let triggers: Vec<TriggerDef> = trig_rows
            .into_iter()
            .map(|r| TriggerDef {
                name: r.get(0),
                table_name: table.to_string(),
                timing: "TRIGGER".into(),
                event: String::new(),
                definition: r.get(1),
            })
            .collect();

        let partitions: Vec<PartitionInfo> = part_rows
            .into_iter()
            .map(|r| PartitionInfo {
                schema: Some(r.get(0)),
                name: r.get(1),
                strategy: partition_strategy.clone(),
                expression: r.get(2),
                row_count_estimate: r.get::<_, Option<i64>>(3).map(|v| v.max(0) as u64),
                is_table: true,
            })
            .collect();

        let partition_parent = parent_rows.into_iter().next().map(|r| PartitionParentInfo {
            schema: Some(r.get(0)),
            name: r.get(1),
            strategy: r.get(2),
            expression: r.get(3),
        });

        Ok(TableStructure {
            schema: Some(target_schema.to_string()),
            name: table.to_string(),
            kind: pg_relkind_to_table_kind(&relkind),
            columns,
            primary_key,
            foreign_keys,
            indexes,
            unique_constraints,
            triggers,
            comment: table_comment,
            hidden_row_id,
            partition_strategy,
            partitions,
            partition_parent,
        })
    }

    async fn list_referencing_tables(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<Vec<TableRef>> {
        let target_schema = schema.unwrap_or("public");
        let name_params: [(&(dyn ToSql + Sync), PgType); 2] =
            [(&target_schema, PgType::NAME), (&table, PgType::NAME)];
        let rows = self.catalog(PG_REFERENCING_SQL, &name_params).await?;
        Ok(rows
            .into_iter()
            .map(|r| TableRef {
                schema: Some(r.get(0)),
                name: r.get(1),
            })
            .collect())
    }

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let target_schema = schema.unwrap_or("public");
        let q_target = SqlDialect::Postgres.quote_table(Some(target_schema), name);
        match object_type.to_lowercase().as_str() {
            "view" => {
                let row = self
                    .client
                    .query_one("SELECT pg_get_viewdef($1::regclass, true)", &[&q_target])
                    .await
                    .map_err(pg_error_to_db_error)?;
                let def: String = row.get(0);
                Ok(format!("CREATE OR REPLACE VIEW {q_target} AS\n{def}"))
            }
            "materialized_view" | "materializedview" => {
                let row = self
                    .client
                    .query_one("SELECT pg_get_viewdef($1::regclass, true)", &[&q_target])
                    .await
                    .map_err(pg_error_to_db_error)?;
                let def: String = row.get(0);
                Ok(format!("CREATE MATERIALIZED VIEW {q_target} AS\n{def}"))
            }
            "function" | "procedure" => {
                let rows = self
                    .client
                    .query(
                        "SELECT pg_catalog.pg_get_functiondef(p.oid) \
                         FROM pg_catalog.pg_proc p \
                         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = $1 AND p.proname = $2",
                        &[&target_schema, &name],
                    )
                    .await
                    .map_err(pg_error_to_db_error)?;
                let defs: Vec<String> = rows.into_iter().map(|r| r.get(0)).collect();
                if defs.is_empty() {
                    Ok(format!("-- Definition unavailable for {q_target}"))
                } else {
                    Ok(defs.join(";\n\n"))
                }
            }
            "trigger" => {
                let rows = self
                    .client
                    .query(
                        "SELECT pg_catalog.pg_get_triggerdef(t.oid, true) \
                         FROM pg_catalog.pg_trigger t \
                         JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
                         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                         WHERE NOT t.tgisinternal AND n.nspname = $1 AND t.tgname = $2",
                        &[&target_schema, &name],
                    )
                    .await
                    .map_err(pg_error_to_db_error)?;
                let defs: Vec<String> = rows.into_iter().map(|r| r.get(0)).collect();
                Ok(if defs.is_empty() {
                    format!("-- Trigger definition unavailable for {q_target}")
                } else {
                    defs.join(";\n\n")
                })
            }
            "index" => {
                let row = self
                    .client
                    .query_one(
                        "SELECT pg_catalog.pg_get_indexdef($1::regclass)",
                        &[&q_target],
                    )
                    .await
                    .map_err(pg_error_to_db_error)?;
                Ok(row.get(0))
            }
            "sequence" => {
                let row = self
                    .client
                    .query_opt(
                        "SELECT data_type::text, start_value::text, increment_by::text, \
                                min_value::text, max_value::text, cache_size::text, cycle \
                         FROM pg_catalog.pg_sequences \
                         WHERE schemaname = $1 AND sequencename = $2",
                        &[&target_schema, &name],
                    )
                    .await
                    .map_err(pg_error_to_db_error)?;
                if let Some(r) = row {
                    let data_type: String = r
                        .get::<_, Option<String>>(0)
                        .unwrap_or_else(|| "bigint".into());
                    let start: String = r.get::<_, Option<String>>(1).unwrap_or_else(|| "1".into());
                    let inc: String = r.get::<_, Option<String>>(2).unwrap_or_else(|| "1".into());
                    let min: Option<String> = r.get(3);
                    let max: Option<String> = r.get(4);
                    let cache: String = r.get::<_, Option<String>>(5).unwrap_or_else(|| "1".into());
                    let cycle: bool = r.get::<_, Option<bool>>(6).unwrap_or(false);
                    let mut ddl = format!(
                        "CREATE SEQUENCE {q_target}\n  AS {data_type}\n  INCREMENT BY {inc}\n  START WITH {start}"
                    );
                    if let Some(m) = min {
                        ddl.push_str(&format!("\n  MINVALUE {m}"));
                    }
                    if let Some(m) = max {
                        ddl.push_str(&format!("\n  MAXVALUE {m}"));
                    }
                    ddl.push_str(&format!(
                        "\n  CACHE {cache}\n  {};",
                        if cycle { "CYCLE" } else { "NO CYCLE" }
                    ));
                    Ok(ddl)
                } else {
                    Ok(format!("CREATE SEQUENCE {q_target};"))
                }
            }
            "type" | "enum" | "domain" | "composite" => {
                let row = self
                    .client
                    .query_opt(
                        "SELECT t.typtype::text, \
                                (SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) \
                                 FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid), \
                                pg_catalog.format_type(t.typbasetype, t.typtypmod), \
                                (SELECT string_agg(quote_ident(a.attname) || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum) \
                                 FROM pg_catalog.pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped) \
                         FROM pg_catalog.pg_type t \
                         JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
                         WHERE n.nspname = $1 AND t.typname = $2",
                        &[&target_schema, &name],
                    )
                    .await
                    .map_err(pg_error_to_db_error)?;
                if let Some(r) = row {
                    let typtype: String = r.get(0);
                    let enum_vals: Option<String> = r.get(1);
                    let base_type: Option<String> = r.get(2);
                    let comp_attrs: Option<String> = r.get(3);
                    let ddl = match typtype.as_str() {
                        "e" => format!(
                            "CREATE TYPE {q_target} AS ENUM ({});",
                            enum_vals.unwrap_or_default()
                        ),
                        "d" => format!(
                            "CREATE DOMAIN {q_target} AS {};",
                            base_type.unwrap_or_else(|| "text".into())
                        ),
                        "c" => format!(
                            "CREATE TYPE {q_target} AS (\n  {}\n);",
                            comp_attrs.unwrap_or_default()
                        ),
                        _ => format!("-- Custom type {q_target}"),
                    };
                    Ok(ddl)
                } else {
                    Ok(format!("-- Type definition unavailable for {q_target}"))
                }
            }
            _ => {
                let structure = self.get_table_structure(Some(target_schema), name).await?;
                let spec = plc_db_core::CreateTableSpec {
                    schema: structure.schema,
                    name: structure.name,
                    columns: structure.columns,
                    foreign_keys: structure.foreign_keys,
                    indexes: structure.indexes,
                    comment: structure.comment,
                };
                Ok(
                    plc_db_sql::build_create_table_sql(&spec, SqlDialect::Postgres).join(";\n")
                        + ";",
                )
            }
        }
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        self.build_schema_cache_for(database, &[]).await
    }

    async fn build_schema_cache_for(
        &self,
        database: Option<&str>,
        visible: &[String],
    ) -> DbResult<SchemaCache> {
        // Straight from pg_attribute ⨝ pg_class (information_schema.columns is a
        // heavy view with per-row privilege checks). Schemas, columns and
        // fingerprints are independent and pipelined on the connection.
        let columns_sql = format!(
            "SELECT n.nspname, c.relname, c.relkind::text, a.attname, \
                    pg_catalog.format_type(a.atttypid, a.atttypmod), \
                    COALESCE(a.attnum = ANY(pk.indkey), false) \
             FROM pg_catalog.pg_attribute a \
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
             LEFT JOIN pg_catalog.pg_index pk ON pk.indrelid = c.oid AND pk.indisprimary \
             WHERE a.attnum > 0 AND NOT a.attisdropped \
               AND c.relkind IN ('r', 'p', 'v', 'm', 'f') \
               AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' \
               {} \
             ORDER BY n.nspname, c.relname, a.attnum",
            schema_filter(visible),
        );
        let visible_param = visible.to_vec();
        let params: &[(&(dyn ToSql + Sync), PgType)] = &[(&visible_param, PgType::NAME_ARRAY)];
        let columns_fut = self.catalog(&columns_sql, schema_params(visible, params));
        let (schemas, rows, hashes) = tokio::join!(
            self.list_schemas(database),
            columns_fut,
            self.schema_fingerprints_for(database, visible),
        );
        let schemas: Vec<String> = schemas?.into_iter().map(|s| s.name).collect();

        let mut grouped: BTreeMap<(String, String), (TableKind, Vec<CachedColumnMeta>)> =
            BTreeMap::new();
        for r in rows? {
            let schema: String = r.get(0);
            let table: String = r.get(1);
            let relkind: String = r.get(2);
            grouped
                .entry((schema, table))
                .or_insert_with(|| (pg_relkind_to_table_kind(&relkind), Vec::new()))
                .1
                .push(CachedColumnMeta {
                    name: r.get(3),
                    data_type: r.get(4),
                    is_primary_key: r.get(5),
                });
        }

        let tables = grouped
            .into_iter()
            .map(|((schema, name), (kind, columns))| CachedTableMeta {
                schema: Some(schema),
                name,
                kind,
                columns,
            })
            .collect();

        let table_hashes = hashes.ok().flatten().unwrap_or_default();

        let mut cache = SchemaCache {
            database: database.map(ToString::to_string),
            schemas,
            tables,
            version: 1,
            partial: false,
            error: None,
            table_hashes,
        };
        cache.retain_schemas(visible);
        Ok(cache)
    }

    async fn schema_fingerprints(
        &self,
        database: Option<&str>,
    ) -> DbResult<Option<HashMap<String, String>>> {
        self.schema_fingerprints_for(database, &[]).await
    }

    async fn schema_fingerprints_for(
        &self,
        _database: Option<&str>,
        visible: &[String],
    ) -> DbResult<Option<HashMap<String, String>>> {
        // Modeled after DbGate's tableModifications.js incremental catalog hash (U-10)
        let sql = format!(
                "SELECT n.nspname, c.relname, \
                        md5(COALESCE((SELECT string_agg(a.attname || ':' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text, ',' ORDER BY a.attnum) \
                                      FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '')) \
                        || ':' || \
                        md5(COALESCE((SELECT string_agg(con.conname || ':' || con.contype::text, ',' ORDER BY con.conname) \
                                      FROM pg_catalog.pg_constraint con WHERE con.conrelid = c.oid), '')) \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') \
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
                   AND n.nspname NOT LIKE 'pg_toast%' \
                   {}",
                schema_filter(visible),
            );
        let visible_param = visible.to_vec();
        let params: &[(&(dyn ToSql + Sync), PgType)] = &[(&visible_param, PgType::NAME_ARRAY)];
        let rows = self.catalog(&sql, schema_params(visible, params)).await?;
        let mut map = HashMap::with_capacity(rows.len());
        for r in rows {
            let schema: String = r.get(0);
            let table: String = r.get(1);
            let hash: String = r.get(2);
            map.insert(format!("{schema}.{table}"), hash);
        }
        Ok(Some(map))
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        let _turn = self.take_turn(&cancel).await?;
        let tx_effect = transaction_effect(sql);
        if tx_effect == Some(false) {
            // The block is over even when the COMMIT itself fails.
            self.in_transaction.store(false, Ordering::Relaxed);
        }
        let watcher = self.watch_cancel(&cancel);
        let result = self.run_statement(sql, limits).await;
        watcher.finish().await;
        if tx_effect == Some(true) && result.is_ok() {
            self.in_transaction.store(true, Ordering::Relaxed);
        }
        result.map(|r| vec![r])
    }

    async fn stream_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        batch_rows: usize,
        out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let _turn = self.take_turn(&cancel).await?;
        let watcher = self.watch_cancel(&cancel);
        let result = self.stream_rows(sql, batch_rows, &out).await;
        watcher.finish().await;
        result
    }

    fn transaction_state(&self) -> TransactionState {
        let active = self.in_transaction.load(Ordering::Relaxed);
        TransactionState {
            manual: active,
            pending: active,
            pending_statements: u32::from(active),
        }
    }

    async fn begin_transaction(&self) -> DbResult<bool> {
        if self.in_transaction.load(Ordering::Relaxed) {
            return Err(open_transaction_error());
        }
        self.execute_statement("BEGIN", CancellationToken::new(), FetchLimits::default())
            .await
            .map(|_| true)
    }

    async fn commit(&self) -> DbResult<()> {
        self.execute_statement("COMMIT", CancellationToken::new(), FetchLimits::default())
            .await
            .map(|_| ())
    }

    async fn rollback(&self) -> DbResult<()> {
        self.execute_statement("ROLLBACK", CancellationToken::new(), FetchLimits::default())
            .await
            .map(|_| ())
    }

    async fn set_auto_commit(&self, auto_commit: bool) -> DbResult<TransactionState> {
        let active = self.in_transaction.load(Ordering::Relaxed);
        if !auto_commit && !active {
            let _ = self.begin_transaction().await?;
        } else if auto_commit && active {
            self.commit().await?;
        }
        Ok(self.transaction_state())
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
        let _turn = self.take_turn(&cancel).await?;
        let watcher = self.watch_cancel(&cancel);
        let dialect = SqlDialect::Postgres;
        let target = dialect.quote_table(schema, table);
        let col_list: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let copy_sql = format!(
            "COPY {target} ({}) FROM STDIN WITH (FORMAT csv, NULL '\\N')",
            col_list.join(", ")
        );

        let scope = if use_transaction {
            Some(self.begin_scope().await?)
        } else {
            None
        };

        let copy_res: DbResult<u64> = async {
            let sink = self
                .client
                .copy_in(&copy_sql)
                .await
                .map_err(pg_error_to_db_error)?;
            pin_mut!(sink);

            let mut csv_buf = String::with_capacity(64 * 1024);
            for row in rows {
                for (idx, cell) in row.iter().enumerate() {
                    if idx > 0 {
                        csv_buf.push(',');
                    }
                    match cell {
                        DbValue::Null => csv_buf.push_str("\\N"),
                        DbValue::Bytes { base64, .. } => {
                            let raw = base64::engine::general_purpose::STANDARD
                                .decode(base64)
                                .unwrap_or_default();
                            csv_buf.push_str("\\x");
                            csv_buf.push_str(&hex::encode(raw));
                        }
                        other => {
                            let s = other.to_display_string();
                            if s.contains(',')
                                || s.contains('"')
                                || s.contains('\n')
                                || s.contains('\r')
                                || s == "\\N"
                            {
                                csv_buf.push('"');
                                for ch in s.chars() {
                                    if ch == '"' {
                                        csv_buf.push('"');
                                    }
                                    csv_buf.push(ch);
                                }
                                csv_buf.push('"');
                            } else {
                                csv_buf.push_str(&s);
                            }
                        }
                    }
                }
                csv_buf.push('\n');
                if csv_buf.len() >= 64 * 1024 {
                    let chunk = std::mem::take(&mut csv_buf).into_bytes();
                    sink.send(std::io::Cursor::new(chunk))
                        .await
                        .map_err(pg_error_to_db_error)?;
                }
            }
            if !csv_buf.is_empty() {
                sink.send(std::io::Cursor::new(csv_buf.into_bytes()))
                    .await
                    .map_err(pg_error_to_db_error)?;
            }
            let written = sink.finish().await.map_err(pg_error_to_db_error)?;
            Ok(written)
        }
        .await;

        let final_res = match scope {
            Some(scope) => self.end_scope(scope, copy_res).await,
            None => copy_res,
        };
        watcher.finish().await;
        final_res
    }

    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.invalidate_structure_cache();
        let _turn = self.take_turn(&cancel).await?;
        let watcher = self.watch_cancel(&cancel);
        let scope = self.begin_scope().await?;

        let work = async {
            let mut total = 0u64;
            for (idx, stmt) in statements.iter().enumerate() {
                // The command tag excludes rows changed by triggers. A `BEFORE`
                // trigger returning NULL reports 0 rows (and trips the guard).
                let n = self
                    .client
                    .execute(stmt.sql.as_str(), &[])
                    .await
                    .map_err(pg_error_to_db_error)?;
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
        }
        .await;

        let result = self.end_scope(scope, work).await;
        watcher.finish().await;
        result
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
            SqlDialect::Postgres,
        );
        // The SQL already carries `LIMIT limit + 1`, so read that sentinel row
        // ourselves: hitting `max_rows` would fire a cancel request (a brand-new
        // TCP/TLS connection) for a query that has already finished — and a late
        // cancel can abort the next statement on this connection.
        let limits = FetchLimits {
            max_rows: Some(fetch_limit),
            ..Default::default()
        };
        // The structure decides whether the SELECT also reads `tableoid` + `ctid`
        // (U2-06), so it is fetched first: one extra round trip on a cache miss
        // (60 s TTL), none for the following pages.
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
        apply_page_structure(&mut page, &structure, false, has_row_ids, &request.table);

        let effective_mode = match request.count_mode {
            CountMode::None if request.include_total_count => CountMode::Estimated,
            other => other,
        };

        match effective_mode {
            CountMode::None => {}
            CountMode::Estimated => {
                if let Ok(cnt) = self
                    .count_table_rows(
                        request.schema.as_deref(),
                        &request.table,
                        where_clause,
                        false,
                        3_000,
                        cancel,
                    )
                    .await
                {
                    page.total_rows = cnt.count;
                    page.total_rows_estimated = cnt.estimated;
                }
            }
            CountMode::Exact => {
                if let Ok(cnt) = self
                    .count_table_rows(
                        request.schema.as_deref(),
                        &request.table,
                        where_clause,
                        true,
                        3_000,
                        cancel,
                    )
                    .await
                {
                    page.total_rows = cnt.count;
                    page.total_rows_estimated = cnt.estimated;
                }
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

        // Fast catalog estimate via pg_class.reltuples when no WHERE filter is active (U-07)
        if !exact && !has_filter {
            if let Some(est_sql) = build_estimated_count_sql(schema, table, SqlDialect::Postgres) {
                if let Ok(Some(row)) = self.client.query_typed_opt(&est_sql, &[]).await {
                    let est: i64 = row.get(0);
                    if est >= 0 {
                        return Ok(TableCountResult {
                            count: Some(est as u64),
                            estimated: true,
                            timed_out: false,
                            elapsed_ms: start.elapsed().as_millis() as u64,
                        });
                    }
                }
            }
        }

        // Exact count bounded by `SET LOCAL statement_timeout`. Both statements
        // travel in ONE simple-query message, which PostgreSQL (10+) runs as an
        // implicit transaction block: the timeout is scoped to this message, and
        // on error/timeout the block is rolled back by the server itself. The old
        // BEGIN / SET LOCAL / SELECT / COMMIT round trips let other requests on
        // the shared client interleave — running inside that transaction, under
        // the 3 s timeout, or in an aborted transaction after a failure.
        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::Postgres);
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        let _turn = self.take_turn(&cancel).await?;
        // Inside the user's transaction the timeout would stay in force until they
        // commit, and hitting it would abort their work: undo both afterwards.
        let savepoint = if self.in_transaction.load(Ordering::Relaxed) {
            Some(self.begin_scope().await?)
        } else {
            None
        };
        let watcher = self.watch_cancel(&cancel);
        let outcome: Result<Option<i64>, tokio_postgres::Error> = if count_sql.contains(';') {
            // A user filter containing ';' must never reach the simple-query
            // protocol, where it would run as additional statements. The
            // extended protocol rejects multiple commands; bound it client-side.
            match tokio::time::timeout(
                Duration::from_millis(timeout_clamped),
                self.client.query_typed_one(&count_sql, &[]),
            )
            .await
            {
                Ok(res) => res.map(|row| row.get(0)),
                Err(_) => {
                    drop(watcher);
                    self.send_cancel().await;
                    if let Some(scope) = savepoint {
                        self.rollback_scope(scope).await;
                    }
                    return Ok(TableCountResult {
                        count: None,
                        estimated: false,
                        timed_out: true,
                        elapsed_ms: start.elapsed().as_millis() as u64,
                    });
                }
            }
        } else {
            let batch = format!("SET LOCAL statement_timeout = '{timeout_clamped}ms'; {count_sql}");
            self.client.simple_query(&batch).await.map(|messages| {
                messages.iter().find_map(|m| match m {
                    SimpleQueryMessage::Row(row) => row.get(0).and_then(|v| v.parse().ok()),
                    _ => None,
                })
            })
        };
        watcher.finish().await;
        if let Some(scope) = savepoint {
            self.rollback_scope(scope).await;
        }

        match outcome {
            Ok(total) => Ok(TableCountResult {
                count: total.map(|t| t.max(0) as u64),
                estimated: false,
                timed_out: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Err(err) => {
                if err
                    .as_db_error()
                    .is_some_and(|d| d.code().code() == "57014")
                {
                    if cancel.is_cancelled() {
                        return Err(DbError::Cancelled);
                    }
                    Ok(TableCountResult {
                        count: None,
                        estimated: false,
                        timed_out: true,
                        elapsed_ms: start.elapsed().as_millis() as u64,
                    })
                } else {
                    Err(pg_error_to_db_error(err))
                }
            }
        }
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        locator: &RowLocator,
    ) -> DbResult<CellInspectorPayload> {
        let sql = full_cell_sql(schema, table, column, locator, SqlDialect::Postgres)?;
        let rows = self
            .client
            .query_typed(&sql, &[])
            .await
            .map_err(pg_error_to_db_error)?;
        let val = take_single_cell(
            rows.iter()
                .map(|r| vec![decode_pg_value(r, 0, false)])
                .collect(),
        )?;
        Ok(build_cell_inspector_payload(column, val))
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let res = self
            .execute_statement(
                &format!("EXPLAIN (FORMAT JSON) {sql}"),
                cancel,
                FetchLimits::default(),
            )
            .await?;
        let plan = res
            .first()
            .and_then(|r| r.rows.first())
            .and_then(|row| row.first())
            .map(DbValue::to_display_string)
            .unwrap_or_default();
        Ok(ExplainResult {
            format: "json".into(),
            plan,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }
}

#[cfg(test)]
mod decode_tests {
    use super::*;

    /// Encodes a NUMERIC in PostgreSQL's binary wire format.
    fn numeric(weight: i16, sign: u16, dscale: u16, digits: &[u16]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(digits.len() as i16).to_be_bytes());
        out.extend_from_slice(&weight.to_be_bytes());
        out.extend_from_slice(&sign.to_be_bytes());
        out.extend_from_slice(&dscale.to_be_bytes());
        for d in digits {
            out.extend_from_slice(&d.to_be_bytes());
        }
        out
    }

    fn dec(weight: i16, sign: u16, dscale: u16, digits: &[u16]) -> String {
        decode_pg_numeric(&numeric(weight, sign, dscale, digits)).expect("valid numeric")
    }

    #[test]
    fn numeric_zero() {
        assert_eq!(dec(0, 0, 0, &[]), "0");
        assert_eq!(dec(0, 0, 2, &[]), "0.00");
    }

    #[test]
    fn numeric_integers() {
        assert_eq!(dec(0, 0, 0, &[42]), "42");
        assert_eq!(dec(1, 0, 0, &[1]), "10000");
        assert_eq!(dec(1, 0, 0, &[1, 5]), "10005");
    }

    #[test]
    fn numeric_negative_and_fractional() {
        assert_eq!(dec(0, 0x4000, 1, &[12, 5000]), "-12.5");
        assert_eq!(dec(-1, 0x4000, 1, &[5000]), "-0.5");
        assert_eq!(dec(0, 0, 4, &[3, 1415]), "3.1415");
        assert_eq!(dec(-1, 0, 4, &[1]), "0.0001");
        assert_eq!(dec(-2, 0, 8, &[1]), "0.00000001");
        assert_eq!(dec(0, 0, 6, &[1, 2300]), "1.230000");
    }

    #[test]
    fn numeric_special_values() {
        assert_eq!(dec(0, 0xC000, 0, &[]), "NaN");
        assert_eq!(dec(0, 0xD000, 0, &[]), "Infinity");
        assert_eq!(dec(0, 0xF000, 0, &[]), "-Infinity");
        assert!(decode_pg_numeric(&[0, 1]).is_none());
        assert!(decode_pg_numeric(&numeric(0, 0, 0, &[10_000])).is_none());
    }

    #[test]
    fn numeric_large() {
        assert_eq!(
            dec(4, 0, 0, &[1234, 5678, 9012, 3456, 7890]),
            "12345678901234567890"
        );
        assert_eq!(
            dec(2, 0x4000, 6, &[98, 7654, 3210, 1234, 5600]),
            "-9876543210.123456"
        );
    }

    #[test]
    fn interval_postgres_style() {
        let enc = |micros: i64, days: i32, months: i32| {
            let mut v = micros.to_be_bytes().to_vec();
            v.extend_from_slice(&days.to_be_bytes());
            v.extend_from_slice(&months.to_be_bytes());
            decode_pg_interval(&v).unwrap()
        };
        assert_eq!(enc(0, 0, 0), "00:00:00");
        assert_eq!(
            enc(4 * 3_600_000_000 + 5 * 60_000_000 + 6_500_000, 3, 14),
            "1 year 2 mons 3 days 04:05:06.5"
        );
        assert_eq!(enc(0, 0, -14), "-1 years -2 mons");
        assert_eq!(enc(7_200_000_000, -1, 0), "-1 days +02:00:00");
    }

    #[test]
    fn inet_and_bits() {
        assert_eq!(
            decode_pg_inet(&[2, 32, 0, 4, 192, 168, 0, 1]).unwrap(),
            "192.168.0.1"
        );
        assert_eq!(
            decode_pg_inet(&[2, 24, 1, 4, 10, 0, 0, 0]).unwrap(),
            "10.0.0.0/24"
        );
        assert_eq!(decode_pg_bits(&[0, 0, 0, 5, 0b1010_1000]).unwrap(), "10101");
    }

    #[test]
    fn arrays_render_as_pg_literals() {
        // int4[] {1,NULL,3}
        let mut raw = Vec::new();
        for v in [1i32, 1, 23, 3, 1] {
            raw.extend_from_slice(&v.to_be_bytes());
        }
        for item in [Some(1i32), None, Some(3)] {
            match item {
                Some(v) => {
                    raw.extend_from_slice(&4i32.to_be_bytes());
                    raw.extend_from_slice(&v.to_be_bytes());
                }
                None => raw.extend_from_slice(&(-1i32).to_be_bytes()),
            }
        }
        assert_eq!(decode_pg_array(&PgType::INT4, &raw).unwrap(), "{1,NULL,3}");

        // text[] {"a b",plain,"q\""}
        let mut raw = Vec::new();
        for v in [1i32, 0, 25, 3, 1] {
            raw.extend_from_slice(&v.to_be_bytes());
        }
        for s in ["a b", "plain", "q\""] {
            raw.extend_from_slice(&(s.len() as i32).to_be_bytes());
            raw.extend_from_slice(s.as_bytes());
        }
        assert_eq!(
            decode_pg_array(&PgType::TEXT, &raw).unwrap(),
            r#"{"a b",plain,"q\""}"#
        );
    }

    #[test]
    fn tracks_transaction_blocks_from_statements() {
        for sql in [
            "BEGIN",
            "-- x\nbegin isolation level serializable",
            "START TRANSACTION",
            "COMMIT AND CHAIN",
        ] {
            assert_eq!(transaction_effect(sql), Some(true), "{sql}");
        }
        for sql in [
            "COMMIT",
            "END;",
            "ROLLBACK WORK",
            "ABORT",
            "COMMIT AND NO CHAIN",
            "PREPARE TRANSACTION 'x'",
        ] {
            assert_eq!(transaction_effect(sql), Some(false), "{sql}");
        }
        for sql in [
            "SELECT 'BEGIN'",
            "ROLLBACK TO SAVEPOINT a",
            "COMMIT PREPARED 'x'",
            "SAVEPOINT a",
            "PREPARE p AS SELECT 1",
            "",
        ] {
            assert_eq!(transaction_effect(sql), None, "{sql}");
        }
        assert!(can_use_cursor("SELECT * FROM t"));
        assert!(!can_use_cursor("SHOW ALL"));
        assert!(!can_use_cursor("UPDATE t SET a = 1 RETURNING *"));
    }

    #[test]
    fn unknown_types_never_become_null() {
        let jsonb = [1u8, b'{', b'}'];
        assert_eq!(
            decode_pg_raw(&PgType::JSONB, &jsonb, true),
            DbValue::Json("{}".into())
        );
        assert_eq!(
            decode_pg_raw(&PgType::NUMERIC, &numeric(0, 0, 2, &[7, 2500]), true),
            DbValue::Decimal("7.25".into())
        );
        match decode_pg_raw(&PgType::TS_VECTOR, &[0, 0, 0, 1, 0], true) {
            DbValue::Text(s) => assert!(s.starts_with("<tsvector 5 bytes")),
            other => panic!("unexpected {other:?}"),
        }
    }
}
