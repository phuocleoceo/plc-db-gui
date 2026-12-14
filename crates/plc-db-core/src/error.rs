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

/// Serializable error payload returned over Tauri IPC.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
    pub line: Option<u32>,
    pub col: Option<u32>,
    pub detail: Option<String>,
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
            },
            DbError::AuthFailed(message) => Self {
                code: "AUTH_FAILED".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::SshTunnel(message) => Self {
                code: "SSH_TUNNEL".into(),
                message,
                line: None,
                col: None,
                detail: None,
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
            },
            DbError::Cancelled => Self {
                code: "CANCELLED".into(),
                message: "Query was cancelled".into(),
                line: None,
                col: None,
                detail: None,
            },
            DbError::SessionNotFound(id) => Self {
                code: "SESSION_NOT_FOUND".into(),
                message: format!("Session not found: {id}"),
                line: None,
                col: None,
                detail: None,
            },
            DbError::ReadOnly => Self {
                code: "READ_ONLY".into(),
                message: "Connection is in read-only mode".into(),
                line: None,
                col: None,
                detail: None,
            },
            DbError::Unsupported { engine, operation } => Self {
                code: "UNSUPPORTED".into(),
                message: format!("{operation} is not supported by {engine}"),
                line: None,
                col: None,
                detail: None,
            },
            DbError::InvalidFilter(message) => Self {
                code: "INVALID_FILTER".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::InvalidConfig(message) => Self {
                code: "INVALID_CONFIG".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::InvalidChangeset(message) => Self {
                code: "INVALID_CHANGESET".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::Storage(message) => Self {
                code: "STORAGE_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::Vault(message) => Self {
                code: "VAULT_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::Io(message) => Self {
                code: "IO_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
            DbError::Internal(message) => Self {
                code: "INTERNAL_ERROR".into(),
                message,
                line: None,
                col: None,
                detail: None,
            },
        }
    }
}

pub type DbResult<T> = Result<T, DbError>;
