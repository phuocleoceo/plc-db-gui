mod common;

use plc_db_core::{
    ColumnFilter, ColumnSort, CountMode, DatabaseEngine, DbDriver, DbError, DbValue, FetchLimits,
    RowDelete, RowInsert, RowUpdate, SortDirection, TableChangeSet, TableDataRequest,
};
use plc_db_drivers::sqlite::SqliteDriver;
use plc_db_io::{
    export_streaming, import_streaming, preview_import_file, run_sql_file_streaming, ExportFormat,
    ExportRequest, ImportColumnMapping, ImportFormat, ImportRequest, SqlFileRunRequest,
};
use plc_db_sql::{build_changeset_plan, build_changeset_preview, build_where_clause, SqlDialect};
use plc_db_storage::{EncryptedFileVault, LocalStore, SecretVault};
use plc_db_tests::make_test_config;
use std::collections::BTreeMap;
use tempfile::tempdir;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn sqlite_ddl_dml_unicode_bigint_binary_and_changeset() {
    let mut cfg = make_test_config(DatabaseEngine::Sqlite);
    cfg.file_path = Some(":memory:".into());

    let session = SqliteDriver.connect(&cfg).await.expect("connect sqlite");
    let cancel = CancellationToken::new();

    // DDL & DML with Unicode, 64-bit integer beyond JS MAX_SAFE_INTEGER, and binary BLOB
    session
        .execute_transaction(
            &[
                "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, big_num INTEGER, payload BLOB)".into(),
                "INSERT INTO users (id, name, big_num, payload) VALUES (1, 'Nguyễn Văn A 🚀', 9007199254740999, X'DEADBEEF')".into(),
                "INSERT INTO users (id, name, big_num, payload) VALUES (2, 'Bob', 42, NULL)".into(),
            ],
            cancel.clone(),
        )
        .await
        .expect("seed data");

    // Verify metadata
    let structure = session
        .get_table_structure(Some("main"), "users")
        .await
        .expect("table structure");
    assert_eq!(structure.columns.len(), 4);
    assert_eq!(
        structure.primary_key.as_ref().unwrap().columns,
        vec!["id".to_string()]
    );

    // Query with Excel-like filter & sort
    let filters = vec![ColumnFilter {
        column: "name".into(),
        expression: "~Nguyễn".into(),
    }];
    let where_sql = build_where_clause(&filters, SqlDialect::Sqlite).unwrap();
    let page = session
        .query_table_page(
            &TableDataRequest {
                schema: Some("main".into()),
                table: "users".into(),
                limit: 50,
                offset: 0,
                sorts: vec![ColumnSort {
                    column: "id".into(),
                    direction: SortDirection::Asc,
                }],
                filters,
                raw_where: None,
                include_total_count: true,
                count_mode: CountMode::Exact,
                keyset_cursor: None,
            },
            where_sql.as_deref(),
            None,
            cancel.clone(),
        )
        .await
        .expect("query page");

    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0][1], DbValue::Text("Nguyễn Văn A 🚀".into()));
    assert_eq!(page.rows[0][2], DbValue::Int64("9007199254740999".into()));

    // Changeset: Insert 1, Update 1, Delete 1 in a single transaction
    let mut upd_pk = BTreeMap::new();
    upd_pk.insert("id".into(), DbValue::int64(1));
    let mut upd_changes = BTreeMap::new();
    upd_changes.insert("name".into(), DbValue::Text("Nguyễn Văn Updated".into()));

    let mut del_pk = BTreeMap::new();
    del_pk.insert("id".into(), DbValue::int64(2));

    let mut ins_vals = BTreeMap::new();
    ins_vals.insert("id".into(), DbValue::int64(3));
    ins_vals.insert("name".into(), DbValue::Text("Charlie".into()));
    ins_vals.insert("big_num".into(), DbValue::int64(100));

    let cs = TableChangeSet {
        schema: Some("main".into()),
        table: "users".into(),
        primary_key_columns: vec!["id".into()],
        inserts: vec![RowInsert {
            client_row_id: "new-1".into(),
            values: ins_vals,
        }],
        updates: vec![RowUpdate {
            primary_key: upd_pk,
            changes: upd_changes,
            row_key: None,
            row_locator: None,
            expected_rows: None,
        }],
        deletes: vec![RowDelete {
            primary_key: del_pk,
            row_key: None,
            row_locator: None,
            expected_rows: None,
        }],
        ..Default::default()
    };

    let preview = build_changeset_preview(&cs, SqlDialect::Sqlite).expect("preview");
    assert_eq!(preview.statements.len(), 3);
    // Commit through the checked path: UPDATE / DELETE must affect exactly 1 row.
    let plan = build_changeset_plan(&cs, SqlDialect::Sqlite).expect("plan");
    let affected = session
        .execute_checked_transaction(&plan.statements, cancel.clone())
        .await
        .expect("commit changeset");
    assert_eq!(affected, 3);

    // Re-applying the same changeset: the deleted row is gone, so the DELETE
    // matches 0 rows and the whole batch is rolled back.
    let replay = session
        .execute_checked_transaction(&plan.statements, cancel.clone())
        .await;
    assert!(matches!(
        replay,
        Err(DbError::AffectedRowsMismatch {
            expected: 1,
            actual: 0,
            ..
        })
    ));

    let verify = session
        .execute_statement(
            "SELECT id, name FROM users ORDER BY id",
            cancel,
            FetchLimits::default(),
        )
        .await
        .expect("verify");
    assert_eq!(verify[0].rows.len(), 2);
    assert_eq!(
        verify[0].rows[0][1],
        DbValue::Text("Nguyễn Văn Updated".into())
    );
    assert_eq!(verify[0].rows[1][1], DbValue::Text("Charlie".into()));
}

