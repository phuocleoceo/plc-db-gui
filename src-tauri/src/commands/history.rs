use crate::state::AppState;
use chrono::Utc;
use plc_db_core::{ErrorPayload, QueryHistoryEntry, SavedScript};
use plc_db_storage::WorkspaceTabDraft;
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
    state
        .store
        .list_history(
            search.as_deref(),
            connection_id.as_deref(),
            limit.unwrap_or(200),
        )
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn clear_query_history(state: State<'_, AppState>) -> Result<(), ErrorPayload> {
    state.store.clear_history().map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_saved_scripts(
    state: State<'_, AppState>,
) -> Result<Vec<SavedScript>, ErrorPayload> {
    state.store.list_saved_scripts().map_err(Into::into)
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
    state
        .store
        .upsert_saved_script(&script)
        .map_err(ErrorPayload::from)?;
    Ok(script)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_saved_script(
    state: State<'_, AppState>,
    script_id: String,
) -> Result<(), ErrorPayload> {
    state
        .store
        .delete_saved_script(&script_id)
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_workspace_drafts(
    state: State<'_, AppState>,
) -> Result<Vec<WorkspaceTabDraft>, ErrorPayload> {
    state.store.list_drafts().map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn save_workspace_draft(
    state: State<'_, AppState>,
    mut draft: WorkspaceTabDraft,
) -> Result<(), ErrorPayload> {
    draft.updated_at = Utc::now().to_rfc3339();
    state.store.upsert_draft(&draft).map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_workspace_draft(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<(), ErrorPayload> {
    state.store.delete_draft(&tab_id).map_err(Into::into)
}
