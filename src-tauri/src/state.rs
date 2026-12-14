use plc_db_core::{ConnectionConfig, DbError, DbResult, DbSession, SchemaCache};
use plc_db_drivers::DriverRegistry;
use plc_db_ssh::SshTunnelManager;
use plc_db_storage::{HybridVault, LocalStore, SecretVault};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

/// Metadata about an active open database session.
pub struct ActiveSessionEntry {
    pub session_id: String,
    pub config: ConnectionConfig,
    pub session: Arc<dyn DbSession>,
    pub schema_cache: Option<SchemaCache>,
}

/// Shared Tauri managed state holding active sessions, SSH tunnels,
/// cancellation tokens, local store, and secret vault.
pub struct AppState {
    pub store: Arc<LocalStore>,
    pub vault: Arc<HybridVault>,
    pub drivers: Arc<DriverRegistry>,
    pub ssh_tunnels: Arc<SshTunnelManager>,
    pub sessions: RwLock<HashMap<String, ActiveSessionEntry>>,
    pub executions: RwLock<HashMap<String, CancellationToken>>,
}

impl AppState {
    pub fn init() -> DbResult<Self> {
        let store = Arc::new(LocalStore::open_default()?);
        let vault = Arc::new(HybridVault::new(store.fallback_vault_path()));
        let drivers = Arc::new(DriverRegistry::new());
        let ssh_tunnels = Arc::new(SshTunnelManager::new());

        Ok(Self {
            store,
            vault,
            drivers,
            ssh_tunnels,
            sessions: RwLock::new(HashMap::new()),
            executions: RwLock::new(HashMap::new()),
        })
    }

    /// Hydrates stored secrets (DB password, SSH password/passphrase) from OS Keychain / vault.
    pub fn hydrate_secrets(&self, mut config: ConnectionConfig) -> ConnectionConfig {
        if config.password.is_none() {
            if let Ok(Some(pwd)) = self
                .vault
                .get_secret(&HybridVault::db_password_key(&config.id))
            {
                config.password = Some(pwd);
            }
        }
        if let Some(ssh) = config.ssh_tunnel.as_mut() {
            if ssh.password.is_none() {
                if let Ok(Some(pwd)) = self
                    .vault
                    .get_secret(&HybridVault::ssh_password_key(&config.id))
                {
                    ssh.password = Some(pwd);
                }
            }
            if ssh.passphrase.is_none() {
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

    pub async fn get_session(&self, session_id: &str) -> DbResult<Arc<dyn DbSession>> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .map(|entry| Arc::clone(&entry.session))
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))
    }

    pub async fn get_session_config(&self, session_id: &str) -> DbResult<ConnectionConfig> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .map(|entry| entry.config.clone())
            .ok_or_else(|| DbError::SessionNotFound(session_id.to_string()))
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
