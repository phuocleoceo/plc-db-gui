use crate::progress::{IoJobStatus, IoProgressEvent};
use calamine::{open_workbook_auto, Reader};
use plc_db_core::{DbError, DbResult, DbSession, DbValue};
use plc_db_sql::{build_insert_sql, SqlDialect};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ImportFormat {
    Csv,
    Json,
    Ndjson,
    Xlsx,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportColumnMapping {
    pub source_column: String,
    pub target_column: String,
    pub skip: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub source_columns: Vec<String>,
    pub sample_rows: Vec<Vec<String>>,
    pub total_file_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    pub job_id: String,
    pub session_id: String,
    pub file_path: String,
    pub format: ImportFormat,
    pub schema: Option<String>,
    pub target_table: String,
    pub mappings: Vec<ImportColumnMapping>,
    #[serde(default = "default_import_batch")]
    pub batch_size: usize,
    #[serde(default)]
    pub truncate_before_import: bool,
    #[serde(default = "default_true")]
    pub use_transaction: bool,
}

fn default_import_batch() -> usize {
    2000
}

fn default_true() -> bool {
    true
}

/// Reads the first `max_rows` (typically 20) from CSV, JSON, NDJSON, or XLSX
/// for the Import Wizard preview & column mapping screen.
pub fn preview_import_file(
    file_path: &str,
    format: ImportFormat,
    max_rows: usize,
) -> DbResult<ImportPreview> {
    let total_file_bytes = std::fs::metadata(file_path)?.len();
    let mut source_columns = Vec::new();
    let mut sample_rows = Vec::new();

    match format {
        ImportFormat::Csv => {
            let mut rdr = csv::ReaderBuilder::new()
                .has_headers(true)
                .from_path(file_path)
                .map_err(|e| DbError::Io(format!("CSV open failed: {e}")))?;
            source_columns = rdr
                .headers()
                .map_err(|e| DbError::Io(e.to_string()))?
                .iter()
                .map(ToString::to_string)
                .collect();
            for rec in rdr.records().take(max_rows) {
                let rec = rec.map_err(|e| DbError::Io(e.to_string()))?;
                sample_rows.push(rec.iter().map(ToString::to_string).collect());
            }
        }
        ImportFormat::Ndjson => {
            let file = File::open(file_path)?;
            let reader = BufReader::new(file);
            let mut objects = Vec::new();
            let mut keys = BTreeSet::new();
            for line in reader.lines().take(max_rows) {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let val: serde_json::Value = serde_json::from_str(&line)?;
                if let Some(obj) = val.as_object() {
                    for k in obj.keys() {
                        keys.insert(k.clone());
                    }
                    objects.push(obj.clone());
                }
            }
            source_columns = keys.into_iter().collect();
            for obj in objects {
                sample_rows.push(
                    source_columns
                        .iter()
                        .map(|k| json_val_to_preview(obj.get(k)))
                        .collect(),
                );
            }
        }
        ImportFormat::Json => {
            let raw = std::fs::read_to_string(file_path)?;
            let val: serde_json::Value = serde_json::from_str(&raw)?;
            let arr = val
                .as_array()
                .ok_or_else(|| DbError::Io("JSON import expects a top-level array".into()))?;
            let mut keys = BTreeSet::new();
            for item in arr.iter().take(max_rows) {
                if let Some(obj) = item.as_object() {
                    for k in obj.keys() {
                        keys.insert(k.clone());
                    }
                }
            }
            source_columns = keys.into_iter().collect();
            for item in arr.iter().take(max_rows) {
                if let Some(obj) = item.as_object() {
                    sample_rows.push(
                        source_columns
                            .iter()
                            .map(|k| json_val_to_preview(obj.get(k)))
                            .collect(),
                    );
                }
            }
        }
        ImportFormat::Xlsx => {
            let mut workbook = open_workbook_auto(file_path)
                .map_err(|e| DbError::Io(format!("XLSX open failed: {e}")))?;
            let sheet_name = workbook
                .sheet_names()
                .first()
                .cloned()
                .ok_or_else(|| DbError::Io("XLSX file has no worksheets".into()))?;
            let range = workbook
                .worksheet_range(&sheet_name)
                .map_err(|e| DbError::Io(format!("XLSX sheet error: {e}")))?;
            let mut iter = range.rows();
            if let Some(header_row) = iter.next() {
                source_columns = header_row.iter().map(ToString::to_string).collect();
            }
            for row in iter.take(max_rows) {
                sample_rows.push(row.iter().map(ToString::to_string).collect());
            }
        }
    }

    Ok(ImportPreview {
        source_columns,
        sample_rows,
        total_file_bytes,
    })
}

fn json_val_to_preview(v: Option<&serde_json::Value>) -> String {
    match v {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn json_val_to_db_value(v: Option<&serde_json::Value>) -> DbValue {
    match v {
        None | Some(serde_json::Value::Null) => DbValue::Null,
        Some(serde_json::Value::Bool(b)) => DbValue::Bool(*b),
        Some(serde_json::Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                DbValue::int64(i)
            } else if let Some(f) = n.as_f64() {
                DbValue::Float64(f)
            } else {
                DbValue::Decimal(n.to_string())
            }
        }
        Some(serde_json::Value::String(s)) => DbValue::Text(s.clone()),
        Some(other) => DbValue::Json(other.to_string()),
    }
}

/// Streams records from disk into the target database table in transactional batches.
pub async fn import_streaming<F>(
    session: Arc<dyn DbSession>,
    request: &ImportRequest,
    cancel: CancellationToken,
    mut on_progress: F,
) -> DbResult<IoProgressEvent>
where
    F: FnMut(IoProgressEvent) + Send,
{
    if session.is_read_only() {
        return Err(DbError::ReadOnly);
    }

    let start = Instant::now();
    let mut last_emit = Instant::now();
    let total_bytes = std::fs::metadata(&request.file_path)?.len();
    let dialect = SqlDialect::from(session.engine());
    let active_mappings: Vec<&ImportColumnMapping> =
        request.mappings.iter().filter(|m| !m.skip).collect();

    if active_mappings.is_empty() {
        return Err(DbError::InvalidConfig(
            "At least one mapped column is required for import".into(),
        ));
    }

    let target_cols: Vec<String> = active_mappings
        .iter()
        .map(|m| m.target_column.clone())
        .collect();

    if request.truncate_before_import {
        let trunc = plc_db_sql::build_truncate_sql(
            request.schema.as_deref(),
            &request.target_table,
            dialect,
        );
        session
            .execute_transaction(&[trunc], cancel.clone())
            .await?;
    }

    let batch_size = request.batch_size.clamp(10, 5000);
    let mut rows_processed = 0u64;
    let mut bytes_processed = 0u64;

    // Collect rows via format-specific streaming iterator
    let rows_data: Vec<Vec<DbValue>> = match request.format {
        ImportFormat::Csv => {
            let mut rdr = csv::ReaderBuilder::new()
                .has_headers(true)
                .from_path(&request.file_path)
                .map_err(|e| DbError::Io(e.to_string()))?;
            let headers: Vec<String> = rdr
                .headers()
                .map_err(|e| DbError::Io(e.to_string()))?
                .iter()
                .map(ToString::to_string)
                .collect();
            let col_indices: Vec<Option<usize>> = active_mappings
                .iter()
                .map(|m| headers.iter().position(|h| h == &m.source_column))
                .collect();

            let mut out = Vec::new();
            for rec in rdr.records() {
                let rec = rec.map_err(|e| DbError::Io(e.to_string()))?;
                let vals = col_indices
                    .iter()
                    .map(|idx| match idx.and_then(|i| rec.get(i)) {
                        None | Some("") => DbValue::Null,
                        Some(s) => DbValue::Text(s.to_string()),
                    })
                    .collect();
                out.push(vals);
            }
            out
        }
        ImportFormat::Ndjson => {
            let file = File::open(&request.file_path)?;
            let reader = BufReader::new(file);
            let mut out = Vec::new();
            for line in reader.lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let val: serde_json::Value = serde_json::from_str(&line)?;
                if let Some(obj) = val.as_object() {
                    let vals = active_mappings
                        .iter()
                        .map(|m| json_val_to_db_value(obj.get(&m.source_column)))
                        .collect();
                    out.push(vals);
                }
            }
            out
        }
        ImportFormat::Json => {
            let raw = std::fs::read_to_string(&request.file_path)?;
            let val: serde_json::Value = serde_json::from_str(&raw)?;
            let arr = val
                .as_array()
                .ok_or_else(|| DbError::Io("Expected top-level JSON array".into()))?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                if let Some(obj) = item.as_object() {
                    let vals = active_mappings
                        .iter()
                        .map(|m| json_val_to_db_value(obj.get(&m.source_column)))
                        .collect();
                    out.push(vals);
                }
            }
            out
        }
        ImportFormat::Xlsx => {
            let mut wb =
                open_workbook_auto(&request.file_path).map_err(|e| DbError::Io(e.to_string()))?;
            let sheet_name = wb
                .sheet_names()
                .first()
                .cloned()
                .ok_or_else(|| DbError::Io("XLSX has no sheets".into()))?;
            let range = wb
                .worksheet_range(&sheet_name)
                .map_err(|e| DbError::Io(e.to_string()))?;
            let mut iter = range.rows();
            let headers: Vec<String> = iter
                .next()
                .map(|r| r.iter().map(ToString::to_string).collect())
                .unwrap_or_default();
            let col_indices: Vec<Option<usize>> = active_mappings
                .iter()
                .map(|m| headers.iter().position(|h| h == &m.source_column))
                .collect();
            let mut out = Vec::new();
            for row in iter {
                let vals = col_indices
                    .iter()
                    .map(|idx| match idx.and_then(|i| row.get(i)) {
                        None => DbValue::Null,
                        Some(cell) => {
                            let s = cell.to_string();
                            if s.is_empty() {
                                DbValue::Null
                            } else {
                                DbValue::Text(s)
                            }
                        }
                    })
                    .collect();
                out.push(vals);
            }
            out
        }
    };

    // U-44: Prefer native bulk import (`COPY FROM STDIN` on Postgres, batched multi-row INSERT on MySQL/MSSQL/SQLite)
    let total_rows = rows_data.len().max(1) as u64;
    for chunk in rows_data.chunks(batch_size) {
        if cancel.is_cancelled() {
            let evt = IoProgressEvent {
                job_id: request.job_id.clone(),
                rows_processed,
                bytes_processed,
                total_bytes: Some(total_bytes),
                elapsed_ms: start.elapsed().as_millis() as u64,
                status: IoJobStatus::Cancelled,
                message: Some("Import cancelled".into()),
                error: None,
            };
            on_progress(evt.clone());
            return Ok(evt);
        }

        match session
            .bulk_import_rows(
                request.schema.as_deref(),
                &request.target_table,
                &target_cols,
                chunk,
                request.use_transaction,
                cancel.clone(),
            )
            .await
        {
            Ok(_) => {}
            Err(DbError::Unsupported { .. }) => {
                let statements: Vec<String> = chunk
                    .iter()
                    .map(|row_vals| {
                        build_insert_sql(
                            request.schema.as_deref(),
                            &request.target_table,
                            &target_cols,
                            row_vals,
                            dialect,
                        )
                    })
                    .collect();
                session
                    .execute_transaction(&statements, cancel.clone())
                    .await?;
            }
            Err(err) => {
                on_progress(IoProgressEvent {
                    job_id: request.job_id.clone(),
                    rows_processed,
                    bytes_processed,
                    total_bytes: Some(total_bytes),
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    status: IoJobStatus::Failed,
                    message: None,
                    error: Some(err.to_string()),
                });
                return Err(err);
            }
        }

        rows_processed += chunk.len() as u64;
        bytes_processed = (total_bytes * rows_processed) / total_rows;

        if last_emit.elapsed() >= Duration::from_millis(100) {
            on_progress(IoProgressEvent {
                job_id: request.job_id.clone(),
                rows_processed,
                bytes_processed,
                total_bytes: Some(total_bytes),
                elapsed_ms: start.elapsed().as_millis() as u64,
                status: IoJobStatus::Running,
                message: Some(format!("Imported {rows_processed} rows...")),
                error: None,
            });
            last_emit = Instant::now();
        }
    }

    let final_evt = IoProgressEvent {
        job_id: request.job_id.clone(),
        rows_processed,
        bytes_processed: total_bytes,
        total_bytes: Some(total_bytes),
        elapsed_ms: start.elapsed().as_millis() as u64,
        status: IoJobStatus::Completed,
        message: Some(format!(
            "Imported {rows_processed} rows into {}",
            request.target_table
        )),
        error: None,
    };
    on_progress(final_evt.clone());
    Ok(final_evt)
}
