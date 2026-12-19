use crate::value::DbValue;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// How existing grid rows are identified in `UPDATE` / `DELETE` statements
/// (the "row identity ladder", UPGRADE-2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub enum RowIdentityMode {
    /// Explicit `PRIMARY KEY` columns.
    #[default]
    PrimaryKey,
    /// A table-wide unique constraint / index whose columns are all `NOT NULL`.
    UniqueKey,
    /// Physical row id (`rowid`, `tableoid + ctid`, `ROWID`) plus the row's
    /// original values as an optimistic check.
    HiddenRowId,
    /// Original values of every comparable column.
    AllColumns,
    /// Columns picked by the user as a key for the current tab.
    VirtualKey,
    /// Views, system objects, or tables whose metadata could not be read.
    ReadOnly,
}

/// Pending inline edits collected on the DataGrid before preview & transactional commit.
#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableChangeSet {
    pub schema: Option<String>,
    pub table: String,
    /// Key column names identifying existing rows (PK / unique key / virtual key).
    pub primary_key_columns: Vec<String>,
    #[serde(default)]
    pub inserts: Vec<RowInsert>,
    #[serde(default)]
    pub updates: Vec<RowUpdate>,
    #[serde(default)]
    pub deletes: Vec<RowDelete>,
    /// Row identification strategy (defaults to `PrimaryKey` for old payloads).
    #[serde(default)]
    pub identity_mode: RowIdentityMode,
    /// Column name -> declared data type, once per changeset, used to decide
    /// which columns may safely appear in a `WHERE` built from original values.
    #[serde(default)]
    pub column_types: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RowInsert {
    pub client_row_id: String,
    pub values: BTreeMap<String, DbValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RowUpdate {
    /// Match values (column -> original value) used in `WHERE`: the key columns
    /// for `PrimaryKey` / `UniqueKey` / `VirtualKey`, otherwise the original values
    /// of the row's columns (the generator keeps only the comparable ones).
    /// The name is kept for backward compatibility.
    pub primary_key: BTreeMap<String, DbValue>,
    /// Modified columns (column -> new value) used in `SET`.
    pub changes: BTreeMap<String, DbValue>,
    /// UI row key, echoed back in `AFFECTED_ROWS_MISMATCH` so the grid can highlight the row.
    #[serde(default)]
    pub row_key: Option<String>,
    /// Physical row id (`HiddenRowId` mode), as returned in `QueryResult.row_locators`.
    #[serde(default)]
    pub row_locator: Option<DbValue>,
    /// Number of rows this statement must affect (`None` = exactly 1). Set only
    /// after the user confirmed "apply to all N matching rows".
    #[serde(default)]
    pub expected_rows: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RowDelete {
    /// Match values (column -> original value) used in `WHERE`; see [`RowUpdate::primary_key`].
    pub primary_key: BTreeMap<String, DbValue>,
    /// UI row key, echoed back in `AFFECTED_ROWS_MISMATCH`.
    #[serde(default)]
    pub row_key: Option<String>,
    /// Physical row id (`HiddenRowId` mode).
    #[serde(default)]
    pub row_locator: Option<DbValue>,
    /// Number of rows this statement must affect (`None` = exactly 1).
    #[serde(default)]
    pub expected_rows: Option<u64>,
}

/// Identifies the single row a Cell Inspector read targets (U2-08). Built by the
/// grid exactly like an update's `WHERE`, so it follows the same identity rules.
#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RowLocator {
    #[serde(default)]
    pub mode: RowIdentityMode,
    /// Key values (key modes) or original values (`HiddenRowId` / `AllColumns`).
    pub match_values: BTreeMap<String, DbValue>,
    /// Physical row id (`HiddenRowId` mode).
    #[serde(default)]
    pub row_locator: Option<DbValue>,
    /// Column name -> declared data type (comparability filter).
    #[serde(default)]
    pub column_types: BTreeMap<String, String>,
}

/// One statement of a checked transaction (U2-03).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedStatement {
    pub sql: String,
    /// `Some(n)`: roll back unless the statement affected exactly `n` rows.
    /// `None`: not checked (INSERT, DDL, import).
    pub expected_rows: Option<u64>,
    /// Forwarded into `AffectedRowsMismatch` so the UI can highlight the row.
    pub row_key: Option<String>,
}

impl CheckedStatement {
    /// An unchecked statement (`expected_rows = None`).
    pub fn unchecked(sql: impl Into<String>) -> Self {
        Self {
            sql: sql.into(),
            expected_rows: None,
            row_key: None,
        }
    }
}

/// Structured result of the changeset generator: statements with their row
/// guards, plus warnings shown in the SQL preview.
#[derive(Debug, Clone, Default)]
pub struct ChangesetPlan {
    pub statements: Vec<CheckedStatement>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChangesetPreview {
    pub statements: Vec<String>,
    pub full_script: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChangesetCommitResult {
    pub statements_executed: u32,
    pub total_rows_affected: u64,
    pub elapsed_ms: u64,
}

impl TableChangeSet {
    pub fn is_empty(&self) -> bool {
        self.inserts.is_empty() && self.updates.is_empty() && self.deletes.is_empty()
    }
}
