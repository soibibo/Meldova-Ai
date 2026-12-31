use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};

#[derive(Clone)]
pub struct PtyManager {
    inner: Arc<Mutex<PtyState>>,
}

struct PtyState {
    next_id: u64,
    sessions: HashMap<String, PtySession>,
}

struct PtySession {
    writer: Box<dyn Write + Send>,
    master: Box<dyn portable_pty::MasterPty + Send>,
    child: Box<dyn portable_pty::Child + Send>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyExit {
    pub id: String,
    pub exit_code: Option<u32>,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(PtyState {
                next_id: 1,
                sessions: HashMap::new(),
            })),
        }
    }

    pub fn create(
        &self,
        app: AppHandle,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
    ) -> AppResult<String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::Internal(format!("pty open failed: {e}")))?;

        let mut cmd = CommandBuilder::new("powershell.exe");
        cmd.arg("-NoLogo");
        if let Some(dir) = cwd.filter(|s| !s.trim().is_empty()) {
            cmd.cwd(dir);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| AppError::Internal(format!("pty spawn failed: {e}")))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::Internal(format!("pty reader failed: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| AppError::Internal(format!("pty writer failed: {e}")))?;

        let id = {
            let mut st = self
                .inner
                .lock()
                .map_err(|_| AppError::Internal("pty lock poisoned".into()))?;
            let id = format!("pty-{}", st.next_id);
            st.next_id += 1;
            id.clone()
        };

        let id_for_thread = id.clone();
        let app_for_thread = app.clone();
        let manager_for_thread = self.clone();
        thread::Builder::new().name(format!("pty-reader-{id_for_thread}")).spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = String::from_utf8_lossy(&buf[..n]).to_string();
                        let _ = app_for_thread.emit("meldova://pty", serde_json::json!({"type":"data","id": id_for_thread, "data": data}));
                    }
                    Err(_) => break,
                }
            }
            // wait/cleanup
            let exit_code = {
                let mut st = manager_for_thread.inner.lock().ok();
                if let Some(st) = st.as_mut() {
                    if let Some(mut session) = st.sessions.remove(&id_for_thread) {
                        session.child.wait().ok().map(|s| s.exit_code())
                    } else { None }
                } else { None }
            };
            let _ = app_for_thread.emit("meldova://pty", serde_json::json!({"type":"exit","id": id_for_thread, "exitCode": exit_code}));
        }).map_err(|e| AppError::Internal(format!("pty thread failed: {e}")))?;

        let mut st = self
            .inner
            .lock()
            .map_err(|_| AppError::Internal("pty lock poisoned".into()))?;
        st.sessions.insert(
            id.clone(),
            PtySession {
                writer,
                master: pair.master,
                child,
            },
        );
        Ok(id)
    }

    pub fn write(&self, id: &str, data: &str) -> AppResult<()> {
        let mut st = self
            .inner
            .lock()
            .map_err(|_| AppError::Internal("pty lock poisoned".into()))?;
        let session = st
            .sessions
            .get_mut(id)
            .ok_or_else(|| AppError::Invalid("unknown pty session".into()))?;
        session
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| AppError::Internal(format!("pty write failed: {e}")))?;
        session
            .writer
            .flush()
            .map_err(|e| AppError::Internal(format!("pty flush failed: {e}")))?;
        Ok(())
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> AppResult<()> {
        let st = self
            .inner
            .lock()
            .map_err(|_| AppError::Internal("pty lock poisoned".into()))?;
        let session = st
            .sessions
            .get(id)
            .ok_or_else(|| AppError::Invalid("unknown pty session".into()))?;
        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::Internal(format!("pty resize failed: {e}")))?;
        Ok(())
    }

    pub fn kill(&self, id: &str) -> AppResult<()> {
        let mut st = self
            .inner
            .lock()
            .map_err(|_| AppError::Internal("pty lock poisoned".into()))?;
        if let Some(mut session) = st.sessions.remove(id) {
            let _ = session.child.kill();
            let _ = session.child.wait();
        }
        Ok(())
    }
}
