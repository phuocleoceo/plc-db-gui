use crate::state::AppState;
use plc_db_core::{DbError, ErrorPayload};
use plc_db_io::{
    export_streaming, import_streaming, preview_import_file, run_sql_file_streaming, ExportRequest,
    ImportFormat, ImportPreview, ImportRequest, IoProgressEvent, SqlFileRunRequest,
};
use tauri::ipc::Channel;
use tauri::State;

#[tauri::command]
#[specta::specta]
pub async fn export_data(
    state: State<'_, AppState>,
    request: ExportRequest,
    on_progress: Channel<IoProgressEvent>,
) -> Result<IoProgressEvent, ErrorPayload> {
    let session = state
        .get_session(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let cancel = state.register_execution(&request.job_id).await;
    let res = export_streaming(session, &request, cancel, |evt| {
        let _ = on_progress.send(evt);
    })
    .await;
    state.unregister_execution(&request.job_id).await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn preview_import(
    file_path: String,
    format: ImportFormat,
    max_rows: Option<u32>,
) -> Result<ImportPreview, ErrorPayload> {
    let limit = max_rows.unwrap_or(20) as usize;
    tokio::task::spawn_blocking(move || preview_import_file(&file_path, format, limit))
        .await
        .map_err(|e| ErrorPayload {
            code: "INTERNAL_ERROR".into(),
            message: e.to_string(),
            line: None,
            col: None,
            detail: None,
            affected_rows: None,
        })?
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn import_data(
    state: State<'_, AppState>,
    request: ImportRequest,
    on_progress: Channel<IoProgressEvent>,
) -> Result<IoProgressEvent, ErrorPayload> {
    if state
        .is_session_read_only(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let cancel = state.register_execution(&request.job_id).await;
    let res = import_streaming(session, &request, cancel, |evt| {
        let _ = on_progress.send(evt);
    })
    .await;
    state.unregister_execution(&request.job_id).await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn run_sql_file(
    state: State<'_, AppState>,
    request: SqlFileRunRequest,
    on_progress: Channel<IoProgressEvent>,
) -> Result<IoProgressEvent, ErrorPayload> {
    if state
        .is_session_read_only(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let cancel = state.register_execution(&request.job_id).await;
    let res = run_sql_file_streaming(session, &request, cancel, |evt| {
        let _ = on_progress.send(evt);
    })
    .await;
    state.unregister_execution(&request.job_id).await;
    res.map_err(Into::into)
}
