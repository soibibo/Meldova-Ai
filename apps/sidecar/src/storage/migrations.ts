/**
 * Forward-only schema migrations.
 *
 * Each entry runs exactly once, inside a transaction, and records itself in
 * schema_migrations. Never edit a migration that has shipped; add a new one.
 *
 * No table here may hold a secret. Provider rows hold a *reference* to a
 * credential (its account name), never a key, token or password.
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'core',
    sql: `
      CREATE TABLE projects (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        root_path     TEXT NOT NULL UNIQUE,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        last_opened_at TEXT
      );

      -- Provider configuration. secret_ref names a Credential Manager account;
      -- the credential value itself lives only in Windows Credential Manager.
      CREATE TABLE providers (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        label         TEXT NOT NULL,
        base_url      TEXT,
        default_model TEXT,
        secret_ref    TEXT,
        enabled       INTEGER NOT NULL DEFAULT 1,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE conversations (
        id            TEXT PRIMARY KEY,
        project_id    TEXT REFERENCES projects(id) ON DELETE CASCADE,
        title         TEXT NOT NULL DEFAULT 'New chat',
        model         TEXT,
        provider_id   TEXT REFERENCES providers(id) ON DELETE SET NULL,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        archived      INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX conversations_project_idx ON conversations(project_id, updated_at DESC);

      CREATE TABLE messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role            TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
        content         TEXT NOT NULL DEFAULT '',
        meta            TEXT,
        token_count     INTEGER,
        created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at);

      -- Long-running work that must survive a restart.
      CREATE TABLE jobs (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        status        TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
        payload       TEXT,
        progress      REAL NOT NULL DEFAULT 0,
        result        TEXT,
        error         TEXT,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        finished_at   TEXT
      );
      CREATE INDEX jobs_status_idx ON jobs(status, created_at);

      -- Every approval decision, so the UI and an audit can say what ran and why.
      CREATE TABLE approvals (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        subject       TEXT NOT NULL,
        detail        TEXT,
        decision      TEXT NOT NULL CHECK (decision IN ('approved','denied','expired')),
        decided_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL
      );
      CREATE INDEX approvals_decided_idx ON approvals(decided_at DESC);
    `,
  },
  {
    version: 2,
    name: 'add-vision-tools-columns',
    sql: `
      ALTER TABLE providers ADD COLUMN vision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE providers ADD COLUMN tools INTEGER NOT NULL DEFAULT 0;
    `,
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;