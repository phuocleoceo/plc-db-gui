//! Docker-backed integration tests using `testcontainers` for PostgreSQL,
//! MySQL, SQL Server (MSSQL), Redis, and MongoDB.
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
    postgres::PostgresDriver,
    redis::{build_redis_key_tree, RedisDriver},
};
use plc_db_tests::make_test_config;
use testcontainers::runners::AsyncRunner;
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
        })
        .await
        .expect("find docs");
    assert_eq!(page.documents.len(), 1);
}
