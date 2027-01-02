use crate::{
    apply_page_structure, build_cell_inspector_payload, build_insert_batches, empty_query_result,
    full_cell_sql, group_cached_tables, open_transaction_error, take_single_cell, tls::path_option,
    trim_page_sentinel, StructureCache,
};
use async_trait::async_trait;
use futures::TryStreamExt;
use plc_db_core::{
    CachedColumnMeta, CellInspectorPayload, CheckedStatement, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef, IndexDef,
    PartitionInfo, PrimaryKeyDef, QueryResult, RoutineDef, RowBatch, RowBatcher, RowLocator,
    SchemaCache, SchemaInfo, SequenceDef, SslMode, TableCountResult, TableDataRequest, TableKind,
    TableRef, TableStructure, TableSummary, TransactionState, TriggerDef, TypeDef,
    UniqueConstraintDef, LARGE_CELL_PREVIEW_BYTES,
};
use plc_db_sql::{
    build_count_sql, build_estimated_count_sql, build_select_page_sql_with_keyset,
    is_repeatable_read, sql_keywords, SqlDialect,
};
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tiberius::{
    AuthMethod, Client, ColumnData, Config, EncryptionLevel, QueryItem, QueryStream, Row,
};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex, MutexGuard};
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;

pub struct MssqlDriver;

fn mssql_fk_action(desc: &str) -> Option<String> {
    match desc {
        "CASCADE" => Some("CASCADE".into()),
        "SET_NULL" => Some("SET NULL".into()),
        "SET_DEFAULT" => Some("SET DEFAULT".into()),
        _ => None,
    }
}

type TdsClient = Client<Compat<TcpStream>>;

pub struct MssqlSession {
    /// `None` after the connection was dropped on purpose (early stop / cancel /
    /// count timeout); reopened lazily by [`MssqlSession::lock_client`].
    client: Mutex<Option<TdsClient>>,
    tds_config: Config,
    database: Option<String>,
    read_only: bool,
    structure_cache: StructureCache,
    /// Database selected by the user (`USE x`), so a reconnect lands in the same place.
    current_db: std::sync::Mutex<Option<String>>,
    /// Last known `@@TRANCOUNT > 0` (probed after batches that may open / close one).
    in_transaction: AtomicBool,
    /// The batch history may have created connection-scoped state a reconnect would
    /// silently lose (#temp tables, implicit transactions).
    sticky_state: AtomicBool,
    /// `SET ROWCOUNT n` was sent and not confirmed reset (cancelled SELECT on a
    /// connection that must be kept): undone before the next statement runs.
    rowcount_dirty: AtomicBool,
}

/// True for read-only SELECT / WITH queries where `SET ROWCOUNT` can safely cap
/// the output server-side.
///
/// ROWCOUNT is a session setting that also limits statements inside the functions
/// a query calls, and the source rows of `FOR JSON` / `FOR XML`, which would
/// silently change the result. Queries that visibly do either are not capped, and
/// neither are batches that mention `ROWCOUNT` themselves. (A function hidden
/// inside a view cannot be seen from here.)
fn can_cap_with_rowcount(sql: &str) -> bool {
    if !is_repeatable_read(sql) || calls_user_function(sql) {
        return false;
    }
    let Some(words) = sql_keywords(sql) else {
        return false;
    };
    matches!(words.first().map(String::as_str), Some("SELECT" | "WITH"))
        && !words.iter().any(|w| w == "ROWCOUNT")
        && !words
            .windows(2)
            .any(|w| w[0] == "FOR" && matches!(w[1].as_str(), "JSON" | "XML"))
}

/// Whether `sql` seems to call a user-defined function: `schema.fn(...)`, or
/// `FROM / JOIN / APPLY fn(...)`. May report a call that is only text inside a
/// literal, which merely turns the server-side cap off.
fn calls_user_function(sql: &str) -> bool {
    let is_ident = |c: char| c.is_alphanumeric() || matches!(c, '_' | '@' | '#' | '$' | '"');
    sql.match_indices('(').any(|(open, _)| {
        let before = sql[..open].trim_end();
        // `[a name]` may hold spaces; a bare name ends at the first other character.
        let bracket = before.ends_with(']').then(|| before.rfind('[')).flatten();
        let head = bracket.map_or_else(|| before.trim_end_matches(is_ident), |i| &before[..i]);
        if head.len() == before.len() {
            return false;
        }
        let head = head.trim_end();
        if head.ends_with('.') {
            return true;
        }
        let word = head.trim_end_matches(|c: char| c.is_ascii_alphabetic());
        matches!(
            head[word.len()..].to_ascii_uppercase().as_str(),
            "FROM" | "JOIN" | "APPLY"
        )
    })
}

/// Undoes a `SET ROWCOUNT` left behind by a cancelled statement. The first call
/// after a cancel also reads the rest of the old response, so callers that can
/// be cancelled run this inside their cancellable future.
async fn clear_rowcount(
    client: &mut TdsClient,
    dirty: &AtomicBool,
) -> Result<(), tiberius::error::Error> {
    if dirty.load(Ordering::Relaxed) {
        client
            .simple_query("SET ROWCOUNT 0")
            .await?
            .into_results()
            .await?;
        dirty.store(false, Ordering::Relaxed);
    }
    Ok(())
}

impl MssqlSession {
    /// Rolls a failed batch back, remembering whether the user's transaction survived.
    async fn undo(&self, client: &mut TdsClient, scope: TxScope) {
        let open = rollback_scope(client, scope).await;
        self.in_transaction.store(open, Ordering::Relaxed);
    }

