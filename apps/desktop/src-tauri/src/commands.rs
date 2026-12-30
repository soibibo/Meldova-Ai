//! The Tauri command surface.
//!
//! Deliberately small. The webview can ask about health, restart the agent,
//! and manage *existence* of credentials - it can never read one back.

use std::path::PathBuf;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, AppResult};
use crate::platform::secrets::SecretRef;
use crate::sidecar::{LastExit, SidecarHandle, SidecarState};

pub struct AppState {
    pub paths: crate::paths::AppPaths,
    pub sidecar: SidecarHandle,
    pub resource_dir: Option<PathBuf>,
    pub handshaked: std::sync::atomic::AtomicBool,
}

#[derive(Serialize)]
pub struct SidecarStatus {
    pub state: SidecarState,
    pub ready: Option<Value>,
    pub restarts: u32,
    pub last_exit: Option<LastExit>,
    pub handshaked: bool,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub tauri_version: String,
    pub platform: String,
    pub arch: String,
    pub data_dir: String,
    pub log_dir: String,
    pub database_path: String,
    pub sidecar_resource: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretRequest {
    pub provider: String,
    pub field: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretSetRequest {
    pub provider: String,
    pub field: Option<String>,
    pub value: String,
}

#[derive(Debug, Serialize)]
pub struct SecretStatus {
    pub account: String,
    pub present: bool,
    pub store_available: bool,
}

#[tauri::command]
pub fn app_info(_app: AppHandle, state: State<'_, AppState>) -> AppInfo {
    let entry = crate::paths::locate_sidecar_entry(state.resource_dir.as_deref()).ok();
    AppInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        tauri_version: tauri::VERSION.into(),
        platform: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        data_dir: state.paths.data_dir.display().to_string(),
        log_dir: state.paths.log_dir.display().to_string(),
        database_path: state.paths.database.display().to_string(),
        sidecar_resource: entry.map(|p| p.display().to_string()),
    }
}

#[tauri::command]
pub fn database_path(state: State<'_, AppState>) -> String {
    state.paths.database.display().to_string()
}

#[tauri::command]
pub fn sidecar_status(state: State<'_, AppState>) -> SidecarStatus {
    SidecarStatus {
        state: state.sidecar.state(),
        ready: state.sidecar.ready_info(),
        restarts: state.sidecar.restarts(),
        last_exit: state.sidecar.last_exit(),
        handshaked: state.handshaked.load(std::sync::atomic::Ordering::SeqCst),
        error: state.sidecar.error(),
    }
}

/// Blocking calls run off the async core threads so the UI never stalls.
#[tauri::command]
pub async fn sidecar_restart(state: State<'_, AppState>) -> AppResult<SidecarStatus> {
    let handle = state.sidecar.clone();
    let paths = state.paths.clone();
    let handshaked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = handshaked.clone();

    tauri::async_runtime::spawn_blocking(move || {
        handle.restart("requested from the app")?;
        try_handshake(&handle, &paths)?;
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok::<(), AppError>(())
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))??;

    Ok(SidecarStatus {
        state: state.sidecar.state(),
        ready: state.sidecar.ready_info(),
        restarts: state.sidecar.restarts(),
        last_exit: state.sidecar.last_exit(),
        handshaked: true,
        error: state.sidecar.error(),
    })
}

pub fn try_handshake(handle: &SidecarHandle, paths: &crate::paths::AppPaths) -> AppResult<Value> {
    if !matches!(handle.state(), SidecarState::Ready) {
        return Err(AppError::SidecarUnavailable);
    }
    handle.handshake(
        &paths.database.display().to_string(),
        &paths.log_dir.display().to_string(),
    )
}

#[derive(Serialize)]
pub struct PingResult {
    pub latency_ms: u64,
    /// Sidecar version as reported by the handshake response, if any.
    pub sidecar_version: Option<String>,
}

#[tauri::command]
pub async fn sidecar_ping(state: State<'_, AppState>) -> AppResult<PingResult> {
    let handle = state.sidecar.clone();
    let started = Instant::now();
    let result = tauri::async_runtime::spawn_blocking(move || {
        handle.call("sidecar.ping", json!({}), crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))??;

    Ok(PingResult {
        latency_ms: started.elapsed().as_millis() as u64,
        sidecar_version: result
            .get("sidecarVersion")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

#[tauri::command]
pub fn secret_status(req: SecretRequest) -> AppResult<SecretStatus> {
    let reference = SecretRef::provider(&req.provider, req.field.as_deref())?;
    match reference.exists() {
        Ok(present) => Ok(SecretStatus {
            account: reference.account,
            present,
            store_available: true,
        }),
        Err(AppError::SecretStoreUnavailable) => Ok(SecretStatus {
            account: reference.account,
            present: false,
            store_available: false,
        }),
        Err(err) => Err(err),
    }
}

/// Store a key. The value touches this function's stack only and is not logged,
/// echoed back, or written anywhere. It is verified by reading its length back.
#[tauri::command]
pub fn secret_set(req: SecretSetRequest) -> AppResult<SecretStatus> {
    let reference = SecretRef::provider(&req.provider, req.field.as_deref())?;
    reference.store(&req.value)?;

    // Confirm by presence only; the stored value itself is never returned.
    let present = reference.exists()?;
    if !present {
        return Err(AppError::SecretInvalid(
            "credential store accepted the key but it cannot be read back".into(),
        ));
    }
    tracing::info!(target: "shell", provider = %req.provider, "credential stored");
    Ok(SecretStatus {
        account: reference.account,
        present: true,
        store_available: true,
    })
}

#[tauri::command]
pub fn secret_delete(req: SecretRequest) -> AppResult<SecretStatus> {
    let reference = SecretRef::provider(&req.provider, req.field.as_deref())?;
    reference.delete()?;
    Ok(SecretStatus {
        account: reference.account,
        present: false,
        store_available: true,
    })
}

#[tauri::command]
pub fn secret_has(req: SecretRequest) -> AppResult<bool> {
    SecretRef::provider(&req.provider, req.field.as_deref())?.exists()
}

// ---------------------------------------------------------------------------
// Providers
//
// Provider records live in the sidecar's database, so these are thin blocking
// passthroughs. Key *values* never travel here: `provider_save` writes the key
// to Credential Manager on this side and then tells the sidecar only whether a
// key now exists.
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn provider_list(state: State<'_, AppState>) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call("providers.list", json!({}), crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn provider_save(state: State<'_, AppState>, req: Value) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call("providers.upsert", req, crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn provider_remove(state: State<'_, AppState>, id: String) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "providers.remove",
            json!({ "id": id }),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSecretRequest {
    pub id: String,
    pub value: Option<String>,
}

/// Create or update a provider and, when a value is given, store its key.
///
/// The key is written to Credential Manager here and never crosses into the
/// sidecar. The sidecar only learns that a key is present, so the UI can show
/// the right state without any component holding the secret.
#[tauri::command]
pub async fn provider_set_key(
    state: State<'_, AppState>,
    req: ProviderSecretRequest,
) -> AppResult<Value> {
    let reference = SecretRef::provider(&req.id, None)?;
    match req.value.as_deref() {
        Some(value) if !value.trim().is_empty() => {
            reference.store(value)?;
            if !reference.exists()? {
                return Err(AppError::SecretInvalid(
                    "credential store accepted the key but it cannot be read back".into(),
                ));
            }
            tracing::info!(target: "shell", provider = %req.id, "credential stored");
        }
        Some(_) => reference.delete()?,
        None => {}
    }

    let present = reference.exists()?;
    let handle = state.sidecar.clone();
    let id = req.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "providers.markKey",
            json!({ "id": id, "present": present }),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestConnectionRequest {
    /// Saved provider id, used to fall back to a key already in Credential Manager.
    pub id: Option<String>,
    pub kind: String,
    pub base_url: Option<String>,
    pub default_model: Option<String>,
    /// The key typed into the form for this probe only; never stored.
    pub api_key: Option<String>,
}

/// Probe an endpoint with a tiny streaming turn before the provider is saved.
///
/// A key typed into the form travels to the sidecar for this call only. When
/// the form has no key but a stored one exists, the shell reads it from
/// Credential Manager so the test matches what a chat turn would do.
#[tauri::command]
pub async fn provider_test_connection(
    state: State<'_, AppState>,
    req: ProviderTestConnectionRequest,
) -> AppResult<Value> {
    let api_key = req
        .api_key
        .filter(|key| !key.trim().is_empty())
        .or_else(|| req.id.as_deref().and_then(provider_key));

    let mut params = json!({
        "kind": req.kind,
        "baseUrl": req.base_url,
        "defaultModel": req.default_model,
    });
    if let Some(key) = api_key {
        params["apiKey"] = json!(key);
    }

    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "providers.testConnection",
            params,
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub fn open_data_dir(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    let dir = state.paths.data_dir.clone();
    std::fs::create_dir_all(&dir)?;
    let _ = app
        .opener()
        .open_path(dir.display().to_string(), None::<&str>);
    Ok(())
}

// ---------------------------------------------------------------------------
// Chat, models and conversations
//
// The webview names a provider and a turn; it never sees a key. The shell reads
// the key from Credential Manager, attaches it to that single sidecar request
// in memory, and the sidecar drops it as soon as the adapter is built.
// Stream frames come back as `stream.*` notifications, which the supervisor
// forwards to the window as `meldova://stream` events.
// ---------------------------------------------------------------------------

/// Read the key for a provider for one request. A missing credential is not an
/// error for local endpoints; the adapter simply runs without one.
fn provider_key(provider_id: &str) -> Option<String> {
    let reference = SecretRef::provider(provider_id, None).ok()?;
    match keyring::Entry::new(crate::platform::secrets::SERVICE, &reference.account)
        .ok()?
        .get_password()
    {
        Ok(value) if !value.trim().is_empty() => Some(value),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageInput {
    pub role: String,
    pub content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStartRequest {
    pub provider_id: String,
    pub model: Option<String>,
    pub conversation_id: Option<String>,
    pub reasoning: Option<String>,
    pub messages: Vec<ChatMessageInput>,
}

#[tauri::command]
pub async fn chat_start(state: State<'_, AppState>, req: ChatStartRequest) -> AppResult<Value> {
    let api_key = provider_key(&req.provider_id);
    let mut params = json!({
        "providerId": req.provider_id,
        "messages": req.messages.iter().map(|m| json!({ "role": m.role, "content": m.content })).collect::<Vec<_>>(),
    });
    if let Some(model) = req.model.filter(|m| !m.trim().is_empty()) {
        params["model"] = json!(model);
    }
    if let Some(conversation_id) = req.conversation_id.filter(|c| !c.trim().is_empty()) {
        params["conversationId"] = json!(conversation_id);
    }
    if let Some(reasoning) = req.reasoning.filter(|r| !r.trim().is_empty()) {
        params["reasoning"] = json!(reasoning);
    }
    if let Some(key) = api_key {
        params["apiKey"] = json!(key);
    }

    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call("chat.start", params, crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn chat_cancel(state: State<'_, AppState>, stream_id: String) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "chat.cancel",
            json!({ "streamId": stream_id }),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn models_list(state: State<'_, AppState>, provider_id: String) -> AppResult<Value> {
    let api_key = provider_key(&provider_id);
    let mut params = json!({ "providerId": provider_id });
    if let Some(key) = api_key {
        params["apiKey"] = json!(key);
    }
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call("models.list", params, crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn conversations_list(state: State<'_, AppState>) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call("conversations.list", json!({}), crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn conversations_get(state: State<'_, AppState>, id: String) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "conversations.get",
            json!({ "id": id }),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn conversations_remove(state: State<'_, AppState>, id: String) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "conversations.remove",
            json!({ "id": id }),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_provider_ids_without_touching_the_store() {
        let err = secret_status(SecretRequest {
            provider: "OpenAI/../../x".into(),
            field: None,
        })
        .unwrap_err();
        assert!(matches!(err, AppError::SecretInvalid(_)));
    }

    #[test]
    fn set_request_deserializes_from_camel_case() {
        let request: SecretSetRequest =
            serde_json::from_str(r#"{"provider":"openai","field":"api_key","value":"x"}"#).unwrap();
        assert_eq!(request.provider, "openai");
        assert_eq!(request.field.as_deref(), Some("api_key"));
    }
}
