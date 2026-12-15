use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::Argon2;
use base64::Engine as _;
use plc_db_core::{DbError, DbResult};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use tracing::warn;

const SERVICE_NAME: &str = "dev.plcdbgui.credentials";

pub trait SecretVault: Send + Sync {
    fn set_secret(&self, key: &str, secret: &str) -> DbResult<()>;
    fn get_secret(&self, key: &str) -> DbResult<Option<String>>;
    fn delete_secret(&self, key: &str) -> DbResult<()>;
}

/// Primary vault backed by OS Keychain (macOS Keychain, Windows Credential Manager,
/// Linux Secret Service via `keyring`).
#[derive(Default)]
pub struct KeyringVault;

impl SecretVault for KeyringVault {
    fn set_secret(&self, key: &str, secret: &str) -> DbResult<()> {
        let entry = keyring::Entry::new(SERVICE_NAME, key)
            .map_err(|e| DbError::Vault(format!("Keyring entry error: {e}")))?;
        entry
            .set_password(secret)
            .map_err(|e| DbError::Vault(format!("Failed to store secret in keychain: {e}")))
    }

    fn get_secret(&self, key: &str) -> DbResult<Option<String>> {
        let entry = keyring::Entry::new(SERVICE_NAME, key)
            .map_err(|e| DbError::Vault(format!("Keyring entry error: {e}")))?;
        match entry.get_password() {
            Ok(pwd) => Ok(Some(pwd)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(DbError::Vault(format!("Failed to read keychain: {e}"))),
        }
    }

    fn delete_secret(&self, key: &str) -> DbResult<()> {
        let entry = keyring::Entry::new(SERVICE_NAME, key)
            .map_err(|e| DbError::Vault(format!("Keyring entry error: {e}")))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(DbError::Vault(format!(
                "Failed to delete secret from keychain: {e}"
            ))),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct EncryptedVaultFile {
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

/// AES-256-GCM + Argon2id encrypted file fallback for minimal Linux desktops
/// that do not run gnome-keyring or KWallet.
pub struct EncryptedFileVault {
    path: PathBuf,
    master_secret: String,
}

impl EncryptedFileVault {
    pub fn new(path: PathBuf, master_secret: String) -> Self {
        Self {
            path,
            master_secret,
        }
    }

    fn derive_key(&self, salt: &[u8]) -> DbResult<[u8; 32]> {
        let mut key = [0u8; 32];
        Argon2::default()
            .hash_password_into(self.master_secret.as_bytes(), salt, &mut key)
            .map_err(|e| DbError::Vault(format!("Argon2 key derivation failed: {e}")))?;
        Ok(key)
    }

    fn read_map(&self) -> DbResult<HashMap<String, String>> {
        if !self.path.exists() {
            return Ok(HashMap::new());
        }
        let raw = fs::read_to_string(&self.path)
            .map_err(|e| DbError::Vault(format!("Failed to read vault file: {e}")))?;
        let env: EncryptedVaultFile = serde_json::from_str(&raw)?;
        let salt = base64::engine::general_purpose::STANDARD
            .decode(&env.salt_b64)
            .map_err(|e| DbError::Vault(format!("Invalid vault salt: {e}")))?;
        let nonce_bytes = base64::engine::general_purpose::STANDARD
            .decode(&env.nonce_b64)
            .map_err(|e| DbError::Vault(format!("Invalid vault nonce: {e}")))?;
        let ciphertext = base64::engine::general_purpose::STANDARD
            .decode(&env.ciphertext_b64)
            .map_err(|e| DbError::Vault(format!("Invalid vault ciphertext: {e}")))?;

        let key = self.derive_key(&salt)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|e| DbError::Vault(format!("Cipher init failed: {e}")))?;
        let nonce = Nonce::from_slice(&nonce_bytes);
        let plaintext = cipher
            .decrypt(nonce, ciphertext.as_ref())
            .map_err(|_| DbError::Vault("Vault decryption failed".into()))?;
        let map: HashMap<String, String> = serde_json::from_slice(&plaintext)?;
        Ok(map)
    }

    fn write_map(&self, map: &HashMap<String, String>) -> DbResult<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut salt = [0u8; 16];
        let mut nonce_bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut salt);
        rand::thread_rng().fill_bytes(&mut nonce_bytes);

        let key = self.derive_key(&salt)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|e| DbError::Vault(format!("Cipher init failed: {e}")))?;
        let plaintext = serde_json::to_vec(map)?;
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_ref())
            .map_err(|_| DbError::Vault("Vault encryption failed".into()))?;

