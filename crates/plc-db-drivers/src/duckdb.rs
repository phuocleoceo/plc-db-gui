use async_trait::async_trait;
use duckdb::{types::ValueRef, Connection};
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, ColumnDef, ColumnMeta, ConnectionConfig,
    ConnectionTestResult, DatabaseEngine, DatabaseInfo, DbDriver, DbError, DbResult, DbSession,
    DbValue, ExplainResult, QueryResult, SchemaCache, SchemaInfo, TableDataRequest, TableKind,
    TableStructure, TableSummary,
};
use plc_db_sql::{build_select_page_sql, SqlDialect};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio_util::sync::CancellationToken;

pub struct DuckDbDriver;

pub struct DuckDbSession {
    conn: Arc<Mutex<Connection>>,
    read_only: bool,
}

#[async_trait]
impl DbDriver for DuckDbDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::DuckDb
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let path = config
            .file_path
            .clone()
            .or_else(|| config.database.clone())
            .unwrap_or_else(|| ":memory:".to_string());
        let read_only = config.read_only;

        let conn = tokio::task::spawn_blocking(move || {
            if path == ":memory:" {
                Connection::open_in_memory()
            } else {
                Connection::open(&path)
            }
            .map_err(|e| DbError::ConnectionFailed(format!("DuckDB open failed: {e}")))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))??;

        Ok(Arc::new(DuckDbSession {
            conn: Arc::new(Mutex::new(conn)),
            read_only,
        }))
    }

    async fn test_connection(&self, config: &ConnectionConfig) -> DbResult<ConnectionTestResult> {
        let start = Instant::now();
        let session = self.connect(config).await?;
        let version = session.server_version().await?;
        Ok(ConnectionTestResult {
            success: true,
            server_version: Some(format!("DuckDB {version}")),
            latency_ms: start.elapsed().as_millis() as u64,
            message: "Successfully opened DuckDB database".into(),
        })
    }
}

