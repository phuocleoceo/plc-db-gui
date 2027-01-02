use crate::tls::{ensure_crypto_provider, path_option};
use async_trait::async_trait;
use plc_db_core::{
    ColumnMeta, ConnectionConfig, ConnectionTestResult, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, QueryResult, RedisKeyDetail,
    RedisKeyInfo, RedisKeyTreeNode, RedisKeyType, RedisValuePayload, SchemaCache, SchemaInfo,
    SslMode, TableDataRequest, TableKind, TableStructure, TableSummary,
};
use plc_db_sql::is_read_only_redis_command;
use redis::aio::ConnectionManager;
use redis::{
    AsyncCommands, ClientTlsConfig, ConnectionAddr, ConnectionInfo, RedisConnectionInfo,
    TlsCertificates, Value as RedisVal,
};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use tokio_util::sync::CancellationToken;

/// Members read for a hash / list / set / zset before the view is partial.
const MAX_COLLECTION_ITEMS: usize = 1_000;
/// Bytes of a string value read for display (larger values are partial).
const MAX_STRING_BYTES: usize = 1024 * 1024;
/// Newest stream entries shown.
const MAX_STREAM_ENTRIES: usize = 100;
/// Key-list SCAN budget (calls / wall time) for selective patterns.
const SCAN_MAX_CALLS: u32 = 200;
const SCAN_TIME_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);

fn query_err(e: redis::RedisError) -> DbError {
    DbError::QueryFailed {
        message: e.to_string(),
        line: None,
        col: None,
        detail: None,
    }
}

/// HSCAN / SSCAN until `MAX_COLLECTION_ITEMS` members (fields+values for a
/// hash) are collected, instead of HGETALL / SMEMBERS on a huge key.
async fn scan_members(
    conn: &mut ConnectionManager,
    command: &str,
    key: &str,
) -> DbResult<Vec<Vec<u8>>> {
    let per_member = if command == "HSCAN" { 2 } else { 1 };
    let want = MAX_COLLECTION_ITEMS * per_member;
    let mut cursor: u64 = 0;
    let mut out: Vec<Vec<u8>> = Vec::new();
    loop {
        let (next, batch): (u64, Vec<Vec<u8>>) = redis::cmd(command)
            .arg(key)
            .arg(cursor)
            .arg("COUNT")
            .arg(MAX_COLLECTION_ITEMS)
            .query_async(conn)
            .await
            .map_err(query_err)?;
        out.extend(batch);
        cursor = next;
        if cursor == 0 || out.len() >= want {
            break;
        }
    }
    out.truncate(want);
    Ok(out)
}

pub struct RedisDriver;

pub struct RedisSession {
    conn: ConnectionManager,
    read_only: bool,
    db_index: i64,
}

#[async_trait]
impl DbDriver for RedisDriver {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Redis
    }

    async fn connect(&self, config: &ConnectionConfig) -> DbResult<Arc<dyn DbSession>> {
        let host = config.effective_host().to_string();
        let port = config.effective_port();
        let db_index = config.redis_db.unwrap_or(0);
        let tls = !matches!(config.ssl.mode, SslMode::Disable);
        // Built field by field: in a URI, a password holding `@`, `/` or `#` would
        // be cut short or end up in the host name.
        let filled = |s: &Option<String>| s.clone().filter(|s| !s.is_empty());
        let password = filled(&config.password);
        let info = ConnectionInfo {
            addr: if tls {
                ConnectionAddr::TcpTls {
                    host,
                    port,
                    insecure: config.ssl.accept_invalid_certs,
                    tls_params: None,
                }
            } else {
                ConnectionAddr::Tcp(host, port)
            },
            redis: RedisConnectionInfo {
                db: db_index,
                username: filled(&config.username).filter(|_| password.is_some()),
                password,
                ..Default::default()
            },
        };
        let client = if tls {
            ensure_crypto_provider()?;
            let read = |path: &str| {
                std::fs::read(path).map_err(|e| {
                    DbError::ConnectionFailed(format!("Cannot read certificate file {path}: {e}"))
                })
            };
            let root_cert = path_option(&config.ssl.ca_cert_path)
                .map(read)
                .transpose()?;
            let client_tls = match (
                path_option(&config.ssl.client_cert_path),
                path_option(&config.ssl.client_key_path),
            ) {
                (Some(cert), Some(key)) => Some(ClientTlsConfig {
                    client_cert: read(cert)?,
                    client_key: read(key)?,
                }),
                _ => None,
            };
            redis::Client::build_with_tls(
                info,
                TlsCertificates {
                    client_tls,
                    root_cert,
                },
            )
        } else {
            redis::Client::open(info)
        }
        .map_err(|e| DbError::ConnectionFailed(format!("Invalid Redis settings: {e}")))?;
        let conn = ConnectionManager::new(client)
            .await
            .map_err(|e| DbError::ConnectionFailed(format!("Redis connect failed: {e}")))?;

        Ok(Arc::new(RedisSession {
            conn,
            read_only: config.read_only,
            db_index,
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
            message: "Successfully connected to Redis".into(),
        })
    }
}

