use directories::ProjectDirs;
use plc_db_core::{
    ConnectionConfig, ConnectionFolder, DbError, DbResult, QueryHistoryEntry, SavedScript,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::borrow::Cow;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

/// History rows kept per connection (U-31).
const HISTORY_PER_CONNECTION: u32 = 1_000;
/// Prune history once per this many inserts instead of after every statement.
const HISTORY_PRUNE_EVERY: u32 = 50;

/// Longest statement kept in the history (a multi-megabyte INSERT is not something
/// to re-run from there, and every listing would ship it to the UI).
const HISTORY_SQL_CHARS: usize = 100_000;

/// Shortens very long SQL. The end marker is deliberately not valid SQL: running a
/// cut-off statement could do something else (a DELETE that lost its conditions).
fn history_sql(sql: &str) -> Cow<'_, str> {
    match sql.char_indices().nth(HISTORY_SQL_CHARS) {
        None => Cow::Borrowed(sql),
        Some((end, _)) => Cow::Owned(format!(
            "{}\n… [truncated, {} characters in total]",
            &sql[..end],
            sql.chars().count()
        )),
    }
}

/// Auto-saved unsaved SQL tab draft persisted across app restarts.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTabDraft {
    pub tab_id: String,
    pub connection_id: Option<String>,
    pub title: String,
    pub sql: String,
    pub updated_at: String,
}

/// Persisted audit log record for DDL, DML, changesets, drops, truncates, and kills.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogRecord {
    pub id: String,
    pub timestamp: String,
    pub connection_name: String,
    pub environment: String,
    pub action: String,
    pub summary: String,
    pub sql_preview: String,
    pub status: String,
    pub detail: Option<String>,
}

/// Persisted ER diagram layout & table list per connection.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SavedDiagramData {
    pub id: String,
    pub connection_id: String,
    pub name: String,
    pub saved_at: String,
    pub payload_json: String,
}

/// Local SQLite store for connection metadata, folders, query history,
/// saved scripts, and auto-saved workspace drafts.
pub struct LocalStore {
    conn: Mutex<Connection>,
    data_dir: PathBuf,
    history_inserts: AtomicU32,
}

impl LocalStore {
    /// Opens the local store in the OS-standard application data directory.
    pub fn open_default() -> DbResult<Self> {
        let dirs = ProjectDirs::from("dev", "plcdbgui", "plc-db-gui")
            .ok_or_else(|| DbError::Storage("Could not determine OS config directory".into()))?;
        let data_dir = dirs.data_local_dir().to_path_buf();
        Self::open_in_dir(data_dir)
    }

    /// Opens the local store, backing up and recreating the SQLite file if it is corrupted (P1-10).
    pub fn open_default_with_recovery() -> DbResult<Self> {
        match Self::open_default() {
            Ok(store) => Ok(store),
            Err(first_err) => {
                tracing::error!(
                    "Local store open/migration failed ({first_err}); attempting corrupt DB recovery"
                );
                let dirs = ProjectDirs::from("dev", "plcdbgui", "plc-db-gui").ok_or(first_err)?;
                let data_dir = dirs.data_local_dir().to_path_buf();
                let db_path = data_dir.join("plc_db_gui_store.sqlite");
                if db_path.exists() {
                    let ts = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let backup = data_dir.join(format!("plc_db_gui_store.sqlite.corrupt.{ts}"));
                    let _ = fs::rename(&db_path, &backup);
                    let _ = fs::remove_file(data_dir.join("plc_db_gui_store.sqlite-wal"));
                    let _ = fs::remove_file(data_dir.join("plc_db_gui_store.sqlite-shm"));
                }
                Self::open_in_dir(data_dir)
            }
        }
    }

