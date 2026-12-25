use crate::{
    apply_page_structure, build_cell_inspector_payload, empty_query_result, full_cell_sql,
    group_cached_tables, take_single_cell, trim_page_sentinel, StructureCache,
};
use async_trait::async_trait;
use futures::StreamExt;
use mysql_async::prelude::*;
use mysql_async::{OptsBuilder, Pool, Row, SslOpts, Value};
use plc_db_core::{
    CachedColumnMeta, CellInspectorPayload, CheckedStatement, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef, IndexDef,
    PrimaryKeyDef, QueryResult, RoutineDef, RowLocator, SchemaCache, SchemaInfo, SslMode,
    TableCountResult, TableDataRequest, TableKind, TableStructure, TableSummary, TriggerDef,
};
use plc_db_sql::{
    build_count_sql, build_estimated_count_sql, build_select_page_sql_with_keyset,
    is_repeatable_read, SqlDialect,
};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub struct MySqlDriver;

pub struct MySqlSession {
    pool: Pool,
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

    /// Runs a single-value COUNT on its own connection; on client timeout or
    /// cancellation the server-side statement is killed, not just abandoned.
    async fn bounded_count(
        &self,
        sql: &str,
        wait: Duration,
        cancel: &CancellationToken,
    ) -> DbResult<CountRun> {
        let mut conn = self.conn().await?;
        let conn_id = conn.id();
        let (run, kill) = tokio::select! {
            res = conn.query_first::<u64, _>(sql) => match res {
                Ok(total) => (CountRun::Done(total), false),
                Err(err) => match server_error_code(&err) {
                    Some(ER_QUERY_TIMEOUT | ER_STATEMENT_TIMEOUT | ER_QUERY_INTERRUPTED) => {
                        (CountRun::TimedOut, false)
                    }
                    _ => (CountRun::Failed(err), false),
                },
            },
            _ = tokio::time::sleep(wait) => (CountRun::TimedOut, true),
            _ = cancel.cancelled() => (CountRun::Cancelled, true),
        };
        if kill {
            self.kill_query(conn_id).await;
        }
        drop(conn);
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
            }
            opts = opts.ssl_opts(ssl_opts);
        }

        let pool = Pool::new(opts);
        let mut conn = pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MySQL connect failed: {e}")))?;
        let version: Option<String> = conn
            .query_first("SELECT VERSION()")
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MySQL ping failed: {e}")))?;
        drop(conn);
        let is_mariadb = version
            .as_deref()
            .is_some_and(|v| v.to_ascii_lowercase().contains("mariadb"));

        Ok(Arc::new(MySqlSession {
            pool,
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

fn mysql_val_to_db_value(val: Value, truncate_large: bool) -> DbValue {
    let out = match val {
        Value::NULL => DbValue::Null,
        Value::Int(i) => DbValue::int64(i),
        Value::UInt(u) => DbValue::uint64(u),
        Value::Float(f) => DbValue::Float64(f64::from(f)),
        Value::Double(d) => DbValue::Float64(d),
        // Take ownership instead of cloning every cell; binary payloads only
        // get base64-encoded in full when they are small enough for the grid.
        Value::Bytes(b) => match String::from_utf8(b) {
            Ok(s) => DbValue::Text(s),
            Err(e) => {
                let b = e.into_bytes();
                if truncate_large {
                    DbValue::bytes_for_grid(&b)
                } else {
                    DbValue::bytes(&b)
                }
            }
        },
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
        let rows: Vec<(String, String, String, Option<u64>, Option<String>)> = self
            .query_rows(format!(
                "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT \
                 FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} ORDER BY TABLE_TYPE, TABLE_NAME",
                schema_expr(target_db)
            ))
            .await?;

        Ok(rows
            .into_iter()
            .map(|(schema, name, kind_str, count, comment)| TableSummary {
                schema: Some(schema),
                name,
                kind: if kind_str.contains("VIEW") {
                    TableKind::View
                } else {
                    TableKind::Table
                },
                row_count_estimate: count,
                comment: comment.filter(|c| !c.is_empty()),
            })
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
        let (col_rows, fk_rows, idx_rows, type_rows) = tokio::try_join!(
            self.query_rows::<ColRow>(format!(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ORDINAL_POSITION \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql} \
                 ORDER BY ORDINAL_POSITION"
            )),
            self.query_rows::<(String, String, String, String, String)>(format!(
                "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
                 FROM information_schema.KEY_COLUMN_USAGE \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql} AND REFERENCED_TABLE_NAME IS NOT NULL \
                 ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION"
            )),
            // COLUMN_NAME is NULL for functional key parts (MySQL 8.0.13+);
            // SUB_PART is set for prefix-length key parts (U2-05).
            self.query_rows::<(String, i32, Option<String>, String, Option<i64>)>(format!(
                "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, INDEX_TYPE, SUB_PART \
                 FROM information_schema.STATISTICS \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql} \
                 ORDER BY INDEX_NAME, SEQ_IN_INDEX"
            )),
            self.query_rows::<String>(format!(
                "SELECT TABLE_TYPE FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA = {schema_sql} AND TABLE_NAME = {table_sql}"
            )),
        )?;
        let kind = match type_rows.first().map(String::as_str) {
            Some("BASE TABLE" | "SYSTEM VERSIONED") => TableKind::Table,
            Some("SYSTEM VIEW") => TableKind::SystemTable,
            // Views, sequences — and objects the catalog lookup did not find,
            // which must never be edited as tables.
            _ => TableKind::View,
        };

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
        for (name, col, ref_schema, ref_table, ref_col) in fk_rows {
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
                    on_update: None,
                    on_delete: None,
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
            unique_constraints: vec![],
            triggers: vec![],
            comment: None,
            // InnoDB exposes no row id: tables without a key match by value.
            hidden_row_id: None,
        })
    }

    async fn get_ddl(
        &self,
        _object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let target = SqlDialect::MySql.quote_table(schema, name);
        let row: Option<Row> = conn
            .query_first(format!("SHOW CREATE TABLE {target}"))
            .await
            .map_err(map_mysql_err)?;
        let ddl = row
            .and_then(|r| r.get::<String, usize>(1))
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
        self.run_statement(sql, cancel, limits, true).await
    }

    async fn bulk_import_rows(
        &self,
        schema: Option<&str>,
        table: &str,
        columns: &[String],
        rows: &[Vec<DbValue>],
        use_transaction: bool,
        _cancel: CancellationToken,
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

        let mut statements = Vec::new();
        for chunk in rows.chunks(500) {
            let tuples: Vec<String> = chunk
                .iter()
                .map(|r| {
                    let vals: Vec<String> = r.iter().map(|v| dialect.format_literal(v)).collect();
                    format!("({})", vals.join(", "))
                })
                .collect();
            statements.push(format!("{prefix}{}", tuples.join(", ")));
        }

        if use_transaction {
            self.execute_transaction(&statements, CancellationToken::new())
                .await
        } else {
            let mut conn = self
                .pool
                .get_conn()
                .await
                .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
            let mut total = 0u64;
            for stmt in &statements {
                conn.query_drop(stmt).await.map_err(map_mysql_err)?;
                total += conn.affected_rows();
            }
            Ok(total)
        }
    }

    async fn execute_checked_transaction(
        &self,
        statements: &[CheckedStatement],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.structure_cache.clear();
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let mut tx = conn
            .start_transaction(mysql_async::TxOpts::default())
            .await
            .map_err(map_mysql_err)?;
        let mut total = 0u64;
        for (idx, stmt) in statements.iter().enumerate() {
            if let Err(err) = tx.query_drop(stmt.sql.as_str()).await {
                let _ = tx.rollback().await;
                return Err(map_mysql_err(err));
            }
            // Matched rows (CLIENT_FOUND_ROWS); trigger changes are not counted.
            let n = tx.affected_rows();
            if let Some(expected) = stmt.expected_rows.filter(|e| *e != n) {
                let _ = tx.rollback().await;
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
        tx.commit().await.map_err(map_mysql_err)?;
        Ok(total)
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

        // SELECT, (cached) structure and count each take their own pool
        // connection, so they run in parallel instead of back-to-back.
        // `max_rows` = LIMIT + 1 so the sentinel row never triggers KILL QUERY.
        let (results, structure, count) = tokio::join!(
            self.run_statement(
                &sql,
                cancel.clone(),
                FetchLimits {
                    max_rows: Some(fetch_limit),
                    ..Default::default()
                },
                false,
            ),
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
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let rows: Vec<Row> = conn.query(&sql).await.map_err(map_mysql_err)?;
        let val = take_single_cell(
            rows.into_iter()
                .map(|r| {
                    r.unwrap()
                        .into_iter()
                        .take(1)
                        .map(|v| mysql_val_to_db_value(v, false))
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
    async fn run_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
        cap_selects: bool,
    ) -> DbResult<Vec<QueryResult>> {
        let start = Instant::now();
        let mut conn = self.conn().await?;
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
                if select_limit_set {
                    // Safety net if this future is dropped before the reset
                    // below runs: COM_RESET_CONNECTION on return to the pool.
                    conn.reset_connection(true);
                }
            }
        }

        let kill_pool = self.pool.clone();
        let watcher = tokio::spawn(async move {
            cancel.cancelled().await;
            if let Ok(mut killer) = kill_pool.get_conn().await {
                let _ = killer.query_drop(format!("KILL QUERY {conn_id}")).await;
            }
        });

        let mut results = Vec::new();
        let query_res = async {
            let mut result_set = conn.query_iter(sql).await.map_err(map_mysql_err)?;
            while !result_set.is_empty() {
                let cols_meta: Vec<ColumnMeta> = result_set
                    .columns()
                    .map(|cols| {
                        cols.iter()
                            .map(|c| ColumnMeta {
                                name: c.name_str().into_owned(),
                                data_type: format!("{:?}", c.column_type()),
                                nullable: true,
                                is_primary_key: false,
                                fk_ref_table: None,
                                fk_ref_column: None,
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                if cols_meta.is_empty() {
                    // DDL (ALTER / DROP / CREATE ...) may change table structure.
                    self.structure_cache.clear();
                    let affected = result_set.affected_rows();
                    let _ = result_set.collect::<Row>().await.map_err(map_mysql_err)?;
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

                    if let Some(mut stream) =
                        result_set.stream::<Row>().await.map_err(map_mysql_err)?
                    {
                        while let Some(row_res) = stream.next().await {
                            let r = row_res.map_err(map_mysql_err)?;
                            if let Some(limit) = max_rows {
                                if rows.len() >= limit {
                                    has_more = true;
                                    break;
                                }
                            }
                            let vals: Vec<DbValue> = r
                                .unwrap()
                                .into_iter()
                                .map(|v| mysql_val_to_db_value(v, grid))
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
            Ok::<Vec<QueryResult>, DbError>(results)
        }
        .await;

        watcher.abort();
        if select_limit_set {
            // Runs on success and error alike (the async block above never
            // returns early out of this function).
            // If this fails the connection is still flagged for
            // COM_RESET_CONNECTION, so the limit never leaks to later queries.
            let _ = conn
                .query_drop("SET SESSION sql_select_limit = DEFAULT")
                .await;
        }
        query_res
    }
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
