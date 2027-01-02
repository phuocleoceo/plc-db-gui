use crate::progress::{IoJobStatus, IoProgressEvent};
use plc_db_core::{DbError, DbResult, DbSession, FetchLimits};
use plc_db_sql::{SqlDialect, SqlStreamSplitter};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::fs::File;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileRunRequest {
    pub job_id: String,
    pub session_id: String,
    pub file_path: String,
    #[serde(default = "default_true")]
    pub stop_on_error: bool,
    /// The user confirmed running a whole file against a Production connection.
    #[serde(default)]
    pub confirm_production: bool,
}

fn default_true() -> bool {
    true
}

/// Runs a `.sql` file of any size: it is read line by line, and each statement is
/// executed once complete, with progress reporting and cancellation.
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
    let total_bytes = tokio::fs::metadata(&request.file_path).await?.len();
    let file = File::open(&request.file_path).await?;
    let mut reader = BufReader::with_capacity(128 * 1024, file);
    let dialect = SqlDialect::from(session.engine());

    let mut line = String::new();
    let mut bytes_processed = 0u64;
    let mut statements_executed = 0u64;
    let mut errors_count = 0u64;

    let event = |status, executed: u64, bytes: u64, message: Option<String>| IoProgressEvent {
        job_id: request.job_id.clone(),
        rows_processed: executed,
        bytes_processed: bytes,
        total_bytes: Some(total_bytes),
        elapsed_ms: start.elapsed().as_millis() as u64,
        status,
        message,
        error: None,
    };

    let mut pending = Some(SqlStreamSplitter::new(dialect));
    while let Some(mut current) = pending.take() {
        line.clear();
        let read_bytes = reader.read_line(&mut line).await?;
        bytes_processed += read_bytes as u64;
        let statements = if read_bytes == 0 {
            current.finish()
        } else {
            let ready = current.push(&line);
            pending = Some(current);
            ready
        };

        for sql in statements {
            let result = if cancel.is_cancelled() {
                Err(DbError::Cancelled)
            } else {
                // P1-01: Do not force max_rows: Some(1) which triggers server-side query
                // cancellation churn on SELECTs inside SQL scripts.
                let limits = FetchLimits {
                    max_rows: None,
                    full_values: false,
                };
                session
                    .execute_statement(&sql, cancel.clone(), limits)
                    .await
            };
            match result {
                Ok(_) => statements_executed += 1,
                Err(DbError::Cancelled) if cancel.is_cancelled() => {
                    let evt = event(
                        IoJobStatus::Cancelled,
                        statements_executed,
                        bytes_processed,
                        Some(format!("Stopped after {statements_executed} statements")),
                    );
                    on_progress(evt.clone());
                    return Ok(evt);
                }
                Err(err) => {
                    errors_count += 1;
                    if request.stop_on_error {
                        let mut evt = event(
                            IoJobStatus::Failed,
                            statements_executed,
                            bytes_processed,
                            None,
                        );
                        evt.error = Some(err.to_string());
                        on_progress(evt);
                        return Err(err);
                    }
                }
            }
            if last_emit.elapsed() >= Duration::from_millis(100) {
                on_progress(event(
                    IoJobStatus::Running,
                    statements_executed,
                    bytes_processed,
                    Some(format!(
                        "Executed {statements_executed} statements ({errors_count} errors)"
                    )),
                ));
                last_emit = Instant::now();
            }
        }
    }

    let final_evt = event(
        IoJobStatus::Completed,
        statements_executed,
        total_bytes,
        Some(format!(
            "Completed {statements_executed} statements ({errors_count} errors)"
        )),
    );
    on_progress(final_evt.clone());
    Ok(final_evt)
}
