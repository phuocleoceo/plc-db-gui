use plc_db_core::{DbError, DbResult, SshAuthMethod, SshHostKeyInfo, SshTunnelConfig};
use russh::client;
use russh::keys::{
    HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyBase64, PublicKeyOrCertificate,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::io::copy_bidirectional;
use tokio::net::TcpListener;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Verifies the jump host's key against the user's `~/.ssh/known_hosts` and the
/// app's own list. The user's file is only read, never written.
struct TunnelClientHandler {
    host: String,
    port: u16,
    known_hosts: Vec<PathBuf>,
    /// Why the key was refused: russh itself only reports "unknown key".
    refusal: Arc<Mutex<Option<DbError>>>,
}

impl TunnelClientHandler {
    fn check(&self, key: &PublicKey) -> DbResult<()> {
        for path in self.known_hosts.iter().filter(|p| p.exists()) {
            match russh::keys::check_known_hosts_path(&self.host, self.port, key, path) {
                Ok(true) => return Ok(()),
                Ok(false) => {}
                Err(russh::keys::Error::KeyChanged { .. }) => {
                    return Err(DbError::SshTunnel(format!(
                        "The key of SSH host {}:{} has CHANGED (now {}). Someone could be \
                         intercepting the connection. If the server was really reinstalled, \
                         remove its old key from {} and connect again.",
                        self.host,
                        self.port,
                        key.fingerprint(HashAlg::Sha256),
                        path.display()
                    )));
                }
                Err(err) => warn!("Could not read {}: {err}", path.display()),
            }
        }
        Err(DbError::SshHostKeyUnknown(Box::new(SshHostKeyInfo {
            host: self.host.clone(),
            port: self.port,
            key_type: key.algorithm().to_string(),
            fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
            public_key: key.public_key_base64(),
        })))
    }
}

impl client::Handler for TunnelClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // Certificate signatures are not checked here, and only plain keys are asked for.
        let PublicKeyOrCertificate::PublicKey { key, .. } = server_public_key else {
            return Ok(false);
        };
        let Err(err) = self.check(key) else {
            return Ok(true);
        };
        if let Ok(mut refusal) = self.refusal.lock() {
            *refusal = Some(err);
        }
        Ok(false)
    }
}

/// Represents a running local TCP port-forwarding SSH tunnel.
pub struct SshTunnelHandle {
    pub local_addr: SocketAddr,
    pub remote_host: String,
    pub remote_port: u16,
    cancel: CancellationToken,
}

impl SshTunnelHandle {
    pub fn local_port(&self) -> u16 {
        self.local_addr.port()
    }

    pub fn shutdown(&self) {
        self.cancel.cancel();
    }
}

impl Drop for SshTunnelHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Manages active SSH tunnels indexed by session ID.
pub struct SshTunnelManager {
    /// Hosts trusted from within the app (OpenSSH `known_hosts` format).
    trusted_hosts: PathBuf,
    tunnels: RwLock<HashMap<String, Arc<SshTunnelHandle>>>,
}

impl SshTunnelManager {
    pub fn new(trusted_hosts: PathBuf) -> Self {
        Self {
            trusted_hosts,
            tunnels: RwLock::default(),
        }
    }

    /// Remembers a host key the user approved (see `DbError::SshHostKeyUnknown`).
    pub fn trust_host_key(&self, info: &SshHostKeyInfo) -> DbResult<()> {
        let fail = |e| DbError::SshTunnel(format!("Could not save the SSH host key: {e}"));
        let key = russh::keys::parse_public_key_base64(&info.public_key).map_err(fail)?;
        russh::keys::known_hosts::learn_known_hosts_path(
            &info.host,
            info.port,
            &key,
            &self.trusted_hosts,
        )
        .map_err(fail)
    }

    fn known_hosts_files(&self) -> Vec<PathBuf> {
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
        home.map(|home| PathBuf::from(home).join(".ssh").join("known_hosts"))
            .into_iter()
            .chain([self.trusted_hosts.clone()])
            .collect()
    }

