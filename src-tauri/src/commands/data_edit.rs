use super::guard::ensure_destructive_allowed;
use crate::state::AppState;
use plc_db_core::{ChangesetCommitResult, ChangesetPreview, ErrorPayload, TableChangeSet};
use plc_db_sql::{build_changeset_plan, build_changeset_preview, SqlDialect};
use std::time::Instant;
use tauri::State;
use tokio_util::sync::CancellationToken;

#[tauri::command]
#[specta::specta]
pub async fn preview_changeset(
    state: State<'_, AppState>,
    session_id: String,
    changeset: TableChangeSet,
) -> Result<ChangesetPreview, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let dialect = SqlDialect::from(session.engine());
    build_changeset_preview(&changeset, dialect).map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn commit_changeset(
    state: State<'_, AppState>,
    session_id: String,
    changeset: TableChangeSet,
    confirmed_prod: Option<bool>,
) -> Result<ChangesetCommitResult, ErrorPayload> {
    let session = state
        .get_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    ensure_destructive_allowed(
        &state,
        &session_id,
        confirmed_prod.unwrap_or(false),
        "Committing inline data edits on a Production connection requires confirmation.",
    )
    .await?;
    let dialect = SqlDialect::from(session.engine());
    // Every UPDATE / DELETE carries its expected row count (default 1): the
    // driver rolls the whole batch back on any mismatch (U2-03).
    let plan = build_changeset_plan(&changeset, dialect).map_err(ErrorPayload::from)?;
    if plan.statements.is_empty() {
        return Ok(ChangesetCommitResult {
            statements_executed: 0,
            total_rows_affected: 0,
            elapsed_ms: 0,
        });
    }

    let preview: String = plan
        .statements
        .iter()
        .map(|s| s.sql.as_str())
        .collect::<Vec<_>>()
        .join(";\n");
    let start = Instant::now();
    let res = session
        .execute_checked_transaction(&plan.statements, CancellationToken::new())
        .await;
    state
        .record_audit_action(
            &session_id,
            "commit_changeset",
            format!(
                "Committed {} change(s) on {}",
                plan.statements.len(),
                changeset.table
            ),
            preview,
            if res.is_ok() { "ok" } else { "error" },
        )
        .await;
    let total_rows_affected = res.map_err(ErrorPayload::from)?;

    Ok(ChangesetCommitResult {
        statements_executed: plan.statements.len() as u32,
        total_rows_affected,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}
