use crate::build_cell_inspector_payload;
use async_trait::async_trait;
use mysql_async::prelude::*;
use mysql_async::{OptsBuilder, Pool, Row, SslOpts, Value};
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, CellInspectorPayload, ColumnDef, ColumnMeta,
    ConnectionConfig, ConnectionTestResult, DatabaseEngine, DatabaseInfo, DbDriver, DbError,
    DbResult, DbSession, DbValue, ExplainResult, ForeignKeyDef, IndexDef, PrimaryKeyDef,
    QueryResult, RoutineDef, SchemaCache, SchemaInfo, SslMode, TableDataRequest, TableKind,
    TableStructure, TableSummary, TriggerDef,
};
use plc_db_sql::{build_count_sql, build_select_page_sql, SqlDialect};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use tokio_util::sync::CancellationToken;

pub struct MySqlDriver;

pub struct MySqlSession {
    pool: Pool,
    database: Option<String>,
    read_only: bool,
}

#[async_trait]
impl DbDriver for MySqlDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::MySql
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let mut opts = OptsBuilder::default()
            .ip_or_hostname(config.effective_host())
            .tcp_port(config.effective_port());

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
        let _: Option<u8> = conn
            .query_first("SELECT 1")
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MySQL ping failed: {e}")))?;
        drop(conn);

        Ok(Arc::new(MySqlSession {
            pool,
            database: config.database.clone(),
            read_only: config.read_only,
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
        Value::Bytes(b) => match String::from_utf8(b.clone()) {
            Ok(s) => DbValue::Text(s),
            Err(_) => DbValue::bytes(&b),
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
    if msg.contains("Query execution was interrupted") {
        return DbError::Cancelled;
    }
    DbError::QueryFailed {
        message: msg,
        line: None,
        col: None,
        detail: None,
    }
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
        let ver: Option<String> = conn.query_first("SELECT VERSION()").await.map_err(map_mysql_err)?;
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
        let target_db = schema.or(database).or(self.database.as_deref());
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;

        let rows: Vec<(String, String, String, Option<u64>, Option<String>)> = match target_db {
            Some(db) => conn
                .exec(
                    "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT \
                     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME",
                    (db,),
                )
                .await
                .map_err(map_mysql_err)?,
            None => conn
                .query(
                    "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT \
                     FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_TYPE, TABLE_NAME",
                )
                .await
                .map_err(map_mysql_err)?,
        };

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
        let target_db = schema.or(database).or(self.database.as_deref()).unwrap_or("");
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let rows: Vec<(String, String, String, String, String)> = conn
            .exec(
                "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT \
                 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE())",
                (target_db,),
            )
            .await
            .map_err(map_mysql_err)?;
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
        let target_db = schema.or(database).or(self.database.as_deref()).unwrap_or("");
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let rows: Vec<(String, String, String, Option<String>)> = conn
            .exec(
                "SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE, DATA_TYPE \
                 FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE())",
                (target_db,),
            )
            .await
            .map_err(map_mysql_err)?;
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
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;

        let col_rows: Vec<(
            String,
            String,
            String,
            Option<String>,
            String,
            String,
            String,
            u32,
        )> = conn
            .exec(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ORDINAL_POSITION \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE()) AND TABLE_NAME = ? \
                 ORDER BY ORDINAL_POSITION",
                (db, table),
            )
            .await
            .map_err(map_mysql_err)?;

        let mut pk_cols = Vec::new();
        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(|(name, data_type, nullable, default_value, key, extra, comment, pos)| {
                let is_pk = key == "PRI";
                if is_pk {
                    pk_cols.push(name.clone());
                }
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
            })
            .collect();

        let fk_rows: Vec<(String, String, String, String, String)> = conn
            .exec(
                "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
                 FROM information_schema.KEY_COLUMN_USAGE \
                 WHERE TABLE_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE()) AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL",
                (db, table),
            )
            .await
            .map_err(map_mysql_err)?;

        let foreign_keys: Vec<ForeignKeyDef> = fk_rows
            .into_iter()
            .map(|(name, col, ref_schema, ref_table, ref_col)| ForeignKeyDef {
                name,
                columns: vec![col],
                ref_schema: Some(ref_schema),
                ref_table,
                ref_columns: vec![ref_col],
                on_update: None,
                on_delete: None,
            })
            .collect();

        let idx_rows: Vec<(String, i32, String, String)> = conn
            .exec(
                "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, INDEX_TYPE \
                 FROM information_schema.STATISTICS \
                 WHERE TABLE_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE()) AND TABLE_NAME = ? \
                 ORDER BY INDEX_NAME, SEQ_IN_INDEX",
                (db, table),
            )
            .await
            .map_err(map_mysql_err)?;

        let mut idx_map: BTreeMap<String, IndexDef> = BTreeMap::new();
        for (name, non_unique, col, idx_type) in idx_rows {
            let entry = idx_map.entry(name.clone()).or_insert_with(|| IndexDef {
                is_primary: name == "PRIMARY",
                is_unique: non_unique == 0,
                name,
                columns: vec![],
                index_type: Some(idx_type),
            });
            entry.columns.push(col);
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
            kind: TableKind::Table,
            columns,
            primary_key,
            foreign_keys,
            indexes: idx_map.into_values().collect(),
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
        let tables = self.list_tables(database, None).await?;
        let mut cached = Vec::with_capacity(tables.len());
        for t in tables {
            if let Ok(st) = self.get_table_structure(t.schema.as_deref(), &t.name).await {
                cached.push(CachedTableMeta {
                    schema: t.schema,
                    name: t.name,
                    kind: t.kind,
                    columns: st
                        .columns
                        .into_iter()
                        .map(|c| CachedColumnMeta {
                            name: c.name,
                            data_type: c.data_type,
                            is_primary_key: c.is_primary_key,
                        })
                        .collect(),
                });
            }
        }
        Ok(SchemaCache {
            database: database.or(self.database.as_deref()).map(ToString::to_string),
            schemas: vec![],
            tables: cached,
        })
    }

    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
    ) -> DbResult<Vec<QueryResult>> {
        let start = Instant::now();
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let conn_id = conn.id();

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
                    let affected = result_set.affected_rows();
                    result_set.drop_result().await.map_err(map_mysql_err)?;
                    results.push(QueryResult {
                        columns: vec![],
                        rows: vec![],
                        rows_affected: Some(affected),
                        total_rows: None,
                        elapsed_ms: start.elapsed().as_millis() as u64,
                        has_more: false,
                        message: Some(format!("{affected} row(s) affected")),
                    });
                } else {
                    let raw_rows: Vec<Row> =
                        result_set.collect().await.map_err(map_mysql_err)?;
                    let rows: Vec<Vec<DbValue>> = raw_rows
                        .into_iter()
                        .map(|r| {
                            r.unwrap()
                                .into_iter()
                                .map(|v| mysql_val_to_db_value(v, true))
                                .collect()
                        })
                        .collect();
                    results.push(QueryResult {
                        columns: cols_meta,
                        rows,
                        rows_affected: None,
                        total_rows: None,
                        elapsed_ms: start.elapsed().as_millis() as u64,
                        has_more: false,
                        message: None,
                    });
                }
            }
            if results.is_empty() {
                results.push(QueryResult {
                    columns: vec![],
                    rows: vec![],
                    rows_affected: Some(result_set.affected_rows()),
                    total_rows: None,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    has_more: false,
                    message: Some(format!("{} row(s) affected", result_set.affected_rows())),
                });
            }
            Ok::<Vec<QueryResult>, DbError>(results)
        }
        .await;

        watcher.abort();
        query_res
    }

    async fn execute_transaction(
        &self,
        statements: &[String],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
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
        for sql in statements {
            if let Err(err) = tx.query_drop(sql).await {
                let _ = tx.rollback().await;
                return Err(map_mysql_err(err));
            }
            total += tx.affected_rows().unwrap_or(0);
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
        let sql = build_select_page_sql(
            request.schema.as_deref(),
            &request.table,
            where_clause,
            &request.sorts,
            fetch_limit,
            request.offset,
            SqlDialect::MySql,
        );
        let mut results = self.execute_statement(&sql, cancel).await?;
        let mut page = results.pop().unwrap_or(QueryResult {
            columns: vec![],
            rows: vec![],
            rows_affected: None,
            total_rows: None,
            elapsed_ms: 0,
            has_more: false,
            message: None,
        });

        if page.rows.len() > request.limit as usize {
            page.rows.truncate(request.limit as usize);
            page.has_more = true;
        }

        if let Ok(structure) = self
            .get_table_structure(request.schema.as_deref(), &request.table)
            .await
        {
            for col_meta in &mut page.columns {
                if let Some(def) = structure.columns.iter().find(|c| c.name == col_meta.name) {
                    col_meta.data_type = def.data_type.clone();
                    col_meta.nullable = def.nullable;
                    col_meta.is_primary_key = def.is_primary_key;
                }
                if let Some(fk) = structure
                    .foreign_keys
                    .iter()
                    .find(|fk| fk.columns.iter().any(|c| c == &col_meta.name))
                {
                    col_meta.fk_ref_table = Some(fk.ref_table.clone());
                    col_meta.fk_ref_column = fk.ref_columns.first().cloned();
                }
            }
        }

        if request.include_total_count {
            let count_sql = build_count_sql(
                request.schema.as_deref(),
                &request.table,
                where_clause,
                SqlDialect::MySql,
            );
            if let Ok(mut conn) = self.pool.get_conn().await {
                if let Ok(Some(total)) = conn.query_first::<u64, _>(&count_sql).await {
                    page.total_rows = Some(total);
                }
            }
        }

        Ok(page)
    }

    async fn fetch_full_cell(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
        primary_key: &BTreeMap<String, DbValue>,
    ) -> DbResult<CellInspectorPayload> {
        let dialect = SqlDialect::MySql;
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
        let mut conn = self
            .pool
            .get_conn()
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let row: Option<Row> = conn.query_first(&sql).await.map_err(map_mysql_err)?;
        let val = row
            .and_then(|r| r.unwrap().into_iter().next())
            .map(|v| mysql_val_to_db_value(v, false))
            .unwrap_or(DbValue::Null);
        Ok(build_cell_inspector_payload(column, val))
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let res = self
            .execute_statement(&format!("EXPLAIN FORMAT=JSON {sql}"), cancel)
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
