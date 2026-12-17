use crate::progress::{IoJobStatus, IoProgressEvent};
use plc_db_core::{
    ColumnSort, CountMode, DatabaseEngine, DbError, DbResult, DbSession, DbValue, FetchLimits,
    KeysetCursor, QueryResult, SortDirection, TableDataRequest,
};
use plc_db_sql::{build_insert_sql, build_select_page_sql_with_keyset, SqlDialect};
use rust_xlsxwriter::Workbook;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ExportFormat {
    Csv,
    Json,
    Ndjson,
    SqlInsert,
    Xlsx,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub job_id: String,
    pub session_id: String,
    pub format: ExportFormat,
    pub output_path: String,
    /// Either export a table (paginated streaming) or a custom SQL query.
    pub schema: Option<String>,
    pub table: Option<String>,
    pub custom_sql: Option<String>,
    #[serde(default = "default_batch_size")]
    pub batch_size: u32,
    #[serde(default = "default_true")]
    pub include_headers: bool,
}

fn default_batch_size() -> u32 {
    1000
}

fn default_true() -> bool {
    true
}

/// Streams rows from `session` directly to `request.output_path` in Rust without
/// loading the entire dataset into WebView memory.
pub async fn export_streaming<F>(
    session: Arc<dyn DbSession>,
    request: &ExportRequest,
    cancel: CancellationToken,
    mut on_progress: F,
) -> DbResult<IoProgressEvent>
where
    F: FnMut(IoProgressEvent) + Send,
{
    let start = Instant::now();
    let mut last_emit = Instant::now();
    let dialect = SqlDialect::from(session.engine());
    let batch_size = request.batch_size.clamp(100, 10_000);
    let table_name = request
        .table
        .clone()
        .unwrap_or_else(|| "exported_data".into());

    let mut rows_processed = 0u64;
    let mut bytes_written = 0u64;

    // Fetch batches using either custom SQL (single pass) or paginated table scan
    let mut offset = 0u64;
    let mut headers: Vec<String> = Vec::new();
    let mut first_batch = true;

    let mut csv_writer = if request.format == ExportFormat::Csv {
        Some(
            csv::Writer::from_path(&request.output_path)
                .map_err(|e| DbError::Io(format!("Failed to create CSV file: {e}")))?,
        )
    } else {
        None
    };

    let mut text_writer = if matches!(
        request.format,
        ExportFormat::Json | ExportFormat::Ndjson | ExportFormat::SqlInsert
    ) {
        let file = File::create(&request.output_path)?;
        let mut w = BufWriter::with_capacity(64 * 1024, file);
        if request.format == ExportFormat::Json {
            w.write_all(b"[\n")?;
            bytes_written += 2;
        }
        Some(w)
    } else {
        None
    };

    let mut workbook = if request.format == ExportFormat::Xlsx {
        let mut wb = Workbook::new();
        // Constant-memory mode streams finished rows to a temp file, so a big
        // export no longer keeps every cell of the sheet in RAM. Rows must be
        // written in order, which the export loop already does.
        wb.add_worksheet_with_constant_memory();
        Some(wb)
    } else {
        None
    };

    let mut xlsx_row = 0u32;

    // Table export reads complete values (never grid previews) in batches.
    // With a primary key it pages by keyset (`WHERE pk > last ORDER BY pk`):
    // OFFSET paging re-scans every skipped row (quadratic on big tables) and,
    // without an ORDER BY, can repeat or skip rows between batches.
    let sql_engine = !matches!(
        session.engine(),
        DatabaseEngine::MongoDb | DatabaseEngine::Redis
    );
    let key_columns: Vec<String> = if request.custom_sql.is_none() && sql_engine {
        session
            .get_table_structure(request.schema.as_deref(), &table_name)
            .await
            .ok()
            .and_then(|t| t.primary_key)
            .map(|pk| pk.columns)
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let key_sorts: Vec<ColumnSort> = key_columns
        .iter()
        .map(|c| ColumnSort {
            column: c.clone(),
            direction: SortDirection::Asc,
        })
        .collect();
    let mut keyset: Option<KeysetCursor> = None;

    let run_res: DbResult<bool> = async {
        loop {
            if cancel.is_cancelled() {
                return Ok(true);
            }

            let full = FetchLimits {
                max_rows: None,
                full_values: true,
            };
            let page = if let Some(sql) = &request.custom_sql {
                if !first_batch {
                    break;
                }
                let mut sets = session.execute_statement(sql, cancel.clone(), full).await?;
                sets.pop()
                    .ok_or_else(|| DbError::Io("Query returned no result set".into()))?
            } else if sql_engine {
                let sql = build_select_page_sql_with_keyset(
                    request.schema.as_deref(),
                    &table_name,
                    None,
                    &key_sorts,
                    batch_size,
                    offset,
                    keyset.as_ref(),
                    dialect,
                );
                let mut sets = session
                    .execute_statement(
                        &sql,
                        cancel.clone(),
                        FetchLimits {
                            max_rows: Some(batch_size),
                            full_values: true,
                        },
                    )
                    .await?;
                let mut page = sets
                    .pop()
                    .ok_or_else(|| DbError::Io("Query returned no result set".into()))?;
                // A full batch means there may be more rows.
                page.has_more = page.rows.len() as u32 >= batch_size;
                if !key_columns.is_empty() {
                    keyset = next_keyset(&page, &key_columns);
                    if keyset.is_none() {
                        page.has_more = false;
                    }
                }
                page
            } else {
                let req = TableDataRequest {
                    schema: request.schema.clone(),
                    table: table_name.clone(),
                    limit: batch_size,
                    offset,
                    sorts: vec![],
                    filters: vec![],
                    include_total_count: false,
                    count_mode: CountMode::None,
                    keyset_cursor: None,
                };
                session
                    .query_table_page(&req, None, None, cancel.clone())
                    .await?
            };

            if first_batch {
                headers = page.columns.iter().map(|c| c.name.clone()).collect();
                if request.include_headers {
                    if let Some(w) = csv_writer.as_mut() {
                        w.write_record(&headers)
                            .map_err(|e| DbError::Io(e.to_string()))?;
                    }
                    if let Some(wb) = workbook.as_mut() {
                        if let Some(ws) = wb.worksheets_mut().first_mut() {
                            for (col_idx, h) in headers.iter().enumerate() {
                                ws.write_string(0, col_idx as u16, h)
                                    .map_err(|e| DbError::Io(format!("XLSX header write: {e}")))?;
                            }
                            xlsx_row = 1;
                        }
                    }
                }
                first_batch = false;
            }

            if page.rows.is_empty() {
                break;
            }

            for row in &page.rows {
                match request.format {
                    ExportFormat::Csv => {
                        if let Some(w) = csv_writer.as_mut() {
                            let rec: Vec<String> =
                                row.iter().map(DbValue::to_display_string).collect();
                            bytes_written += rec.iter().map(|s| s.len() as u64 + 1).sum::<u64>();
                            w.write_record(&rec)
                                .map_err(|e| DbError::Io(e.to_string()))?;
                        }
                    }
                    ExportFormat::Json => {
                        if let Some(w) = text_writer.as_mut() {
                            if rows_processed > 0 {
                                w.write_all(b",\n")?;
                                bytes_written += 2;
                            }
                            let obj = row_to_json_map(&headers, row);
                            let line = serde_json::to_string(&obj)?;
                            w.write_all(b"  ")?;
                            w.write_all(line.as_bytes())?;
                            bytes_written += line.len() as u64 + 2;
                        }
                    }
                    ExportFormat::Ndjson => {
                        if let Some(w) = text_writer.as_mut() {
                            let obj = row_to_json_map(&headers, row);
                            let line = serde_json::to_string(&obj)?;
                            w.write_all(line.as_bytes())?;
                            w.write_all(b"\n")?;
                            bytes_written += line.len() as u64 + 1;
                        }
                    }
                    ExportFormat::SqlInsert => {
                        if let Some(w) = text_writer.as_mut() {
                            let stmt = build_insert_sql(
                                request.schema.as_deref(),
                                &table_name,
                                &headers,
                                row,
                                dialect,
                            );
                            w.write_all(stmt.as_bytes())?;
                            w.write_all(b";\n")?;
                            bytes_written += stmt.len() as u64 + 2;
                        }
                    }
                    ExportFormat::Xlsx => {
                        if let Some(wb) = workbook.as_mut() {
                            if let Some(ws) = wb.worksheets_mut().first_mut() {
                                for (col_idx, cell) in row.iter().enumerate() {
                                    match cell {
                                        DbValue::Null => {}
                                        DbValue::Bool(b) => {
                                            ws.write_boolean(xlsx_row, col_idx as u16, *b)
                                                .map_err(|e| DbError::Io(e.to_string()))?;
                                        }
                                        DbValue::Float64(f) => {
                                            ws.write_number(xlsx_row, col_idx as u16, *f)
                                                .map_err(|e| DbError::Io(e.to_string()))?;
                                        }
                                        other => {
                                            let s = other.to_display_string();
                                            bytes_written += s.len() as u64;
                                            ws.write_string(xlsx_row, col_idx as u16, &s)
                                                .map_err(|e| DbError::Io(e.to_string()))?;
                                        }
                                    }
                                }
                                xlsx_row += 1;
                            }
                        }
                    }
                }
                rows_processed += 1;
            }

            // Respect backpressure by flushing buffered writers per batch (U-45)
            if let Some(w) = csv_writer.as_mut() {
                w.flush().map_err(|e| DbError::Io(e.to_string()))?;
            }
            if let Some(w) = text_writer.as_mut() {
                w.flush()?;
            }

            if last_emit.elapsed() >= Duration::from_millis(100) {
                on_progress(IoProgressEvent {
                    job_id: request.job_id.clone(),
                    rows_processed,
                    bytes_processed: bytes_written,
                    total_bytes: None,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    status: IoJobStatus::Running,
                    message: Some(format!("Exported {rows_processed} rows...")),
                    error: None,
                });
                last_emit = Instant::now();
            }

            if request.custom_sql.is_some() || !page.has_more {
                break;
            }
            offset += page.rows.len() as u64;
        }
        Ok(false)
    }
    .await;

    match run_res {
        Ok(true) => {
            let evt = IoProgressEvent {
                job_id: request.job_id.clone(),
                rows_processed,
                bytes_processed: bytes_written,
                total_bytes: None,
                elapsed_ms: start.elapsed().as_millis() as u64,
                status: IoJobStatus::Cancelled,
                message: Some("Export cancelled".into()),
                error: None,
            };
            on_progress(evt.clone());
            return Ok(evt);
        }
        Err(err) => {
            // U-45: Never silently finish as "Completed" on stream/write failure
            let evt = IoProgressEvent {
                job_id: request.job_id.clone(),
                rows_processed,
                bytes_processed: bytes_written,
                total_bytes: None,
                elapsed_ms: start.elapsed().as_millis() as u64,
                status: IoJobStatus::Failed,
                message: None,
                error: Some(err.to_string()),
            };
            on_progress(evt);
            return Err(err);
        }
        Ok(false) => {}
    }

    if let Some(mut w) = csv_writer {
        w.flush().map_err(|e| DbError::Io(e.to_string()))?;
    }
    if let Some(mut w) = text_writer {
        if request.format == ExportFormat::Json {
            w.write_all(b"\n]\n")?;
            bytes_written += 3;
        }
        w.flush()?;
    }
    if let Some(mut wb) = workbook {
        wb.save(&request.output_path)
            .map_err(|e| DbError::Io(format!("Failed to write XLSX: {e}")))?;
        bytes_written = std::fs::metadata(&request.output_path)
            .map(|m| m.len())
            .unwrap_or(bytes_written);
    }

    let final_evt = IoProgressEvent {
        job_id: request.job_id.clone(),
        rows_processed,
        bytes_processed: bytes_written,
        total_bytes: Some(bytes_written),
        elapsed_ms: start.elapsed().as_millis() as u64,
        status: IoJobStatus::Completed,
        message: Some(format!("Exported {rows_processed} rows successfully")),
        error: None,
    };
    on_progress(final_evt.clone());
    Ok(final_evt)
}

/// Keyset cursor positioned after the last row of `page` (`None` if the key
/// columns are not in the result or the page is empty).
fn next_keyset(page: &QueryResult, key_columns: &[String]) -> Option<KeysetCursor> {
    let last = page.rows.last()?;
    let values = key_columns
        .iter()
        .map(|k| {
            page.columns
                .iter()
                .position(|c| c.name.eq_ignore_ascii_case(k))
                .and_then(|i| last.get(i).cloned())
        })
        .collect::<Option<Vec<DbValue>>>()?;
    Some(KeysetCursor {
        columns: key_columns.to_vec(),
        values,
        direction: SortDirection::Asc,
    })
}

fn row_to_json_map(
    headers: &[String],
    row: &[DbValue],
) -> serde_json::Map<String, serde_json::Value> {
    let mut map = serde_json::Map::with_capacity(headers.len());
    for (idx, name) in headers.iter().enumerate() {
        let val = row
            .get(idx)
            .map(DbValue::to_json_value)
            .unwrap_or(serde_json::Value::Null);
        map.insert(name.clone(), val);
    }
    map
}
