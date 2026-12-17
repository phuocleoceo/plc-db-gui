//! Docker-backed integration tests using `testcontainers` for PostgreSQL,
//! MySQL, SQL Server (MSSQL), Oracle, Redis, and MongoDB.
//!
//! Run in CI or locally with Docker:
//! `cargo test -p plc-db-tests -- --ignored --test-threads=1`

use plc_db_core::{
    DatabaseEngine, DbDriver, DbValue, FetchLimits, MongoQueryRequest, RedisValuePayload, SslMode,
};
use plc_db_drivers::{
    mongo::MongoDriver,
    mssql::MssqlDriver,
    mysql::MySqlDriver,
    oracle::OracleDriver,
    postgres::PostgresDriver,
    redis::{build_redis_key_tree, RedisDriver},
};
use plc_db_tests::make_test_config;
use testcontainers::core::{IntoContainerPort, WaitFor};
use testcontainers::runners::AsyncRunner;
use testcontainers::{GenericImage, ImageExt};
use testcontainers_modules::{mongo, mssql_server, mysql, postgres, redis};
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn postgres_driver_integration_and_cancel() {
    let container = postgres::Postgres::default().start().await.unwrap();
    let port = container.get_host_port_ipv4(5432).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::Postgres);
    cfg.port = Some(port);
    cfg.username = Some("postgres".into());
    cfg.password = Some("postgres".into());
    cfg.database = Some("postgres".into());

    let session = PostgresDriver.connect(&cfg).await.expect("connect pg");
    let cancel = CancellationToken::new();

    session
        .execute_transaction(
            &[
                "CREATE TABLE pg_test (id BIGINT PRIMARY KEY, note TEXT, amount NUMERIC(20, 4), raw BYTEA, ts TIMESTAMPTZ DEFAULT NOW())".into(),
                "INSERT INTO pg_test (id, note, amount, raw) VALUES (9007199254740999, 'Tiếng Việt 🇻🇳', 1234567890.1234, E'\\\\xCAFEBABE')".into(),
            ],
            cancel.clone(),
        )
        .await
        .expect("pg seed");

    let res = session
        .execute_statement(
            "SELECT id, note, amount FROM pg_test",
            cancel.clone(),
            FetchLimits::default(),
        )
        .await
        .expect("pg query");
    assert_eq!(res[0].rows[0][0], DbValue::Int64("9007199254740999".into()));
    assert_eq!(res[0].rows[0][1], DbValue::Text("Tiếng Việt 🇻🇳".into()));

    // U-01: Verify streaming row limit does not collect entire result set
    let limited = session
        .execute_statement(
            "SELECT generate_series(1, 100000) AS n",
            cancel.clone(),
            FetchLimits {
                max_rows: Some(500),
                ..Default::default()
            },
        )
        .await
        .expect("pg streaming limit");
    assert_eq!(limited[0].rows.len(), 500);
    assert!(limited[0].has_more);

    // Verify server-side query cancellation via `tokio_postgres::CancelToken`
    let slow_cancel = CancellationToken::new();
    let trigger = slow_cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        trigger.cancel();
    });
    let cancelled_res = session
        .execute_statement("SELECT pg_sleep(10)", slow_cancel, FetchLimits::default())
        .await;
    assert!(cancelled_res.is_err());
}

#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn mysql_driver_integration() {
    let container = mysql::Mysql::default().start().await.unwrap();
    let port = container.get_host_port_ipv4(3306).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::MySql);
    cfg.port = Some(port);
    cfg.username = Some("root".into());
    cfg.password = Some("".into());
    cfg.database = Some("test".into());

    let session = MySqlDriver.connect(&cfg).await.expect("connect mysql");
    let cancel = CancellationToken::new();

    session
        .execute_transaction(
            &[
                "CREATE TABLE IF NOT EXISTS my_items (id BIGINT PRIMARY KEY, title VARCHAR(100))"
                    .into(),
                "INSERT INTO my_items VALUES (1, 'Hello MySQL')".into(),
            ],
            cancel.clone(),
        )
        .await
        .expect("mysql seed");

    let res = session
        .execute_statement(
            "SELECT id, title FROM my_items",
            cancel,
            FetchLimits::default(),
        )
        .await
        .expect("mysql select");
    assert_eq!(res[0].rows.len(), 1);
}

