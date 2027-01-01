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
    pub pty: crate::pty::PtyManager,
    pub undo_stack: std::sync::Arc<std::sync::Mutex<Vec<crate::workspace::CheckpointRecord>>>,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsListRequest {
    pub provider_id: String,
    pub api_key: Option<String>,
    pub kind: Option<String>,
    pub base_url: Option<String>,
}

#[tauri::command]
pub async fn models_list(state: State<'_, AppState>, req: ModelsListRequest) -> AppResult<Value> {
    let api_key = req
        .api_key
        .clone()
        .or_else(|| provider_key(&req.provider_id));
    let mut params = json!({ "providerId": req.provider_id });
    if let Some(key) = api_key {
        params["apiKey"] = json!(key);
    }
    if let Some(kind) = req.kind {
        params["kind"] = json!(kind);
    }
    if let Some(base_url) = req.base_url {
        params["baseUrl"] = json!(base_url);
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
        handle.call(
            "conversations.list",
            json!({}),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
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

// ---------------------------------------------------------------------------
// Workspace / agent tools (Phase 2)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePathRequest {
    pub project_path: String,
    pub path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchRequest {
    pub project_path: String,
    pub query: String,
    pub max_results: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceListFilesRequest {
    pub project_path: String,
    pub query: Option<String>,
    pub max_results: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWriteRequest {
    pub project_path: String,
    pub path: String,
    pub content: String,
    pub approved_outside: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEditRequest {
    pub project_path: String,
    pub path: String,
    pub old_string: String,
    pub new_string: String,
    pub replace_all: Option<bool>,
    pub approved_outside: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRunRequest {
    pub project_path: String,
    pub command: String,
    pub timeout_ms: Option<u64>,
    pub background: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFetchRequest {
    pub url: String,
}

fn ensure_project_root(project_path: &str) -> AppResult<std::path::PathBuf> {
    crate::workspace::normalize_project_root(project_path)
}

fn guard_outside(
    project_root: &std::path::Path,
    path: &str,
    approved_outside: bool,
) -> AppResult<std::path::PathBuf> {
    match crate::workspace::resolve_inside_project(project_root, path) {
        Ok(p) => Ok(p),
        Err(AppError::Forbidden(_msg)) if approved_outside => {
            // explicit user approval: allow absolute/relative path resolution without project containment
            let candidate = {
                let p = std::path::PathBuf::from(path);
                if p.is_absolute() {
                    p
                } else {
                    project_root.join(p)
                }
            };
            Ok(candidate)
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn workspace_read_file(req: WorkspacePathRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        crate::workspace::read_file(&root, &req.path)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_list_dir(req: WorkspacePathRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        crate::workspace::list_dir(&root, &req.path)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_search(req: WorkspaceSearchRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        crate::workspace::search_in_files(&root, &req.query, req.max_results.unwrap_or(100))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_list_files(req: WorkspaceListFilesRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        crate::workspace::list_files(
            &root,
            req.query.as_deref().unwrap_or(""),
            req.max_results.unwrap_or(120),
        )
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_write_file(
    state: State<'_, AppState>,
    req: WorkspaceWriteRequest,
) -> AppResult<Value> {
    let undo_stack = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        let approved = req.approved_outside.unwrap_or(false);
        let _full = guard_outside(&root, &req.path, approved)?;
        if let Ok(cp) = crate::workspace::checkpoint_file(&root, &req.path) {
            if let Ok(mut stack) = undo_stack.lock() { stack.push(cp); if stack.len() > 200 { let drop_n = stack.len()-200; stack.drain(0..drop_n); } }
        } else if approved {
            let candidate = { let p = std::path::PathBuf::from(&req.path); if p.is_absolute() { p } else { root.join(&req.path) } };
            let existed = candidate.exists();
            let previous = if existed { std::fs::read_to_string(&candidate).ok() } else { None };
            if let Ok(mut stack) = undo_stack.lock() { stack.push(crate::workspace::CheckpointRecord { path: candidate.display().to_string(), existed, previous_content: previous }); }
        }
        if approved {
            let candidate = { let p = std::path::PathBuf::from(&req.path); if p.is_absolute() { p } else { root.join(&req.path) } };
            if let Some(parent) = candidate.parent() { std::fs::create_dir_all(parent).map_err(|e| AppError::Internal(format!("mkdir failed: {e}")))?; }
            std::fs::write(&candidate, &req.content).map_err(|e| AppError::Internal(format!("write failed: {e}")))?;
            Ok(json!({ "path": candidate.display().to_string(), "bytes": req.content.len(), "outsideProject": true }))
        } else {
            crate::workspace::write_file(&root, &req.path, &req.content)
        }
    }).await.map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_edit_file(
    state: State<'_, AppState>,
    req: WorkspaceEditRequest,
) -> AppResult<Value> {
    let undo_stack = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        let approved = req.approved_outside.unwrap_or(false);
        let _full = guard_outside(&root, &req.path, approved)?;
        if let Ok(cp) = crate::workspace::checkpoint_file(&root, &req.path) {
            if let Ok(mut stack) = undo_stack.lock() { stack.push(cp); }
        } else if approved {
            let candidate = { let p = std::path::PathBuf::from(&req.path); if p.is_absolute() { p } else { root.join(&req.path) } };
            let existed = candidate.exists();
            let previous = if existed { std::fs::read_to_string(&candidate).ok() } else { None };
            if let Ok(mut stack) = undo_stack.lock() { stack.push(crate::workspace::CheckpointRecord { path: candidate.display().to_string(), existed, previous_content: previous }); }
        }
        if approved {
            let candidate = { let p = std::path::PathBuf::from(&req.path); if p.is_absolute() { p } else { root.join(&req.path) } };
            let original = std::fs::read_to_string(&candidate).map_err(|e| AppError::Internal(format!("read failed: {e}")))?;
            let count = original.matches(&req.old_string).count();
            if count == 0 { return Err(AppError::Invalid("oldString not found".into())); }
            let replace_all = req.replace_all.unwrap_or(false);
            if count > 1 && !replace_all { return Err(AppError::Invalid(format!("oldString matched {count} times; provide more context or set replaceAll"))); }
            let updated = if replace_all { original.replace(&req.old_string, &req.new_string) } else { original.replacen(&req.old_string, &req.new_string, 1) };
            std::fs::write(&candidate, &updated).map_err(|e| AppError::Internal(format!("write failed: {e}")))?;
            Ok(json!({ "path": candidate.display().to_string(), "replacements": if replace_all { count } else { 1 }, "outsideProject": true }))
        } else {
            crate::workspace::edit_file(&root, &req.path, &req.old_string, &req.new_string, req.replace_all.unwrap_or(false))
        }
    }).await.map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_run_command(req: WorkspaceRunRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        crate::workspace::run_command(
            &root,
            &req.command,
            req.timeout_ms.unwrap_or(120_000),
            req.background.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_fetch_url(req: WorkspaceFetchRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        // minimal fetch via powershell Invoke-WebRequest to avoid adding reqwest; ok for MVP on Windows
        let script = format!("$r=Invoke-WebRequest -Uri '{}' -UseBasicParsing -TimeoutSec 20; $r.Content | Select-Object -First 1", req.url.replace("'","''"));
        let mut cmd = std::process::Command::new("powershell");
        cmd.arg("-NoProfile").arg("-NonInteractive").arg("-Command").arg(script);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd.output()
            .map_err(|e| AppError::Internal(format!("fetch failed: {e}")))?;
        let body = String::from_utf8_lossy(&out.stdout).chars().take(20000).collect::<String>();
        let err = String::from_utf8_lossy(&out.stderr).chars().take(4000).collect::<String>();
        if !out.status.success() { return Err(AppError::Internal(format!("fetch failed: {}", err.trim()))); }
        Ok(json!({ "url": req.url, "body": body }))
    }).await.map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_checkpoint(
    state: State<'_, AppState>,
    req: WorkspacePathRequest,
) -> AppResult<Value> {
    let undo_stack = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = ensure_project_root(&req.project_path)?;
        let cp = crate::workspace::checkpoint_file(&root, &req.path)?;
        let path = cp.path.clone();
        let existed = cp.existed;
        undo_stack
            .lock()
            .map_err(|_| AppError::Internal("undo lock poisoned".into()))?
            .push(cp);
        Ok(json!({ "path": path, "existed": existed }))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn open_native_terminal(cwd: Option<String>) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            use std::process::Command;
            const CREATE_NEW_CONSOLE: u32 = 0x00000010;
            let dir = cwd
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| ".".to_string());
            // Prefer Windows Terminal (wt) if available, fallback to powershell.
            let try_wt = Command::new("wt.exe")
                .arg("-d")
                .arg(&dir)
                .creation_flags(CREATE_NEW_CONSOLE)
                .spawn();
            if try_wt.is_err() {
                Command::new("cmd.exe")
                    .args([
                        "/C",
                        "start",
                        "powershell.exe",
                        "-NoExit",
                        "-Command",
                        &format!("Set-Location -LiteralPath '{}'", dir.replace("'", "''")),
                    ])
                    .creation_flags(0x08000000) // CREATE_NO_WINDOW for the launcher itself
                    .spawn()
                    .map_err(|e| AppError::Internal(format!("failed to open terminal: {e}")))?;
            }
            Ok(())
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = cwd;
            Err(AppError::Invalid(
                "Native terminal launch not implemented for this OS".into(),
            ))
        }
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[tauri::command]
pub async fn workspace_undo(state: State<'_, AppState>) -> AppResult<Value> {
    let undo_stack = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut stack = undo_stack
            .lock()
            .map_err(|_| AppError::Internal("undo lock poisoned".into()))?;
        let Some(record) = stack.pop() else {
            return Err(AppError::Invalid("Nothing to undo".into()));
        };
        let path = record.path.clone();
        crate::workspace::restore_checkpoint(&record)?;
        Ok(json!({ "restored": path, "remaining": stack.len() }))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

// Agent proxy (sidecar owns the loop)
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStartRequest {
    pub provider_id: String,
    pub model: Option<String>,
    pub conversation_id: Option<String>,
    pub reasoning: Option<String>,
    pub project_path: String,
    pub prompt: String,
    pub mode: Option<String>,
}

#[tauri::command]
pub async fn agent_start(state: State<'_, AppState>, req: AgentStartRequest) -> AppResult<Value> {
    let api_key = provider_key(&req.provider_id);
    let mut params = json!({
        "providerId": req.provider_id,
        "projectPath": req.project_path,
        "prompt": req.prompt,
        "mode": req.mode.unwrap_or_else(|| "ask".to_string()),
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
        handle.call("agent.start", params, crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolResultRequest {
    pub session_id: String,
    pub tool_call_id: String,
    pub approved: bool,
    pub result: Option<Value>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn agent_tool_result(
    state: State<'_, AppState>,
    req: AgentToolResultRequest,
) -> AppResult<Value> {
    let mut params = serde_json::Map::new();
    params.insert("sessionId".to_string(), json!(req.session_id));
    params.insert("toolCallId".to_string(), json!(req.tool_call_id));
    params.insert("approved".to_string(), json!(req.approved));
    if let Some(result) = req.result {
        params.insert("result".to_string(), result);
    }
    if let Some(error) = req.error {
        params.insert("error".to_string(), json!(error));
    }
    let params = Value::Object(params);
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call("agent.tool_result", params, crate::sidecar::DEFAULT_TIMEOUT)
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

#[tauri::command]
pub async fn agent_cancel(state: State<'_, AppState>, session_id: String) -> AppResult<Value> {
    let handle = state.sidecar.clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.call(
            "agent.cancel",
            json!({"sessionId": session_id}),
            crate::sidecar::DEFAULT_TIMEOUT,
        )
    })
    .await
    .map_err(|err| AppError::Internal(err.to_string()))?
}

// PTY
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyCreateRequest {
    pub cwd: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[tauri::command]
pub fn pty_create(
    app: AppHandle,
    state: State<'_, AppState>,
    req: PtyCreateRequest,
) -> AppResult<String> {
    state.pty.create(
        app,
        req.cwd,
        req.cols.unwrap_or(120),
        req.rows.unwrap_or(30),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyWriteRequest {
    pub id: String,
    pub data: String,
}

#[tauri::command]
pub fn pty_write(state: State<'_, AppState>, req: PtyWriteRequest) -> AppResult<()> {
    state.pty.write(&req.id, &req.data)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyResizeRequest {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
}

#[tauri::command]
pub fn pty_resize(state: State<'_, AppState>, req: PtyResizeRequest) -> AppResult<()> {
    state.pty.resize(&req.id, req.cols, req.rows)
}

#[tauri::command]
pub fn pty_kill(state: State<'_, AppState>, id: String) -> AppResult<()> {
    state.pty.kill(&id)
}

#[tauri::command]
pub async fn pick_project_folder() -> AppResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let script = r#"
$code = @'
using System;
using System.Runtime.InteropServices;
public class FolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
  private class FileOpenDialog { }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("42F85136-DB7E-439C-85F1-E4075D135FC8")]
  private interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(); void SetFileTypeIndex(uint i); void GetFileTypeIndex(out uint i);
    void Advise(); void Unadvise(); void SetOptions(uint fos); void GetOptions(out uint fos);
    void SetDefaultFolder(IntPtr psi); void SetFolder(IntPtr psi); void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi); void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IntPtr psi, int fdap); void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr); void SetClientGuid(); void ClearClientData(); void SetFilter(IntPtr pFilter);
    void GetResults(); void GetSelectedItems();
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")]
  private interface IShellItem {
    void BindToHandler(); void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(); void Compare();
  }
  public static string Pick() {
    var dlg = (IFileOpenDialog)new FileOpenDialog();
    dlg.SetOptions(0x00000020 | 0x00000040); // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
    dlg.SetTitle("Select project folder");
    int hr = dlg.Show(IntPtr.Zero);
    if (hr == unchecked((int)0x800704C7)) return ""; // canceled
    if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    IShellItem item; dlg.GetResult(out item);
    string path; item.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
    return path ?? "";
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
[FolderPicker]::Pick()
"#;
        let mut cmd = std::process::Command::new("powershell");
        cmd.arg("-NoProfile")
            .arg("-STA")
            .arg("-ExecutionPolicy").arg("Bypass")
            .arg("-Command").arg(script);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd.output()
            .map_err(|e| AppError::Internal(format!("folder picker failed: {e}")))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if !err.is_empty() {
                return Err(AppError::Internal(format!("folder picker failed: {err}")));
            }
        }
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if path.is_empty() { Ok(None) } else { Ok(Some(path)) }
    }).await.map_err(|e| AppError::Internal(e.to_string()))?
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
