use super::guard::{check_statements, ensure_destructive_allowed, ensure_writable};
use crate::state::{blocking, AppState};
use base64::Engine as _;
use plc_db_core::{DbError, EnvironmentTag, ErrorPayload};
use plc_db_io::{
    export_schema_dump_streaming, export_streaming, import_streaming, preview_import_file,
    run_sql_file_streaming, ExportRequest, ImportFormat, ImportPreview, ImportRequest,
    IoProgressEvent, SchemaDumpRequest, SqlFileRunRequest,
};
use std::path::PathBuf;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

const MAX_READ_TEXT_BYTES: u64 = 20 * 1024 * 1024; // 20 MiB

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
    confirmed_prod: Option<bool>,
    on_progress: Channel<IoProgressEvent>,
) -> Result<IoProgressEvent, ErrorPayload> {
    ensure_destructive_allowed(
        &state,
        &request.session_id,
        confirmed_prod.unwrap_or(false),
        "Importing data on a Production connection requires confirmation.",
    )
    .await?;
    let session = state.open_job_session(&request.session_id).await?;
    let cancel = state
        .register_execution(&request.session_id, &request.job_id)
        .await;
    let res = import_streaming(session, &request, cancel, |evt| {
        let _ = on_progress.send(evt);
    })
    .await;
    state.unregister_execution(&request.job_id).await;
    let status = if res.is_ok() { "ok" } else { "error" };
    state
        .record_audit_action(
            &request.session_id,
            "import_data",
            format!("Import into {}", request.target_table),
            format!("import file {}", request.file_path),
            status,
        )
        .await;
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
pub async fn pick_open_file(
    app: AppHandle,
    state: State<'_, AppState>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, ErrorPayload> {
    let mut builder = app.dialog().file();
    if let (Some(name), Some(exts)) = (filter_name.as_deref(), extensions.as_ref()) {
        let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        builder = builder.add_filter(name, &ext_refs);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_file(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx
        .await
        .map_err(|e| ErrorPayload::new("DIALOG_ERROR", e.to_string()))?;
    let Some(FilePath::Path(path)) = picked else {
        return Ok(None);
    };
    if state.is_inside_data_dir(&path) {
        return Err(ErrorPayload::new(
            "FORBIDDEN_PATH",
            "Reading files inside the application vault/data directory is not allowed.",
        ));
    }
    state.approve_path(path.clone()).await;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
#[specta::specta]
pub async fn pick_save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    default_file_name: Option<String>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, ErrorPayload> {
    let mut builder = app.dialog().file();
    if let Some(ref name) = default_file_name {
        builder = builder.set_file_name(name);
    }
    if let (Some(name), Some(exts)) = (filter_name.as_deref(), extensions.as_ref()) {
        let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        builder = builder.add_filter(name, &ext_refs);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx
        .await
        .map_err(|e| ErrorPayload::new("DIALOG_ERROR", e.to_string()))?;
    let Some(FilePath::Path(path)) = picked else {
        return Ok(None);
    };
    if state.is_inside_data_dir(&path) {
        return Err(ErrorPayload::new(
            "FORBIDDEN_PATH",
            "Writing files inside the application vault/data directory is not allowed.",
        ));
    }
    state.approve_path(path.clone()).await;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
#[specta::specta]
pub async fn write_export_file(
    state: State<'_, AppState>,
    output_path: String,
    content: String,
    is_base64: bool,
) -> Result<(), ErrorPayload> {
    let path = PathBuf::from(&output_path);
    if state.is_inside_data_dir(&path) {
        return Err(ErrorPayload::new(
            "FORBIDDEN_PATH",
            "Cannot write inside application data/vault directory.",
        ));
    }
    if !state.is_path_approved(&path).await {
        return Err(ErrorPayload::new(
            "FORBIDDEN_PATH",
            "Target path was not approved via a native Save dialog.",
        ));
    }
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
pub async fn read_text_file(
    state: State<'_, AppState>,
    file_path: String,
) -> Result<String, ErrorPayload> {
    let path = PathBuf::from(&file_path);
    if state.is_inside_data_dir(&path) {
        return Err(ErrorPayload::new(
            "FORBIDDEN_PATH",
            "Cannot read inside application data/vault directory.",
        ));
    }
    if !state.is_path_approved(&path).await {
        return Err(ErrorPayload::new(
            "FORBIDDEN_PATH",
            "Source path was not approved via a native Open dialog.",
        ));
    }
    blocking(move || {
        let meta = std::fs::metadata(&file_path)
            .map_err(|e| DbError::Io(format!("Failed to stat {file_path}: {e}")))?;
        if meta.len() > MAX_READ_TEXT_BYTES {
            return Err(DbError::Io(format!(
                "File exceeds maximum allowed text size ({} MiB)",
                MAX_READ_TEXT_BYTES / (1024 * 1024)
            )));
        }
        std::fs::read_to_string(&file_path)
            .map_err(|e| DbError::Io(format!("Failed to read {file_path}: {e}")))
    })
    .await
    .map_err(Into::into)
}
