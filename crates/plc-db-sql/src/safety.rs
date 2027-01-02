use crate::dialect::SqlDialect;
use crate::splitter::split_sql_statements;
use plc_db_core::{DangerCheckResult, DangerWarning, DatabaseEngine};

/// Inspects a SQL script for destructive or high-risk statements so the UI
/// can display a confirmation guard (especially on `Prod` environments).
///
/// Detects:
/// - `DROP TABLE` / `DROP DATABASE` / `DROP SCHEMA` / `DROP VIEW`
/// - `TRUNCATE`
/// - `DELETE FROM ...` without a `WHERE` clause
/// - `UPDATE ... SET ...` without a `WHERE` clause
/// - `ALTER TABLE ... DROP ...`
pub fn check_dangerous_sql(script: &str, dialect: SqlDialect) -> DangerCheckResult {
    let spans = split_sql_statements(script, dialect);
    let mut warnings = Vec::new();

    for span in spans {
        let normalized = normalize_sql_for_scan(&span.sql);
        let preview: String = span.sql.chars().take(120).collect();
        let tokens = scan_tokens(&span.sql, dialect == SqlDialect::MySql);

        if let Some(ref toks) = tokens {
            let top_words: Vec<&str> = toks
                .iter()
                .filter(|(_, depth)| *depth == 0)
                .map(|(w, _)| w.as_str())
                .collect();
            let first = top_words.first().copied().unwrap_or("");

            // Check top-level verb (skipping leading WITH ... CTEs to find the main DML verb)
            let main_verb = if first == "WITH" {
                top_words
                    .iter()
                    .copied()
                    .find(|w| {
                        matches!(
                            *w,
                            "DELETE"
                                | "UPDATE"
                                | "INSERT"
                                | "MERGE"
                                | "DROP"
                                | "TRUNCATE"
                                | "ALTER"
                        )
                    })
                    .unwrap_or("WITH")
            } else {
                first
            };

            // Also inspect inside CTE bodies for data-modifying CTEs (`WITH d AS (DELETE FROM t) ...`)
            let has_cte_write_without_where =
                first == "WITH" && main_verb == "WITH" && has_nested_destructive_cte(toks);

            if main_verb == "DROP" {
                let target_object = extract_target_object(&normalized, "DROP");
                warnings.push(DangerWarning {
                    kind: "DROP".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason: "DROP permanently removes database objects and their data.".into(),
                    target_object,
                });
            } else if main_verb == "TRUNCATE" {
                let target_object = extract_target_object(&normalized, "TRUNCATE");
                warnings.push(DangerWarning {
                    kind: "TRUNCATE".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason: "TRUNCATE removes all rows from the table.".into(),
                    target_object,
                });
            } else if main_verb == "DELETE" && !has_top_level_where_tokens(toks) {
                let target_object = extract_target_object(&normalized, "DELETE");
                warnings.push(DangerWarning {
                    kind: "DELETE_WITHOUT_WHERE".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason: "DELETE statement has no WHERE clause and will delete every row."
                        .into(),
                    target_object,
                });
            } else if main_verb == "UPDATE" && !has_top_level_where_tokens(toks) {
                let target_object = extract_target_object(&normalized, "UPDATE");
                warnings.push(DangerWarning {
                    kind: "UPDATE_WITHOUT_WHERE".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason: "UPDATE statement has no WHERE clause and will modify every row."
                        .into(),
                    target_object,
                });
            } else if main_verb == "ALTER"
                && top_words.get(1).copied() == Some("TABLE")
                && top_words.iter().skip(2).any(|w| *w == "DROP")
            {
                let target_object = extract_target_object(&normalized, "ALTER");
                warnings.push(DangerWarning {
                    kind: "ALTER_DROP".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason: "ALTER TABLE ... DROP removes columns or constraints.".into(),
                    target_object,
                });
            } else if has_cte_write_without_where {
                warnings.push(DangerWarning {
                    kind: "CTE_DESTRUCTIVE".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason: "CTE contains a DELETE or UPDATE statement without a WHERE clause."
                        .into(),
                    target_object: None,
                });
            }
        } else {
            // Unparseable literal: conservatively flag obvious destructive prefixes
            let upper = normalized.to_uppercase();
            if upper.starts_with("DROP ")
                || upper.starts_with("TRUNCATE ")
                || upper.starts_with("DELETE ")
                || upper.starts_with("UPDATE ")
            {
                warnings.push(DangerWarning {
                    kind: "POTENTIALLY_DANGEROUS".into(),
                    statement_preview: preview,
                    line: span.start_line,
                    reason:
                        "Statement could not be fully analyzed and starts with a mutating verb."
                            .into(),
                    target_object: None,
                });
            }
        }
    }

    DangerCheckResult {
        is_dangerous: !warnings.is_empty(),
        warnings,
    }
}

