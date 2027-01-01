use crate::state::{blocking, AppState};
use chrono::Utc;
use plc_db_core::{ErrorPayload, QueryHistoryEntry, SavedScript};
use plc_db_storage::{AuditLogRecord, SavedDiagramData, WorkspaceTabDraft};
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

#[tauri::command]
#[specta::specta]
pub async fn list_audit_logs(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Vec<AuditLogRecord>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    let cap = limit.unwrap_or(500);
    blocking(move || store.list_audit_logs(cap))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn record_audit_log(
    state: State<'_, AppState>,
    mut entry: AuditLogRecord,
) -> Result<AuditLogRecord, ErrorPayload> {
    if entry.id.trim().is_empty() {
        entry.id = Uuid::new_v4().to_string();
    }
    if entry.timestamp.trim().is_empty() {
        entry.timestamp = Utc::now().to_rfc3339();
    }
    let store = Arc::clone(&state.store);
    blocking(move || store.record_audit_log(&entry).map(|()| entry))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn clear_audit_logs(state: State<'_, AppState>) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.clear_audit_logs())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_saved_diagrams(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> Result<Vec<SavedDiagramData>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.list_saved_diagrams(connection_id.as_deref()))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn save_diagram(
    state: State<'_, AppState>,
    mut diagram: SavedDiagramData,
) -> Result<SavedDiagramData, ErrorPayload> {
    if diagram.id.trim().is_empty() {
        diagram.id = Uuid::new_v4().to_string();
    }
    diagram.saved_at = Utc::now().to_rfc3339();
    let store = Arc::clone(&state.store);
    blocking(move || store.upsert_saved_diagram(&diagram).map(|()| diagram))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_saved_diagram(
    state: State<'_, AppState>,
    diagram_id: String,
) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.delete_saved_diagram(&diagram_id))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_starred_history(state: State<'_, AppState>) -> Result<Vec<String>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.list_starred_history())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn toggle_starred_history(
    state: State<'_, AppState>,
    history_id: String,
    starred: bool,
) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    let now = Utc::now().to_rfc3339();
    blocking(move || store.set_starred_history(&history_id, starred, &now))
        .await
        .map_err(Into::into)
}
