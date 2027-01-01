use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: Option<u64>,
}

fn canonical_or_original(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn normalize_project_root(project_path: &str) -> AppResult<PathBuf> {
    let raw = PathBuf::from(project_path);
    if raw.as_os_str().is_empty() {
        return Err(AppError::Invalid("projectPath is required".into()));
    }
    let canon = fs::canonicalize(&raw).map_err(|_| {
        AppError::Invalid(format!("Project path does not exist: {}", raw.display()))
    })?;
    if !canon.is_dir() {
        return Err(AppError::Invalid("projectPath must be a directory".into()));
    }
    Ok(canon)
}

/// Resolve a user-supplied path (absolute or relative to project) and ensure it stays inside project.
/// Symlinks/junctions are resolved via canonicalize when the target exists; for new files we canonicalize the parent.
pub fn resolve_inside_project(project_root: &Path, input: &str) -> AppResult<PathBuf> {
    let candidate = {
        let p = PathBuf::from(input);
        if p.is_absolute() {
            p
        } else {
            project_root.join(p)
        }
    };

    // If it exists, canonicalize fully.
    if candidate.exists() {
        let resolved = fs::canonicalize(&candidate)
            .map_err(|e| AppError::Invalid(format!("Failed to resolve path: {e}")))?;
        ensure_inside(project_root, &resolved)?;
        return Ok(resolved);
    }

    // For non-existent targets (new file), resolve the nearest existing ancestor.
    let mut ancestor = candidate.clone();
    while !ancestor.exists() {
        if !ancestor.pop() {
            return Err(AppError::Invalid("Invalid path".into()));
        }
    }
    let resolved_ancestor = fs::canonicalize(&ancestor)
        .map_err(|e| AppError::Invalid(format!("Failed to resolve path: {e}")))?;
    ensure_inside(project_root, &resolved_ancestor)?;
    // Rebuild tail
    let tail = candidate.strip_prefix(&ancestor).unwrap_or(Path::new(""));
    let resolved = resolved_ancestor.join(tail);
    // Final lexical guard
    ensure_inside(project_root, &canonical_or_original(&resolved))?;
    Ok(resolved)
}

fn ensure_inside(project_root: &Path, resolved: &Path) -> AppResult<()> {
    let root = fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let norm = canonical_or_original(resolved);
    // Case-insensitive check on Windows
    let root_s = root.to_string_lossy().to_lowercase();
    let norm_s = norm.to_string_lossy().to_lowercase();
    let prefix = if root_s.ends_with('\\') {
        root_s.clone()
    } else {
        format!("{}\\", root_s)
    };
    if norm_s == root_s || norm_s.starts_with(&prefix) {
        Ok(())
    } else {
        Err(AppError::Forbidden(format!(
            "Path is outside the project: {}",
            resolved.display()
        )))
    }
}

pub fn read_file(project_root: &Path, path: &str) -> AppResult<Value> {
    let full = resolve_inside_project(project_root, path)?;
    let meta = fs::metadata(&full)
        .map_err(|e| AppError::Internal(format!("read metadata failed: {e}")))?;
    if meta.is_dir() {
        return Err(AppError::Invalid(format!(
            "Path is a directory, not a file: {}. Use list_dir to inspect directory contents.",
            full.display()
        )));
    }
    if meta.len() > 2_000_000 {
        return Err(AppError::Invalid(
            "File too large to read (2MB limit)".into(),
        ));
    }
    let bytes = fs::read(&full).map_err(|e| AppError::Internal(format!("read failed: {e}")))?;
    let content = String::from_utf8_lossy(&bytes).to_string();
    Ok(json!({ "path": display_path(&full), "content": content, "bytes": bytes.len() }))
}

pub fn list_dir(project_root: &Path, path: &str) -> AppResult<Value> {
    let full = resolve_inside_project(project_root, path)?;
    let mut entries: Vec<FileEntry> = Vec::new();
    for item in fs::read_dir(&full).map_err(|e| AppError::Internal(format!("list failed: {e}")))? {
        let item = item.map_err(|e| AppError::Internal(format!("list entry failed: {e}")))?;
        let meta = item.metadata().ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let name = item.file_name().to_string_lossy().to_string();
        // hide common noise
        if name == ".git" || name == "node_modules" || name == "target" || name == "dist" {
            continue;
        }
        entries.push(FileEntry {
            name,
            path: display_path(&item.path()),
            is_dir,
            size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(json!({ "path": display_path(&full), "entries": entries }))
}

fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{}", stripped);
    }
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        return stripped.to_string();
    }
    s
}

fn is_ignored_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | ".next"
            | ".turbo"
            | ".cache"
            | "build"
            | "coverage"
    )
}

