import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '@meldova/shared';
import { openDatabase } from '../src/storage/db';
import { ProviderStore } from '../src/storage/providers';

const dirs: string[] = [];
const cleanups: Array<() => void> = [];

function store() {
  const dir = mkdtempSync(path.join(tmpdir(), 'meldova-providers-'));
  dirs.push(dir);
  const { db } = openDatabase(path.join(dir, 'meldova.db'));
  cleanups.push(() => db.close());
  return new ProviderStore(db);
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ProviderStore', () => {
  it('seeds every preset once and never overwrites edits', () => {
    const providers = store();
    expect(providers.seedBuiltins()).toBe(PROVIDER_PRESETS.length);
    expect(providers.seedBuiltins()).toBe(0);

    const openai = providers.get('openai');
    expect(openai?.builtin).toBe(true);
    expect(openai?.kind).toBe('openai');

    providers.upsert({
      id: 'openai',
      kind: 'openai',
      label: 'My OpenAI',
      baseUrl: 'https://proxy.example.com/v1',
      defaultModel: 'custom-model',
      enabled: true,
    });
    expect(providers.seedBuiltins()).toBe(0);
    expect(providers.get('openai')?.label).toBe('My OpenAI');
    expect(providers.get('openai')?.baseUrl).toBe('https://proxy.example.com/v1');
  });

  it('adds a custom endpoint that is not a preset', () => {
    const providers = store();
    const saved = providers.upsert({
      id: 'my-endpoint',
      kind: 'openai-compatible',
      label: 'My Lab GPU',
      baseUrl: 'https://gpu.lab.internal/v1',
      defaultModel: 'qwen3',
      enabled: true,
    });
    expect(saved.builtin).toBe(false);
    expect(saved.hasKey).toBe(false);
    expect(providers.list().map((p) => p.id)).toContain('my-endpoint');
  });

  it('rejects a compatible provider with no base URL', () => {
    const providers = store();
    expect(() =>
      providers.upsert({
        id: 'broken',
        kind: 'openai-compatible',
        label: 'Broken',
        baseUrl: null,
        defaultModel: null,
        enabled: true,
      }),
    ).toThrow();
  });

  it('rejects ids that are unsafe in a credential target', () => {
    const providers = store();
    for (const id of ['Upper', 'with space', '../escape', 'a/b', '']) {
      expect(() =>
        providers.upsert({ id, kind: 'openai', label: 'x', baseUrl: null, defaultModel: null, enabled: true }),
      ).toThrow();
    }
  });

  it('records key presence without ever storing a value', () => {
    const providers = store();
    providers.seedBuiltins();
    providers.markKeyPresent('openai', true);
    expect(providers.get('openai')?.hasKey).toBe(true);

    providers.markKeyPresent('openai', false);
    expect(providers.get('openai')?.hasKey).toBe(false);

    // The record carries only an account name, which is what the shell writes to.
    providers.markKeyPresent('openai', true);
    const listed = JSON.stringify(providers.list());
    expect(listed).not.toMatch(/sk-|api_key=/);
  });

  it('disables builtin presets instead of deleting them', () => {
    const providers = store();
    providers.seedBuiltins();
    expect(providers.remove('groq')).toEqual({ removed: false });
    expect(providers.get('groq')?.enabled).toBe(false);

    providers.upsert({
      id: 'temp',
      kind: 'openai-compatible',
      label: 'Temp',
      baseUrl: 'https://example.com/v1',
      defaultModel: null,
      enabled: true,
    });
    expect(providers.remove('temp')).toEqual({ removed: true });
    expect(providers.get('temp')).toBeNull();
  });
});
