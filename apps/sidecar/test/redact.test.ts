import { afterEach, describe, expect, it } from 'vitest';
import { addSecret, clearSecretsForTesting, forgetSecret, redactString, redactValue } from '../src/redact';

afterEach(() => clearSecretsForTesting());

describe('redactString', () => {
  it('masks a registered secret anywhere in a string', () => {
    addSecret('hunter2-but-long');
    expect(redactString('using hunter2-but-long now')).toBe('using [redacted] now');
  });

  it('ignores short values so logs stay readable', () => {
    addSecret('abc');
    expect(redactString('abc def')).toBe('abc def');
  });

  it('masks credential shapes it was never told about', () => {
    const samples = [
      'sk-proj-abcdefghijklmnopqrstuvwxyz012345',
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG0123456789_abcdefghijklmnop',
      'AIzaSyA1234567890abcdefghijklmnopqrstuv',
      'xoxb-1234567890-abcdefghij',
      'AKIAIOSFODNN7EXAMPLE',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ];
    for (const sample of samples) {
      expect(redactString(`token=${sample}`)).toBe('token=[redacted]');
    }
    expect(redactString('Authorization: Bearer abcdef0123456789')).toContain('[redacted]');
  });

  it('forgets a secret on request', () => {
    addSecret('temporary-secret');
    forgetSecret('temporary-secret');
    expect(redactString('temporary-secret')).toBe('temporary-secret');
  });
});

describe('redactValue', () => {
  it('masks values under secret-looking keys and nested strings', () => {
    const input = {
      provider: 'openai',
      apiKey: 'plain-looking-value',
      nested: { authorization: 'whatever' },
      messages: ['hello', 'sk-proj-abcdefghijklmnopqrstuvwxyz012345'],
    };
    expect(redactValue(input)).toEqual({
      provider: 'openai',
      apiKey: '[redacted]',
      nested: { authorization: '[redacted]' },
      messages: ['hello', '[redacted]'],
    });
  });

  it('survives cycles', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    expect(() => redactValue(a)).not.toThrow();
  });
});
