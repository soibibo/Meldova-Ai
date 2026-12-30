//! The error type returned by every Tauri command.
//!
//! Commands reject with a single string of the shape `code: message`. The
//! message is written to be safe to show in the UI: it never contains a secret,
//! a file's contents, or a credential-store value.

use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("sidecar_unavailable: the agent process is not running")]
    SidecarUnavailable,

    #[error("sidecar_timeout: the agent process did not answer in time")]
    SidecarTimeout,

    #[error("sidecar_protocol: {0}")]
    SidecarProtocol(String),

    #[error("secret_invalid: {0}")]
    SecretInvalid(String),

    #[error("secret_store_unavailable: Windows Credential Manager could not be reached")]
    SecretStoreUnavailable,

    #[error("invalid: {0}")]
    Invalid(String),

    #[error("forbidden: {0}")]
    Forbidden(String),

    #[error("io_failed: {0}")]
    Io(String),

    #[error("internal: {0}")]
    Internal(String),
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::Io(err.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        AppError::SidecarProtocol(err.to_string())
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_as_code_and_message() {
        let json = serde_json::to_string(&AppError::SecretInvalid("provider id".into())).unwrap();
        assert_eq!(json, "\"secret_invalid: provider id\"");
    }

    #[test]
    fn every_variant_starts_with_a_stable_code() {
        let variants = [
            AppError::SidecarUnavailable,
            AppError::SidecarTimeout,
            AppError::SidecarProtocol("x".into()),
            AppError::SecretInvalid("y".into()),
            AppError::SecretStoreUnavailable,
            AppError::Invalid("i".into()),
            AppError::Forbidden("f".into()),
            AppError::Io("z".into()),
            AppError::Internal("w".into()),
        ];
        for variant in variants {
            let text = variant.to_string();
            let (code, message) = text.split_once(": ").expect("code: message");
            assert!(
                code.chars().all(|c| c.is_ascii_lowercase() || c == '_'),
                "{code}"
            );
            assert!(!message.is_empty());
        }
    }
}
