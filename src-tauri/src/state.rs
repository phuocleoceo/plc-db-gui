use plc_db_core::{
    ConnectionConfig, DatabaseEngine, DbError, DbResult, DbSession, QueryHistoryEntry, ResultStore,
    SchemaCache,
};
use plc_db_drivers::DriverRegistry;
use plc_db_ssh::SshTunnelManager;
use plc_db_storage::{AuditLogRecord, HybridVault, LocalStore, SecretVault};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;

/// After the second (metadata) connection fails, metadata calls share the user
/// session for this long before a new connect attempt: every tree expand, DDL
/// or autocomplete call used to pay a full connect (or connect timeout) again.
const META_RETRY_BACKOFF: Duration = Duration::from_secs(60);

/// Metadata about an active open database session.
///
/// Maintains separate `user_session` (for queries/grid) and lazy `meta_session`
/// (for object tree, schema cache, DDL) so long-running user queries never block
/// UI metadata or autocomplete (U-05).
pub struct ActiveSessionEntry {
    pub session_id: String,
    /// Sanitized connection configuration (live-updated on edit, U-28).
    pub config: ConnectionConfig,
    /// Hydrated configuration (with secrets & local SSH tunnel port) used to lazily
    /// establish `meta_session`.
    pub resolved_config: ConnectionConfig,
    pub user_session: Arc<dyn DbSession>,
    pub meta_session: Option<Arc<dyn DbSession>>,
    /// Serialises lazy creation of `meta_session`, so concurrent first calls
    /// open one connection instead of racing to open several.
    pub meta_connect_lock: Arc<Mutex<()>>,
    /// When the last attempt to open `meta_session` failed (see `META_RETRY_BACKOFF`).
    pub meta_failed_at: Option<Instant>,
    /// Serialises schema cache rebuilds so concurrent tabs share a single build.
    pub schema_build_lock: Arc<Mutex<()>>,
    pub schema_cache: Option<SchemaCache>,
    pub schema_version: u64,
    pub server_version: Option<String>,
    pub ssh_tunnel_active: bool,
}

/// A running, cancellable operation.
pub struct Execution {
    session_id: String,
    cancel: CancellationToken,
}

/// Runs disk / keychain work off the async workers: a keychain prompt can wait for
/// the user, and the local store syncs to disk.
pub async fn blocking<T, W>(work: W) -> DbResult<T>
where
    T: Send + 'static,
    W: FnOnce() -> DbResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| DbError::Internal(e.to_string()))?
}

/// Shared Tauri managed state holding active sessions, SSH tunnels,
/// cancellation tokens, Rust-side ResultStore, local store, and secret vault.
pub struct AppState {
    pub store: Arc<LocalStore>,
    pub vault: Arc<HybridVault>,
    pub drivers: Arc<DriverRegistry>,
    pub ssh_tunnels: Arc<SshTunnelManager>,
    pub result_store: Arc<ResultStore>,
    pub sessions: RwLock<HashMap<String, ActiveSessionEntry>>,
    pub executions: RwLock<HashMap<String, Execution>>,
    /// Paths explicitly chosen by the user via native Rust file dialogs (P0-04).
    pub approved_paths: RwLock<HashSet<PathBuf>>,
}

fn normalize_path_for_check(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            return canon_parent.join(name);
        }
    }
    path.to_path_buf()
}

impl AppState {
    pub fn init() -> DbResult<Self> {
        let store = Arc::new(LocalStore::open_default_with_recovery()?);
        let vault = Arc::new(HybridVault::new(store.fallback_vault_path()));
        let drivers = Arc::new(DriverRegistry::new());
        let ssh_tunnels = Arc::new(SshTunnelManager::new(store.data_dir().join("known_hosts")));
        let result_store = Arc::new(ResultStore::default());

        Ok(Self {
            store,
            vault,
            drivers,
            ssh_tunnels,
            result_store,
            sessions: RwLock::new(HashMap::new()),
            executions: RwLock::new(HashMap::new()),
            approved_paths: RwLock::new(HashSet::new()),
        })
    }