    pub fn open_in_dir(data_dir: PathBuf) -> DbResult<Self> {
        fs::create_dir_all(&data_dir)?;
        let db_path = data_dir.join("plc_db_gui_store.sqlite");
        let conn = Connection::open(&db_path)
            .map_err(|e| DbError::Storage(format!("Failed to open local store: {e}")))?;

        let store = Self {
            conn: Mutex::new(conn),
            data_dir,
            // Start at the threshold so the first insert of a session prunes.
            history_inserts: AtomicU32::new(HISTORY_PRUNE_EVERY - 1),
        };
        store.migrate()?;
        Ok(store)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn fallback_vault_path(&self) -> PathBuf {
        self.data_dir.join("credentials.vault.json")
    }

    fn migrate(&self) -> DbResult<()> {
        const CURRENT_SCHEMA_VERSION: i32 = 2;
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            -- WAL + NORMAL stays crash-safe for the database and drops the
            -- fsync per commit (one history row is written per statement run).
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
            PRAGMA foreign_keys = ON;
            "#,
        )
        .map_err(|e| DbError::Storage(format!("Local store pragma setup failed: {e}")))?;

        let user_version: i32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap_or(0);

        if user_version < CURRENT_SCHEMA_VERSION {
            let tx = conn
                .transaction()
                .map_err(|e| DbError::Storage(format!("Migration transaction failed: {e}")))?;
            tx.execute_batch(
                r#"
            CREATE TABLE IF NOT EXISTS connection_folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                parent_id TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS connections (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                folder_id TEXT,
                engine TEXT NOT NULL,
                config_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS query_history (
                id TEXT PRIMARY KEY,
                connection_id TEXT NOT NULL,
                connection_name TEXT NOT NULL,
                database_name TEXT,
                sql TEXT NOT NULL,
                executed_at TEXT NOT NULL,
                duration_ms INTEGER NOT NULL,
                rows_affected INTEGER,
                success INTEGER NOT NULL,
                error_message TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_history_executed_at ON query_history (executed_at DESC);
            CREATE INDEX IF NOT EXISTS idx_history_conn_executed_at
                ON query_history (connection_id, executed_at DESC);

            CREATE TABLE IF NOT EXISTS saved_scripts (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                folder TEXT,
                connection_id TEXT,
                sql TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS workspace_drafts (
                tab_id TEXT PRIMARY KEY,
                connection_id TEXT,
                title TEXT NOT NULL,
                sql TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS audit_logs (
                id TEXT PRIMARY KEY,
                timestamp TEXT NOT NULL,
                connection_name TEXT NOT NULL,
                environment TEXT NOT NULL,
                action TEXT NOT NULL,
                summary TEXT NOT NULL,
                sql_preview TEXT NOT NULL,
                status TEXT NOT NULL,
                detail TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs (timestamp DESC);

            CREATE TABLE IF NOT EXISTS saved_diagrams (
                id TEXT PRIMARY KEY,
                connection_id TEXT NOT NULL,
                name TEXT NOT NULL,
                saved_at TEXT NOT NULL,
                payload_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_saved_diagrams_conn ON saved_diagrams (connection_id, saved_at DESC);

            CREATE TABLE IF NOT EXISTS starred_history (
                history_id TEXT PRIMARY KEY,
                starred_at TEXT NOT NULL
            );
            "#,
            )
            .map_err(|e| DbError::Storage(format!("Local store migration failed: {e}")))?;
            tx.execute_batch(&format!("PRAGMA user_version = {CURRENT_SCHEMA_VERSION};"))
                .map_err(|e| DbError::Storage(format!("Failed to bump user_version: {e}")))?;
            tx.commit()
                .map_err(|e| DbError::Storage(format!("Migration commit failed: {e}")))?;
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Connection Folders
    // -----------------------------------------------------------------------

    pub fn list_folders(&self) -> DbResult<Vec<ConnectionFolder>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, parent_id, sort_order FROM connection_folders ORDER BY sort_order ASC, name ASC",
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(ConnectionFolder {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    parent_id: row.get(2)?,
                    sort_order: row.get(3)?,
                })
            })
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn upsert_folder(&self, folder: &ConnectionFolder) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO connection_folders (id, name, parent_id, sort_order)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                parent_id = excluded.parent_id,
                sort_order = excluded.sort_order
            "#,
            params![folder.id, folder.name, folder.parent_id, folder.sort_order],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn delete_folder(&self, id: &str) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            "UPDATE connections SET folder_id = NULL WHERE folder_id = ?1",
            params![id],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute("DELETE FROM connection_folders WHERE id = ?1", params![id])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Connections (always stored sanitized — secrets live in HybridVault)
    // -----------------------------------------------------------------------

    pub fn list_connections(&self) -> DbResult<Vec<ConnectionConfig>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut stmt = conn
            .prepare("SELECT config_json FROM connections ORDER BY name ASC")
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let mut out = Vec::new();
        for json in rows {
            let raw = json.map_err(|e| DbError::Storage(e.to_string()))?;
            let cfg: ConnectionConfig = serde_json::from_str(&raw)?;
            out.push(cfg);
        }
        Ok(out)
    }

    pub fn get_connection(&self, id: &str) -> DbResult<Option<ConnectionConfig>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut stmt = conn
            .prepare("SELECT config_json FROM connections WHERE id = ?1")
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut rows = stmt
            .query(params![id])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        if let Some(row) = rows.next().map_err(|e| DbError::Storage(e.to_string()))? {
            let raw: String = row.get(0).map_err(|e| DbError::Storage(e.to_string()))?;
            Ok(Some(serde_json::from_str(&raw)?))
        } else {
            Ok(None)
        }
    }

    pub fn upsert_connection(&self, config: &ConnectionConfig) -> DbResult<()> {
        let sanitized = config.sanitized();
        let json = serde_json::to_string(&sanitized)?;
        let engine_str = serde_json::to_string(&sanitized.engine)?;
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO connections (id, name, folder_id, engine, config_json, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                folder_id = excluded.folder_id,
                engine = excluded.engine,
                config_json = excluded.config_json,
                updated_at = excluded.updated_at
            "#,
            params![
                sanitized.id,
                sanitized.name,
                sanitized.folder_id,
                engine_str,
                json,
                sanitized.created_at,
                sanitized.updated_at,
            ],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn delete_connection(&self, id: &str) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute("DELETE FROM connections WHERE id = ?1", params![id])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Query History
    // -----------------------------------------------------------------------

    pub fn record_history(&self, entry: &QueryHistoryEntry) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO query_history
                (id, connection_id, connection_name, database_name, sql, executed_at, duration_ms, rows_affected, success, error_message)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            "#,
            params![
                entry.id,
                entry.connection_id,
                entry.connection_name,
                entry.database,
                history_sql(&entry.sql),
                entry.executed_at,
                entry.duration_ms as i64,
                entry.rows_affected.map(|v| v as i64),
                if entry.success { 1 } else { 0 },
                entry.error_message,
            ],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;

        // U-31: keep up to HISTORY_PER_CONNECTION entries per connection. The
        // prune is amortised (a script of 5,000 statements used to run 5,000
        // of them), so a connection briefly holds at most PRUNE_EVERY extra rows.
        let n = self.history_inserts.fetch_add(1, Ordering::Relaxed) + 1;
        if n.is_multiple_of(HISTORY_PRUNE_EVERY) {
            let _ = conn.execute(
                r#"
                DELETE FROM query_history
                WHERE connection_id = ?1
                  AND id NOT IN (SELECT history_id FROM starred_history)
                  AND executed_at < (
                    SELECT executed_at FROM query_history
                    WHERE connection_id = ?1
                    ORDER BY executed_at DESC
                    LIMIT 1 OFFSET ?2
                  )
                "#,
                params![entry.connection_id, HISTORY_PER_CONNECTION - 1],
            );
        }
        Ok(())
    }

    pub fn list_history(
        &self,
        search: Option<&str>,
        connection_id: Option<&str>,
        limit: u32,
    ) -> DbResult<Vec<QueryHistoryEntry>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let pattern = search.map(|s| format!("%{s}%"));
        let mut stmt = conn
            .prepare(
                r#"
                SELECT id, connection_id, connection_name, database_name, sql, executed_at,
                       duration_ms, rows_affected, success, error_message
                FROM query_history
                WHERE (?1 IS NULL OR sql LIKE ?1)
                  AND (?2 IS NULL OR connection_id = ?2)
                ORDER BY executed_at DESC
                LIMIT ?3
                "#,
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let rows = stmt
            .query_map(params![pattern, connection_id, limit as i64], |row| {
                Ok(QueryHistoryEntry {
                    id: row.get(0)?,
                    connection_id: row.get(1)?,
                    connection_name: row.get(2)?,
                    database: row.get(3)?,
                    sql: row.get(4)?,
                    executed_at: row.get(5)?,
                    duration_ms: row.get::<_, i64>(6)? as u64,
                    rows_affected: row.get::<_, Option<i64>>(7)?.map(|v| v as u64),
                    success: row.get::<_, i64>(8)? != 0,
                    error_message: row.get(9)?,
                })
            })
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn clear_history(&self) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute("DELETE FROM query_history", [])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Saved Scripts
    // -----------------------------------------------------------------------

    pub fn list_saved_scripts(&self) -> DbResult<Vec<SavedScript>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, folder, connection_id, sql, created_at, updated_at FROM saved_scripts ORDER BY updated_at DESC",
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(SavedScript {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    folder: row.get(2)?,
                    connection_id: row.get(3)?,
                    sql: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn upsert_saved_script(&self, script: &SavedScript) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO saved_scripts (id, name, folder, connection_id, sql, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                folder = excluded.folder,
                connection_id = excluded.connection_id,
                sql = excluded.sql,
                updated_at = excluded.updated_at
            "#,
            params![
                script.id,
                script.name,
                script.folder,
                script.connection_id,
                script.sql,
                script.created_at,
                script.updated_at,
            ],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn delete_saved_script(&self, id: &str) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute("DELETE FROM saved_scripts WHERE id = ?1", params![id])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Auto-Saved Workspace Drafts
    // -----------------------------------------------------------------------

    pub fn list_drafts(&self) -> DbResult<Vec<WorkspaceTabDraft>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut stmt = conn
            .prepare(
                "SELECT tab_id, connection_id, title, sql, updated_at FROM workspace_drafts ORDER BY updated_at DESC",
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(WorkspaceTabDraft {
                    tab_id: row.get(0)?,
                    connection_id: row.get(1)?,
                    title: row.get(2)?,
                    sql: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })
            .map_err(|e| DbError::Storage(e.to_string()))?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn upsert_draft(&self, draft: &WorkspaceTabDraft) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO workspace_drafts (tab_id, connection_id, title, sql, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(tab_id) DO UPDATE SET
                connection_id = excluded.connection_id,
                title = excluded.title,
                sql = excluded.sql,
                updated_at = excluded.updated_at
            "#,
            params![
                draft.tab_id,
                draft.connection_id,
                draft.title,
                draft.sql,
                draft.updated_at,
            ],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn delete_draft(&self, tab_id: &str) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            "DELETE FROM workspace_drafts WHERE tab_id = ?1",
            params![tab_id],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Audit Logs
    // -----------------------------------------------------------------------

    pub fn record_audit_log(&self, entry: &AuditLogRecord) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO audit_logs
                (id, timestamp, connection_name, environment, action, summary, sql_preview, status, detail)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            "#,
            params![
                entry.id,
                entry.timestamp,
                entry.connection_name,
                entry.environment,
                entry.action,
                entry.summary,
                entry.sql_preview,
                entry.status,
                entry.detail,
            ],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;

        // Retain at most 10,000 newest audit rows (P1-10).
        const MAX_AUDIT_LOGS: i64 = 10_000;
        let _ = conn.execute(
            r#"
            DELETE FROM audit_logs
            WHERE id NOT IN (
                SELECT id FROM audit_logs
                ORDER BY timestamp DESC
                LIMIT ?1
            )
            "#,
            params![MAX_AUDIT_LOGS],
        );
        Ok(())
    }

    pub fn list_audit_logs(&self, limit: u32) -> DbResult<Vec<AuditLogRecord>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let cap = limit.clamp(1, 5_000) as i64;
        let mut stmt = conn
            .prepare(
                "SELECT id, timestamp, connection_name, environment, action, summary, sql_preview, status, detail
                 FROM audit_logs ORDER BY timestamp DESC LIMIT ?1",
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![cap], |row| {
                Ok(AuditLogRecord {
                    id: row.get(0)?,
                    timestamp: row.get(1)?,
                    connection_name: row.get(2)?,
                    environment: row.get(3)?,
                    action: row.get(4)?,
                    summary: row.get(5)?,
                    sql_preview: row.get(6)?,
                    status: row.get(7)?,
                    detail: row.get(8)?,
                })
            })
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn clear_audit_logs(&self) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute("DELETE FROM audit_logs", [])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Saved ER Diagrams
    // -----------------------------------------------------------------------

    pub fn list_saved_diagrams(
        &self,
        connection_id: Option<&str>,
    ) -> DbResult<Vec<SavedDiagramData>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        if let Some(cid) = connection_id {
            let mut stmt = conn
                .prepare(
                    "SELECT id, connection_id, name, saved_at, payload_json
                     FROM saved_diagrams WHERE connection_id = ?1 ORDER BY saved_at DESC",
                )
                .map_err(|e| DbError::Storage(e.to_string()))?;
            let rows = stmt
                .query_map(params![cid], |row| {
                    Ok(SavedDiagramData {
                        id: row.get(0)?,
                        connection_id: row.get(1)?,
                        name: row.get(2)?,
                        saved_at: row.get(3)?,
                        payload_json: row.get(4)?,
                    })
                })
                .map_err(|e| DbError::Storage(e.to_string()))?;
            for item in rows {
                out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id, connection_id, name, saved_at, payload_json
                     FROM saved_diagrams ORDER BY saved_at DESC",
                )
                .map_err(|e| DbError::Storage(e.to_string()))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(SavedDiagramData {
                        id: row.get(0)?,
                        connection_id: row.get(1)?,
                        name: row.get(2)?,
                        saved_at: row.get(3)?,
                        payload_json: row.get(4)?,
                    })
                })
                .map_err(|e| DbError::Storage(e.to_string()))?;
            for item in rows {
                out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
            }
        }
        Ok(out)
    }

    pub fn upsert_saved_diagram(&self, diagram: &SavedDiagramData) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO saved_diagrams (id, connection_id, name, saved_at, payload_json)
            VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(id) DO UPDATE SET
                connection_id = excluded.connection_id,
                name = excluded.name,
                saved_at = excluded.saved_at,
                payload_json = excluded.payload_json
            "#,
            params![
                diagram.id,
                diagram.connection_id,
                diagram.name,
                diagram.saved_at,
                diagram.payload_json,
            ],
        )
        .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn delete_saved_diagram(&self, id: &str) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        conn.execute("DELETE FROM saved_diagrams WHERE id = ?1", params![id])
            .map_err(|e| DbError::Storage(e.to_string()))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Starred Query History
    // -----------------------------------------------------------------------

    pub fn list_starred_history(&self) -> DbResult<Vec<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut stmt = conn
            .prepare("SELECT history_id FROM starred_history ORDER BY starred_at DESC")
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| DbError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| DbError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn set_starred_history(
        &self,
        history_id: &str,
        starred: bool,
        starred_at: &str,
    ) -> DbResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| DbError::Storage(e.to_string()))?;
        if starred {
            conn.execute(
                "INSERT OR REPLACE INTO starred_history (history_id, starred_at) VALUES (?1, ?2)",
                params![history_id, starred_at],
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;
        } else {
            conn.execute(
                "DELETE FROM starred_history WHERE history_id = ?1",
                params![history_id],
            )
            .map_err(|e| DbError::Storage(e.to_string()))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(i: usize, conn: &str) -> QueryHistoryEntry {
        QueryHistoryEntry {
            id: format!("{conn}-{i}"),
            connection_id: conn.into(),
            connection_name: conn.into(),
            database: None,
            sql: format!("SELECT {i}"),
            executed_at: format!("2026-01-01T00:00:{i:06}Z"),
            duration_ms: 1,
            rows_affected: None,
            success: true,
            error_message: None,
        }
    }

    fn count(store: &LocalStore, conn_id: &str) -> u32 {
        let conn = store.conn.lock().unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM query_history WHERE connection_id = ?1",
            params![conn_id],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn very_long_history_sql_is_cut_and_marked() {
        assert_eq!(history_sql("SELECT 1"), "SELECT 1");
        let long = "é".repeat(HISTORY_SQL_CHARS + 1);
        let cut = history_sql(&long);
        assert!(cut.ends_with("… [truncated, 100001 characters in total]"));
        assert!(cut.chars().count() < HISTORY_SQL_CHARS + 60);
    }

    #[test]
    fn history_prune_is_amortised_and_keeps_newest() {
        let dir = std::env::temp_dir().join(format!("plc-store-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = LocalStore::open_in_dir(dir.clone()).unwrap();

        let total = (HISTORY_PER_CONNECTION + 3 * HISTORY_PRUNE_EVERY) as usize;
        for i in 0..total {
            store.record_history(&entry(i, "a")).unwrap();
        }
        store.record_history(&entry(0, "b")).unwrap();

        let kept = count(&store, "a");
        assert!(kept >= HISTORY_PER_CONNECTION);
        assert!(kept < HISTORY_PER_CONNECTION + HISTORY_PRUNE_EVERY);
        assert_eq!(count(&store, "b"), 1);

        // The newest entry always survives a prune.
        let conn = store.conn.lock().unwrap();
        let newest: String = conn
            .query_row(
                "SELECT id FROM query_history WHERE connection_id = 'a' ORDER BY executed_at DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(newest, format!("a-{}", total - 1));
        drop(conn);
        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_diagrams_and_starred_history_persist_in_sqlite() {
        let dir = std::env::temp_dir().join(format!("plc-store-extra-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = LocalStore::open_in_dir(dir.clone()).unwrap();

        store
            .record_audit_log(&AuditLogRecord {
                id: "a1".into(),
                timestamp: "2026-06-01T00:00:00Z".into(),
                connection_name: "local-pg".into(),
                environment: "dev".into(),
                action: "DDL".into(),
                summary: "Created table users".into(),
                sql_preview: "CREATE TABLE users (id INT)".into(),
                status: "success".into(),
                detail: None,
            })
            .unwrap();
        assert_eq!(store.list_audit_logs(50).unwrap().len(), 1);
        store.clear_audit_logs().unwrap();
        assert!(store.list_audit_logs(50).unwrap().is_empty());

        store
            .upsert_saved_diagram(&SavedDiagramData {
                id: "d1".into(),
                connection_id: "c1".into(),
                name: "Core".into(),
                saved_at: "2026-06-01T00:00:00Z".into(),
                payload_json: "{\"tables\":[]}".into(),
            })
            .unwrap();
        assert_eq!(store.list_saved_diagrams(Some("c1")).unwrap().len(), 1);
        store.delete_saved_diagram("d1").unwrap();
        assert!(store.list_saved_diagrams(Some("c1")).unwrap().is_empty());

        store
            .set_starred_history("h1", true, "2026-06-01T00:00:00Z")
            .unwrap();
        assert_eq!(store.list_starred_history().unwrap(), vec!["h1"]);
        store
            .set_starred_history("h1", false, "2026-06-01T00:00:01Z")
            .unwrap();
        assert!(store.list_starred_history().unwrap().is_empty());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }
}
