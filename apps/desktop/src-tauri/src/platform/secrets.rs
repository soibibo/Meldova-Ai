//! Secret storage.
//!
//! Keys live in Windows Credential Manager and nowhere else. The webview can
//! learn *that* a key exists and can delete it, but there is no command that
//! returns a key value to the page. The sidecar receives a key in memory, for
//! the single request that needs it, over the stdin pipe.

use keyring::Entry;

use crate::error::{AppError, AppResult};

/// Credential Manager service name. Target names read
/// `meldova:provider/<id>/<field>`.
pub const SERVICE: &str = "meldova";

/// A validated reference to one credential. Never holds a value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretRef {
    pub account: String,
}

fn is_slug(value: &str) -> bool {
    let mut chars = value.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase())
        && value.len() <= 41
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

impl SecretRef {
    pub fn provider(provider: &str, field: Option<&str>) -> AppResult<Self> {
        if !is_slug(provider) {
            return Err(AppError::SecretInvalid(format!("provider id {provider:?}")));
        }
        let field = field.unwrap_or("api_key");
        if !is_slug(field) {
            return Err(AppError::SecretInvalid(format!("secret field {field:?}")));
        }
        Ok(Self {
            account: format!("provider/{provider}/{field}"),
        })
    }

    pub fn settings(name: &str) -> AppResult<Self> {
        if !is_slug(name) {
            return Err(AppError::SecretInvalid(format!("settings secret {name:?}")));
        }
        Ok(Self {
            account: format!("settings/{name}"),
        })
    }

    /// The value stored by the OS under `SERVICE` + account.
    pub fn target(&self) -> String {
        format!("{SERVICE}:{}", self.account)
    }

    fn entry(&self) -> AppResult<Entry> {
        Entry::new(SERVICE, &self.account).map_err(|err| map_error(&err))
    }

    /// True when a credential exists. The value is never read into this process
    /// for this check, and certainly never leaves it.
    pub fn exists(&self) -> AppResult<bool> {
        let entry = self.entry()?;
        match entry.get_password() {
            Ok(password) => {
                // Drop it immediately; only presence was asked for.
                drop(password);
                Ok(true)
            }
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(err) => Err(map_error(&err)),
        }
    }

    /// Store or overwrite a value. See `store_with_confirmation` in the command
    /// layer, which re-reads to verify.
    pub fn store(&self, value: &str) -> AppResult<()> {
        if value.trim().is_empty() {
            return Err(AppError::SecretInvalid("empty secret".into()));
        }
        if value.len() > 8192 {
            return Err(AppError::SecretInvalid("secret too long".into()));
        }
        self.entry()?
            .set_password(value)
            .map_err(|err| map_error(&err))
    }

    /// Remove a credential. Removing one that does not exist is not an error.
    pub fn delete(&self) -> AppResult<()> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(map_error(&err)),
        }
    }
}

fn map_error(err: &keyring::Error) -> AppError {
    // Report the class of failure, never the contents.
    match err {
        keyring::Error::NoDefaultStore => AppError::SecretStoreUnavailable,
        keyring::Error::NoStorageAccess(_) => AppError::SecretStoreUnavailable,
        other => AppError::SecretInvalid(format!("credential store refused: {}", short(other))),
    }
}

fn short(err: &keyring::Error) -> String {
    let text = err.to_string();
    text.chars().take(120).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_stable_account_names() {
        let reference = SecretRef::provider("openai", None).unwrap();
        assert_eq!(reference.account, "provider/openai/api_key");
        assert_eq!(reference.target(), "meldova:provider/openai/api_key");

        let reference = SecretRef::provider("google", Some("api_key")).unwrap();
        assert_eq!(reference.account, "provider/google/api_key");
    }

    #[test]
    fn rejects_path_or_injection_shaped_ids() {
        for bad in [
            "OpenAI",
            "",
            "a/b",
            "a:b",
            "a b",
            "a".repeat(64).as_str(),
            "../x",
        ] {
            assert!(SecretRef::provider(bad, None).is_err(), "{bad}");
        }
        assert!(SecretRef::provider("ok", Some("Bad Field")).is_err());
    }
}