    pub async fn approve_path(&self, path: PathBuf) {
        let normalized = normalize_path_for_check(&path);
        let mut guard = self.approved_paths.write().await;
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(path);
        guard.insert(normalized);
    }

    pub async fn is_path_approved(&self, path: &Path) -> bool {
        let normalized = normalize_path_for_check(path);
        let guard = self.approved_paths.read().await;
        guard.contains(path) || guard.contains(&normalized)
    }

    pub fn is_inside_data_dir(&self, path: &Path) -> bool {
        let data_dir = normalize_path_for_check(self.store.data_dir());
        let candidate = normalize_path_for_check(path);
        candidate == data_dir || candidate.starts_with(&data_dir)
    }

    /// Invalidates cached schema metadata for a session after DDL changes.
    pub async fn invalidate_schema_cache(&self, session_id: &str) {
        let mut guard = self.sessions.write().await;
        if let Some(entry) = guard.get_mut(session_id) {
            entry.schema_cache = None;
        }
    }

    /// Records a backend-enforced audit entry asynchronously without blocking the caller.
    pub async fn record_audit_action(
        &self,
        session_id: &str,
        action: &str,
        summary: impl Into<String>,
        sql_preview: impl Into<String>,
        status: &str,
    ) {
        let cfg = self.get_session_config(session_id).await.ok();
        let (connection_name, environment) = match cfg {
            Some(c) => (
                c.name,
                match c.environment {
                    plc_db_core::EnvironmentTag::Dev => "dev".to_string(),
                    plc_db_core::EnvironmentTag::Staging => "staging".to_string(),
                    plc_db_core::EnvironmentTag::Prod => "prod".to_string(),
                },
            ),
            None => (session_id.to_string(), "dev".to_string()),
        };
        let entry = AuditLogRecord {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            connection_name,
            environment,
            action: action.to_string(),
            summary: summary.into(),
            sql_preview: sql_preview.into().chars().take(500).collect(),
            status: status.to_string(),
            detail: None,
        };
        let store = Arc::clone(&self.store);
        tokio::task::spawn_blocking(move || {
            if let Err(err) = store.record_audit_log(&entry) {
                tracing::warn!("Could not persist backend audit entry: {err}");
            }
        });
    }

    /// Records a backend-enforced audit entry when only `ConnectionConfig` is known (e.g. native CLI backup/restore).
    pub fn record_audit_for_config(
        &self,
        config: &ConnectionConfig,
        action: &str,
        summary: impl Into<String>,
        sql_preview: impl Into<String>,
        status: &str,
        detail: Option<String>,
    ) {
        let environment = match config.environment {
            plc_db_core::EnvironmentTag::Dev => "dev".to_string(),
            plc_db_core::EnvironmentTag::Staging => "staging".to_string(),
            plc_db_core::EnvironmentTag::Prod => "prod".to_string(),
        };
        let entry = AuditLogRecord {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            connection_name: config.name.clone(),
            environment,
            action: action.to_string(),
            summary: summary.into(),
            sql_preview: sql_preview.into().chars().take(500).collect(),
            status: status.to_string(),
            detail,
        };
        let store = Arc::clone(&self.store);
        tokio::task::spawn_blocking(move || {
            if let Err(err) = store.record_audit_log(&entry) {
                tracing::warn!("Could not persist backend audit entry: {err}");
            }
        });
    }

    /// Hydrates stored secrets (DB password, SSH password/passphrase) from OS Keychain / vault.
    pub async fn hydrate_secrets(&self, config: ConnectionConfig) -> DbResult<ConnectionConfig> {
        if config.id.trim().is_empty() {
            return Ok(config);
        }
        let vault = Arc::clone(&self.vault);
        blocking(move || Ok(hydrate_from(&vault, config))).await
    }

    /// Saves a history entry in the background: nothing waits for it.
    pub fn record_history(&self, entry: QueryHistoryEntry) {
        let store = Arc::clone(&self.store);
        tokio::task::spawn_blocking(move || {
            if let Err(err) = store.record_history(&entry) {
                tracing::warn!("Could not save query history: {err}");
            }
        });
    }

