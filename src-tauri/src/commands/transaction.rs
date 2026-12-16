//! Manual transaction control for engines that do not auto-commit (Oracle).

use crate::state::AppState;
use plc_db_core::{DbError, ErrorPayload, TransactionState};
use tauri::State;

#[tauri::command]
#[specta::specta]
pub async fn get_transaction_state(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<TransactionState, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    Ok(session.transaction_state())
}

#[tauri::command]
#[specta::specta]
pub async fn commit_transaction(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<TransactionState, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
        && session.transaction_state().pending
    {
        return Err(DbError::ReadOnly.into());
    }
    session.commit().await.map_err(ErrorPayload::from)?;
    Ok(session.transaction_state())
}

#[tauri::command]
#[specta::specta]
pub async fn rollback_transaction(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<TransactionState, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session.rollback().await.map_err(ErrorPayload::from)?;
    Ok(session.transaction_state())
}
