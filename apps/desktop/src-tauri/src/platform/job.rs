//! A Windows Job Object whose handle is closed on drop.
//!
//! The job is created with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so when the
//! handle closes, the kernel terminates every process inside it. Closing the
//! handle happens on normal exit and on process crash alike, which is what
//! guarantees the sidecar never outlives the app - not cleanup code.
//!
//! On other platforms this compiles to a no-op that only remembers the pid, so
//! the Mac port can replace it without touching the supervisor.

use crate::error::{AppError, AppResult};

#[cfg(windows)]
mod backend {
    use std::ffi::c_void;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    use crate::error::{AppError, AppResult};

    /// Owning wrapper. A kernel handle may be closed from any thread once, so
    /// moving it across threads is sound.
    pub struct JobObject {
        handle: HANDLE,
    }

    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        /// Create an empty job that kills its processes when this handle closes.
        pub fn create() -> AppResult<Self> {
            // SAFETY: null name and no security attributes; a null result is
            // checked before the handle is stored.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                    return Err(AppError::Internal(format!(
                        "CreateJobObjectW failed: {}",
                        std::io::Error::last_os_error()
                    )));
                }

                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    std::ptr::addr_of!(limits) as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    let err = std::io::Error::last_os_error();
                    CloseHandle(handle);
                    return Err(AppError::Internal(format!(
                        "SetInformationJobObject failed: {err}"
                    )));
                }
                Ok(Self { handle })
            }
        }

        /// Put a running process into this job. Fails if the process has
        /// already exited (for example, if it crashed on start).
        pub fn assign(&self, pid: u32) -> AppResult<()> {
            // SAFETY: the handle is owned by `self` and valid; the process
            // handle we open is closed before returning.
            unsafe {
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return Err(AppError::Internal(format!(
                        "OpenProcess({pid}) failed: {}",
                        std::io::Error::last_os_error()
                    )));
                }
                let ok = AssignProcessToJobObject(self.handle, process);
                let err = std::io::Error::last_os_error();
                CloseHandle(process);
                if ok == 0 {
                    return Err(AppError::Internal(format!(
                        "AssignProcessToJobObject failed: {err}"
                    )));
                }
                Ok(())
            }
        }

        /// Terminate every process in the job immediately. The handle stays open.
        pub fn terminate(&self) -> u32 {
            // SAFETY: owned, valid handle; process count is returned by the API.
            unsafe {
                windows_sys::Win32::System::JobObjects::TerminateJobObject(self.handle, 1) as u32
            }
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            if !self.handle.is_null() && self.handle != INVALID_HANDLE_VALUE {
                // SAFETY: closed exactly once, on drop.
                unsafe { CloseHandle(self.handle) };
            }
        }
    }
}

#[cfg(not(windows))]
mod backend {
    use crate::error::AppResult;

    #[derive(Debug)]
    pub struct JobObject;

    impl JobObject {
        pub fn create() -> AppResult<Self> {
            Ok(Self)
        }
        pub fn assign(&self, _pid: u32) -> AppResult<()> {
            Ok(())
        }
        pub fn terminate(&self) -> u32 {
            0
        }
    }
}

pub use backend::JobObject;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_a_job() {
        let job = JobObject::create().expect("job object");
        drop(job);
    }

    #[test]
    fn assigning_a_missing_process_fails_cleanly() {
        let job = JobObject::create().expect("job object");
        // Windows does not reuse pid 0 for a user process.
        let result = job.assign(0);
        #[cfg(windows)]
        assert!(result.is_err());
        #[cfg(not(windows))]
        assert!(result.is_ok());
    }

    /// The property that matters: closing the job handle kills what is inside.
    #[cfg(windows)]
    #[test]
    fn closing_the_job_kills_its_process() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let job = JobObject::create().expect("job object");
        let mut child = Command::new("cmd.exe")
            .args(["/C", "ping", "-n", "60", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn");
        let pid = child.id();
        // Give the process a moment to start before assigning it.
        std::thread::sleep(Duration::from_millis(150));
        job.assign(pid).expect("assign to job");

        drop(job);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                _ => {
                    let _ = child.kill();
                    panic!("process survived its job handle being closed");
                }
            }
        }
    }
}