    /// Opens an SSH connection to the jump host and starts a local TCP listener
    /// forwarding connections to `remote_host:remote_port`.
    pub async fn open_tunnel(
        &self,
        session_id: &str,
        ssh: &SshTunnelConfig,
        remote_host: &str,
        remote_port: u16,
    ) -> DbResult<Arc<SshTunnelHandle>> {
        if ssh.host.trim().is_empty() {
            return Err(DbError::SshTunnel("SSH host cannot be empty".into()));
        }

        let config = Arc::new({
            let mut config = client::Config::default();
            config.keepalive_interval = Some(std::time::Duration::from_secs(30));
            config.keepalive_max = 3;
            config
        });

        let refusal = Arc::new(Mutex::new(None));
        let handler = TunnelClientHandler {
            host: ssh.host.trim().to_string(),
            port: ssh.port,
            known_hosts: self.known_hosts_files(),
            refusal: Arc::clone(&refusal),
        };
        let connect_timeout = std::time::Duration::from_secs(15);
        let mut session = tokio::time::timeout(
            connect_timeout,
            client::connect(config, (ssh.host.trim(), ssh.port), handler),
        )
        .await
        .map_err(|_| {
            DbError::SshTunnel(format!(
                "Timed out connecting to SSH host {}:{} after {}s",
                ssh.host.trim(),
                ssh.port,
                connect_timeout.as_secs()
            ))
        })?
        .map_err(|e| {
            refusal
                .lock()
                .ok()
                .and_then(|mut r| r.take())
                .unwrap_or_else(|| {
                    DbError::SshTunnel(format!("Failed to connect to SSH host: {e}"))
                })
        })?;

        let authenticated = match ssh.auth_method {
            SshAuthMethod::Password => {
                let pwd = ssh.password.as_deref().unwrap_or_default();
                session
                    .authenticate_password(&ssh.username, pwd)
                    .await
                    .map_err(|e| DbError::SshTunnel(format!("SSH password auth failed: {e}")))?
                    .success()
            }
            SshAuthMethod::PrivateKey => {
                let raw_key_path = ssh.private_key_path.as_deref().ok_or_else(|| {
                    DbError::SshTunnel("Private key path is required for key auth".into())
                })?;
                let expanded_path = expand_tilde_path(raw_key_path);
                let key_pair = russh::keys::load_secret_key(
                    expanded_path.as_path(),
                    ssh.passphrase.as_deref(),
                )
                .map_err(|e| DbError::SshTunnel(format!("Failed to load SSH private key: {e}")))?;
                let rsa_hash = rsa_hash(&session).await;
                session
                    .authenticate_publickey(
                        &ssh.username,
                        PrivateKeyWithHashAlg::new(Arc::new(key_pair), rsa_hash),
                    )
                    .await
                    .map_err(|e| DbError::SshTunnel(format!("SSH public key auth failed: {e}")))?
                    .success()
            }
            SshAuthMethod::Agent => authenticate_with_agent(&mut session, &ssh.username).await?,
        };

        if !authenticated {
            return Err(DbError::AuthFailed(
                "SSH authentication rejected by jump host".into(),
            ));
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| DbError::SshTunnel(format!("Failed to bind local tunnel port: {e}")))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| DbError::SshTunnel(format!("Failed to resolve local port: {e}")))?;

        let cancel = CancellationToken::new();
        let cancel_loop = cancel.clone();
        let target_host = remote_host.to_string();
        let session = Arc::new(session);

