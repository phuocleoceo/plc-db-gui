use crate::state::AppState;
use plc_db_core::{
    ChangesetCommitResult, ChangesetPreview, DbError, ErrorPayload, TableChangeSet,
};
use plc_db_sql::{build_changeset_preview, SqlDialect};
use std::time::Instant;
use tauri::State;
use tokio_util::sync::CancellationToken;

#[tauri::command]
#[specta::specta]
pub async fn preview_changeset(
    state: State<'_, AppState>,
    session_id: String,
    changeset: TableChangeSet,
) -> Result<ChangesetPreview, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    build_changeset_preview(&changeset, dialect).map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn commit_changeset(
    state: State<'_, AppState>,
    session_id: String,
    changeset: TableChangeSet,
) -> Result<ChangesetCommitResult, ErrorPayload> {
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
    let preview = build_changeset_preview(&changeset, dialect).map_err(ErrorPayload::from)?;
    if preview.statements.is_empty() {
        return Ok(ChangesetCommitResult {
            statements_executed: 0,
            total_rows_affected: 0,
            elapsed_ms: 0,
        });
    }

    let start = Instant::now();
    let total_rows_affected = session
        .execute_transaction(&preview.statements, CancellationToken::new())
        .await
        .map_err(ErrorPayload::from)?;

    Ok(ChangesetCommitResult {
        statements_executed: preview.statements.len() as u32,
        total_rows_affected,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}
