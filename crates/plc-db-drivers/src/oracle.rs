//! Oracle driver built on `oracle-rs` (pure-Rust thin protocol: no Instant Client).
//!
//! Transactions: Oracle keeps DML pending until COMMIT / ROLLBACK. Unless the
//! connection enables auto-commit, the session tracks uncommitted work and exposes
//! it through `transaction_state`, `commit` and `rollback`.
//!
//! Performance:
//! - rows are fetched in large batches (`fetch_more`) instead of the 100-row
//!   default round-trips; grid pages read exactly `limit + 1` rows;
//! - catalog queries use bind variables, so their SQL text never changes and the
//!   statement cache reuses the parsed server cursor;
//! - table structure is cached (60 s) for grid annotations; counts use optimizer
//!   statistics (`NUM_ROWS`) instead of `COUNT(*)` on every page;
//! - the login user's own objects are read through USER_* views, which skip the
//!   per-object privilege checks of ALL_*;
//! - a metadata refresh compares `LAST_DDL_TIME` per object and reloads only
//!   changed tables; the schema cache covers just the visible schemas.
//!
//! `oracle-rs` never sends cursor-close messages and resets `cursor_id` to `0`
//! after each call, so every execution opens a cursor server-side (ORA-01000
//! after `open_cursors`, default 300). The session counts opened cursors and
//! transparently reconnects — replaying the user's `ALTER SESSION` statements —
//! once no transaction is pending.
//!
//! An error that leaves the protocol stream out of step (a cut-off response, a
//! dropped socket) closes the connection; the next call reconnects the session
//! (`live_conn`), and its uncommitted work is lost with the old server session.

use crate::tls::ensure_crypto_provider;
use crate::{
    apply_page_structure, build_cell_inspector_payload, empty_query_result,
    fetch_page_with_row_ids, full_cell_sql, group_cached_tables, open_transaction_error,
    row_id_page_sql, take_single_cell, tls::path_option, trim_page_sentinel, StructureCache,
};
use async_trait::async_trait;
use oracle_rs::types::LobValue;
use oracle_rs::{ColumnInfo, Config, Connection, OracleType, Row, TlsConfig, TlsMode, Value};
use plc_db_core::{
    CachedColumnMeta, CellInspectorPayload, CheckedStatement, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef,
    HiddenRowIdKind, IndexDef, PrimaryKeyDef, QueryResult, RoutineDef, RowBatch, RowBatcher,
    RowLocator, SchemaCache, SchemaInfo, SequenceDef, SslMode, TableCountResult, TableDataRequest,
    TableKind, TableRef, TableStructure, TableSummary, TransactionState, TriggerDef, TruncatedKind,
    TypeDef, UniqueConstraintDef,
};
use plc_db_sql::{
    build_column_comment_sql, build_count_sql, build_oracle_select_page_sql_bound,
    build_select_page_sql_with_keyset, build_table_comment_sql, is_oracle_plsql_block, SqlDialect,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, RwLock, RwLockReadGuard};
use tokio_util::sync::CancellationToken;

/// Rows per `fetch_more` round-trip (the protocol default is 100).
const FETCH_BATCH: usize = 2_000;
/// Reconnect (when no transaction is pending) after this many opened cursors,
/// well below Oracle's default `open_cursors` = 300.
const CURSOR_RECYCLE_THRESHOLD: usize = 200;
/// Session data unit requested at connect (default 8 KB): large results take fewer
/// packets. The server lowers it to its own limit.
const SESSION_DATA_UNIT: u32 = 32_767;
/// Owners per `OWNER IN (…)` list (Oracle allows at most 1000 expressions).
const OWNERS_PER_QUERY: usize = 200;
/// Parsed statements kept per connection (catalog + recent user queries).
const STATEMENT_CACHE_SIZE: usize = 50;

pub struct OracleDriver;

#[async_trait]
impl DbDriver for OracleDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Oracle
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let conn = open_connection(config).await?;
        let fallback_user = config
            .username
            .clone()
            .unwrap_or_default()
            .to_ascii_uppercase();
        let (current_schema, session_user) = query_schema_and_user(&conn)
            .await
            .unwrap_or_else(|_| (fallback_user.clone(), fallback_user));
        Ok(Arc::new(OracleSession {
            conn: RwLock::new(Arc::new(conn)),
            config: config.clone(),
            read_only: config.read_only,
            auto_commit: AtomicBool::new(config.auto_commit),
            explicit_tx: AtomicBool::new(false),
            tx: Mutex::new(SessionTracker::default()),
            current_schema: Mutex::new(current_schema),
            session_user,
            structure_cache: StructureCache::default(),
            count_conn: tokio::sync::Mutex::new(None),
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
            message: "Successfully connected to Oracle".into(),
        })
    }
}

async fn open_connection(config: &ConnectionConfig) -> DbResult<Connection> {
    let host = config.effective_host().trim();
    let host = if host.is_empty() { "127.0.0.1" } else { host };
    let port = config.effective_port();
    let service = config
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DbError::InvalidConfig("Oracle requires a service name (or SID) in Database".into())
        })?;
    let user = config.username.clone().unwrap_or_default();
    let password = config.password.clone().unwrap_or_default();

    let mut cfg = if config.oracle_use_sid {
        Config::with_sid(host, port, service, user, password)
    } else {
        Config::new(host, port, service, user, password)
    }
    .with_statement_cache_size(STATEMENT_CACHE_SIZE)
    .sdu(SESSION_DATA_UNIT)
    .connect_timeout(Duration::from_secs(20));

    if !matches!(config.ssl.mode, SslMode::Disable) {
        // `oracle-rs` builds its rustls config from the process-default provider;
        // with several providers compiled in, one must be installed explicitly.
        ensure_crypto_provider()?;
        let mut tls = TlsConfig::new();
        if config.ssl.accept_invalid_certs {
            tls = tls.danger_accept_invalid_certs();
        } else if let Some(ca) = path_option(&config.ssl.ca_cert_path) {
            tls = tls.with_ca_cert(ca);
        }
        if let (Some(cert), Some(key)) = (
            path_option(&config.ssl.client_cert_path),
            path_option(&config.ssl.client_key_path),
        ) {
            tls = tls.with_client_cert(cert, key);
        }
        cfg = cfg.tls(TlsMode::Require).tls_config(tls);
    }

    let conn = Connection::connect_with_config(cfg)
        .await
        .map_err(|e| DbError::ConnectionFailed(format!("Oracle connect failed: {e}")))?;
    // ISO date formats: text typed into DATE / TIMESTAMP cells (and implicit
    // conversions in user SQL) no longer depend on the server's NLS defaults
    // (often `DD-MON-RR`). Replayed user `ALTER SESSION`s run after this.
    conn.execute(NLS_ISO_SESSION, &[]).await.map_err(map_err)?;
    Ok(conn)
}

const USER_COLUMNS_SQL: &str = "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.CHAR_LENGTH, c.DATA_LENGTH, \
     c.DATA_PRECISION, c.DATA_SCALE, c.NULLABLE, c.COLUMN_ID, cc.COMMENTS \
     FROM USER_TAB_COLUMNS c \
     LEFT JOIN USER_COL_COMMENTS cc \
       ON cc.TABLE_NAME = c.TABLE_NAME AND cc.COLUMN_NAME = c.COLUMN_NAME \
     WHERE c.TABLE_NAME = :1 ORDER BY c.COLUMN_ID";

const ALL_COLUMNS_SQL: &str = "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.CHAR_LENGTH, c.DATA_LENGTH, \
     c.DATA_PRECISION, c.DATA_SCALE, c.NULLABLE, c.COLUMN_ID, cc.COMMENTS \
     FROM ALL_TAB_COLUMNS c \
     LEFT JOIN ALL_COL_COMMENTS cc \
       ON cc.OWNER = c.OWNER AND cc.TABLE_NAME = c.TABLE_NAME AND cc.COLUMN_NAME = c.COLUMN_NAME \
     WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 ORDER BY c.COLUMN_ID";

/// PK / FK / UNIQUE columns ('C' rows), index columns ('I' rows) and object types
/// ('O' rows) of a table owned by the login user, in one round-trip. The types tell
/// tables from views (U2-01): a materialized view has a TABLE and a MATERIALIZED
/// VIEW object. Referenced (FK target) constraints may live in another
/// schema, hence ALL_* for `r` / `rc`.
const USER_KEYS_SQL: &str = "SELECT 'C', c.CONSTRAINT_NAME, c.CONSTRAINT_TYPE, cc.COLUMN_NAME, \
            r.OWNER, r.TABLE_NAME, rc.COLUMN_NAME, c.DELETE_RULE, cc.POSITION \
     FROM USER_CONSTRAINTS c \
     JOIN USER_CONS_COLUMNS cc ON cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME \
     LEFT JOIN ALL_CONSTRAINTS r \
       ON r.OWNER = c.R_OWNER AND r.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME \
     LEFT JOIN ALL_CONS_COLUMNS rc \
       ON rc.OWNER = r.OWNER AND rc.CONSTRAINT_NAME = r.CONSTRAINT_NAME \
      AND rc.POSITION = cc.POSITION \
     WHERE c.TABLE_NAME = :1 AND c.CONSTRAINT_TYPE IN ('P', 'R', 'U') \
       AND (c.CONSTRAINT_TYPE <> 'U' \
            OR (c.STATUS = 'ENABLED' AND c.VALIDATED = 'VALIDATED' \
                AND c.DEFERRABLE = 'NOT DEFERRABLE')) \
     UNION ALL \
     SELECT 'I', i.INDEX_NAME, i.UNIQUENESS, ic.COLUMN_NAME, i.INDEX_TYPE, \
            NULL, NULL, NULL, ic.COLUMN_POSITION \
     FROM USER_INDEXES i \
     JOIN USER_IND_COLUMNS ic ON ic.INDEX_NAME = i.INDEX_NAME \
     WHERE i.TABLE_NAME = :2 AND i.TABLE_OWNER = USER \
     UNION ALL \
     SELECT 'O', OBJECT_TYPE, NULL, NULL, NULL, NULL, NULL, NULL, 0 \
     FROM USER_OBJECTS \
     WHERE OBJECT_NAME = :3 AND OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW') \
     UNION ALL \
     SELECT 'T', COMMENTS, NULL, NULL, NULL, NULL, NULL, NULL, 0 \
     FROM USER_TAB_COMMENTS \
     WHERE TABLE_NAME = :4 AND COMMENTS IS NOT NULL \
     ORDER BY 1, 2, 9";

