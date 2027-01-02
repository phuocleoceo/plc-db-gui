use crate::{
    changeset::{CheckedStatement, RowLocator},
    connection::{ConnectionConfig, ConnectionTestResult, DatabaseEngine},
    error::{DbError, DbResult},
    query::{
        ColumnMeta, ExplainResult, FetchLimits, QueryResult, TableCountResult, TableDataRequest,
        TransactionState,
    },
    schema::{
        retain_fingerprints, DatabaseInfo, MongoCollectionInfo, MongoDocumentsPage,
        MongoQueryRequest, RedisKeyDetail, RedisKeyInfo, RedisValuePayload, RoutineDef,
        SchemaCache, SchemaInfo, SequenceDef, TableRef, TableStructure, TableSummary, TriggerDef,
        TypeDef,
    },
    value::{CellInspectorPayload, DbValue},
};
use async_trait::async_trait;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Approximate size at which a streamed batch is sent even if it holds fewer rows
/// than asked for, so wide rows (documents, blobs) do not pile up in memory.
const STREAM_BATCH_BYTES: usize = 8 * 1024 * 1024;

/// One batch of a streamed result set. The first batch is always sent, even when
/// the result has no rows, so the receiver learns the columns.
#[derive(Debug, Clone)]
pub struct RowBatch {
    pub columns: Arc<Vec<ColumnMeta>>,
    pub rows: Vec<Vec<DbValue>>,
}

/// Groups the rows of a result set into [`RowBatch`]es bounded by row count and size.
pub struct RowBatcher {
    columns: Arc<Vec<ColumnMeta>>,
    rows: Vec<Vec<DbValue>>,
    bytes: usize,
    batch_rows: usize,
    sent: bool,
}

impl RowBatcher {
    pub fn new(columns: Vec<ColumnMeta>, batch_rows: usize) -> Self {
        Self {
            columns: Arc::new(columns),
            rows: Vec::new(),
            bytes: 0,
            batch_rows: batch_rows.max(1),
            sent: false,
        }
    }

    /// Adds a row; returns a batch once one is full.
    pub fn push(&mut self, row: Vec<DbValue>) -> Option<RowBatch> {
        self.bytes += row.iter().map(DbValue::approx_bytes).sum::<usize>();
        self.rows.push(row);
        (self.rows.len() >= self.batch_rows || self.bytes >= STREAM_BATCH_BYTES)
            .then(|| self.take())
    }

    /// The remaining rows, or the empty first batch of a result without rows.
    pub fn finish(mut self) -> Option<RowBatch> {
        (!self.rows.is_empty() || !self.sent).then(|| self.take())
    }

    fn take(&mut self) -> RowBatch {
        self.sent = true;
        self.bytes = 0;
        RowBatch {
            columns: Arc::clone(&self.columns),
            rows: std::mem::take(&mut self.rows),
        }
    }
}

/// Factory trait implemented by each database engine driver.
#[async_trait]
pub trait DbDriver: Send + Sync {
    fn engine(&self) -> DatabaseEngine;

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>>;

    async fn test_connection(&self, config: &ConnectionConfig) -> DbResult<ConnectionTestResult>;
}

/// Active connection session supporting metadata inspection, queries,
/// transactional execution, cancellation, and engine-specific operations.
#[async_trait]
pub trait DbSession: Send + Sync {
    fn engine(&self) -> DatabaseEngine;

    fn is_read_only(&self) -> bool;

    async fn ping(&self) -> DbResult<()>;

    async fn server_version(&self) -> DbResult<String>;

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>>;

    async fn list_schemas(&self, database: Option<&str>) -> DbResult<Vec<SchemaInfo>>;

