use super::guard::ensure_writable;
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
) -> Result<u64, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let filtered: Vec<String> = statements
        .into_iter()
        .map(|s| s.trim().trim_end_matches(';').to_string())
        .filter(|s| !s.is_empty() && !s.starts_with("--"))
        .collect();
    session
        .execute_transaction(&filtered, CancellationToken::new())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn truncate_table(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_truncate_sql(schema.as_deref(), &table, dialect);
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_table(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_table_sql(schema.as_deref(), &table, dialect);
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_view(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    name: String,
    materialized: bool,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_writable(&state, &session_id).await?;
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_view_sql(schema.as_deref(), &name, materialized, dialect);
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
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
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_schema(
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
    let sql = build_drop_schema_sql(&name, dialect);
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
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
    session
        .execute_statement(&sql, CancellationToken::new(), Default::default())
        .await
        .map(|_| ())
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn drop_database(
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
    let sql = build_drop_database_sql(&name, dialect);
    session
        .execute_statement(&sql, CancellationToken::new(), Default::default())
        .await
        .map(|_| ())
        .map_err(Into::into)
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
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
}