#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn mssql_driver_integration() {
    let container = mssql_server::MssqlServer::default()
        .with_accept_eula()
        .start()
        .await
        .unwrap();
    let port = container.get_host_port_ipv4(1433).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::Mssql);
    cfg.port = Some(port);
    cfg.username = Some("sa".into());
    cfg.password = Some("yourStrong(!)Password".into());
    cfg.database = Some("master".into());
    cfg.ssl.mode = SslMode::Require;
    cfg.ssl.accept_invalid_certs = true;

    let session = MssqlDriver.connect(&cfg).await.expect("connect mssql");
    let res = session
        .execute_statement(
            "SELECT 1 AS ok",
            CancellationToken::new(),
            FetchLimits::default(),
        )
        .await
        .expect("mssql select");
    assert_eq!(res[0].rows.len(), 1);
}

#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn redis_driver_tree_and_crud() {
    let container = redis::Redis::default().start().await.unwrap();
    let port = container.get_host_port_ipv4(6379).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::Redis);
    cfg.port = Some(port);

    let session = RedisDriver.connect(&cfg).await.expect("connect redis");
    session
        .redis_set_key(
            "app:users:1",
            &RedisValuePayload::String("Alice".into()),
            Some(60),
        )
        .await
        .unwrap();
    session
        .redis_set_key(
            "app:users:2",
            &RedisValuePayload::Hash(vec![("role".into(), "admin".into())]),
            None,
        )
        .await
        .unwrap();

    let keys = session.redis_scan_keys("app:*", 100).await.unwrap();
    assert_eq!(keys.len(), 2);
    let tree = build_redis_key_tree(&keys, ':');
    assert_eq!(tree[0].segment, "app");
    assert_eq!(tree[0].key_count, 2);

    let detail = session.redis_get_key("app:users:1").await.unwrap();
    assert!(detail.info.ttl > 0);
    assert!(detail.read_only_reason.is_none());

    // Large collections are read partially and flagged read-only, so saving
    // from the UI can never drop the members that were not loaded.
    let big: Vec<String> = (0..1_500).map(|i| format!("m{i}")).collect();
    session
        .redis_set_key("app:big", &RedisValuePayload::Set(big), None)
        .await
        .unwrap();
    let detail = session.redis_get_key("app:big").await.unwrap();
    assert_eq!(detail.info.size, Some(1_500));
    assert!(detail.read_only_reason.is_some());
    match detail.value {
        RedisValuePayload::Set(items) => assert!(items.len() <= 1_000),
        other => panic!("unexpected payload {other:?}"),
    }

    let zset = vec![("a".to_string(), 1.0), ("b".to_string(), 2.5)];
    session
        .redis_set_key("app:z", &RedisValuePayload::ZSet(zset.clone()), Some(-1))
        .await
        .unwrap();
    match session.redis_get_key("app:z").await.unwrap().value {
        RedisValuePayload::ZSet(items) => assert_eq!(items, zset),
        other => panic!("unexpected payload {other:?}"),
    }
}