/// Whether `sql` may run on a read-only connection.
///
/// Looks at every keyword outside strings, quoted identifiers and comments (see
/// [`is_repeatable_read`]), so `EXPLAIN ANALYZE DELETE`, `SELECT ... INTO` and
/// data-modifying CTEs are rejected however they are laid out. When in doubt the
/// answer is `false`. Side effects of called functions are not visible here:
/// drivers also ask the server for a read-only session where it has one.
/// SQLite PRAGMAs that are strictly read-only when invoked with a table/index argument.
const SQLITE_READ_PRAGMAS_WITH_ARG: &[&str] = &[
    "TABLE_INFO",
    "TABLE_XINFO",
    "TABLE_LIST",
    "INDEX_LIST",
    "INDEX_INFO",
    "INDEX_XINFO",
    "FOREIGN_KEY_LIST",
    "INTEGRITY_CHECK",
    "QUICK_CHECK",
    "FOREIGN_KEY_CHECK",
];

/// SQLite PRAGMAs that are strictly read-only ONLY when called with no argument and no `=`.
const SQLITE_READ_PRAGMAS_NO_ARG: &[&str] = &[
    "DATABASE_LIST",
    "COMPILE_OPTIONS",
    "ENCODING",
    "COLLATION_LIST",
    "FUNCTION_LIST",
    "MODULE_LIST",
    "PRAGMA_LIST",
    "PAGE_COUNT",
    "PAGE_SIZE",
    "FREELIST_COUNT",
    "SCHEMA_VERSION",
    "USER_VERSION",
    "APPLICATION_ID",
    "JOURNAL_MODE",
    "SYNCHRONOUS",
    "CACHE_SIZE",
    "FOREIGN_KEYS",
    "TEMP_STORE",
    "AUTO_VACUUM",
    "BUSY_TIMEOUT",
    "MAX_PAGE_COUNT",
    "INTEGRITY_CHECK",
    "QUICK_CHECK",
    "FOREIGN_KEY_CHECK",
];

fn is_read_only_sqlite_pragma(sql: &str, words: &[String]) -> bool {
    if words.first().map(String::as_str) != Some("PRAGMA") {
        return false;
    }
    if sql.contains('=') {
        return false;
    }
    // PRAGMA [schema.]name[(arg)]
    let name = match words.len() {
        2 => words[1].as_str(),
        3 => {
            // Could be `PRAGMA main.table_info(...)` or `PRAGMA table_info(users)`
            if SQLITE_READ_PRAGMAS_WITH_ARG.contains(&words[1].as_str()) {
                words[1].as_str()
            } else {
                words[2].as_str()
            }
        }
        4 => words[2].as_str(),
        _ => return false,
    };
    let has_parens = sql.contains('(');
    if has_parens {
        SQLITE_READ_PRAGMAS_WITH_ARG.contains(&name)
    } else {
        SQLITE_READ_PRAGMAS_NO_ARG.contains(&name) || SQLITE_READ_PRAGMAS_WITH_ARG.contains(&name)
    }
}

pub fn is_read_only_sql_statement(sql: &str, dialect: SqlDialect) -> bool {
    let Some(words) = scan_keywords(sql, dialect == SqlDialect::MySql) else {
        return false;
    };
    if dialect == SqlDialect::Sqlite && is_read_only_sqlite_pragma(sql, &words) {
        return true;
    }
    keywords_only_read(&words, false)
}

