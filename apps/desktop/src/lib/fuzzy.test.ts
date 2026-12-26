import { describe, expect, it } from 'vitest';
import { buildActions, fuzzyScore, rankActions } from '../components/CommandPalette';
import { parseRoute, routeHref } from '../app/router';
import { resolveTheme, isThemeMode, THEME_STORAGE_KEY, readTheme, writeTheme } from '../lib/theme';

describe('fuzzyScore', () => {
  it('ranks prefix matches above scattered ones', () => {
    expect(fuzzyScore('set', 'Settings')).toBeGreaterThan(fuzzyScore('set', 'Reset terminal'));
    expect(fuzzyScore('zzz', 'Settings')).toBe(0);
    expect(fuzzyScore('', 'Settings')).toBe(1);
    expect(fuzzyScore('st', 'Settings')).toBeGreaterThan(0);
  });
});

describe('rankActions', () => {
  const actions = buildActions(
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
  );

  it('returns everything when the query is empty', () => {
    expect(rankActions(actions, '').length).toBe(actions.length);
  });

  it('finds settings by label and by keyword', () => {
    expect(rankActions(actions, 'settings')[0]?.id).toBe('go:settings');
    expect(rankActions(actions, 'api key').some((a) => a.id === 'go:settings')).toBe(true);
  });

  it('drops non-matches', () => {
    expect(rankActions(actions, 'qqqq')).toEqual([]);
  });
});

describe('router', () => {
  it('parses known and unknown hashes', () => {
    expect(parseRoute('#/git')).toEqual({ id: 'git', unknown: null });
    expect(parseRoute('#/terminal/')).toEqual({ id: 'terminal', unknown: null });
    expect(parseRoute('')).toEqual({ id: 'chat', unknown: null });
    expect(parseRoute('#/nonsense')).toEqual({ id: 'chat', unknown: 'nonsense' });
    expect(routeHref('pdf')).toBe('#/pdf');
  });
});

describe('theme', () => {
  it('resolves system against the OS preference', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
  });

  it('persists and reads the mode', () => {
    writeTheme('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(readTheme()).toBe('light');
    localStorage.setItem(THEME_STORAGE_KEY, 'purple');
    expect(readTheme()).toBe('system');
    expect(isThemeMode('dark')).toBe(true);
  });
});