#[tokio::test]
async fn streaming_export_import_and_sql_file_runner() {
    let dir = tempdir().expect("tempdir");
    let mut cfg = make_test_config(DatabaseEngine::Sqlite);
    cfg.file_path = Some(":memory:".into());
    let session = SqliteDriver.connect(&cfg).await.expect("connect");

    // 1. Run a streaming SQL file to seed schema + rows
    let sql_file = dir.path().join("seed.sql");
    std::fs::write(
        &sql_file,
        "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, price REAL);\n\
         INSERT INTO items VALUES (1, 'Alpha', 10.5);\n\
         INSERT INTO items VALUES (2, 'Beta', 20.0);\n\
         INSERT INTO items VALUES (3, 'Gamma', 30.25);\n",
    )
    .unwrap();

    let run_evt = run_sql_file_streaming(
        session.clone(),
        &SqlFileRunRequest {
            job_id: "job-sql".into(),
            session_id: "s1".into(),
            file_path: sql_file.to_string_lossy().into_owned(),
            stop_on_error: true,
            confirm_production: false,
        },
        CancellationToken::new(),
        |_| {},
    )
    .await
    .expect("run sql file");
    assert_eq!(run_evt.rows_processed, 4);

    // 2. Streaming Export to CSV, JSON, NDJSON, SQL, XLSX
    for (fmt, ext) in [
        (ExportFormat::Csv, "csv"),
        (ExportFormat::Json, "json"),
        (ExportFormat::Ndjson, "ndjson"),
        (ExportFormat::SqlInsert, "sql"),
        (ExportFormat::Xlsx, "xlsx"),
    ] {
        let out_path = dir.path().join(format!("items.{ext}"));
        let evt = export_streaming(
            session.clone(),
            &ExportRequest {
                job_id: format!("exp-{ext}"),
                session_id: "s1".into(),
                format: fmt,
                output_path: out_path.to_string_lossy().into_owned(),
                schema: Some("main".into()),
                table: Some("items".into()),
                custom_sql: None,
                batch_size: 2,
                include_headers: true,
                include_ddl: false,
            },
            CancellationToken::new(),
            |_| {},
        )
        .await
        .expect("export");
        assert_eq!(evt.rows_processed, 3);
        assert!(out_path.exists());
    }

    // 3. Preview & Streaming Import CSV into a second table
    session
        .execute_statement(
            "CREATE TABLE items_copy (id INTEGER, label TEXT, price REAL)",
            CancellationToken::new(),
            FetchLimits::default(),
        )
        .await
        .unwrap();
    let csv_path = dir.path().join("items.csv");
    let preview = preview_import_file(&csv_path.to_string_lossy(), ImportFormat::Csv, 20).unwrap();
    assert_eq!(preview.source_columns, vec!["id", "label", "price"]);
    assert_eq!(preview.sample_rows.len(), 3);

    let imp_evt = import_streaming(
        session.clone(),
        &ImportRequest {
            job_id: "imp-1".into(),
            session_id: "s1".into(),
            file_path: csv_path.to_string_lossy().into_owned(),
            format: ImportFormat::Csv,
            schema: Some("main".into()),
            target_table: "items_copy".into(),
            mappings: preview
                .source_columns
                .iter()
                .map(|c| ImportColumnMapping {
                    source_column: c.clone(),
                    target_column: c.clone(),
                    skip: false,
                })
                .collect(),
            batch_size: 2,
            truncate_before_import: false,
            use_transaction: true,
            delimiter: None,
            encoding: None,
            treat_empty_as_null: true,
            conflict_columns: vec![],
        },
        CancellationToken::new(),
        |_| {},
    )
    .await
    .expect("import");
    assert_eq!(imp_evt.rows_processed, 3);
}

