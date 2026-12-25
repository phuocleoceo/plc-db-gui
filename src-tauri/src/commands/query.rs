use crate::state::AppState;
use chrono::Utc;
use plc_db_core::{
    CellInspectorPayload, CellRange, ColumnFilter, CopyFormat, CountMode, DangerCheckResult,
    DbError, EnvironmentTag, ErrorPayload, ExecuteScriptRequest, ExplainResult, FetchLimits,
    MongoDocumentsPage, MongoQueryRequest, QueryExecutionEvent, QueryExecutionMode,
    QueryHistoryEntry, QueryResult, RedisValuePayload, ResultRowsPage, RowLocator,
    TableCountResult, TableDataRequest,
};
use plc_db_sql::{
    build_order_by_clause, build_where_clause, check_dangerous_sql, format_sql,
    is_read_only_sql_statement, is_repeatable_read, split_sql_statements, statement_at_cursor,
    validate_filter_expression as validate_filter_expr_sql, FilterValidationResult, SqlDialect,
    SqlStatementSpan,
};
use std::time::Instant;
use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

/// Initial row window pushed inline over IPC when a result set is stored in `ResultStore` (U-02).
/// Remaining rows are fetched lazily by the frontend virtualized grid via `get_result_rows`.
const INITIAL_INLINE_WINDOW: usize = 500;