const ALL_KEYS_SQL: &str = "SELECT 'C', c.CONSTRAINT_NAME, c.CONSTRAINT_TYPE, cc.COLUMN_NAME, \
            r.OWNER, r.TABLE_NAME, rc.COLUMN_NAME, c.DELETE_RULE, cc.POSITION \
     FROM ALL_CONSTRAINTS c \
     JOIN ALL_CONS_COLUMNS cc \
       ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME \
     LEFT JOIN ALL_CONSTRAINTS r \
       ON r.OWNER = c.R_OWNER AND r.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME \
     LEFT JOIN ALL_CONS_COLUMNS rc \
       ON rc.OWNER = r.OWNER AND rc.CONSTRAINT_NAME = r.CONSTRAINT_NAME \
      AND rc.POSITION = cc.POSITION \
     WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 AND c.CONSTRAINT_TYPE IN ('P', 'R', 'U') \
       AND (c.CONSTRAINT_TYPE <> 'U' \
            OR (c.STATUS = 'ENABLED' AND c.VALIDATED = 'VALIDATED' \
                AND c.DEFERRABLE = 'NOT DEFERRABLE')) \
     UNION ALL \
     SELECT 'I', i.INDEX_NAME, i.UNIQUENESS, ic.COLUMN_NAME, i.INDEX_TYPE, \
            NULL, NULL, NULL, ic.COLUMN_POSITION \
     FROM ALL_INDEXES i \
     JOIN ALL_IND_COLUMNS ic ON ic.INDEX_OWNER = i.OWNER AND ic.INDEX_NAME = i.INDEX_NAME \
     WHERE i.TABLE_OWNER = :3 AND i.TABLE_NAME = :4 \
     UNION ALL \
     SELECT 'O', OBJECT_TYPE, NULL, NULL, NULL, NULL, NULL, NULL, 0 \
     FROM ALL_OBJECTS \
     WHERE OWNER = :5 AND OBJECT_NAME = :6 \
       AND OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW') \
     UNION ALL \
     SELECT 'T', COMMENTS, NULL, NULL, NULL, NULL, NULL, NULL, 0 \
     FROM ALL_TAB_COMMENTS \
     WHERE OWNER = :7 AND TABLE_NAME = :8 AND COMMENTS IS NOT NULL \
     ORDER BY 1, 2, 9";

const ALL_REFERENCING_SQL: &str = "SELECT DISTINCT c.OWNER, c.TABLE_NAME \
     FROM ALL_CONSTRAINTS c \
     JOIN ALL_CONSTRAINTS r \
       ON r.OWNER = c.R_OWNER AND r.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME \
     WHERE c.CONSTRAINT_TYPE = 'R' \
       AND r.OWNER = :1 AND r.TABLE_NAME = :2 \
     ORDER BY 1, 2";

const USER_TABLES_SQL: &str = "SELECT TABLE_NAME, 'T', NUM_ROWS, PARTITIONED FROM USER_TABLES \
     WHERE NESTED = 'NO' AND SECONDARY = 'N' AND DROPPED = 'NO' \
     UNION ALL \
     SELECT VIEW_NAME, 'V', NULL, 'NO' FROM USER_VIEWS \
     UNION ALL \
     SELECT MVIEW_NAME, 'M', NULL, 'NO' FROM USER_MVIEWS \
     ORDER BY 1";

const ALL_TABLES_SQL: &str = "SELECT TABLE_NAME, 'T', NUM_ROWS, PARTITIONED FROM ALL_TABLES \
     WHERE OWNER = :1 AND NESTED = 'NO' AND SECONDARY = 'N' AND DROPPED = 'NO' \
     UNION ALL \
     SELECT VIEW_NAME, 'V', NULL, 'NO' FROM ALL_VIEWS WHERE OWNER = :2 \
     UNION ALL \
     SELECT MVIEW_NAME, 'M', NULL, 'NO' FROM ALL_MVIEWS WHERE OWNER = :3 \
     ORDER BY 1";

/// Optimizer row count of one table (-1: never analyzed, or not a table).
const USER_NUM_ROWS_SQL: &str =
    "SELECT NVL(MAX(NUM_ROWS), -1) FROM USER_TABLES WHERE TABLE_NAME = :1";

const ALL_NUM_ROWS_SQL: &str = "SELECT NVL(MAX(NUM_ROWS), -1) FROM ALL_TABLES \
     WHERE OWNER = :1 AND TABLE_NAME = :2";

// Bulk catalog queries of the schema cache: a USER_* form for the login user's own
// schema and an ALL_* form for the others, `{owners}` being a list of binds.

const USER_BULK_OBJECTS_SQL: &str = "SELECT USER, OBJECT_NAME, OBJECT_TYPE, \
            TO_CHAR(LAST_DDL_TIME, 'YYYYMMDDHH24MISS') \
     FROM USER_OBJECTS \
     WHERE OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW') \
       AND SECONDARY = 'N' AND OBJECT_NAME NOT LIKE 'BIN$%' \
     ORDER BY OBJECT_NAME, OBJECT_TYPE";

const ALL_BULK_OBJECTS_SQL: &str = "SELECT OWNER, OBJECT_NAME, OBJECT_TYPE, \
            TO_CHAR(LAST_DDL_TIME, 'YYYYMMDDHH24MISS') \
     FROM ALL_OBJECTS \
     WHERE OWNER IN ({owners}) \
       AND OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW') \
       AND SECONDARY = 'N' AND OBJECT_NAME NOT LIKE 'BIN$%' \
     ORDER BY OWNER, OBJECT_NAME, OBJECT_TYPE";

const USER_BULK_COLUMNS_SQL: &str = "SELECT USER, TABLE_NAME, COLUMN_NAME, DATA_TYPE \
     FROM USER_TAB_COLUMNS ORDER BY TABLE_NAME, COLUMN_ID";

const ALL_BULK_COLUMNS_SQL: &str = "SELECT OWNER, TABLE_NAME, COLUMN_NAME, DATA_TYPE \
     FROM ALL_TAB_COLUMNS WHERE OWNER IN ({owners}) \
     ORDER BY OWNER, TABLE_NAME, COLUMN_ID";

const USER_BULK_PK_SQL: &str = "SELECT USER, cc.TABLE_NAME, cc.COLUMN_NAME \
     FROM USER_CONSTRAINTS k \
     JOIN USER_CONS_COLUMNS cc \
       ON cc.OWNER = k.OWNER AND cc.CONSTRAINT_NAME = k.CONSTRAINT_NAME \
     WHERE k.CONSTRAINT_TYPE = 'P'";

const ALL_BULK_PK_SQL: &str = "SELECT cc.OWNER, cc.TABLE_NAME, cc.COLUMN_NAME \
     FROM ALL_CONSTRAINTS k \
     JOIN ALL_CONS_COLUMNS cc \
       ON cc.OWNER = k.OWNER AND cc.CONSTRAINT_NAME = k.CONSTRAINT_NAME \
     WHERE k.CONSTRAINT_TYPE = 'P' AND k.OWNER IN ({owners})";

const NLS_ISO_SESSION: &str = "ALTER SESSION SET \
     NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' \
     NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6' \
     NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM'";

async fn query_schema_and_user(conn: &Connection) -> DbResult<(String, String)> {
    let res = conn
        .query(
            "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'), SYS_CONTEXT('USERENV', 'SESSION_USER') FROM DUAL",
            &[],
        )
        .await
        .map_err(map_err)?;
    let row = res
        .rows
        .first()
        .ok_or_else(|| DbError::Internal("CURRENT_SCHEMA unavailable".into()))?;
    let get = |i: usize| row.get(i).and_then(Value::as_str).map(ToString::to_string);
    match (get(0), get(1)) {
        (Some(schema), Some(user)) => Ok((schema, user)),
        _ => Err(DbError::Internal("CURRENT_SCHEMA unavailable".into())),
    }
}

async fn query_current_schema(conn: &Connection) -> DbResult<String> {
    let res = conn
        .query(
            "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL",
            &[],
        )
        .await
        .map_err(map_err)?;
    res.rows
        .first()
        .and_then(|r| r.get(0))
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .ok_or_else(|| DbError::Internal("CURRENT_SCHEMA unavailable".into()))
}

/// Appended to errors after which the session's connection is closed.
const SESSION_RESET_HINT: &str = " (the Oracle session was reset: it reconnects on the next \
     action, and uncommitted changes in it were rolled back)";

fn map_err(err: oracle_rs::Error) -> DbError {
    let mut message = err.to_string();
    if err.breaks_connection() {
        message.push_str(SESSION_RESET_HINT);
    }
    DbError::QueryFailed {
        message,
        line: None,
        col: None,
        detail: None,
    }
}

/// Like [`map_err`], but first marks `conn` closed when the error leaves its
/// protocol stream out of step (unread packets of a cut-off response, a dropped
/// socket), so the session reconnects instead of reading the wrong responses.
fn conn_err(conn: &Connection) -> impl Fn(oracle_rs::Error) -> DbError + '_ {
    move |err: oracle_rs::Error| {
        if err.breaks_connection() {
            conn.mark_closed();
        }
        map_err(err)
    }
}

/// Per-session transaction + cursor bookkeeping.
#[derive(Default)]
struct SessionTracker {
    pending: bool,
    pending_statements: u32,
    /// Number of server-side cursors opened on the current connection.
    opened_cursors: usize,
    /// `ALTER SESSION …` statements to replay after a reconnect.
    session_setup: Vec<String>,
}

impl SessionTracker {
    /// Enough cursors were opened to warrant a fresh connection, and no
    /// transaction is pending that the reconnect would discard.
    fn needs_recycle(&self) -> bool {
        !self.pending && self.opened_cursors >= CURSOR_RECYCLE_THRESHOLD
    }
}

pub struct OracleSession {
    /// Held (read) for the duration of every operation; a recycle takes the write
    /// lock, so it waits for in-flight work and never swaps a busy connection.
    conn: RwLock<Arc<Connection>>,
    config: ConnectionConfig,
    read_only: bool,
    auto_commit: AtomicBool,
    /// Between `begin_transaction` and `commit` / `rollback`: auto-commit is paused.
    explicit_tx: AtomicBool,
    tx: Mutex<SessionTracker>,
    current_schema: Mutex<String>,
    /// Login user: its own objects are read through the cheaper USER_* views.
    session_user: String,
    structure_cache: StructureCache,
    /// Side connection for exact counts (opened lazily, reused, dropped on timeout
    /// or error) and the number of COUNT texts it ran (cursor-leak recycle).
    count_conn: tokio::sync::Mutex<Option<(Connection, usize)>>,
}

/// What a statement does to the transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StmtKind {
    Query,
    /// `SELECT … FOR UPDATE` takes row locks: a transaction is open until COMMIT.
    QueryForUpdate,
    Dml,
    /// DDL commits implicitly (before and after) in Oracle.
    Ddl,
    PlSql,
    Commit,
    Rollback,
    AlterSession,
    Other,
}

/// Skips leading whitespace and `--` / `/* */` comments (oracle-rs classifies a
/// statement by its first word, so a leading comment would turn a SELECT into DML).
fn strip_leading_comments(sql: &str) -> &str {
    let mut s = sql.trim_start();
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest.find('\n').map_or("", |p| &rest[p + 1..]).trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest.find("*/").map_or("", |p| &rest[p + 2..]).trim_start();
        } else {
            return s;
        }
    }
}

