use crate::state::{blocking, AppState};
use plc_db_core::{DbError, ErrorPayload};
use plc_db_storage::SecretVault;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::sync::Arc;
use std::time::Duration;
use tauri::State;

const AI_API_KEY_VAULT_KEY: &str = "ai_assistant:api_key";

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
        if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
            return Err(DbError::InvalidConfig(
                "AI endpoint must start with http:// or https://".into(),
            ));
        }

        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(90)))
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
        } else if !is_ollama {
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
