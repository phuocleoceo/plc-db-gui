use crate::{
    connection::{ConnectionConfig, ConnectionTestResult, DatabaseEngine},
    error::{DbError, DbResult},
    query::{ExplainResult, QueryResult, TableDataRequest},
    schema::{
        DatabaseInfo, MongoCollectionInfo, MongoDocumentsPage, MongoQueryRequest, RedisKeyDetail,
        RedisKeyInfo, RedisValuePayload, RoutineDef, SchemaCache, SchemaInfo, TableStructure,
        TableSummary, TriggerDef,
    },
    value::{CellInspectorPayload, DbValue},
};
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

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

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure>;

    async fn get_ddl(
        &self,
        object_type: &str,
        schema: Option<&str>,
        name: &str,
    ) -> DbResult<String>;

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache>;

    /// Executes a single SQL (or engine command) statement and returns one or more result sets.
    async fn execute_statement(
        &self,
        sql: &str,
        cancel: CancellationToken,
    ) -> DbResult<Vec<QueryResult>>;

    /// Executes a sequence of SQL statements atomically inside a single transaction.
    async fn execute_transaction(
        &self,
        statements: &[String],
        cancel: CancellationToken,
    ) -> DbResult<u64>;

    /// Fetches a paginated, filtered, sorted page of rows from a table.
    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        where_clause: Option<&str>,
        order_by_clause: Option<&str>,
        cancel: CancellationToken,
    ) -> DbResult<QueryResult>;

    /// Fetches the full, non-truncated value of a single cell for Cell Inspector.
    async fn fetch_full_cell(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _column: &str,
        _primary_key: &BTreeMap<String, DbValue>,
    ) -> DbResult<CellInspectorPayload> {
        Err(DbError::Unsupported {
            engine: self.engine().display_name().into(),
            operation: "fetch_full_cell".into(),
        })
    }

    async fn explain(&self, sql: &str, cancel: CancellationToken) -> DbResult<ExplainResult>;

    // -----------------------------------------------------------------------
    // Redis-specific optional operations (Phase 4)
    // -----------------------------------------------------------------------

    async fn redis_scan_keys(
        &self,
        _pattern: &str,
        _count: u32,
    ) -> DbResult<Vec<RedisKeyInfo>> {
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

    async fn mongo_find_documents(
        &self,
        _req: &MongoQueryRequest,
    ) -> DbResult<MongoDocumentsPage> {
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
}
