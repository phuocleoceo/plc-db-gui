use super::guard::{ensure_destructive_allowed, ensure_writable};
use crate::state::AppState;
use plc_db_core::{CreateTableSpec, ErrorPayload, TableAlterOp, TableAlterSpec};
use plc_db_sql::{
    build_alter_table_sql, build_create_database_sql, build_create_schema_sql,
    build_create_table_sql, build_drop_database_sql, build_drop_schema_sql, build_drop_table_sql,
    build_drop_view_sql, build_duplicate_table_sql, build_sqlite_recreate_table_sql,
    build_truncate_sql, SqlDialect,
};
use tauri::State;
use tokio_util::sync::CancellationToken;

#[tauri::command]
#[specta::specta]
pub async fn preview_create_table(
    state: State<'_, AppState>,
    session_id: String,
    spec: CreateTableSpec,
) -> Result<Vec<String>, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    Ok(build_create_table_sql(&spec, dialect))
}

#[tauri::command]
#[specta::specta]
pub async fn preview_alter_table(
    state: State<'_, AppState>,
    session_id: String,
    spec: TableAlterSpec,
) -> Result<Vec<String>, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    let needs_sqlite_recreate = dialect == SqlDialect::Sqlite
        && spec.operations.iter().any(|op| {
            matches!(
                op,
                TableAlterOp::AlterColumn { .. }
                    | TableAlterOp::SetPrimaryKey { .. }
                    | TableAlterOp::DropPrimaryKey { .. }
            )
        });
    if needs_sqlite_recreate {
        let current = session
            .get_table_structure(spec.schema.as_deref(), &spec.table)
            .await
            .map_err(ErrorPayload::from)?;
        return Ok(build_sqlite_recreate_table_sql(&current, &spec.operations));
    }
    Ok(build_alter_table_sql(&spec, dialect))
}

#[tauri::command]
#[specta::specta]
pub async fn apply_ddl_statements(
    state: State<'_, AppState>,
    session_id: String,
    statements: Vec<String>,
    confirmed_prod: Option<bool>,
) -> Result<u64, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Applying DDL statements on a Production connection requires confirmation.",
    )
    .await?;
    let filtered: Vec<String> = statements
        .into_iter()
        .map(|s| s.trim().trim_end_matches(';').to_string())
        .filter(|s| !s.is_empty() && !s.starts_with("--"))
        .collect();
    let preview = filtered.join(";\n");
    // P2-05: SQLite ignores `PRAGMA foreign_keys = OFF/ON` inside a transaction.
    // Execute leading/trailing foreign_keys PRAGMAs outside `execute_transaction`
    // and always restore `PRAGMA foreign_keys = ON` even on failure.
    let res = if session.engine() == plc_db_core::DatabaseEngine::Sqlite
        && filtered
            .first()
            .is_some_and(|s| s.eq_ignore_ascii_case("PRAGMA foreign_keys = OFF"))
    {
        let mut inner = filtered.clone();
        inner.remove(0);
        let restore_fk = inner
            .last()
            .is_some_and(|s| s.eq_ignore_ascii_case("PRAGMA foreign_keys = ON"));
        if restore_fk {
            inner.pop();
        }
        let _ = session
            .execute_statement(
                "PRAGMA foreign_keys = OFF",
                CancellationToken::new(),
                Default::default(),
            )
            .await?;
        let tx_res = session
            .execute_transaction(&inner, CancellationToken::new())
            .await;
        if restore_fk {
            let _ = session
                .execute_statement(
                    "PRAGMA foreign_keys = ON",
                    CancellationToken::new(),
                    Default::default(),
                )
                .await;
        }
        tx_res
    } else {
        session
            .execute_transaction(&filtered, CancellationToken::new())
            .await
    };
    if res.is_ok() {
        state.invalidate_schema_cache(&session_id).await;
    }
    state
        .record_audit_action(
            &session_id,
            "apply_ddl",
            format!("Applied {} DDL statement(s)", filtered.len()),
            preview,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn truncate_table(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
    confirmed_prod: Option<bool>,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Truncating a table on a Production connection requires confirmation.",
    )
    .await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_truncate_sql(schema.as_deref(), &table, dialect);
    let res = session
        .execute_transaction(std::slice::from_ref(&sql), CancellationToken::new())
        .await
        .map(|_| ());
    state
        .record_audit_action(
            &session_id,
            "truncate_table",
            format!("Truncate table {table}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_table(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
    confirmed_prod: Option<bool>,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Dropping a table on a Production connection requires confirmation.",
    )
    .await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_table_sql(schema.as_deref(), &table, dialect);
    let res = session
        .execute_transaction(std::slice::from_ref(&sql), CancellationToken::new())
        .await
        .map(|_| ());
    if res.is_ok() {
        state.invalidate_schema_cache(&session_id).await;
    }
    state
        .record_audit_action(
            &session_id,
            "drop_table",
            format!("Drop table {table}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_view(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    name: String,
    materialized: bool,
    confirmed_prod: Option<bool>,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Dropping a view on a Production connection requires confirmation.",
    )
    .await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_view_sql(schema.as_deref(), &name, materialized, dialect);
    let res = session
        .execute_transaction(std::slice::from_ref(&sql), CancellationToken::new())
        .await
        .map(|_| ());
    if res.is_ok() {
        state.invalidate_schema_cache(&session_id).await;
    }
    state
        .record_audit_action(
            &session_id,
            "drop_view",
            format!("Drop view {name}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn create_schema(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_create_schema_sql(&name, dialect);
    let res = session
        .execute_transaction(std::slice::from_ref(&sql), CancellationToken::new())
        .await
        .map(|_| ());
    if res.is_ok() {
        state.invalidate_schema_cache(&session_id).await;
    }
    state
        .record_audit_action(
            &session_id,
            "create_schema",
            format!("Create schema {name}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_schema(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
    confirmed_prod: Option<bool>,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Dropping a schema on a Production connection requires confirmation.",
    )
    .await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_schema_sql(&name, dialect);
    let res = session
        .execute_transaction(std::slice::from_ref(&sql), CancellationToken::new())
        .await
        .map(|_| ());
    if res.is_ok() {
        state.invalidate_schema_cache(&session_id).await;
    }
    state
        .record_audit_action(
            &session_id,
            "drop_schema",
            format!("Drop schema {name}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn create_database(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_create_database_sql(&name, dialect);
    let res = session
        .execute_statement(&sql, CancellationToken::new(), Default::default())
        .await
        .map(|_| ());
    state
        .record_audit_action(
            &session_id,
            "create_database",
            format!("Create database {name}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_database(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
    confirmed_prod: Option<bool>,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Dropping a database on a Production connection requires confirmation.",
    )
    .await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_database_sql(&name, dialect);
    let res = session
        .execute_statement(&sql, CancellationToken::new(), Default::default())
        .await
        .map(|_| ());
    state
        .record_audit_action(
            &session_id,
            "drop_database",
            format!("Drop database {name}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn duplicate_table(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    source_table: String,
    target_table: String,
    include_data: bool,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_duplicate_table_sql(
        schema.as_deref(),
        &source_table,
        &target_table,
        include_data,
        dialect,
    );
    let res = session
        .execute_transaction(std::slice::from_ref(&sql), CancellationToken::new())
        .await
        .map(|_| ());
    if res.is_ok() {
        state.invalidate_schema_cache(&session_id).await;
    }
    state
        .record_audit_action(
            &session_id,
            "duplicate_table",
            format!("Duplicate {source_table} -> {target_table}"),
            sql,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}
