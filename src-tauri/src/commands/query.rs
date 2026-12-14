use crate::state::AppState;
use chrono::Utc;
use plc_db_core::{
    CellInspectorPayload, DangerCheckResult, DbError, DbValue, EnvironmentTag, ErrorPayload,
    ExecuteScriptRequest, ExplainResult, MongoDocumentsPage, MongoQueryRequest,
    QueryExecutionEvent, QueryExecutionMode, QueryHistoryEntry, QueryResult, RedisValuePayload,
    TableDataRequest,
};
use plc_db_sql::{
    build_order_by_clause, build_where_clause, check_dangerous_sql, format_sql,
    split_sql_statements, statement_at_cursor, SqlDialect, SqlStatementSpan,
};
use std::collections::BTreeMap;
use std::time::Instant;
use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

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

    // Production safety guard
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
                message: "Destructive query detected on Production connection; confirmation required."
                    .into(),
                line: check.warnings.first().map(|w| w.line),
                col: None,
                detail: serde_json::to_string(&check.warnings).ok(),
            });
        }
    }

    // Block write statements on Read-Only connections
    if config.read_only && session.engine().is_sql() {
        for span in &spans {
            let up = span.sql.trim_start().to_uppercase();
            if !(up.starts_with("SELECT")
                || up.starts_with("WITH")
                || up.starts_with("SHOW")
                || up.starts_with("EXPLAIN")
                || up.starts_with("PRAGMA")
                || up.starts_with("DESCRIBE"))
            {
                return Err(DbError::ReadOnly.into());
            }
        }
    }

    let cancel = state.register_execution(&request.execution_id).await;
    let total_start = Instant::now();
    let mut executed_count = 0u32;
    let mut was_cancelled = false;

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

        let stmt_start = Instant::now();
        match session.execute_statement(&span.sql, cancel.clone()).await {
            Ok(result_sets) => {
                executed_count += 1;
                let elapsed = stmt_start.elapsed().as_millis() as u64;
                let mut total_affected = None;
                for (rs_idx, mut rs) in result_sets.into_iter().enumerate() {
                    if let Some(max_rows) = request.max_rows_per_result {
                        if rs.rows.len() > max_rows as usize {
                            rs.rows.truncate(max_rows as usize);
                            rs.has_more = true;
                        }
                    }
                    if rs.rows_affected.is_some() {
                        total_affected = rs.rows_affected;
                    }
                    if !rs.columns.is_empty() {
                        let _ = on_event.send(QueryExecutionEvent::ResultSetReady {
                            statement_index: stmt_index,
                            result_set_index: rs_idx as u32,
                            result: rs,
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
                let _ = on_event.send(QueryExecutionEvent::StatementError {
                    statement_index: stmt_index,
                    message: payload.message.clone(),
                    line: payload.line.or(Some(span.start_line)),
                    col: payload.col.or(Some(span.start_col)),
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
pub async fn query_table_page(
    state: State<'_, AppState>,
    session_id: String,
    execution_id: String,
    request: TableDataRequest,
) -> Result<QueryResult, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    let where_clause =
        build_where_clause(&request.filters, dialect).map_err(ErrorPayload::from)?;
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
    primary_key: BTreeMap<String, DbValue>,
) -> Result<CellInspectorPayload, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .fetch_full_cell(schema.as_deref(), &table, &column, &primary_key)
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
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .mongo_delete_document(&database, &collection, &id_json)
        .await
        .map_err(Into::into)
}
