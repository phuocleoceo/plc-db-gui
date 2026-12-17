use crate::progress::{IoJobStatus, IoProgressEvent};
use plc_db_core::{DbError, DbResult, DbSession, FetchLimits};
use plc_db_sql::{split_sql_statements, SqlDialect};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileRunRequest {
    pub job_id: String,
    pub session_id: String,
    pub file_path: String,
    #[serde(default = "default_true")]
    pub stop_on_error: bool,
}

fn default_true() -> bool {
    true
}

/// Streams a large `.sql` file line-by-line without loading the entire file into RAM,
/// accumulating chunks up to statement boundaries and executing each statement with
/// real-time progress reporting and cancellation support.
pub async fn run_sql_file_streaming<F>(
    session: Arc<dyn DbSession>,
    request: &SqlFileRunRequest,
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
    let file = File::open(&request.file_path)?;
    let mut reader = BufReader::with_capacity(128 * 1024, file);
    let dialect = SqlDialect::from(session.engine());

    let mut buffer = String::new();
    // `$$` markers in `buffer`, counted per line as it is appended: re-scanning
    // the whole buffer on every line was quadratic in the buffer size.
    let mut dollar_quotes = 0usize;
    let mut line = String::new();
    let mut bytes_processed = 0u64;
    let mut statements_executed = 0u64;
    let mut errors_count = 0u64;

    loop {
        if cancel.is_cancelled() {
            let evt = IoProgressEvent {
                job_id: request.job_id.clone(),
                rows_processed: statements_executed,
                bytes_processed,
                total_bytes: Some(total_bytes),
                elapsed_ms: start.elapsed().as_millis() as u64,
                status: IoJobStatus::Cancelled,
                message: Some(format!("Stopped after {statements_executed} statements")),
                error: None,
            };
            on_progress(evt.clone());
            return Ok(evt);
        }

        line.clear();
        let read_bytes = reader.read_line(&mut line)?;
        let eof = read_bytes == 0;
        bytes_processed += read_bytes as u64;
        dollar_quotes += line.matches("$$").count();
        buffer.push_str(&line);

        // Flush buffer when a semicolon-terminated line arrives or on EOF / 256KB threshold
        let ready_to_flush = eof
            || (buffer.trim_end().ends_with(';') && dollar_quotes.is_multiple_of(2))
            || buffer.len() >= 256 * 1024;

        if ready_to_flush && !buffer.trim().is_empty() {
            let spans = split_sql_statements(&buffer, dialect);
            for span in spans {
                if cancel.is_cancelled() {
                    break;
                }
                match session
                    .execute_statement(
                        &span.sql,
                        cancel.clone(),
                        FetchLimits {
                            max_rows: Some(1),
                            ..Default::default()
                        },
                    )
                    .await
                {
                    Ok(_) => {
                        statements_executed += 1;
                    }
                    Err(err) => {
                        errors_count += 1;
                        if request.stop_on_error {
                            let evt = IoProgressEvent {
                                job_id: request.job_id.clone(),
                                rows_processed: statements_executed,
                                bytes_processed,
                                total_bytes: Some(total_bytes),
                                elapsed_ms: start.elapsed().as_millis() as u64,
                                status: IoJobStatus::Failed,
                                message: None,
                                error: Some(err.to_string()),
                            };
                            on_progress(evt.clone());
                            return Err(err);
                        }
                    }
                }
            }
            buffer.clear();
            dollar_quotes = 0;

            if last_emit.elapsed() >= Duration::from_millis(100) {
                on_progress(IoProgressEvent {
                    job_id: request.job_id.clone(),
                    rows_processed: statements_executed,
                    bytes_processed,
                    total_bytes: Some(total_bytes),
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    status: IoJobStatus::Running,
                    message: Some(format!(
                        "Executed {statements_executed} statements ({errors_count} errors)"
                    )),
                    error: None,
                });
                last_emit = Instant::now();
            }
        }

        if eof {
            break;
        }
    }

    let final_evt = IoProgressEvent {
        job_id: request.job_id.clone(),
        rows_processed: statements_executed,
        bytes_processed: total_bytes,
        total_bytes: Some(total_bytes),
        elapsed_ms: start.elapsed().as_millis() as u64,
        status: IoJobStatus::Completed,
        message: Some(format!(
            "Completed {statements_executed} statements ({errors_count} errors)"
        )),
        error: None,
    };
    on_progress(final_evt.clone());
    Ok(final_evt)
}
