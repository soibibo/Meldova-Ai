# Phase 3: Git and GitHub

## Tasks
1. Drive the `git` CLI from Rust with machine-readable output (`status --porcelain=v2 -z`). Detect Git or offer to install it.
2. File tree with status badges; stage, unstage, diff, commit, branch, pull, push; commit graph.
3. AI commit message, editable before use.
4. GitHub sign-in: GitHub App with device flow, so no client secret ships in the app. Store tokens in Credential Manager.
5. Request only Contents (read/write), Checks, Commit statuses and Actions (read).
6. After push, show: pushing, pushed or rejected, then both check runs and commit statuses for the SHA (GitHub has two APIs). Poll with ETags and backoff; link to logs.
7. Offer "let agent fix" with the failed log, treating the log as data.
8. Never force-push without a typed confirmation. Scan staged changes for keys before commit.

## Acceptance
- Commit and push from the app, then see pending turn into success or failure.
- A rejected push explains why and leaves local work untouched.
