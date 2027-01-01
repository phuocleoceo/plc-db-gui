use super::guard::{check_statements, ensure_writable};
use crate::state::{blocking, AppState};
use base64::Engine as _;
use plc_db_core::{DbError, EnvironmentTag, ErrorPayload};
use plc_db_io::{
    export_schema_dump_streaming, export_streaming, import_streaming, preview_import_file,
    run_sql_file_streaming, ExportRequest, ImportFormat, ImportPreview, ImportRequest,
    IoProgressEvent, SchemaDumpRequest, SqlFileRunRequest,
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
    if let Some(sql) = &request.custom_sql {
        check_statements(&state, &request.session_id, &[sql], false).await?;
    }
    let session = state.get_session(&request.session_id).await?;
    let cancel = state
        .register_execution(&request.session_id, &request.job_id)
        .await;
    let res = export_streaming(session, &request, cancel, |evt| {
        let _ = on_progress.send(evt);
    })
    .await;
    state.unregister_execution(&request.job_id).await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn export_schema_dump(
    state: State<'_, AppState>,
    request: SchemaDumpRequest,
    on_progress: Channel<IoProgressEvent>,
) -> Result<IoProgressEvent, ErrorPayload> {
    let session = state.get_session(&request.session_id).await?;
    let cancel = state
        .register_execution(&request.session_id, &request.job_id)
        .await;
    let res = export_schema_dump_streaming(session, &request, cancel, |evt| {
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
    blocking(move || preview_import_file(&file_path, format, limit))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn import_data(
    state: State<'_, AppState>,
    request: ImportRequest,
    on_progress: Channel<IoProgressEvent>,
) -> Result<IoProgressEvent, ErrorPayload> {
    ensure_writable(&state, &request.session_id).await?;
    let session = state.open_job_session(&request.session_id).await?;
    let cancel = state
        .register_execution(&request.session_id, &request.job_id)
        .await;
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
    ensure_writable(&state, &request.session_id).await?;
    // The file is only read while it runs, so its statements cannot be checked up
    // front: on Production the user confirms the file as a whole.
    let config = state.get_session_config(&request.session_id).await?;
    if config.environment == EnvironmentTag::Prod && !request.confirm_production {
        return Err(ErrorPayload::new(
            "DANGEROUS_PROD_QUERY",
            "Running a SQL file on a Production connection needs confirmation.",
        ));
    }
    let session = state.get_session(&request.session_id).await?;
    let cancel = state
        .register_execution(&request.session_id, &request.job_id)
        .await;
    let res = run_sql_file_streaming(session, &request, cancel, |evt| {
        let _ = on_progress.send(evt);
    })
    .await;
    state.unregister_execution(&request.job_id).await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn write_export_file(
    output_path: String,
    content: String,
    is_base64: bool,
) -> Result<(), ErrorPayload> {
    blocking(move || {
        let bytes = if is_base64 {
            base64::engine::general_purpose::STANDARD
                .decode(content.trim())
                .map_err(|e| DbError::Internal(format!("Invalid base64 payload: {e}")))?
        } else {
            content.into_bytes()
        };
        std::fs::write(&output_path, bytes)
            .map_err(|e| DbError::Internal(format!("Failed to write {output_path}: {e}")))
    })
    .await
    .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn read_text_file(file_path: String) -> Result<String, ErrorPayload> {
    blocking(move || {
        std::fs::read_to_string(&file_path)
            .map_err(|e| DbError::Io(format!("Failed to read {file_path}: {e}")))
    })
    .await
    .map_err(Into::into)
}
