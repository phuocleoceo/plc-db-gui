use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::Argon2;
use base64::Engine as _;
use plc_db_core::{DbError, DbResult};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use tracing::warn;
use zeroize::Zeroize;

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
    /// Only in files written before the random key file existed: their key was
    /// derived from this salt and a guessable seed (user name + path).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    salt_b64: Option<String>,
    nonce_b64: String,
    ciphertext_b64: String,
}

/// AES-256-GCM encrypted file fallback for minimal Linux desktops that do not run
/// gnome-keyring or KWallet. The key is random and kept in its own file, readable
/// only by the user: this protects copies of the vault file (backups, synced
/// folders), not against someone who can read all of the user's files.
pub struct EncryptedFileVault {
    path: PathBuf,
    key_path: PathBuf,
    legacy_secret: String,
    /// Serialises read-modify-write cycles.
    write_lock: Mutex<()>,
}

fn decode_b64(raw: &str, what: &str) -> DbResult<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(raw.trim())
        .map_err(|e| DbError::Vault(format!("Invalid vault {what}: {e}")))
}

/// Writes a private file (0600 on Unix) in one step: a crash leaves the old content.
fn write_private(path: &Path, contents: &[u8], replace: bool) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    tmp.write_all(contents)?;
    tmp.as_file().sync_all()?;
    let saved = if replace {
        tmp.persist(path)
    } else {
        tmp.persist_noclobber(path)
    };
    saved.map(|_| ()).map_err(|e| e.error)
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> DbResult<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(plain.len())
            .map_err(|_| DbError::Vault("Vault key too large for DPAPI".into()))?,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &mut in_blob,
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pbData.is_null() {
        return Err(DbError::Vault(
            "Windows DPAPI CryptProtectData failed".into(),
        ));
    }
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let protected = slice.to_vec();
    unsafe {
        LocalFree(out_blob.pbData as _);
    }
    Ok(protected)
}

#[cfg(windows)]
fn dpapi_unprotect(protected: &[u8]) -> DbResult<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(protected.len())
            .map_err(|_| DbError::Vault("Protected key too large for DPAPI".into()))?,
        pbData: protected.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &mut in_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pbData.is_null() {
        return Err(DbError::Vault(
            "Windows DPAPI CryptUnprotectData failed".into(),
        ));
    }
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let plain = slice.to_vec();
    unsafe {
        LocalFree(out_blob.pbData as _);
    }
    Ok(plain)
}

fn encode_key_file(key: &[u8; 32]) -> DbResult<String> {
    #[cfg(windows)]
    {
        let mut protected = dpapi_protect(key)?;
        let b64 = format!(
            "dpapi:{}",
            base64::engine::general_purpose::STANDARD.encode(&protected)
        );
        protected.zeroize();
        Ok(b64)
    }
    #[cfg(not(windows))]
    {
        Ok(base64::engine::general_purpose::STANDARD.encode(key))
    }
}

fn decode_key_file(raw: &str) -> DbResult<([u8; 32], bool)> {
    let trimmed = raw.trim();
    #[cfg(windows)]
    {
        if let Some(b64) = trimmed.strip_prefix("dpapi:") {
            let protected = decode_b64(b64, "dpapi key")?;
            let mut plain = dpapi_unprotect(&protected)?;
            let arr: [u8; 32] = plain
                .as_slice()
                .try_into()
                .map_err(|_| DbError::Vault("Invalid vault key length".into()))?;
            plain.zeroize();
            return Ok((arr, false));
        }
        let mut decoded = decode_b64(trimmed, "key")?;
        let arr: [u8; 32] = decoded
            .as_slice()
            .try_into()
            .map_err(|_| DbError::Vault("Invalid vault key length".into()))?;
        decoded.zeroize();
        return Ok((arr, true));
    }
    #[cfg(not(windows))]
    {
        let mut decoded = decode_b64(trimmed, "key")?;
        let arr: [u8; 32] = decoded
            .as_slice()
            .try_into()
            .map_err(|_| DbError::Vault("Invalid vault key length".into()))?;
        decoded.zeroize();
        Ok((arr, false))
    }
}

