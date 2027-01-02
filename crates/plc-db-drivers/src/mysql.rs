use crate::{
    apply_page_structure, build_cell_inspector_payload, build_insert_batches, empty_query_result,
    full_cell_sql, group_cached_tables, open_transaction_error, take_single_cell, tls::path_option,
    trim_page_sentinel, CancelWatcher, StructureCache,
};
use async_trait::async_trait;
use futures::StreamExt;
use mysql_async::consts::StatusFlags;
use mysql_async::prelude::*;
use mysql_async::{ClientIdentity, Conn, Opts, OptsBuilder, Pool, Row, SslOpts, Value};
use plc_db_core::{
    CachedColumnMeta, CellInspectorPayload, CheckedStatement, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef, IndexDef,
    PartitionInfo, PrimaryKeyDef, QueryResult, RoutineDef, RowBatch, RowBatcher, RowLocator,
    SchemaCache, SchemaInfo, SslMode, TableCountResult, TableDataRequest, TableKind, TableRef,
    TableStructure, TableSummary, TransactionState, TriggerDef, UniqueConstraintDef,
};
use plc_db_sql::{
    build_count_sql, build_estimated_count_sql, build_select_page_sql_with_keyset,
    is_repeatable_read, sql_keywords, SqlDialect,
};
use std::collections::{BTreeMap, HashMap};
use std::ops::{Deref, DerefMut};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex, MutexGuard};
use tokio_util::sync::CancellationToken;

pub struct MySqlDriver;

/// An idle user connection is checked before use after this long: servers and
/// firewalls close idle connections.
const USER_CONN_PING_AFTER: Duration = Duration::from_secs(30);
/// Longest wait for a killed statement to end before its connection is given up.
const KILLED_STATEMENT_GRACE: Duration = Duration::from_secs(5);

/// The connection all statements typed by the user run on, so `BEGIN`, `SET`,
/// `USE`, temporary tables and locks last from one statement to the next. (Pool
/// connections are reset on return, which would roll an open transaction back.)
struct UserConn {
    conn: Conn,
    last_used: Instant,
    /// A `SET`, `USE`, temporary table... was run on it (see [`sets_session_state`]).
    stateful: bool,
}

/// Exclusive use of the user connection. Unless it is handed back with
/// [`UserLease::give_back`] the connection is closed, which is what must happen
/// when a call is dropped half-way through a response.
struct UserLease<'a> {
    slot: MutexGuard<'a, Option<UserConn>>,
    user: UserConn,
    pinned: &'a AtomicBool,
    in_transaction: &'a AtomicBool,
}

impl UserLease<'_> {
    fn give_back(mut self) {
        // After an error there is no OK packet: what was known before still holds.
        if let Some(flags) = status_flags(&self.user.conn) {
            let transaction = flags.contains(StatusFlags::SERVER_STATUS_IN_TRANS)
                || !flags.contains(StatusFlags::SERVER_STATUS_AUTOCOMMIT);
            self.in_transaction.store(transaction, Ordering::Relaxed);
            self.pinned
                .store(transaction || self.user.stateful, Ordering::Relaxed);
        }
        self.user.last_used = Instant::now();
        *self.slot = Some(self.user);
    }
}

/// A connection for reads and grid saves: the user's while it holds state those
/// must see (open transaction, temporary tables), a pooled one otherwise.
enum WorkConn<'a> {
    Pooled(Conn),
    User(UserLease<'a>),
}

impl Deref for WorkConn<'_> {
    type Target = Conn;
    fn deref(&self) -> &Conn {
        match self {
            Self::Pooled(conn) => conn,
            Self::User(lease) => &lease.user.conn,
        }
    }
}

impl DerefMut for WorkConn<'_> {
    fn deref_mut(&mut self) -> &mut Conn {
        match self {
            Self::Pooled(conn) => conn,
            Self::User(lease) => &mut lease.user.conn,
        }
    }
}

impl WorkConn<'_> {
    fn release(self) {
        if let Self::User(lease) = self {
            lease.give_back();
        }
    }
}

/// Transaction around a batch of changes (see [`MySqlSession::begin_scope`]).
#[derive(Clone, Copy, PartialEq, Eq)]
enum TxScope {
    /// Our own `START TRANSACTION ... COMMIT`.
    Own,
    /// A savepoint inside the transaction the user has open.
    Savepoint,
    /// Autocommit is off and nothing was pending: the changes stay pending, like
    /// those of any other statement in that mode.
    Manual,
}

fn status_flags(conn: &Conn) -> Option<StatusFlags> {
    conn.last_ok_packet().map(|ok| ok.status_flags())
}

/// Whether a statement leaves something behind that only exists on its connection.
fn sets_session_state(sql: &str) -> bool {
    let Some(words) = sql_keywords(sql) else {
        return true;
    };
    match words.first().map(String::as_str) {
        Some("SET" | "USE" | "LOCK" | "PREPARE") => true,
        Some("CREATE") => words.iter().take(4).any(|w| w == "TEMPORARY"),
        _ => false,
    }
}

pub struct MySqlSession {
    pool: Pool,
    opts: Opts,
    user: Mutex<Option<UserConn>>,
    /// The user connection holds state other work must see (see [`WorkConn`]). A
    /// stale `true` is harmless: it only makes that work wait its turn.
    pinned: AtomicBool,
    in_transaction: AtomicBool,
    database: Option<String>,
    read_only: bool,
    structure_cache: StructureCache,
    /// MariaDB ignores MySQL's `/*+ MAX_EXECUTION_TIME */` hint (it is just a
    /// comment there) and has `SET STATEMENT max_statement_time` instead.
    is_mariadb: bool,
}

/// `TABLE_SCHEMA = …` operand: the quoted schema, or the session database.
fn schema_expr(db: &str) -> String {
    if db.is_empty() {
        "DATABASE()".into()
    } else {
        SqlDialect::MySql.quote_string(db)
    }
}

/// Server error codes: syntax error / feature not supported (optimizer hint
/// or `SET STATEMENT` unknown to an old server).
const ER_PARSE_ERROR: u16 = 1064;
const ER_NOT_SUPPORTED_YET: u16 = 1235;
/// Statement interrupted: KILL QUERY (1317), MySQL MAX_EXECUTION_TIME (3024),
/// MariaDB max_statement_time (1969).
const ER_QUERY_INTERRUPTED: u16 = 1317;
const ER_QUERY_TIMEOUT: u16 = 3024;
const ER_STATEMENT_TIMEOUT: u16 = 1969;

fn server_error_code(err: &mysql_async::Error) -> Option<u16> {
    match err {
        mysql_async::Error::Server(e) => Some(e.code),
        _ => None,
    }
}

/// Outcome of a server-bounded `COUNT(*)`.
enum CountRun {
    Done(Option<u64>),
    TimedOut,
    Cancelled,
    Failed(mysql_async::Error),
}

/// True for statements whose first keyword is SELECT / WITH / `(`, after
/// leading whitespace and comments: `sql_select_limit` can cap those
/// server-side. Anything else (DML, DDL, CALL, SHOW …) is left alone.
fn is_plain_select(sql: &str) -> bool {
    let mut rest = sql.trim_start();
    loop {
        if let Some(r) = rest.strip_prefix("/*") {
            match r.find("*/") {
                Some(end) => rest = r[end + 2..].trim_start(),
                None => return false,
            }
        } else if rest.starts_with("--") || rest.starts_with('#') {
            match rest.find('\n') {
                Some(end) => rest = rest[end + 1..].trim_start(),
                None => return false,
            }
        } else {
            break;
        }
    }
    if rest.starts_with('(') {
        return true;
    }
    let word: String = rest
        .chars()
        .take_while(char::is_ascii_alphabetic)
        .collect::<String>()
        .to_ascii_uppercase();
    matches!(word.as_str(), "SELECT" | "WITH")
}