#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn mongo_driver_documents_crud() {
    let container = mongo::Mongo::default().start().await.unwrap();
    let port = container.get_host_port_ipv4(27017).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::MongoDb);
    cfg.port = Some(port);
    cfg.database = Some("testdb".into());

    let session = MongoDriver.connect(&cfg).await.expect("connect mongo");
    session
        .mongo_insert_document("testdb", "events", r#"{"kind": "deploy", "ok": true}"#)
        .await
        .expect("insert doc");

    let page = session
        .mongo_find_documents(&MongoQueryRequest {
            database: "testdb".into(),
            collection: "events".into(),
            filter_json: Some(r#"{"kind": "deploy"}"#.into()),
            sort_json: None,
            limit: 10,
            skip: 0,
            with_count: true,
            preview: false,
        })
        .await
        .expect("find docs");
    assert_eq!(page.documents.len(), 1);

    // Every database is listed, with the configured one flagged as default.
    let dbs = session.list_databases().await.expect("list databases");
    assert!(dbs.iter().any(|d| d.name == "testdb" && d.is_default));
    assert!(dbs.iter().any(|d| d.name == "admin"));

    // The UI edits/deletes by the `_id` it was shown (`{"$oid": …}`): that must
    // match the stored ObjectId, not a literal `$oid` sub-document.
    let shown: serde_json::Value = serde_json::from_str(&page.documents[0]).unwrap();
    let id_filter = serde_json::json!({ "_id": shown["_id"] }).to_string();
    let modified = session
        .mongo_replace_document(
            "testdb",
            "events",
            &id_filter,
            r#"{"kind": "deploy", "ok": false, "n": 5}"#,
        )
        .await
        .expect("replace doc");
    assert_eq!(modified, 1);
    let deleted = session
        .mongo_delete_document("testdb", "events", &id_filter)
        .await
        .expect("delete doc");
    assert_eq!(deleted, 1);
}

/// Oracle: manual-commit semantics, paging past the prefetch window, PL/SQL and
/// implicit commit on DDL.
#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn oracle_driver_transactions_and_paging() {
    use plc_db_core::{CountMode, TableDataRequest};

    let container = GenericImage::new("gvenzl/oracle-free", "23-slim-faststart")
        .with_exposed_port(1521.tcp())
        .with_wait_for(WaitFor::message_on_stdout("DATABASE IS READY TO USE!"))
        .with_env_var("ORACLE_PASSWORD", "sys_pw")
        .with_env_var("APP_USER", "plc")
        .with_env_var("APP_USER_PASSWORD", "plc_pw")
        .with_startup_timeout(std::time::Duration::from_secs(300))
        .start()
        .await
        .unwrap();
    let port = container.get_host_port_ipv4(1521).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::Oracle);
    cfg.port = Some(port);
    cfg.username = Some("plc".into());
    cfg.password = Some("plc_pw".into());
    cfg.database = Some("FREEPDB1".into());

    let run = |sql: &'static str| {
        let cfg = cfg.clone();
        async move {
            let s = OracleDriver.connect(&cfg).await.expect("connect oracle");
            s.execute_statement(sql, CancellationToken::new(), FetchLimits::default())
                .await
                .expect(sql)
        }
    };

    let session = OracleDriver.connect(&cfg).await.expect("connect oracle");
    let exec = |sql: &'static str| {
        let session = session.clone();
        async move {
            session
                .execute_statement(sql, CancellationToken::new(), FetchLimits::default())
                .await
                .unwrap_or_else(|e| panic!("{sql}: {e}"))
        }
    };

    // DDL + PL/SQL bulk insert (2 500 rows > 100-row prefetch window)
    exec("CREATE TABLE items (id NUMBER PRIMARY KEY, name VARCHAR2(50), created DATE)").await;
    assert!(
        !session.transaction_state().pending,
        "DDL commits implicitly"
    );
    exec(
        "BEGIN FOR i IN 1..2500 LOOP INSERT INTO items VALUES (i, 'item ' || i, SYSDATE); END LOOP; END;",
    )
    .await;
    let st = session.transaction_state();
    assert!(
        st.manual && st.pending,
        "PL/SQL DML leaves the transaction pending"
    );

    // Uncommitted rows are invisible to another session
    let other = run("SELECT COUNT(*) FROM items").await;
    assert_eq!(other[0].rows[0][0], DbValue::int64(0));
    session.commit().await.expect("commit");
    assert!(!session.transaction_state().pending);
    let other = run("SELECT COUNT(*) FROM items").await;
    assert_eq!(other[0].rows[0][0], DbValue::int64(2500));

    // Rollback discards pending DML
    exec("DELETE FROM items WHERE id > 100").await;
    assert!(session.transaction_state().pending);
    session.rollback().await.expect("rollback");
    let all = exec("SELECT COUNT(*) FROM items").await;
    assert_eq!(all[0].rows[0][0], DbValue::int64(2500));

    // Large fetch crosses several fetch_more batches; cap reports has_more
    let big = session
        .execute_statement(
            "SELECT * FROM items ORDER BY id",
            CancellationToken::new(),
            FetchLimits {
                max_rows: Some(2300),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(big[0].rows.len(), 2300);
    assert!(big[0].has_more);

    // Grid page: PK annotated, sentinel trimmed, ISO dates
    let page = session
        .query_table_page(
            &TableDataRequest {
                schema: None,
                table: "ITEMS".into(),
                limit: 200,
                offset: 400,
                sorts: vec![],
                filters: vec![],
                include_total_count: false,
                count_mode: CountMode::None,
                keyset_cursor: None,
            },
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(page.rows.len(), 200);
    assert!(page.has_more);
    assert!(page
        .columns
        .iter()
        .any(|c| c.name == "ID" && c.is_primary_key));

    // Grid changeset joins the pending transaction
    let n = session
        .execute_transaction(
            &["UPDATE \"ITEMS\" SET \"NAME\" = 'changed' WHERE \"ID\" = 1".into()],
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(n, 1);
    assert_eq!(session.transaction_state().pending_statements, 1);
    session.rollback().await.unwrap();

    // Many distinct statements trigger a transparent reconnect (no ORA-01000)
    for i in 0..260 {
        let sql = format!("SELECT {i} AS n FROM dual");
        session
            .execute_statement(&sql, CancellationToken::new(), FetchLimits::default())
            .await
            .unwrap_or_else(|e| panic!("statement {i}: {e}"));
    }
}

/// Oracle before 20c (TTC field version < 14) omits two fields from the error
/// block that ends every call. oracle-rs 0.1.7 read them anyway and failed with
/// `invalid length indicator` on the first statement (see
/// vendor/oracle-rs/PATCHES.md). XE 18c is the oldest free image.
#[tokio::test]
#[ignore = "requires Docker daemon"]
async fn oracle_driver_pre_20c_server() {
    let container = GenericImage::new("gvenzl/oracle-xe", "18-slim-faststart")
        .with_exposed_port(1521.tcp())
        .with_wait_for(WaitFor::message_on_stdout("DATABASE IS READY TO USE!"))
        .with_env_var("ORACLE_PASSWORD", "sys_pw")
        .with_env_var("APP_USER", "plc")
        .with_env_var("APP_USER_PASSWORD", "plc_pw")
        .with_startup_timeout(std::time::Duration::from_secs(300))
        .start()
        .await
        .unwrap();
    let port = container.get_host_port_ipv4(1521).await.unwrap();

    let mut cfg = make_test_config(DatabaseEngine::Oracle);
    cfg.port = Some(port);
    cfg.username = Some("plc".into());
    cfg.password = Some("plc_pw".into());
    cfg.database = Some("XEPDB1".into());

    // connect runs ALTER SESSION + a SELECT: both failed before the fix.
    let session = OracleDriver
        .connect(&cfg)
        .await
        .expect("connect oracle 18c");
    let exec = |sql: &'static str| {
        let session = session.clone();
        async move {
            session
                .execute_statement(sql, CancellationToken::new(), FetchLimits::default())
                .await
                .unwrap_or_else(|e| panic!("{sql}: {e}"))
        }
    };

    exec("CREATE TABLE t18 (id NUMBER PRIMARY KEY, name VARCHAR2(20))").await;
    exec("INSERT INTO t18 VALUES (1, 'one')").await;
    exec("BEGIN INSERT INTO t18 VALUES (2, 'two'); END;").await;
    session.commit().await.expect("commit");
    let rows = exec("SELECT id, name FROM t18 ORDER BY id").await;
    assert_eq!(rows[0].rows.len(), 2);
    assert_eq!(rows[0].rows[1][1], DbValue::Text("two".into()));

    // A server error must still surface its message, not a parse failure.
    let err = session
        .execute_statement(
            "SELECT * FROM no_such_table",
            CancellationToken::new(),
            FetchLimits::default(),
        )
        .await
        .expect_err("missing table");
    assert!(err.to_string().contains("ORA-00942"), "{err}");
}
