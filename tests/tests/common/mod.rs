//! What every SQL driver must do the same way, checked against whichever server the
//! calling test provides.

use plc_db_core::{
    CheckedStatement, ConnectionConfig, DatabaseEngine, DbDriver, DbError, DbSession, FetchLimits,
};
use plc_db_io::{
    export_streaming, import_streaming, run_sql_file_streaming, ExportFormat, ExportRequest,
    ImportColumnMapping, ImportFormat, ImportRequest, IoJobStatus, SqlFileRunRequest,
};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

async fn run(session: &Arc<dyn DbSession>, sql: &str) {
    session
        .execute_statement(sql, CancellationToken::new(), FetchLimits::default())
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
}

async fn count(session: &Arc<dyn DbSession>, table: &str) -> String {
    let sql = format!("SELECT COUNT(*) FROM {table}");
    let results = session
        .execute_statement(&sql, CancellationToken::new(), FetchLimits::default())
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
    results[0].rows[0][0].to_display_string()
}

fn import(path: &Path, truncate: bool, use_transaction: bool) -> ImportRequest {
    ImportRequest {
        job_id: "import".into(),
        session_id: "s".into(),
        file_path: path.to_string_lossy().into_owned(),
        format: ImportFormat::Csv,
        schema: None,
        target_table: "plc_items".into(),
        mappings: ["id", "note"]
            .map(|c| ImportColumnMapping {
                source_column: c.into(),
                target_column: c.into(),
                skip: false,
            })
            .into(),
        batch_size: 100,
        truncate_before_import: truncate,
        use_transaction,
        delimiter: None,
        encoding: None,
        treat_empty_as_null: true,
        conflict_columns: vec![],
    }
}

fn csv_rows(ids: impl Iterator<Item = u32>) -> String {
    ids.fold("id,note\n".to_string(), |acc, id| {
        format!("{acc}{id},\"it's row {id} \\ é\"\n")
    })
}

/// Runs all checks. Creates and drops the tables `plc_items` and `plc_nokey`.
pub async fn check_sql_driver(driver: &dyn DbDriver, cfg: &ConnectionConfig) {
    let session = driver.connect(cfg).await.expect("connect");
    let dir = tempfile::tempdir().unwrap();
    run(
        &session,
        "CREATE TABLE plc_items (id INTEGER NOT NULL PRIMARY KEY, note VARCHAR(100))",
    )
    .await;
    run(
        &session,
        "CREATE TABLE plc_nokey (id INTEGER, note VARCHAR(100))",
    )
    .await;

    imports_are_all_or_nothing(&session, dir.path()).await;
    exports_are_complete(&session, dir.path()).await;
    open_transactions_survive_a_failed_save(&session, cfg.engine).await;
    scripts_keep_statements_that_span_chunks(&session, dir.path()).await;
    cancelling_leaves_the_session_usable(&session, cfg.engine).await;

    // `:memory:` is a different database for every connection.
    if cfg.file_path.as_deref() != Some(":memory:") {
        let mut cfg = cfg.clone();
        cfg.read_only = true;
        let reader = driver.connect(&cfg).await.expect("connect read-only");
        assert_eq!(count(&reader, "plc_items").await, "1000");
        let saved = reader
            .execute_checked_transaction(
                &[CheckedStatement::unchecked("DELETE FROM plc_items")],
                CancellationToken::new(),
            )
            .await;
        assert!(matches!(saved, Err(DbError::ReadOnly)), "{saved:?}");
        assert_eq!(count(&session, "plc_items").await, "1000");
    }
    run(&session, "DROP TABLE plc_items").await;
    run(&session, "DROP TABLE plc_nokey").await;
}

async fn imports_are_all_or_nothing(session: &Arc<dyn DbSession>, dir: &Path) {
    let (good, bad) = (dir.join("good.csv"), dir.join("bad.csv"));
    std::fs::write(&good, csv_rows(1..=1000)).unwrap();
    // The duplicate key is in the last batch, after others went in.
    std::fs::write(&bad, csv_rows((2001..=2350).chain([2001]))).unwrap();
    let cancel = CancellationToken::new;

    let done = import_streaming(
        Arc::clone(session),
        &import(&good, false, true),
        cancel(),
        |_| {},
    )
    .await
    .expect("import");
    assert_eq!(done.rows_processed, 1000);
    assert_eq!(count(session, "plc_items").await, "1000");

    // Neither the new rows nor the emptying of the table remain.
    let failed = import_streaming(
        Arc::clone(session),
        &import(&bad, true, true),
        cancel(),
        |_| {},
    )
    .await;
    assert!(failed.is_err());
    assert_eq!(count(session, "plc_items").await, "1000");

    // Batch by batch, what went in before the error stays.
    let failed = import_streaming(
        Arc::clone(session),
        &import(&bad, false, false),
        cancel(),
        |_| {},
    )
    .await;
    assert!(failed.is_err());
    assert_eq!(count(session, "plc_items").await, "1300");
    run(session, "DELETE FROM plc_items WHERE id > 1000").await;

    let stop = cancel();
    stop.cancel();
    let cancelled = import_streaming(
        Arc::clone(session),
        &import(&good, true, true),
        stop,
        |_| {},
    )
    .await
    .expect("a cancelled import is not an error");
    assert_eq!(cancelled.status, IoJobStatus::Cancelled);
    assert_eq!(count(session, "plc_items").await, "1000");
}

