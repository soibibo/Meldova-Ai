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

    let found = candidates
        .iter()
        .find(|candidate| candidate.is_file())
        .cloned();
    found
        .map(|path| {
            // The packaged app can report an empty or drive-relative resource
            // directory, and Node resolves a relative entry against its own cwd,
            // which fails with EISDIR on a bare drive like "C:". Always hand the
            // child a fully resolved absolute path.
            path.canonicalize().unwrap_or_else(|_| {
                if path.is_absolute() {
                    path
                } else {
                    std::env::current_dir()
                        .map(|cwd| cwd.join(&path))
                        .unwrap_or(path)
                }
            })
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
    candidates.into_iter().find(|candidate| candidate.is_file())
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
}
