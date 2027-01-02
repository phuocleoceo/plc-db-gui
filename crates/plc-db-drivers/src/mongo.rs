use crate::encode_uri_userinfo;
use crate::tls::path_option;
use async_trait::async_trait;
use bson::{doc, Bson, Document};
use futures::{StreamExt, TryStreamExt};
use mongodb::options::{ClientOptions, FindOptions, Tls, TlsOptions};
use mongodb::Client;
use plc_db_core::{
    ColumnMeta, ConnectionConfig, ConnectionTestResult, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, MongoCollectionInfo,
    MongoDocumentsPage, MongoQueryRequest, QueryResult, RowBatch, RowBatcher, SchemaCache,
    SchemaInfo, SslMode, TableDataRequest, TableKind, TableStructure, TableSummary,
};
use plc_db_sql::is_read_only_mongo_command;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Idle pooled connections are closed after this, unless the URI sets `maxIdleTimeMS`.
const POOL_MAX_IDLE: Duration = Duration::from_secs(5 * 60);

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
                (Some(u), Some(p)) if !u.is_empty() => {
                    format!("{}:{}@", encode_uri_userinfo(u), encode_uri_userinfo(p))
                }
                _ => String::new(),
            };
            let db = config.database.as_deref().unwrap_or("admin");
            format!("mongodb://{auth}{host}:{port}/{db}")
        };

        let mut opts = ClientOptions::parse(&uri)
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("Invalid MongoDB URI: {e}")))?;
        // Settings of the form win over the URI only when they ask for TLS.
        let ssl = &config.ssl;
        if !matches!(ssl.mode, SslMode::Disable) {
            let mut tls = TlsOptions::default();
            tls.allow_invalid_certificates = Some(ssl.accept_invalid_certs);
            tls.ca_file_path = path_option(&ssl.ca_cert_path).map(Into::into);
            // The driver reads the certificate and its key from one PEM file.
            tls.cert_key_file_path = path_option(&ssl.client_cert_path).map(Into::into);
            if !matches!(ssl.mode, SslMode::Prefer)
                || tls.ca_file_path.is_some()
                || ssl.accept_invalid_certs
            {
                opts.tls = Some(Tls::Enabled(tls));
            }
        }
        // One client (a connection pool) serves every database, so switching between
        // them opens and closes nothing. The driver keeps idle sockets forever by
        // default: drop the ones a burst of work left behind.
        if opts.max_idle_time.is_none() {
            opts.max_idle_time = Some(POOL_MAX_IDLE);
        }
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

/// `grid`: shorten large values to a preview (exports need them whole).
fn bson_to_db_value(val: &Bson, grid: bool) -> DbValue {
    let value = match val {
        Bson::Null => DbValue::Null,
        Bson::Boolean(b) => DbValue::Bool(*b),
        Bson::Int32(i) => DbValue::int64(i64::from(*i)),
        Bson::Int64(i) => DbValue::int64(*i),
        Bson::Double(f) => DbValue::Float64(*f),
        Bson::String(s) => DbValue::Text(s.clone()),
        Bson::ObjectId(oid) => DbValue::Text(oid.to_hex()),
        Bson::DateTime(dt) => DbValue::Timestamp(dt.try_to_rfc3339_string().unwrap_or_default()),
        Bson::Binary(bin) => DbValue::bytes(&bin.bytes),
        Bson::Document(_) | Bson::Array(_) => {
            DbValue::Json(val.clone().into_relaxed_extjson().to_string())
        }
        other => DbValue::Text(other.to_string()),
    };
    if grid {
        value.into_grid_preview()
    } else {
        value
    }
}

fn mongo_err(e: mongodb::error::Error) -> DbError {
    DbError::QueryFailed {
        message: e.to_string(),
        line: None,
        col: None,
        detail: None,
    }
}

fn field_columns(names: &[String]) -> Vec<ColumnMeta> {
    names
        .iter()
        .map(|name| ColumnMeta {
            is_primary_key: name == "_id",
            name: name.clone(),
            data_type: "bson".into(),
            nullable: true,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        })
        .collect()
}

fn document_row(doc: &Document, names: &[String], grid: bool) -> Vec<DbValue> {
    names
        .iter()
        .map(|k| {
            doc.get(k)
                .map_or(DbValue::Null, |v| bson_to_db_value(v, grid))
        })
        .collect()
}