/// Whether the statement already carries its own LIMIT (which overrides
/// `sql_select_limit`, so the server may still produce more rows).
fn has_limit_keyword(sql: &str) -> bool {
    sql.to_ascii_uppercase()
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|w| w == "LIMIT")
}

impl MySqlSession {
    async fn conn(&self) -> DbResult<mysql_async::Conn> {
        self.pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))
    }

    /// Text-protocol query on its own pool connection. Catalog lookups use
    /// this (values are escaped via `quote_string`) instead of `exec`: the pool
    /// resets connections on return, which also empties the prepared
    /// statement cache, so `exec` costs prepare + execute every time.
    async fn query_rows<T>(&self, sql: String) -> DbResult<Vec<T>>
    where
        T: FromRow + Send + 'static,
    {
        let mut conn = self.conn().await?;
        conn.query(sql).await.map_err(map_mysql_err)
    }

    /// `KILL QUERY <id>` from a separate pool connection. Awaited by callers
    /// *before* the target connection goes back to the pool, so a late KILL can
    /// never hit the next statement run on a reused connection.
    async fn kill_query(&self, conn_id: u32) {
        if let Ok(mut killer) = self.pool.get_conn().await {
            let _ = killer.query_drop(format!("KILL QUERY {conn_id}")).await;
        }
    }

    async fn open_user_conn(&self) -> DbResult<UserConn> {
        let conn = Conn::new(self.opts.clone())
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        self.pinned.store(false, Ordering::Relaxed);
        Ok(UserConn {
            conn,
            last_used: Instant::now(),
            stateful: false,
        })
    }

    /// Waits for the user connection (or `cancel`), opening it when needed.
    async fn lease_user(&self, cancel: &CancellationToken) -> DbResult<UserLease<'_>> {
        let mut slot = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            slot = self.user.lock() => slot,
        };
        let mut user = match slot.take() {
            Some(user) => user,
            None => self.open_user_conn().await?,
        };
        if user.last_used.elapsed() > USER_CONN_PING_AFTER {
            let alive = tokio::time::timeout(KILLED_STATEMENT_GRACE, user.conn.ping()).await;
            if !matches!(alive, Ok(Ok(()))) {
                // Replacing it silently would run the rest of a transaction with
                // autocommit on, so the user has to know when one was lost.
                if self.pinned.swap(false, Ordering::Relaxed) {
                    return Err(DbError::ConnectionFailed(
                        "The connection to MySQL was lost, and with it the open transaction or \
                         session settings. Run the statements again from the start."
                            .into(),
                    ));
                }
                user = self.open_user_conn().await?;
            }
        }
        Ok(UserLease {
            slot,
            user,
            pinned: &self.pinned,
            in_transaction: &self.in_transaction,
        })
    }

    async fn work_conn(&self, cancel: &CancellationToken) -> DbResult<WorkConn<'_>> {
        if self.pinned.load(Ordering::Relaxed) {
            self.lease_user(cancel).await.map(WorkConn::User)
        } else {
            self.conn().await.map(WorkConn::Pooled)
        }
    }

    fn watch_cancel(&self, cancel: &CancellationToken, conn_id: u32) -> CancelWatcher {
        let pool = self.pool.clone();
        CancelWatcher::spawn(cancel, async move {
            if let Ok(mut killer) = pool.get_conn().await {
                let _ = killer.query_drop(format!("KILL QUERY {conn_id}")).await;
            }
        })
    }

    /// Starts a unit of work that can be undone as a whole without ending a
    /// transaction the user has open (`START TRANSACTION` would commit it).
    async fn begin_scope(&self, conn: &mut Conn) -> DbResult<TxScope> {
        // Any OK packet tells the current state. Outside a transaction the
        // savepoint vanishes right away.
        conn.query_drop("SAVEPOINT plc_batch")
            .await
            .map_err(map_mysql_err)?;
        let flags = status_flags(conn).unwrap_or(StatusFlags::SERVER_STATUS_AUTOCOMMIT);
        if flags.contains(StatusFlags::SERVER_STATUS_IN_TRANS) {
            return Ok(TxScope::Savepoint);
        }
        conn.query_drop("START TRANSACTION")
            .await
            .map_err(map_mysql_err)?;
        Ok(if flags.contains(StatusFlags::SERVER_STATUS_AUTOCOMMIT) {
            TxScope::Own
        } else {
            TxScope::Manual
        })
    }

    /// Ends `scope` according to the outcome of the work done in it.
    async fn end_scope<T>(
        &self,
        conn: &mut Conn,
        scope: TxScope,
        outcome: DbResult<T>,
    ) -> DbResult<T> {
        match outcome {
            Ok(value) => {
                let sql = match scope {
                    TxScope::Own => "COMMIT",
                    TxScope::Savepoint => "RELEASE SAVEPOINT plc_batch",
                    TxScope::Manual => return Ok(value),
                };
                conn.query_drop(sql).await.map_err(map_mysql_err)?;
                Ok(value)
            }
            Err(err) => {
                let undo = match scope {
                    TxScope::Own | TxScope::Manual => "ROLLBACK",
                    TxScope::Savepoint => "ROLLBACK TO SAVEPOINT plc_batch",
                };
                let _ = conn.query_drop(undo).await;
                Err(err)
            }
        }
    }

    /// Runs `COMMIT` / `ROLLBACK` / `START TRANSACTION` on the user connection.
    async fn control_transaction(&self, sql: &str) -> DbResult<()> {
        let mut lease = self.lease_user(&CancellationToken::new()).await?;
        match lease.user.conn.query_drop(sql).await {
            Ok(()) => {
                lease.give_back();
                Ok(())
            }
            Err(err) => {
                // Kept after a server error: the transaction is still there.
                if !err.is_fatal() {
                    lease.give_back();
                }
                Err(map_mysql_err(err))
            }
        }
    }

    /// Runs a single-value COUNT; on client timeout or cancellation the
    /// server-side statement is killed, not just abandoned.
    async fn bounded_count(
        &self,
        sql: &str,
        wait: Duration,
        cancel: &CancellationToken,
    ) -> DbResult<CountRun> {
        let mut conn = self.work_conn(cancel).await?;
        let conn_id = conn.id();
        let mut settled = true;
        let run = {
            let query = conn.query_first::<u64, _>(sql);
            tokio::pin!(query);
            let stopped = tokio::select! {
                res = &mut query => Err(res),
                _ = tokio::time::sleep(wait) => Ok(CountRun::TimedOut),
                _ = cancel.cancelled() => Ok(CountRun::Cancelled),
            };
            match stopped {
                Ok(run) => {
                    self.kill_query(conn_id).await;
                    // Read the reply, so the connection can be used again.
                    settled = tokio::time::timeout(KILLED_STATEMENT_GRACE, &mut query)
                        .await
                        .is_ok();
                    run
                }
                Err(Ok(total)) => CountRun::Done(total),
                Err(Err(err)) => match server_error_code(&err) {
                    Some(ER_QUERY_TIMEOUT | ER_STATEMENT_TIMEOUT | ER_QUERY_INTERRUPTED) => {
                        CountRun::TimedOut
                    }
                    _ => {
                        settled = !err.is_fatal();
                        CountRun::Failed(err)
                    }
                },
            }
        };
        if settled {
            conn.release();
        }
        Ok(run)
    }

    /// Table structure for grid annotations, served from a short TTL cache.
    async fn cached_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let schema_key = schema.or(self.database.as_deref()).unwrap_or("");
        if let Some(hit) = self.structure_cache.get(schema_key, table) {
            return Ok(hit);
        }
        let structure = self.get_table_structure(schema, table).await?;
        self.structure_cache.put(schema_key, table, &structure);
        Ok(structure)
    }

    async fn bulk_cached_columns(
        &self,
        database: Option<&str>,
    ) -> DbResult<Vec<(String, String, CachedColumnMeta)>> {
        let db = database.or(self.database.as_deref()).unwrap_or("");
        let rows: Vec<(String, String, String, String, String)> = self
            .query_rows(format!(
                "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLUMN_KEY \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = {} \
                 ORDER BY TABLE_NAME, ORDINAL_POSITION",
                schema_expr(db)
            ))
            .await?;
        Ok(rows
            .into_iter()
            .map(|(schema, table, name, data_type, key)| {
                (
                    schema,
                    table,
                    CachedColumnMeta {
                        name,
                        data_type,
                        is_primary_key: key == "PRI",
                    },
                )
            })
            .collect())
    }
}