/// Whether a statement for `engine` may run on a read-only connection.
pub fn is_read_only_statement(engine: DatabaseEngine, text: &str) -> bool {
    match engine {
        DatabaseEngine::Redis => is_read_only_redis_command(text),
        DatabaseEngine::MongoDb => is_read_only_mongo_command(text),
        _ => is_read_only_sql_statement(text, SqlDialect::from(engine)),
    }
}

/// Validates a user-supplied raw SQL `WHERE` predicate (without the leading `WHERE`)
/// to prevent stacked multi-statement injection (`; DROP TABLE ...`) or write/DDL keywords.
pub fn validate_raw_where(raw_where: &str, dialect: SqlDialect) -> plc_db_core::DbResult<()> {
    let trimmed = raw_where.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let probe = format!("SELECT 1 WHERE ({trimmed})");
    let spans = split_sql_statements(&probe, dialect);
    if spans.len() != 1 {
        return Err(plc_db_core::DbError::QueryFailed {
            message:
                "Custom WHERE clause must be a single expression without ';' statement separators."
                    .into(),
            line: None,
            col: None,
            detail: None,
        });
    }
    if !is_read_only_sql_statement(&spans[0].sql, dialect) {
        return Err(plc_db_core::DbError::QueryFailed {
            message: "Custom WHERE clause contains disallowed write or DDL keywords.".into(),
            line: None,
            col: None,
            detail: None,
        });
    }
    Ok(())
}

/// Redis commands that never change data or the server. A list of what is allowed:
/// commands added by later versions or modules stay blocked until they are known.
const REDIS_READ_COMMANDS: &[&str] = &[
    "BITCOUNT",
    "BITFIELD_RO",
    "BITPOS",
    "COMMAND",
    "DBSIZE",
    "DUMP",
    "ECHO",
    "EVALSHA_RO",
    "EVAL_RO",
    "EXISTS",
    "EXPIRETIME",
    "FCALL_RO",
    "GEODIST",
    "GEOHASH",
    "GEOPOS",
    "GEORADIUSBYMEMBER_RO",
    "GEORADIUS_RO",
    "GEOSEARCH",
    "GET",
    "GETBIT",
    "GETRANGE",
    "HEXISTS",
    "HGET",
    "HGETALL",
    "HKEYS",
    "HLEN",
    "HMGET",
    "HRANDFIELD",
    "HSCAN",
    "HSTRLEN",
    "HTTL",
    "HVALS",
    "INFO",
    "KEYS",
    "LASTSAVE",
    "LCS",
    "LINDEX",
    "LLEN",
    "LOLWUT",
    "LPOS",
    "LRANGE",
    "MGET",
    "PEXPIRETIME",
    "PFCOUNT",
    "PING",
    "PTTL",
    "RANDOMKEY",
    "ROLE",
    "SCAN",
    "SCARD",
    "SDIFF",
    "SELECT",
    "SINTER",
    "SINTERCARD",
    "SISMEMBER",
    "SMEMBERS",
    "SMISMEMBER",
    "SORT_RO",
    "SRANDMEMBER",
    "SSCAN",
    "STRLEN",
    "SUBSTR",
    "SUNION",
    "TIME",
    "TTL",
    "TYPE",
    "XINFO",
    "XLEN",
    "XPENDING",
    "XRANGE",
    "XREAD",
    "XREVRANGE",
    "ZCARD",
    "ZCOUNT",
    "ZDIFF",
    "ZINTER",
    "ZINTERCARD",
    "ZLEXCOUNT",
    "ZMSCORE",
    "ZRANDMEMBER",
    "ZRANGE",
    "ZRANGEBYLEX",
    "ZRANGEBYSCORE",
    "ZRANK",
    "ZREVRANGE",
    "ZREVRANGEBYLEX",
    "ZREVRANGEBYSCORE",
    "ZREVRANK",
    "ZSCAN",
    "ZSCORE",
    "ZUNION",
];