/// Parses MongoDB Extended JSON v2 (relaxed or canonical) into a document, so
/// `{"$oid": …}`, `{"$date": …}`, `{"$numberLong": …}` round-trip back to their
/// BSON types and small integers stay Int32 instead of widening to Int64.
fn parse_json_doc(raw: Option<&str>) -> DbResult<Document> {
    let trimmed = raw.unwrap_or("{}").trim();
    if trimmed.is_empty() {
        return Ok(Document::new());
    }
    let val: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|e| DbError::InvalidFilter(format!("Invalid MongoDB JSON document: {e}")))?;
    match Bson::try_from(val) {
        Ok(Bson::Document(doc)) => Ok(doc),
        Ok(_) => Err(DbError::InvalidFilter(
            "Expected a JSON object (document), got another JSON value".into(),
        )),
        Err(e) => Err(DbError::InvalidFilter(format!(
            "Failed to convert Extended JSON to BSON: {e}"
        ))),
    }
}

/// Preview limits for document lists (see `MongoQueryRequest::preview`).
const PREVIEW_STRING_CHARS: usize = 1_000;
const PREVIEW_ARRAY_ITEMS: usize = 200;
const PREVIEW_BINARY_BYTES: usize = 256;

/// Like [`to_display_json`], with long strings, binaries and arrays shortened
/// so a page of documents stays small over IPC whatever the documents hold.
fn to_preview_json(val: Bson) -> serde_json::Value {
    match val {
        Bson::String(s) if s.chars().count() > PREVIEW_STRING_CHARS => {
            let total = s.chars().count();
            let head: String = s.chars().take(PREVIEW_STRING_CHARS).collect();
            serde_json::Value::String(format!("{head}… [{total} chars, truncated]"))
        }
        Bson::Binary(bin) if bin.bytes.len() > PREVIEW_BINARY_BYTES => {
            let total = bin.bytes.len();
            let subtype: u8 = bin.subtype.into();
            serde_json::json!({
                "$binary": {
                    "base64": format!("[{total} bytes, truncated]"),
                    "subType": format!("{subtype:02x}"),
                }
            })
        }
        Bson::Document(doc) => serde_json::Value::Object(
            doc.into_iter()
                .map(|(k, v)| (k, to_preview_json(v)))
                .collect(),
        ),
        Bson::Array(items) => {
            let total = items.len();
            let mut out: Vec<serde_json::Value> = items
                .into_iter()
                .take(PREVIEW_ARRAY_ITEMS)
                .map(to_preview_json)
                .collect();
            if total > PREVIEW_ARRAY_ITEMS {
                out.push(serde_json::Value::String(format!(
                    "… {} more items, truncated",
                    total - PREVIEW_ARRAY_ITEMS
                )));
            }
            serde_json::Value::Array(out)
        }
        other => to_display_json(other),
    }
}

/// Largest integer a JavaScript `number` holds exactly (2^53 - 1).
const JS_MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

/// Relaxed Extended JSON, except Int64 values outside the JS safe-integer range
/// stay canonical (`{"$numberLong": "…"}`): the UI parses documents with
/// `JSON.parse`, which would silently round them and corrupt the value on save.
fn to_display_json(val: Bson) -> serde_json::Value {
    match val {
        Bson::Int64(i) if !(-JS_MAX_SAFE_INT..=JS_MAX_SAFE_INT).contains(&i) => {
            serde_json::json!({ "$numberLong": i.to_string() })
        }
        Bson::Document(doc) => serde_json::Value::Object(
            doc.into_iter()
                .map(|(k, v)| (k, to_display_json(v)))
                .collect(),
        ),
        Bson::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(to_display_json).collect())
        }
        other => other.into_relaxed_extjson(),
    }
}

