/**
 * A tiny key/value store on top of SQLite for shell and sidecar preferences.
 * Values are JSON and never secrets: a secret belongs in the Credential Manager.
 */
import type { DatabaseSync } from 'node:sqlite';

export const KV_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS kv (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`;

export class KeyValueStore {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(KV_TABLE_SQL);
  }

  get<T>(key: string, fallback: T): T {
    const row = this.#db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  set(key: string, value: unknown): void {
    this.#db
      .prepare(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value));
  }

  delete(key: string): void {
    this.#db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }
}