impl EncryptedFileVault {
    /// `legacy_secret`: seed of vault files written by earlier versions.
    pub fn new(path: PathBuf, legacy_secret: String) -> Self {
        Self {
            key_path: path.with_file_name("credentials.key"),
            path,
            legacy_secret,
            write_lock: Mutex::new(()),
        }
    }

    fn load_key(&self) -> DbResult<Option<[u8; 32]>> {
        let mut raw = match fs::read_to_string(&self.key_path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(DbError::Vault(format!("Failed to read vault key: {e}"))),
        };
        let decoded = decode_key_file(&raw);
        raw.zeroize();
        let (key, needs_upgrade) = decoded?;
        if needs_upgrade {
            if let Ok(mut encoded) = encode_key_file(&key) {
                let _ = write_private(&self.key_path, encoded.as_bytes(), true);
                encoded.zeroize();
            }
        }
        Ok(Some(key))
    }

    fn load_or_create_key(&self) -> DbResult<[u8; 32]> {
        if let Some(key) = self.load_key()? {
            return Ok(key);
        }
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        let mut encoded = encode_key_file(&key)?;
        let res = write_private(&self.key_path, encoded.as_bytes(), false);
        encoded.zeroize();
        match res {
            Ok(()) => Ok(key),
            // Another instance was faster: use its key.
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                key.zeroize();
                self.load_key()?
                    .ok_or_else(|| DbError::Vault("The vault key disappeared".into()))
            }
            Err(e) => {
                key.zeroize();
                Err(DbError::Vault(format!("Failed to create vault key: {e}")))
            }
        }
    }

    fn legacy_key(&self, salt: &[u8]) -> DbResult<[u8; 32]> {
        let mut key = [0u8; 32];
        Argon2::default()
            .hash_password_into(self.legacy_secret.as_bytes(), salt, &mut key)
            .map_err(|e| DbError::Vault(format!("Argon2 key derivation failed: {e}")))?;
        Ok(key)
    }

    fn read_map(&self) -> DbResult<HashMap<String, String>> {
        let raw = match fs::read_to_string(&self.path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(e) => return Err(DbError::Vault(format!("Failed to read vault file: {e}"))),
        };
        let env: EncryptedVaultFile = serde_json::from_str(&raw)?;
        let mut key = match &env.salt_b64 {
            Some(salt) => self.legacy_key(&decode_b64(salt, "salt")?)?,
            None => self.load_key()?.ok_or_else(|| {
                DbError::Vault(format!(
                    "The vault key {} is missing, so saved passwords cannot be read",
                    self.key_path.display()
                ))
            })?,
        };
        let nonce = decode_b64(&env.nonce_b64, "nonce")?;
        if nonce.len() != 12 {
            key.zeroize();
            return Err(DbError::Vault("Invalid vault nonce length".into()));
        }
        let ciphertext = decode_b64(&env.ciphertext_b64, "ciphertext")?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|e| DbError::Vault(format!("Cipher init failed: {e}")));
        key.zeroize();
        let mut plaintext = cipher?
            .decrypt(Nonce::from_slice(&nonce), ciphertext.as_ref())
            .map_err(|_| DbError::Vault("Vault decryption failed".into()))?;
        let parsed = serde_json::from_slice::<HashMap<String, String>>(&plaintext);
        plaintext.zeroize();
        let map = parsed?;
        if env.salt_b64.is_some() {
            // Move files of earlier versions to the random key.
            if let Err(err) = self.write_map(&map) {
                warn!("Could not upgrade the vault file: {err}");
            }
        }
        Ok(map)
    }

    fn write_map(&self, map: &HashMap<String, String>) -> DbResult<()> {
        let mut key = self.load_or_create_key()?;
        let mut nonce = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut nonce);
        let mut plaintext = serde_json::to_vec(map)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|e| DbError::Vault(format!("Cipher init failed: {e}")));
        key.zeroize();
        let encrypted = cipher?
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_ref())
            .map_err(|_| DbError::Vault("Vault encryption failed".into()));
        plaintext.zeroize();
        let ciphertext = encrypted?;
        let env = EncryptedVaultFile {
            salt_b64: None,
            nonce_b64: base64::engine::general_purpose::STANDARD.encode(nonce),
            ciphertext_b64: base64::engine::general_purpose::STANDARD.encode(ciphertext),
        };
        let encoded = serde_json::to_string_pretty(&env)?;
        write_private(&self.path, encoded.as_bytes(), true)
            .map_err(|e| DbError::Vault(format!("Failed to write vault file: {e}")))
    }

    fn lock(&self) -> DbResult<MutexGuard<'_, ()>> {
        self.write_lock
            .lock()
            .map_err(|e| DbError::Vault(e.to_string()))
    }
}

