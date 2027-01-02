use crate::state::{blocking, ActiveSessionEntry, AppState};
use chrono::Utc;
use plc_db_core::{
    parse_connection_uri, ConnectionConfig, ConnectionFolder, ConnectionTestResult, DatabaseEngine,
    EnvironmentTag, ErrorPayload, ParsedConnectionUri, SshHostKeyInfo,
};
use plc_db_storage::{HybridVault, SecretVault};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub host_name: String,
    pub port: u16,
    pub user: Option<String>,
    pub identity_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionInfo {
    pub session_id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub engine: DatabaseEngine,
    pub environment: EnvironmentTag,
    pub color: Option<String>,
    pub database: Option<String>,
    pub read_only: bool,
    pub server_version: Option<String>,
    pub ssh_tunnel_active: bool,
}

#[tauri::command]
#[specta::specta]
pub async fn list_connections(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionConfig>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.list_connections())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn save_connection(
    state: State<'_, AppState>,
    mut config: ConnectionConfig,
) -> Result<ConnectionConfig, ErrorPayload> {
    let now = Utc::now().to_rfc3339();
    if config.id.trim().is_empty() {
        config.id = Uuid::new_v4().to_string();
        config.created_at = now.clone();
    }
    config.updated_at = now;

    let (store, vault) = (Arc::clone(&state.store), Arc::clone(&state.vault));
    let sanitized = blocking(move || {
        // Persist secrets in OS Keychain / AES-GCM fallback vault
        let save = |key: String, secret: &Option<String>| match secret.as_deref() {
            Some(secret) if !secret.is_empty() => vault.set_secret(&key, secret).map(|()| true),
            _ => Ok(false),
        };
        if save(HybridVault::db_password_key(&config.id), &config.password)? {
            config.has_password = true;
        }
        if let Some(ssh) = &config.ssh_tunnel {
            save(HybridVault::ssh_password_key(&config.id), &ssh.password)?;
            save(HybridVault::ssh_passphrase_key(&config.id), &ssh.passphrase)?;
        }
        let sanitized = config.sanitized();
        store.upsert_connection(&sanitized)?;
        Ok(sanitized)
    })
    .await?;
    // U-28: Apply environment / color / read-only edits live to open sessions
    state.sync_connection_metadata(&sanitized).await;
    Ok(sanitized)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<(), ErrorPayload> {
    let (store, vault) = (Arc::clone(&state.store), Arc::clone(&state.vault));
    blocking(move || {
        for key in [
            HybridVault::db_password_key(&connection_id),
            HybridVault::ssh_password_key(&connection_id),
            HybridVault::ssh_passphrase_key(&connection_id),
        ] {
            let _ = vault.delete_secret(&key);
        }
        store.delete_connection(&connection_id)
    })
    .await
    .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_folders(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionFolder>, ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.list_folders())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn save_folder(
    state: State<'_, AppState>,
    mut folder: ConnectionFolder,
) -> Result<ConnectionFolder, ErrorPayload> {
    if folder.id.trim().is_empty() {
        folder.id = Uuid::new_v4().to_string();
    }
    let store = Arc::clone(&state.store);
    blocking(move || store.upsert_folder(&folder).map(|()| folder))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_folder(
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<(), ErrorPayload> {
    let store = Arc::clone(&state.store);
    blocking(move || store.delete_folder(&folder_id))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn parse_uri(uri: String) -> Result<ParsedConnectionUri, ErrorPayload> {
    parse_connection_uri(&uri).map_err(Into::into)
}

/// Remembers the key of an SSH host after the user compared its fingerprint.
#[tauri::command]
#[specta::specta]
pub async fn trust_ssh_host_key(
    state: State<'_, AppState>,
    info: SshHostKeyInfo,
) -> Result<(), ErrorPayload> {
    let tunnels = Arc::clone(&state.ssh_tunnels);
    blocking(move || tunnels.trust_host_key(&info))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn test_connection(
    state: State<'_, AppState>,
    config: ConnectionConfig,
) -> Result<ConnectionTestResult, ErrorPayload> {
    let mut resolved = state.hydrate_secrets(config).await?;
    let driver = state.drivers.get(resolved.engine)?;
    let temp_tunnel_id = format!("test-{}", Uuid::new_v4());
    let mut opened_tunnel = false;

    if let Some(ssh) = resolved.ssh_tunnel.clone().filter(|s| s.enabled) {
        let remote_host = resolved.effective_host().to_string();
        let remote_port = resolved.effective_port();
        let handle = state
            .ssh_tunnels
            .open_tunnel(&temp_tunnel_id, &ssh, &remote_host, remote_port)
            .await
            .map_err(ErrorPayload::from)?;
        resolved.tls_server_name = Some(remote_host.clone());
        resolved.host = Some("127.0.0.1".into());
        resolved.port = Some(handle.local_port());
        opened_tunnel = true;
    }

    let res = driver.test_connection(&resolved).await;

    if opened_tunnel {
        state.ssh_tunnels.close_tunnel(&temp_tunnel_id).await;
    }

    res.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn connect_session(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<ActiveSessionInfo, ErrorPayload> {
    let store = Arc::clone(&state.store);
    let id = connection_id.clone();
    let stored = blocking(move || store.get_connection(&id))
        .await?
        .ok_or_else(|| {
            ErrorPayload::new("NOT_FOUND", format!("Connection {connection_id} not found"))
        })?;

    let mut resolved = state.hydrate_secrets(stored.clone()).await?;
    if stored.has_password && resolved.password.as_deref().is_none_or(str::is_empty) {
        return Err(ErrorPayload::new(
            "VAULT_ERROR",
            format!(
                "Saved password for '{}' could not be loaded from keychain/vault. Please edit the connection and re-enter the password.",
                stored.name
            ),
        ));
    }
    let driver = state.drivers.get(resolved.engine)?;
    let session_id = Uuid::new_v4().to_string();
    let mut ssh_tunnel_active = false;

    if let Some(ssh) = resolved.ssh_tunnel.clone().filter(|s| s.enabled) {
        let remote_host = resolved.effective_host().to_string();
        let remote_port = resolved.effective_port();
        let handle = state
            .ssh_tunnels
            .open_tunnel(&session_id, &ssh, &remote_host, remote_port)
            .await
            .map_err(ErrorPayload::from)?;
        resolved.tls_server_name = Some(remote_host.clone());
        resolved.host = Some("127.0.0.1".into());
        resolved.port = Some(handle.local_port());
        ssh_tunnel_active = true;
    }

    let session = match driver.connect(&resolved).await {
        Ok(s) => s,
        Err(err) => {
            if ssh_tunnel_active {
                state.ssh_tunnels.close_tunnel(&session_id).await;
            }
            return Err(err.into());
        }
    };

    let server_version = session.server_version().await.ok();

    let info = ActiveSessionInfo {
        session_id: session_id.clone(),
        connection_id: stored.id.clone(),
        connection_name: stored.name.clone(),
        engine: stored.engine,
        environment: stored.environment,
        color: stored.color.clone(),
        database: stored.database.clone(),
        read_only: stored.read_only,
        server_version: server_version.clone(),
        ssh_tunnel_active,
    };

    state.sessions.write().await.insert(
        session_id.clone(),
        ActiveSessionEntry {
            session_id,
            config: stored.sanitized(),
            resolved_config: resolved,
            user_session: session,
            meta_session: None,
            meta_connect_lock: Default::default(),
            meta_failed_at: None,
            schema_build_lock: Default::default(),
            schema_cache: None,
            schema_version: 0,
            server_version,
            ssh_tunnel_active,
        },
    );

    Ok(info)
}

#[tauri::command]
#[specta::specta]
pub async fn disconnect_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), ErrorPayload> {
    // Before anything else: a rollback below waits for the running statement.
    state.cancel_session_executions(&session_id).await;
    let removed = state.sessions.write().await.remove(&session_id);
    // Uncommitted Oracle work is discarded explicitly (the UI asks first) rather
    // than relying on server-side behaviour when the socket closes.
    if let Some(entry) = removed {
        if entry.user_session.transaction_state().pending {
            let _ = entry.user_session.rollback().await;
        }
    }
    state.result_store.release_session(&session_id).await;
    state.ssh_tunnels.close_tunnel(&session_id).await;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn switch_session_database(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
) -> Result<ActiveSessionInfo, ErrorPayload> {
    state.cancel_session_executions(&session_id).await;
    state.result_store.release_session(&session_id).await;
    let updated = state
        .switch_session_database(&session_id, &database)
        .await
        .map_err(ErrorPayload::from)?;
    let sessions = state.sessions.read().await;
    let entry = sessions
        .get(&session_id)
        .ok_or_else(|| ErrorPayload::new("NOT_FOUND", format!("Session {session_id} not found")))?;
    Ok(ActiveSessionInfo {
        session_id: entry.session_id.clone(),
        connection_id: updated.id,
        connection_name: updated.name,
        engine: updated.engine,
        environment: updated.environment,
        color: updated.color,
        database: updated.database,
        read_only: updated.read_only,
        server_version: entry.server_version.clone(),
        ssh_tunnel_active: entry.ssh_tunnel_active,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn ping_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, ErrorPayload> {
    state
        .ping_session(&session_id)
        .await
        .map_err(ErrorPayload::from)
}

#[tauri::command]
#[specta::specta]
pub async fn reconnect_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<ActiveSessionInfo, ErrorPayload> {
    state.cancel_session_executions(&session_id).await;
    state.result_store.release_session(&session_id).await;
    let updated = state
        .reconnect_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let sessions = state.sessions.read().await;
    let entry = sessions
        .get(&session_id)
        .ok_or_else(|| ErrorPayload::new("NOT_FOUND", format!("Session {session_id} not found")))?;
    Ok(ActiveSessionInfo {
        session_id: entry.session_id.clone(),
        connection_id: updated.id,
        connection_name: updated.name,
        engine: updated.engine,
        environment: updated.environment,
        color: updated.color,
        database: updated.database,
        read_only: updated.read_only,
        server_version: entry.server_version.clone(),
        ssh_tunnel_active: entry.ssh_tunnel_active,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn list_ssh_config_hosts() -> Result<Vec<SshConfigHost>, ErrorPayload> {
    blocking(|| {
        let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
        else {
            return Ok(vec![]);
        };
        let path = std::path::PathBuf::from(home).join(".ssh").join("config");
        let Ok(content) = std::fs::read_to_string(&path) else {
            return Ok(vec![]);
        };
        let mut hosts: Vec<SshConfigHost> = Vec::new();
        let mut current: Option<SshConfigHost> = None;

        for raw_line in content.lines() {
            let line = raw_line.split('#').next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            let mut parts = line.split_whitespace();
            let Some(key) = parts.next() else {
                continue;
            };
            let rest = parts.collect::<Vec<_>>().join(" ");
            if rest.is_empty() {
                continue;
            }
            if key.eq_ignore_ascii_case("Host") {
                if let Some(prev) = current.take() {
                    if !prev.alias.contains('*') && !prev.alias.contains('?') {
                        hosts.push(prev);
                    }
                }
                let first_alias = rest.split_whitespace().next().unwrap_or("").to_string();
                if !first_alias.is_empty() {
                    current = Some(SshConfigHost {
                        alias: first_alias.clone(),
                        host_name: first_alias,
                        port: 22,
                        user: None,
                        identity_file: None,
                    });
                }
            } else if let Some(entry) = current.as_mut() {
                if key.eq_ignore_ascii_case("HostName") {
                    entry.host_name = rest;
                } else if key.eq_ignore_ascii_case("Port") {
                    if let Ok(p) = rest.parse::<u16>() {
                        entry.port = p;
                    }
                } else if key.eq_ignore_ascii_case("User") {
                    entry.user = Some(rest);
                } else if key.eq_ignore_ascii_case("IdentityFile") {
                    let expanded = if let Some(stripped) =
                        rest.strip_prefix("~/").or_else(|| rest.strip_prefix("~\\"))
                    {
                        std::env::var_os("HOME")
                            .or_else(|| std::env::var_os("USERPROFILE"))
                            .map(|h| {
                                std::path::PathBuf::from(h)
                                    .join(stripped)
                                    .to_string_lossy()
                                    .into_owned()
                            })
                            .unwrap_or_else(|| rest.clone())
                    } else {
                        rest
                    };
                    entry.identity_file = Some(expanded);
                }
            }
        }
        if let Some(last) = current {
            if !last.alias.contains('*') && !last.alias.contains('?') {
                hosts.push(last);
            }
        }
        Ok(hosts)
    })
    .await
    .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_active_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<ActiveSessionInfo>, ErrorPayload> {
    let sessions = state.sessions.read().await;
    let out = sessions
        .values()
        .map(|entry| ActiveSessionInfo {
            session_id: entry.session_id.clone(),
            connection_id: entry.config.id.clone(),
            connection_name: entry.config.name.clone(),
            engine: entry.config.engine,
            environment: entry.config.environment,
            color: entry.config.color.clone(),
            database: entry.config.database.clone(),
            read_only: entry.config.read_only,
            server_version: entry.server_version.clone(),
            ssh_tunnel_active: entry.ssh_tunnel_active,
        })
        .collect();
    Ok(out)
}