/// Builds a hierarchical namespace tree by splitting Redis keys on `:` separator.
pub fn build_redis_key_tree(keys: &[RedisKeyInfo], separator: char) -> Vec<RedisKeyTreeNode> {
    #[derive(Default)]
    struct TrieNode {
        children: BTreeMap<String, TrieNode>,
        is_leaf: bool,
        full_path: String,
    }

    fn insert(root: &mut TrieNode, key: &str, sep: char) {
        let mut current = root;
        let mut acc = String::new();
        let parts: Vec<&str> = key.split(sep).collect();
        for (idx, part) in parts.iter().enumerate() {
            if idx > 0 {
                acc.push(sep);
            }
            acc.push_str(part);
            current = current.children.entry((*part).to_string()).or_default();
            current.full_path = acc.clone();
            if idx + 1 == parts.len() {
                current.is_leaf = true;
            }
        }
    }

    fn convert(segment: String, node: TrieNode) -> RedisKeyTreeNode {
        let children: Vec<RedisKeyTreeNode> = node
            .children
            .into_iter()
            .map(|(seg, child)| convert(seg, child))
            .collect();
        let child_keys: u32 = children.iter().map(|c| c.key_count).sum();
        let key_count = child_keys + u32::from(node.is_leaf);
        RedisKeyTreeNode {
            segment,
            full_path: node.full_path,
            is_leaf: node.is_leaf && children.is_empty(),
            key_count,
            children,
        }
    }

    let mut root = TrieNode::default();
    for info in keys {
        insert(&mut root, &info.key, separator);
    }

    root.children
        .into_iter()
        .map(|(seg, node)| convert(seg, node))
        .collect()
}

fn format_redis_value(val: &RedisVal) -> String {
    match val {
        RedisVal::Nil => "(nil)".into(),
        RedisVal::Int(i) => format!("(integer) {i}"),
        RedisVal::BulkString(b) => String::from_utf8_lossy(b).into_owned(),
        RedisVal::SimpleString(s) => s.clone(),
        RedisVal::Okay => "OK".into(),
        RedisVal::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, v)| format!("{}) {}", i + 1, format_redis_value(v)))
            .collect::<Vec<_>>()
            .join("\n"),
        other => format!("{other:?}"),
    }
}

fn parse_redis_command_line(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quote: Option<char> = None;
    // `SET k ""` has three arguments: quotes make one even when it is empty.
    let mut quoted = false;
    let mut chars = input.trim().chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\\' && in_quote.is_some() {
            if let Some(esc) = chars.next() {
                match esc {
                    'n' => current.push('\n'),
                    'r' => current.push('\r'),
                    't' => current.push('\t'),
                    other => current.push(other),
                }
            } else {
                current.push('\\');
            }
            continue;
        }
        match in_quote {
            Some(q) if ch == q => in_quote = None,
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                in_quote = Some(ch);
                quoted = true;
            }
            None if ch.is_whitespace() => {
                if quoted || !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                    quoted = false;
                }
            }
            None => current.push(ch),
        }
    }
    if quoted || !current.is_empty() {
        args.push(current);
    }
    args
}