/// Normalizes a statement for the server and classifies it.
fn prepare_statement(sql: &str) -> (String, StmtKind) {
    let body = strip_leading_comments(sql).trim_end();
    let plsql = is_oracle_plsql_block(body);
    // A trailing `;` is a client terminator for SQL (ORA-00911 if sent), but part
    // of the code for PL/SQL blocks (`… END;`).
    let text = if plsql {
        body.to_string()
    } else {
        body.trim_end_matches(';').trim_end().to_string()
    };
    let upper = text.to_ascii_uppercase();
    let mut words = upper
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty());
    let first = words.next().unwrap_or("");
    let second = words.next().unwrap_or("");
    let kind = if plsql {
        // CREATE PROCEDURE / PACKAGE … is DDL (implicit commit); anonymous blocks may
        // change data.
        if first == "CREATE" {
            StmtKind::Ddl
        } else {
            StmtKind::PlSql
        }
    } else {
        match first {
            "SELECT" | "WITH" if upper.contains("FOR UPDATE") => StmtKind::QueryForUpdate,
            "SELECT" | "WITH" => StmtKind::Query,
            "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "LOCK" => StmtKind::Dml,
            "CREATE" | "ALTER" if second == "SESSION" => StmtKind::AlterSession,
            "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "RENAME" | "GRANT" | "REVOKE"
            | "COMMENT" | "ANALYZE" | "AUDIT" | "NOAUDIT" | "PURGE" | "FLASHBACK" => StmtKind::Ddl,
            "CALL" | "EXEC" | "EXECUTE" => StmtKind::PlSql,
            "COMMIT" => StmtKind::Commit,
            // `ROLLBACK TO [SAVEPOINT] x` keeps the transaction open.
            "ROLLBACK" if !upper.contains(" TO ") => StmtKind::Rollback,
            _ => StmtKind::Other,
        }
    };
    (text, kind)
}

fn column_meta(col: &ColumnInfo) -> ColumnMeta {
    ColumnMeta {
        name: col.name.clone(),
        data_type: oracle_type_name(col),
        nullable: col.nullable,
        is_primary_key: false,
        fk_ref_table: None,
        fk_ref_column: None,
        comment: None,
    }
}

fn oracle_type_name(col: &ColumnInfo) -> String {
    match col.oracle_type {
        OracleType::Varchar => "VARCHAR2",
        OracleType::Char => "CHAR",
        OracleType::Number => "NUMBER",
        OracleType::BinaryInteger => "BINARY_INTEGER",
        OracleType::BinaryFloat => "BINARY_FLOAT",
        OracleType::BinaryDouble => "BINARY_DOUBLE",
        OracleType::Date => "DATE",
        OracleType::Timestamp => "TIMESTAMP",
        OracleType::TimestampTz => "TIMESTAMP WITH TIME ZONE",
        OracleType::TimestampLtz => "TIMESTAMP WITH LOCAL TIME ZONE",
        OracleType::Raw => "RAW",
        OracleType::Clob => "CLOB",
        OracleType::Blob => "BLOB",
        OracleType::Json => "JSON",
        OracleType::Rowid | OracleType::Urowid => "ROWID",
        OracleType::Boolean => "BOOLEAN",
        OracleType::Vector => "VECTOR",
        _ => "OTHER",
    }
    .to_string()
}

fn pad2(v: u8) -> String {
    format!("{v:02}")
}

/// Converts an owned Oracle value, moving strings / bytes instead of cloning them.
/// `grid` turns large text / binary into previews without copying the whole value.
fn into_db_value(val: Value, col: &ColumnInfo, grid: bool) -> DbValue {
    match val {
        Value::String(s) if grid => DbValue::text_for_grid(&s),
        Value::String(s) => DbValue::Text(s),
        Value::Bytes(b) if grid => DbValue::bytes_for_grid(&b),
        Value::Bytes(b) => DbValue::bytes(&b),
        Value::Json(j) if !grid => DbValue::Json(j.to_string()),
        Value::Lob(LobValue::Inline(b)) if !grid && is_binary_lob(col) => DbValue::bytes(&b),
        Value::Lob(LobValue::Inline(b)) if !grid => {
            DbValue::Text(String::from_utf8_lossy(&b).into_owned())
        }
        Value::Vector(v) if !grid => DbValue::Text(format!("{v:?}")),
        Value::Collection(c) if !grid => DbValue::Text(format!("{c:?}")),
        other => to_db_value(&other, col),
    }
}

/// Converts an Oracle value to a grid value (large text / binary as previews).
fn to_db_value(val: &Value, col: &ColumnInfo) -> DbValue {
    match val {
        Value::Null => DbValue::Null,
        Value::String(s) => DbValue::text_for_grid(s),
        Value::Bytes(b) => DbValue::bytes_for_grid(b),
        Value::Integer(i) => DbValue::int64(*i),
        Value::Float(f) => DbValue::Float64(*f),
        Value::Number(n) => {
            let s = n.as_str();
            if !s.contains(['.', 'e', 'E']) && s.parse::<i64>().is_ok() {
                DbValue::Int64(s.to_string())
            } else {
                DbValue::Decimal(s.to_string())
            }
        }
        // Oracle DATE carries a time of day.
        Value::Date(d) => DbValue::Timestamp(format!(
            "{:04}-{}-{} {}:{}:{}",
            d.year,
            pad2(d.month),
            pad2(d.day),
            pad2(d.hour),
            pad2(d.minute),
            pad2(d.second)
        )),
        Value::Timestamp(t) => {
            let mut s = format!(
                "{:04}-{}-{} {}:{}:{}",
                t.year,
                pad2(t.month),
                pad2(t.day),
                pad2(t.hour),
                pad2(t.minute),
                pad2(t.second)
            );
            if t.microsecond > 0 {
                s.push_str(&format!(".{:06}", t.microsecond));
            }
            if t.has_timezone() {
                let sign = if t.tz_hour_offset < 0 || t.tz_minute_offset < 0 {
                    '-'
                } else {
                    '+'
                };
                s.push_str(&format!(
                    " {sign}{:02}:{:02}",
                    t.tz_hour_offset.unsigned_abs(),
                    t.tz_minute_offset.unsigned_abs()
                ));
            }
            DbValue::Timestamp(s)
        }
        Value::RowId(r) => DbValue::Text(format!("{r}")),
        Value::Boolean(b) => DbValue::Bool(*b),
        Value::Json(j) => DbValue::Json(j.to_string()).into_grid_preview(),
        Value::Lob(lob) => lob_to_db_value(lob, col),
        Value::Vector(v) => DbValue::Text(format!("{v:?}")).into_grid_preview(),
        Value::Cursor(_) => DbValue::Text("(REF CURSOR)".into()),
        Value::Collection(c) => DbValue::Text(format!("{c:?}")).into_grid_preview(),
    }
}

fn is_binary_lob(col: &ColumnInfo) -> bool {
    matches!(col.oracle_type, OracleType::Blob | OracleType::Bfile)
}

fn lob_to_db_value(lob: &LobValue, col: &ColumnInfo) -> DbValue {
    match lob {
        LobValue::Null => DbValue::Null,
        LobValue::Empty if is_binary_lob(col) => DbValue::bytes(&[]),
        LobValue::Empty => DbValue::Text(String::new()),
        LobValue::Inline(bytes) if is_binary_lob(col) => DbValue::bytes_for_grid(bytes),
        LobValue::Inline(bytes) => DbValue::text_for_grid(&String::from_utf8_lossy(bytes)),
        // Not fetched inline: shown as a preview; Cell Inspector reads the full value.
        LobValue::Locator(_) => DbValue::Truncated {
            kind: if is_binary_lob(col) {
                TruncatedKind::Bytes
            } else {
                TruncatedKind::Text
            },
            preview: format!("({}) — open in Cell Inspector", oracle_type_name(col)),
            total_bytes: 0,
        },
    }
}

/// Builds `VARCHAR2(100)`, `NUMBER(10,2)`, … from ALL_TAB_COLUMNS fields.
fn format_column_type(
    data_type: &str,
    char_length: Option<i64>,
    data_length: Option<i64>,
    precision: Option<i64>,
    scale: Option<i64>,
) -> String {
    match data_type {
        "VARCHAR2" | "NVARCHAR2" | "CHAR" | "NCHAR" => {
            let len = char_length.filter(|l| *l > 0).or(data_length);
            len.map_or(data_type.to_string(), |l| format!("{data_type}({l})"))
        }
        "RAW" => data_length.map_or(data_type.to_string(), |l| format!("RAW({l})")),
        "NUMBER" => match (precision, scale) {
            (Some(p), Some(s)) if s > 0 => format!("NUMBER({p},{s})"),
            (Some(p), _) => format!("NUMBER({p})"),
            (None, Some(0)) => "INTEGER".into(),
            _ => "NUMBER".into(),
        },
        other => other.to_string(),
    }
}

fn str_at(row: &Row, idx: usize) -> String {
    row.get(idx)
        .map(|v| match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => {
                to_db_value(other, &ColumnInfo::new("", OracleType::Varchar)).to_display_string()
            }
        })
        .unwrap_or_default()
}

fn opt_str_at(row: &Row, idx: usize) -> Option<String> {
    Some(str_at(row, idx)).filter(|s| !s.is_empty())
}