        info!(
            session_id = session_id,
            local_addr = %local_addr,
            remote = %format!("{target_host}:{remote_port}"),
            "SSH tunnel established"
        );

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel_loop.cancelled() => {
                        debug!("Shutting down SSH tunnel listener on {local_addr}");
                        let _ = session
                            .disconnect(russh::Disconnect::ByApplication, "", "en")
                            .await;
                        break;
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((mut inbound, peer)) => {
                                let ssh_handle = Arc::clone(&session);
                                let host = target_host.clone();
                                let conn_cancel = cancel_loop.child_token();
                                tokio::spawn(async move {
                                    match ssh_handle
                                        .channel_open_direct_tcpip(
                                            host,
                                            u32::from(remote_port),
                                            peer.ip().to_string(),
                                            u32::from(peer.port()),
                                        )
                                        .await
                                    {
                                        Ok(channel) => {
                                            let mut stream = channel.into_stream();
                                            tokio::select! {
                                                _ = conn_cancel.cancelled() => {
                                                    debug!("Cancelled active SSH tunnel connection");
                                                }
                                                res = copy_bidirectional(&mut inbound, &mut stream) => {
                                                    if let Err(err) = res {
                                                        debug!("SSH tunnel stream closed: {err}");
                                                    }
                                                }
                                            }
                                        }
                                        Err(err) => {
                                            warn!("Failed to open direct-tcpip channel: {err}");
                                        }
                                    }
                                });
                            }
                            Err(err) => {
                                warn!("SSH local accept error: {err}");
                                break;
                            }
                        }
                    }
                }
            }
        });

        let handle = Arc::new(SshTunnelHandle {
            local_addr,
            remote_host: remote_host.to_string(),
            remote_port,
            cancel,
        });

        self.tunnels
            .write()
            .await
            .insert(session_id.to_string(), Arc::clone(&handle));

        Ok(handle)
    }

    pub async fn close_tunnel(&self, session_id: &str) {
        if let Some(handle) = self.tunnels.write().await.remove(session_id) {
            handle.shutdown();
        }
    }
}

/// Expands a leading `~/` or `~\` to the user's home directory (P1-09).
fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Signature hash for RSA keys (ignored for the others). Servers that do not say what
/// they support get SHA-256: OpenSSH 8.8 and later refuse SHA-1.
async fn rsa_hash(session: &client::Handle<TunnelClientHandler>) -> Option<HashAlg> {
    match session.best_supported_rsa_hash().await {
        Ok(Some(hash)) => hash,
        _ => Some(HashAlg::Sha256),
    }
}

#[cfg(unix)]
async fn authenticate_with_agent(
    session: &mut client::Handle<TunnelClientHandler>,
    username: &str,
) -> DbResult<bool> {
    let mut agent = russh::keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| DbError::SshTunnel(format!("Failed to connect to SSH agent: {e}")))?;

    let identities = agent
        .request_identities()
        .await
        .map_err(|e| DbError::SshTunnel(format!("Failed to query SSH agent keys: {e}")))?;

    let rsa_hash = rsa_hash(session).await;
    for identity in identities {
        let key = identity.public_key().into_owned();
        let result = session
            .authenticate_publickey_with(username, key, rsa_hash, &mut agent)
            .await;
        if result.is_ok_and(|r| r.success()) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(not(unix))]
async fn authenticate_with_agent(
    _session: &mut client::Handle<TunnelClientHandler>,
    _username: &str,
) -> DbResult<bool> {
    Err(DbError::SshTunnel(
        "SSH agent forwarding is currently supported on Unix systems; use Private Key or Password on Windows".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY_A: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const KEY_B: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIA6rWI3G1sz07DnfFlrouTcysQlj2P+jpNSOEWD9OJ3X";

    fn handler(manager: &SshTunnelManager, host: &str) -> TunnelClientHandler {
        TunnelClientHandler {
            host: host.into(),
            port: 2222,
            known_hosts: vec![manager.trusted_hosts.clone()],
            refusal: Arc::default(),
        }
    }

    #[test]
    fn unknown_keys_are_refused_until_trusted_and_changed_keys_always() {
        let dir = std::env::temp_dir().join(format!("plc-known-hosts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let manager = SshTunnelManager::new(dir.join("known_hosts"));
        let key_a = russh::keys::parse_public_key_base64(KEY_A).unwrap();
        let key_b = russh::keys::parse_public_key_base64(KEY_B).unwrap();
        let bastion = handler(&manager, "bastion.example.com");

        let Err(DbError::SshHostKeyUnknown(info)) = bastion.check(&key_a) else {
            panic!("an unknown key must be reported");
        };
        assert!(info.fingerprint.starts_with("SHA256:"));

        manager.trust_host_key(&info).unwrap();
        bastion.check(&key_a).unwrap();
        assert!(matches!(bastion.check(&key_b), Err(DbError::SshTunnel(_))));
        assert!(matches!(
            handler(&manager, "other.example.com").check(&key_a),
            Err(DbError::SshHostKeyUnknown(_))
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
