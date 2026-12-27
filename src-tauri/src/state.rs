use plc_db_core::{
    ConnectionConfig, DatabaseEngine, DbError, DbResult, DbSession, QueryHistoryEntry, ResultStore,
    SchemaCache,
};
use plc_db_drivers::DriverRegistry;
use plc_db_ssh::SshTunnelManager;
use plc_db_storage::{HybridVault, LocalStore, SecretVault};
use std::collections::HashMap;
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
}

impl AppState {
    pub fn init() -> DbResult<Self> {
        let store = Arc::new(LocalStore::open_default()?);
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
        })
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

    /// Live-updates mutable metadata (environment, color, read_only, name) on any active
    /// session matching `updated.id` so users can edit these while connected (U-28).
    pub async fn sync_connection_metadata(&self, updated: &ConnectionConfig) {
        let mut guard = self.sessions.write().await;
        for entry in guard.values_mut() {
            if entry.config.id == updated.id {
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
