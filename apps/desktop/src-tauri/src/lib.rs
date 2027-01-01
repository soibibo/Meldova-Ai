//! Meldova shell: the Tauri window, IPC commands and sidecar supervision.
//!
//! Layering, top to bottom:
//!   lib.rs      startup, window, shutdown
//!   commands.rs the webview's only entry points
//!   sidecar.rs  process lifecycle and JSON-RPC over stdin/stdout
//!   platform/   Windows job objects and Credential Manager
//!   paths.rs    where data lives

pub mod commands;
pub mod error;
pub mod paths;
pub mod platform;
pub mod pty;
pub mod sidecar;
pub mod workspace;

use std::sync::atomic::AtomicBool;
use std::time::Duration;

use tauri::{Emitter, Manager};
use tracing_subscriber::EnvFilter;

use commands::AppState;
use paths::AppPaths;
use platform::secrets::SERVICE;
use pty::PtyManager;
use sidecar::{SidecarHandle, SupervisorConfig};

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn init_logging(log_dir: &std::path::Path) {
    std::fs::create_dir_all(log_dir).ok();
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("shell.log"))
        .ok();

    // Logs are structured JSON and exclude the noisy parts of Tauri by default.
    let filter = EnvFilter::try_from_env("MELDOVA_LOG")
        .unwrap_or_else(|_| EnvFilter::new("info,tauri=warn,hyper=warn"));
    let builder = tracing_subscriber::fmt()
        .json()
        .with_env_filter(filter)
        .with_writer(move || match &file {
            Some(handle) => Box::new(handle.try_clone().expect("clone log file"))
                as Box<dyn std::io::Write + Send>,
            None => Box::new(std::io::sink()),
        });
    let _ = builder.try_init();
}

/// Pick the runtime the sidecar runs under: the bundled node.exe when present,
/// otherwise a system Node (development only).
fn sidecar_runtime(
    resource_dir: Option<&std::path::Path>,
) -> Result<(String, Vec<String>), String> {
    let entry = paths::locate_sidecar_entry(resource_dir).map_err(|err| err.to_string())?;
    let entry_arg = entry.display().to_string();

    if let Some(node) = paths::locate_bundled_node(resource_dir, &entry) {
        return Ok((node.display().to_string(), vec![entry_arg]));
    }

    // Development fallback: a symbol next to the app does not exist for "node",
    // so look it up on PATH.
    let node = which_node().ok_or_else(|| {
        format!(
            "The bundled Node runtime is missing and no system Node was found. \
             Run `pnpm fetch:node` to vendor the runtime. (Looked for {})",
            entry.display()
        )
    })?;
    Ok((node, vec![entry_arg]))
}

fn which_node() -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for name in ["node.exe", "node"] {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate.display().to_string());
            }
        }
    }
    None
}

pub fn run() {
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_opener::init());
    }

    let app = builder
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let roaming = app.path().data_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
            let local = app.path().local_data_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
            let app_paths = AppPaths::new(&roaming, &local);
            app_paths.create().map_err(|err| err.to_string())?;
            init_logging(&app_paths.log_dir);
            tracing::info!(
                target: "shell",
                version = env!("CARGO_PKG_VERSION"),
                credential_service = SERVICE,
                "starting Meldova"
            );

            let (program, args) = sidecar_runtime(resource_dir.as_deref()).map_err(|err| {
                tracing::error!(target: "shell", "could not locate the sidecar: {err}");
                err
            })?;
            let app_handle = app.handle().clone();
            let handle = SidecarHandle::new(SupervisorConfig {
                program,
                args,
                env: vec![],
                on_stream: Some(std::sync::Arc::new(move |frame| {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.emit("meldova://stream", frame);
                    }
                })),
            });

            match handle.start() {
                Ok(()) => match commands::try_handshake(&handle, &app_paths) {
                    Ok(_) => tracing::info!(target: "shell", "handshake complete"),
                    Err(err) => tracing::error!(target: "shell", "handshake failed: {err}"),
                },
                Err(err) => tracing::error!(target: "shell", "sidecar failed to start: {err}"),
            }

            let handshaked = AtomicBool::new(matches!(handle.state(), sidecar::SidecarState::Ready));
            app.manage(AppState {
                paths: app_paths.clone(),
                sidecar: handle.clone(),
                resource_dir,
                handshaked,
                pty: PtyManager::new(),
                undo_stack: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            });

            // Watchdog: notice a dead sidecar and bring it back, with a cap on
            // rapid restarts so a broken runtime does not spin.
            let watchdog = handle.clone();
            let paths = app_paths.clone();
            std::thread::Builder::new()
                .name("sidecar-watchdog".into())
                .spawn(move || {
                    // The sidecar is ready straight after start, so handshake once.
                    let mut booted = true;
                    loop {
                        std::thread::sleep(Duration::from_secs(2));
                        if watchdog.ensure_running() {
                            // A replacement sidecar starts knowing nothing:
                            // hand it the database path again.
                            booted = false;
                        }
                        if !booted && matches!(watchdog.state(), sidecar::SidecarState::Ready) {
                            match commands::try_handshake(&watchdog, &paths) {
                                Ok(_) => {
                                    tracing::info!(target: "shell", "handshake after restart");
                                    booted = true;
                                }
                                Err(err) => {
                                    tracing::warn!(target: "shell", "handshake after restart failed: {err}");
                                }
                            }
                        }
                    }
                })
                .ok();

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::database_path,
            commands::sidecar_status,
            commands::sidecar_restart,
            commands::sidecar_ping,
            commands::secret_status,
            commands::secret_set,
            commands::secret_delete,
            commands::secret_has,
            commands::provider_list,
            commands::provider_save,
            commands::provider_remove,
            commands::provider_set_key,
            commands::provider_test_connection,
            commands::chat_start,
            commands::chat_cancel,
            commands::models_list,
            commands::conversations_list,
            commands::conversations_get,
            commands::conversations_remove,
            commands::open_data_dir,
            commands::workspace_read_file,
            commands::workspace_list_dir,
            commands::workspace_list_files,
            commands::workspace_search,
            commands::workspace_write_file,
            commands::workspace_edit_file,
            commands::workspace_run_command,
            commands::workspace_checkpoint,
            commands::open_native_terminal,
            commands::workspace_undo,
            commands::workspace_fetch_url,
            commands::agent_start,
            commands::agent_cancel,
            commands::agent_tool_result,
            commands::pty_create,
            commands::pty_write,
            commands::pty_resize,
            commands::pty_kill,
            commands::pick_project_folder,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Meldova");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { .. } = event {
            // Stop the sidecar synchronously before the process goes away.
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.sidecar.stop("app closing");
            }
            tracing::info!(target: "shell", at_ms = now_ms(), "shutdown");
        }
    });
}

/// Keeps the unused-import check happy on platforms without the opener plugin.
#[allow(dead_code)]
fn _assert_send<T: Send>() {}