    /// Runs user / grid SQL, streaming at most `max_rows + 1` rows per result set.
    ///
    /// With `cap_selects`, a plain read-only SELECT runs under
    /// `SET ROWCOUNT (max_rows + 1)` (reset to `0` right after), so SQL Server
    /// stops producing rows on its own: no connection drop/reconnect is needed on
    /// stateless sessions, and open-transaction / `#temp` sessions do not have to
    /// drain millions of unread rows over the wire. Grid pages pass `false`
    /// because their SQL already carries `OFFSET ... FETCH NEXT`.
    async fn run_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
        cap_selects: bool,
    ) -> DbResult<Vec<QueryResult>> {
        let start = Instant::now();
        if may_change_structure(sql) {
            self.structure_cache.clear();
        }
        let mut guard = self.lock_client_raw().await?;
        let discardable = self.can_discard_connection();
        // Dropping the connection at the row limit aborts the statement: fine for
        // a read, but EXEC / `... OUTPUT` must run to the end, so those drain.
        let stop_early = discardable && is_repeatable_read(sql);
        let client = live(&mut guard)?;
        let max_rows = limits.max_rows.map(|m| m as usize);
        let grid = !limits.full_values;
        // Set when rows were left unread on the wire (early stop at `max_rows`).
        let mut left_pending = false;

        let rowcount_cap = max_rows
            .filter(|&m| cap_selects && m < i32::MAX as usize && can_cap_with_rowcount(sql))
            .map(|m| m + 1);
        let rowcount_dirty = &self.rowcount_dirty;

        let fut = async {
            clear_rowcount(client, rowcount_dirty)
                .await
                .map_err(map_tds_err)?;
            let mut rowcount_set = false;
            if let Some(cap) = rowcount_cap {
                // Marked first: a cancel can hit between sending and the reply.
                rowcount_dirty.store(true, Ordering::Relaxed);
                if let Ok(stream) = client.simple_query(format!("SET ROWCOUNT {cap}")).await {
                    rowcount_set = stream.into_results().await.is_ok();
                }
            }
            // U-01: Stream QueryItems from tiberius and stop at max_rows + 1
            let mut stream = client.simple_query(sql).await.map_err(map_tds_err)?;
            let mut out: Vec<QueryResult> = Vec::new();
            let mut current_cols: Option<Vec<ColumnMeta>> = None;
            let mut current_rows: Vec<Vec<DbValue>> = Vec::new();
            let mut current_has_more = false;

            while let Some(item) = stream.try_next().await.map_err(map_tds_err)? {
                match item {
                    QueryItem::Metadata(meta) => {
                        if let Some(cols) = current_cols.take() {
                            out.push(QueryResult {
                                columns: cols,
                                rows: std::mem::take(&mut current_rows),
                                rows_affected: None,
                                total_rows: None,
                                total_rows_estimated: false,
                                elapsed_ms: start.elapsed().as_millis() as u64,
                                has_more: current_has_more,
                                message: None,
                                result_id: None,
                                row_identity_mode: None,
                                row_identity_columns: vec![],
                                row_locators: None,
                                metadata_warning: None,
                            });
                            current_has_more = false;
                        }
                        current_cols = Some(column_metas(meta.columns()));
                    }
                    QueryItem::Row(row) => {
                        if current_cols.is_none() {
                            current_cols = Some(column_metas(row.columns()));
                        }
                        if let Some(limit) = max_rows {
                            if current_rows.len() >= limit {
                                current_has_more = true;
                                if rowcount_set {
                                    // Server already capped output at `limit + 1`:
                                    // drain only the trailing DONE token so the
                                    // connection stays warm and reusable.
                                    while stream.try_next().await.map_err(map_tds_err)?.is_some() {}
                                    break;
                                }
                                if stop_early {
                                    // The connection is dropped below instead of
                                    // draining the remaining rows.
                                    left_pending = true;
                                    break;
                                }
                                // Open transaction / #temp state, or a statement
                                // that must finish: keep the connection, so the
                                // rest must be read off the wire.
                                while stream.try_next().await.map_err(map_tds_err)?.is_some() {}
                                break;
                            }
                        }
                        current_rows.push(row_to_values(row, grid));
                    }
                }
            }

            if let Some(cols) = current_cols {
                out.push(QueryResult {
                    columns: cols,
                    rows: current_rows,
                    rows_affected: None,
                    total_rows: None,
                    total_rows_estimated: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    has_more: current_has_more,
                    message: None,
                    result_id: None,
                    row_identity_mode: None,
                    row_identity_columns: vec![],
                    row_locators: None,
                    metadata_warning: None,
                });
            }

            drop(stream);

            if out.is_empty() {
                // Capture actual affected row count from SQL Server's @@ROWCOUNT (P2-03).
                let affected = if !is_repeatable_read(sql) {
                    match client
                        .simple_query("SELECT CAST(@@ROWCOUNT AS BIGINT)")
                        .await
                    {
                        Ok(s) => s
                            .into_first_result()
                            .await
                            .ok()
                            .and_then(|rows| rows.first().and_then(|r| r.get::<i64, _>(0)))
                            .map(|n| n.max(0) as u64)
                            .unwrap_or(0),
                        Err(_) => 0,
                    }
                } else {
                    0
                };
                out.push(QueryResult {
                    columns: vec![],
                    rows: vec![],
                    rows_affected: Some(affected),
                    total_rows: None,
                    total_rows_estimated: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    has_more: false,
                    message: Some(format!(
                        "Command completed successfully ({affected} row(s) affected)"
                    )),
                    result_id: None,
                    row_identity_mode: None,
                    row_identity_columns: vec![],
                    row_locators: None,
                    metadata_warning: None,
                });
            }
            Ok::<Vec<QueryResult>, DbError>(out)
        };

        let res = tokio::select! {
            _ = cancel.cancelled() => None,
            res = fut => Some(res),
        };
        match res {
            None => {
                // Dropping the TCP connection is the only way to stop the server
                // side, but it would roll back an open transaction / lose #temp
                // tables: those sessions keep it, and `rowcount_dirty` makes the
                // next statement undo SET ROWCOUNT first.
                if discardable {
                    *guard = None;
                }
                Err(DbError::Cancelled)
            }
            Some(res) => {
                if left_pending {
                    *guard = None;
                } else if let Some(client) = guard.as_mut() {
                    if clear_rowcount(client, rowcount_dirty).await.is_err() {
                        // Still marked dirty, so a kept connection retries the
                        // reset before running anything else.
                        if discardable {
                            *guard = None;
                        }
                        return res;
                    }
                    self.track_session_state(client, sql, res.is_ok()).await;
                }
                res
            }
        }
    }

    /// Table structure for grid annotations, served from a short TTL cache.
    async fn cached_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let schema_key = schema.unwrap_or("dbo");
        if let Some(hit) = self.structure_cache.get(schema_key, table) {
            return Ok(hit);
        }
        let structure = self.get_table_structure(schema, table).await?;
        self.structure_cache.put(schema_key, table, &structure);
        Ok(structure)
    }

    /// Locks the session connection with no `SET ROWCOUNT` left active on it.
    async fn lock_client(&self) -> DbResult<MutexGuard<'_, Option<TdsClient>>> {
        let mut guard = self.lock_client_raw().await?;
        clear_rowcount(live(&mut guard)?, &self.rowcount_dirty)
            .await
            .map_err(map_tds_err)?;
        Ok(guard)
    }

    /// Locks the session connection, reconnecting first if it was dropped. The
    /// caller must run [`clear_rowcount`] before its own statement.
    async fn lock_client_raw(&self) -> DbResult<MutexGuard<'_, Option<TdsClient>>> {
        let mut guard = self.client.lock().await;
        if guard.is_none() {
            let mut cfg = self.tds_config.clone();
            if let Some(db) = self.current_db.lock().ok().and_then(|g| g.clone()) {
                cfg.database(db);
            }
            *guard = Some(open_client(cfg).await?);
            self.in_transaction.store(false, Ordering::Relaxed);
            self.sticky_state.store(false, Ordering::Relaxed);
            self.rowcount_dirty.store(false, Ordering::Relaxed);
        }
        Ok(guard)
    }

    /// Whether the connection may be thrown away instead of drained. tiberius 0.12
    /// has no TDS Attention (cancel): after an early stop / dropped future the next
    /// request first reads every remaining packet of the old result (GBs for a
    /// `SELECT *` on a big table). Reconnecting is one handshake, but it would lose
    /// an open transaction or #temp tables, so those sessions keep draining.
    fn can_discard_connection(&self) -> bool {
        !self.in_transaction.load(Ordering::Relaxed) && !self.sticky_state.load(Ordering::Relaxed)
    }

    /// Records connection-scoped state after a batch (see `sticky_state`).
    async fn track_session_state(&self, client: &mut TdsClient, sql: &str, ok: bool) {
        let upper = sql.to_ascii_uppercase();
        if sql.contains('#') || upper.contains("IMPLICIT_TRANSACTIONS") {
            self.sticky_state.store(true, Ordering::Relaxed);
        }
        let may_touch_tx =
            upper.contains("TRAN") || upper.contains("COMMIT") || upper.contains("ROLLBACK");
        if !(may_change_structure(sql) || may_touch_tx || upper.contains("USE ")) {
            return;
        }
        if !ok {
            // The batch failed part-way: assume a transaction may still be open
            // until the next successful probe says otherwise.
            if may_touch_tx {
                self.in_transaction.store(true, Ordering::Relaxed);
            }
            return;
        }
        let probe = async {
            client
                .simple_query("SELECT @@TRANCOUNT, DB_NAME()")
                .await?
                .into_first_result()
                .await
        };
        match probe.await {
            Ok(rows) => {
                if let Some(row) = rows.first() {
                    let trancount = row.get::<i32, _>(0).unwrap_or(0);
                    self.in_transaction.store(trancount > 0, Ordering::Relaxed);
                    if let (Some(db), Ok(mut cur)) = (row.get::<&str, _>(1), self.current_db.lock())
                    {
                        *cur = Some(db.to_string());
                    }
                }
            }
            Err(_) => self.in_transaction.store(may_touch_tx, Ordering::Relaxed),
        }
    }
}

async fn open_client(tds: Config) -> DbResult<TdsClient> {
    let tcp = TcpStream::connect(tds.get_addr())
        .await
        .map_err(|e| DbError::ConnectionFailed(format!("MSSQL TCP connect failed: {e}")))?;
    tcp.set_nodelay(true)?;
    Client::connect(tds, tcp.compat_write())
        .await
        .map_err(|e| DbError::ConnectionFailed(format!("MSSQL TDS handshake failed: {e}")))
}

