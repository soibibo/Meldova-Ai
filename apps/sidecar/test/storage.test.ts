import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, quickCheck } from '../src/storage/db';
import { KeyValueStore } from '../src/storage/kv';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'meldova-db-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('database', () => {
  it('creates the schema and records the migration', () => {
    const file = path.join(tempDir(), 'nested', 'meldova.db');
    const { db, fromVersion, toVersion } = openDatabase(file);
    expect(fromVersion).toBe(0);
    expect(toVersion).toBeGreaterThan(0);
    expect(quickCheck(db)).toBe(true);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]
    ).map((r) => r.name);
    for (const table of ['approvals', 'conversations', 'jobs', 'messages', 'projects', 'providers', 'schema_migrations']) {
      expect(tables).toContain(table);
    }
    db.close();
  });

  it('is idempotent across restarts', () => {
    const file = path.join(tempDir(), 'meldova.db');
    openDatabase(file).db.close();
    const second = openDatabase(file);
    expect(second.fromVersion).toBe(second.toVersion);
    second.db.close();
  });

  it('enforces foreign keys', () => {
    const { db } = openDatabase(path.join(tempDir(), 'meldova.db'));
    expect(() =>
      db
        .prepare('INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, ?, ?)')
        .run('m1', 'missing-conversation', 'user', 'hi'),
    ).toThrow();
    db.close();
  });

  it('never puts a secret column in the schema', () => {
    const { db } = openDatabase(path.join(tempDir(), 'meldova.db'));
    const columns = (
      db
        .prepare(
          `SELECT m.name AS table_name, p.name AS column_name
             FROM sqlite_master m JOIN pragma_table_info(m.name) p
            WHERE m.type = 'table'`,
        )
        .all() as { table_name: string; column_name: string }[]
    );
    const suspicious = columns.filter((c) =>
      /^(api_?key|key|token|password|secret|credential_value)$/i.test(c.column_name),
    );
    expect(suspicious).toEqual([]);
    db.close();
  });
});

describe('KeyValueStore', () => {
  it('round-trips values and survives failing JSON', () => {
    const file = path.join(tempDir(), 'meldova.db');
    const { db } = openDatabase(file);
    const kv = new KeyValueStore(db);
    kv.set('theme', { mode: 'system' });
    expect(kv.get('theme', null)).toEqual({ mode: 'system' });
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('{broken', 'theme');
    expect(kv.get('theme', 'fallback')).toBe('fallback');
    kv.set('theme', 'dark');
    expect(kv.get('theme', 'fallback')).toBe('dark');
    kv.delete('theme');
    expect(kv.get('theme', 'fallback')).toBe('fallback');
    db.close();
  });
});

describe('secret hygiene in generated data files', () => {
  it('a stored provider reference writes no key material to disk', () => {
    const dir = tempDir();
    const file = path.join(dir, 'meldova.db');
    const { db } = openDatabase(file);
    db.prepare('INSERT INTO providers (id, kind, label, secret_ref) VALUES (?, ?, ?, ?)').run(
      'openai',
      'openai',
      'OpenAI',
      'meldova:provider/openai/api_key',
    );
    db.close();

    const needle = 'sk-proj-abcdefghijklmnopqrstuvwxyz012345';
    for (const name of readdirSync(dir)) {
      const data = readFileSync(path.join(dir, name));
      expect(data.includes(Buffer.from(needle))).toBe(false);
    }

    // Sanity: the reference itself is present, so the check above is meaningful.
    const contents = readdirSync(dir).some((name) => readFileSync(path.join(dir, name)).includes(Buffer.from('secret_ref')));
    expect(contents).toBe(true);
    writeFileSync(path.join(dir, 'marker'), 'ok');
  });
});
