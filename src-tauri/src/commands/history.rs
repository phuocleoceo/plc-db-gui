use crate::state::{blocking, AppState};
use chrono::Utc;
use plc_db_core::{ErrorPayload, QueryHistoryEntry, SavedScript};
use plc_db_storage::WorkspaceTabDraft;
use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

#[tauri::command]
#[specta::specta]
pub async fn list_query_history(
    state: State<'_, AppState>,
    search: Option<String>,
    connection_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<QueryHistoryEntry>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    let limit = limit.unwrap_or(200);
    blocking(move || store.list_history(search.as_deref(), connection_id.as_deref(), limit))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn clear_query_history(state: State<'_, AppState>) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.clear_history())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_saved_scripts(
    state: State<'_, AppState>,
) -> Result<Vec<SavedScript>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.list_saved_scripts())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn save_script(
    state: State<'_, AppState>,
    mut script: SavedScript,
) -> Result<SavedScript, ErrorPayload> {
    let now = Utc::now().to_rfc3339();
    if script.id.trim().is_empty() {
        script.id = Uuid::new_v4().to_string();
        script.created_at = now.clone();
    }
    script.updated_at = now;
    let store = Arc::clone(&state.store);
    blocking(move || store.upsert_saved_script(&script).map(|()| script))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_saved_script(
    state: State<'_, AppState>,
    script_id: String,
) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.delete_saved_script(&script_id))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_workspace_drafts(
    state: State<'_, AppState>,
) -> Result<Vec<WorkspaceTabDraft>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.list_drafts())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn save_workspace_draft(
    state: State<'_, AppState>,
    mut draft: WorkspaceTabDraft,
) -> Result<(), ErrorPayload> {
    draft.updated_at = Utc::now().to_rfc3339();
    let store = Arc::clone(&state.store);
    blocking(move || store.upsert_draft(&draft))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_workspace_draft(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.delete_draft(&tab_id))
        .await
        .map_err(Into::into)
}
