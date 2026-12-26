/**
 * SQLite storage using the built-in node:sqlite module, so the sidecar needs no
 * native addon and no compiler on the end user's machine.
 *
 * The database file path is handed to us by the Rust shell; the sidecar never
 * decides where app data lives.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { LATEST_VERSION, MIGRATIONS } from './migrations';

export interface OpenResult {
  db: DatabaseSync;
  fromVersion: number;
  toVersion: number;
}

export function openDatabase(filePath: string): OpenResult {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);

  // WAL keeps readers out of the writer's way; NORMAL is durable enough for
  // local app data and much faster than FULL. Foreign keys are off by default.
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);

  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as
    | { version: number }
    | undefined;
  const fromVersion = row?.version ?? 0;

  migrate(db, fromVersion);

  return { db, fromVersion, toVersion: LATEST_VERSION };
}

function migrate(db: DatabaseSync, fromVersion: number): void {
  const pending = MIGRATIONS.filter((m) => m.version > fromVersion).sort((a, b) => a.version - b.version);
  for (const migration of pending) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(migration.version, migration.name);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${migration.version} (${migration.name}) failed: ${(err as Error).message}`);
    }
  }
}

/** Cheap readiness probe for tests and the health command. */
export function quickCheck(db: DatabaseSync): boolean {
  const row = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
  return row?.quick_check === 'ok';
}