/// Commands where only some subcommands read.
const REDIS_READ_SUBCOMMANDS: &[(&str, &[&str])] = &[
    ("CLIENT", &["GETNAME", "ID", "INFO", "LIST"]),
    (
        "CLUSTER",
        &["INFO", "KEYSLOT", "MYID", "NODES", "SHARDS", "SLOTS"],
    ),
    ("CONFIG", &["GET"]),
    ("FUNCTION", &["LIST", "STATS"]),
    ("LATENCY", &["DOCTOR", "HISTORY", "LATEST"]),
    ("MEMORY", &["DOCTOR", "STATS", "USAGE"]),
    ("MODULE", &["LIST"]),
    ("OBJECT", &["ENCODING", "FREQ", "IDLETIME", "REFCOUNT"]),
    (
        "PUBSUB",
        &[
            "CHANNELS",
            "NUMPAT",
            "NUMSUB",
            "SHARDCHANNELS",
            "SHARDNUMSUB",
        ],
    ),
    ("SCRIPT", &["EXISTS"]),
    ("SLOWLOG", &["GET", "LEN"]),
];

pub fn is_read_only_redis_command(line: &str) -> bool {
    let mut words = line.split_whitespace().map(str::to_ascii_uppercase);
    let Some(command) = words.next() else {
        return true;
    };
    if REDIS_READ_COMMANDS.contains(&command.as_str()) {
        return true;
    }
    let sub = words.next().unwrap_or_default();
    REDIS_READ_SUBCOMMANDS
        .iter()
        .any(|(name, subs)| *name == command && subs.contains(&sub.as_str()))
}

/// MongoDB database commands that only read (`aggregate` is checked separately).
const MONGO_READ_COMMANDS: &[&str] = &[
    "buildInfo",
    "buildinfo",
    "collStats",
    "connectionStatus",
    "count",
    "currentOp",
    "dataSize",
    "dbHash",
    "dbStats",
    "dbstats",
    "distinct",
    "explain",
    "find",
    "getLog",
    "getMore",
    "getParameter",
    "hello",
    "hostInfo",
    "isMaster",
    "ismaster",
    "listCollections",
    "listCommands",
    "listDatabases",
    "listIndexes",
    "ping",
    "replSetGetStatus",
    "rolesInfo",
    "serverStatus",
    "top",
    "usersInfo",
];

pub fn is_read_only_mongo_command(json: &str) -> bool {
    // The first field names the command, so the order of fields matters.
    #[derive(serde::Deserialize)]
    #[serde(transparent)]
    struct Command(#[serde(deserialize_with = "ordered_fields")] Vec<(String, serde_json::Value)>);

    fn ordered_fields<'de, D: serde::Deserializer<'de>>(
        de: D,
    ) -> Result<Vec<(String, serde_json::Value)>, D::Error> {
        struct Fields;
        impl<'de> serde::de::Visitor<'de> for Fields {
            type Value = Vec<(String, serde_json::Value)>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a command document")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    out.push(entry);
                }
                Ok(out)
            }
        }
        de.deserialize_map(Fields)
    }

    let Ok(Command(fields)) = serde_json::from_str::<Command>(json.trim()) else {
        return false;
    };
    let Some((name, _)) = fields.first() else {
        return false;
    };
    if name == "aggregate" {
        // `$out` / `$merge` write the result to a collection. They can only be a
        // stage of the pipeline itself.
        return fields
            .iter()
            .filter(|(k, _)| k == "pipeline")
            .all(|(_, v)| {
                v.as_array().is_some_and(|stages| {
                    stages.iter().all(|stage| {
                        stage
                            .as_object()
                            .is_some_and(|s| !s.contains_key("$out") && !s.contains_key("$merge"))
                    })
                })
            });
    }
    MONGO_READ_COMMANDS.contains(&name.as_str())
}

