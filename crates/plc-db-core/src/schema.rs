use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInfo {
    pub name: String,
    pub size_bytes: Option<u64>,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    pub name: String,
    pub database: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TableKind {
    Table,
    View,
    MaterializedView,
    SystemTable,
    Collection,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableSummary {
    pub schema: Option<String>,
    pub name: String,
    pub kind: TableKind,
    pub row_count_estimate: Option<u64>,
    pub comment: Option<String>,
    /// `true` when this table is a partitioned parent table (e.g. Postgres `relkind = 'p'`,
    /// MySQL/Oracle/MSSQL partitioned table).
    #[serde(default)]
    pub is_partitioned: bool,
    /// Name of the parent partitioned table when this table is a child partition
    /// (e.g. Postgres declarative partition table).
    #[serde(default)]
    pub partition_parent: Option<String>,
}

/// Child partition entry shown in the Structure -> Partitions tab.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PartitionInfo {
    pub schema: Option<String>,
    pub name: String,
    pub strategy: Option<String>,
    pub expression: Option<String>,
    pub row_count_estimate: Option<u64>,
    /// `true` when this partition is an independently queryable table (e.g. Postgres child partition).
    #[serde(default)]
    pub is_table: bool,
}

/// Parent partitioned table link shown on child partition tables.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PartitionParentInfo {
    pub schema: Option<String>,
    pub name: String,
    pub strategy: Option<String>,
    pub expression: Option<String>,
}