/// The live client behind a guard returned by [`MssqlSession::lock_client`].
fn live(slot: &mut Option<TdsClient>) -> DbResult<&mut TdsClient> {
    slot.as_mut()
        .ok_or_else(|| DbError::ConnectionFailed("MSSQL connection is not open".into()))
}

/// Collects a multi-SELECT batch into exactly `count` result sets, keyed by each
/// row's result index. (tiberius' `into_results` silently drops an EMPTY result
/// set in the middle of a batch, which would shift every later set by one.)
async fn collect_result_sets(
    mut stream: QueryStream<'_>,
    count: usize,
) -> DbResult<std::vec::IntoIter<Vec<Row>>> {
    let mut sets: Vec<Vec<Row>> = (0..count).map(|_| Vec::new()).collect();
    while let Some(item) = stream.try_next().await.map_err(map_tds_err)? {
        if let QueryItem::Row(row) = item {
            if let Some(set) = sets.get_mut(row.result_index()) {
                set.push(row);
            }
        }
    }
    Ok(sets.into_iter())
}

/// Runs one DML statement and returns the rows affected by THAT statement:
/// `@@ROWCOUNT` read right after it, instead of `ExecuteResult::total()`, which
/// also adds the `DONEINPROC` counts of triggers lacking `SET NOCOUNT ON` (U2-03).
async fn execute_counted(client: &mut TdsClient, sql: &str) -> DbResult<u64> {
    let batch = format!("{sql};\nSELECT CAST(@@ROWCOUNT AS BIGINT) AS plc_rowcount;");
    let sets = client
        .simple_query(batch)
        .await
        .map_err(map_tds_err)?
        .into_results()
        .await
        .map_err(map_tds_err)?;
    let count = sets
        .last()
        .and_then(|set| set.first())
        .and_then(|row| row.get::<i64, _>(0))
        .unwrap_or(0);
    Ok(u64::try_from(count).unwrap_or(0))
}

/// Runs a batch whose rows do not matter, draining the response so the connection
/// stays usable.
async fn run_quietly(client: &mut TdsClient, sql: &str) -> DbResult<()> {
    client
        .simple_query(sql)
        .await
        .map_err(map_tds_err)?
        .into_results()
        .await
        .map_err(map_tds_err)?;
    Ok(())
}

/// Transaction around a batch of changes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TxScope {
    Own,
    /// A savepoint in the transaction the user has open. A plain `ROLLBACK` would
    /// undo that whole transaction, whatever the nesting level.
    Savepoint,
}

async fn begin_scope(client: &mut TdsClient) -> DbResult<TxScope> {
    let rows = client
        .simple_query(
            "DECLARE @open INT = @@TRANCOUNT; \
             IF @open > 0 SAVE TRANSACTION plc_batch; ELSE BEGIN TRANSACTION; \
             SELECT @open",
        )
        .await
        .map_err(map_tds_err)?
        .into_first_result()
        .await
        .map_err(map_tds_err)?;
    let open = rows.first().and_then(|r| r.get::<i32, _>(0)).unwrap_or(0);
    Ok(if open > 0 {
        TxScope::Savepoint
    } else {
        TxScope::Own
    })
}

async fn commit_scope(client: &mut TdsClient, scope: TxScope) -> DbResult<()> {
    match scope {
        TxScope::Own => run_quietly(client, "COMMIT TRANSACTION").await,
        TxScope::Savepoint => Ok(()),
    }
}

/// Returns whether a transaction is still open afterwards.
async fn rollback_scope(client: &mut TdsClient, scope: TxScope) -> bool {
    let sql = match scope {
        TxScope::Own => "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION; SELECT @@TRANCOUNT",
        // An error that dooms the transaction (XACT_STATE -1) leaves nothing to
        // save: only a full rollback is allowed then.
        TxScope::Savepoint => {
            "IF XACT_STATE() = -1 ROLLBACK TRANSACTION; \
             ELSE IF XACT_STATE() = 1 ROLLBACK TRANSACTION plc_batch; \
             SELECT @@TRANCOUNT"
        }
    };
    let open = async {
        let rows = client.simple_query(sql).await?.into_first_result().await?;
        Ok::<_, tiberius::error::Error>(rows.first().and_then(|r| r.get::<i32, _>(0)))
    };
    // Unknown after an error: assume nothing changed.
    open.await
        .ok()
        .flatten()
        .map_or(scope == TxScope::Savepoint, |count| count > 0)
}

/// Anything that is not a plain read may change table structure.
fn may_change_structure(sql: &str) -> bool {
    let head = sql.trim_start().get(..6).unwrap_or("").to_ascii_uppercase();
    !(head.starts_with("SELECT") || head.starts_with("WITH"))
}

#[async_trait]
impl DbDriver for MssqlDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Mssql
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let mut tds = Config::new();
        tds.host(config.effective_host());
        tds.port(config.effective_port());
        if let Some(db) = &config.database {
            tds.database(db);
        }
        tds.authentication(AuthMethod::sql_server(
            config.username.as_deref().unwrap_or("sa"),
            config.password.as_deref().unwrap_or_default(),
        ));
        match config.ssl.mode {
            SslMode::Disable => tds.encryption(EncryptionLevel::NotSupported),
            _ => tds.encryption(EncryptionLevel::Required),
        }
        if config.ssl.accept_invalid_certs {
            tds.trust_cert();
        } else if let Some(ca) = path_option(&config.ssl.ca_cert_path) {
            tds.trust_cert_ca(ca);
        }

        let client = open_client(tds.clone()).await?;

        Ok(Arc::new(MssqlSession {
            client: Mutex::new(Some(client)),
            tds_config: tds,
            database: config.database.clone(),
            read_only: config.read_only,
            structure_cache: StructureCache::default(),
            current_db: std::sync::Mutex::new(config.database.clone()),
            in_transaction: AtomicBool::new(false),
            sticky_state: AtomicBool::new(false),
            rowcount_dirty: AtomicBool::new(false),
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
            message: "Successfully connected to SQL Server".into(),
        })
    }
}

fn map_tds_err(err: tiberius::error::Error) -> DbError {
    let line = match &err {
        tiberius::error::Error::Server(tok) => Some(tok.line()),
        _ => None,
    };
    DbError::QueryFailed {
        message: err.to_string(),
        line,
        col: None,
        detail: None,
    }
}