fn int_at(row: &Row, idx: usize) -> Option<i64> {
    match row.get(idx)? {
        Value::Integer(i) => Some(*i),
        Value::Float(f) => Some(*f as i64),
        Value::Number(n) => n.as_str().parse::<f64>().ok().map(|f| f as i64),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn param(s: &str) -> Value {
    Value::String(s.to_string())
}

/// Fills the `{owners}` placeholder of a bulk catalog query with `count` binds.
fn with_owner_binds(sql: &str, count: usize) -> String {
    let binds: Vec<String> = (1..=count).map(|i| format!(":{i}")).collect();
    sql.replace("{owners}", &binds.join(", "))
}

/// Kind and `LAST_DDL_TIME` fingerprint per `(owner, name)`.
type CatalogObjects = BTreeMap<(String, String), (TableKind, String)>;

/// Builds [`CatalogObjects`] from rows of
/// `(owner, name, object type, last DDL time)`. The TABLE and MATERIALIZED VIEW
/// objects of a materialized view become one entry.
fn merge_catalog_objects(
    rows: impl IntoIterator<Item = (String, String, String, String)>,
) -> CatalogObjects {
    let mut objects: CatalogObjects = BTreeMap::new();
    for (owner, name, object_type, last_ddl) in rows {
        let kind = match object_type.as_str() {
            "MATERIALIZED VIEW" => TableKind::MaterializedView,
            "VIEW" => TableKind::View,
            _ => TableKind::Table,
        };
        let entry = objects
            .entry((owner, name))
            .or_insert_with(|| (kind, String::new()));
        if kind == TableKind::MaterializedView {
            entry.0 = kind;
        }
        entry.1.push_str(&last_ddl);
    }
    objects
}

struct FetchedRows {
    columns: Vec<ColumnInfo>,
    rows: Vec<Row>,
    has_more: bool,
}

/// Runs a query, then pulls further rows in large batches until `max_rows + 1`
/// rows are known (or the cursor is exhausted). Cancellation is honoured between
/// round-trips — never mid-request, which would desynchronise the protocol.
async fn fetch_rows(
    conn: &Connection,
    sql: &str,
    params: &[Value],
    max_rows: Option<usize>,
    cancel: Option<&CancellationToken>,
) -> DbResult<FetchedRows> {
    // `max_rows + 1` rows (the has-more probe) in the execute round-trip itself:
    // a 100-row grid page no longer needs a second round-trip for its sentinel row.
    let prefetch = max_rows.map_or(FETCH_BATCH, |m| m.saturating_add(1).min(FETCH_BATCH));
    let first = conn
        .query_with_prefetch(sql, params, prefetch as u32)
        .await
        .map_err(conn_err(conn))?;
    let columns = first.columns;
    let mut rows = first.rows;
    let mut server_more = first.has_more_rows;
    let cursor_id = first.cursor_id;

    while server_more {
        if max_rows.is_some_and(|m| rows.len() > m) {
            break;
        }
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(DbError::Cancelled);
        }
        let want = max_rows.map_or(FETCH_BATCH, |m| (m + 1 - rows.len()).clamp(1, FETCH_BATCH));
        let more = conn
            .fetch_more(cursor_id, &columns, want as u32)
            .await
            .map_err(conn_err(conn))?;
        server_more = more.has_more_rows && !more.rows.is_empty();
        rows.extend(more.rows);
    }

    let mut has_more = server_more;
    if let Some(m) = max_rows {
        if rows.len() > m {
            rows.truncate(m);
            has_more = true;
        }
    }
    Ok(FetchedRows {
        columns,
        rows,
        has_more,
    })
}

impl OracleSession {
    /// Whether each statement is committed right after it ran.
    fn commits_each(&self) -> bool {
        self.auto_commit.load(Ordering::Relaxed) && !self.explicit_tx.load(Ordering::Relaxed)
    }

    fn resolve_schema(&self, schema: Option<&str>) -> String {
        schema
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                self.current_schema
                    .lock()
                    .map(|s| s.clone())
                    .unwrap_or_default()
            })
    }

    fn note_cursor(&self) {
        if let Ok(mut t) = self.tx.lock() {
            t.opened_cursors = t.opened_cursors.saturating_add(1);
        }
    }

    async fn fetch_session_rows(
        &self,
        conn: &Connection,
        sql: &str,
        params: &[Value],
        max_rows: Option<usize>,
        cancel: Option<&CancellationToken>,
    ) -> DbResult<FetchedRows> {
        self.note_cursor();
        fetch_rows(conn, sql, params, max_rows, cancel).await
    }

    fn mark_pending(&self, statements: u32) {
        if let Ok(mut t) = self.tx.lock() {
            t.pending = true;
            t.pending_statements = t.pending_statements.saturating_add(statements);
        }
    }

    fn clear_pending(&self) {
        if let Ok(mut t) = self.tx.lock() {
            t.pending = false;
            t.pending_statements = 0;
        }
    }

    /// The session's connection, reconnected first when it was closed: by an
    /// error that left its protocol stream out of step, or a dropped socket.
    async fn live_conn(&self) -> DbResult<RwLockReadGuard<'_, Arc<Connection>>> {
        {
            let guard = self.conn.read().await;
            if !guard.is_closed() {
                return Ok(guard);
            }
        }
        self.reconnect(true).await?;
        Ok(self.conn.read().await)
    }

    /// Reconnects when the connection was closed (see [`Self::live_conn`]), or
    /// once too many cursors have been opened server-side, but then only while
    /// no transaction is pending (a reconnect would discard it).
    async fn maybe_recycle(&self) -> DbResult<()> {
        let broken = self.conn.read().await.is_closed();
        if !broken {
            let t = self
                .tx
                .lock()
                .map_err(|e| DbError::Internal(e.to_string()))?;
            if !t.needs_recycle() {
                return Ok(());
            }
        }
        self.reconnect(broken).await
    }

    /// Replaces the connection with a fresh one, replaying the user's
    /// `ALTER SESSION` statements. `broken`: the current connection is closed
    /// (its server session, and any uncommitted work, is gone with it).
    async fn reconnect(&self, broken: bool) -> DbResult<()> {
        let setup = self
            .tx
            .lock()
            .map_err(|e| DbError::Internal(e.to_string()))?
            .session_setup
            .clone();
        let fresh = open_connection(&self.config).await?;
        for stmt in &setup {
            // Best effort: restore CURRENT_SCHEMA / NLS settings the user changed.
            let _ = fresh.execute(stmt, &[]).await;
        }
        let old = {
            // Waits for in-flight statements, which may have changed the state this
            // reconnect was decided on (opening `fresh` takes a full login): check
            // again now that nothing else can run.
            let mut guard = self.conn.write().await;
            let still_needed = if broken {
                guard.is_closed()
            } else {
                self.tx.lock().is_ok_and(|t| t.needs_recycle())
            };
            if !still_needed {
                // A concurrent call already reconnected, or a transaction started
                // meanwhile and swapping the connection would discard it.
                drop(guard);
                let _ = fresh.close().await;
                return Ok(());
            }
            let late_setup = self.tx.lock().map_or_else(
                |_| Vec::new(),
                |t| t.session_setup.iter().skip(setup.len()).cloned().collect(),
            );
            for stmt in &late_setup {
                let _ = fresh.execute(stmt, &[]).await;
            }
            if let Ok(mut t) = self.tx.lock() {
                t.opened_cursors = 0;
                if broken {
                    t.pending = false;
                    t.pending_statements = 0;
                }
            }
            std::mem::replace(&mut *guard, Arc::new(fresh))
        };
        // Logging off frees every cursor the old session still held.
        let _ = old.close().await;
        Ok(())
    }

    async fn cached_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let owner = self.resolve_schema(schema);
        if let Some(hit) = self.structure_cache.get(&owner, table) {
            return Ok(hit);
        }
        let structure = self.get_table_structure(Some(&owner), table).await?;
        self.structure_cache.put(&owner, table, &structure);
        Ok(structure)
    }

    /// Reads a LOB locator fully (Cell Inspector / DDL).
    async fn read_lob_value(
        &self,
        conn: &Connection,
        val: &Value,
        col: &ColumnInfo,
    ) -> DbResult<DbValue> {
        if let Value::Lob(LobValue::Locator(loc)) = val {
            return if is_binary_lob(col) {
                let bytes = conn.read_blob(loc).await.map_err(conn_err(conn))?;
                Ok(DbValue::bytes(&bytes))
            } else {
                let text = conn.read_clob(loc).await.map_err(conn_err(conn))?;
                Ok(DbValue::Text(text))
            };
        }
        Ok(match to_db_value(val, col) {
            DbValue::Truncated { .. } => match val {
                Value::String(s) => DbValue::Text(s.clone()),
                Value::Bytes(b) => DbValue::bytes(b),
                Value::Json(j) => DbValue::Json(j.to_string()),
                Value::Lob(LobValue::Inline(b)) if is_binary_lob(col) => DbValue::bytes(b),
                Value::Lob(LobValue::Inline(b)) => {
                    DbValue::Text(String::from_utf8_lossy(b).into_owned())
                }
                _ => DbValue::Null,
            },
            other => other,
        })
    }

    async fn run_statement(
        &self,
        sql: &str,
        cancel: &CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<QueryResult> {
        let start = Instant::now();
        let (text, kind) = prepare_statement(sql);
        if text.is_empty() {
            return Ok(empty_query_result());
        }
        let conn = self.live_conn().await?;

        let message = match kind {
            StmtKind::Query | StmtKind::QueryForUpdate => {
                let fetched = self
                    .fetch_session_rows(
                        &conn,
                        &text,
                        &[],
                        limits.max_rows.map(|m| m as usize),
                        Some(cancel),
                    )
                    .await?;
                if kind == StmtKind::QueryForUpdate && !self.commits_each() {
                    self.mark_pending(1);
                }
                let rows = self
                    .convert_rows(&conn, fetched.rows, &fetched.columns, limits.full_values)
                    .await?;
                return Ok(QueryResult {
                    columns: fetched.columns.iter().map(column_meta).collect(),
                    rows,
                    rows_affected: None,
                    total_rows: None,
                    total_rows_estimated: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    has_more: fetched.has_more,
                    message: None,
                    result_id: None,
                    row_identity_mode: None,
                    row_identity_columns: vec![],
                    row_locators: None,
                    metadata_warning: None,
                });
            }
            StmtKind::Commit => {
                self.note_cursor();
                conn.commit().await.map_err(conn_err(&conn))?;
                self.clear_pending();
                "Commit complete".to_string()
            }
            StmtKind::Rollback => {
                self.note_cursor();
                conn.rollback().await.map_err(conn_err(&conn))?;
                self.clear_pending();
                "Rollback complete".to_string()
            }
            _ => {
                self.note_cursor();
                let res = conn.execute(&text, &[]).await.map_err(conn_err(&conn))?;
                let affected = res.rows_affected;
                match kind {
                    StmtKind::Ddl => {
                        // DDL commits implicitly, including earlier pending DML.
                        self.clear_pending();
                        self.structure_cache.clear();
                    }
                    StmtKind::AlterSession => {
                        if let Ok(mut t) = self.tx.lock() {
                            t.session_setup.push(text.clone());
                        }
                        if text.to_ascii_uppercase().contains("CURRENT_SCHEMA") {
                            self.note_cursor();
                            if let Ok(schema) = query_current_schema(&conn).await {
                                if let Ok(mut cur) = self.current_schema.lock() {
                                    *cur = schema;
                                }
                            }
                        }
                    }
                    _ if self.commits_each() => {
                        self.note_cursor();
                        conn.commit().await.map_err(conn_err(&conn))?;
                    }
                    _ => self.mark_pending(1),
                }
                match kind {
                    StmtKind::Dml => format!("{affected} row(s) affected"),
                    StmtKind::Ddl | StmtKind::AlterSession => "Statement executed".into(),
                    _ => "PL/SQL procedure successfully completed".into(),
                }
            }
        };

        let affected = if matches!(kind, StmtKind::Dml) {
            message
                .split_whitespace()
                .next()
                .and_then(|n| n.parse::<u64>().ok())
        } else {
            None
        };
        Ok(QueryResult {
            columns: vec![],
            rows: vec![],
            rows_affected: affected.or(Some(0)),
            total_rows: None,
            total_rows_estimated: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            has_more: false,
            message: Some(message),
            result_id: None,
            row_identity_mode: None,
            row_identity_columns: vec![],
            row_locators: None,
            metadata_warning: None,
        })
    }

    /// Consumes fetched rows (no raw + converted copies kept side by side). With
    /// `full_values` (export) LOB locators are read in full instead of becoming
    /// "open in Cell Inspector" placeholders.
    async fn convert_rows(
        &self,
        conn: &Connection,
        rows: Vec<Row>,
        columns: &[ColumnInfo],
        full_values: bool,
    ) -> DbResult<Vec<Vec<DbValue>>> {
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let mut vals = Vec::with_capacity(columns.len());
            for (v, c) in row.into_values().into_iter().zip(columns) {
                vals.push(match v {
                    Value::Lob(LobValue::Locator(_)) if full_values => {
                        self.read_lob_value(conn, &v, c).await?
                    }
                    other => into_db_value(other, c, !full_values),
                });
            }
            out.push(vals);
        }
        Ok(out)
    }

    /// A grid page with bind variables, or — if binding fails — the literal
    /// form of the same query (anything but a cancellation is retried).
    async fn bound_page_or_literal(
        &self,
        bound_sql: &str,
        binds: &[DbValue],
        literal_sql: &str,
        cancel: &CancellationToken,
        fetch_limit: u32,
    ) -> DbResult<QueryResult> {
        match self
            .run_bound_page(bound_sql, binds, cancel, fetch_limit as usize)
            .await
        {
            Ok(page) => Ok(page),
            Err(DbError::Cancelled) => Err(DbError::Cancelled),
            Err(_) => Ok(self
                .execute_statement(
                    literal_sql,
                    cancel.clone(),
                    FetchLimits {
                        max_rows: Some(fetch_limit),
                        ..Default::default()
                    },
                )
                .await?
                .pop()
                .unwrap_or_else(empty_query_result)),
        }
    }

    /// Grid page with bind variables for OFFSET / FETCH and simple keyset values,
    /// so all pages of a table share one SQL text (soft parse, cached cursor) and
    /// paging no longer pushes the session towards the cursor-recycle reconnect.
    async fn run_bound_page(
        &self,
        sql: &str,
        binds: &[DbValue],
        cancel: &CancellationToken,
        max_rows: usize,
    ) -> DbResult<QueryResult> {
        let start = Instant::now();
        let params: Vec<Value> = binds
            .iter()
            .map(|b| match b {
                DbValue::Int64(s) => s
                    .parse::<i64>()
                    .map(Value::Integer)
                    .unwrap_or_else(|_| Value::String(s.clone())),
                DbValue::Text(s) | DbValue::Uuid(s) => Value::String(s.clone()),
                _ => Value::Null,
            })
            .collect();
        let conn = self.live_conn().await?;
        let fetched = self
            .fetch_session_rows(&conn, sql, &params, Some(max_rows), Some(cancel))
            .await?;
        let rows = self
            .convert_rows(&conn, fetched.rows, &fetched.columns, false)
            .await?;
        Ok(QueryResult {
            columns: fetched.columns.iter().map(column_meta).collect(),
            rows,
            rows_affected: None,
            total_rows: None,
            total_rows_estimated: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            has_more: fetched.has_more,
            message: None,
            result_id: None,
            row_identity_mode: None,
            row_identity_columns: vec![],
            row_locators: None,
            metadata_warning: None,
        })
    }

    /// Schemas covered by the schema cache: the visible ones, else the current schema.
    fn cache_owners(&self, schemas: &[String]) -> Vec<String> {
        if schemas.is_empty() {
            vec![self.resolve_schema(None)]
        } else {
            schemas.to_vec()
        }
    }

    /// Runs a bulk catalog query for `owners`: `user_sql` for the login user's own
    /// schema, `all_sql` (with its `{owners}` placeholder) for the others.
    async fn catalog_rows(
        &self,
        owners: &[String],
        user_sql: &str,
        all_sql: &str,
    ) -> DbResult<Vec<Row>> {
        self.maybe_recycle().await?;
        let conn = self.live_conn().await?;
        let mut rows = Vec::new();
        if owners.contains(&self.session_user) {
            rows = self
                .fetch_session_rows(&conn, user_sql, &[], None, None)
                .await?
                .rows;
        }
        let others: Vec<&String> = owners.iter().filter(|o| **o != self.session_user).collect();
        for chunk in others.chunks(OWNERS_PER_QUERY) {
            let sql = with_owner_binds(all_sql, chunk.len());
            let binds: Vec<Value> = chunk.iter().map(|o| param(o)).collect();
            rows.extend(
                self.fetch_session_rows(&conn, &sql, &binds, None, None)
                    .await?
                    .rows,
            );
        }
        Ok(rows)
    }

    async fn catalog_objects(&self, owners: &[String]) -> DbResult<CatalogObjects> {
        let rows = self
            .catalog_rows(owners, USER_BULK_OBJECTS_SQL, ALL_BULK_OBJECTS_SQL)
            .await?;
        Ok(merge_catalog_objects(rows.iter().map(|r| {
            (str_at(r, 0), str_at(r, 1), str_at(r, 2), str_at(r, 3))
        })))
    }

    /// Columns and primary keys are read separately and joined here: joining the
    /// dictionary views on the server is slow on large schemas.
    async fn bulk_columns(
        &self,
        owners: &[String],
    ) -> DbResult<Vec<(String, String, CachedColumnMeta)>> {
        let pk: HashSet<(String, String, String)> = self
            .catalog_rows(owners, USER_BULK_PK_SQL, ALL_BULK_PK_SQL)
            .await?
            .iter()
            .map(|r| (str_at(r, 0), str_at(r, 1), str_at(r, 2)))
            .collect();
        let columns = self
            .catalog_rows(owners, USER_BULK_COLUMNS_SQL, ALL_BULK_COLUMNS_SQL)
            .await?;
        Ok(columns
            .iter()
            .map(|r| {
                let key = (str_at(r, 0), str_at(r, 1), str_at(r, 2));
                let is_primary_key = pk.contains(&key);
                let (owner, table, name) = key;
                (
                    owner,
                    table,
                    CachedColumnMeta {
                        name,
                        data_type: str_at(r, 3),
                        is_primary_key,
                    },
                )
            })
            .collect())
    }
}

