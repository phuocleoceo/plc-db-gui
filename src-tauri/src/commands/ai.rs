use crate::state::{blocking, AppState};
use plc_db_core::{DbError, ErrorPayload};
use plc_db_storage::SecretVault;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tauri::State;
use url::Url;

const AI_API_KEY_VAULT_KEY: &str = "ai_assistant:api_key";

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    lower.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn is_blocked_ssrf_host(host: &str) -> bool {
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "metadata.google.internal" | "metadata.goog" | "instance-data"
    ) {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        match ip {
            IpAddr::V4(v4) => {
                let oct = v4.octets();
                // Unspecified 0.0.0.0/8, cloud metadata / link-local 169.254.0.0/16
                if v4.is_unspecified() || v4.is_link_local() || oct[0] == 0 {
                    return true;
                }
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                // Unspecified ::, link-local fe80::/10
                if v6.is_unspecified() || (seg0 & 0xffc0) == 0xfe80 {
                    return true;
                }
            }
        }
    }
    false
}

/// Validates AI provider endpoint against SSRF and plaintext secret exfiltration (P0-04).
fn validate_ai_endpoint(provider: &str, endpoint: &str) -> Result<(Url, bool), DbError> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed)
        .map_err(|e| DbError::InvalidConfig(format!("Invalid AI endpoint URL: {e}")))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(DbError::InvalidConfig(
            "AI endpoint must use http:// or https://".into(),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| DbError::InvalidConfig("AI endpoint is missing a hostname".into()))?;
    if is_blocked_ssrf_host(host) {
        return Err(DbError::InvalidConfig(format!(
            "AI endpoint host '{host}' is blocked for security reasons."
        )));
    }
    let loopback = is_loopback_host(host);
    if scheme == "http" && !loopback {
        return Err(DbError::InvalidConfig(
            "Non-local AI endpoints must use https:// to protect credentials in transit.".into(),
        ));
    }

    // Only forward the stored OS Keychain key to hosts allowed for the selected provider.
    let provider_lower = provider.to_ascii_lowercase();
    let host_lower = host.to_ascii_lowercase();
    let allow_stored_key = match provider_lower.as_str() {
        "ollama" => false,
        "openai" => host_lower == "api.openai.com" || host_lower.ends_with(".openai.azure.com"),
        "anthropic" => host_lower == "api.anthropic.com",
        "gemini" => host_lower == "generativelanguage.googleapis.com",
        // Custom OpenAI-compatible endpoints (must already be https or loopback)
        _ => true,
    };

    Ok((parsed, allow_stored_key))
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiChatRequest {
    pub provider: String,
    pub endpoint: String,
    pub model: String,
    pub messages: Vec<AiChatMessage>,
    /// Optional one-off API key override; when omitted, reads securely from OS Keychain.
    pub api_key_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiChatResponse {
    pub content: String,
}

#[tauri::command]
#[specta::specta]
pub async fn save_ai_api_key(
    state: State<'_, AppState>,
    api_key: String,
) -> Result<(), ErrorPayload> {
    let vault = Arc::clone(&state.vault);
    blocking(move || {
        let trimmed = api_key.trim();
        if trimmed.is_empty() {
            vault.delete_secret(AI_API_KEY_VAULT_KEY)
        } else {
            vault.set_secret(AI_API_KEY_VAULT_KEY, trimmed)
        }
    })
    .await
    .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn has_ai_api_key(state: State<'_, AppState>) -> Result<bool, ErrorPayload> {
    let vault = Arc::clone(&state.vault);
    blocking(move || {
        Ok(vault
            .get_secret(AI_API_KEY_VAULT_KEY)?
            .is_some_and(|s| !s.trim().is_empty()))
    })
    .await
    .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_ai_api_key(state: State<'_, AppState>) -> Result<(), ErrorPayload> {
    let vault = Arc::clone(&state.vault);
    blocking(move || vault.delete_secret(AI_API_KEY_VAULT_KEY))
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn ai_chat_completion(
    state: State<'_, AppState>,
    request: AiChatRequest,
) -> Result<AiChatResponse, ErrorPayload> {
    let vault = Arc::clone(&state.vault);
    blocking(move || {
        let endpoint = request.endpoint.trim().trim_end_matches('/');
        let (_, allow_stored_key) = validate_ai_endpoint(&request.provider, endpoint)?;

        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(90)))
            .max_redirects(0)
            .http_status_as_error(false)
            .build()
            .new_agent();

        let is_ollama = request.provider.eq_ignore_ascii_case("ollama");
        let url = if is_ollama {
            if endpoint.ends_with("/api/chat") {
                endpoint.to_string()
            } else {
                format!("{endpoint}/api/chat")
            }
        } else if endpoint.ends_with("/chat/completions") {
            endpoint.to_string()
        } else {
            format!("{endpoint}/chat/completions")
        };

        let api_key = if let Some(ref k) = request.api_key_override {
            let t = k.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        } else if allow_stored_key {
            vault.get_secret(AI_API_KEY_VAULT_KEY).ok().flatten()
        } else {
            None
        };

        let payload = if is_ollama {
            serde_json::json!({
                "model": request.model,
                "stream": false,
                "messages": request.messages,
            })
        } else {
            serde_json::json!({
                "model": request.model,
                "messages": request.messages,
            })
        };

        let body_str = serde_json::to_string(&payload)
            .map_err(|e| DbError::Internal(format!("Failed to serialize AI payload: {e}")))?;

        let mut req = agent.post(&url).header("Content-Type", "application/json");
        if let Some(ref key) = api_key {
            if !key.trim().is_empty() {
                req = req.header("Authorization", &format!("Bearer {}", key.trim()));
            }
        }

        let mut resp = req
            .send(body_str.as_str())
            .map_err(|e| DbError::ConnectionFailed(format!("AI request failed ({url}): {e}")))?;

        let status = resp.status().as_u16();
        let text = resp
            .body_mut()
            .read_to_string()
            .map_err(|e| DbError::Internal(format!("Failed to read AI response: {e}")))?;

        if !(200..300).contains(&status) {
            let snippet: String = text.chars().take(400).collect();
            return Err(DbError::ConnectionFailed(format!(
                "AI endpoint returned HTTP {status}: {snippet}"
            )));
        }

        let json: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| DbError::Internal(format!("Invalid JSON from AI endpoint: {e}")))?;

        let content = if is_ollama {
            json.get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .to_string()
        } else {
            json.get("choices")
                .and_then(|c| c.as_array())
                .and_then(|a| a.first())
                .and_then(|first| first.get("message"))
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .to_string()
        };

        if content.trim().is_empty() {
            return Err(DbError::Internal(
                "AI provider returned an empty response.".into(),
            ));
        }

        Ok(AiChatResponse { content })
    })
    .await
    .map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_endpoint_validation_blocks_ssrf_and_plaintext_remote_http() {
        assert!(validate_ai_endpoint("openai", "http://169.254.169.254/latest").is_err());
        assert!(validate_ai_endpoint("custom", "https://169.254.169.254/latest").is_err());
        assert!(validate_ai_endpoint("custom", "http://evil.example.com/v1").is_err());
        assert!(validate_ai_endpoint("custom", "https://metadata.google.internal").is_err());

        let (_, allow_key) = validate_ai_endpoint("openai", "https://evil.example.com/v1").unwrap();
        assert!(
            !allow_key,
            "must not forward OpenAI keychain key to unrelated host"
        );

        let (_, allow_openai) =
            validate_ai_endpoint("openai", "https://api.openai.com/v1").unwrap();
        assert!(allow_openai);

        let (_, allow_ollama) = validate_ai_endpoint("ollama", "http://127.0.0.1:11434").unwrap();
        assert!(!allow_ollama);
    }
}