#[tauri::command]
#[specta::specta]
pub async fn execute_script(
    state: State<'_, AppState>,
    request: ExecuteScriptRequest,
    on_event: Channel<QueryExecutionEvent>,
) -> Result<(), ErrorPayload> {
    let session = state
        .get_session(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let config = state
        .get_session_config(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let is_read_only = state
        .is_session_read_only(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());

    let spans: Vec<SqlStatementSpan> = if !session.engine().is_sql() {
        vec![SqlStatementSpan {
            sql: request.sql.trim().to_string(),
            start_offset: 0,
            end_offset: request.sql.len() as u32,
            start_line: 1,
            start_col: 1,
        }]
    } else {
        match request.mode {
            QueryExecutionMode::All | QueryExecutionMode::Selection => {
                split_sql_statements(&request.sql, dialect)
            }
            QueryExecutionMode::AtCursor => {
                let offset = request.cursor_offset.unwrap_or(0);
                statement_at_cursor(&request.sql, offset, dialect)
                    .into_iter()
                    .collect()
            }
        }
    };

    if spans.is_empty() {
        let _ = on_event.send(QueryExecutionEvent::Finished {
            total_elapsed_ms: 0,
            statements_executed: 0,
            cancelled: false,
        });
        return Ok(());
    }

    // Read-Only enforcement in Rust (cannot be bypassed by UI or leading SQL comments, U-03)
    if is_read_only && session.engine().is_sql() {
        for span in &spans {
            if !is_read_only_sql_statement(&span.sql) {
                return Err(DbError::ReadOnly.into());
            }
        }
    }

    // Server-side Production safety guard (defense-in-depth alongside UI pre-check, U-03)
    if session.engine().is_sql()
        && config.environment == EnvironmentTag::Prod
        && !request.confirm_dangerous
    {
        let joined = spans
            .iter()
            .map(|s| s.sql.as_str())
            .collect::<Vec<_>>()
            .join(";\n");
        let check = check_dangerous_sql(&joined, dialect);
        if check.is_dangerous {
            return Err(ErrorPayload {
                code: "DANGEROUS_PROD_QUERY".into(),
                message:
                    "Destructive query detected on Production connection; confirmation required."
                        .into(),
                line: check.warnings.first().map(|w| w.line),
                col: None,
                detail: serde_json::to_string(&check.warnings).ok(),
                affected_rows: None,
            });
        }
    }

    let cancel = state.register_execution(&request.execution_id).await;
    let total_start = Instant::now();
    let mut executed_count = 0u32;
    let mut was_cancelled = false;
    let fetch_limits = FetchLimits {
        max_rows: request.max_rows_per_result,
        ..Default::default()
    };

    for (idx, span) in spans.iter().enumerate() {
        if cancel.is_cancelled() {
            was_cancelled = true;
            break;
        }
        let stmt_index = idx as u32;
        let preview: String = span.sql.chars().take(140).collect();
        let _ = on_event.send(QueryExecutionEvent::StatementStarted {
            statement_index: stmt_index,
            sql_preview: preview,
            start_line: span.start_line,
        });

        // "Load more" executes the statement again: never offer it for a write.
        let repeatable = session.engine().is_sql() && is_repeatable_read(&span.sql);

        let stmt_start = Instant::now();
        // U-01: Streaming row limit is pushed directly into driver `execute_statement`
        match session
            .execute_statement(&span.sql, cancel.clone(), fetch_limits)
            .await
        {
            Ok(result_sets) => {
                executed_count += 1;
                let elapsed = stmt_start.elapsed().as_millis() as u64;
                let mut total_affected = None;
                for (rs_idx, mut rs) in result_sets.into_iter().enumerate() {
                    if rs.rows_affected.is_some() {
                        total_affected = rs.rows_affected;
                    }
                    if !rs.columns.is_empty() {
                        // U-02: Buffer rows in Rust `ResultStore` and ship an initial window over IPC
                        let loaded_count = rs.rows.len();
                        if total_affected.is_none() {
                            total_affected = Some(loaded_count as u64);
                        }
                        let initial_rows = if loaded_count > INITIAL_INLINE_WINDOW {
                            rs.rows[..INITIAL_INLINE_WINDOW].to_vec()
                        } else {
                            rs.rows.clone()
                        };
                        let result_id = state
                            .result_store
                            .create_buffer(
                                request.session_id.clone(),
                                repeatable.then(|| span.sql.clone()),
                                rs.columns.clone(),
                                rs.rows,
                                rs.has_more,
                                rs.elapsed_ms,
                            )
                            .await
                            .ok();
                        rs.rows = initial_rows;
                        rs.total_rows = Some(loaded_count as u64);
                        rs.total_rows_estimated = rs.has_more;
                        rs.result_id = result_id;
                        let can_load_more = repeatable && rs.has_more && rs.result_id.is_some();

                        let _ = on_event.send(QueryExecutionEvent::ResultSetReady {
                            statement_index: stmt_index,
                            result_set_index: rs_idx as u32,
                            result: rs,
                            can_load_more,
                        });
                    } else if let Some(msg) = rs.message {
                        let _ = on_event.send(QueryExecutionEvent::Message {
                            statement_index: stmt_index,
                            text: msg,
                            elapsed_ms: elapsed,
                            rows_affected: rs.rows_affected,
                        });
                    }
                }

                let _ = state.store.record_history(&QueryHistoryEntry {
                    id: Uuid::new_v4().to_string(),
                    connection_id: config.id.clone(),
                    connection_name: config.name.clone(),
                    database: config.database.clone(),
                    sql: span.sql.clone(),
                    executed_at: Utc::now().to_rfc3339(),
                    duration_ms: elapsed,
                    rows_affected: total_affected,
                    success: true,
                    error_message: None,
                });
            }
            Err(DbError::Cancelled) => {
                was_cancelled = true;
                let _ = on_event.send(QueryExecutionEvent::StatementError {
                    statement_index: stmt_index,
                    message: "Query cancelled by user".into(),
                    line: Some(span.start_line),
                    col: Some(span.start_col),
                });
                break;
            }
            Err(err) => {
                let elapsed = stmt_start.elapsed().as_millis() as u64;
                let payload = ErrorPayload::from(err);
                // U-25: Translate statement-relative line/col into full editor document line/col
                let mapped_line = match payload.line {
                    Some(rel_line) if rel_line >= 1 => {
                        Some(span.start_line.saturating_add(rel_line - 1))
                    }
                    _ => Some(span.start_line),
                };
                let mapped_col = match (payload.line, payload.col) {
                    (Some(1), Some(rel_col)) => Some(span.start_col.saturating_add(rel_col - 1)),
                    (_, Some(rel_col)) => Some(rel_col),
                    _ => Some(span.start_col),
                };
                let _ = on_event.send(QueryExecutionEvent::StatementError {
                    statement_index: stmt_index,
                    message: payload.message.clone(),
                    line: mapped_line,
                    col: mapped_col,
                });
                let _ = state.store.record_history(&QueryHistoryEntry {
                    id: Uuid::new_v4().to_string(),
                    connection_id: config.id.clone(),
                    connection_name: config.name.clone(),
                    database: config.database.clone(),
                    sql: span.sql.clone(),
                    executed_at: Utc::now().to_rfc3339(),
                    duration_ms: elapsed,
                    rows_affected: None,
                    success: false,
                    error_message: Some(payload.message),
                });
                break;
            }
        }
    }

    state.unregister_execution(&request.execution_id).await;
    let _ = on_event.send(QueryExecutionEvent::Finished {
        total_elapsed_ms: total_start.elapsed().as_millis() as u64,
        statements_executed: executed_count,
        cancelled: was_cancelled,
    });

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn get_result_rows(
    state: State<'_, AppState>,
    result_id: String,
    offset: u32,
    limit: u32,
) -> Result<ResultRowsPage, ErrorPayload> {
    state
        .result_store
        .get_rows(
            &result_id,
            offset as usize,
            (limit as usize).clamp(1, 5_000),
        )
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn fetch_more_result_rows(
    state: State<'_, AppState>,
    result_id: String,
    additional_rows: u32,
) -> Result<ResultRowsPage, ErrorPayload> {
    let handle = state
        .result_store
        .get_buffer_handle(&result_id)
        .await
        .map_err(ErrorPayload::from)?;

    let (session_id, source_sql, current_loaded) = {
        let guard = handle.lock().await;
        (
            guard.session_id.clone(),
            guard.source_sql.clone(),
            guard.total_loaded(),
        )
    };

    let sql = source_sql.ok_or_else(|| ErrorPayload {
        code: "INVALID_STATE".into(),
        message: "Cannot load more rows: this statement may modify data, and loading more \
                  would run it again. Raise the row limit before running it instead."
            .into(),
        line: None,
        col: None,
        detail: None,
        affected_rows: None,
    })?;

    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let new_limit = (current_loaded as u32).saturating_add(additional_rows.clamp(100, 100_000));
    // Cancellable through `cancel_execution(result_id)`.
    let cancel = state.register_execution(&result_id).await;
    let fetched = session
        .execute_statement(
            &sql,
            cancel,
            FetchLimits {
                max_rows: Some(new_limit),
                ..Default::default()
            },
        )
        .await;
    state.unregister_execution(&result_id).await;
    let mut sets = fetched.map_err(ErrorPayload::from)?;

    let rs = sets.pop().ok_or_else(|| ErrorPayload {
        code: "QUERY_FAILED".into(),
        message: "Query returned no result set".into(),
        line: None,
        col: None,
        detail: None,
        affected_rows: None,
    })?;

    // Re-buffering spills rows to a temp file: do it on a blocking thread.
    tokio::task::spawn_blocking(move || {
        let mut guard = handle.blocking_lock();
        guard.replace_rows(rs.rows, rs.has_more)?;
        let rows = guard.get_slice(current_loaded, INITIAL_INLINE_WINDOW)?;
        Ok::<_, DbError>(ResultRowsPage {
            result_id: guard.result_id.clone(),
            offset: current_loaded as u32,
            rows,
            total_loaded: guard.total_loaded() as u32,
            has_more: guard.has_more,
        })
    })
    .await
    .map_err(|e| ErrorPayload::from(DbError::Internal(e.to_string())))?
    .map_err(ErrorPayload::from)
}

#[tauri::command]
#[specta::specta]
pub async fn release_result(
    state: State<'_, AppState>,
    result_id: String,
) -> Result<bool, ErrorPayload> {
    Ok(state.result_store.release(&result_id).await)
}

#[tauri::command]
#[specta::specta]
pub async fn copy_result_range(
    state: State<'_, AppState>,
    result_id: String,
    ranges: Vec<CellRange>,
    format: CopyFormat,
    table_name: Option<String>,
) -> Result<String, ErrorPayload> {
    state
        .result_store
        .copy_ranges(&result_id, &ranges, format, table_name.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn query_table_page(
    state: State<'_, AppState>,
    session_id: String,
    execution_id: String,
    mut request: TableDataRequest,
) -> Result<QueryResult, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    let where_clause = build_where_clause(&request.filters, dialect).map_err(ErrorPayload::from)?;
    // Catalog estimates cannot honour a WHERE clause, so drivers used to fall
    // back to an exact COUNT(*) (up to its timeout) before returning the page.
    // The page comes back without a total; the UI then asks `count_table_rows`
    // in the background on the metadata session.
    if where_clause.is_some() && matches!(request.count_mode, CountMode::Estimated) {
        request.count_mode = CountMode::None;
    }
    let order_by = build_order_by_clause(&request.sorts, dialect);

    let cancel = state.register_execution(&execution_id).await;
    let res = session
        .query_table_page(
            &request,
            where_clause.as_deref(),
            order_by.as_deref(),
            cancel,
        )
        .await;
    state.unregister_execution(&execution_id).await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn count_table_rows(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
    filters: Vec<ColumnFilter>,
    exact: bool,
    timeout_ms: Option<u64>,
) -> Result<TableCountResult, ErrorPayload> {
    // Route background counts through meta_session when available so grid navigation stays snappy
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    let where_clause = build_where_clause(&filters, dialect).map_err(ErrorPayload::from)?;
    session
        .count_table_rows(
            schema.as_deref(),
            &table,
            where_clause.as_deref(),
            exact,
            timeout_ms.unwrap_or(3_000),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn validate_filter_expression(
    expression: String,
) -> Result<FilterValidationResult, ErrorPayload> {
    Ok(validate_filter_expr_sql(&expression))
}

#[tauri::command]
#[specta::specta]
pub async fn cancel_execution(
    state: State<'_, AppState>,
    execution_id: String,
) -> Result<bool, ErrorPayload> {
    Ok(state.cancel_execution(&execution_id).await)
}

#[tauri::command]
#[specta::specta]
pub async fn explain_query(
    state: State<'_, AppState>,
    session_id: String,
    execution_id: String,
    sql: String,
) -> Result<ExplainResult, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let cancel = state.register_execution(&execution_id).await;
    let res = session.explain(&sql, cancel).await;
    state.unregister_execution(&execution_id).await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn format_sql_text(sql: String) -> Result<String, ErrorPayload> {
    Ok(format_sql(&sql))
}

#[tauri::command]
#[specta::specta]
pub async fn check_sql_safety(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
) -> Result<DangerCheckResult, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    Ok(check_dangerous_sql(&sql, dialect))
}

#[tauri::command]
#[specta::specta]
pub async fn fetch_full_cell(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
    column: String,
    locator: RowLocator,
) -> Result<CellInspectorPayload, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .fetch_full_cell(schema.as_deref(), &table, &column, &locator)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn redis_set_key(
    state: State<'_, AppState>,
    session_id: String,
    key: String,
    value: RedisValuePayload,
    ttl_seconds: Option<i64>,
) -> Result<(), ErrorPayload> {
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .redis_set_key(&key, &value, ttl_seconds)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn redis_delete_key(
    state: State<'_, AppState>,
    session_id: String,
    key: String,
) -> Result<u64, ErrorPayload> {
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session.redis_delete_key(&key).await.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn mongo_find_documents(
    state: State<'_, AppState>,
    session_id: String,
    request: MongoQueryRequest,
) -> Result<MongoDocumentsPage, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .mongo_find_documents(&request)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn mongo_insert_document(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    collection: String,
    document_json: String,
) -> Result<String, ErrorPayload> {
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .mongo_insert_document(&database, &collection, &document_json)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn mongo_replace_document(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    collection: String,
    id_json: String,
    document_json: String,
) -> Result<u64, ErrorPayload> {
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .mongo_replace_document(&database, &collection, &id_json, &document_json)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn mongo_delete_document(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    collection: String,
    id_json: String,
) -> Result<u64, ErrorPayload> {
    if state
        .is_session_read_only(&session_id)
        .await
        .map_err(ErrorPayload::from)?
    {
        return Err(DbError::ReadOnly.into());
    }
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .mongo_delete_document(&database, &collection, &id_json)
        .await
        .map_err(Into::into)
}