#[test]
fn local_store_and_aes_gcm_fallback_vault() {
    let dir = tempdir().expect("tempdir");
    let store = LocalStore::open_in_dir(dir.path().to_path_buf()).expect("open store");
    let mut cfg = make_test_config(DatabaseEngine::Postgres);
    cfg.password = Some("super-secret-password".into());
    store.upsert_connection(&cfg).expect("save conn");

    // Verify plaintext password is never persisted in SQLite
    let loaded = store.get_connection(&cfg.id).unwrap().unwrap();
    assert!(loaded.password.is_none());
    assert!(loaded.has_password);

    // Verify AES-GCM encrypted file vault roundtrip
    let vault = EncryptedFileVault::new(dir.path().join("vault.json"), "master-key".into());
    vault.set_secret("k1", "s3cr3t!").unwrap();
    assert_eq!(vault.get_secret("k1").unwrap().as_deref(), Some("s3cr3t!"));
    vault.delete_secret("k1").unwrap();
    assert_eq!(vault.get_secret("k1").unwrap(), None);
}

/// The row limit only cuts what is shown: a write returning more rows than the
/// limit is still applied completely, and exactly once.
#[tokio::test]
async fn sqlite_passes_the_shared_driver_checks() {
    let mut cfg = make_test_config(DatabaseEngine::Sqlite);
    cfg.file_path = Some(":memory:".into());
    common::check_sql_driver(&SqliteDriver, &cfg).await;

    let dir = tempdir().unwrap();
    let path = dir.path().join("checks.db");
    std::fs::File::create(&path).unwrap();
    cfg.file_path = Some(path.to_string_lossy().into_owned());
    common::check_sql_driver(&SqliteDriver, &cfg).await;
}

#[tokio::test]
async fn sqlite_row_limit_does_not_cut_a_write_short() {
    let mut cfg = make_test_config(DatabaseEngine::Sqlite);
    cfg.file_path = Some(":memory:".into());
    let session = SqliteDriver.connect(&cfg).await.expect("connect sqlite");
    let cancel = CancellationToken::new();
    session
        .execute_transaction(&["CREATE TABLE log (id INTEGER)".into()], cancel.clone())
        .await
        .expect("create table");

    let inserted = session
        .execute_statement(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 800) \
             INSERT INTO log SELECT i FROM n RETURNING id",
            cancel.clone(),
            FetchLimits {
                max_rows: Some(500),
                ..Default::default()
            },
        )
        .await
        .expect("insert returning");
    assert_eq!(inserted[0].rows.len(), 500);
    assert!(inserted[0].has_more);

    let count = session
        .execute_statement("SELECT COUNT(*) FROM log", cancel, FetchLimits::default())
        .await
        .expect("count");
    assert_eq!(count[0].rows[0][0], DbValue::Int64("800".into()));
}