/// Whether `sql` only reads data, so it may be executed a second time ("Load
/// more" re-runs it with a higher limit) or be interrupted at the row limit
/// without losing a write.
///
/// It looks at every keyword outside strings, quoted identifiers and comments, and
/// so also rejects
/// `SELECT ... INTO`, `EXPLAIN ANALYZE DELETE ...` and data-modifying CTEs. When
/// in doubt it answers `false`. Side effects of called functions are not visible.
pub fn is_repeatable_read(sql: &str) -> bool {
    sql_keywords(sql).is_some_and(|words| keywords_only_read(&words, true))
}

fn keywords_only_read(words: &[String], allow_row_locks: bool) -> bool {
    let Some(first) = words.first() else {
        return false;
    };
    if !matches!(
        first.as_str(),
        "SELECT" | "WITH" | "VALUES" | "TABLE" | "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC"
    ) {
        return false;
    }
    !words.iter().enumerate().any(|(i, w)| match w.as_str() {
        "UPDATE" => {
            if allow_row_locks {
                i == 0 || !matches!(words[i - 1].as_str(), "FOR" | "KEY")
            } else {
                true
            }
        }
        "SHARE" => {
            !allow_row_locks && i > 0 && matches!(words[i - 1].as_str(), "FOR" | "KEY" | "IN")
        }
        "LOCK" => {
            !allow_row_locks
                && words.get(i + 1).map(String::as_str) == Some("IN")
                && words.get(i + 2).map(String::as_str) == Some("SHARE")
        }
        "INTO" | "INSERT" | "DELETE" | "MERGE" | "EXEC" | "EXECUTE" | "CALL" | "CREATE"
        | "ALTER" | "DROP" | "TRUNCATE" | "GRANT" | "REVOKE" | "COPY" | "PRAGMA" => true,
        _ => false,
    })
}

/// Upper-cased bare words of `sql`, skipping comments, string literals
/// (including PostgreSQL `$tag$...$tag$`) and quoted identifiers.
///
/// `None` when the end of a literal cannot be told without knowing the dialect
/// (backslash before a quote, Oracle `q'[...]'`) or a literal is unterminated.
pub fn sql_keywords(sql: &str) -> Option<Vec<String>> {
    scan_keywords(sql, false)
}

/// [`sql_keywords`]; with `mysql`, comments follow MySQL's rules: `#` starts one,
/// `--` only does before whitespace, and the body of `/*! ... */` is executed.
fn scan_keywords(sql: &str, mysql: bool) -> Option<Vec<String>> {
    scan_tokens(sql, mysql).map(|toks| toks.into_iter().map(|(w, _)| w).collect())
}

/// Upper-cased bare words together with their parenthesis nesting depth (`0` = top-level).
fn scan_tokens(sql: &str, mysql: bool) -> Option<Vec<(String, usize)>> {
    let mut words: Vec<(String, usize)> = Vec::new();
    let mut depth: usize = 0;
    let mut rest = sql;
    while let Some(ch) = rest.chars().next() {
        if let Some(body) = rest.strip_prefix("--") {
            let is_comment = !mysql || !body.starts_with(|c: char| !c.is_whitespace());
            rest = if is_comment {
                body.find('\n').map_or("", |i| &body[i + 1..])
            } else {
                &rest[1..]
            };
        } else if mysql && ch == '#' {
            rest = rest.find('\n').map_or("", |i| &rest[i + 1..]);
        } else if mysql && (rest.starts_with("/*!") || rest.starts_with("/*M!")) {
            rest = &rest[2..];
        } else if let Some(body) = rest.strip_prefix("/*") {
            rest = &body[body.find("*/")? + 2..];
        } else if ch == '(' {
            depth = depth.saturating_add(1);
            rest = &rest[1..];
        } else if ch == ')' {
            depth = depth.saturating_sub(1);
            rest = &rest[1..];
        } else if matches!(ch, '\'' | '"' | '`') {
            let body = &rest[1..];
            // A doubled quote simply reads as two adjacent literals.
            let end = body.find(ch)?;
            if body[..end].ends_with('\\') {
                return None;
            }
            rest = &body[end + 1..];
        } else if ch == '[' {
            // `[identifier]` (T-SQL), or an array literal / subscript to look into.
            let body = &rest[1..];
            rest = match body.find([']', '\'', '"', '[']) {
                Some(i) if body[i..].starts_with(']') => &body[i + 1..],
                _ => body,
            };
        } else if let Some(tag_len) = dollar_tag_len(rest) {
            let (tag, body) = rest.split_at(tag_len);
            rest = &body[body.find(tag)? + tag_len..];
        } else if ch.is_alphanumeric() || ch == '_' {
            let end = rest
                .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '$' | '#')))
                .unwrap_or(rest.len());
            let word = rest[..end].to_uppercase();
            rest = &rest[end..];
            if matches!(word.as_str(), "Q" | "NQ") && rest.starts_with('\'') {
                return None;
            }
            words.push((word, depth));
        } else {
            rest = &rest[ch.len_utf8()..];
        }
    }
    Some(words)
}

