use super::guard::{check_statements, ensure_destructive_allowed, ensure_writable};
use crate::state::AppState;
use chrono::Utc;
use plc_db_core::{
    CellInspectorPayload, CellRange, ColumnFilter, CopyFormat, CountMode, DangerCheckResult,
    DbError, ErrorPayload, ExecuteScriptRequest, ExplainResult, FetchLimits, MongoDocumentsPage,
    MongoQueryRequest, QueryExecutionEvent, QueryExecutionMode, QueryHistoryEntry, QueryResult,
    RedisValuePayload, ResultRowsPage, RowLocator, TableCountResult, TableDataRequest,
};
use plc_db_sql::{
    build_order_by_clause, build_where_clause, check_dangerous_sql, format_sql, is_repeatable_read,
    split_sql_statements, sql_copy_style, statement_at_cursor,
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

    let statements: Vec<&str> = spans.iter().map(|s| s.sql.as_str()).collect();
    check_statements(
        &state,
        &request.session_id,
        &statements,
        request.confirm_dangerous,
    )
    .await?;

    let cancel = state
        .register_execution(&request.session_id, &request.execution_id)
        .await;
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
                        let buffer_res = state
                            .result_store
                            .create_buffer(
                                request.session_id.clone(),
                                repeatable.then(|| span.sql.clone()),
                                rs.columns.clone(),
                                rs.rows,
                                rs.has_more,
                                rs.elapsed_ms,
                            )
                            .await;
                        let result_id = match buffer_res {
                            Ok(id) => Some(id),
                            Err(err) => {
                                tracing::warn!(
                                    session_id = %request.session_id,
                                    "Failed to spill/buffer result set ({loaded_count} rows): {err}"
                                );
                                let _ = on_event.send(QueryExecutionEvent::Message {
                                    statement_index: stmt_index,
                                    text: format!(
                                        "Warning: could not buffer full result set ({err}); only the first {} rows are shown.",
                                        initial_rows.len()
                                    ),
                                    elapsed_ms: elapsed,
                                    rows_affected: None,
                                });
                                None
                            }
                        };
                        let shown_count = if result_id.is_some() {
                            loaded_count
                        } else {
                            initial_rows.len()
                        };
                        rs.rows = initial_rows;
                        rs.total_rows = Some(shown_count as u64);
                        rs.total_rows_estimated = rs.has_more || result_id.is_none();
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

                state.record_history(QueryHistoryEntry {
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

                // P3-07: Rust-side audit log for write/DDL statements executed in SQL scripts
                if session.engine().is_sql()
                    && !plc_db_sql::is_read_only_sql_statement(&span.sql, dialect)
                {
                    state
                        .record_audit_action(
                            &request.session_id,
                            "SQL_WRITE",
                            format!("Executed SQL write/DDL statement on {}", config.name),
                            &span.sql,
                            "success",
                        )
                        .await;
                }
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
                state.record_history(QueryHistoryEntry {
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

    let sql = source_sql.ok_or_else(|| {
        ErrorPayload::new(
            "INVALID_STATE",
            "Cannot load more rows: this statement may modify data, and loading more \
                  would run it again. Raise the row limit before running it instead.",
        )
    })?;

    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let new_limit = (current_loaded as u32).saturating_add(additional_rows.clamp(100, 100_000));
    // Cancellable through `cancel_execution(result_id)`.
    let cancel = state.register_execution(&session_id, &result_id).await;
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

    let rs = sets
        .pop()
        .ok_or_else(|| ErrorPayload::new("QUERY_FAILED", "Query returned no result set"))?;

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
    let handle = state.result_store.get_buffer_handle(&result_id).await?;
    let session_id = handle.lock().await.session_id.clone();
    let engine = state.get_session_config(&session_id).await?.engine;
    state
        .result_store
        .copy_ranges(
            &result_id,
            &ranges,
            format,
            table_name.as_deref(),
            sql_copy_style(engine),
        )
        .await
        .map_err(Into::into)
}

fn combine_where_clauses(
    filter_where: Option<String>,
    raw_where: Option<&str>,
    dialect: SqlDialect,
) -> Result<Option<String>, ErrorPayload> {
    let raw = raw_where.map(str::trim).filter(|s| !s.is_empty());
    if let Some(r) = raw {
        plc_db_sql::validate_raw_where(r, dialect).map_err(ErrorPayload::from)?;
    }
    Ok(match (filter_where, raw) {
        (Some(f), Some(r)) => Some(format!("({f}) AND ({r})")),
        (Some(f), None) => Some(f),
        (None, Some(r)) => Some(r.to_string()),
        (None, None) => None,
    })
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
    let filter_where = build_where_clause(&request.filters, dialect).map_err(ErrorPayload::from)?;
    let where_clause = combine_where_clauses(filter_where, request.raw_where.as_deref(), dialect)?;
    // Catalog estimates cannot honour a WHERE clause, so drivers used to fall
    // back to an exact COUNT(*) (up to its timeout) before returning the page.
    // The page comes back without a total; the UI then asks `count_table_rows`
    // in the background on the metadata session.
    if where_clause.is_some() && matches!(request.count_mode, CountMode::Estimated) {
        request.count_mode = CountMode::None;
    }
    let order_by = build_order_by_clause(&request.sorts, dialect);

    let cancel = state.register_execution(&session_id, &execution_id).await;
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
#[allow(clippy::too_many_arguments)]
pub async fn count_table_rows(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
    filters: Vec<ColumnFilter>,
    exact: bool,
    timeout_ms: Option<u64>,
    raw_where: Option<String>,
) -> Result<TableCountResult, ErrorPayload> {
    // Route background counts through meta_session when available so grid navigation stays snappy
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    let filter_where = build_where_clause(&filters, dialect).map_err(ErrorPayload::from)?;
    let where_clause = combine_where_clauses(filter_where, raw_where.as_deref(), dialect)?;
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
    // `EXPLAIN` is put in front of this text, which could go on with `ANALYZE` or a
    // second statement: a read-only connection only explains reads.
    check_statements(&state, &session_id, &[&sql], true).await?;
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let cancel = state.register_execution(&session_id, &execution_id).await;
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
    ensure_writable(&state, &session_id).await?;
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
    confirmed_prod: Option<bool>,
) -> Result<u64, ErrorPayload> {
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Deleting a Redis key on a Production connection requires confirmation.",
    )
    .await?;
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let res = session.redis_delete_key(&key).await;
    state
        .record_audit_action(
            &session_id,
            "redis_delete_key",
            format!("DEL {key}"),
            format!("DEL {key}"),
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn redis_select_db(
    state: State<'_, AppState>,
    session_id: String,
    db_index: i64,
) -> Result<(), ErrorPayload> {
    state
        .switch_redis_db(&session_id, db_index)
        .await
        .map_err(Into::into)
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
    ensure_writable(&state, &session_id).await?;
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
    ensure_writable(&state, &session_id).await?;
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
    confirmed_prod: Option<bool>,
) -> Result<u64, ErrorPayload> {
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Deleting a MongoDB document on a Production connection requires confirmation.",
    )
    .await?;
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let res = session
        .mongo_delete_document(&database, &collection, &id_json)
        .await;
    state
        .record_audit_action(
            &session_id,
            "mongo_delete_document",
            format!("Delete document in {database}.{collection}"),
            id_json,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn mongo_run_command(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    command_json: String,
    confirmed_prod: Option<bool>,
) -> Result<String, ErrorPayload> {
    let is_ro_cmd = plc_db_sql::is_read_only_mongo_command(&command_json);
    if !is_ro_cmd {
        ensure_destructive_allowed(
            &state,
            &session_id,
            confirmed_prod.unwrap_or(false),
            "Running a mutating MongoDB command on a Production connection requires confirmation.",
        )
        .await?;
    }
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let res = session.mongo_run_command(&database, &command_json).await;
    if !is_ro_cmd {
        state
            .record_audit_action(
                &session_id,
                "mongo_run_command",
                format!("Run MongoDB command on {database}"),
                command_json,
                if res.is_ok() { "ok" } else { "error" },
            )
            .await;
    }
    res.map_err(Into::into)
}

#[derive(Debug, Clone, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GlobalDataSearchRequest {
    pub session_id: String,
    pub execution_id: String,
    pub schema: Option<String>,
    pub query: String,
    pub max_tables: Option<u32>,
    pub max_hits_per_table: Option<u32>,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GlobalDataSearchHit {
    pub schema: Option<String>,
    pub table: String,
    pub column: String,
    pub matched_value: String,
    pub match_count: u32,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum GlobalSearchEvent {
    Progress {
        scanned: u32,
        total: u32,
        table: String,
    },
    Hit(GlobalDataSearchHit),
    Done {
        scanned: u32,
        hits: u32,
        cancelled: bool,
    },
}

fn is_numeric_type_name(lower: &str) -> bool {
    [
        "int",
        "bigint",
        "smallint",
        "tinyint",
        "number",
        "numeric",
        "decimal",
        "float",
        "double",
        "real",
        "serial",
        "bigserial",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
}

fn is_searchable_skip_type(lower: &str) -> bool {
    [
        "bytea",
        "blob",
        "binary",
        "varbinary",
        "image",
        "raw",
        "bfile",
        "geometry",
        "geography",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

fn build_table_search_predicate(
    dialect: SqlDialect,
    col_name: &str,
    data_type: &str,
    needle: &str,
    numeric_needle: Option<&str>,
) -> Option<String> {
    let lower = data_type.to_lowercase();
    if is_searchable_skip_type(&lower) {
        return None;
    }
    let q_col = dialect.quote_ident(col_name);
    if is_numeric_type_name(&lower) {
        let num = numeric_needle?;
        return Some(format!("{q_col} = {num}"));
    }
    Some(plc_db_sql::build_search_like_predicate(
        dialect, &q_col, needle,
    ))
}

fn format_db_value_short(v: &plc_db_core::DbValue) -> String {
    match v {
        plc_db_core::DbValue::Null => "NULL".into(),
        plc_db_core::DbValue::Bool(b) => b.to_string(),
        plc_db_core::DbValue::Int64(n) => n.to_string(),
        plc_db_core::DbValue::Float64(n) => n.to_string(),
        plc_db_core::DbValue::Decimal(s)
        | plc_db_core::DbValue::Text(s)
        | plc_db_core::DbValue::Json(s)
        | plc_db_core::DbValue::Date(s)
        | plc_db_core::DbValue::Time(s)
        | plc_db_core::DbValue::Timestamp(s)
        | plc_db_core::DbValue::Uuid(s) => s.clone(),
        plc_db_core::DbValue::Array(items) => {
            let inner: Vec<String> = items.iter().map(format_db_value_short).collect();
            format!("[{}]", inner.join(", "))
        }
        plc_db_core::DbValue::Truncated { preview, .. } => preview.clone(),
        plc_db_core::DbValue::Bytes { byte_len, .. } => format!("<{byte_len} bytes>"),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn search_database_data(
    state: State<'_, AppState>,
    request: GlobalDataSearchRequest,
    on_event: tauri::ipc::Channel<GlobalSearchEvent>,
) -> Result<(), ErrorPayload> {
    let needle = request.query.trim().to_string();
    if needle.is_empty() {
        let _ = on_event.send(GlobalSearchEvent::Done {
            scanned: 0,
            hits: 0,
            cancelled: false,
        });
        return Ok(());
    }

    let session = state
        .get_meta_session(&request.session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    let cancel = state
        .register_execution(&request.session_id, &request.execution_id)
        .await;

    let cached_tables = {
        let guard = state.sessions.read().await;
        guard
            .get(&request.session_id)
            .and_then(|e| e.schema_cache.as_ref())
            .map(|c| c.tables.clone())
    };
    let tables = match cached_tables {
        Some(t) => t,
        None => match session.build_schema_cache(None).await {
            Ok(cache) => cache.tables,
            Err(err) => {
                state.unregister_execution(&request.execution_id).await;
                return Err(err.into());
            }
        },
    };

    let max_tables = request.max_tables.unwrap_or(50).clamp(1, 200) as usize;
    let max_rows = request.max_hits_per_table.unwrap_or(10).clamp(1, 50) as u64;
    let schema_filter = request.schema.as_deref().filter(|s| !s.trim().is_empty());

    let candidates: Vec<_> = tables
        .into_iter()
        .filter(|t| {
            t.kind == plc_db_core::TableKind::Table
                && schema_filter.is_none_or(|sf| t.schema.as_deref() == Some(sf))
        })
        .take(max_tables)
        .collect();

    let total = candidates.len() as u32;
    let needle_lower = needle.to_lowercase();
    let numeric_needle = needle
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .map(|_| needle.as_str());

    let mut scanned: u32 = 0;
    let mut total_hits: u32 = 0;

    for tbl in candidates {
        if cancel.is_cancelled() {
            break;
        }
        scanned += 1;
        let _ = on_event.send(GlobalSearchEvent::Progress {
            scanned,
            total,
            table: tbl.name.clone(),
        });

        let mut searchable_cols: Vec<&plc_db_core::CachedColumnMeta> = Vec::new();
        let mut predicates: Vec<String> = Vec::new();
        for col in tbl.columns.iter().take(16) {
            if let Some(pred) = build_table_search_predicate(
                dialect,
                &col.name,
                &col.data_type,
                &needle,
                numeric_needle,
            ) {
                searchable_cols.push(col);
                predicates.push(pred);
            }
        }
        if predicates.is_empty() {
            continue;
        }

        let col_list = searchable_cols
            .iter()
            .map(|c| dialect.quote_ident(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let table_ref = dialect.quote_table(tbl.schema.as_deref(), &tbl.name);
        let where_sql = predicates.join(" OR ");
        let sql = match dialect {
            SqlDialect::Mssql => {
                format!("SELECT TOP {max_rows} {col_list} FROM {table_ref} WHERE {where_sql}")
            }
            SqlDialect::Oracle => format!(
                "SELECT {col_list} FROM {table_ref} WHERE ({where_sql}) FETCH FIRST {max_rows} ROWS ONLY"
            ),
            _ => format!("SELECT {col_list} FROM {table_ref} WHERE {where_sql} LIMIT {max_rows}"),
        };

        let limits = plc_db_core::FetchLimits {
            max_rows: Some(max_rows as u32),
            ..Default::default()
        };
        let results = match session
            .execute_statement(&sql, cancel.clone(), limits)
            .await
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        let Some(res) = results.into_iter().next() else {
            continue;
        };

        if res.rows.is_empty() {
            continue;
        }

        for (ci, col) in searchable_cols.iter().enumerate() {
            let mut count: u32 = 0;
            let mut sample: Option<String> = None;
            for row in &res.rows {
                if let Some(val) = row.get(ci) {
                    if matches!(val, plc_db_core::DbValue::Null) {
                        continue;
                    }
                    let txt = format_db_value_short(val);
                    if txt.to_lowercase().contains(&needle_lower) {
                        count += 1;
                        if sample.is_none() {
                            sample = Some(txt.chars().take(120).collect());
                        }
                    }
                }
            }
            if count > 0 {
                total_hits += 1;
                let _ = on_event.send(GlobalSearchEvent::Hit(GlobalDataSearchHit {
                    schema: tbl.schema.clone(),
                    table: tbl.name.clone(),
                    column: col.name.clone(),
                    matched_value: sample.unwrap_or_default(),
                    match_count: count,
                }));
            }
        }
    }

    let cancelled = cancel.is_cancelled();
    state.unregister_execution(&request.execution_id).await;
    let _ = on_event.send(GlobalSearchEvent::Done {
        scanned,
        hits: total_hits,
        cancelled,
    });
    Ok(())
}