    /// Session for a long job that owns its transaction (an import): a connection
    /// of its own, so the job neither blocks the user's queries nor mixes with
    /// their open transaction.
    ///
    /// In-memory databases exist only on their one connection, and a session in
    /// manual-commit mode keeps imported rows pending there: those use the user
    /// session, as does everything when the server refuses another connection.
    pub async fn open_job_session(&self, session_id: &str) -> DbResult<Arc<dyn DbSession>> {
        let (config, user_session) = {
            let guard = self.sessions.read().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
            (
                entry.resolved_config.clone(),
                Arc::clone(&entry.user_session),
            )
        };
        let in_memory = matches!(
            config.engine,
            DatabaseEngine::Sqlite | DatabaseEngine::DuckDb
        ) && config
            .file_path
            .as_deref()
            .or(config.database.as_deref())
            .is_none_or(|p| p.trim().is_empty() || p.contains(":memory:"));
        if in_memory || !config.engine.is_sql() || user_session.transaction_state().manual {
            return Ok(user_session);
        }
        match self.drivers.get(config.engine)?.connect(&config).await {
            Ok(session) => Ok(session),
            Err(err) => {
                tracing::warn!("No separate connection for the job: {err}");
                Ok(user_session)
            }
        }
    }

    /// Returns the primary `user_session` for query execution and data grid paging.
    pub async fn get_session(&self, session_id: &str) -> DbResult<Arc<dyn DbSession>> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .map(|entry| Arc::clone(&entry.user_session))
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))
    }

    /// Returns the dedicated `meta_session` for object tree, schema cache, and DDL (U-05).
    /// Lazily establishes a second connection for networked engines; local embedded engines
    /// (SQLite, DuckDB) reuse `user_session` (which already runs on `spawn_blocking`).
    pub async fn get_meta_session(&self, session_id: &str) -> DbResult<Arc<dyn DbSession>> {
        let (existing_meta, resolved_cfg, user_session, connect_lock, failed_at) = {
            let guard = self.sessions.read().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
            (
                entry.meta_session.clone(),
                entry.resolved_config.clone(),
                Arc::clone(&entry.user_session),
                Arc::clone(&entry.meta_connect_lock),
                entry.meta_failed_at,
            )
        };

        if let Some(meta) = existing_meta {
            return Ok(meta);
        }

        // Engines whose session already multiplexes concurrent calls share it:
        // SQLite / DuckDB (file handle on `spawn_blocking`), and MongoDB / MySQL (a
        // connection pool, so a second client only adds sockets). Redis keeps two:
        // a blocking command (BLPOP) would hold up everything sent after it.
        if matches!(
            resolved_cfg.engine,
            DatabaseEngine::Sqlite
                | DatabaseEngine::DuckDb
                | DatabaseEngine::MongoDb
                | DatabaseEngine::MySql
        ) {
            return Ok(user_session);
        }

        if failed_at.is_some_and(|t| t.elapsed() < META_RETRY_BACKOFF) {
            return Ok(user_session);
        }

        // One connect at a time per session; whoever waited re-checks the entry.
        let _connecting = connect_lock.lock().await;
        {
            let guard = self.sessions.read().await;
            if let Some(entry) = guard.get(session_id) {
                if let Some(meta) = &entry.meta_session {
                    return Ok(Arc::clone(meta));
                }
                if entry
                    .meta_failed_at
                    .is_some_and(|t| t.elapsed() < META_RETRY_BACKOFF)
                {
                    return Ok(user_session);
                }
            }
        }

        // Lazily open a second connection for metadata queries so long user queries
        // never block Object Tree or autocomplete
        let driver = self.drivers.get(resolved_cfg.engine)?;
        let connected = driver.connect(&resolved_cfg).await;

        let mut guard = self.sessions.write().await;
        let Some(entry) = guard.get_mut(session_id) else {
            return connected;
        };
        match connected {
            Ok(meta) => {
                entry.meta_failed_at = None;
                entry.meta_session = Some(Arc::clone(&meta));
                Ok(meta)
            }
            Err(_) => {
                // The server may refuse a second connection (e.g. max_connections=1):
                // share the user session and retry after the backoff.
                entry.meta_failed_at = Some(Instant::now());
                Ok(user_session)
            }
        }
    }

    pub async fn get_session_config(&self, session_id: &str) -> DbResult<ConnectionConfig> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .map(|entry| entry.config.clone())
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))
    }

    pub async fn is_session_read_only(&self, session_id: &str) -> DbResult<bool> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .map(|entry| entry.config.read_only || entry.user_session.is_read_only())
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))
    }

    /// Switches a Redis session to a new DB index (`0..=15`) by reconnecting both
    /// `user_session` and clearing `meta_session` so metadata scans and key edits
    /// always target the selected database (even after automatic reconnects).
    pub async fn switch_redis_db(&self, session_id: &str, db_index: i64) -> DbResult<()> {
        let mut next_cfg = {
            let guard = self.sessions.read().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
            if entry.config.engine != DatabaseEngine::Redis {
                return Err(DbError::Unsupported {
                    engine: entry.config.engine.display_name().into(),
                    operation: "redis_select_db".into(),
                });
            }
            entry.resolved_config.clone()
        };
        next_cfg.redis_db = Some(db_index);
        let driver = self.drivers.get(DatabaseEngine::Redis)?;
        let new_session = driver.connect(&next_cfg).await?;

        let mut guard = self.sessions.write().await;
        if let Some(entry) = guard.get_mut(session_id) {
            entry.user_session = new_session;
            entry.meta_session = None;
            entry.meta_failed_at = None;
            entry.config.redis_db = Some(db_index);
            entry.resolved_config.redis_db = Some(db_index);
        }
        Ok(())
    }

    /// Switches an active SQL session to another database on the same server,
    /// reusing the existing hydrated secrets and active SSH tunnel.
    pub async fn switch_session_database(
        &self,
        session_id: &str,
        database: &str,
    ) -> DbResult<ConnectionConfig> {
        let mut next_cfg = {
            let guard = self.sessions.read().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
            entry.resolved_config.clone()
        };
        next_cfg.database = Some(database.to_string());
        let driver = self.drivers.get(next_cfg.engine)?;
        let new_session = driver.connect(&next_cfg).await?;
        let version = new_session.server_version().await.ok();

        let mut guard = self.sessions.write().await;
        let entry = guard
            .get_mut(session_id)
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
        entry.user_session = new_session;
        entry.meta_session = None;
        entry.meta_failed_at = None;
        entry.schema_cache = None;
        entry.schema_version = 0;
        entry.server_version = version.or_else(|| entry.server_version.clone());
        entry.config.database = Some(database.to_string());
        entry.config.visible_schemas = None;
        entry.resolved_config.database = Some(database.to_string());
        entry.resolved_config.visible_schemas = None;
        Ok(entry.config.clone())
    }

    /// Lightweight healthcheck for an active session (5-second timeout).
    pub async fn ping_session(&self, session_id: &str) -> DbResult<bool> {
        let session = self.get_session(session_id).await?;
        match tokio::time::timeout(Duration::from_secs(5), session.ping()).await {
            Ok(Ok(())) => Ok(true),
            _ => Ok(false),
        }
    }

    /// Re-establishes an active session's underlying database connection (and SSH tunnel
    /// if configured) while preserving the same `session_id` so open tabs stay intact.
    pub async fn reconnect_session(&self, session_id: &str) -> DbResult<ConnectionConfig> {
        let (stored_cfg, current_db, current_redis_db) = {
            let guard = self.sessions.read().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
            (
                entry.config.clone(),
                entry.config.database.clone(),
                entry.config.redis_db,
            )
        };

        let mut resolved = self.hydrate_secrets(stored_cfg.clone()).await?;
        resolved.database = current_db;
        resolved.redis_db = current_redis_db;

        let mut ssh_tunnel_active = false;
        if let Some(ssh) = resolved.ssh_tunnel.clone().filter(|s| s.enabled) {
            self.ssh_tunnels.close_tunnel(session_id).await;
            let remote_host = resolved.effective_host().to_string();
            let remote_port = resolved.effective_port();
            let handle = self
                .ssh_tunnels
                .open_tunnel(session_id, &ssh, &remote_host, remote_port)
                .await?;
            resolved.tls_server_name = Some(remote_host.clone());
            resolved.host = Some("127.0.0.1".into());
            resolved.port = Some(handle.local_port());
            ssh_tunnel_active = true;
        }

        let driver = self.drivers.get(resolved.engine)?;
        let new_session = driver.connect(&resolved).await?;
        let version = new_session.server_version().await.ok();

        let mut guard = self.sessions.write().await;
        let entry = guard
            .get_mut(session_id)
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
        entry.user_session = new_session;
        entry.meta_session = None;
        entry.meta_failed_at = None;
        entry.resolved_config = resolved;
        entry.ssh_tunnel_active = ssh_tunnel_active;
        entry.server_version = version.or_else(|| entry.server_version.clone());
        Ok(entry.config.clone())
    }

    /// Live-updates mutable metadata (environment, color, read_only, name) on any active
    /// session matching `updated.id` so users can edit these while connected (U-28).
    /// When `read_only` is turned OFF on a session whose underlying driver connection was
    /// opened server-side read-only, reconnects that session so writes take effect immediately.
    pub async fn sync_connection_metadata(&self, updated: &ConnectionConfig) {
        let mut sessions_to_reconnect = Vec::new();
        {
            let mut guard = self.sessions.write().await;
            for (sid, entry) in guard.iter_mut() {
                if entry.config.id == updated.id {
                    let clearing_server_ro =
                        !updated.read_only && entry.user_session.is_read_only();
                    entry.config.name = updated.name.clone();
                    entry.config.environment = updated.environment;
                    entry.config.color = updated.color.clone();
                    entry.config.read_only = updated.read_only;
                    entry.resolved_config.read_only = updated.read_only;
                    if entry.config.visible_schemas != updated.visible_schemas {
                        entry.config.visible_schemas = updated.visible_schemas.clone();
                        // Built for the previous selection.
                        entry.schema_cache = None;
                    }
                    if clearing_server_ro {
                        sessions_to_reconnect.push(sid.clone());
                    }
                }
            }
        }
        for sid in sessions_to_reconnect {
            if let Err(err) = self.reconnect_session(&sid).await {
                tracing::warn!(
                    "Could not reconnect session {sid} after disabling read-only mode: {err}"
                );
            }
        }
    }

    pub async fn register_execution(
        &self,
        session_id: &str,
        execution_id: &str,
    ) -> CancellationToken {
        let cancel = CancellationToken::new();
        self.executions.write().await.insert(
            execution_id.to_string(),
            Execution {
                session_id: session_id.to_string(),
                cancel: cancel.clone(),
            },
        );
        cancel
    }

    /// Stops everything still running for a session that is being closed.
    pub async fn cancel_session_executions(&self, session_id: &str) {
        self.executions.write().await.retain(|_, execution| {
            let keep = execution.session_id != session_id;
            if !keep {
                execution.cancel.cancel();
            }
            keep
        });
    }

    pub async fn unregister_execution(&self, execution_id: &str) {
        self.executions.write().await.remove(execution_id);
    }

    pub async fn cancel_execution(&self, execution_id: &str) -> bool {
        if let Some(execution) = self.executions.write().await.remove(execution_id) {
            execution.cancel.cancel();
            true
        } else {
            false
        }
    }
}

fn hydrate_from(vault: &HybridVault, mut config: ConnectionConfig) -> ConnectionConfig {
    let fill = |slot: &mut Option<String>, key: String| {
        if slot.as_deref().is_none_or(str::is_empty) {
            if let Ok(Some(secret)) = vault.get_secret(&key) {
                *slot = Some(secret);
            }
        }
    };
    fill(
        &mut config.password,
        HybridVault::db_password_key(&config.id),
    );
    // A tunnel that is switched off needs no keychain lookups.
    if let Some(ssh) = config.ssh_tunnel.as_mut().filter(|s| s.enabled) {
        fill(&mut ssh.password, HybridVault::ssh_password_key(&config.id));
        fill(
            &mut ssh.passphrase,
            HybridVault::ssh_passphrase_key(&config.id),
        );
    }
    config
}