fn has_top_level_where_tokens(tokens: &[(String, usize)]) -> bool {
    tokens.iter().any(|(w, depth)| *depth == 0 && w == "WHERE")
}

/// Detects `WITH d AS (DELETE FROM t RETURNING *) ...` or `WITH u AS (UPDATE t SET ...) ...`
/// where the CTE body lacks a `WHERE` at the CTE's own depth.
fn has_nested_destructive_cte(tokens: &[(String, usize)]) -> bool {
    let mut i = 0;
    while i < tokens.len() {
        let (word, d) = &tokens[i];
        if *d == 1 && matches!(word.as_str(), "DELETE" | "UPDATE") {
            let mut has_where = false;
            let mut j = i + 1;
            while j < tokens.len() && tokens[j].1 >= 1 {
                if tokens[j].1 == 1 && tokens[j].0 == "WHERE" {
                    has_where = true;
                    break;
                }
                j += 1;
            }
            if !has_where {
                return true;
            }
            i = j;
            continue;
        }
        i += 1;
    }
    false
}

/// Length of the `$tag$` / `$$` opener at the start of `s`, if there is one.
fn dollar_tag_len(s: &str) -> Option<usize> {
    let body = s.strip_prefix('$')?;
    let end = body.find('$')?;
    let tag = &body[..end];
    let valid = !tag.starts_with(|c: char| c.is_ascii_digit())
        && tag.chars().all(|c| c.is_alphanumeric() || c == '_');
    valid.then_some(end + 2)
}

fn strip_leading_comments(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix("--") {
            s = match rest.find('\n') {
                Some(idx) => &rest[idx + 1..],
                None => "",
            };
            continue;
        }
        if let Some(rest) = s.strip_prefix("/*") {
            s = match rest.find("*/") {
                Some(idx) => &rest[idx + 2..],
                None => "",
            };
            continue;
        }
        return s;
    }
}

fn extract_target_object(normalized: &str, verb: &str) -> Option<String> {
    let tokens: Vec<&str> = normalized.split_whitespace().collect();
    let mut idx = 1usize; // skip verb
    let skip_words: &[&str] = match verb {
        "DROP" => &[
            "TABLE",
            "VIEW",
            "MATERIALIZED",
            "DATABASE",
            "SCHEMA",
            "INDEX",
            "TRIGGER",
            "FUNCTION",
            "PROCEDURE",
            "IF",
            "EXISTS",
            "CONCURRENTLY",
            "TEMPORARY",
            "TEMP",
        ],
        "TRUNCATE" => &["TABLE", "ONLY"],
        "DELETE" => &["FROM", "ONLY"],
        "UPDATE" => &["ONLY"],
        "ALTER" => &["TABLE", "IF", "EXISTS", "ONLY"],
        _ => &[],
    };
    while idx < tokens.len() {
        let up = tokens[idx].to_uppercase();
        if skip_words.contains(&up.as_str()) {
            idx += 1;
            continue;
        }
        let cleaned = tokens[idx]
            .trim_end_matches([';', '(', ','])
            .replace(['"', '`', '[', ']'], "");
        if !cleaned.is_empty() {
            return Some(cleaned);
        }
        break;
    }
    None
}