impl RedisSession {
    async fn run_command(
        &self,
        tokens: &[String],
        cancel: CancellationToken,
    ) -> DbResult<Vec<QueryResult>> {
        let start = Instant::now();
        if tokens.is_empty() {
            return Ok(vec![]);
        }
        let mut cmd = redis::cmd(&tokens[0]);
        for arg in &tokens[1..] {
            cmd.arg(arg);
        }
        let mut conn = self.conn.clone();
        let val: RedisVal = tokio::select! {
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            res = cmd.query_async(&mut conn) => res.map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?,
        };

        let formatted = format_redis_value(&val);
        Ok(vec![QueryResult {
            columns: vec![ColumnMeta {
                name: "response".into(),
                data_type: "string".into(),
                nullable: false,
                is_primary_key: false,
                fk_ref_table: None,
                fk_ref_column: None,
                comment: None,
            }],
            rows: vec![vec![DbValue::Text(formatted)]],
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
}

#[async_trait]
impl DbSession for RedisSession {
    fn engine(&self) -> DatabaseEngine {
        DatabaseEngine::Redis
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn ping(&self) -> DbResult<()> {
        let mut conn = self.conn.clone();
        let _: String = redis::cmd("PING")
            .query_async(&mut conn)
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        Ok(())
    }

    async fn server_version(&self) -> DbResult<String> {
        let mut conn = self.conn.clone();
        let info: String = redis::cmd("INFO")
            .arg("server")
            .query_async(&mut conn)
            .await
            .map_err(|e| DbError::ConnectionFailed(e.to_string()))?;
        for line in info.lines() {
            if let Some(ver) = line.strip_prefix("redis_version:") {
                return Ok(format!("Redis {}", ver.trim()));
            }
        }
        Ok("Redis".into())
    }

    async fn list_databases(&self) -> DbResult<Vec<DatabaseInfo>> {
        let mut conn = self.conn.clone();
        let db_count: i64 = redis::cmd("CONFIG")
            .arg("GET")
            .arg("databases")
            .query_async::<Vec<String>>(&mut conn)
            .await
            .ok()
            .and_then(|pair| pair.get(1).and_then(|v| v.parse::<i64>().ok()))
            .unwrap_or(16)
            .clamp(1, 256);
        Ok((0..db_count)
            .map(|i| DatabaseInfo {
                name: format!("db{i}"),
                size_bytes: None,
                is_default: i == self.db_index,
            })
            .collect())
    }

    async fn list_schemas(&self, _database: Option<&str>) -> DbResult<Vec<SchemaInfo>> {
        Ok(vec![])
    }

    async fn list_tables(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
    ) -> DbResult<Vec<TableSummary>> {
        let keys = self.redis_scan_keys("*", 500).await?;
        Ok(keys
            .into_iter()
            .map(|k| TableSummary {
                schema: None,
                name: k.key,
                kind: TableKind::Table,
                row_count_estimate: k.size,
                comment: Some(format!("{:?}", k.key_type)),
                is_partitioned: false,
                partition_parent: None,
            })
            .collect())
    }

    async fn get_table_structure(
        &self,
        _schema: Option<&str>,
        table: &str,
    ) -> DbResult<TableStructure> {
        Ok(TableStructure {
            schema: None,
            name: table.to_string(),
            kind: TableKind::Table,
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
        _schema: Option<&str>,
        name: &str,
    ) -> DbResult<String> {
        Ok(format!("# Redis Key: {name}"))
    }

    async fn build_schema_cache(&self, _database: Option<&str>) -> DbResult<SchemaCache> {
        Ok(SchemaCache::default())
    }

    async fn execute_statement(
        &self,
        command_line: &str,
        cancel: CancellationToken,
        _limits: FetchLimits,
    ) -> DbResult<Vec<QueryResult>> {
        if self.read_only && !is_read_only_redis_command(command_line) {
            return Err(DbError::ReadOnly);
        }
        let tokens = parse_redis_command_line(command_line);
        self.run_command(&tokens, cancel).await
    }

    async fn execute_transaction(
        &self,
        statements: &[String],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        if statements.is_empty() {
            return Ok(0);
        }
        let mut pipe = redis::pipe();
        pipe.atomic();
        let mut count = 0u64;
        for stmt in statements {
            let tokens = parse_redis_command_line(stmt);
            if tokens.is_empty() {
                continue;
            }
            let mut cmd = redis::cmd(&tokens[0]);
            for arg in &tokens[1..] {
                cmd.arg(arg);
            }
            pipe.add_command(cmd);
            count += 1;
        }
        if count == 0 {
            return Ok(0);
        }
        let mut conn = self.conn.clone();
        tokio::select! {
            _ = cancel.cancelled() => return Err(DbError::Cancelled),
            res = pipe.query_async::<Vec<RedisVal>>(&mut conn) => {
                res.map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })?;
            }
        }
        Ok(count)
    }

    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        _where_clause: Option<&str>,
        _order_by_clause: Option<&str>,
        cancel: CancellationToken,
    ) -> DbResult<QueryResult> {
        // As arguments, not as a command line: a key may contain quotes or spaces.
        let mut results = self
            .run_command(&["GET".into(), request.table.clone()], cancel)
            .await?;
        results
            .pop()
            .ok_or_else(|| DbError::Internal("Redis returned no reply".into()))
    }

    async fn explain(&self, _sql: &str, _cancel: CancellationToken) -> DbResult<ExplainResult> {
        Err(DbError::Unsupported {
            engine: "Redis".into(),
            operation: "EXPLAIN".into(),
        })
    }

    async fn redis_scan_keys(&self, pattern: &str, count: u32) -> DbResult<Vec<RedisKeyInfo>> {
        let mut conn = self.conn.clone();
        let (mut cursor, mut collected): (u64, Vec<String>) = (0, Vec::new());
        let max_keys = count.max(50) as usize;
        // COUNT is a per-call work hint, not a result limit. A selective MATCH
        // returns few keys per call, so scan bigger slices to cut round-trips
        // (DbGate uses 1000+ as well).
        let scan_hint: u32 = if pattern == "*" { 1_000 } else { 10_000 };
        // A selective MATCH over a huge keyspace can need thousands of SCAN
        // calls to reach cursor 0: stop after a time / call budget and return
        // what was found (the user can narrow the pattern).
        let started = Instant::now();
        let mut calls = 0u32;

        loop {
            let (next_cursor, batch): (u64, Vec<String>) = redis::cmd("SCAN")
                .arg(cursor)
                .arg("MATCH")
                .arg(pattern)
                .arg("COUNT")
                .arg(scan_hint)
                .query_async(&mut conn)
                .await
                .map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })?;
            collected.extend(batch);
            cursor = next_cursor;
            calls += 1;
            if cursor == 0
                || collected.len() >= max_keys
                || calls >= SCAN_MAX_CALLS
                || started.elapsed() >= SCAN_TIME_BUDGET
            {
                break;
            }
        }
        collected.sort();
        collected.dedup();
        collected.truncate(max_keys);

        // One pipelined round-trip for TYPE + TTL of every key, instead of 2 serial
        // round-trips per key (500 keys over a 20 ms link was ~20 s).
        let meta: Vec<RedisVal> = if collected.is_empty() {
            Vec::new()
        } else {
            let mut pipe = redis::pipe();
            for key in &collected {
                pipe.cmd("TYPE").arg(key).cmd("TTL").arg(key);
            }
            pipe.query_async(&mut conn).await.unwrap_or_default()
        };

        let mut infos = Vec::with_capacity(collected.len());
        for (idx, key) in collected.into_iter().enumerate() {
            let ktype: String = meta
                .get(idx * 2)
                .and_then(|v| redis::from_redis_value(v).ok())
                .unwrap_or_else(|| "unknown".into());
            let ttl: i64 = meta
                .get(idx * 2 + 1)
                .and_then(|v| redis::from_redis_value(v).ok())
                .unwrap_or(-1);
            let key_type = match ktype.as_str() {
                "string" => RedisKeyType::String,
                "hash" => RedisKeyType::Hash,
                "list" => RedisKeyType::List,
                "set" => RedisKeyType::Set,
                "zset" => RedisKeyType::ZSet,
                "stream" => RedisKeyType::Stream,
                _ => RedisKeyType::Unknown,
            };
            infos.push(RedisKeyInfo {
                key,
                key_type,
                ttl,
                size: None,
            });
        }
        Ok(infos)
    }

    async fn redis_get_key(&self, key: &str) -> DbResult<RedisKeyDetail> {
        let mut conn = self.conn.clone();
        // TYPE + TTL in one round trip.
        let (ktype, ttl): (String, i64) = redis::pipe()
            .cmd("TYPE")
            .arg(key)
            .cmd("TTL")
            .arg(key)
            .query_async(&mut conn)
            .await
            .map_err(query_err)?;

        let mut lossy = false;
        let mut text = |bytes: Vec<u8>| -> String {
            match String::from_utf8(bytes) {
                Ok(s) => s,
                Err(e) => {
                    lossy = true;
                    String::from_utf8_lossy(e.as_bytes()).into_owned()
                }
            }
        };

        // Length + a bounded slice of the value in one round trip per type;
        // HGETALL / SMEMBERS on a key with millions of members used to block
        // Redis and ship the whole key over IPC.
        let (key_type, value, total) = match ktype.as_str() {
            "string" => {
                let (len, mut head): (u64, Vec<u8>) = redis::pipe()
                    .cmd("STRLEN")
                    .arg(key)
                    .cmd("GETRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(MAX_STRING_BYTES as i64 - 1)
                    .query_async(&mut conn)
                    .await
                    .map_err(query_err)?;
                // P2-07: If GETRANGE sliced inside a multi-byte UTF-8 sequence, trim up to 3
                // trailing incomplete bytes so valid UTF-8 strings aren't flagged as binary.
                if len > MAX_STRING_BYTES as u64 {
                    if let Err(err) = std::str::from_utf8(&head) {
                        if err.error_len().is_none() {
                            head.truncate(err.valid_up_to());
                        }
                    }
                }
                (
                    RedisKeyType::String,
                    RedisValuePayload::String(text(head)),
                    len,
                )
            }
            "hash" => {
                let len: u64 = conn.hlen(key).await.map_err(query_err)?;
                let raw: Vec<(Vec<u8>, Vec<u8>)> = if len as usize <= MAX_COLLECTION_ITEMS {
                    conn.hgetall(key).await.map_err(query_err)?
                } else {
                    // HSCAN returns field, value, field, value, …
                    let mut flat = scan_members(&mut conn, "HSCAN", key).await?.into_iter();
                    let mut pairs = Vec::with_capacity(MAX_COLLECTION_ITEMS);
                    while let (Some(f), Some(v)) = (flat.next(), flat.next()) {
                        pairs.push((f, v));
                    }
                    pairs
                };
                let items = raw.into_iter().map(|(f, v)| (text(f), text(v))).collect();
                (RedisKeyType::Hash, RedisValuePayload::Hash(items), len)
            }
            "list" => {
                let (len, raw): (u64, Vec<Vec<u8>>) = redis::pipe()
                    .cmd("LLEN")
                    .arg(key)
                    .cmd("LRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(MAX_COLLECTION_ITEMS as i64 - 1)
                    .query_async(&mut conn)
                    .await
                    .map_err(query_err)?;
                let items = raw.into_iter().map(&mut text).collect();
                (RedisKeyType::List, RedisValuePayload::List(items), len)
            }
            "set" => {
                let len: u64 = conn.scard(key).await.map_err(query_err)?;
                let raw: Vec<Vec<u8>> = if len as usize <= MAX_COLLECTION_ITEMS {
                    conn.smembers(key).await.map_err(query_err)?
                } else {
                    scan_members(&mut conn, "SSCAN", key).await?
                };
                let items = raw.into_iter().map(&mut text).collect();
                (RedisKeyType::Set, RedisValuePayload::Set(items), len)
            }
            "zset" => {
                let (len, raw): (u64, Vec<(Vec<u8>, f64)>) = redis::pipe()
                    .cmd("ZCARD")
                    .arg(key)
                    .cmd("ZRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(MAX_COLLECTION_ITEMS as i64 - 1)
                    .arg("WITHSCORES")
                    .query_async(&mut conn)
                    .await
                    .map_err(query_err)?;
                let items = raw.into_iter().map(|(m, sc)| (text(m), sc)).collect();
                (RedisKeyType::ZSet, RedisValuePayload::ZSet(items), len)
            }
            "stream" => {
                // Newest entries first, shown as JSON lines (read-only).
                let (len, entries): (u64, Vec<(String, Vec<(Vec<u8>, Vec<u8>)>)>) = redis::pipe()
                    .cmd("XLEN")
                    .arg(key)
                    .cmd("XREVRANGE")
                    .arg(key)
                    .arg("+")
                    .arg("-")
                    .arg("COUNT")
                    .arg(MAX_STREAM_ENTRIES)
                    .query_async(&mut conn)
                    .await
                    .map_err(query_err)?;
                let items = entries
                    .into_iter()
                    .map(|(id, fields)| {
                        let fields: serde_json::Map<String, serde_json::Value> = fields
                            .into_iter()
                            .map(|(f, v)| (text(f), serde_json::Value::String(text(v))))
                            .collect();
                        serde_json::json!({ "id": id, "fields": fields }).to_string()
                    })
                    .collect();
                (RedisKeyType::Stream, RedisValuePayload::List(items), len)
            }
            _ => (
                RedisKeyType::Unknown,
                RedisValuePayload::String(String::new()),
                0,
            ),
        };

        let shown = match &value {
            RedisValuePayload::String(s) => s.len() as u64,
            RedisValuePayload::Hash(v) => v.len() as u64,
            RedisValuePayload::List(v) | RedisValuePayload::Set(v) => v.len() as u64,
            RedisValuePayload::ZSet(v) => v.len() as u64,
        };
        let read_only_reason = match key_type {
            RedisKeyType::Stream => Some(format!(
                "Stream: showing the newest {shown} of {total} entries (read-only here; use the console to modify it)."
            )),
            RedisKeyType::Unknown => Some(format!("Unsupported Redis type \"{ktype}\".")),
            RedisKeyType::String if total > shown => Some(format!(
                "Large value: showing the first {} of {total} bytes. Saving it from here would cut it, so editing is disabled.",
                MAX_STRING_BYTES
            )),
            _ if total > shown => Some(format!(
                "Large key: showing {shown} of {total} items. Saving it from here would drop the rest, so editing is disabled."
            )),
            _ if lossy => Some(
                "The value contains binary (non UTF-8) data shown lossily; saving it would corrupt it, so editing is disabled."
                    .into(),
            ),
            _ => None,
        };

        Ok(RedisKeyDetail {
            info: RedisKeyInfo {
                key: key.to_string(),
                key_type,
                ttl,
                size: Some(total),
            },
            value,
            read_only_reason,
        })
    }

    async fn redis_set_key(
        &self,
        key: &str,
        value: &RedisValuePayload,
        ttl_seconds: Option<i64>,
    ) -> DbResult<()> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let mut conn = self.conn.clone();
        // One atomic MULTI/EXEC round trip: readers never see the key deleted
        // but not yet rewritten, and a ZSET no longer costs one ZADD per member.
        let mut pipe = redis::pipe();
        pipe.atomic();
        match value {
            RedisValuePayload::String(s) => {
                pipe.set(key, s).ignore();
            }
            RedisValuePayload::Hash(entries) => {
                pipe.del(key).ignore();
                if !entries.is_empty() {
                    pipe.hset_multiple(key, entries).ignore();
                }
            }
            RedisValuePayload::List(items) => {
                pipe.del(key).ignore();
                if !items.is_empty() {
                    pipe.rpush(key, items).ignore();
                }
            }
            RedisValuePayload::Set(items) => {
                pipe.del(key).ignore();
                if !items.is_empty() {
                    pipe.sadd(key, items).ignore();
                }
            }
            RedisValuePayload::ZSet(items) => {
                pipe.del(key).ignore();
                if !items.is_empty() {
                    let members: Vec<(f64, &str)> =
                        items.iter().map(|(m, sc)| (*sc, m.as_str())).collect();
                    pipe.zadd_multiple(key, &members).ignore();
                }
            }
        }
        match ttl_seconds {
            Some(ttl) if ttl >= 0 => {
                pipe.expire(key, ttl).ignore();
            }
            Some(_) => {
                pipe.persist(key).ignore();
            }
            None => {}
        }
        let _: () = pipe.query_async(&mut conn).await.map_err(query_err)?;
        Ok(())
    }

    async fn redis_delete_key(&self, key: &str) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        let mut conn = self.conn.clone();
        let deleted: u64 = conn.del(key).await.map_err(|e| DbError::QueryFailed {
            message: e.to_string(),
            line: None,
            col: None,
            detail: None,
        })?;
        Ok(deleted)
    }
}
