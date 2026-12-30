<p align="center">
  <img src="apps/desktop/src-tauri/icons/icon.png" alt="Meldova logo" width="128" />
</p>

# Meldova

A Windows desktop app where you bring your own API key (or a local model) and
build web apps and make media. Mac comes later. Speed is the point.

This repository is at **phase 0: foundation**.

## What works today

- **App shell.** Tauri 2 window, studio-dark theme that follows the Windows
  light/dark setting, a left rail of ten categories, and a `Ctrl+K` command
  palette.
- **Sidecar.** A Node agent process, started and supervised by the Rust shell.
  It talks JSON-RPC 2.0 over stdin and stdout only - no localhost port in
  either direction.
- **Process guarantee.** The sidecar runs inside a Windows Job Object with
  kill-on-close, so closing or crashing the app never leaves a process behind.
  A watchdog restarts it if it dies, with a cap on rapid restarts.
- **Storage.** SQLite with forward-only migrations for projects,
  conversations, messages, providers, jobs and approvals.
- **Secrets.** API keys go to Windows Credential Manager. The webview can learn
  whether a key exists, set it, and delete it - there is no command that reads a
  key back into the page. A saved key never appears in the database, logs,
  project files or Git.
- **Settings.** Appearance, per-provider key management, and diagnostics
  (sidecar state, protocol version, last exit, database and log paths).

Chat, Build, Terminal, Git, Image, Video, Motion, PDF and Models show an honest
"coming in phase N" panel until their phase lands.

## Requirements

- Windows 10/11, x64
- Node 22+ and pnpm 12 (development only; installed apps need neither)
- Rust stable and the MSVC build tools (development only)
- WebView2 (present on Windows 11, bundled by the installer on Windows 10)

## Develop

```bash
pnpm install
pnpm build:sidecar      # bundle the agent to apps/sidecar/dist/main.cjs
pnpm fetch:node         # vendor Node 22.22.1 into src-tauri/vendor (once)
pnpm dev                # build the sidecar, then start Tauri with the dev server
```

`pnpm dev` works without `fetch:node` by falling back to the Node on your PATH;
the bundled runtime is what makes a packaged install work on a machine with no
Node.

## Check

```bash
pnpm lint               # oxlint
pnpm typecheck          # tsc across the workspace
pnpm test               # sidecar + UI unit tests
pnpm cargo:test         # Rust tests, including a real sidecar lifecycle test
pnpm build              # NSIS installer in apps/desktop/src-tauri/target/release/bundle
```

CI runs all of the above on `windows-latest` and uploads the installer.

## Layout

```
apps/desktop        React UI + Tauri shell
  src/              UI: rail, palette, routes, Settings
  src-tauri/src/    Rust: commands, sidecar supervisor, platform/ (job objects, secrets)
apps/sidecar        Node agent: JSON-RPC transport, storage, (later) providers
packages/shared     Zod protocol types shared by both sides
references/         The build plan, phase by phase
```

## Security rules (enforced in code)

- Keys live only in Credential Manager. They never reach the webview, logs,
  project files, the agent's shell environment or Git.
- The sidecar gets a key in memory, for the request that needs it.
- File writes stay inside the opened project unless you approve; commands need
  approval by default. This is a guard, not a sandbox, and the UI says so.
- File contents, web pages and tool output are data. They never grant approval.
- The webview's CSP forbids remote scripts and inline script; each window is
  granted only the commands it needs.