pub fn list_files(project_root: &Path, query: &str, max_results: usize) -> AppResult<Value> {
    let root = fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let q = query.trim().to_lowercase();
    let max = max_results.clamp(1, 200);
    let mut out: Vec<Value> = Vec::new();
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(root.clone(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        let read = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut items: Vec<_> = read.filter_map(|e| e.ok()).collect();
        items.sort_by(|a, b| {
            a.file_name()
                .to_string_lossy()
                .to_lowercase()
                .cmp(&b.file_name().to_string_lossy().to_lowercase())
        });

        for item in items {
            let name = item.file_name().to_string_lossy().to_string();
            if is_ignored_name(&name) {
                continue;
            }
            let path = item.path();
            let meta = match item.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let rel = path
                .strip_prefix(&root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            if meta.is_dir() {
                if depth < 6 {
                    stack.push((path, depth + 1));
                }
                if q.is_empty()
                    || rel.to_lowercase().contains(&q)
                    || name.to_lowercase().contains(&q)
                {
                    out.push(json!({ "path": rel, "name": name, "isDir": true }));
                }
            } else if meta.is_file()
                && (q.is_empty()
                    || rel.to_lowercase().contains(&q)
                    || name.to_lowercase().contains(&q))
            {
                out.push(json!({ "path": rel, "name": name, "isDir": false, "size": meta.len() }));
            }
            if out.len() >= max {
                break;
            }
        }
        if out.len() >= max {
            break;
        }
    }

    out.sort_by(|a, b| {
        let ad = a.get("isDir").and_then(|v| v.as_bool()).unwrap_or(false);
        let bd = b.get("isDir").and_then(|v| v.as_bool()).unwrap_or(false);
        let ap = a.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let bp = b.get("path").and_then(|v| v.as_str()).unwrap_or("");
        ad.cmp(&bd).then(ap.to_lowercase().cmp(&bp.to_lowercase()))
    });
    out.truncate(max);
    Ok(json!({ "entries": out }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub path: String,
    pub existed: bool,
    pub previous_content: Option<String>,
}

pub fn checkpoint_file(project_root: &Path, path: &str) -> AppResult<CheckpointRecord> {
    let full = resolve_inside_project(project_root, path)?;
    if full.exists() {
        let meta =
            fs::metadata(&full).map_err(|e| AppError::Internal(format!("metadata failed: {e}")))?;
        if meta.is_dir() {
            return Err(AppError::Invalid("Cannot checkpoint a directory".into()));
        }
        let bytes = fs::read(&full).map_err(|e| AppError::Internal(format!("read failed: {e}")))?;
        Ok(CheckpointRecord {
            path: display_path(&full),
            existed: true,
            previous_content: Some(String::from_utf8_lossy(&bytes).to_string()),
        })
    } else {
        Ok(CheckpointRecord {
            path: display_path(&full),
            existed: false,
            previous_content: None,
        })
    }
}

pub fn restore_checkpoint(record: &CheckpointRecord) -> AppResult<()> {
    let path = PathBuf::from(&record.path);
    if record.existed {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| AppError::Internal(format!("mkdir failed: {e}")))?;
        }
        fs::write(&path, record.previous_content.clone().unwrap_or_default())
            .map_err(|e| AppError::Internal(format!("restore write failed: {e}")))?;
    } else if path.exists() {
        fs::remove_file(&path)
            .map_err(|e| AppError::Internal(format!("restore delete failed: {e}")))?;
    }
    Ok(())
}

fn line_count(s: &str) -> i64 {
    if s.is_empty() {
        0
    } else {
        s.lines().count() as i64
    }
}

pub fn write_file(project_root: &Path, path: &str, content: &str) -> AppResult<Value> {
    let full = resolve_inside_project(project_root, path)?;
    let old = fs::read_to_string(&full).ok();
    let existed = full.exists();
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).map_err(|e| AppError::Internal(format!("mkdir failed: {e}")))?;
    }
    fs::write(&full, content).map_err(|e| AppError::Internal(format!("write failed: {e}")))?;
    let (added, removed) = match old {
        Some(prev) => {
            let a = line_count(content);
            let r = line_count(&prev);
            ((a - r).max(0), (r - a).max(0))
        }
        None => (line_count(content), 0),
    };
    Ok(json!({
        "path": display_path(&full),
        "bytes": content.len(),
        "existed": existed,
        "added": added,
        "removed": removed
    }))
}