async fn exports_are_complete(session: &Arc<dyn DbSession>, dir: &Path) {
    run(
        session,
        "INSERT INTO plc_nokey SELECT id, note FROM plc_items",
    )
    .await;
    let cases = [
        (Some("plc_items"), None),
        (Some("plc_nokey"), None),
        (None, Some("SELECT id, note FROM plc_items")),
        (None, Some("SELECT id, note FROM plc_items WHERE id < 0")),
    ];
    for (table, sql) in cases {
        let path = dir.join("out.csv");
        let request = ExportRequest {
            job_id: "export".into(),
            session_id: "s".into(),
            format: ExportFormat::Csv,
            output_path: path.to_string_lossy().into_owned(),
            schema: None,
            table: table.map(Into::into),
            custom_sql: sql.map(Into::into),
            batch_size: 300,
            include_headers: true,
            include_ddl: false,
        };
        let done = export_streaming(
            Arc::clone(session),
            &request,
            CancellationToken::new(),
            |_| {},
        )
        .await
        .unwrap_or_else(|e| panic!("{table:?} {sql:?}: {e}"));
        let expected = if sql.is_some_and(|s| s.contains("< 0")) {
            0
        } else {
            1000
        };
        assert_eq!(done.rows_processed, expected, "{table:?} {sql:?}");

        let mut reader = csv::Reader::from_path(&path).unwrap();
        assert_eq!(reader.headers().unwrap(), vec!["id", "note"]);
        let mut rows: Vec<(u32, String)> = reader.deserialize().map(Result::unwrap).collect();
        rows.sort();
        rows.dedup();
        assert_eq!(rows.len() as u64, expected);
        if let Some((id, note)) = rows.last() {
            assert_eq!((*id, note.as_str()), (1000, "it's row 1000 \\ é"));
        }
    }
    run(session, "DELETE FROM plc_nokey").await;
}

async fn open_transactions_survive_a_failed_save(
    session: &Arc<dyn DbSession>,
    engine: DatabaseEngine,
) {
    run(
        session,
        match engine {
            DatabaseEngine::Mssql => "BEGIN TRANSACTION",
            _ => "BEGIN",
        },
    )
    .await;
    run(session, "INSERT INTO plc_nokey VALUES (1, 'mine')").await;

    let mut wrong = CheckedStatement::unchecked("UPDATE plc_items SET note = 'x' WHERE id = 1");
    wrong.expected_rows = Some(2);
    let first = CheckedStatement::unchecked("INSERT INTO plc_nokey VALUES (2, 'batch')");
    let saved = session
        .execute_checked_transaction(&[first.clone(), wrong], CancellationToken::new())
        .await;
    assert!(matches!(saved, Err(DbError::AffectedRowsMismatch { .. })));
    assert_eq!(
        count(session, "plc_nokey").await,
        "1",
        "only the batch is undone"
    );

    session
        .execute_checked_transaction(&[first], CancellationToken::new())
        .await
        .expect("save inside the open transaction");
    assert_eq!(count(session, "plc_nokey").await, "2");
    assert!(
        session.begin_transaction().await.is_err(),
        "a job must not take over the user's transaction"
    );
    run(session, "ROLLBACK").await;
    assert_eq!(count(session, "plc_nokey").await, "0", "still the user's");
}

async fn scripts_keep_statements_that_span_chunks(session: &Arc<dyn DbSession>, dir: &Path) {
    let path = dir.join("script.sql");
    let mut script = String::from("INSERT INTO plc_nokey VALUES\n");
    for i in 0..3000 {
        let end = if i == 2999 { ";" } else { "," };
        script.push_str(&format!("({i}, 'a;b\n-- not a comment')"));
        script.push_str(end);
        script.push('\n');
        if i % 900 == 899 && i != 2999 {
            // SQL Server takes at most 1000 rows per statement.
            script.truncate(script.trim_end().len() - 1);
            script.push_str(";\nINSERT INTO plc_nokey VALUES\n");
        }
    }
    std::fs::write(&path, script).unwrap();
    let done = run_sql_file_streaming(
        Arc::clone(session),
        &SqlFileRunRequest {
            job_id: "script".into(),
            session_id: "s".into(),
            file_path: path.to_string_lossy().into_owned(),
            stop_on_error: true,
            confirm_production: false,
        },
        CancellationToken::new(),
        |_| {},
    )
    .await
    .expect("script");
    assert_eq!(done.rows_processed, 4);
    assert_eq!(count(session, "plc_nokey").await, "3000");
}

async fn cancelling_leaves_the_session_usable(
    session: &Arc<dyn DbSession>,
    engine: DatabaseEngine,
) {
    // 27 billion combinations: none of the servers finishes this by itself.
    let slow = "SELECT COUNT(*) FROM plc_nokey a CROSS JOIN plc_nokey b CROSS JOIN plc_nokey c \
                WHERE a.id + b.id + c.id < 0";
    let cancel = CancellationToken::new();
    let trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        trigger.cancel();
    });
    let started = Instant::now();
    let result = session
        .execute_statement(slow, cancel, FetchLimits::default())
        .await;
    assert!(
        matches!(result, Err(DbError::Cancelled)),
        "{engine:?}: {result:?}"
    );
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(count(session, "plc_items").await, "1000");
}
