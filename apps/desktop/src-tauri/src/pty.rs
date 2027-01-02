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

fn find_git_bash() -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let mut candidates: Vec<std::path::PathBuf> = Vec::new();

        // Common Git for Windows locations.
        let mut bases: Vec<std::path::PathBuf> = Vec::new();
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            bases.push(std::path::PathBuf::from(&pf).join("Git"));
        }
        if let Some(pf86) = std::env::var_os("ProgramFiles(x86)") {
            bases.push(std::path::PathBuf::from(&pf86).join("Git"));
        }
        if let Some(local) = std::env::var_os("LocalAppData") {
            bases.push(
                std::path::PathBuf::from(&local)
                    .join("Programs")
                    .join("Git"),
            );
        }
        for base in &bases {
            candidates.push(base.join("bin").join("bash.exe"));
            candidates.push(base.join("usr").join("bin").join("bash.exe"));
        }

        // Derive from git.exe location (e.g. ...\Git\cmd\git.exe).
        if let Ok(out) = std::process::Command::new("where.exe")
            .arg("git")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout);
                for line in s.lines().map(str::trim).filter(|l| !l.is_empty()) {
                    let p = std::path::PathBuf::from(line);
                    if let Some(git_dir) = p.parent().and_then(|p| p.parent()) {
                        candidates.push(git_dir.join("bin").join("bash.exe"));
                        candidates.push(git_dir.join("usr").join("bin").join("bash.exe"));
                    }
                }
            }
        }

        // PATH bash.exe, but skip the WSL launcher.
        if let Ok(out) = std::process::Command::new("where.exe")
            .arg("bash.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout);
                for line in s.lines().map(str::trim).filter(|l| !l.is_empty()) {
                    let lower = line.to_ascii_lowercase();
                    if lower.contains("\\windows\\system32\\bash.exe") {
                        continue;
                    }
                    candidates.push(std::path::PathBuf::from(line));
                }
            }
        }

        for c in candidates {
            if c.is_file() {
                return Some(c.to_string_lossy().to_string());
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        None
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

        let mut cmd = if let Some(bash) = find_git_bash() {
            // Git Bash: authentic colors (prompt, ls, git) via login shell profile.
            let mut c = CommandBuilder::new(&bash);
            c.arg("--login");
            c.arg("-i");
            c.env("CHERE_INVOKING", "1"); // keep cwd instead of jumping to HOME
            c.env("TERM", "xterm-256color");
            c.env("COLORTERM", "truecolor");
            c.env("FORCE_COLOR", "1");
            c
        } else {
            // PowerShell fallback with PSReadLine syntax colors + colored prompt.
            let mut c = CommandBuilder::new("powershell.exe");
            c.arg("-NoLogo");
            c.arg("-NoExit");
            c.arg("-Command");
            c.arg(r#"try{Import-Module PSReadLine -EA SilentlyContinue;$e=[char]27;Set-PSReadLineOption -Colors @{Command=$e+'[94m';Parameter=$e+'[33m';String=$e+'[32m';Number=$e+'[96m';Type=$e+'[36m';Variable=$e+'[95m';Operator=$e+'[37m';Member=$e+'[93m';Comment=$e+'[90m';Keyword=$e+'[95m';Error=$e+'[91m';InlinePrediction=$e+'[90m';Selection=$e+'[7m'} -EA SilentlyContinue;try{$PSStyle.OutputRendering='Ansi';$PSStyle.FileInfo.Directory=$e+'[1;94m';$PSStyle.FileInfo.Executable=$e+'[1;32m';$PSStyle.FileInfo.SymbolicLink=$e+'[1;36m';$PSStyle.FileInfo.Extension['.ps1']=$e+'[33m';$PSStyle.FileInfo.Extension['.js']=$e+'[33m';$PSStyle.FileInfo.Extension['.ts']=$e+'[36m';$PSStyle.FileInfo.Extension['.json']=$e+'[33m'}catch{};function prompt{$p=$executionContext.SessionState.Path.CurrentLocation;"$($e)[36mPS $($e)[32m$($p)$($e)[0m$('>'*($nestedPromptLevel+1)) "}}catch{}"#);
            c.env("TERM", "xterm-256color");
            c.env("COLORTERM", "truecolor");
            c
        };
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
