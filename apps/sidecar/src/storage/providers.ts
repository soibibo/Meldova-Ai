/**
 * Provider records.
 *
 * A row here is a connection, never a credential: `secret_ref` names the
 * Credential Manager account and holds no value. Keys are written by the Rust
 * shell directly to the OS store and are never routed through this module.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  BUILTIN_PROVIDER_IDS,
  PROVIDER_PRESETS,
  ProviderUpsert,
  secretAccount,
  type ProviderConfig,
} from '@meldova/shared';

interface Row {
  id: string;
  kind: string;
  label: string;
  base_url: string | null;
  default_model: string | null;
  secret_ref: string | null;
  enabled: number;
  created_at: string;
  vision: number;
  tools: number;
}

const toConfig = (row: Row): ProviderConfig => ({
  id: row.id,
  kind: row.kind as ProviderConfig['kind'],
  label: row.label,
  baseUrl: row.base_url,
  defaultModel: row.default_model,
  hasKey: row.secret_ref !== null && row.secret_ref !== '',
  enabled: row.enabled === 1,
  builtin: BUILTIN_PROVIDER_IDS.has(row.id),
  vision: row.vision !== 0,
  tools: row.tools !== 0,
  createdAt: row.created_at,
});

export class ProviderStore {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  list(): ProviderConfig[] {
    const rows = this.#db
      .prepare(
        `SELECT id, kind, label, base_url, default_model, secret_ref, enabled, created_at, vision, tools
           FROM providers ORDER BY created_at, id`,
      )
      .all() as unknown as Row[];
    return rows.map(toConfig);
  }

  get(id: string): ProviderConfig | null {
    const row = this.#db
      .prepare(
        `SELECT id, kind, label, base_url, default_model, secret_ref, enabled, created_at, vision, tools
           FROM providers WHERE id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? toConfig(row) : null;
  }

  /** Insert or update. Builtin presets may change model, URL and label. */
  upsert(raw: unknown): ProviderConfig {
    const input = ProviderUpsert.parse(raw);
    const existing = this.get(input.id);

    if (existing) {
      // Keep the existing secret reference: the shell owns key state.
      this.#db
        .prepare(
          `UPDATE providers
              SET kind = ?, label = ?, base_url = ?, default_model = ?, vision = ?, tools = ?, enabled = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        )
        .run(input.kind, input.label, input.baseUrl, input.defaultModel, input.vision ? 1 : 0, input.tools ? 1 : 0, input.enabled ? 1 : 0, input.id);
    } else {
      // secret_ref stays NULL until the shell confirms a stored key. Writing the
      // account name here would make "has a key" true for a key nobody saved.
      this.#db
        .prepare(
          `INSERT INTO providers (id, kind, label, base_url, default_model, secret_ref, enabled, vision, tools)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(input.id, input.kind, input.label, input.baseUrl, input.defaultModel, input.enabled ? 1 : 0, input.vision ? 1 : 0, input.tools ? 1 : 0);
    }
    const saved = this.get(input.id);
    if (!saved) throw new Error(`provider ${input.id} was not saved`);
    return saved;
  }

  /** Record that the shell stored a key for this provider. */
  markKeyPresent(id: string, present: boolean): void {
    this.#db
      .prepare(
        `UPDATE providers
            SET secret_ref = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?`,
      )
      .run(present ? secretAccount({ kind: 'provider', provider: id, field: 'api_key' }) : null, id);
  }

  /** Remove a provider. Builtin presets cannot be deleted, only disabled. */
  remove(id: string): { removed: boolean } {
    if (BUILTIN_PROVIDER_IDS.has(id)) {
      this.#db
        .prepare(
          `UPDATE providers SET enabled = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
        )
        .run(id);
      return { removed: false };
    }
    const result = this.#db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return { removed: Number(result.changes) > 0 };
  }

  /**
   * Seed the builtin presets once. Users can edit them later; a re-run must not
   * overwrite an edited row, so inserts are ignored when the id exists.
   */
  seedBuiltins(): number {
    const insert = this.#db.prepare(
      `INSERT INTO providers (id, kind, label, base_url, default_model, secret_ref, enabled, vision, tools)
       VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    );
    let added = 0;
    for (const preset of PROVIDER_PRESETS) {
      const vision = preset.vision !== undefined ? (preset.vision ? 1 : 0) : 1;
      const tools = preset.tools !== undefined ? (preset.tools ? 1 : 0) : 0;
      const result = insert.run(preset.id, preset.kind, preset.label, preset.baseUrl, preset.model, vision, tools);
      added += Number(result.changes);
    }
    return added;
  }
}