#[async_trait]
impl DbDriver for MySqlDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::MySql
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        // CLIENT_FOUND_ROWS: `affected_rows` counts rows *matched* by an UPDATE
        // (like JDBC / DBeaver), not only rows whose value changed, so the grid's
        // `rows_affected == 1` guard does not roll back an update that sets a
        // value to what it already was (U2-03). Query results report the same.
        let mut opts = OptsBuilder::default()
            .ip_or_hostname(config.effective_host())
            .tcp_port(config.effective_port())
            .tcp_keepalive(Some(Duration::from_secs(u64::from(
                config.keepalive_secs.unwrap_or(30).clamp(5, 600),
            ))))
            .client_found_rows(true);

        if let Some(user) = &config.username {
            opts = opts.user(Some(user.clone()));
        }
        if let Some(pwd) = &config.password {
            opts = opts.pass(Some(pwd.clone()));
        }
        if let Some(db) = &config.database {
            opts = opts.db_name(Some(db.clone()));
        }

        if !matches!(config.ssl.mode, SslMode::Disable) {
            let mut ssl_opts = SslOpts::default();
            if config.ssl.accept_invalid_certs {
                ssl_opts = ssl_opts
                    .with_danger_accept_invalid_certs(true)
                    .with_danger_skip_domain_validation(true);
            } else if config.ssl.mode == SslMode::VerifyCa {
                ssl_opts = ssl_opts.with_danger_skip_domain_validation(true);
            }
            if let Some(ca) = path_option(&config.ssl.ca_cert_path) {
                ssl_opts = ssl_opts.with_root_certs(vec![PathBuf::from(ca).into()]);
            }
            if let (Some(cert), Some(key)) = (
                path_option(&config.ssl.client_cert_path),
                path_option(&config.ssl.client_key_path),
            ) {
                ssl_opts = ssl_opts.with_client_identity(Some(ClientIdentity::new(
                    PathBuf::from(cert).into(),
                    PathBuf::from(key).into(),
                )));
            }
            opts = opts.ssl_opts(ssl_opts);
        }

        let mut pool = Pool::new(opts.clone());
        let mut conn = pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MySQL connect failed: {e}")))?;
        let version: Option<String> = conn
            .query_first("SELECT VERSION()")
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MySQL ping failed: {e}")))?;
        if config.read_only {
            // Second line of defence behind the statement check: also stops writes
            // hidden in functions. `setup` commands run again after every reset.
            // Some proxies and very old servers reject it, so it is best effort.
            const READ_ONLY: &str = "SET SESSION TRANSACTION READ ONLY";
            match conn.query_drop(READ_ONLY).await {
                Ok(()) => {
                    drop(conn);
                    let _ = pool.disconnect().await;
                    opts = opts.setup(vec![READ_ONLY]);
                    pool = Pool::new(opts.clone());
                }
                Err(err) => {
                    drop(conn);
                    tracing::warn!("Could not make the MySQL session read-only: {err}");
                }
            }
        } else {
            drop(conn);
        }
        let is_mariadb = version
            .as_deref()
            .is_some_and(|v| v.to_ascii_lowercase().contains("mariadb"));

        Ok(Arc::new(MySqlSession {
            pool,
            opts: opts.into(),
            user: Mutex::new(None),
            pinned: AtomicBool::new(false),
            in_transaction: AtomicBool::new(false),
            database: config.database.clone(),
            read_only: config.read_only,
            structure_cache: StructureCache::default(),
            is_mariadb,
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
            message: "Successfully connected to MySQL/MariaDB".into(),
        })
    }
}

#[cfg(test)]
fn mysql_val_to_db_value(val: Value, truncate_large: bool) -> DbValue {
    mysql_val_to_db_value_typed(val, None, truncate_large)
}

