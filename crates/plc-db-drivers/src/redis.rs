use async_trait::async_trait;
use plc_db_core::{
    ColumnMeta, ConnectionConfig, ConnectionTestResult, DatabaseEngine, DatabaseInfo, DbDriver,
    DbError, DbResult, DbSession, DbValue, ExplainResult, FetchLimits, QueryResult, RedisKeyDetail,
    RedisKeyInfo, RedisKeyTreeNode, RedisKeyType, RedisValuePayload, SchemaCache, SchemaInfo,
    SslMode, TableDataRequest, TableKind, TableStructure, TableSummary,
};
use redis::aio::ConnectionManager;
use redis::{AsyncCommands, Value as RedisVal};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use tokio_util::sync::CancellationToken;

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
        let scheme = if matches!(config.ssl.mode, SslMode::Disable) {
            "redis"
        } else {
            "rediss"
        };
        let host = config.effective_host();
        let port = config.effective_port();
        let db_index = config.redis_db.unwrap_or(0);
        let auth_part = match (&config.username, &config.password) {
            (Some(u), Some(p)) if !u.is_empty() => format!("{u}:{p}@"),
            (_, Some(p)) if !p.is_empty() => format!(":{p}@"),
            _ => String::new(),
        };
        let uri = format!("{scheme}://{auth_part}{host}:{port}/{db_index}");

        let client = redis::Client::open(uri)
            .map_err(|e| DbError::ConnectionFailed(format!("Invalid Redis URI: {e}")))?;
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

    for ch in input.trim().chars() {
        match in_quote {
            Some(q) if ch == q => in_quote = None,
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => in_quote = Some(ch),
            None if ch.is_whitespace() => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            None => current.push(ch),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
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
        Ok((0..16)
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
        let start = Instant::now();
        let tokens = parse_redis_command_line(command_line);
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
            }],
            rows: vec![vec![DbValue::Text(formatted)]],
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
        statements: &[String],
        cancel: CancellationToken,
    ) -> DbResult<u64> {
        if self.read_only {
            return Err(DbError::ReadOnly);
        }
        for stmt in statements {
            self.execute_statement(stmt, cancel.clone(), FetchLimits::default())
                .await?;
        }
        Ok(statements.len() as u64)
    }

    async fn query_table_page(
        &self,
        request: &TableDataRequest,
        _where_clause: Option<&str>,
        _order_by_clause: Option<&str>,
        cancel: CancellationToken,
    ) -> DbResult<QueryResult> {
        self.execute_statement(
            &format!("GET \"{}\"", request.table),
            cancel,
            FetchLimits::default(),
        )
        .await
        .map(|mut v| v.pop().unwrap())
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
            if cursor == 0 || collected.len() >= max_keys {
                break;
            }
        }
        collected.truncate(max_keys);
        collected.sort();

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
        let ktype: String = redis::cmd("TYPE")
            .arg(key)
            .query_async(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed {
                message: e.to_string(),
                line: None,
                col: None,
                detail: None,
            })?;
        let ttl: i64 = conn.ttl(key).await.unwrap_or(-1);

        let (key_type, value, size) = match ktype.as_str() {
            "string" => {
                let s: String = conn.get(key).await.unwrap_or_default();
                let len = s.len() as u64;
                (
                    RedisKeyType::String,
                    RedisValuePayload::String(s),
                    Some(len),
                )
            }
            "hash" => {
                let map: Vec<(String, String)> = conn.hgetall(key).await.unwrap_or_default();
                let len = map.len() as u64;
                (RedisKeyType::Hash, RedisValuePayload::Hash(map), Some(len))
            }
            "list" => {
                let items: Vec<String> = conn.lrange(key, 0, 999).await.unwrap_or_default();
                let len = items.len() as u64;
                (
                    RedisKeyType::List,
                    RedisValuePayload::List(items),
                    Some(len),
                )
            }
            "set" => {
                let items: Vec<String> = conn.smembers(key).await.unwrap_or_default();
                let len = items.len() as u64;
                (RedisKeyType::Set, RedisValuePayload::Set(items), Some(len))
            }
            "zset" => {
                let items: Vec<(String, f64)> = conn
                    .zrange_withscores(key, 0, 999)
                    .await
                    .unwrap_or_default();
                let len = items.len() as u64;
                (
                    RedisKeyType::ZSet,
                    RedisValuePayload::ZSet(items),
                    Some(len),
                )
            }
            _ => (
                RedisKeyType::Unknown,
                RedisValuePayload::String(String::new()),
                None,
            ),
        };

        Ok(RedisKeyDetail {
            info: RedisKeyInfo {
                key: key.to_string(),
                key_type,
                ttl,
                size,
            },
            value,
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
        match value {
            RedisValuePayload::String(s) => {
                let _: () = conn.set(key, s).await.map_err(|e| DbError::QueryFailed {
                    message: e.to_string(),
                    line: None,
                    col: None,
                    detail: None,
                })?;
            }
            RedisValuePayload::Hash(entries) => {
                let _: () = conn.del(key).await.unwrap_or(());
                if !entries.is_empty() {
                    let _: () = conn.hset_multiple(key, entries).await.map_err(|e| {
                        DbError::QueryFailed {
                            message: e.to_string(),
                            line: None,
                            col: None,
                            detail: None,
                        }
                    })?;
                }
            }
            RedisValuePayload::List(items) => {
                let _: () = conn.del(key).await.unwrap_or(());
                if !items.is_empty() {
                    let _: () = conn
                        .rpush(key, items)
                        .await
                        .map_err(|e| DbError::QueryFailed {
                            message: e.to_string(),
                            line: None,
                            col: None,
                            detail: None,
                        })?;
                }
            }
            RedisValuePayload::Set(items) => {
                let _: () = conn.del(key).await.unwrap_or(());
                if !items.is_empty() {
                    let _: () = conn
                        .sadd(key, items)
                        .await
                        .map_err(|e| DbError::QueryFailed {
                            message: e.to_string(),
                            line: None,
                            col: None,
                            detail: None,
                        })?;
                }
            }
            RedisValuePayload::ZSet(items) => {
                let _: () = conn.del(key).await.unwrap_or(());
                for (member, score) in items {
                    let _: () =
                        conn.zadd(key, member, *score)
                            .await
                            .map_err(|e| DbError::QueryFailed {
                                message: e.to_string(),
                                line: None,
                                col: None,
                                detail: None,
                            })?;
                }
            }
        }

        if let Some(ttl) = ttl_seconds {
            if ttl < 0 {
                let _: () = conn.persist(key).await.unwrap_or(());
            } else {
                let _: () = conn.expire(key, ttl).await.unwrap_or(());
            }
        }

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
