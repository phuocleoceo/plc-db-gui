use async_trait::async_trait;
use bson::{doc, Bson, Document};
use futures::{StreamExt, TryStreamExt};
use mongodb::options::{ClientOptions, FindOptions};
use mongodb::Client;
use plc_db_core::{
    ColumnMeta, ConnectionConfig, ConnectionTestResult, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, MongoCollectionInfo,
    MongoDocumentsPage, MongoQueryRequest, QueryResult, SchemaCache, SchemaInfo, TableDataRequest,
    TableKind, TableStructure, TableSummary,
};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub struct MongoDriver;

pub struct MongoSession {
    client: Client,
    default_db: String,
    read_only: bool,
}

#[async_trait]
impl DbDriver for MongoDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::MongoDb
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let uri = if let Some(raw) = config.connection_uri.as_deref().filter(|s| !s.is_empty()) {
            raw.to_string()
        } else {
            let host = config.effective_host();
            let port = config.effective_port();
            let auth = match (&config.username, &config.password) {
                (Some(u), Some(p)) if !u.is_empty() => format!("{u}:{p}@"),
                _ => String::new(),
            };
            let db = config.database.as_deref().unwrap_or("admin");
            format!("mongodb://{auth}{host}:{port}/{db}")
        };

        let opts = ClientOptions::parse(&uri)
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("Invalid MongoDB URI: {e}")))?;
        // Prefer the explicit database field, then the one embedded in the URI
        // path (Atlas `mongodb+srv://…/mydb`), then `admin`.
        let default_db = config
            .database
            .clone()
            .filter(|d| !d.is_empty())
            .or_else(|| opts.default_database.clone())
            .unwrap_or_else(|| "admin".into());
        let client = Client::with_options(opts)
            .map_err(|e| DbError::ConnectionFailed(format!("MongoDB client error: {e}")))?;

        // Ping server
        client
            .database(&default_db)
            .run_command(doc! { "ping": 1 })
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("MongoDB ping failed: {e}")))?;

        Ok(Arc::new(MongoSession {
            client,
            default_db,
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
            message: "Successfully connected to MongoDB".into(),
        })
    }
}

fn bson_to_db_value(val: &Bson) -> DbValue {
    match val {
        Bson::Null => DbValue::Null,
        Bson::Boolean(b) => DbValue::Bool(*b),
        Bson::Int32(i) => DbValue::int64(i64::from(*i)),
        Bson::Int64(i) => DbValue::int64(*i),
        Bson::Double(f) => DbValue::Float64(*f),
        Bson::String(s) => DbValue::Text(s.clone()).into_grid_preview(),
        Bson::ObjectId(oid) => DbValue::Text(oid.to_hex()),
        Bson::DateTime(dt) => DbValue::Timestamp(dt.try_to_rfc3339_string().unwrap_or_default()),
        Bson::Binary(bin) => DbValue::bytes(&bin.bytes).into_grid_preview(),
        Bson::Document(_) | Bson::Array(_) => {
            DbValue::Json(val.clone().into_relaxed_extjson().to_string()).into_grid_preview()
        }
        other => DbValue::Text(other.to_string()),
    }
}

fn parse_json_doc(raw: Option<&str>) -> DbResult<Document> {
    let trimmed = raw.unwrap_or("{}").trim();
    if trimmed.is_empty() {
        return Ok(Document::new());
    }
    let val: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|e| DbError::InvalidFilter(format!("Invalid MongoDB JSON document: {e}")))?;
    bson::to_document(&val)
        .map_err(|e| DbError::InvalidFilter(format!("Failed to convert JSON to BSON: {e}")))
}