impl SecretVault for EncryptedFileVault {
    fn set_secret(&self, key: &str, secret: &str) -> DbResult<()> {
        let _guard = self.lock()?;
        let mut map = self.read_map()?;
        map.insert(key.to_string(), secret.to_string());
        self.write_map(&map)
    }

    fn get_secret(&self, key: &str) -> DbResult<Option<String>> {
        let _guard = self.lock()?;
        let map = self.read_map()?;
        Ok(map.get(key).cloned())
    }

    fn delete_secret(&self, key: &str) -> DbResult<()> {
        let _guard = self.lock()?;
        let mut map = self.read_map()?;
        if map.remove(key).is_none() {
            return Ok(());
        }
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
        // Only to read vault files of earlier versions, which derived their key from it.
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

    const KEY: &str = "conn:1:db_password";

    #[test]
    fn encrypted_file_vault_round_trips_secret() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.vault.json");
        let vault = EncryptedFileVault::new(path.clone(), "test-seed".into());

        // Nothing to delete: no file is created for it.
        vault.delete_secret(KEY).unwrap();
        assert!(!path.exists());

        vault.set_secret(KEY, "s3cr3t!@#").unwrap();
        // Readable by a later run, whatever the seed: the key is in the key file.
        let reopened = EncryptedFileVault::new(path.clone(), "other-seed".into());
        assert_eq!(
            reopened.get_secret(KEY).unwrap().as_deref(),
            Some("s3cr3t!@#")
        );
        #[cfg(unix)]
        for file in [&path, &dir.path().join("credentials.key")] {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        vault.delete_secret(KEY).unwrap();
        assert_eq!(vault.get_secret(KEY).unwrap(), None);

        vault.set_secret(KEY, "again").unwrap();
        fs::remove_file(dir.path().join("credentials.key")).unwrap();
        assert!(vault.get_secret(KEY).is_err());
    }

    #[test]
    fn vault_files_of_earlier_versions_are_read_and_upgraded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.vault.json");
        let vault = EncryptedFileVault::new(path.clone(), "seed".into());
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let (salt, nonce) = ([7u8; 16], [9u8; 12]);
        let key = vault.legacy_key(&salt).unwrap();
        let ciphertext = Aes256Gcm::new_from_slice(&key)
            .unwrap()
            .encrypt(
                Nonce::from_slice(&nonce),
                format!(r#"{{"{KEY}":"old"}}"#).as_bytes(),
            )
            .unwrap();
        let old = serde_json::json!({
            "salt_b64": b64(&salt), "nonce_b64": b64(&nonce), "ciphertext_b64": b64(&ciphertext),
        });
        fs::write(&path, old.to_string()).unwrap();

        assert_eq!(vault.get_secret(KEY).unwrap().as_deref(), Some("old"));
        assert!(!fs::read_to_string(&path).unwrap().contains("salt_b64"));
        assert_eq!(vault.get_secret(KEY).unwrap().as_deref(), Some("old"));
    }
}
