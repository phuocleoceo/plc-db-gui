//! Checks made in Rust before SQL runs, whatever the UI already asked (U-03).

use crate::state::AppState;
use plc_db_core::{DbError, EnvironmentTag, ErrorPayload};
use plc_db_sql::{check_dangerous_sql, is_read_only_statement, SqlDialect};

pub async fn ensure_writable(state: &AppState, session_id: &str) -> Result<(), ErrorPayload> {
    if state.is_session_read_only(session_id).await? {
        return Err(DbError::ReadOnly.into());
    }
    Ok(())
}

/// Enforces both read-only protection AND explicit Production confirmation (P0-03).
pub async fn ensure_destructive_allowed(
    state: &AppState,
    session_id: &str,
    confirmed_prod: bool,
    reason: &str,
) -> Result<(), ErrorPayload> {
    ensure_writable(state, session_id).await?;
    let config = state.get_session_config(session_id).await?;
    if config.environment == EnvironmentTag::Prod && !confirmed_prod {
        return Err(ErrorPayload::new("PROD_CONFIRMATION_REQUIRED", reason));
    }
    Ok(())
}

/// Refuses statements that may write on a read-only connection, and destructive
/// ones on a Production connection unless `confirmed`.
pub async fn check_statements(
    state: &AppState,
    session_id: &str,
    statements: &[&str],
    confirmed: bool,
) -> Result<(), ErrorPayload> {
    let config = state.get_session_config(session_id).await?;
    if state.is_session_read_only(session_id).await?
        && !statements
            .iter()
            .all(|sql| is_read_only_statement(config.engine, sql))
    {
        return Err(DbError::ReadOnly.into());
    }

    if config.engine.is_sql() && config.environment == EnvironmentTag::Prod && !confirmed {
        let check = check_dangerous_sql(&statements.join(";\n"), SqlDialect::from(config.engine));
        if check.is_dangerous {
            let mut payload = ErrorPayload::new(
                "DANGEROUS_PROD_QUERY",
                "Destructive query detected on Production connection; confirmation required.",
            )
            .with_detail(serde_json::to_string(&check.warnings).ok());
            payload.line = check.warnings.first().map(|w| w.line);
            return Err(payload);
        }
    }
    Ok(())
}