fn normalize_sql_for_scan(sql: &str) -> String {
    let stripped = strip_leading_comments(sql);
    let mut out = String::with_capacity(stripped.len());
    let mut prev_ws = false;
    for line in stripped.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("--") {
            continue;
        }
        for ch in trimmed.chars() {
            if ch.is_whitespace() {
                if !prev_ws {
                    out.push(' ');
                    prev_ws = true;
                }
            } else {
                out.push(ch);
                prev_ws = false;
            }
        }
        if !prev_ws {
            out.push(' ');
            prev_ws = true;
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_dangerous_operations() {
        let res = check_dangerous_sql(
            "DELETE FROM users; UPDATE orders SET status='x'; DROP TABLE IF EXISTS public.logs;",
            SqlDialect::Postgres,
        );
        assert!(res.is_dangerous);
        assert_eq!(res.warnings.len(), 3);
        assert_eq!(res.warnings[0].target_object.as_deref(), Some("users"));
        assert_eq!(
            res.warnings[2].target_object.as_deref(),
            Some("public.logs")
        );

        let safe = check_dangerous_sql(
            "DELETE FROM users WHERE id = 1; UPDATE orders SET status='x' WHERE id = 2;",
            SqlDialect::Postgres,
        );
        assert!(!safe.is_dangerous);

        // Bypass attempts: comment / string / subquery WHERE, CTE DELETE
        for bypass in [
            "DELETE FROM users /* WHERE id = 1 */",
            "DELETE FROM users -- WHERE id = 1",
            "UPDATE users SET bio = ' WHERE id = 1 '",
            "WITH cte AS (SELECT 1) DELETE FROM users",
            "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
        ] {
            let r = check_dangerous_sql(bypass, SqlDialect::Postgres);
            assert!(r.is_dangerous, "expected dangerous for: {bypass}");
        }
    }

    #[test]
    fn read_only_blocks_mutating_sqlite_pragmas_and_row_locks() {
        for sql in [
            "PRAGMA wal_checkpoint(TRUNCATE)",
            "PRAGMA incremental_vacuum",
            "PRAGMA writable_schema(1)",
            "PRAGMA journal_mode(WAL)",
            "SELECT * FROM users FOR UPDATE",
            "SELECT * FROM users FOR SHARE",
            "SELECT * FROM users LOCK IN SHARE MODE",
        ] {
            assert!(
                !is_read_only_sql_statement(sql, SqlDialect::Sqlite),
                "sqlite should block: {sql}"
            );
            assert!(
                !is_read_only_sql_statement(sql, SqlDialect::Postgres),
                "postgres should block: {sql}"
            );
        }
        assert!(is_read_only_sql_statement(
            "PRAGMA table_xinfo(users)",
            SqlDialect::Sqlite
        ));
        assert!(is_read_only_sql_statement(
            "PRAGMA journal_mode",
            SqlDialect::Sqlite
        ));
    }

    #[test]
    fn read_only_check_allows_reads_and_blocks_every_known_bypass() {
        let ok = |sql: &str, d| assert!(is_read_only_sql_statement(sql, d), "{sql}");
        let blocked = |sql: &str, d| assert!(!is_read_only_sql_statement(sql, d), "{sql}");

        ok("-- comment\nSELECT * FROM users", SqlDialect::Postgres);
        ok(
            "/* block */ WITH a AS (SELECT 1) SELECT * FROM a",
            SqlDialect::Postgres,
        );
        ok("SELECT 1 -- note\n", SqlDialect::MySql);
        ok("PRAGMA table_info(users)", SqlDialect::Sqlite);

        for sql in [
            "-- comment\nDELETE FROM users WHERE id = 1",
            "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
            "WITH d AS (\nDELETE FROM users RETURNING *\n) SELECT * FROM d",
            "EXPLAIN ANALYZE DELETE FROM users",
            "SELECT * INTO copy FROM users",
            "PRAGMA user_version = 5",
        ] {
            blocked(sql, SqlDialect::Postgres);
            blocked(sql, SqlDialect::Sqlite);
        }
        blocked("SELECT 1 /*! INTO OUTFILE '/tmp/x' */", SqlDialect::MySql);
        ok(
            "SELECT 'a--b', 5--1 # it's a note\n FROM t",
            SqlDialect::MySql,
        );
        blocked("SELECT 5---1 INTO OUTFILE '/tmp/x'", SqlDialect::MySql);
        blocked("SELECT 5--1 INTO OUTFILE '/tmp/x'", SqlDialect::MySql);
    }

    #[test]
    fn redis_read_only_list_blocks_writes_and_admin_commands() {
        for cmd in [
            "GET a",
            "hgetall h",
            "config get maxmemory",
            "SCAN 0 MATCH *",
        ] {
            assert!(is_read_only_redis_command(cmd), "{cmd}");
        }
        for cmd in [
            "DEL a",
            "set a 1",
            "FLUSHALL",
            "CONFIG SET x 1",
            "EVAL \"return 1\" 0",
            "\"DEL\" a",
            "GETDEL a",
            "GETEX a EX 1",
            "CLIENT KILL ID 1",
            "SORT a STORE b",
        ] {
            assert!(!is_read_only_redis_command(cmd), "{cmd}");
        }
    }

    #[test]
    fn mongo_read_only_list_goes_by_the_first_field() {
        for cmd in [
            r#"{"find":"users","filter":{"delete":1}}"#,
            r#"{"aggregate":"users","pipeline":[{"$match":{}}],"cursor":{}}"#,
            r#"{"ping":1}"#,
        ] {
            assert!(is_read_only_mongo_command(cmd), "{cmd}");
        }
        for cmd in [
            r#"{"delete":"users","deletes":[]}"#,
            r#"{"dropDatabase":1,"find":"users"}"#,
            r#"{"aggregate":"users","pipeline":[{"$match":{}},{"$out":"copy"}],"cursor":{}}"#,
            r#"{"aggregate":"users","pipeline":[{"$merge":{"into":"copy"}}],"cursor":{}}"#,
            "not json",
            "{}",
        ] {
            assert!(!is_read_only_mongo_command(cmd), "{cmd}");
        }
    }

    #[test]
    fn repeatable_read_rejects_anything_that_may_write() {
        for sql in [
            "SELECT * FROM t",
            "-- INSERT\n(SELECT 1) UNION (SELECT 2)",
            "WITH a AS (SELECT 1) SELECT * FROM a",
            "SELECT 'DROP TABLE t', \"update\", [delete], `insert` FROM t",
            "SELECT 'it''s an UPDATE' /* DELETE */ FROM t -- INTO",
            "SELECT $q$ DELETE $q$, updated_at, deleted FROM t",
            "SELECT * FROM t FOR UPDATE",
            "SELECT * FROM t FOR NO KEY UPDATE",
            "SHOW TABLES",
        ] {
            assert!(is_repeatable_read(sql), "{sql}");
        }
        for sql in [
            "",
            "INSERT INTO t SELECT * FROM s RETURNING id",
            "UPDATE t SET a = 1 RETURNING *",
            "DELETE FROM t OUTPUT deleted.*",
            "SELECT * INTO backup FROM t",
            "WITH d AS (\n  DELETE\n  FROM t RETURNING *) SELECT * FROM d",
            "WITH d AS (SELECT 1) UPDATE t SET a = 1 RETURNING *",
            "EXPLAIN ANALYZE DELETE FROM t",
            "SELECT 1; DROP TABLE t",
            "EXEC sp_who2",
            "CALL refresh_all()",
            "PRAGMA journal_mode = WAL",
            "SELECT ARRAY['a]', 'b'] INTO t2 FROM t",
            // Where these literals end depends on the dialect: assume the worst.
            r"SELECT 'a\'' INTO t2 FROM t",
            "SELECT q'[it's]' INTO t2 FROM t",
            "SELECT 'unterminated",
        ] {
            assert!(!is_repeatable_read(sql), "{sql}");
        }
    }
}