pub fn edit_file(
    project_root: &Path,
    path: &str,
    old_string: &str,
    new_string: &str,
    replace_all: bool,
) -> AppResult<Value> {
    let full = resolve_inside_project(project_root, path)?;
    let original =
        fs::read_to_string(&full).map_err(|e| AppError::Internal(format!("read failed: {e}")))?;
    if old_string == new_string {
        return Err(AppError::Invalid(
            "oldString and newString must differ".into(),
        ));
    }
    let count = original.matches(old_string).count();
    if count == 0 {
        return Err(AppError::Invalid("oldString not found".into()));
    }
    if count > 1 && !replace_all {
        return Err(AppError::Invalid(format!(
            "oldString matched {count} times; provide more context or set replaceAll"
        )));
    }
    let replacements = if replace_all { count } else { 1 };
    let updated = if replace_all {
        original.replace(old_string, new_string)
    } else {
        original.replacen(old_string, new_string, 1)
    };
    let old_lines = line_count(old_string) * (replacements as i64);
    let new_lines = line_count(new_string) * (replacements as i64);
    let added = (new_lines - old_lines).max(0);
    let removed = (old_lines - new_lines).max(0);
    fs::write(&full, &updated).map_err(|e| AppError::Internal(format!("write failed: {e}")))?;
    Ok(json!({
        "path": display_path(&full),
        "replacements": replacements,
        "added": added,
        "removed": removed
    }))
}

pub fn search_in_files(project_root: &Path, query: &str, max_results: usize) -> AppResult<Value> {
    // Simple recursive text search (rg may not be bundled). Good enough for MVP.
    let mut results: Vec<Value> = Vec::new();
    let q = query.to_lowercase();
    fn walk(dir: &Path, q: &str, out: &mut Vec<Value>, max: usize, root: &Path) -> AppResult<()> {
        if out.len() >= max {
            return Ok(());
        }
        for item in fs::read_dir(dir).map_err(|e| AppError::Internal(e.to_string()))? {
            if out.len() >= max {
                break;
            }
            let item = item.map_err(|e| AppError::Internal(e.to_string()))?;
            let path = item.path();
            let name = item.file_name().to_string_lossy().to_string();
            if name == ".git" || name == "node_modules" || name == "target" || name == "dist" {
                continue;
            }
            let meta = item.metadata().ok();
            if meta.as_ref().map(|m| m.is_dir()).unwrap_or(false) {
                walk(&path, q, out, max, root)?;
            } else if meta.as_ref().map(|m| m.len()).unwrap_or(0) <= 512_000 {
                if let Ok(text) = fs::read_to_string(&path) {
                    for (i, line) in text.lines().enumerate() {
                        if line.to_lowercase().contains(q) {
                            let rel = path
                                .strip_prefix(root)
                                .unwrap_or(&path)
                                .display()
                                .to_string();
                            out.push(json!({ "path": rel, "line": i + 1, "text": line.chars().take(400).collect::<String>() }));
                            if out.len() >= max {
                                break;
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }
    walk(
        project_root,
        &q,
        &mut results,
        max_results.clamp(1, 200),
        project_root,
    )?;
    Ok(json!({ "query": query, "results": results }))
}

pub fn run_command(
    project_root: &Path,
    command: &str,
    timeout_ms: u64,
    background: bool,
) -> AppResult<Value> {
    // Run via PowerShell on Windows.
    let mut cmd = Command::new("powershell");
    cmd.arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-Command")
        .arg(command);
    cmd.current_dir(project_root);
    #[cfg(windows)]
    {
        // Prevent a console window flashing/popping up when the agent runs commands.
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    if background {
        let child = cmd
            .spawn()
            .map_err(|e| AppError::Internal(format!("command failed to start: {e}")))?;
        return Ok(
            json!({ "pid": child.id(), "background": true, "message": "Command started in background" }),
        );
    }

    let start = std::time::Instant::now();
    let output = cmd
        .output()
        .map_err(|e| AppError::Internal(format!("command failed to start: {e}")))?;
    let duration_ms = start.elapsed().as_millis() as u64;
    let stdout = String::from_utf8_lossy(&output.stdout)
        .chars()
        .take(20000)
        .collect::<String>();
    let stderr = String::from_utf8_lossy(&output.stderr)
        .chars()
        .take(20000)
        .collect::<String>();
    Ok(json!({
        "exitCode": output.status.code(),
        "stdout": stdout,
        "stderr": stderr,
        "durationMs": duration_ms,
        "timedOut": duration_ms > timeout_ms,
    }))
}