/// Lightweight `(schema, name)` table identifier (used for incoming FK lookup).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableRef {
    pub schema: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDef {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub is_primary_key: bool,
    pub is_auto_increment: bool,
    pub comment: Option<String>,
    pub ordinal_position: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryKeyDef {
    pub name: Option<String>,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyDef {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_schema: Option<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    pub on_update: Option<String>,
    pub on_delete: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IndexDef {
    pub name: String,
    pub columns: Vec<String>,
    pub is_unique: bool,
    pub is_primary: bool,
    pub index_type: Option<String>,
    /// Partial / filtered (`WHERE`), expression / function-based, prefix-length,
    /// disabled or invalid index: `columns` alone are not guaranteed unique over
    /// all rows, so it never serves as a row identity key (U2-05).
    #[serde(default)]
    pub is_partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UniqueConstraintDef {
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TriggerDef {
    pub name: String,
    pub table_name: String,
    pub timing: String,
    pub event: String,
    pub definition: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RoutineDef {
    pub schema: Option<String>,
    pub name: String,
    pub kind: String,
    pub return_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SequenceDef {
    pub schema: Option<String>,
    pub name: String,
    pub data_type: Option<String>,
    pub start_value: Option<String>,
    pub increment_by: Option<String>,
    pub last_value: Option<String>,
    pub is_cycle: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TypeDef {
    pub schema: Option<String>,
    pub name: String,
    /// e.g. `"ENUM"`, `"DOMAIN"`, `"COMPOSITE"`, `"OBJECT"`, `"TABLE TYPE"`, `"ALIAS"`
    pub kind: String,
    pub definition: Option<String>,
}

/// Physical row locator an engine exposes for a table (U2-01). Drivers fill it
/// once in `get_table_structure`; the SQL is derived from this kind on the Rust
/// side only, never accepted from the client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HiddenRowIdKind {
    /// SQLite rowid table; `alias` is the first of `_rowid_`, `rowid`, `oid`
    /// that is not shadowed by a real column.
    SqliteRowid { alias: String },
    /// PostgreSQL heap / partitioned table: `tableoid` + `ctid`.
    PgCtid,
    /// Oracle `ROWID`.
    OracleRowid,
    /// DuckDB `rowid` pseudo-column.
    DuckDbRowid,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableStructure {
    pub schema: Option<String>,
    pub name: String,
    pub kind: TableKind,
    pub columns: Vec<ColumnDef>,
    pub primary_key: Option<PrimaryKeyDef>,
    pub foreign_keys: Vec<ForeignKeyDef>,
    pub indexes: Vec<IndexDef>,
    pub unique_constraints: Vec<UniqueConstraintDef>,
    pub triggers: Vec<TriggerDef>,
    pub comment: Option<String>,
    /// Physical row id usable to locate rows of a table without a key
    /// (`None` = not available: views, `WITHOUT ROWID`, foreign tables, MySQL, MSSQL).
    #[serde(default)]
    pub hidden_row_id: Option<HiddenRowIdKind>,
    /// Partitioning strategy description for a partitioned parent table (e.g. `RANGE (created_at)`).
    #[serde(default)]
    pub partition_strategy: Option<String>,
    /// Child partitions belonging to this table (empty for non-partitioned tables).
    #[serde(default)]
    pub partitions: Vec<PartitionInfo>,
    /// Parent partitioned table when this table is itself a child partition.
    #[serde(default)]
    pub partition_parent: Option<PartitionParentInfo>,
}

/// Lightweight schema metadata shipped to frontend CodeMirror 6 autocomplete.
#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SchemaCache {
    pub database: Option<String>,
    pub schemas: Vec<String>,
    pub tables: Vec<CachedTableMeta>,
    /// Monotonically increasing cache version for frontend autocomplete memoization (U-10).
    #[serde(default)]
    pub version: u64,
    /// `true` if some schema queries failed and the cache is incomplete (avoiding DbGate's swallowed errors).
    #[serde(default)]
    pub partial: bool,
    /// Optional diagnostic message when `partial == true`.
    #[serde(default)]
    pub error: Option<String>,
    /// Lightweight per-table fingerprint (`schema.table` -> hash) for incremental refresh (U-10).
    #[serde(default)]
    pub table_hashes: std::collections::HashMap<String, String>,
}

impl SchemaCache {
    /// Keeps only objects of `schemas` (empty: no restriction). Tables without a
    /// schema are kept.
    pub fn retain_schemas(&mut self, schemas: &[String]) {
        if schemas.is_empty() {
            return;
        }
        self.schemas.retain(|s| schemas.contains(s));
        self.tables
            .retain(|t| t.schema.as_ref().is_none_or(|s| schemas.contains(s)));
        retain_fingerprints(&mut self.table_hashes, schemas);
    }
}

/// Keeps only the `schema.table` fingerprints of `schemas` (empty: no restriction).
pub fn retain_fingerprints(
    hashes: &mut std::collections::HashMap<String, String>,
    schemas: &[String],
) {
    if schemas.is_empty() {
        return;
    }
    hashes.retain(|key, _| {
        schemas.iter().any(|s| {
            key.strip_prefix(s.as_str())
                .is_some_and(|rest| rest.starts_with('.'))
        })
    });
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CachedTableMeta {
    pub schema: Option<String>,
    pub name: String,
    pub kind: TableKind,
    pub columns: Vec<CachedColumnMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CachedColumnMeta {
    pub name: String,
    pub data_type: String,
    pub is_primary_key: bool,
}

/// Specification for `CREATE TABLE` preview & execution.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateTableSpec {
    pub schema: Option<String>,
    pub name: String,
    pub columns: Vec<ColumnDef>,
    pub foreign_keys: Vec<ForeignKeyDef>,
    pub indexes: Vec<IndexDef>,
    #[serde(default)]
    pub comment: Option<String>,
}

/// Specification for `ALTER TABLE` preview & execution.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TableAlterSpec {
    pub schema: Option<String>,
    pub table: String,
    pub operations: Vec<TableAlterOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum TableAlterOp {
    RenameTable {
        new_name: String,
    },
    AddColumn {
        column: ColumnDef,
    },
    DropColumn {
        name: String,
    },
    RenameColumn {
        old_name: String,
        new_name: String,
    },
    AlterColumn {
        column: ColumnDef,
    },
    /// Adds, updates, or clears a column comment (`None` or empty string clears it).
    /// `column` carries the full column definition needed by engines like MySQL
    /// that update comments via `ALTER TABLE ... MODIFY COLUMN`.
    SetColumnComment {
        name: String,
        comment: Option<String>,
        #[serde(default)]
        column: Option<ColumnDef>,
    },
    /// Adds, updates, or clears a table comment (`None` or empty string clears it).
    SetTableComment {
        comment: Option<String>,
    },
    AddIndex {
        index: IndexDef,
    },
    DropIndex {
        name: String,
    },
    AddForeignKey {
        fk: ForeignKeyDef,
    },
    DropForeignKey {
        name: String,
    },
    /// Sets or replaces the table's primary key columns.
    SetPrimaryKey {
        #[serde(default)]
        name: Option<String>,
        columns: Vec<String>,
    },
    /// Drops the table's primary key constraint.
    DropPrimaryKey {
        #[serde(default)]
        name: Option<String>,
    },
    /// Adds a unique constraint over one or more columns.
    AddUniqueConstraint {
        constraint: UniqueConstraintDef,
    },
    /// Drops a named unique constraint.
    DropUniqueConstraint {
        name: String,
    },
}

// ---------------------------------------------------------------------------
// Redis & MongoDB specialized schema models (Phase 4)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RedisKeyType {
    String,
    Hash,
    List,
    Set,
    ZSet,
    Stream,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyInfo {
    pub key: String,
    pub key_type: RedisKeyType,
    /// TTL in seconds: -1 means no expiration, -2 means key does not exist.
    pub ttl: i64,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyTreeNode {
    pub segment: String,
    pub full_path: String,
    pub is_leaf: bool,
    pub key_count: u32,
    pub children: Vec<RedisKeyTreeNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum RedisValuePayload {
    String(String),
    Hash(Vec<(String, String)>),
    List(Vec<String>),
    Set(Vec<String>),
    ZSet(Vec<(String, f64)>),
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    pub info: RedisKeyInfo,
    pub value: RedisValuePayload,
    /// Set when `value` is only part of the key (large collection / string) or
    /// was not valid UTF-8: saving it back would destroy data, so the UI keeps
    /// the editor read-only and shows this reason.
    #[serde(default)]
    pub read_only_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MongoCollectionInfo {
    pub database: String,
    pub name: String,
    pub document_count: Option<u64>,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MongoQueryRequest {
    pub database: String,
    pub collection: String,
    /// Raw JSON filter document, e.g. `{"status": "active"}`.
    pub filter_json: Option<String>,
    pub sort_json: Option<String>,
    #[serde(default)]
    pub projection_json: Option<String>,
    pub limit: u64,
    pub skip: u64,
    /// Count matching documents alongside the page. Paging through the same
    /// filter re-uses the first count, so the UI only asks for it once.
    #[serde(default = "default_true")]
    pub with_count: bool,
    /// Shorten long strings, binaries and arrays for list display. The UI
    /// re-reads a document in full (by `_id`) before editing or copying it.
    #[serde(default)]
    pub preview: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MongoDocumentsPage {
    pub documents: Vec<String>,
    pub total_count: Option<u64>,
    pub elapsed_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(schema: Option<&str>, name: &str) -> CachedTableMeta {
        CachedTableMeta {
            schema: schema.map(ToString::to_string),
            name: name.into(),
            kind: TableKind::Table,
            columns: vec![],
        }
    }

    fn sample() -> SchemaCache {
        SchemaCache {
            schemas: vec!["APP".into(), "APP2".into()],
            tables: vec![
                table(Some("APP"), "T"),
                table(Some("APP2"), "T"),
                table(None, "LOOSE"),
            ],
            table_hashes: [("APP.T", "1"), ("APP2.T", "2")]
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn retain_schemas_drops_other_schemas() {
        let mut cache = sample();
        cache.retain_schemas(&["APP".to_string()]);
        assert_eq!(cache.schemas, ["APP"]);
        let names: Vec<&str> = cache.tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["T", "LOOSE"]);
        // `APP` is a prefix of `APP2`, but not the same schema.
        assert_eq!(cache.table_hashes.len(), 1);
        assert!(cache.table_hashes.contains_key("APP.T"));
    }

    #[test]
    fn retain_schemas_without_selection_keeps_everything() {
        let mut cache = sample();
        cache.retain_schemas(&[]);
        assert_eq!(cache.schemas.len(), 2);
        assert_eq!(cache.tables.len(), 3);
        assert_eq!(cache.table_hashes.len(), 2);
    }
}
