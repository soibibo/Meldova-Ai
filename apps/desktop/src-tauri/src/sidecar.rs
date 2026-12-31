//! Owns the sidecar process: spawn, confine, talk, restart, stop.
//!
//! One supervisor per app instance. It is deliberately synchronous and
//! thread-safe: every command that talks to the sidecar runs the blocking call
//! on a blocking-capable Tokio thread, never on a core worker.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::platform::JobObject;

/// Default wait for any single sidecar response.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
/// Time the sidecar gets to exit after its stdin closes.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
/// Upper bound on queued frames if nobody is waiting for them.
const MAX_QUEUED_FRAMES: usize = 256;
/// How many restarts the supervisor will attempt in quick succession.
const MAX_CRASH_RESTARTS: u32 = 5;
/// A sidecar that survived this long is considered healthy again.
const RESTART_RESET_WINDOW: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SidecarState {
    Starting,
    Ready,
    Restarting,
    Offline,
    Stopped,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct LastExit {
    pub code: Option<i32>,
    pub reason: String,
    pub at: String,
}

pub struct SupervisorConfig {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Called on the stdout reader thread for every `stream.*` notification.
    /// Kept as a plain callback so the supervisor does not know about Tauri.
    pub on_stream: Option<StreamSink>,
}

/// A sidecar notification handed to the shell. The value is the raw JSON frame.
pub type StreamSink = Arc<dyn Fn(Value) + Send + Sync>;

pub struct Running {
    child: Mutex<Child>,
    job: JobObject,
    stdin: Mutex<Option<std::process::ChildStdin>>,
    events: Mutex<Receiver<Event>>,
    pending: Mutex<VecDeque<Value>>,
    threads: Vec<JoinHandle<()>>,
    request_id: AtomicU64,
    pub pid: u32,
    spawned: Instant,
}

enum Event {
    Line(String),
    Eof,
}

impl Running {
    fn next_id(&self) -> String {
        format!(
            "shell-{}",
            self.request_id.fetch_add(1, Ordering::SeqCst) + 1
        )
    }

    fn write_frame(&self, frame: &Value) -> AppResult<()> {
        let line = serde_json::to_string(frame)?;
        let mut guard = self
            .stdin
            .lock()
            .map_err(|_| AppError::Internal("sidecar stdin lock poisoned".into()))?;
        let writer = guard.as_mut().ok_or(AppError::SidecarUnavailable)?;
        writer.write_all(line.as_bytes())?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        Ok(())
    }

    fn pump(&self) {
        let batch: Vec<Event> = {
            let Ok(events) = self.events.lock() else {
                return;
            };
            let mut collected = Vec::new();
            while let Ok(event) = events.try_recv() {
                collected.push(event);
            }
            collected
        };
        for event in batch {
            self.accept(event);
        }
    }

    fn accept(&self, event: Event) {
        match event {
            Event::Eof => {}
            Event::Line(line) => {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    tracing::warn!(target: "sidecar", "sidecar wrote a non-JSON stdout line");
                    return;
                };
                if value.get("id").is_some() {
                    if let Ok(mut queue) = self.pending.lock() {
                        queue.push_back(value);
                        while queue.len() > MAX_QUEUED_FRAMES {
                            queue.pop_front();
                        }
                    }
                } else if let Some(method) = value.get("method").and_then(Value::as_str) {
                    // Stream frames are forwarded from the reader thread; by
                    // the time they appear here they are already delivered.
                    if method.starts_with("stream.") || method.starts_with("agent.") {
                        return;
                    }
                    tracing::debug!(
                        target: "sidecar",
                        event = method,
                        payload = %value.get("params").cloned().unwrap_or(serde_json::Value::Null)
                    );
                }
            }
        }
    }

    /// Blocking request/response.
    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> AppResult<Value> {
        self.pump();
        let id = self.next_id();
        self.write_frame(
            &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;

        let deadline = Instant::now() + timeout;
        loop {
            let found = {
                let Ok(mut queue) = self.pending.lock() else {
                    return Err(AppError::Internal("sidecar response lock poisoned".into()));
                };
                queue
                    .iter()
                    .position(|frame| frame.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    .and_then(|index| queue.remove(index))
            };
            if let Some(frame) = found {
                return match frame.get("error") {
                    Some(error) => Err(AppError::SidecarProtocol(format!(
                        "{} ({})",
                        error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("sidecar error"),
                        error.get("code").and_then(Value::as_i64).unwrap_or(0)
                    ))),
                    None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
                };
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(AppError::SidecarTimeout);
            }
            let event = {
                let Ok(events) = self.events.lock() else {
                    return Err(AppError::SidecarUnavailable);
                };
                events.recv_timeout(remaining.min(Duration::from_millis(200)))
            };
            match event {
                Ok(event) => self.accept(event),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(AppError::SidecarUnavailable),
            }
        }
    }

    /// True when the process has exited.
    pub fn exited(&self) -> bool {
        match self.child.lock() {
            Ok(mut child) => matches!(child.try_wait(), Ok(Some(_))),
            Err(_) => true,
        }
    }

    fn uptime(&self) -> Duration {
        self.spawned.elapsed()
    }

    /// Close stdin, wait briefly, then terminate the whole job.
    pub fn stop(&self) {
        if let Ok(mut guard) = self.stdin.lock() {
            *guard = None;
        }
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while Instant::now() < deadline {
            if self.exited() {
                return;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        self.kill();
    }

    /// Terminate now. The job object reaches grandchildren, not just our child.
    pub fn kill(&self) {
        let _ = self.job.terminate();
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn join(&mut self) {
        for handle in self.threads.drain(..) {
            let _ = handle.join();
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // Belt and braces: never leave a process behind, even if stop() was not
        // called. Dropping the job also kills anything left inside it.
        let _ = self.job.terminate();
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.join();
    }
}

struct Inner {
    config: SupervisorConfig,
    state: Mutex<SidecarState>,
    running: Mutex<Option<Running>>,
    ready: Mutex<Option<Value>>,
    last_exit: Mutex<Option<LastExit>>,
    error: Mutex<Option<String>>,
    restarts: Mutex<u32>,
}

#[derive(Clone)]
pub struct SidecarHandle {
    inner: Arc<Inner>,
}

impl SidecarHandle {
    pub fn new(config: SupervisorConfig) -> Self {
        Self {
            inner: Arc::new(Inner {
                config,
                state: Mutex::new(SidecarState::Starting),
                running: Mutex::new(None),
                ready: Mutex::new(None),
                last_exit: Mutex::new(None),
                error: Mutex::new(None),
                restarts: Mutex::new(0),
            }),
        }
    }

    pub fn state(&self) -> SidecarState {
        self.inner
            .state
            .lock()
            .map(|s| s.clone())
            .unwrap_or(SidecarState::Offline)
    }

    pub fn ready_info(&self) -> Option<Value> {
        self.inner.ready.lock().ok().and_then(|r| r.clone())
    }

    pub fn restarts(&self) -> u32 {
        self.inner.restarts.lock().map(|r| *r).unwrap_or(0)
    }

    pub fn last_exit(&self) -> Option<LastExit> {
        self.inner.last_exit.lock().ok().and_then(|e| e.clone())
    }

    pub fn error(&self) -> Option<String> {
        self.inner.error.lock().ok().and_then(|e| e.clone())
    }

    fn set_state(&self, state: SidecarState) {
        if let Ok(mut slot) = self.inner.state.lock() {
            *slot = state;
        }
    }

    fn set_error(&self, message: Option<String>) {
        if let Ok(mut slot) = self.inner.error.lock() {
            *slot = message;
        }
    }

    /// Start the process and wait for its `sidecar.ready` announcement.
    /// Safe to call again after a crash; an already-running sidecar is kept.
    pub fn start(&self) -> AppResult<()> {
        let mut slot = self
            .inner
            .running
            .lock()
            .map_err(|_| AppError::Internal("sidecar lock poisoned".into()))?;
        if let Some(current) = slot.as_ref() {
            if !current.exited() {
                return Ok(());
            }
        }

        self.set_state(SidecarState::Starting);
        self.set_error(None);

        let config = &self.inner.config;
        let mut command = Command::new(&config.program);
        command
            // node:sqlite is still flagged experimental; the warning would be the
            // first line on stderr, which must carry only our JSON log records.
            .arg("--disable-warning=ExperimentalWarning")
            .args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("MELDOVA_SIDECAR", "1")
            // A developer machine may carry provider keys in the environment.
            // They must not leak into the agent's own process by accident.
            .env_remove("OPENAI_API_KEY")
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .env_remove("GEMINI_API_KEY");
        #[cfg(windows)]
        {
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        for (key, value) in &config.env {
            command.env(key, value);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        // Record exactly what the child is launched with. A packaged build once
        // handed Node a bare drive ("C:"), and without this line the only
        // evidence was Node's own crash output.
        tracing::info!(
            target: "shell",
            program = %config.program,
            args = ?config.args,
            cwd = ?std::env::current_dir().ok(),
            "spawning sidecar"
        );

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                let message = format!("Could not start the sidecar ({}): {err}", config.program);
                self.set_state(SidecarState::Offline);
                self.set_error(Some(message.clone()));
                return Err(AppError::Internal(message));
            }
        };
        let pid = child.id();

        // Confine first: an app crash must not leave this process running.
        let job = match JobObject::create().and_then(|job| job.assign(pid).map(|()| job)) {
            Ok(job) => job,
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                self.set_state(SidecarState::Offline);
                self.set_error(Some(err.to_string()));
                return Err(err);
            }
        };

        let stdin = child.stdin.take();
        let (tx, rx) = mpsc::channel::<Event>();
        let mut threads = Vec::new();

        if let Some(stdout) = child.stdout.take() {
            let tx = tx.clone();
            let log = tracing::dispatcher::get_default(|d| d.clone());
            let on_stream = config.on_stream.clone();
            threads.push(
                std::thread::Builder::new()
                    .name("sidecar-stdout".into())
                    .spawn(move || {
                        let _guard = tracing::dispatcher::set_default(&log);
                        let reader = BufReader::new(stdout);
                        for line in reader.split(b'\n') {
                            match line {
                                Ok(bytes) => {
                                    let text = String::from_utf8_lossy(&bytes).into_owned();
                                    // Deliver stream frames here, where they are read.
                                    // A call() only pumps the channel while it waits,
                                    // and a streaming turn runs while nothing calls.
                                    if let Some(sink) = on_stream.as_ref() {
                                        if let Some(frame) = stream_frame(&text) {
                                            let _ = std::panic::catch_unwind(
                                                std::panic::AssertUnwindSafe(|| sink(frame)),
                                            );
                                        }
                                    }
                                    if tx.send(Event::Line(text)).is_err() {
                                        break;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        let _ = tx.send(Event::Eof);
                    })?,
            );
        }

        if let Some(stderr) = child.stderr.take() {
            threads.push(
                std::thread::Builder::new()
                    .name("sidecar-stderr".into())
                    .spawn(move || {
                        // The sidecar emits one JSON log record per line on stderr.
                        let reader = BufReader::new(stderr);
                        for line in reader.lines().map_while(Result::ok) {
                            tracing::info!(target: "sidecar", "{}", line);
                        }
                    })?,
            );
        }

        let running = Running {
            child: Mutex::new(child),
            job,
            stdin: Mutex::new(stdin),
            events: Mutex::new(rx),
            pending: Mutex::new(VecDeque::new()),
            threads,
            request_id: AtomicU64::new(0),
            pid,
            spawned: Instant::now(),
        };

        // Wait for the ready announcement without holding it inside the slot
        // for the whole wait, so callers can see "starting".
        let ready = wait_for_ready(&running, Duration::from_secs(10));
        match ready {
            Ok(info) => {
                if let Ok(mut ready) = self.inner.ready.lock() {
                    *ready = Some(info);
                }
                *slot = Some(running);
                self.set_state(SidecarState::Ready);
                tracing::info!(target: "shell", pid, "sidecar ready");
                Ok(())
            }
            Err(err) => {
                // Keep the dead process in the slot so Drop still reaps it, but
                // report why it never came up.
                running.kill();
                if let Ok(mut exit) = self.inner.last_exit.lock() {
                    *exit = Some(LastExit {
                        code: None,
                        reason: "never announced ready".into(),
                        at: now_iso(),
                    });
                }
                self.set_state(SidecarState::Offline);
                self.set_error(Some(err.to_string()));
                Err(err)
            }
        }
    }

    /// Perform the handshake: the shell tells the sidecar where its database is.
    pub fn handshake(&self, database: &str, log_dir: &str) -> AppResult<Value> {
        self.call(
            "sidecar.handshake",
            json!({
                "protocolVersion": 1,
                "shellVersion": env!("CARGO_PKG_VERSION"),
                "databasePath": database,
                "logDir": log_dir,
            }),
            DEFAULT_TIMEOUT,
        )
    }

    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> AppResult<Value> {
        let guard = self
            .inner
            .running
            .lock()
            .map_err(|_| AppError::Internal("sidecar lock poisoned".into()))?;
        let running = guard.as_ref().ok_or(AppError::SidecarUnavailable)?;
        running.call(method, params, timeout)
    }

    /// Stop the process and leave the supervisor stopped (restart policy off)
    /// until `start` is called again.
    pub fn stop(&self, reason: &str) {
        let mut guard = match self.inner.running.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        if let Some(running) = guard.take() {
            running.stop();
            if let Ok(mut exit) = self.inner.last_exit.lock() {
                *exit = Some(LastExit {
                    code: None,
                    reason: reason.to_string(),
                    at: now_iso(),
                });
            }
        }
        self.set_state(SidecarState::Stopped);
    }

    /// Restart with a fresh process. Used by the Diagnostics screen and after
    /// a crash.
    pub fn restart(&self, reason: &str) -> AppResult<()> {
        self.set_state(SidecarState::Restarting);
        {
            let mut guard = self
                .inner
                .running
                .lock()
                .map_err(|_| AppError::Internal("sidecar lock poisoned".into()))?;
            if let Some(running) = guard.take() {
                // Kill rather than ask politely: a hung sidecar must not block
                // the restart.
                running.kill();
                if let Ok(mut exit) = self.inner.last_exit.lock() {
                    *exit = Some(LastExit {
                        code: None,
                        reason: reason.to_string(),
                        at: now_iso(),
                    });
                }
            }
            if let Ok(mut slot) = self.inner.restarts.lock() {
                *slot += 1;
            }
        }
        self.start()
    }

    /// Called from a watchdog: restart the sidecar if it died unexpectedly.
    /// Returns true when a restart was attempted.
    pub fn ensure_running(&self) -> bool {
        let died = {
            let Ok(guard) = self.inner.running.lock() else {
                return false;
            };
            match guard.as_ref() {
                Some(running) => running.exited(),
                None => false,
            }
        };
        if !died {
            return false;
        }

        let uptime = {
            let Ok(guard) = self.inner.running.lock() else {
                return false;
            };
            guard.as_ref().map(Running::uptime)
        };
        // A sidecar that ran a while is counted as a new incident, so a stable
        // app can recover from occasional crashes without hitting the cap.
        if matches!(uptime, Some(up) if up > RESTART_RESET_WINDOW) {
            if let Ok(mut slot) = self.inner.restarts.lock() {
                *slot = 0;
            }
        }
        if self.restarts() > MAX_CRASH_RESTARTS {
            self.set_state(SidecarState::Offline);
            self.set_error(Some(
                "The sidecar keeps crashing; restart it from Settings.".into(),
            ));
            return false;
        }

        tracing::warn!(target: "shell", "sidecar exited unexpectedly; restarting");
        let _ = self.restart("crashed");
        true
    }
}

fn wait_for_ready(running: &Running, timeout: Duration) -> AppResult<Value> {
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(AppError::SidecarTimeout);
        }
        let event = {
            let Ok(events) = running.events.lock() else {
                return Err(AppError::SidecarUnavailable);
            };
            events.recv_timeout(remaining.min(Duration::from_millis(100)))
        };
        match event {
            Ok(Event::Line(line)) => {
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if value.get("method").and_then(Value::as_str) == Some("sidecar.ready") {
                        return Ok(value.get("params").cloned().unwrap_or(Value::Null));
                    }
                    running.accept(Event::Line(line));
                }
            }
            Ok(Event::Eof) => return Err(AppError::SidecarUnavailable),
            Err(RecvTimeoutError::Timeout) => {
                if running.exited() {
                    return Err(AppError::SidecarUnavailable);
                }
            }
            Err(RecvTimeoutError::Disconnected) => return Err(AppError::SidecarUnavailable),
        }
    }
}

fn now_iso() -> String {
    // Seconds precision is enough for a diagnostic line, and avoids a date crate.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}s-since-epoch", now.as_secs())
}

/// Parse a stdout line and return it only when it is a stream/agent notification.
fn stream_frame(line: &str) -> Option<Value> {
    let value: Value = serde_json::from_str(line).ok()?;
    let method = value.get("method").and_then(Value::as_str)?;
    if (method.starts_with("stream.") || method.starts_with("agent.")) && value.get("id").is_none()
    {
        Some(value)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node() -> Option<String> {
        which_node()
    }

    fn which_node() -> Option<String> {
        let output = Command::new("where").arg("node").output().ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        text.lines().next().map(|line| line.trim().to_string())
    }

    fn entry() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("sidecar")
            .join("dist")
            .join("main.cjs")
    }

    /// The whole lifecycle in one test: spawn, handshake, kill, observe, restart.
    /// Skipped when the sidecar has not been built yet.
    #[test]
    fn supervises_a_real_sidecar() {
        let (Some(node), entry) = (node(), entry()) else {
            eprintln!("skipping: node or sidecar build missing");
            return;
        };
        if !entry.is_file() {
            eprintln!("skipping: sidecar build missing at {}", entry.display());
            return;
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let db = dir.path().join("meldova.db");
        let handle = SidecarHandle::new(SupervisorConfig {
            program: node,
            args: vec![entry.display().to_string()],
            env: vec![],
            on_stream: None,
        });

        handle.start().expect("sidecar starts");
        assert!(matches!(handle.state(), SidecarState::Ready));
        let ready = handle.ready_info().expect("ready params");
        assert_eq!(
            ready.get("protocolVersion").and_then(Value::as_i64),
            Some(1)
        );

        let handshake = handle
            .handshake(&db.display().to_string(), &dir.path().display().to_string())
            .expect("handshake");
        assert_eq!(
            handshake.get("protocolVersion").and_then(Value::as_i64),
            Some(1)
        );

        let pong = handle
            .call("sidecar.ping", json!({}), DEFAULT_TIMEOUT)
            .expect("ping");
        assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));

        // Kill out from under the supervisor: the watchdog must bring it back.
        let pid = {
            let guard = handle.inner.running.lock().unwrap();
            guard.as_ref().expect("running").pid
        };
        kill_pid(pid);
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if handle.ensure_running() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(handle.restarts() >= 1, "restart was not attempted");
        assert!(
            matches!(handle.state(), SidecarState::Ready),
            "state not ready after restart"
        );

        let new_pid = {
            let guard = handle.inner.running.lock().unwrap();
            guard.as_ref().expect("running").pid
        };
        assert_ne!(pid, new_pid, "restart reused the dead process");

        handle.stop("test finished");
        assert!(matches!(handle.state(), SidecarState::Stopped));
        assert!(!process_alive(new_pid), "sidecar outlived stop()");
    }

    #[cfg(windows)]
    fn kill_pid(pid: u32) {
        use std::process::Command;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .output();
    }

    #[cfg(not(windows))]
    fn kill_pid(pid: u32) {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).output();
    }

    #[cfg(windows)]
    fn process_alive(pid: u32) -> bool {
        use std::process::Command;
        let output = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output();
        match output {
            Ok(out) => String::from_utf8_lossy(&out.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }

    #[cfg(not(windows))]
    fn process_alive(pid: u32) -> bool {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[test]
    fn call_fails_cleanly_when_nothing_is_running() {
        let handle = SidecarHandle::new(SupervisorConfig {
            program: "no-such-binary".into(),
            args: vec![],
            env: vec![],
            on_stream: None,
        });
        let err = handle.call("sidecar.ping", json!({}), Duration::from_millis(10));
        assert!(matches!(err, Err(AppError::SidecarUnavailable)));
    }
}