    async fn list_tables(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>>;

    async fn list_triggers(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<TriggerDef>> {
        Ok(vec![])
    }

    async fn list_routines(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<RoutineDef>> {
        Ok(vec![])
    }

    async fn list_sequences(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<SequenceDef>> {
        Ok(vec![])
    }

    async fn list_types(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<TypeDef>> {
        Ok(vec![])
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure>;

    /// Tables that declare a foreign key referencing `(schema, table)`.
    async fn list_referencing_tables(
        &self,
        _schema: Option<&str>,
        _table: &str,
    ) -> DbResult<Vec<TableRef>> {
        Ok(vec![])
    }

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String>;

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache>;

    /// Lightweight catalog fingerprint map (`schema.table` -> hash) for incremental schema
    /// refresh (U-10). Returns `Ok(None)` if the engine does not support fingerprinting.
    async fn schema_fingerprints(
        &self,
        _database: Option<&str>,
    ) -> DbResult<Option<HashMap<String, String>>> {
        Ok(None)
    }

    /// [`DbSession::build_schema_cache`] limited to `schemas` (the connection's
    /// visible schemas; empty: the engine's default scope). By default the whole
    /// cache is built and then filtered; engines with expensive catalogs override it.
    async fn build_schema_cache_for(
        &self,
        database: Option<&str>,
        schemas: &[String],
    ) -> DbResult<SchemaCache> {
        let mut cache = self.build_schema_cache(database).await?;
        cache.retain_schemas(schemas);
        Ok(cache)
    }

    /// [`DbSession::schema_fingerprints`] with the scope of
    /// [`DbSession::build_schema_cache_for`].
    async fn schema_fingerprints_for(
        &self,
        database: Option<&str>,
        schemas: &[String],
    ) -> DbResult<Option<HashMap<String, String>>> {
        let mut hashes = self.schema_fingerprints(database).await?;
        if let Some(map) = hashes.as_mut() {
            retain_fingerprints(map, schemas);
        }
        Ok(hashes)
    }

    /// Executes a single SQL (or engine command) statement with streaming row limits (U-01)
    /// and returns one or more result sets.
    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>>;

    /// Runs one query and sends its rows (complete values) through `out` in batches
    /// of at most `batch_rows`, so exporting a large result needs constant memory.
    /// Stops early, without an error, when the receiver is dropped.
    ///
    /// By default the whole result is fetched first; SQL drivers override this.
    async fn stream_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
        batch_rows: usize,
        out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let full = FetchLimits {
            max_rows: None,
            full_values: true,
        };
        let Some(result) = self.execute_statement(sql, cancel, full).await?.pop() else {
            return Ok(());
        };
        if result.columns.is_empty() {
            return Ok(());
        }
        let mut batcher = RowBatcher::new(result.columns, batch_rows);
        for row in result.rows {
            if let Some(batch) = batcher.push(row) {
                if out.send(batch).await.is_err() {
                    return Ok(());
                }
            }
        }
        if let Some(batch) = batcher.finish() {
            let _ = out.send(batch).await;
        }
        Ok(())
    }

    /// Sends every document of a collection (complete values) through `out`, one
    /// column per top-level field used anywhere in it (document databases).
    async fn stream_collection(
        &self,
        _schema: Option<&str>,
        _collection: &str,
        _cancel: CancellationToken,
        _batch_rows: usize,
        _out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "Exporting a collection".into(),
        })
    }

    /// Opens a transaction that spans several calls (an all-or-nothing import) and
    /// is ended with [`DbSession::commit`] / [`DbSession::rollback`]. `Ok(false)`:
    /// the engine cannot do that, so every batch commits on its own.
    async fn begin_transaction(&self) -> DbResult<bool> {
        Ok(false)
    }

    /// Executes a sequence of SQL statements atomically inside a single transaction.
    ///
    /// Thin wrapper over [`DbSession::execute_checked_transaction`] with every
    /// statement unchecked (imports, DDL, scripts).
    async fn execute_transaction(
        &self,
        statements: &[String],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        let checked: Vec<CheckedStatement> = statements
            .iter()
            .map(|sql| CheckedStatement::unchecked(sql.as_str()))
            .collect();
        self.execute_checked_transaction(&checked, cancel).await
    }

    /// Executes statements atomically inside a single transaction. After each
    /// statement with `expected_rows = Some(n)`, the transaction is rolled back
    /// and [`DbError::AffectedRowsMismatch`] returned unless exactly `n` rows
    /// were affected (U2-03). Returns the total number of affected rows.
    async fn execute_checked_transaction(
        &self,
        _statements: &[CheckedStatement],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "transactions".into(),
        })
    }

    /// High-throughput bulk row import (U-44). Drivers may override with native
    /// `COPY FROM STDIN` (Postgres) or multi-row batched inserts.
    async fn bulk_import_rows(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _columns: &[String],
        _rows: &[Vec<DbValue>],
        _use_transaction: bool,
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "bulk_import_rows".into(),
        })
    }

    /// Fetches a paginated, filtered, sorted page of rows from a table.
    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        where_clause: Option<&str>,
        order_by_clause: Option<&str>,
        cancel: CancellationToken,
    ) -> DbResult<QueryResult>;

    /// Counts rows for a table using either fast catalog estimates (`exact = false`)
    /// or a bounded-timeout `COUNT(*)` (`exact = true`) (U-07).
    async fn count_table_rows(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _where_clause: Option<&str>,
        _exact: bool,
        _timeout_ms: u64,
        _cancel: CancellationToken,
    ) -> DbResult<TableCountResult> {
        Ok(TableCountResult {
            count: None,
            estimated: false,
            timed_out: false,
            elapsed_ms: 0,
        })
    }

    /// Fetches the full, non-truncated value of a single cell for Cell Inspector.
    /// Implementations must fail unless the locator matches exactly one row.
    async fn fetch_full_cell(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _column: &str,
        _locator: &RowLocator,
    ) -> DbResult<CellInspectorPayload> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "fetch_full_cell".into(),
        })
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult>;

    // -----------------------------------------------------------------------
    // Manual transaction control (engines like Oracle that do not auto-commit)
    // -----------------------------------------------------------------------

    /// Whether this session keeps DML pending until `commit` / `rollback`, and
    /// whether uncommitted work currently exists.
    fn transaction_state(&self) -> TransactionState {
        TransactionState::default()
    }

    /// Commits the pending transaction.
    async fn commit(&self) -> DbResult<()> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "manual COMMIT".into(),
        })
    }

    /// Rolls back the pending transaction.
    async fn rollback(&self) -> DbResult<()> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "manual ROLLBACK".into(),
        })
    }

    /// Toggles auto-commit mode for sessions that support manual transactions.
    async fn set_auto_commit(&self, _auto_commit: bool) -> DbResult<TransactionState> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "set_auto_commit".into(),
        })
    }

    // -----------------------------------------------------------------------
    // Redis-specific optional operations (Phase 4)
    // -----------------------------------------------------------------------

    async fn redis_scan_keys(&self, _pattern: &str, _count: u32) -> DbResult<Vec<RedisKeyInfo>> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "redis_scan_keys".into(),
        })
    }

    async fn redis_get_key(&self, _key: &str) -> DbResult<RedisKeyDetail> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "redis_get_key".into(),
        })
    }

    async fn redis_set_key(
        &self,
        _key: &str,
        _value: &RedisValuePayload,
        _ttl_seconds: Option<i64>,
    ) -> DbResult<()> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "redis_set_key".into(),
        })
    }

    async fn redis_delete_key(&self, _key: &str) -> DbResult<u64> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "redis_delete_key".into(),
        })
    }

    // -----------------------------------------------------------------------
    // MongoDB-specific optional operations (Phase 4)
    // -----------------------------------------------------------------------

    async fn mongo_list_collections(&self, _database: &str) -> DbResult<Vec<MongoCollectionInfo>> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "mongo_list_collections".into(),
        })
    }

    async fn mongo_find_documents(&self, _req: &MongoQueryRequest) -> DbResult<MongoDocumentsPage> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "mongo_find_documents".into(),
        })
    }

    async fn mongo_insert_document(
        &self,
        _database: &str,
        _collection: &str,
        _document_json: &str,
    ) -> DbResult<String> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "mongo_insert_document".into(),
        })
    }

    async fn mongo_replace_document(
        &self,
        _database: &str,
        _collection: &str,
        _id_json: &str,
        _document_json: &str,
    ) -> DbResult<u64> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "mongo_replace_document".into(),
        })
    }

    async fn mongo_delete_document(
        &self,
        _database: &str,
        _collection: &str,
        _id_json: &str,
    ) -> DbResult<u64> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "mongo_delete_document".into(),
        })
    }

    /// Runs an arbitrary MongoDB database command JSON against a specific database
    /// (e.g. `create`, `drop`, `listIndexes`, `createIndexes`, `aggregate`, `collStats`).
    async fn mongo_run_command(&self, _database: &str, _command_json: &str) -> DbResult<String> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "mongo_run_command".into(),
        })
    }
}