/// Decodes a MySQL cell using the server's `Column` metadata (`column_type`, `flags`,
/// `character_set`) so numeric, JSON, temporal, boolean, and binary columns preserve
/// their exact `DbValue` variant (P2-01).
fn mysql_val_to_db_value_typed(
    val: Value,
    col: Option<&mysql_async::Column>,
    truncate_large: bool,
) -> DbValue {
    use mysql_async::consts::{ColumnFlags, ColumnType};

    let bytes_to_db = |b: Vec<u8>| {
        if truncate_large {
            DbValue::bytes_for_grid(&b)
        } else {
            DbValue::bytes(&b)
        }
    };

    let out = match val {
        Value::NULL => DbValue::Null,
        Value::Int(i) => {
            if col.is_some_and(|c| {
                c.column_type() == ColumnType::MYSQL_TYPE_TINY && c.column_length() == 1
            }) {
                DbValue::Bool(i != 0)
            } else {
                DbValue::int64(i)
            }
        }
        Value::UInt(u) => DbValue::uint64(u),
        Value::Float(f) => DbValue::Float64(f64::from(f)),
        Value::Double(d) => DbValue::Float64(d),
        Value::Bytes(b) => {
            if let Some(c) = col {
                let ct = c.column_type();
                let is_binary_charset =
                    c.character_set() == 63 && c.flags().contains(ColumnFlags::BINARY_FLAG);
                match ct {
                    ColumnType::MYSQL_TYPE_BIT => {
                        if c.column_length() == 1 && b.len() == 1 {
                            DbValue::Bool(b[0] != 0)
                        } else {
                            bytes_to_db(b)
                        }
                    }
                    ColumnType::MYSQL_TYPE_TINY
                    | ColumnType::MYSQL_TYPE_SHORT
                    | ColumnType::MYSQL_TYPE_INT24
                    | ColumnType::MYSQL_TYPE_LONG
                    | ColumnType::MYSQL_TYPE_LONGLONG
                    | ColumnType::MYSQL_TYPE_YEAR => match String::from_utf8(b) {
                        Ok(s) => {
                            if ct == ColumnType::MYSQL_TYPE_TINY && c.column_length() == 1 {
                                DbValue::Bool(s.trim() != "0")
                            } else {
                                DbValue::Int64(s)
                            }
                        }
                        Err(e) => bytes_to_db(e.into_bytes()),
                    },
                    ColumnType::MYSQL_TYPE_FLOAT | ColumnType::MYSQL_TYPE_DOUBLE => {
                        match String::from_utf8(b) {
                            Ok(s) => match s.trim().parse::<f64>() {
                                Ok(f) => DbValue::Float64(f),
                                Err(_) => DbValue::Text(s),
                            },
                            Err(e) => bytes_to_db(e.into_bytes()),
                        }
                    }
                    ColumnType::MYSQL_TYPE_DECIMAL | ColumnType::MYSQL_TYPE_NEWDECIMAL => {
                        match String::from_utf8(b) {
                            Ok(s) => DbValue::Decimal(s),
                            Err(e) => bytes_to_db(e.into_bytes()),
                        }
                    }
                    ColumnType::MYSQL_TYPE_DATE | ColumnType::MYSQL_TYPE_NEWDATE => {
                        match String::from_utf8(b) {
                            Ok(s) => DbValue::Date(s),
                            Err(e) => bytes_to_db(e.into_bytes()),
                        }
                    }
                    ColumnType::MYSQL_TYPE_TIME | ColumnType::MYSQL_TYPE_TIME2 => {
                        match String::from_utf8(b) {
                            Ok(s) => DbValue::Time(s),
                            Err(e) => bytes_to_db(e.into_bytes()),
                        }
                    }
                    ColumnType::MYSQL_TYPE_DATETIME
                    | ColumnType::MYSQL_TYPE_DATETIME2
                    | ColumnType::MYSQL_TYPE_TIMESTAMP
                    | ColumnType::MYSQL_TYPE_TIMESTAMP2 => match String::from_utf8(b) {
                        Ok(s) => DbValue::Timestamp(s),
                        Err(e) => bytes_to_db(e.into_bytes()),
                    },
                    ColumnType::MYSQL_TYPE_JSON => match String::from_utf8(b) {
                        Ok(s) => DbValue::Json(s),
                        Err(e) => bytes_to_db(e.into_bytes()),
                    },
                    ColumnType::MYSQL_TYPE_BLOB
                    | ColumnType::MYSQL_TYPE_TINY_BLOB
                    | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
                    | ColumnType::MYSQL_TYPE_LONG_BLOB
                    | ColumnType::MYSQL_TYPE_STRING
                    | ColumnType::MYSQL_TYPE_VAR_STRING
                    | ColumnType::MYSQL_TYPE_VARCHAR
                    | ColumnType::MYSQL_TYPE_GEOMETRY
                        if is_binary_charset =>
                    {
                        bytes_to_db(b)
                    }
                    _ => match String::from_utf8(b) {
                        Ok(s) => DbValue::Text(s),
                        Err(e) => bytes_to_db(e.into_bytes()),
                    },
                }
            } else {
                match String::from_utf8(b) {
                    Ok(s) => DbValue::Text(s),
                    Err(e) => bytes_to_db(e.into_bytes()),
                }
            }
        }
        Value::Date(y, m, d, hh, mm, ss, us) => {
            if hh == 0 && mm == 0 && ss == 0 && us == 0 {
                DbValue::Date(format!("{y:04}-{m:02}-{d:02}"))
            } else if us == 0 {
                DbValue::Timestamp(format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}"))
            } else {
                DbValue::Timestamp(format!(
                    "{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}.{us:06}"
                ))
            }
        }
        Value::Time(neg, days, hh, mm, ss, us) => {
            let sign = if neg { "-" } else { "" };
            let total_h = days * 24 + u32::from(hh);
            if us == 0 {
                DbValue::Time(format!("{sign}{total_h:02}:{mm:02}:{ss:02}"))
            } else {
                DbValue::Time(format!("{sign}{total_h:02}:{mm:02}:{ss:02}.{us:06}"))
            }
        }
    };
    if truncate_large {
        out.into_grid_preview()
    } else {
        out
    }
}

fn map_mysql_err(err: mysql_async::Error) -> DbError {
    let msg = err.to_string();
    if msg.contains("Query execution was interrupted")
        || msg.contains("maximum statement execution time exceeded")
    {
        return DbError::Cancelled;
    }
    let line = extract_mysql_line(&msg);
    DbError::QueryFailed {
        message: msg,
        line,
        col: None,
        detail: None,
    }
}