        let env = EncryptedVaultFile {
            salt_b64: base64::engine::general_purpose::STANDARD.encode(salt),
            nonce_b64: base64::engine::general_purpose::STANDARD.encode(nonce_bytes),
            ciphertext_b64: base64::engine::general_purpose::STANDARD.encode(ciphertext),
        };
        let encoded = serde_json::to_string_pretty(&env)?;
        fs::write(&self.path, encoded)?;
        set_restrictive_permissions(&self.path);
        Ok(())
    }
}

#[cfg(unix)]
fn set_restrictive_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_restrictive_permissions(_path: &Path) {}

impl SecretVault for EncryptedFileVault {
    fn set_secret(&self, key: &str, secret: &str) -> DbResult<()> {
        let mut map = self.read_map()?;
        map.insert(key.to_string(), secret.to_string());
        self.write_map(&map)
    }

    fn get_secret(&self, key: &str) -> DbResult<Option<String>> {
        let map = self.read_map()?;
        Ok(map.get(key).cloned())
    }

    fn delete_secret(&self, key: &str) -> DbResult<()> {
        let mut map = self.read_map()?;
        map.remove(key);
        self.write_map(&map)
    }
}

/// Automatically uses OS Keychain and transparently falls back to `EncryptedFileVault`
/// if the OS keychain daemon is unavailable (common on minimal Linux environments).
pub struct HybridVault {
    keyring: KeyringVault,
    fallback: EncryptedFileVault,
}

impl HybridVault {
    pub fn new(fallback_path: PathBuf) -> Self {
        let machine_seed = format!(
            "plc-db-gui::{}::{}",
            std::env::var("USER")
                .or_else(|_| std::env::var("USERNAME"))
                .unwrap_or_else(|_| "local".into()),
            fallback_path.display()
        );
        Self {
            keyring: KeyringVault,
            fallback: EncryptedFileVault::new(fallback_path, machine_seed),
        }
    }

    pub fn db_password_key(connection_id: &str) -> String {
        format!("conn:{connection_id}:db_password")
    }

    pub fn ssh_password_key(connection_id: &str) -> String {
        format!("conn:{connection_id}:ssh_password")
    }

    pub fn ssh_passphrase_key(connection_id: &str) -> String {
        format!("conn:{connection_id}:ssh_passphrase")
    }
}

impl SecretVault for HybridVault {
    fn set_secret(&self, key: &str, secret: &str) -> DbResult<()> {
        match self.keyring.set_secret(key, secret) {
            Ok(()) => {
                // Verify read-back so a denied/mock keyring never drops secrets silently
                match self.keyring.get_secret(key) {
                    Ok(Some(stored)) if stored == secret => {
                        let _ = self.fallback.delete_secret(key);
                        Ok(())
                    }
                    Ok(_) => {
                        warn!(
                            "OS Keychain did not persist secret for '{key}'; storing in AES-GCM local vault"
                        );
                        self.fallback.set_secret(key, secret)
                    }
                    Err(err) => {
                        warn!(
                            "OS Keychain read-back failed ({err}); storing secret in AES-GCM local vault"
                        );
                        self.fallback.set_secret(key, secret)
                    }
                }
            }
            Err(err) => {
                warn!("OS Keychain unavailable ({err}); storing secret in AES-GCM local vault");
                self.fallback.set_secret(key, secret)
            }
        }
    }

    fn get_secret(&self, key: &str) -> DbResult<Option<String>> {
        match self.keyring.get_secret(key) {
            Ok(Some(v)) if !v.is_empty() => Ok(Some(v)),
            Ok(_) => self.fallback.get_secret(key),
            Err(err) => {
                warn!("OS Keychain read failed ({err}); reading AES-GCM local vault");
                self.fallback.get_secret(key)
            }
        }
    }

    fn delete_secret(&self, key: &str) -> DbResult<()> {
        let _ = self.keyring.delete_secret(key);
        let _ = self.fallback.delete_secret(key);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn encrypted_file_vault_round_trips_secret() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("plc-db-vault-test-{nonce}"));
        let vault_path = dir.join("credentials.vault.json");
        let vault = EncryptedFileVault::new(vault_path, "test-seed".into());

        vault.set_secret("conn:1:db_password", "s3cr3t!@#").unwrap();
        assert_eq!(
            vault.get_secret("conn:1:db_password").unwrap().as_deref(),
            Some("s3cr3t!@#")
        );

        vault.delete_secret("conn:1:db_password").unwrap();
        assert_eq!(vault.get_secret("conn:1:db_password").unwrap(), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
