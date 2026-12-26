# Phase 7: Release, then Mac

## Windows
1. NSIS installer with WebView2 bootstrapper.
2. Code signing: check which providers accept applicants in your country and business type.
3. Tauri updater with signed updates; back up the update private key offline.
4. Opt-in crash reports with secrets and file contents removed.
5. Privacy page stating exactly what leaves the machine.
6. Third-party licence notices.
7. Test on a clean Windows 10 and 11, standard user account, paths with spaces and non-English characters, and offline.
8. Security pass: path escapes, command approval bypass, prompt injection from repo files, preview access to IPC.

## Mac (later)
Implement `platform/` for zsh, Keychain and paths; ship arm64 (and x64 if wanted) sidecar and binaries; Metal llama.cpp build; test in WebKit; sign and notarise with an Apple Developer account.