fn extract_mysql_line(msg: &str) -> Option<u32> {
    let marker = "at line ";
    let idx = msg.rfind(marker)?;
    let rest = &msg[idx + marker.len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

#[async_trait]
impl DbSession for MySqlSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::MySql
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        conn.ping()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))
    }

    async fn server_version(&self) -> DbResult<String> {
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let ver: Option<String> = conn
            .query_first("SELECT VERSION()")
            .await
            .map_err(map_mysql_err)?;
        Ok(ver.unwrap_or_else(|| "MySQL".into()))
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let names: Vec<String> = conn.query("SHOW DATABASES").await.map_err(map_mysql_err)?;
        Ok(names
            .into_iter()
            .filter(|n| {
                !matches!(
                    n.as_str(),
                    "information_schema" | "performance_schema" | "mysql" | "sys"
                )
            })
            .map(|name| DatabaseInfo {
                is_default: self.database.as_deref() == Some(name.as_str()),
                name,
                size_bytes: None,
            })
            .collect())
    }

    async fn list_schemas(&self, database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        let db = database
            .or(self.database.as_deref())
            .unwrap_or_default()
            .to_string();
        if db.is_empty() {
            let dbs = self.list_databases().await?;
            return Ok(dbs
                .into_iter()
                .map(|d| SchemaInfo {
                    name: d.name.clone(),
                    database: Some(d.name),
                })
                .collect());
        }
        Ok(vec![SchemaInfo {
            name: db.clone(),
            database: Some(db),
        }])
    }

    async fn list_tables(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let target_db = schema
            .or(database)
            .or(self.database.as_deref())
            .unwrap_or("");
        let rows: Vec<(String, String, String, Option<u64>, Option<String>, i64)> = self
            .query_rows(format!(
                "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE, t.TABLE_ROWS, t.TABLE_COMMENT, \
                        CASE WHEN EXISTS ( \
                            SELECT 1 FROM information_schema.PARTITIONS p \
                            WHERE p.TABLE_SCHEMA = t.TABLE_SCHEMA \
                              AND p.TABLE_NAME = t.TABLE_NAME \
                              AND p.PARTITION_NAME IS NOT NULL \
                        ) THEN 1 ELSE 0 END AS is_part \
                 FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = {} \
                 ORDER BY t.TABLE_TYPE, t.TABLE_NAME",
                schema_expr(target_db)
            ))
            .await?;

        Ok(rows
            .into_iter()
            .map(
                |(schema, name, kind_str, count, comment, is_part)| TableSummary {
                    schema: Some(schema),
                    name,
                    kind: if kind_str.contains("VIEW") {
                        TableKind::View
                    } else {
                        TableKind::Table
                    },
                    row_count_estimate: count,
                    comment: comment.filter(|c| !c.is_empty()),
                    is_partitioned: is_part != 0,
                    partition_parent: None,
                },
            )
            .collect())
    }

    async fn list_triggers(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TriggerDef>> {
        let target_db = schema
            .or(database)
            .or(self.database.as_deref())
            .unwrap_or("");
        let rows: Vec<(String, String, String, String, String)> = self
            .query_rows(format!(
                "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT \
                 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = {}",
                schema_expr(target_db)
            ))
            .await?;
        Ok(rows
            .into_iter()
            .map(|(name, table_name, timing, event, definition)| TriggerDef {
                name,
                table_name,
                timing,
                event,
                definition: Some(definition),
            })
            .collect())
    }

    async fn list_routines(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<RoutineDef>> {
        let target_db = schema
            .or(database)
            .or(self.database.as_deref())
            .unwrap_or("");
        let rows: Vec<(String, String, String, Option<String>)> = self
            .query_rows(format!(
                "SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE, DATA_TYPE \
                 FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = {}",
                schema_expr(target_db)
            ))
            .await?;
        Ok(rows
            .into_iter()
            .map(|(schema, name, kind, return_type)| RoutineDef {
                schema: Some(schema),
                name,
                kind,
                return_type,
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let db = schema.or(self.database.as_deref()).unwrap_or("");
        let schema_sql = schema_expr(db);
        let table_sql = SqlDialect::MySql.quote_string(table);

        // Three independent information_schema lookups, each on its own pool
        // connection, run concurrently instead of back-to-back on one.
        type ColRow = (
            String,
            String,
            String,
            Option<String>,
            String,
            String,
            String,
            u32,
        );
        type FkRow = (
            String,
            String,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
        );
        let (col_rows, fk_rows, idx_rows, type_rows) = tokio::try_join!(
            self.query_rows::<ColRow>(format!(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ORDINAL_POSITION \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql} \
                 ORDER BY ORDINAL_POSITION"
            )),
            self.query_rows::<FkRow>(format!(
                "SELECT kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_SCHEMA, \
                        kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME, \
                        rc.UPDATE_RULE, rc.DELETE_RULE \
                 FROM information_schema.KEY_COLUMN_USAGE kcu \
                 LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc \
                   ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA \
                  AND rc.TABLE_NAME = kcu.TABLE_NAME \
                  AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME \
                 WHERE kcu.TABLE_SCHEMA = {schema_sql} AND kcu.TABLE_NAME = {table_sql} \
                   AND kcu.REFERENCED_TABLE_NAME IS NOT NULL \
                 ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION"
            )),
            // COLUMN_NAME is NULL for functional key parts (MySQL 8.0.13+);
            // SUB_PART is set for prefix-length key parts (U2-05).
            self.query_rows::<(String, i32, Option<String>, String, Option<i64>)>(format!(
                "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, INDEX_TYPE, SUB_PART \
                 FROM information_schema.STATISTICS \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql} \
                 ORDER BY INDEX_NAME, SEQ_IN_INDEX"
            )),
            self.query_rows::<(String, Option<String>)>(format!(
                "SELECT TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql}"
            )),
        )?;
        let kind = match type_rows.first().map(|(t, _)| t.as_str()) {
            Some("BASE TABLE" | "SYSTEM VERSIONED") => TableKind::Table,
            Some("SYSTEM VIEW") => TableKind::SystemTable,
            // Views, sequences — and objects the catalog lookup did not find,
            // which must never be edited as tables.
            _ => TableKind::View,
        };
        let table_comment = type_rows
            .into_iter()
            .next()
            .and_then(|(_, c)| c)
            .filter(|c| !c.is_empty());

        // Primary key from the PRIMARY index, in key order. COLUMN_KEY = 'PRI'
        // also marks the first UNIQUE NOT NULL index of a table WITHOUT a
        // primary key, which must be reported as a unique key instead (U2-05).
        let pk_cols: Vec<String> = idx_rows
            .iter()
            .filter(|(name, ..)| name == "PRIMARY")
            .filter_map(|(_, _, col, ..)| col.clone())
            .collect();
        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(
                |(name, data_type, nullable, default_value, _key, extra, comment, pos)| {
                    let is_pk = pk_cols.contains(&name);
                    ColumnDef {
                        name,
                        data_type,
                        nullable: nullable == "YES",
                        default_value,
                        is_primary_key: is_pk,
                        is_auto_increment: extra.contains("auto_increment"),
                        comment: if comment.is_empty() {
                            None
                        } else {
                            Some(comment)
                        },
                        ordinal_position: pos,
                    }
                },
            )
            .collect();

        // One definition per constraint (composite keys used to produce one
        // entry per column, i.e. duplicate constraint names).
        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        for (name, col, ref_schema, ref_table, ref_col, on_update, on_delete) in fk_rows {
            match foreign_keys.last_mut() {
                Some(fk) if fk.name == name => {
                    fk.columns.push(col);
                    fk.ref_columns.push(ref_col);
                }
                _ => foreign_keys.push(ForeignKeyDef {
                    name,
                    columns: vec![col],
                    ref_schema: Some(ref_schema),
                    ref_table,
                    ref_columns: vec![ref_col],
                    on_update: on_update
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("NO ACTION")),
                    on_delete: on_delete
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("NO ACTION")),
                }),
            }
        }

        let mut idx_map: BTreeMap<String, IndexDef> = BTreeMap::new();
        for (name, non_unique, col, idx_type, sub_part) in idx_rows {
            let entry = idx_map.entry(name.clone()).or_insert_with(|| IndexDef {
                is_primary: name == "PRIMARY",
                is_unique: non_unique == 0,
                name,
                columns: vec![],
                index_type: Some(idx_type),
                is_partial: false,
            });
            // A prefix (`col(10)`) or functional key part does not make the full
            // column values unique: never use such an index as a row key.
            if sub_part.is_some() {
                entry.is_partial = true;
            }
            match col {
                Some(col) => entry.columns.push(col),
                None => entry.is_partial = true,
            }
        }

        let primary_key = if pk_cols.is_empty() {
            None
        } else {
            Some(PrimaryKeyDef {
                name: Some("PRIMARY".into()),
                columns: pk_cols,
            })
        };

        let part_rows: Vec<(
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<u64>,
        )> = self
            .query_rows(format!(
                "SELECT PARTITION_NAME, PARTITION_METHOD, PARTITION_EXPRESSION, \
                        PARTITION_DESCRIPTION, TABLE_ROWS \
                 FROM information_schema.PARTITIONS \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql} \
                   AND PARTITION_NAME IS NOT NULL \
                 ORDER BY PARTITION_ORDINAL_POSITION"
            ))
            .await
            .unwrap_or_default();

        let partition_strategy = part_rows.first().and_then(|(_, method, expr, _, _)| {
            match (method.as_deref(), expr.as_deref()) {
                (Some(m), Some(e)) if !e.is_empty() => Some(format!("{m} ({e})")),
                (Some(m), _) => Some(m.to_string()),
                _ => None,
            }
        });
        let partitions: Vec<PartitionInfo> = part_rows
            .into_iter()
            .map(|(name, method, _expr, desc, rows)| PartitionInfo {
                schema: if db.is_empty() {
                    None
                } else {
                    Some(db.to_string())
                },
                name,
                strategy: method,
                expression: desc,
                row_count_estimate: rows,
                is_table: false,
            })
            .collect();

        let unique_constraints: Vec<UniqueConstraintDef> = idx_map
            .values()
            .filter(|i| i.is_unique && !i.is_primary)
            .map(|i| UniqueConstraintDef {
                name: i.name.clone(),
                columns: i.columns.clone(),
            })
            .collect();

        Ok(TableStructure {
            schema: if db.is_empty() {
                None
            } else {
                Some(db.to_string())
            },
            name: table.to_string(),
            kind,
            columns,
            primary_key,
            foreign_keys,
            indexes: idx_map.into_values().collect(),
            unique_constraints,
            triggers: vec![],
            comment: table_comment,
            // InnoDB exposes no row id: tables without a key match by value.
            hidden_row_id: None,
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
        let db = schema.or(self.database.as_deref()).unwrap_or("");
        let schema_sql = schema_expr(db);
        let table_sql = SqlDialect::MySql.quote_string(table);
        let rows: Vec<(String, String)> = self
            .query_rows(format!(
                "SELECT DISTINCT TABLE_SCHEMA, TABLE_NAME \
                 FROM information_schema.KEY_COLUMN_USAGE \
                 WHERE REFERENCED_TABLE_SCHEMA = {schema_sql} \
                   AND REFERENCED_TABLE_NAME = {table_sql} \
                 ORDER BY TABLE_SCHEMA, TABLE_NAME"
            ))
            .await?;
        Ok(rows
            .into_iter()
            .map(|(s, name)| TableRef {
                schema: Some(s),
                name,
            })
            .collect())
    }

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let target = SqlDialect::MySql.quote_table(schema, name);
        let (sql, col_idx) = match object_type.to_ascii_lowercase().as_str() {
            "view" => (format!("SHOW CREATE VIEW {target}"), 1usize),
            "function" => (format!("SHOW CREATE FUNCTION {target}"), 2usize),
            "procedure" => (format!("SHOW CREATE PROCEDURE {target}"), 2usize),
            "trigger" => (format!("SHOW CREATE TRIGGER {target}"), 2usize),
            _ => (format!("SHOW CREATE TABLE {target}"), 1usize),
        };
        let row: Option<Row> = conn.query_first(sql).await.map_err(map_mysql_err)?;
        let ddl = row
            .and_then(|r| {
                r.get::<String, usize>(col_idx)
                    .or_else(|| r.get::<String, usize>(1))
            })
            .unwrap_or_else(|| "-- DDL unavailable".into());
        Ok(ddl)
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        // Three bulk queries on separate pool connections, run concurrently —
        // instead of 3 information_schema queries per table (N+1 round-trips).
        let (tables, columns, hashes) = tokio::join!(
            self.list_tables(database, None),
            self.bulk_cached_columns(database),
            self.schema_fingerprints(database),
        );
        let cached = group_cached_tables(tables?, columns?);
        let table_hashes = hashes.ok().flatten().unwrap_or_default();
        Ok(SchemaCache {
            database: database
                .or(self.database.as_deref())
                .map(ToString::to_string),
            schemas: vec![],
            tables: cached,
            version: 1,
            partial: false,
            error: None,
            table_hashes,
        })
    }

    async fn schema_fingerprints(
        &self,
        database: Option<&str>,
    ) -> DbResult<Option<HashMap<String, String>>> {
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let db_expr = match database.or(self.database.as_deref()) {
            Some(db) => SqlDialect::MySql.quote_string(db),
            None => "DATABASE()".into(),
        };
        let sql = format!(
            "SELECT TABLE_SCHEMA, TABLE_NAME, \
                    MD5(GROUP_CONCAT(CONCAT(COLUMN_NAME, ':', COLUMN_TYPE, ':', IS_NULLABLE, ':', COALESCE(COLUMN_KEY, '')) ORDER BY ORDINAL_POSITION SEPARATOR ',')) \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = {db_expr} \
             GROUP BY TABLE_SCHEMA, TABLE_NAME"
        );
        // GROUP_CONCAT silently truncates at group_concat_max_len (1024 by
        // default), so wide tables hashed identically after a change past that
        // point. Session variable: must be set on this very connection.
        conn.query_drop("SET SESSION group_concat_max_len = 16777216")
            .await
            .map_err(map_mysql_err)?;
        let rows: Vec<(String, String, Option<String>)> =
            conn.query(&sql).await.map_err(map_mysql_err)?;
        let mut map = HashMap::with_capacity(rows.len());
        for (schema, table, hash) in rows {
            map.insert(format!("{schema}.{table}"), hash.unwrap_or_default());
        }
        Ok(Some(map))
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        let mut lease = self.lease_user(&cancel).await?;
        if sets_session_state(sql) {
            lease.user.stateful = true;
            self.pinned.store(true, Ordering::Relaxed);
        }
        let (result, reusable) = self
            .run_statement(&mut lease.user.conn, sql, cancel, limits, true)
            .await;
        if reusable {
            lease.give_back();
        }
        result
    }

    async fn stream_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        batch_rows: usize,
        out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let mut conn = self.work_conn(&cancel).await?;
        let conn_id = conn.id();
        let watcher = self.watch_cancel(&cancel, conn_id);
        let result = self
            .stream_rows(&mut conn, conn_id, sql, batch_rows, &out)
            .await;
        watcher.finish().await;
        match result {
            Ok(()) => {
                conn.release();
                Ok(())
            }
            Err(err) => {
                if !err.is_fatal() {
                    conn.release();
                }
                Err(map_mysql_err(err))
            }
        }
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
        let mut lease = self.lease_user(&CancellationToken::new()).await?;
        let conn = &mut lease.user.conn;
        conn.query_drop("DO 0").await.map_err(map_mysql_err)?;
        let open =
            status_flags(conn).is_some_and(|f| f.contains(StatusFlags::SERVER_STATUS_IN_TRANS));
        if !open {
            conn.query_drop("START TRANSACTION")
                .await
                .map_err(map_mysql_err)?;
        }
        lease.give_back();
        if open {
            return Err(open_transaction_error());
        }
        Ok(true)
    }

    async fn commit(&self) -> DbResult<()> {
        self.control_transaction("COMMIT").await
    }

    async fn rollback(&self) -> DbResult<()> {
        self.control_transaction("ROLLBACK").await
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
        let dialect = SqlDialect::MySql;
        let target = dialect.quote_table(schema, table);
        let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let prefix = format!("INSERT INTO {target} ({}) VALUES ", cols.join(", "));
        let statements: Vec<CheckedStatement> = build_insert_batches(&prefix, rows, 500, dialect)
            .into_iter()
            .map(|sql| CheckedStatement {
                sql,
                expected_rows: None,
                row_key: None,
            })
            .collect();
        self.run_batch(&statements, use_transaction, cancel).await
    }

    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.structure_cache.clear();
        self.run_batch(statements, true, cancel).await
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
            SqlDialect::MySql,
        );
        let effective_mode = match request.count_mode {
            CountMode::None if request.include_total_count => CountMode::Estimated,
            other => other,
        };
        let count_fut = async {
            if effective_mode == CountMode::None {
                return None;
            }
            self.count_table_rows(
                request.schema.as_deref(),
                &request.table,
                where_clause,
                effective_mode == CountMode::Exact,
                3_000,
                cancel.clone(),
            )
            .await
            .ok()
        };

        let page_fut = async {
            let mut conn = self.work_conn(&cancel).await?;
            let limits = FetchLimits {
                max_rows: Some(fetch_limit),
                ..Default::default()
            };
            let (result, reusable) = self
                .run_statement(&mut conn, &sql, cancel.clone(), limits, false)
                .await;
            if reusable {
                conn.release();
            }
            result
        };

        // SELECT, (cached) structure and count each take their own pool
        // connection, so they run in parallel instead of back-to-back.
        // `max_rows` = LIMIT + 1 so the sentinel row never triggers KILL QUERY.
        let (results, structure, count) = tokio::join!(
            page_fut,
            self.cached_table_structure(request.schema.as_deref(), &request.table),
            count_fut,
        );

        let mut page = results?.pop().unwrap_or_else(empty_query_result);
        trim_page_sentinel(&mut page, request.limit);
        // No row id on MySQL: the structure is not needed to build the SELECT,
        // so it is still fetched in parallel.
        apply_page_structure(&mut page, &structure, true, false, &request.table);
        if let Some(cnt) = count {
            page.total_rows = cnt.count;
            page.total_rows_estimated = cnt.estimated;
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

        if !exact && !has_filter {
            if let Some(est_sql) = build_estimated_count_sql(schema, table, SqlDialect::MySql) {
                if let Ok(mut conn) = self.pool.get_conn().await {
                    if let Ok(Some(est)) = conn.query_first::<i64, _>(&est_sql).await {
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
        }

        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::MySql);
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        // Server-side limit: MariaDB treats `/*+ … */` as a plain comment, so it
        // needs SET STATEMENT; MySQL 5.7.8+ honours the optimizer hint.
        let bounded_sql = if self.is_mariadb {
            format!(
                "SET STATEMENT max_statement_time = {:.3} FOR {count_sql}",
                timeout_clamped as f64 / 1000.0
            )
        } else {
            count_sql.replacen(
                "SELECT COUNT(*)",
                &format!("SELECT /*+ MAX_EXECUTION_TIME({timeout_clamped}) */ COUNT(*)"),
                1,
            )
        };
        // Client-side guard (with a grace period so the server limit normally
        // fires first); on expiry the statement is KILLed, not just abandoned.
        let wait = Duration::from_millis(timeout_clamped + 1_000);

        let mut run = self.bounded_count(&bounded_sql, wait, &cancel).await?;
        if let CountRun::Failed(err) = &run {
            // Only an old server that rejects the hint / SET STATEMENT syntax
            // gets the plain query — still bounded client-side + KILL.
            if matches!(
                server_error_code(err),
                Some(ER_PARSE_ERROR | ER_NOT_SUPPORTED_YET)
            ) {
                run = self
                    .bounded_count(&count_sql, Duration::from_millis(timeout_clamped), &cancel)
                    .await?;
            }
        }

        let elapsed_ms = start.elapsed().as_millis() as u64;
        match run {
            CountRun::Done(total) => Ok(TableCountResult {
                count: total,
                estimated: false,
                timed_out: false,
                elapsed_ms,
            }),
            CountRun::TimedOut => Ok(TableCountResult {
                count: None,
                estimated: false,
                timed_out: true,
                elapsed_ms,
            }),
            CountRun::Cancelled => Err(DbError::Cancelled),
            CountRun::Failed(err) => Err(map_mysql_err(err)),
        }
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        locator: &RowLocator,
    ) -> DbResult<CellInspectorPayload> {
        let sql = full_cell_sql(schema, table, column, locator, SqlDialect::MySql)?;
        let mut conn = self.work_conn(&CancellationToken::new()).await?;
        let rows: Result<Vec<Row>, _> = conn.query(&sql).await;
        // Also after an error: dropping it would discard an open transaction.
        conn.release();
        let rows = rows.map_err(map_mysql_err)?;
        let val = take_single_cell(
            rows.into_iter()
                .map(|r| {
                    let cols = r.columns_ref().to_vec();
                    r.unwrap()
                        .into_iter()
                        .enumerate()
                        .take(1)
                        .map(|(idx, v)| mysql_val_to_db_value_typed(v, cols.get(idx), false))
                        .collect()
                })
                .collect(),
        )?;
        Ok(build_cell_inspector_payload(column, val))
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let res = self
            .execute_statement(
                &format!("EXPLAIN FORMAT=JSON {sql}"),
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

impl MySqlSession {
    /// Runs user / grid SQL, streaming at most `max_rows + 1` rows per result set.
    ///
    /// With `cap_selects`, a plain SELECT without its own LIMIT runs under
    /// `sql_select_limit = max_rows + 1` on the same connection, so the server
    /// stops by itself and nothing has to be killed or drained. Grid pages pass
    /// `false`: their SQL already carries `LIMIT n + 1`, and the two extra
    /// SET round trips would be pure overhead.
    ///
    /// Also returns whether `conn` may run another statement.
    async fn run_statement(
        &self,
        conn: &mut Conn,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
        cap_selects: bool,
    ) -> (DbResult<Vec<QueryResult>>, bool) {
        let start = Instant::now();
        let conn_id = conn.id();

        let max_rows = limits.max_rows.map(|m| m as usize);
        let grid = !limits.full_values;
        let explicit_limit = has_limit_keyword(sql);

        let mut select_limit_set = false;
        if let Some(limit) = max_rows.filter(|_| cap_selects && !explicit_limit) {
            if is_plain_select(sql) {
                select_limit_set = conn
                    .query_drop(format!("SET SESSION sql_select_limit = {}", limit + 1))
                    .await
                    .is_ok();
            }
        }

        let watcher = self.watch_cancel(&cancel, conn_id);

        let mut results = Vec::new();
        let query_res = async {
            let mut result_set = conn.query_iter(sql).await?;
            while !result_set.is_empty() {
                let cols_meta = column_metas(result_set.columns().as_deref().unwrap_or_default());

                if cols_meta.is_empty() {
                    // DDL (ALTER / DROP / CREATE ...) may change table structure.
                    self.structure_cache.clear();
                    let affected = result_set.affected_rows();
                    let _ = result_set.collect::<Row>().await?;
                    results.push(QueryResult {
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
                    });
                } else {
                    // U-01: Stream rows lazily and stop at `max_rows + 1`
                    let mut rows: Vec<Vec<DbValue>> =
                        Vec::with_capacity(max_rows.unwrap_or(256).min(10_000));
                    let mut has_more = false;

                    if let Some(mut stream) = result_set.stream::<Row>().await? {
                        while let Some(row_res) = stream.next().await {
                            let r = row_res?;
                            if let Some(limit) = max_rows {
                                if rows.len() >= limit {
                                    has_more = true;
                                    break;
                                }
                            }
                            let cols_ref = r.columns_ref().to_vec();
                            let vals: Vec<DbValue> = r
                                .unwrap()
                                .into_iter()
                                .enumerate()
                                .map(|(ci, v)| {
                                    mysql_val_to_db_value_typed(v, cols_ref.get(ci), grid)
                                })
                                .collect();
                            rows.push(vals);
                        }
                    }

                    results.push(QueryResult {
                        columns: cols_meta,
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
                    });

                    if has_more {
                        // With sql_select_limit in force the server has already
                        // stopped at max_rows + 1: just read the end packet.
                        // Otherwise (explicit LIMIT, SHOW, ...) kill the remainder
                        // first — awaited, so the KILL lands before this
                        // connection can be reused. A statement that may write
                        // (CALL, INSERT ... RETURNING) is never killed: that would
                        // undo or cut short its work, so its rows are just drained.
                        if (!select_limit_set || explicit_limit) && is_repeatable_read(sql) {
                            self.kill_query(conn_id).await;
                        }
                        let _ = result_set.drop_result().await;
                        return Ok(results);
                    }
                }
            }
            if results.is_empty() {
                results.push(QueryResult {
                    columns: vec![],
                    rows: vec![],
                    rows_affected: Some(result_set.affected_rows()),
                    total_rows: None,
                    total_rows_estimated: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    has_more: false,
                    message: Some(format!("{} row(s) affected", result_set.affected_rows())),
                    result_id: None,
                    row_identity_mode: None,
                    row_identity_columns: vec![],
                    row_locators: None,
                    metadata_warning: None,
                });
            }
            Ok::<Vec<QueryResult>, mysql_async::Error>(results)
        }
        .await;

        watcher.finish().await;
        let mut reusable = !matches!(&query_res, Err(err) if err.is_fatal());
        if select_limit_set && reusable {
            // Left in force, the limit would silently cut later results short.
            reusable = conn
                .query_drop("SET SESSION sql_select_limit = DEFAULT")
                .await
                .is_ok();
        }
        (query_res.map_err(map_mysql_err), reusable)
    }

    /// Sends the rows of the first result set of `sql` to `out` as they arrive.
    async fn stream_rows(
        &self,
        conn: &mut Conn,
        conn_id: u32,
        sql: &str,
        batch_rows: usize,
        out: &mpsc::Sender<RowBatch>,
    ) -> Result<(), mysql_async::Error> {
        let mut result_set = conn.query_iter(sql).await?;
        let columns = column_metas(result_set.columns().as_deref().unwrap_or_default());
        if !columns.is_empty() {
            let mut batcher = RowBatcher::new(columns, batch_rows);
            let mut receiver_gone = false;
            if let Some(mut stream) = result_set.stream::<Row>().await? {
                while let Some(row) = stream.next().await {
                    let r = row?;
                    let cols_ref = r.columns_ref().to_vec();
                    let vals = r
                        .unwrap()
                        .into_iter()
                        .enumerate()
                        .map(|(ci, v)| mysql_val_to_db_value_typed(v, cols_ref.get(ci), false))
                        .collect();
                    if let Some(batch) = batcher.push(vals) {
                        if out.send(batch).await.is_err() {
                            receiver_gone = true;
                            break;
                        }
                    }
                }
            }
            if receiver_gone {
                if is_repeatable_read(sql) {
                    self.kill_query(conn_id).await;
                }
                let _ = result_set.drop_result().await;
                return Ok(());
            }
            if let Some(batch) = batcher.finish() {
                let _ = out.send(batch).await;
            }
        }
        result_set.drop_result().await
    }

    /// Runs changes in order; with `atomic`, either all of them apply or none.
    async fn run_batch(
        &self,
        statements: &[CheckedStatement],
        atomic: bool,
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        let mut conn = self.work_conn(&cancel).await?;
        let watcher = self.watch_cancel(&cancel, conn.id());
        let scope = if atomic {
            match self.begin_scope(&mut conn).await {
                Ok(scope) => Some(scope),
                Err(err) => {
                    conn.release();
                    return Err(err);
                }
            }
        } else {
            None
        };
        let work = async {
            let mut total = 0u64;
            for (idx, stmt) in statements.iter().enumerate() {
                if cancel.is_cancelled() {
                    return Err(DbError::Cancelled);
                }
                conn.query_drop(stmt.sql.as_str())
                    .await
                    .map_err(map_mysql_err)?;
                // Matched rows (CLIENT_FOUND_ROWS); trigger changes are not counted.
                let n = conn.affected_rows();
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
        // Before the scope ends: a late KILL would hit the COMMIT / ROLLBACK.
        watcher.finish().await;
        let result = match scope {
            Some(scope) => self.end_scope(&mut conn, scope, work).await,
            None => work,
        };
        // A broken connection is noticed (and replaced) by its next user.
        conn.release();
        result
    }
}

fn column_metas(columns: &[mysql_async::Column]) -> Vec<ColumnMeta> {
    columns
        .iter()
        .map(|c| ColumnMeta {
            name: c.name_str().into_owned(),
            data_type: format!("{:?}", c.column_type()),
            nullable: true,
            is_primary_key: false,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_plain_selects() {
        assert!(is_plain_select("SELECT 1"));
        assert!(is_plain_select("  select * from t"));
        assert!(is_plain_select("/* hint */ SELECT 1"));
        assert!(is_plain_select(
            "-- note\nWITH x AS (SELECT 1) SELECT * FROM x"
        ));
        assert!(is_plain_select("# note\n(SELECT 1)"));
        assert!(!is_plain_select("UPDATE t SET a = 1"));
        assert!(!is_plain_select("SELECTED"));
        assert!(!is_plain_select("SHOW TABLES"));
        assert!(!is_plain_select("/* unterminated SELECT 1"));
    }

    #[test]
    fn detects_statements_that_leave_session_state() {
        for sql in [
            "SET @a = 1",
            "use shop",
            "/* x */ CREATE TEMPORARY TABLE t (a INT)",
            "LOCK TABLES t WRITE",
            "SELECT 'unterminated",
        ] {
            assert!(sets_session_state(sql), "{sql}");
        }
        for sql in [
            "SELECT 1",
            "CREATE TABLE t (a INT)",
            "INSERT INTO t VALUES (1)",
        ] {
            assert!(!sets_session_state(sql), "{sql}");
        }
    }

    #[test]
    fn insert_batches_are_bounded_by_rows_and_bytes() {
        let small: Vec<Vec<DbValue>> = (0..5).map(|i| vec![DbValue::int64(i)]).collect();
        let sql = build_insert_batches("INSERT INTO t VALUES ", &small, 2, SqlDialect::MySql);
        assert_eq!(
            sql,
            [
                "INSERT INTO t VALUES (0), (1)",
                "INSERT INTO t VALUES (2), (3)",
                "INSERT INTO t VALUES (4)"
            ]
        );
        let wide = vec![vec![DbValue::Text("x".repeat(500 * 1024))]; 3];
        let sql = build_insert_batches("INSERT INTO t VALUES ", &wide, 500, SqlDialect::MySql);
        assert_eq!(sql.len(), 3);
    }

    #[test]
    fn detects_limit_keyword() {
        assert!(has_limit_keyword("SELECT * FROM t LIMIT 10"));
        assert!(has_limit_keyword("select * from t limit 5,10"));
        assert!(!has_limit_keyword("SELECT limited FROM t"));
        assert!(!has_limit_keyword("SELECT * FROM rate_limit"));
    }

    #[test]
    fn bytes_cells_avoid_copies_but_keep_content() {
        assert_eq!(
            mysql_val_to_db_value(Value::Bytes(b"abc".to_vec()), true),
            DbValue::Text("abc".into())
        );
        let bin = vec![0xff, 0x00, 0xfe];
        assert_eq!(
            mysql_val_to_db_value(Value::Bytes(bin.clone()), false),
            DbValue::bytes(&bin)
        );
        let big = vec![0xffu8; plc_db_core::LARGE_CELL_PREVIEW_BYTES + 1];
        assert!(matches!(
            mysql_val_to_db_value(Value::Bytes(big.clone()), true),
            DbValue::Truncated { .. }
        ));
        assert_eq!(
            mysql_val_to_db_value(Value::Bytes(big.clone()), false),
            DbValue::bytes(&big)
        );
    }
}