/// Converts one owned TDS cell. `grid` turns large text / binary into a preview
/// without copying (or base64-encoding) the whole payload first.
fn tds_col_to_db_value(col: ColumnData<'static>, grid: bool) -> DbValue {
    use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime};
    use tiberius::FromSqlOwned;

    fn text(s: Cow<'static, str>, grid: bool) -> DbValue {
        if grid && s.len() > LARGE_CELL_PREVIEW_BYTES {
            DbValue::text_for_grid(&s)
        } else {
            DbValue::Text(s.into_owned())
        }
    }

    match col {
        ColumnData::U8(Some(v)) => DbValue::int64(i64::from(v)),
        ColumnData::I16(Some(v)) => DbValue::int64(i64::from(v)),
        ColumnData::I32(Some(v)) => DbValue::int64(i64::from(v)),
        ColumnData::I64(Some(v)) => DbValue::int64(v),
        ColumnData::F32(Some(v)) => DbValue::Float64(f64::from(v)),
        ColumnData::F64(Some(v)) => DbValue::Float64(v),
        ColumnData::Bit(Some(b)) => DbValue::Bool(b),
        ColumnData::String(Some(s)) => text(s, grid),
        ColumnData::Guid(Some(g)) => DbValue::Uuid(g.to_string()),
        ColumnData::Binary(Some(b)) if grid => DbValue::bytes_for_grid(&b),
        ColumnData::Binary(Some(b)) => DbValue::bytes(&b),
        ColumnData::Numeric(Some(n)) => DbValue::Decimal(n.to_string()),
        ColumnData::Xml(Some(x)) => text(Cow::Owned(x.into_owned().into_string()), grid),
        // Date / time types (tiberius `chrono` + `tds73` features): these were all
        // rendered as NULL before, which also made such rows uneditable.
        c @ (ColumnData::DateTime(Some(_))
        | ColumnData::SmallDateTime(Some(_))
        | ColumnData::DateTime2(Some(_))) => NaiveDateTime::from_sql_owned(c)
            .ok()
            .flatten()
            .map(|t| DbValue::Timestamp(t.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
            .unwrap_or(DbValue::Null),
        c @ ColumnData::Date(Some(_)) => NaiveDate::from_sql_owned(c)
            .ok()
            .flatten()
            .map(|d| DbValue::Date(d.format("%Y-%m-%d").to_string()))
            .unwrap_or(DbValue::Null),
        c @ ColumnData::Time(Some(_)) => NaiveTime::from_sql_owned(c)
            .ok()
            .flatten()
            .map(|t| DbValue::Time(t.format("%H:%M:%S%.f").to_string()))
            .unwrap_or(DbValue::Null),
        c @ ColumnData::DateTimeOffset(Some(_)) => DateTime::<FixedOffset>::from_sql_owned(c)
            .ok()
            .flatten()
            .map(|t| DbValue::Timestamp(t.format("%Y-%m-%d %H:%M:%S%.f %:z").to_string()))
            .unwrap_or(DbValue::Null),
        _ => DbValue::Null,
    }
}

/// Consumes a row (no per-cell `cells().nth(i)` scan, no second copy of strings).
fn row_to_values(row: Row, grid: bool) -> Vec<DbValue> {
    row.into_iter()
        .map(|c| tds_col_to_db_value(c, grid))
        .collect()
}

fn column_metas(cols: &[tiberius::Column]) -> Vec<ColumnMeta> {
    cols.iter()
        .map(|c| ColumnMeta {
            name: c.name().to_string(),
            data_type: format!("{:?}", c.column_type()),
            nullable: true,
            is_primary_key: false,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        })
        .collect()
}

#[async_trait]
impl DbSession for MssqlSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Mssql
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        client
            .simple_query("SELECT 1")
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(())
    }

    async fn server_version(&self) -> DbResult<String> {
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .simple_query("SELECT @@VERSION")
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        let ver = rows
            .first()
            .and_then(|r| r.get::<&str, _>(0))
            .unwrap_or("SQL Server")
            .lines()
            .next()
            .unwrap_or("SQL Server")
            .to_string();
        Ok(ver)
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .simple_query("SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name")
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .filter_map(|r| r.get::<&str, _>(0).map(ToString::to_string))
            .map(|name| DatabaseInfo {
                is_default: self.database.as_deref() == Some(name.as_str()),
                name,
                size_bytes: None,
            })
            .collect())
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .simple_query(
                "SELECT name FROM sys.schemas \
                 WHERE name NOT IN ( \
                     'sys', 'INFORMATION_SCHEMA', 'guest', \
                     'db_owner', 'db_accessadmin', 'db_securityadmin', 'db_ddladmin', \
                     'db_backupoperator', 'db_datareader', 'db_datawriter', \
                     'db_denydatareader', 'db_denydatawriter' \
                 ) ORDER BY name",
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .filter_map(|r| r.get::<&str, _>(0).map(ToString::to_string))
            .map(|name| SchemaInfo {
                name,
                database: self.database.clone(),
            })
            .collect())
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .query(
                "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE, \
                        CAST(CASE WHEN EXISTS ( \
                            SELECT 1 FROM sys.partitions p \
                            WHERE p.object_id = o.object_id AND p.index_id IN (0, 1) \
                            GROUP BY p.object_id HAVING COUNT(*) > 1 \
                        ) THEN 1 ELSE 0 END AS BIT) \
                 FROM INFORMATION_SCHEMA.TABLES t \
                 LEFT JOIN sys.schemas s ON s.name = t.TABLE_SCHEMA \
                 LEFT JOIN sys.objects o ON o.schema_id = s.schema_id AND o.name = t.TABLE_NAME \
                 WHERE t.TABLE_SCHEMA = @P1 ORDER BY t.TABLE_TYPE, t.TABLE_NAME",
                &[&target_schema],
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let s = r.get::<&str, _>(0).unwrap_or("dbo").to_string();
                let n = r.get::<&str, _>(1).unwrap_or_default().to_string();
                let t = r.get::<&str, _>(2).unwrap_or("BASE TABLE");
                let is_part = r.get::<bool, _>(3).unwrap_or(false);
                TableSummary {
                    schema: Some(s),
                    name: n,
                    kind: if t.contains("VIEW") {
                        TableKind::View
                    } else {
                        TableKind::Table
                    },
                    row_count_estimate: None,
                    comment: None,
                    is_partitioned: is_part,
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
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .query(
                "SELECT tr.name, OBJECT_NAME(tr.parent_id), \
                        CASE WHEN tr.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END, \
                        OBJECT_DEFINITION(tr.object_id) \
                 FROM sys.triggers tr \
                 JOIN sys.objects o ON o.object_id = tr.parent_id \
                 JOIN sys.schemas s ON s.schema_id = o.schema_id \
                 WHERE s.name = @P1 AND tr.is_ms_shipped = 0 \
                 ORDER BY tr.name",
                &[&target_schema],
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .map(|r| TriggerDef {
                name: r.get::<&str, _>(0).unwrap_or_default().to_string(),
                table_name: r.get::<&str, _>(1).unwrap_or_default().to_string(),
                timing: r.get::<&str, _>(2).unwrap_or("AFTER").to_string(),
                event: String::new(),
                definition: r.get::<&str, _>(3).map(ToString::to_string),
            })
            .collect())
    }

    async fn list_routines(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<RoutineDef>> {
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .query(
                "SELECT s.name, o.name, \
                        CASE o.type WHEN 'P' THEN 'PROCEDURE' ELSE 'FUNCTION' END \
                 FROM sys.objects o \
                 JOIN sys.schemas s ON s.schema_id = o.schema_id \
                 WHERE s.name = @P1 AND o.type IN ('P', 'FN', 'IF', 'TF') AND o.is_ms_shipped = 0 \
                 ORDER BY o.name",
                &[&target_schema],
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .map(|r| RoutineDef {
                schema: r.get::<&str, _>(0).map(ToString::to_string),
                name: r.get::<&str, _>(1).unwrap_or_default().to_string(),
                kind: r.get::<&str, _>(2).unwrap_or("PROCEDURE").to_string(),
                return_type: None,
            })
            .collect())
    }

    async fn list_sequences(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<SequenceDef>> {
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .query(
                "SELECT s.name, seq.name, TYPE_NAME(seq.system_type_id), \
                        CAST(seq.start_value AS NVARCHAR(64)), \
                        CAST(seq.increment AS NVARCHAR(64)), \
                        CAST(seq.current_value AS NVARCHAR(64)), \
                        CAST(seq.is_cycling AS BIT) \
                 FROM sys.sequences seq \
                 JOIN sys.schemas s ON s.schema_id = seq.schema_id \
                 WHERE s.name = @P1 \
                 ORDER BY seq.name",
                &[&target_schema],
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .map(|r| SequenceDef {
                schema: r.get::<&str, _>(0).map(ToString::to_string),
                name: r.get::<&str, _>(1).unwrap_or_default().to_string(),
                data_type: r.get::<&str, _>(2).map(ToString::to_string),
                start_value: r.get::<&str, _>(3).map(ToString::to_string),
                increment_by: r.get::<&str, _>(4).map(ToString::to_string),
                last_value: r.get::<&str, _>(5).map(ToString::to_string),
                is_cycle: r.get::<bool, _>(6),
            })
            .collect())
    }

    async fn list_types(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TypeDef>> {
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .query(
                "SELECT s.name, t.name, \
                        CASE WHEN t.is_table_type = 1 THEN 'TABLE TYPE' ELSE 'ALIAS' END, \
                        TYPE_NAME(t.system_type_id) \
                 FROM sys.types t \
                 JOIN sys.schemas s ON s.schema_id = t.schema_id \
                 WHERE s.name = @P1 AND t.is_user_defined = 1 \
                 ORDER BY t.name",
                &[&target_schema],
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .map(|r| TypeDef {
                schema: r.get::<&str, _>(0).map(ToString::to_string),
                name: r.get::<&str, _>(1).unwrap_or_default().to_string(),
                kind: r.get::<&str, _>(2).unwrap_or("ALIAS").to_string(),
                definition: r.get::<&str, _>(3).map(ToString::to_string),
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;

        // One batch = one round-trip for columns, PK, FKs and indexes
        // (the session has a single connection, so 4 sequential queries
        // also blocked every other operation for 4 round-trips).
        let sets = client
            .query(
                "SELECT c.COLUMN_NAME, \
                        CASE \
                            WHEN c.CHARACTER_MAXIMUM_LENGTH IS NOT NULL THEN \
                                c.DATA_TYPE + '(' + CASE WHEN c.CHARACTER_MAXIMUM_LENGTH = -1 THEN 'MAX' ELSE CAST(c.CHARACTER_MAXIMUM_LENGTH AS NVARCHAR(10)) END + ')' \
                            WHEN c.DATA_TYPE IN ('decimal', 'numeric') AND c.NUMERIC_PRECISION IS NOT NULL THEN \
                                c.DATA_TYPE + '(' + CAST(c.NUMERIC_PRECISION AS NVARCHAR(10)) + ',' + CAST(ISNULL(c.NUMERIC_SCALE, 0) AS NVARCHAR(10)) + ')' \
                            ELSE c.DATA_TYPE \
                        END, \
                        c.IS_NULLABLE, c.COLUMN_DEFAULT, c.ORDINAL_POSITION, \
                        CAST(ep.value AS NVARCHAR(MAX)) AS COLUMN_COMMENT, \
                        CAST(ISNULL(sc.is_identity, 0) AS BIT) \
                 FROM INFORMATION_SCHEMA.COLUMNS c \
                 LEFT JOIN sys.schemas s ON s.name = c.TABLE_SCHEMA \
                 LEFT JOIN sys.objects o ON o.schema_id = s.schema_id AND o.name = c.TABLE_NAME \
                 LEFT JOIN sys.columns sc ON sc.object_id = o.object_id AND sc.name = c.COLUMN_NAME \
                 LEFT JOIN sys.extended_properties ep \
                   ON ep.major_id = o.object_id AND ep.minor_id = sc.column_id \
                  AND ep.class = 1 AND ep.name = 'MS_Description' \
                 WHERE c.TABLE_SCHEMA = @P1 AND c.TABLE_NAME = @P2 ORDER BY c.ORDINAL_POSITION; \
                 SELECT kcu.COLUMN_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @P1 AND tc.TABLE_NAME = @P2 ORDER BY kcu.ORDINAL_POSITION; \
                 SELECT fk.name, c1.name, s2.name, t2.name, c2.name, fk.update_referential_action_desc, fk.delete_referential_action_desc \
                 FROM sys.foreign_keys fk \
                 JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id \
                 JOIN sys.tables t1 ON fkc.parent_object_id = t1.object_id \
                 JOIN sys.schemas s1 ON t1.schema_id = s1.schema_id \
                 JOIN sys.columns c1 ON fkc.parent_object_id = c1.object_id AND fkc.parent_column_id = c1.column_id \
                 JOIN sys.tables t2 ON fkc.referenced_object_id = t2.object_id \
                 JOIN sys.schemas s2 ON t2.schema_id = s2.schema_id \
                 JOIN sys.columns c2 ON fkc.referenced_object_id = c2.object_id AND fkc.referenced_column_id = c2.column_id \
                 WHERE s1.name = @P1 AND t1.name = @P2 \
                 ORDER BY fk.name, fkc.constraint_column_id; \
                 SELECT i.name, i.is_unique, i.is_primary_key, i.type_desc, CAST(CASE WHEN i.has_filter = 1 OR i.is_disabled = 1 OR i.is_hypothetical = 1 THEN 1 ELSE 0 END AS BIT) FROM sys.indexes i JOIN sys.tables t ON i.object_id = t.object_id JOIN sys.schemas s ON t.schema_id = s.schema_id WHERE s.name = @P1 AND t.name = @P2 AND i.name IS NOT NULL; \
                 SELECT i.name, c.name FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id JOIN sys.tables t ON i.object_id = t.object_id JOIN sys.schemas s ON t.schema_id = s.schema_id WHERE s.name = @P1 AND t.name = @P2 AND i.name IS NOT NULL AND ic.is_included_column = 0 ORDER BY i.name, ic.key_ordinal; \
                 SELECT t.TABLE_TYPE, CAST(ep.value AS NVARCHAR(MAX)) \
                 FROM INFORMATION_SCHEMA.TABLES t \
                 LEFT JOIN sys.schemas s ON s.name = t.TABLE_SCHEMA \
                 LEFT JOIN sys.objects o ON o.schema_id = s.schema_id AND o.name = t.TABLE_NAME \
                 LEFT JOIN sys.extended_properties ep \
                   ON ep.major_id = o.object_id AND ep.minor_id = 0 \
                  AND ep.class = 1 AND ep.name = 'MS_Description' \
                 WHERE t.TABLE_SCHEMA = @P1 AND t.TABLE_NAME = @P2; \
                 SELECT p.partition_number, ps.name, pf.name, CAST(rv.value AS NVARCHAR(256)), p.rows \
                 FROM sys.partitions p \
                 JOIN sys.indexes i ON i.object_id = p.object_id AND i.index_id = p.index_id \
                 JOIN sys.tables t ON t.object_id = p.object_id \
                 JOIN sys.schemas s ON s.schema_id = t.schema_id \
                 LEFT JOIN sys.partition_schemes ps ON ps.data_space_id = i.data_space_id \
                 LEFT JOIN sys.partition_functions pf ON pf.function_id = ps.function_id \
                 LEFT JOIN sys.partition_range_values rv ON rv.function_id = pf.function_id AND rv.boundary_id = p.partition_number \
                 WHERE s.name = @P1 AND t.name = @P2 AND p.index_id IN (0, 1) AND ps.data_space_id IS NOT NULL \
                 ORDER BY p.partition_number",
                &[&target_schema, &table],
            )
            .await
            .map_err(map_tds_err)?;
        let mut sets = collect_result_sets(sets, 7).await?;
        let col_rows = sets.next().unwrap_or_default();

        let pk_rows = sets.next().unwrap_or_default();

        let pk_cols: Vec<String> = pk_rows
            .into_iter()
            .filter_map(|r| r.get::<&str, _>(0).map(ToString::to_string))
            .collect();

        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(|r| {
                let name = r.get::<&str, _>(0).unwrap_or_default().to_string();
                let data_type = r.get::<&str, _>(1).unwrap_or("nvarchar").to_string();
                let nullable = r.get::<&str, _>(2).unwrap_or("YES") == "YES";
                let default_value = r.get::<&str, _>(3).map(ToString::to_string);
                let pos = r.get::<i32, _>(4).unwrap_or(1) as u32;
                let comment = r
                    .get::<&str, _>(5)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let is_identity = r.get::<bool, _>(6).unwrap_or(false);
                ColumnDef {
                    is_primary_key: pk_cols.contains(&name),
                    name,
                    data_type,
                    nullable,
                    default_value,
                    is_auto_increment: is_identity,
                    comment,
                    ordinal_position: pos,
                }
            })
            .collect();

        let fk_rows = sets.next().unwrap_or_default();

        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        for r in fk_rows {
            let name = r.get::<&str, _>(0).unwrap_or_default().to_string();
            let col = r.get::<&str, _>(1).unwrap_or_default().to_string();
            let ref_col = r.get::<&str, _>(4).unwrap_or_default().to_string();
            match foreign_keys.last_mut() {
                Some(fk) if fk.name == name => {
                    fk.columns.push(col);
                    fk.ref_columns.push(ref_col);
                }
                _ => foreign_keys.push(ForeignKeyDef {
                    name,
                    columns: vec![col],
                    ref_schema: r.get::<&str, _>(2).map(ToString::to_string),
                    ref_table: r.get::<&str, _>(3).unwrap_or_default().to_string(),
                    ref_columns: vec![ref_col],
                    on_update: r.get::<&str, _>(5).and_then(mssql_fk_action),
                    on_delete: r.get::<&str, _>(6).and_then(mssql_fk_action),
                }),
            }
        }

        let idx_rows = sets.next().unwrap_or_default();
        let idx_col_rows = sets.next().unwrap_or_default();
        let type_rows = sets.next().unwrap_or_default();
        let part_rows = sets.next().unwrap_or_default();

        // Key columns (no INCLUDE columns) in key order, per index name.
        let mut idx_cols: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for r in idx_col_rows {
            if let (Some(idx), Some(col)) = (r.get::<&str, _>(0), r.get::<&str, _>(1)) {
                idx_cols
                    .entry(idx.to_string())
                    .or_default()
                    .push(col.to_string());
            }
        }
        let indexes: Vec<IndexDef> = idx_rows
            .into_iter()
            .map(|r| {
                let name = r.get::<&str, _>(0).unwrap_or_default().to_string();
                IndexDef {
                    columns: idx_cols.remove(&name).unwrap_or_default(),
                    name,
                    is_unique: r.get::<bool, _>(1).unwrap_or(false),
                    is_primary: r.get::<bool, _>(2).unwrap_or(false),
                    index_type: r.get::<&str, _>(3).map(ToString::to_string),
                    // Filtered, disabled or hypothetical indexes never identify rows.
                    is_partial: r.get::<bool, _>(4).unwrap_or(true),
                }
            })
            .collect();
        // Anything but a base table found in the catalog (views, or an object
        // the lookup did not find) is read-only.
        let kind = match type_rows.first().and_then(|r| r.get::<&str, _>(0)) {
            Some("BASE TABLE") => TableKind::Table,
            _ => TableKind::View,
        };
        let table_comment = type_rows
            .first()
            .and_then(|r| r.get::<&str, _>(1))
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let primary_key = if pk_cols.is_empty() {
            None
        } else {
            Some(PrimaryKeyDef {
                name: Some(format!("PK_{table}")),
                columns: pk_cols,
            })
        };

        let partition_strategy = part_rows.first().and_then(|r| {
            let ps = r.get::<&str, _>(1)?;
            let pf = r.get::<&str, _>(2);
            Some(match pf {
                Some(f) => format!("SCHEME {ps} ({f})"),
                None => format!("SCHEME {ps}"),
            })
        });
        let partitions: Vec<PartitionInfo> = part_rows
            .into_iter()
            .map(|r| {
                let num = r.get::<i32, _>(0).unwrap_or(1);
                let scheme = r.get::<&str, _>(1).map(ToString::to_string);
                let boundary = r.get::<&str, _>(3).map(|b| format!("<= {b}"));
                let row_est = r.get::<i64, _>(4).map(|n| n.max(0) as u64);
                PartitionInfo {
                    schema: Some(target_schema.to_string()),
                    name: format!("Partition #{num}"),
                    strategy: scheme,
                    expression: boundary,
                    row_count_estimate: row_est,
                    is_table: false,
                }
            })
            .collect();

        let unique_constraints: Vec<UniqueConstraintDef> = indexes
            .iter()
            .filter(|i| i.is_unique && !i.is_primary)
            .map(|i| UniqueConstraintDef {
                name: i.name.clone(),
                columns: i.columns.clone(),
            })
            .collect();

        Ok(TableStructure {
            schema: Some(target_schema.to_string()),
            name: table.to_string(),
            kind,
            columns,
            primary_key,
            foreign_keys,
            indexes,
            unique_constraints,
            triggers: vec![],
            comment: table_comment,
            // `%%physloc%%` is undocumented: tables without a key match by value.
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
        let target_schema = schema.unwrap_or("dbo");
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .query(
                "SELECT DISTINCT s1.name, t1.name \
                 FROM sys.foreign_keys fk \
                 JOIN sys.tables t1 ON fk.parent_object_id = t1.object_id \
                 JOIN sys.schemas s1 ON t1.schema_id = s1.schema_id \
                 JOIN sys.tables t2 ON fk.referenced_object_id = t2.object_id \
                 JOIN sys.schemas s2 ON t2.schema_id = s2.schema_id \
                 WHERE s2.name = @P1 AND t2.name = @P2 \
                 ORDER BY s1.name, t1.name",
                &[&target_schema, &table],
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        Ok(rows
            .into_iter()
            .filter_map(|r| {
                let s = r.get::<&str, _>(0)?;
                let name = r.get::<&str, _>(1)?;
                Some(TableRef {
                    schema: Some(s.to_string()),
                    name: name.to_string(),
                })
            })
            .collect())
    }

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let lower = object_type.to_ascii_lowercase();
        if lower == "sequence" {
            let target_schema = schema.unwrap_or("dbo");
            let mut guard = self.lock_client().await?;
            let client = live(&mut guard)?;
            let rows = client
                .query(
                    "SELECT TYPE_NAME(seq.system_type_id), \
                            CAST(seq.start_value AS NVARCHAR(64)), \
                            CAST(seq.increment AS NVARCHAR(64)), \
                            CAST(seq.minimum_value AS NVARCHAR(64)), \
                            CAST(seq.maximum_value AS NVARCHAR(64)), \
                            CAST(seq.is_cycling AS BIT) \
                     FROM sys.sequences seq \
                     JOIN sys.schemas s ON s.schema_id = seq.schema_id \
                     WHERE s.name = @P1 AND seq.name = @P2",
                    &[&target_schema, &name],
                )
                .await
                .map_err(map_tds_err)?
                .into_first_result()
                .await
                .map_err(map_tds_err)?;
            let q = SqlDialect::Mssql.quote_table(Some(target_schema), name);
            if let Some(r) = rows.first() {
                let dt = r.get::<&str, _>(0).unwrap_or("bigint");
                let start = r.get::<&str, _>(1).unwrap_or("1");
                let inc = r.get::<&str, _>(2).unwrap_or("1");
                let min = r.get::<&str, _>(3);
                let max = r.get::<&str, _>(4);
                let cyc = r.get::<bool, _>(5).unwrap_or(false);
                let mut ddl = format!(
                    "CREATE SEQUENCE {q}\n  AS {dt}\n  START WITH {start}\n  INCREMENT BY {inc}"
                );
                if let Some(m) = min {
                    ddl.push_str(&format!("\n  MINVALUE {m}"));
                }
                if let Some(m) = max {
                    ddl.push_str(&format!("\n  MAXVALUE {m}"));
                }
                ddl.push_str(&format!("\n  {};", if cyc { "CYCLE" } else { "NO CYCLE" }));
                return Ok(ddl);
            }
            return Ok(format!("CREATE SEQUENCE {q};"));
        }
        if matches!(
            lower.as_str(),
            "view" | "procedure" | "function" | "trigger"
        ) {
            let full = match schema.filter(|s| !s.is_empty()) {
                Some(s) => format!("[{}].[{}]", s.replace(']', "]]"), name.replace(']', "]]")),
                None => format!("[{}]", name.replace(']', "]]")),
            };
            let mut guard = self.lock_client().await?;
            let client = live(&mut guard)?;
            let rows = client
                .query("SELECT OBJECT_DEFINITION(OBJECT_ID(@P1))", &[&full])
                .await
                .map_err(map_tds_err)?
                .into_first_result()
                .await
                .map_err(map_tds_err)?;
            if let Some(def) = rows
                .first()
                .and_then(|r| r.get::<&str, _>(0))
                .filter(|d| !d.trim().is_empty())
            {
                return Ok(def.to_string());
            }
        }
        let structure = self.get_table_structure(schema, name).await?;
        let spec = plc_db_core::CreateTableSpec {
            schema: structure.schema,
            name: structure.name,
            columns: structure.columns,
            foreign_keys: structure.foreign_keys,
            indexes: structure.indexes,
            comment: structure.comment,
        };
        Ok(plc_db_sql::build_create_table_sql(&spec, SqlDialect::Mssql).join(";\n") + ";")
    }

    async fn schema_fingerprints(
        &self,
        _database: Option<&str>,
    ) -> DbResult<Option<std::collections::HashMap<String, String>>> {
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let rows = client
            .simple_query(
                "SELECT s.name, o.name, CONVERT(NVARCHAR(30), o.modify_date, 126) \
                 FROM sys.objects o \
                 JOIN sys.schemas s ON s.schema_id = o.schema_id \
                 WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0",
            )
            .await
            .map_err(map_tds_err)?
            .into_first_result()
            .await
            .map_err(map_tds_err)?;
        let mut map = std::collections::HashMap::with_capacity(rows.len());
        for r in rows {
            if let (Some(s), Some(n), Some(m)) = (
                r.get::<&str, _>(0),
                r.get::<&str, _>(1),
                r.get::<&str, _>(2),
            ) {
                map.insert(format!("{s}.{n}"), m.to_string());
            }
        }
        Ok(Some(map))
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        // One batch (tables + every column with its PK flag) for all schemas,
        // instead of 4 queries per table over the single connection.
        let mut sets = {
            let mut guard = self.lock_client().await?;
            let client = live(&mut guard)?;
            let stream = client
                .simple_query(
                    "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES \
                     ORDER BY TABLE_SCHEMA, TABLE_TYPE, TABLE_NAME; \
                     SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, \
                            CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END \
                     FROM INFORMATION_SCHEMA.COLUMNS c \
                     LEFT JOIN ( \
                         SELECT kcu.TABLE_SCHEMA, kcu.TABLE_NAME, kcu.COLUMN_NAME \
                         FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                         JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu \
                           ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA \
                         WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' \
                     ) pk ON pk.TABLE_SCHEMA = c.TABLE_SCHEMA AND pk.TABLE_NAME = c.TABLE_NAME \
                          AND pk.COLUMN_NAME = c.COLUMN_NAME \
                     ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION",
                )
                .await
                .map_err(map_tds_err)?;
            collect_result_sets(stream, 2).await?
        };
        let table_rows = sets.next().unwrap_or_default();
        let column_rows = sets.next().unwrap_or_default();

        let mut schemas: Vec<String> = Vec::new();
        let tables: Vec<TableSummary> = table_rows
            .into_iter()
            .map(|r| {
                let schema = r.get::<&str, _>(0).unwrap_or("dbo").to_string();
                if !schemas.contains(&schema) {
                    schemas.push(schema.clone());
                }
                TableSummary {
                    schema: Some(schema),
                    name: r.get::<&str, _>(1).unwrap_or_default().to_string(),
                    kind: if r.get::<&str, _>(2).unwrap_or("").contains("VIEW") {
                        TableKind::View
                    } else {
                        TableKind::Table
                    },
                    row_count_estimate: None,
                    comment: None,
                    is_partitioned: false,
                    partition_parent: None,
                }
            })
            .collect();
        let columns = column_rows
            .into_iter()
            .map(|r| {
                (
                    r.get::<&str, _>(0).unwrap_or("dbo").to_string(),
                    r.get::<&str, _>(1).unwrap_or_default().to_string(),
                    CachedColumnMeta {
                        name: r.get::<&str, _>(2).unwrap_or_default().to_string(),
                        data_type: r.get::<&str, _>(3).unwrap_or_default().to_string(),
                        is_primary_key: r.get::<i32, _>(4).unwrap_or(0) == 1,
                    },
                )
            })
            .collect();
        let cached = group_cached_tables(tables, columns);

        Ok(SchemaCache {
            database: database
                .or(self.database.as_deref())
                .map(ToString::to_string),
            schemas,
            tables: cached,
            version: 1,
            partial: false,
            error: None,
            table_hashes: std::collections::HashMap::new(),
        })
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        self.run_statement(sql, cancel, limits, true).await
    }

    async fn stream_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        batch_rows: usize,
        out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let mut guard = self.lock_client().await?;
        let discardable = self.can_discard_connection();
        let client = live(&mut guard)?;
        let work = async {
            let mut stream = client.simple_query(sql).await.map_err(map_tds_err)?;
            // Only the first result set is sent; the rest is read and dropped.
            let mut batcher: Option<RowBatcher> = None;
            let mut done = false;
            while let Some(item) = stream.try_next().await.map_err(map_tds_err)? {
                match item {
                    QueryItem::Metadata(meta) if batcher.is_none() && !done => {
                        batcher = Some(RowBatcher::new(column_metas(meta.columns()), batch_rows));
                    }
                    QueryItem::Metadata(_) => {
                        done = true;
                    }
                    QueryItem::Row(row) if !done => {
                        let full = batcher
                            .get_or_insert_with(|| {
                                RowBatcher::new(column_metas(row.columns()), batch_rows)
                            })
                            .push(row_to_values(row, false));
                        if let Some(batch) = full {
                            if out.send(batch).await.is_err() {
                                return Ok(false);
                            }
                        }
                    }
                    QueryItem::Row(_) => {}
                }
            }
            if let Some(batch) = batcher.and_then(RowBatcher::finish) {
                let _ = out.send(batch).await;
            }
            Ok::<bool, DbError>(true)
        };
        let result = tokio::select! {
            _ = cancel.cancelled() => Err(DbError::Cancelled),
            res = work => res,
        };
        // Unread rows are left on the wire: see `can_discard_connection`.
        if discardable && matches!(result, Ok(false) | Err(DbError::Cancelled)) {
            *guard = None;
        }
        result.map(|_| ())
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
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        if begin_scope(client).await? == TxScope::Savepoint {
            return Err(open_transaction_error());
        }
        self.in_transaction.store(true, Ordering::Relaxed);
        Ok(true)
    }

    async fn commit(&self) -> DbResult<()> {
        let mut guard = self.lock_client().await?;
        run_quietly(live(&mut guard)?, "COMMIT TRANSACTION").await?;
        self.in_transaction.store(false, Ordering::Relaxed);
        Ok(())
    }

    async fn rollback(&self) -> DbResult<()> {
        let mut guard = self.lock_client().await?;
        rollback_scope(live(&mut guard)?, TxScope::Own).await;
        self.in_transaction.store(false, Ordering::Relaxed);
        Ok(())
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

    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.structure_cache.clear();
        let mut guard = self.lock_client().await?;
        let client = live(&mut guard)?;
        let scope = begin_scope(client).await?;

        let mut total = 0u64;
        for (idx, stmt) in statements.iter().enumerate() {
            // Between statements only: tiberius cannot interrupt a running one.
            if cancel.is_cancelled() {
                self.undo(client, scope).await;
                return Err(DbError::Cancelled);
            }
            let outcome = match stmt.expected_rows {
                Some(_) => execute_counted(client, &stmt.sql).await,
                None => client
                    .execute(stmt.sql.as_str(), &[])
                    .await
                    .map(|res| res.total())
                    .map_err(map_tds_err),
            };
            match outcome {
                Ok(n) => {
                    if let Some(expected) = stmt.expected_rows.filter(|e| *e != n) {
                        self.undo(client, scope).await;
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
                    self.undo(client, scope).await;
                    return Err(err);
                }
            }
        }
        commit_scope(client, scope).await?;
        Ok(total)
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
        let dialect = SqlDialect::Mssql;
        let target = dialect.quote_table(schema, table);
        let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let prefix = format!("INSERT INTO {target} ({}) VALUES ", cols.join(", "));
        // MSSQL supports up to 1000 row constructors per INSERT statement
        let statements = build_insert_batches(&prefix, rows, 500, dialect);
        if use_transaction {
            self.execute_transaction(&statements, cancel).await
        } else {
            let mut guard = self.lock_client().await?;
            let client = live(&mut guard)?;
            let mut total = 0u64;
            for stmt in &statements {
                if cancel.is_cancelled() {
                    return Err(DbError::Cancelled);
                }
                let res = client.execute(stmt, &[]).await.map_err(map_tds_err)?;
                total += res.total();
            }
            Ok(total)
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
        let sql = build_select_page_sql_with_keyset(
            request.schema.as_deref(),
            &request.table,
            where_clause,
            &request.sorts,
            fetch_limit,
            request.offset,
            request.keyset_cursor.as_ref(),
            SqlDialect::Mssql,
        );
        // `max_rows` = LIMIT + 1: the page SQL already has FETCH NEXT, so the
        // stream ends right after the sentinel row and nothing is left to drain.
        let mut results = self
            .run_statement(
                &sql,
                cancel.clone(),
                FetchLimits {
                    max_rows: Some(fetch_limit),
                    ..Default::default()
                },
                false,
            )
            .await?;
        let mut page = results.pop().unwrap_or_else(empty_query_result);
        trim_page_sentinel(&mut page, request.limit);

        // PK / FK annotations and the row identity make the grid editable.
        let structure = self
            .cached_table_structure(request.schema.as_deref(), &request.table)
            .await;
        apply_page_structure(&mut page, &structure, true, false, &request.table);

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
        _cancel: CancellationToken,
    ) -> DbResult<TableCountResult> {
        let start = Instant::now();
        let has_filter = where_clause.is_some_and(|w| !w.trim().is_empty());

        if !exact {
            if has_filter {
                // Catalog estimates know nothing about a WHERE clause, and an exact
                // COUNT(*) on the user connection is what "estimated" must avoid.
                return Ok(TableCountResult {
                    count: None,
                    estimated: true,
                    timed_out: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                });
            }
            if let Some(est_sql) = build_estimated_count_sql(schema, table, SqlDialect::Mssql) {
                let mut guard = self.lock_client().await?;
                let client = live(&mut guard)?;
                if let Ok(stream) = client.simple_query(&est_sql).await {
                    if let Ok(rows) = stream.into_first_result().await {
                        if let Some(cnt) = rows.first().and_then(|r| r.get::<i64, _>(0)) {
                            if cnt >= 0 {
                                return Ok(TableCountResult {
                                    count: Some(cnt as u64),
                                    estimated: true,
                                    timed_out: false,
                                    elapsed_ms: start.elapsed().as_millis() as u64,
                                });
                            }
                        }
                    }
                };
            }
        }

        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::Mssql);
        let spans = plc_db_sql::split_sql_statements(&count_sql, SqlDialect::Mssql);
        if spans.len() != 1 {
            return Err(DbError::QueryFailed {
                message: "Count query must be a single SQL statement.".into(),
                line: None,
                col: None,
                detail: None,
            });
        }
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        let mut guard = self.lock_client_raw().await?;
        let discardable = self.can_discard_connection();
        let client = live(&mut guard)?;
        let query_fut = async {
            clear_rowcount(client, &self.rowcount_dirty)
                .await
                .map_err(map_tds_err)?;
            client
                .simple_query(format!("SET LOCK_TIMEOUT {timeout_clamped}"))
                .await
                .map_err(map_tds_err)?
                .into_results()
                .await
                .map_err(map_tds_err)?;
            let count_res = async {
                let stream = client.simple_query(&count_sql).await.map_err(map_tds_err)?;
                let rows = stream.into_first_result().await.map_err(map_tds_err)?;
                let cnt = rows
                    .first()
                    .and_then(|r| {
                        r.get::<i32, _>(0)
                            .map(i64::from)
                            .or_else(|| r.get::<i64, _>(0))
                    })
                    .unwrap_or(0);
                Ok::<u64, DbError>(cnt.max(0) as u64)
            }
            .await;
            let _ = match client.simple_query("SET LOCK_TIMEOUT -1").await {
                Ok(s) => s.into_results().await.ok(),
                Err(_) => None,
            };
            count_res
        };

        match tokio::time::timeout(Duration::from_millis(timeout_clamped), query_fut).await {
            Ok(Ok(total)) => Ok(TableCountResult {
                count: Some(total),
                estimated: false,
                timed_out: false,
                elapsed_ms: start.elapsed().as_millis() as u64,
            }),
            Ok(Err(e)) => Err(e),
            Err(_) => {
                // The COUNT keeps running server-side; drop the connection so the
                // next request does not wait for it (reopened lazily).
                if discardable {
                    *guard = None;
                }
                Ok(TableCountResult {
                    count: None,
                    estimated: false,
                    timed_out: true,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                })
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
        let sql = full_cell_sql(schema, table, column, locator, SqlDialect::Mssql)?;
        let mut results = self
            .execute_statement(
                &sql,
                CancellationToken::new(),
                FetchLimits {
                    max_rows: Some(2),
                    full_values: true,
                },
            )
            .await?;
        let rows = results.pop().map(|r| r.rows).unwrap_or_default();
        let val = take_single_cell(rows)?;
        Ok(build_cell_inspector_payload(column, val))
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let mut guard = self.lock_client_raw().await?;
        let client = live(&mut guard)?;
        // SET SHOWPLAN_TEXT must be the only statement of its batch (`GO` is a
        // client-side separator, not T-SQL), so ON / query / OFF are 3 batches.
        let fut = async {
            clear_rowcount(client, &self.rowcount_dirty).await?;
            client
                .simple_query("SET SHOWPLAN_TEXT ON")
                .await?
                .into_results()
                .await?;
            let plan = match client.simple_query(sql).await {
                Ok(stream) => stream.into_results().await,
                Err(e) => Err(e),
            };
            let off = match client.simple_query("SET SHOWPLAN_TEXT OFF").await {
                Ok(stream) => stream.into_results().await.map(|_| ()),
                Err(e) => Err(e),
            };
            Ok::<_, tiberius::error::Error>((plan, off))
        };
        let res = tokio::select! {
            _ = cancel.cancelled() => None,
            res = fut => Some(res),
        };
        let plan = match res {
            None => {
                // SHOWPLAN may still be ON: never reuse this connection.
                *guard = None;
                return Err(DbError::Cancelled);
            }
            // `SET SHOWPLAN_TEXT ON` itself failed: nothing to undo.
            Some(Err(e)) => format!("SHOWPLAN error: {e}"),
            Some(Ok((plan, off))) => {
                if off.is_err() {
                    // Leaving SHOWPLAN on would turn every later query into a plan.
                    *guard = None;
                }
                match plan {
                    Ok(sets) => sets
                        .into_iter()
                        .flatten()
                        .map(|r| {
                            row_to_values(r, false)
                                .iter()
                                .map(DbValue::to_display_string)
                                .collect::<Vec<_>>()
                                .join(" | ")
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                    Err(e) => format!("SHOWPLAN error: {e}"),
                }
            }
        };
        Ok(ExplainResult {
            format: "text".into(),
            plan,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rowcount_cap_only_for_queries_it_cannot_change() {
        assert!(can_cap_with_rowcount("SELECT * FROM dbo.orders"));
        assert!(can_cap_with_rowcount(
            "  /* note */\n-- line\nselect a, updated_at from t"
        ));
        assert!(can_cap_with_rowcount(
            "WITH cte AS (SELECT 1 AS n) SELECT * FROM cte"
        ));
        assert!(can_cap_with_rowcount("(SELECT 1)"));

        assert!(!can_cap_with_rowcount("SELECT * INTO #tmp FROM dbo.orders"));
        assert!(!can_cap_with_rowcount(
            "WITH cte AS (SELECT * FROM t) DELETE FROM cte"
        ));
        assert!(!can_cap_with_rowcount("UPDATE t SET a = 1"));
        assert!(!can_cap_with_rowcount("EXEC sp_who2"));
        assert!(!can_cap_with_rowcount("SET ROWCOUNT 10; SELECT * FROM t"));
        assert!(!can_cap_with_rowcount("/* unterminated SELECT 1"));

        assert!(can_cap_with_rowcount(
            "SELECT COUNT(*), CONVERT(date, a) FROM dbo.t WITH (NOLOCK) WHERE b IN (1, 2)"
        ));
        assert!(!can_cap_with_rowcount("SELECT * FROM dbo.fn_report(2024)"));
        assert!(!can_cap_with_rowcount(
            "SELECT * FROM [dbo].[fn report] (2024)"
        ));
        assert!(!can_cap_with_rowcount("SELECT * FROM fn_report(2024)"));
        assert!(!can_cap_with_rowcount(
            "SELECT * FROM t CROSS APPLY fn_split(t.a)"
        ));
        assert!(!can_cap_with_rowcount("SELECT dbo.total(id) FROM t"));
        assert!(!can_cap_with_rowcount("SELECT * FROM t FOR JSON PATH"));
    }
}
