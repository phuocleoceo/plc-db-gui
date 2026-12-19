use serde::{Deserialize, Serialize};
use specta::Type;
use thiserror::Error;

/// Unified error type across all Rust core crates and Tauri commands.
#[derive(Debug, Error)]
pub enum DbError {
    #[error("Connection failed: {0}")]
    ConnectionFailed(String),

    #[error("Authentication failed: {0}")]
    AuthFailed(String),

    #[error("SSH tunnel error: {0}")]
    SshTunnel(String),

    #[error("Query error{}: {message}", format_position(*line, *col))]
    QueryFailed {
        message: String,
        line: Option<u32>,
        col: Option<u32>,
        detail: Option<String>,
    },

    #[error("Query was cancelled by user")]
    Cancelled,

    #[error("Session not found: {0}")]
    SessionNotFound(String),

    #[error("Read-only connection: write operations are blocked")]
    ReadOnly,

    #[error("Unsupported operation for engine {engine}: {operation}")]
    Unsupported { engine: String, operation: String },

    #[error("Invalid filter expression: {0}")]
    InvalidFilter(String),

    #[error("Invalid configuration: {0}")]
    InvalidConfig(String),

    #[error("Changeset validation error: {0}")]
    InvalidChangeset(String),

    #[error("Storage error: {0}")]
    Storage(String),

    #[error("Secret vault error: {0}")]
    Vault(String),

    #[error("I/O error: {0}")]
    Io(String),

    #[error("Internal error: {0}")]
    Internal(String),

    /// A checked `UPDATE` / `DELETE` affected a different number of rows than
    /// expected; the whole batch was rolled back (U2-03).
    #[error(
        "Statement #{} affected {actual} row(s) instead of {expected}; all changes were rolled back",
        statement_index + 1
    )]
    AffectedRowsMismatch {
        /// Zero-based index of the statement in the batch.
        statement_index: u32,
        row_key: Option<String>,
        expected: u64,
        actual: u64,
        sql_preview: String,
    },
}

/// Longest SQL text kept in an `AffectedRowsMismatch` error.
const SQL_PREVIEW_CHARS: usize = 300;

impl DbError {
    /// Builds an [`DbError::AffectedRowsMismatch`] with a bounded SQL preview.
    pub fn affected_rows_mismatch(
        statement_index: usize,
        row_key: Option<String>,
        expected: u64,
        actual: u64,
        sql: &str,
    ) -> Self {
        let mut sql_preview: String = sql.chars().take(SQL_PREVIEW_CHARS).collect();
        if sql.chars().nth(SQL_PREVIEW_CHARS).is_some() {
            sql_preview.push('…');
        }
        Self::AffectedRowsMismatch {
            statement_index: u32::try_from(statement_index).unwrap_or(u32::MAX),
            row_key,
            expected,
            actual,
            sql_preview,
        }
    }
}

fn format_position(line: Option<u32>, col: Option<u32>) -> String {
    match (line, col) {
        (Some(l), Some(c)) => format!(" at {l}:{c}"),
        (Some(l), None) => format!(" at line {l}"),
        _ => String::new(),
    }
}

impl From<std::io::Error> for DbError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

impl From<serde_json::Error> for DbError {
    fn from(err: serde_json::Error) -> Self {
        Self::Internal(format!("JSON error: {err}"))
    }
}

/// Structured details of an `AFFECTED_ROWS_MISMATCH` error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AffectedRowsMismatchInfo {
    /// Zero-based index of the statement in the batch.
    pub statement_index: u32,
    pub row_key: Option<String>,
    pub expected: u64,
    pub actual: u64,
    pub sql_preview: String,
}

/// Serializable error payload returned over Tauri IPC.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
    pub line: Option<u32>,
    pub col: Option<u32>,
    pub detail: Option<String>,
    /// Present only for `AFFECTED_ROWS_MISMATCH`. Boxed so `Result<_, ErrorPayload>`
    /// stays small (clippy::result_large_err); serde/specta treat `Box<T>` as `T`.
    #[serde(default)]
    pub affected_rows: Option<Box<AffectedRowsMismatchInfo>>,
}

impl From<DbError> for ErrorPayload {
    fn from(err: DbError) -> Self {
        match err {
            DbError::ConnectionFailed(message) => Self {
                code: "CONNECTION_FAILED".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::AuthFailed(message) => Self {
                code: "AUTH_FAILED".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::SshTunnel(message) => Self {
                code: "SSH_TUNNEL".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::QueryFailed {
                message,
                line,
                col,
                detail,
            } => Self {
                code: "QUERY_FAILED".into(),
                message,
                line,
                col,
                detail,
                affected_rows: None,
            },
            DbError::Cancelled => Self {
                code: "CANCELLED".into(),
                message: "Query was cancelled".into(),
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::SessionNotFound(id) => Self {
                code: "SESSION_NOT_FOUND".into(),
                message: format!("Session not found: {id}"),
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::ReadOnly => Self {
                code: "READ_ONLY".into(),
                message: "Connection is in read-only mode".into(),
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::Unsupported { engine, operation } => Self {
                code: "UNSUPPORTED".into(),
                message: format!("{operation} is not supported by {engine}"),
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::InvalidFilter(message) => Self {
                code: "INVALID_FILTER".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::InvalidConfig(message) => Self {
                code: "INVALID_CONFIG".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::InvalidChangeset(message) => Self {
                code: "INVALID_CHANGESET".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::Storage(message) => Self {
                code: "STORAGE_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::Vault(message) => Self {
                code: "VAULT_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::Io(message) => Self {
                code: "IO_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::Internal(message) => Self {
                code: "INTERNAL_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
                affected_rows: None,
            },
            DbError::AffectedRowsMismatch {
                statement_index,
                row_key,
                expected,
                actual,
                sql_preview,
            } => {
                let message = if actual == 0 {
                    format!(
                        "Statement #{} matched 0 rows (expected {expected}): the row was modified \
                         or deleted by another session, or a trigger skipped the change. All changes \
                         were rolled back.",
                        statement_index + 1
                    )
                } else {
                    format!(
                        "Statement #{} matched {actual} rows instead of {expected}, so the \
                         transaction was rolled back for safety.",
                        statement_index + 1
                    )
                };
                Self {
                    code: "AFFECTED_ROWS_MISMATCH".into(),
                    message,
                    line: None,
                    col: None,
                    detail: Some(sql_preview.clone()),
                    affected_rows: Some(Box::new(AffectedRowsMismatchInfo {
                        statement_index,
                        row_key,
                        expected,
                        actual,
                        sql_preview,
                    })),
                }
            }
        }
    }
}

pub type DbResult<T> = Result<T, DbError>;
