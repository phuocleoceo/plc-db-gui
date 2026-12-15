use plc_db_core::{
    ConnectionConfig, DatabaseEngine, DbError, DbResult, DbSession, ResultStore, SchemaCache,
};
use plc_db_drivers::DriverRegistry;
use plc_db_ssh::SshTunnelManager;
use plc_db_storage::{HybridVault, LocalStore, SecretVault};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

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
    pub schema_cache: Option<SchemaCache>,
    pub schema_version: u64,
    pub server_version: Option<String>,
    pub ssh_tunnel_active: bool,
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
    pub executions: RwLock<HashMap<String, CancellationToken>>,
}

impl AppState {
    pub fn init() -> DbResult<Self> {
        let store = Arc::new(LocalStore::open_default()?);
        let vault = Arc::new(HybridVault::new(store.fallback_vault_path()));
        let drivers = Arc::new(DriverRegistry::new());
        let ssh_tunnels = Arc::new(SshTunnelManager::new());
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
    pub fn hydrate_secrets(&self, mut config: ConnectionConfig) -> ConnectionConfig {
        if config.id.trim().is_empty() {
            return config;
        }
        if config.password.as_deref().is_none_or(str::is_empty) {
            if let Ok(Some(pwd)) = self
                .vault
                .get_secret(&HybridVault::db_password_key(&config.id))
            {
                config.password = Some(pwd);
            }
        }
        if let Some(ssh) = config.ssh_tunnel.as_mut() {
            if ssh.password.as_deref().is_none_or(str::is_empty) {
                if let Ok(Some(pwd)) = self
                    .vault
                    .get_secret(&HybridVault::ssh_password_key(&config.id))
                {
                    ssh.password = Some(pwd);
                }
            }
            if ssh.passphrase.as_deref().is_none_or(str::is_empty) {
                if let Ok(Some(pass)) = self
                    .vault
                    .get_secret(&HybridVault::ssh_passphrase_key(&config.id))
                {
                    ssh.passphrase = Some(pass);
                }
            }
        }
        config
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
        let (existing_meta, resolved_cfg, user_session) = {
            let guard = self.sessions.read().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))?;
            (
                entry.meta_session.clone(),
                entry.resolved_config.clone(),
                Arc::clone(&entry.user_session),
            )
        };

        if let Some(meta) = existing_meta {
            return Ok(meta);
        }

        // Local embedded engines share the file handle
        if matches!(
            resolved_cfg.engine,
            DatabaseEngine::Sqlite | DatabaseEngine::DuckDb
        ) {
            return Ok(user_session);
        }

        // Lazily open a second connection for metadata queries so long user queries
        // never block Object Tree or autocomplete
        let driver = self.drivers.get(resolved_cfg.engine)?;
        let meta = match driver.connect(&resolved_cfg).await {
            Ok(m) => m,
            Err(_) => {
                // Fallback to user_session if server rejects a second connection (e.g. max_connections=1)
                return Ok(user_session);
            }
        };

        let mut guard = self.sessions.write().await;
        if let Some(entry) = guard.get_mut(session_id) {
            if let Some(already) = &entry.meta_session {
                return Ok(Arc::clone(already));
            }
            entry.meta_session = Some(Arc::clone(&meta));
        }
        Ok(meta)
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
            }
        }
    }

    pub async fn register_execution(&self, execution_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        self.executions
            .write()
            .await
            .insert(execution_id.to_string(), token.clone());
        token
    }

    pub async fn unregister_execution(&self, execution_id: &str) {
        self.executions.write().await.remove(execution_id);
    }

    pub async fn cancel_execution(&self, execution_id: &str) -> bool {
        if let Some(token) = self.executions.write().await.remove(execution_id) {
            token.cancel();
            true
        } else {
            false
        }
    }
}
