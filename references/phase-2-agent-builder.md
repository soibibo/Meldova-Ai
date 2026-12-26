# Phase 2: Agent, terminal and web builder

## Agent
1. Loop in the sidecar: model, tool calls, results, repeat; with step, token and time limits and a Stop button.
2. Tools: read, list, search (bundle ripgrep), edit (patch-based), write, run command, fetch URL. File and process tools execute in Rust, which enforces path checks (resolve symlinks and junctions).
3. Modes: Ask (default, approve writes and commands), Auto-edit (approve commands), Plan (read only).
4. Checkpoint changed files before each turn so the user can undo.
5. MCP client using the official TypeScript SDK; each server needs approval when added.
6. Summarise old context when near the model's limit.

## Terminal
- xterm.js in the UI, `portable-pty` (ConPTY) in Rust.
- PowerShell default; cmd, Git Bash and WSL selectable. Tabs, resize, copy/paste.
- The user's terminal and the agent's command runner are separate sessions.

## Web builder (Build category)
1. Templates: static HTML, React + Vite, Next.js, Laravel.
2. Layout: chat, file tree, Monaco editor, diff view, preview.
3. Detect Node, PHP and Composer; explain what is missing instead of failing.
4. Start the dev server, detect its port, show it in the isolated preview webview, and offer "send error to agent".

## Acceptance
- "Build a todo app" produces a running preview on Windows.
- A write outside the project is blocked until approved; undo restores files.