#[async_trait]
impl DbSession for MongoSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::MongoDb
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        self.client
            .database(&self.default_db)
            .run_command(doc! { "ping": 1 })
            .await
            .map(|_| ())
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))
    }

    async fn server_version(&self) -> DbResult<String> {
        let res = self
            .client
            .database(&self.default_db)
            .run_command(doc! { "buildInfo": 1 })
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        let ver = res.get_str("version").unwrap_or("unknown");
        Ok(format!("MongoDB {ver}"))
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        let specs = self
            .client
            .list_databases()
            .await
            .map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
        Ok(specs
            .into_iter()
            .map(|db| DatabaseInfo {
                is_default: db.name == self.default_db,
                name: db.name,
                size_bytes: Some(db.size_on_disk),
            })
            .collect())
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        Ok(vec![])
    }

    async fn list_tables(
        &self,
        database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let db = database.unwrap_or(&self.default_db);
        let cols = self.mongo_list_collections(db).await?;
        Ok(cols
            .into_iter()
            .map(|c| TableSummary {
                schema: Some(c.database),
                name: c.name,
                kind: TableKind::Collection,
                row_count_estimate: c.document_count,
                comment: None,
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        Ok(TableStructure {
            schema: schema.map(ToString::to_string),
            name: table.to_string(),
            kind: TableKind::Collection,
            columns: vec![],
            primary_key: None,
            foreign_keys: vec![],
            indexes: vec![],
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
        Ok(format!(
            "// MongoDB Collection: {}.{}",
            schema.unwrap_or(&self.default_db),
            name
        ))
    }

    async fn build_schema_cache(&self, database: Option<&str>) -> DbResult<SchemaCache> {
        Ok(SchemaCache {
            database: Some(database.unwrap_or(&self.default_db).to_string()),
            schemas: vec![],
            tables: vec![],
            version: 1,
            partial: false,
            error: None,
            table_hashes: std::collections::HashMap::new(),
        })
    }

    async fn execute_statement(
        &self,
        command_json: &str,
        cancel: CancellationToken,
        _limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        let start = Instant::now();
        let cmd_doc = parse_json_doc(Some(command_json))?;
        let db = self.client.database(&self.default_db);

        let res_doc = tokio::select! {
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            res = db.run_command(cmd_doc) => res.map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?,
        };

        let pretty = serde_json::to_string_pretty(&Bson::Document(res_doc).into_relaxed_extjson())
            .unwrap_or_default();
        Ok(vec![QueryResult {
            columns: vec![ColumnMeta {
                name: "result".into(),
                data_type: "json".into(),
                nullable: false,
                is_primary_key: false,
                fk_ref_table: None,
                fk_ref_column: None,
            }],
            rows: vec![vec![DbValue::Json(pretty)]],
            rows_affected: None,
            total_rows: Some(1),
            total_rows_estimated: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            has_more: false,
            message: None,
            result_id: None,
        }])
    }

    async fn execute_transaction(
        &self,
        _statements: &[String],
        _cancel: CancellationToken,
    ) -> DbResult<u64> {
        Err(DbError::Unsupported {
            engine: "MongoDB".into(),
            operation: "SQL transaction".into(),
        })
    }

    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        _where_clause: Option<&str>,
        _order_by_clause: Option<&str>,
        _cancel: CancellationToken,
    ) -> DbResult<QueryResult> {
        let start = Instant::now();
        let db_name = request.schema.as_deref().unwrap_or(&self.default_db);
        let coll = self
            .client
            .database(db_name)
            .collection::<Document>(&request.table);

        let opts = FindOptions::builder()
            .limit(i64::from(request.limit))
            .skip(request.offset)
            .build();
        let mut cursor =
            coll.find(doc! {})
                .with_options(opts)
                .await
                .map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })?;

        let mut docs = Vec::new();
        let mut keys = BTreeSet::new();
        while let Some(d) = cursor.try_next().await.map_err(|e| DbError::QueryFailed {
            message: e.to_string(),
            line: None,
            col: None,
            detail: None,
        })? {
            for k in d.keys() {
                keys.insert(k.clone());
            }
            docs.push(d);
        }

        let col_names: Vec<String> = keys.into_iter().collect();
        let columns: Vec<ColumnMeta> = col_names
            .iter()
            .map(|name| ColumnMeta {
                is_primary_key: name == "_id",
                name: name.clone(),
                data_type: "bson".into(),
                nullable: true,
                fk_ref_table: None,
                fk_ref_column: None,
            })
            .collect();

        let rows: Vec<Vec<DbValue>> = docs
            .iter()
            .map(|d| {
                col_names
                    .iter()
                    .map(|k| d.get(k).map(bson_to_db_value).unwrap_or(DbValue::Null))
                    .collect()
            })
            .collect();

        Ok(QueryResult {
            columns,
            rows,
            rows_affected: None,
            total_rows: None,
            total_rows_estimated: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            has_more: false,
            message: None,
            result_id: None,
        })
    }

    async fn explain(&self, _sql: &str, _cancel: CancellationToken) -> DbResult<ExplainResult> {
        Err(DbError::Unsupported {
            engine: "MongoDB".into(),
            operation: "SQL EXPLAIN".into(),
        })
    }

    async fn mongo_list_collections(&self, database: &str) -> DbResult<Vec<MongoCollectionInfo>> {
        let db = self.client.database(database);
        let names = db
            .list_collection_names()
            .await
            .map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
        // Count collections concurrently (bounded) instead of one round-trip per
        // collection in sequence — on Atlas that was ~100 ms × N collections.
        let out = futures::stream::iter(names)
            .map(|name| {
                let db = db.clone();
                async move {
                    let count = db
                        .collection::<Document>(&name)
                        .estimated_document_count()
                        .await
                        .ok();
                    MongoCollectionInfo {
                        database: database.to_string(),
                        name,
                        document_count: count,
                        size_bytes: None,
                    }
                }
            })
            .buffered(16)
            .collect::<Vec<_>>()
            .await;
        Ok(out)
    }

    async fn mongo_find_documents(&self, req: &MongoQueryRequest) -> DbResult<MongoDocumentsPage> {
        let start = Instant::now();
        let coll = self
            .client
            .database(&req.database)
            .collection::<Document>(&req.collection);
        let filter = parse_json_doc(req.filter_json.as_deref())?;
        let sort = req
            .sort_json
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| parse_json_doc(Some(s)))
            .transpose()?;

        let opts = FindOptions::builder()
            .limit(req.limit as i64)
            .skip(req.skip)
            .sort(sort)
            .build();

        let find_fut = async {
            let mut cursor = coll
                .find(filter.clone())
                .with_options(opts)
                .await
                .map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })?;
            let mut documents = Vec::new();
            while let Some(doc) = cursor.try_next().await.map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })? {
                let json =
                    serde_json::to_string_pretty(&Bson::Document(doc).into_relaxed_extjson())
                        .unwrap_or_default();
                documents.push(json);
            }
            Ok::<_, DbError>(documents)
        };
        // An empty filter uses collection metadata (O(1)); `count_documents({})`
        // scans the whole collection. Filtered counts are capped so a slow count
        // never holds the page hostage. Both run alongside the find.
        let count_fut = async {
            if filter.is_empty() {
                coll.estimated_document_count().await.ok()
            } else {
                coll.count_documents(filter.clone())
                    .max_time(Duration::from_secs(3))
                    .await
                    .ok()
            }
        };
        let (documents, total_count) = tokio::join!(find_fut, count_fut);
        let documents = documents?;
        Ok(MongoDocumentsPage {
            documents,
            total_count,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }

    async fn mongo_insert_document(
        &self,
        database: &str,
        collection: &str,
        document_json: &str,
    ) -> DbResult<String> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let doc = parse_json_doc(Some(document_json))?;
        let coll = self
            .client
            .database(database)
            .collection::<Document>(collection);
        let res = coll
            .insert_one(doc)
            .await
            .map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
        Ok(res.inserted_id.to_string())
    }

    async fn mongo_replace_document(
        &self,
        database: &str,
        collection: &str,
        id_json: &str,
        document_json: &str,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let filter = parse_json_doc(Some(id_json))?;
        let mut replacement = parse_json_doc(Some(document_json))?;
        replacement.remove("_id");
        let coll = self
            .client
            .database(database)
            .collection::<Document>(collection);
        let res =
            coll.replace_one(filter, replacement)
                .await
                .map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })?;
        Ok(res.modified_count)
    }

    async fn mongo_delete_document(
        &self,
        database: &str,
        collection: &str,
        id_json: &str,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let filter = parse_json_doc(Some(id_json))?;
        let coll = self
            .client
            .database(database)
            .collection::<Document>(collection);
        let res = coll
            .delete_one(filter)
            .await
            .map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
        Ok(res.deleted_count)
    }
}
