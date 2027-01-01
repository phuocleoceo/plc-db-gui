use crate::changeset::RowIdentityMode;
use crate::value::DbValue;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub is_primary_key: bool,
    /// Optional foreign key reference so the DataGrid can render FK jump icons.
    pub fk_ref_table: Option<String>,
    pub fk_ref_column: Option<String>,
    /// Optional column comment populated from table metadata for grid header tooltips.
    #[serde(default)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<DbValue>>,
    pub rows_affected: Option<u64>,
    pub total_rows: Option<u64>,
    #[serde(default)]
    pub total_rows_estimated: bool,
    pub elapsed_ms: u64,
    pub has_more: bool,
    pub message: Option<String>,
    #[serde(default)]
    pub result_id: Option<String>,
    /// How rows of a table page can be identified for inline edits (`None` for
    /// ad-hoc query results).
    #[serde(default)]
    pub row_identity_mode: Option<RowIdentityMode>,
    /// Key columns for `PrimaryKey` / `UniqueKey` (empty for the other modes).
    #[serde(default)]
    pub row_identity_columns: Vec<String>,
    /// Physical row ids parallel to `rows` (`HiddenRowId` mode only). Kept out
    /// of `columns` / `rows` so grid, copy, export and filters never see them.
    #[serde(default)]
    pub row_locators: Option<Vec<DbValue>>,
    /// Set when the table structure could not be read (editing is then disabled).
    #[serde(default)]
    pub metadata_warning: Option<String>,
}

/// Strategy for row counting in `query_table_page` (U-07).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub enum CountMode {
    #[default]
    None,
    Estimated,
    Exact,
}

/// Limits pushed down into drivers for streaming row retrieval (U-01).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FetchLimits {
    pub max_rows: Option<u32>,
    /// Return complete cell values instead of grid previews (export paths).
    /// Off by default: the grid shows large text / binary cells as previews.
    #[serde(default)]
    pub full_values: bool,
}

/// Keyset pagination cursor for fast deep paging on PK/unique-sorted tables (U-11).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct KeysetCursor {
    pub columns: Vec<String>,
    pub values: Vec<DbValue>,
    pub direction: SortDirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ColumnSort {
    pub column: String,
    pub direction: SortDirection,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ColumnFilter {
    pub column: String,
    /// Excel-like filter expression, e.g. `=10`, `>100`, `~abc`, `NULL`, `IN (1,2,3)`.
    pub expression: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableDataRequest {
    pub schema: Option<String>,
    pub table: String,
    pub limit: u32,
    pub offset: u64,
    #[serde(default)]
    pub sorts: Vec<ColumnSort>,
    #[serde(default)]
    pub filters: Vec<ColumnFilter>,
    /// Optional raw SQL WHERE predicate (without the leading `WHERE` keyword),
    /// combined with `filters` via `AND`.
    #[serde(default)]
    pub raw_where: Option<String>,
    #[serde(default)]
    pub include_total_count: bool,
    #[serde(default)]
    pub count_mode: CountMode,
    #[serde(default)]
    pub keyset_cursor: Option<KeysetCursor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub enum QueryExecutionMode {
    #[default]
    All,
    AtCursor,
    Selection,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteScriptRequest {
    pub session_id: String,
    pub execution_id: String,
    pub sql: String,
    pub mode: QueryExecutionMode,
    pub cursor_offset: Option<u32>,
    pub max_rows_per_result: Option<u32>,
    #[serde(default)]
    pub confirm_dangerous: bool,
}

/// Streaming events pushed from Rust to UI over `tauri::ipc::Channel<QueryExecutionEvent>`.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum QueryExecutionEvent {
    StatementStarted {
        statement_index: u32,
        sql_preview: String,
        start_line: u32,
    },
    ResultSetReady {
        statement_index: u32,
        result_set_index: u32,
        result: QueryResult,
        /// `fetch_more_result_rows` works for this result. It re-runs the
        /// statement, so this is `false` for anything that may write.
        can_load_more: bool,
    },
    Message {
        statement_index: u32,
        text: String,
        elapsed_ms: u64,
        rows_affected: Option<u64>,
    },
    StatementError {
        statement_index: u32,
        message: String,
        line: Option<u32>,
        col: Option<u32>,
    },
    Finished {
        total_elapsed_ms: u64,
        statements_executed: u32,
        cancelled: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExplainResult {
    pub format: String,
    pub plan: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub database: Option<String>,
    pub sql: String,
    pub executed_at: String,
    pub duration_ms: u64,
    pub rows_affected: Option<u64>,
    pub success: bool,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SavedScript {
    pub id: String,
    pub name: String,
    pub folder: Option<String>,
    pub connection_id: Option<String>,
    pub sql: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Result of checking a SQL script for dangerous operations (Prod safety guard).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DangerCheckResult {
    pub is_dangerous: bool,
    pub warnings: Vec<DangerWarning>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DangerWarning {
    pub kind: String,
    pub statement_preview: String,
    pub line: u32,
    pub reason: String,
    #[serde(default)]
    pub target_object: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableCountResult {
    pub count: Option<u64>,
    pub estimated: bool,
    pub timed_out: bool,
    pub elapsed_ms: u64,
}

/// Transaction status of a session with manual commit control (Oracle).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TransactionState {
    /// The session runs in manual-commit mode (COMMIT / ROLLBACK required).
    pub manual: bool,
    /// Uncommitted changes (or row locks) currently exist in the session.
    pub pending: bool,
    /// Number of data-changing statements executed since the last COMMIT / ROLLBACK.
    pub pending_statements: u32,
}
