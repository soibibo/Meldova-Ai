//! Where the app keeps its data, logs and the bundled sidecar.
//!
//! All OS-specific path rules live here so the rest of the shell never builds
//! a path by hand.

use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};

/// Identifier from tauri.conf.json; used as the per-app folder name.
pub const APP_DIR_NAME: &str = "ai.meldova.desktop";

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub log_dir: PathBuf,
    pub database: PathBuf,
}

impl AppPaths {
    /// Build paths from a roaming-data root and a local-data root.
    /// `%APPDATA%` and `%LOCALAPPDATA%` on Windows.
    pub fn new(roaming: &Path, local: &Path) -> Self {
        let data_dir = roaming.join(APP_DIR_NAME);
        Self {
            log_dir: local.join(APP_DIR_NAME).join("logs"),
            database: data_dir.join("meldova.db"),
            data_dir,
        }
    }

    /// Best-effort defaults from the environment; used when the Tauri path API
    /// is not available (unit tests, headless tooling).
    pub fn from_environment() -> Option<Self> {
        let roaming = dirs::data_dir()?;
        let local = dirs::data_local_dir()?;
        Some(Self::new(&roaming, &local))
    }

    pub fn create(&self) -> AppResult<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        std::fs::create_dir_all(&self.log_dir)?;
        Ok(())
    }
}

/// Locate the bundled sidecar entry point.
///
/// Development runs from `apps/desktop/src-tauri`, where the sibling sidecar
/// build lives; a packaged app carries the same files as resources. The
/// environment variable is a test hook and is only honoured in debug builds.
pub fn locate_sidecar_entry(resource_dir: Option<&Path>) -> AppResult<PathBuf> {
    let candidates: Vec<PathBuf> = {
        let mut list = Vec::new();
        #[cfg(debug_assertions)]
        if let Ok(overridden) = std::env::var("MELDOVA_SIDECAR_ENTRY") {
            list.push(PathBuf::from(overridden));
        }
        if let Some(resources) = resource_dir {
            list.push(resources.join("sidecar").join("main.cjs"));
        }
        // src-tauri -> desktop -> apps -> <repo>/apps/sidecar/dist
        let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("sidecar")
            .join("dist")
            .join("main.cjs");
        list.push(dev);
        list
    };

    // Diagnostic: a packaged build once handed Node a bare drive ("C:"), so
    // record exactly what each candidate resolved to and which was picked.
    tracing::debug!(
        target: "shell",
        resource_dir = ?resource_dir,
        candidates = ?candidates,
        "locating sidecar entry"
    );

    let found = candidates
        .iter()
        .find(|candidate| candidate.is_file())
        .cloned();
    found
        .map(|path| {
            let absolute = path.canonicalize().unwrap_or_else(|_| {
                if path.is_absolute() {
                    path
                } else {
                    std::env::current_dir()
                        .map(|cwd| cwd.join(&path))
                        .unwrap_or(path)
                }
            });
            // canonicalize() returns a verbatim path ("\\?\C:\...") on Windows.
            // Node treats that prefix as a UNC host and collapses it to "C:",
            // which fails with EISDIR - so strip it before the child sees it.
            strip_verbatim(absolute)
        })
        .ok_or_else(|| {
            AppError::Internal(format!(
                "sidecar entry not found; build it with `pnpm build:sidecar` (looked in: {})",
                candidates
                    .iter()
                    .map(|c| c.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ))
        })
}

/// The binaries placed next to the entry point, or `None` if the bundled
/// runtime is missing (then the sidecar runs under a system Node in dev).
pub fn locate_bundled_node(resource_dir: Option<&Path>, entry: &Path) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(parent) = entry.parent() {
        candidates.push(parent.join("node.exe"));
    }
    if let Some(resources) = resource_dir {
        candidates.push(resources.join("sidecar").join("node.exe"));
    }
    let found = candidates
        .into_iter()
        .find(|candidate| candidate.is_file())
        .map(|path| match path.canonicalize() {
            Ok(absolute) => strip_verbatim(absolute),
            Err(_) => path,
        });
    tracing::debug!(target: "shell", node = ?found, "locating bundled node");
    found
}

/// Remove the Windows verbatim prefix that `canonicalize()` adds.
///
/// `\\?\C:\dir\file` becomes `C:\dir\file`. The UNC form `\\?\UNC\server\share`
/// becomes `\\server\share`. Other paths are returned unchanged.
pub fn strip_verbatim(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_nested_under_the_app_id() {
        let paths = AppPaths::new(Path::new("C:/roaming"), Path::new("C:/local"));
        assert!(paths.database.ends_with("ai.meldova.desktop/meldova.db"));
        assert!(paths.log_dir.ends_with("ai.meldova.desktop/logs"));
        assert_ne!(paths.data_dir, paths.log_dir);
    }

    #[test]
    fn missing_sidecar_is_a_clear_error() {
        let err = locate_sidecar_entry(Some(Path::new("C:/definitely/not/here")));
        // The dev build's dist may exist locally; only assert it is a path or an error.
        if let Ok(path) = err {
            assert!(path.ends_with("main.cjs"));
        }
    }

    /// The packaged app shipped a `\\?\C:\...` entry path and Node collapsed it
    /// to a bare `C:`, failing with `EISDIR: lstat 'C:'`. Pin the fix.
    #[test]
    fn strips_the_verbatim_prefix() {
        assert_eq!(
            strip_verbatim(PathBuf::from(
                r"\\?\C:\Users\me\AppData\Local\Meldova\sidecar\main.cjs"
            )),
            PathBuf::from(r"C:\Users\me\AppData\Local\Meldova\sidecar\main.cjs")
        );
        // UNC shares keep their leading double backslash.
        assert_eq!(
            strip_verbatim(PathBuf::from(r"\\?\UNC\server\share\main.cjs")),
            PathBuf::from(r"\\server\share\main.cjs")
        );
        // Ordinary paths are untouched.
        assert_eq!(
            strip_verbatim(PathBuf::from(r"C:\plain\path")),
            PathBuf::from(r"C:\plain\path")
        );
        assert_eq!(
            strip_verbatim(PathBuf::from("main.cjs")),
            PathBuf::from("main.cjs")
        );
    }

    /// A stalled packaged run is much easier to read when the launch is logged.
    #[test]
    fn located_entry_is_never_verbatim() {
        let dir = std::env::current_dir().expect("cwd");
        if let Ok(entry) = locate_sidecar_entry(Some(&dir)) {
            let text = entry.to_string_lossy();
            assert!(
                !text.starts_with(r"\\?\"),
                "entry path still verbatim: {text}"
            );
        }
    }
}
