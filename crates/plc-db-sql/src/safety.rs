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
        let upper = normalized.to_uppercase();
        let preview: String = span.sql.chars().take(120).collect();

        if upper.starts_with("DROP ") {
            let target_object = extract_target_object(&normalized, "DROP");
            warnings.push(DangerWarning {
                kind: "DROP".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "DROP permanently removes database objects and their data.".into(),
                target_object,
            });
        } else if upper.starts_with("TRUNCATE ") {
            let target_object = extract_target_object(&normalized, "TRUNCATE");
            warnings.push(DangerWarning {
                kind: "TRUNCATE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "TRUNCATE removes all rows from the table.".into(),
                target_object,
            });
        } else if upper.starts_with("DELETE ") && !has_top_level_where(&upper) {
            let target_object = extract_target_object(&normalized, "DELETE");
            warnings.push(DangerWarning {
                kind: "DELETE_WITHOUT_WHERE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "DELETE statement has no WHERE clause and will delete every row.".into(),
                target_object,
            });
        } else if upper.starts_with("UPDATE ") && !has_top_level_where(&upper) {
            let target_object = extract_target_object(&normalized, "UPDATE");
            warnings.push(DangerWarning {
                kind: "UPDATE_WITHOUT_WHERE".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "UPDATE statement has no WHERE clause and will modify every row.".into(),
                target_object,
            });
        } else if upper.starts_with("ALTER TABLE ") && upper.contains(" DROP ") {
            let target_object = extract_target_object(&normalized, "ALTER");
            warnings.push(DangerWarning {
                kind: "ALTER_DROP".into(),
                statement_preview: preview,
                line: span.start_line,
                reason: "ALTER TABLE ... DROP removes columns or constraints.".into(),
                target_object,
            });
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
pub fn is_read_only_sql_statement(sql: &str, dialect: SqlDialect) -> bool {
    let Some(words) = scan_keywords(sql, dialect == SqlDialect::MySql) else {
        return false;
    };
    // `PRAGMA table_info(t)` reads, `PRAGMA name = value` changes a setting.
    let reads_pragma = dialect == SqlDialect::Sqlite
        && words.first().is_some_and(|w| w == "PRAGMA")
        && !sql.contains('=');
    reads_pragma || keywords_only_read(&words)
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
    sql_keywords(sql).is_some_and(|words| keywords_only_read(&words))
}

fn keywords_only_read(words: &[String]) -> bool {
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
        // `FOR UPDATE` / `FOR NO KEY UPDATE` only lock rows.
        "UPDATE" => i == 0 || !matches!(words[i - 1].as_str(), "FOR" | "KEY"),
        "INTO" | "INSERT" | "DELETE" | "MERGE" | "EXEC" | "EXECUTE" | "CALL" | "CREATE"
        | "ALTER" | "DROP" | "TRUNCATE" => true,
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
    let mut words: Vec<String> = Vec::new();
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
            words.push(word);
        } else {
            rest = &rest[ch.len_utf8()..];
        }
    }
    Some(words)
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

fn has_top_level_where(upper_sql: &str) -> bool {
    upper_sql.contains(" WHERE ")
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
