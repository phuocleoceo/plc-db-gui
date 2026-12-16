use crate::{
    annotate_columns, empty_query_result, group_cached_tables, trim_page_sentinel, StructureCache,
};
use async_trait::async_trait;
use futures::TryStreamExt;
use plc_db_core::{
    CachedColumnMeta, ColumnDef, ColumnMeta, ConnectionConfig, ConnectionTestResult, CountMode,
    DatabaseEngine, DatabaseInfo, DbDriver, DbError, DbResult, DbSession, DbValue, ExplainResult,
    FetchLimits, ForeignKeyDef, IndexDef, PrimaryKeyDef, QueryResult, SchemaCache, SchemaInfo,
    SslMode, TableCountResult, TableDataRequest, TableKind, TableStructure, TableSummary,
};
use plc_db_sql::{
    build_count_sql, build_estimated_count_sql, build_select_page_sql_with_keyset, SqlDialect,
};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tiberius::{
    AuthMethod, Client, ColumnData, Config, EncryptionLevel, QueryItem, QueryStream, Row,
};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;

pub struct MssqlDriver;

pub struct MssqlSession {
    client: Mutex<Client<Compat<TcpStream>>>,
    database: Option<String>,
    read_only: bool,
    structure_cache: StructureCache,
}

impl MssqlSession {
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
        }

        let tcp = TcpStream::connect(tds.get_addr())
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MSSQL TCP connect failed: {e}")))?;
        tcp.set_nodelay(true)?;

        let client = Client::connect(tds, tcp.compat_write())
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MSSQL TDS handshake failed: {e}")))?;

        Ok(Arc::new(MssqlSession {
            client: Mutex::new(client),
            database: config.database.clone(),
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

fn tds_col_to_db_value(col: &ColumnData<'_>) -> DbValue {
    match col {
        ColumnData::U8(Some(v)) => DbValue::int64(i64::from(*v)),
        ColumnData::I16(Some(v)) => DbValue::int64(i64::from(*v)),
        ColumnData::I32(Some(v)) => DbValue::int64(i64::from(*v)),
        ColumnData::I64(Some(v)) => DbValue::int64(*v),
        ColumnData::F32(Some(v)) => DbValue::Float64(f64::from(*v)),
        ColumnData::F64(Some(v)) => DbValue::Float64(*v),
        ColumnData::Bit(Some(b)) => DbValue::Bool(*b),
        ColumnData::String(Some(s)) => DbValue::Text(s.to_string()).into_grid_preview(),
        ColumnData::Guid(Some(g)) => DbValue::Uuid(g.to_string()),
        ColumnData::Binary(Some(b)) => DbValue::bytes(b).into_grid_preview(),
        ColumnData::Numeric(Some(n)) => DbValue::Decimal(n.to_string()),
        ColumnData::Xml(Some(x)) => DbValue::Text(x.to_string()).into_grid_preview(),
        _ => DbValue::Null,
    }
}

fn row_to_values(row: &Row) -> Vec<DbValue> {
    (0..row.len())
        .map(|i| {
            row.try_get_data(i)
                .map(tds_col_to_db_value)
                .unwrap_or(DbValue::Null)
        })
        .collect()
}

trait RowDataExt {
    fn try_get_data(&self, idx: usize) -> Option<&ColumnData<'_>>;
}

impl RowDataExt for Row {
    fn try_get_data(&self, idx: usize) -> Option<&ColumnData<'_>> {
        self.cells().nth(idx).map(|(_, data)| data)
    }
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
        let mut client = self.client.lock().await;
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
        let mut client = self.client.lock().await;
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
        let mut client = self.client.lock().await;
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
        let mut client = self.client.lock().await;
        let rows = client
            .simple_query(
                "SELECT name FROM sys.schemas WHERE principal_id = 1 OR name = 'dbo' ORDER BY name",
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
        let mut client = self.client.lock().await;
        let rows = client
            .query(
                "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE \
                 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @P1 ORDER BY TABLE_TYPE, TABLE_NAME",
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
                }
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let target_schema = schema.unwrap_or("dbo");
        let mut client = self.client.lock().await;

        // One batch = one round-trip for columns, PK, FKs and indexes
        // (the session has a single connection, so 4 sequential queries
        // also blocked every other operation for 4 round-trips).
        let sets = client
            .query(
                "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, ORDINAL_POSITION FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @P1 AND TABLE_NAME = @P2 ORDER BY ORDINAL_POSITION; \
                 SELECT kcu.COLUMN_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @P1 AND tc.TABLE_NAME = @P2; \
                 SELECT fk.name, c1.name, s2.name, t2.name, c2.name FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id JOIN sys.tables t1 ON fkc.parent_object_id = t1.object_id JOIN sys.schemas s1 ON t1.schema_id = s1.schema_id JOIN sys.columns c1 ON fkc.parent_object_id = c1.object_id AND fkc.parent_column_id = c1.column_id JOIN sys.tables t2 ON fkc.referenced_object_id = t2.object_id JOIN sys.schemas s2 ON t2.schema_id = s2.schema_id JOIN sys.columns c2 ON fkc.referenced_object_id = c2.object_id AND fkc.referenced_column_id = c2.column_id WHERE s1.name = @P1 AND t1.name = @P2; \
                 SELECT i.name, i.is_unique, i.is_primary_key, i.type_desc FROM sys.indexes i JOIN sys.tables t ON i.object_id = t.object_id JOIN sys.schemas s ON t.schema_id = s.schema_id WHERE s.name = @P1 AND t.name = @P2 AND i.name IS NOT NULL",
                &[&target_schema, &table],
            )
            .await
            .map_err(map_tds_err)?;
        let mut sets = collect_result_sets(sets, 4).await?;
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
                ColumnDef {
                    is_primary_key: pk_cols.contains(&name),
                    name,
                    data_type,
                    nullable,
                    default_value,
                    is_auto_increment: false,
                    comment: None,
                    ordinal_position: pos,
                }
            })
            .collect();

        let fk_rows = sets.next().unwrap_or_default();

        let foreign_keys: Vec<ForeignKeyDef> = fk_rows
            .into_iter()
            .map(|r| ForeignKeyDef {
                name: r.get::<&str, _>(0).unwrap_or_default().to_string(),
                columns: vec![r.get::<&str, _>(1).unwrap_or_default().to_string()],
                ref_schema: r.get::<&str, _>(2).map(ToString::to_string),
                ref_table: r.get::<&str, _>(3).unwrap_or_default().to_string(),
                ref_columns: vec![r.get::<&str, _>(4).unwrap_or_default().to_string()],
                on_update: None,
                on_delete: None,
            })
            .collect();

        let idx_rows = sets.next().unwrap_or_default();

        let indexes: Vec<IndexDef> = idx_rows
            .into_iter()
            .map(|r| IndexDef {
                name: r.get::<&str, _>(0).unwrap_or_default().to_string(),
                columns: vec![],
                is_unique: r.get::<bool, _>(1).unwrap_or(false),
                is_primary: r.get::<bool, _>(2).unwrap_or(false),
                index_type: r.get::<&str, _>(3).map(ToString::to_string),
            })
            .collect();

        let primary_key = if pk_cols.is_empty() {
            None
        } else {
            Some(PrimaryKeyDef {
                name: Some(format!("PK_{table}")),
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
        _object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        let structure = self.get_table_structure(schema, name).await?;
        let spec = plc_db_core::CreateTableSpec {
            schema: structure.schema,
            name: structure.name,
            columns: structure.columns,
            foreign_keys: structure.foreign_keys,
            indexes: structure.indexes,
        };
        Ok(plc_db_sql::build_create_table_sql(&spec, SqlDialect::Mssql).join(";\n") + ";")
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        // One batch (tables + every column with its PK flag) for all schemas,
        // instead of 4 queries per table over the single connection.
        let mut sets = {
            let mut client = self.client.lock().await;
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
        let start = Instant::now();
        if may_change_structure(sql) {
            self.structure_cache.clear();
        }
        let mut client = self.client.lock().await;
        let max_rows = limits.max_rows.map(|m| m as usize);

        let fut = async {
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
                            });
                            current_has_more = false;
                        }
                        current_cols = Some(
                            meta.columns()
                                .iter()
                                .map(|c| ColumnMeta {
                                    name: c.name().to_string(),
                                    data_type: format!("{:?}", c.column_type()),
                                    nullable: true,
                                    is_primary_key: false,
                                    fk_ref_table: None,
                                    fk_ref_column: None,
                                })
                                .collect(),
                        );
                    }
                    QueryItem::Row(row) => {
                        if current_cols.is_none() {
                            current_cols = Some(
                                row.columns()
                                    .iter()
                                    .map(|c| ColumnMeta {
                                        name: c.name().to_string(),
                                        data_type: format!("{:?}", c.column_type()),
                                        nullable: true,
                                        is_primary_key: false,
                                        fk_ref_table: None,
                                        fk_ref_column: None,
                                    })
                                    .collect(),
                            );
                        }
                        if let Some(limit) = max_rows {
                            if current_rows.len() >= limit {
                                current_has_more = true;
                                break;
                            }
                        }
                        current_rows.push(row_to_values(&row));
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
                });
            }

            if out.is_empty() {
                out.push(QueryResult {
                    columns: vec![],
                    rows: vec![],
                    rows_affected: Some(0),
                    total_rows: None,
                    total_rows_estimated: false,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    has_more: false,
                    message: Some("Command completed successfully".into()),
                    result_id: None,
                });
            }
            Ok::<Vec<QueryResult>, DbError>(out)
        };

        tokio::select! {
            _ = cancel.cancelled() => Err(DbError::Cancelled),
            res = fut => res,
        }
    }

    async fn execute_transaction(
        &self,
        statements: &[String],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.structure_cache.clear();
        let mut client = self.client.lock().await;
        client
            .simple_query("BEGIN TRANSACTION")
            .await
            .map_err(map_tds_err)?
            .into_results()
            .await
            .map_err(map_tds_err)?;

        let mut total = 0u64;
        for sql in statements {
            match client.execute(sql, &[]).await {
                Ok(res) => total += res.total(),
                Err(err) => {
                    let _ = client.simple_query("ROLLBACK TRANSACTION").await;
                    return Err(map_tds_err(err));
                }
            }
        }
        client
            .simple_query("COMMIT TRANSACTION")
            .await
            .map_err(map_tds_err)?
            .into_results()
            .await
            .map_err(map_tds_err)?;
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
            self.execute_transaction(&statements, cancel).await
        } else {
            let mut client = self.client.lock().await;
            let mut total = 0u64;
            for stmt in &statements {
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
        // `max_rows` = LIMIT + 1: stopping early would leave unread rows that
        // tiberius must drain before the next request on this single connection.
        let mut results = self
            .execute_statement(
                &sql,
                cancel.clone(),
                FetchLimits {
                    max_rows: Some(fetch_limit),
                },
            )
            .await?;
        let mut page = results.pop().unwrap_or_else(empty_query_result);
        trim_page_sentinel(&mut page, request.limit);

        // PK / FK annotations make the grid editable (they were never set for MSSQL).
        if let Ok(structure) = self
            .cached_table_structure(request.schema.as_deref(), &request.table)
            .await
        {
            annotate_columns(&mut page.columns, &structure, true);
        }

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

        if !exact && !has_filter {
            if let Some(est_sql) = build_estimated_count_sql(schema, table, SqlDialect::Mssql) {
                let mut client = self.client.lock().await;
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
        let timeout_clamped = timeout_ms.clamp(200, 30_000);
        let mut client = self.client.lock().await;
        let query_fut = async {
            let stream = client
                .simple_query(&format!("SET LOCK_TIMEOUT {timeout_clamped}; {count_sql}"))
                .await
                .map_err(map_tds_err)?;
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
        };

        match tokio::time::timeout(Duration::from_millis(timeout_clamped), query_fut).await {
            Ok(Ok(total)) => Ok(TableCountResult {
                count: Some(total),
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

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let batch = format!("SET SHOWPLAN_TEXT ON;\nGO\n{sql}");
        let res = self
            .execute_statement(&batch, cancel, FetchLimits::default())
            .await;
        let plan = match res {
            Ok(sets) => sets
                .into_iter()
                .flat_map(|s| s.rows)
                .map(|r| {
                    r.iter()
                        .map(DbValue::to_display_string)
                        .collect::<Vec<_>>()
                        .join(" | ")
                })
                .collect::<Vec<_>>()
                .join("\n"),
            Err(e) => format!("SHOWPLAN error: {e}"),
        };
        Ok(ExplainResult {
            format: "text".into(),
            plan,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }
}
