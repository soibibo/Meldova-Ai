# Phase 0: Foundation

## Tasks
1. Scaffold the pnpm workspace and Tauri 2 app with React, TypeScript, Vite and Tailwind.
2. Sidecar: bundle a pinned Node 22+ runtime with the built JavaScript. Rust starts, monitors, restarts and kills it (use a Windows Job Object so no orphans remain).
3. IPC: JSON-RPC over the sidecar's stdin/stdout. Do not open a localhost port. Define messages in `packages/shared` with Zod; logs go to stderr.
4. Storage: SQLite with migrations for projects, conversations, messages, providers (no secrets), jobs, approvals.
5. Secrets: Rust `keyring` crate. The sidecar receives a key only in memory, for the request that needs it.
6. UI shell: left rail, command palette, dark/light theme, lazy routes.
7. Tauri capabilities: grant each window only the commands it needs; set a strict CSP.
8. CI on Windows: lint, typecheck, `cargo test`, unit tests, build.

## Acceptance
- Installs and runs on a clean Windows PC without Node installed.
- Killing the sidecar restarts it; closing the app leaves no processes.
- A saved key appears in no file or log.
