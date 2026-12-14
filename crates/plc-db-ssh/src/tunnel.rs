use async_trait::async_trait;
use plc_db_core::{DbError, DbResult, SshAuthMethod, SshTunnelConfig};
use russh::client;
use russh_keys::key::PublicKey;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use tokio::io::copy_bidirectional;
use tokio::net::TcpListener;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

struct TunnelClientHandler;

#[async_trait]
impl client::Handler for TunnelClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &PublicKey,
    ) -> Result<bool, Self::Error> {
        // Production builds may extend this with known_hosts verification prompts.
        Ok(true)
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
#[derive(Default)]
pub struct SshTunnelManager {
    tunnels: RwLock<HashMap<String, Arc<SshTunnelHandle>>>,
}

impl SshTunnelManager {
    pub fn new() -> Self {
        Self::default()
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

        let config = Arc::new(client::Config {
            keepalive_interval: Some(std::time::Duration::from_secs(30)),
            keepalive_max: 3,
            ..Default::default()
        });

        let mut session = client::connect(config, (ssh.host.as_str(), ssh.port), TunnelClientHandler)
            .await
            .map_err(|e| DbError::SshTunnel(format!("Failed to connect to SSH host: {e}")))?;

        let authenticated = match ssh.auth_method {
            SshAuthMethod::Password => {
                let pwd = ssh.password.as_deref().unwrap_or_default();
                session
                    .authenticate_password(&ssh.username, pwd)
                    .await
                    .map_err(|e| DbError::SshTunnel(format!("SSH password auth failed: {e}")))?
            }
            SshAuthMethod::PrivateKey => {
                let key_path = ssh.private_key_path.as_deref().ok_or_else(|| {
                    DbError::SshTunnel("Private key path is required for key auth".into())
                })?;
                let key_pair = russh_keys::load_secret_key(
                    Path::new(key_path),
                    ssh.passphrase.as_deref(),
                )
                .map_err(|e| DbError::SshTunnel(format!("Failed to load SSH private key: {e}")))?;
                session
                    .authenticate_publickey(&ssh.username, Arc::new(key_pair))
                    .await
                    .map_err(|e| DbError::SshTunnel(format!("SSH public key auth failed: {e}")))?
            }
            SshAuthMethod::Agent => {
                authenticate_with_agent(&mut session, &ssh.username).await?
            }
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
                        break;
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((mut inbound, peer)) => {
                                let ssh_handle = Arc::clone(&session);
                                let host = target_host.clone();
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
                                            if let Err(err) = copy_bidirectional(&mut inbound, &mut stream).await {
                                                debug!("SSH tunnel stream closed: {err}");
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

#[cfg(unix)]
async fn authenticate_with_agent(
    session: &mut client::Handle<TunnelClientHandler>,
    username: &str,
) -> DbResult<bool> {
    let mut agent = russh_keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| DbError::SshTunnel(format!("Failed to connect to SSH agent: {e}")))?;

    let identities = agent
        .request_identities()
        .await
        .map_err(|e| DbError::SshTunnel(format!("Failed to query SSH agent keys: {e}")))?;

    for key in identities {
        let (returned_agent, res) = session
            .authenticate_future(username, key, agent)
            .await;
        agent = returned_agent;
        if let Ok(true) = res {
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