/// `Unauthorized` (13) — the server refused the command for this user.
fn is_unauthorized(err: &mongodb::error::Error) -> bool {
    matches!(
        *err.kind,
        mongodb::error::ErrorKind::Command(ref c) if c.code == 13
    )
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
        // `authorizedDatabases` lets a user without the cluster-wide
        // `listDatabases` privilege still see the databases they can read.
        let specs = match self
            .client
            .list_databases()
            .authorized_databases(true)
            .await
        {
            Ok(specs) => specs,
            // Some managed/restricted deployments refuse `listDatabases`
            // outright: fall back to the database named in the connection.
            Err(e) if is_unauthorized(&e) => {
                return Ok(vec![DatabaseInfo {
                    name: self.default_db.clone(),
                    size_bytes: None,
                    is_default: true,
                }]);
            }
            Err(e) => {
                return Err(DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })
            }
        };
        let mut out: Vec<DatabaseInfo> = specs
            .into_iter()
            .map(|db| DatabaseInfo {
                is_default: db.name == self.default_db,
                name: db.name,
                size_bytes: Some(db.size_on_disk),
            })
            .collect();
        // A database the user can use but that holds no data yet (or that the
        // server does not report to this user) still belongs in the list.
        if !out.iter().any(|d| d.is_default) && self.default_db != "admin" {
            out.push(DatabaseInfo {
                name: self.default_db.clone(),
                size_bytes: None,
                is_default: true,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    /// Databases take the schema level of the Object Tree (as in the MySQL driver).
    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        let dbs = self.list_databases().await?;
        Ok(dbs
            .into_iter()
            .map(|d| SchemaInfo {
                name: d.name.clone(),
                database: Some(d.name),
            })
            .collect())
    }

    async fn list_tables(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let db = schema.or(database).unwrap_or(&self.default_db);
        let cols = self.mongo_list_collections(db).await?;
        Ok(cols
            .into_iter()
            .map(|c| TableSummary {
                schema: Some(c.database),
                name: c.name,
                kind: TableKind::Collection,
                row_count_estimate: c.document_count,
                comment: None,
                is_partitioned: false,
                partition_parent: None,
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
            hidden_row_id: None,
            partition_strategy: None,
            partitions: vec![],
            partition_parent: None,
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
        if self.read_only && !is_read_only_mongo_command(command_json) {
            return Err(DbError::ReadOnly);
        }
        let start = Instant::now();
        let cmd_doc = parse_json_doc(Some(command_json))?;
        let db = self.client.database(&self.default_db);

        let res_doc = tokio::select! {
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            res = db.run_command(cmd_doc) => res.map_err(mongo_err)?,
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
                comment: None,
            }],
            rows: vec![vec![DbValue::Json(pretty)]],
            rows_affected: None,
            total_rows: Some(1),
            total_rows_estimated: false,
            elapsed_ms: start.elapsed().as_millis() as u64,
            has_more: false,
            message: None,
            result_id: None,
            row_identity_mode: None,
            row_identity_columns: vec![],
            row_locators: None,
            metadata_warning: None,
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
        cancel: CancellationToken,
    ) -> DbResult<QueryResult> {
        let start = Instant::now();
        let db_name = request.schema.as_deref().unwrap_or(&self.default_db);
        let coll = self
            .client
            .database(db_name)
            .collection::<Document>(&request.table);

        let mut sort_doc = Document::new();
        for s in &request.sorts {
            sort_doc.insert(
                &s.column,
                if matches!(s.direction, plc_db_core::SortDirection::Desc) {
                    -1
                } else {
                    1
                },
            );
        }
        if sort_doc.is_empty() {
            sort_doc.insert("_id", 1);
        }

        // Fetch `limit + 1` so `has_more` is exact (no false positive on exact multiples, P2-07).
        let fetch_limit = i64::from(request.limit).saturating_add(1);
        let opts = FindOptions::builder()
            .limit(fetch_limit)
            .skip(request.offset)
            .sort(sort_doc)
            .build();
        let mut cursor = tokio::select! {
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            res = coll.find(doc! {}).with_options(opts) => res.map_err(mongo_err)?,
        };

        let mut docs = Vec::new();
        let mut keys = BTreeSet::new();
        while let Some(d) = tokio::select! {
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            res = cursor.try_next() => res.map_err(mongo_err)?,
        } {
            docs.push(d);
        }

        let has_more = docs.len() > request.limit as usize;
        if has_more {
            docs.truncate(request.limit as usize);
        }
        for d in &docs {
            for k in d.keys() {
                keys.insert(k.clone());
            }
        }

        let col_names: Vec<String> = keys.into_iter().collect();
        let columns = field_columns(&col_names);
        let rows: Vec<Vec<DbValue>> = docs
            .iter()
            .map(|d| document_row(d, &col_names, true))
            .collect();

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
            row_identity_mode: None,
            row_identity_columns: vec![],
            row_locators: None,
            metadata_warning: None,
        })
    }

    async fn stream_collection(
        &self,
        schema: Option<&str>,
        collection: &str,
        cancel: CancellationToken,
        batch_rows: usize,
        out: mpsc::Sender<RowBatch>,
    ) -> DbResult<()> {
        let coll = self
            .client
            .database(schema.unwrap_or(&self.default_db))
            .collection::<Document>(collection);
        let work = async {
            // P2-07: Sample up to 100 documents to infer export column headers instead of
            // running a full-collection `$unwind` aggregation pass.
            let mut names = BTreeSet::new();
            let sample_opts = FindOptions::builder().limit(100).build();
            let mut sample_cursor = coll
                .find(doc! {})
                .with_options(sample_opts)
                .await
                .map_err(mongo_err)?;
            while let Some(doc) = sample_cursor.try_next().await.map_err(mongo_err)? {
                for k in doc.keys() {
                    names.insert(k.clone());
                }
            }
            let names: Vec<String> = names.into_iter().collect();

            let mut batcher = RowBatcher::new(field_columns(&names), batch_rows);
            let mut docs = coll.find(doc! {}).await.map_err(mongo_err)?;
            while let Some(d) = docs.try_next().await.map_err(mongo_err)? {
                if let Some(batch) = batcher.push(document_row(&d, &names, false)) {
                    if out.send(batch).await.is_err() {
                        return Ok(());
                    }
                }
            }
            if let Some(batch) = batcher.finish() {
                let _ = out.send(batch).await;
            }
            Ok(())
        };
        tokio::select! {
            _ = cancel.cancelled() => Err(DbError::Cancelled),
            res = work => res,
        }
    }

    async fn explain(&self, _sql: &str, _cancel: CancellationToken) -> DbResult<ExplainResult> {
        Err(DbError::Unsupported {
            engine: "MongoDB".into(),
            operation: "SQL EXPLAIN".into(),
        })
    }

    async fn mongo_list_collections(&self, database: &str) -> DbResult<Vec<MongoCollectionInfo>> {
        let db = self.client.database(database);
        let mut names = db.list_collection_names().await.map_err(mongo_err)?;
        names.sort_unstable();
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
        let projection = req
            .projection_json
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| parse_json_doc(Some(s)))
            .transpose()?;

        let opts = FindOptions::builder()
            .limit(req.limit as i64)
            .skip(req.skip)
            .sort(sort)
            .projection(projection)
            .build();

        let find_fut = async {
            let mut cursor = coll
                .find(filter.clone())
                .with_options(opts)
                .await
                .map_err(mongo_err)?;
            let mut documents = Vec::new();
            while let Some(doc) = cursor.try_next().await.map_err(mongo_err)? {
                // Compact: the UI parses and lays documents out itself, and
                // pretty-printing roughly doubles the IPC payload.
                let json = if req.preview {
                    // `_id` is never shortened: the UI addresses documents by it.
                    serde_json::Value::Object(
                        doc.into_iter()
                            .map(|(k, v)| {
                                let v = if k == "_id" {
                                    to_display_json(v)
                                } else {
                                    to_preview_json(v)
                                };
                                (k, v)
                            })
                            .collect(),
                    )
                } else {
                    to_display_json(Bson::Document(doc))
                };
                documents.push(json.to_string());
            }
            Ok::<_, DbError>(documents)
        };
        // An empty filter uses collection metadata (O(1)); `count_documents({})`
        // scans the whole collection. Filtered counts are capped so a slow count
        // never holds the page hostage. Both run alongside the find.
        let count_fut = async {
            if !req.with_count {
                None
            } else if filter.is_empty() {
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
        let res = coll.insert_one(doc).await.map_err(mongo_err)?;
        Ok(to_display_json(res.inserted_id).to_string())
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
        if filter.is_empty() {
            return Err(DbError::InvalidChangeset(
                "Refusing to replace document with an empty filter (missing _id).".into(),
            ));
        }
        let mut replacement = parse_json_doc(Some(document_json))?;
        replacement.remove("_id");
        let coll = self
            .client
            .database(database)
            .collection::<Document>(collection);
        let res = coll
            .replace_one(filter, replacement)
            .await
            .map_err(mongo_err)?;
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
        if filter.is_empty() {
            return Err(DbError::InvalidChangeset(
                "Refusing to delete document with an empty filter (missing _id).".into(),
            ));
        }
        let coll = self
            .client
            .database(database)
            .collection::<Document>(collection);
        let res = coll.delete_one(filter).await.map_err(mongo_err)?;
        Ok(res.deleted_count)
    }

    async fn mongo_run_command(&self, database: &str, command_json: &str) -> DbResult<String> {
        if self.read_only && !is_read_only_mongo_command(command_json) {
            return Err(DbError::ReadOnly);
        }
        let cmd_doc = parse_json_doc(Some(command_json))?;
        let target_db = if database.trim().is_empty() {
            &self.default_db
        } else {
            database
        };
        let res_doc = self
            .client
            .database(target_db)
            .run_command(cmd_doc)
            .await
            .map_err(mongo_err)?;
        Ok(
            serde_json::to_string_pretty(&Bson::Document(res_doc).into_relaxed_extjson())
                .unwrap_or_default(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_json_doc_reads_extended_json_types() {
        let doc = parse_json_doc(Some(
            r#"{"_id":{"$oid":"64b7f0c2a1b2c3d4e5f60718"},"n":5,"big":{"$numberLong":"9007199254740993"},"at":{"$date":"2024-01-02T03:04:05Z"}}"#,
        ))
        .unwrap();
        assert!(matches!(doc.get("_id"), Some(Bson::ObjectId(_))));
        assert_eq!(doc.get("n"), Some(&Bson::Int32(5)));
        assert_eq!(doc.get("big"), Some(&Bson::Int64(9_007_199_254_740_993)));
        assert!(matches!(doc.get("at"), Some(Bson::DateTime(_))));
    }

    #[test]
    fn parse_json_doc_keeps_query_operators() {
        let doc = parse_json_doc(Some(r#"{"age":{"$gt":18},"name":{"$regex":"^a"}}"#)).unwrap();
        assert_eq!(
            doc.get_document("age").unwrap().get("$gt"),
            Some(&Bson::Int32(18))
        );
        assert_eq!(
            doc.get_document("name").unwrap().get_str("$regex").unwrap(),
            "^a"
        );
    }

    #[test]
    fn parse_json_doc_rejects_non_objects() {
        assert!(parse_json_doc(Some("[1,2]")).is_err());
        assert!(parse_json_doc(Some("{bad")).is_err());
        assert!(parse_json_doc(Some("  ")).unwrap().is_empty());
    }

    #[test]
    fn display_json_keeps_unsafe_int64_canonical_and_round_trips() {
        let original = doc! {
            "small": 42_i64,
            "big": 9_007_199_254_740_993_i64,
            "nested": { "arr": [ -9_007_199_254_740_993_i64, 1_i32 ] },
        };
        let json = to_display_json(Bson::Document(original.clone()));
        assert_eq!(json["small"], serde_json::json!(42));
        assert_eq!(
            json["big"],
            serde_json::json!({ "$numberLong": "9007199254740993" })
        );
        assert_eq!(
            json["nested"]["arr"][0],
            serde_json::json!({ "$numberLong": "-9007199254740993" })
        );

        let back = parse_json_doc(Some(&json.to_string())).unwrap();
        assert_eq!(back.get("big"), original.get("big"));
        assert_eq!(back.get_document("nested"), original.get_document("nested"));
    }

    #[test]
    fn preview_json_shortens_large_values_only() {
        let long = "x".repeat(PREVIEW_STRING_CHARS + 5);
        let items: Vec<Bson> = (0..PREVIEW_ARRAY_ITEMS as i32 + 3)
            .map(Bson::Int32)
            .collect();
        let json = to_preview_json(Bson::Document(doc! {
            "short": "ok",
            "long": long,
            "arr": items,
            "bin": bson::Binary { subtype: bson::spec::BinarySubtype::Generic, bytes: vec![0; 1024] },
            "big": 9_007_199_254_740_993_i64,
        }));
        assert_eq!(json["short"], "ok");
        assert!(json["long"]
            .as_str()
            .unwrap()
            .ends_with("[1005 chars, truncated]"));
        let arr = json["arr"].as_array().unwrap();
        assert_eq!(arr.len(), PREVIEW_ARRAY_ITEMS + 1);
        assert_eq!(arr.last().unwrap(), "… 3 more items, truncated");
        assert_eq!(json["bin"]["$binary"]["base64"], "[1024 bytes, truncated]");
        assert_eq!(
            json["big"],
            serde_json::json!({ "$numberLong": "9007199254740993" })
        );
    }

    #[test]
    fn display_json_preserves_field_order() {
        let json = to_display_json(Bson::Document(doc! { "z": 1, "a": 2, "m": 3 }));
        assert_eq!(json.to_string(), r#"{"z":1,"a":2,"m":3}"#);
    }
}
