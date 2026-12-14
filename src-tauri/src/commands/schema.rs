use crate::state::AppState;
use plc_db_core::{CreateTableSpec, DbError, ErrorPayload, TableAlterSpec};
use plc_db_sql::{
    build_alter_table_sql, build_create_table_sql, build_drop_table_sql, build_truncate_sql,
    SqlDialect,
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
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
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
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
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
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let dialect = SqlDialect::from(session.engine());
    let sql = build_drop_table_sql(schema.as_deref(), &table, dialect);
    session
        .execute_transaction(&[sql], CancellationToken::new())
        .await
        .map(|_| ())
        .map_err(Into::into)
}
