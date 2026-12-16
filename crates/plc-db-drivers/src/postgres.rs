use crate::{
    annotate_columns, build_cell_inspector_payload, empty_query_result, tls::build_rustls_config,
    trim_page_sentinel, StructureCache,
};
use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures::{pin_mut, SinkExt, TryStreamExt};
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, CountMode, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, ForeignKeyDef, IndexDef,
    PrimaryKeyDef, QueryResult, RoutineDef, SchemaCache, SchemaInfo, SslMode, TableCountResult,
    TableDataRequest, TableKind, TableStructure, TableSummary, TriggerDef,
};
use plc_db_sql::{
    build_count_sql, build_estimated_count_sql, build_select_page_sql_with_keyset, SqlDialect,
};
use postgres_types::Type as PgType;
use std::collections::{BTreeMap, HashMap};
use std::error::Error as StdError;
use std::sync::Arc;
use std::time::Instant;
use tokio_postgres::error::ErrorPosition;
use tokio_postgres::{CancelToken, Client, NoTls, Row};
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

        let cancel_token = client.cancel_token();
        Ok(Arc::new(PostgresSession {
            client: Arc::new(client),
            cancel_token,
            tls_config,
            read_only: config.read_only,
            structure_cache: StructureCache::default(),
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

fn decode_pg_value(row: &Row, idx: usize, truncate_large: bool) -> DbValue {
    let col_type = row.columns()[idx].type_();
    let val = match *col_type {
        PgType::BOOL => row
            .try_get::<_, Option<bool>>(idx)
            .ok()
            .flatten()
            .map(DbValue::Bool)
            .unwrap_or(DbValue::Null),
        PgType::INT2 => row
            .try_get::<_, Option<i16>>(idx)
            .ok()
            .flatten()
            .map(|v| DbValue::int64(i64::from(v)))
            .unwrap_or(DbValue::Null),
        PgType::INT4 => row
            .try_get::<_, Option<i32>>(idx)
            .ok()
            .flatten()
            .map(|v| DbValue::int64(i64::from(v)))
            .unwrap_or(DbValue::Null),
        PgType::INT8 => row
            .try_get::<_, Option<i64>>(idx)
            .ok()
            .flatten()
            .map(DbValue::int64)
            .unwrap_or(DbValue::Null),
        PgType::FLOAT4 => row
            .try_get::<_, Option<f32>>(idx)
            .ok()
            .flatten()
            .map(|v| DbValue::Float64(f64::from(v)))
            .unwrap_or(DbValue::Null),
        PgType::FLOAT8 => row
            .try_get::<_, Option<f64>>(idx)
            .ok()
            .flatten()
            .map(DbValue::Float64)
            .unwrap_or(DbValue::Null),
        PgType::UUID => row
            .try_get::<_, Option<Uuid>>(idx)
            .ok()
            .flatten()
            .map(|u| DbValue::Uuid(u.to_string()))
            .unwrap_or(DbValue::Null),
        PgType::JSON | PgType::JSONB => row
            .try_get::<_, Option<serde_json::Value>>(idx)
            .ok()
            .flatten()
            .map(|v| DbValue::Json(v.to_string()))
            .unwrap_or(DbValue::Null),
        PgType::BYTEA => row
            .try_get::<_, Option<Vec<u8>>>(idx)
            .ok()
            .flatten()
            .map(|b| DbValue::bytes(&b))
            .unwrap_or(DbValue::Null),
        PgType::DATE => row
            .try_get::<_, Option<NaiveDate>>(idx)
            .ok()
            .flatten()
            .map(|d| DbValue::Date(d.to_string()))
            .unwrap_or(DbValue::Null),
        PgType::TIME => row
            .try_get::<_, Option<NaiveTime>>(idx)
            .ok()
            .flatten()
            .map(|t| DbValue::Time(t.to_string()))
            .unwrap_or(DbValue::Null),
        PgType::TIMESTAMP => row
            .try_get::<_, Option<NaiveDateTime>>(idx)
            .ok()
            .flatten()
            .map(|t| DbValue::Timestamp(t.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
            .unwrap_or(DbValue::Null),
        PgType::TIMESTAMPTZ => row
            .try_get::<_, Option<DateTime<Utc>>>(idx)
            .ok()
            .flatten()
            .map(|t| DbValue::Timestamp(t.to_rfc3339()))
            .unwrap_or(DbValue::Null),
        PgType::TEXT | PgType::VARCHAR | PgType::BPCHAR | PgType::NAME => row
            .try_get::<_, Option<String>>(idx)
            .ok()
            .flatten()
            .map(DbValue::Text)
            .unwrap_or(DbValue::Null),
        _ => {
            // Fallback for NUMERIC, enums, custom domains, arrays, etc.
            if let Ok(Some(s)) = row.try_get::<_, Option<String>>(idx) {
                if *col_type == PgType::NUMERIC {
                    DbValue::Decimal(s)
                } else {
                    DbValue::Text(s)
                }
            } else {
                DbValue::Null
            }
        }
    };

    if truncate_large {
        val.into_grid_preview()
    } else {
        val
    }
}

impl PostgresSession {
    async fn send_cancel(&self) {
        cancel_with(&self.cancel_token, self.tls_config.clone()).await;
    }

    fn spawn_cancel_listener(&self, cancel: CancellationToken) -> tokio::task::JoinHandle<()> {
        let token = self.cancel_token.clone();
        let tls = self.tls_config.clone();
        tokio::spawn(async move {
            cancel.cancelled().await;
            cancel_with(&token, tls).await;
        })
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
            .query_one("SELECT version()", &[])
            .await
            .map_err(pg_error_to_db_error)?;
        Ok(row.get(0))
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        let rows = self
            .client
            .query(
                "SELECT datname, pg_database_size(datname)::bigint, datname = current_database() \
                 FROM pg_database WHERE datistemplate = false ORDER BY datname",
                &[],
            )
            .await
            .map_err(pg_error_to_db_error)?;
        Ok(rows
            .into_iter()
            .map(|r| DatabaseInfo {
                name: r.get(0),
                size_bytes: r.get::<_, Option<i64>>(1).map(|v| v.max(0) as u64),
                is_default: r.get(2),
            })
            .collect())
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        let rows = self
            .client
            .query(
                "SELECT schema_name FROM information_schema.schemata \
                 WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' \
                 ORDER BY schema_name",
                &[],
            )
            .await
            .map_err(pg_error_to_db_error)?;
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
        let rows = self
            .client
            .query(
                "SELECT table_schema, table_name, table_type \
                 FROM information_schema.tables \
                 WHERE table_schema = $1 \
                 ORDER BY table_type, table_name",
                &[&target_schema],
            )
            .await
            .map_err(pg_error_to_db_error)?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let kind_str: String = r.get(2);
                let kind = if kind_str.contains("VIEW") {
                    TableKind::View
                } else {
                    TableKind::Table
                };
                TableSummary {
                    schema: Some(r.get(0)),
                    name: r.get(1),
                    kind,
                    row_count_estimate: None,
                    comment: None,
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
            .client
            .query(
                "SELECT trigger_name, event_object_table, action_timing, event_manipulation, action_statement \
                 FROM information_schema.triggers WHERE trigger_schema = $1 ORDER BY trigger_name",
                &[&target_schema],
            )
            .await
            .map_err(pg_error_to_db_error)?;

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
            .client
            .query(
                "SELECT routine_schema, routine_name, routine_type, data_type \
                 FROM information_schema.routines WHERE routine_schema = $1 ORDER BY routine_name",
                &[&target_schema],
            )
            .await
            .map_err(pg_error_to_db_error)?;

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

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let target_schema = schema.unwrap_or("public");

        // Primary key columns
        let pk_rows = self
            .client
            .query(
                "SELECT a.attname \
                 FROM pg_index i \
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
                 JOIN pg_class c ON c.oid = i.indrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE i.indisprimary AND n.nspname = $1 AND c.relname = $2",
                &[&target_schema, &table],
            )
            .await
            .map_err(pg_error_to_db_error)?;
        let pk_cols: Vec<String> = pk_rows.into_iter().map(|r| r.get(0)).collect();

        // Columns
        let col_rows = self
            .client
            .query(
                "SELECT column_name, data_type, is_nullable, column_default, ordinal_position \
                 FROM information_schema.columns \
                 WHERE table_schema = $1 AND table_name = $2 \
                 ORDER BY ordinal_position",
                &[&target_schema, &table],
            )
            .await
            .map_err(pg_error_to_db_error)?;

        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(|r| {
                let name: String = r.get(0);
                let data_type: String = r.get(1);
                let is_nullable: String = r.get(2);
                let default_value: Option<String> = r.get(3);
                let ord: i32 = r.get(4);
                let is_auto = default_value
                    .as_deref()
                    .is_some_and(|d| d.starts_with("nextval("));
                ColumnDef {
                    is_primary_key: pk_cols.contains(&name),
                    name,
                    data_type,
                    nullable: is_nullable == "YES",
                    default_value,
                    is_auto_increment: is_auto,
                    comment: None,
                    ordinal_position: ord as u32,
                }
            })
            .collect();

        // Foreign keys
        let fk_rows = self
            .client
            .query(
                "SELECT tc.constraint_name, kcu.column_name, ccu.table_schema, ccu.table_name, ccu.column_name \
                 FROM information_schema.table_constraints tc \
                 JOIN information_schema.key_column_usage kcu \
                   ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
                 JOIN information_schema.constraint_column_usage ccu \
                   ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema \
                 WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
                &[&target_schema, &table],
            )
            .await
            .map_err(pg_error_to_db_error)?;

        let foreign_keys: Vec<ForeignKeyDef> = fk_rows
            .into_iter()
            .map(|r| ForeignKeyDef {
                name: r.get(0),
                columns: vec![r.get(1)],
                ref_schema: Some(r.get(2)),
                ref_table: r.get(3),
                ref_columns: vec![r.get(4)],
                on_update: None,
                on_delete: None,
            })
            .collect();

        // Indexes
        let idx_rows = self
            .client
            .query(
                "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2",
                &[&target_schema, &table],
            )
            .await
            .map_err(pg_error_to_db_error)?;

        let indexes: Vec<IndexDef> = idx_rows
            .into_iter()
            .map(|r| {
                let name: String = r.get(0);
                let def: String = r.get(1);
                IndexDef {
                    is_primary: name.ends_with("_pkey"),
                    is_unique: def.contains("UNIQUE INDEX"),
                    name,
                    columns: vec![],
                    index_type: Some("BTREE".into()),
                }
            })
            .collect();

        let primary_key = if pk_cols.is_empty() {
            None
        } else {
            Some(PrimaryKeyDef {
                name: Some(format!("{table}_pkey")),
                columns: pk_cols,
            })
        };

        Ok(TableStructure {
            schema: Some(target_schema.to_string()),
            name: table.to_string(),
            kind: TableKind::Table,
            columns,
            primary_key,
            foreign_keys,
            indexes,
            unique_constraints: vec![],
            triggers: vec![],
            comment: None,
        })
    }

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let target_schema = schema.unwrap_or("public");
        match object_type.to_lowercase().as_str() {
            "view" => {
                let row = self
                    .client
                    .query_one(
                        "SELECT pg_get_viewdef($1::regclass, true)",
                        &[&format!("\"{target_schema}\".\"{name}\"")],
                    )
                    .await
                    .map_err(pg_error_to_db_error)?;
                let def: String = row.get(0);
                Ok(format!(
                    "CREATE OR REPLACE VIEW \"{target_schema}\".\"{name}\" AS\n{def}"
                ))
            }
            _ => {
                let structure = self.get_table_structure(Some(target_schema), name).await?;
                let spec = plc_db_core::CreateTableSpec {
                    schema: structure.schema,
                    name: structure.name,
                    columns: structure.columns,
                    foreign_keys: structure.foreign_keys,
                    indexes: structure.indexes,
                };
                Ok(
                    plc_db_sql::build_create_table_sql(&spec, SqlDialect::Postgres).join(";\n")
                        + ";",
                )
            }
        }
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        let schemas: Vec<String> = self
            .list_schemas(database)
            .await?
            .into_iter()
            .map(|s| s.name)
            .collect();

        let rows = self
            .client
            .query(
                "SELECT c.table_schema, c.table_name, c.column_name, c.data_type \
                 FROM information_schema.columns c \
                 WHERE c.table_schema NOT LIKE 'pg_%' AND c.table_schema <> 'information_schema' \
                 ORDER BY c.table_schema, c.table_name, c.ordinal_position",
                &[],
            )
            .await
            .map_err(pg_error_to_db_error)?;

        let mut grouped: BTreeMap<(String, String), Vec<CachedColumnMeta>> = BTreeMap::new();
        for r in rows {
            let schema: String = r.get(0);
            let table: String = r.get(1);
            let col_name: String = r.get(2);
            let data_type: String = r.get(3);
            grouped
                .entry((schema, table))
                .or_default()
                .push(CachedColumnMeta {
                    name: col_name,
                    data_type,
                    is_primary_key: false,
                });
        }

        let tables = grouped
            .into_iter()
            .map(|((schema, name), columns)| CachedTableMeta {
                schema: Some(schema),
                name,
                kind: TableKind::Table,
                columns,
            })
            .collect();

        let table_hashes = self
            .schema_fingerprints(database)
            .await
            .ok()
            .flatten()
            .unwrap_or_default();

        Ok(SchemaCache {
            database: database.map(ToString::to_string),
            schemas,
            tables,
            version: 1,
            partial: false,
            error: None,
            table_hashes,
        })
    }

    async fn schema_fingerprints(
        &self,
        _database: Option<&str>,
    ) -> DbResult<Option<HashMap<String, String>>> {
        // Modeled after DbGate's tableModifications.js incremental catalog hash (U-10)
        let rows = self
            .client
            .query(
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
                   AND n.nspname NOT LIKE 'pg_toast%'",
                &[],
            )
            .await
            .map_err(pg_error_to_db_error)?;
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
        let start = Instant::now();
        let watcher = self.spawn_cancel_listener(cancel.clone());
        let stmt_res = self.client.prepare(sql).await;

        let result = match stmt_res {
            Ok(stmt) => {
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
                    })
                } else {
                    let columns: Vec<ColumnMeta> = stmt
                        .columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            data_type: c.type_().name().to_string(),
                            nullable: true,
                            is_primary_key: false,
                            fk_ref_table: None,
                            fk_ref_column: None,
                        })
                        .collect();

                    // U-01: Stream rows via `query_raw` and stop immediately at `max_rows + 1`
                    let max_rows = limits.max_rows.map(|m| m as usize);
                    let mut rows: Vec<Vec<DbValue>> =
                        Vec::with_capacity(max_rows.unwrap_or(256).min(10_000));
                    let mut has_more = false;
                    let mut hit_limit = false;

                    {
                        let empty_params: [&(dyn tokio_postgres::types::ToSql + Sync); 0] = [];
                        let stream = self
                            .client
                            .query_raw(&stmt, empty_params)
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
                                    hit_limit = true;
                                    break;
                                }
                            }
                            let decoded: Vec<DbValue> = (0..columns.len())
                                .map(|idx| decode_pg_value(&pg_row, idx, true))
                                .collect();
                            rows.push(decoded);
                        }
                    }

                    // Stream is dropped above before potentially cancelling remaining server output
                    if hit_limit {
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
                    })
                }
            }
            Err(err) => Err(pg_error_to_db_error_with_sql(err, Some(sql))),
        };

        watcher.abort();
        result.map(|r| vec![r])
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
        let watcher = self.spawn_cancel_listener(cancel);
        let dialect = SqlDialect::Postgres;
        let target = dialect.quote_table(schema, table);
        let col_list: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
        let copy_sql = format!(
            "COPY {target} ({}) FROM STDIN WITH (FORMAT csv, NULL '\\N')",
            col_list.join(", ")
        );

        if use_transaction {
            self.client
                .batch_execute("BEGIN")
                .await
                .map_err(pg_error_to_db_error)?;
        }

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

        let final_res = match copy_res {
            Ok(n) => {
                if use_transaction {
                    self.client
                        .batch_execute("COMMIT")
                        .await
                        .map_err(pg_error_to_db_error)?;
                }
                Ok(n)
            }
            Err(err) => {
                if use_transaction {
                    let _ = self.client.batch_execute("ROLLBACK").await;
                }
                Err(err)
            }
        };

        watcher.abort();
        final_res
    }

    async fn execute_transaction(
        &self,
        statements: &[String],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.invalidate_structure_cache();
        let watcher = self.spawn_cancel_listener(cancel);
        self.client
            .batch_execute("BEGIN")
            .await
            .map_err(pg_error_to_db_error)?;

        let mut total = 0u64;
        for sql in statements {
            match self.client.execute(sql, &[]).await {
                Ok(n) => total += n,
                Err(err) => {
                    let _ = self.client.batch_execute("ROLLBACK").await;
                    watcher.abort();
                    return Err(pg_error_to_db_error(err));
                }
            }
        }

        let commit_res = self.client.batch_execute("COMMIT").await;
        watcher.abort();
        commit_res.map_err(pg_error_to_db_error)?;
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
            SqlDialect::Postgres,
        );
        // The SQL already carries `LIMIT limit + 1`, so read that sentinel row
        // ourselves: hitting `max_rows` would fire a cancel request (a brand-new
        // TCP/TLS connection) for a query that has already finished — and a late
        // cancel can abort the next statement on this connection.
        //
        // The SELECT and the (cached) structure lookup are awaited together:
        // tokio-postgres pipelines concurrent requests over one connection, so
        // the round-trips overlap instead of adding up.
        let (results, structure) = tokio::join!(
            self.execute_statement(
                &sql,
                cancel.clone(),
                FetchLimits {
                    max_rows: Some(fetch_limit),
                },
            ),
            self.cached_table_structure(request.schema.as_deref(), &request.table),
        );
        let mut results = results?;
        let mut page = results.pop().unwrap_or_else(empty_query_result);
        trim_page_sentinel(&mut page, request.limit);
        if let Ok(structure) = structure {
            annotate_columns(&mut page.columns, &structure, false);
        }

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
                if let Ok(Some(row)) = self.client.query_opt(&est_sql, &[]).await {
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

        // Exact count guarded by `SET LOCAL statement_timeout` so large scans cannot stall the session
        let watcher = self.spawn_cancel_listener(cancel);
        let count_sql = build_count_sql(schema, table, where_clause, SqlDialect::Postgres);
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        let begin_ok = self.client.batch_execute("BEGIN").await.is_ok();
        if begin_ok {
            let _ = self
                .client
                .batch_execute(&format!(
                    "SET LOCAL statement_timeout = '{timeout_clamped}ms'"
                ))
                .await;
        }
        let res = self.client.query_one(&count_sql, &[]).await;
        if begin_ok {
            let _ = self.client.batch_execute("COMMIT").await;
        }
        watcher.abort();

        match res {
            Ok(row) => {
                let total: i64 = row.get(0);
                Ok(TableCountResult {
                    count: Some(total.max(0) as u64),
                    estimated: false,
                    timed_out: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                })
            }
            Err(err) => {
                if err
                    .as_db_error()
                    .is_some_and(|d| d.code().code() == "57014")
                {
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
        primary_key: &BTreeMap<String, DbValue>,
    ) -> DbResult<CellInspectorPayload> {
        let dialect = SqlDialect::Postgres;
        let target = dialect.quote_table(schema, table);
        let col = dialect.quote_ident(column);
        let where_parts: Vec<String> = primary_key
            .iter()
            .map(|(k, v)| format!("{} = {}", dialect.quote_ident(k), dialect.format_literal(v)))
            .collect();
        let sql = format!(
            "SELECT {col} FROM {target} WHERE {} LIMIT 1",
            where_parts.join(" AND ")
        );
        let row = self
            .client
            .query_opt(&sql, &[])
            .await
            .map_err(pg_error_to_db_error)?;
        let val = row
            .map(|r| decode_pg_value(&r, 0, false))
            .unwrap_or(DbValue::Null);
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