#[async_trait]
impl DbSession for OracleSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Oracle
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        let conn = self.live_conn().await?;
        self.note_cursor();
        conn.ping()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))
    }

    async fn server_version(&self) -> DbResult<String> {
        let conn = self.live_conn().await?;
        let info = conn.server_info().await;
        let label = if info.banner.trim().is_empty() {
            format!("Oracle {}", info.version)
        } else {
            info.banner.lines().next().unwrap_or_default().to_string()
        };
        Ok(label)
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        Ok(vec![DatabaseInfo {
            name: self
                .config
                .database
                .clone()
                .unwrap_or_else(|| "ORACLE".into()),
            size_bytes: None,
            is_default: true,
        }])
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        self.maybe_recycle().await?;
        // `fetch_rows`, not one `query`: a single execute round-trip returns
        // only its prefetch (100 rows), which cut longer schema lists off.
        // ORACLE_MAINTAINED (12c+) hides SYS, SYSTEM, XDB, … ; fall back on 11g.
        let rows = {
            let conn = self.live_conn().await?;
            self.fetch_session_rows(
                &conn,
                "SELECT USERNAME FROM ALL_USERS WHERE ORACLE_MAINTAINED = 'N' ORDER BY USERNAME",
                &[],
                None,
                None,
            )
            .await
        };
        let rows = match rows {
            Ok(fetched) => fetched.rows,
            Err(_) => {
                // The failed query may have closed the connection (`live_conn`
                // then reconnects).
                let conn = self.live_conn().await?;
                self.fetch_session_rows(
                    &conn,
                    "SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME",
                    &[],
                    None,
                    None,
                )
                .await?
                .rows
            }
        };
        let current = self.resolve_schema(None);
        let mut names: Vec<String> = rows.iter().map(|r| str_at(r, 0)).collect();
        // Current schema first: the tree preloads and expands the first schema.
        names.retain(|n| n != &current);
        names.insert(0, current);
        Ok(names
            .into_iter()
            .map(|name| SchemaInfo {
                name,
                database: None,
            })
            .collect())
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        let fetched = if owner == self.session_user {
            self.fetch_session_rows(&conn, USER_TABLES_SQL, &[], None, None)
                .await?
        } else {
            let binds = [param(&owner), param(&owner), param(&owner)];
            self.fetch_session_rows(&conn, ALL_TABLES_SQL, &binds, None, None)
                .await?
        };
        Ok(fetched
            .rows
            .iter()
            .map(|r| {
                let tag = str_at(r, 1);
                TableSummary {
                    schema: Some(owner.clone()),
                    name: str_at(r, 0),
                    kind: match tag.as_str() {
                        "V" => TableKind::View,
                        "M" => TableKind::MaterializedView,
                        _ => TableKind::Table,
                    },
                    row_count_estimate: int_at(r, 2).and_then(|n| u64::try_from(n).ok()),
                    comment: None,
                    is_partitioned: str_at(r, 3).eq_ignore_ascii_case("YES"),
                    partition_parent: None,
                }
            })
            .collect())
    }

    async fn list_triggers(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TriggerDef>> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        let fetched = if owner == self.session_user {
            self.fetch_session_rows(
                &conn,
                "SELECT TRIGGER_NAME, TABLE_NAME, TRIGGER_TYPE, TRIGGERING_EVENT \
                 FROM USER_TRIGGERS ORDER BY TRIGGER_NAME",
                &[],
                None,
                None,
            )
            .await?
        } else {
            self.fetch_session_rows(
                &conn,
                "SELECT TRIGGER_NAME, TABLE_NAME, TRIGGER_TYPE, TRIGGERING_EVENT \
                 FROM ALL_TRIGGERS WHERE OWNER = :1 ORDER BY TRIGGER_NAME",
                &[param(&owner)],
                None,
                None,
            )
            .await?
        };
        Ok(fetched
            .rows
            .iter()
            .map(|r| TriggerDef {
                name: str_at(r, 0),
                table_name: str_at(r, 1),
                timing: str_at(r, 2),
                event: str_at(r, 3),
                definition: None,
            })
            .collect())
    }

    async fn list_routines(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<RoutineDef>> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        let fetched = if owner == self.session_user {
            self.fetch_session_rows(
                &conn,
                "SELECT OBJECT_NAME, OBJECT_TYPE FROM USER_OBJECTS \
                 WHERE OBJECT_TYPE IN ('FUNCTION', 'PROCEDURE', 'PACKAGE') \
                 ORDER BY OBJECT_TYPE, OBJECT_NAME",
                &[],
                None,
                None,
            )
            .await?
        } else {
            self.fetch_session_rows(
                &conn,
                "SELECT OBJECT_NAME, OBJECT_TYPE FROM ALL_OBJECTS \
                 WHERE OWNER = :1 AND OBJECT_TYPE IN ('FUNCTION', 'PROCEDURE', 'PACKAGE') \
                 ORDER BY OBJECT_TYPE, OBJECT_NAME",
                &[param(&owner)],
                None,
                None,
            )
            .await?
        };
        Ok(fetched
            .rows
            .iter()
            .map(|r| RoutineDef {
                schema: Some(owner.clone()),
                name: str_at(r, 0),
                kind: str_at(r, 1),
                return_type: None,
            })
            .collect())
    }

    async fn list_sequences(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<SequenceDef>> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        let fetched = if owner == self.session_user {
            self.fetch_session_rows(
                &conn,
                "SELECT SEQUENCE_NAME, MIN_VALUE, INCREMENT_BY, LAST_NUMBER, CYCLE_FLAG \
                 FROM USER_SEQUENCES ORDER BY SEQUENCE_NAME",
                &[],
                None,
                None,
            )
            .await?
        } else {
            self.fetch_session_rows(
                &conn,
                "SELECT SEQUENCE_NAME, MIN_VALUE, INCREMENT_BY, LAST_NUMBER, CYCLE_FLAG \
                 FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER = :1 ORDER BY SEQUENCE_NAME",
                &[param(&owner)],
                None,
                None,
            )
            .await?
        };
        Ok(fetched
            .rows
            .iter()
            .map(|r| SequenceDef {
                schema: Some(owner.clone()),
                name: str_at(r, 0),
                data_type: Some("NUMBER".into()),
                start_value: opt_str_at(r, 1),
                increment_by: opt_str_at(r, 2),
                last_value: opt_str_at(r, 3),
                is_cycle: opt_str_at(r, 4).map(|s| s.eq_ignore_ascii_case("Y")),
            })
            .collect())
    }

    async fn list_types(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TypeDef>> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        let fetched = if owner == self.session_user {
            self.fetch_session_rows(
                &conn,
                "SELECT TYPE_NAME, TYPECODE FROM USER_TYPES ORDER BY TYPE_NAME",
                &[],
                None,
                None,
            )
            .await?
        } else {
            self.fetch_session_rows(
                &conn,
                "SELECT TYPE_NAME, TYPECODE FROM ALL_TYPES WHERE OWNER = :1 ORDER BY TYPE_NAME",
                &[param(&owner)],
                None,
                None,
            )
            .await?
        };
        Ok(fetched
            .rows
            .iter()
            .map(|r| TypeDef {
                schema: Some(owner.clone()),
                name: str_at(r, 0),
                kind: opt_str_at(r, 1).unwrap_or_else(|| "OBJECT".into()),
                definition: None,
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        // Own objects: USER_* views skip the privilege checks that make ALL_* slow
        // on large dictionaries. Constraints, indexes and object types come in ONE
        // round-trip.
        let own = owner == self.session_user;
        let (cols_sql, keys_sql, cols_binds, keys_binds) = if own {
            (
                USER_COLUMNS_SQL,
                USER_KEYS_SQL,
                vec![param(table)],
                vec![param(table), param(table), param(table), param(table)],
            )
        } else {
            (
                ALL_COLUMNS_SQL,
                ALL_KEYS_SQL,
                vec![param(&owner), param(table)],
                vec![
                    param(&owner),
                    param(table),
                    param(&owner),
                    param(table),
                    param(&owner),
                    param(table),
                    param(&owner),
                    param(table),
                ],
            )
        };
        let cols = self
            .fetch_session_rows(&conn, cols_sql, &cols_binds, None, None)
            .await?;
        let keys = self
            .fetch_session_rows(&conn, keys_sql, &keys_binds, None, None)
            .await?;
        drop(conn);
        let mut types: Vec<String> = Vec::new();
        let mut idx_rows: Vec<Row> = Vec::new();
        let mut cons_rows: Vec<Row> = Vec::new();
        let mut table_comment: Option<String> = None;
        for r in keys.rows {
            match str_at(&r, 0).as_str() {
                "O" => types.push(str_at(&r, 1)),
                "T" => {
                    if table_comment.is_none() {
                        table_comment = opt_str_at(&r, 1).filter(|s| !s.is_empty());
                    }
                }
                "I" => idx_rows.push(r),
                _ => cons_rows.push(r),
            }
        }
        // Not found (e.g. reached through a synonym): read-only, never a table.
        let kind = if types.iter().any(|t| t == "MATERIALIZED VIEW") {
            TableKind::MaterializedView
        } else if types.iter().any(|t| t == "TABLE") {
            TableKind::Table
        } else {
            TableKind::View
        };

        let mut pk: Option<PrimaryKeyDef> = None;
        let mut fks: BTreeMap<String, ForeignKeyDef> = BTreeMap::new();
        let mut uniques: BTreeMap<String, UniqueConstraintDef> = BTreeMap::new();
        // Key rows: KIND, NAME, TYPE, COLUMN, R_OWNER, R_TABLE, R_COLUMN, DELETE_RULE.
        for r in &cons_rows {
            let name = str_at(r, 1);
            let col = str_at(r, 3);
            match str_at(r, 2).as_str() {
                "P" => pk
                    .get_or_insert_with(|| PrimaryKeyDef {
                        name: Some(name.clone()),
                        columns: vec![],
                    })
                    .columns
                    .push(col),
                "R" => {
                    let fk = fks.entry(name.clone()).or_insert_with(|| ForeignKeyDef {
                        name,
                        columns: vec![],
                        ref_schema: opt_str_at(r, 4),
                        ref_table: str_at(r, 5),
                        ref_columns: vec![],
                        on_update: None,
                        on_delete: opt_str_at(r, 7),
                    });
                    fk.columns.push(col);
                    fk.ref_columns.push(str_at(r, 6));
                }
                _ => uniques
                    .entry(name.clone())
                    .or_insert_with(|| UniqueConstraintDef {
                        name,
                        columns: vec![],
                    })
                    .columns
                    .push(col),
            }
        }
        let pk_cols: HashSet<String> = pk
            .as_ref()
            .map(|p| p.columns.iter().cloned().collect())
            .unwrap_or_default();

        let columns = cols
            .rows
            .iter()
            .map(|r| {
                let name = str_at(r, 0);
                ColumnDef {
                    is_primary_key: pk_cols.contains(&name),
                    data_type: format_column_type(
                        &str_at(r, 1),
                        int_at(r, 2),
                        int_at(r, 3),
                        int_at(r, 4),
                        int_at(r, 5),
                    ),
                    nullable: str_at(r, 6) != "N",
                    // DATA_DEFAULT is a LONG column, which the thin driver cannot read.
                    default_value: None,
                    is_auto_increment: false,
                    comment: opt_str_at(r, 8).filter(|s| !s.is_empty()),
                    ordinal_position: int_at(r, 7).unwrap_or(0) as u32,
                    name,
                }
            })
            .collect();

        let mut indexes: BTreeMap<String, IndexDef> = BTreeMap::new();
        // Index rows: KIND, NAME, UNIQUENESS, COLUMN, INDEX_TYPE.
        for r in &idx_rows {
            let name = str_at(r, 1);
            let col = str_at(r, 3);
            let entry = indexes.entry(name.clone()).or_insert_with(|| IndexDef {
                is_primary: pk.as_ref().and_then(|p| p.name.as_deref()) == Some(&name),
                is_unique: str_at(r, 2) == "UNIQUE",
                // Function-based indexes key on hidden `SYS_NC…$` expressions.
                is_partial: opt_str_at(r, 4).is_some_and(|t| t.starts_with("FUNCTION-BASED")),
                index_type: opt_str_at(r, 4),
                columns: vec![],
                name,
            });
            if col.starts_with("SYS_NC") {
                entry.is_partial = true;
            }
            entry.columns.push(col);
        }

        // Fetch Oracle partitions & partitioning strategy when table is partitioned.
        let (partition_strategy, partitions) = if kind == TableKind::Table {
            let conn = self.live_conn().await?;
            let strategy = if own {
                self.fetch_session_rows(
                    &conn,
                    "SELECT PARTITIONING_TYPE FROM USER_PART_TABLES WHERE TABLE_NAME = :1",
                    &[param(table)],
                    Some(1),
                    None,
                )
                .await
                .ok()
            } else {
                self.fetch_session_rows(
                    &conn,
                    "SELECT PARTITIONING_TYPE FROM ALL_PART_TABLES WHERE OWNER = :1 AND TABLE_NAME = :2",
                    &[param(&owner), param(table)],
                    Some(1),
                    None,
                )
                .await
                .ok()
            }
            .and_then(|f| f.rows.first().map(|r| str_at(r, 0)))
            .filter(|s| !s.is_empty());

            let parts = if strategy.is_some() {
                let p_res = if own {
                    self.fetch_session_rows(
                        &conn,
                        "SELECT PARTITION_NAME, TABLESPACE_NAME, NUM_ROWS \
                         FROM USER_TAB_PARTITIONS WHERE TABLE_NAME = :1 \
                         ORDER BY PARTITION_POSITION",
                        &[param(table)],
                        None,
                        None,
                    )
                    .await
                    .ok()
                } else {
                    self.fetch_session_rows(
                        &conn,
                        "SELECT PARTITION_NAME, TABLESPACE_NAME, NUM_ROWS \
                         FROM ALL_TAB_PARTITIONS WHERE TABLE_OWNER = :1 AND TABLE_NAME = :2 \
                         ORDER BY PARTITION_POSITION",
                        &[param(&owner), param(table)],
                        None,
                        None,
                    )
                    .await
                    .ok()
                };
                p_res
                    .map(|f| {
                        f.rows
                            .iter()
                            .map(|r| plc_db_core::PartitionInfo {
                                schema: Some(owner.clone()),
                                name: str_at(r, 0),
                                strategy: strategy.clone(),
                                expression: opt_str_at(r, 1).map(|ts| format!("TABLESPACE {ts}")),
                                row_count_estimate: int_at(r, 2)
                                    .and_then(|n| u64::try_from(n).ok()),
                                is_table: false,
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                vec![]
            };
            (strategy, parts)
        } else {
            (None, vec![])
        };

        Ok(TableStructure {
            schema: Some(owner),
            name: table.to_string(),
            kind,
            columns,
            primary_key: pk,
            foreign_keys: fks.into_values().collect(),
            indexes: indexes.into_values().collect(),
            unique_constraints: uniques.into_values().collect(),
            triggers: vec![],
            comment: table_comment,
            // Materialized views have a ROWID too, but stay read-only.
            hidden_row_id: (kind == TableKind::Table).then_some(HiddenRowIdKind::OracleRowid),
            partition_strategy,
            partitions,
            partition_parent: None,
        })
    }

    async fn list_referencing_tables(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<Vec<TableRef>> {
        self.maybe_recycle().await?;
        let owner = self.resolve_schema(schema);
        let conn = self.live_conn().await?;
        let binds = vec![param(&owner), param(table)];
        let res = self
            .fetch_session_rows(&conn, ALL_REFERENCING_SQL, &binds, None, None)
            .await?;
        drop(conn);
        Ok(res
            .rows
            .iter()
            .map(|r| TableRef {
                schema: opt_str_at(r, 0),
                name: str_at(r, 1),
            })
            .filter(|t| !t.name.is_empty())
            .collect())
    }

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let owner = self.resolve_schema(schema);
        let kind = match object_type.to_ascii_lowercase().as_str() {
            "view" => "VIEW",
            "materialized_view" | "materializedview" => "MATERIALIZED_VIEW",
            "trigger" => "TRIGGER",
            "function" => "FUNCTION",
            "procedure" => "PROCEDURE",
            "package" => "PACKAGE",
            "index" => "INDEX",
            "sequence" => "SEQUENCE",
            "type" | "object" | "collection" => "TYPE",
            "synonym" => "SYNONYM",
            _ => "TABLE",
        };
        let mut ddl = {
            let conn = self.live_conn().await?;
            let fetched = self
                .fetch_session_rows(
                    &conn,
                    "SELECT DBMS_METADATA.GET_DDL(:1, :2, :3) FROM DUAL",
                    &[param(kind), param(name), param(&owner)],
                    Some(1),
                    None,
                )
                .await?;
            let (Some(row), Some(col)) = (fetched.rows.first(), fetched.columns.first()) else {
                return Ok("-- DDL unavailable".into());
            };
            let val = row.get(0).cloned().unwrap_or(Value::Null);
            self.read_lob_value(&conn, &val, col)
                .await?
                .to_display_string()
                .trim()
                .to_string()
        };
        if kind == "TABLE" {
            if let Ok(structure) = self.get_table_structure(Some(owner.as_str()), name).await {
                let mut comment_stmts = Vec::new();
                if let Some(comment) = structure.comment.as_deref().filter(|c| !c.is_empty()) {
                    comment_stmts.push(format!(
                        "{};",
                        build_table_comment_sql(
                            Some(owner.as_str()),
                            name,
                            Some(comment),
                            true,
                            SqlDialect::Oracle,
                        )
                    ));
                }
                for col in &structure.columns {
                    if let Some(comment) = col.comment.as_deref().filter(|c| !c.is_empty()) {
                        comment_stmts.push(format!(
                            "{};",
                            build_column_comment_sql(
                                Some(owner.as_str()),
                                name,
                                &col.name,
                                Some(comment),
                                None,
                                true,
                                SqlDialect::Oracle,
                            )
                        ));
                    }
                }
                if !comment_stmts.is_empty() {
                    if !ddl.ends_with(';') {
                        ddl.push(';');
                    }
                    ddl.push('\n');
                    ddl.push_str(&comment_stmts.join("\n"));
                }
            }
        }
        Ok(ddl)
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        self.build_schema_cache_for(database, &[]).await
    }

    async fn schema_fingerprints(
        &self,
        database: Option<&str>,
    ) -> DbResult<Option<HashMap<String, String>>> {
        self.schema_fingerprints_for(database, &[]).await
    }

    async fn build_schema_cache_for(
        &self,
        _database: Option<&str>,
        schemas: &[String],
    ) -> DbResult<SchemaCache> {
        // Bulk queries instead of one lookup per table. The object list also gives
        // the fingerprints a later refresh is compared with.
        let owners = self.cache_owners(schemas);
        let objects = self.catalog_objects(&owners).await?;
        let columns = self.bulk_columns(&owners).await?;
        let mut table_hashes = HashMap::with_capacity(objects.len());
        let mut tables = Vec::with_capacity(objects.len());
        for ((owner, name), (kind, fingerprint)) in objects {
            table_hashes.insert(format!("{owner}.{name}"), fingerprint);
            tables.push(TableSummary {
                schema: Some(owner),
                name,
                kind,
                row_count_estimate: None,
                comment: None,
                is_partitioned: false,
                partition_parent: None,
            });
        }
        Ok(SchemaCache {
            database: self.config.database.clone(),
            schemas: owners,
            tables: group_cached_tables(tables, columns),
            version: 1,
            partial: false,
            error: None,
            table_hashes,
        })
    }

    async fn schema_fingerprints_for(
        &self,
        _database: Option<&str>,
        schemas: &[String],
    ) -> DbResult<Option<HashMap<String, String>>> {
        let objects = self.catalog_objects(&self.cache_owners(schemas)).await?;
        Ok(Some(
            objects
                .into_iter()
                .map(|((owner, name), (_, fingerprint))| (format!("{owner}.{name}"), fingerprint))
                .collect(),
        ))
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        if cancel.is_cancelled() {
            return Err(DbError::Cancelled);
        }
        self.maybe_recycle().await?;
        self.run_statement(sql, &cancel, limits)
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
        let (text, kind) = prepare_statement(sql);
        if !matches!(kind, StmtKind::Query | StmtKind::QueryForUpdate) {
            return Ok(());
        }
        self.maybe_recycle().await?;
        let conn = self.live_conn().await?;
        self.note_cursor();
        let first = conn
            .query_with_prefetch(&text, &[], FETCH_BATCH as u32)
            .await
            .map_err(conn_err(&conn))?;
        if kind == StmtKind::QueryForUpdate && !self.commits_each() {
            self.mark_pending(1);
        }
        let (columns, cursor_id) = (first.columns, first.cursor_id);
        let (mut rows, mut more) = (first.rows, first.has_more_rows);
        let mut batcher = RowBatcher::new(columns.iter().map(column_meta).collect(), batch_rows);
        loop {
            for row in self.convert_rows(&conn, rows, &columns, true).await? {
                if let Some(batch) = batcher.push(row) {
                    if out.send(batch).await.is_err() {
                        return Ok(());
                    }
                }
            }
            if !more {
                break;
            }
            // Between round-trips only, like `fetch_rows`.
            if cancel.is_cancelled() {
                return Err(DbError::Cancelled);
            }
            let next = conn
                .fetch_more(cursor_id, &columns, FETCH_BATCH as u32)
                .await
                .map_err(conn_err(&conn))?;
            more = next.has_more_rows && !next.rows.is_empty();
            rows = next.rows;
        }
        if let Some(batch) = batcher.finish() {
            let _ = out.send(batch).await;
        }
        Ok(())
    }

    async fn begin_transaction(&self) -> DbResult<bool> {
        if self.tx.lock().is_ok_and(|t| t.pending) {
            return Err(open_transaction_error());
        }
        self.explicit_tx.store(true, Ordering::Relaxed);
        Ok(true)
    }

    /// Grid changesets / imports. In manual-commit mode the changes join the
    /// pending transaction (COMMIT / ROLLBACK from the UI); a failure rolls back
    /// only this batch, via a savepoint, keeping earlier pending work intact.
    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.structure_cache.clear();
        self.maybe_recycle().await?;
        let conn = self.live_conn().await?;
        let fail = conn_err(&conn);
        // Rolling back to the savepoint keeps pending work of a manual-commit
        // transaction intact when this batch fails (U2-03).
        self.note_cursor();
        conn.savepoint("PLC_BATCH").await.map_err(&fail)?;
        let mut total = 0u64;
        for (idx, stmt) in statements.iter().enumerate() {
            if cancel.is_cancelled() {
                self.note_cursor();
                let _ = conn.rollback_to_savepoint("PLC_BATCH").await;
                return Err(DbError::Cancelled);
            }
            let (text, _) = prepare_statement(&stmt.sql);
            self.note_cursor();
            match conn.execute(&text, &[]).await {
                Ok(res) => {
                    let n = res.rows_affected;
                    if let Some(expected) = stmt.expected_rows.filter(|e| *e != n) {
                        self.note_cursor();
                        let _ = conn.rollback_to_savepoint("PLC_BATCH").await;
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
                Err(err) => {
                    self.note_cursor();
                    let _ = conn.rollback_to_savepoint("PLC_BATCH").await;
                    return Err(fail(err));
                }
            }
        }
        if self.commits_each() {
            self.note_cursor();
            conn.commit().await.map_err(&fail)?;
        } else {
            self.mark_pending(statements.len() as u32);
        }
        Ok(total)
    }

    async fn bulk_import_rows(
        &self,
        schema: Option<&str>,
        table: &str,
        columns: &[String],
        rows: &[Vec<DbValue>],
        _use_transaction: bool,
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if rows.is_empty() || columns.is_empty() {
            return Ok(0);
        }
        let dialect = SqlDialect::Oracle;
        let target = dialect.quote_table(schema, table);
        let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let col_list = cols.join(", ");
        let into = format!("INTO {target} ({col_list}) VALUES ");
        // Prefer fast multi-row INSERT ALL; if table has an IDENTITY column or sequence
        // trigger (ORA-32795 / ORA-02287), fall back to PL/SQL BEGIN ... END; batch blocks (P2-04).
        let statements: Vec<String> = rows
            .chunks(200)
            .map(|chunk| {
                let parts: Vec<String> = chunk
                    .iter()
                    .map(|r| {
                        let vals: Vec<String> =
                            r.iter().map(|v| dialect.format_literal(v)).collect();
                        format!("{into}({})", vals.join(", "))
                    })
                    .collect();
                format!("INSERT ALL {} SELECT 1 FROM DUAL", parts.join(" "))
            })
            .collect();
        match self.execute_transaction(&statements, cancel.clone()).await {
            Ok(n) => Ok(n),
            Err(err)
                if err.to_string().contains("ORA-32795")
                    || err.to_string().contains("ORA-02287") =>
            {
                let mut plsql_blocks = Vec::new();
                let mut block = String::from("BEGIN\n");
                for row in rows {
                    let vals: Vec<String> = row.iter().map(|v| dialect.format_literal(v)).collect();
                    let stmt = format!(
                        "  INSERT INTO {target} ({col_list}) VALUES ({});\n",
                        vals.join(", ")
                    );
                    if block.len() + stmt.len() > 128 * 1024 && block.len() > 6 {
                        block.push_str("END;");
                        plsql_blocks.push(block);
                        block = String::from("BEGIN\n");
                    }
                    block.push_str(&stmt);
                }
                if block.len() > 6 {
                    block.push_str("END;");
                    plsql_blocks.push(block);
                }
                self.execute_transaction(&plsql_blocks, cancel).await
            }
            Err(err) => Err(err),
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
        if cancel.is_cancelled() {
            return Err(DbError::Cancelled);
        }
        self.maybe_recycle().await?;
        let (bound_sql, binds) = build_oracle_select_page_sql_bound(
            request.schema.as_deref(),
            &request.table,
            where_clause,
            &request.sorts,
            fetch_limit,
            request.offset,
            request.keyset_cursor.as_ref(),
        );
        // Literal form: safety net if binding fails (previous behaviour).
        let literal_sql = build_select_page_sql_with_keyset(
            request.schema.as_deref(),
            &request.table,
            where_clause,
            &request.sorts,
            fetch_limit,
            request.offset,
            request.keyset_cursor.as_ref(),
            SqlDialect::Oracle,
        );
        // The structure decides whether the page also reads `ROWIDTOCHAR(ROWID)`
        // (U2-06); it is cached, so only a cache miss costs a round trip.
        let structure = self
            .cached_table_structure(request.schema.as_deref(), &request.table)
            .await;
        let rowid_pair = structure.as_ref().ok().and_then(|s| {
            Some((
                row_id_page_sql(&bound_sql, request, Some(s))?,
                row_id_page_sql(&literal_sql, request, Some(s))?,
            ))
        });
        let rowid_bound = rowid_pair.as_ref().map(|(bound, _)| bound.clone());
        let (mut page, has_row_ids) =
            fetch_page_with_row_ids(&bound_sql, rowid_bound, &request.table, |query| {
                let literal = match &rowid_pair {
                    Some((bound, literal)) if *bound == query => literal.clone(),
                    _ => literal_sql.clone(),
                };
                let binds = &binds;
                let cancel = &cancel;
                async move {
                    self.bound_page_or_literal(&query, binds, &literal, cancel, fetch_limit)
                        .await
                }
            })
            .await?;
        trim_page_sentinel(&mut page, request.limit);
        apply_page_structure(&mut page, &structure, true, has_row_ids, &request.table);

        let wants_count = match request.count_mode {
            CountMode::None => request.include_total_count,
            _ => true,
        };
        if wants_count {
            if let Ok(cnt) = self
                .count_table_rows(
                    request.schema.as_deref(),
                    &request.table,
                    where_clause,
                    request.count_mode == CountMode::Exact,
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
        _cancel: CancellationToken,
    ) -> DbResult<TableCountResult> {
        let start = Instant::now();
        let has_filter = where_clause.is_some_and(|w| !w.trim().is_empty());
        let owner = self.resolve_schema(schema);

        if !exact {
            if has_filter {
                // No cheap estimate for a filtered set; the UI offers an exact count.
                return Ok(TableCountResult {
                    count: None,
                    estimated: true,
                    timed_out: false,
                    elapsed_ms: 0,
                });
            }
            // Bind variables: one SQL text (and parse) for every table.
            let (sql, binds) = if owner == self.session_user {
                (USER_NUM_ROWS_SQL, vec![param(table)])
            } else {
                (ALL_NUM_ROWS_SQL, vec![param(&owner), param(table)])
            };
            let conn = self.live_conn().await?;
            let estimate = self
                .fetch_session_rows(&conn, sql, &binds, Some(1), None)
                .await
                .ok()
                .and_then(|f| f.rows.first().and_then(|r| int_at(r, 0)))
                .and_then(|n| u64::try_from(n).ok());
            if let Some(count) = estimate {
                return Ok(TableCountResult {
                    count: Some(count),
                    estimated: true,
                    timed_out: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                });
            }
        }

        // Exact COUNT(*) on a side connection: Oracle has no per-statement timeout,
        // and abandoning a request mid-flight would desynchronise this session's
        // connection. The side connection is kept for later counts (a login costs
        // several round-trips) and dropped on timeout / error, which ends the
        // server session running the abandoned COUNT.
        let count_sql = build_count_sql(Some(&owner), table, where_clause, SqlDialect::Oracle);
        let timeout = Duration::from_millis(timeout_ms.clamp(200, 30_000));
        let mut slot = self.count_conn.lock().await;
        if slot
            .as_ref()
            .is_some_and(|(_, used)| *used >= CURSOR_RECYCLE_THRESHOLD)
        {
            // oracle-rs never closes cursors: recycle like the main connection.
            if let Some((old, _)) = slot.take() {
                let _ = old.close().await;
            }
        }
        let side = tokio::time::timeout(timeout, async {
            if slot.is_none() {
                *slot = Some((open_connection(&self.config).await?, 0));
            }
            let (conn, used) = slot
                .as_mut()
                .ok_or_else(|| DbError::Internal("count connection unavailable".into()))?;
            *used += 1;
            let res = conn.query(&count_sql, &[]).await.map_err(map_err)?;
            Ok::<_, DbError>(res.rows.first().and_then(|r| int_at(r, 0)))
        })
        .await;
        if !matches!(side, Ok(Ok(_))) {
            // Timed out (request abandoned mid-flight) or failed: never reuse it.
            *slot = None;
        }
        drop(slot);
        match side {
            Ok(Ok(n)) => Ok(TableCountResult {
                count: n.map(|v| v.max(0) as u64),
                estimated: false,
                timed_out: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Ok(Err(e)) => Err(e),
            Err(_) => Ok(TableCountResult {
                count: None,
                estimated: false,
                timed_out: true,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
        }
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        locator: &RowLocator,
    ) -> DbResult<CellInspectorPayload> {
        self.maybe_recycle().await?;
        let sql = full_cell_sql(schema, table, column, locator, SqlDialect::Oracle)?;
        let conn = self.live_conn().await?;
        let fetched = self
            .fetch_session_rows(&conn, &sql, &[], Some(2), None)
            .await?;
        // Exactly one row must match (same errors as the other engines).
        take_single_cell(fetched.rows.iter().map(|_| Vec::new()).collect())?;
        let val = match (fetched.rows.first(), fetched.columns.first()) {
            (Some(row), Some(col)) => {
                let raw = row.get(0).cloned().unwrap_or(Value::Null);
                self.read_lob_value(&conn, &raw, col).await?
            }
            _ => DbValue::Null,
        };
        Ok(build_cell_inspector_payload(column, val))
    }

    async fn explain(&self, sql: &str, _cancel: CancellationToken) -> DbResult<ExplainResult> {
        self.maybe_recycle().await?;
        let start = Instant::now();
        let (text, _) = prepare_statement(sql);
        let statement_id = format!("PLC{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let conn = self.live_conn().await?;
        self.note_cursor();
        conn.execute(
            &format!("EXPLAIN PLAN SET STATEMENT_ID = '{statement_id}' FOR {text}"),
            &[],
        )
        .await
        .map_err(conn_err(&conn))?;
        let fetched = self
            .fetch_session_rows(
                &conn,
                "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, :1, 'TYPICAL'))",
                &[param(&statement_id)],
                None,
                None,
            )
            .await?;
        let plan = fetched
            .rows
            .iter()
            .map(|r| str_at(r, 0))
            .collect::<Vec<_>>()
            .join("\n");
        Ok(ExplainResult {
            format: "text".into(),
            plan,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn transaction_state(&self) -> TransactionState {
        let (pending, pending_statements) = self
            .tx
            .lock()
            .map(|t| (t.pending, t.pending_statements))
            .unwrap_or_default();
        TransactionState {
            manual: !self.auto_commit.load(Ordering::Relaxed)
                || self.explicit_tx.load(Ordering::Relaxed),
            pending,
            pending_statements,
        }
    }

    async fn set_auto_commit(&self, auto_commit: bool) -> DbResult<TransactionState> {
        self.auto_commit.store(auto_commit, Ordering::Relaxed);
        if auto_commit && self.transaction_state().pending {
            self.commit().await?;
        }
        Ok(self.transaction_state())
    }

    async fn commit(&self) -> DbResult<()> {
        {
            // Not `live_conn`: committing on a fresh session would report
            // success for work that was lost with the closed one.
            let conn = self.conn.read().await;
            self.note_cursor();
            conn.commit().await.map_err(conn_err(&conn))?;
        }
        self.explicit_tx.store(false, Ordering::Relaxed);
        self.clear_pending();
        self.maybe_recycle().await
    }

    async fn rollback(&self) -> DbResult<()> {
        {
            // A closed session's work is already rolled back: `live_conn`
            // reconnects (clearing the pending state) and this is a no-op.
            let conn = self.live_conn().await?;
            self.note_cursor();
            conn.rollback().await.map_err(conn_err(&conn))?;
        }
        self.explicit_tx.store(false, Ordering::Relaxed);
        self.clear_pending();
        self.maybe_recycle().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_statements_for_transaction_tracking() {
        assert_eq!(prepare_statement("select 1 from dual;").1, StmtKind::Query);
        assert_eq!(
            prepare_statement("-- note\n/* x */ SELECT * FROM t FOR UPDATE").1,
            StmtKind::QueryForUpdate
        );
        assert_eq!(prepare_statement("update t set a = 1").1, StmtKind::Dml);
        assert_eq!(
            prepare_statement("ALTER TABLE t ADD c NUMBER").1,
            StmtKind::Ddl
        );
        assert_eq!(
            prepare_statement("alter session set current_schema = HR").1,
            StmtKind::AlterSession
        );
        assert_eq!(prepare_statement("COMMIT").1, StmtKind::Commit);
        assert_eq!(prepare_statement("rollback").1, StmtKind::Rollback);
        assert_eq!(
            prepare_statement("ROLLBACK TO SAVEPOINT a").1,
            StmtKind::Other
        );
        assert_eq!(prepare_statement("BEGIN NULL; END;").1, StmtKind::PlSql);
        assert_eq!(
            prepare_statement("CREATE OR REPLACE PROCEDURE p IS BEGIN NULL; END;").1,
            StmtKind::Ddl
        );
    }

    #[test]
    fn keeps_plsql_terminator_but_strips_sql_semicolon() {
        assert_eq!(
            prepare_statement("SELECT 1 FROM dual ;").0,
            "SELECT 1 FROM dual"
        );
        assert_eq!(prepare_statement("BEGIN NULL; END;").0, "BEGIN NULL; END;");
    }

    #[test]
    fn owner_binds_fill_the_placeholder() {
        let sql = with_owner_binds(ALL_BULK_COLUMNS_SQL, 3);
        assert!(sql.contains("OWNER IN (:1, :2, :3)"));
        assert!(!sql.contains("{owners}"));
    }

    #[test]
    fn materialized_view_objects_become_one_entry() {
        let row = |name: &str, object_type: &str, ddl: &str| {
            (
                "APP".to_string(),
                name.to_string(),
                object_type.to_string(),
                ddl.to_string(),
            )
        };
        let objects = merge_catalog_objects([
            row("MV", "MATERIALIZED VIEW", "1"),
            row("MV", "TABLE", "2"),
            row("T", "TABLE", "3"),
            row("V", "VIEW", "4"),
        ]);
        let get = |name: &str| objects[&("APP".to_string(), name.to_string())].clone();
        assert_eq!(objects.len(), 3);
        assert_eq!(get("MV"), (TableKind::MaterializedView, "12".to_string()));
        assert_eq!(get("T"), (TableKind::Table, "3".to_string()));
        assert_eq!(get("V"), (TableKind::View, "4".to_string()));
    }

    #[test]
    fn formats_declared_column_types() {
        assert_eq!(
            format_column_type("VARCHAR2", Some(50), Some(200), None, None),
            "VARCHAR2(50)"
        );
        assert_eq!(
            format_column_type("NUMBER", None, Some(22), Some(10), Some(2)),
            "NUMBER(10,2)"
        );
        assert_eq!(
            format_column_type("NUMBER", None, Some(22), None, Some(0)),
            "INTEGER"
        );
        assert_eq!(
            format_column_type("DATE", None, Some(7), None, None),
            "DATE"
        );
    }
}
