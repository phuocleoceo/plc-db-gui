use crate::value::DbValue;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Pending inline edits collected on the DataGrid before preview & transactional commit.
#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableChangeSet {
    pub schema: Option<String>,
    pub table: String,
    /// Primary key column names identifying existing rows.
    pub primary_key_columns: Vec<String>,
    #[serde(default)]
    pub inserts: Vec<RowInsert>,
    #[serde(default)]
    pub updates: Vec<RowUpdate>,
    #[serde(default)]
    pub deletes: Vec<RowDelete>,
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
    /// Original primary key values (column -> value) used in `WHERE`.
    pub primary_key: BTreeMap<String, DbValue>,
    /// Modified columns (column -> new value) used in `SET`.
    pub changes: BTreeMap<String, DbValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RowDelete {
    /// Original primary key values (column -> value) used in `WHERE`.
    pub primary_key: BTreeMap<String, DbValue>,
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