fn duck_val_to_db_value(v: ValueRef<'_>) -> DbValue {
    match v {
        ValueRef::Null => DbValue::Null,
        ValueRef::Boolean(b) => DbValue::Bool(b),
        ValueRef::TinyInt(i) => DbValue::int64(i64::from(i)),
        ValueRef::SmallInt(i) => DbValue::int64(i64::from(i)),
        ValueRef::Int(i) => DbValue::int64(i64::from(i)),
        ValueRef::BigInt(i) => DbValue::int64(i),
        ValueRef::Float(f) => DbValue::Float64(f64::from(f)),
        ValueRef::Double(f) => DbValue::Float64(f),
        ValueRef::Text(bytes) => DbValue::Text(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => DbValue::bytes(bytes),
        other => DbValue::Text(format!("{other:?}")),
    }
}

#[async_trait]
impl DbSession for DuckDbSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::DuckDb
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            guard
                .query_row("SELECT 1", [], |_| Ok(()))
                .map_err(|e| DbError::ConnectionFailed(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn server_version(&self) -> DbResult<String> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            guard
                .query_row("SELECT version()", [], |r| r.get::<_, String>(0))
                .map_err(|e| DbError::Internal(e.to_string()))
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        Ok(vec![DatabaseInfo {
            name: "main".into(),
            size_bytes: None,
            is_default: true,
        }])
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        Ok(vec![SchemaInfo {
            name: "main".into(),
            database: Some("main".into()),
        }])
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let target_schema = schema.unwrap_or("main").to_string();
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT table_schema, table_name, table_type \
                     FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([target_schema], |r| {
                    let s: String = r.get(0)?;
                    let n: String = r.get(1)?;
                    let t: String = r.get(2)?;
                    Ok(TableSummary {
                        schema: Some(s),
                        name: n,
                        kind: if t.contains("VIEW") {
                            TableKind::View
                        } else {
                            TableKind::Table
                        },
                        row_count_estimate: None,
                        comment: None,
                    })
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| DbError::Internal(e.to_string()))?);
            }
            Ok(out)
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        let target_schema = schema.unwrap_or("main").to_string();
        let table_name = table.to_string();
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard
                .prepare(
                    "SELECT column_name, data_type, is_nullable, column_default, ordinal_position \
                     FROM information_schema.columns \
                     WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                )
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map([&target_schema, &table_name], |r| {
                    Ok(ColumnDef {
                        name: r.get(0)?,
                        data_type: r.get(1)?,
                        nullable: r.get::<_, String>(2)? == "YES",
                        default_value: r.get(3)?,
                        is_primary_key: false,
                        is_auto_increment: false,
                        comment: None,
                        ordinal_position: r.get::<_, i32>(4)? as u32,
                    })
                })
                .map_err(|e| DbError::Internal(e.to_string()))?;
            let mut cols = Vec::new();
            for row in rows {
                cols.push(row.map_err(|e| DbError::Internal(e.to_string()))?);
            }
            Ok(TableStructure {
                schema: Some(target_schema),
                name: table_name,
                kind: TableKind::Table,
                columns: cols,
                primary_key: None,
                foreign_keys: vec![],
                indexes: vec![],
                unique_constraints: vec![],
                triggers: vec![],
                comment: None,
            })
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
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
            foreign_keys: vec![],
            indexes: vec![],
        };
        Ok(plc_db_sql::build_create_table_sql(&spec, SqlDialect::DuckDb).join(";\n") + ";")
    }

    async fn build_schema_cache(&self, _database: Option<&str>) -> DbResult<SchemaCache> {
        let tables = self.list_tables(None, Some("main")).await?;
        let mut cached = Vec::new();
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
                            is_primary_key: false,
                        })
                        .collect(),
                });
            }
        }
        Ok(SchemaCache {
            database: Some("main".into()),
            schemas: vec!["main".into()],
            tables: cached,
        })
    }

    async fn execute_statement(
        &self,
        sql: &str,
        _cancel: CancellationToken,
    ) -> DbResult<Vec<QueryResult>> {
        let conn = Arc::clone(&self.conn);
        let sql_owned = sql.to_string();
        tokio::task::spawn_blocking(move || {
            let start = Instant::now();
            let guard = conn.lock().map_err(|e| DbError::Internal(e.to_string()))?;
            let mut stmt = guard.prepare(&sql_owned).map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
            let mut rows = stmt.query([]).map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
            let col_count = rows.as_ref().map(|s| s.column_count()).unwrap_or(0);
            let columns: Vec<ColumnMeta> = (0..col_count)
                .map(|i| ColumnMeta {
                    name: rows
                        .as_ref()
                        .and_then(|s| s.column_name(i).ok())
                        .cloned()
                        .unwrap_or_else(|| format!("col_{i}")),
                    data_type: "ANY".into(),
                    nullable: true,
                    is_primary_key: false,
                    fk_ref_table: None,
                    fk_ref_column: None,
                })
                .collect();
            let mut out_rows = Vec::new();
            while let Some(row) = rows.next().map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })? {
                let vals = (0..col_count)
                    .map(|i| {
                        duck_val_to_db_value(row.get_ref(i).unwrap_or(ValueRef::Null))
                            .into_grid_preview()
                    })
                    .collect();
                out_rows.push(vals);
            }
            Ok(vec![QueryResult {
                columns,
                rows: out_rows,
                rows_affected: None,
                total_rows: None,
                elapsed_ms: start.elapsed().as_millis() as u64,
                has_more: false,
                message: None,
            }])
        })
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
    }

    async fn execute_transaction(
        &self,
        statements: &[String],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        self.execute_statement("BEGIN TRANSACTION", cancel.clone())
            .await?;
        for stmt in statements {
            if let Err(err) = self.execute_statement(stmt, cancel.clone()).await {
                let _ = self.execute_statement("ROLLBACK", cancel.clone()).await;
                return Err(err);
            }
        }
        self.execute_statement("COMMIT", cancel).await?;
        Ok(statements.len() as u64)
    }

    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        where_clause: Option<&str>,
        _order_by_clause: Option<&str>,
        cancel: CancellationToken,
    ) -> DbResult<QueryResult> {
        let sql = build_select_page_sql(
            request.schema.as_deref(),
            &request.table,
            where_clause,
            &request.sorts,
            request.limit,
            request.offset,
            SqlDialect::DuckDb,
        );
        self.execute_statement(&sql, cancel)
            .await
            .map(|mut v| v.pop().unwrap())
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult> {
        let start = Instant::now();
        let res = self
            .execute_statement(&format!("EXPLAIN {sql}"), cancel)
            .await?;
        let plan = res
            .first()
            .map(|r| {
                r.rows
                    .iter()
                    .map(|row| {
                        row.iter()
                            .map(DbValue::to_display_string)
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        Ok(ExplainResult {
            format: "text".into(),
            plan,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }
}
